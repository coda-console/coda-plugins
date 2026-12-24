// 只在 packaged-cross-root.md 的只读协议归档实验中运行。宿主交接和签答均为替身。
// 经登记的处理器只受理 C 的 select 与宿主自己的轮次、地址交接；locate 与 discover 的封套由宿主原样转给持有机，不经插件。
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
import { load } from '../../helpers/lifecycle.mjs';

const { friendRounds } = main;
const { canonical, digest, signingBytes } = wire;
const { r, p, b, c, roundId } = f.locate, { profile, holder } = f;
const { space, key: a } = holder;
const retired = 'discovery/1';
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
  const plugin = await load(app, api);
  t.after(async () => { await (app === main ? stop() : gatewayC.stop()); await plugin.stop(); });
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
  const plugin = await load(main, api);
  t.after(async () => { await stop(); await plugin.stop(); });
  main.graphSync.onAccord({ entry: { ...accord, status: { ...accord.status, friends: [] } } });
  await api.ready;
  await pair(t, api, full.manage.receiver, full.manage.provider, c, origin, accord);
  const { registration, send } = await registerGateway(api);
  const local = { id: api.record.owner, key: b, root: p, space, cert,
    record: gateway(api.record.owner, b, api.record.id) };
  return { api, registration, send, local, tick: () => ++now };
}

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
  const plugin = await load(client, api);
  t.after(async () => { await gatewayC.stop(); await plugin.stop(); });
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
  for (const base of [f.locate, f.discover]) {
    const value = request(base, { d: route.d, b: selected.b });
    await assert.rejects(x.send(value), { code: 'unsupported' });
  }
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

// 发现封套由宿主原样转给持有机：B 的登记不留提示、不签答，交给宿主的只剩轮次和地址两项交接。
test('B 的登记不接手任何发现：locate、discover 封套与退役的提示，带什么证据都拒绝', async t => {
  const x = await setup(t);
  assert.deepEqual(Object.keys(x.registration).sort(), ['addressContext', 'dispose']);
  assert.deepEqual([...x.api.handlers.keys()].sort(), Object.keys(records.gateway.streams).sort());
  assert.equal(x.api.handlers.has('hint'), false);
  const evidence = () => ({ local: x.local, signal: live(), source: { origin: 'friend' } });
  const bodies = [{ owner: f.locateOwner, request: f.locate }, { owner: f.discoverOwner, request: f.discover },
    { owner: f.retired.locateOwner, request: f.retired.locate }, f.retired.hint, f.retired.located];
  for (const name of ['incoming-discovery', 'forward-discovery', 'incoming-use', 'forward-use'])
    for (const body of bodies) for (const ev of [undefined, evidence()])
      await assert.rejects(x.send(name, body, ev), { code: 'unsupported' }, name);
  // select 只收本人选路：封套或退役提示即使带着入站证据也不签。
  for (const body of bodies) await assert.rejects(x.send('select', body, evidence()), { code: 'forbidden' });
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
    ev => ev.local.record.enabled = false, ev => delete ev.local.record.streams['incoming-use'], ev => ev.signal = AbortSignal.abort(),
    ev => ev.peers[0].bindingAuthor = r, ev => ev.peers[0].rootAuthor = r, ev => ev.peers[0].author = r,
    ev => ev.consumed.b = a, ev => ev.consumed.roundId = '1'.repeat(32),
    ev => ev.consumed.channel = 'link:z', ev => ev.consumed.scope = 'other', ev => ev.consumed.endpoint = 'other',
    ev => ev.consumed.sender = randomUUID(), ev => ev.consumed.senderRecordId = randomUUID(),
    ev => ev.consumed.profile = retired, ev => ev.consumed.exp = full.now,
    ev => ev.source.origin = 'plugin', ev => ev.source.root = p, ev => ev.source.space = space,
    ev => ev.consumed.serviceID = randomUUID(), ev => ev.consumed.recordId = randomUUID(),
    ev => ev.peers.push({ ...ev.peers[0] }), ev => delete ev.peers, ev => delete ev.members,
    ev => ev.members.push({ ...ev.members[0], id: randomUUID() }),
    ev => ev.members.push({ ...ev.members[1], key: a }),
    ev => ev.members[0].cert = signed('Cert', { ...owner.dCert, until: owner.exp }, keys.r),
    ev => delete ev.members[1].cert, ev => delete ev.peers[0].record.streams['forward-use'],
    ev => ev.peers[0].record.profile = retired, ev => ev.peers[0].mutual = false,
    ev => ev.peers[0].online = false,
  ]) {
    const ev = x.evidence(value);
    change(ev);
    await assert.rejects(x.send(value, ev, owner), String(change));
  }
  await assert.rejects(x.send(value, x.evidence(value), { ...owner, sig: '0'.repeat(128) }));
  await assert.rejects(x.send(value, x.evidence(value), signed('Owner', { ...owner, requestHash: digest(owner) }, keys.d)));
  await assert.rejects(x.send(value, x.evidence(value), signed('Owner', { ...owner, profile: retired }, keys.d)));
  for (const old of [f.locate, f.discover, request(f.locate, { profile: retired }), { ...f.discover, sig: '0'.repeat(128) }])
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
