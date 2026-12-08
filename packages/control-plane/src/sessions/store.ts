import { defineDoc, type JsonObject } from "@earendil-works/pi-durable";

/** Where a session's sandbox lives, so a restarted control plane can reattach. */
export interface SandboxBinding {
  [key: string]: string;
  provider: string;
  id: string;
}

export interface SessionRecord {
  [key: string]: string | number | boolean | SandboxBinding | null;
  /** The Pi Durable conversation id, as a string. Also the session id. */
  id: string;
  profile: string;
  createdAt: number;
  archived: boolean;
  sandbox: SandboxBinding | null;
  /**
   * `Principal.id` of the caller that created the session. Only that
   * principal may see, read or message it (PLAN.md: "Sessions are bound to
   * the identity that created them").
   */
  owner: string;
  /**
   * Last user input or observed agent activity (ms since the epoch). The
   * idle scheduler derives its timers from this, so a restart neither resets
   * nor skips them.
   */
  activeAt: number;
  /** When the idle scheduler paused the sandbox; `null` while it runs. */
  pausedAt: number | null;
  /**
   * Id of a sandbox the scheduler deleted after `deleteAfter`. The next
   * sandbox for this session is then created with the "recreated" note
   * (PLAN.md lifecycle step 5), exactly as if the old one had vanished.
   */
  retiredSandbox: string | null;
}

export interface SessionsState {
  [key: string]: Record<string, SessionRecord>;
  sessions: Record<string, SessionRecord>;
}

/**
 * Principal of sessions created before sessions were bound to principals.
 * Every one of them was created through the single operator bearer token,
 * whose principal is `operator`.
 */
export const LEGACY_OWNER = "operator";

/**
 * Session index, stored in the same Pi Durable storage as the conversations
 * and changed in the same atomic commits, so a session and its conversation
 * never disagree after a crash.
 *
 * Version 2 adds `owner` and the idle scheduler's timestamps.
 */
export const SessionsDoc = defineDoc<SessionsState>({
  kind: "sb.sessions",
  version: 2,
  scope: "session",
  initial: () => ({ sessions: {} }),
  migrate: (value: JsonObject) => {
    const sessions = (value.sessions ?? {}) as Record<string, JsonObject>;
    const migrated: Record<string, SessionRecord> = {};
    for (const [id, record] of Object.entries(sessions)) {
      migrated[id] = {
        ...(record as unknown as SessionRecord),
        owner: typeof record.owner === "string" ? record.owner : LEGACY_OWNER,
        // Upgrade time, not creation time: otherwise every existing sandbox
        // would be paused on the scheduler's first tick after the upgrade.
        activeAt: typeof record.activeAt === "number" ? record.activeAt : Date.now(),
        pausedAt: typeof record.pausedAt === "number" ? record.pausedAt : null,
        retiredSandbox: typeof record.retiredSandbox === "string" ? record.retiredSandbox : null,
      };
    }
    return { sessions: migrated };
  },
  // Small and rarely written: store every change as a complete base.
  checkpointWhen: () => true,
});
