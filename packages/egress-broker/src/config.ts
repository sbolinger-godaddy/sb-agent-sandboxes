/**
 * Config for the standalone `sb-egress` CLI. `sb serve` does not use this:
 * it builds the broker from `sb.config.json`'s `egress` section.
 *
 * Holds no secret values: injected credentials are named and resolved
 * through the secret backend at request time.
 */
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { EgressPolicySchema, ResourceNameSchema } from "@sb-agent-sandboxes/core";
import { z } from "zod";
import { MAX_SECRET_CACHE_MS } from "./secret-cache.js";

export const AuditConfigSchema = z
  .object({
    /** Also write each record as a JSON line on stderr. Default true. */
    stderr: z.boolean().default(true),
    /** Append-only JSON lines file. Relative to the state dir. Default `egress-audit.jsonl`; `null` disables. */
    file: z.string().min(1).nullable().default("egress-audit.jsonl"),
  })
  .prefault({});

export const SecretBackendConfigSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("file"), path: z.string().min(1) }),
  z.object({ type: z.literal("env"), prefix: z.string().min(1).default("SB_SECRET_") }),
]);

export const StandaloneConfigSchema = z.object({
  stateDir: z.string().min(1),
  secrets: SecretBackendConfigSchema.optional(),
  secretCacheMs: z.number().int().min(0).max(MAX_SECRET_CACHE_MS).default(0),
  audit: AuditConfigSchema,
  policies: z.array(EgressPolicySchema).min(1),
  /**
   * One listener per sandbox. Standalone mode has no relay to hand a token
   * to, so `requireToken` defaults to false here: attribution then rests
   * entirely on each sandbox reaching only its own listener.
   */
  sandboxes: z
    .array(
      z.object({
        id: z.string().min(1).max(128),
        policy: ResourceNameSchema,
        host: z.string().min(1),
        /** 0 picks an ephemeral port (printed on start). */
        port: z.number().int().min(0).max(65535),
        requireToken: z.boolean().default(false),
      }),
    )
    .min(1),
});
export type StandaloneConfig = z.infer<typeof StandaloneConfigSchema>;

/** Reads and validates the file; relative paths resolve against its directory. */
export async function loadStandaloneConfig(path: string): Promise<StandaloneConfig> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code) throw error;
    throw new Error(`config file ${path} is not valid JSON`);
  }
  const result = StandaloneConfigSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`invalid config file ${path}:\n${issues}`);
  }
  const base = dirname(resolve(path));
  const config = result.data;
  return {
    ...config,
    stateDir: resolve(base, config.stateDir),
    ...(config.secrets?.type === "file"
      ? { secrets: { ...config.secrets, path: resolve(base, config.secrets.path) } }
      : {}),
  };
}
