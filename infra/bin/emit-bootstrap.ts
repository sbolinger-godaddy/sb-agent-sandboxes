#!/usr/bin/env node
/**
 * Writes the host's bootstrap for `host.ssmDocuments: false` (docs/aws.md,
 * "Guard hooks and resource allow-lists"): `bootstrap.sh`, the script as
 * shipped, and `bootstrap.env`, the environment the `<name>-update-host`
 * document would embed. The deployer uploads both to the artifact bucket,
 * and the host stack's `BootstrapCommand` output fetches and runs them
 * through `AWS-RunShellScript`. The env comes from the same function the
 * host stack uses (`src/bootstrap.ts`), so the two cannot drift.
 *
 *   pnpm --filter infra emit-bootstrap -c config=config/prod.local.json --out ../bootstrap \
 *     --state-volume-id vol-0123456789abcdef0
 *
 * The env names the state volume, which exists only after the host stack is
 * deployed: pass its `StateVolumeId` output (until then it reads
 * `vol-REPLACE_ME`, and the bootstrap stops at "state volume ... is not attached").
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { emitBootstrap, STATE_VOLUME_PLACEHOLDER } from "../src/bootstrap.js";
import { loadInfraConfig, placeholderPaths } from "../src/config.js";
import { resourceNames } from "../src/names.js";

const { values } = parseArgs({
  options: {
    context: { type: "string", short: "c", multiple: true, default: [] },
    out: { type: "string" },
    "state-volume-id": { type: "string", default: STATE_VOLUME_PLACEHOLDER },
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
if (!values.out) throw new Error("emit-bootstrap: --out <dir> is required");
const config = loadInfraConfig(context.get("config"), { deploy: false });
const volumeId = values["state-volume-id"];
if (!/^vol-(?:[0-9a-f]{8}|[0-9a-f]{17})$/.test(volumeId) && volumeId !== STATE_VOLUME_PLACEHOLDER) {
  throw new Error(`--state-volume-id ${volumeId} is not an EBS volume id`);
}

const left = placeholderPaths(config);
if (left.length > 0) {
  console.error(`emit-bootstrap: placeholder values in ${left.join(", ")}; fill them in first.`);
}
if (volumeId === STATE_VOLUME_PLACEHOLDER) {
  console.error(
    `emit-bootstrap: the env names ${STATE_VOLUME_PLACEHOLDER}; re-run with --state-volume-id <StateVolumeId> after the host deploy.`,
  );
}
if (config.host.ssmDocuments) {
  console.error(
    "emit-bootstrap: host.ssmDocuments is true, so the update-host document already carries these; the files are for reference only.",
  );
}

const files = emitBootstrap(config, volumeId);
mkdirSync(values.out, { recursive: true });
const bucket = resourceNames(config).artifactBucket;
for (const [name, { body, key }] of Object.entries(files)) {
  writeFileSync(join(values.out, name), body);
  console.error(
    `emit-bootstrap: wrote ${join(values.out, name)}; upload it to s3://${bucket}/${key}`,
  );
}
