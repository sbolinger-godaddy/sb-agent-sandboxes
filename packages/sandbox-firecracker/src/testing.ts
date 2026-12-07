/**
 * Test helpers (not exported from the package): a fake Firecracker API
 * server on a Unix socket, and a fake vsock endpoint.
 */
import { createServer as createHttpServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";

export interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
}

export type FakeResponder = (call: RecordedCall) => {
  status: number;
  body?: unknown;
  raw?: string;
};

/** An HTTP server on `socketPath` that records every call and answers with `respond`. */
export async function fakeFirecrackerApi(
  socketPath: string,
  respond: FakeResponder = () => ({ status: 204 }),
): Promise<{ calls: RecordedCall[]; server: Server; close(): Promise<void> }> {
  const calls: RecordedCall[] = [];
  const server = createHttpServer(async (req, res) => {
    const text = await readBody(req);
    const call = {
      method: req.method ?? "",
      path: req.url ?? "",
      body: text ? JSON.parse(text) : undefined,
    };
    calls.push(call);
    const answer = respond(call);
    const payload = answer.raw ?? (answer.body === undefined ? "" : JSON.stringify(answer.body));
    res.writeHead(answer.status, payload ? { "content-type": "application/json" } : {});
    res.end(payload);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    calls,
    server,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

/**
 * Plays Firecracker's side of a host-initiated vsock connection: reads the
 * `CONNECT <port>` line and calls `onConnect` with it and the socket.
 */
export async function fakeVsock(
  socketPath: string,
  onConnect: (line: string, socket: Socket) => void,
): Promise<NetServer> {
  const server = createNetServer((socket) => {
    let buffered = "";
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString("latin1");
      const newline = buffered.indexOf("\n");
      if (newline === -1) return;
      socket.off("data", onData);
      onConnect(buffered.slice(0, newline), socket);
    };
    socket.on("data", onData);
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return server;
}
