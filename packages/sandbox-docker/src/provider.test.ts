import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxProfileSchema, UnsupportedError } from "@sb-agent-sandboxes/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DockerCli, DockerCliError } from "./docker-cli.js";
import { DockerSandboxProvider } from "./provider.js";

const profile = SandboxProfileSchema.parse({ name: "base", image: "img", egressPolicy: "default" });

/** Fake CLI: records calls; the container is "running" and its socket exists. */
function fakeDocker(overrides: Partial<Record<string, (args: readonly string[]) => string>> = {}) {
  const calls: string[][] = [];
  const docker: DockerCli = {
    binary: "docker",
    run: async (args) => {
      calls.push([...args]);
      const key = args[0] === "network" ? `network ${args[1]}` : (args[0] as string);
      const override = overrides[key];
      if (override) return override(args);
      if (key === "inspect") return JSON.stringify({ Status: "running", ExitCode: 0, Error: "" });
      return "";
    },
  };
  return { docker, calls };
}

describe("DockerSandboxProvider (fake docker)", () => {
  let dir: string;
  let agentBundlePath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-docker-unit-"));
    agentBundlePath = join(dir, "agent.mjs");
    await writeFile(agentBundlePath, "");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const provider = (docker: DockerCli) =>
    new DockerSandboxProvider({
      docker,
      agentBundlePath,
      stateDir: join(dir, "state"),
      connectMode: "exec",
    });

  it("reports pause/resume as unsupported and throws UnsupportedError", async () => {
    const { docker } = fakeDocker();
    const p = provider(docker);
    expect(p.capabilities.pauseResume).toBe(false);
    const sandbox = await p.create(profile);
    await expect(sandbox.pause()).rejects.toBeInstanceOf(UnsupportedError);
    await expect(sandbox.resume()).rejects.toBeInstanceOf(UnsupportedError);
  });

  it("creates an internal, isolated bridge network when missing", async () => {
    const { docker, calls } = fakeDocker({
      "network inspect": (args) => {
        throw new DockerCliError(args, "Error: No such network: sb-sandboxes", 1);
      },
    });
    await provider(docker).create(profile);
    const create = calls.find((c) => c[0] === "network" && c[1] === "create");
    expect(create).toEqual(expect.arrayContaining(["--driver", "bridge", "--internal"]));
    expect(create).toContain("com.docker.network.bridge.enable_icc=false");
  });

  it("removes the container if it never becomes ready", async () => {
    const { docker, calls } = fakeDocker({
      inspect: () => JSON.stringify({ Status: "exited", ExitCode: 1, Error: "" }),
      logs: () => "boom",
    });
    await expect(provider(docker).create(profile)).rejects.toThrow(/exited during startup.*boom/s);
    expect(calls.some((c) => c[0] === "rm")).toBe(true);
  });

  it("treats destroying a missing container as success", async () => {
    const { docker } = fakeDocker({
      rm: (args) => {
        throw new DockerCliError(args, "Error: No such container: sb-x", 1);
      },
    });
    const sandbox = await provider(docker).create(profile);
    await sandbox.destroy();
    await sandbox.destroy();
    expect((await sandbox.status()).state).toBe("destroyed");
  });

  it("fails clearly when the guest agent bundle is missing", async () => {
    const { docker } = fakeDocker();
    const p = new DockerSandboxProvider({ docker, agentBundlePath: join(dir, "nope.mjs") });
    await expect(p.create(profile)).rejects.toThrow(/guest agent bundle not found/);
  });
});

describe("DockerSandboxProvider.attach (fake docker)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-docker-attach-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const provider = (docker: DockerCli) =>
    new DockerSandboxProvider({ docker, stateDir: join(dir, "state"), connectMode: "exec" });
  const id = "sb-0123456789ab";

  it("returns a handle for a container carrying its sandbox-id label", async () => {
    const { docker } = fakeDocker({
      inspect: (args) =>
        args.includes("{{json .Config.Labels}}")
          ? JSON.stringify({ "io.github.sb-agent-sandboxes.sandbox-id": id })
          : JSON.stringify({ Status: "running", ExitCode: 0, Error: "" }),
    });
    const sandbox = await provider(docker).attach(id, profile);
    expect(sandbox?.id).toBe(id);
    expect((await sandbox?.status())?.state).toBe("running");
  });

  it("returns undefined for a missing container", async () => {
    const { docker } = fakeDocker({
      inspect: (args) => {
        throw new DockerCliError(args, `Error: No such container: ${id}`, 1);
      },
    });
    expect(await provider(docker).attach(id, profile)).toBeUndefined();
  });

  it("refuses containers it did not create", async () => {
    const { docker, calls } = fakeDocker({ inspect: () => JSON.stringify({ other: "label" }) });
    expect(await provider(docker).attach(id, profile)).toBeUndefined();
    expect(await provider(docker).attach("postgres", profile)).toBeUndefined();
    // The malformed id never reaches docker.
    expect(calls.filter((c) => c.includes("postgres"))).toEqual([]);
  });
});
