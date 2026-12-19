import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { z } from 'zod';

process.env.REX_BIN = '/usr/bin/false';
const { registerReceipts, writeTool, reject } = await import('../control.mjs');
const { registerInput } = await import('../input.mjs');
const { registerWorkspace, summarizeEvent } = await import('../workspace.mjs');

function fixture() {
  const tools = {};
  const registry = {
    registerTool(name, spec, run) {
      tools[name] = args => run(spec.inputSchema.parse(args), { signal: new AbortController().signal });
    },
  };
  registerWorkspace(registry);
  registerReceipts(registry);
  registerInput(registry);
  return { tools, registry };
}

test('strict target and input validation never falls back to focus', async () => {
  const { tools } = fixture();
  const pane = { sessionId: 'session:' + randomUUID(), blockId: 'block:' + randomUUID() };
  const target = { ...pane, guard: '1'.repeat(64) };
  for (const blockId of [undefined, 'focused', 'abcdef', '--help', pane.blockId.slice(-12)]) {
    assert.throws(() => tools.rex_inspect({ ...pane, blockId }));
  }
  assert.throws(() => tools.rex_interrupt({ ...pane, requestId: 'interrupt' }));
  for (const text of ['x\ry', 'x\ny', '\u0003', '\x1b[A']) {
    assert.throws(() => tools.rex_send({ target, text, requestId: 'submit' }));
  }
  for (const [args, code] of [[{}, 'empty_input'], [{ text: 'ready', expect: 'ready' }, 'ambiguous_echo']]) {
    const result = await tools.rex_send({ ...args, target, requestId: randomUUID() });
    assert.ok(result.isError);
    assert.equal(result.structuredContent.code, code);
  }
});

test('event summaries filter other sessions, ignore client noise and remove arbitrary payloads', () => {
  const sessionId = 'session:' + randomUUID(), blockId = 'block:' + randomUUID();
  const event = type => JSON.stringify({
    type: 'session_event', payload: { session_id: sessionId, event: {
      type, payload: { block_id: blockId, name: 'process_changed', payload: { path: 'private' } },
    } },
  });
  assert.equal(summarizeEvent(event('client_connected'), sessionId), undefined);
  assert.equal(summarizeEvent(event('block_event'), 'another'), undefined);
  const summary = summarizeEvent(event('block_event'), sessionId);
  assert.equal(summary.type, 'process_changed');
  assert.equal(summary.blockId, blockId);
  assert.equal(summary.sessionId, sessionId);
  assert.ok(!JSON.stringify(summary).includes('private'));
});

test('pending, unknown, failed preflight and replayed receipts never dispatch another write', async () => {
  const { registry, tools } = fixture();
  let calls = 0;
  let finish;
  const changed = new Promise(resolve => { finish = resolve; });
  writeTool(registry, 'write', 'Test', 'Test', { text: z.string() }, async ({ text }) => {
    if (!text) reject('invalid_input', 'Empty.');
    calls++;
    await changed;
    throw new Error('Connection lost after dispatch.');
  });
  const req = { requestId: randomUUID() };
  assert.equal((await tools.rex_receipt(req)).structuredContent.state, 'unknown');
  const dispatched = tools.write({ ...req, text: 'task' });
  assert.equal((await tools.rex_receipt(req)).structuredContent.state, 'pending');
  assert.equal((await tools.write({ ...req, text: 'altered' })).structuredContent.code, 'request_conflict');
  finish();
  const original = await dispatched;
  assert.ok(original.isError);
  assert.equal(original.structuredContent.state, 'unknown');
  for (const replay of [await tools.rex_receipt(req), await tools.write({ ...req, text: 'task' })]) {
    assert.ok(replay.isError);
    assert.deepEqual(replay.structuredContent, { ...original.structuredContent, replayed: true });
  }
  assert.equal((await tools.write({ requestId: randomUUID(), text: '' })).structuredContent.state, 'rejected');
  assert.equal(calls, 1);
});
