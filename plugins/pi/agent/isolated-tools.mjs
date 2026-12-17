import { randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const baseline = 'Use only the tools provided in this session when needed to answer the user.';
const builtin = ['read', 'bash', 'powershell', 'edit', 'write', 'grep', 'find', 'ls'];
const transientStatuses = new Set([502, 503, 504]);

function transportFailure(error) {
  throw Object.assign(error, { transport: true });
}

async function send(route, method, params, signal, id) {
  const response = await fetch(route.url, {
    method: 'POST', headers: route.headers, signal,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  }).catch(transportFailure);
  if (!response.ok) throw Object.assign(new Error(`MCP ${method} HTTP ${response.status}`), { status: response.status });
  if (id === undefined) return;
  const body = await response.text().catch(transportFailure);
  const message = JSON.parse(body);
  if (!message || typeof message !== 'object') throw new Error(`MCP ${method} 响应无效`);
  if (message.error) throw new Error(message.error.message);
  if (message.id !== id) throw new Error('MCP 响应 ID 不匹配');
  if (!message.result) throw new Error('MCP 响应缺少结果');
  if (method === 'initialize') {
    const session = response.headers.get('mcp-session-id');
    if (session) route.headers['mcp-session-id'] = session;
    route.headers['mcp-protocol-version'] = message.result.protocolVersion;
  }
  return message.result;
}

export function initializeProvider(root, name, params) {
  const route = { url: root.replace(/\/$/, '') + '/' + name, headers: { 'content-type': 'application/json' } };
  return send(route, 'initialize', params, AbortSignal.timeout(5000), randomUUID());
}

async function discover(url, signal) {
  const route = { url, headers: { 'content-type': 'application/json' } };
  // Only discovery is retryable. A failed tools/call may already have taken effect.
  async function request(method, params) {
    for (let wait = 100; ; wait *= 2) {
      try {
        return await send(route, method, params, signal, method === 'notifications/initialized' ? undefined : randomUUID());
      } catch (error) {
        if (error.name === 'TimeoutError' || (!error.transport && !transientStatuses.has(error.status))) throw error;
        await delay(wait, undefined, { signal });
      }
    }
  }
  await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'session', version: '1' } });
  await request('notifications/initialized', {});
  const tools = [];
  let cursor;
  do {
    const page = await request('tools/list', { cursor });
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return { route, tools };
}

export async function discoverTools(root, names) {
  if (!Array.isArray(names)) throw new Error('无效的 MCP 服务列表');
  const servers = [...new Set(names)];
  if (servers.some(name => typeof name !== 'string' || !/^[\w-]{1,64}$/.test(name) || name === 'controller'))
    throw new Error('无效的 MCP 服务名');
  const budget = Number.parseInt(process.env.CODA_MCP_RETRY_BUDGET_MS, 10);
  const signal = AbortSignal.timeout(budget >= 0 ? budget : 5000);
  const groups = await Promise.all(servers.map(name => discover(root.replace(/\/$/, '') + '/' + name, signal))).catch(error => {
    if (error.name !== 'TimeoutError' && !(signal.aborted && error.name === 'AbortError')) throw error;
    throw Object.assign(error, { data: { code: 'service_unavailable', effects: 'none' } });
  });
  const seen = new Set(builtin);
  for (const { tools } of groups) for (const { name } of tools) {
    if (typeof name !== 'string' || !/^[\w][\w.-]*$/.test(name) || seen.has(name)) throw new Error('工具名无效或冲突');
    seen.add(name);
  }
  return groups;
}

async function call(route, name, args, signal) {
  const id = randomUUID();
  const cancel = () => send(route, 'notifications/cancelled', { requestId: id }, AbortSignal.timeout(2000)).catch(() => {});
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const result = await send(route, 'tools/call', { name, arguments: args }, signal, id);
    const content = result.content.flatMap(block => {
      if (block.type === 'text') return [{ type: 'text', text: block.text }];
      if (block.type === 'image') return [{ type: 'image', mimeType: block.mimeType, data: block.data }];
      return [];
    });
    return { content, details: {}, ...(result.isError === true && { isError: true }) };
  } catch (error) {
    return { content: [{ type: 'text', text: error.message }], details: {}, isError: true };
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

export default function isolatedTools(pi) {
  const file = process.env.PI_SESSION_TOOLS;
  const { groups, systemPrompt, context } = JSON.parse(readFileSync(file, 'utf8'));
  pi.on('before_agent_start', () => ({ systemPrompt: [systemPrompt || baseline, context].filter(Boolean).join('\n\n') }));
  for (const { route, tools } of groups) for (const { name, description, inputSchema } of tools) {
    pi.registerTool({
      name, label: name, description: description ?? name, parameters: inputSchema,
      execute: (_id, args, signal) => call(route, name, args, signal),
    });
  }
  // Pi can continue after a broken extension. Acknowledge installation before accepting a turn.
  unlinkSync(file);
}
