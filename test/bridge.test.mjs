import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const server = fileURLToPath(new URL('../server.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/rex.mjs', import.meta.url));
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

test('Rex MCP over stdio with a disposable CLI', { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rex mcp '));
  const home = join(dir, 'test home');
  const bin = join(dir, 'fake rex');
  const client = new Client({ name: 'rex-test', version: '1.0.0' });
  t.after(async () => {
    try {
      await client.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  await mkdir(home);
  await mkdir(join(home, 'other folder'));
  // Pin the current Node executable, even with a minimal PATH in the server.
  await writeFile(bin, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`, { mode: 0o700 });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [server],
    cwd: dir,
    env: {
      HOME: home, REX_BIN: bin, PATH: '/usr/bin:/bin',
      CONTROL_PLANE_API_KEY: 'sentinel', OPENAI_API_KEY: 'sentinel', TEST_PRIVATE_VALUE: 'sentinel',
    },
    stderr: 'ignore',
  }), { timeout: 5_000 });

  const call = (name, args = {}) =>
    client.callTool({ name, arguments: args }, undefined, { timeout: 8_000 });
  const ok = async (name, args) => {
    const reply = await call(name, args);
    assert.ok(!reply.isError, `${name} failed`);
    return reply.structuredContent;
  };

  await t.test('discovery exposes four tools, no local paths, and honest write hints', async () => {
    const { tools } = await client.listTools({}, { timeout: 5_000 });
    assert.deepEqual(tools.map((tool) => tool.name).sort(),
      ['rex_cli', 'rex_cli_poll', 'rex_cli_stop', 'rex_status']);
    for (const { name, annotations } of tools) {
      assert.equal(annotations.readOnlyHint, name === 'rex_status');
      assert.equal(annotations.destructiveHint, name !== 'rex_status');
    }
    assert.ok(!JSON.stringify(tools).includes(dir));
    const cli = tools.find((tool) => tool.name === 'rex_cli');
    assert.equal(cli.inputSchema.properties.cwd.default, undefined);
  });

  await t.test('status requests no autostart and discloses only the expected fields', async () => {
    const reply = await call('rex_status');
    assert.ok(!reply.isError);
    assert.deepEqual(reply.structuredContent, { running: true, version: '1.0.1', sessionCount: 7 });
    assert.ok(!JSON.stringify(reply).includes('omit-this-field'));
  });

  for (const tty of [false, true]) {
    await t.test(`${tty ? 'PTY' : 'pipe'} preserves argv and strips unrelated environment variables`, async () => {
      const args = ['--', 'two words', '$HOME', '*', '"; printf changed', '$(printf changed)', ''];
      const result = await ok('rex_cli', {
        args: ['inspect', ...args], tty, ...(tty && { cwd: join(home, 'other folder') }),
      });
      assert.deepEqual(JSON.parse(result.stdout), {
        args, cwd: tty ? 'other folder' : 'test home', tty, leaked: false,
      });
      assert.equal(result.exitCode, 0);
      assert.equal(result.running, false);
      assert.equal(result.jobId, null);
    });
  }

  await t.test('piped stdin closes after the initial bytes by default', async () => {
    const stdin = 'two\nlines without a final newline';
    const reply = await ok('rex_cli', { args: ['echo'], stdin });
    assert.equal(reply.stdout, stdin);
    assert.equal(reply.exitCode, 0);
  });

  await t.test('poll appends to open stdin and EOF returns the final snapshot exactly once', async () => {
    const job = await ok('rex_cli', {
      args: ['echo'], stdin: 'first ', keepStdinOpen: true, waitMs: 0,
    });
    assert.equal(job.running, true);
    const done = await ok('rex_cli_poll', { jobId: job.jobId, stdin: 'second', closeStdin: true });
    assert.equal(done.stdout, 'first second');
    assert.equal(done.exitCode, 0);
    assert.equal(done.jobId, null);
    assert.equal((await call('rex_cli_poll', { jobId: job.jobId })).isError, true);
  });

  await t.test('PTY poll delivers a line and Ctrl-D to the CLI', async () => {
    const { jobId } = await ok('rex_cli', { args: ['tty-input'], tty: true, waitMs: 0 });
    const reply = await ok('rex_cli_poll', { jobId, stdin: 'hello\n', closeStdin: true });
    assert.equal(reply.exitCode, 0);
    assert.ok(reply.stdout.includes('Received "hello\\n"'));
  });

  await t.test('only the last 24,000 characters of each stream are retained', async () => {
    const output = await ok('rex_cli', { args: ['large'] });
    assert.equal(output.truncated, true);
    for (const [key, tail] of [['stdout', 'out'], ['stderr', 'err']]) {
      assert.equal(output[key].length, 24_000);
      assert.ok(output[key].endsWith(tail));
    }
  });

  await t.test('nonzero status retains stderr and marks the tool result as an error', async () => {
    const reply = await call('rex_cli', { args: ['fail'] });
    assert.equal(reply.isError, true);
    assert.equal(reply.structuredContent.exitCode, 17);
    assert.equal(reply.structuredContent.stderr, 'fixture failure');
  });

  await t.test('a closed pipe rejects input and stop retires the job handle', async () => {
    const { jobId, running } = await ok('rex_cli', { args: ['wait'], waitMs: 0 });
    assert.equal(running, true);
    const poll = await call('rex_cli_poll', { jobId, stdin: 'too late', waitMs: 0 });
    assert.equal(poll.isError, true);
    assert.match(poll.structuredContent.error, /input is closed/i);
    const done = await ok('rex_cli_stop', { jobId });
    assert.equal(done.running, false);
    assert.equal(done.jobId, null);
    assert.equal((await call('rex_cli_stop', { jobId })).isError, true);
  });

  await t.test('strict schemas reject malformed requests', async () => {
    for (const [name, args] of [
      ['rex_status', { extra: true }],
      ['rex_cli', { args: 'inspect' }],
      ['rex_cli', { args: ['inspect', 'bad\0value'] }],
      ['rex_cli', { args: ['inspect'], cwd: 'relative/path' }],
      ['rex_cli', { args: ['inspect'], waitMs: 45_001 }],
      ['rex_cli', { args: ['inspect'], stdin: 'x'.repeat(24_001) }],
      ['rex_cli_poll', { jobId: 'invalid' }],
      ['rex_cli_stop', { jobId: 'invalid' }],
    ]) {
      const reply = await call(name, args);
      assert.equal(reply.isError, true);
      assert.equal(reply.structuredContent, undefined);
    }
  });
});
