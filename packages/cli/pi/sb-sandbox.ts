/**
 * pi extension: drive sb-agent-sandboxes sessions from a local pi.
 *
 *   pi -e packages/cli/pi/sb-sandbox.ts
 *
 * The local pi gets tools (sandbox_new, sandbox_send, sandbox_answer,
 * sandbox_wait, sandbox_ls, sandbox_archive). Each sandbox session is an
 * isolated VM with its own agent; this pi relays work to it and reads the
 * transcript back. Configuration is the environment read by `relayEnv` in
 * `@sb-agent-sandboxes/client` (SB_URL, SB_SSM_INSTANCE, SB_PROFILE, ...).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  ApiError,
  clip,
  describeOutcome,
  Relay,
  runUntilSettled,
  sessionState,
} from "@sb-agent-sandboxes/client";
import { Type } from "typebox";
import { formatEvent } from "../src/format.js";

/** Longest transcript returned to the model from one call. */
const MAX_TRANSCRIPT = 60_000;
const DEFAULT_WAIT_SECONDS = 1200;

export default function (pi: ExtensionAPI) {
  const relay = new Relay();
  const api = async () => {
    try {
      return await relay.client();
    } catch (error) {
      if (error instanceof ApiError) throw new Error(`${error.message} (${error.code})`);
      throw error;
    }
  };
  const result = (text: string, details: unknown = {}) => ({
    content: [{ type: "text" as const, text }],
    details,
  });

  pi.on("session_shutdown", async () => relay.close());

  pi.registerTool({
    name: "sandbox_new",
    label: "New sandbox",
    description:
      "Create a sandbox session: an isolated VM with its own coding agent. Returns the session id to use with sandbox_send.",
    promptSnippet: "Create an isolated sandbox VM session with its own agent",
    parameters: Type.Object({
      profile: Type.Optional(
        Type.String({
          description: `Sandbox profile name. Default "${relay.env.defaultProfile}".`,
        }),
      ),
    }),
    async execute(_id, params) {
      const session = await (await api()).createSession(params.profile ?? relay.env.defaultProfile);
      return result(`created session ${session.id} (profile ${session.profile})`, { session });
    },
  });

  pi.registerTool({
    name: "sandbox_ls",
    label: "List sandboxes",
    description:
      "List sandbox sessions with their state (idle, busy, waiting for an answer, archived).",
    promptSnippet: "List sandbox sessions and their state",
    parameters: Type.Object({}),
    async execute() {
      const { sessions } = await (await api()).listSessions();
      const lines = sessions.map(
        (s) =>
          `${s.id}\t${s.profile}\t${sessionState(s)}${s.question ? `\tquestion: ${s.question}` : ""}`,
      );
      return result(lines.length ? lines.join("\n") : "no sessions", { sessions });
    },
  });

  pi.registerTool({
    name: "sandbox_archive",
    label: "Archive sandbox",
    description: "Stop a sandbox session and destroy its VM. Files in it are lost.",
    parameters: Type.Object({ sessionId: Type.String() }),
    async execute(_id, params) {
      const session = await (await api()).archive(params.sessionId);
      return result(`archived ${session.id}`, { session });
    },
  });

  const relayTool = (
    name: "sandbox_send" | "sandbox_answer" | "sandbox_wait",
    label: string,
    description: string,
    promptSnippet: string,
    promptGuidelines: string[],
    action: ((sessionId: string, text: string) => Promise<unknown>) | undefined,
  ) => {
    pi.registerTool({
      name,
      label,
      description,
      promptSnippet,
      promptGuidelines,
      parameters: Type.Object({
        sessionId: Type.String(),
        ...(action ? { text: Type.String({ description: "The task, message or answer" }) } : {}),
        waitSeconds: Type.Optional(
          Type.Integer({
            description: `Return a partial transcript after this long if the agent is still working (default ${DEFAULT_WAIT_SECONDS}).`,
          }),
        ),
      }),
      async execute(_id, params, signal, onUpdate) {
        const client = await api();
        const { sessionId } = params as { sessionId: string };
        const body = (params as { text?: string }).text ?? "";
        const waitSeconds = (params as { waitSeconds?: number }).waitSeconds;
        const { transcript, outcome } = await runUntilSettled(
          client,
          sessionId,
          formatEvent,
          action ? () => action(sessionId, body) : undefined,
          {
            timeoutMs: (waitSeconds ?? DEFAULT_WAIT_SECONDS) * 1000,
            ...(signal ? { signal } : {}),
            onText: (_chunk, all) =>
              onUpdate?.({
                content: [{ type: "text", text: all.length > 4000 ? `…${all.slice(-4000)}` : all }],
              }),
          },
        );
        const ending = describeOutcome(outcome, sessionId);
        return result(`${clip(transcript, MAX_TRANSCRIPT)}\n${ending}`, {
          sessionId,
          outcome,
          length: transcript.length,
        });
      },
    });
  };

  const client = () => api();
  relayTool(
    "sandbox_send",
    "Send to sandbox",
    "Send a task or message to a sandbox session's agent and wait for it to finish or ask a question. Returns the agent's transcript. The agent works in /workspace inside its VM and can only reach allowlisted hosts.",
    "Give a sandbox agent a task and get its transcript back",
    [
      "Use sandbox_send for work that should run in an isolated VM (cloning repos, installing dependencies, running tests, trying risky changes). Reuse the same session id for follow-ups; its files persist until archived.",
      "A sandbox_send transcript ending in [question] needs sandbox_answer before the agent continues; one ending in [still running] needs sandbox_wait.",
    ],
    async (id, text) => (await client()).sendMessage(id, text),
  );
  relayTool(
    "sandbox_answer",
    "Answer sandbox",
    "Answer a question the sandbox agent asked (the transcript ended with [question]), then wait as with sandbox_send.",
    "Answer a sandbox agent's question",
    [],
    async (id, text) => (await client()).answer(id, text),
  );
  relayTool(
    "sandbox_wait",
    "Wait for sandbox",
    "Keep waiting for a sandbox agent that was still running when the previous call returned. Events between the two calls are not replayed.",
    "Keep waiting for a running sandbox agent",
    [],
    undefined,
  );
}
