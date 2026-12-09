/**
 * The infra config: every value that is specific to one operator's AWS
 * account lives here, in a gitignored `config/<name>.local.json`, never in
 * code. `config/example.json` shows the shape with placeholders, and
 * `config/example.existing.json` the existing-environment mode, which
 * imports a VPC, buckets, log groups and an instance role made out of band
 * instead of creating them (docs/aws.md).
 *
 * Public shape, private values (PLAN.md, "Infrastructure & repo hygiene"):
 * the CDK code holds the architecture; account, region, allowed principals
 * and the like come from this file and from the deployer's AWS profile.
 *
 * `cdk synth` with the example configs proves the code has nothing
 * environment-specific in it. A real deploy (`-c deploy=true`) refuses any
 * value that is still a placeholder.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";

/** The AWS documentation account; allowed only in non-deploy synths. */
export const PLACEHOLDER_ACCOUNT = "123456789012";
/** Marker for any other placeholder string in the example config. */
export const PLACEHOLDER_MARK = "REPLACE_ME";

/** The values CloudWatch Logs accepts for retention. */
export const LOG_RETENTION_DAYS = [
  1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288,
  3653,
];

const ROLE_OR_USER_ARN = /^arn:aws[a-z-]*:iam::\d{12}:(?:role|user)\/[\w+=,.@/-]+$/;
const ROLE_ARN = /^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]+$/;
const POLICY_ARN = /^arn:aws[a-z-]*:iam::\d{12}:policy\/[\w+=,.@/-]+$/;

/**
 * A string matching `re`, or one still holding `REPLACE_ME`, so the example
 * configs synthesize while a deploy refuses them (`placeholderPaths`).
 */
function placeholderOr(re: RegExp, what: string) {
  return z
    .string()
    .refine((s) => re.test(s) || s.includes(PLACEHOLDER_MARK), { message: `not ${what}` });
}

const AVAILABILITY_ZONE = /^[a-z]{2}(-[a-z]+)+-\d[a-z]$/;
const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const LOG_GROUP_NAME = /^[\w#./-]{1,512}$/;

/** Issues for `keys` that configure a resource the app would create, set next to `existing`. */
function refuseWithExisting<T extends object>(
  value: T,
  keys: (keyof T & string)[],
  section: string,
  ctx: z.RefinementCtx,
): void {
  for (const key of keys) {
    if (value[key] !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: `${section}.${key} configures what this app creates; remove it when ${section}.existing imports an existing one`,
      });
    }
  }
}

/**
 * Either the VPC this app creates (the default), or `existing`: a VPC
 * someone else manages, imported by id. With `existing` the network stack
 * is not instantiated at all (no VPC, NAT, endpoints or flow logs), and the
 * keys that configure it are refused rather than silently ignored.
 */
const NetworkSchema = z
  .strictObject({
    /** VPC CIDR; private subnets only. Default `10.42.0.0/16`. */
    cidr: z.string().optional(),
    /**
     * Availability zones, named explicitly so synth needs no AWS lookup.
     * The host and its state volume live in the first. Required unless
     * `existing` is set.
     */
    availabilityZones: z.array(z.string().regex(AVAILABILITY_ZONE)).min(1).max(3).optional(),
    /**
     * Interface endpoints for SSM, Secrets Manager, CloudWatch Logs and STS
     * in the host's AZ (S3 always gets a free gateway endpoint). Keeps
     * credentials, secret reads and operator sessions off the NAT path.
     * Default `true`.
     */
    interfaceEndpoints: z.boolean().optional(),
    /** Default 90. */
    flowLogRetentionDays: z.number().int().positive().optional(),
    /**
     * An existing VPC: its private subnets must route to a NAT (or other
     * egress), since the host pulls software, AWS API traffic and the egress
     * broker's upstreams through it. Each subnet names its AZ, because
     * synth makes no AWS lookup and the state volume must be created in the
     * host's AZ. The host goes in the first subnet.
     */
    existing: z
      .strictObject({
        vpcId: placeholderOr(/^vpc-[0-9a-f]{8}(?:[0-9a-f]{9})?$/, "a VPC id"),
        privateSubnets: z
          .array(
            z.strictObject({
              subnetId: placeholderOr(/^subnet-[0-9a-f]{8}(?:[0-9a-f]{9})?$/, "a subnet id"),
              availabilityZone: z.string().regex(AVAILABILITY_ZONE),
            }),
          )
          .min(1),
      })
      .optional(),
  })
  .superRefine((network, ctx) => {
    if (network.existing) {
      refuseWithExisting(
        network,
        ["cidr", "availabilityZones", "interfaceEndpoints", "flowLogRetentionDays"],
        "network",
        ctx,
      );
    } else if (!network.availabilityZones) {
      ctx.addIssue({
        code: "custom",
        path: ["availabilityZones"],
        message: "network.availabilityZones is required unless network.existing imports a VPC",
      });
    }
  })
  .transform((network): NetworkConfig => {
    if (network.existing) return { existing: network.existing };
    return {
      cidr: network.cidr ?? "10.42.0.0/16",
      availabilityZones: network.availabilityZones ?? [],
      interfaceEndpoints: network.interfaceEndpoints ?? true,
      flowLogRetentionDays: network.flowLogRetentionDays ?? 90,
    };
  });

export type ExistingNetwork = {
  vpcId: string;
  privateSubnets: { subnetId: string; availabilityZone: string }[];
};
export type NetworkConfig =
  | {
      existing?: undefined;
      cidr: string;
      availabilityZones: string[];
      interfaceEndpoints: boolean;
      flowLogRetentionDays: number;
    }
  | { existing: ExistingNetwork };

/**
 * The two log groups (control plane, egress audit): created with a
 * retention, or `existing` ones used by name.
 */
const LogsSchema = z
  .strictObject({
    /** Control plane and egress audit log retention; a CloudWatch Logs retention value. Default 365. */
    retentionDays: z
      .number()
      .int()
      .refine((d) => LOG_RETENTION_DAYS.includes(d), "not a CloudWatch Logs retention value")
      .optional(),
    existing: z
      .strictObject({
        controlPlaneLogGroupName: placeholderOr(LOG_GROUP_NAME, "a log group name"),
        egressAuditLogGroupName: placeholderOr(LOG_GROUP_NAME, "a log group name"),
      })
      .refine((e) => e.controlPlaneLogGroupName !== e.egressAuditLogGroupName, {
        path: ["egressAuditLogGroupName"],
        message: "the egress audit log needs its own group, apart from the control plane log",
      })
      .optional(),
  })
  .prefault({})
  .superRefine((logs, ctx) => {
    if (logs.existing) refuseWithExisting(logs, ["retentionDays"], "logs", ctx);
  })
  .transform(
    (logs): LogsConfig =>
      logs.existing ? { existing: logs.existing } : { retentionDays: logs.retentionDays ?? 365 },
  );

export type LogsConfig =
  | { existing?: undefined; retentionDays: number }
  | { existing: { controlPlaneLogGroupName: string; egressAuditLogGroupName: string } };

/**
 * The artifact and snapshot buckets: created (with an access-log bucket and
 * lifecycle rules), or `existing` ones used by name.
 */
const StorageSchema = z
  .strictObject({
    /** Noncurrent guest image versions are kept this long. Default 30. */
    imageNoncurrentDays: z.number().int().positive().optional(),
    /** Offloaded snapshots expire after this long (matches the idle delete policy). Default 14. */
    snapshotExpirationDays: z.number().int().positive().optional(),
    existing: z
      .strictObject({
        artifactBucketName: placeholderOr(BUCKET_NAME, "a bucket name"),
        snapshotBucketName: placeholderOr(BUCKET_NAME, "a bucket name"),
      })
      // The host may delete snapshot objects; one bucket for both would let it delete artifacts.
      .refine((e) => e.artifactBucketName !== e.snapshotBucketName, {
        path: ["snapshotBucketName"],
        message: "the snapshot bucket must not be the artifact bucket (the host deletes snapshots)",
      })
      .optional(),
  })
  .prefault({})
  .superRefine((storage, ctx) => {
    if (storage.existing) {
      refuseWithExisting(
        storage,
        ["imageNoncurrentDays", "snapshotExpirationDays"],
        "storage",
        ctx,
      );
    }
  })
  .transform(
    (storage): StorageConfig =>
      storage.existing
        ? { existing: storage.existing }
        : {
            imageNoncurrentDays: storage.imageNoncurrentDays ?? 30,
            snapshotExpirationDays: storage.snapshotExpirationDays ?? 14,
          },
  );

export type StorageConfig =
  | { existing?: undefined; imageNoncurrentDays: number; snapshotExpirationDays: number }
  | { existing: { artifactBucketName: string; snapshotBucketName: string } };

export const InfraConfigSchema = z
  .strictObject({
    /** Prefix of every stack, resource and secret name, e.g. `sb`. Lowercase. */
    name: z.string().regex(/^[a-z][a-z0-9-]{1,20}$/),
    /** Deployment target. Taken from the deployer's profile in practice; kept here so synth is deterministic. */
    account: z.string().regex(/^\d{12}$/),
    region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/),
    network: NetworkSchema,
    host: z
      .strictObject({
        /** A `.metal` type (KVM without nesting), or a nested-virtualization type (see docs/aws.md). */
        instanceType: z.string().default("c7i.metal-24xl"),
        /** Root volume (OS, Node, control plane code), GiB. */
        rootVolumeGb: z.number().int().min(30).default(50),
        /** The XFS state volume: jails, root filesystem copies, snapshots, SQLite. GiB. */
        stateVolumeGb: z.number().int().min(100).default(500),
        stateVolumeIops: z.number().int().min(3000).default(3000),
        stateVolumeThroughputMbps: z.number().int().min(125).default(250),
        /** Unprivileged uid/gid Firecracker runs as. */
        sandboxUid: z.number().int().min(1000).default(64000),
        /**
         * Turn on nested virtualization, for non-metal types that support it
         * (C8i, M8i, R8i and others; see docs/aws.md). Not needed on `.metal`.
         */
        nestedVirtualization: z.boolean().default(false),
        /**
         * Create the host's own SSM documents (`<name>-update-host`, run by an
         * association, and `<name>-api-port-forward`, pinned to the API
         * port). `false`, for accounts that forbid `AWS::SSM::Document` and
         * `AWS::SSM::Association`: the bootstrap is run through AWS's
         * `AWS-RunShellScript` (the `BootstrapCommand` output) from files
         * the deployer uploads (`pnpm emit-bootstrap`), and operators
         * port-forward with `AWS-StartPortForwardingSession`, whose port IAM
         * cannot pin (docs/aws.md).
         */
        ssmDocuments: z.boolean().default(true),
        /** SSM parameter naming the AMI; resolved once at launch, so later AMIs never replace the host. */
        amiParameter: z
          .string()
          .default("/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"),
        /**
         * An instance role created out of band (`pnpm emit-policies` prints
         * what it needs). The stack then creates only the instance profile
         * for it, and no role or policy.
         */
        existingInstanceRoleArn: z.string().regex(ROLE_ARN).optional(),
        /** An instance profile created out of band, used as is: the stack creates no IAM resource for the host. */
        existingInstanceProfileName: placeholderOr(
          /^[\w+=,.@-]{1,128}$/,
          "an instance profile name",
        ).optional(),
      })
      .prefault({})
      .refine((h) => !(h.existingInstanceRoleArn && h.existingInstanceProfileName), {
        path: ["existingInstanceProfileName"],
        message:
          "set host.existingInstanceRoleArn or host.existingInstanceProfileName, not both (the profile already names its role)",
      }),
    secrets: z
      .strictObject({
        /** Secrets Manager name prefix: secret `X` is `<prefix>/X`. Default `<name>`. */
        prefix: z
          .string()
          .regex(/^[A-Za-z0-9_+=.@-]+(?:\/[A-Za-z0-9_+=.@-]+)*$/)
          .optional(),
        /** Names created empty; the operator puts values out of band. */
        names: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)).default([]),
        /**
         * Create the secrets stack. `false`: the secrets under the prefix
         * already exist (made out of band); the host is granted read access
         * to `<prefix>/*` either way.
         */
        create: z.boolean().default(true),
      })
      .prefault({})
      .refine((s) => s.create || s.names.length === 0, {
        path: ["names"],
        message:
          "secrets.names lists secrets to create; leave it empty when secrets.create is false",
      }),
    logs: LogsSchema,
    storage: StorageSchema,
    access: z.strictObject({
      /**
       * IAM roles and users of this account that operate the system. The
       * stack attaches a policy letting them port-forward to the host's API
       * over SSM, and the host's control plane allows exactly these
       * principals (any session of a role) through its SigV4 authenticator.
       */
      operatorPrincipals: z.array(z.string().regex(ROLE_OR_USER_ARN)).min(1),
      /**
       * Create the operator policy and attach it to `operatorPrincipals`.
       * `false`, for accounts where the deployer may not touch IAM: the host
       * stack outputs the document (`OperatorPolicyDocument`) for an IAM
       * owner to create and attach out of band (`pnpm emit-policies`).
       */
      createOperatorPolicy: z.boolean().default(true),
    }),
    /**
     * What the control plane may call for LLM access (`sigv4-gateway`
     * providers), each scoped to the listed ARNs. Empty: nothing.
     */
    llm: z
      .strictObject({
        /** Roles the host may assume (`assumeRoleArn`). */
        assumeRoleArns: z.array(z.string().regex(ROLE_ARN)).default([]),
        /** API Gateway methods with IAM auth, e.g. `arn:aws:execute-api:<region>:<account>:<api-id>/<stage>/POST/*`. */
        executeApiArns: z
          .array(z.string().regex(/^arn:aws[a-z-]*:execute-api:[a-z0-9-]+:\d{12}:[\w/*.-]+$/))
          .default([]),
        /** Bedrock models or inference profiles the host may invoke directly. */
        bedrockArns: z
          .array(z.string().regex(/^arn:aws[a-z-]*:bedrock:[a-z0-9-]*:\d{0,12}:[\w/.:*-]+$/))
          .default([]),
      })
      .prefault({}),
    /**
     * How `cdk deploy` reaches the account (docs/aws.md). `default` assumes
     * the roles `cdk bootstrap` creates. `cli-credentials` deploys with the
     * caller's own credentials and needs only the bootstrap's staging bucket.
     * `legacy` (CDK's LegacyStackSynthesizer) deploys with the caller's own
     * credentials and, as long as no stack has a file asset, needs no
     * bootstrap at all: the CLI passes each template inline.
     */
    cdk: z
      .strictObject({
        synthesizer: z.enum(["default", "cli-credentials", "legacy"]).default("default"),
      })
      .prefault({}),
    iam: z
      .strictObject({
        /**
         * Prefix for the names of the IAM resources this app creates (the
         * instance role and profile, the operator policy), for accounts
         * whose deployer may only create roles matching a pattern such as
         * `team-custom-*`. Unset: CloudFormation generates the names.
         */
        namePrefix: z
          .string()
          .regex(/^[\w+=,.@-]{1,40}$/, "not a valid IAM name prefix")
          .optional(),
        /**
         * A managed policy to attach as the permissions boundary of the
         * instance role, for accounts whose service control policy refuses
         * `iam:CreateRole` without one. It caps what the role can ever do;
         * the role's own policy stays as narrow as before. Unset: none.
         */
        permissionsBoundaryArn: z.string().regex(POLICY_ARN).optional(),
      })
      .prefault({}),
    /** Tags on every resource. */
    tags: z.record(z.string(), z.string()).default({}),
  })
  .superRefine((config, ctx) => {
    // Runs even when a section already failed (zod reports every issue), so
    // its values may not have been transformed: read them defensively.
    const network = config.network as
      | { existing?: ExistingNetwork; availabilityZones?: string[] }
      | undefined;
    const zones: string[] = network?.existing
      ? network.existing.privateSubnets.map((s) => s.availabilityZone)
      : (network?.availabilityZones ?? []);
    zones.forEach((zone, i) => {
      if (!zone.startsWith(config.region)) {
        const path = network?.existing
          ? ["network", "existing", "privateSubnets", i, "availabilityZone"]
          : ["network", "availabilityZones", i];
        ctx.addIssue({
          code: "custom",
          path,
          message: `${zone} is not in region ${config.region}`,
        });
      }
    });
    if (config.cdk.synthesizer === "legacy" && network && !network.existing) {
      // The VPC's default-security-group restriction is a custom resource
      // whose Lambda code is a file asset, which needs the bootstrap bucket;
      // and the asset role it runs as is an IAM role.
      ctx.addIssue({
        code: "custom",
        path: ["cdk", "synthesizer"],
        message:
          "the legacy synthesizer is for existing environments: the network stack has a file asset; set network.existing or use another synthesizer",
      });
    }
  });

export type InfraConfig = z.infer<typeof InfraConfigSchema>;

/** `<name>` unless `secrets.prefix` is set. */
export function secretPrefix(config: InfraConfig): string {
  return config.secrets.prefix ?? config.name;
}

/** Every string value in the config, with its path. */
function strings(value: unknown, path: string[] = []): [string, string][] {
  if (typeof value === "string") return [[path.join("."), value]];
  if (Array.isArray(value)) return value.flatMap((v, i) => strings(v, [...path, String(i)]));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => strings(v, [...path, k]));
  }
  return [];
}

/** Paths still holding a placeholder (the documentation account or `REPLACE_ME`). */
export function placeholderPaths(config: InfraConfig): string[] {
  return strings(config)
    .filter(([, v]) => v.includes(PLACEHOLDER_ACCOUNT) || v.includes(PLACEHOLDER_MARK))
    .map(([path]) => path);
}

export function parseInfraConfig(raw: unknown, options: { deploy: boolean }): InfraConfig {
  const config = InfraConfigSchema.parse(raw);
  const foreign = [
    ...config.access.operatorPrincipals,
    ...config.llm.assumeRoleArns,
    ...(config.host.existingInstanceRoleArn ? [config.host.existingInstanceRoleArn] : []),
    ...(config.iam.permissionsBoundaryArn ? [config.iam.permissionsBoundaryArn] : []),
  ].filter((arn) => !arn.includes(`:${config.account}:`));
  if (foreign.length > 0) {
    throw new Error(`these principals are not in account ${config.account}: ${foreign.join(", ")}`);
  }
  if (options.deploy) {
    const left = placeholderPaths(config);
    if (left.length > 0) {
      throw new Error(
        `refusing to deploy with placeholder values in: ${left.join(", ")}. Copy config/example.json (or example.existing.json) to config/<name>.local.json and fill it in.`,
      );
    }
  }
  return config;
}

export function loadInfraConfig(path: string | undefined, options: { deploy: boolean }) {
  if (!path) {
    throw new Error(
      "no infra config: pass -c config=config/<name>.local.json (see config/example.json and docs/aws.md)",
    );
  }
  return parseInfraConfig(JSON.parse(readFileSync(path, "utf8")), options);
}
