# Guest kernel

The sandbox boots an uncompressed `vmlinux` built by the Firecracker project for its own CI (`firecracker-ci/v1.15`, Linux 6.1 LTS). `fetch.sh` downloads it by pinned URL and SHA-256 (`../versions.env`), and checks that the config has every option the sandbox relies on: vsock, virtio block and net, `ip=` autoconfiguration, ext4, and what `dockerd` needs inside the VM (overlayfs, bridge, veth, iptables NAT and conntrack, cgroups v2, namespaces).

Why not build it here: a kernel build takes 15–30 minutes on a CI runner, and these images are already built and tested by Firecracker against the Firecracker version we pin. The trade-off is that we take their config. Notably it has no `CONFIG_NF_TABLES`, so the base image switches iptables to its legacy backend for `dockerd`.

To build your own instead, start from Firecracker's guest configs (`resources/guest_configs/` in the Firecracker repository), keep the options `fetch.sh` checks, and point `KERNEL_URL` and `KERNEL_SHA256` at your artifact.
