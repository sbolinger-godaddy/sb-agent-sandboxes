# Driving sandboxes from pi

`packages/cli/pi/sb-sandbox.ts` is a [pi](https://github.com/earendil-works/pi-mono) extension. Loaded into a local pi, it gives that pi six tools, so you type tasks in your usual terminal agent and it relays them to sandbox sessions:

| Tool | Does |
|---|---|
| `sandbox_new` | Create a session (`SB_PROFILE`, default `dev`); returns its id. |
| `sandbox_send` | Send a task to a session's agent, stream its transcript, return it when the agent is done or asks a question. |
| `sandbox_answer` | Answer that question, then stream as `sandbox_send`. |
| `sandbox_wait` | Keep waiting for an agent that was still running when the previous call returned (after `waitSeconds`, default 1200). |
| `sandbox_ls` | List sessions and their state. |
| `sandbox_archive` | Stop a session and destroy its VM. |

Each sandbox session is an isolated VM with its own agent. The local pi never runs the sandbox's commands and never sees its secrets; it reads the transcript the control plane streams, which is sanitized the same way `sb send` output is.

## Run

```bash
pnpm -r build                                   # the extension imports @sb-agent-sandboxes/client
AWS_PROFILE=<operator profile> SB_URL=http://127.0.0.1:7985 SB_REGION=us-west-2 \
  SB_SSM_INSTANCE=i-0123456789abcdef0 \
  pi -e packages/cli/pi/sb-sandbox.ts
```

With `SB_SSM_INSTANCE` set, the extension opens the SSM port-forward to the host's port 7878 itself when `SB_URL`'s port is closed, and closes it when pi exits. Without it, `SB_URL` must already be reachable (an `sb serve` on this machine, or a port-forward you started).

| Variable | Meaning |
|---|---|
| `SB_URL` | API URL, loopback only. Default `http://127.0.0.1:7878`. |
| `SB_AUTH` | `sigv4` (default) or `token`. |
| `SB_TOKEN` | The operator token, for `SB_AUTH=token`. |
| `SB_REGION` | SigV4 region; falls back to `AWS_REGION`. |
| `SB_AUDIENCE` | SigV4 audience, when the server requires one. |
| `SB_SSM_INSTANCE` | Instance id to port-forward to when the API port is closed. |
| `SB_PROFILE` | Default profile for `sandbox_new`. Default `dev`. |

A transcript longer than 60,000 characters is returned to the model as its head and tail. Cancelling the tool in pi stops the local stream only; the sandbox agent keeps running and `sandbox_wait` picks it up again. The same tools are available to MCP clients through [`sb-mcp`](mcp.md); both share `Relay` and `runUntilSettled` in `@sb-agent-sandboxes/client`.

Put the variables in a small gitignored script (`*.local.sh` matches `.gitignore`'s `*.local.*`) if you use one host all the time.
