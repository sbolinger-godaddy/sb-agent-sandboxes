import type { SecretBackend } from "@sb-agent-sandboxes/core";
import { describe, expect, it } from "vitest";
import { SecretCache } from "./secret-cache.js";

function backend() {
  const state = { calls: 0 };
  const b: SecretBackend = {
    get: async () => {
      state.calls++;
      return new TextEncoder().encode("value");
    },
    list: async () => ["S"],
  };
  return { b, state };
}

describe("SecretCache", () => {
  it("calls the backend every time with TTL 0", async () => {
    const { b, state } = backend();
    const cache = new SecretCache(b, 0);
    await cache.get("S");
    await cache.get("S");
    expect(state.calls).toBe(2);
  });

  it("serves copies within the TTL, refetches after it", async () => {
    const { b, state } = backend();
    let now = 0;
    const cache = new SecretCache(b, 1000, () => now);
    const first = await cache.get("S");
    first.fill(0);
    const second = await cache.get("S");
    expect(new TextDecoder().decode(second)).toBe("value");
    expect(state.calls).toBe(1);
    now = 1001;
    await cache.get("S");
    expect(state.calls).toBe(2);
  });

  it("refuses a TTL above 60s", () => {
    expect(() => new SecretCache(backend().b, 60_001)).toThrow(/between 0 and 60000/);
  });
});
