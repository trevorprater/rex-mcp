// End-to-end check on private Unix sockets. No API key, hosted tunnel or user panes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { rex } from '../rex-cli.mjs';

const checkout = fileURLToPath(new URL('../', import.meta.url));
const home = realpathSync(mkdtempSync('/tmp/rex-mcp-'));
const socket = join(home, 'rex.sock');
const proxySocket = join(home, 'mcp.sock');
const config = join(home, 'init.lua');
const wrapper = join(home, 'isolated rex');
const infoFile = join(home, 'proxy.json');
const client = process.env.TUNNEL_CLIENT_BIN || 'tunnel-client';
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const env = {
  HOME: home, TMPDIR: home, XDG_STATE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
  XDG_CACHE_HOME: home, ZDOTDIR: home, PATH: process.env.PATH, SHELL: '/bin/sh',
  USER: userInfo().username, LANG: 'en_US.UTF-8', TERM: 'xterm-256color', REX_BIN: wrapper,
};
const children = [];
async function launch(file, args, readyFile) {
  const child = spawn(file, args, { cwd: checkout, env, stdio: 'ignore' });
  children.push(child);
  await once(child, 'spawn');
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null || child.signalCode) throw new Error('Fixture exited during startup.');
    if (existsSync(readyFile)) return;
    await delay(100);
  }
  throw new Error('Timed out starting the local fixture.');
}

let path;
let id = 0;
async function rpc(method, params = {}) {
  const notice = method.startsWith('notifications/');
  const body = JSON.stringify({ jsonrpc: '2.0', id: notice ? undefined : ++id, method, params });
  const raw = await new Promise((resolve, reject) => {
    const req = request({
      method: 'POST', path, socketPath: proxySocket, signal: AbortSignal.timeout(10_000),
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode >= 300) reject(new Error(`Local proxy HTTP ${res.statusCode}`));
        else resolve(Buffer.concat(chunks).toString());
      });
    });
    req.on('error', reject);
    req.end(body);
  });
  if (notice) return;
  const message = JSON.parse(raw);
  assert.equal(message.id, id);
  assert.ok(!message.error, `${method} returned an RPC error`);
  return message.result;
}

async function tool(name, args = {}) {
  const reply = await rpc('tools/call', { name, arguments: args });
  assert.ok(!reply.isError, `${name} failed: ${reply.structuredContent?.error || reply.structuredContent?.stderr || 'check the fixture'}`);
  return reply.structuredContent;
}

async function eventually(description, check) {
  const deadline = Date.now() + 5_000;
  do {
    if (await check()) return;
    await delay(75);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + description);
}

const cli = (args, options = {}) => tool('rex_cli', { args, ...options });
const json = async args => JSON.parse((await cli(args)).stdout);
const capture = async block => (await cli(['capture', '-b', block, '--trim'])).stdout;

async function checkPagedOutput() {
  const result = await cli(['api', 'list', '--json']);
  let body = '';
  let cursor = 0;
  for (;;) {
    const page = await tool('rex_cli_output', { jobId: result.outputId, cursor, limit: 24_000 });
    assert.equal(page.gap, false);
    assert.equal(page.cursor, cursor);
    assert.ok(page.nextCursor > cursor, 'No progress reading Rex API help');
    body += page.text;
    cursor = page.nextCursor;
    if (!page.hasMore) break;
  }
  assert.ok(body.endsWith(result.stdout));
  assert.ok(Object.keys(JSON.parse(body)).length > 0, 'Expected a complete API help document');
}

async function checkExitStatus(session) {
  const args = ['-s', session, '--keep-open', '--focus=false', '--json', '--shell=none', '--', '/bin/sh', '-c', 'exit 17'];
  const launched = await cli(['run', ...args]);
  assert.equal(launched.exitCode, 0);
  const block = JSON.parse(launched.stdout).block_ids[0];
  await eventually('the launched command to exit with 17', async () => {
    const state = await json(['block', 'call', '-b', block, 'process']);
    return state.last_exit?.exit_code === 17;
  });
  const waited = await rpc('tools/call', { name: 'rex_cli', arguments: { args: ['run', '--wait', ...args] } });
  assert.equal(waited.isError, true);
  assert.equal(waited.structuredContent.exitCode, 17);
}

async function checkAgentTools(sessionId, blockId, other) {
  const { serverId, sessions } = await tool('rex_workspace');
  const session = sessions.find(s => s.sessionId === sessionId);
  assert.ok(session?.windows.some(w => w.blocks.some(b => b.blockId === blockId)));
  const pane = { sessionId, blockId };
  const { target } = await tool('rex_inspect', pane);
  const { nextCursor: ifCursor } = await tool('rex_read', pane);
  const send = { target, ifCursor, requestId: 'smoke-replay', text: 'marker', submit: true, expect: 'read[marker]', timeoutMs: 3000 };
  assert.equal((await tool('rex_send', send)).state, 'observed');
  assert.equal((await tool('rex_send', send)).replayed, true);
  assert.equal((await tool('rex_receipt', { requestId: send.requestId })).state, 'observed');
  for (const [overrides, code] of [
    [{ text: 'different' }, 'request_conflict'],
    [{ requestId: 'smoke-old-screen' }, 'stale_screen'],
    [{ requestId: 'smoke-echo', expect: 'marker' }, 'ambiguous_echo'],
  ]) {
    const rejected = await rpc('tools/call', { name: 'rex_send', arguments: { ...send, ...overrides } });
    assert.equal(rejected.isError, true);
    assert.equal(rejected.structuredContent.code, code);
  }
  // A later receipt proves the reader processed any duplicated input in order.
  await cli(['send', '-b', blockId, 'barrier\r']);
  await eventually('the reader to drain', async () => (await capture(blockId)).includes('read[barrier]'));
  const { text } = await tool('rex_read', pane);
  assert.equal(text.split('read[marker]').length - 1, 1);
  assert.doesNotMatch(await capture(other), /marker|barrier/);

  const run = { serverId, sessionId, command: ['/bin/sh', '-c', 'exit 17'], requestId: 'smoke-exit', waitMs: 3000 };
  const reply = await rpc('tools/call', { name: 'rex_run', arguments: run });
  assert.equal(reply.isError, true);
  assert.equal(reply.structuredContent.state, 'failed');
  assert.equal(reply.structuredContent.exitCode, 17);
  assert.ok(reply.structuredContent.blockId);

  const started = await tool('rex_run', { serverId, sessionId, command: ['/bin/sh', '-c', 'exit 0'],
    requestId: 'smoke-success', waitMs: 0 });
  const ended = await tool('rex_wait', { sessionId, blockId: started.blockId, condition: 'exit', timeoutMs: 1000 });
  assert.equal(ended.state, 'completed');
  assert.equal(ended.exitCode, 0);

  const live = await tool('rex_run', { serverId, sessionId, command: ['/bin/sleep', '30'],
    requestId: 'smoke-sleep', waitMs: 300 });
  const where = { sessionId, blockId: live.blockId };
  const current = await tool('rex_inspect', where);
  assert.equal(current.foreground.name, 'sleep');
  const interrupt = await tool('rex_interrupt', { target: current.target, requestId: 'smoke-interrupt' });
  assert.equal(interrupt.state, 'queued');
  const exit = await rpc('tools/call', { name: 'rex_wait', arguments: { ...where, timeoutMs: 2500 } });
  assert.equal(exit.structuredContent.state, 'failed');
  assert.notEqual(exit.structuredContent.exitCode, 0);
}

async function checkStaleTarget(sessionId, anchor) {
  // exec replaces the program without changing the PID or the pane.
  const { block_ids: [blockId] } = await json(['split', '-b', anchor, '--shell=none', '--json', '--', '/bin/sh', '-c',
    'echo waiting; read -r line; exec /usr/bin/awk \'{print "next_" $0; fflush()}\'']);
  await eventually('the initial program', async () => (await capture(blockId)).includes('waiting'));
  const inspect = () => tool('rex_inspect', { sessionId, blockId });
  const before = await inspect();
  await cli(['send', '-b', blockId, 'advance\r']);
  await eventually('the replacement program', async () => {
    const after = await inspect();
    return after.foreground?.name === 'awk' && before.foreground.pid === after.foreground.pid;
  });
  const args = { target: before.target, requestId: 'smoke-stale', text: 'stale', submit: true };
  const rejected = await rpc('tools/call', { name: 'rex_send', arguments: args });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.structuredContent.state, 'rejected');
  assert.equal(rejected.structuredContent.code, 'stale_target');
  await cli(['send', '-b', blockId, 'ok\r']);
  await eventually('a reply from the replacement program', async () => (await capture(blockId)).includes('next_ok'));
  assert.doesNotMatch(await capture(blockId), /stale/);
}

try {
  writeFileSync(config, '');
  writeFileSync(wrapper,
    `#!/bin/sh\nexec ${quote(rex)} --server ${quote(socket)} --autostart=false "$@"\n`,
    { mode: 0o700 });
  await launch(rex, ['server', 'run', '--listen', socket, '--config', config,
    '--state-dir', join(home, 'state'), '--restore=false', '--no-fs'], socket);
  await launch(client, ['dev', 'proxy', '--listen-unix-socket', proxySocket,
    '--mcp-command', './run-mcp', '--url-file', infoFile, '--duration', '45s'], infoFile);
  const info = JSON.parse(readFileSync(infoFile));
  assert.equal(info.mcp_transport, 'unix');
  assert.equal(info.mcp_unix_socket, proxySocket);
  path = info.mcp_url_path;
  const hello = await rpc('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' },
  });
  assert.equal(hello.serverInfo.name, 'rex-mcp-server');
  await rpc('notifications/initialized');
  const { tools } = await rpc('tools/list');
  for (const name of ['rex_cli', 'rex_cli_poll', 'rex_cli_stop', 'rex_status', 'rex_cli_output', 'rex_workspace',
    'rex_inspect', 'rex_send', 'rex_read', 'rex_run', 'rex_agent', 'rex_layout', 'rex_interrupt', 'rex_wait', 'rex_watch', 'rex_guide', 'rex_receipt']) {
    assert.ok(tools.some(t => t.name === name), 'Missing tool ' + name);
  }
  const identity = await json(['whoami', '--json']);
  assert.equal(identity.endpoint, 'unix://' + socket, 'Refusing to use any other Rex server');
  assert.equal(identity.pid, children[0].pid);
  assert.equal((await tool('rex_status')).sessionCount, 0);
  assert.deepEqual((await tool('rex_workspace')).sessions, []);
  assert.ok((await tool('rex_guide')).text.includes('Rex'));
  assert.equal((await tool('rex_watch', { timeoutMs: 200 })).state, 'timeout');
  assert.equal((await cli(['version'], { tty: true })).exitCode, 0);
  const { jobId } = await cli(['events', '--json'], { waitMs: 250 });
  assert.ok(jobId);
  // Echoed keystrokes cannot produce a bracketed reply. Focus a different
  // pane so an accidentally unscoped write also fails this check.
  const reader = ['--shell=none', '--json', '--', '/bin/sh', '-c',
    'echo ready; while IFS= read -r line; do printf "read[%s]\\n" "$line"; done'];
  const created = await json(['new', 'Smoke', ...reader]);
  const block = created.initial_windows[0].block_ids[0];
  const other = (await json(['split', '-b', block, ...reader])).block_ids[0];
  assert.notEqual(block, other);
  const layout = await json(['session', 'inspect', created.session_id, '--json']);
  assert.equal(layout.windows.find(w => w.window_id === layout.active_window_id)?.focused_block_id, other);
  for (const pane of [block, other]) {
    await eventually('the reader to start', async () => (await capture(pane)).includes('ready'));
  }
  assert.equal((await tool('rex_status')).sessionCount, 1);
  await eventually('a session event', async () => {
    const events = await tool('rex_cli_poll', { jobId, waitMs: 100 });
    return events.running && events.stdout.includes(created.session_id);
  });
  const job = await cli(['send', '-b', block], { keepStdinOpen: true, waitMs: 0 });
  const sent = await tool('rex_cli_poll', { jobId: job.jobId, stdin: 'hello from MCP\r', closeStdin: true });
  assert.equal(sent.exitCode, 0);
  assert.equal((await tool('rex_cli_stop', { jobId })).running, false);
  await eventually('the target reader to acknowledge input', async () => (await capture(block)).includes('read[hello from MCP]'));
  assert.doesNotMatch(await capture(other), /hello from MCP/);
  await checkExitStatus(created.session_id);
  await checkPagedOutput();
  await checkAgentTools(created.session_id, block, other);
  await checkStaleTarget(created.session_id, block);
  assert.equal((await tool('rex_status')).sessionCount, 1);
  console.log('Passed: private Rex server, local OpenAI tunnel proxy, PTY, cancellation, exit codes, paging, reader replies, replay and stale targets.');
} finally {
  for (const child of children.reverse()) {
    if (!child.pid || child.exitCode !== null || child.signalCode) continue;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await Promise.race([exited, delay(3000, null, { ref: false })]);
    if (child.exitCode === null && !child.signalCode) {
      child.kill('SIGKILL');
      await exited;
    }
  }
  rmSync(home, { recursive: true, force: true });
}
