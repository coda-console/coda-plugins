import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { json, loopback, readJson, sse } from './sealed-http.mjs';
import { services } from './sealed-mcp.mjs';

const MODELS = {
  'sealed-responses': { api: 'openai-responses', model: 'coda-sealed-responses' },
  'sealed-messages': { api: 'anthropic-messages', model: 'coda-sealed-messages' },
};
export const META_TOOLS = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'list_resources', 'read_resource', 'manage_task']);

export const modelIsFixture = value => Object.entries(MODELS).some(([ref, { model }]) => value === model || value === `${ref}/${model}`);

const aliases = [...services, 'controller'].flatMap(name => [name, name.replaceAll('-', '_')]);
export function toolName(name) {
  name = name.replace(/^mcp_(?:coda[-_]fixture|workspace|coda)_/, '');
  const service = aliases.find(alias => name.startsWith(`mcp__${alias}__`));
  if (service) name = name.slice(`mcp__${service}__`.length);
  return name.replace(/^workspace__/, '');
}

export function declarations(body) {
  function unpack(tools, namespace) {
    return (tools ?? []).flatMap(tool => tool.type === 'namespace'
      ? unpack(tool.tools, tool.name)
      : [{ name: tool.name ?? tool.type, namespace, description: tool.description,
        schema: tool.parameters ?? tool.parametersJsonSchema ?? tool.input_schema, type: tool.type }]);
  }
  return [
    ...unpack(body.tools?.flatMap(group => group.functionDeclarations ?? [group])),
    ...(Array.isArray(body.input) ? body.input.flatMap(item => [...unpack(item.tools), ...unpack(item.additional_tools)]) : []),
  ];
}

export const rawName = tool => tool.namespace ? `${tool.namespace}.${tool.name}` : tool.name;

function responses(res, body, id, call) {
  const item = call ? { type: 'function_call', id: 'fc_' + id, call_id: id, status: 'completed',
    name: call.name, namespace: call.namespace, arguments: JSON.stringify(call.args) }
    : { type: 'message', id: 'msg_' + id, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'Fixture done', annotations: [] }] };
  const response = { id: 'resp_' + id, model: body.model, status: 'completed', output: [item],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
  if (body.stream === false) return json(res, response);
  return sse(res, [
    { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
    { type: 'response.output_item.added', item, output_index: 0 },
    { type: 'response.output_item.done', item, output_index: 0 },
    { type: 'response.completed', response },
  ]);
}

function sendGemini(res, call) {
  const part = call ? { functionCall: { name: call.name, args: call.args } } : { text: 'Fixture done' };
  const body = { candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
  res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(body) + '\n\n');
}

function messages(res, body, id, call) {
  const type = call ? 'tool_use' : 'text';
  const content = call ? { type, id, name: call.name, input: call.args } : { type, text: 'Fixture done' };
  const stop_reason = call ? 'tool_use' : 'end_turn', usage = { input_tokens: 10, output_tokens: 5 };
  const message = { type: 'message', id: 'msg_' + id, role: 'assistant', model: body.model, content: [content],
    stop_reason, stop_sequence: null, usage };
  if (!body.stream) return json(res, message);
  return sse(res, [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: call ? { ...content, input: {} } : { type, text: '' } },
    { type: 'content_block_delta', index: 0, delta: call
      ? { type: 'input_json_delta', partial_json: JSON.stringify(call.args) } : { type: 'text_delta', text: content.text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]);
}

export function blocks(value, types) {
  if (Array.isArray(value)) return value.flatMap(item => blocks(item, types));
  if (!value || typeof value !== 'object') return [];
  if (types.includes(value.type)) return [value];
  return Object.values(value).flatMap(item => blocks(item, types));
}

export function outputFor({ body, api }, id) {
  if (api === 'gemini') return body.contents.flatMap(item => item.parts).findLast(part => part.functionResponse?.name === id);
  return api === 'responses'
    ? (Array.isArray(body.input) ? body.input.find(item => item.type === 'function_call_output' && item.call_id === id) : undefined)
    : blocks(body.messages, ['tool_result']).find(item => item.tool_use_id === id);
}

export function hasImage(value, data) {
  if (!value || typeof value !== 'object') return false;
  return (value.inlineData?.mimeType === 'image/png' && value.inlineData.data === data)
    || (['input_image', 'image'].includes(value.type) && (value.image_url === `data:image/png;base64,${data}`
      || (value.source?.media_type === 'image/png' && value.source.data === data)
      || (value.mimeType === 'image/png' && value.data === data)))
    || Object.values(value).some(item => hasImage(item, data));
}

export function hasInstructions({ body, api }, marker) {
  const system = api === 'responses' ? [body.instructions, ...(Array.isArray(body.input)
    ? body.input.filter(item => ['developer', 'system'].includes(item.role)).map(item => item.content) : [])] : body.system ?? body.systemInstruction?.parts;
  return [system].flat(Infinity).some(part => (typeof part === 'string' ? part : part?.text)?.includes(marker));
}

// `modalities` is what `/models` declares as `input_modalities` (none when undefined).
// `arrivals` has one entry for each request the model route is asked for, made as it arrives, before its body is read: what `listed()`
// (the tool lists the named service had answered) was by then.
export async function modelFixture(env, settings, properties, directory, listed, business = false, modalities = undefined) {
  const requests = [], arrivals = [], ids = new Map();
  let phase;
  const server = await loopback(async (req, res, path) => {
    const [, , ref, version, endpoint] = path.split('/');
    const model = Object.hasOwn(MODELS, ref) ? MODELS[ref].model : null;
    const gemini = /\/models\/([^/:]+):streamGenerateContent$/.exec(path);
    if (!gemini && (!model || version !== 'v1')) return res.writeHead(404).end();
    if (req.method === 'GET' && endpoint === 'models') return json(res, { data: [{ id: model, type: 'model', display_name: model, input_modalities: modalities }], has_more: false });
    const api = gemini ? 'gemini' : ref === 'sealed-responses' ? 'responses' : 'messages';
    if (req.method !== 'POST' || !gemini && endpoint !== api) return res.writeHead(404).end();
    arrivals.push(listed());
    const body = await readJson(req);
    if (api === 'messages' && !body.tools?.length && !JSON.stringify(body.system ?? '').includes('Coda sealed instructions')) {
      return messages(res, body, 'aux');
    }
    if (gemini && !body.tools?.length) return sendGemini(res);
    const request = { body, api, expectedModel: gemini ? gemini[1] : model, tools: declarations(body) };
    // Check wire names, including namespace-qualified names, before any provider prefix is removed.
    if (business) for (const tool of request.tools) {
      if (/workspace__|mcp__workspace[._]|mcp_workspace_/.test(rawName(tool)))
        server.errors.push('纯业务会话声明了 workspace 工具 ' + rawName(tool));
    }
    requests.push(request);
    if (!phase) throw new Error('模型在 session/prompt 之外收到请求');
    phase.requests.push(request);
    if (phase.hold) {
      const { closed, entered } = phase.hold;
      res.once('close', closed.resolve);
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      entered.resolve();
      return;
    }
    const id = 'sealed_' + requests.length;
    let call;
    if (phase.tool && !phase.id) {
      const tool = request.tools.find(tool => toolName(tool.name) === phase.tool) ?? ids.get(phase.tool);
      if (!tool) throw new Error(`模型从未收到 ${phase.tool} 的声明`);
      ids.set(phase.tool, tool);
      phase.id = id;
      call = { name: tool.name, namespace: tool.namespace, args: { key: phase.tool } };
    }
    if (gemini) {
      if (call) { phase.id = call.name; call.args.toolSummary = 'Fixture lookup'; }
      return sendGemini(res, call);
    }
    (api === 'responses' ? responses : messages)(res, body, id, call);
  });
  const keyFile = join(directory, 'model-key');
  writeFileSync(keyFile, 'sealed-fixture-key', { mode: 0o600 });
  env.CODA_MODEL_PROVIDERS = JSON.stringify(Object.fromEntries(Object.entries(MODELS).map(([ref, { api }]) =>
    [ref, { api, url: `${server.url}/model/${ref}/v1`, keyFile, title: ref }])));
  const selections = { ...settings };
  for (const [name, { type, items, additionalProperties }] of Object.entries(properties)) {
    const row = type === 'object' && additionalProperties?.properties;
    const source = row ? row.source : items;
    if (source?.format !== 'coda-model-provider') continue;
    const refs = Object.keys(MODELS).filter(ref => source.modelApis?.includes(MODELS[ref].api) ?? true);
    // List sealed-messages first for Pi, whose Messages requests carry the literal system prompt in body.system.
    selections[name] = row ? Object.fromEntries(refs.sort().map(ref => [ref, { source: ref, ...(row.vision && { vision: true }) }])) : refs;
  }
  env.CODA_PLUGIN_SETTINGS = JSON.stringify(selections);
  return { ...server, requests, arrivals, begin(tool, hold) { return phase = { requests: [], tool, hold }; }, end() { phase = undefined; } };
}
