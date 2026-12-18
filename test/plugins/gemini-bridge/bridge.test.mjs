import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { json } from 'node:stream/consumers';
import { activate, deactivate } from '../../../plugins/gemini-bridge/main.mjs';
import { listModels } from '../../../plugins/pi/agent/providers.mjs';
import manifest from '../../../plugins/gemini-bridge/package.json' with { type: 'json' };

const model = 'gemini-web';
const prompt = { model, stream: true, messages: [{ role: 'user', content: '查一下' }] };
const frame = (delta, finish_reason = null) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
const done = 'data: [DONE]\n\n';

async function setup(t, respond, enabled = true) {
  const calls = [];
  const bridge = createServer(async (req, res) => {
    const body = req.method === 'POST' ? await json(req) : undefined;
    calls.push({ path: req.url, headers: req.headers, body });
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({ data: [{ id: model, owned_by: 'google-web-bridge' }, { id: 'other' }] }));
    } else if (req.url === '/v1/chat/completions') respond(res, body);
    else res.writeHead(404).end();
  });
  bridge.listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  const port = bridge.address().port;
  const settings = { 'gemini-bridge.enabled': enabled, 'gemini-bridge.port': port };
  let change, url;
  t.after(async () => {
    await deactivate();
    bridge.close();
    bridge.closeAllConnections();
    assert.equal(change, undefined);
    assert.equal(url, undefined);
  });
  await activate({
    settings: { get: async () => settings, onChange(fn) { change = fn; return { dispose() { change = undefined; } }; } },
    modelServices: { registerLocal(id, entry) {
      assert.equal(id, manifest.contributes.modelProviders[0].id);
      url = entry.url;
      return { dispose() { url = undefined; } };
    } },
  });
  return {
    get url() { return url; }, calls, change: patch => change({ ...settings, ...patch }),
    chat: (body = prompt, signal) => fetch(url + '/chat/completions', {
      method: 'POST', signal, body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', authorization: 'Bearer placeholder', cookie: 'test=1', 'anthropic-version': 'unused' },
    }),
  };
}

test('默认关闭，本机启用后 Pi 只发现文本模型，关闭撤销地址', async t => {
  assert.equal(manifest.publishConfig.access, 'public');
  assert.notEqual(manifest.private, true);
  assert.equal(manifest.contributes.configuration.properties['gemini-bridge.enabled'].default, false);
  assert.equal(manifest.contributes.modelProviders[0].scope, 'local');
  const app = await setup(t, null, false);
  assert.equal(app.url, undefined);
  await app.change({ 'gemini-bridge.enabled': true });
  const url = app.url;
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const models = await listModels({ url }, 'placeholder');
  assert.deepEqual(models.map(m => [m.id, m.input]), [[model, ['text']]]);
  await app.change({ 'gemini-bridge.enabled': false });
  assert.equal(app.url, undefined);
  await assert.rejects(fetch(url + '/models'));
});

test('SSE 工具帧分块，续轮保留正文、调用和对应结果，不传客户端凭据', async t => {
  const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
  const call = { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } };
  const first = frame({ role: 'assistant', content: '查' }) + frame({ tool_calls: [{ index: 0, ...call }] }) +
    frame({}, 'tool_calls') + 'data: {"choices":[],"usage":{"total_tokens":5}}\n\n' + done;
  const second = frame({ content: '42' }) + frame({}, 'stop') + done;
  const app = await setup(t, (res, body) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (body.messages.length > 1) return res.end(second);
    const bytes = Buffer.from(first), split = bytes.indexOf('查') + 1;
    res.write(bytes.subarray(0, split));
    setImmediate(() => res.end(bytes.subarray(split)));
  });
  assert.equal(await (await app.chat({ ...prompt, tools })).text(), first);
  const result = { role: 'tool', tool_call_id: call.id, content: '42' };
  const messages = [...prompt.messages, { role: 'assistant', content: '查', tool_calls: [call] }, result];
  assert.equal(await (await app.chat({ ...prompt, tools, messages })).text(), second);
  const sent = app.calls.at(-1).body;
  assert.deepEqual(sent.tools, tools);
  assert.deepEqual(sent.messages, [...prompt.messages, { role: 'assistant', content: '查' },
    { role: 'assistant', content: null, tool_calls: [call] }, result]);
  for (const { headers } of app.calls) {
    for (const key of ['authorization', 'cookie', 'anthropic-version']) assert.equal(headers[key], undefined);
  }
});

test('无调用帧的工具结束原因和未提供工具时的意外调用均失败', async t => {
  const app = await setup(t, (res, body) => {
    const message = body.tools ? {} : { tool_calls: [{ id: 'unexpected' }] };
    if (!body.stream) return res.end(JSON.stringify({ choices: [{ message, finish_reason: 'tool_calls' }] }));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ role: 'assistant' }) + frame(message) + frame({}, 'tool_calls') + done);
  });
  for (const tools of [undefined, [{ type: 'function', function: { name: 'lookup' } }]]) {
    const text = await (await app.chat({ ...prompt, tools })).text();
    assert.match(text, /未声明或空的工具调用/);
    assert.doesNotMatch(text, /unexpected|\[DONE\]/);
    assert.equal((await app.chat({ ...prompt, tools, stream: false })).status, 502);
  }
});

test('拒绝图片和其他模型，普通 JSON 回复也可用', async t => {
  const reply = { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] };
  const app = await setup(t, res => res.end(JSON.stringify(reply)));
  assert.equal((await app.chat({ ...prompt, model: 'other' })).status, 400);
  assert.equal((await app.chat({ ...prompt, messages: [{ role: 'user', content: [{ type: 'image_url' }] }] })).status, 400);
  assert.equal(app.calls.length, 0);
  assert.deepEqual(await (await app.chat({ ...prompt, stream: false })).json(), reply);
});

test('流中 error、缺结束原因、缺 DONE 均明确失败，限额和跳转不重试', async t => {
  const responses = ['data: {"error":{"message":"bad"}}\n\n' + done, done, frame({}, 'stop')];
  let redirects = false;
  const app = await setup(t, res => {
    if (responses.length) res.writeHead(200, { 'content-type': 'text/event-stream' }).end(frame({ role: 'assistant' }) + responses.shift());
    else if (!redirects) res.writeHead(429).end();
    else res.writeHead(307, { location: '/unexpected' }).end();
  });
  for (let i = 0; i < 3; i++) {
    const text = await (await app.chat()).text();
    assert.match(text, /"error":/);
    assert.ok(!text.includes('[DONE]'));
  }
  const limit = await app.chat();
  assert.equal(limit.status, 429);
  assert.equal(limit.headers.get('x-should-retry'), 'false');
  redirects = true;
  assert.equal((await app.chat()).status, 502);
  assert.ok(!app.calls.some(c => c.path === '/unexpected'));
  assert.equal(app.calls.filter(c => c.body).length, 5);
});

test('端口切到其他服务时不会发送会话正文，即使客户端缓存过模型', async t => {
  const calls = [];
  const other = createServer((req, res) => {
    calls.push(req.method + ' ' + req.url);
    res.end(JSON.stringify({ data: [{ id: model, owned_by: 'other' }] }));
  });
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  t.after(() => other.close());
  const app = await setup(t);
  await listModels({ url: app.url });
  await app.change({ 'gemini-bridge.port': other.address().port });
  assert.equal((await app.chat()).status, 502);
  assert.deepEqual(calls, ['GET /v1/models']);
});

test('收到首帧即可取消，并发请求不入桥，断开传递给上游', { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers();
  const app = await setup(t, res => {
    res.once('close', closed.resolve);
    res.writeHead(200, { 'content-type': 'text/event-stream' }).write(frame({ role: 'assistant' }));
  });
  const controller = new AbortController();
  const reply = await app.chat(prompt, controller.signal);
  assert.equal(reply.status, 200);
  assert.equal((await app.chat()).status, 409);
  controller.abort();
  await closed.promise;
  assert.equal(app.calls.filter(c => c.body).length, 1);
});
