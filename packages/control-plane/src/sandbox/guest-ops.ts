/**
 * File operations the protocol's `fs` channel does not cover (realpath,
 * rename, truncate, fsync, append, mkdir, rm, temp files), run as one small
 * Node program inside the guest. The guest agent itself runs on Node, so
 * `node` is always present there.
 *
 * Trust: the program's output is guest-controlled. It is size-capped and
 * schema-validated, and only ever interpreted as a result or an errno code.
 * Its arguments are paths the agent chose; nothing secret is passed.
 */
import { z } from "zod";
import { type GuestChannel, GuestRequestError } from "./guest-channel.js";

/** Runs in the guest as `node -e PROGRAM <op> <args...>`; prints one JSON object. */
const PROGRAM = `
const fs = require("fs"), path = require("path"), os = require("os"), crypto = require("crypto");
const [op, ...a] = process.argv.slice(1);
const run = () => {
  switch (op) {
    case "realpath": return fs.realpathSync(a[0]);
    case "truncate": fs.truncateSync(a[0], Number(a[1])); return;
    case "append": fs.mkdirSync(path.dirname(a[0]), { recursive: true }); fs.appendFileSync(a[0], fs.readFileSync(0)); return;
    case "fsync": { const fd = fs.openSync(a[0], "r"); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } return; }
    case "rename": fs.renameSync(a[0], a[1]); return;
    case "mkdir": fs.mkdirSync(a[0], { recursive: a[1] === "1" }); return;
    case "rm": fs.rmSync(a[0], { recursive: a[1] === "1", force: a[2] === "1" }); return;
    case "mkdtemp": return fs.mkdtempSync(path.join(os.tmpdir(), a[0]));
    case "mktemp": { const p = path.join(os.tmpdir(), a[0] + crypto.randomBytes(6).toString("hex") + a[1]); fs.writeFileSync(p, "", { flag: "wx" }); return p; }
    default: throw Object.assign(new Error("unknown op " + op), { code: "EINVAL" });
  }
};
try { const value = run(); process.stdout.write(JSON.stringify(value === undefined ? { ok: true } : { ok: true, value })); }
catch (e) { process.stdout.write(JSON.stringify({ ok: false, code: String(e.code || "EUNKNOWN"), message: String(e.message) })); }
`;

export type GuestOp =
  | { op: "realpath"; path: string }
  | { op: "truncate"; path: string; size: number }
  | { op: "append"; path: string; data: Uint8Array }
  | { op: "fsync"; path: string }
  | { op: "rename"; from: string; to: string }
  | { op: "mkdir"; path: string; recursive: boolean }
  | { op: "rm"; path: string; recursive: boolean; force: boolean }
  | { op: "mkdtemp"; prefix: string }
  | { op: "mktemp"; prefix: string; suffix: string };

const MAX_OUTPUT_BYTES = 64 * 1024;

const ReplySchema = z.union([
  z.object({ ok: z.literal(true), value: z.string().max(4096).optional() }),
  z.object({ ok: z.literal(false), code: z.string().max(64), message: z.string().max(4096) }),
]);

/** A guest op failed with an errno-style code (`ENOENT`, `EACCES`, ...). */
export class GuestOpError extends Error {
  override readonly name = "GuestOpError";
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function argvOf(op: GuestOp): string[] {
  const flag = (b: boolean) => (b ? "1" : "0");
  switch (op.op) {
    case "realpath":
    case "fsync":
    case "append":
      return [op.op, op.path];
    case "truncate":
      return [op.op, op.path, String(op.size)];
    case "rename":
      return [op.op, op.from, op.to];
    case "mkdir":
      return [op.op, op.path, flag(op.recursive)];
    case "rm":
      return [op.op, op.path, flag(op.recursive), flag(op.force)];
    case "mkdtemp":
      return [op.op, op.prefix];
    case "mktemp":
      return [op.op, op.prefix, op.suffix];
  }
}

/** Runs one op; resolves with its string result, if any. Rejects with {@link GuestOpError}. */
export async function runGuestOp(
  channel: GuestChannel,
  op: GuestOp,
  options: { cwd: string },
): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  const exec = await channel.exec(
    {
      argv: ["node", "-e", PROGRAM, ...argvOf(op)],
      cwd: options.cwd,
      ...(op.op === "append" ? { stdin: Buffer.from(op.data).toString("base64") } : {}),
      timeoutMs: 60_000,
    },
    {
      onOutput: (stream, data) => {
        if (stream !== "stdout" || size > MAX_OUTPUT_BYTES) return;
        size += data.length;
        chunks.push(data);
      },
    },
  );
  try {
    await exec.done;
  } catch (error) {
    if (error instanceof GuestRequestError && error.code === "not_found") {
      throw new GuestOpError("ENOSYS", "node is not available in the sandbox");
    }
    throw error;
  }
  if (size > MAX_OUTPUT_BYTES) throw new GuestOpError("EPROTO", "guest op output too large");
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new GuestOpError("EPROTO", "guest op produced no valid result");
  }
  const reply = ReplySchema.safeParse(raw);
  if (!reply.success) throw new GuestOpError("EPROTO", "guest op produced a malformed result");
  if (!reply.data.ok) throw new GuestOpError(reply.data.code, reply.data.message);
  return reply.data.value;
}
