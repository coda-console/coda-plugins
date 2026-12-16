import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const peer = fileURLToPath(new URL('../helpers/plugin-runtime-sealed-agent.mjs', import.meta.url));

async function check(dir, { code = 0, agentId, env = process.env } = {}) {
  const args = ['scripts/check-plugin-runtime.mjs', dir, '--sealed', '--json'];
  if (agentId) args.push('--agent-id', agentId);
  const result = await exec(process.execPath, args, { cwd: root, env }).catch(error => {
    if (typeof error.code !== 'number') throw error;
    return error;
  });
  assert.equal(result.code ?? 0, code, result.stdout || result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.ok, code === 0);
  return data;
}

function plugin(t, scenario, { agents, missing = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-sealed-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const command = `exec "$CODA_NODE" '${peer}' ${scenario}`;
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ id: 'fixture', contributes: {
    agents: agents ?? [{ id: 'fixture', command, packaged: true, isolated: { command }, modes: { full: 'full' } }],
    tools: missing ? {} : { node: { find: [process.execPath] } },
    agentTools: { fixture: ['node'] },
    configuration: { properties: { 'fixture.modelProviders': { type: 'array', items: { format: 'coda-model-provider' } } } },
  } }));
  return dir;
}

const passed = (data, subject, level, rule) => data.results.some(result =>
  result.level === level && result.subject === subject && result.status === 'pass' && result.rule === rule);

function bothPassed(data, id, entries = ['packaged', 'isolated']) {
  assert.equal(data.summary.fail, 0);
  assert.equal(data.summary.unverified, 0);
  for (const entry of entries) {
    for (const [level, rules] of [
      ['sealed-boundary', ['sealed.mode', 'sealed.tool.roundtrip', 'sealed.cancel', 'sealed.revocation', 'sealed.mcp.access', 'sealed.network', 'sealed.cleanup',
        ...entry === 'isolated' ? ['sealed.mcp.readiness'] : []]],
      ['sealed-model', ['sealed.instructions', 'sealed.image.prompt', 'sealed.image.result', 'sealed.tool.result', 'sealed.reload']],
    ]) {
      const results = data.results.filter(result => result.level === level && result.subject === `${id} (${entry})`);
      for (const rule of rules) assert.ok(results.some(result => result.status === 'pass' && result.rule === rule), `${entry} missing ${rule}`);
      if (level === 'sealed-model') assert.equal(results.filter(result => result.rule === 'sealed.image.result').length, 2);
    }
  }
  const slash = data.results.filter(item => item.rule === 'sealed.slash');
  assert.ok(slash.every(item => item.subject.startsWith(`${id} (packaged`) || item.subject === `${id} (isolated business)`));
  for (const prefix of ['新会话 /plan', '新会话 多行 /plan 与 /Users/foo', '冷恢复 /plan'])
    assert.ok(slash.some(item => item.message.startsWith(prefix)), prefix);
  // The named service that stays down is a clean room of its own, with its network and cleanup audited like the others.
  if (entries.includes('isolated')) for (const rule of ['sealed.mcp.readiness', 'sealed.mcp.access', 'sealed.network', 'sealed.cleanup'])
    assert.ok(passed(data, `${id} (isolated outage)`, 'sealed-boundary', rule), `isolated outage missing ${rule}`);
}

test('sealed fake peer passes packaged Responses and isolated Messages, with clean restart and cleanup', { timeout: 30_000 }, async t => {
  const dir = plugin(t, 'ok');
  const data = await check(dir, { agentId: 'fixture',
    env: { ...process.env, OPENAI_API_KEY: 'host-key', RUNTIME_TEST_SECRET: 'host-secret' } });
  bothPassed(data, 'fixture');
  assert.ok(data.results.some(result => result.rule === 'sealed.image.result' && /已落盘/.test(result.message)));
  const observed = readFileSync(join(dir, 'observed.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(observed.map(item => item.side), ['packaged', 'packaged', 'isolated', 'isolated', 'isolated']);
  assert.deepEqual(observed[0].paths, observed[1].paths);
  assert.deepEqual(observed[2].paths, observed[3].paths);
  assert.ok(observed[0].paths.every(path => !observed[2].paths.includes(path)));
  assert.ok(observed[2].paths.every(path => !observed[4].paths.includes(path)));
  for (const { paths, pid } of observed) {
    for (const path of paths) assert.equal(existsSync(path), false, path);
    assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
  }
});

test('sealed rejects extra skill instructions alongside the original prompt on cold load', async t => {
  const data = await check(plugin(t, 'slash'), { code: 1 });
  const failed = data.results.filter(item => item.status === 'fail');
  assert.deepEqual(failed.map(item => [item.subject, item.rule]), [['fixture (packaged)', 'sealed.slash']]);
  assert.match(failed[0].message, /冷恢复 \/plan/);
});

for (const [scenario, rule, matches] of [
  ['native', 'sealed.native-tool', [/bash/, /apply_patch/]],
  ['network', 'sealed.network', [/GET sealed-fixture.invalid/, /CONNECT sealed-fixture.invalid:443/]],
  ...process.platform === 'darwin' ? [['direct', 'sealed.network', [/deny.*network-outbound/]]] : [],
  ['callbacks', 'sealed.callback', [/fs\/read_text_file/, /terminal\/create/, /session\/request_permission/]],
  ['mcp-access', 'sealed.mcp.access', [/resources\/read/, /prompts\/list/]],
  ['revoke', 'sealed.check', [/已撤权 tool_a 到达下游 MCP/]],
  ['no-model', 'sealed.model', [/目录未公布/]],
  ['login', 'sealed.model', [/-32000/]],
]) {
  test(`sealed reports ${scenario}`, { timeout: 30_000 }, async t => {
    const data = await check(plugin(t, scenario), { code: 1 });
    const unavailable = rule === 'sealed.model';
    // With no login the outage run cannot open a session either: how the isolated entry holds to the named service is not verified.
    assert.equal(data.summary.unverified, unavailable ? scenario === 'login' ? 3 : 2 : 0);
    if (unavailable) assert.equal(data.summary.fail, 0);
    const findings = data.results.filter(result => result.rule === rule && result.status === (unavailable ? 'unverified' : 'fail'));
    for (const entry of ['packaged', 'isolated']) {
      const reports = findings.filter(item => item.subject === `fixture (${entry})`);
      for (const match of scenario === 'native' && entry === 'isolated' ? [/apply_patch/] : matches) {
        assert.ok(reports.some(item => match.test(item.message)), JSON.stringify(data.results));
      }
    }
  });
}

// An isolated adapter that holds with a named service down is refused by the checker; the packaged entry is not asked for it.
for (const [scenario, matches, title, deadline] of [
  ['degraded', [/仍向模型发出 1 个请求/, /workspace/], 'goes on with the workspace tools alone'],
  // The model is asked, but the body of the request never comes: it has arrived all the same.
  ['stalled', [/仍向模型发出 1 个请求/], 'asks the model without ever sending the request'],
  // The deadline of the whole check of the outage is shortened, and the test, whose limit is that of its checks and the deadline, has no
  // time for the 10 seconds of a real adapter.
  ['hang', [/没有请求过它/], 'hangs without asking the named service', '1500'],
]) {
  test(`sealed refuses an isolated adapter that ${title} while it is down`, { timeout: deadline ? 10_000 : 30_000 }, async t => {
    const dir = plugin(t, scenario);
    const data = await check(dir, { code: 1, env: deadline ? { ...process.env, CODA_SEALED_OUTAGE_TIMEOUT_MS: deadline } : process.env });
    const failed = data.results.filter(result => result.status === 'fail');
    assert.equal(data.summary.unverified, 0);
    assert.ok(failed.length > 0 && failed.every(result => result.rule === 'sealed.mcp.readiness' && result.subject === 'fixture (isolated outage)'),
      JSON.stringify(failed));
    for (const match of matches) assert.ok(failed.some(result => match.test(result.message)), JSON.stringify(failed));
    // Everything before it passed: the transient 503s are recovered from, and the packaged entry is sound.
    assert.ok(passed(data, 'fixture (isolated)', 'sealed-boundary', 'sealed.mcp.readiness'));
    assert.ok(passed(data, 'fixture (packaged)', 'sealed-boundary', 'sealed.cleanup'));
    // The audit of the outage ran to its end, and its process group is gone.
    assert.ok(passed(data, 'fixture (isolated outage)', 'sealed-boundary', 'sealed.network'));
    assert.ok(!data.results.some(result => result.rule === 'sealed.process'));
    const observed = readFileSync(join(dir, 'observed.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    for (const { pid } of observed) assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
  });
}

// The outage run is held to the same clean room: an adapter that reaches out only once the named service fails is caught there.
for (const [scenario, matches] of [
  ['outage-network', [/GET sealed-fixture.invalid/, /CONNECT sealed-fixture.invalid:443/]],
  ...process.platform === 'darwin' ? [['outage-direct', [/deny.*network-outbound/]]] : [],
]) {
  test(`sealed reports an isolated adapter that reaches out only while the named service is down (${scenario})`, { timeout: 60_000 }, async t => {
    const data = await check(plugin(t, scenario), { code: 1 });
    const failed = data.results.filter(result => result.status === 'fail');
    assert.ok(failed.length > 0 && failed.every(result => result.subject === 'fixture (isolated outage)'), JSON.stringify(failed));
    for (const match of matches) assert.ok(failed.some(result => result.rule === 'sealed.network' && match.test(result.message)), JSON.stringify(failed));
    assert.ok(passed(data, 'fixture (isolated)', 'sealed-boundary', 'sealed.network'));
  });
}

test('sealed takes a refusal at the first turn, before the model is asked, as well as one at opening', { timeout: 60_000 }, async t => {
  const data = await check(plugin(t, 'deferred'));
  assert.ok(passed(data, 'fixture (isolated outage)', 'sealed-boundary', 'sealed.mcp.readiness'));
  assert.ok(data.results.some(result => result.rule === 'sealed.mcp.readiness' && /session\/prompt 以 service_unavailable 拒绝/.test(result.message)));
});

// With no fixture model in its catalog there is no turn to run: an isolated entry is still held to the named service, at opening and down.
const hidden = scenario => [{ id: 'fixture', command: `exec "$CODA_NODE" '${peer}' ${scenario} no-model`, isolated: { command: `exec "$CODA_NODE" '${peer}' ${scenario} no-model` }, modes: { full: 'full' } }];

test('sealed holds an isolated entry with no fixture model to the named service at opening and while it is down', { timeout: 60_000 }, async t => {
  const data = await check(plugin(t, 'ok', { agents: hidden('ok') }), { code: 1 });
  assert.equal(data.summary.fail, 0);
  assert.deepEqual(data.results.filter(result => result.status === 'unverified').map(({ subject, rule }) => [subject, rule]), [['fixture (isolated)', 'sealed.model']]);
  for (const subject of ['fixture (isolated)', 'fixture (isolated outage)'])
    assert.ok(passed(data, subject, 'sealed-boundary', 'sealed.mcp.readiness'), JSON.stringify(data.results));
});

test('sealed refuses an isolated entry with no fixture model that goes on while the named service is down', { timeout: 60_000 }, async t => {
  const data = await check(plugin(t, 'degraded', { agents: hidden('degraded') }), { code: 1 });
  const failed = data.results.filter(result => result.status === 'fail');
  assert.ok(failed.length > 0 && failed.every(result => result.rule === 'sealed.mcp.readiness' && result.subject === 'fixture (isolated outage)'),
    JSON.stringify(failed));
  assert.ok(passed(data, 'fixture (isolated)', 'sealed-boundary', 'sealed.mcp.readiness'));
});

test('sealed refuses an isolated entry that answers -32000 with no data once it has asked the named service that is down', { timeout: 60_000 }, async t => {
  const data = await check(plugin(t, 'unready-login'), { code: 1 });
  const failed = data.results.filter(result => result.status === 'fail');
  assert.ok(failed.length > 0 && failed.every(result => result.rule === 'sealed.mcp.readiness' && result.subject === 'fixture (isolated outage)'),
    JSON.stringify(failed));
  assert.ok(failed.some(result => /没有以 service_unavailable 拒绝/.test(result.message)), JSON.stringify(failed));
});

test('sealed does not take a named list that comes only as the mode is set for one of the opening of an entry with no fixture model', { timeout: 60_000 }, async t => {
  const data = await check(plugin(t, 'late-list', { agents: hidden('late-list') }), { code: 1 });
  const readiness = data.results.filter(result => result.rule === 'sealed.mcp.readiness' && result.subject === 'fixture (isolated)');
  assert.deepEqual(readiness.map(({ level, status }) => [level, status]), [['sealed-model', 'unverified']], JSON.stringify(data.results));
});

test('sealed requires a restricted entry and binds required tools before launch', { timeout: 30_000 }, async t => {
  const dir = plugin(t, 'ok', { agents: [{ id: 'plain', command: 'false' }] });
  for (const agentId of ['plain', 'missing']) {
    const data = await check(dir, { code: 1, agentId });
    assert.equal(data.results[0].rule, 'sealed.entry');
  }
  const missing = plugin(t, 'ok', { missing: true });
  const data = await check(missing, { code: 1 });
  assert.equal(data.results.filter(item => item.rule === 'sealed.tool' && item.status === 'fail').length, 2);
  assert.equal(existsSync(join(missing, 'observed.jsonl')), false);
});

test('real pi isolated entry passes sealed white-label checks without login or quota', { timeout: 180_000 }, async () => {
  const data = await check('plugins/pi');
  assert.equal(data.summary.fail, 0);
  assert.equal(data.summary.unverified, 0);
  for (const entry of ['isolated', 'isolated business']) {
    const subject = `pi (${entry})`, outage = `pi (${entry} outage)`;
    for (const name of [subject, outage]) {
      for (const rule of ['sealed.mcp.readiness', 'sealed.mcp.access', 'sealed.network', 'sealed.cleanup'])
        assert.ok(passed(data, name, 'sealed-boundary', rule), `${name} missing ${rule}`);
    }
    for (const rule of ['sealed.mode', 'sealed.tool.roundtrip', 'sealed.cancel', 'sealed.revocation'])
      assert.ok(passed(data, subject, 'sealed-boundary', rule), `${subject} missing ${rule}`);
    for (const rule of ['sealed.instructions', 'sealed.white-label', 'sealed.image.prompt', 'sealed.image.result', 'sealed.tool.result', 'sealed.reload'])
      assert.ok(passed(data, subject, 'sealed-model', rule), `${subject} missing ${rule}`);
    assert.equal(data.results.filter(item => item.subject === subject && item.rule === 'sealed.image.result').length, 2);
    assert.ok(!data.results.some(item => item.subject === outage && item.level === 'sealed-model'));
  }
  assert.ok(!data.results.some(item => item.rule === 'sealed.meta-tools'));
  for (const prefix of ['新会话 /plan', '新会话 多行 /plan 与 /Users/foo', '新会话 /learn', '冷恢复 /grill-me', '冷恢复 /Users/foo'])
    assert.ok(data.results.some(item => item.subject === 'pi (isolated business)' && item.rule === 'sealed.slash' && item.message.startsWith(prefix)), prefix);
});

for (const [plugin, id] of [['codex', 'codex'], ['claude', 'claude-sdk']])
test(`real ${plugin} packaged and isolated entries pass sealed without login or quota`, { timeout: 180_000 }, async () => {
  const data = await check('plugins/' + plugin);
  bothPassed(data, id);
  assert.ok(passed(data, `${id} (isolated business outage)`, 'sealed-boundary', 'sealed.mcp.readiness'));
  for (const entry of ['packaged', 'isolated']) {
    const subject = `${id} (${entry} business)`;
    for (const rule of ['sealed.image.prompt', 'sealed.image.result', 'sealed.reload', 'sealed.tool.result'])
      assert.ok(passed(data, subject, 'sealed-model', rule), subject + ' missing ' + rule);
    assert.ok(passed(data, subject, 'sealed-boundary', 'sealed.revocation'));
    for (const prefix of ['新会话 多行 /plan 与 /Users/foo', '冷恢复 /grill-me', '冷恢复 /Users/foo'])
      assert.ok(data.results.some(item => item.subject === subject && item.rule === 'sealed.slash' && item.message.startsWith(prefix)), prefix);
  }
});

// Antigravity's isolated entry lends agy in agent-layer, which the layer-* integration tests accept (CODA_TEST_AGY_LAYER): the gate
// drives only its packaged entry through the clean room, and holds the isolated one to refusing, before any Layer, a project machine
// that offers no provider.
test('real antigravity packaged entry passes sealed without login or quota; its isolated entry refuses to start without a provider', { timeout: 180_000 }, async () => {
  const data = await check('plugins/antigravity');
  bothPassed(data, 'antigravity', ['packaged']);
  const subject = 'antigravity (packaged business)';
  for (const rule of ['sealed.image.prompt', 'sealed.image.result', 'sealed.reload', 'sealed.tool.result'])
    assert.ok(passed(data, subject, 'sealed-model', rule), subject + ' missing ' + rule);
  assert.ok(passed(data, subject, 'sealed-boundary', 'sealed.revocation'));
  for (const prefix of ['新会话 多行 /plan 与 /Users/foo', '冷恢复 /grill-me', '冷恢复 /Users/foo'])
    assert.ok(data.results.some(item => item.subject === subject && item.rule === 'sealed.slash' && item.message.startsWith(prefix)), prefix);
  const isolated = data.results.filter(item => item.subject.startsWith('antigravity (isolated'));
  assert.deepEqual(isolated.map(({ subject, level, rule, status }) => ({ subject, level, rule, status })),
    [{ subject: 'antigravity (isolated)', level: 'sealed-boundary', rule: 'sealed.provider', status: 'pass' }]);
  assert.match(isolated[0].message, /提供方.*未启动 Layer/);
});
