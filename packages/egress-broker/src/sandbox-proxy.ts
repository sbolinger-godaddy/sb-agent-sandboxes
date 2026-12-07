/**
 * The forward proxy for ONE sandbox. `EgressBroker` creates one per attached
 * sandbox, each on its own listener, so every connection is attributed to a
 * sandbox by the listener it arrived on (and the relay token), never by
 * anything the guest says.
 *
 * - Plain HTTP (absolute-form request target): `decide()` with method and
 *   path, then forwarded. Never carries credentials.
 * - `CONNECT host:port`: `decideConnect()`. `tunnel` checks that the TLS
 *   ClientHello names the same host, then relays bytes opaquely with no TLS
 *   termination. `inspect` terminates TLS with a leaf from the
 *   broker CA, then runs `decide()` on every request in the tunnel, injects
 *   the credential when the matching rule says so, and forwards each request
 *   over a fresh, verified TLS connection.
 * - Every destination is resolved by the broker and checked by the address
 *   guard; the broker connects to the checked address.
 *
 * What the sandbox gets back on refusal is a status line and a short reason
 * (`sb-egress: <reason>`), never anything from its own request.
 */
import { randomBytes } from "node:crypto";
import {
  createServer as createHttpServer,
  type Server as HttpServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer, isIP, type Server, type Socket } from "node:net";
import { pipeline } from "node:stream";
import { TLSSocket } from "node:tls";
import {
  decide,
  decideConnect,
  type EgressDecision,
  type EgressPolicy,
  normalizeEgressHost,
  renderCredential,
} from "@sb-agent-sandboxes/core";
import type { addressGuard } from "./address-guard.js";
import { type AuditRecord, type AuditSink, auditPath } from "./audit.js";
import type { CertificateAuthority } from "./ca.js";
import { MAX_FIRST_RECORD, parseClientHello } from "./client-hello.js";
import { requestHeadersForUpstream, responseHeadersForSandbox } from "./headers.js";
import type { BrokerLimits } from "./limits.js";
import { readPreamble } from "./preamble.js";
import { redactHeaders, SecretScrubber, secretNeedles, zeroNeedles } from "./scrubber.js";
import type { SecretCache } from "./secret-cache.js";
import {
  type Authority,
  formatAuthority,
  hostHeaderMatches,
  parseAbsoluteHttpTarget,
  parseAuthority,
} from "./targets.js";
import { type Dialer, describeUpstreamError, tlsUpstream } from "./upstream.js";

export interface SandboxProxyOptions {
  sandboxId: string;
  policy: EgressPolicy;
  /** `undefined`: no relay preamble required. */
  token: string | undefined;
  ca: CertificateAuthority;
  secrets: SecretCache | undefined;
  audit: AuditSink;
  resolve: ReturnType<typeof addressGuard>;
  dialer: Dialer;
  upstreamCa: string[] | undefined;
  limits: BrokerLimits;
  /** Addresses the broker itself listens on; never a valid destination. */
  isBrokerAddress: (address: string) => boolean;
}

interface Tunnel extends Authority {
  /** Address the guard approved when the tunnel opened; reused for every request in it. */
  address: string;
}

export class SandboxProxy {
  private readonly listener: Server;
  private readonly http: HttpServer;
  private readonly inner: HttpServer;
  private readonly sockets = new Set<Socket>();
  private readonly tunnelOf = new WeakMap<Socket, Tunnel>();
  private openTunnels = 0;

  constructor(private readonly o: SandboxProxyOptions) {
    const serverOptions = {
      maxHeaderSize: o.limits.maxHeaderBytes,
      headersTimeout: o.limits.headersTimeoutMs,
      requestTimeout: o.limits.requestTimeoutMs,
      connectionsCheckingInterval: Math.min(1000, o.limits.headersTimeoutMs),
    };
    this.http = createHttpServer(serverOptions, (req, res) => this.onPlainRequest(req, res));
    this.http.on("connect", (req: IncomingMessage, socket: Socket, head: Buffer) =>
      this.onConnect(req, socket, head),
    );
    this.inner = createHttpServer(serverOptions, (req, res) => this.onTunnelRequest(req, res));
    for (const server of [this.http, this.inner]) {
      // WebSocket and h2c upgrades are not proxied in inspected modes.
      server.on("upgrade", (_req, socket: Socket) =>
        refuseRaw(socket, 501, "upgrade not supported"),
      );
      server.on("clientError", (_error, socket: Socket) => refuseRaw(socket, 400, "bad request"));
      // Connections are handed over with emit("connection"); Node only
      // starts enforcing headersTimeout/requestTimeout once a server has
      // emitted "listening".
      server.emit("listening");
    }
    this.listener = createServer((socket) => this.onSocket(socket));
  }

  listen(host: string, port: number): Promise<{ host: string; port: number }> {
    return new Promise((resolve, reject) => {
      this.listener.once("error", reject);
      this.listener.listen({ host, port, exclusive: true }, () => {
        this.listener.off("error", reject);
        const address = this.listener.address();
        if (address === null || typeof address === "string") {
          reject(new Error("listener has no TCP address"));
          return;
        }
        resolve({ host: address.address, port: address.port });
      });
    });
  }

  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.listener.close(() => resolve()));
    for (const socket of this.sockets) socket.destroy();
    this.http.close();
    this.inner.close();
    await closed;
  }

  private async onSocket(socket: Socket): Promise<void> {
    if (this.sockets.size >= this.o.limits.maxConnectionsPerSandbox) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    if (this.o.token !== undefined) {
      const ok = await readPreamble(socket, this.o.token, this.o.limits.preambleTimeoutMs);
      if (!ok) {
        socket.destroy();
        return;
      }
    }
    this.http.emit("connection", socket);
    socket.resume();
  }

  // ---------------------------------------------------------------- plain HTTP

  private async onPlainRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = parseAbsoluteHttpTarget(req.url ?? "");
    if (!target) {
      this.record(
        { host: "", port: 0, scheme: "http", mode: "http" },
        deny("malformed request target"),
        false,
      );
      return refuse(res, 400, "malformed request target");
    }
    const base = {
      host: target.host,
      port: target.port,
      scheme: "http" as const,
      mode: "http" as const,
    };
    const method = req.method ?? "";
    const decision = decide(this.o.policy, { ...base, method, path: target.path });
    const audit = { ...base, method, path: auditPath(target.path) };
    // decide() already refuses this; checked again so no code path can inject over http.
    if (decision.action === "allow" && decision.inject) {
      this.record(audit, deny("credentials are only injected over https"), false);
      return refuse(res, 403, "credentials are only injected over https");
    }
    if (decision.action === "deny") {
      this.record(audit, decision, false);
      return refuse(res, 403, decision.reason);
    }
    const destination = await this.destination(target.host);
    if (!destination.ok) {
      this.record(audit, deny(destination.reason), false);
      return refuse(res, 403, destination.reason);
    }
    if (!this.bodyWithinLimit(req, res)) {
      this.record(audit, deny("request body too large"), false);
      return;
    }
    this.record(audit, decision, false);
    const headers = requestHeadersForUpstream(req.headers);
    headers.host = formatAuthority(target.host, target.port, 80);
    const upstream = httpRequest({
      method,
      path: target.path,
      headers,
      // No agent: a fresh connection per request through our dialer, never pooled.
      createConnection: () => this.o.dialer(destination.address, target.port),
    });
    this.forward(req, res, upstream, audit, undefined);
  }

  // ---------------------------------------------------------------- CONNECT

  private async onConnect(req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    const authority = parseAuthority(req.url ?? "");
    const base = {
      host: authority?.host ?? "",
      port: authority?.port ?? 0,
      scheme: "https" as const,
      mode: "tunnel" as const,
    };
    if (!authority) {
      this.record(base, deny("malformed CONNECT target"), false);
      return refuseRaw(socket, 400, "malformed CONNECT target");
    }
    const decision = decideConnect(this.o.policy, authority);
    if (decision.action === "deny") {
      this.record(base, decision, false);
      return refuseRaw(socket, 403, decision.reason);
    }
    if (this.openTunnels >= this.o.limits.maxTunnelsPerSandbox) {
      this.record(base, deny("too many open tunnels"), false);
      return refuseRaw(socket, 429, "too many open tunnels");
    }
    const destination = await this.destination(authority.host);
    if (!destination.ok) {
      this.record(base, deny(destination.reason), false);
      return refuseRaw(socket, 403, destination.reason);
    }
    this.openTunnels++;
    socket.once("close", () => this.openTunnels--);
    socket.setTimeout(this.o.limits.tunnelIdleTimeoutMs, () => socket.destroy());

    if (decision.action === "tunnel") {
      this.record(base, { action: "allow", ruleIndex: decision.ruleIndex }, false);
      return this.opaqueTunnel(socket, head, destination.address, authority, base);
    }

    // Inspect: terminate TLS as `authority.host`, then handle each request.
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) socket.unshift(head);
    const tls = new TLSSocket(socket, {
      isServer: true,
      secureContext: this.o.ca.contextFor(authority.host),
      ALPNProtocols: ["http/1.1"],
    });
    tls.on("error", () => socket.destroy());
    this.tunnelOf.set(tls, { ...authority, address: destination.address });
    this.inner.emit("connection", tls);
  }

  /**
   * Relays an allowed tunnel opaquely. The broker first reads the sandbox's
   * TLS ClientHello and checks its server name against the CONNECT host
   * (see `client-hello.ts`); only then does it dial upstream and relay the
   * rest without looking at it.
   */
  private opaqueTunnel(
    socket: Socket,
    head: Buffer,
    address: string,
    authority: Authority,
    audit: Omit<AuditRecord, "time" | "sandboxId" | "decision" | "injected">,
  ): void {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    let hello = head;
    const onData = (chunk: Buffer) => {
      hello = Buffer.concat([hello, chunk]);
      check();
    };
    const check = () => {
      const parsed = parseClientHello(hello);
      if (parsed.status === "incomplete" && hello.length < MAX_FIRST_RECORD) return;
      socket.off("data", onData);
      const reason =
        parsed.status !== "ok"
          ? "tunnel must start with a TLS ClientHello"
          : !serverNameMatches(parsed.serverName, authority.host)
            ? "TLS server name does not match the tunnel"
            : undefined;
      if (reason) {
        this.record(audit, deny(reason), false);
        socket.destroy();
        return;
      }
      socket.pause();
      this.relay(socket, hello, address, authority, audit);
    };
    socket.on("data", onData);
    if (head.length > 0) check();
  }

  private relay(
    socket: Socket,
    hello: Buffer,
    address: string,
    authority: Authority,
    audit: Omit<AuditRecord, "time" | "sandboxId" | "decision" | "injected">,
  ): void {
    const upstream = this.o.dialer(address, authority.port);
    upstream.setTimeout(this.o.limits.upstreamIdleTimeoutMs, () =>
      upstream.destroy(Object.assign(new Error("timeout"), { code: "SB_UPSTREAM_TIMEOUT" })),
    );
    let connected = false;
    upstream.once("connect", () => {
      connected = true;
      upstream.setTimeout(this.o.limits.tunnelIdleTimeoutMs);
      upstream.write(hello);
      pipeline(socket, upstream, socket, () => {
        socket.destroy();
        upstream.destroy();
      });
      socket.resume();
    });
    upstream.once("error", (error: NodeJS.ErrnoException) => {
      if (connected) return;
      // The 200 has been sent, so the sandbox sees a closed connection; the
      // reason goes to the audit log.
      this.record(audit, { action: "error", reason: describeUpstreamError(error) }, false);
      socket.destroy();
    });
  }

  // ---------------------------------------------------------------- inside an inspected tunnel

  private async onTunnelRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const tunnel = this.tunnelOf.get(req.socket);
    if (!tunnel) return refuse(res, 500, "unknown tunnel");
    const method = req.method ?? "";
    const path = req.url ?? "";
    const base = {
      host: tunnel.host,
      port: tunnel.port,
      scheme: "https" as const,
      mode: "inspect" as const,
    };
    const audit = { ...base, method, path: auditPath(path) };
    if (!path.startsWith("/")) {
      this.record(audit, deny("request target must be a path"), false);
      return refuse(res, 400, "request target must be a path");
    }
    // A Host naming anything else would let one allowed tunnel reach other
    // virtual hosts behind the same address (domain fronting).
    if (!hostHeaderMatches(req.headers.host, tunnel)) {
      this.record(audit, deny("Host header does not match the tunnel"), false);
      return refuse(res, 421, "Host header does not match the tunnel");
    }
    const decision = decide(this.o.policy, { ...base, method, path });
    if (decision.action === "deny") {
      this.record(audit, decision, false);
      return refuse(res, 403, decision.reason);
    }
    if (!this.bodyWithinLimit(req, res)) {
      this.record(audit, deny("request body too large"), false);
      return;
    }
    const headers = requestHeadersForUpstream(req.headers);
    headers.host = formatAuthority(tunnel.host, tunnel.port, 443);
    let needles: Buffer[] | undefined;
    if (decision.inject) {
      const injection = decision.inject;
      // Whatever the sandbox sent under this name is replaced, never merged.
      delete headers[injection.header];
      let secret: Uint8Array | undefined;
      try {
        if (!this.o.secrets) throw new Error("no secret backend");
        secret = await this.o.secrets.get(injection.secret);
        const value = renderCredential(injection, secret);
        headers[injection.header] = value;
        needles = secretNeedles(secret, value);
      } catch {
        // The error may name the secret; it never contains its value. Keep
        // even the name out of the sandbox's view.
        this.record(audit, { action: "error", reason: "credential unavailable" }, false);
        return refuse(res, 502, "credential unavailable");
      } finally {
        secret?.fill(0);
      }
      // Keep the body scannable for the scrubber.
      headers["accept-encoding"] = "identity";
    }
    this.record(audit, decision, needles !== undefined);
    const upstream = httpsRequest({
      method,
      path,
      headers,
      // No agent: a fresh connection per request through our dialer, never pooled.
      createConnection: () =>
        tlsUpstream(this.o.dialer(tunnel.address, tunnel.port), tunnel.host, this.o.upstreamCa),
    });
    this.forward(req, res, upstream, audit, needles);
  }

  // ---------------------------------------------------------------- shared

  private forward(
    req: IncomingMessage,
    res: ServerResponse,
    upstream: ReturnType<typeof httpRequest>,
    audit: Omit<AuditRecord, "time" | "sandboxId" | "decision" | "injected">,
    needles: Buffer[] | undefined,
  ): void {
    let failed = false;
    const done = () => {
      if (needles) zeroNeedles(needles);
    };
    const fail = (reason: string) => {
      if (failed) return;
      failed = true;
      this.record(audit, { action: "error", reason }, needles !== undefined);
      upstream.destroy();
      if (!res.headersSent) refuse(res, reason === "request body too large" ? 413 : 502, reason);
      else res.destroy();
      done();
    };
    upstream.setTimeout(this.o.limits.upstreamIdleTimeoutMs, () => fail("upstream timed out"));
    upstream.on("error", (error: NodeJS.ErrnoException) => fail(describeUpstreamError(error)));
    upstream.on("response", (response) => {
      const raw = responseHeadersForSandbox(response.rawHeaders);
      const scrubber = needles ? new SecretScrubber(needles) : undefined;
      const headerRedacted = needles ? redactHeaders(raw, needles) : false;
      res.writeHead(response.statusCode ?? 502, response.statusMessage, raw);
      const finish = (error?: Error | null) => {
        if (error) res.destroy();
        if (scrubber?.found || headerRedacted) {
          this.record(
            audit,
            { action: "error", reason: "upstream echoed the credential; redacted" },
            true,
            true,
          );
        }
        done();
      };
      if (scrubber) pipeline(response, scrubber, res, finish);
      else pipeline(response, res, finish);
    });
    let sent = 0;
    req.on("data", (chunk: Buffer) => {
      sent += chunk.length;
      if (sent > this.o.limits.maxRequestBodyBytes) {
        req.pause();
        fail("request body too large");
      }
    });
    req.on("aborted", () => fail("sandbox aborted the request"));
    req.pipe(upstream);
  }

  /** Rejects a declared oversized body up front. Streaming bodies are counted in `forward`. */
  private bodyWithinLimit(req: IncomingMessage, res: ServerResponse): boolean {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (Number.isFinite(declared) && declared <= this.o.limits.maxRequestBodyBytes) return true;
    refuse(res, 413, "request body too large");
    return false;
  }

  private async destination(host: string) {
    const destination = await this.o.resolve(host);
    if (destination.ok && this.o.isBrokerAddress(destination.address)) {
      return { ok: false as const, reason: "destination is the egress broker" };
    }
    return destination;
  }

  private record(
    fields: Omit<AuditRecord, "time" | "sandboxId" | "decision" | "injected">,
    decision: EgressDecision | { action: "error"; reason: string },
    injected: boolean,
    redacted?: boolean,
  ): void {
    this.o.audit.write({
      time: new Date().toISOString(),
      sandboxId: this.o.sandboxId,
      ...fields,
      decision: decision.action,
      ...(decision.action === "allow"
        ? { ruleIndex: decision.ruleIndex }
        : { reason: decision.reason }),
      injected,
      ...(redacted ? { redacted } : {}),
    });
  }
}

/** SNI must name the CONNECT host; it is absent (RFC 6066) when that host is an IP literal. */
function serverNameMatches(serverName: string | undefined, host: string): boolean {
  if (isIP(host) !== 0) return serverName === undefined;
  return serverName !== undefined && normalizeEgressHost(serverName) === host;
}

function deny(reason: string): EgressDecision {
  return { action: "deny", reason };
}

const STATUS_TEXT: Record<number, string> = {
  400: "Bad Request",
  403: "Forbidden",
  413: "Content Too Large",
  421: "Misdirected Request",
  429: "Too Many Requests",
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
};

function body(reason: string): string {
  return `sb-egress: ${reason}\n`;
}

function refuse(res: ServerResponse, status: number, reason: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const text = body(reason);
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    connection: "close",
  });
  res.end(text);
}

/** Answers on a socket that has not become an HTTP response (CONNECT, client errors). */
function refuseRaw(socket: Socket, status: number, reason: string): void {
  if (socket.destroyed) return;
  const text = body(reason);
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "Error"}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(text)}\r\nconnection: close\r\n\r\n${text}`,
  );
}

/** 32 random bytes, hex. */
export function newToken(): string {
  return randomBytes(32).toString("hex");
}
