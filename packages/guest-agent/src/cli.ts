/**
 * Entry point baked into sandbox images (bundled to `dist/guest-agent.mjs`).
 *
 *   sb-guest-agent [serve] [--socket PATH] [--cwd DIR]
 *   sb-guest-agent relay [--socket PATH]
 *
 * Defaults come from SB_AGENT_SOCKET and SB_AGENT_CWD.
 */
import { parseArgs } from "node:util";
import { listen } from "./agent.js";
import { relay } from "./relay.js";

export const DEFAULT_SOCKET_PATH = "/run/sb-agent/agent.sock";
export const DEFAULT_CWD = "/workspace";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    socket: { type: "string", default: process.env.SB_AGENT_SOCKET ?? DEFAULT_SOCKET_PATH },
    cwd: { type: "string", default: process.env.SB_AGENT_CWD ?? DEFAULT_CWD },
    "socket-mode": { type: "string" },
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
