/**
 * Entry point baked into sandbox images (bundled to `dist/guest-agent.mjs`).
 *
 *   sb-guest-agent [serve] [--socket PATH] [--cwd DIR] [--vsock PORT]
 *   sb-guest-agent relay [--socket PATH]
 *
 * Defaults come from SB_AGENT_SOCKET and SB_AGENT_CWD. With `--vsock`, the
 * agent also accepts connections on that vsock port (Firecracker guests),
 * bridged to the Unix socket by `socat` (see `vsock.ts`).
 */
import { parseArgs } from "node:util";
import { listen } from "./agent.js";
import { relay } from "./relay.js";
import { startVsockBridge } from "./vsock.js";

export const DEFAULT_SOCKET_PATH = "/run/sb-agent/agent.sock";
export const DEFAULT_CWD = "/workspace";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    socket: { type: "string", default: process.env.SB_AGENT_SOCKET ?? DEFAULT_SOCKET_PATH },
    cwd: { type: "string", default: process.env.SB_AGENT_CWD ?? DEFAULT_CWD },
    "socket-mode": { type: "string" },
    vsock: { type: "string" },
  },
});

const command = positionals[0] ?? "serve";

if (command === "serve") {
  const socketMode = values["socket-mode"] ? Number.parseInt(values["socket-mode"], 8) : undefined;
  const server = await listen({
    socketPath: values.socket,
    cwd: values.cwd,
    socketMode,
    onShutdown: (reason) => {
      process.stderr.write(`sb-guest-agent: shutdown requested${reason ? `: ${reason}` : ""}\n`);
      server.close(() => process.exit(0));
    },
  });
  process.stderr.write(`sb-guest-agent: listening on ${values.socket}\n`);
  if (values.vsock !== undefined) {
    const port = Number(values.vsock);
    const bridge = await startVsockBridge({ port, socketPath: values.socket }, (code, signal) => {
      // Without the bridge the host cannot reach the agent; exit so init restarts both.
      process.stderr.write(`sb-guest-agent: vsock bridge exited (${signal ?? code})\n`);
      process.exit(1);
    });
    process.once("exit", () => bridge.kill());
    process.stderr.write(`sb-guest-agent: listening on vsock port ${port}\n`);
  }
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => server.close(() => process.exit(0)));
  }
} else if (command === "relay") {
  await relay(values.socket).catch((error: Error) => {
    process.stderr.write(`sb-guest-agent relay: ${error.message}\n`);
    process.exit(1);
  });
  process.exit(0);
} else {
  process.stderr.write(`sb-guest-agent: unknown command ${JSON.stringify(command)}\n`);
  process.exit(2);
}
