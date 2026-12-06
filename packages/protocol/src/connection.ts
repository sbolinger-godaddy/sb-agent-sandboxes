import type { Duplex } from "node:stream";
import type { z } from "zod";
import { encodeFrame, FrameDecoder, MAX_FRAME_BYTES } from "./codec.js";

export interface FramedConnectionOptions<In> {
  /** Schema every inbound message is validated against before `onMessage` sees it. */
  schema: z.ZodType<In>;
  onMessage: (message: In) => void;
  /**
   * Called for a well-framed payload that fails `schema`. Defaults to
   * destroying the connection, which is the right choice when the peer is
   * untrusted (host reading from guest).
   */
  onInvalidMessage?: (raw: unknown, error: z.ZodError) => void;
  /** Called once when the underlying stream closes, with the error if any. */
  onClose?: (error?: Error) => void;
  maxFrameBytes?: number;
}

/**
 * A typed, validated message channel over a duplex byte stream.
 *
 * Framing errors (oversized or non-JSON frames) always destroy the
 * connection: once framing is lost there is no way to resynchronize.
 */
export class FramedConnection<In, Out> {
  /** Resolves when the underlying stream has closed, for any reason. */
  readonly closed: Promise<void>;
  private readonly decoder: FrameDecoder;
  private readonly maxFrameBytes: number;
  private isClosed = false;

  constructor(
    private readonly stream: Duplex,
    private readonly options: FramedConnectionOptions<In>,
  ) {
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
    this.decoder = new FrameDecoder(this.maxFrameBytes);

    let closeError: Error | undefined;
    this.closed = new Promise((resolve) => {
      stream.once("close", () => {
        this.isClosed = true;
        options.onClose?.(closeError);
        resolve();
      });
    });
    stream.on("error", (error) => {
      closeError ??= error;
    });
    stream.on("data", (chunk: Buffer) => this.receive(chunk));
    // A half-closed peer is treated as fully closed.
    stream.on("end", () => stream.destroy());
  }

  get isOpen(): boolean {
    return !this.isClosed && !this.stream.destroyed;
  }

  /**
   * Sends one message. Returns `false` when the stream's buffer is full; the
   * caller should wait for {@link whenDrained} before sending more bulk data.
   * Messages sent after close are dropped and also return `false`.
   */
  send(message: Out): boolean {
    if (!this.isOpen) return false;
    return this.stream.write(encodeFrame(message, this.maxFrameBytes));
  }

  /** Resolves once buffered output has been flushed (or the stream closed). */
  whenDrained(): Promise<void> {
    if (!this.isOpen || !this.stream.writableNeedDrain) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        this.stream.off("drain", done);
        this.stream.off("close", done);
        resolve();
      };
      this.stream.once("drain", done);
      this.stream.once("close", done);
    });
  }

  /** Flushes pending writes, then closes the stream. */
  close(): Promise<void> {
    if (this.isOpen) this.stream.end(() => this.stream.destroy());
    return this.closed;
  }

  /** Closes the stream immediately, discarding pending writes. */
  destroy(error?: Error): void {
    this.stream.destroy(error);
  }

  private receive(chunk: Buffer): void {
    let messages: unknown[];
    try {
      messages = this.decoder.push(chunk);
    } catch (error) {
      this.destroy(error as Error);
      return;
    }
    for (const raw of messages) {
      if (!this.isOpen) return;
      const parsed = this.options.schema.safeParse(raw);
      if (parsed.success) {
        this.options.onMessage(parsed.data);
      } else if (this.options.onInvalidMessage) {
        this.options.onInvalidMessage(raw, parsed.error);
      } else {
        this.destroy(new Error(`invalid message from peer: ${parsed.error.message}`));
      }
    }
  }
}
