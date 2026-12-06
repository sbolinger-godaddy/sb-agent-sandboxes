/**
 * Host side of the guest protocol for one sandbox: request/response
 * correlation, streamed exec, and reconnection.
 *
 * Trust: everything received here comes from inside the sandbox and is
 * attacker-controlled. Every frame is validated against `GuestMessageSchema`
 * by `FramedConnection` (an invalid one destroys the connection), and replies
 * are additionally checked against the request they claim to answer. The
 * reserved `stream.*` channel is never opened by this host, so a guest that
 * sends `stream.*` is violating the protocol and the connection is closed.
 * Nothing secret is ever placed in a message sent from here: callers build
 * requests from agent tool arguments only.
 */
import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import {
  type ErrorMessage,
  type ExecExitMessage,
  FramedConnection,
  type GuestMessage,
  GuestMessageSchema,
  type HostMessage,
  PROTOCOL_VERSION,
} from "@sb-agent-sandboxes/protocol";

/** The connection to the guest was lost (or could not be established). */
export class GuestConnectionError extends Error {
  override readonly name = "GuestConnectionError";
}

/** The guest answered a request with an `error` message. */
export class GuestRequestError extends Error {
  override readonly name = "GuestRequestError";
  constructor(readonly reply: ErrorMessage) {
    super(`guest error (${reply.code}): ${reply.message}`);
  }
  get code(): ErrorMessage["code"] {
    return this.reply.code;
  }
}

type FsRequest = Extract<HostMessage, { type: "fs.read" | "fs.write" | "fs.list" | "fs.stat" }>;
type FsArgs<T extends FsRequest["type"]> = Omit<Extract<FsRequest, { type: T }>, "v" | "id">;
type FsReplyFor<T extends FsRequest["type"]> = Extract<GuestMessage, { type: `${T}.result` }>;
type ExecStart = Omit<Extract<HostMessage, { type: "exec.start" }>, "v" | "type" | "id">;

export interface ExecHandlers {
  onOutput(stream: "stdout" | "stderr", data: Buffer): void;
}

export interface RunningExec {
  /** Resolves with the exit, or rejects with `GuestRequestError` / `GuestConnectionError`. */
  readonly done: Promise<ExecExitMessage>;
  cancel(signal?: "SIGINT" | "SIGTERM" | "SIGKILL"): void;
}

export interface GuestChannelOptions {
  /** Opens a fresh byte stream to the guest agent (`Sandbox.connect`). */
  connect: () => Promise<Duplex>;
  /** Connection attempts per (re)connect before giving up. Default 3. */
  connectAttempts?: number;
  /** Delay before the second attempt; doubles each time. Default 250ms. */
  retryDelayMs?: number;
  /** How long to wait for `lifecycle.ready` after connecting. Default 15s. */
  readyTimeoutMs?: number;
  /** Per-request timeout for fs operations. Default 60s. */
  requestTimeoutMs?: number;
  /** Diagnostics for protocol violations and reconnects. Never receives message payloads. */
  onEvent?: (event: {
    kind: "connected" | "disconnected" | "protocol_error";
    detail?: string;
  }) => void;
}

interface Pending {
  /** Message types that may answer this request (besides `error`). */
  expects: ReadonlySet<GuestMessage["type"]>;
  onMessage(message: GuestMessage): void;
  onLost(error: GuestConnectionError): void;
}

interface Live {
  conn: FramedConnection<GuestMessage, HostMessage>;
  pending: Map<string, Pending>;
}

/**
 * A lazily (re)connected protocol channel. A lost connection fails every
 * request in flight (the guest kills processes started over it); the next
 * request reconnects, trying `connectAttempts` times before rejecting with
 * {@link GuestConnectionError}.
 */
export class GuestChannel {
  private live: Promise<Live> | undefined;
  private closed = false;
  private nextId = 0;
  private readonly idPrefix = randomBytes(4).toString("hex");

  constructor(private readonly options: GuestChannelOptions) {}

  /** Sends one fs request and resolves with its typed result. */
  fs(request: FsArgs<"fs.read">): Promise<FsReplyFor<"fs.read">>;
  fs(request: FsArgs<"fs.write">): Promise<FsReplyFor<"fs.write">>;
  fs(request: FsArgs<"fs.list">): Promise<FsReplyFor<"fs.list">>;
  fs(request: FsArgs<"fs.stat">): Promise<FsReplyFor<"fs.stat">>;
  async fs(request: FsArgs<FsRequest["type"]>): Promise<GuestMessage> {
    const live = await this.connection();
    const id = this.newId();
    const timeoutMs = this.options.requestTimeoutMs ?? 60_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        live.pending.delete(id);
        reject(new GuestConnectionError(`${request.type} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const settle = () => {
        clearTimeout(timer);
        live.pending.delete(id);
      };
      live.pending.set(id, {
        expects: new Set([`${request.type}.result` as GuestMessage["type"]]),
        onMessage: (message) => {
          settle();
          if (message.type === "error") reject(new GuestRequestError(message));
          else resolve(message);
        },
        onLost: (error) => {
          settle();
          reject(error);
        },
      });
      live.conn.send({ v: PROTOCOL_VERSION, ...request, id } as HostMessage);
    });
  }

  /** Starts a process. Output arrives through `handlers` before `done` settles. */
  async exec(request: ExecStart, handlers: ExecHandlers): Promise<RunningExec> {
    const live = await this.connection();
    const id = this.newId();
    let finished = false;
    const done = new Promise<ExecExitMessage>((resolve, reject) => {
      live.pending.set(id, {
        expects: new Set(["exec.output", "exec.exit"]),
        onMessage: (message) => {
          if (message.type === "exec.output") {
            handlers.onOutput(message.stream, Buffer.from(message.data, "base64"));
            return;
          }
          finished = true;
          live.pending.delete(id);
          if (message.type === "error") reject(new GuestRequestError(message));
          else resolve(message as ExecExitMessage);
        },
        onLost: (error) => {
          finished = true;
          reject(error);
        },
      });
    });
    live.conn.send({ v: PROTOCOL_VERSION, type: "exec.start", ...request, id });
    return {
      done,
      cancel: (signal = "SIGKILL") => {
        if (!finished) live.conn.send({ v: PROTOCOL_VERSION, type: "exec.cancel", id, signal });
      },
    };
  }

  /** Closes the current connection; later requests fail. Running processes are killed by the guest. */
  async close(): Promise<void> {
    this.closed = true;
    const live = await this.live?.catch(() => undefined);
    await live?.conn.close();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private newId(): string {
    return `${this.idPrefix}-${this.nextId++}`;
  }

  /**
   * An open connection. A request registered on a connection that already
   * closed would never be answered or failed, so a dead one is replaced here,
   * synchronously before the caller registers its request.
   */
  private async connection(): Promise<Live> {
    const live = await this.connecting();
    if (live.conn.isOpen) return live;
    if (this.live) this.live = undefined;
    const fresh = await this.connecting();
    if (!fresh.conn.isOpen) throw new GuestConnectionError("connection to the guest closed");
    return fresh;
  }

  private connecting(): Promise<Live> {
    if (this.closed) return Promise.reject(new GuestConnectionError("channel is closed"));
    this.live ??= this.connectWithRetries();
    // A failed attempt is forgotten so the next request tries again.
    this.live.catch(() => {
      this.live = undefined;
    });
    return this.live;
  }

  private async connectWithRetries(): Promise<Live> {
    const attempts = this.options.connectAttempts ?? 3;
    let delay = this.options.retryDelayMs ?? 250;
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await this.connectOnce();
      } catch (error) {
        lastError = error;
        if (attempt < attempts) {
          await new Promise((resolve) => setTimeout(resolve, delay));
          delay *= 2;
        }
      }
    }
    const reason = lastError instanceof Error ? lastError.message : String(lastError);
    throw new GuestConnectionError(
      `could not connect to the guest after ${attempts} attempts: ${reason}`,
    );
  }

  private async connectOnce(): Promise<Live> {
    const stream = await this.options.connect();
    const pending = new Map<string, Pending>();
    let ready = false;
    let markReady: () => void = () => {};
    let failReady: (error: Error) => void = () => {};
    const readyPromise = new Promise<void>((resolve, reject) => {
      markReady = resolve;
      failReady = reject;
    });

    const violation = (detail: string) => {
      this.options.onEvent?.({ kind: "protocol_error", detail });
      conn.destroy(new Error(`protocol violation by guest: ${detail}`));
    };

    const conn = new FramedConnection<GuestMessage, HostMessage>(stream, {
      schema: GuestMessageSchema,
      onMessage: (message) => {
        switch (message.type) {
          case "lifecycle.ready":
            if (ready) return violation("duplicate lifecycle.ready");
            ready = true;
            markReady();
            return;
          case "lifecycle.heartbeat":
            return;
          case "stream.data":
          case "stream.close":
            return violation(`unsolicited ${message.type} on the reserved stream channel`);
        }
        if (!ready) return violation(`${message.type} before lifecycle.ready`);
        if (message.type === "error" && message.id === undefined) {
          // A connection-level error: the guest is giving up on this connection.
          return violation(`connection error from guest (${message.code})`);
        }
        const request = pending.get(message.id as string);
        // A reply for an unknown (e.g. timed-out) request is dropped, not trusted.
        if (!request) return;
        if (message.type !== "error" && !request.expects.has(message.type)) {
          return violation(`unexpected ${message.type} for request ${message.id}`);
        }
        request.onMessage(message);
      },
      onClose: (error) => {
        failReady(error ?? new GuestConnectionError("connection closed before lifecycle.ready"));
        const lost = new GuestConnectionError(
          `connection to the guest was lost${error ? `: ${error.message}` : ""}`,
        );
        for (const request of pending.values()) request.onLost(lost);
        pending.clear();
        this.live = undefined;
        this.options.onEvent?.({ kind: "disconnected", detail: error?.message });
      },
    });

    const timeoutMs = this.options.readyTimeoutMs ?? 15_000;
    const timer = setTimeout(
      () => conn.destroy(new Error(`no lifecycle.ready within ${timeoutMs}ms`)),
      timeoutMs,
    );
    try {
      await readyPromise;
    } finally {
      clearTimeout(timer);
    }
    this.options.onEvent?.({ kind: "connected" });
    return { conn, pending };
  }
}
