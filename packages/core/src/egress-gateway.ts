/**
 * The seam between a sandbox provider and the egress broker.
 *
 * A provider calls {@link EgressGateway.attach} for every sandbox it starts
 * and arranges the sandbox's network so that the returned listener is the
 * sandbox's ONLY way out. The broker then attributes every connection on that
 * listener to that sandbox and enforces the profile's `EgressPolicy`.
 *
 * Security contract:
 * - Attribution comes from which listener a connection arrives on (plus the
 *   relay token below), never from anything the guest sends. A provider
 *   MUST make sure a sandbox can reach no listener but its own.
 * - When `requireToken` is set (the default), every connection must begin
 *   with the line `SB-EGRESS/1 <token>\n` before any proxy traffic. The
 *   token is a per-attachment capability handed to the provider's relay;
 *   it must never be placed anywhere the guest can read it. Connections
 *   without a valid preamble are closed without a response.
 * - The gateway never gives a sandbox credentials: they are injected after a
 *   request has left the sandbox. Only `caCertificatePem`, which is public,
 *   is meant to be installed in the guest.
 */
export interface EgressGateway {
  /**
   * PEM certificate of the broker's CA. The guest must trust it so the
   * broker can terminate TLS for rules that inspect requests. Public data.
   */
  readonly caCertificatePem: string;

  /**
   * Opens a listener for one sandbox. Re-attaching an id that is already
   * attached replaces its listener (and token), e.g. after a restart.
   * Throws if `policyName` is unknown.
   */
  attach(
    sandboxId: string,
    policyName: string,
    options: EgressAttachOptions,
  ): Promise<EgressAttachment>;

  /** Closes the sandbox's listener and every connection on it. Idempotent. */
  detach(sandboxId: string): Promise<void>;
}

export interface EgressAttachOptions {
  /** Address to bind the listener on. */
  host: string;
  /** Default 0 (an ephemeral port). */
  port?: number;
  /** Require the `SB-EGRESS/1 <token>` preamble. Default true. */
  requireToken?: boolean;
  /**
   * Reuse this token instead of generating one, e.g. when re-attaching a
   * sandbox whose relay already holds it after a restart.
   */
  token?: string;
}

export interface EgressAttachment {
  host: string;
  port: number;
  /** Present when `requireToken` was set. Give it to the relay only, never the guest. */
  token?: string;
}

/** Formats the connection preamble a relay sends before proxy traffic. */
export function egressPreamble(token: string): string {
  return `SB-EGRESS/1 ${token}\n`;
}
