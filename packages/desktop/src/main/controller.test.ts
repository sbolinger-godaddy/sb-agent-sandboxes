/**
 * The controller end to end, without Electron and without AWS: the fake
 * `aws` CLI forwards to the real API server (SigV4 auth, with a fake STS
 * that verifies signatures), and the controller drives it as the app does.
 */
import { join } from "node:path";
import {
  type ApiServer,
  buildModels,
  FakeProviderSchema,
  SessionManager,
  SigV4Authenticator,
  silentLogger,
  startApiServer,
} from "@sb-agent-sandboxes/control-plane";
import {
  type FakeSts,
  InProcessProvider,
  startFakeSts,
} from "@sb-agent-sandboxes/control-plane/testing";
import { SandboxProfileSchema } from "@sb-agent-sandboxes/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ConnectionStatus, SessionView } from "../shared/ipc.js";
import { Controller } from "./controller.js";
import { SettingsStore } from "./settings.js";
import { tempDir, withFakeAws } from "./testing/helpers.js";
import { TranscriptCache } from "./transcript-cache.js";

const identity = {
  accessKeyId: "AKIADESKTOPEXAMPLE",
  secretAccessKey: "desktop-secret-example",
  sessionToken: "desktop-session-token-example",
  arn: "arn:aws:sts::123456789012:assumed-role/sb-operator/desktop",
};

let dir: string;
let aws: string;
let sts: FakeSts;
let sessions: SessionManager;
let server: ApiServer;
let serverPort: number;
const controllers: Controller[] = [];

beforeAll(async () => {
  ({ dir, aws } = await withFakeAws());
  sts = await startFakeSts([identity]);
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
          [{ type: "tool", name: "bash", arguments: { command: "echo from-the-sandbox" } }],
          [{ type: "text", text: "Finished." }],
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
    authenticator: new SigV4Authenticator({
      region: "us-east-1",
      allow: ["arn:aws:iam::123456789012:role/sb-operator"],
      stsEndpoint: sts.url,
    }),
    logger: silentLogger,
    host: "127.0.0.1",
    port: 0,
  });
  serverPort = Number(new URL(server.url).port);
});
afterEach(async () => {
  await Promise.all(controllers.splice(0).map((c) => c.disconnect()));
});
afterAll(async () => {
  await server?.close();
  await sessions?.close();
  await sts?.close();
  await tempDir.cleanup();
});

async function setup(mode = "forward", secretAccessKey = identity.secretAccessKey) {
  const userData = await tempDir.make("sb-desktop-userdata-");
  const settings = new SettingsStore(userData);
  await settings.load();
  await settings.update({
    awsProfile: "ops",
    region: "us-east-1",
    instanceId: "i-0123456789abcdef0",
    hostPort: 7878,
  });
  const statuses: ConnectionStatus[] = [];
  const views: SessionView[] = [];
  const questions: string[] = [];
  const cache = new TranscriptCache(join(userData, "transcripts"));
  const controller = new Controller({
    settings,
    cache,
    awsPath: aws,
    env: {
      PATH: process.env.PATH,
      FAKE_AWS_MODE: mode,
      FAKE_AWS_TARGET: `127.0.0.1:${serverPort}`,
      FAKE_AWS_STATE: join(userData, "state"),
    },
    stsEndpoint: sts.url,
    credentials: async () => ({ ...identity, secretAccessKey }),
    onConnectionStatus: (s) => statuses.push(s),
    onSessionUpdate: (v) => views.push(v),
    onQuestion: (_id, q) => questions.push(q),
    updateIntervalMs: 5,
  });
  controllers.push(controller);
  return { controller, statuses, views, questions, settings, cache, userData };
}

describe("Controller", () => {
  it("connects through the forward, lists, creates, streams and caches a transcript", async () => {
    const { controller, statuses, views, settings, cache } = await setup();
    expect(await controller.connect()).toEqual({ ok: true, value: undefined });
    expect(statuses.map((s) => s.state)).toEqual([
      "disconnected",
      "starting",
      "starting",
      "connected",
    ]);

    const created = await controller.createSession("base");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(settings.get().recentProfiles).toEqual(["base"]);
    const listed = await controller.listSessions();
    expect(listed.ok && listed.value.map((s) => s.id)).toContain(created.value.id);

    const opened = await controller.openSession(created.value.id);
    expect(opened.ok).toBe(true);
    await expect.poll(() => views.at(-1)?.subscription.state).toBe("open");
    expect((await controller.sendMessage(created.value.id, "go")).ok).toBe(true);
    await expect
      .poll(() => views.at(-1)?.transcript.items.at(-1)?.kind, { timeout: 15_000 })
      .toBe("done");
    const transcript = views.at(-1)?.transcript;
    expect(transcript?.items.map((i) => i.kind)).toEqual(["user", "tool", "assistant", "done"]);
    expect(views.at(-1)?.session.busy).toBe(false);

    // Closing the connection saves the transcript; reopening shows it.
    await controller.disconnect();
    const cached = await cache.load("us-east-1_i-0123456789abcdef0", created.value.id);
    expect(cached.items.map((i) => i.kind)).toEqual(["user", "tool", "assistant", "done"]);

    const archived = await (async () => {
      await controller.connect();
      return controller.archiveSession(created.value.id);
    })();
    expect(archived.ok && archived.value.archived).toBe(true);
  });

  it("surfaces a question, notifies, and continues after the answer", async () => {
    const { controller, views, questions } = await setup();
    expect((await controller.connect()).ok).toBe(true);
    const created = await controller.createSession("base");
    if (!created.ok) throw new Error(created.error);
    const id = created.value.id;
    await controller.openSession(id);
    await expect.poll(() => views.at(-1)?.subscription.state).toBe("open");
    await controller.sendMessage(id, "please ask me");
    await expect.poll(() => questions, { timeout: 15_000 }).toEqual(["Which branch?"]);
    await expect.poll(() => views.at(-1)?.transcript.question).toBe("Which branch?");
    expect(views.at(-1)?.session.question).toBe("Which branch?");
    expect((await controller.answer(id, "main")).ok).toBe(true);
    await expect
      .poll(() => views.at(-1)?.transcript.items.at(-1)?.kind, { timeout: 15_000 })
      .toBe("done");
    expect(views.at(-1)?.transcript.question).toBeUndefined();
    expect(views.at(-1)?.session.question).toBeUndefined();
    // A second answer has no open question to go to.
    expect(await controller.answer(id, "again")).toMatchObject({ ok: false, status: 409 });
  });

  it("reports an expired SSO session with the login command", async () => {
    const { controller, statuses } = await setup("sso-expired");
    const result = await controller.connect();
    expect(result.ok).toBe(false);
    expect(statuses.at(-1)).toMatchObject({
      state: "sso-expired",
      profile: "ops",
      command: "aws sso login --profile ops",
    });
  });

  it("explains a 401 from the API and stops the forward", async () => {
    const { controller, statuses } = await setup("forward", "wrong-secret");
    const result = await controller.connect();
    expect(result).toMatchObject({ ok: false, status: 401 });
    expect(statuses.at(-1)).toMatchObject({ state: "error" });
    expect((statuses.at(-1) as { message: string }).message).toMatch(/api\.auth\.allow/);
    expect(controller.connectionStatus().state).toBe("error");
  });

  it("refuses to connect without a profile, region and instance id", async () => {
    const { controller, settings } = await setup();
    await settings.update({ instanceId: "" });
    expect(await controller.connect()).toMatchObject({
      ok: false,
      error: "set the instance id first",
    });
  });

  it("comes back after the forward dies, and resubscribes open sessions", async () => {
    const { controller, statuses, views } = await setup("die-once");
    expect((await controller.connect()).ok).toBe(true);
    const created = await controller.createSession("base");
    if (!created.ok) throw new Error(created.error);
    await controller.openSession(created.value.id);
    await expect
      .poll(() => statuses.filter((s) => s.state === "connected").length, { timeout: 10_000 })
      .toBe(2);
    expect(statuses.some((s) => s.state === "reconnecting")).toBe(true);
    await expect.poll(() => views.at(-1)?.subscription.state, { timeout: 10_000 }).toBe("open");
    expect((await controller.listSessions()).ok).toBe(true);
  });
});
