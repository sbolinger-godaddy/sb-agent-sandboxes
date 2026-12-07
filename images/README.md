# Guest images

Reproducible guest artifacts for the Firecracker substrate (`packages/sandbox-firecracker`). Everything is built from pinned inputs in [`versions.env`](versions.env), with Docker and shell only: no cloud account, no root, no VM.

```sh
pnpm --filter '@sb-agent-sandboxes/guest-agent...' build   # the agent baked into base
images/build.sh                  # vmlinux + base/rootfs.ext4 + manifest.json into images/out/
images/build.sh --browser        # also browser/rootfs.ext4
```

| Artifact | What it is |
|---|---|
| `vmlinux` | Firecracker CI guest kernel, Linux 6.1, fetched by URL + SHA-256 ([kernel/](kernel/README.md)). |
| `base/rootfs.ext4` | Debian 12, Node 22, `git`, `curl`, `ca-certificates`, Docker (`dockerd`, containerd, runc, legacy iptables), `socat`, `tini`, the bundled guest agent, and the init. |
| `browser/rootfs.ext4` | `base` plus Playwright and headless Chromium with its system libraries. `node /opt/sb-browser/smoke.mjs` prints a local page's title. |
| `manifest.json` | Kernel version, base image digest, Playwright version, and the SHA-256 of every artifact and of the guest agent bundle. |

Images stay out of git (`images/out/` is ignored). CI builds them and uploads them as workflow artifacts.

## Layers

Each layer is a Dockerfile `FROM` the previous one (`base` → `browser`), so a later `desktop` layer (Xvfb, a window manager, screen capture) is one more directory and one more `layer` call in `build.sh`. `build.sh` exports each layer's filesystem and writes it into an ext4 image with `mkfs.ext4 -d` inside a pinned Debian container, with a fixed UUID and hash seed. The image is sparse: free space costs nothing on disk until the guest writes to it.

## Boot

The VM boots `/sbin/sb-init` (`init=` on the kernel command line). It:

1. mounts `/proc`, `/sys`, `/dev`, `/run`, `/tmp` and the cgroup v2 hierarchy;
2. reads the config drive (`/dev/vdb`, a tar the host writes) into `/run/sb-config`: the `env` file (the public proxy and CA settings, the only environment anything gets) and the broker CA;
3. installs the CA into `/etc/sb-egress` (alone and appended to the system roots) and into the system trust store;
4. hands PID 1 to `tini`, which runs `/sbin/sb-services`: `dockerd`, and the guest agent on vsock port 1024 (restarted if it exits).

The guest has no DNS server (`/etc/resolv.conf` is empty) and no default route; tools reach the outside only through `HTTPS_PROXY`, the host's egress broker, which resolves names itself.
