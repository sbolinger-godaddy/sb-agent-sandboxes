/**
 * Starts the whole control plane from a config: secrets backend, LLM
 * providers, sandbox provider, session manager (which resumes unfinished
 * work), and the local API.
 */
import { join } from "node:path";
import {
  EnvSecretBackend,
  FileSecretBackend,
  type SandboxProvider,
  type SecretBackend,
} from "@sb-agent-sandboxes/core";
import { DockerSandboxProvider } from "@sb-agent-sandboxes/sandbox-docker";
import { BearerTokenAuthenticator, loadOrCreateToken } from "./api/auth.js";
import { type ApiServer, startApiServer } from "./api/server.js";
import type { Config } from "./config.js";
import { jsonLogger, type Logger } from "./log.js";
import { buildModels } from "./providers/index.js";
import { SessionManager } from "./sessions/manager.js";

export interface ControlPlane {
  readonly url: string;
  readonly tokenPath: string;
  readonly sessions: SessionManager;
  close(): Promise<void>;
}

export function tokenPathFor(config: Config): string {
  return join(config.stateDir, "api-token");
}

function secretBackend(config: Config): SecretBackend | undefined {
  switch (config.secrets?.type) {
    case undefined:
      return undefined;
    case "file":
      return new FileSecretBackend({ path: config.secrets.path });
    case "env":
      return new EnvSecretBackend({ prefix: config.secrets.prefix });
  }
}

function sandboxProvider(config: Config): SandboxProvider {
  const sandbox = config.sandbox;
  switch (sandbox.type) {
    case "docker":
      return new DockerSandboxProvider({
        // Stable across restarts so reattached sandboxes find their sockets.
        stateDir: join(config.stateDir, "sandboxes"),
        ...(sandbox.network ? { network: sandbox.network } : {}),
        ...(sandbox.connectMode ? { connectMode: sandbox.connectMode } : {}),
      });
  }
}

export async function startControlPlane(
  config: Config,
  options: { logger?: Logger } = {},
): Promise<ControlPlane> {
  const logger = options.logger ?? jsonLogger();
  const secrets = secretBackend(config);
  const models = buildModels(config.providers, secrets ? { secrets } : {});
  const tokenPath = tokenPathFor(config);
  const token = await loadOrCreateToken(tokenPath);
  const sessions = await SessionManager.open({
    databasePath: join(config.stateDir, "control-plane.sqlite"),
    models,
    defaultModel: config.defaultModel,
    sandboxProvider: sandboxProvider(config),
    profiles: config.profiles,
    workdir: config.workdir,
    logger,
  });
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
    throw error;
  }
  return {
    url: server.url,
    tokenPath,
    sessions,
    close: async () => {
      await server.close();
      await sessions.close();
    },
  };
}
