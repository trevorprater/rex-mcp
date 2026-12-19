import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { rex, rexEnvironment } from './rex-cli.mjs';

const shutdown = new AbortController();
export function stopControls() { shutdown.abort(); }

export function reject(code, message) {
  throw Object.assign(new Error(message), { rejection: code });
}

// These commands are assembled only by the typed tools. No shell, inherited
// pane, client-selected server, or implicit startup. Use a hard CLI deadline
// even when a program ignores TERM. A program inside Rex has its own lifetime.
export function cli(args, signal, { timeoutMs = 5000, stdin, maxBuffer = 4 * 1024 * 1024, onLine } = {}) {
  signal?.throwIfAborted();
  shutdown.signal.throwIfAborted();
  return new Promise((resolve, fail) => {
    let pending = '', matched = false, lineError;
    const active = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
    // execFile uses killSignal for its own timeout, but cancellation via its
    // signal option can send TERM instead and clear the timeout too early.
    const cancel = () => child.kill('SIGKILL');
    const child = execFile(rex, ['--autostart=false', ...args], {
      cwd: rexEnvironment.HOME, env: rexEnvironment, timeout: timeoutMs, killSignal: 'SIGKILL',
      maxBuffer,
    }, (error, stdout, stderr) => {
      active.removeEventListener('abort', cancel);
      if (active.aborted) return fail(active.reason);
      if (lineError) return fail(lineError);
      if (matched) return resolve();
      if (!error) return resolve(stdout);
      // execFile's error.message includes the complete argv. Do not echo it.
      const message = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        ? 'Rex reply exceeds the capture limit. Use rex_cli and rex_cli_output.'
        : error.killed || error.name === 'AbortError' ? 'Rex CLI interrupted or timed out.'
          : stderr.trim().slice(0, 500) || 'Rex CLI failed. Check rex_status and inspect the target.';
      fail(new Error(message));
    });
    active.addEventListener('abort', cancel, { once: true });
    if (onLine) child.stdout.on('data', chunk => {
      if (matched || lineError) return;
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      try {
        matched = lines.some(onLine);
      } catch (error) { lineError = error; }
      if (matched || lineError) child.kill('SIGKILL');
    });
    child.stdin.on('error', error => { if (stdin !== undefined) lineError = new Error('CLI input failed: ' + error.code); });
    child.stdin.end(stdin);
  });
}

export async function json(args, signal, options) {
  const text = await cli(args, signal, options);
  try { return JSON.parse(text); }
  catch { throw new Error('Unexpected Rex JSON. Inspect the target before retrying a change.'); }
}

const id = kind => z.string().regex(new RegExp('^' + kind + ':[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$'))
  .describe('Full ' + kind + ' ID from rex_workspace, including its prefix.');
export const sessionId = id('session');
export const serverId = z.string().uuid().describe('Rex instance ID from rex_workspace.');
export const location = { sessionId, blockId: id('block') };
export const target = z.strictObject({ ...location, guard: z.string().regex(/^[a-f0-9]{64}$/) })
  .describe('Pass the entire target returned by a fresh rex_inspect without editing it.');

export async function instance(signal) {
  const info = await json(['whoami', '--json'], signal);
  return serverId.parse(info.instance_id);
}
export async function verifyServer(expected, signal) {
  if (expected !== await instance(signal)) reject('stale_target', 'Rex instance changed. Refresh rex_workspace.');
}
export async function sessionInfo(id, signal) {
  const data = await json(['session', 'inspect', id, '--json'], signal);
  if (data.session_id !== id || !Array.isArray(data.windows)) reject('stale_target', 'Session changed. Refresh rex_workspace.');
  return data;
}
export function* blocks(session) {
  for (const window of session.windows) {
    for (const layer of window.layers ?? []) {
      for (const block of layer.blocks ?? []) yield { window, block };
    }
  }
}
export async function verifyLocation(where, signal) {
  const session = await sessionInfo(where.sessionId, signal);
  for (const item of blocks(session)) {
    if (item.block.block_id !== where.blockId) continue;
    if (item.block.creator_name !== 'com.superlogical.terminal')
      reject('not_terminal', 'Choose a Rex terminal block from rex_workspace.');
    return item;
  }
  reject('stale_target', 'The block is no longer in this session. Refresh rex_workspace.');
}
export function processInfo({ sessionId, blockId }, signal) {
  return json(['block', 'call', '-s', sessionId, '-b', blockId, 'process'], signal);
}
export function capture({ sessionId, blockId }, signal) {
  return cli(['capture', '-s', sessionId, '-b', blockId, '--trim', '--unwrap'], signal,
    { timeoutMs: 12_000, maxBuffer: 68 * 1024 * 1024 });
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function program(p) {
  if (!p) return null;
  return { pid: p.pid, uid: p.user_id, name: p.name, path: p.path, invokedPath: p.invoked_path, argv0: p.argv0, cwd: p.cwd };
}
export async function inspect({ sessionId, blockId }, signal) {
  const where = { sessionId, blockId };
  const [serverId, { window, block }] = await Promise.all([instance(signal), verifyLocation(where, signal)]);
  const p = await processInfo(where, signal);
  const observed = {
    serverId, ...where, windowId: window.window_id, hostId: block.host_id,
    child: program(p.child), foreground: program(p.foreground), lastExit: p.last_exit ?? null,
  };
  // A PID can survive exec. Bind the executable and working directory as well.
  // This is a freshness check, never an authorization token or an atomic lock.
  return { ...observed, label: block.label, target: { ...where, guard: digest(observed) } };
}
export async function verifyTarget(target, signal) {
  const current = await inspect(target, signal);
  if (current.target.guard !== target.guard)
    reject('stale_target', 'The server, pane or program changed. Inspect it again before deciding to act.');
  return current;
}

function reply(data) {
  const isError = ['rejected', 'unknown', 'failed'].includes(data.state);
  return { isError, structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
}
function failure(error, write) {
  const state = error.rejection ? 'rejected' : write ? 'unknown' : 'failed';
  return { state, code: error.rejection ?? 'rex_error', error: error.message,
    ...(state === 'unknown' && { guidance: 'Inspect Rex before another write. An earlier action may have succeeded.' }) };
}
export function readTool(server, name, title, description, shape, handler) {
  server.registerTool(name, {
    title, description, inputSchema: z.strictObject(shape),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args, { signal }) => {
    try { return reply(await handler(args, signal)); }
    catch (error) { return reply(failure(error, false)); }
  });
}

// Deduplicate only explicit high-level requests in this bridge process. Keep
// the promise before dispatch, so two concurrent deliveries share one outcome.
// Never evict a live receipt to make space for a new write.
const receipts = new Map();
const retention = 15 * 60_000;
const requestId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/)
  .describe('Unique ID per intended change. Reuse the exact ID and parameters only to recover that receipt within 15 min on the same bridge.');
export function writeTool(server, name, title, description, shape, handler) {
  server.registerTool(name, {
    title, description, inputSchema: z.strictObject({ ...shape, requestId }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (args, { signal }) => {
    const { requestId } = args;
    const signature = digest([name, args]);
    const known = receipts.get(requestId);
    if (known) {
      if (known.signature !== signature)
        return reply({ requestId, state: 'rejected', code: 'request_conflict', error: 'ID already used for another action.' });
      return reply({ ...await known.result, replayed: true });
    }
    if (receipts.size >= 2048 || signal.aborted || shutdown.signal.aborted)
      return reply({ requestId, state: 'rejected', code: 'unavailable', error: 'Request cancelled, shutting down or receipt cache full.' });
    const record = { signature, pending: true };
    record.result = Promise.resolve().then(async () => {
      try {
        signal.throwIfAborted();
        return { requestId, ...await handler(args, signal) };
      } catch (error) { return { requestId, ...failure(error, true) }; }
      finally {
        record.pending = false;
        setTimeout(() => receipts.delete(requestId), retention).unref();
      }
    });
    receipts.set(requestId, record);
    return reply(await record.result);
  });
}

export function registerReceipts(server) {
  readTool(server, 'rex_receipt', 'Recover a previous action result',
    'Look up a high-level write by requestId without executing it. Receipts live for 15 minutes in this bridge. On a miss, verify Rex before retrying.',
    { requestId }, async ({ requestId }) => {
      const record = receipts.get(requestId);
      if (!record) return { requestId, state: 'unknown', error: 'Receipt missing or expired. Inspect Rex before any further write.' };
      if (record.pending) return { requestId, state: 'pending' };
      return { ...await record.result, replayed: true };
    });
}
