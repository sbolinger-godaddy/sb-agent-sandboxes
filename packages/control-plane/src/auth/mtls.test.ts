import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxProfileSchema } from "@sb-agent-sandboxes/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiServer, startApiServer } from "../api/server.js";
import { FakeProviderSchema } from "../config.js";
import { silentLogger } from "../log.js";
import { buildModels } from "../providers/index.js";
import { SessionManager } from "../sessions/manager.js";
import { InProcessProvider } from "../testing/in-process-provider.js";
import { MtlsAuthenticator, normalizeFingerprint } from "./mtls.js";

const hasOpenssl = (() => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** A self-signed EC certificate and key, made with openssl for this test only. */
function selfSigned(dir: string, name: string, days = 1): void {
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      join(dir, `${name}.key`),
      "-out",
      join(dir, `${name}.pem`),
      "-days",
      String(days),
      "-subj",
      `/CN=${name}`,
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );
}

describe.skipIf(!hasOpenssl)("MtlsAuthenticator over the API", () => {
  let dir: string;
  let sessions: SessionManager;
  let server: ApiServer;
  let allowed: string;
  const pem = (name: string) => readFile(join(dir, `${name}.pem`));
  const key = (name: string) => readFile(join(dir, `${name}.key`));

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-mtls-"));
    for (const name of ["server", "alice", "mallory"]) selfSigned(dir, name);
    allowed = new X509Certificate(await pem("alice")).fingerprint256;
    const fake = FakeProviderSchema.parse({
      id: "fake",
      type: "fake",
      scripts: [{ turns: [[{ type: "text", text: "hi" }]] }],
    });
    sessions = await SessionManager.open({
      databasePath: join(dir, "db.sqlite"),
      models: buildModels([fake], {}),
      defaultModel: { provider: "fake", model: "fake-model" },
      sandboxProvider: new InProcessProvider(join(dir, "workspace")),
      profiles: [SandboxProfileSchema.parse({ name: "base", image: "x", egressPolicy: "none" })],
      workdir: join(dir, "workspace"),
      logger: silentLogger,
    });
    server = await startApiServer({
      sessions,
      authenticator: new MtlsAuthenticator({ allow: [allowed], requireVerifiedChain: false }),
      logger: silentLogger,
      host: "127.0.0.1",
      port: 0,
      tls: { key: await key("server"), cert: await pem("server"), requestClientCert: true },
    });
  });
  afterAll(async () => {
    await server?.close();
    await sessions?.close();
    await rm(dir, { recursive: true, force: true });
  });

  const get = async (client?: string, method = "GET", body?: string) => {
    const url = new URL("/v1/sessions", server.url);
    const options = {
      method,
      ca: await pem("server"),
      headers: body ? { "content-type": "application/json" } : {},
      ...(client ? { cert: await pem(client), key: await key(client) } : {}),
    };
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpsRequest(url, options, (res) => {
        let data = "";
        res.on("data", (c) => {
          data += c;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
      });
      req.on("error", reject);
      req.end(body);
    });
  };

  it("serves HTTPS and accepts the allowlisted certificate as its own principal", async () => {
    expect(server.url).toMatch(/^https:\/\/127\.0\.0\.1:/);
    const created = await get("alice", "POST", JSON.stringify({ profile: "base" }));
    expect(created.status).toBe(201);
    const [record] = await sessions.records();
    expect(record?.owner).toBe(`cert:sha256:${normalizeFingerprint(allowed)}`);
    expect((await get("alice")).status).toBe(200);
  });

  it("refuses a valid certificate that is not on the allowlist, and no certificate", async () => {
    expect((await get("mallory")).status).toBe(401);
    expect((await get()).status).toBe(401);
  });
});

describe("MtlsAuthenticator", () => {
  it("normalizes fingerprints and rejects anything else", () => {
    const hex = "ab".repeat(32);
    expect(normalizeFingerprint(hex.toUpperCase().match(/../g)?.join(":") ?? "")).toBe(hex);
    expect(() => normalizeFingerprint("abc")).toThrow();
    expect(() => new MtlsAuthenticator({ allow: [], requireVerifiedChain: false })).toThrow();
  });

  it("fails closed on an unparseable validity date", async () => {
    const { TLSSocket } = await import("node:tls");
    const { Socket } = await import("node:net");
    const socket = new TLSSocket(new Socket());
    const raw = Buffer.from("cert");
    socket.getPeerCertificate = () =>
      ({ raw, valid_from: "garbage", valid_to: "garbage" }) as never;
    const { createHash } = await import("node:crypto");
    const auth = new MtlsAuthenticator({
      allow: [createHash("sha256").update(raw).digest("hex")],
      requireVerifiedChain: false,
    });
    expect(await auth.authenticate({ socket, headers: {} } as never)).toBeUndefined();
    socket.getPeerCertificate = () =>
      ({
        raw,
        valid_from: "Jan 1 00:00:00 2000 GMT",
        valid_to: "Jan 1 00:00:00 2999 GMT",
      }) as never;
    expect(await auth.authenticate({ socket, headers: {} } as never)).toBeDefined();
    socket.destroy();
  });

  it("refuses plain-HTTP requests", async () => {
    const auth = new MtlsAuthenticator({ allow: ["ab".repeat(32)], requireVerifiedChain: false });
    const request = { socket: {}, headers: {} } as never;
    expect(await auth.authenticate(request)).toBeUndefined();
  });
});
