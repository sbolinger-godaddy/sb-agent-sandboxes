import { FirecrackerSandboxProvider } from "@sb-agent-sandboxes/sandbox-firecracker";
import { describe, expect, it } from "vitest";
import { parseConfig } from "./config.js";
import { sandboxProvider } from "./serve.js";

describe("sandboxProvider", () => {
  it("builds the Firecracker provider, with pause/resume, from config", () => {
    const config = parseConfig(
      {
        stateDir: "/var/lib/sb",
        sandbox: {
          type: "firecracker",
          kernelPath: "/srv/sb/vmlinux",
          images: { base: "/srv/sb/base/rootfs.ext4" },
          uid: 64000,
          gid: 64000,
        },
        profiles: [{ name: "base", image: "base", egressPolicy: "none" }],
        egressPolicies: [{ name: "none", rules: [] }],
        providers: [
          { id: "fake", type: "fake", scripts: [{ turns: [[{ type: "text", text: "hi" }]] }] },
        ],
        defaultModel: { provider: "fake", model: "fake-model" },
      },
      "/etc/sb",
    );
    const provider = sandboxProvider(config, undefined);
    expect(provider).toBeInstanceOf(FirecrackerSandboxProvider);
    expect(provider.name).toBe("firecracker");
    expect(provider.capabilities.pauseResume).toBe(true);
  });
});
