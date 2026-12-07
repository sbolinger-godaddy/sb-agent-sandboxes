/**
 * Parsing of the destinations a sandbox names: `CONNECT host:port`, an
 * absolute `http://` request target, and the `Host` header inside an
 * inspected tunnel. Everything here is attacker-controlled input; anything
 * unusual is rejected rather than interpreted.
 */
import { isIP } from "node:net";
import { normalizeEgressHost } from "@sb-agent-sandboxes/core";

export interface Authority {
  host: string;
  port: number;
}

const AUTHORITY = /^(\[[0-9A-Fa-f:.]+\]|[^:[\]@/\s]+)(?::(\d{1,5}))?$/;

/** `host[:port]` (IPv6 in brackets). No userinfo. `defaultPort` undefined means the port is required. */
export function parseAuthority(raw: string, defaultPort?: number): Authority | undefined {
  const match = AUTHORITY.exec(raw);
  if (!match) return undefined;
  const port = match[2] === undefined ? defaultPort : Number(match[2]);
  if (port === undefined || port < 1 || port > 65535) return undefined;
  const host = normalizeEgressHost(match[1] ?? "");
  return host === undefined ? undefined : { host, port };
}

/**
 * Splits an absolute-form `http://` request target (RFC 9112 3.2.2). The
 * path is returned verbatim (not normalized) so that what `decide()` checks
 * is exactly what is sent upstream.
 */
export function parseAbsoluteHttpTarget(
  target: string,
): (Authority & { path: string }) | undefined {
  const match = /^http:\/\/([^/?#]*)([^#]*)$/i.exec(target);
  if (!match) return undefined;
  const authority = parseAuthority(match[1] ?? "", 80);
  if (!authority) return undefined;
  const rest = match[2] ?? "";
  const path = rest === "" ? "/" : rest.startsWith("?") ? `/${rest}` : rest;
  return { ...authority, path };
}

/** The `Host` header value for a request to `host:port`. */
export function formatAuthority(host: string, port: number, defaultPort: number): string {
  const name = isIP(host) === 6 ? `[${host}]` : host;
  return port === defaultPort ? name : `${name}:${port}`;
}

/** True when a `Host` header names the tunnel's destination. */
export function hostHeaderMatches(header: string | undefined, target: Authority): boolean {
  if (header === undefined) return false;
  const parsed = parseAuthority(header.trim(), 443);
  return parsed !== undefined && parsed.host === target.host && parsed.port === target.port;
}
