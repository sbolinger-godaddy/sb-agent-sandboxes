/**
 * The main process's state: settings, the SSM port-forward, the API client
 * and one event subscription per opened session. No Electron imports, so
 * it runs under vitest; `index.ts` wires it to windows, IPC and
 * notifications.
 *
 * Credentials live only here. The API client signs each request with the
 * AWS credential chain for the chosen profile (`sigv4Auth`); the renderer
 * gets results, never credentials.
 */
import { randomUUID } from "node:crypto";
import {
  ApiClient,
  ApiError,
  type SessionEvent,
  type SessionSummary,
  sigv4Auth,
  watchSession,
} from "@sb-agent-sandboxes/client";
import { type TranscriptAction, transcriptReducer } from "@sb-agent-sandboxes/client/transcript";
import type { AwsCredentialIdentityProvider } from "@smithy/types";
import type {
  ConnectionStatus,
  Result,
  SessionView,
  Settings,
  SubscriptionStatus,
} from "../shared/ipc.js";
import {
  classifyFailure,
  PortForward,
  PortForwardError,
  type PortForwardOptions,
  type PortForwardStatus,
  ssoLoginCommand,
} from "./port-forward.js";
import { missingForConnect, rememberProfile, type SettingsStore } from "./settings.js";
import { hostKey, type TranscriptCache } from "./transcript-cache.js";

export interface ForwardLike {
  start(): Promise<number>;
  stop(): Promise<void>;
  killNow(): void;
  on(event: "status", listener: (status: PortForwardStatus) => void): unknown;
}

export interface ControllerOptions {
  settings: SettingsStore;
  cache: TranscriptCache;
  /** Path to the AWS CLI, for the port-forward. */
  awsPath?: string;
  /** Environment for the AWS CLI child. */
  env?: NodeJS.ProcessEnv;
  /** Tests: replace the port-forward. */
  createForward?: (options: PortForwardOptions) => ForwardLike;
  /** Tests: credentials instead of the profile's chain. */
  credentials?: AwsCredentialIdentityProvider;
  /** Must match the server's `api.auth.stsEndpoint`; default regional. */
  stsEndpoint?: string;
  onConnectionStatus(status: ConnectionStatus): void;
  onSessionUpdate(view: SessionView): void;
  /** The agent asked a question in `sessionId`. */
  onQuestion(sessionId: string, question: string): void;
  /** Coalesce transcript updates to the renderer (ms). Default 50. */
  updateIntervalMs?: number;
}

interface OpenSession {
  view: SessionView;
  watch: { close(): void };
  saveTimer?: ReturnType<typeof setTimeout>;
  updateTimer?: ReturnType<typeof setTimeout>;
}

const REQUEST_TIMEOUT_MS = 30_000;

export class Controller {
  private status: ConnectionStatus = { state: "disconnected" };
  private forward: ForwardLike | undefined;
  private client: ApiClient | undefined;
  private host = "";
  private readonly open = new Map<string, OpenSession>();
  /** Bumped on every connect/disconnect, so late callbacks from an old connection are ignored. */
  private generation = 0;

  constructor(private readonly options: ControllerOptions) {}

  connectionStatus(): ConnectionStatus {
    return this.status;
  }

  async connect(): Promise<Result<void>> {
    await this.disconnect();
    const generation = ++this.generation;
    const settings = this.options.settings.get();
    const missing = missingForConnect(settings);
    if (missing.length > 0) {
      const message = `set the ${missing.join(", ")} first`;
      this.setStatus({ state: "error", message });
      return { ok: false, error: message };
    }
    this.host = hostKey(settings.region, settings.instanceId);
    this.setStatus({ state: "starting", detail: "starting the SSM port-forward" });
    const forwardOptions: PortForwardOptions = {
      profile: settings.awsProfile,
      region: settings.region,
      instanceId: settings.instanceId,
      hostPort: settings.hostPort,
      document: settings.ssmDocument,
      ...(this.options.awsPath ? { awsPath: this.options.awsPath } : {}),
      ...(this.options.env ? { env: this.options.env } : {}),
    };
    const forward = (this.options.createForward ?? ((o) => new PortForward(o)))(forwardOptions);
    this.forward = forward;
    forward.on("status", (status) => {
      if (generation === this.generation) this.onForwardStatus(status, settings);
    });
    let localPort: number;
    try {
      localPort = await forward.start();
    } catch (error) {
      if (generation !== this.generation) return { ok: false, error: "cancelled" };
      this.forward = undefined;
      return this.fail(error, settings);
    }
    if (generation !== this.generation) return { ok: false, error: "cancelled" };
    this.client = this.makeClient(localPort, settings);
    this.setStatus({ state: "starting", detail: `testing the API on local port ${localPort}` });
    try {
      await this.client.listSessions();
    } catch (error) {
      if (generation !== this.generation) return { ok: false, error: "cancelled" };
      const result = this.fail(error, settings);
      await this.disconnect({ keepStatus: true });
      return result;
    }
    if (generation !== this.generation) return { ok: false, error: "cancelled" };
    this.setStatus({ state: "connected", localPort });
    return { ok: true, value: undefined };
  }

  async disconnect(options: { keepStatus?: boolean } = {}): Promise<void> {
    this.generation++;
    for (const id of [...this.open.keys()]) await this.stopWatching(id);
    this.client = undefined;
    const forward = this.forward;
    this.forward = undefined;
    await forward?.stop();
    if (!options.keepStatus) this.setStatus({ state: "disconnected" });
  }

  /** On app exit: no awaiting, just make sure the child dies. */
  killNow(): void {
    this.forward?.killNow();
  }

  async listSessions(): Promise<Result<SessionSummary[]>> {
    return this.call(async (client) => (await client.listSessions()).sessions);
  }

  async createSession(profile: string): Promise<Result<SessionSummary>> {
    const result = await this.call((client) => client.createSession(profile));
    if (result.ok) {
      await this.options.settings.update(rememberProfile(this.options.settings.get(), profile));
    }
    return result;
  }

  async archiveSession(id: string): Promise<Result<SessionSummary>> {
    const result = await this.call((client) => client.archive(id));
    if (result.ok) {
      const open = this.open.get(id);
      if (open) {
        open.view = { ...open.view, session: result.value };
        this.options.onSessionUpdate(open.view);
      }
      await this.stopWatching(id);
    }
    return result;
  }

  /** Starts watching (or returns the watched view) with the cached transcript. */
  async openSession(id: string): Promise<Result<SessionView>> {
    const existing = this.open.get(id);
    if (existing) return { ok: true, value: existing.view };
    const client = this.client;
    if (!client) return { ok: false, error: "not connected" };
    const summary = await this.call((c) => c.getSession(id));
    if (!summary.ok) return summary;
    if (this.open.has(id)) return { ok: true, value: (this.open.get(id) as OpenSession).view };
    const transcript = await this.options.cache.load(this.host, id);
    const entry: OpenSession = {
      view: {
        session: summary.value,
        transcript,
        subscription: { state: "connecting", attempt: 1 },
      },
      watch: { close() {} },
    };
    this.open.set(id, entry);
    if (!summary.value.archived) entry.watch = this.watch(client, id, entry);
    return { ok: true, value: entry.view };
  }

  async sendMessage(id: string, text: string): Promise<Result<void>> {
    // One id for every attempt: a resend after a lost response is not a second message.
    const requestId = randomUUID();
    return this.call(async (client) => {
      try {
        await client.sendMessage(id, text, requestId);
      } catch (error) {
        if (error instanceof ApiError) throw error;
        await client.sendMessage(id, text, requestId);
      }
    });
  }

  async answer(id: string, text: string): Promise<Result<void>> {
    return this.call(async (client) => {
      await client.answer(id, text);
    });
  }

  private watch(client: ApiClient, id: string, entry: OpenSession): { close(): void } {
    return watchSession(client, id, {
      onEvent: (event) => {
        this.apply(entry, event);
        entry.view = { ...entry.view, session: followEvent(entry.view.session, event) };
        if (event.type === "question") {
          this.options.onQuestion(id, entry.view.transcript.question ?? "");
        }
      },
      onSync: (session, reconnected) => {
        const known = entry.view.transcript.question;
        entry.view = { ...entry.view, session };
        this.apply(entry, {
          type: "client.resync",
          busy: session.busy,
          gap: reconnected,
          ...(session.question !== undefined ? { question: session.question } : {}),
        });
        // A question that arrived while disconnected is news; one that was
        // already open when the session was opened is on screen anyway.
        const question = entry.view.transcript.question;
        if (reconnected && question !== undefined && question !== known) {
          this.options.onQuestion(id, question);
        }
      },
      onState: (state: SubscriptionStatus) => {
        entry.view = { ...entry.view, subscription: state };
        this.scheduleUpdate(entry, true);
      },
    });
  }

  private apply(entry: OpenSession, action: TranscriptAction): void {
    entry.view = { ...entry.view, transcript: transcriptReducer(entry.view.transcript, action) };
    this.scheduleUpdate(entry, false);
    this.scheduleSave(entry);
  }

  private scheduleUpdate(entry: OpenSession, immediate: boolean): void {
    if (immediate) {
      if (entry.updateTimer) clearTimeout(entry.updateTimer);
      entry.updateTimer = undefined;
      this.options.onSessionUpdate(entry.view);
      return;
    }
    if (entry.updateTimer) return;
    entry.updateTimer = setTimeout(() => {
      entry.updateTimer = undefined;
      this.options.onSessionUpdate(entry.view);
    }, this.options.updateIntervalMs ?? 50);
  }

  private scheduleSave(entry: OpenSession): void {
    if (entry.saveTimer) return;
    entry.saveTimer = setTimeout(() => {
      entry.saveTimer = undefined;
      void this.save(entry);
    }, 1_000);
  }

  private async save(entry: OpenSession): Promise<void> {
    try {
      await this.options.cache.save(this.host, entry.view.session.id, entry.view.transcript);
    } catch {
      // The cache is a convenience; a failed write loses history, not state.
    }
  }

  private async stopWatching(id: string): Promise<void> {
    const entry = this.open.get(id);
    if (!entry) return;
    this.open.delete(id);
    entry.watch.close();
    if (entry.updateTimer) clearTimeout(entry.updateTimer);
    if (entry.saveTimer) clearTimeout(entry.saveTimer);
    await this.save(entry);
  }

  private onForwardStatus(status: PortForwardStatus, settings: Settings): void {
    switch (status.state) {
      case "restarting":
        this.setStatus({
          state: "reconnecting",
          detail: `port-forward exited (${status.reason}); restarting in ${Math.round(status.inMs / 1000)} s`,
          attempt: status.attempt,
        });
        return;
      case "ready": {
        if (this.status.state === "starting") return; // connect() reports it
        this.client = this.makeClient(status.localPort, settings);
        // The watchers hold the old client and port: start them again.
        for (const [id, entry] of this.open) {
          entry.watch.close();
          if (!entry.view.session.archived) entry.watch = this.watch(this.client, id, entry);
        }
        this.setStatus({ state: "connected", localPort: status.localPort });
        return;
      }
      case "failed":
        if (this.status.state === "starting") return; // connect() reports it
        this.fail(status.error, settings);
        for (const entry of this.open.values()) entry.watch.close();
        return;
      default:
        return;
    }
  }

  private makeClient(localPort: number, settings: Settings): ApiClient {
    return new ApiClient(
      `http://127.0.0.1:${localPort}`,
      sigv4Auth({
        region: settings.region,
        profile: settings.awsProfile,
        ...(settings.audience ? { audience: settings.audience } : {}),
        ...(this.options.stsEndpoint ? { stsEndpoint: this.options.stsEndpoint } : {}),
        ...(this.options.credentials ? { credentials: this.options.credentials } : {}),
      }),
      { timeoutMs: REQUEST_TIMEOUT_MS },
    );
  }

  private async call<T>(fn: (client: ApiClient) => Promise<T>): Promise<Result<T>> {
    const client = this.client;
    if (!client) return { ok: false, error: "not connected" };
    try {
      return { ok: true, value: await fn(client) };
    } catch (error) {
      const message = describe(error);
      if (isSsoError(error)) this.fail(error, this.options.settings.get());
      return error instanceof ApiError
        ? { ok: false, error: message, status: error.status }
        : { ok: false, error: message };
    }
  }

  /** Reports `error` as the connection status and returns it as a failed result. */
  private fail(error: unknown, settings: Settings): { ok: false; error: string; status?: number } {
    if (isSsoError(error)) {
      this.setStatus({
        state: "sso-expired",
        profile: settings.awsProfile,
        command: ssoLoginCommand(settings.awsProfile),
        stderr: error instanceof PortForwardError ? error.stderr : describe(error),
      });
      return { ok: false, error: "the AWS SSO session has expired" };
    }
    const message = describe(error);
    this.setStatus({
      state: "error",
      message,
      ...(error instanceof PortForwardError && error.stderr ? { stderr: error.stderr } : {}),
    });
    return error instanceof ApiError
      ? { ok: false, error: message, status: error.status }
      : { ok: false, error: message };
  }

  private setStatus(status: ConnectionStatus): void {
    this.status = status;
    this.options.onConnectionStatus(status);
  }
}

/** The session summary as an event changes it, between syncs. */
function followEvent(session: SessionSummary, event: SessionEvent): SessionSummary {
  switch (event.type) {
    case "user.message":
      return { ...session, busy: true };
    case "question":
      return { ...session, question: event.question };
    case "done":
    case "error": {
      const { question: _q, ...rest } = session;
      return { ...rest, busy: false };
    }
    default:
      if (session.question === undefined) return session;
      // The run moved past the question.
      return (({ question: _q, ...rest }) => rest)(session);
  }
}

function isSsoError(error: unknown): boolean {
  if (error instanceof PortForwardError) return error.kind === "sso-expired";
  if (error instanceof ApiError) return false;
  return error instanceof Error && classifyFailure(error.message) === "sso-expired";
}

function describe(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return "the API refused the credentials (401): is this AWS principal in the server's api.auth.allow, and do region and audience match?";
    }
    return `${error.message} (${error.status} ${error.code})`;
  }
  if (error instanceof Error) {
    if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") {
      return "nothing answered on the forwarded port: is the control plane running on the host, and is the host port right?";
    }
    return error.message;
  }
  return String(error);
}
