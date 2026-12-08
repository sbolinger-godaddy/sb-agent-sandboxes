/**
 * Zero-or-one sandbox per session, created lazily on the first guest
 * connection a tool needs, and found again after a restart.
 *
 * Lifecycle (PLAN.md "Lifecycle"):
 * - no binding: create a sandbox from the session's profile, store the
 *   binding (provider + sandbox id) in the session record;
 * - binding, sandbox still there and running: reattach;
 * - binding, sandbox paused (by the idle scheduler): resume it, with its
 *   processes and files intact (step 4);
 * - binding, sandbox gone or dead, or deleted by the idle scheduler
 *   (`retiredSandbox`): destroy what is left, create a fresh one, and tell
 *   the agent its working copy was recreated (step 5). The new binding and
 *   the note are committed together.
 *
 * Every operation that changes a session's sandbox (ensure, pause, retire,
 * release) runs under a per-session lock, so a message arriving while the
 * scheduler pauses a sandbox waits for the pause and then resumes it.
 *
 * Trust: the provider is trusted; everything read from the sandbox is not
 * (see `GuestChannel`). Nothing from the control plane's environment or
 * secret backend is passed to the provider or the guest.
 */
import type { Duplex } from "node:stream";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import type { Sandbox, SandboxProfile, SandboxProvider } from "@sb-agent-sandboxes/core";
import type { Logger } from "../log.js";
import { SandboxExecutionEnv } from "../sandbox/execution-env.js";
import { GuestChannel } from "../sandbox/guest-channel.js";
import { type SessionRecord, SessionsDoc } from "./store.js";

/** Entry kind of the note telling the agent its sandbox was recreated. */
export const SANDBOX_RECREATED_KIND = "sb.sandbox-recreated";

export const SANDBOX_RECREATED_NOTE =
  "[control plane] Your previous sandbox no longer exists, so a fresh one was created from the session's profile. Files you created or changed earlier are gone; re-create or re-fetch anything you still need before continuing.";

export interface SandboxPoolOptions {
  harness: () => Harness;
  provider: SandboxProvider;
  profiles: ReadonlyMap<string, SandboxProfile>;
  workdir: string;
  logger: Logger;
  /** Shell for string commands inside the sandbox. Default `["bash", "-c"]`. */
  shell?: readonly string[];
  now?: () => number;
}

interface Slot {
  channel: GuestChannel;
  env: SandboxExecutionEnv;
  sandbox?: Sandbox;
  /** In-flight `ensure`, so concurrent tool calls share one sandbox. */
  ensuring?: Promise<Sandbox>;
}

const ctx = BACKGROUND_CONTEXT;

export class SandboxPool {
  private readonly slots = new Map<string, Slot>();
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly options: SandboxPoolOptions) {}

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Runs `fn` after every earlier locked operation on this session has settled. */
  private locked<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(sessionId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.catch(() => {});
    this.locks.set(sessionId, tail);
    void tail.then(() => {
      if (this.locks.get(sessionId) === tail) this.locks.delete(sessionId);
    });
    return run;
  }

  /** The session's execution environment. Cheap: no sandbox is touched until a tool uses it. */
  env(sessionId: string, cwd?: string): SandboxExecutionEnv {
    const slot = this.slot(sessionId);
    if (cwd !== undefined) slot.env.cwd = cwd;
    return slot.env;
  }

  /** Destroys the session's sandbox, if any, and clears its binding. */
  async release(sessionId: string): Promise<void> {
    await this.locked(sessionId, async () => {
      const slot = this.slots.get(sessionId);
      this.slots.delete(sessionId);
      await slot?.channel.close();
      const record = await this.record(sessionId);
      const sandbox = slot?.sandbox ?? (record ? await this.attach(record) : undefined);
      await sandbox?.destroy();
      await this.update(sessionId, (session) => {
        session.sandbox = null;
        session.pausedAt = null;
        session.retiredSandbox = null;
      });
    });
  }

  /**
   * Pauses the session's running sandbox if `stillIdle()` (checked under the
   * lock, so input that arrived meanwhile wins) and records when. Resolves
   * whether it paused. Requires `capabilities.pauseResume`.
   */
  async pause(sessionId: string, stillIdle: () => Promise<boolean>): Promise<boolean> {
    return this.locked(sessionId, async () => {
      const record = await this.record(sessionId);
      if (!record?.sandbox || record.archived || record.pausedAt !== null) return false;
      const sandbox = this.slots.get(sessionId)?.sandbox ?? (await this.attach(record));
      const state = sandbox ? (await sandbox.status()).state : "destroyed";
      if (state === "paused" || state === "stopped" || state === "destroyed") {
        // Already not running (a crash between pause and commit, or the
        // host was stopped): start the delete clock now, so retire() frees
        // it after `deleteAfter` instead of never.
        await this.update(sessionId, (session) => {
          session.pausedAt = this.now;
        });
        return false;
      }
      if (!sandbox || state !== "running") return false;
      if (!(await stillIdle())) return false;
      await this.dropChannel(sessionId);
      await sandbox.pause();
      await this.update(sessionId, (session) => {
        session.pausedAt = this.now;
      });
      return true;
    });
  }

  /**
   * Deletes the session's paused (or dead) sandbox (freeing its disk,
   * snapshot and address slot) and clears the binding. The conversation stays; the next
   * guest connection creates a fresh sandbox with the "recreated" note.
   */
  async retire(sessionId: string): Promise<boolean> {
    return this.locked(sessionId, async () => {
      const record = await this.record(sessionId);
      if (!record?.sandbox || record.pausedAt === null) return false;
      const sandbox = this.slots.get(sessionId)?.sandbox ?? (await this.attach(record));
      await this.dropChannel(sessionId);
      await sandbox?.destroy();
      const retired = record.sandbox.id;
      await this.update(sessionId, (session) => {
        session.sandbox = null;
        session.pausedAt = null;
        session.retiredSandbox = retired;
      });
      return true;
    });
  }

  /**
   * Forgets the session's channel and handle, closing its guest connection:
   * a paused or deleted VM's connection is dead, and the next tool call
   * builds a fresh channel that resumes or recreates the sandbox.
   */
  private async dropChannel(sessionId: string): Promise<void> {
    const slot = this.slots.get(sessionId);
    this.slots.delete(sessionId);
    await slot?.channel.close();
  }

  /** Closes guest connections (processes started over them are killed by the guest). Sandboxes stay. */
  async close(): Promise<void> {
    await Promise.allSettled([...this.slots.values()].map((slot) => slot.channel.close()));
    this.slots.clear();
  }

  private slot(sessionId: string): Slot {
    let slot = this.slots.get(sessionId);
    if (!slot) {
      const channel = new GuestChannel({
        connect: () => this.connect(sessionId),
        onEvent: (event) => {
          const log =
            event.kind === "protocol_error" ? this.options.logger.warn : this.options.logger.info;
          log(`guest ${event.kind}`, { sessionId, detail: event.detail });
        },
      });
      slot = {
        channel,
        env: new SandboxExecutionEnv({
          id: `sandbox-session-${sessionId}`,
          cwd: this.options.workdir,
          channel,
          ...(this.options.shell ? { shell: this.options.shell } : {}),
        }),
      };
      this.slots.set(sessionId, slot);
    }
    return slot;
  }

  private async connect(sessionId: string): Promise<Duplex> {
    const slot = this.slot(sessionId);
    slot.ensuring ??= this.locked(sessionId, () => this.ensure(sessionId, slot)).finally(() => {
      slot.ensuring = undefined;
    });
    return (await slot.ensuring).connect();
  }

  private async ensure(sessionId: string, slot: Slot): Promise<Sandbox> {
    if (slot.sandbox && (await slot.sandbox.status()).state === "running") return slot.sandbox;
    const record = await this.record(sessionId);
    if (!record) throw new Error(`unknown session ${sessionId}`);
    if (record.archived) throw new Error(`session ${sessionId} is archived`);

    const previous =
      record.sandbox ??
      (record.retiredSandbox
        ? { provider: this.options.provider.name, id: record.retiredSandbox }
        : null);
    if (record.sandbox) {
      const existing = slot.sandbox ?? (await this.attach(record));
      const state = existing ? (await existing.status()).state : "destroyed";
      if (existing && state === "running") {
        this.options.logger.info("sandbox reattached", { sessionId, sandboxId: existing.id });
        slot.sandbox = existing;
        return existing;
      }
      if (existing && state === "paused" && this.options.provider.capabilities.pauseResume) {
        await existing.resume();
        this.options.logger.info("sandbox resumed", { sessionId, sandboxId: existing.id });
        await this.update(sessionId, (session) => {
          session.pausedAt = null;
          session.activeAt = Math.max(session.activeAt, this.now);
        });
        slot.sandbox = existing;
        return existing;
      }
      this.options.logger.warn("sandbox gone; recreating", {
        sessionId,
        sandboxId: record.sandbox.id,
        state,
      });
      await existing?.destroy().catch(() => {});
    } else if (previous) {
      this.options.logger.info("sandbox was deleted while idle; recreating", {
        sessionId,
        sandboxId: previous.id,
      });
    }

    const profile = this.options.profiles.get(record.profile);
    if (!profile) throw new Error(`session ${sessionId} uses unknown profile ${record.profile}`);
    const sandbox = await this.options.provider.create(profile);
    this.options.logger.info("sandbox created", { sessionId, sandboxId: sandbox.id });
    const binding = { provider: this.options.provider.name, id: sandbox.id };
    const harness = this.options.harness();
    const conversation = await harness.conversation(Number(sessionId) as ConversationId, ctx);
    await harness.commit(async (tx) => {
      if (previous && conversation) {
        // Placed after the current tool round, so the agent reads it before its next step.
        await conversation.admit(tx, {
          type: "write",
          entry: {
            kind: SANDBOX_RECREATED_KIND,
            data: { previous: previous.id, current: sandbox.id },
            model: [{ role: "user", content: SANDBOX_RECREATED_NOTE, timestamp: Date.now() }],
          },
        });
      }
      const doc = await tx.doc(SessionsDoc);
      const session = doc.sessions[sessionId];
      if (session) {
        session.sandbox = binding;
        session.pausedAt = null;
        session.retiredSandbox = null;
      }
    }, ctx);
    slot.sandbox = sandbox;
    return sandbox;
  }

  /** A handle to the bound sandbox, if this provider made it and it still exists. */
  private async attach(record: SessionRecord): Promise<Sandbox | undefined> {
    const profile = this.options.profiles.get(record.profile);
    if (!record.sandbox || !profile) return undefined;
    if (record.sandbox.provider !== this.options.provider.name) return undefined;
    return this.options.provider.attach(record.sandbox.id, profile);
  }

  private async update(sessionId: string, change: (session: SessionRecord) => void) {
    await this.options.harness().commit(async (tx) => {
      const session = (await tx.doc(SessionsDoc)).sessions[sessionId];
      if (session) change(session);
    }, ctx);
  }

  private async record(sessionId: string): Promise<SessionRecord | undefined> {
    const doc = await this.options.harness().snapshot(SessionsDoc, ctx);
    return doc?.sessions[sessionId];
  }
}
