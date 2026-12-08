import {
  GetSecretValueCommand,
  ListSecretsCommand,
  ResourceNotFoundException,
  SecretsManagerClient,
  SecretsManagerServiceException,
} from "@aws-sdk/client-secrets-manager";
import { mockClient } from "aws-sdk-client-mock";
import { afterEach, describe, expect, it } from "vitest";
import { SecretNotFoundError } from "../errors.js";
import { AwsSecretsManagerSecretBackend, SecretBackendError } from "./aws-secrets-manager.js";

const sm = mockClient(SecretsManagerClient);
afterEach(() => sm.reset());

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const VALUE = "value-that-must-never-be-logged";

function backend(options: { cacheTtlMs?: number; now?: () => number } = {}) {
  return new AwsSecretsManagerSecretBackend({
    prefix: "sb-test",
    client: new SecretsManagerClient({ region: "us-east-1" }),
    ...options,
  });
}

function awsError(name: string, message: string): SecretsManagerServiceException {
  return new SecretsManagerServiceException({ name, message, $fault: "client", $metadata: {} });
}

describe("AwsSecretsManagerSecretBackend.get", () => {
  it("reads <prefix>/<name> as a string", async () => {
    sm.on(GetSecretValueCommand, { SecretId: "sb-test/GITHUB_TOKEN" }).resolves({
      SecretString: VALUE,
    });
    expect(text(await backend().get("GITHUB_TOKEN"))).toBe(VALUE);
    expect(sm.commandCalls(GetSecretValueCommand)[0]?.args[0].input).toEqual({
      SecretId: "sb-test/GITHUB_TOKEN",
    });
  });

  it("reads binary secrets and zeroes the SDK's buffer", async () => {
    const binary = Uint8Array.from([1, 2, 3]);
    sm.on(GetSecretValueCommand).resolves({ SecretBinary: binary });
    expect([...(await backend().get("KEY"))]).toEqual([1, 2, 3]);
    expect([...binary]).toEqual([0, 0, 0]);
  });

  it("caches for the TTL, returns fresh copies, and re-reads after expiry", async () => {
    let now = 1_000;
    sm.on(GetSecretValueCommand).resolvesOnce({ SecretString: "one" }).resolves({
      SecretString: "two",
    });
    const b = backend({ cacheTtlMs: 60_000, now: () => now });
    const first = await b.get("A");
    first.fill(0);
    expect(text(await b.get("A"))).toBe("one");
    expect(sm.commandCalls(GetSecretValueCommand)).toHaveLength(1);
    now += 60_000;
    expect(text(await b.get("A"))).toBe("two");
    expect(sm.commandCalls(GetSecretValueCommand)).toHaveLength(2);
  });

  it("zeroes cached values on expiry and on clear()", async () => {
    let now = 0;
    sm.on(GetSecretValueCommand).resolves({ SecretString: "abc" });
    const b = backend({ now: () => now });
    await b.get("A");
    const cache = (b as unknown as { cache: Map<string, { bytes: Uint8Array }> }).cache;
    const cached = cache.get("A")?.bytes as Uint8Array;
    now += 60_001;
    await b.get("A");
    expect([...cached]).toEqual([0, 0, 0]);
    const second = cache.get("A")?.bytes as Uint8Array;
    b.clear();
    expect([...second]).toEqual([0, 0, 0]);
    expect(cache.size).toBe(0);
  });

  it("does not cache with a TTL of 0", async () => {
    sm.on(GetSecretValueCommand).resolves({ SecretString: "x" });
    const b = backend({ cacheTtlMs: 0 });
    await b.get("A");
    await b.get("A");
    expect(sm.commandCalls(GetSecretValueCommand)).toHaveLength(2);
  });

  it("maps a missing or still-empty secret to SecretNotFoundError", async () => {
    sm.on(GetSecretValueCommand).rejects(
      new ResourceNotFoundException({ message: "no AWSCURRENT", $metadata: {} }),
    );
    await expect(backend().get("EMPTY")).rejects.toBeInstanceOf(SecretNotFoundError);
    sm.on(GetSecretValueCommand).resolves({});
    await expect(backend().get("EMPTY")).rejects.toBeInstanceOf(SecretNotFoundError);
  });

  it("reports access and service failures structurally, without the AWS message", async () => {
    const arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:sb-test/A";
    sm.on(GetSecretValueCommand).rejects(awsError("AccessDeniedException", `denied on ${arn}`));
    const denied = await backend()
      .get("A")
      .catch((e: unknown) => e);
    expect(denied).toBeInstanceOf(SecretBackendError);
    expect(denied).toMatchObject({
      code: "access_denied",
      secretName: "A",
      awsError: "AccessDeniedException",
    });
    expect(String(denied)).not.toContain(arn);

    sm.on(GetSecretValueCommand).rejects(awsError("InternalServiceError", "boom"));
    await expect(backend().get("A")).rejects.toMatchObject({ code: "unavailable" });
  });

  it("refuses names outside SecretNameSchema before calling AWS", async () => {
    await expect(backend().get("../other")).rejects.toMatchObject({ code: "invalid_name" });
    await expect(backend().get("")).rejects.toMatchObject({ code: "invalid_name" });
    expect(sm.commandCalls(GetSecretValueCommand)).toHaveLength(0);
  });

  it("never puts a value in an error message", async () => {
    sm.on(GetSecretValueCommand).rejects(awsError("ThrottlingException", VALUE));
    const error = await backend()
      .get("A")
      .catch((e: unknown) => e);
    expect(String(error)).not.toContain(VALUE);
  });
});

describe("AwsSecretsManagerSecretBackend.list", () => {
  it("lists names under the prefix that hold a value, across pages", async () => {
    sm.on(ListSecretsCommand)
      .resolvesOnce({
        SecretList: [
          { Name: "sb-test/B", SecretVersionsToStages: { v1: ["AWSCURRENT"] } },
          { Name: "sb-test/EMPTY" },
        ],
        NextToken: "page-2",
      })
      .resolves({
        SecretList: [
          { Name: "sb-test/A", SecretVersionsToStages: { v1: ["AWSCURRENT"] } },
          { Name: "sb-testing/OTHER", SecretVersionsToStages: { v1: ["AWSCURRENT"] } },
        ],
      });
    expect(await backend().list()).toEqual(["A", "B"]);
    const calls = sm.commandCalls(ListSecretsCommand).map((c) => c.args[0].input);
    expect(calls[0]?.Filters).toEqual([{ Key: "name", Values: ["sb-test/"] }]);
    expect(calls[1]?.NextToken).toBe("page-2");
  });

  it("reports a denied ListSecrets structurally", async () => {
    sm.on(ListSecretsCommand).rejects(awsError("AccessDeniedException", "nope"));
    await expect(backend().list()).rejects.toMatchObject({ code: "access_denied" });
  });
});

describe("AwsSecretsManagerSecretBackend options", () => {
  it("rejects prefixes with a leading or trailing slash or bad characters", () => {
    for (const prefix of ["", "/sb", "sb/", "sb//x", "sb x"]) {
      expect(() => new AwsSecretsManagerSecretBackend({ prefix })).toThrow(/invalid/);
    }
    expect(new AwsSecretsManagerSecretBackend({ prefix: "a/b-c" }).secretId("X")).toBe("a/b-c/X");
  });

  it("rejects a negative TTL", () => {
    expect(() => new AwsSecretsManagerSecretBackend({ prefix: "p", cacheTtlMs: -1 })).toThrow();
  });
});
