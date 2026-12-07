/**
 * DNS-rebinding and private-address guard.
 *
 * `decide()` only sees the hostname the sandbox asked for, and the sandbox
 * may control that name's DNS. So the broker resolves every destination
 * itself, checks the addresses, and then connects to the address it checked
 * (never re-resolving), which leaves no window for a rebind.
 *
 * A destination is refused when ANY address it resolves to is:
 * - always blocked (loopback, unspecified, link-local incl. 169.254.169.254,
 *   the EC2 IPv6 metadata prefix; see `isAlwaysBlockedAddress` in core), or
 * - private (10/8, 172.16/12, 192.168/16, fc00::/7), unless a rule in the
 *   sandbox's policy names that exact IP literal as its host.
 *
 * Refusing on any bad address (rather than picking a good one) means a
 * name that mixes public and internal records is never half-trusted.
 */
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { type EgressPolicy, isAlwaysBlockedAddress } from "@sb-agent-sandboxes/core";

/** Resolves a hostname to IP addresses. Injectable so tests control DNS. */
export type Resolver = (hostname: string) => Promise<string[]>;

/** The operating system's resolver (`getaddrinfo`, so `/etc/hosts` too). */
export const systemResolver: Resolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((a) => a.address);

const PRIVATE = new BlockList();
PRIVATE.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE.addSubnet("fc00::", 7, "ipv6");

const family = (address: string) => (isIP(address) === 4 ? "ipv4" : "ipv6");

export function isPrivateAddress(address: string): boolean {
  return isIP(address) !== 0 && PRIVATE.check(address, family(address));
}

export type Destination = { ok: true; address: string } | { ok: false; reason: string };

/**
 * Builds the guard for one policy: the set of IP literals its rules name,
 * which are the only private addresses it may reach.
 */
export function addressGuard(policy: EgressPolicy, resolver: Resolver) {
  const named = new BlockList();
  for (const rule of policy.rules) {
    if (isIP(rule.host) !== 0) named.addAddress(rule.host, family(rule.host));
  }
  const check = (address: string): string | undefined => {
    if (isAlwaysBlockedAddress(address)) return "destination resolves to a blocked address";
    if (isPrivateAddress(address) && !named.check(address, family(address))) {
      return "destination resolves to a private address";
    }
    return undefined;
  };

  /** Resolves `host` (already normalized) and returns the one address to connect to. */
  return async function resolveDestination(host: string): Promise<Destination> {
    let addresses: string[];
    if (isIP(host) !== 0) {
      addresses = [host];
    } else {
      try {
        addresses = await resolver(host);
      } catch {
        return { ok: false, reason: "destination does not resolve" };
      }
    }
    if (addresses.length === 0) return { ok: false, reason: "destination does not resolve" };
    for (const address of addresses) {
      const reason = isIP(address) === 0 ? "resolver returned a non-address" : check(address);
      if (reason) return { ok: false, reason };
    }
    return { ok: true, address: addresses[0] as string };
  };
}
