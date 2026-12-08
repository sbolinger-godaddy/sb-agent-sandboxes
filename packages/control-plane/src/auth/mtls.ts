/**
 * `MtlsAuthenticator`: whitelisted TLS client certificates (PLAN.md,
 * security table). The API then serves HTTPS and asks every client for a
 * certificate (`apiTlsOptions`); this authenticator maps the certificate to
 * a principal by its SHA-256 fingerprint.
 *
 * The TLS handshake proves the client holds the certificate's private key
 * (CertificateVerify). With `clientCa`, the chain must also verify against
 * that CA; without it, self-signed certificates are fine because the
 * fingerprint pins the exact certificate. Either way the fingerprint must be
 * on the allowlist and the certificate within its validity period.
 *
 * Security contract: `undefined` for a plain-HTTP request, a missing or
 * unverified certificate, an expired one, or a fingerprint not on the list.
 * Fingerprints are compared in constant time. The principal id is
 * `cert:sha256:<hex>`, safe to log.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { TLSSocket } from "node:tls";
import type { Authenticator, Principal } from "../api/auth.js";

/** `AB:CD:...` or `abcd...` → 64 lowercase hex characters; throws otherwise. */
export function normalizeFingerprint(value: string): string {
  const hex = value.replace(/:/g, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`not a SHA-256 fingerprint: ${value}`);
  return hex;
}

export interface MtlsAuthenticatorOptions {
  /** SHA-256 fingerprints of allowed client certificates, hex with or without colons. */
  allow: readonly string[];
  /** The server verifies client chains against a CA (`apiTlsOptions({ clientCa })`). */
  requireVerifiedChain: boolean;
  now?: () => number;
}

export class MtlsAuthenticator implements Authenticator {
  private readonly allowed: Buffer[];
  private readonly now: () => number;

  constructor(private readonly options: MtlsAuthenticatorOptions) {
    if (options.allow.length === 0) throw new Error("the certificate allowlist is empty");
    this.allowed = options.allow.map((f) => Buffer.from(normalizeFingerprint(f), "hex"));
    this.now = options.now ?? Date.now;
  }

  async authenticate(request: IncomingMessage): Promise<Principal | undefined> {
    const socket = request.socket;
    if (!(socket instanceof TLSSocket)) return undefined;
    if (this.options.requireVerifiedChain && !socket.authorized) return undefined;
    const cert = socket.getPeerCertificate();
    if (!cert?.raw || cert.raw.length === 0) return undefined;
    const now = this.now();
    const from = Date.parse(cert.valid_from);
    const to = Date.parse(cert.valid_to);
    // An unparseable date must fail closed (NaN compares false both ways).
    if (!Number.isFinite(from) || !Number.isFinite(to) || now < from || now > to) return undefined;
    const fingerprint = createHash("sha256").update(cert.raw).digest();
    let allowed = false;
    for (const entry of this.allowed) allowed = timingSafeEqual(fingerprint, entry) || allowed;
    return allowed ? { id: `cert:sha256:${fingerprint.toString("hex")}` } : undefined;
  }
}

/** TLS material for the API server (PEM). */
export interface ApiTlsOptions {
  key: Buffer;
  cert: Buffer;
  /** Ask every client for a certificate (mTLS). */
  requestClientCert: boolean;
  /** Verify client chains against this CA; without it any certificate reaches the authenticator. */
  clientCa?: Buffer;
}
