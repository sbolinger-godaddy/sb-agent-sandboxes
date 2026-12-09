import { describe, expect, it } from "vitest";
import { loadInfraConfig, parseInfraConfig, placeholderPaths } from "../src/config.js";
import { exampleRaw, existingConfig, existingRaw } from "./synth.js";

describe("infra config", () => {
  it("refuses to synth without a config", () => {
    expect(() => loadInfraConfig(undefined, { deploy: false })).toThrow(/no infra config/);
  });

  it("parses the example for a placeholder synth", () => {
    const config = parseInfraConfig(exampleRaw(), { deploy: false });
    expect(config.name).toBe("sb");
    expect(config.host.ssmDocuments).toBe(true);
  });

  it("refuses placeholders in a real deploy and names them", () => {
    expect(() => parseInfraConfig(exampleRaw(), { deploy: true })).toThrow(
      /refusing to deploy with placeholder values in: account, access\.operatorPrincipals\.0/,
    );
  });

  it("accepts a filled-in config for deploy", () => {
    const account = "210987654321";
    const real = {
      ...exampleRaw(),
      account,
      access: { operatorPrincipals: [`arn:aws:iam::${account}:role/ops`] },
    };
    const config = parseInfraConfig(real, { deploy: true });
    expect(placeholderPaths(config)).toEqual([]);
  });

  it("refuses operator principals from another account", () => {
    const raw = {
      ...exampleRaw(),
      access: { operatorPrincipals: ["arn:aws:iam::111122223333:role/ops"] },
    };
    expect(() => parseInfraConfig(raw, { deploy: false })).toThrow(/not in account/);
  });

  it("rejects unknown keys, bad log retention and assumed-role sessions as operators", () => {
    expect(() => parseInfraConfig({ ...exampleRaw(), extra: 1 }, { deploy: false })).toThrow();
    expect(() =>
      parseInfraConfig({ ...exampleRaw(), logs: { retentionDays: 42 } }, { deploy: false }),
    ).toThrow(/retention/);
    const session = "arn:aws:sts::123456789012:assumed-role/ops/me";
    expect(() =>
      parseInfraConfig(
        { ...exampleRaw(), access: { operatorPrincipals: [session] } },
        { deploy: false },
      ),
    ).toThrow();
  });
});

describe("infra config, existing environment", () => {
  const base = existingRaw();
  const network = base.network as { existing: Record<string, unknown> };
  const parse = (overrides: Record<string, unknown>) =>
    parseInfraConfig({ ...base, ...overrides }, { deploy: false });

  it("parses config/example.existing.json", () => {
    const config = existingConfig();
    expect(config.network.existing?.vpcId).toBe("vpc-REPLACE_ME");
    expect(config.storage.existing?.artifactBucketName).toBe("REPLACE_ME-sb-artifacts");
    expect(config.host).toMatchObject({
      instanceType: "c8i.2xlarge",
      nestedVirtualization: true,
      stateVolumeGb: 100,
    });
    expect(config.secrets.create).toBe(false);
    expect(config.access.createOperatorPolicy).toBe(false);
  });

  it("refuses every placeholder in a real deploy, ids included", () => {
    let message = "";
    try {
      parseInfraConfig(base, { deploy: true });
    } catch (e) {
      message = (e as Error).message;
    }
    for (const path of [
      "account",
      "network.existing.vpcId",
      "network.existing.privateSubnets.0.subnetId",
      "network.existing.privateSubnets.1.subnetId",
      "host.existingInstanceRoleArn",
      "logs.existing.controlPlaneLogGroupName",
      "logs.existing.egressAuditLogGroupName",
      "storage.existing.artifactBucketName",
      "storage.existing.snapshotBucketName",
      "access.operatorPrincipals.0",
    ]) {
      expect(message).toContain(path);
    }
  });

  it("accepts a filled-in existing-environment config for deploy", () => {
    const account = "210987654321";
    const real = {
      ...base,
      account,
      network: {
        existing: {
          vpcId: "vpc-0abc1234def567890",
          privateSubnets: [{ subnetId: "subnet-0abc1234", availabilityZone: "us-west-2a" }],
        },
      },
      host: { ...(base.host as object), existingInstanceRoleArn: `arn:aws:iam::${account}:role/h` },
      logs: { existing: { controlPlaneLogGroupName: "/x/cp", egressAuditLogGroupName: "/x/au" } },
      storage: { existing: { artifactBucketName: "x-art", snapshotBucketName: "x-snap" } },
      access: { operatorPrincipals: [`arn:aws:iam::${account}:role/ops`] },
    };
    expect(placeholderPaths(parseInfraConfig(real, { deploy: true }))).toEqual([]);
  });

  it("refuses greenfield network keys next to network.existing", () => {
    for (const key of ["cidr", "availabilityZones", "interfaceEndpoints", "flowLogRetentionDays"]) {
      const value = { cidr: "10.0.0.0/16", availabilityZones: ["us-west-2a"] }[key] ?? true;
      expect(() =>
        parse({ network: { ...network, [key]: key === "flowLogRetentionDays" ? 30 : value } }),
      ).toThrow(new RegExp(`network\\.${key} configures what this app creates`));
    }
  });

  it("refuses retention and lifecycle settings next to existing log groups and buckets", () => {
    const logs = base.logs as object;
    const storage = base.storage as object;
    expect(() => parse({ logs: { ...logs, retentionDays: 30 } })).toThrow(/logs\.retentionDays/);
    expect(() => parse({ storage: { ...storage, snapshotExpirationDays: 7 } })).toThrow(
      /storage\.snapshotExpirationDays/,
    );
  });

  it("requires availability zones without network.existing", () => {
    expect(() => parse({ network: {}, cdk: { synthesizer: "default" } })).toThrow(
      /availabilityZones is required unless network\.existing/,
    );
  });

  it("refuses malformed ids, foreign roles and zones outside the region", () => {
    const subnets = [{ subnetId: "subnet-0abc1234", availabilityZone: "us-west-2a" }];
    expect(() =>
      parse({ network: { existing: { vpcId: "vpc-xyz", privateSubnets: subnets } } }),
    ).toThrow(/not a VPC id/);
    expect(() =>
      parse({ network: { existing: { vpcId: "vpc-0abc1234", privateSubnets: [] } } }),
    ).toThrow();
    expect(() =>
      parse({
        network: {
          existing: {
            vpcId: "vpc-0abc1234",
            privateSubnets: [{ subnetId: "subnet-0abc1234", availabilityZone: "us-east-1a" }],
          },
        },
      }),
    ).toThrow(/us-east-1a is not in region us-west-2/);
    expect(() =>
      parse({
        host: {
          ...(base.host as object),
          existingInstanceRoleArn: "arn:aws:iam::111122223333:role/h",
        },
      }),
    ).toThrow(/not in account/);
  });

  it("refuses contradictory combinations", () => {
    const host = base.host as object;
    expect(() => parse({ host: { ...host, existingInstanceProfileName: "sb-host" } })).toThrow(
      /not both/,
    );
    expect(() => parse({ secrets: { create: false, names: ["GITHUB_TOKEN"] } })).toThrow(
      /leave it empty when secrets\.create is false/,
    );
    expect(() =>
      parse({ storage: { existing: { artifactBucketName: "same", snapshotBucketName: "same" } } }),
    ).toThrow(/must not be the artifact bucket/);
    expect(() =>
      parse({
        logs: { existing: { controlPlaneLogGroupName: "/a", egressAuditLogGroupName: "/a" } },
      }),
    ).toThrow(/its own group/);
    // The legacy synthesizer cannot carry the network stack's file asset.
    expect(() =>
      parseInfraConfig({ ...exampleRaw(), cdk: { synthesizer: "legacy" } }, { deploy: false }),
    ).toThrow(/legacy synthesizer is for existing environments/);
  });

  it("allows each existing resource on its own", () => {
    const greenfield = exampleRaw();
    const only = (overrides: Record<string, unknown>) =>
      parseInfraConfig({ ...greenfield, ...overrides }, { deploy: false });
    // An existing VPC with a role this app creates (role creation is a separate permission).
    const vpc = {
      existing: {
        vpcId: "vpc-0abc1234",
        privateSubnets: [{ subnetId: "subnet-0abc1234", availabilityZone: "us-east-1a" }],
      },
    };
    expect(only({ network: vpc }).host.existingInstanceRoleArn).toBeUndefined();
    // Existing buckets, log groups created here.
    expect(only({ storage: base.storage }).logs.existing).toBeUndefined();
    expect(only({ logs: base.logs }).storage.existing).toBeUndefined();
    expect(
      only({ access: { ...(base.access as object), createOperatorPolicy: true } }).access,
    ).toMatchObject({ createOperatorPolicy: true });
  });
});
