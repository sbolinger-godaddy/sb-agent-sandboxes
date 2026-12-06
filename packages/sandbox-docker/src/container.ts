import type { SandboxProfile, SandboxState } from "@sb-agent-sandboxes/core";

/** Paths inside the container. */
export const GUEST_AGENT_PATH = "/opt/sb-agent/guest-agent.mjs";
export const GUEST_SOCKET_DIR = "/run/sb-agent";
export const GUEST_SOCKET_PATH = `${GUEST_SOCKET_DIR}/agent.sock`;
export const GUEST_WORKSPACE = "/workspace";

/** Label set on every container and network this provider creates. */
export const LABEL = "io.github.sb-agent-sandboxes";

export interface RunArgsInput {
  containerName: string;
  sandboxId: string;
  profile: SandboxProfile;
  network: string;
  /** Host directory bind-mounted at {@link GUEST_SOCKET_DIR}. */
  hostSocketDir: string;
  /** Host path of the bundled guest agent. */
  agentBundlePath: string;
  pidsLimit: number;
}

/**
 * Builds the `docker run` arguments for a sandbox container.
 *
 * Deliberately absent: `-p`/`-P` (no published ports), `--privileged`,
 * `--env` (no secrets or host environment reach the container), and any
 * mount other than the agent socket directory and the read-only agent.
 */
export function buildRunArgs(input: RunArgsInput): string[] {
  const { profile } = input;
  return [
    "run",
    "--detach",
    "--name",
    input.containerName,
    "--hostname",
    input.sandboxId,
    "--label",
    `${LABEL}.sandbox-id=${input.sandboxId}`,
    "--label",
    `${LABEL}.profile=${profile.name}`,
    "--network",
    input.network,
    "--cpus",
    String(profile.cpu),
    "--memory",
    `${profile.memoryMb}m`,
    "--pids-limit",
    String(input.pidsLimit),
    "--security-opt",
    "no-new-privileges:true",
    "--cap-drop",
    "NET_RAW",
    "--init",
    "--volume",
    `${input.hostSocketDir}:${GUEST_SOCKET_DIR}`,
    "--volume",
    `${input.agentBundlePath}:${GUEST_AGENT_PATH}:ro`,
    "--entrypoint",
    "node",
    profile.image,
    GUEST_AGENT_PATH,
    "serve",
    "--socket",
    GUEST_SOCKET_PATH,
    "--cwd",
    GUEST_WORKSPACE,
    // The host connects as a different uid; access is controlled by the
    // host-side parent directory, which only the operator can traverse.
    "--socket-mode",
    "666",
  ];
}

/** Maps `docker inspect` `.State.Status` to a sandbox state. */
export function stateFromDocker(status: string): SandboxState {
  switch (status) {
    case "created":
    case "restarting":
      return "starting";
    case "running":
      return "running";
    // Paused externally with `docker pause`; this provider never does it.
    case "paused":
      return "paused";
    case "removing":
      return "destroyed";
    default:
      return "stopped";
  }
}
