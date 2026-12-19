// Read only the local server status. Never autostart Rex or enumerate its panes.
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const client = new Client({ name: 'rex-mcp-check', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: fileURLToPath(new URL('../run-mcp', import.meta.url)),
  env: { REX_BIN: process.env.REX_BIN || '' },
});
try {
  await client.connect(transport, { timeout: 8000 });
  const { tools } = await client.listTools({}, { timeout: 5000 });
  console.log('Discovered', tools.map(t => t.name).join(', '));
  const result = await client.callTool({ name: 'rex_status', arguments: {} }, undefined, { timeout: 7000 });
  if (result.isError || !result.structuredContent) throw new Error('Status unavailable.');
  console.log(result.content[0].text);
} catch {
  console.error('Could not reach Rex. Start Rex and check Node, npm ci and REX_BIN.');
  process.exitCode = 1;
} finally {
  await client.close();
}
