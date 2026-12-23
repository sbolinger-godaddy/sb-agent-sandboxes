/**
 * `sb-mcp`: an MCP server over stdio for the control plane API, so an MCP
 * client (Claude Code, T3 Code, any other) can create sandbox sessions,
 * hand them work, read the transcript back, answer their questions and
 * archive them. Configuration is the environment described in
 * `@sb-agent-sandboxes/client`'s `relayEnv` (SB_URL, SB_SSM_INSTANCE, ...).
 *
 * Tools: sandbox_new, sandbox_send, sandbox_answer, sandbox_wait,
 * sandbox_ls, sandbox_archive.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { formatEvent } from "@sb-agent-sandboxes/cli";
import {
  type ApiClient,
  ApiError,
  clip,
  describeOutcome,
  Relay,
  runUntilSettled,
  sessionState,
} from "@sb-agent-sandboxes/client";
import { z } from "zod";

/** Longest transcript returned from one call. */
const MAX_TRANSCRIPT = 60_000;
/** Default wait before returning a partial transcript (MCP clients time out). */
const DEFAULT_WAIT_SECONDS = 1200;

export interface ServerOptions {
  /** Resolves the API client; default a `Relay` over the environment. */
  client: () => Promise<ApiClient>;
  defaultProfile: string;
}

export function createServer(options: ServerOptions): McpServer {
  const server = new McpServer({ name: "sb-agent-sandboxes", version: "0.1.0" });
  const withApi = async <T>(fn: (api: ApiClient) => Promise<T>): Promise<T> => {
    try {
      return await fn(await options.client());
    } catch (error) {
      if (error instanceof ApiError) throw new Error(`${error.message} (${error.code})`);
      throw error;
    }
  };
  const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

  server.registerTool(
    "sandbox_new",
    {
      title: "New sandbox",
      description:
        "Create a sandbox session: an isolated VM with its own coding agent. Returns the session id to use with sandbox_send. The agent works in /workspace inside the VM and can reach only allowlisted hosts; it never sees secrets.",
      inputSchema: {
        profile: z
          .string()
          .optional()
          .describe(`Sandbox profile name. Default "${options.defaultProfile}".`),
      },
    },
    async ({ profile }) =>
      withApi(async (api) => {
        const session = await api.createSession(profile ?? options.defaultProfile);
        return text(`created session ${session.id} (profile ${session.profile})`);
      }),
  );

  server.registerTool(
    "sandbox_ls",
    {
      title: "List sandboxes",
      description:
        "List sandbox sessions with their state: idle, busy, waiting (asked a question), archived.",
      inputSchema: {},
    },
    async () =>
      withApi(async (api) => {
        const { sessions } = await api.listSessions();
        const lines = sessions.map(
          (s) =>
            `${s.id}\t${s.profile}\t${sessionState(s)}${s.question ? `\tquestion: ${s.question}` : ""}`,
        );
        return text(lines.length ? lines.join("\n") : "no sessions");
      }),
  );

  server.registerTool(
    "sandbox_archive",
    {
      title: "Archive sandbox",
      description: "Stop a sandbox session and destroy its VM. Files in it are lost.",
      inputSchema: { sessionId: z.string() },
    },
    async ({ sessionId }) =>
      withApi(async (api) => text(`archived ${(await api.archive(sessionId)).id}`)),
  );

  const waitSchema = {
    sessionId: z.string(),
    waitSeconds: z
      .number()
      .int()
      .min(1)
      .max(7200)
      .optional()
      .describe(
        `Return a partial transcript after this long if the agent is still working (default ${DEFAULT_WAIT_SECONDS}). Continue with sandbox_wait.`,
      ),
  };

  const relayTool = (
    name: "sandbox_send" | "sandbox_answer" | "sandbox_wait",
    title: string,
    description: string,
    action: (api: ApiClient, sessionId: string, text: string) => Promise<unknown>,
    withText: boolean,
  ) => {
    // One shape type for both variants, so the handler's parameters are typed.
    const inputSchema: Record<string, z.ZodType> = withText
      ? { ...waitSchema, text: z.string().min(1) }
      : waitSchema;
    server.registerTool(name, { title, description, inputSchema }, async (args, extra) =>
      withApi(async (api) => {
        const { sessionId, waitSeconds } = args as { sessionId: string; waitSeconds?: number };
        const body = (args as { text?: string }).text ?? "";
        const token = extra._meta?.progressToken;
        let lastProgress = 0;
        const { transcript, outcome } = await runUntilSettled(
          api,
          sessionId,
          formatEvent,
          withText ? () => action(api, sessionId, body) : undefined,
          {
            timeoutMs: (waitSeconds ?? DEFAULT_WAIT_SECONDS) * 1000,
            signal: extra.signal,
            onText: (_chunk, all) => {
              if (token === undefined || Date.now() - lastProgress < 5000) return;
              lastProgress = Date.now();
              void extra.sendNotification({
                method: "notifications/progress",
                params: {
                  progressToken: token,
                  progress: all.length,
                  message: all.slice(-200).replace(/\s+/g, " "),
                },
              });
            },
          },
        );
        return text(`${clip(transcript, MAX_TRANSCRIPT)}\n${describeOutcome(outcome, sessionId)}`);
      }),
    );
  };

  relayTool(
    "sandbox_send",
    "Send to sandbox",
    "Send a task or message to a sandbox session's agent and wait for it to finish or ask a question. Returns the agent's transcript (its text, tool calls and output). Reuse one session id for follow-ups; its files persist until archived. Good for cloning repos, installing dependencies, running tests and trying risky changes in isolation.",
    (api, id, body) => api.sendMessage(id, body),
    true,
  );
  relayTool(
    "sandbox_answer",
    "Answer sandbox",
    "Answer a question the sandbox agent asked (the previous transcript ended with [question]), then wait as sandbox_send does.",
    (api, id, body) => api.answer(id, body),
    true,
  );
  relayTool(
    "sandbox_wait",
    "Wait for sandbox",
    "Keep waiting for a sandbox agent that was still running when sandbox_send or sandbox_answer returned. Returns what it does from now on; events between the two calls are not replayed.",
    async () => {},
    false,
  );

  return server;
}

export async function main(): Promise<void> {
  const relay = new Relay();
  const server = createServer({
    client: () => relay.client(),
    defaultProfile: relay.env.defaultProfile,
  });
  const transport = new StdioServerTransport();
  const shutdown = () => {
    relay.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  transport.onclose = shutdown;
  await server.connect(transport);
}
