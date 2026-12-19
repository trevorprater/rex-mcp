# Run at login on macOS

This is optional. First check that `npm run status`, `npm run smoke` and the foreground tunnel work. Stop the foreground tunnel with Ctrl+C. OpenAI supports one active stdio client per tunnel ID.

A login agent starts the outbound client as your logged-in user, including after a crash. The Mac needs to be awake and online. This grants persistent access to everyone who can use your plugin. Read the [security model](../SECURITY.md) first.

## Install

1. Keep the checkout in a stable, trusted directory. From it, make a private configuration directory.

```sh
config="${XDG_CONFIG_HOME:-$HOME/.config}/rex-mcp"
mkdir -p "$config"
chmod 700 "$config"
```

2. Use a local editor to create two single-line files in that directory. Keep both out of Git.

| File | Contents |
| --- | --- |
| `tunnel-id` | Your tunnel ID |
| `control-plane.key` | Your restricted Tunnels Read + Use runtime key |

```sh
chmod 600 "$config/tunnel-id" "$config/control-plane.key"
```

3. From the checkout, prepare the launch agent. The following commands leave any existing plist alone.

```sh
agent="$HOME/Library/LaunchAgents/local.rex-mcp.plist"
mkdir -p "$HOME/Library/LaunchAgents"
if [ ! -e "$agent" ]; then
  cp -n examples/local.rex-mcp.plist.example "$agent" &&
    plutil -replace ProgramArguments.0 -string "$PWD/run-tunnel-service" "$agent"
fi
plutil -lint "$agent"
```

4. Inspect the plist before loading it. The template uses standard Homebrew and system paths. If you use a version manager or a custom installation, set its `EnvironmentVariables` entries for `PATH`, `REX_BIN` or `TUNNEL_CLIENT_BIN` as needed. Use absolute paths. If you set `XDG_CONFIG_HOME` or `XDG_STATE_HOME` in the shell, put the corresponding paths in the plist too. Keep keys out of the plist.

```sh
launchctl bootstrap "gui/$(id -u)" "$agent"
launchctl print "gui/$(id -u)/local.rex-mcp"
```

The service runs [run-tunnel-service](../run-tunnel-service), which passes a file reference to [start-tunnel](../start-tunnel). The health URL is in `${XDG_STATE_HOME:-$HOME/.local/state}/rex-mcp/health.url`. Test `rex_status` from your intended client after the service starts.

## Stop or remove

```sh
launchctl bootout "gui/$(id -u)/local.rex-mcp"
```

To prevent startup on the next login, remove the `local.rex-mcp.plist` you installed from `~/Library/LaunchAgents`. Revoke the runtime key when it’s no longer needed. Unloading the agent leaves independent Rex sessions and remote jobs alone.
