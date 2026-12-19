import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

// Resolve the production module without depending on an installed Rex binary.
// All observations below come from the in-memory adapter.
process.env.REX_BIN = process.execPath;
const { registerTerminalRead, observeOutput } = await import('../terminal-read.mjs');

const pane = { sessionId: 'session:test', blockId: 'block:test' };
function fixture(overrides) {
  const tools = {};
  const api = {
    location: { sessionId: z.string(), blockId: z.string() },
    verifyLocation: async () => {},
    readTool(server, name, title, description, shape, handler) {
      server[name] = (args, signal) => handler(z.strictObject(shape).parse({ ...pane, ...args }), signal);
    },
    ...overrides,
  };
  registerTerminalRead(tools, api);
  return { read: tools.rex_read, wait: tools.rex_wait, api };
}

test('read traverses history and follows appends without breaking Unicode or duplicating text', async () => {
  let output = 'xy🐍a';
  const { read } = fixture({ capture: async () => output + '\n' });
  const tail = await read({ limit: 2 });
  assert.equal(tail.text, 'a');
  assert.equal(tail.hasMore, true);
  const mid = await read({ cursor: tail.previousCursor, limit: 2 });
  const first = await read({ cursor: mid.previousCursor, limit: 2 });
  assert.equal(first.text + mid.text + tail.text, output);
  assert.equal(mid.text, '🐍');
  assert.equal(first.previousCursor, null);
  assert.equal((await read({ cursor: tail.nextCursor })).text, '');
  output += 'b🚀cd';
  const forward = await read({ cursor: tail.nextCursor, limit: 2 });
  assert.equal(forward.text, 'b');
  assert.equal(forward.hasMore, true);
  assert.equal((await read({ cursor: forward.nextCursor })).text, '🚀cd');
});

test('read and wait report a gap rather than treating changed history as new output', async () => {
  let text = 'ab\n';
  const { read, wait } = fixture({ capture: async () => text });
  const { nextCursor: cursor } = await read();
  assert.equal((await read({ blockId: 'block:other', cursor })).gap, true);
  text = 'cd\n';
  const page = await read({ cursor });
  assert.ok(page.gap);
  assert.equal(page.text, '');
  const result = await wait({ condition: 'output', expect: 'cd', cursor, timeoutMs: 0 });
  assert.equal(result.state, 'unknown');
  assert.ok(result.gap);
});

test('observing a send uses only newly appended output, never stale matches or repaints', async () => {
  let text = 'ack:123\n';
  const check = () => observeOutput(pane, 'ack:123', 'ack:123\n', 0, undefined, { capture: async () => text });
  assert.equal(await check(), false);
  text = 'repaint ack:123\n';
  assert.equal(await check(), false);
  text = 'ack:123 more ack:123\n';
  assert.equal(await check(), true);
});

test('wait matches literal prompts at the end and allows an incremental output boundary', async () => {
  let text = 'debug [.*] next\n';
  const { wait, read } = fixture({ capture: async () => text });
  const output = { condition: 'output', expect: '[.*]', timeoutMs: 0 };
  const prompt = { ...output, condition: 'prompt' };
  const { nextCursor: cursor } = await read();
  assert.equal((await wait(output)).state, 'observed');
  assert.equal((await wait(prompt)).state, 'timeout');
  assert.equal((await wait({ ...output, cursor })).state, 'timeout');
  text += '[.*]\n';
  assert.equal((await wait({ ...prompt, cursor })).state, 'observed');
  await assert.rejects(wait({ condition: 'prompt' }), /literal/);
  await assert.rejects(wait({ condition: 'exit', expect: 'a' }), /only with output/);
});

test('wait distinguishes verified exit, timeout, unknown status and same-PID replacement', async () => {
  let process = { child: { pid: 42 } };
  const { wait } = fixture({ processInfo: async () => process });
  assert.equal((await wait({ timeoutMs: 0 })).state, 'timeout');
  process = { last_exit: {} };
  assert.equal((await wait({})).state, 'unknown');
  for (const [exitCode, state] of [[0, 'completed'], [17, 'failed']]) {
    process = { last_exit: { exit_code: exitCode } };
    assert.deepEqual(await wait({}), { state, condition: 'exit', exitCode });
  }
  let first = true;
  const changes = fixture({
    processInfo: async () => {
      const path = first ? '/a/sh' : '/b/sh';
      first = false;
      return { foreground: { pid: 42, name: 'sh', path } };
    },
  });
  assert.equal((await changes.wait({ condition: 'process_change', timeoutMs: 3000 })).state, 'changed');
});

test('wait marks a disappearing pane as unknown and never infers a failed child', async () => {
  const { wait } = fixture({ processInfo: async () => { throw new Error('Pane closed.'); } });
  assert.deepEqual(await wait({}), { state: 'unknown', reason: 'Pane closed.', condition: 'exit', exitCode: null });
});

test('wait stops on request cancellation and enforces a deadline on in-flight reads', async () => {
  const { wait } = fixture({
    capture: (_, signal) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve('bad'), 2000);
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    }),
  });
  const args = { condition: 'output', expect: 'bad' };
  assert.equal((await wait({ ...args, timeoutMs: 50 })).state, 'timeout');
  const controller = new AbortController();
  const pending = wait(args, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('waiting for one marker leaves later output in the same capture readable', async () => {
  const { wait, read } = fixture({ capture: async () => 'ready\ndone\n' });
  const first = await wait({ condition: 'output', expect: 'ready', timeoutMs: 0 });
  assert.equal((await read({ cursor: first.nextCursor })).text, '\ndone');
  const second = await wait({ condition: 'output', expect: 'done', cursor: first.nextCursor, timeoutMs: 0 });
  assert.equal(second.state, 'observed');
});
