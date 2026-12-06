import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { encodeFrame, PROTOCOL_VERSION } from "@sb-agent-sandboxes/protocol";
import { isType, TestHost } from "@sb-agent-sandboxes/protocol/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serveConnection } from "./agent.js";

const b64 = (s: string) => Buffer.from(s).toString("base64");
const unb64 = (s: string) => Buffer.from(s, "base64").toString("utf8");

let cwd: string;
let host: TestHost;
let shutdownReason: string | undefined;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "sb-guest-"));
  const [hostSide, guestSide] = duplexPair();
  shutdownReason = undefined;
  serveConnection(guestSide, { cwd, onShutdown: (r) => (shutdownReason = r ?? "") });
  host = new TestHost(hostSide);
});

afterEach(async () => {
  host.conn.destroy();
  await rm(cwd, { recursive: true, force: true });
});

describe("lifecycle", () => {
  it("announces itself with lifecycle.ready", async () => {
    const ready = await host.waitFor(isType("lifecycle.ready"));
    expect(ready.v).toBe(PROTOCOL_VERSION);
    expect(ready.capabilities).toEqual(["lifecycle", "exec", "fs"]);
  });

  it("echoes heartbeats", async () => {
    host.send({ type: "lifecycle.heartbeat", seq: 42 });
    expect(await host.waitFor(isType("lifecycle.heartbeat"))).toMatchObject({ seq: 42 });
  });

  it("handles shutdown by closing the connection", async () => {
    host.send({ type: "lifecycle.shutdown", reason: "test" });
    await host.conn.closed;
    expect(shutdownReason).toBe("test");
  });
});

describe("exec", () => {
  it("runs a command and streams its output", async () => {
    host.send({
      type: "exec.start",
      id: "e1",
      argv: ["sh", "-c", "echo hello; echo oops >&2; exit 3"],
    });
    const exit = await host.waitFor(isType("exec.exit", "e1"));
    expect(exit).toMatchObject({ exitCode: 3, signal: null, timedOut: false });
    expect(host.output("e1", "stdout")).toBe("hello\n");
    expect(host.output("e1", "stderr")).toBe("oops\n");
  });

  it("sends exec.exit after all output", async () => {
    host.send({ type: "exec.start", id: "e2", argv: ["sh", "-c", "seq 1 2000"] });
    await host.waitFor(isType("exec.exit", "e2"));
    const forId = host.received.filter((m) => "id" in m && m.id === "e2");
    expect(forId.at(-1)?.type).toBe("exec.exit");
    expect(host.output("e2", "stdout").trim().split("\n")).toHaveLength(2000);
  });

  it("passes stdin, cwd and env", async () => {
    host.send({
      type: "exec.start",
      id: "e3",
      argv: ["sh", "-c", 'cat; echo " $FOO"; pwd'],
      stdin: b64("from-stdin"),
      env: { FOO: "bar" },
    });
    await host.waitFor(isType("exec.exit", "e3"));
    const [line, dir] = host.output("e3", "stdout").trim().split("\n");
    expect(line).toBe("from-stdin bar");
    expect(dir?.endsWith(cwd.split("/").at(-1) as string)).toBe(true);
  });

  it("reports a missing binary as not_found", async () => {
    host.send({ type: "exec.start", id: "e4", argv: ["definitely-not-a-real-binary-xyz"] });
    expect(await host.waitFor(isType("error", "e4"))).toMatchObject({ code: "not_found" });
  });

  it("kills a process on timeout", async () => {
    host.send({ type: "exec.start", id: "e5", argv: ["sleep", "30"], timeoutMs: 100 });
    expect(await host.waitFor(isType("exec.exit", "e5"))).toMatchObject({
      timedOut: true,
      signal: "SIGKILL",
    });
  });

  it("cancels a running process", async () => {
    host.send({ type: "exec.start", id: "e6", argv: ["sleep", "30"] });
    await new Promise((r) => setTimeout(r, 50));
    host.send({ type: "exec.cancel", id: "e6", signal: "SIGTERM" });
    expect(await host.waitFor(isType("exec.exit", "e6"))).toMatchObject({
      signal: "SIGTERM",
      timedOut: false,
    });
  });

  it("rejects a duplicate request id while running", async () => {
    host.send({ type: "exec.start", id: "e7", argv: ["sleep", "30"] });
    host.send({ type: "exec.start", id: "e7", argv: ["true"] });
    expect(await host.waitFor(isType("error", "e7"))).toMatchObject({ code: "invalid_request" });
    host.send({ type: "exec.cancel", id: "e7", signal: "SIGKILL" });
    await host.waitFor(isType("exec.exit", "e7"));
  });

  it("reports cancelling an unknown id", async () => {
    host.send({ type: "exec.cancel", id: "nope" });
    expect(await host.waitFor(isType("error", "nope"))).toMatchObject({ code: "not_found" });
  });
});

describe("fs", () => {
  it("writes then reads a file", async () => {
    host.send({
      type: "fs.write",
      id: "w",
      path: "sub/dir/a.txt",
      data: b64("contents"),
      createParents: true,
    });
    expect(await host.waitFor(isType("fs.write.result", "w"))).toMatchObject({ bytesWritten: 8 });
    expect(await readFile(join(cwd, "sub/dir/a.txt"), "utf8")).toBe("contents");

    host.send({ type: "fs.read", id: "r", path: "sub/dir/a.txt" });
    const read = await host.waitFor(isType("fs.read.result", "r"));
    expect(unb64(read.data)).toBe("contents");
    expect(read).toMatchObject({ size: 8, truncated: false });
  });

  it("truncates reads at maxBytes", async () => {
    await writeFile(join(cwd, "big.txt"), "0123456789");
    host.send({ type: "fs.read", id: "r", path: "big.txt", maxBytes: 4 });
    const read = await host.waitFor(isType("fs.read.result", "r"));
    expect(unb64(read.data)).toBe("0123");
    expect(read).toMatchObject({ size: 10, truncated: true });
  });

  it("lists a directory with entry types", async () => {
    await writeFile(join(cwd, "b.txt"), "");
    await symlink("b.txt", join(cwd, "link"));
    host.send({ type: "fs.write", id: "w", path: "a/x", data: "", createParents: true });
    await host.waitFor(isType("fs.write.result", "w"));
    host.send({ type: "fs.list", id: "l", path: "." });
    expect((await host.waitFor(isType("fs.list.result", "l"))).entries).toEqual([
      { name: "a", type: "directory" },
      { name: "b.txt", type: "file" },
      { name: "link", type: "symlink" },
    ]);
  });

  it("stats a file", async () => {
    await writeFile(join(cwd, "s.txt"), "abc");
    host.send({ type: "fs.stat", id: "s", path: "s.txt" });
    expect((await host.waitFor(isType("fs.stat.result", "s"))).stat).toMatchObject({
      type: "file",
      size: 3,
    });
  });

  it("maps missing paths to not_found", async () => {
    host.send({ type: "fs.read", id: "m", path: "missing.txt" });
    expect(await host.waitFor(isType("error", "m"))).toMatchObject({ code: "not_found" });
  });
});

describe("protocol handling", () => {
  it("answers the reserved stream channel with unimplemented", async () => {
    host.send({ type: "stream.open", id: "s", target: { kind: "tcp", port: 3000 } });
    expect(await host.waitFor(isType("error", "s"))).toMatchObject({ code: "unimplemented" });
  });

  it("reports invalid messages without dropping the connection", async () => {
    const [hostSide, guestSide] = duplexPair();
    serveConnection(guestSide, { cwd });
    const raw = new TestHost(hostSide);
    hostSide.write(encodeFrame({ v: PROTOCOL_VERSION, type: "exec.start", id: "x", argv: [] }));
    expect(await raw.waitFor(isType("error"))).toMatchObject({ code: "invalid_request" });
    raw.send({ type: "lifecycle.heartbeat", seq: 1 });
    expect(await raw.waitFor(isType("lifecycle.heartbeat"))).toMatchObject({ seq: 1 });
    raw.conn.destroy();
  });

  it("kills running processes when the connection closes", async () => {
    const marker = join(cwd, "survived");
    host.send({ type: "exec.start", id: "k", argv: ["sh", "-c", `sleep 1 && touch ${marker}`] });
    await new Promise((r) => setTimeout(r, 100));
    // close() ends the stream like a peer hanging up. (duplexPair does not
    // propagate destroy() to the other side, so destroy() would not be seen.)
    await host.conn.close();
    await new Promise((r) => setTimeout(r, 1500));
    await expect(readFile(marker)).rejects.toThrow();
  });
});
