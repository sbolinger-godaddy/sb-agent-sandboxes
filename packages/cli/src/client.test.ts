import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ApiServer,
  buildModels,
  FakeProviderSchema,
  SessionManager,
  SigV4Authenticator,
  type SigV4RejectReason,
  silentLogger,
  startApiServer,
} from "@sb-agent-sandboxes/control-plane";
import {
  type FakeSts,
  InProcessProvider,
  startFakeSts,
} from "@sb-agent-sandboxes/control-plane/testing";
import { SandboxProfileSchema } from "@sb-agent-sandboxes/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sigv4Auth } from "./auth.js";
import { ApiClient, ApiError } from "./client.js";

const identity = {
  accessKeyId: "AKIAOPERATOREXAMPLE",
  secretAccessKey: "operator-secret-example",
  sessionToken: "operator-session-token-example",
  arn: "arn:aws:sts::123456789012:assumed-role/sb-operator/me",
};

describe("ApiClient with --auth sigv4", () => {
  let dir: string;
  let sts: FakeSts;
  let sessions: SessionManager;
  let server: ApiServer;
  const rejects: SigV4RejectReason[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-cli-sigv4-"));
    sts = await startFakeSts([identity]);
    const fake = FakeProviderSchema.parse({
      id: "fake",
      type: "fake",
      scripts: [{ turns: [[{ type: "text", text: "hello" }]] }],
    });
    sessions = await SessionManager.open({
      databasePath: join(dir, "db.sqlite"),
      models: buildModels([fake], {}),
      defaultModel: { provider: "fake", model: "fake-model" },
      sandboxProvider: new InProcessProvider(join(dir, "workspace")),
      profiles: [SandboxProfileSchema.parse({ name: "base", image: "x", egressPolicy: "none" })],
      workdir: join(dir, "workspace"),
      logger: silentLogger,
    });
    server = await startApiServer({
      sessions,
      authenticator: new SigV4Authenticator({
        region: "us-east-1",
        allow: ["arn:aws:iam::123456789012:role/sb-operator"],
        stsEndpoint: sts.url,
        onReject: (reason) => rejects.push(reason),
      }),
      logger: silentLogger,
      host: "127.0.0.1",
      port: 0,
    });
  });
  afterAll(async () => {
    await server?.close();
    await sessions?.close();
    await sts?.close();
    await rm(dir, { recursive: true, force: true });
  });

  const client = (secretAccessKey = identity.secretAccessKey) =>
    new ApiClient(
      server.url,
      sigv4Auth({
        region: "us-east-1",
        stsEndpoint: sts.url,
        credentials: async () => ({ ...identity, secretAccessKey }),
      }),
    );

  it("signs every request and subscription; sessions belong to the role", async () => {
    const c = client();
    const session = await c.createSession("base");
    expect((await c.listSessions()).sessions.map((s) => s.id)).toEqual([session.id]);
    const events: string[] = [];
    const subscription = c.subscribe(session.id, (e) => events.push(e.type));
    await subscription.opened;
    await c.sendMessage(session.id, "hi");
    await expect.poll(() => events.at(-1), { timeout: 10_000 }).toBe("done");
    subscription.close();
    const [record] = await sessions.records();
    expect(record?.owner).toBe("arn:aws:iam::123456789012:role/sb-operator");
    expect(rejects).toEqual([]);
  });

  it("is refused with the wrong secret key", async () => {
    const error = await client("wrong")
      .listSessions()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(401);
    const subscription = client("wrong").subscribe("1", () => {});
    await expect(subscription.opened).rejects.toMatchObject({ status: 401 });
  });
});

describe("clientFor", () => {
  it("needs no local config for a remote sigv4 client", async () => {
    const { clientFor } = await import("./main.js");
    const c = await clientFor(undefined, {
      auth: "sigv4",
      url: "http://127.0.0.1:17878",
      region: "us-east-1",
    });
    expect(c).toBeInstanceOf(ApiClient);
    await expect(clientFor(undefined, { auth: "token" })).rejects.toThrow(
      /needs the server's config/,
    );
    vi.stubEnv("AWS_REGION", "");
    try {
      await expect(
        clientFor(undefined, { auth: "sigv4", url: "http://127.0.0.1:1" }),
      ).rejects.toThrow(/needs a region/);
    } finally {
      vi.unstubAllEnvs();
    }
    await expect(
      clientFor(undefined, { auth: "mtls", url: "https://127.0.0.1:1" }),
    ).rejects.toThrow(/--cert and --key/);
  });
});
