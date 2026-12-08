import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxProfileSchema } from "@sb-agent-sandboxes/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { FakeProviderSchema } from "../config.js";
import type { LogFields, Logger } from "../log.js";
import { buildModels } from "../providers/index.js";
import { SessionManager } from "../sessions/manager.js";
import { InProcessProvider } from "../testing/in-process-provider.js";
import { BearerTokenAuthenticator, loadOrCreateToken } from "./auth.js";
import type { SessionEvent } from "./protocol.js";
import { type ApiServer, startApiServer } from "./server.js";

const TOKEN = "t".repeat(64);
const SECRET_TEXT = "please-do-not-log-this-message";

const fake = FakeProviderSchema.parse({
  id: "fake",
  type: "fake",
  scripts: [
    {
      turns: [
        [{ type: "tool", name: "bash", arguments: { command: "echo hello from sandbox" } }],
        [{ type: "text", text: "All done." }],
      ],
    },
  ],
});

let root: string;
let sessions: SessionManager;
let server: ApiServer;
const lines: string[] = [];
const logger: Logger = {
  info: (msg: string, fields?: LogFields) => lines.push(JSON.stringify({ msg, ...fields })),
  warn: (msg: string, fields?: LogFields) => lines.push(JSON.stringify({ msg, ...fields })),
  error: (msg: string, fields?: LogFields) => lines.push(JSON.stringify({ msg, ...fields })),
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-api-"));
  lines.length = 0;
  sessions = await SessionManager.open({
    databasePath: join(root, "db.sqlite"),
    models: buildModels([fake], {}),
    defaultModel: { provider: "fake", model: "fake-model" },
    sandboxProvider: new InProcessProvider(join(root, "workspace")),
    profiles: [SandboxProfileSchema.parse({ name: "base", image: "x", egressPolicy: "none" })],
    workdir: join(root, "workspace"),
    logger,
    shell: ["sh", "-c"],
  });
  server = await startApiServer({
    sessions,
    authenticator: new BearerTokenAuthenticator(TOKEN),
    logger,
    host: "127.0.0.1",
    port: 0,
  });
});
afterEach(async () => {
  await server.close();
  await sessions.close();
  await rm(root, { recursive: true, force: true });
});

const api = (path: string, init: RequestInit & { token?: string | null } = {}) => {
  const { token = TOKEN, ...rest } = init;
  return fetch(`${server.url}${path}`, {
    ...rest,
    headers: {
      ...(rest.body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(rest.headers as Record<string, string> | undefined),
    },
  });
};

describe("local API", () => {
  it("binds to loopback", () => {
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it.each([
    ["no token", null],
    ["a wrong token", "x".repeat(64)],
    ["a token of the wrong length", "short"],
  ])("refuses requests with %s", async (_name, token) => {
    for (const path of ["/v1/sessions", "/v1/sessions/1", "/v1/nope"]) {
      const response = await api(path, { token });
      expect(response.status).toBe(401);
    }
    const create = await api("/v1/sessions", {
      token,
      method: "POST",
      body: JSON.stringify({ profile: "base" }),
    });
    expect(create.status).toBe(401);
    expect((await sessions.list("operator")).length).toBe(0);
  });

  it("refuses browser origins and sends no CORS headers", async () => {
    const response = await api("/v1/sessions", { headers: { origin: "https://evil.example" } });
    expect(response.status).toBe(403);
    const preflight = await api("/v1/sessions", { method: "OPTIONS" });
    expect(preflight.status).toBe(404);
    for (const r of [response, preflight]) {
      expect([...r.headers.keys()].some((k) => k.startsWith("access-control-"))).toBe(false);
    }
  });

  it("refuses an unauthenticated WebSocket subscription", async () => {
    const created = await sessions.create("operator", "base");
    const ws = new WebSocket(
      `${server.url.replace("http", "ws")}/v1/sessions/${created.id}/events`,
    );
    const status = await new Promise<number | undefined>((resolve) => {
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
      ws.on("open", () => resolve(undefined));
      ws.on("error", () => {});
    });
    expect(status).toBe(401);
  });

  it("creates a session, streams a run's events, and lists it", async () => {
    const created = await api("/v1/sessions", {
      method: "POST",
      body: JSON.stringify({ profile: "base" }),
    });
    expect(created.status).toBe(201);
    const session = (await created.json()) as { id: string };

    const events: SessionEvent[] = [];
    const ws = new WebSocket(
      `${server.url.replace("http", "ws")}/v1/sessions/${session.id}/events`,
      {
        headers: { authorization: `Bearer ${TOKEN}` },
      },
    );
    await new Promise((resolve, reject) => {
      ws.on("open", resolve);
      ws.on("error", reject);
    });
    ws.on("message", (data) => events.push(JSON.parse(String(data)) as SessionEvent));
    // Let the subscription attach before sending.
    await new Promise((r) => setTimeout(r, 50));

    const sent = await api(`/v1/sessions/${session.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: SECRET_TEXT }),
    });
    expect(sent.status).toBe(202);
    await expect.poll(() => events.at(-1)?.type, { timeout: 10_000 }).toBe("done");
    ws.close();

    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining([
        "user.message",
        "tool.started",
        "tool.finished",
        "assistant.message",
      ]),
    );
    expect(events.find((e) => e.type === "tool.finished")).toMatchObject({
      output: expect.stringContaining("hello from sandbox"),
    });

    const list = (await (await api("/v1/sessions")).json()) as { sessions: { id: string }[] };
    expect(list.sessions.map((s) => s.id)).toEqual([session.id]);

    // Requests are logged with their session id, never with message text or the token.
    const log = lines.join("\n");
    expect(log).toContain(`"sessionId":"${session.id}"`);
    expect(log).not.toContain(SECRET_TEXT);
    expect(log).not.toContain(TOKEN);
  });

  it("validates bodies and maps session errors", async () => {
    const bad = await api("/v1/sessions", { method: "POST", body: "{" });
    expect(bad.status).toBe(400);
    const unknownProfile = await api("/v1/sessions", {
      method: "POST",
      body: JSON.stringify({ profile: "nope" }),
    });
    expect(unknownProfile.status).toBe(400);
    expect((await api("/v1/sessions/42")).status).toBe(404);
    const noQuestion = await api(
      `/v1/sessions/${(await sessions.create("operator", "base")).id}/answer`,
      {
        method: "POST",
        body: JSON.stringify({ text: "yes" }),
      },
    );
    expect(noQuestion.status).toBe(409);
    const wrongType = await api("/v1/sessions", {
      method: "POST",
      body: "profile=base",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(wrongType.status).toBe(415);
  });
});

describe("session binding", () => {
  it("serves each principal only its own sessions", async () => {
    // One server, two principals: the token names the principal.
    const multi = await startApiServer({
      sessions,
      authenticator: {
        authenticate: async (request) => {
          const token = request.headers.authorization?.replace(/^Bearer /, "");
          return token === "alice" || token === "bob" ? { id: token } : undefined;
        },
      },
      logger,
      host: "127.0.0.1",
      port: 0,
    });
    try {
      const as = (who: string, path: string, init: RequestInit = {}) =>
        fetch(`${multi.url}${path}`, {
          ...init,
          headers: {
            authorization: `Bearer ${who}`,
            ...(init.body ? { "content-type": "application/json" } : {}),
          },
        });
      const created = await as("alice", "/v1/sessions", {
        method: "POST",
        body: JSON.stringify({ profile: "base" }),
      });
      const { id } = (await created.json()) as { id: string };
      expect((await as("alice", `/v1/sessions/${id}`)).status).toBe(200);

      const bobList = (await (await as("bob", "/v1/sessions")).json()) as { sessions: unknown[] };
      expect(bobList.sessions).toEqual([]);
      expect((await as("bob", `/v1/sessions/${id}`)).status).toBe(404);
      const message = await as("bob", `/v1/sessions/${id}/messages`, {
        method: "POST",
        body: JSON.stringify({ text: "hi" }),
      });
      expect(message.status).toBe(404);
      const archive = await as("bob", `/v1/sessions/${id}/archive`, { method: "POST" });
      expect(archive.status).toBe(404);
      const ws = new WebSocket(`${multi.url.replace("http", "ws")}/v1/sessions/${id}/events`, {
        headers: { authorization: "Bearer bob" },
      });
      const status = await new Promise<number | undefined>((resolve) => {
        ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
        ws.on("open", () => resolve(undefined));
        ws.on("error", () => {});
      });
      expect(status).toBe(404);
    } finally {
      await multi.close();
    }
  });
});

describe("loadOrCreateToken", () => {
  it("creates a 0600 token once and reuses it", async () => {
    const path = join(root, "state", "api-token");
    const token = await loadOrCreateToken(path);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await loadOrCreateToken(path)).toBe(token);
  });
});
