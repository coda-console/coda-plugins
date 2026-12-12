// 转借（lib/transit-runtime.mjs 及其在 packets / agent-lending 里的接入）：借入的 Agent 再发红包。好友借给本机的网关与借用额度用替身
// （目标、上游 lineage、上游红包读数由测试给），出借端与红包正本用真的；Core 的 transit-route、execution-grant、forget 按 Core 块 2 的契约对拍。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TEST_OWNER, createMockCoda } from '../../helpers/mock-coda.mjs';
import { AGENT, BRIDGE, createLending } from '../../../plugins/friends/lib/agent-lending.mjs';
import { createLendingRecord, lentOf } from '../../../plugins/friends/lib/lending-record.mjs';
import { decodePacketCode } from '../../../plugins/friends/lib/packet-code.mjs';
import { openPacketStore } from '../../../plugins/friends/lib/packet-store.mjs';
import { createPacketSettlement } from '../../../plugins/friends/lib/packet-settlement.mjs';
import { createPackets } from '../../../plugins/friends/lib/packets.mjs';
import { KIND_AGENT_TARGETS, agentLabelOk, agentTargetsId, targetId } from '../../../plugins/friends/lib/rpc-format.mjs';
import { createRpcStore } from '../../../plugins/friends/lib/rpc-store.mjs';
import { MAX_HOPS, RUNTIME, createTransitRuntimes, lineageDenial, lineageOf, transitKey } from '../../../plugins/friends/lib/transit-runtime.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/friends/package.json', import.meta.url), 'utf8'));
const ACCORD = 'coda/accord@1', USAGE = 'coda/usage@1';
const key = c => `ed25519:${c.repeat(64)}`;
const ROOT = key('a'), MK = key('c'), F1 = key('1'), F1M = key('4'), UPSTREAM_AUTHOR = key('e');
const UPSTREAM = '00000000-0000-4000-8000-0000000000b1', UPSTREAM_RUNTIME = '00000000-0000-4000-8000-0000000000b2', GATEWAY = '00000000-0000-4000-8000-0000000000b3';
const PARTICIPANT = '11111111-1111-4111-8111-111111111111';
const TAG_A = 'aa'.repeat(16), TAG_X = 'ee'.repeat(16);
const PRICES = { version: 'v', table: {} };
const prices = { current: async () => PRICES, refresh: async () => PRICES };
const caller = (machine, rootAuthor) => ({ delegatedFriend: { machine, rootAuthor } });

// 好友借给本机的一个目标（agent-gateway 的 targets() 一项）：v2、经网关委托，带上游 lineage 与目录规格。
const borrowedTarget = (over = {}) => ({ targetId: UPSTREAM, providerId: UPSTREAM_RUNTIME, grant: 'up-grant', friend: key('7'), friendName: '小王', label: '小王的 Claude',
  agent: 'claude-sdk', location: '好友 · 小王', available: true, shareQuota: false, lineage: [TAG_A],
  catalog: { agent: 'claude-sdk', title: 'Claude', models: [{ id: 'opus' }], defaultModel: 'opus', efforts: [] }, ...over });

async function setup(t, { transitRuntime = true, targets = [borrowedTarget()], readings = [] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'friends-transit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { at: 1_800_000_000_000 };
  const usage = { kind: USAGE, id: 'local', owner: TEST_OWNER, plugin: 'coda', spec: { capabilities: { grantSettlement: true, ...(transitRuntime ? { transitRuntime } : {}) } }, status: {} };
  const host = createMockCoda({ plugin: { id: 'friends', state: dir, protocols: manifest.contributes.protocols }, records: [usage] });
  t.after(() => host.close());
  const accord = { kind: ACCORD, id: 'local', owner: TEST_OWNER, local: true, spec: { author: ROOT },
    status: { certificate: { key: MK, root: ROOT, active: true }, friends: [{ node: 'n1', scope: 'tailnet/x', author: F1, bound: true, machine: F1M, certified: true }] } };
  const signs = [], published = [], retracted = [], stopped = [], advances = [];
  // space：同空间别台的好友桥记录（带它们的 nodeTag），测试往里加。
  const h = { targets, readings, space: [] };
  const coda = { ...host.coda,
    get: async ref => (ref.kind === ACCORD ? structuredClone(accord) : host.coda.get(ref)),
    query: async (ref, operation, input) => {
      if (ref.kind === ACCORD && operation === 'records') return { records: [], truncated: false };
      if (ref.kind === USAGE && operation === 'executions' && h.executions) return h.executions(input);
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
        if (h.advanceFails) throw Object.assign(new Error('Core 暂时不在'), { code: 'peer_offline' });
        return { revision: 100 + advances.length, applied: true };
      }
      return host.coda.call(ref, operation, input);
    },
    // 测试可以把下一次列中转运行时挂住（h.holdList），看 sync 与发包交错。
    list: async (kind, options) => {
      const hold = kind === RUNTIME && h.holdList;
      if (hold) { h.holdList = null; hold.entered.resolve(); await hold.release.promise; }
      return kind === BRIDGE ? [...await host.coda.list(kind, options), ...h.space] : host.coda.list(kind, options);
    },
    openStream: async (ref, name, { search }) => host.stream(ref, name, new Request(`http://stream${search}`), { caller: caller(F1M, F1) }),
    // 宿主的 stopIsolated：Core 停流、叫上游 forget、清理映射。
    isolated: { stop: async input => {
      if (h.stopFails) throw Object.assign(new Error('Core 暂时停不了'), { code: 'peer_offline' });
      stopped.push(input);
      return {};
    } },
  };
  const gateway = { targets: () => h.targets, binding: id => (h.targets.some(one => one.targetId === id)
    ? { provider: { kind: 'gateway', gateway: GATEWAY, machine: TEST_OWNER }, target: id, runtime: { id: UPSTREAM_RUNTIME, author: UPSTREAM_AUTHOR } } : null) };
  const quota = { list: () => h.readings };
  const packetStore = openPacketStore(dir, { now: () => clock.at });
  t.after(() => packetStore.close());
  const store = createRpcStore(dir, { extraAgentGrant: id => packetStore.agentRow(id) });
  let transit = null;
  const lending = createLending(coda, { store, packets: packetStore, transit: () => transit, runtimeGateway: () => GATEWAY, now: () => clock.at, platform: 'darwin',
    signRpc: async record => { published.push(structuredClone(record)); }, retractRpc: async record => { retracted.push(record); },
    onError: () => {}, timers: { setInterval: () => 1, clearInterval: () => {} } });
  t.after(() => lending.stop());
  transit = createTransitRuntimes(coda, { store: packetStore, gateway, quota, lending, platform: 'darwin', now: () => clock.at, onError: () => {} });
  t.after(() => transit.stop());
  await lending.start();
  await transit.start();
  const settlement = createPacketSettlement(coda, { store: packetStore, prices, onAdjusted: () => lending.drainPackets(), log: () => {} });
  t.after(() => settlement.stop());
  const packets = createPackets(coda, { store: packetStore, lending, settlement, prices, transit, now: () => clock.at });
  const [bridge] = await host.coda.list(BRIDGE, { scope: 'local' });
  const open = (name, params, who = caller(F1M, F1)) => host.stream({ kind: BRIDGE, id: bridge.id }, name, new Request(`http://stream?${new URLSearchParams(params)}`), { caller: who });
  const catalogFor = root => published.filter(record => record.kind === KIND_AGENT_TARGETS && record.id === agentTargetsId('rootAuthor', root)).at(-1);
  const record = id => ({ kind: RUNTIME, id });
  // Core 的两个 contribution：入参同 Core 块 2（principal 已解析成数组）。
  const grantOf = (id, who = caller(F1M, F1)) => host.contribute(RUNTIME, 'execution-grant',
    { record: record(id), caller: who, principal: ['friend', who.delegatedFriend.rootAuthor, 'x'], participant: PARTICIPANT, authorizationId: null });
  const routeOf = id => host.contribute(RUNTIME, 'transit-route', { record: record(id), participant: PARTICIPANT });
  return Object.assign(h, { host, coda, store, packetStore, lending, transit, packets, settlement, bridge, open, catalogFor, grantOf, routeOf, signs, published, retracted, stopped,
    advances, clock, accord });
}
const forward = (h, more = {}) => h.packets.self['packets.issue']({ agent: UPSTREAM, sourceKind: 'borrowed', perShareMicroUsd: 500_000, shares: 2, days: 3, ...more });
async function claimed(h) {
  const packet = await forward(h);
  const body = await (await h.open('packet-claim', { packet: packet.packetId })).json();
  assert.equal(body.ok, true, JSON.stringify(body));
  await h.lending.drainPackets();
  return { packet, grant: body.grant };
}

test('lineage: an old end without one is [], a malformed one is not taken, and a loop or more than 16 hops is refused', () => {
  assert.deepEqual(lineageOf(undefined), []);
  assert.deepEqual(lineageOf([TAG_A]), [TAG_A]);
  for (const bad of ['x', [1], ['mac-mini'], Array(MAX_HOPS + 1).fill(TAG_A)]) assert.equal(lineageOf(bad), null);
  const space = new Set([TAG_X]);
  assert.equal(lineageDenial([TAG_A], space), null);
  assert.equal(lineageDenial([TAG_A, TAG_X], space).code, 'lineage_loop');
  assert.equal(lineageDenial([TAG_A], new Set([TAG_X, TAG_A])).code, 'lineage_loop', '命中本空间别台的标记也是成环');
  assert.equal(lineageDenial(Array(MAX_HOPS - 1).fill(TAG_A), space), null, '加上本机正好 16 层');
  assert.equal(lineageDenial(Array(MAX_HOPS).fill(TAG_A), space).code, 'lineage_too_deep');
});

test('borrowed targets are offered as packet sources after this machine\'s own, and a forwarded packet needs this Core\'s transitRuntime, not the upstream\'s', async t => {
  const old = await setup(t, { transitRuntime: false });
  assert.deepEqual((await old.packets.self['packets.sources']()).sources, [{ kind: 'borrowed', id: UPSTREAM, title: '小王的 Claude', friendName: '小王', agent: 'claude-sdk' }]);
  await assert.rejects(forward(old), error => error.code === 'unsupported' && /升级本机 Coda/.test(error.message));
  assert.deepEqual([old.signs, old.packetStore.packets(), await old.host.coda.list(RUNTIME, { scope: 'local' })], [[], [], []], '门禁不过不签、不落盘、不发布中转运行时');

  // 上游是不带 lineage 的旧端：当 []，照样能转。
  const h = await setup(t, { targets: [borrowedTarget({ lineage: [] })] });
  const packet = await forward(h);
  const [runtime] = await h.host.coda.list(RUNTIME, { scope: 'local' });
  assert.deepEqual([runtime.plugin, runtime.key, runtime.spec], ['friends', transitKey(UPSTREAM), { agent: 'claude-sdk', title: 'Claude', models: [{ id: 'opus' }],
    defaultModel: 'opus', efforts: [], isolated: true, settlementOwner: 'friends', platform: 'darwin', transit: { upstreamTarget: UPSTREAM } }]);
  assert.ok(!('nativeAgent' in runtime.spec), '中转运行时不带 nativeAgent');
  assert.deepEqual([packet.sourceKind, packet.sourceId, packet.transitRuntimeId, packet.upstreamLineage, packet.agentName], ['borrowed', UPSTREAM, runtime.id, [], 'Claude']);
  // 借入列表后来换了：落盘的绑定不变。
  h.targets = [borrowedTarget({ targetId: '00000000-0000-4000-8000-0000000000c9' })];
  assert.deepEqual([h.packetStore.packet(packet.packetId).sourceId, h.packetStore.packet(packet.packetId).transitRuntimeId], [UPSTREAM, runtime.id]);
});

test('a loop back to this machine or a 17th hop is refused when issuing, listed with its reason, and never routed', async t => {
  const h = await setup(t);
  const tag = h.packetStore.nodeTag();
  h.targets = [borrowedTarget({ lineage: [TAG_A, tag] })];
  await assert.rejects(forward(h), { code: 'lineage_loop' });
  assert.match((await h.packets.self['packets.sources']()).sources[0].problem, /成环/);
  h.targets = [borrowedTarget({ lineage: Array(MAX_HOPS).fill(TAG_A) })];
  await assert.rejects(forward(h), { code: 'lineage_too_deep' });
  assert.deepEqual([h.signs, h.packetStore.packets()], [[], []]);
  // 发了以后上游变成环：目录不再发这一项，transit-route 也不放行。
  h.targets = [borrowedTarget()];
  const { grant } = await claimed(h);
  await h.store.checkAgentParticipant({ grant, target: h.packetStore.agentRow(grant).transitRuntime, participant: PARTICIPANT, caller: caller(F1M, F1), create: true });
  h.targets = [borrowedTarget({ lineage: [TAG_A, tag] })];
  await assert.rejects(h.routeOf(h.packetStore.agentRow(grant).transitRuntime), { code: 'lineage_loop' });
  assert.equal(await h.transit.catalogEntry(h.packetStore.agentRow(grant)), null, '定向目录不再发这一项');
});

test('A→B→C→D: each hop appends its own tag to the lineage it borrowed, the catalog points at the hop\'s transit runtime, and never shares the quota', async t => {
  // A：原生出借只发 [A]。
  const a = await setup(t);
  const tagA = a.packetStore.nodeTag();
  // B 借到 A 的（lineage [A]）再转给 C；C 借到 B 的再转给 D。
  let upstream = [tagA];
  const lineages = [];
  for (let hop = 0; hop < 2; hop++) {
    const h = await setup(t, { targets: [borrowedTarget({ lineage: upstream })] });
    const { packet, grant } = await claimed(h);
    const offer = h.catalogFor(F1).body.agents.find(one => one.grant === grant);
    const transitId = h.packetStore.packet(packet.packetId).transitRuntimeId;
    assert.deepEqual(offer.spec.lineage, [...upstream, h.packetStore.nodeTag()]);
    assert.deepEqual([offer.agent, offer.spec.plugin, offer.spec.agent, offer.spec.grantKind, offer.spec.delegatedRuntime, offer.spec.isolatedOnly, offer.spec.friendMcp],
      [UPSTREAM, 'claude', 'claude-sdk', 'packet', true, true, true]);
    assert.equal(offer.spec.shareQuota, undefined, '转发的红包绝不带 shareQuota');
    assert.deepEqual(offer.spec.isolatedRuntime, { v: 1, target: transitId, agent: 'claude-sdk', title: 'Claude', models: [{ id: 'opus' }], defaultModel: 'opus', efforts: [], isolated: true });
    // 下游经本机网关接入：目标 UUID 固定这份授权与本机的中转运行时，交给 Core 托管的中转运行时。
    const target = targetId(MK, `${grant}\0${transitId}`);
    const routed = await h.lending.gatewayRoute({ stream: 'runtime-out', caller: { friend: { machine: F1M, rootAuthor: F1 } },
      input: { target, participant: PARTICIPANT, connection: '22222222-2222-4222-8222-222222222222' } });
    assert.deepEqual([routed.runtime, routed.delegate], [{ id: transitId }, TEST_OWNER]);
    lineages.push(offer.spec.lineage);
    upstream = offer.spec.lineage;
  }
  assert.deepEqual(lineages.map(one => one.length), [2, 3]);
  assert.equal(new Set(lineages[1]).size, 3, '各跳的标记互不相同');
});

test('a legacy direct isolated target (no delegatedRuntime, no lineage) is a relay source: listed, forwarded, published as a transit runtime and catalog, and routed', async t => {
  // agent-gateway 给旧目录或没声明 delegatedRuntime 的隔离运行时目标的形状：lineage []，catalog 取自 isolatedRuntime，不是红包。
  const h = await setup(t, { targets: [borrowedTarget({ lineage: [], catalog: { agent: 'claude-sdk', title: 'Claude', models: [{ id: 'opus' }], defaultModel: 'opus', efforts: [], isolated: true } })] });
  const { sources } = await h.packets.self['packets.sources']();
  assert.deepEqual(sources.filter(one => one.kind === 'borrowed').map(one => [one.id, one.problem]), [[UPSTREAM, undefined]]);
  const { packet, grant } = await claimed(h);
  const transitId = h.packetStore.packet(packet.packetId).transitRuntimeId;
  const [held] = await h.host.coda.list(RUNTIME, { scope: 'local' });
  assert.deepEqual([held.id, held.spec.transit], [transitId, { upstreamTarget: UPSTREAM }]);
  const offer = h.catalogFor(F1).body.agents.find(one => one.grant === grant);
  assert.deepEqual([offer.spec.lineage, offer.spec.isolatedRuntime.target], [[h.packetStore.nodeTag()], transitId]);
  await h.store.checkAgentParticipant({ grant, target: transitId, participant: PARTICIPANT, caller: caller(F1M, F1), create: true });
  assert.deepEqual((await h.routeOf(transitId)).route, { provider: { kind: 'gateway', gateway: GATEWAY, machine: TEST_OWNER }, target: UPSTREAM, runtime: { id: UPSTREAM_RUNTIME, author: UPSTREAM_AUTHOR } });
});

test('Core\'s transit contract: transit-route answers the upstream binding, execution-grant reuses the packet admission, and both refuse once the upstream is gone', async t => {
  const h = await setup(t);
  const { packet, grant } = await claimed(h);
  const transitId = h.packetStore.packet(packet.packetId).transitRuntimeId;
  await assert.rejects(h.routeOf(transitId), { code: 'forbidden' }, '参与者还没绑在这份授权上');
  assert.equal(await h.grantOf(transitId), null);
  await h.store.checkAgentParticipant({ grant, target: transitId, participant: PARTICIPANT, caller: caller(F1M, F1), create: true });
  const { route } = await h.routeOf(transitId);
  // Core 的校验：target 是 held.spec.transit.upstreamTarget，provider.kind 是 runtime 或 gateway。
  const [held] = await h.host.coda.list(RUNTIME, { scope: 'local' });
  assert.ok(route && typeof route === 'object' && route.target === held.spec.transit.upstreamTarget && ['runtime', 'gateway'].includes(route.provider?.kind));
  assert.deepEqual(route, { provider: { kind: 'gateway', gateway: GATEWAY, machine: TEST_OWNER }, target: UPSTREAM, runtime: { id: UPSTREAM_RUNTIME, author: UPSTREAM_AUTHOR } });
  assert.deepEqual(await h.grantOf(transitId), { id: grant, from: 0, to: packet.expiresAt, limit: Number.MAX_SAFE_INTEGER, maxInflight: 1, settlementRevision: 0, requireSettlement: true });
  assert.equal(await h.grantOf(transitId, caller(key('8'), key('9'))), null, '不是被授权的好友');
  assert.equal(await h.grantOf(GATEWAY), null, '不是本机的中转运行时');

  // 上游红包已用完（已知读数）：本层还有余额也答 upstream_unavailable 且 limit 为 0；路由也拒。
  h.targets = [borrowedTarget({ grantKind: 'packet' })];
  h.readings = [{ targetId: UPSTREAM, packet: { status: 'exhausted', remainingMicroUsd: 0 } }];
  const denied = await h.grantOf(transitId);
  assert.deepEqual([denied.limit, denied.denied, denied.requireSettlement], [0, { code: 'upstream_unavailable', message: '上游额度或授权当前不可用' }, undefined]);
  await assert.rejects(h.routeOf(transitId), { code: 'upstream_unavailable' });
  // 上游授权撤了、目标从网关目录里消失：同样。
  h.readings = [];
  h.targets = [];
  assert.equal((await h.grantOf(transitId)).denied.code, 'upstream_unavailable');
  await assert.rejects(h.routeOf(transitId), { code: 'upstream_unavailable' });
  // 本层自己的拒绝优先。
  h.clock.at = packet.expiresAt;
  assert.equal((await h.grantOf(transitId)).denied.code, 'expired');
});

test('forget on the transit runtime and the revoke outbox both go to the host\'s stopIsolated, and the runtime record is dropped once nothing is left to settle', async t => {
  const h = await setup(t);
  const { packet, grant } = await claimed(h);
  const transitId = h.packetStore.packet(packet.packetId).transitRuntimeId;
  await h.store.checkAgentParticipant({ grant, target: transitId, participant: PARTICIPANT, caller: caller(F1M, F1), create: true });
  assert.deepEqual(await h.host.call({ kind: RUNTIME, id: transitId }, 'forget', { participant: PARTICIPANT }, { caller: caller(F1M, F1) }), {});
  assert.deepEqual(h.stopped, [{ runtime: transitId, participant: PARTICIPANT }]);
  await assert.rejects(h.host.call({ kind: RUNTIME, id: transitId }, 'forget', { participant: PARTICIPANT }, { caller: caller(key('8'), key('9')) }), { code: 'forbidden' });
  await assert.rejects(h.host.call({ kind: RUNTIME, id: transitId }, 'forget', { participant: PARTICIPANT }, { caller: { machine: TEST_OWNER, plugin: 'claude' } }), { code: 'forbidden' });

  h.stopped.length = 0;
  await h.packets.self['packets.revoke']({ packet: packet.packetId });
  await h.lending.drainPackets();
  assert.deepEqual(h.stopped, [{ runtime: transitId, participant: PARTICIPANT }], '撤权清理也覆盖中转运行时');
  assert.deepEqual(h.packetStore.outbox(), []);
  await h.transit.sync();
  assert.deepEqual(await h.host.coda.list(RUNTIME, { scope: 'local' }), [], '没有在用的红包与待结算，撤掉中转运行时');
});

test('privacy cannot be widened downstream: quota-summary is refused, and packet-budget says upstream_unavailable without the upstream\'s balance or identity', async t => {
  const h = await setup(t);
  const { grant } = await claimed(h);
  await assert.rejects(h.open('quota-summary', { grant }), { code: 'forbidden' });
  const ok = await (await h.open('packet-budget', { grant })).json();
  assert.equal(ok.status, 'active');
  h.targets = [];
  const body = await (await h.open('packet-budget', { grant })).json();
  assert.deepEqual(body, { kind: 'packet_budget', grant, budgetMicroUsd: 500_000, spentMicroUsd: 0, remainingMicroUsd: 500_000, expiresAt: body.expiresAt,
    status: 'upstream_unavailable', unpricedTokens: 0, pendingAudit: false });
  assert.ok(!JSON.stringify(body).includes(UPSTREAM) && !JSON.stringify(body).includes('小王'), '不带上游的目标与身份');
  // 上游已知不可用时新领也先不给。
  h.accord.status.friends.push({ node: 'n2', scope: 'tailnet/x', author: key('2'), bound: true, machine: key('5'), certified: true });
  const packet = h.packetStore.packets()[0];
  const late = await (await h.open('packet-claim', { packet: packet.packetId }, caller(key('5'), key('2')))).json();
  assert.deepEqual([late.ok, late.code], [false, 'service_unavailable']);
});

test('the slider reads an upstream packet\'s remaining directly, and falls back with a clear reason for an ordinary or pending upstream', async t => {
  const h = await setup(t, { targets: [borrowedTarget({ grantKind: 'packet' })], readings: [{ targetId: UPSTREAM, packet: { status: 'active', remainingMicroUsd: 12_340_000, pendingAudit: false } }] });
  const estimate = input => h.packets.self['packets.estimate']({ agent: UPSTREAM, sourceKind: 'borrowed', ...input });
  const direct = await estimate();
  assert.deepEqual([direct.basis, direct.estimatedRemainingMicroUsd, direct.ceilingUsd], ['upstream_packet', 12_340_000, 20]);
  h.readings = [{ targetId: UPSTREAM, packet: { status: 'active', remainingMicroUsd: 12_340_000, pendingAudit: true } }];
  const pending = await estimate();
  assert.deepEqual([pending.basis, pending.reason], ['default', 'upstream_pending']);
  assert.match(pending.hint, /待核算/);
  h.targets = [borrowedTarget()];
  const ordinary = await estimate();
  assert.deepEqual([ordinary.basis, ordinary.reason], ['default', 'upstream_ordinary']);
  assert.match(ordinary.hint, /普通借入/);
});

test('the lending projection marks grants lent through a transit runtime as role transit, dir 2, with only the upstream target to link them', async t => {
  const h = await setup(t);
  const { grant } = await claimed(h);
  const [one] = lentOf([h.packetStore.agentRow(grant)], { agents: new Map(), roots: {} });
  assert.deepEqual(one, { authorizationId: grant, friend: F1, subject: 'rootAuthor', agent: UPSTREAM, agentId: '', title: 'Claude', role: 'transit', dir: 2, upstreamTarget: UPSTREAM });
  const written = [];
  const record = createLendingRecord({ get: async () => null, replace: async (_kind, items) => { written.push(items); } },
    { dir: null, grants: async () => h.packetStore.agentRows(), borrowed: () => [], timers: { setTimeout: () => 0, clearTimeout: () => {} } });
  await record.refresh();
  assert.deepEqual(written[0][0].status.lent.map(entry => [entry.role, entry.dir]), [['transit', 2]]);
});


const transits = h => h.host.coda.list(RUNTIME, { scope: 'local' });

test('the public name of a relayed packet is the upstream agent title: never the local label with the lender\'s device or friend name, and within 120 plain characters and 256 UTF-8 bytes', async t => {
  // 上游授权没写展示名：本机网关的 label 拼着上游设备名（agent-gateway 的「Agent 名 · 设备名」）。
  const h = await setup(t, { targets: [borrowedTarget({ label: 'Claude · 小王的 Studio' })] });
  assert.equal((await h.packets.self['packets.sources']()).sources[0].title, 'Claude · 小王的 Studio', '本机弹层照样认得借自谁');
  const packet = await forward(h);
  const answer = await (await h.open('packet-claim', { packet: packet.packetId })).json();
  await h.lending.drainPackets();
  const offer = h.catalogFor(F1).body.agents.find(one => one.grant === answer.grant);
  for (const [where, value] of [['分享码', decodePacketCode(packet.code).body], ['正本', h.packetStore.packet(packet.packetId)], ['领取应答', answer], ['目录', offer]]) {
    const text = JSON.stringify(value);
    assert.ok(!text.includes('Studio') && !text.includes('小王'), `${where}：${text}`);
  }
  assert.deepEqual([packet.agentName, answer.agentName, offer.label], ['Claude', 'Claude', 'Claude']);

  // 上游给的标题 150 个汉字、带控制与双向字符，本地 label 180 个字符：公开名称去掉那些字符，在整字处截到 256 个 UTF-8 字节以内（85 个汉字），目录照常发出。
  const long = await setup(t, { targets: [borrowedTarget({ label: '长'.repeat(180), catalog: { ...borrowedTarget().catalog, title: `\u202e${'名'.repeat(150)}\n` } })] });
  const longPacket = await forward(long);
  assert.equal(longPacket.agentName, '名'.repeat(85));
  const { grant } = await (await long.open('packet-claim', { packet: longPacket.packetId })).json();
  await long.lending.drainPackets();
  const longOffer = long.catalogFor(F1).body.agents.find(one => one.grant === grant);
  assert.ok(agentLabelOk(longOffer.label) && longOffer.label === '名'.repeat(85));
  assert.deepEqual(long.packetStore.outbox(), [], '目录发布一次就成，不会因超长反复失败');
});

test('a relayed packet that fails a check leaves no transit runtime, and sync reclaims published transit runtimes no packet refers to', async t => {
  const h = await setup(t);
  await assert.rejects(forward(h, { perShareMicroUsd: 335_000 }), { code: 'invalid_input' });
  await assert.rejects(forward(h, { days: 0 }), { code: 'invalid_input' });
  h.accord.status.certificate = null;
  await assert.rejects(forward(h), { code: 'invalid_state' }, '没有个人身份');
  assert.deepEqual(await transits(h), [], '校验不过不发布中转运行时');
  h.accord.status.certificate = { key: MK, root: ROOT, active: true };
  const packet = await forward(h);
  // 发包落盘没成、中途崩溃留下的：正本里没有红包引用它。
  const ORPHAN = '00000000-0000-4000-8000-0000000000c1';
  await h.host.coda.put({ kind: RUNTIME, key: transitKey(ORPHAN) }, { spec: { agent: 'claude-sdk', title: 'Claude', models: [], defaultModel: '', efforts: [], isolated: true,
    platform: 'darwin', transit: { upstreamTarget: ORPHAN } } });
  assert.equal((await transits(h)).length, 2);
  await h.transit.sync();
  assert.deepEqual((await transits(h)).map(one => one.id), [packet.transitRuntimeId]);
});

test('a revoke whose transit cleanup fails keeps the transit runtime until the retried cleanup succeeds', async t => {
  const h = await setup(t);
  const { packet, grant } = await claimed(h);
  await h.store.checkAgentParticipant({ grant, target: packet.transitRuntimeId, participant: PARTICIPANT, caller: caller(F1M, F1), create: true });
  h.stopFails = true;
  await h.packets.self['packets.revoke']({ packet: packet.packetId });
  await h.lending.drainPackets();
  assert.equal(h.packetStore.outbox()[0].kind, 'revoke', '清理没做成，撤权待办留着');
  await h.transit.sync();
  assert.deepEqual((await transits(h)).map(one => one.id), [packet.transitRuntimeId], '重试还要经它叫 Core 停流');
  h.stopFails = false;
  await h.lending.drainPackets();
  assert.deepEqual([h.stopped, h.packetStore.outbox()], [[{ runtime: packet.transitRuntimeId, participant: PARTICIPANT }], []]);
  await h.transit.sync();
  assert.deepEqual(await transits(h), [], '清理做完才回收');
});

test('an upstream packet past its known expiry is unavailable at once, even while its cached reading still says active', async t => {
  const h = await setup(t);
  const upstreamExpiresAt = h.clock.at + 3_600_000;
  h.targets = [borrowedTarget({ grantKind: 'packet', expiresAt: upstreamExpiresAt })];
  h.readings = [{ targetId: UPSTREAM, packet: { status: 'active', remainingMicroUsd: 9_000_000, expiresAt: upstreamExpiresAt } }];
  const { packet, grant } = await claimed(h);
  await h.store.checkAgentParticipant({ grant, target: packet.transitRuntimeId, participant: PARTICIPANT, caller: caller(F1M, F1), create: true });
  assert.equal((await h.grantOf(packet.transitRuntimeId)).limit, Number.MAX_SAFE_INTEGER);
  h.clock.at = upstreamExpiresAt;
  assert.deepEqual((await h.grantOf(packet.transitRuntimeId)).denied, { code: 'upstream_unavailable', message: '上游额度或授权当前不可用' });
  assert.equal((await (await h.open('packet-budget', { grant })).json()).status, 'upstream_unavailable');
  await assert.rejects(forward(h), { code: 'upstream_unavailable' });
  // 只有余额读数知道到期时刻（目录摘要没带）也一样。
  h.targets = [borrowedTarget({ grantKind: 'packet' })];
  assert.equal((await h.grantOf(packet.transitRuntimeId)).denied.code, 'upstream_unavailable');
  h.readings = [];
  assert.equal((await h.grantOf(packet.transitRuntimeId)).limit, Number.MAX_SAFE_INTEGER, '不知道到期时刻、也没有读数的不算不可用');
});

test('the downstream catalog keeps the upstream tiers in isolatedRuntime, while the Core runtime record stays within its schema', async t => {
  const tiers = { manual: 'default', auto: 'acceptEdits', full: 'bypassPermissions', safe: ['default'], default: 'manual' };
  const h = await setup(t, { targets: [borrowedTarget({ catalog: { ...borrowedTarget().catalog, tiers } })] });
  const { grant } = await claimed(h);
  assert.deepEqual(h.catalogFor(F1).body.agents.find(one => one.grant === grant).spec.isolatedRuntime.tiers, tiers);
  const [runtime] = await transits(h);
  assert.deepEqual(Object.keys(runtime.spec).sort(), ['agent', 'defaultModel', 'efforts', 'isolated', 'models', 'platform', 'settlementOwner', 'title', 'transit']);
});

test('a first relayed packet published while sync is listing runtimes is kept: sync rereads the record store under the same queue before reclaiming', async t => {
  const h = await setup(t);
  assert.deepEqual([h.packetStore.transitSources(), await transits(h)], [[], []]);
  const hold = h.holdList = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const syncing = h.transit.sync();
  await hold.entered.promise;
  // sync 读完正本快照（还没有这个来源）、列运行时挂着：这时首次转借发布并落盘。
  const packet = await forward(h);
  assert.deepEqual(h.packetStore.transitSources().map(one => one.transitRuntimeId), [packet.transitRuntimeId]);
  hold.release.resolve();
  await syncing;
  assert.deepEqual((await transits(h)).map(one => one.id), [packet.transitRuntimeId], '刚发布的中转运行时没被当成孤儿删掉');
});

test('a transit packet with an adjustment left pending by a failed advance refuses new rounds until it lands; a pending revoke answers revoked', async t => {
  const h = await setup(t);
  const { packet, grant } = await claimed(h);
  const transitId = h.packetStore.packet(packet.packetId).transitRuntimeId;
  await h.store.checkAgentParticipant({ grant, target: transitId, participant: PARTICIPANT, caller: caller(F1M, F1), create: true });
  h.packetStore.recordCharge({ grantId: grant, providerId: transitId, executionId: 'u1', state: 'unresolved' });
  h.advanceFails = true;
  await assert.rejects(h.settlement.adjust(grant, { kind: 'write_off', changeKey: `off:${transitId}:u1`, payload: { providerId: transitId, executionId: 'u1' } }), { code: 'peer_offline' });
  const adjusting = await h.grantOf(transitId);
  assert.deepEqual([adjusting.limit, adjusting.denied.code, adjusting.requireSettlement], [0, 'grant_adjusting', undefined]);
  await assert.rejects(h.routeOf(transitId), { code: 'grant_adjusting' });
  h.advanceFails = false;
  await h.settlement.resume();
  assert.equal((await h.grantOf(transitId)).denied, undefined, '落账清空后恢复放行');
  h.advanceFails = true;
  await assert.rejects(h.packets.self['packets.revoke']({ packet: packet.packetId }), { code: 'revoke_incomplete' });
  const revoking = await h.grantOf(transitId);
  assert.deepEqual([revoking.limit, revoking.denied.code], [0, 'revoked']);
});

test('an ordinary or pending upstream falls back to the weekly median of this machine\'s runs through that borrowed target, telling no access apart from no history', async t => {
  const h = await setup(t);
  const DAY = 86_400_000, at = h.clock.at;
  const run = (id, endedAt, input, over = {}) => ({ providerId: UPSTREAM_RUNTIME, executionId: id, authorizationId: 'up-grant', state: 'completed', startedAt: endedAt - 1000, endedAt,
    usage: { input, output: 0, served: 'mystery-model' }, ...over });
  const estimate = () => h.packets.self['packets.estimate']({ agent: UPSTREAM, sourceKind: 'borrowed' });
  // 近 4 周各周：$1.5、$4.5、$7.5（兜底费率 $15/百万输入），别的授权与 5 周前的不算。
  h.executions = () => ({ facts: [run('a', at - DAY, 100_000), run('b', at - 8 * DAY, 300_000), run('c', at - 15 * DAY, 500_000),
    run('d', at - DAY, 900_000, { authorizationId: 'other' }), run('e', at - 35 * DAY, 900_000)], more: false });
  const median = await estimate();
  assert.deepEqual([median.basis, median.reason, median.estimatedRemainingMicroUsd], ['history_median', 'upstream_ordinary', 4_500_000]);
  assert.match(median.hint, /普通借入.*中位数/);
  h.executions = () => ({ facts: [], more: false });
  const none = await estimate();
  assert.deepEqual([none.basis, none.reason, none.estimatedRemainingMicroUsd], ['default', 'no_history', 200_000_000]);
  assert.match(none.hint, /暂无可用的历史用量/);
  // 翻到页数上限还有 more：历史没读全，不算中位数也不报「暂无历史」。
  let pages = 0;
  h.executions = () => { pages++; return { facts: [run(`p${pages}`, at - DAY, 100_000)], more: true }; };
  const partial = await estimate();
  assert.deepEqual([partial.basis, partial.reason, partial.estimatedRemainingMicroUsd, pages], ['default', 'usage_incomplete', 200_000_000, 40]);
  assert.match(partial.hint, /历史记录未读全/);
  assert.doesNotMatch(partial.hint, /暂无可用的历史用量/);
  h.executions = () => { throw Object.assign(new Error('没有权限'), { code: 'forbidden' }); };
  const denied = await estimate();
  assert.deepEqual([denied.basis, denied.estimatedRemainingMicroUsd], ['default', 200_000_000]);
  assert.match(denied.hint, /未开启本机用量统计读取/);
});

// 同空间防环：A1 借给 B，B 转给与 A1 同空间的 A2。A2 自己的标记不在 B 的 lineage 里，但同空间 A1 的桥记录发布了 A1 的标记，
// A2 按本空间的标记集合判：发包、目录（定向目录与同空间 offer）、建链全按回环拒绝。
test('A1 lends to B and B relays to A2 in A1\'s space: A2 counts A1\'s tag as its space\'s and refuses the loop when issuing, in the catalogs and when routing', async t => {
  const TAG_A1 = '1a'.repeat(16);
  const h = await setup(t, { targets: [borrowedTarget({ lineage: [TAG_X] })] });
  const { packet, grant } = await claimed(h);
  const transitId = h.packetStore.packet(packet.packetId).transitRuntimeId, tag = h.packetStore.nodeTag();
  await h.store.checkAgentParticipant({ grant, target: transitId, participant: PARTICIPANT, caller: caller(F1M, F1), create: true });
  const offers = async () => (await h.host.coda.list(BRIDGE, { scope: 'local' }))[0].status;
  assert.deepEqual((await offers()).offers.find(one => one.grant === grant)?.lineage, [TAG_X, tag], '不成环时同空间 offer 照发');
  assert.equal((await offers()).nodeTag, tag, '桥记录带本机标记');
  h.space.push({ kind: BRIDGE, id: '00000000-0000-4000-8000-0000000000a1', owner: 'a1-owner', location: 'a1-owner', local: false, plugin: 'friends',
    spec: { author: key('f') }, status: { offers: [], nodeTag: TAG_A1 } });
  h.targets = [borrowedTarget({ lineage: [TAG_A1, TAG_X] })];
  assert.deepEqual(await h.lending.spaceTags(), new Set([tag, TAG_A1]));
  await assert.rejects(forward(h), { code: 'lineage_loop' }, '发包');
  assert.match((await h.packets.self['packets.sources']()).sources[0].problem, /成环/);
  assert.equal(await h.transit.catalogEntry(h.packetStore.agentRow(grant)), null, '定向目录不发');
  await h.lending.syncSpace();
  assert.equal((await offers()).offers.some(one => one.grant === grant), false, '同空间 offer 不发');
  await assert.rejects(h.routeOf(transitId), { code: 'lineage_loop' }, '建链');
});

// 同空间入口发现转借红包：B1 转发借入目标发红包，好友 C 只与同空间的 B2 互认（B1 的好友表里没有 C）。C 经 B2 领到后，
// B2 的定向目录里有这个目标（指向 B1 的中转运行时，lineage 用 B1 算好的），经 B2 读 packet-budget，经 B2 首次开轮在 B1 绑好参与者。
test('a relayed packet held on B1 is found through B2 in the same space: claimed via B2, listed in B2\'s catalog, its budget read and its first turn bound through B2', async t => {
  const b1 = await setup(t);
  b1.accord.status.friends = [];
  const packet = await forward(b1);
  const transitId = b1.packetStore.packet(packet.packetId).transitRuntimeId;
  const LENDER = 'b1-owner', B2 = 'b2-owner', B2M = key('d');
  const dir = await mkdtemp(join(tmpdir(), 'friends-transit-ingress-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const remote = entry => ({ ...entry, owner: LENDER, location: LENDER, local: false });
  const host = createMockCoda({ plugin: { id: 'friends', state: dir, protocols: manifest.contributes.protocols } });
  t.after(() => host.close());
  // B2 转交给 B1 的一跳：宿主带上 B2 这台与核过的 C 的根身份。
  const relayed = { machine: B2, plugin: 'friends', delegatedFriend: { machine: F1M, rootAuthor: F1 } };
  const forwarded = [];
  let wanted = null;
  const directed = Promise.withResolvers();
  const coda = { ...host.coda,
    get: async ref => (ref.kind === ACCORD ? { kind: ACCORD, id: 'local', owner: TEST_OWNER, local: true, spec: { author: B2M },
      status: { certificate: null, friends: [{ node: 'n1', scope: 'tailnet/x', author: F1, bound: true, machine: F1M, certified: true }] } } : host.coda.get(ref)),
    query: async () => ({ records: [], truncated: false }),
    list: async (kind, options) => (kind === AGENT ? [] : kind === RUNTIME ? (await b1.host.coda.list(kind, { scope: 'local' })).map(remote)
      : kind === BRIDGE ? [...await host.coda.list(kind, options), ...(await b1.host.coda.list(BRIDGE, { scope: 'local' })).map(remote)] : host.coda.list(kind, options)),
    watch: async (kind, listener, options) => (kind === BRIDGE ? b1.host.coda.watch(kind, event => listener({ ...event, entry: remote(event.entry) }), { scope: 'local' })
      : kind === AGENT ? { dispose() {} } : host.coda.watch(kind, listener, options)),
    openStream: async (ref, name, { search, delegateFriend }) => {
      forwarded.push([name, delegateFriend]);
      return b1.host.stream(ref, name, new Request(`http://stream${search}`), { caller: relayed });
    },
    call: async (ref, operation, input, options) => {
      if (ref.kind !== BRIDGE || ref.id !== b1.bridge.id) return host.coda.call(ref, operation, input);
      forwarded.push([operation, options?.delegateFriend]);
      return b1.host.call(ref, operation, input, { caller: relayed });
    } };
  const ingressPackets = openPacketStore(dir);
  t.after(() => ingressPackets.close());
  const ingress = createLending(coda, { runtimeGateway: () => GATEWAY, store: createRpcStore(dir), packets: ingressPackets, platform: 'darwin',
    signRpc: async record => {
      if (record.kind === KIND_AGENT_TARGETS && record.id === agentTargetsId('rootAuthor', F1) && record.body.agents.some(one => one.grant === wanted)) directed.resolve(structuredClone(record));
    }, retractRpc: async () => {}, onError: () => {}, timers: { setInterval: () => 1, clearInterval: () => {} } });
  t.after(() => ingress.stop());
  await ingress.start();
  const [ingressBridge] = await host.coda.list(BRIDGE, { scope: 'local' });
  const friend = { caller: { friend: { machine: F1M, channel: 'node:n1', scope: 'tailnet/x' } } };

  // C 经 B2 领：B2 按签名体里的正本机单跳交给 B1。
  const body = await (await host.stream({ kind: BRIDGE, id: ingressBridge.id }, 'packet-claim',
    new Request(`http://stream?packet=${packet.packetId}&issuer=${encodeURIComponent(MK)}`), friend)).json();
  assert.equal(body.ok, true, JSON.stringify(body));
  const { grant } = body;
  wanted = grant;
  await b1.lending.drainPackets();
  const [holder] = await b1.host.coda.list(BRIDGE, { scope: 'local' });
  assert.deepEqual(holder.status.offers.find(one => one.grant === grant), { transit: true, agent: UPSTREAM, grant, runtime: transitId, subject: { kind: 'rootAuthor', key: F1 },
    label: 'Claude', grantKind: 'packet', expiresAt: packet.expiresAt, lineage: [TAG_A, b1.packetStore.nodeTag()] });
  assert.equal(holder.status.nodeTag, b1.packetStore.nodeTag());

  // B2 的定向目录里有这个目标：指向 B1 的中转运行时，lineage 保留 B1 算好的。
  const late = new Promise((_, reject) => setTimeout(() => reject(new Error('B2 没发出带这份红包的定向目录')), 2_000).unref());
  const catalog = await Promise.race([directed.promise, late]);
  assert.deepEqual(catalog.body.agents.find(one => one.grant === grant), { grant, agent: UPSTREAM, label: 'Claude',
    spec: { plugin: 'claude', agent: 'claude-sdk', title: 'Claude', friendMcp: true, isolatedOnly: true, delegatedRuntime: true, grantKind: 'packet',
      packetExpiresAt: packet.expiresAt, lender: { author: MK, name: LENDER }, lineage: [TAG_A, b1.packetStore.nodeTag()],
      isolatedRuntime: { v: 1, target: transitId, agent: 'claude-sdk', title: 'Claude', models: [{ id: 'opus' }], defaultModel: 'opus', efforts: [], isolated: true } } });

  // 经 B2 读余额：单跳交给 B1。
  const budget = await (await host.stream({ kind: BRIDGE, id: ingressBridge.id }, 'packet-budget', new Request(`http://stream?grant=${grant}`), friend)).json();
  assert.deepEqual(budget, { kind: 'packet_budget', grant, budgetMicroUsd: 500_000, spentMicroUsd: 0, remainingMicroUsd: 500_000, expiresAt: packet.expiresAt,
    status: 'active', unpricedTokens: 0, pendingAudit: false });

  // 首次开轮：B2 调 B1 的 bind-participant 绑在中转运行时上，B1 的 transit-route 与执行授权随即认这个参与者。
  const route = await ingress.gatewayRoute({ stream: 'runtime-out', renew: false, caller: { friend: { machine: F1M, rootAuthor: F1 } },
    input: { target: targetId(MK, `${grant}\0${transitId}`), participant: PARTICIPANT, connection: '22222222-2222-4222-8222-222222222222' } });
  assert.deepEqual([route?.runtime, route?.delegate], [{ id: transitId, owner: LENDER }, LENDER]);
  assert.deepEqual(forwarded.map(([name]) => name), ['packet-claim', 'packet-budget', 'bind-participant']);
  assert.deepEqual((await b1.routeOf(transitId)).route.runtime, { id: UPSTREAM_RUNTIME, author: UPSTREAM_AUTHOR });
  assert.equal((await b1.grantOf(transitId)).limit, Number.MAX_SAFE_INTEGER);
});

// 发包、首领之后，同空间 A1 的桥记录（带 A1 标记）才同步到 A2：上游 lineage 此刻对本空间成环。新领取不给（不扣份），
// 已领的照样幂等查回原来那份，余额状态不再是 active。
test('a relayed packet whose upstream lineage loops back into the space only after it was issued refuses new claims without taking a share, still returns the share already claimed, and reports its budget unavailable', async t => {
  const TAG_A1 = '1a'.repeat(16), F2 = key('2'), F2M = key('5');
  const h = await setup(t, { targets: [borrowedTarget({ lineage: [TAG_A1, TAG_X] })] });
  h.accord.status.friends.push({ node: 'n2', scope: 'tailnet/x', author: F2, bound: true, machine: F2M, certified: true });
  const { packet, grant } = await claimed(h);
  h.space.push({ kind: BRIDGE, id: '00000000-0000-4000-8000-0000000000a1', owner: 'a1-owner', location: 'a1-owner', local: false, plugin: 'friends',
    spec: { author: key('f') }, status: { offers: [], nodeTag: TAG_A1 } });
  const left = h.packetStore.packet(packet.packetId).remainingShares;
  const refused = await (await h.open('packet-claim', { packet: packet.packetId }, caller(F2M, F2))).json();
  assert.deepEqual([refused.ok, refused.code], [false, 'service_unavailable']);
  assert.match(refused.message, /成环/);
  assert.equal(h.packetStore.packet(packet.packetId).remainingShares, left, '没扣份');
  const again = await (await h.open('packet-claim', { packet: packet.packetId })).json();
  assert.deepEqual([again.ok, again.created, again.grant], [true, false, grant], '已领的幂等查回');
  const budget = await (await h.open('packet-budget', { grant })).json();
  assert.equal(budget.status, 'upstream_unavailable');
});

test('a linked transit participant whose upstream lineage later loops into the space is refused its next round by execution-grant alone, without transit-route', async t => {
  const TAG_A1 = '1a'.repeat(16);
  const h = await setup(t, { targets: [borrowedTarget({ lineage: [TAG_A1, TAG_X] })] });
  const { packet, grant } = await claimed(h);
  const transitId = h.packetStore.packet(packet.packetId).transitRuntimeId;
  await h.store.checkAgentParticipant({ grant, target: transitId, participant: PARTICIPANT, caller: caller(F1M, F1), create: true });
  await h.routeOf(transitId);
  assert.equal((await h.grantOf(transitId)).limit, Number.MAX_SAFE_INTEGER, '建链后先能开轮');
  // 同空间别台的成环标记晚到：Core 复用持久路由、不再调 transit-route，只问 execution-grant。
  h.space.push({ kind: BRIDGE, id: '00000000-0000-4000-8000-0000000000a1', owner: 'a1-owner', location: 'a1-owner', local: false, plugin: 'friends',
    spec: { author: key('f') }, status: { offers: [], nodeTag: TAG_A1 } });
  const denied = await h.grantOf(transitId);
  assert.deepEqual([denied.limit, denied.denied?.code, denied.requireSettlement], [0, 'lineage_loop', undefined]);
});

test('a borrowed source falling back to the default limit offers a $200 slider ceiling, the same as its hint', async t => {
  const h = await setup(t);
  h.executions = () => ({ facts: [], more: false });
  const result = await h.packets.self['packets.estimate']({ agent: UPSTREAM, sourceKind: 'borrowed' });
  assert.deepEqual([result.basis, result.estimatedRemainingMicroUsd, result.ceilingUsd], ['default', 200_000_000, 200]);
  assert.match(result.hint, /默认上限 \$200\.00/);
});

test('transit mirrors upstream metadata into the local runtime and downstream signed directory', async t => {
  const capabilities = { isolation: 'app-sealed', mcpReload: 'cold-reload', systemPrompt: true,
    modalities: { imageInput: true, imageToolResult: true }, residualMetaTools: [] };
  const readiness = { installed: true, published: true, credentials: { state: 'ready' }, catalog: { state: 'ready' } };
  const target = borrowedTarget();
  Object.assign(target.catalog, { capabilities, readiness });
  const h = await setup(t, { targets: [target] });
  const { grant } = await claimed(h);
  const [{ spec }] = await transits(h);
  const downstream = h.catalogFor(F1).body.agents.find(row => row.grant === grant).spec;
  for (const record of [spec, downstream]) {
    assert.deepEqual(record.capabilities, capabilities);
    assert.deepEqual(record.readiness, readiness);
  }
  assert.equal(downstream.isolatedRuntime.capabilities, undefined);
  target.catalog.readiness = { ...readiness, credentials: { state: 'missing' } };
  await h.transit.sync();
  assert.deepEqual((await transits(h))[0].spec.readiness, target.catalog.readiness);
});
