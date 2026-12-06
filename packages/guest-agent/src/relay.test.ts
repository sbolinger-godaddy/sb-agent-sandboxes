import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair, PassThrough } from "node:stream";
import { isType, TestHost } from "@sb-agent-sandboxes/protocol/testing";
import { afterEach, describe, expect, it } from "vitest";
import { listen } from "./agent.js";
import { relay } from "./relay.js";

describe("listen + relay", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("serves the protocol over a Unix socket, reachable through the stdio relay", async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-relay-"));
    const socketPath = join(dir, "agent.sock");
    const server = await listen({ socketPath, cwd: join(dir, "work") });

    // relay() bridges a pair of byte streams to the socket, like `docker exec -i`.
    const input = new PassThrough();
    const output = new PassThrough();
    const done = relay(socketPath, input, output);
    const [hostSide, bridge] = duplexPair();
    bridge.pipe(input);
    output.pipe(bridge);

    const host = new TestHost(hostSide);
    await host.waitFor(isType("lifecycle.ready"));
    host.send({ type: "exec.start", id: "1", argv: ["echo", "hello"] });
    await host.waitFor(isType("exec.exit", "1"));
    expect(host.output("1", "stdout")).toBe("hello\n");

    input.end();
    await done;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("creates the socket with the requested mode without changing the process umask", async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-relay-"));
    const socketPath = join(dir, "agent.sock");
    const umask = process.umask();
    const server = await listen({ socketPath, cwd: join(dir, "work"), socketMode: 0o666 });
    expect((await stat(socketPath)).mode & 0o777).toBe(0o666);
    expect(process.umask()).toBe(umask);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
