// A loopback Responses server for the locked native CLI. Keep the raw JSON bodies
// so assertions see both tool layouts and follow-up requests after tool execution.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { zstdDecompressSync } from 'node:zlib';

// `answers`: what other paths answer (ChatGPT's backend and sign-in, for a CLI signed in to an account), or a function that gives
// it as it is asked; what is posted to them is kept as `text`. A model request `refuse` says yes to is answered 401, as one whose
// access token was rejected. `seen` keeps the method, path and authorization of every request, whatever it is.
export async function fakeResponses(t, models, selectTool = () => undefined, answers = {}, refuse = () => false) {
  const requests = [], seen = [];
  const server = createServer(async (req, res) => {
    seen.push({ method: req.method, path: req.url, authorization: req.headers.authorization });
    if (req.method === 'GET' && req.url === '/v1/models') return res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ data: models.map(id => ({ id })) }));
    if (Object.hasOwn(answers, req.url)) {
      const text = await new Response(req).text();
      if (req.method === 'POST') requests.push({ path: req.url, text });
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(typeof answers[req.url] === 'function' ? answers[req.url]() : answers[req.url]));
    }
    if (req.method !== 'POST') return res.writeHead(404).end();

    // Signed in to an account, the CLI compresses what it sends.
    const raw = Buffer.from(await new Response(req).arrayBuffer());
    const body = JSON.parse(req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(raw) : raw);
    requests.push({ path: req.url, authorization: req.headers.authorization, body });
    if (req.url !== '/v1/responses') return res.writeHead(404).end();
    if (refuse(requests.at(-1))) return res.writeHead(401, { 'content-type': 'application/json' })
      .end(JSON.stringify({ error: { message: 'Your access token was rejected', type: 'invalid_request_error', code: 'token_expired' } }));
    const id = requests.length;
    const call = selectTool(body);
    const item = call ? { type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id,
      status: 'completed', ...call, arguments: JSON.stringify(call.arguments) }
      : { id: 'msg_' + id, type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'Codex ran', annotations: [] }] };
    const response = { id: 'resp_' + id, model: body.model, status: 'completed', output: [item],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
    const events = [
      { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
      { type: 'response.output_item.added', item, output_index: 0 },
      ...call ? [] : [{ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text }],
      { type: 'response.output_item.done', item, output_index: 0 },
      { type: 'response.completed', response },
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' })
      .end(events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join(''));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { url: 'http://127.0.0.1:' + server.address().port + '/v1', requests, seen, server };
}

function declarations(tools, path, namespace = '') {
  return tools.flatMap((tool, index) => {
    const at = path + '[' + index + ']';
    if (tool.type === 'namespace' && !namespace) {
      return [{ path: at, name: 'namespace:' + tool.name }, ...declarations(tool.tools, at + '.tools', tool.name)];
    }
    const prefix = namespace && tool.type === 'function' ? namespace + '.' : tool.type + ':';
    return [{ path: at, name: prefix + (tool.name ?? tool.type) }];
  });
}

export function requestTools(body) {
  return [
    ...declarations(body.tools ?? [], 'tools'),
    ...body.input.flatMap((item, index) => [
      ...declarations(item.tools ?? [], 'input[' + index + '].tools'),
      ...declarations(item.additional_tools ?? [], 'input[' + index + '].additional_tools'),
    ]),
  ];
}

export function assertModelTools(requests, expected) {
  assert.ok(requests.length, 'expected at least one native Responses request');
  for (const { path, body } of requests) {
    assert.equal(path, '/v1/responses');
    const tools = requestTools(body);
    const unexpected = tools.filter(tool => !expected.includes(tool.name));
    assert.equal(unexpected.length, 0, unexpected.map(tool => 'unexpected ' + tool.name + ' at ' + tool.path).join(', '));
    assert.deepEqual([...new Set(tools.map(tool => tool.name))].sort(), [...expected].sort());
  }
}

export function captureEvidence(t, phase, requests) {
  t.diagnostic(JSON.stringify({ phase, count: requests.length, requests: requests.map(({ path, body }) =>
    ({ path, model: body.model, tools: requestTools(body) })) }));
}
