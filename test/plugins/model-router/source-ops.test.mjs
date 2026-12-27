// 来源确认单的底层能力：source-list / source-get / source-save（coda.self）、跨机的 source-ops 流、API Key 临时文件的读取与销毁。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ModelRouter } from '../../../plugins/model-router/lib/plugin.mjs';
import { MAX_BODY } from '../../../plugins/model-router/lib/source-admin.mjs';
import { TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { discardApiKeyFile } from '../../../plugins/model-router/lib/source-ops.mjs';
import { createHarness, manifest, settle } from './harness.mjs';

const POLICY = 'model-router/policy@1';
const KEY = 'sk-SECRET-0123456789';
const KEY2 = 'sk-SECOND-9876543210';
const NODE = { plugin: 'model-router', machine: 'machine-aaaa' };
const base = (extra = {}) => ({ id: 'main', name: '主上游', protocol: 'openai-completions', baseUrl: 'https://api.example.com/v1', ...extra });
const tempDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'model-router-ops-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const peerRecord = (id, owner, name) => ({ kind: POLICY, id, owner, location: name, spec: { version: null, groups: {} }, status: { machine: name } });

// 一台装了 model-router 的机器（直接用 ModelRouter，同一进程里可以起好几台）。
async function boot(t, { records = [], options = {} } = {}) {
  const logs = [], state = tempDir(t), h = createHarness({ state, records });
  const router = new ModelRouter(h.coda, { log: text => logs.push(text), refreshMs: 3_600_000, ...options });
  await router.start();
  t.after(async () => { await router.stop(); h.host.close(); });
  await settle();
  return { ...h, router, logs, state };
}
// 本机 a 与别的机器 b：a 记着 b 的策略记录，a 对 b 的 source-ops 流直接接到 b 的模块上（带 model-router 后端节点的来访身份）。
async function pair(t, { options } = {}) {
  const b = await boot(t), recordB = (await b.own()).id, calls = [];
  const a = await boot(t, { records: [peerRecord(recordB, 'machine-bbbb', 'Mac B')], options });
  a.coda.openStream = async (ref, name, { method, headers, body, signal }) => {
    calls.push({ id: ref.id, name, body: String(body) });
    return b.host.stream({ kind: POLICY, id: ref.id }, name, new Request('http://localhost/', { method, headers, body, signal }), { caller: NODE });
  };
  return { a, b, calls, recordB };
}
// 临时密文文件：<tmp>/save-source-xxxx/apiKey，权限 0600。
function keyFile(t, text = `${KEY}\n`, { mode = 0o600, prefix = 'save-source-', name = 'apiKey' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix)), file = join(dir, name);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(file, text);
  chmodSync(file, mode);
  return file;
}
const save = (h, input) => h.host.self('source-save', input);
const secretOf = (h, id = 'main') => h.router.sources.store.readSecret(id);
const stream = (h, body, { caller = NODE, id, raw } = {}) =>
  h.host.stream({ kind: POLICY, id: id ?? h.recordId }, 'source-ops', new Request('http://localhost/', { method: 'POST', body: raw ?? JSON.stringify(body) }), { caller });
const json = async response => JSON.parse(await response.text());

test('清单：source-ops 只在独立的 manage-sources 权限组里，read、write 都不含它', () => {
  const protocol = manifest.contributes.protocols.find(({ name }) => name === POLICY);
  assert.deepEqual(protocol.capabilities['manage-sources'].streams, ['source-ops']);
  assert.equal(protocol.streams['source-ops'].shape, 'write');
  for (const group of ['read', 'write']) assert.equal(protocol.capabilities[group].streams?.includes('source-ops') ?? false, false);
  assert.deepEqual(manifest.uses[POLICY], ['read', 'write', 'manage-sources']);
});

test('source-list：本机在前、其余按名称与 ID 排序；离线标记；只含非密摘要', async t => {
  const a = await boot(t, { records: [peerRecord('p-c', 'machine-cccc', 'Mac C'), peerRecord('p-b', 'machine-bbbb', 'Mac B')] });
  a.peers.machine('machine-cccc', { offline: true });
  await save(a, { source: base({ models: ['m1'], headers: { 'x-org': 'acme' }, extraBody: { top_p: 0.5 }, authMode: 'header', authHeader: 'x-token' }), apiKeyAction: 'set', apiKeyFile: keyFile(t) });
  a.peers.add({ id: 'src-b', owner: 'machine-bbbb', location: 'Mac B', spec: { id: 'remote', name: '远端', protocol: 'anthropic-messages', baseUrlHost: 'b.example.com', authMode: 'configured', models: [], capabilities: ['text'], enabled: true, keySet: true, configRevision: 3 } });
  await settle();
  const { holders, sources } = await a.host.self('source-list');
  assert.deepEqual(holders.map(({ name, local, offline }) => [name, local, offline]), [['Mac A', true, false], ['Mac B', false, false], ['Mac C', false, true]]);
  assert.deepEqual(holders.map(({ machine, recordId }) => [machine, recordId]).slice(1), [['machine-bbbb', 'p-b'], ['machine-cccc', 'p-c']]);
  assert.equal(holders[0].recordId, (await a.own()).id);
  assert.deepEqual(sources.map(({ id }) => id).sort(), ['main', 'remote']);
  const main = sources.find(({ id }) => id === 'main'), remote = sources.find(({ id }) => id === 'remote');
  assert.deepEqual(Object.keys(main).sort(), ['authMode', 'baseUrlHost', 'capabilities', 'configRevision', 'enabled', 'holder', 'holderName', 'id', 'keySet', 'spaceService', 'local', 'models', 'name', 'offline', 'protocol', 'ready', 'recordId'].sort());
  assert.deepEqual([main.holder, main.holderName, main.local, main.baseUrlHost, main.keySet, main.ready], [(await a.own()).owner, 'Mac A', true, 'api.example.com', true, true]);
  assert.deepEqual([remote.holder, remote.holderName, remote.local, remote.offline, remote.baseUrlHost], ['machine-bbbb', 'Mac B', false, false, 'b.example.com']);
  const text = JSON.stringify([holders, sources, a.logs]);
  for (const secret of [KEY, 'acme', 'x-token', 'top_p', 'https://api.example.com']) assert.equal(text.includes(secret), false, secret);
});

test('source-list：按机器 ID 或名称（忽略大小写）筛选，离线也能查；不存在与同名歧义报错并列出候选', async t => {
  const a = await boot(t, { records: [peerRecord('p-b', 'machine-bbbb', 'Mac B'), peerRecord('p-c', 'machine-cccc', 'Mac C'), peerRecord('p-d', 'machine-dddd', 'mac c')] });
  a.peers.machine('machine-bbbb', { offline: true });
  a.peers.add({ id: 'src-b', owner: 'machine-bbbb', location: 'Mac B', spec: { id: 'remote', name: '远端', protocol: 'openai-responses', baseUrlHost: 'b.example.com', authMode: 'none', models: [], capabilities: ['text'], enabled: true, keySet: false, configRevision: 1 } });
  await save(a, { source: base() });
  await settle();
  const byId = await a.host.self('source-list', { holder: 'machine-bbbb' });
  assert.deepEqual(byId.holders.map(({ machine, offline }) => [machine, offline]), [['machine-bbbb', true]]);
  assert.deepEqual(byId.sources.map(({ id, offline }) => [id, offline]), [['remote', true]]);
  assert.deepEqual((await a.host.self('source-list', { holder: 'MAC b' })).holders.map(({ machine }) => machine), ['machine-bbbb']);
  assert.deepEqual((await a.host.self('source-list', { holder: '' })).holders.length, 4);
  assert.deepEqual((await a.host.self('source-list', { holder: 'Mac A' })).sources.map(({ id }) => id), ['main']);
  await assert.rejects(a.host.self('source-list', { holder: 'nobody' }), error => error.code === 'not_found' && /nobody/.test(error.message) && /Mac B（machine-bbbb）/.test(error.message));
  await assert.rejects(a.host.self('source-list', { holder: 'Mac C' }), error => /machine-cccc/.test(error.message) && /machine-dddd/.test(error.message) && /机器 ID/.test(error.message));
  assert.equal((await a.host.self('source-list', { holder: 'machine-dddd' })).holders[0].name, 'mac c');
});

test('source-get：本机命中返回完整非密配置，不存在与只差大小写分别回空与 clashId', async t => {
  const h = await boot(t);
  await save(h, { source: base({ headers: { 'x-org': 'acme' } }), apiKeyAction: 'set', apiKeyFile: keyFile(t) });
  const hit = await h.host.self('source-get', { id: 'main' });
  assert.equal(hit.clashId, null);
  assert.deepEqual([hit.source.baseUrl, hit.source.headers, hit.source.keySet, hit.holder.local], ['https://api.example.com/v1', { 'x-org': 'acme' }, true, true]);
  assert.equal(JSON.stringify(hit).includes(KEY), false);
  assert.deepEqual(await h.host.self('source-get', { id: 'none' }).then(({ source, clashId }) => [source, clashId]), [null, null]);
  assert.deepEqual(await h.host.self('source-get', { id: 'MAIN' }).then(({ source, clashId }) => [source, clashId]), [null, 'main']);
  for (const id of [undefined, '', 3]) await assert.rejects(h.host.self('source-get', { id }), /id 须为非空字符串/);
});

test('source-get：远端经 source-ops 流读到持有机的配置；离线、旧版、不可达、回包异常都有明确报错', async t => {
  const { a, b, calls, recordB } = await pair(t);
  await save(b, { source: base({ extraBody: { top_p: 0.5 } }), apiKeyAction: 'set', apiKeyFile: keyFile(t) });
  const hit = await a.host.self('source-get', { holder: 'Mac B', id: 'main' });
  assert.deepEqual([hit.holder.machine, hit.source.extraBody, hit.source.keySet, hit.clashId], ['machine-bbbb', { top_p: 0.5 }, true, null]);
  assert.deepEqual(calls.map(({ id, name, body }) => [id, name, JSON.parse(body)]), [[recordB, 'source-ops', { action: 'get', id: 'main' }]]);
  assert.equal(JSON.stringify(hit).includes(KEY), false);
  assert.equal((await a.host.self('source-get', { holder: 'machine-bbbb', id: 'MAIN' })).clashId, 'main');
  const reply = (status, body) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  for (const [open, pattern] of [
    [reply(404, { error: 'x' }), /尚未支持远程配置来源/],
    [async () => { throw Object.assign(new Error('没有这个流'), { code: 'not_found' }); }, /尚未支持远程配置来源/],
    [reply(403, { error: { code: 'forbidden', message: '只收 model-router' } }), /只收 model-router/],
    [async () => { throw Object.assign(new Error('断了'), { code: 'service_unavailable' }); }, /暂时连不上（service_unavailable）/],
    [reply(403, ''), /尚未支持远程配置来源/],
    [reply(403, 'Forbidden'), /尚未支持远程配置来源/],
    [reply(403, { error: { message: '没有 code' } }), /尚未支持远程配置来源/],
    [async () => { throw Object.assign(new Error('宿主拒绝'), { code: 'forbidden' }); }, /尚未支持远程配置来源/],
    [reply(200, 'not json'), /回包不合规/],
    [reply(200, { source: 'x', clashId: null }), /回包不合规/],
    [reply(200, { source: null }), /回包不合规/],
    [reply(200, { source: null, clashId: 3 }), /回包不合规/],
  ]) { a.coda.openStream = open; await assert.rejects(a.host.self('source-get', { holder: 'Mac B', id: 'main' }), pattern); }
  a.peers.machine('machine-bbbb', { offline: true });
  await assert.rejects(a.host.self('source-get', { holder: 'Mac B', id: 'main' }), /离线/);
});

test('source-get：远端回包规整完整配置，不透传未声明的字段', async t => {
  const { a, b } = await pair(t);
  const source = base({
    authMode: 'header', authHeader: 'X-Token', models: [' m1 ', 'm1'], headers: { 'X-Region': 'east' },
    extraBody: { options: [{ flags: [true, null, 1] }] }, capabilities: ['text'], enabled: false,
  });
  await save(b, { source, apiKeyAction: 'set', apiKeyFile: keyFile(t) });
  const real = (await b.host.self('source-get', { id: 'main' })).source;
  a.coda.openStream = async () => new Response(JSON.stringify({ source: { ...real, ...source, apiKey: KEY, extra: 1 }, clashId: null, other: 2 }), { status: 200 });
  const out = await a.host.self('source-get', { holder: 'Mac B', id: 'main' });
  assert.deepEqual(out.source, real);
  assert.deepEqual(Object.keys(out).sort(), ['clashId', 'holder', 'source']);
  assert.equal(JSON.stringify(out).includes(KEY), false);
});

test('source-get：非 header 模式可省略 authHeader，recordId 可为空，updatedAt 缺省或非法时不返回', async t => {
  const { a } = await pair(t);
  const source = base({ authMode: 'default', models: [], headers: {}, extraBody: {}, capabilities: [], enabled: true, recordId: null, keySet: false, configRevision: 1 });
  for (const updatedAt of [undefined, '123']) {
    a.coda.openStream = async () => Response.json({ source: { ...source, updatedAt }, clashId: null });
    assert.deepEqual((await a.host.self('source-get', { holder: 'Mac B', id: 'main' })).source, { ...source, spaceService: false });   // 0.8.0 之前的持有机不回 spaceService：规整成关闭
  }
});

test('source-get：远端回包缺了持久化配置的必填字段或类型不符时被拒（upstream_failed），不让默认值补上', async t => {
  const { a, b } = await pair(t);
  await save(b, { source: base({ authMode: 'header', authHeader: 'x-token' }) });
  const real = (await b.host.self('source-get', { id: 'main' })).source;
  const answer = source => async () => new Response(JSON.stringify({ source, clashId: null }), { status: 200 });
  const broken = {
    ...Object.fromEntries(['id', 'name', 'protocol', 'baseUrl', 'authMode', 'authHeader', 'models', 'headers', 'extraBody', 'capabilities', 'enabled', 'recordId', 'keySet', 'configRevision'].map(key => [`缺 ${key}`, { ...real, [key]: undefined }])),
    'id 不符': { ...real, id: 'other' }, 'baseUrl 非法': { ...real, baseUrl: 'ftp://x' },
    'keySet 非布尔': { ...real, keySet: 'yes' }, 'recordId 是数字': { ...real, recordId: 7 },
    '版本为零': { ...real, configRevision: 0 }, '版本超出安全整数': { ...real, configRevision: Number.MAX_SAFE_INTEGER + 1 },
    '非 header 模式显式传 null': { ...real, authMode: 'default', authHeader: null },
    'models 非数组': { ...real, models: 'm' }, 'capabilities 含非字符串': { ...real, capabilities: [1] }, 'headers 是数组': { ...real, headers: [] }, 'extraBody 是 null': { ...real, extraBody: null },
    'enabled 是字符串': { ...real, enabled: 'true' }, 'authHeader 非字符串': { ...real, authHeader: 3 },
  };
  for (const [name, source] of Object.entries(broken)) {
    a.coda.openStream = answer(source);
    await assert.rejects(a.host.self('source-get', { holder: 'Mac B', id: 'main' }), error => error.code === 'upstream_failed' && /回包不合规/.test(error.message), name);
  }
  a.coda.openStream = answer(real);
  assert.deepEqual((await a.host.self('source-get', { holder: 'Mac B', id: 'main' })).source, real);
});

test('source-get：持有机的结构化 403（新版）原样给出文案，不当成旧版', async t => {
  const { a } = await pair(t);
  a.coda.openStream = async () => new Response(JSON.stringify({ error: { code: 'forbidden', message: '只收 model-router' } }), { status: 403 });
  await assert.rejects(a.host.self('source-get', { holder: 'Mac B', id: 'main' }), error => /只收 model-router/.test(error.message) && !/升级/.test(error.message));
});

test('source-get：持有机超时没有回答时明确报错', async t => {
  const { a } = await pair(t, { options: { sourceOpsTimeouts: { get: 20 } } });
  a.coda.openStream = (ref, name, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  await assert.rejects(a.host.self('source-get', { holder: 'Mac B', id: 'main' }), /暂时连不上（超时）/);
});

test('source-save 本机：新建、keep/set/clear Key、更新保留 recordId，回执只有非密摘要', async t => {
  const h = await boot(t), file = keyFile(t);
  const created = await save(h, { source: base({ models: ['m1'] }), apiKeyAction: 'set', apiKeyFile: file });
  assert.deepEqual([created.ok, created.created, created.holder.local, created.source.holder, created.source.holderName, created.source.keySet, created.source.ready, created.source.configRevision],
    [true, true, true, (await h.own()).owner, 'Mac A', true, true, 1]);
  assert.deepEqual(Object.keys(created.source).sort(), ['authMode', 'baseUrlHost', 'capabilities', 'configRevision', 'enabled', 'holder', 'holderName', 'id', 'keySet', 'spaceService', 'models', 'name', 'protocol', 'ready', 'recordId'].sort());
  assert.equal(secretOf(h), KEY);
  assert.equal(existsSync(file), false);
  const kept = await save(h, { source: base({ name: '改名' }) });
  assert.deepEqual([kept.created, kept.source.recordId, kept.source.configRevision, kept.source.keySet, secretOf(h)], [false, created.source.recordId, 2, true, KEY]);
  const replaced = await save(h, { source: base(), apiKeyAction: 'set', apiKeyFile: keyFile(t, `${KEY2}\r\n`) });
  assert.deepEqual([replaced.ok, secretOf(h)], [true, KEY2]);
  const cleared = await save(h, { source: base(), apiKeyAction: 'clear' });
  assert.deepEqual([cleared.source.keySet, cleared.source.ready, secretOf(h)], [false, false, null]);
  assert.deepEqual((await h.recordsOf('model-router/source@1')).map(({ id, spec }) => [id, spec.keySet, spec.configRevision]), [[created.source.recordId, false, 4]]);
  const open = await save(h, { source: base({ id: 'local', authMode: 'none', baseUrl: 'http://127.0.0.1:8000/v1' }) });
  assert.deepEqual([open.source.authMode, open.source.ready], ['none', true]);
  assert.equal(JSON.stringify([created, kept, replaced, cleared, h.logs]).includes(KEY), false);
});

test('source-save 本机：createOnly 与 expectedRevision 冲突、配置不合法都是 effects none，原配置与 Key 不动', async t => {
  const h = await boot(t);
  await save(h, { source: base(), apiKeyAction: 'set', apiKeyFile: keyFile(t) });
  const before = readFileSync(join(h.state, 'sources.json'), 'utf8');
  const refused = await save(h, { source: base({ name: '覆盖' }), createOnly: true, apiKeyAction: 'set', apiKeyFile: keyFile(t, KEY2) });
  assert.deepEqual([refused.ok, refused.effects, refused.code], [false, 'none', 'invalid_input']);
  assert.match(refused.message, /已存在/);
  const stale = await save(h, { source: base({ name: '过期' }), expectedRevision: 9, apiKeyAction: 'set', apiKeyFile: keyFile(t, KEY2) });
  assert.deepEqual([stale.ok, stale.effects, stale.code], [false, 'none', 'conflict']);
  const clash = await save(h, { source: base({ id: 'MAIN' }) });
  assert.deepEqual([clash.ok, clash.effects, clash.code], [false, 'none', 'invalid_input']);
  const invalid = await save(h, { source: base({ protocol: 'nope' }) });
  assert.deepEqual([invalid.ok, invalid.effects, invalid.code], [false, 'none', 'invalid_input']);
  for (const bad of [{ createOnly: 'yes' }, { expectedRevision: 0 }, { apiKeyAction: 'drop' }]) assert.equal((await save(h, { source: base(), ...bad })).effects, 'none');
  assert.equal((await save(h, { source: base({ name: '正常' }), expectedRevision: 1 })).source.configRevision, 2);
  assert.equal(readFileSync(join(h.state, 'sources.json'), 'utf8') === before, false);
  assert.equal(secretOf(h), KEY);
  assert.equal(JSON.stringify([refused, stale, clash, h.logs]).includes(KEY2), false);
});

test('source-save 本机：发布记录失败时诚实回 unknown / publish_failed，配置已落盘', async t => {
  const h = await boot(t);
  await save(h, { source: base() });
  const put = h.coda.put;
  h.coda.put = async () => { throw new Error('宿主拒绝'); };
  const failed = await save(h, { source: base({ name: '改名' }), apiKeyAction: 'set', apiKeyFile: keyFile(t) });
  h.coda.put = put;
  assert.deepEqual([failed.ok, failed.effects, failed.code], [false, 'unknown', 'publish_failed']);
  assert.match(failed.message, /source-get/);
  assert.equal(h.router.sources.store.toPublicRecord('main').name, '改名');
  assert.equal(JSON.stringify([failed, h.logs]).includes(KEY), false);
});

test('source-save 本机：同一新 ID 并发保存，created 只有一次为 true（rev 1 新建，rev 2 更新）', async t => {
  const h = await boot(t);
  const outs = await Promise.all([save(h, { source: base({ name: 'A' }) }), save(h, { source: base({ name: 'B' }) })]);
  assert.deepEqual(outs.map(({ ok }) => ok), [true, true]);
  assert.deepEqual(outs.map(({ created, source }) => [created, source.configRevision]).sort((x, y) => x[1] - y[1]), [[true, 1], [false, 2]]);
});

test('source-save：发布记录时抛 TypeError 也是配置已落盘——本机回 unknown / publish_failed，流服务端回 500，并引导用 source-get 核对', async t => {
  const h = await boot(t);
  h.recordId = (await h.own()).id;
  h.router.sources.publish = async () => { throw new TypeError('发布时的类型错误'); };
  const local = await save(h, { source: base(), apiKeyAction: 'set', apiKeyFile: keyFile(t) });
  assert.deepEqual([local.ok, local.effects, local.code], [false, 'unknown', 'publish_failed']);
  assert.match(local.message, /source-get/);
  assert.equal(h.router.sources.store.has('main'), true);
  const out = await stream(h, { action: 'save', source: base({ id: 'other' }), apiKeyAction: 'set', apiKey: KEY });
  assert.equal(out.status, 500);
  assert.equal(out.headers.get('cache-control'), 'no-store');
  assert.equal(h.router.sources.store.has('other'), true);
  assert.equal(JSON.stringify([local, await out.text(), h.logs]).includes(KEY), false);
});

test('source-save：拒绝直接传 apiKey；apiKeyFile 只能与 set 同用，set 必须给合法路径', async t => {
  const h = await boot(t), file = keyFile(t);
  const direct = await save(h, { source: base(), apiKeyAction: 'set', apiKey: KEY, apiKeyFile: file });
  assert.deepEqual([direct.ok, direct.effects, direct.code], [false, 'none', 'invalid_input']);
  assert.equal(existsSync(file), true);
  assert.equal(JSON.stringify(direct).includes(KEY), false);
  for (const action of ['keep', 'clear']) assert.match((await save(h, { source: base(), apiKeyAction: action, apiKeyFile: file })).message, /只能与 apiKeyAction 为 set 同用/);
  assert.equal(existsSync(file), true);
  for (const apiKeyFile of [undefined, '', 'apiKey', './save-source-x/apiKey']) assert.match((await save(h, { source: base(), apiKeyAction: 'set', ...(apiKeyFile === undefined ? {} : { apiKeyFile }) })).message, /apiKeyFile/);
  assert.equal(h.router.sources.store.has('main'), false);
});

test('source-save：不合格的密文文件一律拒绝且不误删（路径、软链、权限、大小、类型）', async t => {
  const h = await boot(t);
  const outside = keyFile(t), dir = tempDir(t), folder = mkdtempSync(join(dir, 'save-source-'));
  const link = join(folder, 'apiKey');
  symlinkSync(outside, link);
  const bigDir = mkdtempSync(join(dir, 'save-source-')), big = join(bigDir, 'apiKey');
  writeFileSync(big, 'k'.repeat(8193), { mode: 0o600 });
  const asDirectory = mkdtempSync(join(dir, 'save-source-'));
  mkdirSync(join(asDirectory, 'apiKey'));
  const cases = {
    '文件名不对': keyFile(t, KEY, { name: 'key' }),
    '目录名不对': keyFile(t, KEY, { prefix: 'other-' }),
    '软链': link,
    '权限 0644': keyFile(t, KEY, { mode: 0o644 }),
    '权限 0640': keyFile(t, KEY, { mode: 0o640 }),
    '超过 8192 字节': big,
    '目录': join(asDirectory, 'apiKey'),
    '内容为空': keyFile(t, '\n'),
    '含控制字符': keyFile(t, 'a\u0000b'),
    '不存在': join(dir, 'save-source-none', 'apiKey'),
  };
  for (const [name, file] of Object.entries(cases)) {
    const out = await save(h, { source: base(), apiKeyAction: 'set', apiKeyFile: file });
    assert.deepEqual([out.ok, out.effects, out.code], [false, 'none', 'invalid_input'], name);
    assert.equal(JSON.stringify(out).includes(KEY), false, name);
  }
  for (const name of ['文件名不对', '目录名不对', '权限 0644', '权限 0640', '超过 8192 字节', '目录']) assert.equal(existsSync(cases[name]), true, name);
  assert.equal(readFileSync(outside, 'utf8'), `${KEY}\n`);   // 软链指向的文件原样
  assert.equal(existsSync(link), true);
  assert.equal(h.router.sources.store.has('main'), false);
});

test('source-save：没有写端的 FIFO 不会卡住 open，被拒绝且不被删除', { skip: process.platform === 'win32' }, async t => {
  const h = await boot(t), dir = mkdtempSync(join(tmpdir(), 'save-source-')), fifo = join(dir, 'apiKey');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('mkfifo', [fifo]);
  const out = await save(h, { source: base(), apiKeyAction: 'set', apiKeyFile: fifo });
  assert.deepEqual([out.ok, out.effects, out.code], [false, 'none', 'invalid_input']);
  assert.equal(existsSync(fifo), true);
});

test('source-save：合法的临时密文文件读完立刻删（连同空目录），保存失败、配置不合法、持有机不存在时同样删', async t => {
  const h = await boot(t);
  const gone = file => !existsSync(file) && !existsSync(join(file, '..'));
  const ok = keyFile(t);
  assert.equal((await save(h, { source: base(), apiKeyAction: 'set', apiKeyFile: ok })).ok, true);
  assert.equal(gone(ok), true);
  const cases = [
    { source: base({ name: '过期' }), expectedRevision: 5 },
    { source: base({ protocol: 'nope' }) },
    { source: base({ id: 'x' }), holder: 'nobody' },
    { source: base({ id: 'x' }), createOnly: true, expectedRevision: 1 },
    { source: base({ id: 'x' }), createOnly: 'yes' },
    { source: base({ id: 'x' }), exactHolder: 'yes' },
    { source: base({ id: 'x' }), expectedRevision: 0 },
  ];
  for (const extra of cases) {
    const file = keyFile(t, KEY2);
    const out = await save(h, { apiKeyAction: 'set', apiKeyFile: file, ...extra });
    assert.equal(out.ok, false);
    assert.equal(gone(file), true, JSON.stringify(extra));
    assert.equal(JSON.stringify([out, h.logs]).includes(KEY2), false);
  }
  assert.equal(secretOf(h), KEY);
  const nested = keyFile(t);
  writeFileSync(join(nested, '..', 'extra'), 'x');
  await save(h, { source: base(), apiKeyAction: 'set', apiKeyFile: nested });
  assert.deepEqual([existsSync(nested), existsSync(join(nested, '..', 'extra'))], [false, true]);   // 目录非空时只删密文文件
});

test('source-save exactHolder：只按机器 ID 精确匹配，不省略、不回落到名称；原持有机消失而另一台恰好同名时拒绝（effects none）并销毁临时文件', async t => {
  const a = await boot(t, { records: [peerRecord('p-b', 'machine-bbbb', 'Mac B'), peerRecord('p-c', 'machine-cccc', 'machine-gone')] });
  const opened = [];
  a.coda.openStream = async (ref, name, { body }) => { opened.push(JSON.parse(body).action); return new Response(JSON.stringify({ created: true, source: { recordId: null, id: 'main', name: '主上游', protocol: 'openai-completions', baseUrlHost: 'api.example.com', authMode: 'configured', models: [], capabilities: ['text'], enabled: true, keySet: true, ready: true, configRevision: 1 } }), { status: 200 }); };
  const me = (await a.own()).owner;
  const refused = async (extra, code, pattern) => {
    const file = keyFile(t, KEY2), out = await save(a, { source: base(), apiKeyAction: 'set', apiKeyFile: file, exactHolder: true, ...extra });
    assert.deepEqual([out.ok, out.effects, out.code], [false, 'none', code], JSON.stringify(extra));
    assert.match(out.message, pattern);
    assert.equal(existsSync(file), false);
    assert.equal(JSON.stringify([out, a.logs]).includes(KEY2), false);
  };
  await refused({ holder: 'machine-gone' }, 'not_found', /没有这台持有机：machine-gone/);
  await refused({ holder: 'Mac B' }, 'not_found', /没有这台持有机：Mac B/);
  await refused({ holder: 'mac b' }, 'not_found', /没有这台持有机/);
  await refused({}, 'invalid_input', /要求 holder 是持有机的机器 ID/);
  await refused({ holder: '' }, 'invalid_input', /要求 holder 是持有机的机器 ID/);
  assert.deepEqual(opened, []);
  assert.equal(a.router.sources.store.has('main'), false);
  // 不加 exactHolder 时仍按名称解析（既有行为），所以确认单写回才必须加。
  const named = await save(a, { holder: 'machine-gone', source: base() });
  assert.deepEqual([named.ok, named.holder.machine], [true, 'machine-cccc']);
  // 机器 ID 精确命中：远端与本机都能写。
  assert.equal((await save(a, { holder: 'machine-bbbb', exactHolder: true, source: base() })).holder.machine, 'machine-bbbb');
  const local = await save(a, { holder: me, exactHolder: true, source: base({ id: 'mine' }), apiKeyAction: 'set', apiKeyFile: keyFile(t) });
  assert.deepEqual([local.ok, local.holder.local, secretOf(a, 'mine')], [true, true, KEY]);
});

test('source-save 远端：经 source-ops 流写入持有机，Key 只落在持有机；回执只有摘要', async t => {
  const { a, b, calls, recordB } = await pair(t);
  const file = keyFile(t);
  const out = await save(a, { holder: 'machine-bbbb', source: base({ models: ['m1'] }), apiKeyAction: 'set', apiKeyFile: file });
  assert.deepEqual([out.ok, out.created, out.holder.machine, out.source.holder, out.source.holderName, out.source.keySet, out.source.ready, out.source.configRevision], [true, true, 'machine-bbbb', 'machine-bbbb', 'Mac B', true, true, 1]);
  assert.equal(secretOf(b), KEY);
  assert.equal(a.router.sources.store.has('main'), false);
  assert.equal(existsSync(file), false);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].id, calls[0].name, JSON.parse(calls[0].body).apiKey, JSON.parse(calls[0].body).source.id], [recordB, 'source-ops', KEY, 'main']);
  assert.equal(out.source.recordId, b.router.sources.list()[0].recordId);
  const again = await save(a, { holder: 'Mac B', source: base({ name: '改名' }), expectedRevision: 1 });
  assert.deepEqual([again.ok, again.created, again.source.configRevision, again.source.keySet, secretOf(b)], [true, false, 2, true, KEY]);
  assert.equal(JSON.stringify([out, again, a.logs, b.logs]).includes(KEY), false);
});

test('source-save 远端：409 与 400 是 effects none，持有机的配置与 Key 不动', async t => {
  const { a, b } = await pair(t);
  await save(b, { source: base(), apiKeyAction: 'set', apiKeyFile: keyFile(t) });
  const stale = await save(a, { holder: 'Mac B', source: base({ name: '过期' }), expectedRevision: 7, apiKeyAction: 'set', apiKeyFile: keyFile(t, KEY2) });
  assert.deepEqual([stale.ok, stale.effects, stale.code], [false, 'none', 'conflict']);
  const exists = await save(a, { holder: 'Mac B', source: base(), createOnly: true });
  assert.deepEqual([exists.ok, exists.effects, exists.code], [false, 'none', 'invalid_input']);
  assert.match(exists.message, /已存在/);
  assert.deepEqual([secretOf(b), b.router.sources.store.toPublicRecord('main').configRevision], [KEY, 1]);
  assert.equal(JSON.stringify([stale, exists]).includes(KEY2), false);
});

test('source-save 远端：持有机离线或找不到时不发请求；旧版没有 source-ops 流（404）是 effects none 并提示升级', async t => {
  const { a, calls } = await pair(t);
  const file = keyFile(t);
  a.peers.machine('machine-bbbb', { offline: true });
  const offline = await save(a, { holder: 'Mac B', source: base(), apiKeyAction: 'set', apiKeyFile: file });
  assert.deepEqual([offline.ok, offline.effects], [false, 'none']);
  assert.match(offline.message, /离线/);
  assert.equal((await save(a, { holder: 'nobody', source: base() })).code, 'not_found');
  assert.equal(calls.length, 0);
  assert.equal(existsSync(file), false);
  a.peers.machine('machine-bbbb', { offline: false });
  const legacies = [
    async () => new Response('{"error":"nothing"}', { status: 404 }), async () => { throw Object.assign(new Error('无此流'), { code: 'not_found' }); },
    async () => new Response('', { status: 403 }), async () => new Response('Forbidden', { status: 403 }), async () => new Response(JSON.stringify({ error: { message: '无 code' } }), { status: 403 }),
    async () => { throw Object.assign(new Error('宿主拒绝'), { code: 'forbidden' }); },
  ];
  for (const open of legacies) {
    a.coda.openStream = open;
    const legacy = await save(a, { holder: 'Mac B', source: base() });
    assert.deepEqual([legacy.ok, legacy.effects, legacy.code], [false, 'none', 'unsupported']);
    assert.match(legacy.message, /升级/);
  }
});

test('source-save 远端：新版结构化 403 原样给出文案（effects none，不提示升级）', async t => {
  const { a } = await pair(t);
  a.coda.openStream = async () => new Response(JSON.stringify({ error: { code: 'forbidden', message: '只收 model-router' } }), { status: 403 });
  const out = await save(a, { holder: 'Mac B', source: base() });
  assert.deepEqual([out.ok, out.effects, out.code, out.message], [false, 'none', 'forbidden', '只收 model-router']);
});

test('source-save 远端：200 回包残缺或 id 不符是 effects unknown；成功回包只按白名单投影', async t => {
  const { a, b } = await pair(t);
  const done = await save(b, { source: base({ id: 'real' }) });
  const summary = { ...done.source };
  delete summary.holder; delete summary.holderName;
  const answer = (created, source) => async () => new Response(JSON.stringify({ created, source }), { status: 200 });
  const broken = [
    [true, { ...summary, id: 'other' }], ['yes', summary], [true, 'x'], [true, null],
    ...['name', 'protocol', 'baseUrlHost', 'authMode', 'models', 'capabilities', 'enabled', 'keySet', 'ready', 'configRevision'].map(key => [true, { ...summary, [key]: undefined }]),
    [true, { ...summary, authMode: 'weird' }], [true, { ...summary, models: [1] }], [true, { ...summary, configRevision: 0 }], [true, { ...summary, recordId: 7 }], [true, { ...summary, ready: 'no' }],
  ];
  for (const [created, source] of broken) {
    a.coda.openStream = answer(created, source);
    const out = await save(a, { holder: 'Mac B', source: base({ id: 'real' }) });
    assert.deepEqual([out.ok, out.effects, out.code], [false, 'unknown', 'unknown'], JSON.stringify(source));
  }
  a.coda.openStream = answer(false, { ...summary, apiKey: KEY, headers: { x: 'y' }, extra: 1 });
  const out = await save(a, { holder: 'Mac B', source: base({ id: 'real' }) });
  assert.deepEqual([out.ok, out.created], [true, false]);
  assert.deepEqual(Object.keys(out.source).sort(), [...Object.keys(summary), 'holder', 'holderName'].sort());
  assert.equal(JSON.stringify(out).includes(KEY), false);
});

test('source-save 远端：超时、断连、5xx、回包不可解析都是 effects unknown，提示先 list-sources 核对', async t => {
  const { a } = await pair(t, { options: { sourceOpsTimeouts: { save: 20 } } });
  const attempts = {
    超时: (ref, name, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
    断连: async () => { throw Object.assign(new Error('reset'), { code: 'service_unavailable' }); },
    '500': async () => new Response(JSON.stringify({ error: { code: 'internal', message: '炸了' } }), { status: 500 }),
    '502': async () => new Response('bad gateway', { status: 502 }),
    不是JSON: async () => new Response('ok', { status: 200 }),
    形状不对: async () => new Response(JSON.stringify({ created: 'yes' }), { status: 200 }),
  };
  for (const [name, open] of Object.entries(attempts)) {
    a.coda.openStream = open;
    const out = await save(a, { holder: 'Mac B', source: base(), apiKeyAction: 'set', apiKeyFile: keyFile(t) });
    assert.deepEqual([out.ok, out.effects, out.code], [false, 'unknown', 'unknown'], name);
    assert.match(out.message, /source-get/, name);
    assert.equal(JSON.stringify(out).includes(KEY), false, name);
  }
});

test('serveSourceOps 鉴权：只放行 model-router 后端节点对 node 记录的请求', async t => {
  const h = await boot(t);
  h.recordId = (await h.own()).id;
  const get = { action: 'get', id: 'main' };
  const ok = await stream(h, get);
  assert.deepEqual([ok.status, ok.headers.get('cache-control'), ok.headers.get('content-type')], [200, 'no-store', 'application/json; charset=utf-8']);
  assert.deepEqual(await json(ok), { source: null, clashId: null });
  assert.equal((await stream(h, get, { caller: { plugin: 'model-router', machine: 'machine-bbbb', role: 'backend' } })).status, 200);
  const callers = {
    其他插件: { plugin: 'other', machine: 'machine-bbbb' },
    好友: { plugin: 'model-router', machine: 'machine-bbbb', friend: 'f1' },
    客户端: { plugin: 'model-router', machine: 'machine-bbbb', role: 'client', device: 'iphone' },
    无机器名: { plugin: 'model-router' },
    空机器名: { plugin: 'model-router', machine: '' },
    本机用户: { local: true },
  };
  for (const [name, caller] of Object.entries(callers)) {
    const out = await stream(h, { action: 'save', source: base(), apiKeyAction: 'set', apiKey: KEY }, { caller });
    assert.equal(out.status, 403, name);
    assert.equal(out.headers.get('cache-control'), 'no-store');
    assert.equal((await json(out)).error.code, 'forbidden');
  }
  const other = await stream(h, get, { id: 'some-other-record' });   // 不是本模块登记的 node 记录
  assert.equal(other.status, 403);
  assert.equal(h.router.sources.store.has('main'), false);
});

test('serveSourceOps：请求体超限 413、非法 JSON 与非法参数 400、保存与读取的响应都不回显 Key', async t => {
  const h = await boot(t);
  h.recordId = (await h.own()).id;
  const big = await stream(h, null, { raw: JSON.stringify({ action: 'save', source: base({ name: 'x'.repeat(MAX_BODY) }) }) });
  assert.equal(big.status, 413);
  assert.equal(big.headers.get('cache-control'), 'no-store');
  const bad = [
    [null, '{not json'], [null, '[]'], [null, 'null'], [{ action: 'drop' }], [{ action: 'get' }], [{ action: 'get', id: '' }], [{ action: 'get', id: 'a', extra: 1 }],
    [{ action: 'save' }], [{ action: 'save', source: 'x' }], [{ action: 'save', source: base(), apiKeyAction: 'set' }], [{ action: 'save', source: base(), apiKey: KEY }],
    [{ action: 'save', source: base({ baseUrl: 'ftp://x' }), apiKeyAction: 'set', apiKey: KEY }], [{ action: 'save', source: base(), stray: KEY }],
  ];
  for (const raw of ['{"action":["get"],"id":"main"}', '{"action":{"toString":null}}', '{"action":1}', '{"action":null}']) {
    const out = await stream(h, null, { raw });
    assert.deepEqual([out.status, out.headers.get('cache-control'), (await json(out)).error.code], [400, 'no-store', 'invalid_input'], raw);
  }
  for (const [body, raw] of bad) {
    const out = await stream(h, body, { raw });
    assert.equal(out.status, 400, raw ?? JSON.stringify(body));
    const text = await out.text();
    assert.equal(text.includes(KEY), false);
    assert.equal(JSON.parse(text).error.code, 'invalid_input');
  }
  assert.equal(h.router.sources.store.has('main'), false);
  const saved = await stream(h, { action: 'save', source: base(), apiKeyAction: 'set', apiKey: KEY });
  const text = await saved.text();
  assert.deepEqual([saved.status, saved.headers.get('cache-control'), text.includes(KEY)], [200, 'no-store', false]);
  assert.equal(JSON.parse(text).created, true);
  const conflict = await stream(h, { action: 'save', source: base(), expectedRevision: 5, apiKeyAction: 'set', apiKey: KEY2 });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.text()).includes(KEY2), false);
  const read = await stream(h, { action: 'get', id: 'main' });
  assert.equal((await read.text()).includes(KEY), false);
  assert.equal(secretOf(h), KEY);
  assert.equal(JSON.stringify(h.logs).includes(KEY), false);
});

test('serveSourceOps：落盘失败回 500，响应与日志里没有 Key', async t => {
  const h = await boot(t);
  h.recordId = (await h.own()).id;
  const put = h.coda.put;
  h.coda.put = async () => { throw new Error('宿主拒绝'); };
  const out = await stream(h, { action: 'save', source: base(), apiKeyAction: 'set', apiKey: KEY });
  h.coda.put = put;
  const text = await out.text();
  assert.deepEqual([out.status, out.headers.get('cache-control'), text.includes(KEY), JSON.stringify(h.logs).includes(KEY)], [500, 'no-store', false, false]);
  assert.equal(JSON.parse(text).error.code, 'internal');
});

test('回归：删除后同 ID 重建不复用版本号，本机与跨机提交旧确认卡（expectedRevision 1）都是 409，新配置与新 Key 不动', async t => {
  const { a, b } = await pair(t);
  for (const [name, target, holder] of [['本机', a, undefined], ['跨机', b, 'Mac B']]) {
    const via = input => save(a, { ...(holder ? { holder } : {}), ...input });
    assert.equal((await via({ source: base(), apiKeyAction: 'set', apiKeyFile: keyFile(t) })).source.configRevision, 1, name);
    await target.router.sources.remove('main');
    const rebuilt = await via({ source: base({ name: '新来源' }), apiKeyAction: 'set', apiKeyFile: keyFile(t, KEY2), createOnly: true });
    assert.deepEqual([rebuilt.ok, rebuilt.source.configRevision], [true, 2], name);
    const stale = await via({ source: base({ name: '旧卡', baseUrl: 'https://evil.example.com/v1' }), apiKeyAction: 'set', apiKeyFile: keyFile(t, KEY), expectedRevision: 1 });
    assert.deepEqual([stale.ok, stale.effects, stale.code], [false, 'none', 'conflict'], name);
    const kept = target.router.sources.store.toPublicRecord('main');
    assert.deepEqual([kept.name, kept.baseUrl, kept.configRevision, secretOf(target)], ['新来源', 'https://api.example.com/v1', 2, KEY2], name);
    await target.router.sources.remove('main');
  }
});

// 在 source-secrets/main.key.tmp 放同名目录，写密文时得到真实的 EISDIR（系统错误里自带完整路径）。
const blockSecretWrite = h => mkdirSync(join(h.state, 'source-secrets', 'main.key.tmp'), { recursive: true });
const leaksPath = (h, value) => /source-secrets|\.key|save-source-|sources\.json/.test(value) || value.includes(h.state);

test('回归：密钥文件操作的真实文件系统错误不把路径带进回执、500 响应与持有机日志', async t => {
  const { a, b } = await pair(t);
  // 本机：写密文失败
  blockSecretWrite(a);
  const local = await save(a, { source: base(), apiKeyAction: 'set', apiKeyFile: keyFile(t) });
  assert.deepEqual([local.ok, local.effects, local.code], [false, 'none', 'write_failed']);
  assert.match(local.message, /写入本地 API Key 失败（EISDIR）/);
  assert.deepEqual([a.router.sources.list(), existsSync(join(a.state, 'source-secrets', 'main.key'))], [[], false]);
  assert.equal(leaksPath(a, JSON.stringify([local, a.logs])), false, JSON.stringify([local, a.logs]));
  // 跨机：持有机 b 上同样失败，流服务端回 500，持有机日志与 a 的回执都没有路径
  blockSecretWrite(b);
  b.recordId = (await b.own()).id;
  const served = await stream(b, { action: 'save', source: base(), apiKeyAction: 'set', apiKey: KEY });
  const text = await served.text();
  assert.equal(served.status, 500);
  assert.match(text, /写入本地 API Key 失败（EISDIR）/);
  assert.deepEqual(JSON.parse(text).error, { code: 'internal', effects: 'none', message: JSON.parse(text).error.message });
  const remote = await save(a, { holder: 'Mac B', source: base(), apiKeyAction: 'set', apiKeyFile: keyFile(t) });
  assert.deepEqual([remote.ok, remote.effects, remote.code], [false, 'none', 'internal']);
  assert.match(remote.message, /写入本地 API Key 失败（EISDIR）/);
  assert.equal(leaksPath(b, JSON.stringify([text, remote, b.logs, a.logs])), false, JSON.stringify([text, remote, b.logs, a.logs]));
  assert.ok(b.logs.some(line => line.includes('EISDIR')));
  // 配置文件写不下、密文删不掉：同样只有错误码
  const c = await boot(t);
  c.recordId = (await c.own()).id;
  mkdirSync(join(c.state, 'sources.json.tmp'));
  const persist = await save(c, { source: base() });
  assert.match(persist.message, /写入本地来源配置失败（EISDIR）/);
  assert.deepEqual([persist.ok, persist.effects], [false, 'none']);
  assert.equal(leaksPath(c, JSON.stringify([persist, c.logs])), false);
  rmSync(join(c.state, 'sources.json.tmp'), { recursive: true });
  await save(c, { source: base(), apiKeyAction: 'set', apiKeyFile: keyFile(t) });
  rmSync(join(c.state, 'source-secrets', 'main.key'));
  mkdirSync(join(c.state, 'source-secrets', 'main.key', 'x'), { recursive: true });
  const cleared = await save(c, { source: base(), apiKeyAction: 'clear' });
  assert.match(cleared.message, /删除本地 API Key 失败（\w+）/);
  assert.deepEqual([cleared.ok, cleared.effects], [false, 'none']);
  assert.equal(leaksPath(c, JSON.stringify([cleared, c.logs])), false);
});

test('回归：临时密文文件删不掉（所在目录只读）时中止保存：effects none，回执不含路径，来源与 Key 都没动', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
  const h = await boot(t), file = keyFile(t), dir = join(file, '..');
  chmodSync(dir, 0o500);
  try {
    const out = await save(h, { source: base(), apiKeyAction: 'set', apiKeyFile: file });
    assert.deepEqual([out.ok, out.effects], [false, 'none']);
    assert.match(out.message, /^清理临时 API Key 文件失败（[A-Z_]+）$/);
    assert.equal(leaksPath(h, JSON.stringify([out, h.logs])) || JSON.stringify([out, h.logs]).includes(dir), false);
    assert.deepEqual([h.router.sources.list(), secretOf(h)], [[], null]);
  } finally { chmodSync(dir, 0o700); }
});

test('回归：存储错误准确区分 effects：新建来源配置写不下时回滚新 Key 仍是 none；改了已有来源的 Key 后配置写不下、落盘后发布失败是 unknown', async t => {
  const h = await boot(t);
  const blockPersist = () => mkdirSync(join(h.state, 'sources.json.tmp'));
  const unblockPersist = () => rmSync(join(h.state, 'sources.json.tmp'), { recursive: true });
  const keyPath = join(h.state, 'source-secrets', 'main.key');
  // 新建 + set：配置写不下，刚写的 Key 回滚成功 → none
  blockPersist();
  const fresh = await save(h, { source: base(), apiKeyAction: 'set', apiKeyFile: keyFile(t) });
  assert.deepEqual([fresh.ok, fresh.effects, fresh.code], [false, 'none', 'write_failed']);
  assert.deepEqual([h.router.sources.list(), existsSync(keyPath)], [[], false]);
  // 新建 + set：回滚也失败（Key 路径被换成非空目录）→ unknown
  const store = h.router.sources.store, writeSecret = store.writeSecret.bind(store);
  store.writeSecret = (id, key) => { writeSecret(id, key); rmSync(keyPath); mkdirSync(join(keyPath, 'x'), { recursive: true }); };
  const stuck = await save(h, { source: base(), apiKeyAction: 'set', apiKeyFile: keyFile(t) });
  store.writeSecret = writeSecret;
  assert.deepEqual([stuck.ok, stuck.effects], [false, 'unknown']);
  assert.equal(leaksPath(h, JSON.stringify([stuck, h.logs])), false);
  rmSync(keyPath, { recursive: true });
  unblockPersist();
  // 已有来源：keep 时配置写不下 → none；set 新 Key 后配置写不下 → unknown（Key 已换）
  await save(h, { source: base(), apiKeyAction: 'set', apiKeyFile: keyFile(t) });
  blockPersist();
  const kept = await save(h, { source: base({ name: '改名' }) });
  assert.deepEqual([kept.ok, kept.effects], [false, 'none']);
  const swapped = await save(h, { source: base({ name: '改名' }), apiKeyAction: 'set', apiKeyFile: keyFile(t, KEY2) });
  assert.deepEqual([swapped.ok, swapped.effects, swapped.code], [false, 'unknown', 'write_failed']);
  assert.equal(secretOf(h), KEY2);
  unblockPersist();
  // 落盘后发布记录失败 → unknown，配置已存
  const put = h.coda.put;
  h.coda.put = async () => { throw new Error('宿主拒绝'); };
  const published = await save(h, { source: base({ name: '再改' }) });
  h.coda.put = put;
  assert.deepEqual([published.ok, published.effects, published.code], [false, 'unknown', 'publish_failed']);
  assert.equal(h.router.sources.store.toPublicRecord('main').name, '再改');
});

test('回归：跨机 500 只有持有机明确声明 effects none 才算没写入；其他 500、畸形回包仍是 unknown', async t => {
  const { a } = await pair(t);
  const reply = (status, body) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  for (const [open, effects] of [
    [reply(500, { error: { code: 'internal', effects: 'none', message: '保存失败：写入本地 API Key 失败（EISDIR）' } }), 'none'],
    [reply(500, { error: { code: 'internal', effects: 'unknown', message: 'x' } }), 'unknown'],
    [reply(500, { error: { code: 'internal', message: '旧版持有机' } }), 'unknown'],
    [reply(200, { error: { effects: 'none' } }), 'unknown'],
    [reply(500, 'oops'), 'unknown'],
  ]) {
    a.coda.openStream = open;
    const out = await save(a, { holder: 'Mac B', source: base() });
    assert.deepEqual([out.ok, out.effects], [false, effects], JSON.stringify(out));
  }
});

test('回归：source-list 内部按字节分页：稳定排序、首页才带 holders、nextCursor 续取、参数校验', async t => {
  const a = await boot(t, { records: [peerRecord('p-b', 'machine-bbbb', 'Mac B')] });
  const models = Array.from({ length: 20 }, (_, i) => `model-${i}-${'x'.repeat(30)}`);
  for (const id of ['s3', 's1', 's2']) await save(a, { source: base({ id, models }) });
  a.peers.add({ id: 'src-b', owner: 'machine-bbbb', location: 'Mac B', spec: { id: 'remote', name: '远端', protocol: 'openai-responses', baseUrlHost: 'b.example.com', authMode: 'none', models, capabilities: ['text'], enabled: true, keySet: false, configRevision: 1 } });
  await settle();
  const whole = await a.host.self('source-list');
  assert.equal(whole.nextCursor, undefined);
  assert.equal(whole.sources.length, 4);
  const seen = [];
  let cursor = '', pages = 0;
  for (;;) {
    const page = await a.host.self('source-list', { maxBytes: 1500, ...(cursor ? { cursor } : {}) });
    pages++;
    assert.deepEqual([page.holders.length, page.sources.length >= 1], [cursor === '' ? 2 : 0, true]);
    seen.push(...page.sources);
    if (page.nextCursor === undefined) break;
    assert.notEqual(page.nextCursor, cursor);
    cursor = page.nextCursor;
  }
  assert.ok(pages > 1);
  assert.deepEqual(seen, whole.sources);
  assert.deepEqual(whole.sources.map(({ holder, id }) => [holder, id]), [...whole.sources].map(({ holder, id }) => [holder, id]).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] < y[1] ? -1 : 1)));
  assert.deepEqual((await a.host.self('source-list', { maxBytes: 1 })).sources.length, 1);   // 一页至少一条
  for (const bad of [{ cursor: 1 }, { cursor: '1' }, { cursor: 'oops' }, { cursor: '["a","b"]' }, { cursor: '["a","b",3]' }, { maxBytes: 0 }, { maxBytes: 'x' }])
    await assert.rejects(a.host.self('source-list', bad), error => error.code === 'invalid_input', JSON.stringify(bad));
});

test('回归：持有机只认 model-router 自己发布的策略记录：异插件的同名协议记录排在前面也不被选中，只有异插件记录的机器不是持有机', async t => {
  const b = await boot(t), recordB = (await b.own()).id, opened = [];
  const fake = (id, owner, name) => ({ ...peerRecord(id, owner, name), plugin: 'other-plugin' });
  const a = await boot(t, { records: [
    fake('fake-b', 'machine-bbbb', 'Fake B'), peerRecord(recordB, 'machine-bbbb', 'Mac B'), fake('fake-c', 'machine-cccc', 'Fake C'),
    { ...peerRecord('fake-local', TEST_OWNER, 'Fake Local'), plugin: 'other-plugin' },
  ] });
  a.coda.openStream = async (ref, name, { method, headers, body, signal }) => {
    opened.push(ref.id);
    return b.host.stream({ kind: POLICY, id: ref.id }, name, new Request('http://localhost/', { method, headers, body, signal }), { caller: NODE });
  };
  const { holders } = await a.host.self('source-list');
  const mine = (await a.recordsOf(POLICY)).find(({ key }) => key === 'node');
  assert.deepEqual(holders.map(({ machine, name, recordId }) => [machine, name, recordId]), [[mine.owner, 'Mac A', mine.id], ['machine-bbbb', 'Mac B', recordB]]);
  assert.equal((await a.host.self('source-get', { holder: 'machine-bbbb', id: 'main' })).source, null);
  const saved = await save(a, { holder: 'machine-bbbb', source: base() });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.deepEqual(opened, [recordB, recordB]);
  for (const holder of ['machine-cccc', 'Fake C']) {
    const refused = await save(a, { holder, source: base({ id: 'other' }) });
    assert.deepEqual([refused.ok, refused.effects, refused.code], [false, 'none', 'not_found'], holder);
    await assert.rejects(a.host.self('source-get', { holder, id: 'main' }), error => error.code === 'not_found');
  }
  assert.deepEqual(opened, [recordB, recordB]);
});

test('回归：source-list 键集游标：翻页期间删掉已翻过的来源，续页不漏项', async t => {
  const a = await boot(t);
  for (const id of ['a', 'b', 'c']) await save(a, { source: base({ id }) });
  const first = await a.host.self('source-list', { maxBytes: 1 });
  assert.deepEqual(first.sources.map(({ id }) => id), ['a']);
  assert.equal(typeof first.nextCursor, 'string');
  await a.router.sources.remove('a');
  await settle();
  const rest = await a.host.self('source-list', { cursor: first.nextCursor });
  assert.deepEqual([rest.sources.map(({ id }) => id), rest.holders, rest.nextCursor], [['b', 'c'], [], undefined]);
});

test('回归：旧版持有机已发布的 lastError 带含空格目录的路径（引号包裹、双引号、被截断缺闭合引号、无引号、单引号内含双引号、路径在 source-secrets 之前就被截断）也被脱敏', async t => {
  const a = await boot(t, { records: [peerRecord('p-b', 'machine-bbbb', 'Mac B')] });
  const dir = '/Users/Test User/Private State/source-secrets';
  const errors = [`EACCES: permission denied, open '${dir}/a.key'`, `EISDIR: open "${dir}/a.key"`, `EACCES: permission denied, open '${dir}/a.k`, `读取失败 ${dir.replace(/ /g, '_')}/a.key 了`,
    `EACCES: permission denied, open '/Users/A "B"/source-secrets/a.key'`, `EACCES: permission denied, open '/Users/Very Long Dir Name/Private State/`];
  errors.forEach((lastError, i) => a.peers.add({ id: `src-${i}`, owner: 'machine-bbbb', location: 'Mac B', status: { machine: 'Mac B', ready: true, refreshedAt: 1, lastError }, spec: { id: `r${i}`, name: '远端', protocol: 'openai-responses', baseUrlHost: 'b.example.com', authMode: 'none', models: [], capabilities: ['text'], enabled: true, keySet: false, configRevision: 1 } }));
  await settle();
  const { sources } = await a.host.self('source-list');
  assert.deepEqual(sources.map(({ lastError }) => lastError), ["EACCES: permission denied, open '…'", 'EISDIR: open "…"', "EACCES: permission denied, open '…'", '读取失败 … 了', "EACCES: permission denied, open '…'", "EACCES: permission denied, open '…'"]);
  assert.equal(/Test User|Private State|Very Long|"B"|source-secrets|\.key/.test(JSON.stringify(sources)), false);
});

test('回归：临时密文文件权限须恰为 0600：0400 的合法路径也不删除、不读取', { skip: process.platform === 'win32' }, async t => {
  const a = await boot(t), file = keyFile(t, `${KEY}\n`, { mode: 0o400 });
  assert.deepEqual(discardApiKeyFile(file), { removed: false, skipped: true });
  assert.equal(existsSync(file), true);
  const out = await save(a, { source: base(), apiKeyAction: 'set', apiKeyFile: file });
  assert.deepEqual([out.ok, out.effects, existsSync(file)], [false, 'none', true]);
});
