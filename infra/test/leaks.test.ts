/**
 * Public shape, private values: nothing synthesized from either example
 * config (nor what `emit-policies` and `emit-bootstrap` print) may name a real account or
 * resource, or match a gitleaks rule. The only account id
 * allowed is the documentation placeholder; the patterns are the custom
 * rules from `.gitleaks.toml` (CI also runs gitleaks itself on every commit).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { emitBootstrap } from "../src/bootstrap.js";
import { PLACEHOLDER_ACCOUNT } from "../src/config.js";
import { emitPolicies } from "../src/policies.js";
import { exampleConfig, existingConfig, synthAny } from "./synth.js";

const ALLOWED_ACCOUNTS = new Set([PLACEHOLDER_ACCOUNT, "111122223333"]);

/** The `regex = '''...'''` of every custom rule in .gitleaks.toml. */
function gitleaksRules(): RegExp[] {
  const toml = readFileSync(new URL("../../.gitleaks.toml", import.meta.url), "utf8");
  return [...toml.matchAll(/^regex = '''(.+)'''$/gm)].map((m) => {
    const source = (m[1] as string).replace(/^\(\?i\)/, "");
    return new RegExp(source, m[1]?.startsWith("(?i)") ? "gi" : "g");
  });
}

/** Common credential shapes from gitleaks' default rules. */
const CREDENTIALS = [
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{60,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-[A-Za-z0-9]{32,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
];

describe.each([
  ["greenfield", exampleConfig],
  ["existing environment", existingConfig],
])("synthesized templates (%s)", (_, config) => {
  const { templates } = synthAny(config());
  // The templates, plus what emit-policies prints for an IAM owner and
  // the bootstrap env emit-bootstrap writes.
  const text = JSON.stringify([
    ...Object.values(templates).map((t) => t.toJSON()),
    emitPolicies(config()),
    emitBootstrap(config())["bootstrap.env"],
  ]);

  it("contain no 12-digit number except the placeholder account", () => {
    const accounts = new Set(text.match(/(?<!\d)\d{12}(?!\d)/g) ?? []);
    for (const a of ALLOWED_ACCOUNTS) accounts.delete(a);
    expect([...accounts]).toEqual([]);
  });

  it("contain no ARN with a real account", () => {
    const arns = text.match(/arn:aws[a-z-]*:[a-z0-9-]+:[a-z0-9-]*:\d{12}:/g) ?? [];
    expect(arns.filter((arn) => ![...ALLOWED_ACCOUNTS].some((a) => arn.includes(a)))).toEqual([]);
  });

  it("match no gitleaks rule beyond its placeholder allowlist", () => {
    const rules = gitleaksRules();
    expect(rules.length).toBeGreaterThanOrEqual(3);
    const hits = rules.flatMap((rule) =>
      (text.match(rule) ?? []).filter((hit) => ![...ALLOWED_ACCOUNTS].some((a) => hit.includes(a))),
    );
    expect(hits).toEqual([]);
  });

  it("contain nothing shaped like a credential", () => {
    expect(CREDENTIALS.flatMap((re) => text.match(re) ?? [])).toEqual([]);
  });

  it("contain no real VPC, subnet, security group or instance id", () => {
    // Real resource ids belong in a local config, never in an example.
    expect(text.match(/\b(?:vpc|subnet|i|sg)-[0-9a-f]{8,17}\b/g) ?? []).toEqual([]);
  });

  it("never set a secret value", () => {
    const secrets = Object.values(templates).flatMap((t) =>
      Object.values(t.findResources("AWS::SecretsManager::Secret")),
    );
    for (const secret of secrets) {
      expect(secret.Properties).not.toHaveProperty("SecretString");
      expect(secret.Properties).not.toHaveProperty("GenerateSecretString");
      expect(secret.Properties).not.toHaveProperty("SecretBinary");
    }
  });
});

describe("the greenfield secrets stack", () => {
  it("creates secrets (so the secret-value check above is not vacuous)", () => {
    const { templates } = synthAny(exampleConfig());
    const secrets = templates.secrets?.findResources("AWS::SecretsManager::Secret") ?? {};
    expect(Object.keys(secrets).length).toBeGreaterThan(0);
  });
});

describe("the leak checks themselves", () => {
  it("catch a real-looking account id and ARN", () => {
    // Built at run time so this file never contains a real-looking ARN itself.
    const account = String(987654321098);
    const leaked = ["arn", "aws", "iam", "", account, "role/x"].join(":");
    const rules = gitleaksRules();
    expect(rules.some((r) => (leaked.match(r) ?? []).length > 0)).toBe(true);
    expect(leaked.match(/(?<!\d)\d{12}(?!\d)/g)).toEqual([account]);
  });
});
