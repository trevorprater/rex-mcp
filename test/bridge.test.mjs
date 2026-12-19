import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
  const cancelable = (name, args) => {
    const controller = new AbortController();
    const pending = client.callTool({ name, arguments: args }, undefined, {
      signal: controller.signal, timeout: 8_000,
    });
    return async () => {
      controller.abort(new Error('test cancellation'));
      await assert.rejects(pending, /test cancellation/);
    };
  };

  await t.test('discovery exposes the CLI tools, no local paths, and honest write hints', async () => {
    const { tools } = await client.listTools({}, { timeout: 5_000 });
    const reads = ['rex_status', 'rex_cli_output', 'rex_workspace', 'rex_inspect', 'rex_wait', 'rex_watch',
      'rex_guide', 'rex_receipt', 'rex_read'];
    const writes = ['rex_cli', 'rex_cli_poll', 'rex_cli_stop', 'rex_agent', 'rex_layout', 'rex_send', 'rex_run', 'rex_interrupt'];
    assert.deepEqual(tools.map(t => t.name).sort(), [...reads, ...writes].sort());
    for (const name of [...reads, ...writes]) {
      const tool = tools.find((entry) => entry.name === name);
      assert.ok(tool, name);
      const read = reads.includes(name);
      assert.equal(tool.annotations.readOnlyHint, read);
      assert.equal(tool.annotations.destructiveHint, !read);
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

  await t.test('poll appends to open stdin and EOF leaves a replayable final snapshot', async () => {
    const job = await ok('rex_cli', {
      args: ['echo'], stdin: 'first ', keepStdinOpen: true, waitMs: 0,
    });
    assert.equal(job.running, true);
    const done = await ok('rex_cli_poll', { jobId: job.jobId, stdin: 'second', closeStdin: true });
    assert.equal(done.stdout, 'first second');
    assert.equal(done.exitCode, 0);
    assert.equal(done.jobId, null);
    assert.deepEqual(await ok('rex_cli_poll', { jobId: job.jobId }), done);
    assert.equal((await call('rex_cli_poll', { jobId: job.jobId, stdin: 'again' })).isError, true);
  });

  await t.test('PTY poll delivers a line and Ctrl-D to the CLI', async () => {
    const { jobId } = await ok('rex_cli', { args: ['tty-input'], tty: true, waitMs: 0 });
    const reply = await ok('rex_cli_poll', { jobId, stdin: 'hello\n', closeStdin: true });
    assert.equal(reply.exitCode, 0);
    assert.ok(reply.stdout.includes('Received "hello\\n"'));
  });

  await t.test('the last 24,000 characters of each stream appear inline, with earlier output recoverable', async () => {
    const output = await ok('rex_cli', { args: ['large'] });
    assert.equal(output.truncated, true);
    for (const [key, tail] of [['stdout', 'out'], ['stderr', 'err']]) {
      assert.equal(output[key].length, 24_000);
      assert.ok(output[key].endsWith(tail));
      const page = await ok('rex_cli_output', { jobId: output.outputId, stream: key });
      assert.equal(page.hasMore, true);
      assert.equal(page.gap, false);
      const last = await ok('rex_cli_output', { jobId: output.outputId, stream: key, cursor: page.nextCursor });
      assert.equal(last.hasMore, false);
      assert.equal(last.nextCursor, output[key + 'Cursor']);
      assert.equal(page.text + last.text, (key === 'stdout' ? 'a' : 'b').repeat(32_000) + tail);
    }
  });

  await t.test('nonzero status retains stderr and marks the tool result as an error', async () => {
    const reply = await call('rex_cli', { args: ['fail'] });
    assert.equal(reply.isError, true);
    assert.equal(reply.structuredContent.exitCode, 17);
    assert.equal(reply.structuredContent.stderr, 'fixture failure');
  });

  await t.test('a closed pipe rejects input and stop confirms termination', async () => {
    const { jobId, running } = await ok('rex_cli', { args: ['wait'], waitMs: 0 });
    assert.equal(running, true);
    const poll = await call('rex_cli_poll', { jobId, stdin: 'too late', waitMs: 0 });
    assert.equal(poll.isError, true);
    assert.match(poll.structuredContent.error, /input is closed/i);
    const done = await ok('rex_cli_stop', { jobId });
    assert.equal(done.running, false);
    assert.equal(done.jobId, null);
    assert.equal(done.stopStatus, 'stopped');
    assert.equal((await ok('rex_cli_stop', { jobId })).stopStatus, 'already_finished');
  });

  await t.test('cursor pages reconstruct large JSON without splitting Unicode pairs', async () => {
    const { outputId, truncated } = await ok('rex_cli', { args: ['large-json'] });
    assert.equal(truncated, true);
    let json = '';
    let cursor = 0;
    while (true) {
      const page = await ok('rex_cli_output', { jobId: outputId, cursor, limit: 5001 });
      assert.equal(page.cursor, cursor);
      assert.equal(page.gap, false);
      assert.ok(page.text.isWellFormed());
      json += page.text;
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }
    assert.deepEqual(JSON.parse(json), { session_id: 'first', text: '📦'.repeat(18_000) });
    assert.equal((await call('rex_cli_output', { jobId: outputId, cursor: cursor + 1 })).isError, true);
  });

  await t.test('evicted stream history is identified by an explicit gap and absolute cursor', async () => {
    const { outputId } = await ok('rex_cli', { args: ['overflow'] });
    const page = await ok('rex_cli_output', { jobId: outputId });
    assert.equal(page.gap, true);
    assert.equal(page.oldestCursor, 5);
    assert.equal(page.cursor, 5);
    assert.equal(page.endCursor, 1_048_581);
    assert.equal(page.nextCursor, 24_005);
  });

  await t.test('an intentional stop does not conceal prior failures or an unresponsive child', async () => {
    const failed = await call('rex_cli', { args: ['fail'] });
    const old = await call('rex_cli_stop', { jobId: failed.structuredContent.outputId });
    assert.equal(old.isError, true);
    assert.equal(old.structuredContent.stopStatus, 'already_finished');
    assert.equal(old.structuredContent.exitCode, 17);
    const { jobId } = await ok('rex_cli', { args: ['ignore-term'], waitMs: 0 });
    const ready = await ok('rex_cli_output', { jobId, waitMs: 3_000 });
    assert.equal(ready.text, 'ready');
    const pending = await call('rex_cli_stop', { jobId });
    assert.equal(pending.isError, true);
    assert.equal(pending.structuredContent.running, true);
    assert.equal(pending.structuredContent.stopStatus, 'stop_pending');
    const forced = await ok('rex_cli_stop', { jobId, force: true });
    assert.equal(forced.stopStatus, 'stopped');
    assert.equal(forced.running, false);
    assert.equal(forced.signal, 'SIGKILL');
  });

  await t.test('cancelling a start stops the unclaimed CLI and retains the result by caller UUID', async () => {
    const jobId = randomUUID();
    const cancel = cancelable('rex_cli', { args: ['ignore-term'], waitMs: 30_000, jobId });
    const ready = await ok('rex_cli_output', { jobId, waitMs: 3_000 });
    assert.equal(ready.text, 'ready');
    await cancel();
    const final = await ok('rex_cli_output', { jobId, cursor: ready.nextCursor, waitMs: 4_000 });
    assert.equal(final.running, false);
    assert.equal(final.signal, 'SIGKILL');
    const duplicate = await call('rex_cli', { args: ['inspect'], jobId: jobId.toUpperCase() });
    assert.equal(duplicate.isError, true);
    assert.match(duplicate.structuredContent.error, /already in use/);
  });

  await t.test('cancelling a poll keeps the CLI and its final output, without repeating stdin', async () => {
    const { jobId } = await ok('rex_cli', { args: ['echo'], keepStdinOpen: true, waitMs: 0 });
    const cancel = cancelable('rex_cli_poll', { jobId, stdin: 'once', waitMs: 30_000 });
    const page = await ok('rex_cli_output', { jobId, waitMs: 3_000 });
    assert.equal(page.text, 'once');
    assert.equal(page.running, true);
    await cancel();
    const done = await ok('rex_cli_poll', { jobId, closeStdin: true });
    assert.equal(done.stdout, 'once');
    assert.equal(done.exitCode, 0);
    assert.deepEqual(await ok('rex_cli_poll', { jobId }), done);
    const after = await ok('rex_cli_output', { jobId, cursor: page.nextCursor });
    assert.equal(after.text, '');
    assert.equal(after.running, false);
  });

  await t.test('finished jobs do not block new work and old results are evicted first', async () => {
    const oldest = await ok('rex_cli', { args: ['inspect'] });
    // A missing working directory exercises the spawn error path without running 64 processes.
    for (let i = 0; i < 64; i++) {
      const reply = await call('rex_cli', { args: ['inspect'], cwd: join(home, 'missing') });
      assert.equal(reply.isError, true);
      assert.equal(reply.structuredContent.running, false);
      assert.match(reply.structuredContent.error, /ENOENT/);
    }
    const expired = await call('rex_cli_output', { jobId: oldest.outputId });
    assert.equal(expired.isError, true);
    assert.match(expired.structuredContent.error, /expired/);
    const fresh = await ok('rex_cli', { args: ['inspect'] });
    assert.equal(fresh.exitCode, 0);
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
      ['rex_cli_output', { jobId: randomUUID(), limit: 1 }],
      ['rex_cli_output', { jobId: randomUUID(), stdin: 'write' }],
      ['rex_cli_stop', { jobId: 'invalid' }],
    ]) {
      const reply = await call(name, args);
      assert.equal(reply.isError, true);
      assert.equal(reply.structuredContent, undefined);
    }
  });
});
