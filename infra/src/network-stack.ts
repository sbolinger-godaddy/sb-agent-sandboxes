/**
 * Network: a VPC with private subnets only, plus the one public subnet per
 * AZ that a NAT gateway needs. Nothing else is ever placed in a public
 * subnet; the sandbox host has no public IP.
 *
 * Egress design (docs/aws.md, "Network"): AWS APIs the host calls on every
 * boot or request go through VPC endpoints, so instance-role credentials,
 * secret reads and operator SSM sessions never cross the NAT: a gateway
 * endpoint for S3 (free) and, by default, interface endpoints for SSM,
 * Secrets Manager, CloudWatch Logs and STS in the host's AZ. Egress-broker
 * traffic (GitHub, registries, LLM gateways) is arbitrary public internet
 * by design, so one NAT gateway stays; endpoints cannot replace it.
 *
 * Flow logs record all traffic to a CloudWatch log group.
 *
 * Not instantiated with `network.existing`: the host then goes into a VPC
 * someone else manages (docs/aws.md, "Deploying into an existing VPC").
 */
import { RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as logs from "aws-cdk-lib/aws-logs";
import type { Construct } from "constructs";
import type { InfraConfig } from "./config.js";
import { retention } from "./retention.js";

export interface NetworkStackProps extends StackProps {
  config: InfraConfig;
}

export class NetworkStack extends Stack {
  readonly vpc: ec2.Vpc;
  /** Security group of the interface endpoints; the host's SG is allowed to reach it on 443. */
  readonly endpointSecurityGroup: ec2.SecurityGroup | undefined;

  private readonly zones: string[];

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);
    const { network } = props.config;
    if (network.existing) throw new Error("network.existing is set: there is no network stack");
    this.zones = network.availabilityZones;

    this.vpc = new ec2.Vpc(this, "Vpc", {
      ipAddresses: ec2.IpAddresses.cidr(network.cidr),
      availabilityZones: network.availabilityZones,
      natGateways: 1,
      restrictDefaultSecurityGroup: true,
      subnetConfiguration: [
        {
          name: "nat",
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 28,
          mapPublicIpOnLaunch: false,
        },
        { name: "private", subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
      ],
      gatewayEndpoints: {
        S3: { service: ec2.GatewayVpcEndpointAwsService.S3 },
      },
    });

    const flowLogs = new logs.LogGroup(this, "FlowLogs", {
      retention: retention(network.flowLogRetentionDays),
      removalPolicy: RemovalPolicy.RETAIN,
    });
    this.vpc.addFlowLog("FlowLog", {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(flowLogs),
      trafficType: ec2.FlowLogTrafficType.ALL,
    });

    if (network.interfaceEndpoints) {
      this.endpointSecurityGroup = new ec2.SecurityGroup(this, "EndpointSg", {
        vpc: this.vpc,
        description: "VPC interface endpoints: HTTPS from inside the VPC only",
        allowAllOutbound: false,
      });
      this.endpointSecurityGroup.addIngressRule(
        ec2.Peer.ipv4(network.cidr),
        ec2.Port.tcp(443),
        "HTTPS from the VPC",
      );
      const services: [string, ec2.InterfaceVpcEndpointAwsService][] = [
        ["Ssm", ec2.InterfaceVpcEndpointAwsService.SSM],
        ["SsmMessages", ec2.InterfaceVpcEndpointAwsService.SSM_MESSAGES],
        ["Ec2Messages", ec2.InterfaceVpcEndpointAwsService.EC2_MESSAGES],
        ["SecretsManager", ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER],
        ["Logs", ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS],
        ["Sts", ec2.InterfaceVpcEndpointAwsService.STS],
      ];
      for (const [name, service] of services) {
        this.vpc.addInterfaceEndpoint(name, {
          service,
          // The host's AZ only: endpoints are billed per AZ-hour.
          subnets: {
            subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
            availabilityZones: [network.availabilityZones[0] as string],
          },
          securityGroups: [this.endpointSecurityGroup],
          // The group's own rule admits the VPC by its literal CIDR.
          open: false,
          privateDnsEnabled: true,
        });
      }
    }
  }

  /** The configured zones: no context lookup, so synth needs no AWS credentials. */
  override get availabilityZones(): string[] {
    return this.zones;
  }
}
