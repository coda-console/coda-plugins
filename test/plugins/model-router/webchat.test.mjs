import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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

async function fixture(t, state = mkdtempSync(join(tmpdir(), 'webchat-')), selection, machine) {
  const h = createHarness({ state, machine });
  let change;
  const services = {};
  h.coda.settings = { get: async () => ({ 'model-router.webChat': selection }), onChange(fn) { change = fn; return { dispose() { change = null; } }; } };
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
  return { ...h, state, handles, configure, bind, router };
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
  const reply = await send(url, '新回复');
  // 网页回复的用量是估算的：成功的答复带标记，让 Coda 的模型服务入口不记。
  assert.equal(reply.headers.get('x-coda-usage'), 'estimated');
  assert.equal(failed.headers.get('x-coda-usage'), null);
  assert.equal(await reply.text(), 'data: 新回复\n\ndata: [DONE]\n\n');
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

test('重载同一绑定保留旧资源路径，重新解析上游，撤销后不可复用', async t => {
  const first = await fixture(t, undefined, BRIDGE);
  const path = new URL(first.handles.at(-1).url).pathname;
  await first.router.stop();
  const next = await fixture(t, first.state, BRIDGE);
  const upstreamChat = await upstream(json(200, { ok: true }));
  t.after(() => upstreamChat.close());
  next.bind(upstreamChat.url + base());
  const old = new URL(next.handles.at(-1).url).origin + path;
  assert.equal((await send(old, 'once')).status, 200);
  assert.equal((await send(new URL(old).origin + '/webchat/' + randomUUID() + '/v1', 'unknown')).status, 404);
  next.configure('');
  next.configure(BRIDGE);
  assert.equal((await send(old, 'revoked')).status, 404);
  assert.equal(upstreamChat.requests.length, 1);
});

for (const change of ['关闭', '换来源', '换机器', '损坏']) test('停机后' + change + '再恢复原设置，旧入口不访问上游', async t => {
  const first = await fixture(t, undefined, BRIDGE);
  const path = new URL(first.handles.at(-1).url).pathname;
  await first.router.stop();
  if (change === '损坏') writeFileSync(join(first.state, 'webchat-binding'), 'broken');
  const selection = change === '关闭' ? '' : change === '换来源' ? OWNER_BRIDGE : BRIDGE;
  const next = await fixture(t, first.state, selection, change === '换机器' ? 'machine-bbbb' : undefined);
  await next.router.stop();
  const last = await fixture(t, first.state, BRIDGE);
  const target = await upstream(json(200, {}));
  t.after(() => target.close());
  last.bind(target.url + base());
  const current = new URL(last.handles.at(-1).url);
  assert.notEqual(current.pathname, path);
  assert.equal((await send(current.origin + path, 'expired')).status, 404);
  assert.equal(target.requests.length, 0);
});

test('新实例撤销时，旧实例解析中的请求不能穿过新绑定，迟到的 dispose 不撤销新入口', async t => {
  const first = await fixture(t, undefined, BRIDGE);
  const next = await fixture(t, first.state, BRIDGE);
  const target = await upstream(json(200, {}));
  t.after(() => target.close());
  first.bind(target.url + base());
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const launch = first.coda.spawn;
  first.coda.spawn = async (...args) => {
    started.resolve();
    await resume.promise;
    return launch(...args);
  };
  const pending = send(first.handles.at(-1).url, 'paused');
  await started.promise;
  next.configure('');
  next.configure(BRIDGE);
  resume.resolve();
  assert.equal((await pending).status, 404);
  await first.router.stop();
  const last = await fixture(t, next.state, BRIDGE);
  assert.equal(new URL(last.handles.at(-1).url).pathname, new URL(next.handles.at(-1).url).pathname);
  assert.equal(target.requests.length, 0);
});

test('保留上游 413，解绑取消在途流且重新绑定不重发', async t => {
  const h = await fixture(t, undefined, BRIDGE);
  let closed = false;
  const target = await upstream((req, res, sent) => {
    if (JSON.parse(sent.body).messages[0].content === 'large') return res.writeHead(413).end();
    res.on('close', () => { closed = true; });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: partial\n\n');
  });
  t.after(() => target.close());
  h.bind(target.url + base());
  const { url } = h.handles.at(-1);
  const failed = await send(url, 'large');
  assert.equal(failed.status, 413);
  assert.equal(failed.headers.get('x-should-retry'), 'false');
  const reader = (await send(url, 'partial')).body.getReader();
  assert.equal((await reader.read()).done, false);
  h.configure('');
  h.configure(BRIDGE);
  await assert.rejects(reader.read());
  await waitFor(() => closed, '解绑取消流');
  assert.equal(target.requests.length, 2);
});

test('绑定纪元读不出或写不进时一律当作绑定变了', async t => {
  const first = await fixture(t, undefined, BRIDGE);
  const identity = h => h.router.server.webChat.binding.identity;
  const epoch = join(first.state, 'webchat-binding-epoch');
  const original = identity(first);
  await first.router.stop();
  const kept = await fixture(t, first.state, BRIDGE);
  assert.equal(identity(kept), original);
  await kept.router.stop();
  writeFileSync(epoch, 'broken');
  const h = await fixture(t, first.state, BRIDGE);
  assert.notEqual(identity(h), original);

  let before = identity(h);
  writeFileSync(epoch, 'broken');
  h.configure('');
  h.configure(BRIDGE);
  assert.notEqual(identity(h), before);

  // 状态目录删不掉也写不进：撤销时旧入口照样失效，选回后不沿用盘上留着的旧值。
  before = identity(h);
  const url = h.handles.at(-1).url;
  chmodSync(first.state, 0o500);
  try {
    assert.throws(() => h.configure(''), { code: 'EACCES' });
    assert.equal((await fetch(url + '/models')).status, 404);
    assert.throws(() => h.configure(BRIDGE), { code: 'EACCES' });
    assert.notEqual(identity(h), before);
    assert.equal((await fetch(url + '/models')).status, 404);
  } finally { chmodSync(first.state, 0o700); }

  // 删得掉、写不进（磁盘满）：盘上不留旧值，重启后也不沿用。
  h.configure('');
  h.configure(BRIDGE);
  before = identity(h);
  const full = t.mock.method(fs, 'writeFileSync', () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
  syncBuiltinESMExports();
  try { assert.throws(() => h.configure(OWNER_BRIDGE), { code: 'ENOSPC' }); }
  finally { full.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(existsSync(epoch), false);
  await h.router.stop();
  const last = await fixture(t, first.state, BRIDGE);
  assert.notEqual(identity(last), before);
});
