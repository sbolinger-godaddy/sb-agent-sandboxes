/**
 * vsock transport for the guest agent (Firecracker guests).
 *
 * Node has no AF_VSOCK support, so the agent keeps listening on its Unix
 * socket and a `socat` child bridges each vsock connection to it:
 *
 *   host ── v.sock "CONNECT <port>" ──► Firecracker ──AF_VSOCK──► socat ──► agent.sock ──► agent
 *
 * `socat` was chosen over a native addon or a hand-written C helper: it is
 * one Debian package in the image, has handled `VSOCK-LISTEN` since 1.7.4,
 * needs no compiler in the image build, and forks one bridge per
 * connection, so concurrent connections behave exactly as on the Unix
 * socket. The agent supervises it: if `socat` exits, the agent exits too,
 * and the guest's init restarts both (a guest without the bridge is
 * unreachable, so carrying on silently would be worse).
 *
 * Trust: only the host can open a vsock connection to the guest (vsock is
 * a host<->guest channel; there is no guest<->guest path), and inside the
 * guest only root can connect to the Unix socket.
 */
import { type ChildProcess, spawn } from "node:child_process";

export interface VsockBridgeOptions {
  /** vsock port to listen on (any CID). */
  port: number;
  /** The agent's Unix socket to forward each connection to. */
  socketPath: string;
  /** `socat` binary. Default `socat` on PATH. */
  socat?: string;
}

/** `socat` arguments: one forked child per vsock connection, each bridged to the agent socket. */
export function vsockBridgeArgs(options: VsockBridgeOptions): string[] {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 0xffff_ffff) {
    throw new Error(`invalid vsock port ${options.port}`);
  }
  if (/[,:!\s]/.test(options.socketPath)) {
    // socat address syntax uses these as separators.
    throw new Error(`socket path ${JSON.stringify(options.socketPath)} is not socat-safe`);
  }
  return [
    "-d",
    `VSOCK-LISTEN:${options.port},reuseaddr,fork`,
    `UNIX-CONNECT:${options.socketPath}`,
  ];
}

/**
 * Starts the vsock bridge. Resolves once `socat` is running; `onExit` is
 * called if it ever stops.
 */
export function startVsockBridge(
  options: VsockBridgeOptions,
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void,
): Promise<ChildProcess> {
  const child = spawn(options.socat ?? "socat", vsockBridgeArgs(options), {
    stdio: ["ignore", "inherit", "inherit"],
  });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => {
      child.off("error", reject);
      child.once("exit", onExit);
      resolve(child);
    });
  });
}
