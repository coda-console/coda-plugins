// 环境管理插件：锚点幂等建立，锚点 list、draft、save（新建）与 @2 get、draft、save（修改），对替身 coda 跑。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { workEnvironmentV2RecordProblem } from '@coda-console/protocol/client/work-environment.mjs';
import { ENVIRONMENT_MANAGER_PROTOCOL, WORK_ENVIRONMENT_V2_PROTOCOL } from '@coda-console/protocol/protocol';
import { newAjv } from '@coda-console/protocol/validate';
import { activate, deactivate } from '../../../plugins/environments/main.mjs';

const ENV = 'coda/work-environment@2', MANAGER = 'coda/environment-manager@1';
const MACHINE = '00000000-0000-4000-8000-000000000001';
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

// 替身宿主：记录按「种类 + key」存，ID 由它们派生，修订号是 `1:<写入次数>`。
function host(state) {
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
      const entry = { owner: MACHINE, location: MACHINE, id: id(kind, key), plugin: 'environments', key, local: true,
        spec: structuredClone(spec), status: structuredClone(status ?? before?.status ?? {}), version: `1:${++sequence}` };
      records.set(`${kind}\0${key}`, entry);
      return structuredClone(entry);
    },
    async get({ kind, id: wanted }) { return structuredClone([...records.values()].find(entry => entry.id === wanted && entry.id === id(kind, entry.key)) ?? null); },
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
  const resume = (kind, recordId, operation, input) => {
    const ctx = context(kind, recordId, input);
    return handlers.get(`${kind}/${operation}`).resume({ id: ctx.id, record: ctx.record, op: operation, input, progress: null, canceled: false }, ctx);
  };
  return { coda, records, handlers, puts, call, resume };
}

async function started(t) {
  const dir = await mkdtemp(join(tmpdir(), 'environments-main-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(deactivate);
  const h = host(dir);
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
  assert.deepEqual([...h.handlers.keys()].sort(), [...['list', 'draft', 'save'].map(name => `${MANAGER}/${name}`), ...['get', 'draft', 'save'].map(name => `${ENV}/${name}`)].sort());
  for (const kind of [MANAGER, ENV]) {
    for (const name of ['draft', 'save']) assert.deepEqual(Object.keys(h.handlers.get(`${kind}/${name}`)).sort(), ['resume', 'run']);
  }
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

  // 迁移约定：带 legacy 的取 env:<旧 ID> 或 project:<目录 ID>。
  await h.manager('save', { requestId: 'r3', expectedRevision: null, spec: { ...free, legacy: { environmentId: '11111111-1111-4111-8111-111111111111' } } });
  await h.manager('save', { requestId: 'r4', expectedRevision: null, spec: { ...free, fileSource: { kind: 'directory', project: 'p1' }, legacy: { project: 'p1' } } });
  assert.ok(h.records.has(`${ENV}\0env:11111111-1111-4111-8111-111111111111`));
  assert.ok(h.records.has(`${ENV}\0project:p1`));
  await assert.rejects(h.manager('save', { requestId: 'r5', expectedRevision: null, spec: { ...free, legacy: { project: 'p1' } } }), { code: 'conflict' });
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
