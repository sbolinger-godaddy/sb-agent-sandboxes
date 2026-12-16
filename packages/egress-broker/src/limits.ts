/** Resource limits the broker applies to every sandbox. All are per sandbox or per request. */
export interface BrokerLimits {
  /** Largest request head (request line + headers) from the sandbox. */
  maxHeaderBytes: number;
  /** Largest request body forwarded upstream; larger requests get `413`. */
  maxRequestBodyBytes: number;
  /** Time the sandbox has to send a complete request head. */
  headersTimeoutMs: number;
  /** Time the sandbox has to send a complete request, body included. */
  requestTimeoutMs: number;
  /** An upstream connection idle for this long is closed (`504` if no response yet). */
  upstreamIdleTimeoutMs: number;
  /** An opaque or inspected tunnel idle for this long is closed. */
  tunnelIdleTimeoutMs: number;
  /**
   * Open CONNECT tunnels per sandbox; more get `429`. Package managers open
   * dozens at once (pnpm's default network concurrency is 16 per package
   * set, and each tarball is its own tunnel), so the default is generous.
   */
  maxTunnelsPerSandbox: number;
  /** Open connections to a sandbox's listener; more are refused at accept. */
  maxConnectionsPerSandbox: number;
  /** Time a relay has to present its preamble. */
  preambleTimeoutMs: number;
}

export const DEFAULT_LIMITS: BrokerLimits = {
  maxHeaderBytes: 16 * 1024,
  maxRequestBodyBytes: 256 * 1024 * 1024,
  headersTimeoutMs: 30_000,
  requestTimeoutMs: 300_000,
  upstreamIdleTimeoutMs: 60_000,
  tunnelIdleTimeoutMs: 300_000,
  maxTunnelsPerSandbox: 256,
  maxConnectionsPerSandbox: 256,
  preambleTimeoutMs: 5_000,
};
