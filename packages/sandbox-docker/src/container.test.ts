import { SandboxProfileSchema } from "@sb-agent-sandboxes/core";
import { describe, expect, it } from "vitest";
import { buildRunArgs, stateFromDocker } from "./container.js";

const profile = SandboxProfileSchema.parse({
  name: "base",
  image: "node:22-bookworm-slim",
  cpu: 1.5,
  memoryMb: 2048,
  egressPolicy: "default",
});

const args = buildRunArgs({
  containerName: "sb-abc",
  sandboxId: "sb-abc",
  profile,
  network: "sb-sandboxes",
  hostSocketDir: "/state/sb-abc",
  agentBundlePath: "/pkg/dist/guest-agent.mjs",
  pidsLimit: 512,
});

const flagValue = (flag: string) => args[args.indexOf(flag) + 1];

describe("buildRunArgs", () => {
  it("publishes no ports and grants no extra privileges", () => {
    for (const flag of [
      "-p",
      "--publish",
      "-P",
      "--publish-all",
      "--privileged",
      "-e",
      "--env",
      "--env-file",
    ]) {
      expect(args).not.toContain(flag);
    }
    expect(args).not.toContain("--cap-add");
    expect(flagValue("--security-opt")).toBe("no-new-privileges:true");
  });

  it("joins the dedicated network", () => {
    expect(flagValue("--network")).toBe("sb-sandboxes");
  });

  it("applies profile resource limits", () => {
    expect(flagValue("--cpus")).toBe("1.5");
    expect(flagValue("--memory")).toBe("2048m");
    expect(flagValue("--pids-limit")).toBe("512");
  });

  it("mounts only the socket directory and the read-only agent", () => {
    const volumes = args.flatMap((a, i) => (a === "--volume" ? [args[i + 1]] : []));
    expect(volumes).toEqual([
      "/state/sb-abc:/run/sb-agent",
      "/pkg/dist/guest-agent.mjs:/opt/sb-agent/guest-agent.mjs:ro",
    ]);
  });

  it("runs the guest agent from the profile image", () => {
    const image = args.indexOf("node:22-bookworm-slim");
    expect(args.slice(image + 1, image + 3)).toEqual(["/opt/sb-agent/guest-agent.mjs", "serve"]);
  });
});

describe("stateFromDocker", () => {
  it.each([
    ["created", "starting"],
    ["running", "running"],
    ["paused", "paused"],
    ["exited", "stopped"],
    ["dead", "stopped"],
    ["removing", "destroyed"],
  ] as const)("maps %s to %s", (docker, state) => {
    expect(stateFromDocker(docker)).toBe(state);
  });
});
