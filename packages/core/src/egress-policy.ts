/**
 * Egress policy: which outbound requests a sandbox may make, and which
 * credentials the egress broker injects into them.
 *
 * The policy is operator configuration. The broker (not built yet) calls
 * {@link decide} for every request leaving a sandbox; anything not allowed by
 * a rule is denied. The sandbox never sees injected credentials — the broker
 * adds them after the request has left the sandbox.
 *
 * `decide` only sees the hostname the sandbox asked for. To defeat DNS
 * rebinding the broker must also resolve the host itself and refuse
 * private, loopback, link-local and metadata addresses unless the policy
 * names that IP literal explicitly.
 */
import { BlockList, isIP } from "node:net";
import { z } from "zod";
import { ResourceNameSchema } from "./profile.js";
import { SecretNameSchema } from "./secret-backend.js";

const HOST_LABEL = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?";
const HOSTNAME = new RegExp(`^${HOST_LABEL}(\\.${HOST_LABEL})*$`);

/**
 * `example.com` matches only that host. `*.example.com` matches any
 * subdomain (`a.example.com`, `a.b.example.com`) but not `example.com`.
 * IP literals are allowed but are never matched by a wildcard.
 */
const HostPatternSchema = z
  .string()
  .transform((s) => s.toLowerCase())
  .refine((s) => {
    if (isIP(s)) return true;
    return HOSTNAME.test(s.startsWith("*.") ? s.slice(2) : s);
  }, "must be a hostname, '*.' followed by a hostname, or an IP literal");

const HeaderNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, "must be a valid HTTP header name")
  .transform((s) => s.toLowerCase());

/** How the secret's value becomes a header value. */
export const CredentialFormatSchema = z.discriminatedUnion("type", [
  /** `Bearer <secret>` */
  z.object({ type: z.literal("bearer") }),
  /** `Basic base64(<username>:<secret>)`, e.g. username `x-access-token` for git over HTTPS. */
  z.object({ type: z.literal("basic"), username: z.string().min(1).max(256) }),
  /** Arbitrary template; `{secret}` is replaced by the value. */
  z.object({
    type: z.literal("template"),
    template: z.string().max(1024).includes("{secret}", { message: "must contain {secret}" }),
  }),
]);
export type CredentialFormat = z.infer<typeof CredentialFormatSchema>;

export const CredentialInjectionSchema = z.object({
  /** Name of the secret, resolved through the `SecretBackend` by the broker. */
  secret: SecretNameSchema,
  header: HeaderNameSchema.default("authorization"),
  format: CredentialFormatSchema.default({ type: "bearer" }),
});
export type CredentialInjection = z.infer<typeof CredentialInjectionSchema>;

const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

export const EgressRuleSchema = z.object({
  host: HostPatternSchema,
  ports: z.array(z.number().int().min(1).max(65535)).min(1).default([443]),
  /**
   * Plain `http` is opt-in. Credentials are never injected into `http`
   * requests regardless of this setting.
   */
  schemes: z
    .array(z.enum(["https", "http"]))
    .min(1)
    .default(["https"]),
  /** If set, only these methods match. Requires the broker to terminate TLS. */
  methods: z.array(z.enum(HTTP_METHODS)).min(1).optional(),
  /**
   * If set, the request path must start with one of these (e.g.
   * `/my-org/` to limit git pushes to one organization). Requires the broker
   * to terminate TLS. Paths with dot segments or encoded separators are
   * denied rather than guessed at.
   */
  pathPrefixes: z.array(z.string().startsWith("/")).min(1).optional(),
  /** Credential the broker adds to matching requests. Requires TLS termination. */
  inject: CredentialInjectionSchema.optional(),
});
export type EgressRule = z.infer<typeof EgressRuleSchema>;

/** Default-deny allowlist. The first rule that matches a request decides it. */
export const EgressPolicySchema = z.object({
  name: ResourceNameSchema,
  rules: z.array(EgressRuleSchema),
});
export type EgressPolicy = z.infer<typeof EgressPolicySchema>;
export type EgressPolicyInput = z.input<typeof EgressPolicySchema>;

/**
 * An outbound request as the broker sees it. `method` and `path` are only
 * known when the broker terminates TLS (or for plain HTTP); for an opaque
 * CONNECT tunnel they are absent and rules that need them cannot match.
 */
export interface EgressRequest {
  host: string;
  port: number;
  scheme: "https" | "http";
  method?: string;
  /** Request target path, optionally with a query string. */
  path?: string;
}

export type EgressDecision =
  | { action: "allow"; ruleIndex: number; inject?: CredentialInjection }
  | { action: "deny"; reason: string };

/**
 * Always denied, whatever the policy says: loopback, unspecified, link-local
 * (which includes the 169.254.169.254 metadata endpoint) and the EC2 IPv6
 * metadata prefix. `BlockList` matches every spelling of an address,
 * including IPv4-mapped IPv6 (`::ffff:a9fe:a9fe`).
 */
const ALWAYS_BLOCKED = new BlockList();
ALWAYS_BLOCKED.addSubnet("0.0.0.0", 8, "ipv4");
ALWAYS_BLOCKED.addSubnet("127.0.0.0", 8, "ipv4");
ALWAYS_BLOCKED.addSubnet("169.254.0.0", 16, "ipv4");
ALWAYS_BLOCKED.addAddress("::", "ipv6");
ALWAYS_BLOCKED.addAddress("::1", "ipv6");
ALWAYS_BLOCKED.addSubnet("fe80::", 10, "ipv6");
ALWAYS_BLOCKED.addSubnet("fd00:ec2::", 32, "ipv6");

/**
 * Decides whether a request may leave the sandbox. Pure: no I/O, no clock,
 * same input -> same output.
 */
export function decide(policy: EgressPolicy, request: EgressRequest): EgressDecision {
  const host = normalizeHost(request.host);
  if (host === undefined) return deny("malformed host");
  if (isBlockedAddress(host)) return deny("destination address is always blocked");

  for (const [ruleIndex, rule] of policy.rules.entries()) {
    if (!hostMatches(rule.host, host)) continue;
    if (!rule.ports.includes(request.port)) continue;
    if (!rule.schemes.includes(request.scheme)) continue;

    const needsInspection = rule.methods || rule.pathPrefixes || rule.inject;
    if (needsInspection && (request.method === undefined || request.path === undefined)) {
      return deny(`rule ${ruleIndex} requires an inspected request (method and path)`);
    }
    if (rule.methods && !(rule.methods as readonly string[]).includes(request.method ?? "")) {
      continue;
    }
    if (rule.pathPrefixes) {
      const path = normalizePath(request.path ?? "");
      if (path === undefined) return deny("ambiguous request path");
      if (!rule.pathPrefixes.some((prefix) => path.startsWith(prefix))) continue;
    }
    if (rule.inject && request.scheme !== "https") {
      return deny("credentials are only injected over https");
    }
    return rule.inject
      ? { action: "allow", ruleIndex, inject: rule.inject }
      : { action: "allow", ruleIndex };
  }
  return deny("no rule matches");
}

/**
 * Builds the header value for an injection. Called by the broker, outside
 * the sandbox, with bytes from the `SecretBackend`. Throws if the result
 * could split or smuggle headers.
 */
export function renderCredential(injection: CredentialInjection, secret: Uint8Array): string {
  const value = Buffer.from(secret).toString("utf8");
  let rendered: string;
  switch (injection.format.type) {
    case "bearer":
      rendered = `Bearer ${value}`;
      break;
    case "basic":
      rendered = `Basic ${Buffer.from(`${injection.format.username}:${value}`).toString("base64")}`;
      break;
    case "template":
      rendered = injection.format.template.replaceAll("{secret}", value);
      break;
  }
  // Checked on the decoded value too: base64 cannot contain these, but the
  // secret itself must not, or a template/bearer header would be split.
  if (/[\r\n\0]/.test(value) || /[\r\n\0]/.test(rendered)) {
    throw new Error(`secret for header "${injection.header}" contains forbidden characters`);
  }
  return rendered;
}

function deny(reason: string): EgressDecision {
  return { action: "deny", reason };
}

function normalizeHost(raw: string): string | undefined {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (isIP(host)) return host;
  return HOSTNAME.test(host) ? host : undefined;
}

function isBlockedAddress(host: string): boolean {
  const family = isIP(host);
  if (family !== 0) return ALWAYS_BLOCKED.check(host, family === 4 ? "ipv4" : "ipv6");
  return host === "localhost" || host.endsWith(".localhost");
}

function hostMatches(pattern: string, host: string): boolean {
  if (pattern.startsWith("*.")) {
    return isIP(host) === 0 && host.endsWith(pattern.slice(1));
  }
  return pattern === host;
}

/** Strips the query; returns undefined for paths whose meaning is ambiguous. */
function normalizePath(raw: string): string | undefined {
  const path = raw.split(/[?#]/, 1)[0] ?? "";
  if (!path.startsWith("/")) return undefined;
  if (/%2e|%2f|%5c|\\/i.test(path)) return undefined;
  if (path.split("/").some((segment) => segment === "." || segment === "..")) return undefined;
  return path;
}
