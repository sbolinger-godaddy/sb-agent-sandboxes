/**
 * Docker substrate for local development.
 *
 * NOT A SECURITY BOUNDARY. Containers share the host kernel, and on Docker
 * Desktop the "host" is a VM the operator's tools also use. What this
 * provider does enforce, so local behaviour matches production as closely as
 * practical:
 *
 * - no published ports: nothing outside Docker can connect in;
 * - a dedicated bridge network per provider, created `--internal` by
 *   default so containers have no route out at all (once the egress broker
 *   exists, it will be the network's only way out);
 * - no environment variables or secrets passed in; `no-new-privileges`,
 *   `NET_RAW` dropped, CPU/memory/pids limits from the profile;
 * - the guest agent is reached over a Unix socket on a bind-mounted host
 *   directory (standing in for vsock), never over the network.
 *
 * Pause/resume (memory snapshots) are not supported: `docker pause` only
 * freezes processes and releases no resources, so it would not honour the
 * `Sandbox.pause()` contract.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import {
  type Sandbox,
  type SandboxCapabilities,
  type SandboxProfile,
  SandboxProfileSchema,
  type SandboxProvider,
  type SandboxStatus,
  UnsupportedError,
} from "@sb-agent-sandboxes/core";
import {
  buildRunArgs,
  GUEST_AGENT_PATH,
  GUEST_SOCKET_PATH,
  LABEL,
  stateFromDocker,
} from "./container.js";
import { type DockerCli, DockerCliError, dockerCli } from "./docker-cli.js";

/**
 * How the host reaches the guest agent's socket.
 * - `socket`: connect to the bind-mounted socket file directly. Works when
 *   the Docker daemon shares the host kernel (Linux).
 * - `exec`: run `docker exec -i <container> node agent relay` and speak over
 *   its stdio. Needed on Docker Desktop (macOS/Windows), whose file sharing
 *   does not carry Unix socket connections between host and VM.
 * - `auto`: `socket` on Linux, `exec` elsewhere.
 */
export type ConnectMode = "auto" | "socket" | "exec";

export interface DockerSandboxProviderOptions {
  /** Docker network for sandboxes; created if missing. Default `sb-sandboxes`. */
  network?: string;
  /**
   * Create the network with `--internal` (no external connectivity).
   * Default true. Only applies when this provider creates the network.
   */
  internalNetwork?: boolean;
  /** Host directory for per-sandbox socket directories. Default: a fresh temp dir. */
  stateDir?: string;
  /** Host path of the bundled guest agent. Default: the one shipped in `@sb-agent-sandboxes/guest-agent`. */
  agentBundlePath?: string;
  connectMode?: ConnectMode;
  /** How long `create()` waits for the guest agent's socket. Default 30s. */
  readyTimeoutMs?: number;
  pidsLimit?: number;
  docker?: DockerCli;
}

const PROVIDER_NAME = "docker";
/** Ids this provider generates; anything else is not one of its containers. */
const SANDBOX_ID = /^sb-[0-9a-f]{12}$/;

export class DockerSandboxProvider implements SandboxProvider {
  readonly name = PROVIDER_NAME;
  readonly capabilities: SandboxCapabilities = { pauseResume: false };

  private readonly docker: DockerCli;
  private readonly network: string;
  private readonly connectMode: Exclude<ConnectMode, "auto">;
  private networkReady: Promise<void> | undefined;
  private stateDir: Promise<string> | undefined;

  constructor(private readonly options: DockerSandboxProviderOptions = {}) {
    this.docker = options.docker ?? dockerCli();
    this.network = options.network ?? "sb-sandboxes";
    const mode = options.connectMode ?? "auto";
    this.connectMode = mode === "auto" ? (process.platform === "linux" ? "socket" : "exec") : mode;
  }

  async create(profileInput: SandboxProfile): Promise<Sandbox> {
    const profile = SandboxProfileSchema.parse(profileInput);
    const agentBundlePath = this.options.agentBundlePath ?? resolveAgentBundle();
    await access(agentBundlePath).catch(() => {
      throw new Error(`guest agent bundle not found at ${agentBundlePath}; ${BUILD_HINT}`);
    });
    await this.ensureNetwork();

    const id = `sb-${randomBytes(6).toString("hex")}`;
    const hostSocketDir = join(await this.ensureStateDir(), id);
    await mkdir(hostSocketDir, { mode: 0o700 });
    // The container's agent (often root, or an image-defined user) must be
    // able to create the socket here; the parent stateDir (0700) is what
    // keeps other host users out.
    await chmod(hostSocketDir, 0o777);

    const args = buildRunArgs({
      containerName: id,
      sandboxId: id,
      profile,
      network: this.network,
      hostSocketDir,
      agentBundlePath,
      pidsLimit: this.options.pidsLimit ?? 1024,
    });
    const sandbox = new DockerSandbox(id, profile, this.docker, hostSocketDir, this.connectMode);
    try {
      await this.docker.run(args);
      await sandbox.waitUntilReady(this.options.readyTimeoutMs ?? 30_000);
    } catch (error) {
      await sandbox.destroy().catch(() => {});
      throw error;
    }
    return sandbox;
  }

  /**
   * Reattaches to a container created by a provider with the same `stateDir`
   * (the direct-socket connect mode finds the socket there). Containers
   * without this provider's sandbox-id label are treated as absent.
   */
  async attach(id: string, profileInput: SandboxProfile): Promise<Sandbox | undefined> {
    if (!SANDBOX_ID.test(id)) return undefined;
    const profile = SandboxProfileSchema.parse(profileInput);
    let labels: Record<string, string> | null;
    try {
      const out = await this.docker.run([
        "inspect",
        "--type",
        "container",
        "--format",
        "{{json .Config.Labels}}",
        id,
      ]);
      labels = JSON.parse(out) as Record<string, string> | null;
    } catch (error) {
      if (error instanceof DockerCliError && error.isNotFound) return undefined;
      throw error;
    }
    if (labels?.[`${LABEL}.sandbox-id`] !== id) return undefined;
    const hostSocketDir = join(await this.ensureStateDir(), id);
    return new DockerSandbox(id, profile, this.docker, hostSocketDir, this.connectMode);
  }

  private ensureStateDir(): Promise<string> {
    this.stateDir ??= (async () => {
      const dir = this.options.stateDir ?? (await mkdtemp(join(tmpdir(), "sb-docker-")));
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
      return dir;
    })();
    return this.stateDir;
  }

  private ensureNetwork(): Promise<void> {
    this.networkReady ??= (async () => {
      try {
        await this.docker.run(["network", "inspect", this.network]);
        return;
      } catch (error) {
        if (!(error instanceof DockerCliError && error.isNotFound)) throw error;
      }
      const internal = this.options.internalNetwork ?? true;
      try {
        await this.docker.run([
          "network",
          "create",
          "--driver",
          "bridge",
          ...(internal ? ["--internal"] : []),
          // Containers on this network cannot talk to each other.
          "--opt",
          "com.docker.network.bridge.enable_icc=false",
          "--label",
          `${LABEL}.managed=true`,
          this.network,
        ]);
      } catch (error) {
        // Lost a race with another provider instance creating it.
        if (!(error instanceof DockerCliError && /already exists/i.test(error.stderr))) throw error;
      }
    })();
    this.networkReady.catch(() => {
      this.networkReady = undefined;
    });
    return this.networkReady;
  }
}

class DockerSandbox implements Sandbox {
  private destroyed = false;

  constructor(
    readonly id: string,
    readonly profile: SandboxProfile,
    private readonly docker: DockerCli,
    private readonly hostSocketDir: string,
    private readonly connectMode: "socket" | "exec",
  ) {}

  async connect(): Promise<Duplex> {
    const { state, detail } = await this.status();
    if (state !== "running") {
      throw new Error(`sandbox ${this.id} is ${state}${detail ? ` (${detail})` : ""}`);
    }
    return this.connectMode === "socket" ? this.connectSocket() : this.connectExec();
  }

  pause(): Promise<void> {
    return Promise.reject(
      new UnsupportedError(
        "pause",
        PROVIDER_NAME,
        "containers cannot be snapshotted with memory state",
      ),
    );
  }

  resume(): Promise<void> {
    return Promise.reject(new UnsupportedError("resume", PROVIDER_NAME, "pause is not supported"));
  }

  async destroy(): Promise<void> {
    try {
      await this.docker.run(["rm", "--force", "--volumes", this.id]);
    } catch (error) {
      if (!(error instanceof DockerCliError && error.isNotFound)) throw error;
    }
    await rm(this.hostSocketDir, { recursive: true, force: true });
    this.destroyed = true;
  }

  async status(): Promise<SandboxStatus> {
    if (this.destroyed) return { id: this.id, state: "destroyed" };
    try {
      const out = await this.docker.run([
        "inspect",
        "--type",
        "container",
        "--format",
        "{{json .State}}",
        this.id,
      ]);
      const state = JSON.parse(out) as { Status: string; ExitCode: number; Error: string };
      const detail =
        state.Status === "exited"
          ? `exit code ${state.ExitCode}${state.Error ? `: ${state.Error}` : ""}`
          : undefined;
      return { id: this.id, state: stateFromDocker(state.Status), ...(detail ? { detail } : {}) };
    } catch (error) {
      if (error instanceof DockerCliError && error.isNotFound)
        return { id: this.id, state: "destroyed" };
      throw error;
    }
  }

  /** Polls until the guest agent's socket accepts connections. */
  async waitUntilReady(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { state, detail } = await this.status();
      if (state === "stopped" || state === "destroyed") {
        const logs = await this.docker
          .run(["logs", "--tail", "20", this.id], { includeStderr: true })
          .catch(() => "");
        throw new Error(
          `sandbox ${this.id} exited during startup (${detail ?? state})${logs ? `:\n${logs}` : ""}`,
        );
      }
      if (state === "running" && (await this.socketExists())) return;
      if (Date.now() > deadline)
        throw new Error(`sandbox ${this.id} not ready after ${timeoutMs}ms`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  private async socketExists(): Promise<boolean> {
    if (this.connectMode === "socket") {
      return access(join(this.hostSocketDir, "agent.sock")).then(
        () => true,
        () => false,
      );
    }
    return this.docker.run(["exec", this.id, "test", "-S", GUEST_SOCKET_PATH]).then(
      () => true,
      () => false,
    );
  }

  private connectSocket(): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      const socket = connectSocket(join(this.hostSocketDir, "agent.sock"));
      socket.once("connect", () => {
        socket.off("error", reject);
        resolve(socket);
      });
      socket.once("error", reject);
    });
  }

  private async connectExec(): Promise<Duplex> {
    const child = spawn(
      this.docker.binary,
      ["exec", "-i", this.id, "node", GUEST_AGENT_PATH, "relay", "--socket", GUEST_SOCKET_PATH],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
    stream.once("close", () => child.kill());
    child.once("exit", (code) => {
      if (code !== 0 && code !== null && !stream.destroyed) {
        stream.destroy(new Error(`docker exec relay exited with ${code}: ${stderr.trim()}`));
      }
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    return stream;
  }
}

const BUILD_HINT = "run `pnpm --filter '@sb-agent-sandboxes/guest-agent...' build`";

function resolveAgentBundle(): string {
  try {
    return createRequire(import.meta.url).resolve("@sb-agent-sandboxes/guest-agent/bundle");
  } catch {
    throw new Error(`guest agent bundle not found; ${BUILD_HINT}`);
  }
}
