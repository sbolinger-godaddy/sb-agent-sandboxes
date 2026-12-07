/**
 * Networking for Firecracker sandboxes: one tap device and one /30 per VM,
 * and a host firewall that leaves the egress broker as the only thing the
 * guest can reach.
 *
 *   guest eth0 <guestIp>/30 ──tap sbt<slot>── host <hostIp>/30 ── broker listener <hostIp>:3128
 *
 * Attribution: the broker listener for a sandbox binds that sandbox's own
 * `hostIp`, so the address a connection arrives on identifies the sandbox.
 * The guest cannot pick another sandbox's address because the firewall
 * below only accepts TCP to port 3128 on the exact (tap, host address) pair
 * registered for that sandbox (the `listeners` map). Linux would otherwise
 * accept a packet for any local address on any interface (the weak host
 * model), so without that check a guest could route to its neighbour's
 * listener.
 *
 * The firewall (table `inet sb_firecracker`, installed atomically and
 * idempotently before any tap exists) enforces, for every interface named
 * `<tapPrefix>*`:
 * - input: only new TCP connections to port 3128 whose (input tap,
 *   destination address) is in `listeners`, plus their replies. Everything else from a guest to the host is dropped:
 *   other ports, other host addresses, ICMP, DHCP, IPv6.
 * - forward: nothing is routed to or from a tap, whatever `ip_forward` says,
 *   so the guest has no way to the internet, other VMs or the metadata
 *   endpoint, even if it adds its own default route.
 * - output: the host opens no connection into a guest (the broker's
 *   replies are allowed). This stops a hostile DNS answer from steering the
 *   broker at another sandbox's guest address.
 *
 * A sandbox's `listeners` element is added before its tap comes up and
 * removed with the tap. Applying the base ruleset again flushes the table,
 * so the provider does it only once per process, before any tap exists;
 * stale elements of sandboxes from an earlier run are re-added on attach or
 * resume. nftables chains of the same hook all have to accept a packet, so
 * these drops hold whatever other rules (Docker, ufw) exist. Taps also get
 * IPv6 disabled and strict reverse-path filtering.
 *
 * The guest is given no default route (`ip=` without a gateway) and no DNS
 * server; the broker resolves names. That is convenience, not the control:
 * the guest is root in its VM and can change its own routes, which is why
 * the host firewall is what enforces isolation.
 */
/** Port every sandbox's broker listener binds on its own host address. */
export const EGRESS_PORT = 3128;
/** Name of the nftables table this provider owns. */
export const NFT_TABLE = "sb_firecracker";
/** Default address pool: RFC 2544 benchmarking space, rarely used on real networks. */
export const DEFAULT_POOL = "198.18.0.0/16";
export const DEFAULT_TAP_PREFIX = "sbt";

export interface AddressPool {
  /** First address of the pool, as a 32-bit integer. */
  base: number;
  /** Number of /30 slots in the pool. */
  slots: number;
}

export interface SandboxAddresses {
  slot: number;
  tap: string;
  hostIp: string;
  guestIp: string;
  /** Always 255.255.255.252. */
  netmask: string;
}

export function parsePool(cidr: string): AddressPool {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
  if (!match) throw new Error(`invalid IPv4 pool ${JSON.stringify(cidr)}`);
  const octets = match.slice(1, 5).map(Number);
  const prefix = Number(match[5]);
  if (octets.some((o) => o > 255) || prefix < 8 || prefix > 30) {
    throw new Error(`invalid IPv4 pool ${JSON.stringify(cidr)} (prefix must be /8../30)`);
  }
  const base = octets.reduce((n, o) => n * 256 + o, 0);
  const size = 2 ** (32 - prefix);
  if (base % size !== 0) throw new Error(`pool ${cidr} is not aligned to its prefix`);
  return { base, slots: size / 4 };
}

export function formatIp(n: number): string {
  return [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join(".");
}

/** Interface names are at most 15 bytes (IFNAMSIZ - 1). */
export function tapName(prefix: string, slot: number): string {
  const name = `${prefix}${slot}`;
  if (!/^[a-z][a-z0-9]*$/.test(prefix) || name.length > 15) {
    throw new Error(`tap name ${JSON.stringify(name)} is not a valid interface name`);
  }
  return name;
}

/** Addresses of a slot: `.1` of the /30 is the host, `.2` the guest. */
export function slotAddresses(
  pool: AddressPool,
  slot: number,
  tapPrefix: string,
): SandboxAddresses {
  if (!Number.isInteger(slot) || slot < 0 || slot >= pool.slots) {
    throw new Error(`slot ${slot} is outside the address pool (${pool.slots} slots)`);
  }
  const network = pool.base + slot * 4;
  return {
    slot,
    tap: tapName(tapPrefix, slot),
    hostIp: formatIp(network + 1),
    guestIp: formatIp(network + 2),
    netmask: "255.255.255.252",
  };
}

/**
 * Kernel `ip=` argument: static address, no gateway (so no default route),
 * no DNS, autoconfiguration off.
 * Format: client:server:gateway:netmask:hostname:device:autoconf.
 */
export function kernelIpArg(addresses: SandboxAddresses): string {
  return `ip=${addresses.guestIp}:::${addresses.netmask}::eth0:off`;
}

/** Locally administered, unicast MAC derived from the slot (stable across restore). */
export function guestMac(slot: number): string {
  const bytes = [0x06, 0x00, 0xac, (slot >> 16) & 0xff, (slot >> 8) & 0xff, slot & 0xff];
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join(":");
}

/**
 * The nftables script for the firewall described above. Applied with
 * `nft -f -`; the whole script is one transaction, so re-applying it never
 * leaves a window without the rules.
 */
export function firewallRuleset(tapPrefix: string): string {
  if (!/^[a-z][a-z0-9]*$/.test(tapPrefix)) throw new Error(`invalid tap prefix ${tapPrefix}`);
  const taps = `"${tapPrefix}*"`;
  return `add table inet ${NFT_TABLE}
flush table inet ${NFT_TABLE}
table inet ${NFT_TABLE} {
  map listeners {
    type ifname . ipv4_addr : verdict
  }
  chain input {
    type filter hook input priority -10; policy accept;
    iifname ${taps} ct state established,related accept
    iifname ${taps} meta nfproto ipv4 tcp dport ${EGRESS_PORT} ct state new iifname . ip daddr vmap @listeners
    iifname ${taps} drop
  }
  chain forward {
    type filter hook forward priority -10; policy accept;
    iifname ${taps} drop
    oifname ${taps} drop
  }
  chain output {
    type filter hook output priority -10; policy accept;
    oifname ${taps} ct state established,related accept
    oifname ${taps} drop
  }
}
`;
}

/** `nft` arguments allowing this sandbox's guest to reach its own listener (idempotent). */
export function allowListenerCommand(addresses: SandboxAddresses): [string, string[]] {
  return [
    "nft",
    [
      "add",
      "element",
      "inet",
      NFT_TABLE,
      "listeners",
      `{ "${addresses.tap}" . ${addresses.hostIp} : accept }`,
    ],
  ];
}

/** `nft` arguments removing this sandbox's listener entry. Fails if it is absent. */
export function revokeListenerCommand(addresses: SandboxAddresses): [string, string[]] {
  return [
    "nft",
    [
      "delete",
      "element",
      "inet",
      NFT_TABLE,
      "listeners",
      `{ "${addresses.tap}" . ${addresses.hostIp} }`,
    ],
  ];
}

/** Commands that create and configure a sandbox's tap (run in order, as root). */
export function tapSetupCommands(
  addresses: SandboxAddresses,
  owner: { uid: number; gid: number },
): Array<[string, string[]]> {
  const { tap } = addresses;
  return [
    [
      "ip",
      [
        "tuntap",
        "add",
        "dev",
        tap,
        "mode",
        "tap",
        "user",
        String(owner.uid),
        "group",
        String(owner.gid),
      ],
    ],
    ["sysctl", ["-q", "-w", `net.ipv6.conf.${tap}.disable_ipv6=1`]],
    ["sysctl", ["-q", "-w", `net.ipv4.conf.${tap}.rp_filter=1`]],
    ["ip", ["addr", "add", `${addresses.hostIp}/30`, "dev", tap]],
    // Up before the broker binds: a down interface's addresses have no local route.
    ["ip", ["link", "set", "dev", tap, "up"]],
  ];
}

export function tapDeleteCommand(tap: string): [string, string[]] {
  return ["ip", ["link", "del", "dev", tap]];
}
