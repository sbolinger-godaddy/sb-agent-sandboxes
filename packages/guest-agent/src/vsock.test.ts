import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startVsockBridge, vsockBridgeArgs } from "./vsock.js";

describe("vsockBridgeArgs", () => {
  it("forks one bridge per vsock connection to the agent socket", () => {
    expect(vsockBridgeArgs({ port: 1024, socketPath: "/run/sb-agent/agent.sock" })).toEqual([
      "-d",
      "VSOCK-LISTEN:1024,reuseaddr,fork",
      "UNIX-CONNECT:/run/sb-agent/agent.sock",
    ]);
  });

  it("rejects ports and paths socat would misread", () => {
    expect(() => vsockBridgeArgs({ port: 0, socketPath: "/a" })).toThrow(/port/);
    expect(() => vsockBridgeArgs({ port: 1.5, socketPath: "/a" })).toThrow(/port/);
    expect(() => vsockBridgeArgs({ port: 52, socketPath: "/a,fork" })).toThrow(/socat-safe/);
    expect(() => vsockBridgeArgs({ port: 52, socketPath: "/a b" })).toThrow(/socat-safe/);
  });
});

describe("startVsockBridge", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("runs socat with the bridge arguments and reports when it exits", async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-vsock-"));
    const fake = join(dir, "socat");
    const argsFile = join(dir, "args");
    await writeFile(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > ${argsFile}\nexit 3\n`);
    await chmod(fake, 0o755);
    const exited = new Promise<number | null>((resolve) => {
      void startVsockBridge({ port: 1024, socketPath: "/tmp/a.sock", socat: fake }, (code) =>
        resolve(code),
      );
    });
    expect(await exited).toBe(3);
    expect((await readFile(argsFile, "utf8")).trim().split("\n")).toEqual(
      vsockBridgeArgs({ port: 1024, socketPath: "/tmp/a.sock" }),
    );
  });

  it("rejects when socat is missing", async () => {
    await expect(
      startVsockBridge({ port: 1024, socketPath: "/a", socat: "/nonexistent/socat" }, () => {}),
    ).rejects.toThrow(/ENOENT/);
  });
});
