/**
 * The broker's certificate authority, used to terminate TLS for rules that
 * must inspect requests (method/path filters, credential injection).
 *
 * Security contract:
 * - The CA private key is generated on first run and stored in the broker's
 *   state dir with mode 0600 (the directory is 0700). It never leaves the
 *   broker: the sandbox only receives the CA certificate, which is public.
 * - A sandbox that trusts this CA trusts the broker to impersonate any host.
 *   That is the point (the broker is the sandbox's only way out) and why the
 *   key must stay on the host. Each broker state dir has its own CA.
 * - Leaf certificates are minted only for hosts the broker has decided to
 *   inspect, live at most {@link LEAF_VALIDITY_DAYS} days, and are cached in
 *   memory only.
 *
 * Certificates are built with a small DER encoder (`der.ts`) and signed with
 * Node's crypto, so the package needs no X.509 dependency.
 */
import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  X509Certificate,
} from "node:crypto";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { createSecureContext, type SecureContext } from "node:tls";
import {
  bitString,
  boolean,
  context,
  type Der,
  integer,
  octetString,
  oid,
  sequence,
  set,
  smallInteger,
  time,
  utf8String,
} from "./der.js";

export const CA_KEY_FILE = "ca-key.pem";
export const CA_CERT_FILE = "ca-cert.pem";
const CA_VALIDITY_DAYS = 3650;
export const LEAF_VALIDITY_DAYS = 7;
const DAY_MS = 86_400_000;
/** Leaf certificates are re-minted once they are this close to expiry. */
const LEAF_REFRESH_MS = DAY_MS;

const OID = {
  ecdsaWithSha256: "1.2.840.10045.4.3.2",
  commonName: "2.5.4.3",
  organization: "2.5.4.10",
  basicConstraints: "2.5.29.19",
  keyUsage: "2.5.29.15",
  extKeyUsage: "2.5.29.37",
  subjectAltName: "2.5.29.17",
  subjectKeyIdentifier: "2.5.29.14",
  authorityKeyIdentifier: "2.5.29.35",
  serverAuth: "1.3.6.1.5.5.7.3.1",
};

export interface CertificateAuthorityOptions {
  /** Max leaf certificates kept in memory. Default 1024. */
  maxCachedLeaves?: number;
  /** Clock, for tests. */
  now?: () => Date;
}

export class CertificateAuthority {
  private readonly leaves = new Map<string, { context: SecureContext; refreshAt: number }>();
  /** One key pair for every leaf; the CA key signs each leaf separately. */
  private readonly leafKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
  private readonly leafKeyPem = this.leafKey.privateKey.export({ type: "pkcs8", format: "pem" });
  private readonly caKeyId: Buffer;
  private readonly subject: Der;

  private constructor(
    private readonly caKey: KeyObject,
    /** PEM of the CA certificate. Public: this is what sandboxes trust. */
    readonly certificatePem: string,
    private readonly options: CertificateAuthorityOptions,
  ) {
    const cert = new X509Certificate(certificatePem);
    this.caKeyId = keyIdentifier(cert.publicKey);
    this.subject = caName();
  }

  /**
   * Loads the CA from `stateDir`, generating it on first run. Refuses a key
   * file that group or others can access.
   */
  static async loadOrCreate(
    stateDir: string,
    options: CertificateAuthorityOptions = {},
  ): Promise<CertificateAuthority> {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await chmod(stateDir, 0o700);
    const keyPath = join(stateDir, CA_KEY_FILE);
    const certPath = join(stateDir, CA_CERT_FILE);
    let keyPem: string;
    let certPem: string;
    try {
      const { mode } = await stat(keyPath);
      if (process.platform !== "win32" && (mode & 0o077) !== 0) {
        throw new Error(
          `broker CA key ${keyPath} is accessible by group or others (mode ${(mode & 0o777).toString(8)}); run chmod 600`,
        );
      }
      keyPem = await readFile(keyPath, "utf8");
      certPem = await readFile(certPath, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        // Never silently replace a CA that sandboxes may already trust.
        throw new Error(`broker CA certificate ${certPath} is missing but its key exists`);
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const now = options.now?.() ?? new Date();
      const generated = generateCa(now);
      keyPem = generated.keyPem;
      certPem = generated.certPem;
      // `wx`: never overwrite a key another process created concurrently.
      await writeFile(keyPath, keyPem, { mode: 0o600, flag: "wx" });
      await writeFile(certPath, certPem, { mode: 0o644 });
    }
    return new CertificateAuthority(createPrivateKey(keyPem), certPem, options);
  }

  /** TLS context presenting a certificate for `host` (hostname or IP literal). Cached. */
  contextFor(host: string): SecureContext {
    const now = (this.options.now?.() ?? new Date()).getTime();
    const cached = this.leaves.get(host);
    if (cached && cached.refreshAt > now) {
      // Map order is insertion order: re-insert to keep it most recently used.
      this.leaves.delete(host);
      this.leaves.set(host, cached);
      return cached.context;
    }
    const certPem = this.mintLeaf(host, new Date(now));
    const context = createSecureContext({
      key: this.leafKeyPem,
      cert: certPem,
      minVersion: "TLSv1.2",
    });
    this.leaves.delete(host);
    this.leaves.set(host, {
      context,
      refreshAt: now + LEAF_VALIDITY_DAYS * DAY_MS - LEAF_REFRESH_MS,
    });
    const max = this.options.maxCachedLeaves ?? 1024;
    for (const oldest of this.leaves.keys()) {
      if (this.leaves.size <= max) break;
      this.leaves.delete(oldest);
    }
    return context;
  }

  /** PEM of a leaf certificate for `host`, signed by this CA. Exposed for tests. */
  mintLeaf(host: string, now: Date): string {
    const san = isIP(host)
      ? context(7, false, ipBytes(host))
      : context(2, false, Buffer.from(host, "ascii"));
    const spki = this.leafKey.publicKey.export({ type: "spki", format: "der" });
    const tbs = tbsCertificate({
      issuer: this.subject,
      subject: sequence(rdn(OID.commonName, host)),
      notBefore: new Date(now.getTime() - 60_000),
      notAfter: new Date(now.getTime() + LEAF_VALIDITY_DAYS * DAY_MS),
      spki,
      extensions: [
        extension(OID.basicConstraints, true, sequence()),
        // digitalSignature
        extension(OID.keyUsage, true, bitString(Buffer.from([0x80]))),
        extension(OID.extKeyUsage, false, sequence(oid(OID.serverAuth))),
        extension(OID.subjectAltName, false, sequence(san)),
        extension(
          OID.subjectKeyIdentifier,
          false,
          octetString(keyIdentifier(this.leafKey.publicKey)),
        ),
        extension(OID.authorityKeyIdentifier, false, sequence(context(0, false, this.caKeyId))),
      ],
    });
    return signCertificate(tbs, this.caKey);
  }
}

function generateCa(now: Date): { keyPem: string; certPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const keyId = keyIdentifier(publicKey);
  const tbs = tbsCertificate({
    issuer: caName(),
    subject: caName(),
    notBefore: new Date(now.getTime() - 60_000),
    notAfter: new Date(now.getTime() + CA_VALIDITY_DAYS * DAY_MS),
    spki: publicKey.export({ type: "spki", format: "der" }),
    extensions: [
      // CA, may sign leaves only (pathLenConstraint 0).
      extension(OID.basicConstraints, true, sequence(boolean(true), smallInteger(0))),
      // keyCertSign | cRLSign
      extension(OID.keyUsage, true, bitString(Buffer.from([0x06]))),
      extension(OID.subjectKeyIdentifier, false, octetString(keyId)),
    ],
  });
  return {
    keyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    certPem: signCertificate(tbs, privateKey),
  };
}

function caName(): Der {
  return sequence(
    rdn(OID.organization, "sb-agent-sandboxes"),
    rdn(OID.commonName, "sb-agent-sandboxes egress broker CA"),
  );
}

function rdn(type: string, value: string): Der {
  return set(sequence(oid(type), utf8String(value)));
}

function extension(id: string, critical: boolean, value: Der): Der {
  return sequence(oid(id), ...(critical ? [boolean(true)] : []), octetString(value));
}

interface TbsInput {
  issuer: Der;
  subject: Der;
  notBefore: Date;
  notAfter: Date;
  spki: Buffer;
  extensions: Der[];
}

function tbsCertificate(input: TbsInput): Der {
  // Positive 128-bit serial (RFC 5280 allows up to 20 octets).
  const serial = randomBytes(16);
  serial[0] = (serial[0] ?? 0) & 0x7f;
  return sequence(
    context(0, true, smallInteger(2)), // v3
    integer(serial),
    sequence(oid(OID.ecdsaWithSha256)),
    input.issuer,
    sequence(time(input.notBefore), time(input.notAfter)),
    input.subject,
    input.spki,
    context(3, true, sequence(...input.extensions)),
  );
}

function signCertificate(tbs: Der, key: KeyObject): string {
  const signature = sign("sha256", tbs, { key, dsaEncoding: "der" });
  const der = sequence(tbs, sequence(oid(OID.ecdsaWithSha256)), bitString(signature));
  const b64 = der.toString("base64").replace(/.{64}/g, "$&\n");
  return `-----BEGIN CERTIFICATE-----\n${b64}${b64.endsWith("\n") ? "" : "\n"}-----END CERTIFICATE-----\n`;
}

/** SHA-1 of the subjectPublicKey bits (RFC 5280 4.2.1.2, method 1). */
function keyIdentifier(publicKey: KeyObject): Buffer {
  const spki = publicKey.export({ type: "spki", format: "der" });
  // For P-256 the SPKI ends with the 65-byte uncompressed point.
  return createHash("sha1")
    .update(spki.subarray(spki.length - 65))
    .digest();
}

function ipBytes(ip: string): Buffer {
  if (isIP(ip) === 4) return Buffer.from(ip.split(".").map(Number));
  const [head = "", tail = ""] = ip.split("::");
  const groups = (s: string) => (s ? s.split(":") : []);
  const h = groups(head);
  const t = groups(tail);
  const all = ip.includes("::") ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  return Buffer.concat(all.map((g) => Buffer.from(g.padStart(4, "0"), "hex")));
}
