// 模型来源给 Agent 用的几项：source-list（coda.self），与正式操作 create-source（model-router/policy@1）、update（model-router/source@1）。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ModelRouter } from '../../../plugins/model-router/lib/plugin.mjs';
import { TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { createHarness, manifest, settle } from './harness.mjs';

const POLICY = 'model-router/policy@1', SOURCE = 'model-router/source@1';
const KEY = 'sk-SECRET-0123456789';
const KEY2 = 'sk-SECOND-9876543210';
const base = (extra = {}) => ({ id: 'main', name: '主上游', protocol: 'openai-completions', baseUrl: 'https://api.example.com/v1', ...extra });
const tempDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'model-router-ops-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const peerRecord = (id, owner, name) => ({ kind: POLICY, id, owner, location: name, spec: { version: null, groups: {} }, status: { machine: name } });

// 一台装了 model-router 的机器（直接用 ModelRouter）。
async function boot(t, { records = [] } = {}) {
  const logs = [], state = tempDir(t), h = createHarness({ state, records });
  const router = new ModelRouter(h.coda, { log: text => logs.push(text), refreshMs: 3_600_000 });
  await router.start();
  t.after(async () => { await router.stop(); h.host.close(); });
  await settle();
  return { ...h, router, logs, state };
}
const seed = (h, source = base(), key = KEY) => h.router.sources.save(source, { apiKeyAction: 'set', apiKey: key });
const create = (h, input) => h.call('create-source', input);
const update = async (h, input, id = 'main') => h.callSource((await h.recordsOf(SOURCE)).find(({ spec }) => spec.id === id).id, 'update', input);
const kept = (h, id = 'main') => h.router.sources.store.toPublicRecord(id);
const secretOf = (h, id = 'main') => h.router.sources.store.readSecret(id);
// 失败时的原因：码、到底改了没有、说明。
const failing = work => work.then(() => assert.fail('没有拒绝'), ({ code, effects, message }) => ({ code, effects, message }));
// 状态目录里含 `text` 的文件（相对路径）。
const holding = (dir, text) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(one => one.isFile()).map(one => join(one.parentPath, one.name))
  .filter(file => readFileSync(file, 'utf8').includes(text)).map(file => file.slice(dir.length + 1));

test('source-list：本机在前、其余按名称与 ID 排序；离线标记；只含非密摘要', async t => {
  const a = await boot(t, { records: [peerRecord('p-c', 'machine-cccc', 'Mac C'), peerRecord('p-b', 'machine-bbbb', 'Mac B')] });
  a.peers.machine('machine-cccc', { offline: true });
  await seed(a, base({ models: ['m1'], headers: { 'x-org': 'acme' }, extraBody: { top_p: 0.5 }, authMode: 'header', authHeader: 'x-token' }));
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
  await seed(a);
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

test('回归：source-list 内部按字节分页：稳定排序、首页才带 holders、nextCursor 续取、参数校验', async t => {
  const a = await boot(t, { records: [peerRecord('p-b', 'machine-bbbb', 'Mac B')] });
  const models = Array.from({ length: 20 }, (_, i) => `model-${i}-${'x'.repeat(30)}`);
  for (const id of ['s3', 's1', 's2']) await seed(a, base({ id, models }));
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
  const fake = (id, owner, name) => ({ ...peerRecord(id, owner, name), plugin: 'other-plugin' });
  const a = await boot(t, { records: [
    fake('fake-b', 'machine-bbbb', 'Fake B'), peerRecord('node-b', 'machine-bbbb', 'Mac B'), fake('fake-c', 'machine-cccc', 'Fake C'),
    { ...peerRecord('fake-local', TEST_OWNER, 'Fake Local'), plugin: 'other-plugin' },
  ] });
  const { holders } = await a.host.self('source-list');
  const mine = (await a.recordsOf(POLICY)).find(({ key }) => key === 'node');
  assert.deepEqual(holders.map(({ machine, name, recordId }) => [machine, name, recordId]), [[mine.owner, 'Mac A', mine.id], ['machine-bbbb', 'Mac B', 'node-b']]);
  for (const holder of ['machine-cccc', 'Fake C']) await assert.rejects(a.host.self('source-list', { holder }), error => error.code === 'not_found', holder);
});

test('回归：source-list 键集游标：翻页期间删掉已翻过的来源，续页不漏项', async t => {
  const a = await boot(t);
  for (const id of ['a', 'b', 'c']) await seed(a, base({ id }));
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

test('清单：两个操作都标了 apiKey 是密钥、要审批，宿主至少 Level 120；跨机的 source-ops 流与 save-source 已经没有', () => {
  const [policy, source] = [POLICY, SOURCE].map(kind => manifest.contributes.protocols.find(({ name }) => name === kind));
  const asked = policy.operations['create-source'], changed = source.operations.update;
  for (const { input, safe, approval } of [asked, changed]) assert.deepEqual([input.properties.apiKey.writeOnly, input.additionalProperties, safe, approval], [true, false, undefined, undefined]);
  assert.deepEqual([asked.input.properties.apiKey.type, changed.input.properties.apiKey.type], ['string', ['string', 'null']]);
  assert.equal(manifest.engines.coda, 120);
  assert.deepEqual([policy.streams, manifest.uses[POLICY]], [undefined, ['read', 'write']]);
  // 卡片上「做什么」取说明的第一句。
  assert.match(asked.description, /^在这台机器上新建一条模型来源/);
  assert.match(changed.description.split('。')[0], /^改这条模型来源，没写的保持原样；/);
  // 会把已存的 Key 发往别处，批准的人要在卡片上看到：留在第一句里。
  assert.match(changed.description.split('。')[0], /已存的 Key 会发往新地址/);
});

test('create-source：存下配置与 Key、发布记录，只回非密摘要；Key 只在它自己的密文文件里', async t => {
  const h = await boot(t), made = await create(h, { ...base({ models: ['m1'], headers: { 'X-Org': 'acme' }, extraBody: { top_p: 0.5 }, authMode: 'header', authHeader: 'x-token' }), apiKey: ` ${KEY}\n` });
  const [record] = await h.recordsOf(SOURCE);
  assert.deepEqual(made, { recordId: record.id, id: 'main', name: '主上游', protocol: 'openai-completions', baseUrlHost: 'api.example.com', authMode: 'configured', models: ['m1'],
    capabilities: ['text', 'structured', 'vision'], enabled: true, spaceService: false, keySet: true, configRevision: 1, ready: true });
  assert.deepEqual([kept(h).headers, kept(h).authHeader, kept(h).extraBody, secretOf(h)], [{ 'x-org': 'acme' }, 'x-token', { top_p: 0.5 }, KEY]);
  const file = join('source-secrets', 'main.key');
  assert.deepEqual(holding(h.state, KEY), [file]);
  if (process.platform !== 'win32') assert.equal(statSync(join(h.state, file)).mode & 0o777, 0o600);
  assert.equal(JSON.stringify([made, record, h.logs, await h.host.self('source-list')]).includes(KEY), false);
  // 没有 Key 的先存成未就绪；免鉴权的不用 Key。
  const bare = await create(h, base({ id: 'bare' })), open = await create(h, base({ id: 'open', authMode: 'none' }));
  assert.deepEqual([bare, open].map(({ keySet, ready }) => [keySet, ready]), [[false, false], [false, true]]);
});

test('create-source：同一个标识（含只差大小写）已有、或配置不合规，都不动原来的配置与 Key，写明原因', async t => {
  const h = await boot(t);
  await seed(h);
  for (const [input, message] of [
    [{ ...base({ name: '抢占' }), apiKey: KEY2 }, /^id main 已存在，新建不会覆盖已有的来源与 Key$/],
    [{ ...base({ id: 'MAIN' }), apiKey: KEY2 }, /^id 与已有的 main 只差大小写$/],
    [base({ id: 'x', baseUrl: 'https://u:p@api.example.com' }), /^baseUrl 不许内嵌用户名密码$/],
    [base({ id: 'x', headers: { Authorization: 'Bearer x' } }), /不许放凭据头 authorization/],
    [base({ id: 'x', authMode: 'header' }), /^authHeader 须为合法的头名称/],
    [{ ...base({ id: 'x' }), apiKey: `${KEY2}\n${KEY2}` }, /^apiKey 至多 4096 个字符，不许含换行与控制字符$/],
  ]) {
    const said = await failing(create(h, input));
    assert.deepEqual([said.code, said.effects], ['invalid_input', 'none'], JSON.stringify(said));
    assert.match(said.message, message);
    assert.equal(said.message.includes(KEY2), false);
  }
  await assert.rejects(create(h, { ...base({ id: 'x' }), spaceService: true }), { code: 'invalid_input' });   // 只在管理页改
  assert.deepEqual([h.router.sources.list().map(({ id }) => id), kept(h).name, kept(h).configRevision, secretOf(h)], [['main'], '主上游', 1, KEY]);
});

test('update：只改写了的几项，其余连同 Key、空间模型服务开关照旧；apiKey 换掉或清掉；记录 ID 不变', async t => {
  const h = await boot(t);
  await seed(h, base({ models: ['m1'], headers: { 'x-org': 'acme' }, authMode: 'header', authHeader: 'x-token', capabilities: ['text'], spaceService: true }));
  const [{ id: recordId }] = await h.recordsOf(SOURCE), before = kept(h);
  const renamed = await update(h, { name: '改名', protocol: 'openai-responses' });
  assert.deepEqual([renamed.recordId, renamed.name, renamed.protocol, renamed.configRevision, renamed.keySet, renamed.spaceService], [recordId, '改名', 'openai-responses', 2, true, true]);
  const { updatedAt: _, ...now } = kept(h), { updatedAt: __, ...was } = before;
  assert.deepEqual(now, { ...was, name: '改名', protocol: 'openai-responses', configRevision: 2 });
  assert.equal(secretOf(h), KEY);
  // 鉴权离开 header：旧的头名一并去掉；换进 header 要给头名。
  await update(h, { authMode: 'bearer', models: [] });
  assert.deepEqual([kept(h).authMode, kept(h).authHeader, kept(h).models], ['bearer', undefined, []]);
  assert.match((await failing(update(h, { authMode: 'header' }))).message, /^authHeader 须为合法的头名称/);
  assert.match((await failing(update(h, { authHeader: 'x-key' }))).message, /^authHeader 只能与 authMode 为 header 同用$/);
  // 换 Key、清 Key。
  const swapped = await update(h, { apiKey: KEY2 });
  assert.deepEqual([swapped.keySet, secretOf(h), holding(h.state, KEY), holding(h.state, KEY2)], [true, KEY2, [], [join('source-secrets', 'main.key')]]);
  const cleared = await update(h, { apiKey: null });
  assert.deepEqual([cleared.keySet, cleared.ready, secretOf(h), holding(h.state, KEY2)], [false, false, null, []]);
  assert.equal(JSON.stringify([swapped, cleared, h.logs, await h.recordsOf(SOURCE)]).includes(KEY2), false);
  await assert.rejects(update(h, {}), { code: 'invalid_input' });
  await assert.rejects(update(h, { id: 'other' }), { code: 'invalid_input' });
  assert.equal(kept(h).configRevision, 5);
});

test('update：那条来源已经删了的是 not_found；和别的改动同时来时各改各的，不互相盖掉', async t => {
  const h = await boot(t);
  await seed(h);
  const [{ id: recordId }] = await h.recordsOf(SOURCE);
  await Promise.all([update(h, { name: '甲' }), update(h, { models: ['m1'] }), update(h, { apiKey: KEY2 })]);
  assert.deepEqual([kept(h).name, kept(h).models, secretOf(h), kept(h).configRevision], ['甲', ['m1'], KEY2, 4]);
  // 排在删除后面的那次改动：到它时已经没有了。
  const gone = h.router.sources.remove('main'), late = failing(h.callSource(recordId, 'update', { name: '乙', apiKey: KEY }));
  await gone;
  assert.deepEqual(await late, { code: 'not_found', effects: 'none', message: `没有这条来源：${recordId}` });
  assert.deepEqual([h.router.sources.list(), holding(h.state, KEY)], [[], []]);
});

const leaksPath = (h, value) => /source-secrets|\.key|sources\.json/.test(value) || value.includes(h.state);
test('存不下时说清改了没有，原因里没有 Key 与文件路径：Key 写不下、删不掉，配置写不下，记录发布不了', async t => {
  const h = await boot(t), keyPath = join(h.state, 'source-secrets', 'main.key');
  const blocking = async (path, work) => { mkdirSync(path, { recursive: true }); try { return await work(); } finally { rmSync(path, { recursive: true, force: true }); } };
  const told = [], failed = async (work, code, effects, message) => { const said = await failing(work); told.push(said); assert.deepEqual([said.code, said.effects], [code, effects], said.message); assert.match(said.message, message); };
  const noSecret = join(h.state, 'source-secrets', 'main.key.tmp'), noConfig = join(h.state, 'sources.json.tmp'), fresh = { ...base(), apiKey: KEY };
  await blocking(noSecret, () => failed(create(h, fresh), 'write_failed', 'none', /^写入本地 API Key 失败（EISDIR）$/));
  await blocking(noConfig, () => failed(create(h, fresh), 'write_failed', 'none', /^写入本地来源配置失败（EISDIR）$/));
  assert.deepEqual([h.router.sources.list(), existsSync(keyPath)], [[], false]);   // 新建时写下的 Key 已回滚
  await create(h, fresh);
  await blocking(noConfig, async () => {
    await failed(update(h, { name: '改名' }), 'write_failed', 'none', /EISDIR/);
    await failed(update(h, { name: '改名', apiKey: KEY2 }), 'write_failed', 'unknown', /可能已经改了一部分（写入本地来源配置失败（EISDIR））；请在这台机器的管理页核对/);
  });
  assert.deepEqual([kept(h).name, secretOf(h)], ['主上游', KEY2]);
  const { put } = h.coda;
  h.coda.put = async () => { throw new TypeError('宿主拒绝'); };
  await failed(update(h, { name: '再改' }), 'publish_failed', 'unknown', /^来源已经存下，但没能发布记录（宿主拒绝）/);
  h.coda.put = put;
  assert.equal(kept(h).name, '再改');
  rmSync(keyPath);
  await blocking(join(keyPath, 'x'), () => failed(update(h, { apiKey: null }), 'write_failed', 'none', /^删除本地 API Key 失败（\w+）$/));
  const said = JSON.stringify([told, h.logs]);
  assert.deepEqual([leaksPath(h, said), said.includes(KEY), said.includes(KEY2)], [false, false, false], said);
});
