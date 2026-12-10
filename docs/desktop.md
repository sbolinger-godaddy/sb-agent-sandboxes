# Desktop app

`packages/desktop` is a small Electron app for the operator of an AWS-hosted control plane. It shows your sessions, streams a session's chat and tool output as it happens, lets you send messages, and notifies you when the agent asks you a question. It does the same things as `sb --auth sigv4`, with a window instead of a terminal.

The server is the same: the app uses the documented API ([control-plane.md](control-plane.md#local-api)) and nothing else.

## Run it

You need what `sb --auth sigv4` needs on AWS ([aws.md](aws.md), step 7): Node 22, pnpm, the [AWS CLI v2](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) with the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html), and an AWS profile that may start an SSM session on the host and is in the control plane's SigV4 allowlist (`api.auth.allow`).

```sh
pnpm install
pnpm --filter @sb-agent-sandboxes/desktop dev     # builds the workspace packages it uses, then opens the app
```

`pnpm --filter @sb-agent-sandboxes/desktop build` writes the bundles to `packages/desktop/out/`, and `start` runs them. There is no installer in this slice (see [Not in this slice](#not-in-this-slice)).

**Skip the Connect screen.** Copy `packages/desktop/sb.desktop.example.json` to `packages/desktop/sb.desktop.local.json` (gitignored) and fill in your profile, region and instance id. On launch the app reads it, connects, and opens on **Sessions**, where **New session** is one click (it uses `defaultProfile`, `base` unless you change it; *change* picks another). `SB_DESKTOP_CONFIG=/path/to/file.json` points at a seed file elsewhere. Values you later save on the Connect screen win over the seed; the seed only fills fields that are empty.

Otherwise, on the **Connect** screen, fill in:

| Field | What to enter |
|---|---|
| AWS profile | A profile from `~/.aws/config` (the drop-down lists them), or type one. |
| Region | The host's region, which must also be the server's `api.auth.region`. |
| Instance id | The host stack's `HostInstanceId` output. |
| Host port | The API port on the host, 7878 unless you changed `api.port`. |
| SSM document | `AWS-StartPortForwardingSession` (the default), or your deployment's `<name>-api-port-forward`. See below. |
| SigV4 audience | Empty, unless the server sets `api.auth.audience`. |
| Default sandbox profile | What **New session** uses; `base` by default. |

Then **Connect**. The status line shows each step: starting the port-forward, testing the API (`GET /v1/sessions`), then "Connected through the port-forward on local port N".

**Sessions** lists your sessions: id, sandbox profile, state (idle, busy, needs input, archived) and creation time. **New session** creates one with the default sandbox profile; *change* lets you type another. The API has no endpoint that lists profiles (they live in the server's config), so the app remembers the names you have used and offers them as suggestions. **Archive** asks first, then stops the session and destroys its sandbox; the conversation is kept.

A **session** shows its transcript: your messages, the agent's text as it streams, and each tool call. Click a tool call to expand its arguments and live output. When the agent asks a question, a highlighted answer box appears above the composer and the app shows a system notification. Clicking the notification opens that session. ⌘/Ctrl+Enter sends a message.

## How it connects

```
 desktop app (your machine)                                          sandbox host (EC2, private subnet)
 ───────────────────────────                                         ──────────────────────────────────
 main process ──spawns──► aws ssm start-session ──WebSocket──► SSM ──► SSM agent ──► 127.0.0.1:7878 API
      │                   listens on 127.0.0.1:<free port>
      └── HTTP / WebSocket to 127.0.0.1:<free port>,
          every request signed with SigV4
```

### The SSM port-forward, if you have not used SSM

The host has no public IP address and no inbound firewall rule, and the API listens only on the host's own loopback. Nothing on the internet or in the VPC can connect to it. [AWS Systems Manager Session Manager](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager.html) (SSM) is how you get in anyway. The SSM agent on the host keeps an outbound connection to the SSM service. When you run `aws ssm start-session`, your AWS CLI also connects out to SSM, and SSM joins the two.

A *port-forward* session makes that join look like a local port. The CLI listens on `127.0.0.1:<local port>` on your machine. Each connection to it is carried through SSM to the agent on the host, which connects to the API port on the host's loopback. So the app talks to `http://127.0.0.1:<local port>` and reaches the API, with no network path opened to anyone else.

IAM decides who may start the session. The API then checks every request on its own (below). Each check needs your AWS principal.

The app runs exactly this, with your profile as `AWS_PROFILE`:

```sh
aws ssm start-session --region <region> --target <instance id> \
  --document-name AWS-StartPortForwardingSession \
  --parameters '{"portNumber":["7878"],"localPortNumber":["<free port>"]}'
```

It picks a free local port each time, so it never collides with a forward you started yourself in a terminal. It waits up to 30 seconds for the CLI to print `Waiting for connections`. If the CLI exits while you are connected (network change, laptop sleep, session timeout), the app restarts it with backoff (1 s, doubling to 30 s, up to 8 tries) and resubscribes the open sessions. When the app quits, the CLI process is stopped.

**Which document.** `AWS-StartPortForwardingSession` is AWS's. It forwards to whatever port you give it, so IAM cannot restrict it to the API port ([aws.md](aws.md#7-start-a-session-through-the-ssm-port-forward)). With `host.ssmDocuments` on (the default), the deployment creates its own `<name>-api-port-forward` document, which fixes the port at 7878. The generated operator policy allows **only** that one, so enter it in the SSM document field if you use that policy. With your own document, the app sends only `localPortNumber`: any document name that does not start with `AWS-` is treated as one that pins the host port.

### Errors the app recognizes

- **Expired SSO login.** If the CLI says `Token has expired`, `Error when retrieving token from sso`, or mentions `sso login`, the app shows the exact command to run, `aws sso login --profile <profile>`, with a Copy button and a **Retry** button. Signing in opens your browser, which is why the app leaves it to you.
- **No Session Manager plugin.** The CLI says `SessionManagerPlugin is not found`. Install the plugin.
- **No AWS CLI.** `aws` is not on the `PATH` the app was started with. Apps started from the macOS Dock or Finder do not get your shell's `PATH`; start the app from a terminal, or set `SB_DESKTOP_AWS_CLI=/path/to/aws`.
- **Anything else** (access denied, unknown instance, target not connected): the app shows the CLI's error output under "AWS CLI output".
- **401 from the API.** The forward works but the control plane refused the signature: your principal is not in `api.auth.allow`, or the region or audience differs from the server's.

### Authentication

The app signs every request and every WebSocket upgrade exactly like `sb --auth sigv4` ([auth.md](auth.md#sigv4-whitelisted-aws-principals)): a fresh presigned `sts:GetCallerIdentity` per request, bound to that method and path, good once, for under a minute. The code is the same, `sigv4Auth()` from `packages/client`. Credentials come from the AWS SDK's default chain for the chosen profile: SSO, `credential_process`, assumed roles, static keys in the shared files. With a profile selected, environment-variable credentials are skipped. The server does not depend on the app: anything that speaks the protocol and signs with an allowed principal works.

`SB_DESKTOP_STS_ENDPOINT` overrides the STS endpoint the signature is made for. Set it only if the server's `api.auth.stsEndpoint` is not the regional default.

## Where things are kept

Everything is in the app's data directory: `~/Library/Application Support/sb-agent-sandboxes-desktop/` on macOS, `%APPDATA%\sb-agent-sandboxes-desktop\` on Windows, `~/.config/sb-agent-sandboxes-desktop/` on Linux.

- `settings.json`: profile name, region, instance id, host port, SSM document, audience, default sandbox profile, and the last 10 sandbox profile names. No credentials. Written atomically, mode 0600.
- `transcripts/<region>_<instance id>/<session id>.json`: one transcript per session. The server does not replay history to a new subscriber; it streams events from the moment the app subscribes. So the app keeps what it has seen, and shows it when you open the session again. Each file is capped at 2 MB, dropping the oldest items first. Anything that happened while the app was not watching is missing from it. When the app reconnects after a gap, the transcript says so ("Disconnected for a while: events in between are missing"), and the session's state is reloaded from `GET /v1/sessions/:id`. Delete the directory to clear the cache.

The app reads the AWS config file (`~/.aws/config`, or `AWS_CONFIG_FILE`) only to list its `[profile …]` section names. It never opens `~/.aws/credentials`; the AWS SDK and CLI read whatever they need themselves.

## Security posture

The renderer (the web page) is treated as if it could be compromised by what it displays, because transcripts are text written by the model and the sandbox.

- **The renderer holds no credentials and has no network access.** It can only call the typed functions of the preload bridge (`window.sb`, `src/shared/ipc.ts`). The main process holds the API client and the AWS credential chain, and returns plain results. IPC handlers check that the caller is the app's own window, and validate argument types and lengths.
- **Electron hardening.** `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, no `<webview>`. `window.open` is denied, navigation away from the app is blocked, and every permission request (camera, notifications from the page, …) is refused. Requests from the page to anything but the app's own files are cancelled.
- **Strict CSP**, as a meta tag and a response header: `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; …`. The built app has no inline script and loads nothing remote. `pnpm dev` relaxes it just enough for Vite's dev server (inline refresh preamble and styles, its local WebSocket).
- **Untrusted text stays text.** Control characters (terminal escapes and the like) are stripped by the same `sanitize()` that `sb` uses. Everything is rendered as React text nodes: no HTML, no markdown, no links. A tool that prints `<b>` shows `<b>`.
- **The port-forward runs without a shell**: the CLI's arguments are an array, and settings are validated (instance id, region, profile and document name patterns), so no field can inject a command.
- **Credentials go only to loopback.** The API client refuses any non-loopback URL, as in `sb`.
- **No telemetry, no auto-update, no crash reporting, no remote content.**

## Code

| File | What it does |
|---|---|
| `packages/client` | The API client shared with `sb`: HTTP, WebSocket events, `token` / `sigv4` / `mtls` auth, `watchSession` (reconnects with backoff, resyncs on open) and `transcriptReducer` (events to a transcript model). |
| `src/main/port-forward.ts` | The SSM port-forward supervisor. |
| `src/main/controller.ts` | Connection state, API calls, one subscription per open session, the transcript cache. No Electron imports, so tests run it. |
| `src/main/index.ts` | Electron wiring: the window and its hardening, IPC handlers, notifications. |
| `src/preload/index.ts` | The bridge. |
| `src/renderer/` | React UI: Connect, Sessions, Session. Plain CSS. |

Tests (`pnpm --filter @sb-agent-sandboxes/desktop test`) run without AWS or a display. A fake `aws` CLI (`src/main/testing/fake-aws.ts`) plays the port-forward: it prints `Waiting for connections`, forwards to a local port, or fails like an expired SSO login, a missing plugin, access denied, a hang, or a dropped connection. The controller tests run the real API server with SigV4 auth and a fake STS that verifies signatures, behind that fake forward, and go through connect, list, create, a streamed run, a question and its answer, the cache, an expired SSO login, a 401, and a forward that dies and comes back. A boot test loads the main process with a stub Electron and checks the window's settings, that `window.open` and navigation are refused, the IPC sender check, and the CSP.

`src/main/testing/demo-server.ts` starts the same server for trying the UI by hand without AWS. Its header comment explains how to point the app at it.

## Not in this slice

- A diff view of the agent's changes (PLAN.md's "basic diff view").
- More than one host or control plane at a time.
- Packaging: installers, code signing, notarization, auto-update.
- A UI for `token` or `mtls` auth. `packages/client` supports both; the app uses SigV4 only.
- Starting or stopping the host instance (see "Not built" in [aws.md](aws.md)).
