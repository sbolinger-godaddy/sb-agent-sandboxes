/** Synthesizes the app from the committed example configs, for the tests. */
import { readFileSync } from "node:fs";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { buildApp, type SbStacks } from "../src/app.js";
import { type InfraConfig, parseInfraConfig } from "../src/config.js";

export const EXAMPLE_PATH = new URL("../config/example.json", import.meta.url);
export const EXISTING_EXAMPLE_PATH = new URL("../config/example.existing.json", import.meta.url);

export function exampleRaw(): Record<string, unknown> {
  return JSON.parse(readFileSync(EXAMPLE_PATH, "utf8")) as Record<string, unknown>;
}

/** `config/example.existing.json`: an existing VPC, buckets, log groups, role and secrets. */
export function existingRaw(): Record<string, unknown> {
  return JSON.parse(readFileSync(EXISTING_EXAMPLE_PATH, "utf8")) as Record<string, unknown>;
}

export function exampleConfig(overrides: Partial<InfraConfig> = {}): InfraConfig {
  return parseInfraConfig({ ...exampleRaw(), ...overrides }, { deploy: false });
}

/** `overrides` are raw (pre-parse) values, since the existing-mode sections are unions. */
export function existingConfig(overrides: Record<string, unknown> = {}): InfraConfig {
  return parseInfraConfig({ ...existingRaw(), ...overrides }, { deploy: false });
}

export type StackName = "network" | "storage" | "secrets" | "host";

export interface Synthesized {
  stacks: SbStacks;
  templates: Record<StackName, Template>;
}

/** The stacks a config instantiates, by name (existing-environment configs leave some out). */
export function synthAny(config: InfraConfig): {
  stacks: SbStacks;
  templates: Partial<Record<StackName, Template>> & { host: Template };
} {
  // Validation plugins run in app.synth(); the tests call cdk-nag directly
  // (nag.test.ts), so the CLI's behavior is what bin/app.ts sets up.
  const stacks = buildApp(config, new App());
  const templates: Partial<Record<StackName, Template>> & { host: Template } = {
    host: Template.fromStack(stacks.host),
  };
  if (stacks.network) templates.network = Template.fromStack(stacks.network);
  if (stacks.storage) templates.storage = Template.fromStack(stacks.storage);
  if (stacks.secrets) templates.secrets = Template.fromStack(stacks.secrets);
  return { stacks, templates };
}

/** A greenfield synth: all four stacks. */
export function synth(config: InfraConfig = exampleConfig()): Synthesized {
  const { stacks, templates } = synthAny(config);
  const { network, storage, secrets, host } = templates;
  if (!network || !storage || !secrets) throw new Error("not a greenfield config");
  return { stacks, templates: { network, storage, secrets, host } };
}
