import type { IncomingMessage } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FakeSts, startFakeSts } from "../testing/fake-sts.js";
import { PrincipalAllowlist, parseCallerArn } from "./arn.js";
import { SigV4Authenticator, type SigV4RejectReason } from "./sigv4.js";
import { sigv4AuthorizationHeader } from "./sigv4-client.js";

const ACCOUNT = "123456789012";
const OPERATOR_ROLE = `arn:aws:iam::${ACCOUNT}:role/ops/sb-operator`;
const alice = {
  accessKeyId: "AKIAALICEEXAMPLE",
  secretAccessKey: "alice-secret-key-example",
  arn: `arn:aws:sts::${ACCOUNT}:assumed-role/sb-operator/alice`,
};
const mallory = {
  accessKeyId: "AKIAMALLORYEXAMPLE",
  secretAccessKey: "mallory-secret-key-example",
  arn: `arn:aws:sts::${ACCOUNT}:assumed-role/other-role/mallory`,
};
const user = {
  accessKeyId: "AKIAUSEREXAMPLE",
  secretAccessKey: "user-secret-key-example",
  arn: `arn:aws:iam::${ACCOUNT}:user/carol`,
};

let sts: FakeSts;
beforeAll(async () => {
  sts = await startFakeSts([alice, mallory, user]);
});
afterAll(() => sts.close());

function authenticator(overrides: { now?: () => number; replayCacheSize?: number } = {}) {
  const rejects: SigV4RejectReason[] = [];
  const auth = new SigV4Authenticator({
    region: "us-east-1",
    allow: [OPERATOR_ROLE, `arn:aws:iam::${ACCOUNT}:user/carol`],
    stsEndpoint: sts.url,
    onReject: (reason) => rejects.push(reason),
    ...overrides,
  });
  return { auth, rejects };
}

const request = (authorization: string | undefined, method = "GET", url = "/v1/sessions") =>
  ({ headers: authorization ? { authorization } : {}, method, url }) as IncomingMessage;

const token = (
  identity: typeof alice,
  options: { method?: string; path?: string; signingDate?: Date; expiresInSeconds?: number } = {},
) =>
  sigv4AuthorizationHeader(options.method ?? "GET", options.path ?? "/v1/sessions", {
    region: "us-east-1",
    stsEndpoint: sts.url,
    credentials: identity,
    ...(options.signingDate ? { signingDate: options.signingDate } : {}),
    ...(options.expiresInSeconds ? { expiresInSeconds: options.expiresInSeconds } : {}),
  });

describe("SigV4Authenticator", () => {
  it("accepts an allowed role's session; the principal is that session (the person)", async () => {
    const { auth } = authenticator();
    const principal = await auth.authenticate(request(await token(alice)));
    expect(principal).toEqual({ id: alice.arn });
  });

  it("gives two people on the same role different principals, unless bindTo is role", async () => {
    const bob = {
      ...alice,
      accessKeyId: "AKIABOBEXAMPLE",
      arn: alice.arn.replace("/alice", "/bob"),
    };
    const sts2 = await startFakeSts([alice, bob]);
    try {
      const make = (bindTo?: "session" | "role") =>
        new SigV4Authenticator({
          region: "us-east-1",
          allow: [OPERATOR_ROLE],
          stsEndpoint: sts2.url,
          ...(bindTo ? { bindTo } : {}),
        });
      const sign = (who: typeof alice) =>
        sigv4AuthorizationHeader("GET", "/v1/sessions", {
          region: "us-east-1",
          stsEndpoint: sts2.url,
          credentials: who,
        });
      const perSession = make();
      const a = await perSession.authenticate(request(await sign(alice)));
      const b = await perSession.authenticate(request(await sign(bob)));
      expect(a?.id).not.toBe(b?.id);
      const shared = make("role");
      expect((await shared.authenticate(request(await sign(alice))))?.id).toBe(
        `arn:aws:iam::${ACCOUNT}:role/sb-operator`,
      );
      // An exact session entry always binds to that session, even with bindTo role.
      const exact = new SigV4Authenticator({
        region: "us-east-1",
        allow: [alice.arn],
        stsEndpoint: sts2.url,
        bindTo: "role",
      });
      expect((await exact.authenticate(request(await sign(alice))))?.id).toBe(alice.arn);
      expect(await exact.authenticate(request(await sign(bob)))).toBeUndefined();
    } finally {
      await sts2.close();
    }
  });

  it("accepts an allowed IAM user", async () => {
    const { auth } = authenticator();
    expect(await auth.authenticate(request(await token(user)))).toEqual({ id: user.arn });
  });

  it("refuses a valid identity that is not on the allowlist", async () => {
    const { auth, rejects } = authenticator();
    expect(await auth.authenticate(request(await token(mallory)))).toBeUndefined();
    expect(rejects).toEqual(["not_allowed"]);
  });

  it("refuses a replayed token", async () => {
    const { auth, rejects } = authenticator();
    const header = await token(alice);
    expect(await auth.authenticate(request(header))).toBeDefined();
    expect(await auth.authenticate(request(header))).toBeUndefined();
    expect(rejects).toEqual(["replayed"]);
  });

  it("binds a token to the request's method and path", async () => {
    const { auth, rejects } = authenticator();
    const header = await token(alice, { method: "GET", path: "/v1/sessions" });
    const other = request(header, "POST", "/v1/sessions/1/archive");
    expect(await auth.authenticate(other)).toBeUndefined();
    expect(rejects).toEqual(["sts_rejected"]);
    // The query string is not part of the binding.
    const withQuery = await token(alice, { path: "/v1/sessions" });
    expect(await auth.authenticate(request(withQuery, "GET", "/v1/sessions?x=1"))).toBeDefined();
  });

  it("refuses a token signed for another audience", async () => {
    const { auth, rejects } = authenticator();
    const header = await sigv4AuthorizationHeader("GET", "/v1/sessions", {
      region: "us-east-1",
      stsEndpoint: sts.url,
      credentials: alice,
      audience: "some-other-service",
    });
    expect(await auth.authenticate(request(header))).toBeUndefined();
    expect(rejects).toEqual(["sts_rejected"]);
  });

  it("refuses expired, future-dated and too-long-lived tokens without calling STS", async () => {
    const before = sts.requests;
    const { auth, rejects } = authenticator();
    const old = await token(alice, { signingDate: new Date(Date.now() - 120_000) });
    const future = await token(alice, { signingDate: new Date(Date.now() + 120_000) });
    expect(await auth.authenticate(request(old))).toBeUndefined();
    expect(await auth.authenticate(request(future))).toBeUndefined();
    await expect(token(alice, { expiresInSeconds: 3600 })).rejects.toThrow(/expiresInSeconds/);
    expect(rejects).toEqual(["expired", "not_yet_valid"]);
    expect(sts.requests).toBe(before);
  });

  it("accepts two tokens for the same request in the same second (the nonce differs)", async () => {
    const { auth } = authenticator();
    const signingDate = new Date();
    const a = await token(alice, { signingDate });
    const b = await token(alice, { signingDate });
    expect(a).not.toBe(b);
    expect(await auth.authenticate(request(a))).toBeDefined();
    expect(await auth.authenticate(request(b))).toBeDefined();
  });

  it("refuses a token whose nonce was swapped (the signature covers it)", async () => {
    const { auth, rejects } = authenticator();
    const header = await token(alice);
    const swapped = header.replace(/^SB-STS-V1 [0-9a-f]{32}/, `SB-STS-V1 ${"f".repeat(32)}`);
    expect(await auth.authenticate(request(swapped))).toBeUndefined();
    expect(rejects).toEqual(["sts_rejected"]);
  });

  it("refuses a forged signature (STS rejects it)", async () => {
    const { auth, rejects } = authenticator();
    const header = await token({ ...alice, secretAccessKey: "wrong-key" });
    expect(await auth.authenticate(request(header))).toBeUndefined();
    expect(rejects).toEqual(["sts_rejected"]);
  });

  it("refuses malformed tokens, other actions, other regions and extra parameters", async () => {
    const { auth, rejects } = authenticator();
    const nonce = "0".repeat(32);
    const query = (header: string) =>
      new URLSearchParams(Buffer.from(header.split(".")[1] as string, "base64url").toString());
    const encode = (q: URLSearchParams) =>
      `SB-STS-V1 ${nonce}.${Buffer.from(q.toString()).toString("base64url")}`;

    const otherAction = query(await token(alice));
    otherAction.set("Action", "AssumeRole");
    const extra = query(await token(alice));
    extra.set("RoleArn", OPERATOR_ROLE);
    const otherHeaders = query(await token(alice));
    otherHeaders.set("X-Amz-SignedHeaders", "host");
    const otherRegion = await sigv4AuthorizationHeader("GET", "/v1/sessions", {
      region: "eu-west-1",
      stsEndpoint: sts.url,
      credentials: alice,
    });

    for (const header of [
      undefined,
      "Bearer abc",
      `SB-STS-V1 ${nonce}.not+base64url/`,
      "SB-STS-V1 ",
      "SB-STS-V1 abc",
      encode(otherAction),
      encode(extra),
      encode(otherHeaders),
      otherRegion,
    ]) {
      expect(await auth.authenticate(request(header))).toBeUndefined();
    }
    expect(rejects).toEqual([
      "missing",
      "missing",
      "malformed",
      "malformed",
      "malformed",
      "wrong_action",
      "malformed",
      "wrong_signed_headers",
      "wrong_region",
    ]);
  });

  it("fails closed when the replay cache is full of live entries", async () => {
    const { auth, rejects } = authenticator({ replayCacheSize: 1 });
    expect(await auth.authenticate(request(await token(alice)))).toBeDefined();
    expect(await auth.authenticate(request(await token(alice)))).toBeUndefined();
    expect(rejects).toEqual(["replay_cache_full"]);
  });

  it("does not let forged tokens fill the replay cache", async () => {
    const { auth, rejects } = authenticator({ replayCacheSize: 2 });
    for (let i = 0; i < 5; i++) {
      const forged = await token({ ...alice, secretAccessKey: `forged-${i}` });
      expect(await auth.authenticate(request(forged))).toBeUndefined();
    }
    expect(rejects).toEqual(Array(5).fill("sts_rejected"));
    expect(await auth.authenticate(request(await token(alice)))).toBeDefined();
  });

  it("caps STS calls in flight, and frees the reservation of a refused token", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const rejects: SigV4RejectReason[] = [];
    const auth = new SigV4Authenticator({
      region: "us-east-1",
      allow: [OPERATOR_ROLE],
      stsEndpoint: sts.url,
      fetch: async (input, init) => {
        await gate;
        return fetch(input, init);
      },
      maxConcurrentVerifications: 1,
      onReject: (r) => rejects.push(r),
    });
    const first = auth.authenticate(request(await token(alice)));
    const second = await token(alice);
    expect(await auth.authenticate(request(second))).toBeUndefined();
    expect(rejects).toEqual(["busy"]);
    release();
    expect(await first).toBeDefined();
    // The refused token was not burned: it works once there is capacity.
    expect(await auth.authenticate(request(second))).toBeDefined();
  });

  it("forgets expired signatures to make room", async () => {
    let now = Date.now();
    const { auth } = authenticator({ replayCacheSize: 1, now: () => now });
    expect(await auth.authenticate(request(await token(alice)))).toBeDefined();
    now += 120_000;
    const fresh = await token(alice, { signingDate: new Date(now) });
    // STS (the fake) uses the real clock and allows its own skew; this checks only the cache.
    expect(await auth.authenticate(request(fresh))).toBeDefined();
  });

  it("reports an unreachable STS as unavailable", async () => {
    const auth = new SigV4Authenticator({
      region: "us-east-1",
      allow: [OPERATOR_ROLE],
      stsEndpoint: "http://127.0.0.1:1",
      onReject: (reason) => expect(reason).toBe("sts_unavailable"),
    });
    expect(await auth.authenticate(request(await token(alice)))).toBeUndefined();
  });

  it("validates its configuration", () => {
    const base = { region: "us-east-1", allow: [OPERATOR_ROLE] };
    expect(() => new SigV4Authenticator({ ...base, region: "nowhere" })).toThrow(/region/);
    expect(() => new SigV4Authenticator({ ...base, allow: [] })).toThrow(/empty/);
    expect(
      () => new SigV4Authenticator({ ...base, stsEndpoint: "http://sts.example.com" }),
    ).toThrow(/https/);
    expect(
      () => new SigV4Authenticator({ ...base, stsEndpoint: "https://sts.example.com/path" }),
    ).toThrow(/origin/);
  });
});

describe("principal allowlist", () => {
  const list = new PrincipalAllowlist([
    `arn:aws:iam::${ACCOUNT}:role/team/builder`,
    `arn:aws:iam::${ACCOUNT}:user/dana`,
    `arn:aws:sts::${ACCOUNT}:assumed-role/oncall/erin`,
  ]);
  const allows = (arn: string) => {
    const caller = parseCallerArn(arn);
    return caller !== undefined && list.allows(caller);
  };

  it("matches any session of an allowed role, ignoring the role's path", () => {
    expect(allows(`arn:aws:sts::${ACCOUNT}:assumed-role/builder/anyone`)).toBe(true);
    expect(allows(`arn:aws:sts::111122223333:assumed-role/builder/anyone`)).toBe(false);
    expect(allows(`arn:aws:sts::${ACCOUNT}:assumed-role/builder2/anyone`)).toBe(false);
  });

  it("matches users exactly and single sessions exactly", () => {
    expect(allows(`arn:aws:iam::${ACCOUNT}:user/dana`)).toBe(true);
    expect(allows(`arn:aws:iam::${ACCOUNT}:user/danae`)).toBe(false);
    expect(allows(`arn:aws:sts::${ACCOUNT}:assumed-role/oncall/erin`)).toBe(true);
    expect(allows(`arn:aws:sts::${ACCOUNT}:assumed-role/oncall/frank`)).toBe(false);
  });

  it("never accepts root, federated users or wildcards", () => {
    expect(parseCallerArn(`arn:aws:iam::${ACCOUNT}:root`)).toBeUndefined();
    expect(parseCallerArn(`arn:aws:sts::${ACCOUNT}:federated-user/x`)).toBeUndefined();
    expect(() => new PrincipalAllowlist([`arn:aws:iam::${ACCOUNT}:root`])).toThrow();
    expect(() => new PrincipalAllowlist([`arn:aws:iam::${ACCOUNT}:role/*`])).toThrow();
    expect(() => new PrincipalAllowlist(["*"])).toThrow();
  });
});
