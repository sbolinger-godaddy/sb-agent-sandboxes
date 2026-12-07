import { EgressPolicySchema } from "@sb-agent-sandboxes/core";
import { describe, expect, it } from "vitest";
import { addressGuard, isPrivateAddress } from "./address-guard.js";

const policy = EgressPolicySchema.parse({
  name: "p",
  rules: [{ host: "*.example.test" }, { host: "10.1.2.3" }, { host: "fd00::7" }],
});

const fixed =
  (records: Record<string, string[]>) =>
  async (name: string): Promise<string[]> => {
    const found = records[name];
    if (!found) throw new Error("ENOTFOUND");
    return found;
  };

describe("isPrivateAddress", () => {
  it.each([
    ["10.0.0.1", true],
    ["172.16.0.1", true],
    ["172.31.255.255", true],
    ["172.32.0.1", false],
    ["192.168.1.1", true],
    ["fc00::1", true],
    ["fdff::1", true],
    ["::ffff:10.0.0.1", true],
    ["192.0.2.1", false],
    ["2001:db8::1", false],
  ])("%s -> %s", (address, expected) => {
    expect(isPrivateAddress(address)).toBe(expected);
  });
});

describe("addressGuard", () => {
  const guard = addressGuard(
    policy,
    fixed({
      "public.example.test": ["192.0.2.1", "2001:db8::1"],
      "rebind.example.test": ["10.0.0.9"],
      "named.example.test": ["10.1.2.3"],
      "mapped.example.test": ["::ffff:169.254.169.254"],
      "loop.example.test": ["127.0.0.1"],
      "mixed.example.test": ["192.0.2.1", "192.168.0.1"],
      "empty.example.test": [],
      "garbage.example.test": ["not-an-ip"],
    }),
  );

  it("returns the first address of a public name", async () => {
    expect(await guard("public.example.test")).toEqual({ ok: true, address: "192.0.2.1" });
  });

  it.each([
    ["rebind.example.test", "destination resolves to a private address"],
    ["mapped.example.test", "destination resolves to a blocked address"],
    ["loop.example.test", "destination resolves to a blocked address"],
    ["mixed.example.test", "destination resolves to a private address"],
    ["empty.example.test", "destination does not resolve"],
    ["garbage.example.test", "resolver returned a non-address"],
    ["nxdomain.example.test", "destination does not resolve"],
  ])("refuses %s", async (host, reason) => {
    expect(await guard(host)).toEqual({ ok: false, reason });
  });

  it("allows a private address only when a rule names that literal", async () => {
    // A hostname resolving to a named literal is allowed: the operator chose to reach that IP.
    expect(await guard("named.example.test")).toEqual({ ok: true, address: "10.1.2.3" });
    expect(await guard("10.1.2.3")).toEqual({ ok: true, address: "10.1.2.3" });
    expect(await guard("fd00::7")).toEqual({ ok: true, address: "fd00::7" });
    expect(await guard("10.1.2.4")).toMatchObject({ ok: false });
  });

  it("never allows always-blocked literals, even if named", async () => {
    const named = addressGuard(
      EgressPolicySchema.parse({ name: "p", rules: [{ host: "169.254.169.254" }] }),
      fixed({}),
    );
    expect(await named("169.254.169.254")).toMatchObject({ ok: false });
  });
});
