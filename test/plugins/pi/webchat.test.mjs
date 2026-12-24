import { test } from 'node:test';
import assert from 'node:assert/strict';
import { json } from 'node:stream/consumers';
import { handler } from '../../../plugins/gemini-bridge/bridge.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer, request as httpRequest } from 'node:http';
import { mkdirSync, writeFileSync, copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RouterServer } from '../../../plugins/model-router/lib/router.mjs';
import { WebChat, BRIDGE, OWNER_BRIDGE } from '../../../plugins/model-router/lib/webchat.mjs';
import { webChoiceDigest, WEB_CHAT, WEB_MODEL, parseModelValue, modelValue } from '../../../plugins/pi/agent/config-options.mjs';
import { catalog } from '../../../plugins/pi/agent/isolated-providers.mjs';
import configuredProviders from '../../../plugins/pi/agent/providers.mjs';
import webChatProvider from '../../../plugins/pi/agent/webchat-provider.mjs';
import { activate, deactivate } from '../../../plugins/pi/main.mjs';
import { setup, frame, done } from '../gemini-bridge/fixture.mjs';

async function codaProviders(pi) {
  await configuredProviders(pi);
  await webChatProvider(pi);
}

// 两个宿主资源入口都在随机回环。只去掉宿主加在本机 URL 前的资源前缀，不另起真实网页或网关。
async function exposed(t, base, dispatch, prefix = '/resources/openai-completions/' + randomUUID()) {
  const server = createServer((req, res) => {
    if (!req.url.startsWith(prefix + '/')) return res.writeHead(404).end();
    req.url = req.url.slice(prefix.length);
    dispatch(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const service = { api: 'openai-completions', url: 'http://127.0.0.1:' + server.address().port + prefix + base };
  const close = async () => { server.closeAllConnections(); server.close(); await once(server, 'close'); };
  return Object.defineProperty(service, 'close', { value: close });
}

function env(t, services, rows) {
  const saved = process.env;
  const state = mkdtempSync(join(tmpdir(), 'pi-webchat-'));
  process.env = { ...saved, CODA_MODEL_PROVIDERS: JSON.stringify(services), CODA_PLUGIN_SETTINGS: JSON.stringify({ 'pi.providers': rows }), CODA_PLUGIN_STATE: state };
  t.after(() => { process.env = saved; rmSync(state, { recursive: true, force: true }); });
  return state;
}

test('本机服务保留完整前缀，不当作别名、不进隔离目录或模型缓存，原直连和 Responses 保留', async t => {
  const service = await exposed(t, '/webchat/' + randomUUID() + '/v1', (req, res) => {
    res.end(JSON.stringify({ data: [{ id: 'gemini-web' }, { id: 'extra' }] }));
  });
  const state = env(t, { [WEB_CHAT]: service }, { alias: { source: WEB_CHAT } });
  const entries = [];
  const pi = { registerProvider(name, config) { entries.push([name, config]); } };
  await codaProviders(pi);
  assert.deepEqual(entries.map(([name, { models }]) => [name, models.map(m => m.id)]), [[WEB_CHAT, ['gemini-web']]]);
  assert.deepEqual(readdirSync(state), []);
  assert.deepEqual((await catalog()).models, []);
  assert.deepEqual(parseModelValue(WEB_MODEL), { provider: WEB_CHAT, modelId: 'gemini-web' });
  assert.equal(modelValue({ provider: WEB_CHAT, id: 'gemini-web' }), WEB_MODEL);
  entries.length = 0;
  process.env.CODA_MODEL_PROVIDERS = '{}';
  await codaProviders(pi);
  assert.equal(entries.length, 0);
  const old = await exposed(t, '/v1', (req, res) => res.end(JSON.stringify({ data: [{ id: 'default' }] })));
  process.env.CODA_MODEL_PROVIDERS = JSON.stringify({ [WEB_CHAT]: service, responses: { ...old, api: 'openai-responses' }, [BRIDGE]: old });
  process.env.CODA_PLUGIN_SETTINGS = JSON.stringify({ 'pi.providers': { '模型路由': { source: 'responses' }, '哈基米': { source: BRIDGE } } });
  await codaProviders(pi);
  assert.equal(entries.at(-1)[0], WEB_CHAT);
  assert.equal(entries.find(([name]) => name === '模型路由')[1].api, 'openai-responses');
  assert.equal(entries.find(([name]) => name === '哈基米')[1].api, 'openai-completions');
  assert.equal(entries.find(([name]) => name === '哈基米')[1].streamSimple, undefined);
  assert.equal((await catalog()).defaultModel, '模型路由/default');
});

test('Pi Chat → 机主路由 → Gemini Bridge 只读工具原 ID 往返和文本', async t => {
  const { normalizeContext } = await import('../../../plugins/pi/node_modules/@earendil-works/pi-ai/dist/utils/transcript.js');
  const app = await setup(t, (res, body) => {
    const last = body.messages.at(-1);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ role: 'assistant' }) + (last.role === 'tool' ?
      frame({ content: last.content }) + frame({}, 'stop') :
      frame({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"key":"read"}' } }] }) + frame({}, 'tool_calls')) + done);
  });
  const bridge = await exposed(t, new URL(app.url).pathname, (req, res) => {
    const target = new URL(app.url);
    target.pathname = req.url;
    const forward = httpRequest(target, { method: req.method, headers: req.headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    forward.on('error', () => res.destroy());
    req.pipe(forward);
  });
  await routed(t, bridge);
  let model, stream;
  await codaProviders({ registerProvider(provider, { api, baseUrl, models, streamSimple }) {
    model = { ...models[0], api, baseUrl, provider };
    stream = streamSimple;
  } });
  assert.equal(modelValue(model), WEB_MODEL);
  assert.equal(model.reasoning, false);
  assert.deepEqual(model.input, ['text']);
  const messages = [{ role: 'user', content: 'lookup', timestamp: Date.now() }];
  const tools = [{ name: 'lookup', description: 'read fixture', parameters: { type: 'object', properties: { key: { type: 'string' } } } }];
  const sessionId = randomUUID();
  const ask = () => stream(model, normalizeContext({ messages, tools }), { apiKey: 'none', sessionId, timeoutMs: 5000 }).result();
  const first = await ask();
  assert.equal(first.stopReason, 'toolUse', first.errorMessage);
  const calls = first.content.filter(block => block.type === 'toolCall');
  assert.deepEqual(calls.map(c => [c.id, c.name, c.arguments]), [['call_1', 'lookup', { key: 'read' }]]);
  const text = new Map([['read', '回复\n原文']]).get(calls[0].arguments.key);
  messages.push(first, { role: 'toolResult', toolCallId: calls[0].id, toolName: 'lookup', content: [{ type: 'text', text }], isError: false, timestamp: Date.now() });
  const next = await ask();
  assert.equal(next.stopReason, 'stop', next.errorMessage);
  assert.equal(next.content[0].text, text);
  const chats = app.calls.filter(r => r.body);
  assert.equal(chats.length, 2);
  assert.match(chats[0].headers['x-session-id'], /^[a-f0-9]{64}$/);
  assert.equal(chats[1].headers['x-session-id'], chats[0].headers['x-session-id']);
  assert.ok(!JSON.stringify(chats).includes(sessionId));
  assert.equal(chats[1].body.messages.at(-1).tool_call_id, 'call_1');
});

async function routed(t, bridge, ownerBridge) {
  const router = new RouterServer({});
  const port = await router.listen();
  let route;
  router.webChat = new WebChat({
    spawn(exe, args) {
      const child = spawn(exe, args, { env: { CODA_MODEL_PROVIDERS: JSON.stringify({ [BRIDGE]: bridge, [OWNER_BRIDGE]: ownerBridge }) } });
      child.exited = once(child, 'exit').then(([code]) => ({ code }));
      return child;
    },
    modelServices: { registerLocal(id, entry) { route = entry.url; return { dispose() {} }; } },
  }, port);
  t.after(async () => { router.webChat.dispose(); await router.close(); });
  router.webChat.configure({ 'model-router.webChat': BRIDGE });
  const service = await exposed(t, new URL(route).pathname, (req, res) => router.dispatch(req, res));
  env(t, { [WEB_CHAT]: service, [OWNER_BRIDGE]: ownerBridge }, { alias: { source: OWNER_BRIDGE } });
  return service.url;
}

test('独立安装的 Pi 可加载不带 node_modules 的网页扩展，列出机主模型', async t => {
  const root = join(import.meta.dirname, '../../../plugins/pi');
  const dir = mkdtempSync(join(tmpdir(), 'pi-web-standalone-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ['webchat-provider.mjs', 'webchat-read-thread.mjs', 'providers.mjs', 'config-options.mjs'])
    copyFileSync(join(root, 'agent', file), join(dir, file));
  const requests = [];
  const service = await exposed(t, '/webchat/' + randomUUID() + '/v1', (req, res) => {
    requests.push(req.method);
    res.end(JSON.stringify({ data: [{ id: 'gemini-web' }, { id: 'gemini-web-neon' }] }));
  });
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [
    join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'),
    '--offline', '--no-session', '--no-extensions', '--no-mcp',
    '-e', join(dir, 'webchat-provider.mjs'), '--list-models', 'gemini-web-neon',
  ], {
    cwd: dir, timeout: 30000,
    env: { HOME: dir, PI_CODING_AGENT_DIR: join(dir, 'pi'), PI_OFFLINE: '1', PI_TELEMETRY: '0',
      CODA_MODEL_PROVIDERS: JSON.stringify({ [WEB_CHAT]: service }) },
  });
  assert.deepEqual(requests, ['GET'], stderr);
  assert.ok(stdout.split('\n').some(line => {
    const [provider, model] = line.trim().split(/\s+/);
    return provider === WEB_CHAT && model === 'gemini-web-neon';
  }), stderr || stdout);
});

test('网页 SDK 只给注册来源发送匿名会话头，覆盖大小写别名，缺失或异常时清除', async t => {
  const { normalizeContext, uuidv7 } = await import('../../../plugins/pi/node_modules/@earendil-works/pi-ai/dist/index.js');
  const calls = [];
  const reply = frame({ role: 'assistant', content: 'ok' }) + frame({}, 'stop') + done;
  const serve = async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'gemini-web' }] }));
    calls.push({ headers: req.headers, body: await json(req) });
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
  };
  const service = await exposed(t, '/webchat/' + randomUUID() + '/v1', serve);
  const other = await exposed(t, '/webchat/' + randomUUID() + '/v1', serve);
  env(t, { [WEB_CHAT]: service }, {});
  process.env.OPENAI_CUSTOM_HEADERS = 'X-SESSION-ID: stale';
  let web;
  await webChatProvider({ registerProvider(provider, row) { web = row; } });
  const model = { ...web.models[0], provider: WEB_CHAT, api: web.api, baseUrl: web.baseUrl,
    headers: Object.freeze({ 'X-Session-Id': 'model', 'x-model': 'keep' }),
    compat: { sendSessionAffinityHeaders: true, promptCacheKeyMode: 'enabled' } };
  const headers = Object.freeze({ 'x-session-id': 'fake', 'X-SeSsIoN-Id': 'alias', 'x-option': 'keep' });
  const context = normalizeContext({ messages: [{ role: 'user', content: 'same', timestamp: Date.now() }] });
  async function ask(sessionId, patch = {}) {
    const options = Object.freeze({ sessionId, headers, apiKey: 'none', timeoutMs: 5000 });
    const result = await web.streamSimple(Object.freeze({ ...model, ...patch }), context, options).result();
    assert.equal(result.stopReason, 'stop', result.errorMessage);
    const call = calls.at(-1);
    assert.equal(call.headers['x-model'], 'keep');
    assert.equal(call.headers['x-option'], 'keep');
    assert.equal(call.headers['x-session-affinity'], undefined);
    assert.equal(call.body.prompt_cache_key, undefined);
    return call.headers['x-session-id'];
  }
  const id = uuidv7();
  const first = await ask(id);
  const second = await ask(uuidv7());
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.match(second, /^[a-f0-9]{64}$/);
  assert.notEqual(first, second);
  assert.deepEqual(calls[0].body, calls[1].body);
  assert.equal(await ask(id), first);
  assert.ok(!JSON.stringify(calls).includes(id));
  for (const invalid of [undefined, null, 42, [id], '', ' ', 'a'.repeat(36), id + '\n', '/tmp/' + id])
    assert.equal(await ask(invalid), undefined);
  for (const patch of [{ provider: 'alias' }, { id: 'extra' }, { api: 'openai-responses' }, { baseUrl: other.url }])
    assert.equal(await ask(id, patch), undefined);

  // Intercept the non-loopback request before any network access.
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ headers: Object.fromEntries(new Headers(init.headers)), body: JSON.parse(init.body) });
    return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
  });
  assert.equal(await ask(id, { baseUrl: 'https://example.invalid/v1' }), undefined);
});

test('本机网页 SDK 不把会话头带到重定向目标', async t => {
  let posts = 0, redirected = 0;
  const other = await exposed(t, '/v1', (req, res) => { redirected++; res.writeHead(400).end(); });
  const service = await exposed(t, '/webchat/' + randomUUID() + '/v1', (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'gemini-web' }] }));
    posts++;
    res.writeHead(307, { location: other.url + '/chat/completions' }).end();
  });
  env(t, { [WEB_CHAT]: service }, {});
  process.env.OPENAI_BASE_URL = other.url;
  let web;
  await webChatProvider({ registerProvider(provider, row) { web = row; } });
  const model = { ...web.models[0], provider: WEB_CHAT, api: web.api, baseUrl: web.baseUrl };
  const result = await web.streamSimple(model, { messages: [{ role: 'user', content: 'test', timestamp: Date.now() }] },
    { sessionId: randomUUID(), apiKey: 'none', timeoutMs: 5000 }).result();
  assert.equal(result.stopReason, 'error');
  assert.equal(posts, 1);
  assert.equal(redirected, 0);
});

test('机主网页请求遇到断连、流中错误或超限，只发一次且 Pi 不会自动续发', async t => {
  const { normalizeContext, isRetryableAssistantError, isContextOverflow } = await import('../../../plugins/pi/node_modules/@earendil-works/pi-ai/dist/index.js');
  let posts = 0;
  const service = await exposed(t, '/webchat/' + randomUUID() + '/v1', async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'gemini-web' }] }));
    await json(req);
    posts++;
    if (posts === 1) return res.destroy();
    if (posts === 3) return res.writeHead(413, { 'content-type': 'application/json' })
      .end(JSON.stringify({ error: { message: 'context_length_exceeded' } }));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ role: 'assistant' }) + 'data: {"error":{"message":"503 service unavailable"}}\n\n');
  });
  env(t, { [WEB_CHAT]: service }, {});
  let web;
  await codaProviders({ registerProvider(provider, row) { web = row; } });
  const model = { ...web.models[0], provider: WEB_CHAT, api: web.api, baseUrl: web.baseUrl };
  const context = normalizeContext({ messages: [{ role: 'user', content: 'once', timestamp: Date.now() }] });
  for (const expected of [1, 2, 3]) {
    const last = await web.streamSimple(model, context, { apiKey: 'none', sessionId: randomUUID(), maxRetries: 2, timeoutMs: 5000 }).result();
    assert.equal(posts, expected);
    assert.equal(last.stopReason, 'error');
    assert.equal(isRetryableAssistantError(last), false, last.errorMessage);
    assert.equal(isContextOverflow(last, model.contextWindow), false, last.errorMessage);
    if (expected === 3) assert.match(last.errorMessage, /输入过长/);
  }
  const cancelled = await web.streamSimple(model, context, {
    apiKey: 'none', sessionId: randomUUID(), signal: AbortSignal.abort(),
  }).result();
  assert.equal(cancelled.stopReason, 'aborted');
  assert.equal(posts, 3);
});

test('入口换了或端口换了：同一绑定下换新入口重发一次，网关只收到一份；绑定变了或网关可能收到时不重发', async t => {
  const { normalizeContext } = await import('../../../plugins/pi/node_modules/@earendil-works/pi-ai/dist/index.js');
  // 网关按 answer 应答；web 是托管网页桥当下列出的具名模型。
  let posts = 0, asked = 0, answer, web = ['gemini-web-neon'];
  const gateway = async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'gemini-web', owned_by: 'google-web-bridge', web_models: web }] }));
    await json(req);
    posts++;
    if (answer) return answer(res);
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(frame({ role: 'assistant', content: 'ok' }) + frame({}, 'stop') + done);
  };
  const owner = await exposed(t, '/webchat/' + randomUUID() + '/v1', gateway);
  const direct = await exposed(t, '/' + randomUUID() + '/v1', gateway);
  const spawned = services => () => ({ CODA_MODEL_PROVIDERS: JSON.stringify(services()) });
  const host = services => (file, args) => {
    const child = spawn(file, args, { env: spawned(services)() });
    child.exited = once(child, 'exit').then(([code]) => ({ code }));
    return child;
  };
  const state = env(t, {}, {});
  const router = new RouterServer({});
  const port = await router.listen();
  t.after(async () => { router.webChat.dispose(); await router.close(); });
  let route, drop;
  // 丢掉绑定记录再起一个实例，等于插件更新后模型路由换了随机入口。
  function restart(selection = OWNER_BRIDGE) {
    router.webChat?.dispose();
    rmSync(join(state, 'router', 'webchat-binding'), { force: true });
    router.webChat = new WebChat({
      plugin: { state: join(state, 'router') },
      spawn: host(() => ({ [BRIDGE]: direct, [OWNER_BRIDGE]: owner })),
      modelServices: { registerLocal(id, entry) { route = entry.url; return { dispose() {} }; } },
    }, port, { id: 'machine', owner: 'owner' });
    router.webChat.configure({ 'model-router.webChat': selection });
  }
  // 宿主本机模型代理：资源前缀固定，后面是模型路由当下的路径。
  const resource = '/resources/openai-completions/' + randomUUID();
  const dispatch = (req, res) => drop && req.method === 'POST' ? drop(req, res) : router.dispatch(req, res);
  let proxy = await exposed(t, '', dispatch, resource);
  const current = () => ({ api: 'openai-completions', url: proxy.url + new URL(route).pathname });
  const resolve = host(() => ({ [WEB_CHAT]: current() }));
  await activate({
    plugin: { state },
    spawn(file, args) { asked++; return resolve(file, args); },
    protocols: { register: () => ({ dispose() {} }) },
    handle: async () => ({ dispose() {} }),
    settings: { onChange: () => ({ dispose() {} }) },
    async list() { return []; },
    async replace() {},
  });
  t.after(deactivate);
  restart();
  process.env.CODA_MODEL_PROVIDERS = JSON.stringify({ [WEB_CHAT]: current() });
  async function session() {
    let row;
    await webChatProvider({ registerProvider(provider, value) { row = value; } });
    const model = { ...row.models.find(m => m.id === 'gemini-web-neon'), provider: WEB_CHAT, api: row.api, baseUrl: row.baseUrl };
    const context = normalizeContext({ messages: [{ role: 'user', content: 'once', timestamp: Date.now() }] });
    const sessionId = randomUUID();
    return (options) => row.streamSimple(model, context, { apiKey: 'none', sessionId, reasoning: 'high', maxRetries: 2, timeoutMs: 5000, ...options }).result();
  }
  async function sent(ask, expected, options) {
    const reply = await ask(options);
    assert.deepEqual([reply.stopReason, posts, asked], expected, reply.errorMessage);
    return reply.errorMessage;
  }

  const old = await session();
  await sent(old, ['stop', 1, 0]);
  restart();
  await sent(old, ['stop', 2, 1]);
  await sent(old, ['stop', 3, 1]);
  // 代理换了端口，旧端口连接被拒。
  await proxy.close();
  proxy = await exposed(t, '', dispatch, resource);
  await new Promise(done => setTimeout(done, 50));
  await sent(old, ['stop', 4, 2]);

  // 旧进程启动时读模型也走同一条换入口的路。
  restart();
  const respawned = await session();
  assert.equal(asked, 3);
  await sent(respawned, ['stop', 5, 3]);

  // 网关已经收到请求：它的任何答复、超时和连接中断都不重取、不重发。
  for (const [status, expected] of [[404, /未能完成请求/], [503, /连接 Coda/]]) {
    answer = res => res.writeHead(status).end();
    assert.match(await sent(respawned, ['error', posts + 1, 3]), expected);
  }
  answer = res => res.destroy();
  await sent(respawned, ['error', 8, 3]);
  answer = () => {};
  await sent(respawned, ['error', 9, 3], { timeoutMs: 1000 });
  answer = undefined;
  // 请求发出后连接中途断开。
  drop = async (req, res) => { await json(req); posts++; restart(); res.destroy(); };
  await sent(respawned, ['error', 10, 3]);
  drop = undefined;

  // 同一绑定但新入口已不列这个模型，或换了来源：保留原来的提示。
  web = [];
  assert.match(await sent(respawned, ['error', 10, 4]), /404.*没有这个本机入口/);
  web = ['gemini-web-neon'];
  restart(BRIDGE);
  assert.match(await sent(respawned, ['error', 10, 5]), /404.*没有这个本机入口/);
  restart();
  const rebound = await session();
  await sent(rebound, ['stop', 11, 6]);
  router.webChat.configure({ 'model-router.webChat': '' });
  router.webChat.configure({ 'model-router.webChat': OWNER_BRIDGE });
  assert.match(await sent(rebound, ['error', 11, 7]), /404.*没有这个本机入口/);
});

test('托管网页的三个模型在机主路由下传递三档推理强度，同批两项工具按原 ID 回传', async t => {
  const ai = '../../../plugins/pi/node_modules/@earendil-works/pi-ai/dist/';
  const { normalizeContext } = await import(ai + 'utils/transcript.js');
  const { getSupportedThinkingLevels } = await import(ai + 'models.js');
  const chats = [];
  const upstream = createServer(async (req, res) => {
    if (req.url === '/test/v1/models')
      return res.end(JSON.stringify({ data: [{ id: 'gemini-web', owned_by: 'google-web-bridge' }] }));
    if (req.url !== '/test/v1/chat/completions') return res.writeHead(404).end();
    const body = await json(req);
    chats.push(body);
    const final = body.messages.at(-1).role === 'tool';
    const calls = ['patch', 'context'].map((key, index) => ({
      index, id: 'call_' + key, type: 'function', function: { name: 'read', arguments: JSON.stringify({ key }) },
    }));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ role: 'assistant' }) + frame(final ? { content: '完成' } : { tool_calls: calls }) +
      frame({}, final ? 'stop' : 'tool_calls') + done);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const base = '/' + randomUUID() + '/v1';
  const ownerBase = '/webchat/' + randomUUID() + '/v1';
  const dispatch = handler(base, upstream.address().port, { prefix: '/test' }, ownerBase);
  const direct = await exposed(t, base, dispatch);
  const owner = await exposed(t, ownerBase, dispatch);
  const directList = await (await fetch(direct.url + '/models')).json();
  assert.equal(directList.data[0].web_models, undefined);
  const denied = await fetch(direct.url + '/chat/completions', { method: 'POST', body: JSON.stringify({
    codaOwner: true, model: 'gemini-web-neon', reasoning_effort: 'high', messages: [{ role: 'user', content: 'invalid' }],
  }) });
  assert.equal(denied.status, 400);
  const url = await routed(t, direct, owner);
  let listed, stream;
  await codaProviders({ registerProvider(provider, { api, baseUrl, models, streamSimple }) {
    stream = streamSimple;
    listed = models.map(m => ({ ...m, provider, api, baseUrl }));
  } });
  assert.deepEqual(listed.map(m => m.id), ['gemini-web', 'gemini-web-hydrogen', 'gemini-web-neon', 'gemini-web-carbon']);
  assert.equal(listed[0].reasoning, false);
  assert.deepEqual((await catalog()).models, []);
  const levels = ['low', 'medium', 'high'];
  const tools = [{ name: 'read', description: 'read fixture', parameters: { type: 'object', properties: { key: { type: 'string' } } } }];
  for (const [i, model] of listed.slice(1).entries()) {
    assert.deepEqual(parseModelValue(modelValue(model)), { provider: WEB_CHAT, modelId: model.id });
    assert.deepEqual(getSupportedThinkingLevels(model), levels);
    const messages = [{ role: 'user', content: 'read both', timestamp: Date.now() }];
    const ask = () => stream(model, normalizeContext({ messages, tools }), {
      apiKey: 'none', maxRetries: 2, timeoutMs: 5000, reasoning: levels[i],
    }).result();
    const first = await ask();
    assert.equal(first.stopReason, 'toolUse', first.errorMessage);
    const calls = first.content.filter(c => c.type === 'toolCall');
    assert.deepEqual(calls.map(c => c.id), ['call_patch', 'call_context']);
    messages.push(first, ...calls.map(c => ({
      role: 'toolResult', toolCallId: c.id, toolName: 'read',
      content: [{ type: 'text', text: c.arguments.key + '\n  a\n\nb' }], isError: false, timestamp: Date.now(),
    })));
    const last = await ask();
    assert.equal(last.stopReason, 'stop', last.errorMessage);
    assert.equal(last.content[0].text, '完成');
    assert.deepEqual(chats.at(-1).messages.slice(-2).map(m => m.tool_call_id), ['call_patch', 'call_context']);
    for (const chat of chats.slice(-2)) {
      assert.equal(chat.codaOwner, true);
      assert.equal(chat.model, model.id);
      assert.equal(chat.reasoning_effort, levels[i]);
    }
  }
  for (const effort of [undefined, 'off', 'max']) {
    const reply = await fetch(url + '/chat/completions', { method: 'POST',
      body: JSON.stringify({ model: listed[1].id, reasoning_effort: effort, messages: [{ role: 'user', content: 'invalid' }] }) });
    assert.equal(reply.status, 400);
  }
  assert.equal(chats.length, 6);
});

const read = 'mcp__coda__read_thread';
const textBlock = text => ({ type: 'text', text });

test('离线 Pi 内嵌扩展从本轮 Coda MCP 回传完整文本，多轮工具与追问复用相同前缀', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-web-mcp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(import.meta.dirname, '../../../plugins/pi');
  const agent = join(dir, 'agent');
  mkdirSync(agent);
  for (const file of ['webchat-provider.mjs', 'webchat-read-thread.mjs', 'providers.mjs', 'config-options.mjs', 'coda-mcp.mjs'])
    copyFileSync(join(root, 'agent', file), join(agent, file));
  const id = randomUUID();
  const middle = randomUUID();
  const sample = '甲'.repeat(11918) + 'a'.repeat(3700) + middle + 'b'.repeat(15617);
  assert.equal(sample.length, 31271);
  assert.equal(Buffer.byteLength(sample), 55107);
  const texts = [sample, 'x'.repeat(20480), 'y'.repeat(20481), '头'.repeat(4000) + '😀'.repeat(4000) + '尾'.repeat(4000)];
  const posts = [], executed = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/mcp') {
      if (req.method !== 'POST') return res.writeHead(405).end();
      const { id, method, params } = await json(req);
      if (id === undefined) return res.writeHead(202).end();
      let result;
      if (method === 'initialize') result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
      if (method === 'tools/list') result = { tools: [{ name: 'read_thread', inputSchema: { type: 'object', properties: { index: { type: 'integer' } } } }] };
      if (method === 'tools/call') {
        executed.push(params.arguments.index);
        result = { content: [textBlock(texts[params.arguments.index])] };
      }
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    }
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'gemini-web', webchat_binding: 'source' }] }));
    posts.push(await json(req));
    const batch = posts.length === 1 ? [0, 1] : posts.length === 2 ? [2, 3] : [];
    const calls = batch.map((i, index) => ({ index, id: 'call_' + i, type: 'function', function: { name: read, arguments: JSON.stringify({ index: i }) } }));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ role: 'assistant' }) + frame(batch.length ? { tool_calls: calls } : { content: 'ok' }) +
      frame({}, batch.length ? 'tool_calls' : 'stop') + done);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const service = { api: 'openai-completions', url: base + '/resources/openai-completions/' + randomUUID() + '/webchat/' + randomUUID() + '/v1' };
  mkdirSync(join(dir, 'webchat'));
  writeFileSync(join(dir, 'webchat', id), webChoiceDigest(id, service.url, WEB_MODEL, undefined, 'source'));
  const config = join(dir, 'fixture.json');
  writeFileSync(config, JSON.stringify({ coda: { url: base + '/mcp', exposure: 'direct' } }));
  const child = spawn(process.execPath, [
    join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'),
    '--offline', '--session-id', id, '--mode', 'rpc', '--provider', WEB_CHAT, '--model', 'gemini-web',
    '-e', join(agent, 'webchat-provider.mjs'), '-e', join(agent, 'coda-mcp.mjs'),
  ], { cwd: dir, env: {
    HOME: dir, TMPDIR: dir, PI_CODING_AGENT_DIR: join(dir, 'pi'), PI_OFFLINE: '1', PI_TELEMETRY: '0',
    CODA_PLUGIN_STATE: dir, CODA_PLUGIN_PATH: dir, PI_CODA_WEB_SESSION: id, PI_CODA_WEB_MCP: randomUUID(),
    PI_CODA_MCP_FILE: config, CODA_MODEL_PROVIDERS: JSON.stringify({ [WEB_CHAT]: service }),
  } });
  t.after(() => child.kill());
  const prompt = message => child.stdin.write(JSON.stringify({ type: 'prompt', message }) + '\n');
  let errors = '', turns = 0;
  child.stderr.on('data', chunk => { errors += chunk; });
  child.stdin.write(JSON.stringify({ type: 'get_available_models' }) + '\n');
  prompt('first');
  let listed;
  const { createInterface } = await import('node:readline');
  for await (const line of createInterface({ input: child.stdout })) {
    const event = JSON.parse(line);
    if (event.type === 'response' && !event.success) assert.fail(event.error);
    if (event.command === 'get_available_models') listed = event.data.models.find(m => m.provider === WEB_CHAT);
    if (event.type !== 'agent_end') continue;
    const last = event.messages.at(-1);
    assert.equal(last.stopReason, 'stop', last.errorMessage + errors);
    if (++turns === 2) break;
    prompt('followup');
  }
  assert.equal(turns, 2, errors);
  assert.equal(listed.webBinding, 'source');
  assert.equal(posts.length, 4);
  assert.deepEqual(executed.sort(), [0, 1, 2, 3]);
  assert.deepEqual(posts[2].messages.filter(m => m.role === 'tool').map(m => m.content), texts);
  assert.deepEqual(posts[3].messages.slice(0, -2), posts[2].messages);
});

test('网页只接受本轮授权、来源、调用和结果均一致的 read_thread，拒发时零追加请求', async t => {
  const { limitMcpContent } = await import('../../../plugins/pi/node_modules/@earendil-works/pi-mcp/dist/output-limit.js');
  const { normalizeContext, isRetryableAssistantError, isContextOverflow } = await import('../../../plugins/pi/node_modules/@earendil-works/pi-ai/dist/index.js');
  const posts = [];
  const call = { index: 0, id: 'call_fixture', type: 'function', function: { name: read, arguments: '{"index":1}' } };
  const service = await exposed(t, '/webchat/' + randomUUID() + '/v1', async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'gemini-web' }, { id: 'gemini-web-neon' }] }));
    const body = await json(req);
    posts.push(body);
    const first = body.messages.at(-1).role === 'user';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ role: 'assistant' }) + frame(first ? { tool_calls: [call] } : { content: 'ok' }) +
      frame({}, first ? 'tool_calls' : 'stop') + done);
  });
  const state = env(t, { [WEB_CHAT]: service }, {});
  const sessionId = randomUUID(), tag = randomUUID();
  Object.assign(process.env, { CODA_PLUGIN_PATH: state, PI_CODA_WEB_SESSION: sessionId, PI_CODA_WEB_MCP: tag });
  mkdirSync(join(state, 'webchat'));
  const receipt = join(state, 'webchat', sessionId);
  const choice = webChoiceDigest(sessionId, service.url, WEB_MODEL + '-neon', 'medium');
  const tools = [{ name: read, description: 'fixture', parameters: { type: 'object', properties: { index: { type: 'integer' } } } }];
  async function run(change, text = '中'.repeat(11000)) {
    writeFileSync(receipt, choice);
    const handlers = {};
    const server = { name: 'coda', extensionPath: join(state, 'agent/coda-mcp.mjs'), config: { description: tag, exposure: 'direct' } };
    const tool = { name: read, sourceInfo: { source: 'builtin', path: 'builtin:mcp' }, exposure: 'direct', namespace: { name: 'mcp__coda', description: tag } };
    let web;
    await webChatProvider({
      on(type, handler) { handlers[type] = handler; },
      registerProvider(_, row) { web = row; },
      getMcpServers: () => [server], getAllTools: () => [tool], getActiveTools: () => [read],
    });
    const model = { ...web.models[1], provider: WEB_CHAT, api: service.api, baseUrl: service.url };
    const ctx = { sessionManager: { getSessionId: () => sessionId }, model, thinkingLevel: 'medium' };
    const options = { sessionId, apiKey: 'none', reasoning: 'medium', maxRetries: 2 };
    const messages = [{ role: 'user', content: 'fixture', timestamp: Date.now() }];
    const ask = () => web.streamSimple(model, normalizeContext({ tools, messages }), options).result();
    const first = await ask();
    assert.equal(first.stopReason, 'toolUse', first.errorMessage);
    const count = posts.length;
    const raw = [textBlock(text)];
    const { content, fullOutputPath } = await limitMcpContent(raw, () => '/never/open.txt');
    const details = { server: 'coda', tool: 'read_thread', fullOutputPath };
    const event = { toolName: read, toolCallId: call.id, input: { index: 1 } };
    const result = { content, details, structuredContent: { content: raw }, isError: false };
    const message = { role: 'toolResult', toolName: read, toolCallId: call.id, content, details, isError: false, timestamp: Date.now() };
    messages.push(first, message);
    const fixture = { ctx, tool, server, model, options, handlers, event, result, message, first, messages };
    change?.(fixture);
    handlers.tool_call(event, ctx);
    handlers.tool_result({ ...event, ...result }, ctx);
    fixture.after?.();
    handlers.tool_execution_end({ ...event, result, isError: result.isError }, ctx);
    const answer = await ask();
    if (change) {
      assert.equal(answer.stopReason, 'error', change.name);
      assert.match(answer.errorMessage, /已执行.*未发送/, change.name);
      assert.equal(isRetryableAssistantError(answer), false);
      assert.equal(isContextOverflow(answer, model.contextWindow), false);
      assert.equal(posts.length, count, change.name);
    } else {
      assert.equal(answer.stopReason, 'stop', answer.errorMessage);
      assert.equal(posts.at(-1).messages.at(-1).content, text);
      assert.ok(message.content[0].text.includes('chars truncated'));
      assert.equal(posts.length, count + 1);
    }
  }

  for (const size of [31999, 32000, 32001]) {
    const text = 'a'.repeat(10239) + '😀' + '文'.repeat(size - 20482) + '😀' + 'b'.repeat(10238) + '\n';
    assert.equal(text.length, size);
    await run(null, text);
  }
  for (const change of [
    function oldSession(f) { f.ctx.sessionManager.getSessionId = randomUUID; },
    function otherSession(f) { f.options.sessionId = randomUUID(); },
    function otherModel(f) { f.model.id = 'gemini-web'; },
    function otherProvider(f) { f.model.provider = 'alias'; },
    function otherApi(f) { f.model.api = 'openai-responses'; },
    function otherRoute(f) { f.model.baseUrl += '/other'; },
    function otherLevel(f) { f.options.reasoning = 'high'; },
    function revoked() { rmSync(receipt); },
    function reselected() { rmSync(receipt); writeFileSync(receipt, choice); },
    function switched(f) { f.handlers.model_select(); },
    function stale(f) { f.after = () => f.handlers.session_shutdown(); },
    function denied(f) { f.tool.exposure = 'hidden'; },
    function staleHistory(f) { f.messages[0].content = 'different'; },
    function staleProvider(f) { f.first.provider = 'alias'; },
    function lateRevocation(f) { f.options.onPayload = () => { rmSync(receipt); }; },
    function sameName(f) { f.tool.sourceInfo.path = 'other'; },
    function localOverride(f) { delete f.tool.namespace.description; },
    function otherRegistration(f) { f.server.extensionPath = '/other/coda-mcp.mjs'; },
    function otherServer(f) { f.result.details.server = 'other'; },
    function nested(f) { f.event.parentToolCallId = 'nested'; },
    function wrongId(f) { f.event.toolCallId = 'forged'; },
    function wrongArgs(f) { f.event.input.index++; },
    function forgedCall(f) { f.first.content.find(c => c.type === 'toolCall').arguments.index++; },
    function forgedResult(f) { f.message.toolCallId = 'forged'; },
    function duplicate(f) { f.messages.push(f.message); },
    function wrongTool(f) { f.event.toolName = 'mcp__other__read_thread'; },
    function duplicateEvent(f) { f.handlers.tool_call(f.event, f.ctx); },
    function noExecution(f) { f.handlers.tool_call = () => {}; },
    function failed(f) { f.result.isError = true; },
    function rawFailure(f) { f.result.structuredContent.isError = true; },
    function missing(f) { delete f.result.structuredContent; },
    function image(f) { f.result.structuredContent.content.push({ type: 'image' }); },
    function forgedMarker(f) { f.result.content[0].text = f.result.content[0].text.replace('chars', 'bytes'); },
    function wrongTail(f) { f.result.structuredContent.content[0].text = '中'.repeat(10999) + '伪'; },
    function wrongPath(f) { f.result.details.fullOutputPath = '/other'; },
    function redacted(f) { f.after = () => { f.message.content = [textBlock('hidden')]; }; },
    function changedMiddle(f) { f.after = () => { f.result.structuredContent.content[0].text = '中'.repeat(5500) + '伪' + '中'.repeat(5499); }; },
    function tamperedWire(f) { f.options.onPayload = body => { body.messages.at(-1).content += '!'; }; },
  ]) await run(change);
  await run(function tooLarge() {}, 'a'.repeat(16 * 1024 * 1024 + 1));
});
