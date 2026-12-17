// 只在 packaged-cross-root.md 的只读协议归档实验中运行。宿主交接、签答、消费和 A 受理均为替身。
import assert from 'node:assert/strict';
import { createPrivateKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { test } from 'node:test';
import * as wire from '@coda-console/protocol/friend-packaged-access-v1';
import records from '@coda-console/protocol/schemas/friend-packaged-access/records-v1.json' with { type: 'json' };
import full from '@coda-console/protocol/vectors/friend-packaged-access-v1.json' with { type: 'json' };
import f from '@coda-console/protocol/vectors/friend-packaged-discovery-v1.json' with { type: 'json' };
import * as main from '../../../plugins/friends/main.mjs';
import { createGraphSync } from '../../../plugins/friends/lib/graph-sync.mjs';
import * as client from '../../../plugins/receiver/main.mjs';
import * as gatewayC from '../../../plugins/receiver/packaged.mjs';
import { start, stop } from '../../../plugins/friends/packaged.mjs';

const { activate, deactivate, friendRounds } = main;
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
const gateway = (owner, machine, id) => ({ kind, owner, machine, id, profile, enabled: true, streams: { ...records.gateway.streams } });
const live = () => new AbortController().signal;
const link = (author, machine) => ({ author, machine, until: f.selected.cCert.until, bound: true, certified: true, mode: 'node',
  node: 'node:receiver', peerNode: 'receiver', scope: space });
const anchorOf = ({ from, until }) => ({ spec: { author: p }, status: {
  blocked: [], friends: [link(r, c)], certificate: { root: p, key: b, active: true, from, until },
} });
const accord = anchorOf(f.selected.bCert);

// 原图谱服务和临时 SQLite。宿主仅把单跳图谱流接到对应好友的服务。
export function host(t, author = p, machine = b, owner = full.target.sender, protocols, gatewayId) {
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
    async put(ref, value) {
      if (ref.kind === kind) {
        record = { kind, owner, id: gatewayId ?? randomUUID() };
        if (protocols) protocols.put({ kind, id: record.id, ...value }, 'friends', ref.key);
      }
      return ref.kind === kind ? record : {};
    },
    async watch(type, cb, options) {
      if (type === 'coda/accord@1' && options.id === 'local') this.onAccord = cb;
      if (type === kind) {
        this.gatewayChanged = cb;
        cb({ type: 'ADDED', id: record.id });
      }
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
      const peer = { author, machine, context, tunnelId: randomUUID() };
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

export async function pair(t, api, receiver, provider, machine, origin, anchor, graph = main.graphSync, app = main) {
  const p = provider.author, b = (anchor ?? accord).status.certificate.key;
  const other = origin ?? host(t, receiver.author, machine);
  const sync = origin ? client.graphSync : createGraphSync(other, { dir: other.plugin.state });
  if (!origin) {
    await sync.start();
    t.after(() => sync.stop());
  }
  const author = receiver.author;
  sync.onAccord({ entry: { spec: { author }, status: {
    certificate: { root: author, key: machine, active: false }, friends: [link(p, b)],
  } } });
  await other.push(author, receiver);
  api.peers.set(author, other.endpoint);
  await api.push(p, provider);
  graph.onAccord({ entry: anchor ?? { ...accord, status: { ...accord.status,
    friends: [...api.peers.keys()].map(root => link(root, root === r ? c : machine)) } } });
  await graph.sync();
  assert.equal(app.friendRounds().current(p, author, machine)?.roundId, receiver.body.roundId);
}

export async function registerProvider(t, api, key) {
  const used = new Set();
  const signLocated = t.mock.fn(answer => {
    assert.equal(answer.result.action, 'locate');
    return signed('Reply', answer, key).sig;
  });
  const consumeLocate = t.mock.fn(({ audience, r, proofId }) => {
    const key = audience + r + proofId;
    if (used.has(key)) return false;
    used.add(key);
    return true;
  });
  return registerGateway(api, { signLocated, consumeLocate });
}

export async function registerGateway(api, { signLocated, consumeLocate }, register = start) {
  const handoff = new WeakMap();
  const capabilities = { profile, signLocated, consumeLocate, evidenceFor(req) {
    const value = handoff.get(req);
    handoff.delete(req);
    return value;
  } };
  const registration = await register(api, capabilities);
  assert.deepEqual([...api.handlers.keys()], Object.keys(records.gateway.streams));
  function delivery(name, value, evidence, ctx = {}, body = canonical(value)) {
    const req = new Request('http://local/', { method: 'POST', headers, body });
    handoff.set(req, evidence);
    return () => api.handlers.get(name)(req, { record: api.record, signal: live(), ...ctx });
  }
  const send = (...args) => delivery(...args)();
  return { registration, capabilities, delivery, send, signLocated, consumeLocate };
}

// 四机回环只通过网关原订阅送入 Accord，等第一次单跳对齐结束。
export async function gatewayHost(t, local, peer, anchor, remoteClaim, localClaim, app = main) {
  const api = host(t, localClaim.author, local.cert.key, local.id, null, local.record.id);
  const open = api.openTunnel, aligned = Promise.withResolvers();
  api.openTunnel = async input => {
    const stream = await open(input);
    stream.once('close', aligned.resolve);
    return stream;
  };
  await app.activate(api);
  t.after(async () => { await (app === main ? stop() : gatewayC.stop()); app.deactivate(); });
  api.onAccord({ type: 'ADDED', entry: { ...anchor, status: { ...anchor.status, friends: [] } } });
  await api.ready;
  await pair(t, api, remoteClaim, localClaim, peer.cert.key, null, anchor, { onAccord: api.onAccord, sync: () => aligned.promise }, app);
  return api;
}

export async function registeredReceiver(t, c, b, anchor, [receiver, provider]) {
  const api = await gatewayHost(t, c, b, anchor, provider, receiver, client);
  return registerGateway(api, {}, gatewayC.start);
}

async function setup(t, origin, cert = f.selected.bCert) {
  const accord = anchorOf(cert);
  let now = full.now;
  t.mock.method(Date, 'now', () => now);
  const api = host(t);
  await activate(api);
  t.after(async () => { await stop(); deactivate(); });
  main.graphSync.onAccord({ entry: { ...accord, status: { ...accord.status, friends: [] } } });
  await api.ready;
  await pair(t, api, full.manage.receiver, full.manage.provider, c, origin, accord);
  const { registration, capabilities, delivery, send, signLocated, consumeLocate } = await registerProvider(t, api, keys.b);
  const local = { id: api.record.owner, key: b, root: p, space, cert,
    record: gateway(api.record.owner, b, api.record.id) };
  const member = { id, key: a, root: p, space, cert: hint.aCert, profile, enabled: true,
    record: { kind: records.host.name, id, owner: id, machine: a, profile, enabled: true, streams: records.host.streams } };
  const lease = new AbortController();
  const management = { local, signal: live(), leaseSignal: lease.signal, members: [member],
    source: { origin: 'holder-management', id, key: a, root: p, space } };
  const friend = full.target.friend;
  const peer = { ...friend, id: randomUUID(), recordId: randomUUID(), endpoint: 'receiver', cert: f.selected.cCert };
  const openAccept = t.mock.fn(() => json(f.discovered));
  const inbound = value => ({ local, peer, roundId, endpoint: 'provider', signal: live(), deadline: value.exp,
    openAccept: value.command.action === 'discover' ? openAccept : undefined,
    source: { origin: 'friend', friend, consumedRequestHash: digest(value) } });
  const enter = (value, evidence = inbound(value), ctx) => send('incoming-discovery', value, evidence, ctx);
  const offer = (value = hint, evidence = management) => send('hint', value, evidence);
  async function locate(value = request(f.locate), evidence) {
    const res = await enter(value, evidence);
    const reply = wire.decode('Reply', await res.bytes());
    wire.checkReply(reply, value, now);
    return reply.result.data.hints;
  }
  return { api, registration, capabilities, local, management, member, lease, inbound, peer, delivery, send, enter, offer, locate,
    signLocated, consumeLocate, openAccept, tick: () => ++now };
}

async function anotherFriend(t, api) {
  // 第二个真实签名根也已对齐同一个轮号，能合法 locate，但看不到 R 的提示。
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const other = 'ed25519:' + Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  const machine = f.locate.d;
  await pair(t, api, signed('Claim', { ...full.manage.receiver, author: other }, privateKey),
    signed('Claim', { ...full.manage.provider, id: other }, keys.p), machine);
  return { other, privateKey, machine };
}

const scope = { profile, space, r, p, roundId, b };
function empty(source, expected = scope) {
  assert.deepEqual(source.list(expected, []), []);
  assert.equal(source.lookup(expected, a), undefined);
}

test('B 只交接本次范围的提示副本，候选与普通请求无读口', async t => {
  const x = await setup(t);
  const { source, addressContext } = x.registration;
  assert.deepEqual(Object.keys(source).sort(), ['list', 'lookup']);
  assert.equal(addressContext({ gateways: [x.api.record], signal: live() }).source, undefined);
  assert.equal(x.api.handlers.get('hint').source, undefined);
  await x.offer();
  for (const key of Object.keys(scope)) empty(source, { ...scope, [key]: 'other' });
  assert.equal(source.lookup(scope, b), undefined);
  assert.deepEqual(source.list(scope, [{ author: a }]), []);
  const [listed] = source.list(scope, []);
  const found = source.lookup(scope, a);
  assert.ok(found.signal instanceof AbortSignal && !found.signal.aborted);
  const original = { hint, id, until: Math.min(hint.exp, x.local.cert.until), signal: found.signal };
  for (const row of [listed, found]) {
    assert.deepEqual(row, original);
    row.hint.aCert.sig = '';
    row.hint.a = b;
    row.until = 0;
    row.id = b;
  }
  assert.deepEqual(source.list(scope, []), [original]);
  assert.deepEqual(source.lookup(scope, a), original);
  assert.deepEqual(await x.locate(), [hint]);
});

test('B 两次并存登记各读自己的提示，失效和重建不复活旧读口', async t => {
  const x = await setup(t);
  const { source } = x.registration;
  const other = await import('../../../plugins/friends/packaged.mjs?other');
  const api = host(t);
  const { registration: second, send } = await registerGateway(api, x.capabilities, other.start);
  t.after(() => other.stop());
  await x.offer();
  empty(second.source);
  const first = source.lookup(scope, a);
  const next = signed('Hint', { ...hint, iat: x.tick() }, keys.a);
  const local = { ...x.local, record: { ...x.local.record, id: api.record.id } };
  await send('hint', next, { ...x.management, local });
  const secondOffer = second.source.lookup(scope, a);
  assert.deepEqual(secondOffer.hint, next);
  assert.deepEqual(source.list(scope, []), [first]);
  api.gatewayChanged({ type: 'DELETED', id: api.record.id });
  assert.ok(secondOffer.signal.aborted);
  empty(second.source);
  assert.ok(!first.signal.aborted);
  await stop();
  assert.ok(first.signal.aborted);
  const rebuilt = await start(x.api, x.capabilities);
  empty(rebuilt.source);
  x.local.record.id = x.api.record.id;
  await x.offer();
  assert.deepEqual(rebuilt.source.lookup(scope, a).hint, hint);
  empty(source);
});

test('B 复核沿用同证租期信号，旧快照不续期，换证和撤回作废', async t => {
  const x = await setup(t);
  const { source } = x.registration;
  await x.offer(signed('Hint', { ...hint, exp: full.now + 2 }, keys.a));
  const [first] = source.list(scope, []);
  await x.offer(signed('Hint', { ...hint, iat: x.tick() }, keys.a));
  const current = source.lookup(scope, a);
  assert.equal(current.signal, first.signal);
  x.tick();
  assert.equal(first.until, Date.now());
  assert.ok(current.until > first.until && !first.signal.aborted);
  const changed = await replaceCertificate(x);
  assert.ok(first.signal.aborted);
  const replacement = source.lookup(scope, a);
  assert.deepEqual(replacement.hint, changed);
  await x.offer(signed('Hint', { ...changed, state: 'withdraw', iat: x.tick() }, keys.a),
    { ...x.management, members: [{ ...x.member, cert: changed.aCert }] });
  assert.ok(replacement.signal.aborted);
  await assert.rejects(x.offer(), /conflict/);
  empty(source);
});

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
  const { other, privateKey, machine } = await anotherFriend(t, x.api);
  const value = request(f.locate, { r: other, c: machine }, privateKey);
  const ev = x.inbound(value);
  ev.source.friend = { ...ev.source.friend, rootAuthor: other, bindingAuthor: other, author: other, machine };
  ev.peer = { ...ev.peer, ...ev.source.friend,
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
    { ...m, local: { ...local, cert: { ...local.cert, sig: hint.aCert.sig } } },
    { ...m, local: { ...local, cert: signed('Cert', { ...local.cert, until: local.cert.until + 1 }, keys.p) } },
    { ...m, leaseSignal: m.signal }, { ...m, leaseSignal: AbortSignal.abort() }, { ...m, signal: undefined },
  ]) await assert.rejects(x.offer(hint, evidence));
  await assert.rejects(x.offer(signed('Hint', { ...hint, iat: full.now - 1, exp: full.now }, keys.a)));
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

test('提示只认本机当前身份与封禁，交接投影不能补缺或冲突', async t => {
  const x = await setup(t);
  const { graphSync } = main;
  const supplied = { ...x.management, accord };
  for (const author of [p, b, r, a]) {
    const entry = { ...accord, status: { ...accord.status, blocked: [{ author }] } };
    await assert.rejects(x.offer(hint, { ...supplied, accord: entry }), /forbidden/);
    graphSync.onAccord({ entry });
    await assert.rejects(x.offer(hint, supplied), /forbidden/);
    graphSync.onAccord({ entry: accord });
  }
  assert.deepEqual(await x.locate(), []);
  for (const patch of [{ active: false }, { key: c }, { root: r }, null]) {
    const entry = anchorOf(x.local.cert);
    entry.status.certificate = patch && { ...entry.status.certificate, ...patch };
    graphSync.onAccord({ entry });
    if (patch?.key) {
      await graphSync.sync();
      assert.equal(friendRounds().current(p, r).roundId, roundId);
    }
    await assert.rejects(x.offer(hint, supplied), /forbidden/);
  }
  graphSync.onAccord({ type: 'DELETED', entry: accord });
  await assert.rejects(x.offer(hint, supplied), /forbidden/);
  graphSync.onAccord({ entry: accord });
  await assert.rejects(x.offer(), /forbidden/);
  await graphSync.sync();
  await x.offer();
  await x.api.push(p, signed('Claim', { author: p, kind: 'coda/friend-close',
    id: r + '/' + roundId, version: 1, body: { roundId } }, keys.p));
  await assert.rejects(x.offer(), /forbidden/);
});

test('B 入站本机封禁或通道失效，旧投影不能放行', async t => {
  const x = await setup(t);
  await x.offer();
  for (const patch of [
    ...[p, b, r, c].map(author => ({ blocked: [{ author }] })),
    { friends: [{ ...link(r, c), scope: 'other' }] },
    { friends: [] },
  ]) {
    main.graphSync.onAccord({ entry: { ...accord, status: { ...accord.status, ...patch } } });
    for (const value of [f.locate, f.discover])
      await assert.rejects(x.enter(value, { ...x.inbound(value), accord }), /forbidden/);
  }
  assert.equal(x.signLocated.mock.callCount() + x.consumeLocate.mock.callCount() + x.openAccept.mock.callCount(), 0);
});

test('B 入站按本机封禁过滤 A，冲突投影不能签答或委托', async t => {
  const x = await setup(t);
  await x.offer();
  const denied = { ...accord, status: { ...accord.status, blocked: [{ author: a }] } };
  for (const supplied of [denied, accord]) {
    main.graphSync.onAccord({ entry: supplied === denied ? accord : denied });
    for (const base of [f.locate, f.discover]) {
      const value = request(base);
      await assert.rejects(x.enter(value, { ...x.inbound(value), accord: supplied }), /forbidden/);
    }
  }
  assert.equal(x.signLocated.mock.callCount(), 0);
  assert.deepEqual(await x.locate(), []);
  await assert.rejects(x.enter(f.discover), /forbidden/);
  assert.equal(x.openAccept.mock.callCount(), 0);
});

test('B 只认本侧 linkId 和已绑定的对端节点', async t => {
  const x = await setup(t);
  const channel = { ...link(r, c), mode: 'link', linkId: 'guest', node: 'link:guest' };
  main.graphSync.onAccord({ entry: { ...accord, status: { ...accord.status, friends: [channel] } } });
  const ev = x.inbound(f.locate);
  ev.source.friend = { ...ev.source.friend, channel: channel.node };
  ev.peer = { ...ev.peer, channel: channel.node };
  assert.deepEqual(await x.locate(f.locate, ev), []);
  for (const patch of [{ linkId: 'other' }, { peerNode: 'other' }]) {
    main.graphSync.onAccord({ entry: { ...accord, status: { ...accord.status, friends: [{ ...channel, ...patch }] } } });
    await assert.rejects(x.enter(f.locate, ev), /forbidden/);
  }
  assert.equal(x.consumeLocate.mock.callCount(), 1);
});

test('仅 mutual、错误摘要、来历、签名、受众、旧端、取消及混档零派发', async t => {
  const x = await setup(t);
  await x.offer();
  for (const value of [f.locate, f.discover]) {
    for (const change of [
      ev => delete ev.source.consumedRequestHash, ev => ev.source.consumedRequestHash = digest(f.route),
      ev => ev.source.origin = 'holder-management', ev => ev.source.friend.bindingAuthor = p,
      ev => ev.peer.rootAuthor = p, ev => ev.source.friend.machine = a, ev => ev.peer.endpoint = 'other', ev => delete ev.endpoint,
      ev => ev.source.friend.scope = ev.peer.scope = 'other', ev => ev.endpoint = ev.peer.endpoint,
      ev => ev.peer.machine = a, ev => delete ev.peer.id, ev => ev.peer.recordId = 'other',
      ev => ev.roundId = '1'.repeat(32), ev => ev.peer.mutual = true,
      ev => ev.local.cert = signed('Cert', { ...ev.local.cert, from: ev.local.cert.from - 1 }, keys.p),
      ev => ev.peer.cert = signed('Cert', { ...ev.peer.cert, until: ev.peer.cert.until + 1 }, keys.r),
      ev => ev.accord = { ...accord, status: { ...accord.status, friends: [] } },
      ev => delete ev.local.record.streams.select,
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
  await assert.rejects(x.send('forward-discovery', f.discovering, x.inbound(f.discover)), /forbidden/);
  assert.equal(x.signLocated.mock.callCount() + x.consumeLocate.mock.callCount() + x.openAccept.mock.callCount(), 0);
});

test('B 额外投影须完整且与核销交接一致，不能替代核销', async t => {
  const x = await setup(t);
  await x.offer();
  const { id, recordId } = x.peer;
  const projection = { mutual: true, online: true, localKey: b, localRoot: p, root: r, record: gateway(id, c, recordId) };
  for (const value of [f.locate, f.discover]) {
    for (const change of [
      ...Object.keys(projection).map(key => ev => delete ev.peer[key]),
      ev => delete ev.source.consumedRequestHash, ev => ev.peer.recordId = randomUUID(), ev => ev.peer.id = randomUUID(),
      ev => ev.peer.online = false, ev => ev.peer.mutual = false, ev => ev.peer.root = p,
      ev => ev.peer.localKey = a, ev => ev.peer.localRoot = r, ev => ev.peer.record.profile = full.hint.profile,
      ev => delete ev.peer.record.streams['incoming-use'],
    ]) {
      const ev = x.inbound(value);
      ev.peer = { ...ev.peer, ...structuredClone(projection) };
      change(ev);
      await assert.rejects(x.enter(value, ev), /forbidden/);
    }
  }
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
  const cert = cause === 'B 证书到期' ? signed('Cert', { ...f.selected.bCert, until: full.now + 1 }, keys.p) : f.selected.bCert;
  const x = await setup(t, null, cert);
  const { graphSync } = main;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await x.offer(cause === '租约到期' ? signed('Hint', { ...hint, exp: full.now + 1 }, keys.a) : hint);
  const snapshot = x.registration.source.lookup(scope, a);
  const opened = Promise.withResolvers(), response = Promise.withResolvers();
  x.openAccept.mock.mockImplementation((record, name, options) => {
    opened.resolve(options.signal);
    return response.promise;
  });
  const pending = x.enter(f.discover);
  const signal = await opened.promise;
  if (cause === '撤回') await x.offer(signed('Hint', { ...hint, iat: x.tick(), state: 'withdraw' }, keys.a));
  if (cause === '续租') {
    await x.offer(signed('Hint', { ...hint, iat: x.tick() }, keys.a), { ...x.management, leaseSignal: live() });
    x.lease.abort();
  }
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
  assert.equal(snapshot.signal.aborted, cause !== '续租');
  if (cause !== '续租') empty(x.registration.source);
  response.resolve(json(f.discovered));
  if (cause === '续租') assert.deepEqual(await (await pending).json(), f.discovered);
  else await assert.rejects(pending);
  assert.equal(x.openAccept.mock.callCount(), 1);
});

// 在两份独立的 friends 登记之间模拟宿主。每次挑战单独签，消费后仅交接本次绑定结果。
function exchange(value, local, remote) {
  const requestHash = digest(value);
  const query = signed('GatewayQuery', { ...f.selection.query, senderRecordId: local.record.id, recordId: remote.record.id,
    requestHash, nonce: randomUUID().replaceAll('-', '') }, keys.c);
  const incoming = { kind, id: remote.record.id, name: 'incoming-discovery', method: 'POST', suffix: '', search: '' };
  const now = Date.now();
  function binding(self, other, endpoint, target, direction, facts) {
    const peer = { machine: other.key, author: other.root, rootAuthor: other.root, bindingAuthor: other.root, cert: other.cert,
      channel: 'node:' + target, endpoint: target, scope: space };
    const snapshot = { local: self, record: self.record, peer, direction, endpoint };
    const round = facts.current(self.root, other.root, other.key);
    const expected = { current: true, profile, direction, endpoint, root: self.root, key: self.key, serviceID: self.id,
      recordId: self.record.id, peerRecordId: other.record.id, peer, round: { state: 'active', roundId: round.roundId } };
    return [snapshot, expected];
  }
  wire.checkMutualQuery(wire.decodeMutualQuery(incoming, Buffer.from(canonical(query))),
    ...binding(remote, local, 'provider', 'receiver', 'incoming', friendRounds()), now);
  const proof = signed('GatewayProof', { ...f.selection.proof, requestHash: digest(query), recordId: remote.record.id }, keys.b);
  const [snapshot, expected] = binding(local, remote, 'receiver', 'provider', 'outgoing', client.friendRounds());
  wire.checkMutualProof(wire.decode('GatewayProof', Buffer.from(canonical(proof))), query, snapshot,
    { ...expected, pending: digest(query), requestHash }, now);
  const consumed = { requestHash, profile, roundId: query.roundId, b: query.audience, channel: snapshot.peer.channel,
    scope: query.scope, endpoint: query.receiverEndpoint, sender: query.sender, serviceID: proof.serviceID,
    senderRecordId: query.senderRecordId, recordId: query.recordId, exp: proof.exp };
  return { query, consumed, peer: snapshot.peer, endpoint: snapshot.endpoint };
}

async function connected(t, same = false) {
  const api = host(t, r, c, f.selection.query.sender);
  await client.activate(api);
  t.after(async () => { await gatewayC.stop(); client.deactivate(); });
  const x = await setup(t, api);
  await api.ready;
  api.peers.set(p, x.api.endpoint);
  const { from, until } = f.selected.cCert;
  const channel = { ...link(p, b), until: x.local.cert.until, node: 'node:provider', peerNode: 'provider' };
  const anchor = { spec: { author: r }, status: { blocked: [], friends: [channel], certificate: { root: r, key: c, active: true, from, until } } };
  api.onAccord({ entry: anchor });
  await client.graphSync.sync();
  assert.equal(client.friendRounds().current(r, p, b)?.roundId, roundId);
  const handoff = new WeakMap();
  const signSelected = t.mock.fn(answer => signed('Selected', answer, keys.c).sig);
  const capabilities = { profile, signSelected, evidenceFor(req) {
    const value = handoff.get(req);
    handoff.delete(req);
    return value;
  } };
  await gatewayC.start(api, capabilities);
  assert.deepEqual([...api.handlers.keys()], Object.keys(records.gateway.streams));
  const local = { id: api.record.owner, key: c, root: r, space: f.selectionOwner.space, cert: f.selected.cCert,
    record: gateway(api.record.owner, c, api.record.id) };
  const member = { id: local.id, key: c, root: r, space: local.space, cert: local.cert, profile, enabled: true };
  const sender = same ? member : { ...member, id: randomUUID(), key: f.route.d, cert: f.selectionOwner.dCert };
  const route = { ...f.route, d: sender.key };
  const owner = value => signed('Owner', { ...f.selectionOwner, d: sender.key, dCert: sender.cert,
    requestHash: digest(value) }, same ? keys.c : keys.d);
  const pending = new WeakMap();
  async function deliver(ref, name, options) {
    const value = wire.decodeStream({ kind, name: 'incoming-discovery', method: options.method,
      suffix: '', search: '', profile }, options.body);
    const query = pending.get(this);
    assert.ok(pending.delete(this));
    assert.equal(query.requestHash, digest(value));
    const ev = x.inbound(value);
    ev.source.consumedRequestHash = query.requestHash;
    ev.peer = { ...ev.peer, id: query.sender, recordId: query.senderRecordId };
    ev.deadline = query.exp;
    return x.delivery('incoming-discovery', value, ev, { signal: options.signal }, options.body)();
  }
  const openStream = t.mock.fn(deliver);
  const mutual = t.mock.fn(exchange);
  function evidence(value) {
    const { query, consumed, peer, endpoint } = mutual(value, local, x.local);
    const source = { origin: 'native-owner', id: sender.id, key: sender.key, root: r, space: local.space, cert: sender.cert };
    if (!value.command) {
      const selected = { ...peer, id: consumed.serviceID, root: peer.rootAuthor, localKey: local.key, localRoot: local.root,
        record: x.local.record, mutual: true, online: api.peers.get(p) === x.api.endpoint };
      return { ...structuredClone({ local, source, peers: [selected], members: same ? [member] : [sender, member] }),
        signal: live(), consumed };
    }
    pending.set(peer, query);
    return { ...structuredClone({ source, local, peer, endpoint, consumed }), signal: live(), openStream: openStream.bind(peer) };
  }
  function send(value, ev = evidence(value), proof = owner(value), name = value.command ? 'forward-discovery' : 'select') {
    const req = new Request('http://local/', { method: 'POST', headers, body: canonical({ request: value, owner: proof }) });
    if (ev) handoff.set(req, ev);
    return api.handlers.get(name)(req, { record: api.record, signal: live(), caller: sender });
  }
  function sent(...values) {
    assert.equal(openStream.mock.callCount(), values.length);
    values.forEach((value, i) => {
      const args = openStream.mock.calls[i].arguments;
      const path = [channel.node, space, kind, x.local.record.id].map(encodeURIComponent).join('/');
      assert.deepEqual(args, [{ kind: 'coda/accord@1', id: 'local' }, 'friend', { method: 'POST', headers,
        suffix: '/' + path + '/streams/incoming-discovery', body: Buffer.from(canonical(value)), signal: args[2].signal }]);
    });
  }
  return { ...x, apiC: api, capabilitiesC: capabilities, anchor, mutual, send, sent, deliver, openStream, signSelected, evidence, owner, route };
}

for (const same of [false, true]) test('两端登记，空定位、本人发现、翻页和撤回 D=C ' + same, async t => {
  const x = await connected(t, same);
  const { route } = x;
  const selected = await (await x.send(route)).json();
  wire.checkSelected(selected, route, full.now);
  assert.equal(x.mutual.mock.callCount(), 1);
  assert.equal(x.mutual.mock.calls[0].result.consumed.requestHash, digest(route));
  if (!same) assert.deepEqual(selected, f.selected);
  assert.equal(x.signSelected.mock.callCount(), 1);
  x.sent();
  assert.equal(x.consumeLocate.mock.callCount() + x.signLocated.mock.callCount() + x.openAccept.mock.callCount(), 0);
  const locate = () => request(f.locate, { d: route.d, b: selected.b });
  async function checked(value) {
    const count = x.mutual.mock.callCount(), opened = x.openStream.mock.callCount();
    const bytes = await (await x.send(value)).bytes();
    assert.equal(x.mutual.mock.callCount(), count + 1);
    assert.equal(x.mutual.mock.calls.at(-1).result.consumed.requestHash, digest(value));
    assert.equal(x.openStream.mock.callCount(), opened + 1);
    const reply = wire.decode('Reply', bytes);
    assert.equal(Buffer.from(bytes).toString(), canonical(reply));
    wire.checkReply(reply, value, Date.now());
    return reply;
  }
  const empty = locate();
  assert.deepEqual((await checked(empty)).result.data.hints, []);
  await x.offer();
  const value = same ? locate() : f.locate;
  const located = await checked(value);
  if (!same) assert.deepEqual(located, f.located);
  assert.deepEqual(located.result.data.hints, [hint]);
  const [offer] = located.result.data.hints;
  const discover = same ? request(f.discover, { d: route.d, audience: offer.a }) : f.discover;
  const page = request(discover, { command: { ...discover.command, cursor: 'next' } });
  for (const op of [discover, page]) {
    const reply = structuredClone(f.discovered);
    reply.result.data.cursor = op === discover ? 'next' : null;
    const answer = signed('Reply', { ...reply, requestHash: digest(op) }, keys.a);
    x.openAccept.mock.mockImplementation(() => json(answer));
    await assert.rejects(x.send(op, x.evidence(op === discover ? value : discover)));
    assert.deepEqual(await checked(op), answer);
    assert.deepEqual(answer.result.data.items.map(row => row.supported), [false]);
    assert.deepEqual(x.openAccept.mock.calls.at(-1).arguments[2].body, Buffer.from(canonical(op)));
    await assert.rejects(x.send(op), /replay/);
  }
  await x.offer(signed('Hint', { ...hint, iat: x.tick(), state: 'withdraw' }, keys.a));
  const after = locate();
  assert.deepEqual((await checked(after)).result.data.hints, []);
  x.sent(empty, value, discover, page, after);
  assert.equal(x.openAccept.mock.callCount(), 2);
});

test('同轮号另一位好友的提示不向 R 返回，也不能借它定向委托', async t => {
  const x = await connected(t);
  const { other } = await anotherFriend(t, x.api);
  await x.offer(signed('Hint', { ...hint, r: other }, keys.a));
  assert.deepEqual((await (await x.send(f.locate)).json()).result.data.hints, []);
  await assert.rejects(x.send(f.discover));
  x.sent(f.locate, f.discover);
  assert.equal(x.openAccept.mock.callCount(), 0);
});

test('互认后同一 B 的另一条本地通道排到首位，仍只走已核通道', async t => {
  const x = await connected(t);
  const ev = x.evidence(f.locate);
  const { friends } = structuredClone(x.anchor.status);
  const other = t.mock.fn();
  friends.push({ ...friends[0], mode: 'link', linkId: 'new', node: 'link:new', updatedAt: full.now });
  x.apiC.onAccord({ entry: { ...x.anchor, status: { ...x.anchor.status, friends } } });
  await assert.rejects(x.send(f.locate, { ...x.evidence(f.locate), peers: [{ ...ev.peer, channel: 'link:new', openStream: other }] }));
  assert.deepEqual((await (await x.send(f.locate, ev)).json()).result.data.hints, []);
  x.sent(f.locate);
  assert.equal(other.mock.callCount(), 0);
});

test('C 本机封禁、绑定或机证失效时旧投影不能签选路或开流，反向冲突也拒绝', async t => {
  const x = await connected(t);
  const { certificate, friends: [channel] } = x.anchor.status;
  for (const patch of [
    ...[r, c, f.route.d, p, b].map(author => ({ blocked: [{ author }] })),
    { friends: [channel, channel] }, { friends: [] }, { certificate: null },
    { certificate: { ...certificate, from: certificate.from + 1 } },
    { certificate: { ...certificate, until: certificate.until - 1 } },
    ...[{ scope: 'other' }, { peerNode: 'other' }, { node: 'link:x' }, { machine: a },
      { bindingAuthor: r }, { until: channel.until - 1 }, { bound: false }, { conflict: true },
    ].map(change => ({ friends: [{ ...channel, ...change }] })),
  ]) {
    const bad = { ...x.anchor, status: { ...x.anchor.status, ...patch } };
    for (const value of [f.route, f.locate]) {
      await assert.rejects(x.send(value, { ...x.evidence(value), accord: bad }), /forbidden/);
    }
    const inputs = [f.route, f.locate].map(value => [value, x.evidence(value)]);
    x.apiC.onAccord({ entry: bad });
    for (const [value, ev] of inputs) await assert.rejects(x.send(value, { ...ev, accord: x.anchor }), /forbidden/);
    x.apiC.onAccord({ entry: x.anchor });
    await client.graphSync.sync();
  }
  assert.equal(x.signSelected.mock.callCount(), 0);
  x.sent();
});

for (const cause of ['封禁', '解绑']) test('C 等待及首读前' + cause + '，旧投影不能交付', async t => {
  const x = await connected(t);
  const send = value => x.send(value, { ...x.evidence(value), accord: x.anchor });
  const selected = await send(f.route), located = await send(f.locate);
  const opened = Promise.withResolvers(), release = Promise.withResolvers();
  x.openStream.mock.mockImplementation(async function (...args) {
    const response = await x.deliver.call(this, ...args);
    opened.resolve();
    await release.promise;
    return response;
  });
  const next = request(f.locate);
  const rejected = assert.rejects(send(next));
  await opened.promise;
  const patch = cause === '封禁' ? { blocked: [{ author: f.route.d }] } : { friends: [] };
  x.apiC.onAccord({ entry: { ...x.anchor, status: { ...x.anchor.status, ...patch } } });
  release.resolve();
  await rejected;
  await assert.rejects(selected.bytes());
  await assert.rejects(located.bytes());
  x.sent(f.locate, next);
});

test('宿主已完成 select 只验本次签答，不重签、不借选路证明', async t => {
  const x = await connected(t);
  const ev = { ...x.evidence(f.route), selected: f.selected };
  const other = { ...f.route, nonce: '8'.repeat(32) };
  await assert.rejects(x.send(other, { ...x.evidence(other), selected: f.selected }));
  assert.deepEqual(await (await x.send(f.route, ev, f.selectionOwner)).json(), f.selected);
  await assert.rejects(x.send(f.route), /replay/);
  await assert.rejects(x.send(f.locate, ev));
  assert.equal(x.signSelected.mock.callCount(), 0);
  x.sent();
});

test('C 缺本次消费、错绑定、旧端、混档、非机主或证书变更均零出站', async t => {
  const x = await connected(t);
  for (const value of [f.route, f.locate, f.discover]) {
    const owner = x.owner(value);
    await assert.rejects(x.send(value, null));
    for (const change of [
      ev => delete ev.consumed, ev => ev.consumed.requestHash = digest(owner),
      ev => ev.local.record.enabled = false, ev => delete ev.local.record.streams.hint, ev => ev.signal = AbortSignal.abort(),
      ev => (ev.peer ?? ev.peers[0]).bindingAuthor = r, ev => (ev.peer ?? ev.peers[0]).rootAuthor = r,
      ev => (ev.peer ?? ev.peers[0]).author = r,
      ev => ev.consumed.b = a, ev => ev.consumed.roundId = '1'.repeat(32),
      ev => ev.consumed.channel = 'link:z', ev => ev.consumed.scope = 'other', ev => ev.consumed.endpoint = 'other',
      ev => ev.consumed.sender = randomUUID(), ev => ev.consumed.senderRecordId = randomUUID(),
      ev => ev.consumed.profile = full.hint.profile, ev => ev.consumed.exp = full.now,
      ev => ev.source.origin = 'plugin', ev => ev.source.root = p, ev => ev.source.space = space,
      ...value.command ? [
        ev => delete ev.openStream, ev => ev.peer.openStream = assert.fail, ev => delete ev.peer,
        ev => delete ev.endpoint, ev => ev.endpoint = ev.peer.endpoint, ev => ev.peer.endpoint = 'other',
        ev => ev.direction = 'incoming', ev => ev.peer.scope = ev.consumed.scope = 'other',
        ev => ev.peer.cert = signed('Cert', { ...ev.peer.cert, until: ev.peer.cert.until + 1 }, keys.p),
        ev => ev.peer.machine = a, ev => ev.peer.cert = ev.local.cert, ev => ev.source.id = ev.local.id,
        ev => delete ev.source.cert, ev => ev.source.cert = signed('Cert', { ...owner.dCert, until: owner.exp }, keys.r),
        ev => ev.consumed.exp = owner.exp + 1, ev => delete ev.consumed.serviceID, ev => ev.consumed.recordId = 'local',
        ev => ev.members = [], ev => ev.peer.mutual = true, ev => ev.peer.online = true, ev => ev.peer.record = x.local.record,
      ] : [
        ev => ev.consumed.serviceID = randomUUID(), ev => ev.consumed.recordId = randomUUID(),
        ev => ev.peers.push({ ...ev.peers[0] }), ev => delete ev.peers, ev => delete ev.members,
        ev => ev.members.push({ ...ev.members[0], id: randomUUID() }),
        ev => ev.members.push({ ...ev.members[1], key: a }),
        ev => ev.members[0].cert = signed('Cert', { ...owner.dCert, until: owner.exp }, keys.r),
        ev => delete ev.members[1].cert, ev => delete ev.peers[0].record.streams['forward-use'],
        ev => ev.peers[0].record.profile = full.hint.profile, ev => ev.peers[0].mutual = false,
        ev => ev.peers[0].online = false,
      ],
    ]) {
      const ev = x.evidence(value);
      change(ev);
      await assert.rejects(x.send(value, ev, owner), String(change));
    }
    await assert.rejects(x.send(value, x.evidence(value), { ...owner, sig: hint.sig }));
    await assert.rejects(x.send(value, x.evidence(value), signed('Owner', { ...owner, requestHash: digest(owner) }, keys.d)));
    await assert.rejects(x.send(value, x.evidence(value), signed('Owner', { ...owner, profile: full.hint.profile }, keys.d)));
  }
  await assert.rejects(x.send(request(f.locate, { profile: full.hint.profile })));
  await assert.rejects(x.send(request(f.locate, { audience: a })));
  await assert.rejects(x.send({ ...f.discover, sig: hint.sig }));
  await assert.rejects(x.send(full.request, x.evidence(full.request), full.owner, 'forward-use'), /unsupported/);
  assert.equal(x.signSelected.mock.callCount(), 0);
  x.sent();
});

test('D=C 的来源 ID 和机证须与本机一致，Owner 同步换证也拒绝', async t => {
  const x = await connected(t, true);
  const value = request(f.locate, { d: c });
  const ev = x.evidence(value);
  await assert.rejects(x.send(value, { ...ev, source: { ...ev.source, id: randomUUID() } }));
  const dCert = signed('Cert', { ...ev.source.cert, until: ev.source.cert.until + 1 }, keys.r);
  const owner = signed('Owner', { ...x.owner(value), dCert }, keys.c);
  await assert.rejects(x.send(value, { ...ev, source: { ...ev.source, cert: dCert } }, owner));
  x.sent();
});

test('C 独立拒绝错摘要、可用项、无效提示、混档应答和坏签名', async t => {
  const x = await connected(t);
  await x.offer();
  const sent = [];
  const failure = { v: 1, profile, error: 'forbidden', effects: 'none' };
  for (const [base, change] of [
    [f.discover, reply => json(signed('Reply', { ...reply, requestHash: digest(f.route) }, keys.a))],
    [f.discover, reply => json(signed('Reply', { ...reply, profile: full.hint.profile }, keys.a))],
    [f.discover, reply => {
      reply.result.data.items.push({ ...reply.result.data.items[0], supported: true });
      return json(signed('Reply', reply, keys.a));
    }],
    [f.discover, reply => json(signed('Reply', { ...reply, audience: b }, keys.b))],
    [f.locate, reply => {
      reply.result.data.hints = [signed('Hint', { ...hint, profile: full.hint.profile }, keys.a)];
      return json(signed('Reply', reply, keys.b));
    }],
    [f.locate, reply => json({ ...reply, sig: hint.sig })],
    [f.locate, () => json({ ...failure, profile: full.hint.profile }, 403)],
    [f.locate, null],
  ]) {
    const value = request(base);
    x.openAccept.mock.mockImplementation(() => json(signed('Reply', { ...f.discovered, requestHash: digest(value) }, keys.a)));
    let received = false;
    x.openStream.mock.mockImplementation(async function (...args) {
      const reply = await (await x.deliver.call(this, ...args)).json();
      received = true;
      return change ? change(reply) : json(failure, 403);
    });
    if (change) await assert.rejects(x.send(value));
    else assert.equal(await (await x.send(value)).text(), canonical(failure));
    assert.ok(received);
    sent.push(value);
  }
  x.sent(...sent);
});

for (const cause of ['关轮', '解绑', '换根', '换证', '断线', '撤回', '互认到期', '停止重登']) test('C 中止在途，切回不收晚答 ' + cause, async t => {
  const x = await connected(t);
  await x.offer();
  const opened = Promise.withResolvers(), response = Promise.withResolvers();
  x.openAccept.mock.mockImplementation((record, name, options) => {
    opened.resolve(options.signal);
    return response.promise;
  });
  const end = new AbortController();
  const ev = x.evidence(f.discover);
  if (cause === '互认到期') {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    ev.consumed.exp = full.now + 1;
  }
  const pending = x.send(f.discover, { ...ev, signal: end.signal });
  const rejected = assert.rejects(pending);
  const signal = await opened.promise;
  if (cause === '撤回') await x.offer(signed('Hint', { ...hint, iat: x.tick(), state: 'withdraw' }, keys.a));
  if (cause === '关轮') await x.apiC.push(r, signed('Claim', { author: r, kind: 'coda/friend-close',
    id: p + '/' + roundId, version: 1, body: { roundId } }, keys.r));
  if (cause === '解绑' || cause === '换根') {
    client.graphSync.onAccord(cause === '换根' ? { type: 'DELETED' }
      : { entry: { ...x.anchor, status: { ...x.anchor.status, friends: [] } } });
    client.graphSync.onAccord({ entry: x.anchor });
  }
  if (cause === '停止重登') {
    await gatewayC.stop();
    await gatewayC.start(x.apiC, x.capabilitiesC);
  }
  if (cause === '互认到期') {
    x.tick();
    t.mock.timers.tick(1);
  }
  if (cause === '换证' || cause === '断线') end.abort();
  assert.equal(signal.aborted, true);
  response.resolve(json(f.discovered));
  await rejected;
  x.sent(f.discover);
  assert.equal(x.openAccept.mock.callCount(), 1);
});

for (const value of [f.locate, f.discover]) {
  const action = value.command.action;
  test('B 返回 Response 后撤回再重报，拒读旧正文 ' + action, async t => {
    const x = await setup(t);
    await x.offer();
    const response = await x.enter(value);
    assert.equal(response.bodyUsed, false);
    await x.offer(signed('Hint', { ...hint, iat: x.tick(), state: 'withdraw' }, keys.a));
    await x.offer(signed('Hint', { ...hint, iat: x.tick() }, keys.a));
    await assert.rejects(response.bytes());
    assert.equal(x.consumeLocate.mock.callCount(), Number(value === f.locate));
    assert.equal(x.signLocated.mock.callCount(), Number(value === f.locate));
    assert.equal(x.openAccept.mock.callCount(), Number(value === f.discover));
  });

  test('B 返回 Response 后原租约结束，拒读旧正文 ' + action, async t => {
    const x = await setup(t);
    await x.offer();
    const response = await x.enter(value);
    x.lease.abort();
    await assert.rejects(response.bytes());
  });

  test('C 返回 Response 后上游取消，拒读旧正文 ' + action, async t => {
    const x = await connected(t);
    await x.offer();
    const end = new AbortController();
    const response = await x.send(value, { ...x.evidence(value), signal: end.signal });
    end.abort();
    await assert.rejects(response.bytes());
    x.sent(value);
  });
}

function replacement(x) {
  const cert = signed('Cert', { ...hint.aCert, until: hint.aCert.until + 1000 }, keys.p);
  const value = signed('Hint', { ...hint, aCert: cert, iat: x.tick() }, keys.a);
  wire.checkCert(hint.aCert, p, a, Date.now());
  wire.checkHint(value, { profile, r, p, roundId, b, a }, Date.now());
  const evidence = { ...x.management, members: [{ ...x.member, cert: { ...cert } }], leaseSignal: live() };
  return { value, evidence };
}

async function replaceCertificate(x) {
  const { value, evidence } = replacement(x);
  const ack = wire.decode('HintAck', await (await x.offer(value, evidence)).bytes());
  assert.equal(ack.hintHash, digest(value));
  assert.equal(x.lease.signal.aborted, false);
  return value;
}

test('B 同钥换证立即取消在途发现，换回原证也不收晚答', async t => {
  const x = await setup(t);
  await x.offer();
  const opened = Promise.withResolvers(), response = Promise.withResolvers();
  x.openAccept.mock.mockImplementationOnce((record, name, options) => {
    opened.resolve(options.signal);
    return response.promise;
  });
  const pending = x.enter(f.discover);
  const signal = await opened.promise;
  const current = await replaceCertificate(x);
  assert.equal(signal.aborted, true);
  const rejected = assert.rejects(pending, { code: 'cancelled' });
  x.lease.abort();
  assert.deepEqual(await x.locate(), [current]);
  const value = request(f.discover);
  const reply = signed('Reply', { ...f.discovered, requestHash: digest(value) }, keys.a);
  x.openAccept.mock.mockImplementation(() => json(reply));
  assert.deepEqual(await (await x.enter(value)).json(), reply);
  await x.offer(signed('Hint', { ...hint, iat: x.tick() }, keys.a), { ...x.management, leaseSignal: live() });
  response.resolve(json(f.discovered));
  await rejected;
  assert.equal(x.openAccept.mock.callCount(), 2);
});

for (const value of [f.locate, f.discover]) test('B 同钥换证拒读原正文 ' + value.command.action, async t => {
  const x = await setup(t);
  await x.offer();
  const response = await x.enter(value);
  assert.equal(response.bodyUsed, false);
  await replaceCertificate(x);
  await assert.rejects(response.bytes(), { code: 'cancelled' });
});

test('B 拒绝换证提示不影响原租约和待读正文', async t => {
  const x = await setup(t);
  const current = signed('Hint', { ...hint, iat: x.tick() }, keys.a);
  await x.offer(current);
  const response = await x.enter(f.discover);
  const { value, evidence } = replacement(x);
  await assert.rejects(x.offer(value, x.management));
  await assert.rejects(x.offer(value, { ...evidence, source: { ...evidence.source, origin: 'friend' } }));
  await assert.rejects(x.offer(signed('Hint', value, keys.b), evidence));
  const cert = signed('Cert', value.aCert, keys.r);
  await assert.rejects(x.offer(signed('Hint', { ...value, aCert: cert }, keys.a),
    { ...evidence, members: [{ ...x.member, cert }] }));
  for (const iat of [hint.iat, current.iat])
    await assert.rejects(x.offer(signed('Hint', { ...value, iat }, keys.a), evidence), { code: 'conflict' });
  assert.deepEqual(await x.locate(), [current]);
  assert.equal(await response.text(), canonical(f.discovered));
  x.lease.abort();
  assert.deepEqual(await x.locate(), []);
});

test('B 同钥换证不打断同轮另一持有机的发现', async t => {
  const x = await setup(t);
  await x.offer();
  const { local, member, management } = x;
  const self = { ...member, key: b, id: local.id, cert: local.cert,
    record: { ...member.record, machine: b, owner: local.id, id: local.id } };
  const same = signed('Hint', { ...hint, a: b, aCert: local.cert }, keys.b);
  await x.offer(same, { ...management, source: { ...management.source, key: b, id: local.id },
    members: [self], leaseSignal: live() });
  const value = request(f.discover, { audience: b });
  const reply = signed('Reply', { ...f.discovered, audience: b, requestHash: digest(value) }, keys.b);
  x.openAccept.mock.mockImplementation(() => json(reply));
  const response = await x.enter(value);
  const current = await replaceCertificate(x);
  assert.deepEqual(await x.locate(), [current, same]);
  assert.equal(await response.text(), canonical(reply));
});

test('B 待读期间正常续租、另一人的撤回不影响本次原文和空定位', async t => {
  const x = await setup(t);
  const { other } = await anotherFriend(t, x.api);
  const empty = await x.enter(request(f.locate));
  await x.offer();
  await x.offer(signed('Hint', { ...hint, r: other }, keys.a));
  const located = await x.enter(f.locate);
  const discovered = await x.enter(f.discover);
  await x.offer(signed('Hint', { ...hint, r: other, iat: x.tick(), state: 'withdraw' }, keys.a));
  await x.offer(signed('Hint', { ...hint, iat: x.tick() }, keys.a), { ...x.management, leaseSignal: live() });
  x.lease.abort();
  for (const [response, reply] of [[located, f.located], [discovered, f.discovered]]) {
    assert.equal(response.status, 200);
    assert.deepEqual(Object.fromEntries(response.headers), headers);
    assert.equal(await response.text(), canonical(reply));
  }
  assert.deepEqual((await empty.json()).result.data.hints, []);
  assert.equal(x.consumeLocate.mock.callCount(), 2);
  assert.equal(x.signLocated.mock.callCount(), 2);
  assert.equal(x.openAccept.mock.callCount(), 1);
});

for (const cause of ['关轮', '解绑', '封禁 A', '封禁 C', '换根切回', '停止重登', '服务变更', '上游取消']) test('B 待读期间 ' + cause, async t => {
  const x = await setup(t);
  const { graphSync } = main;
  await x.offer();
  const end = new AbortController();
  const located = await x.enter(f.locate, undefined, { signal: end.signal });
  const discovered = await x.enter(f.discover, undefined, { signal: end.signal });
  if (cause === '关轮') await x.api.push(p, signed('Claim', { author: p, kind: 'coda/friend-close',
    id: r + '/' + roundId, version: 1, body: { roundId } }, keys.p));
  if (cause === '解绑') graphSync.onAccord({ entry: { ...accord, status: { ...accord.status, friends: [] } } });
  if (cause.startsWith('封禁')) graphSync.onAccord({ entry: { ...accord, status: { ...accord.status,
    blocked: [{ author: cause === '封禁 A' ? a : c }] } } });
  if (cause === '换根切回') {
    graphSync.onAccord({ type: 'DELETED' });
    graphSync.onAccord({ entry: accord });
  }
  if (cause === '停止重登') {
    await stop();
    await start(x.api, x.capabilities);
  }
  if (cause === '服务变更') {
    const id = randomUUID(), { member, management } = x;
    await x.offer(signed('Hint', { ...hint, iat: x.tick() }, keys.a), { ...management,
      source: { ...management.source, id }, members: [{ ...member, id, record: { ...member.record, id, owner: id } }] });
  }
  if (cause === '上游取消') end.abort();
  await assert.rejects(located.bytes());
  await assert.rejects(discovered.bytes());
});

test('B 拉取时复核提示期限，不等定时器触发', async t => {
  const x = await setup(t);
  await x.offer(signed('Hint', { ...hint, exp: full.now + 1 }, keys.a));
  const located = await x.enter(f.locate);
  const discovered = await x.enter(f.discover);
  const snapshot = x.registration.source.lookup(scope, a);
  x.tick();
  await assert.rejects(located.bytes());
  await assert.rejects(discovered.bytes());
  empty(x.registration.source);
  assert.ok(snapshot.signal.aborted);
});

test('B 定位取本次互认和有效提示的较早截止', async t => {
  const x = await setup(t);
  const deadline = full.now + 20000;
  const earlier = signed('Hint', { ...hint, iat: full.now + 1, exp: deadline - 1 }, keys.a);
  for (const offer of [null, hint, earlier]) {
    if (offer === earlier) x.tick();
    if (offer) await x.offer(offer);
    const value = request(f.locate);
    const response = await x.enter(value, { ...x.inbound(value), deadline });
    const reply = wire.decode('Reply', await response.bytes());
    wire.checkReply(reply, value, Date.now());
    assert.equal(reply.exp, offer === earlier ? earlier.exp : deadline);
    assert.deepEqual(reply.result.data.hints, offer ? [offer] : []);
  }
});

test('B 同证续租不延长已签定位期限', async t => {
  const x = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await x.offer(signed('Hint', { ...hint, exp: full.now + 2 }, keys.a));
  const response = await x.enter(f.locate);
  const renewal = signed('Hint', { ...hint, iat: x.tick() }, keys.a);
  await x.offer(renewal, { ...x.management, leaseSignal: live() });
  x.tick();
  await assert.rejects(response.bytes(), { code: 'timeout' });
  assert.deepEqual(await x.locate(), [renewal]);
});

for (const stage of ['截止前', '等待', '待读', '等待计时', '待读计时']) test('B 同证续租不延长原发现期限 ' + stage, async t => {
  const x = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  async function verify(response, value, reply) {
    const bytes = await response.bytes();
    assert.deepEqual(Buffer.from(bytes), Buffer.from(canonical(reply)));
    wire.checkReply(wire.decode('Reply', bytes), value, Date.now());
  }
  const until = full.now + 2;
  await x.offer(signed('Hint', { ...hint, exp: until }, keys.a));
  const original = x.registration.source.lookup(scope, a);
  const opened = Promise.withResolvers(), answer = Promise.withResolvers();
  x.openAccept.mock.mockImplementationOnce((record, name, options) => {
    opened.resolve(options.signal);
    return answer.promise;
  });
  const pending = x.enter(f.discover);
  const signal = await opened.promise;
  const waiting = stage.startsWith('等待');
  if (!waiting) answer.resolve(json(f.discovered));
  const response = waiting ? null : await pending;
  const renewal = signed('Hint', { ...hint, iat: x.tick() }, keys.a);
  await x.offer(renewal, { ...x.management, leaseSignal: live() });
  x.lease.abort();
  assert.equal(signal.aborted, false);
  if (stage === '截止前') return verify(response, f.discover, f.discovered);
  assert.equal(x.tick(), until);
  wire.checkReply(f.discovered, f.discover, Date.now());
  const timed = stage.endsWith('计时');
  if (timed) t.mock.timers.tick(2);
  const stopped = signal.aborted;
  if (waiting) answer.resolve(json(f.discovered));
  await assert.rejects(waiting ? pending : response.bytes(), { code: 'timeout' });
  assert.equal(stopped, timed);
  assert.equal(signal.aborted, true);
  assert.equal(original.signal.aborted, false);
  assert.deepEqual(await x.locate(), [renewal]);
  const value = request(f.discover);
  const reply = signed('Reply', { ...f.discovered, requestHash: digest(value) }, keys.a);
  x.openAccept.mock.mockImplementationOnce(() => json(reply));
  await verify(await x.enter(value), value, reply);
  assert.equal(x.openAccept.mock.callCount(), 2);
});

test('B 读完、取消或无人读取到签答截止均释放本次委托', async t => {
  const x = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await x.offer();
  for (const mode of ['读完', '取消', '到期']) {
    const value = request(f.discover);
    const reply = signed('Reply', { ...f.discovered, requestHash: digest(value), exp: full.now + 1 }, keys.a);
    x.openAccept.mock.mockImplementation(() => json(reply));
    const response = await x.enter(value);
    const { signal } = x.openAccept.mock.calls.at(-1).arguments[2];
    assert.equal(signal.aborted, false);
    if (mode === '读完') assert.equal(await response.text(), canonical(reply));
    if (mode === '取消') await response.body.cancel();
    if (mode === '到期') {
      x.tick();
      t.mock.timers.tick(1);
      assert.equal(response.bodyUsed, false);
    }
    assert.equal(signal.aborted, true);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
    if (mode === '到期') await assert.rejects(response.bytes(), { code: 'timeout' });
  }
});

test('C 已读走 B 的原文，只按 C 已知的本地失效拒绝待读答复', async t => {
  const x = await connected(t);
  await x.offer();
  const located = await x.send(f.locate);
  const discovered = await x.send(f.discover);
  await x.offer(signed('Hint', { ...hint, iat: x.tick(), state: 'withdraw' }, keys.a));
  assert.equal(await located.text(), canonical(f.located));
  await gatewayC.stop();
  await gatewayC.start(x.apiC, x.capabilitiesC);
  await assert.rejects(discovered.bytes());
  x.sent(f.locate, f.discover);
});

test('C 待读空定位仍受原互认截止约束', async t => {
  const x = await connected(t);
  const ev = x.evidence(f.locate);
  ev.consumed.exp = full.now + 1;
  const response = await x.send(f.locate, ev);
  x.tick();
  await assert.rejects(response.bytes(), { code: 'timeout' });
  x.sent(f.locate);
});
