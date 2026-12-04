// From Coda's backend/test/grok.test.mjs at 9ffb9911, as plain node:test.
// The grok plugin's「Grok」resources: who is signed in and the plan's credits, as the CLI answers them over ACP
// (scripts/ask.mjs, quota.mjs, the record command resource.mjs). Signing in and installing: sign-in.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resourceRecordsProblem } from '@coda-console/protocol/validate';
import { resourceRecords } from '../../helpers/resources.mjs';
import { grokAsk } from '../../../plugins/grok/scripts/ask.mjs';
import { account, resources, windows } from '../../../plugins/grok/scripts/quota.mjs';
import { pluginEnv } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';

test('Grok credits read as its own /usage shows them: values of what is left', () => {
  const values = config => windows({ config }).map(m => [m.label, m.value, m.time ?? null]);
  // As SuperGrok answers at the start of a week: protobuf JSON leaves the zero share out.
  assert.deepEqual(values({ currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2026-10-06T11:48:35.429865+00:00' },
    onDemandCap: { val: 0 }, onDemandUsed: { val: 0 }, prepaidBalance: { val: 0 }, isUnifiedBillingUser: true }), [['7 天', '剩余 100%', '2026-10-06T11:48:35.429Z']]);
  assert.deepEqual(values({ creditUsagePercent: 25.4, currentPeriod: { type: 'USAGE_PERIOD_TYPE_MONTHLY', end: '2026-10-31T00:00:00Z' },
    onDemandCap: { val: 5000 }, onDemandUsed: { val: -355 } }), [['月度', '剩余 75%', '2026-10-31T00:00:00.000Z'], ['按需用量', '剩余 93%', null]]);
  // The older shape: an allowance in cents and what was used of it.
  assert.deepEqual(values({ monthlyLimit: { val: 1000 }, used: { val: 910 }, billingPeriodEnd: '2026-10-31T00:00:00Z' }), [['额度', '剩余 9%', '2026-10-31T00:00:00.000Z']]);
  // The older shape leaves on-demand spending out: it is what went past the allowance, partly or wholly.
  const older = used => values({ monthlyLimit: { val: 1000 }, used: { val: used }, onDemandCap: { val: 500 } }).map(([label, value]) => [label, value]);
  assert.deepEqual(older(1200), [['额度', '剩余 0%'], ['按需用量', '剩余 60%']]);
  assert.deepEqual(older(1500), [['额度', '剩余 0%'], ['按需用量', '剩余 0%']]);
  assert.deepEqual(older(900), [['额度', '剩余 10%'], ['按需用量', '剩余 100%']]);
  // An explicit zero (`{}`) is spent nothing, whatever the allowance says.
  assert.equal(values({ monthlyLimit: { val: 1000 }, used: { val: 1200 }, onDemandCap: { val: 500 }, onDemandUsed: {} })[1][1], '剩余 100%');
  assert.deepEqual(windows({}), []);
  // The name given to xAI and the plan, never the email; none when no one is signed in.
  const subscription = { authenticated: true, meta: { email: 'me@example.com', subscription_tier: 'SuperGrok' } };
  // The account Coda's group view compares across machines is a hash of the email, never the email.
  assert.deepEqual(account(subscription, { email: ' Me@example.com', firstName: 'Lea', lastName: null }), { name: 'Lea', plan: 'SuperGrok', id: '8c2a47d3bdb8d3096a6479f53eac3b72' });
  assert.deepEqual(account(subscription, { firstName: 'Lea' }), { name: 'Lea', plan: 'SuperGrok' });
  assert.equal(account({ authenticated: false }, {}), null);
  assert.throws(() => account({}, {}), /没有说明登录状态/, 'a passing fault is not a sign-out');
  // Credits it does not give are a reading that failed, not a row.
  assert.throws(() => resources([subscription, { firstName: null }, {}]), /暂时无法获取额度：Grok 没有给出额度/);
  const lapsed = resources([{ authenticated: false }, {}, {}]);
  assert.deepEqual(lapsed.resources, [{ name: 'Grok', values: [], buttons: [], error: '登录已失效，请重新登录' }]);
  assert.equal(resourceRecordsProblem([{ key: 'account', spec: { type: 'account', title: 'Grok', ...lapsed } }]), null, 'a reading the host takes');
});

// A machine's home with a Grok CLI (in ~/.grok/bin, which `records` hands over in CODA_TOOLS), speaking ACP as the real one does. FAKE_GROK: `out` says no
// one is signed in (and fails whatever is asked after that), `broken` fails the billing, `silent` never answers, `late-name` fills in the name only as the subscription check answers, `null-id` says an error without an id before answering the initialize.
// FAKE_GROK_CLI `unified` is a CLI that has `_x.ai/account/usage` (answering FAKE_GROK_USAGE, or failing with FAKE_GROK_USAGE_ERROR) and no
// `_x.ai/billing`; the default is an older one with the reverse. FAKE_GROK_LOG gets a line of process id and method for each question.
async function machine(t, { signedIn = true } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'coda-grok-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const binary = join(home, '.grok/bin/grok');
  await mkdir(join(home, '.grok/bin'), { recursive: true });
  await writeFile(binary, `#!${process.execPath}
const mode = process.env.FAKE_GROK ?? '', unified = process.env.FAKE_GROK_CLI === 'unified';
const fail = (id, error) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error }) + '\\n');
let named = mode !== 'late-name', buffer = '';
process.stdin.on('data', chunk => {
  if (mode === 'silent') return;
  buffer += chunk;
  for (let i; (i = buffer.indexOf('\\n')) >= 0;) {
    const message = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
    if (process.env.FAKE_GROK_LOG) require('node:fs').appendFileSync(process.env.FAKE_GROK_LOG, process.pid + ' ' + message.method + '\\n');
    const answer = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
    if (mode === 'out' && /auth\\/info|billing|account\\/usage/.test(message.method)) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { message: 'asked after the sign-out was said' } }) + '\\n');
    else if (message.method === 'initialize') {
      if (mode === 'null-id') fail(null, { code: -32600, message: 'Invalid Request' });
      answer({ protocolVersion: 1 });
    }
    else if (message.method === '_x.ai/auth/info') answer({ email: 'me@example.com', firstName: named ? 'Lea' : null, lastName: null });
    else if (message.method === '_x.ai/account/usage' && !unified) fail(message.id, { code: -32601, message: 'Method not found', data: 'unknown ACP extension method: x.ai/account/usage' });
    else if (message.method === '_x.ai/account/usage' && process.env.FAKE_GROK_USAGE_ERROR) fail(message.id, JSON.parse(process.env.FAKE_GROK_USAGE_ERROR));
    else if (message.method === '_x.ai/account/usage') answer(JSON.parse(process.env.FAKE_GROK_USAGE));
    else if (message.method === '_x.ai/billing' && unified) fail(message.id, { code: -32601, message: 'Method not found', data: 'unknown ACP extension method: x.ai/billing' });
    else if (message.method === '_x.ai/billing' && mode === 'broken') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { message: '503 Service Unavailable' } }) + '\\n');
    else if (message.method === '_x.ai/billing') answer({ config: { creditUsagePercent: 25, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2026-10-06T11:48:35Z' } } });
    else if (mode === 'out') answer({ authenticated: false });
    else setTimeout(() => { named = true; answer({ authenticated: true, meta: { email: 'me@example.com', subscription_tier: 'SuperGrok' } }); }, mode === 'late-name' ? 150 : 0);
  }
});
`, { mode: 0o755 });
  if (signedIn) await writeFile(join(home, '.grok/auth.json'), '{}');
  return { home, binary };
}

test('who is signed in and the credits are asked of one Grok, in order, and a CLI that does not answer fails the reading', async t => {
  const m = await machine(t);
  const ask = (mode, extra = {}) => grokAsk(['_x.ai/auth/check_subscription', '_x.ai/auth/info', '_x.ai/billing'], { binary: m.binary, env: { ...process.env, FAKE_GROK: mode }, ...extra });
  assert.deepEqual(resources(await ask('')).resources[0], { name: 'Lea', identity: 'grok:8c2a47d3bdb8d3096a6479f53eac3b72',
    values: [{ label: '7 天', value: '剩余 75%', fraction: 0.75, time: '2026-10-06T11:48:35.000Z' }], buttons: [] });
  // The name is asked for once the subscription check, which may fill it in, has answered.
  assert.equal(resources(await ask('late-name')).resources[0].name, 'Lea');
  // A subscription check that says no one is signed in ends the asking: what is asked after it would fail here.
  const out = await ask('out', { stop: ([subscription]) => subscription?.authenticated === false });
  assert.deepEqual(out, [{ authenticated: false }, undefined, undefined]);
  assert.deepEqual(resources(out).resources.map(r => r.error), ['登录已失效，请重新登录']);
  await assert.rejects(ask('out'), /_x\.ai\/auth\/info: asked after the sign-out was said/);
  await assert.rejects(ask('silent', { timeoutMs: 300 }), /没有回答/);
  // A message without an id, before anything is asked, answers nothing.
  assert.equal(resources(await ask('null-id')).resources[0].name, 'Lea');
  await assert.rejects(grokAsk(['_x.ai/billing'], { binary: null }), /找不到 Grok CLI/);
});

// The record command as Coda runs it, handed the CLI of `machine` in CODA_TOOLS (`tools`, a JSON text, or null for none).
function records(home, extra = {}, tools = JSON.stringify({ grok: join(home, '.grok/bin/grok') })) {
  const env = pluginEnv('grok', { HOME: home, GROK_HOME: '', ...extra });
  delete env.CODA_TOOLS;
  if (tools !== null) env.CODA_TOOLS = tools;
  return resourceRecords(pluginDir('grok'), { env });
}

test('the type shows nothing without a login file, and the login with one; its sign-in says whether the CLI is there, and that it can be installed', async t => {
  for (const [signedIn, expected] of [[false, []], [true, ['Lea']]]) {
    const m = await machine(t, { signedIn });
    const [record] = await records(m.home);
    assert.deepEqual([record.key, record.spec.type, record.spec.title], ['account', 'account', 'Grok']);
    assert.deepEqual(record.spec.resources.map(r => r.name), expected);
    assert.deepEqual(record.spec.signIn, { installed: true, installable: true, note: record.spec.signIn.note });
  }
});

test('a login that cannot be read or a login without its CLI is one row saying so, and the sign-in is still in the record', async t => {
  // No CLI handed over: the sign-in is the way to get it, though a CLI is in ~/.grok/bin, which is not looked for.
  const gone = await machine(t);
  for (const tools of [null, 'not json', '{"git":"/usr/bin/git"}']) {
    const [none] = await records(gone.home, {}, tools);
    assert.deepEqual(none.spec.resources, [{ name: 'Grok', values: [], buttons: [], error: '这台机器上没有 Grok CLI，用「···」里的「重新登录」安装' }], String(tools));
    assert.equal(none.spec.signIn.installed, false);
  }
  // No login file: nothing, whether the CLI is there or not.
  const fresh = await machine(t, { signedIn: false });
  assert.deepEqual((await records(fresh.home, {}, null))[0].spec.resources, []);
  // A login file that cannot even be looked at.
  const odd = await machine(t, { signedIn: false });
  await writeFile(join(odd.home, 'file'), '');
  const [unreadable] = await records(odd.home, { GROK_HOME: join(odd.home, 'file') });
  assert.deepEqual(unreadable.spec.resources, [{ name: 'Grok', values: [], buttons: [], error: '读不了 Grok 的登录：ENOTDIR' }]);
  assert.equal(unreadable.spec.signIn.installed, true);
  // A login the CLI says is no good: the row, and the sign-in to renew it.
  const lapsed = await machine(t);
  const [out] = await records(lapsed.home, { FAKE_GROK: 'out' });
  assert.deepEqual(out.spec.resources, [{ name: 'Grok', values: [], buttons: [], error: '登录已失效，请重新登录' }]);
  assert.equal(out.spec.signIn.installed, true);
});

test('the record asks the CLI in CODA_TOOLS, not the one in ~/.grok/bin', async t => {
  const m = await machine(t), chosen = join(m.home, 'chosen-grok');
  await rename(m.binary, chosen);
  await writeFile(m.binary, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const [record] = await records(m.home, {}, JSON.stringify({ grok: chosen }));
  assert.equal(record.spec.resources[0].name, 'Lea');
  await assert.rejects(records(m.home), { message: 'Grok 已退出' });
});

test('a CLI that fails to answer after a reading that went well fails the command with the reason, keeping the record Coda has', async t => {
  const m = await machine(t);
  assert.equal((await records(m.home))[0].spec.resources[0].name, 'Lea');
  await assert.rejects(records(m.home, { FAKE_GROK: 'broken' }), { message: '_x.ai/billing: 503 Service Unavailable' });
  // One that ends before it answers.
  await writeFile(m.binary, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await assert.rejects(records(m.home), { message: 'Grok 已退出' });
});

// What the unified CLI answers to `_x.ai/account/usage`: the sample read on a machine with a free plan, and the kinds around it.
const rig = { kind: 'planUsage', plan: 'Free', period: null, usedPercent: 0.0, resetsAtMs: 1796681708288, onDemand: { mode: 'disabled' }, partialFailure: null };
const meters = (usage, extra = {}) => windows(usage).map(m => [m.label, m.value, m.fraction, m.time ?? null]);

test('the unified CLI\'s usage reads as the share left, with the period, the reset and the on-demand cap', () => {
  assert.deepEqual(meters(rig), [['额度', '剩余 100%', 1, '2026-12-07T22:15:08.288Z']]);
  assert.deepEqual(meters({ ...rig, period: 'weekly', usedPercent: 25.4 }).map(m => m.slice(0, 3)), [['7 天', '剩余 75%', 0.75]]);
  assert.deepEqual(meters({ ...rig, period: 'monthly', usedPercent: 99.6 }).map(m => m.slice(0, 3)), [['月度', '剩余 0%', 0]]);
  assert.equal(meters({ ...rig, usedPercent: 130 })[0][1], '剩余 0%');
  assert.equal(meters({ ...rig, usedPercent: -5 })[0][1], '剩余 100%');
  assert.equal(meters({ ...rig, resetsAtMs: null })[0][3], null);
  assert.equal(meters({ ...rig, resetsAtMs: 0 })[0][3], null);
  assert.equal(meters({ ...rig, resetsAtMs: 1e20 })[0][3], null);
  const limited = (usedCents, limitCents) => meters({ ...rig, onDemand: { mode: 'limited', usedCents, limitCents } }).slice(1);
  assert.deepEqual(limited(1250, 5000), [['按需用量', '剩余 75%', 0.75, null]]);
  assert.deepEqual(limited(9000, 5000), [['按需用量', '剩余 0%', 0, null]]);
  for (const onDemand of [{ mode: 'unlimited' }, { mode: 'noPersonalLimit' }, { mode: 'disabled' }, { mode: 'limited', usedCents: 1 }, { mode: 'limited', limitCents: 0, usedCents: 0 }, { mode: 'limited', limitCents: 100 }, { mode: 'odd' }, null])
    assert.equal(meters({ ...rig, onDemand }).length, 1, JSON.stringify(onDemand));
});

test('a usage without a share used is no reading, and a login without a plan allowance is a row without values, never a full share', () => {
  const subscription = { authenticated: true, meta: { subscription_tier: 'SuperGrok' } };
  const partial = { kind: 'planUsage', plan: 'Free', period: null, usedPercent: null, resetsAtMs: null, onDemand: null, partialFailure: { message: 'usage unavailable' } };
  for (const usage of [partial, { kind: 'planUsage' }, { kind: 'planUsage', usedPercent: 'Infinity' }, { kind: 'planUsage', usedPercent: NaN }, { kind: 'brandNew' }, {}, null])
    assert.throws(() => resources([subscription, { firstName: 'Lea' }, usage]), /暂时无法获取额度：Grok 没有给出额度/, JSON.stringify(usage));
  for (const kind of ['managedByTeam', 'apiKey', 'modelEndpoint', 'noBillingData']) {
    const made = resources([subscription, { firstName: 'Lea' }, { kind }]);
    assert.deepEqual(made.resources, [{ name: 'Lea', values: [], buttons: [] }], kind);
    assert.equal(resourceRecordsProblem([{ key: 'account', spec: { type: 'account', title: 'Grok', ...made } }]), null, kind);
  }
});

test('the unified CLI is asked for its usage, the older one falls back to the billing in the same process, and any other failure is the reading\'s', async t => {
  const m = await machine(t);
  const log = join(m.home, 'asked.log');
  const steps = ['_x.ai/auth/check_subscription', '_x.ai/auth/info', ['_x.ai/account/usage', '_x.ai/billing']];
  const ask = env => grokAsk(steps, { binary: m.binary, env: { ...process.env, FAKE_GROK_LOG: log, ...env } });
  const asked = async () => (await readFile(log, 'utf8')).trim().split('\n').map(l => l.split(' '));
  const unified = usage => ask({ FAKE_GROK_CLI: 'unified', FAKE_GROK_USAGE: JSON.stringify(usage) });

  assert.deepEqual(resources(await unified(rig)).resources[0].values, [{ label: '额度', value: '剩余 100%', fraction: 1, time: '2026-12-07T22:15:08.288Z' }]);
  assert.deepEqual((await asked()).map(l => l[1]), ['initialize', '_x.ai/auth/check_subscription', '_x.ai/auth/info', '_x.ai/account/usage']);
  await rm(log);
  assert.equal(resources(await unified({ ...rig, period: 'weekly', usedPercent: 40, onDemand: { mode: 'limited', usedCents: 100, limitCents: 400 } })).resources[0].values.map(v => v.value).join(), '剩余 60%,剩余 75%');
  await rm(log);

  // An older CLI does not know the usage: the billing is asked next, of the same process.
  assert.deepEqual(resources(await ask({})).resources[0].values, [{ label: '7 天', value: '剩余 75%', fraction: 0.75, time: '2026-10-06T11:48:35.000Z' }]);
  const lines = await asked();
  assert.deepEqual(lines.map(l => l[1]), ['initialize', '_x.ai/auth/check_subscription', '_x.ai/auth/info', '_x.ai/account/usage', '_x.ai/billing']);
  assert.equal(new Set(lines.map(l => l[0])).size, 1);
  await rm(log);

  // Any other failure is final: the billing is not asked.
  for (const error of [{ code: 503, message: '503 Service Unavailable' }, { code: -32603, message: 'Internal error' }]) {
    await assert.rejects(ask({ FAKE_GROK_CLI: 'unified', FAKE_GROK_USAGE_ERROR: JSON.stringify(error) }), { message: `_x.ai/account/usage: ${error.message}` });
    assert.ok(!(await asked()).some(l => l[1] === '_x.ai/billing'));
    await rm(log);
  }
  // Neither known: the last one's failure, with its name.
  await assert.rejects(ask({ FAKE_GROK_CLI: 'unified', FAKE_GROK_USAGE_ERROR: JSON.stringify({ code: -32601, message: 'Method not found' }) }), { message: '_x.ai/billing: Method not found' });
  // A step's own failure names the method too, with or without candidates.
  await assert.rejects(ask({ FAKE_GROK: 'broken' }), { message: '_x.ai/billing: 503 Service Unavailable' });
});

test('the record of a machine with the unified CLI shows its usage, and one with a login but no plan allowance of its own is a row that is not a failure', async t => {
  const m = await machine(t);
  const [record] = await records(m.home, { FAKE_GROK_CLI: 'unified', FAKE_GROK_USAGE: JSON.stringify(rig) });
  assert.deepEqual(record.spec.resources[0].values, [{ label: '额度', value: '剩余 100%', fraction: 1, time: '2026-12-07T22:15:08.288Z' }]);
  const [team] = await records(m.home, { FAKE_GROK_CLI: 'unified', FAKE_GROK_USAGE: JSON.stringify({ kind: 'managedByTeam' }) });
  assert.deepEqual(team.spec.resources, [{ name: 'Lea', identity: 'grok:8c2a47d3bdb8d3096a6479f53eac3b72', values: [], buttons: [] }]);
  await assert.rejects(records(m.home, { FAKE_GROK_CLI: 'unified', FAKE_GROK_USAGE: JSON.stringify({ kind: 'planUsage', usedPercent: null }) }), /暂时无法获取额度/);
  await assert.rejects(records(m.home, { FAKE_GROK_CLI: 'unified', FAKE_GROK_USAGE_ERROR: JSON.stringify({ code: -32603, message: 'Internal error' }) }), { message: '_x.ai/account/usage: Internal error' });
});
