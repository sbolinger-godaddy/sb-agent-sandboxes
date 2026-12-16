/**
 * The provider's lifecycle against a fake host: jailer "starts" a process
 * by writing its pid file, the Firecracker API is an in-memory fake, and
 * vsock connections are served by the real guest agent in-process. Real
 * VMs are covered by `firecracker.integration.test.ts`.
 */
import { mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import {
  type EgressAttachOptions,
  type EgressGateway,
  SandboxProfileSchema,
} from "@sb-agent-sandboxes/core";
import { serveConnection } from "@sb-agent-sandboxes/guest-agent";
import { isType, TestHost } from "@sb-agent-sandboxes/protocol/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FirecrackerApi } from "./api.js";
import { FirecrackerError } from "./errors.js";
import type { HostCommands, SpawnedProcess } from "./host.js";
import { IN_JAIL } from "./jail.js";
import { FirecrackerSandboxProvider, type FirecrackerSandboxProviderOptions } from "./provider.js";

const profile = SandboxProfileSchema.parse({
  name: "base",
  image: "base",
  cpu: 2,
  memoryMb: 1024,
  egressPolicy: "git",
});

interface FakeVm {
  root: string;
  calls: string[];
  state: "Not started" | "Running" | "Paused";
}

/** A fake host whose "Firecracker" processes are entries in `alive`. */
function fakeWorld(dir: string) {
  let nextPid = 1000;
  const alive = new Map<number, string>();
  const taps = new Set<string>();
  const commands: string[] = [];
  const vms = new Map<string, FakeVm>();
  const workspaces = new Map<string, string>();
  let failNextStart = false;

  const host: HostCommands = {
    run: async (command, args, options) => {
      commands.push([command, ...args].join(" "));
      if (command === "ip" && args[0] === "tuntap") taps.add(args[3] as string);
      if (command === "ip" && args[0] === "link" && args[1] === "del")
        taps.delete(args[3] as string);
      if (command === "nft") commands.push(`nft-input:${options?.input?.split("\n")[0]}`);
      return "";
    },
    spawnDetached: async (command, args): Promise<SpawnedProcess> => {
      commands.push(`spawn ${command}`);
      const id = args[args.indexOf("--id") + 1] as string;
      const base = args[args.indexOf("--chroot-base-dir") + 1] as string;
      const root = join(base, "firecracker", id, "root");
      const pid = nextPid++;
      alive.set(pid, id);
      await writeFile(join(root, "firecracker.pid"), String(pid));
      return { pid, exited: Promise.resolve(0) };
    },
    kill: (pid, _signal) => alive.delete(Math.abs(pid)),
    isRunning: async (pid, marker) => alive.get(pid) === marker,
    interfaceExists: async (name) => taps.has(name),
    chown: async () => {},
    copySparse: async (source, destination) => {
      await writeFile(destination, await readFile(source));
    },
    growImage: async (path, sizeBytes) => {
      commands.push(`grow ${path} ${sizeBytes}`);
    },
    removeCgroup: async () => {},
    preflight: async () => {},
  };

  const api = (socketPath: string): FirecrackerApi => {
    const root = socketPath.slice(0, -IN_JAIL.apiSocket.length);
    let vm = vms.get(root);
    if (!vm) {
      vm = { root, calls: [], state: "Not started" };
      vms.set(root, vm);
    }
    const self = vm;
    const record = async (call: string) => {
      self.calls.push(call);
      if (call === "startInstance" && failNextStart) {
        failNextStart = false;
        throw new FirecrackerError("api_protocol", "boom");
      }
    };
    return {
      putBootSource: () => record("putBootSource"),
      putDrive: (d) => record(`putDrive ${d.drive_id}`),
      putMachineConfig: () => record("putMachineConfig"),
      putNetworkInterface: (n) => record(`putNetworkInterface ${n.host_dev_name}`),
      putVsock: () => record("putVsock"),
      startInstance: async () => {
        await record("startInstance");
        self.state = "Running";
      },
      pause: async () => {
        await record("pause");
        self.state = "Paused";
      },
      resume: async () => {
        await record("resume");
        self.state = "Running";
      },
      createSnapshot: async (body) => {
        await record("createSnapshot");
        await writeFile(join(root, body.snapshot_path), "state");
        await writeFile(join(root, body.mem_file_path), "memory");
      },
      loadSnapshot: async (body) => {
        await record(`loadSnapshot ${JSON.stringify(body.network_overrides ?? [])}`);
        await readFile(join(root, body.snapshot_path));
        self.state = "Paused";
      },
      describe: async () => ({ id: "x", state: self.state, vmm_version: "1.18.0" }),
    };
  };

  /** Guest connections are served by the real agent; files persist per VM across "restores". */
  const connectGuest = async (udsPath: string) => {
    const root = udsPath.slice(0, -IN_JAIL.vsock.length);
    const vm = vms.get(root);
    if (vm?.state !== "Running") throw new FirecrackerError("guest_unreachable", "not running");
    let cwd = workspaces.get(root);
    if (!cwd) {
      cwd = await mkdtemp(join(dir, "ws-"));
      workspaces.set(root, cwd);
    }
    const [hostSide, guestSide] = duplexPair();
    serveConnection(guestSide, { cwd });
    return hostSide;
  };

  return {
    host,
    api,
    connectGuest,
    alive,
    taps,
    commands,
    vms,
    failStartOnce: () => {
      failNextStart = true;
    },
  };
}

function fakeGateway() {
  const attached = new Map<string, EgressAttachOptions & { policy: string }>();
  const gateway: EgressGateway = {
    caCertificatePem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n",
    attach: async (id, policy, options) => {
      attached.set(id, { ...options, policy });
      return { host: options.host, port: options.port ?? 0 };
    },
    detach: async (id) => {
      attached.delete(id);
    },
  };
  return { gateway, attached };
}

describe("FirecrackerSandboxProvider (fake host)", () => {
  let dir: string;
  let stateDir: string;
  let world: ReturnType<typeof fakeWorld>;
  let egress: ReturnType<typeof fakeGateway>;

  beforeEach(async () => {
    // Short and symlink-free: jail socket paths must fit in sun_path.
    dir = await realpath(await mkdtemp("/tmp/sbfc-"));
    stateDir = join(dir, "s");
    await writeFile(join(dir, "vmlinux"), "kernel");
    await writeFile(join(dir, "base.ext4"), "rootfs");
    world = fakeWorld(dir);
    egress = fakeGateway();
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const provider = (extra: Partial<FirecrackerSandboxProviderOptions> = {}) =>
    new FirecrackerSandboxProvider({
      stateDir,
      kernelPath: join(dir, "vmlinux"),
      images: { base: join(dir, "base.ext4") },
      firecrackerBinary: "/opt/fc/firecracker",
      jailerBinary: "/opt/fc/jailer",
      uid: 900,
      gid: 900,
      egress: { gateway: egress.gateway },
      host: world.host,
      api: world.api,
      connectGuest: world.connectGuest,
      bootTimeoutMs: 2_000,
      ...extra,
    });

  async function exec(
    sandbox: { connect(): Promise<import("node:stream").Duplex> },
    command: string,
  ) {
    const host = new TestHost(await sandbox.connect());
    await host.waitFor(isType("lifecycle.ready"));
    host.send({ type: "exec.start", id: "x", argv: ["sh", "-c", command] });
    await host.waitFor(isType("exec.exit", "x"));
    const out = host.output("x", "stdout");
    host.conn.destroy();
    return out;
  }

  it("grows the private rootfs to the profile's diskMb before boot, and only then", async () => {
    const small = await provider().create(profile);
    expect(world.commands.some((c) => c.startsWith("grow "))).toBe(false);
    await small.destroy();
    world.commands.length = 0;

    const big = await provider().create({ ...profile, diskMb: 20_480 });
    const root = join(stateDir, "jail", "firecracker", big.id, "root");
    const grow = world.commands.indexOf(
      `grow ${join(root, "rootfs.ext4")} ${20_480 * 1024 * 1024}`,
    );
    const spawn = world.commands.findIndex((c) => c.startsWith("spawn "));
    expect(grow).toBeGreaterThanOrEqual(0);
    expect(grow).toBeLessThan(spawn);
  });

  it("refuses to run Firecracker as root and rejects over-long state dirs", () => {
    expect(() => provider({ uid: 0 })).toThrow(/must not be 0/);
    expect(() => provider({ stateDir: `/${"x".repeat(80)}` })).toThrow(/too long/);
  });

  it("creates a jailed VM with a private rootfs, a config drive, a tap and a listener", async () => {
    const sandbox = await provider().create(profile);
    expect(sandbox.id).toMatch(/^fc-[0-9a-f]{12}$/);
    expect((await sandbox.status()).state).toBe("running");
    expect(await exec(sandbox, "echo hello")).toBe("hello\n");

    const root = join(stateDir, "jail", "firecracker", sandbox.id, "root");
    expect(await readFile(join(root, "rootfs.ext4"), "utf8")).toBe("rootfs");
    expect((await stat(join(root, "rootfs.ext4"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(root, "vmlinux"))).mode & 0o777).toBe(0o400);
    const drive = await readFile(join(root, "config.tar"), "latin1");
    expect(drive).toContain("HTTPS_PROXY=http://198.18.0.1:3128\n");
    expect(drive).toContain("BEGIN CERTIFICATE");

    // Firewall, then this tap's entry, then the tap, then the VM, configured before it starts.
    const order = [
      "nft -f -",
      'nft add element inet sb_firecracker listeners { "sbt0" . 198.18.0.1 : accept }',
      "ip tuntap add dev sbt0",
      "spawn /opt/fc/jailer",
    ];
    const positions = order.map((c) => world.commands.findIndex((x) => x.startsWith(c)));
    expect(positions.every((p, i) => p >= 0 && (i === 0 || p > (positions[i - 1] as number)))).toBe(
      true,
    );
    expect(world.vms.get(root)?.calls).toEqual([
      "putMachineConfig",
      "putBootSource",
      "putDrive rootfs",
      "putDrive config",
      "putNetworkInterface sbt0",
      "putVsock",
      "startInstance",
    ]);
    expect(egress.attached.get(sandbox.id)).toEqual({
      host: "198.18.0.1",
      port: 3128,
      requireToken: false,
      policy: "git",
    });
    expect((await stat(stateDir)).mode & 0o777).toBe(0o700);
  });

  it("gives each sandbox its own slot and reuses a slot after destroy", async () => {
    const p = provider();
    const a = await p.create(profile);
    const b = await p.create(profile);
    expect([...world.taps].sort()).toEqual(["sbt0", "sbt1"]);
    expect(egress.attached.get(b.id)?.host).toBe("198.18.0.5");
    await a.destroy();
    const c = await p.create(profile);
    expect(egress.attached.get(c.id)?.host).toBe("198.18.0.1");
  });

  it("has no network device and no listener without egress", async () => {
    const sandbox = await provider({ egress: undefined }).create(profile);
    const root = join(stateDir, "jail", "firecracker", sandbox.id, "root");
    expect(world.vms.get(root)?.calls.some((c) => c.startsWith("putNetworkInterface"))).toBe(false);
    expect(world.taps.size).toBe(0);
    expect(world.commands.some((c) => c.startsWith("nft"))).toBe(false);
    expect(await readFile(join(root, "config.tar"), "latin1")).not.toContain("PROXY");
  });

  it("pauses to a 0600 snapshot and releases the VM, tap and listener; resume restores it", async () => {
    const sandbox = await provider().create(profile);
    await exec(sandbox, "echo kept > note.txt");
    const pid = Number(
      JSON.parse(await readFile(join(stateDir, "sandboxes", sandbox.id, "sandbox.json"), "utf8"))
        .pid,
    );
    await sandbox.pause();
    expect((await sandbox.status()).state).toBe("paused");
    expect(world.alive.has(pid)).toBe(false);
    expect(world.taps.size).toBe(0);
    expect(egress.attached.has(sandbox.id)).toBe(false);
    const snapshot = join(stateDir, "jail", "firecracker", sandbox.id, "root", "snapshot");
    for (const file of ["vm.snap", "vm.mem"]) {
      expect((await stat(join(snapshot, file))).mode & 0o777).toBe(0o600);
    }
    const sidecar = await readFile(join(stateDir, "sandboxes", sandbox.id, "sandbox.json"), "utf8");
    expect(JSON.parse(sidecar)).toMatchObject({ state: "paused" });
    expect(JSON.parse(sidecar).pid).toBeUndefined();
    await expect(sandbox.connect()).rejects.toMatchObject({ code: "invalid_state" });
    await expect(sandbox.pause()).rejects.toMatchObject({ code: "invalid_state" });

    await sandbox.resume();
    expect((await sandbox.status()).state).toBe("running");
    expect(await exec(sandbox, "cat note.txt")).toBe("kept\n");
    expect(world.taps.has("sbt0")).toBe(true);
    expect(egress.attached.get(sandbox.id)?.host).toBe("198.18.0.1");
    const root = join(stateDir, "jail", "firecracker", sandbox.id, "root");
    expect(world.vms.get(root)?.calls.slice(-2)).toEqual([
      'loadSnapshot [{"iface_id":"eth0","host_dev_name":"sbt0"}]',
      "resume",
    ]);
    // The restored VM is the state now; the snapshot files are gone.
    expect(await readdir(snapshot)).toEqual([]);
    await expect(sandbox.resume()).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("attaches by id after a restart with a fresh listener, and refuses foreign ids", async () => {
    const sandbox = await provider().create(profile);
    egress.attached.clear();
    const fresh = provider();
    const attached = await fresh.attach(sandbox.id, profile);
    expect(attached?.id).toBe(sandbox.id);
    expect((await attached?.status())?.state).toBe("running");
    expect(egress.attached.get(sandbox.id)?.host).toBe("198.18.0.1");
    expect(await fresh.attach("fc-ffffffffffff", profile)).toBeUndefined();
    expect(await fresh.attach("../../etc", profile)).toBeUndefined();
    expect(await fresh.attach("sb-0123456789ab", profile)).toBeUndefined();
  });

  it("attaches a paused sandbox as paused, and reports a dead VMM as stopped", async () => {
    const p = provider();
    const paused = await p.create(profile);
    await paused.pause();
    expect((await (await p.attach(paused.id, profile))?.status())?.state).toBe("paused");

    const crashed = await p.create(profile);
    world.alive.clear();
    expect((await (await p.attach(crashed.id, profile))?.status())?.state).toBe("stopped");
  });

  it("destroys everything: process, tap, listener, jail, sidecar, slot", async () => {
    const sandbox = await provider().create(profile);
    await sandbox.destroy();
    expect((await sandbox.status()).state).toBe("destroyed");
    expect(world.alive.size).toBe(0);
    expect(world.taps.size).toBe(0);
    expect(egress.attached.size).toBe(0);
    expect(world.commands).toContain(
      'nft delete element inet sb_firecracker listeners { "sbt0" . 198.18.0.1 }',
    );
    expect(await readdir(join(stateDir, "jail", "firecracker"))).toEqual([]);
    expect(await readdir(join(stateDir, "sandboxes"))).toEqual([]);
    expect(await readdir(join(stateDir, "slots"))).toEqual([]);
    await sandbox.destroy();
  });

  it("destroying a paused sandbox frees its address slot, also after a restart", async () => {
    const p = provider();
    const paused = await p.create(profile);
    await paused.pause();
    expect(await readdir(join(stateDir, "slots"))).toEqual(["0"]);
    await paused.destroy();
    expect(await readdir(join(stateDir, "slots"))).toEqual([]);
    expect(await readdir(join(stateDir, "jail", "firecracker"))).toEqual([]);

    // The idle scheduler deletes paused sandboxes after a control plane restart, through attach().
    const again = await p.create(profile);
    expect(egress.attached.get(again.id)?.host).toBe("198.18.0.1");
    await again.pause();
    const attached = await provider().attach(again.id, profile);
    expect((await attached?.status())?.state).toBe("paused");
    await attached?.destroy();
    expect(await readdir(join(stateDir, "slots"))).toEqual([]);
    expect(await readdir(join(stateDir, "sandboxes"))).toEqual([]);
    const next = await p.create(profile);
    expect(egress.attached.get(next.id)?.host).toBe("198.18.0.1");
  });

  it("cleans up when the VM fails to start", async () => {
    world.failStartOnce();
    await expect(provider().create(profile)).rejects.toThrow(/boom/);
    expect(world.alive.size).toBe(0);
    expect(world.taps.size).toBe(0);
    expect(egress.attached.size).toBe(0);
    expect(await readdir(join(stateDir, "sandboxes"))).toEqual([]);
    expect(await readdir(join(stateDir, "slots"))).toEqual([]);
  });

  it("rejects an image with no configured root filesystem", async () => {
    await expect(provider().create({ ...profile, image: "other" })).rejects.toThrow(
      /no Firecracker root filesystem/,
    );
  });
});
