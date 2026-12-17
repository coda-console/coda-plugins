// 仅在 packaged-cross-root.md 的临时副本运行。保留原 holder 的装配和校验，只暴露夹具局部变量。
import assert from 'node:assert/strict';
import { randomUUID, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import test from 'node:test';
import * as wire from '@coda-console/protocol/friend-packaged-access-v1';
import records from '@coda-console/protocol/schemas/friend-packaged-access/records-v1.json' with { type: 'json' };
import vectors from '@coda-console/protocol/vectors/friend-packaged-discovery-v1.json' with { type: 'json' };
import { activate, deactivate, graphSync, friendRounds } from '../../../plugins/friends/main.mjs';
import { stop } from '../../../plugins/friends/packaged.mjs';
import { foldFriendPair } from '../../../plugins/friends/lib/friend-graph.mjs';
import { host, pair, registerProvider } from './packaged-discovery.mjs';
import { collect } from '../../../backend/test/suite.mjs';
import { space as cluster } from '../../../backend/test/directory-space.mjs';
import { Protocols } from '../../../backend/src/components/protocols/protocols.mjs';
import { streamSubject } from '../../../backend/src/domain/friend-delegation.mjs';
import { crossingOf } from '../../../backend/src/crossing/index.mjs';

const fixture = new URL('../../../backend/test/packaged-ingress.test.mjs', import.meta.url);
collect(fixture.pathname); // 只收集归档用例，不在这里执行宿主套件。
const hooks = registerHooks({ load(url, context, next) {
  const module = next(url, context);
  if (url !== fixture.href) return module;
  return { ...module, source: module.source.toString()
    .replace('text: Buffer.concat(chunks).toString()', 'headers: res.headers, raw: Buffer.concat(chunks), text: Buffer.concat(chunks).toString()')
    .replace('return { ...w, make,', 'return { ...w, b, binding, caller, delegation, issued, make,') + '\nexport { holder };' };
} });
const { holder } = await import(fixture.href);
hooks.deregister();

const { profile } = vectors;
const { canonical, digest } = wire;
const bytes = value => Buffer.from(canonical(value));
const kind = records.gateway.name;

test('B 登记发现处理器单跳到 A 原生受理，撤回丢晚答，重开换代', async t => {
  const w = await holder(t, wire);
  const { clock, graph, service, remote, delegation, binding, issued, make, ledger, row } = w;
  t.mock.method(Date, 'now', () => clock.now());
  const { serviceID: id } = service, space = w.friends.friendScope();
  const p = w.owner.author, r = w.guest.author, a = w.friends.delegationKey(), b = w.b.delegationKey();
  const { receiver, provider } = graph, { roundId } = provider.body;
  const friend = w.b.boundFriend(w.caller, { runtime: true }), c = friend.machine;
  const channel = { ...friend, until: binding.cert.until, node: friend.channel, mode: 'node', peerNode: w.caller.node, bound: true, certified: true };
  const { cert, ...identity } = w.b.certInfo();
  const certificate = { ...identity, from: cert.from, until: cert.until };
  const accord = { spec: { author: p }, status: { blocked: [], friends: [channel], certificate } };
  // A 的图谱输入仍由夹具交接，独立折叠同一对原签名声明。
  w.rounds.set(r, { ...graph, get closed() { return foldFriendPair([receiver, provider], p, r).roundId !== roundId; } });

  function directory(backend) {
    const protocols = new Protocols({ db: backend.db, self: () => backend.name, clock, changed() {} });
    protocols.register({ kind, ...records.gateway });
    return protocols;
  }
  const directoryB = directory(w.cluster.backends.get(remote));
  const api = host(t, p, b, remote, directoryB);
  await activate(api);
  t.after(async () => { await stop(); deactivate(); });
  graphSync.onAccord({ entry: { ...accord, status: { ...accord.status, friends: [] } } });
  await api.ready;
  await pair(t, api, receiver, provider, c, null, accord);
  const { send } = await registerProvider(t, api, w.b.identity.privateKey);
  const serviceC = randomUUID(), directoryC = directory(cluster(t, [serviceC]).backends.get(serviceC));
  directoryC.put({ kind, id: randomUUID(), spec: {}, status: {} }, 'friends');
  function snapshot(protocols, kind, id, machine) {
    const record = protocols.get(kind, id);
    assert.equal(record.provider, kind === records.host.name ? 'coda' : 'friends');
    return { ...record, owner: protocols.self(), machine, profile, enabled: true,
      streams: Object.fromEntries(protocols.types.get(kind).streams) };
  }
  const local = { id: remote, key: b, root: p, space, cert,
    record: snapshot(directoryB, kind, api.record.id, b) };
  const peer = { ...friend, id: serviceC, root: r, localKey: b, localRoot: p, mutual: true, online: true,
    endpoint: w.caller.node, cert: binding.cert,
    record: snapshot(directoryC, kind, directoryC.list(kind)[0].id, c) };
  peer.recordId = peer.record.id;
  const aCert = w.friends.certInfo().cert;
  const member = { id, key: a, root: p, space, cert: aCert, profile, enabled: true,
    record: snapshot(service.protocols, records.host.name, id, a) };
  const lease = new AbortController();
  // A 主动发送和长租约监视尚无接线。签名、登记、水位与查找均走原路径。
  function hint(state, changes, signer = w.friends.identity) {
    const iat = clock.now();
    const value = { v: 1, profile, r, p, roundId, b, a, aCert, state, iat, exp: iat + 30000, ...changes };
    return { ...value, sig: sign(null, wire.signingBytes('Hint', value), signer.privateKey).toString('hex') };
  }
  async function publish(value) {
    const response = await send('hint', value, { local, members: [member], signal: delegation.signal,
      leaseSignal: lease.signal, source: { origin: 'holder-management', id, key: a, root: p, space } });
    assert.deepEqual(wire.decode('HintAck', await response.bytes()), { v: 1, profile, hintHash: digest(value) });
  }

  // 仅替代尚未交接的宿主互认消费与定向开流能力。委托覆盖实际出站参数，绝不调用 w.post 重建目标。
  const answers = [];
  const crossing = crossingOf({ async open({ owner }, path, input) {
    assert.equal(owner, id);
    if (w.cluster.down.has(owner)) throw new Error('offline');
    const answer = await w.ask(path, { as: 'node', proof: null, method: input.method, body: input.body,
      headers: { ...w.headers({ owner: remote, tags: ['tag:coda-home-backend'] }), ...input.headers } });
    answers.push(answer);
    return answer;
  } });
  let attempts = 0;
  function enter(value, intercept = response => response) {
    const raw = bytes(value);
    const openAccept = async (record, name, options) => {
      attempts++;
      const { delegateFriend, signal, method, suffix, search, ...rest } = options;
      assert.deepEqual({ record, name, method, suffix, search, delegateFriend, ...rest }, {
        record: { kind: records.host.name, id }, name: 'accept-discovery', method: 'POST', suffix: '',
        search: '?requestHash=' + digest(value), delegateFriend: id, headers: { 'content-type': 'application/json' }, body: raw,
      });
      signal.throwIfAborted();
      const claim = delegation.issue(delegateFriend, streamSubject(record, name, method, suffix, search, 'friends'));
      issued.add(claim.signature);
      const answer = await crossing.openStream({ owner: delegateFriend }, record, name,
        { ...options, origin: { plugin: 'friends' }, delegation: claim });
      if (answer.status !== 200) throw Object.assign(new Error(), JSON.parse(answer.text).error);
      return intercept(new Response(answer.raw, { headers: answer.headers }), signal);
    };
    return send('incoming-discovery', value, { local, peer, roundId, endpoint: 'provider', signal: delegation.signal, openAccept, deadline: value.exp,
      source: { origin: 'friend', friend: w.b.boundFriend(w.caller, { runtime: true }), consumedRequestHash: digest(value) } }, {}, raw);
  }
  async function locate() {
    const value = make({ audience: b, command: vectors.locate.command });
    const reply = wire.decode('Reply', await (await enter(value)).bytes());
    wire.checkReply(reply, value, clock.now());
    return reply.result.data.hints;
  }
  async function discover(generation, value = make()) {
    const before = answers.length, sent = attempts;
    const body = Buffer.from(await (await enter(value)).bytes());
    assert.equal(attempts, sent + 1);
    assert.equal(answers.length, before + 1);
    const answer = answers.at(-1);
    assert.equal(answer.answered, 'answered');
    assert.deepEqual(body, answer.raw);
    const reply = wire.decode('Reply', body);
    wire.checkReply(reply, value, clock.now());
    assert.deepEqual(reply.result.data, { cursor: null, items: generation
      ? [{ grantId: row.id, generation, name: '阅读助手', supported: false }] : [] });
  }

  assert.deepEqual(await locate(), []);
  await assert.rejects(enter(make()), /unconfirmed/);
  const adjacent = ledger.claim(r, ledger.invite({ ...row, projectId: randomUUID(), name: '相邻目录' }).token).grant;
  const first = await w.change(true);
  const { grants } = await w.read();
  assert.deepEqual(grants.filter(g => g.friendAccess).map(g => [g.id, g.friendAccess]),
    [[row.id, { p, a, roundId, generation: first.generation }]]);
  assert.deepEqual(grants.map(g => g.id), [row.id, w.other.id, w.ordinary.id, adjacent.id]);
  const before = await readFile(w.file);
  const offer = hint('offer');
  await assert.rejects(publish(hint('offer', { roundId: '0'.repeat(32) })));
  const other = hint('offer', { a: b, aCert: local.cert }, w.b.identity);
  wire.checkHint(other, { profile, r, p, roundId, b }, clock.now());
  await assert.rejects(publish(other));
  await assert.rejects(publish({ ...offer, sig: provider.sig }));
  assert.deepEqual(await locate(), []);
  await publish(offer);
  assert.deepEqual(await locate(), [offer]);
  await assert.rejects(enter(make({}, w.owner)));
  await assert.rejects(enter(make({ audience: w.other.subject })), /unconfirmed/);
  assert.equal(attempts, 0);
  const original = make();
  await discover(first.generation, original);
  await assert.rejects(enter(original), /replay/);
  assert.equal(JSON.parse(answers.at(-1).text).error.code, 'replay');
  // 委托签完后替换为另一份有效本人请求，目标中的原摘要不再匹配。
  const ask = w.ask;
  t.mock.method(w, 'ask').mock.mockImplementationOnce((path, input) => ask(path, { ...input, body: bytes(make()) }));
  await assert.rejects(enter(make()));
  assert.equal(answers.at(-1).status, 404);
  const valid = make();
  await assert.rejects(enter(valid, async response => {
    const reply = await response.json();
    return new Response(canonical({ ...reply, sig: provider.sig }), { headers: response.headers });
  }));
  wire.checkReply(wire.decode('Reply', answers.at(-1).raw), valid, clock.now());
  w.cluster.down.add(id);
  const sent = attempts;
  await assert.rejects(enter(make()), /holder_offline/);
  assert.equal(attempts, sent + 1);
  w.cluster.down.delete(id);
  w.instance.offline = true;
  await discover(null);
  w.instance.offline = false;
  assert.deepEqual(await readFile(w.file), before);

  assert.equal((await w.change(false)).generation, null);
  assert.deepEqual(await locate(), [offer]);
  await discover(null);
  clock.pass(1);
  await publish(hint('withdraw'));
  const count = attempts;
  assert.deepEqual(await locate(), []);
  await assert.rejects(enter(make()), /unconfirmed/);
  assert.equal(attempts, count);
  const next = await w.change(true);
  assert.notEqual(next.generation, first.generation);
  clock.pass(1);
  await publish(hint('offer'));
  await discover(next.generation);

  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  const pending = make();
  const late = enter(pending, async (response, signal) => {
    arrived.resolve(signal);
    await release.promise;
    return response;
  });
  const signal = await Promise.race([arrived.promise, late]);
  const signed = wire.decode('Reply', answers.at(-1).raw);
  wire.checkReply(signed, pending, clock.now());
  assert.equal(signed.result.data.items[0].generation, next.generation);
  const refused = assert.rejects(late, /cancelled/);
  await w.change(false);
  clock.pass(1);
  await publish(hint('withdraw'));
  assert.ok(signal.aborted);
  release.resolve();
  await refused;
  assert.deepEqual(await locate(), []);
  // 首查、重放、换正文、换签答、断路、实例离线、已关、重开、晚答。只有断路没有到 A。
  assert.deepEqual([attempts, answers.length], [9, 8]);
  assert.equal(ledger.claim(r, w.invite.token).grant.id, row.id);
  assert.deepEqual(w.generic, []);
  assert.equal(friendRounds().current(p, r, c).roundId, roundId);
});
