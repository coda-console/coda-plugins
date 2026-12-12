import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recoverKimi } from '../../../scripts/recover-kimi-usage.mjs';
import { recoverBuckets } from '../../../plugins/token-board/lib/usage.mjs';
import { summarize } from '../../../plugins/token-board/lib/merge.mjs';
import { A, DAY, X, usageOf } from './boards.mjs';

const key = { person: A, agent: 'kimi', asked: 'kimi-code/k3.1-pro' };
const bucket = { ...key, start: DAY, served: null, service: null, turns: 1, reportedTurns: 0,
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const missing = {
  ...key, sessionId: 'session', turnId: 'turn', createdAt: DAY, endedAt: DAY + 30000, stopReason: 'end_turn', usage: null,
  events: [
    { type: 'agent.turn.started', turnId: 0 },
    { type: 'turn.prompt', agentId: 'main', time: DAY + 1000, origin: { kind: 'user' }, turnId: 0 },
    { type: 'usage.record', time: DAY + 2000, agentId: 'main', usageScope: 'turn', model: key.asked, usage: { inputOther: 10, output: 4, inputCacheRead: 100, inputCacheCreation: 0 } },
    { type: 'step.end', usage: { inputOther: 10, output: 4, inputCacheRead: 100, inputCacheCreation: 0 } },
    { type: 'usage.record', time: DAY + 2000, agentId: 'main', usageScope: 'turn', model: key.asked, usage: { inputOther: 20, output: 5, inputCacheRead: 200, inputCacheCreation: 0 } },
    { type: 'turn.ended', agentId: 'main', turnId: 0, time: DAY + 29999, reason: 'completed' },
  ],
};
const sourceId = 'machine-1';
const recover = (turn = missing, row = bucket) => recoverKimi({ sourceId, groups: [{ bucket: row, missing: [turn] }] });

test('补算只输出桶，重复运行保持相同金额和用量', () => {
  const recovery = recover();
  assert.deepEqual(recovery, recover());
  assert.ok(!JSON.stringify(recovery).includes('session'));
  const buckets = recoverBuckets([bucket], sourceId, recovery);
  assert.deepEqual(recoverBuckets(buckets, sourceId, recovery), buckets);
  const { mine } = summarize(usageOf(X, { author: A, sourceId, buckets }), {
    from: DAY, to: DAY + 86400000, prices: { 'moonshot/kimi-k3.1-pro': [2, 10, 0.2, 2] },
  });
  assert.equal(mine.totalTokens, 339);
  assert.equal(mine.cost, 210 / 1e6);
  assert.equal(mine.turns, 1);
});

test('补算拒绝跨身份、跨桶、已有用量、重复、混合、不完整或异常事件', () => {
  const events = missing.events;
  for (const change of [{ person: '' }, { endedAt: DAY + 600000 }, { stopReason: 'cancelled' }, { usage: {} },
    { events: events.slice(0, -1) }, { events: [...events, ...events] },
    { events: events.with(1, { ...events[1], origin: { kind: 'cron_job' } }) },
    { events: events.with(2, { ...events[2], usage: { output: -1 } }) },
    { events: events.with(2, { ...events[2], agentId: 'sub' }) },
    { events: events.with(2, { ...events[2], model: 'other' }) },
    { events: events.with(-1, { ...events.at(-1), turnId: 2 }) }]) {
    assert.throws(() => recover({ ...missing, ...change }), /取消补算/);
  }
  for (const change of [{ turns: 0 }, { input: -1 }, { reportedTurns: 1 }]) {
    assert.throws(() => recover(missing, { ...bucket, ...change }), /取消补算/);
  }
  const group = { bucket, missing: [missing] };
  assert.throws(() => recoverKimi({ sourceId, groups: [group, group] }), /取消补算/);
});

test('同桶只补缺失的回合，原始计数、回合数或上报数变化时停止补算', () => {
  const prior = { ...bucket, turns: 3, reportedTurns: 1, input: 1200, cacheRead: 20 };
  const recovery = recover(missing, prior);
  const [row] = recoverBuckets([prior], sourceId, recovery);
  assert.deepEqual(row, { ...prior, input: 1230, output: 9, cacheRead: 320, reportedTurns: 2 });
  for (const change of [{ input: 1201 }, { turns: 4 }, { reportedTurns: 2 }, { cacheRead: 21 }]) {
    const changed = { ...prior, ...change };
    assert.deepEqual(recoverBuckets([changed], sourceId, recovery), [changed]);
  }
});

test('同一会话按不同主轮配对，重复使用同一日志片段时整批拒绝', () => {
  const other = { ...missing, turnId: 'other', events: missing.events.map(e => e.turnId === 0 ? { ...e, turnId: 1 } : e) };
  const group = { bucket: { ...bucket, turns: 2 }, missing: [missing, other] };
  assert.equal(recoverKimi({ sourceId, groups: [group] }).buckets[0].recovered, 2);
  other.events = missing.events;
  assert.throws(() => recoverKimi({ sourceId, groups: [group] }), /取消补算/);
});
