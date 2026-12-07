import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type EgressPolicyInput,
  EgressPolicySchema,
  type SecretBackend,
  SecretNotFoundError,
} from "@sb-agent-sandboxes/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuditRecord } from "./audit.js";
import { EgressBroker, type EgressBrokerOptions } from "./broker.js";
import { httpsViaConnect, type Listener, rawExchange } from "./test-client.js";
import { type FakeUpstream, startFakeUpstream } from "./testing.js";

const SECRET = "ghp_TESTONLY_s3cr3t_value_0123456789";
const RENDERED = `Basic ${Buffer.from(`x-access-token:${SECRET}`).toString("base64")}`;
/** Every form of the secret that must never reach the sandbox. */
const FORBIDDEN = [SECRET, RENDERED, Buffer.from(SECRET).toString("base64")];

/** Public-looking documentation addresses (RFC 5737) the fake DNS hands out. */
const DNS: Record<string, string[]> = {
  "git.example.test": ["192.0.2.10"],
  "registry.example.test": ["192.0.2.11"],
  "plain.example.test": ["192.0.2.12"],
  "rebind.dyn.example.test": ["10.0.0.5"],
  "mixed.dyn.example.test": ["192.0.2.13", "169.254.169.254"],
  "metadata.dyn.example.test": ["169.254.169.254"],
  "ula.dyn.example.test": ["fd12::1"],
  "missing.example.test": ["192.0.2.14"],
};

const policies = [
  {
    name: "dev",
    rules: [
      {
        host: "git.example.test",
        pathPrefixes: ["/my-org/"],
        inject: {
          secret: "GITHUB_TOKEN",
          format: { type: "basic", username: "x-access-token" },
        },
      },
      { host: "git.example.test", methods: ["GET"] },
      { host: "registry.example.test" },
      { host: "registry.example.test", ports: [8443] },
      { host: "plain.example.test", schemes: ["http"], ports: [80] },
      { host: "missing.example.test", inject: { secret: "NOT_THERE" } },
      { host: "*.dyn.example.test" },
      { host: "10.0.0.7" },
    ],
  },
  { name: "none", rules: [] },
] satisfies EgressPolicyInput[];

class Secrets implements SecretBackend {
  gets = 0;
  lastBuffer: Uint8Array | undefined;
  async get(name: string): Promise<Uint8Array> {
    this.gets++;
    if (name !== "GITHUB_TOKEN") throw new SecretNotFoundError(name);
    this.lastBuffer = new TextEncoder().encode(SECRET);
    return this.lastBuffer;
  }
  async list(): Promise<string[]> {
    return ["GITHUB_TOKEN"];
  }
}

function expectNoSecret(bytes: Buffer | string): void {
  const text = Buffer.isBuffer(bytes) ? bytes.toString("latin1") : bytes;
  for (const form of FORBIDDEN) expect(text).not.toContain(form);
}

describe("EgressBroker", () => {
  let dir: string;
  let upstream: FakeUpstream;
  let plain: Server;
  let plainPort: number;
  let broker: EgressBroker;
  let audit: AuditRecord[];
  let secrets: Secrets;
  let dialed: Array<{ address: string; port: number }>;
  let sandbox: Listener;

  async function startBroker(overrides: Partial<EgressBrokerOptions> = {}) {
    await broker?.close();
    broker = await EgressBroker.start({
      stateDir: join(dir, "broker"),
      policies: policies.map((p) => EgressPolicySchema.parse(p)),
      secrets,
      audit: { write: (r) => audit.push(r) },
      resolver: async (name) => {
        const found = DNS[name];
        if (!found) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
        return found;
      },
      // Every approved address is really one of the in-process upstreams.
      dialer: (address, port) => {
        dialed.push({ address, port });
        return connect(port === 80 ? plainPort : upstream.port, "127.0.0.1");
      },
      extraUpstreamCa: [upstream.caPem],
      ...overrides,
    });
    sandbox = await broker.attach("sb-test", "dev", { host: "127.0.0.1" });
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-broker-"));
    upstream = await startFakeUpstream();
    plain = createHttpServer((req, res) => {
      res.end(
        `plain ${req.method} ${req.url} proxy-auth=${req.headers["proxy-authorization"] ?? "-"}`,
      );
    });
    await new Promise<void>((r) => plain.listen(0, "127.0.0.1", r));
    plainPort = (plain.address() as { port: number }).port;
    audit = [];
    secrets = new Secrets();
    dialed = [];
    await startBroker();
  });

  afterEach(async () => {
    await broker.close();
    await upstream.close();
    plain.closeAllConnections();
    await new Promise((r) => plain.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  const inspected = (path: string, extraHeaders = "", method = "GET", host = "git.example.test") =>
    httpsViaConnect(sandbox, {
      authority: `${host}:443`,
      servername: host,
      ca: broker.caCertificatePem,
      request: `${method} ${path} HTTP/1.1\r\nHost: ${host}\r\n${extraHeaders}Connection: close\r\n\r\n`,
    });

  describe("credential injection", () => {
    it("injects the credential upstream and replaces the sandbox's own header", async () => {
      const result = await inspected(
        "/my-org/repo.git/info/refs?service=git-upload-pack",
        "Authorization: Bearer sandbox-forged\r\n",
      );
      expect(result.response?.status).toBe(200);
      const seen = upstream.received.at(-1);
      expect(seen?.headers.authorization).toBe(RENDERED);
      expect(seen?.url).toBe("/my-org/repo.git/info/refs?service=git-upload-pack");
      expect(seen?.host).toBe("git.example.test");
      expect(audit.at(-1)).toMatchObject({
        sandboxId: "sb-test",
        host: "git.example.test",
        port: 443,
        scheme: "https",
        mode: "inspect",
        method: "GET",
        path: "/my-org/repo.git/info/refs",
        decision: "allow",
        ruleIndex: 0,
        injected: true,
      });
      expectNoSecret(result.raw);
    });

    it("redacts a credential an upstream echoes, in headers and body", async () => {
      const result = await inspected("/my-org/echo-headers");
      expect(result.response?.status).toBe(200);
      // The upstream really did receive (and echo) the credential...
      expect(upstream.received.at(-1)?.headers.authorization).toBe(RENDERED);
      expect(result.response?.head.toLowerCase()).toContain("x-echo-authorization: ");
      expect(result.response?.body).toContain('"authorization":"');
      // ...but none of its bytes reached the sandbox.
      expectNoSecret(result.raw);
      expect(audit.at(-1)).toMatchObject({ decision: "error", redacted: true, injected: true });
    });

    it("denies ambiguous paths before anything is sent upstream", async () => {
      const result = await inspected("/my-org/../other-org/echo-headers");
      expect(result.response?.status).toBe(403);
      expect(result.response?.body).toBe("sb-egress: ambiguous request path\n");
      expect(upstream.received).toHaveLength(0);
    });

    it("zeroes the secret buffer it fetched", async () => {
      await inspected("/my-org/repo.git/info/refs");
      expect(secrets.lastBuffer?.every((b) => b === 0)).toBe(true);
    });

    it("fails closed, without naming the secret, when the credential is unavailable", async () => {
      const result = await inspected("/x", "", "GET", "missing.example.test");
      expect(result.response?.status).toBe(502);
      expect(result.response?.body).toBe("sb-egress: credential unavailable\n");
      expect(result.raw.toString()).not.toContain("NOT_THERE");
      expect(audit.at(-1)).toMatchObject({ decision: "error", injected: false });
    });
  });

  describe("inspected tunnels", () => {
    it("falls through to a later rule for paths outside the prefix, without credentials", async () => {
      const result = await inspected("/other-org/repo.git/info/refs");
      expect(result.response?.status).toBe(200);
      expect(upstream.received.at(-1)?.headers.authorization).toBeUndefined();
      expect(audit.at(-1)).toMatchObject({ decision: "allow", ruleIndex: 1, injected: false });
    });

    it("enforces methods", async () => {
      const result = await inspected("/other-org/repo.git/git-receive-pack", "", "POST");
      expect(result.response?.status).toBe(403);
      expect(result.response?.body).toBe("sb-egress: no rule matches\n");
      expect(audit.at(-1)).toMatchObject({ method: "POST", decision: "deny" });
    });

    it("refuses a Host header that does not match the tunnel", async () => {
      const result = await httpsViaConnect(sandbox, {
        authority: "git.example.test:443",
        servername: "git.example.test",
        ca: broker.caCertificatePem,
        request: "GET /my-org/x HTTP/1.1\r\nHost: other.example.test\r\nConnection: close\r\n\r\n",
      });
      expect(result.response?.status).toBe(421);
      expect(upstream.received).toHaveLength(0);
    });

    it("strips hop-by-hop and Proxy-* headers before forwarding", async () => {
      await inspected(
        "/my-org/x",
        "Proxy-Authorization: Basic c2FuZGJveA==\r\nX-Drop-Me: 1\r\nConnection: X-Drop-Me\r\nKeep-Alive: timeout=5\r\nX-Keep: yes\r\n",
      );
      const headers = upstream.received.at(-1)?.headers ?? {};
      expect(headers["proxy-authorization"]).toBeUndefined();
      expect(headers["x-drop-me"]).toBeUndefined();
      expect(headers["keep-alive"]).toBeUndefined();
      expect(headers["x-keep"]).toBe("yes");
    });

    it("verifies the upstream certificate normally", async () => {
      await startBroker({ extraUpstreamCa: [] });
      const result = await inspected("/my-org/x");
      expect(result.response?.status).toBe(502);
      expect(result.response?.body).toMatch(/upstream certificate verification failed/);
      expect(upstream.received).toHaveLength(0);
    });
  });

  describe("opaque tunnels", () => {
    it("relays without terminating TLS when the rule needs no inspection", async () => {
      // Trust ONLY the upstream's CA: this works only if the broker did not terminate TLS.
      const result = await httpsViaConnect(sandbox, {
        authority: "registry.example.test:443",
        servername: "registry.example.test",
        ca: upstream.caPem,
        request: "GET /pkg HTTP/1.1\r\nHost: registry.example.test\r\nConnection: close\r\n\r\n",
      });
      expect(result.tlsError).toBeUndefined();
      expect(result.response?.body).toContain("hello from registry.example.test GET /pkg");
      expect(audit.at(-1)).toMatchObject({ mode: "tunnel", decision: "allow", ruleIndex: 2 });
      expect(audit.at(-1)).not.toHaveProperty("method");
    });

    it("refuses a ClientHello naming a different host (domain fronting)", async () => {
      const result = await httpsViaConnect(sandbox, {
        authority: "registry.example.test:443",
        servername: "evil.example.com",
        ca: upstream.caPem,
        request: "GET / HTTP/1.1\r\nHost: evil.example.com\r\nConnection: close\r\n\r\n",
      });
      expect(result.connect.status).toBe(200);
      expect(result.response).toBeUndefined();
      expect(upstream.received).toHaveLength(0);
      expect(dialed).toHaveLength(0);
      expect(audit.at(-1)).toMatchObject({
        decision: "deny",
        reason: "TLS server name does not match the tunnel",
      });
    });

    it("refuses an opaque tunnel that does not start with TLS", async () => {
      const result = await rawExchange(
        sandbox,
        "CONNECT registry.example.test:443 HTTP/1.1\r\nHost: registry.example.test:443\r\n\r\nSSH-2.0-OpenSSH_9.6\r\n",
      );
      expect(result.status).toBe(200);
      expect(dialed).toHaveLength(0);
      expect(audit.at(-1)).toMatchObject({ reason: "tunnel must start with a TLS ClientHello" });
    });

    it("refuses non-standard ports unless a rule lists them", async () => {
      const denied = await httpsViaConnect(sandbox, {
        authority: "git.example.test:8443",
        servername: "git.example.test",
        ca: upstream.caPem,
        request: "",
      });
      expect(denied.connect.status).toBe(403);
      const allowed = await httpsViaConnect(sandbox, {
        authority: "registry.example.test:8443",
        servername: "registry.example.test",
        ca: upstream.caPem,
        request: "GET / HTTP/1.1\r\nHost: registry.example.test:8443\r\nConnection: close\r\n\r\n",
      });
      expect(allowed.connect.status).toBe(200);
    });

    it("limits concurrent tunnels per sandbox", async () => {
      await startBroker({ limits: { maxTunnelsPerSandbox: 1 } });
      const first = connect(sandbox.port, sandbox.host);
      await new Promise((r) => first.once("connect", r));
      first.write(
        `SB-EGRESS/1 ${sandbox.token}\nCONNECT registry.example.test:443 HTTP/1.1\r\n\r\n`,
      );
      await new Promise((r) => first.once("data", r));
      const second = await httpsViaConnect(sandbox, {
        authority: "registry.example.test:443",
        servername: "registry.example.test",
        ca: upstream.caPem,
        request: "",
      });
      expect(second.connect.status).toBe(429);
      first.destroy();
    });
  });

  describe("denials", () => {
    it("denies hosts not on the allowlist and audits them", async () => {
      const result = await httpsViaConnect(sandbox, {
        authority: "evil.example.com:443",
        servername: "evil.example.com",
        ca: broker.caCertificatePem,
        request: "",
      });
      expect(result.connect.status).toBe(403);
      expect(result.connect.body).toBe("sb-egress: no rule matches\n");
      expect(audit.at(-1)).toMatchObject({
        sandboxId: "sb-test",
        host: "evil.example.com",
        decision: "deny",
        reason: "no rule matches",
        injected: false,
      });
      expect(dialed).toHaveLength(0);
    });

    it.each([
      "169.254.169.254:443",
      "[::ffff:169.254.169.254]:443",
      "metadata.dyn.example.test:443",
    ])("denies the metadata endpoint (%s)", async (authority) => {
      const result = await httpsViaConnect(sandbox, {
        authority,
        servername: "x",
        ca: upstream.caPem,
        request: "",
      });
      expect(result.connect.status).toBe(403);
      expect(dialed).toHaveLength(0);
    });

    it("denies plain-http requests to the metadata endpoint", async () => {
      const result = await rawExchange(
        sandbox,
        "GET http://169.254.169.254/latest/meta-data/ HTTP/1.1\r\nHost: 169.254.169.254\r\n\r\n",
      );
      expect(result.status).toBe(403);
      expect(dialed).toHaveLength(0);
    });

    it.each([
      ["rebind.dyn.example.test", "destination resolves to a private address"],
      ["ula.dyn.example.test", "destination resolves to a private address"],
      ["mixed.dyn.example.test", "destination resolves to a blocked address"],
      ["nxdomain.dyn.example.test", "destination does not resolve"],
    ])("guards against DNS rebinding: %s", async (host, reason) => {
      const result = await httpsViaConnect(sandbox, {
        authority: `${host}:443`,
        servername: host,
        ca: upstream.caPem,
        request: "",
      });
      expect(result.connect.status).toBe(403);
      expect(result.connect.body).toBe(`sb-egress: ${reason}\n`);
      expect(dialed).toHaveLength(0);
    });

    it("allows a private address only when a rule names that IP literal", async () => {
      // IP-literal tunnels carry no SNI; the fake upstream's certificate is
      // for a hostname, so only the dial (not the TLS handshake) is checked.
      const result = await httpsViaConnect(sandbox, {
        authority: "10.0.0.7:443",
        servername: "",
        ca: upstream.caPem,
        request: "GET / HTTP/1.1\r\nHost: 10.0.0.7\r\nConnection: close\r\n\r\n",
      });
      expect(result.connect.status).toBe(200);
      expect(dialed).toEqual([{ address: "10.0.0.7", port: 443 }]);
      const denied = await httpsViaConnect(sandbox, {
        authority: "10.0.0.8:443",
        servername: "",
        ca: upstream.caPem,
        request: "",
      });
      expect(denied.connect.status).toBe(403);
    });

    it("connects to the address it checked, never re-resolving", async () => {
      await httpsViaConnect(sandbox, {
        authority: "registry.example.test:443",
        servername: "registry.example.test",
        ca: upstream.caPem,
        request: "GET / HTTP/1.1\r\nHost: registry.example.test\r\nConnection: close\r\n\r\n",
      });
      expect(dialed).toEqual([{ address: "192.0.2.11", port: 443 }]);
    });

    it("never echoes the request body in a denial", async () => {
      const result = await rawExchange(
        sandbox,
        "POST http://evil.example.com/upload HTTP/1.1\r\nHost: evil.example.com\r\nContent-Length: 21\r\n\r\nSENSITIVE-BODY-DATA-1",
      );
      expect(result.status).toBe(403);
      expect(result.raw.toString()).not.toContain("SENSITIVE");
      expect(JSON.stringify(audit)).not.toContain("SENSITIVE");
    });

    it("refuses CONNECT to the broker's own address", async () => {
      const own = Object.values(networkInterfaces())
        .flat()
        .find((i) => i && i.family === "IPv4" && !i.internal)?.address;
      if (!own) return;
      await broker.close();
      broker = await EgressBroker.start({
        stateDir: join(dir, "broker"),
        policies: [
          EgressPolicySchema.parse({ name: "self", rules: [{ host: own, ports: [443] }] }),
        ],
        audit: { write: (r) => audit.push(r) },
      });
      const listener = await broker.attach("sb-self", "self", { host: own });
      const result = await httpsViaConnect(listener, {
        authority: `${own}:443`,
        servername: own,
        ca: upstream.caPem,
        request: "",
      });
      expect(result.connect.status).toBe(403);
      expect(result.connect.body).toBe("sb-egress: destination is the egress broker\n");
    });
  });

  describe("plain http", () => {
    it("forwards allowed requests without credentials or Proxy-Authorization", async () => {
      const result = await rawExchange(
        sandbox,
        "GET http://plain.example.test/index.html HTTP/1.1\r\nHost: plain.example.test\r\nProxy-Authorization: Basic eDp5\r\nConnection: close\r\n\r\n",
      );
      expect(result.status).toBe(200);
      expect(result.body).toBe("plain GET /index.html proxy-auth=-");
      expect(audit.at(-1)).toMatchObject({ mode: "http", scheme: "http", decision: "allow" });
    });

    it("refuses requests that are not absolute http:// targets", async () => {
      const result = await rawExchange(sandbox, "GET /relative HTTP/1.1\r\nHost: x\r\n\r\n");
      expect(result.status).toBe(400);
    });

    it("rejects declared bodies over the limit", async () => {
      await startBroker({ limits: { maxRequestBodyBytes: 10 } });
      const result = await rawExchange(
        sandbox,
        "POST http://plain.example.test/ HTTP/1.1\r\nHost: plain.example.test\r\nContent-Length: 11\r\n\r\n01234567890",
      );
      expect(result.status).toBe(413);
    });

    it("rejects oversized request heads", async () => {
      await startBroker({ limits: { maxHeaderBytes: 1024 } });
      const result = await rawExchange(
        sandbox,
        `GET http://plain.example.test/ HTTP/1.1\r\nHost: plain.example.test\r\nX-Big: ${"a".repeat(4096)}\r\n\r\n`,
      );
      expect([400, 431]).toContain(result.status);
    });
  });

  describe("attribution", () => {
    it("closes connections without the relay token, sending nothing", async () => {
      const noPreamble = await rawExchange(
        sandbox,
        "GET http://plain.example.test/ HTTP/1.1\r\nHost: plain.example.test\r\n\r\n",
        { preamble: false },
      );
      expect(noPreamble.raw.length).toBe(0);
      const wrong = await rawExchange(
        { ...sandbox, token: "0".repeat(64) },
        "GET http://plain.example.test/ HTTP/1.1\r\nHost: plain.example.test\r\n\r\n",
      );
      expect(wrong.raw.length).toBe(0);
      expect(audit).toHaveLength(0);
    });

    it("applies each sandbox's own policy on its own listener", async () => {
      const other = await broker.attach("sb-other", "none", { host: "127.0.0.1" });
      const request =
        "GET http://plain.example.test/ HTTP/1.1\r\nHost: plain.example.test\r\nConnection: close\r\n\r\n";
      expect((await rawExchange(other, request)).status).toBe(403);
      expect((await rawExchange(sandbox, request)).status).toBe(200);
      expect(audit.map((r) => [r.sandboxId, r.decision])).toEqual([
        ["sb-other", "deny"],
        ["sb-test", "allow"],
      ]);
    });

    it("stops serving a sandbox once detached", async () => {
      await broker.detach("sb-test");
      const socket: Socket = connect(sandbox.port, sandbox.host);
      const error = await new Promise<string>((resolve) => {
        socket.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? ""));
        socket.once("connect", () => resolve("connected"));
      });
      expect(error).toBe("ECONNREFUSED");
    });

    it("refuses unknown policies", async () => {
      await expect(broker.attach("sb-x", "nope", { host: "127.0.0.1" })).rejects.toThrow(
        /unknown egress policy/,
      );
    });
  });

  it("never writes the secret to the audit log", async () => {
    await inspected("/my-org/repo.git/info/refs", "Authorization: Basic Zm9yZ2Vk\r\n");
    expectNoSecret(JSON.stringify(audit));
  });

  it("requires a secret backend when a policy injects", async () => {
    await expect(
      EgressBroker.start({
        stateDir: join(dir, "broker2"),
        policies: [EgressPolicySchema.parse(policies[0])],
      }),
    ).rejects.toThrow(/needs a secret backend/);
  });
});
