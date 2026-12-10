/**
 * End to end against a real Docker daemon: the control plane runs as a child
 * process (`sb serve`), the fake provider drives the agent, tools run in a
 * Docker sandbox, and the test talks only through the local API.
 *
 * Opt in with SB_DOCKER_TESTS=1 after building (`pnpm test:docker` does
 * both). Skips when the flag is unset or no daemon is reachable.
 * SB_DOCKER_TEST_IMAGE overrides the image; it must provide `node` >= 22
 * and `bash`.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ApiClient } from "@sb-agent-sandboxes/client";
import type { SessionEvent } from "@sb-agent-sandboxes/control-plane";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const IMAGE = process.env.SB_DOCKER_TEST_IMAGE ?? "node:22-bookworm-slim";
const NETWORK = "sb-sandboxes-e2e";
const UPLINK = "sb-egress-uplink-e2e";
const SB_BIN = fileURLToPath(new URL("../bin/sb.mjs", import.meta.url));

function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], {
      stdio: "ignore",
      timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}

const enabled = process.env.SB_DOCKER_TESTS === "1" && dockerAvailable();
if (process.env.SB_DOCKER_TESTS === "1" && !enabled) {
  console.warn("SB_DOCKER_TESTS=1 but no Docker daemon is reachable; skipping the e2e test");
}

/** The fake model's scripts: a tool tour, and a long command to kill the control plane in. */
const providers = [
  {
    id: "fake",
    type: "fake",
    scripts: [
      {
        match: "CHECK",
        turns: [
          [{ type: "tool", name: "bash", arguments: { command: "cat note.txt" } }],
          [{ type: "text", text: "The file is still there." }],
        ],
      },
      {
        match: "EGRESS",
        turns: [
          [
            {
              type: "tool",
              name: "bash",
              arguments: {
                command:
                  'env | grep -c ^HTTPS_PROXY=; node --no-warnings -e \'fetch("https://registry.npmjs.org/", {signal: AbortSignal.timeout(15000)}).then(async r => console.log("status " + r.status + " " + (await r.text()).trim()), e => console.log("fetch failed"))\'',
              },
            },
          ],
          [{ type: "text", text: "Checked egress." }],
        ],
      },
      {
        match: "SLOW",
        turns: [
          [
            {
              type: "tool",
              name: "bash",
              arguments: { command: "echo slow-start; sleep 5; echo slow-end" },
            },
          ],
          [{ type: "text", text: "Resumed after the restart." }],
        ],
      },
      {
        turns: [
          [{ type: "tool", name: "bash", arguments: { command: "echo hello from sandbox" } }],
          [{ type: "tool", name: "write", arguments: { path: "note.txt", content: "round trip" } }],
          [{ type: "tool", name: "read", arguments: { path: "note.txt" } }],
          [{ type: "text", text: "I wrote note.txt and read it back." }],
        ],
      },
    ],
  },
];

describe.skipIf(!enabled)("control plane end to end (real docker)", () => {
  let dir: string;
  let configPath: string;
  let port: number;
  let plane: ChildProcess | undefined;
  let logs = "";
  const sandboxIds = new Set<string>();

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-e2e-"));
    configPath = join(dir, "sb.config.json");
    port = 20_000 + Math.floor(Math.random() * 20_000);
    await writeFile(
      configPath,
      JSON.stringify({
        stateDir: "./state",
        api: { host: "127.0.0.1", port },
        sandbox: { type: "docker", network: NETWORK },
        // Egress is on: every sandbox's only way out is the broker, under
        // policy "none" (deny everything), with the audit log in the state dir.
        egress: { uplinkNetwork: UPLINK, audit: { stderr: false } },
        profiles: [{ name: "base", image: IMAGE, cpu: 1, memoryMb: 512, egressPolicy: "none" }],
        egressPolicies: [{ name: "none", rules: [] }],
        providers,
        defaultModel: { provider: "fake", model: "fake-model" },
      }),
    );
  });

  afterAll(async () => {
    plane?.kill("SIGKILL");
    // This run's sandboxes, their relays and per-sandbox networks, then the shared networks.
    const docker = (args: string[]) => {
      try {
        execFileSync("docker", args, { stdio: "ignore" });
      } catch {
        // Already gone, or never created.
      }
    };
    for (const id of sandboxIds) {
      docker(["rm", "-f", id, `${id}-egress`]);
      docker(["network", "rm", `${id}-net`]);
    }
    docker(["network", "rm", NETWORK]);
    docker(["network", "rm", UPLINK]);
    await rm(dir, { recursive: true, force: true });
  });

  /** Starts `sb serve` and waits until the API answers. */
  async function start(): Promise<ApiClient> {
    plane = spawn(process.execPath, [SB_BIN, "--config", configPath, "serve"], {
      stdio: ["ignore", "ignore", "pipe"],
      // No provider keys or other secrets: the fake provider needs none.
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
    });
    plane.stderr?.on("data", (chunk: Buffer) => {
      logs += chunk.toString("utf8");
    });
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const token = (await readFile(join(dir, "state", "api-token"), "utf8")).trim();
        const client = new ApiClient(`http://127.0.0.1:${port}`, token);
        await client.listSessions();
        return client;
      } catch (error) {
        if (plane.exitCode !== null) throw new Error(`control plane exited:\n${logs}`);
        if (Date.now() > deadline)
          throw new Error(`control plane did not start: ${error}\n${logs}`);
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }

  async function stopHard(): Promise<void> {
    const child = plane as ChildProcess;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    plane = undefined;
  }

  /** Collects events until `until` matches one of them. */
  function collect(client: ApiClient, id: string, until: (e: SessionEvent) => boolean) {
    const events: SessionEvent[] = [];
    let resolveDone: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const subscription = client.subscribe(id, (event) => {
      events.push(event);
      if (until(event)) resolveDone();
    });
    return { events, done, subscription };
  }

  const withTimeout = <T>(promise: Promise<T>, ms: number, what: string) =>
    Promise.race([
      promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`timed out waiting for ${what}\n${logs}`)), ms),
      ),
    ]);

  it("runs tools in a Docker sandbox and survives a kill mid-tool-call", {
    timeout: 240_000,
  }, async () => {
    let client = await start();
    const session = await client.createSession("base");
    expect(session.sandbox).toBeNull();

    // 1. A full tool tour, streamed over the API.
    const tour = collect(client, session.id, (e) => e.type === "done" || e.type === "error");
    await tour.subscription.opened;
    await client.sendMessage(session.id, "show me the tools");
    await withTimeout(tour.done, 120_000, "the first run");
    tour.subscription.close();

    const bash = tour.events.find((e) => e.type === "tool.finished" && e.name === "bash");
    expect(bash).toMatchObject({
      isError: false,
      output: expect.stringContaining("hello from sandbox"),
    });
    expect(
      tour.events.some((e) => e.type === "tool.output" && e.text.includes("hello from sandbox")),
    ).toBe(true);
    const read = tour.events.find((e) => e.type === "tool.finished" && e.name === "read");
    expect(read).toMatchObject({ isError: false, output: expect.stringContaining("round trip") });
    expect(tour.events).toContainEqual({
      type: "assistant.message",
      sessionId: session.id,
      text: "I wrote note.txt and read it back.",
    });
    expect(tour.events.at(-1)).toEqual({ type: "done", sessionId: session.id });

    const sandboxId = (await client.getSession(session.id)).sandbox?.id;
    expect(sandboxId).toMatch(/^sb-[0-9a-f]{12}$/);
    sandboxIds.add(sandboxId as string);

    // 2. Kill the control plane while a tool call is running.
    const slow = collect(
      client,
      session.id,
      (e) => e.type === "tool.output" && e.text.includes("slow-start"),
    );
    await slow.subscription.opened;
    await client.sendMessage(session.id, "SLOW: run the long command", "slow-1");
    await withTimeout(slow.done, 60_000, "the slow command to start");
    await stopHard();

    // 3. Restart: the run resumes on its own, in the same sandbox.
    client = await start();
    const resumed = collect(client, session.id, (e) => e.type === "done" || e.type === "error");
    await resumed.subscription.opened;
    // A client retrying the same request after the crash must not submit twice.
    await client.sendMessage(session.id, "SLOW: run the long command", "slow-1");
    await expect
      .poll(async () => (await client.getSession(session.id)).busy, {
        timeout: 120_000,
        interval: 500,
      })
      .toBe(false);
    resumed.subscription.close();

    // 4. The same sandbox is reattached: the file from step 1 is still there.
    const check = collect(client, session.id, (e) => e.type === "done" || e.type === "error");
    await check.subscription.opened;
    await client.sendMessage(session.id, "CHECK the file");
    await withTimeout(check.done, 60_000, "the check run");
    check.subscription.close();
    expect(check.events.find((e) => e.type === "tool.finished")).toMatchObject({
      isError: false,
      output: expect.stringContaining("round trip"),
    });
    expect((await client.getSession(session.id)).sandbox?.id).toBe(sandboxId);
    expect(logs).toContain("sandbox reattached");

    // 5. Egress after the restart: the reattached sandbox's only way out is
    // the new broker, which denies everything under policy "none" and audits it.
    const egress = collect(client, session.id, (e) => e.type === "done" || e.type === "error");
    await egress.subscription.opened;
    await client.sendMessage(session.id, "EGRESS check");
    await withTimeout(egress.done, 60_000, "the egress run");
    egress.subscription.close();
    const probe = egress.events.find((e) => e.type === "tool.finished");
    expect(probe).toMatchObject({ isError: false });
    // The proxy is configured, and the broker refused the request.
    expect((probe as { output: string }).output).toMatch(/^1\n/);
    expect((probe as { output: string }).output).not.toContain("status 200");
    const audit = (await readFile(join(dir, "state", "egress", "egress-audit.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(audit).toContainEqual(
      expect.objectContaining({
        sandboxId,
        host: "registry.npmjs.org",
        decision: "deny",
        reason: "no rule matches",
        injected: false,
      }),
    );

    // The interrupted bash call was reported to the agent, which then answered.
    const transcript = await transcriptOf(dir, session.id);
    const slowMessages = transcript.users.filter((text) => text.includes("SLOW"));
    expect(slowMessages).toEqual(["SLOW: run the long command"]);
    expect(
      transcript.toolResults.some((r) => r.name === "bash" && /interrupted/.test(r.text)),
    ).toBe(true);
    expect(transcript.assistants).toContain("Resumed after the restart.");
    expect(logs).not.toContain("run the long command");
  });
});

/**
 * Reads the session's transcript straight from the control plane database
 * (the API streams events, it does not serve history yet). Opened read-only
 * after the control plane has gone idle.
 */
async function transcriptOf(dir: string, sessionId: string) {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { Harness, createRegistry } = await import("@earendil-works/pi-durable");
  const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
  const { createModels } = await import("@earendil-works/pi-ai");
  const storage = await openNodeSqliteStorage(join(dir, "state", "control-plane.sqlite"));
  const harness = await Harness.open(
    storage,
    { models: createModels(), registry: createRegistry(), readOnly: true },
    BACKGROUND_CONTEXT,
  );
  try {
    const conversation = await harness.conversation(Number(sessionId) as never, BACKGROUND_CONTEXT);
    const { messages } = await (conversation as NonNullable<typeof conversation>).context(
      BACKGROUND_CONTEXT,
    );
    const text = (content: unknown) =>
      typeof content === "string"
        ? content
        : (content as { type: string; text?: string }[]).map((b) => b.text ?? "").join("");
    return {
      users: messages.flatMap((m) => (m.role === "user" ? [text(m.content)] : [])),
      assistants: messages.flatMap((m) =>
        m.role === "assistant" && text(m.content) ? [text(m.content)] : [],
      ),
      toolResults: messages.flatMap((m) =>
        m.role === "toolResult" ? [{ name: m.toolName, text: text(m.content) }] : [],
      ),
    };
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}
