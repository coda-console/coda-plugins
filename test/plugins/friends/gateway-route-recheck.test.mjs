// 网关路由复核优化：首次连接完整校验并建立目标到记录 ID 的有界索引，后续复核只按索引定向读取实时记录，
// 不缓存权限、不做负缓存。覆盖本机多授权、跨机原生/转借 offer、1/2/4 并发会话、撤权与解绑即时生效、
// 非受授方探测不污染索引、Accord 异常透传、重启冷启动与跨机记录迁移回退。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TEST_OWNER, createMockCoda } from '../../helpers/mock-coda.mjs';
import { AGENT, BRIDGE, RUNTIME, createLending } from '../../../plugins/friends/lib/agent-lending.mjs';
import { openPacketStore } from '../../../plugins/friends/lib/packet-store.mjs';
import { targetId } from '../../../plugins/friends/lib/rpc-format.mjs';
import { createRpcStore } from '../../../plugins/friends/lib/rpc-store.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/friends/package.json', import.meta.url), 'utf8'));
const ACCORD = 'coda/accord@1';
const key = c => `ed25519:${c.repeat(64)}`;

const INGRESS_MK = key('a');
const HOLDER_MK = key('b');
const HOLDER_OWNER = 'holder-machine';
const F1 = key('1'), F1M = key('4');
const F2 = key('2'), F2M = key('5');
const LOCAL_AGENT = '00000000-0000-4000-8000-020000000001';
const LOCAL_AGENT_2 = '00000000-0000-4000-8000-020000000002';
const LOCAL_RUNTIME = '00000000-0000-4000-8000-020000000011';
const LOCAL_RUNTIME_2 = '00000000-0000-4000-8000-020000000012';
const LOCAL_TRANSIT_UPSTREAM = '00000000-0000-4000-8000-020000000019';
const LOCAL_TRANSIT_RUNTIME = '00000000-0000-4000-8000-020000000020';
const REMOTE_AGENT = '00000000-0000-4000-8000-020000000021';
const REMOTE_RUNTIME = '00000000-0000-4000-8000-020000000022';
const REMOTE_GRANT = '00000000-0000-4000-8000-020000000023';
const REMOTE_BRIDGE_1 = '00000000-0000-4000-8000-020000000024';
const REMOTE_BRIDGE_2 = '00000000-0000-4000-8000-020000000025';
const TRANSIT_UPSTREAM = '00000000-0000-4000-8000-020000000031';
const TRANSIT_RUNTIME = '00000000-0000-4000-8000-020000000032';
const TRANSIT_GRANT = '00000000-0000-4000-8000-020000000033';
const GATEWAY_ID = '00000000-0000-4000-8000-020000000099';
const PARTICIPANT_1 = '11111111-1111-4111-8111-111111111111';
const PARTICIPANT_2 = '22222222-2222-4222-8222-222222222222';
const CONNECTION_1 = '33333333-3333-4333-8333-333333333333';
const CONNECTION_2 = '44444444-4444-4444-8444-444444444444';

const fail = (code, message, effects = 'none') => Object.assign(new Error(message), { code, effects });
const until = async (check, what = '条件') => {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`等不到：${what}`);
};

const agySpec = (title = 'Antigravity') => ({
  agent: 'antigravity', title, plugin: 'antigravity', defaultModel: 'gemini',
  models: [{ id: 'gemini', name: 'Gemini', efforts: [], options: [] }], modes: [{ id: 'default' }], tiers: null,
});
const claudeSpec = (title = 'Claude') => ({
  agent: 'claude-sdk', title, plugin: 'claude', defaultModel: 'opus',
  models: [{ id: 'opus', name: 'Opus', efforts: [], options: [] }], modes: [{ id: 'default' }], tiers: null,
});

const localAgentRecord = (id, spec) => ({
  kind: AGENT, id, owner: TEST_OWNER, location: 'local', plugin: 'coda', local: true, spec, status: {}, version: '1',
});
const remoteAgentRecord = (id, spec, owner = HOLDER_OWNER) => ({
  kind: AGENT, id, owner, location: owner, plugin: 'coda', local: false, spec, status: {}, version: '1',
});
const runtimeRecord = ({ id, owner = TEST_OWNER, local = owner === TEST_OWNER, plugin = 'antigravity', agent = 'antigravity', nativeAgent, transit } = {}) => ({
  kind: RUNTIME, id, owner, local, plugin,
  spec: {
    agent, title: 'Isolated', models: [{ id: 'm1' }], defaultModel: 'm1', efforts: [], isolated: true,
    ...(nativeAgent ? { nativeAgent } : {}),
    ...(transit ? { transit } : {}),
  },
  status: {},
});
const remoteBridgeRecord = ({ id = REMOTE_BRIDGE_1, owner = HOLDER_OWNER, author = HOLDER_MK, offers = [] } = {}) => ({
  kind: BRIDGE, id, owner, local: false, plugin: 'friends',
  spec: { author },
  status: { offers, idempotentRequests: true },
});

async function setupIngress(t, { dir, withPackets = false, remoteOffers, remoteBridgeId = REMOTE_BRIDGE_1, hideGetRuntime = false } = {}) {
  if (!dir) {
    dir = await mkdtemp(join(tmpdir(), 'friends-route-recheck-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
  }
  const clock = { at: 1_800_000_000_000 };
  const friends = [
    { node: 'n1', author: F1, bound: true, machine: F1M, certified: true },
    { node: 'n2', author: F2, bound: true, machine: F2M, certified: true },
  ];
  const accordListeners = new Set();
  const state = {
    friends: structuredClone(friends),
    accordError: null,
    bindError: null,
    hideGetRuntime,
    agents: new Map([
      [LOCAL_AGENT, localAgentRecord(LOCAL_AGENT, agySpec('Local Agy 1'))],
      [LOCAL_AGENT_2, localAgentRecord(LOCAL_AGENT_2, claudeSpec('Local Claude 2'))],
      [REMOTE_AGENT, remoteAgentRecord(REMOTE_AGENT, agySpec('Remote Agy'))],
    ]),
    runtimes: new Map([
      [LOCAL_RUNTIME, runtimeRecord({ id: LOCAL_RUNTIME, nativeAgent: LOCAL_AGENT })],
      [LOCAL_RUNTIME_2, runtimeRecord({ id: LOCAL_RUNTIME_2, plugin: 'claude', agent: 'claude-sdk', nativeAgent: LOCAL_AGENT_2 })],
      [REMOTE_RUNTIME, runtimeRecord({ id: REMOTE_RUNTIME, owner: HOLDER_OWNER, local: false, nativeAgent: REMOTE_AGENT })],
      [TRANSIT_RUNTIME, runtimeRecord({ id: TRANSIT_RUNTIME, owner: HOLDER_OWNER, local: false, plugin: 'friends', agent: 'claude-sdk', transit: { upstreamTarget: TRANSIT_UPSTREAM } })],
    ]),
    remoteBridges: new Map([
      [remoteBridgeId, remoteBridgeRecord({
        id: remoteBridgeId,
        offers: remoteOffers ?? [
          { grant: REMOTE_GRANT, agent: REMOTE_AGENT, runtime: REMOTE_RUNTIME, subject: { kind: 'rootAuthor', key: F1 }, label: '远端原生', shareQuota: true },
          { transit: true, grant: TRANSIT_GRANT, agent: TRANSIT_UPSTREAM, runtime: TRANSIT_RUNTIME, subject: { kind: 'rootAuthor', key: F1 }, label: '远端转借', grantKind: 'packet', expiresAt: clock.at + 86_400_000, lineage: ['aa'.repeat(16)] },
        ],
      })],
    ]),
  };

  const counts = {
    list: 0,
    listByKind: new Map(),
    get: 0,
    getByKind: new Map(),
    listAgentGrants: 0,
    getAgentGrant: 0,
    bindCalls: [],
    retracts: [],
  };
  const resetCounts = () => {
    counts.list = 0;
    counts.listByKind.clear();
    counts.get = 0;
    counts.getByKind.clear();
    counts.listAgentGrants = 0;
    counts.getAgentGrant = 0;
    counts.bindCalls.length = 0;
  };
  const bump = (map, k) => map.set(k, (map.get(k) ?? 0) + 1);

  const accordEntry = () => ({
    kind: ACCORD, id: 'local', owner: TEST_OWNER, local: true,
    spec: { author: INGRESS_MK },
    status: { friends: structuredClone(state.friends), certificate: null },
  });

  const host = createMockCoda({
    plugin: { id: 'friends', state: dir, protocols: manifest.contributes.protocols },
  });
  t.after(() => host.close());

  const packetStore = withPackets ? openPacketStore(dir, { now: () => clock.at }) : null;
  if (packetStore) t.after(() => packetStore.close());
  const rawStore = createRpcStore(dir, packetStore ? { extraAgentGrant: id => packetStore.agentRow(id) } : {});
  const store = {
    ...rawStore,
    listAgentGrants: async () => { counts.listAgentGrants++; return rawStore.listAgentGrants(); },
    getAgentGrant: async id => { counts.getAgentGrant++; return rawStore.getAgentGrant(id); },
  };

  const coda = {
    ...host.coda,
    get: async ref => {
      counts.get++;
      bump(counts.getByKind, ref.kind);
      if (ref.kind === ACCORD) {
        if (state.accordError) throw state.accordError;
        return accordEntry();
      }
      if (ref.kind === AGENT) {
        const entry = state.agents.get(ref.id);
        if (!entry) throw fail('not_found', `没有记录 ${AGENT}/${ref.id}`);
        return structuredClone(entry);
      }
      if (ref.kind === RUNTIME) {
        if (state.hideGetRuntime) throw fail('not_found', `未找到 ${RUNTIME}/${ref.id}`);
        const entry = state.runtimes.get(ref.id);
        if (!entry) throw fail('not_found', `没有记录 ${RUNTIME}/${ref.id}`);
        return structuredClone(entry);
      }
      if (ref.kind === BRIDGE) {
        if (state.remoteBridges.has(ref.id)) return structuredClone(state.remoteBridges.get(ref.id));
        return host.coda.get(ref);
      }
      return host.coda.get(ref);
    },
    list: async (kind, options) => {
      counts.list++;
      bump(counts.listByKind, kind);
      if (kind === AGENT) return structuredClone([...state.agents.values()].filter(one => options?.scope !== 'local' || one.local === true));
      if (kind === RUNTIME) return structuredClone([...state.runtimes.values()].filter(one => options?.scope !== 'local' || one.local === true));
      if (kind === BRIDGE) {
        const own = await host.coda.list(kind, options);
        if (options?.scope === 'local') return own;
        return [...own, ...structuredClone([...state.remoteBridges.values()])];
      }
      if (kind === 'antigravity/friend-runtime@1') return [{ kind, id: 'agy-native', local: true, plugin: 'antigravity' }];
      if (kind === 'claude/friend-runtime@1') return [{ kind, id: 'claude-native', local: true, plugin: 'claude' }];
      return host.coda.list(kind, options);
    },
    query: async () => ({ records: [], truncated: false }),
    call: async (ref, operation, input, options) => {
      if (ref.kind === ACCORD && operation === 'publish') return { author: INGRESS_MK, kind: input.kind, id: input.id, version: 1, audience: input.audience };
      if (ref.kind === BRIDGE && operation === 'bind-participant') {
        counts.bindCalls.push({ ref: structuredClone(ref), input: structuredClone(input), options: structuredClone(options) });
        if (state.bindError) throw state.bindError;
        return {};
      }
      if (operation === 'forget' || operation === 'forget-isolated') return {};
      return host.coda.call(ref, operation, input, options);
    },
    watch: async (kind, listener, options) => {
      if (kind === ACCORD) {
        accordListeners.add(listener);
        await listener({ type: 'ADDED', id: 'local', entry: accordEntry() });
        return { dispose: () => accordListeners.delete(listener) };
      }
      if (kind === AGENT) return { dispose() {} };
      return host.coda.watch(kind, listener, options);
    },
    isolated: { stop: async () => ({}) },
  };

  const lending = createLending(coda, {
    store,
    packets: packetStore,
    runtimeGateway: () => GATEWAY_ID,
    now: () => clock.at,
    platform: 'darwin',
    signRpc: async () => {},
    retractRpc: async record => { counts.retracts.push(record); },
    onAccord: listener => {
      accordListeners.add(listener);
      return { dispose: () => accordListeners.delete(listener) };
    },
    onError: () => {},
    timers: { setInterval: () => 1, clearInterval: () => {} },
  });
  t.after(() => lending.stop());
  await lending.start();

  const setFriends = async next => {
    state.friends = structuredClone(next);
    for (const listener of accordListeners) await listener({ type: 'MODIFIED', id: 'local', entry: accordEntry() });
  };

  return { dir, clock, state, counts, resetCounts, store, rawStore, packetStore, lending, host, setFriends };
}

const friendCaller = (machine = F1M, rootAuthor = F1) => ({ friend: { machine, ...(rootAuthor ? { rootAuthor } : {}) } });

test('1/2/4 concurrent sessions to remote native & transit offers and local multi-grants hit index with 0 coda.list and 0 listAgentGrants after first lookup', async t => {
  const h = await setupIngress(t, { withPackets: true });
  // 本机预置多条授权：1 条原生 Antigravity、1 条原生 Claude、1 条本机转借红包（sourceKind: 'borrowed'）。
  const localAgy = await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: LOCAL_AGENT, label: '本机1' });
  const localClaude = await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: LOCAL_AGENT_2, label: '本机2' });
  const borrowedPacket = h.packetStore.createPacket({
    packetId: '00000000-0000-4000-8000-0200000000aa',
    issuerRoot: INGRESS_MK, issuerMachine: INGRESS_MK,
    sourceKind: 'borrowed', sourceId: LOCAL_TRANSIT_UPSTREAM, transitRuntimeId: LOCAL_TRANSIT_RUNTIME,
    upstreamLineage: ['aa'.repeat(16)], agentName: '本机转借',
    perShareMicroUsd: 500_000, shares: 2, issuedAt: h.clock.at, expiresAt: h.clock.at + 86_400_000, code: 'coda-packet-v1:test.sig',
  });
  const localBorrowedGrant = h.packetStore.claim({
    packetId: borrowedPacket.packetId, rootAuthor: F1, granteeMachine: F1M, providerId: LOCAL_TRANSIT_RUNTIME,
  }).grant.grantId;

  const remoteNativeTarget = targetId(HOLDER_MK, `${REMOTE_GRANT}\0${REMOTE_RUNTIME}`);
  const remoteTransitTarget = targetId(HOLDER_MK, `${TRANSIT_GRANT}\0${TRANSIT_RUNTIME}`);
  const localNativeTarget = targetId(INGRESS_MK, `${localAgy.grant}\0${LOCAL_RUNTIME}`);
  const localClaudeTarget = targetId(INGRESS_MK, `${localClaude.grant}\0${LOCAL_RUNTIME_2}`);
  const localBorrowedTarget = targetId(INGRESS_MK, `${localBorrowedGrant}\0${LOCAL_TRANSIT_RUNTIME}`);

  // 首次连接（冷索引）：各目标走完整校验并建立索引。
  const firstNative = await h.lending.gatewayRoute({
    stream: 'runtime-out', renew: false, caller: friendCaller(),
    input: { target: remoteNativeTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 },
  });
  assert.deepEqual(firstNative.runtime, { id: REMOTE_RUNTIME, owner: HOLDER_OWNER });
  assert.equal(firstNative.delegate, HOLDER_OWNER);
  assert.equal(firstNative.search.connection, targetId(INGRESS_MK, JSON.stringify([F1M, CONNECTION_1])));

  const firstTransit = await h.lending.gatewayRoute({
    stream: 'runtime-out', renew: false, caller: friendCaller(),
    input: { target: remoteTransitTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 },
  });
  assert.deepEqual(firstTransit.runtime, { id: TRANSIT_RUNTIME, owner: HOLDER_OWNER });

  const firstLocal = await h.lending.gatewayRoute({
    stream: 'runtime-out', renew: false, caller: friendCaller(),
    input: { target: localNativeTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 },
  });
  assert.deepEqual(firstLocal.runtime, { id: LOCAL_RUNTIME });
  const firstLocalClaude = await h.lending.gatewayRoute({
    stream: 'runtime-out', renew: false, caller: friendCaller(),
    input: { target: localClaudeTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 },
  });
  assert.deepEqual(firstLocalClaude.runtime, { id: LOCAL_RUNTIME_2 });
  const firstLocalBorrowed = await h.lending.gatewayRoute({
    stream: 'runtime-out', renew: false, caller: friendCaller(),
    input: { target: localBorrowedTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 },
  });
  assert.deepEqual(firstLocalBorrowed.runtime, { id: LOCAL_TRANSIT_RUNTIME });

  // 索引已就绪：分别用 1、2、4 并发会话做高频 renew: true 复核（各会话使用独立 connection，覆盖 runtime-in 与 runtime-out renew: true），断言 0 次 coda.list 与 0 次 listAgentGrants。
  const sessionConn = (concurrency, s) => `55555555-5555-4555-8555-${String(concurrency * 10 + s + 1).padStart(12, '0')}`;
  for (const concurrency of [1, 2, 4]) {
    h.resetCounts();
    const sessions = Array.from({ length: concurrency }, (_, s) => (async () => {
      const connection = sessionConn(concurrency, s);
      const expectedRemoteConn = targetId(INGRESS_MK, JSON.stringify([F1M, connection]));
      for (let i = 0; i < 15; i++) {
        const stream = i % 2 === 0 ? 'runtime-in' : 'runtime-out';
        const r1 = await h.lending.gatewayRoute({
          stream, renew: true, caller: friendCaller(),
          input: { target: remoteNativeTarget, ...(stream === 'runtime-out' ? { participant: PARTICIPANT_1 } : {}), connection },
        });
        assert.deepEqual(r1.runtime, { id: REMOTE_RUNTIME, owner: HOLDER_OWNER });
        assert.equal(r1.search.connection, expectedRemoteConn);

        const r2 = await h.lending.gatewayRoute({
          stream, renew: true, caller: friendCaller(),
          input: { target: remoteTransitTarget, ...(stream === 'runtime-out' ? { participant: PARTICIPANT_1 } : {}), connection },
        });
        assert.deepEqual(r2.runtime, { id: TRANSIT_RUNTIME, owner: HOLDER_OWNER });
        assert.equal(r2.search.connection, expectedRemoteConn);

        const r3 = await h.lending.gatewayRoute({
          stream, renew: true, caller: friendCaller(),
          input: { target: localNativeTarget, participant: PARTICIPANT_1, connection },
        });
        assert.deepEqual(r3.runtime, { id: LOCAL_RUNTIME });
        assert.equal(r3.search.connection, connection);

        const r4 = await h.lending.gatewayRoute({
          stream, renew: true, caller: friendCaller(),
          input: { target: localBorrowedTarget, participant: PARTICIPANT_1, connection },
        });
        assert.deepEqual(r4.runtime, { id: LOCAL_TRANSIT_RUNTIME });
        assert.equal(r4.search.connection, connection);
      }
      return s;
    })());
    await Promise.all(sessions);
    assert.equal(h.counts.list, 0, `${concurrency} 并发复核期间不应有任何 coda.list 调用`);
    assert.equal(h.counts.listAgentGrants, 0, `${concurrency} 并发复核期间不应全表扫描 listAgentGrants`);
    assert.equal(h.counts.bindCalls.length, 0, 'renew: true 不触发 bind-participant');
    assert.ok(h.counts.get > 0, '每次复核仍实时执行定向 coda.get');
    assert.ok(h.counts.getAgentGrant > 0, '本机复核仍实时执行定向 getAgentGrant');
  }

  // 同目标第二条新会话（renew: false, stream: 'runtime-out'）：命中索引、0 coda.list、照常触发 bind-participant。
  h.resetCounts();
  const secondSession = await h.lending.gatewayRoute({
    stream: 'runtime-out', renew: false, caller: friendCaller(),
    input: { target: remoteNativeTarget, participant: PARTICIPANT_2, connection: CONNECTION_2 },
  });
  assert.deepEqual(secondSession.runtime, { id: REMOTE_RUNTIME, owner: HOLDER_OWNER });
  assert.equal(secondSession.search.connection, targetId(INGRESS_MK, JSON.stringify([F1M, CONNECTION_2])));
  assert.equal(h.counts.list, 0, '同目标新会话命中索引不触发 coda.list');
  assert.equal(h.counts.listAgentGrants, 0);
  assert.equal(h.counts.bindCalls.length, 1, '新会话 runtime-out 仍须调 bind-participant');
  assert.deepEqual(h.counts.bindCalls[0].input, {
    agent: REMOTE_AGENT, grant: REMOTE_GRANT, runtime: REMOTE_RUNTIME, participant: PARTICIPANT_2,
  });
});

test('revoking local grant, revoking packet, or removing remote bridge offer takes effect on the next frame with 0 coda.list; restoring remote offer rediscovers cleanly', async t => {
  const h = await setupIngress(t, { withPackets: true });
  const localGrant = await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: LOCAL_AGENT });
  const packet = h.packetStore.createPacket({
    packetId: '00000000-0000-4000-8000-0200000000bb',
    issuerRoot: INGRESS_MK, issuerMachine: INGRESS_MK,
    sourceKind: 'native', sourceId: LOCAL_AGENT, agentName: '原生红包',
    perShareMicroUsd: 500_000, shares: 2, issuedAt: h.clock.at, expiresAt: h.clock.at + 86_400_000, code: 'coda-packet-v1:native.sig',
  });
  const packetGrantId = h.packetStore.claim({
    packetId: packet.packetId, rootAuthor: F1, granteeMachine: F1M, providerId: LOCAL_RUNTIME,
  }).grant.grantId;

  const localTarget = targetId(INGRESS_MK, `${localGrant.grant}\0${LOCAL_RUNTIME}`);
  const packetTarget = targetId(INGRESS_MK, `${packetGrantId}\0${LOCAL_RUNTIME}`);
  const remoteTarget = targetId(HOLDER_MK, `${REMOTE_GRANT}\0${REMOTE_RUNTIME}`);

  // 预热三个目标的索引。
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-out', caller: friendCaller(), input: { target: localTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 } }));
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-out', caller: friendCaller(), input: { target: packetTarget, participant: PARTICIPANT_2, connection: CONNECTION_2 } }));
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-out', caller: friendCaller(), input: { target: remoteTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 } }));

  // 1. 本机普通授权撤权：下一帧立即答 null 且 0 coda.list。
  await h.lending.self['agents.revoke']({ grant: localGrant.grant });
  h.resetCounts();
  assert.equal(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: localTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 } }), null);
  assert.equal(h.counts.list, 0, '已撤本机授权直接答 null，不回退 coda.list');
  assert.equal(h.counts.listAgentGrants, 0);

  // 2. 本机红包收回落账：下一帧立即答 null 且 0 coda.list。
  h.packetStore.revokePacket(packet.packetId);
  const [adj] = h.packetStore.adjustments(packetGrantId);
  h.packetStore.applyAdjustment({ grantId: packetGrantId, changeKey: adj.changeKey, revision: 1 });
  h.resetCounts();
  assert.equal(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: packetTarget, participant: PARTICIPANT_2, connection: CONNECTION_2 } }), null);
  assert.equal(h.counts.list, 0, '已收回红包直接答 null，不回退 coda.list');
  assert.equal(h.counts.listAgentGrants, 0);

  // 2b. 本机 Agent 记录被删后：下一帧立即答 null 且 0 coda.list。
  const localGrant2 = await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: LOCAL_AGENT });
  const localTarget2 = targetId(INGRESS_MK, `${localGrant2.grant}\0${LOCAL_RUNTIME}`);
  const PARTICIPANT_3 = '55555555-5555-4555-8555-555555555555';
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-out', caller: friendCaller(), input: { target: localTarget2, participant: PARTICIPANT_3, connection: CONNECTION_1 } }));
  h.state.agents.delete(LOCAL_AGENT);
  h.resetCounts();
  assert.equal(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: localTarget2, participant: PARTICIPANT_3, connection: CONNECTION_1 } }), null);
  assert.equal(h.counts.list, 0, '本机 Agent 记录已删除直接答 null，不回退 coda.list');
  assert.equal(h.counts.listAgentGrants, 0);

  // 3. 远端桥移除 offer：下一帧立即答 null 且 0 coda.list；随后恢复 offer 可重新发现（不做负缓存）。
  const bridge = h.state.remoteBridges.get(REMOTE_BRIDGE_1);
  const removedOffer = bridge.status.offers.shift();
  h.resetCounts();
  assert.equal(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: remoteTarget, connection: CONNECTION_1 } }), null);
  assert.equal(h.counts.list, 0, '远端桥实时撤掉 offer 后直接答 null，不回退 coda.list');

  bridge.status.offers.unshift(removedOffer);
  h.resetCounts();
  const rediscovered = await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: remoteTarget, connection: CONNECTION_1 } });
  assert.deepEqual(rediscovered.runtime, { id: REMOTE_RUNTIME, owner: HOLDER_OWNER });
  assert.ok(h.counts.list > 0, '不做负缓存，offer 恢复后通过完整查找重新发现');

  h.resetCounts();
  const reindexed = await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: remoteTarget, connection: CONNECTION_1 } });
  assert.deepEqual(reindexed.runtime, { id: REMOTE_RUNTIME, owner: HOLDER_OWNER });
  assert.equal(h.counts.list, 0, '重新发现后再次建索引');
});

test('friend unbinding revokes immediately, non-grantee probing does not pollute valid index, and Accord failure still throws service_unavailable', async t => {
  const h = await setupIngress(t);
  // 旧单机授权（用于测好友通道移除解绑自动撤权）+ 本机根身份授权 + 远端根身份授权。
  const legacy = (await h.rawStore.addAgentGrant({
    holder: { machine: INGRESS_MK }, subject: { kind: 'machine', key: F1M }, label: '旧单机', agent: LOCAL_AGENT, createdAt: 1,
  })).entry;
  const localRoot = await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: LOCAL_AGENT });
  const legacyTarget = targetId(INGRESS_MK, `${legacy.id}\0${LOCAL_RUNTIME}`);
  const localRootTarget = targetId(INGRESS_MK, `${localRoot.grant}\0${LOCAL_RUNTIME}`);
  const remoteTarget = targetId(HOLDER_MK, `${REMOTE_GRANT}\0${REMOTE_RUNTIME}`);

  // 预热索引。
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-out', caller: friendCaller(F1M, null), input: { target: legacyTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 } }));
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-out', caller: friendCaller(F1M, F1), input: { target: localRootTarget, participant: PARTICIPANT_2, connection: CONNECTION_2 } }));
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-out', caller: friendCaller(F1M, F1), input: { target: remoteTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 } }));

  // 非受授身份探测（F2 探测 F1 的本机与远端目标、以及无 rootAuthor 探测远端目标）：必须答 null 且不删合法索引。
  h.resetCounts();
  assert.equal(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F2M, F2), input: { target: localRootTarget, participant: PARTICIPANT_2, connection: CONNECTION_2 } }), null);
  assert.equal(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F2M, F2), input: { target: remoteTarget, connection: CONNECTION_1 } }), null);
  assert.equal(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F1M, null), input: { target: remoteTarget, connection: CONNECTION_1 } }), null);
  assert.equal(h.counts.list, 0, '非受授方探测命中索引拒绝，不触发 coda.list');

  // 合法受授人 F1 紧接着复核：索引未被污染，仍 0 coda.list 通过。
  h.resetCounts();
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F1M, F1), input: { target: localRootTarget, participant: PARTICIPANT_2, connection: CONNECTION_2 } }));
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F1M, F1), input: { target: remoteTarget, connection: CONNECTION_1 } }));
  assert.equal(h.counts.list, 0, '非受授方探测后合法索引仍完好');
  assert.equal(h.counts.listAgentGrants, 0);

  // Accord 读失败（service_unavailable / timeout / forbidden）：无论本机还是远端索引目标，都必须抛 service_unavailable 而非答 null。
  for (const code of ['service_unavailable', 'timeout', 'forbidden']) {
    h.state.accordError = fail(code, 'Accord 读失败');
    await assert.rejects(
      h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F1M, F1), input: { target: localRootTarget, participant: PARTICIPANT_2, connection: CONNECTION_2 } }),
      { code: 'service_unavailable', effects: 'none' },
      `local ${code}`,
    );
    await assert.rejects(
      h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F1M, F1), input: { target: remoteTarget, connection: CONNECTION_1 } }),
      { code: 'service_unavailable', effects: 'none' },
      `remote ${code}`,
    );
  }
  h.state.accordError = null;
  h.resetCounts();
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F1M, F1), input: { target: remoteTarget, connection: CONNECTION_1 } }));
  assert.equal(h.counts.list, 0, 'Accord 恢复后索引仍有效');

  // Accord 返回 not_found：不抛错，答 null。
  h.state.accordError = fail('not_found', '没有 Accord');
  assert.equal(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F1M, null), input: { target: legacyTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 } }), null);
  h.state.accordError = null;
  // 重新预热 legacy 索引，然后解绑 F1M 好友通道：dropMachine 自动撤权后下一帧答 null 且 0 coda.list。
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F1M, null), input: { target: legacyTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 } }));
  const retractsBefore = h.counts.retracts.length;
  await h.setFriends(h.state.friends.filter(friend => friend.machine !== F1M));
  await until(async () => (await h.rawStore.getAgentGrant(legacy.id))?.revokedAt !== undefined && h.counts.retracts.length >= retractsBefore + 2, '解绑 F1M 自动撤销旧单机授权并完成目录撤回');
  await h.lending.syncSpace();
  h.resetCounts();
  assert.equal(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F1M, null), input: { target: legacyTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 } }), null);
  assert.equal(h.counts.list, 0, '好友解绑撤权后复核立即答 null，不触发 coda.list');
});

test('plugin restart recovers from cold index, and remote bridge/runtime migration falls back to full lookup and refreshes the index', async t => {
  const h = await setupIngress(t);
  const localGrant = await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: LOCAL_AGENT });
  const localTarget = targetId(INGRESS_MK, `${localGrant.grant}\0${LOCAL_RUNTIME}`);
  const remoteTarget = targetId(HOLDER_MK, `${REMOTE_GRANT}\0${REMOTE_RUNTIME}`);

  // 首次路由建立索引。
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-out', caller: friendCaller(), input: { target: localTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 } }));
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-out', caller: friendCaller(), input: { target: remoteTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 } }));

  // 1. 远端桥记录迁移到新 ID（旧 REMOTE_BRIDGE_1 get 返回 not_found，list 里是 REMOTE_BRIDGE_2）：自动回退完整查找并更新索引。
  const oldBridge = h.state.remoteBridges.get(REMOTE_BRIDGE_1);
  h.state.remoteBridges.delete(REMOTE_BRIDGE_1);
  h.state.remoteBridges.set(REMOTE_BRIDGE_2, { ...oldBridge, id: REMOTE_BRIDGE_2 });
  h.resetCounts();
  const migrated = await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: remoteTarget, connection: CONNECTION_1 } });
  assert.deepEqual(migrated.runtime, { id: REMOTE_RUNTIME, owner: HOLDER_OWNER });
  assert.ok(h.counts.list > 0, '旧桥 ID not_found 时自动回退完整查找');

  h.resetCounts();
  const afterMigrate = await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: remoteTarget, connection: CONNECTION_1 } });
  assert.deepEqual(afterMigrate.runtime, { id: REMOTE_RUNTIME, owner: HOLDER_OWNER });
  assert.equal(h.counts.list, 0, '迁移后索引已更新到新桥 ID，后续复核 0 coda.list');

  // 2. 运行时记录仅在 list 可见、get 返回 not_found（模拟重建/仅 mock list 的兼容场景）：本机与远端均自动回退完整查找并成功。
  h.state.hideGetRuntime = true;
  h.resetCounts();
  const localFallback = await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: localTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 } });
  assert.deepEqual(localFallback.runtime, { id: LOCAL_RUNTIME });
  assert.ok(h.counts.list > 0, '本机 runtime get not_found 回退完整查找');

  h.resetCounts();
  const remoteFallback = await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: remoteTarget, connection: CONNECTION_1 } });
  assert.deepEqual(remoteFallback.runtime, { id: REMOTE_RUNTIME, owner: HOLDER_OWNER });
  assert.ok(h.counts.list > 0, '远端 runtime get not_found 回退完整查找');
  h.state.hideGetRuntime = false;

  // 3. 插件重启（stop + 新实例 start）：冷索引先完整查找恢复，再命中索引 0 coda.list。
  h.lending.stop();
  const restarted = await setupIngress(t, { dir: h.dir, remoteBridgeId: REMOTE_BRIDGE_2 });
  restarted.resetCounts();
  const coldLocal = await restarted.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: localTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 } });
  assert.deepEqual(coldLocal.runtime, { id: LOCAL_RUNTIME });
  const coldRemote = await restarted.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: remoteTarget, connection: CONNECTION_1 } });
  assert.deepEqual(coldRemote.runtime, { id: REMOTE_RUNTIME, owner: HOLDER_OWNER });
  assert.ok(restarted.counts.list > 0, '重启后冷索引首次请求走完整查找');

  restarted.resetCounts();
  assert.deepEqual((await restarted.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: localTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 } })).runtime, { id: LOCAL_RUNTIME });
  assert.deepEqual((await restarted.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: remoteTarget, connection: CONNECTION_1 } })).runtime, { id: REMOTE_RUNTIME, owner: HOLDER_OWNER });
  assert.equal(restarted.counts.list, 0, '重启冷启动恢复后后续复核 0 coda.list');
  assert.equal(restarted.counts.listAgentGrants, 0);
});

test('route index is bounded at 512 entries and refreshes recency on hit', async t => {
  const offers = Array.from({ length: 513 }, (_, i) => ({
    grant: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
    agent: REMOTE_AGENT,
    runtime: REMOTE_RUNTIME,
    subject: { kind: 'rootAuthor', key: F1 },
    label: `offer-${i}`,
    shareQuota: true,
  }));
  const h = await setupIngress(t, { remoteOffers: offers });
  const targetOf = i => targetId(HOLDER_MK, `${offers[i].grant}\0${REMOTE_RUNTIME}`);

  // 写入前 512 条填满索引。
  for (let i = 0; i < 512; i++) {
    assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: targetOf(i), connection: CONNECTION_1 } }));
  }
  // 命中第 0 条刷新 LRU 顺序，此时第 1 条成为最早未访问条目。
  h.resetCounts();
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: targetOf(0), connection: CONNECTION_1 } }));
  assert.equal(h.counts.list, 0, '第 0 条命中索引并刷新活跃度');

  // 写入第 513 条触发淘汰：应淘汰第 1 条而非刚刷新的第 0 条。
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: targetOf(512), connection: CONNECTION_1 } }));

  h.resetCounts();
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: targetOf(0), connection: CONNECTION_1 } }));
  assert.equal(h.counts.list, 0, '刚刷新的第 0 条仍留在索引内');

  h.resetCounts();
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(), input: { target: targetOf(1), connection: CONNECTION_1 } }));
  assert.ok(h.counts.list > 0, '最早未访问的第 1 条已被淘汰，回退完整查找');
});

test('non-grantee probe does not refresh LRU order when route index is full', async t => {
  const offers = Array.from({ length: 513 }, (_, i) => ({
    grant: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
    agent: REMOTE_AGENT,
    runtime: REMOTE_RUNTIME,
    subject: { kind: 'rootAuthor', key: F1 },
    label: `offer-${i}`,
    shareQuota: true,
  }));
  const h = await setupIngress(t, { remoteOffers: offers });
  const targetOf = i => targetId(HOLDER_MK, `${offers[i].grant}\0${REMOTE_RUNTIME}`);

  for (let i = 0; i < 512; i++) {
    assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F1M, F1), input: { target: targetOf(i), connection: CONNECTION_1 } }));
  }

  // 非受授人 F2 探测最旧的第 0 条：答 null 且绝不能刷新其 LRU 顺序。
  h.resetCounts();
  assert.equal(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F2M, F2), input: { target: targetOf(0), connection: CONNECTION_1 } }), null);
  assert.equal(h.counts.list, 0);

  // 写入第 513 条合法目标：应淘汰第 0 条，保留第 1 条。
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F1M, F1), input: { target: targetOf(512), connection: CONNECTION_1 } }));

  h.resetCounts();
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F1M, F1), input: { target: targetOf(1), connection: CONNECTION_1 } }));
  assert.equal(h.counts.list, 0, '第 1 条仍留在索引内，未被非受授人探测挤掉');

  h.resetCounts();
  assert.ok(await h.lending.gatewayRoute({ stream: 'runtime-in', renew: true, caller: friendCaller(F1M, F1), input: { target: targetOf(0), connection: CONNECTION_1 } }));
  assert.ok(h.counts.list > 0, '最旧的第 0 条未被刷新，已正常淘汰并回退完整查找');
});

test('failed participant binding on first lookup does not insert into route index (remote bind-participant forbidden and local unbound renew)', async t => {
  const h = await setupIngress(t);
  const localGrant = await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: LOCAL_AGENT });
  const localTarget = targetId(INGRESS_MK, `${localGrant.grant}\0${LOCAL_RUNTIME}`);
  const remoteTarget = targetId(HOLDER_MK, `${REMOTE_GRANT}\0${REMOTE_RUNTIME}`);

  // 1. 远端首次 runtime-out 调 bind-participant 抛 forbidden：返回 null，且不得写入索引。
  h.state.bindError = fail('forbidden', '参与者未获准绑定');
  assert.equal(await h.lending.gatewayRoute({
    stream: 'runtime-out', renew: false, caller: friendCaller(),
    input: { target: remoteTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 },
  }), null);
  h.state.bindError = null;
  h.resetCounts();
  const afterRemoteFail = await h.lending.gatewayRoute({
    stream: 'runtime-out', renew: false, caller: friendCaller(),
    input: { target: remoteTarget, participant: PARTICIPANT_1, connection: CONNECTION_1 },
  });
  assert.deepEqual(afterRemoteFail.runtime, { id: REMOTE_RUNTIME, owner: HOLDER_OWNER });
  assert.ok(h.counts.list > 0, '首次 bind-participant 拒绝不应留下索引，后续须走完整查找');

  // 2. 本机未绑定参与者以 renew: true 校验失败：返回 null，且不得写入索引。
  assert.equal(await h.lending.gatewayRoute({
    stream: 'runtime-out', renew: true, caller: friendCaller(),
    input: { target: localTarget, participant: PARTICIPANT_2, connection: CONNECTION_2 },
  }), null);
  h.resetCounts();
  const afterLocalFail = await h.lending.gatewayRoute({
    stream: 'runtime-out', renew: false, caller: friendCaller(),
    input: { target: localTarget, participant: PARTICIPANT_2, connection: CONNECTION_2 },
  });
  assert.deepEqual(afterLocalFail.runtime, { id: LOCAL_RUNTIME });
  assert.ok(h.counts.list > 0, '本机参与者校验未通过不应留下索引，后续须走完整查找');

  // 校验通过后才写入索引，之后的复核 0 coda.list。
  h.resetCounts();
  assert.deepEqual((await h.lending.gatewayRoute({
    stream: 'runtime-out', renew: true, caller: friendCaller(),
    input: { target: localTarget, participant: PARTICIPANT_2, connection: CONNECTION_2 },
  })).runtime, { id: LOCAL_RUNTIME });
  assert.equal(h.counts.list, 0);
  assert.equal(h.counts.listAgentGrants, 0);
});
