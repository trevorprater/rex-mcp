import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { constants as osConstants, homedir, userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import pty from 'node-pty';
import { z } from 'zod';
import { CliOutput, snapshotLimit } from './cli-output.mjs';

const home = homedir();
const { username, shell } = userInfo();
if (!isAbsolute(home)) throw new Error('Set HOME to an absolute directory.');

function executable() {
  if (process.env.REX_BIN) {
    if (!isAbsolute(process.env.REX_BIN)) throw new Error('REX_BIN must be an absolute path.');
    return process.env.REX_BIN;
  }
  const helper = 'Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex';
  // Resolve once, before accepting any client-supplied working directory.
  const candidates = [
    join('/Applications', helper),
    join(home, 'Applications', helper),
    join(home, '.local/bin/rex'),
    ...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, 'rex')),
  ];
  for (const file of candidates) {
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      // Continue to the next installation location.
    }
  }
  throw new Error('Install Rex or set REX_BIN to the absolute path of the Rex CLI.');
}

export const rex = executable();
// Never forward the tunnel runtime key, inherited pane, or cloud credentials.
export const rexEnvironment = {
  HOME: home,
  USER: username,
  LOGNAME: username,
  LANG: 'en_US.UTF-8',
  PATH: [dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter),
  SHELL: shell || '/bin/sh',
  TERM: 'xterm-256color',
};

const jobLimit = 32;
const jobs = new Map();
// Finished jobs must not consume live slots. Retain replayable results for up to
// 15 minutes, evicting oldest first by count or total retained string size.
const finished = new Map();
let retained = 0;

function forget(job) {
  if (!finished.delete(job.id)) return;
  clearTimeout(job.expiry);
  retained -= job.stdout.length + job.stderr.length;
}

function finish(job, code, signal) {
  if (!job.running) return;
  job.running = false;
  job.exitCode = code;
  job.signal = signal || null;
  clearTimeout(job.escalation);
  jobs.delete(job.id);
  // Do not pin a child or PTY object for the entire replay window.
  delete job.kill;
  delete job.write;
  delete job.closeInput;
  finished.set(job.id, job);
  retained += job.stdout.length + job.stderr.length;
  job.expiry = setTimeout(() => forget(job), 15 * 60_000).unref();
  while (finished.size > 64 || retained > 8_388_608) forget(finished.values().next().value);
  for (const wake of job.waiters) wake();
}

function result(data, isError = false) {
  return { isError, structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
}

function lookup(id) {
  return jobs.get(id) ?? finished.get(id);
}

function missingJob() {
  return result({ error: 'Unknown or expired Rex CLI job. Check Rex state before repeating a write.' }, true);
}

function status(job) {
  const { running, exitCode, signal, error } = job;
  return { running, exitCode, signal, error };
}

function snapshot(job, stopStatus) {
  const { id, stdout, stderr, running, exitCode, signal, error } = job;
  const truncated = stdout.endCursor > snapshotLimit || stderr.endCursor > snapshotLimit;
  // Rex's event stream catches SIGTERM and exits with 130 and no OS signal.
  const interrupted = signal ? job.requestedSignals.has(signal) :
    exitCode === 130 && job.requestedSignals.has('SIGTERM');
  const failed = error || (!running && !interrupted && (exitCode !== 0 || signal));
  return result({
    jobId: running ? id : null, outputId: id, ...status(job), ...(stopStatus && { stopStatus }),
    stdout: stdout.tail(), stderr: stderr.tail(), truncated,
    stdoutCursor: stdout.endCursor, stderrCursor: stderr.endCursor,
  }, Boolean(failed || stopStatus === 'stop_pending'));
}

// Legacy start/poll waits for exit. Cursor reads can also wake on fresh data.
// Detach each waiter on timeout or cancellation, even on a long-lived stream.
async function wait(job, waitMs, signal, stream) {
  if (!job.running || !waitMs || signal.aborted) return;
  await new Promise((resolve) => {
    const wake = (changed) => {
      if (changed && changed !== stream) return;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      job.waiters.delete(wake);
      resolve();
    };
    const cancel = () => wake();
    const timer = setTimeout(wake, waitMs);
    signal.addEventListener('abort', cancel, { once: true });
    job.waiters.add(wake);
  });
}

function stop(job, signal = 'SIGTERM') {
  if (!job.running) return;
  try {
    job.kill(signal);
    job.requestedSignals.add(signal);
    // node-pty reports signal numbers rather than names.
    job.requestedSignals.add(osConstants.signals[signal]);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function abandon(job) {
  if (!job.running) return;
  stop(job);
  job.escalation = setTimeout(() => stop(job, 'SIGKILL'), 1000).unref();
}

export function stopRexCliJobs(signal = 'SIGTERM') {
  for (const job of jobs.values()) stop(job, signal);
}

process.once('exit', () => stopRexCliJobs('SIGKILL'));

function launchRex(job, { args, cwd, tty }) {
  const append = (stream, chunk) => {
    if (!job.running) return;
    job[stream].append(chunk);
    for (const wake of job.waiters) wake(stream);
  };
  const options = { cwd, env: rexEnvironment };
  if (tty) {
    try {
      const terminal = pty.spawn(rex, args, { ...options, name: 'xterm-256color', cols: 120, rows: 32 });
      job.kill = (signal) => terminal.kill(signal);
      job.write = (input) => terminal.write(input);
      job.closeInput = () => terminal.write('\u0004');
      terminal.onData((chunk) => append('stdout', chunk));
      terminal.onExit(({ exitCode, signal }) => finish(job, exitCode, signal || null));
    } catch (error) {
      job.error = `Could not open a Rex pseudo-terminal (${error.code ?? 'spawn failed'}).`;
      finish(job, null, null);
    }
    return;
  }

  let child;
  try {
    child = spawn(rex, args, { ...options, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    job.error = `Rex could not start (${error.code ?? 'spawn failed'}).`;
    finish(job, null, null);
    return;
  }
  job.kill = (signal) => { if (child.pid) process.kill(-child.pid, signal); };
  job.write = (input) => child.stdin.write(input);
  job.closeInput = () => {
    job.inputClosed = true;
    child.stdin.end();
  };
  for (const stream of ['stdout', 'stderr']) {
    child[stream].setEncoding('utf8').on('data', (chunk) => append(stream, chunk));
  }
  child.on('error', (error) => { job.error = `Rex could not start (${error.code ?? 'unknown error'}).`; });
  child.stdin.on('error', (error) => { job.error = `Could not write to Rex CLI (${error.code ?? 'unknown error'}).`; });
  child.once('close', (code, signal) => finish(job, code, signal));
}

const waitMs = z.number().int().min(0).max(45_000);
const jobId = z.string().uuid().toLowerCase();
const input = z.string().max(24_000).optional();
const writeAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

export function registerRexCli(server) {
  server.registerTool('rex_cli', {
    title: 'Run any Rex CLI command',
    description: 'Full CLI access, including live terminals and configured hosts. Prefer the dedicated Rex tools. Pass argv without rex, e.g. ["ls","--json"]. Target full IDs (-s session, -b block) to avoid focus drift. send only queues input. run --wait reports the child exit, otherwise success means launch only. waitMs waits on the CLI. tty opens a PTY. Piped stdin closes unless keepStdinOpen is true. Poll/stop a running jobId. For truncated snapshots read rex_cli_output with outputId. After a disconnect inspect Rex before retrying writes.',
    inputSchema: z.strictObject({
      args: z.array(z.string().max(100_000).refine((arg) => !arg.includes('\0'))).max(256),
      cwd: z.string().max(4096).refine((dir) => isAbsolute(dir) && !dir.includes('\0'))
        .optional().describe("Absolute directory for the CLI process. Defaults to the local user's home."),
      stdin: input,
      keepStdinOpen: z.boolean().default(false),
      waitMs: waitMs.default(5_000),
      tty: z.boolean().default(false),
      jobId: jobId.optional().describe('Optional fresh UUID for recovery with rex_cli_output if the reply is lost. Reuse is rejected only while retained in this server.'),
    }),
    annotations: writeAnnotations,
  }, async ({ args, cwd = home, stdin, keepStdinOpen, waitMs, tty, jobId: id = randomUUID() }, { signal }) => {
    signal.throwIfAborted();
    if (lookup(id)) return result({ error: 'Job ID already in use. Read it with rex_cli_output.' }, true);
    if (jobs.size >= jobLimit) return result({ error: 'Stop an existing Rex CLI job before starting another.' }, true);

    const job = {
      id, running: true, stdout: new CliOutput(), stderr: new CliOutput(),
      exitCode: null, signal: null, error: null, inputClosed: false,
      waiters: new Set(), requestedSignals: new Set(),
    };
    jobs.set(id, job);
    launchRex(job, { args, cwd, tty });
    if (job.running) {
      // Only cancellation of the initial request owns (and stops) this invocation.
      // The SDK discards the request signal after sending its response.
      signal.addEventListener('abort', () => abandon(job), { once: true });
      if (stdin !== undefined) job.write(stdin);
      if (!tty && !keepStdinOpen) job.closeInput();
    }
    await wait(job, waitMs, signal);
    return snapshot(job);
  });

  server.registerTool('rex_cli_output', {
    title: 'Page through retained Rex CLI output',
    description: 'Read one stream without sending input. Use jobId or outputId and concatenate text from cursor 0, following nextCursor while hasMore. Save nextCursor to follow live events with waitMs. A gap means output was skipped and the result may be incomplete. Check running, exitCode, signal and error for CLI status. Finished output can expire or be evicted.',
    inputSchema: z.strictObject({
      jobId,
      stream: z.enum(['stdout', 'stderr']).default('stdout'),
      cursor: z.number().int().nonnegative().default(0),
      limit: z.number().int().min(2).max(snapshotLimit).default(snapshotLimit),
      waitMs: waitMs.default(0),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ jobId, stream, cursor, limit, waitMs }, { signal }) => {
    const job = lookup(jobId);
    if (!job) return missingJob();
    const output = job[stream];
    if (cursor > output.endCursor) return result({ error: 'Cursor exceeds the end of this stream.', endCursor: output.endCursor }, true);
    if (cursor === output.endCursor) await wait(job, waitMs, signal, stream);
    return result({ jobId, stream, ...output.page(cursor, limit), ...status(job) });
  });

  server.registerTool('rex_cli_poll', {
    title: 'Read or send input to a Rex CLI job',
    description: 'Read the latest stdout and stderr snapshot. Optionally write to the CLI or close stdin. Use rex_send for pane input. For read-only or incremental access use rex_cli_output. Do not repeat uncertain input after cancellation.',
    inputSchema: z.strictObject({
      jobId,
      waitMs: waitMs.default(5_000),
      stdin: input,
      closeStdin: z.boolean().default(false),
    }),
    annotations: writeAnnotations,
  }, async ({ jobId, waitMs, stdin, closeStdin }, { signal }) => {
    signal.throwIfAborted();
    const job = lookup(jobId);
    if (!job) return missingJob();
    if (stdin !== undefined && (!job.running || job.inputClosed)) {
      return result({ error: 'Job input is closed. Poll without stdin to read its output.' }, true);
    }
    if (job.running) {
      if (stdin !== undefined) job.write(stdin);
      if (closeStdin) job.closeInput();
    }
    await wait(job, waitMs, signal);
    return snapshot(job);
  });

  server.registerTool('rex_cli_stop', {
    title: 'Stop a Rex CLI job',
    description: 'Stop only the local CLI invocation. Inspect stopStatus and running. Use force only if a graceful stop is pending. Programs launched in Rex can keep running.',
    inputSchema: z.strictObject({ jobId, force: z.boolean().default(false) }),
    annotations: writeAnnotations,
  }, async ({ jobId, force }, { signal }) => {
    signal.throwIfAborted();
    const job = lookup(jobId);
    if (!job) return missingJob();
    if (!job.running) return snapshot(job, 'already_finished');
    stop(job, force ? 'SIGKILL' : 'SIGTERM');
    await wait(job, 1_000, signal);
    return snapshot(job, job.running ? 'stop_pending' : 'stopped');
  });
}
