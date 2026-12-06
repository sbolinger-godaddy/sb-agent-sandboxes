# Contributing

Thanks for your interest! This project is early; [PLAN.md](PLAN.md) is the
spec, and changes to it are discussed in issues before code is written.

## Ground rules

- **This is a public repository.** Never commit account IDs, ARNs,
  hostnames, IPs of real infrastructure, tokens, or anything specific to an
  organization. Put local values in gitignored files (`*.local.*`,
  `config.local.*`, `.env*`). `gitleaks` runs on every commit and in CI; if it
  flags a false positive, prefer a placeholder value over an allowlist entry.
- **The agent is untrusted.** Anything coming from inside a sandbox is
  attacker-controlled input. Interfaces in `packages/core` document their
  security contract; changes that weaken one need an explicit rationale.
- Keep packages small and dependency-light, especially `guest-agent`, which
  is baked into sandbox images.

## Workflow

1. Install Node 22 (`.nvmrc`), pnpm (via `corepack enable`), and
   [gitleaks](https://github.com/gitleaks/gitleaks#installing).
2. `pnpm install` — also installs the pre-commit hook.
3. Before opening a PR: `pnpm lint && pnpm typecheck && pnpm test`. If you
   touched the Docker provider or guest agent, also run `pnpm test:docker`.
4. Every change needs tests. Every exported interface needs a doc comment
   describing its contract.

By contributing you agree that your contributions are licensed under the
Apache License 2.0.
