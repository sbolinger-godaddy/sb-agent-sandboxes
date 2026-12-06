import { defineDoc } from "@earendil-works/pi-durable";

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
}

export interface SessionsState {
  [key: string]: Record<string, SessionRecord>;
  sessions: Record<string, SessionRecord>;
}

/**
 * Session index, stored in the same Pi Durable storage as the conversations
 * and changed in the same atomic commits, so a session and its conversation
 * never disagree after a crash.
 */
export const SessionsDoc = defineDoc<SessionsState>({
  kind: "sb.sessions",
  version: 1,
  scope: "session",
  initial: () => ({ sessions: {} }),
  // Small and rarely written: store every change as a complete base.
  checkpointWhen: () => true,
});
