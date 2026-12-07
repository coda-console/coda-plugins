// Only the lending runtime starts this stdio server and supplies its loopback address.
import { createInterface } from 'node:readline';

const [url, ...allowed] = process.argv.slice(2);
const headers = { 'content-type': 'application/json' };
let initializing = Promise.resolve();
createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || typeof message.method !== 'string') return;
  const sent = initializing.then(() => request(message, line));
  if (message.method === 'initialize') initializing = sent;
});

async function request(message, line) {
  if (message.method === 'tools/call' && !allowed.includes(message.params?.name)) {
    if (message.id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: '工具不在允许范围内' } }));
    return;
  }
  try {
    const response = await fetch(url, { method: 'POST', headers, body: line, redirect: 'error' });
    const session = response.headers.get('mcp-session-id');
    if (session) headers['mcp-session-id'] = session;
    if (message.id === undefined) { await response.body?.cancel(); return; }
    if (!response.ok) throw new Error('主控 MCP 当前不可用');
    const text = await response.text();
    const result = response.headers.get('content-type')?.includes('text/event-stream')
      ? text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))).find(value => value.id === message.id)
      : JSON.parse(text);
    if (!result || result.id !== message.id) throw new Error('主控 MCP 未确认工具请求');
    if (message.method === 'initialize' && result.result?.protocolVersion) {
      headers['mcp-protocol-version'] = result.result.protocolVersion;
      delete result.result.instructions;
    }
    if (message.method === 'tools/list' && Array.isArray(result.result?.tools))
      result.result.tools = result.result.tools.filter(tool => allowed.includes(tool.name));
    console.log(JSON.stringify(result));
  } catch {
    if (message.id !== undefined)
      console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: '主控 MCP 当前不可用' } }));
  }
}
