/**
 * `sb-egress`: run the egress broker standalone.
 *
 *   sb-egress --config egress.json   serve the sandboxes listed in the config
 *   sb-egress ca --state-dir DIR     print the broker CA certificate (created on first run)
 *
 * `sb serve` runs the same broker in-process; this CLI is for a broker on a
 * different host than the control plane, or for poking at policies by hand
 * (`curl -x http://<listener> https://...`).
 */
import { parseArgs } from "node:util";
import { EnvSecretBackend, FileSecretBackend, type SecretBackend } from "@sb-agent-sandboxes/core";
import { auditSinkFromConfig } from "./audit-config.js";
import { EgressBroker } from "./broker.js";
import { CertificateAuthority } from "./ca.js";
import { loadStandaloneConfig, type StandaloneConfig } from "./config.js";

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

const defaultIo: Io = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

const USAGE = `usage: sb-egress --config PATH          run the broker
       sb-egress ca --state-dir DIR     print the broker CA certificate
`;

export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    io.err(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.out(USAGE);
    return 0;
  }
  try {
    if (positionals[0] === "ca") {
      if (!values["state-dir"]) throw new Error("ca needs --state-dir");
      io.out((await CertificateAuthority.loadOrCreate(values["state-dir"])).certificatePem);
      return 0;
    }
    if (positionals.length > 0 || !values.config) {
      io.err(USAGE);
      return 2;
    }
    const broker = await serve(await loadStandaloneConfig(values.config), io);
    await new Promise<void>((resolve) => {
      for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => resolve());
    });
    await broker.close();
    return 0;
  } catch (error) {
    io.err(`sb-egress: ${(error as Error).message}\n`);
    return 1;
  }
}

/** Starts a broker for every sandbox in the config. Exported for tests. */
export async function serve(config: StandaloneConfig, io: Io): Promise<EgressBroker> {
  const broker = await EgressBroker.start({
    stateDir: config.stateDir,
    policies: config.policies,
    ...(config.secrets ? { secrets: secretBackend(config.secrets) } : {}),
    secretCacheMs: config.secretCacheMs,
    audit: await auditSinkFromConfig(config.stateDir, config.audit),
  });
  try {
    for (const sandbox of config.sandboxes) {
      const listener = await broker.attach(sandbox.id, sandbox.policy, {
        host: sandbox.host,
        port: sandbox.port,
        requireToken: sandbox.requireToken,
      });
      // The token is a capability for the relay; it is printed only to the
      // operator's terminal, never to the audit log.
      io.err(
        `sb-egress: ${sandbox.id} (${sandbox.policy}) on ${listener.host}:${listener.port}${
          listener.token ? ` token ${listener.token}` : ""
        }\n`,
      );
    }
  } catch (error) {
    await broker.close();
    throw error;
  }
  return broker;
}

function secretBackend(config: NonNullable<StandaloneConfig["secrets"]>): SecretBackend {
  return config.type === "file"
    ? new FileSecretBackend({ path: config.path })
    : new EnvSecretBackend({ prefix: config.prefix });
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      "state-dir": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
}
