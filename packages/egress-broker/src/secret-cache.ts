/**
 * Optional short-lived cache in front of the `SecretBackend`.
 *
 * Security contract: values live only in this process's memory, for at most
 * {@link MAX_SECRET_CACHE_MS}; every `get` returns a fresh copy the caller
 * zeroes after use, and expired or evicted entries are zeroed. A TTL of 0
 * (the default) calls the backend on every request.
 */
import type { SecretBackend } from "@sb-agent-sandboxes/core";

export const MAX_SECRET_CACHE_MS = 60_000;

export class SecretCache {
  private readonly entries = new Map<string, { bytes: Uint8Array; expiresAt: number }>();

  constructor(
    private readonly backend: SecretBackend,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {
    if (!(ttlMs >= 0 && ttlMs <= MAX_SECRET_CACHE_MS)) {
      throw new Error(`secret cache TTL must be between 0 and ${MAX_SECRET_CACHE_MS}ms`);
    }
  }

  /** A copy of the secret's bytes; the caller must zero it. */
  async get(name: string): Promise<Uint8Array> {
    if (this.ttlMs === 0) return this.backend.get(name);
    const now = this.now();
    const hit = this.entries.get(name);
    if (hit && hit.expiresAt > now) return Uint8Array.from(hit.bytes);
    if (hit) this.evict(name);
    const bytes = await this.backend.get(name);
    this.entries.set(name, { bytes: Uint8Array.from(bytes), expiresAt: now + this.ttlMs });
    return bytes;
  }

  /** Zeroes and drops every cached value. */
  clear(): void {
    for (const name of [...this.entries.keys()]) this.evict(name);
  }

  private evict(name: string): void {
    this.entries.get(name)?.bytes.fill(0);
    this.entries.delete(name);
  }
}
