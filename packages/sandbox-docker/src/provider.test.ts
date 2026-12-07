import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type EgressGateway,
  SandboxProfileSchema,
  UnsupportedError,
} from "@sb-agent-sandboxes/core";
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

describe("DockerSandboxProvider with egress (fake docker)", () => {
  let dir: string;
  let agentBundlePath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-docker-egress-"));
    agentBundlePath = join(dir, "agent.mjs");
    await writeFile(agentBundlePath, "");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  function gateway() {
    const calls: string[] = [];
    const g: EgressGateway = {
      caCertificatePem: "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----\n",
      attach: async (id, policy, options) => {
        calls.push(`attach ${id} ${policy} ${options.host}`);
        return { host: options.host, port: 40000, token: "t0k3n" };
      },
      detach: async (id) => {
        calls.push(`detach ${id}`);
      },
    };
    return { g, calls };
  }

  const egressDocker = () =>
    fakeDocker({
      "network inspect": (args) =>
        args.includes("{{range .IPAM.Config}}{{.Subnet}} {{end}}")
          ? "172.30.0.0/16 "
          : args.includes("{{range .IPAM.Config}}{{.Gateway}} {{end}}")
            ? "172.31.0.1 "
            : "",
      run: (args) =>
        args.includes("cat")
          ? "-----BEGIN CERTIFICATE-----\nROOT\n-----END CERTIFICATE-----\n"
          : "",
    });

  const provider = (docker: DockerCli, g: EgressGateway) =>
    new DockerSandboxProvider({
      docker,
      agentBundlePath,
      stateDir: join(dir, "state"),
      connectMode: "exec",
      egress: {
        gateway: g,
        listen: { host: "127.0.0.1", hostFromContainers: "host.docker.internal" },
      },
    });

  it("gives each sandbox an internal, host-isolated network shared only with its relay", async () => {
    const { docker, calls } = egressDocker();
    const { g, calls: gw } = gateway();
    const sandbox = await provider(docker, g).create(profile);
    const net = `${sandbox.id}-net`;

    const create = calls.find((c) => c[0] === "network" && c[1] === "create" && c.includes(net));
    expect(create).toEqual(
      expect.arrayContaining([
        "--internal",
        "com.docker.network.bridge.gateway_mode_ipv4=isolated",
      ]),
    );
    expect(gw).toEqual([`attach ${sandbox.id} default 127.0.0.1`]);

    const relay = calls.find((c) => c[0] === "run" && c.includes(`${sandbox.id}-egress`));
    expect(relay).toEqual(
      expect.arrayContaining([
        "--read-only",
        "SB_EGRESS_TOKEN=t0k3n",
        "SB_EGRESS_TARGET_HOST=host.docker.internal",
        "SB_EGRESS_TARGET_PORT=40000",
        "SB_EGRESS_LISTEN_SUBNET=172.30.0.0/16",
      ]),
    );
    expect(calls).toContainEqual([
      "network",
      "connect",
      "--alias",
      "sb-egress",
      net,
      `${sandbox.id}-egress`,
    ]);
  });

  it("sets only the public proxy and CA environment in the sandbox, never the token", async () => {
    const { docker, calls } = egressDocker();
    const { g } = gateway();
    const sandbox = await provider(docker, g).create(profile);
    const run = calls.find((c) => c[0] === "run" && c.includes(sandbox.id) && c.includes("img"));
    if (!run) throw new Error("no sandbox run");
    const envs = run.flatMap((a, i) => (a === "--env" ? [run[i + 1]?.split("=")[0]] : []));
    expect(envs.sort()).toEqual(
      [
        "CURL_CA_BUNDLE",
        "GIT_SSL_CAINFO",
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "NODE_EXTRA_CA_CERTS",
        "NODE_USE_ENV_PROXY",
        "NO_PROXY",
        "REQUESTS_CA_BUNDLE",
        "SSL_CERT_FILE",
        "http_proxy",
        "https_proxy",
        "no_proxy",
      ].sort(),
    );
    expect(run.join(" ")).not.toContain("t0k3n");
    expect(run[run.indexOf("--network") + 1]).toBe(`${sandbox.id}-net`);
    expect(run).toContain(`${join(dir, "state", `${sandbox.id}-egress`)}:/etc/sb-egress:ro`);
    const bundle = await readFile(
      join(dir, "state", `${sandbox.id}-egress`, "ca-bundle.pem"),
      "utf8",
    );
    expect(bundle).toContain("ROOT");
    expect(bundle).toContain("CA");
  });

  it("tears down the relay, network and broker listener on destroy", async () => {
    const { docker, calls } = egressDocker();
    const { g, calls: gw } = gateway();
    const sandbox = await provider(docker, g).create(profile);
    await sandbox.destroy();
    expect(calls).toContainEqual(["rm", "--force", "--volumes", `${sandbox.id}-egress`]);
    expect(calls).toContainEqual(["network", "rm", `${sandbox.id}-net`]);
    expect(gw).toContain(`detach ${sandbox.id}`);
  });

  it("rebuilds the relay with a fresh token on attach", async () => {
    const { docker, calls } = fakeDocker({
      inspect: (args) =>
        args.includes("{{json .Config.Labels}}")
          ? JSON.stringify({ "io.github.sb-agent-sandboxes.sandbox-id": "sb-0123456789ab" })
          : JSON.stringify({ Status: "running", ExitCode: 0, Error: "" }),
      "network inspect": () => "172.30.0.0/16 ",
    });
    const { g, calls: gw } = gateway();
    await provider(docker, g).attach("sb-0123456789ab", profile);
    expect(calls).toContainEqual(["rm", "--force", "--volumes", "sb-0123456789ab-egress"]);
    expect(gw).toEqual(["attach sb-0123456789ab default 127.0.0.1"]);
    expect(calls.some((c) => c[0] === "run" && c.includes("sb-0123456789ab-egress"))).toBe(true);
  });
});
