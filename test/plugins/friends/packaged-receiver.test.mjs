import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { openFriendFactsStore } from '../../../plugins/friends/lib/friend-facts-store.mjs';
import { createPackagedReceiver, forward, readEntity, receiverPaths } from '../../../plugins/friends/lib/packaged-receiver.mjs';
import graph from './fixtures/friend-graph-v1.json' with { type: 'json' };

const { authors: { A: r, B: p }, rounds: { x: roundId }, records } = graph;
const kind = 'friends/packaged-access@1', profile = 'root-lock-revoke-receipt-view/1';
const key = digit => 'ed25519:' + digit.repeat(64);
const b = key('3'), space = 'coda-space/' + randomUUID();
const headers = { 'content-type': 'application/json' };
const json = bytes => new Response(bytes, { headers });

function setup(t, { c = key('1'), d = key('2'), link = false } = {}) {
  const facts = openFriendFactsStore(':memory:', { servedRoots: [r] });
  t.after(() => facts.close());
  const push = (lane, record) => facts.push({ servedRoot: r, source: 'replica', items: [{ lane, record }] });
  for (const claim of [records.a, records.b]) push('claim', claim);
  const record = (owner, machine, names) => ({
    owner, machine, kind, id: randomUUID(), enabled: true, profile,
    streams: Object.fromEntries(names.map(name => [name, { shape: 'http', subprotocol: 'friend-packaged-access/1' }])),
  });
  const local = { id: randomUUID(), key: c, root: r, space };
  local.record = record(local.id, c, ['select', 'forward-discovery', 'forward-use']);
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
  peer.record = record(peer.id, b, ['incoming-discovery', 'incoming-use']);
  const status = { friends: [friend], blocked: [], certificate: { root: r, key: c, active: true } };
  const evidence = {
    source: { ...sender, origin: 'native-owner' }, members: [sender], local, peers: [peer], synced: true,
    accord: { spec: { author: r }, status }, signal: new AbortController().signal,
  };
  const stream = { kind, id: local.record.id, name: 'forward-use' };
  const request = { r, p, roundId, d, c, b };
  const paths = () => receiverPaths(evidence, facts, stream, request);
  return { facts, evidence, sender, status, friend, peer, calls, stream, request, paths, close: () => push('close', records.d) };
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
    x => x.status.certificate.active = false, x => x.evidence.synced = false,
    x => x.request.roundId = graph.rounds.y, x => x.request.p = r,
    x => x.status.blocked.push({ author: p }), x => x.evidence.local.record.enabled = false,
    x => x.stream.id = 'local', x => x.stream.name = 'incoming-use',
  ]) {
    const x = setup(t);
    change(x);
    assert.throws(x.paths, /forbidden|unsupported/, String(change));
    assert.equal(x.calls.length, 0);
  }
});

test('单边、错端点、冲突、裸机器、错范围、记录定位不符、旧 B 或已签给其他 B 均无路径', t => {
  for (const change of [
    x => x.peer.mutual = false, x => x.peer.endpoint = 'z', x => x.friend.node = 'node:z',
    x => x.peer.scope = space, x => x.peer.localRoot = p, x => x.peer.machine = key('5'),
    x => x.peer.record.owner = randomUUID(), x => x.peer.record.id = 'local', x => x.peer.record.machine = r,
    x => x.peer.record.profile = 'old', x => delete x.peer.record.streams['incoming-discovery'],
    x => x.peer.online = false, x => x.status.blocked.push({ author: b }), x => x.request.b = key('4'),
  ]) {
    const x = setup(t);
    change(x);
    assert.deepEqual(x.paths(), [], String(change));
    assert.equal(x.calls.length, 0);
  }
});

test('只向真实 B 记录的两个 incoming 流 POST 原字节，无上游头、地址和 Owner', async t => {
  const x = setup(t, { link: true }), [path] = x.paths(), bytes = Buffer.from('{"signed":"原文"}');
  const { signal } = x.evidence;
  for (const scope of ['discovery', 'use']) {
    const reply = await forward(path, 'forward-' + scope, bytes, signal);
    assert.equal(reply.body.toString(), 'reply');
    assert.deepEqual(x.calls.shift(), [{ kind: 'coda/accord@1', id: 'local' }, 'friend', {
      method: 'POST', headers, body: bytes, signal,
      suffix: '/link%3Ax/coda-tailnet%2Fsite/friends%2Fpackaged-access%401/' + x.peer.record.id + '/streams/incoming-' + scope,
    }]);
  }
  await assert.rejects(forward(path, 'share', bytes, signal), /invalid/);
  assert.equal(x.calls.length, 0);
});

test('按流读取时限制包装与回复字节，拒绝压缩、非 JSON 和截断', async t => {
  const x = setup(t), [path] = x.paths(), { signal } = x.evidence;
  assert.equal((await readEntity(json(Buffer.alloc(65536)), signal)).length, 65536);
  await assert.rejects(readEntity(json(Buffer.alloc(65537)), signal), /limit/);
  await assert.rejects(readEntity(new Response('text'), signal), /invalid/);
  const encoded = json('x');
  encoded.headers.set('content-encoding', 'gzip');
  await assert.rejects(readEntity(encoded, signal), /invalid/);
  x.peer.openStream = () => json(Buffer.alloc(524289));
  await assert.rejects(forward(path, 'forward-use', Buffer.of(1), signal), /limit/);
});

test('取消中断在读流，断线只发一次，已取消不再开流', async t => {
  const x = setup(t), [path] = x.paths(), controller = new AbortController();
  const send = () => forward(path, 'forward-use', Buffer.of(1), controller.signal);
  let opens = 0, stopped = false;
  x.peer.openStream = () => { opens++; throw new Error('offline'); };
  await assert.rejects(send(), /offline/);
  assert.equal(opens, 1);
  const reading = Promise.withResolvers();
  x.peer.openStream = () => {
    opens++;
    return json(new ReadableStream({ pull() { reading.resolve(); }, cancel() { stopped = true; } }));
  };
  const pending = send();
  await reading.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(stopped, true);
  await assert.rejects(send(), { name: 'AbortError' });
  assert.equal(opens, 2);
});

test('缺冻结校验器或签答能力没有回退入口', async t => {
  const x = setup(t);
  await assert.rejects(createPackagedReceiver({ facts: x.facts })(x.stream, x.evidence), /unsupported/);
  assert.equal(x.calls.length, 0);
});

// 只控制协议校验的成败。事实折叠、选路、去重、开流和取消都经过 receive。
function receiver(t, { respond = () => json('{"result":{}}'), checkForward, checkReply } = {}) {
  const x = setup(t);
  const { c, d } = x.request;
  x.evidence.local.cert = { key: c, until: 60000 };
  x.peer.cert = { key: b, until: 60000 };
  x.peer.openStream = (...args) => {
    x.calls.push(args);
    return respond();
  };
  const decode = (_, bytes) => JSON.parse(bytes);
  const protocol = {
    decodeStream: decode, decode, canonical: JSON.stringify, checkCert() {}, checkSelected() {},
    checkForward: t.mock.fn(checkForward), checkReply: t.mock.fn(checkReply),
  };
  const signSelected = t.mock.fn(() => 'signed');
  const receive = createPackagedReceiver({ protocol, facts: x.facts, signSelected, now: () => 1000 });
  const upstream = new AbortController();
  function send(name, request, requestHash = randomUUID()) {
    const owner = { d, requestHash, exp: 2000 };
    return receive({
      ...x.stream, name, method: 'POST', suffix: '', search: '', signal: upstream.signal,
      headers: new Headers(headers), body: json(JSON.stringify({ owner, request })).body,
    }, x.evidence);
  }
  function addNewerPath(machine) {
    const peer = { ...x.peer, channel: 'node:z', endpoint: 'z', machine, cert: { key: machine, until: 60000 } };
    if (machine !== b) {
      peer.id = randomUUID();
      peer.record = { ...x.peer.record, machine, owner: peer.id, id: randomUUID() };
    }
    x.evidence.peers.push(peer);
    x.status.friends.push({ ...x.friend, node: peer.channel, peerNode: peer.endpoint, machine, updatedAt: 10 });
  }
  const route = { v: 1, profile, r, p, roundId, c, d, nonce: '1'.repeat(32) };
  const action = name => ({ ...x.request, command: { action: name }, sig: 'original' });
  return { ...x, protocol, signSelected, upstream, send, addNewerPath, route, action };
}

test('receive select 只签答，先选最新通道，成功转送后优先上次成功的 B', async t => {
  const x = receiver(t);
  x.addNewerPath(key('4'));
  const select = async route => (await x.send('select', route)).json();
  const first = await select(x.route);
  assert.equal(first.b, key('4'));
  assert.deepEqual(first, { ...x.signSelected.mock.calls[0].arguments[0], sig: 'signed' });
  assert.equal(x.calls.length, 0);

  await x.send('forward-discovery', x.action('locate'));
  const next = await select({ ...x.route, nonce: '2'.repeat(32) });
  assert.equal(next.b, b);
  assert.equal(x.signSelected.mock.callCount(), 2);
  assert.equal(x.calls.length, 1);
  assert.ok(x.calls[0][2].suffix.endsWith('/' + x.peer.record.id + '/streams/incoming-discovery'));
});

test('receive 按流只送内层请求，验回后原样返回，重放同一 Owner 不再开流', async t => {
  const x = receiver(t);
  for (const [scope, action] of [['discovery', 'discover'], ['use', 'send']]) {
    const request = x.action(action), hash = randomUUID();
    const send = () => x.send('forward-' + scope, request, hash);
    const response = await send();
    assert.equal(await response.text(), '{"result":{}}');
    assert.deepEqual(x.protocol.checkReply.mock.calls.at(-1).arguments[1], request);
    const [record, stream, options] = x.calls.at(-1);
    assert.deepEqual(record, { kind: 'coda/accord@1', id: 'local' });
    assert.equal(stream, 'friend');
    assert.equal(options.suffix, '/node%3Ay/coda-tailnet%2Fsite/friends%2Fpackaged-access%401/' + x.peer.record.id + '/streams/incoming-' + scope);
    assert.deepEqual(options.body, Buffer.from(JSON.stringify(request)));
    await assert.rejects(send(), { code: 'replay' });
  }
  assert.equal(x.calls.length, 2);
  assert.equal(x.signSelected.mock.callCount(), 0);
});

test('receive 验签失败或已关轮时零转送', async t => {
  const x = receiver(t, { checkForward() { throw new Error('signature'); } });
  await assert.rejects(x.send('forward-use', x.action('apply')), { code: 'invalid' });
  assert.equal(x.protocol.checkForward.mock.callCount(), 1);
  assert.equal(x.calls.length, 0);

  const y = receiver(t);
  y.close();
  await assert.rejects(y.send('forward-discovery', y.action('locate')), { code: 'forbidden' });
  assert.equal(y.calls.length, 0);
});

for (const [cause, controls] of [
  ['断流', { respond: () => json(new ReadableStream({ start(out) { out.error(new Error('offline')); } })) }],
  ['非 200', { respond: () => new Response(JSON.stringify({ v: 1, profile, error: 'conflict', effects: 'none' }), { status: 409, headers }) }],
  ['验回失败', { checkReply() { throw new Error('signature'); } }],
]) test('receive 写入后遇到' + cause + '，结果为 unknown，有其他通道也不重做', async t => {
  const x = receiver(t, controls);
  x.addNewerPath(b);
  await assert.rejects(x.send('forward-use', x.action('apply')), { code: 'unknown', effects: 'unknown' });
  assert.equal(x.calls.length, 1);
  assert.ok(x.calls[0][2].suffix.startsWith('/node%3Az/'));
});

for (const code of ['cancelled', 'timeout']) test('receive 等待读答复时 ' + code + ' 中止下游', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reading = Promise.withResolvers();
  const x = receiver(t, { respond: () => json(new ReadableStream({
    pull() { reading.resolve(); },
  }, { highWaterMark: 0 })) });
  const pending = x.send('forward-use', x.action('list'));
  await reading.promise;
  const { signal } = x.calls[0][2];
  t.mock.timers.tick(999);
  assert.equal(signal.aborted, false);
  if (code === 'cancelled') x.upstream.abort();
  else t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  await assert.rejects(pending, { code, effects: 'none' });
  assert.equal(x.calls.length, 1);
});
