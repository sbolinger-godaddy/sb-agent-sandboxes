/**
 * Runs real Firecracker microVMs. Opt in with SB_FIRECRACKER_TESTS=1 on a
 * Linux host with KVM, as root, with:
 *
 *   SB_FC_FIRECRACKER, SB_FC_JAILER   Firecracker and jailer binaries (same release)
 *   SB_FC_KERNEL                      guest vmlinux (images/kernel/fetch.sh)
 *   SB_FC_ROOTFS                      base rootfs.ext4 (images/build.sh)
 *   SB_FC_UID, SB_FC_GID              unprivileged ids for jailer (default 64000)
 *   SB_FC_STATE_DIR                   short, symlink-free state dir (default /srv/sbfc-it)
 *
 * The egress broker runs in-process with a fake DNS and an in-process HTTPS
 * upstream (as in the Docker egress test). Covers: create -> echo over
 * vsock -> file write/read -> egress (allowed via proxy, direct denied,
 * metadata denied) -> nested Docker -> pause -> resume (file and a process
 * started before pause both survive) -> destroy leaves no process, tap or
 * files behind.
 *
 * CI runs this in the `firecracker` job (.github/workflows/ci.yml).
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EgressPolicySchema,
  type Sandbox,
  SandboxProfileSchema,
  type SecretBackend,
} from "@sb-agent-sandboxes/core";
import { type AuditRecord, EgressBroker } from "@sb-agent-sandboxes/egress-broker";
import { type FakeUpstream, startFakeUpstream } from "@sb-agent-sandboxes/egress-broker/testing";
import { isType, TestHost } from "@sb-agent-sandboxes/protocol/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FirecrackerSandboxProvider } from "./provider.js";

const env = process.env;
const enabled = env.SB_FIRECRACKER_TESTS === "1";
const SECRET = "sbtest_fc_7d1e0b52a9c84f36_do_not_leak";
const DNS: Record<string, string> = {
  "git.example.test": "192.0.2.10",
  "registry.example.test": "192.0.2.11",
  "metadata.example.test": "169.254.169.254",
};

describe.skipIf(!enabled)("FirecrackerSandboxProvider (real KVM)", () => {
  let dir: string;
  let upstream: FakeUpstream;
  let broker: EgressBroker;
  let provider: FirecrackerSandboxProvider;
  let sandbox: Sandbox;
  let host: TestHost;
  const stateDir = env.SB_FC_STATE_DIR ?? "/srv/sbfc-it";
  const audit: AuditRecord[] = [];
  let execs = 0;

  async function sh(command: string, timeoutMs = 60_000) {
    const id = `e${execs++}`;
    host.send({ type: "exec.start", id, argv: ["sh", "-c", command], timeoutMs });
    const exit = await host.waitFor(isType("exec.exit", id), timeoutMs + 5_000);
    return {
      exitCode: exit.exitCode,
      stdout: host.output(id, "stdout"),
      stderr: host.output(id, "stderr"),
    };
  }

  async function reconnect() {
    host?.conn.destroy();
    host = new TestHost(await sandbox.connect());
    await host.waitFor(isType("lifecycle.ready"), 10_000);
  }

  const fetchIn = (url: string, prefix = "") =>
    sh(
      `${prefix} node --no-warnings -e 'fetch(${JSON.stringify(url)}, {signal: AbortSignal.timeout(15000)}).then(async r => console.log(r.status + "\\n" + await r.text()), e => console.log("ERR " + (e.cause?.code ?? e.cause?.message ?? e.message)))'`,
    );

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-fc-it-"));
    await rm(stateDir, { recursive: true, force: true });
    upstream = await startFakeUpstream();
    const secrets: SecretBackend = {
      get: async () => new TextEncoder().encode(SECRET),
      list: async () => ["GITHUB_TOKEN"],
    };
    broker = await EgressBroker.start({
      stateDir: join(dir, "broker"),
      policies: [
        EgressPolicySchema.parse({
          name: "git",
          rules: [
            {
              host: "git.example.test",
              pathPrefixes: ["/my-org/"],
              inject: {
                secret: "GITHUB_TOKEN",
                format: { type: "basic", username: "x-access-token" },
              },
            },
            { host: "registry.example.test" },
            { host: "metadata.example.test" },
          ],
        }),
      ],
      secrets,
      audit: { write: (r) => audit.push(r) },
      resolver: async (name) => {
        const address = DNS[name];
        if (!address) throw new Error("ENOTFOUND");
        return [address];
      },
      dialer: () => connect(upstream.port, "127.0.0.1"),
      extraUpstreamCa: [upstream.caPem],
    });
    provider = new FirecrackerSandboxProvider({
      stateDir,
      kernelPath: env.SB_FC_KERNEL as string,
      images: { base: env.SB_FC_ROOTFS as string },
      firecrackerBinary: env.SB_FC_FIRECRACKER as string,
      jailerBinary: env.SB_FC_JAILER as string,
      uid: Number(env.SB_FC_UID ?? 64000),
      gid: Number(env.SB_FC_GID ?? 64000),
      egress: { gateway: broker },
      console: true,
    });
    const started = Date.now();
    sandbox = await provider.create(
      SandboxProfileSchema.parse({
        name: "it",
        image: "base",
        cpu: 2,
        memoryMb: 1024,
        egressPolicy: "git",
      }),
    );
    console.log(`sandbox ${sandbox.id} booted in ${Date.now() - started}ms`);
    await reconnect();
  }, 180_000);

  afterAll(async () => {
    host?.conn.destroy();
    await sandbox?.destroy().catch(() => {});
    await broker?.close();
    await upstream?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("runs a command and reads back a file over vsock", { timeout: 60_000 }, async () => {
    expect((await sh("echo hello")).stdout).toBe("hello\n");
    expect((await sh("printf 'from the vm' > note.txt && uname -r")).exitCode).toBe(0);
    host.send({ type: "fs.read", id: "r", path: "/workspace/note.txt" });
    const read = await host.waitFor(isType("fs.read.result", "r"), 10_000);
    expect(Buffer.from(read.data, "base64").toString("utf8")).toBe("from the vm");
  });

  it("gives the guest only the proxy and CA environment, and no secret anywhere", {
    timeout: 300_000,
  }, async () => {
    const keys = (await sh("env | cut -d= -f1 | sort")).stdout.trim().split("\n");
    // PATH, HOME, PWD, SHLVL, _ come from the shell and init, not the host.
    const fromShell = ["HOME", "PATH", "PWD", "SHLVL", "_"];
    expect(keys.filter((k) => !fromShell.includes(k)).sort()).toEqual(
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
    const injected = await fetchIn("https://git.example.test/my-org/repo.git/info/refs");
    expect(injected.stdout).toBe(
      "200\nhello from git.example.test GET /my-org/repo.git/info/refs\n",
    );
    // Every top-level directory except the kernel's virtual ones; exit 1 = no match anywhere.
    const roots = await sh("ls -d /*/ | grep -vE '^/(proc|sys|dev)/$' | tr '\\n' ' '");
    const grep = await sh(
      `grep -rsFl -D skip -- '${SECRET}' ${roots.stdout}; echo "exit=$?"`,
      240_000,
    );
    expect(grep.stdout.trim()).toBe("exit=1");
  });

  it("reaches an allowed host only through the proxy; direct and metadata are refused", {
    timeout: 60_000,
  }, async () => {
    expect(audit.at(-1)).toMatchObject({
      sandboxId: sandbox.id,
      decision: "allow",
      injected: true,
    });
    const denied = await fetchIn("https://evil.example.com/");
    expect(denied.stdout).toMatch(/^ERR /);
    expect(audit).toContainEqual(
      expect.objectContaining({
        sandboxId: sandbox.id,
        host: "evil.example.com",
        decision: "deny",
      }),
    );
    const noProxy = await fetchIn(
      "https://registry.example.test/",
      "env -u HTTPS_PROXY -u https_proxy -u HTTP_PROXY -u http_proxy",
    );
    expect(noProxy.stdout).toMatch(/^ERR /);
    // Direct TCP: to the internet, to the host on another port, to the metadata endpoint.
    const proxyHost = (await sh("echo $HTTPS_PROXY")).stdout
      .trim()
      .replace(/^http:\/\/|:\d+$/g, "");
    const direct = await sh(
      `node --no-warnings -e 'for (const [h, p] of [["1.1.1.1", 443], ["${proxyHost}", 22], ["${proxyHost}", 7878], ["169.254.169.254", 80]]) { const s = require("net").connect(p, h); s.setTimeout(3000, () => { console.log(h + ":" + p + " timeout"); s.destroy(); }); s.on("connect", () => { console.log(h + ":" + p + " CONNECTED"); s.destroy(); }); s.on("error", e => console.log(h + ":" + p + " " + e.code)); }'`,
    );
    expect(direct.stdout).not.toContain("CONNECTED");
    // Even with a default route the guest adds itself, nothing is forwarded.
    const routed = await sh(
      `ip route add default via ${proxyHost} 2>&1; node --no-warnings -e 'const s = require("net").connect(443, "1.1.1.1"); s.setTimeout(3000, () => { console.log("timeout"); s.destroy(); }); s.on("connect", () => console.log("CONNECTED")); s.on("error", e => console.log(e.code))'; ip route del default 2>/dev/null; true`,
    );
    expect(routed.stdout).not.toContain("CONNECTED");
    const metadata = await fetchIn("https://metadata.example.test/latest/meta-data/");
    expect(metadata.stdout).toMatch(/^ERR /);
    expect(audit).toContainEqual(
      expect.objectContaining({ host: "metadata.example.test", decision: "deny" }),
    );
  });

  it("runs nested Docker containers inside the VM", { timeout: 180_000 }, async () => {
    // dockerd is up; build a tiny image from scratch (no registry needed) and run it.
    const ready = await sh(
      "for i in $(seq 60); do docker info >/dev/null 2>&1 && break; sleep 1; done; docker info --format '{{.ServerVersion}} {{.Driver}}'",
      90_000,
    );
    expect(ready.exitCode, ready.stderr).toBe(0);
    // An image from scratch holding /bin/echo and its libraries: no registry needed.
    const run = await sh(
      [
        "set -e",
        "d=$(mktemp -d)",
        "cp /bin/echo $d/echo",
        "for l in $(ldd /bin/echo | grep -o '/[^ ]*'); do mkdir -p $d$(dirname $l); cp -L $l $d$l; done",
        "printf 'FROM scratch\\nCOPY . /\\nENTRYPOINT [\"/echo\"]\\n' > $d/Dockerfile",
        "DOCKER_BUILDKIT=0 docker build -q -t sb-hello $d >/dev/null",
        "docker run --rm --network none sb-hello hello from a nested container",
      ].join("\n"),
      150_000,
    );
    expect(run.stdout.trim(), run.stderr).toBe("hello from a nested container");
  });

  it("pauses to a snapshot and resumes with files and processes intact", {
    timeout: 180_000,
  }, async () => {
    // A process started before the pause, detached from this connection.
    const started = await sh(
      "setsid sh -c 'while :; do date +%s > ticker; sleep 1; done' >/dev/null 2>&1 < /dev/null & echo $!",
    );
    const pid = started.stdout.trim();
    expect(pid).toMatch(/^\d+$/);
    host.conn.destroy();

    const before = Date.now();
    await sandbox.pause();
    console.log(`paused in ${Date.now() - before}ms`);
    expect((await sandbox.status()).state).toBe("paused");
    const memFile = join(stateDir, "jail", "firecracker", sandbox.id, "root", "snapshot", "vm.mem");
    expect(execFileSync("stat", ["-c", "%a", memFile], { encoding: "utf8" }).trim()).toBe("600");
    expect(pgrep(sandbox.id)).toBe(false);

    const t = Date.now();
    await sandbox.resume();
    console.log(`resumed in ${Date.now() - t}ms`);
    await reconnect();
    expect((await sh("cat note.txt")).stdout).toBe("from the vm");
    expect((await sh(`kill -0 ${pid} && echo alive`)).stdout.trim()).toBe("alive");
    const a = Number((await sh("cat ticker")).stdout);
    await new Promise((r) => setTimeout(r, 2500));
    const b = Number((await sh("cat ticker")).stdout);
    expect(b).toBeGreaterThan(a);
    // Egress works again on the new listener.
    expect((await fetchIn("https://git.example.test/my-org/x")).stdout).toMatch(/^200\n/);
  });

  it("destroys the VM, its tap and its files", { timeout: 60_000 }, async () => {
    host.conn.destroy();
    const id = sandbox.id;
    await sandbox.destroy();
    expect((await sandbox.status()).state).toBe("destroyed");
    expect(pgrep(id)).toBe(false);
    expect(execFileSync("ip", ["-o", "link"], { encoding: "utf8" })).not.toMatch(/\bsbt\d+:/);
    expect(existsSync(join(stateDir, "jail", "firecracker", id))).toBe(false);
    expect(await readdir(join(stateDir, "sandboxes"))).toEqual([]);
    expect(await readdir(join(stateDir, "slots"))).toEqual([]);
    expect(await provider.attach(id, sandbox.profile)).toBeUndefined();
  });
});

function pgrep(id: string): boolean {
  try {
    // `--` so pgrep does not read the pattern as an option.
    execFileSync("pgrep", ["-f", "--", `--id ${id}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
