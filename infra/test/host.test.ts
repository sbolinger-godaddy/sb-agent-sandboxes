import { Match } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { HOST_PATHS } from "../src/versions.js";
import { exampleConfig, synth } from "./synth.js";

type Statement = { Action: string | string[]; Resource: unknown; Effect: string };

function statements(template: ReturnType<typeof synth>["templates"]["host"], type: string) {
  return Object.values(template.findResources(type)).flatMap(
    (r) => (r.Properties.PolicyDocument.Statement as Statement[]) ?? [],
  );
}
const actions = (s: Statement) => (Array.isArray(s.Action) ? s.Action : [s.Action]);

describe("sandbox host", () => {
  const { templates } = synth();
  const host = templates.host;

  it("requires IMDSv2 with a hop limit of 1", () => {
    host.hasResourceProperties("AWS::EC2::LaunchTemplate", {
      LaunchTemplateData: {
        MetadataOptions: { HttpTokens: "required", HttpPutResponseHopLimit: 1 },
      },
    });
  });

  it("has no public IP, no key pair and no inbound rule", () => {
    const [instance] = Object.values(host.findResources("AWS::EC2::Instance"));
    expect(instance?.Properties.KeyName).toBeUndefined();
    expect(instance?.Properties.NetworkInterfaces).toBeUndefined();
    host.hasResourceProperties("AWS::EC2::SecurityGroup", {
      SecurityGroupIngress: Match.absent(),
    });
    expect(host.findResources("AWS::EC2::SecurityGroupIngress")).toEqual({});
    templates.network.hasResourceProperties("AWS::EC2::Subnet", {
      MapPublicIpOnLaunch: false,
    });
  });

  it("uses the configured .metal type and a dedicated encrypted gp3 state volume", () => {
    // In the launch template (some account baselines require it there) and
    // on the instance (they check it there too), from the same value.
    host.hasResourceProperties("AWS::EC2::LaunchTemplate", {
      LaunchTemplateData: { InstanceType: "c7i.metal-24xl" },
    });
    host.hasResourceProperties("AWS::EC2::Instance", { InstanceType: "c7i.metal-24xl" });
    host.hasResourceProperties("AWS::EC2::Volume", {
      VolumeType: "gp3",
      Size: 500,
      Encrypted: true,
      AvailabilityZone: "us-east-1a",
    });
    host.hasResource("AWS::EC2::Volume", { DeletionPolicy: "Retain" });
  });

  it("takes the AMI from the launch template only, resolved from the public parameter at launch", () => {
    host.hasResourceProperties("AWS::EC2::LaunchTemplate", {
      LaunchTemplateData: {
        ImageId:
          "resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64",
      },
    });
    const [instance] = Object.values(host.findResources("AWS::EC2::Instance"));
    expect(instance?.Properties.ImageId).toBeUndefined();
    expect(instance?.Properties.LaunchTemplate).toEqual({
      LaunchTemplateId: { Ref: "HostLaunchTemplate" },
      Version: { "Fn::GetAtt": ["HostLaunchTemplate", "LatestVersionNumber"] },
    });
  });

  it("keeps user data a fixed stub, so changing the bootstrap never stops the host", () => {
    const [instance] = Object.values(host.findResources("AWS::EC2::Instance"));
    const userData = JSON.stringify(instance?.Properties.UserData);
    expect(userData).not.toContain("bootstrap");
    const changed = synth(exampleConfig({ host: { ...exampleConfig().host, sandboxUid: 65000 } }))
      .templates.host;
    const [other] = Object.values(changed.findResources("AWS::EC2::Instance"));
    expect(other?.Properties.UserData).toEqual(instance?.Properties.UserData);
    host.hasResourceProperties("AWS::SSM::Association", {
      DocumentVersion: "$LATEST",
      Targets: [{ Key: "InstanceIds", Values: [{ Ref: "Host" }] }],
    });
    host.hasResourceProperties("AWS::SSM::Document", { UpdateMethod: "NewVersion" });
  });

  it("formats the state volume as XFS and runs the control plane as a systemd service", () => {
    const userData = JSON.stringify(host.findResources("AWS::SSM::Document"));
    expect(userData).toContain("mkfs.xfs -m reflink=1");
    expect(userData).toContain("sha256sum --check");
    expect(userData).toContain("useradd --system --uid");
    expect(userData).toContain("/etc/systemd/system/sb.service");
    expect(userData).toContain(HOST_PATHS.stateMount);
  });

  it("enables nested virtualization only when configured", () => {
    const nested = synth(
      exampleConfig({
        host: { ...exampleConfig().host, instanceType: "c8i.4xlarge", nestedVirtualization: true },
      }),
    ).templates.host;
    nested.hasResourceProperties("AWS::EC2::LaunchTemplate", {
      LaunchTemplateData: { CpuOptions: { NestedVirtualization: "enabled" } },
    });
    host.hasResourceProperties("AWS::EC2::LaunchTemplate", {
      LaunchTemplateData: { CpuOptions: Match.absent() },
    });
  });

  it("attaches iam.permissionsBoundaryArn to the instance role, and none otherwise", () => {
    const arn = "arn:aws:iam::123456789012:policy/team-boundary";
    const t = synth(exampleConfig({ iam: { permissionsBoundaryArn: arn } })).templates.host;
    t.hasResourceProperties("AWS::IAM::Role", { PermissionsBoundary: arn });
    for (const r of Object.values(templates.host.findResources("AWS::IAM::Role"))) {
      expect(
        (r as { Properties: Record<string, unknown> }).Properties.PermissionsBoundary,
      ).toBeUndefined();
    }
  });

  it("names the IAM resources with iam.namePrefix when set, and lets CloudFormation name them otherwise", () => {
    const t = synth(exampleConfig({ iam: { namePrefix: "team-custom-" } })).templates.host;
    t.hasResourceProperties("AWS::IAM::Role", { RoleName: "team-custom-sb-host" });
    t.hasResourceProperties("AWS::IAM::InstanceProfile", {
      InstanceProfileName: "team-custom-sb-host",
    });
    t.hasResourceProperties("AWS::IAM::ManagedPolicy", {
      ManagedPolicyName: "team-custom-sb-operator",
    });
    for (const [type, key] of [
      ["AWS::IAM::Role", "RoleName"],
      ["AWS::IAM::InstanceProfile", "InstanceProfileName"],
      ["AWS::IAM::ManagedPolicy", "ManagedPolicyName"],
    ] as const) {
      for (const r of Object.values(templates.host.findResources(type))) {
        expect((r as { Properties: Record<string, unknown> }).Properties[key]).toBeUndefined();
      }
    }
  });

  it("grants the instance role no service-wide or IAM actions", () => {
    const all = statements(host, "AWS::IAM::Policy");
    expect(all.length).toBeGreaterThan(0);
    for (const s of all) {
      for (const action of actions(s)) {
        expect(action).not.toMatch(/\*/);
        expect(action).not.toMatch(/^iam:/);
        expect(action).not.toBe("secretsmanager:*");
      }
    }
  });

  it("uses '*' as a resource only for secretsmanager:ListSecrets", () => {
    const star = statements(host, "AWS::IAM::Policy").filter((s) => s.Resource === "*");
    expect(star.flatMap(actions)).toEqual(["secretsmanager:ListSecrets"]);
  });

  it("reads secrets only under the configured prefix", () => {
    const read = statements(host, "AWS::IAM::Policy").find((s) =>
      actions(s).includes("secretsmanager:GetSecretValue"),
    );
    expect(read?.Resource).toBe("arn:aws:secretsmanager:us-east-1:123456789012:secret:sb/*");
    expect(actions(read as Statement).sort()).toEqual([
      "secretsmanager:DescribeSecret",
      "secretsmanager:GetSecretValue",
    ]);
  });

  it("grants LLM gateway access only to the listed ARNs", () => {
    const base = exampleConfig();
    const config = exampleConfig({
      llm: {
        assumeRoleArns: ["arn:aws:iam::123456789012:role/llm-gateway-caller"],
        executeApiArns: ["arn:aws:execute-api:us-east-1:123456789012:abc123/prod/POST/*"],
        bedrockArns: [],
      },
    });
    const all = statements(synth(config).templates.host, "AWS::IAM::Policy");
    expect(all.find((s) => actions(s).includes("sts:AssumeRole"))?.Resource).toBe(
      config.llm.assumeRoleArns[0],
    );
    expect(all.find((s) => actions(s).includes("execute-api:Invoke"))?.Resource).toBe(
      config.llm.executeApiArns[0],
    );
    expect(
      statements(synth(base).templates.host, "AWS::IAM::Policy").flatMap(actions),
    ).not.toContain("sts:AssumeRole");
  });

  it("lets operators port-forward and update the host, nothing else", () => {
    const operator = statements(host, "AWS::IAM::ManagedPolicy") as (Statement & {
      Condition?: Record<string, Record<string, string>>;
    })[];
    expect(operator.flatMap(actions).sort()).toEqual([
      "ssm:ResumeSession",
      "ssm:SendCommand",
      "ssm:StartSession",
      "ssm:TerminateSession",
      "ssmmessages:OpenDataChannel",
    ]);
    // Without this condition, StartSession on the instance grants the default shell document.
    const start = operator.find((s) => actions(s).includes("ssm:StartSession"));
    expect(start?.Condition).toEqual({
      BoolIfExists: { "ssm:SessionDocumentAccessCheck": "true" },
    });
    expect(JSON.stringify(start?.Resource)).not.toContain("SSM-SessionManagerRunShell");
    const own = operator.find((s) => actions(s).includes("ssm:TerminateSession"));
    expect(own?.Condition).toEqual({
      // The IAM policy variable, literally.
      StringEquals: { "ssm:resourceTag/aws:ssmmessages:session-id": "$" + "{aws:userid}" },
    });
    host.hasResourceProperties("AWS::SSM::Document", {
      DocumentType: "Session",
      Content: Match.objectLike({ properties: Match.objectLike({ portNumber: "7878" }) }),
    });
  });
});

describe("network, storage and secrets", () => {
  const { templates } = synth();

  it("has flow logs on all traffic and endpoints for the AWS APIs the host uses", () => {
    templates.network.hasResourceProperties("AWS::EC2::FlowLog", { TrafficType: "ALL" });
    const endpoints = Object.values(templates.network.findResources("AWS::EC2::VPCEndpoint"));
    const services = JSON.stringify(endpoints.map((e) => e.Properties.ServiceName));
    for (const service of [
      "ssm",
      "ssmmessages",
      "ec2messages",
      "secretsmanager",
      "logs",
      "sts",
      "s3",
    ]) {
      expect(services).toContain(`.${service}`);
    }
  });

  it("encrypts, versions and blocks public access on every bucket", () => {
    const buckets = Object.values(templates.storage.findResources("AWS::S3::Bucket"));
    expect(buckets).toHaveLength(3);
    for (const bucket of buckets) {
      expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      });
      expect(bucket.Properties.BucketEncryption).toBeDefined();
      expect(bucket.Properties.LifecycleConfiguration).toBeDefined();
    }
    const versioned = buckets.filter(
      (b) => b.Properties.VersioningConfiguration?.Status === "Enabled",
    );
    expect(versioned).toHaveLength(2);
  });

  it("keeps the egress audit log in its own group with the configured retention", () => {
    templates.storage.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: "/sb/egress-audit",
      RetentionInDays: 365,
    });
  });

  it("creates each configured secret empty, under the prefix", () => {
    templates.secrets.hasResourceProperties("AWS::SecretsManager::Secret", {
      Name: "sb/GITHUB_TOKEN",
    });
    templates.secrets.resourceCountIs("AWS::SecretsManager::Secret", 2);
  });
});
