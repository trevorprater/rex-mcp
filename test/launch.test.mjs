import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

// Prevent executable discovery even on CI hosts with no Rex installation.
// Handlers and schemas are real. All calls to Rex use the fake API below.
process.env.REX_BIN = '/usr/bin/false';
const { registerLaunch } = await import('../launch.mjs');
const { writeTool, reject } = await import('../control.mjs');

const serverId = randomUUID(), sessionId = 'session:' + randomUUID();
const windowId = 'window:' + randomUUID(), blockId = 'block:' + randomUUID();
const target = { sessionId, blockId, guard: 'a'.repeat(64) };
const otherTarget = { ...target, blockId: 'block:' + randomUUID() };
const scope = { serverId, sessionId };

function session(left = target, right = otherTarget, direction = 'horizontal') {
  const blocks = [left, right].map(t => ({ block_id: t.blockId }));
  return { session_id: sessionId, active_window_id: windowId, windows: [{
    window_id: windowId, focused_block_id: blockId, layers: [{ layer_id: 'abc', blocks,
      layout: { split: { direction, before: blocks[0], after: blocks[1] } } }],
  }] };
}

function fixture(overrides = {}) {
  const tools = new Map(), commands = [];
  const record = async args => {
    commands.push(args);
    const window = { window_id: windowId, block_ids: [blockId] };
    if (args[0] === 'new') return { session_id: sessionId, initial_windows: [window] };
    return window;
  };
  registerLaunch({
    registerTool(name, spec, run) {
      tools.set(name, inputs => run(spec.inputSchema.parse({ requestId: randomUUID(), ...inputs }),
        { signal: new AbortController().signal }));
    },
  }, {
    writeTool, cli: record, json: record, sessionInfo: async () => session(),
    processInfo: async () => ({ child: { pid: 98 } }),
    verifyServer: async id => { if (id !== serverId) reject('stale_target', 'Wrong server'); },
    verifyTarget: async t => {
      if (t.guard !== target.guard) reject('stale_target', 'Stale block');
      return { ...t, serverId, windowId };
    }, ...overrides,
  });
  return { commands, run: tools.get('rex_run'), agent: tools.get('rex_agent'), layout: tools.get('rex_layout') };
}

test('run preserves literal argv and focus, waits for child status and deduplicates requests', async () => {
  const statuses = [{ child: { pid: 98 } }, { last_exit: { exit_code: 17 } }];
  const { run, commands } = fixture({ processInfo: async () => statuses.shift() });
  const command = ['printf', '--flag', '$(echo sample)', 'two words'];
  const request = { requestId: randomUUID(), ...scope, command, label: 'Output', cwd: '/some dir', waitMs: 1000 };
  const [original, replay] = await Promise.all([run(request), run(request)]);
  assert.equal(original.isError, true);
  assert.equal(original.structuredContent.state, 'failed');
  assert.equal(original.structuredContent.exitCode, 17);
  assert.equal(original.structuredContent.blockId, blockId);
  assert.equal(replay.structuredContent.replayed, true);
  assert.deepEqual(commands, [['run', '-s', sessionId, '--keep-open', '--json', '--focus=false',
    '-c', '/some dir', '--label', 'Output', '--', ...command]]);
});

test('only an explicit child exit proves completion', async () => {
  for (const [process, state] of [[{}, 'launched'], [{ child: { pid: 88 } }, 'running'],
    [{ last_exit: { exit_code: 0 } }, 'completed'], [{ last_exit: {} }, 'unknown']]) {
    const { run } = fixture({ processInfo: async () => process });
    const { structuredContent: data } = await run({ ...scope, command: ['true'] });
    assert.equal(data.state, state);
    assert.equal(data.exitCode, state === 'completed' ? 0 : null);
    assert.equal(data.blockId, blockId);
  }
});

test('an interactive agent is a visible program with no injected prompt or flags', async () => {
  const { agent, commands } = fixture();
  const request = { ...scope, agent: 'codex', focus: true };
  assert.equal((await agent(request)).structuredContent.state, 'running');
  assert.deepEqual(commands, [['run', '-s', sessionId, '--keep-open', '--json', '--focus=true', '--', 'codex']]);
  assert.throws(() => agent({ ...request, agent: 'codex exec' }));
  assert.throws(() => agent({ ...request, args: ['-p'] }));
});

test('reject ambiguous targets and irrelevant layout parameters before any write', async () => {
  const { layout, run, commands } = fixture();
  for (const args of [{ action: 'new_window', serverId }, { action: 'focus' }, { action: 'zoom', target },
    { action: 'split', target, enabled: true }, { action: 'swap', target, otherTarget: target },
    { action: 'move', target, direction: 'left', otherTarget: { ...otherTarget, sessionId: 'session:' + randomUUID() } },
    { action: 'swap', target, otherTarget: { ...otherTarget, guard: 'b'.repeat(64) } }]) {
    assert.equal((await layout(args)).structuredContent.state, 'rejected');
  }
  const stale = await run({ ...scope, serverId: randomUUID(), command: ['test'] });
  assert.equal(stale.structuredContent.state, 'rejected');
  assert.deepEqual(commands, []);
});

test('creating shells returns stable IDs and always names the intended session and split anchor', async () => {
  const { layout, commands } = fixture();
  for (const args of [{ action: 'new_session', serverId, label: 'Build' },
    { action: 'new_window', ...scope }, { action: 'split', target, direction: 'below', ratio: 30 }]) {
    const result = (await layout(args)).structuredContent;
    assert.equal(result.state, 'created');
    assert.equal(result.sessionId, sessionId);
    assert.equal(result.windowId, windowId);
    assert.equal(result.blockId, blockId);
  }
  assert.deepEqual(commands, [
    ['new', '--json', 'Build'], ['window', 'new', '-s', sessionId, '--json', '--focus=false'],
    ['split', '-s', sessionId, '-b', blockId, '--json', '--focus=false', '--split=below', '--ratio', '30'],
  ]);
});

test('arrangement checks observed focus, zoom and positions after mutation', async () => {
  const { layout } = fixture();
  const state = async args => (await layout({ target, ...args })).structuredContent.state;
  assert.equal(await state({ action: 'focus' }), 'applied');
  assert.equal(await state({ action: 'zoom', enabled: true }), 'unknown');
  assert.equal(await state({ action: 'zoom', enabled: false }), 'applied');
  assert.equal(await state({ action: 'move', direction: 'left', otherTarget }), 'applied');
  assert.equal(await state({ action: 'move', direction: 'above', otherTarget }), 'unknown');
  assert.equal(await state({ action: 'swap', otherTarget }), 'unknown');
  const positions = [session(), session(otherTarget, target)];
  const changed = fixture({ sessionInfo: async () => positions.shift() });
  assert.equal((await changed.layout({ action: 'swap', target, otherTarget })).structuredContent.state, 'applied');
});
