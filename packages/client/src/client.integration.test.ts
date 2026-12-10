/**
 * The client against the real API server (token auth) with an in-process
 * sandbox provider and the scripted `fake` model: no Docker, no network.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ApiServer,
  BearerTokenAuthenticator,
  buildModels,
  FakeProviderSchema,
  SessionManager,
  silentLogger,
  startApiServer,
} from "@sb-agent-sandboxes/control-plane";
import { InProcessProvider } from "@sb-agent-sandboxes/control-plane/testing";
import { SandboxProfileSchema } from "@sb-agent-sandboxes/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiClient, ApiError } from "./client.js";
import type { SessionEvent } from "./index.js";
import { emptyTranscript, type Transcript, transcriptReducer } from "./transcript.js";
import { type WatchState, watchSession } from "./watch.js";

const TOKEN = "k".repeat(64);

let dir: string;
let sessions: SessionManager;
let server: ApiServer;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "sb-client-it-"));
  const fake = FakeProviderSchema.parse({
    id: "fake",
    type: "fake",
    scripts: [
      {
        turns: [
          [{ type: "tool", name: "bash", arguments: { command: "printf 'one\\ntwo\\n'" } }],
          [{ type: "text", text: "All done." }],
        ],
      },
    ],
  });
  sessions = await SessionManager.open({
    databasePath: join(dir, "db.sqlite"),
    models: buildModels([fake], {}),
    defaultModel: { provider: "fake", model: "fake-model" },
    sandboxProvider: new InProcessProvider(join(dir, "workspace")),
    profiles: [SandboxProfileSchema.parse({ name: "base", image: "x", egressPolicy: "none" })],
    workdir: join(dir, "workspace"),
    logger: silentLogger,
    shell: ["sh", "-c"],
  });
  server = await startApiServer({
    sessions,
    authenticator: new BearerTokenAuthenticator(TOKEN),
    logger: silentLogger,
    host: "127.0.0.1",
    port: 0,
  });
});
afterAll(async () => {
  await server?.close();
  await sessions?.close();
  await rm(dir, { recursive: true, force: true });
});

describe("ApiClient against the API server (token auth)", () => {
  it("creates, lists, gets and archives sessions", async () => {
    const client = new ApiClient(server.url, TOKEN, { timeoutMs: 5_000 });
    const created = await client.createSession("base");
    expect(created).toMatchObject({ profile: "base", archived: false, busy: false });
    const { sessions: listed } = await client.listSessions();
    expect(listed.map((s) => s.id)).toContain(created.id);
    expect((await client.getSession(created.id)).id).toBe(created.id);
    const archived = await client.archive(created.id);
    expect(archived.archived).toBe(true);
    await expect(client.sendMessage(created.id, "hi")).rejects.toMatchObject({ status: 409 });
  });

  it("reports API errors with status and code", async () => {
    const client = new ApiClient(server.url, TOKEN);
    await expect(client.getSession("999999")).rejects.toMatchObject({
      name: "ApiError",
      status: 404,
    });
    await expect(client.createSession("no-such-profile")).rejects.toMatchObject({ status: 400 });
  });

  it("is refused with a wrong token, over HTTP and WebSocket", async () => {
    const bad = new ApiClient(server.url, "x".repeat(64));
    const error = await bad.listSessions().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(401);
    const subscription = bad.subscribe("1", () => {});
    await expect(subscription.opened).rejects.toMatchObject({ status: 401 });
  });

  it("streams a run's events, which the reducer turns into a transcript", async () => {
    const client = new ApiClient(server.url, TOKEN);
    const session = await client.createSession("base");
    const events: SessionEvent[] = [];
    const subscription = client.subscribe(session.id, (e) => events.push(e));
    await subscription.opened;
    await client.sendMessage(session.id, "run it", "req-1");
    // The same requestId again is not a second submission.
    await client.sendMessage(session.id, "run it", "req-1");
    await expect.poll(() => events.at(-1)?.type, { timeout: 15_000 }).toBe("done");
    subscription.close();

    const transcript = events.reduce(transcriptReducer, emptyTranscript);
    const kinds = transcript.items.map((i) => i.kind);
    expect(kinds.filter((k) => k === "user")).toHaveLength(1);
    expect(kinds).toEqual(["user", "tool", "assistant", "done"]);
    const tool = transcript.items[1];
    expect(tool).toMatchObject({ kind: "tool", name: "bash", status: "ok" });
    expect(tool?.kind === "tool" && tool.result).toContain("one\ntwo");
    expect(transcript.items[2]).toMatchObject({ text: "All done.", streaming: false });
    expect(transcript.running).toBe(false);
  });
});

describe("watchSession", () => {
  it("syncs on open and stops for good on 401", async () => {
    const client = new ApiClient(server.url, TOKEN);
    const session = await client.createSession("base");
    const states: WatchState[] = [];
    const synced: boolean[] = [];
    let transcript: Transcript = emptyTranscript;
    const watch = watchSession(client, session.id, {
      onEvent: (e) => {
        transcript = transcriptReducer(transcript, e);
      },
      onSync: (s, reconnected) => {
        synced.push(reconnected);
        transcript = transcriptReducer(transcript, {
          type: "client.resync",
          busy: s.busy,
          gap: reconnected,
        });
      },
      onState: (s) => states.push(s),
    });
    await expect.poll(() => states.at(-1)?.state).toBe("open");
    expect(synced).toEqual([false]);
    watch.close();

    const badStates: WatchState[] = [];
    watchSession(new ApiClient(server.url, "y".repeat(64)), session.id, {
      onEvent: () => {},
      onSync: () => {},
      onState: (s) => badStates.push(s),
    });
    await expect.poll(() => badStates.at(-1)).toMatchObject({ state: "stopped", status: 401 });
  });
});
