/**
 * Egress for Docker sandboxes: how a sandbox's only route out reaches the
 * egress broker.
 *
 *   sandbox ──[<id>-net: internal, isolated]── relay ──[uplink]── broker listener (host)
 *
 * - `<id>-net` is created `--internal` with
 *   `com.docker.network.bridge.gateway_mode_ipv4=isolated`: no default
 *   route and no address for the Docker host on it, so the sandbox cannot
 *   reach the host, the internet, or another network. Its only peer is
 *   the relay, reachable as `sb-egress:3128`.
 * - The relay (`assets/egress-relay.mjs`) is a small trusted container on
 *   that network AND on the uplink network. It forwards each connection
 *   byte-for-byte to this sandbox's own broker listener, prefixed by the
 *   attachment's relay token. It parses nothing the sandbox sends.
 * - The broker attributes a connection by the listener it arrives on plus
 *   the token. The sandbox can choose neither: it reaches only its relay,
 *   the relay dials only its own listener, and the token lives in the
 *   relay's environment, never the sandbox's.
 *
 * Where the listener binds:
 * - Linux: on the uplink network's gateway address (a host address that
 *   only containers on that bridge route to), reached by relays directly.
 * - Docker Desktop: on host loopback, reached by relays as
 *   `host.docker.internal` (Desktop forwards that to the host's loopback).
 *   Any container can reach that, which is why the token is required.
 *
 * Requires Docker Engine >= 28 (`isolated` gateway mode). Older engines
 * reject the option, so a sandbox is never created with the host reachable.
 */
import { fileURLToPath } from "node:url";
import type { EgressGateway } from "@sb-agent-sandboxes/core";
import { GUEST_EGRESS_DIR, LABEL } from "./container.js";

export interface DockerEgressOptions {
  /** The broker. Its CA certificate is installed in each sandbox. */
  gateway: EgressGateway;
  /**
   * Where relays reach the broker. Default: the uplink gateway address on
   * Linux, host loopback via `host.docker.internal` elsewhere (see above).
   */
  listen?: { host: string; hostFromContainers: string };
  /** Image for the relay container; must provide `node` >= 22. Default `node:22-bookworm-slim`. */
  relayImage?: string;
  /**
   * Network relays join to reach the broker. Created if missing (bridge,
   * no inter-container traffic). Default `sb-egress-uplink`.
   */
  uplinkNetwork?: string;
}

/** The broker CA certificate in the sandbox (read-only mount). */
export const GUEST_CA_PATH = `${GUEST_EGRESS_DIR}/ca.pem`;
/**
 * The system roots plus the broker CA, for tools whose CA setting replaces
 * rather than extends their trust store (OpenSSL, git, curl, requests).
 * Opaque tunnels still present the real server's certificate, so these
 * tools need the real roots too.
 */
export const GUEST_CA_BUNDLE_PATH = `${GUEST_EGRESS_DIR}/ca-bundle.pem`;
/** Port the relay listens on inside the sandbox network. */
export const RELAY_PORT = 3128;
/** The relay's name on the sandbox network. */
export const RELAY_ALIAS = "sb-egress";
export const PROXY_URL = `http://${RELAY_ALIAS}:${RELAY_PORT}`;

export const sandboxNetworkName = (sandboxId: string) => `${sandboxId}-net`;
export const relayContainerName = (sandboxId: string) => `${sandboxId}-egress`;

/**
 * The ONLY environment variables the provider sets in a sandbox. They are
 * public: where the proxy is and which CA to trust. No profile or host
 * environment is passed, and nothing here is secret.
 */
export function sandboxProxyEnv(): Record<string, string> {
  return {
    HTTP_PROXY: PROXY_URL,
    HTTPS_PROXY: PROXY_URL,
    http_proxy: PROXY_URL,
    https_proxy: PROXY_URL,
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

export function sandboxNetworkCreateArgs(sandboxId: string): string[] {
  return [
    "network",
    "create",
    "--driver",
    "bridge",
    "--internal",
    "--opt",
    "com.docker.network.bridge.gateway_mode_ipv4=isolated",
    "--label",
    `${LABEL}.managed=true`,
    "--label",
    `${LABEL}.sandbox-id=${sandboxId}`,
    sandboxNetworkName(sandboxId),
  ];
}

export interface RelayRunInput {
  sandboxId: string;
  image: string;
  uplinkNetwork: string;
  /** Subnet of the sandbox network; the relay listens only there. */
  sandboxSubnet: string;
  brokerHost: string;
  brokerPort: number;
  token: string;
  relayScriptPath: string;
}

/**
 * `docker run` for the relay. It starts on the uplink network and is
 * connected to the sandbox network afterwards (`docker network connect`
 * with the `sb-egress` alias). It gets the token through its environment;
 * it is the only container that ever holds it. Read-only root, no
 * capabilities (so it cannot forward packets or change routes), nobody user.
 */
export function relayRunArgs(input: RelayRunInput): string[] {
  return [
    "run",
    "--detach",
    "--name",
    relayContainerName(input.sandboxId),
    "--label",
    `${LABEL}.egress-relay-for=${input.sandboxId}`,
    "--network",
    input.uplinkNetwork,
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges:true",
    "--memory",
    "128m",
    "--pids-limit",
    "64",
    "--init",
    "--user",
    "65534:65534",
    "--env",
    `SB_EGRESS_TARGET_HOST=${input.brokerHost}`,
    "--env",
    `SB_EGRESS_TARGET_PORT=${input.brokerPort}`,
    "--env",
    `SB_EGRESS_TOKEN=${input.token}`,
    "--env",
    `SB_EGRESS_LISTEN_SUBNET=${input.sandboxSubnet}`,
    "--env",
    `SB_EGRESS_LISTEN_PORT=${RELAY_PORT}`,
    "--volume",
    `${input.relayScriptPath}:/opt/sb-egress/relay.mjs:ro`,
    "--entrypoint",
    "node",
    input.image,
    "/opt/sb-egress/relay.mjs",
  ];
}

/** Absolute path of the relay script shipped with this package. */
export function relayScriptPath(): string {
  return fileURLToPath(new URL("../assets/egress-relay.mjs", import.meta.url));
}

/**
 * Best-effort install of the CA into the image's system trust, run as root
 * through `docker exec`. Skipped (exit 0) when the image has no
 * `update-ca-certificates`; the environment variables above cover it then.
 * A failing install is an error, not a skip.
 */
export const INSTALL_SYSTEM_TRUST = [
  "sh",
  "-c",
  `command -v update-ca-certificates >/dev/null 2>&1 || exit 0
mkdir -p /usr/local/share/ca-certificates
cp ${GUEST_CA_PATH} /usr/local/share/ca-certificates/sb-egress.crt
update-ca-certificates >/dev/null 2>&1`,
];
