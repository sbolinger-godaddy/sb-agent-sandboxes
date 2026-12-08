/**
 * The sandbox host: one EC2 instance that runs the control plane, the
 * egress broker and every Firecracker microVM (PLAN.md, "Capacity target":
 * one host in MVP).
 *
 * - Amazon Linux 2023 (systemd, cgroup v2, nftables, XFS, the SSM agent and
 *   the AWS CLI preinstalled), x86_64.
 * - A `.metal` type by default, so KVM is native; a nested-virtualization
 *   type works too (`host.nestedVirtualization`).
 * - Private subnet, no public IP, no key pair, no inbound security group
 *   rule. Operators reach it only through SSM Session Manager.
 * - IMDSv2 required with a hop limit of 1, so nothing a hop away (a VM, a
 *   container) can obtain the instance role's credentials, even if routing
 *   allowed it (the sandbox firewall already drops it).
 * - A dedicated gp3 EBS volume for the state dir, formatted XFS with
 *   reflinks by the bootstrap, so each sandbox's root filesystem copy is a
 *   reflink rather than a 1+ GB copy (PR 4 review). Retained on deletion.
 * - User data runs `assets/bootstrap.sh`; the `<name>-update-host` SSM
 *   document re-runs it to roll out a new control plane bundle or images.
 *
 * The instance role is least privilege, every statement scoped to this
 * deployment's resources; the cdk-nag suppressions below name the few
 * places AWS requires a wildcard.
 */
import { readFileSync } from "node:fs";
import { Arn, CfnOutput, Fn, RemovalPolicy, Size, Stack, type StackProps, Tags } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ssm from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";
import type { InfraConfig } from "./config.js";
import { acknowledge } from "./nag.js";
import { partition, resourceNames } from "./names.js";
import { ARTIFACT_KEYS, HOST_PATHS, HOST_VERSIONS } from "./versions.js";

export interface HostStackProps extends StackProps {
  config: InfraConfig;
  vpc: ec2.IVpc;
  endpointSecurityGroup: ec2.ISecurityGroup | undefined;
  /** Secrets Manager name prefix the host may read (`<prefix>/*`). */
  secretPrefix: string;
}

/** IAM policy variable (not a JS template): the caller's user id. */
const AWS_USERID = ["$", "{aws:userid}"].join("");

/** The API's port on the host's loopback; SSM port-forwarding targets it. */
export const API_PORT = 7878;

const BOOTSTRAP = readFileSync(new URL("../assets/bootstrap.sh", import.meta.url), "utf8");

export class HostStack extends Stack {
  readonly instance: ec2.CfnInstance;
  readonly role: iam.Role;

  constructor(scope: Construct, id: string, props: HostStackProps) {
    super(scope, id, props);
    const { config } = props;
    const names = resourceNames(config);
    const az = config.network.availabilityZones[0] as string;

    const securityGroup = new ec2.SecurityGroup(this, "HostSg", {
      vpc: props.vpc,
      description:
        "Sandbox host: no inbound rules; outbound HTTPS/HTTP for AWS APIs and the egress broker",
      allowAllOutbound: false,
    });
    // The egress broker's upstreams (policy-defined hosts, any port a rule
    // lists) and package installs. Policy enforcement is the broker's job.
    securityGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "HTTPS");
    securityGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), "HTTP (dnf mirrors)");
    if (props.endpointSecurityGroup) {
      securityGroup.addEgressRule(props.endpointSecurityGroup, ec2.Port.tcp(443), "VPC endpoints");
    }
    acknowledge(securityGroup, [
      {
        id: "AwsSolutions-EC23",
        reason: "No inbound rules at all; the finding concerns the egress-only rules to 0.0.0.0/0.",
      },
    ]);

    this.role = new iam.Role(this, "HostRole", {
      assumedBy: new iam.ServicePrincipal("ec2.amazonaws.com"),
      description: "sb-agent-sandboxes sandbox host",
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName("AmazonSSMManagedInstanceCore")],
    });
    this.grantHost(config, props.secretPrefix);

    const stateVolume = new ec2.Volume(this, "StateVolume", {
      availabilityZone: az,
      size: Size.gibibytes(config.host.stateVolumeGb),
      volumeType: ec2.EbsDeviceVolumeType.GP3,
      iops: config.host.stateVolumeIops,
      throughput: config.host.stateVolumeThroughputMbps,
      encrypted: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // Everything that changes over time (the script, pinned versions,
    // paths) lives in the update-host document, which the association below
    // runs. User data stays a fixed stub: changing user data on a running
    // instance makes CloudFormation stop and start it (killing every VM),
    // and cloud-init would not re-run it anyway.
    const env: Record<string, string> = {
      SB_ARTIFACT_BUCKET: names.artifactBucket,
      SB_REGION: this.region,
      SB_STATE_VOLUME_ID: stateVolume.volumeId,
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
    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      "# sb sandbox host: configured by the update-host SSM document (see docs/aws.md).",
      "systemctl enable --now amazon-ssm-agent",
    );
    const launchTemplate = new ec2.CfnLaunchTemplate(this, "HostLaunchTemplate", {
      launchTemplateData: {
        metadataOptions: {
          httpTokens: "required",
          httpPutResponseHopLimit: 1,
          httpEndpoint: "enabled",
          instanceMetadataTags: "disabled",
        },
        ...(config.host.nestedVirtualization
          ? { cpuOptions: { nestedVirtualization: "enabled" } }
          : {}),
      },
    });

    const profile = new iam.CfnInstanceProfile(this, "HostProfile", {
      roles: [this.role.roleName],
    });
    const subnet = props.vpc.selectSubnets({
      subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
      availabilityZones: [az],
    }).subnets[0];
    if (!subnet) throw new Error(`no private subnet in ${az}`);

    this.instance = new ec2.CfnInstance(this, "Host", {
      imageId: ec2.MachineImage.resolveSsmParameterAtLaunch(config.host.amiParameter).getImage(this)
        .imageId,
      instanceType: config.host.instanceType,
      iamInstanceProfile: profile.ref,
      subnetId: subnet.subnetId,
      securityGroupIds: [securityGroup.securityGroupId],
      launchTemplate: {
        launchTemplateId: launchTemplate.ref,
        version: launchTemplate.attrLatestVersionNumber,
      },
      blockDeviceMappings: [
        {
          deviceName: "/dev/xvda",
          ebs: {
            volumeSize: config.host.rootVolumeGb,
            volumeType: "gp3",
            encrypted: true,
            deleteOnTermination: true,
          },
        },
      ],
      monitoring: true,
      disableApiTermination: true,
      userData: Fn.base64(userData.render()),
      tags: [{ key: "Name", value: `${config.name}-sandbox-host` }],
    });
    this.instance.node.addDependency(this.role);

    new ec2.CfnVolumeAttachment(this, "StateVolumeAttachment", {
      instanceId: this.instance.ref,
      volumeId: stateVolume.volumeId,
      device: "/dev/sdf",
    });

    this.ssmDocuments(config, env);
    this.operatorPolicy(config);

    new CfnOutput(this, "HostInstanceId", { value: this.instance.ref });
    new CfnOutput(this, "ArtifactBucket", { value: names.artifactBucket });
    Tags.of(this).add("sb:component", "sandbox-host");

    acknowledge(this.instance, [
      {
        id: "AwsSolutions-EC28",
        reason:
          "Detailed monitoring is on (Monitoring: true); the rule does not see it through the L1.",
      },
      {
        id: "AwsSolutions-EC29",
        reason:
          "Termination protection is on (DisableApiTermination: true); this is a single instance, not an ASG.",
      },
    ]);
  }

  /**
   * Least-privilege grants for the instance role, with literal ARNs (see
   * `names.ts`) and no action wildcards. Each resource wildcard is
   * acknowledged below with the reason AWS needs it.
   */
  private grantHost(config: InfraConfig, secretPrefix: string): void {
    const names = resourceNames(config);
    const p = partition(config.region);
    const bucket = (name: string) => `arn:${p}:s3:::${name}`;
    const logGroup = (name: string) =>
      `arn:${p}:logs:${config.region}:${config.account}:log-group:${name}`;
    const secrets = `arn:${p}:secretsmanager:${config.region}:${config.account}:secret:${secretPrefix}/*`;
    const wildcards: { resource: string; reason: string }[] = [];
    const allow = (actions: string[], resources: string[]) =>
      this.role.addToPolicy(new iam.PolicyStatement({ actions, resources }));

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

    acknowledge(this.role, [
      {
        id: "AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/AmazonSSMManagedInstanceCore]",
        reason:
          "AmazonSSMManagedInstanceCore is AWS's minimal policy for the SSM agent (Session Manager instead of SSH, and the update-host document).",
      },
      ...wildcards.map(({ resource, reason }) => ({
        id: `AwsSolutions-IAM5[Resource::${resource}]`,
        reason,
      })),
    ]);
  }

  /** `<name>-update-host` (re-run the bootstrap) and `<name>-api-port-forward` (the client path). */
  private ssmDocuments(config: InfraConfig, env: Record<string, string>): void {
    const names = resourceNames(config);
    const envFile = Object.entries(env)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    const update = new ssm.CfnDocument(this, "UpdateHostDocument", {
      name: names.updateHostDocument,
      documentType: "Command",
      // A changed script or env becomes a new version, never a replacement.
      updateMethod: "NewVersion",
      content: {
        schemaVersion: "2.2",
        description:
          "Configure the sandbox host: install pinned software, pull the control plane bundle, images and config from the artifact bucket, and (re)start the control plane. Idempotent.",
        mainSteps: [
          {
            action: "aws:runShellScript",
            name: "bootstrap",
            inputs: {
              timeoutSeconds: "3600",
              runCommand: [
                "set -euo pipefail",
                "install -d -m 0700 /etc/sb /opt/sb",
                `cat > /etc/sb/bootstrap.env <<'ENV'\n${envFile}\nENV`,
                `cat > /opt/sb/bootstrap.sh <<'SB_BOOTSTRAP'\n${BOOTSTRAP}SB_BOOTSTRAP`,
                "chmod 0700 /opt/sb/bootstrap.sh",
                "set -a; . /etc/sb/bootstrap.env; set +a; exec /opt/sb/bootstrap.sh",
              ],
            },
          },
        ],
      },
    });
    // Runs the latest document version when the host first registers with
    // SSM and whenever a deploy changes the document. The first run fails
    // until the artifacts are uploaded; `aws ssm send-command` re-runs it.
    new ssm.CfnAssociation(this, "UpdateHostAssociation", {
      name: update.ref,
      documentVersion: "$LATEST",
      targets: [{ key: "InstanceIds", values: [this.instance.ref] }],
      associationName: `${config.name}-configure-host`,
      maxConcurrency: "1",
      maxErrors: "0",
    });
    // Port forwarding to the API on the host's loopback only: the target
    // host is fixed, so this document cannot be used to reach anything else.
    new ssm.CfnDocument(this, "PortForwardDocument", {
      name: names.portForwardDocument,
      documentType: "Session",
      content: {
        schemaVersion: "1.0",
        description:
          "Forward a local port to the control plane API on the sandbox host's loopback.",
        sessionType: "Port",
        parameters: {
          localPortNumber: {
            type: "String",
            description: "Port on the operator's machine",
            allowedPattern: "^([1-9][0-9]{0,4})$",
            default: String(API_PORT),
          },
        },
        properties: {
          portNumber: String(API_PORT),
          localPortNumber: "{{ localPortNumber }}",
          type: "LocalPortForwarding",
        },
      },
    });
  }

  /**
   * A managed policy for the operator principals: start an SSM session on
   * this host with the port-forward document only, and end their own
   * sessions. Attached to roles/users of this account listed in config.
   */
  private operatorPolicy(config: InfraConfig): void {
    const names = resourceNames(config);
    const documentArn = (name: string) =>
      Arn.format({ service: "ssm", resource: "document", resourceName: name }, this);
    const instanceArn = Arn.format(
      { service: "ec2", resource: "instance", resourceName: this.instance.ref },
      this,
    );
    const principals = config.access.operatorPrincipals;
    const nameOf = (arn: string) => arn.split("/").pop() as string;
    // Attached through the policy's own Roles/Users, which works for
    // principals this stack does not own (addManagedPolicy on an imported
    // role would silently do nothing).
    const policy = new iam.ManagedPolicy(this, "OperatorPolicy", {
      roles: principals
        .filter((arn) => arn.includes(":role/"))
        .map((arn) => iam.Role.fromRoleArn(this, `Operator${nameOf(arn)}`, arn)),
      users: principals
        .filter((arn) => arn.includes(":user/"))
        .map((arn) => iam.User.fromUserArn(this, `Operator${nameOf(arn)}`, arn)),
      description: "sb-agent-sandboxes operators: port-forward to the control plane API over SSM",
      statements: [
        // SessionDocumentAccessCheck: without it, permission to start a
        // session on the instance implicitly grants the default
        // SSM-SessionManagerRunShell document, i.e. a root shell on the host.
        // With it, only documents listed here can be used.
        new iam.PolicyStatement({
          actions: ["ssm:StartSession"],
          resources: [instanceArn, documentArn(names.portForwardDocument)],
          conditions: { BoolIfExists: { "ssm:SessionDocumentAccessCheck": "true" } },
        }),
        new iam.PolicyStatement({
          actions: ["ssm:SendCommand"],
          resources: [instanceArn, documentArn(names.updateHostDocument)],
        }),
        // AWS's documented end-user pattern: only sessions the caller started
        // (the session-id tag is the caller's aws:userid, for users and role sessions).
        new iam.PolicyStatement({
          actions: ["ssm:TerminateSession", "ssm:ResumeSession", "ssmmessages:OpenDataChannel"],
          resources: [Arn.format({ service: "ssm", resource: "session", resourceName: "*" }, this)],
          conditions: {
            StringEquals: { "ssm:resourceTag/aws:ssmmessages:session-id": AWS_USERID },
          },
        }),
      ],
    });
    acknowledge(policy, [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "Session ids are random, so session/* is required; the statement is conditioned on the AWS-supplied aws:ssmmessages:session-id tag equalling the caller's aws:userid (AWS's documented end-user policy), so operators reach only their own sessions.",
      },
    ]);
  }
}
