/**
 * What the host's bootstrap runs with, as pure functions of the config:
 * the script (`assets/bootstrap.sh`), its environment, and the command
 * that runs it. `host-stack.ts` embeds the script and env in the
 * `<name>-update-host` document. With `host.ssmDocuments: false` there is
 * no such document: `bin/emit-bootstrap.ts` writes the same two files for
 * the deployer to upload to the artifact bucket, and the stack outputs the
 * `AWS-RunShellScript` command that fetches and runs them. Both paths take
 * the env from `bootstrapEnv`, so they cannot drift; a test checks the
 * emitted env against the synthesized document.
 */
import { readFileSync } from "node:fs";
import type { InfraConfig } from "./config.js";
import { AWS_DOCUMENTS, resourceNames } from "./names.js";
import { ARTIFACT_KEYS, HOST_PATHS, HOST_VERSIONS } from "./versions.js";

/** The bootstrap script, as shipped (`assets/bootstrap.sh`). */
export const BOOTSTRAP_SCRIPT = readFileSync(
  new URL("../assets/bootstrap.sh", import.meta.url),
  "utf8",
);

/** Where the host keeps the script and its env (the directories are 0700, the script too). */
export const BOOTSTRAP_PATHS = {
  script: "/opt/sb/bootstrap.sh",
  env: "/etc/sb/bootstrap.env",
} as const;

/** Placeholder for the state volume id, before the host stack is deployed. */
export const STATE_VOLUME_PLACEHOLDER = "vol-REPLACE_ME";

/**
 * The bootstrap's arguments, none secret. `stateVolumeId` may be a CDK
 * token (the stack) or a literal (`emit-bootstrap`).
 */
export function bootstrapEnv(config: InfraConfig, stateVolumeId: string): Record<string, string> {
  const names = resourceNames(config);
  return {
    SB_ARTIFACT_BUCKET: names.artifactBucket,
    SB_REGION: config.region,
    SB_STATE_VOLUME_ID: stateVolumeId,
    SB_SANDBOX_UID: String(config.host.sandboxUid),
    SB_NODE_VERSION: HOST_VERSIONS.node.version,
    SB_NODE_SHA256: HOST_VERSIONS.node.sha256,
    SB_FC_VERSION: HOST_VERSIONS.firecracker.version,
    SB_FC_SHA256: HOST_VERSIONS.firecracker.sha256,
    SB_LOG_GROUP: names.controlPlaneLogGroup,
    SB_AUDIT_LOG_GROUP: names.auditLogGroup,
    SB_STATE_MOUNT: HOST_PATHS.stateMount,
    SB_APP_DIR: HOST_PATHS.app,
    SB_IMAGES_DIR: HOST_PATHS.images,
    SB_CONFIG_PATH: HOST_PATHS.config,
    SB_LOG_PATH: HOST_PATHS.log,
    SB_AUDIT_LOG_PATH: HOST_PATHS.auditLog,
    SB_KEY_CONTROL_PLANE: ARTIFACT_KEYS.controlPlane,
    SB_KEY_IMAGES_PREFIX: ARTIFACT_KEYS.imagesPrefix,
    SB_KEY_MANIFEST: ARTIFACT_KEYS.manifest,
    SB_KEY_HOST_CONFIG: ARTIFACT_KEYS.hostConfig,
  };
}

/** `KEY=VALUE` lines, no trailing newline. Values never need quoting (paths, names, hex). */
export function renderEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

/** What `emit-bootstrap` writes, by file name, with the artifact key each is uploaded to. */
export function emitBootstrap(
  config: InfraConfig,
  stateVolumeId: string = STATE_VOLUME_PLACEHOLDER,
): Record<"bootstrap.sh" | "bootstrap.env", { body: string; key: string }> {
  return {
    "bootstrap.sh": { body: BOOTSTRAP_SCRIPT, key: ARTIFACT_KEYS.bootstrapScript },
    "bootstrap.env": {
      body: `${renderEnv(bootstrapEnv(config, stateVolumeId))}\n`,
      key: ARTIFACT_KEYS.bootstrapEnv,
    },
  };
}

/** The one shell line that runs the bootstrap once its script and env are in place. */
export const RUN_BOOTSTRAP = `set -a; . ${BOOTSTRAP_PATHS.env}; set +a; exec ${BOOTSTRAP_PATHS.script}`;

/**
 * With `host.ssmDocuments: false`: the shell line `AWS-RunShellScript` runs
 * on the host. It fetches the uploaded script and env from the artifact
 * bucket into the paths, with the modes, the update-host document uses,
 * then runs the bootstrap. No quotes, so it embeds in `--parameters` as is.
 */
export function bootstrapCommandLine(config: InfraConfig): string {
  const s3 = `s3://${resourceNames(config).artifactBucket}`;
  const cp = (key: string, to: string) => `aws s3 cp --region ${config.region} ${s3}/${key} ${to}`;
  return [
    "set -eu",
    "install -d -m 0700 /etc/sb /opt/sb",
    cp(ARTIFACT_KEYS.bootstrapEnv, BOOTSTRAP_PATHS.env),
    cp(ARTIFACT_KEYS.bootstrapScript, BOOTSTRAP_PATHS.script),
    `chmod 0700 ${BOOTSTRAP_PATHS.script}`,
    RUN_BOOTSTRAP,
  ].join("; ");
}

/**
 * The `aws ssm send-command` that starts or updates the host with
 * `host.ssmDocuments: false` (the `BootstrapCommand` output). `instanceId`
 * may be a token. `AWS-RunShellScript`'s default execution timeout is
 * 3600 s, the update-host document's.
 */
export function bootstrapCommand(config: InfraConfig, instanceId: string): string {
  return [
    "aws ssm send-command",
    `--region ${config.region}`,
    `--document-name ${AWS_DOCUMENTS.runShellScript}`,
    `--instance-ids ${instanceId}`,
    `--parameters 'commands=["${bootstrapCommandLine(config)}"]'`,
  ].join(" ");
}
