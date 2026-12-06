import { mkdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { dirname } from "node:path";
import type { Duplex } from "node:stream";
import {
  CHANNELS,
  type Channel,
  FramedConnection,
  type GuestMessage,
  type HostMessage,
  HostMessageSchema,
  PROTOCOL_VERSION,
} from "@sb-agent-sandboxes/protocol";
import { ExecManager } from "./exec.js";
import { handleFsRequest } from "./fs-ops.js";

export const AGENT_NAME = "sb-guest-agent";
export const AGENT_VERSION = "0.1.0";

/** Channels this agent implements. `stream` is reserved and not implemented. */
export const IMPLEMENTED_CHANNELS: Channel[] = CHANNELS.filter((c) => c !== "stream");

export interface ServeOptions {
  /** Working directory for relative paths and exec requests. */
  cwd: string;
  /** Called when the host sends `lifecycle.shutdown`. */
  onShutdown?: (reason?: string) => void;
}

/**
 * Serves the protocol on one connection until it closes.
 *
 * Trust: the host side of the connection is trusted (only the host can open
 * it), but input is still schema-validated so a buggy host cannot crash the
 * agent. Processes started over a connection are killed when it closes.
 */
export function serveConnection(
  stream: Duplex,
  options: ServeOptions,
): FramedConnection<HostMessage, GuestMessage> {
  let exec: ExecManager | undefined;
  const conn = new FramedConnection<HostMessage, GuestMessage>(stream, {
    schema: HostMessageSchema,
    onMessage: (message) => handle(message),
    onInvalidMessage: (_raw, error) => {
      conn.send({
        v: PROTOCOL_VERSION,
        type: "error",
        code: "invalid_request",
        message: error.message,
      });
    },
    onClose: () => exec?.killAll(),
  });
  exec = new ExecManager(conn, options.cwd);

  const handle = (message: HostMessage): void => {
    switch (message.type) {
      case "lifecycle.heartbeat":
        conn.send(message);
        return;
      case "lifecycle.shutdown":
        exec?.killAll();
        options.onShutdown?.(message.reason);
        void conn.close();
        return;
      case "exec.start":
        exec?.start(message);
        return;
      case "exec.cancel":
        exec?.cancel(message.id, message.signal);
        return;
      case "fs.read":
      case "fs.write":
      case "fs.list":
      case "fs.stat":
        void handleFsRequest(message, options.cwd).then((reply) => conn.send(reply));
        return;
      case "stream.open":
      case "stream.data":
      case "stream.close":
        conn.send({
          v: PROTOCOL_VERSION,
          type: "error",
          id: message.id,
          code: "unimplemented",
          message: "the stream channel is reserved and not implemented by this agent",
        });
        return;
    }
  };

  conn.send({
    v: PROTOCOL_VERSION,
    type: "lifecycle.ready",
    agent: { name: AGENT_NAME, version: AGENT_VERSION },
    capabilities: IMPLEMENTED_CHANNELS,
  });
  return conn;
}

export interface ListenOptions extends ServeOptions {
  socketPath: string;
  /**
   * Mode for the socket file. The Docker provider needs other users (the
   * host operator) to connect, so it passes 0o666 and relies on the
   * permissions of the enclosing host directory for access control.
   */
  socketMode?: number;
}

/**
 * Listens on a Unix socket (a stand-in for vsock) and serves every
 * connection. Removes a stale socket file first.
 */
export async function listen(options: ListenOptions): Promise<Server> {
  await mkdir(dirname(options.socketPath), { recursive: true });
  await mkdir(options.cwd, { recursive: true });
  await rm(options.socketPath, { force: true });
  const server = createServer((socket) => {
    socket.on("error", () => {
      // Connection-level errors end that connection only; the agent keeps serving.
    });
    serveConnection(socket, options);
  });
  // The socket's mode is set through the umask at bind time: some bind-mount
  // filesystems (e.g. Docker Desktop file sharing) reject chmod on sockets.
  // listen() binds synchronously, so the umask is restored before any other
  // code runs.
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    const previousUmask =
      options.socketMode === undefined ? undefined : process.umask(~options.socketMode & 0o777);
    try {
      server.listen(options.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    } finally {
      if (previousUmask !== undefined) process.umask(previousUmask);
    }
  });
  return server;
}
