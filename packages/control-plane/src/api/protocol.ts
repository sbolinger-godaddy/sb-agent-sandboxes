/**
 * The local API's wire protocol (documented in docs/control-plane.md).
 *
 * HTTP, JSON bodies, `Authorization: Bearer <token>` on every request:
 *
 *   GET  /v1/sessions                  -> { sessions: SessionSummary[] }
 *   POST /v1/sessions                  { profile }            -> SessionSummary
 *   GET  /v1/sessions/:id              -> SessionSummary
 *   POST /v1/sessions/:id/messages     { text, requestId? }   -> { submissionId }
 *   POST /v1/sessions/:id/answer       { text }               -> { ok: true }
 *   POST /v1/sessions/:id/archive      -> SessionSummary
 *
 * WebSocket `GET /v1/sessions/:id/events` (same bearer token) streams
 * `SessionEvent` JSON text frames, from the moment of subscription. The
 * server never reads client frames except to keep the socket open.
 *
 * Errors: `{ error: { code, message } }` with a 4xx/5xx status.
 */
import { z } from "zod";

export const CreateSessionBodySchema = z.object({ profile: z.string().min(1).max(64) });
export const SendMessageBodySchema = z.object({
  text: z.string().min(1).max(1_000_000),
  /** Idempotency key: resending with the same id does not submit twice. */
  requestId: z.string().min(1).max(128).optional(),
});
export const AnswerBodySchema = z.object({ text: z.string().min(1).max(100_000) });

export type SessionEvent =
  | { type: "user.message"; sessionId: string; text: string }
  /** Streamed text of the response being generated; deltas concatenate. */
  | { type: "assistant.delta"; sessionId: string; text: string }
  /** The text of a finished assistant response. */
  | { type: "assistant.message"; sessionId: string; text: string }
  | {
      type: "tool.started";
      sessionId: string;
      callId: string;
      name: string;
      arguments: Record<string, unknown>;
    }
  /** Running output of a tool call (combined stdout/stderr for bash). */
  | { type: "tool.output"; sessionId: string; callId: string; text: string }
  | {
      type: "tool.finished";
      sessionId: string;
      callId: string;
      name: string;
      isError: boolean;
      output: string;
    }
  /** The agent is waiting for the operator; answer with POST /answer. */
  | { type: "question"; sessionId: string; question: string }
  | { type: "sandbox.recreated"; sessionId: string }
  /** The run answered and the session is idle. */
  | { type: "done"; sessionId: string }
  /** The run ended without an answer (`reason` from Pi Durable's run failure). */
  | { type: "error"; sessionId: string; reason: string; message?: string };

export interface ApiErrorBody {
  error: { code: string; message: string };
}
