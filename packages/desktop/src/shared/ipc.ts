/**
 * The typed contract between the renderer and the main process. The
 * renderer reaches the main process only through `window.sb` (the preload
 * bridge); it never holds credentials and never opens a network connection.
 * Types only: this file must not import Node or Electron.
 */

import type { Transcript } from "@sb-agent-sandboxes/client/transcript";
import type { SessionSummary } from "@sb-agent-sandboxes/control-plane/client";

export type { SessionSummary, Transcript };

export interface Settings {
  /** Named profile from `~/.aws/config`. */
  awsProfile: string;
  region: string;
  /** The sandbox host's EC2 instance id. */
  instanceId: string;
  /** API port on the host's loopback. */
  hostPort: number;
  /**
   * SSM session document. `AWS-StartPortForwardingSession` (default) takes
   * the host port; the deployment's own `<name>-api-port-forward` pins it
   * and is the only one the generated operator policy allows.
   */
  ssmDocument: string;
  /** SigV4 audience; empty for the server default. */
  audience: string;
  /** Sandbox profile a new session uses unless you pick another. */
  defaultProfile: string;
  /** Sandbox profile names used before (the API has no profiles endpoint). */
  recentProfiles: string[];
}

export type ConnectionStatus =
  | { state: "disconnected" }
  | { state: "starting"; detail: string }
  | { state: "connected"; localPort: number }
  | { state: "reconnecting"; detail: string; attempt: number }
  | { state: "sso-expired"; profile: string; command: string; stderr: string }
  | { state: "error"; message: string; stderr?: string };

export type SubscriptionStatus =
  | { state: "connecting"; attempt: number }
  | { state: "open" }
  | { state: "retrying"; inMs: number; error: string }
  | { state: "stopped"; error: string; status?: number };

export interface SessionView {
  session: SessionSummary;
  transcript: Transcript;
  subscription: SubscriptionStatus;
}

/** Errors cross IPC as values, so the renderer sees a message, not a stack. */
export type Result<T> = { ok: true; value: T } | { ok: false; error: string; status?: number };

export interface SbBridge {
  getSettings(): Promise<Settings>;
  saveSettings(settings: Partial<Settings>): Promise<Settings>;
  listAwsProfiles(): Promise<string[]>;

  connect(): Promise<Result<void>>;
  disconnect(): Promise<void>;
  connectionStatus(): Promise<ConnectionStatus>;
  onConnectionStatus(listener: (status: ConnectionStatus) => void): () => void;

  listSessions(): Promise<Result<SessionSummary[]>>;
  createSession(profile: string): Promise<Result<SessionSummary>>;
  archiveSession(id: string): Promise<Result<SessionSummary>>;

  /** Starts (or joins) the event subscription and returns the cached transcript. */
  openSession(id: string): Promise<Result<SessionView>>;
  closeSession(id: string): Promise<void>;
  sendMessage(id: string, text: string): Promise<Result<void>>;
  answer(id: string, text: string): Promise<Result<void>>;
  onSessionUpdate(listener: (view: SessionView) => void): () => void;
  /** A notification was clicked: show this session. */
  onFocusSession(listener: (id: string) => void): () => void;
  copyText(text: string): Promise<void>;
}

/** IPC channel names: one place, so main and preload cannot drift. */
export const Channels = {
  getSettings: "settings:get",
  saveSettings: "settings:save",
  listAwsProfiles: "aws:profiles",
  connect: "conn:connect",
  disconnect: "conn:disconnect",
  connectionStatus: "conn:status",
  connectionStatusEvent: "conn:status-event",
  listSessions: "sessions:list",
  createSession: "sessions:create",
  archiveSession: "sessions:archive",
  openSession: "session:open",
  closeSession: "session:close",
  sendMessage: "session:send",
  answer: "session:answer",
  sessionUpdateEvent: "session:update-event",
  focusSessionEvent: "session:focus-event",
  copyText: "clipboard:copy",
} as const;
