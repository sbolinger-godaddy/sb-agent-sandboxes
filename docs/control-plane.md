# Control plane

The control plane (`packages/control-plane`) is the one long-running service. It owns conversations, runs the agent loop, decides when sandboxes exist, runs the egress broker (see [egress.md](egress.md)), and serves an authenticated local API. The sandbox only executes tools: no LLM credentials, conversation history, or agent loop ever live inside it (PLAN.md, "Agent loop in the control plane, not the VM").

```
 sb / desktop app ──HTTP+WS, token|SigV4|mTLS──► API server (127.0.0.1)
                                                 │
                                          SessionManager
                                                 │
                     ┌───────────────────────────┼──────────────────────────┐
             Pi Durable Harness           SandboxPool                pi-ai Models
             (SQLite: conversations,      (one sandbox per            (fake, anthropic,
              tasks, session index)        session, lazy)              openai-compatible)
                     │                           │                          │
             CodingTools + ask_user ──► SandboxExecutionEnv ──► GuestChannel ──► guest agent
                                                                (protocol over Sandbox.connect())
```

## Pieces

| Module | Role |
|---|---|
| `sessions/manager.ts` | `SessionManager`: create / list / get / send / answer / archive. Opens the Pi Durable `Harness` on SQLite and calls `resume()`. |
| `sessions/sandboxes.ts` | `SandboxPool`: lazily creates, reattaches or recreates each session's sandbox. |
| `sessions/store.ts` | The session index, a Pi Durable session document (`sb.sessions`). |
| `sessions/idle.ts` | The idle scheduler: pause idle sandboxes, delete long-paused ones. |
| `auth/` | `SigV4Authenticator` and its client, `MtlsAuthenticator`, the principal allowlist ([auth.md](auth.md)). |
| `sandbox/guest-channel.ts` | Host side of the guest protocol: validation, request correlation, reconnects. |
| `sandbox/execution-env.ts` | Pi Durable's `ExecutionEnv` on top of the guest channel. |
| `agent/extension.ts` | The `ask_user` tool and the sandbox system prompt section. |
| `providers/` | Builds pi-ai `Models` from config, including the `sigv4-gateway` provider and `iam-token-exchange` auth; extension point for new provider types. |
| `api/` | HTTP + WebSocket server, the `Authenticator` interface, event translation. |
| `config.ts` | The zod schema for `sb.config.json`. |

## Sessions and sandboxes

A **session** is one Pi Durable conversation plus zero or one sandbox. The session id is the conversation id. The session record (profile, owner, created time, archived flag, sandbox binding, and the idle scheduler's `activeAt` / `pausedAt`) is a Pi Durable document stored in the same SQLite file and written in the same atomic commits as the conversation, so the two cannot disagree after a crash.

Every session is **bound to the principal that created it** (`owner` = `Principal.id`). Listing returns only the caller's sessions, and every other operation on another principal's session answers `404 not_found`, the same as for an unknown id. Sessions created before this existed belong to `operator`, the token principal.

Lifecycle, following PLAN.md "Lifecycle":

1. **Create.** `POST /v1/sessions {profile}` creates the conversation with the default model and the profile name. No sandbox exists yet.
2. **First tool call.** Pi Durable builds an execution environment for every tool call through `HarnessOptions.env`. The pool returns the session's `SandboxExecutionEnv` immediately; the sandbox is only created when that environment first opens a guest connection. The binding `{provider, id}` is then committed to the session record.
3. **Work.** Tool calls run in the sandbox over the protocol. Concurrent calls share one sandbox and one connection.
4. **Control plane restart.** Opening the storage reopens every conversation; `harness.resume()` continues runs that were in flight. On the next guest connection the pool calls `SandboxProvider.attach(id, profile)`:
   - sandbox present and running: reattach, with files and state intact;
   - sandbox gone or not running: destroy what is left, create a fresh sandbox, and in the same commit as the new binding admit a note into the conversation telling the agent its working copy was recreated (lifecycle step 5). The API emits `sandbox.recreated`.
5. **Archive.** `POST /v1/sessions/:id/archive` aborts any run, destroys the sandbox, clears the binding and marks the session archived. The transcript stays; archived sessions refuse new messages.

### Idle scheduler

PLAN.md lifecycle steps 3 to 5, in `sessions/idle.ts`, started by `sb serve` (config `idle`):

| When | What |
|---|---|
| No agent activity and no user input for `idle.timeoutSeconds` (default 600; a profile's `idleTimeoutSeconds` overrides it) | `pause()` the sandbox, on substrates with `pauseResume` (Firecracker). On Docker, nothing. |
| The next tool call needs the sandbox | `resume()`: processes, files and dev servers intact. |
| Paused for `idle.deleteAfterSeconds` (default 7 days) | `destroy()` it, which frees the snapshot, the root filesystem and the Firecracker address slot, and clear the binding. The conversation stays. The next tool call creates a fresh sandbox and tells the agent its working copy was recreated, exactly as for a vanished sandbox. |

"Activity" is user input (a message or an answer) or a run in progress. A run parked on `ask_user` with no other tool call unfinished is waiting for the operator, so it counts as idle: its sandbox can be paused, and the question survives because it lives in the conversation, not the VM. A sandbox found already paused or stopped without a recorded pause (a crash mid-pause, or a stopped host) starts its delete clock then, so it is still freed.

A pause closes the guest connection (Firecracker resets vsock on restore anyway), and the guest kills the processes started over a closed connection. Memory, files and processes in their own session (`setsid`, daemons such as `dockerd`) survive a pause; a dev server started with a plain `&` from the `bash` tool does not, just as it does not survive a control plane restart. Making tool-started background processes outlive their connection is a guest-agent change for a later slice.

**Durable.** The scheduler keeps no timers of its own. Every `checkIntervalSeconds` (default 30) it derives what is due from `activeAt` and `pausedAt` in the session record, which are committed with the session. A control plane restart therefore neither resets nor skips a deadline: a sandbox idle for 6 minutes before a restart is paused 4 minutes after it, and one paused for 6 days is deleted a day later. Pausing, resuming, deleting and creating a session's sandbox are serialized per session, and the idle check is repeated under that lock. A message that arrives while a pause is in progress waits for the pause and then resumes the sandbox.

### Crash recovery and duplicates

Pi Durable commits each user message, model turn and tool call before acting on it. If the process dies mid-tool-call:

- the user message is already in the transcript and is not re-added;
- `bash`, `write` and `edit` are not replay-safe, so the interrupted call is not re-run. The model gets an `interrupted` tool result with the output committed so far and decides what to do;
- a model request in flight counts as a failed attempt and is retried (`settings.retry`).

Clients make retries safe by sending `requestId` with a message: a resend with the same id after a crash returns the original submission instead of admitting a second one. The end-to-end test covers both paths.

## Sandbox execution environment

`SandboxExecutionEnv` implements Pi Durable's `ExecutionEnv` (`@earendil-works/pi-durable/env`), so Pi's own `read`, `write`, `edit` and `bash` tools run unchanged:

- `exec` maps to `exec.start`, delivering stdout and stderr separately as they stream, with timeouts and aborts mapped to `exec.cancel`. String commands run through `bash -c`.
- `readTextFile` / `readBinaryFile` / `openBinaryReader` use `fs.read`, `writeFile` uses `fs.write`, `listDir` / `openDirReader` use `fs.list`, and `fileInfo` uses `fs.stat`.
- Operations the protocol has no message for (realpath, rename, truncate, fsync, append, mkdir, rm, temp files) run as one small `node -e` program in the guest. Its output is size-capped and schema-validated.
- `watch()` and `listFiles()` report `not_supported`, which the interface allows.

It passes Pi Durable's ExecutionEnv conformance suite against the real guest agent (watch cases excluded).

**Trust.** Everything from the guest is attacker-controlled. `GuestChannel` validates every frame with `GuestMessageSchema` and closes the connection if a frame fails validation, arrives before `lifecycle.ready`, is a connection-level error, has the wrong type for the request it claims to answer, or uses the reserved `stream.*` channel. A lost connection fails the requests in flight. The next request reconnects, with bounded retries (3 attempts with exponential backoff by default). Requests carry only what the agent asked for. The control plane's environment and secrets are never forwarded.

## LLM providers

`providers` in the config is a list. Each entry is one pi-ai `Provider`:

| `type` | What it is |
|---|---|
| `fake` | Deterministic scripted turns, for tests and demos. A run picks the first script whose `match` occurs in the latest user message, then the turn at "assistant messages since that user message", so a request retried after a crash gets the same turn. |
| `anthropic` | pi-ai's Anthropic catalog and API. |
| `openai-compatible` | pi-ai's chat-completions API against any `baseUrl` (OpenAI, vLLM, Ollama, a proxy), with explicitly listed models. The key is `apiKeySecret`, nothing (keyless local servers), or an `auth` exchange ([IAM token exchange](#iam-token-exchange)). Optional `headers` adds static request headers, such as an API version; they are public config, never secrets, and cannot override `authorization`, `host`, `content-length` or `transfer-encoding`. |
| `sigv4-gateway` | An LLM gateway authenticated by AWS principal: a thin SigV4 auth layer over a wire format pi-ai already speaks (below). |

Keys are never in the config. A provider names `apiKeySecret`, which is resolved through the configured `SecretBackend` (`file` or `env`) on every request, used for the outbound request only, and never logged, stored in a conversation, or sent to a sandbox. Ambient variables such as `OPENAI_API_KEY` are not consulted.

To add a provider type: add a variant to `ProviderConfigSchema` and a case in `buildProvider()` returning a pi-ai `Provider` (usually via `createProvider()`). Nothing else changes.

### The SigV4 gateway

PLAN.md's enterprise gateway authenticates callers by AWS principal. The control plane signs with its own credentials from the AWS default chain (on the host, the instance role), optionally after `sts:AssumeRole` into `assumeRoleArn`. The credentials are cached until five minutes before they expire. The gateway's wire format is config:

```json
{
  "id": "gateway",
  "type": "sigv4-gateway",
  "format": "openai-compatible",
  "baseUrl": "https://llm-gateway.example.com/v1",
  "region": "us-east-1",
  "service": "execute-api",
  "assumeRoleArn": "arn:aws:iam::<account>:role/<gateway-caller>",
  "models": [{ "id": "<model>", "contextWindow": 200000, "maxTokens": 16384 }]
}
```

| `format` | How | Signed as |
|---|---|---|
| `openai-compatible` | pi-ai's chat-completions API, with a `fetch` that SigV4-signs every request (headers, query and body). It removes the placeholder `Authorization` pi-ai's OpenAI client sets, and refuses to sign for any origin but `baseUrl`'s. | `service` (default `execute-api`, for API Gateway with IAM auth) |
| `bedrock` | pi-ai's Bedrock ConverseStream API (the AWS SDK's Bedrock runtime client) pointed at `baseUrl` (Bedrock itself or a Bedrock-compatible gateway), with our credentials and region per request. `forceHttp1: true` for gateways without HTTP/2. | `bedrock` (the SDK's) |

Both formats are tested against local mock gateways that re-verify the signature. Credentials are used only in the control plane, only for requests to `baseUrl`, and never logged. A sandbox has no route to the gateway at all. `AWS_BEARER_TOKEN_BEDROCK` or `AWS_BEDROCK_SKIP_AUTH` in the environment would make pi-ai's Bedrock client skip SigV4, so the provider refuses to run while either is set.

**Adding a third format**: add it to the `format` enum in `SigV4GatewayProviderSchema` and `SIGV4_GATEWAY_FORMATS`, and add a case in `formatApi()` in `providers/sigv4.ts`. The case returns the pi-ai `ProviderStreams` for the wire format and how credentials reach it: `sigv4Fetch()` for any HTTP+JSON API whose pi-ai implementation takes a custom `fetch` (Anthropic Messages, OpenAI Responses), or request `env` credentials for AWS SDK clients. A gateway with a wire format pi-ai does not speak needs its own `ProviderStreams` adapter, written the same way as pi-ai's.

### IAM token exchange

Some enterprise LLM gateways speak the OpenAI chat-completions API but authenticate callers by AWS principal indirectly: the caller SigV4-signs a request to a separate *token endpoint*, gets a short-lived bearer token (usually a JWT) back, and sends that as the OpenAI API key. Neither `sigv4-gateway` format covers this, because the gateway itself never sees a signature. `openai-compatible` does it with `auth`:

```json
{
  "id": "gateway",
  "type": "openai-compatible",
  "baseUrl": "https://llm-gateway.example.com/v1",
  "auth": {
    "type": "iam-token-exchange",
    "tokenEndpoints": [
      { "url": "https://iam-token.us-west-2.sso.example.com/v2/tokens/AWS_IAM", "region": "us-west-2" },
      { "url": "https://iam-token.us-east-1.sso.example.com/v2/tokens/AWS_IAM", "region": "us-east-1" }
    ],
    "service": "execute-api",
    "tokenField": "token",
    "cacheSeconds": 300,
    "assumeRoleArn": "arn:aws:iam::<account>:role/<gateway-caller>"
  },
  "models": [{ "id": "gpt-4.1", "contextWindow": 1000000, "maxTokens": 32768 }]
}
```

`sb.config.gateway.example.json` is a complete config built around it. `auth` and `apiKeySecret` are mutually exclusive.

| Field | Meaning |
|---|---|
| `tokenEndpoints` | Tried in order, typically the primary region and then fallbacks. Each request is an empty `POST`, signed for that entry's `region`. Any failure (network error, a 10 s timeout, a status other than 200 or 201, a body that is not JSON or has no string at `tokenField`) moves on to the next. https only; plain http is accepted for loopback hosts, for tests. |
| `service` | SigV4 service name the token endpoint verifies. Default `execute-api` (API Gateway with IAM auth). |
| `tokenField` | Top-level field of the JSON response that holds the token. Default `token`. |
| `cacheSeconds` | Reuse a token for at most this long. Default 300; 0 exchanges per request. |
| `assumeRoleArn` | `sts:AssumeRole` into this role from the default chain's identity before signing. |

The signed headers are `host`, `x-amz-date`, `x-amz-security-token` (present for instance-role, SSO and assumed-role credentials) and `user-agent`. The request has no body and no `content-type`.

The token is cached in process memory. If it is a JWT with an `exp` claim, the cache expires 30 seconds before `exp` when that is sooner than `cacheSeconds`. The JWT is decoded only for `exp`; its signature is not verified, since the gateway does that. Concurrent requests share one exchange. If the gateway answers `401`, the provider drops the cached token, exchanges a fresh one and replays the request once. The token is sent only to `baseUrl`'s origin (never across a redirect), and neither it nor any of its claims is logged: log lines and errors name the endpoint host, region and status only.

**Credentials.** The same AWS default chain as `sigv4-gateway`. On the AWS host that is the instance role, so the gateway's token endpoint must authorize the host's role, or `assumeRoleArn`. The host role also needs IAM permission for the call: list the token endpoints' execute-api ARNs (`llm.executeApiArns`) and/or the role (`llm.assumeRoleArns`) in the infra config ([aws.md](aws.md#1-configure)). Locally, the chain finds SSO or other profile credentials through `AWS_PROFILE`:

```sh
aws sso login --profile <profile>
AWS_PROFILE=<profile> pnpm sb serve
```

## Local API

HTTP and WebSocket on `127.0.0.1` (or `::1`), port from config (default 7878). With `api.auth.type: "mtls"` it is HTTPS. JSON bodies (`content-type: application/json`, at most 2 MiB). Every request, including the WebSocket upgrade, is authenticated: `Authorization: Bearer <token>`, `Authorization: SB-STS-V1 …`, or a client certificate ([auth.md](auth.md)). On AWS, clients reach the loopback API through an SSM port-forward ([aws.md](aws.md)).

| Method and path | Body | Response |
|---|---|---|
| `GET /v1/sessions` | | `200 {sessions: SessionSummary[]}` |
| `POST /v1/sessions` | `{profile}` | `201 SessionSummary` |
| `GET /v1/sessions/:id` | | `200 SessionSummary` |
| `POST /v1/sessions/:id/messages` | `{text, requestId?}` | `202 {submissionId}` |
| `POST /v1/sessions/:id/answer` | `{text}` | `200 {ok: true}` |
| `POST /v1/sessions/:id/archive` | | `200 SessionSummary` |
| `GET /v1/sessions/:id/events` (WebSocket) | | stream of `SessionEvent` text frames |

```ts
type SessionSummary = {
  id: string; profile: string; createdAt: number; archived: boolean;
  busy: boolean;                 // a run is working
  question?: string;             // the agent is waiting for an answer
  sandbox: { provider: string; id: string } | null;
};
```

Errors are `{error: {code, message}}`. Status codes: `400` (invalid body, unknown profile), `401` (authentication), `403` (browser origin), `404` (unknown session, another principal's session, or unknown route), `409` (archived session, or no open question), `413`, `415`, `500`.

### Events

A subscription streams events from the moment it opens. History is not replayed.

| `type` | Fields | Meaning |
|---|---|---|
| `user.message` | `text` | A user message was placed in the transcript. |
| `assistant.delta` | `text` | Streamed assistant text. The deltas of one response concatenate to its `assistant.message`. |
| `assistant.message` | `text` | A finished assistant response (text part). |
| `tool.started` | `callId, name, arguments` | The model called a tool. |
| `tool.output` | `callId, text` | Running output (combined stdout/stderr for `bash`). |
| `tool.finished` | `callId, name, isError, output` | The tool's result as the model sees it. |
| `question` | `question` | The agent called `ask_user` and is waiting; answer with `POST /answer`. |
| `sandbox.recreated` | | The session's sandbox was gone and has been recreated. |
| `done` | | The run answered; the session is idle. |
| `error` | `reason, message?` | The run ended without an answer (Pi Durable's run failure reason). |

Every event carries `sessionId`. Tool output and file contents are sandbox-controlled text: render them as plain text (`sb` strips terminal control characters). `transcriptReducer` in `packages/client` folds events into a transcript model; the [desktop app](desktop.md) keeps one per session because history is not replayed.

### Questions

`ask_user` is a parked Pi Durable tool call: it sleeps on a durable signal, holding no process. The question survives restarts (`GET /v1/sessions/:id` keeps reporting it), and `POST /answer` delivers the signal, after which the run continues.

## Authentication

Authentication sits behind one interface (`api/auth.ts`):

```ts
interface Authenticator {
  authenticate(request: IncomingMessage): Promise<Principal | undefined>;
}
```

The server calls it for every HTTP request and WebSocket upgrade before routing or reading the body. `undefined` means `401`. `api.auth` picks one of three ([auth.md](auth.md) has the design and threat model):

- `token` (default): `BearerTokenAuthenticator`, one operator token, 32 random bytes generated on first start and written to `<stateDir>/api-token` with mode 0600, compared in constant time. The token file is refused if group or others can read it.
- `sigv4`: `SigV4Authenticator`, whitelisted AWS principals proven by a presigned `sts:GetCallerIdentity` (60 s expiry, single use, bound to the request's method and path). The principal is the caller's assumed-role session or IAM user (`bindTo: "role"` shares sessions per role instead).
- `mtls`: `MtlsAuthenticator`, HTTPS with a required client certificate pinned by SHA-256 fingerprint.

Other properties of the API:

- It binds to loopback only; the config schema does not accept other addresses.
- There is no CORS. No `Access-Control-*` headers are sent, and any request with an `Origin` header is refused (`403`). A web page in the operator's browser cannot use the API even if it learned the token.
- Each request is logged as one JSON line with route, status, duration and session id. Bodies, message text, tool output and tokens are never logged.

Sessions are bound to `Principal.id` (above). `sb` picks the client side with `--auth token|sigv4|mtls` (default: the config's `api.auth.type`). With `--url` and `--auth sigv4|mtls` it needs no local config file.

## Configuration

`sb.config.json` (gitignored; start from `sb.config.example.json`). Relative paths resolve against the config file's directory.

| Key | Meaning |
|---|---|
| `stateDir` | SQLite store, API token, Docker sandbox socket directories, and (by default) the egress broker's CA and audit log under `egress/`. |
| `api` | `{host: "127.0.0.1" \| "::1", port, auth}`. `auth` is `{type: "token"}` (default), `{type: "sigv4", region, allow, audience?, stsEndpoint?, maxClockSkewSeconds?, bindTo?}` or `{type: "mtls", certPath, keyPath, clientCaPath?, allow}` ([auth.md](auth.md)). |
| `sandbox` | `{type: "docker", network?, connectMode?}`, or `{type: "firecracker", kernelPath, images, uid, gid, ...}` (see [firecracker.md](firecracker.md#host-prerequisites)). |
| `secrets` | `{type: "file", path}`, `{type: "env", prefix}`, or `{type: "aws-secrets-manager", prefix, region?, cacheTtlMs?}` (secret `NAME` is `<prefix>/NAME`; values cached in memory for 60 s by default and zeroed on expiry). Required if any provider names an `apiKeySecret` or any egress policy injects a credential. |
| `profiles` | `SandboxProfile[]` from `@sb-agent-sandboxes/core`: `name`, `image`, `cpu`, `memoryMb`, `egressPolicy`, optional `idleTimeoutSeconds` and `diskMb` (Firecracker: grow the sandbox's root filesystem to this size; the image ships with about 1.5 GiB free, which a large monorepo install exceeds). |
| `egressPolicies` | `EgressPolicy[]`. Every profile references one; the egress broker enforces it. See [egress.md](egress.md). |
| `egress` | `{enabled?, stateDir?, listen?, relayImage?, uplinkNetwork?, secretCacheMs?, limits?, audit?: {stderr, file}}`. `sb serve` starts the broker in-process. With `enabled: false` sandboxes get no network at all. `limits` overrides the broker's per-sandbox caps (`maxTunnelsPerSandbox`, `maxConnectionsPerSandbox`, timeouts, sizes; see [egress.md](egress.md)). |
| `providers` | LLM providers (above). |
| `defaultModel` | `{provider, model}` for new sessions. |
| `workdir` | The agent's working directory in the sandbox (default `/workspace`). |
| `idle` | `{enabled, timeoutSeconds, deleteAfterSeconds, checkIntervalSeconds}`, default on, 600 s, 7 days, 30 s ([Idle scheduler](#idle-scheduler)). |
