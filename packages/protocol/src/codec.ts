/**
 * Length-prefixed JSON framing over any byte stream.
 *
 * Wire format: each frame is a 4-byte unsigned big-endian payload length
 * followed by that many bytes of UTF-8 JSON. Frames carry no other metadata;
 * message validation is a separate step (see `messages.ts`).
 *
 * Both peers must treat the other side as able to send arbitrary bytes. The
 * decoder therefore enforces a maximum frame size *before* buffering a
 * payload, so a hostile peer cannot make the reader allocate unbounded memory.
 */

/** Default upper bound for one frame's payload. Fits an 8 MiB file as base64. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

const HEADER_BYTES = 4;

/** The byte stream violated the framing rules. The connection should be closed. */
export class FrameError extends Error {
  override readonly name = "FrameError";
}

/** Serializes one message into a frame. */
export function encodeFrame(message: unknown, maxFrameBytes = MAX_FRAME_BYTES): Buffer {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  if (payload.length > maxFrameBytes) {
    throw new FrameError(`frame of ${payload.length} bytes exceeds limit of ${maxFrameBytes}`);
  }
  const frame = Buffer.allocUnsafe(HEADER_BYTES + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  payload.copy(frame, HEADER_BYTES);
  return frame;
}

/**
 * Incremental frame decoder. Feed it arbitrary chunks (partial frames,
 * several frames at once, or both) and it returns every complete message.
 * After it throws a {@link FrameError} its state is undefined; discard it.
 */
export class FrameDecoder {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private expected: number | undefined;

  constructor(private readonly maxFrameBytes = MAX_FRAME_BYTES) {}

  /** Bytes received but not yet returned as a message. */
  get pendingBytes(): number {
    return this.buffered + (this.expected === undefined ? 0 : HEADER_BYTES);
  }

  push(chunk: Uint8Array): unknown[] {
    if (chunk.length > 0) {
      // Copy: callers may reuse or mutate their buffer after push() returns.
      this.chunks.push(Buffer.from(chunk));
      this.buffered += chunk.length;
    }
    const messages: unknown[] = [];
    for (;;) {
      if (this.expected === undefined) {
        if (this.buffered < HEADER_BYTES) break;
        const length = this.take(HEADER_BYTES).readUInt32BE(0);
        if (length > this.maxFrameBytes) {
          throw new FrameError(`frame of ${length} bytes exceeds limit of ${this.maxFrameBytes}`);
        }
        this.expected = length;
      }
      if (this.buffered < this.expected) break;
      const payload = this.take(this.expected);
      this.expected = undefined;
      try {
        messages.push(JSON.parse(payload.toString("utf8")));
      } catch {
        throw new FrameError("frame payload is not valid JSON");
      }
    }
    return messages;
  }

  /** Removes and returns exactly `n` buffered bytes (caller ensures n <= buffered). */
  private take(n: number): Buffer {
    const first = this.chunks[0];
    if (first && first.length >= n) {
      this.buffered -= n;
      if (first.length === n) this.chunks.shift();
      else this.chunks[0] = first.subarray(n);
      return first.subarray(0, n);
    }
    const out = Buffer.allocUnsafe(n);
    let offset = 0;
    while (offset < n) {
      const chunk = this.chunks[0] as Buffer;
      const used = Math.min(chunk.length, n - offset);
      chunk.copy(out, offset, 0, used);
      offset += used;
      if (used === chunk.length) this.chunks.shift();
      else this.chunks[0] = chunk.subarray(used);
    }
    this.buffered -= n;
    return out;
  }
}
