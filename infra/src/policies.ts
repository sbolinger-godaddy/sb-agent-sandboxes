/**
 * The IAM the system needs, as pure functions of the config: the instance
 * role (trust, inline permissions, AWS managed policies) and the operator
 * policy. `host-stack.ts` builds its role and policies from these, and
 * `bin/emit-policies.ts` renders the same statements as JSON for an IAM
 * owner who creates them out of band (`host.existingInstanceRoleArn`,
 * `access.createOperatorPolicy: false`), so the two cannot drift. A test
 * checks the emitted documents against the synthesized template.
 *
 * Every resource is a literal ARN built from config (`names.ts`); the
 * wildcards AWS requires are returned with the reason, for cdk-nag.
 */
import { App, Stack } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import { type InfraConfig, secretPrefix } from "./config.js";
import { FEATURE_FLAGS } from "./flags.js";
import { operatorDocuments, partition, resourceNames } from "./names.js";

/** IAM policy variable (not a JS template): the caller's user id. */
const AWS_USERID = ["$", "{aws:userid}"].join("");

/** The service that assumes the instance role. */
export const HOST_ROLE_SERVICE = "ec2.amazonaws.com";

/** AWS managed policies on the instance role. */
export const HOST_MANAGED_POLICIES = ["AmazonSSMManagedInstanceCore"] as const;

export interface Wildcard {
  resource: string;
  reason: string;
}

export interface HostRolePolicy {
  statements: iam.PolicyStatement[];
  /** Resource wildcards in `statements`, each with the reason AWS needs it. */
  wildcards: Wildcard[];
}

/**
 * Least-privilege grants for the instance role, with literal ARNs and no
 * action wildcards.
 */
export function hostRoleStatements(config: InfraConfig): HostRolePolicy {
  const names = resourceNames(config);
  const p = partition(config.region);
  const bucket = (name: string) => `arn:${p}:s3:::${name}`;
  const logGroup = (name: string) =>
    `arn:${p}:logs:${config.region}:${config.account}:log-group:${name}`;
  const secrets = `arn:${p}:secretsmanager:${config.region}:${config.account}:secret:${secretPrefix(config)}/*`;
  const statements: iam.PolicyStatement[] = [];
  const wildcards: Wildcard[] = [];
  const allow = (actions: string[], resources: string[]) =>
    statements.push(new iam.PolicyStatement({ actions, resources }));

  // Guest images, the control plane bundle and the host config: read only.
  allow(["s3:ListBucket"], [bucket(names.artifactBucket)]);
  allow(["s3:GetObject"], [`${bucket(names.artifactBucket)}/*`]);
  wildcards.push({
    resource: `${bucket(names.artifactBucket)}/*`,
    reason:
      "Objects of this deployment's own artifact bucket; object keys are not known in advance.",
  });
  // Snapshot offload (bucket only in the MVP; see storage-stack.ts).
  allow(["s3:ListBucket"], [bucket(names.snapshotBucket)]);
  allow(
    ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
    [`${bucket(names.snapshotBucket)}/*`],
  );
  wildcards.push({
    resource: `${bucket(names.snapshotBucket)}/*`,
    reason: "Objects of this deployment's own snapshot bucket, one key per sandbox snapshot.",
  });
  // The CloudWatch agent ships the two log files to their own groups.
  for (const group of [names.controlPlaneLogGroup, names.auditLogGroup]) {
    // Both spellings of the group ARN: AWS is moving this action to the
    // plain ARN (without ':*').
    allow(["logs:DescribeLogStreams"], [logGroup(group), `${logGroup(group)}:*`]);
    allow(["logs:CreateLogStream", "logs:PutLogEvents"], [`${logGroup(group)}:log-stream:*`]);
    wildcards.push(
      {
        resource: `${logGroup(group)}:*`,
        reason:
          "DescribeLogStreams is authorized on the log group ARN, which IAM spells with a trailing ':*'.",
      },
      {
        resource: `${logGroup(group)}:log-stream:*`,
        reason:
          "Streams of this deployment's own log group, one per instance id (unknown until launch).",
      },
    );
  }
  // Secrets under this deployment's prefix, read only. Secrets Manager
  // appends a random suffix to every secret ARN, so a name prefix needs '*'.
  allow(["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"], [secrets]);
  wildcards.push({
    resource: secrets,
    reason:
      "Secrets under this deployment's prefix only; Secrets Manager ARNs end in a random suffix, so the prefix needs '*'.",
  });
  // ListSecrets has no resource-level permissions; AWS requires "*". It
  // returns names and metadata, never values.
  allow(["secretsmanager:ListSecrets"], ["*"]);
  wildcards.push({
    resource: "*",
    reason:
      "secretsmanager:ListSecrets supports no resource constraint (AWS requires '*'); it returns names, never values.",
  });
  const llm = config.llm;
  if (llm.assumeRoleArns.length > 0) allow(["sts:AssumeRole"], llm.assumeRoleArns);
  if (llm.executeApiArns.length > 0) allow(["execute-api:Invoke"], llm.executeApiArns);
  if (llm.bedrockArns.length > 0) {
    allow(["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"], llm.bedrockArns);
  }
  for (const arn of [...llm.executeApiArns, ...llm.bedrockArns].filter((a) => a.includes("*"))) {
    wildcards.push({
      resource: arn,
      reason:
        "An LLM gateway ARN the operator listed in config (llm.*Arns); its wildcard is the operator's choice.",
    });
  }
  return { statements, wildcards };
}

/**
 * The operator policy: start an SSM session on the host with the
 * port-forward document only, re-run the bootstrap, and end or resume
 * their own sessions. With `host.ssmDocuments` the documents are this
 * deployment's own, which pin the API port and run only the bootstrap.
 * Without, they are AWS's, which pin neither: `AWS-StartPortForwardingSession`
 * forwards to any port on the host, and `AWS-RunShellScript` runs any
 * command as root, so the policy then makes its principals host
 * administrators (docs/aws.md). `instanceArn` may be a CDK token (the
 * stack) or a literal (`emit-policies`).
 */
export function operatorStatements(
  config: InfraConfig,
  instanceArn: string,
): iam.PolicyStatement[] {
  const ssm = `arn:${partition(config.region)}:ssm:${config.region}:${config.account}`;
  const documents = operatorDocuments(config);
  return [
    // SessionDocumentAccessCheck: without it, permission to start a
    // session on the instance implicitly grants the default
    // SSM-SessionManagerRunShell document, i.e. a root shell on the host.
    // With it, only documents listed here can be used.
    new iam.PolicyStatement({
      actions: ["ssm:StartSession"],
      resources: [instanceArn, documents.portForward.arn],
      conditions: { BoolIfExists: { "ssm:SessionDocumentAccessCheck": "true" } },
    }),
    new iam.PolicyStatement({
      actions: ["ssm:SendCommand"],
      resources: [instanceArn, documents.updateHost.arn],
    }),
    // AWS's documented end-user pattern: only sessions the caller started
    // (the session-id tag is the caller's aws:userid, for users and role sessions).
    new iam.PolicyStatement({
      actions: ["ssm:TerminateSession", "ssm:ResumeSession", "ssmmessages:OpenDataChannel"],
      resources: [`${ssm}:session/*`],
      conditions: {
        StringEquals: { "ssm:resourceTag/aws:ssmmessages:session-id": AWS_USERID },
      },
    }),
  ];
}

/** `arn:<partition>:ec2:<region>:<account>:instance/<id>`; `id` may be a token. */
export function instanceArn(config: InfraConfig, id: string): string {
  return `arn:${partition(config.region)}:ec2:${config.region}:${config.account}:instance/${id}`;
}

/** An IAM policy document as JSON. */
export interface PolicyJson {
  Version: "2012-10-17";
  Statement: Record<string, unknown>[];
}

/** What an IAM owner creates out of band; `emit-policies` prints it. */
export interface EmittedPolicies {
  instanceRole: {
    /** The role's trust policy (`aws iam create-role --assume-role-policy-document`). */
    trustPolicy: PolicyJson;
    /** Its inline permissions policy (`aws iam put-role-policy`). */
    policy: PolicyJson;
    /** AWS managed policies to attach (`aws iam attach-role-policy`). */
    managedPolicyArns: string[];
    /** `iam.permissionsBoundaryArn`, if set (`aws iam create-role --permissions-boundary`). */
    permissionsBoundaryArn?: string;
  };
  operatorPolicy: {
    policy: PolicyJson;
    /** `access.operatorPrincipals`: the roles and users to attach it to. */
    attachTo: string[];
  };
}

/** Placeholder for the host's instance id, before the host stack is deployed. */
export const INSTANCE_ID_PLACEHOLDER = "i-REPLACE_ME";

/**
 * Renders the documents with the same feature flags and statement merging
 * (`minimizePolicies`) the app uses, so they equal the synthesized ones.
 * `hostInstanceId` is the `HostInstanceId` output, once deployed.
 */
export function emitPolicies(
  config: InfraConfig,
  hostInstanceId: string = INSTANCE_ID_PLACEHOLDER,
): EmittedPolicies {
  const app = new App();
  for (const [key, value] of Object.entries(FEATURE_FLAGS)) app.node.setContext(key, value);
  const stack = new Stack(app, "emit-policies", {
    env: { account: config.account, region: config.region },
  });
  const render = (statements: iam.PolicyStatement[]) =>
    stack.resolve(new iam.PolicyDocument({ statements })) as PolicyJson;
  const trust = new iam.PolicyStatement({
    actions: ["sts:AssumeRole"],
    principals: [new iam.ServicePrincipal(HOST_ROLE_SERVICE)],
  });
  const p = partition(config.region);
  return {
    instanceRole: {
      trustPolicy: render([trust]),
      policy: render(hostRoleStatements(config).statements),
      managedPolicyArns: HOST_MANAGED_POLICIES.map((name) => `arn:${p}:iam::aws:policy/${name}`),
      ...(config.iam.permissionsBoundaryArn
        ? { permissionsBoundaryArn: config.iam.permissionsBoundaryArn }
        : {}),
    },
    operatorPolicy: {
      policy: render(operatorStatements(config, instanceArn(config, hostInstanceId))),
      attachTo: config.access.operatorPrincipals,
    },
  };
}
