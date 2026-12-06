/**
 * The control plane's own Pi Durable extension: the `ask_user` tool and the
 * system prompt section describing the sandbox.
 */
import { defineExtension, defineSignal, defineTool, section } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

/** The operator's answer to an `ask_user` question, delivered with `Harness.signal()`. */
export const AnswerSignal = defineSignal({
  name: "sb.answer",
  version: 1,
  schema: obj({ text: str() }),
});
export const ANSWER_KEY = "answer";
export const ASK_USER_TOOL = "ask_user";

/**
 * Parks until the operator answers. While parked the call's `pi.live` slot is
 * `sleeping` with `details.question`, which the API reports as a question;
 * the answer arrives as a signal, so a restart while waiting loses nothing.
 */
const askUser = defineTool({
  name: ASK_USER_TOOL,
  description:
    "Ask the human operator a question and wait for the answer. Use only when you cannot proceed without their input.",
  parameters: obj({ question: str({ description: "The question, in one or two sentences" }) }),
  replay: "safe",
  async execute({ question }, api, context) {
    const state = await api.readSignal(AnswerSignal, ANSWER_KEY, context);
    if (state?.kind === "value") {
      return { output: [{ type: "text", text: `The operator answered: ${state.value.text}` }] };
    }
    if (state?.kind === "expired") {
      return { output: [{ type: "text", text: "The operator did not answer." }], isError: true };
    }
    await api.details({ question }, context);
    return { kind: "sleep", signals: [AnswerSignal.key(ANSWER_KEY)] };
  },
});

export function sandboxAgentExtension(workdir: string) {
  return defineExtension({
    name: "sb-agent",
    tools: [askUser],
    sections: [
      section("environment", () =>
        [
          "You are a coding agent. Your tools run inside an isolated Linux sandbox;",
          `your working directory there is ${workdir}.`,
          "The sandbox has no credentials and only allowlisted network access.",
          "If you need a decision from the operator, use the ask_user tool.",
        ].join(" "),
      ),
    ],
  });
}
