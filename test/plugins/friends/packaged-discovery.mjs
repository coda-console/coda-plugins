// 只在 packaged-cross-root.md 的只读协议归档实验中运行。宿主交接和签答均为替身。
// 经登记的处理器只受理 select、hint 与宿主已截获并消费证明的 locate 封套；discover 由宿主按提示转送。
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

// 签答能力只随单次 locate 的证据交给处理器，不在登记时给出。
export async function registerProvider(t, api, key) {
  const signLocated = t.mock.fn(answer => {
    assert.equal(answer.result.action, 'locate');
    return signed('Reply', answer, key).sig;
  });
  return { ...await registerGateway(api), signLocated };
}

// activate 已按宿主证据登记过一次，这里换成本夹具交证据的登记。
export async function registerGateway(api, register = start, release = stop) {
  await release();
  const handoff = new WeakMap();
  const capabilities = { evidenceFor(req) {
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
  return { registration, capabilities, delivery, send };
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
  return registerGateway(api, gatewayC.start, gatewayC.stop);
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
  const { registration, capabilities, delivery, send, signLocated } = await registerProvider(t, api, keys.b);
  const local = { id: api.record.owner, key: b, root: p, space, cert,
    record: gateway(api.record.owner, b, api.record.id) };
  const member = { id, key: a, root: p, space, cert: hint.aCert, profile, enabled: true,
    record: { kind: records.host.name, id, owner: id, machine: a, profile, enabled: true, streams: records.host.streams } };
  const lease = new AbortController();
  const management = { local, signal: live(), leaseSignal: lease.signal, members: [member],
    source: { origin: 'holder-management', id, key: a, root: p, space } };
  const friend = full.target.friend;
  const peer = { ...friend, endpoint: 'receiver', cert: f.selected.cCert };
  // 宿主核过通道与 checkArrival、已消费本人证明后交给 B 的入站证据。
  const inbound = ({ request: value = {} }, changes = {}) => ({ local, peer, roundId, endpoint: 'provider', signal: live(),
    deadline: value.exp, signLocated, ...changes, source: { origin: 'friend', friend,
      consumed: { audience: b, r: value.r, proofId: value.proofId, exp: value.exp, consumedAt: now } } });
  const offer = (value = hint, evidence = management) => send('hint', value, evidence);
  const hints = () => registration.source.list(scope, []).map(row => row.hint);
  return { api, registration, capabilities, local, management, member, lease, inbound, peer, delivery, send, offer, hints,
    signLocated, tick: () => ++now };
}

async function anotherFriend(t, api) {
  // 第二个真实签名根也已对齐同一个轮号，但看不到 R 的提示。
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
  assert.deepEqual(x.hints(), [hint]);
});

test('B 两次并存登记各读自己的提示，失效和重建不复活旧读口', async t => {
  const x = await setup(t);
  const { source } = x.registration;
  const other = await import('../../../plugins/friends/packaged.mjs?other');
  const api = host(t);
  const { registration: second, send } = await registerGateway(api, other.start, other.stop);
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

const arrival = { request: f.locate, owner: f.locateOwner };

test('B 以 checkArrival 终结 locate 封套，用本次限定签答回有效提示', async t => {
  const x = await setup(t);
  const none = await (await x.send('incoming-discovery', arrival, x.inbound(arrival))).json();
  wire.checkReply(none, f.locate, full.now);
  assert.deepEqual(none.result.data.hints, []);
  await x.offer();
  const reply = await (await x.send('incoming-discovery', arrival, x.inbound(arrival))).json();
  wire.checkReply(reply, f.locate, full.now);
  assert.deepEqual(reply.result.data.hints, [hint]);
  assert.equal(x.signLocated.mock.callCount(), 2);
});

test('隔离入口拒绝旧报文与非 locate 封套：裸请求、discover、转送与 use 都不签答', async t => {
  const x = await setup(t);
  await x.offer();
  for (const value of [f.locate, f.discover, request(f.locate), request(f.discover)])
    await assert.rejects(x.send('incoming-discovery', value, x.inbound({ request: value })), { code: 'unsupported' });
  const discover = { request: f.discover, owner: f.discoverOwner };
  await assert.rejects(x.send('incoming-discovery', discover, x.inbound(discover)), { code: 'unsupported' });
  await assert.rejects(x.send('incoming-use', full.request, x.inbound({ request: full.request })), { code: 'unsupported' });
  for (const name of ['forward-discovery', 'forward-use'])
    await assert.rejects(x.send(name, arrival, x.inbound(arrival)), { code: 'unsupported' });
  assert.equal(x.signLocated.mock.callCount(), 0);
  assert.deepEqual(x.hints(), [hint]);
});

test('locate 封套错受众、篡改、未消费或证据不符均在签答前拒绝', async t => {
  const x = await setup(t);
  await x.offer();
  const owner = (value, changes = {}) => signed('Owner', { ...f.locateOwner, ...changes, requestHash: digest(value) }, keys.d);
  const tampered = request(f.locate, { audience: a });
  const cases = [
    [{ request: tampered, owner: owner(tampered) }],
    [{ request: { ...f.locate, roundId: '0'.repeat(32) }, owner: f.locateOwner }],
    [{ request: f.locate, owner: { ...f.locateOwner, sig: f.discoverOwner.sig } }],
    [{ request: f.locate, owner: owner(f.locate, { dCert: f.selected.cCert }) }],
    [arrival, ev => ev.source.consumed = undefined],
    [arrival, ev => ev.source.consumed.proofId = f.discover.proofId],
    [arrival, ev => ev.source.consumed.audience = a],
    [arrival, ev => ev.roundId = '0'.repeat(32)],
    [arrival, ev => ev.signLocated = undefined],
    [arrival, ev => ev.source.friend = { ...ev.source.friend, machine: a }],
  ];
  for (const [value, change] of cases) {
    const ev = x.inbound(value);
    change?.(ev);
    await assert.rejects(x.send('incoming-discovery', value, ev), String(change ?? JSON.stringify(value).slice(0, 80)));
  }
  assert.equal(x.signLocated.mock.callCount(), 0);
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
  empty(x.registration.source);
  const same = signed('Hint', { ...hint, a: b, aCert: local.cert }, keys.b);
  await assert.rejects(x.offer(same));
  const self = { ...member, key: b, id: local.id, cert: local.cert,
    record: { ...member.record, machine: b, owner: local.id, id: local.id } };
  await x.offer(same, { ...m, source: { ...m.source, key: b, id: local.id }, members: [self] });
  assert.deepEqual(x.hints(), [same]);
  await stop();
  await start(x.api);
  for (const name of x.api.handlers.keys())
    await assert.rejects(x.send(name, hint, m, { caller: m.source }), { code: ['select', 'hint', 'incoming-discovery'].includes(name) ? 'forbidden' : 'unsupported' });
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
  empty(x.registration.source);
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

test('同轮号另一位好友的提示不进 R 的读口', async t => {
  const x = await setup(t);
  const { other } = await anotherFriend(t, x.api);
  await x.offer(signed('Hint', { ...hint, r: other }, keys.a));
  empty(x.registration.source);
  assert.equal(x.registration.source.list({ ...scope, r: other }, []).length, 1);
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
  const capabilities = { signSelected, evidenceFor(req) {
    const value = handoff.get(req);
    handoff.delete(req);
    return value;
  } };
  await gatewayC.stop();
  await gatewayC.start(api, capabilities);
  assert.deepEqual([...api.handlers.keys()], Object.keys(records.gateway.streams));
  const local = { id: api.record.owner, key: c, root: r, space: f.selectionOwner.space, cert: f.selected.cCert,
    record: gateway(api.record.owner, c, api.record.id) };
  const member = { id: local.id, key: c, root: r, space: local.space, cert: local.cert, profile, enabled: true };
  const sender = same ? member : { ...member, id: randomUUID(), key: f.route.d, cert: f.selectionOwner.dCert };
  const route = { ...f.route, d: sender.key };
  const owner = value => signed('Owner', { ...f.selectionOwner, d: sender.key, dCert: sender.cert,
    requestHash: digest(value) }, same ? keys.c : keys.d);
  // 退役转送用过的开流能力，只作不被调用的绊线。
  const openStream = t.mock.fn();
  const mutual = t.mock.fn(exchange);
  function evidence(value) {
    const { consumed, peer, endpoint } = mutual(value, local, x.local);
    const source = { origin: 'native-owner', id: sender.id, key: sender.key, root: r, space: local.space, cert: sender.cert };
    if (!value.command) {
      const selected = { ...peer, id: consumed.serviceID, root: peer.rootAuthor, localKey: local.key, localRoot: local.root,
        record: x.local.record, mutual: true, online: api.peers.get(p) === x.api.endpoint };
      return { ...structuredClone({ local, source, peers: [selected], members: same ? [member] : [sender, member] }),
        signal: live(), consumed };
    }
    return { ...structuredClone({ source, local, peer, endpoint, consumed }), signal: live(), openStream };
  }
  function send(value, ev = evidence(value), proof = owner(value), name = value.command ? 'forward-discovery' : 'select') {
    const req = new Request('http://local/', { method: 'POST', headers, body: canonical({ request: value, owner: proof }) });
    if (ev) handoff.set(req, ev);
    return api.handlers.get(name)(req, { record: api.record, signal: live(), caller: sender });
  }
  const sent = () => assert.equal(openStream.mock.callCount(), 0);
  return { ...x, apiC: api, capabilitiesC: capabilities, anchor, mutual, send, sent, openStream, signSelected, evidence, owner, route };
}

for (const same of [false, true]) test('两端登记，C 只签本次选路，本人 locate 与 discover 不经插件转送 D=C ' + same, async t => {
  const x = await connected(t, same);
  const { route } = x;
  const selected = await (await x.send(route)).json();
  wire.checkSelected(selected, route, full.now);
  assert.equal(x.mutual.mock.callCount(), 1);
  assert.equal(x.mutual.mock.calls[0].result.consumed.requestHash, digest(route));
  if (!same) assert.deepEqual(selected, f.selected);
  assert.equal(x.signSelected.mock.callCount(), 1);
  await x.offer();
  for (const base of [f.locate, f.discover]) {
    const value = request(base, { d: route.d, ...base === f.locate ? { b: selected.b } : {} });
    await assert.rejects(x.send(value), { code: 'unsupported' });
  }
  assert.equal(x.signLocated.mock.callCount(), 0);
  assert.equal(x.signSelected.mock.callCount(), 1);
  x.sent();
});

test('互认后同一 B 的另一条本地通道排到首位，仍只签已核通道', async t => {
  const x = await connected(t);
  const ev = x.evidence(f.route);
  const { friends } = structuredClone(x.anchor.status);
  friends.push({ ...friends[0], mode: 'link', linkId: 'new', node: 'link:new', updatedAt: full.now });
  x.apiC.onAccord({ entry: { ...x.anchor, status: { ...x.anchor.status, friends } } });
  await assert.rejects(x.send(f.route, { ...x.evidence(f.route), peers: [{ ...ev.peers[0], channel: 'link:new' }] }));
  assert.deepEqual(await (await x.send(f.route, ev)).json(), f.selected);
  assert.equal(x.signSelected.mock.callCount(), 1);
  x.sent();
});

test('C 本机封禁、绑定或机证失效时旧投影不能签选路，反向冲突也拒绝', async t => {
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
    await assert.rejects(x.send(f.route, { ...x.evidence(f.route), accord: bad }), /forbidden/);
    const ev = x.evidence(f.route);
    x.apiC.onAccord({ entry: bad });
    await assert.rejects(x.send(f.route, { ...ev, accord: x.anchor }), /forbidden/);
    x.apiC.onAccord({ entry: x.anchor });
    await client.graphSync.sync();
  }
  assert.equal(x.signSelected.mock.callCount(), 0);
  x.sent();
});

for (const cause of ['封禁', '解绑']) test('C 首读前' + cause + '，旧投影不能交付选路', async t => {
  const x = await connected(t);
  const selected = await x.send(f.route, { ...x.evidence(f.route), accord: x.anchor });
  const patch = cause === '封禁' ? { blocked: [{ author: f.route.d }] } : { friends: [] };
  x.apiC.onAccord({ entry: { ...x.anchor, status: { ...x.anchor.status, ...patch } } });
  await assert.rejects(selected.bytes());
  x.sent();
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

test('C 缺本次消费、错绑定、旧端、混档、非机主或证书变更均不签答，旧报文零出站', async t => {
  const x = await connected(t);
  const value = f.route, owner = x.owner(value);
  await assert.rejects(x.send(value, null));
  for (const change of [
    ev => delete ev.consumed, ev => ev.consumed.requestHash = digest(owner),
    ev => ev.local.record.enabled = false, ev => delete ev.local.record.streams.hint, ev => ev.signal = AbortSignal.abort(),
    ev => ev.peers[0].bindingAuthor = r, ev => ev.peers[0].rootAuthor = r, ev => ev.peers[0].author = r,
    ev => ev.consumed.b = a, ev => ev.consumed.roundId = '1'.repeat(32),
    ev => ev.consumed.channel = 'link:z', ev => ev.consumed.scope = 'other', ev => ev.consumed.endpoint = 'other',
    ev => ev.consumed.sender = randomUUID(), ev => ev.consumed.senderRecordId = randomUUID(),
    ev => ev.consumed.profile = full.hint.profile, ev => ev.consumed.exp = full.now,
    ev => ev.source.origin = 'plugin', ev => ev.source.root = p, ev => ev.source.space = space,
    ev => ev.consumed.serviceID = randomUUID(), ev => ev.consumed.recordId = randomUUID(),
    ev => ev.peers.push({ ...ev.peers[0] }), ev => delete ev.peers, ev => delete ev.members,
    ev => ev.members.push({ ...ev.members[0], id: randomUUID() }),
    ev => ev.members.push({ ...ev.members[1], key: a }),
    ev => ev.members[0].cert = signed('Cert', { ...owner.dCert, until: owner.exp }, keys.r),
    ev => delete ev.members[1].cert, ev => delete ev.peers[0].record.streams['forward-use'],
    ev => ev.peers[0].record.profile = full.hint.profile, ev => ev.peers[0].mutual = false,
    ev => ev.peers[0].online = false,
  ]) {
    const ev = x.evidence(value);
    change(ev);
    await assert.rejects(x.send(value, ev, owner), String(change));
  }
  await assert.rejects(x.send(value, x.evidence(value), { ...owner, sig: hint.sig }));
  await assert.rejects(x.send(value, x.evidence(value), signed('Owner', { ...owner, requestHash: digest(owner) }, keys.d)));
  await assert.rejects(x.send(value, x.evidence(value), signed('Owner', { ...owner, profile: full.hint.profile }, keys.d)));
  for (const old of [f.locate, f.discover, request(f.locate, { profile: full.hint.profile }), { ...f.discover, sig: hint.sig }])
    await assert.rejects(x.send(old), { code: 'unsupported' });
  await assert.rejects(x.send(full.request, x.evidence(full.request), full.owner, 'forward-use'), /unsupported/);
  assert.equal(x.signSelected.mock.callCount(), 0);
  x.sent();
});

test('D=C 的来源 ID 和机证须与本机一致，Owner 同步换证也拒绝', async t => {
  const x = await connected(t, true);
  const value = x.route;
  const ev = x.evidence(value);
  await assert.rejects(x.send(value, { ...ev, source: { ...ev.source, id: randomUUID() } }));
  const dCert = signed('Cert', { ...ev.source.cert, until: ev.source.cert.until + 1 }, keys.r);
  const owner = signed('Owner', { ...x.owner(value), dCert }, keys.c);
  await assert.rejects(x.send(value, { ...ev, source: { ...ev.source, cert: dCert } }, owner));
  assert.equal(x.signSelected.mock.callCount(), 0);
  x.sent();
});

test('C 返回选路 Response 后上游取消，拒读旧正文', async t => {
  const x = await connected(t);
  const end = new AbortController();
  const response = await x.send(f.route, { ...x.evidence(f.route), signal: end.signal });
  end.abort();
  await assert.rejects(response.bytes());
  x.sent();
});

test('C 待读选路仍受原互认截止约束', async t => {
  const x = await connected(t);
  const ev = x.evidence(f.route);
  ev.consumed.exp = full.now + 1;
  const response = await x.send(f.route, ev);
  x.tick();
  await assert.rejects(response.bytes(), { code: 'timeout' });
  x.sent();
});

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

test('B 拒绝换证提示不影响原租约', async t => {
  const x = await setup(t);
  const current = signed('Hint', { ...hint, iat: x.tick() }, keys.a);
  await x.offer(current);
  const { signal } = x.registration.source.lookup(scope, a);
  const { value, evidence } = replacement(x);
  await assert.rejects(x.offer(value, x.management));
  await assert.rejects(x.offer(value, { ...evidence, source: { ...evidence.source, origin: 'friend' } }));
  await assert.rejects(x.offer(signed('Hint', value, keys.b), evidence));
  const cert = signed('Cert', value.aCert, keys.r);
  await assert.rejects(x.offer(signed('Hint', { ...value, aCert: cert }, keys.a),
    { ...evidence, members: [{ ...x.member, cert }] }));
  for (const iat of [hint.iat, current.iat])
    await assert.rejects(x.offer(signed('Hint', { ...value, iat }, keys.a), evidence), { code: 'conflict' });
  assert.deepEqual(x.hints(), [current]);
  assert.ok(!signal.aborted);
  x.lease.abort();
  assert.ok(signal.aborted);
  assert.deepEqual(x.hints(), []);
});

test('B 同钥换证不作废同轮另一持有机的提示', async t => {
  const x = await setup(t);
  await x.offer();
  const { local, member, management } = x;
  const self = { ...member, key: b, id: local.id, cert: local.cert,
    record: { ...member.record, machine: b, owner: local.id, id: local.id } };
  const same = signed('Hint', { ...hint, a: b, aCert: local.cert }, keys.b);
  await x.offer(same, { ...management, source: { ...management.source, key: b, id: local.id },
    members: [self], leaseSignal: live() });
  const neighbour = x.registration.source.lookup(scope, b);
  const current = await replaceCertificate(x);
  assert.deepEqual(x.hints(), [current, same]);
  assert.ok(!neighbour.signal.aborted);
});

test('B 读口按提示期限复核，不等定时器触发', async t => {
  const x = await setup(t);
  await x.offer(signed('Hint', { ...hint, exp: full.now + 1 }, keys.a));
  const snapshot = x.registration.source.lookup(scope, a);
  x.tick();
  empty(x.registration.source);
  assert.ok(snapshot.signal.aborted);
});

test('轮次交接带对方各台机器的绑定代次：解绑再绑换代，新绑的另一台不改原代次', async t => {
  await setup(t);
  const rounds = friendRounds(), told = t.mock.fn();
  t.after(rounds.watch(told));
  const bind = friends => main.graphSync.onAccord({ entry: { ...accord, status: { ...accord.status, friends } } });
  const links = () => {
    const { pairs } = rounds.pairs();
    assert.equal(pairs.length, 1);
    return Object.fromEntries(pairs[0].links.map(({ machine, generation }) => [machine, generation]));
  };
  const first = links()[c];
  assert.ok(Number.isSafeInteger(first));
  bind([]);
  assert.deepEqual(links(), {});
  bind([link(r, c)]);
  const again = links()[c];
  assert.ok(again > first);
  bind([link(r, c), link(r, a)]);
  assert.equal(links()[c], again);
  assert.ok(links()[a] > again);
  assert.ok(told.mock.callCount() >= 3);
});

test('轮次交接按整份快照分帧送：配额内的大图谱每行都在宿主行上限内，接齐后与快照一致', async t => {
  const { api } = await setup(t);
  const rounds = friendRounds(), real = rounds.pairs;
  // 400 对、每份声明 8 个端点量级的声明（各约 1.8 KB），另附绑定代次。
  const pairs = Array.from({ length: 400 }, (_, i) => ({ claims: [{ pad: 'm'.repeat(1800), i }, { pad: 't'.repeat(1800), i }],
    aligned: true, links: [{ machine: c, generation: i + 1 }] }));
  rounds.pairs = () => ({ root: p, pairs });
  t.after(() => { rounds.pairs = real; });
  await registerGateway(api, register => start(register, { evidenceFor: () => ({ op: 'rounds' }) }));
  const end = new AbortController();
  t.after(() => end.abort());
  const response = await api.handlers.get('select')(new Request('http://local/'), { record: api.record, signal: end.signal });
  const reader = response.body.getReader();
  let text = '';
  // 读到 end 行为止；头一行若不是 begin，就只读这一行。
  while (!text.includes('{"snapshot":"end"}\n') && !(text.includes('\n') && !text.startsWith('{"snapshot":"begin"')))
    text += Buffer.from((await reader.read()).value).toString();
  const lines = text.split('\n').slice(0, -1);
  assert.ok(Buffer.byteLength(JSON.stringify({ root: p, pairs })) > 1 << 20, '整份写成一行会超过上限');
  assert.ok(lines.every(line => Buffer.byteLength(line) <= 1 << 20));
  const frames = lines.map(line => JSON.parse(line));
  assert.deepEqual(frames[0], { snapshot: 'begin', root: p });
  assert.deepEqual(frames.at(-1), { snapshot: 'end' });
  assert.deepEqual(frames.slice(1, -1).map(frame => frame.pair), pairs);
});

// 宿主交来的 hint 的答复：先一行说租期，再一行回执。
const told = text => text.split('\n').slice(0, 2);
const ackOf = value => canonical({ v: 1, profile, hintHash: digest(value) });

test('宿主交来的同一份提示：首次接纳新租期才说 held，重复的只回执即结束，原 offer 照列', async t => {
  const x = await setup(t), evidence = { ...x.management, held: true };
  const first = await x.send('hint', hint, evidence);
  assert.equal(first.status, 200);
  const reader = first.body.getReader();
  assert.deepEqual(told(Buffer.from((await reader.read()).value).toString()), ['{"lease":"held"}', ackOf(hint)]);
  const again = await x.send('hint', hint, evidence);
  assert.equal(again.status, 200);
  assert.equal(await again.text(), '{"lease":"none"}\n' + ackOf(hint) + '\n', '只回执，随即结束');
  assert.deepEqual(x.hints(), [hint]);
  reader.cancel();
});

test('宿主交来的同证续租沿用原租期：原交接不因续租结束，续租只说 renewed，撤回才结束原交接', async t => {
  const x = await setup(t), evidence = { ...x.management, held: true };
  const first = await x.send('hint', hint, evidence);
  const reader = first.body.getReader();
  await reader.read();
  let ended = false;
  const closing = reader.read().then(({ done }) => { ended = done; });
  const renewed = signed('Hint', { ...hint, iat: x.tick() }, keys.a);
  const again = await x.send('hint', renewed, evidence);
  const renewal = await again.text();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ended, false, '续租不结束原交接');
  assert.deepEqual(told(renewal), ['{"lease":"renewed"}', ackOf(renewed)]);
  assert.deepEqual(x.hints(), [renewed]);
  await x.send('hint', signed('Hint', { ...hint, state: 'withdraw', iat: x.tick() }, keys.a), evidence);
  await closing;
  assert.equal(ended, true, '撤回结束原交接');
  empty(x.registration.source);
});
