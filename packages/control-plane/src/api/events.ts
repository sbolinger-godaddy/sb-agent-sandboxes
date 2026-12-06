/**
 * Translates a Pi Durable conversation watch into the API's session events
 * (see `protocol.ts`). Everything is derived from committed state: new
 * transcript entries, and the `pi.live` document for streamed text, running
 * tool output, open questions, and the end of a run.
 *
 * Trust: tool output and file contents in these events come from the
 * sandbox and are untrusted text. They are passed to the operator's client
 * as data; clients must render them as plain text.
 */
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type Conversation,
  type ConversationView,
  type EntryRecord,
  type LiveState,
  ToolResultEntry,
  UserEntry,
} from "@earendil-works/pi-durable";
import { openQuestion, questionText } from "../sessions/manager.js";
import { SANDBOX_RECREATED_KIND } from "../sessions/sandboxes.js";
import type { SessionEvent } from "./protocol.js";

type Emit = (event: SessionEvent) => void;

/** Concatenated text blocks of a message's content. */
function textOf(content: readonly { type: string; text?: string }[] | string): string {
  if (typeof content === "string") return content;
  return content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

/**
 * Remembers what was already reported, so each watch value yields only what
 * is new. One instance per subscriber.
 */
export class EventTranslator {
  private lastEntry = -1;
  private partialText = "";
  private partialAttempt = -1;
  private readonly toolOutput = new Map<string, string>();
  private question: string | undefined;
  private busy = false;

  constructor(
    private readonly sessionId: string,
    private readonly emit: Emit,
  ) {}

  /** The value at attachment: a baseline, plus a question that is already open. */
  start(view: ConversationView): void {
    this.lastEntry = Math.max(-1, ...view.entries.map((e) => e.id as number));
    const live = view.docs["pi.live"] as LiveState | undefined;
    this.busy = live?.run !== undefined;
    for (const slot of live?.tools ?? []) this.toolOutput.set(slot.callId, slot.output ?? "");
    this.updateQuestion(live);
  }

  next(view: ConversationView): void {
    for (const entry of view.entries) {
      if ((entry.id as number) <= this.lastEntry) continue;
      this.lastEntry = entry.id as number;
      this.entry(entry);
    }
    const live = view.docs["pi.live"] as LiveState | undefined;
    this.streamPartial(live);
    this.streamToolOutput(live);
    this.updateQuestion(live);
    const busy = live?.run !== undefined;
    if (this.busy && !busy) {
      const failure = live?.runFailure;
      if (failure) {
        this.emit({
          type: "error",
          sessionId: this.sessionId,
          reason: failure.reason,
          ...(failure.detail ? { message: failure.detail } : {}),
        });
      } else {
        this.emit({ type: "done", sessionId: this.sessionId });
      }
    }
    this.busy = busy;
  }

  private entry(entry: EntryRecord): void {
    const message = entry.model?.[0];
    if (UserEntry.is(entry) && message?.role === "user") {
      this.emit({ type: "user.message", sessionId: this.sessionId, text: textOf(message.content) });
      return;
    }
    if (AssistantEntry.is(entry) && message?.role === "assistant") {
      const assistant = message as AssistantMessage;
      const streamed = this.partialText;
      this.partialText = "";
      this.partialAttempt = -1;
      for (const block of assistant.content) {
        if (block.type !== "toolCall") continue;
        this.toolOutput.set(block.id, "");
        this.emit({
          type: "tool.started",
          sessionId: this.sessionId,
          callId: block.id,
          name: block.name,
          arguments: block.arguments,
        });
      }
      const text = textOf(assistant.content);
      if (text === "") return;
      // Text committed in one step (or faster than progress commits) never streamed: send the rest as a delta,
      // so deltas always add up to the message.
      const rest = text.startsWith(streamed) ? text.slice(streamed.length) : text;
      if (rest !== "")
        this.emit({ type: "assistant.delta", sessionId: this.sessionId, text: rest });
      this.emit({ type: "assistant.message", sessionId: this.sessionId, text });
      return;
    }
    if (ToolResultEntry.is(entry) && message?.role === "toolResult") {
      const result = message as ToolResultMessage;
      this.toolOutput.delete(result.toolCallId);
      this.emit({
        type: "tool.finished",
        sessionId: this.sessionId,
        callId: result.toolCallId,
        name: result.toolName,
        isError: result.isError,
        output: textOf(result.content),
      });
      return;
    }
    if (entry.kind === SANDBOX_RECREATED_KIND) {
      this.emit({ type: "sandbox.recreated", sessionId: this.sessionId });
    }
  }

  private streamPartial(live: LiveState | undefined): void {
    const generation = live?.generation;
    if (!generation?.message) return;
    if (generation.attempt !== this.partialAttempt) {
      this.partialAttempt = generation.attempt;
      this.partialText = "";
    }
    const text = textOf(generation.message.content as { type: string; text?: string }[]);
    if (text.length > this.partialText.length && text.startsWith(this.partialText)) {
      this.emit({
        type: "assistant.delta",
        sessionId: this.sessionId,
        text: text.slice(this.partialText.length),
      });
      this.partialText = text;
    }
  }

  private streamToolOutput(live: LiveState | undefined): void {
    for (const slot of live?.tools ?? []) {
      const output = slot.output ?? "";
      const seen = this.toolOutput.get(slot.callId) ?? "";
      if (output === seen) continue;
      // The slot keeps a bounded tail: report the new suffix, or the whole tail if it moved past what was seen.
      const chunk = output.startsWith(seen) ? output.slice(seen.length) : output;
      this.toolOutput.set(slot.callId, output);
      if (chunk !== "") {
        this.emit({
          type: "tool.output",
          sessionId: this.sessionId,
          callId: slot.callId,
          text: chunk,
        });
      }
    }
  }

  private updateQuestion(live: LiveState | undefined): void {
    const question = questionText(openQuestion(live));
    if (question !== undefined && question !== this.question) {
      this.emit({ type: "question", sessionId: this.sessionId, question });
    }
    this.question = question;
  }
}

/** Watches a conversation and emits events until `stop()`. */
export async function watchSession(
  sessionId: string,
  conversation: Conversation,
  emit: Emit,
  context: Context,
): Promise<{ stop: () => Promise<void> }> {
  const translator = new EventTranslator(sessionId, emit);
  const watch = await conversation.watch(context);
  translator.start(watch.value);
  watch.start(async (call) => {
    if (call.kind === "value") translator.next(call.value);
  });
  return {
    stop: async () => {
      await watch.stop();
    },
  };
}
