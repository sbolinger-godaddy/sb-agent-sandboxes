/**
 * Runs against a real Docker daemon. Opt in with SB_DOCKER_TESTS=1 (and
 * build the guest agent first: `pnpm test:docker` does both). Skips when the
 * flag is unset or no daemon is reachable.
 *
 * SB_DOCKER_TEST_IMAGE overrides the image; it must provide `node` >= 22.
 */
import { execFileSync } from "node:child_process";
import { type Sandbox, SandboxProfileSchema } from "@sb-agent-sandboxes/core";
import { isType, TestHost } from "@sb-agent-sandboxes/protocol/testing";
import { afterAll, describe, expect, it } from "vitest";
import { DockerSandboxProvider } from "./provider.js";

const IMAGE = process.env.SB_DOCKER_TEST_IMAGE ?? "node:22-bookworm-slim";
const NETWORK = "sb-sandboxes-test";

function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], {
      stdio: "ignore",
      timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}

const enabled = process.env.SB_DOCKER_TESTS === "1" && dockerAvailable();
if (process.env.SB_DOCKER_TESTS === "1" && !enabled) {
  console.warn(
    "SB_DOCKER_TESTS=1 but no Docker daemon is reachable; skipping Docker integration tests",
  );
}

describe.skipIf(!enabled)("DockerSandboxProvider (real docker)", () => {
  const sandboxes: Sandbox[] = [];

  afterAll(async () => {
    await Promise.allSettled(sandboxes.map((s) => s.destroy()));
    try {
      execFileSync("docker", ["network", "rm", NETWORK], { stdio: "ignore" });
    } catch {
      // Already gone, or still in use by a sandbox from another run.
    }
  });

  it("creates a sandbox, runs a command, reads a file, and destroys it", {
    timeout: 120_000,
  }, async () => {
    const provider = new DockerSandboxProvider({ network: NETWORK });
    const profile = SandboxProfileSchema.parse({
      name: "integration",
      image: IMAGE,
      cpu: 1,
      memoryMb: 512,
      egressPolicy: "none",
    });
    const sandbox = await provider.create(profile);
    sandboxes.push(sandbox);
    expect((await sandbox.status()).state).toBe("running");

    const host = new TestHost(await sandbox.connect());
    await host.waitFor(isType("lifecycle.ready"));

    host.send({ type: "exec.start", id: "echo", argv: ["echo", "hello"] });
    expect(await host.waitFor(isType("exec.exit", "echo"), 30_000)).toMatchObject({ exitCode: 0 });
    expect(host.output("echo", "stdout")).toBe("hello\n");

    host.send({
      type: "exec.start",
      id: "w",
      argv: ["sh", "-c", "printf 'from the sandbox' > note.txt"],
    });
    await host.waitFor(isType("exec.exit", "w"), 30_000);
    host.send({ type: "fs.read", id: "r", path: "/workspace/note.txt" });
    const read = await host.waitFor(isType("fs.read.result", "r"), 30_000);
    expect(Buffer.from(read.data, "base64").toString("utf8")).toBe("from the sandbox");

    // The container has no environment from the host and no route out.
    host.send({
      type: "exec.start",
      id: "net",
      argv: ["node", "-e", "require('dns').lookup('example.com', (e) => process.exit(e ? 7 : 0))"],
      timeoutMs: 20_000,
    });
    expect(await host.waitFor(isType("exec.exit", "net"), 30_000)).toMatchObject({ exitCode: 7 });

    host.conn.destroy();
    await sandbox.destroy();
    expect((await sandbox.status()).state).toBe("destroyed");
    expect(() => execFileSync("docker", ["inspect", sandbox.id], { stdio: "ignore" })).toThrow();
  });
});
