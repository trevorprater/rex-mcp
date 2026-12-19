import { z } from 'zod';
import { capture, cli, json, reject, target, verifyTarget, writeTool } from './control.mjs';
import { forwardCursor, observeOutput, unchanged } from './terminal-read.mjs';

async function recipient(target, signal) {
  const pane = await verifyTarget(target, signal);
  if (pane.lastExit || !pane.foreground?.pid || !pane.foreground.name)
    reject('no_recipient', 'No verified foreground program. Inspect the pane or run a new command.');
  return pane;
}

async function send({ target, text, submit, expect, timeoutMs, ifCursor }, signal) {
  if (!text && !submit) reject('empty_input', 'Provide text or explicitly request Enter.');
  if (expect && text.includes(expect))
    reject('ambiguous_echo', 'Choose a reply absent from the input. The terminal can echo typed text.');
  let baseline;
  if (expect || ifCursor) {
    await recipient(target, signal);
    baseline = await capture(target, signal);
    if (ifCursor && !unchanged(target, baseline, ifCursor))
      reject('stale_screen', 'Pane text changed since the read. Check the current prompt and any pending input.');
  }
  // Recheck immediately before one queued write, including Enter. Rex has no
  // compare-and-write primitive. Do not split text and submission across calls.
  const { sessionId, blockId } = await recipient(target, signal);
  const data = text + (submit ? '\r' : '');
  const result = await json(['block', 'call', '-s', sessionId, '-b', blockId, 'write', '-'], signal,
    { stdin: JSON.stringify({ data }) });
  if (result.bytes_written !== Buffer.byteLength(data))
    throw new Error('Could not confirm the number of bytes queued.');
  const queued = { sessionId, blockId, state: 'queued', bytesQueued: result.bytes_written, submitted: submit };
  if (!expect) return queued;
  try {
    const observed = await observeOutput(target, expect, baseline, timeoutMs, signal);
    return { ...queued, state: observed ? 'observed' : 'queued', matched: observed };
  } catch {
    return { ...queued, matched: null, warning: 'Output unavailable after queuing. Inspect before sending anything else.' };
  }
}

export function registerInput(server) {
  writeTool(server, 'rex_send', 'Type into a verified terminal',
    'Use a fresh rex_inspect target and verify the prompt with rex_read. Pass ifCursor to check for changed text. Text is single-line. submit adds Enter. ' +
    'Returns queued or observed for a new literal match, never proof of execution. Do not retype after a timeout.',
    {
      target, text: z.string().max(24_000).regex(/^[^\x00-\x1f\x7f-\x9f]*$/).default(''),
      submit: z.boolean().default(false),
      ifCursor: forwardCursor.optional().describe('Use the latest rex_read nextCursor to reject a changed screen before typing.'),
      expect: z.string().min(1).max(2000).optional().describe('Distinct expected reply absent from typed input.'),
      timeoutMs: z.number().int().min(0).max(30_000).default(3000),
    }, send);
  writeTool(server, 'rex_interrupt', 'Request a foreground interrupt',
    'Queue Ctrl+C for a fresh rex_inspect target. This may interrupt a task. Check rex_inspect or rex_wait before reporting termination.',
    { target }, async ({ target }, signal) => {
      const { sessionId, blockId } = await recipient(target, signal);
      await cli(['send-key', '-s', sessionId, '-b', blockId, 'ctrl+c'], signal);
      return { sessionId, blockId, state: 'queued', key: 'ctrl+c' };
    });
}
