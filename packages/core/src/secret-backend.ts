import { z } from "zod";

/**
 * Secret names are identifiers, not values: safe to log and to place in
 * configuration (`EgressPolicy` refers to secrets by name).
 */
export const SecretNameSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_.\-/]{0,254}$/,
    "must start with a letter or digit and contain only letters, digits, '_', '.', '-', '/'",
  );

/**
 * Source of secret values (API tokens, deploy keys, ...).
 *
 * Security contract:
 * - ONLY the secret broker calls this. It runs on the sandbox host, outside
 *   every sandbox, and hands values to the egress broker for credential
 *   injection. Nothing inside a sandbox may call it, hold a reference to it,
 *   or receive a value it returned.
 * - Implementations must never log, cache to disk, or embed secret values in
 *   error messages. Names are not sensitive; values always are.
 * - `get` returns a fresh buffer each call so the caller can zero it after use.
 */
export interface SecretBackend {
  /** Returns the secret's bytes. Throws `SecretNotFoundError` if absent. */
  get(name: string): Promise<Uint8Array>;
  /** Names of the secrets this backend can serve. Never returns values. */
  list(): Promise<string[]>;
}
