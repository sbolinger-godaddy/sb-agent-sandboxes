# Egress

The egress broker (`packages/egress-broker`) is each sandbox's only way out. It enforces the profile's `EgressPolicy`, injects credentials so the sandbox never sees them, and writes an audit record for every decision. It is the only component that reads secrets on a sandbox's behalf (PLAN.md, "Egress broker" and "Secret broker").

```
            sandbox                         relay                       egress broker (host)                 upstream
 ┌──────────────────────────┐        ┌────────────────┐        ┌──────────────────────────────────┐
 │ HTTPS_PROXY=sb-egress:3128│──TCP──►│ byte-for-byte  │──TCP──►│ listener for THIS sandbox        │
 │ trusts the broker CA      │        │ + relay token  │        │  decideConnect / decide          │──TLS──► github.com
 │ no other route            │        └────────────────┘        │  DNS + address guard             │        (verified)
 └──────────────────────────┘                                   │  TLS termination (inspect only)  │
       <id>-net: internal,                                      │  credential injection            │◄── SecretBackend
       no host address                                          │  audit log                       │
                                                                └──────────────────────────────────┘
```

## Threat model

Assume everything inside the sandbox is hostile: the agent may have been taken over by a README, a web page or a malicious PR, and it may have root in its container. With that assumption the broker must still guarantee:

- **Default deny.** Nothing leaves the sandbox unless a rule allows it. There is no route around the broker (see [Attribution and isolation](#attribution-and-isolation-docker)).
- **No secret reaches the sandbox.** Credentials are added after a request has left the sandbox. They are not in its environment, filesystem, process list or any response it receives. Responses to injected requests are scrubbed in case a server echoes the credential back.
- **No internal targets.** The metadata endpoint (`169.254.169.254`, `fd00:ec2::/32`), loopback and link-local addresses are never reachable. Private ranges (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`) are reachable only when a rule names that exact IP literal. This holds whatever name the sandbox uses and whatever DNS answers.
- **Not spoofable.** The broker decides which sandbox a connection belongs to from where it arrives, never from what the sandbox says.
- **Everything is logged.** Every decision, allow or deny, produces one audit record.

Out of scope: attacks on the broker host itself, timing side channels, and exfiltration *to an allowed destination* (if a policy allows `github.com`, the sandbox can push data to any repository the rules let it reach. That is what `pathPrefixes` is for).

## How a request is decided

The policy is a list of rules; the first matching rule decides (`decide()` and `decideConnect()` in `packages/core/src/egress-policy.ts`). For each connection:

1. **Plain HTTP** (`GET http://host/path` sent to the proxy): `decide()` with scheme `http`, method and path. Credentials are never injected over plain HTTP. `decide()` refuses, and the broker checks again.
2. **HTTPS** (`CONNECT host:443`): `decideConnect()` looks at the first rule matching host and port:
   - The rule needs no inspection: an **opaque tunnel**. The broker reads the TLS ClientHello, checks that its server name (SNI) is the CONNECT host (no SNI for an IP literal), then relays bytes without terminating TLS. The sandbox sees the real server certificate.
   - The rule has `methods`, `pathPrefixes` or `inject`: an **inspected tunnel**. The broker terminates TLS with a certificate for that host, minted from its own CA. It then reads each request, checks that `Host` names the tunnel's host, and runs `decide()` with the method and path. A later rule may still match. For example, the example `git` policy injects for `/your-org/` and falls through to nothing (deny) for other paths. The request then goes upstream over a fresh TLS connection with normal certificate verification against the system roots.
   - No rule matches: `403`.
3. **Address guard** (`address-guard.ts`): the broker resolves the hostname itself and refuses it if *any* address is always-blocked, or private and not named by a rule. It then connects to the address it checked, so a second DNS answer (rebinding) is never used. IP literals go through the same check.
4. Other refusals: the broker's own address, ports a rule does not list (the default is 443 only), `Proxy-Authorization` (never forwarded), WebSocket/h2c upgrades in inspected tunnels, oversized request heads (16 KiB) and bodies (256 MiB), slow requests, and more than 64 open tunnels or 256 connections per sandbox (`limits.ts`).

A refusal is a status line with a short reason, `sb-egress: <reason>`. Nothing from the sandbox's own request is echoed back.

## How injection works

```json
{
  "host": "github.com",
  "pathPrefixes": ["/your-org/"],
  "inject": {
    "secret": "GITHUB_TOKEN",
    "format": { "type": "basic", "username": "x-access-token" }
  }
}
```

For a request matching this rule, the broker:

1. fetches `GITHUB_TOKEN` from the `SecretBackend` (per request by default; `egress.secretCacheMs` allows a memory cache of up to 60 s);
2. renders the header with `renderCredential()`: here `Authorization: Basic base64("x-access-token:<token>")`. `bearer` and `template` formats exist too, and `header` picks another header name;
3. **removes** any header of that name the sandbox sent and sets the rendered one;
4. zeroes the secret buffer; the copies kept for response scrubbing are zeroed when the response ends;
5. forwards the request with `Accept-Encoding: identity`, and on the way back replaces any occurrence of the secret, its base64 form or the rendered header value with `*`, in both headers and body. The audit record says `redacted: true` when that happens.

So `git clone https://github.com/your-org/repo` inside the sandbox works without any credential configured there. A request for `github.com/other-org/...` matches no rule, is denied, and is logged.

A secret that is missing, or that contains CR, LF or NUL, fails the request with `502 credential unavailable` (audited as `decision: "error"`). Neither the value nor the secret's name is sent to the sandbox.

## Adding a host

Edit `egressPolicies` in `sb.config.json` and restart `sb serve`. Rules are checked in order, first match wins:

| You want | Rule |
|---|---|
| A package registry, no credentials | `{ "host": "registry.npmjs.org" }` |
| All subdomains (not the apex) | `{ "host": "*.example.com" }` |
| A non-standard port | `{ "host": "example.com", "ports": [8443] }` |
| Read-only access | `{ "host": "api.example.com", "methods": ["GET", "HEAD"] }` |
| An API with a bearer token | `{ "host": "api.example.com", "inject": { "secret": "EXAMPLE_TOKEN" } }` |
| A header other than `Authorization` | `"inject": { "secret": "K", "header": "x-api-key", "format": { "type": "template", "template": "{secret}" } }` |
| A host on your private network | name the IP literal: `{ "host": "10.0.0.5" }` |
| Plain HTTP (rarely a good idea) | `{ "host": "example.com", "ports": [80], "schemes": ["http"] }` |

Rules with `methods`, `pathPrefixes` or `inject` make the broker terminate TLS. Tools in the sandbox must then trust the broker CA. The Docker provider sets that up (below); a client with pinned certificates will refuse such hosts.

Secrets come from the configured backend (`secrets` in the config): `{"type": "file", "path": "./secrets.local.json"}` (mode 0600, gitignored) or `{"type": "env", "prefix": "SB_SECRET_"}`. A config whose policies inject a credential without a `secrets` block is rejected at startup.

## Reading the audit log

One JSON object per line, on stderr (`egress.audit.stderr`) and appended to `<stateDir>/egress/egress-audit.jsonl` (`egress.audit.file`; mode 0600):

```json
{"time":"2026-12-07T16:22:46.890Z","sandboxId":"sb-55542b091f12","host":"github.com","port":443,"scheme":"https","mode":"inspect","method":"GET","path":"/your-org/repo.git/info/refs","decision":"allow","ruleIndex":0,"injected":true}
{"time":"2026-12-07T16:22:47.147Z","sandboxId":"sb-55542b091f12","host":"evil.example.com","port":443,"scheme":"https","mode":"tunnel","decision":"deny","reason":"no rule matches","injected":false}
```

| Field | Meaning |
|---|---|
| `sandboxId` | The sandbox, attributed by listener and relay token. |
| `host`, `port`, `scheme` | Destination as the sandbox named it. |
| `mode` | `http` (plain proxy request), `tunnel` (opaque CONNECT), `inspect` (a request inside a TLS-terminated tunnel). |
| `method`, `path` | Only when the broker saw the request (`http`, `inspect`). The query string is dropped. |
| `decision` | `allow`, `deny`, or `error` (allowed, but the upstream or credential failed). |
| `ruleIndex` / `reason` | Which rule allowed it, or why not. |
| `injected` | Whether a credential was added. |
| `redacted` | Present and `true` when the upstream echoed the credential and the broker scrubbed it. |

Never in the log: header values, credentials, query strings, bodies. Opaque tunnels produce one record when they open. Inspected tunnels produce one per request. Useful one-liners:

```sh
jq -c 'select(.decision != "allow")' .sb-state/egress/egress-audit.jsonl   # everything refused
jq -c 'select(.injected)' .sb-state/egress/egress-audit.jsonl               # every credentialed request
```

## Attribution and isolation (Docker)

The broker serves many sandboxes at once and must not take a sandbox's word for who it is. Each sandbox gets **its own listener** (`EgressGateway.attach()` in core), and the Docker provider makes sure a sandbox can reach no listener but its own:

- **`<id>-net`**: a per-sandbox bridge network created `--internal` with `com.docker.network.bridge.gateway_mode_ipv4=isolated`. It has no default route and no address for the Docker host, so the sandbox cannot reach the internet, the host, other containers or the metadata endpoint. Its only peer is the relay, `sb-egress`. Requires Docker Engine 28 or later. Older engines reject the option rather than create a network the host is reachable from.
- **The relay** (`packages/sandbox-docker/assets/egress-relay.mjs`): a small trusted container on `<id>-net` and on the shared uplink network (`sb-egress-uplink`, which has `enable_icc=false`). It runs with a read-only root, no capabilities and as `nobody`, so it cannot route packets. It listens only on its `<id>-net` address and forwards each connection byte-for-byte to the sandbox's broker listener. It first sends `SB-EGRESS/1 <token>`, a per-attachment token that lives only in the relay's environment. It parses nothing the sandbox sends.
- **The broker listener**: on Linux it binds the uplink bridge's gateway address, so only containers on that bridge can route to it. On Docker Desktop it binds host loopback, which Desktop exposes to containers as `host.docker.internal`. On Desktop any container could reach that port, so the token is required in both cases; a connection without the right token is closed without a response.

Why a relay rather than putting the broker on each sandbox network? An `--internal` network with an isolated gateway has no host-side address, so a host process cannot listen on it. Docker Desktop also runs containers in a VM, so host processes are not on the bridge at all. A relay container is the one shape that works the same on Linux and Desktop without iptables rules. The alternative, a non-internal network with firewall rules leaving only the broker reachable, needs root-level iptables on Linux and is impossible on Desktop.

The provider sets these, and only these, environment variables in the sandbox. All are public:

| Variable | Value |
|---|---|
| `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy`, `https_proxy` | `http://sb-egress:3128` |
| `NO_PROXY`, `no_proxy` | empty: nothing bypasses the proxy (there is no other route anyway) |
| `NODE_USE_ENV_PROXY` | `1` (Node's built-in `fetch` ignores proxy variables otherwise) |
| `NODE_EXTRA_CA_CERTS` | `/etc/sb-egress/ca.pem` (adds to Node's roots) |
| `SSL_CERT_FILE`, `GIT_SSL_CAINFO`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE` | `/etc/sb-egress/ca-bundle.pem`: the image's roots plus the broker CA, because these settings replace the trust store and opaque tunnels still present real certificates |

`/etc/sb-egress` is a read-only mount. Where the image has `update-ca-certificates`, the CA is also installed into the system trust. Profiles still have no `env` field, and nothing from the operator's environment is passed in.

A restarted control plane starts a new broker. Reattaching a sandbox replaces its relay, with a fresh listener and token.

**The broker CA.** It is generated on first run in `<stateDir>/egress/` (`ca-key.pem` mode 0600 in a 0700 directory, and `ca-cert.pem`) and lasts 10 years. Leaf certificates last 7 days and are minted only for hosts the broker inspects, cached in memory. A sandbox trusting this CA trusts the broker to impersonate any host. That is acceptable only because the broker is the sandbox's sole way out; never install the CA anywhere else. Print it with `sb-egress ca --state-dir .sb-state/egress`. Delete both files to rotate it; new sandboxes get the new one.

## Running the broker standalone

`sb serve` runs the broker in-process. `sb-egress` runs it on its own, for a broker on a different host or for testing a policy by hand:

```sh
pnpm --filter @sb-agent-sandboxes/egress-broker build
cat > egress.local.json <<'JSON'
{
  "stateDir": "./.egress-state",
  "policies": [{ "name": "npm", "rules": [{ "host": "registry.npmjs.org" }] }],
  "sandboxes": [{ "id": "manual", "policy": "npm", "host": "127.0.0.1", "port": 3128 }]
}
JSON
node packages/egress-broker/bin/sb-egress.mjs --config egress.local.json
curl -x http://127.0.0.1:3128 https://registry.npmjs.org/left-pad   # allowed, opaque tunnel
curl -x http://127.0.0.1:3128 https://example.com/                  # 403, and an audit line
```

In standalone mode `requireToken` defaults to `false`, because there is no relay to hold the token. Attribution then rests on each sandbox reaching only its own listener.

## Firecracker upgrade path

The Docker substrate is for local development and is not a security boundary (containers share a kernel). The production substrate keeps the same broker and policy and changes only how traffic reaches it:

- **Per-VM tap device.** Each microVM gets its own tap interface on the host, inside the jailer's network namespace. The only host address on it is the broker's listener for that VM. A route of the VM's `/30` to nothing else, plus `rp_filter` and an nftables rule that drops everything from the tap except TCP to that listener, gives the same "one sandbox, one listener" attribution as the Docker relay. Since the tap identifies the VM, no token is needed, though keeping it costs nothing.
- **Or vsock only, no guest network.** The guest has no network interface at all. A tiny in-guest forwarder listens on `127.0.0.1:3128` and tunnels each connection over vsock (`AF_VSOCK`, the VM's CID) to the host agent, which hands it to that VM's broker listener. The CID comes from Firecracker, not from the guest, so attribution is unforgeable. This removes the guest IP stack from the attack surface and matches PLAN.md's "vsock only".
- **Metadata.** Either way the guest has no route to `169.254.169.254`. The host keeps IMDSv2 with hop limit 1, and the broker refuses link-local destinations anyway.

`EgressGateway` is the seam: the Firecracker provider calls `attach(vmId, policy, ...)` when it starts a VM, wires the tap or vsock to the returned listener, and calls `detach()` on destroy. The broker does not change.
