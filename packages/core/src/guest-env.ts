/**
 * The environment every sandbox provider sets in its guest when egress is on,
 * so that tools find the egress broker and trust its CA. Shared so Docker and
 * Firecracker guests see exactly the same variables.
 *
 * Security contract: every value here is public (where the proxy is, which CA
 * to trust). This is the ONLY environment a provider adds; profiles have no
 * `env` field and nothing from the host or operator environment is passed in.
 */

/** Guest directory holding the broker CA (and the bundle below), read-only to the agent. */
export const GUEST_EGRESS_DIR = "/etc/sb-egress";
/** The broker CA certificate in the guest. */
export const GUEST_CA_PATH = `${GUEST_EGRESS_DIR}/ca.pem`;
/**
 * The system roots plus the broker CA, for tools whose CA setting replaces
 * rather than extends their trust store (OpenSSL, git, curl, requests).
 * Opaque tunnels still present the real server's certificate, so these
 * tools need the real roots too.
 */
export const GUEST_CA_BUNDLE_PATH = `${GUEST_EGRESS_DIR}/ca-bundle.pem`;

/** Proxy and CA variables for a guest whose broker is reachable at `proxyUrl`. */
export function guestProxyEnv(proxyUrl: string): Record<string, string> {
  return {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    // Empty: nothing bypasses the proxy (there is no other route anyway).
    NO_PROXY: "",
    no_proxy: "",
    // Node's built-in fetch honours HTTP(S)_PROXY only with this set.
    NODE_USE_ENV_PROXY: "1",
    // Additive for Node, so the CA alone.
    NODE_EXTRA_CA_CERTS: GUEST_CA_PATH,
    SSL_CERT_FILE: GUEST_CA_BUNDLE_PATH,
    GIT_SSL_CAINFO: GUEST_CA_BUNDLE_PATH,
    CURL_CA_BUNDLE: GUEST_CA_BUNDLE_PATH,
    REQUESTS_CA_BUNDLE: GUEST_CA_BUNDLE_PATH,
  };
}
