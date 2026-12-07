/**
 * The egress broker: every sandbox's only way out.
 *
 * Security contract:
 * - Default deny. A connection is forwarded only when the sandbox's
 *   `EgressPolicy` allows it (`decideConnect` / `decide` from core) AND its
 *   resolved address passes the address guard (`address-guard.ts`).
 * - Attribution: each sandbox gets its own listener (`attach`). The broker
 *   never trusts the guest to say who it is. With a relay token (the
 *   default), a connection must also present the attachment's token, which
 *   only the provider's relay holds.
 * - The broker is the only component that calls the `SecretBackend`. A
 *   secret is fetched per injected request (or from a cache of at most
 *   60s), rendered into the header, and its buffers are zeroed after use.
 *   Secrets never appear in logs, audit records, errors, or anything sent
 *   to the sandbox; upstream responses to injected requests are scrubbed of
 *   the secret in case the server echoes it.
 * - Every decision is audited (`audit.ts`): sandbox id, destination,
 *   method/path when inspected, decision, rule or reason, `injected`.
 *
 * This is the in-process library; `sb serve` starts one, and `sb-egress`
 * runs one standalone for a fixed set of sandboxes.
 */

import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import {
  type EgressAttachment,
  type EgressAttachOptions,
  type EgressGateway,
  type EgressPolicy,
  EgressPolicySchema,
  type SecretBackend,
} from "@sb-agent-sandboxes/core";
import { addressGuard, type Resolver, systemResolver } from "./address-guard.js";
import { type AuditSink, jsonLinesAuditSink } from "./audit.js";
import { CertificateAuthority } from "./ca.js";
import { type BrokerLimits, DEFAULT_LIMITS } from "./limits.js";
import { newToken, SandboxProxy } from "./sandbox-proxy.js";
import { SecretCache } from "./secret-cache.js";
import { type Dialer, netDialer, upstreamTrust } from "./upstream.js";

export interface EgressBrokerOptions {
  /** Holds the CA key (0600) and certificate. Created 0700 if missing. */
  stateDir: string;
  /** Policies sandboxes may be attached under, by name. */
  policies: readonly EgressPolicy[];
  /** Needed only if a policy injects credentials. */
  secrets?: SecretBackend;
  /** Cache secret values in memory for this long (0..60000ms). Default 0: fetch per request. */
  secretCacheMs?: number;
  /** Default: JSON lines on stderr. */
  audit?: AuditSink;
  limits?: Partial<BrokerLimits>;
  /** DNS for destinations. Default: the system resolver. */
  resolver?: Resolver;
  /** Opens upstream TCP connections to approved addresses. Default: `net.connect`. */
  dialer?: Dialer;
  /**
   * Extra CA certificates (PEM) trusted for upstream TLS, in addition to the
   * system roots. For tests against a self-signed upstream only.
   */
  extraUpstreamCa?: readonly string[];
}

export class EgressBroker implements EgressGateway {
  private readonly proxies = new Map<
    string,
    { proxy: SandboxProxy; attachment: EgressAttachment }
  >();
  private readonly policies: ReadonlyMap<string, EgressPolicy>;
  private readonly limits: BrokerLimits;
  private readonly secrets: SecretCache | undefined;
  private readonly audit: AuditSink;
  private readonly upstreamCa: string[] | undefined;
  private readonly listenAddresses = new Set<string>();

  private constructor(
    private readonly options: EgressBrokerOptions,
    private readonly ca: CertificateAuthority,
  ) {
    this.policies = new Map(
      options.policies.map((p) => {
        const policy = EgressPolicySchema.parse(p);
        return [policy.name, policy];
      }),
    );
    const injects = [...this.policies.values()].some((p) => p.rules.some((r) => r.inject));
    if (injects && !options.secrets) {
      throw new Error("an egress policy injects credentials, so the broker needs a secret backend");
    }
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.secrets = options.secrets
      ? new SecretCache(options.secrets, options.secretCacheMs ?? 0)
      : undefined;
    this.audit = options.audit ?? jsonLinesAuditSink();
    this.upstreamCa = upstreamTrust(options.extraUpstreamCa);
  }

  /** Loads (or generates) the CA in `stateDir` and returns a broker with no sandboxes attached. */
  static async start(options: EgressBrokerOptions): Promise<EgressBroker> {
    const ca = await CertificateAuthority.loadOrCreate(options.stateDir);
    return new EgressBroker(options, ca);
  }

  get caCertificatePem(): string {
    return this.ca.certificatePem;
  }

  async attach(
    sandboxId: string,
    policyName: string,
    options: EgressAttachOptions,
  ): Promise<EgressAttachment> {
    const policy = this.policies.get(policyName);
    if (!policy) throw new Error(`unknown egress policy ${policyName}`);
    await this.detach(sandboxId);
    const token = (options.requireToken ?? true) ? (options.token ?? newToken()) : undefined;
    const proxy = new SandboxProxy({
      sandboxId,
      policy,
      token,
      ca: this.ca,
      secrets: this.secrets,
      audit: this.audit,
      resolve: addressGuard(policy, this.options.resolver ?? systemResolver),
      dialer: this.options.dialer ?? netDialer,
      upstreamCa: this.upstreamCa,
      limits: this.limits,
      isBrokerAddress: (address) => this.isBrokerAddress(address),
    });
    const bound = await proxy.listen(options.host, options.port ?? 0);
    this.listenAddresses.add(bound.host);
    const attachment: EgressAttachment = { ...bound, ...(token ? { token } : {}) };
    this.proxies.set(sandboxId, { proxy, attachment });
    return attachment;
  }

  async detach(sandboxId: string): Promise<void> {
    const entry = this.proxies.get(sandboxId);
    if (!entry) return;
    this.proxies.delete(sandboxId);
    await entry.proxy.close();
  }

  /** Closes every listener, zeroes cached secrets and closes the audit sink. */
  async close(): Promise<void> {
    await Promise.all([...this.proxies.keys()].map((id) => this.detach(id)));
    this.secrets?.clear();
    await this.audit.close?.();
  }

  /**
   * The broker's own addresses: what it listens on and, when bound to a
   * wildcard address, every local interface. Refused as destinations so a
   * sandbox cannot loop through the broker to another sandbox's listener.
   */
  private isBrokerAddress(address: string): boolean {
    if (this.listenAddresses.has(address)) return true;
    const wildcard = [...this.listenAddresses].some((a) => a === "0.0.0.0" || a === "::");
    if (!wildcard) return false;
    const family = isIP(address) === 4 ? "IPv4" : "IPv6";
    return Object.values(networkInterfaces()).some((list) =>
      (list ?? []).some((i) => i.family === family && i.address === address),
    );
  }
}
