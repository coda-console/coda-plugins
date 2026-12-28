// gatewayRoute 精准复核契约：首跳建目标提示后，本机与跨机复核定向读取实时记录且不触发全表 coda.list / listAgentGrants；
// 撤权、删 Agent、下架、解绑立即拒，缺失或迁移回退全表并更新提示，非受授人探测与绑定失败不污染索引。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TEST_OWNER, createMockCoda } from '../../helpers/mock-coda.mjs';
import { AGENT, BRIDGE, RUNTIME, createLending } from '../../../plugins/friends/lib/agent-lending.mjs';
import { openPacketStore } from '../../../plugins/friends/lib/packet-store.mjs';
import { KIND_AGENT_TARGETS, agentTargetsId, targetId } from '../../../plugins/friends/lib/rpc-format.mjs';
import { createRpcStore } from '../../../plugins/friends/lib/rpc-store.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/friends/package.json', import.meta.url), 'utf8'));
const ACCORD = 'coda/accord@1', AGY_RUNTIME = 'antigravity/friend-runtime@1';
const key = c => `ed25519:${c.repeat(64)}`;
const MK = key('c'), REMOTE_MK = key('d'), F1 = key('1'), F2 = key('2'), F1M = key('4'), F2M = key('5');
const REMOTE_OWNER = 'holder-owner';
const AGY_A = '00000000-0000-4000-8000-0100000000a1', AGY_B = '00000000-0000-4000-8000-0100000000a2';
const RT_A = '00000000-0000-4000-8000-0200000000a1', RT_B = '00000000-0000-4000-8000-0200000000a2';
const REMOTE_AGENT = '00000000-0000-4000-8000-030000000001', REMOTE_RT = '00000000-0000-4000-8000-030000000002';
const REMOTE_TRANSIT_UP = '00000000-0000-4000-8000-030000000003', REMOTE_TRANSIT_RT = '00000000-0000-4000-8000-030000000004';
const REMOTE_BRIDGE_1 = '00000000-0000-4000-8000-040000000001', REMOTE_BRIDGE_2 = '00000000-0000-4000-8000-040000000002';
const REMOTE_GRANT = '00000000-0000-4000-8000-050000000001', REMOTE_TRANSIT_GRANT = '00000000-0000-4000-8000-050000000002';
const GATEWAY = '00000000-0000-4000-8000-060000000001';
const uuid = n => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const fail = (code, message) => Object.assign(new Error(message), { code, effects: 'none' });
const agySpec = title => ({ agent: 'antigravity', title, plugin: 'antigravity', defaultModel: 'gemini', models: [{ id: 'gemini', name: 'Gemini', efforts: [], options: [] }], modes: [{ id: 'default' }], tiers: null });
const agentRec = (id, owner, local, title) => ({ kind: AGENT, id, owner, location: local ? 'local' : owner, plugin: 'coda', local, spec: agySpec(title), status: {}, version: '1' });
const runtimeRec = (id, owner, local, nativeAgent, extra = {}) => ({
  kind: RUNTIME, id, owner, location: local ? 'local' : owner, plugin: 'antigravity', local,
  spec: { nativeAgent, agent: 'antigravity', title: 'Isolated', models: [], defaultModel: '', efforts: [], isolated: true, settlementOwner: 'friends', ...extra },
  status: {}, version: '1',
});
const transitRuntimeRec = (id, owner, upstreamTarget) => ({
  kind: RUNTIME, id, owner, location: owner, plugin: 'friends', local: false,
  spec: { agent: 'claude-sdk', title: 'Claude', models: [], defaultModel: '', efforts: [], isolated: true, platform: 'darwin', transit: { upstreamTarget } },
  status: {}, version: '1',
});
const remoteBridgeRec = (id, offers) => ({
  kind: BRIDGE, id, owner: REMOTE_OWNER, location: REMOTE_OWNER, plugin: 'friends', local: false,
  spec: { author: REMOTE_MK }, status: { offers, idempotentRequests: true }, version: '1',
});

async function setup(t, { dir, withPackets = false } = {}) {
  if (!dir) {
    dir = await mkdtemp(join(tmpdir(), 'friends-route-recheck-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
  }
  const accord = {
    friends: [
      { node: 'n1', author: F1, bound: true, machine: F1M, certified: true },
      { node: 'n2', author: F2, bound: true, machine: F2M, certified: true },
    ],
    error: null,
    listeners: new Set(),
  };
  const accordEntry = () => ({ kind: ACCORD, id: 'local', owner: TEST_OWNER, local: true, spec: { author: MK }, status: { friends: structuredClone(accord.friends), certificate: null } });
  const space = new Map([
    [`${AGENT}:${AGY_A}`, agentRec(AGY_A, TEST_OWNER, true, 'Agy A')],
    [`${AGENT}:${AGY_B}`, agentRec(AGY_B, TEST_OWNER, true, 'Agy B')],
    [`${RUNTIME}:${RT_A}`, runtimeRec(RT_A, TEST_OWNER, true, AGY_A)],
    [`${RUNTIME}:${RT_B}`, runtimeRec(RT_B, TEST_OWNER, true, AGY_B)],
    [`${AGENT}:${REMOTE_AGENT}`, agentRec(REMOTE_AGENT, REMOTE_OWNER, false, 'Remote Agy')],
    [`${RUNTIME}:${REMOTE_RT}`, runtimeRec(REMOTE_RT, REMOTE_OWNER, false, REMOTE_AGENT)],
    [`${RUNTIME}:${REMOTE_TRANSIT_RT}`, transitRuntimeRec(REMOTE_TRANSIT_RT, REMOTE_OWNER, REMOTE_TRANSIT_UP)],
    [`${BRIDGE}:${REMOTE_BRIDGE_1}`, remoteBridgeRec(REMOTE_BRIDGE_1, [
      { grant: REMOTE_GRANT, agent: REMOTE_AGENT, runtime: REMOTE_RT, subject: { kind: 'rootAuthor', key: F1 }, label: 'Remote Native' },
      { transit: true, grant: REMOTE_TRANSIT_GRANT, agent: REMOTE_TRANSIT_UP, runtime: REMOTE_TRANSIT_RT, subject: { kind: 'rootAuthor', key: F1 }, label: 'Remote Transit', grantKind: 'packet', expiresAt: 9e12 },
    ])],
  ]);
  const counts = { list: 0, get: 0, listAgentGrants: 0, binds: [] };
  const bindControl = { error: null, hook: null };
  const getDisabled = new Set();
  const host = createMockCoda({ plugin: { id: 'friends', state: dir, protocols: manifest.contributes.protocols } });
  const packets = withPackets ? openPacketStore(dir) : null;
  if (packets) t.after(() => packets.close());
  const rawStore = createRpcStore(dir, packets ? { extraAgentGrant: id => packets.agentRow(id) } : undefined);
  const store = {
    ...rawStore,
    listAgentGrants: (...args) => { counts.listAgentGrants++; return rawStore.listAgentGrants(...args); },
  };
  const coda = {
    ...host.coda,
    list: async (kind, options) => {
      counts.list++;
      if (kind === AGY_RUNTIME) return [{ kind, id: 'agy-native', local: true, plugin: 'antigravity' }];
      const extra = [...space.values()].filter(one => one.kind === kind && (options?.scope !== 'local' || one.local === true));
      if (kind === BRIDGE) return [...await host.coda.list(kind, options), ...extra];
      return structuredClone(extra);
    },
    get: async ref => {
      counts.get++;
      if (ref.kind === ACCORD) {
        if (accord.error) throw accord.error;
        return accordEntry();
      }
      if (getDisabled.has(ref.kind)) throw fail('not_found', `mock not_found ${ref.kind}/${ref.id}`);
      const hit = space.get(`${ref.kind}:${ref.id}`);
      if (hit) return structuredClone(hit);
      return host.coda.get(ref);
    },
    query: async () => ({ records: [], truncated: false }),
    call: async (ref, operation, input, options) => {
      if (ref.kind === ACCORD) return { author: MK, kind: input.kind, id: input.id, version: 1, audience: input.audience };
      if (ref.kind === BRIDGE && operation === 'bind-participant') {
        counts.binds.push({ bridge: ref.id, ...input, delegateFriend: options?.delegateFriend });
        if (bindControl.hook) await bindControl.hook(ref, input);
        if (bindControl.error) throw bindControl.error;
        return {};
      }
      if (ref.kind === AGY_RUNTIME && operation === 'forget') return {};
      return host.coda.call(ref, operation, input, options);
    },
    watch: async (kind, listener, options) => (kind === AGENT ? { dispose() {} } : host.coda.watch(kind, listener, options)),
  };
  const onAccord = fn => { accord.listeners.add(fn); return { dispose: () => accord.listeners.delete(fn) }; };
  const retractWaiters = new Map();
  const retractRpc = async record => {
    const key = `${record.kind}:${record.id}`;
    retractWaiters.get(key)?.resolve();
    retractWaiters.delete(key);
  };
  const lending = createLending(coda, {
    store, packets, runtimeGateway: () => GATEWAY, platform: 'darwin',
    signRpc: async () => {}, retractRpc, onAccord,
    onError: () => {}, timers: { setInterval: () => 1, clearInterval: () => {} },
  });
  t.after(async () => { lending.stop(); await host.close(); });
  await lending.start();
  const reset = () => { counts.list = 0; counts.get = 0; counts.listAgentGrants = 0; counts.binds.length = 0; };
  const unbindMachine = async machine => {
    const key = `${KIND_AGENT_TARGETS}:${agentTargetsId('machine', machine)}`;
    const retracted = Promise.withResolvers();
    retractWaiters.set(key, retracted);
    accord.friends = structuredClone(accord.friends.filter(one => one.machine !== machine));
    for (const fn of accord.listeners) fn({ type: 'MODIFIED', id: 'local', entry: accordEntry() });
    await retracted.promise;
    await new Promise(resolve => setImmediate(resolve));
    await lending.syncSpace();
  };
  const route = ({ target, participant = uuid(1), connection = uuid(2), stream = 'runtime-out', renew = false, machine = F1M, rootAuthor = F1 }) =>
    lending.gatewayRoute({ stream, renew, caller: { friend: { machine, ...(rootAuthor ? { rootAuthor } : {}) } },
      input: { target, ...(participant ? { participant } : {}), ...(connection ? { connection } : {}) } });
  return { dir, host, store, packets, lending, space, counts, bindControl, getDisabled, accord, reset, unbindMachine, route };
}

test('1/2/4 concurrent connections recheck local, remote native and remote transit targets with zero coda.list and listAgentGrants, while new sessions still bind', async t => {
  const h = await setup(t);
  const gA = (await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: AGY_A })).grant;
  const gB = (await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: AGY_B })).grant;
  const tLocalA = targetId(MK, `${gA}\0${RT_A}`);
  const tLocalB = targetId(MK, `${gB}\0${RT_B}`);
  const tRemote = targetId(REMOTE_MK, `${REMOTE_GRANT}\0${REMOTE_RT}`);
  const tTransit = targetId(REMOTE_MK, `${REMOTE_TRANSIT_GRANT}\0${REMOTE_TRANSIT_RT}`);

  // 首跳建提示：本机两份授权 + 远端原生 + 远端转借。
  assert.equal((await h.route({ target: tLocalA, participant: uuid(10), connection: uuid(11) })).runtime.id, RT_A);
  assert.equal((await h.route({ target: tLocalB, participant: uuid(12), connection: uuid(13) })).runtime.id, RT_B);
  assert.equal((await h.route({ target: tRemote, participant: uuid(14), connection: uuid(15) })).runtime.id, REMOTE_RT);
  assert.equal((await h.route({ target: tTransit, participant: uuid(16), connection: uuid(17) })).runtime.id, REMOTE_TRANSIT_RT);
  assert.equal(h.counts.binds.length, 2);

  // 1 / 2 / 4 并发独立连接复核（覆盖 runtime-in 与 runtime-out renew: true）：零全表扫描。
  const targets = [
    [tLocalA, uuid(10), RT_A],
    [tLocalB, uuid(12), RT_B],
    [tRemote, uuid(14), REMOTE_RT],
    [tTransit, uuid(16), REMOTE_TRANSIT_RT],
  ];
  for (const n of [1, 2, 4]) {
    h.reset();
    const calls = [];
    for (let i = 0; i < n; i++) {
      const [target, participant] = targets[i];
      calls.push(
        h.route({ target, participant, connection: uuid(100 + i), stream: 'runtime-out', renew: true }),
        h.route({ target, participant: null, connection: uuid(200 + i), stream: 'runtime-in', renew: false }),
      );
    }
    const results = await Promise.all(calls);
    for (let i = 0; i < n; i++) {
      assert.equal(results[i * 2]?.runtime.id, targets[i][2]);
      assert.equal(results[i * 2 + 1]?.runtime.id, targets[i][2]);
    }
    assert.deepEqual([h.counts.list, h.counts.listAgentGrants, h.counts.binds.length], [0, 0, 0], `${n} 并发复核不应触碰全表`);
  }

  // 同目标新会话（renew: false，新 participant）仍走提示但必须调 bind-participant。
  h.reset();
  const fresh = await h.route({ target: tRemote, participant: uuid(300), connection: uuid(301), stream: 'runtime-out', renew: false });
  assert.equal(fresh?.runtime.id, REMOTE_RT);
  assert.deepEqual([h.counts.list, h.counts.listAgentGrants, h.counts.binds.length], [0, 0, 1]);
  assert.equal(h.counts.binds[0].participant, uuid(300));
});

test('local revoke, packet revoke, local agent removal and remote offer withdrawal immediately refuse with zero coda.list; restored remote offer is rediscovered', async t => {
  const h = await setup(t, { withPackets: true });
  const gA = (await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: AGY_A })).grant;
  const gB = (await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: AGY_B })).grant;
  const nowAt = Date.now();
  const packet = h.packets.createPacket({
    packetId: uuid(400), issuerRoot: MK, issuerMachine: MK, sourceId: AGY_A, agentName: 'Agy A',
    perShareMicroUsd: 500_000, shares: 1, issuedAt: nowAt, expiresAt: nowAt + 86_400_000, code: 'code-1',
  });
  const gPkt = h.packets.claim({ packetId: packet.packetId, rootAuthor: F1, granteeMachine: F1M, providerId: RT_A }).grant.grantId;

  const tA = targetId(MK, `${gA}\0${RT_A}`);
  const tB = targetId(MK, `${gB}\0${RT_B}`);
  const tPkt = targetId(MK, `${gPkt}\0${RT_A}`);
  const tRemote = targetId(REMOTE_MK, `${REMOTE_GRANT}\0${REMOTE_RT}`);
  for (const [target, p] of [[tA, uuid(401)], [tB, uuid(402)], [tPkt, uuid(403)], [tRemote, uuid(404)]]) {
    assert.ok(await h.route({ target, participant: p, connection: uuid(410) }));
  }

  // 本机普通授权撤销。
  await h.lending.self['agents.revoke']({ grant: gA });
  h.reset();
  assert.equal(await h.route({ target: tA, participant: uuid(401), renew: true }), null);
  assert.deepEqual([h.counts.list, h.counts.listAgentGrants], [0, 0]);

  // 本机红包收回。
  h.packets.revokePacket(packet.packetId);
  h.packets.applyAdjustment({ grantId: gPkt, changeKey: `revoke:${packet.packetId}`, revision: 1 });
  h.reset();
  assert.equal(await h.route({ target: tPkt, participant: uuid(403), renew: true }), null);
  assert.deepEqual([h.counts.list, h.counts.listAgentGrants], [0, 0]);

  // 本机 Agent 记录删除。
  h.space.delete(`${AGENT}:${AGY_B}`);
  h.reset();
  assert.equal(await h.route({ target: tB, participant: uuid(402), renew: true }), null);
  assert.deepEqual([h.counts.list, h.counts.listAgentGrants], [0, 0]);

  // 远端桥下架该 offer：立即拒且零 list，同时删除提示；恢复发布后可重新发现并重新命中提示。
  const bridge = h.space.get(`${BRIDGE}:${REMOTE_BRIDGE_1}`);
  const removedOffer = bridge.status.offers.shift();
  h.reset();
  assert.equal(await h.route({ target: tRemote, participant: uuid(404), renew: true }), null);
  assert.equal(h.counts.list, 0);

  bridge.status.offers.unshift(removedOffer);
  assert.equal((await h.route({ target: tRemote, participant: uuid(404), renew: true }))?.runtime.id, REMOTE_RT);
  h.reset();
  assert.equal((await h.route({ target: tRemote, participant: uuid(404), renew: true }))?.runtime.id, REMOTE_RT);
  assert.equal(h.counts.list, 0);
});

test('friend unbind, non-grantee probes, failed bind-participant and Accord errors preserve all security and error boundaries', async t => {
  const h = await setup(t);
  const legacy = (await h.store.addAgentGrant({ holder: { machine: MK }, subject: { kind: 'machine', key: F1M }, label: 'Legacy', agent: AGY_A, createdAt: 1 })).entry.id;
  const tLegacy = targetId(MK, `${legacy}\0${RT_A}`);
  const tRemote = targetId(REMOTE_MK, `${REMOTE_GRANT}\0${REMOTE_RT}`);
  const tTransit = targetId(REMOTE_MK, `${REMOTE_TRANSIT_GRANT}\0${REMOTE_TRANSIT_RT}`);

  // 首次 bind-participant 失败（forbidden）不写入提示，下次仍完整查找并重新绑定。
  h.bindControl.error = fail('forbidden', '拒绝绑定');
  assert.equal(await h.route({ target: tTransit, participant: uuid(501), renew: false }), null);
  h.bindControl.error = null;
  h.reset();
  assert.equal((await h.route({ target: tTransit, participant: uuid(501), renew: false }))?.runtime.id, REMOTE_TRANSIT_RT);
  assert.ok(h.counts.list > 0, '失败未建提示，故成功首跳走完整查找');
  assert.equal(h.counts.binds.length, 1);

  assert.ok(await h.route({ target: tLegacy, participant: uuid(502), rootAuthor: null }));
  assert.ok(await h.route({ target: tRemote, participant: uuid(503) }));

  // 非受授人探测与无根身份探测：直接拒、不触碰全表、不删或挤掉有效提示。
  h.reset();
  assert.equal(await h.route({ target: tLegacy, participant: uuid(502), machine: F2M, rootAuthor: F2, renew: true }), null);
  assert.equal(await h.route({ target: tRemote, participant: uuid(503), machine: F2M, rootAuthor: F2, renew: true }), null);
  assert.equal(await h.route({ target: tRemote, participant: uuid(503), machine: F1M, rootAuthor: null, renew: true }), null);
  assert.deepEqual([h.counts.list, h.counts.listAgentGrants], [0, 0]);
  // 合法受授人紧接着仍命中提示。
  assert.equal((await h.route({ target: tRemote, participant: uuid(503), renew: true }))?.runtime.id, REMOTE_RT);
  assert.equal(h.counts.list, 0);

  // Accord 读异常仍抛 service_unavailable（绝不因命中提示而放行或答 null）。
  for (const code of ['service_unavailable', 'timeout', 'forbidden']) {
    h.accord.error = fail(code, 'Accord 读失败');
    await assert.rejects(h.route({ target: tRemote, participant: uuid(503), renew: true }), { code: 'service_unavailable', effects: 'none' });
  }
  h.accord.error = null;

  // 好友解绑触发单机授权撤权，等后台撤权与目录/空间清理完成后，下一帧立即答 null 且零全表查询。
  await h.unbindMachine(F1M);
  h.reset();
  assert.equal(await h.route({ target: tLegacy, participant: uuid(502), rootAuthor: null, renew: true }), null);
  assert.deepEqual([h.counts.list, h.counts.listAgentGrants], [0, 0]);
});

test('remote bridge migration, get not_found fallback, concurrent bind-participant safety and cold-start restart all recover cleanly', async t => {
  const h = await setup(t);
  const gA = (await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: AGY_A })).grant;
  const tLocal = targetId(MK, `${gA}\0${RT_A}`);
  const tRemote = targetId(REMOTE_MK, `${REMOTE_GRANT}\0${REMOTE_RT}`);
  assert.ok(await h.route({ target: tLocal, participant: uuid(601) }));
  assert.ok(await h.route({ target: tRemote, participant: uuid(602) }));

  // RUNTIME get 返回 not_found（兼容仅 mock list 的环境）时自动回退完整查找并成功。
  h.getDisabled.add(RUNTIME);
  h.reset();
  assert.equal((await h.route({ target: tLocal, participant: uuid(601), renew: true }))?.runtime.id, RT_A);
  assert.equal((await h.route({ target: tRemote, participant: uuid(602), renew: true }))?.runtime.id, REMOTE_RT);
  assert.ok(h.counts.list > 0);
  h.getDisabled.delete(RUNTIME);

  // 并发 bind-participant 期间远端桥从 REMOTE_BRIDGE_1 迁移到 REMOTE_BRIDGE_2：旧回包不得覆盖新桥提示。
  assert.ok(await h.route({ target: tRemote, participant: uuid(602), renew: true }));
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  h.bindControl.hook = async ref => {
    if (ref.id !== REMOTE_BRIDGE_1) return;
    entered.resolve();
    await release.promise;
  };
  const slowBind = h.route({ target: tRemote, participant: uuid(603), renew: false });
  await entered.promise;
  const oldOffers = h.space.get(`${BRIDGE}:${REMOTE_BRIDGE_1}`).status.offers;
  h.space.delete(`${BRIDGE}:${REMOTE_BRIDGE_1}`);
  h.space.set(`${BRIDGE}:${REMOTE_BRIDGE_2}`, remoteBridgeRec(REMOTE_BRIDGE_2, oldOffers));
  assert.equal((await h.route({ target: tRemote, participant: uuid(602), renew: true }))?.runtime.id, REMOTE_RT);
  release.resolve();
  assert.equal((await slowBind)?.runtime.id, REMOTE_RT);
  h.bindControl.hook = null;
  // 迁移后提示已指向 REMOTE_BRIDGE_2，后续复核零 coda.list 且新会话绑定到 REMOTE_BRIDGE_2。
  h.reset();
  assert.equal((await h.route({ target: tRemote, participant: uuid(602), renew: true }))?.runtime.id, REMOTE_RT);
  assert.equal(h.counts.list, 0);
  assert.equal((await h.route({ target: tRemote, participant: uuid(604), renew: false }))?.runtime.id, REMOTE_RT);
  assert.deepEqual([h.counts.list, h.counts.binds.map(one => one.bridge)], [0, [REMOTE_BRIDGE_2]]);

  // 插件重启冷启动：从同一状态目录重建实例后照常路由并重新建提示。
  h.lending.stop();
  const restarted = await setup(t, { dir: h.dir });
  assert.equal((await restarted.route({ target: tLocal, participant: uuid(601), renew: true }))?.runtime.id, RT_A);
  restarted.reset();
  assert.equal((await restarted.route({ target: tLocal, participant: uuid(601), renew: true }))?.runtime.id, RT_A);
  assert.deepEqual([restarted.counts.list, restarted.counts.listAgentGrants], [0, 0]);
});
