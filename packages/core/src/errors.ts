/** Base class for errors raised through the core interfaces. */
export class SandboxesError extends Error {
  override readonly name: string = "SandboxesError";
}

/**
 * The provider does not implement the requested operation (for example,
 * pause/resume on the Docker substrate). Callers should check
 * `SandboxProvider.capabilities` rather than relying on catching this, but
 * providers MUST throw it instead of silently doing nothing.
 */
export class UnsupportedError extends SandboxesError {
  override readonly name = "UnsupportedError";
  constructor(
    readonly operation: string,
    readonly provider: string,
    detail?: string,
  ) {
    super(`${provider} does not support ${operation}${detail ? `: ${detail}` : ""}`);
  }
}

/** A secret was requested that the backend does not hold. */
export class SecretNotFoundError extends SandboxesError {
  override readonly name = "SecretNotFoundError";
  constructor(readonly secretName: string) {
    // The name is not sensitive; the value never appears in errors.
    super(`secret not found: ${secretName}`);
  }
}
