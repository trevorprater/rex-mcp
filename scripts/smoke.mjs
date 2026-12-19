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
  assert.deepEqual(tools.map(t => t.name).sort(), ['rex_cli', 'rex_cli_poll', 'rex_cli_stop', 'rex_status']);
  assert.equal((await tool('rex_status')).sessionCount, 0);
  const cli = (args, options = {}) => tool('rex_cli', { args, ...options });
  const identity = JSON.parse((await cli(['whoami', '--json'])).stdout);
  assert.equal(identity.endpoint, 'unix://' + socket, 'Refusing to use any other Rex server');
  assert.equal(identity.pid, children[0].pid);
  assert.equal((await cli(['version'], { tty: true })).exitCode, 0);
  const { jobId } = await cli(['events', '--json'], { waitMs: 250 });
  assert.ok(jobId);
  const created = JSON.parse((await cli(['new', 'Smoke', '--shell=none', '--json', '--', '/bin/cat'])).stdout);
  const block = created.initial_windows[0].block_ids[0];
  assert.equal((await tool('rex_status')).sessionCount, 1);
  const events = await tool('rex_cli_poll', { jobId, waitMs: 300 });
  assert.ok(events.running && events.stdout.includes(created.session_id));
  const job = await cli(['send', '-b', block], { keepStdinOpen: true, waitMs: 0 });
  const sent = await tool('rex_cli_poll', { jobId: job.jobId, stdin: 'hello from MCP\r', closeStdin: true });
  assert.equal(sent.exitCode, 0);
  assert.equal((await tool('rex_cli_stop', { jobId })).running, false);
  const captured = await cli(['capture', '-b', block, '--trim']);
  assert.match(captured.stdout, /hello from MCP/);
  assert.equal((await tool('rex_status')).sessionCount, 1);
  console.log('Passed: private Rex server, local OpenAI tunnel proxy, four tools, PTY, stdin, capture and cancellation.');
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
