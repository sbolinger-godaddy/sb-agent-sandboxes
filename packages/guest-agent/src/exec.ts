import { type ChildProcess, spawn } from "node:child_process";
import { resolve } from "node:path";
import type { ExecStartMessage, GuestMessage, HostMessage } from "@sb-agent-sandboxes/protocol";
import { type FramedConnection, PROTOCOL_VERSION } from "@sb-agent-sandboxes/protocol";

type Connection = FramedConnection<HostMessage, GuestMessage>;
type Signal = "SIGINT" | "SIGTERM" | "SIGKILL";

/** Processes started over one connection, keyed by request id. */
export class ExecManager {
  private readonly running = new Map<string, ChildProcess>();

  constructor(
    private readonly conn: Connection,
    private readonly cwd: string,
  ) {}

  start(request: ExecStartMessage): void {
    if (this.running.has(request.id)) {
      this.sendError(request.id, "invalid_request", `exec ${request.id} is already running`);
      return;
    }
    const [command, ...args] = request.argv as [string, ...string[]];
    const child = spawn(command, args, {
      cwd: request.cwd ? resolve(this.cwd, request.cwd) : this.cwd,
      env: { ...process.env, ...request.env },
      stdio: ["pipe", "pipe", "pipe"],
      // Own process group, so cancel/timeout/disconnect reach grandchildren too.
      detached: true,
    });
    this.running.set(request.id, child);

    let finished = false;
    let timedOut = false;
    const finish = (message: GuestMessage) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      this.running.delete(request.id);
      this.conn.send(message);
    };

    const timer = request.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killGroup(child, "SIGKILL");
        }, request.timeoutMs)
      : undefined;

    this.forward(request.id, child, "stdout");
    this.forward(request.id, child, "stderr");

    child.stdin?.on("error", () => {
      // The process exited without reading its stdin; nothing to report.
    });
    if (request.stdin) child.stdin?.end(Buffer.from(request.stdin, "base64"));
    else child.stdin?.end();

    child.once("error", (error: NodeJS.ErrnoException) => {
      const code =
        error.code === "ENOENT"
          ? "not_found"
          : error.code === "EACCES"
            ? "permission_denied"
            : "internal";
      finish({ v: PROTOCOL_VERSION, type: "error", id: request.id, code, message: error.message });
    });
    // "close" (not "exit") fires after stdout/stderr are drained, so the
    // exit message is always the last message for this request.
    child.once("close", (exitCode, signal) => {
      finish({
        v: PROTOCOL_VERSION,
        type: "exec.exit",
        id: request.id,
        exitCode,
        signal,
        timedOut,
      });
    });
  }

  cancel(id: string, signal: Signal = "SIGTERM"): void {
    const child = this.running.get(id);
    if (!child) {
      this.sendError(id, "not_found", `no running exec ${id}`);
      return;
    }
    killGroup(child, signal);
  }

  /** Kills every process started over this connection. */
  killAll(): void {
    for (const child of this.running.values()) killGroup(child, "SIGKILL");
  }

  private forward(id: string, child: ChildProcess, stream: "stdout" | "stderr"): void {
    const readable = child[stream];
    readable?.on("data", (chunk: Buffer) => {
      const ok = this.conn.send({
        v: PROTOCOL_VERSION,
        type: "exec.output",
        id,
        stream,
        data: chunk.toString("base64"),
      });
      if (!ok && this.conn.isOpen) {
        // Backpressure: stop reading the child until the host catches up.
        readable.pause();
        void this.conn.whenDrained().then(() => readable.resume());
      }
    });
  }

  private sendError(id: string, code: "invalid_request" | "not_found", message: string): void {
    this.conn.send({ v: PROTOCOL_VERSION, type: "error", id, code, message });
  }
}

/**
 * Signals the whole process group. Deliberately does not skip children that
 * have already exited: a backgrounded grandchild may still hold the group
 * (and its stdout) open.
 */
function killGroup(child: ChildProcess, signal: Signal): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // Group already gone; fall back to the direct child in case it is not.
    child.kill(signal);
  }
}
