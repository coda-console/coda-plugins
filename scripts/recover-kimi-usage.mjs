// Offline only. Read an audited export of missing turns with metadata-only wire events.
// No access to the host database, plugin state or session directories. Fail the entire
// batch on ambiguity. Only bucket dimensions and totals may leave the repair tool.
import { readFileSync } from 'node:fs';
import { wireUsage, sumUsage, withUsage } from '../plugins/kimi/agent/usage.mjs';
import { BUCKET_MS, FIELDS, recoverBuckets } from '../plugins/token-board/lib/usage.mjs';

function requireMatch(ok) {
  if (!ok) throw new Error('缺少完整、唯一且与原桶匹配的 Kimi 回合记录，取消补算');
}

// A usage.record carries no turn ID. Require an isolated span from one main
// agent.turn.started through the matching turn.ended, with exactly one user prompt.
function singleTurn({ createdAt, endedAt, asked, events }) {
  let id, lastTime, announced, ended = false, counts;
  requireMatch(Number.isSafeInteger(createdAt) && Number.isSafeInteger(endedAt) && createdAt <= endedAt);
  for (const event of events) {
    if (event.type === 'agent.turn.started') {
      requireMatch(announced === undefined && id === undefined && Number.isSafeInteger(event.turnId) && event.turnId >= 0);
      announced = event.turnId;
    } else if (event.type === 'turn.prompt') {
      requireMatch(announced !== undefined && announced === event.turnId);
      requireMatch(id === undefined && event.agentId === 'main' && event.origin?.kind === 'user' &&
        Number.isSafeInteger(event.time) && event.time >= createdAt && event.time <= endedAt);
      id = event.turnId;
      lastTime = event.time;
    } else if (event.type === 'usage.record') {
      requireMatch(id !== undefined && !ended && event.agentId === 'main' && event.usageScope === 'turn');
      requireMatch(event.model === asked && (event.turnId == null || event.turnId === id));
      requireMatch(Number.isSafeInteger(event.time) && event.time >= lastTime);
      lastTime = event.time;
      const next = wireUsage(event.usage);
      requireMatch(next && Object.keys(next).length === 4);
      counts = sumUsage(counts, next);
    } else if (event.type === 'turn.ended') {
      requireMatch(id !== undefined && !ended && event.agentId === 'main' && event.turnId === id &&
        event.reason === 'completed' && Number.isSafeInteger(event.time) &&
        event.time >= lastTime && Math.abs(endedAt - event.time) <= 2000);
      ended = true;
    }
  }
  const usage = withUsage({ result: {} }, counts).result.usage;
  requireMatch(ended && usage?.totalTokens > 0);
  return { id, usage };
}

export function recoverKimi({ sourceId, groups }) {
  const spans = new Set(), turns = new Set();
  requireMatch(typeof sourceId === 'string' && sourceId && Array.isArray(groups) && groups.length);
  const buckets = groups.map(({ bucket, missing }) => {
    const { start, person, agent, asked, service, served } = bucket;
    requireMatch(agent === 'kimi' && asked === 'kimi-code/k3.1-pro' && !service && !served && !bucket.model &&
      typeof person === 'string' && Number.isSafeInteger(start) && start % BUCKET_MS === 0 &&
      FIELDS.every(key => Number.isSafeInteger(bucket[key]) && bucket[key] >= 0) &&
      missing.length > 0 && missing.length <= bucket.turns - bucket.reportedTurns);
    let sum;
    for (const turn of missing) {
      const { sessionId, turnId, endedAt } = turn;
      requireMatch(typeof sessionId === 'string' && sessionId &&
        typeof turnId === 'string' && turnId && !turns.has(turnId) &&
        turn.person === person && turn.asked === asked && turn.agent === agent &&
        turn.stopReason === 'end_turn' && turn.usage === null && Math.floor(endedAt / BUCKET_MS) * BUCKET_MS === start);
      const { id, usage } = singleTurn(turn);
      const span = JSON.stringify([sessionId, id]);
      requireMatch(!spans.has(span));
      spans.add(span);
      turns.add(turnId);
      sum = sumUsage(sum, usage);
    }
    return { start, person, agent, asked, service, served, recovered: missing.length,
      before: Object.fromEntries(FIELDS.map(key => [key, bucket[key]])),
      input: sum.inputTokens, output: sum.outputTokens, cacheRead: sum.cachedReadTokens, cacheWrite: sum.cachedWriteTokens };
  });
  const recovery = { sourceId, buckets };
  const original = groups.map(group => group.bucket);
  const result = recoverBuckets(original, sourceId, recovery);
  requireMatch(result.every((row, i) => row !== original[i]));
  return recovery;
}

if (import.meta.main) {
  const recovery = recoverKimi(JSON.parse(readFileSync(0, 'utf8')));
  process.stdout.write(JSON.stringify(recovery) + '\n');
}
