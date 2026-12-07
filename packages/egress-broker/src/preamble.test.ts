import { connect, createServer, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { readPreamble } from "./preamble.js";

const TOKEN = "a".repeat(64);

describe("readPreamble", () => {
  let close: () => void = () => {};
  afterEach(() => close());

  async function serve(send: string | Buffer, timeoutMs = 1000) {
    const result = new Promise<{ ok: boolean; rest: string }>((resolve) => {
      const server = createServer(async (socket: Socket) => {
        const ok = await readPreamble(socket, TOKEN, timeoutMs);
        const rest: Buffer[] = [];
        socket.on("data", (c: Buffer) => rest.push(c));
        socket.resume();
        setTimeout(() => resolve({ ok, rest: Buffer.concat(rest).toString() }), 50);
      });
      server.listen(0, "127.0.0.1", () => {
        const client = connect((server.address() as { port: number }).port, "127.0.0.1");
        client.write(send);
        close = () => {
          client.destroy();
          server.close();
        };
      });
    });
    return result;
  }

  it("accepts the token and keeps the bytes after it", async () => {
    expect(await serve(`SB-EGRESS/1 ${TOKEN}\nCONNECT a:443 HTTP/1.1\r\n`)).toEqual({
      ok: true,
      rest: "CONNECT a:443 HTTP/1.1\r\n",
    });
  });

  it.each([
    `SB-EGRESS/1 ${"b".repeat(64)}\n`,
    `SB-EGRESS/1 ${TOKEN.slice(1)}\n`,
    `SB-EGRESS/2 ${TOKEN}\n`,
    "CONNECT a:443 HTTP/1.1\r\n\r\n",
    "x".repeat(300),
  ])("rejects %j", async (send) => {
    expect((await serve(send)).ok).toBe(false);
  });

  it("times out a silent client", async () => {
    expect((await serve("", 50)).ok).toBe(false);
  });
});
