/**
 * Builds the stacks from an infra config. Shared by `bin/app.ts`
 * (`cdk synth` / `cdk deploy`) and the tests, which synthesize the same
 * app with the placeholder configs.
 *
 * Greenfield (the default) makes four stacks. In an existing environment
 * (docs/aws.md) a stack with nothing left to create is not instantiated:
 * network with `network.existing`, secrets with `secrets.create: false`,
 * storage with both `storage.existing` and `logs.existing`. The host stack
 * always exists and imports whatever the config says already exists.
 *
 * Every stack runs the cdk-nag AwsSolutions pack; a finding without an
 * inline, justified suppression fails synthesis.
 */
import {
  App,
  CliCredentialsStackSynthesizer,
  DefaultStackSynthesizer,
  type IStackSynthesizer,
  LegacyStackSynthesizer,
  Tags,
  Validations,
} from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";
import type { InfraConfig } from "./config.js";
import { FEATURE_FLAGS } from "./flags.js";
import { HostStack } from "./host-stack.js";
import { NetworkStack } from "./network-stack.js";
import { SecretsStack } from "./secrets-stack.js";
import { StorageStack } from "./storage-stack.js";

export interface SbStacks {
  app: App;
  /** Absent with `network.existing`. */
  network: NetworkStack | undefined;
  /** Absent with both `storage.existing` and `logs.existing`. */
  storage: StorageStack | undefined;
  /** Absent with `secrets.create: false`. */
  secrets: SecretsStack | undefined;
  host: HostStack;
}

export { FEATURE_FLAGS };

/** One synthesizer per stack (a synthesizer binds to a single stack). */
function synthesizer(config: InfraConfig): IStackSynthesizer {
  switch (config.cdk.synthesizer) {
    case "cli-credentials":
      return new CliCredentialsStackSynthesizer();
    case "legacy":
      return new LegacyStackSynthesizer();
    default:
      return new DefaultStackSynthesizer();
  }
}

export function buildApp(config: InfraConfig, app: App = new App()): SbStacks {
  for (const [key, value] of Object.entries(FEATURE_FLAGS)) app.node.setContext(key, value);
  const env = { account: config.account, region: config.region };
  const props = () => ({ env, config, synthesizer: synthesizer(config) });
  const id = (stack: string) => `${config.name}-${stack}`;
  const network = config.network.existing
    ? undefined
    : new NetworkStack(app, id("network"), props());
  const storage =
    config.storage.existing && config.logs.existing
      ? undefined
      : new StorageStack(app, id("storage"), props());
  const secrets = config.secrets.create ? new SecretsStack(app, id("secrets"), props()) : undefined;
  const host = new HostStack(app, id("host"), {
    ...props(),
    vpc: network?.vpc,
    endpointSecurityGroup: network?.endpointSecurityGroup,
  });
  // The host references storage and secrets by name (names.ts), not by token.
  if (storage) host.addStackDependency(storage);
  if (secrets) host.addStackDependency(secrets);
  for (const [key, value] of Object.entries(config.tags)) Tags.of(app).add(key, value);
  Tags.of(app).add("sb:deployment", config.name);
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
  return { app, network, storage, secrets, host };
}
