/**
 * The idle scheduler (PLAN.md "Lifecycle", steps 3 to 5): per session,
 *
 * - no agent activity and no user input for `timeoutSeconds` (or the
 *   profile's `idleTimeoutSeconds`): `pause()` the sandbox, when the
 *   provider has `pauseResume`; otherwise leave it running;
 * - paused for `deleteAfterSeconds`: `destroy()` it and clear the binding.
 *   That frees the snapshot, the root filesystem and the address slot. The
 *   conversation stays, and the next tool call creates a fresh sandbox with
 *   the "working copy was recreated" note (step 5).
 *
 * The next guest connection after a pause resumes the sandbox (step 4).
 *
 * Durable: the scheduler holds no timers of its own. Every tick derives
 * what is due from timestamps in the session record (`activeAt`,
 * `pausedAt`), which are committed with the session, so a control plane
 * restart neither resets nor skips a deadline. User input sets `activeAt`
 * (`SessionManager.send` / `answer`); a running agent keeps it current, one
 * tick at a time.
 *
 * "Agent activity" is a run in progress. A run parked on `ask_user` with no
 * other tool call unfinished is waiting for the operator, not working, so it
 * counts as idle: its sandbox can be paused, and the parked question
 * survives (it lives in the conversation, not the VM).
 *
 * Pausing closes the guest connection (Firecracker resets vsock on restore
 * anyway), and the guest kills the process group of every command started
 * over a closed connection (`Sandbox.connect()` contract). Processes that
 * must survive a pause, such as dev servers, need their own session
 * (`setsid`), as they need to survive any reconnect.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, LiveDoc } from "@earendil-works/pi-durable";
import type { SandboxProfile } from "@sb-agent-sandboxes/core";
import type { Logger } from "../log.js";
import { openQuestion, type SessionManager } from "./manager.js";
import type { SandboxPool } from "./sandboxes.js";
import type { SessionRecord } from "./store.js";

const ctx = BACKGROUND_CONTEXT;

export interface IdleSchedulerOptions {
  /** Pause after this long without activity. */
  timeoutSeconds: number;
  /** Delete a paused sandbox after this long. */
  deleteAfterSeconds: number;
  /** How often to look. */
  checkIntervalMs: number;
}

export const DEFAULT_IDLE: IdleSchedulerOptions = {
  timeoutSeconds: 600,
  deleteAfterSeconds: 7 * 24 * 3600,
  checkIntervalMs: 30_000,
};

export interface IdleSchedulerDeps {
  sessions: SessionManager;
  pool: SandboxPool;
  profiles: ReadonlyMap<string, SandboxProfile>;
  pauseResume: boolean;
  logger: Logger;
  now?: () => number;
}

/** What one tick did, for logs and tests. */
export interface TickResult {
  paused: string[];
  deleted: string[];
}

export class IdleScheduler {
  private timer: NodeJS.Timeout | undefined;
  private ticking: Promise<TickResult> | undefined;

  constructor(
    private readonly options: IdleSchedulerOptions,
    private readonly deps: IdleSchedulerDeps,
  ) {}

  private get now(): number {
    return (this.deps.now ?? Date.now)();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.options.checkIntervalMs);
    this.timer.unref();
    void this.tick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.ticking?.catch(() => {});
  }

  /** One pass over every session. Overlapping calls share the pass in flight. */
  tick(): Promise<TickResult> {
    this.ticking ??= this.pass().finally(() => {
      this.ticking = undefined;
    });
    return this.ticking;
  }

  private async pass(): Promise<TickResult> {
    const result: TickResult = { paused: [], deleted: [] };
    for (const record of await this.deps.sessions.records()) {
      if (record.archived || !record.sandbox) continue;
      try {
        await this.check(record, result);
      } catch (error) {
        this.deps.logger.warn("idle scheduler failed for a session", {
          sessionId: record.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return result;
  }

  private async check(record: SessionRecord, result: TickResult): Promise<void> {
    const now = this.now;
    if (record.pausedAt !== null) {
      if (now - record.pausedAt >= this.options.deleteAfterSeconds * 1000) {
        if (await this.deps.pool.retire(record.id)) {
          result.deleted.push(record.id);
          this.deps.logger.info("idle sandbox deleted", {
            sessionId: record.id,
            sandboxId: record.sandbox?.id,
          });
        }
      }
      return;
    }
    if (await this.working(record.id)) {
      // The agent is active: its clock restarts now (durably, for restarts).
      await this.deps.sessions.touch(record.id);
      return;
    }
    if (!this.deps.pauseResume) return;
    const timeout =
      this.deps.profiles.get(record.profile)?.idleTimeoutSeconds ?? this.options.timeoutSeconds;
    if (now - record.activeAt < timeout * 1000) return;
    const stillIdle = async () => {
      const latest = (await this.deps.sessions.records()).find((r) => r.id === record.id);
      return (
        latest !== undefined &&
        now - latest.activeAt >= timeout * 1000 &&
        !(await this.working(record.id))
      );
    };
    if (await this.deps.pool.pause(record.id, stillIdle)) {
      result.paused.push(record.id);
      this.deps.logger.info("idle sandbox paused", {
        sessionId: record.id,
        sandboxId: record.sandbox?.id,
      });
    }
  }

  /**
   * A run is in progress, unless all it is doing is waiting on the
   * operator: every unfinished tool call is the parked `ask_user`. A tool
   * running next to a parked question (parallel calls) still counts as work.
   */
  private async working(sessionId: string): Promise<boolean> {
    const live = await this.deps.sessions.harness.snapshot(
      LiveDoc,
      Number(sessionId) as ConversationId,
      ctx,
    );
    if (live?.run === undefined) return false;
    const question = openQuestion(live);
    if (!question) return true;
    const unfinished = (live.tools ?? []).filter((slot) => slot.status !== "done");
    return unfinished.some((slot) => slot !== question);
  }
}
