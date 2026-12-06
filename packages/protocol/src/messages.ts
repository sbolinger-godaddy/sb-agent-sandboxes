/**
 * Message definitions for the guest <-> host protocol.
 *
 * The host (control plane / host agent) is trusted. The guest (everything
 * inside the sandbox, including the guest agent) is NOT: assume it is fully
 * compromised. Every message received from the guest must therefore be
 * validated with {@link GuestMessageSchema} before use, and nothing secret may
 * ever be placed in a host -> guest message.
 *
 * Every message carries `v` (the protocol version) and a dotted `type` of the
 * form `<channel>.<kind>`. Channels:
 *
 * - `lifecycle` — ready / heartbeat / shutdown for the connection as a whole.
 * - `exec`      — tool execution: start a process, stream its output, report exit.
 * - `fs`        — file operations: read, write, list, stat.
 * - `stream`    — RESERVED for portals and computer use (proxying a byte
 *                 stream to a port inside the guest). The message types are
 *                 defined so the wire format is stable, but no implementation
 *                 exists yet: guests answer `stream.open` with an
 *                 `unimplemented` error and hosts must not depend on it.
 *
 * A future "chat relay" channel (for an agent CLI running inside the sandbox)
 * will be added as its own channel rather than overloading `exec`.
 *
 * Binary payloads (`data`, `stdin`) are base64-encoded strings.
 */
import { z } from "zod";

/** Current protocol version. Bumped on any incompatible wire change. */
export const PROTOCOL_VERSION = 1;

/** Largest file payload a single `fs.read` / `fs.write` may carry (raw bytes). */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;

const version = z.literal(PROTOCOL_VERSION);
const requestId = z.string().min(1).max(128);
const filePath = z.string().min(1).max(4096);
/** Base64 string. Decoded with `Buffer.from(s, "base64")` by the receiver. */
const base64 = z.string();

export const CHANNELS = ["lifecycle", "exec", "fs", "stream"] as const;
export type Channel = (typeof CHANNELS)[number];

/** Returns the channel a message `type` belongs to. */
export function channelOf(type: string): Channel | undefined {
  const channel = type.slice(0, type.indexOf("."));
  return (CHANNELS as readonly string[]).includes(channel) ? (channel as Channel) : undefined;
}

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

/** Guest -> host. Sent once, immediately after a connection is established. */
export const ReadyMessageSchema = z.object({
  v: version,
  type: z.literal("lifecycle.ready"),
  agent: z.object({ name: z.string().max(128), version: z.string().max(64) }),
  /** Channels this guest implements. `stream` is absent until implemented. */
  capabilities: z.array(z.enum(CHANNELS)).max(CHANNELS.length),
});

/** Either direction. The host sends one; the guest echoes it with the same `seq`. */
export const HeartbeatMessageSchema = z.object({
  v: version,
  type: z.literal("lifecycle.heartbeat"),
  seq: z.number().int().nonnegative(),
});

/** Host -> guest. Ask the guest agent to terminate its processes and exit. */
export const ShutdownMessageSchema = z.object({
  v: version,
  type: z.literal("lifecycle.shutdown"),
  reason: z.string().max(1024).optional(),
});

// ---------------------------------------------------------------------------
// exec
// ---------------------------------------------------------------------------

/**
 * Host -> guest. Start a process. `argv[0]` is resolved via PATH; no shell is
 * involved unless the host asks for one explicitly (e.g. `["sh", "-c", ...]`).
 * `env` is merged over the guest agent's environment and must never contain
 * secrets — credentials are injected at the egress broker, not here.
 */
export const ExecStartMessageSchema = z.object({
  v: version,
  type: z.literal("exec.start"),
  id: requestId,
  argv: z.array(z.string()).min(1),
  cwd: filePath.optional(),
  env: z.record(z.string(), z.string()).optional(),
  stdin: base64.optional(),
  timeoutMs: z.number().int().positive().optional(),
});

/** Host -> guest. Signal a running process (and its process group). */
export const ExecCancelMessageSchema = z.object({
  v: version,
  type: z.literal("exec.cancel"),
  id: requestId,
  signal: z.enum(["SIGINT", "SIGTERM", "SIGKILL"]).optional(),
});

/** Guest -> host. A chunk of process output. */
export const ExecOutputMessageSchema = z.object({
  v: version,
  type: z.literal("exec.output"),
  id: requestId,
  stream: z.enum(["stdout", "stderr"]),
  data: base64,
});

/** Guest -> host. Final message for an exec request; no output follows it. */
export const ExecExitMessageSchema = z.object({
  v: version,
  type: z.literal("exec.exit"),
  id: requestId,
  exitCode: z.number().int().nullable(),
  signal: z.string().max(32).nullable(),
  timedOut: z.boolean(),
});

// ---------------------------------------------------------------------------
// fs
// ---------------------------------------------------------------------------

/** Relative paths are resolved against the guest agent's working directory. */
export const FsReadMessageSchema = z.object({
  v: version,
  type: z.literal("fs.read"),
  id: requestId,
  path: filePath,
  maxBytes: z.number().int().positive().max(MAX_FILE_BYTES).optional(),
});

export const FsWriteMessageSchema = z.object({
  v: version,
  type: z.literal("fs.write"),
  id: requestId,
  path: filePath,
  data: base64,
  mode: z.number().int().min(0).max(0o7777).optional(),
  createParents: z.boolean().optional(),
});

export const FsListMessageSchema = z.object({
  v: version,
  type: z.literal("fs.list"),
  id: requestId,
  path: filePath,
});

export const FsStatMessageSchema = z.object({
  v: version,
  type: z.literal("fs.stat"),
  id: requestId,
  path: filePath,
});

export const FileTypeSchema = z.enum(["file", "directory", "symlink", "other"]);
export type FileType = z.infer<typeof FileTypeSchema>;

export const FsReadResultMessageSchema = z.object({
  v: version,
  type: z.literal("fs.read.result"),
  id: requestId,
  data: base64,
  /** Total file size in bytes; may exceed the returned data if truncated. */
  size: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

export const FsWriteResultMessageSchema = z.object({
  v: version,
  type: z.literal("fs.write.result"),
  id: requestId,
  bytesWritten: z.number().int().nonnegative(),
});

export const FsListResultMessageSchema = z.object({
  v: version,
  type: z.literal("fs.list.result"),
  id: requestId,
  entries: z.array(z.object({ name: z.string(), type: FileTypeSchema })),
});

export const FileStatSchema = z.object({
  type: FileTypeSchema,
  size: z.number().int().nonnegative(),
  mode: z.number().int().nonnegative(),
  mtimeMs: z.number(),
});
export type FileStat = z.infer<typeof FileStatSchema>;

export const FsStatResultMessageSchema = z.object({
  v: version,
  type: z.literal("fs.stat.result"),
  id: requestId,
  stat: FileStatSchema,
});

// ---------------------------------------------------------------------------
// stream (RESERVED — not implemented)
// ---------------------------------------------------------------------------

/**
 * RESERVED. Host -> guest: open a byte stream to a TCP port on the guest's
 * loopback interface (portals), or to another guest-local endpoint (computer
 * use). Guests currently reply with an `unimplemented` error.
 */
export const StreamOpenMessageSchema = z.object({
  v: version,
  type: z.literal("stream.open"),
  id: requestId,
  target: z.object({ kind: z.literal("tcp"), port: z.number().int().min(1).max(65535) }),
});

/** RESERVED. Either direction: bytes for an open stream. */
export const StreamDataMessageSchema = z.object({
  v: version,
  type: z.literal("stream.data"),
  id: requestId,
  data: base64,
});

/** RESERVED. Either direction: close an open stream. */
export const StreamCloseMessageSchema = z.object({
  v: version,
  type: z.literal("stream.close"),
  id: requestId,
});

// ---------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------

export const ERROR_CODES = [
  "invalid_request",
  "not_found",
  "permission_denied",
  "already_exists",
  "unimplemented",
  "internal",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * Guest -> host. A request failed. With an `id`, it terminates that request;
 * without one, it describes a connection-level failure.
 */
export const ErrorMessageSchema = z.object({
  v: version,
  type: z.literal("error"),
  id: requestId.optional(),
  code: z.enum(ERROR_CODES),
  message: z.string().max(4096),
});

// ---------------------------------------------------------------------------
// direction unions
// ---------------------------------------------------------------------------

/** Every message the host may send. Guests validate input against this. */
export const HostMessageSchema = z.discriminatedUnion("type", [
  HeartbeatMessageSchema,
  ShutdownMessageSchema,
  ExecStartMessageSchema,
  ExecCancelMessageSchema,
  FsReadMessageSchema,
  FsWriteMessageSchema,
  FsListMessageSchema,
  FsStatMessageSchema,
  StreamOpenMessageSchema,
  StreamDataMessageSchema,
  StreamCloseMessageSchema,
]);

/** Every message the guest may send. Hosts MUST validate input against this. */
export const GuestMessageSchema = z.discriminatedUnion("type", [
  ReadyMessageSchema,
  HeartbeatMessageSchema,
  ExecOutputMessageSchema,
  ExecExitMessageSchema,
  FsReadResultMessageSchema,
  FsWriteResultMessageSchema,
  FsListResultMessageSchema,
  FsStatResultMessageSchema,
  StreamDataMessageSchema,
  StreamCloseMessageSchema,
  ErrorMessageSchema,
]);

export type HostMessage = z.infer<typeof HostMessageSchema>;
export type GuestMessage = z.infer<typeof GuestMessageSchema>;
export type ReadyMessage = z.infer<typeof ReadyMessageSchema>;
export type ExecStartMessage = z.infer<typeof ExecStartMessageSchema>;
export type ExecExitMessage = z.infer<typeof ExecExitMessageSchema>;
export type ErrorMessage = z.infer<typeof ErrorMessageSchema>;

/** Distributive `Omit` that keeps discriminated unions intact. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A message without its `v` field; {@link withVersion} fills it in. */
export type Unversioned<T> = DistributiveOmit<T, "v">;

export function withVersion<T extends { v: typeof PROTOCOL_VERSION }>(message: Unversioned<T>): T {
  return { v: PROTOCOL_VERSION, ...message } as unknown as T;
}
