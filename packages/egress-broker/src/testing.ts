/**
 * Test helpers (`@sb-agent-sandboxes/egress-broker/testing`). Not for
 * production use.
 *
 * `startFakeUpstream` is an HTTPS server with its own throwaway CA, trusted
 * only by whoever passes `upstream.caPem` explicitly (the broker's
 * `extraUpstreamCa` in tests). It records every request it receives.
 */
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { createServer, type Server } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CertificateAuthority } from "./ca.js";

export interface ReceivedRequest {
  host: string | undefined;
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface FakeUpstream {
  readonly port: number;
  /** PEM of the CA that signed the upstream's certificates. */
  readonly caPem: string;
  readonly received: ReceivedRequest[];
  close(): Promise<void>;
}

/**
 * Routes: any path ending in `/echo-headers` answers with the request
 * headers as JSON (and the `authorization` header echoed back as
 * `x-echo-authorization`), playing a server that leaks what it was sent;
 * anything else answers `hello from <host> <method> <path>`.
 */
export async function startFakeUpstream(host = "127.0.0.1"): Promise<FakeUpstream> {
  const dir = await mkdtemp(join(tmpdir(), "sb-fake-upstream-"));
  const ca = await CertificateAuthority.loadOrCreate(dir);
  const received: ReceivedRequest[] = [];
  const server: Server = createServer(
    { SNICallback: (name, cb) => cb(null, ca.contextFor(name)) },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push({
          host: req.headers.host,
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        if (req.url?.endsWith("/echo-headers")) {
          const auth = req.headers.authorization;
          res.writeHead(200, {
            "content-type": "application/json",
            ...(auth ? { "x-echo-authorization": auth } : {}),
          });
          res.end(JSON.stringify(req.headers));
          return;
        }
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`hello from ${req.headers.host} ${req.method} ${req.url}`);
      });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    caPem: ca.certificatePem,
    received,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}
