#!/usr/bin/env bash
# Downloads the pinned guest kernel (and its config) and verifies both
# checksums. Usage: kernel/fetch.sh <out-dir>
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=../versions.env
. "$here/versions.env"
out="${1:?usage: fetch.sh <out-dir>}"
mkdir -p "$out"

sha256() { if command -v sha256sum > /dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
fetch() { # url sha256 dest
  if [ -f "$3" ] && [ "$(sha256 "$3")" = "$2" ]; then return; fi
  curl -sSfL --retry 3 -o "$3.part" "$1"
  local got
  got="$(sha256 "$3.part")"
  if [ "$got" != "$2" ]; then
    echo "checksum mismatch for $1: expected $2, got $got" >&2
    rm -f "$3.part"
    exit 1
  fi
  mv "$3.part" "$3"
}
fetch "$KERNEL_URL" "$KERNEL_SHA256" "$out/vmlinux"
fetch "$KERNEL_CONFIG_URL" "$KERNEL_CONFIG_SHA256" "$out/vmlinux.config"

# Options the sandbox relies on; fail loudly if a future pin drops one.
for option in VIRTIO_VSOCKETS VIRTIO_BLK VIRTIO_NET IP_PNP EXT4_FS OVERLAY_FS BRIDGE VETH \
  IP_NF_IPTABLES IP_NF_NAT IP_NF_TARGET_MASQUERADE NETFILTER_XT_MATCH_ADDRTYPE \
  NETFILTER_XT_MATCH_CONNTRACK BRIDGE_NETFILTER CGROUPS MEMCG CGROUP_PIDS CGROUP_BPF \
  NAMESPACES USER_NS PID_NS NET_NS SECCOMP_FILTER DEVTMPFS_MOUNT; do
  grep -q "^CONFIG_${option}=y$" "$out/vmlinux.config" || {
    echo "kernel ${KERNEL_VERSION} lacks CONFIG_${option}=y" >&2
    exit 1
  }
done
echo "kernel ${KERNEL_VERSION}: $out/vmlinux"
