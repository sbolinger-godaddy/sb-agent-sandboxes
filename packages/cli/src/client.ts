/**
 * A thin client for the control plane's local API. It holds the operator's
 * bearer token and sends it only to the configured loopback URL.
 */
import type { SessionEvent, SessionSummary } from "@sb-agent-sandboxes/control-plane";
import WebSocket from "ws";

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

export class ApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {
    const url = new URL(baseUrl);
    if (!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
      throw new Error(`refusing to send the API token to non-loopback host ${url.hostname}`);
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
    const url = `${this.baseUrl.replace(/^http/, "ws")}/v1/sessions/${encodeURIComponent(id)}/events`;
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.token}` } });
    ws.on("message", (data) => onEvent(JSON.parse(String(data)) as SessionEvent));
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

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await response.json().catch(() => ({}))) as {
      error?: { code: string; message: string };
    };
    if (!response.ok) {
      throw new ApiError(
        response.status,
        json.error?.code ?? "http_error",
        json.error?.message ?? `HTTP ${response.status}`,
      );
    }
    return json as T;
  }
}
