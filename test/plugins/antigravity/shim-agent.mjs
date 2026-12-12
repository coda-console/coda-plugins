// A stand-in for `agy acp`. As the real agy 1.5.20 does (measured), it starts every MCP server of its mcp_config.json when it is told to open
// a session (`session/new`, `session/resume`), with no prompt and without waiting for any of them before answering: each shim is sent
// `initialize`, `notifications/initialized` and `tools/list` (every page), and then one tool is called, as a first turn would. The
// workspace's call is `remote_exec`, which no run allows, and its answer with the names listed is also in `shim.json` of its home.
// A prompt is answered with the names the workspace shim listed, the prompt blocks it received, the answer of the first call of `coda`, and
// which servers had finished listing when the prompt came (`early`). Each method it is sent is a line of `acp.ndjson` of its home.
// SHIM_OPEN_LATE (`{delay, error?}`) holds the answer to an opening for `delay` ms, and makes it that error.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const SESSION = '11111111-1111-4111-8111-111111111111';
const config = JSON.parse(readFileSync(join(process.env.HOME, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
const finished = {};
const late = JSON.parse(process.env.SHIM_OPEN_LATE ?? 'null');
let servers;

function start(name, { command, args, tools }) {
  const shim = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const names = [], listed = Promise.withResolvers(), called = Promise.withResolvers();
  let pages = 0;
  const ask = message => shim.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  createInterface({ input: shim.stdout }).on('line', async line => {
    const { id, result } = JSON.parse(line);
    if (id === 1) { ask({ method: 'notifications/initialized' }); ask({ id: 2, method: 'tools/list' }); }
    if (id === 2 || id >= 10) {
      names.push(...result.tools.map(tool => tool.name));
      if (result.nextCursor) ask({ id: 10 + pages++, method: 'tools/list', params: { cursor: result.nextCursor } });
      else {
        finished[name] = true;
        listed.resolve(names);
        ask({ id: 3, method: 'tools/call', params: { name: name === 'workspace' ? 'remote_exec' : Object.keys(tools)[0], arguments: {} } });
      }
    }
    if (id === 3) {
      called.resolve(JSON.parse(line));
      if (name === 'workspace') {
        const report = join(process.env.HOME, 'shim.json');
        writeFileSync(report + '.tmp', JSON.stringify({ tools: await listed.promise, call: JSON.parse(line) }));
        renameSync(report + '.tmp', report);
      }
    }
  });
  ask({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agy', version: '1' } } });
  return { listed: listed.promise, called: called.promise };
}
const open = () => servers ??= Object.fromEntries(Object.entries(config.mcpServers).map(([name, server]) => [name, start(name, server)]));

const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(join(process.env.HOME, 'acp.ndjson'), JSON.stringify({ method }) + '\n');
  if (method === 'initialize') reply(id, { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } });
  if (method === 'session/new' || method === 'session/resume') {
    open();
    const answer = () => late?.error
      ? process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: late.error }) + '\n') : reply(id, { sessionId: params.sessionId ?? SESSION });
    if (late) setTimeout(answer, late.delay); else answer();
  }
  if (method === 'session/prompt') {
    const early = { ...finished }, running = open();
    reply(id, { stopReason: 'end_turn', _meta: { prompt: params.prompt, tools: await running.workspace?.listed ?? [],
      eager: Object.keys(config.mcpServers.workspace?.tools ?? {}), coda: await running.coda?.called, early } });
  }
});
