import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { SecretNotFoundError } from "../errors.js";
import { type SecretBackend, SecretNameSchema } from "../secret-backend.js";

const SecretFileSchema = z.record(SecretNameSchema, z.string());

export interface FileSecretBackendOptions {
  /** Path to a JSON object mapping secret names to string values. */
  path: string;
  /**
   * Refuse files readable or writable by group/other (mode & 0o077), like
   * ssh does for private keys. Defaults to true. Ignored on Windows.
   */
  requirePrivateMode?: boolean;
}

/**
 * Serves secrets from a JSON file, e.g. `{"GITHUB_TOKEN": "..."}`. Intended
 * for local development; keep the file outside the repository (or matched by
 * `.gitignore`, e.g. `secrets.local.json`) and `chmod 600` it.
 *
 * The file is re-read on every call so rotation needs no restart. Parse
 * errors never include file contents.
 */
export class FileSecretBackend implements SecretBackend {
  constructor(private readonly options: FileSecretBackendOptions) {}

  async get(name: string): Promise<Uint8Array> {
    const secrets = await this.load();
    if (!Object.hasOwn(secrets, name)) throw new SecretNotFoundError(name);
    return new TextEncoder().encode(secrets[name]);
  }

  async list(): Promise<string[]> {
    return Object.keys(await this.load()).sort();
  }

  private async load(): Promise<Record<string, string>> {
    const { path, requirePrivateMode = true } = this.options;
    if (requirePrivateMode && process.platform !== "win32") {
      const { mode } = await stat(path);
      if ((mode & 0o077) !== 0) {
        throw new Error(
          `secret file ${path} is accessible by group or others (mode ${(mode & 0o777).toString(8)}); run chmod 600`,
        );
      }
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code) throw error;
      throw new Error(`secret file ${path} is not valid JSON`);
    }
    const parsed = SecretFileSchema.safeParse(raw);
    if (!parsed.success) {
      // Report only the offending keys, never values.
      const keys = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
      throw new Error(
        `secret file ${path} must map secret names to strings (bad entries: ${keys})`,
      );
    }
    return parsed.data;
  }
}
