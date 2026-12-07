/**
 * The infra config: every value that is specific to one operator's AWS
 * account lives here, in a gitignored `config/<name>.local.json`, never in
 * code. `config/example.json` shows the shape with placeholders.
 *
 * Public shape, private values (PLAN.md, "Infrastructure & repo hygiene"):
 * the CDK code holds the architecture; account, region, allowed principals
 * and the like come from this file and from the deployer's AWS profile.
 *
 * `cdk synth` with the example config proves the code has nothing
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

export const InfraConfigSchema = z.strictObject({
  /** Prefix of every stack, resource and secret name, e.g. `sb`. Lowercase. */
  name: z.string().regex(/^[a-z][a-z0-9-]{1,20}$/),
  /** Deployment target. Taken from the deployer's profile in practice; kept here so synth is deterministic. */
  account: z.string().regex(/^\d{12}$/),
  region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/),
  network: z.strictObject({
    /** VPC CIDR; private subnets only. */
    cidr: z.string().default("10.42.0.0/16"),
    /**
     * Availability zones, named explicitly so synth needs no AWS lookup.
     * The host and its state volume live in the first.
     */
    availabilityZones: z
      .array(z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d[a-z]$/))
      .min(1)
      .max(3),
    /**
     * Interface endpoints for SSM, Secrets Manager, CloudWatch Logs and STS
     * in the host's AZ (S3 always gets a free gateway endpoint). Keeps
     * credentials, secret reads and operator sessions off the NAT path.
     */
    interfaceEndpoints: z.boolean().default(true),
    flowLogRetentionDays: z.number().int().positive().default(90),
  }),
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
      /** SSM parameter naming the AMI; resolved once at launch, so later AMIs never replace the host. */
      amiParameter: z
        .string()
        .default("/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"),
    })
    .prefault({}),
  secrets: z
    .strictObject({
      /** Secrets Manager name prefix: secret `X` is `<prefix>/X`. Default `<name>`. */
      prefix: z
        .string()
        .regex(/^[A-Za-z0-9_+=.@-]+(?:\/[A-Za-z0-9_+=.@-]+)*$/)
        .optional(),
      /** Names created empty; the operator puts values out of band. */
      names: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)).default([]),
    })
    .prefault({}),
  logs: z
    .strictObject({
      /** Control plane and egress audit log retention; a CloudWatch Logs retention value. */
      retentionDays: z
        .number()
        .int()
        .refine((d) => LOG_RETENTION_DAYS.includes(d), "not a CloudWatch Logs retention value")
        .default(365),
    })
    .prefault({}),
  storage: z
    .strictObject({
      /** Noncurrent guest image versions are kept this long. */
      imageNoncurrentDays: z.number().int().positive().default(30),
      /** Offloaded snapshots expire after this long (matches the idle delete policy). */
      snapshotExpirationDays: z.number().int().positive().default(14),
    })
    .prefault({}),
  access: z.strictObject({
    /**
     * IAM roles and users of this account that operate the system. The
     * stack attaches a policy letting them port-forward to the host's API
     * over SSM, and the host's control plane allows exactly these
     * principals (any session of a role) through its SigV4 authenticator.
     */
    operatorPrincipals: z.array(z.string().regex(ROLE_OR_USER_ARN)).min(1),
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
  /** Tags on every resource. */
  tags: z.record(z.string(), z.string()).default({}),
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
  const foreign = [...config.access.operatorPrincipals, ...config.llm.assumeRoleArns].filter(
    (arn) => !arn.includes(`:${config.account}:`),
  );
  if (foreign.length > 0) {
    throw new Error(`these principals are not in account ${config.account}: ${foreign.join(", ")}`);
  }
  if (options.deploy) {
    const left = placeholderPaths(config);
    if (left.length > 0) {
      throw new Error(
        `refusing to deploy with placeholder values in: ${left.join(", ")}. Copy config/example.json to config/<name>.local.json and fill it in.`,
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
