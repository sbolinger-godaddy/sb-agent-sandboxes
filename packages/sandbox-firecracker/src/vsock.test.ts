import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakeVsock } from "./testing.js";
import { connectVsock } from "./vsock.js";

describe("connectVsock", () => {
  let dir: string;
  let path: string;
  let server: Server | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-fc-vsock-"));
    path = join(dir, "v.sock");
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  it("sends CONNECT <port>, consumes the OK line, and hands over the rest of the stream", async () => {
    let line = "";
    server = await fakeVsock(path, (connectLine, socket) => {
      line = connectLine;
      // Acknowledgement and the guest's first bytes in one write.
      socket.write("OK 1073741824\nready");
      socket.on("data", (d) => socket.write(d));
    });
    const stream = await connectVsock(path, 1024);
    expect(line).toBe("CONNECT 1024");
    const received: Buffer[] = [];
    stream.on("data", (d: Buffer) => received.push(d));
    stream.write("ping");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(Buffer.concat(received).toString()).toBe("readyping");
    stream.destroy();
  });

  it("fails as guest_unreachable when Firecracker closes (nothing listening)", async () => {
    server = await fakeVsock(path, (_line, socket) => socket.destroy());
    await expect(connectVsock(path, 1024)).rejects.toMatchObject({ code: "guest_unreachable" });
  });

  it("fails on a malformed acknowledgement", async () => {
    server = await fakeVsock(path, (_line, socket) => socket.write("NOPE\n"));
    await expect(connectVsock(path, 1024)).rejects.toMatchObject({ code: "guest_unreachable" });
    server.close();
    server = await fakeVsock(join(dir, "w.sock"), (_line, socket) => socket.write("x".repeat(64)));
    await expect(connectVsock(join(dir, "w.sock"), 1)).rejects.toMatchObject({
      message: expect.stringMatching(/malformed/),
    });
  });

  it("fails when the socket does not exist", async () => {
    await expect(connectVsock(join(dir, "missing"), 1024)).rejects.toMatchObject({
      code: "guest_unreachable",
    });
  });

  it("times out when no acknowledgement comes", async () => {
    server = await fakeVsock(path, () => {});
    await expect(connectVsock(path, 1024, 100)).rejects.toMatchObject({
      message: expect.stringMatching(/not acknowledged/),
    });
  });
});
