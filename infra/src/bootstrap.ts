/**
 * What the host's bootstrap runs with, as pure functions of the config:
 * the script (`assets/bootstrap.sh`) and its environment. `host-stack.ts`
 * embeds both in the `<name>-update-host` document.
 */
import { readFileSync } from "node:fs";
import type { InfraConfig } from "./config.js";
import { resourceNames } from "./names.js";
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

/**
 * The bootstrap's arguments, none secret. `stateVolumeId` may be a CDK
 * token (the stack) or a literal.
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

/** The one shell line that runs the bootstrap once its script and env are in place. */
export const RUN_BOOTSTRAP = `set -a; . ${BOOTSTRAP_PATHS.env}; set +a; exec ${BOOTSTRAP_PATHS.script}`;
