// 能力 list-sources：清单与 BPMN 的静态契约、查询脚本。脚本的 `coda self` 调用换成直接问进程内的 ModelRouter（真实的 SourceOps）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readWorkflow, workflowProblem } from '@coda-console/protocol/workflow';
import { ModelRouter } from '../../../plugins/model-router/lib/plugin.mjs';
import { listSources } from '../../../plugins/model-router/scripts/list-sources.mjs';
import { createHarness, manifest, settle, waitFor } from './harness.mjs';

const POLICY = 'model-router/policy@1';
const KEY = 'sk-SECRET-0123456789';
const ROOT = new URL('../../../plugins/model-router/', import.meta.url);
const bpmn = name => readFileSync(new URL(`.coda/capabilities/${name}.bpmn`, ROOT), 'utf8');
const SCRIPT = name => new URL(`scripts/${name}.mjs`, ROOT).pathname;
const base = (extra = {}) => ({ id: 'main', name: '主上游', protocol: 'openai-completions', baseUrl: 'https://api.example.com/v1', ...extra });
const peerRecord = (id, owner, name) => ({ kind: POLICY, id, owner, location: name, spec: { version: null, groups: {} }, status: { machine: name } });
const tempDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'model-router-list-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// 一台装了 model-router 的机器（直接用 ModelRouter）。
async function boot(t, { records = [], options = {} } = {}) {
  const logs = [], state = tempDir(t), h = createHarness({ state, records });
  const router = new ModelRouter(h.coda, { log: text => logs.push(text), refreshMs: 3_600_000, ...options });
  await router.start();
  t.after(async () => { await router.stop(); h.host.close(); });
  await settle();
  return { ...h, router, logs, state };
}
// `coda self <名> <json>` 的替身：成功回 JSON，失败回带 effects 的错误文本，与真实命令行同形。
const cliOf = (h, calls = []) => async args => {
  calls.push(args);
  try { return { code: 0, stdout: JSON.stringify(await h.host.self(args[1], JSON.parse(args[2]))), stderr: '' }; } catch (error) {
    return { code: 1, stdout: '', stderr: `${error.message}（effects: ${error.effects ?? 'unknown'}）` };
  }
};
const seed = (h, source = base()) => h.router.sources.save(source, { apiKeyAction: 'set', apiKey: KEY });
const textOf = value => JSON.stringify(value);
// 运行时脚本的输出写成 name<<边界符 … 边界符 的段落。
const parseOutputs = text => Object.fromEntries([...text.matchAll(/^(\w+)<<(CODA_[0-9a-f]+)\n([\s\S]*?)\n\2\n/gm)].map(([, name, , body]) => [name, body]));

test('清单：版本号取自 package.json 且是 x.y.z，两个能力都登记，instructions 在 200 字内并点名它们与改来源的两个操作', () => {
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(manifest.contributes.capabilities, ['save-policy', 'list-sources']);
  const { instructions } = manifest.contributes;
  assert.ok(instructions.length <= 200, `${instructions.length} 字`);
  for (const word of ['list-sources', 'save-policy', 'create-source', 'update', 'apiKey', '{"secret": true}', 'groups', 'base']) assert.ok(instructions.includes(word), word);
});

test('list-sources 与 save-policy 的 BPMN 通过 workflowProblem；list-sources 只把 holder 交给脚本', async () => {
  for (const name of ['list-sources', 'save-policy']) assert.equal(await workflowProblem(bpmn(name), name), null, name);
  const { root } = await readWorkflow(bpmn('list-sources'), 'list-sources');
  const process = root.rootElements.find(element => element.$type === 'bpmn:Process');
  assert.equal(process.flowElements.find(element => element.id === 'list').extensionElements.values.find(value => value.name === 'PAYLOAD').value, '={ holder: inputs.holder }');
});

test('list-sources：全空间、按持有机筛选、错误透传，且只含非密摘要', async t => {
  const a = await boot(t, { records: [peerRecord('p-b', 'machine-bbbb', 'Mac B')] });
  await seed(a, base({ headers: { 'x-org': 'acme' }, extraBody: { top_p: 0.5 }, authMode: 'header', authHeader: 'x-token', models: ['m1'] }));
  a.peers.add({ id: 'src-b', owner: 'machine-bbbb', location: 'Mac B', status: { machine: 'Mac B', ready: false, refreshedAt: 1 }, spec: { id: 'remote', name: '远端', protocol: 'anthropic-messages', baseUrlHost: 'b.example.com', authMode: 'configured', models: [], capabilities: ['text'], enabled: true, keySet: false, configRevision: 2 } });
  await settle();
  const calls = [], run = cliOf(a, calls);
  const all = await listSources(JSON.stringify({ holder: '' }), run);
  assert.equal(all.ok, true);
  assert.deepEqual(calls[0], ['self', 'source-list', '{}']);
  assert.deepEqual(JSON.parse(all.holders).map(({ name, local }) => [name, local]), [['Mac A', true], ['Mac B', false]]);
  assert.deepEqual(JSON.parse(all.sources).map(({ id }) => id).sort(), ['main', 'remote']);
  for (const part of ['2 台持有机、2 条来源', 'Mac A', '本机', 'Mac B', 'main（OpenAI Chat，已就绪，v1）', 'remote（Anthropic Messages，未就绪，v2）']) assert.ok(all.message.includes(part), part);
  for (const secret of [KEY, 'acme', 'x-token', 'top_p', 'https://api.example.com', 'baseUrl"', '"headers"', 'extraBody']) assert.equal(textOf(all).includes(secret), false, secret);
  assert.match(all.message, /新建来源：.*model-router\/policy@1.*create-source；改已有的：.*model-router\/source@1.*update.*\{"secret": true\}/);
  const mine = await listSources(JSON.stringify({ holder: 'mac b' }), run);
  assert.deepEqual(calls[1], ['self', 'source-list', '{"holder":"mac b"}']);
  assert.deepEqual([JSON.parse(mine.holders).map(({ machine }) => machine), JSON.parse(mine.sources).map(({ id }) => id)], [['machine-bbbb'], ['remote']]);
  const missing = await listSources(JSON.stringify({ holder: 'nobody' }), run);
  assert.deepEqual([missing.ok, missing.holders, missing.sources], [false, '[]', '[]']);
  assert.match(missing.message, /没有查到来源：.*没有这台持有机：nobody.*Mac A（[^）]+）.*Mac B（machine-bbbb）/);
  assert.equal((await listSources('{}', run)).ok, true);
  const empty = await listSources(JSON.stringify({ holder: 'Mac B' }), async () => ({ code: 0, stdout: JSON.stringify({ holders: [{ machine: 'm', name: 'N', local: false, offline: true }], sources: [] }), stderr: '' }));
  assert.match(empty.message, /N（机器 ID m，离线）：还没有来源/);
  for (const stdout of ['not json', '{}', '{"holders":[],"sources":3}']) assert.equal((await listSources('{}', async () => ({ code: 0, stdout, stderr: '' }))).ok, false);
  assert.equal((await listSources('oops', run)).ok, false);
});

// 假的 coda 命令：按子命令名回预设的答复，并记下每次调用。
function fakeCoda(t, replies) {
  const dir = tempDir(t), bin = join(dir, 'bin'), log = join(dir, 'calls'), output = join(dir, 'output');
  mkdirSync(bin);
  writeFileSync(join(bin, 'coda'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const reply = ${JSON.stringify(replies)}[args[1]];
if (reply.stdout) process.stdout.write(reply.stdout);
if (reply.stderr) process.stderr.write(reply.stderr);
process.exit(reply.code ?? 0);
`);
  chmodSync(join(bin, 'coda'), 0o755);
  writeFileSync(output, '');
  return {
    output, calls: () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
    spawn: (script, env) => spawnSync(process.execPath, [SCRIPT(script)], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: output, GITHUB_RUN_ID: 'run-entry', ...env } }),
  };
}

test('list-sources 入口：多行摘要不被截断地写进 GITHUB_OUTPUT，失败也退出 0', t => {
  const list = { holders: [{ machine: 'm1', name: 'Mac A', local: true, offline: false }, { machine: 'm2', name: 'Mac B', local: false, offline: false }], sources: [{ holder: 'm1', id: 'main', protocol: 'openai-responses', enabled: true, ready: true, configRevision: 4 }] };
  const ok = fakeCoda(t, { 'source-list': { stdout: JSON.stringify(list) } });
  const ended = ok.spawn('list-sources', { PAYLOAD: JSON.stringify({ holder: '' }) });
  assert.equal(ended.status, 0, ended.stderr);
  const outputs = parseOutputs(readFileSync(ok.output, 'utf8'));
  assert.deepEqual(Object.keys(outputs), ['ok', 'holders', 'sources', 'message']);
  assert.deepEqual([outputs.ok, JSON.parse(outputs.holders), JSON.parse(outputs.sources)], ['true', list.holders, list.sources]);
  assert.equal(outputs.message.split('\n').length, 4);
  assert.match(outputs.message, /Mac B（机器 ID m2）：还没有来源/);
  assert.deepEqual(ok.calls(), [['self', 'source-list', '{}']]);
  const bad = fakeCoda(t, { 'source-list': { code: 1, stderr: '没有这台持有机：x（effects: none）' } });
  const failed = bad.spawn('list-sources', { PAYLOAD: JSON.stringify({ holder: 'x' }) });
  assert.equal(failed.status, 0, failed.stderr);
  const result = parseOutputs(readFileSync(bad.output, 'utf8'));
  assert.deepEqual([result.ok, result.holders, result.sources], ['false', '[]', '[]']);
  assert.match(result.message, /没有查到来源：没有这台持有机：x$/);
  assert.deepEqual(bad.calls(), [['self', 'source-list', '{"holder":"x"}']]);
});

test('回归：本机密文不可读导致探测失败时，source-list 与 list-sources 的 lastError 不含密钥文件路径；旧版持有机已发布的带路径 lastError 同样被脱敏', async t => {
  const a = await boot(t, { records: [peerRecord('p-b', 'machine-bbbb', 'Mac B')] });
  await seed(a);
  const keyPath = join(a.state, 'source-secrets', 'main.key');
  rmSync(keyPath);
  mkdirSync(keyPath);   // 读 Key 得到真实的 EISDIR（系统错误自带完整路径）
  await assert.rejects(a.router.sources.probe('main'), error => /^读取本地 API Key 失败（EISDIR）$/.test(error.message) && error.code === 'EISDIR');
  const old = `EACCES: permission denied, open '${a.state}/source-secrets/remote.key'`;
  a.peers.add({ id: 'src-b', owner: 'machine-bbbb', location: 'Mac B', status: { machine: 'Mac B', ready: true, refreshedAt: 1, lastError: old }, spec: { id: 'remote', name: '远端', protocol: 'openai-responses', baseUrlHost: 'b.example.com', authMode: 'none', models: [], capabilities: ['text'], enabled: true, keySet: false, configRevision: 1 } });
  await waitFor(async () => (await a.host.self('source-list')).sources.some(({ id, lastError }) => id === 'main' && lastError), '本机探测失败写进记录');
  const listed = await a.host.self('source-list'), script = await listSources('{}', cliOf(a));
  assert.equal(script.ok, true, script.message);
  for (const out of [listed, script]) {
    const text = textOf(out);
    assert.equal(/source-secrets|\.key|model-router-list-/.test(text) || text.includes(a.state), false, text);
  }
  const sources = Object.fromEntries(listed.sources.map(source => [source.id, source]));
  assert.equal(sources.main.lastError, '读取本地 API Key 失败（EISDIR）');
  assert.equal(sources.remote.lastError, "EACCES: permission denied, open '…'");
  assert.deepEqual(JSON.parse(script.sources), listed.sources);
});

test('回归：list-sources 循环取齐 source-list 的分页：多页合并去重、holders 取首页、输出与单页一致；分页回包异常时失败而不死循环', async t => {
  const h = await boot(t);
  h.router.sourceOps.pageBytes = 1200;
  const models = Array.from({ length: 20 }, (_, i) => `model-${i}-${'x'.repeat(30)}`);
  for (const id of ['s3', 's1', 's2', 's4']) await seed(h, base({ id, models }));
  const calls = [], paged = await listSources('{}', cliOf(h, calls));
  assert.equal(paged.ok, true, paged.message);
  assert.ok(calls.length > 1, `只取了 ${calls.length} 页`);
  assert.deepEqual([JSON.parse(calls[0][2]).cursor, typeof JSON.parse(calls[1][2]).cursor], [undefined, 'string']);
  assert.deepEqual(JSON.parse(paged.sources).map(({ id }) => id), ['s1', 's2', 's3', 's4']);
  const whole = await h.host.self('source-list', { maxBytes: 10_000_000 });
  assert.deepEqual([JSON.parse(paged.holders), JSON.parse(paged.sources)], [whole.holders, whole.sources]);
  assert.match(paged.message, /1 台持有机、4 条来源/);
  // 回包重复同一页、游标不前进、一直有下一页：都是失败，不挂住
  const page = { holders: whole.holders, sources: whole.sources.slice(0, 1) };
  for (const next of [{ nextCursor: '' }, { nextCursor: 5 }, { nextCursor: '["h","s1",""]' }]) {   // 空串、非字符串、游标原地不动
    const out = await listSources('{}', async () => ({ code: 0, stdout: JSON.stringify({ ...page, ...next }), stderr: '' }));
    assert.deepEqual([out.ok, out.holders, out.sources], [false, '[]', '[]']);
  }
  let n = 0;
  const endless = await listSources('{}', async () => ({ code: 0, stdout: JSON.stringify({ ...page, nextCursor: JSON.stringify(['h', `s${++n}`, '']) }), stderr: '' }));
  assert.equal(endless.ok, false);
  assert.ok(n <= 1000);
});

test('回归：list-sources 翻页期间来源被删，键集游标续页不漏项', async t => {
  const h = await boot(t);
  h.router.sourceOps.pageBytes = 1;
  for (const id of ['a', 'b', 'c']) await seed(h, base({ id }));
  const calls = [], cli = cliOf(h, calls);
  const out = await listSources('{}', async args => {
    const ended = await cli(args);
    if (calls.length === 1) { await h.router.sources.remove('a'); await settle(); }
    return ended;
  });
  assert.equal(out.ok, true, out.message);
  assert.equal(calls.length, 3);
  assert.deepEqual(JSON.parse(out.sources).map(({ id }) => id), ['a', 'b', 'c']);
});
