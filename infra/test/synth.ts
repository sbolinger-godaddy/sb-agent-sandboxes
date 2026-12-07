/** Synthesizes the app from the committed example config, for the tests. */
import { readFileSync } from "node:fs";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { buildApp, type SbStacks } from "../src/app.js";
import { type InfraConfig, parseInfraConfig } from "../src/config.js";

export const EXAMPLE_PATH = new URL("../config/example.json", import.meta.url);

export function exampleRaw(): Record<string, unknown> {
  return JSON.parse(readFileSync(EXAMPLE_PATH, "utf8")) as Record<string, unknown>;
}

export function exampleConfig(overrides: Partial<InfraConfig> = {}): InfraConfig {
  return parseInfraConfig({ ...exampleRaw(), ...overrides }, { deploy: false });
}

export interface Synthesized {
  stacks: SbStacks;
  templates: Record<"network" | "storage" | "secrets" | "host", Template>;
}

export function synth(config: InfraConfig = exampleConfig()): Synthesized {
  // Validation plugins run in app.synth(); the tests call cdk-nag directly
  // (nag.test.ts), so the CLI's behavior is what bin/app.ts sets up.
  const stacks = buildApp(config, new App());
  return {
    stacks,
    templates: {
      network: Template.fromStack(stacks.network),
      storage: Template.fromStack(stacks.storage),
      secrets: Template.fromStack(stacks.secrets),
      host: Template.fromStack(stacks.host),
    },
  };
}
