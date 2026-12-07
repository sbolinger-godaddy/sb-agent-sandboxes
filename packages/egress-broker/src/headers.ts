/**
 * Header hygiene between the sandbox and upstream servers.
 *
 * Removed in both directions: hop-by-hop headers (RFC 9110 7.6.1), any
 * header the `Connection` header names, and every `Proxy-*` header, so the
 * sandbox can neither authenticate to nor steer anything past the broker.
 * `Expect` is dropped too: the broker answers `100-continue` itself.
 */
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "expect",
]);

function connectionTokens(value: string | string[] | undefined): Set<string> {
  const joined = Array.isArray(value) ? value.join(",") : (value ?? "");
  return new Set(
    joined
      .split(",")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean),
  );
}

function dropped(name: string, named: Set<string>): boolean {
  return HOP_BY_HOP.has(name) || named.has(name) || name.startsWith("proxy-");
}

/** Request headers safe to send upstream. Keys are lowercase (Node's parsed form). */
export function requestHeadersForUpstream(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const named = connectionTokens(headers.connection);
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !dropped(name, named)) out[name] = value;
  }
  return out;
}

/** Response headers safe to return to the sandbox, as a flat raw `[name, value, ...]` list. */
export function responseHeadersForSandbox(rawHeaders: readonly string[]): string[] {
  const connection: string[] = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() === "connection") connection.push(rawHeaders[i + 1] ?? "");
  }
  const named = connectionTokens(connection);
  const out: string[] = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i] ?? "";
    if (!dropped(name.toLowerCase(), named)) out.push(name, rawHeaders[i + 1] ?? "");
  }
  return out;
}
