import { AwsSolutionsChecks } from "cdk-nag";
import { describe, expect, it } from "vitest";
import { synth } from "./synth.js";

describe("cdk-nag AwsSolutions", () => {
  it("reports no finding that is not acknowledged with a reason", () => {
    const { stacks } = synth();
    stacks.app.synth();
    const report = new AwsSolutionsChecks(stacks.app).validateScope(stacks.app);
    const findings = report.violations.flatMap((v) =>
      v.violatingResources.map((r) => `${v.ruleName} ${r.resourceLogicalId} (${r.templatePath})`),
    );
    expect(findings).toEqual([]);
    expect(report.success).toBe(true);
  });
});
