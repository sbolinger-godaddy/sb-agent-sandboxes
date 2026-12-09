/**
 * Deterministic resource names, derived from the config, shared by the
 * stack that creates a resource and the stacks that grant access to it.
 * Building ARNs from names (rather than cross-stack tokens) keeps every IAM
 * statement literal, so each wildcard can be reviewed and acknowledged
 * exactly, and the host stack cannot accidentally widen a grant. With
 * `storage.existing` / `logs.existing` the names are the configured ones,
 * so the host's grants and bootstrap work the same whoever made them.
 */
import type { InfraConfig } from "./config.js";

export function resourceNames(config: InfraConfig) {
  const suffix = `${config.account}-${config.region}`;
  const buckets = config.storage.existing;
  const logs = config.logs.existing;
  return {
    /** Bucket names are global, so they carry the account and region. Or the existing ones. */
    artifactBucket: buckets?.artifactBucketName ?? `${config.name}-artifacts-${suffix}`,
    snapshotBucket: buckets?.snapshotBucketName ?? `${config.name}-snapshots-${suffix}`,
    accessLogBucket: `${config.name}-access-logs-${suffix}`,
    controlPlaneLogGroup: logs?.controlPlaneLogGroupName ?? `/${config.name}/control-plane`,
    auditLogGroup: logs?.egressAuditLogGroupName ?? `/${config.name}/egress-audit`,
    updateHostDocument: `${config.name}-update-host`,
    portForwardDocument: `${config.name}-api-port-forward`,
  };
}

/** `arn:<partition>:...` for this deployment's partition. */
export function partition(region: string): string {
  return region.startsWith("cn-") ? "aws-cn" : region.startsWith("us-gov-") ? "aws-us-gov" : "aws";
}

/** AWS-owned SSM documents, used instead of the host's own with `host.ssmDocuments: false`. */
export const AWS_DOCUMENTS = {
  runShellScript: "AWS-RunShellScript",
  portForward: "AWS-StartPortForwardingSession",
} as const;

/**
 * The documents operators update the host and port-forward with: this
 * deployment's own, or AWS's with `host.ssmDocuments: false`. An AWS-owned
 * document's ARN has an empty account field.
 */
export function operatorDocuments(config: InfraConfig): {
  updateHost: { name: string; arn: string };
  portForward: { name: string; arn: string };
} {
  const names = resourceNames(config);
  const own = config.host.ssmDocuments;
  const arn = (name: string) =>
    `arn:${partition(config.region)}:ssm:${config.region}:${own ? config.account : ""}:document/${name}`;
  const updateHost = own ? names.updateHostDocument : AWS_DOCUMENTS.runShellScript;
  const portForward = own ? names.portForwardDocument : AWS_DOCUMENTS.portForward;
  return {
    updateHost: { name: updateHost, arn: arn(updateHost) },
    portForward: { name: portForward, arn: arn(portForward) },
  };
}
