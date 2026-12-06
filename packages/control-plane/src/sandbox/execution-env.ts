/**
 * Pi Durable `ExecutionEnv` backed by a sandbox's guest agent: every file
 * and process operation a tool performs runs inside the sandbox over the
 * guest protocol, never on the control plane host.
 *
 * Trust: results come from the guest and are untrusted data. They are
 * returned to tools as data (file contents, output text) and never
 * interpreted by the control plane. Requests carry only what the agent asked
 * for; the control plane's own environment and secrets are never forwarded
 * (`env` in exec options is limited to what the calling tool passes).
 *
 * Deviations from `NodeExecutionEnv`, all permitted by the interface:
 * - `watch()` and `listFiles()` report `not_supported`.
 * - `exec()` never spills (no `spillPath`) and ignores `window`: every chunk
 *   is delivered and the Harness keeps the tail. `inheritEnv: false` is not
 *   honoured: the process inherits the guest agent's environment, which by
 *   the sandbox contract holds nothing secret.
 * - Files are read whole, up to the protocol's per-message limit
 *   (`MAX_FILE_BYTES`); larger files fail with `invalid`.
 */
import { constants as osConstants } from "node:os";
import { posix } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
  type BinaryReader,
  type DirReader,
  type ExecutionEnv,
  ExecutionError,
  FileError,
  type FileErrorCode,
  type FileInfo,
  type FileKind,
  type FileWatcher,
  LineScanner,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  StreamDecoder,
  type TextLineReader,
} from "@earendil-works/pi-durable/env";
import { MAX_FILE_BYTES } from "@sb-agent-sandboxes/protocol";
import {
  type GuestChannel,
  GuestConnectionError,
  GuestRequestError,
  type RunningExec,
} from "./guest-channel.js";
import { type GuestOp, GuestOpError, runGuestOp } from "./guest-ops.js";

export interface SandboxExecutionEnvOptions {
  /**
   * File namespace id: equal ids see the same files. One per session, so
   * Pi's per-file mutation queue serializes edits to one sandbox's files.
   */
  id: string;
  /** Working directory inside the guest; relative paths resolve against it. */
  cwd: string;
  channel: GuestChannel;
  /** Program and flag that run a string command. Default `["bash", "-c"]`. */
  shell?: readonly string[];
}

const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
const fail = <E>(error: E): Result<never, E> => ({ ok: false, error });

export class SandboxExecutionEnv implements ExecutionEnv {
  readonly id: string;
  cwd: string;
  private readonly channel: GuestChannel;
  private readonly shell: readonly string[];
  private readonly running = new Set<RunningExec>();

  constructor(options: SandboxExecutionEnvOptions) {
    this.id = options.id;
    this.cwd = options.cwd;
    this.channel = options.channel;
    this.shell = options.shell ?? ["bash", "-c"];
  }

  // -------------------------------------------------------------------------
  // paths

  async absolutePath(path: string, _context: Context): Promise<Result<string, FileError>> {
    return ok(this.resolve(path));
  }

  async joinPath(parts: string[], _context: Context): Promise<Result<string, FileError>> {
    return ok(posix.join(...parts));
  }

  canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
    return this.op(path, context, async (abs) => {
      const real = await this.guestOp({ op: "realpath", path: abs });
      if (real === undefined) throw new GuestOpError("EPROTO", "realpath returned nothing");
      return real;
    });
  }

  // -------------------------------------------------------------------------
  // reads

  readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
    return this.op(path, context, (abs) => this.readWhole(abs));
  }

  readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
    return this.op(path, context, async (abs) =>
      new TextDecoder().decode(await this.readWhole(abs)),
    );
  }

  async readTextLines(
    path: string,
    options: { maxLines?: number } | undefined,
    context: Context,
  ): Promise<Result<string[], FileError>> {
    const text = await this.readTextFile(path, context);
    if (!text.ok) return text;
    const lines = splitLines(text.value).map((line) => line.text);
    return ok(options?.maxLines === undefined ? lines : lines.slice(0, options.maxLines));
  }

  async openTextLineReader(
    path: string,
    context: Context,
  ): Promise<Result<TextLineReader, FileError>> {
    const text = await this.readTextFile(path, context);
    if (!text.ok) return text;
    const lines = splitLines(text.value);
    let index = 0;
    return ok({
      readLine: async () => ok(lines[index++]),
      close: async () => {},
    });
  }

  /** Reads the file once at open, so every call sees the same content, as the interface requires. */
  openBinaryReader(
    path: string,
    options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    return this.op(path, context, async (abs) => {
      const info = await this.stat(abs);
      if (info.kind === "directory") throw new FileError("is_directory", "is a directory", abs);
      if (info.kind === "symlink" && options?.noFollow) {
        throw new FileError("invalid", "is a symbolic link", abs);
      }
      const bytes = await this.readWhole(abs);
      const opened: FileInfo = { ...info, kind: "file", size: bytes.length };
      let closed = false;
      const guard = (context: Context): FileError | undefined => {
        if (context.abortSignal?.aborted) return new FileError("aborted", "aborted", abs);
        if (closed) return new FileError("invalid", "Binary reader is closed", abs);
        return undefined;
      };
      return {
        info: async (context: Context) => {
          const error = guard(context);
          return error ? fail(error) : ok(opened);
        },
        read: async (offset: number, length: number, context: Context) => {
          const error = guard(context);
          if (error) return fail(error);
          if (!isIndex(offset) || !isIndex(length)) {
            return fail(
              new FileError("invalid", "offset and length must be non-negative integers", abs),
            );
          }
          return ok(bytes.subarray(offset, Math.min(bytes.length, offset + length)));
        },
        scanLines: async (range: { startLine: number; endLine?: number }, context: Context) => {
          const error = guard(context);
          if (error) return fail(error);
          let scanner: LineScanner;
          try {
            scanner = new LineScanner(range.startLine, range.endLine);
          } catch {
            return fail(new FileError("invalid", "Invalid line range", abs));
          }
          scanner.push(bytes);
          return ok(scanner.finish());
        },
        close: async () => {
          closed = true;
        },
      } satisfies BinaryReader;
    });
  }

  fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
    return this.op(path, context, (abs) => this.stat(abs));
  }

  async exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
    const info = await this.fileInfo(path, context);
    if (info.ok) return ok(true);
    return info.error.code === "not_found" ? ok(false) : info;
  }

  listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    return this.op(path, context, async (abs) => {
      const reply = await this.channel.fs({ type: "fs.list", path: abs });
      const infos = await Promise.all(
        reply.entries.map(async (entry) => {
          try {
            return await this.stat(posix.join(abs, entry.name));
          } catch {
            // Gone since the listing, or an unsupported kind: skipped, as the interface allows.
            return undefined;
          }
        }),
      );
      return infos.filter((info): info is FileInfo => info !== undefined);
    });
  }

  /**
   * Lists the names at open; each page then stats its entries, so entries
   * removed meanwhile are skipped, as the interface asks.
   */
  openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
    return this.op(path, context, async (abs) => {
      if ((await this.stat(abs)).kind !== "directory") {
        throw new FileError("not_directory", "not a directory", abs);
      }
      const { entries: names } = await this.channel.fs({ type: "fs.list", path: abs });
      let offset = 0;
      let closed = false;
      return {
        next: async (maxEntries: number, pageContext: Context) => {
          if (pageContext.abortSignal?.aborted)
            return fail(new FileError("aborted", "aborted", abs));
          if (closed) return fail(new FileError("invalid", "Directory reader is closed", abs));
          if (!isIndex(maxEntries) || maxEntries === 0) {
            return fail(new FileError("invalid", "maxEntries must be a positive integer", abs));
          }
          const entries: FileInfo[] = [];
          while (offset < names.length && entries.length < maxEntries) {
            const name = (names[offset++] as { name: string }).name;
            try {
              entries.push(await this.stat(posix.join(abs, name)));
            } catch (error) {
              const fileError = toFileError(error, posix.join(abs, name));
              // Gone since the listing, or an unsupported kind: skipped.
              if (fileError.code !== "not_found" && fileError.code !== "invalid") throw fileError;
            }
          }
          return ok({ entries, done: offset >= names.length });
        },
        close: async () => {
          closed = true;
        },
      } satisfies DirReader;
    });
  }

  async watch(): Promise<Result<FileWatcher, FileError>> {
    return fail(new FileError("not_supported", "the sandbox environment does not watch files"));
  }

  // -------------------------------------------------------------------------
  // writes

  writeFile(
    path: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    return this.op(path, context, async (abs) => {
      const data = Buffer.from(
        typeof content === "string" ? Buffer.from(content, "utf8") : content,
      );
      if (data.length > MAX_FILE_BYTES) {
        throw new FileError("invalid", `write exceeds ${MAX_FILE_BYTES} bytes`, abs);
      }
      await this.channel.fs({
        type: "fs.write",
        path: abs,
        data: data.toString("base64"),
        createParents: true,
      });
    });
  }

  appendFile(
    path: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    return this.op(path, context, async (abs) => {
      const data = typeof content === "string" ? Buffer.from(content, "utf8") : content;
      await this.guestOp({ op: "append", path: abs, data });
    });
  }

  truncateFile(path: string, size: number, context: Context): Promise<Result<void, FileError>> {
    return this.op(path, context, async (abs) => {
      await this.guestOp({ op: "truncate", path: abs, size });
    });
  }

  flushFile(path: string, context: Context): Promise<Result<void, FileError>> {
    return this.op(path, context, async (abs) => {
      await this.guestOp({ op: "fsync", path: abs });
    });
  }

  flushDir(path: string, context: Context): Promise<Result<void, FileError>> {
    return this.op(path, context, async (abs) => {
      if ((await this.stat(abs)).kind !== "directory") {
        throw new FileError("not_directory", "not a directory", abs);
      }
      await this.guestOp({ op: "fsync", path: abs });
    });
  }

  renameFile(from: string, to: string, context: Context): Promise<Result<void, FileError>> {
    return this.op(from, context, async (abs) => {
      await this.guestOp({ op: "rename", from: abs, to: this.resolve(to) });
    });
  }

  createDir(
    path: string,
    options: { recursive?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    return this.op(path, context, async (abs) => {
      await this.guestOp({ op: "mkdir", path: abs, recursive: options?.recursive ?? true });
    });
  }

  remove(
    path: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    return this.op(path, context, async (abs) => {
      await this.guestOp({
        op: "rm",
        path: abs,
        recursive: options?.recursive ?? false,
        force: options?.force ?? false,
      });
    });
  }

  createTempDir(prefix: string | undefined, context: Context): Promise<Result<string, FileError>> {
    return this.op(this.cwd, context, async () => {
      const dir = await this.guestOp({ op: "mkdtemp", prefix: prefix ?? "sb-" });
      if (dir === undefined) throw new GuestOpError("EPROTO", "mkdtemp returned nothing");
      return dir;
    });
  }

  createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    return this.op(this.cwd, context, async () => {
      const file = await this.guestOp({
        op: "mktemp",
        prefix: options?.prefix ?? "sb-",
        suffix: options?.suffix ?? "",
      });
      if (file === undefined) throw new GuestOpError("EPROTO", "mktemp returned nothing");
      return file;
    });
  }

  // -------------------------------------------------------------------------
  // processes

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const signal = context.abortSignal;
    if (signal?.aborted) return fail(new ExecutionError("aborted", "aborted"));
    const timeout = options?.timeout;
    if (timeout !== undefined && !(Number.isFinite(timeout) && timeout > 0)) {
      return fail(
        new ExecutionError("timeout", "Invalid timeout: must be a finite number of seconds"),
      );
    }
    const argv = typeof command === "string" ? [...this.shell, command] : [...command];
    if (argv.length === 0) return fail(new ExecutionError("spawn_error", "empty command"));

    const decoders = { stdout: new StreamDecoder(), stderr: new StreamDecoder() };
    let callbackError: unknown;
    const emit = (stream: "stdout" | "stderr", text: string) => {
      if (text === "" || callbackError !== undefined || !options?.onOutput) return;
      try {
        options.onOutput(text, context, { stream });
      } catch (error) {
        callbackError = error;
        running?.cancel("SIGKILL");
      }
    };

    let running: RunningExec | undefined;
    try {
      running = await this.channel.exec(
        {
          argv,
          cwd: options?.cwd === undefined ? this.cwd : this.resolve(options.cwd),
          ...(options?.env && Object.keys(options.env).length > 0 ? { env: options.env } : {}),
          ...(timeout === undefined ? {} : { timeoutMs: Math.ceil(timeout * 1000) }),
        },
        { onOutput: (stream, data) => emit(stream, decoders[stream].decode(data)) },
      );
    } catch (error) {
      return fail(new ExecutionError("unknown", describe(error)));
    }
    const handle = running;
    this.running.add(handle);
    const onAbort = () => handle.cancel("SIGKILL");
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const exit = await handle.done;
      emit("stdout", decoders.stdout.decode());
      emit("stderr", decoders.stderr.decode());
      if (callbackError !== undefined) {
        return fail(new ExecutionError("callback_error", describe(callbackError)));
      }
      if (exit.timedOut) return fail(new ExecutionError("timeout", `timeout:${timeout}`));
      if (signal?.aborted) return fail(new ExecutionError("aborted", "aborted"));
      const exitCode =
        exit.exitCode ??
        (exit.signal
          ? 128 + ((osConstants.signals as Record<string, number>)[exit.signal] ?? 0)
          : 1);
      return ok({ exitCode });
    } catch (error) {
      if (error instanceof GuestRequestError && error.code === "not_found") {
        const code = typeof command === "string" ? "shell_unavailable" : "spawn_error";
        return fail(new ExecutionError(code, error.reply.message));
      }
      if (error instanceof GuestRequestError) {
        return fail(new ExecutionError("spawn_error", error.reply.message));
      }
      return fail(new ExecutionError("unknown", describe(error)));
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.running.delete(handle);
    }
  }

  /** Kills every command this environment still runs. */
  async cleanup(_context: Context): Promise<void> {
    for (const exec of this.running) exec.cancel("SIGKILL");
  }

  // -------------------------------------------------------------------------
  // helpers

  private resolve(path: string): string {
    return posix.resolve(this.cwd, path);
  }

  private async op<T>(
    path: string,
    context: Context,
    run: (absolutePath: string) => Promise<T>,
  ): Promise<Result<T, FileError>> {
    const abs = this.resolve(path);
    if (context.abortSignal?.aborted) return fail(new FileError("aborted", "aborted", abs));
    try {
      return ok(await run(abs));
    } catch (error) {
      return fail(toFileError(error, abs));
    }
  }

  private async readWhole(abs: string): Promise<Uint8Array> {
    const reply = await this.channel.fs({ type: "fs.read", path: abs });
    if (reply.truncated) {
      throw new FileError("invalid", `file is larger than ${MAX_FILE_BYTES} bytes`, abs);
    }
    return Buffer.from(reply.data, "base64");
  }

  private async stat(abs: string): Promise<FileInfo> {
    const { stat } = await this.channel.fs({ type: "fs.stat", path: abs });
    if (stat.type === "other") throw new FileError("invalid", "Unsupported file type", abs);
    return {
      name: posix.basename(abs),
      path: abs,
      kind: stat.type satisfies FileKind,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  }

  private guestOp(op: GuestOp): Promise<string | undefined> {
    return runGuestOp(this.channel, op, { cwd: this.cwd });
  }
}

/** Lines as `NodeExecutionEnv` reports them: split on `\n`, with termination recorded. */
function splitLines(text: string): { text: string; terminated: boolean }[] {
  if (text === "") return [];
  const parts = text.split("\n");
  const last = parts.pop() as string;
  const lines = parts.map((line) => ({ text: line, terminated: true }));
  if (last !== "") lines.push({ text: last, terminated: false });
  return lines;
}

function isIndex(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const ERRNO_CODES: Record<string, FileErrorCode> = {
  ENOENT: "not_found",
  EACCES: "permission_denied",
  EPERM: "permission_denied",
  ENOTDIR: "not_directory",
  EISDIR: "is_directory",
  EINVAL: "invalid",
  ENOTEMPTY: "invalid",
  EEXIST: "invalid",
};

function toFileError(error: unknown, path: string): FileError {
  if (error instanceof FileError) return error;
  if (error instanceof GuestOpError) {
    return new FileError(ERRNO_CODES[error.code] ?? "unknown", error.message, path, error);
  }
  if (error instanceof GuestRequestError) {
    // The guest maps errno codes onto protocol codes; recover the precise ones from its message.
    const errno = /\b(E[A-Z]+)\b/.exec(error.reply.message)?.[1];
    if (errno && ERRNO_CODES[errno]) {
      return new FileError(ERRNO_CODES[errno], error.reply.message, path, error);
    }
    const code: FileErrorCode =
      error.code === "not_found"
        ? "not_found"
        : error.code === "permission_denied"
          ? "permission_denied"
          : error.code === "invalid_request"
            ? "invalid"
            : "unknown";
    return new FileError(code, error.reply.message, path, error);
  }
  if (error instanceof GuestConnectionError)
    return new FileError("unknown", error.message, path, error);
  return new FileError(
    "unknown",
    describe(error),
    path,
    error instanceof Error ? error : undefined,
  );
}
