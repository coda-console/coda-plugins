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
  const service = aliases.find(alias => name.startsWith(`mcp__${alias}__`));
  if (service) name = name.slice(`mcp__${service}__`.length);
  return name.replace(/^workspace__/, '');
}

export function declarations(body) {
  function unpack(tools, namespace) {
    return (tools ?? []).flatMap(tool => tool.type === 'namespace'
      ? unpack(tool.tools, tool.name)
      : [{ name: tool.name ?? tool.type, namespace, description: tool.description,
        schema: tool.parameters ?? tool.input_schema, type: tool.type }]);
  }
  return [
    ...unpack(body.tools),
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
  return api === 'responses'
    ? (Array.isArray(body.input) ? body.input.find(item => item.type === 'function_call_output' && item.call_id === id) : undefined)
    : blocks(body.messages, ['tool_result']).find(item => item.tool_use_id === id);
}

export function hasImage(value, data) {
  return blocks(value, ['input_image', 'image']).some(block => block.image_url === `data:image/png;base64,${data}`
    || (block.source?.media_type === 'image/png' && block.source.data === data)
    || (block.mimeType === 'image/png' && block.data === data));
}

export function hasInstructions({ body, api }, marker) {
  const system = api === 'responses' ? [body.instructions, ...(Array.isArray(body.input)
    ? body.input.filter(item => ['developer', 'system'].includes(item.role)).map(item => item.content) : [])] : body.system;
  return [system].flat(Infinity).some(part => (typeof part === 'string' ? part : part?.text)?.includes(marker));
}

// `arrivals` has one entry for each request the model route is asked for, made as it arrives, before its body is read: what `listed()`
// (the tool lists the named service had answered) was by then.
export async function modelFixture(env, settings, properties, directory, listed) {
  const requests = [], arrivals = [], ids = new Map();
  let phase;
  const server = await loopback(async (req, res, path) => {
    const [, , ref, version, endpoint] = path.split('/');
    const model = Object.hasOwn(MODELS, ref) ? MODELS[ref].model : null;
    if (!model || version !== 'v1') return res.writeHead(404).end();
    if (req.method === 'GET' && endpoint === 'models') return json(res, { data: [{ id: model, type: 'model', display_name: model }], has_more: false });
    const api = ref === 'sealed-responses' ? 'responses' : 'messages';
    if (req.method !== 'POST' || endpoint !== api) return res.writeHead(404).end();
    arrivals.push(listed());
    const body = await readJson(req);
    const request = { body, api, expectedModel: model, tools: declarations(body) };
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
    (api === 'responses' ? responses : messages)(res, body, id, call);
  });
  const keyFile = join(directory, 'model-key');
  writeFileSync(keyFile, 'sealed-fixture-key', { mode: 0o600 });
  env.CODA_MODEL_PROVIDERS = JSON.stringify(Object.fromEntries(Object.entries(MODELS).map(([ref, { api }]) =>
    [ref, { api, url: `${server.url}/model/${ref}/v1`, keyFile, title: ref }])));
  const selections = Object.entries(properties).filter(([, { items }]) => items?.format === 'coda-model-provider')
    .map(([name, { items }]) => [name, Object.keys(MODELS).filter(ref => items.modelApis?.includes(MODELS[ref].api) ?? true)]);
  env.CODA_PLUGIN_SETTINGS = JSON.stringify({ ...settings, ...Object.fromEntries(selections) });
  return { ...server, requests, arrivals, begin(tool, hold) { return phase = { requests: [], tool, hold }; }, end() { phase = undefined; } };
}
