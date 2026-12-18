import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { ModelRouter } from '../../../plugins/model-router/lib/plugin.mjs';
import { BRIDGE, OWNER_BRIDGE } from '../../../plugins/model-router/lib/webchat.mjs';
import { createHarness, manifest, upstream, json, waitFor } from './harness.mjs';

const base = () => '/resources/openai-completions/' + randomUUID() + '/' + randomUUID() + '/v1';
const model = 'gemini-web';
const send = (url, text, signal, id = model) => fetch(url + '/chat/completions', {
  method: 'POST', signal, headers: { authorization: 'Bearer test', cookie: 'no', 'x-session-id': 'current' },
  body: JSON.stringify({ model: id, messages: [{ role: 'user', content: text }], stream: true }),
});

async function fixture(t) {
  const state = mkdtempSync(join(tmpdir(), 'webchat-'));
  const h = createHarness({ state });
  let change;
  const services = {};
  h.coda.settings = { get: async () => ({}), onChange(fn) { change = fn; return { dispose() { change = null; } }; } };
  h.coda.spawn = (exe, args) => {
    const child = spawn(exe, args, { env: { CODA_MODEL_PROVIDERS: JSON.stringify(services) } });
    child.exited = once(child, 'exit').then(([code]) => ({ code }));
    return child;
  };
  const router = new ModelRouter(h.coda, { log() {} });
  t.after(async () => { await router.stop(); h.host.close(); rmSync(state, { recursive: true, force: true }); });
  await router.start();
  const handles = h.services.state.handles;
  const configure = source => change({ 'model-router.webChat': source });
  const bind = (url, id = BRIDGE) => { services[id] = { api: 'openai-completions', url }; };
  return { ...h, handles, configure, bind, router };
}

test('本机 Chat 默认关闭，只有指定绑定生效，机主入口不进入空间和策略，关闭后地址失效', async t => {
  const h = await fixture(t);
  const spec = manifest.contributes.modelProviders.find(p => p.id === 'webchat');
  assert.equal(spec.scope, 'local');
  assert.equal(spec.ownerOnly, true);
  assert.equal(spec.api, 'openai-completions');
  const original = h.handles.map(p => p.url);
  assert.equal(original.length, 4);
  const status = async () => (await h.admin('/webchat', { caller: { local: true } })).body.state;
  assert.equal(await status(), 'off');
  h.configure('models/s-other');
  assert.equal(await status(), 'invalid');
  assert.equal(h.handles.length, 4);
  h.configure(BRIDGE);
  h.configure(BRIDGE);
  assert.equal(h.handles.length, 5);
  const entry = h.handles[4];
  assert.equal(entry.id, 'webchat');
  assert.equal(await status(), 'unavailable');
  for (const caller of [{ local: false }, { device: 'phone', role: 'client' }, { local: true, plugin: 'other' }]) {
    assert.equal((await h.admin('/webchat', { caller })).response.status, 403);
  }
  assert.deepEqual(h.services.state.provided, []);
  assert.equal(JSON.stringify(await h.own()).includes('webchat'), false);
  assert.deepEqual((await (await fetch(original[0] + '/models')).json()).data, []);
  assert.equal((await send(entry.url, 'bad', undefined, 'paid')).status, 400);
  assert.equal((await fetch(entry.url + '/responses')).status, 404);
  assert.equal((await fetch(entry.url + '/models?redirect=1')).status, 404);
  h.configure('');
  assert.equal(entry.disposed, true);
  assert.equal((await fetch(entry.url + '/models')).status, 404);
  h.configure(BRIDGE);
  assert.notEqual(h.handles.at(-1).url, entry.url);
  assert.deepEqual(h.handles.slice(0, 4).map(p => p.url), original);
});

test('每轮只发一次，断开给出指引，重启换址、流中取消和下一轮恢复，不向别的来源转发', async t => {
  const h = await fixture(t);
  h.configure(BRIDGE);
  const url = h.handles.at(-1).url;
  let aborted = false;
  const decoy = await upstream(json(200, {}));
  t.after(() => decoy.close());
  const first = await upstream((req, res) => res.writeHead(503).end());
  t.after(() => first.close());
  h.bind(first.url + base());
  const failed = await send(url, 'disconnect');
  assert.equal(failed.status, 422);
  assert.equal(failed.headers.get('x-should-retry'), 'false');
  assert.match(await failed.text(), /连接 Coda/);
  const path = base();
  const next = await upstream((req, res, sent) => {
    if (req.url === path + '/models') return json(200, { data: [{ id: model, owned_by: 'google-web-bridge' }, { id: 'other' }] })(req, res);
    assert.equal(req.url, path + '/chat/completions');
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers['x-session-id'], 'current');
    const input = JSON.parse(sent.body).messages[0].content;
    if (input === 'redirect') return res.writeHead(307, { location: decoy.url }).end();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + input + '\n\n');
    if (input === 'partial') res.on('close', () => { aborted = true; });
    else res.end('data: [DONE]\n\n');
  });
  t.after(() => next.close());
  h.bind(next.url + path);
  const models = await (await fetch(url + '/models')).json();
  assert.deepEqual(models.data.map(m => m.id), [model]);
  const controller = new AbortController();
  const partial = await send(url, 'partial', controller.signal);
  assert.match(new TextDecoder().decode((await partial.body.getReader().read()).value), /partial/);
  controller.abort();
  await waitFor(() => aborted, '上游取消');
  assert.equal(await (await send(url, '新回复')).text(), 'data: 新回复\n\ndata: [DONE]\n\n');
  assert.equal((await send(url, 'redirect')).status, 422);
  h.bind(decoy.url + '/v1');
  assert.equal((await send(url, 'wrong service')).status, 422);
  assert.equal(first.requests.length, 1);
  assert.equal(next.requests.length, 4);
  assert.equal(decoy.requests.length, 0);
});

test('直连不能声明选档能力，指定模型或机主来源不可退回直连', async t => {
  const h = await fixture(t);
  const name = 'gemini-web-neon';
  const list = { data: [{ id: model, owned_by: 'google-web-bridge', web_models: [name, 'unknown'] }] };
  const direct = await upstream(json(200, list));
  const owner = await upstream(json(200, list));
  t.after(() => { direct.close(); owner.close(); });
  h.bind(direct.url + base());
  h.configure(BRIDGE);
  const address = () => h.handles.at(-1).url;
  const models = async () => (await (await fetch(address() + '/models')).json()).data.map(m => m.id);
  const chat = () => fetch(address() + '/chat/completions', { method: 'POST',
    body: JSON.stringify({ model: name, reasoning_effort: 'high', messages: [{ role: 'user', content: 'read' }] }) });
  assert.deepEqual(await models(), [model]);
  assert.equal((await chat()).status, 400);
  h.configure(OWNER_BRIDGE);
  assert.equal((await fetch(address() + '/models')).status, 503);
  for (const failed of [await chat(), await send(address(), '机主入口未就绪')]) {
    assert.equal(failed.status, 422);
    assert.equal(failed.headers.get('x-should-retry'), 'false');
  }
  assert.equal(direct.requests.length, 1);
  h.bind(owner.url + base().replace(/(\/[^/]+\/v1)$/, '/webchat$1'), OWNER_BRIDGE);
  assert.deepEqual(await models(), [model, name]);
  h.configure(BRIDGE);
  assert.deepEqual(await models(), [model, name]);
  assert.equal(direct.requests.length, 1);
  assert.equal(owner.requests.length, 2);
});
