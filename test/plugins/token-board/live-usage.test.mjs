// 本机的实时用量怎么合：对着协议的用例（coda-protocol 的 vectors/live-usage.json 的 held）逐步核对没入账的那部分，再核对整份总数在入账前后、半途打开时都对。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { LiveUsage, pendingRows } from '../../../plugins/token-board/lib/live-usage.mjs';

const VECTORS = new URL('./live-usage-held.json', import.meta.url), PACKAGED = new URL('../../../node_modules/@coda-console/protocol/vectors/live-usage.json', import.meta.url);
const { held: CASES } = JSON.parse(readFileSync(VECTORS, 'utf8'));
const FIELDS = { input: 'inputTokens', output: 'outputTokens', cacheRead: 'cachedReadTokens', cacheWrite: 'cachedWriteTokens' };
const AT = Date.parse('2027-01-01T00:20:00Z'), SPAN = 600_000;
const session = { key: 1, person: '', agent: 'claude', model: 'claude-sonnet-5-5', running: true, said: null };

// 行按型号与十分钟归好，四项都是 0 的不要。
const sorted = rows => rows.filter(row => Object.keys(FIELDS).some(field => row[field])).map(({ start, service, asked, served, model, input, output, cacheRead, cacheWrite }) => JSON.stringify({ start, service, asked, served, model, input, output, cacheRead, cacheWrite })).sort();
const expected = held => sorted((held?.breakdown ?? []).map(item => ({ start: Math.floor(Date.parse(item.at) / SPAN) * SPAN, service: item.service ?? null, asked: item.asked ?? null, served: item.served ?? null, model: item.model ?? null,
  ...Object.fromEntries(Object.entries(FIELDS).map(([field, name]) => [field, item[name] ?? 0])) })));
// 后端收到这一条以后给流里的帧：说的给 `session`，入账的给 `counted`（不合格式、没报的是 null），进程没了给 `said: null`。
const valid = usage => (usage?.breakdown?.length || (usage && !usage.breakdown && Object.values(FIELDS).some(name => usage[name] !== undefined)) ? usage : null);
function frameOf({ receive, exit }) {
  if (exit) return { type: 'session', at: AT, ...session, running: false, said: null };
  const coda = receive.params?.update?._meta?.coda;
  if (receive.method === 'session/update') return coda && 'liveUsage' in coda ? { type: 'session', at: AT, ...session, said: coda.liveUsage && { at: AT, usage: coda.liveUsage } } : null;
  const usage = receive.result?.usage ?? receive.error?.data?._meta?.coda?.usage ?? receive.params?.usage;
  return { type: 'counted', at: AT, key: 1, usage: valid(usage), buckets: [] };
}
// 哪些实时用量不认（子会话发的、别的种类里带的、不合格式的）由后端挡掉，到不了流里。
const KEPT_OUT = ['子会话 ID 发的不认', '别的 sessionUpdate 种类里带的不认', '不合格式的丢弃，上一份不动'];
const reversed = usage => (usage?.breakdown ? { ...usage, breakdown: usage.breakdown.toReversed() } : usage);

test('协议包里有这份用例时，和这里的一样', { skip: !existsSync(PACKAGED) }, () => {
  assert.deepEqual(CASES, JSON.parse(readFileSync(PACKAGED, 'utf8')).held);
});
for (const { name, steps } of CASES.filter(one => !KEPT_OUT.includes(one.name))) {
  test(`协议用例：${name}（按时间从早到晚传入，和倒着传入，结果一样）`, () => {
    for (const order of [usage => usage, reversed]) {
      const live = new LiveUsage();
      live.take({ type: 'snapshot', at: AT, buckets: [], sessions: [session] });
      for (const step of steps) {
        const frame = frameOf(step);
        if (frame) live.take({ ...frame, ...(frame.said && { said: { ...frame.said, usage: order(frame.said.usage) } }), ...(frame.usage && { usage: order(frame.usage) }) });
        assert.deepEqual(sorted(live.pending), expected(step.held), JSON.stringify(step));
      }
    }
  });
}

const item = (model, at, input, output = 0) => ({ model, at: new Date(at).toISOString(), inputTokens: input, outputTokens: output });
const cell = (start, model, input, output = 0, turns = 0) => ({ start, person: '', agent: 'claude', service: null, asked: null, served: null, model, input, output, cacheRead: 0, cacheWrite: 0, turns, reportedTurns: turns });
const total = live => [...live.counted, ...live.pending].reduce((sum, row) => sum + row.input + row.output + row.cacheRead + row.cacheWrite, 0);
const T0 = Date.parse('2027-01-01T00:00:00Z');

test('一份用量入账：没入账的减掉多少，已入账的就多多少，总数不变；没报用量的入账只换行，别的不动', () => {
  const live = new LiveUsage(), usage = { breakdown: [item('m', T0 + 1000, 700, 300), item('m', T0 + SPAN + 1000, 300, 100)] };
  live.take({ type: 'snapshot', at: AT, buckets: [cell(T0, 'm', 1000)], sessions: [{ ...session, said: { at: AT, usage } }] });
  assert.equal(total(live), 2400);
  live.take({ type: 'counted', at: AT, key: 1, usage, buckets: [cell(T0, 'm', 1700, 300, 1), cell(T0 + SPAN, 'm', 300, 100)] });
  assert.equal(total(live), 2400);
  assert.deepEqual(live.pending, []);
  live.take({ type: 'counted', at: AT, key: 1, usage: null, buckets: [cell(T0, 'm', 1700, 300, 2)] });
  assert.equal(total(live), 2400);
  assert.equal(live.counted.reduce((sum, row) => sum + row.turns, 0), 2, '同一行整行覆盖，不累加');
});

test('在入账之后、Agent 补报之前打开：和一直开着的读到的一样，整份交出与只交一部分都是', () => {
  const said = { at: AT, usage: { breakdown: [item('m', T0 + 1000, 700, 300), item('m', T0 + SPAN + 1000, 300, 100)] } };
  for (const handed of [said.usage, { breakdown: [item('m', T0 + 1000, 700, 300)] }]) {
    const buckets = handed.breakdown.map(one => cell(Math.floor(Date.parse(one.at) / SPAN) * SPAN, 'm', one.inputTokens, one.outputTokens, 1));
    const always = new LiveUsage(), late = new LiveUsage();
    always.take({ type: 'snapshot', at: AT, buckets: [], sessions: [{ ...session, said }] });
    always.take({ type: 'counted', at: AT, key: 1, usage: handed, buckets });
    late.take({ type: 'snapshot', at: AT, buckets, sessions: [{ ...session, key: 9, said, counted: [handed] }] });
    assert.equal(total(late), 1400);
    assert.deepEqual([sorted(late.pending), sorted(late.counted)], [sorted(always.pending), sorted(always.counted)]);
    // 随后补报准确的那一份：以新的为准，之前入账的不再减。
    const rest = { breakdown: [item('m', T0 + SPAN + 1000, 320, 100)] };
    for (const [live, key] of [[always, 1], [late, 9]]) live.take({ type: 'session', at: AT, ...session, key, said: { at: AT, usage: rest } });
    assert.deepEqual(sorted(late.pending), sorted(always.pending));
    assert.equal(late.pending[0].input, 320);
  }
});

test('又来一份快照：此前的行和会话整个换掉', () => {
  const live = new LiveUsage();
  live.take({ type: 'snapshot', at: AT, buckets: [cell(T0, 'm', 1000), cell(T0, 'gone', 5)], sessions: [{ ...session, said: { at: AT, usage: { asked: 'm', inputTokens: 50 } } }, { ...session, key: 2 }] });
  live.take({ type: 'snapshot', at: AT, buckets: [cell(T0, 'm', 1100)], sessions: [{ ...session, key: 2 }] });
  assert.equal(total(live), 1100);
  assert.equal(live.running.length, 1);
});

test('没写时刻的算在收到的时候，写得比收到还晚的也夹到那时；没有分项、没写型号的记在会话的型号上', () => {
  const at = T0 + 3 * SPAN + 5;
  assert.deepEqual(pendingRows({ ...session, said: { at, usage: { breakdown: [{ model: 'm', inputTokens: 1 }, { model: 'm', at: new Date(at + SPAN * 9).toISOString(), inputTokens: 2 }] } } }).map(row => row.start), [T0 + 3 * SPAN, T0 + 3 * SPAN]);
  const [row] = pendingRows({ ...session, said: { at, usage: { inputTokens: 7 } } });
  assert.deepEqual([row.asked, row.model, row.input], ['claude-sonnet-5-5', null, 7]);
});

test('在跑的会话算在它最近一次用量写的型号上：还没有用量的按会话的型号，说没有未交出的以后仍是上一次那个，停了就不算', () => {
  const live = new LiveUsage(), names = () => live.running.map(row => row.model ?? row.asked);
  live.take({ type: 'snapshot', at: AT, buckets: [], sessions: [session] });
  assert.deepEqual(names(), ['claude-sonnet-5-5']);
  live.take({ type: 'session', at: AT, ...session, said: { at: AT, usage: { breakdown: [item('late', T0 + 9000, 1), item('early', T0 + 1000, 900)] } } });
  assert.deepEqual(names(), ['late']);
  live.take({ type: 'session', at: AT, ...session, said: null });
  assert.deepEqual(names(), ['late']);
  live.take({ type: 'session', at: AT, ...session, running: false, said: null });
  assert.deepEqual(names(), []);
});
