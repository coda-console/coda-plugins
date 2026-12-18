import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RouterServer } from '../../../plugins/model-router/lib/router.mjs';
import { WebChat, BRIDGE } from '../../../plugins/model-router/lib/webchat.mjs';
import { WEB_CHAT, WEB_MODEL, parseModelValue, modelValue } from '../../../plugins/pi/agent/config-options.mjs';
import { catalog } from '../../../plugins/pi/agent/isolated-providers.mjs';
import codaProviders from '../../../plugins/pi/agent/providers.mjs';
import { setup, frame, done } from '../gemini-bridge/fixture.mjs';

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
  const router = new RouterServer({});
  const port = await router.listen();
  let route;
  router.webChat = new WebChat({
    spawn(exe, args) {
      const child = spawn(exe, args, { env: { CODA_MODEL_PROVIDERS: JSON.stringify({ [BRIDGE]: bridge }) } });
      child.exited = once(child, 'exit').then(([code]) => ({ code }));
      return child;
    },
    modelServices: { registerLocal(id, entry) { route = entry.url; return { dispose() {} }; } },
  }, port);
  t.after(async () => { router.webChat.dispose(); await router.close(); });
  router.webChat.configure({ 'model-router.webChat': BRIDGE });
  const service = await exposed(t, new URL(route).pathname, (req, res) => router.dispatch(req, res));
  env(t, { [WEB_CHAT]: service }, {});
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
