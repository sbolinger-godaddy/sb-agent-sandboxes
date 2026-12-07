/**
 * Starting a Firecracker process under jailer and waiting for it (and then
 * the guest agent) to answer. Used for both a fresh boot and a restore.
 */
import { open, readFile, rm } from "node:fs/promises";
import { basename } from "node:path";
import type { Duplex } from "node:stream";
import type { SandboxProfile } from "@sb-agent-sandboxes/core";
import type { FirecrackerApi } from "./api.js";
import { FirecrackerError } from "./errors.js";
import type { HostCommands } from "./host.js";
import { IN_JAIL, jailerArgs, type SandboxPaths } from "./jail.js";

export interface VmHost {
  host: HostCommands;
  api: (socketPath: string) => FirecrackerApi;
  connectGuest: (udsPath: string, port: number, timeoutMs: number) => Promise<Duplex>;
  jailerBinary: string;
  firecrackerBinary: string;
  stateDir: string;
  uid: number;
  gid: number;
  cgroupParent?: string;
}

/**
 * Argument in Firecracker's command line identifying this sandbox's process.
 * jailer execs `firecracker --id <id> ...`; the id is unique to the sandbox.
 */
export const processMarker = (id: string) => id;

/** How long jailer and Firecracker get to bring the API socket up. */
const API_READY_MS = 10_000;

/**
 * Runs jailer for `id` and resolves with Firecracker's host pid once its
 * API answers. Files a previous run left in the jail (device nodes, API
 * and vsock sockets, the pid file) are removed first, so a paused sandbox
 * can be re-jailed in place. On failure, a Firecracker process that did
 * start is killed.
 */
export async function launchFirecracker(
  vm: VmHost,
  id: string,
  profile: SandboxProfile,
  paths: SandboxPaths,
): Promise<number> {
  const exec = basename(vm.firecrackerBinary);
  for (const file of ["dev", "run", IN_JAIL.vsock, exec, `${exec}.pid`]) {
    await rm(paths.inRoot(file), { recursive: true, force: true });
  }
  const log = await open(paths.log, "a", 0o600);
  let exitCode: number | null;
  try {
    const jailer = await vm.host.spawnDetached(
      vm.jailerBinary,
      jailerArgs({
        id,
        jailerBinary: vm.jailerBinary,
        firecrackerBinary: vm.firecrackerBinary,
        stateDir: vm.stateDir,
        uid: vm.uid,
        gid: vm.gid,
        profile,
        ...(vm.cgroupParent ? { cgroupParent: vm.cgroupParent } : {}),
      }),
      log.fd,
    );
    // With --new-pid-ns the jailer exits as soon as Firecracker is cloned.
    exitCode = await jailer.exited;
  } finally {
    await log.close();
  }
  if (exitCode !== 0) {
    throw new FirecrackerError(
      "process_failed",
      `jailer for ${id} exited with ${exitCode}${await logTail(paths.log)}`,
    );
  }
  const pid = Number.parseInt(await readFile(paths.inRoot(`${exec}.pid`), "utf8"), 10);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new FirecrackerError("process_failed", `jailer for ${id} wrote no valid pid`);
  }
  try {
    await waitForApi(vm, id, pid, paths);
  } catch (error) {
    killFirecracker(vm.host, pid);
    throw error;
  }
  return pid;
}

async function waitForApi(vm: VmHost, id: string, pid: number, paths: SandboxPaths) {
  const api = vm.api(paths.inRoot(IN_JAIL.apiSocket));
  const deadline = Date.now() + API_READY_MS;
  for (;;) {
    try {
      await api.describe();
      return;
    } catch (error) {
      if (!(error instanceof FirecrackerError && error.code === "api_unreachable")) throw error;
    }
    if (!(await vm.host.isRunning(pid, processMarker(id)))) {
      throw new FirecrackerError(
        "process_failed",
        `firecracker for ${id} exited during startup${await logTail(paths.log)}`,
      );
    }
    if (Date.now() > deadline) {
      throw new FirecrackerError(
        "api_timeout",
        `firecracker API for ${id} not up after ${API_READY_MS}ms`,
      );
    }
    await sleep(50);
  }
}

/**
 * Polls until the guest agent accepts a vsock connection, then closes it.
 * Fails early if the Firecracker process dies (e.g. a guest kernel panic,
 * which reboots, which Firecracker turns into an exit).
 */
export async function waitForGuest(
  vm: VmHost,
  id: string,
  pid: number,
  paths: SandboxPaths,
  agentPort: number,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const stream = await vm.connectGuest(paths.inRoot(IN_JAIL.vsock), agentPort, 2_000);
      stream.destroy();
      return;
    } catch (error) {
      if (!(error instanceof FirecrackerError && error.code === "guest_unreachable")) throw error;
    }
    if (!(await vm.host.isRunning(pid, processMarker(id)))) {
      throw new FirecrackerError(
        "process_failed",
        `sandbox ${id} stopped before its guest agent came up${await logTail(paths.log)}`,
      );
    }
    if (Date.now() > deadline) {
      throw new FirecrackerError(
        "guest_unreachable",
        `guest agent of ${id} not ready after ${timeoutMs}ms`,
      );
    }
    await sleep(200);
  }
}

/** SIGKILLs Firecracker's process group (it is a session leader, so pgid = pid). */
export function killFirecracker(host: HostCommands, pid: number): void {
  if (!host.kill(-pid, "SIGKILL")) host.kill(pid, "SIGKILL");
}

/** Waits until the process is gone. */
export async function waitForExit(
  host: HostCommands,
  pid: number,
  marker: string,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (await host.isRunning(pid, marker)) {
    if (Date.now() > deadline) {
      throw new FirecrackerError(
        "process_failed",
        `firecracker ${pid} still running after SIGKILL`,
      );
    }
    await sleep(50);
  }
}

/** The last lines of the jailer/Firecracker log, for error messages. Holds no guest data. */
async function logTail(path: string): Promise<string> {
  const text = await readFile(path, "utf8").catch(() => "");
  const lines = text.trim().split("\n").slice(-15).join("\n");
  return lines ? `:\n${lines}` : "";
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
