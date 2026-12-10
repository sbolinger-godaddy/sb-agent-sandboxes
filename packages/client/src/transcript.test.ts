import type { SessionEvent } from "@sb-agent-sandboxes/control-plane/client";
import { describe, expect, it } from "vitest";
import {
  emptyTranscript,
  MAX_TOOL_OUTPUT,
  sanitize,
  type TranscriptAction,
  transcriptReducer,
  trimTranscript,
} from "./transcript.js";

const sessionId = "1";
const run = (...actions: TranscriptAction[]) => actions.reduce(transcriptReducer, emptyTranscript);
type Unsessioned<T> = T extends SessionEvent ? Omit<T, "sessionId"> : never;
const e = (event: Unsessioned<SessionEvent>) => ({ ...event, sessionId }) as SessionEvent;
const strings = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : typeof value === "object" && value !== null
      ? Object.values(value).flatMap(strings)
      : [];

describe("transcriptReducer", () => {
  it("merges deltas into one streaming message, then takes the final text", () => {
    const streaming = run(
      e({ type: "user.message", text: "hi" }),
      e({ type: "assistant.delta", text: "Hel" }),
      e({ type: "assistant.delta", text: "lo" }),
    );
    expect(streaming.items).toMatchObject([
      { kind: "user", text: "hi" },
      { kind: "assistant", text: "Hello", streaming: true },
    ]);
    expect(streaming.running).toBe(true);
    const finished = transcriptReducer(streaming, e({ type: "assistant.message", text: "Hello!" }));
    expect(finished.items[1]).toMatchObject({ text: "Hello!", streaming: false });
    const done = transcriptReducer(finished, e({ type: "done" }));
    expect(done.items.map((i) => i.kind)).toEqual(["user", "assistant", "done"]);
    expect(done.running).toBe(false);
  });

  it("starts a new assistant item after a tool call", () => {
    const t = run(
      e({ type: "assistant.delta", text: "Let me look." }),
      e({ type: "assistant.message", text: "Let me look." }),
      e({ type: "tool.started", callId: "c1", name: "bash", arguments: { command: "ls" } }),
      e({ type: "tool.finished", callId: "c1", name: "bash", isError: false, output: "a\n" }),
      e({ type: "assistant.delta", text: "Found a." }),
    );
    expect(t.items.map((i) => i.kind)).toEqual(["assistant", "tool", "assistant"]);
  });

  it("keys tool calls by callId, streams output, records the result", () => {
    const t = run(
      e({ type: "tool.started", callId: "a", name: "bash", arguments: { command: "x" } }),
      e({ type: "tool.started", callId: "b", name: "read", arguments: { path: "f" } }),
      e({ type: "tool.output", callId: "a", text: "one\n" }),
      e({ type: "tool.output", callId: "b", text: "B" }),
      e({ type: "tool.output", callId: "a", text: "two\n" }),
      e({ type: "tool.finished", callId: "a", name: "bash", isError: true, output: "exit 1" }),
    );
    expect(t.items).toMatchObject([
      {
        kind: "tool",
        callId: "a",
        arguments: '{"command":"x"}',
        output: "one\ntwo\n",
        status: "error",
        result: "exit 1",
      },
      { kind: "tool", callId: "b", output: "B", status: "running" },
    ]);
  });

  it("creates a tool item for output whose start it missed", () => {
    const t = run(e({ type: "tool.output", callId: "z", text: "late" }));
    expect(t.items).toMatchObject([{ kind: "tool", callId: "z", output: "late", id: 1 }]);
    expect(t.nextId).toBe(2);
  });

  it("keeps only the tail of long tool output", () => {
    const t = run(
      e({ type: "tool.started", callId: "a", name: "bash", arguments: {} }),
      e({ type: "tool.output", callId: "a", text: "x".repeat(MAX_TOOL_OUTPUT) }),
      e({ type: "tool.output", callId: "a", text: "END" }),
    );
    const tool = t.items[0];
    expect(tool?.kind === "tool" && tool.output.length).toBe(MAX_TOOL_OUTPUT);
    expect(tool?.kind === "tool" && tool.output.endsWith("END")).toBe(true);
    expect(tool?.kind === "tool" && tool.truncated).toBe(true);
  });

  it("strips control characters from every untrusted string", () => {
    const t = run(
      e({ type: "user.message", text: "a\u001b[2Jb" }),
      e({ type: "assistant.delta", text: "\u001b]0;title\u0007ok" }),
      e({ type: "tool.started", callId: "c", name: "ba\u0007sh", arguments: { x: "\u001b" } }),
      e({ type: "tool.output", callId: "c", text: "\u001b[31mred\n\ttab" }),
      e({ type: "question", question: "which\u0000?" }),
      e({ type: "error", reason: "fail\u001b", message: "m\u009b" }),
    );
    const all = strings(t);
    expect(all.length).toBeGreaterThan(8);
    for (const text of all) expect(sanitize(text)).toBe(text);
    expect(t.items[0]).toMatchObject({ text: "a[2Jb" });
    expect(sanitize("ok\n\tx\u001b")).toBe("ok\n\tx");
  });

  it("shows a question until the run moves on", () => {
    const asked = run(
      e({ type: "user.message", text: "go" }),
      e({ type: "question", question: "Which branch?" }),
    );
    expect(asked.question).toBe("Which branch?");
    expect(asked.items.at(-1)).toMatchObject({ kind: "question", question: "Which branch?" });
    const moved = transcriptReducer(
      asked,
      e({ type: "tool.started", callId: "c", name: "bash", arguments: {} }),
    );
    expect(moved.question).toBeUndefined();
  });

  it("records sandbox.recreated and error, and closes what was open", () => {
    const t = run(
      e({ type: "sandbox.recreated" }),
      e({ type: "tool.started", callId: "c", name: "bash", arguments: {} }),
      e({ type: "assistant.delta", text: "partial" }),
      e({ type: "error", reason: "aborted", message: "stopped" }),
    );
    expect(t.items).toMatchObject([
      { kind: "sandbox.recreated" },
      { kind: "tool", status: "unknown" },
      { kind: "assistant", streaming: false },
      { kind: "error", reason: "aborted", message: "stopped" },
    ]);
    expect(t.running).toBe(false);
  });

  it("marks a gap on resync after a reconnect, and adopts the server's state", () => {
    const before = run(
      e({ type: "user.message", text: "go" }),
      e({ type: "tool.started", callId: "c", name: "bash", arguments: {} }),
    );
    const idle = transcriptReducer(before, { type: "client.resync", busy: false, gap: true });
    expect(idle.items.map((i) => i.kind)).toEqual(["user", "tool", "gap"]);
    expect(idle.items[1]).toMatchObject({ status: "unknown" });
    expect(idle.running).toBe(false);
    const waiting = transcriptReducer(before, {
      type: "client.resync",
      busy: true,
      question: "Sure?",
      gap: true,
    });
    expect(waiting.question).toBe("Sure?");
    expect(waiting.items[1]).toMatchObject({ status: "running" });
    // The first sync of an empty transcript adds no gap.
    expect(
      transcriptReducer(emptyTranscript, { type: "client.resync", busy: false, gap: false }).items,
    ).toEqual([]);
  });

  it("is pure: never mutates the previous state", () => {
    const a = run(e({ type: "assistant.delta", text: "a" }));
    const frozen = JSON.stringify(a);
    transcriptReducer(a, e({ type: "assistant.delta", text: "b" }));
    expect(JSON.stringify(a)).toBe(frozen);
  });
});

describe("trimTranscript", () => {
  it("drops the oldest items to fit, keeping ids", () => {
    const t = run(
      ...Array.from({ length: 50 }, (_, i) => e({ type: "user.message", text: `message ${i}` })),
    );
    const trimmed = trimTranscript(t, 600);
    expect(JSON.stringify(trimmed).length).toBeLessThanOrEqual(600);
    expect(trimmed.items.at(-1)).toEqual(t.items.at(-1));
    expect(trimmed.nextId).toBe(t.nextId);
    expect(trimTranscript(t, 1e9)).toBe(t);
  });
});
