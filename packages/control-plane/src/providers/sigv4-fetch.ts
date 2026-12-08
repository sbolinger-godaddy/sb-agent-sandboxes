/**
 * A `fetch` that signs every request with SigV4, for pi-ai APIs that take a
 * custom `fetch` (the OpenAI-compatible one). Any `Authorization` header the
 * API client set (pi-ai's OpenAI client always sets a bearer placeholder) is
 * removed first, so the signature is the only credential sent.
 */
import { Sha256 } from "@aws-crypto/sha256-js";
import { HttpRequest } from "@smithy/protocol-http";
import { SignatureV4 } from "@smithy/signature-v4";
import type { AwsCredentialIdentityProvider } from "@smithy/types";

export interface SigningFetchOptions {
  region: string;
  /** SigV4 service name the gateway verifies, e.g. `execute-api`. */
  service: string;
  credentials: AwsCredentialIdentityProvider;
  /** Requests may only go to this origin (the configured `baseUrl`'s). */
  origin: string;
  fetch?: typeof globalThis.fetch;
}

/** Headers that hop-by-hop proxies or fetch itself may rewrite; never signed. */
const UNSIGNED = new Set(["authorization", "connection", "content-length", "user-agent"]);

export function sigv4Fetch(options: SigningFetchOptions): typeof globalThis.fetch {
  const signer = new SignatureV4({
    service: options.service,
    region: options.region,
    credentials: options.credentials,
    sha256: Sha256,
  });
  const send = options.fetch ?? globalThis.fetch;
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== options.origin) {
      throw new Error(`refusing to sign a request for ${url.origin}: not the configured gateway`);
    }
    const body = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined;
    const headers: Record<string, string> = { host: url.host };
    request.headers.forEach((value, name) => {
      if (!UNSIGNED.has(name)) headers[name] = value;
    });
    const query: Record<string, string | string[]> = {};
    for (const key of new Set(url.searchParams.keys())) {
      const values = url.searchParams.getAll(key);
      query[key] = values.length === 1 ? (values[0] as string) : values;
    }
    const signed = await signer.sign(
      new HttpRequest({
        method: request.method,
        protocol: url.protocol,
        hostname: url.hostname,
        ...(url.port ? { port: Number(url.port) } : {}),
        path: url.pathname,
        query,
        headers,
        ...(body ? { body } : {}),
      }),
    );
    const outgoing = new Headers();
    for (const [name, value] of Object.entries(signed.headers)) {
      if (name !== "host") outgoing.set(name, value);
    }
    return send(url, {
      method: request.method,
      headers: outgoing,
      ...(body ? { body } : {}),
      signal: request.signal,
      redirect: "error",
    });
  };
}
