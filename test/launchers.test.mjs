import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'rex private '));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const client = join(home, 'test tunnel');
  writeFileSync(client, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  const env = {
    HOME: home,
    PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    TUNNEL_CLIENT_BIN: client,
    REX_BIN: join(home, 'test rex'),
  };
  const invoke = (script, args = [], extra = {}) => spawnSync(join(root, script), args, {
    env: { ...env, ...extra }, cwd: home, encoding: 'utf8', timeout: 3000,
  });
  return { home, env, invoke };
}

test('foreground launcher requires explicit tunneling credentials and passes only a reference', t => {
  const { invoke } = setup(t);
  const args = ['tunnel_example'];
  for (const inputs of [[], ['wrong'], args]) {
    const denied = invoke('start-tunnel', inputs, { OPENAI_API_KEY: 'unrelated' });
    assert.equal(denied.status, 2);
    assert.equal(denied.stdout, '');
  }
  const started = invoke('start-tunnel', args, { CONTROL_PLANE_API_KEY: 'dummy-value-never-send' });
  assert.equal(started.status, 0, started.stderr);
  assert.ok(!started.stdout.includes('dummy-value-never-send'));
  assert.match(started.stdout, /--control-plane.api-key\nenv:CONTROL_PLANE_API_KEY\n/);
  assert.match(started.stdout, /--mcp.command\n\.\/run-mcp\n/);
  assert.match(started.stdout, /--health.listen-addr\n127\.0\.0\.1:0\n/);
});

test('login launcher uses an external file reference and rejects missing configuration', t => {
  const { home, invoke } = setup(t);
  assert.equal(invoke('run-tunnel-service').status, 78);
  const config = join(home, '.config', 'rex-mcp');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'tunnel-id'), 'tunnel_example\n');
  assert.equal(invoke('run-tunnel-service').status, 2);
  const keyFile = join(config, 'control-plane.key');
  writeFileSync(keyFile, 'dummy-file-value', { mode: 0o600 });
  const result = invoke('run-tunnel-service');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('file:' + keyFile + '\n'));
  assert.ok(!result.stdout.includes('dummy-file-value'));
});

test('both launchers isolate endpoint, profile and raw HTTP debug overrides', t => {
  const { home, env, invoke } = setup(t);
  const config = join(home, '.config', 'rex-mcp');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'tunnel-id'), 'tunnel_example\n');
  writeFileSync(join(config, 'control-plane.key'), 'fake-key', { mode: 0o600 });
  const stale = {
    OPENAI_API_KEY: 'unused', OPENAI_ADMIN_KEY: 'unused',
    TUNNEL_CLIENT_CONFIG: '/stale.yaml', TUNNEL_CLIENT_PROFILE: 'old',
    TUNNEL_CLIENT_PROFILE_FILE: '/old.yaml', LOG_HTTP_RAW_UNSAFE: 'true',
    CONTROL_PLANE_BASE_URL: 'https://other.invalid', CONTROL_PLANE_URL_PATH: '/old',
    CONTROL_PLANE_TUNNEL_BASE_PATH: '/old/tunnels',
  };
  // Test for presence by name. Never print environment values or keys.
  writeFileSync(env.TUNNEL_CLIENT_BIN, `#!/bin/sh
for key in ${Object.keys(stale).join(' ')}; do
  if printenv "$key" >/dev/null; then echo "$key"; fi
done
test -n "$REX_BIN" || exit 1
if [ -n "$CONTROL_PLANE_API_KEY" ]; then echo env-key; else echo file-key; fi
`);
  const inherited = { ...stale, CONTROL_PLANE_API_KEY: 'fake-runtime-key' };
  const start = invoke('start-tunnel', ['tunnel_example'], inherited);
  const login = invoke('run-tunnel-service', [], inherited);
  assert.equal(start.status, 0, start.stderr);
  assert.equal(login.status, 0, login.stderr);
  assert.equal(start.stdout, 'env-key\n');
  assert.equal(login.stdout, 'file-key\n');
});

// Verify the child process actually exits, not just that the MCP client disconnects.
for (const [end, tool] of [['EOF', 'rex_cli'], ['SIGTERM', 'rex_cli'], ['EOF', 'rex_status']]) {
  test(`closing stdio with ${end} stops ${tool} even when it ignores SIGTERM`, async t => {
    const { home, env } = setup(t);
    const marker = join(home, 'started');
    writeFileSync(env.REX_BIN, `#!/bin/sh
trap '' TERM
echo "$$" > "$HOME/started"
exec sleep 10
`, { mode: 0o700 });
    const server = spawn(join(root, 'run-mcp'), [], { env, cwd: home, stdio: 'pipe' });
    const closed = once(server, 'exit');
    t.after(() => { if (server.exitCode === null && !server.signalCode) server.kill('SIGTERM'); });
    const send = (id, method, params) => server.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id, method, params,
    }) + '\n');
    send(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'shutdown-test', version: '1' } });
    send(undefined, 'notifications/initialized', {});
    send(2, 'tools/call', { name: tool, arguments: tool === 'rex_status' ? {} : { args: ['wait'], waitMs: 0 } });
    for (let i = 0; i < 100 && !existsSync(marker); i++) await delay(50);
    assert.ok(existsSync(marker));
    const pid = Number(readFileSync(marker, 'utf8').trim());
    assert.ok(Number.isInteger(pid) && pid > 1);
    if (end === 'EOF') server.stdin.end();
    else server.kill('SIGTERM');
    const [code] = await Promise.race([closed, delay(4000, [null], { ref: false })]);
    assert.equal(code, 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });
}
