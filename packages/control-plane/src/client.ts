/**
 * The client-facing surface of the control plane: the API's wire types and
 * the SigV4 request signer. Imports nothing server-side (no SQLite, no
 * sandbox providers), so API clients such as `@sb-agent-sandboxes/client`
 * and the desktop app can load it cheaply.
 */
export * from "./api/protocol.js";
export { type SigV4TokenOptions, sigv4AuthorizationHeader } from "./auth/sigv4-client.js";
export type { SessionSummary } from "./sessions/manager.js";
