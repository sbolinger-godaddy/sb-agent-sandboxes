#!/usr/bin/env node
/**
 * Prints the IAM documents an IAM owner creates out of band when the
 * deployer may not (docs/aws.md, "Deploying into an existing VPC and
 * account baseline"): the instance role's trust policy, permissions policy
 * and managed policies, and the operator policy. They come from the same
 * functions the host stack uses (`src/policies.ts`), so they cannot drift.
 *
 *   pnpm --filter infra emit-policies -c config=config/prod.local.json
 *   pnpm --filter infra emit-policies -c config=config/prod.local.json --out ../policies
 *   pnpm --filter infra emit-policies -c config=... --instance-id i-0123456789abcdef0
 *
 * Without `--out` it prints one JSON object to stdout. With it, it writes
 * one file per document. The operator policy names the host instance, which
 * exists only after the host stack is deployed: pass its `HostInstanceId`
 * output as `--instance-id` (until then it reads `i-REPLACE_ME`).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadInfraConfig, placeholderPaths } from "../src/config.js";
import { emitPolicies, INSTANCE_ID_PLACEHOLDER } from "../src/policies.js";

const { values } = parseArgs({
  options: {
    context: { type: "string", short: "c", multiple: true, default: [] },
    out: { type: "string" },
    "instance-id": { type: "string", default: INSTANCE_ID_PLACEHOLDER },
  },
  strict: true,
});

// `-c config=<path>`, as for `cdk synth`; other context keys are ignored.
const context = new Map(
  values.context.map((kv) => {
    const at = kv.indexOf("=");
    return at < 0 ? [kv, ""] : [kv.slice(0, at), kv.slice(at + 1)];
  }),
);
const config = loadInfraConfig(context.get("config"), { deploy: false });
const instanceId = values["instance-id"];
if (
  !/^i-(?:[0-9a-f]{8}|[0-9a-f]{17})$/.test(instanceId) &&
  instanceId !== INSTANCE_ID_PLACEHOLDER
) {
  throw new Error(`--instance-id ${instanceId} is not an EC2 instance id`);
}
const policies = emitPolicies(config, instanceId);

const left = placeholderPaths(config);
if (left.length > 0) {
  console.error(`emit-policies: placeholder values in ${left.join(", ")}; fill them in first.`);
}
if (instanceId === INSTANCE_ID_PLACEHOLDER) {
  console.error(
    "emit-policies: the operator policy names i-REPLACE_ME; re-run with --instance-id <HostInstanceId> after the host deploy.",
  );
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
if (values.out) {
  mkdirSync(values.out, { recursive: true });
  const files: Record<string, unknown> = {
    "instance-role.trust-policy.json": policies.instanceRole.trustPolicy,
    "instance-role.policy.json": policies.instanceRole.policy,
    "instance-role.managed-policy-arns.json": policies.instanceRole.managedPolicyArns,
    "operator.policy.json": policies.operatorPolicy.policy,
    "operator.attach-to.json": policies.operatorPolicy.attachTo,
  };
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(values.out, name), json(value));
    console.error(`emit-policies: wrote ${join(values.out, name)}`);
  }
} else {
  process.stdout.write(json(policies));
}
