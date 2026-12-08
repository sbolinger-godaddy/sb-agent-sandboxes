import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parseConfig } from "./config.js";

describe("sb.config.example.json", () => {
  it("is a valid config", async () => {
    const url = new URL("../../../sb.config.example.json", import.meta.url);
    const raw: unknown = JSON.parse(await readFile(url, "utf8"));
    expect(parseConfig(raw, "/repo").defaultModel.provider).toBe("fake");
  });

  it("ships a git policy that injects only for the placeholder org, plus a plain npm allow", async () => {
    const url = new URL("../../../sb.config.example.json", import.meta.url);
    const config = parseConfig(JSON.parse(await readFile(url, "utf8")), "/repo");
    const git = config.egressPolicies.find((p) => p.name === "git");
    expect(git?.rules).toEqual([
      {
        host: "github.com",
        ports: [443],
        schemes: ["https"],
        pathPrefixes: ["/your-org/"],
        inject: {
          secret: "GITHUB_TOKEN",
          header: "authorization",
          format: { type: "basic", username: "x-access-token" },
        },
      },
      { host: "registry.npmjs.org", ports: [443], schemes: ["https"] },
    ]);
    expect(config.egress.stateDir).toBe("/repo/.sb-state/egress");
  });
});

describe("sb.config.gateway.example.json", () => {
  it("is a valid config with an iam-token-exchange gateway and no secrets backend", async () => {
    const url = new URL("../../../sb.config.gateway.example.json", import.meta.url);
    const config = parseConfig(JSON.parse(await readFile(url, "utf8")), "/repo");
    const gateway = config.providers.find((p) => p.id === config.defaultModel.provider);
    expect(gateway?.type === "openai-compatible" && gateway.auth?.type).toBe("iam-token-exchange");
    expect(config.secrets).toBeUndefined();
  });
});

describe("infra/config/sb.config.host.example.json", () => {
  it("is a valid config for the AWS host: Firecracker, Secrets Manager, SigV4", async () => {
    const url = new URL("../../../infra/config/sb.config.host.example.json", import.meta.url);
    const config = parseConfig(JSON.parse(await readFile(url, "utf8")), "/etc/sb");
    expect(config.sandbox.type).toBe("firecracker");
    expect(config.secrets?.type).toBe("aws-secrets-manager");
    expect(config.api.auth.type).toBe("sigv4");
    expect(config.providers.map((p) => p.type)).toContain("sigv4-gateway");
  });
});
