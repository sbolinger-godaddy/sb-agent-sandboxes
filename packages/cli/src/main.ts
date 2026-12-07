/**
 * `sb`: a small dev client for the control plane.
 *
 *   sb serve                         start the control plane in the foreground
 *   sb new <profile>                 create a session, print its id
 *   sb send <sessionId> "<message>"  send a message and stream events until the
 *                                    agent is done or asks a question
 *   sb answer <sessionId> "<text>"   answer the agent's question, then stream
 *   sb ls                            list sessions
 *   sb archive <sessionId>           stop the session and destroy its sandbox
 *
 * Options:
 *   --config PATH   default ./sb.config.json, or $SB_CONFIG
 *   --auth SCHEME   token | sigv4 | mtls; default the config's `api.auth.type`
 *   --url URL       API URL, e.g. an SSM port-forward on another local port;
 *                   default from the config's `api`. Loopback only. With
 *                   `--auth sigv4|mtls` and no `--config`, no local config
 *                   file is needed.
 *   --cert/--key    client certificate and key (PEM) for `--auth mtls`;
 *   --ca            CA (PEM) that signed the server certificate
 *
 * Every command except `serve` talks only to the API. With `token` it reads
 * the token from the state dir; with `sigv4` it signs each request with the
 * local AWS credential chain (`AWS_PROFILE`, SSO, environment); the region
 * and audience come from the config's `api.auth`, or `--region` and
 * `--audience` when the config is the server's and not on this machine.
 */
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  loadConfig,
  type ResolvedConfig,
  type SessionEvent,
  startControlPlane,
  tokenPathFor,
} from "@sb-agent-sandboxes/control-plane";
import { mtlsAuth, sigv4Auth } from "./auth.js";
import { ApiClient, ApiError } from "./client.js";
import { formatEvent } from "./format.js";

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

const defaultIo: Io = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

const USAGE = `usage: sb [--config PATH] [--auth token|sigv4|mtls] [--url URL] <command>

  serve                         start the control plane
  new <profile>                 create a session
  send <sessionId> "<message>"  send a message and stream the reply
  answer <sessionId> "<text>"   answer the agent's question
  ls                            list sessions
  archive <sessionId>           archive a session

  --auth sigv4: [--region R] [--audience A]   --auth mtls: --cert F --key F [--ca F]
`;

/** Runs one command; resolves with the process exit code. */
export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    io.err(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...args] = positionals;
  if (values.help || !command) {
    io.out(USAGE);
    return command ? 0 : 2;
  }
  try {
    // A remote client (`--url` with sigv4 or mtls) needs no local config:
    // the server's config, with its allowlists, stays on the server.
    const remote =
      command !== "serve" &&
      values.url !== undefined &&
      values.auth !== undefined &&
      values.auth !== "token";
    const config = remote && !configGiven(argv) ? undefined : await loadConfig(values.config);
    if (command === "serve") return await serve(config as ResolvedConfig, io);
    const client = await clientFor(config, values);
    switch (command) {
      case "new": {
        const profile = required(args[0], "profile");
        const session = await client.createSession(profile);
        io.out(`${session.id}\n`);
        return 0;
      }
      case "ls": {
        const { sessions } = await client.listSessions();
        for (const s of sessions) {
          const state = s.archived ? "archived" : s.question ? "waiting" : s.busy ? "busy" : "idle";
          const sandbox = s.sandbox ? s.sandbox.id : "-";
          io.out(`${s.id}\t${s.profile}\t${state}\t${sandbox}\n`);
        }
        return 0;
      }
      case "send": {
        const id = required(args[0], "sessionId");
        const text = required(args[1], "message");
        return await streamUntilSettled(client, id, io, () =>
          client.sendMessage(id, text).then(() => {}),
        );
      }
      case "answer": {
        const id = required(args[0], "sessionId");
        const text = required(args[1], "text");
        return await streamUntilSettled(client, id, io, () =>
          client.answer(id, text).then(() => {}),
        );
      }
      case "archive": {
        const session = await client.archive(required(args[0], "sessionId"));
        io.out(`archived ${session.id}\n`);
        return 0;
      }
      default:
        io.err(`unknown command ${command}\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof ApiError) io.err(`sb: ${error.message} (${error.code})\n`);
    else io.err(`sb: ${(error as Error).message}\n`);
    return 1;
  }
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string", default: process.env.SB_CONFIG ?? "sb.config.json" },
      auth: { type: "string" },
      url: { type: "string" },
      region: { type: "string" },
      audience: { type: "string" },
      cert: { type: "string" },
      key: { type: "string" },
      ca: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
}

/** `--config` or `$SB_CONFIG` was given, rather than the default path. */
function configGiven(argv: readonly string[]): boolean {
  return (
    process.env.SB_CONFIG !== undefined ||
    argv.some((a) => a === "--config" || a.startsWith("--config="))
  );
}

function required(value: string | undefined, name: string): string {
  if (value === undefined || value === "") throw new Error(`missing <${name}>`);
  return value;
}

type Values = ReturnType<typeof parse>["values"];

/** Builds the API client for `--auth` (default: the scheme the config's server uses). */
export async function clientFor(
  config: ResolvedConfig | undefined,
  values: Partial<Values>,
): Promise<ApiClient> {
  const configured = config?.api.auth;
  const scheme = values.auth ?? configured?.type ?? "token";
  const protocol = scheme === "mtls" ? "https" : "http";
  const host = config?.api.host === "::1" ? "[::1]" : (config?.api.host ?? "127.0.0.1");
  const url = values.url ?? `${protocol}://${host}:${config?.api.port ?? 7878}`;
  switch (scheme) {
    case "token": {
      if (!config) throw new Error("--auth token needs the server's config (for its state dir)");
      const tokenPath = tokenPathFor(config);
      let token: string;
      try {
        token = (await readFile(tokenPath, "utf8")).trim();
      } catch {
        throw new Error(
          `no API token at ${tokenPath}; start the control plane with \`sb serve\` first`,
        );
      }
      return new ApiClient(url, token);
    }
    case "sigv4": {
      const fromConfig = configured?.type === "sigv4" ? configured : undefined;
      const region = values.region || fromConfig?.region || process.env.AWS_REGION || undefined;
      if (!region)
        throw new Error("--auth sigv4 needs a region (--region, api.auth.region, or AWS_REGION)");
      const audience = values.audience ?? fromConfig?.audience;
      return new ApiClient(
        url,
        sigv4Auth({
          region,
          ...(audience ? { audience } : {}),
          ...(fromConfig?.stsEndpoint ? { stsEndpoint: fromConfig.stsEndpoint } : {}),
        }),
      );
    }
    case "mtls": {
      if (!values.cert || !values.key) throw new Error("--auth mtls needs --cert and --key");
      return new ApiClient(
        url,
        mtlsAuth({
          cert: await readFile(values.cert),
          key: await readFile(values.key),
          ...(values.ca ? { ca: await readFile(values.ca) } : {}),
        }),
      );
    }
    default:
      throw new Error(`unknown --auth ${scheme}: use token, sigv4 or mtls`);
  }
}

/**
 * Subscribes, performs `action`, and prints events until the run ends
 * (exit 0), fails (exit 1), or the agent asks a question (exit 3, so scripts
 * can tell "waiting for you" from "done").
 */
async function streamUntilSettled(
  client: ApiClient,
  id: string,
  io: Io,
  action: () => Promise<void>,
): Promise<number> {
  let resolveEnd: (code: number) => void = () => {};
  const ended = new Promise<number>((resolve) => {
    resolveEnd = resolve;
  });
  let started = false;
  const onEvent = (event: SessionEvent) => {
    const text = formatEvent(event);
    if (text) io.out(text);
    if (!started) return;
    if (event.type === "done") resolveEnd(0);
    else if (event.type === "error") resolveEnd(1);
    else if (event.type === "question") resolveEnd(3);
  };
  const subscription = client.subscribe(id, onEvent);
  await subscription.opened;
  void subscription.closed.then(() => resolveEnd(1));
  started = true;
  await action();
  const code = await ended;
  subscription.close();
  return code;
}

async function serve(config: ResolvedConfig, io: Io): Promise<number> {
  const plane = await startControlPlane(config);
  const auth = plane.tokenPath ? `token in ${plane.tokenPath}` : `auth ${config.api.auth.type}`;
  io.err(`sb: control plane listening on ${plane.url} (${auth})\n`);
  await new Promise<void>((resolve) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => resolve());
  });
  io.err("sb: shutting down\n");
  await plane.close();
  return 0;
}
