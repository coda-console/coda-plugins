// Legacy bridges have no negotiated root flag. Probe the whole list through the retrying router.
export async function workspaceOffered(url, signal) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const send = async (id, method, params) => {
    const response = await fetch(url, { method: 'POST', headers, signal, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
    if (response.status === 202 && id === undefined) return;
    if (response.status !== 200) throw new Error('MCP unavailable');
    const session = response.headers.get('mcp-session-id');
    if (session) headers['mcp-session-id'] = session;
    const body = await response.text();
    const answer = body.trimStart().startsWith('{') ? JSON.parse(body) : body.split('\n').filter(line => line.startsWith('data:'))
      .map(line => JSON.parse(line.slice(5))).find(value => value.id === id);
    if (answer?.jsonrpc !== '2.0' || answer.id !== id || ('error' in answer && 'result' in answer)) throw new Error('Invalid MCP reply');
    if (answer.error) throw Object.assign(new Error('MCP error'), { refused: answer.error.code === -32601 });
    return answer.result;
  };
  try {
    const init = await send(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'coda', version: '1' } });
    if (typeof init?.protocolVersion !== 'string' || !init.protocolVersion) throw new Error('Invalid MCP version');
    headers['mcp-protocol-version'] = init.protocolVersion;
    await send(undefined, 'notifications/initialized', {});
    let cursor, found = false;
    for (let page = 0; page < 8; page++) {
      const list = await send(2 + page, 'tools/list', cursor ? { cursor } : {});
      if (!Array.isArray(list?.tools)) throw new Error('Invalid MCP list');
      for (const tool of list.tools) {
        if (typeof tool?.name !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(tool.name)) throw new Error('Invalid MCP tool');
        if (tool.name.startsWith('workspace__')) found = true;
      }
      cursor = list.nextCursor;
      if (cursor == null || cursor === '') return found;
      if (typeof cursor !== 'string') break;
    }
    throw new Error('Incomplete MCP list');
  } catch (error) {
    if (error.refused) return false;
    throw error;
  }
}
