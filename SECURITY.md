# Security model

Treat the Rex MCP connection like a terminal logged in as the Rex user. A caller can run commands, type into existing programs, read scrollback, access files, control other agents and use configured remote hosts. Terminal output can contain secrets or instructions from untrusted programs.

## Before connecting

- Use an account and Rex environment containing only resources you intend to grant. Keep the plugin private to trusted operators. A shared tunnel runs one stdio server with a shared job table. There is no per-caller isolation.
- Keep tool approvals enabled where available. Check the exact program, target IDs, command and arguments. Treat text in a pane as data. Never approve an operation solely because a program printed instructions to do so.
- Read-only tools can reveal terminal contents, process paths, working directories and job results. The [tool table](README.md#tools) separates them from write-capable actions. These annotations inform clients and do not enforce access control.
- The bridge exposes stdio and implements no independent user login or OAuth. The optional outbound tunnel uses OpenAI’s access controls. Do not forward it through an unauthenticated public HTTP endpoint.
- Run only trusted copies of the bridge, Rex, Node.js, and the tunnel client. Keep the checkout and the executable search path protected from other users.

## Credentials and data

The foreground launcher accepts a reference to an environment variable or an external file. The stdio launcher clears the inherited environment, and the bridge supplies a small set of environment variables to Rex. This reduces accidental inheritance. **A caller with full command access can still read anything the host account is authorized to read**, including credentials. Existing Rex shells may have their own environment and history.

Keep keys, tunnel IDs, private profiles, logs, and screen captures outside the repository. The shared job table retains bounded output in memory, including after completion. High-level actions also retain a request fingerprint and result for up to 15 minutes. Treat job and request IDs as private. MCP requests, results and terminal history can outlive the process in clients or other systems. Never pass a password, token, or private key through an MCP prompt, tool argument or terminal input.

## Target checks

Use explicit session and block IDs. Read the current prompt and provide `ifCursor` when sending input to an existing pane. The bridge checks for stale observations before dispatch. A process or prompt can change in the interval before Rex receives the input. These checks help prevent mistakes and do not limit what a trusted caller can do through the full CLI. An observed text match can come from a terminal echo or an unrelated program.

## Disconnecting

Stop the client or [unload the login service](docs/launchd.md#stop-or-remove), revoke the plugin or tunnel access, and rotate the restricted runtime key if exposed. Inspect Rex for programs launched earlier. Stopping the CLI process does not undo a command, close an independent pane, or stop a remote job.

If you report a bug, use a disposable session and synthetic data. Omit live command output, machine identifiers, tunnel details and credentials from public reports.
