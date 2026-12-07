/**
 * Connections from the broker to the outside world.
 *
 * The broker connects to the exact address its guard approved (never a
 * hostname, so nothing is re-resolved). TLS upstreams are verified the
 * normal way: the certificate chain against the trust store and the
 * certificate name against the hostname the sandbox asked for.
 */
import { connect, isIP, type Socket } from "node:net";
import { rootCertificates, connect as tlsConnect } from "node:tls";

/**
 * Opens a TCP connection to an approved address. Production uses
 * `net.connect`; tests inject one to reach in-process servers. The address
 * has already passed the address guard when this is called.
 */
export type Dialer = (address: string, port: number) => Socket;

export const netDialer: Dialer = (address, port) => connect({ host: address, port });

/** Trust store for upstream TLS: the system roots plus any extra CAs (tests). */
export function upstreamTrust(extra: readonly string[] = []): string[] | undefined {
  return extra.length === 0 ? undefined : [...rootCertificates, ...extra];
}

export function tlsUpstream(socket: Socket, hostname: string, ca: string[] | undefined): Socket {
  return tlsConnect({
    socket,
    // Used for certificate name verification as well as SNI.
    host: hostname,
    ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
    ...(ca ? { ca } : {}),
    ALPNProtocols: ["http/1.1"],
    minVersion: "TLSv1.2",
  });
}

/** Short, safe description of an upstream failure (error codes only, never data). */
export function describeUpstreamError(error: NodeJS.ErrnoException): string {
  const code = error.code ?? "unknown";
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME/.test(code)) {
    return `upstream certificate verification failed (${code})`;
  }
  if (code === "ETIMEDOUT" || code === "SB_UPSTREAM_TIMEOUT") return "upstream timed out";
  if (code === "ECONNREFUSED") return "upstream refused the connection";
  return `upstream connection failed (${code})`;
}
