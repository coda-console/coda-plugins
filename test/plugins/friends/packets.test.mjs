// 红包全链路（发放方的 lib/packets.mjs + lib/agent-lending.mjs + 红包正本，领取方的 packets.claim）：在测试宿主里跑出借端，
// Accord 是替身（本机绑了个人根 ROOT、机器钥匙 MK；好友 F1 已互认且认证，STRANGER 不是好友），签名与验签由替身给，Ed25519 本身见 packet-code.test.mjs。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TEST_OWNER, createMockCoda } from '../../helpers/mock-coda.mjs';
import { createAgentGateway } from '../../../plugins/friends/lib/agent-gateway.mjs';
import { AGENT, BRIDGE, RUNTIME, createLending } from '../../../plugins/friends/lib/agent-lending.mjs';
import { decodePacketCode } from '../../../plugins/friends/lib/packet-code.mjs';
import { openPacketStore } from '../../../plugins/friends/lib/packet-store.mjs';
import { createPacketSettlement } from '../../../plugins/friends/lib/packet-settlement.mjs';
import { createPackets } from '../../../plugins/friends/lib/packets.mjs';
import { KIND_AGENT_TARGETS, agentTargetsId } from '../../../plugins/friends/lib/rpc-format.mjs';
import { createRpcStore } from '../../../plugins/friends/lib/rpc-store.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/friends/package.json', import.meta.url), 'utf8'));
const ACCORD = 'coda/accord@1', USAGE = 'coda/usage@1', QUOTA = 'coda/agent-quota@1';
const key = c => `ed25519:${c.repeat(64)}`;
const ROOT = key('a'), MK = key('c'), F1 = key('1'), F1M = key('4'), F1M2 = key('6'), STRANGER = key('9'), STRANGER_M = key('8');
const AGY = '00000000-0000-4000-8000-010000000004', RUNTIME_ID = '00000000-0000-4000-8000-0000000000e1';
const PARTICIPANT = '11111111-1111-4111-8111-111111111111';
const DAY = 86_400_000;
const PRICES = { version: 'v', table: {} };
const prices = { current: async () => PRICES, refresh: async () => PRICES };

async function setup(t, { grantSettlement = true, settlementOwner = 'friends', clock = { at: 1_800_000_000_000 } } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'friends-packets-flow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agent = { kind: AGENT, id: AGY, owner: TEST_OWNER, plugin: 'coda', spec: { agent: 'antigravity', title: 'Antigravity', plugin: 'antigravity', models: [], defaultModel: '' } };
  const runtime = { kind: RUNTIME, id: RUNTIME_ID, owner: TEST_OWNER, plugin: 'antigravity',
    spec: { agent: 'antigravity', title: 'Antigravity', nativeAgent: AGY, isolated: true, models: [], defaultModel: '', efforts: [], ...(settlementOwner ? { settlementOwner } : {}) } };
  const usage = { kind: USAGE, id: 'local', owner: TEST_OWNER, plugin: 'coda', spec: { capabilities: { grantSettlement } }, status: { settlementSeq: 0 } };
  const host = createMockCoda({ plugin: { id: 'friends', state: dir, protocols: manifest.contributes.protocols }, records: [agent, runtime, usage] });
  t.after(() => host.close());
  const friends = [{ node: 'n1', scope: 'tailnet/x', author: F1, bound: true, machine: F1M, certified: true }];
  const accord = { kind: ACCORD, id: 'local', owner: TEST_OWNER, local: true, spec: { author: ROOT }, status: { certificate: { key: MK, root: ROOT, active: true }, friends } };
  const signs = [], published = [], retracted = [], listed = [], advances = [];
  const caller = (machine, rootAuthor) => ({ delegatedFriend: { machine, rootAuthor } });
  const h = {};
  const coda = { ...host.coda,
    get: async ref => (ref.kind === ACCORD ? structuredClone(accord) : host.coda.get(ref)),
    list: async (kind, options) => { listed.push(kind); return h.onList?.(kind) ?? host.coda.list(kind, options); },
    query: async (ref, operation, input) => {
      if (ref.kind === ACCORD && operation === 'records') return { records: [], truncated: false };
      if (ref.kind === ACCORD && operation === 'verify') return { ok: true, author: input.record.author, signer: input.record.cert.key };
      return host.coda.query(ref, operation, input);
    },
    call: async (ref, operation, input) => {
      if (ref.kind === ACCORD && operation === 'sign') {
        signs.push(structuredClone(input));
        return { record: { author: input.expectAuthor, kind: input.kind, id: input.id, version: input.version, body: input.body,
          cert: { key: MK, root: ROOT, from: 0, until: 9e12, sig: 'ce'.repeat(64) }, sig: '5a'.repeat(64), audience: [] } };
      }
      if (ref.kind === USAGE && operation === 'advance-grant-revision') {
        advances.push(input);
        if (h.advanceFails?.(input)) throw Object.assign(new Error('Core 暂时不在'), { code: 'peer_offline' });
        return { revision: 100 + advances.length, applied: true };
      }
      if (h.onCall) return h.onCall(ref, operation, input);
      return host.coda.call(ref, operation, input);
    },
    // 自身桥的再委托：宿主重新验签后以带根身份的 delegatedFriend 交回。
    openStream: async (ref, name, { search, delegateFriend }) => {
      assert.equal(delegateFriend, TEST_OWNER);
      return host.stream(ref, name, new Request(`http://stream${search}`), { caller: caller(F1M, F1) });
    },
  };
  const packetStore = openPacketStore(dir, { now: () => clock.at });
  t.after(() => packetStore.close());
  const store = createRpcStore(dir, { extraAgentGrant: id => packetStore.agentRow(id) });
  const errors = [];
  const makeLending = async () => {
    const one = createLending(coda, { store, packets: packetStore, runtimeGateway: () => RUNTIME_ID, now: () => clock.at, platform: 'darwin',
      signRpc: async record => { published.push(structuredClone(record)); }, retractRpc: async record => { retracted.push(record); },
      onError: e => errors.push(e), timers: { setInterval: () => 1, clearInterval: () => {} } });
    t.after(() => one.stop());
    await one.start();
    return one;
  };
  const lending = await makeLending();
  const settlement = createPacketSettlement(coda, { store: packetStore, prices, onAdjusted: () => h.lending.drainPackets() });
  const packets = createPackets(coda, { store: packetStore, lending, settlement, prices, now: () => clock.at });
  const [bridge] = await host.coda.list(BRIDGE, { scope: 'local' });
  const open = (name, params, who = caller(F1M, F1)) => host.stream({ kind: BRIDGE, id: bridge.id }, name, new Request(`http://stream?${new URLSearchParams(params)}`), { caller: who });
  const grantCheck = () => host.call({ kind: BRIDGE, id: bridge.id }, 'execution-grant', { target: RUNTIME_ID, participant: PARTICIPANT, authorizationId: null },
    { caller: { machine: TEST_OWNER, plugin: 'antigravity' } });
  const catalogFor = root => published.filter(record => record.kind === KIND_AGENT_TARGETS && record.id === agentTargetsId('rootAuthor', root)).at(-1);
  return Object.assign(h, { host, coda, store, packetStore, lending, packets, bridge, open, grantCheck, catalogFor, signs, published, retracted, listed, advances, clock, accord, caller, errors,
    settlement, prices,
    // 插件换代：旧实例停掉，同一份正本上起新实例（启动时消费 outbox）。
    async restart() { h.lending.stop(); h.lending = await makeLending(); return h.lending; } });
}
const issue = (h, more = {}) => h.packets.self['packets.issue']({ agent: AGY, perShareMicroUsd: 500_000, shares: 2, days: 3, ...more });

test('the issuing gate refuses without Core settlement support or without the native runtime declaring Friends as settlement owner', async t => {
  const old = await setup(t, { grantSettlement: false });
  await assert.rejects(issue(old), error => error.code === 'unsupported' && /升级 Coda/.test(error.message));
  const stale = await setup(t, { settlementOwner: null });
  await assert.rejects(issue(stale), error => error.code === 'unsupported' && /Antigravity 插件/.test(error.message));
  for (const h of [old, stale]) {
    assert.deepEqual(h.signs, [], '门禁不过不签');
    assert.deepEqual(h.packetStore.packets(), []);
  }
});

test('issuing signs a friends/quota-packet with version = issuedAt and a fixed expiry, and the share code carries the bridge as entry hint', async t => {
  const h = await setup(t);
  await assert.rejects(issue(h, { perShareMicroUsd: 335_000 }), { code: 'invalid_input' }, '不是整美分');
  await assert.rejects(issue(h, { days: 0 }), { code: 'invalid_input' });
  const packet = await issue(h);
  const [sign] = h.signs;
  assert.deepEqual(Object.keys(sign).sort(), ['body', 'expectAuthor', 'id', 'kind', 'version']);
  assert.deepEqual([sign.kind, sign.expectAuthor, sign.version], ['friends/quota-packet', ROOT, h.clock.at]);
  assert.deepEqual(sign.body, { v: 1, issuerMachine: MK, agentName: 'Antigravity', perShareMicroUsd: 500_000, shares: 2, issuedAt: h.clock.at,
    expiresAt: h.clock.at + 3 * DAY, entryHint: h.bridge.id });
  const record = decodePacketCode(packet.code);
  assert.equal(record.id, packet.packetId);
  assert.ok(!('audience' in record), '分享码里不带 audience');
  assert.ok(record.cert, '保留 Accord 签出的 cert');
  assert.deepEqual([packet.remainingShares, packet.status, packet.expiresAt], [2, 'active', h.clock.at + 3 * DAY]);
});

test('a friend claims once per root over the bridge stream, strangers are refused, and the directed catalog never shares the quota', async t => {
  const h = await setup(t);
  const packet = await issue(h);
  const claimOf = async (who, id = packet.packetId) => (await h.open('packet-claim', { packet: id }, who)).json();
  await assert.rejects(h.open('packet-claim', { packet: packet.packetId }, h.caller(STRANGER_M, STRANGER)), { code: 'forbidden' });
  // 好友直连不带根身份：经本机桥再委托一次。
  const first = await claimOf({ friend: { machine: F1M, channel: 'node:n1', scope: 'tailnet/x' } });
  assert.deepEqual([first.ok, first.created, first.budgetMicroUsd, first.expiresAt], [true, true, 500_000, packet.expiresAt]);
  const again = await claimOf(h.caller(F1M2, F1));
  assert.deepEqual([again.created, again.grant], [false, first.grant], '同一根身份换台设备再领给回同一份');
  assert.equal(h.packetStore.packet(packet.packetId).remainingShares, 1);
  assert.deepEqual(await claimOf(h.caller(F1M, F1), '00000000-0000-4000-8000-0000000000ff').catch(e => e.code), 'forbidden');

  await h.lending.drainPackets();
  const offer = h.catalogFor(F1).body.agents.find(one => one.grant === first.grant);
  assert.equal(offer.spec.shareQuota, undefined, '红包授权在定向目录里不带 shareQuota');
  assert.deepEqual([offer.spec.grantKind, offer.spec.packetExpiresAt, offer.spec.isolatedOnly], ['packet', packet.expiresAt, true]);
  assert.deepEqual(offer.spec.lineage, [h.packetStore.nodeTag()], '原生出借的 lineage 只有本机标记');
  assert.deepEqual(h.packetStore.outbox(), [], '目录发了就清掉 outbox');
  const [bridgeRecord] = await h.host.coda.list(BRIDGE, { scope: 'local' });
  assert.equal(bridgeRecord.status.offers.find(one => one.grant === first.grant).shareQuota, undefined);

  // 过期之后拒领。
  h.clock.at = packet.expiresAt;
  assert.deepEqual(await claimOf(h.caller(F1M, key('2'))).catch(e => e.code), 'forbidden', '不是好友的根身份');
  h.accord.status.friends.push({ node: 'n2', scope: 'tailnet/x', author: key('2'), bound: true, machine: key('5'), certified: true });
  const late = await claimOf(h.caller(key('5'), key('2')));
  assert.deepEqual([late.ok, late.code], [false, 'expired']);
});

test('a packet grant is refused the lender\'s quota summary, and packet-budget answers only this share\'s own budget', async t => {
  const h = await setup(t);
  const packet = await issue(h);
  const { grant } = await (await h.open('packet-claim', { packet: packet.packetId })).json();
  h.listed.length = 0;
  await assert.rejects(h.open('quota-summary', { grant }), { code: 'forbidden' });
  assert.ok(!h.listed.includes(QUOTA) && !h.listed.includes('coda/resource@1'), '不读出借方的套餐');
  h.packetStore.recordCharge({ grantId: grant, providerId: RUNTIME_ID, executionId: 'e1', state: 'settled', microUsd: 120_000, unpricedTokens: 30 });
  h.packetStore.recordCharge({ grantId: grant, providerId: RUNTIME_ID, executionId: 'e2', state: 'unresolved' });
  const budget = await (await h.open('packet-budget', { grant })).json();
  assert.deepEqual(budget, { kind: 'packet_budget', grant, budgetMicroUsd: 500_000, spentMicroUsd: 120_000, remainingMicroUsd: 380_000,
    expiresAt: packet.expiresAt, status: 'active', unpricedTokens: 30, pendingAudit: true });
  await assert.rejects(h.open('packet-budget', { grant }, h.caller(STRANGER_M, STRANGER)), { code: 'forbidden' });
});

test('the execution grant for a packet asks Core for one turn at a time with settlement, and answers a structured denial once it cannot be used', async t => {
  const h = await setup(t);
  const packet = await issue(h);
  const { grant } = await (await h.open('packet-claim', { packet: packet.packetId })).json();
  assert.equal(await h.store.checkAgentParticipant({ grant, target: RUNTIME_ID, participant: PARTICIPANT, caller: h.caller(F1M, F1), create: true }), true);
  const subject = { kind: 'rootAuthor', key: F1 }, isolation = { machine: F1M, rootAuthor: F1 };
  assert.deepEqual(await h.grantCheck(), { subject, id: grant, isolation, from: 0, to: packet.expiresAt, limit: Number.MAX_SAFE_INTEGER,
    maxInflight: 1, settlementRevision: 0, requireSettlement: true });
  h.packetStore.recordCharge({ grantId: grant, providerId: RUNTIME_ID, executionId: 'u1', state: 'unresolved' });
  h.packetStore.confirmCharge({ grantId: grant, providerId: RUNTIME_ID, executionId: 'u1', revision: 4 });
  assert.equal((await h.grantCheck()).settlementRevision, 4);
  h.packetStore.recordCharge({ grantId: grant, providerId: RUNTIME_ID, executionId: 'u2', state: 'unresolved' });
  assert.deepEqual((await h.grantCheck()).denied.code, 'paused_audit');
  assert.equal((await h.grantCheck()).limit, 0);
  // 收回：先推进 Core 的版本，再落账；之后拒绝带 revoked，目录撤掉这份。
  const revoked = await h.packets.self['packets.revoke']({ packet: packet.packetId });
  assert.deepEqual(h.advances, [{ providerId: RUNTIME_ID, authorizationId: grant, changeKey: `revoke:${packet.packetId}` }]);
  assert.equal(revoked.status, 'revoked');
  const denied = await h.grantCheck();
  assert.deepEqual([denied.limit, denied.denied.code, denied.requireSettlement], [0, 'revoked', undefined]);
  await h.lending.drainPackets();
  assert.deepEqual(h.retracted.map(one => one.id), [agentTargetsId('rootAuthor', F1)], '这位好友只剩这份红包，定向目录撤回');
  // 过期也是结构化拒绝。
  const other = await setup(t);
  const p2 = await issue(other);
  const { grant: g2 } = await (await other.open('packet-claim', { packet: p2.packetId })).json();
  await other.store.checkAgentParticipant({ grant: g2, target: RUNTIME_ID, participant: PARTICIPANT, caller: other.caller(F1M, F1), create: true });
  other.packetStore.recordCharge({ grantId: g2, providerId: RUNTIME_ID, executionId: 'big', state: 'settled', microUsd: 500_000 });
  assert.equal((await other.grantCheck()).denied.code, 'exhausted');
  other.clock.at = p2.expiresAt;
  assert.equal((await other.grantCheck()).denied.code, 'expired');
});

test('the claiming side previews a verified code and claims it from the issuer over the friend stream', async t => {
  const issuer = await setup(t);
  const packet = await issue(issuer);
  const claimer = createMockCoda({ plugin: { id: 'friends' } });
  t.after(() => claimer.close());
  const opened = [];
  let friends = [{ node: 'peer-node', scope: 'tailnet/y', author: ROOT, bound: true, machine: MK, certified: true }];
  const coda = { ...claimer.coda,
    get: async () => ({ kind: ACCORD, id: 'local', spec: { author: F1 }, status: { certificate: { key: F1M, root: F1, active: true }, friends } }),
    query: async (ref, operation, input) => (assert.equal(operation, 'verify'), { ok: input.record.sig === '5a'.repeat(64), author: input.record.author, signer: input.record.cert.key }),
    openStream: async (ref, name, { suffix, search }) => {
      opened.push({ ref, name, suffix, search });
      const [, channel, scope, kind, id, , stream] = suffix.split('/').map(decodeURIComponent);
      return issuer.host.stream({ kind, id }, stream, new Request(`http://stream${search}`), { caller: issuer.caller(F1M, F1), channel, scope });
    } };
  const service = createPackets(coda, { store: null, lending: null, settlement: null, prices, now: () => issuer.clock.at });
  const preview = await service.self['packets.preview']({ code: packet.code });
  assert.deepEqual(preview, { packetId: packet.packetId, issuerRoot: ROOT, issuerMachine: MK, agentName: 'Antigravity', perShareMicroUsd: 500_000, shares: 2,
    issuedAt: issuer.clock.at, expiresAt: packet.expiresAt, friend: true });
  assert.deepEqual(opened, [], '预览不发请求');
  const [head] = packet.code.split('.');
  await assert.rejects(service.self['packets.preview']({ code: `${head}.${Buffer.alloc(64, 1).toString('base64url')}` }), { code: 'invalid_input' }, '签名验不过');
  const claimed = await service.self['packets.claim']({ code: packet.code });
  assert.deepEqual([claimed.packetId, claimed.created, claimed.budgetMicroUsd], [packet.packetId, true, 500_000]);
  assert.equal(opened[0].suffix, `/peer-node/${encodeURIComponent('tailnet/y')}/${encodeURIComponent(BRIDGE)}/${issuer.bridge.id}/streams/packet-claim`);
  assert.equal((await service.self['packets.claim']({ code: packet.code })).grant, claimed.grant, '重复领幂等');
  issuer.clock.at = packet.expiresAt + 1;
  assert.equal((await service.self['packets.claim']({ code: packet.code })).grant, claimed.grant, '过期后重试由正本查回原来那份，领取方不先拦');
  friends = [];
  await assert.rejects(service.self['packets.claim']({ code: packet.code }), { code: 'forbidden' }, '发放方不是好友');
});

const F2 = key('2'), F2M = key('5');
const addFriend2 = h => h.accord.status.friends.push({ node: 'n2', scope: 'tailnet/x', author: F2, bound: true, machine: F2M, certified: true });

test('a revoke that fails to advance Core for one share stays revoking with the reason, refuses new claims, and a retry finishes it', async t => {
  const h = await setup(t);
  addFriend2(h);
  const packet = await issue(h);
  const { grant: g1 } = await (await h.open('packet-claim', { packet: packet.packetId })).json();
  const { grant: g2 } = await (await h.open('packet-claim', { packet: packet.packetId }, h.caller(F2M, F2))).json();
  h.advanceFails = input => input.authorizationId === g2;
  await assert.rejects(h.packets.self['packets.revoke']({ packet: packet.packetId }), error => error.code === 'revoke_incomplete' && error.effects === 'some' && /1 份/.test(error.message));
  assert.equal(h.packetStore.packet(packet.packetId).status, 'revoking');
  assert.deepEqual([h.packetStore.grant(g1).status, h.packetStore.grant(g2).status], ['revoked', 'active']);
  assert.equal((await h.packets.self['packets.list']()).packets[0].status, 'revoking');
  h.advanceFails = null;
  const done = await h.packets.self['packets.revoke']({ packet: packet.packetId });
  assert.equal(done.status, 'revoked');
  assert.deepEqual(h.advances.filter(input => input.authorizationId === g1).length, 1, '已撤完的不再推进');
  assert.equal(h.packetStore.grant(g2).status, 'revoked');
});

test('a revoke whose isolated session cleanup fails keeps its outbox item, and the next start cleans up and only then drops it', async t => {
  const h = await setup(t);
  const packet = await issue(h);
  const { grant } = await (await h.open('packet-claim', { packet: packet.packetId })).json();
  await h.store.checkAgentParticipant({ grant, target: RUNTIME_ID, participant: PARTICIPANT, caller: h.caller(F1M, F1), create: true });
  await h.lending.drainPackets();
  // 本机的 Antigravity 好友运行时不在：forget 做不了。
  await h.packets.self['packets.revoke']({ packet: packet.packetId });
  await h.lending.drainPackets();
  const [kept, ...rest] = h.packetStore.outbox();
  assert.deepEqual([kept.kind, kept.grantId, rest.length], ['revoke', grant, 0], 'outbox 留着这条撤权待办');
  assert.ok(kept.attempts >= 1 && kept.lastError);
  assert.deepEqual(h.retracted.map(one => one.id), [agentTargetsId('rootAuthor', F1)], '清理失败也照样撤目录');
  // 运行时回来了，插件换代后接着清。
  const forgets = [];
  h.onList = kind => (kind === 'antigravity/friend-runtime@1' ? [{ kind, id: 'agy-friend', local: true, plugin: 'antigravity' }] : undefined);
  h.onCall = (ref, operation, input) => { assert.equal(ref.kind, 'antigravity/friend-runtime@1'); forgets.push([operation, input]); return {}; };
  await h.restart();
  await h.lending.drainPackets();
  assert.deepEqual(forgets.find(([operation]) => operation === 'forget-isolated'), ['forget-isolated', { runtime: RUNTIME_ID, participant: PARTICIPANT, peer: { machine: F1M, rootAuthor: F1 } }]);
  assert.deepEqual(h.packetStore.outbox(), [], '目录与清理都做成了才删');
});

test('a root that already claimed gets its share back on retry even when the runtime is offline or the packet expired', async t => {
  const h = await setup(t);
  const packet = await issue(h);
  const first = await (await h.open('packet-claim', { packet: packet.packetId })).json();
  h.onList = kind => (kind === RUNTIME ? [] : undefined);
  const offline = await (await h.open('packet-claim', { packet: packet.packetId })).json();
  assert.deepEqual([offline.ok, offline.created, offline.grant], [true, false, first.grant]);
  const fresh = await (await h.open('packet-claim', { packet: packet.packetId }, h.caller(F2M, F2)).catch(() => null))?.json();
  assert.equal(fresh, undefined, '不是好友的照样拒');
  addFriend2(h);
  assert.deepEqual(await (await h.open('packet-claim', { packet: packet.packetId }, h.caller(F2M, F2))).json(), { ok: false, code: 'service_unavailable', message: '出借方的 Agent 暂时不可用，稍后再领' }, '新领要运行时在线');
  h.onList = null;
  h.clock.at = packet.expiresAt + 1;
  const late = await (await h.open('packet-claim', { packet: packet.packetId })).json();
  assert.deepEqual([late.ok, late.created, late.grant], [true, false, first.grant]);
  assert.equal((await (await h.open('packet-claim', { packet: packet.packetId }, h.caller(F2M, F2))).json()).code, 'expired');
});

test('an ingress machine in the same space republishes a packet offer with its kind and expiry, no shareQuota, and forwards packet-budget to the holder', async t => {
  const lender = await setup(t);
  const packet = await issue(lender);
  const { grant } = await (await lender.open('packet-claim', { packet: packet.packetId })).json();
  await lender.lending.drainPackets();
  const [published] = await lender.host.coda.list(BRIDGE, { scope: 'local' });
  assert.deepEqual(published.status.offers.find(one => one.grant === grant), { agent: AGY, grant, runtime: RUNTIME_ID, subject: { kind: 'rootAuthor', key: F1 }, label: 'Antigravity',
    grantKind: 'packet', expiresAt: packet.expiresAt });

  const LENDER = 'lender-owner', IMK = key('d');
  const dir = await mkdtemp(join(tmpdir(), 'friends-packet-ingress-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const remote = entry => ({ ...entry, owner: LENDER, location: LENDER, local: false });
  const host = createMockCoda({ plugin: { id: 'friends', state: dir, protocols: manifest.contributes.protocols } });
  t.after(() => host.close());
  const directed = Promise.withResolvers(), forwarded = [];
  const ingressCoda = { ...host.coda,
    get: async ref => (ref.kind === ACCORD ? { kind: ACCORD, id: 'local', owner: TEST_OWNER, local: true, spec: { author: IMK },
      status: { certificate: null, friends: [{ node: 'n1', scope: 'tailnet/x', author: F1, bound: true, machine: F1M, certified: true }] } } : host.coda.get(ref)),
    query: async () => ({ records: [], truncated: false }),
    list: async (kind, options) => (kind === AGENT || kind === RUNTIME ? (await lender.host.coda.list(kind, { scope: 'local' })).map(remote)
      : kind === BRIDGE ? [...await host.coda.list(kind, options), ...(await lender.host.coda.list(BRIDGE, { scope: 'local' })).map(remote)] : host.coda.list(kind, options)),
    // 出借机的桥记录推过来（ADDED）：入口机据此为已认证的好友重发定向目录。
    watch: async (kind, listener, options) => (kind === ACCORD || kind === AGENT ? { dispose() {} }
      : kind === BRIDGE ? lender.host.coda.watch(kind, event => listener({ ...event, entry: remote(event.entry) }), { scope: 'local' }) : host.coda.watch(kind, listener, options)),
    // 单跳委托：宿主在持有机上以带根身份的委托好友交给它的桥。
    openStream: async (ref, name, { search, delegateFriend }) => {
      forwarded.push({ ref, name, delegateFriend });
      return lender.host.stream({ kind: ref.kind, id: ref.id }, name, new Request(`http://stream${search}`), { caller: lender.caller(F1M, F1) });
    } };
  const ingressPackets = openPacketStore(dir);
  t.after(() => ingressPackets.close());
  const ingress = createLending(ingressCoda, { runtimeGateway: () => RUNTIME_ID, store: createRpcStore(dir), packets: ingressPackets, platform: 'darwin',
    signRpc: async record => {
      if (record.kind === KIND_AGENT_TARGETS && record.id === agentTargetsId('rootAuthor', F1) && record.body.agents.some(one => one.grant === grant)) directed.resolve(structuredClone(record));
    }, retractRpc: async () => {}, onError: () => {}, timers: { setInterval: () => 1, clearInterval: () => {} } });
  t.after(() => ingress.stop());
  await ingress.start();
  // 等入口机为 F1 发出带这份红包的定向目录（出借机的桥记录推过来后才发）。
  const catalog = await directed.promise;
  const spec = catalog.body.agents.find(one => one.grant === grant).spec;
  assert.deepEqual([spec.grantKind, spec.packetExpiresAt, spec.shareQuota, spec.isolatedOnly, spec.lender.author], ['packet', packet.expiresAt, undefined, true, MK]);

  // 借入端照这份目录认出红包目标，只读 packet-budget。
  const gateway = createAgentGateway({ get: async () => ({ spec: { author: F1 }, status: { certificate: { key: F1M, root: F1, active: true },
    friends: [{ node: 'n-ingress', scope: 'tailnet/x', author: null, bound: true, machine: IMK, certified: false }] } }),
  put: async () => ({ id: 'gw', owner: 'o' }), handle: async () => ({ dispose() {} }), protocols: { register: () => ({ dispose() {} }) }, error: (code, message) => Object.assign(new Error(message), { code }) },
  { pages: async ({ kind }) => ({ records: kind === KIND_AGENT_TARGETS ? [{ ...catalog, author: IMK, version: 1, local: false }] : [] }), log: () => {}, timers: { setInterval: () => 1, clearInterval() {} } });
  t.after(() => gateway.stop());
  await gateway.start();
  const [target] = gateway.targets();
  assert.deepEqual([target.grant, target.grantKind, target.shareQuota, target.expiresAt], [grant, 'packet', false, packet.expiresAt]);

  const [ingressBridge] = await host.coda.list(BRIDGE, { scope: 'local' });
  const response = await host.stream({ kind: BRIDGE, id: ingressBridge.id }, 'packet-budget', new Request(`http://stream?grant=${grant}`),
    { caller: { friend: { machine: F1M, channel: 'node:n1', scope: 'tailnet/x' } } });
  assert.deepEqual(forwarded.map(one => [one.name, one.delegateFriend, one.ref.id]), [['packet-budget', LENDER, published.id]]);
  assert.deepEqual(await response.json(), { kind: 'packet_budget', grant, budgetMicroUsd: 500_000, spentMicroUsd: 0, remainingMicroUsd: 500_000,
    expiresAt: packet.expiresAt, status: 'active', unpricedTokens: 0, pendingAudit: false });
});
