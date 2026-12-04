// 好友读会话的授权（lib/session-read.mjs）：签发、撤销、列表与查找，经网关的专用入口签名。本机 Accord 与本机会话记录是替身：
// 记下每次发布（须是机器钥匙直签、expectAuthor 锁它），好友表里有已互认、待互认、冲突的通道与一位陌生人。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGateway } from '../../../plugins/friends/lib/gateway.mjs';
import { KIND_SESSION_READ, createSessionRead } from '../../../plugins/friends/lib/session-read.mjs';
import { checkKind } from '../../../plugins/friends/lib/outbox.mjs';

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

// 替身 Accord：`records` 按 kind/author/id 过滤，受众只在 includeAudience 时给；`publish` 只许机器钥匙直签（signer "machine"、expectAuthor MK），
// 受众为空是撤回，记录保留一条空受众的墓碑（查找要看得见）。`local` 记录只替身本机会话，`plain` 是别人的会话。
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
      assert.equal(input.expectAuthor, machine);
      fake.calls.push(structuredClone(input));
      const at = fake.records.findIndex(r => r.author === machine && r.kind === input.kind && r.id === input.id);
      const version = at < 0 ? 1 : fake.records[at].version + 1;
      if (at >= 0) fake.records.splice(at, 1);
      fake.records.push({ author: machine, kind: input.kind, id: input.id, version, body: structuredClone(input.body), audience: [...input.audience], local: true });
      return { author: machine, kind: input.kind, id: input.id, version };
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
