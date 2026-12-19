import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import * as control from './control.mjs';

const cwd = z.string().max(4096).regex(/^\/[^\0]*$/).optional().describe('Absolute path for the new terminal.');
const label = z.string().min(1).max(120).regex(/^(?!-)[^\0\r\n]+$/).optional();
const focus = z.boolean().optional().describe('Set true to switch focus to the new pane. Defaults to false.');
const launchOptions = {
  serverId: control.serverId, sessionId: control.sessionId, cwd, label, focus,
  waitMs: z.number().int().min(0).max(30_000).default(0)
    .describe('Observe the terminal child for up to this many milliseconds. A timeout leaves the program running.'),
};
const directory = ({ cwd }) => cwd ? ['-c', cwd] : [];
const paneLabel = ({ label }) => label ? ['--label', label] : [];
const focusArg = ({ focus }) => '--focus=' + Boolean(focus);

async function checkSession(api, args, signal) {
  await api.verifyServer(args.serverId, signal);
  await api.sessionInfo(args.sessionId, signal);
}

function created(serverId, sessionId, data, windowId = data?.window_id) {
  const blockId = data?.block_ids?.[0];
  if (!serverId || !sessionId || !windowId || !blockId) {
    throw new Error('Rex did not return all created IDs. Inspect rex_workspace before retrying.');
  }
  return { serverId, sessionId, windowId, blockId };
}

// Keep the pane after exit so the child result remains observable even if the
// RPC is cancelled, or if a process finishes between creation and the first read.
async function launch(api, args, signal, command) {
  if (!command[0].trim()) control.reject('invalid_command', 'Provide a program as the first argument.');
  await checkSession(api, args, signal);
  const result = await api.json([
    'run', '-s', args.sessionId, '--keep-open', '--json', focusArg(args), ...directory(args),
    ...paneLabel(args), '--', ...command,
  ], signal);
  const ids = created(args.serverId, args.sessionId, result);
  const until = performance.now() + args.waitMs;
  try {
    while (true) {
      const proc = await api.processInfo(ids, signal);
      if (proc.last_exit) {
        const code = proc.last_exit.exit_code;
        if (!Number.isInteger(code)) throw new Error('No exit code');
        return { ...ids, state: code === 0 ? 'completed' : 'failed', exitCode: code };
      }
      const remaining = until - performance.now();
      if (remaining <= 0) {
        return { ...ids, state: proc.child?.pid ? 'running' : 'launched', exitCode: null, timedOut: args.waitMs > 0 };
      }
      await delay(Math.min(remaining, 200), undefined, { signal });
    }
  } catch {
    return { ...ids, state: 'unknown', exitCode: null,
      error: 'Pane created, child status unavailable. Inspect this block before starting another.' };
  }
}

const layoutFields = {
  new_session: ['serverId', 'cwd', 'label'],
  new_window: ['serverId', 'sessionId', 'cwd', 'label', 'focus'],
  split: ['target', 'direction', 'ratio', 'cwd', 'label', 'focus'],
  focus: ['target'],
  zoom: ['target', 'enabled'],
  move: ['target', 'otherTarget', 'direction', 'ratio'],
  swap: ['target', 'otherTarget'],
};

function validateLayout(args) {
  const fields = layoutFields[args.action];
  for (const key of Object.keys(args)) {
    if (key !== 'requestId' && key !== 'action' && !fields.includes(key)) {
      control.reject('invalid_layout', key + ' does not apply to ' + args.action + '.');
    }
  }
  for (const key of fields) {
    if (['cwd', 'label', 'focus', 'ratio'].includes(key) || (key === 'direction' && args.action === 'split')) continue;
    if (args[key] === undefined) control.reject('invalid_layout', args.action + ' requires ' + key + '.');
  }
  if (args.otherTarget && (args.target.blockId === args.otherTarget.blockId ||
      args.target.sessionId !== args.otherTarget.sessionId)) {
    control.reject('invalid_layout', 'Choose two different panes in the same session.');
  }
}

// Compare actual slots in the split tree. Layer.blocks order is independent
// of visual order, and a move can also change the window that owns a block.
function slot(session, blockId) {
  function find(node, path) {
    if (node?.block_id === blockId) return path;
    if (node?.split) {
      const prefix = path + (node.split.direction === 'horizontal' ? 'h' : 'v');
      return find(node.split.before, prefix + '0') ?? find(node.split.after, prefix + '1');
    }
  }
  for (const win of session.windows) {
    for (const layer of win.layers ?? []) {
      const path = find(layer.layout, '');
      if (path !== undefined) return [win.window_id, layer.layer_id, path].join('/');
    }
  }
}

async function layout(api, args, signal) {
  validateLayout(args);
  const { action, serverId, sessionId } = args;
  const title = args.label ? [args.label] : [];
  if (action === 'new_session') {
    await api.verifyServer(serverId, signal);
    const data = await api.json(['new', '--json', ...directory(args), ...title], signal);
    return { action, state: 'created', ...created(serverId, data.session_id, data.initial_windows?.[0]) };
  }
  if (action === 'new_window') {
    await checkSession(api, args, signal);
    const data = await api.json(['window', 'new', '-s', sessionId, '--json', focusArg(args),
      ...directory(args), ...title], signal);
    return { action, state: 'created', ...created(serverId, sessionId, data) };
  }

  const before = action === 'swap' ? await api.sessionInfo(args.target.sessionId, signal) : null;
  const [pane, other] = await Promise.all([api.verifyTarget(args.target, signal),
    args.otherTarget && api.verifyTarget(args.otherTarget, signal)]);
  const scope = ['-s', pane.sessionId];
  const ratio = args.ratio ? ['--ratio', String(args.ratio)] : [];
  if (action === 'split') {
    const data = await api.json(['split', ...scope, '-b', pane.blockId, '--json', focusArg(args),
      '--split=' + (args.direction ?? 'right'), ...ratio, ...directory(args), ...paneLabel(args)], signal);
    return { action, state: 'created', ...created(pane.serverId, pane.sessionId, data, pane.windowId) };
  }

  const command = {
    focus: ['focus', ...scope, pane.blockId],
    zoom: ['zoom', ...scope, '-b', pane.blockId, args.enabled ? '--on' : '--off'],
    swap: ['swap', ...scope, pane.blockId, other?.blockId],
    move: ['move', ...scope, pane.blockId, args.direction, other?.blockId, ...ratio],
  }[action];
  await api.cli(command, signal);
  const after = await api.sessionInfo(pane.sessionId, signal);
  const win = after.windows.find(w => w.layers?.some(layer => layer.blocks?.some(b => b.block_id === pane.blockId)));
  const here = slot(after, pane.blockId);
  const there = other && slot(after, other.blockId);
  let verified;
  if (action === 'focus') verified = win && win.window_id === after.active_window_id && win.focused_block_id === pane.blockId;
  if (action === 'zoom') verified = win && (args.enabled ? win.zoomed_block_id === pane.blockId : !win.zoomed_block_id);
  if (action === 'swap') verified = here && there && here === slot(before, other.blockId) && there === slot(before, pane.blockId);
  if (action === 'move') {
    const position = { left: 'h0', right: 'h1', above: 'v0', below: 'v1' }[args.direction];
    verified = here && there && here.slice(0, -1) === there.slice(0, -1) && here.endsWith(position);
  }
  return { action, state: verified ? 'applied' : 'unknown', serverId: pane.serverId,
    sessionId: pane.sessionId, blockId: pane.blockId, windowId: win?.window_id ?? null,
    ...(!verified && { error: 'Rex accepted the action but the resulting layout could not be verified. Refresh rex_workspace.' }) };
}

export function registerLaunch(server, api = control) {
  api.writeTool(server, 'rex_run', 'Run a command in a new tab',
    'Use serverId and sessionId from rex_workspace. Pass an argv array, e.g. ["npm","test"]. ' +
    'The pane stays open for rex_read. Only completed or failed gives a child exit code. Continue with rex_wait after timeout.',
    { ...launchOptions, command: z.array(z.string().max(32_768).regex(/^[^\0]*$/)).min(1).max(256) },
    (args, signal) => launch(api, args, signal, args.command));

  api.writeTool(server, 'rex_agent', 'Open a visible interactive coding agent',
    'Start an installed coding agent in a new terminal tab. Inspect the returned block, check its prompt with rex_read, ' +
    'then use rex_send to interact. Running does not guarantee readiness. Keep authorization prompts for the user.',
    { ...launchOptions, agent: z.enum(['codex', 'claude', 'opencode']) },
    (args, signal) => launch(api, args, signal, [args.agent]));

  api.writeTool(server, 'rex_layout', 'Create and arrange Rex panes',
    'new_session takes serverId. new_window adds sessionId. Both create a shell. For pane actions pass a target from rex_inspect. ' +
    'split creates a shell on the right by default. zoom requires enabled. move and swap need otherTarget in the same session. ' +
    'move places target in direction relative to otherTarget. focus selects a pane.',
    {
      action: z.enum(Object.keys(layoutFields)), serverId: control.serverId.optional(), sessionId: control.sessionId.optional(),
      target: control.target.optional(), otherTarget: control.target.optional(), cwd, label, focus,
      direction: z.enum(['right', 'left', 'above', 'below']).optional(),
      ratio: z.number().int().min(1).max(99).optional().describe('Percent for the moved or newly split pane.'),
      enabled: z.boolean().optional(),
    }, (args, signal) => layout(api, args, signal));
}
