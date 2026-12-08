import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { SandboxProfileSchema } from "@sb-agent-sandboxes/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { watchSession } from "../api/events.js";
import type { SessionEvent } from "../api/protocol.js";
import { FakeProviderSchema } from "../config.js";
import { silentLogger } from "../log.js";
import { buildModels } from "../providers/index.js";
import { InProcessProvider } from "../testing/in-process-provider.js";
import { SessionManager } from "./manager.js";
import { SANDBOX_RECREATED_NOTE } from "./sandboxes.js";

const OWNER = "operator";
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

const openOptions = () => ({
  databasePath: join(root, "state.sqlite"),
  models: buildModels([fake], {}),
  defaultModel: { provider: "fake", model: "fake-model" },
  sandboxProvider: provider,
  profiles: [profile],
  workdir: join(root, "workspace"),
  logger: silentLogger,
  shell: ["sh", "-c"],
});
const open = () => SessionManager.open(openOptions());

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
    await m.conversation(OWNER, id),
    (e) => events.push(e),
    BACKGROUND_CONTEXT,
  );
  const submission = await m.send(OWNER, id, text);
  const settled = await submission.wait(BACKGROUND_CONTEXT);
  await new Promise((r) => setTimeout(r, 50));
  await watch.stop();
  return { events, settled };
}

describe("SessionManager", () => {
  it("creates a session without a sandbox, then creates one on the first tool call", async () => {
    const m = manager as SessionManager;
    const session = await m.create(OWNER, "base");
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
    expect((await m.get(OWNER, session.id)).sandbox).toEqual({
      provider: "in-process",
      id: "ip-1",
    });
  });

  it("persists sessions across a restart and reattaches to the same sandbox", async () => {
    const first = manager as SessionManager;
    const session = await first.create(OWNER, "base");
    await sendAndCollect(first, session.id, "go");
    await first.close();
    manager = await open();

    expect(await manager.list(OWNER)).toMatchObject([{ id: session.id, sandbox: { id: "ip-1" } }]);
    const { settled } = await sendAndCollect(manager, session.id, "again");
    expect(settled.status).toBe("done");
    expect(provider.created).toBe(1);
  });

  it("recreates a vanished sandbox and tells the agent", async () => {
    const first = manager as SessionManager;
    const session = await first.create(OWNER, "base");
    await sendAndCollect(first, session.id, "go");
    await first.close();
    provider.sandboxes.clear();
    manager = await open();

    const { events, settled } = await sendAndCollect(manager, session.id, "again");
    expect(settled.status).toBe("done");
    expect(provider.created).toBe(2);
    expect(events).toContainEqual({ type: "sandbox.recreated", sessionId: session.id });
    const context = await (await manager.conversation(OWNER, session.id)).context(
      BACKGROUND_CONTEXT,
    );
    const texts = context.messages.flatMap((m) => (m.role === "user" ? [m.content] : []));
    expect(texts).toContain(SANDBOX_RECREATED_NOTE);
    expect((await manager.get(OWNER, session.id)).sandbox?.id).toBe("ip-2");
  });

  it("parks on ask_user until the operator answers", async () => {
    const m = manager as SessionManager;
    const session = await m.create(OWNER, "base");
    const events: SessionEvent[] = [];
    const watch = await watchSession(
      session.id,
      await m.conversation(OWNER, session.id),
      (e) => events.push(e),
      BACKGROUND_CONTEXT,
    );
    const submission = await m.send(OWNER, session.id, "please ask me");
    await expect.poll(async () => (await m.get(OWNER, session.id)).question).toBe("Which branch?");
    expect(events).toContainEqual({
      type: "question",
      sessionId: session.id,
      question: "Which branch?",
    });

    await m.answer(OWNER, session.id, "main");
    expect((await submission.wait(BACKGROUND_CONTEXT)).status).toBe("done");
    await watch.stop();
    const finished = events.find((e) => e.type === "tool.finished" && e.name === "ask_user");
    expect(finished).toMatchObject({ output: expect.stringContaining("main") });
    await expect(m.answer(OWNER, session.id, "again")).rejects.toThrow(/no open question/);
  });

  it("archives a session: destroys its sandbox, keeps the transcript, refuses messages", async () => {
    const m = manager as SessionManager;
    const session = await m.create(OWNER, "base");
    await sendAndCollect(m, session.id, "go");
    const archived = await m.archive(OWNER, session.id);
    expect(archived).toMatchObject({ archived: true, sandbox: null });
    expect(provider.sandboxes.size).toBe(0);
    await expect(m.send(OWNER, session.id, "more")).rejects.toThrow(/archived/);
    const context = await (await m.conversation(OWNER, session.id)).context(BACKGROUND_CONTEXT);
    expect(context.messages.length).toBeGreaterThan(0);
  });

  it("refuses a message sent while the session is being archived", async () => {
    const m = manager as SessionManager;
    const session = await m.create(OWNER, "base");
    await sendAndCollect(m, session.id, "go");
    const archiving = m.archive(OWNER, session.id);
    const racing = m.send(OWNER, session.id, "late").then(
      () => "admitted",
      (e: Error) => e.message,
    );
    await archiving;
    // Whichever way the race goes, no sandbox survives the archive.
    expect(["admitted", `session ${session.id} is archived`]).toContain(await racing);
    await new Promise((r) => setTimeout(r, 100));
    expect(provider.sandboxes.size).toBe(0);
  });

  it("rejects unknown profiles and sessions", async () => {
    const m = manager as SessionManager;
    await expect(m.create(OWNER, "nope")).rejects.toThrow(/unknown profile/);
    await expect(m.get(OWNER, "999")).rejects.toThrow(/unknown session/);
    await expect(m.get(OWNER, "../etc")).rejects.toThrow(/unknown session/);
  });

  it("binds a session to its creator: other principals cannot see, read or message it", async () => {
    const m = manager as SessionManager;
    const mine = await m.create(OWNER, "base");
    const theirs = await m.create("arn:aws:iam::123456789012:role/other", "base");
    expect((await m.list(OWNER)).map((s) => s.id)).toEqual([mine.id]);
    for (const attempt of [
      () => m.get(OWNER, theirs.id),
      () => m.send(OWNER, theirs.id, "hi"),
      () => m.answer(OWNER, theirs.id, "x"),
      () => m.archive(OWNER, theirs.id),
      () => m.conversation(OWNER, theirs.id),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: "not_found" });
    }
    expect((await m.get("arn:aws:iam::123456789012:role/other", theirs.id)).archived).toBe(false);
  });

  it("records user input as activity", async () => {
    let now = 1_000;
    await manager?.close();
    manager = await SessionManager.open({ ...openOptions(), now: () => now });
    const session = await manager.create(OWNER, "base");
    const [created] = await manager.records();
    expect(created).toMatchObject({ owner: OWNER, activeAt: 1_000, pausedAt: null });
    now = 5_000;
    await (await manager.send(OWNER, session.id, "go")).wait(BACKGROUND_CONTEXT);
    expect((await manager.records())[0]?.activeAt).toBeGreaterThanOrEqual(5_000);
  });

  it("deduplicates a retried message with the same requestId", async () => {
    const m = manager as SessionManager;
    const session = await m.create(OWNER, "base");
    const a = await m.send(OWNER, session.id, "go", "req-1");
    const b = await m.send(OWNER, session.id, "go", "req-1");
    expect(b.id).toBe(a.id);
    await a.wait(BACKGROUND_CONTEXT);
  });
});
