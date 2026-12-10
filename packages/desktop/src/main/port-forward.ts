/**
 * Supervises one `aws ssm start-session` port-forward: the app's only path
 * to the control plane API, which listens on the sandbox host's loopback.
 *
 *   aws ssm start-session --region R --target I
 *     --document-name AWS-StartPortForwardingSession
 *     --parameters '{"portNumber":["7878"],"localPortNumber":["<free port>"]}'
 *
 * The AWS CLI (with the Session Manager plugin) opens a WebSocket to SSM,
 * which relays to the SSM agent on the host, which connects to the API
 * port there. Locally it listens on 127.0.0.1:<local port>. IAM decides
 * who may start the session; the API still checks every request (SigV4).
 *
 * The child gets the chosen profile as `AWS_PROFILE`, so the CLI resolves
 * credentials itself (SSO cache, `credential_process`, ...); the app never
 * reads them for this. It runs without a shell: arguments are passed as an
 * array, so no setting can inject a command.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer } from "node:net";

export interface PortForwardOptions {
  profile: string;
  region: string;
  instanceId: string;
  /** API port on the host. Not sent with a document that pins it. */
  hostPort: number;
  /** Default `AWS-StartPortForwardingSession`. */
  document?: string;
  /** Path to the AWS CLI; default `aws` on `PATH`. */
  awsPath?: string;
  /** Environment for the child; default this process's. */
  env?: NodeJS.ProcessEnv;
  /** How long to wait for "Waiting for connections". Default 30 s. */
  readyTimeoutMs?: number;
  /** Restart backoff after an unexpected exit. Defaults 1 s, doubling to 30 s. */
  restartInitialMs?: number;
  restartMaxMs?: number;
  /** Consecutive failed restarts before giving up. Default 8. */
  maxRestarts?: number;
}

export type PortForwardErrorKind =
  /** The SSO session is expired or missing: run `aws sso login`. */
  | "sso-expired"
  /** The AWS CLI was not found at `awsPath`. */
  | "aws-cli-missing"
  /** The Session Manager plugin is not installed. */
  | "plugin-missing"
  /** No "Waiting for connections" within the timeout. */
  | "timeout"
  /** The CLI exited (bad target, access denied, ...); see `stderr`. */
  | "exited";

export class PortForwardError extends Error {
  override readonly name = "PortForwardError";
  constructor(
    readonly kind: PortForwardErrorKind,
    message: string,
    readonly stderr: string,
  ) {
    super(message);
  }
}

export type PortForwardStatus =
  | { state: "stopped" }
  | { state: "starting"; attempt: number }
  | { state: "ready"; localPort: number }
  | { state: "restarting"; inMs: number; attempt: number; reason: string }
  | { state: "failed"; error: PortForwardError };

const READY = /Waiting for connections/i;
// Observed AWS CLI v2 texts: "Error when retrieving token from sso: Token has expired
// and refresh failed" (expired) and "Error loading SSO Token: Token for <session>
// does not exist" (never logged in). Both are fixed by `aws sso login`.
const SSO_EXPIRED = [
  /Token has expired/i,
  /Error when retrieving token from sso/i,
  /Error loading SSO Token/i,
  /sso login/i,
];
const PLUGIN_MISSING = /SessionManagerPlugin is not found/i;
/** Kept of the child's stderr, for the UI. */
const MAX_STDERR = 8 * 1024;

export function classifyFailure(stderr: string): PortForwardErrorKind | undefined {
  if (SSO_EXPIRED.some((pattern) => pattern.test(stderr))) return "sso-expired";
  if (PLUGIN_MISSING.test(stderr)) return "plugin-missing";
  return undefined;
}

/** The command an operator runs to renew an expired SSO session. */
export function ssoLoginCommand(profile: string): string {
  return /^[A-Za-z0-9._@+=,-]+$/.test(profile)
    ? `aws sso login --profile ${profile}`
    : `aws sso login --profile '${profile.replaceAll("'", `'\\''`)}'`;
}

/** A free TCP port on 127.0.0.1, chosen by the OS. */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === "object" && address) resolve(address.port);
        else reject(new Error("could not pick a local port"));
      });
    });
  });
}

/** The AWS CLI's arguments for one forward. Exported for tests. */
export function startSessionArgs(options: PortForwardOptions, localPort: number): string[] {
  const document = options.document ?? "AWS-StartPortForwardingSession";
  const parameters: Record<string, string[]> = { localPortNumber: [String(localPort)] };
  // The deployment's own document fixes the host port and takes no portNumber.
  if (document.startsWith("AWS-")) parameters.portNumber = [String(options.hostPort)];
  return [
    "ssm",
    "start-session",
    "--region",
    options.region,
    "--target",
    options.instanceId,
    "--document-name",
    document,
    "--parameters",
    JSON.stringify(parameters),
  ];
}

/**
 * Emits `status` (PortForwardStatus) on every change. `start()` resolves
 * with the local port once the forward is listening, or rejects with a
 * `PortForwardError`. After that, an unexpected exit restarts the child on
 * a new local port with backoff (listen for `status` to learn the port).
 */
export class PortForward extends EventEmitter<{ status: [PortForwardStatus] }> {
  private child: ChildProcess | undefined;
  private stopping = false;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private restarts = 0;
  private current: PortForwardStatus = { state: "stopped" };

  constructor(private readonly options: PortForwardOptions) {
    super();
  }

  get status(): PortForwardStatus {
    return this.current;
  }

  async start(): Promise<number> {
    this.stopping = false;
    this.restarts = 0;
    try {
      return await this.launch(1);
    } catch (error) {
      this.setStatus({ state: "failed", error: error as PortForwardError });
      throw error;
    }
  }

  /** Stops the child and any pending restart. Safe to call more than once. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    const child = this.child;
    this.child = undefined;
    if (child) await terminate(child);
    this.setStatus({ state: "stopped" });
  }

  /** Synchronous kill for process exit, when there is no time to wait. */
  killNow(): void {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    if (this.child && this.child.exitCode === null) this.child.kill("SIGTERM");
  }

  private setStatus(status: PortForwardStatus): void {
    this.current = status;
    this.emit("status", status);
  }

  private async launch(attempt: number): Promise<number> {
    this.setStatus({ state: "starting", attempt });
    const localPort = await freeLoopbackPort();
    // The CLI must not page or prompt: there is no terminal.
    const env: NodeJS.ProcessEnv = {
      ...(this.options.env ?? process.env),
      AWS_PROFILE: this.options.profile,
      AWS_PAGER: "",
    };
    const child = spawn(this.options.awsPath ?? "aws", startSessionArgs(this.options, localPort), {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    this.child = child;
    let stderr = "";
    let stdout = "";
    child.stderr?.setEncoding("utf8");
    child.stdout?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_STDERR);
    });

    const ready = new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(
          new PortForwardError(
            "timeout",
            `the port-forward did not start within ${Math.round(this.readyTimeout / 1000)} s`,
            stderr,
          ),
        );
        child.kill("SIGTERM");
      }, this.readyTimeout);
      child.stdout?.on("data", (chunk: string) => {
        stdout = (stdout + chunk).slice(-MAX_STDERR);
        if (READY.test(stdout)) {
          clearTimeout(timeout);
          resolve(localPort);
        }
      });
      child.once("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timeout);
        reject(
          error.code === "ENOENT"
            ? new PortForwardError(
                "aws-cli-missing",
                `the AWS CLI was not found (${this.options.awsPath ?? "aws"})`,
                "",
              )
            : new PortForwardError("exited", error.message, stderr),
        );
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timeout);
        reject(failure(code, signal, stderr || stdout));
      });
    });

    const port = await ready;
    this.setStatus({ state: "ready", localPort: port });
    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = undefined;
      if (this.stopping) return;
      this.scheduleRestart(failure(code, signal, stderr));
    });
    return port;
  }

  private get readyTimeout(): number {
    return this.options.readyTimeoutMs ?? 30_000;
  }

  private scheduleRestart(reason: PortForwardError): void {
    // An expired login or a missing CLI or plugin does not fix itself.
    const max = this.options.maxRestarts ?? 8;
    const transient = reason.kind === "exited" || reason.kind === "timeout";
    if (!transient || this.restarts >= max) {
      this.setStatus({ state: "failed", error: reason });
      return;
    }
    this.restarts++;
    const initial = this.options.restartInitialMs ?? 1_000;
    const inMs = Math.min(this.options.restartMaxMs ?? 30_000, initial * 2 ** (this.restarts - 1));
    this.setStatus({ state: "restarting", inMs, attempt: this.restarts, reason: reason.message });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (this.stopping) return;
      this.launch(this.restarts + 1).then(
        () => {
          this.restarts = 0;
        },
        (error: PortForwardError) => {
          if (!this.stopping) this.scheduleRestart(error);
        },
      );
    }, inMs);
  }
}

function failure(
  code: number | null,
  signal: NodeJS.Signals | null,
  stderr: string,
): PortForwardError {
  const kind = classifyFailure(stderr) ?? "exited";
  const how = signal ? `signal ${signal}` : `code ${code}`;
  const message =
    kind === "sso-expired"
      ? "the AWS SSO session has expired"
      : kind === "plugin-missing"
        ? "the AWS Session Manager plugin is not installed"
        : `the port-forward exited (${how})`;
  return new PortForwardError(kind, message, stderr.trim());
}

/** SIGTERM, then SIGKILL if it has not exited within `graceMs`. */
async function terminate(child: ChildProcess, graceMs = 3_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
  await exited;
  clearTimeout(timer);
}
