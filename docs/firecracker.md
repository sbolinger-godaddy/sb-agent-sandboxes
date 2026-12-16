# Firecracker substrate

`packages/sandbox-firecracker` is the production `SandboxProvider`. Each sandbox is one [Firecracker](https://firecracker-microvm.github.io/) microVM: its own kernel, its own root filesystem, no inbound network, a vsock channel to the host, and exactly one route out, to its own egress broker listener. This document covers host prerequisites, the isolation and networking model, the snapshot lifecycle, and how CI tests it. Guest images are built by [`images/`](../images/README.md).

```
            control plane (root)                                  microVM (jailed Firecracker, uid 64000)
 ┌───────────────────────────────────────┐              ┌────────────────────────────────────────────┐
 │ FirecrackerSandboxProvider            │── API ──────►│ run/firecracker.socket                     │
 │   connect() ── v.sock "CONNECT 1024" ─┼── vsock ────►│ socat VSOCK-LISTEN:1024 ─► guest agent     │
 │ EgressBroker                          │              │                                            │
 │   listener 198.18.0.1:3128  ◄─────────┼── tap sbt0 ──┤ eth0 198.18.0.2/30, no route, no DNS       │
 └───────────────────────────────────────┘   (/30)      │ HTTPS_PROXY=http://198.18.0.1:3128         │
                                                         └────────────────────────────────────────────┘
```

## Host prerequisites

- **Linux on x86_64 with KVM**: bare metal, a `.metal` EC2 instance, or a VM with nested virtualization. `/dev/kvm` must exist and be readable and writable by root. `vhost_vsock` is not needed: Firecracker implements vsock itself.
- **Firecracker and jailer 1.18.0**, from the same [release tarball](https://github.com/firecracker-microvm/firecracker/releases/tag/v1.18.0) (the jailer refuses to be mixed with other builds). CI pins the tarball by SHA-256; do the same.
- **Root** for the control plane process. The provider runs `jailer` (which needs root to chroot, `mknod` and drop privileges), creates tap devices with `ip`, and installs nftables rules with `nft`. Firecracker itself never runs as root.
- **An unprivileged uid/gid** for the VMs (config `uid`/`gid`), e.g. `useradd --system --uid 64000 --no-create-home --shell /usr/sbin/nologin sbfc`. It must not be 0.
- **cgroup v2** mounted at `/sys/fs/cgroup`, and a parent cgroup for the VMs: `mkdir /sys/fs/cgroup/sb-firecracker` (or set `cgroupParent: null` to skip CPU and memory limits).
- `iproute2`, `nftables` (`nft`), GNU `cp` (for `--reflink=auto --sparse=always`) and `resize2fs` (e2fsprogs) for profiles with `diskMb`.
- A **short, symlink-free, absolute `stateDir`** on a filesystem with room for every sandbox's root filesystem and snapshots. The jail's Unix socket paths are built from it and must fit in 107 bytes; the provider refuses longer paths at startup. A filesystem with reflinks (XFS, btrfs) makes each sandbox's rootfs copy instant and shares unchanged blocks. The AWS stack formats its state volume as XFS with reflinks ([aws.md](aws.md#the-host)).

Config (`sb.config.json`):

```json
"sandbox": {
  "type": "firecracker",
  "kernelPath": "/srv/sb/images/vmlinux",
  "images": {
    "base": "/srv/sb/images/base/rootfs.ext4",
    "browser": "/srv/sb/images/browser/rootfs.ext4"
  },
  "uid": 64000,
  "gid": 64000,
  "stateDir": "/srv/sb/fc"
}
```

Profiles then name an image key (`"image": "base"`). Optional fields: `firecrackerBinary` / `jailerBinary` (default `/usr/local/bin/...`), `addressPool` (default `198.18.0.0/16`), `cgroupParent` (default `sb-firecracker`), `requireEgressToken` (default `false`, see below) and `console` (guest kernel log in each sandbox's log file; off by default because it is unbounded).

## Isolation

Each VM is started by `jailer`, which:

- copies the Firecracker binary into a chroot at `<stateDir>/jail/firecracker/<id>/root` and `pivot_root`s into it, in a new mount namespace;
- starts Firecracker in a new PID namespace (`--new-pid-ns`), where it is PID 1 and cannot see or signal any other process;
- writes CPU (`cpu.max`, so a fractional `profile.cpu` is honoured) and memory limits to a cgroup v2 under `sb-firecracker/<id>`: `memory.high` = guest memory + 256 MiB for the VMM, above which the kernel reclaims the host page cache the guest's disk I/O accumulates (charged to the same cgroup) and throttles the VM, and `memory.max` 512 MiB higher still as the hard stop;
- drops to the configured uid/gid and execs Firecracker with its default seccomp filter (never `--no-seccomp`).

Inside the jail are only: the kernel and a private copy of the root filesystem (owned by the VM's uid; nothing is shared between VMs, not even an inode), the read-only config drive, the API and vsock sockets, and snapshots. Firecracker gets no environment from the control plane.

What the guest sees:

- `/dev/vda`: its root filesystem, a sparse copy of the profile's image, grown to the profile's `diskMb` if set (the copy is truncated to that size and `resize2fs` run on it before boot; the hole costs nothing until written).
- `/dev/vdb`: the **config drive**, a read-only tar with the `env` file and the broker CA. That env, the public proxy and CA settings from `guestProxyEnv()` in core, is the only environment the agent and `dockerd` get. It is the same variable set as the Docker substrate.
- `vsock` port 1024: the guest agent. The guest's first message on every connection is still `lifecycle.ready`.
- With egress on, `eth0` on a /30. Without it, no network device at all.

### Guest agent over vsock

Node has no `AF_VSOCK`. The guest agent keeps listening on its Unix socket (`/run/sb-agent/agent.sock`) and `serve --vsock 1024` starts `socat VSOCK-LISTEN:1024,fork UNIX-CONNECT:/run/sb-agent/agent.sock` as a child it supervises. `socat` is one Debian package, has supported vsock since 1.7.4, needs no compiler in the image build, and forks per connection, so concurrent connections behave exactly as on the Unix socket. If `socat` exits, the agent exits too, and the init restarts both. A native addon or a small C helper would save one process per connection, at the cost of a toolchain in the image build and code to maintain.

On the host, `connect()` opens Firecracker's vsock Unix socket (`v.sock` in the jail), sends `CONNECT 1024\n`, waits for `OK <port>\n`, and hands the rest of the stream to the caller (`vsock.ts`).

## Networking

Each sandbox with egress gets one address slot from `addressPool`: a tap device `sbt<slot>` and a /30, with the host on `.1` and the guest on `.2`. The kernel's `ip=` argument configures the guest's address with **no gateway** (so no default route) and no DNS server; `/etc/resolv.conf` in the image is empty. The broker resolves names itself.

**Attribution: the listener address is the sandbox.** The egress broker's listener for a sandbox binds `<host .1 of its /30>:3128`, with `requireToken: false`. The broker attributes every connection by the listener it arrived on, so a guest cannot claim to be another sandbox: it would have to reach another sandbox's listener address, and the firewall below makes that impossible. The guest cannot hold a token securely anyway; anything handed to it, the agent can read. `requireEgressToken: true` keeps the preamble as belt and braces: the broker then listens on host loopback, and an in-process relay on the tap address adds the token (it lives only in the control plane process and parses nothing).

**The firewall** (`network.ts`, nftables table `inet sb_firecracker`, installed atomically before the first tap is created) is what enforces "the broker and nothing else":

| Hook | Rule for interfaces `sbt*` | Why |
|---|---|---|
| input | accept established/related; accept new **TCP to port 3128 whose (input tap, destination address) pair is registered** in the `listeners` map; drop everything else | Linux accepts packets for any local address on any interface (the weak host model). Without the pair check, a guest could reach its neighbour's listener, or SSH, or the control plane API on another host address. The provider adds `"sbt<n>" . <host .1>` before creating the tap and removes it with the tap. |
| forward | drop anything in or out of a tap | Nothing is routed for a guest, even if it adds its own default route and even if `ip_forward` is on for Docker. No internet, no other VMs, no `169.254.169.254`. |
| output | allow replies; drop new connections to a guest | The host never opens a connection into a VM, so a hostile DNS answer cannot steer the broker at another sandbox's guest address. |

Taps also get IPv6 disabled and strict `rp_filter`. nftables evaluates every base chain on a hook, so these drops hold regardless of other rulesets (Docker, ufw). Why this is sufficient: the guest's only layer-2 peer is its tap; every packet from the tap hits `input` (to the host) or `forward` (anywhere else); `forward` drops all of it and `input` accepts only its own (tap, listener address) pair. An explicit map was chosen over `fib daddr . iif type local`, which expresses the same check without state but needs the `nft_fib` module, which not every host kernel loads. Why not "no forwarding plus a listener bound to the p2p address" alone: binding the listener narrows what answers on 3128, but does not stop the guest reaching other host services or other sandboxes' listeners, because of the weak host model. The firewall is needed.

The PLAN.md alternative, no guest network at all with an in-guest TCP-to-vsock forwarder, would remove the guest IP stack from the attack surface. It was not chosen for this slice: it needs a second in-guest bridge and host-side vsock listener per sandbox, and the tap design reuses the broker unchanged. `EgressGateway` is the seam either way.

## Snapshot lifecycle

`capabilities.pauseResume` is `true`.

- **`pause()`**: `PATCH /vm {Paused}`, then `PUT /snapshot/create` (`Full`) into `<jail>/snapshot/vm.snap` (device state) and `vm.mem` (all guest memory), both 0600. The disk is the sandbox's own rootfs file, flushed by Firecracker during the snapshot. The Firecracker process is then killed, the tap removed and the broker listener closed: a paused sandbox costs disk only. If the snapshot fails, the VM is resumed instead.
- **`resume()`**: recreates the tap (same slot, same name) and a broker listener, starts a fresh jailed Firecracker in the same jail directory, `PUT /snapshot/load` (`File` memory backend, `network_overrides` for the tap, `clock_realtime` on x86_64 so the guest clock jumps forward by the paused time) and `PATCH /vm {Resumed}`, then waits for the guest agent. Processes, files, guest memory and running dev servers are intact. Open connections are not: Firecracker resets the vsock transport on snapshot, and TCP connections through the broker are closed. The guest agent's listener survives, so the host just reconnects. Once the VM is running, the snapshot files are deleted. The memory file is never overwritten in place: after a restore it backs guest memory.
- **`attach(id)`** after a control plane restart reads the sidecar (`<stateDir>/sandboxes/<id>/sandbox.json`, 0600: id, profile, address slot, state, pid; never a secret) and checks that the pid is still a Firecracker with that id. A running VM gets a fresh broker listener on its address (the restarted control plane has a new broker); a paused one comes back paused. Ids are `fc-<12 hex>`; anything else returns `undefined`.
- **`destroy()`**: SIGKILLs Firecracker's process group, removes the tap, the broker listener, the cgroup, the jail directory (rootfs, snapshots, sockets), the sidecar and the address slot.

Snapshots must be restored on the same host with the same Firecracker version and CPU model. Moving them between hosts is the AWS slice's problem.

**Idle → pause, and pause → delete, are the scheduler's job**, not the provider's. The control plane's idle scheduler ([control-plane.md](control-plane.md#idle-scheduler)) calls `pause()` after `idle.timeoutSeconds` without activity (or the profile's `idleTimeoutSeconds`), resumes on the next message, and calls `destroy()` after `idle.deleteAfterSeconds` paused. `destroy()` on a paused sandbox frees its address slot like any other, including through `attach()` after a control plane restart. Snapshot upload to cheap storage is not built: snapshots stay on the host's state volume (see [aws.md](aws.md#snapshots-and-the-snapshot-bucket)).

## How CI tests it

The `firecracker` job in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs on GitHub's `ubuntu-latest`, which exposes `/dev/kvm`. It is separate from `check`, so a slow VM never blocks lint and unit tests. It:

1. makes `/dev/kvm` accessible, and installs Firecracker and jailer 1.18.0 from the release tarball, checking the pinned SHA-256 and then the release's own `SHA256SUMS`;
2. builds the guest agent and `images/build.sh --browser` (kernel by pinned checksum, `base` and `browser` rootfs), runs the browser smoke test (headless Chromium prints a `file://` page's title), and uploads the images and manifest as the `guest-images` artifact;
3. runs `src/firecracker.integration.test.ts` as root with `SB_FIRECRACKER_TESTS=1`: create, `echo hello` over vsock, write and read a file, the guest's environment is exactly the proxy and CA variables and no secret byte is on its filesystem, an allowed host via the proxy works with the credential injected upstream, direct connections (internet, other host ports, metadata, even after the guest adds a default route) fail, the metadata endpoint is denied through the proxy, `dockerd` runs a container inside the VM, `pause` then `resume` keeps a file and a process started before the pause, and `destroy` leaves no process, tap or file.

Unit tests (`pnpm test`, any OS) cover everything that does not need KVM: the API client against a fake HTTP-over-Unix-socket server, structured error mapping, the vsock handshake, address allocation, the firewall rules, the config drive, jailer and boot arguments, sidecar metadata, the token relay, and the provider's whole lifecycle against a fake host with the real guest agent in-process.

To run the integration test on your own KVM host:

```sh
pnpm --filter '@sb-agent-sandboxes/guest-agent...' build && images/build.sh
sudo mkdir -p /sys/fs/cgroup/sb-firecracker
sudo env "PATH=$PATH" SB_FIRECRACKER_TESTS=1 \
  SB_FC_FIRECRACKER=/usr/local/bin/firecracker SB_FC_JAILER=/usr/local/bin/jailer \
  SB_FC_KERNEL=$PWD/images/out/vmlinux SB_FC_ROOTFS=$PWD/images/out/base/rootfs.ext4 \
  SB_FC_UID=64000 SB_FC_GID=64000 \
  pnpm --filter @sb-agent-sandboxes/sandbox-firecracker exec vitest run src/firecracker.integration.test.ts
```
