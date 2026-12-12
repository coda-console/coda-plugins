// The fixture SDK (fixture-sdk.mjs) of a borrowed entry's process of its own whose `coda` server stays failed: reconnecting it, as
// Claude Code would, asks the controller to start it through the loopback, and never ends. `CODA_TEST_REFUSE`: `start`, the
// server is also started as Claude Code starts, before the session is initialized; `blind`, the entry is never told what the
// loopback meets (its `?trouble` cannot be reached).
import { readFileSync } from 'node:fs';
import { fixtureSdk } from './fixture-sdk.mjs';

const mode = process.env.CODA_TEST_REFUSE;
if (mode === 'blind') {
  const reach = globalThis.fetch;
  globalThis.fetch = (url, options) => String(url).endsWith('?trouble') ? Promise.reject(new Error('回环不可达')) : reach(url, options);
}
const fixture = fixtureSdk(process.argv);
export const { getSessionInfo, renameSession } = fixture;
export function query(input) {
  const query = fixture.query(input);
  const { mcpServers } = JSON.parse(readFileSync(input.options.extraArgs['mcp-config'], 'utf8'));
  const start = name => fetch(mcpServers[name].url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) });
  if (mode === 'start') {
    const initialized = query.initializationResult.bind(query);
    query.initializationResult = async () => { await start('coda'); return initialized(); };
  }
  query.mcpStatus = async () => Object.keys(mcpServers).map(name => ({ name, status: name === 'coda' ? 'failed' : 'connected' }));
  query.reconnectMcpServer = async name => {
    await start(name);
    await new Promise(() => {});
  };
  return query;
}
