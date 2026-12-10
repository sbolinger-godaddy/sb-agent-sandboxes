/**
 * A transcript model built from a session's events, for clients that show
 * a conversation (the desktop app). Pure and dependency-free, so it runs in
 * a browser renderer as well as in Node.
 *
 * The server does not replay history: a subscriber sees events from the
 * moment it subscribes. A client that wants the earlier transcript keeps it
 * itself and folds new events into it. After a reconnect, `client.resync`
 * marks the gap and reconciles open items with the session's current state.
 *
 * Trust: every string in a transcript can come from the model or the
 * sandbox. It is stored with control characters stripped (`sanitize`) and
 * must still be rendered as plain text, never as HTML or markdown.
 */
import type { SessionEvent } from "@sb-agent-sandboxes/control-plane/client";

/**
 * Strips control characters other than newline and tab, so untrusted text
 * cannot drive a terminal (escape sequences, title changes, cursor
 * movement) or hide content.
 */
export function sanitize(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

/** Running output kept per tool call: the tail, like the server's live slot. */
export const MAX_TOOL_OUTPUT = 64 * 1024;

export type ToolStatus = "running" | "ok" | "error" | "unknown";

export type TranscriptItem =
  | { kind: "user"; id: number; text: string }
  | { kind: "assistant"; id: number; text: string; streaming: boolean }
  | {
      kind: "tool";
      id: number;
      callId: string;
      name: string;
      /** JSON of the call's arguments, sanitized. */
      arguments: string;
      /** Streamed output (tail of at most `MAX_TOOL_OUTPUT` characters). */
      output: string;
      truncated: boolean;
      status: ToolStatus;
      /** The result as the model saw it, once finished. */
      result?: string;
    }
  | { kind: "question"; id: number; question: string }
  | { kind: "sandbox.recreated"; id: number }
  | { kind: "done"; id: number }
  | { kind: "error"; id: number; reason: string; message?: string }
  /** The client was disconnected: events in between may be missing. */
  | { kind: "gap"; id: number };

export interface Transcript {
  items: TranscriptItem[];
  nextId: number;
  /** The open question, until the run moves on. */
  question?: string;
  /** A run is in progress, as far as the events tell. */
  running: boolean;
}

/** Client-side actions, besides the server's events. */
export type ClientAction = {
  /**
   * After a subscription opens, with the session's current state
   * (`GET /v1/sessions/:id`). `gap` is set after a reconnect: events in
   * between were missed.
   */
  type: "client.resync";
  busy: boolean;
  question?: string;
  gap: boolean;
};

export type TranscriptAction = SessionEvent | ClientAction;

export const emptyTranscript: Transcript = { items: [], nextId: 1, running: false };

export function transcriptReducer(state: Transcript, action: TranscriptAction): Transcript {
  const next = reduce(state, action);
  if (action.type === "question" || action.type === "client.resync" || next.question === undefined)
    return next;
  // Any other event means the run moved past the question (answered, or ended).
  const { question: _answered, ...rest } = next;
  return rest;
}

function reduce(state: Transcript, action: TranscriptAction): Transcript {
  switch (action.type) {
    case "user.message":
      return {
        ...push(closeAssistant(state), { kind: "user", text: sanitize(action.text) }),
        running: true,
      };
    case "assistant.delta": {
      const open = openAssistant(state);
      if (open) {
        return {
          ...replace(state, open.id, { ...open, text: open.text + sanitize(action.text) }),
          running: true,
        };
      }
      return {
        ...push(state, { kind: "assistant", text: sanitize(action.text), streaming: true }),
        running: true,
      };
    }
    case "assistant.message": {
      // The finished text is authoritative; it replaces what the deltas built.
      const text = sanitize(action.text);
      const open = openAssistant(state);
      if (open) return replace(state, open.id, { ...open, text, streaming: false });
      return push(state, { kind: "assistant", text, streaming: false });
    }
    case "tool.started": {
      const args = sanitize(safeJson(action.arguments));
      const existing = findTool(state, action.callId);
      if (existing) {
        return replace(state, existing.id, {
          ...existing,
          name: sanitize(action.name),
          arguments: args,
        });
      }
      return {
        ...push(state, {
          kind: "tool",
          callId: action.callId,
          name: sanitize(action.name),
          arguments: args,
          output: "",
          truncated: false,
          status: "running",
        }),
        running: true,
      };
    }
    case "tool.output": {
      // A subscription that opens mid-call sees output before (without) `tool.started`.
      const tool = findTool(state, action.callId) ?? placeholderTool(action.callId);
      const combined = tool.output + sanitize(action.text);
      const truncated = tool.truncated || combined.length > MAX_TOOL_OUTPUT;
      const output =
        combined.length > MAX_TOOL_OUTPUT ? combined.slice(-MAX_TOOL_OUTPUT) : combined;
      const updated = { ...tool, output, truncated };
      return tool.id === 0 ? push(state, withoutId(updated)) : replace(state, tool.id, updated);
    }
    case "tool.finished": {
      const tool = findTool(state, action.callId) ?? placeholderTool(action.callId);
      const output = sanitize(action.output);
      const updated = {
        ...tool,
        name: sanitize(action.name),
        status: action.isError ? ("error" as const) : ("ok" as const),
        result: output.length > MAX_TOOL_OUTPUT ? output.slice(-MAX_TOOL_OUTPUT) : output,
      };
      return tool.id === 0 ? push(state, withoutId(updated)) : replace(state, tool.id, updated);
    }
    case "question": {
      const question = sanitize(action.question);
      return { ...push(closeAssistant(state), { kind: "question", question }), question };
    }
    case "sandbox.recreated":
      return push(state, { kind: "sandbox.recreated" });
    case "done":
      return { ...push(closeOpen(state, "ok"), { kind: "done" }), running: false };
    case "error":
      return {
        ...push(closeOpen(state, "unknown"), {
          kind: "error",
          reason: sanitize(action.reason),
          ...(action.message !== undefined ? { message: sanitize(action.message) } : {}),
        }),
        running: false,
      };
    case "client.resync": {
      // Missed events cannot be recovered; mark the gap. If the run ended
      // meanwhile, nothing still open will ever finish.
      const closed = action.busy ? state : closeOpen(state, "unknown");
      const base = action.gap && state.items.length > 0 ? push(closed, { kind: "gap" }) : closed;
      const { question: _old, ...rest } = base;
      return {
        ...rest,
        running: action.busy,
        ...(action.question !== undefined ? { question: sanitize(action.question) } : {}),
      };
    }
  }
}

type NewItem = TranscriptItem extends infer T
  ? T extends { id: number }
    ? Omit<T, "id">
    : never
  : never;

function push(state: Transcript, item: NewItem): Transcript {
  return {
    ...state,
    items: [...state.items, { ...item, id: state.nextId } as TranscriptItem],
    nextId: state.nextId + 1,
  };
}

function replace(state: Transcript, id: number, item: TranscriptItem): Transcript {
  return { ...state, items: state.items.map((existing) => (existing.id === id ? item : existing)) };
}

function openAssistant(
  state: Transcript,
): Extract<TranscriptItem, { kind: "assistant" }> | undefined {
  for (let i = state.items.length - 1; i >= 0; i--) {
    const item = state.items[i];
    if (item?.kind === "assistant" && item.streaming) return item;
    if (item?.kind === "user") return undefined;
  }
  return undefined;
}

function closeAssistant(state: Transcript): Transcript {
  const open = openAssistant(state);
  return open ? replace(state, open.id, { ...open, streaming: false }) : state;
}

/** Ends streaming text, and gives running tool calls `status`. */
function closeOpen(state: Transcript, status: ToolStatus): Transcript {
  const items = state.items.map((item) => {
    if (item.kind === "assistant" && item.streaming) return { ...item, streaming: false };
    if (item.kind === "tool" && item.status === "running") return { ...item, status };
    return item;
  });
  return { ...state, items };
}

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

function findTool(state: Transcript, callId: string): ToolItem | undefined {
  for (let i = state.items.length - 1; i >= 0; i--) {
    const item = state.items[i];
    if (item?.kind === "tool" && item.callId === callId) return item;
  }
  return undefined;
}

/** A tool call whose start was missed; `id: 0` until it is pushed. */
function placeholderTool(callId: string): ToolItem {
  return {
    kind: "tool",
    id: 0,
    callId,
    name: "tool",
    arguments: "",
    output: "",
    truncated: false,
    status: "running",
  };
}

function withoutId(item: ToolItem): NewItem {
  const { id: _id, ...rest } = item;
  return rest;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/**
 * Drops the oldest items until the transcript's JSON is at most `maxBytes`
 * (UTF-16 code units, close enough for a cache bound). Keeps at least the
 * last item.
 */
export function trimTranscript(state: Transcript, maxBytes: number): Transcript {
  let items = state.items;
  let size = JSON.stringify(state).length;
  if (size <= maxBytes) return state;
  let drop = 0;
  while (size > maxBytes && drop < items.length - 1) {
    size -= JSON.stringify(items[drop]).length + 1;
    drop++;
  }
  items = items.slice(drop);
  return { ...state, items };
}
