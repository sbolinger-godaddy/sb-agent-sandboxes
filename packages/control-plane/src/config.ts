/**
 * Control plane configuration: one JSON file (`sb.config.json`), validated
 * here. See `sb.config.example.json` at the repository root.
 *
 * Trust: the config file is operator input and trusted, but it must never
 * hold secret values. Providers name a secret (`apiKeySecret`) that is
 * resolved through the configured `SecretBackend` at request time; profiles
 * have no field where a secret could go.
 */
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  EgressPolicySchema,
  ResourceNameSchema,
  SandboxProfileSchema,
  SecretNameSchema,
} from "@sb-agent-sandboxes/core";
import { z } from "zod";

const ScriptStepSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("tool"),
    name: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()),
  }),
]);

/**
 * Deterministic scripted model for tests and demos. A run picks the first
 * script whose `match` occurs in the latest user message (a script without
 * `match` matches anything). Each turn is one model response: text and/or
 * tool calls; a turn with a tool call ends with stop reason `toolUse`.
 *
 * The turn is chosen from the conversation itself (assistant turns since the
 * latest user message), not a counter, so a restarted control plane replays
 * the same script position instead of skipping ahead.
 */
export const FakeProviderSchema = z.object({
  id: ResourceNameSchema,
  type: z.literal("fake"),
  model: z.string().min(1).default("fake-model"),
  scripts: z
    .array(
      z.object({
        match: z.string().min(1).optional(),
        turns: z.array(z.array(ScriptStepSchema).min(1)).min(1),
      }),
    )
    .min(1),
});

/** pi-ai's built-in Anthropic provider; the key comes from the SecretBackend. */
export const AnthropicProviderSchema = z.object({
  id: ResourceNameSchema,
  type: z.literal("anthropic"),
  apiKeySecret: SecretNameSchema,
});

/**
 * pi-ai's OpenAI-compatible chat-completions API against any base URL
 * (OpenAI itself, vLLM, Ollama, a proxy). Models are listed explicitly
 * because a generic endpoint has no catalog.
 */
export const OpenAICompatibleProviderSchema = z.object({
  id: ResourceNameSchema,
  type: z.literal("openai-compatible"),
  baseUrl: z.url({ protocol: /^https?$/ }),
  /** Omit for keyless local servers. */
  apiKeySecret: SecretNameSchema.optional(),
  models: z
    .array(
      z.object({
        id: z.string().min(1),
        contextWindow: z.number().int().positive().default(128_000),
        maxTokens: z.number().int().positive().default(16_384),
      }),
    )
    .min(1),
});

/**
 * RESERVED: an enterprise gateway authenticated by AWS SigV4 (PLAN.md,
 * "LLM providers"). Accepted by the schema so configs can be written ahead
 * of time; building it fails with `UnsupportedError` until implemented.
 */
export const SigV4GatewayProviderSchema = z.object({
  id: ResourceNameSchema,
  type: z.literal("sigv4-gateway"),
  baseUrl: z.url({ protocol: /^https$/ }),
  region: z.string().min(1),
  service: z.string().min(1).default("execute-api"),
});

export const ProviderConfigSchema = z.discriminatedUnion("type", [
  FakeProviderSchema,
  AnthropicProviderSchema,
  OpenAICompatibleProviderSchema,
  SigV4GatewayProviderSchema,
]);
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;
export type FakeProviderConfig = z.infer<typeof FakeProviderSchema>;

const SecretBackendSchema = z.discriminatedUnion("type", [
  /** JSON file mapping names to values; must be mode 0600. */
  z.object({ type: z.literal("file"), path: z.string().min(1) }),
  /** Variables of the control plane process starting with `prefix`. */
  z.object({ type: z.literal("env"), prefix: z.string().min(1).default("SB_SECRET_") }),
]);

const SandboxProviderSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("docker"),
    network: z.string().min(1).optional(),
    connectMode: z.enum(["auto", "socket", "exec"]).optional(),
  }),
]);

export const ConfigSchema = z
  .object({
    /** Where the conversation database, API token and sandbox sockets live. */
    stateDir: z.string().min(1),
    api: z
      .object({
        /** Loopback only; the API is never exposed on another interface. */
        host: z.enum(["127.0.0.1", "::1"]).default("127.0.0.1"),
        port: z.number().int().min(0).max(65535).default(7878),
      })
      .prefault({}),
    sandbox: SandboxProviderSchema,
    secrets: SecretBackendSchema.optional(),
    profiles: z.array(SandboxProfileSchema).min(1),
    /** Not enforced yet: the egress broker is a later slice. Validated so profiles can reference them. */
    egressPolicies: z.array(EgressPolicySchema).default([]),
    providers: z.array(ProviderConfigSchema).min(1),
    defaultModel: z.object({ provider: ResourceNameSchema, model: z.string().min(1) }),
    /** Working directory of the agent inside the sandbox. */
    workdir: z.string().startsWith("/").default("/workspace"),
  })
  .superRefine((config, ctx) => {
    const unique = (names: string[], path: string) => {
      const seen = new Set<string>();
      for (const name of names) {
        if (seen.has(name))
          ctx.addIssue({ code: "custom", path: [path], message: `duplicate ${name}` });
        seen.add(name);
      }
    };
    unique(
      config.profiles.map((p) => p.name),
      "profiles",
    );
    unique(
      config.providers.map((p) => p.id),
      "providers",
    );
    const policies = new Set(config.egressPolicies.map((p) => p.name));
    for (const profile of config.profiles) {
      if (!policies.has(profile.egressPolicy)) {
        ctx.addIssue({
          code: "custom",
          path: ["profiles"],
          message: `profile ${profile.name} references unknown egress policy ${profile.egressPolicy}`,
        });
      }
    }
    if (!config.providers.some((p) => p.id === config.defaultModel.provider)) {
      ctx.addIssue({
        code: "custom",
        path: ["defaultModel"],
        message: `unknown provider ${config.defaultModel.provider}`,
      });
    }
    const needsSecrets = config.providers.some((p) => "apiKeySecret" in p && p.apiKeySecret);
    if (needsSecrets && !config.secrets) {
      ctx.addIssue({
        code: "custom",
        path: ["secrets"],
        message: "a provider names an apiKeySecret, so a secrets backend is required",
      });
    }
  });

export type Config = z.infer<typeof ConfigSchema>;
export type ConfigInput = z.input<typeof ConfigSchema>;

/** Parses config, resolving relative paths against `baseDir` (the config file's directory). */
export function parseConfig(raw: unknown, baseDir: string): Config {
  const config = ConfigSchema.parse(raw);
  return {
    ...config,
    stateDir: resolve(baseDir, config.stateDir),
    ...(config.secrets?.type === "file"
      ? { secrets: { ...config.secrets, path: resolve(baseDir, config.secrets.path) } }
      : {}),
  };
}

/** Reads and validates a config file. Errors name the offending fields, never values. */
export async function loadConfig(path: string): Promise<Config> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code) throw error;
    throw new Error(`config file ${path} is not valid JSON`);
  }
  const result = z.safeParse(ConfigSchema, raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`invalid config file ${path}:\n${issues}`);
  }
  return parseConfig(raw, dirname(resolve(path)));
}
