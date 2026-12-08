/**
 * `SecretBackend` over AWS Secrets Manager, for the sandbox host on AWS.
 *
 * Secret `NAME` is read from the Secrets Manager secret `<prefix>/NAME`, so
 * the host's IAM role can be limited to `<prefix>/*` (see `infra/`). Values
 * may be stored as `SecretString` (UTF-8) or `SecretBinary`.
 *
 * Credentials come from the AWS SDK's default chain: on the host, the
 * instance role through IMDSv2. Nothing here accepts a key.
 *
 * Security contract (in addition to `SecretBackend`'s):
 * - Values are never logged and never appear in errors. Errors carry the
 *   secret *name* and the AWS error *name* (`AccessDeniedException`), never
 *   the AWS error message, which can name ARNs of the operator's account.
 * - The optional cache holds values in this process's memory only, for at
 *   most `cacheTtlMs`; expired entries are zeroed before they are dropped,
 *   and `clear()` zeroes everything. Every `get` returns a fresh copy.
 */
import {
  GetSecretValueCommand,
  ListSecretsCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { SandboxesError, SecretNotFoundError } from "../errors.js";
import { type SecretBackend, SecretNameSchema } from "../secret-backend.js";

/** Default cache lifetime. Short, so a rotated value is picked up within a minute. */
export const DEFAULT_AWS_SECRET_CACHE_MS = 60_000;

/** Secrets Manager name characters, without a leading or trailing `/`. */
const PREFIX = /^[A-Za-z0-9_+=.@-]+(?:\/[A-Za-z0-9_+=.@-]+)*$/;

export type SecretBackendErrorCode =
  /** IAM refused the read: the role lacks access to this name, or the KMS key. */
  | "access_denied"
  /** Secrets Manager or the network failed; retrying later may work. */
  | "unavailable"
  /** The name is not a valid `SecretNameSchema` name. */
  | "invalid_name";

/** A secret backend failed for a reason other than "no such secret". */
export class SecretBackendError extends SandboxesError {
  override readonly name = "SecretBackendError";
  constructor(
    readonly code: SecretBackendErrorCode,
    readonly secretName: string | undefined,
    /** The AWS SDK error name, e.g. `AccessDeniedException`. Never its message. */
    readonly awsError?: string,
  ) {
    super(
      `secret backend ${code}${secretName ? ` for ${secretName}` : ""}${awsError ? ` (${awsError})` : ""}`,
    );
  }
}

export interface AwsSecretsManagerSecretBackendOptions {
  /** Name prefix without the trailing slash, e.g. `sb-agent-sandboxes`. */
  prefix: string;
  /** Region of the secrets. Default: the SDK's (`AWS_REGION`, then the shared config). */
  region?: string;
  /** Cache values in memory this long. Default 60s; 0 reads Secrets Manager on every call. */
  cacheTtlMs?: number;
  /** Test seam; default a client on the default credential chain. */
  client?: SecretsManagerClient;
  now?: () => number;
}

const NOT_FOUND = new Set(["ResourceNotFoundException"]);
const DENIED = new Set([
  "AccessDeniedException",
  "AccessDenied",
  "UnrecognizedClientException",
  "DecryptionFailure",
  "KMSAccessDeniedException",
]);

export class AwsSecretsManagerSecretBackend implements SecretBackend {
  private readonly client: SecretsManagerClient;
  private readonly prefix: string;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { bytes: Uint8Array; expiresAt: number }>();

  constructor(options: AwsSecretsManagerSecretBackendOptions) {
    if (!PREFIX.test(options.prefix)) {
      throw new Error(
        `invalid Secrets Manager prefix ${JSON.stringify(options.prefix)}: use letters, digits, /_+=.@- without a leading or trailing /`,
      );
    }
    const ttlMs = options.cacheTtlMs ?? DEFAULT_AWS_SECRET_CACHE_MS;
    if (!(Number.isInteger(ttlMs) && ttlMs >= 0)) {
      throw new Error("cacheTtlMs must be a non-negative integer");
    }
    this.prefix = options.prefix;
    this.ttlMs = ttlMs;
    this.now = options.now ?? Date.now;
    this.client =
      options.client ?? new SecretsManagerClient(options.region ? { region: options.region } : {});
  }

  /** The Secrets Manager name that backs `name`. */
  secretId(name: string): string {
    return `${this.prefix}/${name}`;
  }

  async get(name: string): Promise<Uint8Array> {
    if (!SecretNameSchema.safeParse(name).success) {
      throw new SecretBackendError("invalid_name", undefined);
    }
    const now = this.now();
    const hit = this.cache.get(name);
    if (hit && hit.expiresAt > now) return Uint8Array.from(hit.bytes);
    if (hit) this.evict(name);

    const bytes = await this.fetch(name);
    if (this.ttlMs > 0) {
      // A concurrent get may have cached a copy meanwhile; zero it first.
      this.evict(name);
      this.cache.set(name, { bytes: Uint8Array.from(bytes), expiresAt: now + this.ttlMs });
    }
    return bytes;
  }

  /**
   * Names under the prefix that hold a value. Secrets created empty (the
   * infra stack does this; the operator fills them) are left out until a
   * value is put.
   */
  async list(): Promise<string[]> {
    const names: string[] = [];
    const start = `${this.prefix}/`;
    let nextToken: string | undefined;
    do {
      const page = await this.call(undefined, () =>
        this.client.send(
          new ListSecretsCommand({
            Filters: [{ Key: "name", Values: [start] }],
            MaxResults: 100,
            ...(nextToken ? { NextToken: nextToken } : {}),
          }),
        ),
      );
      for (const entry of page.SecretList ?? []) {
        const full = entry.Name ?? "";
        // The name filter is a prefix match; check it ourselves anyway.
        if (!full.startsWith(start)) continue;
        const name = full.slice(start.length);
        const hasValue = Object.keys(entry.SecretVersionsToStages ?? {}).length > 0;
        if (hasValue && SecretNameSchema.safeParse(name).success) names.push(name);
      }
      nextToken = page.NextToken;
    } while (nextToken);
    return names.sort();
  }

  /** Zeroes and drops every cached value (e.g. on shutdown). */
  clear(): void {
    for (const name of [...this.cache.keys()]) this.evict(name);
  }

  private async fetch(name: string): Promise<Uint8Array> {
    const response = await this.call(name, () =>
      this.client.send(new GetSecretValueCommand({ SecretId: this.secretId(name) })),
    );
    if (response.SecretBinary) {
      const bytes = Uint8Array.from(response.SecretBinary);
      response.SecretBinary.fill(0);
      return bytes;
    }
    if (typeof response.SecretString === "string") {
      return new TextEncoder().encode(response.SecretString);
    }
    throw new SecretNotFoundError(name);
  }

  /** Maps SDK failures to structured errors that carry no AWS message. */
  private async call<T>(name: string | undefined, send: () => Promise<T>): Promise<T> {
    try {
      return await send();
    } catch (error) {
      const awsError = error instanceof Error ? error.name : "UnknownError";
      if (name !== undefined && NOT_FOUND.has(awsError)) throw new SecretNotFoundError(name);
      throw new SecretBackendError(
        DENIED.has(awsError) ? "access_denied" : "unavailable",
        name,
        awsError,
      );
    }
  }

  private evict(name: string): void {
    this.cache.get(name)?.bytes.fill(0);
    this.cache.delete(name);
  }
}
