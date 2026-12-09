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
 * - User data is a fixed stub. `assets/bootstrap.sh` runs from the
 *   `<name>-update-host` SSM document, which an association runs on
 *   registration and on every change, and which operators re-run to roll
 *   out a new control plane bundle or images. With `host.ssmDocuments:
 *   false` (accounts that forbid SSM documents) it runs through AWS's
 *   `AWS-RunShellScript` instead (`BootstrapCommand` output, `bootstrap.ts`).
 *
 * The instance role is least privilege, every statement scoped to this
 * deployment's resources (`policies.ts`, which also names the few places
 * AWS requires a wildcard, for cdk-nag).
 *
 * In an existing environment (docs/aws.md) the host goes into an imported
 * VPC's subnet (`network.existing`), and its role or instance profile can be
 * one an IAM owner created out of band (`host.existingInstanceRoleArn`,
 * `host.existingInstanceProfileName`). The security group, the instance
 * and its state volume are the same in every mode.
 */
import {
  Annotations,
  CfnOutput,
  Fn,
  RemovalPolicy,
  Size,
  Stack,
  type StackProps,
  Tags,
} from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ssm from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";
import {
  BOOTSTRAP_PATHS,
  BOOTSTRAP_SCRIPT,
  bootstrapCommand,
  bootstrapEnv,
  RUN_BOOTSTRAP,
  renderEnv,
} from "./bootstrap.js";
import type { InfraConfig } from "./config.js";
import { acknowledge } from "./nag.js";
import { resourceNames } from "./names.js";
import {
  HOST_MANAGED_POLICIES,
  HOST_ROLE_SERVICE,
  hostRoleStatements,
  instanceArn,
  operatorStatements,
} from "./policies.js";

export interface HostStackProps extends StackProps {
  config: InfraConfig;
  /** The network stack's VPC; `undefined` with `network.existing`, which the host imports. */
  vpc: ec2.IVpc | undefined;
  endpointSecurityGroup: ec2.ISecurityGroup | undefined;
}

/** The API's port on the host's loopback; SSM port-forwarding targets it. */
export const API_PORT = 7878;

export class HostStack extends Stack {
  readonly instance: ec2.CfnInstance;
  /** The instance role: created here, imported, or `undefined` with an existing instance profile. */
  readonly role: iam.IRole | undefined;

  constructor(scope: Construct, id: string, props: HostStackProps) {
    super(scope, id, props);
    const { config } = props;
    const names = resourceNames(config);
    const { vpc, subnetId, az } = this.placement(config, props.vpc);

    const securityGroup = new ec2.SecurityGroup(this, "HostSg", {
      vpc,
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

    const { role, profileName, created } = this.identity(config);
    this.role = role;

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
    // runs (or, with `host.ssmDocuments: false`, in the files the
    // `BootstrapCommand` fetches). User data stays a fixed stub: changing
    // user data on a running instance makes CloudFormation stop and start
    // it (killing every VM), and cloud-init would not re-run it anyway.
    const env = bootstrapEnv(config, stateVolume.volumeId);
    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      "# sb sandbox host: configured by the update-host SSM document (see docs/aws.md).",
      "systemctl enable --now amazon-ssm-agent",
    );
    // The AMI and instance type are in the launch template, where some
    // account baselines require them. The AMI is there only. The instance
    // type is on the instance too, from the same value, because baselines
    // check it there as well; EC2 takes the instance's when both are set.
    const launchTemplate = new ec2.CfnLaunchTemplate(this, "HostLaunchTemplate", {
      launchTemplateData: {
        imageId: ec2.MachineImage.resolveSsmParameterAtLaunch(config.host.amiParameter).getImage(
          this,
        ).imageId,
        instanceType: config.host.instanceType,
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

    this.instance = new ec2.CfnInstance(this, "Host", {
      instanceType: config.host.instanceType,
      iamInstanceProfile: profileName,
      subnetId,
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
    // The role's policy must exist before the host's first bootstrap uses it.
    if (created) this.instance.node.addDependency(created);

    new ec2.CfnVolumeAttachment(this, "StateVolumeAttachment", {
      instanceId: this.instance.ref,
      volumeId: stateVolume.volumeId,
      device: "/dev/sdf",
    });

    if (config.host.ssmDocuments) {
      this.ssmDocuments(config, env);
    } else {
      new CfnOutput(this, "BootstrapCommand", {
        description:
          "Starts or updates the host through AWS-RunShellScript, after uploading pnpm emit-bootstrap's files (docs/aws.md).",
        value: bootstrapCommand(config, this.instance.ref),
      });
      new CfnOutput(this, "StateVolumeId", {
        description: "pnpm emit-bootstrap --state-volume-id",
        value: stateVolume.volumeId,
      });
    }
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
   * The VPC and subnet the host goes in: the network stack's private subnet
   * in the first configured AZ, or the first of `network.existing`'s
   * subnets, imported by id with no context lookup (synth stays
   * deterministic and needs no AWS credentials).
   */
  private placement(
    config: InfraConfig,
    created: ec2.IVpc | undefined,
  ): { vpc: ec2.IVpc; subnetId: string; az: string } {
    const { existing } = config.network;
    if (existing) {
      const [first] = existing.privateSubnets;
      if (!first) throw new Error("network.existing.privateSubnets is empty");
      const vpc = ec2.Vpc.fromVpcAttributes(this, "Vpc", {
        vpcId: existing.vpcId,
        availabilityZones: existing.privateSubnets.map((s) => s.availabilityZone),
        privateSubnetIds: existing.privateSubnets.map((s) => s.subnetId),
      });
      // Nothing here routes or reads a route table; the subnet id is all the host needs.
      Annotations.of(vpc).acknowledgeWarning(
        "@aws-cdk/aws-ec2:noSubnetRouteTableId",
        "The host only needs the subnet id; no route table is read or changed.",
      );
      return { vpc, subnetId: first.subnetId, az: first.availabilityZone };
    }
    if (!created) throw new Error("the host needs the network stack's VPC or network.existing");
    const az = config.network.availabilityZones[0] as string;
    const subnet = created.selectSubnets({
      subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
      availabilityZones: [az],
    }).subnets[0];
    if (!subnet) throw new Error(`no private subnet in ${az}`);
    return { vpc: created, subnetId: subnet.subnetId, az };
  }

  /**
   * The instance profile the host runs with, in one of three modes:
   * - default: a role with `hostRoleStatements` and an instance profile;
   * - `host.existingInstanceRoleArn`: that role, imported immutable (this
   *   stack adds no policy to it), and an instance profile for it;
   * - `host.existingInstanceProfileName`: that profile as is; no IAM
   *   resource at all.
   * Out-of-band roles get their documents from `pnpm emit-policies`.
   */
  private identity(config: InfraConfig): {
    role: iam.IRole | undefined;
    profileName: string;
    created: iam.Role | undefined;
  } {
    const { existingInstanceRoleArn, existingInstanceProfileName } = config.host;
    const prefix = config.iam.namePrefix;
    if (existingInstanceProfileName) {
      return { role: undefined, profileName: existingInstanceProfileName, created: undefined };
    }
    let role: iam.IRole;
    let created: iam.Role | undefined;
    if (existingInstanceRoleArn) {
      role = iam.Role.fromRoleArn(this, "HostRole", existingInstanceRoleArn, { mutable: false });
    } else {
      const boundary = config.iam.permissionsBoundaryArn;
      created = new iam.Role(this, "HostRole", {
        ...(prefix ? { roleName: `${prefix}${config.name}-host` } : {}),
        ...(boundary
          ? {
              permissionsBoundary: iam.ManagedPolicy.fromManagedPolicyArn(
                this,
                "HostRoleBoundary",
                boundary,
              ),
            }
          : {}),
        assumedBy: new iam.ServicePrincipal(HOST_ROLE_SERVICE),
        description: "sb-agent-sandboxes sandbox host",
        managedPolicies: HOST_MANAGED_POLICIES.map((name) =>
          iam.ManagedPolicy.fromAwsManagedPolicyName(name),
        ),
      });
      const { statements, wildcards } = hostRoleStatements(config);
      for (const statement of statements) created.addToPolicy(statement);
      acknowledge(created, [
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
      role = created;
    }
    const profile = new iam.CfnInstanceProfile(this, "HostProfile", {
      ...(prefix ? { instanceProfileName: `${prefix}${config.name}-host` } : {}),
      roles: [role.roleName],
    });
    return { role, profileName: profile.ref, created };
  }

  /** `<name>-update-host` (re-run the bootstrap) and `<name>-api-port-forward` (the client path). */
  private ssmDocuments(config: InfraConfig, env: Record<string, string>): void {
    const names = resourceNames(config);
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
                `cat > ${BOOTSTRAP_PATHS.env} <<'ENV'\n${renderEnv(env)}\nENV`,
                `cat > ${BOOTSTRAP_PATHS.script} <<'SB_BOOTSTRAP'\n${BOOTSTRAP_SCRIPT}SB_BOOTSTRAP`,
                `chmod 0700 ${BOOTSTRAP_PATHS.script}`,
                RUN_BOOTSTRAP,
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
   * A managed policy for the operator principals (`operatorStatements`),
   * attached to the roles/users of this account listed in config. With
   * `access.createOperatorPolicy: false` the stack outputs the document
   * instead, for an IAM owner to create and attach.
   */
  private operatorPolicy(config: InfraConfig): void {
    const document = new iam.PolicyDocument({
      statements: operatorStatements(config, instanceArn(config, this.instance.ref)),
    });
    if (!config.access.createOperatorPolicy) {
      new CfnOutput(this, "OperatorPolicyDocument", {
        description:
          "Create this policy out of band and attach it to access.operatorPrincipals (docs/aws.md).",
        value: Stack.of(this).toJsonString(document),
      });
      return;
    }
    const principals = config.access.operatorPrincipals;
    const nameOf = (arn: string) => arn.split("/").pop() as string;
    // Attached through the policy's own Roles/Users, which works for
    // principals this stack does not own (addManagedPolicy on an imported
    // role would silently do nothing).
    const policy = new iam.ManagedPolicy(this, "OperatorPolicy", {
      ...(config.iam.namePrefix
        ? { managedPolicyName: `${config.iam.namePrefix}${config.name}-operator` }
        : {}),
      roles: principals
        .filter((arn) => arn.includes(":role/"))
        .map((arn) => iam.Role.fromRoleArn(this, `Operator${nameOf(arn)}`, arn)),
      users: principals
        .filter((arn) => arn.includes(":user/"))
        .map((arn) => iam.User.fromUserArn(this, `Operator${nameOf(arn)}`, arn)),
      description: "sb-agent-sandboxes operators: port-forward to the control plane API over SSM",
      document,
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
