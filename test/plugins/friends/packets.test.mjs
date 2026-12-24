// 红包全链路（发放方的 lib/packets.mjs + lib/agent-lending.mjs + 红包正本，领取方的 packets.claim）：在测试宿主里跑出借端，
// Accord 是替身（本机绑了个人根 ROOT、机器钥匙 MK；好友 F1 已互认且认证，STRANGER 不是好友），签名与验签由替身给，Ed25519 本身见 packet-code.test.mjs。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { TEST_OWNER, createMockCoda } from '../../helpers/mock-coda.mjs';
import { createAgentGateway } from '../../../plugins/friends/lib/agent-gateway.mjs';
import { AGENT, BRIDGE, BRIDGE_ENTRY_ID, KIND_BRIDGE_ENTRY, RUNTIME, createLending } from '../../../plugins/friends/lib/agent-lending.mjs';
import { decodePacketCode, encodePacketCode, packetCodeDigest } from '../../../plugins/friends/lib/packet-code.mjs';
import { openPacketStore } from '../../../plugins/friends/lib/packet-store.mjs';
import { createPacketSettlement } from '../../../plugins/friends/lib/packet-settlement.mjs';
import { createPackets } from '../../../plugins/friends/lib/packets.mjs';
import { KIND_AGENT_TARGETS, agentTargetsId, targetId } from '../../../plugins/friends/lib/rpc-format.mjs';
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

async function setup(t, { grantSettlement = true, settlementOwner = 'friends', clock = { at: 1_800_000_000_000 }, protocols = manifest.contributes.protocols, prices: priceSource = prices } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'friends-packets-flow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agent = { kind: AGENT, id: AGY, owner: TEST_OWNER, plugin: 'coda', spec: { agent: 'antigravity', title: 'Antigravity', plugin: 'antigravity', models: [], defaultModel: '' } };
  const runtime = { kind: RUNTIME, id: RUNTIME_ID, owner: TEST_OWNER, plugin: 'antigravity',
    spec: { agent: 'antigravity', title: 'Antigravity', nativeAgent: AGY, isolated: true, models: [], defaultModel: '', efforts: [], ...(settlementOwner ? { settlementOwner } : {}) } };
  const usage = { kind: USAGE, id: 'local', owner: TEST_OWNER, plugin: 'coda', spec: { capabilities: { grantSettlement } }, status: { settlementSeq: 0 } };
  const host = createMockCoda({ plugin: { id: 'friends', state: dir, protocols }, records: [agent, runtime, usage] });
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
  const settlement = createPacketSettlement(coda, { store: packetStore, prices: priceSource, onAdjusted: () => h.lending.drainPackets(), log: () => {} });
  t.after(() => settlement.stop());
  const packets = createPackets(coda, { store: packetStore, lending, settlement, prices: priceSource, borrowed: () => h.borrowed ?? [], now: () => clock.at });
  const [bridge] = await host.coda.list(BRIDGE, { scope: 'local' });
  const open = (name, params, who = caller(F1M, F1)) => host.stream({ kind: BRIDGE, id: bridge.id }, name, new Request(`http://stream?${new URLSearchParams(params)}`), { caller: who });
  const grantCheck = () => host.call({ kind: BRIDGE, id: bridge.id }, 'execution-grant', { target: RUNTIME_ID, participant: PARTICIPANT, authorizationId: null },
    { caller: { machine: TEST_OWNER, plugin: 'antigravity' } });
  const catalogFor = root => published.filter(record => record.kind === KIND_AGENT_TARGETS && record.id === agentTargetsId('rootAuthor', root)).at(-1);
  return Object.assign(h, { host, coda, store, packetStore, lending, packets, bridge, open, grantCheck, catalogFor, signs, published, retracted, listed, advances, clock, accord, caller, errors,
    settlement,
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
  assert.deepEqual((await h.grantCheck()).denied, { code: 'usage_unavailable', message: '红包有待核算的轮次，暂停开新轮' }, '准入拒绝码是 usage_unavailable');
  assert.equal(h.packetStore.grant(grant).status, 'paused_audit', '正本状态仍是 paused_audit');
  assert.equal((await h.grantCheck()).limit, 0);
  // 收回：先推进 Core 的版本，再落账；之后拒绝带 revoked，目录撤掉这份。
  const revoked = await h.packets.self['packets.revoke']({ packet: packet.packetId });
  assert.deepEqual(h.advances, [{ authorizationId: grant, changeKey: `revoke:${packet.packetId}` }]);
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
    query: async (ref, operation, input) => (operation === 'records' ? { records: [], truncated: false }
      : (assert.equal(operation, 'verify'), { ok: input.record.sig === '5a'.repeat(64), author: input.record.author, signer: input.record.cert.key })),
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
  assert.deepEqual([claimed.packetId, claimed.created, claimed.budgetMicroUsd, claimed.status], [packet.packetId, true, 500_000, 'active']);
  assert.equal(opened[0].suffix, `/peer-node/${encodeURIComponent('tailnet/y')}/${encodeURIComponent(BRIDGE)}/${issuer.bridge.id}/streams/packet-claim`);
  assert.equal(opened[0].search, `?${new URLSearchParams({ packet: packet.packetId, codeDigest: packetCodeDigest(packet.code) })}`, '直连正本机不带 issuer，只带 code 也带摘要');
  assert.equal((await service.self['packets.claim']({ code: packet.code })).grant, claimed.grant, '重复领幂等');
  issuer.clock.at = packet.expiresAt + 1;
  const expired = await service.self['packets.claim']({ code: packet.code });
  assert.deepEqual([expired.grant, expired.status], [claimed.grant, 'expired'], '过期后重试由正本查回原来那份与它此刻的状态，领取方不先拦');
  issuer.clock.at = packet.expiresAt - 1;
  await issuer.packets.self['packets.revoke']({ packet: packet.packetId });
  assert.equal((await service.self['packets.claim']({ code: packet.code })).status, 'revoked', '收回的照实说已收回');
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

test('an ingress machine in the same space republishes a packet offer with its kind and expiry, no shareQuota, forwards packet-budget to the holder, and opens the first turn through it', async t => {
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
    },
    call: async (ref, operation, input, options) => {
      if (ref.kind !== BRIDGE || ref.id !== published.id) return host.coda.call(ref, operation, input);
      forwarded.push({ ref, name: operation, delegateFriend: options?.delegateFriend });
      return lender.host.call(ref, operation, input, { caller: { machine: LENDER, plugin: 'friends', delegatedFriend: { machine: F1M, rootAuthor: F1 } } });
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
  // 经同空间入口发布的原生 offer：lineage 记持有机（桥记录上的 nodeTag），不是入口机的。
  assert.equal(published.status.nodeTag, lender.packetStore.nodeTag());
  assert.deepEqual(spec.lineage, [lender.packetStore.nodeTag()]);
  assert.notEqual(ingressPackets.nodeTag(), lender.packetStore.nodeTag());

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

  // 首次开轮：入口机为 runtime-out 调持有机的 bind-participant（红包授权在 SQLite 正本里，不在普通授权表），持有机的执行授权随即放行一轮。
  const route = await ingress.gatewayRoute({ stream: 'runtime-out', renew: false, caller: { friend: { machine: F1M, rootAuthor: F1 } },
    input: { target: targetId(MK, `${grant}\0${RUNTIME_ID}`), participant: PARTICIPANT, connection: '22222222-2222-4222-8222-222222222222' } });
  assert.ok(route, '入口机认出红包目标并在持有机绑好参与者');
  assert.deepEqual([route.runtime, route.delegate], [{ id: RUNTIME_ID, owner: LENDER }, LENDER]);
  assert.deepEqual(forwarded.at(-1).name, 'bind-participant');
  const policy = await lender.grantCheck();
  assert.deepEqual([policy.id, policy.limit, policy.maxInflight, policy.requireSettlement, policy.denied], [grant, Number.MAX_SAFE_INTEGER, 1, true, undefined]);
  // 收回后入口机不再给新轮路由。
  await lender.packets.self['packets.revoke']({ packet: packet.packetId });
  assert.equal(await ingress.gatewayRoute({ stream: 'runtime-out', renew: false, caller: { friend: { machine: F1M, rootAuthor: F1 } },
    input: { target: targetId(MK, `${grant}\0${RUNTIME_ID}`), participant: '33333333-3333-4333-8333-333333333333', connection: '22222222-2222-4222-8222-222222222222' } }), null);
});

// 同空间入口单跳领取：正本机 A（lender）与入口机 B 同在一个空间，领取者 C 只与 B 互认、两边零授权（B 没给 C 发过定向目录）。
// C 从 B 公开的桥入口找到 B 的桥，带不带 entryHint（A 的桥号在 B 上找不到）都能领到。B 收到的是原始好友入站，按签名体里的正本机
// 直接单跳委托给 A（不先同机自委托），宿主在这一跳认出 C 的根身份交给 A；A 在同一笔事务里按 (红包, 根身份) 只给一份。
// 测试宿主照真实宿主约束：好友流只开本机持有的记录；只有原始好友入站能委托，同机自委托交回的处理函数再委托即拒。
test('a friend of only the ingress machine, with no grant or catalog between them, claims through it by its bridge entry with or without entryHint, one share per root', async t => {
  const lender = await setup(t);
  const packet = await issue(lender);
  const [published] = await lender.host.coda.list(BRIDGE, { scope: 'local' });
  const LENDER = 'lender-owner', INGRESS = 'ingress-owner', IMK = key('d'), CR = key('e'), CM = key('f');
  const dir = await mkdtemp(join(tmpdir(), 'friends-packet-ingress-claim-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const remote = entry => ({ ...entry, owner: LENDER, location: LENDER, local: false });
  const host = createMockCoda({ plugin: { id: 'friends', state: dir, protocols: manifest.contributes.protocols } });
  t.after(() => host.close());
  const forwarded = [], entries = [], denied = () => Object.assign(new Error('好友委托被拒'), { code: 'forbidden' });
  // 宿主由好友绑定认出的根身份；`inbound` 是此刻处理函数的入站：friend（原始好友入站，可委托）、self（同机自委托交回的，不能再委托）。
  const roots = new Map([[CM, CR]]);
  let inbound = null, visitor = null, ingressBridge = null;
  const ingressCoda = { ...host.coda,
    get: async ref => (ref.kind === ACCORD ? { kind: ACCORD, id: 'local', owner: TEST_OWNER, local: true, spec: { author: ROOT },
      status: { certificate: { key: IMK, root: ROOT, active: true }, friends: [{ node: 'nc', scope: 'tailnet/z', author: CR, bound: true, machine: CM, certified: true }] } } : host.coda.get(ref)),
    query: async () => ({ records: [], truncated: false }),
    call: async (ref, operation, input) => {
      assert.deepEqual([ref.kind, operation, input.kind], [ACCORD, 'publish', KIND_BRIDGE_ENTRY]);
      entries.push({ author: input.expectAuthor, kind: input.kind, id: input.id, version: entries.length + 1, body: structuredClone(input.body) });
      return { author: input.expectAuthor, kind: input.kind, id: input.id, version: entries.length, audience: input.audience };
    },
    list: async (kind, options) => (kind === AGENT || kind === RUNTIME ? (await lender.host.coda.list(kind, { scope: 'local' })).map(remote)
      : kind === BRIDGE ? [...await host.coda.list(kind, options), ...(await lender.host.coda.list(BRIDGE, { scope: 'local' })).map(remote)] : host.coda.list(kind, options)),
    watch: async () => ({ dispose() {} }),
    // 两台的测试宿主按 (插件, 种类, key) 给记录号：B 的桥换个 key，好与 A 的桥号分开。
    put: (ref, value) => host.coda.put(ref.kind === BRIDGE ? { ...ref, key: 'ingress' } : ref, value),
    openStream: async (ref, name, { search, delegateFriend }) => {
      if (inbound !== 'friend') throw denied();
      const friend = { machine: visitor, rootAuthor: roots.get(visitor) }, request = new Request(`http://stream${search}`);
      if (ref.id === ingressBridge.id) {
        assert.equal(delegateFriend, TEST_OWNER);
        inbound = 'self';
        try { return await host.stream(ref, name, request, { caller: { delegatedFriend: friend } }); } finally { inbound = 'friend'; }
      }
      assert.equal(delegateFriend, LENDER);
      forwarded.push({ id: ref.id, name, search });
      return lender.host.stream({ kind: ref.kind, id: ref.id }, name, request, { caller: { machine: INGRESS, plugin: 'friends', delegatedFriend: friend } });
    } };
  const ingressPackets = openPacketStore(dir);
  t.after(() => ingressPackets.close());
  const ingress = createLending(ingressCoda, { runtimeGateway: () => RUNTIME_ID, store: createRpcStore(dir), packets: ingressPackets, platform: 'darwin',
    signRpc: async () => { throw new Error('零授权不该发目录'); }, retractRpc: async () => {}, onError: () => {}, timers: { setInterval: () => 1, clearInterval: () => {} } });
  t.after(() => ingress.stop());
  await ingress.start();
  [ingressBridge] = await host.coda.list(BRIDGE, { scope: 'local' });
  assert.notEqual(ingressBridge.id, published.id);
  assert.deepEqual(entries.map(one => [one.author, one.id, one.body]), [[IMK, BRIDGE_ENTRY_ID, { v: 1, holder: IMK, bridge: ingressBridge.id }]], 'B 启动就公开桥入口');

  // 领取方 C：好友表里只有 B（已认证，根身份就是签发者），读得到 B 的桥入口，没有 B 的定向目录。
  const claimer = createMockCoda({ plugin: { id: 'friends' } });
  t.after(() => claimer.close());
  const tried = [];
  const service = createPackets({ ...claimer.coda,
    get: async () => ({ kind: ACCORD, id: 'local', spec: { author: CR }, status: { certificate: { key: CM, root: CR, active: true },
      friends: [{ node: 'n-ingress', scope: 'tailnet/z', author: ROOT, bound: true, machine: IMK, certified: true }] } }),
    query: async (ref, operation, input) => (operation === 'verify' ? { ok: true, author: input.record.author, signer: input.record.cert.key }
      : { records: entries.filter(one => one.kind === input.kind && one.author === input.author && (input.id === undefined || one.id === input.id)).slice(-1), truncated: false }),
    openStream: async (ref, name, { suffix, search }) => {
      const [, channel, , kind, id, , stream] = suffix.split('/').map(decodeURIComponent);
      tried.push(id);
      assert.equal(channel, 'n-ingress');
      // 好友流只开 B 自己持有的记录：A 的桥号在 B 上找不到。
      if (id !== ingressBridge.id) throw Object.assign(new Error('接口不存在'), { code: 'not_found' });
      inbound = 'friend';
      visitor = CM;
      try {
        return await host.stream({ kind, id }, stream, new Request(`http://stream${search}`),
          { caller: { friend: { author: null, machine: CM, bindingAuthor: CM, channel: 'node:nc', scope: 'tailnet/z' } } });
      } finally { inbound = null; }
    } }, { store: null, lending: null, settlement: null, prices, now: () => lender.clock.at });

  const preview = await service.self['packets.preview']({ code: packet.code });
  assert.equal(preview.friend, true, '签发者的另一台电脑是已认证的好友，就算好友');

  // 带 entryHint（A 的桥号）：按 B 公开的桥入口找到 B 的桥，经 B 单跳交给 A。页面带的 expectedRoot 由入口原样透传，A 核对它就是认证的来访根身份。
  const first = await service.self['packets.claim']({ code: packet.code, expectedRoot: CR });
  assert.deepEqual([first.created, first.status, first.budgetMicroUsd], [true, 'active', 500_000]);
  assert.deepEqual(tried, [ingressBridge.id]);
  assert.deepEqual(forwarded.map(one => [one.id, one.name]), [[published.id, 'packet-claim']], '原始好友入站直接单跳到 A，没有先自委托');
  assert.equal(new URLSearchParams(forwarded[0].search).get('issuer'), MK, '经入口才带 issuer，来自签名体');
  assert.equal(new URLSearchParams(forwarded[0].search).get('expectedRoot'), CR);
  assert.equal(new URLSearchParams(forwarded[0].search).get('codeDigest'), packetCodeDigest(packet.code), '入口原样透传确认的分享码摘要');
  assert.deepEqual(lender.packetStore.claims(packet.packetId).map(one => [one.rootAuthor, one.granteeMachine]), [[CR, CM]]);

  // 只带 code 的领取同样带摘要、经 B 透传：改了签名体的分享码与 A 存的对不上，A 拒领，不扣份。
  const { body, sig, ...rest } = decodePacketCode(packet.code);
  const { entryHint: _, ...bare } = body;
  const altered = encodePacketCode({ ...rest, body: bare, sig });
  tried.length = 0;
  await assert.rejects(service.self['packets.claim']({ code: altered }), { code: 'conflict', effects: 'none' });
  assert.equal(new URLSearchParams(forwarded.at(-1).search).get('codeDigest'), packetCodeDigest(altered));
  assert.equal(lender.packetStore.packet(packet.packetId).remainingShares, 1);
  // 不带 entryHint 的红包（A 存的就是这个分享码）：按 B 公开的桥入口照样经 B 领，同一根身份只得一份。
  const HINTLESS = '00000000-0000-4000-8000-0000000000c1', stored = lender.packetStore.packet(packet.packetId);
  const hintless = encodePacketCode({ ...rest, id: HINTLESS, body: bare, sig });
  lender.packetStore.createPacket({ ...stored, packetId: HINTLESS, code: hintless });
  tried.length = 0;
  const fresh = await service.self['packets.claim']({ code: hintless });
  assert.equal(fresh.created, true);
  assert.deepEqual(tried, [ingressBridge.id]);
  const again = await service.self['packets.claim']({ code: hintless });
  assert.deepEqual([again.created, again.grant], [false, fresh.grant]);
  assert.equal(lender.packetStore.packet(HINTLESS).remainingShares, 1);

  // 已委托过的来访（不是原始好友入站）不再往 A 转，B 自己也不认它。
  const before = forwarded.length;
  await assert.rejects(host.stream({ kind: BRIDGE, id: ingressBridge.id }, 'packet-claim', new Request(`http://stream?packet=${packet.packetId}&issuer=${encodeURIComponent(MK)}`),
    { caller: { delegatedFriend: { machine: STRANGER_M, rootAuthor: STRANGER } } }), { code: 'forbidden' });
  assert.equal(forwarded.length, before);
  // A 不让入口委托来的再往下转：正本不在 A 上的直接拒。
  await assert.rejects(lender.host.stream({ kind: BRIDGE, id: published.id }, 'packet-claim', new Request(`http://stream?packet=00000000-0000-4000-8000-0000000000ff&issuer=${encodeURIComponent(IMK)}`),
    { caller: { machine: INGRESS, plugin: 'friends', delegatedFriend: { machine: CM, rootAuthor: CR } } }), { code: 'forbidden' });
});

// 正本的 packet-claim 不收 expectedRoot（只收 { packet, codeDigest }，additionalProperties: false）：只带 code 的领取（带摘要）与重查都照常；
// 带了 expectedRoot 的领取它不收，就是领不到，领取端绝不去掉 expectedRoot 重发。
test('an issuer whose packet-claim takes no expectedRoot: a code-only claim with its digest goes through, one with expectedRoot is never resent without it', async t => {
  const protocols = structuredClone(manifest.contributes.protocols);
  protocols.find(one => one.name === BRIDGE).streams['packet-claim'].input = { type: 'object',
    properties: { packet: { type: 'string', pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' }, codeDigest: { type: 'string', pattern: '^[0-9a-f]{64}$' } },
    required: ['packet'], additionalProperties: false };
  const issuer = await setup(t, { protocols });
  const packet = await issue(issuer);
  const claimer = createMockCoda({ plugin: { id: 'friends' } });
  t.after(() => claimer.close());
  const opened = [];
  const service = createPackets({ ...claimer.coda,
    get: async () => ({ kind: ACCORD, id: 'local', spec: { author: F1 }, status: { certificate: { key: F1M, root: F1, active: true },
      friends: [{ node: 'peer-node', scope: 'tailnet/y', author: ROOT, bound: true, machine: MK, certified: true }] } }),
    // 旧版正本没有桥入口记录，也没给领取方发过目录：只靠 entryHint。
    query: async (ref, operation, input) => (operation === 'records' ? { records: [], truncated: false } : { ok: true, author: input.record.author, signer: input.record.cert.key }),
    openStream: async (ref, name, { suffix, search }) => {
      opened.push(search);
      const [, , , kind, id, , stream] = suffix.split('/').map(decodeURIComponent);
      return issuer.host.stream({ kind, id }, stream, new Request(`http://stream${search}`), { caller: issuer.caller(F1M, F1) });
    } }, { store: null, lending: null, settlement: null, prices, now: () => issuer.clock.at });
  const refused = await service.self['packets.claim']({ code: packet.code, expectedRoot: F1 }).catch(one => one);
  assert.equal(refused.code, 'invalid_input');
  assert.deepEqual(opened.map(search => new URLSearchParams(search).get('expectedRoot')), [F1], '只开了一次流，没有去掉 expectedRoot 重发');
  assert.deepEqual(issuer.packetStore.claims(packet.packetId), []);
  const claimed = await service.self['packets.claim']({ code: packet.code });
  assert.deepEqual([claimed.created, claimed.status], [true, 'active']);
  issuer.clock.at = packet.expiresAt + 1;
  const again = await service.self['packets.claim']({ code: packet.code });
  assert.deepEqual([again.created, again.grant, again.status], [false, claimed.grant, 'expired'], '历史记录照样查得回');
});

test('a pending adjustment left by a failed advance closes the packet at once: grant_adjusting until it lands, revoked for a pending revoke', async t => {
  const h = await setup(t);
  const packet = await issue(h);
  const { grant } = await (await h.open('packet-claim', { packet: packet.packetId })).json();
  await h.store.checkAgentParticipant({ grant, target: RUNTIME_ID, participant: PARTICIPANT, caller: h.caller(F1M, F1), create: true });
  h.packetStore.recordCharge({ grantId: grant, providerId: RUNTIME_ID, executionId: 'u1', state: 'unresolved' });
  assert.equal((await h.grantCheck()).denied, undefined, '一笔待核算还能开轮');
  const rounds = (await h.packets.self['packets.unresolved']({ packet: packet.packetId })).rounds;
  assert.deepEqual(rounds.map(one => [one.packetId, one.grantId, one.providerId, one.executionId]), [[packet.packetId, grant, RUNTIME_ID, 'u1']]);
  assert.deepEqual((await h.packets.self['packets.list']()).packets[0].unresolved, rounds);
  // 人工核销：Core 暂时不在，待办留着，新轮先封住。
  h.advanceFails = () => true;
  await assert.rejects(h.packets.self['packets.writeOff']({ grant, providerId: RUNTIME_ID, executionId: 'u1' }), { code: 'write_off_pending' });
  assert.equal(h.packetStore.adjustments(grant).length, 1);
  const adjusting = await h.grantCheck();
  assert.deepEqual([adjusting.limit, adjusting.denied.code, adjusting.requireSettlement], [0, 'grant_adjusting', undefined]);
  // 先升版、再落账，清空后恢复放行。
  h.advanceFails = null;
  await h.settlement.resume();
  assert.deepEqual([h.packetStore.adjustments(grant).length, h.packetStore.grant(grant).unresolvedCount, h.packetStore.charge(grant, RUNTIME_ID, 'u1').priceSource], [0, 0, 'write_off']);
  const open = await h.grantCheck();
  assert.deepEqual([open.denied, open.limit, open.settlementRevision], [undefined, Number.MAX_SAFE_INTEGER, 100 + h.advances.length]);
  await assert.rejects(h.packets.self['packets.writeOff']({ grant, providerId: RUNTIME_ID, executionId: 'u1' }), { code: 'not_found' }, '核算过的不再核销');
  // 撤权待办没落账：报 revoked 且 limit 为 0。
  h.advanceFails = () => true;
  await assert.rejects(h.packets.self['packets.revoke']({ packet: packet.packetId }), { code: 'revoke_incomplete' });
  assert.equal(h.packetStore.grant(grant).status, 'active', '没拿到新版本就不落账');
  const revoking = await h.grantCheck();
  assert.deepEqual([revoking.limit, revoking.denied.code], [0, 'revoked']);
});

for (const [name, code, changeKey, ask] of [
  ['a revoke', 'revoke_incomplete', packet => `revoke:${packet}`, (h, packet) => h.packets.self['packets.revoke']({ packet })],
  ['a write-off', 'write_off_pending', () => `off:${RUNTIME_ID}:u1`, (h, _packet, grant) => h.packets.self['packets.writeOff']({ grant, providerId: RUNTIME_ID, executionId: 'u1' })],
]) {
  test(`${name} queued behind a settlement Core is still answering when the plugin stops is not reported as done: ${code}, with its adjustment kept for the next start`, async t => {
    const h = await setup(t), { packetId } = await issue(h), receipt = Promise.withResolvers(), asked = Promise.withResolvers();
    const { grant } = await (await h.open('packet-claim', { packet: packetId })).json();
    h.packetStore.recordCharge({ grantId: grant, providerId: RUNTIME_ID, executionId: 'u1', state: 'unresolved' });
    h.onCall = (_ref, operation) => { assert.equal(operation, 'confirm-settlement'); asked.resolve(); return receipt.promise; };
    const settling = h.settlement.settle({ providerId: RUNTIME_ID, executionId: 'e1', authorizationId: grant, state: 'not_started' });
    await asked.promise;
    const answer = assert.rejects(ask(h, packetId, grant), { code, effects: 'some' });
    const stopping = h.settlement.stop();
    receipt.resolve({ revision: 3 });
    await Promise.all([settling, stopping, answer]);
    assert.equal(h.packetStore.charge(grant, RUNTIME_ID, 'e1').confirmed, true);
    assert.deepEqual([h.advances, h.packetStore.adjustments(grant).map(one => one.changeKey)], [[], [changeKey(packetId)]]);
    const next = createPacketSettlement(h.coda, { store: h.packetStore, prices });
    t.after(() => next.stop());
    await next.resume();
    assert.deepEqual([h.advances.length, h.packetStore.adjustments(grant)], [1, []], '下次启动照常补完');
  });
}

test('a manual write-off of the paused rounds resumes the grant from paused_audit once fewer than two are left', async t => {
  const h = await setup(t);
  const packet = await issue(h);
  const { grant } = await (await h.open('packet-claim', { packet: packet.packetId })).json();
  await h.store.checkAgentParticipant({ grant, target: RUNTIME_ID, participant: PARTICIPANT, caller: h.caller(F1M, F1), create: true });
  for (const id of ['u1', 'u2']) h.packetStore.recordCharge({ grantId: grant, providerId: RUNTIME_ID, executionId: id, state: 'unresolved' });
  assert.equal((await h.grantCheck()).denied.code, 'usage_unavailable');
  const after = await h.packets.self['packets.writeOff']({ grant, providerId: RUNTIME_ID, executionId: 'u2' });
  assert.deepEqual([after.status, after.unresolvedCount, after.spentMicroUsd], ['active', 1, 0]);
  assert.deepEqual(h.advances.map(one => one.changeKey), [`off:${RUNTIME_ID}:u2`]);
  assert.equal((await h.grantCheck()).denied, undefined);
});

const NOW = 1_800_000_000_000;
// 推算用的替身 Core：buckets 按查询里的 agent 与时间窗答（`truncated` 决定截不截断），executions 按页答出借的执行。
function usageCore(h, { buckets = [], truncated = () => false, executions = [] } = {}) {
  const seen = { buckets: [], executions: 0 };
  const query = h.coda.query;
  h.coda.query = async (ref, operation, input) => {
    if (ref.kind === USAGE && operation === 'buckets') {
      seen.buckets.push(input);
      if (truncated(input)) return { buckets: [], truncated: true };
      return { buckets: buckets.filter(one => one.agent === input.agent && one.start >= input.from && one.start < input.to), truncated: false };
    }
    if (ref.kind === USAGE && operation === 'executions') { seen.executions++; return { facts: executions, more: false }; }
    return query(ref, operation, input);
  };
  return seen;
}
const lentFact = (id, endedAt, input, over = {}) => ({ providerId: RUNTIME_ID, executionId: id, authorizationId: 'g', state: 'completed', startedAt: endedAt - 1000, endedAt,
  usage: { input, output: 0, cacheRead: 0, cacheWrite: 0, served: 'claude-opus-5-5' }, ...over });
const PRICED = { version: 'v', table: { 'claude-opus-5-5': [10, 0, 0, 0] } };

test('a plan lent only to friends this week is estimated from the lent executions: no local buckets needed, duplicates count once', async t => {
  const h = await setup(t, { prices: { current: async () => PRICED, refresh: async () => PRICED } });
  h.onList = kind => (kind === QUOTA ? [{ spec: { plugin: 'antigravity', windows: { seven_day: { usedFraction: 0.25, resetsAt: new Date(NOW + 5 * DAY).toISOString() } } } }] : undefined);
  // 本周出借了两轮（同一轮报了两次），各 $10；另一台运行时（本机借好友的别种 Agent）的执行不算，还在跑的不算。
  h.borrowed = [{ providerId: 'other', authorizationId: 'g', agent: 'codex' }];
  const seen = usageCore(h, { executions: [lentFact('e1', NOW - DAY, 1_000_000), lentFact('e1', NOW - DAY, 1_000_000), lentFact('e2', NOW - 2 * DAY, 1_000_000),
    lentFact('x', NOW - DAY, 9_000_000, { providerId: 'other' }), lentFact('r', NOW - DAY, 9_000_000, { state: 'running' })] });
  const result = await h.packets.self['packets.estimate']({ agent: AGY });
  assert.ok(seen.buckets.every(input => input.agent === 'antigravity'), '查询直接限定目标 agent');
  assert.equal(seen.buckets.length, 28);
  assert.deepEqual([result.basis, result.reason, result.estimatedRemainingMicroUsd], ['proportional', null, 60_000_000], '$20 用了 25%，剩 $60');
});

test('buckets that stay truncated down to one bucket width are not trusted: no proportional formula, a default with a clear reason', async t => {
  const h = await setup(t, { prices: { current: async () => PRICED, refresh: async () => PRICED } });
  h.onList = kind => (kind === QUOTA ? [{ spec: { plugin: 'antigravity', windows: { seven_day: { usedFraction: 0.25, resetsAt: new Date(NOW + 5 * DAY).toISOString() } } } }] : undefined);
  const seen = usageCore(h, { truncated: () => true, executions: [lentFact('e1', NOW - DAY, 1_000_000)] });
  const result = await h.packets.self['packets.estimate']({ agent: AGY });
  assert.deepEqual([result.basis, result.reason, result.estimatedRemainingMicroUsd], ['default', 'usage_incomplete', 200_000_000]);
  assert.match(result.hint, /历史记录未读全/);
  assert.ok(seen.buckets.length < 20, `读不全就停：${seen.buckets.length} 次`);
  assert.ok(seen.buckets.every(input => input.to - input.from >= 10 * 60 * 1000));
  // 截断的窗口对半分后能读全的照常算。
  const split = await setup(t, { prices: { current: async () => PRICED, refresh: async () => PRICED } });
  usageCore(split, { truncated: input => input.to - input.from > 12 * 60 * 60 * 1000,
    buckets: [{ start: NOW - 3 * DAY, agent: 'antigravity', input: 1_000_000, served: 'claude-opus-5-5' }] });
  const ok = await split.packets.self['packets.estimate']({ agent: AGY });
  assert.deepEqual([ok.basis, ok.estimatedRemainingMicroUsd], ['history_median', 10_000_000]);
});

test('a write-off for a round that already has a pending late charge is refused as a conflict at once, without pushing that late charge or calling it pending', async t => {
  const h = await setup(t);
  const packet = await issue(h);
  const { grant } = await (await h.open('packet-claim', { packet: packet.packetId })).json();
  h.packetStore.recordCharge({ grantId: grant, providerId: RUNTIME_ID, executionId: 'u1', state: 'unresolved' });
  // 自动复查排上了迟到补账，Core 暂时推进不了。
  h.advanceFails = () => true;
  await assert.rejects(h.settlement.adjust(grant, { kind: 'late_charge', changeKey: `late:${RUNTIME_ID}:u1`,
    payload: { providerId: RUNTIME_ID, executionId: 'u1', microUsd: 70_000, priceSource: 'exact' } }), { code: 'peer_offline' });
  const tried = h.advances.length;
  await assert.rejects(h.packets.self['packets.writeOff']({ grant, providerId: RUNTIME_ID, executionId: 'u1' }), { code: 'invalid_state' });
  assert.equal(h.advances.length, tried, '没排上就不推进别的待办');
  assert.deepEqual(h.packetStore.adjustments(grant).map(one => one.kind), ['late_charge'], '库里没有 write_off 待办');
  // Core 恢复：原有的迟到补账按真实用量落账。
  h.advanceFails = null;
  await h.settlement.resume();
  const charge = h.packetStore.charge(grant, RUNTIME_ID, 'u1');
  assert.deepEqual([charge.state, charge.microUsd, charge.priceSource], ['settled', 70_000, 'exact']);
  assert.deepEqual([h.packetStore.grant(grant).spentMicroUsd, h.packetStore.adjustments().length], [70_000, 0]);
});

test('issuing again with the same packetId gives back the same packet and share code without signing a second one; other parameters are a conflict', async t => {
  const h = await setup(t);
  const packetId = '00000000-0000-4000-8000-0000000000a1';
  const first = await issue(h, { packetId });
  assert.equal(first.packetId, packetId);
  h.clock.at += 60_000;
  const again = await issue(h, { packetId });
  assert.deepEqual(again, first, '原红包与原分享码');
  assert.equal(h.signs.length, 1, '没有再签');
  assert.equal(h.packetStore.packets().length, 1, '正本里只有一个');
  await assert.rejects(issue(h, { packetId, shares: 3 }), { code: 'conflict', effects: 'none' });
  await assert.rejects(issue(h, { packetId: 'not-a-uuid' }), { code: 'invalid_input' });
  assert.equal(h.packetStore.packets().length, 1);
  assert.notEqual((await issue(h)).packetId, packetId, '不给 packetId 是新红包');
});

test('a native runtime that stops declaring Friends as settlement owner refuses first claims without taking a share and new rounds, while a share already claimed is still returned', async t => {
  const h = await setup(t);
  const packet = await issue(h);
  const first = await (await h.open('packet-claim', { packet: packet.packetId })).json();
  await h.store.checkAgentParticipant({ grant: first.grant, target: RUNTIME_ID, participant: PARTICIPANT, caller: h.caller(F1M, F1), create: true });
  assert.equal((await h.grantCheck()).limit, Number.MAX_SAFE_INTEGER);
  // 适配器降级：隔离运行时还在，但不再声明 settlementOwner。
  const [runtime] = await h.host.coda.list(RUNTIME, { scope: 'local' });
  const { settlementOwner: _owner, ...spec } = runtime.spec, stale = { ...runtime, spec };
  h.onList = kind => (kind === RUNTIME ? [stale] : undefined);
  const get = h.coda.get;
  h.coda.get = async ref => (ref.kind === RUNTIME && ref.id === RUNTIME_ID ? stale : get(ref));
  addFriend2(h);
  const refused = await (await h.open('packet-claim', { packet: packet.packetId }, h.caller(F2M, F2))).json();
  assert.deepEqual([refused.ok, refused.code], [false, 'unsupported']);
  assert.equal(h.packetStore.packet(packet.packetId).remainingShares, 1, '没扣份');
  const again = await (await h.open('packet-claim', { packet: packet.packetId })).json();
  assert.deepEqual([again.ok, again.created, again.grant], [true, false, first.grant], '已领的幂等查回');
  const denied = await h.grantCheck();
  assert.deepEqual([denied.limit, denied.denied?.code, denied.requireSettlement], [0, 'unsupported', undefined]);
});

test('a claim tried on several entries keeps an unknown outcome: after a broken link or an HTTP 5xx, a later clean refusal does not turn it into effects none', async t => {
  const issuer = await setup(t);
  const packet = await issue(issuer);
  const claimer = createMockCoda({ plugin: { id: 'friends' } });
  t.after(() => claimer.close());
  const friends = [{ node: 'peer-node', scope: 'tailnet/y', author: ROOT, bound: true, machine: MK, certified: true },
    { node: 'peer-2', scope: 'tailnet/y', author: ROOT, bound: true, machine: key('7'), certified: true }];
  // `first`：直连正本机那个入口的结果，抛出的错误或 HTTP 状态码；第二个入口答 403。
  const service = first => createPackets({ ...claimer.coda,
    get: async () => ({ kind: ACCORD, id: 'local', spec: { author: F1 }, status: { certificate: { key: F1M, root: F1, active: true }, friends } }),
    query: async (ref, operation, input) => (operation === 'records' ? { records: [], truncated: false } : { ok: true, author: input.record.author, signer: input.record.cert.key }),
    openStream: async (ref, name, { suffix }) => {
      if (!suffix.startsWith('/peer-node/')) return new Response('', { status: 403 });
      if (first instanceof Error) throw first;
      return new Response('', { status: first });
    } }, { store: null, lending: null, settlement: null, prices, now: () => issuer.clock.at });
  const outcome = async first => {
    const error = await service(first).self['packets.claim']({ code: packet.code }).catch(one => one);
    return [error.code, error.effects];
  };
  assert.deepEqual(await outcome(new Error('连接超时')), ['forbidden', 'unknown'], '断线在先，最后的拒绝不能说什么都没写');
  for (const status of [500, 502, 503]) assert.deepEqual(await outcome(status), ['forbidden', 'unknown'], `HTTP ${status} 在先同样结果不明`);
  assert.deepEqual(await outcome(Object.assign(new Error('入口不认'), { code: 'not_found', effects: 'none' })), ['forbidden', 'none'], '明确说没写的错误');
  for (const status of [400, 403, 404]) assert.deepEqual(await outcome(status), ['forbidden', 'none'], `提交前就拒的 HTTP ${status}`);
});

test('lent executions that ended without usage make the spend incomplete: no proportional formula, the default limit with a $200 ceiling', async t => {
  const h = await setup(t, { prices: { current: async () => PRICED, refresh: async () => PRICED } });
  h.onList = kind => (kind === QUOTA ? [{ spec: { plugin: 'antigravity', windows: { seven_day: { usedFraction: 0.25, resetsAt: new Date(NOW + 5 * DAY).toISOString() } } } }] : undefined);
  usageCore(h, { executions: [lentFact('e1', NOW - DAY, 1_000_000), lentFact('e2', NOW - 2 * DAY, 1_000_000, { usage: undefined })] });
  const result = await h.packets.self['packets.estimate']({ agent: AGY });
  assert.deepEqual([result.basis, result.reason, result.estimatedRemainingMicroUsd, result.ceilingUsd], ['default', 'usage_incomplete', 200_000_000, 200]);
  assert.match(result.hint, /未读全/);
});

test('local buckets with fewer reported turns than turns make the spend incomplete: no proportional formula', async t => {
  const h = await setup(t, { prices: { current: async () => PRICED, refresh: async () => PRICED } });
  h.onList = kind => (kind === QUOTA ? [{ spec: { plugin: 'antigravity', windows: { seven_day: { usedFraction: 0.25, resetsAt: new Date(NOW + 5 * DAY).toISOString() } } } }] : undefined);
  usageCore(h, { buckets: [{ start: NOW - DAY, agent: 'antigravity', input: 1_000_000, served: 'claude-opus-5-5', turns: 3, reportedTurns: 2 }] });
  const result = await h.packets.self['packets.estimate']({ agent: AGY });
  assert.deepEqual([result.basis, result.reason, result.ceilingUsd], ['default', 'usage_incomplete', 200]);
  // 都报上了的照常按比例。
  const full = await setup(t, { prices: { current: async () => PRICED, refresh: async () => PRICED } });
  full.onList = h.onList;
  usageCore(full, { buckets: [{ start: NOW - DAY, agent: 'antigravity', input: 1_000_000, served: 'claude-opus-5-5', turns: 3, reportedTurns: 3 }] });
  assert.equal((await full.packets.self['packets.estimate']({ agent: AGY })).basis, 'proportional');
});

test('a native agent with no history falls back to the default limit and its slider ceiling is that $200, not a padded $300', async t => {
  const h = await setup(t, { prices: { current: async () => PRICED, refresh: async () => PRICED } });
  usageCore(h);
  const result = await h.packets.self['packets.estimate']({ agent: AGY });
  assert.deepEqual([result.basis, result.reason, result.estimatedRemainingMicroUsd, result.ceilingUsd], ['default', 'no_history', 200_000_000, 200]);
  assert.match(result.hint, /默认上限 \$200\.00/);
});

test('a claim whose expected root is no longer the identity this machine is certified as is refused with effects none, before any friend stream opens', async t => {
  const issuer = await setup(t);
  const packet = await issue(issuer);
  const claimer = createMockCoda({ plugin: { id: 'friends' } });
  t.after(() => claimer.close());
  const opened = [];
  const friends = [{ node: 'peer-node', scope: 'tailnet/y', author: ROOT, bound: true, machine: MK, certified: true }];
  const coda = { ...claimer.coda,
    get: async () => ({ kind: ACCORD, id: 'local', spec: { author: F1 }, status: { certificate: { key: F1M, root: F1, active: true }, friends } }),
    query: async (ref, operation, input) => (operation === 'records' ? { records: [], truncated: false } : { ok: true, author: input.record.author, signer: input.record.cert.key }),
    openStream: async (ref, name, { suffix, search }) => {
      opened.push(suffix);
      const [, channel, scope, kind, id, , stream] = suffix.split('/').map(decodeURIComponent);
      return issuer.host.stream({ kind, id }, stream, new Request(`http://stream${search}`), { caller: issuer.caller(F1M, F1), channel, scope });
    } };
  const service = createPackets(coda, { store: null, lending: null, settlement: null, prices, now: () => issuer.clock.at });
  const error = await service.self['packets.claim']({ code: packet.code, expectedRoot: F2 }).catch(one => one);
  assert.deepEqual([error.code, error.effects], ['identity_changed', 'none']);
  assert.deepEqual(opened, [], '身份对不上就不发跨机领取流');
  assert.deepEqual(issuer.packetStore.claims(packet.packetId), []);
  const claimed = await service.self['packets.claim']({ code: packet.code, expectedRoot: F1 });
  assert.deepEqual([claimed.created, claimed.status], [true, 'active'], '选定的身份就是此刻认证的根身份照常领');
});

test('a confirmed claim carries the share code digest; the issuer refuses a digest that is not its stored code before the dedupe or taking a share', async t => {
  const issuer = await setup(t);
  addFriend2(issuer);
  const packet = await issue(issuer);
  const claimer = createMockCoda({ plugin: { id: 'friends' } });
  t.after(() => claimer.close());
  const opened = [];
  const coda = { ...claimer.coda,
    get: async () => ({ kind: ACCORD, id: 'local', spec: { author: F1 }, status: { certificate: { key: F1M, root: F1, active: true },
      friends: [{ node: 'peer-node', scope: 'tailnet/y', author: ROOT, bound: true, machine: MK, certified: true }] } }),
    query: async (ref, operation, input) => (operation === 'records' ? { records: [], truncated: false } : { ok: true, author: input.record.author, signer: input.record.cert.key }),
    openStream: async (ref, name, { suffix, search }) => {
      opened.push(search);
      const [, channel, scope, kind, id, , stream] = suffix.split('/').map(decodeURIComponent);
      return issuer.host.stream({ kind, id }, stream, new Request(`http://stream${search}`), { caller: issuer.caller(F1M, F1), channel, scope });
    } };
  const service = createPackets(coda, { store: null, lending: null, settlement: null, prices, now: () => issuer.clock.at });
  const claimed = await service.self['packets.claim']({ code: ` ${packet.code}\n`, expectedRoot: F1 });
  assert.deepEqual([claimed.created, claimed.status], [true, 'active']);
  const digest = new URLSearchParams(opened[0]).get('codeDigest');
  assert.equal(digest, packetCodeDigest(packet.code));
  assert.match(digest, /^[0-9a-f]{64}$/);
  // 摘要对不上：新领的（F2）不扣份，已领过的（F1）也不给回原来那份。
  const wrong = 'ab'.repeat(32);
  const fresh = await (await issuer.open('packet-claim', { packet: packet.packetId, expectedRoot: F2, codeDigest: wrong }, issuer.caller(F2M, F2))).json();
  assert.deepEqual([fresh.ok, fresh.code], [false, 'conflict']);
  const prior = await (await issuer.open('packet-claim', { packet: packet.packetId, expectedRoot: F1, codeDigest: wrong })).json();
  assert.deepEqual([prior.ok, prior.code], [false, 'conflict']);
  // 只带 code 的直连领取同样带摘要：签名体被改过的分享码与正本存的对不上，已领过的也不给回。
  const { body, sig, ...rest } = decodePacketCode(packet.code);
  const altered = encodePacketCode({ ...rest, body: { ...body, agentName: '改过的名字' }, sig });
  await assert.rejects(service.self['packets.claim']({ code: altered }), { code: 'conflict', effects: 'none' });
  assert.equal(new URLSearchParams(opened.at(-1)).get('codeDigest'), packetCodeDigest(altered));
  assert.equal(new URLSearchParams(opened.at(-1)).get('expectedRoot'), null);
  assert.equal(issuer.packetStore.packet(packet.packetId).remainingShares, 1, '没有多扣');
  assert.deepEqual(issuer.packetStore.claims(packet.packetId).map(one => one.rootAuthor), [F1], '没写新的领取记录');
});

test('an unknown-state execution that ended in the window counts its usage, and one without usage makes the spend incomplete', async t => {
  const withUsage = await setup(t, { prices: { current: async () => PRICED, refresh: async () => PRICED } });
  withUsage.onList = kind => (kind === QUOTA ? [{ spec: { plugin: 'antigravity', windows: { seven_day: { usedFraction: 0.25, resetsAt: new Date(NOW + 5 * DAY).toISOString() } } } }] : undefined);
  usageCore(withUsage, { executions: [lentFact('e1', NOW - DAY, 1_000_000), lentFact('e2', NOW - 2 * DAY, 1_000_000, { state: 'unknown' })] });
  const counted = await withUsage.packets.self['packets.estimate']({ agent: AGY });
  assert.deepEqual([counted.basis, counted.estimatedRemainingMicroUsd], ['proportional', 60_000_000], '带用量的 unknown 终态照计：$20 用了 25%，剩 $60');
  const missing = await setup(t, { prices: { current: async () => PRICED, refresh: async () => PRICED } });
  missing.onList = withUsage.onList;
  usageCore(missing, { executions: [lentFact('e1', NOW - DAY, 1_000_000), lentFact('e2', NOW - 2 * DAY, 1_000_000, { state: 'unknown', usage: undefined })] });
  const result = await missing.packets.self['packets.estimate']({ agent: AGY });
  assert.deepEqual([result.basis, result.reason, result.estimatedRemainingMicroUsd, result.ceilingUsd], ['default', 'usage_incomplete', 200_000_000, 200]);
});

test('local buckets mixed with this machine borrowing the same kind of agent from a friend are not used for the plan ratio or history: the default limit, saying why', async t => {
  const h = await setup(t, { prices: { current: async () => PRICED, refresh: async () => PRICED } });
  h.onList = kind => (kind === QUOTA ? [{ spec: { plugin: 'antigravity', windows: { seven_day: { usedFraction: 0.25, resetsAt: new Date(NOW + 5 * DAY).toISOString() } } } }] : undefined);
  const FRIEND_RT = '00000000-0000-4000-8000-0000000000f1';
  const borrowedFact = (id, over = {}) => lentFact(id, NOW - DAY, 3_000_000, { providerId: FRIEND_RT, authorizationId: 'fg', ...over });
  const executions = [], use = facts => executions.splice(0, Infinity, ...facts);
  usageCore(h, { buckets: [{ start: NOW - DAY, agent: 'antigravity', input: 2_000_000, served: 'claude-opus-5-5' }], executions });
  const estimate = () => h.packets.self['packets.estimate']({ agent: AGY });
  // 没有借入执行：按比例推算（本机桶 $20，用了 25%，剩 $60）。
  assert.deepEqual([(await estimate()).basis, (await estimate()).estimatedRemainingMicroUsd], ['proportional', 60_000_000]);
  // 借入好友同种 Agent（目录对得上 antigravity）、或认不出种类（目录里没有这个出借方）：都不按比例或历史推算。
  use([borrowedFact('b1')]);
  for (const known of [[{ providerId: FRIEND_RT, authorizationId: 'fg', agent: 'antigravity' }], []]) {
    h.borrowed = known;
    const result = await estimate();
    assert.deepEqual([result.basis, result.reason, result.estimatedRemainingMicroUsd, result.ceilingUsd], ['default', 'borrowed_mixed', 200_000_000, 200]);
    assert.match(result.hint, /借用好友同种 Agent/);
  }
  // 还在跑的借入执行同样算：真实 SQLite 给的是 endedAt: null，旧数据可能没有这个字段。
  for (const endedAt of [null, undefined]) {
    use([borrowedFact('b2', { state: 'running', endedAt })]);
    assert.equal((await estimate()).reason, 'borrowed_mixed', `endedAt: ${endedAt}`);
  }
  // 借的是别种 Agent：不影响本机这个 Agent 的桶。
  use([borrowedFact('b1')]);
  h.borrowed = [{ providerId: FRIEND_RT, authorizationId: 'fg', agent: 'codex' }];
  assert.equal((await estimate()).basis, 'proportional');
  // 本机经手中转的一轮：上游那段执行号与本机运行时那段相同，不是本机会话借入。
  h.borrowed = [];
  use([borrowedFact('relay'), lentFact('relay', NOW - DAY, 0)]);
  assert.equal((await estimate()).basis, 'proportional');
  // 执行记录读不出来：同样不按比例推算。
  h.coda.query = async (ref, operation, input) => { if (operation === 'executions') throw new Error('不准读'); return { buckets: [], truncated: false }; };
  assert.equal((await estimate()).reason, 'usage_incomplete');
});

test('switching identity while the entries are being looked up: the claimer re-checks before opening, and the issuer refuses a stale expectedRoot before taking a share', async t => {
  const issuer = await setup(t);
  addFriend2(issuer);
  const packet = await issue(issuer);
  const claimer = createMockCoda({ plugin: { id: 'friends' } });
  t.after(() => claimer.close());
  // accordRoot：本机读到的身份；hostRoot：开流时宿主认证的身份（换身份后两者可能有先后）。
  const ident = { accordRoot: F1, hostRoot: F1 }, machineOf = root => (root === F1 ? F1M : F2M);
  let gate = null;
  const opened = [];
  const coda = { ...claimer.coda,
    get: async () => ({ kind: ACCORD, id: 'local', spec: { author: ident.accordRoot }, status: { certificate: { key: machineOf(ident.accordRoot), root: ident.accordRoot, active: true },
      friends: [{ node: 'peer-node', scope: 'tailnet/y', author: ROOT, bound: true, machine: MK, certified: true }] } }),
    query: async (ref, operation, input) => {
      if (operation !== 'records') return { ok: true, author: input.record.author, signer: input.record.cert.key };
      await gate?.promise;
      return { records: [], truncated: false };
    },
    openStream: async (ref, name, { suffix, search }) => {
      opened.push(search);
      const [, channel, scope, kind, id, , stream] = suffix.split('/').map(decodeURIComponent);
      return issuer.host.stream({ kind, id }, stream, new Request(`http://stream${search}`), { caller: issuer.caller(machineOf(ident.hostRoot), ident.hostRoot), channel, scope });
    } };
  const service = createPackets(coda, { store: null, lending: null, settlement: null, prices, now: () => issuer.clock.at });
  const switching = async change => {
    gate = Promise.withResolvers();
    const pending = service.self['packets.claim']({ code: packet.code, expectedRoot: F1 }).catch(one => one);
    await new Promise(resolve => setImmediate(resolve));
    Object.assign(ident, change);
    gate.resolve();
    return pending;
  };
  // 入口查询挂着时本机换成同样互认的 F2：开流前再核对，不发领取流。
  const local = await switching({ accordRoot: F2, hostRoot: F2 });
  assert.deepEqual([local.code, local.effects], ['identity_changed', 'none']);
  assert.deepEqual(opened, []);
  // 本机读到的还是旧身份、宿主开流时已按新身份认证：正本收到 F2 与 expectedRoot F1 对不上，查重、扣份之前就拒。
  Object.assign(ident, { accordRoot: F1, hostRoot: F1 });
  const remote = await switching({ hostRoot: F2 });
  assert.deepEqual([remote.code, remote.effects], ['conflict', 'none']);
  assert.deepEqual(opened.map(search => new URLSearchParams(search).get('expectedRoot')), [F1], '领取请求带着确认时选定的根身份');
  assert.deepEqual(issuer.packetStore.claims(packet.packetId), [], '一份也没扣');
});

test('a borrowed execution that never started (the friend had no quota left) is not mixed into this machine\'s buckets: the plan ratio still applies', async t => {
  const h = await setup(t, { prices: { current: async () => PRICED, refresh: async () => PRICED } });
  h.onList = kind => (kind === QUOTA ? [{ spec: { plugin: 'antigravity', windows: { seven_day: { usedFraction: 0.25, resetsAt: new Date(NOW + 5 * DAY).toISOString() } } } }] : undefined);
  const FRIEND_RT = '00000000-0000-4000-8000-0000000000f1';
  h.borrowed = [{ providerId: FRIEND_RT, authorizationId: 'fg', agent: 'antigravity' }];
  usageCore(h, { buckets: [{ start: NOW - DAY, agent: 'antigravity', input: 2_000_000, served: 'claude-opus-5-5' }],
    executions: [{ providerId: FRIEND_RT, executionId: 'n1', authorizationId: 'fg', state: 'not_started', startedAt: NOW - DAY }] });
  const result = await h.packets.self['packets.estimate']({ agent: AGY });
  assert.deepEqual([result.basis, result.reason, result.estimatedRemainingMicroUsd], ['proportional', null, 60_000_000]);
});

test('after an entry with an unknown outcome, a later identity change, identity read failure or issuer conflict keeps effects unknown, never none', async t => {
  const issuer = await setup(t);
  addFriend2(issuer);
  const packet = await issue(issuer);
  const claimer = createMockCoda({ plugin: { id: 'friends' } });
  t.after(() => claimer.close());
  // 正本公开的桥入口是一座断线的桥（第一个入口结果不明），entryHint 是它真正的桥（第二个入口）。
  const BROKEN = '00000000-0000-4000-8000-0000000000dd';
  const ident = { accordRoot: F1, hostRoot: F1 }, machineOf = root => (root === F1 ? F1M : F2M);
  let onBroken = () => {};
  const coda = { ...claimer.coda,
    get: async () => {
      if (ident.readFails) throw Object.assign(new Error('Accord 暂时读不出来'), { code: 'peer_offline' });
      return { kind: ACCORD, id: 'local', spec: { author: ident.accordRoot }, status: { certificate: { key: machineOf(ident.accordRoot), root: ident.accordRoot, active: true },
        friends: [{ node: 'peer-node', scope: 'tailnet/y', author: ROOT, bound: true, machine: MK, certified: true }] } };
    },
    query: async (ref, operation, input) => {
      if (operation !== 'records') return { ok: true, author: input.record.author, signer: input.record.cert.key };
      return { records: input.kind === KIND_BRIDGE_ENTRY ? [{ author: MK, body: { holder: MK, bridge: BROKEN } }] : [], truncated: false };
    },
    openStream: async (ref, name, { suffix, search }) => {
      const [, channel, scope, kind, id, , stream] = suffix.split('/').map(decodeURIComponent);
      if (id === BROKEN) { onBroken(); throw Object.assign(new Error('连接断了'), { code: 'peer_offline', effects: 'unknown' }); }
      return issuer.host.stream({ kind, id }, stream, new Request(`http://stream${search}`), { caller: issuer.caller(machineOf(ident.hostRoot), ident.hostRoot), channel, scope });
    } };
  const service = createPackets(coda, { store: null, lending: null, settlement: null, prices, now: () => issuer.clock.at });
  const claim = () => service.self['packets.claim']({ code: packet.code, expectedRoot: F1 }).catch(one => one);
  // 第一个入口断线后本机换了身份：第二个入口开流前被拦，仍是 unknown。
  onBroken = () => Object.assign(ident, { accordRoot: F2, hostRoot: F2 });
  const local = await claim();
  assert.deepEqual([local.code, local.effects], ['identity_changed', 'unknown']);
  // 第一个入口断线后宿主按新身份认证：正本答 conflict，仍是 unknown。
  Object.assign(ident, { accordRoot: F1, hostRoot: F1 });
  onBroken = () => Object.assign(ident, { hostRoot: F2 });
  const remote = await claim();
  assert.deepEqual([remote.code, remote.effects], ['conflict', 'unknown']);
  // 第一个入口断线后，第二个入口开流前读本机身份出错（不是 not_found）：仍是 unknown。
  Object.assign(ident, { accordRoot: F1, hostRoot: F1 });
  onBroken = () => { ident.readFails = true; };
  const unread = await claim();
  assert.deepEqual([unread.code, unread.effects], ['service_unavailable', 'unknown']);
  assert.deepEqual(issuer.packetStore.claims(packet.packetId), []);
});

test('issuing with a requestId signs once and keeps its full first answer: a retry, even after a revoke, gives back that answer, another input is a conflict, and lookup reads it even past the window and after reopening', async t => {
  const h = await setup(t);
  const first = await issue(h, { requestId: 'req-p' });
  assert.deepEqual([first.shares, first.perShareMicroUsd, first.totalMicroUsd, first.status, typeof first.code], [2, 500_000, 1_000_000, 'active', 'string']);
  assert.equal(first.expiresAt, first.issuedAt + 3 * DAY);
  await h.packets.self['packets.revoke']({ packet: first.packetId });
  h.clock.at += 60_000;
  assert.deepEqual(await issue(h, { requestId: 'req-p' }), first, '同号重试：首次的回答，不是此刻已收回的红包');
  assert.deepEqual([h.signs.length, h.packetStore.packets().length], [1, 1], '没有再签、没有多扣一份');
  await assert.rejects(issue(h, { requestId: 'req-p', shares: 3 }), { code: 'conflict', effects: 'none' });
  assert.equal(h.signs.length, 1);
  assert.deepEqual(await h.packets.self['packets.lookup']({ requestId: 'req-p' }), { status: 'found', operation: 'packets.issue', outcome: first });
  assert.deepEqual(await h.packets.self['packets.lookup']({ requestId: 'req-none' }), { status: 'not-found' });
  await assert.rejects(h.packets.self['packets.lookup']({ requestId: 7 }), { code: 'invalid_input' });
  // 超出重试窗口：同号写拒收，不会再签；查回不看窗口。
  h.clock.at += DAY;
  await assert.rejects(issue(h, { requestId: 'req-p' }), { code: 'request_expired' });
  assert.equal(h.signs.length, 1);
  assert.equal((await h.packets.self['packets.lookup']({ requestId: 'req-p' })).status, 'found');
  // 重启（重开正本库）后照样查得到。
  const reopened = openPacketStore(dirname(h.packetStore.db.location()), { now: () => h.clock.at });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.requestRecord('req-p').outcome, first);
});

test('the same requestId arriving twice at once signs and takes one packet, and both get the same answer', async t => {
  const h = await setup(t);
  const [one, two] = await Promise.all([issue(h, { requestId: 'req-c' }), issue(h, { requestId: 'req-c' })]);
  assert.deepEqual(two, one);
  assert.deepEqual([h.signs.length, h.packetStore.packets().length], [1, 1]);
  await assert.rejects(Promise.all([issue(h, { requestId: 'req-d' }), issue(h, { requestId: 'req-d', shares: 3 })]), { code: 'conflict' });
});

test('a requestId with an explicit packetId that was already issued is recorded against that packet; the old packetId-only retry keeps working', async t => {
  const h = await setup(t);
  const packetId = '00000000-0000-4000-8000-0000000000b1';
  const first = await issue(h, { packetId });
  const recorded = await issue(h, { packetId, requestId: 'req-q' });
  assert.deepEqual(recorded, { ...first, totalMicroUsd: 1_000_000 });
  assert.deepEqual(await issue(h, { packetId }), first);
  assert.equal(h.signs.length, 1);
  assert.deepEqual((await h.packets.self['packets.lookup']({ requestId: 'req-q' })).outcome, recorded);
});

test('an issue with a requestId, accepted and held at its gate before anything is signed or stored, is pending in packets.lookup and not-found in agents.lookup; released, it lands and lookup finds it', async t => {
  const h = await setup(t);
  let release, held = false;
  const gate = new Promise(resolve => { release = resolve; }), get = h.coda.get;
  h.coda.get = async ref => { if (ref.kind === USAGE) { held = true; await gate; } return get(ref); };
  const issuing = issue(h, { requestId: 'req-early' });
  for (let i = 0; !held && i < 400; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(held, 'the issue is held at the settlement gate');
  assert.equal(h.packetStore.requestRecord('req-early'), null, 'nothing is stored yet');
  assert.deepEqual(await h.packets.self['packets.lookup']({ requestId: 'req-early' }), { status: 'pending' });
  assert.deepEqual(await h.lending.self['agents.lookup']({ requestId: 'req-early' }), { status: 'not-found' }, 'agents.lookup does not claim a packets.issue write');
  assert.deepEqual(h.signs, []);
  release();
  const issued = await issuing;
  assert.deepEqual(await h.packets.self['packets.lookup']({ requestId: 'req-early' }), { status: 'found', operation: 'packets.issue', outcome: issued });
});
