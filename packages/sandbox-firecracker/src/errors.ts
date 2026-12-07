/**
 * Structured errors for the Firecracker provider. Callers branch on `code`
 * (and `status` for API errors), never on message text.
 */
import { SandboxesError } from "@sb-agent-sandboxes/core";

/** The Firecracker API answered a request with an error status. */
export class FirecrackerApiError extends SandboxesError {
  override readonly name = "FirecrackerApiError";
  constructor(
    readonly method: string,
    readonly path: string,
    /** HTTP status Firecracker returned (400 for bad requests, 500 for VMM errors). */
    readonly status: number,
    /** `fault_message` from Firecracker's error body, when it sent one. */
    readonly faultMessage: string | undefined,
  ) {
    super(
      `firecracker ${method} ${path} failed (${status}): ${faultMessage ?? "no fault message"}`,
    );
  }

  /** Firecracker rejected the request itself (bad body, or not allowed in the VM's state). */
  get isBadRequest(): boolean {
    return this.status === 400;
  }
}

export type FirecrackerErrorCode =
  /** The API socket does not exist or nothing listens on it: the VMM is not running. */
  | "api_unreachable"
  /** The API did not answer within the timeout. */
  | "api_timeout"
  /** The API answered with something that is not HTTP/JSON as specified. */
  | "api_protocol"
  /** A process (jailer, firecracker, ip) exited unexpectedly. */
  | "process_failed"
  /** The guest agent did not accept a vsock connection in time. */
  | "guest_unreachable"
  /** Host setup is missing something (KVM, binaries, permissions). */
  | "host_misconfigured"
  /** The sandbox is not in a state that allows the operation. */
  | "invalid_state";

/** A Firecracker provider failure other than an API error status. */
export class FirecrackerError extends SandboxesError {
  override readonly name = "FirecrackerError";
  constructor(
    readonly code: FirecrackerErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/** `true` for errno-style errors meaning "no such socket" or "nobody listening". */
export function isUnreachable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED";
}
