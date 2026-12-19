import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pty from 'node-pty';
import { z } from 'zod';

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

const outputLimit = 24_000;
const jobLimit = 32;
const jobs = new Map();

function result(data, isError = false) {
  return { isError, structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
}

function snapshot(job, stopping) {
  const { id, stdout, stderr, exitCode, signal, running, truncated, error } = job;
  if (!running) {
    clearTimeout(job.expiry);
    jobs.delete(id);
  }
  return result({ jobId: running ? id : null, running, stdout, stderr, truncated, exitCode, signal, error },
    Boolean(error || (!stopping && !running && (exitCode !== 0 || signal))));
}

async function waitForOutput(job, waitMs, { stopping = false } = {}) {
  if (job.running && waitMs > 0) {
    const timer = new AbortController();
    try {
      await Promise.race([job.done, delay(waitMs, undefined, { signal: timer.signal })]);
    } finally {
      timer.abort();
    }
  }
  return snapshot(job, stopping);
}

function stop(job, signal = 'SIGTERM') {
  if (job.running) {
    try {
      job.kill(signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
}

export function stopRexCliJobs(signal = 'SIGTERM') {
  for (const job of jobs.values()) stop(job, signal);
}

process.once('exit', () => stopRexCliJobs('SIGKILL'));

function launchRex(job, { args, cwd, tty }) {
  const append = (stream, chunk) => {
    job[stream] += chunk;
    if (job[stream].length > outputLimit) {
      job.truncated = true;
      job[stream] = job[stream].slice(-outputLimit);
    }
  };
  const options = { cwd, env: rexEnvironment };
  return new Promise((resolve) => {
    const finish = (code, signal) => {
      job.running = false;
      job.exitCode = code;
      job.signal = signal ?? null;
      // Allow one last poll for output after a background job finishes.
      job.expiry = setTimeout(() => jobs.delete(job.id), 15 * 60_000).unref();
      resolve();
    };
    if (tty) {
      try {
        const terminal = pty.spawn(rex, args, { ...options, name: 'xterm-256color', cols: 120, rows: 32 });
        job.kill = (signal) => terminal.kill(signal);
        job.write = (input) => terminal.write(input);
        job.closeInput = () => terminal.write('\u0004');
        terminal.onData((chunk) => append('stdout', chunk));
        terminal.onExit(({ exitCode, signal }) => finish(exitCode, signal || null));
      } catch (error) {
        job.error = `Could not open a Rex pseudo-terminal (${error.code ?? 'spawn failed'}).`;
        finish(null, null);
      }
      return;
    }

    let child;
    try {
      child = spawn(rex, args, { ...options, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      job.error = `Rex could not start (${error.code ?? 'spawn failed'}).`;
      finish(null, null);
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
    child.once('close', finish);
  });
}

const waitMs = z.number().int().min(0).max(45_000).default(5_000);
const jobId = z.string().uuid();
const input = z.string().max(24_000).optional();
const writeAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

export function registerRexCli(server) {
  server.registerTool('rex_cli', {
    title: 'Run any Rex CLI command',
    description: 'Run the bundled Rex CLI with an exact argument array, excluding the rex executable. Supports all subcommands, flags, and configured hosts, including changes to live terminals and running shell commands through Rex. For example, use ["ls", "--json"], or ["run", "--", "printf", "hello"]. Set tty=true for a pseudo-terminal. Piped stdin closes after the initial input unless keepStdinOpen is true. A live job returns a job ID for rex_cli_poll or rex_cli_stop.',
    inputSchema: z.strictObject({
      args: z.array(z.string().max(100_000).refine((arg) => !arg.includes('\0'))).max(256),
      cwd: z.string().max(4096).refine((dir) => isAbsolute(dir) && !dir.includes('\0'))
        .optional().describe("Absolute directory for the CLI process. Defaults to the local user's home."),
      stdin: input,
      keepStdinOpen: z.boolean().default(false),
      waitMs,
      tty: z.boolean().default(false),
    }),
    annotations: writeAnnotations,
  }, async ({ args, cwd = home, stdin, keepStdinOpen, waitMs, tty }) => {
    if (jobs.size >= jobLimit) return result({ error: 'Read or stop an existing Rex CLI job before starting another.' }, true);

    const job = {
      id: randomUUID(), running: true, stdout: '', stderr: '', truncated: false,
      exitCode: null, signal: null, error: null, inputClosed: false,
    };
    job.done = launchRex(job, { args, cwd, tty });
    jobs.set(job.id, job);
    if (job.running) {
      if (stdin !== undefined) job.write(stdin);
      if (!tty && !keepStdinOpen) job.closeInput();
    }
    return waitForOutput(job, waitMs);
  });

  server.registerTool('rex_cli_poll', {
    title: 'Read or send input to a Rex CLI job',
    description: 'Read the latest stdout and stderr for a Rex CLI job. Optionally write input to the CLI process or close its stdin. Terminal pane input is also available through rex_cli with the Rex send and send-key commands.',
    inputSchema: z.strictObject({
      jobId,
      waitMs,
      stdin: input,
      closeStdin: z.boolean().default(false),
    }),
    annotations: writeAnnotations,
  }, async ({ jobId, waitMs, stdin, closeStdin }) => {
    const job = jobs.get(jobId);
    if (!job) return result({ error: 'Rex CLI job ID was not found.' }, true);
    if (stdin !== undefined && (!job.running || job.inputClosed)) {
      return result({ error: 'Job input is closed. Poll without stdin to read its output.' }, true);
    }
    if (job.running) {
      if (stdin !== undefined) job.write(stdin);
      if (closeStdin) job.closeInput();
    }
    return waitForOutput(job, waitMs);
  });

  server.registerTool('rex_cli_stop', {
    title: 'Stop a Rex CLI job',
    description: 'Stop the local CLI invocation, for example an events stream. Use Rex block or session commands to stop programs running inside Rex.',
    inputSchema: z.strictObject({ jobId, force: z.boolean().default(false) }),
    annotations: writeAnnotations,
  }, async ({ jobId, force }) => {
    const job = jobs.get(jobId);
    if (!job) return result({ error: 'Rex CLI job ID was not found.' }, true);
    stop(job, force ? 'SIGKILL' : 'SIGTERM');
    return waitForOutput(job, 1_000, { stopping: true });
  });
}
