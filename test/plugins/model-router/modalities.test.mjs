// 输入模态（`/models` 条目的 input_modalities）：来源由 capabilities 决定、/sources/<id> 薄别名改写列表条目、
// 物理叶子保留条目自带的合法值、逻辑组按候选三态聚合（含回退层，不受离线与冷却影响），以及 revision 联动。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fetchModels } from '../../../plugins/model-router/lib/models.mjs';
import { ModelRouter } from '../../../plugins/model-router/lib/plugin.mjs';
import { modalitiesOf } from '../../../plugins/model-router/lib/protocols.mjs';
import { revisionOf } from '../../../plugins/model-router/lib/revision.mjs';
import { createHarness, groups, json, leaf, settle, upstream, waitFor } from './harness.mjs';

const TEXT = ['text'], VISION = ['text', 'image'];
const free = members => [{ name: '免费', members }];
const paid = members => [{ name: '付费', cost: 'paid', members }];

async function machine(t, { leaves = [] } = {}) {
  const state = mkdtempSync(join(tmpdir(), 'model-router-modal-')), servers = [];
  const h = createHarness({ state, leaves });
  const router = new ModelRouter(h.coda, { log: () => {}, refreshMs: 3_600_000, metadataRetryMs: 50 });
  await router.start();
  t.after(async () => { await router.stop(); h.host.close(); for (const up of servers) await up.close(); rmSync(state, { recursive: true, force: true }); });
  await settle();
  const [openai] = h.services.state.handles;
  const origin = new URL(openai.url).origin;
  // 保存一条来源（可带 spaceService）；handler 是它的假上游。
  const open = async (handler, config = {}) => {
    const up = await upstream(handler);
    servers.push(up);
    const protocol = config.protocol ?? 'openai-completions';
    const { response, body } = await h.admin('/sources', { method: 'POST', body: { id: 'src', name: 'src', protocol, baseUrl: `${up.url}${protocol === 'anthropic-messages' ? '/v1' : ''}`, apiKeyAction: 'set', apiKey: 'sk-modal', ...config } });
    assert.equal(response.status, 200, JSON.stringify(body));
    return { up, recordId: body.recordId };
  };
  const save = (spec, extra = {}) => h.call('save', { groups: groups(spec), ...extra });
  const listed = async () => (await (await fetch(`${openai.url}/models`)).json()).data;
  const modalities = async (id = 'g') => (await listed()).find(item => item.id === id)?.input_modalities;
  return { ...h, router, openai, origin, open, save, listed, modalities, servers };
}

const list = (extra = {}) => ({ object: 'list', data: [{ id: 'm1', input_modalities: VISION, owned: 'x' }, { id: 'm2' }], has_more: true, first_id: 'm1', last_id: 'm2', ...extra });

test('modalitiesOf：含 vision 是 text+image，否则只有 text，读不到是未知', () => {
  assert.deepEqual(modalitiesOf(['text', 'vision']), VISION);
  assert.deepEqual(modalitiesOf(['text', 'structured']), TEXT);
  assert.deepEqual(modalitiesOf([]), TEXT);
  assert.equal(modalitiesOf(undefined), undefined);
});

test('/sources/<id> 列表：每个条目写入来源 capabilities 决定的 input_modalities（覆盖上游自带），状态码、头、分页与其他字段保留（三种协议）', async t => {
  const h = await machine(t);
  for (const [protocol, path] of [['openai-completions', '/v1/models'], ['openai-responses', '/v1/models'], ['anthropic-messages', '/v1/models']]) {
    for (const [capabilities, want] of [[['text'], TEXT], [['text', 'vision'], VISION]]) {
      const { up } = await h.open(json(200, list(), { 'x-up': 'kept' }), { protocol, capabilities, spaceService: true });
      const response = await fetch(`${h.origin}/sources/src${path}`);
      assert.equal(response.status, 200, protocol);
      assert.equal(response.headers.get('x-up'), 'kept');
      assert.deepEqual(await response.json(), {
        object: 'list', has_more: true, first_id: 'm1', last_id: 'm2',
        data: [{ id: 'm1', input_modalities: want, owned: 'x' }, { id: 'm2', input_modalities: want }],
      }, `${protocol} ${capabilities}`);
      assert.equal(up.requests.at(-1).url, protocol === 'anthropic-messages' ? '/v1/models' : '/models');
    }
  }
});

test('/sources/<id> 列表：非 2xx、不是 JSON、没有 data 数组的应答原样转回；推理请求不受影响', async t => {
  const h = await machine(t);
  const cases = [
    [json(503, { error: { message: 'down', data: [{ id: 'x' }] } }, { 'retry-after': '3' }), 503],
    [(req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('not json'); }, 200],
    [json(200, { models: [{ id: 'x' }] }), 200],
    [json(200, [{ id: 'x' }]), 200],
  ];
  for (const [handler, status] of cases) {
    const { up } = await h.open(handler, { spaceService: true });
    const before = await (await fetch(`${up.url}/models`)).text();
    const response = await fetch(`${h.origin}/sources/src/v1/models`);
    assert.equal(response.status, status);
    if (status === 503) assert.equal(response.headers.get('retry-after'), '3');
    assert.equal(await response.text(), before);
  }
  const { up } = await h.open(json(200, { ok: 1, data: [{ id: 'm' }] }), { spaceService: true });
  const response = await fetch(`${h.origin}/sources/src/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.deepEqual(await response.json(), { ok: 1, data: [{ id: 'm' }] });
  assert.equal(up.requests.at(-1).method, 'POST');
});

test('fetchModels：条目自带合法的 input_modalities 就保留，非法的当作未知', async t => {
  const up = await upstream(json(200, { data: [
    { id: 'a', input_modalities: ['text'] }, { id: 'b', input_modalities: ['text', 'image'] }, { id: 'c', input_modalities: ['image'] },
    { id: 'd', input_modalities: ['image', 'text'] }, { id: 'e', input_modalities: ['text', 'audio'] }, { id: 'f', input_modalities: 'text' }, { id: 'g' },
  ] }));
  t.after(() => up.close());
  const { models } = await fetchModels(leaf(1, up.url));
  assert.deepEqual([...models].map(([id, { input_modalities: m }]) => [id, m]), [['a', TEXT], ['b', VISION], ['c', undefined], ['d', undefined], ['e', undefined], ['f', undefined], ['g', undefined]]);
});

test('来源叶子与组：纯文本来源 → 组声明 text；全视觉 → text+image；capabilities 改了，组与 revision 随之变', async t => {
  const h = await machine(t);
  const a = await h.open(json(200, { data: [] }), { id: 'a', capabilities: ['text'] });
  const b = await h.open(json(200, { data: [] }), { id: 'b', capabilities: ['text', 'vision'] });
  await h.save({ text: { tiers: free([[a.recordId, 'm']]) }, vision: { tiers: free([[b.recordId, 'm']]) }, mixed: { tiers: free([[a.recordId, 'm'], [b.recordId, 'm']]) } });
  assert.deepEqual([await h.modalities('text'), await h.modalities('vision'), await h.modalities('mixed')], [TEXT, VISION, TEXT]);
  const handle = h.services.state.handles[0], before = handle.revision;
  assert.equal(h.router.leaves.find(({ id }) => id === a.recordId).inputModalities?.join(), 'text');
  // 来源 a 改成带视觉：mixed 变成全视觉，revision 变。
  const { response } = await h.admin('/sources', { method: 'POST', body: { id: 'a', name: 'a', protocol: 'openai-completions', baseUrl: a.up.url, capabilities: ['text', 'vision'], apiKeyAction: 'keep' } });
  assert.equal(response.status, 200);
  await waitFor(async () => (await h.modalities('mixed'))?.length === 2, 'mixed 变成全视觉');
  assert.deepEqual([await h.modalities('text'), await h.modalities('vision')], [VISION, VISION]);
  assert.notEqual(handle.revision, before);
  assert.equal(handle.revision, revisionOf(h.router.sync.applied, 'openai-completions', h.router.getLimits));
  // 只有 capabilities 变（模态不变）时 revision 不动；再改回纯文本又变。
  const settled = handle.revision;
  await h.admin('/sources', { method: 'POST', body: { id: 'a', name: 'a', protocol: 'openai-completions', baseUrl: a.up.url, capabilities: ['text', 'vision', 'structured'], apiKeyAction: 'keep' } });
  await settle();
  assert.equal(handle.revision, settled);
  await h.admin('/sources', { method: 'POST', body: { id: 'a', name: 'a', protocol: 'openai-completions', baseUrl: a.up.url, capabilities: ['text'], apiKeyAction: 'keep' } });
  await waitFor(async () => (await h.modalities('mixed'))?.length === 1, 'mixed 又变成纯文本');
  assert.notEqual(handle.revision, settled);
});

test('组成员变化也改变 revision；revisionOf 没有模态时与旧值一致', async t => {
  const h = await machine(t);
  const a = await h.open(json(200, { data: [] }), { id: 'a', capabilities: ['text'] });
  const b = await h.open(json(200, { data: [] }), { id: 'b', capabilities: ['text', 'vision'] });
  await h.save({ g: { tiers: free([[b.recordId, 'm']]) } });
  const handle = h.services.state.handles[0], vision = handle.revision;
  assert.deepEqual(await h.modalities(), VISION);
  await h.save({ g: { tiers: free([[b.recordId, 'm'], [a.recordId, 'm']]) } });
  await waitFor(() => handle.revision !== vision, '成员加了纯文本来源');
  assert.deepEqual(await h.modalities(), TEXT);
  const snapshot = { version: { generation: 1, editor: 'e' }, groups: groups({ g: { tiers: free([[1, 'm']]) } }) };
  assert.equal(revisionOf(snapshot, 'openai-completions', () => ({})), revisionOf(snapshot, 'openai-completions'));
  assert.notEqual(revisionOf(snapshot, 'openai-completions', () => ({ input_modalities: TEXT })), revisionOf(snapshot, 'openai-completions', () => ({ input_modalities: VISION })));
});

test('物理叶子：条目自带合法 input_modalities 参与聚合；没带的是未知，组不写这个字段；有一个明确纯文本就是 text', async t => {
  const ups = [];
  for (const data of [[{ id: 'm', input_modalities: VISION }], [{ id: 'm', input_modalities: VISION }], [{ id: 'm' }], [{ id: 'm', input_modalities: TEXT }]]) {
    const up = await upstream(json(200, { data }));
    ups.push(up);
    t.after(() => up.close());
  }
  const h = await machine(t, { leaves: ups.map((up, i) => leaf(i + 1, up.url)) });
  await h.save({
    allVision: { tiers: free([[1, 'm'], [2, 'm']]) }, unknown: { tiers: free([[1, 'm'], [3, 'm']]) },
    textual: { tiers: free([[1, 'm'], [4, 'm']]) }, textAndUnknown: { tiers: free([[3, 'm'], [4, 'm']]) },
  });
  await waitFor(async () => (await h.modalities('allVision'))?.length === 2, '物理叶子的模态拉到');
  await waitFor(async () => (await h.modalities('textual'))?.length === 1, '纯文本叶子拉到');
  const data = await h.listed();
  assert.ok(!('input_modalities' in data.find(({ id }) => id === 'unknown')));
  assert.deepEqual([await h.modalities('textual'), await h.modalities('textAndUnknown')], [TEXT, TEXT]);
});

test('候选含允许的回退层：付费层只在 paidFallback 时计入；没有候选的组不写', async t => {
  const h = await machine(t);
  const a = await h.open(json(200, { data: [] }), { id: 'a', capabilities: ['text', 'vision'] });
  const b = await h.open(json(200, { data: [] }), { id: 'b', capabilities: ['text'] });
  const tiers = [...free([[a.recordId, 'm']]), ...paid([[b.recordId, 'm']])];
  await h.save({ g: { tiers }, e: { tiers: free([]) } });
  assert.deepEqual(await h.modalities(), VISION);   // paidFallback 关：付费层不是候选
  assert.ok(!('input_modalities' in (await h.listed()).find(({ id }) => id === 'e')));
  await h.save({ g: { tiers, paidFallback: true } });
  await waitFor(async () => (await h.modalities())?.length === 1, '回退层计入');
  assert.deepEqual(await h.modalities(), TEXT);
});

test('成员离线、停用来源或进入冷却，组的模态都不变', async t => {
  const h = await machine(t);
  const rate = { n: 0 };
  const a = await h.open((req, res) => { if (req.method === 'POST') { rate.n++; res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120' }); res.end('{"error":{"message":"slow"}}'); return; } json(200, { data: [] })(req, res); }, { id: 'a', capabilities: ['text', 'vision'] });
  const b = await h.open(json(200, { data: [] }), { id: 'b', capabilities: ['text', 'vision'] });
  await h.save({ g: { tiers: free([[a.recordId, 'm'], [b.recordId, 'm']]) } });
  assert.deepEqual(await h.modalities(), VISION);
  const handle = h.services.state.handles[0], revision = handle.revision;
  // 冷却：a 回 429，进入冷却。
  const ask = () => fetch(`${handle.url}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'g' }) });
  await ask();
  assert.equal(rate.n, 1);
  assert.ok(h.router.cooldowns.size > 0);
  assert.deepEqual(await h.modalities(), VISION);
  // 停用来源 a：叶子离线。
  await h.admin('/sources', { method: 'POST', body: { id: 'a', name: 'a', protocol: 'openai-completions', baseUrl: a.up.url, capabilities: ['text', 'vision'], enabled: false, apiKeyAction: 'keep' } });
  await waitFor(() => h.router.leaves.find(({ id }) => id === a.recordId)?.offline === true, 'a 离线');
  assert.deepEqual(await h.modalities(), VISION);
  assert.equal(handle.revision, revision);
});

test('别的机器的来源叶子：模态取自它记录里的 capabilities，持有机离线也不变', async t => {
  const h = await machine(t);
  const far = '11111111-0000-4000-8000-000000000001';
  const spec = capabilities => ({ id: 'far', name: '远端', protocol: 'openai-completions', baseUrlHost: 'x.test', authMode: 'configured', models: [], capabilities, enabled: true, keySet: true, configRevision: 1 });
  h.peers.add({ id: far, spec: spec(['text']) });
  await h.save({ g: { tiers: free([[far, 'm']]) } });
  assert.deepEqual(await h.modalities(), TEXT);
  h.peers.machine('machine-bbbb', { offline: true });
  await settle();
  assert.deepEqual(await h.modalities(), TEXT);
  h.peers.change(far, { spec: { ...spec(['text', 'vision']), configRevision: 2 } });
  await waitFor(async () => (await h.modalities())?.length === 2, '远端来源改成视觉');
});
