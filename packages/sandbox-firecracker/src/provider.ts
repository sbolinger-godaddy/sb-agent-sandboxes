/**
 * Firecracker substrate: the production `SandboxProvider`.
 *
 * Each sandbox is one Firecracker microVM started under `jailer`:
 * - chroot at `<stateDir>/jail/<exec>/<id>/root`, new mount and PID
 *   namespaces, privileges dropped to the configured uid/gid, Firecracker's
 *   default seccomp filter, and a cgroup v2 with CPU and memory limits;
 * - its own kernel and a private copy of the profile's root filesystem;
 * - a vsock device, which is the ONLY way in: the host connects to the
 *   guest agent through Firecracker's Unix socket (`connect()`);
 * - with egress, one tap device on a /30 whose only reachable host address
 *   is this sandbox's egress broker listener (see `network.ts`); without
 *   egress, no network device at all.
 *
 * The guest gets no environment from the host except the public proxy and
 * CA settings (`guestProxyEnv`), delivered on a read-only config drive.
 *
 * `pause()` takes a full Firecracker snapshot (memory + device state; the
 * disk is the sandbox's own rootfs file) and stops the VMM, releasing its
 * CPU and memory. `resume()` restores it into a fresh jailed Firecracker
 * process: processes, files and guest memory are intact; open vsock and TCP
 * connections are not (the guest sees a vsock transport reset).
 *
 * Requires a Linux host with KVM, root (jailer, taps, nftables), and the
 * Firecracker and jailer binaries of the same release. See docs/firecracker.md.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, mkdir, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Duplex } from "node:stream";
import {
  guestProxyEnv,
  type Sandbox,
  type SandboxCapabilities,
  type SandboxProfile,
  SandboxProfileSchema,
  type SandboxProvider,
  type SandboxStatus,
} from "@sb-agent-sandboxes/core";
import { type FirecrackerApi, firecrackerApi } from "./api.js";
import { configDriveFiles, tarArchive } from "./config-drive.js";
import { type EgressLink, type FirecrackerEgressOptions, openEgressLink } from "./egress.js";
import { FirecrackerError } from "./errors.js";
import { HostCommandError, type HostCommands, systemHost } from "./host.js";
import {
  DEFAULT_AGENT_PORT,
  IN_JAIL,
  SANDBOX_ID,
  type SandboxPaths,
  sandboxPaths,
  vmConfig,
} from "./jail.js";
import { readMetadata, type SandboxMetadata, writeMetadata } from "./metadata.js";
import {
  type AddressPool,
  allowListenerCommand,
  DEFAULT_POOL,
  DEFAULT_TAP_PREFIX,
  firewallRuleset,
  parsePool,
  revokeListenerCommand,
  type SandboxAddresses,
  slotAddresses,
  tapDeleteCommand,
  tapSetupCommands,
} from "./network.js";
import {
  killFirecracker,
  launchFirecracker,
  processMarker,
  type VmHost,
  waitForExit,
  waitForGuest,
} from "./vm.js";
import { connectVsock } from "./vsock.js";

export interface FirecrackerSandboxProviderOptions {
  /** Jails, root filesystems, snapshots and sidecar files. Created 0700. Keep it short (Unix socket paths). */
  stateDir: string;
  /** Uncompressed guest kernel (`vmlinux`). */
  kernelPath: string;
  /** Root filesystem (ext4) for each `profile.image` name. */
  images: Record<string, string>;
  firecrackerBinary: string;
  jailerBinary: string;
  /** Unprivileged uid/gid jailer drops Firecracker to. Must not be 0. */
  uid: number;
  gid: number;
  /**
   * Route the guest's traffic through an egress broker, which enforces the
   * profile's `egressPolicy`. Without it, the VM has no network device.
   */
  egress?: FirecrackerEgressOptions;
  /** IPv4 pool carved into one /30 per sandbox. Default `198.18.0.0/16`. */
  addressPool?: string;
  /** Prefix of tap device names; the firewall matches it. Default `sbt`. */
  tapPrefix?: string;
  /** cgroup v2 parent for VM cgroups. Default `sb-firecracker`; `null` disables cgroup limits. */
  cgroupParent?: string | null;
  /** vsock port of the guest agent. Default 1024. */
  agentPort?: number;
  /** How long `create()` / `resume()` wait for the guest agent. Default 60s. */
  bootTimeoutMs?: number;
  /** Kernel console on the serial port, appended to the sandbox log. Default false. */
  console?: boolean;
  /**
   * Advance the guest clock by the time spent paused on restore
   * (`clock_realtime`; x86_64 host kernel >= 5.16). Default true on x86_64.
   */
  clockRealtime?: boolean;
  /** Test seams. */
  host?: HostCommands;
  api?: (socketPath: string) => FirecrackerApi;
  connectGuest?: (udsPath: string, port: number, timeoutMs: number) => Promise<Duplex>;
}

const PROVIDER_NAME = "firecracker";
/** sun_path is 108 bytes including the terminator. */
const MAX_SOCKET_PATH = 107;

interface Context {
  options: FirecrackerSandboxProviderOptions;
  vm: VmHost;
  pool: AddressPool;
  tapPrefix: string;
  agentPort: number;
  bootTimeoutMs: number;
  slotsDir: string;
}

export class FirecrackerSandboxProvider implements SandboxProvider {
  readonly name = PROVIDER_NAME;
  readonly capabilities: SandboxCapabilities = { pauseResume: true };

  private readonly ctx: Context;
  private hostReady: Promise<void> | undefined;

  constructor(options: FirecrackerSandboxProviderOptions) {
    if (options.uid === 0 || options.gid === 0) {
      throw new Error("jailer uid/gid must not be 0: Firecracker would run as root");
    }
    const cgroupParent =
      options.cgroupParent === undefined ? "sb-firecracker" : options.cgroupParent;
    this.ctx = {
      options,
      vm: {
        host: options.host ?? systemHost,
        api: options.api ?? ((socket) => firecrackerApi(socket)),
        connectGuest: options.connectGuest ?? connectVsock,
        jailerBinary: options.jailerBinary,
        firecrackerBinary: options.firecrackerBinary,
        stateDir: options.stateDir,
        uid: options.uid,
        gid: options.gid,
        ...(cgroupParent ? { cgroupParent } : {}),
      },
      pool: parsePool(options.addressPool ?? DEFAULT_POOL),
      tapPrefix: options.tapPrefix ?? DEFAULT_TAP_PREFIX,
      agentPort: options.agentPort ?? DEFAULT_AGENT_PORT,
      bootTimeoutMs: options.bootTimeoutMs ?? 60_000,
      slotsDir: join(options.stateDir, "slots"),
    };
    const longest = sandboxPaths(options.stateDir, options.firecrackerBinary, "fc-000000000000");
    if (longest.inRoot(IN_JAIL.apiSocket).length > MAX_SOCKET_PATH) {
      throw new Error(
        `stateDir ${options.stateDir} is too long: socket paths in the jail would exceed ${MAX_SOCKET_PATH} bytes`,
      );
    }
  }

  async create(profileInput: SandboxProfile): Promise<Sandbox> {
    const profile = SandboxProfileSchema.parse(profileInput);
    const image = this.ctx.options.images[profile.image];
    if (!image)
      throw new Error(`no Firecracker root filesystem configured for image ${profile.image}`);
    await this.ensureHost();

    const id = `fc-${randomBytes(6).toString("hex")}`;
    const paths = sandboxPaths(this.ctx.options.stateDir, this.ctx.options.firecrackerBinary, id);
    await mkdir(paths.dir, { mode: 0o700 });
    const sandbox = new FirecrackerSandbox(id, profile, this.ctx, paths);
    try {
      const slot = this.ctx.options.egress ? await claimSlot(this.ctx, id) : undefined;
      await sandbox.saveMetadata({ state: "running", ...(slot === undefined ? {} : { slot }) });
      await sandbox.boot(image);
    } catch (error) {
      await sandbox.destroy().catch(() => {});
      throw error;
    }
    return sandbox;
  }

  /**
   * Reattaches to a sandbox this provider (same `stateDir`) created. A
   * running VM gets a fresh egress listener, since a restarted control plane
   * has a new broker; a paused one is returned paused.
   */
  async attach(id: string, profileInput: SandboxProfile): Promise<Sandbox | undefined> {
    if (!SANDBOX_ID.test(id)) return undefined;
    const profile = SandboxProfileSchema.parse(profileInput);
    const paths = sandboxPaths(this.ctx.options.stateDir, this.ctx.options.firecrackerBinary, id);
    const metadata = await readMetadata(paths.metadata);
    if (!metadata || metadata.id !== id) return undefined;
    const sandbox = new FirecrackerSandbox(id, profile, this.ctx, paths, metadata);
    if ((await sandbox.status()).state === "running") {
      await this.ensureHost();
      await sandbox.reconnectEgress();
    }
    return sandbox;
  }

  /** Checks the host once and installs the firewall (idempotent) before any tap exists. */
  private ensureHost(): Promise<void> {
    this.hostReady ??= (async () => {
      const { options, vm } = this.ctx;
      await vm.host.preflight([options.jailerBinary, options.firecrackerBinary]);
      const dirs = ["", "sandboxes", "slots", "jail"].map((d) => join(options.stateDir, d));
      for (const dir of dirs) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await chmod(dir, 0o700);
      }
      // jailer canonicalizes its chroot base and exec file and names the jail
      // after them; our paths must be the same ones.
      if ((await realpath(options.stateDir)) !== options.stateDir) {
        throw new FirecrackerError(
          "host_misconfigured",
          `stateDir ${options.stateDir} must be an absolute path without symlinks`,
        );
      }
      if (
        basename(await realpath(options.firecrackerBinary)) !== basename(options.firecrackerBinary)
      ) {
        throw new FirecrackerError(
          "host_misconfigured",
          `firecrackerBinary ${options.firecrackerBinary} must not be a symlink to a differently named file`,
        );
      }
      if (options.egress) {
        await vm.host.run("nft", ["-f", "-"], { input: firewallRuleset(this.ctx.tapPrefix) });
      }
    })();
    this.hostReady.catch(() => {
      this.hostReady = undefined;
    });
    return this.hostReady;
  }
}

/** Claims the lowest free address slot by creating `slots/<n>` exclusively. */
async function claimSlot(ctx: Context, id: string): Promise<number> {
  for (let slot = 0; slot < ctx.pool.slots; slot++) {
    try {
      await writeFile(join(ctx.slotsDir, String(slot)), id, { flag: "wx", mode: 0o600 });
      return slot;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new FirecrackerError(
    "host_misconfigured",
    `address pool exhausted (${ctx.pool.slots} slots)`,
  );
}

class FirecrackerSandbox implements Sandbox {
  private destroyed = false;
  private egress: EgressLink | undefined;

  constructor(
    readonly id: string,
    readonly profile: SandboxProfile,
    private readonly ctx: Context,
    private readonly paths: SandboxPaths,
    private metadata?: SandboxMetadata,
  ) {}

  private get addresses(): SandboxAddresses | undefined {
    const slot = this.metadata?.slot;
    return slot === undefined ? undefined : slotAddresses(this.ctx.pool, slot, this.ctx.tapPrefix);
  }

  private get api(): FirecrackerApi {
    return this.ctx.vm.api(this.paths.inRoot(IN_JAIL.apiSocket));
  }

  async connect(): Promise<Duplex> {
    const { state, detail } = await this.status();
    if (state !== "running") {
      throw new FirecrackerError(
        "invalid_state",
        `sandbox ${this.id} is ${state}${detail ? ` (${detail})` : ""}`,
      );
    }
    return this.ctx.vm.connectGuest(this.paths.inRoot(IN_JAIL.vsock), this.ctx.agentPort, 5_000);
  }

  async status(): Promise<SandboxStatus> {
    if (this.destroyed || !this.metadata) return { id: this.id, state: "destroyed" };
    if (this.metadata.state === "paused") return { id: this.id, state: "paused" };
    const pid = this.metadata.pid;
    if (pid === undefined) return { id: this.id, state: "starting" };
    if (!(await this.ctx.vm.host.isRunning(pid, processMarker(this.id)))) {
      return { id: this.id, state: "stopped", detail: "firecracker process exited" };
    }
    try {
      const info = await this.api.describe();
      if (info.state === "Running") return { id: this.id, state: "running" };
      return { id: this.id, state: "starting", detail: info.state };
    } catch (error) {
      if (error instanceof FirecrackerError) {
        return { id: this.id, state: "stopped", detail: error.code };
      }
      throw error;
    }
  }

  /** Fresh boot: jail contents, network, Firecracker, configuration, guest agent. */
  async boot(image: string): Promise<void> {
    const { host } = this.ctx.vm;
    const { uid, gid } = this.ctx.options;
    await mkdir(this.paths.root, { recursive: true, mode: 0o700 });
    // Read-only inputs: a private copy each, so no inode is shared between VMs.
    await copyFile(
      this.ctx.options.kernelPath,
      this.paths.inRoot(IN_JAIL.kernel),
      constants.COPYFILE_FICLONE,
    );
    await chmod(this.paths.inRoot(IN_JAIL.kernel), 0o400);
    await host.chown(this.paths.inRoot(IN_JAIL.kernel), uid, gid);
    // The writable root filesystem: a sparse, reflinked-where-possible copy of the image.
    await host.copySparse(image, this.paths.inRoot(IN_JAIL.rootfs));
    await chmod(this.paths.inRoot(IN_JAIL.rootfs), 0o600);
    await host.chown(this.paths.inRoot(IN_JAIL.rootfs), uid, gid);

    await this.connectNetwork();
    const drive = tarArchive(
      configDriveFiles({
        env: this.egress ? guestProxyEnv(this.egress.proxyUrl) : {},
        ...(this.egress
          ? { caCertificatePem: this.ctx.options.egress?.gateway.caCertificatePem }
          : {}),
      }),
    );
    await writeFile(this.paths.inRoot(IN_JAIL.configDrive), drive, { mode: 0o400 });
    await host.chown(this.paths.inRoot(IN_JAIL.configDrive), uid, gid);

    const pid = await this.launch();
    const config = vmConfig({
      profile: this.profile,
      ...(this.addresses ? { network: this.addresses } : {}),
      ...(this.ctx.options.console ? { console: true } : {}),
    });
    const api = this.api;
    await api.putMachineConfig(config.machine);
    await api.putBootSource(config.boot);
    for (const drive of config.drives) await api.putDrive(drive);
    if (config.network) await api.putNetworkInterface(config.network);
    await api.putVsock(config.vsock);
    await api.startInstance();
    await this.waitForGuest(pid);
  }

  async pause(): Promise<void> {
    const { state } = await this.status();
    if (state !== "running") {
      throw new FirecrackerError(
        "invalid_state",
        `cannot pause sandbox ${this.id}: it is ${state}`,
      );
    }
    const pid = this.metadata?.pid as number;
    const api = this.api;
    const dir = this.paths.inRoot(IN_JAIL.snapshotDir);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await this.ctx.vm.host.chown(dir, this.ctx.options.uid, this.ctx.options.gid);
    // Never overwrite a memory file in place: after a restore it backs the
    // running guest's memory, so a new snapshot goes to a new inode.
    await rm(this.paths.inRoot(IN_JAIL.snapshotState), { force: true });
    await rm(this.paths.inRoot(IN_JAIL.snapshotMemory), { force: true });
    await api.pause();
    try {
      await api.createSnapshot({
        snapshot_type: "Full",
        snapshot_path: IN_JAIL.snapshotState,
        mem_file_path: IN_JAIL.snapshotMemory,
      });
    } catch (error) {
      // Keep the sandbox usable if the snapshot could not be written.
      await api.resume().catch(() => {});
      throw error;
    }
    for (const file of [IN_JAIL.snapshotState, IN_JAIL.snapshotMemory]) {
      await chmod(this.paths.inRoot(file), 0o600);
    }
    await this.stopProcess(pid);
    await this.saveMetadata({ state: "paused" });
    await this.disconnectNetwork();
  }

  async resume(): Promise<void> {
    if ((await this.status()).state !== "paused") {
      throw new FirecrackerError(
        "invalid_state",
        `cannot resume sandbox ${this.id}: it is not paused`,
      );
    }
    await this.connectNetwork();
    const pid = await this.launch();
    const addresses = this.addresses;
    await this.api.loadSnapshot({
      snapshot_path: IN_JAIL.snapshotState,
      mem_backend: { backend_type: "File", backend_path: IN_JAIL.snapshotMemory },
      resume_vm: false,
      // The same tap name is recreated, but say so explicitly: it is what the guest's IP is bound to.
      ...(addresses
        ? { network_overrides: [{ iface_id: "eth0", host_dev_name: addresses.tap }] }
        : {}),
      ...((this.ctx.options.clockRealtime ?? process.arch === "x64")
        ? { clock_realtime: true }
        : {}),
    });
    await this.api.resume();
    await this.waitForGuest(pid);
    // The live VM is the state now. The memory file stays mapped (and its
    // blocks allocated) until this process exits; unlinking it means a later
    // pause can never write into the inode backing guest memory.
    await unlink(this.paths.inRoot(IN_JAIL.snapshotMemory));
    await unlink(this.paths.inRoot(IN_JAIL.snapshotState));
  }

  async destroy(): Promise<void> {
    const metadata = this.metadata ?? (await readMetadata(this.paths.metadata));
    if (metadata?.pid !== undefined) await this.stopProcess(metadata.pid);
    await this.egress?.close();
    this.egress = undefined;
    await this.ctx.options.egress?.gateway.detach(this.id);
    const { host, cgroupParent } = this.ctx.vm;
    if (metadata?.slot !== undefined) {
      await this.removeTap(slotAddresses(this.ctx.pool, metadata.slot, this.ctx.tapPrefix));
    }
    if (cgroupParent) await host.removeCgroup(join("/sys/fs/cgroup", cgroupParent, this.id));
    await rm(this.paths.jailDir, { recursive: true, force: true });
    await rm(this.paths.dir, { recursive: true, force: true });
    if (metadata?.slot !== undefined) {
      await rm(join(this.ctx.slotsDir, String(metadata.slot)), { force: true });
    }
    this.destroyed = true;
  }

  /** After a control plane restart: a new broker, so a new listener on the same address. */
  async reconnectEgress(): Promise<void> {
    const addresses = this.addresses;
    const options = this.ctx.options.egress;
    if (!addresses || !options) return;
    // A restarted provider re-applied the base ruleset, which emptied the map.
    await this.ctx.vm.host.run(...allowListenerCommand(addresses));
    await this.openEgress(options, addresses);
  }

  async saveMetadata(update: Partial<SandboxMetadata>): Promise<void> {
    const next: SandboxMetadata = {
      version: 1,
      id: this.id,
      profile: this.profile.name,
      state: "running",
      createdAt: new Date().toISOString(),
      ...this.metadata,
      ...update,
    };
    if (next.state === "paused") delete next.pid;
    await writeMetadata(this.paths.metadata, next);
    this.metadata = next;
  }

  private async launch(): Promise<number> {
    const pid = await launchFirecracker(this.ctx.vm, this.id, this.profile, this.paths);
    await this.saveMetadata({ state: "running", pid });
    return pid;
  }

  private waitForGuest(pid: number): Promise<void> {
    return waitForGuest(
      this.ctx.vm,
      this.id,
      pid,
      this.paths,
      this.ctx.agentPort,
      this.ctx.bootTimeoutMs,
    );
  }

  private async stopProcess(pid: number): Promise<void> {
    const marker = processMarker(this.id);
    if (!(await this.ctx.vm.host.isRunning(pid, marker))) return;
    killFirecracker(this.ctx.vm.host, pid);
    await waitForExit(this.ctx.vm.host, pid, marker);
  }

  /**
   * Creates the tap (if missing), lets it reach exactly its own listener
   * address in the firewall, and opens the egress listener there.
   */
  private async connectNetwork(): Promise<void> {
    const addresses = this.addresses;
    const options = this.ctx.options.egress;
    if (!addresses || !options) return;
    const { host } = this.ctx.vm;
    // Before the tap exists, so it is never up without its rule; idempotent.
    await host.run(...allowListenerCommand(addresses));
    if (!(await host.interfaceExists(addresses.tap))) {
      for (const [command, args] of tapSetupCommands(addresses, this.ctx.options)) {
        await host.run(command, args);
      }
    }
    await this.openEgress(options, addresses);
  }

  /** Replaces any previous listener (e.g. after a broker restart). */
  private async openEgress(options: FirecrackerEgressOptions, addresses: SandboxAddresses) {
    await this.egress?.close();
    this.egress = await openEgressLink(
      options,
      this.id,
      this.profile.egressPolicy,
      addresses.hostIp,
    );
  }

  /** A paused VM needs neither its tap nor a listener; both come back on resume. */
  private async disconnectNetwork(): Promise<void> {
    await this.egress?.close();
    this.egress = undefined;
    if (this.addresses) await this.removeTap(this.addresses);
  }

  /** Deletes the tap, then its firewall entry. Each step is skipped if already gone. */
  private async removeTap(addresses: SandboxAddresses): Promise<void> {
    const { host } = this.ctx.vm;
    if (await host.interfaceExists(addresses.tap))
      await host.run(...tapDeleteCommand(addresses.tap));
    if (this.ctx.options.egress) {
      // "delete element" fails when absent (already removed, or a fresh ruleset).
      await host.run(...revokeListenerCommand(addresses)).catch((error: unknown) => {
        if (!(error instanceof HostCommandError)) throw error;
      });
    }
  }
}

/** Ids of every sandbox with a sidecar under `stateDir` (for operator tooling and tests). */
export async function listSandboxIds(stateDir: string): Promise<string[]> {
  const entries = await readdir(join(stateDir, "sandboxes")).catch(() => [] as string[]);
  return entries.filter((name) => SANDBOX_ID.test(name)).sort();
}
