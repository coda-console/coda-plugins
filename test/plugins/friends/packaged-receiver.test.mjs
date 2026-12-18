import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createPackagedProvider } from '../../../plugins/friends/lib/packaged-provider.mjs';
import { createPackagedReceiver, gatewayStreams, readEntity, receiverPaths } from '../../../plugins/friends/lib/packaged-receiver.mjs';
import graph from './fixtures/friend-graph-v1.json' with { type: 'json' };

const { authors: { A: r, B: p }, rounds: { x: roundId } } = graph;
const kind = 'friends/packaged-access@1', profile = 'root-lock-revoke-receipt-view/1';
const key = digit => 'ed25519:' + digit.repeat(64);
const b = key('3'), space = 'coda-space/' + randomUUID();
const headers = { 'content-type': 'application/json' };
const json = bytes => new Response(bytes, { headers });

// 这里只隔离处理器的依赖，图谱提交、对齐与取消由 friend-graph-sync 和 packaged-cross-root 联验。
function rounds(root, other) {
  const end = new AbortController();
  return {
    signal: new AbortController().signal,
    current: (self, peer) => self === root && peer === other && !end.signal.aborted ? { roundId, signal: end.signal } : null,
    close: () => end.abort(),
  };
}

function setup(t, { c = key('1'), d = key('2'), link = false } = {}) {
  const facts = rounds(r, p);
  const record = (owner, machine, names) => ({
    owner, machine, kind, id: randomUUID(), enabled: true, profile,
    streams: Object.fromEntries(names.map(name => [name, { shape: 'http', subprotocol: 'friend-packaged-access/1' }])),
  });
  const local = { id: randomUUID(), key: c, root: r, space };
  local.record = record(local.id, c, gatewayStreams);
  const sender = { id: d === c ? local.id : randomUUID(), key: d, root: r, space, profile, enabled: true };
  const friend = {
    node: link ? 'link:x' : 'node:y', scope: 'coda-tailnet/site', peerNode: 'y', author: p, machine: b,
    bound: true, certified: true, ...link ? { mode: 'link', linkId: 'x' } : { mode: 'node' },
  };
  const calls = [];
  const peer = {
    id: randomUUID(), machine: b, root: p, localKey: c, localRoot: r, channel: friend.node, scope: friend.scope,
    endpoint: 'y', mutual: true, online: true, openStream(...args) { calls.push(args); return json('reply'); },
  };
  peer.record = record(peer.id, b, gatewayStreams);
  const status = { friends: [friend], blocked: [], certificate: { root: r, key: c, active: true } };
  const evidence = {
    source: { ...sender, origin: 'native-owner' },
    members: d === c ? [sender] : [sender, { ...sender, id: local.id, key: c }], local, peers: [peer],
    accord: { spec: { author: r }, status }, signal: new AbortController().signal,
  };
  const stream = { kind, id: local.record.id, name: 'select' };
  const request = { r, p, roundId, d, c, b };
  const paths = () => receiverPaths(evidence, facts, stream, request);
  const consumed = { channel: peer.channel, scope: peer.scope, recordId: peer.record.id };
  return { facts, evidence, sender, status, friend, peer, consumed, calls, stream, request, paths, close: facts.close };
}

test('单通道随 Mac 角色交换，D 无网关记录，D=C 同样要求机主来历', t => {
  for (const [c, other, link] of [[key('1'), key('2'), false], [key('2'), key('1'), true]]) {
    for (const d of [other, c]) {
      const x = setup(t, { c, d, link });
      x.stream.name = 'select';
      delete x.request.b;
      assert.deepEqual(x.paths().map(one => one.expected), [{ r, p, roundId, d, c, space, b }]);
      x.evidence.source.origin = 'plugin';
      assert.throws(x.paths, /forbidden/);
    }
  }
});

test('认证期望取自成员、锚与事实库，不能让请求自填 D、C、根或空间；关轮立即失效', t => {
  const x = setup(t);
  Object.assign(x.request, { d: key('8'), c: key('9'), r: key('0'), space: 'elsewhere' });
  assert.deepEqual(x.paths()[0].expected, { r, p, roundId, d: key('2'), c: key('1'), space, b });
  x.close();
  assert.throws(x.paths, /forbidden/);
});

test('错来源、未就绪、错轮、拉黑、禁用或旧 C 均拒绝', t => {
  for (const change of [
    x => x.friend.bound = false, x => x.friend.certified = false, x => x.friend.conflict = true,
    x => x.evidence.members = [], x => x.sender.space = 'other', x => x.sender.root = p,
    x => x.sender.key = b, x => x.sender.enabled = false, x => x.sender.profile = 'old',
    x => x.status.certificate.active = false, x => x.close(),
    x => x.request.roundId = graph.rounds.y, x => x.request.p = r,
    x => x.status.blocked.push({ author: p }), x => x.evidence.local.record.enabled = false,
    x => x.stream.id = 'local', x => x.stream.name = 'incoming-use',
    x => x.stream.name = 'forward-discovery', x => x.stream.name = 'forward-use',
  ]) {
    const x = setup(t);
    change(x);
    assert.throws(x.paths, /forbidden|unsupported/, String(change));
    assert.equal(x.calls.length, 0);
  }
});

test('单边、错端点、冲突、裸机器或错范围均无路径', t => {
  for (const change of [
    x => x.peer.endpoint = 'z', x => x.friend.node = 'node:z',
    x => x.peer.scope = space, x => x.peer.localRoot = p, x => x.peer.machine = key('5'),
    x => x.peer.online = false, x => x.status.blocked.push({ author: b }),
  ]) {
    const x = setup(t);
    change(x);
    assert.deepEqual(x.paths(), [], String(change));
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

test('缺冻结校验器或签答能力没有回退入口', async t => {
  const x = setup(t);
  await assert.rejects(createPackagedReceiver({ facts: x.facts })(x.stream, x.evidence), /unsupported/);
  assert.equal(x.calls.length, 0);
});

// 只控制协议校验的成败。选路、去重和取消都经过 receive。
function receiver(t, { checkForward } = {}) {
  const x = setup(t);
  const { c, d } = x.request;
  x.evidence.local.cert = { key: c, until: 60000 };
  x.sender.cert = { key: d, until: 60000 };
  x.evidence.members[1].cert = x.evidence.local.cert;
  x.peer.cert = { key: b, until: 60000 };
  const decode = (_, bytes) => JSON.parse(bytes);
  const protocol = {
    checkMutualQuery() {}, checkMutualProof() {}, decodeStream: t.mock.fn(decode), canonical: JSON.stringify, checkCert() {}, checkSelected() {},
    checkForward: t.mock.fn(checkForward),
  };
  const signSelected = t.mock.fn(() => 'signed');
  const receive = createPackagedReceiver({ protocol, facts: x.facts, signSelected, now: () => 1000 });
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
  function addNewerPath(machine) {
    const peer = { ...x.peer, channel: 'node:z', endpoint: 'z', machine, cert: { key: machine, until: 60000 } };
    if (machine !== b) {
      peer.id = randomUUID();
      peer.record = { ...x.peer.record, machine, owner: peer.id, id: randomUUID() };
    }
    x.evidence.peers.push(peer);
    x.status.friends.push({ ...x.friend, node: peer.channel, peerNode: peer.endpoint, machine, updatedAt: 10 });
    return peer;
  }
  const route = { v: 1, profile, r, p, roundId, c, d, nonce: '1'.repeat(32) };
  const action = name => ({ ...x.request, command: { action: name }, sig: 'original' });
  return { ...x, protocol, signSelected, upstream, send, addNewerPath, route, action };
}

test('转送流是旧报文：两档都在读正文前拒绝，不签答也不开流', async t => {
  for (const discovery of [false, true]) {
    const x = receiver(t);
    const deps = { protocol: x.protocol, facts: x.facts, signSelected: x.signSelected, now: () => 1000,
      ...discovery && { profile: 'discovery/1' } };
    if (discovery) x.evidence.local.record.profile = 'discovery/1';
    const receive = createPackagedReceiver(deps);
    for (const [name, action] of [['forward-discovery', 'discover'], ['forward-discovery', 'locate'], ['forward-use', 'apply']]) {
      const owner = { d: x.sender.key, dCert: x.sender.cert, requestHash: randomUUID(), exp: 2000 };
      await assert.rejects(receive({ ...x.stream, name, signal: x.upstream.signal, headers: new Headers(headers),
        body: json(JSON.stringify({ owner, request: x.action(action) })).body }, x.evidence), { code: 'unsupported' });
    }
    assert.equal(x.protocol.decodeStream.mock.callCount(), 0);
    assert.equal(x.signSelected.mock.callCount(), 0);
    assert.equal(x.calls.length, 0);
  }
});

test('选候选不依赖互认，未互认的 B 不签答', async t => {
  const x = receiver(t);
  const record = x.peer.record;
  delete x.peer.record;
  x.peer.mutual = false;
  assert.equal(x.paths().length, 1);
  x.peer.record = record;
  await assert.rejects(x.send('select', x.route), /forbidden/);
  x.peer.mutual = true;
  delete x.protocol.checkMutualProof;
  const receive = createPackagedReceiver({ ...x, profile });
  await assert.rejects(receive(x.stream, x.evidence), /unsupported/);
  assert.equal(x.signSelected.mock.callCount(), 0);
});

test('旧 B、实际记录定位或归属不符均不放行', async t => {
  for (const change of [
    x => x.peer.record.owner = randomUUID(), x => x.peer.record.id = 'local', x => x.peer.record.machine = r,
    x => x.peer.record.profile = 'old', x => delete x.peer.record.streams['incoming-discovery'],
  ]) {
    const x = receiver(t);
    change(x);
    await assert.rejects(x.send('select', x.route), /gateway_unreachable/);
    assert.equal(x.signSelected.mock.callCount(), 0);
  }
});

test('receive select 只签答，本次宿主已核的 B 优先于本地排序和上次路径，同一 Owner 不签第二次', async t => {
  const x = receiver(t);
  const newer = x.addNewerPath(key('4'));
  const select = async (route, peer, hash) => (await x.send('select', route, hash, peer)).json();
  const first = await select(x.route);
  assert.equal(first.b, b);
  assert.deepEqual(first, { ...x.signSelected.mock.calls[0].arguments[0], sig: 'signed' });
  const next = await select({ ...x.route, nonce: '2'.repeat(32) }, newer);
  assert.equal(next.b, key('4'));
  const hash = randomUUID();
  await select({ ...x.route, nonce: '3'.repeat(32) }, undefined, hash);
  await assert.rejects(x.send('select', { ...x.route, nonce: '3'.repeat(32) }, hash), { code: 'replay' });
  assert.equal(x.signSelected.mock.callCount(), 3);
  assert.equal(x.calls.length, 0);
});

test('同一 B 的已核通道失效、重复或矛盾时不改投另一条', async t => {
  for (const change of [
    x => x.peer.online = false,
    x => x.status.friends.push({ ...x.friend }),
    x => x.evidence.peers.push({ ...x.peer }),
    x => x.evidence.peers.push({ ...x.peer, id: randomUUID() }),
  ]) {
    const x = receiver(t);
    x.addNewerPath(b);
    change(x);
    await assert.rejects(x.send('select', x.route));
    assert.equal(x.signSelected.mock.callCount(), 0);
  }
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

// B 的真实入站，取 C 侧夹具的绑定与证书。控制宿主认证快照、协议校验与持久消费。
function pair(t, { same = false, sign, consume, deadline, registration } = {}) {
  const x = receiver(t), { c } = x.request, a = same ? b : key('4');
  const lease = new AbortController(), valid = new AbortController();
  const local = { id: x.peer.id, key: b, root: p, space: 'provider', cert: x.peer.cert, record: x.peer.record };
  const id = same ? local.id : randomUUID();
  const member = { id, key: a, root: p, space: local.space, profile, enabled: true,
    record: { kind: 'coda/packaged-access@1', id, owner: id, machine: a, profile, enabled: true, streams: {
      'accept-discovery': local.record.streams.hint, 'accept-use': local.record.streams.hint,
    } } };
  const channel = { ...x.friend, author: r, machine: c, node: 'node:c', peerNode: 'c' };
  const status = { certificate: { key: b, root: p, active: true }, friends: [channel], blocked: [] };
  const base = { local, accord: { spec: { author: p }, status }, signal: valid.signal };
  const management = { ...base, members: [member], source: { id, key: a, root: p, space: local.space, origin: 'holder-management' },
    leaseSignal: lease.signal };
  const peer = { ...x.peer, id: x.evidence.local.id, machine: c, root: r, localKey: b, localRoot: p, endpoint: 'c',
    channel: channel.node, cert: x.evidence.local.cert, record: x.evidence.local.record };
  const friend = { author: r, bindingAuthor: r, rootAuthor: r, machine: c, channel: channel.node, scope: channel.scope };
  const inbound = { ...base, peer, source: { origin: 'friend', friend } };
  const compare = (value, expected, fields) => fields.forEach(field => assert.equal(value[field], expected[field]));
  const protocol = {
    ...x.protocol, digest: JSON.stringify, checkReply: t.mock.fn(),
    checkCert(cert, root, machine, now) { assert.ok(cert.key === machine && cert.until > now); },
    checkHint(value, expected, now) {
      compare(value, expected, ['r', 'p', 'roundId', 'b', 'a']);
      assert.ok(value.sig === 'A' && value.iat <= now && value.exp > now);
    },
    checkIncoming(value, name, expected) {
      compare(value, expected, ['r', 'p', 'roundId', 'b', 'c']);
      assert.equal(name, 'incoming-' + scope(value));
      assert.equal(value.sig, 'original');
    },
    checkTarget: t.mock.fn((value, expected) => {
      assert.equal(expected.stream, 'incoming-discovery');
      assert.equal(expected.search, '');
      assert.equal(value.audience, expected.audience);
    }),
  };
  const seen = new Set();
  const consumeLocate = t.mock.fn(consume ?? (proof => !seen.has(proof.proofId) && !!seen.add(proof.proofId)));
  const signLocated = t.mock.fn(sign ?? (() => 'B'));
  let time = 1000;
  const facts = rounds(p, r);
  const deps = { protocol, facts, consumeLocate, signLocated, now: () => time };
  if (deadline !== undefined) {
    deps.profile = local.record.profile = peer.record.profile = 'discovery/1';
    delete inbound.accord;
    Object.assign(inbound, { deadline, roundId, endpoint: 'b' });
    Object.assign(peer, friend, { recordId: peer.record.id });
    channel.until = peer.cert.until;
    facts.allowsIncoming = (self, root, machine, supplied, binding) => self === local && root === r && machine === c
      && supplied === undefined && binding.check(channel);
  }
  const receive = createPackagedProvider({ ...deps, registration });
  function enter(name, value, ev = inbound, options = {}) {
    if (ev === inbound) ev = { ...ev, source: { consumedRequestHash: protocol.digest(value), ...ev.source } };
    return receive({ kind, id: local.record.id, name, method: 'POST', suffix: '', search: '',
      headers: new Headers(headers), body: json(JSON.stringify(value)).body,
      signal: new AbortController().signal, ...options }, ev);
  }
  const hint = { r, p, roundId, b, a, iat: 900, exp: 5000, sig: 'A', state: 'offer' };
  const register = (changes = {}) => enter('hint', { ...hint, ...changes }, management);
  const scope = value => ['discover', 'locate'].includes(value.command.action) ? 'discovery' : 'use';
  const request = name => ({ ...x.action(name), audience: name === 'locate' ? b : a, proofId: randomUUID(), exp: 2000 });
  const send = value => enter('incoming-' + scope(value), value);
  const locate = async () => (await (await send(request('locate'))).json()).result.data.hints;
  return { ...x, source: receive.source, closeB: facts.close, protocol, deps, member, status, local, inbound, management, channel, friend, lease, valid,
    signLocated, consumeLocate, enter, hint, register, request, send, locate, tick: ms => time += ms };
}

test('B 仅向有效发现登记交接读口，按封禁过滤后至多列 16 项', async t => {
  const registration = new AbortController();
  assert.equal(pair(t, { registration: registration.signal }).source, undefined);
  assert.equal(pair(t, { deadline: 2000 }).source, undefined);
  assert.equal(pair(t, { deadline: 2000, registration: AbortSignal.abort() }).source, undefined);
  const x = pair(t, { deadline: 2000, registration: registration.signal });
  const scope = { profile: 'discovery/1', space: x.local.space, r, p, roundId, b };
  x.deps.facts.allowsHint = () => true;
  const authors = Array.from({ length: 17 }, (_, i) => 'ed25519:' + i.toString(16).padStart(64, '0'));
  for (const a of authors) {
    const cert = { key: a };
    const member = { ...x.member, key: a, cert, profile: scope.profile,
      record: { ...x.member.record, machine: a, profile: scope.profile } };
    await x.enter('hint', { ...x.hint, a, aCert: cert, profile: scope.profile },
      { ...x.management, members: [member], source: { ...x.management.source, key: a } });
  }
  assert.throws(() => x.source.list(scope, []), { code: 'limit' });
  const rows = x.source.list(scope, [{ author: authors[0] }]);
  assert.deepEqual(rows.map(row => row.hint.a), authors.slice(1));
  assert.equal(x.source.lookup(scope, authors[1]).signal, rows[0].signal);
  registration.abort();
  assert.ok(rows.every(row => row.signal.aborted));
  assert.deepEqual(x.source.list(scope, []), []);
  assert.equal(x.source.lookup(scope, authors[1]), undefined);
});

test('旧校验器不能装配 discovery，未知档不能回退', async t => {
  const x = pair(t);
  delete x.deps.protocol.checkMutualQuery;
  for (const profile of ['discovery/1', 'unknown', x.local.record.profile]) {
    const receive = createPackagedProvider({ ...x.deps, profile });
    await assert.rejects(receive({ name: 'hint' }, x.management), /unsupported/);
  }
});

test('B 只收管理侧同空间登记，错成员、机器、记录、锚、签名或轮次均不留提示', async t => {
  for (const change of [
    x => x.management.source.origin = 'plugin', x => x.management.members = [], x => x.member.space = 'elsewhere',
    x => x.member.root = r, x => x.member.key = b, x => x.member.record.id = randomUUID(),
    x => x.management.members.push({ ...x.member, id: randomUUID() }),
    x => x.management.members.push({ ...x.member, key: key('7') }),
    x => x.management.leaseSignal = undefined, x => x.hint.sig = 'bad',
    x => x.hint.b = key('5'), x => x.hint.roundId = graph.rounds.y, x => x.hint.exp = 1000,
  ]) {
    const x = pair(t);
    change(x);
    await assert.rejects(x.register(), String(change));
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

test('B 拒绝自报、跨人、裸机器、错轮、错受众与通道失效，零消费零签答', async t => {
  for (const change of [
    x => x.inbound.source.consumedRequestHash = undefined, x => x.inbound.source.consumedRequestHash = 'other',
    x => x.inbound.source.origin = 'plugin', x => delete x.friend.rootAuthor, x => x.friend.bindingAuthor = key('7'),
    x => x.channel.certified = false, x => x.channel.conflict = true, x => x.inbound.peer.endpoint = 'other',
    x => x.inbound.peer.mutual = false, x => x.inbound.peer.scope = 'other', x => x.inbound.peer.cert = { until: 0 },
    x => x.status.blocked.push({ author: r }), x => x.local.root = key('7'), x => x.closeB(),
    (_, v) => v.r = graph.authors.C, (_, v) => v.b = key('6'), (_, v) => v.roundId = graph.rounds.y,
    (_, v) => v.audience = key('6'), (_, v) => v.sig = 'other',
  ]) {
    const x = pair(t);
    await x.register();
    for (const action of ['locate', 'discover']) {
      const v = x.request(action);
      change(x, v);
      await assert.rejects(x.enter('incoming-discovery', v), String(change));
    }
    assert.equal(x.signLocated.mock.callCount() + x.consumeLocate.mock.callCount(), 0);
  }
});

test('locate 只消费本人给 B 的证明，重放和缺持久消费或限定签答拒绝', async t => {
  const x = pair(t), v = x.request('locate');
  await x.register();
  const reply = await (await x.send(v)).json();
  assert.deepEqual(reply.result.data.hints, [x.hint]);
  assert.equal(reply.sig, 'B');
  assert.deepEqual(x.consumeLocate.mock.calls[0].arguments[0], { r, audience: b, proofId: v.proofId, exp: v.exp });
  await assert.rejects(x.send(v), /replay/);
  await assert.rejects(x.enter('incoming-use', v));
  await assert.rejects(x.enter('forward-discovery', v));
  for (const dep of ['consumeLocate', 'signLocated']) {
    const receive = createPackagedProvider({ ...x.deps, [dep]: undefined });
    await assert.rejects(receive({ name: 'incoming-discovery' }, x.inbound), /unsupported/);
  }
  assert.equal(x.signLocated.mock.callCount(), 1);
});

test('B 按核销交接定位，签答等待和首读仍核绑定与取消', async t => {
  const held = Promise.withResolvers(), resume = Promise.withResolvers();
  const x = pair(t, { deadline: 2000, sign() { held.resolve(); return resume.promise; } });
  const { id, recordId, cert, endpoint } = x.inbound.peer;
  x.inbound.peer = { ...x.friend, id, recordId, cert, endpoint };
  const locate = () => x.enter('incoming-discovery', x.request('locate'));
  const pending = locate();
  await Promise.race([held.promise, pending.then(() => assert.fail('未等待签答'))]);
  x.channel.bound = false;
  resume.resolve('B');
  await assert.rejects(pending, /forbidden/);
  x.channel.bound = true;
  const response = await locate();
  x.valid.abort();
  await assert.rejects(response.bytes(), /cancelled/);
  assert.equal(x.signLocated.mock.callCount(), 2);
});

test('发现档定位只缩短签答和首次读取时限，原证明仍消费到请求截止', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const x = pair(t, { deadline: 1100 }), v = x.request('locate');
  const locate = () => x.enter('incoming-discovery', v);
  for (const deadline of [undefined, '1100', 1100.5, Infinity, 1000]) {
    x.inbound.deadline = deadline;
    await assert.rejects(locate(), { code: deadline === 1000 ? 'timeout' : 'forbidden' });
  }
  assert.equal(x.consumeLocate.mock.callCount(), 0);
  x.inbound.deadline = 1100;
  const response = await locate();
  assert.deepEqual(x.consumeLocate.mock.calls[0].arguments[0], { r, audience: b, proofId: v.proofId, exp: v.exp });
  assert.equal(x.signLocated.mock.calls[0].arguments[0].exp, 1100);
  x.tick(100);
  x.inbound.deadline = 1500;
  await assert.rejects(response.bytes(), { code: 'timeout' });
  await assert.rejects(locate(), { code: 'replay' });
  assert.equal(x.signLocated.mock.callCount(), 1);
});

for (const stage of ['consume', 'sign']) test('发现档定位在互认截止丢弃晚答 ' + stage, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const x = pair(t, { deadline: 1100, [stage]: () => {
    x.tick(100);
    return stage === 'consume' ? true : 'B';
  } });
  await assert.rejects(x.enter('incoming-discovery', x.request('locate')), { code: 'timeout' });
  assert.equal(x.consumeLocate.mock.callCount(), 1);
  assert.equal(x.signLocated.mock.callCount(), Number(stage === 'sign'));
});

for (const deadline of [undefined, 2000]) test('B 不转送发现与 use，旧报文在消费和签答前拒绝 ' + (deadline ? '发现档' : '完整档'), async t => {
  const x = pair(t, { deadline });
  // 即使已有该 A 的有效提示。
  if (!deadline) await x.register();
  for (const action of ['discover', 'list', 'apply']) {
    if (deadline && action !== 'discover') continue;
    await assert.rejects(x.send(x.request(action)), { code: 'unsupported' });
  }
  assert.equal(x.consumeLocate.mock.callCount() + x.signLocated.mock.callCount() + x.protocol.checkReply.mock.callCount(), 0);
});

test('签答时关轮，丢弃晚答且同一证明不重做 locate', async t => {
  const x = pair(t, { sign() { x.closeB(); return 'B'; } });
  await x.register();
  const v = x.request('locate');
  await assert.rejects(x.send(v), /forbidden/);
  await assert.rejects(x.send(v), /forbidden/);
  assert.equal(x.consumeLocate.mock.callCount(), 1);
  assert.equal(x.signLocated.mock.callCount(), 1);
});

test('B 同一轮超过 16 条有效提示报 limit，不截断签答', async t => {
  const x = pair(t);
  for (let i = 0; i < 17; i++) {
    const id = randomUUID(), a = 'ed25519:' + (i + 20).toString(16).padStart(64, '0');
    Object.assign(x.management.source, { id, key: a });
    Object.assign(x.member, { id, key: a });
    Object.assign(x.member.record, { id, owner: id, machine: a });
    await x.register({ a });
  }
  await assert.rejects(x.locate(), /limit/);
  assert.equal(x.signLocated.mock.callCount(), 0);
});
