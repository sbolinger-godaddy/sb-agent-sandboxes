/**
 * `SigV4Authenticator`: whitelisted AWS principals (PLAN.md, security
 * table: "a whitelisted AWS IAM principal (SigV4-signed request)").
 *
 * A server cannot check a SigV4 signature itself: that needs the caller's
 * secret key. The standard way out (as in Vault's and Kubernetes' AWS IAM
 * auth) is a presigned `sts:GetCallerIdentity`. The client presigns that STS
 * request with its own credentials and sends the presigned query string; the
 * server sends the request to STS, and STS, which can check the signature,
 * answers with the caller's ARN. Design and threat model: docs/auth.md.
 *
 * The client sends `Authorization: SB-STS-V1 <nonce>.<base64url(query)>`:
 * 32 random hex characters, and the presigned `Action=GetCallerIdentity&...`
 * query string. The server never takes a host, path or header from the
 * client:
 * - the STS endpoint comes from config, so the server can never be pointed
 *   at another URL (no SSRF, no fake "STS");
 * - the presigned request must sign exactly
 *   `host;x-sb-audience;x-sb-binding;x-sb-nonce`. The server fills those
 *   headers itself: `x-sb-audience` from config (a token for this server
 *   cannot be used against another service that uses the same scheme),
 *   `x-sb-binding` from this request's method and path (a token for
 *   `GET /v1/sessions` cannot authorize `POST .../archive`), and
 *   `x-sb-nonce` from the token, so two requests signed in the same second
 *   get different signatures. If the client signed other values, STS
 *   rejects the signature.
 *
 * Expiry is at most 60 s (`X-Amz-Expires`, with `X-Amz-Date` checked against
 * the clock within `maxClockSkewSeconds`). Each signature is accepted once:
 * a replay cache keyed by the signature holds it until it expires, so a
 * token captured in transit cannot be used again. A signature is reserved
 * while STS checks it (so a concurrent replay is refused) and kept only if
 * STS accepted it, so forged tokens cannot fill the cache. The cache is
 * bounded and STS calls in flight are capped; past either limit the
 * authenticator fails closed.
 *
 * Security contract: returns a principal only for a caller STS identified
 * whose ARN is on the allowlist; everything else is `undefined` (401). The
 * token and STS's response body are never logged; rejections report a fixed
 * reason string through `onReject`.
 */
import type { IncomingMessage } from "node:http";
import type { Authenticator, Principal } from "../api/auth.js";
import { constantTimeEquals, PrincipalAllowlist, parseCallerArn, principalIdOf } from "./arn.js";

/** `Authorization` scheme of the presigned token. */
export const SIGV4_AUTH_SCHEME = "SB-STS-V1";
/** Headers the presigned request must sign, in SigV4's sorted order. */
export const SIGV4_SIGNED_HEADERS = "host;x-sb-audience;x-sb-binding;x-sb-nonce";
export const SIGV4_AUDIENCE_HEADER = "x-sb-audience";
export const SIGV4_BINDING_HEADER = "x-sb-binding";
export const SIGV4_NONCE_HEADER = "x-sb-nonce";
/** Upper bound on `X-Amz-Expires`. */
export const SIGV4_MAX_EXPIRES_SECONDS = 60;
export const DEFAULT_SIGV4_AUDIENCE = "sb-agent-sandboxes";

/** What `x-sb-binding` must say for a request: its method and path, no query. */
export function sigv4Binding(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`;
}

/** The regional STS endpoint for `region` (China regions use `amazonaws.com.cn`). */
export function stsEndpoint(region: string): string {
  return `https://sts.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}`;
}

export type SigV4RejectReason =
  | "missing"
  | "malformed"
  | "wrong_action"
  | "wrong_region"
  | "wrong_signed_headers"
  | "expired"
  | "not_yet_valid"
  | "replayed"
  | "replay_cache_full"
  | "busy"
  | "sts_rejected"
  | "sts_unavailable"
  | "unknown_principal_type"
  | "not_allowed";

export interface SigV4AuthenticatorOptions {
  /** STS region; the token must be signed for it (`X-Amz-Credential` scope). */
  region: string;
  /** Allowed principals: IAM users, IAM roles (any session), or single assumed-role sessions. */
  allow: readonly string[];
  /**
   * What a session belongs to when a role entry admits the caller:
   * `session` (default) binds sessions to the exact assumed-role session
   * ARN, i.e. the person (IAM Identity Center sets the session name to the
   * user's name, stable across logins); `role` shares them among everyone
   * who can assume the role. A caller admitted by its own user or session
   * entry is always bound to that ARN.
   */
  bindTo?: "session" | "role";
  /** Value of `x-sb-audience`. Default `sb-agent-sandboxes`. */
  audience?: string;
  /** Default the regional endpoint; e.g. a VPC endpoint URL. Must be https. */
  stsEndpoint?: string;
  /** Allowed difference between `X-Amz-Date` and this host's clock. Default 30 s. */
  maxClockSkewSeconds?: number;
  /** Replay cache capacity. Default 10 000 (one per accepted request within ~90 s). */
  replayCacheSize?: number;
  /** STS calls in flight at once; more are refused (`busy`). Default 32. */
  maxConcurrentVerifications?: number;
  /** STS request timeout. Default 5 s. */
  timeoutMs?: number;
  /** Called with a fixed reason on every rejection (for logs); never with token contents. */
  onReject?: (reason: SigV4RejectReason) => void;
  /** Test seams. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

const REQUIRED_PARAMS = [
  "Action",
  "Version",
  "X-Amz-Algorithm",
  "X-Amz-Credential",
  "X-Amz-Date",
  "X-Amz-Expires",
  "X-Amz-SignedHeaders",
  "X-Amz-Signature",
] as const;
const OPTIONAL_PARAMS = ["X-Amz-Security-Token"] as const;
const ALLOWED_PARAMS = new Set<string>([...REQUIRED_PARAMS, ...OPTIONAL_PARAMS]);
/** A presigned token is a few KB at most (session tokens are the bulk). */
const MAX_TOKEN_LENGTH = 8 * 1024;
const MAX_STS_RESPONSE = 64 * 1024;

class Reject extends Error {
  constructor(readonly reason: SigV4RejectReason) {
    super(reason);
  }
}

/** `20261207T120000Z` to ms since the epoch. */
function parseAmzDate(value: string): number | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s] = m.map(Number) as number[];
  return Date.UTC(y as number, (mo as number) - 1, d, h, mi, s);
}

export class SigV4Authenticator implements Authenticator {
  private readonly allowlist: PrincipalAllowlist;
  private readonly audience: string;
  private readonly endpoint: URL;
  private readonly skewMs: number;
  private readonly cacheSize: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly now: () => number;
  /** Signature → time after which it is expired anyway. */
  private readonly seen = new Map<string, number>();
  private inFlight = 0;
  private readonly maxInFlight: number;

  constructor(private readonly options: SigV4AuthenticatorOptions) {
    if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(options.region)) {
      throw new Error(`invalid AWS region ${options.region}`);
    }
    this.allowlist = new PrincipalAllowlist(options.allow);
    this.audience = options.audience ?? DEFAULT_SIGV4_AUDIENCE;
    this.endpoint = new URL(options.stsEndpoint ?? stsEndpoint(options.region));
    if (this.endpoint.protocol !== "https:" && !isLoopback(this.endpoint.hostname)) {
      throw new Error("the STS endpoint must use https");
    }
    if (this.endpoint.pathname !== "/" || this.endpoint.search || this.endpoint.hash) {
      throw new Error("the STS endpoint must be a bare origin");
    }
    this.skewMs = (options.maxClockSkewSeconds ?? 30) * 1000;
    this.cacheSize = options.replayCacheSize ?? 10_000;
    this.maxInFlight = options.maxConcurrentVerifications ?? 32;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }

  async authenticate(request: IncomingMessage): Promise<Principal | undefined> {
    try {
      const { query, nonce } = this.validate(request.headers.authorization);
      const signature = query.get("X-Amz-Signature") as string;
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      const binding = sigv4Binding(request.method ?? "GET", path);
      let arn: string;
      if (this.inFlight >= this.maxInFlight) {
        this.seen.delete(signature);
        throw new Reject("busy");
      }
      this.inFlight++;
      try {
        arn = await this.callerArn(query, binding, nonce);
      } catch (error) {
        // Only signatures STS accepted stay in the cache: forged tokens (cheap
        // to make) must not be able to fill it and lock real callers out.
        this.seen.delete(signature);
        throw error;
      } finally {
        this.inFlight--;
      }
      const caller = parseCallerArn(arn);
      if (!caller) throw new Reject("unknown_principal_type");
      const match = this.allowlist.match(caller);
      if (!match) throw new Reject("not_allowed");
      const bindTo = match === "role" ? (this.options.bindTo ?? "session") : "session";
      return { id: principalIdOf(caller, bindTo) };
    } catch (error) {
      if (!(error instanceof Reject)) throw error;
      this.options.onReject?.(error.reason);
      return undefined;
    }
  }

  /** Checks the token's shape, freshness and uniqueness; returns what to replay. */
  private validate(header: string | undefined): { query: URLSearchParams; nonce: string } {
    if (typeof header !== "string") throw new Reject("missing");
    const prefix = `${SIGV4_AUTH_SCHEME} `;
    if (!header.startsWith(prefix)) throw new Reject("missing");
    const token = /^([0-9a-f]{32})\.([A-Za-z0-9_-]+)$/.exec(header.slice(prefix.length));
    if (!token || header.length > MAX_TOKEN_LENGTH) throw new Reject("malformed");
    const nonce = token[1] as string;
    const query = new URLSearchParams(
      Buffer.from(token[2] as string, "base64url").toString("utf8"),
    );
    const keys = [...query.keys()];
    if (new Set(keys).size !== keys.length) throw new Reject("malformed");
    if (keys.some((key) => !ALLOWED_PARAMS.has(key))) throw new Reject("malformed");
    if (REQUIRED_PARAMS.some((key) => !query.has(key))) throw new Reject("malformed");
    const get = (key: string) => query.get(key) as string;

    if (get("Action") !== "GetCallerIdentity" || get("Version") !== "2011-06-15") {
      throw new Reject("wrong_action");
    }
    if (get("X-Amz-Algorithm") !== "AWS4-HMAC-SHA256") throw new Reject("malformed");
    const scope = get("X-Amz-Credential").split("/");
    if (scope.length !== 5 || scope[3] !== "sts" || scope[4] !== "aws4_request") {
      throw new Reject("malformed");
    }
    if (scope[2] !== this.options.region) throw new Reject("wrong_region");
    if (!constantTimeEquals(get("X-Amz-SignedHeaders"), SIGV4_SIGNED_HEADERS)) {
      throw new Reject("wrong_signed_headers");
    }
    const signature = get("X-Amz-Signature");
    if (!/^[0-9a-f]{64}$/.test(signature)) throw new Reject("malformed");

    const signedAt = parseAmzDate(get("X-Amz-Date"));
    const expires = Number(get("X-Amz-Expires"));
    if (signedAt === undefined || !Number.isInteger(expires) || expires < 1) {
      throw new Reject("malformed");
    }
    if (expires > SIGV4_MAX_EXPIRES_SECONDS) throw new Reject("expired");
    if (scope[1] !== get("X-Amz-Date").slice(0, 8)) throw new Reject("malformed");
    const now = this.now();
    if (signedAt > now + this.skewMs) throw new Reject("not_yet_valid");
    const expiresAt = signedAt + expires * 1000;
    if (now > expiresAt + this.skewMs) throw new Reject("expired");

    this.remember(signature, expiresAt + this.skewMs, now);
    return { query, nonce };
  }

  /** Records a signature as used; refuses one already seen. */
  private remember(signature: string, until: number, now: number): void {
    if (this.seen.has(signature)) throw new Reject("replayed");
    if (this.seen.size >= this.cacheSize) {
      for (const [key, expiry] of this.seen) if (expiry < now) this.seen.delete(key);
    }
    if (this.seen.size >= this.cacheSize) throw new Reject("replay_cache_full");
    this.seen.set(signature, until);
  }

  /** Replays the presigned request to the configured STS endpoint; returns the caller's ARN. */
  private async callerArn(query: URLSearchParams, binding: string, nonce: string): Promise<string> {
    const url = new URL(this.endpoint);
    url.search = query.toString();
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          [SIGV4_AUDIENCE_HEADER]: this.audience,
          [SIGV4_BINDING_HEADER]: binding,
          [SIGV4_NONCE_HEADER]: nonce,
          accept: "text/xml",
        },
        redirect: "error",
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 5_000),
      });
    } catch {
      throw new Reject("sts_unavailable");
    }
    const body = await readCapped(response);
    if (response.status === 403 || response.status === 400) throw new Reject("sts_rejected");
    if (!response.ok || body === undefined) throw new Reject("sts_unavailable");
    const arns = [...body.matchAll(/<Arn>([^<]{1,2048})<\/Arn>/g)];
    if (arns.length !== 1 || !body.includes("<GetCallerIdentityResult>")) {
      throw new Reject("sts_unavailable");
    }
    return (arns[0] as RegExpMatchArray)[1] as string;
  }
}

async function readCapped(response: Response): Promise<string | undefined> {
  if (!response.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_STS_RESPONSE) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function isLoopback(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost";
}
