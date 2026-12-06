import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type Sandbox,
  type SandboxProfile,
  SandboxProfileSchema,
  type SandboxProvider,
  type SandboxState,
  UnsupportedError,
} from "@sb-agent-sandboxes/core";
import { serveConnection } from "@sb-agent-sandboxes/guest-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { watchSession } from "../api/events.js";
import type { SessionEvent } from "../api/protocol.js";
import { FakeProviderSchema } from "../config.js";
import { silentLogger } from "../log.js";
import { buildModels } from "../providers/index.js";
import { SessionManager } from "./manager.js";
import { SANDBOX_RECREATED_NOTE } from "./sandboxes.js";

/**
 * A SandboxProvider whose "sandboxes" are directories served by the real
 * guest agent in-process. Survives a SessionManager restart, like Docker.
 */
class InProcessProvider implements SandboxProvider {
  /** Every sandbox's guest agent runs in this one directory, standing in for `/workspace`. */
  readonly name = "in-process";
  readonly capabilities = { pauseResume: false };
  readonly sandboxes = new Map<string, { dir: string; state: SandboxState }>();
  created = 0;

  constructor(private readonly root: string) {}

  async create(profile: SandboxProfile): Promise<Sandbox> {
    const id = `ip-${++this.created}`;
    const dir = this.root;
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    this.sandboxes.set(id, { dir, state: "running" });
    return this.handle(id, profile);
  }

  async attach(id: string, profile: SandboxProfile): Promise<Sandbox | undefined> {
    return this.sandboxes.has(id) ? this.handle(id, profile) : undefined;
  }

  private handle(id: string, profile: SandboxProfile): Sandbox {
    const box = this.sandboxes.get(id) as { dir: string; state: SandboxState };
    return {
      id,
      profile,
      connect: async () => {
        const [host, guest] = duplexPair();
        serveConnection(guest, { cwd: box.dir });
        return host;
      },
      pause: () => Promise.reject(new UnsupportedError("pause", this.name)),
      resume: () => Promise.reject(new UnsupportedError("resume", this.name)),
      destroy: async () => {
        this.sandboxes.delete(id);
      },
      status: async () => ({ id, state: this.sandboxes.has(id) ? box.state : "destroyed" }),
    };
  }
}

const profile = SandboxProfileSchema.parse({ name: "base", image: "unused", egressPolicy: "none" });
const fake = FakeProviderSchema.parse({
  id: "fake",
  type: "fake",
  scripts: [
    {
      match: "ask",
      turns: [
        [{ type: "tool", name: "ask_user", arguments: { question: "Which branch?" } }],
        [{ type: "text", text: "Thanks." }],
      ],
    },
    {
      turns: [
        [{ type: "tool", name: "bash", arguments: { command: "echo hello from sandbox" } }],
        [{ type: "tool", name: "write", arguments: { path: "note.txt", content: "written" } }],
        [{ type: "tool", name: "read", arguments: { path: "note.txt" } }],
        [{ type: "text", text: "All done." }],
      ],
    },
  ],
});

let root: string;
let provider: InProcessProvider;
let manager: SessionManager | undefined;

const open = () =>
  SessionManager.open({
    databasePath: join(root, "state.sqlite"),
    models: buildModels([fake], {}),
    defaultModel: { provider: "fake", model: "fake-model" },
    sandboxProvider: provider,
    profiles: [profile],
    workdir: join(root, "workspace"),
    logger: silentLogger,
    shell: ["sh", "-c"],
  });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-sessions-"));
  provider = new InProcessProvider(join(root, "workspace"));
  manager = await open();
});
afterEach(async () => {
  await manager?.close();
  await rm(root, { recursive: true, force: true });
});

async function sendAndCollect(m: SessionManager, id: string, text: string) {
  const events: SessionEvent[] = [];
  const watch = await watchSession(
    id,
    await m.conversation(id),
    (e) => events.push(e),
    BACKGROUND_CONTEXT,
  );
  const submission = await m.send(id, text);
  const settled = await submission.wait(BACKGROUND_CONTEXT);
  await new Promise((r) => setTimeout(r, 50));
  await watch.stop();
  return { events, settled };
}

describe("SessionManager", () => {
  it("creates a session without a sandbox, then creates one on the first tool call", async () => {
    const m = manager as SessionManager;
    const session = await m.create("base");
    expect(session).toMatchObject({ profile: "base", archived: false, busy: false, sandbox: null });
    expect(provider.created).toBe(0);

    const { events, settled } = await sendAndCollect(m, session.id, "go");
    expect(settled.status).toBe("done");
    expect(provider.created).toBe(1);
    const bash = events.find((e) => e.type === "tool.finished" && e.name === "bash");
    expect(bash).toMatchObject({
      isError: false,
      output: expect.stringContaining("hello from sandbox"),
    });
    const read = events.find((e) => e.type === "tool.finished" && e.name === "read");
    expect(read).toMatchObject({ output: expect.stringContaining("written") });
    expect(events).toContainEqual({
      type: "assistant.message",
      sessionId: session.id,
      text: "All done.",
    });
    expect(events.at(-1)).toEqual({ type: "done", sessionId: session.id });

    expect(await readFile(join(root, "workspace", "note.txt"), "utf8")).toBe("written");
    expect((await m.get(session.id)).sandbox).toEqual({ provider: "in-process", id: "ip-1" });
  });

  it("persists sessions across a restart and reattaches to the same sandbox", async () => {
    const first = manager as SessionManager;
    const session = await first.create("base");
    await sendAndCollect(first, session.id, "go");
    await first.close();
    manager = await open();

    expect(await manager.list()).toMatchObject([{ id: session.id, sandbox: { id: "ip-1" } }]);
    const { settled } = await sendAndCollect(manager, session.id, "again");
    expect(settled.status).toBe("done");
    expect(provider.created).toBe(1);
  });

  it("recreates a vanished sandbox and tells the agent", async () => {
    const first = manager as SessionManager;
    const session = await first.create("base");
    await sendAndCollect(first, session.id, "go");
    await first.close();
    provider.sandboxes.clear();
    manager = await open();

    const { events, settled } = await sendAndCollect(manager, session.id, "again");
    expect(settled.status).toBe("done");
    expect(provider.created).toBe(2);
    expect(events).toContainEqual({ type: "sandbox.recreated", sessionId: session.id });
    const context = await (await manager.conversation(session.id)).context(BACKGROUND_CONTEXT);
    const texts = context.messages.flatMap((m) => (m.role === "user" ? [m.content] : []));
    expect(texts).toContain(SANDBOX_RECREATED_NOTE);
    expect((await manager.get(session.id)).sandbox?.id).toBe("ip-2");
  });

  it("parks on ask_user until the operator answers", async () => {
    const m = manager as SessionManager;
    const session = await m.create("base");
    const events: SessionEvent[] = [];
    const watch = await watchSession(
      session.id,
      await m.conversation(session.id),
      (e) => events.push(e),
      BACKGROUND_CONTEXT,
    );
    const submission = await m.send(session.id, "please ask me");
    await expect.poll(async () => (await m.get(session.id)).question).toBe("Which branch?");
    expect(events).toContainEqual({
      type: "question",
      sessionId: session.id,
      question: "Which branch?",
    });

    await m.answer(session.id, "main");
    expect((await submission.wait(BACKGROUND_CONTEXT)).status).toBe("done");
    await watch.stop();
    const finished = events.find((e) => e.type === "tool.finished" && e.name === "ask_user");
    expect(finished).toMatchObject({ output: expect.stringContaining("main") });
    await expect(m.answer(session.id, "again")).rejects.toThrow(/no open question/);
  });

  it("archives a session: destroys its sandbox, keeps the transcript, refuses messages", async () => {
    const m = manager as SessionManager;
    const session = await m.create("base");
    await sendAndCollect(m, session.id, "go");
    const archived = await m.archive(session.id);
    expect(archived).toMatchObject({ archived: true, sandbox: null });
    expect(provider.sandboxes.size).toBe(0);
    await expect(m.send(session.id, "more")).rejects.toThrow(/archived/);
    const context = await (await m.conversation(session.id)).context(BACKGROUND_CONTEXT);
    expect(context.messages.length).toBeGreaterThan(0);
  });

  it("rejects unknown profiles and sessions", async () => {
    const m = manager as SessionManager;
    await expect(m.create("nope")).rejects.toThrow(/unknown profile/);
    await expect(m.get("999")).rejects.toThrow(/unknown session/);
    await expect(m.get("../etc")).rejects.toThrow(/unknown session/);
  });

  it("deduplicates a retried message with the same requestId", async () => {
    const m = manager as SessionManager;
    const session = await m.create("base");
    const a = await m.send(session.id, "go", "req-1");
    const b = await m.send(session.id, "go", "req-1");
    expect(b.id).toBe(a.id);
    await a.wait(BACKGROUND_CONTEXT);
  });
});
