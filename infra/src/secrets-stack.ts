/**
 * Secrets: one Secrets Manager secret per configured name, at
 * `<prefix>/<NAME>`, created EMPTY. CDK never holds a value: the operator
 * puts each one out of band (`aws secretsmanager put-secret-value`, see
 * docs/aws.md), and `AwsSecretsManagerSecretBackend` on the host reads it at
 * run time. A secret without a value reads as "not found".
 *
 * Encrypted with the account's AWS-managed key; retained on stack deletion
 * so a teardown never destroys a credential by accident.
 */
import { RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import type { Construct } from "constructs";
import { type InfraConfig, secretPrefix } from "./config.js";
import { acknowledge } from "./nag.js";

export interface SecretsStackProps extends StackProps {
  config: InfraConfig;
}

export class SecretsStack extends Stack {
  /** Every secret under the prefix, e.g. `sb/*`, for the host's read policy. */
  readonly prefix: string;

  constructor(scope: Construct, id: string, props: SecretsStackProps) {
    super(scope, id, props);
    this.prefix = secretPrefix(props.config);
    for (const name of props.config.secrets.names) {
      // L1 on purpose: the L2 Secret generates a random value when given
      // none. Omitting both SecretString and GenerateSecretString makes an
      // empty secret.
      const secret = new secretsmanager.CfnSecret(
        this,
        `Secret${name.replace(/[^A-Za-z0-9]/g, "")}`,
        {
          name: `${this.prefix}/${name}`,
          description: `sb-agent-sandboxes secret ${name}. Value set out of band; see docs/aws.md.`,
        },
      );
      secret.applyRemovalPolicy(RemovalPolicy.RETAIN);
      acknowledge(secret, [
        {
          id: "AwsSolutions-SMG4",
          reason:
            "Third-party tokens (GitHub, LLM keys) cannot be rotated by a Lambda here; the operator rotates them at the issuer and puts the new value.",
        },
      ]);
    }
  }
}
