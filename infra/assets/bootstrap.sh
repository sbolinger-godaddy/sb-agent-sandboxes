#!/usr/bin/env bash
# Sandbox host bootstrap (Amazon Linux 2023, x86_64). Runs from user data on
# first boot and again from the `<name>-update-host` SSM document; every step
# is idempotent. It:
#   1. formats (XFS, once) and mounts the state volume at /srv/sb;
#   2. installs nftables, iproute and the CloudWatch agent from the distro,
#      and Node.js and Firecracker + jailer from upstream, each checked
#      against a pinned SHA-256;
#   3. creates the unprivileged `sbfc` uid/gid Firecracker runs as, and the
#      parent cgroup;
#   4. pulls the guest images, the control plane bundle and its config from
#      the artifact bucket, verifying the images against their manifest;
#   5. ships the control plane log and the egress audit log to CloudWatch;
#   6. runs the control plane as the `sb` systemd service, as root (jailer,
#      taps and nftables need it; Firecracker itself never runs as root).
#
# Arguments come from the stack as environment variables (see host-stack.ts);
# none is secret. Secrets are read at run time from Secrets Manager by the
# control plane, never here.
set -euo pipefail
exec > >(tee -a /var/log/sb-bootstrap.log) 2>&1
echo "sb-bootstrap: $(date -u +%FT%TZ) starting"

: "${SB_ARTIFACT_BUCKET:?}" "${SB_REGION:?}" "${SB_STATE_VOLUME_ID:?}" "${SB_SANDBOX_UID:?}"
: "${SB_NODE_VERSION:?}" "${SB_NODE_SHA256:?}" "${SB_FC_VERSION:?}" "${SB_FC_SHA256:?}"
: "${SB_LOG_GROUP:?}" "${SB_AUDIT_LOG_GROUP:?}"
: "${SB_STATE_MOUNT:?}" "${SB_APP_DIR:?}" "${SB_IMAGES_DIR:?}" "${SB_CONFIG_PATH:?}" "${SB_LOG_PATH:?}" "${SB_AUDIT_LOG_PATH:?}"
: "${SB_KEY_CONTROL_PLANE:?}" "${SB_KEY_IMAGES_PREFIX:?}" "${SB_KEY_MANIFEST:?}" "${SB_KEY_HOST_CONFIG:?}"
export AWS_REGION="$SB_REGION" AWS_DEFAULT_REGION="$SB_REGION"
s3="s3://${SB_ARTIFACT_BUCKET}"

# --- 1. State volume: the dedicated EBS volume the stack attached.
# NVMe EBS devices carry the volume id (without the dash) as their serial;
# the attachment can land a little after boot.
dev="/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${SB_STATE_VOLUME_ID/-/}"
for _ in $(seq 1 60); do [ -e "$dev" ] && break; sleep 5; done
[ -e "$dev" ] || { echo "sb-bootstrap: state volume ${SB_STATE_VOLUME_ID} is not attached" >&2; exit 1; }
dev="$(readlink -f "$dev")"
# Format only a blank device: never reformat a volume that holds sandboxes.
if ! blkid -o value -s TYPE "$dev" > /dev/null 2>&1; then
  echo "sb-bootstrap: formatting $dev as XFS (reflink on)"
  mkfs.xfs -m reflink=1 -L sb-state "$dev"
fi
fstype="$(blkid -o value -s TYPE "$dev")"
[ "$fstype" = "xfs" ] || { echo "sb-bootstrap: $dev is $fstype, expected xfs; not touching it" >&2; exit 1; }
mkdir -p "$SB_STATE_MOUNT"
uuid="$(blkid -o value -s UUID "$dev")"
grep -q "UUID=$uuid" /etc/fstab || echo "UUID=$uuid $SB_STATE_MOUNT xfs defaults,nofail,noatime 0 2" >> /etc/fstab
mountpoint -q "$SB_STATE_MOUNT" || mount "$SB_STATE_MOUNT"
chmod 0700 "$SB_STATE_MOUNT"

# --- 2. Packages.
dnf install -y --setopt=install_weak_deps=False nftables iproute tar xz amazon-cloudwatch-agent
modprobe kvm_intel 2> /dev/null || modprobe kvm_amd 2> /dev/null || true
[ -e /dev/kvm ] || { echo "sb-bootstrap: /dev/kvm is missing: use a .metal or nested-virtualization instance type" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
fetch() { curl -sSfL --retry 3 -o "$1" "$2"; }

if [ "$(/usr/local/bin/node --version 2> /dev/null || true)" != "v${SB_NODE_VERSION}" ]; then
  tarball="node-v${SB_NODE_VERSION}-linux-x64.tar.xz"
  fetch "$work/$tarball" "https://nodejs.org/dist/v${SB_NODE_VERSION}/${tarball}"
  echo "${SB_NODE_SHA256}  $work/$tarball" | sha256sum --check
  tar -xJf "$work/$tarball" -C /usr/local --strip-components=1 --no-same-owner
fi

if ! /usr/local/bin/firecracker --version 2> /dev/null | grep -q "v${SB_FC_VERSION}"; then
  tgz="firecracker-v${SB_FC_VERSION}-x86_64.tgz"
  fetch "$work/$tgz" "https://github.com/firecracker-microvm/firecracker/releases/download/v${SB_FC_VERSION}/${tgz}"
  echo "${SB_FC_SHA256}  $work/$tgz" | sha256sum --check
  tar -xzf "$work/$tgz" -C "$work"
  rel="$work/release-v${SB_FC_VERSION}-x86_64"
  (cd "$rel" && sha256sum --check --ignore-missing SHA256SUMS)
  install -m 0755 "$rel/firecracker-v${SB_FC_VERSION}-x86_64" /usr/local/bin/firecracker
  install -m 0755 "$rel/jailer-v${SB_FC_VERSION}-x86_64" /usr/local/bin/jailer
fi

# --- 3. The unprivileged identity Firecracker runs as, and the VM cgroup parent.
getent group sbfc > /dev/null || groupadd --system --gid "$SB_SANDBOX_UID" sbfc
id sbfc > /dev/null 2>&1 || useradd --system --uid "$SB_SANDBOX_UID" --gid "$SB_SANDBOX_UID" \
  --no-create-home --shell /usr/sbin/nologin sbfc
cat > /etc/systemd/system/sb-cgroup.service << 'UNIT'
[Unit]
Description=cgroup v2 parent for sandbox VMs
Before=sb.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/mkdir -p /sys/fs/cgroup/sb-firecracker
ExecStart=/usr/bin/sh -c 'echo "+cpu +memory" > /sys/fs/cgroup/cgroup.subtree_control'
[Install]
WantedBy=multi-user.target
UNIT

# --- 4. Artifacts: guest images (checked against their manifest), app, config.
mkdir -p "$SB_IMAGES_DIR"
aws s3 cp --only-show-errors "$s3/$SB_KEY_MANIFEST" "$work/manifest.json"
aws s3 sync --only-show-errors --exact-timestamps "$s3/$SB_KEY_IMAGES_PREFIX" "$SB_IMAGES_DIR/"
/usr/local/bin/node - "$work/manifest.json" "$SB_IMAGES_DIR" << 'JS'
const { createHash } = require("node:crypto");
const { createReadStream, readFileSync } = require("node:fs");
const [manifestPath, dir] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const files = [manifest.kernel, ...Object.values(manifest.layers)];
(async () => {
  for (const { file, sha256 } of files) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(`${dir}/${file}`)) hash.update(chunk);
    if (hash.digest("hex") !== sha256) throw new Error(`checksum mismatch for ${file}`);
    console.log(`sb-bootstrap: verified ${file}`);
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
JS
chmod -R go-rwx "$SB_IMAGES_DIR"

aws s3 cp --only-show-errors "$s3/$SB_KEY_CONTROL_PLANE" "$work/sb.tgz"
rm -rf "$SB_APP_DIR.new" && mkdir -p "$SB_APP_DIR.new"
tar -xzf "$work/sb.tgz" -C "$SB_APP_DIR.new" --no-same-owner
rm -rf "$SB_APP_DIR.old"; [ -d "$SB_APP_DIR" ] && mv "$SB_APP_DIR" "$SB_APP_DIR.old"
mv "$SB_APP_DIR.new" "$SB_APP_DIR"

install -d -m 0700 "$(dirname "$SB_CONFIG_PATH")"
aws s3 cp --only-show-errors "$s3/$SB_KEY_HOST_CONFIG" "$SB_CONFIG_PATH"
chmod 0600 "$SB_CONFIG_PATH"

# --- 5. Logs: the control plane's stderr and the egress audit log, each to its own group.
install -d -m 0700 "$(dirname "$SB_LOG_PATH")"
cat > /opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json << JSON
{
  "agent": { "run_as_user": "root" },
  "logs": {
    "logs_collected": {
      "files": {
        "collect_list": [
          { "file_path": "${SB_LOG_PATH}", "log_group_name": "${SB_LOG_GROUP}", "log_stream_name": "{instance_id}", "retention_in_days": -1 },
          { "file_path": "${SB_AUDIT_LOG_PATH}", "log_group_name": "${SB_AUDIT_LOG_GROUP}", "log_stream_name": "{instance_id}", "retention_in_days": -1 }
        ]
      }
    }
  }
}
JSON
/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s \
  -c file:/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json
cat > /etc/logrotate.d/sb << ROTATE
${SB_LOG_PATH} ${SB_AUDIT_LOG_PATH} {
  daily
  rotate 7
  compress
  missingok
  notifempty
  copytruncate
}
ROTATE

# --- 6. The control plane.
cat > /etc/systemd/system/sb.service << UNIT
[Unit]
Description=sb-agent-sandboxes control plane
After=network-online.target sb-cgroup.service
Wants=network-online.target
Requires=sb-cgroup.service
RequiresMountsFor=${SB_STATE_MOUNT}

[Service]
# Root: jailer (chroot, mknod, privilege drop), tap devices and nftables.
# Firecracker itself runs as sbfc. See docs/aws.md for the intended split.
User=root
Environment=AWS_REGION=${SB_REGION}
Environment=NODE_ENV=production
ExecStart=/usr/local/bin/node ${SB_APP_DIR}/bin/sb.mjs --config ${SB_CONFIG_PATH} serve
StandardOutput=append:${SB_LOG_PATH}
StandardError=append:${SB_LOG_PATH}
Restart=on-failure
RestartSec=5
# Sandboxes outlive the control plane process; never kill VMs on restart.
KillMode=process
UMask=0077
NoNewPrivileges=yes
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now sb-cgroup.service
systemctl enable sb.service
systemctl restart sb.service
echo "sb-bootstrap: $(date -u +%FT%TZ) done"
