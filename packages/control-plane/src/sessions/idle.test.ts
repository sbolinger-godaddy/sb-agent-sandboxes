import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { SandboxProfileSchema } from "@sb-agent-sandboxes/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeProviderSchema } from "../config.js";
import { silentLogger } from "../log.js";
import { buildModels } from "../providers/index.js";
import { InProcessProvider } from "../testing/in-process-provider.js";
import { DEFAULT_IDLE } from "./idle.js";
import { SessionManager } from "./manager.js";
import { SANDBOX_RECREATED_NOTE } from "./sandboxes.js";

const OWNER = "operator";
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const fake = FakeProviderSchema.parse({
  id: "fake",
  type: "fake",
  scripts: [
    {
      match: "ask",
      turns: [
        [{ type: "tool", name: "bash", arguments: { command: "echo before" } }],
        [{ type: "tool", name: "ask_user", arguments: { question: "Continue?" } }],
        [{ type: "text", text: "ok" }],
      ],
    },
    {
      turns: [
        [{ type: "tool", name: "bash", arguments: { command: "echo work" } }],
        [{ type: "text", text: "done" }],
      ],
    },
  ],
});
const profiles = [
  SandboxProfileSchema.parse({ name: "base", image: "x", egressPolicy: "none" }),
  SandboxProfileSchema.parse({
    name: "quick",
    image: "x",
    egressPolicy: "none",
    idleTimeoutSeconds: 60,
  }),
];

let root: string;
let now: number;
let provider: InProcessProvider;
let manager: SessionManager;

const open = (pauseResume = true) => {
  provider ??= new InProcessProvider(join(root, "workspace"), { pauseResume });
  return SessionManager.open({
    databasePath: join(root, "state.sqlite"),
    models: buildModels([fake], {}),
    defaultModel: { provider: "fake", model: "fake-model" },
    sandboxProvider: provider,
    profiles,
    workdir: join(root, "workspace"),
    logger: silentLogger,
    shell: ["sh", "-c"],
    now: () => now,
    // The test drives ticks itself; the interval never fires within a test.
    idle: { ...DEFAULT_IDLE, checkIntervalMs: 3_600_000 },
  });
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-idle-"));
  now = Date.UTC(2026, 11, 7);
  provider = undefined as unknown as InProcessProvider;
});
afterEach(async () => {
  await manager?.close();
  await rm(root, { recursive: true, force: true });
});

async function run(id: string, text: string) {
  await (await manager.send(OWNER, id, text)).wait(BACKGROUND_CONTEXT);
}
const tick = () => manager.idle?.tick() as ReturnType<NonNullable<SessionManager["idle"]>["tick"]>;
const record = async (id: string) => (await manager.records()).find((r) => r.id === id);

describe("IdleScheduler", () => {
  it("pauses after the idle timeout (default 10 minutes), not before", async () => {
    manager = await open();
    const { id } = await manager.create(OWNER, "base");
    await run(id, "go");
    now += 9 * MIN;
    expect(await tick()).toEqual({ paused: [], deleted: [] });
    now += 1 * MIN;
    expect(await tick()).toEqual({ paused: [id], deleted: [] });
    expect(provider.calls).toEqual(["pause ip-1"]);
    expect(await record(id)).toMatchObject({ pausedAt: now, sandbox: { id: "ip-1" } });
    expect(await tick()).toEqual({ paused: [], deleted: [] });
  });

  it("honours a profile's idleTimeoutSeconds", async () => {
    manager = await open();
    const { id } = await manager.create(OWNER, "quick");
    await run(id, "go");
    now += 1 * MIN;
    expect((await tick()).paused).toEqual([id]);
  });

  it("restarts the clock on user input", async () => {
    manager = await open();
    const { id } = await manager.create(OWNER, "base");
    await run(id, "go");
    now += 8 * MIN;
    await run(id, "more");
    now += 8 * MIN;
    expect((await tick()).paused).toEqual([]);
    now += 2 * MIN;
    expect((await tick()).paused).toEqual([id]);
  });

  it("resumes a paused sandbox on the next message, files intact", async () => {
    manager = await open();
    const { id } = await manager.create(OWNER, "base");
    await run(id, "go");
    now += 10 * MIN;
    await tick();
    await run(id, "again");
    expect(provider.calls).toEqual(["pause ip-1", "resume ip-1"]);
    expect(await record(id)).toMatchObject({ pausedAt: null, sandbox: { id: "ip-1" } });
    expect(provider.created).toBe(1);
  });

  it("deletes a sandbox paused for 7 days, keeps the conversation, recreates on the next message", async () => {
    manager = await open();
    const { id } = await manager.create(OWNER, "base");
    await run(id, "go");
    now += 10 * MIN;
    await tick();
    now += 7 * DAY - MIN;
    expect((await tick()).deleted).toEqual([]);
    now += MIN;
    expect(await tick()).toEqual({ paused: [], deleted: [id] });
    expect(provider.calls).toEqual(["pause ip-1", "destroy ip-1"]);
    expect(provider.sandboxes.size).toBe(0);
    expect(await record(id)).toMatchObject({
      sandbox: null,
      retiredSandbox: "ip-1",
      pausedAt: null,
    });

    await run(id, "back");
    expect(provider.created).toBe(2);
    const context = await (await manager.conversation(OWNER, id)).context(BACKGROUND_CONTEXT);
    const texts = context.messages.flatMap((m) => (m.role === "user" ? [m.content] : []));
    expect(texts).toContain("go");
    expect(texts).toContain(SANDBOX_RECREATED_NOTE);
    expect(await record(id)).toMatchObject({ sandbox: { id: "ip-2" }, retiredSandbox: null });
  });

  it("keeps its deadlines across a control plane restart", async () => {
    manager = await open();
    const { id } = await manager.create(OWNER, "base");
    await run(id, "go");
    now += 6 * MIN;
    await manager.close();
    now += 4 * MIN;
    manager = await open();
    // Not reset by the restart: due now, 10 minutes after the last activity.
    expect((await tick()).paused).toEqual([id]);
    const pausedAt = now;
    now += 3 * DAY;
    await manager.close();
    now += 4 * DAY;
    manager = await open();
    expect((await record(id))?.pausedAt).toBe(pausedAt);
    expect((await tick()).deleted).toEqual([id]);
  });

  it("never pauses a session whose agent is working, and treats a parked question as idle", async () => {
    manager = await open();
    const { id } = await manager.create(OWNER, "base");
    const submission = await manager.send(OWNER, id, "please ask");
    await expect.poll(async () => (await manager.get(OWNER, id)).question).toBe("Continue?");
    now += 10 * MIN;
    expect((await tick()).paused).toEqual([id]);
    await manager.answer(OWNER, id, "yes");
    expect((await submission.wait(BACKGROUND_CONTEXT)).status).toBe("done");
  });

  it("starts the delete clock for a sandbox that is already not running, then frees it", async () => {
    manager = await open();
    const { id } = await manager.create(OWNER, "base");
    await run(id, "go");
    // The host was stopped, or the control plane crashed between pause and commit.
    const box = provider.sandboxes.get("ip-1") as { state: string };
    box.state = "stopped";
    now += 10 * MIN;
    expect(await tick()).toEqual({ paused: [], deleted: [] });
    expect((await record(id))?.pausedAt).toBe(now);
    now += 7 * DAY;
    expect((await tick()).deleted).toEqual([id]);
    expect(provider.sandboxes.size).toBe(0);
  });

  it("does nothing for providers without pause/resume", async () => {
    manager = await open(false);
    const { id } = await manager.create(OWNER, "base");
    await run(id, "go");
    now += 30 * DAY;
    expect(await tick()).toEqual({ paused: [], deleted: [] });
    expect(provider.calls).toEqual([]);
    expect((await record(id))?.sandbox).toMatchObject({ id: "ip-1" });
  });

  it("skips archived sessions and sessions without a sandbox", async () => {
    manager = await open();
    const fresh = await manager.create(OWNER, "base");
    const archived = await manager.create(OWNER, "base");
    await run(archived.id, "go");
    await manager.archive(OWNER, archived.id);
    now += 30 * DAY;
    expect(await tick()).toEqual({ paused: [], deleted: [] });
    expect((await record(fresh.id))?.sandbox).toBeNull();
  });
});
