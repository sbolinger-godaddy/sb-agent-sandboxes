import { SandboxProfileSchema } from "@sb-agent-sandboxes/core";
import { describe, expect, it } from "vitest";
import {
  IN_JAIL,
  jailerArgs,
  PAGE_CACHE_HEADROOM_MIB,
  sandboxPaths,
  VMM_MEMORY_OVERHEAD_MIB,
  vmConfig,
} from "./jail.js";
import { DEFAULT_POOL, parsePool, slotAddresses } from "./network.js";

const profile = SandboxProfileSchema.parse({
  name: "base",
  image: "base",
  cpu: 1.5,
  memoryMb: 2048,
  egressPolicy: "none",
});

describe("sandboxPaths", () => {
  it("lays out the jail where jailer builds it", () => {
    const paths = sandboxPaths("/var/lib/sb", "/usr/local/bin/firecracker", "fc-0123456789ab");
    expect(paths.root).toBe("/var/lib/sb/jail/firecracker/fc-0123456789ab/root");
    expect(paths.jailDir).toBe("/var/lib/sb/jail/firecracker/fc-0123456789ab");
    expect(paths.metadata).toBe("/var/lib/sb/sandboxes/fc-0123456789ab/sandbox.json");
    expect(paths.inRoot(IN_JAIL.vsock)).toBe(`${paths.root}/v.sock`);
  });

  it("refuses ids that are not this provider's", () => {
    for (const id of ["../etc", "fc-xyz", "sb-0123456789ab", "fc-0123456789ab/.."]) {
      expect(() => sandboxPaths("/s", "/f", id)).toThrow(/invalid sandbox id/);
    }
  });
});

describe("jailerArgs", () => {
  const base = {
    id: "fc-0123456789ab",
    jailerBinary: "/usr/local/bin/jailer",
    firecrackerBinary: "/usr/local/bin/firecracker",
    stateDir: "/var/lib/sb",
    uid: 900,
    gid: 900,
    profile,
  };

  it("chroots, drops privileges, isolates the PID namespace, and passes the API socket", () => {
    expect(jailerArgs(base)).toEqual([
      "--id",
      "fc-0123456789ab",
      "--exec-file",
      "/usr/local/bin/firecracker",
      "--uid",
      "900",
      "--gid",
      "900",
      "--chroot-base-dir",
      "/var/lib/sb/jail",
      "--new-pid-ns",
      "--",
      "--api-sock",
      "/run/firecracker.socket",
    ]);
  });

  it("never disables seccomp or daemonizes (the provider keeps the log)", () => {
    const args = jailerArgs({ ...base, cgroupParent: "sb" });
    expect(args).not.toContain("--no-seccomp");
    expect(args).not.toContain("--daemonize");
  });

  it("limits CPU (fractional) and memory (reclaim at guest + VMM overhead, kill above the page-cache headroom) through cgroup v2", () => {
    const args = jailerArgs({ ...base, cgroupParent: "sb-firecracker" });
    const at = args.indexOf("--cgroup-version");
    expect(args.slice(at, at + 10)).toEqual([
      "--cgroup-version",
      "2",
      "--parent-cgroup",
      "sb-firecracker",
      "--cgroup",
      "cpu.max=150000 100000",
      "--cgroup",
      `memory.high=${(2048 + VMM_MEMORY_OVERHEAD_MIB) * 1024 * 1024}`,
      "--cgroup",
      `memory.max=${(2048 + VMM_MEMORY_OVERHEAD_MIB + PAGE_CACHE_HEADROOM_MIB) * 1024 * 1024}`,
    ]);
    expect(args.indexOf("--")).toBeGreaterThan(at);
  });
});

describe("vmConfig", () => {
  const network = slotAddresses(parsePool(DEFAULT_POOL), 2, "sbt");

  it("sizes the VM from the profile and boots our init from a writable root", () => {
    const config = vmConfig({ profile, network });
    expect(config.machine).toEqual({ vcpu_count: 2, mem_size_mib: 2048, smt: false });
    expect(config.boot.kernel_image_path).toBe("/vmlinux");
    const args = config.boot.boot_args?.split(" ") ?? [];
    expect(args).toEqual(
      expect.arrayContaining(["root=/dev/vda", "rw", "init=/sbin/sb-init", "panic=1", "reboot=k"]),
    );
    expect(args).toContain("ip=198.18.0.10:::255.255.255.252::eth0:off");
    expect(args).not.toContain("console=ttyS0");
  });

  it("attaches the rootfs read-write and the config drive read-only, by in-jail paths", () => {
    expect(vmConfig({ profile }).drives).toEqual([
      {
        drive_id: "rootfs",
        path_on_host: "/rootfs.ext4",
        is_root_device: true,
        is_read_only: false,
      },
      {
        drive_id: "config",
        path_on_host: "/config.tar",
        is_root_device: false,
        is_read_only: true,
      },
    ]);
  });

  it("has a vsock device always, and a network device only with egress", () => {
    expect(vmConfig({ profile }).vsock).toEqual({ guest_cid: 3, uds_path: "/v.sock" });
    const offline = vmConfig({ profile });
    expect(offline.network).toBeUndefined();
    expect(offline.boot.boot_args).not.toContain("ip=");
    expect(vmConfig({ profile, network }).network).toEqual({
      iface_id: "eth0",
      host_dev_name: "sbt2",
      guest_mac: "06:00:ac:00:00:02",
    });
  });

  it("turns the serial console on only when asked", () => {
    expect(vmConfig({ profile, console: true }).boot.boot_args).toContain("console=ttyS0");
    expect(vmConfig({ profile }).boot.boot_args).toContain("8250.nr_uarts=0");
  });
});
