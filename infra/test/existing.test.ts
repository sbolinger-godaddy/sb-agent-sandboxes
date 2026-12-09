/**
 * The existing-environment mode (`config/example.existing.json`): the app
 * imports the VPC, buckets, log groups and instance role, and creates
 * nothing a locked-down account would refuse (docs/aws.md, "Deploying into
 * an existing VPC and account baseline").
 */
import { Match } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { bootstrapCommand, bootstrapEnv, renderEnv } from "../src/bootstrap.js";
import { existingConfig, existingRaw, synthAny } from "./synth.js";

/** Resource types a deployer in a locked-down account typically may not create. */
const FORBIDDEN = [
  "AWS::EC2::VPC",
  "AWS::EC2::Subnet",
  "AWS::EC2::NatGateway",
  "AWS::EC2::InternetGateway",
  "AWS::EC2::VPCEndpoint",
  "AWS::EC2::FlowLog",
  "AWS::S3::Bucket",
  "AWS::IAM::Role",
  "AWS::IAM::Policy",
  "AWS::IAM::ManagedPolicy",
  "AWS::Lambda::Function",
];

const types = (templates: ReturnType<typeof synthAny>["templates"]) =>
  Object.values(templates).flatMap((t) =>
    Object.values(t.toJSON().Resources as Record<string, { Type: string }>).map((r) => r.Type),
  );

describe("existing environment", () => {
  const { stacks, templates } = synthAny(existingConfig());
  const host = templates.host;

  it("instantiates only the host stack", () => {
    expect(stacks.network).toBeUndefined();
    expect(stacks.storage).toBeUndefined();
    expect(stacks.secrets).toBeUndefined();
    expect(Object.keys(templates)).toEqual(["host"]);
  });

  it("creates no VPC, NAT, endpoint, bucket, IAM role or policy, or Lambda", () => {
    const created = new Set(types(templates));
    for (const type of FORBIDDEN) expect(created.has(type), type).toBe(false);
  });

  it("creates only an instance profile for the imported role", () => {
    host.resourceCountIs("AWS::IAM::InstanceProfile", 1);
    host.hasResourceProperties("AWS::IAM::InstanceProfile", {
      Roles: ["REPLACE_ME-sb-host"],
    });
    host.hasResourceProperties("AWS::EC2::Instance", {
      IamInstanceProfile: { Ref: "HostProfile" },
    });
  });

  it("uses an existing instance profile as is, creating no IAM resource", () => {
    const raw = existingRaw();
    const { existingInstanceRoleArn: _, ...hostConfig } = raw.host as Record<string, unknown>;
    const config = existingConfig({
      host: { ...hostConfig, existingInstanceProfileName: "REPLACE_ME-sb-host" },
    });
    const t = synthAny(config).templates.host;
    expect(types({ host: t }).filter((type) => type.startsWith("AWS::IAM::"))).toEqual([]);
    t.hasResourceProperties("AWS::EC2::Instance", { IamInstanceProfile: "REPLACE_ME-sb-host" });
  });

  it("puts the host and its state volume in the first existing subnet and its AZ", () => {
    host.hasResourceProperties("AWS::EC2::Instance", {
      SubnetId: "subnet-REPLACE_ME-a",
      InstanceType: "c8i.2xlarge",
    });
    host.hasResourceProperties("AWS::EC2::Volume", {
      AvailabilityZone: "us-west-2a",
      Size: 100,
      VolumeType: "gp3",
      Encrypted: true,
    });
    host.hasResourceProperties("AWS::EC2::SecurityGroup", { VpcId: "vpc-REPLACE_ME" });
  });

  it("keeps the host's security properties: no inbound, IMDSv2 hop 1, nested virtualization", () => {
    host.hasResourceProperties("AWS::EC2::SecurityGroup", {
      SecurityGroupIngress: Match.absent(),
    });
    expect(host.findResources("AWS::EC2::SecurityGroupIngress")).toEqual({});
    host.hasResourceProperties("AWS::EC2::LaunchTemplate", {
      LaunchTemplateData: {
        MetadataOptions: { HttpTokens: "required", HttpPutResponseHopLimit: 1 },
        CpuOptions: { NestedVirtualization: "enabled" },
      },
    });
    const [instance] = Object.values(host.findResources("AWS::EC2::Instance"));
    expect(instance?.Properties.NetworkInterfaces).toBeUndefined();
    expect(instance?.Properties.KeyName).toBeUndefined();
  });

  it("creates no SSM document or association with host.ssmDocuments false", () => {
    expect(existingConfig().host.ssmDocuments).toBe(false);
    expect(types(templates).filter((type) => type.startsWith("AWS::SSM::"))).toEqual([]);
  });

  it("outputs the AWS-RunShellScript command that fetches and runs the bootstrap", () => {
    const [output] = Object.values(host.findOutputs("BootstrapCommand")) as {
      Value: { "Fn::Join": [string, unknown[]] };
    }[];
    // A literal, except the instance id.
    const parts = output?.Value["Fn::Join"][1] ?? [];
    expect(parts.filter((p) => typeof p !== "string")).toEqual([{ Ref: "Host" }]);
    const text = parts.map((p) => (typeof p === "string" ? p : "i-0123456789abcdef0")).join("");
    expect(text).toBe(bootstrapCommand(existingConfig(), "i-0123456789abcdef0"));
    expect(text).toMatch(
      /^aws ssm send-command --region us-west-2 --document-name AWS-RunShellScript /,
    );
    for (const key of ["config/bootstrap.env", "config/bootstrap.sh"]) {
      expect(text).toContain(`s3://REPLACE_ME-sb-artifacts/${key}`);
    }
    // The same paths, modes and launch line as the update-host document.
    expect(text).toContain("install -d -m 0700 /etc/sb /opt/sb");
    expect(text).toContain("chmod 0700 /opt/sb/bootstrap.sh");
    expect(text).toContain(
      "set -a; . /etc/sb/bootstrap.env; set +a; exec /opt/sb/bootstrap.sh\"]'",
    );
    host.hasOutput("StateVolumeId", { Value: { Ref: Match.stringLikeRegexp("^StateVolume") } });
    host.hasOutput("ArtifactBucket", { Value: "REPLACE_ME-sb-artifacts" });
  });

  it("points the bootstrap at the existing buckets and log groups", () => {
    const env = renderEnv(bootstrapEnv(existingConfig(), "vol-0123456789abcdef0"));
    expect(env).toContain("SB_ARTIFACT_BUCKET=REPLACE_ME-sb-artifacts");
    expect(env).toContain("SB_LOG_GROUP=/REPLACE_ME/sb/control-plane");
    expect(env).toContain("SB_AUDIT_LOG_GROUP=/REPLACE_ME/sb/egress-audit");
    expect(env).toContain("SB_REGION=us-west-2");
  });

  it("creates the SSM documents and the association with host.ssmDocuments true", () => {
    const t = synthAny(
      existingConfig({ host: { ...(existingRaw().host as object), ssmDocuments: true } }),
    ).templates.host;
    const documents = JSON.stringify(t.findResources("AWS::SSM::Document"));
    expect(documents).toContain("SB_ARTIFACT_BUCKET=REPLACE_ME-sb-artifacts");
    expect(documents).toContain("mkfs.xfs -m reflink=1");
    t.resourceCountIs("AWS::SSM::Document", 2);
    t.resourceCountIs("AWS::SSM::Association", 1);
    expect(t.findOutputs("BootstrapCommand")).toEqual({});
  });

  it("outputs the operator policy, for AWS's documents, instead of creating it", () => {
    const output = host.findOutputs("OperatorPolicyDocument");
    expect(Object.keys(output)).toHaveLength(1);
    const text = JSON.stringify(output);
    expect(text).toContain("ssm:SessionDocumentAccessCheck");
    // AWS-owned documents have no account in their ARN.
    expect(text).toContain("arn:aws:ssm:us-west-2::document/AWS-StartPortForwardingSession");
    expect(text).toContain("arn:aws:ssm:us-west-2::document/AWS-RunShellScript");
    expect(text).not.toContain("document/sb-");
  });

  it("creates the log groups when only the buckets exist", () => {
    const { logs: _, ...raw } = existingRaw();
    const { stacks: s, templates: t } = synthAny(existingConfig({ ...raw, logs: undefined }));
    expect(s.storage).toBeDefined();
    expect(t.storage?.findResources("AWS::S3::Bucket")).toEqual({});
    t.storage?.hasResourceProperties("AWS::Logs::LogGroup", { LogGroupName: "/sb/egress-audit" });
    t.storage?.resourceCountIs("AWS::Logs::LogGroup", 2);
  });

  it("creates the role from the same statements when no existing role is given", () => {
    const { existingInstanceRoleArn: _, ...hostConfig } = existingRaw().host as Record<
      string,
      unknown
    >;
    const t = synthAny(existingConfig({ host: hostConfig })).templates.host;
    t.resourceCountIs("AWS::IAM::Role", 1);
    t.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({ Resource: "arn:aws:s3:::REPLACE_ME-sb-artifacts/*" }),
        ]),
      }),
    });
  });
});
