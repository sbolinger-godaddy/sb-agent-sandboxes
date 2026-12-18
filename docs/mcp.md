# Driving sandboxes from an MCP client (Claude Code, T3 Code, ...)

`packages/mcp-server` is `sb-mcp`, a Model Context Protocol server over stdio. Any MCP client can then create sandbox sessions, hand them work, read the transcript back, answer their questions and archive them. The client's own agent never runs the sandbox's commands and never sees its secrets; it reads the transcript the control plane streams, sanitized like `sb send` output.

| Tool | Does |
|---|---|
| `sandbox_new` | Create a session (`SB_PROFILE`, default `dev`); returns its id. |
| `sandbox_send` | Send a task to a session's agent and wait until it is done, asks a question, or `waitSeconds` pass. Returns the transcript. |
| `sandbox_answer` | Answer the question the agent asked, then wait as `sandbox_send` does. |
| `sandbox_wait` | Keep waiting for an agent that was still running when the previous call returned. |
| `sandbox_ls` | List sessions and their state. |
| `sandbox_archive` | Stop a session and destroy its VM. |

A wait longer than `waitSeconds` (default 1200) returns the transcript so far, ending in `[still running]`; `sandbox_wait` continues. The server does not replay events, so what the agent did between the two calls is not in either transcript; its final answer is, as long as a wait is open when it finishes. Transcripts longer than 60,000 characters are returned as head and tail. The server sends MCP progress notifications while a wait is open, so clients that reset their timeout on progress can wait as long as they like.

## Configure

```bash
pnpm -r build
claude mcp add -s user -t stdio sb-sandboxes \
  -e AWS_PROFILE=<operator profile> -e SB_URL=http://127.0.0.1:7985 -e SB_REGION=us-west-2 \
  -e SB_SSM_INSTANCE=i-0123456789abcdef0 -e SB_PROFILE=dev \
  -- node /path/to/sb-agent-sandboxes/packages/mcp-server/bin/sb-mcp.mjs
```

That is Claude Code's user-scope MCP configuration (`~/.claude.json`), which T3 Code's Claude threads also read. For Codex (and T3 Code threads on the Codex provider) register it in `~/.codex/config.toml` the same way:

```bash
codex mcp add sb-sandboxes \
  --env AWS_PROFILE=<operator profile> --env SB_URL=http://127.0.0.1:7985 --env SB_REGION=us-west-2 \
  --env SB_SSM_INSTANCE=i-0123456789abcdef0 --env SB_PROFILE=dev \
  -- node /path/to/sb-agent-sandboxes/packages/mcp-server/bin/sb-mcp.mjs
```

Both clients load MCP servers when a session starts, so only threads started after the registration see the tools. Other MCP clients take the same command and environment in their own config. The environment is the same as the pi extension's, see [pi.md](pi.md): with `SB_SSM_INSTANCE` set, the server opens the SSM port-forward itself when `SB_URL`'s port is closed and closes it when the client disconnects. The AWS CLI resolves credentials (SSO cache, `credential_process`, ...); log in with `aws sso login --profile <operator profile>` first.

Values such as the instance id and profile name are operator-specific and belong in that local config, not in this repository.
