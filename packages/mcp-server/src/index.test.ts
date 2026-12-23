import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ApiClient } from "@sb-agent-sandboxes/client";
import type { SessionEvent, SessionSummary } from "@sb-agent-sandboxes/control-plane/client";
import { describe, expect, it } from "vitest";
import { createServer } from "./index.js";

const summary = (id: string, extra: Partial<SessionSummary> = {}): SessionSummary =>
  ({
    id,
    profile: "dev",
    archived: false,
    busy: false,
    question: null,
    ...extra,
  }) as SessionSummary;

/** Enough of ApiClient for the tools: one session whose agent answers every message. */
function fakeApi(): ApiClient {
  let listener: ((event: SessionEvent) => void) | undefined;
  const emit = (event: SessionEvent) => listener?.(event);
  return {
    createSession: async (profile: string) => summary("7", { profile }),
    listSessions: async () => ({
      sessions: [summary("7"), summary("8", { archived: true }), summary("9", { question: "ok?" })],
    }),
    archive: async (id: string) => summary(id, { archived: true }),
    answer: async () => ({ ok: true }),
    sendMessage: async (sessionId: string, text: string) => {
      setTimeout(() => {
        emit({
          type: "tool.started",
          sessionId,
          name: "bash",
          arguments: { command: "ls" },
        } as unknown as SessionEvent);
        emit({
          type: "assistant.delta",
          sessionId,
          text: `echo: ${text}`,
        } as unknown as SessionEvent);
        emit({ type: "done", sessionId } as unknown as SessionEvent);
      }, 5);
      return { submissionId: "s1" };
    },
    subscribe: (_id: string, onEvent: (event: SessionEvent) => void) => {
      listener = onEvent;
      return {
        opened: Promise.resolve(),
        closed: new Promise<void>(() => {}),
        close: () => {
          listener = undefined;
        },
      };
    },
  } as unknown as ApiClient;
}

async function connected() {
  const api = fakeApi();
  const server = createServer({ client: async () => api, defaultProfile: "dev" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  return client;
}

const textOf = (result: Awaited<ReturnType<Client["callTool"]>>) =>
  (result.content as Array<{ type: string; text: string }>).map((c) => c.text).join("");

describe("sb-mcp", () => {
  it("exposes the six sandbox tools", async () => {
    const client = await connected();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "sandbox_answer",
      "sandbox_archive",
      "sandbox_ls",
      "sandbox_new",
      "sandbox_send",
      "sandbox_wait",
    ]);
  });

  it("creates, lists and archives sessions", async () => {
    const client = await connected();
    expect(textOf(await client.callTool({ name: "sandbox_new", arguments: {} }))).toBe(
      "created session 7 (profile dev)",
    );
    expect(textOf(await client.callTool({ name: "sandbox_ls", arguments: {} }))).toBe(
      "7\tdev\tidle\n8\tdev\tarchived\n9\tdev\twaiting\tquestion: ok?",
    );
    expect(
      textOf(await client.callTool({ name: "sandbox_archive", arguments: { sessionId: "7" } })),
    ).toBe("archived 7");
  });

  it("sends a message and returns the transcript with how it ended", async () => {
    const client = await connected();
    const out = textOf(
      await client.callTool({ name: "sandbox_send", arguments: { sessionId: "7", text: "hi" } }),
    );
    expect(out).toContain("▶ bash");
    expect(out).toContain("echo: hi");
    expect(out.trimEnd().endsWith("[done]")).toBe(true);
  });

  it("returns a partial transcript when the wait runs out", async () => {
    const client = await connected();
    const out = textOf(
      await client.callTool({
        name: "sandbox_wait",
        arguments: { sessionId: "7", waitSeconds: 1 },
      }),
    );
    expect(out).toContain("[still running; call sandbox_wait on session 7");
  });
});
