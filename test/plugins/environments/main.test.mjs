// 环境管理插件：锚点幂等建立，锚点 list、draft、save（新建）与 @2 get、draft、save（修改）、bind、configure、retire、admit，对替身 coda 跑。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { workEnvironmentV2RecordProblem } from '@coda-console/protocol/client/work-environment.mjs';
import * as protocols from '@coda-console/protocol/protocol';
import { ENVIRONMENT_MANAGER_PROTOCOL, WORK_ENVIRONMENT_V2_PROTOCOL } from '@coda-console/protocol/protocol';
import { newAjv } from '@coda-console/protocol/validate';
import { activate, deactivate } from '../../../plugins/environments/main.mjs';

const ENV = 'coda/work-environment@2', MANAGER = 'coda/environment-manager@1';
const MACHINE = '00000000-0000-4000-8000-000000000001';
const MANIFEST = JSON.parse(await readFile(new URL('../../../plugins/environments/package.json', import.meta.url), 'utf8'));
const DEFINITIONS = new Map(Object.values(protocols).filter(item => item?.name && item.permissions).map(item => [item.name, item]));
const OWNER = { source: 'native', principal: { subject: `ed25519:${'a'.repeat(64)}`, owner: true }, device: 'd1' };

// 每次成功调用的结果都按协议定义里该操作的 result 校验。
const ajv = newAjv(), results = new Map();
function shaped(protocol, operation, value) {
  const at = `${protocol.name}/${operation}`;
  if (!results.has(at)) results.set(at, ajv.compile(protocol.operations[operation].result));
  const check = results.get(at);
  assert.ok(check(value), `${at}：${JSON.stringify(check.errors)}`);
  return value;
}

// 替身宿主：记录按「种类 + key」存，ID 由它们派生，修订号是 `<创建序号>:<该条版本>`。
// 读别的种类像宿主一样按清单核权：自己实现的种类直接读，其余须在 uses 里写了该协议一个带读取的权限组。
function host(state, manifest = MANIFEST) {
  const records = new Map(), handlers = new Map(), puts = [];
  let sequence = 0;
  const id = (kind, key) => {
    const hex = createHash('sha256').update(`${kind}\0${key}`).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  };
  const coda = {
    plugin: { id: 'environments', path: '/x', state },
    error: (code, message, more) => Object.assign(new Error(message), { code, ...more }),
    async put({ kind, key }, { spec, status }) {
      puts.push(kind);
      const before = records.get(`${kind}\0${key}`);
      const [created, version] = before ? before.version.split(':') : [++sequence, 0];
      const entry = { owner: MACHINE, location: '书房 Mac', id: id(kind, key), plugin: 'environments', key, local: true,
        spec: structuredClone(spec), status: structuredClone(status ?? before?.status ?? {}), version: `${created}:${Number(version) + 1}` };
      records.set(`${kind}\0${key}`, entry);
      return structuredClone(entry);
    },
    async get(ref) {
      const { kind, id: wanted, ...rest } = ref ?? {};
      if (typeof wanted !== 'string' || !wanted || Object.keys(rest).length)
        throw coda.error('invalid_input', 'get 须为 { kind, id }');
      const readable = manifest.contributes.protocolImplementations.includes(kind)
        || (manifest.uses?.[kind] ?? []).some(group => DEFINITIONS.get(kind)?.permissions[group]?.read === true);
      if (!readable) throw Object.assign(new Error(`插件没有读 ${kind} 的权限`), { code: 'forbidden' });
      return structuredClone([...records.values()].find(entry => entry.id === wanted && entry.id === id(kind, entry.key)) ?? null); },
    async list(kind) { return [...records.entries()].filter(([at]) => at.startsWith(`${kind}\0`)).map(([, entry]) => structuredClone(entry)); },
    handle(kind, operation, handler) {
      handlers.set(`${kind}/${operation}`, handler);
      return { dispose: () => handlers.delete(`${kind}/${operation}`) };
    },
  };
  // 按宿主的样子调：做事操作走 run，带调用方与记录；调用号由 requestId 派生，同号重放由宿主兜底，不会再交到 run。
  const context = (kind, recordId, input, caller) => ({ id: `call:${input.requestId}`, record: { kind, id: recordId }, caller, signal: new AbortController().signal, deadline: null });
  const call = (kind, recordId, operation, input, caller = OWNER) => {
    const handler = handlers.get(`${kind}/${operation}`);
    return (handler.run ?? handler)(input, context(kind, recordId, input, caller));
  };
  // 换代后宿主把上一代没做完的调用交给 resume。
  const resume = (kind, recordId, operation, input, caller = CODA) => {
    const ctx = context(kind, recordId, input, caller);
    return handlers.get(`${kind}/${operation}`).resume({ id: ctx.id, record: ctx.record, op: operation, input, progress: null, canceled: false }, ctx);
  };
  return { coda, records, handlers, puts, call, resume };
}

async function started(t, manifest) {
  const dir = await mkdtemp(join(tmpdir(), 'environments-main-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(deactivate);
  const h = host(dir, manifest);
  await activate(h.coda);
  const anchor = [...h.records.values()].find(entry => entry.key === 'local');
  return { ...h, dir, anchor: anchor.id,
    manager: async (operation, input, caller) => shaped(ENVIRONMENT_MANAGER_PROTOCOL, operation, await h.call(MANAGER, anchor.id, operation, input, caller)),
    environment: async (id, operation, input, caller) => shaped(WORK_ENVIRONMENT_V2_PROTOCOL, operation, await h.call(ENV, id, operation, input, caller)),
    resumed: {
      manager: async (operation, input) => shaped(ENVIRONMENT_MANAGER_PROTOCOL, operation, await h.resume(MANAGER, anchor.id, operation, input)),
      environment: async (id, operation, input) => shaped(WORK_ENVIRONMENT_V2_PROTOCOL, operation, await h.resume(ENV, id, operation, input)),
    } };
}

const free = { name: '空白环境', capabilities: { mode: 'explicit' } };
const preset = {
  name: '评审席', icon: 'star',
  plugins: [{ plugin: 'review', scope: 'machine' }],
  settings: { review: { 'review.mode': 'strict' } },
  slots: [{ id: 'token', plugin: 'review', field: 'review.token', purpose: '评审用的令牌' }],
  role: '只评审，不改代码',
  presets: [
    { presetId: 'reviewer', title: '评审员', summary: '只读评审', role: '仔细看边界' },
    { presetId: 'fixer', title: '修复员' },
  ],
  selectionMode: 'preset', defaultPresetId: 'reviewer',
  local: { presets: [{ presetId: 'reviewer', binding: { agentRef: 'coda://agents/00000000-0000-4000-8000-00000000000a', model: 'm1' } }] },
};

test('启动时按固定 key 建一条锚点，重复启动不建第二条，挂上锚点与 @2 的操作', async t => {
  const h = await started(t);
  deactivate();
  await activate(h.coda);
  const anchors = [...h.records.values()].filter(entry => entry.id === h.anchor);
  assert.equal(anchors.length, 1);
  assert.deepEqual([...h.records.keys()], [`${MANAGER}\0local`]);
  assert.deepEqual([...h.handlers.keys()].sort(), [...['list', 'draft', 'save', 'migrate'].map(name => `${MANAGER}/${name}`),
    ...['get', 'draft', 'save', 'bind', 'configure', 'retire', 'admit'].map(name => `${ENV}/${name}`)].sort());
  for (const [kind, names] of [[MANAGER, ['draft', 'save', 'migrate']], [ENV, ['draft', 'save', 'bind', 'configure', 'retire']]]) {
    for (const name of names) assert.deepEqual(Object.keys(h.handlers.get(`${kind}/${name}`)).sort(), ['resume', 'run']);
  }
  assert.equal(typeof h.handlers.get(`${ENV}/admit`), 'function');
});

test('锚点 save 新建、@2 save 修改都成功，结果是管理态', async t => {
  const h = await started(t);
  const created = await h.manager('save', { requestId: 'r1', expectedRevision: null, spec: free });
  assert.equal(created.projection, 'manage');
  assert.equal(created.status.state, 'active');
  assert.equal(created.status.setup, 'ready');
  assert.deepEqual(created.spec.local.approved, { plugins: [], grants: [], slots: [] });
  const stored = h.records.get(`${ENV}\0${[...h.records.values()].find(entry => entry.id === created.record.id).key}`);
  assert.match(stored.key, /^env:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.equal(workEnvironmentV2RecordProblem(stored, { holder: MACHINE }), null);

  const saved = await h.environment(created.record.id, 'save', { requestId: 'r2', expectedRevision: created.revision, spec: { ...free, name: '改过的名字' } });
  assert.equal(saved.spec.name, '改过的名字');
  assert.notEqual(saved.revision, created.revision);
  assert.deepEqual(saved.record, created.record);
});

test('起草不改记录，草稿按 draftId 加 digest 保存；摘要不符被拒', async t => {
  const h = await started(t);
  const draft = await h.manager('draft', { requestId: 'd1', spec: free });
  assert.match(draft.digest, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(draft.changes, [{ path: 'capabilities', change: 'added' }, { path: 'local', change: 'added' }, { path: 'name', change: 'added' }]);
  assert.equal(h.records.size, 1);
  await assert.rejects(h.manager('save', { requestId: 's0', expectedRevision: null, draftId: draft.draftId, digest: `sha256:${'0'.repeat(64)}` }), { code: 'conflict' });
  const created = await h.manager('save', { requestId: 's1', expectedRevision: null, draftId: draft.draftId, digest: draft.digest });
  assert.equal(created.spec.name, free.name);

  const before = structuredClone(h.records);
  const change = await h.environment(created.record.id, 'draft', { requestId: 'd2', base: created.revision, spec: { ...free, role: '新角色' } });
  assert.deepEqual(change.changes, [{ path: 'role', change: 'added' }]);
  assert.deepEqual(h.records, before);
  const saved = await h.environment(created.record.id, 'save', { requestId: 's2', expectedRevision: created.revision, draftId: change.draftId, digest: change.digest });
  assert.equal(saved.spec.role, '新角色');
  const kept = JSON.parse(await readFile(join(h.dir, 'environments.json'), 'utf8'));
  assert.deepEqual(kept, { drafts: {} });
});

test('R1 起草的草稿在 R2 时采用被拒，草稿留着，要按新修订重新起草', async t => {
  const h = await started(t);
  const created = await h.manager('save', { requestId: 's1', expectedRevision: null, spec: free });
  const stale = await h.environment(created.record.id, 'draft', { requestId: 'd1', base: created.revision, spec: { ...free, role: '旧草稿' } });
  const moved = await h.environment(created.record.id, 'save', { requestId: 's2', expectedRevision: created.revision, spec: { ...free, name: '别人改的' } });
  const writes = h.puts.length;
  await assert.rejects(h.environment(created.record.id, 'save', { requestId: 's3', expectedRevision: moved.revision, draftId: stale.draftId, digest: stale.digest }),
    { code: 'revision_conflict' });
  assert.equal(h.puts.length, writes);
  const kept = JSON.parse(await readFile(join(h.dir, 'environments.json'), 'utf8'));
  assert.deepEqual(Object.keys(kept.drafts), [stale.draftId]);
  const fresh = await h.environment(created.record.id, 'draft', { requestId: 'd2', base: moved.revision, spec: { ...free, role: '新草稿' } });
  assert.equal((await h.environment(created.record.id, 'save', { requestId: 's4', expectedRevision: moved.revision, draftId: fresh.draftId, digest: fresh.digest })).spec.role, '新草稿');
});

test('expectedRevision 与当前修订不符被拒，记录不变', async t => {
  const h = await started(t);
  const created = await h.manager('save', { requestId: 'r1', expectedRevision: null, spec: free });
  await h.environment(created.record.id, 'save', { requestId: 'r2', expectedRevision: created.revision, spec: { ...free, name: '甲' } });
  const writes = h.puts.length;
  await assert.rejects(h.environment(created.record.id, 'save', { requestId: 'r3', expectedRevision: created.revision, spec: { ...free, name: '乙' } }), { code: 'revision_conflict' });
  await assert.rejects(h.environment(created.record.id, 'draft', { requestId: 'r4', base: created.revision, spec: free }), { code: 'revision_conflict' });
  assert.equal(h.puts.length, writes);
  assert.equal((await h.environment(created.record.id, 'get', { projection: 'manage' })).spec.name, '甲');
});

test('续做：写入已生效就回同样的结果，没生效或说不清就照实拒绝；插件不落盘请求原文', async t => {
  const h = await started(t);
  const input = { requestId: 'r1', expectedRevision: null, spec: free };
  await assert.rejects(h.resumed.manager('save', input), { code: 'invalid_state', effects: 'none' });
  const created = await h.manager('save', input);
  assert.deepEqual(await h.resumed.manager('save', input), created);

  const draft = await h.manager('draft', { requestId: 'd1', spec: { ...free, name: '草稿' } });
  assert.deepEqual(await h.resumed.manager('draft', { requestId: 'd1', spec: { ...free, name: '草稿' } }), draft);
  await assert.rejects(h.resumed.manager('draft', { requestId: 'd9', spec: free }), { code: 'invalid_state', effects: 'none' });
  const adopted = { requestId: 'r2', expectedRevision: null, draftId: draft.draftId, digest: draft.digest };
  const fromDraft = await h.manager('save', adopted);
  // 草稿用过已删，续做按草稿摘要找回写下的那条。
  assert.deepEqual(await h.resumed.manager('save', adopted), fromDraft);

  const edit = { requestId: 'r3', expectedRevision: created.revision, spec: { ...free, name: '甲' } };
  await assert.rejects(h.resumed.environment(created.record.id, 'save', edit), { code: 'invalid_state', effects: 'none' });
  const saved = await h.environment(created.record.id, 'save', edit);
  assert.deepEqual(await h.resumed.environment(created.record.id, 'save', edit), saved);
  await h.environment(created.record.id, 'save', { requestId: 'r4', expectedRevision: saved.revision, spec: { ...free, name: '乙' } });
  await assert.rejects(h.resumed.environment(created.record.id, 'save', edit), { code: 'conflict', effects: 'unknown' });

  const kept = await readFile(join(h.dir, 'environments.json'), 'utf8');
  assert.doesNotMatch(kept, /requestId|"r[0-9]"|"d[0-9]"/);
});

test('带密文值被拒：密文槽位的键写进设置、密文槽位被绑定', async t => {
  const h = await started(t);
  const leaked = { ...preset, settings: { review: { 'review.mode': 'strict', 'review.token': 'sk-secret' } } };
  await assert.rejects(h.manager('save', { requestId: 'r1', expectedRevision: null, spec: leaked }), { code: 'invalid_input', message: /密文/ });
  const bound = { ...preset, local: { ...preset.local, slots: [{ slot: 'token', value: 'sk-secret' }] } };
  await assert.rejects(h.manager('save', { requestId: 'r2', expectedRevision: null, spec: bound }), { code: 'invalid_input', message: /密文/ });
  await assert.rejects(h.manager('draft', { requestId: 'r3', spec: leaked }), { code: 'invalid_input' });
  const created = await h.manager('save', { requestId: 'r4', expectedRevision: null, spec: free });
  await assert.rejects(h.environment(created.record.id, 'save', { requestId: 'r5', expectedRevision: created.revision, spec: leaked }), { code: 'invalid_input' });
  assert.equal([...h.records.keys()].filter(key => key.startsWith(ENV)).length, 1);
  assert.doesNotMatch(await readFile(join(h.dir, 'environments.json'), 'utf8').catch(() => ''), /sk-secret/);
});

test('非原生或非机主的写入被拒，读照常', async t => {
  const h = await started(t);
  const created = await h.manager('save', { requestId: 'r0', expectedRevision: null, spec: free });
  const others = [
    { source: 'page', principal: OWNER.principal, plugin: 'environments' },
    { plugin: 'space-butler' },
    { parent: { kind: 'thread', id: 't1' }, principal: OWNER.principal },
    { source: 'native', principal: { ...OWNER.principal, owner: false } },
    null,
  ];
  for (const caller of others) {
    await assert.rejects(h.manager('save', { requestId: 'r1', expectedRevision: null, spec: free }, caller), { code: 'forbidden' });
    await assert.rejects(h.manager('draft', { requestId: 'r2', spec: free }, caller), { code: 'forbidden' });
    await assert.rejects(h.environment(created.record.id, 'save', { requestId: 'r3', expectedRevision: created.revision, spec: free }, caller), { code: 'forbidden' });
    await assert.rejects(h.environment(created.record.id, 'draft', { requestId: 'r4', base: created.revision, spec: free }, caller), { code: 'forbidden' });
  }
  assert.equal([...h.records.keys()].filter(key => key.startsWith(ENV)).length, 1);
  assert.equal((await h.environment(created.record.id, 'get', { projection: 'use' }, others[1])).spec.name, free.name);
});

test('use 投影：预设环境只给席位摘要，defaultPresetId 指向返回的席位之一；无预设环境不含本机部分', async t => {
  const h = await started(t);
  const created = await h.manager('save', { requestId: 'r1', expectedRevision: null, spec: preset });
  const use = await h.environment(created.record.id, 'get', { projection: 'use' });
  assert.deepEqual(Object.keys(use).sort(), ['defaultPresetId', 'icon', 'name', 'presets', 'projection', 'record', 'revision', 'selectionMode', 'setup', 'state']);
  assert.equal(use.spec, undefined);
  assert.ok(use.presets.some(seat => seat.presetId === use.defaultPresetId));
  // 席位只有摘要：没有角色、Agent 限定与本机执行绑定。
  for (const seat of use.presets) assert.deepEqual(Object.keys(seat).filter(name => !['presetId', 'title', 'icon', 'summary', 'available', 'reason'].includes(name)), []);
  assert.doesNotMatch(JSON.stringify(use), /仔细看边界|coda:\/\/agents|只评审/);
  // 绑了执行的席位可用，没绑的配置不齐；密文槽位不影响。
  assert.deepEqual(use.presets, [
    { presetId: 'reviewer', title: '评审员', summary: '只读评审', available: true },
    { presetId: 'fixer', title: '修复员', available: false, reason: 'setup-incomplete' },
  ]);

  const plain = await h.manager('save', { requestId: 'r2', expectedRevision: null, spec: { ...free, role: '角色' } });
  const used = await h.environment(plain.record.id, 'get', { projection: 'use' });
  assert.equal(used.spec.local, undefined);
  assert.equal(used.spec.role, '角色');

  const listed = await h.manager('list', { projection: 'use' });
  assert.deepEqual(listed.environments.find(item => item.record.id === created.record.id).presets, use.presets);
  assert.equal(listed.environments.find(item => item.record.id === plain.record.id).presets, undefined);
  assert.equal((await h.manager('list', { projection: 'manage' })).environments.find(item => item.record.id === created.record.id).presets, undefined);

  // 不合规的记录不派生 use 投影。
  h.records.get(`${ENV}\0${(await h.coda.get(created.record)).key}`).spec.defaultPresetId = 'nobody';
  await assert.rejects(h.environment(created.record.id, 'get', { projection: 'use' }), { code: 'invalid_state' });
  assert.equal((await h.manager('list', { projection: 'use' })).environments.some(item => item.record.id === created.record.id), false);
});

test('manage 投影给全量定义、本机部分与配置缺口，密文只给已设标志', async t => {
  const h = await started(t);
  const created = await h.manager('save', { requestId: 'r1', expectedRevision: null, spec: preset });
  const manage = await h.environment(created.record.id, 'get', { projection: 'manage' });
  assert.deepEqual(manage.spec.local.presets, preset.local.presets);
  assert.deepEqual(manage.secrets, [{ slot: 'token', set: false }]);
  assert.deepEqual(manage.gaps, [{ kind: 'preset', id: 'fixer' }]);
  assert.equal(manage.status.setup, 'incomplete');
  assert.deepEqual(manage.spec.slots, preset.slots);
  assert.equal(Object.hasOwn(manage.spec.settings.review, 'review.token'), false);
});

test('密文槽位不算配置缺口：只有密文槽位的环境 setup 为 ready，secrets 照列槽位', async t => {
  const h = await started(t);
  const { presets, selectionMode, defaultPresetId, local, ...secretOnly } = preset;
  const created = await h.manager('save', { requestId: 'r1', expectedRevision: null, spec: secretOnly });
  assert.equal(created.status.setup, 'ready');
  assert.deepEqual(created.gaps, []);
  assert.deepEqual(created.secrets, [{ slot: 'token', set: false }]);
  assert.equal((await h.manager('list', { projection: 'manage' })).environments[0].setup, 'ready');
});

test('畸形 spec 先按协议形状拒绝为 invalid_input，不抛别的异常', async t => {
  const h = await started(t);
  const created = await h.manager('save', { requestId: 'r0', expectedRevision: null, spec: free });
  const malformed = [
    [{ ...free, plugins: {} }, /plugins/],
    [{ ...free, slots: [{ id: 'repo', kind: 'github/repo@1' }] }, /operations/],
  ];
  for (const [spec, message] of malformed) {
    await assert.rejects(h.manager('save', { requestId: 'r1', expectedRevision: null, spec }), { code: 'invalid_input', message });
    await assert.rejects(h.manager('draft', { requestId: 'r2', spec }), { code: 'invalid_input', message });
    await assert.rejects(h.environment(created.record.id, 'save', { requestId: 'r3', expectedRevision: created.revision, spec }), { code: 'invalid_input', message });
    await assert.rejects(h.environment(created.record.id, 'draft', { requestId: 'r4', base: created.revision, spec }), { code: 'invalid_input', message });
  }
  assert.equal([...h.records.keys()].filter(key => key.startsWith(ENV)).length, 1);
});

test('list 按 fileSource 过滤', async t => {
  const h = await started(t);
  await h.manager('save', { requestId: 'r1', expectedRevision: null, spec: free });
  await h.manager('save', { requestId: 'r2', expectedRevision: null, spec: { ...free, name: '目录甲', fileSource: { kind: 'directory', project: 'p1' } } });
  await h.manager('save', { requestId: 'r3', expectedRevision: null, spec: { ...free, name: '组合', fileSource: { kind: 'composition', project: 'p2' } } });
  const names = async fileSource => (await h.manager('list', { projection: 'manage', ...(fileSource ? { fileSource } : {}) })).environments.map(item => item.name).sort();
  assert.deepEqual(await names(), ['目录甲', '空白环境', '组合']);
  assert.deepEqual(await names({ kind: 'none' }), ['空白环境']);
  assert.deepEqual(await names({ kind: 'directory' }), ['目录甲']);
  assert.deepEqual(await names({ kind: 'directory', project: 'p2' }), []);
  assert.deepEqual(await names({ kind: 'composition', project: 'p2' }), ['组合']);
  const [item] = (await h.manager('list', { projection: 'manage', fileSource: { kind: 'directory' } })).environments;
  assert.deepEqual(Object.keys(item).sort(), ['fileSource', 'name', 'record', 'revision', 'setup', 'state']);
  assert.match(item.revision, /^[0-9]+:[0-9]+$/);
});

// —— bind、configure、retire、admit ——

const CODA = { machine: MACHINE };
const OTHER = '00000000-0000-4000-8000-000000000002';
const REPO = '22222222-2222-4222-8222-222222222222';
const AGENT = 'coda://agents/00000000-0000-4000-8000-00000000000a';
const RUNTIME = 'coda/agent-runtime@1';
// 三类槽位都有的无预设环境：记录槽位 repo、设置槽位 endpoint、密文槽位 token。
const slotted = {
  name: '槽位环境',
  plugins: [{ plugin: 'review', scope: 'machine' }],
  capabilities: { mode: 'explicit', allowedOperations: [{ protocol: 'github/issue@1', operation: 'read', recordId: '33333333-3333-4333-8333-333333333333' }] },
  settings: { review: { 'review.mode': 'strict' } },
  slots: [
    { id: 'repo', kind: 'github/repo@1', operations: ['read', 'comment'] },
    { id: 'endpoint', plugin: 'review', setting: 'review.endpoint' },
    { id: 'token', plugin: 'review', field: 'review.token', purpose: '评审用的令牌' },
  ],
};
const admitInput = (more = {}) => ({ requestId: 'a1', entry: 'first', session: 's1', participant: { agentRef: AGENT }, principal: { kind: 'owner' }, ...more });

test('bind：密文槽位、别台的记录、不存在的席位与修订冲突都被拒，记录不变', async t => {
  const h = await started(t);
  const created = await h.manager('save', { requestId: 'r1', expectedRevision: null, spec: slotted });
  const seated = await h.manager('save', { requestId: 'r2', expectedRevision: null, spec: preset });
  const writes = h.puts.length, bind = (id, input, caller) => h.environment(id, 'bind', { requestId: 'b', ...input }, caller);
  const at = { expectedRevision: created.revision };
  await assert.rejects(bind(created.record.id, { ...at, slots: [{ slot: 'token', value: 'sk-secret' }] }), { code: 'invalid_input', message: /密文槽位 token 不能绑定/ });
  await assert.rejects(bind(created.record.id, { ...at, slots: [{ slot: 'token', value: null }] }), { code: 'invalid_input', message: /密文槽位 token 不能绑定/ });
  await assert.rejects(bind(created.record.id, { ...at, slots: [{ slot: 'repo', record: { recordId: REPO, holder: OTHER } }] }),
    { code: 'invalid_input', message: /本机持有/ });
  await assert.rejects(bind(created.record.id, { ...at, slots: [{ slot: 'repo', value: 'x' }] }), { code: 'invalid_input', message: /类型不符/ });
  await assert.rejects(bind(created.record.id, { ...at, slots: [{ slot: 'nothing', value: 'x' }] }), { code: 'invalid_input', message: /不存在/ });
  await assert.rejects(bind(seated.record.id, { expectedRevision: seated.revision, presets: [{ presetId: 'ghost', binding: { agentRef: AGENT } }] }),
    { code: 'invalid_input', message: /席位 ghost 不存在/ });
  await assert.rejects(bind(created.record.id, { expectedRevision: '1:999', slots: [{ slot: 'endpoint', value: 'https://x' }] }), { code: 'revision_conflict' });
  await assert.rejects(bind(created.record.id, { ...at, slots: [{ slot: 'endpoint', value: 'https://x' }] }, { ...OWNER, source: 'page' }), { code: 'forbidden' });
  assert.equal(h.puts.length, writes);
  assert.doesNotMatch(JSON.stringify([...h.records.values()]), /sk-secret/);
});

test('bind 成功：记录槽位物化进 allowedOperations，设置槽位与席位绑定写进本机部分，解绑只撤派生的授权', async t => {
  const h = await started(t);
  const created = await h.manager('save', { requestId: 'r1', expectedRevision: null, spec: slotted });
  assert.deepEqual(created.gaps, [{ kind: 'slot', id: 'repo' }, { kind: 'slot', id: 'endpoint' }]);
  const bound = await h.environment(created.record.id, 'bind', { requestId: 'b1', expectedRevision: created.revision,
    slots: [{ slot: 'repo', record: { recordId: REPO, holder: MACHINE } }, { slot: 'endpoint', value: 'https://review.example' }] });
  assert.notEqual(bound.revision, created.revision);
  const manage = await h.environment(created.record.id, 'get', { projection: 'manage' });
  assert.equal(manage.revision, bound.revision);
  assert.equal(manage.status.setup, 'ready');
  assert.deepEqual(manage.gaps, []);
  assert.deepEqual(manage.spec.local.slots, [{ slot: 'repo', record: { recordId: REPO, holder: MACHINE } }, { slot: 'endpoint', value: 'https://review.example' }]);
  assert.deepEqual(manage.spec.capabilities.allowedOperations, [...slotted.capabilities.allowedOperations,
    { protocol: 'github/repo@1', operation: 'read', recordId: REPO }, { protocol: 'github/repo@1', operation: 'comment', recordId: REPO }]);
  assert.equal(workEnvironmentV2RecordProblem((await h.coda.get(created.record)), { holder: MACHINE }), null);

  // 手写授权与槽位派生的重合被拒。
  const clash = await h.environment(created.record.id, 'save', { requestId: 's1', expectedRevision: bound.revision, spec: { ...manage.spec,
    capabilities: { ...manage.spec.capabilities, allowedOperations: [...slotted.capabilities.allowedOperations, { protocol: 'github/repo@1', operation: 'read', recordId: '44444444-4444-4444-8444-444444444444' }] },
    local: { ...manage.spec.local, slots: [{ slot: 'endpoint', value: 'https://review.example' }] } } });
  await assert.rejects(h.environment(created.record.id, 'bind', { requestId: 'b2', expectedRevision: clash.revision,
    slots: [{ slot: 'repo', record: { recordId: '44444444-4444-4444-8444-444444444444' } }] }), { code: 'invalid_input', message: /重合/ });

  const fresh = await h.environment(created.record.id, 'bind', { requestId: 'b3', expectedRevision: clash.revision, slots: [{ slot: 'repo', record: { recordId: REPO } }] });
  const unbound = await h.environment(created.record.id, 'bind', { requestId: 'b4', expectedRevision: fresh.revision, slots: [{ slot: 'repo', record: null }] });
  const after = await h.environment(created.record.id, 'get', { projection: 'manage' });
  assert.equal(after.revision, unbound.revision);
  assert.deepEqual(after.spec.capabilities.allowedOperations, clash.spec.capabilities.allowedOperations);
  assert.deepEqual(after.gaps, [{ kind: 'slot', id: 'repo' }]);

  const seated = await h.manager('save', { requestId: 'r2', expectedRevision: null, spec: preset });
  await h.environment(seated.record.id, 'bind', { requestId: 'b5', expectedRevision: seated.revision,
    presets: [{ presetId: 'fixer', binding: { agentRef: AGENT, effort: 'high' } }, { presetId: 'reviewer', binding: null }] });
  assert.deepEqual((await h.environment(seated.record.id, 'get', { projection: 'manage' })).spec.local.presets, [{ presetId: 'fixer', binding: { agentRef: AGENT, effort: 'high' } }]);
});

test('configure：active 与 disabled 往返；retire 之后 save、bind、configure、draft、retire 都被拒，记录还在', async t => {
  const h = await started(t);
  const created = await h.manager('save', { requestId: 'r1', expectedRevision: null, spec: slotted });
  const off = await h.environment(created.record.id, 'configure', { requestId: 'c1', expectedRevision: created.revision, state: 'disabled' });
  assert.equal(off.state, 'disabled');
  assert.equal((await h.environment(created.record.id, 'get', { projection: 'manage' })).status.state, 'disabled');
  await assert.rejects(h.environment(created.record.id, 'configure', { requestId: 'c2', expectedRevision: created.revision, state: 'active' }), { code: 'revision_conflict' });
  const on = await h.environment(created.record.id, 'configure', { requestId: 'c3', expectedRevision: off.revision, state: 'active' });
  assert.deepEqual(on, { revision: on.revision, state: 'active' });
  const manage = await h.environment(created.record.id, 'get', { projection: 'manage' });
  assert.equal(manage.status.state, 'active');
  assert.deepEqual(manage.spec, created.spec);

  const retired = await h.environment(created.record.id, 'retire', { requestId: 'x1', expectedRevision: on.revision });
  assert.equal(retired.state, 'retired');
  const writes = h.puts.length, at = { expectedRevision: retired.revision };
  await assert.rejects(h.environment(created.record.id, 'save', { requestId: 'x2', ...at, spec: slotted }), { code: 'invalid_state', message: /退役/ });
  await assert.rejects(h.environment(created.record.id, 'bind', { requestId: 'x3', ...at, slots: [{ slot: 'endpoint', value: 'https://x' }] }), { code: 'invalid_state', message: /退役/ });
  await assert.rejects(h.environment(created.record.id, 'configure', { requestId: 'x4', ...at, state: 'active' }), { code: 'invalid_state', message: /退役/ });
  await assert.rejects(h.environment(created.record.id, 'configure', { requestId: 'x5', ...at, state: 'disabled' }), { code: 'invalid_state', message: /退役/ });
  await assert.rejects(h.environment(created.record.id, 'draft', { requestId: 'x6', base: retired.revision, spec: slotted }), { code: 'invalid_state', message: /退役/ });
  await assert.rejects(h.environment(created.record.id, 'retire', { requestId: 'x7', ...at }), { code: 'invalid_state', message: /退役/ });
  assert.equal(h.puts.length, writes);
  const kept = await h.environment(created.record.id, 'get', { projection: 'manage' });
  assert.equal(kept.status.state, 'retired');
  assert.deepEqual(kept.spec, created.spec);
});

test('bind、configure、retire 只认原生机主；续做按当前记录判断是否已生效', async t => {
  const h = await started(t);
  const created = await h.manager('save', { requestId: 'r1', expectedRevision: null, spec: slotted });
  for (const caller of [{ plugin: 'space-butler' }, { ...OWNER, source: 'page' }, CODA, null]) {
    await assert.rejects(h.environment(created.record.id, 'configure', { requestId: 'c0', expectedRevision: created.revision, state: 'disabled' }, caller), { code: 'forbidden' });
    await assert.rejects(h.environment(created.record.id, 'retire', { requestId: 'x0', expectedRevision: created.revision }, caller), { code: 'forbidden' });
  }
  const bind = { requestId: 'b1', expectedRevision: created.revision, slots: [{ slot: 'endpoint', value: 'https://x' }] };
  await assert.rejects(h.resumed.environment(created.record.id, 'bind', bind), { code: 'invalid_state', effects: 'none' });
  const bound = await h.environment(created.record.id, 'bind', bind);
  assert.deepEqual(await h.resumed.environment(created.record.id, 'bind', bind), bound);
  const moved = await h.environment(created.record.id, 'bind', { requestId: 'b2', expectedRevision: bound.revision, slots: [{ slot: 'endpoint', value: 'https://y' }] });
  await assert.rejects(h.resumed.environment(created.record.id, 'bind', bind), { code: 'conflict', effects: 'unknown' });

  const off = { requestId: 'c1', expectedRevision: moved.revision, state: 'disabled' };
  await assert.rejects(h.resumed.environment(created.record.id, 'configure', off), { code: 'invalid_state', effects: 'none' });
  const disabled = await h.environment(created.record.id, 'configure', off);
  assert.deepEqual(await h.resumed.environment(created.record.id, 'configure', off), disabled);

  const retire = { requestId: 'x1', expectedRevision: disabled.revision };
  const retired = await h.environment(created.record.id, 'retire', retire);
  assert.deepEqual(await h.resumed.environment(created.record.id, 'retire', retire), retired);
});

test('admit allow：有效定义合协议 schema，含席位执行绑定、合并的角色与下限，不含密文、槽位与本机部分', async t => {
  const h = await started(t);
  const runtime = await h.coda.put({ kind: RUNTIME, key: 'rt' }, { spec: { agent: 'claude',
    capabilities: { isolation: 'os-sandbox', mcpReload: 'dynamic', systemPrompt: true, modalities: { imageInput: true, imageToolResult: false }, residualMetaTools: [] } } });
  const spec = { ...preset, plugins: [...preset.plugins, { plugin: 'notes', scope: 'machine' }], settings: { ...preset.settings, notes: { 'notes.mode': 'on' } },
    requires: { mcpReload: 'cold-reload' }, harness: { minimumIsolation: 'app-sealed' }, instructions: [{ kind: 'text', text: '先读 README' }],
    presets: [{ ...preset.presets[0], requires: { isolation: 'os-sandbox', systemPrompt: true }, agent: { implementations: ['claude'] }, tools: { plugins: ['review'] } }, preset.presets[1]] };
  const created = await h.manager('save', { requestId: 'r1', expectedRevision: null, spec });
  const participant = { agentRef: AGENT, runtime: { kind: RUNTIME, holder: MACHINE, id: runtime.id } };
  const allowed = await h.environment(created.record.id, 'admit', admitInput({ participant }), CODA);
  assert.deepEqual(allowed, { decision: 'allow', revision: created.revision, effective: {
    plugins: [{ plugin: 'review', scope: 'machine' }],
    harness: { minimumIsolation: 'app-sealed' },
    requires: { isolation: 'os-sandbox', mcpReload: 'cold-reload', systemPrompt: true },
    settings: { review: { 'review.mode': 'strict' } },
    role: '只评审，不改代码\n\n仔细看边界',
    instructions: [{ kind: 'text', text: '先读 README' }],
    binding: { agentRef: AGENT, model: 'm1' },
  } });
  assert.doesNotMatch(JSON.stringify(allowed), /review\.token|评审用的令牌|"slots"|"local"|approved/);
  // 点名默认席位与不点名一样；记录没被写。
  assert.deepEqual(await h.environment(created.record.id, 'admit', admitInput({ participant, preset: 'reviewer', entry: 'continue' }), CODA), allowed);
  assert.equal((await h.coda.get(created.record)).version, created.revision);

  // 无预设环境：设置槽位的本机取值并进设置，槽位派生的授权留在能力里。
  const plain = await h.manager('save', { requestId: 'r2', expectedRevision: null, spec: slotted });
  const bound = await h.environment(plain.record.id, 'bind', { requestId: 'b1', expectedRevision: plain.revision,
    slots: [{ slot: 'repo', record: { recordId: REPO } }, { slot: 'endpoint', value: 'https://review.example' }] });
  const free = await h.environment(plain.record.id, 'admit', admitInput(), CODA);
  assert.equal(free.decision, 'allow');
  assert.equal(free.revision, bound.revision);
  assert.deepEqual(free.effective.settings, { review: { 'review.mode': 'strict', 'review.endpoint': 'https://review.example' } });
  assert.equal(free.effective.capabilities.allowedOperations.length, 3);
  assert.equal(free.effective.binding, undefined);
  assert.doesNotMatch(JSON.stringify(free), /review\.token|评审用的令牌/);
});

test('admit deny：retired、disabled、setup-incomplete、not-permitted、invalid 各一例', async t => {
  const h = await started(t);
  const admit = (id, more) => h.environment(id, 'admit', admitInput(more), CODA);
  const seated = await h.manager('save', { requestId: 'r1', expectedRevision: null, spec: preset });
  assert.equal((await admit(seated.record.id)).decision, 'allow');

  // setup-incomplete：席位没绑执行；或无预设环境有没绑的槽位。
  assert.deepEqual(await admit(seated.record.id, { preset: 'fixer' }), { decision: 'deny', reason: 'setup-incomplete' });
  const plain = await h.manager('save', { requestId: 'r2', expectedRevision: null, spec: slotted });
  assert.deepEqual(await admit(plain.record.id), { decision: 'deny', reason: 'setup-incomplete' });

  // not-permitted：不是席位绑定的 Agent、席位不存在、无预设环境点了席位、不满足下限或实现限定。
  assert.deepEqual(await admit(seated.record.id, { participant: { agentRef: 'coda://agents/00000000-0000-4000-8000-00000000000b' } }), { decision: 'deny', reason: 'not-permitted' });
  assert.deepEqual(await admit(seated.record.id, { preset: 'ghost' }), { decision: 'deny', reason: 'not-permitted' });
  const open = await h.manager('save', { requestId: 'r3', expectedRevision: null, spec: { ...free, requires: { isolation: 'os-sandbox' } } });
  assert.deepEqual(await admit(open.record.id, { preset: 'reviewer' }), { decision: 'deny', reason: 'not-permitted' });
  assert.deepEqual(await admit(open.record.id), { decision: 'deny', reason: 'not-permitted' });
  const weak = await h.coda.put({ kind: RUNTIME, key: 'weak' }, { spec: { agent: 'codex',
    capabilities: { isolation: 'app-sealed', mcpReload: 'dynamic', systemPrompt: true, modalities: { imageInput: true, imageToolResult: true }, residualMetaTools: [] } } });
  const strong = await h.coda.put({ kind: RUNTIME, key: 'strong' }, { spec: { agent: 'codex',
    capabilities: { isolation: 'os-sandbox', mcpReload: 'session-locked', systemPrompt: false, modalities: { imageInput: false, imageToolResult: false }, residualMetaTools: [] } } });
  const on = record => ({ participant: { agentRef: AGENT, runtime: { kind: RUNTIME, holder: MACHINE, id: record.id } } });
  assert.deepEqual(await admit(open.record.id, on(weak)), { decision: 'deny', reason: 'not-permitted' });
  assert.equal((await admit(open.record.id, on(strong))).decision, 'allow');
  const limited = await h.manager('save', { requestId: 'r4', expectedRevision: null,
    spec: { ...preset, presets: [{ ...preset.presets[0], agent: { implementations: ['claude'] } }, preset.presets[1]] } });
  assert.deepEqual(await admit(limited.record.id, on(strong)), { decision: 'deny', reason: 'not-permitted' });

  // disabled 与 retired 按记录状态。
  const off = await h.environment(seated.record.id, 'configure', { requestId: 'c1', expectedRevision: seated.revision, state: 'disabled' });
  assert.deepEqual(await admit(seated.record.id), { decision: 'deny', reason: 'disabled' });
  const on2 = await h.environment(seated.record.id, 'configure', { requestId: 'c2', expectedRevision: off.revision, state: 'active' });
  assert.equal((await admit(seated.record.id)).decision, 'allow');
  await h.environment(seated.record.id, 'retire', { requestId: 'x1', expectedRevision: on2.revision });
  assert.deepEqual(await admit(seated.record.id), { decision: 'deny', reason: 'retired' });

  // invalid：记录过不了校验（默认席位不存在）。
  const broken = await h.manager('save', { requestId: 'r5', expectedRevision: null, spec: preset });
  h.records.get(`${ENV}\0${(await h.coda.get(broken.record)).key}`).spec.defaultPresetId = 'nobody';
  assert.deepEqual(await admit(broken.record.id), { decision: 'deny', reason: 'invalid' });
});

test('普通机名下首投按服务 ID 准入，显示名不能充当持有机', async t => {
  const h = await started(t);
  const { record } = await h.manager('save', { requestId: 'create', expectedRevision: null, spec: free });
  const { owner, location } = await h.coda.get(record);
  assert.notEqual(location, owner);
  const first = machine => h.environment(record.id, 'admit', admitInput({ entry: 'first' }), { machine });
  assert.equal((await first(MACHINE)).decision, 'allow');
  await assert.rejects(first(location), { code: 'forbidden' });
});

test('admit 只认本机编排：原生机主、页面、插件、会话来历带插件、别台转来的都被拒', async t => {
  const h = await started(t);
  const created = await h.manager('save', { requestId: 'r1', expectedRevision: null, spec: preset });
  for (const caller of [OWNER, { ...OWNER, source: 'page', plugin: 'environments' }, { machine: MACHINE, plugin: 'space-butler' },
    { machine: MACHINE, source: 'native', principal: OWNER.principal }, { machine: OTHER }, { machine: OTHER, core: true }, { machine: MACHINE, local: true }, null]) {
    await assert.rejects(h.environment(created.record.id, 'admit', admitInput(), caller), { code: 'forbidden' });
  }
  const withParent = await h.environment(created.record.id, 'admit', admitInput(), { machine: MACHINE, parent: { kind: 'thread', id: 't1' } });
  assert.equal(withParent.decision, 'allow');
});

for (const [field, spec, entry] of [
  ['requires.isolation', { ...free, requires: { isolation: 'app-sealed' } }, 'first'],
  ['requires.isolation', { ...free, requires: { isolation: 'app-sealed' } }, 'continue'],
  ['harness.minimumIsolation', { ...free, harness: { minimumIsolation: 'app-sealed' } }, 'first'],
]) {
  test(`自由型环境 ${field} ${entry}：只读本机运行时，跨机同 ID 拒绝`, async t => {
    const h = await started(t);
    const { record } = await h.manager('save', { requestId: 'create', expectedRevision: null, spec });
    const { id } = await h.coda.put({ kind: RUNTIME, key: 'local' }, { spec: { agent: 'codex', capabilities: { isolation: 'app-sealed' } } });
    const admit = holder => h.environment(record.id, 'admit', admitInput({
      entry, participant: { agentRef: AGENT, runtime: { kind: RUNTIME, holder, id } },
    }), CODA);
    assert.equal((await admit(MACHINE)).decision, 'allow');
    const get = h.coda.get;
    h.coda.get = ref => {
      assert.notEqual(ref.kind, RUNTIME, '持有机不符时不得读取本机同 ID 运行时');
      return get(ref);
    };
    assert.deepEqual(await admit(OTHER), { decision: 'deny', reason: 'not-permitted' });
  });
}

test('admit 读参与者的运行时记录走宿主按清单的核权：清单声明了 coda/agent-runtime@1 的读取组，缺了就读不到', async t => {
  assert.deepEqual(MANIFEST.uses, { 'coda/agent-runtime@1': ['runtime'] });
  const spec = { ...free, requires: { isolation: 'os-sandbox' } };
  const capabilities = { isolation: 'os-sandbox', mcpReload: 'dynamic', systemPrompt: true, modalities: { imageInput: true, imageToolResult: true }, residualMetaTools: [] };
  const run = async (h, label) => {
    const created = await h.manager('save', { requestId: `r-${label}`, expectedRevision: null, spec });
    const runtime = await h.coda.put({ kind: RUNTIME, key: label }, { spec: { agent: 'claude', capabilities } });
    return h.environment(created.record.id, 'admit', admitInput({ participant: { agentRef: AGENT, runtime: { kind: RUNTIME, holder: MACHINE, id: runtime.id } } }), CODA);
  };
  assert.equal((await run(await started(t), 'declared')).decision, 'allow');
  const { uses, ...undeclared } = MANIFEST;
  await assert.rejects(run(await started(t, undeclared), 'undeclared'), { code: 'forbidden' });
});

test('环境省略 capabilities 时第一次 bind 记录槽位，补出带 mode 的完整能力段', async t => {
  const h = await started(t);
  const { capabilities, ...bare } = slotted;
  const created = await h.manager('save', { requestId: 'r1', expectedRevision: null, spec: bare });
  assert.equal(created.spec.capabilities, undefined);
  const bound = await h.environment(created.record.id, 'bind', { requestId: 'b1', expectedRevision: created.revision, slots: [{ slot: 'repo', record: { recordId: REPO } }] });
  const manage = await h.environment(created.record.id, 'get', { projection: 'manage' });
  assert.equal(manage.revision, bound.revision);
  assert.deepEqual(manage.spec.capabilities, { mode: 'explicit', allowedOperations: [
    { protocol: 'github/repo@1', operation: 'read', recordId: REPO }, { protocol: 'github/repo@1', operation: 'comment', recordId: REPO }] });
  // 已声明的 mode 原样保留。
  const kept = await h.manager('save', { requestId: 'r2', expectedRevision: null, spec: { ...bare, capabilities: { mode: 'directory' } } });
  await h.environment(kept.record.id, 'bind', { requestId: 'b2', expectedRevision: kept.revision, slots: [{ slot: 'repo', record: { recordId: REPO } }] });
  assert.equal((await h.environment(kept.record.id, 'get', { projection: 'manage' })).spec.capabilities.mode, 'directory');
});

test('两个槽位派生同一条授权：任一来源在席位子集且在批准上限内就保留', async t => {
  const h = await started(t);
  const spec = { ...preset, capabilities: { mode: 'explicit' },
    slots: [...preset.slots, { id: 'mine', kind: 'github/repo@1', operations: ['read'] }, { id: 'theirs', kind: 'github/repo@1', operations: ['read'] }],
    presets: [{ ...preset.presets[0], tools: { slots: ['mine'] } }, preset.presets[1]] };
  const created = await h.manager('save', { requestId: 'r1', expectedRevision: null, spec });
  await h.environment(created.record.id, 'bind', { requestId: 'b1', expectedRevision: created.revision,
    slots: [{ slot: 'mine', record: { recordId: REPO } }, { slot: 'theirs', record: { recordId: REPO } }] });
  const allowed = await h.environment(created.record.id, 'admit', admitInput(), CODA);
  assert.deepEqual(allowed.effective.capabilities.allowedOperations, [{ protocol: 'github/repo@1', operation: 'read', recordId: REPO }]);
});

test('合成后超限：席位角色接上环境角色超长、设置并入槽位取值超过键数都在写入前拒绝；已有的超限记录 admit 为 invalid', async t => {
  const h = await started(t);
  const long = 'x'.repeat(20000);
  const wordy = { ...preset, role: long, presets: [{ ...preset.presets[0], role: long }, preset.presets[1]] };
  await assert.rejects(h.manager('save', { requestId: 'r1', expectedRevision: null, spec: wordy }), { code: 'invalid_input', message: /角色/ });

  const many = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`review.k${index}`, 'v']));
  const created = await h.manager('save', { requestId: 'r2', expectedRevision: null, spec: { ...slotted, settings: { review: many } } });
  const writes = h.puts.length;
  await assert.rejects(h.environment(created.record.id, 'bind', { requestId: 'b1', expectedRevision: created.revision, slots: [{ slot: 'endpoint', value: 'https://x' }] }),
    { code: 'invalid_input', message: /review.*64/ });
  assert.equal(h.puts.length, writes);

  // 写入边界之前就已存在的超限记录：准入拒绝为 invalid，不给出不合协议的有效定义。
  const seated = await h.manager('save', { requestId: 'r3', expectedRevision: null, spec: preset });
  Object.assign(h.records.get(`${ENV}\0${(await h.coda.get(seated.record)).key}`).spec, { role: long, presets: wordy.presets });
  assert.deepEqual(await h.environment(seated.record.id, 'admit', admitInput(), CODA), { decision: 'deny', reason: 'invalid' });
});

for (const tools of [{}, { plugins: [], slots: [] }, { plugins: ['review'] }, { slots: ['repo'] }]) {
  test('席位只保留点名工具 ' + JSON.stringify(tools), async t => {
    const h = await started(t);
    const spec = { ...preset, capabilities: slotted.capabilities, slots: [slotted.slots[0]],
      presets: [{ ...preset.presets[0], tools }] };
    const { record, revision } = await h.manager('save', { requestId: 'save', expectedRevision: null, spec });
    await h.environment(record.id, 'bind', { requestId: 'bind', expectedRevision: revision, slots: [{ slot: 'repo', record: { recordId: REPO } }] });
    const { effective } = await h.environment(record.id, 'admit', admitInput(), CODA);
    assert.deepEqual(effective.plugins ?? [], tools.plugins?.length ? preset.plugins : []);
    assert.deepEqual(effective.capabilities.allowedOperations, tools.slots?.length
      ? ['read', 'comment'].map(operation => ({ protocol: 'github/repo@1', operation, recordId: REPO })) : []);
  });
}

const migration = { requestId: 'm1', environmentId: REPO, revision: '2:1',
  spec: { name: '迁移', allowedCapabilities: ['coda'], minimumIsolation: 'app-sealed' }, status: { state: 'active' } };
const migrated = h => h.records.get(ENV + '\0env:' + REPO);

test('迁移环境首投和续投按本机运行时准入，异机同 ID 不读记录', async t => {
  const h = await started(t);
  const { record } = await h.manager('migrate', migration, CODA);
  const { id } = await h.coda.put({ kind: RUNTIME, key: 'local' }, { spec: { agent: 'codex', capabilities: { isolation: 'app-sealed' } } });
  const reads = [], get = h.coda.get;
  h.coda.get = ref => {
    if (ref.kind === RUNTIME) reads.push(ref);
    return get(ref);
  };
  const admit = (entry, holder) => h.environment(record.id, 'admit', admitInput({
    entry, participant: { agentRef: AGENT, runtime: { kind: RUNTIME, holder, id } },
  }), CODA);
  for (const entry of ['first', 'continue']) assert.equal((await admit(entry, MACHINE)).decision, 'allow');
  assert.deepEqual(await admit('first', OTHER), { decision: 'deny', reason: 'not-permitted' });
  assert.deepEqual(reads, [{ kind: RUNTIME, id }, { kind: RUNTIME, id }]);
});

test('迁移串行幂等，两次写入，基准记第一次写入后的修订', async t => {
  const h = await started(t);
  const run = () => h.manager('migrate', migration, CODA);
  const [a, b] = await Promise.all([run(), run()]);
  assert.deepEqual(a, b);
  assert.deepEqual(migrated(h).spec.legacy, { environmentId: REPO, base: { legacy: '2:1', migrated: '2:1' } });
  assert.equal(a.revision, '2:2');
  assert.deepEqual(await h.resumed.manager('migrate', migration), a);
});

test('旧修订乱序到达不能覆盖已完成的迁移', async t => {
  const h = await started(t);
  const a = await h.manager('migrate', { ...migration, revision: '2:2', requestId: 'new' }, CODA);
  await assert.rejects(h.manager('migrate', migration, CODA), { code: 'revision_conflict' });
  assert.equal(migrated(h).version, a.revision);
});

for (const step of [1, 2]) test('迁移第 ' + step + ' 步写后断连，重启补完或重放', async t => {
  const h = await started(t);
  const put = h.coda.put;
  let count = 0;
  h.coda.put = async (...args) => {
    const saved = await put(...args);
    if (args[0].kind === ENV && ++count === step) throw new Error('断连');
    return saved;
  };
  await assert.rejects(h.manager('migrate', migration, CODA), /断连/);
  assert.equal(!!migrated(h).spec.legacy.base, step === 2);
  deactivate();
  await activate(h.coda);
  const result = await h.resumed.manager('migrate', migration);
  assert.equal(result.revision, migrated(h).version);
  assert.equal(migrated(h).spec.legacy.base.migrated, '2:1');
  assert.equal(count, 2);
  assert.deepEqual(await h.manager('migrate', migration, CODA), result);
  assert.equal(count, 2);
});

test('迁移后编辑再重放不覆盖，普通保存保留来源', async t => {
  const h = await started(t);
  const a = await h.manager('migrate', migration, CODA);
  const legacy = migrated(h).spec.legacy;
  const draft = await h.environment(a.record.id, 'draft', { requestId: 'draft', base: a.revision, spec: free });
  const { draftId, digest } = draft;
  const saved = await h.environment(a.record.id, 'save', { requestId: 'edit', expectedRevision: a.revision, draftId, digest });
  assert.deepEqual(saved.spec.legacy, legacy);
  assert.deepEqual(await h.manager('migrate', migration, CODA), a);
  assert.equal(migrated(h).version, saved.revision);
  assert.equal(migrated(h).spec.name, free.name);
});

test('migrate 首次与续做都只认本机编排', async t => {
  const h = await started(t);
  for (const caller of [{ machine: MACHINE, source: 'page' }, { ...OWNER, machine: MACHINE },
    { machine: MACHINE, plugin: 'environments' }, { machine: MACHINE, source: 'agent', parent: { kind: 'thread', id: 't' } },
    { machine: OTHER }, null]) {
    await assert.rejects(h.manager('migrate', migration, caller), { code: 'forbidden' });
    await assert.rejects(h.resume(MANAGER, h.anchor, 'migrate', migration, caller), { code: 'forbidden' });
  }
  assert.equal(migrated(h), undefined);
});

test('普通 draft、save 不能提供来源，直接编辑与续做都保留原基准', async t => {
  const h = await started(t);
  const { record, revision } = await h.manager('migrate', migration, CODA);
  const original = migrated(h).spec.legacy;
  for (const legacy of [original, { environmentId: OTHER }, { project: 'p1' }, null]) {
    const input = { requestId: 'forge', spec: { ...free, legacy } };
    await assert.rejects(h.manager('draft', input), { code: 'invalid_input' });
    await assert.rejects(h.manager('save', { ...input, expectedRevision: null }), { code: 'invalid_input' });
    await assert.rejects(h.environment(record.id, 'draft', { ...input, base: revision }), { code: 'invalid_input' });
    await assert.rejects(h.environment(record.id, 'save', { ...input, expectedRevision: revision }), { code: 'invalid_input' });
  }
  const input = { requestId: 'edit', expectedRevision: revision, spec: free };
  const saved = await h.environment(record.id, 'save', input);
  assert.deepEqual(saved.spec.legacy, original);
  assert.deepEqual(await h.resumed.environment(record.id, 'save', input), saved);
});

test('来源先改时宿主拒绝切换，首写不可见，按新修订补完；恢复后不再迁移', async t => {
  const h = await started(t), put = h.coda.put;
  let current = '2:2';
  h.coda.put = async (at, value) => {
    const base = value.spec.legacy?.base;
    if (base && base.legacy !== current) throw h.coda.error('revision_conflict', '来源已变');
    if (base) assert.equal(base.migrated, migrated(h).version);
    return put(at, value);
  };
  await assert.rejects(h.manager('migrate', migration, CODA), { code: 'revision_conflict' });
  for (const projection of ['use', 'manage']) {
    assert.deepEqual(await h.manager('list', { projection }), { environments: [] });
    await assert.rejects(h.environment(migrated(h).id, 'get', { projection }), { code: 'not_found' });
  }
  const next = { ...migration, requestId: 'm2', revision: current, spec: { ...migration.spec, name: '最新' } };
  const result = await h.manager('migrate', next, CODA);
  assert.equal(migrated(h).spec.name, '最新');
  current = '2:3';
  await assert.rejects(h.manager('migrate', { ...next, revision: current, requestId: 'm3' }, CODA), { code: 'revision_conflict' });
  assert.equal(migrated(h).version, result.revision);
});

test('只在 migrate 允许迁入退役态；新导入初态 disabled，续做保持初态', async t => {
  const h = await started(t);
  const input = { requestId: 'import', expectedRevision: null, spec: free, state: 'disabled' };
  const saved = await h.manager('save', input);
  assert.equal(saved.status.state, 'disabled');
  assert.deepEqual(await h.resumed.manager('save', input), saved);
  await assert.rejects(h.manager('save', { ...input, requestId: 'x', state: 'retired' }), { code: 'invalid_input' });
  const { record, revision } = await h.manager('migrate', { ...migration, status: { state: 'retired' } }, CODA);
  assert.equal(migrated(h).status.state, 'retired');
  await assert.rejects(h.environment(record.id, 'configure', { requestId: 'on', state: 'active', expectedRevision: revision }), { code: 'invalid_state' });
});

test('自由与席位环境使用态只带旧 ID，管理态保留完整迁移来源', async t => {
  const h = await started(t);
  for (const environmentId of [REPO, OTHER]) {
    const spec = environmentId === REPO ? migration.spec : { ...migration.spec, selectionMode: 'preset',
      presets: [{ presetId: 'a', title: '席位', binding: { agentRef: AGENT } }], defaultPresetId: 'a' };
    const { record } = await h.manager('migrate', { ...migration, requestId: environmentId, environmentId, spec }, CODA);
    const use = await h.environment(record.id, 'get', { projection: 'use' });
    const list = await h.manager('list', { projection: 'use' });
    assert.deepEqual(use.legacy, { environmentId });
    assert.deepEqual(list.environments.find(row => row.record.id === record.id).legacy, use.legacy);
    assert.equal(use.spec?.legacy, undefined);
    if (environmentId === OTHER) assert.equal(use.spec, undefined);
    assert.equal((await h.environment(record.id, 'get', { projection: 'manage' })).spec.legacy.base.legacy, migration.revision);
  }
});

test('目标键已被普通环境占用时拒绝迁移，不改变该记录', async t => {
  const h = await started(t);
  const original = await h.coda.put({ kind: ENV, key: 'env:' + REPO }, { spec: free, status: { state: 'active' } });
  await assert.rejects(h.manager('migrate', migration, CODA), { code: 'conflict' });
  assert.deepEqual(migrated(h), original);
});

test('真实 Git 向量迁入后，默认席位使用原绑定、设置和授权，不携带候选', async t => {
  const h = await started(t);
  const { default: vectors } = await import('@coda-console/protocol/vectors/work-environment-blueprint.json', { with: { type: 'json' } });
  const { spec } = vectors.record;
  const { record, revision } = await h.manager('migrate', { ...migration, ...vectors.record }, CODA);
  const managed = await h.environment(record.id, 'get', { projection: 'manage' });
  assert.equal(managed.status.sync, undefined);
  assert.deepEqual(managed.spec.local.approved.grants, vectors.record.status.sync.approved.grants);
  const runtime = await h.coda.put({ kind: RUNTIME, key: 'rt' }, { spec: { agent: 'codex',
    capabilities: { isolation: 'app-sealed', mcpReload: 'dynamic', modalities: { imageInput: true } } } });
  const participant = { agentRef: spec.presets[0].binding.agentRef, runtime: { kind: RUNTIME, holder: MACHINE, id: runtime.id } };
  const answer = await h.environment(record.id, 'admit', admitInput({ participant }), CODA);
  assert.equal(answer.decision, 'allow');
  assert.equal(answer.revision, revision);
  assert.deepEqual(answer.effective.binding, spec.presets[0].binding);
  assert.deepEqual(answer.effective.settings, { notes: spec.plugins[0].settings });
  assert.deepEqual(answer.effective.capabilities.allowedOperations, spec.allowedOperations);
  assert.deepEqual(answer.effective.plugins.map(p => p.plugin), ['notes']);
});

// —— 登记目录：migrate 的目录形状 ——

const PROJECT = '55555555-5555-4555-8555-555555555555';
const directory = (more = {}, requestId = 'd1') => ({ requestId, project: { id: PROJECT, name: 'coda-env', kind: 'composition', ...more } });
const registeredAt = h => h.records.get(`${ENV}\0project:${PROJECT}`);
const environmentKeys = h => [...h.records.keys()].filter(key => key.startsWith(ENV));

test('登记目录：固定键写一条目录型环境，只记名称、文件来源与 directory 模式', async t => {
  const h = await started(t);
  const result = await h.manager('migrate', directory(), CODA);
  const entry = registeredAt(h);
  assert.deepEqual(entry.spec, { name: 'coda-env', fileSource: { kind: 'composition', project: PROJECT }, capabilities: { mode: 'directory' } });
  assert.deepEqual(entry.status, { state: 'active', setup: 'ready' });
  assert.deepEqual(result, { record: { kind: ENV, id: entry.id }, revision: entry.version });
  assert.equal(workEnvironmentV2RecordProblem(entry, { holder: MACHINE }), null);
});

test('登记目录重复交来只有一条、修订不变；改名与种类变化改写同一条', async t => {
  const h = await started(t);
  const [a, b] = await Promise.all([h.manager('migrate', directory(), CODA), h.manager('migrate', directory({}, 'd2'), CODA)]);
  assert.deepEqual(a, b);
  const writes = h.puts.length;
  assert.deepEqual(await h.manager('migrate', directory({}, 'd3'), CODA), a);
  assert.deepEqual(await h.resumed.manager('migrate', directory()), a);
  assert.equal(h.puts.length, writes);

  const before = structuredClone(registeredAt(h));
  const renamed = await h.manager('migrate', directory({ name: '改过的名字' }), CODA);
  assert.deepEqual(renamed.record, a.record);
  assert.notEqual(renamed.revision, a.revision);
  assert.deepEqual(registeredAt(h).spec, { ...before.spec, name: '改过的名字' });
  assert.deepEqual(registeredAt(h).status, before.status);

  const plain = await h.manager('migrate', directory({ name: '改过的名字', kind: 'directory' }), CODA);
  assert.deepEqual(plain.record, a.record);
  assert.deepEqual(registeredAt(h).spec.fileSource, { kind: 'directory', project: PROJECT });
  assert.deepEqual(environmentKeys(h), [`${ENV}\0project:${PROJECT}`]);
});

// 中断后续做：建与改写、写前与写后断连，结果都与一次做完的一样，做完后再交来不写。
for (const rewrite of [false, true]) for (const written of [false, true]) test(`登记目录${rewrite ? '改写' : '新建'}在写${written ? '后' : '前'}断连，续做结果一致`, async t => {
  const input = directory(rewrite ? { name: '新名字' } : {}, 'd2');
  const run = async interrupt => {
    const h = await started(t);
    if (rewrite) await h.manager('migrate', directory(), CODA);
    let result;
    if (interrupt) {
      const put = h.coda.put;
      let broken = true;
      h.coda.put = async (...args) => {
        if (!broken) return put(...args);
        broken = false;
        if (written) await put(...args);
        throw new Error('断连');
      };
      await assert.rejects(h.manager('migrate', input, CODA), /断连/);
      deactivate();
      await activate(h.coda);
      result = await h.resumed.manager('migrate', input);
    } else result = await h.manager('migrate', input, CODA);
    const writes = h.puts.length;
    assert.deepEqual(await h.manager('migrate', input, CODA), result);
    assert.equal(h.puts.length, writes);
    assert.deepEqual(environmentKeys(h), [`${ENV}\0project:${PROJECT}`]);
    const { spec, status } = registeredAt(h);
    deactivate();
    return { result, spec, status };
  };
  assert.deepEqual(await run(true), await run(false));
});

test('登记目录只认本机编排，混写与不合协议的输入被拒，不写记录', async t => {
  const h = await started(t);
  for (const caller of [OWNER, { ...OWNER, machine: MACHINE }, { machine: MACHINE, plugin: 'environments' }, { machine: OTHER }, null]) {
    await assert.rejects(h.manager('migrate', directory(), caller), { code: 'forbidden' });
    await assert.rejects(h.resume(MANAGER, h.anchor, 'migrate', directory(), caller), { code: 'forbidden' });
  }
  for (const input of [{ ...migration, ...directory() }, { ...directory(), environmentId: REPO }, directory({ kind: 'none' }), directory({ name: ' ' }), { requestId: 'empty' }])
    await assert.rejects(h.manager('migrate', input, CODA), { code: 'invalid_input' });
  assert.deepEqual(environmentKeys(h), []);
});

test('记录已是 explicit 时原样返回，不写；重启后再扫描与续做也不盖回去', async t => {
  const h = await started(t);
  const { record, revision } = await h.manager('migrate', directory(), CODA);
  // 以后同一个键升级成显式配置：能力段换成 explicit，带上插件。
  const upgraded = await h.coda.put({ kind: ENV, key: `project:${PROJECT}` }, { spec: { name: '升级后的名字', fileSource: { kind: 'composition', project: PROJECT },
    plugins: [{ plugin: 'review', scope: 'machine' }], capabilities: { mode: 'explicit' } }, status: { state: 'disabled', setup: 'ready' } });
  assert.notEqual(upgraded.version, revision);
  const writes = h.puts.length, kept = structuredClone(registeredAt(h));
  deactivate();
  await activate(h.coda);
  // 锚点按固定键重写一次，环境记录不动。
  for (const result of [await h.manager('migrate', directory({}, 'd2'), CODA), await h.resumed.manager('migrate', directory())])
    assert.deepEqual(result, { record, revision: upgraded.version });
  assert.deepEqual(h.puts.slice(writes), [MANAGER]);
  assert.deepEqual(registeredAt(h), kept);
});

test('省略能力段的记录等同 explicit，同样原样返回', async t => {
  const h = await started(t);
  const original = await h.coda.put({ kind: ENV, key: `project:${PROJECT}` }, { spec: { name: '手写' }, status: { state: 'active' } });
  assert.deepEqual(await h.manager('migrate', directory(), CODA), { record: { kind: ENV, id: original.id }, revision: original.version });
  assert.deepEqual(registeredAt(h), original);
});
