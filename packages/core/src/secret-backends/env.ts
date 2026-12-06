import { SecretNotFoundError } from "../errors.js";
import type { SecretBackend } from "../secret-backend.js";

export interface EnvSecretBackendOptions {
  /**
   * Only variables starting with this prefix are exposed, with the prefix
   * stripped: `SB_SECRET_GITHUB_TOKEN` is served as `GITHUB_TOKEN`. Required
   * so the backend cannot be used to read arbitrary process environment.
   */
  prefix: string;
  /** Defaults to `process.env`, snapshotted at construction. */
  env?: Record<string, string | undefined>;
}

/**
 * Serves secrets from environment variables of the broker process.
 * Intended for local development. The environment is snapshotted at
 * construction so later changes to `process.env` have no effect.
 */
export class EnvSecretBackend implements SecretBackend {
  private readonly values: ReadonlyMap<string, string>;

  constructor(options: EnvSecretBackendOptions) {
    if (options.prefix.length === 0) {
      throw new Error("EnvSecretBackend requires a non-empty prefix");
    }
    const env = options.env ?? process.env;
    const values = new Map<string, string>();
    for (const [key, value] of Object.entries(env)) {
      if (key.startsWith(options.prefix) && key.length > options.prefix.length && value) {
        values.set(key.slice(options.prefix.length), value);
      }
    }
    this.values = values;
  }

  async get(name: string): Promise<Uint8Array> {
    const value = this.values.get(name);
    if (value === undefined) throw new SecretNotFoundError(name);
    return new TextEncoder().encode(value);
  }

  async list(): Promise<string[]> {
    return [...this.values.keys()].sort();
  }
}
