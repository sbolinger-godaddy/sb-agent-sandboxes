/**
 * Where a sandbox's files live, and the jailer / Firecracker configuration
 * that starts it. Pure functions; `provider.ts` does the I/O.
 *
 * Layout under the provider's state dir (0700, root):
 *
 *   sandboxes/<id>/sandbox.json      sidecar metadata, 0600 (no secrets: ids, slot, state)
 *   sandboxes/<id>/firecracker.log   jailer + Firecracker stdout/stderr, 0600
 *   jail/<exec>/<id>/root/           the chroot jailer builds, owned by the VM's uid
 *     <exec>                         Firecracker binary (copied in by jailer)
 *     vmlinux                        kernel (hard link or copy, read-only)
 *     rootfs.ext4                    per-sandbox copy of the profile's image (writable)
 *     config.tar                     config drive (read-only, see config-drive.ts)
 *     run/firecracker.socket         API socket
 *     v.sock                         vsock Unix socket
 *     snapshot/vm.snap, vm.mem       full snapshot written by pause(), 0600
 *
 * Paths given to Firecracker are relative to the chroot (`/rootfs.ext4`),
 * so a snapshot restored by a fresh process in the same jail finds them.
 */
import { basename, join } from "node:path";
import type { SandboxProfile } from "@sb-agent-sandboxes/core";
import type { BootSource, Drive, MachineConfiguration, NetworkInterface, Vsock } from "./api.js";
import { guestMac, kernelIpArg, type SandboxAddresses } from "./network.js";

/** Ids this provider generates; jailer allows [a-zA-Z0-9-]{1,64}. */
export const SANDBOX_ID = /^fc-[0-9a-f]{12}$/;
/** vsock port the guest agent listens on. */
export const DEFAULT_AGENT_PORT = 1024;
/** Guest CID. Each VM has its own vsock Unix socket, so CIDs need not be unique. */
export const GUEST_CID = 3;

/** Paths inside the chroot, as Firecracker sees them. */
export const IN_JAIL = {
  kernel: "/vmlinux",
  rootfs: "/rootfs.ext4",
  configDrive: "/config.tar",
  apiSocket: "/run/firecracker.socket",
  vsock: "/v.sock",
  snapshotDir: "/snapshot",
  snapshotState: "/snapshot/vm.snap",
  snapshotMemory: "/snapshot/vm.mem",
} as const;

export interface SandboxPaths {
  /** `sandboxes/<id>`: provider-only files. */
  dir: string;
  metadata: string;
  log: string;
  /** `jail/<exec>/<id>`: removed whole on destroy. */
  jailDir: string;
  /** `jail/<exec>/<id>/root`: the chroot. */
  root: string;
  /** Host path of something inside the chroot. */
  inRoot(path: string): string;
}

export function sandboxPaths(
  stateDir: string,
  firecrackerBinary: string,
  id: string,
): SandboxPaths {
  if (!SANDBOX_ID.test(id)) throw new Error(`invalid sandbox id ${JSON.stringify(id)}`);
  const dir = join(stateDir, "sandboxes", id);
  const jailDir = join(chrootBaseDir(stateDir), basename(firecrackerBinary), id);
  const root = join(jailDir, "root");
  return {
    dir,
    metadata: join(dir, "sandbox.json"),
    log: join(dir, "firecracker.log"),
    jailDir,
    root,
    inRoot: (path) => join(root, path),
  };
}

export const chrootBaseDir = (stateDir: string) => join(stateDir, "jail");

export interface JailerInput {
  id: string;
  jailerBinary: string;
  firecrackerBinary: string;
  stateDir: string;
  uid: number;
  gid: number;
  profile: SandboxProfile;
  /** Put the VM in a cgroup v2 under this parent with CPU and memory limits. Omit to skip. */
  cgroupParent?: string;
}

/** What the VMM itself needs above guest memory (device emulation, page tables). */
export const VMM_MEMORY_OVERHEAD_MIB = 256;
/**
 * The host page cache for the guest's disk I/O is charged to the VM's cgroup
 * as well. `memory.high` at guest + VMM overhead makes the kernel reclaim
 * that cache (throttling the VM) once it is exceeded; `memory.max`, this much
 * further up, is the hard stop. With only a hard limit, a VM that had touched
 * all its memory and then wrote a lot (a monorepo install) was OOM-killed.
 */
export const PAGE_CACHE_HEADROOM_MIB = 512;
const CPU_PERIOD_US = 100_000;
const mib = (n: number) => n * 1024 * 1024;

/**
 * `jailer` arguments. Jailer chroots into `<stateDir>/jail/<exec>/<id>/root`,
 * enters a new mount and PID namespace (Firecracker is PID 1 there, so it
 * cannot see or signal other VMs), drops to `uid:gid`, and execs Firecracker
 * with its default seccomp filter. Firecracker's own arguments follow `--`.
 */
export function jailerArgs(input: JailerInput): string[] {
  const cgroups = input.cgroupParent
    ? [
        "--cgroup-version",
        "2",
        "--parent-cgroup",
        input.cgroupParent,
        // Fractional `cpu` is honoured here; the guest still sees whole vCPUs.
        "--cgroup",
        `cpu.max=${Math.round(input.profile.cpu * CPU_PERIOD_US)} ${CPU_PERIOD_US}`,
        "--cgroup",
        `memory.high=${mib(input.profile.memoryMb + VMM_MEMORY_OVERHEAD_MIB)}`,
        "--cgroup",
        `memory.max=${mib(input.profile.memoryMb + VMM_MEMORY_OVERHEAD_MIB + PAGE_CACHE_HEADROOM_MIB)}`,
      ]
    : [];
  return [
    "--id",
    input.id,
    "--exec-file",
    input.firecrackerBinary,
    "--uid",
    String(input.uid),
    "--gid",
    String(input.gid),
    "--chroot-base-dir",
    chrootBaseDir(input.stateDir),
    "--new-pid-ns",
    ...cgroups,
    "--",
    "--api-sock",
    IN_JAIL.apiSocket,
  ];
}

export const vcpuCount = (profile: SandboxProfile) => Math.max(1, Math.ceil(profile.cpu));

export interface BootInput {
  profile: SandboxProfile;
  /** Absent: the VM gets no network device at all. */
  network?: SandboxAddresses;
  /** Kernel console on the serial port, written to the log. Off by default (unbounded output). */
  console?: boolean;
}

/** The API calls that configure a fresh VM, in order, before `InstanceStart`. */
export interface VmConfig {
  machine: MachineConfiguration;
  boot: BootSource;
  drives: Drive[];
  network?: NetworkInterface;
  vsock: Vsock;
}

export function vmConfig(input: BootInput): VmConfig {
  const bootArgs = [
    ...(input.console ? ["console=ttyS0"] : ["8250.nr_uarts=0", "quiet"]),
    "reboot=k",
    "panic=1",
    "pci=off",
    "i8042.noaux",
    "i8042.nomux",
    "i8042.dumbkbd",
    "root=/dev/vda",
    "rw",
    "init=/sbin/sb-init",
    // No network device: no `ip=`, so the kernel configures nothing.
    ...(input.network ? [kernelIpArg(input.network)] : []),
  ];
  return {
    machine: {
      vcpu_count: vcpuCount(input.profile),
      mem_size_mib: input.profile.memoryMb,
      smt: false,
    },
    boot: { kernel_image_path: IN_JAIL.kernel, boot_args: bootArgs.join(" ") },
    drives: [
      {
        drive_id: "rootfs",
        path_on_host: IN_JAIL.rootfs,
        is_root_device: true,
        is_read_only: false,
      },
      {
        drive_id: "config",
        path_on_host: IN_JAIL.configDrive,
        is_root_device: false,
        is_read_only: true,
      },
    ],
    ...(input.network
      ? {
          network: {
            iface_id: "eth0",
            host_dev_name: input.network.tap,
            guest_mac: guestMac(input.network.slot),
          },
        }
      : {}),
    vsock: { guest_cid: GUEST_CID, uds_path: IN_JAIL.vsock },
  };
}
