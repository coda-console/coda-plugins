// 借用侧的好友额度（lib/borrowed-quota.mjs）：经好友流读出借方脱敏的额度，缓存、节流、撤权清理，投影成资源看板记录。
// 时钟与定时器都是注入的假的，测试里没有真的等待。
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resourceRecordsProblem } from '@coda-console/protocol/validate';
import { createAgentGateway } from '../../../plugins/friends/lib/agent-gateway.mjs';
import { BRIDGE } from '../../../plugins/friends/lib/agent-lending.mjs';
import { COOLDOWN_MS, RECOVER_MS, TIMEOUT_MS, createBorrowedQuota, projectResourceRecords } from '../../../plugins/friends/lib/borrowed-quota.mjs';
import { createTransitRuntimes } from '../../../plugins/friends/lib/transit-runtime.mjs';
import { KIND_AGENTS, KIND_AGENT_TARGETS, agentTargetsRecord, agentsRecord } from '../../../plugins/friends/lib/rpc-format.mjs';
import { runResourceCommand } from '../../helpers/resources.mjs';

const START = Date.parse('2026-12-06T00:00:00Z'), HOUR = 3_600_000;
const iso = ms => new Date(ms).toISOString();
const GRANT = '3f2b8c1e-4d5a-4e6f-8a7b-9c0d1e2f3a4b', GRANT2 = '3f2b8c1e-4d5a-4e6f-8a7b-9c0d1e2f3a4c';
const RUNTIME = '4a2b8c1e-4d5a-4e6f-8a7b-9c0d1e2f3a41', BRIDGE_ID = '5a2b8c1e-4d5a-4e6f-8a7b-9c0d1e2f3a42';
const SECRET = 'someone@example.com';

// 假时钟与假定时器：`advance` 把时间推进并触发到期的定时器。
function clock() {
  let at = START;
  const pending = new Set();
  const timers = {
    setTimeout(fn, ms) { const handle = { fn, due: at + ms }; pending.add(handle); return handle; },
    clearTimeout(handle) { pending.delete(handle); },
  };
  return { timers, now: () => at, pending,
    async advance(ms) {
      at += ms;
      for (const handle of [...pending].filter(one => one.due <= at)) { pending.delete(handle); handle.fn(); }
      await new Promise(resolve => setImmediate(resolve));
    } };
}

const target = (more = {}) => ({ targetId: 'target-1', providerId: RUNTIME, grant: GRANT, bridge: BRIDGE_ID, channel: 'node:friend', scope: 'scope/x',
  friend: `ed25519:${'f'.repeat(64)}`, friendName: '小明', label: 'Antigravity · Studio', agent: 'antigravity', location: '好友 · Studio', available: true, shareQuota: true, ...more });
const summary = (windows, more = {}) => ({ status: 'ok', observedAt: iso(START - 60_000), windows, ...more });
const five = resetsAt => ({ label: '5 小时', remainingFraction: 0.4, resetsAt });

// `answers`：依次给出的应答（函数、对象或错误，最后一个重复使用）；openStream 的参数都记下来。
function rig({ targets: initial = [target()], answers = [], ...options } = {}) {
  const time = clock(), h = { targets: initial, opened: [], replaced: [], queries: [], answers, time };
  const coda = {
    async openStream(ref, name, params) {
      h.opened.push({ ref, name, ...params });
      const next = h.answers.length > 1 ? h.answers.shift() : h.answers[0];
      const value = typeof next === 'function' ? await next(params) : next;
      if (value instanceof Error) throw value;
      return value instanceof Response ? value : new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    async replace(kind, records) { assert.equal(kind, 'coda/resource@1'); h.replaced.push(structuredClone(records)); },
    async query(ref, operation, input) { h.queries.push({ ref, operation, input }); return h.executions(input); },
  };
  h.quota = createBorrowedQuota(coda, { targets: () => h.targets, timers: time.timers, now: time.now, log: () => {}, ...options });
  return h;
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const lastRecords = h => h.replaced.at(-1);
const valuesOf = h => lastRecords(h)[0].spec.resources[0].values;
const coded = (code, message = code) => Object.assign(new Error(message), { code, effects: 'none' });

test('a shared target is read once through the authenticated friend stream: the lender\'s windows are cached and published, only the whitelisted fields', async () => {
  const h = rig({ answers: [summary([five(iso(START + 5 * HOUR)), { label: '7 天', remainingFraction: null, resetsAt: iso(START + HOUR), email: SECRET }], { account: SECRET })] });
  const list = await h.quota.refresh({ force: true });
  assert.equal(h.opened.length, 1);
  const [call] = h.opened;
  assert.deepEqual([call.ref, call.name, call.suffix, call.search], [{ kind: 'coda/accord@1', id: 'local' }, 'friend',
    `/node%3Afriend/scope%2Fx/${encodeURIComponent(BRIDGE)}/${BRIDGE_ID}/streams/quota-summary`, `?grant=${GRANT}`]);
  assert.deepEqual(list[0].quota.windows, [{ label: '5 小时', remainingFraction: 0.4, resetsAt: iso(START + 5 * HOUR) },
    { label: '7 天', remainingFraction: null, resetsAt: iso(START + HOUR) }]);
  assert.ok(!JSON.stringify([list, h.replaced]).includes(SECRET));
  assert.deepEqual(valuesOf(h), [{ label: '5 小时', value: '剩余 40%', fraction: 0.4, time: iso(START + 5 * HOUR) }, { label: '7 天', value: '未知' }]);
});

test('queries of one target in flight share one promise; the cooldown holds automatic refreshes and a forced one passes it', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = rig({ answers: [async () => { await gate; return summary([five(iso(START + 5 * HOUR))]); }] });
  const first = h.quota.refresh({ targetId: 'target-1' }), second = h.quota.refresh({ targetId: 'target-1', force: true });
  await settle();
  assert.equal(h.opened.length, 1, '进行中的共用一次请求');
  release();
  await Promise.all([first, second]);
  assert.equal(h.opened.length, 1);
  await h.quota.refresh({ targetId: 'target-1' });
  await h.time.advance(COOLDOWN_MS - 1);
  await h.quota.refresh({ targetId: 'target-1' });
  assert.equal(h.opened.length, 1, '冷却内的自动刷新不请求');
  await h.quota.refresh({ targetId: 'target-1', force: true });
  assert.equal(h.opened.length, 2, '手动刷新不看冷却');
  await h.time.advance(COOLDOWN_MS - 1);
  await h.quota.refresh({ targetId: 'target-1' });
  assert.equal(h.opened.length, 2);
  await h.time.advance(1);
  await h.quota.refresh({ targetId: 'target-1' });
  assert.equal(h.opened.length, 3, '冷却过了又可以自动刷新');
});

test('a target that does not share its quota is never asked, by any path', async () => {
  const h = rig({ targets: [target({ shareQuota: false })], answers: [summary([five(iso(START + HOUR))])] });
  h.quota.sync();
  await h.quota.refresh({ force: true });
  await h.quota.refresh({ targetId: 'target-1', force: true });
  assert.equal(h.opened.length, 0);
  assert.deepEqual(h.quota.list().map(one => [one.shareQuota, one.quota]), [[false, null]]);
  await settle();
  assert.deepEqual(h.replaced, [[]], '没有开分享的借用，资源看板上没有记录');
});

test('a target that appears is read once by the sync, and a later sync does not read it again', async () => {
  const h = rig({ answers: [summary([five(iso(START + HOUR))])] });
  h.quota.sync();
  await settle();
  h.quota.sync();
  await settle();
  assert.equal(h.opened.length, 1);
  assert.equal(h.quota.list()[0].quota.status, 'ok');
});

test('an unreachable friend keeps the last reading and its time with the failure; one never read says so; a timeout is cut at the limit', async () => {
  const h = rig({ answers: [summary([five(iso(START + 5 * HOUR))]), coded('service_unavailable', '好友不在线')] });
  await h.quota.refresh({ force: true });
  const { observedAt } = h.quota.list()[0].quota;
  await h.quota.refresh({ force: true });
  const kept = h.quota.list()[0].quota;
  assert.deepEqual([kept.status, kept.observedAt, kept.windows.length, kept.error.code], ['ok', observedAt, 1, 'offline']);
  assert.deepEqual(valuesOf(h).map(one => one.value), ['剩余 40%', '暂时读不到，显示上次读数']);

  // 超时：请求挂住（不理会 signal），到了时限就放弃。
  h.answers.splice(0, h.answers.length, () => new Promise(() => {}));
  const slow = h.quota.refresh({ force: true });
  await settle();
  await h.time.advance(TIMEOUT_MS);
  await slow;
  assert.equal(h.opened.at(-1).signal.aborted, true);
  assert.equal(h.quota.list()[0].quota.error.code, 'timeout');
  assert.equal(h.quota.list()[0].quota.windows.length, 1, '读数还在');

  const fresh = rig({ answers: [coded('timeout')] });
  await fresh.quota.refresh({ force: true });
  assert.equal(fresh.quota.list()[0].quota.status, 'failed');
  assert.deepEqual(lastRecords(fresh), [], '从没读到过数据的不占看板');
});

test('forbidden and not_found from the lender clear the reading at once and republish', async () => {
  for (const code of ['forbidden', 'not_found']) {
    const h = rig({ answers: [summary([five(iso(START + 5 * HOUR))]), coded(code)] });
    await h.quota.refresh({ force: true });
    assert.equal(valuesOf(h)[0].fraction, 0.4);
    await h.quota.refresh({ force: true });
    const { quota } = h.quota.list()[0];
    assert.deepEqual([quota.status, quota.windows, quota.observedAt], ['denied', [], undefined], code);
    assert.deepEqual(lastRecords(h), [], '被拒的不留在看板上');
  }
  const status = rig({ answers: [new Response('no', { status: 403 })] });
  await status.quota.refresh({ force: true });
  assert.equal(status.quota.list()[0].quota.status, 'denied');
});

test('a target gone from the directory, or no longer shared, loses its reading at once, and nothing is left on the board', async () => {
  const h = rig({ targets: [target(), target({ targetId: 'target-2', grant: GRANT2 })], answers: [summary([five(iso(START + HOUR))])] });
  await h.quota.refresh({ force: true });
  assert.equal(lastRecords(h)[0].spec.resources.length, 2);
  h.targets = [target({ shareQuota: false }), target({ targetId: 'target-2', grant: GRANT2 })];
  h.quota.sync();
  await settle();
  assert.equal(h.quota.list()[0].quota, null);
  assert.deepEqual(lastRecords(h)[0].spec.resources.map(one => one.name), ['小明 · Antigravity · Studio']);
  h.targets = [];
  h.quota.sync();
  await settle();
  assert.deepEqual(lastRecords(h), []);
  assert.deepEqual(h.quota.list(), []);
});

test('a window past its reset is unknown with no fraction, on the board and in the list; the first future reset republishes once', async () => {
  const h = rig({ answers: [summary([{ label: '5 小时', remainingFraction: 0.5, resetsAt: iso(START + HOUR) }, { label: '7 天', remainingFraction: 0.8, resetsAt: iso(START + 10 * HOUR) },
    { label: '已过', remainingFraction: 0.9, resetsAt: iso(START - HOUR) }])] });
  await h.quota.refresh({ force: true });
  assert.deepEqual(valuesOf(h).map(one => one.value), ['剩余 50%', '剩余 80%', '未知']);
  assert.equal(h.time.pending.size, 1, '一个定时器等最早的重置点');
  const before = h.replaced.length;
  await h.time.advance(HOUR);
  assert.equal(h.replaced.length, before + 1);
  assert.deepEqual(valuesOf(h), [{ label: '5 小时', value: '未知' }, { label: '7 天', value: '剩余 80%', fraction: 0.8, time: iso(START + 10 * HOUR) }, { label: '已过', value: '未知' }]);
  assert.deepEqual(h.quota.list()[0].quota.windows.map(one => one.remainingFraction), [null, 0.8, null]);
  // 失败后保留的读数也一样。
  h.answers.splice(0, h.answers.length, coded('timeout'));
  await h.time.advance(HOUR * 10);
  await h.quota.refresh({ force: true });
  assert.ok(valuesOf(h).every(one => one.fraction === undefined && one.time === undefined));
  h.quota.close();
  assert.equal(h.time.pending.size, 0, 'close 清掉定时器');
});

test('close cancels a request in flight and clears every timer, and nothing is written after it', async () => {
  const h = rig({ answers: [() => new Promise(() => {})] });
  const asked = h.quota.refresh({ force: true });
  await settle();
  assert.equal(h.time.pending.size, 1, '请求的时限定时器');
  h.quota.close();
  await asked;
  assert.equal(h.opened[0].signal.aborted, true);
  assert.equal(h.time.pending.size, 0);
  await h.time.advance(TIMEOUT_MS * 2);
  assert.deepEqual([h.quota.list()[0].quota, h.replaced], [null, []]);
});

test('a scan still reading the executions when it is closed asks nobody and arms no timer afterwards', async () => {
  const h = rig({ answers: [summary([five(iso(START + HOUR))])] }), reading = Promise.withResolvers();
  h.executions = () => reading.promise;
  const scanned = h.quota.scan();
  await settle();
  h.quota.close();
  reading.resolve({ facts: [{ providerId: RUNTIME, executionId: 'e1', authorizationId: GRANT, state: 'completed', endedAt: START }], more: false });
  await scanned;
  assert.deepEqual([h.opened.length, h.time.pending.size], [0, 0]);
});

test('a target switched off and on again: the old request is cancelled and never writes back, and a new one is made', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = rig({ answers: [async () => { await gate; return summary([{ label: '旧', remainingFraction: 0.1 }]); }, summary([five(iso(START + HOUR))])] });
  const old = h.quota.refresh({ force: true });
  await settle();
  h.targets = [target({ shareQuota: false })];
  h.quota.sync();
  await old;
  assert.equal(h.opened[0].signal.aborted, true);
  assert.equal(h.time.pending.size, 0);
  h.targets = [target()];
  h.quota.sync();
  await settle();
  assert.equal(h.opened.length, 2, '重新开启后马上发新请求');
  assert.equal(h.opened[1].signal.aborted, false);
  release();
  await settle();
  assert.deepEqual(h.quota.list()[0].quota.windows.map(one => one.label), ['5 小时'], '旧请求的读数没有回写');
});

test('the executions of this machine: the first scan only takes the baseline; a new terminal one of a shared target refreshes it with the cooldown', async () => {
  const h = rig({ answers: [summary([five(iso(START + 5 * HOUR))])] });
  const fact = (executionId, state, more = {}) => ({ providerId: RUNTIME, executionId, authorizationId: GRANT, state, ...more });
  let facts = [fact('e1', 'completed'), fact('e2', 'running')];
  h.executions = ({ after, limit }) => {
    assert.equal(limit, 50);
    if (!after) return { facts: facts.slice(0, 2), more: facts.length > 2 };
    assert.deepEqual(after, { providerId: facts[1].providerId, executionId: facts[1].executionId });
    return { facts: facts.slice(2), more: false };
  };
  await h.quota.scan();
  assert.equal(h.opened.length, 0, '基线不刷新');
  await h.quota.scan();
  assert.equal(h.opened.length, 0);
  // e2 结束，e3 是另一个授权的，e4 对上；翻页读全。
  facts = [fact('e1', 'completed'), fact('e2', 'failed'), fact('e3', 'completed', { authorizationId: GRANT2 }), fact('e4', 'cancelled')];
  await h.quota.scan();
  assert.equal(h.opened.length, 1);
  facts.push(fact('e5', 'unknown'));
  await h.quota.scan();
  assert.equal(h.opened.length, 1, '冷却内的轮后刷新不请求');
  facts.push(fact('e6', 'completed'));
  await h.time.advance(COOLDOWN_MS);
  await h.quota.scan();
  assert.equal(h.opened.length, 2);
  assert.equal(h.opened.length, 2, '冷却内的 e5 到期后补刷了一次');
  facts.push(fact('e7', 'completed', { providerId: 'other-runtime' }), fact('e8', 'running'));
  await h.time.advance(COOLDOWN_MS);
  await h.quota.scan();
  assert.equal(h.opened.length, 3, 'e6 撞冷却，到期补刷一次');
  await h.time.advance(COOLDOWN_MS);
  await h.quota.scan();
  assert.equal(h.opened.length, 3, '别的运行时、没结束的不算');
});

test('an execution that ended after the module started but before the first scan refreshes its target instead of being swallowed into the baseline', async () => {
  const h = rig({ answers: [summary([five(iso(START + 5 * HOUR))])] });
  const fact = (executionId, endedAt) => ({ providerId: RUNTIME, executionId, authorizationId: GRANT, state: 'completed', endedAt });
  h.executions = () => ({ facts: [fact('old', START - 1000), fact('new', START + 1000)], more: false });
  await h.time.advance(2000);
  await h.quota.scan();
  assert.equal(h.opened.length, 1, '启动后结束的算新，启动前的才是基线');
  await h.time.advance(COOLDOWN_MS);
  await h.quota.scan();
  assert.equal(h.opened.length, 1, '都已记下，不再重复刷');
  const baseline = rig({ answers: [summary([five(iso(START + 5 * HOUR))])] });
  baseline.executions = () => ({ facts: [fact('old', START - 1000)], more: false });
  await baseline.quota.scan();
  assert.equal(baseline.opened.length, 0);
});

test('a refresh that hits the cooldown is made once when it ends, one timer per target; force, a revoked target and close clear it', async () => {
  const fact = (executionId, more = {}) => ({ providerId: RUNTIME, executionId, authorizationId: GRANT, state: 'completed', ...more });
  const make = async () => {
    const h = rig({ answers: [summary([{ label: '5 小时', remainingFraction: 0.4 }])] });
    let facts = [];
    h.executions = () => ({ facts, more: false });
    h.finish = id => { facts = [...facts, fact(id, { endedAt: h.time.now() })]; return h.quota.scan(); };
    await h.quota.scan();
    await h.quota.refresh({ force: true });
    return h;
  };
  const h = await make();
  assert.equal(h.time.pending.size, 0);
  await h.time.advance(5000);
  await h.finish('e1');
  await h.finish('e2');
  assert.equal(h.opened.length, 1);
  assert.equal(h.time.pending.size, 1, '同一目标只留一个');
  await h.time.advance(COOLDOWN_MS - 5000 - 1);
  assert.equal(h.opened.length, 1);
  await h.time.advance(1);
  assert.equal(h.opened.length, 2, '冷却到期补刷一次');
  assert.equal(h.time.pending.size, 0);

  const forced = await make();
  await forced.finish('e1');
  await forced.quota.refresh({ force: true });
  assert.equal(forced.time.pending.size, 0, '手动刷新取消补刷');

  const revoked = await make();
  await revoked.finish('e1');
  assert.equal(revoked.time.pending.size, 1);
  revoked.targets = [target({ shareQuota: false })];
  revoked.quota.sync();
  assert.equal(revoked.time.pending.size, 0, '撤权清掉补刷');
  await revoked.time.advance(COOLDOWN_MS);
  assert.equal(revoked.opened.length, 1);

  const closed = await make();
  await closed.finish('e1');
  closed.quota.close();
  assert.equal(closed.time.pending.size, 0, 'close 清掉补刷');
});

test('a failing executions query is skipped quietly and keeps the baseline for the next scan; with no shared target nothing is queried', async () => {
  const h = rig({ answers: [summary([five(iso(START + HOUR))])] });
  let broken = true;
  h.executions = () => { if (broken) throw coded('service_unavailable'); return { facts: [{ providerId: RUNTIME, executionId: 'e1', authorizationId: GRANT, state: 'completed' }], more: false }; };
  await h.quota.scan();
  broken = false;
  await h.quota.scan();
  assert.equal(h.opened.length, 0, '失败的那一次没有当基线，成功的这一次才是');
  const none = rig({ targets: [target({ shareQuota: false })] });
  await none.quota.scan();
  assert.deepEqual(none.queries, []);
});

test('the projection: only shared targets with windows take a row, one group without identity, sign-in or buttons, within the record limits', () => {
  assert.deepEqual(projectResourceRecords([], new Map(), START), []);
  assert.deepEqual(projectResourceRecords([target({ shareQuota: false })], new Map([['target-1', { status: 'ok', windows: [{ label: 'a', remainingFraction: 0.5 }] }]]), START), []);
  assert.deepEqual(projectResourceRecords([target()], new Map(), START), [], '没读过的目标不占行');
  const targets = [target({ friendName: '长'.repeat(100) }), ...[2, 3, 4, 5, 6].map(i => target({ targetId: `target-${i}` }))];
  const cache = new Map([['target-1', { status: 'ok', windows: Array.from({ length: 8 }, (_, i) => ({ label: `窗口${i}`, remainingFraction: 0.25 })), fetchedAt: START, error: { code: 'offline', at: START } }],
    ['target-2', { status: 'denied', windows: [] }], ['target-3', { status: 'unavailable', reason: 'unsupported', windows: [] }],
    ['target-4', { status: 'failed', windows: [], error: { code: 'timeout', at: START } }],
    ['target-5', { status: 'ok', windows: [{ label: '5 小时', remainingFraction: 0.4 }], error: { code: 'offline', at: START } }]]);
  const records = projectResourceRecords(targets, cache, START);
  assert.equal(resourceRecordsProblem(records), null);
  assert.deepEqual(Object.keys(records[0]), ['key', 'spec']);
  assert.equal(records.length, 1);
  assert.deepEqual([records[0].key, records[0].spec.type, records[0].spec.title], ['borrowed', 'borrowed', '好友借用']);
  assert.equal(records[0].spec.resources.length, 2, '被拒、不支持、没读到、没读过的不占行；离线但留着上次窗口的照常显示');
  for (const resource of records[0].spec.resources) {
    assert.deepEqual(Object.keys(resource).sort(), ['buttons', 'name', 'values']);
    assert.deepEqual(resource.buttons, []);
    assert.ok(resource.values.length >= 1 && resource.values.length <= 8 && [...resource.name].length <= 80);
  }
  assert.equal(records[0].spec.resources[0].values.length, 8, '读数满格时失败标记占最后一格');
  assert.deepEqual(records[0].spec.resources[1].values.map(one => one.value), ['剩余 40%', '暂时读不到，显示上次读数']);
  assert.ok(!JSON.stringify(records).includes('identity') && !JSON.stringify(records).includes('signIn'));
});

test('more than 50 targets with data are split into same-titled records of at most 50 resources, and the 51st is not dropped', () => {
  const targets = Array.from({ length: 121 }, (_, i) => target({ targetId: `t-${i}`, label: `Agent ${i}` }));
  const cache = new Map(targets.map(one => [one.targetId, { status: 'ok', windows: [{ label: '5 小时', remainingFraction: 0.4 }] }]));
  const records = projectResourceRecords(targets, cache, START);
  assert.equal(resourceRecordsProblem(records), null);
  assert.deepEqual(records.map(one => [one.key, one.spec.title, one.spec.resources.length]), [['borrowed', '好友借用', 50], ['borrowed-2', '好友借用', 50], ['borrowed-3', '好友借用', 21]]);
  assert.equal(records[1].spec.resources[0].name, '小明 · Agent 50');
  assert.equal(records.flatMap(one => one.spec.resources).at(-1).name, '小明 · Agent 120');
});

test('what a friend answers is cleaned before it is kept: bad labels, fractions and times are dropped, nothing else is kept', async () => {
  const h = rig({ answers: [{ status: 'ok', observedAt: 'yesterday', secret: SECRET, windows: [
    { label: ' 5\n小时 ', remainingFraction: 0.5, resetsAt: 'tomorrow' }, { label: '', remainingFraction: 0.5 }, { label: 'x', remainingFraction: 7 }, null,
    ...Array.from({ length: 12 }, (_, i) => ({ label: `w${i}`, remainingFraction: 0.1 }))] }] });
  await h.quota.refresh({ force: true });
  const { quota } = h.quota.list()[0];
  assert.deepEqual(quota.windows.slice(0, 2), [{ label: '5 小时', remainingFraction: 0.5 }, { label: 'x', remainingFraction: null }]);
  assert.equal(quota.windows.length, 8);
  assert.ok(!('observedAt' in quota));
  assert.ok(!JSON.stringify(quota).includes(SECRET));
  assert.equal(resourceRecordsProblem(lastRecords(h)), null);
});

test('a relay that cached its upstream packet as paused re-reads it after the recovery cooldown, and lets downstream claims and rounds through once it is active again', async () => {
  const expiresAt = START + 3 * 24 * HOUR;
  const budget = status => ({ kind: 'packet_budget', budgetMicroUsd: 2_000_000, spentMicroUsd: 0, remainingMicroUsd: 2_000_000, expiresAt, status, unpricedTokens: 0, pendingAudit: status === 'paused_audit' });
  const h = rig({ targets: [target({ shareQuota: false, grantKind: 'packet', expiresAt })], answers: [budget('paused_audit')] });
  const transit = createTransitRuntimes({ error: (code, message) => Object.assign(new Error(message), { code }) },
    { store: null, gateway: { targets: () => h.targets }, quota: h.quota, lending: { spaceTags: async () => new Set() }, now: h.time.now });
  h.quota.sync();
  await settle();
  assert.equal(h.opened.length, 1);
  assert.equal((await transit.relayDenial('target-1'))?.code, 'upstream_unavailable', '上游暂停时拦下游');
  // 上游解除暂停：没有新的执行、目录也没变，冷却到期前不读，到期后自己再读一次并放行。
  h.answers = [budget('active')];
  await h.time.advance(RECOVER_MS - 1);
  assert.equal(h.opened.length, 1);
  await h.time.advance(1);
  await settle();
  assert.equal(h.opened.length, 2);
  assert.equal(await transit.relayDenial('target-1'), null, '上游恢复后下游不用重启或手动刷新就放行');
  assert.equal(h.time.pending.size, 0, '恢复了就不再约');
  // 离线读不到也约一次再读；不可恢复的（用完）不再约。
  h.answers = [Object.assign(new Error('好友离线'), { code: 'peer_offline' })];
  await h.quota.refresh({ force: true });
  assert.equal(h.time.pending.size, 1);
  h.answers = [budget('exhausted')];
  await h.time.advance(RECOVER_MS);
  await settle();
  assert.equal(h.quota.list()[0].packet.status, 'exhausted');
  assert.equal(h.time.pending.size, 0);
  h.quota.close();
});

test('an active packet with one round pending audit is re-read after the recovery cooldown until the lender settles it, then stops', async () => {
  const expiresAt = START + 3 * 24 * HOUR;
  const budget = pendingAudit => ({ kind: 'packet_budget', budgetMicroUsd: 2_000_000, spentMicroUsd: 100_000, remainingMicroUsd: 1_900_000, expiresAt, status: 'active', unpricedTokens: 0, pendingAudit });
  const h = rig({ targets: [target({ shareQuota: false, grantKind: 'packet', expiresAt })], answers: [budget(true)] });
  h.quota.sync();
  await settle();
  assert.deepEqual([h.opened.length, h.quota.list()[0].packet.pendingAudit, h.time.pending.size], [1, true, 1], '单笔待核算也约一次重读');
  // 出借方结清了这一轮：冷却到期自己再读，读到清掉就不再约。
  h.answers = [budget(false)];
  await h.time.advance(RECOVER_MS);
  await settle();
  assert.deepEqual([h.opened.length, h.quota.list()[0].packet.pendingAudit], [2, false]);
  assert.equal(h.time.pending.size, 0);
  h.quota.close();
});

// ——— 网关层：目录里的 shareQuota 与 catalogRevision ———

const M = `ed25519:${'a'.repeat(64)}`, F = `ed25519:${'b'.repeat(64)}`, SCOPE = 'coda-tailnet/https://controlplane.tailscale.com';
function directory(shareQuota) {
  const offer = { v: 1, target: RUNTIME, agent: 'antigravity', title: 'Antigravity', models: [], defaultModel: '', efforts: [], isolated: true };
  const spec = { agent: 'antigravity', plugin: 'antigravity', title: 'Antigravity', friendMcp: true, isolatedRuntime: offer, ...(shareQuota === undefined ? {} : { shareQuota }) };
  const built = agentTargetsRecord({ holder: F, subject: { kind: 'machine', key: M }, bridge: BRIDGE_ID, gateway: GRANT2, machineName: 'Studio', agents: [{ grant: GRANT, agent: GRANT2, label: '', spec }] });
  return { author: F, kind: built.kind, id: built.id, version: 1, body: built.body, audience: built.audience };
}
function legacyDirectory(shareQuota) {
  const offer = { v: 1, target: RUNTIME, agent: 'antigravity', title: 'Antigravity', models: [], defaultModel: '', efforts: [], isolated: true };
  const spec = { agent: 'antigravity', plugin: 'antigravity', title: 'Antigravity', friendMcp: true, isolatedRuntime: offer, shareQuota };
  const built = agentsRecord({ holder: F, grantee: M, bridge: BRIDGE_ID, agents: [{ grant: GRANT, spec }] });
  return { author: F, kind: built.kind, id: built.id, version: 1, body: built.body, audience: built.audience };
}
function gatewayRig(shareQuota, { legacy = false } = {}) {
  const h = { shareQuota, puts: [], polls: 0, time: clock() };
  const accord = { spec: { author: M }, status: { certificate: null, friends: [{ node: 'node:f', mode: 'node', scope: SCOPE, author: F, bound: true, machine: F, certified: false }] } };
  const coda = { get: async () => accord, put: async (_ref, body) => { h.puts.push(structuredClone(body)); return { id: 'gw', owner: 'o' }; }, handle: async () => ({ dispose() {} }),
    protocols: { register: () => ({ dispose() {} }) }, error: (code, message) => Object.assign(new Error(message), { code }) };
  h.gateway = createAgentGateway(coda, { pages: async ({ kind }) => ({ records: kind === (legacy ? KIND_AGENTS : KIND_AGENT_TARGETS) ? [{ ...(legacy ? legacyDirectory : directory)(h.shareQuota), local: false }] : [] }),
    onPoll: () => h.polls++, pollMs: 1000, log: () => {},
    timers: { setInterval: fn => { h.tick = fn; return 1; }, clearInterval() {} } });
  return h;
}

test('the directory carries shareQuota into the borrowed targets, and neither it nor the readings touch catalogRevision or the gateway record', async t => {
  const h = gatewayRig(true);
  t.after(() => h.gateway.stop());
  await h.gateway.start();
  const [one] = h.gateway.targets();
  assert.ok(typeof one.friendName === 'string' && one.friendName);
  assert.deepEqual(one, { targetId: one.targetId, providerId: RUNTIME, grant: GRANT, bridge: BRIDGE_ID, channel: 'node:f', scope: SCOPE,
    lender: { machine: F, name: 'Studio' }, gateway: { machine: F, channel: 'node:f' }, friend: F, friendName: one.friendName,
    label: 'Antigravity · Studio', agent: 'antigravity', location: '好友 · Studio', available: true, shareQuota: true,
    lineage: [], catalog: { agent: 'antigravity', title: 'Antigravity', models: [], defaultModel: '', efforts: [], isolated: true } });
  assert.equal(h.puts.length, 1);
  const revision = h.puts[0].status.catalogRevision;

  const quota = createBorrowedQuota({ openStream: async () => new Response(JSON.stringify(summary([five(iso(START + HOUR))]))), replace: async () => {} },
    { targets: h.gateway.targets, timers: h.time.timers, now: h.time.now, log: () => {} });
  await quota.refresh({ force: true });
  assert.equal(quota.list()[0].quota.status, 'ok');
  await h.gateway.refresh();
  assert.equal(h.puts.length, 1, '额度读数不重写网关记录');

  h.shareQuota = false;
  await h.gateway.refresh();
  assert.equal(h.gateway.targets()[0].shareQuota, false);
  h.shareQuota = undefined;
  await h.gateway.refresh();
  assert.equal(h.gateway.targets()[0].shareQuota, false);
  assert.equal(h.puts.length, 1, '分享开关变了，目录也不变');
  assert.equal(h.puts[0].status.catalogRevision, revision);
  await h.tick();
  assert.equal(h.polls, 1, '每次定时巡检叫一次 onPoll');
});

test('an old v1 directory is never a shared target, even when its spec says shareQuota: no quota is asked', async t => {
  const h = gatewayRig(true, { legacy: true });
  t.after(() => h.gateway.stop());
  await h.gateway.start();
  const targets = h.gateway.targets();
  assert.deepEqual(targets.map(one => [one.providerId, one.grant, one.shareQuota]), [[RUNTIME, GRANT, false]]);
  const opened = [];
  const quota = createBorrowedQuota({ openStream: async (...args) => { opened.push(args); throw new Error('不该请求'); }, replace: async () => {} },
    { targets: h.gateway.targets, timers: h.time.timers, now: h.time.now, log: () => {} });
  quota.sync();
  await quota.refresh({ force: true });
  assert.deepEqual(opened, []);
  assert.deepEqual(quota.records(), []);
});

test('an old v1 directory, or a v2 one without delegatedRuntime, still offers its checked isolated runtime for relaying: catalog, lineage [] and the direct route', async t => {
  for (const legacy of [true, false]) {
    const h = gatewayRig(undefined, { legacy });
    t.after(() => h.gateway.stop());
    await h.gateway.start();
    const [one] = h.gateway.targets();
    assert.deepEqual([one.lineage, one.catalog], [[], { agent: 'antigravity', title: 'Antigravity', models: [], defaultModel: '', efforts: [], isolated: true }], `legacy=${legacy}`);
    assert.deepEqual(h.gateway.binding(one.targetId), { provider: { kind: 'gateway', gateway: 'gw', machine: 'o' }, target: one.targetId, runtime: { id: RUNTIME, author: F } });
  }
});

// ——— 清单与记录命令 ———

const pluginDir = fileURLToPath(new URL('../../../plugins/friends/', import.meta.url));

test('the manifest declares the usage read, the resource implementation and the record command, and the command is executable', async () => {
  const manifest = JSON.parse(await readFile(join(pluginDir, 'package.json'), 'utf8'));
  // 结算权限仍是可选的，发红包由 grantSettlement 门禁提示升级。
  assert.equal(manifest.engines.coda, 102);
  assert.deepEqual(manifest.uses['coda/usage@1'], ['read', 'executions']);
  assert.deepEqual(manifest.optionalUses['coda/usage@1'], ['settlement']);
  assert.ok(manifest.contributes.protocolImplementations.includes('coda/resource@1'));
  assert.deepEqual(manifest.contributes.records, [{ kind: 'coda/resource@1', command: 'scripts/resource.mjs' }]);
  assert.ok(manifest.files.includes('scripts'));
  const file = join(pluginDir, 'scripts/resource.mjs');
  assert.ok((await stat(file)).mode & 0o100, '可执行');
  assert.ok((await readFile(file, 'utf8')).startsWith('#!/usr/bin/env node\n'));
});

test('the record command prints what the module answers, and fails plainly when it does not answer', async t => {
  const bin = await mkdtemp(join(tmpdir(), 'friends-resource-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  const records = projectResourceRecords([target()], new Map([['target-1', { status: 'ok', windows: [{ label: '5 小时', remainingFraction: 0.4 }] }]]), START);
  await writeFile(join(bin, 'out.json'), JSON.stringify({ targets: [], records }));
  await writeFile(join(bin, 'coda'), '#!/bin/sh\n[ "$1 $2" = "self borrowed.refresh" ] || exit 2\n[ -z "$BROKEN" ] || { echo "模块没有回答" >&2; exit 1; }\ncat "$(dirname "$0")/out.json"\n');
  await chmod(join(bin, 'coda'), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: bin };
  const ok = await runResourceCommand(pluginDir, 'scripts/resource.mjs', env);
  assert.deepEqual(ok.result, records);
  assert.equal(resourceRecordsProblem(ok.result), null);
  const broken = await runResourceCommand(pluginDir, 'scripts/resource.mjs', { ...env, BROKEN: '1' });
  assert.equal(broken.error, '模块没有回答');
});

// 红包授权：目录带 grantKind: packet。只读 packet-budget，只投影剩余美元（含待核算提示）与到期，不读也不显示出借方套餐的百分比。
test('a packet target reads only its own packet-budget and shows the remaining dollars and the expiry, never a lender plan percentage', async () => {
  const expiresAt = START + 3 * 24 * HOUR + 1;
  const budget = { kind: 'packet_budget', grant: GRANT, budgetMicroUsd: 2_000_000, spentMicroUsd: 750_000, remainingMicroUsd: 1_250_000, expiresAt,
    status: 'active', unpricedTokens: 0, pendingAudit: true, windows: [five(iso(START + HOUR))], account: SECRET };
  const h = rig({ targets: [target({ shareQuota: false, grantKind: 'packet', expiresAt })], answers: [budget] });
  const [listed] = await h.quota.refresh({ force: true });
  assert.equal(h.opened[0].suffix.endsWith('/streams/packet-budget'), true);
  assert.equal(h.opened[0].search, `?grant=${GRANT}`);
  assert.deepEqual(listed.packet, { expiresAt, budgetMicroUsd: 2_000_000, spentMicroUsd: 750_000, remainingMicroUsd: 1_250_000, status: 'active', unpricedTokens: 0,
    pendingAudit: true, fetchedAt: START });
  assert.deepEqual([listed.quota, listed.shareQuota, listed.grantKind], [null, false, 'packet']);
  const values = valuesOf(h);
  assert.deepEqual(values, [{ label: '剩余', value: '$1.25（有待核算）' }, { label: '到期', value: '剩 4 天', time: iso(expiresAt) }]);
  assert.ok(!values.some(value => 'fraction' in value) && !JSON.stringify(lastRecords(h)).includes(SECRET) && !JSON.stringify(lastRecords(h)).includes('%'));
  assert.equal(resourceRecordsProblem(lastRecords(h)), null);
  // 用尽、收回之类的状态照实写出来。
  h.answers = [{ ...budget, remainingMicroUsd: 0, status: 'exhausted', pendingAudit: false }];
  await h.quota.refresh({ force: true });
  assert.deepEqual(valuesOf(h).map(value => value.value), ['$0.00', '剩 4 天', '已用完']);
  // 转借的红包：本层还有余额但上游不可用，只写「上游不可用」，不带上游的任何读数。
  h.answers = [{ ...budget, pendingAudit: false, status: 'upstream_unavailable' }];
  const [relayed] = await h.quota.refresh({ force: true });
  assert.equal(relayed.packet.status, 'upstream_unavailable');
  assert.deepEqual(valuesOf(h).map(value => value.value), ['$1.25', '剩 4 天', '上游不可用']);
});

test('a packet offer in the directory becomes a packet target that never reads the plan quota, even if the lender wrote shareQuota', async t => {
  const time = clock(), expiresAt = START + 7 * 24 * HOUR;
  const base = directory(true);
  base.body = { ...base.body, agents: base.body.agents.map(one => ({ ...one, spec: { ...one.spec, grantKind: 'packet', packetExpiresAt: expiresAt } })) };
  const accord = { spec: { author: M }, status: { certificate: null, friends: [{ node: 'node:f', mode: 'node', scope: SCOPE, author: F, bound: true, machine: F, certified: false }] } };
  const gateway = createAgentGateway({ get: async () => accord, put: async () => ({ id: 'gw', owner: 'o' }), handle: async () => ({ dispose() {} }),
    protocols: { register: () => ({ dispose() {} }) }, error: (code, message) => Object.assign(new Error(message), { code }) },
  { pages: async ({ kind }) => ({ records: kind === KIND_AGENT_TARGETS ? [{ ...base, local: false }] : [] }), log: () => {}, timers: { setInterval: () => 1, clearInterval() {} } });
  t.after(() => gateway.stop());
  await gateway.start();
  const [one] = gateway.targets();
  assert.deepEqual([one.shareQuota, one.grantKind, one.expiresAt], [false, 'packet', expiresAt]);
  const opened = [];
  const quota = createBorrowedQuota({ openStream: async (ref, name, params) => { opened.push(params.suffix); return new Response(JSON.stringify({ kind: 'packet_budget', remainingMicroUsd: 1, expiresAt })); },
    replace: async () => {} }, { targets: gateway.targets, timers: time.timers, now: time.now, log: () => {} });
  await quota.refresh({ force: true });
  assert.deepEqual(opened.map(suffix => suffix.split('/').at(-1)), ['packet-budget']);
});

// 转借防环：经网关委托的 v2 目标带上游 lineage（旧端不带当 []）与目录规格；lineage 不合规的这一项不认。网关给本机借入它的参与者绑定。
test('a delegated directory target carries its lineage and catalog for relaying, an old end\'s lineage is [], and a malformed lineage drops the target', async t => {
  const TAG = 'ab'.repeat(16);
  const accord = { spec: { author: M }, status: { certificate: null, friends: [{ node: 'node:f', mode: 'node', scope: SCOPE, author: F, bound: true, machine: F, certified: false }] } };
  const targetsOf = async (lineage, tiers) => {
    const base = directory();
    base.body = { ...base.body, agents: base.body.agents.map(one => ({ ...one, spec: { ...one.spec, delegatedRuntime: true, ...(lineage === undefined ? {} : { lineage }),
      ...(tiers ? { isolatedRuntime: { ...one.spec.isolatedRuntime, tiers } } : {}) } })) };
    const gateway = createAgentGateway({ get: async () => accord, put: async () => ({ id: 'gw', owner: 'o' }), handle: async () => ({ dispose() {} }),
      protocols: { register: () => ({ dispose() {} }) }, error: (code, message) => Object.assign(new Error(message), { code }) },
    { pages: async ({ kind }) => ({ records: kind === KIND_AGENT_TARGETS ? [{ ...base, local: false }] : [] }), log: () => {}, timers: { setInterval: () => 1, clearInterval() {} } });
    t.after(() => gateway.stop());
    await gateway.start();
    return { targets: gateway.targets(), binding: gateway.binding };
  };
  const { targets: [one], binding } = await targetsOf([TAG]);
  assert.deepEqual([one.lineage, one.catalog], [[TAG], { agent: 'antigravity', title: 'Antigravity', models: [], defaultModel: '', efforts: [], isolated: true }]);
  assert.equal(one.label, 'Antigravity · Studio', '没写展示名时本地 label 拼着出借方设备名（只在本机用），catalog.title 不带');
  assert.deepEqual(binding(one.targetId), { provider: { kind: 'gateway', gateway: 'gw', machine: 'o' }, target: one.targetId, runtime: { id: RUNTIME, author: F } });
  assert.equal(binding('00000000-0000-4000-8000-0000000000ff'), null);
  assert.deepEqual((await targetsOf(undefined)).targets[0].lineage, []);
  assert.deepEqual((await targetsOf(['mac-mini'])).targets, []);
  const tiers = { manual: 'default', auto: null, full: null, safe: [], default: 'manual' };
  assert.deepEqual((await targetsOf([TAG], tiers)).targets[0].catalog.tiers, tiers, '上游声明的档位原样保留');
});

test('a borrowed target says which machine actually lends it and which friend channel it comes in through, kept apart when a friend hosts it for another lender', () => {
  const lender = { machine: `ed25519:${'1'.repeat(64)}`, name: '书房' }, gateway = { machine: `ed25519:${'2'.repeat(64)}`, channel: 'node:friend' };
  const h = rig({ targets: [target({ lender, gateway }), target({ targetId: 'target-2', grantKind: 'packet', shareQuota: false, lender, gateway })] });
  assert.deepEqual(h.quota.list().map(one => [one.channel, one.lender, one.gateway]), [['node:friend', lender, gateway], ['node:friend', lender, gateway]]);
  assert.deepEqual(rig({ targets: [target()] }).quota.list()[0].lender, undefined, 'an older directory without it still lists');
});
