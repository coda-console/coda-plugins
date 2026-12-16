// list-sources 与 save-source 两个能力：BPMN 与卡片字段的静态契约、查询脚本、核对（check）与写入（apply）两步脚本。
// 脚本的 `coda self` 调用换成直接问进程内的 ModelRouter（真实的 SourceOps），跨机用两台 ModelRouter 对接。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fieldsProblem, readWorkflow, workflowProblem } from '@coda-console/protocol/workflow';
import { ModelRouter } from '../../../plugins/model-router/lib/plugin.mjs';
import { PROTOCOLS } from '../../../plugins/model-router/lib/protocols.mjs';
import { PROTOCOL_NAMES, applyCard, parseInput, parseModels, planCard } from '../../../plugins/model-router/lib/source-card.mjs';
import { listSources } from '../../../plugins/model-router/scripts/list-sources.mjs';
import { CHECK, discardApiKeyFile } from '../../../plugins/model-router/lib/source-ops.mjs';
import { applySource } from '../../../plugins/model-router/scripts/save-source-apply.mjs';
import { checkSource } from '../../../plugins/model-router/scripts/save-source-check.mjs';
import { createHarness, manifest, settle, waitFor } from './harness.mjs';

const POLICY = 'model-router/policy@1';
const KEY = 'sk-SECRET-0123456789';
const KEY2 = 'sk-SECOND-9876543210';
const NODE = { plugin: 'model-router', machine: 'machine-aaaa' };
const ROOT = new URL('../../../plugins/model-router/', import.meta.url);
const bpmn = name => readFileSync(new URL(`.coda/capabilities/${name}.bpmn`, ROOT), 'utf8');
const SCRIPT = name => new URL(`scripts/${name}.mjs`, ROOT).pathname;
const base = (extra = {}) => ({ id: 'main', name: '主上游', protocol: 'openai-completions', baseUrl: 'https://api.example.com/v1', ...extra });
const peerRecord = (id, owner, name) => ({ kind: POLICY, id, owner, location: name, spec: { version: null, groups: {} }, status: { machine: name } });
const tempDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'model-router-save-source-'));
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
// 本机 a 与别的机器 b：a 对 b 的 source-ops 流直接接到 b 的模块上。
async function pair(t, { options } = {}) {
  const b = await boot(t), recordB = (await b.own()).id;
  const a = await boot(t, { records: [peerRecord(recordB, 'machine-bbbb', 'Mac B')], options });
  a.coda.openStream = async (ref, name, { method, headers, body, signal }) => b.host.stream({ kind: POLICY, id: ref.id }, name, new Request('http://localhost/', { method, headers, body, signal }), { caller: NODE });
  return { a, b, recordB };
}
// 临时密文文件：<tmp>/save-source-xxxx/apiKey，权限 0600。
function keyFile(t, text = `${KEY}\n`, { mode = 0o600, prefix = 'save-source-', name = 'apiKey' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix)), file = join(dir, name);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(file, text);
  chmodSync(file, mode);
  return file;
}
// `coda self <名> <json>` 的替身：成功回 JSON，失败回带 effects 的错误文本，与真实命令行同形。
const cliOf = (h, calls = []) => async args => {
  calls.push(args);
  try { return { code: 0, stdout: JSON.stringify(await h.host.self(args[1], JSON.parse(args[2]))), stderr: '' }; } catch (error) {
    return { code: 1, stdout: '', stderr: `${error.message}（effects: ${error.effects ?? 'unknown'}）` };
  }
};
const seed = (h, t, source = base(), key = KEY) => h.host.self('source-save', { source, ...(key ? { apiKeyAction: 'set', apiKeyFile: keyFile(t, `${key}\n`) } : {}) });
const check = (h, payload, { runId = 'run-1', calls } = {}) => checkSource(JSON.stringify({ reason: '为了测试', ...payload }), runId, cliOf(h, calls));
const apply = (h, outputs, values, apiKeyFile = '') => applySource({ plan: outputs.plan, values: JSON.stringify(values), apiKeyFile }, cliOf(h));
const cardOf = outputs => JSON.parse(outputs.fields);
const field = (outputs, id) => cardOf(outputs).find(one => one.id === id);
const secretOf = (h, id = 'main') => h.router.sources.store.readSecret(id);
const textOf = value => JSON.stringify(value);
// 运行时脚本的输出写成 name<<边界符 … 边界符 的段落。
const parseOutputs = text => Object.fromEntries([...text.matchAll(/^(\w+)<<(CODA_[0-9a-f]+)\n([\s\S]*?)\n\2\n/gm)].map(([, name, , body]) => [name, body]));

// ---------- 静态契约 ----------

test('清单：版本号取自 package.json 且是 x.y.z，宿主至少 Level 81（coda.modelServices.provide）；三个能力都登记，instructions 在 200 字内并点名三个能力', () => {
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(manifest.engines.coda >= 81, `engines.coda ${manifest.engines.coda}`);
  assert.deepEqual(manifest.contributes.capabilities, ['save-policy', 'list-sources', 'save-source']);
  const { instructions } = manifest.contributes;
  assert.ok(instructions.length <= 200, `${instructions.length} 字`);
  for (const word of ['list-sources', 'save-source', 'save-policy', 'API Key', 'groups', 'base']) assert.ok(instructions.includes(word), word);
});

test('list-sources 与 save-source 的 BPMN 通过 workflowProblem；save-source 的终态与卡片选项正确', async () => {
  for (const name of ['list-sources', 'save-source', 'save-policy']) assert.equal(await workflowProblem(bpmn(name), name), null, name);
  const { root } = await readWorkflow(bpmn('save-source'), 'save-source');
  const process = root.rootElements.find(element => element.$type === 'bpmn:Process');
  const byId = id => process.flowElements.find(element => element.id === id);
  const values = id => byId(id).extensionElements.values;
  const inputs = Object.fromEntries(process.extensionElements.values.filter(value => value.$type === 'coda:Input').map(value => [value.name, value]));
  assert.deepEqual(Object.keys(inputs), ['id', 'reason', 'holder', 'name', 'protocol', 'baseUrl', 'authMode', 'authHeader', 'models', 'capabilities', 'headers', 'extraBody', 'enabled', 'clearApiKey', 'createOnly']);
  assert.deepEqual(['id', 'reason'].map(name => String(inputs[name].required)), ['true', 'true']);
  assert.deepEqual(['clearApiKey', 'createOnly'].map(name => [inputs[name].type, inputs[name].default]), [['boolean', 'false'], ['boolean', 'false']]);
  for (const name of ['holder', 'name', 'protocol', 'baseUrl', 'authMode', 'authHeader', 'models', 'capabilities', 'headers', 'extraBody', 'enabled']) assert.equal(inputs[name].default, '', name);
  assert.match(process.title, /check\.title/);
  for (const [id, saveFields] of [['ask', 'name,baseUrl,models,apiKey'], ['ask-no-key', 'name,baseUrl,models']]) {
    assert.equal(byId(id).$type, 'bpmn:UserTask');
    assert.equal(byId(id).assignee, 'user');
    const [fields, save, decline] = values(id);
    assert.equal(fields.value, '=check.fields');
    assert.deepEqual([save.id, save.primary, save.fields], ['save', true, saveFields]);
    assert.deepEqual([decline.id, decline.fields], ['decline', 'note']);
  }
  assert.deepEqual(['saved', 'failed', 'unknown', 'invalid', 'declined-noted', 'declined'].map(id => byId(id).$type), Array(6).fill('bpmn:EndEvent'));
  for (const id of ['saved', 'failed', 'unknown', 'invalid', 'declined-noted', 'declined']) {
    const names = values(id).map(value => value.name);
    for (const name of ['result', 'effects', 'message']) assert.ok(names.includes(name), `${id} 缺 ${name}`);
  }
  assert.deepEqual(values('declined-noted').map(value => value.name).includes('note'), true);
  const env = Object.fromEntries(values('apply').filter(value => value.$type === 'coda:Env').map(value => [value.name, value.value]));
  assert.deepEqual(Object.keys(env), ['PLAN', 'CARD_VALUES', 'API_KEY_FILE']);
  assert.equal(env.PLAN, '=check.plan');
  assert.equal(env.CARD_VALUES, '=if ask.chose.save then ask.values else ask-no-key.values');
  assert.match(env.API_KEY_FILE, /^=if ask\.chose\.save then ask\.secrets\.apiKey else ""$/);
  // 密文只在写入步骤的环境里出现一次：终态的输出、状态、消息都不引用 secrets 与 API_KEY_FILE。
  const source = bpmn('save-source');
  assert.equal(source.match(/secrets/g).length, 1);
  assert.equal(source.match(/API_KEY_FILE/g).length, 1);
  const { root: list } = await readWorkflow(bpmn('list-sources'), 'list-sources');
  const listProcess = list.rootElements.find(element => element.$type === 'bpmn:Process');
  assert.equal(listProcess.flowElements.find(element => element.id === 'list').extensionElements.values.find(value => value.name === 'PAYLOAD').value, '={ holder: inputs.holder }');
});

const holder = { machine: 'machine-aaaa', name: 'Mac A', local: true, offline: false, recordId: 'rec-a' };
const stored = (extra = {}) => ({
  recordId: 'rec', id: 'main', name: '主上游', protocol: 'openai-completions', baseUrl: 'https://api.example.com/v1', authMode: 'default', models: [], headers: {}, extraBody: {},
  capabilities: ['text', 'structured', 'vision'], enabled: true, keySet: true, configRevision: 3, ...extra,
});
const planOf = (payload, source = null, runId = '1234567') => planCard(parseInput({ id: 'main', reason: '为了测试', ...payload }), { holder, source, clashId: null }, runId);

test('卡片字段：各种变体都通过 fieldsProblem，保存按钮提交的字段与卡片上的输入字段完全一致', () => {
  const variants = {
    新建启用: planOf(base()),
    新建停用: planOf(base({ enabled: 'false' })),
    免鉴权: planOf(base({ authMode: 'none' })),
    更新已有Key: planOf({}, stored()),
    更新未配Key: planOf({ name: '改名' }, stored({ keySet: false })),
    更新清Key: planOf({ clearApiKey: true }, stored()),
    带请求头与请求体: planOf(base({ headers: '{"x-org":"acme"}', extraBody: '{"top_p":0.5}' })),
    空型号: planOf(base({ models: '[]' })),
    有型号: planOf(base({ models: 'a, b\nc' })),
    自定义头: planOf(base({ authMode: 'header', authHeader: 'X-Token' })),
    六种协议: planOf(base({ protocol: 'system-one' })),
  };
  for (const [name, card] of Object.entries(variants)) {
    assert.equal(fieldsProblem(card.fields, name), null, name);
    assert.ok(card.fields.length <= 7, name);
    const inputs = card.fields.filter(({ type }) => type === 'text' || type === 'secret').map(({ id }) => id).filter(id => id !== 'note');
    const saveFields = card.askKey ? ['name', 'baseUrl', 'models', 'apiKey'] : ['name', 'baseUrl', 'models'];
    assert.deepEqual(inputs, saveFields, name);
    assert.equal(card.fields.at(-1).id, 'note', name);
    assert.deepEqual(card.fields.slice(0, 1).map(({ id, type }) => [id, type]), [['summary', 'markdown']]);
    for (const one of card.fields) {
      assert.equal(Object.hasOwn(one, 'default') && one.default === '', false, `${name}.${one.id} 不能有空的 default`);
      if (one.type === 'text' && Object.hasOwn(one, 'default')) assert.ok(/\S/.test(one.default) && one.default.length <= one.maxLength, `${name}.${one.id}`);
    }
  }
  // 校验器是真的：有空 default 的卡会被它拦下。
  assert.match(fieldsProblem([{ type: 'text', id: 'x', label: 'x', default: '' }], '负对照'), /default/);
  assert.equal(variants.空型号.fields.find(({ id }) => id === 'models').default, undefined);
  assert.equal(variants.有型号.fields.find(({ id }) => id === 'models').default, 'a\nb\nc');
  assert.equal(variants.免鉴权.askKey, false);
  assert.equal(variants.更新清Key.askKey, false);
  assert.equal(variants.新建启用.askKey, true);
  assert.deepEqual(variants.带请求头与请求体.fields.find(({ id }) => id === 'extras'), { type: 'code', id: 'extras', label: '额外请求头与请求体', text: JSON.stringify({ headers: { 'x-org': 'acme' }, extraBody: { top_p: 0.5 } }, null, 2) });
  assert.equal(variants.新建启用.fields.some(({ id }) => id === 'extras'), false);
});

test('卡片：密钥字段的 label 与 required、临时目录名与 takeApiKey 的校验对齐', () => {
  const key = card => card.fields.find(({ id }) => id === 'apiKey');
  assert.deepEqual([key(planOf(base())).label, key(planOf(base())).required], ['API Key', true]);
  assert.deepEqual([key(planOf(base({ enabled: 'false' }))).label, key(planOf(base({ enabled: 'false' }))).required], ['API Key（可选，留空先存为未就绪）', false]);
  assert.deepEqual([key(planOf({}, stored())).label, key(planOf({}, stored())).required], ['API Key（留空保留现有 Key）', false]);
  assert.deepEqual([key(planOf({}, stored({ keySet: false }))).label, key(planOf({}, stored({ keySet: false }))).required], ['API Key（当前未配，留空保持未就绪）', false]);
  const secret = key(planOf(base()));
  assert.deepEqual([secret.type, secret.masked, secret.autofill, secret.keep, secret.maxLength], ['secret', true, 'password', 'session', 4096]);
  for (const runId of ['1234567', 'a/b c', 'x'.repeat(200), '!!!']) {
    const { dir } = key(planOf(base(), null, runId));
    assert.match(dir, /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/, runId);
    assert.ok(dir.startsWith('save-source-') && dir.length <= 80, runId);
  }
  assert.equal(key(planOf(base(), null, '1234567')).dir, 'save-source-1234567');
  for (const one of Object.values({ a: planOf(base()), b: planOf({}, stored({ keySet: false })), c: planOf(base({ enabled: 'false' })) }).flatMap(({ fields }) => fields)) assert.ok(one.label === undefined || one.label.length <= 40, one.label);
  assert.ok(planOf(base()).fields.find(({ id }) => id === 'models').label.length <= 40);
});

test('卡片 summary：持有机、操作、标识、协议、鉴权、能力与状态，更新有变化标 旧 → 新，清 Key 醒目', () => {
  const text = card => card.fields[0].text;
  const created = text(planOf(base({ protocol: 'anthropic-messages' })));
  for (const part of ['Mac A', '本机', 'machine-aaaa', '新建来源', '`main`', 'Anthropic Messages（anthropic-messages）', 'x-api-key', 'text、structured、vision', '启用']) assert.ok(created.includes(part), part);
  const remote = planCard(parseInput({ id: 'main', reason: 'r', name: '改名' }), { holder: { ...holder, machine: 'machine-bbbb', name: 'Mac B', local: false }, source: stored(), clashId: null }, '1');
  for (const part of ['Mac B', '远端', 'machine-bbbb', '更新来源（当前 v3，已配置 API Key）']) assert.ok(text(remote).includes(part), part);
  const updated = text(planOf({ protocol: 'decisions', authMode: 'none', enabled: 'false' }, stored({ keySet: false })));
  for (const part of ['未配置 API Key', 'OpenAI Chat（openai-completions） → OpenRouter Decisions（decisions）', '默认：Authorization: Bearer → 免鉴权', '**能力**：text、structured、vision\n', '启用 → 停用']) assert.ok(updated.includes(part), part);
  assert.ok(text(planOf({ clearApiKey: true }, stored())).includes('**本次将清除现有 API Key**'));
  assert.ok(text(planOf(base({ authMode: 'none' }))).includes('免鉴权'));
  assert.ok(text(planOf(base({ authMode: 'header', authHeader: 'X-Token' }))).includes('自定义头 `x-token`'));
  assert.ok(text(planOf(base())).length <= 4000);
});

test('确认卡标题：新建或更新、来源显示名与持有机，相同 id 在不同持有机或名称下可区分', () => {
  const on = (machine, name, payload, source = null) => planCard(parseInput({ id: 'main', reason: 'r', ...payload }), { holder: { ...holder, machine, name, local: false }, source, clashId: null }, '1').title;
  const titles = [
    on('machine-aaaa', 'Mac A', base()), on('machine-bbbb', 'Mac B', base()), on('machine-aaaa', 'Mac A', base({ name: '备用上游' })),
    on('machine-aaaa', 'Mac A', { name: '主上游' }, stored()),
  ];
  assert.deepEqual(titles, ['新建来源：主上游（Mac A）', '新建来源：主上游（Mac B）', '新建来源：备用上游（Mac A）', '更新来源：主上游（Mac A）']);
  assert.equal(new Set(titles).size, 4);
  assert.equal(on('machine-aaaa', 'Mac\nA', base()), '新建来源：主上游（Mac A）');
  assert.equal(on('machine-aaaa', ' \r\n ', base()), '新建来源：主上游（machine-aaaa）');
  assert.equal(titles.some(title => /[\r\n]/.test(title)), false);
});

test('parseInput 与 parseModels：规整入参，坏值给明确原因', () => {
  assert.deepEqual(parseModels(' a, b\nc ,, [x] '), ['a', 'b', 'c', '[x]']);
  assert.deepEqual(parseModels('["m1", " m2 ", ""]'), ['m1', 'm2']);
  assert.deepEqual([parseModels(''), parseModels('[]'), parseModels(undefined)], [[], [], []]);
  for (const bad of ['[oops', '[1]']) assert.throws(() => parseModels(bad), TypeError, bad);
  const input = parseInput({ id: ' main ', reason: '  一行\n说明  ', holder: ' Mac B ', models: '', capabilities: '["text"]', headers: '{"x-a":"b"}', extraBody: '{}', enabled: ' TRUE ', clearApiKey: false });
  assert.deepEqual([input.id, input.reason, input.holder, input.models, input.capabilities, input.headers, input.extraBody, input.enabled, input.createOnly], ['main', '一行 说明', 'Mac B', undefined, ['text'], { 'x-a': 'b' }, {}, true, false]);
  for (const [raw, pattern] of [
    [{ id: 'a b', reason: 'r' }, /id 须为/], [{ id: 'x'.repeat(65), reason: 'r' }, /id 须为/], [{ reason: 'r' }, /id 须为/],
    [{ id: 'a', reason: '  \n ' }, /reason 不能为空/], [{ id: 'a' }, /reason 不能为空/], [{ id: 'a', reason: 'x'.repeat(201) }, /reason 至多/],
    [{ id: 'a', reason: 'r', authMode: 'basic' }, /authMode 须为/], [{ id: 'a', reason: 'r', enabled: 'maybe' }, /enabled 须为/],
    [{ id: 'a', reason: 'r', headers: '[]' }, /headers 须为 JSON 对象/], [{ id: 'a', reason: 'r', headers: '{' }, /headers 须为合法的 JSON 对象/],
    [{ id: 'a', reason: 'r', extraBody: '"x"' }, /extraBody 须为 JSON 对象/], [{ id: 'a', reason: 'r', capabilities: 'text' }, /capabilities 须为合法的 JSON 数组/],
    [{ id: 'a', reason: 'r', capabilities: '{}' }, /capabilities 须为 JSON 数组/], [{ id: 'a', reason: 'r', clearApiKey: 'yes' }, /clearApiKey 须为布尔/],
    [{ id: 'a', reason: 'r', createOnly: 1 }, /createOnly 须为布尔/], [{ id: 'a', reason: 'r', name: 5 }, /name 须为字符串/], [null, /入参须为对象/],
  ]) assert.throws(() => parseInput(raw), pattern, textOf(raw));
});

test('applyCard：回填 name、baseUrl、models 并完整重校验；留空的 models 是 []', () => {
  const { plan } = planOf(base({ models: 'a' }));
  assert.deepEqual(applyCard(plan, { name: ' 新名字 ', baseUrl: 'https://new.example.com/v1/', models: 'x, y' }), { ...plan.source, name: '新名字', baseUrl: 'https://new.example.com/v1', models: ['x', 'y'] });
  assert.deepEqual(applyCard(plan, { name: 'n', baseUrl: 'https://a.example.com', models: '["j"]' }).models, ['j']);
  assert.deepEqual(applyCard(plan, { name: 'n', baseUrl: 'https://a.example.com', models: '' }).models, []);
  assert.deepEqual(applyCard(plan, { name: 'n', baseUrl: 'https://a.example.com' }).models, []);
  for (const [values, pattern] of [[{ name: '', baseUrl: 'https://a.example.com' }, /name/], [{ name: 'n', baseUrl: '' }, /baseUrl/], [{ name: 'n', baseUrl: 'https://u:p@a.example.com' }, /内嵌用户名密码/],
    [{ name: 'n', baseUrl: 'https://a.example.com/?k=1' }, /查询串/], [{ name: 'n', baseUrl: 'ftp://a.example.com' }, /http/], [{ name: 'n', baseUrl: 'https://a.example.com', models: '[oops' }, /models/]]) assert.throws(() => applyCard(plan, values), pattern, textOf(values));
  assert.throws(() => applyCard(null, {}), /plan 不合规/);
  assert.throws(() => applyCard({ source: 3 }, {}), /plan 不合规/);
});

// ---------- list-sources ----------

test('list-sources：全空间、按持有机筛选、错误透传，且只含非密摘要', async t => {
  const a = await boot(t, { records: [peerRecord('p-b', 'machine-bbbb', 'Mac B')] });
  await seed(a, t, base({ headers: { 'x-org': 'acme' }, extraBody: { top_p: 0.5 }, authMode: 'header', authHeader: 'x-token', models: ['m1'] }));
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

// ---------- save-source-check ----------

test('check：6 种协议新建，默认值、能力与计划都对', async t => {
  const h = await boot(t), me = (await h.own()).owner;
  for (const protocol of Object.keys(PROTOCOLS)) {
    const out = await check(h, base({ id: `s-${protocol}`, protocol }));
    assert.equal(out.ok, true, out.error);
    const { source, ...plan } = JSON.parse(out.plan);
    assert.deepEqual(plan, { holder: me, holderName: 'Mac A', isNew: true, createOnly: true, clearApiKey: false });
    assert.deepEqual([source.protocol, source.authMode, source.models, source.headers, source.extraBody, source.capabilities, source.enabled], [protocol, 'default', [], {}, {}, PROTOCOLS[protocol].capabilities, true]);
    assert.equal(out.askKey, true);
    assert.equal(out.title, `新建来源：主上游（Mac A）`);
    assert.equal(out.reason, '为了测试');
    assert.equal(out.error, '');
    assert.equal(fieldsProblem(cardOf(out), protocol), null);
    assert.ok(field(out, 'summary').text.includes(PROTOCOL_NAMES[protocol]));
  }
});

test('check：局部更新保留未传字段，绑定现有版本与持有机', async t => {
  const h = await boot(t), me = (await h.own()).owner;
  await seed(h, t, base({ models: ['m1', 'm2'], headers: { 'x-org': 'acme' }, extraBody: { top_p: 0.5 }, authMode: 'header', authHeader: 'x-token', capabilities: ['text'], enabled: false }));
  const out = await check(h, { id: 'main', name: '改名' });
  assert.equal(out.ok, true, out.error);
  const { source, ...plan } = JSON.parse(out.plan);
  assert.deepEqual(plan, { holder: me, holderName: 'Mac A', isNew: false, createOnly: false, expectedRevision: 1, clearApiKey: false });
  assert.deepEqual(source, { id: 'main', name: '改名', protocol: 'openai-completions', baseUrl: 'https://api.example.com/v1', authMode: 'header', authHeader: 'x-token', models: ['m1', 'm2'], headers: { 'x-org': 'acme' }, extraBody: { top_p: 0.5 }, capabilities: ['text'], enabled: false, spaceService: false });
  assert.equal(out.title, '更新来源：改名（Mac A）');
  assert.equal(field(out, 'name').default, '改名');
  assert.equal(field(out, 'baseUrl').default, 'https://api.example.com/v1');
  assert.equal(field(out, 'models').default, 'm1\nm2');
  assert.equal(field(out, 'extras').text.includes('acme'), true);
  assert.equal(field(out, 'apiKey').required, false);
  assert.equal(field(out, 'apiKey').label, 'API Key（留空保留现有 Key）');
  assert.ok(field(out, 'summary').text.includes('更新来源（当前 v1，已配置 API Key）'));
});

test('check：新建未传 capabilities 取协议默认；更新一律保留原能力（换协议也不改），显式传 capabilities 优先', async t => {
  const h = await boot(t);
  await seed(h, t, base({ capabilities: ['text'] }));
  assert.deepEqual(JSON.parse((await check(h, { id: 'main', name: 'x' })).plan).source.capabilities, ['text']);
  assert.deepEqual(JSON.parse((await check(h, { id: 'main', protocol: 'openai-completions' })).plan).source.capabilities, ['text']);
  assert.deepEqual(JSON.parse((await check(h, { id: 'main', protocol: 'openai-responses' })).plan).source.capabilities, ['text']);
  assert.deepEqual(JSON.parse((await check(h, { id: 'main', protocol: 'decisions' })).plan).source.capabilities, ['text']);
  assert.deepEqual(JSON.parse((await check(h, { id: 'main', protocol: 'google-gemini' })).plan).source.capabilities, ['text']);
  assert.deepEqual(JSON.parse((await check(h, { id: 'main', protocol: 'decisions', capabilities: '["text","vision"]' })).plan).source.capabilities, ['text', 'vision']);
  const bad = await check(h, { id: 'main', capabilities: '["audio"]' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /capabilities/);
});

test('check：authMode 离开 header 时清掉旧 authHeader，留在 header 保留或替换，换进 header 必须给头名', async t => {
  const h = await boot(t);
  await seed(h, t, base({ authMode: 'header', authHeader: 'x-token' }));
  const plan = async payload => { const out = await check(h, { id: 'main', ...payload }); assert.equal(out.ok, true, out.error); return JSON.parse(out.plan).source; };
  assert.equal((await plan({ authMode: 'bearer' })).authHeader, undefined);
  assert.equal(Object.hasOwn(await plan({ authMode: 'none' }), 'authHeader'), false);
  assert.equal((await plan({})).authHeader, 'x-token');
  assert.equal((await plan({ authMode: 'header' })).authHeader, 'x-token');
  assert.equal((await plan({ authHeader: 'X-Other' })).authHeader, 'x-other');
  await seed(h, t, base({ id: 'plain' }), null);
  const needs = await check(h, { id: 'plain', authMode: 'header' });
  assert.equal(needs.ok, false);
  assert.match(needs.error, /authHeader/);
  const stray = await check(h, { id: 'plain', authHeader: 'x-token' });
  assert.equal(stray.ok, false);
  assert.match(stray.error, /authHeader 只能与 authMode 为 header 同用/);
});

test('check：models 的 JSON、逗号、换行与 "[]" 清空；留空保留原值', async t => {
  const h = await boot(t);
  await seed(h, t, base({ models: ['old'] }));
  const models = async text => { const out = await check(h, { id: 'main', models: text }); assert.equal(out.ok, true, out.error); return JSON.parse(out.plan).source.models; };
  assert.deepEqual(await models(''), ['old']);
  assert.deepEqual(await models('["a","b"]'), ['a', 'b']);
  assert.deepEqual(await models('a, b'), ['a', 'b']);
  assert.deepEqual(await models('a\nb\r\nc'), ['a', 'b', 'c']);
  assert.deepEqual(await models('[]'), []);
  assert.equal(field(await check(h, { id: 'main', models: '[]' }), 'models').default, undefined);
  const commas = await check(h, { id: 'main', models: '["a,b"]' });
  assert.equal(commas.ok, true, commas.error);
  assert.equal(field(commas, 'models').default, '["a,b"]');
  const created = JSON.parse((await check(h, base({ id: 'fresh' }))).plan).source;
  assert.deepEqual(created.models, []);
});

test('check：enabled 为空、true、false（忽略大小写与空白），其他值拒绝', async t => {
  const h = await boot(t);
  await seed(h, t, base({ enabled: false }));
  const enabled = async (payload, id = 'main') => { const out = await check(h, { id, ...payload }); assert.equal(out.ok, true, out.error); return JSON.parse(out.plan).source.enabled; };
  assert.equal(await enabled({}), false);
  assert.equal(await enabled({ enabled: 'true' }), true);
  assert.equal(await enabled({ enabled: ' True ' }), true);
  assert.equal(await enabled({ enabled: 'FALSE' }), false);
  assert.equal(await enabled(base({ id: 'new-one' }), 'new-one'), true);
  assert.equal(await enabled({ ...base({ id: 'new-two' }), enabled: 'false' }, 'new-two'), false);
  const bad = await check(h, { id: 'main', enabled: 'yes' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /enabled 须为/);
  assert.equal(field(await check(h, { id: 'main', enabled: 'true' }), 'summary').text.includes('停用 → 启用'), true);
});

test('check：clearApiKey 更新时免鉴权不出 Key 字段，新建传 true 直接拒绝', async t => {
  const h = await boot(t);
  await seed(h, t);
  const cleared = await check(h, { id: 'main', clearApiKey: true });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.askKey, false);
  assert.equal(field(cleared, 'apiKey'), undefined);
  assert.equal(JSON.parse(cleared.plan).clearApiKey, true);
  assert.ok(field(cleared, 'summary').text.includes('本次将清除现有 API Key'));
  const fresh = await check(h, { ...base({ id: 'brand-new' }), clearApiKey: true });
  assert.deepEqual([fresh.ok, fresh.fields, fresh.plan], [false, '', '']);
  assert.match(fresh.error, /clearApiKey 仅用于更新已有来源/);
  const open = await check(h, { id: 'main', authMode: 'none' });
  assert.deepEqual([open.ok, open.askKey, field(open, 'apiKey')], [true, false, undefined]);
});

test('check：createOnly 已存在、大小写冲突、空 reason、缺必填都拒绝且不出卡', async t => {
  const h = await boot(t);
  await seed(h, t);
  const refused = async (payload, pattern, what) => {
    const out = await checkSource(JSON.stringify({ reason: '为了测试', ...payload }), 'run-1', cliOf(h));
    assert.deepEqual([out.ok, out.fields, out.plan, out.title, out.askKey], [false, '', '', '', false], what);
    assert.match(out.error, pattern, what);
  };
  await refused({ id: 'main', createOnly: true }, /已有来源 main.*createOnly/, 'createOnly');
  await refused(base({ id: 'MAIN' }), /id 与持有机上已有的 main 只差大小写/, '大小写');
  await refused({ ...base({ id: 'x' }), reason: '' }, /reason 不能为空/, '空 reason');
  await refused({ ...base({ id: 'x' }), reason: ' \n ' }, /reason 不能为空/, '空白 reason');
  await refused({ id: 'x', name: 'n' }, /新建来源须提供 protocol、baseUrl/, '缺必填');
  await refused({ id: 'bad id!' }, /id 须为/, '坏 id');
  const created = await check(h, { ...base({ id: 'free' }), createOnly: true });
  assert.equal(created.ok, true);
});

test('check：URL 与凭据头违规、超长内容全部拒绝（含「请在管理页配置」）', async t => {
  const h = await boot(t);
  const refused = async (payload, pattern) => {
    const out = await check(h, base(payload));
    assert.equal(out.ok, false, out.plan);
    assert.deepEqual([out.fields, out.plan], ['', '']);
    assert.match(out.error, pattern);
  };
  await refused({ baseUrl: 'https://user:pass@api.example.com/v1' }, /内嵌用户名密码/);
  await refused({ baseUrl: 'https://api.example.com/v1?key=1' }, /查询串/);
  await refused({ baseUrl: 'https://api.example.com/v1#frag' }, /查询串或片段/);
  await refused({ baseUrl: 'ftp://api.example.com' }, /http/);
  await refused({ headers: '{"Authorization":"Bearer x"}' }, /凭据头 authorization/);
  await refused({ headers: '{"x-api-key":"x"}' }, /凭据头/);
  await refused({ headers: '{"Host":"evil"}' }, /保留的头 host/);
  await refused({ authMode: 'header', authHeader: 'x-token', headers: '{"X-Token":"x"}' }, /凭据头 x-token/);
  await refused({ protocol: 'nope' }, /protocol 须为/);
  await refused({ name: 'x'.repeat(101) }, /name 须为/);
  await refused({ baseUrl: `https://api.example.com/${'a'.repeat(2000)}` }, /baseUrl 超过 2000.*请在管理页配置/);
  await refused({ baseUrl: 'https://api.example.com/a\nb' }, /含换行.*请在管理页配置/);
  await refused({ models: JSON.stringify(Array.from({ length: 200 }, (_, i) => `model-${String(i).padStart(4, '0')}-${'x'.repeat(20)}`)) }, /静态型号超过 4000.*请在管理页配置/);
  await refused({ headers: JSON.stringify(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`x-h${i}`, 'v'.repeat(1000)]))) }, /超过 16384.*请在管理页配置/);
  // 格式化后超限但紧凑 JSON 放得下：退回紧凑展示，照常出卡。
  const wide = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`k${String(i).padStart(4, '0')}`, 1]));
  const out = await check(h, base({ extraBody: JSON.stringify(wide) }));
  assert.equal(out.ok, true, out.error);
  assert.equal(field(out, 'extras').text, JSON.stringify({ extraBody: wide }));
  assert.equal(fieldsProblem(cardOf(out)), null);
});

test('check：远端持有机——读到配置出卡并锁定机器 ID；旧版、离线、连不上都拒绝不出卡', async t => {
  const { a, b } = await pair(t);
  await seed(b, t, base({ models: ['m1'] }));
  const out = await check(a, { id: 'main', holder: 'Mac B', name: '远端改名' });
  assert.equal(out.ok, true, out.error);
  const plan = JSON.parse(out.plan);
  assert.deepEqual([plan.holder, plan.holderName, plan.isNew, plan.expectedRevision, plan.source.models, plan.source.name], ['machine-bbbb', 'Mac B', false, 1, ['m1'], '远端改名']);
  assert.ok(field(out, 'summary').text.includes('远端'));
  const byId = JSON.parse((await check(a, { ...base({ id: 'only-b' }), holder: 'machine-bbbb' })).plan);
  assert.deepEqual([byId.holder, byId.isNew], ['machine-bbbb', true]);
  const reply = status => async () => new Response('{}', { status });
  const open = a.coda.openStream;
  for (const [stream, pattern] of [
    [reply(404), /尚未支持远程配置来源/],
    [async () => { throw Object.assign(new Error('断了'), { code: 'service_unavailable' }); }, /暂时连不上/],
  ]) {
    a.coda.openStream = stream;
    const refused = await check(a, { id: 'main', holder: 'Mac B' });
    assert.deepEqual([refused.ok, refused.fields, refused.plan], [false, '', '']);
    assert.match(refused.error, pattern);
  }
  a.coda.openStream = open;
  a.peers.machine('machine-bbbb', { offline: true });
  await settle();
  const offline = await check(a, { id: 'main', holder: 'Mac B' });
  assert.equal(offline.ok, false);
  assert.match(offline.error, /当前离线/);
  const nobody = await check(a, { id: 'main', holder: 'nobody' });
  assert.match(nobody.error, /没有这台持有机：nobody/);
});

test('check：缺运行 ID、PAYLOAD 不是 JSON、回包异常都是 ok=false 而不抛', async t => {
  const h = await boot(t);
  assert.match((await checkSource(JSON.stringify({ ...base(), reason: 'r' }), '', cliOf(h))).error, /GITHUB_RUN_ID/);
  assert.equal((await checkSource('not json', 'run-1', cliOf(h))).ok, false);
  assert.equal((await checkSource(undefined, 'run-1', cliOf(h))).ok, false);
  for (const stdout of ['not json', '{}', '{"holder":{"machine":"m","name":"n"},"source":3,"clashId":null}']) {
    const out = await checkSource(JSON.stringify({ ...base(), reason: 'r' }), 'run-1', async () => ({ code: 0, stdout, stderr: '' }));
    assert.deepEqual([out.ok, /回包不合规/.test(out.error)], [false, true]);
  }
  const failed = await checkSource(JSON.stringify({ ...base(), reason: 'r' }), 'run-1', async () => ({ code: 1, stdout: '', stderr: '出错了（effects: none）\n' }));
  assert.equal(failed.error, '读取目标持有机上的来源失败：出错了');
});

// ---------- save-source-apply ----------

// 一次完整的 check → 用户在卡上填 → apply；values 是用户提交的卡片值。
async function run(h, t, { payload, values, key = KEY, source } = {}) {
  const out = await check(h, payload);
  assert.equal(out.ok, true, out.error);
  const { name, baseUrl, models } = Object.fromEntries(cardOf(out).filter(({ default: value }) => value !== undefined).map(({ id, default: value }) => [id, value]));
  const file = key ? keyFile(t, `${key}\n`) : '';
  const result = await apply(h, out, { name, baseUrl, models: models ?? '', ...values }, file);
  return { out, file, result, source };
}

test('apply：本机新建——卡片值回填，Key 走 set 且临时文件已销毁，输出不含 Key 与路径', async t => {
  const h = await boot(t);
  const { file, result } = await run(h, t, { payload: base({ models: 'a' }), values: { name: '卡上改的名字', baseUrl: 'https://edited.example.com/v1', models: 'x\ny' } });
  assert.deepEqual([result.result, result.effects, result.created, result.reason], ['saved', 'applied', true, '']);
  assert.match(result.message, /已新建来源 main（卡上改的名字）到 Mac A：版本 v1，已就绪/);
  const summary = JSON.parse(result.source);
  assert.deepEqual([summary.id, summary.name, summary.baseUrlHost, summary.models, summary.keySet, summary.ready, summary.configRevision, summary.holderName], ['main', '卡上改的名字', 'edited.example.com', ['x', 'y'], true, true, 1, 'Mac A']);
  const saved = h.router.sources.list().find(({ id }) => id === 'main');
  assert.deepEqual([saved.name, saved.baseUrl, saved.models], ['卡上改的名字', 'https://edited.example.com/v1', ['x', 'y']]);
  assert.equal(secretOf(h), KEY);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(dirname(file)), false);
  for (const leak of [KEY, file, dirname(file)]) assert.equal(textOf(result).includes(leak), false);
});

test('apply：更新时留空 Key 走 keep，带文件走 set，clearApiKey 走 clear；各自回执正确', async t => {
  const h = await boot(t);
  await seed(h, t);
  const kept = await run(h, t, { payload: { id: 'main', name: '仅改名' }, key: null });
  assert.deepEqual([kept.result.result, kept.result.created, secretOf(h)], ['saved', false, KEY]);
  assert.match(kept.result.message, /已更新来源 main（仅改名）到 Mac A：版本 v2，已就绪/);
  const calls = [];
  const out = await check(h, { id: 'main' });
  await applySource({ plan: out.plan, values: JSON.stringify({ name: '仅改名', baseUrl: 'https://api.example.com/v1', models: '' }), apiKeyFile: '' }, cliOf(h, calls));
  assert.deepEqual(JSON.parse(calls[0][2]), { holder: JSON.parse(out.plan).holder, source: JSON.parse(out.plan).source, apiKeyAction: 'keep', createOnly: false, exactHolder: true, expectedRevision: 2 });
  const replaced = await run(h, t, { payload: { id: 'main' }, key: KEY2 });
  assert.deepEqual([replaced.result.result, secretOf(h), existsSync(replaced.file)], ['saved', KEY2, false]);
  const cleared = await run(h, t, { payload: { id: 'main', clearApiKey: true }, key: null });
  assert.deepEqual([cleared.result.result, secretOf(h), JSON.parse(cleared.result.source).keySet, JSON.parse(cleared.result.source).ready], ['saved', null, false, false]);
  assert.match(cleared.result.message, /未就绪（还没配置 API Key）/);
  const clearCalls = [];
  const again = await check(h, { id: 'main', clearApiKey: true });
  await applySource({ plan: again.plan, values: '{"name":"n","baseUrl":"https://api.example.com/v1"}', apiKeyFile: '' }, cliOf(h, clearCalls));
  assert.equal(JSON.parse(clearCalls[0][2]).apiKeyAction, 'clear');
  const set = [];
  const withKey = await check(h, { id: 'main' });
  const file = keyFile(t);
  await applySource({ plan: withKey.plan, values: '{"name":"n","baseUrl":"https://api.example.com/v1"}', apiKeyFile: file }, cliOf(h, set));
  assert.deepEqual([JSON.parse(set[0][2]).apiKeyAction, JSON.parse(set[0][2]).apiKeyFile], ['set', file]);
});

test('apply：停用的新建可不填 Key，存为未就绪', async t => {
  const h = await boot(t);
  const { result } = await run(h, t, { payload: base({ enabled: 'false' }), key: null });
  assert.deepEqual([result.result, secretOf(h)], ['saved', null]);
  assert.match(result.message, /已停用/);
});

test('apply：跨机保存——写到 b，Key 只在 b；回执带持有机名称', async t => {
  const { a, b } = await pair(t);
  const created = await run(a, t, { payload: { ...base({ id: 'far' }), holder: 'Mac B' }, key: KEY2 });
  assert.deepEqual([created.result.result, created.result.effects, created.result.created], ['saved', 'applied', true]);
  assert.match(created.result.message, /到 Mac B/);
  assert.deepEqual([secretOf(b, 'far'), secretOf(a, 'far'), a.router.sources.list().length, b.router.sources.list().map(({ id }) => id)], [KEY2, null, 0, ['far']]);
  assert.equal(JSON.parse(created.result.source).holder, 'machine-bbbb');
  assert.equal(existsSync(created.file), false);
  const updated = await run(a, t, { payload: { id: 'far', holder: 'machine-bbbb', name: '远端改名' }, key: null });
  assert.deepEqual([updated.result.result, updated.result.created, b.router.sources.list()[0].name, secretOf(b, 'far')], ['saved', false, '远端改名', KEY2]);
});

test('apply：版本冲突、被抢先创建、卡片值不合规都是 failed（effects: none），且临时文件销毁', async t => {
  const h = await boot(t);
  await seed(h, t);
  const staleOut = await check(h, { id: 'main', name: '我的' });
  await seed(h, t, base({ name: '别人先改了' }), null);
  const file = keyFile(t);
  const stale = await apply(h, staleOut, { name: '我的', baseUrl: 'https://api.example.com/v1', models: '' }, file);
  assert.deepEqual([stale.result, stale.effects, stale.created, stale.source], ['failed', 'none', false, '']);
  assert.match(stale.message, /^没有保存：/);
  assert.equal(stale.reason, stale.message.slice('没有保存：'.length));
  assert.equal(existsSync(file), false);
  assert.equal(h.router.sources.list()[0].name, '别人先改了');
  const freshOut = await check(h, base({ id: 'racy' }));
  await seed(h, t, base({ id: 'racy', name: '先到先得' }), null);
  const racy = await apply(h, freshOut, { name: 'n', baseUrl: 'https://api.example.com/v1', models: '' }, keyFile(t));
  assert.deepEqual([racy.result, racy.effects], ['failed', 'none']);
  assert.equal(h.router.sources.list().find(({ id }) => id === 'racy').name, '先到先得');
  const calls = [], badOut = await check(h, base({ id: 'bad' })), badFile = keyFile(t);
  const bad = await applySource({ plan: badOut.plan, values: JSON.stringify({ name: 'n', baseUrl: 'https://u:p@x.example.com' }), apiKeyFile: badFile }, cliOf(h, calls));
  assert.deepEqual([bad.result, bad.effects, calls.length], ['failed', 'none', 0]);
  assert.match(bad.message, /内嵌用户名密码/);
  assert.equal(existsSync(badFile), false);
  assert.equal(h.router.sources.list().some(({ id }) => id === 'bad'), false);
});

test('apply：远端 400/409 是 failed；超时与断连是 unknown（effects: unknown），都销毁临时文件', async t => {
  const { a, b } = await pair(t, { options: { sourceOpsTimeouts: { get: 5_000, save: 40 } } });
  const out = await check(a, base({ id: 'far', holder: 'Mac B' }));
  const values = { name: '主上游', baseUrl: 'https://api.example.com/v1', models: '' };
  const open = a.coda.openStream;
  const reply = (status, body) => async () => new Response(JSON.stringify(body), { status });
  for (const [stream, expected, pattern] of [
    [reply(409, { error: { code: 'conflict', message: '已被改动' } }), ['failed', 'none'], /已被改动/],
    [reply(400, { error: { code: 'invalid_input', message: '配置不合规' } }), ['failed', 'none'], /配置不合规/],
    [async () => { throw Object.assign(new Error('断了'), { code: 'service_unavailable' }); }, ['unknown', 'unknown'], /没有给出确定的结果/],
    [(ref, name, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))), ['unknown', 'unknown'], /超时/],
    [reply(500, { error: { message: 'boom' } }), ['unknown', 'unknown'], /HTTP 500/],
  ]) {
    a.coda.openStream = stream;
    const file = keyFile(t);
    const result = await apply(a, out, values, file);
    assert.deepEqual([result.result, result.effects, result.created, result.source], [...expected, false, ''], pattern.source);
    assert.match(result.message, pattern);
    if (result.result === 'unknown') {
      assert.equal(result.message.split('不要盲目重试').length - 1, 1, '核对提示不叠加');
      assert.match(result.message, /请先用 list-sources（holder="[^"]+"）核对目标机状态；若刚落盘但发布滞后，请到持有机管理页核对实际配置，不要盲目重试$/);
    }
    assert.equal(existsSync(file), false, pattern.source);
    assert.equal(textOf(result).includes(KEY), false);
  }
  assert.match((await apply(a, out, values)).message, /^保存结果未知：/);
  a.coda.openStream = open;
  assert.equal(b.router.sources.list().length, 0);
});

test('apply：coda 调用异常时兜底销毁合法临时文件；effects: none 的是 failed，其余是 unknown', async t => {
  const out = await checkSource(JSON.stringify({ ...base(), reason: 'r' }), 'run-1', async () => ({ code: 0, stdout: JSON.stringify({ holder, source: null, clashId: null }), stderr: '' }));
  const values = JSON.stringify({ name: '主上游', baseUrl: 'https://api.example.com/v1' });
  const outcomes = [
    [{ code: 1, stdout: '', stderr: '被拒绝（effects: none）' }, ['failed', 'none']],
    [{ code: 1, stdout: '', stderr: '连接断开' }, ['unknown', 'unknown']],
    [{ code: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync coda ETIMEDOUT'), { code: 'ETIMEDOUT' }) }, ['unknown', 'unknown']],
    [{ code: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync coda ENOENT'), { code: 'ENOENT' }) }, ['failed', 'none']],
    [{ code: 0, stdout: 'not json', stderr: '' }, ['unknown', 'unknown']],
    [{ code: 0, stdout: '{"ok":true}', stderr: '' }, ['unknown', 'unknown']],
    [{ code: 0, stdout: '{"ok":false,"effects":"unknown","code":"write_failed","message":"可能已写"}', stderr: '' }, ['unknown', 'unknown']],
    [{ code: 0, stdout: '{"ok":false,"effects":"none","code":"conflict","message":"版本冲突"}', stderr: '' }, ['failed', 'none']],
  ];
  for (const [ended, expected] of outcomes) {
    const file = keyFile(t);
    const result = await applySource({ plan: out.plan, values, apiKeyFile: file }, async args => (args[1] === 'source-save' ? ended : null));
    assert.deepEqual([result.result, result.effects], expected, textOf(ended));
    if (result.result === 'unknown') assert.equal(result.message.split('不要盲目重试').length - 1, 1, textOf(ended));
    if (ended.stderr === '连接断开') assert.match(result.message, /^保存结果未知：连接断开。请先用 list-sources（holder="[^"]+"）核对目标机状态；若刚落盘但发布滞后，请到持有机管理页核对实际配置，不要盲目重试$/);
    assert.equal(existsSync(file), false, textOf(ended));
    assert.equal(textOf(result).includes(file), false);
  }
  // 路径不合法或文件不合规时，一概不动：不在 save-source-* 目录、文件名不是 apiKey、权限过宽、符号链接。
  const guarded = [
    keyFile(t, `${KEY}\n`, { prefix: 'other-' }), keyFile(t, `${KEY}\n`, { name: 'secret' }), keyFile(t, `${KEY}\n`, { mode: 0o644 }),
  ];
  const real = keyFile(t), linkDir = mkdtempSync(join(tmpdir(), 'save-source-')), link = join(linkDir, 'apiKey');
  t.after(() => rmSync(linkDir, { recursive: true, force: true }));
  symlinkSync(real, link);
  for (const file of [...guarded, link]) {
    const result = await applySource({ plan: out.plan, values, apiKeyFile: file }, async () => ({ code: 1, stdout: '', stderr: '失败' }));
    assert.equal(result.result, 'unknown');
    assert.equal(existsSync(file), true, `不该删：${file}`);
    assert.equal(textOf(result).includes(file), false);
  }
  assert.equal(readFileSync(real, 'utf8'), `${KEY}\n`);
  // 解析阶段就失败（plan 坏了）：同样兜底销毁，且不调 coda。
  const early = keyFile(t), calls = [];
  const broken = await applySource({ plan: 'not json', values, apiKeyFile: early }, async args => { calls.push(args); return { code: 0, stdout: '{}', stderr: '' }; });
  assert.deepEqual([broken.result, broken.effects, calls.length, existsSync(early)], ['failed', 'none', 0, false]);
  // 错误文本里带了路径也会被抹掉。
  const leaky = keyFile(t);
  const hidden = await applySource({ plan: out.plan, values, apiKeyFile: leaky }, async () => ({ code: 1, stdout: '', stderr: `读不了 ${leaky}（effects: none）` }));
  assert.equal(textOf(hidden).includes(leaky), false);
  assert.match(hidden.message, /读不了 …/);
});

test('回归：含逗号、换行或以 [ 开头的型号在确认卡上无损回显，不改动直接回填后原样保存', async t => {
  const h = await boot(t);
  for (const [models, shown] of [['["[preview]"]', '["[preview]"]'], ['["family,variant"]', '["family,variant"]'], ['["a","[b]"]', 'a\n[b]'], ['["x","y,z"]', '["x","y,z"]']]) {
    const id = `m${Math.abs([...models].reduce((sum, ch) => sum * 31 + ch.charCodeAt(0) | 0, 7))}`;
    const out = await check(h, { ...base({ id }), models });
    assert.equal(out.ok, true, out.error);
    assert.equal(fieldsProblem(cardOf(out), models), null, models);
    const shownModels = field(out, 'models').default;
    assert.equal(shownModels, shown, models);
    const result = await apply(h, out, { name: '主上游', baseUrl: 'https://api.example.com/v1', models: shownModels }, keyFile(t));
    assert.equal(result.result, 'saved', result.message);
    assert.deepEqual(h.router.sources.list().find(source => source.id === id).models, JSON.parse(models), models);
  }
  // 纯函数同样：planCard → fieldsProblem → applyCard 原样保真。
  for (const models of [['[preview]'], ['family,variant'], ['a', 'b\nc'], ['ok', 'x,y']]) {
    const card = planOf(base({ models: JSON.stringify(models) }));
    assert.equal(fieldsProblem(card.fields, 'x'), null);
    assert.deepEqual(applyCard(card.plan, { name: '主上游', baseUrl: 'https://api.example.com/v1', models: card.fields.find(({ id }) => id === 'models').default }).models, models);
  }
  assert.equal(planOf(base({ models: '["a","b"]' })).fields.find(({ id }) => id === 'models').default, 'a\nb');
  const huge = await check(h, base({ models: JSON.stringify(Array.from({ length: 150 }, (_, i) => `m,${String(i).padStart(3, '0')}-${'x'.repeat(30)}`)) }));
  assert.equal(huge.ok, false);
  assert.match(huge.error, /静态型号超过 4000.*请在管理页配置/);
});

test('回归：确认卡写回固定按机器 ID：原持有机消失、另一台机器名称恰好等于该 ID 时拒绝写入（effects: none），不碰 Key', async t => {
  const a = await boot(t, { records: [peerRecord('p-c', 'machine-cccc', 'machine-gone')] });
  const opened = [];
  a.coda.openStream = async (ref, name) => { opened.push([ref.id, name]); throw new Error('不该连'); };
  const found = { holder: { machine: 'machine-gone', name: 'Mac Gone', local: false, offline: false, recordId: 'p-gone' }, source: null, clashId: null };
  const { plan } = planCard(parseInput({ id: 'main', reason: '为了测试', ...base() }), found, 'run-1');
  const calls = [], file = keyFile(t);
  const result = await applySource({ plan: JSON.stringify(plan), values: JSON.stringify({ name: '主上游', baseUrl: 'https://api.example.com/v1' }), apiKeyFile: file }, cliOf(a, calls));
  assert.deepEqual([result.result, result.effects], ['failed', 'none']);
  assert.match(result.message, /没有这台持有机：machine-gone/);
  assert.equal(JSON.parse(calls[0][2]).exactHolder, true);
  assert.deepEqual(opened, []);
  assert.equal(existsSync(file), false);
  assert.equal(a.router.sources.list().length, 0);
});

test('回归：超长的未知结果消息（机器名自带「不要盲目重试」）仍保留完整核对指引，且不叠加 source-ops 的提示', async () => {
  const { plan } = planOf(base());
  const message = `持有机 不要盲目重试的机器 没有给出确定的结果（${'超长'.repeat(200)}），配置可能已写入；${CHECK}`;
  assert.ok(message.length > 300);
  const result = await applySource({ plan: JSON.stringify(plan), values: JSON.stringify({ name: '主上游', baseUrl: 'https://api.example.com/v1' }) },
    async () => ({ code: 0, stdout: JSON.stringify({ ok: false, effects: 'unknown', code: 'unknown', message }), stderr: '' }));
  assert.deepEqual([result.result, result.effects], ['unknown', 'unknown']);
  assert.ok(result.message.endsWith(`。请先用 list-sources（holder="${plan.holder}"）核对目标机状态；若刚落盘但发布滞后，请到持有机管理页核对实际配置，不要盲目重试`));
  assert.ok(result.message.startsWith('保存结果未知：持有机 不要盲目重试的机器'));
  assert.equal(result.message.includes('source-get'), false);
  assert.equal(result.reason.length, 300);
});

// ---------- 脚本入口 ----------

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
  assert.equal(outputs.message.split('\n').length, 3);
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

test('save-source-check 入口：成功写出卡片与计划，失败退出 0 且 ok=false；多行内容不截断', t => {
  const found = { holder, source: null, clashId: null };
  const ok = fakeCoda(t, { 'source-get': { stdout: JSON.stringify(found) } });
  const ended = ok.spawn('save-source-check', { PAYLOAD: JSON.stringify({ ...base(), reason: '入口测试', models: 'a\nb', holder: '' }) });
  assert.equal(ended.status, 0, ended.stderr);
  const outputs = parseOutputs(readFileSync(ok.output, 'utf8'));
  assert.deepEqual(Object.keys(outputs), ['ok', 'error', 'askKey', 'title', 'reason', 'fields', 'plan']);
  assert.deepEqual([outputs.ok, outputs.askKey, outputs.title, outputs.reason, outputs.error], ['true', 'true', '新建来源：主上游（Mac A）', '入口测试', '']);
  assert.equal(fieldsProblem(JSON.parse(outputs.fields)), null);
  assert.equal(JSON.parse(outputs.fields).find(({ id }) => id === 'apiKey').dir, 'save-source-run-entry');
  assert.equal(JSON.parse(outputs.fields).find(({ id }) => id === 'models').default, 'a\nb');
  assert.deepEqual(ok.calls(), [['self', 'source-get', '{"holder":"","id":"main"}']]);
  const bad = fakeCoda(t, { 'source-get': { code: 1, stderr: '持有机 Mac B 当前离线（effects: none）' } });
  const failed = bad.spawn('save-source-check', { PAYLOAD: JSON.stringify({ ...base(), reason: 'r', holder: 'Mac B' }) });
  assert.equal(failed.status, 0, failed.stderr);
  const result = parseOutputs(readFileSync(bad.output, 'utf8'));
  assert.deepEqual([result.ok, result.fields, result.plan], ['false', '', '']);
  assert.match(result.error, /持有机 Mac B 当前离线/);
  const noRun = ok.spawn('save-source-check', { PAYLOAD: '{}', GITHUB_RUN_ID: '' });
  assert.equal(noRun.status, 0, noRun.stderr);
});

test('save-source-apply 入口：成功与失败都退出 0；GITHUB_OUTPUT、stdout、stderr 里没有 Key 与密文路径', t => {
  const plan = JSON.stringify(planOf(base()).plan);
  const values = JSON.stringify({ name: '主上游', baseUrl: 'https://api.example.com/v1', models: '' });
  const summary = { recordId: null, id: 'main', holder: 'machine-aaaa', holderName: 'Mac A', name: '主上游', protocol: 'openai-completions', baseUrlHost: 'api.example.com', authMode: 'configured', models: [], capabilities: ['text'], enabled: true, keySet: true, ready: true, configRevision: 1 };
  const ok = fakeCoda(t, { 'source-save': { stdout: JSON.stringify({ ok: true, created: true, holder, source: summary }) } });
  const file = keyFile(t);
  const ended = ok.spawn('save-source-apply', { PLAN: plan, CARD_VALUES: values, API_KEY_FILE: file });
  assert.equal(ended.status, 0, ended.stderr);
  const outputs = parseOutputs(readFileSync(ok.output, 'utf8'));
  assert.deepEqual(Object.keys(outputs), ['result', 'effects', 'created', 'source', 'reason', 'message']);
  assert.deepEqual([outputs.result, outputs.effects, outputs.created, JSON.parse(outputs.source)], ['saved', 'applied', 'true', summary]);
  const sent = JSON.parse(ok.calls()[0][2]);
  assert.deepEqual([sent.apiKeyAction, sent.apiKeyFile, sent.createOnly, sent.holder], ['set', file, true, 'machine-aaaa']);
  assert.equal(Object.hasOwn(sent, 'apiKey'), false);
  const failedFile = keyFile(t);
  const bad = fakeCoda(t, { 'source-save': { code: 2, stderr: `坏了 ${failedFile}` } });
  const failed = bad.spawn('save-source-apply', { PLAN: plan, CARD_VALUES: values, API_KEY_FILE: failedFile });
  assert.equal(failed.status, 0, failed.stderr);
  const result = parseOutputs(readFileSync(bad.output, 'utf8'));
  assert.deepEqual([result.result, result.effects], ['unknown', 'unknown']);
  assert.equal(existsSync(failedFile), false);
  const noPlan = bad.spawn('save-source-apply', { PLAN: 'oops', CARD_VALUES: '', API_KEY_FILE: '' });
  assert.equal(noPlan.status, 0, noPlan.stderr);
  for (const text of [readFileSync(ok.output, 'utf8'), readFileSync(bad.output, 'utf8'), ended.stdout, ended.stderr, failed.stdout, failed.stderr, noPlan.stdout, noPlan.stderr])
    for (const leak of [KEY, file, dirname(file), failedFile, dirname(failedFile)]) assert.equal(text.includes(leak), false, leak);
});

test('端到端：check 的输出原样交给 apply，卡片值回填后写入；整个流水线的输出不含 Key', async t => {
  const h = await boot(t);
  const out = await check(h, { ...base({ models: 'a,b' }), reason: '端到端' });
  const card = Object.fromEntries(cardOf(out).filter(({ type }) => type === 'text' || type === 'secret').map(({ id, default: value }) => [id, value ?? '']));
  assert.deepEqual([card.name, card.baseUrl, card.models], ['主上游', 'https://api.example.com/v1', 'a\nb']);
  const file = keyFile(t);
  const result = await applySource({ plan: out.plan, values: JSON.stringify({ name: card.name, baseUrl: card.baseUrl, models: card.models }), apiKeyFile: file }, cliOf(h));
  assert.deepEqual([result.result, result.effects], ['saved', 'applied']);
  assert.equal(secretOf(h), KEY);
  for (const leak of [KEY, file]) assert.equal(textOf([out, result, h.logs]).includes(leak), false, leak);
  const listed = await listSources('{}', cliOf(h));
  assert.deepEqual(JSON.parse(listed.sources).map(({ id, keySet, ready }) => [id, keySet, ready]), [['main', true, true]]);
});

// ---------- 二次评审回归 ----------

test('回归：本机密文不可读导致探测失败时，source-list 与 list-sources 的 lastError 不含密钥文件路径；旧版持有机已发布的带路径 lastError 同样被脱敏', async t => {
  const a = await boot(t, { records: [peerRecord('p-b', 'machine-bbbb', 'Mac B')] });
  await seed(a, t);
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
    assert.equal(/source-secrets|\.key|model-router-save-source/.test(text) || text.includes(a.state), false, text);
  }
  const sources = Object.fromEntries(listed.sources.map(source => [source.id, source]));
  assert.equal(sources.main.lastError, '读取本地 API Key 失败（EISDIR）');
  assert.equal(sources.remote.lastError, "EACCES: permission denied, open '…'");
  assert.deepEqual(JSON.parse(script.sources), listed.sources);
});

test('回归：卡片地址改成非法值、临时 Key 文件又删不掉（目录只读）：failed / none，同时提示 baseUrl 错误与清理失败，输出零路径泄漏', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, t => {
  const file = keyFile(t), dir = dirname(file), { plan } = planOf(base());
  const values = JSON.stringify({ name: '主上游', baseUrl: 'not a url', models: '' });
  const fake = fakeCoda(t, { 'source-save': { stdout: '{}' } });
  chmodSync(dir, 0o500);
  try {
    const ended = fake.spawn('save-source-apply', { PLAN: JSON.stringify(plan), CARD_VALUES: values, API_KEY_FILE: file });
    assert.equal(ended.status, 0, ended.stderr);
    const text = readFileSync(fake.output, 'utf8'), outputs = parseOutputs(text);
    assert.deepEqual([outputs.result, outputs.effects, outputs.created, outputs.source], ['failed', 'none', 'false', '']);
    for (const field of ['reason', 'message']) assert.match(outputs[field], /baseUrl.*清理临时 API Key 文件失败（[A-Z_]+）$/, field);
    assert.equal(outputs.message.split('清理临时 API Key').length, 2);
    assert.equal(existsSync(file), true);
    assert.throws(() => fake.calls(), /ENOENT/);   // 没走到 source-save
    for (const out of [text, ended.stdout, ended.stderr]) for (const leak of [KEY, file, dir]) assert.equal(out.includes(leak), false, leak);
  } finally { chmodSync(dir, 0o700); }
});

test('回归：discardApiKeyFile 区分不存在、不合规与真实删除失败', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, t => {
  const file = keyFile(t), dir = dirname(file);
  assert.deepEqual([discardApiKeyFile(''), discardApiKeyFile(join(tmpdir(), 'save-source-gone', 'apiKey'))], [{ removed: true }, { removed: true }]);
  const wrong = keyFile(t, KEY, { mode: 0o644 }), other = keyFile(t, KEY, { prefix: 'other-' }), link = join(dirname(keyFile(t, KEY, { name: 'real' })), 'apiKey');
  symlinkSync(join(link, '..', 'real'), link);
  for (const bad of [wrong, other, 'relative/apiKey', link]) assert.deepEqual(discardApiKeyFile(bad), { removed: false, skipped: true }, bad);
  for (const kept of [wrong, other]) assert.equal(existsSync(kept), true);
  chmodSync(dir, 0o500);
  try {
    const stuck = discardApiKeyFile(file);
    assert.deepEqual([stuck.removed, /^清理临时 API Key 文件失败（[A-Z_]+）$/.test(stuck.error)], [false, true]);
  } finally { chmodSync(dir, 0o700); }
  assert.deepEqual(discardApiKeyFile(file), { removed: true });
  assert.equal(existsSync(dir), false);
});

test('回归：list-sources 循环取齐 source-list 的分页：多页合并去重、holders 取首页、输出与单页一致；分页回包异常时失败而不死循环', async t => {
  const h = await boot(t);
  h.router.sourceOps.pageBytes = 1200;
  const models = Array.from({ length: 20 }, (_, i) => `model-${i}-${'x'.repeat(30)}`);
  for (const id of ['s3', 's1', 's2', 's4']) await h.host.self('source-save', { source: base({ id, models }) });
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
  for (const id of ['a', 'b', 'c']) await h.host.self('source-save', { source: base({ id }) });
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
