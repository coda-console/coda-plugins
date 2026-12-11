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

function bothPassed(data, id) {
  assert.equal(data.summary.fail, 0);
  assert.equal(data.summary.unverified, 0);
  for (const entry of ['packaged', 'isolated']) {
    for (const [level, rules] of [
      ['sealed-boundary', ['sealed.mode', 'sealed.tool.roundtrip', 'sealed.cancel', 'sealed.revocation', 'sealed.mcp.access', 'sealed.network', 'sealed.cleanup']],
      ['sealed-model', ['sealed.instructions', 'sealed.image.prompt', 'sealed.image.result', 'sealed.tool.result', 'sealed.reload']],
    ]) {
      const results = data.results.filter(result => result.level === level && result.subject === `${id} (${entry})`);
      for (const rule of rules) assert.ok(results.some(result => result.status === 'pass' && result.rule === rule), `${entry} missing ${rule}`);
      if (level === 'sealed-model') assert.equal(results.filter(result => result.rule === 'sealed.image.result').length, 2);
    }
  }
}

test('sealed fake peer passes packaged Responses and isolated Messages, with clean restart and cleanup', { timeout: 30_000 }, async t => {
  const dir = plugin(t, 'ok');
  const data = await check(dir, { agentId: 'fixture',
    env: { ...process.env, OPENAI_API_KEY: 'host-key', RUNTIME_TEST_SECRET: 'host-secret' } });
  bothPassed(data, 'fixture');
  assert.ok(data.results.some(result => result.rule === 'sealed.image.result' && /已落盘/.test(result.message)));
  const observed = readFileSync(join(dir, 'observed.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(observed.map(item => item.side), ['packaged', 'packaged', 'isolated', 'isolated']);
  assert.deepEqual(observed[0].paths, observed[1].paths);
  assert.deepEqual(observed[2].paths, observed[3].paths);
  assert.ok(observed[0].paths.every(path => !observed[2].paths.includes(path)));
  for (const { paths, pid } of observed) {
    for (const path of paths) assert.equal(existsSync(path), false, path);
    assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
  }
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
    assert.equal(data.summary.unverified, unavailable ? 2 : 0);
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

test('real Codex packaged and isolated entries pass sealed without login or quota', { timeout: 90_000 }, async () => {
  bothPassed(await check('plugins/codex'), 'codex');
});
