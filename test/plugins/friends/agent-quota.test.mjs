// 出借机的额度脱敏（lib/agent-quota.mjs）：只读本机缓存，按插件归属，返回值只有白名单里的字段。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readQuotaSummary } from '../../../plugins/friends/lib/agent-quota.mjs';

const NOW = Date.parse('2026-12-06T00:00:00Z'), FUTURE = '2026-12-06T05:00:00Z', PAST = '2026-12-05T00:00:00Z';
const OBSERVED = '2026-12-05T23:00:00Z';
const quotaEntry = (plugin, accountId, windows, observedAt = OBSERVED) => ({ kind: 'coda/agent-quota@1', id: `${plugin}-${accountId}`, local: true, plugin: 'coda',
  spec: { plugin, resourceType: 'limits', accountId, windows, observedAt } });
const win = (id, label, usedFraction, resetsAt) => [id, { id, label, usedFraction, resetsAt }];
const windowsOf = (...list) => Object.fromEntries(list);
const resourceEntry = (plugin, resources, more = {}) => ({ kind: 'coda/resource@1', id: `${plugin}-account`, local: true, plugin, updatedAt: OBSERVED,
  spec: { type: 'account', title: plugin, resources, signIn: { installed: true, installable: true, input: 'authorizationCode', note: 'x' }, ...more }, status: {} });
const host = (entries, calls = []) => ({ list: async (kind, options) => { calls.push([kind, options]); return entries.filter(entry => entry.kind === kind); } });
const read = (entries, plugin, calls) => readQuotaSummary(host(entries, calls), plugin, NOW);
const KEYS = new Set(['status', 'reason', 'observedAt', 'windows']), WINDOW_KEYS = new Set(['label', 'remainingFraction', 'resetsAt']);

test('Claude: one account gives its windows, a window past its reset is unknown, and the others are what is left', async () => {
  const calls = [];
  const entry = quotaEntry('claude', 'a1b2c3', windowsOf(win('five_hour', '5 小时', 0.25, FUTURE), win('seven_day', '7 天', 0.5, PAST), win('over', '超用', 1.2, FUTURE), win('under', '负', -0.1, FUTURE)));
  const result = await read([entry, quotaEntry('codex', 'zzz', windowsOf(win('x', 'x', 0, FUTURE)))], 'claude', calls);
  assert.deepEqual(result, { status: 'ok', observedAt: OBSERVED, windows: [
    { label: '5 小时', remainingFraction: 0.75, resetsAt: FUTURE }, { label: '7 天', remainingFraction: null, resetsAt: PAST },
    { label: '超用', remainingFraction: 0, resetsAt: FUTURE }, { label: '负', remainingFraction: 1, resetsAt: FUTURE }] });
  assert.ok(!JSON.stringify(result).includes('a1b2c3'));
  assert.deepEqual(calls, [['coda/agent-quota@1', { scope: 'local' }]], '只读本机目录里已有的记录');
});

test('Claude: an account whose windows are all past are left out; no account, only past ones, or more than one live is unavailable and never guessed', async () => {
  const live = id => quotaEntry('claude', id, windowsOf(win('five_hour', '5 小时', 0.1, FUTURE)));
  const stale = id => quotaEntry('claude', id, windowsOf(win('five_hour', '5 小时', 0.1, PAST)));
  assert.deepEqual(await read([], 'claude'), { status: 'unavailable', reason: 'empty', windows: [] });
  assert.deepEqual(await read([quotaEntry('codex', 'c', windowsOf(win('a', 'a', 0, FUTURE)))], 'claude'), { status: 'unavailable', reason: 'empty', windows: [] });
  assert.deepEqual(await read([stale('a'), stale('b')], 'claude'), { status: 'unavailable', reason: 'expired', windows: [] });
  assert.deepEqual(await read([live('a'), live('b')], 'claude'), { status: 'unavailable', reason: 'ambiguous', windows: [] });
  assert.deepEqual((await read([live('a'), stale('b')], 'claude')).windows, [{ label: '5 小时', remainingFraction: 0.9, resetsAt: FUTURE }]);
});

test('Antigravity: only the readings with a 0..1 fraction are taken, one past its time is unknown, and nothing that names the account or the CLI comes out', async () => {
  const resource = { name: 'Antigravity', identity: 'me@example.com', buttons: [{ label: '打开 Console', url: 'https://example.com' }], values: [
    { label: 'Gemini 每周', value: '剩余 40%', fraction: 0.4, time: FUTURE }, { label: 'Claude 5 小时', value: '剩余 80%', fraction: 0.8, time: PAST },
    { label: 'Flash', value: '剩余 100%', fraction: 1 }, { label: '坏值', value: '?', fraction: 1.5 }, { label: 'CLI 版本', value: '1.5.20' }] };
  const calls = [];
  const result = await read([resourceEntry('antigravity', [resource]), resourceEntry('grok', [resource])], 'antigravity', calls);
  assert.deepEqual(result, { status: 'ok', observedAt: OBSERVED, windows: [
    { label: 'Gemini 每周', remainingFraction: 0.4, resetsAt: FUTURE }, { label: 'Claude 5 小时', remainingFraction: null, resetsAt: PAST },
    { label: 'Flash', remainingFraction: 1 }] });
  for (const secret of ['me@example.com', '1.5.20', 'CLI', 'Console', 'authorizationCode']) assert.ok(!JSON.stringify(result).includes(secret), secret);
  assert.deepEqual(calls, [['coda/resource@1', { scope: 'local' }]]);
});

test('Antigravity: no resource, a resource that failed, an entry with an error, or more than one normal resource is unavailable', async () => {
  const good = { name: 'A', values: [{ label: 'g', value: 'x', fraction: 0.5 }] };
  const unavailable = reason => ({ status: 'unavailable', reason, windows: [] });
  assert.deepEqual(await read([], 'antigravity'), unavailable('empty'));
  assert.deepEqual(await read([resourceEntry('antigravity', [])], 'antigravity'), unavailable('empty'));
  assert.deepEqual(await read([resourceEntry('antigravity', [{ name: 'A', values: [{ label: 'CLI 版本', value: '1' }] }])], 'antigravity'), unavailable('empty'));
  assert.deepEqual(await read([resourceEntry('antigravity', [{ name: 'A', values: [], error: '找不到 CLI /Users/me/bin/agy' }])], 'antigravity'), unavailable('error'));
  assert.deepEqual(await read([resourceEntry('antigravity', [good], { error: '上游错误' })], 'antigravity'), unavailable('error'));
  assert.deepEqual(await read([resourceEntry('antigravity', [good, good])], 'antigravity'), unavailable('ambiguous'));
  assert.ok(!JSON.stringify(await read([resourceEntry('antigravity', [{ name: 'A', values: [], error: '/Users/me/bin/agy' }])], 'antigravity')).includes('/Users'));
});

test('Codex is not offered: its isolated entrance has no ChatGPT login quota, and nothing is read', async () => {
  const calls = [];
  assert.deepEqual(await read([quotaEntry('codex', 'c', windowsOf(win('a', 'a', 0, FUTURE)))], 'codex', calls), { status: 'unavailable', reason: 'unsupported', windows: [] });
  assert.deepEqual(calls, []);
});

test('whatever is answered has only the allowed fields', async () => {
  const cases = [read([quotaEntry('claude', 'acc', windowsOf(win('w', 'W', 0.2, FUTURE)))], 'claude'),
    read([resourceEntry('antigravity', [{ name: 'N', identity: 'i', values: [{ label: 'L', value: 'v', fraction: 0.2, time: FUTURE }], buttons: [] }])], 'antigravity'),
    read([], 'claude'), read([], 'codex')];
  for (const result of await Promise.all(cases)) {
    assert.ok(Object.keys(result).every(key => KEYS.has(key)), JSON.stringify(result));
    for (const one of result.windows) assert.ok(Object.keys(one).every(key => WINDOW_KEYS.has(key)), JSON.stringify(one));
  }
});
