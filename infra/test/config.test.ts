import { describe, expect, it } from "vitest";
import { loadInfraConfig, parseInfraConfig, placeholderPaths } from "../src/config.js";
import { exampleRaw } from "./synth.js";

describe("infra config", () => {
  it("refuses to synth without a config", () => {
    expect(() => loadInfraConfig(undefined, { deploy: false })).toThrow(/no infra config/);
  });

  it("parses the example for a placeholder synth", () => {
    expect(parseInfraConfig(exampleRaw(), { deploy: false }).name).toBe("sb");
  });

  it("refuses placeholders in a real deploy and names them", () => {
    expect(() => parseInfraConfig(exampleRaw(), { deploy: true })).toThrow(
      /refusing to deploy with placeholder values in: account, access\.operatorPrincipals\.0/,
    );
  });

  it("accepts a filled-in config for deploy", () => {
    const account = "210987654321";
    const real = {
      ...exampleRaw(),
      account,
      access: { operatorPrincipals: [`arn:aws:iam::${account}:role/ops`] },
    };
    const config = parseInfraConfig(real, { deploy: true });
    expect(placeholderPaths(config)).toEqual([]);
  });

  it("refuses operator principals from another account", () => {
    const raw = {
      ...exampleRaw(),
      access: { operatorPrincipals: ["arn:aws:iam::111122223333:role/ops"] },
    };
    expect(() => parseInfraConfig(raw, { deploy: false })).toThrow(/not in account/);
  });

  it("rejects unknown keys, bad log retention and assumed-role sessions as operators", () => {
    expect(() => parseInfraConfig({ ...exampleRaw(), extra: 1 }, { deploy: false })).toThrow();
    expect(() =>
      parseInfraConfig({ ...exampleRaw(), logs: { retentionDays: 42 } }, { deploy: false }),
    ).toThrow(/retention/);
    const session = "arn:aws:sts::123456789012:assumed-role/ops/me";
    expect(() =>
      parseInfraConfig(
        { ...exampleRaw(), access: { operatorPrincipals: [session] } },
        { deploy: false },
      ),
    ).toThrow();
  });
});
