import { test } from 'node:test';
import assert from 'node:assert/strict';
import { json } from 'node:stream/consumers';
import { handler } from '../../../plugins/gemini-bridge/bridge.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer, request as httpRequest } from 'node:http';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RouterServer } from '../../../plugins/model-router/lib/router.mjs';
import { WebChat, BRIDGE, OWNER_BRIDGE } from '../../../plugins/model-router/lib/webchat.mjs';
import { WEB_CHAT, WEB_MODEL, parseModelValue, modelValue } from '../../../plugins/pi/agent/config-options.mjs';
import { catalog } from '../../../plugins/pi/agent/isolated-providers.mjs';
import configuredProviders from '../../../plugins/pi/agent/providers.mjs';
import webChatProvider from '../../../plugins/pi/agent/webchat-provider.mjs';
import { setup, frame, done } from '../gemini-bridge/fixture.mjs';

async function codaProviders(pi) {
  await configuredProviders(pi);
  await webChatProvider(pi);
}

// 两个宿主资源入口都在随机回环。只去掉宿主加在本机 URL 前的资源前缀，不另起真实网页或网关。
async function exposed(t, base, dispatch) {
  const prefix = '/resources/openai-completions/' + randomUUID();
  const server = createServer((req, res) => {
    if (!req.url.startsWith(prefix + '/')) return res.writeHead(404).end();
    req.url = req.url.slice(prefix.length);
    dispatch(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { api: 'openai-completions', url: 'http://127.0.0.1:' + server.address().port + prefix + base };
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
  const { stream } = await import('../../../plugins/pi/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js');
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
  let model;
  await codaProviders({ registerProvider(provider, { api, baseUrl, models }) { model = { ...models[0], api, baseUrl, provider }; } });
  assert.equal(modelValue(model), WEB_MODEL);
  assert.equal(model.reasoning, false);
  assert.deepEqual(model.input, ['text']);
  const messages = [{ role: 'user', content: 'lookup', timestamp: Date.now() }];
  const tools = [{ name: 'lookup', description: 'read fixture', parameters: { type: 'object', properties: { key: { type: 'string' } } } }];
  const ask = () => stream(model, normalizeContext({ messages, tools }), { apiKey: 'none', maxRetries: 0, timeoutMs: 5000 }).result();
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
  for (const file of ['webchat-provider.mjs', 'providers.mjs', 'config-options.mjs'])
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
    const last = await web.streamSimple(model, context, { apiKey: 'none', maxRetries: 2, timeoutMs: 5000 }).result();
    assert.equal(posts, expected);
    assert.equal(last.stopReason, 'error');
    assert.equal(isRetryableAssistantError(last), false, last.errorMessage);
    assert.equal(isContextOverflow(last, model.contextWindow), false, last.errorMessage);
    if (expected === 3) assert.match(last.errorMessage, /输入过长/);
  }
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
