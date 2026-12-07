/**
 * Docker substrate for local development.
 *
 * NOT A SECURITY BOUNDARY. Containers share the host kernel, and on Docker
 * Desktop the "host" is a VM the operator's tools also use. What this
 * provider does enforce, so local behaviour matches production as closely as
 * practical:
 *
 * - no published ports: nothing outside Docker can connect in;
 * - without `egress`: a shared bridge network created `--internal` by
 *   default, so containers have no route out at all;
 * - with `egress`: a network per sandbox (internal, no host address) whose
 *   only other member is a relay to the sandbox's own egress broker
 *   listener, so the broker is the sandbox's only way out (`egress.ts`);
 * - no environment variables or secrets passed in, except the public proxy
 *   and CA settings (`sandboxProxyEnv()`); `no-new-privileges`, `NET_RAW`
 *   dropped, CPU/memory/pids limits from the profile;
 * - the guest agent is reached over a Unix socket on a bind-mounted host
 *   directory (standing in for vsock), never over the network.
 *
 * Pause/resume (memory snapshots) are not supported: `docker pause` only
 * freezes processes and releases no resources, so it would not honour the
 * `Sandbox.pause()` contract.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { connect as connectSocket } from "node:net";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { rootCertificates } from "node:tls";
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
import {
  type DockerEgressOptions,
  INSTALL_SYSTEM_TRUST,
  RELAY_ALIAS,
  relayContainerName,
  relayRunArgs,
  relayScriptPath,
  sandboxNetworkCreateArgs,
  sandboxNetworkName,
  sandboxProxyEnv,
} from "./egress.js";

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
  /**
   * Route the sandbox's traffic through an egress broker, which enforces the
   * profile's `egressPolicy`. Without it, sandboxes have no network at all.
   */
  egress?: DockerEgressOptions;
}

const PROVIDER_NAME = "docker";
const DEFAULT_UPLINK = "sb-egress-uplink";
const DEFAULT_RELAY_IMAGE = "node:22-bookworm-slim";
/** Where Debian/Ubuntu/Alpine images keep the system roots; read from the profile image. */
const SYSTEM_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
/** Ids this provider generates; anything else is not one of its containers. */
const SANDBOX_ID = /^sb-[0-9a-f]{12}$/;

export class DockerSandboxProvider implements SandboxProvider {
  readonly name = PROVIDER_NAME;
  readonly capabilities: SandboxCapabilities = { pauseResume: false };

  private readonly docker: DockerCli;
  private readonly network: string;
  private readonly connectMode: Exclude<ConnectMode, "auto">;
  private networkReady: Promise<void> | undefined;
  private uplinkReady: Promise<void> | undefined;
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
    if (!this.options.egress) await this.ensureNetwork();

    const id = `sb-${randomBytes(6).toString("hex")}`;
    const stateDir = await this.ensureStateDir();
    const hostSocketDir = join(stateDir, id);
    await mkdir(hostSocketDir, { mode: 0o700 });
    // The container's agent (often root, or an image-defined user) must be
    // able to create the socket here; the parent stateDir (0700) is what
    // keeps other host users out.
    await chmod(hostSocketDir, 0o777);

    const sandbox = new DockerSandbox(
      id,
      profile,
      this.docker,
      hostSocketDir,
      this.connectMode,
      this.options.egress,
    );
    try {
      const egress = this.options.egress
        ? await this.prepareEgress(id, profile, stateDir)
        : undefined;
      await this.docker.run(
        buildRunArgs({
          containerName: id,
          sandboxId: id,
          profile,
          network: egress ? sandboxNetworkName(id) : this.network,
          hostSocketDir,
          agentBundlePath,
          pidsLimit: this.options.pidsLimit ?? 1024,
          ...(egress ? { egress } : {}),
        }),
      );
      await sandbox.waitUntilReady(this.options.readyTimeoutMs ?? 30_000);
      if (egress) await sandbox.installSystemTrust();
    } catch (error) {
      await sandbox.destroy().catch(() => {});
      throw error;
    }
    return sandbox;
  }

  /**
   * Creates the sandbox's network, attaches it to the broker and starts its
   * relay. Returns what the sandbox container needs: the proxy environment
   * and the directory holding the CA files.
   */
  private async prepareEgress(
    id: string,
    profile: SandboxProfile,
    stateDir: string,
  ): Promise<{ env: Record<string, string>; caDir: string }> {
    const egress = this.options.egress as DockerEgressOptions;
    const uplink = egress.uplinkNetwork ?? DEFAULT_UPLINK;
    await this.ensureUplink(uplink);
    await this.docker.run(sandboxNetworkCreateArgs(id));
    const subnet = await this.networkSubnet(sandboxNetworkName(id));

    await this.startRelay(id, profile, uplink, subnet);

    // CA files, readable by any uid in the sandbox, mounted read-only.
    const caDir = join(stateDir, `${id}-egress`);
    await mkdir(caDir, { mode: 0o755 });
    await chmod(caDir, 0o755);
    const ca = egress.gateway.caCertificatePem;
    const roots = await this.imageRoots(profile.image);
    await writeFile(join(caDir, "ca.pem"), ca, { mode: 0o644 });
    await writeFile(join(caDir, "ca-bundle.pem"), `${roots}\n${ca}`, { mode: 0o644 });
    return { env: sandboxProxyEnv(), caDir };
  }

  /**
   * Linux: the uplink bridge's gateway address, which only containers on
   * that bridge route to. Docker Desktop: host loopback, which Desktop
   * exposes to containers as `host.docker.internal`.
   */
  private async defaultListen(
    uplink: string,
  ): Promise<{ host: string; hostFromContainers: string }> {
    if (platform() !== "linux") {
      return { host: "127.0.0.1", hostFromContainers: "host.docker.internal" };
    }
    const out = await this.docker.run([
      "network",
      "inspect",
      "--format",
      "{{range .IPAM.Config}}{{.Gateway}} {{end}}",
      uplink,
    ]);
    const gateway = out
      .trim()
      .split(/\s+/)
      .find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
    if (!gateway) throw new Error(`network ${uplink} has no IPv4 gateway`);
    return { host: gateway, hostFromContainers: gateway };
  }

  /**
   * The profile image's own root bundle, so opaque tunnels (which present
   * the real server's certificate) still verify. Falls back to the Mozilla
   * roots bundled with Node when the image has none.
   */
  private async imageRoots(image: string): Promise<string> {
    try {
      const roots = await this.docker.run([
        "run",
        "--rm",
        "--network",
        "none",
        "--entrypoint",
        "cat",
        image,
        SYSTEM_BUNDLE,
      ]);
      if (roots.includes("BEGIN CERTIFICATE")) return roots;
    } catch {
      // No bundle at the usual path.
    }
    return rootCertificates.join("\n");
  }

  private async networkSubnet(network: string): Promise<string> {
    const out = await this.docker.run([
      "network",
      "inspect",
      "--format",
      "{{range .IPAM.Config}}{{.Subnet}} {{end}}",
      network,
    ]);
    const subnet = out
      .trim()
      .split(/\s+/)
      .find((s) => /^\d+\.\d+\.\d+\.\d+\/\d+$/.test(s));
    if (!subnet) throw new Error(`network ${network} has no IPv4 subnet`);
    return subnet;
  }

  private ensureUplink(name: string): Promise<void> {
    this.uplinkReady ??= this.createNetworkIfMissing(name, [
      "--opt",
      "com.docker.network.bridge.enable_icc=false",
    ]);
    this.uplinkReady.catch(() => {
      this.uplinkReady = undefined;
    });
    return this.uplinkReady;
  }

  private async createNetworkIfMissing(name: string, options: string[]): Promise<void> {
    try {
      await this.docker.run(["network", "inspect", name]);
      return;
    } catch (error) {
      if (!(error instanceof DockerCliError && error.isNotFound)) throw error;
    }
    try {
      await this.docker.run([
        "network",
        "create",
        "--driver",
        "bridge",
        ...options,
        "--label",
        `${LABEL}.managed=true`,
        name,
      ]);
    } catch (error) {
      // Lost a race with another provider instance creating it.
      if (!(error instanceof DockerCliError && /already exists/i.test(error.stderr))) throw error;
    }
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
    const sandbox = new DockerSandbox(
      id,
      profile,
      this.docker,
      hostSocketDir,
      this.connectMode,
      this.options.egress,
    );
    // A restarted broker has no listener for this sandbox and the old relay
    // holds a dead token, so egress is rebuilt: new listener, new relay.
    if (this.options.egress) await this.reattachEgress(sandbox, profile);
    return sandbox;
  }

  private async reattachEgress(sandbox: DockerSandbox, profile: SandboxProfile): Promise<void> {
    const egress = this.options.egress as DockerEgressOptions;
    const uplink = egress.uplinkNetwork ?? DEFAULT_UPLINK;
    await removeContainer(this.docker, relayContainerName(sandbox.id));
    await this.ensureUplink(uplink);
    const subnet = await this.networkSubnet(sandboxNetworkName(sandbox.id));
    await this.startRelay(sandbox.id, profile, uplink, subnet);
  }

  /**
   * Attaches the sandbox to the broker (a fresh listener and token) and
   * starts its relay: on the uplink first, then joined to the sandbox
   * network as `sb-egress`.
   */
  private async startRelay(
    id: string,
    profile: SandboxProfile,
    uplink: string,
    sandboxSubnet: string,
  ): Promise<void> {
    const egress = this.options.egress as DockerEgressOptions;
    const listen = egress.listen ?? (await this.defaultListen(uplink));
    const attachment = await egress.gateway.attach(id, profile.egressPolicy, { host: listen.host });
    if (!attachment.token) throw new Error("the egress broker must require a relay token");
    await this.docker.run(
      relayRunArgs({
        sandboxId: id,
        image: egress.relayImage ?? DEFAULT_RELAY_IMAGE,
        uplinkNetwork: uplink,
        sandboxSubnet,
        brokerHost: listen.hostFromContainers,
        brokerPort: attachment.port,
        token: attachment.token,
        relayScriptPath: relayScriptPath(),
      }),
    );
    await this.docker.run([
      "network",
      "connect",
      "--alias",
      RELAY_ALIAS,
      sandboxNetworkName(id),
      relayContainerName(id),
    ]);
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
    const internal = this.options.internalNetwork ?? true;
    this.networkReady ??= this.createNetworkIfMissing(this.network, [
      ...(internal ? ["--internal"] : []),
      // Containers on this network cannot talk to each other.
      "--opt",
      "com.docker.network.bridge.enable_icc=false",
    ]);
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
    private readonly egress: DockerEgressOptions | undefined,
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
    await removeContainer(this.docker, this.id);
    if (this.egress) {
      await removeContainer(this.docker, relayContainerName(this.id));
      try {
        await this.docker.run(["network", "rm", sandboxNetworkName(this.id)]);
      } catch (error) {
        if (!(error instanceof DockerCliError && error.isNotFound)) throw error;
      }
      await this.egress.gateway.detach(this.id);
      await rm(`${this.hostSocketDir}-egress`, { recursive: true, force: true });
    }
    await rm(this.hostSocketDir, { recursive: true, force: true });
    this.destroyed = true;
  }

  /** Adds the broker CA to the image's system trust store, where the image supports it. */
  async installSystemTrust(): Promise<void> {
    await this.docker.run(["exec", "--user", "0", this.id, ...INSTALL_SYSTEM_TRUST]);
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

async function removeContainer(docker: DockerCli, name: string): Promise<void> {
  try {
    await docker.run(["rm", "--force", "--volumes", name]);
  } catch (error) {
    if (!(error instanceof DockerCliError && error.isNotFound)) throw error;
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
