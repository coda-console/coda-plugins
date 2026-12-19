import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createPackagedReceiver, gatewayStreams, readEntity, receiverPaths } from '../../../plugins/friends/lib/packaged-receiver.mjs';
import { rootChannels } from '../../../plugins/friends/lib/session-read.mjs';
import graph from './fixtures/friend-graph-v1.json' with { type: 'json' };

const { authors: { A: r, B: p }, rounds: { x: roundId } } = graph;
const kind = 'friends/packaged-access@1', profile = 'discovery/2';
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
