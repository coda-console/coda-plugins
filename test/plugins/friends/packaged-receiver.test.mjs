import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createPackagedProvider } from '../../../plugins/friends/lib/packaged-provider.mjs';
import { createPackagedReceiver, gatewayStreams, readEntity, receiverPaths } from '../../../plugins/friends/lib/packaged-receiver.mjs';
import { rootChannels } from '../../../plugins/friends/lib/session-read.mjs';
import graph from './fixtures/friend-graph-v1.json' with { type: 'json' };

const { authors: { A: r, B: p }, rounds: { x: roundId } } = graph;
const kind = 'friends/packaged-access@1', profile = 'discovery/1';
const key = digit => 'ed25519:' + digit.repeat(64);
const b = key('3'), space = 'coda-space/' + randomUUID();
const headers = { 'content-type': 'application/json' };
const json = bytes => new Response(bytes, { headers });
const record = (owner, machine, names = gatewayStreams, recordKind = kind) => ({
  owner, machine, kind: recordKind, id: randomUUID(), enabled: true, profile,
  streams: Object.fromEntries(names.map(name => [name, { shape: 'http', subprotocol: 'friend-packaged-access/1' }])),
});

// 这里只隔离处理器的依赖，图谱提交、对齐与取消由 friend-graph-sync 和 packaged-cross-root 联验。
// allowsIncoming 与 graph-sync 同样只看本机 Accord 的这条绑定和封禁。
function rounds(root, other, status) {
  const end = new AbortController();
  const allowsHint = (local, receiver, machine) => !status.blocked.some(row => [local.root, local.key, receiver, machine].includes(row.author));
  return {
    signal: new AbortController().signal,
    current: (self, peer) => self === root && peer === other && !end.signal.aborted ? { roundId, signal: end.signal } : null,
    close: () => end.abort(),
    allowsHint,
    allowsIncoming(local, receiver, machine, supplied, { node, check, sender }) {
      if (supplied !== undefined || (sender && status.blocked.some(row => row.author === sender))) return false;
      const channels = rootChannels(status.friends, receiver).filter(row => row.node === node);
      return allowsHint(local, receiver, machine) && channels.length === 1 && channels[0].machine === machine && check(channels[0]);
    },
  };
}

// C 的 select：宿主已互认并核销这条到 B 的通道。
function setup(t, { c = key('1'), d = key('2'), link = false } = {}) {
  const local = { id: randomUUID(), key: c, root: r, space, cert: { key: c, until: 60000 } };
  local.record = record(local.id, c);
  const sender = { id: d === c ? local.id : randomUUID(), key: d, root: r, space, profile, enabled: true, cert: { key: d, until: 60000 } };
  const friend = {
    node: link ? 'link:x' : 'node:y', scope: 'coda-tailnet/site', peerNode: 'y', author: p, machine: b,
    bound: true, certified: true, until: 60000, ...link ? { mode: 'link', linkId: 'x' } : { mode: 'node' },
  };
  const status = { friends: [friend], blocked: [] };
  const facts = rounds(r, p, status);
  const calls = [];
  const peer = {
    id: randomUUID(), machine: b, root: p, rootAuthor: p, author: p, bindingAuthor: p, localKey: c, localRoot: r,
    channel: friend.node, scope: friend.scope, endpoint: 'y', mutual: true, online: true, cert: { key: b, until: 60000 },
    openStream(...args) { calls.push(args); return json('reply'); },
  };
  peer.record = record(peer.id, b);
  const evidence = {
    source: { ...sender, origin: 'native-owner' },
    members: d === c ? [{ ...sender, cert: local.cert }] : [sender, { ...sender, id: local.id, key: c, cert: local.cert }],
    local, peers: [peer], signal: new AbortController().signal,
  };
  const stream = { kind, id: local.record.id, name: 'select' };
  const request = { r, p, roundId, d, c, b };
  evidence.consumed = { channel: peer.channel, scope: peer.scope };
  const paths = () => receiverPaths(evidence, facts, stream, request);
  return { facts, evidence, sender, status, friend, peer, calls, stream, request, paths, close: facts.close };
}

test('单通道随 Mac 角色交换，D 无网关记录，D=C 同样要求机主来历', t => {
  for (const [c, other, link] of [[key('1'), key('2'), false], [key('2'), key('1'), true]]) {
    for (const d of [other, c]) {
      const x = setup(t, { c, d, link });
      delete x.request.b;
      assert.deepEqual(x.paths().map(one => one.expected), [{ r, p, roundId, d, c, space, b }]);
      x.evidence.source.origin = 'plugin';
      assert.throws(x.paths, /forbidden/);
    }
  }
});

test('认证期望取自成员、锚、核销通道与事实库，不能让请求自填 D、C、根或空间；关轮立即失效', t => {
  const x = setup(t);
  Object.assign(x.request, { d: key('8'), c: key('9'), r: key('0'), space: 'elsewhere' });
  assert.deepEqual(x.paths()[0].expected, { r, p, roundId, d: key('2'), c: key('1'), space, b });
  x.close();
  assert.throws(x.paths, /forbidden/);
});

test('错来源、未核销、未就绪、错轮、拉黑、禁用、错端点或旧 C 均拒绝', t => {
  for (const change of [
    x => delete x.evidence.consumed, x => x.evidence.consumed.channel = 'node:z',
    x => x.friend.bound = false, x => x.friend.certified = false, x => x.friend.until = 1,
    x => x.evidence.members = [], x => x.sender.space = 'other', x => x.sender.root = p,
    x => x.sender.key = b, x => x.sender.enabled = false, x => x.sender.profile = 'old',
    x => x.close(), x => x.request.roundId = graph.rounds.y,
    x => x.status.blocked.push({ author: p }), x => x.status.blocked.push({ author: b }),
    x => x.evidence.local.record.enabled = false, x => x.evidence.local.record.profile = 'root-lock-revoke-receipt-view/1',
    x => x.peer.endpoint = 'z', x => x.friend.node = 'node:z', x => x.peer.localRoot = p, x => x.peer.online = false,
    x => x.peer.mutual = false, x => x.peer.record.profile = 'old',
    x => x.stream.id = 'local', x => x.stream.name = 'incoming-use',
    x => x.stream.name = 'forward-discovery', x => x.stream.name = 'forward-use',
  ]) {
    const x = setup(t);
    change(x);
    assert.throws(x.paths, /forbidden|unsupported|gateway_unreachable/, String(change));
    assert.equal(x.calls.length, 0);
  }
});

test('按流读取时限制包装字节，拒绝压缩、非 JSON 和截断', async t => {
  const x = setup(t), { signal } = x.evidence;
  assert.equal((await readEntity(json(Buffer.alloc(65536)), signal)).length, 65536);
  await assert.rejects(readEntity(json(Buffer.alloc(65537)), signal), /limit/);
  await assert.rejects(readEntity(new Response('text'), signal), /invalid/);
  const encoded = json('x');
  encoded.headers.set('content-encoding', 'gzip');
  await assert.rejects(readEntity(encoded, signal), /invalid/);
});

test('缺冻结校验器、未传档或完整档都没有入口', async t => {
  const x = setup(t);
  const protocol = { checkMutualQuery() {}, checkMutualProof() {}, decodeStream: t.mock.fn(), canonical: JSON.stringify,
    checkCert() {}, checkSelected() {}, checkForward() {} };
  for (const deps of [{ facts: x.facts, profile }, { protocol, facts: x.facts },
    { protocol, facts: x.facts, profile: 'root-lock-revoke-receipt-view/1' }]) {
    await assert.rejects(createPackagedReceiver(deps)(x.stream, x.evidence), /unsupported/);
  }
  assert.equal(protocol.decodeStream.mock.callCount(), 0);
  assert.equal(x.calls.length, 0);
});

// 只控制协议校验的成败。选路、去重和取消都经过 receive。
function receiver(t, { checkForward } = {}) {
  const x = setup(t);
  const { d } = x.request;
  const decode = (_, bytes) => JSON.parse(bytes);
  const protocol = {
    checkMutualQuery() {}, checkMutualProof() {}, decodeStream: t.mock.fn(decode), canonical: JSON.stringify, checkCert() {}, checkSelected() {},
    checkForward: t.mock.fn(checkForward),
  };
  const signSelected = t.mock.fn(() => 'signed');
  const receive = createPackagedReceiver({ protocol, facts: x.facts, profile, signSelected, now: () => 1000 });
  const upstream = new AbortController();
  function send(name, request, requestHash = randomUUID(), peer = x.peer) {
    const owner = { d, dCert: x.sender.cert, requestHash, iat: 1000, exp: 2000 };
    const consumed = { requestHash, profile, roundId, b: peer.machine, channel: peer.channel, scope: peer.scope,
      endpoint: peer.endpoint, sender: x.evidence.local.id, serviceID: peer.id,
      senderRecordId: x.stream.id, recordId: peer.record.id, exp: owner.exp };
    return receive({
      ...x.stream, name, method: 'POST', suffix: '', search: '', signal: upstream.signal,
      headers: new Headers(headers), body: json(JSON.stringify({ owner, request })).body,
    }, { ...x.evidence, consumed });
  }
  const route = { v: 1, profile, r, p, roundId, c: x.request.c, d, nonce: '1'.repeat(32) };
  const action = name => ({ ...x.request, command: { action: name }, sig: 'original' });
  return { ...x, protocol, signSelected, upstream, send, route, action };
}

test('转送流是旧报文，在读正文前拒绝，不签答也不开流', async t => {
  const x = receiver(t);
  const receive = createPackagedReceiver({ protocol: x.protocol, facts: x.facts, profile, signSelected: x.signSelected, now: () => 1000 });
  for (const [name, action] of [['forward-discovery', 'discover'], ['forward-discovery', 'locate'], ['forward-use', 'apply']]) {
    const owner = { d: x.sender.key, dCert: x.sender.cert, requestHash: randomUUID(), exp: 2000 };
    await assert.rejects(receive({ ...x.stream, name, signal: x.upstream.signal, headers: new Headers(headers),
      body: json(JSON.stringify({ owner, request: x.action(action) })).body }, x.evidence), { code: 'unsupported' });
  }
  assert.equal(x.protocol.decodeStream.mock.callCount(), 0);
  assert.equal(x.signSelected.mock.callCount(), 0);
  assert.equal(x.calls.length, 0);
});

test('未互认、旧 B、实际记录定位或归属不符均不签答', async t => {
  for (const change of [
    x => x.peer.mutual = false, x => x.peer.record.owner = randomUUID(), x => x.peer.record.id = 'local',
    x => x.peer.record.machine = r, x => x.peer.record.profile = 'old', x => delete x.peer.record.streams['incoming-discovery'],
  ]) {
    const x = receiver(t);
    change(x);
    await assert.rejects(x.send('select', x.route), /forbidden|gateway_unreachable/, String(change));
    assert.equal(x.signSelected.mock.callCount(), 0);
  }
});

test('receive select 只签答宿主已核的 B，同一 Owner 不签第二次', async t => {
  const x = receiver(t);
  const first = JSON.parse(Buffer.from(await (await x.send('select', x.route)).arrayBuffer()));
  assert.equal(first.b, b);
  assert.deepEqual(first, { ...x.signSelected.mock.calls[0].arguments[0], sig: 'signed' });
  const hash = randomUUID();
  await x.send('select', { ...x.route, nonce: '3'.repeat(32) }, hash);
  await assert.rejects(x.send('select', { ...x.route, nonce: '3'.repeat(32) }, hash), { code: 'replay' });
  assert.equal(x.signSelected.mock.callCount(), 2);
  assert.equal(x.calls.length, 0);
});

test('receive 验签失败或已关轮时不签答', async t => {
  const x = receiver(t, { checkForward() { throw new Error('signature'); } });
  await assert.rejects(x.send('select', x.route), { code: 'invalid' });
  assert.equal(x.protocol.checkForward.mock.callCount(), 1);
  assert.equal(x.signSelected.mock.callCount(), 0);

  const y = receiver(t);
  y.close();
  await assert.rejects(y.send('select', y.route), { code: 'forbidden' });
  assert.equal(y.signSelected.mock.callCount(), 0);
});

// B 的真实入站：宿主已核认证通道、checkArrival 并消费了证明，只把本次证据与限定签答交给处理器。
function pair(t, { same = false, sign, deadline = 2000, registration } = {}) {
  const x = receiver(t), { c } = x.request, a = same ? b : key('4');
  const lease = new AbortController(), valid = new AbortController();
  const local = { id: x.peer.id, key: b, root: p, space: 'provider', cert: x.peer.cert, record: x.peer.record };
  const id = same ? local.id : randomUUID();
  const member = { id, key: a, root: p, space: local.space, profile, enabled: true, cert: { key: a, until: 60000 },
    record: record(id, a, ['accept-discovery'], 'coda/packaged-access@1') };
  member.record.id = id;
  const channel = { ...x.friend, author: r, machine: c, node: 'node:c', peerNode: 'c', until: x.evidence.local.cert.until };
  const status = { friends: [channel], blocked: [] };
  const facts = rounds(p, r, status);
  const management = { local, members: [member], source: { id, key: a, root: p, space: local.space, origin: 'holder-management' },
    leaseSignal: lease.signal, signal: valid.signal };
  const friend = { author: r, bindingAuthor: r, rootAuthor: r, machine: c, channel: channel.node, scope: channel.scope };
  const peer = { ...friend, endpoint: 'c', cert: x.evidence.local.cert };
  const consumed = request => ({ audience: b, r: request.r, proofId: request.proofId, exp: request.exp, consumedAt: 1000 });
  const compare = (value, expected, fields) => fields.forEach(field => assert.equal(value[field], expected[field]));
  const scope = value => ['discover', 'locate'].includes(value.command.action) ? 'discovery' : 'use';
  const protocol = {
    ...x.protocol, digest: JSON.stringify, checkReply: t.mock.fn(),
    checkCert(cert, root, machine, now) { assert.ok(cert.key === machine && cert.until > now); },
    checkHint(value, expected, now) {
      compare(value, expected, ['r', 'p', 'roundId', 'b', 'a']);
      assert.ok(value.sig === 'A' && value.iat <= now && value.exp > now);
    },
    checkArrival: t.mock.fn((forward, { stream, friend: channelFriend, p: root, roundId: round, audience, now }) => {
      const { request, owner } = forward;
      assert.ok(owner && request.sig === 'original' && now < request.exp);
      assert.equal(stream, 'incoming-' + scope(request));
      compare(request, { r: channelFriend.rootAuthor, p: root, roundId: round, c: channelFriend.machine, b: audience }, ['r', 'p', 'roundId', 'c', 'b']);
      if (request.command.action !== 'locate' || request.audience !== audience) throw Object.assign(new Error('binding'), { code: 'binding' });
    }),
  };
  let time = 1000;
  const signLocated = t.mock.fn(sign ?? (() => 'B'));
  const deps = { protocol, facts, profile, now: () => time };
  const receive = createPackagedProvider({ ...deps, registration });
  const inbound = value => ({ local, peer, endpoint: 'b', roundId, deadline, signal: valid.signal, signLocated,
    source: { origin: 'friend', friend, consumed: consumed(value.request ?? value) } });
  function enter(name, value, ev = inbound(value), options = {}) {
    return receive({ kind, id: local.record.id, name, method: 'POST', suffix: '', search: '',
      headers: new Headers(headers), body: json(JSON.stringify(value)).body,
      signal: new AbortController().signal, ...options }, ev);
  }
  const hint = { r, p, roundId, b, a, iat: 900, exp: 5000, sig: 'A', state: 'offer', aCert: member.cert };
  const register = (changes = {}) => enter('hint', { ...hint, ...changes }, management);
  const request = name => ({ ...x.action(name), audience: name === 'locate' ? b : a, proofId: randomUUID(), exp: 2000 });
  const envelope = value => ({ owner: { d: x.sender.key, exp: 2000 }, request: value });
  const send = (value, ev) => enter('incoming-' + scope(value), envelope(value), ev && ev(inbound(envelope(value))));
  const locate = async () => (await (await send(request('locate'))).json()).result.data.hints;
  return { ...x, source: receive.source, closeB: facts.close, protocol, deps, member, status, local, management, channel, friend, peer,
    lease, valid, signLocated, enter, hint, register, request, envelope, send, locate, inbound, tick: ms => time += ms };
}

test('B 仅向有效发现登记交接读口，按封禁过滤后至多列 16 项', async t => {
  const registration = new AbortController();
  assert.equal(pair(t).source, undefined);
  assert.equal(pair(t, { registration: AbortSignal.abort() }).source, undefined);
  const x = pair(t, { registration: registration.signal });
  const scope = { profile, space: x.local.space, r, p, roundId, b };
  const authors = Array.from({ length: 17 }, (_, i) => 'ed25519:' + i.toString(16).padStart(64, '0'));
  for (const a of authors) {
    const cert = { key: a, until: 60000 };
    const member = { ...x.member, key: a, cert, record: { ...x.member.record, machine: a } };
    await x.enter('hint', { ...x.hint, a, aCert: cert }, { ...x.management, members: [member], source: { ...x.management.source, key: a } });
  }
  assert.throws(() => x.source.list(scope, []), { code: 'limit' });
  const rows = x.source.list(scope, [{ author: authors[0] }]);
  assert.deepEqual(rows.map(row => row.hint.a), authors.slice(1));
  assert.equal(x.source.lookup(scope, authors[1]).signal, rows[0].signal);
  assert.equal(x.source.lookup({ ...scope, roundId: graph.rounds.y }, authors[1]), undefined);
  assert.equal(x.source.lookup({ ...scope, b: key('5') }, authors[1]), undefined);
  assert.equal(x.source.lookup({ ...scope, r: graph.authors.C }, authors[1]), undefined);
  assert.equal(x.source.lookup(scope, key('9')), undefined);
  registration.abort();
  assert.ok(rows.every(row => row.signal.aborted));
  assert.deepEqual(x.source.list(scope, []), []);
  assert.equal(x.source.lookup(scope, authors[1]), undefined);
});

test('旧校验器、未传档或完整档不能装配', async t => {
  const x = pair(t);
  for (const deps of [{ ...x.deps, protocol: { ...x.protocol, checkArrival: undefined } }, { ...x.deps, profile: undefined },
    { ...x.deps, profile: 'root-lock-revoke-receipt-view/1' }]) {
    const receive = createPackagedProvider(deps);
    await assert.rejects(receive({ name: 'hint' }, x.management), /unsupported/);
  }
});

test('B 只收管理侧同空间登记，错成员、机器、记录、锚、签名或轮次均不留提示', async t => {
  for (const change of [
    x => x.management.source.origin = 'plugin', x => x.management.members = [], x => x.member.space = 'elsewhere',
    x => x.member.root = r, x => x.member.key = b, x => x.member.record.id = randomUUID(),
    x => x.management.members.push({ ...x.member, id: randomUUID() }),
    x => x.management.members.push({ ...x.member, key: key('7') }),
    x => x.management.leaseSignal = undefined, x => x.hint.sig = 'bad', x => x.member.cert = { key: key('4'), until: 59000 },
    x => x.hint.b = key('5'), x => x.hint.p = r, x => x.hint.r = graph.authors.C, x => x.hint.roundId = graph.rounds.y,
    x => x.hint.exp = 1000, x => x.status.blocked.push({ author: key('4') }),
  ]) {
    const x = pair(t);
    change(x);
    await assert.rejects(x.register(), String(change));
    x.status.blocked.length = 0;
    assert.deepEqual(await x.locate(), []);
  }
});

test('B 续租、同包幂等、同时间冲突、撤回乱序和先撤后到，旧租不能复活', async t => {
  const x = pair(t);
  assert.deepEqual(await (await x.register()).json(), { v: 1, profile, hintHash: JSON.stringify(x.hint) });
  await x.register();
  await x.register({ iat: 950 });
  await assert.rejects(x.register({ iat: 950, state: 'withdraw' }), /conflict/);
  assert.deepEqual(await x.locate(), [{ ...x.hint, iat: 950 }]);
  await assert.rejects(x.register({ state: 'withdraw' }), /conflict/);
  for (const y of [x, pair(t)]) {
    await y.register({ iat: 980, exp: 1001, state: 'withdraw' });
    y.tick(2);
    await assert.rejects(y.register(), /conflict/);
    assert.deepEqual(await y.locate(), []);
    await y.register({ iat: 1002 });
    assert.equal((await y.locate()).length, 1);
  }
});

test('同证续租沿用原租约，换证或实例替换立即作废旧租', async t => {
  const registration = new AbortController();
  const x = pair(t, { registration: registration.signal });
  const scope = { profile, space: x.local.space, r, p, roundId, b };
  await x.register();
  const first = x.source.lookup(scope, x.member.key);
  await x.register({ iat: 950 });
  const renewed = x.source.lookup(scope, x.member.key);
  assert.equal(renewed.signal, first.signal);
  assert.ok(!first.signal.aborted);
  const cert = { key: x.member.key, until: 59000 };
  x.member.cert = cert;
  await x.register({ iat: 960, aCert: cert });
  assert.ok(first.signal.aborted);
  const swapped = x.source.lookup(scope, x.member.key);
  assert.notEqual(swapped.signal, first.signal);
  const id = randomUUID();
  Object.assign(x.member, { id });
  Object.assign(x.member.record, { id, owner: id });
  x.management.source.id = id;
  await x.register({ iat: 970, aCert: cert });
  assert.ok(swapped.signal.aborted);
  assert.equal(x.source.lookup(scope, x.member.key).id, id);
});

test('到期、断连或换根再切回都须重新登记', async t => {
  for (const invalidate of [x => x.tick(101), x => x.lease.abort(), x => {
    x.local.root = key('5');
    x.lease.abort();
    x.local.root = p;
  }]) {
    const x = pair(t);
    await x.register({ exp: 1100 });
    invalidate(x);
    assert.deepEqual(await x.locate(), []);
  }
});

test('B 拒绝自报、未消费、跨人、裸机器、错轮、错受众与通道失效，零签答', async t => {
  for (const change of [
    (_, v, ev) => ev.source.consumed = undefined, (_, v, ev) => ev.source.consumed.proofId = randomUUID(),
    (_, v, ev) => ev.source.consumed.audience = key('4'), (_, v, ev) => ev.source.origin = 'plugin',
    (_, v, ev) => delete ev.source.friend.rootAuthor, (_, v, ev) => ev.source.friend.bindingAuthor = key('7'),
    (_, v, ev) => ev.peer = { ...ev.peer, endpoint: 'b' }, (_, v, ev) => ev.peer = { ...ev.peer, scope: 'other' },
    (_, v, ev) => ev.peer = { ...ev.peer, cert: { key: ev.peer.machine, until: 0 } },
    (_, v, ev) => ev.roundId = graph.rounds.y, (_, v, ev) => ev.signLocated = undefined, (_, v, ev) => ev.deadline = undefined,
    x => x.channel.certified = false, x => x.channel.conflict = true, x => x.channel.until = 1,
    x => x.status.blocked.push({ author: r }), x => x.local.root = key('7'), x => x.closeB(),
    (_, v) => v.r = graph.authors.C, (_, v) => v.b = key('6'), (_, v) => v.roundId = graph.rounds.y,
    (_, v) => v.audience = key('6'), (_, v) => v.sig = 'other',
  ]) {
    const x = pair(t);
    await x.register();
    const v = x.request('locate');
    await assert.rejects(x.send(v, ev => { change(x, v, ev); return ev; }), String(change));
    assert.equal(x.signLocated.mock.callCount(), 0);
  }
});

test('locate 只认宿主已消费的本人证明，签答限本次一回，裸请求、discover 与 use 在签答前拒绝', async t => {
  const x = pair(t), v = x.request('locate');
  await x.register();
  const reply = await (await x.send(v)).json();
  assert.deepEqual(reply.result.data.hints, [x.hint]);
  assert.equal(reply.sig, 'B');
  assert.equal(x.protocol.checkArrival.mock.callCount(), 1);
  assert.deepEqual(x.signLocated.mock.calls[0].arguments[0], { v: 1, profile, r, audience: b, generation: null,
    requestHash: JSON.stringify(v), result: { action: 'locate', data: { hints: [x.hint] } }, iat: 1000, exp: 2000 });
  await assert.rejects(x.enter('incoming-discovery', v), { code: 'unsupported' });
  await assert.rejects(x.send(x.request('discover')), { code: 'unsupported' });
  await assert.rejects(x.enter('incoming-use', x.envelope(x.request('apply'))), { code: 'unsupported' });
  await assert.rejects(x.enter('forward-discovery', x.envelope(v)), { code: 'unsupported' });
  await assert.rejects(x.enter('select', x.envelope(v)), { code: 'unsupported' });
  assert.equal(x.signLocated.mock.callCount(), 1);
});

test('B 签答等待和首读仍核绑定与取消', async t => {
  const held = Promise.withResolvers(), resume = Promise.withResolvers();
  const x = pair(t, { sign() { held.resolve(); return resume.promise; } });
  const pending = x.send(x.request('locate'));
  await Promise.race([held.promise, pending.then(() => assert.fail('未等待签答'))]);
  x.channel.bound = false;
  resume.resolve('B');
  await assert.rejects(pending, /forbidden/);
  x.channel.bound = true;
  const response = await x.send(x.request('locate'));
  x.valid.abort();
  await assert.rejects(response.bytes(), /cancelled/);
  assert.equal(x.signLocated.mock.callCount(), 2);
});

test('签答与首读不晚于宿主给的入站期限、请求、Owner 与两端证书', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const x = pair(t, { deadline: 1100 });
  const locate = ev => x.send(x.request('locate'), ev);
  for (const deadline of ['1100', 1100.5, Infinity, 1000]) {
    await assert.rejects(locate(ev => ({ ...ev, deadline })), { code: deadline === 1000 ? 'timeout' : 'unsupported' });
  }
  assert.equal(x.signLocated.mock.callCount(), 0);
  const response = await locate();
  assert.equal(x.signLocated.mock.calls[0].arguments[0].exp, 1100);
  x.tick(100);
  await assert.rejects(response.bytes(), { code: 'timeout' });
  assert.equal(x.signLocated.mock.callCount(), 1);
});

test('签答期间超时丢弃晚答', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const x = pair(t, { deadline: 1100, sign: () => {
    x.tick(100);
    return 'B';
  } });
  await assert.rejects(x.send(x.request('locate')), { code: 'timeout' });
  assert.equal(x.signLocated.mock.callCount(), 1);
});

test('签答时关轮或提示撤回，丢弃晚答', async t => {
  const x = pair(t, { sign() { x.closeB(); return 'B'; } });
  await x.register();
  await assert.rejects(x.send(x.request('locate')), /forbidden|cancelled/);
  const y = pair(t, { sign() { y.lease.abort(); return 'B'; } });
  await y.register();
  await assert.rejects(y.send(y.request('locate')), /cancelled/);
  assert.equal(x.signLocated.mock.callCount() + y.signLocated.mock.callCount(), 2);
});

// 签答交接在调用当下同步撤回提示、再永不返回：处理器仍须按取消结束，不能挂住。
test('签答交接同步撤回提示且不返回时报 cancelled', { timeout: 2000 }, async t => {
  const x = pair(t, { sign() { x.lease.abort(); return new Promise(() => {}); } });
  await x.register();
  await assert.rejects(x.send(x.request('locate')), { code: 'cancelled' });
  assert.equal(x.signLocated.mock.callCount(), 1);
});

test('B 同一轮超过 16 条有效提示报 limit，不截断签答', async t => {
  const x = pair(t);
  for (let i = 0; i < 17; i++) {
    const id = randomUUID(), a = 'ed25519:' + (i + 20).toString(16).padStart(64, '0'), cert = { key: a, until: 60000 };
    Object.assign(x.management.source, { id, key: a });
    Object.assign(x.member, { id, key: a, cert });
    Object.assign(x.member.record, { id, owner: id, machine: a });
    await x.register({ a, aCert: cert });
  }
  await assert.rejects(x.locate(), /limit/);
  assert.equal(x.signLocated.mock.callCount(), 0);
});
