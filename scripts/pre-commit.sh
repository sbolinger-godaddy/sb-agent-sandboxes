#!/usr/bin/env sh
# Pre-commit hook (installed by simple-git-hooks on `pnpm install`).
# Blocks commits that contain secrets or fail lint/format checks.
set -eu

if ! command -v gitleaks >/dev/null 2>&1; then
  echo "pre-commit: gitleaks is not installed; refusing to commit unscanned changes." >&2
  echo "Install it from https://github.com/gitleaks/gitleaks#installing (e.g. 'brew install gitleaks')." >&2
  exit 1
fi

gitleaks git --pre-commit --staged --redact --no-banner
pnpm exec biome check --staged --no-errors-on-unmatched
