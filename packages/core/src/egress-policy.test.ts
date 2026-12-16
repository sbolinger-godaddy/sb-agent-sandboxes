import { describe, expect, it } from "vitest";
import {
  decide,
  decideConnect,
  type EgressPolicyInput,
  EgressPolicySchema,
  type EgressRequest,
  isAlwaysBlockedAddress,
  renderCredential,
} from "./egress-policy.js";

const policy = (input: Omit<EgressPolicyInput, "name">) =>
  EgressPolicySchema.parse({ name: "test", ...input });

const https = (host: string, extra: Partial<EgressRequest> = {}): EgressRequest => ({
  host,
  port: 443,
  scheme: "https",
  ...extra,
});

describe("EgressPolicySchema", () => {
  it("applies secure defaults", () => {
    const p = policy({ rules: [{ host: "Example.COM", inject: { secret: "TOKEN" } }] });
    expect(p.rules[0]).toEqual({
      host: "example.com",
      ports: [443],
      schemes: ["https"],
      inject: { secret: "TOKEN", header: "authorization", format: { type: "bearer" } },
    });
  });

  it.each(["*", "*.com.*", "exa mple.com", "https://example.com", "example.com/path", ""])(
    "rejects host pattern %j",
    (host) => {
      expect(EgressPolicySchema.safeParse({ name: "t", rules: [{ host }] }).success).toBe(false);
    },
  );

  it("rejects a template without {secret}", () => {
    const result = EgressPolicySchema.safeParse({
      name: "t",
      rules: [
        { host: "a.com", inject: { secret: "S", format: { type: "template", template: "x" } } },
      ],
    });
    expect(result.success).toBe(false);
  });

  it("rejects invalid header names", () => {
    const result = EgressPolicySchema.safeParse({
      name: "t",
      rules: [{ host: "a.com", inject: { secret: "S", header: "bad header\r\n" } }],
    });
    expect(result.success).toBe(false);
  });
});

describe("decide", () => {
  it("denies everything with an empty policy", () => {
    expect(decide(policy({ rules: [] }), https("example.com"))).toEqual({
      action: "deny",
      reason: "no rule matches",
    });
  });

  it("allows an exact host match", () => {
    const p = policy({ rules: [{ host: "registry.npmjs.org" }] });
    expect(decide(p, https("registry.npmjs.org"))).toEqual({ action: "allow", ruleIndex: 0 });
    expect(decide(p, https("REGISTRY.npmjs.org."))).toMatchObject({ action: "allow" });
    expect(decide(p, https("evil-registry.npmjs.org"))).toMatchObject({ action: "deny" });
    expect(decide(p, https("registry.npmjs.org.evil.com"))).toMatchObject({ action: "deny" });
  });

  it("matches wildcards on subdomains only", () => {
    const p = policy({ rules: [{ host: "*.example.com" }] });
    expect(decide(p, https("a.example.com"))).toMatchObject({ action: "allow" });
    expect(decide(p, https("a.b.example.com"))).toMatchObject({ action: "allow" });
    expect(decide(p, https("example.com"))).toMatchObject({ action: "deny" });
    expect(decide(p, https("badexample.com"))).toMatchObject({ action: "deny" });
  });

  it("enforces ports and schemes", () => {
    const p = policy({ rules: [{ host: "example.com" }] });
    expect(decide(p, https("example.com", { port: 8443 }))).toMatchObject({ action: "deny" });
    expect(decide(p, { host: "example.com", port: 443, scheme: "http" })).toMatchObject({
      action: "deny",
    });
  });

  it.each([
    "169.254.169.254",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "fd00:ec2::254",
    "127.0.0.1",
    "127.1.2.3",
    "[::1]",
    "0:0:0:0:0:0:0:1",
    "::ffff:7f00:1",
    "fe80::1",
    "0.0.0.0",
    "localhost",
    "api.localhost",
  ])("always blocks %s, even when a rule names it", (host) => {
    const bare = host.replace(/^\[|\]$/g, "");
    const p = policy({ rules: [{ host: bare, ports: [80, 443], schemes: ["http", "https"] }] });
    expect(decide(p, { host, port: 80, scheme: "http" })).toEqual({
      action: "deny",
      reason: "destination address is always blocked",
    });
  });

  it("allows an explicitly listed private IP literal", () => {
    const p = policy({ rules: [{ host: "10.0.0.5" }] });
    expect(decide(p, https("10.0.0.5"))).toMatchObject({ action: "allow" });
  });

  it("never matches IP literals with a wildcard", () => {
    const p = policy({ rules: [{ host: "*.0.0.1" }] });
    expect(decide(p, https("10.0.0.1"))).toMatchObject({ action: "deny" });
  });

  it("denies malformed hosts", () => {
    const p = policy({ rules: [{ host: "example.com" }] });
    expect(decide(p, https("example.com:443"))).toEqual({
      action: "deny",
      reason: "malformed host",
    });
    expect(decide(p, https("exa\nmple.com"))).toEqual({ action: "deny", reason: "malformed host" });
  });

  describe("credential injection", () => {
    const p = policy({
      rules: [
        {
          host: "github.com",
          pathPrefixes: ["/my-org/"],
          inject: { secret: "GITHUB_TOKEN", format: { type: "basic", username: "x-access-token" } },
        },
        { host: "github.com" },
      ],
    });

    it("returns the injection rule for a matching inspected request", () => {
      const decision = decide(
        p,
        https("github.com", { method: "POST", path: "/my-org/repo.git/git-receive-pack" }),
      );
      expect(decision).toMatchObject({
        action: "allow",
        ruleIndex: 0,
        inject: { secret: "GITHUB_TOKEN" },
      });
    });

    it("falls through to a later rule (without credentials) for other paths", () => {
      const decision = decide(p, https("github.com", { method: "GET", path: "/other-org/repo" }));
      expect(decision).toEqual({ action: "allow", ruleIndex: 1 });
    });

    it("denies an opaque tunnel when the first matching rule needs inspection", () => {
      expect(decide(p, https("github.com"))).toMatchObject({ action: "deny" });
    });

    it.each([
      "/my-org/../other-org/repo",
      "/my-org/%2e%2e/x",
      "/my-org/%252e%252e/x",
      "/my-org%2fx",
      "/my-org/x%00",
      "/my-org/%zz",
      "/my-org/./x",
      "my-org/x",
    ])("denies ambiguous path %j", (path) => {
      expect(decide(p, https("github.com", { method: "GET", path }))).toMatchObject({
        action: "deny",
        reason: "ambiguous request path",
      });
    });

    it("accepts an encoded slash inside the prefix, as npm uses for scoped packages", () => {
      const decision = decide(
        p,
        https("github.com", { method: "GET", path: "/my-org/@scope%2Fname?write=true" }),
      );
      expect(decision).toMatchObject({ action: "allow", ruleIndex: 0 });
    });

    it("never injects over plain http", () => {
      const p2 = policy({
        rules: [{ host: "example.com", ports: [80], schemes: ["http"], inject: { secret: "S" } }],
      });
      expect(
        decide(p2, { host: "example.com", port: 80, scheme: "http", method: "GET", path: "/" }),
      ).toEqual({
        action: "deny",
        reason: "credentials are only injected over https",
      });
    });
  });

  it("filters by method", () => {
    const p = policy({ rules: [{ host: "example.com", methods: ["GET", "HEAD"] }] });
    expect(decide(p, https("example.com", { method: "GET", path: "/" }))).toMatchObject({
      action: "allow",
    });
    expect(decide(p, https("example.com", { method: "DELETE", path: "/" }))).toMatchObject({
      action: "deny",
    });
  });

  it("is pure", () => {
    const p = policy({ rules: [{ host: "example.com" }] });
    const before = JSON.stringify(p);
    decide(p, https("example.com"));
    expect(JSON.stringify(p)).toBe(before);
  });
});

describe("renderCredential", () => {
  const secret = new TextEncoder().encode("s3cr3t");

  it("renders bearer, basic, and template formats", () => {
    expect(
      renderCredential(
        { secret: "S", header: "authorization", format: { type: "bearer" } },
        secret,
      ),
    ).toBe("Bearer s3cr3t");
    expect(
      renderCredential(
        { secret: "S", header: "authorization", format: { type: "basic", username: "u" } },
        secret,
      ),
    ).toBe(`Basic ${Buffer.from("u:s3cr3t").toString("base64")}`);
    expect(
      renderCredential(
        {
          secret: "S",
          header: "x-api-key",
          format: { type: "template", template: "key={secret}" },
        },
        secret,
      ),
    ).toBe("key=s3cr3t");
  });

  it("rejects secrets that would split headers, without echoing them", () => {
    const bad = new TextEncoder().encode("abc\r\nX-Evil: 1");
    for (const format of [{ type: "bearer" as const }, { type: "basic" as const, username: "u" }]) {
      expect(() => renderCredential({ secret: "S", header: "authorization", format }, bad)).toThrow(
        /forbidden characters/,
      );
      try {
        renderCredential({ secret: "S", header: "authorization", format }, bad);
      } catch (error) {
        expect(String(error)).not.toContain("abc");
      }
    }
  });
});

describe("decideConnect", () => {
  const p = policy({
    rules: [
      { host: "github.com", pathPrefixes: ["/my-org/"], inject: { secret: "T" } },
      { host: "registry.npmjs.org" },
      { host: "*.example.com", methods: ["GET"] },
      { host: "plain.example.org", schemes: ["http"], ports: [80] },
    ],
  });

  it("tunnels opaquely when the first matching rule needs no inspection", () => {
    expect(decideConnect(p, { host: "registry.npmjs.org", port: 443 })).toEqual({
      action: "tunnel",
      ruleIndex: 1,
    });
  });

  it("asks for inspection when the first matching rule filters or injects", () => {
    expect(decideConnect(p, { host: "github.com", port: 443 })).toEqual({
      action: "inspect",
      ruleIndex: 0,
    });
    expect(decideConnect(p, { host: "a.example.com", port: 443 })).toMatchObject({
      action: "inspect",
    });
  });

  it("denies other ports, http-only rules, unknown and blocked hosts", () => {
    expect(decideConnect(p, { host: "registry.npmjs.org", port: 8443 })).toMatchObject({
      action: "deny",
    });
    expect(decideConnect(p, { host: "plain.example.org", port: 80 })).toMatchObject({
      action: "deny",
    });
    expect(decideConnect(p, { host: "evil.com", port: 443 })).toEqual({
      action: "deny",
      reason: "no rule matches",
    });
    expect(decideConnect(p, { host: "169.254.169.254", port: 443 })).toEqual({
      action: "deny",
      reason: "destination address is always blocked",
    });
  });
});

describe("isAlwaysBlockedAddress", () => {
  it.each([
    ["169.254.169.254", true],
    ["::ffff:169.254.169.254", true],
    ["127.0.0.1", true],
    ["fd00:ec2::254", true],
    ["10.0.0.1", false],
    ["93.184.215.14", false],
    ["not-an-ip", false],
  ])("%s -> %s", (address, blocked) => {
    expect(isAlwaysBlockedAddress(address)).toBe(blocked);
  });
});
