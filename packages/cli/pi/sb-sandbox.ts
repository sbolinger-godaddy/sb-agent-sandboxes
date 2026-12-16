/**
 * pi extension: drive sb-agent-sandboxes sessions from a local pi.
 *
 *   pi -e packages/cli/pi/sb-sandbox.ts
 *
 * The local pi gets five tools (sandbox_new, sandbox_send, sandbox_answer,
 * sandbox_ls, sandbox_archive). Each sandbox session is an isolated VM with
 * its own agent; this pi relays work to it and reads the transcript back.
 *
 * Configuration (environment):
 *   SB_URL            API URL, loopback only. Default http://127.0.0.1:7878
 *   SB_AUTH           sigv4 (default) | token
 *   SB_TOKEN          operator token, for SB_AUTH=token
 *   SB_REGION         SigV4 region; falls back to AWS_REGION
 *   SB_AUDIENCE       SigV4 audience, when the server requires one
 *   SB_SSM_INSTANCE   if set and SB_URL's port is closed, open an SSM
 *                     port-forward to this instance's port 7878 first
 *   SB_PROFILE        default sandbox profile for sandbox_new (default "dev")
 *
 * AWS credentials come from the usual chain (AWS_PROFILE, SSO, env).
 */
import { spawn } from "node:child_process";
import { connect } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ApiClient, ApiError, type SessionEvent, sigv4Auth } from "@sb-agent-sandboxes/client";
import { Type } from "typebox";
import { formatEvent } from "../src/format.js";

const env = process.env;
const url = env.SB_URL ?? "http://127.0.0.1:7878";
const defaultProfile = env.SB_PROFILE ?? "dev";
/** Longest transcript returned to the model from one send/answer. */
const MAX_TRANSCRIPT = 60_000;

export default function (pi: ExtensionAPI) {
  let client: ApiClient | undefined;
  let forward: ReturnType<typeof spawn> | undefined;

  const getClient = async (): Promise<ApiClient> => {
    if (client) return client;
    await ensureReachable();
    if ((env.SB_AUTH ?? "sigv4") === "token") {
      if (!env.SB_TOKEN) throw new Error("SB_AUTH=token needs SB_TOKEN");
      client = new ApiClient(url, env.SB_TOKEN);
    } else {
      const region = env.SB_REGION ?? env.AWS_REGION;
      if (!region) throw new Error("sigv4 auth needs SB_REGION or AWS_REGION");
      client = new ApiClient(
        url,
        sigv4Auth({ region, ...(env.SB_AUDIENCE ? { audience: env.SB_AUDIENCE } : {}) }),
      );
    }
    return client;
  };

  /** Opens the SSM port-forward when configured and the API port is closed. */
  const ensureReachable = async () => {
    const { hostname, port } = new URL(url);
    const portNumber = Number(port || 80);
    if (await portOpen(hostname, portNumber)) return;
    const instance = env.SB_SSM_INSTANCE;
    if (!instance) throw new Error(`${url} is not reachable and SB_SSM_INSTANCE is not set`);
    forward = spawn(
      "aws",
      [
        "ssm",
        "start-session",
        "--target",
        instance,
        "--document-name",
        "AWS-StartPortForwardingSession",
        "--parameters",
        JSON.stringify({ portNumber: ["7878"], localPortNumber: [String(portNumber)] }),
      ],
      { stdio: "ignore" },
    );
    forward.on("exit", () => {
      forward = undefined;
      client = undefined;
    });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (await portOpen(hostname, portNumber)) return;
      if (!forward) throw new Error("the SSM port-forward exited; is AWS SSO logged in?");
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`timed out waiting for the SSM port-forward to ${instance}`);
  };

  pi.on("session_shutdown", async () => {
    forward?.kill();
  });

  pi.registerTool({
    name: "sandbox_new",
    label: "New sandbox",
    description:
      "Create a sandbox session: an isolated VM with its own coding agent. Returns the session id to use with sandbox_send.",
    promptSnippet: "Create an isolated sandbox VM session with its own agent",
    parameters: Type.Object({
      profile: Type.Optional(
        Type.String({ description: `Sandbox profile name. Default "${defaultProfile}".` }),
      ),
    }),
    async execute(_id, params) {
      const session = await (await getClient()).createSession(params.profile ?? defaultProfile);
      return {
        content: [
          { type: "text", text: `created session ${session.id} (profile ${session.profile})` },
        ],
        details: { session },
      };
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
      const { sessions } = await (await getClient()).listSessions();
      const lines = sessions.map((s) => {
        const state = s.archived ? "archived" : s.question ? "waiting" : s.busy ? "busy" : "idle";
        return `${s.id}\t${s.profile}\t${state}${s.question ? `\tquestion: ${s.question}` : ""}`;
      });
      return {
        content: [{ type: "text", text: lines.length ? lines.join("\n") : "no sessions" }],
        details: { sessions },
      };
    },
  });

  pi.registerTool({
    name: "sandbox_archive",
    label: "Archive sandbox",
    description: "Stop a sandbox session and destroy its VM. Files in it are lost.",
    parameters: Type.Object({ sessionId: Type.String() }),
    async execute(_id, params) {
      const session = await (await getClient()).archive(params.sessionId);
      return { content: [{ type: "text", text: `archived ${session.id}` }], details: { session } };
    },
  });

  const relay = (name: "sandbox_send" | "sandbox_answer") => {
    const sending = name === "sandbox_send";
    pi.registerTool({
      name,
      label: sending ? "Send to sandbox" : "Answer sandbox",
      description: sending
        ? "Send a task or message to a sandbox session's agent and wait for it to finish or ask a question. Returns the agent's transcript. The agent works in /workspace inside its VM and can only reach allowlisted hosts."
        : "Answer a question the sandbox agent asked (the transcript ended with [question]), then wait as with sandbox_send.",
      promptSnippet: sending
        ? "Give a sandbox agent a task and get its transcript back"
        : "Answer a sandbox agent's question",
      promptGuidelines: sending
        ? [
            "Use sandbox_send for work that should run in an isolated VM (cloning repos, installing dependencies, running tests, trying risky changes). Reuse the same session id for follow-ups; its files persist until archived.",
            "A sandbox_send transcript ending in [question] needs sandbox_answer before the agent continues.",
          ]
        : [],
      parameters: Type.Object({
        sessionId: Type.String(),
        text: Type.String({ description: sending ? "The task or message" : "The answer" }),
      }),
      async execute(_id, params, signal, onUpdate) {
        const api = await getClient();
        let transcript = "";
        let outcome = "";
        let resolveEnd: () => void = () => {};
        const ended = new Promise<void>((r) => {
          resolveEnd = r;
        });
        let started = false;
        const subscription = api.subscribe(params.sessionId, (event: SessionEvent) => {
          const text = formatEvent(event);
          if (text) {
            transcript += text;
            onUpdate?.({ content: [{ type: "text", text: tail(transcript) }] });
          }
          if (!started) return;
          if (event.type === "done") outcome = "[done]";
          else if (event.type === "error") outcome = `[error: ${event.reason}]`;
          else if (event.type === "question") outcome = `[question: ${event.question}]`;
          if (outcome) resolveEnd();
        });
        try {
          await subscription.opened;
          void subscription.closed.then(() => {
            if (!outcome) outcome = "[connection to the control plane closed]";
            resolveEnd();
          });
          signal?.addEventListener("abort", () => {
            outcome = "[cancelled locally; the sandbox agent keeps running]";
            resolveEnd();
          });
          started = true;
          if (sending) await api.sendMessage(params.sessionId, params.text);
          else await api.answer(params.sessionId, params.text);
          await ended;
        } catch (error) {
          if (error instanceof ApiError) throw new Error(`${error.message} (${error.code})`);
          throw error;
        } finally {
          subscription.close();
        }
        const body = clip(transcript);
        return {
          content: [{ type: "text", text: `${body}\n${outcome}` }],
          details: { sessionId: params.sessionId, outcome, length: transcript.length },
        };
      },
    });
  };
  relay("sandbox_send");
  relay("sandbox_answer");
}

function portOpen(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.setTimeout(1000, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

/** Last part of a transcript, for streaming progress in the TUI. */
function tail(text: string): string {
  return text.length > 4000 ? `…${text.slice(-4000)}` : text;
}

/** Head and tail of a long transcript, so the model sees how it started and ended. */
function clip(text: string): string {
  if (text.length <= MAX_TRANSCRIPT) return text;
  const half = MAX_TRANSCRIPT / 2;
  const dropped = text.length - MAX_TRANSCRIPT;
  return `${text.slice(0, half)}\n\n[… ${dropped} characters omitted …]\n\n${text.slice(-half)}`;
}
