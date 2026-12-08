/**
 * Sessions: one Pi Durable conversation plus zero-or-one sandbox each, all in
 * one SQLite file. Opening the manager reopens that file and calls
 * `harness.resume()`, so a run the previous process left unfinished (for
 * example, killed mid-tool-call) continues on its own.
 *
 * Trust: callers (the local API) are authenticated before they get here
 * and pass their `Principal.id` as `owner`. Every session is bound to the
 * principal that created it: another principal gets `not_found` for it, as
 * for a session that does not exist, so it cannot even learn the id is taken.
 * Message text is passed to the model and the transcript only, never logged.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  type Conversation,
  type ConversationId,
  createRegistry,
  Harness,
  LiveDoc,
  type LiveState,
  type Submission,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import type { SandboxProfile, SandboxProvider } from "@sb-agent-sandboxes/core";
import {
  ANSWER_KEY,
  AnswerSignal,
  ASK_USER_TOOL,
  sandboxAgentExtension,
} from "../agent/extension.js";
import type { Logger } from "../log.js";
import { IdleScheduler, type IdleSchedulerOptions } from "./idle.js";
import { SandboxPool } from "./sandboxes.js";
import { type SessionRecord, SessionsDoc } from "./store.js";

const ctx = BACKGROUND_CONTEXT;

/** A request the caller got wrong (unknown session, archived, nothing to answer). */
export class SessionError extends Error {
  override readonly name = "SessionError";
  constructor(
    readonly code: "not_found" | "archived" | "unknown_profile" | "no_question",
    message: string,
  ) {
    super(message);
  }
}

export interface SessionSummary {
  id: string;
  profile: string;
  createdAt: number;
  archived: boolean;
  /** A run is working on input. */
  busy: boolean;
  /** Open `ask_user` question, if the agent is waiting for the operator. */
  question?: string;
  sandbox: { provider: string; id: string } | null;
}

export interface SessionManagerOptions {
  /** SQLite file holding every conversation and the session index. */
  databasePath: string;
  models: Models;
  defaultModel: { provider: string; model: string };
  sandboxProvider: SandboxProvider;
  profiles: readonly SandboxProfile[];
  /** Working directory of the agent inside every sandbox. */
  workdir: string;
  logger: Logger;
  /** Shell for `bash` tool commands inside the sandbox. Default `["bash", "-c"]`. */
  shell?: readonly string[];
  /** Clock for activity timestamps and the idle scheduler. Default `Date.now`. */
  now?: () => number;
  /** Pause idle sandboxes and delete long-paused ones (`idle.ts`). Off when absent. */
  idle?: IdleSchedulerOptions;
}

export class SessionManager {
  /** Present when `options.idle` is set. */
  readonly idle: IdleScheduler | undefined;

  private constructor(
    readonly harness: Harness,
    private readonly pool: SandboxPool,
    private readonly options: SessionManagerOptions,
  ) {
    this.idle = options.idle
      ? new IdleScheduler(options.idle, {
          sessions: this,
          pool,
          profiles: new Map(options.profiles.map((p) => [p.name, p])),
          pauseResume: options.sandboxProvider.capabilities.pauseResume,
          logger: options.logger,
          ...(options.now ? { now: options.now } : {}),
        })
      : undefined;
  }

  static async open(options: SessionManagerOptions): Promise<SessionManager> {
    const registry = createRegistry();
    registry.install(CodingTools);
    registry.install(sandboxAgentExtension(options.workdir));
    let harness: Harness | undefined;
    const pool = new SandboxPool({
      harness: () => {
        if (!harness) throw new Error("harness not open");
        return harness;
      },
      provider: options.sandboxProvider,
      profiles: new Map(options.profiles.map((p) => [p.name, p])),
      workdir: options.workdir,
      logger: options.logger,
      ...(options.shell ? { shell: options.shell } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    const storage = await openNodeSqliteStorage(options.databasePath);
    harness = await Harness.open(
      storage,
      {
        models: options.models,
        registry,
        identity: { attribution: null },
        // Built per tool call; touching no sandbox until the tool actually runs something.
        env: ({ conversationId, cwd }) => pool.env(String(conversationId), cwd),
        onReport: (report) => {
          const message =
            report.error instanceof Error ? report.error.message : String(report.error);
          options.logger.warn("harness report", {
            kind: report.kind,
            sessionId: "task" in report ? report.task?.conversationId : undefined,
            error: message.slice(0, 300),
          });
        },
      },
      ctx,
    );
    const manager = new SessionManager(harness, pool, options);
    harness.resume();
    manager.idle?.start();
    return manager;
  }

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  async create(owner: string, profileName: string): Promise<SessionSummary> {
    if (!this.options.profiles.some((p) => p.name === profileName)) {
      throw new SessionError("unknown_profile", `unknown profile ${profileName}`);
    }
    const { provider, model } = this.options.defaultModel;
    const conversation = await this.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { model: { provider, modelId: model }, cwd: this.options.workdir },
        init: async (tx, id) => {
          const doc = await tx.doc(SessionsDoc);
          const now = this.now;
          doc.sessions[String(id)] = {
            id: String(id),
            profile: profileName,
            createdAt: now,
            archived: false,
            sandbox: null,
            owner,
            activeAt: now,
            pausedAt: null,
            retiredSandbox: null,
          };
        },
      },
      ctx,
    );
    const summary = await this.get(owner, String(conversation.id));
    this.options.logger.info("session created", { sessionId: summary.id, profile: profileName });
    return summary;
  }

  /** The caller's own sessions. */
  async list(owner: string): Promise<SessionSummary[]> {
    const records = (await this.records()).filter((r) => r.owner === owner);
    return Promise.all(records.map((r) => this.summarize(r)));
  }

  async get(owner: string, id: string): Promise<SessionSummary> {
    return this.summarize(await this.record(id, owner));
  }

  /**
   * Durably admits a user message. `requestId` makes retries idempotent: a
   * second submit with the same id returns the first submission.
   */
  async send(owner: string, id: string, text: string, requestId?: string): Promise<Submission> {
    const record = await this.record(id, owner);
    if (record.archived) throw new SessionError("archived", `session ${id} is archived`);
    const conversation = await this.conversation(owner, id);
    await this.touch(id);
    return conversation.submit(
      {
        type: "input",
        content: text,
        ...(requestId ? { requestId: `api:${id}:${requestId}` } : {}),
      },
      ctx,
    );
  }

  /** Answers the agent's open `ask_user` question. */
  async answer(owner: string, id: string, text: string): Promise<void> {
    await this.record(id, owner);
    const live = await this.harness.snapshot(LiveDoc, Number(id) as ConversationId, ctx);
    const slot = openQuestion(live);
    if (!slot?.taskId) throw new SessionError("no_question", `session ${id} has no open question`);
    await this.touch(id);
    const result = await this.harness.signal(slot.taskId, AnswerSignal, ANSWER_KEY, { text }, ctx);
    if (result !== "delivered") {
      throw new SessionError(
        "no_question",
        `the question was already answered or closed (${result})`,
      );
    }
  }

  /** Stops any run, destroys the sandbox, and marks the session archived. The transcript stays. */
  async archive(owner: string, id: string): Promise<SessionSummary> {
    await this.record(id, owner);
    // Archived first: a message arriving meanwhile is refused, and a tool
    // call already running cannot create a sandbox (the pool checks the
    // flag), so nothing outlives the release below.
    await this.harness.commit(async (tx) => {
      const session = (await tx.doc(SessionsDoc)).sessions[id];
      if (session) session.archived = true;
    }, ctx);
    await (await this.conversation(owner, id)).abort(ctx);
    await this.pool.release(id);
    this.options.logger.info("session archived", { sessionId: id });
    return this.get(owner, id);
  }

  async conversation(owner: string, id: string): Promise<Conversation> {
    await this.record(id, owner);
    const conversation = await this.harness.conversation(Number(id) as ConversationId, ctx);
    if (!conversation) throw new SessionError("not_found", `session ${id} has no conversation`);
    return conversation;
  }

  /** Closes guest connections and the database. Sandboxes are left running for the next process. */
  async close(): Promise<void> {
    await this.idle?.stop();
    await this.pool.close();
    await this.harness.close(ctx);
  }

  /** Every session record, oldest first. */
  async records(): Promise<SessionRecord[]> {
    const doc = await this.harness.snapshot(SessionsDoc, ctx);
    return Object.values(doc?.sessions ?? {}).sort((a, b) => Number(a.id) - Number(b.id));
  }

  /** Records user input or agent activity now (the idle scheduler's clock starts again). */
  async touch(id: string): Promise<void> {
    const now = this.now;
    await this.harness.commit(async (tx) => {
      const session = (await tx.doc(SessionsDoc)).sessions[id];
      if (session && session.activeAt < now) session.activeAt = now;
    }, ctx);
  }

  /** A session's record; a session owned by another principal is reported as unknown. */
  private async record(id: string, owner: string): Promise<SessionRecord> {
    const doc = await this.harness.snapshot(SessionsDoc, ctx);
    const record = /^\d+$/.test(id) ? doc?.sessions[id] : undefined;
    if (!record || record.owner !== owner) {
      throw new SessionError("not_found", `unknown session ${id}`);
    }
    return record;
  }

  private async summarize(record: SessionRecord): Promise<SessionSummary> {
    const live = await this.harness.snapshot(LiveDoc, Number(record.id) as ConversationId, ctx);
    const question = questionText(openQuestion(live));
    return {
      id: record.id,
      profile: record.profile,
      createdAt: record.createdAt,
      archived: record.archived,
      busy: live?.run !== undefined,
      ...(question === undefined ? {} : { question }),
      sandbox: record.sandbox ? { ...record.sandbox } : null,
    };
  }
}

type Slot = NonNullable<LiveState["tools"]>[number];

/** The parked `ask_user` call of the current round, if any. */
export function openQuestion(live: Readonly<LiveState> | undefined): Slot | undefined {
  return live?.tools?.find((slot) => slot.name === ASK_USER_TOOL && slot.status === "sleeping");
}

export function questionText(slot: Slot | undefined): string | undefined {
  const details = slot?.details;
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const question = details.question;
    if (typeof question === "string") return question;
  }
  return undefined;
}
