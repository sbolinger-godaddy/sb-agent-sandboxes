/**
 * `emit-policies` prints what an IAM owner creates out of band. It must be
 * exactly what the host stack would create itself, or an out-of-band role
 * would silently differ from the reviewed one.
 */
import { describe, expect, it } from "vitest";
import { emitPolicies } from "../src/policies.js";
import { exampleConfig, existingConfig, synth, synthAny } from "./synth.js";

type Resource = { Type: string; Properties: Record<string, unknown> };

function resources(json: { Resources: Record<string, Resource> }, type: string): Resource[] {
  return Object.values(json.Resources).filter((r) => r.Type === type);
}

/**
 * Replaces the CloudFormation reference to the host instance with a literal
 * id, and sorts each statement's resources: CDK sorts literal ARNs before
 * tokens, so the instance ARN's position differs between the template
 * (a token) and the emitted document (a literal). Order means nothing to IAM.
 */
function normalize(document: unknown, id: string): unknown {
  const literal = JSON.parse(
    JSON.stringify(document).replace(
      /\{"Fn::Join":\["",\["([^"]*instance\/)",\{"Ref":"Host"\}\]\]\}/g,
      `"$1${id}"`,
    ),
  ) as { Statement: { Resource?: unknown }[] };
  for (const statement of literal.Statement) {
    if (Array.isArray(statement.Resource)) statement.Resource.sort();
  }
  return literal;
}

describe("emit-policies", () => {
  const config = exampleConfig();
  const emitted = emitPolicies(config, "i-0123456789abcdef0");
  const template = synth(config).templates.host.toJSON() as {
    Resources: Record<string, Resource>;
  };

  it("emits the instance role's trust policy as synthesized", () => {
    const [role] = resources(template, "AWS::IAM::Role");
    expect(emitted.instanceRole.trustPolicy).toEqual(role?.Properties.AssumeRolePolicyDocument);
  });

  it("emits the instance role's permissions policy as synthesized", () => {
    const [policy] = resources(template, "AWS::IAM::Policy");
    expect(emitted.instanceRole.policy).toEqual(policy?.Properties.PolicyDocument);
  });

  it("emits the managed policies the synthesized role attaches", () => {
    const [role] = resources(template, "AWS::IAM::Role");
    const arns = JSON.stringify(role?.Properties.ManagedPolicyArns);
    expect(emitted.instanceRole.managedPolicyArns).toEqual([
      "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
    ]);
    expect(arns).toContain(":iam::aws:policy/AmazonSSMManagedInstanceCore");
  });

  it("emits the operator policy as synthesized, with the instance id filled in", () => {
    const [policy] = resources(template, "AWS::IAM::ManagedPolicy");
    expect(normalize(emitted.operatorPolicy.policy, "")).toEqual(
      normalize(policy?.Properties.PolicyDocument, "i-0123456789abcdef0"),
    );
    expect(emitted.operatorPolicy.attachTo).toEqual(config.access.operatorPrincipals);
  });

  it("emits the operator policy the existing-environment stack outputs", () => {
    const existing = existingConfig();
    const host = synthAny(existing).templates.host;
    const [output] = Object.values(host.findOutputs("OperatorPolicyDocument")) as {
      Value: { "Fn::Join": [string, unknown[]] };
    }[];
    // The output is the document as a JSON string, with the instance id as a Ref.
    const parts = output?.Value["Fn::Join"][1] ?? [];
    const text = parts.map((p) => (typeof p === "string" ? p : "i-0123456789abcdef0")).join("");
    expect(normalize(JSON.parse(text), "")).toEqual(
      normalize(emitPolicies(existing, "i-0123456789abcdef0").operatorPolicy.policy, ""),
    );
  });

  it("emits the operator policy for AWS's documents as synthesized, with host.ssmDocuments false", () => {
    const own = exampleConfig({ host: { ...config.host, ssmDocuments: false } });
    const t = synth(own).templates.host.toJSON() as { Resources: Record<string, Resource> };
    const [policy] = resources(t, "AWS::IAM::ManagedPolicy");
    const document = emitPolicies(own, "i-0123456789abcdef0").operatorPolicy.policy;
    expect(normalize(document, "")).toEqual(
      normalize(policy?.Properties.PolicyDocument, "i-0123456789abcdef0"),
    );
    const text = JSON.stringify(document);
    expect(text).toContain('"arn:aws:ssm:us-east-1::document/AWS-StartPortForwardingSession"');
    expect(text).toContain('"arn:aws:ssm:us-east-1::document/AWS-RunShellScript"');
    expect(text).not.toContain("document/sb-");
  });

  it("scopes an existing environment's role to its existing buckets and log groups", () => {
    const text = JSON.stringify(emitPolicies(existingConfig()).instanceRole.policy);
    expect(text).toContain("arn:aws:s3:::REPLACE_ME-sb-artifacts/*");
    expect(text).toContain("arn:aws:s3:::REPLACE_ME-sb-snapshots/*");
    expect(text).toContain("log-group:/REPLACE_ME/sb/egress-audit:log-stream:*");
    expect(text).toContain(":secret:sb/*");
  });
});
