/**
 * A session subscription that survives disconnects: it reconnects with
 * exponential backoff and, every time the socket opens, reads the session's
 * current state so the caller can reconcile (`client.resync`). Events
 * missed while disconnected are not recoverable: the server does not
 * replay history.
 */
import type { SessionEvent, SessionSummary } from "@sb-agent-sandboxes/control-plane/client";
import { type ApiClient, ApiError } from "./client.js";

export type WatchState =
  | { state: "connecting"; attempt: number }
  | { state: "open" }
  | { state: "retrying"; inMs: number; error: string }
  /** Gave up: the session is gone or the server refused the credentials. */
  | { state: "stopped"; error: string; status?: number };

export interface WatchHandlers {
  onEvent(event: SessionEvent): void;
  /** After each open, with `GET /v1/sessions/:id`; `reconnected` from the second open on. */
  onSync(session: SessionSummary, reconnected: boolean): void;
  onState(state: WatchState): void;
}

export interface WatchOptions {
  initialDelayMs?: number;
  maxDelayMs?: number;
}

/** Statuses that a retry cannot fix. */
const FATAL = new Set([401, 403, 404]);

export function watchSession(
  client: ApiClient,
  sessionId: string,
  handlers: WatchHandlers,
  options: WatchOptions = {},
): { close(): void } {
  const initial = options.initialDelayMs ?? 500;
  const max = options.maxDelayMs ?? 30_000;
  let closed = false;
  let attempt = 0;
  let opens = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current: { close(): void } | undefined;

  const retry = (error: unknown) => {
    if (closed) return;
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof ApiError && FATAL.has(error.status)) {
      closed = true;
      handlers.onState({ state: "stopped", error: message, status: error.status });
      return;
    }
    const inMs = Math.min(max, initial * 2 ** Math.min(attempt - 1, 16));
    handlers.onState({ state: "retrying", inMs, error: message });
    timer = setTimeout(connect, inMs);
  };

  const connect = () => {
    if (closed) return;
    attempt++;
    handlers.onState({ state: "connecting", attempt });
    const subscription = client.subscribe(sessionId, (event) => {
      if (!closed) handlers.onEvent(event);
    });
    current = subscription;
    subscription.opened.then(
      async () => {
        if (closed) return subscription.close();
        const reconnected = opens > 0;
        opens++;
        try {
          const session = await client.getSession(sessionId);
          if (closed) return;
          attempt = 0;
          handlers.onState({ state: "open" });
          handlers.onSync(session, reconnected);
        } catch (error) {
          subscription.close();
          retry(error);
          return;
        }
        await subscription.closed;
        retry(new Error("event stream closed"));
      },
      (error: unknown) => retry(error),
    );
  };

  connect();
  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      current?.close();
    },
  };
}
