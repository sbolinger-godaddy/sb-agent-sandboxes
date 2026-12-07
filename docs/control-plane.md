# Control plane

The control plane (`packages/control-plane`) is the one long-running service. It owns conversations, runs the agent loop, decides when sandboxes exist, runs the egress broker (see [egress.md](egress.md)), and serves an authenticated local API. The sandbox only executes tools: no LLM credentials, conversation history, or agent loop ever live inside it (PLAN.md, "Agent loop in the control plane, not the VM").

```
 sb / desktop app ──HTTP+WS, bearer token──► API server (127.0.0.1)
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
| `sandbox/guest-channel.ts` | Host side of the guest protocol: validation, request correlation, reconnects. |
| `sandbox/execution-env.ts` | Pi Durable's `ExecutionEnv` on top of the guest channel. |
| `agent/extension.ts` | The `ask_user` tool and the sandbox system prompt section. |
| `providers/` | Builds pi-ai `Models` from config; extension point for new provider types. |
| `api/` | HTTP + WebSocket server, the `Authenticator` interface, event translation. |
| `config.ts` | The zod schema for `sb.config.json`. |

## Sessions and sandboxes

A **session** is one Pi Durable conversation plus zero or one sandbox. The session id is the conversation id. The session record (profile, created time, archived flag, sandbox binding) is a Pi Durable document stored in the same SQLite file and written in the same atomic commits as the conversation, so the two cannot disagree after a crash.

Lifecycle, following PLAN.md "Lifecycle":

1. **Create.** `POST /v1/sessions {profile}` creates the conversation with the default model and the profile name. No sandbox exists yet.
2. **First tool call.** Pi Durable builds an execution environment for every tool call through `HarnessOptions.env`. The pool returns the session's `SandboxExecutionEnv` immediately; the sandbox is only created when that environment first opens a guest connection. The binding `{provider, id}` is then committed to the session record.
3. **Work.** Tool calls run in the sandbox over the protocol. Concurrent calls share one sandbox and one connection.
4. **Control plane restart.** Opening the storage reopens every conversation; `harness.resume()` continues runs that were in flight. On the next guest connection the pool calls `SandboxProvider.attach(id, profile)`:
   - sandbox present and running: reattach, with files and state intact;
   - sandbox gone or not running: destroy what is left, create a fresh sandbox, and in the same commit as the new binding admit a note into the conversation telling the agent its working copy was recreated (lifecycle step 5). The API emits `sandbox.recreated`.
5. **Archive.** `POST /v1/sessions/:id/archive` aborts any run, destroys the sandbox, clears the binding and marks the session archived. The transcript stays; archived sessions refuse new messages.

Idle snapshotting (lifecycle step 3) needs `pauseResume`. The Firecracker substrate has it ([firecracker.md](firecracker.md#snapshot-lifecycle)); Docker does not. Deciding *when* to pause an idle sandbox and when to delete a paused one is the scheduler's job, which arrives with the AWS slice; the control plane does not pause sandboxes on its own yet.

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
| `openai-compatible` | pi-ai's chat-completions API against any `baseUrl` (OpenAI, vLLM, Ollama, a proxy), with explicitly listed models. |
| `sigv4-gateway` | **Reserved.** Accepted by the schema; building it throws `UnsupportedError`. See `providers/sigv4.ts` for the intended design. |

Keys are never in the config. A provider names `apiKeySecret`, which is resolved through the configured `SecretBackend` (`file` or `env`) on every request, used for the outbound request only, and never logged, stored in a conversation, or sent to a sandbox. Ambient variables such as `OPENAI_API_KEY` are not consulted.

To add a provider type: add a variant to `ProviderConfigSchema` and a case in `buildProvider()` returning a pi-ai `Provider` (usually via `createProvider()`). Nothing else changes.

## Local API

HTTP and WebSocket on `127.0.0.1` (or `::1`), port from config (default 7878). JSON bodies (`content-type: application/json`, at most 2 MiB). Every request, including the WebSocket upgrade, needs `Authorization: Bearer <token>`.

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

Errors are `{error: {code, message}}`. Status codes: `400` (invalid body, unknown profile), `401` (authentication), `403` (browser origin), `404` (unknown session or route), `409` (archived session, or no open question), `413`, `415`, `500`.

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

Every event carries `sessionId`. Tool output and file contents are sandbox-controlled text: render them as plain text (`sb` strips terminal control characters).

### Questions

`ask_user` is a parked Pi Durable tool call: it sleeps on a durable signal, holding no process. The question survives restarts (`GET /v1/sessions/:id` keeps reporting it), and `POST /answer` delivers the signal, after which the run continues.

## Authentication

Authentication sits behind one interface (`api/auth.ts`):

```ts
interface Authenticator {
  authenticate(request: IncomingMessage): Promise<Principal | undefined>;
}
```

The server calls it for every HTTP request and WebSocket upgrade before routing or reading the body. `undefined` means `401`. This slice ships `BearerTokenAuthenticator`: one operator token, 32 random bytes generated on first start and written to `<stateDir>/api-token` with mode 0600, compared in constant time. The token file is refused if group or others can read it.

Other properties of the API:

- It binds to loopback only; the config schema does not accept other addresses.
- There is no CORS. No `Access-Control-*` headers are sent, and any request with an `Origin` header is refused (`403`). A web page in the operator's browser cannot use the API even if it learned the token.
- Each request is logged as one JSON line with route, status, duration and session id. Bodies, message text, tool output and tokens are never logged.

**Extension point.** PLAN.md calls for whitelisted mTLS client certificates or SigV4-signed AWS principals. Each is a new `Authenticator`: for mTLS, an HTTPS server with `requestCert` and a check of `request.socket.getPeerCertificate()` against an allowlist; for SigV4, a check of the request signature against whitelisted IAM principals. `Principal.id` is there so sessions can later be bound to the identity that created them ("Sessions are bound to the identity that created them"). With a single operator token, every authenticated caller is the same principal, so this slice does not bind sessions yet.

## Configuration

`sb.config.json` (gitignored; start from `sb.config.example.json`). Relative paths resolve against the config file's directory.

| Key | Meaning |
|---|---|
| `stateDir` | SQLite store, API token, Docker sandbox socket directories, and (by default) the egress broker's CA and audit log under `egress/`. |
| `api` | `{host: "127.0.0.1" \| "::1", port}`. |
| `sandbox` | `{type: "docker", network?, connectMode?}`, or `{type: "firecracker", kernelPath, images, uid, gid, ...}` (see [firecracker.md](firecracker.md#host-prerequisites)). |
| `secrets` | `{type: "file", path}` or `{type: "env", prefix}`. Required if any provider names an `apiKeySecret` or any egress policy injects a credential. |
| `profiles` | `SandboxProfile[]` from `@sb-agent-sandboxes/core`. |
| `egressPolicies` | `EgressPolicy[]`. Every profile references one; the egress broker enforces it. See [egress.md](egress.md). |
| `egress` | `{enabled?, stateDir?, listen?, relayImage?, uplinkNetwork?, secretCacheMs?, audit?: {stderr, file}}`. `sb serve` starts the broker in-process. With `enabled: false` sandboxes get no network at all. |
| `providers` | LLM providers (above). |
| `defaultModel` | `{provider, model}` for new sessions. |
| `workdir` | The agent's working directory in the sandbox (default `/workspace`). |
