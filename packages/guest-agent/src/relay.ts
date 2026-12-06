import { connect } from "node:net";
import type { Readable, Writable } from "node:stream";

/**
 * Pipes stdin/stdout to the agent's Unix socket. Used when the host cannot
 * reach the socket directly (Docker Desktop's file sharing does not carry
 * Unix socket connections between macOS/Windows and the Linux VM), so it
 * runs `docker exec -i <container> ... relay <socket>` instead. Resolves when
 * either side closes.
 */
export function relay(
  socketPath: string,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    socket.once("error", reject);
    socket.once("connect", () => {
      input.pipe(socket);
      socket.pipe(output);
    });
    socket.once("close", () => resolve());
    input.once("end", () => socket.end());
  });
}
