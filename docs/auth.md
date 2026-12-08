# Authentication

Every request to the control plane API passes through one `Authenticator` before any session is looked up (`packages/control-plane/src/api/auth.ts`). It turns a request into a `Principal` or refuses it with `401`. Every session belongs to the principal that created it. Another principal asking for it gets `404`, the same answer as for a session that does not exist, so it cannot even tell that the id is taken.

PLAN.md's rule is "no company SSO, no passwords". The API accepts a whitelisted AWS principal (SigV4) or a whitelisted client certificate (mTLS). For local development there is also a single operator token.

| `api.auth.type` | Principal | Use it for |
|---|---|---|
| `token` (default) | `operator` | Local development. One token in `<stateDir>/api-token` (mode 0600). |
| `sigv4` | The caller's assumed-role session ARN (the person), or IAM user ARN | The AWS deployment: operators use their own AWS credentials. |
| `mtls` | `cert:sha256:<fingerprint>` | Clients without AWS credentials, such as a desktop app holding a client certificate. |

Whichever scheme is configured, the API still binds to loopback only. On AWS, clients reach it through an SSM port-forward (see [aws.md](aws.md)). The authenticator is the second, independent check.

## SigV4: whitelisted AWS principals

### The problem

SigV4 is a signature made with the caller's secret access key. Only AWS can check it, because only AWS knows that key. A server that receives a SigV4-signed request has no way to verify it on its own.

### The pattern: a presigned `GetCallerIdentity`

`sts:GetCallerIdentity` needs no permissions and returns the ARN of whoever signed it. So the client presigns a `GetCallerIdentity` request (it does not send it) and gives the presigned request to the server. The server sends it to STS. If STS answers, the answer is the caller's verified identity. Vault's and Kubernetes' AWS IAM authentication work the same way.

```
 sb (operator's AWS creds)                 control plane                         STS
 ─────────────────────────                 ─────────────                         ───
 presign GET sts:GetCallerIdentity
   signed headers: host,
     x-sb-audience: sb-agent-sandboxes
     x-sb-binding:  POST /v1/sessions
     x-sb-nonce:    <128 random bits>
 Authorization: SB-STS-V1 <nonce>.<b64url(query)>  ──►  check shape, expiry, region,
                                                        signed headers; replay cache
                                                        GET <configured STS endpoint>?<query>
                                                        with the three x-sb-* headers
                                                        rebuilt from ITS OWN view  ───────────►  verifies the signature
                                                                                       ◄────────  <Arn>…:assumed-role/ops/alice</Arn>
                                                        match the ARN against api.auth.allow
                                                        principal = arn:aws:iam::<acct>:role/ops
```

### What the server checks, and why

The token is only the presigned query string: `Action`, `Version`, the `X-Amz-*` parameters, and the nonce. **The server never takes a URL, host or header value from the client.**

1. **The STS endpoint comes from config** (`api.auth.stsEndpoint`, default `https://sts.<region>.amazonaws.com`, which must be https). A client cannot point the server at a URL of its choosing, so there is no SSRF and no fake STS that always says yes.
2. **Only `Action=GetCallerIdentity&Version=2011-06-15`**, and only the expected parameters. Any other parameter or a duplicate key is refused before STS is called, so the token cannot smuggle in another STS action.
3. **Exactly the signed headers `host;x-sb-audience;x-sb-binding;x-sb-nonce`.** The server fills these in when it replays the request:
   - `x-sb-audience` comes from config (default `sb-agent-sandboxes`). A token made for another service that uses this scheme does not work here, and a token for this API does not work elsewhere.
   - `x-sb-binding` is this request's own method and path (without the query string). A token for `GET /v1/sessions` cannot authorize `POST /v1/sessions/7/archive`.
   - `x-sb-nonce` comes from the token. It makes every token unique, even for two identical requests signed in the same second.

   If the client signed different values, the request the server sends to STS has a different canonical form, and STS answers `SignatureDoesNotMatch`.
4. **Expiry of at most 60 s.** `X-Amz-Expires` ≤ 60, and `X-Amz-Date` must be within `maxClockSkewSeconds` (default 30) of the server's clock: neither too old nor in the future. These checks run before STS is called.
5. **Region**: the credential scope must name the configured region.
6. **Replay protection.** Each signature is accepted once and kept in a cache until it would have expired anyway. A signature is reserved while STS checks it, so a concurrent replay is refused, and it is kept only if STS accepted it. Forged tokens are free to make and must not be able to fill the cache. The cache is bounded (10,000 entries by default), and STS calls in flight are capped (32). Past either limit the authenticator **fails closed** (`replay_cache_full`, `busy`) rather than forgetting a live signature.
7. **The allowlist** (`api.auth.allow`) has no wildcards and never accepts the account root. Each entry is one of:
   - `arn:aws:iam::<acct>:role/<path/>Name`: any session of that role. STS reports sessions as `arn:aws:sts::<acct>:assumed-role/Name/<session>`, without the role's path, so the match is on account and role name. Role names are unique within an account regardless of path.
   - `arn:aws:iam::<acct>:user/<path/>name`: that IAM user.
   - `arn:aws:sts::<acct>:assumed-role/Name/<session>`: one session only.

   Comparisons hash both sides and use `timingSafeEqual` over every entry, so timing does not reveal which entry matched.
8. **Principal id.** It is the caller's own ARN: the IAM user, or the exact assumed-role session `arn:aws:sts::<acct>:assumed-role/Name/<session>`. Two people who assume the same role (for example the same IAM Identity Center permission set) are therefore different principals and cannot see each other's sessions. IAM Identity Center sets the session name to the user's name, so a person keeps their sessions across logins. With a role you assume yourself, use a stable `--role-session-name`, or your sessions change owner with it. `bindTo: "role"` instead binds sessions to the role, shared by everyone who can assume it. A caller admitted by its own user or session entry is always bound to that ARN. Federated users and anything else STS might return are refused.

Rejections are logged with a fixed reason (`expired`, `replayed`, `not_allowed`, `sts_rejected`, ...). The token and STS's response body are never logged.

### What it protects against, and what it does not

- *A stolen token* is good for one request, to one method and path, on this API only, for under a minute. It contains no secret key, only the access key id, the session token if any, and one signature.
- *A malicious client* cannot choose which identity STS reports: the identity is whoever signed.
- *The server* holds no credential of the client and calls only the configured STS endpoint.
- Not covered: a compromised operator machine (out of scope in PLAN.md), and a compromised STS endpoint configuration (operator-controlled config). The token binds the method and path but not the body. That is fine on loopback behind SSM; an exposed listener (the NLB upgrade in [aws.md](aws.md)) should add a body hash to the signed headers.

### Client side

`sb --auth sigv4` signs every request and WebSocket upgrade with the local AWS credential chain (`AWS_PROFILE`, SSO, environment variables, `credential_process`). It takes the region and audience from the config's `api.auth`, or from `--region` / `--audience` when the server's config is not on the operator's machine. The signing code is `sigv4AuthorizationHeader()` in `packages/control-plane/src/auth/sigv4-client.ts`, a few lines over `@smithy/signature-v4`. A desktop app can use it unchanged.

Config:

```json
"api": {
  "auth": {
    "type": "sigv4",
    "region": "us-east-1",
    "allow": ["arn:aws:iam::<account>:role/<operator-role>"],
    "bindTo": "session",
    "stsEndpoint": "https://sts.us-east-1.amazonaws.com"
  }
}
```

The allowlist is an operator value. It lives in the gitignored `sb.config.json` (on AWS, uploaded to the artifact bucket), never in the repository.

## mTLS: whitelisted client certificates

With `api.auth.type: "mtls"` the API serves HTTPS (TLS 1.3 only) and asks every client for a certificate. `MtlsAuthenticator` accepts a request only if:

- it arrived over TLS with a client certificate, which proves the client holds the private key (TLS CertificateVerify);
- the certificate's SHA-256 fingerprint (over its DER encoding) is in `api.auth.allow`;
- the certificate is within its validity period;
- with `clientCaPath`, the chain verifies against that CA. Unverified chains are then refused in the handshake itself.

Without `clientCaPath`, self-signed certificates are fine: the fingerprint pins the exact certificate. The principal is `cert:sha256:<hex>`.

```json
"api": {
  "auth": {
    "type": "mtls",
    "certPath": "tls/server.pem",
    "keyPath": "tls/server.key",
    "allow": ["AB:CD:...:EF"]
  }
}
```

Get a certificate's fingerprint with `openssl x509 -in client.pem -noout -fingerprint -sha256`. Client: `sb --auth mtls --url https://127.0.0.1:7878 --cert client.pem --key client.key --ca server.pem ls`.

## Token (local development)

`BearerTokenAuthenticator`: 32 random bytes generated on first start and written to `<stateDir>/api-token` with mode 0600. The file is refused if group or others can read it. The token is compared in constant time, and `sb` reads it from the state dir. Every caller with the token is the same principal, `operator`. Sessions created before principals existed are migrated to `operator`, so they stay with the token user.

## Adding a scheme

Implement `Authenticator` (return a `Principal` only for a verified caller, compare in constant time, never log credentials), add a variant to `ApiAuthSchema` in `config.ts`, and a case in `apiAuth()` in `serve.ts`. Sessions and the API need no change.
