import type { Duplex } from "node:stream";
import type { SandboxProfile } from "./profile.js";

export type SandboxState =
  /** Created; the guest agent is not reachable yet. */
  | "starting"
  /** The guest agent is reachable through `connect()`. */
  | "running"
  /** State persisted by `pause()`; compute released. */
  | "paused"
  /** Not running and not resumable (crashed or exited). Only `destroy()` is useful. */
  | "stopped"
  /** Removed by `destroy()` or externally. */
  | "destroyed";

export interface SandboxStatus {
  id: string;
  state: SandboxState;
  /** Human-readable provider detail for logs (e.g. container exit code). */
  detail?: string;
}

/** Optional operations a provider supports. */
export interface SandboxCapabilities {
  /** `pause()` and `resume()` are implemented. */
  pauseResume: boolean;
}

/**
 * One isolated execution environment where untrusted agent tools run.
 *
 * Security contract (implementations MUST uphold all of these):
 * - The sandbox never receives secret plaintext: no secrets in its image,
 *   environment, filesystem, or protocol messages.
 * - Nothing outside the host can open a connection into the sandbox. The
 *   only channel in is `connect()`, which is reachable only by the host.
 * - Outbound network access is default-deny; anything allowed goes through
 *   the egress broker under the profile's `EgressPolicy`.
 * - Sandboxes cannot reach each other, the host's services, or cloud
 *   instance metadata endpoints.
 *
 * Everything that comes out of `connect()` is untrusted input and must be
 * validated (see `GuestMessageSchema` in `@sb-agent-sandboxes/protocol`).
 */
export interface Sandbox {
  readonly id: string;
  readonly profile: SandboxProfile;

  /**
   * Opens a new byte stream to the guest agent. It speaks the
   * length-prefixed protocol from `@sb-agent-sandboxes/protocol`; the guest's
   * first message is `lifecycle.ready`. Closing the stream terminates every
   * process started over it. Multiple concurrent connections are allowed.
   */
  connect(): Promise<Duplex>;

  /**
   * Persists the full sandbox state (memory and disk) so its compute can be
   * released, e.g. a Firecracker snapshot written to storage. Providers
   * without this ability MUST throw `UnsupportedError`; see `capabilities`.
   */
  pause(): Promise<void>;

  /**
   * Restores a paused sandbox with processes and files intact. Throws
   * `UnsupportedError` when `pause()` is unsupported.
   */
  resume(): Promise<void>;

  /**
   * Irreversibly removes the sandbox and everything it stored. Idempotent:
   * destroying an already-destroyed sandbox succeeds.
   */
  destroy(): Promise<void>;

  status(): Promise<SandboxStatus>;
}

/**
 * A substrate that creates sandboxes (Firecracker in production, Docker for
 * local development).
 *
 * Providers must document which parts of the {@link Sandbox} security
 * contract they enforce. A provider that cannot enforce one (e.g. Docker on
 * a developer laptop is not a VM boundary) must say so plainly rather than
 * imply isolation it does not provide.
 */
export interface SandboxProvider {
  /** Short identifier used in logs and errors, e.g. `"docker"`. */
  readonly name: string;
  readonly capabilities: SandboxCapabilities;

  /**
   * Creates a sandbox and resolves once its guest agent is reachable
   * (`status().state === "running"`). On failure, any partially created
   * resources are cleaned up before the promise rejects.
   */
  create(profile: SandboxProfile): Promise<Sandbox>;

  /**
   * Returns a handle to a sandbox this provider created earlier, for example
   * after the control plane restarted. Resolves `undefined` when no such
   * sandbox exists any more (or `id` names something this provider did not
   * create), so the caller can create a fresh one. The handle may be in any
   * state; check `status()` before `connect()`. `profile` is the one the
   * sandbox was created with; providers need not re-validate it.
   */
  attach(id: string, profile: SandboxProfile): Promise<Sandbox | undefined>;
}
