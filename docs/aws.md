# Running on AWS

`infra/` is an AWS CDK v2 app (TypeScript, one `cdk.json`) that deploys the production shape from PLAN.md: one sandbox host running the control plane, the egress broker and every Firecracker microVM, in a private VPC, reachable only through SSM.

**Public shape, private values.** The CDK code holds the architecture. Everything specific to your account lives in two files that never enter the repository:

- `infra/config/<name>.local.json`, the infra config (gitignored by `infra/config/*.local.json`). It holds your account and region, your availability zones, the IAM principals that operate the system, secret names, sizes and retention.
- the control plane's `sb.config.json` for the host. It holds profiles, egress policies, the SigV4 allowlist and LLM providers. You upload it to the artifact bucket.

Secret *values* live only in Secrets Manager. `cdk synth` with `infra/config/example.json`, which holds nothing but placeholders, is what CI runs. A real deploy (`-c deploy=true`) refuses any placeholder value left in the config.

## What gets deployed

```
                                 your AWS account, one region
 ┌───────────────────────────────────────────────────────────────────────────────────────┐
 │ VPC (private)                                                                         │
 │  ┌──────────────── private subnet (AZ a) ────────────────┐   public subnet (AZ a)     │
 │  │ sandbox host (c7i.metal-24xl, AL2023, no public IP)   │   ┌────────────┐           │
 │  │   sb.service (root): control plane + egress broker ───┼──►│ NAT gateway│──► GitHub,│
 │  │     API on 127.0.0.1:7878 (SigV4 authenticator)       │   └────────────┘   registries,
 │  │   jailed Firecracker VMs (uid 64000), one tap each    │                    LLM gateway
 │  │   /srv/sb: XFS gp3 state volume (reflink copies)      │                            │
 │  └──────┬──────────────────────┬─────────────────────────┘                            │
 │         │ VPC endpoints: SSM, Secrets Manager, Logs, STS (interface), S3 (gateway)    │
 └─────────┼──────────────────────┼──────────────────────────────────────────────────────┘
           │                      │
  SSM Session Manager       Secrets Manager <prefix>/*, S3 artifacts + snapshots,
  (port forward to :7878)   CloudWatch /<name>/control-plane, /<name>/egress-audit
           │
   operator laptop: aws ssm start-session …  →  sb --auth sigv4 --url http://127.0.0.1:7878
```

| Stack | What it holds |
|---|---|
| `<name>-network` | VPC with private subnets in the configured AZs, plus the one small public subnet per AZ that NAT needs (nothing else ever goes in it, and it assigns no public IPs). One NAT gateway. An S3 gateway endpoint, and interface endpoints for SSM, SSM messages, EC2 messages, Secrets Manager, CloudWatch Logs and STS in the host's AZ. Flow logs on all traffic. |
| `<name>-storage` | Artifact bucket (guest images, control plane bundle, host config; versioned), snapshot bucket (for offloaded paused sandboxes; see [below](#snapshots-and-the-snapshot-bucket)), an access-log bucket. Every bucket has SSE-S3, public access blocked, TLS only and lifecycle rules, and is retained on stack deletion. Log groups `/<name>/control-plane` and `/<name>/egress-audit` with the configured retention. |
| `<name>-secrets` | One **empty** Secrets Manager secret per name in `secrets.names`, at `<prefix>/<NAME>`. You put the values. |
| `<name>-host` | The instance, its XFS state volume, the least-privilege instance role, the operator policy, and two SSM documents: `<name>-api-port-forward` (the client path) and `<name>-update-host` (the bootstrap, run by an association on registration and on every change). |

### Network: one NAT, plus endpoints for AWS APIs

The brief offered NAT or VPC endpoints. This deploys both, for different traffic:

- **VPC endpoints carry every AWS API call the host makes**: instance-role credentials (STS), secret reads, log shipping, image pulls (S3, free gateway endpoint) and operator SSM sessions. None of it crosses the NAT or the internet.
- **The NAT carries the egress broker's traffic**: GitHub, package registries, LLM providers. That is arbitrary public internet by design, so endpoints cannot replace it. Bootstrap downloads (Node.js, Firecracker, dnf mirrors) also use it.

Endpoints are placed in the host's AZ only, since each costs about $7/month per AZ. Set `network.interfaceEndpoints: false` to drop the six interface endpoints (about $44/month) and send that traffic through the NAT instead.

### The host

- **Amazon Linux 2023, x86_64.** It has systemd, cgroup v2, nftables and XFS, with the SSM agent and AWS CLI preinstalled. The AMI comes from AWS's public SSM parameter and is resolved once at launch, so a newer AMI never replaces a running host.
- **`c7i.metal-24xl` by default** (96 vCPU, 192 GiB). KVM is native, and it comfortably holds PLAN.md's 10 awake sandboxes at 2 vCPU / 4 GiB each, with headroom for the control plane and Docker inside the VMs. Change `host.instanceType` freely. Since 2026, EC2 also offers **nested virtualization** on non-metal C8i/M8i/R8i and (from June 2026) C7i/M7i/R7i and others. Set `host.nestedVirtualization: true` with, for example, `c8i.4xlarge` for a far cheaper host. AWS recommends bare metal for performance-sensitive nested workloads, and Firecracker in a nested VM is slower to boot and snapshot. That trade is yours. See the cost table.
- **No public IP, no key pair, no inbound security group rule.** Outbound is HTTPS and HTTP only. Operators use SSM Session Manager.
- **IMDSv2 required, hop limit 1.** A token request from anything a hop away (a VM, a container) never gets an answer. The Firecracker firewall already drops all forwarding, so this is a second layer.
- **The state volume** is a separate gp3 EBS volume (size, IOPS and throughput from config), encrypted and **retained** when the stack is deleted. The bootstrap formats it **XFS with reflinks**, only if it is blank (it never reformats a volume holding sandboxes), and mounts it at `/srv/sb`. Each sandbox's root filesystem copy is then a reflink instead of a ~1.2 GB copy (PR 4 review).
- **The bootstrap** (`infra/assets/bootstrap.sh`) is idempotent and lives in the `<name>-update-host` SSM document, not in user data. User data is a fixed stub: changing it would make CloudFormation stop and start the host, killing every VM, and cloud-init would not re-run it anyway. A State Manager association runs the document's latest version when the host first registers with SSM and again whenever a deploy changes it. A deploy that bumps a pinned version therefore rolls it out without restarting the instance (only `sb.service` restarts; VMs keep running). It installs nftables, iproute and the CloudWatch agent from the distro, and Node.js and Firecracker + jailer from upstream, each checked against the SHA-256 in `infra/src/versions.ts` (Firecracker's release `SHA256SUMS` too). It creates the `sbfc` uid/gid (64000) and the `sb-firecracker` cgroup, and pulls the guest images, checking each against `manifest.json`. It pulls the control plane bundle and config, then runs `sb serve` as the `sb` systemd service.
- **Logs.** The control plane's log goes to `/<name>/control-plane`. The egress audit log (`/srv/sb/state/egress/egress-audit.jsonl`) is shipped by the CloudWatch agent to `/<name>/egress-audit`, a group of its own with its own retention. Both files are rotated daily on the host.

### The instance role

Least privilege. Every resource is written as a literal ARN built from config (`infra/src/names.ts`), and no action has a wildcard. The tests enforce both.

| Grant | Resource |
|---|---|
| `AmazonSSMManagedInstanceCore` | AWS's minimal policy for the SSM agent (Session Manager, the update document). |
| `s3:ListBucket`, `s3:GetObject` | The artifact bucket. |
| `s3:ListBucket`, `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload` | The snapshot bucket. |
| `logs:CreateLogStream`, `logs:PutLogEvents`, `logs:DescribeLogStreams` | The two log groups. |
| `secretsmanager:GetSecretValue`, `secretsmanager:DescribeSecret` | `arn:…:secret:<prefix>/*` only. |
| `secretsmanager:ListSecrets` | `*`: this action supports no resource constraint. It returns names, never values. |
| `sts:AssumeRole`, `execute-api:Invoke`, `bedrock:InvokeModel*` | Only the ARNs you list in `llm.*`, and only if you list any. |

There is no `secretsmanager:*` and no `iam:*`. Each resource wildcard is acknowledged to cdk-nag with its reason, next to the code that creates it.

### The intended host-agent split

Today the control plane runs **as root** on the host (PR 4, decision 12). It needs root for exactly three things: running `jailer` (chroot, `mknod`, privilege drop), creating tap devices, and installing nftables rules. Firecracker itself always runs as `sbfc`. Root is more than the rest of the control plane (the API, the agent loop, LLM providers, the broker) should have.

The intended next step splits out PLAN.md's **host agent**: a small privileged daemon that owns `jailer`, taps, nftables and the jail/state directories, and offers a narrow local API (create, pause, resume, destroy and connect to a sandbox, add or remove a listener entry) over a root-owned Unix socket. The control plane then runs as an unprivileged user with no capabilities. It keeps the session store, the agent loop, LLM credentials and the egress broker, talks to the host agent through a `SandboxProvider` implementation of that API, and holds sandbox vsock connections handed over by the agent. A compromise of the control plane would then no longer give root on the host. A later step can move the broker into its own unprivileged process, so the only code that holds secrets never parses agent-controlled HTTP in the same address space as the session store. This slice does not do the split; the systemd unit (`User=root`) is the one place to change.

## Deploy

You need Node 22, pnpm, Docker (for the images), the AWS CLI v2 with the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html), and credentials for an admin-capable principal in the target account.

### 1. Configure

```sh
cp infra/config/example.json infra/config/prod.local.json     # gitignored
```

Edit it:

- `account`, `region`, and `network.availabilityZones` (names from `aws ec2 describe-availability-zones`; the host goes in the first one).
- `access.operatorPrincipals`: the IAM roles (or users) of this account that will operate the system. The stack attaches the operator policy to them, and they belong in the control plane's SigV4 allowlist (step 5). For SSO this is the role behind your permission set, for example `arn:aws:iam::<account>:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_<set>_<id>`.
- `secrets.names`: every secret your config references (`GITHUB_TOKEN`, `ANTHROPIC_API_KEY`, ...).
- `llm`: only if you use a `sigv4-gateway` provider or `iam-token-exchange` auth. List the role to assume and/or the execute-api (gateway or token endpoint) or Bedrock ARNs.
- Optional: `host.instanceType`, volume sizes, retention.

### 2. Bootstrap and deploy

```sh
cd infra
pnpm cdk bootstrap aws://<account>/<region>      # once per account and region
pnpm cdk deploy --all -c config=config/prod.local.json -c deploy=true
```

The deploy prints `HostInstanceId` and `ArtifactBucket`. The association's first run of the bootstrap fails because the artifact bucket is still empty; step 6 runs it again.

### 3. Fill the secrets

The stack created them empty. Put each value out of band, from a file so it stays out of your shell history:

```sh
aws secretsmanager put-secret-value --secret-id sb/GITHUB_TOKEN --secret-string file://github-token.txt
aws secretsmanager put-secret-value --secret-id sb/ANTHROPIC_API_KEY --secret-string file://anthropic-key.txt
rm github-token.txt anthropic-key.txt
```

The control plane reads `<prefix>/<NAME>` through `AwsSecretsManagerSecretBackend` with a 60 s in-memory cache, so a rotated value is picked up within a minute without a restart. A secret without a value reads as "not found", and `list()` leaves it out.

### 4. Build and upload the images and the control plane

```sh
pnpm install && pnpm build
pnpm --filter '@sb-agent-sandboxes/guest-agent...' build && images/build.sh --browser images/out
bucket=$(aws cloudformation describe-stacks --stack-name sb-host \
  --query "Stacks[0].Outputs[?OutputKey=='ArtifactBucket'].OutputValue" --output text)
aws s3 cp images/out/manifest.json "s3://$bucket/images/manifest.json"
aws s3 cp images/out/vmlinux "s3://$bucket/images/vmlinux"
aws s3 cp images/out/base/rootfs.ext4 "s3://$bucket/images/base/rootfs.ext4"
aws s3 cp images/out/browser/rootfs.ext4 "s3://$bucket/images/browser/rootfs.ext4"

# The control plane: `sb` and its production dependencies, no native modules.
rm -rf /tmp/sb-bundle && pnpm --filter @sb-agent-sandboxes/cli deploy --legacy --prod /tmp/sb-bundle
tar -czf /tmp/sb.tgz -C /tmp/sb-bundle . && aws s3 cp /tmp/sb.tgz "s3://$bucket/control-plane/sb.tgz"
```

The images can also come from CI: the `firecracker` job uploads them as the `guest-images` artifact.

### 5. Write the host's control plane config

Start from `infra/config/sb.config.host.example.json` (Firecracker, Secrets Manager, SigV4, the XFS paths) and keep the real file out of the repository, for example as `infra/config/sb.config.prod.local.json`:

- `api.auth.allow`: your operator role ARNs (the same ones as `access.operatorPrincipals`). `api.auth.region`: your region. Sessions belong to each person's assumed-role session (`bindTo: "session"`, the default), so people sharing a role or permission set do not see each other's sessions.
- `secrets.prefix`: the infra config's `secrets.prefix`, or its `name`.
- `egressPolicies`: replace `/your-org/` with your organization.
- `providers` / `defaultModel`: yours. A `sigv4-gateway` provider takes `format` (`openai-compatible` or `bedrock`), `baseUrl`, `region` and optionally `assumeRoleArn`; see [control-plane.md](control-plane.md#llm-providers).

```sh
aws s3 cp infra/config/sb.config.prod.local.json "s3://$bucket/config/sb.config.json"
```

### 6. Start (or update) the host

```sh
instance=$(aws cloudformation describe-stacks --stack-name sb-host \
  --query "Stacks[0].Outputs[?OutputKey=='HostInstanceId'].OutputValue" --output text)
aws ssm send-command --document-name sb-update-host --instance-ids "$instance"
```

This runs the bootstrap: it formats and mounts the state volume (first time only), installs pinned software, verifies and installs the images, and (re)starts `sb.service`. Use the same command to roll out a new bundle, new images or a new config (a CDK deploy that changes the script or pinned versions runs it on its own). The bootstrap log is `/var/log/sb-bootstrap.log` on the host, and the control plane's log streams to `/<name>/control-plane`.

### 7. Start a session through the SSM port-forward

```sh
# Terminal 1: forward 127.0.0.1:7878 on your machine to the API on the host's loopback.
aws ssm start-session --target "$instance" --document-name sb-api-port-forward \
  --parameters localPortNumber=7878

# Terminal 2: sign each request with your own AWS credentials.
export AWS_PROFILE=<an operator profile>
sb() { pnpm sb --auth sigv4 --region <region> --url http://127.0.0.1:7878 "$@"; }
sb new base          # prints a session id
sb send 1 "clone your-org/repo and run its tests"
sb ls
```

The port-forward document has a fixed target port, so it cannot reach anything on the host except the API. SSM authorizes the session (the operator policy), and the API independently authorizes every request (`SigV4Authenticator`, [auth.md](auth.md)). Each needs your AWS principal, and sessions belong to you: your assumed-role session, not the whole role.

**Shell access is not granted.** The operator policy allows `StartSession` only with the port-forward document, under the condition `ssm:SessionDocumentAccessCheck`. Without that condition, permission to start a session on the instance implicitly grants AWS's default shell document, which here is a root shell on the host with access to every conversation and the instance role. Give shell access (`ssm:StartSession` on `document/SSM-SessionManagerRunShell` and the instance) only to principals who should be host administrators.

## The access path, and the upgrade

**MVP: SSM port forwarding.** It needs no extra infrastructure, nothing listens on the network, and every connection needs an AWS principal that IAM lets start a session on this instance. That matches PLAN.md's "whitelisted AWS principal". The cost is that each client needs AWS credentials and the Session Manager plugin, and each session is a long-lived local process.

**Upgrade: internal NLB + PrivateLink.** For clients that cannot run the SSM plugin (a phone, a web client, many desktop app users), put the API behind an internal Network Load Balancer and expose it as a VPC endpoint service (PrivateLink) to the networks those clients come from (a client VPN, a corporate network). The API would then listen on the host's VPC address instead of loopback (a config change plus a security group rule from the NLB). It should run `mtls` or `sigv4` auth, never `token`. Both are already implemented, and the authenticator remains the only gate for requests. Not built in this slice.

## Snapshots and the snapshot bucket

PLAN.md's idle step is "snapshotted to cheap storage". In this slice the idle scheduler pauses an idle sandbox to a Firecracker snapshot **on the host's state volume**. After `idle.deleteAfterSeconds` it destroys the sandbox, freeing the snapshot, the root filesystem copy and the address slot. A paused sandbox costs EBS space only: about 1 GB of root filesystem changes plus its memory size, for example 4 GiB.

The snapshot bucket and the host's read/write access to it exist so that offloading those files to S3 (and restoring from it, possibly on another host) needs no infrastructure change. Offload is not implemented. Objects in the bucket expire after `storage.snapshotExpirationDays`.

## Cost

us-east-1 on-demand list prices, December 2026, 730 hours a month. Check current prices before relying on them.

| Item | Rate | Per month |
|---|---|---|
| `c7i.metal-24xl` host (default) | $4.284/h | **$3,127** |
| … or `m7i.metal-24xl` (384 GiB) | $4.838/h | $3,532 |
| … or a nested-virtualization host, e.g. `c8i.4xlarge` (16 vCPU, 32 GiB: 2–3 awake sandboxes) | about $0.75/h | about $550 |
| State volume, 500 GB gp3, 3,000 IOPS, 250 MB/s | $0.08/GB + $0.04 per MB/s over 125 | $45 |
| Root volume, 50 GB gp3 | | $4 |
| NAT gateway | $0.045/h + $0.045/GB | $33 + traffic |
| 6 interface endpoints, 1 AZ | $0.01/h each + $0.01/GB | $44 |
| S3, CloudWatch Logs, Secrets Manager ($0.40 per secret) | | a few dollars |

The host dominates. **Stopping the instance stops its charge** (EBS, NAT and endpoints keep billing). `aws ec2 stop-instances --instance-ids "$instance"`, then `start-instances` later: the state volume, paused sandboxes and conversations survive a stop. Running sandboxes do not. They show up as stopped, and the next message recreates them with the "working copy was recreated" note. A 1-year Savings Plan takes about 28% off the host. Spot is not a good fit, because an interruption kills every running VM.

## Teardown

```sh
cd infra
aws ec2 modify-instance-attribute --instance-id "$instance" --no-disable-api-termination
pnpm cdk destroy --all -c config=config/prod.local.json
```

Kept on purpose (`RemovalPolicy.RETAIN`), so a teardown never destroys data or credentials by accident: the state volume, the buckets, the log groups and the secrets. Delete them yourself when you are sure:

```sh
aws ec2 delete-volume --volume-id <state volume id>
aws s3 rb "s3://<bucket>" --force                       # for each of the three buckets (versioned: empty all versions first)
aws logs delete-log-group --log-group-name /sb/control-plane    # and /sb/egress-audit, and the flow log group
aws secretsmanager delete-secret --secret-id sb/GITHUB_TOKEN --recovery-window-in-days 7
```

## How CI checks this without an AWS account

No job has AWS credentials. The `infra` job runs `cdk synth` with `config/example.json`, checks that `-c deploy=true` refuses those placeholders, and checks that no 12-digit number other than the documentation account appears in a template. `pnpm test` (in `check` and in `infra`) covers:

- a snapshot of each stack's template;
- cdk-nag's AwsSolutions pack with no unacknowledged finding;
- a leak scan of every template (account ids, ARNs with a real account, the custom gitleaks rules, credential shapes, no secret value);
- the host's security properties (IMDSv2 and hop limit, no inbound path, XFS and the systemd service in user data);
- the instance role (no action wildcards, no `iam:`, `*` only for `ListSecrets`, secrets only under the prefix);
- config validation.

gitleaks scans every commit. The AWS SDK paths in the control plane (Secrets Manager, STS, SigV4 signing, Bedrock) are unit-tested with `aws-sdk-client-mock` and local fake endpoints that verify signatures.
