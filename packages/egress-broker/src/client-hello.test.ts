import { connect, createServer, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { describe, expect, it } from "vitest";
import { parseClientHello } from "./client-hello.js";

/** Captures the first bytes a real TLS client sends. */
async function clientHello(servername?: string): Promise<Buffer> {
  return new Promise((resolve) => {
    const server = createServer((socket: Socket) => {
      const chunks: Buffer[] = [];
      socket.on("data", (c: Buffer) => {
        chunks.push(c);
        const all = Buffer.concat(chunks);
        if (all.length >= 5 && all.length >= 5 + all.readUInt16BE(3)) {
          resolve(all);
          socket.destroy();
          server.close();
        }
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      const tls = tlsConnect({
        socket: connect(port, "127.0.0.1"),
        ...(servername ? { servername } : {}),
        rejectUnauthorized: false,
      });
      tls.on("error", () => {});
    });
  });
}

describe("parseClientHello", () => {
  it("reads the SNI from a real ClientHello", async () => {
    expect(parseClientHello(await clientHello("registry.example.test"))).toEqual({
      status: "ok",
      serverName: "registry.example.test",
    });
  });

  it("reports no SNI when the client sends none", async () => {
    expect(parseClientHello(await clientHello())).toEqual({ status: "ok", serverName: undefined });
  });

  it("waits for the whole first record", async () => {
    const hello = await clientHello("a.example.test");
    expect(parseClientHello(hello.subarray(0, 3))).toEqual({ status: "incomplete" });
    expect(parseClientHello(hello.subarray(0, hello.length - 1))).toEqual({ status: "incomplete" });
  });

  it("rejects anything that is not a TLS ClientHello", async () => {
    expect(parseClientHello(Buffer.from("GET / HTTP/1.1\r\n\r\n"))).toEqual({ status: "invalid" });
    expect(parseClientHello(Buffer.from("SSH-2.0-OpenSSH_9.6\r\n"))).toEqual({ status: "invalid" });
    const hello = await clientHello("a.example.test");
    const corrupted = Buffer.from(hello);
    corrupted[5] = 0x02; // ServerHello, not ClientHello
    expect(parseClientHello(corrupted)).toEqual({ status: "invalid" });
    const truncated = Buffer.from(hello.subarray(0, 60));
    truncated.writeUInt16BE(55, 3);
    expect(parseClientHello(truncated)).toEqual({ status: "invalid" });
  });
});
