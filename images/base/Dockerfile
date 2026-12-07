# The `base` guest layer: Debian 12, Node 22, git, curl, Docker, the guest
# agent and its init. Built by ../build.sh, which exports it to rootfs.ext4.
# Nothing here is started by Docker: the VM boots /sbin/sb-init. build.sh
# empties /etc/resolv.conf (no DNS in the guest; the broker resolves names)
# and sets the hostname, which Docker controls during the build.
ARG BASE_IMAGE=node:22-bookworm-slim
FROM ${BASE_IMAGE}

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git iproute2 procps socat tini \
      docker.io containerd runc iptables \
 # The guest kernel has no nf_tables; dockerd's iptables must use the legacy backend.
 && update-alternatives --set iptables /usr/sbin/iptables-legacy \
 && update-alternatives --set ip6tables /usr/sbin/ip6tables-legacy \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/*

COPY rootfs/ /
COPY guest-agent.mjs /opt/sb-agent/guest-agent.mjs
RUN chmod 0755 /sbin/sb-init /sbin/sb-services \
 && chmod 0644 /opt/sb-agent/guest-agent.mjs \
 && mkdir -p /workspace /etc/sb-egress /usr/local/share/ca-certificates \
 && node --version && dockerd --version && git --version && socat -V | head -2
