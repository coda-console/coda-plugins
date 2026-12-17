// 只在 packaged-cross-root.md 的只读协议归档实验中运行。宿主交接、签答、消费和 A 受理均为替身。
import assert from 'node:assert/strict';
import { createPrivateKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { test } from 'node:test';
import * as wire from '@coda-console/protocol/friend-packaged-access-v1';
import records from '@coda-console/protocol/schemas/friend-packaged-access/records-v1.json' with { type: 'json' };
import full from '@coda-console/protocol/vectors/friend-packaged-access-v1.json' with { type: 'json' };
import f from '@coda-console/protocol/vectors/friend-packaged-discovery-v1.json' with { type: 'json' };
import { activate, deactivate, friendRounds, graphSync } from '../../../plugins/friends/main.mjs';
import { createGraphSync } from '../../../plugins/friends/lib/graph-sync.mjs';
import { start, stop } from '../../../plugins/friends/packaged.mjs';

const { canonical, digest, signingBytes } = wire;
const { r, p, b, c, roundId } = f.locate, { profile, holder } = f;
const [hint] = f.located.result.data.hints;
const { space, service: id, key: a } = holder;
const kind = records.gateway.name, headers = { 'content-type': 'application/json' };
const keys = Object.fromEntries(Object.entries(full.seeds).map(([name, seed]) => [name, createPrivateKey({
  format: 'der', type: 'pkcs8', key: Buffer.from('302e020100300506032b657004220420' + seed, 'hex'),
})]));
const signed = (type, value, key) => ({ ...value, sig: sign(null, signingBytes(type, value), key).toString('hex') });
const request = (base, changes = {}, key = keys.r) =>
  signed('Request', { ...base, proofId: randomUUID().replaceAll('-', ''), ...changes }, key);
const json = (value, status = 200) => new Response(canonical(value), { status, headers });
const live = () => new AbortController().signal;
const link = (author, machine) => ({ author, machine, bound: true, certified: true, mode: 'node',
  node: 'node:receiver', peerNode: 'receiver', scope: space });
const accord = { spec: { author: p }, status: { blocked: [], friends: [link(r, c)], certificate: { root: p, key: b, active: true } } };

// 原图谱服务和临时 SQLite。宿主仅把单跳图谱流接到对应好友的服务。
function host(t) {
  const state = mkdtempSync(join(tmpdir(), 'friends-discovery-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const handle = () => ({ dispose() {} });
  const ready = Promise.withResolvers();
  const handlers = new Map(), peers = new Map();
  let record, service;
  return {
    plugin: { id: 'friends', state }, handlers, peers, get record() { return record; },
    ready: ready.promise, async replace(type) { if (type === 'friends/agent-lending@1') ready.resolve(); },
    handle, self: { handle }, views: { register: handle }, protocols: { register: handle },
    get: async () => null, list: async () => [], delete: async () => {},
    async put(ref) {
      if (ref.kind === kind) record = { kind, owner: full.target.sender, id: randomUUID() };
      return ref.kind === kind ? record : {};
    },
    async watch(type, cb) {
      if (type === kind) cb({ type: 'ADDED', id: record.id });
      return handle();
    },
    async stream(type, name, fn) {
      if (type !== kind) return handle();
      handlers.set(name, fn);
      return { dispose: () => handlers.delete(name) };
    },
    serve(name, fn) { if (name === 'graph-sync') service = fn; return handle(); },
    serveTunnel({ endpoints }) { this.endpoint = endpoints['graph-sync']; return handle(); },
    async openTunnel({ route: [target], context, signal }) {
      const peer = { author: p, machine: b, context, tunnelId: randomUUID() };
      const endpoint = peers.get(target.author);
      assert.ok(endpoint.authorize(peer));
      const [client, server] = duplexPair();
      endpoint.handle(peer, server, { signal });
      return client;
    },
    async push(subject, record) {
      const items = [{ lane: record.kind === 'coda/friend-close' ? 'close' : 'claim', record }];
      const body = JSON.stringify({ v: 1, id: randomUUID(), op: 'push', input: { peer: null, items } });
      const res = await service(new Request('http://local/v1', { method: 'POST', body }),
        { caller: { principal: { owner: true, subject } } });
      assert.deepEqual((await res.json()).result.results, ['stored']);
    },
  };
}

async function pair(t, api, receiver, provider, machine) {
  const other = host(t), sync = createGraphSync(other, { dir: other.plugin.state });
  await sync.start();
  t.after(() => sync.stop());
  const author = receiver.author;
  sync.onAccord({ entry: { spec: { author }, status: {
    certificate: { root: author, key: machine, active: false }, friends: [link(p, b)],
  } } });
  await other.push(author, receiver);
  api.peers.set(author, other.endpoint);
  await api.push(p, provider);
  graphSync.onAccord({ entry: { ...accord, status: { ...accord.status,
    friends: [...api.peers.keys()].map(root => link(root, root === r ? c : machine)) } } });
  await graphSync.sync();
  assert.equal(friendRounds().current(p, author, machine)?.roundId, roundId);
}

async function setup(t) {
  let now = full.now;
  t.mock.method(Date, 'now', () => now);
  const api = host(t);
  await activate(api);
  t.after(async () => { await stop(); deactivate(); });
  graphSync.onAccord({ entry: { ...accord, status: { ...accord.status, friends: [] } } });
  await api.ready;
  await pair(t, api, full.manage.receiver, full.manage.provider, c);
  const handoff = new WeakMap(), used = new Set();
  const signLocated = t.mock.fn(answer => {
    assert.equal(answer.result.action, 'locate');
    return signed('Reply', answer, keys.b).sig;
  });
  const consumeLocate = t.mock.fn(({ audience, r, proofId }) => {
    const key = audience + r + proofId;
    if (used.has(key)) return false;
    used.add(key);
    return true;
  });
  const capabilities = { profile, signLocated, consumeLocate, evidenceFor(req) {
    const value = handoff.get(req);
    handoff.delete(req);
    return value;
  } };
  await start(api, capabilities);
  assert.deepEqual([...api.handlers.keys()], Object.keys(records.gateway.streams));
  const gateway = (owner, machine, id) => ({ kind, owner, machine, id, profile, enabled: true, streams: { ...records.gateway.streams } });
  const local = { id: api.record.owner, key: b, root: p, space, cert: f.selected.bCert,
    record: gateway(api.record.owner, b, api.record.id) };
  const member = { id, key: a, root: p, space, cert: hint.aCert, profile, enabled: true,
    record: { kind: records.host.name, id, owner: id, machine: a, profile, enabled: true, streams: records.host.streams } };
  const lease = new AbortController();
  const management = { local, accord, signal: live(), leaseSignal: lease.signal, members: [member],
    source: { origin: 'holder-management', id, key: a, root: p, space } };
  const friend = full.target.friend;
  const peer = { id: randomUUID(), machine: c, root: r, localKey: b, localRoot: p, mutual: true, online: true,
    channel: friend.channel, scope: friend.scope, endpoint: 'receiver', cert: f.selected.cCert };
  peer.record = gateway(peer.id, c, randomUUID());
  const openAccept = t.mock.fn(() => json(f.discovered));
  const inbound = value => ({ local, accord, peer, signal: live(), openAccept,
    source: { origin: 'friend', friend, consumedRequestHash: digest(value) } });
  function delivery(name, value, evidence, ctx = {}) {
    const req = new Request('http://local/', { method: 'POST', headers, body: canonical(value) });
    handoff.set(req, evidence);
    return () => api.handlers.get(name)(req, { record: api.record, signal: live(), ...ctx });
  }
  const send = (...args) => delivery(...args)();
  const enter = (value, evidence = inbound(value), ctx) => send('incoming-discovery', value, evidence, ctx);
  const offer = (value = hint, evidence = management) => send('hint', value, evidence);
  async function locate(value = request(f.locate), evidence) {
    const res = await enter(value, evidence);
    const reply = wire.decode('Reply', await res.bytes());
    wire.checkReply(reply, value, now);
    return reply.result.data.hints;
  }
  return { api, capabilities, local, management, member, lease, inbound, peer, delivery, send, enter, offer, locate,
    signLocated, consumeLocate, openAccept, tick: () => ++now };
}

test('正式向量经登记的 B，先空、主动登记、仅本人可见、原文单跳、撤回、乱序和重放', async t => {
  const x = await setup(t);
  assert.deepEqual(await x.locate(), []);
  await assert.rejects(x.enter(f.discover), /unconfirmed/);
  assert.equal(x.openAccept.mock.callCount(), 0);
  const ack = wire.decode('HintAck', await (await x.offer()).bytes());
  assert.deepEqual(ack, { v: 1, profile, hintHash: digest(hint) });
  assert.deepEqual(await (await x.enter(f.locate)).json(), f.located);
  await assert.rejects(x.enter(f.locate), /replay/);
  const deliver = x.delivery('incoming-discovery', f.discover, x.inbound(f.discover));
  assert.equal(await (await deliver()).text(), canonical(f.discovered));
  await assert.rejects(deliver(), /forbidden/);
  const [record, name, opts] = x.openAccept.mock.calls[0].arguments;
  assert.deepEqual(record, { kind: records.host.name, id });
  assert.equal(name, 'accept-discovery');
  assert.equal(opts.delegateFriend, id);
  assert.equal(opts.search, '?requestHash=' + digest(f.discover));
  assert.deepEqual(opts.body, Buffer.from(canonical(f.discover)));
  // 第二个真实签名根也已对齐同一个轮号，能合法 locate，但看不到 R 的提示。
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const other = 'ed25519:' + Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  const machine = f.locate.d;
  await pair(t, x.api, signed('Claim', { ...full.manage.receiver, author: other }, privateKey),
    signed('Claim', { ...full.manage.provider, id: other }, keys.p), machine);
  const value = request(f.locate, { r: other, c: machine }, privateKey);
  const ev = x.inbound(value);
  ev.accord = { ...accord, status: { ...accord.status, friends: [link(other, machine)] } };
  ev.source.friend = { ...ev.source.friend, rootAuthor: other, bindingAuthor: other, author: other, machine };
  ev.peer = { ...ev.peer, root: other, machine, record: { ...ev.peer.record, machine },
    cert: signed('Cert', { ...ev.peer.cert, key: machine }, privateKey) };
  assert.deepEqual(await x.locate(value, ev), []);
  const withdraw = signed('Hint', { ...hint, iat: x.tick(), state: 'withdraw' }, keys.a);
  await x.offer(withdraw);
  await assert.rejects(x.offer(), /conflict/);
  await assert.rejects(x.offer(signed('Hint', { ...hint, iat: withdraw.iat }, keys.a)), /conflict/);
  assert.deepEqual(await x.locate(), []);
  await assert.rejects(x.enter(request(f.discover)), /unconfirmed/);
  assert.equal(x.openAccept.mock.callCount(), 1);
});

test('登记来源、实际记录和取消依据不足，A=B 仍核证书，普通上下文不能补证', async t => {
  const x = await setup(t);
  const { management: m, member, local } = x;
  for (const evidence of [
    { ...m, source: { ...m.source, origin: 'friend' } },
    { ...m, source: { ...m.source, space: 'other' } },
    { ...m, local: { ...local, id: randomUUID() } },
    { ...m, local: { ...local, record: { ...local.record, id: randomUUID() } } },
    { ...m, members: [member, { ...member, id: randomUUID() }] },
    { ...m, members: [{ ...member, cert: local.cert }] },
    { ...m, members: [{ ...member, record: { ...member.record, profile: full.hint.profile } }] },
    { ...m, leaseSignal: AbortSignal.abort() }, { ...m, signal: undefined },
  ]) await assert.rejects(x.offer(hint, evidence));
  await assert.rejects(x.offer(full.hint));
  await assert.rejects(x.offer({ ...hint, sig: full.hint.sig }));
  assert.deepEqual(await x.locate(), []);
  const same = signed('Hint', { ...hint, a: b, aCert: local.cert }, keys.b);
  await assert.rejects(x.offer(same));
  const self = { ...member, key: b, id: local.id, cert: local.cert,
    record: { ...member.record, machine: b, owner: local.id, id: local.id } };
  await x.offer(same, { ...m, source: { ...m.source, key: b, id: local.id }, members: [self] });
  assert.deepEqual(await x.locate(), [same]);
  await stop();
  await start(x.api);
  for (const name of x.api.handlers.keys())
    await assert.rejects(x.send(name, hint, m, { caller: m.source }), { code: name.endsWith('-use') ? 'unsupported' : 'forbidden' });
});

test('仅 mutual、错误摘要、来历、签名、受众、旧端、取消及混档零派发', async t => {
  const x = await setup(t);
  await x.offer();
  for (const value of [f.locate, f.discover]) {
    for (const change of [
      ev => delete ev.source.consumedRequestHash, ev => ev.source.consumedRequestHash = digest(f.route),
      ev => ev.source.origin = 'holder-management', ev => ev.source.friend.bindingAuthor = p,
      ev => ev.peer.mutual = false, ev => ev.peer.record.profile = full.hint.profile,
      ev => delete ev.peer.record.streams['incoming-use'], ev => delete ev.local.record.streams.select,
      ev => delete ev.peer.cert, ev => ev.signal = AbortSignal.abort(), ev => delete ev.signal,
    ]) {
      const { openAccept, signal, ...data } = x.inbound(value);
      const ev = { ...structuredClone(data), openAccept, signal };
      change(ev);
      await assert.rejects(x.enter(value, ev), String(change));
    }
    await assert.rejects(x.enter(value, x.inbound(value), { record: { kind, id: randomUUID() } }));
    await assert.rejects(x.enter(value, x.inbound(value), { signal: AbortSignal.abort() }));
    await assert.rejects(x.enter({ ...value, sig: hint.sig }));
    await assert.rejects(x.enter(request(value, { roundId: '1'.repeat(32) })));
    await assert.rejects(x.enter(request(value, { audience: value === f.locate ? a : b })));
    await assert.rejects(x.enter(request(value, { profile: full.hint.profile })));
  }
  await assert.rejects(x.send('incoming-use', full.request, x.inbound(full.request)), /unsupported/);
  await assert.rejects(x.send('forward-discovery', f.discovering, x.inbound(f.discover)), /unsupported/);
  assert.equal(x.signLocated.mock.callCount() + x.consumeLocate.mock.callCount() + x.openAccept.mock.callCount(), 0);
});

test('按向量重签反例，拒混入可用项、错档签答和 Failure，正例原字节返回', async t => {
  const x = await setup(t);
  await x.offer();
  for (const { at, path, value } of f.reject.filter(one => ['discover', 'discovered'].includes(one.at))) {
    const bad = structuredClone(f[at]), parts = path.split('.'), field = parts.pop();
    parts.reduce((obj, key) => obj[key], bad)[field] = value;
    if (at === 'discover') {
      const calls = x.openAccept.mock.callCount();
      await assert.rejects(x.enter(signed('Request', bad, keys.r)));
      assert.equal(x.openAccept.mock.callCount(), calls);
    } else {
      if (field === 'supported') bad.result.data.items.unshift(f.discovered.result.data.items[0]);
      x.openAccept.mock.mockImplementation(() => json(signed('Reply', bad, keys.a)));
      await assert.rejects(x.enter(f.discover), path);
    }
  }
  const failure = { v: 1, profile, error: 'forbidden', effects: 'none' };
  x.openAccept.mock.mockImplementation(() => json({ ...failure, profile: full.hint.profile }, 403));
  await assert.rejects(x.enter(f.discover), /unsupported/);
  x.openAccept.mock.mockImplementation(() => json(failure, 403));
  assert.equal(await (await x.enter(f.discover)).text(), canonical(failure));
});

for (const cause of ['续租', '撤回', '失联', '关轮', '解绑', '换根', '停止重登', '租约到期', 'B 证书到期']) test('B 已开流后 ' + cause, async t => {
  const x = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  if (cause === 'B 证书到期') x.local.cert = signed('Cert', { ...x.local.cert, until: full.now + 1 }, keys.p);
  await x.offer(cause === '租约到期' ? signed('Hint', { ...hint, exp: full.now + 1 }, keys.a) : hint);
  const opened = Promise.withResolvers(), response = Promise.withResolvers();
  x.openAccept.mock.mockImplementation((record, name, options) => {
    opened.resolve(options.signal);
    return response.promise;
  });
  const pending = x.enter(f.discover);
  const signal = await opened.promise;
  if (cause === '撤回' || cause === '续租')
    await x.offer(signed('Hint', { ...hint, iat: x.tick(), state: cause === '撤回' ? 'withdraw' : 'offer' }, keys.a));
  if (cause.endsWith('到期')) {
    x.tick();
    t.mock.timers.tick(1);
  }
  if (cause === '换根') {
    graphSync.onAccord({ type: 'DELETED' });
    graphSync.onAccord({ entry: accord });
  }
  if (cause === '失联') x.lease.abort();
  if (cause === '关轮') await x.api.push(p, signed('Claim', { author: p, kind: 'coda/friend-close',
    id: r + '/' + roundId, version: 1, body: { roundId } }, keys.p));
  if (cause === '解绑') graphSync.onAccord({ entry: { ...accord, status: { ...accord.status, friends: [] } } });
  if (cause === '停止重登') {
    await stop();
    await start(x.api, x.capabilities);
    await assert.rejects(x.enter(f.locate));
    x.local.record.id = x.api.record.id;
    assert.deepEqual(await x.locate(), []);
  }
  assert.equal(signal.aborted, cause !== '续租');
  response.resolve(json(f.discovered));
  if (cause === '续租') assert.deepEqual(await (await pending).json(), f.discovered);
  else await assert.rejects(pending);
  assert.equal(x.openAccept.mock.callCount(), 1);
});
