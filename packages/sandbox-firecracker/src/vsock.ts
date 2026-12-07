/**
 * Host side of a Firecracker vsock connection. Firecracker exposes the
 * guest's vsock as a Unix socket (`uds_path`); the host connects, sends
 * `CONNECT <port>\n`, and Firecracker answers `OK <host port>\n` once the
 * guest accepted, or closes the connection if nothing listens on the port.
 *
 * Everything after the `OK` line is the guest's byte stream and is
 * untrusted (see `GuestMessageSchema`).
 */
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { FirecrackerError } from "./errors.js";

/** Longest acknowledgement Firecracker sends (`OK 4294967295\n` is 14 bytes). */
const MAX_ACK_BYTES = 32;

/** Connects to guest vsock `port` through Firecracker's Unix socket at `udsPath`. */
export function connectVsock(udsPath: string, port: number, timeoutMs = 5_000): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const socket = connect(udsPath);
    let buffered = Buffer.alloc(0);
    let settled = false;
    const fail = (message: string, cause?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(new FirecrackerError("guest_unreachable", message, cause ? { cause } : undefined));
    };
    const timer = setTimeout(
      () => fail(`vsock CONNECT ${port} not acknowledged after ${timeoutMs}ms`),
      timeoutMs,
    );
    // Read the acknowledgement in paused mode ('readable'), so that once the
    // listener is removed the stream is back in its initial state and the
    // caller's first 'data' listener starts the flow.
    const onReadable = () => {
      for (let chunk = socket.read() as Buffer | null; chunk; chunk = socket.read()) {
        buffered = Buffer.concat([buffered, chunk]);
      }
      const newline = buffered.indexOf(0x0a);
      if (newline === -1) {
        if (buffered.length > MAX_ACK_BYTES)
          fail(`vsock CONNECT ${port}: malformed acknowledgement`);
        return;
      }
      const ack = buffered.subarray(0, newline).toString("ascii");
      if (!/^OK \d+$/.test(ack)) return fail(`vsock CONNECT ${port}: unexpected acknowledgement`);
      settled = true;
      clearTimeout(timer);
      socket.off("readable", onReadable);
      socket.off("error", onError);
      socket.off("close", onClose);
      const rest = buffered.subarray(newline + 1);
      // Bytes the guest sent right after the acknowledgement belong to the caller.
      if (rest.length > 0) socket.unshift(rest);
      resolve(socket);
    };
    const onError = (error: Error) => fail(`vsock ${udsPath}: ${error.message}`, error);
    const onClose = () =>
      fail(`vsock CONNECT ${port}: closed by firecracker (guest not listening)`);
    socket.on("readable", onReadable);
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.once("connect", () => socket.write(`CONNECT ${port}\n`));
  });
}
