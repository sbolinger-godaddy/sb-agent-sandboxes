/**
 * A fake `aws` CLI for tests: understands just `ssm start-session ...`.
 * Behavior comes from the environment:
 *
 *   FAKE_AWS_MODE      forward (default) | sso-expired | plugin-missing |
 *                      access-denied | hang | die-once
 *   FAKE_AWS_TARGET    host:port to forward connections to (mode forward / die-once)
 *   FAKE_AWS_LOG       file: one JSON line per run with argv and AWS_PROFILE
 *   FAKE_AWS_STATE     file used by die-once to remember the first run
 *
 * Like the real one, it prints "Waiting for connections..." once it
 * listens on the local port.
 */
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Writes the fake as an executable script in `dir`; returns its path. */
export async function writeFakeAws(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "aws");
  await writeFile(path, `#!${process.execPath}\n${SCRIPT}`);
  await chmod(path, 0o755);
  return path;
}

// Plain JavaScript run by node directly: kept as a string so it needs no build.
const SCRIPT = String.raw`
const net = require("node:net");
const fs = require("node:fs");
const args = process.argv.slice(2);
const mode = process.env.FAKE_AWS_MODE || "forward";
if (process.env.FAKE_AWS_LOG) {
  fs.appendFileSync(process.env.FAKE_AWS_LOG, JSON.stringify({ args, profile: process.env.AWS_PROFILE, pid: process.pid }) + "\n");
}
if (args[0] !== "ssm" || args[1] !== "start-session") {
  process.stderr.write("fake aws: unsupported command\n");
  process.exit(2);
}
const params = JSON.parse(args[args.indexOf("--parameters") + 1]);
const localPort = Number(params.localPortNumber[0]);
process.stdout.write("\nStarting session with SessionId: fake-0123\n");
if (mode === "sso-expired") {
  process.stderr.write("Error when retrieving token from sso: Token has expired and refresh failed\n");
  process.exit(255);
}
if (mode === "plugin-missing") {
  process.stderr.write("SessionManagerPlugin is not found. Please refer to SessionManager Documentation here\n");
  process.exit(255);
}
if (mode === "access-denied") {
  process.stderr.write("An error occurred (AccessDeniedException) when calling the StartSession operation: not authorized\n");
  process.exit(254);
}
if (mode === "hang") {
  setInterval(() => {}, 1000);
} else {
  let dieNow = false;
  if (mode === "die-once" && !fs.existsSync(process.env.FAKE_AWS_STATE)) {
    fs.writeFileSync(process.env.FAKE_AWS_STATE, "1");
    dieNow = true;
  }
  const [host, port] = (process.env.FAKE_AWS_TARGET || "127.0.0.1:1").split(":");
  const server = net.createServer((socket) => {
    const upstream = net.connect(Number(port), host);
    socket.pipe(upstream).pipe(socket);
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
  });
  server.listen(localPort, "127.0.0.1", () => {
    process.stdout.write("Port " + localPort + " opened for sessionId fake-0123.\nWaiting for connections...\n");
    if (dieNow) setTimeout(() => { process.stderr.write("connection lost\n"); process.exit(1); }, 200);
  });
}
process.on("SIGTERM", () => process.exit(0));
`;
