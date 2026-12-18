# sb-agent-sandboxes

Self-hosted, open-source cloud sandboxes for AI coding agents.

Open a desktop app, start a session, and get a fresh isolated Firecracker microVM on AWS where an agent can clone a repo, write code, run tests and browsers, push to GitHub, and talk back to you — without ever seeing a secret. Idle sandboxes sleep for ~nothing; conversation history outlives the sandbox.

Roughly "Amp Orbs for one person, that you run yourself."

**Status:** early development. See [PLAN.md](PLAN.md) for goals, non-goals, architecture, threat model, and MVP acceptance criteria.

## Repository layout

| Path | What it is |
|---|---|
| `packages/protocol` | Guest <-> host message types (zod schemas) and the length-prefixed JSON framing used over vsock / Unix sockets. |
| `packages/core` | Pluggable interfaces and their security contracts: `Sandbox` / `SandboxProvider`, `SecretBackend`, `EgressPolicy` (with the pure `decide()` function), `SandboxProfile`. Ships `EnvSecretBackend` and `FileSecretBackend` for local use and `AwsSecretsManagerSecretBackend` for AWS. |
| `packages/guest-agent` | The small process that runs inside a sandbox, listens on a socket, and executes exec / file requests. Bundled to a single file for baking into images. |
| `packages/egress-broker` | The egress broker: each sandbox's only way out. Enforces `EgressPolicy`, terminates TLS where a rule inspects requests, injects credentials, guards against DNS rebinding, audits every decision. Also the `sb-egress` CLI. See [docs/egress.md](docs/egress.md). |
| `packages/sandbox-docker` | `SandboxProvider` backed by Docker, for local development. Not a security boundary. With egress on, each sandbox gets its own network whose only peer is a relay to the broker. |
| `packages/sandbox-firecracker` | The production `SandboxProvider`: one jailed Firecracker microVM per sandbox, guest agent over vsock, one tap whose only reachable address is the sandbox's broker listener, real snapshot pause/resume. See [docs/firecracker.md](docs/firecracker.md). |
| `images/` | Reproducible guest artifacts: pinned kernel, `base` and `browser` root filesystems, manifest. See [images/README.md](images/README.md). |
| `packages/control-plane` | The long-running service: sessions (bound to the principal that created them), the durable agent loop (Pi Durable over SQLite), the sandbox `ExecutionEnv`, the idle scheduler, LLM providers (including the SigV4 gateway), and the authenticated API (token, SigV4 or mTLS). See [docs/control-plane.md](docs/control-plane.md) and [docs/auth.md](docs/auth.md). |
| `packages/client` | The API client shared by `sb` and the desktop app: HTTP and WebSocket events, the `token` / `sigv4` / `mtls` client auth, a reconnecting subscription, and `transcriptReducer` (events to a transcript model). |
| `packages/cli` | `sb`, a small client for the API (`--auth token\|sigv4\|mtls`), and a [pi extension](docs/pi.md) that lets a local pi drive sandbox sessions as tools. |
| `packages/mcp-server` | `sb-mcp`, an MCP server (stdio) so Claude Code, T3 Code or any MCP client can drive sandbox sessions as tools. See [docs/mcp.md](docs/mcp.md). |
| `packages/desktop` | The desktop app (Electron): starts the SSM port-forward itself, signs every request with SigV4, shows sessions, streamed transcripts and questions. See [docs/desktop.md](docs/desktop.md). |
| `infra/` | AWS CDK app: private VPC, the `.metal` sandbox host, Secrets Manager, buckets and log groups. Public shape; your values stay in a gitignored config. See [docs/aws.md](docs/aws.md). |

## Production substrate

Sandboxes run as Firecracker microVMs on a Linux host with KVM (`sandbox.type: "firecracker"`): own kernel, no inbound network, the guest agent reachable only over vsock, and one route out to the egress broker. The idle scheduler pauses a sandbox after 10 minutes without activity (to a memory snapshot, processes intact; the next message resumes it) and deletes it after 7 days paused (the conversation stays). Host prerequisites, the networking model, the snapshot lifecycle and how CI runs real VMs are in [docs/firecracker.md](docs/firecracker.md); guest images are built by [`images/build.sh`](images/README.md).

## On AWS

`infra/` deploys one `.metal` sandbox host in a private VPC with no public IP and no inbound rule. Operators reach the API through an SSM port-forward and sign every request with their own AWS principal (`sb --auth sigv4`, or the [desktop app](docs/desktop.md), which starts the port-forward for you). Secrets live in Secrets Manager, created empty and filled by you. Walkthrough, costs and teardown: [docs/aws.md](docs/aws.md).

## Run it locally

You need Node 22, pnpm and a running Docker daemon (Engine 28 or later, for the isolated sandbox networks). No API key is needed for the first run: the `fake` provider plays back a scripted agent.

```sh
pnpm install
pnpm build                                  # builds every package, including the guest agent and `sb`
cp sb.config.example.json sb.config.json    # gitignored; edit freely
```

The example config also lists Anthropic and OpenAI providers, and a `git` egress policy, that read their secrets from `secrets.local.json`. For the first run, either delete those two provider entries, the `git` profile and policy, and the `secrets` block, or create the secrets file (below). Then:

```sh
pnpm sb serve                     # terminal 1: control plane on 127.0.0.1:7878
pnpm sb new base                  # terminal 2: prints a session id, e.g. 2
pnpm sb send 2 "hello"            # streams the agent's tool calls and answer
pnpm sb ls                        # sessions, their state and sandbox
pnpm sb archive 2                 # stop it and remove its sandbox
```

On the first message the control plane starts a Docker sandbox from the profile's image. The fake agent runs `bash`, writes `hello.txt`, reads it back and answers. The sandbox's only way out is the egress broker, which `sb serve` runs in-process. The `base` profile's policy `none` denies everything; the `git` profile allows `registry.npmjs.org`, and `github.com/your-org/` with your `GITHUB_TOKEN` injected by the broker (edit the org placeholder first). Every decision lands in `.sb-state/egress/egress-audit.jsonl`. See [docs/egress.md](docs/egress.md). Kill `sb serve` while a tool is running and start it again: the run continues where it stopped.

State (the SQLite conversation store, the API token, sandbox sockets) lives in `.sb-state/`. The API token is generated on first start, mode 0600; `sb` reads it from there.

### With a real model

Keys never go in `sb.config.json`. Put them in a secrets file that only you can read:

```sh
cat > secrets.local.json <<'JSON'
{ "ANTHROPIC_API_KEY": "sk-ant-...", "OPENAI_API_KEY": "sk-...", "GITHUB_TOKEN": "github_pat_..." }
JSON
chmod 600 secrets.local.json
```

`secrets.local.json` is matched by `.gitignore`. Point `defaultModel` at a configured provider, for example `{ "provider": "anthropic", "model": "claude-sonnet-5-5" }` (any id from pi-ai's Anthropic catalog) or `{ "provider": "openai", "model": "gpt-4o-mini" }`, and restart `sb serve`. New sessions use the new default; the file is re-read on every request, so rotating a key needs no restart. The key is only used in the control plane's outbound model requests and never reaches the sandbox.

For an LLM gateway that authenticates by AWS principal, see the `sigv4-gateway` provider and `openai-compatible` with `iam-token-exchange` auth (a SigV4-signed token exchange, example in `sb.config.gateway.example.json`) in [docs/control-plane.md](docs/control-plane.md#llm-providers).

If the agent asks a question, `sb send` exits with status 3 and prints the command to answer it: `pnpm sb answer 2 "use main"`.

## Development

Requirements: Node 22 (see `.nvmrc`), pnpm (`corepack enable`), [gitleaks](https://github.com/gitleaks/gitleaks#installing) for the pre-commit hook, and Docker for the integration test.

```sh
pnpm install        # also installs the gitleaks + biome pre-commit hook
pnpm lint           # biome
pnpm typecheck
pnpm test           # unit tests in every package
pnpm test:docker    # builds, then runs the Docker integration and end-to-end tests
pnpm --filter @sb-agent-sandboxes/desktop dev           # the desktop app (docs/desktop.md)
pnpm --filter @sb-agent-sandboxes/infra synth           # cdk synth with the placeholder config (no AWS account needed)
pnpm --filter @sb-agent-sandboxes/infra synth:existing  # the same, deploying into an existing VPC and account baseline
```

The Docker tests are opt-in (`SB_DOCKER_TESTS=1`, set by `pnpm test:docker`) and skip if no Docker daemon is reachable. The egress integration test runs a sandbox behind an in-process broker and fake HTTPS upstream, and checks injection, that no secret bytes are visible in the sandbox, denial and audit, no direct route, and no metadata endpoint. The end-to-end test runs `sb serve` with the fake provider, drives a session through the API, kills the control plane mid-tool-call, and checks the run resumes without duplicating the message. Both use `node:22-bookworm-slim` by default; override with `SB_DOCKER_TEST_IMAGE`.

Local configuration and secrets belong in gitignored files (`sb.config.json`, `*.local.*`, `config.local.*`, `.env*`). See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE).
