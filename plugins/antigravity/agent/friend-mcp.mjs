// Only the lending runtime starts this stdio server and supplies its loopback address.
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const [url, ...allowed] = process.argv.slice(2);
const headers = { 'content-type': 'application/json' };
// agy gives a server up for good once its start or its tool list fails. These change nothing on the controller, so a failure that may pass
// (the link, a gateway not up yet, an answer cut short) is tried again for a while; a tool call never is, it may have run.
const RETRIED = new Set(['initialize', 'notifications/initialized', 'tools/list']);
const PASSING = new Set([502, 503, 504]);
const BUDGET = 5000;
let initializing = Promise.resolve();
// Whether the line has been written out to agy.
const emit = value => new Promise(resolve => process.stdout.write(JSON.stringify(value) + '\n', error => resolve(!error)));
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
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
    if (message.id !== undefined) await emit({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: '工具不在允许范围内' } });
    return;
  }
  const retried = RETRIED.has(message.method);
  // One deadline holds all the tries: a try in flight, its body, and the waits between them end with it, and none is made after it.
  const deadline = retried ? AbortSignal.timeout(BUDGET) : undefined;
  const refuse = async () => {
    if (message.id !== undefined) await emit({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: '主控 MCP 当前不可用' } });
  };
  for (let wait = 100; ; wait *= 2) {
    try { return await exchange(message, line, deadline); } catch (error) {
      if (!error.passing || !retried || deadline.aborted) return refuse();
      await delay(wait, undefined, { signal: deadline }).catch(() => {});
      if (deadline.aborted) return refuse();
    }
  }
}

// One try. The session and protocol headers are taken only from an answer that has been accepted (ok, with a result and no error; an
// `initialize` one has a `protocolVersion`, or it is no answer). An `initialize` starts a session: it carries none of an earlier one, and
// one that fails leaves none.
async function exchange(message, line, signal) {
  const passing = cause => Object.assign(new Error('主控 MCP 当前不可用', { cause }), { passing: true });
  if (message.method === 'initialize') { delete headers['mcp-session-id']; delete headers['mcp-protocol-version']; }
  let response, text;
  try {
    response = await fetch(url, { method: 'POST', headers, body: line, redirect: 'error', signal });
    if (message.id !== undefined && response.ok) text = await response.text();
    else await response.body?.cancel();
  } catch (cause) { throw passing(cause); }
  if (PASSING.has(response.status)) throw passing();
  const session = response.headers.get('mcp-session-id');
  if (message.id === undefined) {
    if (response.ok && session) headers['mcp-session-id'] = session;
    return;
  }
  if (!response.ok) throw new Error('主控 MCP 当前不可用');
  let result;
  try {
    result = response.headers.get('content-type')?.includes('text/event-stream')
      ? text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))).find(value => value.id === message.id)
      : JSON.parse(text);
    if (!result || result.id !== message.id) throw new Error('主控 MCP 未确认工具请求');
    if (message.method === 'initialize' && !result.error && !(isObject(result.result) && result.result.protocolVersion && typeof result.result.protocolVersion === 'string'))
      throw new Error('主控 MCP 初始化应答无效');
  } catch (cause) { throw passing(cause); }
  if (!result.error && isObject(result.result)) {
    if (session) headers['mcp-session-id'] = session;
    if (message.method === 'initialize') {
      headers['mcp-protocol-version'] = result.result.protocolVersion;
      delete result.result.instructions;
    }
  }
  if (message.method === 'tools/list' && Array.isArray(result.result?.tools))
    result.result.tools = result.result.tools.filter(tool => tool && typeof tool.name === 'string' && allowed.includes(tool.name));
  // What agy has been given of the tools is what the lending runtime counts, so it is told only once the answer is out. Failing to tell
  // changes nothing of what was written.
  if (await emit(result) && message.method === 'tools/list' && !result.error && Array.isArray(result.result?.tools)) try {
    const reply = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, redirect: 'error',
      body: JSON.stringify({ delivered: result.result.tools.map(tool => tool.name) }), signal: AbortSignal.timeout(BUDGET) });
    await reply.body?.cancel();
  } catch { /* not told */ }
}
