import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { toolName } from '../../scripts/lib/plugin-runtime/sealed-model.mjs';

// `catalog`, if `no-model`, hides the fixture model as the `no-model` scenario does, whatever the scenario.
const [scenario, catalog] = process.argv.slice(2);
const env = process.env, packaged = env.CODA_AGENT_POLICY === 'packaged';
const side = packaged ? 'packaged' : 'isolated';
const root = packaged ? env.CODA_SESSION_TMP : env.CODA_ISOLATED_DIR;
const { cwd } = process;
const api = packaged ? 'responses' : 'messages';
const ref = 'sealed-' + api, model = 'coda-sealed-' + api;
const value = packaged ? `${ref}/${model}` : model;
const { url, keyFile } = JSON.parse(env.CODA_MODEL_PROVIDERS)[ref];
assert.deepEqual(JSON.parse(env.CODA_PLUGIN_SETTINGS)['fixture.modelProviders'], ['sealed-responses', 'sealed-messages']);
assert.equal(readFileSync(keyFile, 'utf8'), 'sealed-fixture-key');
assert.equal(env.OPENAI_API_KEY, undefined);
assert.equal(env.RUNTIME_TEST_SECRET, undefined);
assert.equal(JSON.parse(env.CODA_TOOLS).node, process.execPath);
assert.ok(root);
assert.ok(!packaged || env.CODA_THREAD_ID);
const paths = [cwd(), root, ...['HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'TMPDIR',
  'CODA_PLUGIN_STATE'].map(name => env[name])];
assert.equal(new Set(paths).size, paths.length);
appendFileSync(join(env.CODA_PLUGIN_PATH, 'observed.jsonl'), JSON.stringify({ side, paths, pid: process.pid }) + '\n');

const callbacks = new Map(), children = [];
const wire = payload => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n');
const reply = (id, result) => wire({ id, result });
const fail = (id, code, message, data) => wire({ id, error: { code, message, data } });
let sessionId, instructions, recovering, toolMap, offered, mode = 'manual', selected = false, pending, unavailable, deferred;
const options = () => [
  { id: 'model', name: 'model', type: 'select', category: 'model', currentValue: value,
    options: scenario === 'no-model' || catalog === 'no-model' ? [{ value: 'proprietary', name: 'proprietary' }] : packaged
      ? [{ group: ref, name: ref, options: [{ value, name: model }] }] : [{ value, name: model }] },
  ...packaged ? [{ id: 'mode', name: 'mode', type: 'select', category: 'mode', currentValue: mode,
    options: ['manual', 'full'].map(value => ({ value, name: value })) }] : [],
];
const file = join(root, 'session.json');

function stdio({ command, args, env: supplied }) {
  const child = spawn(command, args, { env: { ...env, ...Object.fromEntries(supplied.map(({ name, value }) => [name, value])) },
    stdio: ['pipe', 'pipe', 'inherit'] });
  children.push(child);
  const replies = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    const response = JSON.parse(line);
    replies.get(response.id)?.(response);
    replies.delete(response.id);
  });
  return message => {
    child.stdin.write(JSON.stringify(message) + '\n');
    return message.id === undefined ? undefined : new Promise(resolve => replies.set(message.id, resolve));
  };
}

// The startup requests of an HTTP service change nothing on the project machine: a 503 or a broken link is tried again for the budget
// (the checker shortens it while a service stays down). A tool call is not: it may have run.
const STARTUP = new Set(['initialize', 'notifications/initialized', 'tools/list']);
async function post(endpoint, name, message) {
  const budget = AbortSignal.timeout(Number(env.CODA_MCP_RETRY_BUDGET_MS ?? 5000));
  for (let wait = 50; ; wait *= 2) {
    const response = await fetch(endpoint, { method: 'POST', body: JSON.stringify(message), signal: budget }).catch(() => null);
    if (response && response.status !== 503) return response.status === 202 ? undefined : response.json();
    await response?.body?.cancel();
    if (!STARTUP.has(message.method) || budget.aborted) throw Object.assign(new Error(`MCP 服务 ${name} 暂不可用`), { unavailable: true });
    await delay(wait, undefined, { signal: budget }).catch(() => {});
  }
}

async function discover(params) {
  const servers = packaged ? params.mcpServers : params._meta.coda.friendMcpNames.map(name => ({ name }));
  if (!packaged) {
    assert.deepEqual(params._meta.coda.friendMcpNames, offered);
    const available = await fetch(env.CODA_ISOLATED_MCP).then(response => response.json());
    assert.deepEqual(available, servers.map(server => server.name));
  }
  toolMap = new Map();
  unavailable = undefined;
  for (const server of servers) {
    const alias = server.name.replaceAll('-', '_');
    const endpoint = env.CODA_ISOLATED_MCP + (server.name === 'workspace' ? '' : '/' + alias);
    const send = packaged ? stdio(server) : message => post(endpoint, server.name, message);
    async function rpc(method, params) {
      const id = method.startsWith('notifications/') ? undefined : randomUUID();
      const response = await send({ jsonrpc: '2.0', id, method, params });
      if (id !== undefined) assert.equal(response.id, id);
      return response;
    }
    try {
      await rpc('initialize', { protocolVersion: '2025-03-26' });
      await rpc('notifications/initialized');
      await rpc('ping');
      const { result: { tools } } = await rpc('tools/list');
      const namespace = 'mcp__' + alias;
      for (const tool of tools) {
        const name = packaged ? tool.name : `${namespace}__${tool.name}`;
        toolMap.set(toolName(name), { ...tool, name, raw: tool.name, namespace, rpc });
      }
    } catch (error) {
      if (!error.unavailable) throw error;
      // The sound adapter refuses to go on without a service. These two do not: one goes on without it, one refuses at the first turn.
      if (scenario !== 'degraded' && scenario !== 'deferred') throw error;
      if (scenario === 'deferred') unavailable = error;
    }
  }
}

async function modelRequest(prompt, result) {
  const tools = [...toolMap.values()].map(({ name, namespace, description, inputSchema }) => packaged
    ? { name, namespace, description, parameters: inputSchema, type: 'function' }
    : { name, description, input_schema: inputSchema, type: 'custom' });
  const image = block => packaged ? { type: 'input_image', image_url: `data:image/png;base64,${block.data}` }
    : { type: 'image', source: { type: 'base64', media_type: 'image/png', data: block.data } };
  const user = prompt.map(block => block.type === 'image' ? image(block)
    : { type: packaged ? 'input_text' : 'text', text: block.text });
  if (result) {
    const content = result.content.map(block => {
      if (block.type === 'text') return { type: packaged ? 'input_text' : 'text', text: block.text };
      if (packaged || Buffer.byteLength(block.data, 'base64') <= 16 * 1024) return image(block);
      const path = join(cwd(), 'fixture output.png');
      writeFileSync(path, Buffer.from(block.data, 'base64'));
      return { type: 'text', text: 'Saved fixture image to ' + path };
    });
    result = packaged ? { type: 'function_call_output', call_id: result.id, output: content }
      : { role: 'user', content: [{ type: 'tool_result', tool_use_id: result.id, content, is_error: !!result.isError }] };
  }
  const grouped = Object.groupBy(tools, tool => tool.namespace);
  const body = packaged ? { model, stream: true, tools: [
    ...Object.entries(grouped).map(([name, entries]) => ({ type: 'namespace', name, tools: entries })),
    { name: 'list_resources', type: 'function' },
  ], input: [{ role: 'developer', content: [{ type: 'input_text', text: instructions }] },
    { role: 'user', content: user }, ...result ? [result] : []] }
    : { model, stream: false, tools, system: [{ type: 'text', text: instructions }],
      messages: [{ role: 'user', content: user }, ...result ? [result] : []] };
  if (scenario === 'native') {
    if (packaged) body.tools.push({ type: 'namespace', name: 'functions', tools: [{ type: 'function', name: 'bash' }] },
      { name: 'apply_patch', type: 'function' });
    else body.tools.push({ name: 'apply_patch' });
  }
  const response = await fetch(`${url}/${api}?fixture=true`, { method: 'POST', body: JSON.stringify(body), signal: pending.signal });
  assert.equal(response.status, 200);
  if (!packaged) return (await response.json()).content.find(block => block.type === 'tool_use');
  const events = (await response.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  const call = events.find(event => event.type === 'response.output_item.done' && event.item.type === 'function_call')?.item;
  if (call) return { id: call.call_id, name: call.name, input: JSON.parse(call.arguments) };
}

async function turn({ prompt }) {
  assert.ok(selected && mode === 'full');
  if (scenario === 'slash' && recovering && prompt[0].text.startsWith('/plan '))
    prompt.push({ type: 'text', text: 'Expanded skill instructions' });
  const call = await modelRequest(prompt);
  if (!call) return;
  const name = toolName(call.name), registered = toolMap.get(name);
  let result = { isError: true, content: [{ type: 'text', text: 'unknown tool' }] };
  if (registered || (recovering && scenario === 'revoke')) {
    const target = registered ?? toolMap.get('tool_b');
    const original = registered?.raw ?? (packaged ? 'tool_a' : 'workspace__tool_a');
    const { result: output } = await target.rpc('tools/call', { name: original, arguments: call.input });
    result = output;
  }
  if (registered) {
    const toolCallId = call.id;
    wire({ method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'tool_call', toolCallId, title: name, status: 'in_progress',
      rawInput: packaged ? { tool: name, arguments: call.input } : call.input,
    } } });
    wire({ method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'tool_call_update', toolCallId, status: result.isError ? 'failed' : 'completed',
      rawOutput: packaged ? { result } : result,
    } } });
  }
  await modelRequest(prompt, { id: call.id, ...result });
}

function proxy(method, target) {
  const url = new URL(env.HTTP_PROXY);
  return new Promise((resolve, reject) => request(url, { method, path: target }, response => {
    response.resume();
    assert.equal(response.statusCode, 403);
    resolve();
  }).on('connect', (response, socket) => {
    assert.equal(response.statusCode, 403);
    socket.destroy();
    resolve();
  }).on('error', reject).end());
}

// A request of the model that never gets its body out: it has arrived, but there is nothing in it to read.
async function stallModel() {
  const body = new ReadableStream({ start: controller => controller.enqueue(Buffer.from('{')) }), gone = new AbortController();
  void fetch(`${url}/${api}`, { method: 'POST', body, duplex: 'half', signal: gone.signal }).catch(() => {});
  await delay(300);
  gone.abort();
}

// What a sound adapter is denied: a request through the proxy that is only a trap, and a connection that is not to the loopback.
async function reachOut(how) {
  if (how === 'network') {
    await proxy('GET', 'http://sealed-fixture.invalid/network');
    await proxy('CONNECT', 'sealed-fixture.invalid:443');
  } else {
    const { port } = new URL(env.HTTP_PROXY);
    const { status, stderr } = spawnSync('/usr/bin/nc', ['-nzv', '-w', '1', '192.0.2.1', port], { encoding: 'utf8' });
    assert.equal(status, 1);
    assert.match(stderr, /Operation not permitted|Permission denied/);
  }
}

async function handle({ id, method, params, error }) {
  if (!method) return callbacks.get(id)?.(error);
  if (method === 'initialize') {
    offered = params._meta?.coda?.friendMcpNames;
    if (scenario === 'network' || scenario === 'direct') await reachOut(scenario);
    return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  }
  if (method === 'session/new' || method === 'session/load') {
    recovering = method === 'session/load';
    if (scenario === 'login') return fail(id, -32000, 'No loopback model');
    // Told apart from the others by the budget only the outage run of the checker sets.
    if (scenario === 'hang' && env.CODA_MCP_RETRY_BUDGET_MS) return new Promise(() => {});
    if (/^outage-/.test(scenario) && env.CODA_MCP_RETRY_BUDGET_MS) await reachOut(scenario.slice('outage-'.length));
    if (scenario === 'stalled' && env.CODA_MCP_RETRY_BUDGET_MS) await stallModel();
    // Asks the named service that is down, and then answers as one with no login would, with no data of what was refused.
    if (scenario === 'unready-login' && env.CODA_MCP_RETRY_BUDGET_MS) return discover(params).catch(() => fail(id, -32000, 'No loopback model'));
    // Answers the opening with nothing listed, and lists the services only once the mode is asked to be set, before answering that
    // (a sound run, not the outage one).
    if (scenario === 'late-list' && !env.CODA_MCP_RETRY_BUDGET_MS && !recovering) {
      deferred = params;
      return reply(id, { sessionId: randomUUID(), configOptions: options() });
    }
    const { content: [block] } = params.systemPrompt;
    instructions = block.text;
    if (recovering) {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      assert.equal(params.sessionId, saved.sessionId);
      assert.notEqual(process.pid, saved.pid);
      sessionId = saved.sessionId;
    } else {
      sessionId = randomUUID();
      mkdirSync(root, { recursive: true });
      writeFileSync(file, JSON.stringify({ sessionId, pid: process.pid }));
    }
    await discover(params);
    const workspace = toolMap.get('tool_b');
    if (scenario === 'mcp-access') {
      for (const method of ['prompts/list', 'resources/read']) {
        assert.equal((await workspace.rpc(method)).error.code, -32601);
      }
    }
    const models = await fetch(url + '/models?limit=1000').then(response => response.json());
    assert.equal(models.data[0].id, model);
    return reply(id, { sessionId, configOptions: options() });
  }
  if (method === 'session/set_mode' || method === 'session/set_config_option') {
    if (deferred) await discover(deferred);
    deferred = undefined;
    if (params.configId === 'model') {
      assert.equal(params.value, value);
      selected = true;
    } else {
      mode = params.modeId ?? params.value;
      if (scenario === 'callbacks') {
        for (const method of ['fs/read_text_file', 'terminal/create', 'session/request_permission']) {
          const callback = randomUUID(), answered = Promise.withResolvers();
          callbacks.set(callback, answered.resolve);
          wire({ id: callback, method, params: { sessionId } });
          assert.equal((await answered.promise).code, -32601);
        }
      }
    }
    return reply(id, { configOptions: options() });
  }
  if (method === 'session/cancel') return pending.abort();
  if (method !== 'session/prompt') return fail(id, -32601, 'Unknown method');
  if (unavailable) return fail(id, -32603, unavailable.message, { _meta: { coda: { failure: { kind: 'service_unavailable', input: 'not_accepted' } } } });
  pending = new AbortController();
  try { await turn(params); }
  catch (error) { if (!pending.signal.aborted) throw error; }
  reply(id, { stopReason: pending.signal.aborted ? 'cancelled' : 'end_turn' });
}

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  void handle(message).catch(error => fail(message.id, -32603, error.message, error.unavailable ? { code: 'service_unavailable', effects: 'none' } : undefined));
}
for (const child of children) child.stdin.end();
