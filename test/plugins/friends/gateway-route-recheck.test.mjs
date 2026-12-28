// gatewayRoute 精准复核契约：首跳建目标提示后，活跃目标复核零全表扫描；撤权与解绑立即拒，缺失、迁移与重启自动回退恢复。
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
const ACCORD = 'coda/accord@1', AGY_RUNTIME = 'antigravity/friend-runtime@1', REMOTE_OWNER = 'holder-owner';
const key = c => `ed25519:${c.repeat(64)}`;
const MK = key('c'), REMOTE_MK = key('d'), F1 = key('1'), F1M = key('4');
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
const runtimeRec = (id, owner, local, nativeAgent) => ({ kind: RUNTIME, id, owner, location: local ? 'local' : owner, plugin: 'antigravity', local, spec: { nativeAgent, agent: 'antigravity', title: 'Isolated', models: [], defaultModel: '', efforts: [], isolated: true, settlementOwner: 'friends' }, status: {}, version: '1' });
const transitRec = (id, owner, upstreamTarget) => ({ kind: RUNTIME, id, owner, location: owner, plugin: 'friends', local: false, spec: { agent: 'claude-sdk', title: 'Claude', models: [], defaultModel: '', efforts: [], isolated: true, platform: 'darwin', transit: { upstreamTarget } }, status: {}, version: '1' });
const bridgeRec = (id, offers) => ({ kind: BRIDGE, id, owner: REMOTE_OWNER, location: REMOTE_OWNER, plugin: 'friends', local: false, spec: { author: REMOTE_MK }, status: { offers, idempotentRequests: true }, version: '1' });

async function setup(t, { dir, withPackets = false } = {}) {
  if (!dir) {
    dir = await mkdtemp(join(tmpdir(), 'friends-route-recheck-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
  }
  const accord = { friends: [{ node: 'n1', author: F1, bound: true, machine: F1M, certified: true }], error: null, listeners: new Set() };
  const accordEntry = () => ({ kind: ACCORD, id: 'local', owner: TEST_OWNER, local: true, spec: { author: MK }, status: { friends: structuredClone(accord.friends), certificate: null } });
  const space = new Map([
    [`${AGENT}:${AGY_A}`, agentRec(AGY_A, TEST_OWNER, true, 'Agy A')],
    [`${AGENT}:${AGY_B}`, agentRec(AGY_B, TEST_OWNER, true, 'Agy B')],
    [`${RUNTIME}:${RT_A}`, runtimeRec(RT_A, TEST_OWNER, true, AGY_A)],
    [`${RUNTIME}:${RT_B}`, runtimeRec(RT_B, TEST_OWNER, true, AGY_B)],
    [`${AGENT}:${REMOTE_AGENT}`, agentRec(REMOTE_AGENT, REMOTE_OWNER, false, 'Remote Agy')],
    [`${RUNTIME}:${REMOTE_RT}`, runtimeRec(REMOTE_RT, REMOTE_OWNER, false, REMOTE_AGENT)],
    [`${RUNTIME}:${REMOTE_TRANSIT_RT}`, transitRec(REMOTE_TRANSIT_RT, REMOTE_OWNER, REMOTE_TRANSIT_UP)],
    [`${BRIDGE}:${REMOTE_BRIDGE_1}`, bridgeRec(REMOTE_BRIDGE_1, [
      { grant: REMOTE_GRANT, agent: REMOTE_AGENT, runtime: REMOTE_RT, subject: { kind: 'rootAuthor', key: F1 }, label: 'Remote Native' },
      { transit: true, grant: REMOTE_TRANSIT_GRANT, agent: REMOTE_TRANSIT_UP, runtime: REMOTE_TRANSIT_RT, subject: { kind: 'rootAuthor', key: F1 }, label: 'Remote Transit', grantKind: 'packet', expiresAt: 9e12 },
    ])],
  ]);
  const counts = { list: 0, listAgentGrants: 0, binds: [] };
  const host = createMockCoda({ plugin: { id: 'friends', state: dir, protocols: manifest.contributes.protocols } });
  const packets = withPackets ? openPacketStore(dir) : null;
  if (packets) t.after(() => packets.close());
  const rawStore = createRpcStore(dir, packets ? { extraAgentGrant: id => packets.agentRow(id) } : undefined);
  const store = { ...rawStore, listAgentGrants: (...args) => { counts.listAgentGrants++; return rawStore.listAgentGrants(...args); } };
  const coda = {
    ...host.coda,
    list: async (kind, options) => {
      counts.list++;
      if (kind === AGY_RUNTIME) return [{ kind, id: 'agy-native', local: true, plugin: 'antigravity' }];
      const extra = [...space.values()].filter(one => one.kind === kind && (options?.scope !== 'local' || one.local === true));
      return kind === BRIDGE ? [...await host.coda.list(kind, options), ...extra] : structuredClone(extra);
    },
    get: async ref => {
      if (ref.kind === ACCORD) { if (accord.error) throw accord.error; return accordEntry(); }
      const hit = space.get(`${ref.kind}:${ref.id}`);
      return hit ? structuredClone(hit) : host.coda.get(ref);
    },
    query: async () => ({ records: [], truncated: false }),
    call: async (ref, operation, input, options) => {
      if (ref.kind === ACCORD) return { author: MK, kind: input.kind, id: input.id, version: 1, audience: input.audience };
      if (ref.kind === BRIDGE && operation === 'bind-participant') { counts.binds.push({ bridge: ref.id, ...input }); return {}; }
      if (ref.kind === AGY_RUNTIME && operation === 'forget') return {};
      return host.coda.call(ref, operation, input, options);
    },
    watch: async (kind, listener, options) => (kind === AGENT ? { dispose() {} } : host.coda.watch(kind, listener, options)),
  };
  const retractWaiters = new Map();
  const lending = createLending(coda, {
    store, packets, runtimeGateway: () => GATEWAY, platform: 'darwin',
    signRpc: async () => {},
    retractRpc: async record => { const k = `${record.kind}:${record.id}`; retractWaiters.get(k)?.resolve(); retractWaiters.delete(k); },
    onAccord: fn => { accord.listeners.add(fn); return { dispose: () => accord.listeners.delete(fn) }; },
    onError: () => {}, timers: { setInterval: () => 1, clearInterval: () => {} },
  });
  t.after(async () => { lending.stop(); await host.close(); });
  await lending.start();
  const reset = () => { counts.list = 0; counts.listAgentGrants = 0; counts.binds.length = 0; };
  const unbindMachine = async machine => {
    const k = `${KIND_AGENT_TARGETS}:${agentTargetsId('machine', machine)}`, done = Promise.withResolvers();
    retractWaiters.set(k, done);
    accord.friends = structuredClone(accord.friends.filter(one => one.machine !== machine));
    for (const fn of accord.listeners) fn({ type: 'MODIFIED', id: 'local', entry: accordEntry() });
    await done.promise;
    await new Promise(resolve => setImmediate(resolve));
    await lending.syncSpace();
  };
  const route = ({ target, participant = uuid(1), connection = uuid(2), stream = 'runtime-out', renew = false, machine = F1M, rootAuthor = F1 }) =>
    lending.gatewayRoute({ stream, renew, caller: { friend: { machine, ...(rootAuthor ? { rootAuthor } : {}) } },
      input: { target, ...(participant ? { participant } : {}), ...(connection ? { connection } : {}) } });
  return { dir, store, packets, lending, space, counts, accord, reset, unbindMachine, route };
}

test('1/2/4 concurrent active sessions recheck local, remote native and remote transit targets with zero coda.list and listAgentGrants, while new sessions still bind', async t => {
  const h = await setup(t);
  const gA = (await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: AGY_A })).grant;
  const gB = (await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: AGY_B })).grant;
  const targets = [
    [targetId(MK, `${gA}\0${RT_A}`), uuid(10), RT_A],
    [targetId(MK, `${gB}\0${RT_B}`), uuid(12), RT_B],
    [targetId(REMOTE_MK, `${REMOTE_GRANT}\0${REMOTE_RT}`), uuid(14), REMOTE_RT],
    [targetId(REMOTE_MK, `${REMOTE_TRANSIT_GRANT}\0${REMOTE_TRANSIT_RT}`), uuid(16), REMOTE_TRANSIT_RT],
  ];
  for (const [target, participant, runtimeId] of targets) assert.equal((await h.route({ target, participant })).runtime.id, runtimeId);
  assert.equal(h.counts.binds.length, 2);

  for (const n of [1, 2, 4]) {
    h.reset();
    const calls = [];
    for (let i = 0; i < n; i++) {
      const [target, participant] = targets[i];
      calls.push(h.route({ target, participant, connection: uuid(100 + i), stream: 'runtime-out', renew: true }),
        h.route({ target, participant: null, connection: uuid(200 + i), stream: 'runtime-in', renew: false }));
    }
    const results = await Promise.all(calls);
    for (let i = 0; i < n; i++) assert.deepEqual([results[i * 2]?.runtime.id, results[i * 2 + 1]?.runtime.id], [targets[i][2], targets[i][2]]);
    assert.deepEqual([h.counts.list, h.counts.listAgentGrants, h.counts.binds.length], [0, 0, 0], `${n} 并发复核不应触碰全表`);
  }

  h.reset();
  assert.equal((await h.route({ target: targets[2][0], participant: uuid(300), renew: false }))?.runtime.id, REMOTE_RT);
  assert.deepEqual([h.counts.list, h.counts.listAgentGrants, h.counts.binds.length, h.counts.binds[0]?.participant], [0, 0, 1, uuid(300)]);
});

test('local revoke, packet revoke, remote offer withdrawal and friend unbind immediately refuse; restored remote offer rediscovers and returns to zero coda.list', async t => {
  const h = await setup(t, { withPackets: true });
  const gA = (await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: AGY_A })).grant;
  const legacy = (await h.store.addAgentGrant({ holder: { machine: MK }, subject: { kind: 'machine', key: F1M }, label: 'Legacy', agent: AGY_B, createdAt: 1 })).entry.id;
  const nowAt = Date.now();
  const packet = h.packets.createPacket({ packetId: uuid(400), issuerRoot: MK, issuerMachine: MK, sourceId: AGY_A, agentName: 'Agy A', perShareMicroUsd: 500_000, shares: 1, issuedAt: nowAt, expiresAt: nowAt + 86_400_000, code: 'code-1' });
  const gPkt = h.packets.claim({ packetId: packet.packetId, rootAuthor: F1, granteeMachine: F1M, providerId: RT_A }).grant.grantId;

  const tA = targetId(MK, `${gA}\0${RT_A}`), tLegacy = targetId(MK, `${legacy}\0${RT_B}`);
  const tPkt = targetId(MK, `${gPkt}\0${RT_A}`), tRemote = targetId(REMOTE_MK, `${REMOTE_GRANT}\0${REMOTE_RT}`);
  assert.ok(await h.route({ target: tA, participant: uuid(401) }));
  assert.ok(await h.route({ target: tLegacy, participant: uuid(402), rootAuthor: null }));
  assert.ok(await h.route({ target: tPkt, participant: uuid(403) }));
  assert.ok(await h.route({ target: tRemote, participant: uuid(404) }));

  await h.lending.self['agents.revoke']({ grant: gA });
  assert.equal(await h.route({ target: tA, participant: uuid(401), renew: true }), null);

  h.packets.revokePacket(packet.packetId);
  h.packets.applyAdjustment({ grantId: gPkt, changeKey: `revoke:${packet.packetId}`, revision: 1 });
  assert.equal(await h.route({ target: tPkt, participant: uuid(403), renew: true }), null);

  await h.unbindMachine(F1M);
  assert.equal(await h.route({ target: tLegacy, participant: uuid(402), rootAuthor: null, renew: true }), null);

  const bridge = h.space.get(`${BRIDGE}:${REMOTE_BRIDGE_1}`);
  const removed = bridge.status.offers.shift();
  assert.equal(await h.route({ target: tRemote, participant: uuid(404), renew: true }), null);
  bridge.status.offers.unshift(removed);
  assert.equal((await h.route({ target: tRemote, participant: uuid(404), renew: true }))?.runtime.id, REMOTE_RT);
  h.reset();
  assert.equal((await h.route({ target: tRemote, participant: uuid(404), renew: true }))?.runtime.id, REMOTE_RT);
  assert.equal(h.counts.list, 0);
});

test('Accord failures throw service_unavailable; remote bridge migration (even with old bridge still alive) and plugin restart recover cleanly', async t => {
  const h = await setup(t);
  const gA = (await h.lending.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: AGY_A })).grant;
  const tLocal = targetId(MK, `${gA}\0${RT_A}`), tRemote = targetId(REMOTE_MK, `${REMOTE_GRANT}\0${REMOTE_RT}`);
  assert.ok(await h.route({ target: tLocal, participant: uuid(501) }));
  assert.ok(await h.route({ target: tRemote, participant: uuid(502) }));

  for (const code of ['service_unavailable', 'timeout', 'forbidden']) {
    h.accord.error = fail(code, 'Accord 读失败');
    await assert.rejects(h.route({ target: tRemote, participant: uuid(502), renew: true }), { code: 'service_unavailable', effects: 'none' });
  }
  h.accord.error = null;

  // 旧桥仍存活并保留其余 offer，同一目标迁至新桥：首次续连立即回退命中新桥并更新提示。
  const oldBridge = h.space.get(`${BRIDGE}:${REMOTE_BRIDGE_1}`);
  const [moved] = oldBridge.status.offers.splice(0, 1);
  h.space.set(`${BRIDGE}:${REMOTE_BRIDGE_2}`, bridgeRec(REMOTE_BRIDGE_2, [moved]));
  assert.equal((await h.route({ target: tRemote, participant: uuid(502), renew: true }))?.runtime.id, REMOTE_RT);
  h.reset();
  assert.equal((await h.route({ target: tRemote, participant: uuid(502), renew: true }))?.runtime.id, REMOTE_RT);
  assert.equal((await h.route({ target: tRemote, participant: uuid(503), renew: false }))?.runtime.id, REMOTE_RT);
  assert.deepEqual([h.counts.list, h.counts.binds.map(one => one.bridge)], [0, [REMOTE_BRIDGE_2]]);

  h.lending.stop();
  const restarted = await setup(t, { dir: h.dir });
  assert.equal((await restarted.route({ target: tLocal, participant: uuid(501), renew: true }))?.runtime.id, RT_A);
  restarted.reset();
  assert.equal((await restarted.route({ target: tLocal, participant: uuid(501), renew: true }))?.runtime.id, RT_A);
  assert.deepEqual([restarted.counts.list, restarted.counts.listAgentGrants], [0, 0]);
});
