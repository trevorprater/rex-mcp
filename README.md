# Rex MCP

Drive [Rex](https://www.superlogical.com/rex/docs/automate/cli) from an MCP client. Ask which sessions are running, open a tab for a build, read its output, or send input to an interactive program.

The repository includes the **Rex MCP server** and an optional launcher for [OpenAI Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels). A local client can start the server directly over stdio. For ChatGPT, OpenAI’s tunnel client runs on your Mac and connects outbound.

> [!WARNING]
> **This gives a caller full Rex CLI access.** A caller can read terminal contents, run commands as your account, close sessions, and use hosts configured in Rex. Anyone allowed to invoke the write tools should be someone you would trust with your terminal. Use a dedicated account or machine for shared deployments. [Read the security model](SECURITY.md) before connecting a client.

## Start locally

Install [Rex for Mac](https://www.superlogical.com/rex) and [Node.js](https://nodejs.org/) 22 or newer. Open Rex. In a terminal, run

```sh
git clone https://github.com/trevorprater/rex-mcp.git
cd rex-mcp
npm ci
npm run status
```

The last command starts the bridge, lists the four MCP tools, and calls only `rex_status`. You should see your Rex version and session count. It never starts a missing Rex server.

The bridge looks in the standard Rex app locations, then `~/.local/bin` and absolute directories on `PATH`. For another installation, set `REX_BIN` to the **absolute** path of a trusted Rex executable. A GUI app may see a different environment from your shell.

### Connect a local MCP client

Copy [the stdio example](examples/stdio.json) into your client’s MCP configuration. Replace the example command with the absolute path printed by `echo "$PWD/run-mcp"` in the checkout.

```json
{
  "mcpServers": {
    "rex": {
      "command": "/absolute/path/to/rex-mcp/run-mcp"
    }
  }
}
```

Restart or refresh the client and ask it to call `rex_status`. The launcher reserves stdout for MCP messages. Running `./run-mcp` by hand waits for an MCP client on stdin.

## Connect ChatGPT through OpenAI

```text
ChatGPT  →  OpenAI Secure MCP Tunnel  →  tunnel-client on your Mac
                                                 ↓ stdio
                                          Rex MCP  →  Rex CLI
```

1. Download the **tunnel-client** archive for your Mac from [OpenAI’s releases](https://github.com/openai/tunnel-client/releases/latest). Check it against the release checksums. Put the executable on your `PATH` or set `TUNNEL_CLIENT_BIN` to its absolute path. Check `tunnel-client --version`.
2. Run `npm run smoke` from this checkout. This exercises the real tunnel client and Rex on **private local sockets** with a disposable session. No OpenAI key is needed.
3. In [Platform tunnel settings](https://platform.openai.com/settings/organization/tunnels), create a tunnel and associate it with the intended ChatGPT workspace. Creating or editing requires **Tunnels Read + Manage**. Use a separate [restricted runtime key](https://platform.openai.com/settings/organization/api-keys) with **Tunnels Read + Use**. Keep the key on the Mac running the bridge.
4. Start the tunnel in a foreground terminal. The following example uses macOS zsh. Replace the ID first, then paste the runtime key at the hidden prompt. The subshell keeps the key out of the parent shell’s environment.

```zsh
(
  read -rs 'CONTROL_PLANE_API_KEY?Tunnel runtime key (hidden) > '
  echo
  export CONTROL_PLANE_API_KEY
  ./start-tunnel YOUR_TUNNEL_ID
)
```

5. In ChatGPT on the web, open **Plugins → + → Add custom MCP server**. Choose **Tunnel** for the connection and select your tunnel. This bridge has no separate MCP OAuth provider. Only connect it where all permitted callers are trusted. Review the access warning, create and enable the plugin, then try `rex_status` in a new chat.

Use **one** running client per tunnel ID. Ctrl+C stops a foreground client. [Optional login startup](docs/launchd.md) uses the same launcher with a key file outside Git. Share this repo URL with other people so each person can set up their own Rex and tunnel.

OpenAI controls plugin availability and permissions. A successful status call does not establish write access. See [OpenAI’s tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels), [workspace requirements](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt), and [stdio deployment limits](https://github.com/openai/tunnel-client/blob/main/docs/configuration.md#stdio-deployment-limits).

## Tools

| Tool | Access | What it does |
| --- | --- | --- |
| `rex_status` | Read | Returns `running`, `version`, and `sessionCount` without pane contents. |
| `rex_cli` | Write-capable | Runs the installed CLI with your exact argument array. Supports pipes, PTY and configured hosts. |
| `rex_cli_poll` | Write-capable | Reads a job’s output and can send stdin or close it. |
| `rex_cli_stop` | Write-capable | Stops a local CLI invocation. A program already launched in Rex can keep running. |

Start with a session listing. For `rex_cli`, omit the executable and give each argument its own array entry.

```json
{ "args": ["ls", "--json"] }
```

For a live stream, call `rex_cli` with an explicit session ID from the listing.

```json
{ "args": ["events", "-s", "SESSION_ID", "--json"], "waitMs": 0 }
```

Use the returned `jobId` with `rex_cli_poll`, then `rex_cli_stop` when you’re done.

```json
{ "jobId": "JOB_UUID", "waitMs": 1000 }
```

```json
{ "jobId": "JOB_UUID" }
```

- **Input.** Supply `stdin` for a pipe. Set `keepStdinOpen: true` to write more via poll and finish with `closeStdin: true`. With `tty: true`, output is merged and closing input sends Ctrl+D. Input to an existing pane uses Rex’s `send` or `send-key` commands.
- **Location.** Optional `cwd` is an absolute path for the CLI process. It defaults to the local user’s home. Use Rex’s own `-c` option to select the directory for a new pane. Use full session and block IDs for existing targets.
- **Results.** Inspect `running`, `jobId`, `stdout`, `stderr`, `exitCode`, `signal`, `truncated`, and `error`. A nonzero exit is a tool error. Poll returns a snapshot of the latest 24,000 characters per stream. Output can repeat between polls.
- **Lifetime.** `waitMs` defaults to 5,000 and ranges from 0 to 45,000. It controls how long to wait for a result. Jobs can keep running. Up to 32 are tracked per server process. A finished job is removed when its final result is returned or after 15 minutes. Restarting the bridge loses job handles. Use `force: true` on stop only for an unresponsive CLI job.
- **Confirmation.** After a timeout or disconnect, inspect Rex before repeating a write. A successful input call confirms queueing only. Check the target program’s output to verify the result.

## Verification and troubleshooting

| Command | What it checks |
| --- | --- |
| `npm run check` | JavaScript and shell syntax |
| `npm test` | MCP protocol, argv, environment isolation, PTY, jobs and shutdown using a fake CLI |
| `npm run status` | Read-only connection to your local Rex |
| `npm run smoke` | Disposable Rex daemon and OpenAI’s in-memory proxy, with no hosted connection |

If ChatGPT cannot see the tunnel, check its workspace association and your **Read + Use** permission. The launcher binds the client’s health endpoint to loopback. While it runs, check readiness locally with

```sh
state="${XDG_STATE_HOME:-$HOME/.local/state}/rex-mcp"
curl --noproxy '*' -fsS "$(cat "$state/health.url")/readyz"
```

If PTY startup fails, rerun `npm ci` with install scripts enabled. The native dependency ships Mac binaries and may need Xcode Command Line Tools for a source build.

Tested on macOS with Rex 1.0.1, Node.js 24, and the local proxy in OpenAI tunnel-client 0.0.22 and 0.0.23. This independent project includes the JavaScript bridge and launch scripts. Install Rex and OpenAI’s client separately. The package is marked private to prevent accidental npm publication.

[MIT license](LICENSE)
