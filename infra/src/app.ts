/**
 * Builds the four stacks from an infra config. Shared by `bin/app.ts`
 * (`cdk synth` / `cdk deploy`) and the tests, which synthesize the same
 * app with the placeholder config.
 *
 * Every stack runs the cdk-nag AwsSolutions pack; a finding without an
 * inline, justified suppression fails synthesis.
 */
import { App, Tags, Validations } from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";
import type { InfraConfig } from "./config.js";
import { HostStack } from "./host-stack.js";
import { NetworkStack } from "./network-stack.js";
import { SecretsStack } from "./secrets-stack.js";
import { StorageStack } from "./storage-stack.js";

export interface SbStacks {
  app: App;
  network: NetworkStack;
  storage: StorageStack;
  secrets: SecretsStack;
  host: HostStack;
}

/** CDK feature flags, set in code so tests and `cdk synth` build the same templates. */
export const FEATURE_FLAGS = {
  "@aws-cdk/aws-ec2:restrictDefaultSecurityGroup": true,
  "@aws-cdk/aws-iam:minimizePolicies": true,
  "@aws-cdk/aws-s3:serverAccessLogsUseBucketPolicy": true,
  "@aws-cdk/core:enablePartitionLiterals": true,
  "@aws-cdk/core:defaultCrossStackReferences": "strong",
};

export function buildApp(config: InfraConfig, app: App = new App()): SbStacks {
  for (const [key, value] of Object.entries(FEATURE_FLAGS)) app.node.setContext(key, value);
  const env = { account: config.account, region: config.region };
  const id = (stack: string) => `${config.name}-${stack}`;
  const network = new NetworkStack(app, id("network"), { env, config });
  const storage = new StorageStack(app, id("storage"), { env, config });
  const secrets = new SecretsStack(app, id("secrets"), { env, config });
  const host = new HostStack(app, id("host"), {
    env,
    config,
    vpc: network.vpc,
    endpointSecurityGroup: network.endpointSecurityGroup,
    secretPrefix: secrets.prefix,
  });
  // The host references storage and secrets by name (names.ts), not by token.
  host.addStackDependency(storage);
  host.addStackDependency(secrets);
  for (const [key, value] of Object.entries(config.tags)) Tags.of(app).add(key, value);
  Tags.of(app).add("sb:deployment", config.name);
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
  return { app, network, storage, secrets, host };
}
