/**
 * Starts the whole control plane from a config: secrets backend, LLM
 * providers, the egress broker, sandbox provider, session manager (which
 * resumes unfinished work), and the local API.
 *
 * The egress broker runs in this process and is the only consumer of the
 * secret backend besides the LLM providers; the sandbox provider gets the
 * broker as its `EgressGateway`, never the secret backend.
 */
import { join } from "node:path";
import {
  AwsSecretsManagerSecretBackend,
  EnvSecretBackend,
  FileSecretBackend,
  type SandboxProvider,
  type SecretBackend,
} from "@sb-agent-sandboxes/core";
import { auditSinkFromConfig, EgressBroker } from "@sb-agent-sandboxes/egress-broker";
import { DockerSandboxProvider } from "@sb-agent-sandboxes/sandbox-docker";
import { FirecrackerSandboxProvider } from "@sb-agent-sandboxes/sandbox-firecracker";
import { BearerTokenAuthenticator, loadOrCreateToken } from "./api/auth.js";
import { type ApiServer, startApiServer } from "./api/server.js";
import type { Config, ResolvedConfig } from "./config.js";
import { jsonLogger, type Logger } from "./log.js";
import { buildModels } from "./providers/index.js";
import { SessionManager } from "./sessions/manager.js";

export interface ControlPlane {
  readonly url: string;
  readonly tokenPath: string;
  readonly sessions: SessionManager;
  /** `undefined` when `egress.enabled` is false (sandboxes have no network). */
  readonly egress: EgressBroker | undefined;
  close(): Promise<void>;
}

export function tokenPathFor(config: Config): string {
  return join(config.stateDir, "api-token");
}

/** Builds the configured secret backend. Exported for tests. */
export function secretBackend(config: Config): SecretBackend | undefined {
  switch (config.secrets?.type) {
    case undefined:
      return undefined;
    case "file":
      return new FileSecretBackend({ path: config.secrets.path });
    case "env":
      return new EnvSecretBackend({ prefix: config.secrets.prefix });
    case "aws-secrets-manager":
      return new AwsSecretsManagerSecretBackend({
        prefix: config.secrets.prefix,
        cacheTtlMs: config.secrets.cacheTtlMs,
        ...(config.secrets.region ? { region: config.secrets.region } : {}),
      });
  }
}

async function egressBroker(
  config: ResolvedConfig,
  secrets: SecretBackend | undefined,
): Promise<EgressBroker | undefined> {
  const egress = config.egress;
  if (!egress.enabled) return undefined;
  return EgressBroker.start({
    stateDir: egress.stateDir,
    policies: config.egressPolicies,
    ...(secrets ? { secrets } : {}),
    secretCacheMs: egress.secretCacheMs,
    audit: await auditSinkFromConfig(egress.stateDir, egress.audit),
  });
}

/** Builds the configured substrate. Exported for tests. */
export function sandboxProvider(
  config: ResolvedConfig,
  broker: EgressBroker | undefined,
): SandboxProvider {
  const sandbox = config.sandbox;
  const egress = config.egress;
  switch (sandbox.type) {
    case "docker":
      return new DockerSandboxProvider({
        // Stable across restarts so reattached sandboxes find their sockets.
        stateDir: join(config.stateDir, "sandboxes"),
        ...(sandbox.network ? { network: sandbox.network } : {}),
        ...(sandbox.connectMode ? { connectMode: sandbox.connectMode } : {}),
        ...(broker
          ? {
              egress: {
                gateway: broker,
                ...(egress.listen ? { listen: egress.listen } : {}),
                ...(egress.relayImage ? { relayImage: egress.relayImage } : {}),
                ...(egress.uplinkNetwork ? { uplinkNetwork: egress.uplinkNetwork } : {}),
              },
            }
          : {}),
      });
    case "firecracker":
      return new FirecrackerSandboxProvider({
        // Absolute and stable across restarts so attach() finds each jail again.
        stateDir: sandbox.stateDir ?? join(config.stateDir, "firecracker"),
        kernelPath: sandbox.kernelPath,
        images: sandbox.images,
        firecrackerBinary: sandbox.firecrackerBinary,
        jailerBinary: sandbox.jailerBinary,
        uid: sandbox.uid,
        gid: sandbox.gid,
        ...(sandbox.addressPool ? { addressPool: sandbox.addressPool } : {}),
        ...(sandbox.cgroupParent !== undefined ? { cgroupParent: sandbox.cgroupParent } : {}),
        console: sandbox.console,
        ...(broker
          ? { egress: { gateway: broker, requireToken: sandbox.requireEgressToken } }
          : {}),
      });
  }
}

export async function startControlPlane(
  config: ResolvedConfig,
  options: { logger?: Logger } = {},
): Promise<ControlPlane> {
  const logger = options.logger ?? jsonLogger();
  const secrets = secretBackend(config);
  const models = buildModels(config.providers, secrets ? { secrets } : {});
  const tokenPath = tokenPathFor(config);
  const token = await loadOrCreateToken(tokenPath);
  const egress = await egressBroker(config, secrets);
  let sessions: SessionManager;
  try {
    sessions = await SessionManager.open({
      databasePath: join(config.stateDir, "control-plane.sqlite"),
      models,
      defaultModel: config.defaultModel,
      sandboxProvider: sandboxProvider(config, egress),
      profiles: config.profiles,
      workdir: config.workdir,
      logger,
    });
  } catch (error) {
    await egress?.close();
    throw error;
  }
  if (egress) logger.info("egress broker started", { stateDir: config.egress.stateDir });
  let server: ApiServer;
  try {
    server = await startApiServer({
      sessions,
      authenticator: new BearerTokenAuthenticator(token),
      logger,
      host: config.api.host,
      port: config.api.port,
    });
  } catch (error) {
    await sessions.close();
    await egress?.close();
    throw error;
  }
  return {
    url: server.url,
    tokenPath,
    sessions,
    egress,
    close: async () => {
      await server.close();
      await sessions.close();
      // Sandboxes outlive the control plane; each gets a fresh broker
      // listener when it is reattached after a restart.
      await egress?.close();
    },
  };
}
