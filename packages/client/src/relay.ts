/**
 * Shared by the thin agent-facing clients (the pi extension, the MCP
 * server): build an `ApiClient` from the environment, open an SSM
 * port-forward when the API port is closed, and run one message or answer
 * to completion while collecting the transcript.
 *
 * Environment:
 *   SB_URL            API URL, loopback only. Default http://127.0.0.1:7878
 *   SB_AUTH           sigv4 (default) | token
 *   SB_TOKEN          operator token, for SB_AUTH=token
 *   SB_REGION         SigV4 region; falls back to AWS_REGION
 *   SB_AUDIENCE       SigV4 audience, when the server requires one
 *   SB_SSM_INSTANCE   if set and SB_URL's port is closed, open an SSM
 *                     port-forward to this instance's API port first
 *   SB_SSM_HOST_PORT  the API port on the host; default 7878
 *   SB_PROFILE        default sandbox profile (default "dev")
 */
import { spawn } from "node:child_process";
import { connect } from "node:net";
import type { SessionEvent, SessionSummary } from "@sb-agent-sandboxes/control-plane/client";
import { sigv4Auth } from "./auth.js";
import { ApiClient } from "./client.js";

export interface RelayEnv {
  url: string;
  auth: "sigv4" | "token";
  token?: string;
  region?: string;
  audience?: string;
  ssmInstance?: string;
  ssmHostPort: number;
  defaultProfile: string;
}

export function relayEnv(env: NodeJS.ProcessEnv = process.env): RelayEnv {
  const auth = env.SB_AUTH ?? "sigv4";
  if (auth !== "sigv4" && auth !== "token") throw new Error(`SB_AUTH must be sigv4 or token`);
  return {
    url: env.SB_URL ?? "http://127.0.0.1:7878",
    auth,
    ...(env.SB_TOKEN ? { token: env.SB_TOKEN } : {}),
    ...((env.SB_REGION ?? env.AWS_REGION) ? { region: env.SB_REGION ?? env.AWS_REGION } : {}),
    ...(env.SB_AUDIENCE ? { audience: env.SB_AUDIENCE } : {}),
    ...(env.SB_SSM_INSTANCE ? { ssmInstance: env.SB_SSM_INSTANCE } : {}),
    ssmHostPort: Number(env.SB_SSM_HOST_PORT ?? 7878),
    defaultProfile: env.SB_PROFILE ?? "dev",
  };
}

/**
 * One connection to the control plane: the client plus the port-forward it
 * may own. `client()` opens the forward on first use and after it exits.
 */
export class Relay {
  private api: ApiClient | undefined;
  private forward: ReturnType<typeof spawn> | undefined;

  constructor(readonly env: RelayEnv = relayEnv()) {}

  async client(): Promise<ApiClient> {
    if (this.api) return this.api;
    await this.ensureReachable();
    const { env } = this;
    if (env.auth === "token") {
      if (!env.token) throw new Error("SB_AUTH=token needs SB_TOKEN");
      this.api = new ApiClient(env.url, env.token);
    } else {
      if (!env.region) throw new Error("sigv4 auth needs SB_REGION or AWS_REGION");
      this.api = new ApiClient(
        env.url,
        sigv4Auth({ region: env.region, ...(env.audience ? { audience: env.audience } : {}) }),
      );
    }
    return this.api;
  }

  /** Kills the port-forward this relay started, if any. */
  close(): void {
    this.forward?.kill();
    this.forward = undefined;
    this.api = undefined;
  }

  private async ensureReachable(): Promise<void> {
    const { hostname, port } = new URL(this.env.url);
    const localPort = Number(port || 80);
    if (await portOpen(hostname, localPort)) return;
    const instance = this.env.ssmInstance;
    if (!instance) {
      throw new Error(`${this.env.url} is not reachable and SB_SSM_INSTANCE is not set`);
    }
    // No shell: the arguments are an array, so no setting can inject a command.
    const child = spawn(
      "aws",
      [
        "ssm",
        "start-session",
        "--target",
        instance,
        "--document-name",
        "AWS-StartPortForwardingSession",
        "--parameters",
        JSON.stringify({
          portNumber: [String(this.env.ssmHostPort)],
          localPortNumber: [String(localPort)],
        }),
      ],
      { stdio: "ignore" },
    );
    this.forward = child;
    child.on("exit", () => {
      if (this.forward === child) {
        this.forward = undefined;
        this.api = undefined;
      }
    });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (await portOpen(hostname, localPort)) return;
      if (this.forward !== child) {
        throw new Error("the SSM port-forward exited; is the AWS SSO session logged in?");
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`timed out waiting for the SSM port-forward to ${instance}`);
  }
}

export function portOpen(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.setTimeout(1000, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

export type RelayOutcome =
  | { kind: "done" }
  | { kind: "question"; question: string }
  | { kind: "error"; reason: string; message?: string }
  | { kind: "timeout" }
  | { kind: "cancelled" }
  | { kind: "disconnected" };

export interface RunOptions {
  /** Called with each event's rendered text as it arrives. */
  onText?: (text: string, transcript: string) => void;
  /** Give up waiting (the sandbox agent keeps running) after this long. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Subscribes, performs `action` (send or answer; omit to only wait), and
 * collects rendered events until the run ends, asks a question, fails,
 * times out, or is cancelled. Events are not replayed by the server, so
 * what happened before the subscription opened is not in the transcript.
 */
export async function runUntilSettled(
  client: ApiClient,
  sessionId: string,
  render: (event: SessionEvent) => string | undefined,
  action?: () => Promise<unknown>,
  options: RunOptions = {},
): Promise<{ transcript: string; outcome: RelayOutcome }> {
  let transcript = "";
  let outcome: RelayOutcome | undefined;
  let settle: () => void = () => {};
  const settled = new Promise<void>((r) => {
    settle = r;
  });
  const finish = (o: RelayOutcome) => {
    outcome ??= o;
    settle();
  };
  let started = false;
  const subscription = client.subscribe(sessionId, (event) => {
    const text = render(event);
    if (text) {
      transcript += text;
      options.onText?.(text, transcript);
    }
    if (!started) return;
    if (event.type === "done") finish({ kind: "done" });
    else if (event.type === "error")
      finish({
        kind: "error",
        reason: event.reason,
        ...(event.message ? { message: event.message } : {}),
      });
    else if (event.type === "question") finish({ kind: "question", question: event.question });
  });
  const timer =
    options.timeoutMs !== undefined
      ? setTimeout(() => finish({ kind: "timeout" }), options.timeoutMs)
      : undefined;
  const onAbort = () => finish({ kind: "cancelled" });
  try {
    await subscription.opened;
    void subscription.closed.then(() => finish({ kind: "disconnected" }));
    options.signal?.addEventListener("abort", onAbort, { once: true });
    started = true;
    if (action) await action();
    await settled;
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    subscription.close();
  }
  return { transcript, outcome: outcome ?? { kind: "disconnected" } };
}

/** One line describing how a run ended, for the model reading the transcript. */
export function describeOutcome(outcome: RelayOutcome, sessionId: string): string {
  switch (outcome.kind) {
    case "done":
      return "[done]";
    case "question":
      return `[question: ${outcome.question}]\n(answer it with sandbox_answer on session ${sessionId})`;
    case "error":
      return `[run ended without an answer: ${outcome.reason}${outcome.message ? `: ${outcome.message}` : ""}]`;
    case "timeout":
      return `[still running; call sandbox_wait on session ${sessionId} to keep waiting]`;
    case "cancelled":
      return "[cancelled locally; the sandbox agent keeps running]";
    case "disconnected":
      return "[connection to the control plane closed]";
  }
}

export function sessionState(s: SessionSummary): "archived" | "waiting" | "busy" | "idle" {
  return s.archived ? "archived" : s.question ? "waiting" : s.busy ? "busy" : "idle";
}

/** Head and tail of a long transcript, so the reader sees how it started and ended. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n\n[… ${text.length - max} characters omitted …]\n\n${text.slice(-half)}`;
}
