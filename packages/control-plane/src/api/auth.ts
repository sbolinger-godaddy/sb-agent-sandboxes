/**
 * Authentication for the local API.
 *
 * Security contract: every HTTP request and WebSocket upgrade passes through
 * exactly one `Authenticator` before any session is looked up. An
 * implementation returns a principal only for a caller it has positively
 * identified; anything else (missing, malformed, or wrong credentials) is
 * `undefined` and the request is refused with 401 before its body is read.
 * Implementations must compare credentials in constant time and must never
 * log them.
 *
 * Implementations: `BearerTokenAuthenticator` (one local operator token,
 * this file), `SigV4Authenticator` (whitelisted AWS principals, `sigv4.ts`)
 * and `MtlsAuthenticator` (whitelisted client certificates, `mtls.ts`).
 * Sessions are bound to the principal that created them (`Principal.id`).
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { dirname } from "node:path";

export interface Principal {
  /**
   * Stable identifier of the caller, safe to log, and the owner recorded on
   * every session it creates. Two requests with the same `id` are the same
   * caller; implementations must derive it only from verified credentials.
   */
  readonly id: string;
}

export interface Authenticator {
  authenticate(request: IncomingMessage): Promise<Principal | undefined>;
}

/** Accepts `Authorization: Bearer <token>` for one shared operator token. */
export class BearerTokenAuthenticator implements Authenticator {
  private readonly expected: Buffer;

  constructor(token: string) {
    if (token.length < 32) throw new Error("API token must be at least 32 characters");
    this.expected = Buffer.from(token, "utf8");
  }

  async authenticate(request: IncomingMessage): Promise<Principal | undefined> {
    const header = request.headers.authorization;
    const match = typeof header === "string" ? /^Bearer ([^\s]+)$/.exec(header) : null;
    if (!match) return undefined;
    const presented = Buffer.from(match[1] as string, "utf8");
    if (presented.length !== this.expected.length) return undefined;
    return timingSafeEqual(presented, this.expected) ? { id: "operator" } : undefined;
  }
}

/**
 * Reads the API token at `path`, creating it (32 random bytes, hex, mode
 * 0600) on first run. Refuses a token file that group or others can read.
 */
export async function loadOrCreateToken(path: string): Promise<string> {
  try {
    const { mode } = await stat(path);
    if (process.platform !== "win32" && (mode & 0o077) !== 0) {
      throw new Error(
        `API token file ${path} is accessible by group or others (mode ${(mode & 0o777).toString(8)}); run chmod 600`,
      );
    }
    const token = (await readFile(path, "utf8")).trim();
    if (token.length < 32) throw new Error(`API token file ${path} is too short`);
    return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  // `wx`: never overwrite a token another process created meanwhile.
  await writeFile(path, `${token}\n`, { mode: 0o600, flag: "wx" });
  await chmod(path, 0o600);
  return token;
}
