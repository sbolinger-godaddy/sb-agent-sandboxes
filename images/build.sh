#!/usr/bin/env bash
# Builds the guest artifacts into <out-dir> (default images/out, gitignored):
#
#   vmlinux                 pinned Firecracker CI kernel (kernel/fetch.sh)
#   base/rootfs.ext4        Debian 12 + Node 22 + git + curl + Docker + guest agent
#   browser/rootfs.ext4     base + Playwright + headless Chromium   (with --browser)
#   manifest.json           versions and SHA-256 of every artifact
#
# Needs Docker (with buildx) and a built guest agent
# (`pnpm --filter '@sb-agent-sandboxes/guest-agent...' build`). No root, loop
# devices or VMs: each layer is a Docker build, exported as a tar and turned
# into an ext4 image with `mkfs.ext4 -d` inside a tools container.
#
# Usage: images/build.sh [--browser] [out-dir]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/.." && pwd)"
# shellcheck source=versions.env
. "$here/versions.env"

browser=false
if [ "${1:-}" = "--browser" ]; then browser=true; shift; fi
out="$(mkdir -p "${1:-$here/out}" && cd "${1:-$here/out}" && pwd)"
agent="$repo/packages/guest-agent/dist/guest-agent.mjs"
[ -f "$agent" ] || { echo "build the guest agent first: $agent is missing" >&2; exit 1; }

"$here/kernel/fetch.sh" "$out"

# layer <name> <docker build args...>: builds images/<name> into $out/<name>/rootfs.ext4
layer() {
  local name="$1" free_mib="$2"; shift 2
  local ctx tag="sb-guest-${name}:build"
  ctx="$(mktemp -d)"
  cp -R "$here/$name/." "$ctx/"
  if [ "$name" = base ]; then cp "$agent" "$ctx/guest-agent.mjs"; fi
  docker buildx build --platform linux/amd64 --load --tag "$tag" "$@" "$ctx"
  rm -rf "$ctx"

  mkdir -p "$out/$name"
  local cid
  cid="$(docker create --platform linux/amd64 "$tag" /bin/true)"
  docker export "$cid" > "$out/$name/rootfs.tar"
  docker rm "$cid" > /dev/null
  local size_mib
  # Contents plus 10% for filesystem overhead, plus free space for the agent's work.
  size_mib=$(( $(wc -c < "$out/$name/rootfs.tar") / 1048576 * 11 / 10 + free_mib ))
  docker run --rm --platform linux/amd64 --network none \
    -v "$out/$name:/out" "$TOOLS_IMAGE" sh -euc '
      root=$(mktemp -d)
      tar -xf /out/rootfs.tar -C "$root" --numeric-owner
      # Docker manages these inside containers; in the VM they must be ours.
      rm -f "$root/.dockerenv"
      : > "$root/etc/resolv.conf"
      printf "sandbox\n" > "$root/etc/hostname"
      printf "127.0.0.1 localhost sandbox\n::1 localhost\n" > "$root/etc/hosts"
      rm -f /out/rootfs.ext4
      # Fixed UUID, hash seed and superblock times, so the same tar gives the same image.
      E2FSPROGS_FAKE_TIME=1 mkfs.ext4 -q -F -L sb-root -U clear \
        -E hash_seed=00000000-0000-0000-0000-000000000000,root_owner=0:0 \
        -d "$root" /out/rootfs.ext4 '"${size_mib}"'M
      rm /out/rootfs.tar
    '
  echo "$name: $out/$name/rootfs.ext4 (${size_mib} MiB)"
}

layer base "$BASE_FREE_MIB" --build-arg "BASE_IMAGE=$BASE_IMAGE"
if $browser; then
  layer browser "$BROWSER_FREE_MIB" \
    --build-arg "BASE_LAYER=sb-guest-base:build" \
    --build-arg "PLAYWRIGHT_VERSION=$PLAYWRIGHT_VERSION"
fi

sha() { if command -v sha256sum > /dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
{
  printf '{\n'
  printf '  "kernel": { "version": "%s", "file": "vmlinux", "sha256": "%s" },\n' "$KERNEL_VERSION" "$(sha "$out/vmlinux")"
  printf '  "guestAgent": { "sha256": "%s" },\n' "$(sha "$agent")"
  printf '  "layers": {\n'
  printf '    "base": { "from": "%s", "file": "base/rootfs.ext4", "sha256": "%s" }' "$BASE_IMAGE" "$(sha "$out/base/rootfs.ext4")"
  if $browser; then
    printf ',\n    "browser": { "from": "base", "playwright": "%s", "file": "browser/rootfs.ext4", "sha256": "%s" }' "$PLAYWRIGHT_VERSION" "$(sha "$out/browser/rootfs.ext4")"
  fi
  printf '\n  },\n'
  printf '  "builtAt": "%s",\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '  "commit": "%s"\n' "$(git -C "$repo" rev-parse HEAD 2>/dev/null || echo unknown)"
  printf '}\n'
} > "$out/manifest.json"
cat "$out/manifest.json"
