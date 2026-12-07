export { addressGuard, isPrivateAddress, type Resolver, systemResolver } from "./address-guard.js";
export {
  type AuditRecord,
  type AuditSink,
  fileAuditSink,
  jsonLinesAuditSink,
  teeAuditSink,
} from "./audit.js";
export { auditSinkFromConfig } from "./audit-config.js";
export { EgressBroker, type EgressBrokerOptions } from "./broker.js";
export { CA_CERT_FILE, CA_KEY_FILE, CertificateAuthority } from "./ca.js";
export { AuditConfigSchema } from "./config.js";
export { type BrokerLimits, DEFAULT_LIMITS } from "./limits.js";
export { MAX_SECRET_CACHE_MS } from "./secret-cache.js";
export { type Dialer, netDialer } from "./upstream.js";
