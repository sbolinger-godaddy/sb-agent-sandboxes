/**
 * Defence in depth for credential injection: an upstream that echoes the
 * request (a debug endpoint, an error page quoting the `Authorization`
 * header) would otherwise hand the injected secret straight to the sandbox.
 *
 * For a response to an injected request, the broker replaces every
 * occurrence of the secret, the rendered header value, and the secret's
 * base64 form with `*` of the same length, in headers and in the streamed
 * body. Same-length replacement keeps `Content-Length` valid. The broker
 * asks for `Accept-Encoding: identity` on injected requests so the body is
 * not compressed past recognition.
 */
import { Transform, type TransformCallback } from "node:stream";

const STAR = 0x2a;

/**
 * Byte patterns that must never reach the sandbox, longest first so a
 * rendered header is redacted whole rather than just its secret part. Zero
 * them with {@link zeroNeedles}.
 */
export function secretNeedles(secret: Uint8Array, rendered: string): Buffer[] {
  return [
    Buffer.from(secret),
    Buffer.from(rendered, "utf8"),
    Buffer.from(Buffer.from(secret).toString("base64"), "ascii"),
  ]
    .filter((n) => n.length > 0)
    .sort((a, b) => b.length - a.length);
}

export function zeroNeedles(needles: Buffer[]): void {
  for (const needle of needles) needle.fill(0);
}

/** Overwrites every occurrence of each needle in `buf`, in place. Returns true if any matched. */
export function redactInPlace(buf: Buffer, needles: readonly Buffer[]): boolean {
  let found = false;
  for (const needle of needles) {
    for (let i = buf.indexOf(needle); i !== -1; i = buf.indexOf(needle, i + needle.length)) {
      buf.fill(STAR, i, i + needle.length);
      found = true;
    }
  }
  return found;
}

/** Redacts needles from header values (flat raw list). */
export function redactHeaders(raw: string[], needles: readonly Buffer[]): boolean {
  let found = false;
  for (let i = 1; i < raw.length; i += 2) {
    const value = Buffer.from(raw[i] ?? "", "latin1");
    if (redactInPlace(value, needles)) {
      raw[i] = value.toString("latin1");
      found = true;
    }
  }
  return found;
}

/**
 * Streaming redaction. Holds back `longest - 1` bytes between chunks so a
 * needle split across chunk boundaries is still caught.
 */
export class SecretScrubber extends Transform {
  private carry = Buffer.alloc(0);
  private readonly keep: number;
  found = false;

  constructor(private readonly needles: readonly Buffer[]) {
    super();
    this.keep = Math.max(0, ...needles.map((n) => n.length)) - 1;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    const buf = Buffer.concat([this.carry, chunk]);
    if (redactInPlace(buf, this.needles)) this.found = true;
    const cut = Math.max(0, buf.length - this.keep);
    this.carry = Buffer.from(buf.subarray(cut));
    if (cut > 0) this.push(buf.subarray(0, cut));
    done();
  }

  override _flush(done: TransformCallback): void {
    if (this.carry.length > 0) this.push(this.carry);
    done();
  }
}
