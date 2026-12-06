import type { ConversationView, EntryRecord, LiveState } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { EventTranslator } from "./events.js";
import type { SessionEvent } from "./protocol.js";

const view = (entries: EntryRecord[], live?: LiveState): ConversationView =>
  ({
    conversation: { id: 2 },
    entries,
    docs: live ? { "pi.live": live } : {},
  }) as unknown as ConversationView;

const assistantEntry = (id: number, text: string): EntryRecord =>
  ({
    id,
    conversationId: 2,
    kind: "pi.assistant",
    model: [{ role: "assistant", content: [{ type: "text", text }] }],
  }) as unknown as EntryRecord;

const partial = (text: string): LiveState =>
  ({
    run: { taskId: 1, inputs: [], turns: 0 },
    generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text }] } },
  }) as unknown as LiveState;

describe("EventTranslator", () => {
  it("streams deltas that always add up to the final message", () => {
    const events: SessionEvent[] = [];
    const t = new EventTranslator("2", (e) => events.push(e));
    t.start(view([]));
    t.next(view([], partial("Hel")));
    t.next(view([], partial("Hello, wo")));
    t.next(view([assistantEntry(5, "Hello, world")]));
    const deltas = events.flatMap((e) => (e.type === "assistant.delta" ? [e.text] : []));
    expect(deltas.join("")).toBe("Hello, world");
    expect(events.at(-2)).toEqual({
      type: "assistant.message",
      sessionId: "2",
      text: "Hello, world",
    });
    expect(events.at(-1)).toEqual({ type: "done", sessionId: "2" });
  });

  it("sends the whole text as a delta when nothing streamed", () => {
    const events: SessionEvent[] = [];
    const t = new EventTranslator("2", (e) => events.push(e));
    t.start(view([]));
    t.next(view([assistantEntry(5, "All at once")]));
    expect(events).toEqual([
      { type: "assistant.delta", sessionId: "2", text: "All at once" },
      { type: "assistant.message", sessionId: "2", text: "All at once" },
    ]);
  });

  it("reports only entries after the subscription started", () => {
    const events: SessionEvent[] = [];
    const t = new EventTranslator("2", (e) => events.push(e));
    t.start(view([assistantEntry(5, "old")]));
    t.next(view([assistantEntry(5, "old"), assistantEntry(6, "new")]));
    expect(events.filter((e) => e.type === "assistant.message")).toEqual([
      { type: "assistant.message", sessionId: "2", text: "new" },
    ]);
  });

  it("reports a run that ended without an answer as an error", () => {
    const events: SessionEvent[] = [];
    const t = new EventTranslator("2", (e) => events.push(e));
    t.start(view([], partial("")));
    t.next(
      view([], {
        runFailure: { taskId: 1, inputs: [], reason: "model_error", detail: "boom" },
      } as unknown as LiveState),
    );
    expect(events).toEqual([
      { type: "error", sessionId: "2", reason: "model_error", message: "boom" },
    ]);
  });
});
