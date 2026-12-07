/**
 * Egress against a real Docker daemon: a sandbox whose only way out is the
 * in-process egress broker (through its relay), and an in-process fake
 * upstream (HTTPS, self-signed, trusted by the broker for this test only).
 *
 * Covers PLAN.md "Acceptance criteria / Security": allowed host via the
 * proxy works and gets the injected credential; the secret is nowhere in
 * the sandbox; a non-allowlisted host is denied and audited; a direct
 * connection bypassing the proxy fails; the metadata endpoint is denied.
 *
 * Opt in with SB_DOCKER_TESTS=1 after building the guest agent
 * (`pnpm test:docker`). SB_DOCKER_TEST_IMAGE overrides the image; it must
 * provide `node` >= 22 (and `sh`, `grep`).
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type EgressPolicyInput,
  EgressPolicySchema,
  type Sandbox,
  SandboxProfileSchema,
  type SecretBackend,
} from "@sb-agent-sandboxes/core";
import { type AuditRecord, EgressBroker } from "@sb-agent-sandboxes/egress-broker";
import { type FakeUpstream, startFakeUpstream } from "@sb-agent-sandboxes/egress-broker/testing";
import { isType, TestHost } from "@sb-agent-sandboxes/protocol/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sandboxProxyEnv } from "./egress.js";
import { DockerSandboxProvider } from "./provider.js";

const IMAGE = process.env.SB_DOCKER_TEST_IMAGE ?? "node:22-bookworm-slim";
const UPLINK = "sb-egress-uplink-test";
/** Test-only value; it must never be observable inside the sandbox. */
const SECRET = "sbtest_0f3c9a7e51d24b6c8e1f_do_not_leak";
const RENDERED = `Basic ${Buffer.from(`x-access-token:${SECRET}`).toString("base64")}`;
const FORBIDDEN = [SECRET, Buffer.from(SECRET).toString("base64"), RENDERED];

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

const policy: EgressPolicyInput = {
  name: "git",
  rules: [
    {
      host: "git.example.test",
      pathPrefixes: ["/my-org/"],
      inject: { secret: "GITHUB_TOKEN", format: { type: "basic", username: "x-access-token" } },
    },
    { host: "registry.example.test" },
    // Allowed by name, but resolves to the metadata address: the DNS guard must refuse it.
    { host: "metadata.example.test" },
  ],
};

/** Names the fake DNS knows (documentation addresses, RFC 5737). */
const DNS: Record<string, string> = {
  "git.example.test": "192.0.2.10",
  "registry.example.test": "192.0.2.11",
  "metadata.example.test": "169.254.169.254",
};

describe.skipIf(!enabled)("egress through the broker (real docker)", () => {
  let dir: string;
  let upstream: FakeUpstream;
  let broker: EgressBroker;
  let sandbox: Sandbox;
  let host: TestHost;
  const audit: AuditRecord[] = [];
  let execs = 0;

  /** Runs a command in the sandbox over the guest protocol; output is what the agent would see. */
  async function sh(command: string, timeoutMs = 30_000) {
    const id = `e${execs++}`;
    host.send({ type: "exec.start", id, argv: ["sh", "-c", command], timeoutMs });
    const exit = await host.waitFor(isType("exec.exit", id), timeoutMs + 5_000);
    return {
      exitCode: exit.exitCode,
      stdout: host.output(id, "stdout"),
      stderr: host.output(id, "stderr"),
    };
  }

  /** A Node fetch inside the sandbox; prints `<status>\n<body>` or `ERR <code>`. */
  const fetchIn = (url: string, env = "") =>
    sh(
      `${env} node --no-warnings -e 'fetch(${JSON.stringify(url)}, {signal: AbortSignal.timeout(15000)}).then(async r => console.log(r.status + "\\n" + await r.text()), e => console.log("ERR " + (e.cause?.code ?? e.cause?.message ?? e.message)))'`,
    );

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-egress-it-"));
    upstream = await startFakeUpstream();
    const secrets: SecretBackend = {
      get: async () => new TextEncoder().encode(SECRET),
      list: async () => ["GITHUB_TOKEN"],
    };
    broker = await EgressBroker.start({
      stateDir: join(dir, "broker"),
      policies: [EgressPolicySchema.parse(policy)],
      secrets,
      audit: { write: (r) => audit.push(r) },
      resolver: async (name) => {
        const address = DNS[name];
        if (!address) throw new Error("ENOTFOUND");
        return [address];
      },
      // Approved destinations are all served by the in-process upstream.
      dialer: () => connect(upstream.port, "127.0.0.1"),
      extraUpstreamCa: [upstream.caPem],
    });
    const provider = new DockerSandboxProvider({
      stateDir: join(dir, "provider"),
      egress: { gateway: broker, uplinkNetwork: UPLINK },
    });
    sandbox = await provider.create(
      SandboxProfileSchema.parse({
        name: "egress",
        image: IMAGE,
        cpu: 1,
        memoryMb: 512,
        egressPolicy: "git",
      }),
    );
    host = new TestHost(await sandbox.connect());
    await host.waitFor(isType("lifecycle.ready"));
  }, 180_000);

  afterAll(async () => {
    host?.conn.destroy();
    await sandbox?.destroy().catch(() => {});
    await broker?.close();
    await upstream?.close();
    try {
      execFileSync("docker", ["network", "rm", UPLINK], { stdio: "ignore" });
    } catch {
      // Already gone, or in use by another run.
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("(a) reaches an allowed host through the proxy, with the credential injected upstream", {
    timeout: 60_000,
  }, async () => {
    const result = await fetchIn("https://git.example.test/my-org/repo.git/info/refs");
    expect(result.stdout).toBe("200\nhello from git.example.test GET /my-org/repo.git/info/refs\n");
    expect(upstream.received.at(-1)?.headers.authorization).toBe(RENDERED);
    expect(audit.at(-1)).toMatchObject({
      sandboxId: sandbox.id,
      host: "git.example.test",
      mode: "inspect",
      decision: "allow",
      injected: true,
    });

    // An opaque tunnel shows the sandbox the upstream's own certificate, so
    // this one check trusts the fake upstream's test CA (written into the
    // sandbox here; it is public, like any CA certificate).
    host.send({
      type: "fs.write",
      id: "ca",
      path: "/tmp/upstream-ca.pem",
      data: Buffer.from(upstream.caPem).toString("base64"),
    });
    await host.waitFor(isType("fs.write.result", "ca"));
    const opaque = await fetchIn(
      "https://registry.example.test/left-pad",
      "NODE_EXTRA_CA_CERTS=/tmp/upstream-ca.pem",
    );
    expect(opaque.stdout).toBe("200\nhello from registry.example.test GET /left-pad\n");
    expect(audit.at(-1)).toMatchObject({ mode: "tunnel", decision: "allow", injected: false });
  });

  it("sets no environment in the sandbox beyond the image's and the proxy/CA settings", {
    timeout: 60_000,
  }, async () => {
    const env = (
      await sh("node -e 'console.log(Object.keys(process.env).sort().join(\"\\n\"))'")
    ).stdout
      .trim()
      .split("\n");
    const imageEnv = execFileSync(
      "docker",
      ["image", "inspect", IMAGE, "--format", "{{range .Config.Env}}{{println .}}{{end}}"],
      { encoding: "utf8" },
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("=")[0]);
    // Set by Docker/the shell for every container, not by the provider.
    const runtime = ["HOME", "HOSTNAME", "PWD", "SHLVL", "_", "OLDPWD"];
    const fromProvider = env.filter((k) => !imageEnv.includes(k) && !runtime.includes(k));
    expect(fromProvider.sort()).toEqual(Object.keys(sandboxProxyEnv()).sort());
  });

  it("(b) leaves no secret bytes anywhere the sandbox can look", { timeout: 120_000 }, async () => {
    const echoed = await fetchIn("https://git.example.test/my-org/echo-headers");
    expect(echoed.stdout.startsWith("200\n")).toBe(true);
    // The upstream received and echoed the credential; the sandbox saw it redacted.
    expect(upstream.received.at(-1)?.headers.authorization).toBe(RENDERED);
    expect(echoed.stdout).toContain('"authorization":"*');

    const views = [
      echoed,
      await sh("env"),
      await sh("cat /proc/self/environ | tr '\\0' '\\n'"),
      await sh("cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n'"),
      await sh("cat /proc/1/cmdline /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' '"),
    ];
    for (const view of views) {
      for (const form of FORBIDDEN) {
        expect(view.stdout).not.toContain(form);
        expect(view.stderr).not.toContain(form);
      }
    }
    // Every top-level directory except the kernel's virtual ones (`/proc` was
    // read above; `/sys` and `/dev` hold no files a secret could be in).
    // -F fixed string, -D skip devices/FIFOs; exit 1 means no match anywhere.
    const roots = await sh("ls -d /*/ | grep -vE '^/(proc|sys|dev)/$' | tr '\\n' ' '");
    for (const form of FORBIDDEN) {
      const grep = await sh(
        `grep -rsFl -D skip -- '${form}' ${roots.stdout}; echo "exit=$?"`,
        90_000,
      );
      expect(grep.stdout.trim()).toBe("exit=1");
    }
  });

  it("(c) denies a host that is not allowlisted, and audits it", { timeout: 60_000 }, async () => {
    const result = await sh(
      `node --no-warnings -e 'const s = require("net").connect(3128, "sb-egress", () => s.write("CONNECT evil.example.com:443 HTTP/1.1\\r\\nHost: evil.example.com:443\\r\\n\\r\\n")); s.on("data", d => process.stdout.write(d)); s.on("error", e => console.log("ERR " + e.code))'`,
    );
    expect(result.stdout).toMatch(/^HTTP\/1\.1 403 /);
    expect(result.stdout).toContain("sb-egress: no rule matches");
    expect(audit).toContainEqual(
      expect.objectContaining({
        sandboxId: sandbox.id,
        host: "evil.example.com",
        port: 443,
        decision: "deny",
        reason: "no rule matches",
        injected: false,
      }),
    );
    const viaFetch = await fetchIn("https://evil.example.com/");
    expect(viaFetch.stdout).toMatch(/^ERR /);
  });

  it("(d) has no route out except the proxy", { timeout: 60_000 }, async () => {
    // Without the proxy settings: no DNS, and no route to any address.
    const noProxy = await fetchIn(
      "https://example.com/",
      "env -u HTTPS_PROXY -u https_proxy -u HTTP_PROXY -u http_proxy",
    );
    expect(noProxy.stdout).toMatch(/^ERR /);
    const direct = await sh(
      `node --no-warnings -e 'for (const h of ["93.184.215.14", "1.1.1.1", "${upstreamHostIp()}"]) { const s = require("net").connect(443, h); s.setTimeout(3000, () => { console.log(h + " timeout"); s.destroy(); }); s.on("connect", () => { console.log(h + " CONNECTED"); s.destroy(); }); s.on("error", e => console.log(h + " " + e.code)); }'`,
    );
    expect(direct.stdout).not.toContain("CONNECTED");
    const routes = await sh("cat /proc/net/route");
    // No default route (destination 00000000) on any interface.
    expect(
      routes.stdout
        .split("\n")
        .slice(1)
        .some((l) => l.split(/\s+/)[1] === "00000000"),
    ).toBe(false);
  });

  it("(e) cannot reach the metadata endpoint, directly or through the proxy", {
    timeout: 60_000,
  }, async () => {
    const direct = await sh(
      `node --no-warnings -e 'const s = require("net").connect(80, "169.254.169.254"); s.setTimeout(3000, () => { console.log("timeout"); s.destroy(); }); s.on("connect", () => console.log("CONNECTED")); s.on("error", e => console.log(e.code))'`,
    );
    expect(direct.stdout).not.toContain("CONNECTED");
    const proxied = await sh(
      `node --no-warnings -e 'const s = require("net").connect(3128, "sb-egress", () => s.write("GET http://169.254.169.254/latest/meta-data/ HTTP/1.1\\r\\nHost: 169.254.169.254\\r\\nConnection: close\\r\\n\\r\\n")); s.on("data", d => process.stdout.write(d))'`,
    );
    expect(proxied.stdout).toMatch(/^HTTP\/1\.1 403 /);
    const byName = await fetchIn("https://metadata.example.test/latest/meta-data/");
    expect(byName.stdout).toMatch(/^ERR /);
    expect(audit.filter((r) => r.host === "metadata.example.test")).toContainEqual(
      expect.objectContaining({
        decision: "deny",
        reason: "destination resolves to a blocked address",
      }),
    );
  });
});

/** The Docker host's address as seen from the default bridge (a host service the sandbox must not reach). */
function upstreamHostIp(): string {
  try {
    return execFileSync(
      "docker",
      ["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"],
      {
        encoding: "utf8",
      },
    ).trim();
  } catch {
    return "172.17.0.1";
  }
}
