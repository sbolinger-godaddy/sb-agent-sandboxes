/**
 * The host operations the provider needs, behind one interface so unit
 * tests can replace them. The real implementation runs programs with
 * `execFile` (argv, never a shell) and reports failures as structured
 * `HostCommandError`s carrying the exit code.
 */
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, chown, readFile, realpath, rmdir, stat, truncate } from "node:fs/promises";
import { basename } from "node:path";
import { SandboxesError } from "@sb-agent-sandboxes/core";
import { FirecrackerError } from "./errors.js";

/** A host program exited non-zero. `stderr` is kept for logs; callers branch on `exitCode`. */
export class HostCommandError extends SandboxesError {
  override readonly name = "HostCommandError";
  constructor(
    readonly command: string,
    readonly args: readonly string[],
    readonly exitCode: number | null,
    readonly stderr: string,
  ) {
    super(
      `${command} ${args.join(" ")} failed (exit ${exitCode}): ${stderr.trim() || "no output"}`,
    );
  }
}

export interface SpawnedProcess {
  pid: number;
  /** Resolves with the exit code (or `null` if killed by a signal). */
  exited: Promise<number | null>;
}

export interface HostCommands {
  /** Runs a program to completion; rejects with {@link HostCommandError}. */
  run(command: string, args: readonly string[], options?: { input?: string }): Promise<string>;
  /**
   * Starts a program in a new session (so it and its descendants form their
   * own process group), with no environment and stdout/stderr on `logFd`.
   */
  spawnDetached(command: string, args: readonly string[], logFd: number): Promise<SpawnedProcess>;
  /** Signals a process (or a process group, with a negative pid). False if it does not exist. */
  kill(pid: number, signal: NodeJS.Signals): boolean;
  /**
   * Whether `pid` is alive AND one of its command-line arguments is exactly
   * `marker`. Guards against a recycled pid after a host restart.
   */
  isRunning(pid: number, marker: string): Promise<boolean>;
  interfaceExists(name: string): Promise<boolean>;
  chown(path: string, uid: number, gid: number): Promise<void>;
  /** Copies a disk image, sharing blocks (reflink) where the filesystem can and keeping holes. */
  copySparse(source: string, destination: string): Promise<void>;
  /**
   * Grows an unmounted ext4 image file to `sizeBytes` (sparse) and its
   * filesystem with it. No-op if the file is already that large or larger.
   */
  growImage(path: string, sizeBytes: number): Promise<void>;
  /** Removes an empty cgroup v2 directory. Succeeds if it does not exist. */
  removeCgroup(path: string): Promise<void>;
  /** Rejects with a `host_misconfigured` error unless this host can run jailed VMs. */
  preflight(binaries: readonly string[]): Promise<void>;
}

export const systemHost: HostCommands = {
  run: (command, args, options = {}) =>
    new Promise((resolve, reject) => {
      const child = execFile(
        command,
        [...args],
        { maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (!error) return resolve(stdout);
          const code = typeof error.code === "number" ? error.code : null;
          reject(new HostCommandError(command, args, code, stderr || error.message));
        },
      );
      if (options.input !== undefined) child.stdin?.end(options.input);
    }),
  spawnDetached: (command, args, logFd) =>
    new Promise((resolve, reject) => {
      // Nothing from the control plane's environment belongs in the VMM
      // (jailer clears it as well).
      const child = spawn(command, [...args], {
        detached: true,
        env: {},
        stdio: ["ignore", logFd, logFd],
      });
      const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve({ pid: child.pid as number, exited });
      });
    }),
  kill: (pid, signal) => {
    try {
      process.kill(pid, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  },
  isRunning: async (pid, marker) => {
    try {
      const cmdline = await readFile(`/proc/${pid}/cmdline`, "utf8");
      return cmdline.split("\0").includes(marker);
    } catch {
      return false;
    }
  },
  interfaceExists: (name) =>
    access(`/sys/class/net/${name}`).then(
      () => true,
      () => false,
    ),
  chown,
  copySparse: (source, destination) =>
    systemHost
      .run("cp", ["--reflink=auto", "--sparse=always", "--no-preserve=all", source, destination])
      .then(() => undefined),
  growImage: async (path, sizeBytes) => {
    if ((await stat(path)).size >= sizeBytes) return;
    // A hole, not zeros: the copy stays sparse. resize2fs then extends the
    // filesystem into it; the image is freshly copied and never mounted,
    // so no fsck is needed first.
    await truncate(path, sizeBytes);
    await systemHost.run("resize2fs", [path]);
  },
  removeCgroup: async (path) => {
    // EBUSY until the killed VMM has been reaped by its new parent (init).
    for (let attempt = 0; ; attempt++) {
      try {
        await rmdir(path);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return;
        if (code !== "EBUSY" || attempt >= 50) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  },
  preflight: async (binaries) => {
    if (process.platform !== "linux") {
      throw new FirecrackerError("host_misconfigured", "Firecracker needs a Linux host with KVM");
    }
    if (process.getuid?.() !== 0) {
      throw new FirecrackerError(
        "host_misconfigured",
        "the Firecracker provider must run as root (jailer, tap devices, nftables)",
      );
    }
    await access("/dev/kvm", constants.R_OK | constants.W_OK).catch(() => {
      throw new FirecrackerError("host_misconfigured", "/dev/kvm is missing or not accessible");
    });
    for (const binary of binaries) {
      await access(binary, constants.X_OK).catch(() => {
        throw new FirecrackerError("host_misconfigured", `${binary} is missing or not executable`);
      });
      // jailer names the jail directory after the canonical exec file.
      if (basename(await realpath(binary)) !== basename(binary)) {
        throw new FirecrackerError(
          "host_misconfigured",
          `${binary} must not be a symlink to a differently named file`,
        );
      }
    }
  },
};
