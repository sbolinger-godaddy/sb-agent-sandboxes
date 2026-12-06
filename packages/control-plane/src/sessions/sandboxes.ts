/**
 * Zero-or-one sandbox per session, created lazily on the first guest
 * connection a tool needs, and found again after a restart.
 *
 * Lifecycle (PLAN.md "Lifecycle"):
 * - no binding: create a sandbox from the session's profile, store the
 *   binding (provider + sandbox id) in the session record;
 * - binding, sandbox still there and running: reattach;
 * - binding, sandbox gone or dead: destroy what is left, create a fresh
 *   one, and tell the agent its working copy was recreated (step 5). The
 *   new binding and the note are committed together.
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

  constructor(private readonly options: SandboxPoolOptions) {}

  /** The session's execution environment. Cheap: no sandbox is touched until a tool uses it. */
  env(sessionId: string, cwd?: string): SandboxExecutionEnv {
    const slot = this.slot(sessionId);
    if (cwd !== undefined) slot.env.cwd = cwd;
    return slot.env;
  }

  /** Destroys the session's sandbox, if any, and clears its binding. */
  async release(sessionId: string): Promise<void> {
    const slot = this.slots.get(sessionId);
    this.slots.delete(sessionId);
    await slot?.channel.close();
    const record = await this.record(sessionId);
    const sandbox =
      slot?.sandbox ??
      (record?.sandbox && record.sandbox.provider === this.options.provider.name
        ? await this.attach(record)
        : undefined);
    await sandbox?.destroy();
    await this.options.harness().commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      const session = doc.sessions[sessionId];
      if (session) session.sandbox = null;
    }, ctx);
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
    slot.ensuring ??= this.ensure(sessionId, slot).finally(() => {
      slot.ensuring = undefined;
    });
    return (await slot.ensuring).connect();
  }

  private async ensure(sessionId: string, slot: Slot): Promise<Sandbox> {
    if (slot.sandbox && (await slot.sandbox.status()).state === "running") return slot.sandbox;
    const record = await this.record(sessionId);
    if (!record) throw new Error(`unknown session ${sessionId}`);
    if (record.archived) throw new Error(`session ${sessionId} is archived`);

    const previous = record.sandbox;
    if (previous) {
      const existing =
        previous.provider === this.options.provider.name ? await this.attach(record) : undefined;
      const state = existing ? (await existing.status()).state : "destroyed";
      if (existing && state === "running") {
        this.options.logger.info("sandbox reattached", { sessionId, sandboxId: existing.id });
        slot.sandbox = existing;
        return existing;
      }
      this.options.logger.warn("sandbox gone; recreating", {
        sessionId,
        sandboxId: previous.id,
        state,
      });
      await existing?.destroy().catch(() => {});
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
      if (session) session.sandbox = binding;
    }, ctx);
    slot.sandbox = sandbox;
    return sandbox;
  }

  private async attach(record: SessionRecord): Promise<Sandbox | undefined> {
    const profile = this.options.profiles.get(record.profile);
    if (!record.sandbox || !profile) return undefined;
    return this.options.provider.attach(record.sandbox.id, profile);
  }

  private async record(sessionId: string): Promise<SessionRecord | undefined> {
    const doc = await this.options.harness().snapshot(SessionsDoc, ctx);
    return doc?.sessions[sessionId];
  }
}
