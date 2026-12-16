import { describe, expect, it } from "vitest";
import { type ConfigInput, ConfigSchema, parseConfig } from "./config.js";

const base: ConfigInput = {
  stateDir: "./state",
  sandbox: { type: "docker" },
  profiles: [{ name: "base", image: "node:22-bookworm-slim", egressPolicy: "none" }],
  egressPolicies: [{ name: "none", rules: [] }],
  providers: [{ id: "fake", type: "fake", scripts: [{ turns: [[{ type: "text", text: "hi" }]] }] }],
  defaultModel: { provider: "fake", model: "fake-model" },
};

describe("config", () => {
  it("applies defaults and resolves paths against the config directory", () => {
    const config = parseConfig(base, "/etc/sb");
    expect(config.stateDir).toBe("/etc/sb/state");
    expect(config.api).toEqual({ host: "127.0.0.1", port: 7878, auth: { type: "token" } });
    expect(config.workdir).toBe("/workspace");
  });

  it("only binds to loopback", () => {
    const result = ConfigSchema.safeParse({ ...base, api: { host: "0.0.0.0" } });
    expect(result.success).toBe(false);
  });

  it("rejects a profile naming an unknown egress policy", () => {
    const result = ConfigSchema.safeParse({ ...base, egressPolicies: [] });
    expect(result.success).toBe(false);
  });

  it("rejects an unknown default provider", () => {
    const result = ConfigSchema.safeParse({ ...base, defaultModel: { provider: "x", model: "m" } });
    expect(result.success).toBe(false);
  });

  it("requires a secrets backend when a provider names a key", () => {
    const providers = [{ id: "claude", type: "anthropic", apiKeySecret: "ANTHROPIC_API_KEY" }];
    const result = ConfigSchema.safeParse({
      ...base,
      providers,
      defaultModel: { provider: "claude", model: "m" },
    });
    expect(result.success).toBe(false);
  });

  it("enables egress by default, under the state dir", () => {
    const config = parseConfig(base, "/etc/sb");
    expect(config.egress).toMatchObject({
      enabled: true,
      stateDir: "/etc/sb/state/egress",
      secretCacheMs: 0,
      audit: { stderr: true, file: "egress-audit.jsonl" },
    });
    expect(
      parseConfig({ ...base, egress: { stateDir: "/var/egress" } }, "/etc/sb").egress.stateDir,
    ).toBe("/var/egress");
  });

  it("requires a secrets backend when an egress policy injects a credential", () => {
    const egressPolicies = [
      { name: "none", rules: [{ host: "github.com", inject: { secret: "GITHUB_TOKEN" } }] },
    ];
    expect(ConfigSchema.safeParse({ ...base, egressPolicies }).success).toBe(false);
    expect(
      ConfigSchema.safeParse({ ...base, egressPolicies, secrets: { type: "env" } }).success,
    ).toBe(true);
  });

  it("passes broker limit overrides through and rejects nonsense values", () => {
    expect(parseConfig(base, "/etc/sb").egress.limits).toEqual({});
    expect(
      parseConfig({ ...base, egress: { limits: { maxTunnelsPerSandbox: 512 } } }, "/etc/sb").egress
        .limits,
    ).toEqual({ maxTunnelsPerSandbox: 512 });
    expect(
      ConfigSchema.safeParse({ ...base, egress: { limits: { maxTunnelsPerSandbox: 0 } } }).success,
    ).toBe(false);
  });

  it("caps the egress secret cache at 60 seconds", () => {
    expect(ConfigSchema.safeParse({ ...base, egress: { secretCacheMs: 60_001 } }).success).toBe(
      false,
    );
  });

  it("rejects duplicate egress policy names", () => {
    const egressPolicies = [
      { name: "none", rules: [] },
      { name: "none", rules: [] },
    ];
    expect(ConfigSchema.safeParse({ ...base, egressPolicies }).success).toBe(false);
  });

  it("has no field for an inline API key", () => {
    const parsed = ConfigSchema.parse({
      ...base,
      secrets: { type: "env" },
      providers: [{ id: "claude", type: "anthropic", apiKeySecret: "K", apiKey: "sk-inline" }],
      defaultModel: { provider: "claude", model: "m" },
    });
    expect(JSON.stringify(parsed)).not.toContain("sk-inline");
  });
});

describe("firecracker sandbox config", () => {
  const firecracker = {
    type: "firecracker",
    kernelPath: "/srv/sb/vmlinux",
    images: { "node:22-bookworm-slim": "/srv/sb/base/rootfs.ext4" },
    uid: 64000,
    gid: 64000,
  } as const;

  it("applies binary defaults and keeps the state dir under the control plane's", () => {
    const config = parseConfig({ ...base, sandbox: firecracker }, "/etc/sb");
    expect(config.sandbox).toEqual({
      ...firecracker,
      firecrackerBinary: "/usr/local/bin/firecracker",
      jailerBinary: "/usr/local/bin/jailer",
      requireEgressToken: false,
      console: false,
    });
  });

  it("requires a root filesystem for every profile image", () => {
    const result = ConfigSchema.safeParse({ ...base, sandbox: { ...firecracker, images: {} } });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toMatch(/has no root filesystem/);
  });

  it("refuses relative host paths and root ids", () => {
    for (const sandbox of [
      { ...firecracker, kernelPath: "vmlinux" },
      { ...firecracker, images: { "node:22-bookworm-slim": "rootfs.ext4" } },
      { ...firecracker, uid: 0 },
      { ...firecracker, stateDir: "./fc" },
    ]) {
      expect(ConfigSchema.safeParse({ ...base, sandbox }).success).toBe(false);
    }
  });
});

describe("api.auth", () => {
  it("defaults to the local operator token", () => {
    expect(parseConfig(base, "/etc/sb").api.auth).toEqual({ type: "token" });
  });

  it("accepts a SigV4 allowlist of roles, users and sessions, and rejects wildcards and root", () => {
    const sigv4 = (allow: string[]) =>
      ConfigSchema.safeParse({
        ...base,
        api: { auth: { type: "sigv4", region: "us-east-1", allow } },
      });
    expect(
      sigv4([
        "arn:aws:iam::123456789012:role/sb-operator",
        "arn:aws:iam::123456789012:user/ops/dana",
        "arn:aws:sts::123456789012:assumed-role/oncall/erin",
      ]).success,
    ).toBe(true);
    expect(sigv4(["arn:aws:iam::123456789012:role/*"]).success).toBe(false);
    expect(sigv4(["arn:aws:iam::123456789012:root"]).success).toBe(false);
    expect(sigv4([]).success).toBe(false);
  });

  it("resolves mTLS paths and checks fingerprints", () => {
    const mtls = {
      type: "mtls",
      certPath: "tls/server.pem",
      keyPath: "tls/server.key",
      allow: ["ab".repeat(32)],
    };
    const config = parseConfig({ ...base, api: { auth: mtls } }, "/etc/sb");
    expect(config.api.auth).toMatchObject({
      certPath: "/etc/sb/tls/server.pem",
      keyPath: "/etc/sb/tls/server.key",
    });
    const bad = ConfigSchema.safeParse({ ...base, api: { auth: { ...mtls, allow: ["nope"] } } });
    expect(bad.success).toBe(false);
  });
});

describe("idle", () => {
  it("defaults to pausing after 10 minutes and deleting after 7 days", () => {
    expect(parseConfig(base, "/etc/sb").idle).toEqual({
      enabled: true,
      timeoutSeconds: 600,
      deleteAfterSeconds: 604_800,
      checkIntervalSeconds: 30,
    });
  });
});
