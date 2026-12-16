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
import { dirname, join, resolve } from "node:path";
import {
  EgressPolicySchema,
  ResourceNameSchema,
  SandboxProfileSchema,
  SecretNameSchema,
} from "@sb-agent-sandboxes/core";
import { AuditConfigSchema, MAX_SECRET_CACHE_MS } from "@sb-agent-sandboxes/egress-broker";
import { z } from "zod";
import { validateAllowEntry } from "./auth/arn.js";
import { normalizeFingerprint } from "./auth/mtls.js";
import { DEFAULT_SIGV4_AUDIENCE, isLoopback, SIGV4_MAX_EXPIRES_SECONDS } from "./auth/sigv4.js";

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

const AwsRegionSchema = z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/, "must be an AWS region");
const IamRoleArnSchema = z
  .string()
  .regex(/^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]+$/, "must be an IAM role ARN");

/** RFC 9110 field name. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** Headers the provider or fetch owns; config may not set them. */
const RESERVED_HEADERS = new Set(["authorization", "host", "content-length", "transfer-encoding"]);

/**
 * `openai-compatible` auth that trades the host's AWS identity for a
 * short-lived bearer token (see `providers/iam-token-exchange.ts`): an empty
 * SigV4-signed `POST` to the first token endpoint that answers, whose JSON
 * response holds the token at `tokenField`. The URLs and role are operator
 * values: keep them in the gitignored `sb.config.json`.
 */
export const IamTokenExchangeAuthSchema = z.object({
  type: z.literal("iam-token-exchange"),
  /** Tried in order; each is signed for its own region. https only (http for loopback, in tests). */
  tokenEndpoints: z
    .array(
      z.object({
        url: z.url({ protocol: /^https?$/ }).refine((value) => {
          const url = new URL(value);
          return url.protocol === "https:" || isLoopback(url.hostname);
        }, "must be https"),
        region: AwsRegionSchema,
      }),
    )
    .min(1),
  /** SigV4 service name the token endpoint verifies. */
  service: z
    .string()
    .regex(/^[a-z0-9-]{1,64}$/)
    .default("execute-api"),
  /** Top-level field of the JSON response that holds the token. */
  tokenField: z.string().min(1).max(128).default("token"),
  /** Reuse a token for at most this long (and never past its JWT `exp` minus 30s). 0: per request. */
  cacheSeconds: z.number().int().min(0).max(86_400).default(300),
  /** Assume this role (from the host's identity) before signing. */
  assumeRoleArn: IamRoleArnSchema.optional(),
});
export type IamTokenExchangeAuthConfig = z.infer<typeof IamTokenExchangeAuthSchema>;

/**
 * pi-ai's OpenAI-compatible chat-completions API against any base URL
 * (OpenAI itself, vLLM, Ollama, a proxy, an enterprise gateway). Models are
 * listed explicitly because a generic endpoint has no catalog.
 */
export const OpenAICompatibleProviderSchema = z
  .object({
    id: ResourceNameSchema,
    type: z.literal("openai-compatible"),
    baseUrl: z.url({ protocol: /^https?$/ }),
    /** Omit for keyless local servers, or when `auth` is set. */
    apiKeySecret: SecretNameSchema.optional(),
    /** Instead of `apiKeySecret`: obtain the bearer token another way. */
    auth: z.discriminatedUnion("type", [IamTokenExchangeAuthSchema]).optional(),
    /** Extra static request headers, e.g. an API version. Public config: never a secret. */
    headers: z
      .record(
        z.string().regex(HEADER_NAME, "must be an HTTP header name"),
        z.string().regex(/^[\t\x20-\x7e]*$/, "must be printable ASCII"),
      )
      .optional(),
    models: z
      .array(
        z.object({
          id: z.string().min(1),
          contextWindow: z.number().int().positive().default(128_000),
          maxTokens: z.number().int().positive().default(16_384),
        }),
      )
      .min(1),
  })
  .superRefine((p, ctx) => {
    if (p.apiKeySecret !== undefined && p.auth !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["auth"],
        message: "set either apiKeySecret or auth, not both",
      });
    }
    for (const name of Object.keys(p.headers ?? {})) {
      if (RESERVED_HEADERS.has(name.toLowerCase())) {
        ctx.addIssue({
          code: "custom",
          path: ["headers", name],
          message: `${name} cannot be set in config`,
        });
      }
    }
  });

/**
 * An enterprise LLM gateway authenticated by AWS SigV4 (PLAN.md, "LLM
 * providers"): a thin auth layer over the `format` the gateway speaks. See
 * `providers/sigv4.ts`. The URL and role are operator values: keep them in
 * the gitignored `sb.config.json`.
 */
export const SigV4GatewayProviderSchema = z
  .object({
    id: ResourceNameSchema,
    type: z.literal("sigv4-gateway"),
    /** `openai-compatible` (chat completions) or `bedrock` (Bedrock ConverseStream). */
    format: z.enum(["openai-compatible", "bedrock"]),
    /** The gateway, e.g. `https://llm-gateway.example.com/v1` (openai) or its Bedrock endpoint. */
    baseUrl: z.url({ protocol: /^https$/ }),
    region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/, "must be an AWS region"),
    /** SigV4 service name. openai-compatible: default `execute-api`; bedrock: always `bedrock`. */
    service: z
      .string()
      .regex(/^[a-z0-9-]{1,64}$/)
      .optional(),
    /** Assume this role (from the host's identity) before signing. */
    assumeRoleArn: IamRoleArnSchema.optional(),
    /** bedrock only: use HTTP/1.1 (the AWS SDK's Bedrock client defaults to HTTP/2). */
    forceHttp1: z.boolean().default(false),
    models: z
      .array(
        z.object({
          id: z.string().min(1),
          contextWindow: z.number().int().positive().default(200_000),
          maxTokens: z.number().int().positive().default(16_384),
          reasoning: z.boolean().default(false),
        }),
      )
      .min(1),
  })
  .superRefine((p, ctx) => {
    if (p.format === "bedrock" && p.service !== undefined && p.service !== "bedrock") {
      ctx.addIssue({
        code: "custom",
        path: ["service"],
        message: "the bedrock format is signed by the AWS SDK as service bedrock",
      });
    }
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
  /**
   * AWS Secrets Manager: secret `NAME` is `<prefix>/NAME`, read with the
   * default credential chain (the instance role on the sandbox host).
   */
  z.object({
    type: z.literal("aws-secrets-manager"),
    prefix: z.string().min(1),
    /** Default: the SDK's region (`AWS_REGION`, the shared config, or IMDS). */
    region: z.string().min(1).optional(),
    /** In-memory cache lifetime; 0 reads Secrets Manager on every use. Default 60s. */
    cacheTtlMs: z.number().int().min(0).max(300_000).default(60_000),
  }),
]);

/**
 * The egress broker `sb serve` runs in-process. It enforces each profile's
 * `egressPolicy` and is the sandbox's only way out (see docs/egress.md).
 */
const EgressConfigSchema = z
  .object({
    /**
     * `false` gives sandboxes no network at all instead (the shared
     * `--internal` network). Policies are then not needed, but still validated.
     */
    enabled: z.boolean().default(true),
    /** CA key and certificate, audit log. Default `<stateDir>/egress`. */
    stateDir: z.string().min(1).optional(),
    /**
     * Docker only: where per-sandbox broker listeners bind, and how relay
     * containers reach them. Default: the uplink network's gateway on Linux,
     * loopback via `host.docker.internal` on Docker Desktop. Firecracker
     * listeners always bind the host side of each VM's tap.
     */
    listen: z.object({ host: z.string().min(1), hostFromContainers: z.string().min(1) }).optional(),
    /** Docker only: image for the per-sandbox relay container; must provide `node` >= 22. */
    relayImage: z.string().min(1).optional(),
    /** Docker only: network relays use to reach the broker. Default `sb-egress-uplink`. */
    uplinkNetwork: z.string().min(1).optional(),
    /** Cache secret values in memory for up to this long. Default 0: fetch per request. */
    secretCacheMs: z.number().int().min(0).max(MAX_SECRET_CACHE_MS).default(0),
    /**
     * Per-sandbox broker limits to override (`BrokerLimits` in the egress
     * broker): `maxTunnelsPerSandbox`, `maxConnectionsPerSandbox`, timeouts
     * and size caps. Package managers open many connections at once; raise
     * `maxTunnelsPerSandbox` if the audit log shows "too many open tunnels".
     */
    limits: z
      .object({
        maxHeaderBytes: z.number().int().min(1024).max(1_048_576),
        maxRequestBodyBytes: z.number().int().min(0),
        headersTimeoutMs: z.number().int().min(1000),
        requestTimeoutMs: z.number().int().min(1000),
        upstreamIdleTimeoutMs: z.number().int().min(1000),
        tunnelIdleTimeoutMs: z.number().int().min(1000),
        maxTunnelsPerSandbox: z.number().int().min(1).max(65_536),
        maxConnectionsPerSandbox: z.number().int().min(1).max(65_536),
        preambleTimeoutMs: z.number().int().min(100),
      })
      .partial()
      .default({}),
    /** Audit sink: JSON lines on stderr and/or appended to a file in the egress state dir. */
    audit: AuditConfigSchema,
  })
  .prefault({});

const AbsolutePathSchema = z.string().startsWith("/", "must be an absolute path");

/**
 * The production substrate (docs/firecracker.md). Paths are host paths and
 * must be absolute: they are handed to jailer, which runs as root.
 */
const FirecrackerSandboxSchema = z.object({
  type: z.literal("firecracker"),
  /** Uncompressed guest kernel (`images/out/vmlinux`). */
  kernelPath: AbsolutePathSchema,
  /** Root filesystem for each profile `image` name, e.g. `{ "base": "/srv/sb/images/base/rootfs.ext4" }`. */
  images: z.record(z.string().min(1), AbsolutePathSchema),
  firecrackerBinary: AbsolutePathSchema.default("/usr/local/bin/firecracker"),
  jailerBinary: AbsolutePathSchema.default("/usr/local/bin/jailer"),
  /** Unprivileged ids jailer drops each VM to; never 0. */
  uid: z.number().int().min(1),
  gid: z.number().int().min(1),
  /**
   * Jails, root filesystems and snapshots. Must be absolute and short (the
   * jail's Unix socket paths must fit in 107 bytes). Default `<stateDir>/firecracker`.
   */
  stateDir: AbsolutePathSchema.optional(),
  /** IPv4 pool carved into one /30 per sandbox. Default `198.18.0.0/16`. */
  addressPool: z.string().min(1).optional(),
  /** cgroup v2 parent for VM limits; `null` disables cgroup limits. Default `sb-firecracker`. */
  cgroupParent: z.string().min(1).nullable().optional(),
  /** Also require the broker's relay token on the tap listener (belt and braces). Default false. */
  requireEgressToken: z.boolean().default(false),
  /** Guest kernel console in each sandbox's log. Default false. */
  console: z.boolean().default(false),
});

const SandboxProviderSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("docker"),
    network: z.string().min(1).optional(),
    connectMode: z.enum(["auto", "socket", "exec"]).optional(),
  }),
  FirecrackerSandboxSchema,
]);

/**
 * How API clients authenticate (docs/auth.md). Allowlists are operator
 * values: keep them in the gitignored `sb.config.json`, never in the repo.
 */
export const ApiAuthSchema = z.discriminatedUnion("type", [
  /** One local operator token in `<stateDir>/api-token` (default). */
  z.object({ type: z.literal("token") }),
  /** Whitelisted AWS principals, proven by a presigned `sts:GetCallerIdentity`. */
  z.object({
    type: z.literal("sigv4"),
    region: AwsRegionSchema,
    /** IAM user ARNs, IAM role ARNs (any session), or single assumed-role session ARNs. */
    allow: z
      .array(
        z.string().superRefine((entry, ctx) => {
          try {
            validateAllowEntry(entry);
          } catch (error) {
            ctx.addIssue({ code: "custom", message: (error as Error).message });
          }
        }),
      )
      .min(1),
    /** Signed into every token, so tokens for this API are useless elsewhere. */
    audience: z
      .string()
      .regex(/^[A-Za-z0-9._:-]{1,128}$/)
      .default(DEFAULT_SIGV4_AUDIENCE),
    /** Default the regional endpoint; set to an STS VPC endpoint's URL to keep it private. */
    stsEndpoint: z.url({ protocol: /^https$/ }).optional(),
    maxClockSkewSeconds: z.number().int().min(0).max(SIGV4_MAX_EXPIRES_SECONDS).default(30),
    /**
     * `session` (default): sessions belong to the exact assumed-role session
     * (the person). `role`: shared by everyone who assumes an allowed role.
     */
    bindTo: z.enum(["session", "role"]).default("session"),
  }),
  /** HTTPS with a required client certificate, pinned by SHA-256 fingerprint. */
  z.object({
    type: z.literal("mtls"),
    certPath: z.string().min(1),
    keyPath: z.string().min(1),
    /** Also require client chains to verify against this CA. */
    clientCaPath: z.string().min(1).optional(),
    allow: z
      .array(
        z.string().superRefine((value, ctx) => {
          try {
            normalizeFingerprint(value);
          } catch (error) {
            ctx.addIssue({ code: "custom", message: (error as Error).message });
          }
        }),
      )
      .min(1),
  }),
]);
export type ApiAuthConfig = z.infer<typeof ApiAuthSchema>;

export const ConfigSchema = z
  .object({
    /** Where the conversation database, API token and sandbox sockets live. */
    stateDir: z.string().min(1),
    api: z
      .object({
        /** Loopback only; the API is never exposed on another interface. */
        host: z.enum(["127.0.0.1", "::1"]).default("127.0.0.1"),
        port: z.number().int().min(0).max(65535).default(7878),
        auth: ApiAuthSchema.default({ type: "token" }),
      })
      .prefault({}),
    sandbox: SandboxProviderSchema,
    secrets: SecretBackendSchema.optional(),
    profiles: z.array(SandboxProfileSchema).min(1),
    /** Enforced by the egress broker for every sandbox whose profile names them. */
    egressPolicies: z.array(EgressPolicySchema).default([]),
    egress: EgressConfigSchema,
    providers: z.array(ProviderConfigSchema).min(1),
    defaultModel: z.object({ provider: ResourceNameSchema, model: z.string().min(1) }),
    /** Working directory of the agent inside the sandbox. */
    workdir: z.string().startsWith("/").default("/workspace"),
    /**
     * The idle scheduler (PLAN.md "Lifecycle"): pause a sandbox after
     * `timeoutSeconds` without agent activity or user input (a profile's
     * `idleTimeoutSeconds` overrides it), delete it after `deleteAfterSeconds`
     * paused. Needs a substrate with pause/resume (Firecracker); on Docker it
     * never pauses anything.
     */
    idle: z
      .object({
        enabled: z.boolean().default(true),
        timeoutSeconds: z.number().int().positive().default(600),
        deleteAfterSeconds: z
          .number()
          .int()
          .positive()
          .default(7 * 24 * 3600),
        checkIntervalSeconds: z.number().int().min(1).max(3600).default(30),
      })
      .prefault({}),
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
    unique(
      config.egressPolicies.map((p) => p.name),
      "egressPolicies",
    );
    if (config.sandbox.type === "firecracker") {
      const images = config.sandbox.images;
      for (const profile of config.profiles) {
        if (!images[profile.image]) {
          ctx.addIssue({
            code: "custom",
            path: ["sandbox", "images"],
            message: `profile ${profile.name} uses image ${profile.image}, which has no root filesystem`,
          });
        }
      }
    }
    const injects = config.egressPolicies.some((p) => p.rules.some((r) => r.inject));
    if (config.egress.enabled && injects && !config.secrets) {
      ctx.addIssue({
        code: "custom",
        path: ["secrets"],
        message: "an egress policy injects a credential, so a secrets backend is required",
      });
    }
  });

export type Config = z.infer<typeof ConfigSchema>;
export type ConfigInput = z.input<typeof ConfigSchema>;

/** Config after `parseConfig`: every path absolute, `egress.stateDir` filled in. */
export type ResolvedConfig = Config & { egress: Config["egress"] & { stateDir: string } };
export type FirecrackerSandboxConfig = z.infer<typeof FirecrackerSandboxSchema>;

/** Parses config, resolving relative paths against `baseDir` (the config file's directory). */
export function parseConfig(raw: unknown, baseDir: string): ResolvedConfig {
  const config = ConfigSchema.parse(raw);
  return {
    ...config,
    stateDir: resolve(baseDir, config.stateDir),
    egress: {
      ...config.egress,
      stateDir: resolve(baseDir, config.egress.stateDir ?? join(config.stateDir, "egress")),
    },
    ...(config.secrets?.type === "file"
      ? { secrets: { ...config.secrets, path: resolve(baseDir, config.secrets.path) } }
      : {}),
    api: { ...config.api, auth: resolveAuthPaths(config.api.auth, baseDir) },
  };
}

function resolveAuthPaths(auth: ApiAuthConfig, baseDir: string): ApiAuthConfig {
  if (auth.type !== "mtls") return auth;
  return {
    ...auth,
    certPath: resolve(baseDir, auth.certPath),
    keyPath: resolve(baseDir, auth.keyPath),
    ...(auth.clientCaPath ? { clientCaPath: resolve(baseDir, auth.clientCaPath) } : {}),
  };
}

/** Reads and validates a config file. Errors name the offending fields, never values. */
export async function loadConfig(path: string): Promise<ResolvedConfig> {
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
