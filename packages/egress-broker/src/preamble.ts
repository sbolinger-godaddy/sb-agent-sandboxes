/**
 * The relay preamble (`SB-EGRESS/1 <token>\n`, see `EgressGateway` in core).
 * Read byte-for-byte before any proxy traffic, with a size cap and timeout;
 * the token is compared in constant time.
 */
import { timingSafeEqual } from "node:crypto";
import type { Socket } from "node:net";

const PREFIX = "SB-EGRESS/1 ";
const MAX_LINE = 256;

/** Resolves true when the socket presented `token`; leftover bytes are unshifted back. */
export function readPreamble(socket: Socket, token: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const finish = (ok: boolean, rest?: Buffer) => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.pause();
      if (rest && rest.length > 0) socket.unshift(rest);
      resolve(ok);
    };
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl === -1) {
        if (buf.length > MAX_LINE) finish(false);
        return;
      }
      const line = buf.subarray(0, nl).toString("latin1");
      finish(
        line.startsWith(PREFIX) && tokenMatches(line.slice(PREFIX.length), token),
        buf.subarray(nl + 1),
      );
    };
    const onClose = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.on("data", onData);
    socket.once("close", onClose);
  });
}

function tokenMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
