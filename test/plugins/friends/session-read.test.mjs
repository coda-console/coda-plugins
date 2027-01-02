// 好友读会话的授权（lib/session-read.mjs）：签发、撤销、列表与查找，经网关的专用入口签名。本机 Accord 与本机会话记录是替身：
// 记下每次发布（须是机器钥匙直签、expectAuthor 锁它），好友表里有已互认、待互认、冲突的通道与一位陌生人。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGateway } from '../../../plugins/friends/lib/gateway.mjs';
import { KIND_SESSION_READ, KIND_SESSION_READ_NOTICE, createSessionRead } from '../../../plugins/friends/lib/session-read.mjs';
import { checkKind } from '../../../plugins/friends/lib/outbox.mjs';
import { createHolder } from '../../../plugins/friends/lib/rpc-holder.mjs';
import { createRpcStore } from '../../../plugins/friends/lib/rpc-store.mjs';
import { retract } from '../../../plugins/friends/view/session-adapter.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/friends/package.json', import.meta.url), 'utf8'));
const ACCORD = 'coda/accord@1';
const key = c => `ed25519:${c.repeat(64)}`;
// MK 是本机的机器钥匙（没绑个人身份，作者即机器钥匙）；F1、F2 是已互认的好友作者，F1M、F2M 是它们的机器钥匙；F3 待互认，F4 冲突，STRANGER 不在好友表里。
const MK = key('c'), F1 = key('1'), F2 = key('2'), F3 = key('3'), F4 = key('4'), F1M = key('a'), F2M = key('b'), F3M = key('d'), F4M = key('e'), STRANGER = key('9');
const FRIENDS = [
  { node: 'n1', author: F1, bound: true, machine: F1M, certified: true, updatedAt: 1, peerNode: 'p1' },
  { node: 'n2', author: F2, bound: true, machine: F2M, certified: false, updatedAt: 1 },
  { node: 'n3', author: F3, bound: false, machine: F3M, certified: null, updatedAt: 1 },
  { node: 'n4', author: F4, bound: true, machine: F4M, certified: true, conflict: { reason: 'x' }, updatedAt: 1 },
];
const THREAD = { kind: 'coda/thread@1', id: 'thread-1' }, SESSION = { kind: 'coda/session@1', id: 'session-1' };
const ID = '11111111-1111-4111-8111-111111111111';
// 通用网关的协议处理函数经 coda.handle 登记；测试里按名字调，同步抛出也当拒绝。
const viaGateway = (coda, name, input) => Promise.resolve().then(() => coda.handlers[name](input));
const fail = (code, message, effects = 'none') => Object.assign(new Error(message), { code, effects });

// 替身 Accord：`records` 按 kind/author/id 过滤，受众只在 includeAudience 时给；`publish` 只许机器钥匙直签（signer "machine"、expectAuthor 是此刻的机器钥匙），
// 受众为空是撤回，记录保留一条空受众的墓碑（查找要看得见）。`local` 记录只替身本机会话，`plain` 是别人的会话。
// 换机器钥匙：`certificate` 给成对象、`machine` 给新钥匙（绑了个人身份时机器钥匙在 certificate.key），之后以新钥匙署名。
function fakeCoda({ friends = FRIENDS, certificate = null, machine = MK } = {}) {
  const fake = { friends, certificate, machine, records: [], calls: [], locals: new Map(), handlers: {} };
  const accord = () => ({ kind: ACCORD, id: 'local', local: true, spec: { author: MK }, status: { friends: structuredClone(fake.friends), certificate: fake.certificate === null ? null : { ...fake.certificate, key: fake.machine } } });
  Object.assign(fake, {
    get: async ref => {
      if (ref.kind === ACCORD) return accord();
      const hit = fake.locals.get(`${ref.kind}\0${ref.id}`);
      if (!hit) throw fail('not_found', '没有这条记录');
      return structuredClone(hit);
    },
    query: async (ref, operation, input) => {
      assert.deepEqual([ref.kind, operation], [ACCORD, 'records']);
      const rows = fake.records.filter(r => r.kind === input.kind && (input.author === undefined || r.author === input.author) && (input.id === undefined || r.id === input.id));
      return { records: structuredClone(rows.map(({ audience, ...rest }) => input.includeAudience ? { ...rest, audience } : rest)), truncated: false };
    },
    call: async (ref, operation, input) => {
      assert.deepEqual([ref.kind, operation], [ACCORD, 'publish']);
      assert.ok([KIND_SESSION_READ, KIND_SESSION_READ_NOTICE].includes(input.kind), '只许发 friends/session-read 与 friends/session-read-notice');
      assert.equal(input.signer, 'machine');
      assert.equal(input.expectAuthor, fake.machine);
      fake.calls.push(structuredClone(input));
      const at = fake.records.findIndex(r => r.author === fake.machine && r.kind === input.kind && r.id === input.id);
      const version = at < 0 ? 1 : fake.records[at].version + 1;
      if (at >= 0) fake.records.splice(at, 1);
      fake.records.push({ author: fake.machine, kind: input.kind, id: input.id, version, body: structuredClone(input.body), audience: [...input.audience], local: true });
      return { author: fake.machine, kind: input.kind, id: input.id, version };
    },
    put: async () => ({}),
    watch: async () => ({ dispose() {} }),
    handle: (service, name, fn) => { fake.handlers[name] = fn; return { dispose() {} }; },
    error: (code, message, options = {}) => fail(code, message, options.effects ?? 'none'),
  });
  return fake;
}

async function setup(options) {
  const dir = await mkdtemp(join(tmpdir(), 'session-read-'));
  const coda = fakeCoda(options);
  const gateway = createGateway(coda, dir);
  const sessions = createSessionRead(coda, { signSessionRead: gateway.signSessionRead, retractSessionRead: gateway.retractSessionRead, pages: gateway.pages });
  return { coda, gateway, sessions, dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
const seedLocal = (coda, ref, extra = {}) => coda.locals.set(`${ref.kind}\0${ref.id}`, { kind: ref.kind, id: ref.id, local: true, spec: { title: `标题 ${ref.id}` }, ...extra });
const rejects = (promise, code) => assert.rejects(promise, error => error.code === code);

test('清单把 friends/session-read 与发现通知的 friends/session-read-notice 都声明为保留种类', () => {
  assert.equal(KIND_SESSION_READ_NOTICE, 'friends/session-read-notice');
  for (const kind of [KIND_SESSION_READ, KIND_SESSION_READ_NOTICE]) assert.ok(manifest.contributes.reservedAccordKinds.includes(kind), kind);
});

test('签发：已互认好友 + 本机会话，机器钥匙直签随机 UUID，受众恰是好友作者，body 只有 target', async () => {
  const t = await setup();
  try {
    seedLocal(t.coda, THREAD);
    const granted = await t.sessions.grant({ friend: F1, target: THREAD });
    assert.match(granted.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.deepEqual(granted, { id: granted.id, state: 'active', to: F1, target: { kind: THREAD.kind, id: THREAD.id, operation: 'read', title: `标题 ${THREAD.id}` } });
    assert.equal(t.coda.calls.length, 1);
    assert.deepEqual(t.coda.calls[0], { kind: KIND_SESSION_READ, id: granted.id, body: { target: granted.target }, audience: [F1], signer: 'machine', expectAuthor: MK });
    assert.deepEqual(await t.sessions.find(granted.id), { id: granted.id, state: 'active', to: F1, target: granted.target });
  } finally { await t.cleanup(); }
});

test('列表：授出是本机署的，收到是别人署的，来源通道取好友表里那台机器的已互认通道', async () => {
  const t = await setup();
  try {
    seedLocal(t.coda, SESSION);
    const granted = await t.sessions.grant({ friend: F2, target: SESSION });
    t.coda.records.push({ author: F1M, kind: KIND_SESSION_READ, id: ID, version: 1, body: { target: { kind: THREAD.kind, id: 'their-thread', operation: 'read', title: '对方' } }, audience: [MK], local: false });
    t.coda.records.push({ author: F3M, kind: KIND_SESSION_READ, id: '22222222-2222-4222-8222-222222222222', version: 1, body: { target: THREAD }, audience: [MK], local: false });
    const { granted: out, received, truncated } = await t.sessions.list();
    assert.equal(truncated, false);
    assert.deepEqual(out, [{ id: granted.id, to: F2, target: granted.target, state: 'active' }]);
    assert.deepEqual(received, [{ id: ID, from: F1M, target: { kind: THREAD.kind, id: 'their-thread', operation: 'read', title: '对方' }, channel: { node: 'n1', peerNode: 'p1' } }]);
  } finally { await t.cleanup(); }
});

test('撤销：同一 ID、保留原 target、受众为空的机器钥匙发布；之后查找与列表都是已撤', async () => {
  const t = await setup();
  try {
    seedLocal(t.coda, THREAD);
    const granted = await t.sessions.grant({ friend: F1, target: THREAD });
    const revoked = await t.sessions.revoke({ id: granted.id });
    assert.deepEqual(revoked, { id: granted.id, state: 'revoked', target: granted.target });
    assert.equal(t.coda.calls.length, 2);
    assert.deepEqual(t.coda.calls[1], { kind: KIND_SESSION_READ, id: granted.id, body: { target: granted.target }, audience: [], signer: 'machine', expectAuthor: MK });
    assert.equal((await t.sessions.find(granted.id)).state, 'revoked');
    assert.deepEqual((await t.sessions.list()).granted, []);
    // 已撤的再撤不再发布，未知的 ID 也是 absent。
    assert.equal((await t.sessions.revoke({ id: granted.id })).state, 'revoked');
    assert.equal((await t.sessions.revoke({ id: '33333333-3333-4333-8333-333333333333' })).state, 'absent');
    assert.equal(t.coda.calls.length, 2);
  } finally { await t.cleanup(); }
});

test('错友：待互认、冲突、陌生人与非好友都拒绝，什么也不发', async () => {
  const t = await setup();
  try {
    seedLocal(t.coda, THREAD);
    for (const friend of [F3, F4, STRANGER, F3M, 'not-a-key']) await rejects(t.sessions.grant({ friend, target: THREAD }), 'invalid_input');
    assert.equal(t.coda.calls.length, 0);
  } finally { await t.cleanup(); }
});

test('错目标：kind 不许、非本机持有、不存在都拒绝，什么也不发', async () => {
  const t = await setup();
  try {
    seedLocal(t.coda, THREAD);
    seedLocal(t.coda, { kind: 'coda/agent@1', id: 'agent-1' });
    t.coda.locals.set('coda/thread@1\0remote', { kind: 'coda/thread@1', id: 'remote', local: false, spec: {} });
    await rejects(t.sessions.grant({ friend: F1, target: { kind: 'coda/agent@1', id: 'agent-1' } }), 'invalid_input');
    await rejects(t.sessions.grant({ friend: F1, target: { kind: 'coda/thread@1', id: 'remote' } }), 'invalid_input');
    await rejects(t.sessions.grant({ friend: F1, target: { kind: 'coda/thread@1', id: 'missing' } }), 'invalid_input');
    await rejects(t.sessions.grant({ friend: F1, target: { kind: 'coda/thread@1' } }), 'invalid_input');
    await rejects(t.sessions.revoke({ id: 'not-a-uuid' }), 'invalid_input');
    assert.equal(t.coda.calls.length, 0);
  } finally { await t.cleanup(); }
});

test('通用网关绕行：发布、撤回、读取保留种类都拒绝；通用入口也不能代写它', async () => {
  const t = await setup();
  try {
    const body = { target: THREAD };
    for (const kind of [KIND_SESSION_READ, KIND_SESSION_READ_NOTICE]) {
      await rejects(viaGateway(t.coda, 'publish', { kind, id: ID, body, audience: [F1] }), 'invalid_input');
      await rejects(viaGateway(t.coda, 'retract', { kind, id: ID }), 'invalid_input');
      await rejects(viaGateway(t.coda, 'records', { kind }), 'invalid_input');
      assert.throws(() => checkKind(kind), error => error.code === 'invalid_input');
    }
    // 专用入口只签这两种。
    await rejects(t.gateway.signSessionRead({ kind: 'friends/rpc-grant', id: ID, body, audience: [F1], expectAuthor: MK }), 'invalid_input');
    // 专用入口也守住：受众须恰是一位好友，撤回不接受别的受众。
    await rejects(t.gateway.signSessionRead({ id: ID, body, audience: [F1, F2] }), 'invalid_input');
    await rejects(t.gateway.signSessionRead({ id: ID, body, audience: ['public'] }), 'invalid_input');
    await rejects(t.gateway.signSessionRead({ id: 'x'.repeat(300), body, audience: [F1] }), 'invalid_input');
    await rejects(t.gateway.signSessionRead({ id: ID, body: [], audience: [F1] }), 'invalid_input');
    assert.equal(t.coda.calls.length, 0);
  } finally { await t.cleanup(); }
});

test('没有机器钥匙：签发与撤销都以 invalid_state 失败，什么也不发', async () => {
  const t = await setup({ certificate: {}, machine: null });
  try {
    seedLocal(t.coda, THREAD);
    await rejects(t.sessions.grant({ friend: F1, target: THREAD }), 'invalid_state');
    assert.equal(t.coda.calls.length, 0);
  } finally { await t.cleanup(); }
});

// ---- 请求号（requestId）与只读查回 ----

async function withRequests(clock = { now: 1_000 }) {
  const t = await setup();
  const again = () => createSessionRead(t.coda, { signSessionRead: t.gateway.signSessionRead, retractSessionRead: t.gateway.retractSessionRead, pages: t.gateway.pages },
    { dir: t.dir, now: () => clock.now });
  return { ...t, sessions: again(), again, clock };
}

test('请求号：同号重试给回原授权、不再签；同号不同参数报 conflict；重启后照样给回，lookup 查得到，没记过的 not-found', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    seedLocal(t.coda, SESSION);
    const granted = await t.sessions.grant({ friend: F1, target: THREAD, requestId: 'req-1' });
    // 撤掉之后同号重试：给回原结果，不会再签一份。
    await t.sessions.revoke({ id: granted.id });
    const calls = t.coda.calls.length;
    assert.deepEqual(await t.sessions.grant({ friend: F1, target: THREAD, requestId: 'req-1' }), granted);
    assert.equal(t.coda.calls.length, calls);
    await rejects(t.sessions.grant({ friend: F1, target: SESSION, requestId: 'req-1' }), 'conflict');
    await rejects(t.sessions.revoke({ id: granted.id, requestId: 'req-1' }), 'conflict');
    assert.equal(t.coda.calls.length, calls);
    const restarted = t.again();
    assert.deepEqual(await restarted.grant({ friend: F1, target: THREAD, requestId: 'req-1' }), granted);
    assert.deepEqual(await restarted.lookup({ requestId: 'req-1' }), { status: 'found', operation: 'sessions.grant', outcome: granted });
    assert.deepEqual(await restarted.lookup({ requestId: 'req-2' }), { status: 'not-found' });
    await rejects(restarted.lookup({}), 'invalid_input');
  } finally { await t.cleanup(); }
});

test('请求号：撤销同号重试只撤一次；超出重试窗口同号写报 request_expired，lookup 不看窗口；没有状态目录时带号的写拒收、什么也不签', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    const granted = await t.sessions.grant({ friend: F1, target: THREAD });
    const revoked = await t.sessions.revoke({ id: granted.id, requestId: 'rev-1' });
    const calls = t.coda.calls.length;
    assert.deepEqual(await t.sessions.revoke({ id: granted.id, requestId: 'rev-1' }), revoked);
    assert.equal(t.coda.calls.length, calls);
    t.clock.now += 24 * 60 * 60 * 1000;
    await rejects(t.sessions.revoke({ id: granted.id, requestId: 'rev-1' }), 'request_expired');
    assert.equal((await t.sessions.lookup({ requestId: 'rev-1' })).status, 'found');
    const bare = createSessionRead(t.coda, { signSessionRead: t.gateway.signSessionRead, retractSessionRead: t.gateway.retractSessionRead, pages: t.gateway.pages });
    await rejects(bare.grant({ friend: F2, target: THREAD, requestId: 'x' }), 'invalid_input');
    assert.equal(t.coda.calls.length, calls);
    assert.deepEqual(await bare.lookup({ requestId: 'x' }), { status: 'not-found' });
  } finally { await t.cleanup(); }
});

// 签发（撤回）可换：`before` 在调用网关之前跑（抛错就当签发失败），`after` 在签发成功之后跑。
function hooked(t, { before = async () => {}, after = async () => {} } = {}) {
  return createSessionRead(t.coda, {
    signSessionRead: async record => { await before(record); await t.gateway.signSessionRead(record); await after(record); },
    retractSessionRead: async record => { await before(record); await t.gateway.retractSessionRead(record); await after(record); },
    pages: t.gateway.pages }, { dir: t.dir, now: () => t.clock.now });
}
// 签发成功、记完成之前中断（受控地抛错，不靠改目录权限）：意图留在 pending。
const crash = () => { throw Object.assign(new Error('记完成前中断'), { code: 'crashed' }); };
const intentOf = async (dir, requestId) => JSON.parse(await readFile(join(dir, 'session-requests.json'), 'utf8')).requests[requestId];

test('请求号：签发前先记意图（带签发机器钥匙）；发出去了、记完成时中断的，lookup 纯只读地按正本给 found（不改请求文件），同号重试补记完成、不再签', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    const crashing = hooked(t, { after: crash });
    await assert.rejects(crashing.grant({ friend: F1, target: THREAD, requestId: 'req-1' }));
    const intent = await intentOf(t.dir, 'req-1');
    assert.deepEqual([intent.status, intent.intent.issuer], ['pending', MK], 'the intent, with its issuer, was written before the signature');
    assert.equal(t.coda.calls.length, 1, 'it was published');
    const before = await readFile(join(t.dir, 'session-requests.json'), 'utf8');
    const restarted = t.again();
    const found = await restarted.lookup({ requestId: 'req-1' });
    assert.deepEqual([found.status, found.outcome.id, found.outcome.state], ['found', intent.intent.id, 'active']);
    assert.equal(await readFile(join(t.dir, 'session-requests.json'), 'utf8'), before, 'lookup writes nothing');
    assert.deepEqual(await restarted.grant({ friend: F1, target: THREAD, requestId: 'req-1' }), found.outcome);
    assert.equal(t.coda.calls.length, 1, 'no second grant');
    assert.equal((await intentOf(t.dir, 'req-1')).status, undefined, 'the write path completed it');
  } finally { await t.cleanup(); }
});

test('请求号：签发前中断的，同号重试用意图里同一个 ID 再发；lookup 遇到正本明确没有的给 not-found 但不清意图，之后同号异参仍报 conflict；这次写还在进行时给 pending', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    seedLocal(t.coda, SESSION);
    const failing = hooked(t, { before: () => { throw Object.assign(new Error('断了'), { code: 'peer_offline' }); } });
    await assert.rejects(failing.grant({ friend: F1, target: THREAD, requestId: 'req-1' }), { code: 'peer_offline' });
    const intent = await intentOf(t.dir, 'req-1');
    const retried = await t.again().grant({ friend: F1, target: THREAD, requestId: 'req-1' });
    assert.equal(retried.id, intent.intent.id, 'the same id, not a second grant');
    assert.equal(t.coda.calls.length, 1);
    await assert.rejects(failing.grant({ friend: F1, target: SESSION, requestId: 'req-2' }));
    assert.deepEqual(await t.again().lookup({ requestId: 'req-2' }), { status: 'not-found' });
    assert.equal((await intentOf(t.dir, 'req-2')).status, 'pending', 'lookup leaves the intent alone');
    await rejects(t.again().grant({ friend: F2, target: SESSION, requestId: 'req-2' }), 'conflict');
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const slow = hooked(t, { before: () => gate });
    const running = slow.grant({ friend: F2, target: SESSION, requestId: 'req-3' });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(await slow.lookup({ requestId: 'req-3' }), { status: 'pending' });
    release();
    assert.equal((await running).state, 'active');
    assert.equal((await slow.lookup({ requestId: 'req-3' })).status, 'found');
  } finally { await t.cleanup(); }
});

test('请求号：补发没发出去的授予意图前按此刻重新校验：好友解绑了、目标不再归本机了都拒绝，什么也不签；校验过了沿用意图里的 ID', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    seedLocal(t.coda, SESSION);
    const failing = hooked(t, { before: () => { throw Object.assign(new Error('断了'), { code: 'peer_offline' }); } });
    await assert.rejects(failing.grant({ friend: F1, target: THREAD, requestId: 'req-u' }));
    await assert.rejects(failing.grant({ friend: F2, target: SESSION, requestId: 'req-t' }));
    t.coda.friends = FRIENDS.map(one => (one.author === F1 ? { ...one, bound: false } : one));
    await rejects(t.again().grant({ friend: F1, target: THREAD, requestId: 'req-u' }), 'invalid_input');
    t.coda.locals.delete(`${SESSION.kind}\0${SESSION.id}`);
    await rejects(t.again().grant({ friend: F2, target: SESSION, requestId: 'req-t' }), 'invalid_input');
    assert.equal(t.coda.calls.length, 0, 'nothing signed');
    t.coda.friends = FRIENDS;
    const intent = await intentOf(t.dir, 'req-u');
    assert.equal((await t.again().grant({ friend: F1, target: THREAD, requestId: 'req-u' })).id, intent.intent.id);
  } finally { await t.cleanup(); }
});

test('请求号：意图没记下签发机器钥匙（当时读不出）的，lookup 报确认不了，不当成查无', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    const failing = hooked(t, { before: () => { throw Object.assign(new Error('断了'), { code: 'peer_offline' }); } });
    await assert.rejects(failing.grant({ friend: F1, target: THREAD, requestId: 'req-n' }));
    const saved = JSON.parse(await readFile(join(t.dir, 'session-requests.json'), 'utf8'));
    saved.requests['req-n'].intent.issuer = null;
    await writeFile(join(t.dir, 'session-requests.json'), JSON.stringify(saved));
    await rejects(t.again().lookup({ requestId: 'req-n' }), 'invalid_state');
  } finally { await t.cleanup(); }
});

test('请求号：授予时 Accord 暂时读不出本机机器钥匙：记意图之前就报 invalid_state，不落 issuer 为空的意图、什么也不签；钥匙恢复后同号重试照常授出', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    Object.assign(t.coda, { certificate: {}, machine: null });
    await rejects(t.sessions.grant({ friend: F1, target: THREAD, requestId: 'req-nokey' }), 'invalid_state');
    assert.equal(t.coda.calls.length, 0, 'nothing signed');
    await assert.rejects(readFile(join(t.dir, 'session-requests.json')), { code: 'ENOENT' }, 'no intent recorded');
    Object.assign(t.coda, { certificate: null, machine: MK });
    const granted = await t.sessions.grant({ friend: F1, target: THREAD, requestId: 'req-nokey' });
    assert.deepEqual([granted.state, granted.to, t.coda.calls.length], ['active', F1, 1]);
    assert.deepEqual(await t.sessions.lookup({ requestId: 'req-nokey' }), { status: 'found', operation: 'sessions.grant', outcome: granted });
  } finally { await t.cleanup(); }
});

test('请求号：同号同时到达的只签一次、给同一份回答，异参同时到达报 conflict；撤销中断后 lookup 按正本给 found，同号重试给回同一份', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    seedLocal(t.coda, SESSION);
    const [one, two] = await Promise.all([0, 1].map(() => t.sessions.grant({ friend: F1, target: THREAD, requestId: 'req-c' })));
    assert.deepEqual(two, one);
    assert.equal(t.coda.calls.length, 1);
    const both = await Promise.allSettled([t.sessions.grant({ friend: F2, target: SESSION, requestId: 'req-d' }), t.sessions.grant({ friend: F1, target: SESSION, requestId: 'req-d' })]);
    assert.deepEqual(both.map(r => r.status), ['fulfilled', 'rejected']);
    assert.equal(both[1].reason.code, 'conflict');
    const crashing = hooked(t, { after: crash });
    await assert.rejects(crashing.revoke({ id: one.id, requestId: 'rev-1' }));
    const found = await t.again().lookup({ requestId: 'rev-1' });
    assert.deepEqual([found.status, found.outcome.state], ['found', 'revoked']);
    assert.deepEqual(await t.again().revoke({ id: one.id, requestId: 'rev-1' }), found.outcome);
  } finally { await t.cleanup(); }
});

test('请求号：constructor、toString、__proto__ 与别的请求号一样：空表查无，首次写不报冲突，写下的查得回', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    const names = ['constructor', 'toString', '__proto__'];
    for (const name of names) assert.deepEqual(await t.sessions.lookup({ requestId: name }), { status: 'not-found' }, name);
    const granted = await t.sessions.grant({ friend: F1, target: THREAD, requestId: '__proto__' });
    await t.sessions.revoke({ id: granted.id, requestId: 'constructor' });
    await t.sessions.grant({ friend: F1, target: THREAD, requestId: 'toString' });
    const restarted = t.again();
    assert.deepEqual(await Promise.all(names.map(async name => (await restarted.lookup({ requestId: name })).operation)), ['sessions.revoke', 'sessions.grant', 'sessions.grant']);
    assert.deepEqual((await restarted.lookup({ requestId: '__proto__' })).outcome, granted);
  } finally { await t.cleanup(); }
});

test('请求号：补发时目标已改名、发出去后记完成前中断的，lookup 给正本里实际发布的新标题，不是意图里的旧标题', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    const failing = hooked(t, { before: () => { throw Object.assign(new Error('断了'), { code: 'peer_offline' }); } });
    await assert.rejects(failing.grant({ friend: F1, target: THREAD, requestId: 'req-n' }));
    seedLocal(t.coda, THREAD, { spec: { title: '改过的名字' } });
    const crashing = hooked(t, { after: crash });
    await assert.rejects(crashing.grant({ friend: F1, target: THREAD, requestId: 'req-n' }));
    assert.equal((await intentOf(t.dir, 'req-n')).intent.body.target.title, `标题 ${THREAD.id}`, 'the intent keeps the old title');
    const found = await t.again().lookup({ requestId: 'req-n' });
    assert.deepEqual([found.status, found.outcome.target.title], ['found', '改过的名字']);
  } finally { await t.cleanup(); }
});

test('请求号：受理后挂在首次落盘前的第一步（读本机身份）时，同号 lookup 给 pending，别的入口（grants.lookup）查无，同号异操作仍报 conflict；放开后授出，lookup 给 found', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    let release, held = false;
    const gate = new Promise(resolve => { release = resolve; }), get = t.coda.get;
    t.coda.get = async ref => { if (ref.kind === ACCORD) { held = true; await gate; } return get(ref); };
    const granting = t.sessions.grant({ friend: F1, target: THREAD, requestId: 'req-early' });
    for (let i = 0; !held && i < 400; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(held, 'the grant is held reading this machine\'s identity');
    await assert.rejects(readFile(join(t.dir, 'session-requests.json')), { code: 'ENOENT' }, 'nothing is on disk yet');
    assert.deepEqual(await t.sessions.lookup({ requestId: 'req-early' }), { status: 'pending' });
    const holder = createHolder(t.coda, { store: createRpcStore(t.dir) });
    assert.deepEqual(await holder.self['grants.lookup']({ requestId: 'req-early' }), { status: 'not-found' }, 'another entry does not claim it');
    await rejects(t.sessions.revoke({ id: ID, requestId: 'req-early' }), 'conflict');
    release();
    const granted = await granting;
    assert.deepEqual(await t.sessions.lookup({ requestId: 'req-early' }), { status: 'found', operation: 'sessions.grant', outcome: granted });
    assert.equal(t.coda.calls.length, 1);
  } finally { await t.cleanup(); }
});

test('请求号：撤销时 Accord 暂时读不出本机机器钥匙：报 invalid_state，不撤、不记账（不落 absent）；钥匙恢复后同号重试照常撤掉，lookup 给 revoked', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    const granted = await t.sessions.grant({ friend: F1, target: THREAD });
    const calls = t.coda.calls.length;
    Object.assign(t.coda, { certificate: {}, machine: null });
    await rejects(t.sessions.revoke({ id: granted.id, requestId: 'rev-nokey' }), 'invalid_state');
    await rejects(t.sessions.revoke({ id: granted.id }), 'invalid_state');
    assert.equal(t.coda.calls.length, calls, 'nothing retracted');
    await assert.rejects(readFile(join(t.dir, 'session-requests.json')), { code: 'ENOENT' }, 'no request recorded, absent least of all');
    assert.deepEqual(await t.sessions.lookup({ requestId: 'rev-nokey' }), { status: 'not-found' });
    assert.equal((await t.again().find(granted.id, MK)).state, 'active', 'the grant still stands');
    Object.assign(t.coda, { certificate: null, machine: MK });
    assert.deepEqual(await t.sessions.revoke({ id: granted.id, requestId: 'rev-nokey' }), { id: granted.id, state: 'revoked', target: granted.target });
    assert.equal(t.coda.calls.length, calls + 1);
    assert.equal((await t.again().lookup({ requestId: 'rev-nokey' })).outcome.state, 'revoked');
  } finally { await t.cleanup(); }
});

const NEW_MK = key('f');
const rotate = coda => Object.assign(coda, { certificate: {}, machine: NEW_MK });

test('请求号：撤销意图落盘后机器钥匙换了，发布窗口里与同号重试时网关都按意图里的签发者拒发（invalid_state），不拿新钥匙发撤回，账仍是意图、不记成已撤', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    const granted = await t.sessions.grant({ friend: F1, target: THREAD });
    const calls = t.coda.calls.length;
    await rejects(hooked(t, { before: async () => { rotate(t.coda); } }).revoke({ id: granted.id, requestId: 'rev-k' }), 'invalid_state');
    const intent = await intentOf(t.dir, 'rev-k');
    assert.deepEqual([intent.status, intent.intent.issuer], ['pending', MK]);
    await rejects(t.again().revoke({ id: granted.id, requestId: 'rev-k' }), 'invalid_state');
    assert.equal(t.coda.calls.length, calls, 'nothing published');
    assert.equal(t.coda.records.some(record => record.author === NEW_MK), false, 'no record under the new key');
    assert.equal((await intentOf(t.dir, 'rev-k')).status, 'pending', 'not recorded as revoked');
    assert.notEqual((await t.again().lookup({ requestId: 'rev-k' })).status, 'found');
    assert.equal((await t.again().find(granted.id, MK)).state, 'active', 'the grant under the old key still stands');
  } finally { await t.cleanup(); }
});

test('请求号：授予意图记下后机器钥匙换了，首次发布与续发（重新校验过了、发布前换的）都被网关按意图里的签发者拒发，什么也不签；换回原钥匙后用同一个 ID 授出', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    const input = { friend: F1, target: THREAD, requestId: 'req-k' };
    await rejects(hooked(t, { before: async () => { rotate(t.coda); } }).grant(input), 'invalid_state');
    const intent = await intentOf(t.dir, 'req-k');
    assert.deepEqual([intent.status, intent.intent.issuer], ['pending', MK]);
    Object.assign(t.coda, { certificate: null, machine: MK });
    await rejects(hooked(t, { before: async () => { rotate(t.coda); } }).grant(input), 'invalid_state');
    assert.deepEqual(t.coda.calls, [], 'nothing signed');
    assert.equal((await intentOf(t.dir, 'req-k')).status, 'pending', 'not recorded as granted');
    Object.assign(t.coda, { certificate: null, machine: MK });
    assert.equal((await t.again().grant(input)).id, intent.intent.id);
    assert.equal(t.coda.calls.length, 1);
  } finally { await t.cleanup(); }
});

test('请求号：旧钥匙的授予意图没发出去，换了钥匙后另行把同一会话授给同一好友，旧请求号重试不拿新钥匙下的那份结案：invalid_state，意图原样留着，账不记成已授出', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    const input = { friend: F1, target: THREAD, requestId: 'req-o' };
    const failing = hooked(t, { before: () => { throw Object.assign(new Error('断了'), { code: 'peer_offline' }); } });
    await assert.rejects(failing.grant(input), { code: 'peer_offline' });
    const intent = await intentOf(t.dir, 'req-o');
    assert.deepEqual([intent.status, intent.intent.issuer], ['pending', MK]);
    rotate(t.coda);
    const other = await t.sessions.grant({ friend: F1, target: THREAD });
    assert.notEqual(other.id, intent.intent.id);
    await rejects(t.again().grant(input), 'invalid_state');
    assert.deepEqual(await intentOf(t.dir, 'req-o'), intent, 'the intent is left as it was, not closed with the new key\'s grant');
    assert.notEqual((await t.again().lookup({ requestId: 'req-o' })).status, 'found');
    assert.equal(t.coda.calls.length, 1, 'only the separate grant under the new key was signed');
  } finally { await t.cleanup(); }
});

test('请求账里哪一条记录坏了（空对象 {}、null、键与 requestId 不符、不是会话写的操作、缺回答或回答不对、意图是空的）：整本账报 corrupt，lookup 既不给 found 也不给 not-found，带号的授予与撤销都拒绝、什么也不签，原文件一字不改', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    const granted = await t.sessions.grant({ friend: F1, target: THREAD, requestId: 'req-ok' });
    const file = join(t.dir, 'session-requests.json'), good = (await intentOf(t.dir, 'req-ok'));
    // 除了 renamed（故意键不符），各条都以 req-1 为 requestId，只坏在各自说的那一处。
    const calls = t.coda.calls.length, mine = { ...good, requestId: 'req-1' }, { outcome, ...noOutcome } = mine;
    const broken = { empty: {}, null: null, renamed: { ...good, requestId: 'req-other' }, foreign: { ...mine, operation: 'grants.grant' }, noOutcome,
      badOutcome: { ...mine, outcome: {} }, emptyIntent: { ...noOutcome, status: 'pending', intent: {} } };
    for (const [name, record] of Object.entries(broken)) {
      const text = JSON.stringify({ v: 1, requests: { 'req-ok': good, 'req-1': record } });
      await writeFile(file, text);
      const sessions = t.again();
      await rejects(sessions.lookup({ requestId: 'req-1' }), 'corrupt');
      await rejects(sessions.lookup({ requestId: 'req-ok' }), 'corrupt');
      await rejects(sessions.grant({ friend: F2, target: THREAD, requestId: 'req-2' }), 'corrupt');
      await rejects(sessions.revoke({ id: granted.id, requestId: 'req-3' }), 'corrupt');
      assert.equal(await readFile(file, 'utf8'), text, `${name} is left as it was`);
    }
    assert.equal(t.coda.calls.length, calls, 'nothing signed or retracted');
    await writeFile(file, JSON.stringify({ v: 1, requests: { 'req-ok': good } }));
    assert.deepEqual(await t.again().lookup({ requestId: 'req-ok' }), { status: 'found', operation: 'sessions.grant', outcome: granted }, 'the sound ledger reads as before');
  } finally { await t.cleanup(); }
});

test('请求账的键与 requestId 对得上、却缺字段的一条（缺 target 的撤销意图、只有 id 与 state: active 的授予回答）同样报 corrupt：lookup 既不给 found 也不给 not-found，不签、不撤回，原文件一字不改；补齐的原样照常读写', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    const granted = await t.sessions.grant({ friend: F1, target: THREAD, requestId: 'req-g' });
    const failing = hooked(t, { before: () => { throw Object.assign(new Error('断了'), { code: 'peer_offline' }); } });
    await assert.rejects(failing.revoke({ id: granted.id, requestId: 'req-r' }), { code: 'peer_offline' });
    const file = join(t.dir, 'session-requests.json'), saved = JSON.parse(await readFile(file, 'utf8'));
    const revoking = saved.requests['req-r'], { target, ...noTarget } = revoking.intent;
    assert.deepEqual([revoking.status, target.id], ['pending', THREAD.id], 'a real revoke intent carries its target');
    const calls = t.coda.calls.length;
    const cases = { 'revoke intent without target': { 'req-r': { ...revoking, intent: noTarget } },
      'grant outcome with only id and state': { 'req-g': { ...saved.requests['req-g'], outcome: { id: granted.id, state: 'active' } } } };
    for (const [name, broken] of Object.entries(cases)) {
      const text = JSON.stringify({ v: 1, requests: { ...saved.requests, ...broken } });
      await writeFile(file, text);
      const sessions = t.again();
      for (const requestId of ['req-r', 'req-g']) await rejects(sessions.lookup({ requestId }), 'corrupt');
      await rejects(sessions.revoke({ id: granted.id, requestId: 'req-r' }), 'corrupt');
      await rejects(sessions.grant({ friend: F1, target: THREAD, requestId: 'req-g' }), 'corrupt');
      assert.equal(await readFile(file, 'utf8'), text, `${name}: left as it was`);
    }
    assert.equal(t.coda.calls.length, calls, 'nothing signed or retracted');
    await writeFile(file, JSON.stringify(saved));
    assert.deepEqual(await t.again().lookup({ requestId: 'req-g' }), { status: 'found', operation: 'sessions.grant', outcome: granted });
    assert.equal((await t.again().revoke({ id: granted.id, requestId: 'req-r' })).state, 'revoked', 'the sound pending revoke is carried on');
  } finally { await t.cleanup(); }
});

test('请求账里授权 ID 写成数组（[\'<uuid>\']）的一条报 corrupt，不会被正则隐式转成字符串放行：lookup 不给 found，带号的写拒绝，原文件一字不改', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    const granted = await t.sessions.grant({ friend: F1, target: THREAD, requestId: 'req-g' });
    const file = join(t.dir, 'session-requests.json'), record = (await intentOf(t.dir, 'req-g'));
    const text = JSON.stringify({ v: 1, requests: { 'req-g': { ...record, outcome: { ...record.outcome, id: [granted.id] } } } });
    await writeFile(file, text);
    await rejects(t.again().lookup({ requestId: 'req-g' }), 'corrupt');
    await rejects(t.again().grant({ friend: F1, target: THREAD, requestId: 'req-g' }), 'corrupt');
    assert.equal(await readFile(file, 'utf8'), text, 'left as it was');
  } finally { await t.cleanup(); }
});

test('请求号：有状态目录（记得下请求账）的 list 与 targets 声明按 requestId 幂等恢复（idempotentRequests），没有状态目录的不声明', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    t.coda.list = async kind => [...t.coda.locals.values()].filter(row => row.kind === kind);
    assert.equal((await t.sessions.list()).idempotentRequests, true);
    assert.deepEqual((await t.sessions.targets()).map(one => [one.id, one.idempotentRequests]), [[THREAD.id, true]]);
    const bare = createSessionRead(t.coda, { signSessionRead: t.gateway.signSessionRead, retractSessionRead: t.gateway.retractSessionRead, pages: t.gateway.pages });
    assert.equal('idempotentRequests' in await bare.list(), false);
    assert.deepEqual((await bare.targets()).map(one => 'idempotentRequests' in one), [false]);
  } finally { await t.cleanup(); }
});

test('请求账坏了（截断的 JSON、顶层是数组或 null、requests 是数组或 null）：lookup 报 corrupt 不当查无，带号的授予与撤销都拒绝、什么也不签，磁盘上的原文件一字不改', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    const granted = await t.sessions.grant({ friend: F1, target: THREAD });
    const calls = t.coda.calls.length, file = join(t.dir, 'session-requests.json');
    for (const text of ['{"v":1,"requests":{"req-1":{"requestId":"req-1","oper', '[]', 'null', '{"requests":[]}', '{"v":1,"requests":[]}', '{"v":1,"requests":null}']) {
      await writeFile(file, text);
      const sessions = t.again();
      await rejects(sessions.lookup({ requestId: 'req-1' }), 'corrupt');
      await rejects(sessions.grant({ friend: F2, target: THREAD, requestId: 'req-2' }), 'corrupt');
      await rejects(sessions.revoke({ id: granted.id, requestId: 'req-3' }), 'corrupt');
      assert.equal(await readFile(file, 'utf8'), text, `${text} is left as it was`);
    }
    assert.equal(t.coda.calls.length, calls, 'nothing signed or retracted');
  } finally { await t.cleanup(); }
});

// ---- 跨机 v2：发现通知（网关 B）、接收网关 C 的选路与签发网关 B 的单跳委托 ----
// 四台的角色：A 是持有会话的那台（不必装好友插件），B 是己方发通知、转读的网关，C 是好友那边接收、选路的网关，D 是好友读会话的客户端。
const HOLDER = '9f0c0a9e-6d0b-4a4c-9a36-0c4b8ae7e0d1', GRANT = 'grant-7';
const BM = key('f');
// 绑着个人证书的 B：作者（签发人根身份）是 MK，机器钥匙是 BM。
const personal = () => setup({ certificate: { root: MK, active: true }, machine: BM });
const notice = (author, id, issuerRoot, more = {}) => ({ author, kind: KIND_SESSION_READ_NOTICE, id, version: 1, local: false, audience: [MK],
  body: { v: 2, grantId: id, holder: HOLDER, issuerRoot, target: { kind: THREAD.kind, id: 'their-thread', operation: 'read', title: '对方的会话' } }, ...more });
const get = (path, headers = {}) => new Request(`http://friends.local${path}`, { headers });
// 替身 openStream：按顺序答（函数抛错是拒绝，返回值是应答），记下每次打开的记录、流名与参数。
function streams(coda, ...answers) {
  const opened = [];
  coda.openStream = async (ref, name, options) => { opened.push({ ref, name, options }); const answer = answers.shift(); return typeof answer === 'function' ? answer() : answer; };
  return opened;
}
const v2Query = more => `share=${GRANT}&author=${encodeURIComponent(F1)}&holder=${HOLDER}&kind=${encodeURIComponent(THREAD.kind)}&session=t-a${more ?? ''}`;
const client = { caller: { role: 'client', local: true }, signal: AbortSignal.timeout(5000) };
const friendOf = (more = {}) => ({ caller: { friend: { author: F1, channel: 'node:p1', scope: 'tailnet/x', machine: F1M, bindingAuthor: F1, rootAuthor: F1, ...more } }, signal: AbortSignal.timeout(5000) });

test('v2 发现通知：绑着个人证书的网关 B 以机器钥匙直签 { v: 2, grantId, holder, issuerRoot, target }，受众是好友的根身份；列在 announced，不混进 v1 的 granted；撤回保留原内容、受众为空', async () => {
  const t = await personal();
  try {
    const announced = await t.sessions.announce({ grantId: GRANT, holder: HOLDER, friend: F1, target: { kind: THREAD.kind, id: 't-a', title: 'A 上的会话' } });
    assert.deepEqual(announced, { grantId: GRANT, state: 'announced' });
    const body = { v: 2, grantId: GRANT, holder: HOLDER, issuerRoot: MK, target: { kind: THREAD.kind, id: 't-a', operation: 'read', title: 'A 上的会话' } };
    assert.deepEqual(t.coda.calls, [{ kind: KIND_SESSION_READ_NOTICE, id: GRANT, body, audience: [F1], signer: 'machine', expectAuthor: BM }]);
    assert.deepEqual(t.coda.records.filter(r => r.kind === KIND_SESSION_READ), [], 'nothing of the v1 kind');
    const listed = await t.sessions.list();
    assert.deepEqual([listed.granted, listed.announced], [[], [{ grantId: GRANT, holder: HOLDER, to: F1, target: body.target }]]);
    // 同一授权号再发（补发）是同一条。
    await t.sessions.announce({ grantId: GRANT, holder: HOLDER, friend: F1, target: { kind: THREAD.kind, id: 't-a', title: 'A 上的会话' } });
    assert.equal(t.coda.records.filter(r => r.id === GRANT).length, 1);
    assert.deepEqual(await t.sessions.unannounce({ grantId: GRANT }), { grantId: GRANT, state: 'retracted' });
    assert.deepEqual(t.coda.calls.at(-1), { kind: KIND_SESSION_READ_NOTICE, id: GRANT, body, audience: [], signer: 'machine', expectAuthor: BM });
    assert.deepEqual((await t.sessions.list()).announced, []);
    assert.deepEqual(await t.sessions.unannounce({ grantId: GRANT }), { grantId: GRANT, state: 'absent' }, 'already taken back: nothing sent');
    assert.equal(t.coda.calls.length, 3);
    await rejects(t.sessions.announce({ grantId: GRANT, holder: HOLDER, friend: F1, target: { kind: 'coda/agent@1', id: 'x' } }), 'invalid_input');
    await rejects(t.sessions.announce({ grantId: GRANT, holder: '', friend: F1, target: THREAD }), 'invalid_input');
  } finally { await t.cleanup(); }
});

test('v2 发现通知：没有个人证书（只有机器身份）的网关发不了，什么也不发', async () => {
  const t = await setup();
  try {
    await rejects(t.sessions.announce({ grantId: GRANT, holder: HOLDER, friend: F1, target: THREAD }), 'invalid_state');
    assert.equal(t.coda.calls.length, 0);
  } finally { await t.cleanup(); }
});

test('v2 撤回发现通知：读不出本机机器钥匙时报 invalid_state，不当成 absent，通知照旧在；页面的 retract 因此不清掉这台网关的通知跟踪；钥匙恢复后撤回成了才清', async () => {
  const t = await personal();
  try {
    await t.sessions.announce({ grantId: GRANT, holder: HOLDER, friend: F1, target: { kind: THREAD.kind, id: 't-a', title: 'A 上的会话' } });
    Object.assign(t.coda, { machine: null });
    await rejects(t.sessions.unannounce({ grantId: GRANT }), 'invalid_state');
    assert.equal(t.coda.calls.length, 1, 'nothing retracted');
    assert.deepEqual(t.coda.records.find(r => r.id === GRANT).audience, [F1], 'the notice still stands');
    const gateway = { id: 'mac-b', name: 'B', offline: false }, ask = (m, type, input) => t.sessions[type.split('.')[1]](input);
    const retracted = [], settled = () => new Promise(resolve => setImmediate(resolve));
    retract({ members: [gateway], grant: { grantId: GRANT, noticeGateways: ['mac-b'] }, onRetracted: id => retracted.push(id) }, ask);
    await settled();
    assert.deepEqual(retracted, [], 'the gateway stays tracked');
    Object.assign(t.coda, { machine: BM });
    retract({ members: [gateway], grant: { grantId: GRANT, noticeGateways: ['mac-b'] }, onRetracted: id => retracted.push(id) }, ask);
    await settled();
    assert.deepEqual(retracted, ['mac-b']);
    assert.deepEqual(t.coda.records.find(r => r.id === GRANT).audience, []);
  } finally { await t.cleanup(); }
});

test('列表：读不出本机机器钥匙时，本机署的授出与发现通知按没读全（truncated: true）给出，不是一张看似完整的空表；收到的照常列', async () => {
  const t = await personal();
  try {
    await t.sessions.announce({ grantId: GRANT, holder: HOLDER, friend: F1, target: { kind: THREAD.kind, id: 't-a', title: 'A 上的会话' } });
    t.coda.records.push({ author: F1M, kind: KIND_SESSION_READ, id: ID, version: 1, body: { target: { kind: THREAD.kind, id: 'their-thread', operation: 'read', title: '对方' } }, audience: [MK], local: false });
    Object.assign(t.coda, { machine: null });
    const listed = await t.sessions.list();
    assert.deepEqual([listed.granted, listed.announced, listed.truncated], [[], [], true]);
    assert.deepEqual(listed.received.map(one => one.id), [ID]);
    Object.assign(t.coda, { machine: BM });
    assert.deepEqual([(await t.sessions.list()).announced.map(one => one.grantId), (await t.sessions.list()).truncated], [[GRANT], false]);
  } finally { await t.cleanup(); }
});

// C 的好友表另有一位经个人证书认证的好友 F5（机器钥匙 F5M）：它的机器不属于 F1。F1 的第二台网关 F1M2 也连着 C（较旧的通道）。
const F5 = key('5'), F5M = key('6'), F1M2 = key('7');
const WITH_F5 = [...FRIENDS, { node: 'n5', author: F5, bound: true, machine: F5M, certified: true, updatedAt: 1 }, { node: 'n6', author: F1, bound: true, machine: F1M2, certified: true, updatedAt: 0 }];
const shown = { kind: THREAD.kind, id: 'their-thread', operation: 'read', title: '对方的会话' };

test('v2 收到（接收网关 C）：签通知的机器须是本机连到 issuerRoot 的个人证书通道那一头；未绑定的机器、别的好友的机器、裸机器绑定、冲突、陌生的根身份与坏通知都不列，同一（根身份, 授权号）只列一次', async () => {
  const t = await setup({ friends: WITH_F5 });
  try {
    const unbound = key('8');
    t.coda.records.push(notice(unbound, GRANT, F1, { body: { ...notice(unbound, GRANT, F1).body, holder: 'forged-holder' } }), notice(unbound, 'grant-unbound', F1),
      notice(F1M, GRANT, F1), notice(F1M2, GRANT, F1),
      notice(F2M, 'grant-bare', F2), notice(F4M, 'grant-conflict', F4), notice(unbound, 'grant-stranger', STRANGER),
      notice(F1M, 'grant-bad', F1, { body: { ...notice(F1M, 'x', F1).body, grantId: 'not-the-id' } }),
      notice(F1M, 'grant-gone', F1, { audience: [] }),
      // 旧种类里的 v2 通知不再当发现通知。
      notice(F1M, 'grant-old-kind', F1, { kind: KIND_SESSION_READ }));
    const { received } = await t.sessions.list();
    assert.deepEqual(received, [{ v: 2, id: GRANT, from: F1, holder: HOLDER, target: shown, channel: { node: 'n1', peerNode: 'p1' } }],
      'only the notice signed by a machine of F1, once; the unbound signer is not taken for F1');
  } finally { await t.cleanup(); }
});

test('v2 收到（接收网关 C）：别的好友的机器冒充 issuerRoot 签的通知被拒，不列在 TA 名下；同一授权号的伪造或他人的通知不遮挡合法的那条，按（已认证根身份, 授权号）各列各的', async () => {
  const t = await setup({ friends: WITH_F5 });
  try {
    // 先到的：F5 的机器冒充 F1 签了同一授权号；F5 自己的同号通知（合法、属于 F5）；最后才是 F1 的机器签的那条。
    t.coda.records.push(notice(F5M, GRANT, F1, { body: { ...notice(F5M, GRANT, F1).body, holder: 'forged-holder' } }), notice(F5M, GRANT, F5), notice(F1M, GRANT, F1));
    const { received } = await t.sessions.list();
    assert.deepEqual(received.map(one => [one.from, one.id, one.holder, one.channel.node]), [[F5, GRANT, HOLDER, 'n5'], [F1, GRANT, HOLDER, 'n1']]);
    t.coda.records.splice(-1, 1);
    assert.deepEqual((await t.sessions.list()).received.map(one => [one.from, one.id]), [[F5, GRANT]], 'with F1\'s own notice gone, nothing is listed under F1');
  } finally { await t.cleanup(); }
});

// C 上连到签发人 F1 的通道：c2 较新、c1 较旧，c3 冲突、c4 是裸机器绑定（都不走）。
const ROUTES = [
  { node: 'c1', scope: 's1', author: F1, bound: true, machine: F1M, certified: true, updatedAt: 1 },
  { node: 'c2', scope: 's2', author: F1, bound: true, machine: key('7'), certified: true, updatedAt: 3 },
  { node: 'c3', scope: 's3', author: F1, bound: true, machine: key('8'), certified: true, conflict: { reason: 'x' }, updatedAt: 9 },
  { node: 'c4', scope: 's4', author: F1, bound: true, machine: key('6'), certified: false, updatedAt: 8 },
];
const viaChannel = (node, scope, path) => `/${node}/${scope}/${encodeURIComponent('friends/session-share@1')}/local/streams/share${path}`;

test('v2 读（接收网关 C）：只收本机客户端；按签发人根身份选个人证书通道，较新的在前，跳过冲突与裸机器绑定；透传授权号、持有机、会话、分页与 Range，不带签发人', async () => {
  const t = await setup({ friends: ROUTES });
  try {
    const answer = new Response('page', { status: 206, headers: { 'content-range': 'bytes 0-3/9' } });
    const opened = streams(t.coda, answer);
    const response = await t.sessions.outgoing('me', get(`/history?${v2Query('&limit=20&before=41')}`, { range: 'bytes=0-3', 'if-range': '"e1"', cookie: 'x' }), client);
    assert.equal(response, answer, 'the answer B gave, as it is');
    assert.equal(opened.length, 1);
    const [{ ref, name, options }] = opened, search = new URLSearchParams(options.search);
    assert.deepEqual([ref, name, options.suffix], [{ kind: ACCORD, id: 'local' }, 'friend', viaChannel('c2', 's2', '/history')]);
    assert.deepEqual(Object.fromEntries(search), { limit: '20', before: '41', share: GRANT, holder: HOLDER, kind: THREAD.kind, session: 't-a' });
    assert.deepEqual(options.headers, { range: 'bytes=0-3', 'if-range': '"e1"' });
    for (const caller of [{ friend: { author: F1, channel: 'node:x', scope: 's' } }, { plugin: 'other' }, { machine: 'elsewhere', role: 'client' }, {}]) {
      await rejects(t.sessions.outgoing('me', get(`/history?${v2Query()}`), { caller, signal: client.signal }), 'forbidden');
    }
    assert.equal(opened.length, 1, 'nothing opened for a friend, a plugin or another machine');
    await rejects(t.sessions.outgoing('me', get(`/history?${v2Query().replace('coda%2Fthread%401', 'coda%2Fagent%401')}`), client), 'invalid_input');
    await rejects(t.sessions.outgoing('me', get(`/history?${v2Query().replace(encodeURIComponent(F1), encodeURIComponent(STRANGER))}`), client), 'forbidden');
    await rejects(t.sessions.outgoing('me', new Request(`http://friends.local/history?${v2Query()}`, { method: 'POST', body: 'x' }), client), 'method_not_allowed');
    await rejects(t.sessions.outgoing('me', get(`/secrets?${v2Query()}`), client), 'not_found');
    assert.equal(opened.length, 1);
    const bare = streams(t.coda, answer);
    assert.equal(await t.sessions.outgoing('me', get(`/history?${v2Query().replace(`share=${GRANT}&`, '')}`), client), answer, '不带 share 也能读');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(bare[0].options.search)), { holder: HOLDER, kind: THREAD.kind, session: 't-a' });
  } finally { await t.cleanup(); }
});

test('v2 读（接收网关 C）：一条可走的通道都没有时，只绑了机器钥匙的、冲突的不算好友，答 forbidden；是好友、对方个人证书此刻过期的答 gateway_unreachable', async () => {
  const [expired] = ROUTES.map(friend => ({ ...friend, bound: false })), bare = ROUTES[3], conflict = ROUTES[2];
  for (const [friends, code] of [[[bare], 'forbidden'], [[{ ...bare, bound: false }], 'forbidden'], [[conflict, { ...conflict, bound: false }], 'forbidden'],
    [[{ ...expired, author: F2 }], 'forbidden'], [[bare, expired], 'gateway_unreachable']]) {
    const t = await setup({ friends });
    try {
      const opened = streams(t.coda);
      await rejects(t.sessions.outgoing('me', get(`/history?${v2Query()}`), client), code);
      assert.equal(opened.length, 0);
    } finally { await t.cleanup(); }
  }
});

test('v2 读（接收网关 C）：首选的网关 B 连不上就换下一条在线通道；都连不上答 gateway_unreachable；B 答的持有机离线、已撤销原样带回，不再换路；本机没收到通知或收到已撤的通知都照样去问', async () => {
  const t = await setup({ friends: ROUTES });
  try {
    // 本机这份通知已撤（受众为空）：C 不据此拒绝，正本在持有机。
    t.coda.records.push(notice(key('5'), GRANT, F1, { audience: [] }));
    const ok = new Response('{}');
    let opened = streams(t.coda, () => { throw fail('peer_offline', '好友现在连不上'); }, ok);
    assert.equal(await t.sessions.outgoing('me', get(`/status?${v2Query()}`), client), ok);
    assert.deepEqual(opened.map(o => o.options.suffix), [viaChannel('c2', 's2', '/status'), viaChannel('c1', 's1', '/status')], 'B1 unreachable, B2 asked');
    opened = streams(t.coda, () => { throw fail('peer_offline', '好友现在连不上'); }, () => { throw fail('service_unavailable', '连不上'); });
    await rejects(t.sessions.outgoing('me', get(`/status?${v2Query()}`), client), 'gateway_unreachable');
    assert.equal(opened.length, 2, 'every gateway was tried');
    for (const code of ['holder_offline', 'revoked', 'forbidden']) {
      opened = streams(t.coda, () => { throw fail(code, code); }, ok);
      await rejects(t.sessions.outgoing('me', get(`/status?${v2Query()}`), client), code);
      assert.equal(opened.length, 1, `${code} is B's answer: no other gateway is asked`);
    }
  } finally { await t.cleanup(); }
});

test('v2 读（签发网关 B）：只认带个人证书（rootAuthor）的好友；经 delegateFriend: holder 单跳委托打开持有机 A 上那条会话的 friend-read 流，只读路径、分页与 Range 原样，206 与 Content-Range 原样带回', async () => {
  const t = await setup();
  try {
    const answer = new Response('bytes', { status: 206, headers: { 'content-range': 'bytes 0-4/10' } });
    const opened = streams(t.coda, answer);
    for (const friend of [{ rootAuthor: undefined }, { rootAuthor: 'not-a-key' }]) {
      await rejects(t.sessions.incoming(get(`/history?${v2Query()}`), friendOf(friend)), 'forbidden');
    }
    await rejects(t.sessions.incoming(get(`/history?${v2Query()}`), { caller: { role: 'client', local: true }, signal: client.signal }), 'forbidden');
    assert.equal(opened.length, 0, 'a bare machine friend reaches nothing');
    const response = await t.sessions.incoming(get(`/media/m1/0?${v2Query('&limit=5')}`, { range: 'bytes=0-4' }), friendOf());
    assert.equal(response, answer);
    assert.equal(response.headers.get('content-range'), 'bytes 0-4/10');
    const [{ ref, name, options }] = opened;
    assert.deepEqual([ref, name, options.suffix, options.search, options.headers, options.delegateFriend],
      [{ kind: THREAD.kind, id: 't-a' }, 'friend-read', '/media/m1/0', '?limit=5', { range: 'bytes=0-4' }, HOLDER]);
    assert.ok(options.signal instanceof AbortSignal);
    await rejects(t.sessions.incoming(get(`/history?${v2Query().replace('coda%2Fthread%401', 'coda%2Fagent%401')}`), friendOf()), 'invalid_input');
    await rejects(t.sessions.incoming(get(`/history?${v2Query().replace(`holder=${HOLDER}`, 'holder=')}`), friendOf()), 'invalid_input');
    assert.equal(opened.length, 1);
  } finally { await t.cleanup(); }
});

test('v2 读（签发网关 B）：持有机 A 连不上（peer_offline、service_unavailable，或它不在了、离线时的 not_found）答 holder_offline；A 自己答的 revoked、forbidden 原样带回，越界的 not_found 作 HTTP 404 应答带回', async () => {
  const t = await setup();
  try {
    const read = () => t.sessions.incoming(get(`/media/m1/9?${v2Query()}`), friendOf());
    for (const code of ['peer_offline', 'service_unavailable']) {
      streams(t.coda, () => { throw fail(code, '连不上'); });
      await rejects(read(), 'holder_offline');
    }
    // A 不在目录里：not_found 是因为它不在。
    streams(t.coda, () => { throw fail('not_found', '没有这条记录'); });
    await rejects(read(), 'holder_offline');
    t.coda.locals.set(`coda/machine@1\0${HOLDER}`, { kind: 'coda/machine@1', id: HOLDER, status: { offline: true } });
    streams(t.coda, () => { throw fail('not_found', '没有这条记录'); });
    await rejects(read(), 'holder_offline');
    // A 在线：not_found 是它答的（附件越界），作 B 自己的 HTTP 404 应答带回，C 不会把它当成没打通的路。
    t.coda.locals.set(`coda/machine@1\0${HOLDER}`, { kind: 'coda/machine@1', id: HOLDER, status: { offline: false } });
    streams(t.coda, () => { throw fail('not_found', '没有第 9 个附件'); });
    const answered = await read();
    assert.deepEqual([answered.status, answered.headers.get('cache-control'), await answered.json()], [404, 'no-store', { error: { code: 'not_found', message: '没有第 9 个附件' } }]);
    for (const code of ['revoked', 'forbidden']) {
      streams(t.coda, () => { throw fail(code, code); });
      await rejects(read(), code);
    }
  } finally { await t.cleanup(); }
});

test('v1 零回归：不带 holder、kind、session 的读照旧——B 转给 Accord 的 share 并带上好友通道；C 按签发机器公钥找通道，签发机已撤的答 revoked，不是给本机的答 forbidden', async () => {
  const t = await setup({ friends: FRIENDS.map(friend => ({ ...friend, scope: 'tailnet/x' })) });
  try {
    const ok = new Response('{}');
    t.coda.records.push({ author: MK, kind: KIND_SESSION_READ, id: ID, version: 1, body: { target: { ...THREAD, operation: 'read' } }, audience: [F1], local: true });
    let opened = streams(t.coda, ok);
    assert.equal(await t.sessions.incoming(get(`/history?share=${ID}&limit=3`, { range: 'bytes=0-1' }), friendOf({ rootAuthor: undefined })), ok, 'v1 never asked for a personal certificate');
    assert.deepEqual([opened[0].ref, opened[0].name, opened[0].options.suffix, opened[0].options.search, opened[0].options.headers],
      [{ kind: ACCORD, id: 'local' }, 'share', '/history', '?limit=3&share=11111111-1111-4111-8111-111111111111&channel=node%3Ap1&scope=tailnet%2Fx', { range: 'bytes=0-1' }]);
    await rejects(t.sessions.incoming(get('/history?share=not-a-uuid'), friendOf()), 'forbidden');
    opened = streams(t.coda, ok);
    assert.equal(await t.sessions.outgoing('me', get(`/status?share=${ID}&author=${encodeURIComponent(F1M)}`), client), ok);
    assert.deepEqual([opened[0].ref, opened[0].name, opened[0].options.suffix, opened[0].options.search],
      [{ kind: ACCORD, id: 'local' }, 'friend', viaChannel('n1', 'tailnet%2Fx', '/status'), `?share=${ID}`]);
    t.coda.records.push({ author: F1M, kind: KIND_SESSION_READ, id: ID, version: 2, body: { target: THREAD }, audience: [], local: false });
    await rejects(t.sessions.outgoing('me', get(`/status?share=${ID}&author=${encodeURIComponent(F1M)}`), client), 'revoked');
    t.coda.records.splice(-1, 1, { author: F1M, kind: KIND_SESSION_READ, id: ID, version: 3, body: { target: THREAD }, audience: [F2], local: false });
    await rejects(t.sessions.outgoing('me', get(`/status?share=${ID}&author=${encodeURIComponent(F1M)}`), client), 'forbidden');
    // 待互认的通道不是路。
    await rejects(t.sessions.outgoing('me', get(`/status?share=${ID}&author=${encodeURIComponent(F3M)}`), client), 'not_found');
    // 签发机那份是混在旧种类里的 v2 发现通知（历史残留）：C 不当它是 v1 授权。
    t.coda.records.splice(-1, 1, { author: F1M, kind: KIND_SESSION_READ, id: ID, version: 4, body: { v: 2, grantId: ID, holder: HOLDER, issuerRoot: F1, target: { ...THREAD, operation: 'read' } }, audience: [MK], local: false });
    opened = streams(t.coda, ok);
    await rejects(t.sessions.outgoing('me', get(`/status?share=${ID}&author=${encodeURIComponent(F1M)}`), client), 'forbidden');
    assert.equal(opened.length, 0);
  } finally { await t.cleanup(); }
});

test('v2 读（接收网关 C）：首选通道在拨号前就失效（开流抛 not_found，如此刻已解绑、端点不符）时换到备用网关 B2 读成', async () => {
  const t = await setup({ friends: ROUTES });
  try {
    const ok = new Response('{"messages":[]}');
    const opened = streams(t.coda, () => { throw fail('not_found', '没有此刻绑定着的这位好友'); }, ok);
    assert.equal(await t.sessions.outgoing('me', get(`/history?${v2Query()}`), client), ok);
    assert.deepEqual(opened.map(o => o.options.suffix), [viaChannel('c2', 's2', '/history'), viaChannel('c1', 's1', '/history')], 'B1 was not reached, B2 answered');
    const all = streams(t.coda, () => { throw fail('not_found', '没有此刻绑定着的这位好友'); }, () => { throw fail('not_found', '插件没有登记这个流式服务'); });
    await rejects(t.sessions.outgoing('me', get(`/history?${v2Query()}`), client), 'gateway_unreachable');
    assert.equal(all.length, 2);
  } finally { await t.cleanup(); }
});

test('v2 读（接收网关 C）：B1 连通了、持有机 A 答的业务 not_found（经 B 作 HTTP 404 应答）原样带回，不换到 B2', async () => {
  const c = await setup({ friends: ROUTES }), b = await setup();
  try {
    // B 上：持有机在线，它答这条会话的附件不存在。
    b.coda.locals.set(`coda/machine@1\0${HOLDER}`, { kind: 'coda/machine@1', id: HOLDER, status: { offline: false } });
    const atHolder = streams(b.coda, () => { throw fail('not_found', '没有第 9 个附件'); });
    // C 开到对方网关的流就是 B 的 share 流（incoming），来访的是带根身份的好友。
    const opened = [];
    c.coda.openStream = async (ref, name, options) => {
      opened.push(options.suffix);
      const [, path] = options.suffix.split('/streams/share');
      return b.sessions.incoming(new Request(`http://friends.local${path}${options.search}`, { headers: options.headers }), friendOf());
    };
    const answer = await c.sessions.outgoing('me', get(`/media/m1/9?${v2Query()}`), client);
    assert.deepEqual([answer.status, await answer.json()], [404, { error: { code: 'not_found', message: '没有第 9 个附件' } }]);
    assert.deepEqual(opened, [viaChannel('c2', 's2', '/media/m1/9')], 'only B1 was asked');
    assert.deepEqual([atHolder.length, atHolder[0].options.delegateFriend], [1, HOLDER]);
  } finally { await c.cleanup(); await b.cleanup(); }
});

test('持有机 A 同时当网关 B：撤权后发现通知没撤回成，v2 的读由 A 的正本答已撤；v1 的读认不出这条通知（种类不同），历史上混在 v1 种类里的 v2 通知也拒读，都不交给 Accord 的 share', async () => {
  const a = await personal(), c = await setup({ friends: [{ node: 'ca', scope: 'sa', author: MK, bound: true, machine: BM, certified: true, updatedAt: 1 }] });
  try {
    const grantId = '22222222-2222-4222-8222-222222222222', target = { kind: THREAD.kind, id: 't-a', title: 'A 上的会话' };
    await a.sessions.announce({ grantId, holder: HOLDER, friend: F1, target });
    // A 上撤了权（正本在 coda/resource-grant@1），撤回通知时发不出去：通知还挂着。
    const publish = a.coda.call;
    a.coda.call = async () => { throw fail('service_unavailable', '发不出去'); };
    await rejects(a.sessions.unannounce({ grantId }), 'service_unavailable');
    a.coda.call = publish;
    assert.deepEqual(a.coda.records.map(r => [r.kind, r.id, r.audience]), [[KIND_SESSION_READ_NOTICE, grantId, [F1]]], 'the notice is still live');
    // A 上的会话流：v2 委托读由正本答已撤；v1 的 Accord share 流一次也不该开。
    const atA = [];
    a.coda.openStream = async (ref, name, options) => { atA.push(name); if (name === 'friend-read') throw fail('revoked', '授权已撤销'); return new Response('leaked'); };
    // C 开到 A 的流就是 A 的 share 流（incoming），来访的是带根身份的好友。
    c.coda.openStream = async (ref, name, options) => {
      const [, path] = options.suffix.split('/streams/share');
      return a.sessions.incoming(new Request(`http://friends.local${path}${options.search}`, { headers: options.headers }), friendOf());
    };
    const v2 = `share=${grantId}&author=${encodeURIComponent(MK)}&holder=${HOLDER}&kind=${encodeURIComponent(THREAD.kind)}&session=t-a`;
    await rejects(c.sessions.outgoing('me', get(`/history?${v2}`), client), 'revoked');
    await rejects(c.sessions.outgoing('me', get(`/history?share=${grantId}&author=${encodeURIComponent(BM)}`), client), 'forbidden');
    await rejects(a.sessions.incoming(get(`/history?share=${grantId}`), friendOf()), 'forbidden');
    // 历史残留：同一授权号的 v2 通知混在 v1 种类里，v1 的读同样拒绝。
    a.coda.records.push({ author: BM, kind: KIND_SESSION_READ, id: grantId, version: 1, local: true, audience: [F1],
      body: { v: 2, grantId, holder: HOLDER, issuerRoot: MK, target: { ...target, operation: 'read' } } });
    await rejects(a.sessions.incoming(get(`/history?share=${grantId}`), friendOf()), 'forbidden');
    await rejects(c.sessions.outgoing('me', get(`/history?share=${grantId}&author=${encodeURIComponent(BM)}`), client), 'forbidden');
    assert.deepEqual(atA, ['friend-read'], 'only the v2 read reached a stream at A; v1 never got to Accord share');
  } finally { await a.cleanup(); await c.cleanup(); }
});

test('v2 读（接收网关 C）：较新的 B1 连不上、B2 读成后，下一次分页 / 附件直接先走 B2；B2 随后连不上就回退 B1 并改记 B1；记着的通道冲突了就不再先走它', async () => {
  const t = await setup({ friends: structuredClone(ROUTES) });
  try {
    const ok = () => new Response('{}'), down = () => { throw fail('peer_offline', '好友现在连不上'); };
    const read = async (path, ...answers) => {
      const opened = streams(t.coda, ...answers);
      await t.sessions.outgoing('me', get(`${path}?${v2Query()}`), client);
      return opened.map(o => o.options.suffix.split('/')[1]);
    };
    assert.deepEqual(await read('/history', down, ok), ['c2', 'c1'], 'B1 (c2, newer) unreachable, B2 (c1) answered');
    assert.deepEqual(await read('/history', ok), ['c1'], 'the next page goes to B2 first');
    assert.deepEqual(await read('/media/m1/0', ok), ['c1'], 'an attachment too');
    assert.deepEqual(await read('/history', down, ok), ['c1', 'c2'], 'B2 lost: back to B1');
    assert.deepEqual(await read('/history', ok), ['c2'], 'B1 is remembered now');
    t.coda.friends = t.coda.friends.map(friend => (friend.node === 'c2' ? { ...friend, conflict: { reason: 'x' } } : friend));
    assert.deepEqual(await read('/history', ok), ['c1'], 'a remembered channel in conflict is not taken');
  } finally { await t.cleanup(); }
});

test('v2 读（接收网关 C）：B1 开流失败、B2 答业务 HTTP 404 时，404 原样带回，但 B2 不记成读成的通道；下一页仍按新鲜度先试较新的 B1；B2 答 2xx 才记', async () => {
  const t = await setup({ friends: structuredClone(ROUTES) });
  try {
    const down = () => { throw fail('peer_offline', '好友现在连不上'); };
    const read = async (...answers) => {
      const opened = streams(t.coda, ...answers);
      const response = await t.sessions.outgoing('me', get(`/history?${v2Query()}`), client);
      return { response, order: opened.map(o => o.options.suffix.split('/')[1]) };
    };
    const notFound = Response.json({ error: { code: 'not_found', message: '没有第 9 个附件' } }, { status: 404 });
    const first = await read(down, notFound);
    assert.deepEqual([first.response, first.order], [notFound, ['c2', 'c1']], 'the 404 comes back as it is, from B2, after B1 failed');
    assert.deepEqual((await read(down, new Response('{}'))).order, ['c2', 'c1'], 'B1 is still tried first: the 404 did not make B2 the remembered channel');
    assert.deepEqual((await read(new Response('{}'))).order, ['c1'], 'a 2xx from B2 is remembered');
  } finally { await t.cleanup(); }
});
