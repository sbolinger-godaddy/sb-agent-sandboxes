/**
 * Reads the server name (SNI) from the first TLS record of an opaque
 * tunnel, so a tunnel opened to an allowed host cannot carry a handshake
 * for a different name served from the same address (domain fronting on a
 * shared CDN). Only that one ClientHello is parsed; everything after it is
 * relayed untouched and still end-to-end encrypted.
 *
 * Deliberately strict: anything other than a well-formed ClientHello in a
 * single record (which is what every mainstream TLS stack sends) is
 * reported as unparseable and the tunnel is refused.
 */

/** Largest TLS record plaintext (2^14) plus the 5-byte record header. */
export const MAX_FIRST_RECORD = 16_384 + 5;

export type ClientHelloResult =
  | { status: "incomplete" }
  | { status: "invalid" }
  /** `serverName` is undefined when the ClientHello carries no SNI. */
  | { status: "ok"; serverName: string | undefined };

export function parseClientHello(buf: Buffer): ClientHelloResult {
  if (buf.length < 5) return { status: "incomplete" };
  if (buf[0] !== 0x16) return { status: "invalid" }; // handshake record
  const recordLength = buf.readUInt16BE(3);
  if (recordLength + 5 > MAX_FIRST_RECORD) return { status: "invalid" };
  if (buf.length < 5 + recordLength) return { status: "incomplete" };
  const record = buf.subarray(5, 5 + recordLength);
  try {
    return { status: "ok", serverName: serverName(record) };
  } catch {
    return { status: "invalid" };
  }
}

class Reader {
  private offset = 0;
  constructor(private readonly buf: Buffer) {}
  u8(): number {
    return this.take(1)[0] as number;
  }
  u16(): number {
    return this.take(2).readUInt16BE(0);
  }
  u24(): number {
    const b = this.take(3);
    return ((b[0] as number) << 16) | b.readUInt16BE(1);
  }
  take(n: number): Buffer {
    if (this.offset + n > this.buf.length) throw new Error("truncated");
    const out = this.buf.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }
  get remaining(): number {
    return this.buf.length - this.offset;
  }
}

function serverName(record: Buffer): string | undefined {
  const r = new Reader(record);
  if (r.u8() !== 0x01) throw new Error("not a ClientHello");
  // The whole ClientHello must be in this record.
  const body = new Reader(r.take(r.u24()));
  body.take(2 + 32); // legacy_version, random
  body.take(body.u8()); // legacy_session_id
  body.take(body.u16()); // cipher_suites
  body.take(body.u8()); // legacy_compression_methods
  if (body.remaining === 0) return undefined; // no extensions
  const extensions = new Reader(body.take(body.u16()));
  let name: string | undefined;
  while (extensions.remaining > 0) {
    const type = extensions.u16();
    const data = new Reader(extensions.take(extensions.u16()));
    if (type !== 0x0000) continue;
    if (name !== undefined) throw new Error("duplicate server_name");
    const list = new Reader(data.take(data.u16()));
    while (list.remaining > 0) {
      const nameType = list.u8();
      const value = list.take(list.u16());
      if (nameType !== 0) continue;
      if (name !== undefined) throw new Error("several host names");
      name = value.toString("latin1");
      if (!/^[\x21-\x7e]+$/.test(name)) throw new Error("bad host name");
    }
  }
  return name;
}
