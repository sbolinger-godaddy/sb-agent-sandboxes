# sb-agent-sandboxes

Self-hosted, open-source cloud sandboxes for AI coding agents.

Open a desktop app, start a session, and get a fresh isolated Firecracker microVM on AWS where an agent can clone a repo, write code, run tests and browsers, push to GitHub, and talk back to you — without ever seeing a secret. Idle sandboxes sleep for ~nothing; conversation history outlives the sandbox.

Roughly "Amp Orbs for one person, that you run yourself."

**Status:** early development. See [PLAN.md](PLAN.md) for goals, non-goals, architecture, threat model, and MVP acceptance criteria.

## Repository layout

| Path | What it is |
|---|---|
| `packages/protocol` | Guest <-> host message types (zod schemas) and the length-prefixed JSON framing used over vsock / Unix sockets. |
| `packages/core` | Pluggable interfaces and their security contracts: `Sandbox` / `SandboxProvider`, `SecretBackend`, `EgressPolicy` (with the pure `decide()` function), `SandboxProfile`. Ships `EnvSecretBackend` and `FileSecretBackend` for local use. |
| `packages/guest-agent` | The small process that runs inside a sandbox, listens on a socket, and executes exec / file requests. Bundled to a single file for baking into images. |
| `packages/sandbox-docker` | `SandboxProvider` backed by Docker, for local development. Not a security boundary. |

Not built yet: control plane, egress/secret broker runtime, Firecracker provider, AWS infrastructure, desktop app.

## Development

Requirements: Node 22 (see `.nvmrc`), pnpm (`corepack enable`), [gitleaks](https://github.com/gitleaks/gitleaks#installing) for the pre-commit hook, and Docker for the integration test.

```sh
pnpm install        # also installs the gitleaks + biome pre-commit hook
pnpm lint           # biome
pnpm typecheck
pnpm test           # unit tests in every package
pnpm test:docker    # builds the guest agent, then runs the Docker integration test
```

The Docker integration test is opt-in (`SB_DOCKER_TESTS=1`, set by `pnpm test:docker`) and skips if no Docker daemon is reachable. It uses `node:22-bookworm-slim` by default; override with `SB_DOCKER_TEST_IMAGE`.

Local configuration and secrets belong in gitignored files (`*.local.*`, `config.local.*`, `.env*`). See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE).
