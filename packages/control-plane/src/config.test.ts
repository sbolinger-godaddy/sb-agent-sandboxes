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
    expect(config.api).toEqual({ host: "127.0.0.1", port: 7878 });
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
