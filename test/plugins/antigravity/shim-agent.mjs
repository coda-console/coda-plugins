// A stand-in for `agy acp` that starts the workspace MCP shim the way agy does from its mcp_config.json, asks it for its tools,
// and answers a prompt with the names the shim listed and the prompt blocks it received. What it saw is also in `shim.json` of its home, as the shim's answer to
// a call of `remote_exec`, which no run allows.
import { spawn } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const config = JSON.parse(readFileSync(join(process.env.HOME, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
const { command, args } = config.mcpServers.workspace;
const shim = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
const listed = Promise.withResolvers(), names = [];
let pages = 0;
const send = message => shim.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
createInterface({ input: shim.stdout }).on('line', async line => {
  const { id, result } = JSON.parse(line);
  if (id === 1) { send({ method: 'notifications/initialized' }); send({ id: 2, method: 'tools/list' }); }
  if (id === 2 || id >= 10) {
    names.push(...result.tools.map(tool => tool.name));
    if (result.nextCursor) send({ id: 10 + pages++, method: 'tools/list', params: { cursor: result.nextCursor } });
    else { listed.resolve(names); send({ id: 3, method: 'tools/call', params: { name: 'remote_exec', arguments: {} } }); }
  }
  if (id === 3) {
    const report = join(process.env.HOME, 'shim.json');
    writeFileSync(report + '.tmp', JSON.stringify({ tools: await listed.promise, call: JSON.parse(line) }));
    renameSync(report + '.tmp', report);
  }
});
send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agy', version: '1' } } });

const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') reply(id, { protocolVersion: 1, agentCapabilities: {} });
  if (method === 'session/new') reply(id, { sessionId: '11111111-1111-4111-8111-111111111111' });
  if (method === 'session/prompt') reply(id, { stopReason: 'end_turn', _meta: { prompt: params.prompt, tools: await listed.promise, eager: Object.keys(config.mcpServers.workspace.tools) } });
});
