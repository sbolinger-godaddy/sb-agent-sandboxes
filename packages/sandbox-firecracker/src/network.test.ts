import { describe, expect, it } from "vitest";
import {
  allowListenerCommand,
  DEFAULT_POOL,
  firewallRuleset,
  formatIp,
  guestMac,
  kernelIpArg,
  parsePool,
  revokeListenerCommand,
  slotAddresses,
  tapName,
  tapSetupCommands,
} from "./network.js";

describe("address pool", () => {
  it("carves the default pool into /30 slots, host .1 and guest .2", () => {
    const pool = parsePool(DEFAULT_POOL);
    expect(pool.slots).toBe(16_384);
    expect(slotAddresses(pool, 0, "sbt")).toEqual({
      slot: 0,
      tap: "sbt0",
      hostIp: "198.18.0.1",
      guestIp: "198.18.0.2",
      netmask: "255.255.255.252",
    });
    expect(slotAddresses(pool, 65, "sbt")).toMatchObject({
      tap: "sbt65",
      hostIp: "198.18.1.5",
      guestIp: "198.18.1.6",
    });
    expect(slotAddresses(pool, pool.slots - 1, "sbt")).toMatchObject({
      hostIp: "198.18.255.253",
      guestIp: "198.18.255.254",
    });
  });

  it("never gives two slots overlapping addresses", () => {
    const pool = parsePool("10.200.0.0/24");
    const seen = new Set<string>();
    for (let slot = 0; slot < pool.slots; slot++) {
      const { hostIp, guestIp } = slotAddresses(pool, slot, "sbt");
      for (const ip of [hostIp, guestIp]) {
        expect(seen.has(ip)).toBe(false);
        seen.add(ip);
      }
    }
    expect(seen.size).toBe(128);
  });

  it("rejects bad pools and out-of-range slots", () => {
    expect(() => parsePool("198.18.0.0")).toThrow();
    expect(() => parsePool("198.18.0.1/16")).toThrow(/aligned/);
    expect(() => parsePool("300.0.0.0/8")).toThrow();
    expect(() => parsePool("10.0.0.0/31")).toThrow();
    const pool = parsePool("10.0.0.0/30");
    expect(pool.slots).toBe(1);
    expect(() => slotAddresses(pool, 1, "sbt")).toThrow(/outside/);
    expect(() => slotAddresses(pool, -1, "sbt")).toThrow(/outside/);
  });

  it("formats addresses", () => {
    expect(formatIp(0xc6120001)).toBe("198.18.0.1");
    expect(formatIp(0xffffffff)).toBe("255.255.255.255");
  });

  it("keeps tap names valid interface names", () => {
    expect(tapName("sbt", 16_383)).toBe("sbt16383");
    expect(() => tapName("Sbt", 1)).toThrow();
    expect(() => tapName("a-b", 1)).toThrow();
    expect(() => tapName("averyverylongpfx", 1)).toThrow();
  });
});

describe("guest network configuration", () => {
  const addresses = slotAddresses(parsePool(DEFAULT_POOL), 3, "sbt");

  it("configures a static address with no gateway and no DNS", () => {
    // client:server:gateway:netmask:hostname:device:autoconf
    expect(kernelIpArg(addresses)).toBe("ip=198.18.0.14:::255.255.255.252::eth0:off");
  });

  it("derives a stable, locally administered unicast MAC", () => {
    const mac = guestMac(0x010203);
    expect(mac).toBe("06:00:ac:01:02:03");
    // Bit 1 of the first octet set (local), bit 0 clear (unicast).
    expect(Number.parseInt(mac.slice(0, 2), 16) & 0b11).toBe(0b10);
  });

  it("creates the tap for the jailed uid, without IPv6, before bringing it up", () => {
    const commands = tapSetupCommands(addresses, { uid: 900, gid: 901 });
    expect(commands).toEqual([
      ["ip", ["tuntap", "add", "dev", "sbt3", "mode", "tap", "user", "900", "group", "901"]],
      ["sysctl", ["-q", "-w", "net.ipv6.conf.sbt3.disable_ipv6=1"]],
      ["sysctl", ["-q", "-w", "net.ipv4.conf.sbt3.rp_filter=1"]],
      ["ip", ["addr", "add", "198.18.0.13/30", "dev", "sbt3"]],
      ["ip", ["link", "set", "dev", "sbt3", "up"]],
    ]);
  });
});

describe("listener firewall entries", () => {
  const addresses = slotAddresses(parsePool(DEFAULT_POOL), 1, "sbt");
  it("allow and revoke exactly this tap's host address", () => {
    expect(allowListenerCommand(addresses)).toEqual([
      "nft",
      ["add", "element", "inet", "sb_firecracker", "listeners", '{ "sbt1" . 198.18.0.5 : accept }'],
    ]);
    expect(revokeListenerCommand(addresses)).toEqual([
      "nft",
      ["delete", "element", "inet", "sb_firecracker", "listeners", '{ "sbt1" . 198.18.0.5 }'],
    ]);
  });
});

describe("firewallRuleset", () => {
  const rules = firewallRuleset("sbt");

  it("replaces its own table atomically", () => {
    expect(
      rules.startsWith("add table inet sb_firecracker\nflush table inet sb_firecracker\n"),
    ).toBe(true);
  });

  it("accepts only new TCP to the broker port on a registered (tap, address) pair", () => {
    expect(rules).toContain("map listeners {\n    type ifname . ipv4_addr : verdict\n  }");
    expect(rules).toContain(
      'iifname "sbt*" meta nfproto ipv4 tcp dport 3128 ct state new iifname . ip daddr vmap @listeners',
    );
    expect(rules).toContain('iifname "sbt*" ct state established,related accept');
    // Everything else from a guest is dropped, after the two accepts.
    const input = rules.slice(rules.indexOf("chain input"), rules.indexOf("chain forward"));
    expect(input.trim().split("\n").at(-2)?.trim()).toBe('iifname "sbt*" drop');
  });

  it("routes nothing to or from a tap and opens nothing into a guest", () => {
    const forward = rules.slice(rules.indexOf("chain forward"), rules.indexOf("chain output"));
    expect(forward).toContain('iifname "sbt*" drop');
    expect(forward).toContain('oifname "sbt*" drop');
    const output = rules.slice(rules.indexOf("chain output"));
    expect(output).toContain('oifname "sbt*" ct state established,related accept');
    expect(output).toContain('oifname "sbt*" drop');
  });

  it("rejects a prefix that could break out of the quoted pattern", () => {
    expect(() => firewallRuleset('x" accept #')).toThrow();
  });
});
