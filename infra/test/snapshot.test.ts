import { describe, expect, it } from "vitest";
import { existingConfig, synth, synthAny } from "./synth.js";

/**
 * Asset object keys are content hashes of CDK's own bundled handlers: they
 * change with every aws-cdk-lib release and are not part of our design.
 */
function normalize(template: unknown): unknown {
  return JSON.parse(
    JSON.stringify(template).replace(/"[0-9a-f]{64}\.(zip|json)"/g, '"<asset-hash>.$1"'),
  );
}

/**
 * One snapshot per stack, synthesized from `config/example.json`. A diff
 * here is an infrastructure change: review it like one.
 */
describe("stack snapshots", () => {
  const { templates } = synth();
  for (const [name, template] of Object.entries(templates)) {
    it(`${name} matches its snapshot`, () => {
      expect(normalize(template.toJSON())).toMatchSnapshot();
    });
  }
});

/**
 * `config/example.existing.json`: an existing VPC, buckets, log groups,
 * instance role and secrets, so only the host stack is synthesized.
 */
describe("stack snapshots, existing environment", () => {
  const { templates } = synthAny(existingConfig());
  for (const [name, template] of Object.entries(templates)) {
    it(`${name} matches its snapshot`, () => {
      expect(normalize(template.toJSON())).toMatchSnapshot();
    });
  }
});
