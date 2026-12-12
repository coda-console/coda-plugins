// Only the lending runtime starts this stdio server and supplies its loopback address.
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const [url, ...allowed] = process.argv.slice(2);
const headers = { 'content-type': 'application/json' };
// agy gives a server up for good once its start or its tool list fails. These change nothing on the controller, so a failure that may pass
// (the link, a gateway not up yet, an answer cut short) is tried again for a while; a tool call never is, it may have run.
const RETRIED = new Set(['initialize', 'notifications/initialized', 'tools/list']);
const PASSING = new Set([502, 503, 504]);
// `CODA_MCP_RETRY_BUDGET_MS` (ms), where set, is the budget instead.
const set = Number.parseInt(process.env.CODA_MCP_RETRY_BUDGET_MS ?? '', 10);
const BUDGET = set > 0 ? set : 5000;
// The `initialize` agy last made, and whether the controller's session is whole (`ready`: that start and an `initialized` notice both
// accepted in it). Nothing else is sent in a session that is not: a tool list makes the handshake again first, unanswered to agy (as a
// notice tried again after a failure that may pass makes the start again); anything else is refused here.
const handshake = { start: undefined, ready: false };
const NOTICE = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
// The pages of the tool list agy has been given in a row from the first (`pages`), the cursor of the last as agy was given it (`last`),
// and that cursor in the controller's session now (`fresh`; none once the session is a new one, whose cursors are its own); the tools of
// the pages before that a new session lists but agy has not been given (`missed`), and the names of those it has (`given`).
const paging = { pages: 0, last: undefined, fresh: undefined, missed: [], given: new Set() };
// The handshake and the tool lists go one at a time, and anything later waits for them.
let serial = Promise.resolve();
// Whether the line has been written out to agy.
const emit = value => new Promise(resolve => process.stdout.write(JSON.stringify(value) + '\n', error => resolve(!error)));
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || typeof message.method !== 'string') return;
  const sent = serial.then(() => request(message, line));
  if (RETRIED.has(message.method)) serial = sent;
});

async function request(message, line) {
  if (message.method === 'tools/call' && !allowed.includes(message.params?.name)) {
    if (message.id !== undefined) await emit({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: '工具不在允许范围内' } });
    return;
  }
  const retried = RETRIED.has(message.method), notice = message.method === 'notifications/initialized';
  if (message.method === 'initialize') {
    Object.assign(handshake, { start: line, ready: false });
    paging.given.clear();
  }
  if (message.method === 'tools/list' && message.params?.cursor === undefined) {
    Object.assign(paging, { pages: 0, last: undefined, fresh: undefined, missed: [] });
    paging.given.clear();
  }
  // A list asked for from its first page, or from the cursor of the last page agy was given, goes on from the pages given before.
  const continued = message.method === 'tools/list' && message.params?.cursor === paging.last;
  // One deadline holds all the tries: a try in flight, its body, and the waits between them end with it, and none is made after it.
  const deadline = retried ? AbortSignal.timeout(BUDGET) : undefined;
  const refuse = async () => {
    if (message.id !== undefined) await emit({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: '主控 MCP 当前不可用' } });
  };
  if (!retried && !handshake.ready) return refuse();
  for (let wait = 100; ; wait *= 2) {
    let result;
    try {
      if (notice && wait > 100) await renew(false, deadline);
      if (message.method === 'tools/list' && !handshake.ready) {
        if (handshake.start === undefined) return refuse();
        await renew(true, deadline);
      }
      let sent = message;
      if (continued && paging.pages) {
        if (paging.fresh === undefined) ({ cursor: paging.fresh, missed: paging.missed } = await refresh(deadline));
        // The new session has fewer pages: the one asked for lists only what agy missed of those before it.
        if (paging.fresh === undefined) result = { jsonrpc: '2.0', id: message.id, result: { tools: [] } };
        else sent = { ...message, params: { ...message.params, cursor: paging.fresh } };
      }
      result ??= await exchange(sent, sent === message ? line : JSON.stringify(sent), deadline);
      // The protocol header is there only once the session's start has been accepted.
      if (notice) handshake.ready = headers['mcp-protocol-version'] !== undefined;
      if (continued && !result.error && Array.isArray(result.result?.tools)) {
        const names = new Set(result.result.tools.map(tool => tool.name));
        result.result.tools.push(...paging.missed.filter(tool => !names.has(tool.name)));
        paging.missed = [];
        paging.pages++;
        paging.last = paging.fresh = result.result.nextCursor;
      }
    } catch (error) {
      // A tool call that fails is refused alone: the session agy listed its tools in stays whole for the calls after it.
      if (error.passing && retried || notice) handshake.ready = false;
      if (!error.passing || !retried || deadline.aborted) return refuse();
      await delay(wait, undefined, { signal: deadline }).catch(() => {});
      if (deadline.aborted) return refuse();
      continue;
    }
    return result && deliver(message, result);
  }
}

// agy's handshake made again, for a new session: its `initialize` (whose answer agy already has) and, with `notice`, the notice.
async function renew(notice, signal) {
  handshake.ready = false;
  Object.assign(paging, { fresh: undefined, missed: [] });
  const started = await exchange(JSON.parse(handshake.start), handshake.start, signal);
  if (started.error) throw new Error('主控 MCP 初始化失败');
  if (!notice) return;
  await exchange(JSON.parse(NOTICE), NOTICE, signal);
  handshake.ready = true;
}

// The cursor, in the session now, of the page after those agy has been given (none if the session has no more pages): they are listed
// again from the first. As their bounds may have moved, the tools they list that agy has not been given are what it `missed`.
async function refresh(signal) {
  const missed = new Map();
  let cursor;
  for (let page = 0; page < paging.pages; page++) {
    const ask = { jsonrpc: '2.0', id: 'coda-page-' + page, method: 'tools/list', params: cursor === undefined ? {} : { cursor } };
    const listed = await exchange(ask, JSON.stringify(ask), signal);
    if (listed.error || !Array.isArray(listed.result?.tools)) throw new Error('主控 MCP 工具列表无效');
    for (const tool of listed.result.tools) if (!paging.given.has(tool.name)) missed.set(tool.name, tool);
    cursor = listed.result.nextCursor;
    if (typeof cursor !== 'string' || !cursor) { cursor = undefined; break; }
  }
  return { cursor, missed: [...missed.values()] };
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
    if (!response.ok) throw new Error('主控 MCP 当前不可用');
    if (session) headers['mcp-session-id'] = session;
    return;
  }
  if (!response.ok) throw new Error('主控 MCP 当前不可用');
  let result;
  // An answer cut short may pass; a whole one that is no answer to the request will not.
  try {
    result = response.headers.get('content-type')?.includes('text/event-stream')
      ? text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5))).find(value => value?.id === message.id)
      : JSON.parse(text);
  } catch (cause) { throw passing(cause); }
  if (!result || result.id !== message.id) throw new Error('主控 MCP 未确认工具请求');
  if (message.method === 'initialize' && !result.error && !(isObject(result.result) && result.result.protocolVersion && typeof result.result.protocolVersion === 'string'))
    throw new Error('主控 MCP 初始化应答无效');
  if (!result.error && isObject(result.result)) {
    if (session) headers['mcp-session-id'] = session;
    if (message.method === 'initialize') {
      headers['mcp-protocol-version'] = result.result.protocolVersion;
      delete result.result.instructions;
    }
  }
  if (message.method === 'tools/list' && Array.isArray(result.result?.tools))
    result.result.tools = result.result.tools.filter(tool => tool && typeof tool.name === 'string' && allowed.includes(tool.name));
  return result;
}

async function deliver(message, result) {
  // What agy has been given of the tools is what the lending runtime counts, so it is told only once the answer is out. Failing to tell
  // changes nothing of what was written.
  if (await emit(result) && message.method === 'tools/list' && !result.error && Array.isArray(result.result?.tools)) {
    for (const tool of result.result.tools) paging.given.add(tool.name);
    // The list is whole only on a page with no next cursor: one before it is not its end, however many tools it has.
    const cursor = result.result.nextCursor;
    await tell(result.result.tools, !(typeof cursor === 'string' && cursor.length > 0));
  }
}

async function tell(tools, done) {
  try {
    const reply = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, redirect: 'error',
      body: JSON.stringify({ delivered: tools.map(tool => tool.name), done }), signal: AbortSignal.timeout(BUDGET) });
    await reply.body?.cancel();
  } catch { /* not told */ }
}
