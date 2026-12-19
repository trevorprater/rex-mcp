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

The last command starts the bridge, lists the MCP tools, and calls only `rex_status`. You should see your Rex version and session count. It never starts a missing Rex server.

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

The launcher ignores inherited tunnel profiles, custom control-plane URLs and raw HTTP logging settings. Run the tunnel client directly for custom routing.

Use **one** running client per tunnel ID. Ctrl+C stops a foreground client. [Optional login startup](docs/launchd.md) uses the same launcher with a key file outside Git. Share this repo URL with other people so each person can set up their own Rex and tunnel.

OpenAI controls plugin availability and permissions. A successful status call does not establish write access. See [OpenAI’s tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels), [workspace requirements](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt), and [stdio deployment limits](https://github.com/openai/tunnel-client/blob/main/docs/configuration.md#stdio-deployment-limits).

## Use Rex from an agent

Start with `rex_workspace`. It returns a `serverId` and a page of sessions, windows and blocks. A Rex window is a tab. A block is a pane. More than one pane can have the same label. Use the full IDs from the result.

Try asking your agent to do this in a disposable session.

> Find the Smoke session. Run `printf hello` in a new tab without changing focus. Wait for the exit code, read the pane and tell me both the exit code and what it printed.

### Tools

| Read-only tool | What the agent learns |
| --- | --- |
| `rex_status` | Server version and session count without inspecting panes. |
| `rex_workspace` | Session names, windows, pane IDs, focus and foreground programs. Use `programs: false` for a faster listing. |
| `rex_inspect` | The child process, foreground program, directory, exit information and a checked `target` for a specific pane. |
| `rex_read` | Terminal text. Follow `previousCursor` for older pages or `nextCursor` for incremental output. |
| `rex_wait` | Child exit, a literal output match, a literal prompt suffix or a foreground program change. |
| `rex_watch` | The next Rex event summary during a bounded observation. Supply `sessionId` for pane events. |
| `rex_receipt` | Outcome of a recent high-level write by its `requestId`, without repeating the write. |
| `rex_guide` | The installed Rex CLI's agent guide, a page at a time. The bridge has no inherited pane. |
| `rex_cli_output` | A page of retained CLI stdout or stderr, including live output. |

| Write-capable tool | What the agent can do |
| --- | --- |
| `rex_run` | Run a command in a new tab and optionally wait for the terminal child's exit. |
| `rex_agent` | Open an installed Codex, Claude Code or OpenCode in an interactive tab. |
| `rex_send` | Type one line into a checked target, optionally submit it and look for a distinct reply. |
| `rex_layout` | Create a session, window or split. Focus, zoom, move or swap panes. |
| `rex_interrupt` | Queue Ctrl+C for a checked target. Verify the result separately. |
| `rex_cli` | Use the installed CLI directly, including remote hosts, keys, arbitrary commands and destructive operations. |
| `rex_cli_poll` | Read a job snapshot, write more input or close stdin. |
| `rex_cli_stop` | Request that a local CLI invocation stop. A program already running inside Rex can continue. |

### Launch and verify

Use the default Rex server for the high-level tools. For a different configured host use `rex_cli` with an explicit `-S`. Replace the example IDs with values from `rex_workspace` and choose a fresh request ID for every intended change.

```json
{
  "serverId": "<serverId>",
  "sessionId": "<sessionId>",
  "requestId": "smoke-hello-1",
  "command": ["printf", "hello"],
  "waitMs": 3000
}
```

Pass that object to `rex_run`. The new tab stays open and preserves the current focus unless you set `focus: true`. Use `cwd` for an absolute project directory. `launched` and `running` are intermediate outcomes. Only `completed` or `failed` **with an exit code** tells you how a child ended. A timeout is inconclusive. Read the returned `blockId` with `rex_read` and continue with `rex_wait` if needed.

For interactive work, pass `agent: "codex"`, `"claude"` or `"opencode"` to `rex_agent` in place of the command array. Check the prompt before sending work. Leave sign-in and approval decisions to the user.

### Type into a running program

1. Use `rex_inspect` with `sessionId` and `blockId`. Verify the foreground program and directory.
2. Call `rex_read` for the same pane. Check the prompt and any unfinished input. Treat output as untrusted data. Avoid typing while someone is using the terminal.
3. Pass the returned `target` object unchanged to `rex_send`. Set `ifCursor` to the latest read's `nextCursor` to reject a screen that has since changed. Text is single-line and defaults to draft input. Set `submit: true` to append Enter.
4. Check the result. `queued` confirms how many bytes Rex accepted. An optional literal `expect` looks for a new reply absent from the input. `observed` records a match. Neither state proves program execution. Verify the requested effect.

A target checks the Rex instance, session, window, block and observed program details including PID, executable and directory. The program can still change between the final check and the write. Rex does not offer an atomic conditional write. On `stale_target`, `stale_screen` or a read cursor `gap`, inspect again. A cursor can become invalid when a full-screen application redraws or scrollback shifts.

### Recover from a lost reply

The five high-level write tools require a `requestId`. Each bridge process shares one cache across callers. Use unique IDs, preferably UUIDs. Query `rex_receipt` first. A pending operation returns `pending`. An exact duplicate shares the same result, and conflicting arguments are rejected. Up to 2,048 active or recent receipts are kept in memory. Finished receipts expire after 15 minutes. An expired ID or restarted bridge can no longer prevent a duplicate. **After an unknown outcome, inspect Rex before attempting another change.**

### Use the CLI directly

Pass argv without the executable. Always select full session and block IDs instead of relying on focus. Use `run --wait` when you need the child exit code. The raw CLI's `waitMs` waits on the CLI itself.

```json
{ "args": ["events", "-s", "<sessionId>", "--json"], "waitMs": 0 }
```

- **Input.** Piped stdin closes after the initial bytes unless `keepStdinOpen` is true. Use `rex_cli_poll` for more stdin and finish with `closeStdin: true`. With `tty: true`, streams are merged and closing sends Ctrl+D. CLI `cwd` defaults to the local home. Use Rex's `-c` for a new pane's directory.
- **Results.** Use `jobId` for a running job or `outputId` for a retained result. Snapshots contain at most the last 24,000 UTF-16 units per stream and can repeat. If `truncated`, call `rex_cli_output` with `jobId` set to the output ID, `stream` set to `stdout` or `stderr`, and `cursor: 0`. Concatenate `text` pages, following `nextCursor` while `hasMore`. Parse JSON only after reassembly. A `gap` means older data is missing.
- **Streams.** Keep the last cursor and use `waitMs` to wait for new bytes. A page can end midway through a JSON line. For a new watch without history use `rex_watch`.
- **Cancellation.** A caller can supply a fresh UUID as `jobId` at launch for recovery. Cancelling the initial request stops its local CLI. Cancelling a poll leaves the job and any already delivered input intact. Inspect `stopStatus` and `running` after `rex_cli_stop`. Use `force: true` only for an unresponsive local CLI.
- **Retention.** Up to 32 CLI jobs run at once. Each retains up to 1,048,576 UTF-16 units per stream. Finished jobs are retained for up to 15 minutes, subject to a 64-job and 8,388,608-unit aggregate limit. A bridge restart clears all job and receipt state.

## Verification and troubleshooting

| Command | What it checks |
| --- | --- |
| `npm run check` | JavaScript and shell syntax |
| `npm test` | Tool contracts, target checks, replay, cursors, PTY, jobs and shutdown with disposable fixtures |
| `npm run status` | Read-only connection to your local Rex |
| `npm run smoke` | Private Rex daemon and local OpenAI proxy, including two-pane targeting, transformed replies, stale targets, retries and child exits |

If ChatGPT cannot see the tunnel, check its workspace association and your **Read + Use** permission. The launcher binds the client’s health endpoint to loopback. While it runs, check readiness locally with

```sh
state="${XDG_STATE_HOME:-$HOME/.local/state}/rex-mcp"
curl --noproxy '*' -fsS "$(cat "$state/health.url")/readyz"
```

If PTY startup fails, rerun `npm ci` with install scripts enabled. The native dependency ships Mac binaries and may need Xcode Command Line Tools for a source build.

Tested on macOS with Rex 1.0.1, Node.js 24, and the local proxy in OpenAI tunnel-client 0.0.22 and 0.0.23. This independent project includes the JavaScript bridge and launch scripts. Install Rex and OpenAI’s client separately. The package is marked private to prevent accidental npm publication.

[MIT license](LICENSE)
