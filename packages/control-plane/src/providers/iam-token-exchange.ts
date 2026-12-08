/**
 * `iam-token-exchange` auth for the `openai-compatible` provider: for LLM
 * gateways that speak chat completions but authenticate callers by AWS
 * principal indirectly. The control plane SigV4-signs an empty `POST` to a
 * token endpoint, gets a short-lived bearer token (usually a JWT) back, and
 * sends that as the OpenAI API key.
 *
 * - Endpoints are tried in order (primary, then fallback regions), each
 *   signed for its own region. Any failure (network, status other than 200
 *   or 201, a body that is not JSON or has no string at `tokenField`) moves
 *   on to the next.
 * - The token is cached in memory for `cacheSeconds`, or until 30 seconds
 *   before its JWT `exp` if that is sooner. The JWT is decoded only for
 *   `exp`; its signature is the gateway's business, not ours.
 * - `tokenRetryFetch` gives the gateway one second chance: a 401 drops the
 *   cached token and replays the request once with a fresh one.
 *
 * Credentials: the AWS default chain (the instance role on the host, or
 * `AWS_PROFILE` locally), optionally exchanged for `assumeRoleArn`
 * (`aws-credentials.ts`).
 *
 * Security contract: the AWS credentials are used only to sign requests to
 * the configured token endpoints, and the token is sent only to the
 * provider's `baseUrl` origin, never across a redirect. Neither the token
 * nor any of its claims is logged, stored or sent to a sandbox; errors carry
 * endpoint hosts and status codes, never response bodies.
 */
import { Sha256 } from "@aws-crypto/sha256-js";
import type { ApiKeyAuth } from "@earendil-works/pi-ai";
import { HttpRequest } from "@smithy/protocol-http";
import { SignatureV4 } from "@smithy/signature-v4";
import type { AwsCredentialIdentityProvider } from "@smithy/types";
import { isLoopback } from "../auth/sigv4.js";
import type { IamTokenExchangeAuthConfig } from "../config.js";
import type { Logger } from "../log.js";
import { type AwsCredentialOptions, awsCredentials } from "./aws-credentials.js";

/** Stop trusting a token this long before its JWT says it expires. */
const EXP_MARGIN_MS = 30_000;
/** Per token endpoint, so a hung primary still leaves time for the fallbacks. */
const ENDPOINT_TIMEOUT_MS = 10_000;
const MAX_TOKEN_RESPONSE = 64 * 1024;
const USER_AGENT = "sb-agent-sandboxes";

export interface IamTokenExchangeDeps {
  /** Names the provider in errors and logs. */
  providerId: string;
  /** Test seam: credentials to sign with. Default `awsCredentials()`. */
  awsCredentials?: (options: AwsCredentialOptions) => AwsCredentialIdentityProvider;
  /** Test seam for token endpoint requests. */
  fetch?: typeof globalThis.fetch;
  /** Test seam for cache expiry. */
  now?: () => number;
  logger?: Logger;
}

/** Where `tokenRetryFetch` gets tokens. */
export interface BearerTokenSource {
  /** The cached token, or a fresh one if none is cached or it expired. */
  token(signal?: AbortSignal): Promise<string>;
  /** The gateway rejected `token`: forget it, if it is still the cached one. */
  invalidate(token: string): void;
}

export type IamTokenExchangeAuth = ApiKeyAuth & BearerTokenSource;

/** pi-ai `ApiKeyAuth` whose key is a token obtained by an IAM-signed exchange. */
export function createIamTokenExchangeAuth(
  config: IamTokenExchangeAuthConfig,
  deps: IamTokenExchangeDeps,
): IamTokenExchangeAuth {
  const { providerId, logger } = deps;
  const now = deps.now ?? Date.now;
  const send = deps.fetch ?? globalThis.fetch;
  const first = config.tokenEndpoints[0];
  if (!first) throw new Error(`provider ${providerId}: no token endpoints`);
  const credentials = (deps.awsCredentials ?? awsCredentials)({
    region: first.region,
    ...(config.assumeRoleArn ? { assumeRoleArn: config.assumeRoleArn } : {}),
  });
  const endpoints = config.tokenEndpoints.map(({ url, region }) => {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && !isLoopback(parsed.hostname)) {
      throw new Error(`provider ${providerId}: token endpoint ${parsed.host} must be https`);
    }
    return {
      url: parsed,
      region,
      signer: new SignatureV4({ service: config.service, region, credentials, sha256: Sha256 }),
    };
  });

  async function requestToken(endpoint: (typeof endpoints)[number]): Promise<string> {
    const { url } = endpoint;
    const query: Record<string, string | string[]> = {};
    for (const key of new Set(url.searchParams.keys())) {
      const values = url.searchParams.getAll(key);
      query[key] = values.length === 1 ? (values[0] as string) : values;
    }
    const signed = await endpoint.signer.sign(
      new HttpRequest({
        method: "POST",
        protocol: url.protocol,
        hostname: url.hostname,
        ...(url.port ? { port: Number(url.port) } : {}),
        path: url.pathname,
        query,
        headers: { host: url.host, accept: "application/json", "user-agent": USER_AGENT },
      }),
      // smithy never signs user-agent by default; the endpoint may require every sent header signed.
      { signableHeaders: new Set(["user-agent"]) },
    );
    const headers = new Headers();
    for (const [name, value] of Object.entries(signed.headers)) {
      if (name !== "host") headers.set(name, value);
    }
    const response = await send(url, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(ENDPOINT_TIMEOUT_MS),
      redirect: "error",
    });
    if (response.status !== 200 && response.status !== 201) {
      await response.body?.cancel();
      throw new Error(`status ${response.status}`);
    }
    const text = await readLimited(response);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error("response is not JSON");
    }
    const token =
      typeof body === "object" && body !== null
        ? (body as Record<string, unknown>)[config.tokenField]
        : undefined;
    if (typeof token !== "string" || token.length === 0) {
      throw new Error(`response has no string ${config.tokenField}`);
    }
    // It becomes an Authorization header value.
    if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("token is not header-safe");
    return token;
  }

  async function exchange(): Promise<string> {
    const failures: string[] = [];
    for (const endpoint of endpoints) {
      try {
        const token = await requestToken(endpoint);
        logger?.info("iam token obtained", {
          provider: providerId,
          endpoint: endpoint.url.host,
          region: endpoint.region,
        });
        return token;
      } catch (error) {
        const reason = errorReason(error);
        failures.push(`${endpoint.url.host}: ${reason}`);
        logger?.warn("iam token endpoint failed", {
          provider: providerId,
          endpoint: endpoint.url.host,
          region: endpoint.region,
          reason,
        });
      }
    }
    throw new Error(
      `provider ${providerId}: no token endpoint issued a token (${failures.join("; ")})`,
    );
  }

  let current: { token: Promise<string>; value?: string; expiresAt: number } | undefined;

  function token(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (!current || now() >= current.expiresAt) {
      // One exchange shared by concurrent callers; a failed one is forgotten.
      const entry: NonNullable<typeof current> = {
        token: exchange().then((value) => {
          entry.value = value;
          const exp = jwtExpiryMs(value);
          entry.expiresAt = Math.min(
            now() + config.cacheSeconds * 1000,
            exp === undefined ? Number.POSITIVE_INFINITY : exp - EXP_MARGIN_MS,
          );
          return value;
        }),
        expiresAt: Number.POSITIVE_INFINITY,
      };
      current = entry;
      entry.token.catch(() => {
        if (current === entry) current = undefined;
      });
    }
    // The exchange is shared, so one caller's abort must not cancel it for the others.
    return abortable(current.token, signal);
  }

  return {
    name: `${providerId} IAM token`,
    token,
    invalidate: (rejected) => {
      if (current?.value === rejected) current = undefined;
    },
    resolve: async ({ signal }) => ({
      auth: { apiKey: await token(signal) },
      source: "aws iam token exchange",
    }),
  };
}

export interface TokenRetryFetchOptions {
  /** Requests may only go to this origin (the configured `baseUrl`'s). */
  origin: string;
  tokens: BearerTokenSource;
  fetch?: typeof globalThis.fetch;
}

/**
 * A `fetch` for pi-ai's OpenAI client that sends the bearer token pi-ai set
 * and, if the gateway answers 401, invalidates that token and replays the
 * request once with a fresh one (the body is buffered for the replay).
 */
export function tokenRetryFetch(options: TokenRetryFetchOptions): typeof globalThis.fetch {
  const send = options.fetch ?? globalThis.fetch;
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== options.origin) {
      throw new Error(`refusing to send a token to ${url.origin}: not the configured gateway`);
    }
    const body = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined;
    const attempt = (headers: Headers) =>
      send(url, {
        method: request.method,
        headers,
        ...(body ? { body } : {}),
        signal: request.signal,
        redirect: "error",
      });
    const response = await attempt(request.headers);
    if (response.status !== 401) return response;
    const used = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (used === undefined) return response;
    await response.body?.cancel();
    options.tokens.invalidate(used);
    const headers = new Headers(request.headers);
    headers.set("authorization", `Bearer ${await options.tokens.token(request.signal)}`);
    return attempt(headers);
  };
}

/** The JWT `exp` claim in milliseconds, if `token` is a JWT with one. Unverified. */
export function jwtExpiryMs(token: string): number | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const exp = typeof claims === "object" && claims !== null ? Reflect.get(claims, "exp") : null;
    return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

function errorReason(error: unknown): string {
  if (!(error instanceof Error)) return "failed";
  if (error.name === "TimeoutError") return "timed out";
  // fetch's own errors say only "fetch failed"; the cause has the code (ECONNREFUSED, ...).
  const cause = error.cause;
  if (cause instanceof Error && "code" in cause && typeof cause.code === "string") {
    return `${error.message} (${cause.code})`;
  }
  return error.message;
}

async function readLimited(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_TOKEN_RESPONSE) throw new Error("response too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
