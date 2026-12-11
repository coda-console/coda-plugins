// 好友读会话的授权（lib/session-read.mjs）：签发、撤销、列表与查找，经网关的专用入口签名。本机 Accord 与本机会话记录是替身：
// 记下每次发布（须是机器钥匙直签、expectAuthor 锁它），好友表里有已互认、待互认、冲突的通道与一位陌生人。
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGateway } from '../../../plugins/friends/lib/gateway.mjs';
import { KIND_SESSION_READ, createSessionRead } from '../../../plugins/friends/lib/session-read.mjs';
import { checkKind } from '../../../plugins/friends/lib/outbox.mjs';
import { createHolder } from '../../../plugins/friends/lib/rpc-holder.mjs';
import { createRpcStore } from '../../../plugins/friends/lib/rpc-store.mjs';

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
      assert.equal(input.kind, KIND_SESSION_READ, '只许发 friends/session-read');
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

test('清单把 friends/session-read 声明为保留种类', () => {
  assert.ok(manifest.contributes.reservedAccordKinds.includes(KIND_SESSION_READ));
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
    await rejects(viaGateway(t.coda, 'publish', { kind: KIND_SESSION_READ, id: ID, body, audience: [F1] }), 'invalid_input');
    await rejects(viaGateway(t.coda, 'retract', { kind: KIND_SESSION_READ, id: ID }), 'invalid_input');
    await rejects(viaGateway(t.coda, 'records', { kind: KIND_SESSION_READ }), 'invalid_input');
    assert.throws(() => checkKind(KIND_SESSION_READ), error => error.code === 'invalid_input');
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
const intentOf = async (dir, requestId) => JSON.parse(await readFile(join(dir, 'session-requests.json'), 'utf8')).requests[requestId];

test('请求号：签发前先记意图（带签发机器钥匙）；发出去了、记完成时中断的，lookup 纯只读地按正本给 found（只读目录也行、不改请求文件），同号重试补记完成、不再签', async () => {
  const t = await withRequests();
  try {
    seedLocal(t.coda, THREAD);
    const crashing = hooked(t, { after: () => chmod(t.dir, 0o500) });
    await assert.rejects(crashing.grant({ friend: F1, target: THREAD, requestId: 'req-1' }));
    const intent = await intentOf(t.dir, 'req-1');
    assert.deepEqual([intent.status, intent.intent.issuer], ['pending', MK], 'the intent, with its issuer, was written before the signature');
    assert.equal(t.coda.calls.length, 1, 'it was published');
    const before = await readFile(join(t.dir, 'session-requests.json'), 'utf8');
    const restarted = t.again();
    const found = await restarted.lookup({ requestId: 'req-1' });
    assert.deepEqual([found.status, found.outcome.id, found.outcome.state], ['found', intent.intent.id, 'active']);
    assert.equal(await readFile(join(t.dir, 'session-requests.json'), 'utf8'), before, 'lookup writes nothing');
    await chmod(t.dir, 0o700);
    assert.deepEqual(await restarted.grant({ friend: F1, target: THREAD, requestId: 'req-1' }), found.outcome);
    assert.equal(t.coda.calls.length, 1, 'no second grant');
    assert.equal((await intentOf(t.dir, 'req-1')).status, undefined, 'the write path completed it');
  } finally { await chmod(t.dir, 0o700); await t.cleanup(); }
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
    const crashing = hooked(t, { after: () => chmod(t.dir, 0o500) });
    await assert.rejects(crashing.revoke({ id: one.id, requestId: 'rev-1' }));
    await chmod(t.dir, 0o700);
    const found = await t.again().lookup({ requestId: 'rev-1' });
    assert.deepEqual([found.status, found.outcome.state], ['found', 'revoked']);
    assert.deepEqual(await t.again().revoke({ id: one.id, requestId: 'rev-1' }), found.outcome);
  } finally { await chmod(t.dir, 0o700); await t.cleanup(); }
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
    const crashing = hooked(t, { after: () => chmod(t.dir, 0o500) });
    await assert.rejects(crashing.grant({ friend: F1, target: THREAD, requestId: 'req-n' }));
    assert.equal((await intentOf(t.dir, 'req-n')).intent.body.target.title, `标题 ${THREAD.id}`, 'the intent keeps the old title');
    const found = await t.again().lookup({ requestId: 'req-n' });
    assert.deepEqual([found.status, found.outcome.target.title], ['found', '改过的名字']);
  } finally { await chmod(t.dir, 0o700); await t.cleanup(); }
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
