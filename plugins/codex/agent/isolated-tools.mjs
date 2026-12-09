import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

// The project machine may grow the `workspace__` tools of its workspace service between a session and its resume: new tools, and
// optional parameters on the ones saved (its description may be reworded). Everything else, including every named MCP service
// whatever its tool names, must be what was saved, so nothing is revoked or narrowed.
const growsWorkspace = (server, tool) => server === 'workspace' && tool.name.startsWith('workspace__');
function sameTool(saved, now, server) {
  if (!growsWorkspace(server, saved)) return isDeepStrictEqual(saved, now);
  const { description: _, inputSchema: before = {}, ...rest } = saved, { description: __, inputSchema: after = {}, ...current } = now;
  const { properties: oldProperties = {}, required: oldRequired = [], ...oldSchema } = before;
  const { properties: newProperties = {}, required: newRequired = [], ...newSchema } = after;
  return isDeepStrictEqual(rest, current) && isDeepStrictEqual(oldSchema, newSchema)
    && isDeepStrictEqual([...oldRequired].sort(), [...newRequired].sort())
    && Object.entries(oldProperties).every(([name, schema]) => isDeepStrictEqual(schema, newProperties[name]));
}
const byName = list => new Map(list.map(item => [item.name, item]));
function resumable(saved, specs) {
  const now = byName(specs), before = byName(saved);
  return [...before.keys()].every(name => now.has(name)) && specs.every(spec => {
    const old = before.get(spec.name), was = byName(old?.tools ?? []), has = byName(spec.tools);
    return (!old || isDeepStrictEqual({ ...old, tools: 0 }, { ...spec, tools: 0 }))
      && [...was.keys()].every(name => has.has(name))
      && spec.tools.every(tool => was.has(tool.name) ? sameTool(was.get(tool.name), tool, spec.description) : growsWorkspace(spec.description, tool));
  });
}

// Native MCP registration in 0.172.0 also exposes resource tools. Register the negotiated
// tool schemas through app-server's dynamic tool API and leave its MCP registry empty. A thread's calls are always checked
// against the tools granted as it last opened or resumed; `refuseChanged` also refuses a resume whose grant no longer
// holds what was saved.
export function reverseTools(root, router, { refuseChanged = true } = {}) {
  const registered = new Map();
  const manifests = join(root, 'tool-manifests');
  mkdirSync(manifests, { recursive: true, mode: 0o700 });

  async function discover(server, signal) {
    const url = router + server, headers = { 'content-type': 'application/json' };
    async function send(method, params, signal) {
      const id = method === 'notifications/initialized' ? undefined : randomUUID();
      const response = await fetch(url, { method: 'POST', headers, signal,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
      if (response.status === 202 && id === undefined) return;
      if (!response.ok) throw new Error('反向 MCP 请求失败');
      const message = await response.json();
      if (message.id !== id || !message.result) throw new Error('反向 MCP 请求没有结果');
      return { value: message.result, session: response.headers.get('mcp-session-id') };
    }
    const { value, session } = await send('initialize', { protocolVersion: '2025-03-26', capabilities: {},
      clientInfo: { name: 'coda-isolated-codex', version: '1' } }, signal);
    if (session) headers['mcp-session-id'] = session;
    headers['mcp-protocol-version'] = value.protocolVersion;
    await send('notifications/initialized', {}, signal);
    const tools = [];
    let cursor;
    for (let page = 0; page < 8; page++) {
      const { value } = await send('tools/list', cursor ? { cursor } : {}, signal);
      for (const { name, description, inputSchema } of value.tools) {
        if (typeof name !== 'string' || !/^[0-9A-Za-z_-]{1,128}$/.test(name)) continue;
        tools.push({ spec: { type: 'function', name, description: description ?? '', inputSchema }, send });
      }
      cursor = value.nextCursor;
      if (!cursor) return tools;
    }
    throw new Error('反向 MCP 工具列表分页超过限制');
  }

  async function prepare() {
    const signal = AbortSignal.timeout(10_000);
    const names = await (await fetch(router, { signal })).json();
    names.sort();
    const servers = [];
    for (let i = 0; i < names.length; i += 8) {
      servers.push(...await Promise.all(names.slice(i, i + 8).map(async server => ({ server, tools: await discover(server, signal) }))));
    }
    const calls = new Map(), specs = [];
    for (const { server, tools } of servers) {
      if (!tools.length) continue;
      const namespace = server.length <= 59 ? 'coda_' + server : 'codaLong_' + createHash('sha256').update(server).digest('hex').slice(0, 32);
      const sorted = tools.sort((a, b) => a.spec.name.localeCompare(b.spec.name));
      specs.push({ type: 'namespace', name: namespace, description: server, tools: sorted.map(tool => tool.spec) });
      for (const { spec, send } of sorted) calls.set(JSON.stringify([namespace, spec.name]), send);
    }
    return { specs, calls };
  }

  return {
    async thread(params, resume, request) {
      const { specs, calls } = await prepare();
      if (resume && refuseChanged) {
        // The CLI restores the dynamic schemas from its transcript on resume. Require the same
        // negotiated contract before reopening so revoked tools cannot reappear from that transcript.
        const saved = JSON.parse(readFileSync(join(manifests, params.threadId + '.json'), 'utf8'));
        if (!resumable(saved, specs)) throw new Error('反向 MCP 工具列表已变更，无法恢复隔离会话');
      }
      const result = await request(resume ? params : { ...params, dynamicTools: specs });
      if (!resume) writeFileSync(join(manifests, result.thread.id + '.json'), JSON.stringify(specs), { mode: 0o600 });
      registered.set(result.thread.id, calls);
      return result;
    },
    async call({ threadId, namespace, tool, arguments: args }, token) {
      const send = registered.get(threadId)?.get(JSON.stringify([namespace, tool]));
      if (!send) return { success: false, contentItems: [{ type: 'inputText', text: '工具未协商' }] };
      const abort = new AbortController();
      const subscription = token.onCancellationRequested(() => abort.abort());
      try {
        if (token.isCancellationRequested) abort.abort();
        const { value } = await send('tools/call', { name: tool, arguments: args }, abort.signal);
        const contentItems = (value.content ?? []).map(item => {
          if (item.type === 'image') return { type: 'inputImage', imageUrl: `data:${item.mimeType};base64,${item.data}` };
          if (item.type === 'audio') return { type: 'inputAudio', audioUrl: `data:${item.mimeType};base64,${item.data}` };
          return { type: 'inputText', text: item.type === 'text' ? item.text : JSON.stringify(item) };
        });
        if (value.structuredContent !== undefined) contentItems.push({ type: 'inputText', text: JSON.stringify(value.structuredContent) });
        return { success: !value.isError, contentItems };
      } catch {
        return { success: false, contentItems: [{ type: 'inputText', text: '反向 MCP 请求失败或已取消' }] };
      } finally { subscription.dispose(); }
    },
  };
}
