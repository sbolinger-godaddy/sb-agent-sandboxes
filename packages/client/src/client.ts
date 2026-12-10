/**
 * A thin client for the control plane's local API. It holds the caller's
 * credentials (`ClientAuth`) and sends them only to the configured loopback
 * URL: the API is reached directly on the host, or through an SSM
 * port-forward that listens on the operator's loopback (docs/aws.md).
 * Used by `sb` and by the desktop app's main process.
 */
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { SessionEvent, SessionSummary } from "@sb-agent-sandboxes/control-plane/client";
import WebSocket from "ws";
import { type ClientAuth, tokenAuth } from "./auth.js";

export class ApiError extends Error {
  override readonly name = "ApiError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface Subscription {
  /** Resolves once the server accepted the subscription. */
  readonly opened: Promise<void>;
  /** Resolves when the socket closes. */
  readonly closed: Promise<void>;
  close(): void;
}

export interface ApiClientOptions {
  /** Fail a request with no response after this long. Default: no limit. */
  timeoutMs?: number;
}

export class ApiClient {
  private readonly auth: ClientAuth;

  /** `auth` is a `ClientAuth`, or an operator token (the `token` scheme). */
  constructor(
    private readonly baseUrl: string,
    auth: ClientAuth | string,
    private readonly options: ApiClientOptions = {},
  ) {
    const url = new URL(baseUrl);
    if (!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
      throw new Error(`refusing to send the API token to non-loopback host ${url.hostname}`);
    }
    this.auth = typeof auth === "string" ? tokenAuth(auth) : auth;
    if (this.auth.tls && url.protocol !== "https:") {
      throw new Error("a client certificate needs an https:// API URL");
    }
  }

  listSessions(): Promise<{ sessions: SessionSummary[] }> {
    return this.request("GET", "/v1/sessions");
  }

  createSession(profile: string): Promise<SessionSummary> {
    return this.request("POST", "/v1/sessions", { profile });
  }

  getSession(id: string): Promise<SessionSummary> {
    return this.request("GET", `/v1/sessions/${encodeURIComponent(id)}`);
  }

  sendMessage(id: string, text: string, requestId?: string): Promise<{ submissionId: string }> {
    return this.request("POST", `/v1/sessions/${encodeURIComponent(id)}/messages`, {
      text,
      ...(requestId ? { requestId } : {}),
    });
  }

  answer(id: string, text: string): Promise<{ ok: true }> {
    return this.request("POST", `/v1/sessions/${encodeURIComponent(id)}/answer`, { text });
  }

  archive(id: string): Promise<SessionSummary> {
    return this.request("POST", `/v1/sessions/${encodeURIComponent(id)}/archive`);
  }

  subscribe(id: string, onEvent: (event: SessionEvent) => void): Subscription {
    const path = `/v1/sessions/${encodeURIComponent(id)}/events`;
    const url = `${this.baseUrl.replace(/^http/, "ws")}${path}`;
    const ws = new WebSocket(url, {
      headers: {},
      ...this.tlsOptions(),
      // Signed per connection attempt, so a SigV4 token is fresh and bound to this path.
      finishRequest: (request) => {
        this.auth.authorization("GET", path).then(
          (authorization) => {
            if (authorization) request.setHeader("authorization", authorization);
            request.end();
          },
          (error: unknown) => request.destroy(error as Error),
        );
      },
    });
    ws.on("message", (data) => {
      let event: SessionEvent;
      try {
        event = JSON.parse(String(data)) as SessionEvent;
      } catch {
        return; // The server sends only JSON; a malformed frame is dropped, not thrown.
      }
      onEvent(event);
    });
    const opened = new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("unexpected-response", (_req, res) =>
        reject(
          new ApiError(res.statusCode ?? 0, "refused", `subscription refused (${res.statusCode})`),
        ),
      );
      ws.once("error", reject);
    });
    const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
    opened.catch(() => {});
    return { opened, closed, close: () => ws.close() };
  }

  private tlsOptions() {
    const tls = this.auth.tls;
    return tls ? { cert: tls.cert, key: tls.key, ...(tls.ca ? { ca: tls.ca } : {}) } : {};
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const authorization = await this.auth.authorization(method, path);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const url = new URL(path, this.baseUrl);
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const { status, text } = await new Promise<{ status: number; text: string }>(
      (resolve, reject) => {
        const req = send(
          url,
          {
            method,
            headers: {
              ...(authorization ? { authorization } : {}),
              ...(payload === undefined
                ? {}
                : {
                    "content-type": "application/json",
                    "content-length": Buffer.byteLength(payload),
                  }),
            },
            ...this.tlsOptions(),
          },
          (res: IncomingMessage) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                text: Buffer.concat(chunks).toString("utf8"),
              }),
            );
            res.on("error", reject);
          },
        );
        req.on("error", reject);
        if (this.options.timeoutMs !== undefined) {
          req.setTimeout(this.options.timeoutMs, () =>
            req.destroy(new Error(`no response from the API within ${this.options.timeoutMs} ms`)),
          );
        }
        req.end(payload);
      },
    );
    let json: { error?: { code: string; message: string } } = {};
    try {
      json = JSON.parse(text);
    } catch {
      // Non-JSON error bodies are reported by status below.
    }
    if (status < 200 || status >= 300) {
      throw new ApiError(
        status,
        json.error?.code ?? "http_error",
        json.error?.message ?? `HTTP ${status}`,
      );
    }
    return json as T;
  }
}
