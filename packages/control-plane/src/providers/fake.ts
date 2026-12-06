/**
 * The `fake` provider: deterministic scripted responses, so the whole agent
 * path (harness, tools, sandbox, API) runs in CI with no network and no key.
 */
import {
  type AssistantMessage,
  createProvider,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type Message,
  type Provider,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { FakeProviderConfig } from "../config.js";

/**
 * Picks the scripted response for a request: the script matching the latest
 * user message, at the number of assistant messages since it. The position
 * therefore lives in the durable transcript, so a request retried after a
 * crash gets the same turn. Past the end of a script (or with no matching
 * script) the reply is plain text, so the run always ends.
 */
export function scriptedResponse(
  config: FakeProviderConfig,
  messages: readonly Message[],
): AssistantMessage {
  let lastUser = -1;
  messages.forEach((m, i) => {
    if (m.role === "user") lastUser = i;
  });
  const userText = lastUser < 0 ? "" : textOf(messages[lastUser] as Message);
  const script = config.scripts.find((s) => s.match === undefined || userText.includes(s.match));
  const turn = messages.slice(lastUser + 1).filter((m) => m.role === "assistant").length;
  const steps = script?.turns[turn];
  if (!steps) return fauxAssistantMessage(fauxText("(fake provider: script finished)"));
  const content = steps.map((step, index) =>
    step.type === "text"
      ? fauxText(step.text)
      : // Ids are stable per position, like the rest of the script.
        fauxToolCall(step.name, step.arguments as Record<string, never>, {
          id: `fake-${turn}-${index}`,
        }),
  );
  const usesTools = steps.some((step) => step.type === "tool");
  return fauxAssistantMessage(content, { stopReason: usesTools ? "toolUse" : "stop" });
}

function textOf(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

export function createFakeProvider(config: FakeProviderConfig): Provider {
  const faux = fauxProvider({
    provider: config.id,
    models: [{ id: config.model, reasoning: false, input: ["text"] }],
  });
  // Reuse the faux streaming (deltas, usage estimates); choose each response from the transcript.
  const respond = (context: TranscriptContext) => {
    faux.setResponses([() => scriptedResponse(config, context.messages)]);
  };
  return createProvider({
    id: config.id,
    name: `Fake (${config.id})`,
    auth: { apiKey: { name: "Fake", resolve: async () => ({ auth: {} }) } },
    models: faux.models,
    api: {
      stream: (model, context, options) => {
        respond(context);
        return faux.provider.stream(model, context, options);
      },
      streamSimple: (model, context, options) => {
        respond(context);
        return faux.provider.streamSimple(model, context, options);
      },
    },
  });
}
