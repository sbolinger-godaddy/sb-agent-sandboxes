/**
 * Storage:
 * - the **artifact bucket**: guest images (`images/`, with their
 *   `manifest.json`), the control plane bundle (`control-plane/sb.tgz`) and
 *   the host's control plane config (`config/sb.config.json`). Versioned,
 *   so a bad upload can be rolled back; noncurrent versions expire.
 * - the **snapshot bucket**: for offloading paused sandboxes' memory and
 *   disk (PLAN.md lifecycle step 3, "snapshotted to cheap storage"). The
 *   MVP keeps snapshots on the host's state volume; the bucket and the
 *   host's write access exist so offload needs no infra change. Objects
 *   expire after the idle-delete horizon.
 * - the **log groups**: the control plane's log, and the egress audit log on
 *   its own (PLAN.md: "All egress is logged"), so it can have its own
 *   retention and access.
 *
 * Every bucket: SSE (S3-managed keys), public access blocked, TLS only,
 * server access logs to a dedicated log bucket, retained on stack deletion.
 *
 * With `storage.existing` the stack creates no bucket: the two named ones
 * are imported (`artifacts`, `snapshots`), and whoever owns them owns their
 * encryption, versioning and lifecycle. With `logs.existing` it creates no
 * log group. The host stack only ever uses the names (`names.ts`).
 */
import { Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import type { Construct } from "constructs";
import type { InfraConfig } from "./config.js";
import { acknowledge } from "./nag.js";
import { resourceNames } from "./names.js";
import { retention } from "./retention.js";

export interface StorageStackProps extends StackProps {
  config: InfraConfig;
}

export class StorageStack extends Stack {
  readonly artifacts: s3.IBucket;
  readonly snapshots: s3.IBucket;
  readonly controlPlaneLogs: logs.ILogGroup;
  readonly auditLogs: logs.ILogGroup;

  constructor(scope: Construct, id: string, props: StorageStackProps) {
    super(scope, id, props);
    const { config } = props;
    const names = resourceNames(config);

    if (config.storage.existing) {
      this.artifacts = s3.Bucket.fromBucketName(this, "Artifacts", names.artifactBucket);
      this.snapshots = s3.Bucket.fromBucketName(this, "Snapshots", names.snapshotBucket);
    } else {
      [this.artifacts, this.snapshots] = this.buckets(config);
    }

    if (config.logs.existing) {
      this.controlPlaneLogs = logs.LogGroup.fromLogGroupName(
        this,
        "ControlPlaneLogs",
        names.controlPlaneLogGroup,
      );
      this.auditLogs = logs.LogGroup.fromLogGroupName(this, "EgressAuditLogs", names.auditLogGroup);
    } else {
      const { retentionDays } = config.logs;
      this.controlPlaneLogs = new logs.LogGroup(this, "ControlPlaneLogs", {
        logGroupName: names.controlPlaneLogGroup,
        retention: retention(retentionDays),
        removalPolicy: RemovalPolicy.RETAIN,
      });
      this.auditLogs = new logs.LogGroup(this, "EgressAuditLogs", {
        logGroupName: names.auditLogGroup,
        retention: retention(retentionDays),
        removalPolicy: RemovalPolicy.RETAIN,
      });
    }
  }

  /** The artifact and snapshot buckets, and the access-log bucket both log to. */
  private buckets(config: InfraConfig): [s3.Bucket, s3.Bucket] {
    const names = resourceNames(config);
    const { storage } = config;
    if (storage.existing) throw new Error("storage.existing is set: no buckets to create");

    const accessLogs = new s3.Bucket(this, "AccessLogs", {
      bucketName: names.accessLogBucket,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_PREFERRED,
      lifecycleRules: [{ expiration: Duration.days(365) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    acknowledge(accessLogs, [
      {
        id: "AwsSolutions-S1",
        reason: "This is the server access log bucket; logging it to itself would loop.",
      },
    ]);

    const bucket = (name: string, bucketName: string, rules: s3.LifecycleRule[]) =>
      new s3.Bucket(this, name, {
        bucketName,
        encryption: s3.BucketEncryption.S3_MANAGED,
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        enforceSSL: true,
        versioned: true,
        objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
        serverAccessLogsBucket: accessLogs,
        serverAccessLogsPrefix: `${name.toLowerCase()}/`,
        lifecycleRules: [{ abortIncompleteMultipartUploadAfter: Duration.days(7) }, ...rules],
        removalPolicy: RemovalPolicy.RETAIN,
      });

    return [
      bucket("Artifacts", names.artifactBucket, [
        { noncurrentVersionExpiration: Duration.days(storage.imageNoncurrentDays) },
      ]),
      bucket("Snapshots", names.snapshotBucket, [
        {
          expiration: Duration.days(storage.snapshotExpirationDays),
          noncurrentVersionExpiration: Duration.days(1),
        },
      ]),
    ];
  }
}
