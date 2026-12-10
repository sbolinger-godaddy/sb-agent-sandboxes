# sb-agent-sandboxes — Cloud Agent Sandboxes (MVP Plan)

*Status: draft for discussion.*

## Summary

An open-source, self-hosted system that lets one person open a desktop app, start a session, and get a fresh, isolated cloud sandbox where an AI coding agent pulls a repo, writes code, runs tests and browsers, pushes to GitHub, and talks back — all while the sandbox never sees a secret. Idle sandboxes cost ~nothing; conversation history outlives the sandbox.

Think "Amp Orbs for one person, that you run yourself."

## Goals

1. **Open source and generic.** Nothing in the core assumes a specific company, repo, LLM vendor, or cloud account. Specifics live in config and plugins.
2. **Configurable.** Sandbox image, size, egress allowlist, secret backend, LLM provider, and lifecycle hooks are all user-defined without forking.
3. **Secure by default.** The agent is treated as untrusted. It cannot read secrets, reach unapproved hosts, accept inbound connections, or affect other sandboxes or the host.
4. **Extensible.** Computer use and portals (reviewing a dev server running in the sandbox) are not in MVP but must not require redesign.
5. **Enterprise LLM support.** First-class support for an internal LLM gateway authenticated by AWS principal (IAM / SigV4), alongside public providers.
6. **Durable conversations.** Sandboxes are disposable; conversations are not.

## Non-goals

- Multi-tenant SaaS, user accounts, billing, or monetization.
- Kubernetes or Kubernetes-level operational complexity.
- Perfect fidelity with Amp Orbs (no `amp sync`-style live mirroring, no spawn pacing, no per-member snapshots).
- Running the agent on untrusted hardware or protecting against a malicious *operator*. The operator is trusted; the agent is not.
- GPU workloads.
- Windows/macOS sandboxes. Linux only.

## Threat model (brief)

**Assume the agent will be fully compromised** by content it reads (a malicious PR, README, web page). With that assumption, the system must still guarantee:

- No secret plaintext is ever observable from inside the sandbox.
- The sandbox can reach only hosts on its allowlist, via a broker that logs everything.
- The sandbox cannot reach the AWS metadata endpoint, other sandboxes, the host, or the control plane beyond its one task-scoped channel.
- Nothing can connect *into* a sandbox except the host it runs on.
- Only the authenticated operator can send messages to, or read output from, a session.

Out of scope: hypervisor escapes, side channels, a compromised operator machine.

## Architecture (high level)

```
┌─────────────┐   mTLS / WebSocket   ┌──────────────────────┐
│ Desktop app │ ◄──────────────────► │ Control plane        │
└─────────────┘                      │  - session API       │
                                     │  - agent harness     │──► LLM provider(s)
                                     │  - conversation store│    (SigV4 gateway,
                                     │  - scheduler         │     OpenAI, Anthropic…)
                                     └──────────┬───────────┘
                                                │ private network
                                     ┌──────────▼───────────┐
                                     │ Sandbox host (EC2)   │
                                     │  - host agent        │
                                     │  - egress broker     │──► GitHub, registries
                                     │  - secret broker     │──► Secrets Manager
                                     │  ┌────────┐ ┌──────┐ │
                                     │  │ VM     │ │ VM   │ │   (Firecracker,
                                     │  │ tools  │ │ tools│ │    vsock only)
                                     │  └────────┘ └──────┘ │
                                     └──────────────────────┘
```

### Components

**Desktop app** — Tauri or Electron. Shows sessions, chat, streamed tool output, basic diff view, "needs your input" notifications. Talks only to the control plane.

**Control plane** — one long-running service. Owns:
- *Session API*: create/list/resume/archive sessions; authenticated.
- *Agent harness*: runs the LLM conversation loop. Built on Pi Durable (or an equivalent durable harness) so every step is checkpointed and survives crashes. Tool calls are dispatched to the session's sandbox.
- *Conversation store*: SQLite in MVP; interface allows Postgres later.
- *Scheduler*: picks a host, asks it to start/restore/pause/destroy a sandbox.
- *LLM providers*: pluggable. MVP ships an enterprise-gateway provider that authenticates by **AWS principal (SigV4 from the control plane's IAM role, optionally assuming a whitelisted role) or by mTLS client certificate**, plus at least one public provider. Which gateways accept which identity is config, not code.

**Sandbox host** — EC2 instance(s) with nested virtualization or `.metal`. Runs:
- *Host agent*: starts Firecracker VMs from snapshots under `jailer`, multiplexes vsock connections to the control plane, reports capacity.
- *Egress broker*: the VM's only route out. Terminating HTTP(S) forward proxy with a per-sandbox allowlist and credential injection. Default deny. Logs every request.
- *Secret broker*: the only process with permission to read secrets. Serves the egress broker and an allowlisted set of "privileged scripts" that run outside the VM. Backed by a pluggable `SecretBackend` (AWS Secrets Manager first; env/file for dev).

**Sandbox** — Firecracker microVM, own kernel, no inbound ports, no public IP. Boots or restores from a snapshot, opens one vsock connection to the host agent, and runs tools on request: shell, file ops, Docker (via nested containers inside the VM), browsers, test runners. Image is layered: `base` → `+browser` → (later) `+desktop`.

### Why these choices

- **Firecracker over containers/EKS**: VM-grade isolation with ~150ms snapshot restore, true pause/resume, no cluster to run. The orchestration need here is small enough that a few hundred lines beats Kubernetes.
- **Agent loop in the control plane, not the VM**: the VM never holds LLM credentials, conversation history is outside the VM by construction, VMs are smaller, and the substrate can be swapped (Docker for local dev). Tradeoff: tool calls are a round trip, and you can't drop in an arbitrary agent CLI. The vsock protocol will be designed so an "agent-in-sandbox" profile can be added later.
- **Secrets injected at the network edge**: the agent runs `git push`; the broker adds the token. The agent never needs, and never gets, the plaintext. This is stricter than Orbs, which exposes secrets as env vars.

## Lifecycle

1. **Start**: user clicks "new session" in the app, picks a repo profile. Control plane creates a conversation, scheduler claims a host, host restores the repo's *project snapshot* (deps installed, repo cloned) → sandbox is ready in well under 10s. If no project snapshot exists, boot base image, run the repo's `setup` hook, save a project snapshot for next time.
2. **Work**: user messages; harness calls LLM; tool calls run in the VM over vsock; output streams back. Multiple sessions run in parallel, each its own VM.
3. **Idle**: after a configurable timeout with no agent activity and no user input, the VM is snapshotted (memory + disk) to cheap storage and the VM is torn down. Cost: storage only.
4. **Wake**: next message restores the snapshot (processes, files, dev servers intact), runs the `resume` hook, continues.
5. **Clean up**: a configurable policy (e.g. idle > N days, or manual) deletes the sandbox snapshot. The conversation remains. Resuming after deletion starts a *fresh* sandbox from the project snapshot, re-clones the branch, and continues the conversation with a note to the agent that its working copy was recreated.

### Repo-level configuration (committed to the repo, like Orbs)

- `setup` — idempotent script run when building a project snapshot (install deps).
- `resume` — quick idempotent script run on every wake.
- `services` — declared long-running dev servers the sandbox supervisor keeps alive. In MVP these are reachable only by the agent's own browser; portals come later.

### Operator-level configuration (outside the repo)

- Sandbox profiles: image, vCPU/RAM, egress allowlist, which secrets map to which hosts.
- Secret backend, LLM providers, GitHub auth method.
- Idle timeout, retention policy, host pool size.

### Capacity target (MVP)

Up to **10 concurrent sandboxes**, each sized for Docker + headless Chromium (~4 GB RAM, 2 vCPU). That fits on a single `.metal` host (e.g. one `m6i.metal`/`c6i.metal`-class instance, ~64–128 GB RAM) with headroom; the scheduler interface supports multiple hosts but MVP runs one. Idle sandboxes are snapshotted off the host, so the 10 limit applies to *awake* sandboxes only.

## Security design

| Concern | Mechanism |
|---|---|
| Agent reads secrets | Secrets never enter the VM. Egress broker injects credentials; privileged scripts run outside the VM. |
| Agent exfiltrates data | Default-deny egress; allowlist per sandbox; all requests logged; browser traffic goes through the same proxy. |
| Agent reaches AWS creds | No route from guest to `169.254.169.254`; host uses IMDSv2 with hop limit 1; sandbox hosts have minimal IAM roles. |
| Agent attacks host / other VMs | Firecracker + `jailer` (chroot, seccomp, cgroups, dropped privileges); one task per VM; no shared mounts. |
| Someone else messages the sandbox | VM has no inbound ports. The control plane accepts only clients presenting a **whitelisted mTLS client certificate or a whitelisted AWS IAM principal (SigV4-signed request)**; no company SSO, no passwords. Sessions are bound to the identity that created them. |
| Agent abuses LLM access | Model calls happen in the control plane; VM has no LLM credentials or route to the gateway. |
| Agent pushes to wrong repo | GitHub credentials scoped per task (PAT in MVP, GitHub App installation tokens as the upgrade path); broker enforces allowed repos. |
| Compromised control plane | Out of scope for MVP beyond normal hardening (private subnet, mTLS, least-privilege IAM). |

## Extensibility hooks (built now, used later)

- **Portals**: no inbound port will ever be opened. Instead the host agent will proxy a connection *into* the guest's localhost over vsock, and the control plane will serve it to the app over the existing authenticated channel. The vsock protocol reserves a "stream" message type for this.
- **Computer use**: the `+desktop` image layer adds Xvfb + a light WM + screen capture; new tools (`screenshot`, `click`, `type`) are just another tool extension. Screenshots stream over the same channel as everything else.
- **Agent-in-sandbox profile**: the vsock protocol treats "tool execution" and "chat relay" as separate channels so a CLI agent running inside the VM can use the latter.
- **Alternative substrates**: a `Sandbox` interface (`start`, `restore`, `pause`, `exec`, `destroy`) with Firecracker as the production implementation and Docker as the local-dev implementation.
- **Phone / web clients**: the app speaks a documented protocol; nothing is Electron-specific server-side.

## Infrastructure & repo hygiene

**Infrastructure as code lives in this repo.** AWS CDK (TypeScript), so the whole project is one language. A Terraform/OpenTofu module is welcome as a contribution but not an MVP deliverable.

**Public shape, private values.** The repo holds the *shape* of the infrastructure; the operator's own account holds the *values*.

- *In the repo:* CDK stacks (VPC with private subnets, sandbox host launch template, control plane service, least-privilege IAM policies, security groups, Secrets Manager *references*, snapshot bucket, logging), the Packer/image build for the sandbox base image and guest kernel, and an example config with placeholders.
- *Never in the repo:* account IDs, role/cert identifiers, VPC/subnet IDs, hostnames, gateway URLs, whitelisted principals, secret values. These live in a gitignored local config and in Secrets Manager; account and region come from the deployer's AWS profile.

**Guardrails.**
- `.gitignore` covers all local config.
- `gitleaks` runs as a pre-commit hook and in CI; a pasted ARN or token fails the build.
- CI runs `cdk synth` with only placeholder config to prove nothing environment-specific has leaked into code.

**On publishing architecture.** Public IaC reveals the layout. The security model is isolation, default-deny egress, and no inbound paths — not obscurity — so this is acceptable, and is standard for open-source infrastructure.

## Acceptance criteria (MVP)

**Session & auth**
- [ ] From a fresh desktop app launch, the operator can authenticate and create a new session; a sandbox is ready within 10s when a project snapshot exists, within a documented bound otherwise.
- [ ] An unauthenticated or differently-authenticated client cannot list, read, or message any session.
- [ ] Two or more sessions run concurrently in separate VMs.

**Agent capabilities**
- [ ] Agent clones a private GitHub repo without the token ever being present inside the VM (verified by inspecting env, filesystem, and process memory from a shell in the VM).
- [ ] Agent edits code, runs unit tests, builds and runs a Docker container inside the sandbox, runs an end-to-end test that drives a headless browser against a dev server in the sandbox, and the results stream to the app.
- [ ] Agent pushes a branch and opens a PR to an allowed repo; an attempt to push to a non-allowed repo is blocked and logged.
- [x] Agent can ask the operator a question; the session waits; the operator answers from the app; the agent continues.

**Security**
- [ ] From a shell in the sandbox: no secret plaintext discoverable; `curl` to a non-allowlisted host fails; `curl` to the metadata endpoint fails; no inbound connection to the VM is possible from the host network or internet.
- [ ] All egress is logged with sandbox id, destination, and whether credentials were injected.
- [ ] Killing the control plane mid-tool-call and restarting it resumes the conversation without losing or duplicating the user's message.

**Lifecycle & cost**
- [ ] An idle sandbox is snapshotted and torn down after the configured timeout; a sleeping sandbox incurs only storage cost (verified via billing or resource inventory).
- [ ] Sending a message to a sleeping session restores it with files and running dev servers intact.
- [ ] Deleting a sandbox (manually or by policy) preserves the conversation; resuming it creates a new sandbox and the agent continues with a fresh clone.

**Open source / generic**
- [ ] A new user can run the whole stack locally with Docker as the sandbox substrate and a public LLM provider, with no AWS account.
- [ ] Switching LLM provider, secret backend, or GitHub auth method requires config changes only.
- [ ] The enterprise gateway works via a SigV4 provider with no code changes outside that provider.

## Open questions

1. **LLM gateway wire format.** Auth is settled (whitelisted AWS role or client cert). Still need: is the API Bedrock-compatible, OpenAI-compatible, or custom? Which models? Determines whether the gateway provider is a thin auth wrapper around an existing provider or its own request/response adapter.
2. **Who builds the project snapshot?** On first session (slow first start) vs. on a schedule / on push to the base branch (needs a GitHub webhook or poll)? Orbs does the latter; MVP could do the former.
3. **Docker inside the VM.** Nested Docker inside Firecracker works but the image/layer cache is lost when the sandbox is deleted. Acceptable, or should project snapshots pre-warm common images?
4. **Retention defaults.** Idle → sleep after how long? Sleep → delete after how long? Conversation retention forever?
5. **Local dev substrate parity.** How much of the security model should the Docker substrate enforce (egress broker yes; vsock no)? Proposal: same broker, Unix socket instead of vsock, documented as "not a security boundary."
6. **License.** Apache-2.0 or MIT?
