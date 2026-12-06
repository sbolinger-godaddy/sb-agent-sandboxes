import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createEnvConformance, createExpectAssertions } from "@earendil-works/pi-durable/testing";
import { serveConnection } from "@sb-agent-sandboxes/guest-agent";
import { encodeFrame, PROTOCOL_VERSION } from "@sb-agent-sandboxes/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SandboxExecutionEnv } from "./execution-env.js";
import { GuestChannel, GuestConnectionError } from "./guest-channel.js";

const ctx = BACKGROUND_CONTEXT;

/** A guest agent served in-process over a duplex pair: the protocol without a container. */
function inMemoryGuest(cwd: string) {
  let connections = 0;
  const hostSides: import("node:stream").Duplex[] = [];
  const connect = async () => {
    connections++;
    const [hostSide, guestSide] = duplexPair();
    serveConnection(guestSide, { cwd });
    hostSides.push(hostSide);
    return hostSide;
  };
  return { connect, connections: () => connections, hostSides };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sb-env-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("SandboxExecutionEnv", () => {
  const envFor = (connect: () => Promise<import("node:stream").Duplex>) =>
    new SandboxExecutionEnv({
      id: "test",
      cwd: dir,
      channel: new GuestChannel({ connect, retryDelayMs: 1 }),
      shell: ["sh", "-c"],
    });

  it("streams stdout and stderr separately and reports the exit code", async () => {
    const env = envFor(inMemoryGuest(dir).connect);
    const seen: Array<[string, string]> = [];
    const result = await env.exec(
      "echo out; echo err >&2; exit 4",
      { onOutput: (text, _c, info) => seen.push([info.stream, text]) },
      ctx,
    );
    expect(result).toEqual({ ok: true, value: { exitCode: 4 } });
    expect(seen).toContainEqual(["stdout", "out\n"]);
    expect(seen).toContainEqual(["stderr", "err\n"]);
  });

  it("writes, reads and stats files inside the guest", async () => {
    const env = envFor(inMemoryGuest(dir).connect);
    expect((await env.writeFile("a/b.txt", "héllo", ctx)).ok).toBe(true);
    expect(await readFile(join(dir, "a/b.txt"), "utf8")).toBe("héllo");
    expect(await env.readTextFile("a/b.txt", ctx)).toEqual({ ok: true, value: "héllo" });
    const info = await env.fileInfo("a/b.txt", ctx);
    expect(info.ok && info.value).toMatchObject({ kind: "file", size: 6, name: "b.txt" });
    const listing = await env.listDir("a", ctx);
    expect(listing.ok && listing.value.map((e) => e.name)).toEqual(["b.txt"]);
  });

  it("maps missing files to not_found", async () => {
    const env = envFor(inMemoryGuest(dir).connect);
    const result = await env.readTextFile("missing.txt", ctx);
    expect(!result.ok && result.error.code).toBe("not_found");
    expect(await env.exists("missing.txt", ctx)).toEqual({ ok: true, value: false });
  });

  it("reports a timeout", async () => {
    const env = envFor(inMemoryGuest(dir).connect);
    const result = await env.exec("sleep 5", { timeout: 0.1 }, ctx);
    expect(!result.ok && result.error.code).toBe("timeout");
  });

  it("kills the command when the context is aborted", async () => {
    const env = envFor(inMemoryGuest(dir).connect);
    const controller = new AbortController();
    const { withAbortSignal } = await import("@earendil-works/chord/context");
    const pending = env.exec("sleep 5", undefined, withAbortSignal(controller.signal, ctx));
    setTimeout(() => controller.abort(), 50);
    const result = await pending;
    expect(!result.ok && result.error.code).toBe("aborted");
  });

  it("reconnects after the connection is lost", async () => {
    const guest = inMemoryGuest(dir);
    const env = envFor(guest.connect);
    expect((await env.exec("true", undefined, ctx)).ok).toBe(true);
    guest.hostSides[0]?.destroy();
    await new Promise((r) => setTimeout(r, 10));
    expect(await env.exec("echo again", undefined, ctx)).toEqual({
      ok: true,
      value: { exitCode: 0 },
    });
    expect(guest.connections()).toBe(2);
  });

  it("gives up after bounded connection attempts", async () => {
    let attempts = 0;
    const channel = new GuestChannel({
      connect: async () => {
        attempts++;
        throw new Error("refused");
      },
      connectAttempts: 3,
      retryDelayMs: 1,
    });
    await expect(channel.fs({ type: "fs.stat", path: "/" })).rejects.toBeInstanceOf(
      GuestConnectionError,
    );
    expect(attempts).toBe(3);
  });
});

describe("GuestChannel protocol enforcement", () => {
  /** A hand-driven guest: the test writes raw frames as the guest. */
  function rawGuest() {
    const [hostSide, guestSide] = duplexPair();
    const send = (message: unknown) => guestSide.write(encodeFrame(message));
    return { hostSide, guestSide, send };
  }
  const ready = {
    v: PROTOCOL_VERSION,
    type: "lifecycle.ready",
    agent: { name: "fake", version: "0" },
    capabilities: ["lifecycle", "exec", "fs"],
  };

  it.each([
    ["a stream.data frame", { v: PROTOCOL_VERSION, type: "stream.data", id: "s", data: "" }],
    ["a stream.close frame", { v: PROTOCOL_VERSION, type: "stream.close", id: "s" }],
    ["a message failing GuestMessageSchema", { v: PROTOCOL_VERSION, type: "exec.start", id: "x" }],
  ])("closes the connection on %s", async (_name, frame) => {
    const guest = rawGuest();
    const events: string[] = [];
    const channel = new GuestChannel({
      connect: async () => guest.hostSide,
      connectAttempts: 1,
      onEvent: (e) => events.push(e.kind),
    });
    guest.send(ready);
    const request = channel.fs({ type: "fs.stat", path: "/" });
    await new Promise((r) => setTimeout(r, 10));
    guest.send(frame);
    await expect(request).rejects.toBeInstanceOf(GuestConnectionError);
    expect(guest.hostSide.destroyed).toBe(true);
    expect(events).toContain("disconnected");
  });

  it("closes the connection on a reply of the wrong type for its request", async () => {
    const guest = rawGuest();
    const channel = new GuestChannel({ connect: async () => guest.hostSide, connectAttempts: 1 });
    const chunks: Buffer[] = [];
    guest.guestSide.on("data", (c: Buffer) => chunks.push(c));
    guest.send(ready);
    const request = channel.fs({ type: "fs.stat", path: "/" });
    await new Promise((r) => setTimeout(r, 10));
    const sent = JSON.parse(Buffer.concat(chunks).subarray(4).toString("utf8")) as { id: string };
    guest.send({
      v: PROTOCOL_VERSION,
      type: "fs.read.result",
      id: sent.id,
      data: "",
      size: 0,
      truncated: false,
    });
    await expect(request).rejects.toBeInstanceOf(GuestConnectionError);
  });
});

// Pi Durable's own ExecutionEnv conformance suite, against the real guest
// agent. File watching is documented as unsupported (`not_supported`), so
// the watch cases are checked for that answer instead.
describe("SandboxExecutionEnv conformance", () => {
  const withEnv = async (use: (env: SandboxExecutionEnv) => Promise<void>) => {
    const cwd = await mkdtemp(join(tmpdir(), "sb-env-conf-"));
    const channel = new GuestChannel({ connect: inMemoryGuest(cwd).connect });
    const env = new SandboxExecutionEnv({ id: "conformance", cwd, channel, shell: ["sh", "-c"] });
    try {
      await use(env);
    } finally {
      await channel.close();
      await rm(cwd, { recursive: true, force: true });
    }
  };
  const cases = createEnvConformance({ assertions: createExpectAssertions(expect), withEnv });
  for (const testCase of cases) {
    if (testCase.name.startsWith("watch ")) continue;
    it(testCase.name, testCase.run, testCase.timeoutMs ?? 20_000);
  }

  it("reports watch as not_supported", async () => {
    await withEnv(async (env) => {
      const result = await env.watch();
      expect(!result.ok && result.error.code).toBe("not_supported");
    });
  });
});

describe("GuestChannel after a silent disconnect", () => {
  it("does not hand out a connection that already closed", async () => {
    const dir2 = await mkdtemp(join(tmpdir(), "sb-env-dead-"));
    try {
      const guest = inMemoryGuest(dir2);
      const channel = new GuestChannel({ connect: guest.connect, retryDelayMs: 1 });
      await channel.fs({ type: "fs.stat", path: dir2 });
      // Close the host side without waiting for the close event to propagate.
      guest.hostSides[0]?.destroy();
      const exec = await channel.exec({ argv: ["echo", "ok"] }, { onOutput: () => {} });
      expect((await exec.done).exitCode).toBe(0);
      expect(guest.connections()).toBe(2);
    } finally {
      await rm(dir2, { recursive: true, force: true });
    }
  });
});
