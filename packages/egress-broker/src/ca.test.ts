import { X509Certificate } from "node:crypto";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:tls";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CA_CERT_FILE, CA_KEY_FILE, CertificateAuthority } from "./ca.js";

describe("CertificateAuthority", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-ca-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("generates a CA once, key 0600, and reloads the same one", async () => {
    const ca = await CertificateAuthority.loadOrCreate(join(dir, "state"));
    expect((await stat(join(dir, "state", CA_KEY_FILE))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "state"))).mode & 0o777).toBe(0o700);
    const again = await CertificateAuthority.loadOrCreate(join(dir, "state"));
    expect(again.certificatePem).toBe(ca.certificatePem);

    const cert = new X509Certificate(ca.certificatePem);
    expect(cert.ca).toBe(true);
    expect(cert.checkIssued(cert)).toBe(true);
    expect(ca.certificatePem).not.toContain("PRIVATE KEY");
  });

  it("refuses a CA key readable by others", async () => {
    await CertificateAuthority.loadOrCreate(dir);
    await chmod(join(dir, CA_KEY_FILE), 0o644);
    await expect(CertificateAuthority.loadOrCreate(dir)).rejects.toThrow(/chmod 600/);
  });

  it("refuses to replace a key whose certificate is missing", async () => {
    await CertificateAuthority.loadOrCreate(dir);
    await rm(join(dir, CA_CERT_FILE));
    await expect(CertificateAuthority.loadOrCreate(dir)).rejects.toThrow(/missing but its key/);
  });

  it.each(["git.example.test", "10.1.2.3", "fd12::5"])(
    "mints a verifiable leaf for %s",
    async (host) => {
      const ca = await CertificateAuthority.loadOrCreate(dir);
      const leaf = new X509Certificate(ca.mintLeaf(host, new Date()));
      const root = new X509Certificate(ca.certificatePem);
      expect(leaf.verify(root.publicKey)).toBe(true);
      expect(leaf.checkIssued(root)).toBe(true);
      expect(leaf.ca).toBe(false);
      expect(leaf.checkHost(host) ?? leaf.checkIP(host)).toBe(host);
    },
  );

  it("serves leaves that a TLS client trusting only the CA accepts", async () => {
    const ca = await CertificateAuthority.loadOrCreate(dir);
    const server = createServer(
      { SNICallback: (name, cb) => cb(null, ca.contextFor(name)) },
      (_, res) => res.end("ok"),
    );
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      const authorized = await new Promise<boolean>((resolve, reject) => {
        const socket = connect(
          { port, host: "127.0.0.1", servername: "git.example.test", ca: ca.certificatePem },
          () => {
            resolve(socket.authorized);
            socket.end();
          },
        );
        socket.on("error", reject);
      });
      expect(authorized).toBe(true);
    } finally {
      server.close();
    }
  });

  it("caches leaves and bounds the cache", async () => {
    const ca = await CertificateAuthority.loadOrCreate(dir, { maxCachedLeaves: 2 });
    const a = ca.contextFor("a.test");
    expect(ca.contextFor("a.test")).toBe(a);
    ca.contextFor("b.test");
    ca.contextFor("c.test");
    expect(ca.contextFor("a.test")).not.toBe(a);
  });
});
