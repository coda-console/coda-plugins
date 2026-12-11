import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

export function host(testDir) {
  const scenario = JSON.parse(readFileSync(testDir + '/scenario.json', 'utf8'));
  const trace = value => appendFileSync(testDir + '/host.ndjson', JSON.stringify(value) + '\n');
  const argv = process.argv.slice(2);
  if (process.env.CODA_TOKEN !== 'fixture-host-secret' || argv.includes('fixture-host-secret') || process.env.FAKE_EXTERNAL) process.exit(13);
  trace({ pid: process.pid, kind: argv[0] === 'mcp-shim' ? 'dist' : 'source' });
  if (scenario.mcpExit) process.exit(10);
  const send = (id, reply) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + '\n');
  const builtins = argv.flatMap((arg, index) => arg === '--tool' ? [argv[index + 1]] : []);
  let hung, initialLists = 0;
  createInterface({ input: process.stdin }).on('line', async line => {
    const { id, method, params } = JSON.parse(line);
    trace({ method, params });
    const tool = name => ({ name, description: 'fake ' + name, inputSchema: { type: 'object' } });
    if (method === 'initialize') send(id, { result: { protocolVersion: '2025-03-26', serverInfo: { name: 'coda', version: '1' }, capabilities: { tools: {} } } });
    if (method === 'tools/list') {
      if (scenario.mcpHang) return;
      if (!params.cursor && ++initialLists <= scenario.coldLists) {
        if (initialLists === 1) await delay(1500);
        send(id, { result: { tools: builtins.map(tool) } });
      } else if (scenario.noPluginTools) send(id, { result: { tools: builtins.map(tool) } });
      else if (params.cursor || !builtins.length)
        send(id, { result: { tools: [tool('second')], ...(scenario.mcpBoundary && { nextCursor: null }) } });
      else send(id, { result: { tools: builtins.map(tool), nextCursor: 'next-page' } });
    }
    if (method === 'tools/call') {
      if (params.arguments?.hold) hung = id;
      else if (params.name === 'first') send(id, { result: { content: [{ type: 'image', data: 'YWJj', mimeType: 'image/png' }],
        structuredContent: { kept: true }, _meta: { note: 'kept' } } });
      else if (params.name === 'second') send(id, { error: { code: -32011, message: 'fake MCP error', data: { kept: true } } });
      else send(id, { result: { reachedHost: true } });
    }
    if (method === 'notifications/cancelled' && params.requestId === hung)
      send(hung, { error: { code: -32800, message: 'cancelled' } });
    if (scenario.mcpBoundary && id !== undefined && !['initialize', 'tools/list', 'tools/call'].includes(method))
      send(id, { result: { reachedHost: true } });
  });
}
