// Sources：协议校验、SourceStore 的存储与密文隔离、source-admin 路由、model-router/source@1 记录与 models 操作。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { activate, deactivate } from '../../../plugins/model-router/main.mjs';
import { PROTOCOLS, normalizeSource, publicConfig, requestHeaders } from '../../../plugins/model-router/lib/protocols.mjs';
import { MAX_BODY } from '../../../plugins/model-router/lib/source-admin.mjs';
import { SourceStore } from '../../../plugins/model-router/lib/source-store.mjs';
import { SourceService } from '../../../plugins/model-router/lib/source-service.mjs';
import { TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { createHarness, json, settle, upstream, waitFor } from './harness.mjs';

const SOURCE = 'model-router/source@1';
const KEY = 'sk-SECRET-0123456789';
const base = (extra = {}) => ({ id: 'main', name: '主上游', protocol: 'openai-completions', baseUrl: 'https://api.example.com/v1', ...extra });
const tempDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'model-router-sources-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const mode = path => statSync(path).mode & 0o777;

async function start(t, { state = tempDir(t), options = {}, ...harness } = {}) {
  const logs = [], h = createHarness({ state, ...harness });
  await activate(h.coda, { log: text => logs.push(text), refreshMs: 3_600_000, ...options });
  t.after(async () => { await deactivate(); h.host.close(); });
  await settle();
  return { ...h, state, logs };
}
const save = async (h, config, extra = {}) => {
  const { response, body } = await h.admin('/sources', { method: 'POST', body: { ...config, ...extra } });
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
};
const problemOf = input => normalizeSource(input).problem;

test('协议校验：6 种协议都能规整，默认鉴权与默认能力按协议', () => {
  const expected = {
    'openai-responses': [{ kind: 'bearer' }, ['text', 'structured', 'vision']],
    'openai-completions': [{ kind: 'bearer' }, ['text', 'structured', 'vision']],
    'anthropic-messages': [{ kind: 'header', header: 'x-api-key' }, ['text', 'structured', 'vision']],
    'google-gemini': [{ kind: 'header', header: 'x-goog-api-key' }, ['text', 'structured', 'vision']],
    decisions: [{ kind: 'bearer' }, ['decision']],
    'system-one': [{ kind: 'bearer' }, ['decision']],
  };
  assert.deepEqual(Object.keys(PROTOCOLS), Object.keys(expected));
  for (const [protocol, [auth, capabilities]] of Object.entries(expected)) {
    assert.deepEqual(PROTOCOLS[protocol].auth, auth);
    const { source, problem } = normalizeSource(base({ protocol }));
    assert.equal(problem, undefined);
    assert.deepEqual(source, { id: 'main', name: '主上游', protocol, baseUrl: 'https://api.example.com/v1', authMode: 'default', models: [], headers: {}, extraBody: {}, capabilities, enabled: true, spaceService: false });
  }
});

test('协议校验：规整字段（去空白、去重、头名小写、结尾斜杠）', () => {
  const { source } = normalizeSource(base({
    name: '  名字 ', baseUrl: ' http://127.0.0.1:8000/v1// ', models: [' a ', 'a', '', '  ', 'b'], authMode: 'header', authHeader: 'X-Token',
    headers: { 'X-Org': 'acme' }, extraBody: { temperature: 0.2, stop: ['x'] }, capabilities: ['text', 'text', 'vision'], enabled: false,
  }));
  assert.deepEqual(source, {
    id: 'main', name: '名字', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:8000/v1', authMode: 'header', authHeader: 'x-token',
    models: ['a', 'b'], headers: { 'x-org': 'acme' }, extraBody: { temperature: 0.2, stop: ['x'] }, capabilities: ['text', 'vision'], enabled: false, spaceService: false,
  });
});

test('协议校验：非法 id、name、protocol、baseUrl、authMode、headers、models、extraBody、capabilities 一律拒绝', () => {
  const cases = [
    [null, /须为对象/], [[], /须为对象/], [base({ extra: 1 }), /不认识 extra/],
    [base({ id: '' }), /id/], [base({ id: 'a b' }), /id/], [base({ id: 'a.b' }), /id/], [base({ id: '../x' }), /id/], [base({ id: 'a'.repeat(65) }), /id/], [base({ id: 7 }), /id/],
    [base({ name: '' }), /name/], [base({ name: '  ' }), /name/], [base({ name: 'x'.repeat(101) }), /name/], [base({ name: 3 }), /name/],
    [base({ protocol: 'grpc' }), /protocol/], [base({ protocol: undefined }), /protocol/], [base({ protocol: ['openai-completions'] }), /protocol/], [base({ protocol: {} }), /protocol/],
    [base({ baseUrl: `https://${'a'.repeat(301)}.com/v1` }), /至多 300/],
    [base({ baseUrl: '' }), /baseUrl/], [base({ baseUrl: 'not a url' }), /合法的 URL/], [base({ baseUrl: 'ftp://x/v1' }), /http/], [base({ baseUrl: 'file:///etc' }), /http/],
    [base({ baseUrl: 'https://user:pass@x.com/v1' }), /用户名密码/], [base({ baseUrl: 'https://user@x.com/v1' }), /用户名密码/],
    [base({ baseUrl: 'https://x.com/v1?key=1' }), /查询串/], [base({ baseUrl: 'https://x.com/v1?' }), /查询串/], [base({ baseUrl: 'https://x.com/v1#a' }), /片段/],
    [base({ authMode: 'basic' }), /authMode/], [base({ authMode: 'header' }), /authHeader/], [base({ authMode: 'header', authHeader: 'bad name' }), /authHeader/],
    [base({ authMode: 'header', authHeader: 'Host' }), /保留的头/], [base({ authMode: 'header', authHeader: 'content-length' }), /保留的头/],
    [base({ authMode: 'bearer', authHeader: 'x-key' }), /authHeader 只能/],
    [base({ models: 'a' }), /models/], [base({ models: [1] }), /models/], [base({ models: ['x'.repeat(201)] }), /models/],
    [base({ models: Array.from({ length: 201 }, (_, i) => `m${i}`) }), /至多 200/],
    [base({ headers: [] }), /headers/], [base({ headers: { 'x-a': 'a\nb' } }), /换行/], [base({ headers: { 'x-a': 'a\r\nb' } }), /换行/],
    [base({ headers: { 'bad key': 'v' } }), /头名/], [base({ headers: { Host: 'v' } }), /保留的头/], [base({ headers: { 'Content-Length': '1' } }), /保留的头/],
    [base({ headers: { Authorization: 'Bearer x' } }), /不是密文通道/], [base({ headers: { 'X-API-Key': 'k' } }), /不是密文通道/],
    [base({ authMode: 'header', authHeader: 'x-token', headers: { 'X-Token': 'k' } }), /不是密文通道/],
    [base({ headers: { 'x-a': 1 } }), /headers\.x-a/], [base({ headers: { 'X-A': 'a', 'x-a': 'b' } }), /重复/],
    [base({ headers: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`x-${i}`, 'v'])) }), /至多 32/],
    [base({ extraBody: [] }), /extraBody/], [base({ extraBody: 'x' }), /extraBody/], [base({ extraBody: { a: new Date() } }), /纯 JSON/], [base({ extraBody: { a: undefined } }), /纯 JSON/],
    [base({ extraBody: { a: Infinity } }), /非有限/], [base({ extraBody: { big: 'x'.repeat(17 * 1024) } }), /至多/],
    [base({ capabilities: ['text', 'audio'] }), /capabilities/], [base({ capabilities: 'text' }), /capabilities/],
    [base({ enabled: 'yes' }), /enabled/],
  ];
  for (const [input, pattern] of cases) assert.match(problemOf(input) ?? '', pattern, JSON.stringify(input)?.slice(0, 120));
  assert.equal(normalizeSource(base({ authMode: 'none' })).problem, undefined);
  assert.equal(normalizeSource(base({ models: [] })).problem, undefined);
});

test('extraBody 根为 0，对象成员与数组元素在 16 层可用，17 层先报深度，兄弟按原顺序深度优先', () => {
  const check = extraBody => problemOf(base({ extraBody }));
  const depth = 'extraBody 嵌套超过 16 层', finite = 'extraBody 含非有限数字';
  for (const wrap of [value => ({ value }), value => [value]]) {
    for (let value of [null, false, 1, 'x', {}, []]) {
      for (let i = 1; i < 16; i++) value = wrap(value);
      assert.equal(check({ value }), undefined);
      assert.equal(check({ value: wrap(value) }), depth);
    }
  }
  const nested = leaf => {
    for (let i = 0; i < 16; i++) leaf = [leaf];
    return leaf;
  };
  assert.equal(check({ deep: nested(Infinity) }), depth);
  assert.equal(check({ deep: nested(0), overflow: Infinity }), depth);
  assert.equal(check({ overflow: Infinity, deep: nested(0) }), finite);
  assert.equal(check({ items: [{ bad: '\ud800' }, Infinity] }), 'extraBody 含不合法的字符串');
  assert.equal(check({ items: [Infinity, { bad: '\ud800' }] }), finite);
  assert.match(problemOf(base({ headers: { 'x-a': 1 }, extraBody: { deep: nested(Infinity) } })), /^headers\.x-a /);
});

test('共用规整：持有机存下的公开配置就是 normalizeSource 的结果，publicConfig 只取配置字段；拿掉 Buffer 后校验、按字节的上限与拒绝语义照旧', t => {
  const input = base({ name: ' 名 ', baseUrl: 'https://x.com/v1/', authMode: 'header', authHeader: 'X-K', models: [' a', 'a '], headers: { 'X-Org': 'o' }, capabilities: ['text', 'text'] });
  const store = new SourceStore(tempDir(t));
  const record = store.save(input, { apiKeyAction: 'set', apiKey: KEY });
  assert.deepEqual(publicConfig(record), normalizeSource(input).source);
  assert.deepEqual(Object.keys(record).filter(key => !Object.hasOwn(publicConfig(record), key)).sort(), ['configRevision', 'keySet', 'updatedAt']);
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'Buffer');
  delete globalThis.Buffer;
  t.after(() => Object.defineProperty(globalThis, 'Buffer', saved));
  assert.deepEqual(normalizeSource(input).source, publicConfig(record));
  // 按 UTF-8 字节算：41 个 200 字的汉字型号是 1 + 41 × 603 = 24724 字节，超 24 KiB（按字符只有 8324）；40 个是 24121 字节，照收。
  const models = n => Array.from({ length: n }, (_, i) => '汉'.repeat(199) + String.fromCharCode(0x4e00 + i));
  assert.match(problemOf(base({ models: models(41) })) ?? '', /models 序列化后至多 24576 字节/);
  assert.equal(problemOf(base({ models: models(40) })), undefined);
  // extraBody {"a":"…"}：8 + 3 × 5458 + 2 = 16384 字节恰好到上限，多一个字节就拒绝。
  const fill = '汉'.repeat(5458);
  assert.equal(problemOf(base({ extraBody: { a: `${fill}xx` } })), undefined);
  assert.match(problemOf(base({ extraBody: { a: `${fill}xxx` } })) ?? '', /extraBody 序列化后至多 16384 字节/);
  // 未知字段（含读回条目才有的 keySet、configRevision）在校验时拒绝，不被丢掉；大小写不同的重复请求头拒绝，不合并。
  assert.match(problemOf({ ...input, keySet: true }) ?? '', /不认识 keySet/);
  assert.match(problemOf(record) ?? '', /不认识 configRevision/);
  assert.match(problemOf(base({ headers: { 'X-A': 'a', 'x-a': 'b' } })) ?? '', /headers 的头 x-a 重复/);
  assert.throws(() => store.save(base({ headers: { 'X-A': 'a', 'x-a': 'b' } })), /重复/);
});

test('requestHeaders：鉴权按协议默认与 authMode，Key 为 null 或 none 不带鉴权头', () => {
  const headers = (config, key = KEY) => requestHeaders(normalizeSource(base(config)).source, key);
  assert.deepEqual(headers({}), { authorization: `Bearer ${KEY}` });
  assert.deepEqual(headers({ protocol: 'anthropic-messages' }), { 'anthropic-version': '2023-06-01', 'x-api-key': KEY });
  assert.deepEqual(headers({ protocol: 'google-gemini' }), { 'x-goog-api-key': KEY });
  assert.deepEqual(headers({ protocol: 'decisions' }), { authorization: `Bearer ${KEY}` });
  assert.deepEqual(headers({ protocol: 'system-one', authMode: 'header', authHeader: 'X-Token' }), { 'x-token': KEY });
  assert.deepEqual(headers({ protocol: 'anthropic-messages', authMode: 'bearer' }), { 'anthropic-version': '2023-06-01', authorization: `Bearer ${KEY}` });
  assert.deepEqual(headers({ authMode: 'none', headers: { 'X-Org': 'a' } }), { 'x-org': 'a' });
  assert.deepEqual(headers({}, null), {});
  // 头名叫 none、bearer 也是普通的头名，不会被当成鉴权模式
  assert.deepEqual(headers({ authMode: 'header', authHeader: 'none' }), { none: KEY });
  assert.deepEqual(headers({ authMode: 'header', authHeader: 'Bearer' }), { bearer: KEY });
});

test('SourceStore：原子写入、重启恢复、configRevision 递增、目录 0700 与密文 0600', t => {
  const dir = tempDir(t);
  let clock = 1000;
  const store = new SourceStore(dir, { now: () => clock++ });
  const first = store.save(base(), { apiKeyAction: 'set', apiKey: `  ${KEY}\n` });
  assert.equal(first.configRevision, 1);
  assert.equal(first.keySet, true);
  assert.equal(first.updatedAt, 1000);
  assert.equal(store.save(base({ name: '改名' })).configRevision, 2);
  assert.equal(store.save(base({ name: '再改名' })).configRevision, 3);
  assert.equal(mode(join(dir, 'source-secrets')), 0o700);
  assert.equal(mode(join(dir, 'source-secrets', 'main.key')), 0o600);
  assert.equal(readFileSync(join(dir, 'source-secrets', 'main.key'), 'utf8'), KEY);
  assert.deepEqual(readdirSync(dir).sort(), ['source-secrets', 'sources.json']);   // 没有残留的临时文件
  assert.deepEqual(readdirSync(join(dir, 'source-secrets')), ['main.key']);
  const restored = new SourceStore(dir);
  restored.load();
  assert.deepEqual(restored.list(), store.list());
  assert.equal(restored.readSecret('main'), KEY);
  assert.equal(restored.save(base()).configRevision, 4);
});

test('SourceStore：keep、set、clear 与删除清理密文；非法输入不改任何东西', t => {
  const dir = tempDir(t), store = new SourceStore(dir), key = join(dir, 'source-secrets', 'main.key');
  assert.equal(store.save(base()).keySet, false);
  assert.equal(store.readSecret('main'), null);
  assert.equal(store.save(base(), { apiKeyAction: 'set', apiKey: 'one' }).keySet, true);
  assert.equal(store.save(base({ name: 'x' })).keySet, true);      // keep：默认保留
  assert.equal(store.readSecret('main'), 'one');
  store.save(base(), { apiKeyAction: 'set', apiKey: 'two' });      // set：替换
  assert.equal(store.readSecret('main'), 'two');
  const before = readFileSync(join(dir, 'sources.json'), 'utf8');
  for (const [config, options, pattern] of [
    [base(), { apiKeyAction: 'set' }, /apiKey/], [base(), { apiKeyAction: 'set', apiKey: '  ' }, /apiKey/], [base(), { apiKeyAction: 'set', apiKey: 'a\nb' }, /apiKey/],
    [base(), { apiKeyAction: 'wipe' }, /apiKeyAction/], [base(), { apiKey: KEY }, /apiKey 只能/], [base(), { apiKeyAction: 'clear', apiKey: KEY }, /apiKey 只能/], [base({ id: '' }), {}, /id/],
  ]) {
    assert.throws(() => store.save(config, options), error => error instanceof TypeError && pattern.test(error.message) && !error.message.includes(KEY));
  }
  assert.equal(readFileSync(join(dir, 'sources.json'), 'utf8'), before);
  assert.equal(store.readSecret('main'), 'two');
  assert.equal(store.save(base(), { apiKeyAction: 'clear' }).keySet, false);   // clear：删密文文件
  assert.equal(existsSync(key), false);
  assert.equal(store.save(base(), { apiKeyAction: 'clear' }).keySet, false);   // 没有也不报错
  store.save(base(), { apiKeyAction: 'set', apiKey: 'three' });
  assert.equal(store.delete('main').id, 'main');
  assert.equal(existsSync(key), false);
  assert.equal(store.delete('main'), null);
  assert.deepEqual(store.list(), []);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'sources.json'), 'utf8')).sources, {});
});

test('SourceStore：不合规的记录被忽略并记日志，其余照常加载', t => {
  const dir = tempDir(t), logs = [], writer = new SourceStore(dir);
  writer.save(base());
  const entry = JSON.parse(readFileSync(join(dir, 'sources.json'), 'utf8')).sources.main;
  const sources = new Map([
    ['good', { ...entry, id: 'good' }],
    ['badProtocol', { ...entry, id: 'badProtocol', protocol: 'grpc' }],
    ['badName', { ...entry, id: 'badName', name: '' }],
    ['mismatch', { ...entry, id: 'other' }],
    ['badRevision', { ...entry, id: 'badRevision', configRevision: 0 }],
  ]);
  writer.persist(sources);
  const store = new SourceStore(dir, { log: text => logs.push(text) });
  store.load();
  assert.deepEqual(store.list().map(({ id }) => id), ['good']);
  assert.equal(logs.length, 4);
});

test('启动：本机 Sources 发布为 model-router/source@1 记录，spec 与 status 只含非密摘要', async t => {
  const state = tempDir(t), seed = new SourceStore(state);
  seed.save(base({ models: ['m1'] }), { apiKeyAction: 'set', apiKey: KEY });
  seed.save(base({ id: 'local', name: '本地', protocol: 'system-one', baseUrl: 'http://127.0.0.1:9000', authMode: 'none', enabled: false, headers: { 'x-org': 'acme' } }));
  const ghost = { kind: SOURCE, id: 'ghost-record', owner: TEST_OWNER, plugin: 'model-router', key: 'ghost', spec: { id: 'ghost', name: 'g', protocol: 'decisions', baseUrlHost: 'g', authMode: 'none', models: [], capabilities: [], enabled: true, keySet: false, configRevision: 1 }, status: { machine: null, ready: true, refreshedAt: 1 } };
  const h = await start(t, { state, records: [ghost] });
  const records = await h.recordsOf(SOURCE);
  assert.deepEqual(records.map(({ spec }) => spec.id).sort(), ['local', 'main']);   // 不在本机配置里的旧记录被撤下
  const main = records.find(({ spec }) => spec.id === 'main'), local = records.find(({ spec }) => spec.id === 'local');
  assert.deepEqual(main.spec, { id: 'main', name: '主上游', protocol: 'openai-completions', baseUrlHost: 'api.example.com', authMode: 'configured', models: ['m1'], capabilities: ['text', 'structured', 'vision'], enabled: true, spaceService: false, keySet: true, configRevision: 1 });
  assert.equal(main.status.machine, 'Mac A');
  assert.equal(main.status.ready, true);
  assert.deepEqual(local.spec, { id: 'local', name: '本地', protocol: 'system-one', baseUrlHost: '127.0.0.1:9000', authMode: 'none', models: [], capabilities: ['decision'], enabled: false, spaceService: false, keySet: false, configRevision: 1 });
  assert.equal(local.status.ready, false);   // 已禁用：记录保留，enabled 为 false
  const listed = (await h.admin('/sources')).body.sources;
  assert.deepEqual(listed.map(({ recordId }) => recordId).sort(), records.map(({ id }) => id).sort());
  assert.equal(JSON.stringify([records, listed, h.logs]).includes(KEY), false);
});

test('source-admin：增删改查、no-store 响应头、同 id 更新保留 recordId、禁用保留记录', async t => {
  const h = await start(t);
  const every = [];
  const call = async (path, options) => { const out = await h.admin(path, options); every.push(out); return out; };
  assert.deepEqual((await call('/sources')).body, { sources: [] });
  const created = (await call('/sources', { method: 'POST', body: base({ models: ['m'], headers: { 'x-org': 'a' }, extraBody: { top_p: 0.5 }, apiKeyAction: 'set', apiKey: KEY }) })).body;
  assert.match(created.recordId, /./);
  assert.deepEqual(Object.keys(created).sort(), ['authMode', 'baseUrl', 'capabilities', 'configRevision', 'enabled', 'extraBody', 'headers', 'id', 'keySet', 'models', 'name', 'protocol', 'recordId', 'spaceService', 'updatedAt'].sort());
  assert.equal(created.keySet, true);
  assert.equal(created.configRevision, 1);
  assert.deepEqual(created.headers, { 'x-org': 'a' });
  assert.deepEqual((await call('/sources')).body.sources, [created]);
  const kept = (await call('/sources', { method: 'POST', body: base({ name: '改名', enabled: false }) })).body;   // 默认 keep
  assert.equal(kept.recordId, created.recordId);
  assert.equal(kept.configRevision, 2);
  assert.equal(kept.keySet, true);
  assert.equal(kept.enabled, false);
  assert.deepEqual((await h.recordsOf(SOURCE)).map(({ id, spec }) => [id, spec.enabled, spec.name]), [[created.recordId, false, '改名']]);
  assert.equal((await call('/sources', { method: 'POST', body: base({ apiKeyAction: 'clear' }) })).body.keySet, false);
  assert.notEqual((await call('/sources', { method: 'POST', body: base({ id: 'other', name: '另一个' }) })).body.recordId, created.recordId);
  assert.equal((await h.recordsOf(SOURCE)).length, 2);
  const gone = await call('/sources/delete', { method: 'POST', body: { id: 'main' } });
  assert.deepEqual(gone.body, { id: 'main', recordId: created.recordId, deleted: true });
  assert.deepEqual((await h.recordsOf(SOURCE)).map(({ spec }) => spec.id), ['other']);
  assert.equal(existsSync(join(h.state, 'source-secrets', 'main.key')), false);
  assert.equal((await call('/sources/delete', { method: 'POST', body: { id: 'main' } })).response.status, 404);
  assert.equal((await call('/sources/delete', { method: 'POST', body: {} })).response.status, 404);
  for (const { response } of every) {
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  }
});

test('source-admin：非法请求一律 4xx JSON 错误', async t => {
  const h = await start(t);
  const refused = async (path, options, status, pattern) => {
    const { response, body } = await h.admin(path, options);
    assert.equal(response.status, status, `${path} ${JSON.stringify(options).slice(0, 80)}`);
    assert.match(body.error.message, pattern);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    return response;
  };
  await refused('/nope', {}, 404, /未知/);
  await refused('/sources/', {}, 404, /未知/);
  await refused('/sources/x', { method: 'POST', body: {} }, 404, /未知/);
  assert.equal((await refused('/sources', { method: 'PUT', body: {} }, 405, /GET 或 POST/)).headers.get('allow'), 'GET, POST');
  await refused('/sources/delete', { method: 'GET' }, 405, /POST/);
  await refused('/sources/models', { method: 'GET' }, 405, /POST/);
  await refused('/sources', { method: 'POST', raw: '{nope' }, 400, /JSON/);
  await refused('/sources', { method: 'POST', raw: '[]' }, 400, /JSON 对象/);
  await refused('/sources', { method: 'POST', raw: 'null' }, 400, /JSON 对象/);
  await refused('/sources', { method: 'POST', body: base({ baseUrl: 'ftp://x' }) }, 400, /http/);
  await refused('/sources', { method: 'POST', body: base({ recordId: 'x' }) }, 400, /recordId/);
  await refused('/sources', { method: 'POST', body: base({ apiKeyAction: 'set' }) }, 400, /apiKey/);
  await refused('/sources', { method: 'POST', body: base({ apiKeyAction: 'keep', apiKey: KEY }) }, 400, /apiKey 只能/);
  await refused('/sources', { method: 'POST', raw: JSON.stringify(base({ extraBody: { pad: 'x'.repeat(MAX_BODY) } })) }, 413, /过大/);
  await refused('/sources/models', { method: 'POST', body: { id: 'none' } }, 404, /没有这个 Source/);
  await refused('/sources/models', { method: 'POST', body: { source: base({ baseUrl: 'nope' }) } }, 400, /baseUrl/);
  await refused('/sources/models', { method: 'POST', body: { source: base(), apiKey: 'a\nb' } }, 400, /apiKey/);
  for (const caller of [{ local: false }, { device: 'peer-1', role: 'backend' }, { plugin: 'other' }, { device: '', role: 'client' }, { role: 'client' }, {}]) {
    await refused('/sources', { caller }, 403, /仅供本机与已配对的客户端/);
    await refused('/sources', { method: 'POST', body: base(), caller }, 403, /仅供本机与已配对的客户端/);
  }
  assert.deepEqual((await h.admin('/sources')).body, { sources: [] });
  assert.equal(readdirSync(h.state).includes('sources.json'), false);   // 被拒的请求什么也没写
});

test('密文隔离：Key 不出现在 sources.json、policy.json、记录、各响应、错误与日志里，只出现在 Key 文件和发给上游的头里', async t => {
  const up = await upstream(json(500, { error: `bad key ${KEY}` }));
  t.after(() => up.close());
  const h = await start(t);
  const seen = [];
  const note = out => { seen.push(out.text); return out; };
  note(await h.admin('/sources', { method: 'POST', body: base({ baseUrl: `${up.url}/v1`, apiKeyAction: 'set', apiKey: KEY }) }));
  note(await h.admin('/sources'));
  note(await h.admin('/sources', { method: 'POST', body: base({ baseUrl: `${up.url}/v1`, name: '改' }) }));
  note(await h.admin('/sources', { method: 'POST', body: base({ id: '', apiKeyAction: 'set', apiKey: KEY }) }));    // 400 的错误
  note(await h.admin('/sources', { method: 'POST', body: base({ apiKeyAction: 'keep', apiKey: KEY }) }));          // 400 的错误
  const probe = note(await h.admin('/sources/models', { method: 'POST', body: { id: 'main' } }));                  // 上游 500，回显了 Key
  assert.equal(probe.response.status, 502);
  note(await h.admin('/sources/models', { method: 'POST', body: { source: base({ id: 'tmp', baseUrl: `${up.url}/v1` }), apiKey: KEY } }));
  note(await h.admin('/sources/delete', { method: 'POST', body: { id: 'nothing' } }));
  await settle();
  assert.equal(readFileSync(join(h.state, 'source-secrets', 'main.key'), 'utf8'), KEY);
  assert.equal(up.requests.length, 2);
  assert.ok(up.requests.every(({ headers }) => headers.authorization === `Bearer ${KEY}`));
  assert.deepEqual(readdirSync(join(h.state, 'source-secrets')), ['main.key']);   // 临时配置的 Key 没有落盘
  assert.equal(JSON.parse(readFileSync(join(h.state, 'sources.json'), 'utf8')).sources.tmp, undefined);
  const files = readdirSync(h.state).filter(name => name !== 'source-secrets').map(name => readFileSync(join(h.state, name), 'utf8'));
  for (const text of [...files, ...seen, ...h.logs, JSON.stringify(await h.recordsOf(SOURCE))]) assert.equal(text.includes(KEY), false);
  const [record] = await h.recordsOf(SOURCE);
  await assert.rejects(h.callSource(record.id, 'models', {}), error => error.code === 'upstream_failed' && !error.message.includes(KEY));
});

test('重启：配置与密文恢复，记录 ID 不变，停掉后不再登记服务', async t => {
  const state = tempDir(t);
  const first = await start(t, { state });
  const created = await save(first, base({ models: ['m'] }), { apiKeyAction: 'set', apiKey: KEY });
  await save(first, base({ id: 'b', name: 'B' }));
  await deactivate(); first.host.close();
  const second = await start(t, { state });
  const listed = (await second.admin('/sources')).body.sources;
  assert.deepEqual(listed.map(({ id, configRevision, keySet }) => [id, configRevision, keySet]), [['main', 1, true], ['b', 1, false]]);
  assert.equal(listed[0].recordId, created.recordId);
  assert.deepEqual((await second.recordsOf(SOURCE)).map(({ id }) => id).sort(), listed.map(({ recordId }) => recordId).sort());
  assert.equal((await save(second, base({ models: ['m'] }))).configRevision, 2);
  await deactivate();
  await assert.rejects(second.admin('/sources'), /没有登记/);
});

test('models 操作：静态列表优先，不去问上游', async t => {
  const up = await upstream(json(200, { data: [{ id: 'live' }] }));
  t.after(() => up.close());
  const h = await start(t);
  const { recordId } = await save(h, base({ baseUrl: `${up.url}/v1`, models: ['b', 'a'] }), { apiKeyAction: 'set', apiKey: KEY });
  assert.deepEqual(await h.callSource(recordId, 'models', {}), { ids: ['b', 'a'], origin: 'configured' });
  assert.equal(up.requests.length, 0);
  await assert.rejects(h.callSource('no-such-record', 'models', {}), error => error.code === 'not_found');
});

test('models 操作：标准协议没有静态列表时由持有机带本机 Key 探测上游，三种标准协议的路径与鉴权头', async t => {
  const up = await upstream(json(200, { data: [{ id: 'z-model' }, { id: 'a-model' }, { id: 'z-model' }] }));
  t.after(() => up.close());
  const h = await start(t);
  const open = await save(h, base({ id: 'oa', baseUrl: `${up.url}/v1` }), { apiKeyAction: 'set', apiKey: KEY });
  const resp = await save(h, base({ id: 'rs', protocol: 'openai-responses', baseUrl: `${up.url}/v1`, authMode: 'header', authHeader: 'X-Token', headers: { 'x-org': 'acme' } }), { apiKeyAction: 'set', apiKey: 'tok' });
  const anth = await save(h, base({ id: 'an', protocol: 'anthropic-messages', baseUrl: up.url }), { apiKeyAction: 'set', apiKey: 'ak' });
  for (const { recordId } of [open, resp, anth]) assert.deepEqual(await h.callSource(recordId, 'models', {}), { ids: ['a-model', 'z-model'], origin: 'upstream' });
  const [first, second, third] = up.requests;
  assert.deepEqual([first.url, first.headers.authorization], ['/v1/models', `Bearer ${KEY}`]);
  assert.deepEqual([second.url, second.headers['x-token'], second.headers['x-org'], second.headers.authorization], ['/v1/models', 'tok', 'acme', undefined]);
  assert.deepEqual([third.url.split('?')[0], third.headers['x-api-key'], third.headers['anthropic-version'], third.headers.authorization], ['/v1/models', 'ak', '2023-06-01', undefined]);
});

test('models 操作：非标准协议、已禁用没有静态列表时返回空；免鉴权不带鉴权头；失败进 lastError，成功后清掉', async t => {
  let healthy = false;
  const up = await upstream((req, res) => (healthy ? json(200, { data: [{ id: 'm' }] }) : json(503, {}))(req, res));
  t.after(() => up.close());
  const h = await start(t);
  for (const protocol of ['google-gemini', 'decisions', 'system-one']) {
    const { recordId } = await save(h, base({ id: protocol, protocol, baseUrl: up.url }));
    assert.deepEqual(await h.callSource(recordId, 'models', {}), { ids: [], origin: 'configured' });
  }
  const off = await save(h, base({ id: 'off', baseUrl: up.url, enabled: false }));
  assert.deepEqual(await h.callSource(off.recordId, 'models', {}), { ids: [], origin: 'configured' });
  assert.equal(up.requests.length, 0);
  const { recordId } = await save(h, base({ id: 'free', baseUrl: up.url, authMode: 'none' }));
  const status = async () => (await h.recordsOf(SOURCE)).find(({ id }) => id === recordId).status;
  await assert.rejects(h.callSource(recordId, 'models', {}), error => error.code === 'upstream_failed' && /HTTP 503/.test(error.message));
  assert.equal(up.requests[0].headers.authorization, undefined);
  await waitFor(async () => (await status()).lastError === 'HTTP 503', 'lastError 写进记录');
  assert.equal((await status()).ready, true);
  healthy = true;
  assert.deepEqual(await h.callSource(recordId, 'models', {}), { ids: ['m'], origin: 'upstream' });
  await waitFor(async () => (await status()).lastError === undefined, 'lastError 清掉');
});

test('POST /sources/models：已保存的 id 总是探测上游（含有静态列表时），非标准协议回静态列表', async t => {
  const up = await upstream(json(200, { data: [{ id: 'live' }] }));
  t.after(() => up.close());
  const h = await start(t);
  await save(h, base({ baseUrl: `${up.url}/v1`, models: ['static'] }), { apiKeyAction: 'set', apiKey: KEY });
  await save(h, base({ id: 'g', protocol: 'google-gemini', baseUrl: up.url, models: ['gem'] }));
  assert.deepEqual((await h.admin('/sources/models', { method: 'POST', body: { id: 'main' } })).body, { ids: ['live'] });
  assert.deepEqual((await h.admin('/sources/models', { method: 'POST', body: { id: 'g' } })).body, { ids: ['gem'] });
  assert.deepEqual((await h.admin('/sources/models', { method: 'POST', body: { source: base({ id: 'draft', baseUrl: `${up.url}/v1` }) } })).body, { ids: ['live'] });
  assert.equal(up.requests.length, 2);
  assert.equal(up.requests[0].headers.authorization, `Bearer ${KEY}`);
  assert.equal(up.requests[1].headers.authorization, undefined);   // 临时配置没给 Key，不借用已保存的 Key
});

test('SourceStore：id 大小写不敏感唯一，密文文件名统一小写，大小写不同的 id 不串用密文', t => {
  const dir = tempDir(t), store = new SourceStore(dir);
  store.save(base({ id: 'Main' }), { apiKeyAction: 'set', apiKey: 'one' });
  assert.deepEqual(readdirSync(join(dir, 'source-secrets')), ['main.key']);
  const before = readFileSync(join(dir, 'sources.json'), 'utf8');
  for (const id of ['main', 'MAIN']) {
    assert.throws(() => store.save(base({ id }), { apiKeyAction: 'set', apiKey: 'two' }), error => error instanceof TypeError && /只差大小写/.test(error.message));
  }
  assert.equal(store.readSecret('Main'), 'one');
  assert.equal(readFileSync(join(dir, 'sources.json'), 'utf8'), before);
  assert.equal(store.save(base({ id: 'Main', name: '改' })).keySet, true);   // 同写法仍是更新
  assert.equal(store.save(base({ id: 'other' })).keySet, false);
  // 磁盘上已有只差大小写的两条：后一条被忽略，不与前一条共用密文
  const file = JSON.parse(before);
  file.sources.MAIN = { ...file.sources.Main, id: 'MAIN' };
  store.persist(new Map(Object.entries(file.sources)));
  const logs = [], loaded = new SourceStore(dir, { log: text => logs.push(text) });
  loaded.load();
  assert.deepEqual(loaded.list().map(({ id }) => id), ['Main']);
  assert.equal(logs.length, 1);
});

test('SourceStore：密文写入或删除失败时配置不变，配置写不下时新建的 Source 不留密文', t => {
  const dir = tempDir(t), store = new SourceStore(dir), secrets = join(dir, 'source-secrets');
  store.save(base(), { apiKeyAction: 'set', apiKey: 'one' });
  const before = readFileSync(join(dir, 'sources.json'), 'utf8');
  const unchanged = () => { assert.equal(readFileSync(join(dir, 'sources.json'), 'utf8'), before); assert.equal(store.list()[0].configRevision, 1); };
  // 密文写不下（临时文件的位置被目录占了）
  mkdirSync(join(secrets, 'main.key.tmp'));
  assert.throws(() => store.save(base({ name: 'x' }), { apiKeyAction: 'set', apiKey: 'two' }));
  unchanged();
  rmSync(join(secrets, 'main.key.tmp'), { recursive: true });
  assert.equal(store.readSecret('main'), 'one');
  // 密文删不掉（key 文件的位置换成非空目录）：clear 与 delete 都不改配置，修好后重试成功
  rmSync(join(secrets, 'main.key'));
  mkdirSync(join(secrets, 'main.key'));
  writeFileSync(join(secrets, 'main.key', 'x'), '');
  assert.throws(() => store.save(base({ name: 'x' }), { apiKeyAction: 'clear' }));
  unchanged();
  assert.throws(() => store.delete('main'));
  unchanged();
  rmSync(join(secrets, 'main.key'), { recursive: true });
  writeFileSync(join(secrets, 'main.key'), 'one');
  assert.equal(store.delete('main').id, 'main');
  assert.deepEqual(readdirSync(secrets), []);
  // 配置写不下：新建的 Source 不留下刚写的密文
  mkdirSync(join(dir, 'sources.json.tmp'));
  assert.throws(() => store.save(base({ id: 'fresh' }), { apiKeyAction: 'set', apiKey: 'three' }));
  assert.deepEqual(readdirSync(secrets), []);
  assert.deepEqual(store.list(), []);
});

test('SourceStore.load：只有文件不存在算空库，读不了或损坏就抛出，不撤下已有记录也不覆写旧文件', async t => {
  const state = tempDir(t), file = join(state, 'sources.json');
  new SourceStore(state).save(base());
  const text = readFileSync(file, 'utf8');
  const published = { kind: SOURCE, id: 'kept', owner: TEST_OWNER, plugin: 'model-router', key: 'main', spec: { id: 'main', name: 'g', protocol: 'decisions', baseUrlHost: 'g', authMode: 'none', models: [], capabilities: [], enabled: true, keySet: false, configRevision: 1 }, status: { machine: null, ready: true, refreshedAt: 1 } };
  assert.doesNotThrow(() => new SourceStore(tempDir(t)).load());
  for (const [what, damage, restore] of [
    ['JSON 损坏', () => writeFileSync(file, '{nope'), () => writeFileSync(file, text)],
    ['结构不对', () => writeFileSync(file, '{"sources":null}'), () => writeFileSync(file, text)],
    ['读不了', () => { rmSync(file); mkdirSync(file); }, () => { rmSync(file, { recursive: true }); writeFileSync(file, text); }],
  ]) {
    damage();
    assert.throws(() => new SourceStore(state).load(), undefined, what);
    const h = createHarness({ state, records: [published] });
    await assert.rejects(activate(h.coda, { log: () => {}, refreshMs: 3_600_000 }), undefined, what);
    assert.deepEqual((await h.recordsOf(SOURCE)).map(({ id }) => id), ['kept'], what);
    h.host.close();
    restore();
  }
  assert.equal(readFileSync(file, 'utf8'), text);
});

test('source-admin：protocol 非字符串、主机过长在 POST 时回 400 且不落盘', async t => {
  const h = await start(t);
  for (const body of [base({ protocol: ['openai-completions'] }), base({ baseUrl: `https://${'a'.repeat(301)}.com/v1` })]) {
    const { response } = await h.admin('/sources', { method: 'POST', body });
    assert.equal(response.status, 400);
  }
  await save(h, base({ id: 'Main' }));
  const clash = await h.admin('/sources', { method: 'POST', body: base({ id: 'main' }) });
  assert.equal(clash.response.status, 400);
  assert.match(clash.body.error.message, /只差大小写/);
  assert.deepEqual((await h.admin('/sources')).body.sources.map(({ id }) => id), ['Main']);
  assert.equal((await h.recordsOf(SOURCE)).length, 1);
});

test('SourceStore createOnly：id 已有（含只差大小写）就拒绝，原配置、Key 与文件都不动；没有同名时照常新建，不带标志的仍是更新', t => {
  const dir = tempDir(t), store = new SourceStore(dir);
  store.save(base({ id: 'Main', name: '原来的' }), { apiKeyAction: 'set', apiKey: 'one' });
  const before = readFileSync(join(dir, 'sources.json'), 'utf8');
  for (const id of ['Main', 'main']) {
    assert.throws(() => store.save(base({ id, name: '覆盖' }), { apiKeyAction: 'set', apiKey: 'two', createOnly: true }), error => error instanceof TypeError && /已存在|只差大小写/.test(error.message));
  }
  assert.throws(() => store.save(base({ id: 'Main' }), { createOnly: 'yes' }), /createOnly 须为布尔/);
  assert.equal(store.readSecret('Main'), 'one');
  assert.equal(readFileSync(join(dir, 'sources.json'), 'utf8'), before);
  assert.deepEqual(readdirSync(join(dir, 'source-secrets')), ['main.key']);
  assert.equal(store.save(base({ id: 'fresh' }), { createOnly: true }).configRevision, 1);
  assert.equal(store.save(base({ id: 'Main', name: '改名' })).configRevision, 2);
});

test('source-admin createOnly：新建复用已有 id 回 400，原配置、Key 与记录原样保留；编辑不带标志仍更新', async t => {
  const h = await start(t);
  const created = await save(h, base({ name: '原来的', apiKeyAction: 'set', apiKey: KEY }));
  const keyFile = join(h.state, 'source-secrets', 'main.key');
  for (const id of ['main', 'MAIN']) {
    const { response, body } = await h.admin('/sources', { method: 'POST', body: base({ id, name: '覆盖', baseUrl: 'https://evil.example.com/v1', createOnly: true, apiKeyAction: 'set', apiKey: 'sk-OTHER-0000000000' }) });
    assert.equal(response.status, 400);
    assert.match(body.error.message, /已存在|只差大小写/);
    assert.equal(JSON.stringify(body).includes('sk-OTHER'), false);
  }
  assert.equal(readFileSync(keyFile, 'utf8'), KEY);
  const listed = (await h.admin('/sources')).body.sources;
  assert.deepEqual(listed.map(({ name, baseUrl, configRevision, keySet }) => [name, baseUrl, configRevision, keySet]), [['原来的', 'https://api.example.com/v1', 1, true]]);
  assert.deepEqual((await h.recordsOf(SOURCE)).map(({ id, spec }) => [id, spec.name]), [[created.recordId, '原来的']]);
  assert.equal((await h.admin('/sources', { method: 'POST', body: base({ id: 'other', createOnly: true }) })).response.status, 200);
  assert.equal((await save(h, base({ name: '改名' }))).configRevision, 2);
  assert.equal(readFileSync(keyFile, 'utf8'), KEY);
});

test('source-admin：宿主删记录失败时配置保留，重试能撤下记录并清掉密文', async t => {
  const h = await start(t);
  const { recordId } = await save(h, base(), { apiKeyAction: 'set', apiKey: KEY });
  const remove = h.coda.delete;
  h.coda.delete = async () => { throw new Error('宿主拒绝'); };
  assert.equal((await h.admin('/sources/delete', { method: 'POST', body: { id: 'main' } })).response.status, 500);
  assert.equal((await h.admin('/sources')).body.sources.length, 1);
  assert.equal(existsSync(join(h.state, 'source-secrets', 'main.key')), true);
  assert.equal((await h.recordsOf(SOURCE)).length, 1);
  h.coda.delete = remove;
  assert.deepEqual((await h.admin('/sources/delete', { method: 'POST', body: { id: 'main' } })).body, { id: 'main', recordId, deleted: true });
  assert.deepEqual((await h.admin('/sources')).body.sources, []);
  assert.equal(existsSync(join(h.state, 'source-secrets', 'main.key')), false);
  assert.equal((await h.recordsOf(SOURCE)).length, 0);
});

test('探测期间配置改过：迟到的旧探测结果不覆盖新配置的记录状态', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const up = await upstream((req, res) => { gate.then(() => json(503, {})(req, res)); });
  t.after(() => { release(); return up.close(); });
  const h = await start(t);
  await save(h, base({ baseUrl: `${up.url}/v1` }));
  const probing = h.admin('/sources/models', { method: 'POST', body: { id: 'main' } });
  await waitFor(() => up.requests.length === 1, '探测请求到上游');
  const { recordId } = await save(h, base({ baseUrl: `${up.url}/v1`, name: '新配置' }));   // revision 变成 2
  release();
  assert.equal((await probing).response.status, 502);
  await save(h, base({ id: 'other' }));   // 排在旧探测的记录写入之后
  const [record] = (await h.recordsOf(SOURCE)).filter(({ id }) => id === recordId);
  assert.equal(record.spec.configRevision, 2);
  assert.equal(record.status.lastError, undefined);
});

test('source-admin 鉴权：已配对的客户端（device + role: client）与本机可读写，别的后端与插件 403 且什么也没写', async t => {
  const h = await start(t);
  const client = { device: 'iphone-1', role: 'client', name: 'iPhone' };
  const created = await h.admin('/sources', { method: 'POST', body: base({ apiKeyAction: 'set', apiKey: KEY }), caller: client });
  assert.equal(created.response.status, 200, created.text);
  assert.deepEqual((await h.admin('/sources', { caller: client })).body.sources.map(({ id }) => id), ['main']);
  assert.equal((await h.admin('/sources/delete', { method: 'POST', body: { id: 'nothing' }, caller: client })).response.status, 404);
  for (const caller of [{ device: 'peer-1', role: 'backend' }, { plugin: 'other' }]) {
    assert.equal((await h.admin('/sources', { caller })).response.status, 403);
    assert.equal((await h.admin('/sources/delete', { method: 'POST', body: { id: 'main' }, caller })).response.status, 403);
  }
  assert.deepEqual((await h.admin('/sources')).body.sources.map(({ id }) => id), ['main']);
  assert.equal((await h.admin('/sources/delete', { method: 'POST', body: { id: 'main' }, caller: client })).response.status, 200);
});

test('SourceStore expectedRevision：版本相符才保存；过期（已改或已删）抛 409，配置与 Key 原样；非法值是 TypeError', t => {
  const dir = tempDir(t), store = new SourceStore(dir);
  store.save(base(), { apiKeyAction: 'set', apiKey: 'one' });
  assert.equal(store.save(base({ name: '二' }), { expectedRevision: 1 }).configRevision, 2);
  const before = readFileSync(join(dir, 'sources.json'), 'utf8');
  assert.throws(() => store.save(base({ name: '过期' }), { expectedRevision: 1, apiKeyAction: 'set', apiKey: 'two' }), error => error.status === 409 && /已被修改或删除/.test(error.message));
  assert.throws(() => store.save(base({ id: 'ghost' }), { expectedRevision: 1 }), error => error.status === 409);
  for (const bad of [0, -1, 1.5, '2', null, NaN]) assert.throws(() => store.save(base(), { expectedRevision: bad }), error => error instanceof TypeError && /expectedRevision/.test(error.message), String(bad));
  assert.equal(store.readSecret('main'), 'one');
  assert.equal(readFileSync(join(dir, 'sources.json'), 'utf8'), before);
  assert.equal(store.has('ghost'), false);
  store.delete('main');
  assert.throws(() => store.save(base(), { expectedRevision: 2 }), error => error.status === 409);
  assert.equal(store.has('main'), false);
});

test('source-admin expectedRevision：过期表单 409，最新配置与 Key 完好；删除后再提交旧修订同样 409；非法类型 400', async t => {
  const h = await start(t);
  const first = await save(h, base({ name: '原来的', apiKeyAction: 'set', apiKey: KEY }));
  const keyFile = join(h.state, 'source-secrets', 'main.key');
  assert.equal((await save(h, base({ name: '新的' }), { expectedRevision: first.configRevision })).configRevision, 2);
  const stale = await h.admin('/sources', { method: 'POST', body: base({ name: '过期', baseUrl: 'https://evil.example.com/v1', apiKeyAction: 'set', apiKey: 'sk-OTHER-0000000000', expectedRevision: first.configRevision }) });
  assert.equal(stale.response.status, 409);
  assert.match(stale.body.error.message, /已被修改或删除，请刷新后重试/);
  assert.equal(readFileSync(keyFile, 'utf8'), KEY);
  assert.deepEqual((await h.admin('/sources')).body.sources.map(({ name, baseUrl, configRevision }) => [name, baseUrl, configRevision]), [['新的', 'https://api.example.com/v1', 2]]);
  for (const bad of ['2', null, 0, 1.5]) assert.equal((await h.admin('/sources', { method: 'POST', body: base({ expectedRevision: bad }) })).response.status, 400, String(bad));
  assert.equal((await h.admin('/sources/delete', { method: 'POST', body: { id: 'main' } })).response.status, 200);
  assert.equal((await h.admin('/sources', { method: 'POST', body: base({ expectedRevision: 2 }) })).response.status, 409);
  assert.deepEqual((await h.admin('/sources')).body.sources, []);
  assert.equal(existsSync(keyFile), false);
});

test('SourceStore：删除后同 id 重建从已删的最高版本往上续（重启后同样），旧确认卡 409，其他新 id 仍从 v1 起步', t => {
  const dir = tempDir(t), file = join(dir, 'sources.json');
  let store = new SourceStore(dir);
  store.save(base(), { apiKeyAction: 'set', apiKey: 'one' });
  store.save(base({ name: '二' }));
  assert.equal(store.delete('main').configRevision, 2);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).retired, { main: 2 });
  assert.equal(store.save(base({ id: 'other' })).configRevision, 1);
  assert.throws(() => store.save(base({ name: '旧卡' }), { expectedRevision: 1, apiKeyAction: 'set', apiKey: 'old' }), error => error.status === 409);
  const rebuilt = store.save(base({ id: 'MAIN2' }));
  assert.equal(rebuilt.configRevision, 1);
  assert.equal(store.save(base({ name: '新' }), { createOnly: true, apiKeyAction: 'set', apiKey: 'two' }).configRevision, 3);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).retired, undefined);   // 水位随重建清掉，文件保持整洁
  assert.throws(() => store.save(base({ name: '旧卡' }), { expectedRevision: 1, apiKeyAction: 'set', apiKey: 'old' }), error => error.status === 409);
  assert.deepEqual([store.toPublicRecord('main').name, store.readSecret('main')], ['新', 'two']);
  // 重启：删除后水位随文件保留，重建继续往上
  assert.equal(store.delete('main').configRevision, 3);
  store = new SourceStore(dir);
  store.load();
  assert.equal(store.save(base(), { createOnly: true }).configRevision, 4);
  store.delete('main');
  store = new SourceStore(dir);
  store.load();
  assert.equal(store.save(base({ id: 'Main' })).configRevision, 5);   // 大小写不同的写法共用一个水位
});

test('SourceStore：版本号到安全整数上限时拒绝保存，不写 Key 也不落盘', t => {
  const dir = tempDir(t), file = join(dir, 'sources.json');
  writeFileSync(file, JSON.stringify({ version: 1, sources: {}, retired: { main: Number.MAX_SAFE_INTEGER } }));
  const store = new SourceStore(dir);
  store.load();
  const before = readFileSync(file, 'utf8');
  assert.throws(() => store.save(base(), { apiKeyAction: 'set', apiKey: 'one' }), error => error instanceof TypeError && /版本号已达上限/.test(error.message));
  assert.deepEqual([readFileSync(file, 'utf8'), existsSync(join(dir, 'source-secrets')), store.has('main')], [before, false, false]);
});

test('SourceStore.load：retired 向后兼容，非法键与非正整数被忽略；水位写不进盘时内存不变', t => {
  const dir = tempDir(t), file = join(dir, 'sources.json');
  writeFileSync(file, JSON.stringify({ version: 1, sources: {}, retired: { gone: 4, Bad: 2, 'a b': 3, zero: 0, frac: 1.5, text: '2', nil: null } }));
  const store = new SourceStore(dir);
  store.load();
  assert.deepEqual([...store.retired], [['gone', 4]]);
  assert.equal(store.save(base({ id: 'gone' })).configRevision, 5);
  const legacy = tempDir(t);
  writeFileSync(join(legacy, 'sources.json'), JSON.stringify({ version: 1, sources: {} }));
  const old = new SourceStore(legacy);
  old.load();
  assert.equal(old.retired.size, 0);
  assert.equal(old.save(base()).configRevision, 1);
  mkdirSync(join(dir, 'sources.json.tmp'));
  assert.throws(() => store.delete('gone'));
  assert.deepEqual([store.has('gone'), [...store.retired]], [true, []]);
});

test('SourceStore：文件系统错误只留错误码，不带路径（写密文、写配置、删密文）', t => {
  const dir = tempDir(t), store = new SourceStore(dir), secrets = join(dir, 'source-secrets');
  store.save(base(), { apiKeyAction: 'set', apiKey: 'one' });
  const messageOf = work => { try { work(); } catch (error) { return error.message; } assert.fail('应当抛出'); };
  mkdirSync(join(secrets, 'main.key.tmp'));
  assert.equal(messageOf(() => store.save(base(), { apiKeyAction: 'set', apiKey: 'two' })), '写入本地 API Key 失败（EISDIR）');
  rmSync(join(secrets, 'main.key.tmp'), { recursive: true });
  mkdirSync(join(dir, 'sources.json.tmp'));
  assert.equal(messageOf(() => store.save(base({ name: 'x' }))), '写入本地来源配置失败（EISDIR）');
  rmSync(join(dir, 'sources.json.tmp'), { recursive: true });
  rmSync(join(secrets, 'main.key'));
  mkdirSync(join(secrets, 'main.key', 'x'), { recursive: true });
  const message = messageOf(() => store.delete('main'));
  assert.match(message, /^删除本地 API Key 失败（[A-Z_]+）$/);
  assert.equal(message.includes(dir), false);
});

// 条件删除：管理页的删除只发 { target: { id, expectedRevision } }，绑定用户确认时看到的配置版本。
const target = (id, expectedRevision) => ({ method: 'POST', body: { target: { id, expectedRevision } } });

test('source-admin 条件删除：确认后同 id 删了又重建、或被更新，旧确认一律 409 且什么也没动；用当前版本才删；旧客户端的 { id } 照旧无条件删', async t => {
  const h = await start(t);
  await save(h, base(), { apiKeyAction: 'set', apiKey: KEY });   // 用户确认时看到的是第 1 版
  const keyFile = join(h.state, 'source-secrets', 'main.key'), NEW = 'sk-NEW-9876543210';
  assert.equal((await h.admin('/sources/delete', { method: 'POST', body: { id: 'main' } })).response.status, 200, '旧客户端 { id }：无条件删');
  const rebuilt = await save(h, base({ name: '重建的' }), { apiKeyAction: 'set', apiKey: NEW });
  assert.equal(rebuilt.configRevision, 2, '重建从已删的最高版本往上续');
  const intact = async (revision, name) => {
    assert.deepEqual((await h.admin('/sources')).body.sources.map(item => [item.id, item.name, item.configRevision, item.keySet]), [['main', name, revision, true]]);
    assert.equal(readFileSync(keyFile, 'utf8'), NEW);
    assert.deepEqual((await h.recordsOf(SOURCE)).map(({ id, spec }) => [id, spec.configRevision]), [[rebuilt.recordId, revision]]);
  };
  const stale = await h.admin('/sources/delete', target('main', 1));
  assert.equal(stale.response.status, 409);
  assert.match(stale.body.error.message, /已不是确认删除时的配置第 1 版/);
  await intact(2, '重建的');
  await save(h, base({ name: '又改了' }));   // 第 3 版
  assert.equal((await h.admin('/sources/delete', target('main', 2))).response.status, 409, '确认后被更新');
  await intact(3, '又改了');
  assert.deepEqual((await h.admin('/sources/delete', target('main', 3))).body, { id: 'main', recordId: rebuilt.recordId, deleted: true });
  assert.deepEqual((await h.admin('/sources')).body.sources, []);
  assert.equal(existsSync(keyFile), false);
  assert.equal((await h.recordsOf(SOURCE)).length, 0);
  assert.equal((await h.admin('/sources/delete', target('main', 3))).response.status, 404);
});

test('source-admin 条件删除：参数严格校验，非法一律 400 且什么也没动', async t => {
  const h = await start(t);
  await save(h, base(), { apiKeyAction: 'set', apiKey: KEY });
  for (const body of [
    { id: 'main', target: { id: 'main', expectedRevision: 1 } },   // 同时带顶层 id
    { target: { id: 'main', expectedRevision: 1 }, force: true },
    { target: null }, { target: [] }, { target: 'main' },
    { target: { id: 'main' } }, { target: { id: 'main', expectedRevision: 0 } }, { target: { id: 'main', expectedRevision: '1' } }, { target: { id: 'main', expectedRevision: 1.5 } },
    { target: { id: 1, expectedRevision: 1 } }, { target: { expectedRevision: 1 } }, { target: { id: 'main', expectedRevision: 1, name: 'x' } },
  ]) assert.equal((await h.admin('/sources/delete', { method: 'POST', body })).response.status, 400, JSON.stringify(body));
  assert.equal((await h.admin('/sources')).body.sources.length, 1);
  assert.equal(readFileSync(join(h.state, 'source-secrets', 'main.key'), 'utf8'), KEY);
  assert.equal((await h.recordsOf(SOURCE)).length, 1);
});

test('SourceService.remove 条件删除在串行区里核对：排队期间版本变了就 409，不撤记录、不动 Key 与配置；版本相符才撤记录再删', async t => {
  const dir = tempDir(t), deletes = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const coda = { replace: async () => [], put: async ref => { await gate; return { id: `rec-${ref.key}` }; }, delete: async ref => { deletes.push(ref.key); } };
  const service = new SourceService(coda, { dir });
  await service.start();
  service.store.save(base(), { apiKeyAction: 'set', apiKey: KEY });   // 第 1 版（直接落盘，不占串行区）
  const busy = service.save(base({ id: 'other' }));                    // 占住串行区：发记录卡在 gate
  const update = service.save(base({ name: '排队中改名' }));            // 排在后面，会把 main 升到第 2 版
  assert.equal(service.list().find(item => item.id === 'main').configRevision, 1, '发删除时还是第 1 版');
  const removing = service.remove('main', { expectedRevision: 1 });
  release();
  await busy;
  assert.equal((await update).configRevision, 2);
  await assert.rejects(removing, error => error.status === 409);
  assert.deepEqual(deletes, [], '没撤记录');
  assert.equal(service.store.readSecret('main'), KEY);
  assert.equal(service.list().find(item => item.id === 'main').name, '排队中改名');
  assert.deepEqual(await service.remove('main', { expectedRevision: 2 }), { id: 'main', recordId: 'rec-main' });
  assert.deepEqual(deletes, ['main']);
  assert.equal(service.store.has('main'), false);
  assert.equal(service.store.readSecret('main'), null);
});
