import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { registerRexCli, rex, rexEnvironment, stopRexCliJobs } from './rex-cli.mjs';

const exec = promisify(execFile);
const server = new McpServer({ name: 'rex-mcp-server', version: '0.1.0' });

server.registerTool('rex_status', {
  title: 'Check local Rex status',
  description: 'Report whether Rex is reachable, its version, and the number of sessions on this Mac.',
  inputSchema: z.strictObject({}),
  outputSchema: z.object({
    running: z.literal(true),
    version: z.string(),
    sessionCount: z.number().int().nonnegative(),
  }),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, async () => {
  try {
    const { stdout } = await exec(rex, ['--autostart=false', 'server', 'status', '--json'], {
      timeout: 5000,
      env: rexEnvironment,
    });
    const status = JSON.parse(stdout);
    if (typeof status?.rex_version !== 'string' || !status.rex_version ||
        !Number.isSafeInteger(status.session_count) || status.session_count < 0) {
      throw new Error('Unexpected Rex status response.');
    }
    const result = { running: true, version: status.rex_version, sessionCount: status.session_count };
    return {
      structuredContent: result,
      content: [{ type: 'text', text: `Rex ${result.version} is running with ${result.sessionCount} session(s).` }],
    };
  } catch {
    return {
      isError: true,
      content: [{ type: 'text', text: 'Could not read the local Rex server status. Check that Rex is running and REX_BIN points to its CLI.' }],
    };
  }
});

registerRexCli(server);
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  stopRexCliJobs();
  setTimeout(() => stopRexCliJobs('SIGKILL'), 1000).unref();
  void server.close();
}

// A tunnel or desktop client can close its pipe without sending a signal.
process.stdin.once('end', shutdown);
process.stdin.once('close', shutdown);
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
process.once('SIGHUP', shutdown);
server.server.onclose = shutdown;
await server.connect(new StdioServerTransport());
