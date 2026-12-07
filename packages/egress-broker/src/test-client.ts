/**
 * Sandbox-side test client: speaks to a broker listener exactly like a guest
 * would (raw bytes, after the relay preamble) and keeps every byte the
 * "sandbox" received, so tests can assert on all of it.
 */
import { connect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { egressPreamble } from "@sb-agent-sandboxes/core";

export interface Listener {
  host: string;
  port: number;
  token?: string;
}

export interface RawResponse {
  status: number;
  head: string;
  body: string;
  /** Every byte the sandbox received, CONNECT reply included. */
  raw: Buffer;
}

function open(listener: Listener, preamble = true): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(listener.port, listener.host, () => {
      if (preamble && listener.token) socket.write(egressPreamble(listener.token));
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

function readAll(socket: Socket, sink: Buffer[]): Promise<void> {
  return new Promise((resolve) => {
    socket.on("data", (c: Buffer) => sink.push(c));
    socket.on("error", () => resolve());
    socket.on("close", () => resolve());
  });
}

function parse(raw: Buffer, offset = 0): RawResponse {
  const text = raw.subarray(offset).toString("latin1");
  const end = text.indexOf("\r\n\r\n");
  const head = end === -1 ? text : text.slice(0, end);
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? 0);
  return { status, head, body: end === -1 ? "" : text.slice(end + 4), raw };
}

/** Sends raw bytes (e.g. a plain HTTP proxy request) and returns the reply once the broker closes. */
export async function rawExchange(
  listener: Listener,
  request: string,
  options: { preamble?: boolean } = {},
): Promise<RawResponse> {
  const socket = await open(listener, options.preamble ?? true);
  const chunks: Buffer[] = [];
  const done = readAll(socket, chunks);
  socket.write(request);
  await done;
  return parse(Buffer.concat(chunks));
}

/**
 * `CONNECT host:port`, then (if accepted) TLS with `servername`, trusting
 * only `ca`, then one HTTP/1.1 request with `Connection: close`. An empty
 * `request` stops after the CONNECT reply.
 */
export async function httpsViaConnect(
  listener: Listener,
  input: {
    authority: string;
    servername: string;
    ca: string;
    request: string;
  },
): Promise<{ connect: RawResponse; response?: RawResponse; tlsError?: string; raw: Buffer }> {
  const socket = await open(listener);
  socket.write(`CONNECT ${input.authority} HTTP/1.1\r\nHost: ${input.authority}\r\n\r\n`);
  const head = await new Promise<Buffer>((resolve) => {
    let buf = Buffer.alloc(0);
    const onData = (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      if (buf.includes("\r\n\r\n")) {
        socket.off("data", onData);
        socket.pause();
        resolve(buf);
      }
    };
    socket.on("data", onData);
    socket.once("close", () => resolve(buf));
  });
  const connectReply = parse(head);
  if (connectReply.status !== 200) {
    const rest: Buffer[] = [head];
    if (!socket.destroyed) {
      socket.resume();
      await readAll(socket, rest);
    }
    const all = Buffer.concat(rest);
    return { connect: parse(all), raw: all };
  }
  if (input.request === "") {
    socket.destroy();
    return { connect: connectReply, raw: head };
  }
  // An empty servername sends no SNI, as clients do for IP literals.
  const tls = tlsConnect({
    socket,
    ...(input.servername ? { servername: input.servername } : {}),
    ca: input.ca,
  });
  const chunks: Buffer[] = [];
  let tlsError: string | undefined;
  const done = new Promise<void>((resolve) => {
    tls.on("data", (c: Buffer) => chunks.push(c));
    tls.on("error", (e: NodeJS.ErrnoException) => {
      tlsError = e.code ?? e.message;
      resolve();
    });
    tls.on("close", () => resolve());
  });
  tls.once("secureConnect", () => tls.write(input.request));
  await done;
  const body = Buffer.concat(chunks);
  return {
    connect: connectReply,
    ...(chunks.length > 0 ? { response: parse(body) } : {}),
    ...(tlsError ? { tlsError } : {}),
    raw: Buffer.concat([head, body]),
  };
}
