// 管理页：目录聚合视图，只用不带 machine 的 watch 读各节点的 model-router/policy@1 记录，等第一次 watch 给完才画第一屏；
// status / models / save 调锚点节点的记录（`{ kind, id: 记录 ID }`）；「来源」页签经 fetch 直达持有机的 source-admin（`?coda-machine=<持有机>`）。用假的 window.coda 与假的 fetch，所有时间都是注入的，没有真实时钟时序。
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { deferred, flush, openPage } from '../view-dom.mjs';
import { leafId, snapshot } from './harness.mjs';
import { PolicySync } from '../../../plugins/model-router/lib/sync.mjs';
import { normalizeSource } from '../../../plugins/model-router/lib/protocols.mjs';

process.env.TZ = 'UTC';
const KIND = 'model-router/policy@1';
const NOW = Date.UTC(2026, 10, 20, 3, 30, 0);
const CHAT = 'openai-completions', RESP = 'openai-responses', ANT = 'anthropic-messages';
const free = members => [{ name: '免费', members }];

// 叶子表：1、2 是 Chat（Mac 本机、rig），3 是 Anthropic（rig，离线），4 是 Responses（Mac）。
const LEAVES = [
  { kind: CHAT, id: leafId(1), name: 'models/s-1', owner: 'o1', location: 'Mac', ref: 'magpie/openai', title: '叶子一', local: true, offline: false, heardAt: null },
  { kind: CHAT, id: leafId(2), name: 'models/s-2', owner: 'o2', location: 'rig', ref: 'magpie/openai', title: '叶子二', local: false, offline: false, heardAt: NOW - 5000 },
  { kind: ANT, id: leafId(3), name: 'models/s-3', owner: 'o2', location: 'rig', ref: 'magpie/anthropic', title: '叶子三', local: false, offline: true, heardAt: NOW - 90_000 },
  { kind: RESP, id: leafId(4), name: 'models/s-4', owner: 'o1', location: 'Mac', ref: 'magpie/responses', title: '叶子四', local: true, offline: false, heardAt: null },
];
const GROUPS = { g: { tiers: free([[1, 'm1'], [2, 'm2']]) } };
// 节点描述 → 目录里的记录条目（页面 watch 到的样子）与它的 status 回答。
const node = (key, name, over = {}) => ({ key, name, local: false, version: [1, 'x'], spec: GROUPS, refreshedAt: NOW - 60_000, cooldowns: 0, leaves: LEAVES, cooldownItems: [], recent: [], ...over });
// version 为 null：还没有策略的节点，记录的 spec 是 `{ version: null, groups: {} }`。
const versionOf = n => (n.version && { generation: n.version[0], editor: n.version[1] });
const entryOf = n => ({ owner: `owner-${n.key}`, location: n.name, local: n.local, id: `rec-${n.key}`, plugin: 'model-router', version: '1',
  spec: n.version ? snapshot(n.version[0], n.version[1], n.spec) : { version: null, groups: {} }, status: { version: versionOf(n), machine: n.name, refreshedAt: n.refreshedAt, cooldowns: n.cooldowns } });
const statusOf = n => ({ version: versionOf(n), groups: { [CHAT]: [], [RESP]: [], [ANT]: [] }, leaves: n.leaves, sources: n.sources ?? [], ...(n.friends ? { friends: n.friends } : {}), cooldowns: n.cooldownItems, recent: n.recent });
const refused = (code, text, effects = 'none') => Object.assign(new Error(text), { code, effects });

// window.coda：watch 由测试把现有的记录交完再放行；query / call 按节点答，`down` 里的节点一律连不上；任何带 machine 的读、postMessage 都直接失败。
function fakeCoda(nodes, { answers = {} } = {}) {
  const log = { watches: [], queries: [], calls: [], headers: [] }, down = new Set(), first = deferred();
  const byRef = ref => nodes.find(n => `rec-${n.key}` === ref.id);
  const answer = async (list, ref, operation, input, options) => {
    list.push({ ref, operation, input, options });
    const n = byRef(ref);
    if (!n || down.has(n.key)) throw new Error('没连上');
    const custom = answers[n.key]?.[operation];
    if (custom) return custom(input, n);
    return { status: statusOf(n), models: { ids: [] }, save: { version: { generation: (n.version?.[0] ?? 0) + 1, editor: 'x' } } }[operation];
  };
  const coda = {
    header: async declaration => { log.headers.push(declaration); },
    watch(...args) { log.watches.push(args); log.feed = args[1]; return first.promise; },
    query: (ref, operation, input, options) => answer(log.queries, ref, operation, input, options),
    call: (ref, operation, input, options) => answer(log.calls, ref, operation, input, options),
    postMessage: async () => { throw new Error('页面不该 postMessage'); }, list: async () => { throw new Error('页面不该 list'); }, get: async () => { throw new Error('页面不该 get'); },
  };
  return { coda, log, down, release: () => first.resolve({ dispose() {} }), reject: error => first.reject(error) };
}
async function open(t, nodes, options) {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: NOW });
  t.after(() => mock.timers.reset());
  const host = fakeCoda(nodes, options);
  const page = await openPage(t, 'plugins/model-router/view/app.mjs', host.coda);
  for (const n of nodes) host.log.feed({ type: 'ADDED', id: `rec-${n.key}`, entry: entryOf(n) });
  host.release();
  await flush();
  const view = { page, host, nodes, log: host.log, text: () => page.text() };
  return Object.assign(view, helpers(page));
}
// 页面里的东西：按 aria-label 取输入、按文字取按钮、写入输入框、选下拉。
function helpers(page) {
  const labelled = label => page.all(n => n.attrs?.['aria-label'] === label);
  const buttons = text => page.all(n => n.tag === 'button' && n.textContent === text);
  const settle = async () => { await flush(); };
  return {
    labelled, buttons, settle,
    type: async (node, value) => { node.fire('input', { target: { value } }); await settle(); },
    pick: async (node, value) => { node.fire('change', { target: { value } }); await settle(); },
    tick: async (node, checked) => { node.fire('change', { target: { checked } }); await settle(); },
    click: async node => { node.fire('click'); await settle(); },
    classes: cls => page.all(n => n.attrs?.class === cls),
    box: text => page.all(n => n.attrs?.class === 'check' && n.textContent === text).map(label => label.children[0]),
  };
}
const X = node('x', 'Mac', { local: true, version: [3, 'owner-x'] });
const Y = node('y', 'rig', { version: [3, 'owner-x'], refreshedAt: NOW - 30_000 });
const lastSave = log => log.calls.filter(call => call.operation === 'save').at(-1);

test('第一屏等 watch 给完才画：之前什么都不画、不发任何请求；只用不带 machine 的 watch，给完后一次画出并连锚点', async t => {
  mock.timers.enable({ apis: ['Date'], now: NOW });
  t.after(() => mock.timers.reset());
  const host = fakeCoda([X, Y]);
  const page = await openPage(t, 'plugins/model-router/view/app.mjs', host.coda);
  for (const n of [X, Y]) host.log.feed({ type: 'ADDED', id: `rec-${n.key}`, entry: entryOf(n) });
  await flush();
  assert.equal(page.text(), '', '记录一条条到，watch 没给完之前什么都不画');
  assert.deepEqual(host.log.queries, []);
  assert.deepEqual(host.log.watches.map(args => [args[0], args.length]), [[KIND, 2]], '协议名与回调，没有筛选、没有 machine');
  host.release();
  await flush();
  assert.ok(page.text().includes('当前最高策略版本'));
  assert.deepEqual(host.log.headers, [{ text: '模型路由' }]);
  assert.deepEqual(host.log.queries.map(q => [q.ref, q.operation]), [[{ kind: KIND, id: 'rec-x' }, 'status']]);
});

test('读 watch 失败：写出原因，仍画出页面', async t => {
  const host = fakeCoda([]);
  const page = await openPage(t, 'plugins/model-router/view/app.mjs', host.coda);
  host.reject(new Error('没有权限'));
  await flush();
  assert.ok(page.text().includes('读不到记录：没有权限'));
  assert.ok(page.text().includes('没有找到装了模型路由的节点'));
});

test('顶部：最高策略版本与编辑者的机器名；各节点的已应用版本、落后、最近刷新时间与冷却数', async t => {
  const old = node('z', 'phone', { version: [2, 'owner-y'], refreshedAt: NOW - 3_600_000, cooldowns: 4 });
  const v = await open(t, [node('x', 'Mac', { local: true, version: [5, 'owner-y'], cooldowns: 2 }), node('y', 'rig', { version: [5, 'owner-y'], owner: 'y' }), old]);
  assert.equal(v.classes('version')[0].textContent, '当前最高策略版本：第 5 版 · 编辑者 rig');
  const rows = v.classes('node').map(row => row.textContent);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(text => text.includes('落后')), [false, false, true]);
  assert.ok(rows[0].includes('Mac') && rows[0].includes('本机') && rows[0].includes('第 5 版') && rows[0].includes('刷新于 11-20 03:29:00') && rows[0].includes('冷却 2'));
  assert.ok(rows[2].includes('phone') && rows[2].includes('第 2 版') && rows[2].includes('刷新于 11-20 02:30:00') && rows[2].includes('冷却 4'));
});

test('同一 generation 比 editor，editor 认不出机器就写原样；没有任何节点时写空状态', async t => {
  const v = await open(t, [node('x', 'Mac', { local: true, version: [2, 'aaa'] }), node('y', 'rig', { version: [2, 'bbb'] })]);
  assert.equal(v.classes('version')[0].textContent, '当前最高策略版本：第 2 版 · 编辑者 bbb');
  assert.deepEqual(v.classes('node').map(row => row.textContent.includes('落后')), [true, false], '本机排前面；editor 字典序小者落后');
  const none = await open(t, []);
  assert.ok(none.text().includes('没有找到装了模型路由的节点'));
  assert.equal(none.classes('version').length, 0);
  assert.deepEqual(none.log.queries, []);
  assert.ok(none.text().includes('没有节点可连，暂时不能编辑'));
});

test('锚点：优先本机（哪怕版本较低），没有本机取已应用版本最高者，再取最近刷新者', async t => {
  let v = await open(t, [node('y', 'rig', { version: [9, 'owner-x'] }), node('x', 'Mac', { local: true, version: [3, 'owner-x'] })]);
  assert.deepEqual(v.log.queries.map(q => q.ref.id), ['rec-x']);
  assert.ok(v.classes('node').find(row => row.textContent.includes('锚点')).textContent.startsWith('Mac'));
  assert.ok(v.text().includes('锚点：Mac'));
  v = await open(t, [node('x', 'a', { version: [3, 'owner-x'] }), node('y', 'b', { version: [4, 'owner-x'] }), node('z', 'c', { version: [4, 'owner-x'], refreshedAt: NOW - 1000 })]);
  assert.deepEqual(v.log.queries.map(q => q.ref.id), ['rec-z'], '版本最高里最近刷新的');
  assert.deepEqual(v.log.queries[0].options, { timeout: 8000 });
});

test('锚点没回应：自动换下一个候选并提示，换到的那台照常读叶子、编辑与保存；连不上的不再重试', async t => {
  const v = await open(t, [X, Y], { answers: { x: { status: () => { throw new Error('离线'); } } } });
  assert.deepEqual(v.log.queries.map(q => q.ref.id), ['rec-x', 'rec-y']);
  assert.ok(v.text().includes('Mac（离线） 没有回应，已换到 rig'));
  assert.ok(v.classes('node').find(row => row.textContent.includes('锚点')).textContent.startsWith('rig'));
  assert.equal(v.classes('card group').length, 1, '草稿取自 rig 已应用的那一版');
  await v.type(v.labelled('组名')[0], 'g2');
  await v.click(v.buttons('保存策略')[0]);
  assert.equal(lastSave(v.log).ref.id, 'rec-y');
  assert.equal(v.log.queries.filter(q => q.ref.id === 'rec-x').length, 1);
});

test('全部节点都没回应：写出原因，仍显示记录里的版本；节点又写了记录（活着）就自动重连，也可以手动重试', async t => {
  const v = await open(t, [X, Y]);
  v.host.down.add('x'); v.host.down.add('y');
  await v.click(v.buttons('刷新')[0]);
  assert.ok(v.text().includes('没有能连上的节点，下面显示的是最后一次读到的内容'));
  assert.ok(v.text().includes('也没有别的节点可换'));
  assert.equal(v.classes('card group').length, 1, '草稿还在，仍可编辑');
  v.host.down.clear();
  await v.click(v.buttons('重试连接')[0]);
  assert.ok(v.text().includes('锚点：Mac'));
  assert.ok(!v.text().includes('重试连接'));
  v.host.down.add('x'); v.host.down.add('y');
  await v.click(v.buttons('刷新')[0]);
  v.host.down.delete('y');
  v.log.feed({ type: 'MODIFIED', id: 'rec-y', entry: entryOf(Y) });
  await flush();
  assert.ok(v.text().includes('锚点：rig'), 'rig 又写了记录，被当成活着，重新连上');
});

test('叶子：按机器（location）再按协议分组，标出在线、离线、本机；本机的机器排前面', async t => {
  const v = await open(t, [Y, X]);
  const places = v.classes('card place');
  assert.deepEqual(places.map(place => place.children[0].textContent), ['Mac', 'rig']);
  assert.deepEqual(places.map(place => v.page.all(n => n.attrs?.class === 'secondary small', place).map(n => n.textContent)), [['Chat', 'Responses'], ['Chat', 'Anthropic']]);
  const rows = v.classes('leaf').map(row => row.children[0].children[0].textContent);
  assert.deepEqual(rows, ['叶子一本机在线', '叶子四本机在线', '叶子二在线', '叶子三离线']);
  assert.ok(v.text().includes('来自锚点 rig') || v.text().includes('来自锚点 Mac'));
});

test('空状态：锚点上没有叶子、没有组、没有冷却与路由记录都有提示', async t => {
  const v = await open(t, [node('x', 'Mac', { local: true, spec: {}, leaves: [] })]);
  assert.ok(v.text().includes('锚点上没有物理模型服务'));
  assert.ok(v.text().includes('还没有逻辑模型组'));
  assert.ok(v.text().includes('没有冷却中的叶子或额度池') && v.text().includes('还没有路由记录'));
  assert.equal(v.buttons('添加成员').length, 0);
});

test('拉取型号：叶子上点「拉取型号」调锚点的 models，列出型号；成员行共用这份结果，点选即填，输入文字筛选', async t => {
  const answers = { x: { models: ({ leafId: id }) => ({ ids: id === leafId(1) ? ['gpt-5', 'gpt-5-mini', 'o3'] : [] }) } };
  const v = await open(t, [X], { answers });
  await v.click(v.buttons('拉取型号')[0]);   // 叶子区的第二个按钮前是成员行的；先点成员行的是第 0 个
  const call = v.log.queries.find(q => q.operation === 'models');
  assert.deepEqual([call.ref, call.input, call.options], [{ kind: KIND, id: 'rec-x' }, { leafId: leafId(1) }, { timeout: 30_000 }]);
  assert.ok(v.text().includes('3 个型号：gpt-5、gpt-5-mini、o3'));
  const model = v.labelled('型号')[0];
  assert.equal(v.classes('chip').length, 0, '成员已有的型号 m1 筛下来没有匹配');
  assert.ok(v.text().includes('没有匹配的型号'));
  await v.type(model, '');
  assert.deepEqual(v.classes('chip').map(chip => chip.textContent), ['gpt-5', 'gpt-5-mini', 'o3']);
  await v.type(model, 'mini');
  assert.deepEqual(v.classes('chip').map(chip => chip.textContent), ['gpt-5-mini']);
  await v.click(v.classes('chip')[0]);
  assert.equal(v.labelled('型号')[0].attrs.value, 'gpt-5-mini');
  await v.click(v.buttons('保存策略')[0]);
  assert.equal(lastSave(v.log).input.groups.g.apis[CHAT].tiers[0].members[0].model, 'gpt-5-mini');
});

test('拉取型号失败：写在叶子与成员行上，不影响编辑；换一个叶子的结果互不影响', async t => {
  const answers = { x: { models: () => { throw refused('upstream_failed', '拉不到型号列表：HTTP 500'); } } };
  const v = await open(t, [X], { answers });
  await v.click(v.buttons('拉取型号')[1]);
  assert.equal(v.classes('warn small').length, 2, '叶子区一行、成员行一行');
  assert.ok(v.text().includes('拉不到型号：拉不到型号列表：HTTP 500'));
  assert.equal(v.log.queries.filter(q => q.operation === 'models').length, 1, '不是连不上，不换锚点');
  assert.ok(v.text().includes('锚点：Mac'));
  assert.equal(v.classes('card group').length, 1);
});

test('拉取型号时锚点没回应：换到下一个候选再拉', async t => {
  const answers = { x: { models: () => { throw new Error('超时'); } }, y: { models: () => ({ ids: ['from-rig'] }) } };
  const v = await open(t, [X, Y], { answers });
  await v.click(v.buttons('拉取型号')[0]);
  assert.deepEqual(v.log.queries.filter(q => q.operation === 'models').map(q => q.ref.id), ['rec-x', 'rec-y']);
  await v.type(v.labelled('型号')[0], '');
  assert.deepEqual(v.classes('chip').map(chip => chip.textContent), ['from-rig']);
  assert.ok(v.text().includes('Mac（超时） 没有回应，已换到 rig'));
});

test('编辑组：增、改名、删、标准型号、付费兜底；保存的 groups 与草稿一致，空的 canonicalModel 不写', async t => {
  const v = await open(t, [X]);
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, '', '没改动时不能保存');
  await v.click(v.buttons('添加组')[0]);
  const names = v.labelled('组名');
  assert.equal(names.length, 2);
  await v.type(names[1], 'smart');
  await v.type(v.labelled('标准型号')[1], 'gpt-5');
  await v.tick(v.box('允许付费兜底')[1], true);
  assert.ok(v.text().includes('有尚未保存的修改'));
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, undefined);
  await v.click(v.buttons('保存策略')[0]);
  const { groups, base } = lastSave(v.log).input;
  assert.deepEqual(base, { generation: 3, editor: 'owner-x' });
  assert.deepEqual(Object.keys(groups), ['g', 'smart']);
  assert.deepEqual(groups.smart, { canonicalModel: 'gpt-5', paidFallback: true, apis: {} });
  assert.equal(groups.g.paidFallback, false);
  assert.deepEqual(groups.g, snapshot(1, 'x', GROUPS).groups.g);
  await v.click(v.buttons('删除')[0]);   // 删第一个组
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(Object.keys(lastSave(v.log).input.groups), ['smart']);
});

test('编辑 tier：在三个协议下各自提供、添加、改名、改费用层与本机优先、上下移、删除、不再提供', async t => {
  const v = await open(t, [X]);
  const titles = () => v.page.all(n => n.tag === 'h3' && ['Chat', 'Responses', 'Anthropic'].some(label => n.children[0] === label)).map(n => n.textContent);
  assert.deepEqual(titles(), ['Chat添加 tier不再提供', 'Responses未提供提供此协议', 'Anthropic未提供提供此协议']);
  await v.click(v.buttons('提供此协议')[1]);   // Anthropic
  assert.ok(v.text().includes('还没有 tier'));
  await v.click(v.buttons('添加 tier')[1]);
  await v.click(v.buttons('添加 tier')[0]);   // Chat 再加一个
  await v.type(v.labelled('tier 名称')[1], '付费一');
  await v.type(v.labelled('tier 名称')[2], '兜底');
  await v.pick(v.labelled('费用层')[1], 'paid');
  await v.tick(v.box('本机优先')[1], false);
  await v.click(v.labelled('上移')[3]);   // 上移的顺序：0 免费，1、2 它的成员，3 付费一
  await v.click(v.buttons('保存策略')[0]);
  let { groups } = lastSave(v.log).input;
  assert.deepEqual(Object.keys(groups.g.apis), [CHAT, ANT], '没提供的协议不写');
  assert.deepEqual(groups.g.apis[CHAT].tiers.map(tier => [tier.name, tier.cost, tier.preferLocal, tier.members.length]), [['付费一', 'paid', false, 0], ['免费', 'free', undefined, 2]], '没动过的 preferLocal 保持缺省');
  assert.deepEqual(groups.g.apis[ANT].tiers.map(tier => [tier.name, tier.cost, tier.preferLocal]), [['兜底', 'free', true]]);
  await v.click(v.labelled('下移')[0]);   // 付费一在最前，下移到免费之后
  await v.click(v.labelled('删除')[4]);   // 删除的顺序：0 组，1 免费，2、3 它的成员，4 付费一，5 Anthropic 的兜底
  await v.click(v.buttons('不再提供')[1]);
  ({ groups } = (await v.click(v.buttons('保存策略')[0]), lastSave(v.log).input));
  assert.deepEqual(Object.keys(groups.g.apis), [CHAT]);
  assert.deepEqual(groups.g.apis[CHAT].tiers.map(tier => tier.name), ['免费']);
});

test('编辑成员：只能选 kind 与协议一致的叶子，上下移、启用与停用、pool、删除；没有叶子时不能添加', async t => {
  const v = await open(t, [X]);
  const options = select => select.children.map(option => option.textContent);
  assert.deepEqual(options(v.labelled('叶子')[0]), ['Mac · 叶子一', 'rig · 叶子二'], '只有 Chat 的叶子');
  await v.click(v.buttons('添加成员')[0]);
  assert.equal(v.labelled('叶子').length, 3);
  assert.equal(v.labelled('叶子')[2].children.find(option => option.attrs.selected !== undefined).attrs.value, leafId(1), '新成员默认第一个同协议的叶子');
  await v.pick(v.labelled('叶子')[2], leafId(2));
  await v.type(v.labelled('型号')[2], 'm3');
  await v.type(v.labelled('额度池')[2], 'shared');
  await v.tick(v.box('启用')[0], false);
  await v.click(v.labelled('上移')[3]);   // tier 的上移是第 0 个；成员 m3 是第 3 个
  await v.click(v.labelled('下移')[1]);   // 第 0 个成员（m1，已停用）下移
  await v.click(v.buttons('保存策略')[0]);
  let members = lastSave(v.log).input.groups.g.apis[CHAT].tiers[0].members;
  assert.deepEqual(members.map(m => [m.model, m.leafId === leafId(1) ? 1 : 2, m.pool, m.enabled]), [['m3', 2, 'shared', true], ['m1', 1, undefined, false], ['m2', 2, undefined, true]]);
  await v.click(v.labelled('删除')[3]);   // 0 组，1 tier，2～4 三个成员
  await v.click(v.buttons('保存策略')[0]);
  members = lastSave(v.log).input.groups.g.apis[CHAT].tiers[0].members;
  assert.deepEqual(members.map(m => m.model), ['m3', 'm2']);
  const none = await open(t, [node('x', 'Mac', { local: true, leaves: LEAVES.filter(leaf => leaf.kind !== CHAT) })]);
  assert.equal(none.buttons('添加成员')[0].attrs.disabled, '');
  assert.ok(none.text().includes('没有这个协议的叶子，加不了成员'));
});

// 一台能变的节点：改它的版本与快照后再 feed，页面看到的记录与它的 status 一起变。
const mutable = (key, name, over) => ({ ...node(key, name, over) });
const publish = (v, n, version, spec) => { n.version = version; n.spec = spec; v.log.feed({ type: 'MODIFIED', id: `rec-${n.key}`, entry: entryOf(n) }); };

test('保存：带加载时的版本作 base；成功提示新版本，再保存的 base 是新版本；没改动时不能保存', async t => {
  const v = await open(t, [mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] })], { answers: { x: { save: () => ({ version: { generation: 4, editor: 'owner-x' } }) } } });
  await v.type(v.labelled('组名')[0], 'g1');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(lastSave(v.log).input.base, { generation: 3, editor: 'owner-x' });
  assert.deepEqual(lastSave(v.log).options, { timeout: 30_000 });
  assert.ok(v.text().includes('已保存，新版本是第 4 版'));
  assert.ok(!v.text().includes('有尚未保存的修改'));
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, '');
  await v.type(v.labelled('组名')[0], 'g2');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(lastSave(v.log).input.base, { generation: 4, editor: 'owner-x' });
  assert.equal(v.log.calls.length, 2);
});

test('保存冲突：提示「策略已被别处更新」，草稿不丢；点「重新加载」放弃修改、换成锚点最新的一版，之后的保存以新版本作 base', async t => {
  const x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] });
  const v = await open(t, [x], { answers: { x: { save: () => { throw refused('conflict', '本机的策略已经变了，请刷新后重试'); } } } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  assert.ok(v.text().includes('策略已被别处更新，你的修改没有保存'));
  assert.equal(v.labelled('组名')[0].attrs.value, 'mine', '不静默覆盖，也不丢草稿');
  assert.equal(v.buttons('放弃修改并重新加载').length, 1, '冲突提示带重新加载');
  publish(v, x, [4, 'owner-y'], { other: { tiers: free([[2, 'm9']]) } });
  await flush();
  assert.equal(v.labelled('组名')[0].attrs.value, 'mine', '记录变了也不动在编辑的草稿');
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'other');
  assert.ok(!v.text().includes('策略已被别处更新'));
  assert.ok(!v.text().includes('有尚未保存的修改'));
  v.host.log.calls.length = 0;
  await v.type(v.labelled('组名')[0], 'other2');
  v.nodes[0].version = [5, 'owner-x'];
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(lastSave(v.log).input.base, { generation: 4, editor: 'owner-y' });
});

test('校验：页面用 lib/policy.mjs 的规则，不通过就不发请求，错误原样展示；节点回的 invalid_input、write_failed 也原样展示', async t => {
  const answers = { x: { save: () => { throw refused('invalid_input', 'groups.g.apis.openai-completions.tiers[0].members[0].leafId 须为 UUID'); } } };
  const v = await open(t, [X], { answers });
  await v.type(v.labelled('组名')[0], 'bad name');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(v.log.calls, []);
  assert.match(v.classes('warn').map(n => n.textContent).join('|'), /不能保存：组名 "bad name" 不合规则/);
  await v.type(v.labelled('组名')[0], 'g');
  await v.click(v.buttons('添加组')[0]);
  await v.type(v.labelled('组名')[1], 'g');
  await v.click(v.buttons('保存策略')[0]);
  assert.ok(v.text().includes('不能保存：组名重复："g"'));
  await v.type(v.labelled('组名')[1], 'h');
  await v.click(v.buttons('提供此协议')[2]);   // g 的 Responses、Anthropic 在前，h 的 Chat 是第 2 个
  await v.click(v.buttons('添加 tier')[1]);
  await v.click(v.buttons('保存策略')[0]);
  assert.match(v.text(), /不能保存：groups\.h\.apis\.openai-completions\.tiers\[0\]\.name 须为非空字符串/);
  assert.deepEqual(v.log.calls, []);
  await v.type(v.labelled('tier 名称')[1], '免费');
  await v.click(v.buttons('保存策略')[0]);
  assert.equal(v.log.calls.length, 1, '本地校验通过才发给节点');
  assert.ok(v.text().includes('保存失败：groups.g.apis.openai-completions.tiers[0].members[0].leafId 须为 UUID'));
  v.host.log.calls.length = 0;
  const half = await open(t, [X], { answers: { x: { save: () => { throw refused('write_failed', '新策略 4 已在本机内存生效，但 policy.json 没写下', 'some'); } } } });
  await half.type(half.labelled('组名')[0], 'g3');
  await half.click(half.buttons('保存策略')[0]);
  assert.ok(half.text().includes('保存失败：新策略 4 已在本机内存生效，但 policy.json 没写下'));
  assert.equal(half.log.calls.length, 1);
});

test('超过记录大小上限也在本地拦下（validateSnapshot 的字节上限）', async t => {
  const huge = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`g${i}`, { tiers: [{ name: '免费', members: Array.from({ length: 64 }, (_, j) => [1, `${'m'.repeat(90)}${i}-${j}`]) }] }]));
  const v = await open(t, [node('x', 'Mac', { local: true, spec: huge })]);
  // 载入时未超限，填入标准型号后才超过 56 KiB。
  for (const input of v.labelled('标准型号')) await v.type(input, '型'.repeat(200));
  await v.click(v.buttons('保存策略')[0]);
  assert.match(v.text(), /不能保存：快照序列化后超过 \d+ 字节/);
  assert.deepEqual(v.log.calls, []);
});

test('保存时锚点连不上（确认什么也没写）：换下一个候选重试并提示；结果不明的（超时）不换、不重发，原样告诉人', async t => {
  const down = () => { throw refused('unavailable', '节点离线', 'none'); };
  let v = await open(t, [X, Y], { answers: { x: { save: down } } });
  await v.type(v.labelled('组名')[0], 'g2');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(v.log.calls.map(call => call.ref.id), ['rec-x', 'rec-y']);
  assert.ok(v.text().includes('已保存') && v.text().includes('Mac（节点离线） 没有回应，已换到 rig'));
  v = await open(t, [X, Y], { answers: { x: { save: () => { throw refused('timeout', '等不到回答', 'unknown'); } } } });
  await v.type(v.labelled('组名')[0], 'g2');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(v.log.calls.map(call => call.ref.id), ['rec-x'], '不重发');
  assert.ok(v.text().includes('保存结果未知：等不到回答') && v.text().includes('核对保存结果'));
  assert.ok(v.text().includes('Mac（等不到回答） 没有回应，已换到 rig'));
  assert.ok(v.text().includes('锚点：rig'), '那个节点被标为连不上，锚点换到下一个可达的');
  assert.equal(v.labelled('组名')[0].attrs.value, 'g2', '草稿留着');
  assert.ok(v.text().includes('有尚未保存的修改'));
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, '', '核对前不能再保存');
  await v.click(v.buttons('刷新')[0]);
  assert.equal(v.buttons('核对保存结果').length, 1, '刷新不顶替核对');
  await v.click(v.buttons('拉取型号')[0]);
  assert.deepEqual([...new Set(v.log.queries.slice(1).map(q => q.ref.id))], ['rec-y'], '之后的 status、models 都不再找原节点');
  assert.equal(v.log.calls.length, 1);
});

test('保存进行中又改了草稿：成功只清掉已提交的那一版，新的修改仍是未保存，再保存带新版本作 base', async t => {
  const reply = deferred();
  const v = await open(t, [X], { answers: { x: { save: () => reply.promise } } });
  await v.type(v.labelled('组名')[0], 'A');
  await v.click(v.buttons('保存策略')[0]);
  assert.equal(v.buttons('保存中…')[0].attrs.disabled, '');
  await v.type(v.labelled('组名')[0], 'B');
  assert.deepEqual(Object.keys(v.log.calls[0].input.groups), ['A']);
  reply.resolve({ version: { generation: 4, editor: 'owner-x' } });
  await flush();
  assert.ok(v.text().includes('已保存，新版本是第 4 版；保存期间又有新的修改，还没保存'));
  assert.ok(v.text().includes('有尚未保存的修改'));
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, undefined);
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([Object.keys(lastSave(v.log).input.groups), lastSave(v.log).input.base], [['B'], { generation: 4, editor: 'owner-x' }]);
  assert.ok(!v.text().includes('有尚未保存的修改'));
});

test('全新空间（节点的记录是 version 为 null 的空策略）：页面照样连上它作锚点，空草稿加 base: null 保存第一份策略', async t => {
  const fresh = node('x', 'Mac', { local: true, version: null, spec: {} });
  const v = await open(t, [fresh, node('y', 'rig', { version: null, spec: {}, refreshedAt: NOW - 1000 })]);
  assert.deepEqual(v.log.queries.map(q => [q.ref.id, q.operation]), [['rec-x', 'status']]);
  assert.equal(v.classes('version').length, 0);
  assert.deepEqual(v.classes('node').map(row => [row.textContent.includes('还没有策略'), row.textContent.includes('落后')]), [[true, false], [true, false]]);
  assert.ok(v.text().includes('还没有逻辑模型组'));
  await v.click(v.buttons('添加组')[0]);
  await v.type(v.labelled('组名')[0], 'first');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([lastSave(v.log).ref.id, lastSave(v.log).input], ['rec-x', { groups: { first: { paidFallback: false, apis: {} } }, base: null }]);
  assert.ok(v.text().includes('已保存，新版本是第 1 版'));
});

test('已有策略的空间里，还没有策略的节点显示为落后，锚点仍优先本机', async t => {
  const v = await open(t, [node('x', 'Mac', { local: true, version: null, spec: {} }), Y]);
  assert.deepEqual(v.classes('node').map(row => row.textContent.includes('落后')), [true, false]);
  assert.equal(v.classes('version')[0].textContent, '当前最高策略版本：第 3 版 · 编辑者 Mac');
  assert.deepEqual(v.log.queries.map(q => q.ref.id), ['rec-x']);
  assert.equal(v.classes('card group').length, 0, '本机还没有策略：草稿是空的');
});

test('记录变化只重画顶部：正在编辑的草稿、输入框与拉到的型号不受影响', async t => {
  const v = await open(t, [X, Y]);
  const input = v.labelled('组名')[0];
  await v.type(input, 'typing');
  v.log.feed({ type: 'MODIFIED', id: 'rec-y', entry: entryOf({ ...Y, cooldowns: 7, refreshedAt: NOW }) });
  await flush();
  assert.ok(v.classes('node').some(row => row.textContent.includes('冷却 7')));
  assert.equal(v.labelled('组名')[0], input, '编辑区没有被重画');
  assert.equal(input.attrs.value, 'g', '草稿在对象里，输入框的 value 属性是画出来时的');
  await v.click(v.buttons('保存策略')[0]);
  assert.ok(Object.hasOwn(lastSave(v.log).input.groups, 'typing'));
  v.log.feed({ type: 'DELETED', id: 'rec-y', entry: entryOf(Y) });
  await flush();
  assert.equal(v.classes('node').length, 1);
});

test('锚点的记录没了：换到别的节点；锚点已应用的版本还没同步到页面时不给编辑，记录一到自动载入', async t => {
  const x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] });
  const v = await open(t, [x, mutable('y', 'rig', { version: [2, 'owner-x'] })], { answers: { x: { status: () => ({ ...statusOf(x), version: { generation: 4, editor: 'owner-x' } }) } } });
  assert.ok(v.text().includes('还没同步到本页'));
  assert.equal(v.classes('card group').length, 0);
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, '');
  assert.equal(v.buttons('添加组').length, 0);
  publish(v, x, [4, 'owner-x'], { late: { tiers: free([[1, 'm']]) } });
  await flush();
  assert.equal(v.labelled('组名')[0].attrs.value, 'late');
  assert.ok(!v.text().includes('还没同步到本页'));
  v.log.feed({ type: 'DELETED', id: 'rec-x', entry: entryOf(x) });
  await flush();
  assert.ok(v.text().includes('锚点：rig'));
  assert.equal(v.log.queries.at(-1).ref.id, 'rec-y');
});

test('成员的叶子不在锚点的叶子表里：下拉里写「未知叶子」，不能拉型号', async t => {
  const v = await open(t, [node('x', 'Mac', { local: true, leaves: LEAVES.slice(1) })]);
  const select = v.labelled('叶子')[0];
  assert.equal(select.children.at(-1).textContent, `未知叶子 ${leafId(1).slice(0, 8)}`);
  assert.equal(select.children.at(-1).attrs.selected, '');
  assert.equal(v.page.all(n => n.attrs?.['aria-label'] === '型号')[0] && v.buttons('拉取型号').filter(b => b.attrs.disabled === '').length, 1, '成员行上的拉取按钮是灰的，叶子区的不是');
});

test('诊断：锚点的生效冷却（范围、key、剩余时间、原因）与最近路由记录（时间、组、协议、叶子与型号、费用层、状态码、耗时、切换），并注明是锚点本机的信息', async t => {
  const recent = [
    { at: NOW - 60_000, group: 'g', api: CHAT, leafId: leafId(1), model: 'm1', tier: '免费', cost: 'free', status: 200, ms: 120, switched: false },
    { at: NOW - 5000, group: 'smart', api: ANT, leafId: leafId(3), model: 'claude-x', tier: '付费', cost: 'paid', status: 429, ms: 800, switched: true },
    { at: NOW - 1000, group: 'g', api: RESP, leafId: null, model: null, tier: null, cost: null, status: 503, ms: 3, switched: false },
  ];
  const cooldownItems = [{ scope: 'leaf', key: leafId(2), until: NOW + 125_000, reason: 'HTTP 503' }, { scope: 'pool', key: 'shared', until: NOW + 30_000, reason: 'HTTP 429' }];
  const v = await open(t, [node('x', 'Mac', { local: true, recent, cooldownItems })]);
  const diag = v.classes('diag')[0].textContent;
  assert.ok(diag.includes('这是锚点 Mac 这台机器的本地信息'));
  assert.deepEqual(v.classes('row').map(row => row.textContent), ['叶子 叶子二剩余 2 分 5 秒 · HTTP 503', '额度池 shared剩余 30 秒 · HTTP 429']);
  assert.deepEqual(v.classes('route').map(row => row.textContent), [
    '03:29:59 g · Responses无可用叶子 · 503 · 3 毫秒',
    '03:29:55 smart · Anthropic · 切换过叶子三 · claude-x · 付费（付费） · 429 · 800 毫秒',
    '03:29:00 g · Chat叶子一 · m1 · 免费（免费） · 200 · 120 毫秒',
  ], '最新的在前');
});

test('诊断的新版路由记录：关联号、流中断、预算与跳过提示，折叠的逐候选轨迹；旧版缺省这些字段的记录照旧显示', async t => {
  const step = (action, fields) => ({ action, leafId: leafId(1), model: 'm1', tier: '免费', cost: 'free', ...fields });
  const recent = [
    { at: NOW - 90_000, group: 'g', api: CHAT, leafId: leafId(1), model: 'm1', tier: '免费', cost: 'free', status: 200, ms: 120, switched: false },
    { at: NOW - 60_000, group: 'g', api: CHAT, leafId: leafId(2), model: 'm2', tier: '免费', cost: 'free', status: 200, ms: 300, switched: true, requestId: 'abc123def456', attempts: 2, skipped: 1, budgetExhausted: false, streamBroken: false, steps: [
      step('skipped', { reason: 'offline', leafId: leafId(3) }),
      step('failed', { outcome: 'http_error', status: 503, ms: 80, cooldownScope: 'leaf', cooldownKind: 'transient' }),
      step('forwarded', { leafId: leafId(2), model: 'm2', status: 200, ms: 5 })] },
    { at: NOW - 30_000, group: 'g', api: CHAT, leafId: leafId(1), model: 'm1', tier: '免费', cost: 'free', status: 200, ms: 900, switched: false, requestId: 'f00d00001111', attempts: 1, skipped: 0, budgetExhausted: false, streamBroken: true, steps: [step('forwarded', { status: 200, ms: 4 })] },
    { at: NOW - 20_000, group: 'g', api: CHAT, leafId: null, model: null, tier: null, cost: null, status: 499, ms: 15, switched: false, requestId: 'cafe00002222', attempts: 1, skipped: 0, budgetExhausted: false, streamBroken: false, steps: [step('failed', { outcome: 'aborted', ms: 15 })] },
    { at: NOW - 10_000, group: 'g', api: CHAT, leafId: null, model: null, tier: null, cost: null, status: 503, ms: 7, switched: true, requestId: 'beef00003333', attempts: 1, skipped: 2, budgetExhausted: true, streamBroken: false, steps: [
      step('failed', { outcome: 'quota_exhausted', status: 429, ms: 3, cooldownScope: 'pool', cooldownKind: 'quota' }),
      step('skipped', { reason: 'cooldown', leafId: leafId(2), cooldownScope: 'pool', cooldownKind: 'transient' }),
      step('skipped', { reason: 'budget_attempts', leafId: leafId(3) })] },
  ];
  const v = await open(t, [node('x', 'Mac', { local: true, recent })]);
  const routes = v.classes('route');
  assert.deepEqual(routes.map(row => row.textContent.split('逐候选轨迹')[0]), [
    '03:29:50 g · Chat · 切换过 · #beef00003333无可用叶子 · 503 · 7 毫秒触达尝试预算 · 跳过 2 个候选',
    '03:29:40 g · Chat · #cafe00002222客户端取消 · 499 · 15 毫秒',
    '03:29:30 g · Chat · #f00d00001111叶子一 · m1 · 免费（免费） · 200 · 900 毫秒流中途中断',
    '03:29:00 g · Chat · 切换过 · #abc123def456叶子二 · m2 · 免费（免费） · 200 · 300 毫秒跳过 1 个候选 · 尝试 2 次',
    '03:28:30 g · Chat叶子一 · m1 · 免费（免费） · 200 · 120 毫秒',
  ]);
  const detailsOf = row => v.page.all(n => n.tag === 'details', row)[0];
  assert.deepEqual(routes.map(row => detailsOf(row)?.attrs.open), [undefined, undefined, undefined, undefined, undefined]);
  assert.deepEqual(routes.map(row => Boolean(detailsOf(row))), [true, true, true, true, false], '有切换、跳过、失败或流中断的才带轨迹；旧记录没有');
  assert.deepEqual(v.page.all(n => n.tag === 'summary', routes[3]).map(n => n.textContent), ['逐候选轨迹（3 步）']);
  const linesOf = row => v.page.all(n => n.attrs?.class === 'step-line', row).map(line => line.textContent);
  assert.deepEqual(linesOf(routes[3]), [
    '离线、停用或未就绪，跳过 · 叶子三 · m1',
    '失败：HTTP 错误，冷却叶子 · 叶子一 · m1 · 503 · 80 毫秒',
    '已转发 · 叶子二 · m2 · 200 · 5 毫秒',
  ]);
  assert.deepEqual(linesOf(routes[0]), [
    '失败：配额耗尽，冷却额度池 · 叶子一 · m1 · 429 · 3 毫秒',
    '冷却中，跳过（额度池 · 可重试） · 叶子二 · m1',
    '尝试次数已达上限，未尝试 · 叶子三 · m1',
  ]);
  assert.deepEqual(linesOf(routes[1]), ['失败：客户端取消 · 叶子一 · m1 · 15 毫秒']);
  assert.deepEqual(linesOf(routes[2]), ['已转发 · 叶子一 · m1 · 200 · 4 毫秒']);
  // 展开状态按关联号记着，重绘后保持。
  detailsOf(routes[3]).fire('toggle', { target: { open: true } });
  await v.click(v.buttons('刷新').at(-1));
  assert.equal(detailsOf(v.classes('route')[3]).attrs.open, '');
  assert.equal(detailsOf(v.classes('route')[0]).attrs.open, undefined);
});

test('样式只用宿主主题变量：每个颜色字面量都是 var(--coda-*, 兜底) 里的兜底', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../../../plugins/model-router/view/style.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const bare = css.replace(/var\(--coda-[a-z-]+,[^)]*\)/g, '').match(/#[0-9a-f]{3,8}\b|rgba?\([^)]*\)/gi);
  assert.equal(bare, null, `不经变量的颜色：${bare}`);
  assert.ok(!/color-scheme|prefers-color-scheme/.test(css));
});

test('改到一半锚点换了：草稿与 base 都留着（保存时由新锚点判断冲突）；没改过的草稿则换成新锚点的那一版', async t => {
  const v = await open(t, [X, Y]);
  await v.type(v.labelled('组名')[0], 'typing');
  v.host.down.add('x');
  await v.click(v.buttons('刷新')[0]);
  assert.ok(v.text().includes('锚点：rig'));
  assert.ok(v.text().includes('有尚未保存的修改'));
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([lastSave(v.log).ref.id, Object.keys(lastSave(v.log).input.groups)], ['rec-y', ['typing']]);
  const clean = await open(t, [X, mutable('y', 'rig', { version: [3, 'owner-x'], spec: { other: { tiers: free([[2, 'm']]) } } })]);
  clean.host.down.add('x');
  await clean.click(clean.buttons('刷新')[0]);
  assert.equal(clean.labelled('组名')[0].attrs.value, 'other');
});

// ——— 来源页签 ———
const GEMINI = 'google-gemini', DECISIONS = 'decisions', SYSTEM_ONE = 'system-one';
const src = (n, over) => ({ recordId: leafId(10 + n), id: `s${n}`, name: `来源${n}`, protocol: CHAT, baseUrlHost: 'api.example.com', authMode: 'configured', models: [], capabilities: ['text'], enabled: true, keySet: true, configRevision: 1,
  owner: 'owner-x', location: 'Mac', local: true, offline: false, ready: true, ...over });
const rig = { owner: 'owner-y', location: 'rig', local: false, offline: true };
const XSS = 'F <img src=x onerror=alert(1)>';
// 全空间 6 种协议各一条：Mac 的 Chat、Responses、Gemini；rig（离线）的 Anthropic、Decisions（没配 Key、已停用、有 lastError）、System One（免鉴权、名字带标签）。
const SOURCES = [
  src(1, { name: 'A 聊天', models: ['gpt-x', 'gpt-y'], configRevision: 3 }),
  src(2, { name: 'B 响应', protocol: RESP }),
  src(3, { name: 'C 双子星', protocol: GEMINI }),
  src(4, { ...rig, name: 'D 克劳德', protocol: ANT, ready: false, baseUrlHost: 'claude.example.com:8443' }),
  src(5, { ...rig, name: 'E 决策', protocol: DECISIONS, keySet: false, enabled: false, ready: false, lastError: '拉不到型号列表：HTTP 401' }),
  src(6, { ...rig, name: XSS, protocol: SYSTEM_ONE, authMode: 'none', keySet: false }),
];
// 持有机上 source-admin 回的完整公共条目（含地址、鉴权方式与 headers）。
const entry = (n, over) => ({ ...src(n), baseUrl: 'https://api.example.com/v1', authMode: 'default', models: [], headers: {}, extraBody: {}, ...over });
const SECRET = 'sk-live-0123456789';

// 假的 fetch：记录每个发往 coda-view://service/source-admin 的请求；`entries` 是各持有机（owner）的 GET /sources 回答，`replies` 按 `METHOD /路径` 覆盖回答（函数收 body、owner，回 [状态, JSON] 或 JSON）。
function fakeAdmin(t, { entries = {}, replies = {} } = {}) {
  const calls = [], saved = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url), owner = parsed.searchParams.get('coda-machine'), body = init.body === undefined ? undefined : JSON.parse(init.body);
    const path = parsed.pathname.replace('/source-admin', ''), key = `${init.method} ${path}`;
    calls.push({ url, owner, path, method: init.method, body, headers: init.headers });
    const standard = {
      'GET /sources': () => ({ sources: entries[owner] ?? [] }),
      'POST /sources': () => { const { apiKeyAction, apiKey, ...config } = body; return { recordId: leafId(90), ...config, keySet: apiKeyAction === 'set', configRevision: 2 }; },
      'POST /sources/delete': () => ({ id: body.target.id, recordId: leafId(90), deleted: true }),
      'POST /sources/models': () => ({ ids: ['m-a', 'm-b'] }),
      'POST /sources/test': () => ({ ok: true, status: 200, models: ['m-a'], latencyMs: 42 }),
    };
    const reply = await (replies[key] ?? standard[key])(body, owner), [status, data] = Array.isArray(reply) ? reply : [200, reply];
    return { ok: status < 400, status, json: async () => data };
  };
  t.after(() => { globalThis.fetch = saved; });
  return { calls, last: () => calls.at(-1), posts: () => calls.filter(call => call.method === 'POST') };
}
const tabsOf = v => v.page.all(n => n.attrs?.role === 'tab');
const cards = v => v.page.all(n => n.attrs?.class?.startsWith('card source'));
const inCard = (v, card, label) => v.page.all(n => n.tag === 'button' && n.textContent === label, card);
async function openSources(t, list = [node('x', 'Mac', { local: true, sources: SOURCES }), Y], options = {}) {
  const admin = fakeAdmin(t, options.admin);
  const v = await open(t, list, options);
  await v.click(tabsOf(v)[1]);
  return Object.assign(v, { admin });
}
const statusCount = v => v.log.queries.filter(q => q.operation === 'status').length;

test('双页签：默认停在「路由组」，页签带数量；切到「来源」显示全空间总览，切回不丢编辑中的草稿', async t => {
  const admin = fakeAdmin(t);
  const v = await open(t, [node('x', 'Mac', { local: true, sources: SOURCES }), Y]);
  assert.deepEqual(tabsOf(v).map(tab => [tab.textContent, tab.attrs['aria-selected']]), [['路由组1', 'true'], ['来源6', 'false']]);
  assert.ok(v.text().includes('逻辑模型组') && !v.text().includes('全空间来源'));
  assert.deepEqual(admin.calls, [], '没打开「来源」之前不碰 source-admin');
  await v.type(v.labelled('组名')[0], 'typed');
  await v.click(tabsOf(v)[1]);
  assert.ok(v.text().includes('全空间来源') && !v.text().includes('逻辑模型组'));
  assert.deepEqual(tabsOf(v).map(tab => tab.attrs['aria-selected']), ['false', 'true']);
  await v.click(tabsOf(v)[0]);
  assert.ok(v.text().includes('逻辑模型组') && !v.text().includes('全空间来源'));
  assert.equal(v.labelled('组名')[0].attrs.value, 'g');
  await v.click(v.buttons('保存策略')[0]);
  assert.ok(Object.hasOwn(lastSave(v.log).input.groups, 'typed'), '草稿仍在');
});

test('来源总览：按持有机分组列出 6 种协议的全部连接，标出在线、启用、就绪、Key、型号数、配置版本与最近错误；外来文字只当文字', async t => {
  const v = await openSources(t);
  assert.deepEqual(v.classes('place').map(place => place.children[0].textContent), ['Mac本机', 'rig离线']);
  const texts = cards(v).map(card => card.textContent);
  assert.equal(texts.length, 6);
  const [a, b, c, d, e, f] = texts;
  assert.ok(a.includes('A 聊天') && a.includes('OpenAI Chat') && a.includes('在线') && a.includes('已启用') && a.includes('就绪') && a.includes('已配 Key') && a.includes('s1 · api.example.com · 2 个型号 · 配置第 3 版'));
  assert.ok(b.includes('OpenAI Responses') && c.includes('Google Gemini'));
  assert.ok(d.includes('Anthropic Messages') && d.includes('持有机离线') && d.includes('未就绪') && d.includes('claude.example.com:8443'));
  assert.ok(!e.includes('System One') && e.includes('OpenRouter Decisions') && e.includes('已停用') && e.includes('未配 Key') && e.includes('最近一次探测失败：拉不到型号列表：HTTP 401'));
  assert.ok(f.includes('vLLM-SR System One') && f.includes('免鉴权') && f.includes(XSS), '标签原样当文字');
  assert.equal(v.page.all(n => n.tag === 'img').length, 0);
  assert.ok(!a.includes('最近一次探测失败'));
  assert.equal(v.classes('card source off').length, 1, '已停用的淡显');
});

test('来源总览为空：给出引导；没有节点时「新建」不可用', async t => {
  const v = await openSources(t, [node('x', 'Mac', { local: true })]);
  assert.ok(v.text().includes('空间里还没有来源'));
  assert.equal(cards(v).length, 0);
  assert.deepEqual(tabsOf(v).map(tab => tab.textContent), ['路由组1', '来源0']);
});

test('目标持有机：默认本机，列出各节点；读取与写入都发往 coda-view://service/source-admin/…?coda-machine=<owner>，换目标就换持有机', async t => {
  const entries = { 'owner-x': [entry(1), entry(2, { protocol: RESP })], 'owner-y': [entry(4, { owner: 'owner-y', protocol: ANT })] };
  const v = await openSources(t, undefined, { admin: { entries } });
  const select = v.labelled('目标持有机')[0];
  assert.deepEqual(select.children.map(option => [option.attrs.value, option.textContent, option.attrs.selected]), [['owner-x', 'Mac（本机）', ''], ['owner-y', 'rig', undefined]]);
  assert.deepEqual(v.admin.calls.map(call => [call.method, call.url]), [['GET', 'coda-view://service/source-admin/sources?coda-machine=owner-x']]);
  assert.ok(v.text().includes('Mac 上有 2 条来源配置'));
  await v.pick(select, 'owner-y');
  assert.equal(v.admin.last().url, 'coda-view://service/source-admin/sources?coda-machine=owner-y');
  assert.ok(v.text().includes('rig 上有 1 条来源配置'));
  await v.click(v.buttons('新建 Source')[0]);
  assert.ok(v.text().includes('写入目标持有机：rig'));
  await v.pick(v.labelled('目标持有机')[0], 'owner-x');
  assert.ok(v.text().includes('写入目标持有机：Mac'), '新建跟着目标走');
  assert.deepEqual(v.admin.calls.map(call => call.owner), ['owner-x', 'owner-y', 'owner-x']);
});

test('读不到持有机的配置：写出原因，不影响总览与新建', async t => {
  const v = await openSources(t, undefined, { admin: { replies: { 'GET /sources': () => [403, { error: { message: '管理入口仅供本机调用' } }] } } });
  assert.ok(v.text().includes('读不到 Mac 的配置：管理入口仅供本机调用'));
  assert.equal(cards(v).length, 6);
  await v.click(v.buttons('新建 Source')[0]);
  assert.equal(v.labelled('标识 id').length, 1);
  v.admin.calls.length = 0;
  await v.click(v.buttons('编辑')[0]);
  assert.ok(v.text().includes('读不到 Mac 上的配置：管理入口仅供本机调用'));
  assert.equal(v.admin.calls.length, 1);
});

test('新建 Source：6 种协议下拉联动默认鉴权说明，header 才有鉴权头，型号逗号或换行分隔，headers 与 extraBody 是 JSON 对象；Key 用 set 发给 source-admin，保存后清空', async t => {
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-y': [] } } });
  await v.pick(v.labelled('目标持有机')[0], 'owner-y');
  await v.click(v.buttons('新建 Source')[0]);
  const protocols = v.labelled('协议')[0];
  assert.deepEqual(protocols.children.map(option => option.attrs.value), [RESP, CHAT, ANT, GEMINI, DECISIONS, SYSTEM_ONE]);
  assert.deepEqual(v.labelled('鉴权方式')[0].children.map(option => option.attrs.value), ['default', 'bearer', 'header', 'none']);
  assert.ok(v.text().includes('协议默认鉴权：Authorization: Bearer <Key>') && v.text().includes('直连路径后缀：/chat/completions'));
  await v.pick(protocols, ANT);
  assert.ok(v.text().includes('协议默认鉴权：x-api-key: <Key>') && v.text().includes('直连路径后缀：/messages'));
  await v.pick(protocols, GEMINI);
  assert.ok(v.text().includes('协议默认鉴权：x-goog-api-key: <Key>') && v.text().includes('直连路径后缀：/models/<model>:generateContent'));
  assert.equal(v.labelled('鉴权头名').length, 0);
  await v.pick(v.labelled('鉴权方式')[0], 'header');
  assert.equal(v.labelled('鉴权头名').length, 1);
  await v.pick(v.labelled('鉴权方式')[0], 'none');
  assert.ok(v.text().includes('免鉴权') && v.labelled('API Key').length === 0, '免鉴权不要 Key');
  await v.pick(v.labelled('鉴权方式')[0], 'header');
  const key = v.labelled('API Key')[0];
  assert.equal(key.attrs.type, 'password');
  await v.type(v.labelled('标识 id')[0], 'g-1');
  await v.type(v.labelled('名称')[0], ' 双子星 ');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://g.example.com/v1beta');
  await v.type(v.labelled('鉴权头名')[0], 'X-Team-Key');
  await v.type(v.labelled('型号列表')[0], 'gem-1, gem-2\ngem-3，gem-4,,');
  await v.type(v.labelled('额外请求头 headers')[0], '{"x-team": "a"}');
  await v.type(v.labelled('额外请求体 extraBody')[0], '{"temperature": 0.2}');
  await v.tick(v.box('视觉')[0], false);
  await v.tick(v.box('启用')[0], false);
  key.value = SECRET;
  await v.type(key, SECRET);
  await v.click(v.buttons('新建来源')[0]);
  const [post] = v.admin.posts();
  assert.deepEqual([post.url, post.method, post.headers], ['coda-view://service/source-admin/sources?coda-machine=owner-y', 'POST', { 'content-type': 'application/json' }]);
  assert.deepEqual(post.body, {
    id: 'g-1', name: ' 双子星 ', protocol: GEMINI, baseUrl: 'https://g.example.com/v1beta', authMode: 'header', authHeader: 'X-Team-Key', models: ['gem-1', 'gem-2', 'gem-3', 'gem-4'],
    headers: { 'x-team': 'a' }, extraBody: { temperature: 0.2 }, capabilities: ['text', 'structured'], enabled: false, apiKeyAction: 'set', apiKey: SECRET, createOnly: true,
  });
  assert.ok(v.text().includes('已新建「 双子星 」到 rig（配置第 2 版）'));
  assert.equal(v.labelled('标识 id').length, 0, '保存后表单收起');
  assert.equal(key.value, '', '密码框被清空');
  // 密文隔离：只经 source-admin 的这一次请求体；coda.call / query 的入参、页面文字里都没有。
  assert.ok(!JSON.stringify([v.log.queries, v.log.calls]).includes(SECRET));
  assert.ok(!v.text().includes(SECRET));
  assert.ok(v.admin.calls.every(call => !call.url.includes(SECRET)), '不进查询串');
  assert.deepEqual(v.admin.calls.map(call => [call.method, call.path]).slice(-1), [['GET', '/sources']], '保存后重读持有机的列表');
  const before = statusCount(v);
  assert.ok(before >= 2, '并重读锚点的 status');
  // 再开一个新表单什么 Key 都不填：发 keep，不带 apiKey。
  await v.click(v.buttons('新建 Source')[0]);
  await v.type(v.labelled('标识 id')[0], 'g-2');
  await v.type(v.labelled('名称')[0], '第二个');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'http://127.0.0.1:8000');
  await v.click(v.buttons('新建来源')[0]);
  assert.deepEqual([v.admin.posts()[1].body.apiKeyAction, Object.hasOwn(v.admin.posts()[1].body, 'apiKey'), Object.hasOwn(v.admin.posts()[1].body, 'authHeader'), v.admin.posts()[1].body.createOnly], ['keep', false, false, true]);
  assert.equal(statusCount(v), before + 1);
});

test('表单校验：headers、extraBody 不是 JSON 对象，或同时清除与设置 Key，都不发请求；保存失败原样展示且保留已填的内容', async t => {
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [entry(1)] }, replies: { 'POST /sources': () => [400, { error: { message: 'baseUrl 不是合法的 URL' } }] } } });
  await v.click(v.buttons('编辑')[0]);
  await v.type(v.labelled('额外请求头 headers')[0], 'not json');
  await v.click(v.buttons('保存')[0]);
  assert.ok(v.text().includes('headers 不是合法的 JSON'));
  await v.type(v.labelled('额外请求头 headers')[0], '');
  await v.type(v.labelled('额外请求体 extraBody')[0], '[1]');
  await v.click(v.buttons('保存')[0]);
  assert.ok(v.text().includes('extraBody 须为 JSON 对象'));
  await v.type(v.labelled('额外请求体 extraBody')[0], '{}');
  await v.tick(v.box('清除已配置的 Key')[0], true);
  await v.type(v.labelled('API Key')[0], SECRET);
  await v.click(v.buttons('保存')[0]);
  assert.ok(v.text().includes('不能同时清除 Key 和设置新 Key'));
  assert.deepEqual(v.admin.posts(), []);
  await v.tick(v.box('清除已配置的 Key')[0], false);
  await v.click(v.buttons('保存')[0]);
  assert.equal(v.admin.posts().length, 1);
  assert.ok(v.text().includes('保存失败：baseUrl 不是合法的 URL'));
  assert.equal(v.labelled('标识 id').length, 1, '表单还在');
  assert.equal(v.buttons('保存').length, 1, '可以改了再试');
});

test('编辑：读持有机的完整配置填表，id 只读，Key 显示已配置；留空保存发 keep，填新值发 set，勾「清除」发 clear，请求都不带 Key 以外的密文', async t => {
  const full = entry(1, { headers: { 'x-team': 'a' }, extraBody: { top_p: 0.5 }, models: ['gpt-x', 'gpt-y'], authMode: 'header', authHeader: 'x-key' });
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [full, entry(2, { keySet: false })] } } });
  v.admin.calls.length = 0;
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  assert.deepEqual(v.admin.calls.map(call => [call.method, call.url]), [['GET', 'coda-view://service/source-admin/sources?coda-machine=owner-x']]);
  assert.ok(v.text().includes('编辑 s1') && v.text().includes('写入目标持有机：Mac'));
  assert.equal(v.labelled('标识 id')[0].attrs.readonly, '');
  assert.equal(v.labelled('标识 id')[0].attrs.value, 's1');
  assert.equal(v.labelled('鉴权头名')[0].attrs.value, 'x-key');
  assert.equal(v.labelled('型号列表')[0].textContent, 'gpt-x\ngpt-y');
  assert.equal(v.labelled('额外请求头 headers')[0].textContent, JSON.stringify({ 'x-team': 'a' }, null, 2));
  assert.match(v.labelled('API Key')[0].attrs.placeholder, /已配置；留空保留原 Key/);
  assert.equal(v.labelled('API Key')[0].attrs.type, 'password');
  assert.equal(v.labelled('API Key')[0].attrs.value, undefined, '不回显');
  await v.type(v.labelled('名称')[0], '改名');
  await v.click(v.buttons('保存')[0]);
  const [keep] = v.admin.posts();
  assert.equal(keep.url, 'coda-view://service/source-admin/sources?coda-machine=owner-x');
  assert.equal(Object.hasOwn(keep.body, 'createOnly'), false, '编辑不带 createOnly');
  assert.equal(keep.body.expectedRevision, full.configRevision, '编辑带打开表单时的 configRevision');
  assert.deepEqual([keep.body.id, keep.body.name, keep.body.apiKeyAction, Object.hasOwn(keep.body, 'apiKey'), keep.body.headers, keep.body.extraBody, keep.body.models], ['s1', '改名', 'keep', false, { 'x-team': 'a' }, { top_p: 0.5 }, ['gpt-x', 'gpt-y']]);
  assert.ok(v.text().includes('已保存「改名」到 Mac'));
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  await v.type(v.labelled('API Key')[0], SECRET);
  await v.click(v.buttons('保存')[0]);
  assert.deepEqual([v.admin.posts()[1].body.apiKeyAction, v.admin.posts()[1].body.apiKey], ['set', SECRET]);
  await v.click(inCard(v, cards(v)[1], '编辑')[0]);
  assert.match(v.labelled('API Key')[0].attrs.placeholder, /未配置；填写后设置/);
  assert.equal(v.box('清除已配置的 Key').length, 0, '没配过 Key 不给清除');
  await v.click(v.buttons('取消')[0]);
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  await v.tick(v.box('清除已配置的 Key')[0], true);
  await v.click(v.buttons('保存')[0]);
  assert.deepEqual([v.admin.posts()[2].body.apiKeyAction, Object.hasOwn(v.admin.posts()[2].body, 'apiKey')], ['clear', false]);
  assert.ok(!JSON.stringify([v.log.queries, v.log.calls]).includes(SECRET));
  assert.ok(!v.text().includes(SECRET));
  assert.equal(v.admin.posts().length, 3);
});

test('编辑别的机器的来源：写入目标锁定为它的持有机', async t => {
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-y': [entry(4, { owner: 'owner-y', protocol: ANT })] } } });
  await v.click(inCard(v, cards(v)[3], '编辑')[0]);
  assert.equal(v.admin.last().owner, 'owner-y');
  assert.ok(v.text().includes('写入目标持有机：rig'));
  await v.click(v.buttons('保存')[0]);
  assert.equal(v.admin.posts()[0].owner, 'owner-y');
  assert.equal(v.admin.posts()[0].body.protocol, ANT);
});

test('单条动作：测试连接、拉取型号发往这条来源的持有机，就地展示结果与耗时；失败原样展示', async t => {
  const entries = { 'owner-x': SOURCES.filter(source => source.owner === 'owner-x') };
  const v = await openSources(t, undefined, { admin: { entries, replies: { 'POST /sources/models': (body, owner) => (owner === 'owner-y' ? [502, { error: { message: '拉不到型号列表：HTTP 500' } }] : { ids: ['m-a', 'm-b'] }),
    'POST /sources/test': (body, owner) => (owner === 'owner-y' ? { ok: false, status: 401, latencyMs: 7, error: 'HTTP 401' } : body.id === 's2' ? { ok: true, checked: 'config', latencyMs: 1, models: [] } : { ok: true, status: 200, models: ['m-a'], latencyMs: 42 }) } } });
  v.admin.calls.length = 0;
  await v.click(inCard(v, cards(v)[0], '测试连接')[0]);
  assert.deepEqual([v.admin.last().url, v.admin.last().body], ['coda-view://service/source-admin/sources/test?coda-machine=owner-x', { id: 's1' }]);
  assert.ok(cards(v)[0].textContent.includes('连接成功 · HTTP 200 · 42 毫秒 · 1 个型号：m-a'));
  await v.click(inCard(v, cards(v)[0], '拉取型号')[0]);
  assert.deepEqual([v.admin.last().url, v.admin.last().body], ['coda-view://service/source-admin/sources/models?coda-machine=owner-x', { id: 's1' }]);
  assert.ok(cards(v)[0].textContent.includes('2 个型号：m-a、m-b') && !cards(v)[0].textContent.includes('连接成功'), '同一条的结果只留最近一次');
  await v.click(inCard(v, cards(v)[1], '测试连接')[0]);
  assert.ok(cards(v)[1].textContent.includes('配置与鉴权齐备 · 1 毫秒'));
  await v.click(inCard(v, cards(v)[3], '测试连接')[0]);
  assert.equal(v.admin.last().owner, 'owner-y');
  assert.ok(cards(v)[3].textContent.includes('连接失败 · HTTP 401 · 7 毫秒 · HTTP 401'));
  await v.click(inCard(v, cards(v)[3], '拉取型号')[0]);
  assert.ok(cards(v)[3].textContent.includes('拉取型号失败：拉不到型号列表：HTTP 500'));
});

// 同一台 Mac 上 s1 的配置列表与目录可独立换版，测试回包由用例逐笔放行。
const original = entry(1, { name: '旧来源', configRevision: 3 });
const rebuilt = entry(1, { name: '新来源', configRevision: 4, baseUrl: 'https://new.example.com/v1', baseUrlHost: 'new.example.com' });
const connected = model => ({ ok: true, status: 200, latencyMs: 13, models: [model] });
async function savedTests(t, published, replies = {}, initial = original) {
  const requests = [], entries = { 'owner-x': [initial] };
  const mac = node('x', 'Mac', { local: true, sources: published ? [initial] : [] });
  const v = await openSources(t, [mac], { admin: { entries, replies: {
    'POST /sources/test': () => { const request = deferred(); requests.push(request); return request.promise; },
    ...replies,
  } } });
  const click = label => v.click(v.buttons(label)[0]);
  const row = () => (cards(v)[0] ?? v.classes('card kept')[0]).textContent;
  const tests = count => assert.deepEqual(v.admin.posts().filter(call => call.path === '/sources/test').map(call => [call.owner, call.body]),
    Array.from({ length: count }, () => ['owner-x', { id: 's1' }]));
  return { ...v, requests, row, tests, press: click,
    list: source => { entries['owner-x'] = [source]; return click('重新读取'); },
    publish: source => { mac.sources = source ? [source] : []; return click('刷新'); } };
}

for (const published of [false, true]) {
  const where = published ? '目录卡' : '未发布来源';
  for (const pending of [false, true]) test(`已存连接 · ${where}换版清掉${pending ? '在途' : '已显示'}结果，旧版迟到也不恢复`, async t => {
    const v = await savedTests(t, published);
    assert.match(v.row(), /旧来源/);
    await v.press('测试连接');
    assert.match(v.row(), /测试中…/);
    if (!pending) {
      v.requests[0].resolve(connected('旧型号')); await flush();
      assert.match(v.row(), /连接成功.*旧型号/);
    }
    const change = published ? v.publish : v.list;
    await change(rebuilt);
    assert.match(v.row(), /新来源/);
    if (pending) { v.requests[0].resolve(connected('旧型号')); await flush(); }
    assert.doesNotMatch(v.row(), /测试中|连接成功|旧型号/);
    await change(original);
    assert.match(v.row(), /旧来源.*测试连接/);
    assert.doesNotMatch(v.row(), /连接成功|旧型号/);
    v.tests(1);
  });

  test(`已存连接 · ${where}同版重读保留忙态和结果，拒绝重复回调`, async t => {
    const v = await savedTests(t, published);
    await v.press('测试连接');
    await v.list(original);
    assert.equal(v.buttons('测试中…')[0].attrs.disabled, '');
    await v.press('测试中…');   // 只模拟重复进入处理函数，真实按钮已禁用。
    v.tests(1);
    v.requests[0].resolve(connected('有效型号')); await flush();
    assert.match(v.row(), /旧来源.*连接成功 · HTTP 200 · 13 毫秒 · 1 个型号：有效型号/);
    await v.publish(original);
    assert.match(cards(v)[0].textContent, /连接成功.*有效型号/);
    v.tests(1);
  });
}

for (const [action, published, order] of [
  ['set', true, '已完成'], ['set', false, '旧先回'], ['clear', true, '新先回'], ['delete', true, '新先回'],
]) test(`同版凭据 · ${published ? '目录卡' : '未发布入口'} ${action} 500，${order}，核对和目录重发不恢复旧反馈`, async t => {
  const removing = action === 'delete', models = removing || action === 'clear';
  const snapshot = { ...original, lastError: 'HTTP 503' }, pull = deferred();
  let stored = original;
  const v = await savedTests(t, published, {
    'GET /sources': () => ({ sources: [stored] }),
    'POST /sources/models': () => pull.promise,
    [removing ? 'POST /sources/delete' : 'POST /sources']: () => [500, { error: { message: '配置写入失败' } }],
  });
  if (published) await v.publish(snapshot);
  await v.press(published ? '编辑' : '编辑这条来源');
  await v.type(v.labelled('名称')[0], '手填名称');
  await v.press(models ? '拉取型号' : '测试连接');
  assert.deepEqual(v.admin.last().body, { id: 's1' });
  const old = async () => {
    if (removing) pull.reject(new Error('旧错误'));
    else if (models) pull.resolve({ ids: ['旧型号'] });
    else v.requests[0].resolve(connected('旧型号'));
    await flush();
  };
  if (order === '已完成') { await old(); assert.match(v.row(), /旧型号/); }
  if (removing) {
    await v.press('删除');
    await v.press('删除这条来源');
    assert.deepEqual(v.admin.last().body, { target: { id: 's1', expectedRevision: 3 } });
  } else {
    if (action === 'set') await v.type(v.labelled('API Key')[0], SECRET);
    else await v.tick(v.box('清除已配置的 Key')[0], true);
    await v.press('保存');
    const { id, expectedRevision, apiKeyAction, apiKey } = v.admin.last().body;
    assert.deepEqual([id, expectedRevision, apiKeyAction, apiKey !== undefined], ['s1', 3, action, action === 'set']);
    assert.equal(v.labelled('API Key')[0].value, '');
  }
  assert.doesNotMatch(v.row(), /旧型号|HTTP 503|测试中…|拉取中…/);
  if (models) stored = { ...original, keySet: false };
  await v.press(removing ? '核对删除结果' : '核对保存结果');
  assert.deepEqual([v.admin.last().method, v.admin.last().owner], ['GET', 'owner-x']);
  assert.match(v.text(), removing ? /删除未完成/ : /这次保存仍未决/);
  await v.publish(null);
  assert.equal(v.buttons('测试连接')[0].attrs.disabled, undefined);
  await v.press('测试连接');
  if (order === '旧先回') {
    await old();
    assert.equal(v.buttons('测试中…')[0].attrs.disabled, '');
  }
  v.requests.at(-1).resolve(models ? { ok: false, latencyMs: 1, error: '当前缺 Key' } : connected('当前型号'));
  await flush();
  if (order === '新先回') await old();
  await v.publish(snapshot);
  assert.match(v.row(), models ? /未配 Key.*当前缺 Key/ : /当前型号/);
  assert.doesNotMatch(v.row(), /旧型号|旧错误|HTTP 503/);
  assert.equal(v.buttons('保存')[0].attrs.disabled, '');
  assert.equal(v.labelled('名称')[0].attrs.value, '手填名称');
  assert.deepEqual(v.admin.posts().map(c => [c.owner, c.path, c.body.id]), [
    ['owner-x', models ? '/sources/models' : '/sources/test', 's1'],
    ['owner-x', removing ? '/sources/delete' : '/sources', removing ? undefined : 's1'],
    ['owner-x', '/sources/test', 's1'],
  ]);
  v.tests(models ? 1 : 2);
});

for (const order of ['已完成', '旧先回', '新先回', '删除未决']) test(`同版凭据 · 表单拉取${order}，保留已回填或手填的型号`, async t => {
  const pull = deferred();
  const v = await savedTests(t, true, {
    'POST /sources/models': () => pull.promise,
    'POST /sources/delete': () => [500, { error: { message: '配置写入失败' } }],
  });
  await v.publish({ ...original, lastError: 'HTTP 503' });
  await v.press('编辑');
  await v.type(v.labelled('型号列表')[0], '手填型号');
  await v.press('拉取并回填型号');
  const finish = async () => { pull.resolve({ ids: ['原型号'] }); await flush(); };
  if (order === '已完成') { await finish(); assert.match(v.text(), /已回填 1 个型号/); }
  if (order === '删除未决') {
    await v.press('删除');
    await v.press('删除这条来源');
    await finish();
    assert.equal(v.buttons('保存')[0].attrs.disabled, '');
    assert.equal(v.admin.posts().length, 2);
  } else {
    await v.list({ ...original, keySet: false });
    assert.match(v.row(), /未配 Key/);
    assert.doesNotMatch(v.text(), /API Key 已配置|已配 Key|HTTP 503|已回填|拉取中…/);
    assert.match(v.labelled('API Key')[0].attrs.placeholder, /未配置/);
    assert.equal(v.buttons('测试当前配置')[0].attrs.disabled, undefined);
    await v.press('测试当前配置');
    if (order === '旧先回') {
      await finish();
      assert.equal(v.buttons('保存')[0].attrs.disabled, '');
      assert.match(v.text(), /测试中…/);
    }
    v.requests[0].resolve({ ok: false, error: '当前缺 Key', latencyMs: 1 }); await flush();
    if (order === '新先回') await finish();
    assert.match(v.text(), /连接失败.*当前缺 Key/);
    assert.equal(v.buttons('保存')[0].attrs.disabled, undefined);
    assert.deepEqual(v.admin.posts().map(c => [c.owner, c.path, c.body]), [
      ['owner-x', '/sources/models', { id: 's1' }], ['owner-x', '/sources/test', { id: 's1' }],
    ]);
  }
  assert.doesNotMatch(v.text(), /已回填|拉取中…/);
  assert.equal(v.labelled('型号列表')[0].textContent, order === '已完成' ? '原型号' : '手填型号');
});

const saveConflict = () => [409, { error: { message: '来源已被修改或删除，请刷新后重试' } }];
const deleteConflict = () => [409, { error: { message: '来源 s1 已不是确认删除时的配置第 3 版（已被更新或重建），没有删除' } }];

test('来源版本冲突 · 保存后旧表单不能按 ID 测试或回填，保留冲突提示与草稿', async t => {
  const v = await savedTests(t, false, {
    'POST /sources': saveConflict,
    'POST /sources/test': () => connected('新版型号'),
    'POST /sources/models': () => ({ ids: ['新版型号'] }),
  });
  await v.press('编辑这条来源');
  await v.type(v.labelled('型号列表')[0], '手填型号');
  const key = v.labelled('API Key')[0];
  key.value = SECRET;
  await v.type(key, SECRET);
  await v.press('保存');
  const { owner, path, body } = v.admin.last();
  assert.deepEqual([owner, path, body.id, body.expectedRevision, body.apiKeyAction], ['owner-x', '/sources', 's1', 3, 'set']);
  assert.equal(v.labelled('API Key')[0].value, '');
  for (const label of ['测试当前配置', '拉取并回填型号']) {
    assert.equal(v.buttons(label)[0].attrs.disabled, undefined);
    await v.press(label);
  }
  assert.equal(v.admin.posts().length, 1);
  assert.match(v.text(), /保存失败：来源已被修改或删除.*API Key 已清除/);
  assert.match(v.text(), /重新打开编辑核对/);
  assert.doesNotMatch(v.text(), /新版型号|已回填/);
  assert.equal(v.labelled('型号列表')[0].textContent, '手填型号');
  assert.equal(v.buttons('测试连接')[0].attrs.disabled, '');
  await v.type(key, SECRET);
  await v.press('测试当前配置');
  await v.pick(v.labelled('鉴权方式')[0], 'none');
  await v.press('拉取并回填型号');
  assert.deepEqual(v.admin.posts().slice(1).map(c => [c.owner, c.path, c.body.source.baseUrl, c.body.source.authMode, 'apiKey' in c.body]), [
    ['owner-x', '/sources/test', original.baseUrl, 'default', true],
    ['owner-x', '/sources/models', original.baseUrl, 'none', false],
  ]);
});

for (const pending of [false, true]) test(`来源版本冲突 · 条件删除使表单${pending ? '在途拉取' : '回填提示'}失效，保留草稿`, async t => {
  const pull = deferred();
  const v = await savedTests(t, true, {
    'POST /sources/models': () => pull.promise,
    'POST /sources/delete': deleteConflict,
  });
  await v.press('编辑');
  await v.type(v.labelled('型号列表')[0], '手填型号');
  await v.press('拉取并回填型号');
  if (!pending) {
    pull.resolve({ ids: ['已填型号'] }); await flush();
    assert.match(v.text(), /已回填 1 个型号/);
  }
  await v.press('删除');
  assert.match(v.text(), /已分享给好友的授权不会随删除撤销，同 id 重建会恢复分享；要停止分享请先在好友页撤销/);
  assert.equal(v.buttons('删除这条来源')[0].attrs.disabled, undefined);
  await v.press('删除这条来源');
  assert.match(v.text(), /没有删除.*已不是确认时的配置第 3 版/);
  if (pending) { pull.resolve({ ids: ['迟到型号'] }); await flush(); }
  assert.doesNotMatch(v.text(), /已回填|迟到型号|拉取中…/);
  assert.equal(v.labelled('型号列表')[0].textContent, pending ? '手填型号' : '已填型号');
  assert.equal(v.buttons('保存')[0].attrs.disabled, '');
  assert.deepEqual(v.admin.posts().map(c => [c.owner, c.path, c.body]), [
    ['owner-x', '/sources/models', { id: 's1' }],
    ['owner-x', '/sources/delete', { target: { id: 's1', expectedRevision: 3 } }],
  ]);
});

for (const removing of [false, true]) {
  const action = removing ? '条件删除' : '保存', path = removing ? '/sources/delete' : '/sources';
  const conflict = removing ? deleteConflict : saveConflict;
  const write = async v => {
    if (removing) await v.press('删除');
    await v.press(removing ? '删除这条来源' : '保存');
    const { owner, body } = v.admin.last();
    assert.deepEqual([owner, v.admin.last().path], ['owner-x', path]);
    if (removing) assert.deepEqual(body, { target: { id: 's1', expectedRevision: 3 } });
    else assert.deepEqual([body.id, body.expectedRevision, body.apiKeyAction], ['s1', 3, 'keep']);
  };

  for (const order of ['已完成', '冲突后才完成', '旧先回', '新先回']) test(`来源版本冲突 · ${action}后旧卡和未发布入口失效，${order}`, async t => {
    const oldRead = deferred(), pull = deferred();
    let list = { sources: [original] };
    const v = await savedTests(t, true, {
      'GET /sources': () => list,
      ['POST ' + path]: conflict,
      'POST /sources/models': () => pull.promise,
    });
    const snapshot = { ...original, lastError: '旧目录错误' };
    await v.publish(snapshot);
    if (!removing) await v.press('编辑');
    const models = order === '新先回';
    await v.press(models ? '拉取型号' : '测试连接');
    assert.deepEqual(v.admin.last().body, { id: 's1' });
    const finish = async () => {
      if (models) pull.resolve({ ids: ['旧型号'] });
      else v.requests[0].resolve(order === '旧先回' ? { ok: false, status: 401, latencyMs: 5, error: '旧错误' } : connected('旧型号'));
      await flush();
    };
    if (order === '已完成') { await finish(); assert.match(v.row(), /旧目录错误.*旧型号/); }
    list = oldRead.promise;
    await v.press('重新读取');
    assert.equal(v.admin.last().method, 'GET');
    await write(v);
    if (order === '冲突后才完成') await finish();
    const blocked = () => {
      assert.equal(v.buttons('测试连接')[0].attrs.disabled, '');
      if (cards(v).length) assert.equal(v.buttons('拉取型号')[0].attrs.disabled, '');
      assert.doesNotMatch(v.row(), /旧目录错误|旧型号|旧错误|测试中…|拉取中…/);
    };
    blocked();
    await v.publish(null);
    oldRead.resolve({ sources: [original] }); await flush();
    blocked();
    list = [503, { error: { message: '读取失败' } }];
    await v.press('重新读取');
    assert.match(v.row(), /最近一次读取失败/);
    blocked();
    await v.publish(snapshot);
    blocked();
    await v.publish(rebuilt);
    assert.equal(v.buttons('测试连接')[0].attrs.disabled, undefined);
    assert.deepEqual(v.admin.calls.filter(c => c.method === 'GET').map(c => c.owner), Array(removing ? 3 : 4).fill('owner-x'));
    assert.equal(v.admin.posts().length, 2);
    await v.press('测试连接');
    if (order === '旧先回') {
      await finish();
      assert.equal(v.buttons('测试中…')[0].attrs.disabled, '');
    }
    v.requests.at(-1).resolve(connected('新版型号')); await flush();
    if (order === '新先回') await finish();
    assert.match(v.row(), /连接成功.*新版型号/);
    assert.doesNotMatch(v.row(), /旧型号|旧错误/);
    assert.deepEqual(v.admin.posts().map(c => [c.owner, c.path]), [
      ['owner-x', models ? '/sources/models' : '/sources/test'], ['owner-x', path], ['owner-x', '/sources/test'],
    ]);
    v.tests(models ? 1 : 2);
  });

  test(`来源版本冲突 · ${action}回执迟到不影响新版、同机其他来源和他机同 ID`, async t => {
    const slow = deferred();
    const v = await savedTests(t, true, { ['POST ' + path]: () => slow.promise });
    if (!removing) await v.press('编辑');
    await write(v);
    v.nodes[0].sources = [rebuilt, src(2), src(1, { ...rig, configRevision: 3, name: '另一台' })];
    await v.press('刷新');
    for (const name of ['新来源', '来源2', '另一台']) {
      const button = inCard(v, cardOf(v, name), '测试连接')[0];
      assert.equal(button.attrs.disabled, undefined);
      await v.click(button);
    }
    v.requests[1].resolve(connected('同机型号'));
    if (removing) v.requests[0].resolve(connected('新版型号'));
    await flush();
    slow.resolve(conflict()); await flush();
    assert.match(v.text(), removing ? /没有删除/ : /保存失败/);
    if (!removing) {
      assert.match(cardOf(v, '新来源').textContent, /测试中…/);
      v.requests[0].resolve(connected('新版型号'));
    }
    v.requests[2].resolve(connected('异机型号')); await flush();
    assert.match(cardOf(v, '新来源').textContent, /新版型号/);
    assert.match(cardOf(v, '来源2').textContent, /同机型号/);
    assert.match(cardOf(v, '另一台').textContent, /异机型号/);
    assert.deepEqual(v.admin.posts().slice(1).map(c => [c.owner, c.path, c.body]), [
      ['owner-x', '/sources/test', { id: 's1' }], ['owner-x', '/sources/test', { id: 's2' }], ['owner-y', '/sources/test', { id: 's1' }],
    ]);
  });
}

for (const mode of ['keep 500', 'set 400', '删除 404', '新建 500']) test(`同版凭据 · ${mode} 保留已有连接反馈`, async t => {
  const v = await savedTests(t, true, {
    'POST /sources': () => [mode === 'set 400' ? 400 : 500, { error: { message: '保存失败' } }],
    'POST /sources/delete': () => [404, { error: { message: '没有这条来源' } }],
  });
  await v.press('测试连接');
  if (mode === '删除 404') {
    await v.press('删除');
    await v.press('删除这条来源');
  } else {
    const create = mode === '新建 500';
    await v.press(create ? '新建 Source' : '编辑');
    if (create) {
      await v.type(v.labelled('标识 id')[0], 'fresh');
      await v.type(v.labelled('名称')[0], '另一个来源');
      await v.type(v.labelled('接口地址 baseUrl')[0], original.baseUrl);
    }
    if (mode !== 'keep 500') await v.type(v.labelled('API Key')[0], SECRET);
    await v.press(create ? '新建来源' : '保存');
  }
  assert.equal(v.admin.posts().length, 2);
  v.requests[0].resolve(connected('仍有效')); await flush();
  assert.match(v.row(), /连接成功.*仍有效/);
});

test('同版凭据 · 原机先移除再设置 Key，已显示的缺 Key 错误失效，手动重测仍按原版本保存', async t => {
  const v = await savedTests(t, true, { 'POST /sources': () => [400, { error: { message: '拒绝保存' } }] });
  await v.press('编辑');
  await v.list({ ...original, keySet: false });
  await v.press('测试当前配置');
  v.requests[0].reject(new Error('缺 Key')); await flush();
  assert.match(v.text(), /测试失败：缺 Key/);
  await v.list(original);
  assert.doesNotMatch(v.text(), /缺 Key/);
  assert.match(v.text(), /API Key 已配置/);
  await v.press('测试当前配置');
  v.requests[1].resolve(connected('重测型号')); await flush();
  assert.match(v.text(), /连接成功.*重测型号/);
  v.tests(2);
  await v.press('保存');
  const { owner, body } = v.admin.last();
  assert.deepEqual([owner, body.id, body.expectedRevision, body.apiKeyAction], ['owner-x', 's1', 3, 'keep']);
  assert.equal(v.admin.posts().length, 3);
});

for (const failed of [false, true]) test(`同版凭据 · 首读${failed ? '失败' : '成功'}后重新读取只清原机目标的旧错误，不影响同机其他来源和他机同 ID`, async t => {
  let stored = failed ? null : original;
  const v = await savedTests(t, true, { 'GET /sources': () => stored ? { sources: [stored, entry(2)] } : [503, {}] });
  v.nodes[0].sources = [original, src(2), src(1, { ...rig, configRevision: 3, name: '另一台' })];
  await v.press('刷新');
  for (const name of ['旧来源', '来源2', '另一台']) await v.click(inCard(v, cardOf(v, name), '测试连接')[0]);
  v.requests[0].reject(new Error('旧错误'));
  v.requests[1].resolve(connected('同机型号')); await flush();
  assert.match(cardOf(v, '旧来源').textContent, /旧错误/);
  stored = { ...original, keySet: false };
  await v.press('重新读取');
  v.requests[2].resolve(connected('异机型号')); await flush();
  assert.doesNotMatch(v.text(), /旧错误/);
  assert.match(cardOf(v, '来源2').textContent, /同机型号/);
  assert.match(cardOf(v, '另一台').textContent, /异机型号/);
  assert.deepEqual(v.admin.posts().map(c => [c.owner, c.body]), [
    ['owner-x', { id: 's1' }], ['owner-x', { id: 's2' }], ['owner-y', { id: 's1' }],
  ]);
});

for (const mode of ['临时 Key', '免鉴权', '本地校验']) test(`同版凭据 · 重新读取保留${mode}的输入与反馈`, async t => {
  const v = await savedTests(t, true);
  await v.press('编辑');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://draft.example.com');
  const key = v.labelled('API Key')[0];
  if (mode === '临时 Key') {
    key.value = SECRET;
    await v.type(key, SECRET);
  } else if (mode === '免鉴权') await v.pick(v.labelled('鉴权方式')[0], 'none');
  await v.press('测试当前配置');
  if (mode === '临时 Key') { v.requests[0].resolve(connected('草稿型号')); await flush(); }
  await v.list({ ...original, keySet: false });
  if (mode === '本地校验') {
    assert.match(v.text(), /修改连接配置后测试请先保存/);
    assert.equal(v.admin.posts().length, 0);
    return;
  }
  if (mode === '免鉴权') { v.requests[0].resolve(connected('草稿型号')); await flush(); }
  assert.match(v.text(), /连接成功.*草稿型号/);
  assert.equal(v.admin.posts().length, 1);
  const [{ owner, path, body }] = v.admin.posts();
  assert.deepEqual([owner, path, body.source.baseUrl, Object.hasOwn(body, 'apiKey')],
    ['owner-x', '/sources/test', 'https://draft.example.com', mode === '临时 Key']);
  if (mode === '临时 Key') assert.ok(key.value && key === v.labelled('API Key')[0]);
});

for (const first of ['目录', '原机']) for (const added of [true, false]) test(`同版两路 · ${first}先${added ? '设置' : '移除'} Key，回显和追平保留新测试`, async t => {
  const before = { ...original, keySet: !added, ready: !added };
  const after = { ...original, keySet: added, ready: added };
  const v = await savedTests(t, true, {}, before);
  await v.press('编辑');
  await v.press('测试连接');
  await v.press('测试当前配置');
  for (const request of v.requests) request.resolve(connected('旧型号'));
  await flush();
  assert.match(v.row(), /旧型号/);
  assert.match(v.classes('card form')[0].textContent, /旧型号/);
  const directory = first === '目录';
  if (directory) await v.publish(after);
  else await v.list(after);
  const labels = () => {
    assert.match(v.row(), added ? /已启用就绪已配 Key/ : /未就绪未配 Key/);
    assert.match(v.classes('card form')[0].textContent, added ? /API Key 已配置/ : /API Key 未配置/);
    assert.match(v.labelled('API Key')[0].attrs.placeholder, added ? /^已配置/ : /^未配置/);
  };
  labels();
  assert.doesNotMatch(v.row(), /旧型号/);
  // 打开时没有 Key 的表单使用独立的临时配置，原机凭据变化不清它的结果。
  if (added) assert.match(v.classes('card form')[0].textContent, /旧型号/);
  else assert.doesNotMatch(v.text(), /旧型号/);
  assert.equal(v.buttons('测试连接')[0].attrs.disabled, undefined);
  await v.press('测试连接');
  await v.publish(null);
  await v.publish(directory ? after : before);
  labels();
  assert.equal(v.buttons('测试中…')[0].attrs.disabled, '');
  assert.equal(v.admin.calls.filter(c => c.method === 'GET').length, directory ? 2 : 3);
  v.requests[2].resolve(added ? connected('当前型号') : { ok: false, error: '缺少 API Key', latencyMs: 0 });
  await flush();
  if (directory) await v.list(after);
  else await v.publish(after);
  labels();
  assert.match(v.row(), added ? /当前型号/ : /连接失败.*缺少 API Key/);
  assert.deepEqual(v.admin.calls.filter(c => c.method === 'GET').map(c => c.owner), Array(3).fill('owner-x'));
  assert.deepEqual(v.admin.posts().map(c => [c.owner, c.path, c.body.id, c.body.source?.id]), [
    ['owner-x', '/sources/test', 's1', undefined],
    ['owner-x', '/sources/test', added ? undefined : 's1', added ? 's1' : undefined],
    ['owner-x', '/sources/test', 's1', undefined],
  ]);
});

for (const order of ['已完成', '旧先回', '新先回']) test(`同版两路 · 目录先移除 Key，卡片旧测试和表单拉取${order}`, async t => {
  const pull = deferred(), after = { ...original, keySet: false, ready: false };
  const v = await savedTests(t, true, { 'POST /sources/models': () => pull.promise });
  await v.press('编辑');
  await v.type(v.labelled('型号列表')[0], '手填型号');
  await v.press('测试连接');
  await v.press('拉取并回填型号');
  const finishOld = async () => {
    v.requests[0].resolve(connected('旧测试'));
    pull.resolve({ ids: ['旧回填'] }); await flush();
  };
  if (order === '已完成') {
    await finishOld();
    assert.match(v.text(), /旧测试.*已回填 1 个型号/);
  }
  await v.publish(after);
  assert.doesNotMatch(v.text(), /旧测试|已回填|拉取中…|测试中…/);
  for (const label of ['测试连接', '测试当前配置']) {
    assert.equal(v.buttons(label)[0].attrs.disabled, undefined);
    await v.press(label);
  }
  if (order === '旧先回') {
    await finishOld();
    assert.equal(v.buttons('测试中…')[0].attrs.disabled, '');
    assert.equal(v.buttons('保存')[0].attrs.disabled, '');
    assert.match(v.classes('card form')[0].textContent, /测试中…/);
  }
  assert.equal(v.admin.calls.filter(c => c.method === 'GET').length, 2);
  await v.list(after);
  for (const request of v.requests.slice(1)) request.resolve({ ok: false, error: '当前缺 Key', latencyMs: 0 });
  await flush();
  if (order === '新先回') await finishOld();
  assert.match(v.row(), /当前缺 Key/);
  assert.match(v.classes('card form')[0].textContent, /当前缺 Key/);
  assert.equal(v.labelled('型号列表')[0].textContent, order === '已完成' ? '旧回填' : '手填型号');
  assert.doesNotMatch(v.text(), /旧测试|已回填/);
  assert.deepEqual(v.admin.posts().map(c => [c.owner, c.path, c.body]),
    ['test', 'models', 'test', 'test'].map(kind => ['owner-x', '/sources/' + kind, { id: 's1' }]));
});

test('同版两路 · 目录翻转前发出的原机旧列表晚回，不撤销新状态或重测', async t => {
  const delayed = deferred(), after = { ...original, keySet: false, ready: false };
  let reply = { sources: [original] };
  const v = await savedTests(t, true, { 'GET /sources': () => reply });
  await v.press('编辑');
  reply = delayed.promise;
  await v.press('重新读取');
  await v.publish(after);
  await v.press('测试当前配置');
  delayed.resolve({ sources: [original] }); await flush();
  assert.match(v.row(), /未就绪未配 Key/);
  assert.match(v.classes('card form')[0].textContent, /API Key 未配置.*测试中…/);
  assert.equal(v.buttons('保存')[0].attrs.disabled, '');
  v.requests[0].resolve({ ok: false, error: '缺少 API Key', latencyMs: 0 }); await flush();
  reply = { sources: [after] };
  await v.press('重新读取');
  assert.match(v.text(), /连接失败.*缺少 API Key/);
  assert.equal(v.admin.calls.filter(c => c.method === 'GET').length, 4);
  v.tests(1);
});

test('同版两路 · 首次原机读取与目录不符，重画不作判定，重读原机后再显示状态', async t => {
  const other = { ...original, keySet: false, ready: false };
  const v = await savedTests(t, true, { 'GET /sources': () => ({ sources: [other] }) });
  await v.publish(original);
  assert.match(v.row(), /Key 状态待核对/);
  assert.doesNotMatch(v.row(), /就绪|已配 Key|未配 Key/);
  await v.press('重新读取');
  assert.match(v.row(), /未就绪未配 Key/);
  assert.deepEqual(v.admin.calls.map(c => [c.method, c.owner]), [['GET', 'owner-x'], ['GET', 'owner-x']]);
});

for (const [added, ok] of [[false, true], [false, false], [true, false]]) for (const button of ['测试连接', '拉取型号']) {
  for (const order of ['已完成', '旧先回', '新先回']) test(`同版两路 · 首读失败后目录${button}${ok ? '成功' : '失败'}${order}，原机首次确认${added ? '已配' : '未配'} Key`, async t => {
    const before = { ...original, keySet: !added, ready: !added, lastError: '旧目录错误' };
    const after = { ...before, keySet: added, ready: added };
    const pull = deferred(), testing = button === '测试连接';
    let reply = [503, { error: { message: '首读失败' } }];
    const v = await savedTests(t, true, { 'GET /sources': () => reply, 'POST /sources/models': () => pull.promise }, before);
    assert.match(v.text(), /首读失败/);
    await v.press(button);
    const finish = async () => {
      if (testing) v.requests[0].resolve(ok ? connected('旧型号') : { ok: false, latencyMs: 1, error: '旧错误' });
      else if (ok) pull.resolve({ ids: ['旧型号'] });
      else pull.reject(new Error('旧错误'));
      await flush();
    };
    if (order === '已完成') {
      await finish();
      assert.match(v.row(), ok ? /旧型号/ : /旧错误/);
    } else assert.match(v.row(), testing ? /测试中…/ : /拉取中…/);
    reply = { sources: [after] };
    await v.press('重新读取');
    assert.match(v.row(), /Key 状态待核对/);
    assert.doesNotMatch(v.row(), /旧目录错误|旧型号|旧错误|连接成功|连接失败|测试中…|拉取中…/);
    await v.press('测试连接');
    if (order === '旧先回') await finish();
    await v.press('重新读取');
    assert.match(v.row(), added ? /已启用就绪已配 Key/ : /未就绪未配 Key/);
    await v.publish(after);
    assert.equal(v.buttons('测试中…')[0].attrs.disabled, '');
    v.requests.at(-1).resolve(added ? connected('当前型号') : { ok: false, latencyMs: 0, error: '当前缺 Key' });
    await flush();
    if (order === '新先回') await finish();
    assert.match(v.row(), added ? /连接成功.*当前型号/ : /连接失败.*当前缺 Key/);
    assert.doesNotMatch(v.row(), /旧目录错误|旧型号|旧错误/);
    assert.deepEqual(v.admin.calls.map(c => c.method), ['GET', 'POST', 'GET', 'POST', 'GET']);
    assert.deepEqual(v.admin.posts().map(c => [c.owner, c.path, c.body]), [
      ['owner-x', testing ? '/sources/test' : '/sources/models', { id: 's1' }], ['owner-x', '/sources/test', { id: 's1' }],
    ]);
  });
}

test('同版两路 · 首读失败后打开编辑缺 keySet，首次明确反值才作废目录测试和表单拉取', async t => {
  const pull = deferred();
  let reply = [503, {}];
  const v = await savedTests(t, true, { 'GET /sources': () => reply, 'POST /sources/models': () => pull.promise });
  await v.press('测试连接');
  reply = { sources: [{ ...original, keySet: undefined }] };
  await v.press('编辑');
  v.requests[0].resolve(connected('旧型号')); await flush();
  assert.match(v.row(), /已配 Key.*旧型号/);
  await v.type(v.labelled('型号列表')[0], '手填型号');
  await v.press('拉取并回填型号');
  await v.press('重新读取');
  assert.match(v.text(), /旧型号.*拉取中…/);
  reply = { sources: [{ ...original, keySet: false }] };
  await v.press('重新读取');
  assert.doesNotMatch(v.text(), /旧型号|拉取中…/);
  await v.press('重新读取');
  pull.resolve({ ids: ['旧回填'] }); await flush();
  assert.doesNotMatch(v.text(), /旧回填|已回填/);
  assert.equal(v.labelled('型号列表')[0].textContent, '手填型号');
  assert.deepEqual(v.admin.posts().map(c => [c.path, c.body]), [['/sources/test', { id: 's1' }], ['/sources/models', { id: 's1' }]]);
});

test('同版两路 · 首读失败后原机首次同值保留目录测试，更早发出的反值列表晚到不影响结果', async t => {
  const delayed = deferred();
  let reply = [503, {}];
  const v = await savedTests(t, true, { 'GET /sources': () => reply });
  await v.press('测试连接');
  reply = delayed.promise;
  await v.press('重新读取');
  reply = { sources: [original] };
  await v.press('编辑');
  assert.equal(v.buttons('测试中…')[0].attrs.disabled, '');
  v.requests[0].resolve(connected('有效型号')); await flush();
  delayed.resolve({ sources: [{ ...original, keySet: false }] }); await flush();
  assert.match(v.row(), /已配 Key.*有效型号/);
  assert.deepEqual(v.admin.calls.map(c => c.method), ['GET', 'POST', 'GET', 'GET']);
});

test('同版两路 · 未发布入口首次见到相反目录值，标明待核对，同值重画不取消在途测试', async t => {
  const v = await savedTests(t, false);
  await v.press('编辑这条来源');
  await v.press('测试连接');
  const other = { ...original, keySet: false, ready: false };
  await v.publish(other);
  await v.publish(null);
  await v.publish(other);
  assert.match(v.row(), /Key 状态待核对/);
  assert.doesNotMatch(v.row(), /就绪|已配 Key|未配 Key/);
  assert.match(v.classes('card form')[0].textContent, /API Key 待核对/);
  assert.equal(v.buttons('测试中…')[0].attrs.disabled, '');
  await v.list(original);
  v.requests[0].resolve(connected('有效型号')); await flush();
  assert.match(v.row(), /已启用就绪已配 Key.*有效型号/);
  assert.match(v.classes('card form')[0].textContent, /API Key 已配置/);
  await v.publish(original);
  assert.match(v.row(), /有效型号/);
  v.tests(1);
});

for (const change of ['原机换版', '原机确认缺项', '条件删除成功']) test(`来源卡目录错误 · ${change}后旧卡停用且不再显示旧错误`, async t => {
  const other = src(2, { lastError: 'HTTP 504' });
  const mac = node('x', 'Mac', { local: true, sources: [{ ...original, lastError: 'HTTP 503' }, other] });
  let reply = { sources: [original, entry(2)] };
  const v = await openSources(t, [mac], { admin: { replies: { 'GET /sources': () => reply } } });
  const press = label => v.click(v.buttons(label)[0]);
  const actions = () => ['测试连接', '拉取型号'].map(label => inCard(v, cards(v)[0], label)[0].attrs.disabled);
  const stale = () => {
    assert.match(cards(v)[0].textContent, /旧来源.*配置第 3 版/);
    assert.deepEqual(actions(), ['', '']);
    assert.doesNotMatch(cards(v)[0].textContent, /最近一次探测失败|HTTP 503/);
    assert.match(cards(v)[1].textContent, /最近一次探测失败：HTTP 504/);
  };
  assert.match(cards(v)[0].textContent, /最近一次探测失败：HTTP 503/);
  assert.deepEqual(actions(), [undefined, undefined]);
  const deleting = change === '条件删除成功';
  if (deleting) {
    const pending = deferred();
    reply = pending.promise;
    await press('删除');
    await press('删除这条来源');
    assert.match(v.text(), /已删除「旧来源」/);
    assert.equal(v.admin.last().method, 'GET');
    stale();
    pending.resolve({ sources: [entry(2)] }); await flush();
  } else {
    reply = { sources: change === '原机换版' ? [rebuilt, entry(2)] : [entry(2)] };
    await press('重新读取');
  }
  stale();
  mac.sources = [rebuilt, other];
  await press('刷新');
  assert.deepEqual(actions(), [undefined, undefined]);
  assert.doesNotMatch(cards(v)[0].textContent, /最近一次探测失败|HTTP 503/);
  mac.sources = [{ ...rebuilt, lastError: 'HTTP 429' }, other];
  await press('刷新');
  assert.match(cards(v)[0].textContent, /新来源.*最近一次探测失败：HTTP 429/);
  assert.deepEqual(v.admin.calls.map(c => `${c.method} ${c.path}`), deleting
    ? ['GET /sources', 'POST /sources/delete', 'GET /sources'] : ['GET /sources', 'GET /sources']);
  assert.equal(statusCount(v), deleting ? 4 : 3);
});

test('来源卡目录错误 · 同版重读、读取失败、目录暂撤回显和测试在途时仍显示', async t => {
  const snapshot = { ...original, lastError: 'HTTP 503' };
  let reply = { sources: [original] };
  const v = await savedTests(t, true, { 'GET /sources': () => reply });
  const visible = () => assert.match(cards(v)[0].textContent, /最近一次探测失败：HTTP 503/);
  await v.publish(snapshot);
  await v.press('重新读取');
  visible();
  reply = [503, { error: { message: '原机读取失败' } }];
  await v.press('重新读取');
  assert.match(v.text(), /原机读取失败/);
  visible();
  await v.publish(null);
  assert.equal(cards(v).length, 0);
  await v.publish(snapshot);
  visible();
  assert.deepEqual(v.admin.calls.map(c => c.method), ['GET', 'GET', 'GET']);
  await v.press('测试连接');
  assert.equal(v.buttons('测试中…')[0].attrs.disabled, '');
  visible();
  v.requests[0].resolve(connected('有效型号')); await flush();
  v.tests(1);
});

test('已存连接 · 原机先换版，旧卡和旧错误不恢复，目录跟上后新版测试保持忙态', async t => {
  const v = await savedTests(t, true);
  const old = v.buttons('测试连接')[0];
  await v.click(old);
  await v.list(rebuilt);
  assert.match(v.row(), /旧来源.*测试连接/);
  await v.publish(rebuilt);
  await v.press('测试连接');
  await v.click(old);   // 已撤下的旧卡回调。
  v.requests[0].reject(new Error('旧地址错误')); await flush();
  assert.match(v.row(), /新来源.*测试中…/);
  assert.doesNotMatch(v.row(), /测试失败|旧地址错误/);
  v.requests[1].resolve(connected('新型号')); await flush();
  assert.match(v.row(), /新来源.*连接成功.*新型号/);
  v.tests(2);
});

test('已存连接 · 目录还没换版时，原机读到新版就撤下旧错误，旧列表晚到也不恢复', async t => {
  const old = deferred();
  let read = 0;
  const v = await savedTests(t, true, { 'GET /sources': () => {
    read++;
    if (read === 2) return old.promise;
    return { sources: [read === 1 ? original : rebuilt] };
  } });
  await v.press('测试连接');
  v.requests[0].reject(new Error('旧地址错误')); await flush();
  assert.match(v.row(), /旧来源.*测试失败：旧地址错误/);
  await v.press('重新读取');
  await v.press('编辑');
  assert.equal(v.labelled('名称')[0].attrs.value, '新来源');
  assert.doesNotMatch(v.row(), /测试失败|旧地址错误/);
  old.resolve({ sources: [original] }); await flush();
  assert.match(v.row(), /旧来源.*测试连接/);
  assert.doesNotMatch(v.row(), /测试失败|旧地址错误/);
  v.tests(1);
});

test('已存连接 · 目录落后时旧卡不能测试或拉型号，追平后两项恢复', async t => {
  const v = await savedTests(t, true);
  const actions = () => ['测试连接', '拉取型号'].map(label => v.buttons(label)[0]);
  const old = actions();
  await v.list(rebuilt);
  assert.match(v.row(), /旧来源.*api.example.com.*配置第 3 版/);
  const stale = actions();
  for (const button of [...old, ...stale]) await v.click(button);
  assert.deepEqual(v.admin.posts(), []);
  assert.deepEqual(stale.map(button => button.attrs.disabled), ['', '']);
  assert.match(v.row(), /刷新.*重新读取/);
  assert.doesNotMatch(v.row(), /连接成功|m-a/);
  await v.publish(rebuilt);
  assert.deepEqual(actions().map(button => button.attrs.disabled), [undefined, undefined]);
  await v.press('测试连接');
  v.requests[0].resolve(connected('新型号')); await flush();
  assert.match(v.row(), /新来源.*new.example.com.*连接成功.*新型号/);
  await v.press('拉取型号');
  for (const button of old) await v.click(button);
  assert.match(v.row(), /新来源.*2 个型号：m-a、m-b/);
  assert.doesNotMatch(v.row(), /新型号/);
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body]), [
    ['owner-x', '/sources/test', { id: 's1' }], ['owner-x', '/sources/models', { id: 's1' }],
  ]);
});

test('已存连接 · 原机确认缺项后，落后的目录和此前最高版都不能操作同 ID 重建的来源', async t => {
  let sources = [original];
  const v = await savedTests(t, true, { 'GET /sources': () => ({ sources }),
    'POST /sources/models': () => ({ ids: sources[0].models }) });
  const actions = () => ['拉取型号', '测试连接'].map(label => v.buttons(label)[0]);
  const old = actions();
  sources = [rebuilt];
  await v.press('重新读取');
  assert.deepEqual(actions().map(button => button.attrs.disabled), ['', '']);
  sources = [];
  await v.press('重新读取');
  const next = { ...rebuilt, name: '重建来源', configRevision: 5, baseUrlHost: 'next.example.com', models: ['重建型号'] };
  sources = [next];
  const checkBlocked = async source => {
    assert.ok(v.row().includes(source.baseUrlHost));
    const stale = actions();
    for (const button of [...old, ...stale]) await v.click(button);
    assert.deepEqual(v.admin.posts(), []);
    assert.deepEqual(stale.map(button => button.attrs.disabled), ['', '']);
    assert.match(v.row(), /刷新.*重新读取/);
    assert.doesNotMatch(v.row(), /重建型号/);
  };
  await checkBlocked(original);
  await v.publish(null);
  await v.publish(rebuilt);
  await checkBlocked(rebuilt);
  await v.publish(next);
  assert.deepEqual(v.admin.posts(), []);
  await v.press('拉取型号');
  assert.match(v.row(), /next.example.com.*1 个型号：重建型号/);
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body]), [['owner-x', '/sources/models', { id: 's1' }]]);
});

for (const remove of [false, true]) test(`已存连接 · ${remove ? '条件删除成功但重读失败' : '原机确认缺项'}后同版旧卡失效，迟到回复不干扰重建后的测试`, async t => {
  let reply = { sources: [original] };
  const models = deferred();
  const v = await savedTests(t, true, { 'GET /sources': () => reply, 'POST /sources/models': () => models.promise });
  const old = ['测试连接', '拉取型号'].map(label => v.buttons(label)[0]);
  await v.press(remove ? '拉取型号' : '测试连接');
  if (remove) {
    reply = [503, { error: { message: '重读失败' } }];
    await v.press('删除');
    await v.press('删除这条来源');
    assert.match(v.text(), /已删除「旧来源」/);
  } else {
    reply = { sources: [] };
    await v.press('重新读取');
  }
  reply = { sources: [rebuilt] };
  const expected = remove ? [
    ['owner-x', '/sources/models', { id: 's1' }],
    ['owner-x', '/sources/delete', { target: { id: 's1', expectedRevision: 3 } }],
  ] : [['owner-x', '/sources/test', { id: 's1' }]];
  const posts = () => v.admin.posts().map(call => [call.owner, call.path, call.body]);
  for (const button of old) await v.click(button);
  for (const label of ['测试连接', '拉取型号']) await v.press(label);
  assert.deepEqual(posts(), expected);
  assert.match(v.row(), /旧来源.*测试连接.*拉取型号.*刷新.*重新读取/);
  for (const label of ['测试连接', '拉取型号']) assert.equal(v.buttons(label)[0].attrs.disabled, '');
  await v.press('重新读取');
  await v.publish(null);
  assert.match(v.row(), /新来源（s1 · Mac）/);
  assert.deepEqual(posts(), expected);
  await v.press('测试连接');
  await v.publish(rebuilt);
  if (remove) models.resolve({ ids: ['迟到型号'] });
  else v.requests[0].reject(new Error('迟到错误'));
  await flush();
  assert.match(v.row(), /新来源.*测试中…/);
  assert.doesNotMatch(v.text(), /迟到型号|迟到错误/);
  v.requests.at(-1).resolve(connected('新型号')); await flush();
  assert.match(v.row(), /新来源.*new.example.com.*连接成功.*新型号/);
  assert.deepEqual(posts(), [...expected, ['owner-x', '/sources/test', { id: 's1' }]]);
});

for (const recreate of [false, true]) {
  for (const emptyFirst of [true, false]) test(`已存连接 · 目录先见外部${recreate ? '同 ID 重建' : '首次创建'}，${emptyFirst ? '旧空列表' : '编辑读取'}先回`, async t => {
    const old = deferred(), edit = deferred(), current = recreate ? rebuilt : entry(1);
    let reply = old.promise;
    const v = await savedTests(t, recreate, { 'GET /sources': () => reply });
    assert.equal(v.admin.calls.length, 1);
    await v.publish(current);
    reply = edit.promise;
    await v.press('编辑');
    assert.deepEqual(v.admin.calls.map(call => [call.owner, call.method, call.path]), [
      ['owner-x', 'GET', '/sources'], ['owner-x', 'GET', '/sources'],
    ]);
    if (emptyFirst) { old.resolve({ sources: [] }); await flush(); }
    edit.resolve({ sources: [current] }); await flush();
    if (!emptyFirst) { old.resolve({ sources: [] }); await flush(); }
    await v.publish(current);
    assert.equal(v.labelled('名称')[0].attrs.value, current.name);
    assert.equal(v.admin.posts().length, 0);
    for (const label of ['测试连接', '拉取型号']) assert.equal(v.buttons(label)[0].attrs.disabled, undefined);
    await v.press('测试连接');
    v.tests(1);
    v.requests[0].resolve(connected('卡片型号')); await flush();
    assert.match(v.row(), /连接成功.*卡片型号/);
    await v.press('拉取型号');
    assert.match(v.row(), /2 个型号：m-a、m-b/);
    await v.press('测试当前配置');
    v.tests(2);
    v.requests[1].resolve(connected('表单型号')); await flush();
    assert.match(v.classes('card form')[0].textContent, /连接成功.*表单型号/);
    assert.doesNotMatch(v.row(), /表单型号/);
    await v.press('拉取并回填型号');
    assert.equal(v.labelled('型号列表')[0].textContent, 'm-a\nm-b');
    assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body]),
      ['test', 'models', 'test', 'models'].map(action => ['owner-x', `/sources/${action}`, { id: 's1' }]));
  });
}

test('已存连接 · 目录见到新版后发起读取，同版重画和暂撤回显不妨碍确认缺项', async t => {
  const missing = deferred();
  let reply = { sources: [original] };
  const v = await savedTests(t, true, { 'GET /sources': () => reply });
  await v.publish(rebuilt);
  reply = missing.promise;
  await v.press('重新读取');
  await v.publish(rebuilt);
  await v.publish(null);
  await v.publish(rebuilt);
  await v.press('测试连接');
  v.tests(1);
  missing.resolve({ sources: [] }); await flush();
  await v.publish(null);
  await v.publish(rebuilt);
  reply = { sources: [rebuilt] };
  await v.press('重新读取');
  v.requests[0].resolve(connected('迟到型号')); await flush();
  assert.doesNotMatch(v.row(), /迟到型号|测试中/);
  for (const label of ['测试连接', '拉取型号']) assert.equal(v.buttons(label)[0].attrs.disabled, '');
  v.tests(1);
});

test('已存连接 · 新版出现后发出的读取确认缺项，不受旧版删除回执迟到影响', async t => {
  const ack = deferred(), missing = deferred();
  let reply = { sources: [original] };
  const v = await savedTests(t, true, { 'GET /sources': () => reply, 'POST /sources/delete': () => ack.promise });
  await v.press('删除');
  await v.press('删除这条来源');
  await v.publish(rebuilt);
  reply = missing.promise;
  await v.press('重新读取');
  reply = [503, { error: { message: '自动重读失败' } }];
  ack.resolve({ id: 's1', deleted: true }); await flush();
  assert.equal(v.buttons('测试连接')[0].attrs.disabled, undefined);
  missing.resolve({ sources: [] }); await flush();
  for (const label of ['测试连接', '拉取型号']) assert.equal(v.buttons(label)[0].attrs.disabled, '');
});

test('已存连接 · 新建成功前发出的空列表晚到，不作废第 1 版，保存后新读到缺项才作废', async t => {
  const before = deferred(), after = deferred(), created = entry(1, { name: '首次保存' });
  let reply = before.promise;
  const v = await savedTests(t, false, { 'GET /sources': () => reply, 'POST /sources': () => created });
  await v.press('新建 Source');
  await v.type(v.labelled('标识 id')[0], created.id);
  await v.type(v.labelled('名称')[0], created.name);
  await v.type(v.labelled('接口地址 baseUrl')[0], created.baseUrl);
  reply = after.promise;
  await v.press('新建来源');
  assert.match(v.text(), /已新建「首次保存」到 Mac（配置第 1 版）/);
  assert.deepEqual(v.admin.calls.map(call => [call.owner, call.method, call.path]), [
    ['owner-x', 'GET', '/sources'], ['owner-x', 'POST', '/sources'], ['owner-x', 'GET', '/sources'],
  ]);
  before.resolve({ sources: [] }); await flush();
  after.resolve({ sources: [created] }); await flush();
  assert.match(v.row(), /首次保存（s1 · Mac）/);
  assert.equal(v.buttons('测试连接')[0].attrs.disabled, undefined);
  await v.publish(created);
  assert.match(v.row(), /首次保存.*配置第 1 版/);
  assert.equal(v.admin.posts().length, 1, '同版重读与发布不自动探测');
  for (const label of ['测试连接', '拉取型号']) assert.equal(v.buttons(label)[0].attrs.disabled, undefined);
  await v.press('测试连接');
  v.tests(1);
  v.requests[0].resolve(connected('首版型号')); await flush();
  assert.match(v.row(), /连接成功.*首版型号/);
  await v.press('拉取型号');
  assert.match(v.row(), /2 个型号：m-a、m-b/);
  reply = { sources: [] };
  await v.press('重新读取');
  assert.doesNotMatch(v.row(), /m-a/);
  for (const label of ['测试连接', '拉取型号']) {
    assert.equal(v.buttons(label)[0].attrs.disabled, '');
    await v.press(label);
  }
  assert.deepEqual(v.admin.posts().slice(1).map(call => [call.owner, call.path, call.body]), [
    ['owner-x', '/sources/test', { id: 's1' }], ['owner-x', '/sources/models', { id: 's1' }],
  ]);
});

test('已存连接 · 删除前发出的旧列表被过滤，不算确认重建的新版缺项', async t => {
  const old = deferred();
  let reply = { sources: [original] };
  const v = await savedTests(t, true, { 'GET /sources': () => reply });
  reply = old.promise;
  await v.press('重新读取');
  reply = [503, { error: { message: '重读失败' } }];
  await v.press('删除');
  await v.press('删除这条来源');
  await v.publish(rebuilt);
  await v.press('测试连接');
  old.resolve({ sources: [original] }); await flush();
  assert.match(v.row(), /新来源.*测试中…/);
  v.requests[0].resolve(connected('新版型号')); await flush();
  assert.match(v.row(), /新来源.*连接成功.*新版型号/);
  v.tests(1);
});

for (const when of ['恢复前', '恢复后', '旧入口显示期间回包', '已完成']) test(`已存连接 · 目录暂缺，旧列表不接管新版测试（${when}）`, async t => {
  const v = await savedTests(t, true);
  await v.publish(rebuilt);
  await v.press('测试连接');
  v.tests(1);
  const finish = async () => { v.requests[0].resolve(connected('新版独有')); await flush(); };
  if (when === '已完成') {
    await finish();
    assert.match(v.row(), /连接成功.*新版独有/);
  }
  await v.publish(null);
  assert.match(v.row(), /旧来源（s1 · Mac）/);
  const stale = v.buttons('测试连接')[0];
  if (when === '恢复前') await v.click(stale);
  if (when === '旧入口显示期间回包') await finish();
  v.tests(1);
  assert.doesNotMatch(v.row(), /连接成功|新版独有/);
  await v.publish(rebuilt);
  if (when === '恢复后') await v.click(v.buttons('测试连接')[0] ?? v.buttons('测试中…')[0]);
  v.tests(1);
  if (when === '恢复前' || when === '恢复后') {
    assert.equal(v.buttons('测试中…')[0].attrs.disabled, '');
    assert.equal(v.buttons('拉取型号')[0].attrs.disabled, '');
    await finish();
  }
  await v.click(stale);
  assert.match(v.row(), /新来源.*连接成功.*新版独有/);
  assert.equal(stale.attrs.disabled, '');
  assert.equal(v.buttons('测试连接')[0].attrs.disabled, undefined);
  v.tests(1);
});

test('已存连接 · 旧测试在途时目录推进可拉新版型号，旧列表与迟到回复不夺走结果', async t => {
  const models = deferred();
  const v = await savedTests(t, true, { 'POST /sources/models': () => models.promise });
  await v.press('测试连接');
  await v.publish(rebuilt);
  assert.equal(v.buttons('拉取型号')[0].attrs.disabled, undefined);
  await v.press('拉取型号');
  await v.publish(null);
  await v.press('测试连接');
  v.requests[0].resolve(connected('旧型号')); await flush();
  assert.doesNotMatch(v.row(), /连接成功|旧型号/);
  await v.publish(rebuilt);
  assert.equal(v.buttons('拉取中…')[0].attrs.disabled, '');
  assert.equal(v.buttons('测试连接')[0].attrs.disabled, '');
  models.resolve({ ids: ['新版独有'] }); await flush();
  assert.match(v.row(), /新来源.*1 个型号：新版独有/);
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body]), [
    ['owner-x', '/sources/test', { id: 's1' }], ['owner-x', '/sources/models', { id: 's1' }],
  ]);
});

test('已存连接 · 目录推进后可主动重测，旧回复不影响新版、同机其他来源和异机同 ID', async t => {
  const v = await savedTests(t, true);
  await v.press('测试连接');
  v.nodes[0].sources = [rebuilt, src(2), src(1, { ...rig, offline: false, name: '另一台' })];
  await v.press('刷新');
  for (const name of ['新来源', '来源2', '另一台']) {
    const button = inCard(v, cardOf(v, name), '测试连接')[0];
    assert.equal(button.attrs.disabled, undefined);
    await v.click(button);
  }
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body]), [
    ['owner-x', '/sources/test', { id: 's1' }], ['owner-x', '/sources/test', { id: 's1' }],
    ['owner-x', '/sources/test', { id: 's2' }], ['owner-y', '/sources/test', { id: 's1' }],
  ]);
  for (const [index, model] of ['旧型号', '新版型号', '其他型号', '异机型号'].entries()) v.requests[index].resolve(connected(model));
  await flush();
  assert.doesNotMatch(v.text(), /旧型号/);
  assert.match(cardOf(v, '新来源').textContent, /连接成功.*新版型号/);
  assert.match(cardOf(v, '来源2').textContent, /连接成功.*其他型号/);
  assert.match(cardOf(v, '另一台').textContent, /连接成功.*异机型号/);
});

for (const published of [true, false]) test(`已存连接 · 版本不明的${published ? '目录卡' : '原机入口'}不能探测，同版恢复仍等待首笔`, async t => {
  const v = await savedTests(t, published);
  const change = published ? v.publish : v.list;
  await change(rebuilt);
  await v.press('测试连接');
  await change({ ...rebuilt, configRevision: published ? undefined : 0 });
  assert.doesNotMatch(v.row(), /测试中|连接成功/);
  for (const label of published ? ['测试连接', '拉取型号'] : ['测试连接']) {
    assert.equal(v.buttons(label)[0].attrs.disabled, '');
    await v.press(label);
  }
  assert.equal(v.admin.posts().length, 1);
  await change(rebuilt);
  await v.click(v.buttons('测试连接')[0] ?? v.buttons('测试中…')[0]);
  v.tests(1);
  assert.equal(v.buttons('测试中…')[0].attrs.disabled, '');
  if (published) assert.equal(v.buttons('拉取型号')[0].attrs.disabled, '');
  v.requests[0].resolve(connected('首笔型号')); await flush();
  assert.match(v.row(), /连接成功.*首笔型号/);
  assert.equal(v.buttons('测试连接')[0].attrs.disabled, undefined);
});

test('已存连接 · 版本不明期间返回的型号只在原版本恢复后显示', async t => {
  const models = deferred();
  const v = await savedTests(t, true, { 'POST /sources/models': () => models.promise });
  await v.publish(rebuilt);
  await v.press('拉取型号');
  await v.publish({ ...rebuilt, configRevision: '4' });
  models.resolve({ ids: ['首笔型号'] }); await flush();
  assert.doesNotMatch(v.row(), /首笔型号|拉取中/);
  assert.equal(v.buttons('拉取型号')[0].attrs.disabled, '');
  await v.publish(rebuilt);
  assert.match(v.row(), /1 个型号：首笔型号/);
  assert.equal(v.buttons('拉取型号')[0].attrs.disabled, undefined);
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body]), [['owner-x', '/sources/models', { id: 's1' }]]);
});

test('已存连接 · 目录先换版，原机跟上时保留同版结果，缺版本时隐藏、同版恢复后显示', async t => {
  const v = await savedTests(t, true);
  await v.publish(rebuilt);
  await v.press('测试连接');
  await v.list(original);
  assert.match(v.row(), /新来源.*测试中…/);
  await v.list(rebuilt);
  v.requests[0].resolve(connected('新型号')); await flush();
  assert.match(v.row(), /新来源.*连接成功.*新型号/);
  await v.publish({ ...rebuilt, configRevision: undefined });
  assert.doesNotMatch(v.row(), /连接成功|新型号/);
  await v.publish(rebuilt);
  assert.match(v.row(), /新来源.*连接成功.*新型号/);
  v.tests(1);
});

for (const remove of [false, true]) for (const pending of [false, true]) test(`已存连接 · ${remove ? '删除' : '保存'}确认即清除${pending ? '在途' : '已显示'}结果，同 ID 重建不恢复`, async t => {
  const v = await savedTests(t, remove, { 'POST /sources': () => rebuilt });
  await v.press('测试连接');
  if (!pending) {
    v.requests[0].resolve(connected('旧型号')); await flush();
    assert.match(v.row(), /连接成功.*旧型号/);
  }
  if (remove) {
    await v.press('删除');
    await v.press('删除这条来源');
    assert.match(v.text(), /已删除「旧来源」/);
  } else {
    await v.press('编辑这条来源');
    await v.type(v.labelled('名称')[0], rebuilt.name);
    await v.type(v.labelled('接口地址 baseUrl')[0], rebuilt.baseUrl);
    await v.press('保存');
    assert.match(v.text(), /已保存「新来源」.*配置第 4 版/);
  }
  assert.match(v.row(), /旧来源.*测试连接/);
  assert.doesNotMatch(v.row(), /连接成功|旧型号/);
  await v.list(rebuilt);
  if (remove) await v.publish(rebuilt);
  if (pending) { v.requests[0].resolve(connected('旧型号')); await flush(); }
  assert.match(v.row(), /新来源.*测试连接/);
  assert.doesNotMatch(v.row(), /连接成功|旧型号/);
  v.tests(1);
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path]), [['owner-x', '/sources/test'], ['owner-x', remove ? '/sources/delete' : '/sources']]);
});

test('表单里的测试与拉型号：新建发这份临时配置（填了 Key 才带，不落盘）；编辑没填新 Key 用已保存的；拉到的型号回填到型号列表', async t => {
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [original] } } });
  await v.click(v.buttons('新建 Source')[0]);
  await v.type(v.labelled('标识 id')[0], 'try');
  await v.type(v.labelled('名称')[0], '试');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://t.example.com/v1');
  await v.type(v.labelled('API Key')[0], SECRET);
  await v.click(v.buttons('测试当前配置')[0]);
  let call = v.admin.last();
  assert.equal(call.url, 'coda-view://service/source-admin/sources/test?coda-machine=owner-x');
  assert.deepEqual([call.body.source.id, call.body.source.baseUrl, call.body.apiKey], ['try', 'https://t.example.com/v1', SECRET]);
  assert.ok(v.text().includes('连接成功 · HTTP 200 · 42 毫秒'));
  await v.click(v.buttons('拉取并回填型号')[0]);
  call = v.admin.last();
  assert.equal(call.url, 'coda-view://service/source-admin/sources/models?coda-machine=owner-x');
  assert.equal(call.body.apiKey, SECRET);
  assert.equal(v.labelled('型号列表')[0].textContent, 'm-a\nm-b');
  assert.ok(v.text().includes('已回填 2 个型号'));
  await v.type(v.labelled('API Key')[0], '');
  await v.click(v.buttons('测试当前配置')[0]);
  assert.equal(Object.hasOwn(v.admin.last().body, 'apiKey'), false, '没填 Key 就不带');
  await v.click(v.buttons('取消')[0]);
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  assert.ok(v.text().includes('连接配置没改且没填新 Key 时，测试与拉取型号用已保存的配置与 Key'));
  await v.click(v.buttons('测试当前配置')[0]);
  assert.deepEqual(v.admin.last().body, { id: 's1' });
  await v.type(v.labelled('API Key')[0], 'sk-new-key-123456');
  await v.click(v.buttons('拉取并回填型号')[0]);
  assert.equal(v.admin.last().body.source.id, 's1');
  assert.equal(v.admin.last().body.apiKey, 'sk-new-key-123456');
  assert.ok(!JSON.stringify([v.log.queries, v.log.calls]).includes(SECRET));
  await v.click(v.buttons('取消')[0]);
  assert.ok(!v.text().includes(SECRET));
});

test('删除要二次确认：先点「删除」不发请求，左「取消」退回，右「删除这条来源」才发 source-admin/sources/delete 并重读列表与 status', async t => {
  const v = await openSources(t);
  v.admin.calls.length = 0;
  const before = statusCount(v);
  await v.click(inCard(v, cards(v)[3], '删除')[0]);
  assert.deepEqual(v.admin.calls, []);
  const bar = v.page.all(n => n.attrs?.class === 'line bar', cards(v)[3])[0];
  assert.deepEqual(bar.children.map(button => button.textContent), ['取消', '删除这条来源'], '左取消、右具体删除');
  await v.click(inCard(v, cards(v)[3], '取消')[0]);
  assert.equal(inCard(v, cards(v)[3], '删除').length, 1);
  await v.click(inCard(v, cards(v)[3], '删除')[0]);
  await v.click(inCard(v, cards(v)[3], '删除这条来源')[0]);
  assert.deepEqual(v.admin.calls.map(call => [call.method, call.url, call.body]), [
    ['POST', 'coda-view://service/source-admin/sources/delete?coda-machine=owner-y', { target: { id: 's4', expectedRevision: 1 } }],
    ['GET', 'coda-view://service/source-admin/sources?coda-machine=owner-y', undefined],
  ]);
  assert.ok(v.text().includes('已删除「D 克劳德」（rig）'));
  assert.equal(statusCount(v), before + 1);
});

function checkDelete404(v, revision, before) {
  assert.deepEqual(v.admin.calls.map(({ method, path, owner, body }) => [method, path, owner, body]), [
    ['POST', '/sources/delete', 'owner-x', { target: { id: 's1', expectedRevision: revision } }],
  ], '只发一次条件删除到原持有机，不带顶层 id');
  assert.equal(statusCount(v), before);
  const warning = v.classes('warn')[0].textContent;
  assert.match(warning, /这次请求没有删除「A 聊天」.*Mac.*「重新读取」.*核对来源是否还在.*持有机.*模型路由插件.*0\.4\.1 或更高/);
  assert.doesNotMatch(warning, /undefined|已删除|没有这个 Source|持有机版本过低/);
  assert.equal(v.buttons('核对删除结果').length, 0);
  assert.equal(inCard(v, cards(v)[0], '删除').length, 1, '确认收起，可以再删');
}

test('删除普通缺项回 404：提示在原机重新读取和按版本删除要求，不推断原因、不重发', async t => {
  const v = await openSources(t, undefined, { admin: { replies: { 'POST /sources/delete': () => [404, { error: { message: '没有这个 Source：s1' } }] } } });
  v.admin.calls.length = 0;
  const before = statusCount(v);
  await v.click(inCard(v, cards(v)[0], '删除')[0]);
  await v.click(inCard(v, cards(v)[0], '删除这条来源')[0]);
  checkDelete404(v, 3, before);
});

test('评测直连信息：按 6 种协议给出记录 ID 与直连路径模板，可一键复制；没有 clipboard 时给出手动复制的提示', async t => {
  const v = await openSources(t);
  const suffixes = ['/chat/completions', '/responses', '/models/<model>:generateContent', '/messages', '/decisions', '/systemone'];   // 卡片的顺序：Mac 的 A、B、C，rig 的 D、E、F
  const order = [CHAT, RESP, GEMINI, ANT, DECISIONS, SYSTEM_ONE];
  cards(v).forEach((card, i) => {
    const text = card.textContent, recordId = leafId(11 + i);
    assert.ok(text.includes(`记录 ID${recordId}`), `记录 ID ${order[i]}`);
    assert.ok(text.includes(`直连路径/v1/records/model-router%2Fsource@1/${recordId}/streams/direct${suffixes[i]}`), `路径 ${order[i]}`);
    assert.ok(text.includes('?requestId=') && text.includes('?mode=route'));
  });
  await v.click(inCard(v, cards(v)[0], '复制记录 ID')[0]);
  assert.ok(cards(v)[0].textContent.includes('这里不能自动复制，请选中上面的文字手动复制'), '测试环境没有 clipboard');
  const written = [], descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async text => { written.push(text); } } } });
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor); else delete globalThis.navigator; });
  await v.click(inCard(v, cards(v)[2], '复制直连路径')[0]);
  await v.click(inCard(v, cards(v)[2], '复制记录 ID')[0]);
  assert.deepEqual(written, [`/v1/records/model-router%2Fsource@1/${leafId(13)}/streams/direct/models/<model>:generateContent`, leafId(13)]);
  assert.ok(cards(v)[2].textContent.includes('已复制'));
});

test('路由组成员下拉：同协议的来源（值是记录 ID，标注持有机与停用、未就绪）在前、物理叶子在后；Gemini、Decisions、System One 不进下拉', async t => {
  const sources = [...SOURCES, src(7, { name: 'G 停用', enabled: false, ready: false }), src(8, { name: 'H 缺 Key', keySet: false, ready: false }), src(9, { ...rig, name: 'I 远端' })];
  const v = await open(t, [node('x', 'Mac', { local: true, sources }), Y]);
  const select = () => v.labelled('叶子')[0];
  const labels = () => select().children.map(option => option.textContent);
  assert.deepEqual(labels(), ['来源 · A 聊天（Mac）', '来源 · G 停用（Mac · 已停用）', '来源 · H 缺 Key（Mac · 未就绪）', '来源 · I 远端（rig · 离线）', 'Mac · 叶子一', 'rig · 叶子二']);
  assert.deepEqual(select().children.map(option => option.attrs.value), [leafId(11), leafId(17), leafId(18), leafId(19), leafId(1), leafId(2)]);
  const all = v.labelled('叶子').flatMap(node => node.children.map(option => option.textContent)).join('|');
  assert.ok(!/双子星|决策|System|F <img/.test(all), '非对话协议不进成员下拉');
  await v.click(v.buttons('添加成员')[0]);
  assert.equal(v.labelled('叶子')[2].children.find(option => option.attrs.selected !== undefined).attrs.value, leafId(11), '新成员默认下拉里的第一个');
  assert.equal(v.labelled('叶子')[2].children.length, 6);
  await v.pick(v.labelled('叶子')[2], leafId(11));
  await v.type(v.labelled('型号')[2], 'gpt-x');
  await v.click(v.buttons('保存策略')[0]);
  const members = lastSave(v.log).input.groups.g.apis[CHAT].tiers[0].members;
  assert.deepEqual(members.map(member => [member.leafId, member.model]), [[leafId(1), 'm1'], [leafId(2), 'm2'], [leafId(11), 'gpt-x']]);
  const picked = v.labelled('叶子')[2];
  assert.equal(picked.children.find(option => option.attrs.selected !== undefined).textContent, '来源 · A 聊天（Mac）', '选中的来源按名字显示');
  // 其它接口只列各自协议的：Responses 只有来源 B 与叶子四，Anthropic 只有来源 D 与叶子三。
  await v.click(v.buttons('提供此协议')[0]);
  await v.click(v.buttons('添加 tier')[1]);
  await v.click(v.buttons('添加成员')[1]);
  assert.deepEqual(v.labelled('叶子')[3].children.map(option => option.textContent), ['来源 · B 响应（Mac）', 'Mac · 叶子四']);
});

test('来源作成员：已有静态型号的直接列出可点选，也可以拉取型号（以记录 ID 调锚点的 models）；诊断里的路由记录显示来源名', async t => {
  const recent = [{ at: NOW - 1000, group: 'g', api: CHAT, leafId: leafId(11), model: 'gpt-x', tier: '免费', cost: 'free', status: 200, ms: 90, switched: false }];
  const answers = { x: { models: ({ leafId: id }) => ({ ids: id === leafId(11) ? ['gpt-x', 'gpt-z'] : [] }) } };
  const spec = { g: { tiers: free([[11, 'gpt']]) } };
  const sources = [src(1, { name: 'A 聊天', models: ['gpt-x', 'gpt-y'] })];
  const v = await open(t, [node('x', 'Mac', { local: true, sources, spec, recent })], { answers });
  assert.equal(v.labelled('叶子')[0].children.find(option => option.attrs.selected !== undefined).textContent, '来源 · A 聊天（Mac）');
  assert.deepEqual(v.classes('chip').map(chip => chip.textContent), ['gpt-x', 'gpt-y'], '静态型号筛 gpt');
  assert.ok(v.classes('route')[0].textContent.includes('A 聊天 · gpt-x'), '路由记录里的来源 ID 显示成名字');
  await v.click(v.buttons('拉取型号')[0]);
  const call = v.log.queries.find(q => q.operation === 'models');
  assert.deepEqual([call.ref.id, call.input], ['rec-x', { leafId: leafId(11) }]);
  assert.deepEqual(v.classes('chip').map(chip => chip.textContent), ['gpt-x', 'gpt-z']);
  await v.click(v.classes('chip')[1]);
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(lastSave(v.log).input.groups.g.apis[CHAT].tiers[0].members[0], { leafId: leafId(11), model: 'gpt-z', enabled: true });
});

test('来源页签的安全：不用 innerHTML，页面始终只有一个不带 machine 的 policy watch，没有任何 coda.call 进 source-admin', async t => {
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [entry(1)] } } });
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  await v.type(v.labelled('API Key')[0], SECRET);
  await v.click(v.buttons('保存')[0]);
  assert.deepEqual(v.log.watches.map(args => [args[0], args.length]), [[KIND, 2]]);
  assert.deepEqual(v.log.calls, [], '管理动作走 fetch，不走 coda.call');
  assert.ok(v.log.queries.every(q => q.ref.kind === KIND && ['status', 'models'].includes(q.operation)));
});

test('新建复用已有 id：持有机拒绝（400），页面原样展示原因、表单与已填内容都留着；不是覆盖', async t => {
  const refusal = () => [400, { error: { message: 'id main 已存在，新建不会覆盖已有的来源与 Key' } }];
  const v = await openSources(t, undefined, { admin: { replies: { 'POST /sources': refusal } } });
  await v.click(v.buttons('新建 Source')[0]);
  await v.type(v.labelled('标识 id')[0], 'main');
  await v.type(v.labelled('名称')[0], '想覆盖');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://evil.example.com/v1');
  await v.type(v.labelled('API Key')[0], SECRET);
  await v.click(v.buttons('新建来源')[0]);
  assert.equal(v.admin.posts()[0].body.createOnly, true);
  assert.ok(v.text().includes('保存失败：id main 已存在，新建不会覆盖已有的来源与 Key；提交的 API Key 已清除，请重新填写'));
  assert.deepEqual([v.buttons('核对保存结果').length, v.buttons('新建来源')[0].attrs.disabled, v.labelled('标识 id')[0].attrs.disabled], [0, undefined, undefined], '明确拒绝后可改 id 重试');
  assert.equal(v.labelled('名称')[0].attrs.value, '想覆盖', '非敏感草稿留着');
  assert.equal(v.labelled('API Key')[0].value, '', 'Key 原文在提交时已清掉');
  assert.match(v.labelled('API Key')[0].attrs.placeholder, /上次提交的 Key 已清除/);
  await v.click(v.buttons('新建来源')[0]);
  assert.equal(v.admin.posts().length, 1, '没重填 Key 就不发（不会静默改成 keep）');
  assert.ok(v.text().includes('上次提交的 API Key 已清除，请重新填写后再保存'));
  await v.type(v.labelled('标识 id')[0], 'main2');
  await v.type(v.labelled('API Key')[0], SECRET);
  await v.click(v.buttons('新建来源')[0]);
  assert.deepEqual([v.admin.posts()[1].body.id, v.admin.posts()[1].body.apiKeyAction, v.admin.posts()[1].body.apiKey], ['main2', 'set', SECRET]);
  assert.ok(!v.text().includes(SECRET));
});

test('迟到的编辑读取：先点的编辑晚到，不顶掉后来打开的那张表单，也不清它的密码框', async t => {
  const slow = deferred();
  let hold = false;
  const v = await openSources(t, undefined, { admin: { replies: { 'GET /sources': () => (hold ? slow.promise : { sources: [entry(1), entry(2)] }) } } });
  hold = true;
  const first = v.click(inCard(v, cards(v)[0], '编辑')[0]);
  hold = false;
  await v.click(inCard(v, cards(v)[1], '编辑')[0]);
  await v.type(v.labelled('API Key')[0], SECRET);
  slow.resolve({ sources: [entry(1), entry(2)] });
  await first;
  await flush();
  assert.equal(v.labelled('标识 id')[0].attrs.value, 's2', '仍是后打开的 s2');
  await v.click(v.buttons('保存')[0]);
  assert.deepEqual([v.admin.posts()[0].body.id, v.admin.posts()[0].body.apiKey], ['s2', SECRET]);
});

async function switchingSource(t) {
  const a = entry(1, { name: 'A', configRevision: 3 }), b = entry(2, { ...rig, name: 'B', configRevision: 7 }), c = entry(3, { name: 'C' });
  const slow = deferred();
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: [a, b, c] }), Y], { admin: { replies: {
    'GET /sources': (_, owner) => owner === 'owner-y' ? slow.promise : { sources: [a, c] },
    'POST /sources': () => [400, { error: { message: '未保存' } }],
  } } });
  const edit = name => v.click(inCard(v, cardOf(v, name), '编辑')[0]);
  await edit('A');
  await edit('B');
  assert.deepEqual(v.admin.calls.map(({ method, path, owner }) => [method, path, owner]),
    [['GET', '/sources', 'owner-x'], ['GET', '/sources', 'owner-x'], ['GET', '/sources', 'owner-y']]);
  assert.equal(v.labelled('标识 id')[0].attrs.value, 's1');
  const finish = async (reply = { sources: [b, entry(4, { name: '未发布' })] }) => { slow.resolve(reply); await flush(); };
  const save = async (source, hasKey) => {
    assert.equal(v.admin.posts().length, 0);
    await v.click(v.buttons('保存')[0]);
    const writes = v.admin.posts().map(({ owner, path, body }) =>
      [owner, path, body.id, body.expectedRevision, body.name, body.enabled, body.apiKeyAction, Boolean(body.apiKey)]);
    assert.deepEqual(writes, [[source.owner, '/sources', source.id, source.configRevision, source.name, source.enabled, hasKey ? 'set' : 'keep', hasKey]]);
    assert.equal(Boolean(v.labelled('API Key')[0].value), false);
  };
  return { v, a, b, edit, finish, save };
}

for (const fields of [['名称'], ['API Key'], ['启用'], ['名称', 'API Key']]) test(`来源切换：等 rig 的 B 时修改 A 的「${fields.join('、')}」，B 返回后保留草稿并只向 Mac 提交`, async t => {
  const { v, a, finish, save } = await switchingSource(t);
  const draft = { ...a }, hasKey = fields.includes('API Key');
  if (fields.includes('名称')) { draft.name = 'A 草稿'; await v.type(v.labelled('名称')[0], draft.name); }
  if (fields.includes('启用')) { draft.enabled = false; await v.tick(v.labelled('启用')[0], false); }
  if (hasKey) {
    const key = v.labelled('API Key')[0];
    key.value = SECRET;
    await v.type(key, key.value);
  }
  await finish();
  assert.equal(v.labelled('标识 id')[0].attrs.value, 's1');
  assert.equal(v.labelled('名称')[0].attrs.value, draft.name);
  assert.equal(v.labelled('启用')[0].attrs.checked !== undefined, draft.enabled);
  assert.equal(Boolean(v.labelled('API Key')[0].value), hasKey);
  assert.ok(v.text().includes('未发布（s4 · rig）'), '列表仍采纳这次读取');
  await save(draft, hasKey);
});

async function probeWhileSwitching(t, testing = false) {
  const a = entry(1, { name: 'A', configRevision: 3, models: ['a-original'] });
  const b = entry(2, { ...rig, name: 'B', configRevision: 7, models: ['b-original'] });
  const mac = node('x', 'Mac', { local: true, sources: [a] });
  const read = deferred(), probe = deferred(), path = testing ? '/sources/test' : '/sources/models';
  let rigList = { sources: [b] };
  const v = await openSources(t, [mac, Y], { admin: { replies: {
    'GET /sources': (_, owner) => owner === 'owner-y' ? rigList : { sources: [a] },
    [`POST ${path}`]: () => probe.promise,
  } } });
  const press = label => v.click(v.buttons(label)[0]);
  await v.pick(v.labelled('目标持有机')[0], 'owner-y');
  assert.match(v.text(), /B（s2 · rig）/);
  await press('编辑');
  await v.type(v.labelled('名称')[0], 'A 草稿');
  const start = v.admin.calls.length;
  rigList = read.promise;
  await press('编辑这条来源');
  await press(testing ? '测试当前配置' : '拉取并回填型号');
  const finish = async () => {
    read.resolve({ sources: [{ ...b, name: 'B 新版', configRevision: 8 }] });
    await flush();
    assert.match(v.text(), /B 新版（s2 · rig）/);
    assert.deepEqual(v.admin.calls.slice(start).map(({ method, path, owner, body }) => [method, path, owner, body]),
      [['GET', '/sources', 'owner-y', undefined], ['POST', path, 'owner-x', { id: 's1' }]]);
  };
  return { v, mac, press, finish, reply: async data => { probe.resolve(data); await flush(); } };
}

for (const ids of [['m-a', 'm-b'], []]) test(`来源切换：等待 B 时 A 回填 ${ids.length} 个型号改变字段，列表更新且保留草稿`, async t => {
  const { v, press, finish, reply } = await probeWhileSwitching(t);
  await reply({ ids });
  assert.equal(v.labelled('型号列表')[0].textContent, ids.join('\n'));
  await finish();
  assert.equal(v.labelled('标识 id')[0].attrs.value, 's1');
  assert.equal(v.labelled('名称')[0].attrs.value, 'A 草稿');
  assert.equal(v.labelled('型号列表')[0].textContent, ids.join('\n'));
  assert.ok(v.text().includes(`已回填 ${ids.length} 个型号`));
  await v.type(v.labelled('名称')[0], '继续编辑 A');
  if (ids.length) {
    await press('编辑这条来源');
    assert.equal(v.labelled('标识 id')[0].attrs.value, 's2');
    assert.equal(v.labelled('名称')[0].attrs.value, 'B 新版');
  } else {
    await press('保存');
    const { owner, path, body } = v.admin.posts()[1];
    assert.deepEqual([owner, path, body.id, body.expectedRevision, body.name, body.models], ['owner-x', '/sources', 's1', 3, '继续编辑 A', []]);
  }
});

for (const [reason, data, hint] of [
  ['回填值相同', { ids: ['a-original'] }, /已回填 1 个型号/],
  ['拉取失败', [503, { error: { message: '离线' } }], /拉取型号失败/],
  ['仅测试', connected('m-a'), /连接成功/],
  ['原版本失效', { ids: ['m-a'] }, /重新打开编辑核对/],
]) test(`来源切换：等待 B 时 A ${reason}，仍打开 B`, async t => {
  const { v, mac, press, finish, reply } = await probeWhileSwitching(t, reason === '仅测试');
  if (reason === '原版本失效') {
    mac.sources = [{ ...mac.sources[0], configRevision: 4 }];
    await press('刷新');
  }
  await reply(data);
  assert.match(v.text(), hint);
  assert.equal(v.labelled('型号列表')[0].textContent, 'a-original');
  await finish();
  assert.equal(v.labelled('标识 id')[0].attrs.value, 's2');
});

test('来源切换：B 先打开，A 迟到的回填不改 B', async t => {
  const { v, finish, reply } = await probeWhileSwitching(t);
  await finish();
  assert.equal(v.labelled('标识 id')[0].attrs.value, 's2');
  await reply({ ids: ['m-a'] });
  assert.equal(v.labelled('型号列表')[0].textContent, 'b-original');
  assert.doesNotMatch(v.text(), /已回填/);
});

test('来源切换：B 读取失败保留 A 的新输入', async t => {
  const { v, finish } = await switchingSource(t);
  await v.type(v.labelled('名称')[0], 'A 草稿');
  await finish([503, { error: { message: '离线' } }]);
  assert.deepEqual([v.labelled('标识 id')[0].attrs.value, v.labelled('名称')[0].attrs.value, v.admin.posts().length], ['s1', 'A 草稿', 0]);
});

test('来源切换：没有新输入就打开 B，显式保存使用 rig 第 7 版', async t => {
  const { v, b, finish, save } = await switchingSource(t);
  await finish();
  assert.equal(v.labelled('标识 id')[0].attrs.value, 's2');
  await save(b, false);
});

test('来源切换：取消 A 后 B 不重开', async t => {
  const { v, finish } = await switchingSource(t);
  await v.click(v.buttons('取消')[0]);
  await finish();
  assert.deepEqual([v.labelled('标识 id').length, v.admin.posts().length], [0, 0]);
});

test('来源切换：后选 C，B 晚到不覆盖 C', async t => {
  const { v, edit, finish } = await switchingSource(t);
  await edit('C');
  await finish();
  assert.deepEqual([v.labelled('标识 id')[0].attrs.value, v.admin.posts().length], ['s3', 0]);
});

test('来源切换：等待 B 时显式保存 A，拒绝后 B 晚到也不换表或写入', async t => {
  const { v, a, finish, save } = await switchingSource(t);
  await save(a, false);
  await finish();
  assert.deepEqual([v.labelled('标识 id')[0].attrs.value, v.admin.posts().length], ['s1', 1]);
});

test('保存在途：表单冻结，切编辑、新建、切持有机、取消、删除这一条与重复点击都不动它（含重绘）；成功后才收起', async t => {
  const slow = deferred();
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [entry(1), entry(2)] }, replies: { 'POST /sources': () => slow.promise } } });
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  await v.type(v.labelled('名称')[0], '改一');
  await v.type(v.labelled('API Key')[0], SECRET);
  const keyBox = v.labelled('API Key')[0];
  keyBox.value = SECRET;
  await v.click(v.buttons('保存')[0]);
  assert.equal(keyBox.value, '', '提交边界就清掉 Key 原文');
  assert.equal(keyBox.attrs.disabled, '');
  assert.equal(v.buttons('保存中…')[0].attrs.disabled, '');
  assert.deepEqual(['名称', '协议', '目标持有机'].map(label => v.labelled(label)[0].attrs.disabled), ['', '', '']);
  assert.deepEqual(['取消', '新建 Source', '测试当前配置'].map(label => v.buttons(label)[0].attrs.disabled), ['', '', '']);
  assert.deepEqual(cards(v).slice(0, 2).map(card => inCard(v, card, '编辑')[0].attrs.disabled), ['', '']);
  assert.equal(inCard(v, cards(v)[0], '删除')[0].attrs.disabled, '', '正在保存的这一条不能删');
  // 处理函数也不收（不只靠 disabled）：重复点、切编辑、新建、切持有机、取消、删这一条，外加一次整页重绘。
  await v.click(v.buttons('保存中…')[0]);
  await v.click(inCard(v, cards(v)[1], '编辑')[0]);
  await v.click(v.buttons('新建 Source')[0]);
  await v.pick(v.labelled('目标持有机')[0], 'owner-y');
  await v.click(v.buttons('取消')[0]);
  await v.type(v.labelled('名称')[0], '偷改');
  await v.type(keyBox, 'sk-late-typed');
  await v.click(inCard(v, cards(v)[0], '删除')[0]);
  await v.click(inCard(v, cards(v)[0], '删除这条来源')[0]);
  await v.click(v.buttons('刷新')[0]);
  assert.equal(v.admin.posts().length, 1, '只发了一次保存，没有删除');
  assert.ok(v.text().includes('编辑 s1') && v.text().includes('写入目标持有机：Mac'));
  assert.equal(v.labelled('名称')[0].attrs.value, '改一');
  assert.equal(v.admin.calls.filter(call => call.owner === 'owner-y').length, 0, '没切到 rig');
  slow.resolve({ ...v.admin.posts()[0].body, apiKey: undefined, recordId: leafId(11), keySet: true, configRevision: 2 });
  await flush();
  assert.ok(v.text().includes('已保存「改一」到 Mac'));
  assert.equal(v.labelled('标识 id').length, 0, '成功后收起');
  assert.deepEqual([v.admin.posts()[0].body.name, v.admin.posts()[0].body.apiKey], ['改一', SECRET]);
  assert.ok(!v.text().includes(SECRET) && !v.text().includes('sk-late-typed'));
});

for (const [button, path] of [['测试当前配置', '/sources/test'], ['拉取并回填型号', '/sources/models']]) {
  const models = path === '/sources/models';
  const success = model => models ? { ids: [model] } : connected(model);
  for (const change of ['原机换版', '目录换版', '原机缺项']) {
    for (const ok of [true, false]) test(`编辑已存探测 · ${button} · 已显示${ok ? '成功' : '失败'}后遇到${change}`, async t => {
      const reply = deferred();
      let sources = [original];
      const v = await savedTests(t, true, { 'GET /sources': () => ({ sources }), [`POST ${path}`]: () => reply.promise });
      const field = label => v.labelled(label)[0];
      const formText = () => v.classes('card form')[0].textContent;
      await v.press('编辑');
      await v.type(field('名称'), '未保存的名称');
      await v.type(field('型号列表'), '手填型号');
      await v.press(button);
      if (ok) reply.resolve(success('探测型号'));
      else if (models) reply.reject(new Error('旧版错误'));
      else reply.resolve({ ok: false, status: 401, latencyMs: 7, error: '旧版错误' });
      await flush();
      const feedback = models ? (ok ? /已回填 1 个型号/ : /拉取型号失败：旧版错误/)
        : (ok ? /连接成功.*HTTP 200.*探测型号/ : /连接失败.*HTTP 401.*旧版错误/);
      assert.match(formText(), feedback);
      await v.press('重新读取');
      assert.match(formText(), feedback, '同版重读保留提示');
      if (change === '目录换版') await v.publish(rebuilt);
      else {
        sources = change === '原机缺项' ? [] : [rebuilt];
        await v.press('重新读取');
      }
      assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body]), [['owner-x', path, { id: 's1' }]]);
      assert.equal(field('名称').attrs.value, '未保存的名称');
      assert.equal(field('接口地址 baseUrl').attrs.value, original.baseUrl);
      assert.equal(field('型号列表').textContent, models && ok ? '探测型号' : '手填型号');
      assert.doesNotMatch(formText(), /连接成功|连接失败|HTTP 200|HTTP 401|已回填|拉取型号失败|旧版错误/);
      if (!models) assert.doesNotMatch(formText(), /探测型号/);
    });

    for (const phase of ['发送前', '在途成功', '在途失败', '在途手填']) test(`编辑已存探测 · ${button} · ${phase}遇到${change}`, async t => {
      const pending = phase !== '发送前', slow = deferred();
      let reply = slow.promise;
      let sources = [original];
      const v = await savedTests(t, true, { 'GET /sources': () => ({ sources }), [`POST ${path}`]: () => reply });
      const calls = () => v.admin.posts().map(call => [call.owner, call.path, call.body]);
      const target = ['owner-x', path, { id: 's1' }];
      const field = label => v.labelled(label)[0];
      const formText = () => v.classes('card form')[0].textContent;
      await v.press('编辑');
      await v.type(field('型号列表'), '手填型号');
      if (pending) {
        await v.press(button);
        assert.deepEqual(calls(), [target]);
        assert.equal(v.buttons(button)[0].attrs.disabled, '');
        if (phase === '在途手填') await v.type(field('型号列表'), '后来手填');
      }
      if (change === '目录换版') await v.publish(rebuilt);
      else {
        sources = change === '原机缺项' ? [] : [rebuilt];
        await v.press('重新读取');
      }
      if (pending) {
        if (phase === '在途失败') slow.reject(new Error('迟到错误'));
        else slow.resolve(success('迟到型号'));
        await flush();
      } else await v.press(button);
      const expected = pending ? [target] : [];
      assert.deepEqual(calls(), expected);
      assert.match(formText(), /重新打开编辑.*核对/);
      assert.doesNotMatch(formText(), /连接成功|连接失败|已回填|测试失败|拉取型号失败|迟到|测试中…|拉取中…/);
      assert.equal(field('型号列表').textContent, phase === '在途手填' ? '后来手填' : '手填型号');
      assert.equal(field('接口地址 baseUrl').attrs.value, original.baseUrl);
      for (const label of [button, '保存', '取消']) assert.equal(v.buttons(label)[0].attrs.disabled, undefined);
      await v.press(button);
      assert.deepEqual(calls(), expected);
      sources = [rebuilt];
      await v.press('编辑');
      assert.equal(field('接口地址 baseUrl').attrs.value, rebuilt.baseUrl);
      assert.deepEqual(calls(), expected);
      reply = success('新版型号');
      await v.press(button);
      assert.deepEqual(calls(), [...expected, target]);
      assert.match(formText(), models ? /已回填 1 个型号/ : /连接成功.*新版型号/);
      assert.equal(field('型号列表').textContent, models ? '新版型号' : '');
    });
  }

  for (const mode of ['同版', '免鉴权', '临时 Key']) test(`编辑已存探测 · ${button} · ${mode}按原目标执行`, async t => {
    const v = await savedTests(t, true, { [`POST ${path}`]: () => success('当前型号') });
    await v.press('编辑');
    if (mode === '同版') {
      await v.list(original);
      await v.publish(src(2, { configRevision: 4 }));
      await v.publish(src(1, { ...rig, configRevision: 4 }));
    } else {
      await v.publish(rebuilt);
      if (mode === '免鉴权') await v.pick(v.labelled('鉴权方式')[0], 'none');
      else await v.type(v.labelled('API Key')[0], SECRET);
    }
    await v.press(button);
    assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path]), [['owner-x', path]]);
    const { body } = v.admin.last();
    if (mode === '同版') assert.deepEqual(body, { id: 's1' });
    else {
      assert.equal(body.source.baseUrl, original.baseUrl);
      assert.equal(body.source.authMode, mode === '免鉴权' ? 'none' : 'default');
      assert.ok(body.apiKey === (mode === '免鉴权' ? undefined : SECRET));
    }
    const checkFeedback = () => {
      assert.match(v.classes('card form')[0].textContent, models ? /已回填 1 个型号/ : /连接成功.*当前型号/);
      assert.equal(v.labelled('型号列表')[0].textContent, models ? '当前型号' : '');
    };
    checkFeedback();
    await v.list(mode === '同版' ? original : rebuilt);
    checkFeedback();
    assert.equal(v.admin.posts().length, 1);
  });
}

const probeSuccess = { ok: true, status: 200, models: ['fixture-returned-model'], latencyMs: 5 };
for (const [action, label, method, value, reply] of [
  ['models', '型号列表', 'type', 'fixture-user-input', { ids: probeSuccess.models }],
  ['test', '接口地址 baseUrl', 'type', 'https://new.example.com/v1', probeSuccess],
  ['models', '协议', 'pick', ANT, { ids: probeSuccess.models }],
  ['test', '鉴权方式', 'pick', 'bearer', { ok: false, error: '旧鉴权错误', latencyMs: 5 }],
  ['test', 'API Key', 'type', 'fixture-new-key', [403, { error: { message: '旧凭据错误' } }]],
  ['models', '额外请求头 headers', 'type', '{"x-team":"new"}', [500, { error: { message: '旧请求头错误' } }]],
  ['test', '清除已配置的 Key', 'tick', true, probeSuccess],
]) test(`草稿探测在途改${label}：保留输入，丢弃旧结果，手动重试才采用新结果`, async t => {
  const models = action === 'models', path = `/sources/${action}`;
  const button = models ? '拉取并回填型号' : '测试当前配置';
  const slow = deferred(), replies = [slow.promise, models ? { ids: ['fresh'] } : { ...probeSuccess, models: ['fresh'] }];
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [{ ...original, models: ['initial'] }] }, replies: { [`POST ${path}`]: () => replies.shift() } } });
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  const field = name => v.labelled(name)[0];
  const formText = () => v.classes('card form')[0].textContent;
  const checkDisabled = disabled => {
    for (const name of ['测试当前配置', '拉取并回填型号', '保存', '取消']) assert.equal(v.buttons(name)[0].attrs.disabled, disabled);
  };
  if (method !== 'tick') await v.type(field('API Key'), SECRET);
  v.admin.calls.length = 0;
  await v.click(v.buttons(button)[0]);
  const initial = v.admin.last().body;
  if (method === 'tick') assert.deepEqual(initial, { id: 's1' });
  else {
    assert.equal(initial.source.baseUrl, 'https://api.example.com/v1');
    assert.deepEqual(initial.source.models, ['initial']);
    assert.ok(initial.apiKey === SECRET);
  }
  assert.equal(field(label).attrs.disabled, undefined);
  await v[method](field(label), value);
  checkDisabled('');
  slow.resolve(reply);
  await flush();
  const expected = label === '型号列表' ? value : 'initial';
  assert.equal(field('型号列表').textContent, expected);
  assert.doesNotMatch(formText(), /已回填|连接成功|连接失败|测试失败|拉取型号失败|旧.*错误|fixture-returned-model|测试中…|拉取中…/);
  checkDisabled(undefined);
  const calls = () => v.admin.calls.map(({ method, path, owner, body }) => [method, path, owner, body.source?.id ?? body.id]);
  const target = ['POST', path, 'owner-x', 's1'];
  assert.deepEqual(calls(), [target]);
  await v.click(v.buttons(button)[0]);
  assert.deepEqual(calls(), [target, target]);
  const { source, apiKey } = v.admin.last().body;
  assert.deepEqual(source.models, [expected]);
  assert.equal(source.baseUrl, label === '接口地址 baseUrl' ? value : 'https://api.example.com/v1');
  assert.equal(source.protocol, label === '协议' ? ANT : CHAT);
  assert.equal(source.authMode, label === '鉴权方式' ? 'bearer' : 'default');
  assert.deepEqual(source.headers, label === '额外请求头 headers' ? { 'x-team': 'new' } : {});
  assert.ok(apiKey === (method === 'tick' ? undefined : label === 'API Key' ? value : SECRET));
  assert.equal(field('型号列表').textContent, models ? 'fresh' : expected);
  assert.match(formText(), models ? /已回填 1 个型号/ : /连接成功 .*1 个型号：fresh/);
  checkDisabled(undefined);
  await v.type(field('接口地址 baseUrl'), 'https://next.example.com/v1');
  assert.doesNotMatch(formText(), /已回填|连接成功/);
  assert.deepEqual(calls(), [target, target]);
});

test('草稿探测换表单：旧请求结束不解除新表单的忙态', async t => {
  const first = deferred(), second = deferred();
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [original, entry(2)] },
    replies: { 'POST /sources/models': () => first.promise, 'POST /sources/test': () => second.promise } } });
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  await v.click(v.buttons('拉取并回填型号')[0]);
  await v.click(inCard(v, cards(v)[1], '编辑')[0]);
  await v.click(v.buttons('测试当前配置')[0]);
  first.resolve({ ids: ['late-model'] });
  await flush();
  assert.equal(v.labelled('型号列表')[0].textContent, '');
  assert.match(v.text(), /测试中…/);
  assert.equal(v.buttons('保存')[0].attrs.disabled, '');
  await v.click(v.buttons('拉取并回填型号')[0]);
  second.resolve(probeSuccess);
  await flush();
  assert.match(v.text(), /连接成功 .*fixture-returned-model/);
  assert.equal(v.buttons('保存')[0].attrs.disabled, undefined);
  assert.deepEqual(v.admin.posts().map(({ path, owner, body }) => [path, owner, body]), [
    ['/sources/models', 'owner-x', { id: 's1' }], ['/sources/test', 'owner-x', { id: 's2' }],
  ]);
});

test('迟到的测试与拉型号：结果不写进后来打开的表单，旧表单的忙状态也不会卡住', async t => {
  for (const [button, path] of [['测试当前配置', '/sources/test'], ['拉取并回填型号', '/sources/models']]) {
    const slow = deferred();
    const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [original, entry(2, { models: ['keep-me'] })] }, replies: { [`POST ${path}`]: () => slow.promise } } });
    await v.click(inCard(v, cards(v)[0], '编辑')[0]);
    await v.click(v.buttons(button)[0]);
    assert.ok(v.text().includes(path.endsWith('test') ? '测试中…' : '拉取中…'));
    await v.click(inCard(v, cards(v)[1], '编辑')[0]);
    slow.resolve(path.endsWith('test') ? { ok: true, status: 200, models: ['x'], latencyMs: 5 } : { ids: ['late-1', 'late-2'] });
    await flush();
    assert.equal(v.labelled('标识 id')[0].attrs.value, 's2');
    assert.equal(v.labelled('型号列表')[0].textContent, 'keep-me');
    assert.ok(!v.text().includes('连接成功') && !v.text().includes('已回填') && !v.text().includes('测试中…') && !v.text().includes('拉取中…'));
    assert.equal(v.buttons(button)[0].attrs.disabled, undefined, '新表单的按钮可用');
  }
});

test('同一张表单里，切换目标持有机后迟到的探测结果也作废，且不卡住忙状态', async t => {
  const slow = deferred();
  const v = await openSources(t, undefined, { admin: { replies: { 'POST /sources/models': () => slow.promise } } });
  await v.click(v.buttons('新建 Source')[0]);
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://t.example.com/v1');
  await v.click(v.buttons('拉取并回填型号')[0]);
  await v.pick(v.labelled('目标持有机')[0], 'owner-y');
  slow.resolve({ ids: ['late'] });
  await flush();
  assert.equal(v.labelled('型号列表')[0].textContent, '');
  assert.equal(v.buttons('新建来源')[0].attrs.disabled, undefined);
});

test('删除别的来源不清正在编辑的表单的密码框；删的正是正在编辑的那条才收表单并清空', async t => {
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [entry(1), entry(2)] } } });
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  await v.type(v.labelled('API Key')[0], SECRET);
  const keyBox = v.labelled('API Key')[0];
  keyBox.value = SECRET;
  await v.click(inCard(v, cards(v)[1], '删除')[0]);
  await v.click(inCard(v, cards(v)[1], '删除这条来源')[0]);
  assert.deepEqual(v.admin.posts().at(-1).body, { target: { id: 's2', expectedRevision: 1 } });
  assert.equal(v.labelled('标识 id')[0].attrs.value, 's1', '无关的表单还在');
  assert.equal(keyBox.value, SECRET);
  await v.click(v.buttons('保存')[0]);
  assert.equal(v.admin.posts().at(-1).body.apiKey, SECRET);
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  await v.type(v.labelled('API Key')[0], SECRET);
  await v.click(inCard(v, cards(v)[0], '删除')[0]);
  await v.click(inCard(v, cards(v)[0], '删除这条来源')[0]);
  assert.equal(v.labelled('标识 id').length, 0, '删的正是编辑中的：表单收起');
  assert.equal(keyBox.value, '');
});

test('编辑已配 Key 的来源：改了连接配置后留空密码框测试或拉型号，不退回测旧配置，不发请求；没改、填了临时 Key、免鉴权才发探测', async t => {
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [{ ...original, headers: { 'X-Team': 'a' } }] } } });
  const probes = () => v.admin.posts().filter(call => /\/sources\/(test|models)$/.test(call.path));
  const both = async () => { await v.click(v.buttons('测试当前配置')[0]); await v.click(v.buttons('拉取并回填型号')[0]); };
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  await both();
  assert.deepEqual(probes().map(call => call.body), [{ id: 's1' }, { id: 's1' }], '没改：测已保存的');
  // 地址改了：不发请求，明确提示。
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://typo.example.com/v1');
  await both();
  assert.equal(probes().length, 2);
  assert.ok(v.text().includes('修改连接配置后测试请先保存，或填入临时 API Key'));
  assert.ok(!v.text().includes('连接成功'));
  // 只差结尾斜杠不算改。
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://api.example.com/v1/');
  await v.click(v.buttons('测试当前配置')[0]);
  assert.deepEqual(probes().at(-1).body, { id: 's1' });
  // 协议、鉴权方式、鉴权头、headers 任一改了都算。
  const changed = async (label, change) => {
    const before = probes().length;
    await change();
    await v.click(v.buttons('测试当前配置')[0]);
    assert.equal(probes().length, before, `${label} 改了不发请求`);
    assert.ok(v.text().includes('修改连接配置后测试请先保存'));
    await v.click(v.buttons('取消')[0]);
    await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  };
  await changed('protocol', () => v.pick(v.labelled('协议')[0], ANT));
  await changed('authMode', () => v.pick(v.labelled('鉴权方式')[0], 'bearer'));
  await changed('authMode→header', () => v.pick(v.labelled('鉴权方式')[0], 'header'));
  await changed('headers', () => v.type(v.labelled('额外请求头 headers')[0], '{"x-team": "b"}'));
  // 填了临时 Key：带当前草稿发临时探测。
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://typo.example.com/v1');
  await v.type(v.labelled('API Key')[0], 'sk-temp-key-123456');
  await v.click(v.buttons('拉取并回填型号')[0]);
  assert.deepEqual([probes().at(-1).body.source.baseUrl, probes().at(-1).body.apiKey], ['https://typo.example.com/v1', 'sk-temp-key-123456']);
  // 免鉴权：不要 Key，直接带草稿。
  await v.type(v.labelled('API Key')[0], '');
  await v.pick(v.labelled('鉴权方式')[0], 'none');
  await v.click(v.buttons('测试当前配置')[0]);
  assert.deepEqual([probes().at(-1).body.source.authMode, Object.hasOwn(probes().at(-1).body, 'apiKey')], ['none', false]);
  assert.ok(v.text().includes('连接成功 · HTTP 200 · 42 毫秒'));
});

test('直连信息的展开状态在重绘后保持：点复制后 <details> 仍展开，复制提示可见；用户收起后才收起', async t => {
  const v = await openSources(t);
  const detailsOf = i => v.page.all(n => n.tag === 'details', cards(v)[i])[0];
  assert.equal(detailsOf(0).attrs.open, undefined);
  detailsOf(0).fire('toggle', { target: { open: true } });
  await v.click(inCard(v, cards(v)[0], '复制记录 ID')[0]);
  assert.equal(detailsOf(0).attrs.open, '', '重绘后仍展开');
  assert.ok(cards(v)[0].textContent.includes('这里不能自动复制，请选中上面的文字手动复制'));
  assert.equal(detailsOf(1).attrs.open, undefined, '别的卡片不受影响');
  await v.click(inCard(v, cards(v)[0], '复制直连路径')[0]);
  assert.equal(detailsOf(0).attrs.open, '');
  detailsOf(0).fire('toggle', { target: { open: false } });
  await v.click(v.buttons('刷新')[0]);
  assert.equal(detailsOf(0).attrs.open, undefined, '用户收起后重绘保持收起');
});

test('编辑保存遇到过期表单的 409：展示冲突提示，保留已填的内容，新建不带 expectedRevision', async t => {
  const conflict = { error: { message: '来源已被修改或删除，请刷新后重试' } };
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [entry(1, { configRevision: 7 })] }, replies: { 'POST /sources': () => [409, conflict] } } });
  await v.click(v.buttons('编辑')[0]);
  await v.type(v.labelled('名称')[0], '过期的改名');
  await v.click(v.buttons('保存')[0]);
  assert.equal(v.admin.posts()[0].body.expectedRevision, 7);
  assert.equal(Object.hasOwn(v.admin.posts()[0].body, 'createOnly'), false);
  assert.ok(v.text().includes('保存失败：来源已被修改或删除，请刷新后重试'));
  assert.equal(v.labelled('名称')[0].attrs.value, '过期的改名', '表单与已填内容还在');
});

// ——— 底栏、在途保护与结果不明的核对 ———
const unknownSave = () => { throw refused('timeout', '等不到回答', 'unknown'); };
const footBar = v => v.page.all(n => n.attrs?.class === 'line bar', v.classes('foot')[0])[0];

test('路由策略底栏：左「放弃修改」、右「保存策略」；放弃修改恢复到最近一次加载或保存的那一版，不发请求、不动 base', async t => {
  const v = await open(t, [X], { answers: { x: { save: () => ({ version: { generation: 4, editor: 'owner-x' } }) } } });
  assert.deepEqual(footBar(v).children.map(button => [button.textContent, button.attrs.disabled]), [['放弃修改', ''], ['保存策略', '']], '没改动时都不可用');
  assert.equal(v.buttons('重新加载').length, 1, '没改动时可以重新加载');
  await v.type(v.labelled('组名')[0], 'typed');
  assert.equal(v.buttons('放弃修改')[0].attrs.disabled, undefined);
  await v.click(v.buttons('放弃修改')[0]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'g');
  assert.ok(!v.text().includes('有尚未保存的修改'));
  assert.deepEqual([v.log.calls, v.log.queries.length], [[], 1], '只有开头那次 status');
  await v.type(v.labelled('组名')[0], 'saved');
  await v.click(v.buttons('保存策略')[0]);
  await v.type(v.labelled('组名')[0], 'again');
  await v.click(v.buttons('放弃修改')[0]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'saved', '恢复到刚保存的那一版');
  await v.type(v.labelled('组名')[0], 'third');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([lastSave(v.log).input.base, Object.keys(lastSave(v.log).input.groups)], [{ generation: 4, editor: 'owner-x' }, ['third']]);
});

test('保存策略在途：重复点击只发一次，放弃修改锁着；明确拒绝就地报错、草稿留着、可以改了再存', async t => {
  const reply = deferred();
  const v = await open(t, [X], { answers: { x: { save: () => reply.promise } } });
  await v.type(v.labelled('组名')[0], 'A');
  await v.click(v.buttons('保存策略')[0]);
  await v.click(v.buttons('保存中…')[0]);
  assert.equal(v.buttons('放弃修改')[0].attrs.disabled, '');
  await v.click(v.buttons('放弃修改')[0]);
  assert.equal(v.buttons('重新加载').length, 0);
  assert.equal(v.log.calls.length, 1);
  reply.reject(refused('invalid_input', '组名不合规'));
  await flush();
  assert.ok(v.text().includes('保存失败：组名不合规'));
  assert.equal(v.labelled('组名')[0].attrs.value, 'A', '放弃修改没有在写入中生效');
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, undefined);
  assert.equal(v.buttons('核对保存结果').length, 0, '明确拒绝不需要核对');
});

function waitingAtBase(v) {
  assert.match(v.text(), /Mac 仍是保存前的版本.*暂未看到.*仍可能生效/);
  assert.doesNotMatch(v.text(), /没有生效|已保存|放弃修改并重新加载/);
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
  assert.equal(v.buttons('核对保存结果')[0].attrs.disabled, undefined);
  assert.match(v.text(), /有尚未保存的修改/);
}

async function endAtBase(v) {
  waitingAtBase(v);
  const before = v.log.queries.length;
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']]);
  assert.equal(v.log.calls.length, 1);
  assert.equal(v.buttons('核对保存结果').length, 0);
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), [undefined, undefined]);
}

for (const start of [null, X.version]) for (const receipt of [false, true]) test(
  `策略保存等待读取机器信息（基线 ${start ?? '空'}）：${receipt ? '直接收到成功回执' : '首次核对后原请求才生效'}`, async t => {
  const machine = deferred(), x = { ...X, version: start }, y = { ...Y, version: start };
  const sync = new PolicySync({
    list: () => machine.promise,
    put: (_, { spec }) => v.log.feed({ type: 'MODIFIED', entry: { ...entryOf(x), spec } }),
  });
  if (start) sync.adopt(entryOf(x).spec);
  let write;
  const v = await open(t, [x, y], { answers: { x: {
    status: () => ({ ...statusOf(x), version: sync.applied?.version ?? null }),
    save: input => {
      write = sync.save(input);
      return receipt ? write : unknownSave();
    },
  } } });
  if (!start) await v.click(v.buttons('添加组')[0]);
  await v.type(v.labelled('组名')[0], 'submitted');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(lastSave(v.log).input.base, versionOf(x));
  const check = async () => {
    const before = v.log.queries.length;
    await v.click(v.buttons('核对保存结果')[0]);
    assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']]);
  };
  let keep;
  if (!receipt) {
    assert.match(v.text(), /锚点：rig/);
    await check();
    waitingAtBase(v);
    [keep] = v.buttons('保留草稿并结束等待');
    assert.ok(keep);
    await v.type(v.labelled('组名')[0], 'latest');
    await v.click(v.buttons('刷新')[0]);
    await v.click(v.buttons('保存策略')[0]);
    await v.click(v.buttons('放弃修改')[0]);
    waitingAtBase(v);
  }
  machine.resolve([{ local: true, id: 'owner-x' }]);
  const generation = start ? 4 : 1;
  assert.deepEqual(await write, { version: { generation, editor: 'owner-x' } });
  await flush();
  if (receipt) {
    assert.ok(v.text().includes(`已保存，新版本是第 ${generation} 版`));
    assert.doesNotMatch(v.text(), /核对保存结果|有尚未保存的修改|结束等待/);
  } else {
    await v.click(keep);
    assert.deepEqual(v.log.queries.map(q => q.ref.id), ['rec-x', 'rec-y', 'rec-x', 'rec-y']);
    waitingAtBase(v);
    await check();
    assert.ok(v.text().includes(`Mac 已应用第 ${generation} 版`));
    assert.match(v.text(), /尚未确认写入磁盘.*之后又有新的修改.*有尚未保存的修改/);
    assert.doesNotMatch(v.text(), /已保存|没有生效|结束等待/);
    assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
    assert.equal(v.labelled('组名')[0].attrs.value, 'latest');
  }
  assert.deepEqual(v.log.calls.map(c => [c.ref.id, c.operation]), [['rec-x', 'save']]);
});

test('同版结束等待只复核原机，目录同代推进再退回使旧回复失效，重试保留最新输入和原锚点，另行保存仍检查冲突', async t => {
  const x = { ...X }, answers = { save: unknownSave };
  const v = await open(t, [x, Y], { answers: { x: answers, y: { save: () => { throw refused('conflict', '策略已更新'); } } } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  await v.click(v.buttons('核对保存结果')[0]);
  waitingAtBase(v);
  assert.match(v.text(), /只读复核 Mac 的第 3 版.*只结束本页等待.*仍可能生效.*覆盖/);
  const [old] = v.buttons('保留草稿并结束等待'), first = deferred();
  answers.status = () => first.promise;
  await v.click(old);
  await v.click(old);
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  publish(v, x, [3, 'owner-y'], GROUPS);
  publish(v, x, X.version, GROUPS);
  first.resolve(statusOf(X));
  await flush();
  assert.match(v.text(), /核对回复已过时.*第 3 版（编辑者 rig）.*重新核对/);
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
  delete answers.status;
  await v.click(v.buttons('核对保存结果')[0]);
  await v.click(old);
  waitingAtBase(v);
  const second = deferred(), locked = footBar(v).children;
  answers.status = () => second.promise;
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  await v.type(v.labelled('组名')[0], 'latest');
  second.resolve(statusOf(X));
  await flush();
  await v.click(locked[0]);
  await v.click(locked[1]);
  assert.deepEqual(v.log.queries.slice(2).map(q => [q.ref.id, q.operation]), Array(4).fill(['rec-x', 'status']));
  assert.equal(v.log.calls.length, 1);
  await v.click(v.buttons('刷新')[0]);
  assert.match(v.text(), /锚点：rig.*已结束本页等待.*仍可能生效.*有尚未保存的修改/);
  assert.equal(v.labelled('组名')[0].attrs.value, 'latest');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base, Object.keys(lastSave(v.log).input.groups)], [2, 'rec-y', versionOf(X), ['latest']]);
  assert.match(v.text(), /策略已被别处更新/);
  assert.equal(v.labelled('组名')[0].attrs.value, 'latest');
});

test('保存策略结果不明：锁住保存与放弃修改，只读「核对保存结果」查原节点；仍是保存前的版本，手动结束等待后再存且 base 不变', async t => {
  const v = await open(t, [mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), Y], { answers: { x: { save: unknownSave } } });
  await v.type(v.labelled('组名')[0], 'g2');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
  await v.click(v.buttons('保存策略')[0]);
  await v.click(v.buttons('放弃修改')[0]);
  assert.equal(v.log.calls.length, 1, '不盲重发');
  const before = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']], '只读查原节点，不调 save');
  await endAtBase(v);
  assert.equal(v.labelled('组名')[0].attrs.value, 'g2');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([lastSave(v.log).ref.id, lastSave(v.log).input.base, Object.keys(lastSave(v.log).input.groups)], ['rec-y', { generation: 3, editor: 'owner-x' }, ['g2']]);
});

for (const verifyFirst of [false, true]) for (const [generation, retry] of [[4, 4], [4, 3], [3]]) test(
  (verifyFirst ? `单节点核对先读到第 3 版，自动重连 Mac 才读到第 ${generation} 版` : `普通核对第 3 版迟到，Mac 重连先读到第 ${generation} 版`)
  + (retry ? `：保留未决，再核对读到第 ${retry} 版` : '：仍待确认'), async t => {
  const x = { ...X }, answers = { save: unknownSave }, reply = deferred();
  const v = await open(t, [x], { answers: { x: answers } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(lastSave(v.log).input.base, versionOf(X));
  const locks = () => footBar(v).children.map(button => button.attrs.disabled);
  const reads = () => v.log.queries.map(q => [q.ref.id, q.operation]);
  const mac = ['rec-x', 'status'];
  let queries = 0;
  answers.status = () => verifyFirst && ++queries === 1 ? statusOf(X) : reply.promise;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.equal(v.log.queries.length, verifyFirst ? 3 : 2, '初次连接、普通核对，核对先返回时自动重连');
  assert.deepEqual(locks(), ['', ''], '等核对或重连期间保存与放弃仍锁着');
  assert.equal(v.buttons('核对中…')[0].attrs.disabled, '');
  assert.doesNotMatch(v.text(), /没有生效/);
  await v.type(v.labelled('组名')[0], 'during');
  delete answers.status;
  publish(v, x, [generation, 'owner-x'], generation === 4 ? { mine: GROUPS.g } : GROUPS);
  await flush();
  assert.deepEqual(reads(), [mac, mac, mac]);
  if (!verifyFirst) assert.match(v.text(), /锚点：Mac.*核对中…/);
  reply.resolve(statusOf(verifyFirst ? x : X));
  await flush();
  assert.deepEqual(reads(), [mac, mac, mac], '核对与重连结束不自动重查');
  if (retry) {
    assert.match(v.text(), /当前最高策略版本：第 4 版.*锚点：Mac/);
    assert.equal(v.buttons('核对保存结果')[0].attrs.disabled, undefined);
    assert.doesNotMatch(v.text(), /没有生效|已保存|版本回退/);
    assert.match(v.text(), /核对回复已过时.*Mac.*第 4 版.*仍未确认.*可以再核对/);
    assert.deepEqual(locks(), ['', '']);
    assert.equal(v.buttons('保留草稿并结束等待').length, 0);
    assert.equal(v.buttons('放弃修改并重新加载').length, 0);
    if (retry === 3) x.version = X.version;
    await v.click(v.buttons('核对保存结果')[0]);
    assert.deepEqual(reads(), [mac, mac, mac, mac]);
    if (retry === 3) assert.match(v.text(), /比之前核对到的第 4 版旧（版本回退.*仍未确认/);
    else assert.match(v.text(), /Mac 已应用第 4 版.*尚未确认写入磁盘.*之后又有新的修改/);
    assert.deepEqual(locks(), ['', '']);
  } else {
    waitingAtBase(v);
  }
  assert.equal(v.labelled('组名')[0].attrs.value, 'during');
  assert.match(v.text(), /有尚未保存的修改/);
  assert.deepEqual(v.log.calls.map(c => [c.ref.id, c.operation]), [['rec-x', 'save']]);
});

for (const [back, label] of [
  [[2, 'owner-x'], '第 2 版'],
  [null, '空策略'],
  [[3, 'owner-a'], '第 3 版（编辑者 owner-a）'],
]) test(`单节点核对第 3 版后自动重连读回${label}：保留未决，原机恢复到提交基线后再核对并手动结束等待才解锁`, async t => {
  const x = { ...X }, answers = { save: unknownSave }, reconnect = deferred();
  const v = await open(t, [x], { answers: { x: answers } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  let reads = 0;
  answers.status = () => ++reads === 1 ? statusOf(X) : reconnect.promise;
  await v.click(v.buttons('核对保存结果')[0]);
  const locks = () => footBar(v).children.map(button => button.attrs.disabled);
  assert.equal(reads, 2);
  assert.deepEqual(locks(), ['', '']);
  assert.equal(v.buttons('核对中…')[0].attrs.disabled, '');
  assert.match(v.text(), /保存结果未知/);
  assert.doesNotMatch(v.text(), /没有生效|已保存|版本回退/);
  await v.type(v.labelled('组名')[0], 'during');
  delete answers.status;
  x.version = back;   // 目录仍是提交基线，只有原节点的 status 读到回退
  reconnect.resolve(statusOf(x));
  await flush();
  const held = () => {
    assert.ok(v.text().includes(`Mac 现在是${label}，比这次保存提交时基于的第 3 版`), v.text());
    assert.match(v.text(), /版本回退.*结果仍未确认.*可以再核对.*有尚未保存的修改/);
    assert.doesNotMatch(v.text(), /没有生效|已保存|保留草稿并结束等待|放弃修改并重新加载/);
    assert.deepEqual(locks(), ['', '']);
    assert.equal(v.buttons('核对保存结果')[0].attrs.disabled, undefined);
    assert.equal(v.labelled('组名')[0].attrs.value, 'during');
    assert.equal(v.log.calls.length, 1);
  };
  held();
  assert.equal(v.log.queries.length, 3);
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.map(q => [q.ref.id, q.operation]), Array(4).fill(['rec-x', 'status']));
  held();
  x.version = X.version;
  await v.click(v.buttons('核对保存结果')[0]);
  await endAtBase(v);
  assert.equal(v.log.calls.length, 1);
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).input.base, Object.keys(lastSave(v.log).input.groups)], [2, versionOf(X), ['during']]);
});

function assertStaleCheck(v, draft) {
  assert.doesNotMatch(v.text(), /没有生效|已保存|版本回退|核对结果：/);
  assert.match(v.text(), /核对回复已过时.*重新核对/);
  assert.equal(v.labelled('组名')[0].attrs.value, draft);
  assert.match(v.text(), /有尚未保存的修改/);
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
  assert.equal(v.buttons('核对保存结果')[0].attrs.disabled, undefined);
  assert.equal(v.buttons('放弃修改并重新加载').length, 0);
}

async function holdDirectoryCheck(t, { reconnect = false, before } = {}) {
  const x = { ...X }, y = { ...Y }, answers = { save: unknownSave }, reply = deferred();
  const v = await open(t, reconnect ? [x] : [x, y], { answers: { x: answers } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  if (before) publish(v, x, before, GROUPS);
  let reads = 0;
  answers.status = () => reconnect && ++reads === 1 ? statusOf(X) : reply.promise;
  await v.click(v.buttons('核对保存结果')[0]);
  delete answers.status;
  assert.deepEqual(v.log.queries.map(q => q.ref.id), ['rec-x', reconnect ? 'rec-x' : 'rec-y', 'rec-x']);
  return { v, x, y, reply };
}

for (const [scenario, pushed] of [
  ['原机推进', [4, 'owner-x']],
  ['同代编辑者推进', [3, 'owner-z']],
  ['推进后重画旧版', [4, 'owner-x']],
  ['等待重连时推进', [4, 'owner-x']],
]) test(`普通核对期间目录${scenario}：迟到的基线回复不解锁，手动再核对只读原机`, async t => {
  const { v, x, reply } = await holdDirectoryCheck(t, { reconnect: scenario === '等待重连时推进' });
  publish(v, x, pushed, { mine: GROUPS.g });
  if (scenario === '推进后重画旧版') publish(v, x, X.version, GROUPS);
  reply.resolve(statusOf(X));
  await flush();
  assertStaleCheck(v, 'mine');
  await v.click(v.buttons('保存策略')[0]);
  assert.equal(v.log.queries.length, 3);
  if (x.version[0] !== 4) publish(v, x, [4, 'owner-x'], { mine: GROUPS.g });
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(3).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']]);
  assert.match(v.text(), /Mac 已应用第 4 版.*尚未确认写入磁盘/);
  assert.equal(v.labelled('组名')[0].attrs.value, 'mine');
  assert.deepEqual(v.log.calls.map(c => [c.ref.id, c.operation, c.input.base]), [['rec-x', 'save', versionOf(X)]]);
});

test('目录先推第 6 版再退回第 3 版，原机只实读到第 3 版，重新核对基线仍待确认', async t => {
  const { v, x, reply } = await holdDirectoryCheck(t);
  publish(v, x, [6, 'owner-x'], GROUPS);
  publish(v, x, X.version, GROUPS);
  reply.resolve(statusOf(X));
  await flush();
  assertStaleCheck(v, 'mine');
  await v.click(v.buttons('核对保存结果')[0]);
  waitingAtBase(v);
  assert.equal(v.log.calls.length, 1);
});

test('普通核对期间目录推到第 6 版，实读第 5 版不结案，再读第 4 版按从第 5 版回退处理', async t => {
  const { v, x, reply } = await holdDirectoryCheck(t);
  publish(v, x, [6, 'owner-x'], GROUPS);
  reply.resolve(statusOf({ ...X, version: [5, 'owner-x'] }));
  await flush();
  assertStaleCheck(v, 'mine');
  publish(v, x, [4, 'owner-x'], { mine: GROUPS.g });
  await v.click(v.buttons('核对保存结果')[0]);
  assert.match(v.text(), /第 4 版.*比之前核对到的第 5 版旧.*版本回退/);
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, '');
  assert.equal(v.buttons('放弃修改并重新加载').length, 0);
  assert.equal(v.log.calls.length, 1);
});

test('已有重载入口时 Mac 实读第 5 版、目录先推第 6 版，rig 必须追到完整第 5 版并有快照才能显式重载', async t => {
  const x = { ...X }, y = { ...Y }, answers = { save: unknownSave }, reply = deferred();
  const v = await open(t, [x, y], { answers: { x: answers } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  publish(v, x, [4, 'owner-x'], { mine: GROUPS.g });
  publish(v, y, x.version, x.spec);
  await v.click(v.buttons('核对保存结果')[0]);
  assert.match(v.text(), /锚点：rig.*Mac 已应用第 4 版/);
  assert.equal(v.buttons('放弃修改并重新加载')[0].attrs.disabled, undefined);

  await v.type(v.labelled('组名')[0], 'new-draft');
  const five = [5, 'owner-x'], groups = { synced: GROUPS.g };
  publish(v, x, five, groups);
  const read = statusOf(x);
  answers.status = () => reply.promise;
  await v.click(v.buttons('核对保存结果')[0]);
  publish(v, x, [6, 'owner-x'], GROUPS);
  reply.resolve(read);
  await flush();
  assert.match(v.text(), /核对回复已过时.*目录显示 Mac 已更新到第 6 版.*重新核对/);
  assert.doesNotMatch(v.text(), /没有生效|已保存|版本回退|核对结果：/);

  const rejectReload = async reason => {
    await v.click(v.buttons('放弃修改并重新加载')[0]);
    assert.equal(v.labelled('组名')[0].attrs.value, 'new-draft');
    assert.match(v.text(), reason);
    assert.match(v.text(), /有尚未保存的修改/);
    assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
    assert.equal(v.buttons('核对保存结果')[0].attrs.disabled, undefined);
    assert.equal(v.buttons('放弃修改并重新加载')[0].attrs.disabled, undefined);
    await v.click(v.buttons('保存策略')[0]);
    assert.deepEqual(v.log.calls.map(c => [c.ref.id, c.operation, c.input.base]), [['rec-x', 'save', versionOf(X)]]);
  };
  await rejectReload(/没有重新加载：锚点 rig 已应用的是第 4 版，比核对到的 Mac 第 5 版旧/);
  publish(v, y, [5, 'owner-a'], GROUPS);
  await rejectReload(/第 5 版（编辑者 owner-a），比核对到的 Mac 第 5 版（编辑者 Mac）旧/);
  y.version = five;
  await rejectReload(/锚点已应用的第 5 版还没同步到本页/);
  publish(v, y, five, groups);
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.deepEqual(v.log.queries.slice(3).map(q => q.ref.id), ['rec-x', 'rec-y', 'rec-y', 'rec-y', 'rec-y']);
  assert.equal(v.labelled('组名')[0].attrs.value, 'synced');
  assert.doesNotMatch(v.text(), /有尚未保存的修改|核对保存结果/);
  assert.equal(v.log.calls.length, 1);
  await v.type(v.labelled('组名')[0], 'again');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base, Object.keys(lastSave(v.log).input.groups)],
    [2, 'rec-y', { generation: 5, editor: 'owner-x' }, ['again']]);
});

for (const [scenario, target, before, generation, expected] of [
  ['其他节点推进', 'y', false, 3, /Mac 仍是保存前的版本，暂未看到这次保存的结果/],
  ['请求前已有新版并同版重画', 'x', true, 3, /Mac 仍是保存前的版本，暂未看到这次保存的结果/],
  ['回复等于推送', 'x', false, 4, /Mac 已应用第 4 版.*尚未确认写入磁盘/],
  ['回复高于推送', 'x', false, 5, /第 5 版.*还没同步到本页/],
]) test(`普通核对期间目录对照：${scenario}，按实读版本判断`, async t => {
  const four = [4, 'owner-x'];
  const { v, x, y, reply } = await holdDirectoryCheck(t, { before: before ? four : null });
  publish(v, target === 'y' ? y : x, four, { mine: GROUPS.g });
  reply.resolve(statusOf({ ...X, version: [generation, 'owner-x'] }));
  await flush();
  assert.match(v.text(), expected);
  assert.equal(v.log.calls.length, 1);
});

for (const [generation, change] of [[3, '删除重建'], [3, '归属变化'], [5, '删除重建'], [5, '归属变化'], [5, '记录有效']]) test(
  `rig 作锚点，普通核对 Mac 第 ${generation} 版时${change}，再核对第 4 版只认有效回复的版本下限`, async t => {
  const x = { ...X }, y = { ...Y }, answers = { save: unknownSave }, reply = deferred();
  const v = await open(t, [x, y], { answers: { x: answers } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  answers.status = () => reply.promise;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.match(v.text(), /锚点：rig.*核对中…/);
  delete answers.status;
  const four = { version: [4, 'owner-x'], spec: { mine: GROUPS.g } };
  if (change === '删除重建') {
    v.log.feed({ type: 'DELETED', entry: entryOf(x) });
    Object.assign(x, four);
    v.log.feed({ type: 'ADDED', entry: entryOf(x) });
  } else if (change === '归属变化') {
    v.log.feed({ type: 'MODIFIED', entry: { ...entryOf(x), owner: 'other' } });
  }
  reply.resolve(statusOf({ ...X, version: [generation, 'owner-x'] }));
  await flush();
  const mac = ['rec-x', 'status'], rig = ['rec-y', 'status'];
  const reads = () => v.log.queries.map(q => [q.ref.id, q.operation]);
  assert.deepEqual(reads(), [mac, rig, mac]);
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(v.log.calls.map(c => [c.ref.id, c.operation, c.input.base]), [['rec-x', 'save', versionOf(X)]]);
  if (change === '记录有效') assert.match(v.text(), /第 5 版.*还没同步到本页/);
  else assertStaleCheck(v, 'mine');
  if (change !== '删除重建') publish(v, x, four.version, four.spec);
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(reads(), [mac, rig, mac, mac]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'mine');
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
  if (change === '记录有效') {
    assert.match(v.text(), /第 4 版.*比之前核对到的第 5 版旧.*版本回退/);
    assert.equal(v.buttons('放弃修改并重新加载').length, 0);
  } else {
    assert.doesNotMatch(v.text(), /版本回退/);
    assert.match(v.text(), /Mac 已应用第 4 版.*尚未确认写入磁盘/);
    await v.type(v.labelled('组名')[0], 'later');
    publish(v, y, four.version, four.spec);
    await v.click(v.buttons('放弃修改并重新加载')[0]);
    assert.deepEqual(reads(), [mac, rig, mac, mac, rig]);
    assert.equal(v.labelled('组名')[0].attrs.value, 'mine');
    assert.doesNotMatch(v.text(), /有尚未保存的修改|核对保存结果/);
  }
  assert.equal(v.log.calls.length, 1);
});

test('普通核对等待重连期间 Mac 记录归属变化，旧重连的第 5 版不能抬高下限', async t => {
  const x = { ...X }, answers = { save: unknownSave }, held = deferred();
  const v = await open(t, [x], { answers: { x: answers } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  let reads = 0;
  answers.status = () => ++reads === 2 ? held.promise : statusOf(x);
  await v.click(v.buttons('核对保存结果')[0]);
  assert.equal(reads, 2);
  v.log.feed({ type: 'MODIFIED', entry: { ...entryOf(x), owner: 'other' } });
  held.resolve(statusOf({ ...X, version: [5, 'owner-x'] }));
  await flush();
  assertStaleCheck(v, 'mine');
  assert.equal(reads, 3, '归属变化后重新读一次确认连接');
  publish(v, x, [4, 'owner-x'], { mine: GROUPS.g });
  const before = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']]);
  assert.match(v.text(), /Mac 已应用第 4 版.*尚未确认写入磁盘/);
  assert.equal(v.log.calls.length, 1);
});

test('普通核对期间 Mac 目录推进且刷新读到 rig 新版，旧回复过时，再查 Mac 实读仍是基线也不解锁', async t => {
  const { v, x, y, reply } = await holdDirectoryCheck(t);
  publish(v, x, [4, 'owner-x'], GROUPS);
  publish(v, y, [5, 'owner-y'], GROUPS);
  await v.click(v.buttons('刷新')[0]);
  assert.match(v.text(), /锚点：rig.*核对中…/);
  reply.resolve(statusOf(X));
  await flush();
  assert.deepEqual(v.log.queries.map(q => q.ref.id), ['rec-x', 'rec-y', 'rec-x', 'rec-y']);
  assertStaleCheck(v, 'mine');
  x.version = X.version;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(4).map(q => q.ref.id), ['rec-x']);
  waitingAtBase(v);
  assert.equal(v.log.calls.length, 1);
});

for (const [scenario, same, change] of [
  ['同序', true, groups => groups],
  ['组换序', true, ({ g, other }) => ({ other, g })],
  ['API 换序', true, ({ g, other }) => ({ g: { ...g, apis: { [ANT]: g.apis[ANT], [CHAT]: g.apis[CHAT] } }, other })],
  ['成员换序', false, groups => { groups.g.apis[CHAT].tiers[0].members.reverse(); return groups; }],
  ['值变化', false, groups => { groups.g.paidFallback = true; return groups; }],
]) test(`保存内容核对 · 策略${scenario}，只读原节点并保留草稿与保存锁`, async t => {
  const x = { ...X, spec: { g: GROUPS.g, other: GROUPS.g } };
  const v = await open(t, [x, Y], { answers: { x: { save: unknownSave } } });
  await v.click(v.buttons('提供此协议')[1]);
  await v.click(v.buttons('添加 tier')[1]);
  await v.type(v.labelled('tier 名称')[1], '兜底');
  await v.click(v.buttons('保存策略')[0]);
  const { groups, base } = lastSave(v.log).input;
  assert.deepEqual(base, versionOf(X));
  assert.deepEqual(Object.keys(groups.g.apis), [CHAT, ANT]);
  x.version = [4, 'owner-x'];
  const entry = entryOf(x);
  entry.spec.groups = change(structuredClone(groups));
  v.log.feed({ type: 'MODIFIED', id: entry.id, entry });
  const before = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']]);
  assert.deepEqual(v.log.calls.map(c => [c.ref.id, c.operation]), [['rec-x', 'save']]);
  assert.match(v.text(), same ? /已应用第 4 版.*内容与这次提交的一致.*尚未确认写入磁盘/ : /不是这次提交写下的那一版/);
  assert.deepEqual(v.labelled('组名').map(n => n.attrs.value), ['g', 'other']);
  assert.equal(v.labelled('tier 名称')[1].attrs.value, '兜底');
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
  assert.equal(v.buttons('核对保存结果')[0].attrs.disabled, undefined);
});

test('核对失败可再核对、核对中不重复发；有这台编辑、内容一致的新版本也只说已应用、尚未确认写盘，不结案，核对途中的新修改仍是未保存', async t => {
  const x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), gate = {};
  const v = await open(t, [x, Y], { answers: { x: { save: unknownSave, status: (input, n) => (gate.status ? gate.status() : statusOf(n)) } } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  gate.status = () => { throw new Error('离线'); };
  await v.click(v.buttons('核对保存结果')[0]);
  assert.ok(v.text().includes('核对失败：Mac（离线），保存结果仍未知'));
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, '');
  const reply = deferred();
  gate.status = () => reply.promise;
  await v.click(v.buttons('核对保存结果')[0]);
  await v.click(v.buttons('核对中…')[0]);
  assert.equal(v.log.queries.filter(q => q.ref.id === 'rec-x').length, 3, '开头一次、核对两次；核对中重复点不再发');
  await v.type(v.labelled('组名')[0], 'newer');
  publish(v, x, [4, 'owner-x'], { mine: { tiers: free([[1, 'm1'], [2, 'm2']]) } });
  reply.resolve(statusOf(x));
  await flush();
  assert.ok(v.text().includes('核对结果：Mac 已应用第 4 版，由它编辑、内容与这次提交的一致；但没收到这次保存的成功回执，尚未确认写入磁盘，节点重启可能退回旧策略；之后又有新的修改，还没保存'));
  assert.ok(!v.text().includes('核对结果：已保存'), '匹配的快照不是成功回执');
  assert.ok(v.text().includes('有尚未保存的修改'), '旧回包不清掉新修改');
  assert.deepEqual([v.buttons('保存策略')[0].attrs.disabled, v.buttons('核对保存结果').length], ['', 1], '不结案、不解锁');
  await v.click(v.buttons('刷新')[0]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'newer', '重画后草稿仍是新修改');
});

for (const fallback of [false, true]) test(`第 4 版目录推送早于保存超时：${fallback ? '核对不抢 rig，重载拒绝旧版，rig 失联后回到 Mac' : '单节点核对后直接重载 Mac'}，只读不重发`, async t => {
  const x = { ...X }, receipt = deferred();
  const v = await open(t, fallback ? [x, Y] : [x], { answers: { x: { save: () => receipt.promise } } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([lastSave(v.log).ref.id, lastSave(v.log).input.base], ['rec-x', versionOf(X)]);
  publish(v, x, [4, 'owner-x'], { mine: GROUPS.g });
  await v.type(v.labelled('组名')[0], 'newer');
  receipt.reject(refused('timeout', '等不到回答', 'unknown'));
  await flush();
  assert.match(v.text(), /保存结果未知/);
  await v.click(v.buttons('核对保存结果')[0]);
  assert.match(v.text(), /Mac 已应用第 4 版.*尚未确认写入磁盘.*有尚未保存的修改/);
  assert.doesNotMatch(v.text(), /已保存|没有生效/);
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
  assert.equal(v.labelled('组名')[0].attrs.value, 'newer');
  const reads = () => v.log.queries.map(q => [q.ref.id, q.operation]);
  const mac = ['rec-x', 'status'], rig = ['rec-y', 'status'];
  const before = reads();
  const reload = () => v.click(v.buttons('放弃修改并重新加载')[0]);
  await reload();
  if (fallback) {
    assert.deepEqual(before, [mac, rig, mac]);
    assert.deepEqual(reads().slice(before.length), [rig]);
    assert.match(v.text(), /没有重新加载.*rig.*第 3 版.*尚未确认写入磁盘/);
    assert.equal(v.labelled('组名')[0].attrs.value, 'newer');
    assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
    v.host.down.add('y');
    await reload();
    assert.deepEqual(reads(), [mac, rig, mac, rig, rig, mac]);
  } else {
    assert.deepEqual(reads().slice(before.length), [mac], '直接点重载应重新读取原机');
    assert.deepEqual(before, [mac, mac, mac], '初读、核对、自动重连');
  }
  assert.equal(v.labelled('组名')[0].attrs.value, 'mine');
  assert.doesNotMatch(v.text(), /有尚未保存的修改|核对保存结果|已保存/);
  assert.equal(v.log.calls.length, 1);
});

// #6：节点写 policy.json 失败（write_failed、effects: some）时内存与记录照样是新版本；这份回执丢了，核对读到原机 status 与记录都是匹配的新版本，也只能说已应用、没确认写盘。
for (const edited of [false, true]) test(`保存回执丢失、原机已应用匹配的新版本（${edited ? '期间改出新稿' : '草稿未再编辑'}）：只陈述已应用、尚未确认写盘，不结案、不清稿、不自动写；显式放弃并重新加载才了结，之后的保存带新 base、仍受冲突保护`, async t => {
  const ours = { mine: { tiers: free([[1, 'm1'], [2, 'm2']]) } };
  const x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), y = mutable('y', 'rig', { version: [3, 'owner-x'], refreshedAt: NOW - 30_000 });
  const guarded = (input, n) => {   // rig 按 base 校验冲突，和节点的 save 一样
    if (input.base?.generation !== n.version[0] || input.base?.editor !== n.version[1]) throw refused('conflict', '本机的策略已经变了，请刷新后重试');
    return { version: { generation: n.version[0] + 1, editor: 'owner-y' } };
  };
  let v = null;
  v = await open(t, [x, y], { answers: {
    x: { save: () => { publish(v, x, [4, 'owner-x'], ours); throw refused('timeout', '等不到回答', 'unknown'); } },   // 已在内存生效、记录也写了，回执（write_failed）没到
    y: { save: guarded } } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  assert.ok(v.text().includes('保存结果未知：等不到回答'));
  publish(v, y, [4, 'owner-x'], ours);   // 别的节点也同步到了这一版
  await flush();
  if (edited) await v.type(v.labelled('组名')[0], 'newer');
  const draftName = edited ? 'newer' : 'mine';
  const note = `核对结果：Mac 已应用第 4 版，由它编辑、内容与这次提交的一致；但没收到这次保存的成功回执，尚未确认写入磁盘，节点重启可能退回旧策略${edited ? '；之后又有新的修改，还没保存' : ''}。草稿留着`;
  const unsettled = (label, redrawn) => {
    assert.ok(v.text().includes(note), `${label}：只陈述看得到的事实并提示没确认写盘`);
    assert.ok(!v.text().includes('核对结果：已保存') && !v.text().includes('新版本是第 4 版'), `${label}：不当成功回执`);
    if (redrawn) assert.equal(v.labelled('组名')[0].attrs.value, draftName, `${label}：重画编辑区后草稿留着`);
    assert.ok(v.text().includes('有尚未保存的修改'), `${label}：未保存标记留着`);
    assert.deepEqual([v.buttons('保存策略')[0].attrs.disabled, v.buttons('放弃修改')[0].attrs.disabled], ['', ''], `${label}：未决仍锁着保存与放弃`);
    assert.equal(v.buttons('核对保存结果').length, 1, `${label}：可以再核对`);
    assert.deepEqual(v.buttons('放弃修改并重新加载').map(button => button.attrs.disabled), [undefined], `${label}：有人工出口`);
    assert.equal(v.log.calls.length, 1, `${label}：没有再写`);
  };
  let before = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']], '只读查原节点');
  unsettled('核对后');
  await v.click(v.buttons('保存策略')[0]);
  await v.click(v.buttons('放弃修改')[0]);
  await v.click(v.buttons('刷新')[0]);
  publish(v, x, [4, 'owner-x'], ours);   // 记录再到一次也只重画
  await flush();
  unsettled('点锁着的按钮、刷新与重绘后', true);
  before = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']]);
  unsettled('再核对');
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.equal(v.buttons('核对保存结果').length, 0, '人明确放弃草稿、重新加载成功才了结');
  assert.equal(v.labelled('组名')[0].attrs.value, 'mine', '载入的是节点上已应用的那一版');
  assert.ok(!v.text().includes('有尚未保存的修改'));
  assert.equal(v.log.calls.length, 1, '重新加载不写');
  await v.type(v.labelled('组名')[0], 'again');
  publish(v, y, [5, 'owner-q'], { other: { tiers: free([[2, 'm9']]) } });   // 别处又更新了
  await flush();
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([lastSave(v.log).ref.id, lastSave(v.log).input.base], ['rec-y', { generation: 4, editor: 'owner-x' }], 'base 是重新加载读到的那一版');
  assert.ok(v.text().includes('策略已被别处更新，你的修改没有保存'), '不覆盖别处的变更');
  assert.equal(v.labelled('组名')[0].attrs.value, 'again');
  assert.equal(v.log.calls.length, 2);
});

// 没被认作这次提交的那一版也是版本下限：显式重载读的备用锚点 rig 比它旧（按完整版本，同代比编辑者）就不载入；追平或按比较规则更新后再显式重载才了结，下一次保存带实际载入的版本。
const heldReload = (v, label, reason, name = 'mine') => {
  assert.ok(v.text().includes(`没有重新加载：${reason}，草稿留着，可以重试或再核对`), label);
  assert.ok(!v.text().includes('尚未确认写入磁盘') && !v.text().includes('已保存'), `${label}：别处的版本不当这次提交写下的`);
  assert.equal(v.labelled('组名')[0].attrs.value, name, `${label}：草稿没被换掉`);
  assert.ok(v.text().includes('有尚未保存的修改'), label);
  assert.deepEqual([v.buttons('核对保存结果').map(button => button.attrs.disabled), v.buttons('放弃修改并重新加载').map(button => button.attrs.disabled), v.buttons('保存策略')[0].attrs.disabled], [[undefined], [undefined], ''], `${label}：未决留着，核对与重试入口可用，保存仍锁着`);
  assert.equal(v.log.calls.length, 1, `${label}：核对与重载没有写`);
};
test('核对时版本变了但不是这次提交的（别的编辑者，或同一台写下的别的内容）：没同步到本页就等再核对；同步到了也不当成功、不改 base，按冲突留草稿；放弃并重载不低于核对到的完整版本', async t => {
  const ours = { mine: { tiers: free([[1, 'm1'], [2, 'm2']]) } }, other = { mine: { tiers: free([[2, 'm9']]) } }, same = { same: { tiers: free([[1, 'm7']]) } };
  // 同代另一编辑者：owner-x 比 owner-y 旧（不够），owner-y 比 owner-x 新（够）。
  for (const [editor, spec, sameGen] of [['owner-y', ours, 'owner-x'], ['owner-x', other, 'owner-y']]) {
    const x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), y = mutable('y', 'rig', { version: [3, 'owner-x'], refreshedAt: NOW - 30_000 });
    let moved = false;
    const v = await open(t, [x, y], { answers: { x: { save: () => { moved = true; unknownSave(); }, status: () => ({ ...statusOf(x), ...(moved ? { version: { generation: 4, editor } } : {}) }) } } });
    await v.type(v.labelled('组名')[0], 'mine');
    await v.click(v.buttons('保存策略')[0]);
    await v.click(v.buttons('核对保存结果')[0]);
    assert.ok(v.text().includes('核对：Mac 已是第 4 版，这一版还没同步到本页，稍后再核对'));
    assert.equal(v.buttons('核对保存结果').length, 1);
    publish(v, x, [4, editor], spec);
    await flush();
    await v.click(v.buttons('核对保存结果')[0]);
    assert.ok(v.text().includes('核对结果：Mac 已是第 4 版，不是这次提交写下的那一版（可能被别处更新或已被取代），确认不了这次保存；草稿留着，没有覆盖'), editor);
    assert.equal(v.labelled('组名')[0].attrs.value, 'mine');
    assert.equal(v.buttons('保存策略')[0].attrs.disabled, '', '不推进 base，也不解锁去盲存');
    assert.equal(v.buttons('核对保存结果').length, 1, '核对路径还在');
    await v.click(v.buttons('保存策略')[0]);
    assert.equal(v.log.calls.length, 1);
    await v.click(v.buttons('放弃修改并重新加载')[0]);
    heldReload(v, `${editor}：rig 仍第 3 版`, '锚点 rig 已应用的是第 3 版，比核对到的 Mac 第 4 版旧，等它同步后再重试');
    publish(v, y, [4, sameGen], same);
    await flush();
    await v.click(v.buttons('放弃修改并重新加载')[0]);
    if (sameGen < editor) {
      heldReload(v, `${editor}：rig 同代但编辑者较旧`, '锚点 rig 已应用的是第 4 版（编辑者 Mac），比核对到的 Mac 第 4 版（编辑者 rig）旧，等它同步后再重试');
      publish(v, y, [4, editor], spec);
      await flush();
      await v.click(v.buttons('放弃修改并重新加载')[0]);
    }
    const loaded = sameGen < editor ? { generation: 4, editor } : { generation: 4, editor: sameGen };
    assert.equal(v.buttons('核对保存结果').length, 0, '人明确放弃草稿、重新加载成功才了结');
    assert.equal(v.labelled('组名')[0].attrs.value, sameGen < editor ? 'mine' : 'same', '载入备用锚点实际的那一版');
    await v.type(v.labelled('组名')[0], 'again');
    await v.click(v.buttons('保存策略')[0]);
    assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base, Object.keys(lastSave(v.log).input.groups)], [2, 'rec-y', loaded, ['again']], '下一次保存带实际载入的完整版本');
  }
});

// #6 续：核对到 Mac 已应用匹配的第 4 版时，备用锚点 rig 可能还停在第 3 版；这时显式重载不能拿第 3 版的旧组 g 顶掉草稿、清掉待核对。
for (const edited of [false, true]) test(`核对到原机第 4 版、锚点 rig 仍第 3 版（${edited ? '期间改出新稿' : '草稿未再编辑'}）：放弃并重载不载入旧版、不清稿与待核对，提示原因与未确认写盘；rig 同步后再显式重载才替换，之后保存带第 4 版作 base，核对与重载零写入`, async t => {
  const ours = { mine: { tiers: free([[1, 'm1'], [2, 'm2']]) } };
  const x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), y = mutable('y', 'rig', { version: [3, 'owner-x'], refreshedAt: NOW - 30_000 });
  let v = null;
  v = await open(t, [x, y], { answers: { x: { save: () => { publish(v, x, [4, 'owner-x'], ours); throw refused('timeout', '等不到回答', 'unknown'); } } } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  if (edited) await v.type(v.labelled('组名')[0], 'newer');
  const draftName = edited ? 'newer' : 'mine';
  await v.click(v.buttons('核对保存结果')[0]);
  assert.ok(v.text().includes('核对结果：Mac 已应用第 4 版，由它编辑、内容与这次提交的一致；但没收到这次保存的成功回执，尚未确认写入磁盘'));
  const before = v.log.queries.length;
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-y', 'status']], '重载读的是锚点 rig');
  assert.ok(v.text().includes('没有重新加载：锚点 rig 已应用的是第 3 版，比核对到的 Mac 第 4 版旧，等它同步后再重试，草稿留着，可以重试或再核对；Mac 的第 4 版仍尚未确认写入磁盘，节点重启可能退回旧策略'));
  assert.equal(v.labelled('组名')[0].attrs.value, draftName, '没拿第 3 版的组 g 顶掉草稿');
  assert.ok(v.text().includes('有尚未保存的修改'));
  assert.deepEqual([v.buttons('核对保存结果').length, v.buttons('放弃修改并重新加载').map(button => button.attrs.disabled), v.buttons('保存策略')[0].attrs.disabled], [1, [undefined], ''], '待核对没清：再核对与重试入口都在，保存仍锁着');
  await v.click(v.buttons('核对保存结果')[0]);
  assert.ok(v.text().includes('核对结果：Mac 已应用第 4 版'), '可以再核对');
  assert.equal(v.log.calls.length, 1, '核对、重载都没有写');
  publish(v, y, [4, 'owner-x'], ours);   // rig 同步到这一版
  await flush();
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.equal(v.buttons('核对保存结果').length, 0, '同步后显式重载才了结');
  assert.equal(v.labelled('组名')[0].attrs.value, 'mine', '载入的是核对到的那一版');
  assert.equal(v.log.calls.length, 1, '重载不写');
  await v.type(v.labelled('组名')[0], 'again');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base, Object.keys(lastSave(v.log).input.groups)], [2, 'rec-y', { generation: 4, editor: 'owner-x' }, ['again']]);
});

// #6 续：第 3 版保存超时，核对到 Mac 已应用匹配的第 4 版（未确认写盘），Mac 重启后又读回第 3 版：版本回退，结果仍未确认，不按原 base 结案、不解锁旧基线保存；rig 追平后显式重载照常。
test('核对到原机第 4 版后原机重启读回第 3 版：说明版本回退、结果仍未确认，草稿、base、下限与核对和重载入口都留着，不写；落后的 rig 不清稿，追平后显式重载，之后保存带第 4 版', async t => {
  const ours = { mine: { tiers: free([[1, 'm1'], [2, 'm2']]) } };
  const x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), y = mutable('y', 'rig', { version: [3, 'owner-x'], refreshedAt: NOW - 30_000 });
  let v = null;
  v = await open(t, [x, y], { answers: { x: { save: () => { publish(v, x, [4, 'owner-x'], ours); throw refused('timeout', '等不到回答', 'unknown'); } } } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  await v.click(v.buttons('核对保存结果')[0]);
  assert.ok(v.text().includes('核对结果：Mac 已应用第 4 版，由它编辑、内容与这次提交的一致；但没收到这次保存的成功回执，尚未确认写入磁盘'));
  publish(v, x, [3, 'owner-x'], GROUPS);   // Mac 重启，退回第 3 版
  await flush();
  await v.click(v.buttons('核对保存结果')[0]);
  assert.ok(v.text().includes('核对结果：Mac 现在是第 3 版，比之前核对到的第 4 版旧（版本回退，可能节点重启），这次保存的结果仍未确认；草稿留着，可以再核对，或放弃修改并重新加载'));
  assert.ok(!v.text().includes('这次保存没有生效'), '不按原 base 结案');
  const held = label => {
    assert.equal(v.labelled('组名')[0].attrs.value, 'mine', `${label}：草稿留着`);
    assert.ok(v.text().includes('有尚未保存的修改'), label);
    assert.deepEqual([v.buttons('核对保存结果').map(button => button.attrs.disabled), v.buttons('放弃修改并重新加载').map(button => button.attrs.disabled), v.buttons('保存策略')[0].attrs.disabled], [[undefined], [undefined], ''], `${label}：核对与重载入口在，保存仍锁着`);
    assert.equal(v.log.calls.length, 1, `${label}：没有再写`);
  };
  held('版本回退');
  await v.click(v.buttons('保存策略')[0]);
  held('点锁着的保存');
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.ok(v.text().includes('没有重新加载：锚点 rig 已应用的是第 3 版，比核对到的 Mac 第 4 版旧，等它同步后再重试'), '下限还是第 4 版');
  held('落后的 rig 不清稿');
  publish(v, y, [4, 'owner-x'], ours);   // rig 同步到第 4 版
  await flush();
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  assert.match(v.text(), /没有结束等待.*其他节点已有更新的策略/);
  held('rig 已追平，不能以 Mac 的第 3 版结束等待');
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.deepEqual([v.buttons('核对保存结果').length, v.labelled('组名')[0].attrs.value], [0, 'mine'], '追平后显式重载才了结');
  await v.type(v.labelled('组名')[0], 'again');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base, Object.keys(lastSave(v.log).input.groups)], [2, 'rec-y', { generation: 4, editor: 'owner-x' }, ['again']]);
});

async function removedMac(t) {
  const y = node('y', 'rig', { version: [4, 'owner-y'], spec: { current: GROUPS.g } }), answers = {};
  const v = await open(t, [X, y], { answers: { x: { save: unknownSave }, y: answers } });
  await v.type(v.labelled('组名')[0], 'draft-only');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([lastSave(v.log).ref.id, lastSave(v.log).input.base], ['rec-x', versionOf(X)]);
  assert.match(v.text(), /锚点：rig/);
  v.host.down.add('x');
  assert.equal(v.buttons('保留草稿并结束等待').length, 0);
  v.log.feed({ type: 'DELETED', entry: entryOf(X) });
  await flush();
  return { v, y, answers };
}

test('保存内容核对 · 手动保留草稿时，策略只换组顺序不提示覆盖', async t => {
  const x = { ...X, spec: { g: GROUPS.g, other: GROUPS.g } };
  const y = node('y', 'rig', { version: [4, 'owner-y'], spec: { other: GROUPS.g, mine: GROUPS.g } });
  const v = await open(t, [x, y], { answers: { x: { save: unknownSave } } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  v.log.feed({ type: 'DELETED', entry: entryOf(x) });
  await flush();
  const before = v.log.queries.length;
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-y', 'status']]);
  assert.deepEqual(v.log.calls.map(c => [c.ref.id, c.operation, c.input.base]), [['rec-x', 'save', versionOf(x)]]);
  assert.match(v.text(), /旧保存结果仍未确认.*草稿已保留/);
  assert.doesNotMatch(v.text(), /保存会覆盖当前策略/);
  assert.deepEqual(v.labelled('组名').map(n => n.attrs.value), ['mine', 'other']);
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, undefined);
});

test('首次核对前 Mac 被移除：普通核对只查 Mac，手动保稿才重查 rig，之后显式保存带核实的完整基线并检查冲突', async t => {
  const { v, y, answers } = await removedMac(t);
  const before = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']]);
  assert.match(v.text(), /核对失败.*Mac/);
  await v.click(v.buttons('刷新')[0]);
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
  const [keep] = v.buttons('保留草稿并结束等待');
  assert.ok(keep, '原机已移除，应该能选择保留草稿并结束等待');
  assert.match(v.text(), /旧保存结果无法确认.*rig 的第 4 版（编辑者 rig）/);
  const read = deferred(), sent = v.log.queries.length;
  answers.status = () => read.promise;
  await v.click(keep);
  assert.deepEqual(v.log.queries.slice(sent).map(q => [q.ref.id, q.operation]), [['rec-y', 'status']]);
  await v.type(v.labelled('组名')[0], 'during');
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
  read.resolve(statusOf(y));
  await flush();
  assert.match(v.text(), /旧保存结果仍未确认.*rig 的第 4 版（编辑者 rig）.*草稿.*不同.*有尚未保存的修改/);
  assert.doesNotMatch(v.text(), /已保存|没有生效|已写入磁盘/);
  assert.equal(v.buttons('核对保存结果').length, 0);
  assert.equal(v.labelled('组名')[0].attrs.value, 'during');
  assert.equal(v.log.calls.length, 1);
  const base = versionOf(y);
  publish(v, y, [5, 'owner-y'], { later: GROUPS.g });
  answers.save = () => { throw refused('conflict', '策略已更新'); };
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input], [2, 'rec-y',
    { base, groups: snapshot(4, 'owner-y', { during: GROUPS.g }).groups }]);
  assert.match(v.text(), /策略已被别处更新/);
  assert.equal(v.labelled('组名')[0].attrs.value, 'during');
});

test('原机移除后，目录新版与实读代数或编辑者不符、读取失败、无效或删后重建均不解锁，重试成功后放弃才载入核实的策略', async t => {
  const { v, y, answers } = await removedMac(t);
  const locked = () => {
    assert.equal(v.labelled('组名')[0].attrs.value, 'draft-only');
    assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
    assert.equal(v.buttons('核对保存结果').length, 1);
    assert.equal(v.log.calls.length, 1);
  };
  for (const reply of [() => statusOf(Y), () => statusOf({ ...y, version: [4, 'owner-x'] }),
    () => { throw new Error('读失败'); }, () => ({ version: { generation: 4 } })]) {
    answers.status = reply;
    await v.click(v.buttons('保留草稿并结束等待')[0]);
    locked();
  }
  delete answers.status;
  const invalid = entryOf(y);
  invalid.spec.groups = null;
  v.log.feed({ type: 'MODIFIED', entry: invalid });
  await flush();
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  assert.match(v.text(), /没有结束等待.*快照/);
  locked();
  v.log.feed({ type: 'MODIFIED', entry: entryOf(y) });
  await flush();
  const read = deferred();
  answers.status = () => read.promise;
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  delete answers.status;
  v.log.feed({ type: 'DELETED', entry: entryOf(y) });
  v.log.feed({ type: 'ADDED', entry: entryOf(y) });
  await flush();
  read.resolve(statusOf(y));
  await flush();
  locked();
  await v.click(v.buttons('刷新')[0]);
  locked();
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'draft-only');
  await v.click(v.buttons('放弃修改')[0]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'current');
  assert.doesNotMatch(v.text(), /有尚未保存的修改/);
  assert.equal(v.log.calls.length, 1);
});

test('Mac 第 4 版缺快照后移除，rig 始终第 3 版：明确确认后独立只读复核，保稿后手动保存才写一次', async t => {
  const x = { ...X }, y = { ...Y }, answers = {};
  const v = await open(t, [x, y], { answers: { x: { save: unknownSave }, y: answers } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([lastSave(v.log).ref.id, lastSave(v.log).input.base], ['rec-x', versionOf(X)]);
  x.version = [4, 'owner-x'];
  await v.click(v.buttons('核对保存结果')[0]);
  assert.match(v.text(), /Mac 已是第 4 版.*还没同步到本页/);
  v.host.down.add('x');
  await v.click(v.buttons('核对保存结果')[0]);
  assert.equal(v.buttons('保留草稿并结束等待').length, 0);
  v.log.feed({ type: 'DELETED', entry: entryOf(x) });
  await flush();
  const locked = () => {
    assert.equal(v.labelled('组名')[0].attrs.value, 'mine');
    assert.deepEqual(footBar(v).children.map(b => b.attrs.disabled), ['', '']);
    assert.equal(v.buttons('放弃修改并重新加载').length, 0);
    assert.equal(v.log.calls.length, 1);
  };
  const before = v.log.queries.length;
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  assert.ok(v.buttons('确认采用旧版基线').length, '缺新版快照时也应进入旧版确认');
  assert.match(v.text(), /可能已生效.*rig 的第 3 版.*落后.*Mac 的第 4 版.*手动保存可能覆盖新版/);
  await v.click(v.buttons('取消')[0]);
  locked();
  assert.equal(v.log.queries.length, before);
  const read = deferred();
  answers.status = () => read.promise;
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  const [confirm] = v.buttons('确认采用旧版基线');
  await v.click(confirm);
  await v.click(confirm);
  locked();
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-y', 'status']]);
  await v.type(v.labelled('组名')[0], 'during');
  read.resolve(statusOf(y));
  await flush();
  assert.match(v.text(), /已结束等待.*旧保存结果仍未确认.*rig 的第 3 版.*有尚未保存的修改/);
  assert.doesNotMatch(v.text(), /已保存|保存失败|已撤销|核对保存结果/);
  assert.equal(v.labelled('组名')[0].attrs.value, 'during');
  assert.deepEqual(footBar(v).children.map(b => b.attrs.disabled), [undefined, undefined]);
  assert.equal(v.log.calls.length, 1);
  const write = deferred();
  answers.save = () => write.promise;
  const [save] = v.buttons('保存策略');
  await v.click(save);
  await v.click(save);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input],
    [2, 'rec-y', { base: versionOf(y), groups: snapshot(3, 'owner-x', { during: GROUPS.g }).groups }]);
  write.reject(refused('conflict', '策略已更新'));
  await flush();
  assert.match(v.text(), /策略已被别处更新/);
  assert.equal(v.labelled('组名')[0].attrs.value, 'during');
});

test('Mac 的新版缺快照后移除：低于提交基线不可选，同代落后须确认，不能低于 rig 已读到的更新版本', async t => {
  const x = { ...X }, y = node('y', 'rig', { version: [3, 'owner-a'] });
  const v = await open(t, [x, y], { answers: { x: { save: unknownSave } } });
  await v.type(v.labelled('组名')[0], 'draft-only');
  await v.click(v.buttons('保存策略')[0]);
  x.version = [4, 'owner-z'];
  await v.click(v.buttons('核对保存结果')[0]);
  assert.match(v.text(), /还没同步到本页/);
  v.log.feed({ type: 'DELETED', entry: entryOf(x) });
  const locked = () => {
    assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
    assert.equal(v.labelled('组名')[0].attrs.value, 'draft-only');
    assert.equal(v.buttons('放弃修改并重新加载').length, 0);
  };
  await flush();
  assert.equal(v.buttons('保留草稿并结束等待').length, 0, '同代编辑者落后于提交基线');
  locked();
  publish(v, y, [4, 'owner-y'], GROUPS);
  await flush();
  const before = v.log.queries.length;
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  assert.equal(v.log.queries.length, before, '同代编辑者落后于已知版本，不能直接采用');
  locked();
  y.version = [5, 'owner-y'];  // 目录尚未同步
  await v.click(v.buttons('确认采用旧版基线')[0]);
  assert.match(v.text(), /与选择的版本不符/);
  locked();
  publish(v, y, [4, 'owner-z'], GROUPS);
  await flush();
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  assert.match(v.text(), /低于已知下限/);
  locked();
  publish(v, y, [5, 'owner-y'], GROUPS);
  await flush();
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  assert.match(v.text(), /已结束等待.*rig 的第 5 版/);
  assert.equal(v.labelled('组名')[0].attrs.value, 'draft-only');
  assert.equal(v.log.calls.length, 1);
});

async function removedBehind(t) {
  const state = await pendingApplied(t, { rigSynced: false, rigSave: () => { throw refused('conflict', '策略已更新'); } });
  const { v, x } = state;
  v.host.down.add('x');
  await v.click(v.buttons('核对保存结果')[0]);
  assert.match(v.text(), /核对失败：Mac/);
  assert.equal(v.buttons('保留草稿并结束等待').length, 0, '仅离线不能改用落后节点');
  v.log.feed({ type: 'DELETED', entry: entryOf(x) });
  await flush();
  return state;
}

test('Mac 移除后 rig 落后：重载仍拒绝旧版，取消不读写，明确确认后只读保稿，再保存才发完整基线并检查冲突', async t => {
  const { v, y, gate } = await removedBehind(t);
  const before = v.log.queries.length;
  await v.click(v.buttons('刷新')[0]);
  await v.click(v.buttons('核对保存结果')[0]);
  assert.match(v.text(), /核对失败：Mac/);
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.match(v.text(), /没有重新加载：锚点 rig 已应用的是第 3 版，比核对到的 Mac 第 4 版旧/);
  const [keep] = v.buttons('保留草稿并结束等待');
  assert.ok(keep, '重载受阻时仍能保留草稿并结束等待');
  await v.click(keep);
  assert.match(v.text(), /尚未确认写入磁盘.*rig 的第 3 版.*落后.*Mac 的第 4 版.*手动保存可能覆盖新版/);
  const [old] = v.buttons('确认采用旧版基线');
  await v.click(v.buttons('取消')[0]);
  await v.click(old);
  assert.deepEqual(footBar(v).children.map(b => b.attrs.disabled), ['', '']);
  assert.equal(v.labelled('组名')[0].attrs.value, 'newer');
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-y', 'status'], ['rec-x', 'status'], ['rec-y', 'status']]);
  publish(v, y, [3, 'owner-y'], { current: GROUPS.g });  // 同代不同编辑者，不能沿用提交时的 base
  await flush();
  const read = deferred();
  gate.status = () => read.promise;
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  const [confirm] = v.buttons('确认采用旧版基线');
  await v.click(confirm);
  await v.click(confirm);
  assert.equal(v.buttons('放弃修改并重新加载')[0].attrs.disabled, '');
  await v.type(v.labelled('组名')[0], 'during');
  read.resolve(statusOf(y));
  await flush();
  assert.deepEqual(v.log.queries.slice(before + 3).map(q => [q.ref.id, q.operation]), [['rec-y', 'status']]);
  assert.match(v.text(), /已结束等待.*旧保存结果仍未确认.*rig 的第 3 版.*有尚未保存的修改/);
  assert.doesNotMatch(v.text(), /已保存|没有生效|核对保存结果/);
  assert.equal(v.labelled('组名')[0].attrs.value, 'during');
  assert.deepEqual(footBar(v).children.map(b => b.attrs.disabled), [undefined, undefined]);
  assert.equal(v.log.calls.length, 1);
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input],
    [2, 'rec-y', { base: versionOf(y), groups: snapshot(3, 'owner-x', { during: GROUPS.g }).groups }]);
  assert.match(v.text(), /策略已被别处更新/);
  assert.equal(v.labelled('组名')[0].attrs.value, 'during');
});

test('采用旧版基线不复用在途重载，迟到重载不解锁，重试保稿后显式放弃才恢复 rig 第 3 版', async t => {
  const { v, y, gate } = await removedBehind(t);
  const reload = deferred(), before = v.log.queries.length;
  gate.status = () => reload.promise;
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  gate.status = null;
  const confirm = async () => {
    await v.click(v.buttons('保留草稿并结束等待')[0]);
    await v.click(v.buttons('确认采用旧版基线')[0]);
  };
  await confirm();
  assert.match(v.text(), /没有结束等待.*锚点正在连接/);
  reload.resolve(statusOf(y));
  await flush();
  assert.deepEqual(footBar(v).children.map(b => b.attrs.disabled), ['', '']);
  await confirm();
  assert.equal(v.labelled('组名')[0].attrs.value, 'newer');
  await v.click(v.buttons('放弃修改')[0]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'g');
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), Array(3).fill(['rec-y', 'status']));
  assert.equal(v.log.calls.length, 1);
});

test('落后锚点复核失败、版本不完整、同代编辑者不符、快照无效都不解锁，追平后旧确认失效，显式重载才换稿', async t => {
  const { v, x, y, gate } = await removedBehind(t);
  const before = v.log.queries.length;
  const blocked = async (reply, reason) => {
    gate.status = reply;
    await v.click(v.buttons('保留草稿并结束等待')[0]);
    await v.click(v.buttons('确认采用旧版基线')[0]);
    assert.match(v.text(), reason);
    await v.tick(v.box('允许付费兜底')[0], true);  // 假 DOM 只在重画编辑区后才把输入反映到 value 属性
    assert.deepEqual(footBar(v).children.map(b => b.attrs.disabled), ['', '']);
    assert.equal(v.labelled('组名')[0].attrs.value, 'newer');
  };
  await blocked(() => { throw new Error('读取超时'); }, /核对失败：rig.*读取超时/);
  await blocked(() => ({ version: { generation: 3 } }), /核对失败：rig.*editor/);
  await blocked(() => statusOf({ ...y, version: [3, 'owner-a'] }), /与选择的版本不符/);
  const invalid = entryOf(y);
  invalid.spec.groups = null;
  v.log.feed({ type: 'MODIFIED', entry: invalid });
  await flush();
  await blocked(() => statusOf(y), /没有结束等待.*快照/);
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  const [old] = v.buttons('确认采用旧版基线');
  publish(v, y, x.version, x.spec);
  await flush();
  await v.click(old);
  assert.equal(v.buttons('保留草稿并结束等待').length, 0);
  assert.equal(v.labelled('组名')[0].attrs.value, 'newer');
  assert.equal(v.log.queries.length, before + 4);
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), Array(5).fill(['rec-y', 'status']));
  assert.equal(v.labelled('组名')[0].attrs.value, 'mine');
  assert.equal(v.log.calls.length, 1);
});

for (const change of ['Mac 恢复', 'rig 同 ID 重建', 'rig 追平又退回', '切换到 phone']) test(`确认旧版基线期间${change}，迟到的独立读取不解锁、不换稿`, async t => {
  const { v, x, y, gate } = await removedBehind(t);
  const read = deferred(), before = v.log.queries.length;
  gate.status = () => read.promise;
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  await v.click(v.buttons('确认采用旧版基线')[0]);
  gate.status = null;
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-y', 'status']]);
  if (change === 'Mac 恢复') {
    v.host.down.delete('x');
    v.log.feed({ type: 'ADDED', entry: entryOf(x) });
  } else if (change === 'rig 同 ID 重建') {
    v.log.feed({ type: 'DELETED', entry: entryOf(y) });
    v.log.feed({ type: 'ADDED', entry: entryOf(y) });
  } else if (change === 'rig 追平又退回') {
    publish(v, y, x.version, x.spec);
    publish(v, y, Y.version, GROUPS);
  } else {
    const phone = node('z', 'phone', { version: Y.version });
    v.nodes.push(phone);
    v.log.feed({ type: 'ADDED', entry: entryOf(phone) });
    v.host.down.add('y');
    await v.click(v.buttons('刷新')[0]);
    assert.match(v.text(), /锚点：phone/);
  }
  await flush();
  await v.type(v.labelled('组名')[0], 'latest');
  read.resolve(statusOf(y));
  await flush();
  assert.match(v.text(), change === 'rig 追平又退回' ? /核对回复已过时.*rig 已更新到第 4 版/ : /没有结束等待.*旧保存结果仍未确认/);
  await v.tick(v.box('允许付费兜底')[0], true);
  assert.deepEqual(footBar(v).children.map(b => b.attrs.disabled), ['', '']);
  assert.equal(v.labelled('组名')[0].attrs.value, 'latest');
  if (change === 'Mac 恢复') {
    assert.equal(v.buttons('保留草稿并结束等待').length, 0);
    await v.click(v.buttons('核对保存结果')[0]);
    assert.match(v.text(), /Mac 已应用第 4 版/);
    assert.equal(v.log.queries.at(-1).ref.id, 'rec-x');
  }
  assert.equal(v.log.calls.length, 1);
});

test('Mac 已核对可重载后才移除：仍可显式重载 rig 上已同步的策略', async t => {
  const { v, x } = await pendingApplied(t);
  v.log.feed({ type: 'DELETED', entry: entryOf(x) });
  await flush();
  assert.equal(v.buttons('保留草稿并结束等待').length, 0);
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'mine');
  assert.equal(v.buttons('核对保存结果').length, 0);
  assert.equal(v.log.calls.length, 1);
});

async function restartedPolicy(t) {
  const x = { ...X }, answers = { save: unknownSave };
  const v = await open(t, [x], { answers: { x: answers } });
  await v.type(v.labelled('组名')[0], 'draft-only');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([lastSave(v.log).ref, lastSave(v.log).input], [{ kind: KIND, id: 'rec-x' },
    { base: versionOf(X), groups: snapshot(3, 'owner-x', { 'draft-only': GROUPS.g }).groups }]);
  x.version = [4, 'owner-x'];   // 只有内存变了，目录一直是第 3 版
  await v.click(v.buttons('核对保存结果')[0]);
  assert.match(v.text(), /已是第 4 版，这一版还没同步到本页/);
  x.version = X.version;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.match(v.text(), /比之前核对到的第 4 版旧（版本回退/);
  return { v, x, answers };
}

test('单节点内存第 4 版重启退回第 3 版，目录从未有第 4 版：只读结束等待保稿，手动保存才写', async t => {
  const { v, answers } = await restartedPolicy(t);
  assert.match(v.text(), /锚点：Mac/);
  assert.equal(v.buttons('重试连接').length, 0);
  await v.click(v.buttons('刷新')[0]);
  await v.click(v.buttons('核对保存结果')[0]);
  assert.match(v.text(), /版本回退.*结果仍未确认/);
  assert.equal(v.labelled('组名')[0].attrs.value, 'draft-only');
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
  assert.equal(v.log.calls.length, 1);
  const [keep] = v.buttons('保留草稿并结束等待');
  assert.ok(keep, '持续回退后应可在页内保留草稿并结束等待');
  const before = v.log.queries.length;
  await v.click(keep);
  assert.deepEqual(v.log.queries.slice(before), [{ ref: { kind: KIND, id: 'rec-x' }, operation: 'status', input: {}, options: { timeout: 8000 } }]);
  assert.match(v.text(), /旧保存结果仍未确认.*第 3 版（编辑者 Mac）.*有尚未保存的修改/);
  assert.doesNotMatch(v.text(), /已保存|没有生效/);
  assert.equal(v.buttons('核对保存结果').length, 0);
  assert.equal(v.labelled('组名')[0].attrs.value, 'draft-only');
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), [undefined, undefined]);
  await v.type(v.labelled('组名')[0], 'edited');
  assert.equal(v.log.calls.length, 1);
  delete answers.save;
  await v.click(v.buttons('保存策略')[0]);
  assert.equal(v.log.calls.length, 2);
  assert.deepEqual(lastSave(v.log).input, { base: versionOf(X), groups: snapshot(3, 'owner-x', { edited: GROUPS.g }).groups });
  assert.match(v.text(), /已保存，新版本是第 4 版/);
});

test('结束等待须重读同一完整版本和原机快照：离线、编辑者变化、目录落后均保稿；重试后放弃与保存使用新基线', async t => {
  const { v, x, answers } = await restartedPolicy(t);
  const retry = async reason => {
    const before = v.log.queries.length;
    await v.click(v.buttons('保留草稿并结束等待')[0]);
    assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation, q.input]), [['rec-x', 'status', {}]]);
    assert.match(v.text(), reason);
    assert.equal(v.labelled('组名')[0].attrs.value, 'draft-only');
    assert.equal(v.buttons('核对保存结果').length, 1);
    assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
    assert.equal(v.log.calls.length, 1);
  };
  v.host.down.add('x');
  await retry(/核对失败.*没连上/);
  v.host.down.delete('x');
  x.version = [3, 'owner-y'];
  await retry(/比之前核对到的第 4 版旧/);
  await retry(/没有结束等待.*快照还没同步/);
  publish(v, x, x.version, { current: GROUPS.g });
  await flush();
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  assert.match(v.text(), /已结束等待.*第 3 版（编辑者 owner-y）/);
  assert.equal(v.labelled('组名')[0].attrs.value, 'draft-only');
  await v.click(v.buttons('放弃修改')[0]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'current');
  assert.doesNotMatch(v.text(), /有尚未保存的修改/);
  await v.type(v.labelled('组名')[0], 'again');
  assert.equal(v.log.calls.length, 1);
  answers.save = () => { throw refused('conflict', '本机的策略已经变了'); };
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base], [2, 'rec-x', { generation: 3, editor: 'owner-y' }]);
  assert.match(v.text(), /策略已被别处更新/);
  assert.equal(v.labelled('组名')[0].attrs.value, 'again');
});

test('结束等待时原机被删又回来：旧回包不解锁，重试保留期间输入，迟到的目录快照不替换已恢复的草稿', async t => {
  const { v, x, answers } = await restartedPolicy(t);
  const held = deferred(), old = v.buttons('保留草稿并结束等待')[0];
  answers.status = () => held.promise;
  await v.click(old);
  assert.equal(v.buttons('保留草稿并结束等待')[0].attrs.disabled, '');
  delete answers.status;
  v.log.feed({ type: 'DELETED', entry: entryOf(x) });
  await flush();
  v.log.feed({ type: 'ADDED', entry: entryOf(x) });
  await flush();
  held.resolve(statusOf(x));
  await flush();
  assert.match(v.text(), /没有结束等待.*原节点已从目录消失/);
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
  assert.equal(v.labelled('组名')[0].attrs.value, 'draft-only');
  await v.click(v.buttons('核对保存结果')[0]);
  const fresh = deferred();
  answers.status = () => fresh.promise;
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  await v.type(v.labelled('组名')[0], 'during');
  fresh.resolve(statusOf(x));
  await flush();
  assert.match(v.text(), /已结束等待/);
  const before = v.log.queries.length;
  await v.click(old);
  publish(v, x, [4, 'owner-x'], { late: GROUPS.g });
  await flush();
  assert.equal(v.log.queries.length, before);
  assert.equal(v.labelled('组名')[0].attrs.value, 'during');
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), [undefined, undefined]);
  await v.click(v.buttons('放弃修改')[0]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'g');
  assert.equal(v.log.calls.length, 1);
});

test('请求结束等待时原机追平第 4 版：保留未决和草稿，只有显式重载才替换', async t => {
  const { v, x } = await restartedPolicy(t);
  publish(v, x, [4, 'owner-x'], { newer: GROUPS.g });
  await flush();
  await v.click(v.buttons('保留草稿并结束等待')[0]);
  assert.match(v.text(), /已是第 4 版.*确认不了这次保存/);
  assert.equal(v.buttons('保留草稿并结束等待').length, 0);
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
  assert.equal(v.labelled('组名')[0].attrs.value, 'draft-only');
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'newer');
  assert.equal(v.buttons('核对保存结果').length, 0);
  assert.equal(v.log.calls.length, 1);
});

// 第三轮 #1：基于第 4 版编辑，保存超时，原节点在首次核对前重启退回更低的版本，目录也只剩那一版的快照：本笔提交的 base 就是版本下限，
// 首次核对读到比它旧的（低一代，或同代编辑者较旧）也是版本回退，不拿目录里的旧快照当「别处更新」给重载、不结案、不解锁；原机回到 base 后可手动结束等待，再存仍带 base。
for (const [label, start, back, lower, basis] of [
  ['低一代', [4, 'owner-x'], [3, 'owner-x'], '第 3 版', '第 4 版'],
  ['同代编辑者较旧', [4, 'owner-y'], [4, 'owner-x'], '第 4 版（编辑者 Mac）', '第 4 版（编辑者 rig）'],
]) test(`基于第 4 版提交超时、首次核对前原机退回${label}且目录只剩旧快照：说明低于提交基线，草稿、未保存、base、未决与核对入口都留着，不给重载、不写；原机恢复后手动结束等待，再存带原 base`, async t => {
  const V4 = { g4: { tiers: free([[1, 'm1']]) } };
  const x = mutable('x', 'Mac', { local: true, version: start, spec: V4 }), y = mutable('y', 'rig', { version: start, spec: V4, refreshedAt: NOW - 30_000 });
  let v = null;
  v = await open(t, [x, y], { answers: { x: { save: () => { publish(v, x, back, GROUPS); publish(v, y, back, GROUPS); throw refused('timeout', '等不到回答', 'unknown'); } } } });
  assert.equal(v.labelled('组名')[0].attrs.value, 'g4');
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  assert.ok(v.text().includes('保存结果未知：等不到回答'));
  const held = step => {
    assert.ok(v.text().includes(`核对结果：Mac 现在是${lower}，比这次保存提交时基于的${basis}旧（版本回退，可能节点重启），这次保存的结果仍未确认；草稿留着，可以再核对`), step);
    assert.ok(!v.text().includes('或放弃修改并重新加载') && !v.text().includes('比之前核对到的'), `${step}：没核对到过新版，不给重载、不说成后来核对到的`);
    assert.ok(!v.text().includes('这次保存没有生效') && !v.text().includes('不是这次提交写下的'), `${step}：不结案、不当别处更新`);
    assert.equal(v.labelled('组名')[0].attrs.value, 'mine', `${step}：没拿旧快照重载`);
    assert.ok(v.text().includes('有尚未保存的修改'), step);
    assert.deepEqual([v.buttons('核对保存结果').map(button => button.attrs.disabled), v.buttons('放弃修改并重新加载').length, v.buttons('重新加载').length, v.buttons('保存策略')[0].attrs.disabled, v.buttons('放弃修改')[0].attrs.disabled],
      [[undefined], 0, 0, '', ''], `${step}：只留核对入口，保存与放弃仍锁着`);
    assert.equal(v.buttons('保留草稿并结束等待').length, 0, '低于提交基线不能结束等待');
    assert.equal(v.log.calls.length, 1, `${step}：没有再写`);
  };
  const before = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']], '只读查原节点');
  held('首次核对');
  await v.click(v.buttons('保存策略')[0]);
  await v.click(v.buttons('放弃修改')[0]);
  await v.click(v.buttons('刷新')[0]);
  held('点锁着的按钮与刷新后');
  await v.click(v.buttons('核对保存结果')[0]);
  held('再核对');
  publish(v, x, start, V4); publish(v, y, start, V4);   // 原机恢复到提交基线
  await flush();
  await v.click(v.buttons('核对保存结果')[0]);
  await endAtBase(v);
  assert.deepEqual([v.buttons('核对保存结果').length, v.labelled('组名')[0].attrs.value, v.buttons('保存策略')[0].attrs.disabled], [0, 'mine', undefined]);
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base, Object.keys(lastSave(v.log).input.groups)], [2, 'rec-y', { generation: start[0], editor: start[1] }, ['mine']]);
});

test('空策略上首次保存超时：下限是空策略，核对仍是空策略可手动结束等待；核对到别处的第 1 版后再读回空策略是版本回退，可放弃并重载', async t => {
  for (const later of [false, true]) {
    const x = mutable('x', 'Mac', { local: true, version: null, spec: {} }), y = mutable('y', 'rig', { version: null, spec: {}, refreshedAt: NOW - 30_000 });
    const v = await open(t, [x, y], { answers: { x: { save: unknownSave } } });
    await v.click(v.buttons('添加组')[0]);
    await v.type(v.labelled('组名')[0], 'first');
    await v.click(v.buttons('保存策略')[0]);
    if (!later) {
      await v.click(v.buttons('核对保存结果')[0]);
      await endAtBase(v);
      await v.click(v.buttons('保存策略')[0]);
      assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base], [2, 'rec-y', null]);
      continue;
    }
    publish(v, x, [1, 'owner-q'], { other: { tiers: free([[2, 'm9']]) } });
    await flush();
    await v.click(v.buttons('核对保存结果')[0]);
    assert.ok(v.text().includes('核对结果：Mac 已是第 1 版，不是这次提交写下的那一版'));
    publish(v, x, null, {});
    await flush();
    await v.click(v.buttons('核对保存结果')[0]);
    assert.ok(v.text().includes('核对结果：Mac 现在是空策略，比之前核对到的第 1 版旧（版本回退，可能节点重启），这次保存的结果仍未确认；草稿留着，可以再核对，或放弃修改并重新加载'));
    assert.deepEqual([v.labelled('组名')[0].attrs.value, v.buttons('核对保存结果').length, v.buttons('放弃修改并重新加载').length, v.log.calls.length], ['first', 1, 1, 1]);
  }
});

// #6 续：同一场景下重载发出后 rig 的 status 还没回，目录先收到 rig 的 DELETED，旧请求再回第 3 版：不抛异常，提示没重新加载、可以重试，什么都不动。
test('核对到原机第 4 版后显式重载，锚点 rig 的 status 在途时它的记录被删、旧回包是第 3 版：不抛异常、不载入旧版，提示可重试，草稿与待核对留着、不写', async t => {
  const ours = { mine: { tiers: free([[1, 'm1'], [2, 'm2']]) } };
  const x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), y = mutable('y', 'rig', { version: [3, 'owner-x'], refreshedAt: NOW - 30_000 }), gate = {};
  let v = null;
  v = await open(t, [x, y], { answers: {
    x: { save: () => { publish(v, x, [4, 'owner-x'], ours); throw refused('timeout', '等不到回答', 'unknown'); } },
    y: { status: (input, n) => (gate.status ? gate.status() : statusOf(n)) } } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  await v.click(v.buttons('核对保存结果')[0]);
  assert.ok(v.text().includes('核对结果：Mac 已应用第 4 版'));
  const reply = deferred(), stale = statusOf(y);   // rig 此刻的第 3 版
  v.host.down.add('x');   // Mac 核对后重回候选，但这时已离线，等 rig 恢复
  gate.status = () => reply.promise;
  const errors = [], onError = error => errors.push(error);
  process.on('unhandledRejection', onError);
  t.after(() => process.off('unhandledRejection', onError));
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  v.log.feed({ type: 'DELETED', id: 'rec-y', entry: entryOf(y) });
  await flush();
  reply.resolve(stale);
  await flush();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors, [], '没有抛出的异常');
  assert.ok(v.text().includes('没有重新加载：锚点在这期间从目录里消失了，草稿留着，可以重试或再核对；Mac 的第 4 版仍尚未确认写入磁盘，节点重启可能退回旧策略'));
  assert.equal(v.labelled('组名')[0].attrs.value, 'mine', '没载入第 3 版的组 g');
  assert.ok(v.text().includes('有尚未保存的修改'));
  assert.deepEqual([v.buttons('核对保存结果').map(button => button.attrs.disabled), v.buttons('放弃修改并重新加载').map(button => button.attrs.disabled), v.buttons('保存策略')[0].attrs.disabled], [[undefined], [undefined], ''], '待核对留着，再核对与重试入口可用，保存仍锁着');
  assert.equal(v.log.calls.length, 1, '没有再写');
  gate.status = null;
  publish(v, y, [4, 'owner-x'], ours);   // rig 回到目录并同步到第 4 版
  await flush();
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.equal(v.buttons('核对保存结果').length, 0, '重试成功才了结');
  await v.type(v.labelled('组名')[0], 'again');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base], [2, 'rec-y', { generation: 4, editor: 'owner-x' }], '原 base 没被第 3 版改掉，之后的保存带第 4 版');
});

// #6 续：rig 的 status 在途时先被删、再以同一记录 ID、第 5 版回到目录，删除前发出的第 4 版回包作废；重试用恢复后的状态，别的节点的删除与恢复不让重载作废。
test('核对到原机第 4 版后显式重载，锚点 rig 在途时被删又以同 ID 第 5 版恢复：旧回包不清稿、不结案，提示可重试；重试载入第 5 版，期间别的节点删除恢复不影响，核对与重载零写入', async t => {
  const ours = { mine: { tiers: free([[1, 'm1'], [2, 'm2']]) } }, theirs = { other: { tiers: free([[2, 'm9']]) } };
  const x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), y = mutable('y', 'rig', { version: [3, 'owner-x'], refreshedAt: NOW - 30_000 }), gate = {};
  let v = null;
  v = await open(t, [x, y], { answers: {
    x: { save: () => { publish(v, x, [4, 'owner-x'], ours); throw refused('timeout', '等不到回答', 'unknown'); } },
    y: { status: (input, n) => (gate.status ? gate.status() : statusOf(n)) } } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  publish(v, y, [4, 'owner-x'], ours);   // rig 已同步到核对的那一版
  await flush();
  await v.click(v.buttons('核对保存结果')[0]);
  await v.type(v.labelled('组名')[0], 'newer');
  assert.ok(v.text().includes('核对结果：Mac 已应用第 4 版'));
  let reply = deferred();
  const old = statusOf(y);   // 删除前的第 4 版
  v.host.down.add('x');   // rig 被删后不能换到 Mac
  gate.status = () => reply.promise;
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  v.log.feed({ type: 'DELETED', id: 'rec-y', entry: entryOf(y) });
  publish(v, y, [5, 'owner-q'], theirs);   // 同一记录 ID 以第 5 版回来
  await flush();
  reply.resolve(old);
  await flush();
  assert.ok(v.text().includes('没有重新加载：锚点在这期间从目录里消失了，草稿留着，可以重试或再核对；Mac 的第 4 版仍尚未确认写入磁盘，节点重启可能退回旧策略'));
  assert.equal(v.labelled('组名')[0].attrs.value, 'newer', '旧回包没把新稿换成第 4 版的 mine');
  assert.ok(v.text().includes('有尚未保存的修改'));
  assert.deepEqual([v.buttons('核对保存结果').map(button => button.attrs.disabled), v.buttons('放弃修改并重新加载').map(button => button.attrs.disabled), v.buttons('保存策略')[0].attrs.disabled], [[undefined], [undefined], ''], '没结案：再核对与重试入口可用，保存仍锁着');
  assert.equal(v.log.calls.length, 1, '没有再写');
  reply = deferred();
  v.host.down.delete('x');
  await v.click(v.buttons('放弃修改并重新加载')[0]);   // 重试：等 rig 回包期间 Mac 被删又恢复
  assert.equal(v.log.queries.at(-1).ref.id, 'rec-y');
  v.log.feed({ type: 'DELETED', id: 'rec-x', entry: entryOf(x) });
  publish(v, x, [4, 'owner-x'], ours);
  await flush();
  reply.resolve(statusOf(y));
  await flush();
  assert.equal(v.buttons('核对保存结果').length, 0, '重试用恢复后的状态了结');
  assert.equal(v.labelled('组名')[0].attrs.value, 'other', '载入 rig 恢复后的第 5 版');
  assert.equal(v.log.calls.length, 1, '重载不写');
  await v.type(v.labelled('组名')[0], 'again');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base], [2, 'rec-y', { generation: 5, editor: 'owner-q' }]);
});

// #6 续：删除标记跟着 connect 实际发出的那次 status 走。① 重载复用的是更早（刷新或上一次重载）发出、发出后锚点被删又同 ID 恢复的请求：照样作废；
// ② rig 等待期间 Mac 被删又恢复，rig 失败后才新查的 Mac 是恢复后发出的有效请求，照常载入。
const pendingApplied = async (t, { macSave, rigSave, rigSynced = true } = {}) => {
  const ours = { mine: { tiers: free([[1, 'm1'], [2, 'm2']]) } };
  const x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), y = mutable('y', 'rig', { version: [3, 'owner-x'], refreshedAt: NOW - 30_000 }), gate = {};
  let v = null, first = true;
  v = await open(t, [x, y], { answers: {
    x: { save: input => { if (!first) return macSave(input); first = false; publish(v, x, [4, 'owner-x'], ours); throw refused('timeout', '等不到回答', 'unknown'); } },
    y: { status: (input, n) => (gate.status ? gate.status() : statusOf(n)), models: () => (gate.models ? gate.models() : { ids: [] }), save: rigSave } } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  if (rigSynced) publish(v, y, [4, 'owner-x'], ours);
  await flush();
  await v.click(v.buttons('核对保存结果')[0]);
  await v.type(v.labelled('组名')[0], 'newer');
  assert.ok(v.text().includes('核对结果：Mac 已应用第 4 版'));
  return { v, x, y, gate };
};
const theirs = { other: { tiers: free([[2, 'm9']]) } };

for (const starter of ['刷新', '放弃修改并重新加载']) test(`重载复用${starter}更早发出的 rig status，发出后 rig 被删又以同 ID 第 5 版恢复：不新查、旧回包不清稿不结案，提示可重试；重试载入第 5 版，核对与重载零写入`, async t => {
  const { v, y, gate } = await pendingApplied(t);
  const reply = deferred(), old = statusOf(y);   // 删除前的第 4 版
  v.host.down.add('x');   // Mac 核对后又离线，旧回包作废后只能重查 rig
  gate.status = () => reply.promise;
  await v.click(v.buttons(starter)[0]);
  v.log.feed({ type: 'DELETED', id: 'rec-y', entry: entryOf(y) });
  publish(v, y, [5, 'owner-q'], theirs);
  await flush();
  const before = v.log.queries.length;
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.equal(v.log.queries.length, before, '复用在途的那次 status，没有新查');
  gate.status = null;
  reply.resolve(old);
  await flush();
  assert.deepEqual(v.log.queries.slice(before).map(q => q.ref.id), ['rec-x', 'rec-y']);
  assert.ok(v.text().includes('没有重新加载：锚点在这期间从目录里消失了，草稿留着，可以重试或再核对；Mac 的第 4 版仍尚未确认写入磁盘，节点重启可能退回旧策略'));
  assert.equal(v.labelled('组名')[0].attrs.value, 'newer', '旧回包没把新稿换成 mine');
  assert.ok(v.text().includes('有尚未保存的修改'));
  assert.deepEqual([v.buttons('核对保存结果').map(button => button.attrs.disabled), v.buttons('放弃修改并重新加载').map(button => button.attrs.disabled), v.buttons('保存策略')[0].attrs.disabled], [[undefined], [undefined], ''], '没结案：再核对与重试入口可用，保存仍锁着');
  assert.equal(v.log.calls.length, 1, '没有再写');
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.deepEqual([v.buttons('核对保存结果').length, v.labelled('组名')[0].attrs.value], [0, 'other'], '重试读 rig 恢复后的第 5 版');
  await v.type(v.labelled('组名')[0], 'again');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base], [2, 'rec-y', { generation: 5, editor: 'owner-q' }]);
});

// #6 续：在 rig 上拉型号与显式重载同时在途，目录删掉 rig，型号请求先失败（它换锚点时把全局 anchor 清掉），处理完后 rig 的旧 status 才回：
// 回包按它实际请求的节点与发出时的删除标记校验，不靠全局 anchor 认领。第 4 版不清稿，落后的第 3 版不抛错。
for (const rig of [4, 3]) test(`拉型号与重载都在 rig 上在途，rig 被删、型号请求先失败，随后 rig 的旧 status（第 ${rig} 版）才回：不抛异常、不清稿不结案，提示可重试，不写`, async t => {
  const { v, y, gate } = await pendingApplied(t, { rigSynced: rig === 4 });
  const models = deferred(), reply = deferred(), old = statusOf(y);
  assert.equal(old.version.generation, rig);
  const errors = [], onError = error => errors.push(error);
  process.on('unhandledRejection', onError);
  t.after(() => process.off('unhandledRejection', onError));
  gate.models = () => models.promise;
  gate.status = () => reply.promise;
  await v.click(v.buttons('拉取型号')[0]);
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.deepEqual(v.log.queries.slice(-2).map(q => [q.ref.id, q.operation]), [['rec-y', 'models'], ['rec-y', 'status']]);
  v.log.feed({ type: 'DELETED', id: 'rec-y', entry: entryOf(y) });
  await flush();
  models.reject(new Error('没连上'));
  await flush();
  reply.resolve(old);
  await flush();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors, [], '没有抛出的异常');
  assert.ok(v.text().includes('没有重新加载：锚点在这期间从目录里消失了，草稿留着，可以重试或再核对；Mac 的第 4 版仍尚未确认写入磁盘，节点重启可能退回旧策略'));
  assert.equal(v.labelled('组名')[0].attrs.value, 'newer', '旧回包没把新稿换掉');
  assert.ok(v.text().includes('有尚未保存的修改'));
  assert.deepEqual([v.buttons('核对保存结果').map(button => button.attrs.disabled), v.buttons('放弃修改并重新加载').map(button => button.attrs.disabled), v.buttons('保存策略')[0].attrs.disabled], [[undefined], [undefined], ''], '没结案：再核对与重试入口可用，保存仍锁着');
  assert.equal(v.log.calls.length, 1, '没有再写');
});

test('重载等 rig 期间 Mac 被删又以同 ID 第 5 版恢复，rig 失败后新查 Mac：这次请求在恢复之后发出，照常载入第 5 版；核对与重载零写入，之后保存带第 5 版作 base', async t => {
  const { v, x, gate } = await pendingApplied(t, { macSave: () => ({ version: { generation: 6, editor: 'owner-x' } }) });
  const reply = deferred();
  gate.status = () => reply.promise;
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  v.log.feed({ type: 'DELETED', id: 'rec-x', entry: entryOf(x) });
  publish(v, x, [5, 'owner-q'], theirs);
  await flush();
  const before = v.log.queries.length;
  reply.reject(new Error('没连上'));
  await flush();
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']], 'rig 失败后才新查 Mac');
  assert.ok(!v.text().includes('没有重新加载'), '恢复后发出的有效请求不被误拒');
  assert.deepEqual([v.buttons('核对保存结果').length, v.labelled('组名')[0].attrs.value], [0, 'other'], '载入 Mac 恢复后的第 5 版');
  assert.equal(v.log.calls.length, 1, '核对与重载没有写');
  await v.type(v.labelled('组名')[0], 'again');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base], [2, 'rec-x', { generation: 5, editor: 'owner-q' }]);
});

test('核对只认原节点这次读到的确切版本：别的节点上有一份这次提交的旧快照也不结案；被取代、没同步时不推进 base、不清稿；重载不低于核对到的最高版本，落后、连不上、缺快照与再核对都不放宽', async t => {
  const x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), y = mutable('y', 'rig', { version: [3, 'owner-x'], refreshedAt: NOW - 30_000 });
  let mac = null;
  const v = await open(t, [x, y], { answers: { x: { save: () => { mac = { generation: 5, editor: 'owner-z' }; unknownSave(); }, status: () => {
    if (mac instanceof Error) throw mac;
    return { ...statusOf(x), ...(mac ? { version: mac } : {}) };
  } } } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  publish(v, y, [4, 'owner-x'], { mine: { tiers: free([[1, 'm1'], [2, 'm2']]) } });   // 这次提交的确实写下过，但已被第 5 版取代
  await flush();
  await v.click(v.buttons('核对保存结果')[0]);
  assert.ok(v.text().includes('核对：Mac 已是第 5 版，这一版还没同步到本页，稍后再核对'), '不拿 rig 上的第 4 版结案');
  assert.ok(!v.text().includes('已保存'));
  publish(v, x, [5, 'owner-z'], { other: { tiers: free([[2, 'm9']]) } });
  await flush();
  await v.click(v.buttons('核对保存结果')[0]);
  assert.ok(v.text().includes('核对结果：Mac 已是第 5 版，不是这次提交写下的那一版'));
  assert.ok(v.text().includes('有尚未保存的修改'), '不清稿');
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, '');
  assert.equal(v.log.calls.length, 1, '不重发');
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  heldReload(v, 'rig 落后在第 4 版', '锚点 rig 已应用的是第 4 版，比核对到的 Mac 第 5 版旧，等它同步后再重试');
  for (const key of ['x', 'y']) v.host.down.add(key);   // 备用锚点与原节点都取不到回复
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  heldReload(v, '取不到有效回复', '连不上节点');
  v.host.down.clear();
  mac = new Error('离线');
  await v.click(v.buttons('核对保存结果')[0]);
  assert.ok(v.text().includes('核对失败：Mac（离线）'));
  mac = { generation: 6, editor: 'owner-z' };   // Mac 又到了第 6 版，本页还没有它的快照
  await v.click(v.buttons('核对保存结果')[0]);
  assert.ok(v.text().includes('核对：Mac 已是第 6 版，这一版还没同步到本页，稍后再核对'));
  assert.match(v.text(), /锚点：Mac/);
  v.host.down.add('x');   // 重载时 Mac 再次失联，回退到仍落后的 rig
  publish(v, y, [5, 'owner-z'], { other: { tiers: free([[2, 'm9']]) } });   // rig 追到第 5 版，又回到候选
  await flush();
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  heldReload(v, '再核对失败、缺快照后下限仍是第 6 版', '锚点 rig 已应用的是第 5 版，比核对到的 Mac 第 6 版旧，等它同步后再重试');
  y.version = [6, 'owner-z'];   // rig 的 status 已是第 6 版，记录还没到本页
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  heldReload(v, 'rig 缺第 6 版的快照', '锚点已应用的第 6 版还没同步到本页');
  publish(v, y, [6, 'owner-z'], { newest: { tiers: free([[2, 'm8']]) } });
  await flush();
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.deepEqual([v.buttons('核对保存结果').length, v.labelled('组名')[0].attrs.value], [0, 'newest'], '同步到核对过的最高版本后显式重载才替换');
  assert.equal(v.log.calls.length, 1, '核对与重载零写入');
  await v.type(v.labelled('组名')[0], 'again');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base, Object.keys(lastSave(v.log).input.groups)], [2, 'rec-y', { generation: 6, editor: 'owner-z' }, ['again']]);
});

test('保存时候选都明确没写（effects: none）或根本没发出去：按「保存失败」可重试，不进结果不明，保存态一定解除', async t => {
  const none = () => { throw refused('unavailable', '节点离线', 'none'); };
  let v = await open(t, [X, Y], { answers: { x: { save: none }, y: { save: none } } });
  await v.type(v.labelled('组名')[0], 'g2');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(v.log.calls.map(call => call.ref.id), ['rec-x', 'rec-y']);
  assert.ok(v.text().includes('保存失败：没有能连上的节点，这次没有写入任何节点'));
  assert.equal(v.buttons('核对保存结果').length, 0);
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, undefined, '可以重试');
  v = await open(t, [X]);
  await v.type(v.labelled('组名')[0], 'g3');
  v.host.down.add('x');
  await v.click(v.buttons('刷新')[0]);
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(v.log.calls, [], '一次都没发出去');
  assert.ok(v.text().includes('保存失败：没有能连上的节点'));
  assert.deepEqual([v.buttons('保存中…').length, v.buttons('核对保存结果').length], [0, 0], '保存态解除');
  v.host.down.clear();
  await v.click(v.buttons('重试连接')[0]);
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, Object.keys(lastSave(v.log).input.groups)], [1, ['g3']]);
});

test('来源表单：测试与拉取在正文，底栏左「取消」、右「新建来源」或「保存」；按钮都是 type=button，文本框里回车不触发任何动作', async t => {
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [entry(1)] } } });
  const bar = () => v.page.all(n => n.attrs?.class === 'line bar', v.classes('card form')[0])[0];
  await v.click(v.buttons('新建 Source')[0]);
  assert.deepEqual(bar().children.map(button => button.textContent), ['取消', '新建来源']);
  const body = v.page.all(n => n.attrs?.class === 'line' && n.children.some(c => c.textContent === '测试当前配置'), v.classes('card form')[0])[0];
  assert.deepEqual(body.children.map(button => button.textContent), ['测试当前配置', '拉取并回填型号'], '辅助操作在正文');
  await v.click(v.buttons('取消')[0]);
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  assert.deepEqual(bar().children.map(button => button.textContent), ['取消', '保存']);
  await v.click(inCard(v, cards(v)[0], '删除')[0]);
  await v.type(v.labelled('API Key')[0], SECRET);
  const before = v.admin.calls.length;
  for (const field of v.page.all(n => n.tag === 'input' || n.tag === 'textarea')) field.fire('keydown', { key: 'Enter' });
  await flush();
  assert.equal(v.admin.calls.length, before, '回车不发任何请求');
  assert.equal(inCard(v, cards(v)[0], '删除这条来源').length, 1, '删除确认还在等点');
  assert.equal(v.page.all(n => n.tag === 'form').length, 0, '没有会被回车隐式提交的表单');
  assert.ok(v.page.all(n => n.tag === 'button').every(button => button.attrs.type === 'button'));
});

test('保存在途时迟到的编辑读取不顶掉正在保存的表单', async t => {
  const slowRead = deferred(), slowSave = deferred();
  let hold = false;
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [entry(1), entry(2)] }, replies: {
    'GET /sources': () => (hold ? slowRead.promise : { sources: [entry(1), entry(2)] }), 'POST /sources': () => slowSave.promise } } });
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  hold = true;
  const late = v.click(inCard(v, cards(v)[1], '编辑')[0]);
  hold = false;
  await v.click(v.buttons('保存')[0]);
  slowRead.resolve({ sources: [entry(1), entry(2)] });
  await late;
  await flush();
  assert.ok(v.text().includes('编辑 s1'), '读到了也不换表单');
  slowSave.resolve({ ...v.admin.posts()[0].body, recordId: leafId(11), keySet: true, configRevision: 2 });
  await flush();
  assert.ok(v.text().includes('已保存「来源1」到 Mac'));
  assert.equal(v.labelled('标识 id').length, 0);
});

async function checkQueuedSave(v, submit, id, name, result = /暂未看到这次保存的结果/) {
  assert.doesNotMatch(v.text(), /没有这次保存|可以再保存|核对结果：已保存/);
  assert.match(v.text(), result);
  assert.match(v.text(), /「取消」.*不会撤回已发出的请求.*仍可能生效/);
  assert.deepEqual([submit, '新建 Source', '编辑', '核对保存结果', '取消'].map(label => v.buttons(label)[0].attrs.disabled), ['', '', '', undefined, undefined]);
  assert.deepEqual(['标识 id', '名称', '目标持有机'].map(label => v.labelled(label)[0].attrs.disabled), ['', '', '']);
  const before = v.admin.calls.length;
  await v.click(v.buttons(submit)[0]);
  await v.type(v.labelled('标识 id')[0], 'other');
  await v.click(inCard(v, cards(v)[1], '编辑')[0]);
  await v.click(v.buttons('新建 Source')[0]);
  await v.pick(v.labelled('目标持有机')[0], 'owner-y');
  assert.equal(v.admin.calls.length, before);
  assert.equal(v.admin.posts().length, 1);
  assert.match(v.text(), /写入目标持有机：Mac/);
  assert.deepEqual([v.labelled('标识 id')[0].attrs.value, v.labelled('名称')[0].attrs.value, v.labelled('API Key')[0].value], [id, name, '']);
}

for (const withKey of [false, true]) test(`新建排队时先读到缺项（${withKey ? '带 Key' : '留空 Key'}）：原请求稍后生效，同 id 同配置仍未决，取消不写入`, async t => {
  const stored = [];
  let apply;
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': stored }, replies: {
    'POST /sources': ({ apiKey, apiKeyAction, createOnly, ...config }) => {
      apply = () => stored.push(entry(5, { ...config, keySet: apiKeyAction === 'set' }));
      return [502, { error: { message: '网关超时' } }];
    },
  } } });
  await v.click(v.buttons('新建 Source')[0]);
  await v.type(v.labelled('标识 id')[0], 'n1');
  await v.type(v.labelled('名称')[0], '排队新建');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://n.example.com/v1');
  if (withKey) await v.type(v.labelled('API Key')[0], SECRET);
  await v.click(v.buttons('新建来源')[0]);
  assert.ok(v.text().includes('保存结果未知：网关超时'), '5xx 也算结果不明');
  const { body } = v.admin.last();
  assert.deepEqual([body.createOnly, body.apiKeyAction, body.apiKey], [true, withKey ? 'set' : 'keep', withKey ? SECRET : undefined]);
  assert.equal(v.labelled('API Key')[0].value, '');
  const before = v.admin.calls.length;
  await v.click(v.buttons('核对保存结果')[0]);
  await checkQueuedSave(v, '新建来源', 'n1', '排队新建');
  assert.ok(!v.text().includes(SECRET));
  apply();
  await v.click(v.buttons('核对保存结果')[0]);
  assert.match(v.text(), /Mac 上的「n1」是配置第 1 版，公开字段与这次提交的一致/);
  assert.match(v.text(), withKey ? /Key：持有机显示已配置.*这次保存仍未决/ : /这次新建仍未确认/);
  assert.ok(!v.text().includes(SECRET));
  assert.deepEqual([v.buttons('新建来源')[0].attrs.disabled, v.buttons('核对保存结果').length], ['', 1]);
  await v.click(v.buttons('取消')[0]);
  assert.equal(v.labelled('标识 id').length, 0);
  assert.deepEqual(v.admin.calls.slice(before).map(({ method, path, owner }) => [method, path, owner]), Array(2).fill(['GET', '/sources', 'owner-x']));
});

test('编辑公开配置排队时先读到打开时版本：核对失败或同版都不重发，原请求生效但回执丢失，核对仍未决', async t => {
  let readFail = false, held = null, apply;
  const stored = [entry(1, { configRevision: 3 })];
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': stored }, replies: {
    'POST /sources': ({ name }) => {
      apply = () => { stored[0] = { ...stored[0], name, configRevision: 4 }; };
      throw new Error('连接中断');
    },
    'GET /sources': () => { if (readFail) throw new Error('读超时'); return held ?? { sources: stored }; } } } });
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  await v.type(v.labelled('名称')[0], '改名');
  await v.click(v.buttons('保存')[0]);
  assert.ok(v.text().includes('保存结果未知：连接中断。可能已经写入，先核对 Mac 上的现状，确认前不能再保存'));
  assert.deepEqual([v.buttons('保存')[0].attrs.disabled, v.buttons('取消')[0].attrs.disabled, v.labelled('目标持有机')[0].attrs.disabled], ['', undefined, '']);
  await v.click(v.buttons('保存')[0]);
  await v.click(v.buttons('新建 Source')[0]);
  await v.pick(v.labelled('目标持有机')[0], 'owner-y');
  assert.equal(v.admin.posts().length, 1, '不盲重发');
  assert.ok(v.text().includes('编辑 s1'));
  assert.equal(v.admin.posts()[0].body.expectedRevision, 3);
  const before = v.admin.calls.length;
  readFail = true;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.admin.calls.slice(before).map(call => [call.method, call.path, call.owner]), [['GET', '/sources', 'owner-x']], '只读原持有机');
  assert.ok(v.text().includes('核对失败：读不到 Mac 的配置（读超时），保存结果仍未知，可以再核对'));
  readFail = false;
  await v.click(v.buttons('核对保存结果')[0]);
  await checkQueuedSave(v, '保存', 's1', '改名');
  assert.equal(inCard(v, cards(v)[0], '删除')[0].attrs.disabled, '');
  // 原请求现在才写下。核对途中重复点、取消都不收。
  apply();
  const gate = deferred();
  held = gate.promise;
  await v.click(v.buttons('核对保存结果')[0]);
  await v.click(v.buttons('核对中…')[0]);
  assert.equal(v.buttons('取消')[0].attrs.disabled, '');
  await v.click(v.buttons('取消')[0]);
  gate.resolve({ sources: stored });
  await flush();
  await checkQueuedSave(v, '保存', 's1', '改名', /配置第 4 版（打开表单时是第 3 版），公开字段与这次提交的一致.*打开时已配置，当前已配置，Key 配置状态一致.*这次保存仍未决/);
  assert.deepEqual(v.admin.calls.slice(before).map(({ method, path, owner }) => [method, path, owner]), Array(3).fill(['GET', '/sources', 'owner-x']), '三次核对均只读原机');
});

for (const [scenario, opened, current, comparison] of [
  ['清除 Key', true, false, '打开时已配置，当前未配置，Key 配置状态已变化'],
  ['设置 Key', false, true, '打开时未配置，当前已配置，Key 配置状态已变化'],
  ['同 id 重建且仍有 Key', true, true, '打开时已配置，当前已配置，Key 配置状态一致'],
  ['仍无 Key', false, false, '打开时未配置，当前未配置，Key 配置状态一致'],
  ['读回缺少状态', true, undefined, '打开时已配置，当前未知，无法核实 Key 配置状态是否变化'],
  ['读回状态不明', false, 'false', '打开时未配置，当前未知，无法核实 Key 配置状态是否变化'],
  ['打开时缺少状态', undefined, false, '打开时未知，当前未配置，无法核实 Key 配置状态是否变化'],
]) test(`编辑 keep 超时未写入，另一客户端保存相同公开配置（${scenario}）：仅核对原机，保留原基线和草稿直到取消`, async t => {
  const stored = [entry(1, { configRevision: 3, keySet: opened })];
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': stored }, replies: {
    'POST /sources': () => { throw new Error('超时'); },
  } } });
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  await v.type(v.labelled('名称')[0], '改名');
  await v.click(v.buttons('保存')[0]);
  const { owner, body } = v.admin.posts()[0];
  assert.deepEqual([owner, body.id, body.expectedRevision, body.apiKeyAction, 'apiKey' in body], ['owner-x', 's1', 3, 'keep', false]);
  const before = v.admin.calls.length, statuses = statusCount(v);
  stored[0] = entry(1, { name: '改名', configRevision: 4, keySet: current });
  for (let i = 0; i < 2; i++) {
    await v.click(v.buttons('核对保存结果')[0]);
    assert.match(v.text(), /Mac 上的「s1」是配置第 4 版（打开表单时是第 3 版），公开字段与这次提交的一致/);
    assert.ok(v.text().includes(comparison));
    assert.doesNotMatch(v.text(), /保存失败|Key 未改变|已保存「/);
    await checkQueuedSave(v, '保存', 's1', '改名', /这次保存仍未决/);
    assert.equal(inCard(v, cards(v)[0], '删除')[0].attrs.disabled, '');
  }
  await v.click(v.buttons('取消')[0]);
  assert.deepEqual([v.labelled('标识 id').length, v.buttons('核对保存结果').length, v.labelled('目标持有机')[0].attrs.disabled], [0, 0, undefined]);
  assert.deepEqual(v.admin.calls.slice(before).map(({ method, path, owner }) => [method, path, owner]), Array(2).fill(['GET', '/sources', 'owner-x']));
  assert.equal(statusCount(v), statuses);
});

for (const scenario of ['核对保存结果', '重新读取', '缺项', '读取失败', '同版', '无目录', '追平', '目录先到', '他机同 ID', '测试后换版', '测试后凭据变化', '测试后缺项']) {
  test(`换 Key 发布失败 · ${scenario}，只手动测试原机已存来源，保存仍未决`, async t => {
    const mac = node('x', 'Mac', { local: true, sources: [original] });
    const current = { ...original, name: '改名', configRevision: 4 }, newer = { ...current, configRevision: 5 };
    const read = deferred(), probe = deferred();
    let reply = { sources: [original] };
    const v = await openSources(t, [mac, Y], { admin: { replies: {
      'GET /sources': () => reply,
      'POST /sources': () => [500, { error: { message: '发布目录失败' } }],
      'POST /sources/test': (_, owner) => owner === 'owner-x' ? probe.promise : connected('异机型号'),
    } } });
    const press = label => v.click(v.buttons(label)[0]);
    const publish = async sources => { mac.sources = sources; await press('刷新'); };
    const shelf = () => v.classes('card kept')[0], card = () => cards(v)[0];
    const pending = () => {
      assert.deepEqual(['保存', '测试当前配置', '拉取并回填型号', '目标持有机'].map(label =>
        (v.buttons(label)[0] ?? v.labelled(label)[0]).attrs.disabled), ['', '', '', '']);
      assert.equal(v.buttons('核对保存结果')[0].attrs.disabled, undefined);
      assert.equal(v.labelled('名称')[0].attrs.value, '改名');
      assert.ok(v.labelled('API Key')[0].value === '' && !v.text().includes(SECRET));
      assert.doesNotMatch(v.text(), /已保存「/);
    };
    await press('编辑');
    await v.type(v.labelled('名称')[0], '改名');
    await v.type(v.labelled('API Key')[0], SECRET);
    await press('保存');
    pending();
    assert.match(v.text(), /保存结果未知：发布目录失败/);
    assert.equal(inCard(v, card(), '测试连接')[0].attrs.disabled, undefined, '500 本身不能断定换版');
    const save = v.admin.last().body;
    assert.deepEqual([save.id, save.expectedRevision, save.apiKeyAction], ['s1', 3, 'set']);
    const traffic = () => v.admin.calls.map(({ method, path, owner }) => [method, path, owner]);
    const get = ['GET', '/sources', 'owner-x'], expected = [get, get, ['POST', '/sources', 'owner-x'], get];
    if (scenario === '无目录') await publish([]);
    if (scenario === '他机同 ID') await publish([original, src(9, { ...rig, id: 's1', name: '另一台' })]);
    reply = { sources: [scenario === '同版' ? original : current] };
    if (scenario === '缺项') reply = { sources: [] };
    if (scenario === '读取失败') reply = [503, {}];
    if (scenario === '目录先到') reply = read.promise;
    await press(scenario === '重新读取' ? scenario : '核对保存结果');
    if (scenario === '目录先到') {
      await publish([newer]);
      read.resolve({ sources: [current] }); await flush();
    }
    assert.deepEqual(traffic(), expected);
    pending();
    if (scenario === '缺项' || scenario === '读取失败') {
      assert.match(v.text(), scenario === '缺项' ? /已没有「s1」/ : /核对失败.*503.*仍未知/);
      assert.doesNotMatch(v.text(), /「测试连接」/);
      assert.equal(shelf(), undefined);
      assert.equal(inCard(v, card(), '测试连接')[0].attrs.disabled, scenario === '缺项' ? '' : undefined);
      return;
    }
    const lag = !['同版', '目录先到', '无目录'].includes(scenario);
    if (lag) {
      for (const label of ['测试连接', '拉取型号']) {
        const old = inCard(v, card(), label)[0];
        assert.equal(old.attrs.disabled, '');
        await v.click(old);
      }
    }
    const location = lag || scenario === '无目录' ? shelf : card;
    assert.ok(location(), '应有原机当前来源的入口');
    if (!lag) assert.equal(Boolean(shelf()), scenario === '无目录');
    if (scenario === '目录先到') {
      assert.match(v.text(), /原机读取结果已过期.*核对保存结果/);
      assert.doesNotMatch(v.text(), /「测试连接」/);
    } else assert.match(v.text(), /「测试连接」。只按 id 测试持有机当时的配置/);
    if (lag) assert.match(shelf().textContent, /改名（s1 · Mac）.*原机读到第 4 版/);
    const button = inCard(v, location(), '测试连接')[0];
    assert.equal(button.attrs.disabled, undefined);
    await v.click(button);
    await v.click(button);
    await press('测试中…');
    const check = ['POST', '/sources/test', 'owner-x'];
    expected.push(check);
    assert.deepEqual(traffic(), expected);
    assert.deepEqual(v.admin.last().body, { id: 's1' });
    if (scenario === '追平') {
      await publish([current]);
      assert.equal(shelf(), undefined);
      assert.equal(inCard(v, card(), '测试中…')[0].attrs.disabled, '');
    }
    if (scenario === '测试后换版') await publish([newer]);
    if (scenario === '测试后凭据变化' || scenario === '测试后缺项') {
      reply = { sources: scenario === '测试后缺项' ? [] : [{ ...current, keySet: false }] };
      await press('重新读取');
      expected.push(get);
      if (scenario === '测试后缺项') {
        assert.equal(shelf(), undefined);
        assert.doesNotMatch(v.text(), /「测试连接」/);
        assert.match(v.text(), /最近一次读取未找到这条来源/);
      }
    }
    probe.resolve(connected('原机型号')); await flush();
    if (scenario.startsWith('测试后')) assert.doesNotMatch(v.text(), /原机型号|测试中…/);
    else assert.match((scenario === '追平' ? card() : location()).textContent, /连接成功.*原机型号.*不能确认具体版本、本次保存或 Key 变更是否生效/);
    if (lag && scenario !== '追平') assert.doesNotMatch(card().textContent, /原机型号/);
    if (scenario === '他机同 ID') {
      await v.click(inCard(v, cards(v)[1], '测试连接')[0]);
      expected.push(['POST', '/sources/test', 'owner-y']);
      assert.deepEqual(v.admin.last().body, { id: 's1' });
      assert.match(cards(v)[1].textContent, /异机型号/);
      assert.doesNotMatch(cards(v)[1].textContent, /原机型号/);
      assert.doesNotMatch(shelf().textContent, /异机型号/);
    }
    pending();
    assert.deepEqual(traffic(), expected);
  });
}

test('设置或清除 Key 的保存结果不明：公开配置与 Key 分开陈述，keySet 与版本都不拿来归因，保持未决并给人工出口；不留 Key 原文', async t => {
  for (const [label, after, action] of [
    ['新版本、公开字段相同、keySet=true', { name: '改名', configRevision: 4, keySet: true }, 'set'],
    ['版本没变', {}, 'set'],
    ['清除：新版本、keySet=false', { name: '改名', configRevision: 4, keySet: false }, 'clear'],
  ]) {
    const stored = [entry(1, { configRevision: 3, keySet: true })];
    const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': stored }, replies: { 'POST /sources': () => { throw new Error('连接中断'); } } } });
    await v.click(inCard(v, cards(v)[0], '编辑')[0]);
    await v.type(v.labelled('名称')[0], '改名');
    if (action === 'set') await v.type(v.labelled('API Key')[0], SECRET); else await v.tick(v.box('清除已配置的 Key')[0], true);
    await v.click(v.buttons('保存')[0]);
    stored[0] = { ...stored[0], ...after };
    await v.click(v.buttons('核对保存结果')[0]);
    const text = v.text();
    assert.ok(text.includes(`公开配置：Mac 上的「s1」是配置第 ${stored[0].configRevision} 版`), label);
    assert.ok(text.includes(`Key：持有机显示${stored[0].keySet ? '已配置' : '未配置'}`), label);
    assert.ok(text.includes('版本没变也不能说明 Key 没动过，这次保存仍未决') && text.includes('「测试连接」'), label);
    assert.ok(!text.includes('核对结果：已保存') && !text.includes('没有这次保存'), `${label}：不归因`);
    assert.equal(v.labelled('标识 id').length, 1, `${label}：表单留着`);
    assert.equal(v.labelled('名称')[0].attrs.value, '改名');
    assert.deepEqual([v.buttons('保存')[0].attrs.disabled, v.buttons('取消')[0].attrs.disabled, v.buttons('核对保存结果').length], ['', undefined, 1], `${label}：不自动重写，可再核对或取消`);
    assert.equal(v.admin.posts().length, 1);
    assert.ok(!text.includes(SECRET) && v.labelled('API Key').every(box => box.value === ''));
    const active = [cards(v)[0], ...v.classes('card kept')].flatMap(row => inCard(v, row, '测试连接')).filter(button => button.attrs.disabled === undefined);
    assert.equal(active.length, 1, label);
    await v.click(active[0]);
    assert.deepEqual(v.admin.posts().slice(1).map(({ owner, path, body }) => [owner, path, body]), [['owner-x', '/sources/test', { id: 's1' }]]);
    assert.match(v.text(), /连接成功.*这次保存仍未决/);
    await v.click(v.buttons('取消')[0]);
    assert.equal(v.labelled('标识 id').length, 0);
  }
});

for (const scenario of ['请求未送达', '同 id 拒绝回执丢失', '核对前直接取消']) {
  test(`新建留空 Key，持有机已有相同配置：${scenario}，取消后只读打开原配置`, async t => {
    const config = { id: 'same-id', name: '同名已存在', protocol: CHAT, baseUrl: 'https://example.test/v1', authMode: 'default',
      models: [], headers: {}, extraBody: {}, capabilities: ['text', 'structured', 'vision'], enabled: true };
    const existing = entry(1, { ...config, configRevision: 7, keySet: true });
    let refused = false;
    const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [existing] }, replies: {
      'POST /sources': body => {
        if (scenario !== '同 id 拒绝回执丢失') throw new Error('连接中断');
        refused = body.createOnly && body.id === existing.id;
        throw new Error('回执丢失');
      },
    } } });
    const statuses = statusCount(v);
    await v.click(v.buttons('新建 Source')[0]);
    await v.type(v.labelled('标识 id')[0], config.id);
    await v.type(v.labelled('名称')[0], config.name);
    await v.type(v.labelled('接口地址 baseUrl')[0], config.baseUrl);
    await v.click(v.buttons('新建来源')[0]);
    const request = { ...config, apiKeyAction: 'keep', createOnly: true };
    assert.deepEqual(v.admin.posts().map(call => call.body), [request]);
    assert.equal(refused, scenario === '同 id 拒绝回执丢失');
    assert.match(v.text(), /保存结果未知/);
    const traffic = () => v.admin.calls.map(({ method, owner, path }) => [method, owner, path]);
    const read = ['GET', 'owner-x', '/sources'], expected = [read, ['POST', 'owner-x', '/sources']];
    if (scenario !== '核对前直接取消') {
      await v.click(v.buttons('核对保存结果')[0]);
      expected.push(read);
      assert.doesNotMatch(v.text(), /已新建/);
      assert.match(v.text(), /Mac 上的「same-id」是配置第 7 版，公开字段与这次提交的一致；Key：持有机显示已配置/);
      assert.match(v.text(), /这次新建仍未确认.*「取消」.*保留现有配置/);
    }
    assert.deepEqual([v.labelled('标识 id')[0].attrs.value, v.labelled('名称')[0].attrs.value, v.labelled('接口地址 baseUrl')[0].attrs.value,
      v.labelled('API Key')[0].value], [config.id, config.name, config.baseUrl, '']);
    assert.deepEqual(['新建来源', '编辑这条来源', '核对保存结果', '取消'].map(label => v.buttons(label)[0].attrs.disabled), ['', '', undefined, undefined]);
    await v.click(v.buttons('新建来源')[0]);
    assert.deepEqual(traffic(), expected);
    await v.click(v.buttons('取消')[0]);
    assert.deepEqual(traffic(), expected);
    assert.deepEqual([v.labelled('标识 id').length, v.buttons('核对保存结果').length, v.buttons('编辑这条来源')[0].attrs.disabled], [0, 0, undefined]);
    await v.click(v.buttons('编辑这条来源')[0]);
    assert.deepEqual(traffic(), [...expected, read]);
    assert.equal(statusCount(v), statuses);
    assert.match(v.text(), /编辑 same-id/);
    assert.deepEqual([v.labelled('名称')[0].attrs.value, v.labelled('API Key')[0].value, v.buttons('保存')[0].attrs.disabled], [config.name, '', undefined]);
    assert.deepEqual([existing.configRevision, existing.keySet], [7, true]);
  });
}

test('新建结果不明，核对到同 id 另有内容：不当成功，草稿留着，再保存仍带 createOnly', async t => {
  const stored = [];
  let fail = true;
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': stored }, replies: { 'POST /sources': body => { if (fail) throw new Error('断开'); return { ...body, apiKey: undefined, recordId: leafId(90), keySet: false, configRevision: 1 }; } } } });
  await v.click(v.buttons('新建 Source')[0]);
  await v.type(v.labelled('标识 id')[0], 'n1');
  await v.type(v.labelled('名称')[0], '我的');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://n.example.com/v1/');
  await v.click(v.buttons('新建来源')[0]);
  stored.push(entry(5, { id: 'n1', name: '别人的', baseUrl: 'https://n.example.com/v1', configRevision: 1 }));
  await v.click(v.buttons('核对保存结果')[0]);
  assert.ok(v.text().includes('核对结果：Mac 上的「n1」是配置第 1 版，与这次提交的不一致，没法确认这次保存；草稿留着'));
  assert.equal(v.labelled('名称')[0].attrs.value, '我的');
  stored[0] = { ...stored[0], name: ' 我的 ' };
  fail = false;
  await v.click(v.buttons('新建来源')[0]);
  assert.equal(v.admin.posts().at(-1).body.createOnly, true);
});

// 本地假持有机：提交的配置经 lib 的 normalizeSource 存下（与真持有机同一套规整），版本加一、keySet 按 Key 动作，带上运行信息；`alter` 再改存下的配置，然后回包丢失。不合规的照持有机回 400、什么也不写。
const lossyHolder = (stored, alter = source => source) => body => {
  const { apiKeyAction, apiKey, expectedRevision, createOnly, ...config } = body, { source, problem } = normalizeSource(config);
  if (problem) return [400, { error: { message: problem } }];
  const at = stored.findIndex(item => item.id === source.id), old = stored[at];
  const next = { ...alter(source), recordId: leafId(70), owner: 'owner-x', location: 'Mac', baseUrlHost: 'n.example.com', ready: false, lastError: '探测失败：HTTP 500', updatedAt: NOW,
    keySet: apiKeyAction === 'set' || (apiKeyAction === 'keep' && Boolean(old?.keySet)), configRevision: (old?.configRevision ?? 0) + 1 };
  stored.splice(at < 0 ? stored.length : at, 1, next);
  throw new Error('连接中断');
};
// 编辑 s1，填一份要规整的草稿：名称首尾空白、地址结尾斜杠、鉴权头与请求头名大写、型号重复带空白；能力沿用读到的 ['text', 'vision', 'text']。
async function editMessy(v) {
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  await v.type(v.labelled('名称')[0], '  规整名 ');
  await v.type(v.labelled('接口地址 baseUrl')[0], ' https://n.example.com/v1// ');
  await v.pick(v.labelled('鉴权方式')[0], 'header');
  await v.type(v.labelled('鉴权头名')[0], 'X-Token');
  await v.type(v.labelled('型号列表')[0], ' m1 \nm1\n m2 ');
  await v.type(v.labelled('额外请求头 headers')[0], '{"X-Org": "acme"}');
  await v.type(v.labelled('额外请求体 extraBody')[0], '{"temperature": 0.2}');
}
// 模拟没有 Node 全局的浏览器：核对期间拿掉 Buffer。
async function withoutBuffer(work) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'Buffer');
  delete globalThis.Buffer;
  try { assert.equal(typeof Buffer, 'undefined'); await work(); } finally { Object.defineProperty(globalThis, 'Buffer', saved); }
}

test('核对保存结果与持有机共用 normalizeSource：名称、地址、头名、型号与能力规整后一致仍未决；读回的版本、keySet 与运行信息不混入比较；页面没有 Buffer 也能核对', async t => {
  const stored = [entry(1, { configRevision: 3, keySet: true, capabilities: ['text', 'vision', 'text'] })];
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': stored }, replies: { 'POST /sources': lossyHolder(stored) } } });
  await editMessy(v);
  await v.click(v.buttons('保存')[0]);
  assert.ok(v.text().includes('保存结果未知：连接中断'));
  assert.deepEqual([stored[0].name, stored[0].baseUrl, stored[0].authHeader, stored[0].headers, stored[0].models, stored[0].capabilities],
    ['规整名', 'https://n.example.com/v1', 'x-token', { 'x-org': 'acme' }, ['m1', 'm2'], ['text', 'vision']], '持有机存下的是规整后的配置，与提交的原文不同');
  await withoutBuffer(() => v.click(v.buttons('核对保存结果')[0]));
  assert.match(v.text(), /配置第 4 版.*公开字段与这次提交的一致.*这次保存仍未决/);
  assert.deepEqual([v.labelled('名称')[0].attrs.value, v.buttons('保存')[0].attrs.disabled], ['  规整名 ', '']);
  assert.equal(v.admin.posts().length, 1);
});

for (const [scenario, same, readback] of [
  ['同序', true, {}],
  ['请求头换序', true, { headers: { 'x-a': 'a', 'x-b': 'b' } }],
  ['嵌套对象换序', true, { extraBody: { options: [{ a: null, b: 1 }, 2] } }],
  ['数组换序', false, { extraBody: { options: [2, { b: 1, a: null }] } }],
  ['数组缩短', false, { extraBody: { options: [{ b: 1, a: null }] } }],
  ['值变化', false, { headers: { 'x-b': 'c', 'x-a': 'a' } }],
  ['类型变化', false, { extraBody: { options: [{ b: '1', a: null }, 2] } }],
  ['数组变对象', false, { extraBody: { options: { 0: { b: 1, a: null }, 1: 2 } } }],
  ['空值变对象', false, { extraBody: { options: [{ b: 1, a: {} }, 2] } }],
  ['缺少空值字段', false, { extraBody: { options: [{ b: 1 }, 2] } }],
]) test(`保存内容核对 · 来源${scenario}，只读原机并保留 keep 草稿`, async t => {
  const headers = { 'x-b': 'b', 'x-a': 'a' }, extraBody = { options: [{ b: 1, a: null }, 2] };
  const stored = [entry(1, { configRevision: 3, headers, extraBody })];
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': stored }, replies: {
    'POST /sources': lossyHolder(stored, source => ({ ...source, ...readback })),
  } } });
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  await v.type(v.labelled('名称')[0], '改名');
  const before = v.admin.calls.length;
  await v.click(v.buttons('保存')[0]);
  const { body } = v.admin.posts()[0];
  assert.deepEqual([body.id, body.expectedRevision, body.apiKeyAction, 'apiKey' in body], ['s1', 3, 'keep', false]);
  assert.equal(JSON.stringify(body.headers), JSON.stringify(headers));
  assert.equal(JSON.stringify(body.extraBody), JSON.stringify(extraBody));
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.admin.calls.slice(before).map(c => [c.owner, c.method, c.path]), [['owner-x', 'POST', '/sources'], ['owner-x', 'GET', '/sources']]);
  assert.equal(v.labelled('名称')[0].attrs.value, '改名');
  if (same) {
    await checkQueuedSave(v, '保存', 's1', '改名', /配置第 4 版.*公开字段与这次提交的一致.*这次保存仍未决/);
  } else {
    assert.match(v.text(), /配置第 4 版，与这次提交的不一致.*再保存会被持有机拒绝/);
    assert.equal(v.buttons('核对保存结果').length, 0);
    assert.equal(v.buttons('保存')[0].attrs.disabled, undefined);
  }
});

test('核对保存结果：规整后仍有实际字段差异（含持有机没按规整存下的）就不当成功，草稿留着', async t => {
  for (const [label, alter] of [
    ['少了一个型号', source => ({ ...source, models: ['m1'] })],
    ['能力不同', source => ({ ...source, capabilities: ['text'] })],
    ['请求头值不同', source => ({ ...source, headers: { 'x-org': 'other' } })],
    ['请求头名没小写', source => ({ ...source, headers: { 'X-Org': 'acme' } })],
    ['名称没去空白', source => ({ ...source, name: '  规整名 ' })],
    ['extraBody 不同', source => ({ ...source, extraBody: { temperature: 0.3 } })],
    ['已停用', source => ({ ...source, enabled: false })],
  ]) {
    const stored = [entry(1, { configRevision: 3, keySet: true, capabilities: ['text', 'vision', 'text'] })];
    const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': stored }, replies: { 'POST /sources': lossyHolder(stored, alter) } } });
    await editMessy(v);
    await v.click(v.buttons('保存')[0]);
    await withoutBuffer(() => v.click(v.buttons('核对保存结果')[0]));
    assert.ok(v.text().includes('核对结果：Mac 上的「s1」是配置第 4 版，与这次提交的不一致，没法确认这次保存；草稿留着'), label);
    assert.ok(!v.text().includes('核对结果：已保存'), label);
    assert.deepEqual([v.labelled('标识 id').length, v.labelled('名称')[0].attrs.value, v.labelled('鉴权头名')[0].attrs.value], [1, '  规整名 ', 'X-Token'], `${label}：草稿留着`);
    assert.equal(v.admin.posts().length, 1, label);
  }
});

test('设置 Key 的保存结果不明：公开配置按共用规整判断一致与否，Key 仍不凭公开字段或 keySet 结案；提交时已清掉 Key 原文', async t => {
  for (const [label, alter, same] of [['规整后一致', undefined, true], ['规整后不一致', source => ({ ...source, models: ['m1'] }), false]]) {
    const stored = [entry(1, { configRevision: 3, keySet: false, capabilities: ['text', 'vision', 'text'] })];
    const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': stored }, replies: { 'POST /sources': lossyHolder(stored, alter) } } });
    await editMessy(v);
    await v.type(v.labelled('API Key')[0], SECRET);
    await v.click(v.buttons('保存')[0]);
    assert.equal(v.admin.posts()[0].body.apiKey, SECRET, '只在这一次请求体里');
    assert.ok(v.labelled('API Key').every(box => box.value === ''), `${label}：提交即清空密码框`);
    await withoutBuffer(() => v.click(v.buttons('核对保存结果')[0]));
    const text = v.text();
    assert.ok(text.includes(`公开配置：Mac 上的「s1」是配置第 4 版（打开表单时是第 3 版），公开字段${same ? '与这次提交的一致' : '与这次提交的不一致'}；Key：持有机显示已配置`), label);
    assert.ok(text.includes('这次保存仍未决') && !text.includes('核对结果：已保存') && !text.includes(SECRET), label);
    assert.deepEqual([v.labelled('标识 id').length, v.buttons('保存')[0].attrs.disabled, v.buttons('核对保存结果').length], [1, '', 1], `${label}：仍未决、保存锁着`);
    assert.equal(v.admin.posts().length, 1, label);
  }
});

test('extraBody 里超出范围的数字（1e400 解析成 Infinity）：不发出会被序列化成 null 的保存，就地提示、草稿与原机都不变；改成有限数字或显式 null 后保存、回执丢失，keep 按原机收到的配置核对但不结案，核对零写入', async t => {
  for (const [label, fixed, expected] of [['有限数字', '{"limit": 1e300}', { limit: 1e300 }], ['显式 null', '{"limit": null}', { limit: null }]]) {
    const stored = [entry(1, { configRevision: 3, keySet: true })], received = [], holder = lossyHolder(stored);
    const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': stored }, replies: { 'POST /sources': body => { received.push(body); return holder(body); } } } });
    await v.click(inCard(v, cards(v)[0], '编辑')[0]);
    await v.type(v.labelled('名称')[0], '新名');
    for (const overflow of ['{"limit": 1e400}', '{"deep": [{"x": -1e400}]}']) {
      await v.type(v.labelled('额外请求体 extraBody')[0], overflow);
      await v.click(v.buttons('保存')[0]);
      assert.equal(v.admin.posts().length, 0, `${label}：${overflow} 不发保存`);
      assert.ok(v.text().includes('extraBody 含非有限数字'), `${label}：就地提示`);
      assert.deepEqual([v.labelled('标识 id').length, v.labelled('名称')[0].attrs.value, v.labelled('额外请求体 extraBody')[0].textContent, v.buttons('保存')[0].attrs.disabled],
        [1, '新名', overflow, undefined], `${label}：草稿留着、可改了再存`);
      assert.deepEqual([stored[0].configRevision, stored[0].extraBody], [3, {}], `${label}：原机没被写成 null`);
    }
    await v.type(v.labelled('额外请求体 extraBody')[0], fixed);
    await v.click(v.buttons('保存')[0]);
    assert.ok(v.text().includes('保存结果未知：连接中断'), label);
    assert.deepEqual([received.length, received[0].extraBody, received[0].apiKeyAction, stored[0].extraBody, stored[0].configRevision], [1, expected, 'keep', expected, 4], `${label}：原机收到并存下的就是填的值`);
    v.admin.calls.length = 0;
    await v.click(v.buttons('核对保存结果')[0]);
    assert.match(v.text(), /配置第 4 版.*公开字段与这次提交的一致.*这次保存仍未决/, label);
    assert.equal(v.labelled('额外请求体 extraBody')[0].textContent, fixed);
    assert.deepEqual(v.admin.calls.map(call => call.method), ['GET'], `${label}：核对只读、零写入`);
    assert.equal(received.length, 1, label);
  }
});

test('提交前的非有限数字检查只管 extraBody，17 层与 4500 层就地拒绝，16 层可提交', async t => {
  const stored = [entry(1, { configRevision: 3, keySet: true })];
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': stored } } });
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  const key = v.labelled('API Key')[0];
  key.value = SECRET;
  await v.type(key, SECRET);
  const deep = leaf => `${'{"a":'.repeat(4500)}${leaf}${'}'.repeat(4500)}`;
  const nested = (depth, leaf = '1') => `{"a":${'['.repeat(depth - 1)}${leaf}${']'.repeat(depth - 1)}}`;
  const overflow = [
    '{"limit": 1e400}', nested(16, '1e400'), nested(17, '1e400'), deep('-1e400'),
    `{"deep":${nested(16)},"limit":1e400}`, `{"limit":1e400,"deep":${nested(16)}}`,
    '{"bad":"\\ud800","limit":1e400}',
  ];
  for (const text of [deep('1'), nested(17), nested(17, '{}'), nested(17, '[]'), ...overflow]) {
    await v.type(v.labelled('额外请求体 extraBody')[0], text);
    await v.click(v.buttons('保存')[0]);
    if (overflow.includes(text)) {
      assert.match(v.text(), /extraBody 含非有限数字/);
      assert.doesNotMatch(v.text(), /嵌套超过/);
    } else {
      assert.match(v.text(), /保存失败：extraBody 嵌套超过 16 层/);
      assert.doesNotMatch(v.text(), /非有限数字/);
    }
    assert.doesNotMatch(v.text(), /stack|调用栈|保存结果未知|Key 已清除/i);
    assert.equal(v.admin.posts().length, 0);
    assert.deepEqual([v.labelled('标识 id').length, v.labelled('额外请求体 extraBody')[0].textContent, v.buttons('保存')[0].attrs.disabled, v.buttons('核对保存结果').length], [1, text, undefined, 0]);
    assert.equal(key.value, SECRET);
    assert.deepEqual([stored[0].configRevision, stored[0].extraBody, stored[0].headers], [3, {}, {}]);
  }
  await v.type(v.labelled('额外请求体 extraBody')[0], nested(16));
  await v.click(v.buttons('保存')[0]);
  assert.equal(v.admin.posts().length, 1);
  const { expectedRevision, apiKeyAction, apiKey, ...config } = v.admin.posts()[0].body;
  assert.equal(normalizeSource(config).problem, undefined);
  assert.deepEqual([config.extraBody, expectedRevision, apiKeyAction, apiKey, key.value], [JSON.parse(nested(16)), 3, 'set', SECRET, '']);
  assert.match(v.text(), /已保存「/);
  assert.equal(v.labelled('标识 id').length, 0);
});

test('extraBody 中可解析的非法字符串交由持有机拒绝', async t => {
  const stored = [entry(1)];
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': stored }, replies: { 'POST /sources': lossyHolder(stored) } } });
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  const text = '{"bad":"\\ud800"}';
  await v.type(v.labelled('额外请求体 extraBody')[0], text);
  await v.click(v.buttons('保存')[0]);
  assert.deepEqual(v.admin.posts().map(({ body }) => body.extraBody), [JSON.parse(text)]);
  assert.match(v.text(), /保存失败：extraBody 含不合法的字符串/);
  assert.equal(v.buttons('核对保存结果').length, 0);
});

test('提交前的非有限数字检查只管 extraBody，headers 里的数字由持有机拒绝，已提交的 Key 须重填', async t => {
  const stored = [entry(1, { configRevision: 3, keySet: true })];
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': stored }, replies: { 'POST /sources': lossyHolder(stored) } } });
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  const text = '{"x-a": 1e400}';
  await v.type(v.labelled('额外请求头 headers')[0], text);
  const key = v.labelled('API Key')[0];
  key.value = SECRET;
  await v.type(key, SECRET);
  await v.click(v.buttons('保存')[0]);
  assert.deepEqual(v.admin.posts().map(({ body }) => [body.apiKeyAction, body.apiKey]), [['set', SECRET]]);
  assert.ok(v.text().includes('保存失败：headers.x-a 须为至多 1024 个字符、不含换行与控制字符的字符串；提交的 API Key 已清除，请重新填写'));
  assert.doesNotMatch(v.text(), /stack|调用栈|非有限数字|保存结果未知/i);
  assert.deepEqual([v.labelled('标识 id').length, v.labelled('额外请求头 headers')[0].textContent, v.buttons('保存')[0].attrs.disabled, v.buttons('核对保存结果').length], [1, text, undefined, 0]);
  assert.deepEqual([stored[0].configRevision, stored[0].extraBody, stored[0].headers], [3, {}, {}]);
  assert.equal(v.labelled('API Key')[0].value, '');
  await v.type(v.labelled('额外请求头 headers')[0], '');
  await v.click(v.buttons('保存')[0]);
  assert.equal(v.admin.posts().length, 1);
  assert.match(v.text(), /上次提交的 API Key 已清除，请重新填写后再保存/);
});

const RETYPED = 'sk-retyped-123456';
async function rejectedKeyDraft(t) {
  const stored = entry(1, { name: '原名', configRevision: 3, keySet: true });
  const save = body => {
    const { apiKey, apiKeyAction, expectedRevision, ...config } = body;
    // fakeAdmin 按引用记录 body，只保留本次发的是哪一次输入。
    if ('apiKey' in body) body.apiKey = apiKey === SECRET ? '首次' : apiKey === RETYPED ? '重填' : '其他';
    const { source, problem } = normalizeSource(config);
    if (problem) return [400, { error: { message: problem } }];
    return Object.assign(stored, source, { configRevision: 4, keySet: apiKeyAction !== 'clear' });
  };
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [stored] }, replies: { 'POST /sources': save } } });
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  await v.type(v.labelled('名称')[0], '');
  const key = v.labelled('API Key')[0];
  key.value = SECRET;
  await v.type(key, SECRET);
  await v.click(v.buttons('保存')[0]);
  assert.ok(key.value === '' && !v.text().includes(SECRET));
  assert.match(v.text(), /保存失败：name .*提交的 API Key 已清除，请重新填写/);
  const writes = () => v.admin.posts().map(({ owner, path, body }) =>
    [owner, path, body.id, body.expectedRevision, body.authMode, body.apiKeyAction, 'apiKey' in body ? body.apiKey : null]);
  const first = ['owner-x', '/sources', 's1', 3, 'default', 'set', '首次'];
  assert.deepEqual(writes(), [first]);
  return { v, stored, writes, first };
}

for (const action of ['keep', 'clear']) test(`换 Key 后连续拒绝 set、${action}：恢复原鉴权仍须重填，留空不发，重填才发 set`, async t => {
  const { v, stored, writes, first } = await rejectedKeyDraft(t);
  if (action === 'keep') await v.pick(v.labelled('鉴权方式')[0], 'none');
  else await v.tick(v.box('清除已配置的 Key')[0], true);
  await v.click(v.buttons('保存')[0]);
  assert.match(v.text(), /保存失败：name /);
  assert.deepEqual([stored.name, stored.configRevision, stored.keySet], ['原名', 3, true]);
  const refused = [first, ['owner-x', '/sources', 's1', 3, action === 'keep' ? 'none' : 'default', action, null]];
  assert.deepEqual(writes(), refused);
  if (action === 'keep') await v.pick(v.labelled('鉴权方式')[0], 'default');
  else await v.tick(v.box('清除已配置的 Key')[0], false);
  await v.type(v.labelled('名称')[0], '修正名');
  await v.click(v.buttons('保存')[0]);
  assert.deepEqual(writes(), refused);
  assert.match(v.text(), /上次提交的 API Key 已清除，请重新填写后再保存/);
  assert.deepEqual([v.labelled('标识 id')[0].attrs.value, v.labelled('名称')[0].attrs.value], ['s1', '修正名']);
  const key = v.labelled('API Key')[0];
  assert.match(key.attrs.placeholder, /请重新填写/);
  assert.ok(key.value === '');
  key.value = RETYPED;
  await v.type(key, key.value);
  await v.click(v.buttons('保存')[0]);
  assert.deepEqual(writes(), [...refused, ['owner-x', '/sources', 's1', 3, 'default', 'set', '重填']]);
  assert.ok(key.value === '' && !v.text().includes(RETYPED));
  assert.equal(stored.name, '修正名');
  assert.equal(v.buttons('保存').length, 0);
});

for (const choice of ['取消重开', '免鉴权', '清除']) test(`换 Key 被拒后${choice}：按明确选择保存并收表`, async t => {
  const { v, stored, writes, first } = await rejectedKeyDraft(t);
  if (choice === '取消重开') {
    await v.click(v.buttons('取消')[0]);
    await v.click(inCard(v, cards(v)[0], '编辑')[0]);
    assert.equal(v.labelled('名称')[0].attrs.value, '原名');
    assert.match(v.labelled('API Key')[0].attrs.placeholder, /留空保留原 Key/);
  } else if (choice === '免鉴权') await v.pick(v.labelled('鉴权方式')[0], 'none');
  else await v.tick(v.box('清除已配置的 Key')[0], true);
  await v.type(v.labelled('名称')[0], '修正名');
  await v.click(v.buttons('保存')[0]);
  assert.deepEqual(writes(), [first, ['owner-x', '/sources', 's1', 3, choice === '免鉴权' ? 'none' : 'default', choice === '清除' ? 'clear' : 'keep', null]]);
  assert.deepEqual([stored.name, stored.keySet, v.buttons('保存').length], ['修正名', choice !== '清除', 0]);
});

test('保存请求序列化失败时尚未发出，保留 Key 和可改草稿，不进入核对', async t => {
  const v = await openSources(t, undefined, { admin: { entries: { 'owner-x': [entry(1)] } } });
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  await v.type(v.labelled('名称')[0], '新名');
  const key = v.labelled('API Key')[0];
  key.value = SECRET;
  await v.type(key, SECRET);
  const stringify = JSON.stringify;
  t.mock.method(JSON, 'stringify', (value, ...args) => {
    if (value?.apiKeyAction) throw new RangeError('序列化失败');
    return stringify(value, ...args);
  });
  await v.click(v.buttons('保存')[0]);
  assert.equal(v.admin.posts().length, 0);
  assert.match(v.text(), /保存请求构造失败，未发出/);
  assert.doesNotMatch(v.text(), /保存结果未知/);
  assert.deepEqual([v.labelled('名称')[0].attrs.value, v.labelled('API Key')[0].value, v.buttons('保存')[0].attrs.disabled, v.buttons('核对保存结果').length], ['新名', SECRET, undefined, 0]);
});

test('删除在途：确认与进度留在原处，取消与删除都锁着、重复点只发一次，这一条不能编辑；结果不明先核对原持有机', async t => {
  const reply = deferred();
  let readFail = false;
  const v = await openSources(t, undefined, { admin: { replies: {
    'POST /sources/delete': () => reply.promise,
    'GET /sources': (body, owner) => { if (readFail) throw new Error('读超时'); return { sources: owner === 'owner-y' ? [entry(4, { owner: 'owner-y', name: 'D 克劳德' })] : [] }; } } } });
  await v.click(inCard(v, cards(v)[3], '删除')[0]);
  await v.click(inCard(v, cards(v)[3], '删除这条来源')[0]);
  const bar = v.page.all(n => n.attrs?.class === 'line bar', cards(v)[3])[0];
  assert.deepEqual(bar.children.map(button => [button.textContent, button.attrs.disabled]), [['取消', ''], ['删除中…', '']]);
  await v.click(inCard(v, cards(v)[3], '取消')[0]);
  await v.click(inCard(v, cards(v)[3], '删除中…')[0]);
  await v.click(inCard(v, cards(v)[3], '编辑')[0]);
  assert.equal(v.admin.posts().length, 1);
  assert.equal(inCard(v, cards(v)[3], '删除中…').length, 1, '确认没被收起');
  assert.equal(v.labelled('标识 id').length, 0, '没打开编辑');
  reply.reject(new Error('连接中断'));
  await flush();
  const pendingText = () => v.classes('card unsettled')[0]?.textContent ?? '';
  assert.ok(pendingText().includes('D 克劳德（s4 · rig）') && pendingText().includes('删除结果未知：连接中断。先核对 rig 上还有没有这条来源，确认前不能再删'));
  assert.deepEqual([inCard(v, cards(v)[3], '删除').length, inCard(v, cards(v)[3], '删除这条来源').length, inCard(v, cards(v)[3], '核对删除结果').length, v.buttons('核对删除结果').length], [0, 0, 0, 1], '只在一处显示');
  v.admin.calls.length = 0;
  readFail = true;
  await v.click(v.buttons('核对删除结果')[0]);
  assert.deepEqual(v.admin.calls.map(call => [call.method, call.path, call.owner]), [['GET', '/sources', 'owner-y']]);
  assert.ok(pendingText().includes('核对失败：读不到 rig 的配置（读超时），删除结果仍未知，可以再核对'));
  readFail = false;
  await v.click(v.buttons('核对删除结果')[0]);
  assert.ok(pendingText().includes('核对结果：rig 上「D 克劳德」（s4，配置第 1 版）的配置仍在，删除未完成'));
  assert.ok(!v.text().includes('没有生效'));
  assert.deepEqual([v.buttons('再次删除…').length, inCard(v, cards(v)[3], '删除').length], [1, 0], '再删只在待核对处、要显式确认');
  assert.deepEqual(v.admin.posts(), [], '核对只读，没有重发删除');
});

test('删除结果不明（5xx）后核对到已没有这条：记为已删除并重读', async t => {
  const v = await openSources(t, undefined, { admin: { replies: { 'POST /sources/delete': () => [500, { error: { message: '写盘失败' } }], 'GET /sources': () => ({ sources: [] }) } } });
  await v.click(inCard(v, cards(v)[0], '删除')[0]);
  await v.click(inCard(v, cards(v)[0], '删除这条来源')[0]);
  assert.ok(v.classes('card unsettled')[0].textContent.includes('删除结果未知：写盘失败'));
  const before = statusCount(v);
  await v.click(v.buttons('核对删除结果')[0]);
  assert.ok(v.text().includes('核对结果：Mac 上已没有「A 聊天」'));
  assert.equal(statusCount(v), before + 1, '确认删了才重读 status');
});

test('待核对的删除不依赖总览：目录里这条消失了仍按原持有机与来源列出，只读核对原机实际配置，不据目录消失断言删除成功', async t => {
  const v = await openSources(t, undefined, { admin: { replies: { 'POST /sources/delete': () => { throw new Error('连接中断'); }, 'GET /sources': (body, owner) => ({ sources: owner === 'owner-y' ? [entry(4, { owner: 'owner-y', name: 'D 克劳德' })] : [] }) } } });
  await v.click(inCard(v, cards(v)[3], '删除')[0]);
  await v.click(inCard(v, cards(v)[3], '删除这条来源')[0]);
  v.nodes[0].sources = SOURCES.filter(source => source.id !== 's4');   // 锚点的目录里这条没了
  await v.click(v.buttons('刷新')[0]);
  assert.ok(!cards(v).some(card => card.textContent.includes('D 克劳德')));
  assert.ok(v.classes('card unsettled')[0].textContent.includes('D 克劳德（s4 · rig）'), '仍列着，没当成删掉了');
  assert.ok(!v.text().includes('已删除'));
  v.admin.calls.length = 0;
  await v.click(v.buttons('核对删除结果')[0]);
  assert.deepEqual(v.admin.calls.map(call => [call.method, call.path, call.owner]), [['GET', '/sources', 'owner-y']]);
  assert.ok(v.classes('card unsettled')[0].textContent.includes('核对结果：rig 上「D 克劳德」（s4，配置第 1 版）的配置仍在，删除未完成'), '以原机实际配置为准，目录没了入口仍在');
});

// 两台机器上各有一条 id 为 s1 的来源：Mac 的与 rig 的。
const TWINS = [src(1, { name: 'A 聊天' }), src(1, { ...rig, offline: false, recordId: leafId(31), name: 'rig 同名' })];
const twinsAdmin = replies => ({ admin: { entries: { 'owner-x': [entry(1)], 'owner-y': [entry(1, { owner: 'owner-y', name: 'rig 同名' })] }, replies } });
const cardOf = (v, name) => { const card = cards(v).find(each => each.textContent.startsWith(name)); assert.ok(card, name); return card; };

test('同一持有机上同一来源的保存与删除互斥：编辑中开始删除，表单冻结、不能保存，删除的回包不清之后的草稿；正在保存的不能删；别机同名的不受影响', async t => {
  const deleted = deferred(), saved = deferred();
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: TWINS }), Y], twinsAdmin({ 'POST /sources/delete': () => deleted.promise, 'POST /sources': () => saved.promise }));
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '编辑')[0]);
  await v.type(v.labelled('名称')[0], '改了一半');
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  assert.deepEqual([v.buttons('保存')[0].attrs.disabled, v.labelled('名称')[0].attrs.disabled, v.labelled('API Key')[0].attrs.disabled], ['', '', '']);
  await v.click(v.buttons('保存')[0]);
  await v.type(v.labelled('名称')[0], '删除途中又改');
  assert.equal(v.admin.posts().filter(call => call.path === '/sources').length, 0, '删除在途时不能保存这一条');
  deleted.reject(new Error('连接中断'));   // 删除结果不明：仍冻结
  await flush();
  await v.click(v.buttons('保存')[0]);
  assert.equal(v.admin.posts().filter(call => call.path === '/sources').length, 0);
  assert.equal(v.buttons('保存')[0].attrs.disabled, '');
  // 同一持有机上用同一 id 新建也不行（删除还没结案）。
  await v.click(v.buttons('取消')[0]);
  await v.click(v.buttons('新建 Source')[0]);
  await v.type(v.labelled('标识 id')[0], 's1');
  await v.type(v.labelled('名称')[0], '同 id 新建');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://n.example.com/v1');
  await v.click(v.buttons('新建来源')[0]);
  assert.ok(v.text().includes('Mac 上「s1」的删除还没结案，先等删除完成或核对删除结果'));
  assert.equal(v.admin.posts().filter(call => call.path === '/sources').length, 0);
  // 别机的同名来源照常：可以编辑、保存。
  await v.click(v.buttons('取消')[0]);
  await v.click(inCard(v, cardOf(v, 'rig 同名'), '编辑')[0]);
  assert.ok(v.text().includes('编辑 s1') && v.text().includes('写入目标持有机：rig'));
  assert.equal(v.buttons('保存')[0].attrs.disabled, undefined, 'rig 的 s1 没被 Mac 的删除锁住');
  await v.type(v.labelled('名称')[0], 'rig 改名');
  await v.click(v.buttons('保存')[0]);
  assert.deepEqual(v.admin.posts().filter(call => call.path === '/sources').map(call => [call.owner, call.body.id]), [['owner-y', 's1']]);
  // 反方向：rig 的 s1 正在保存，它的「删除」锁着；Mac 的 s1（删除待核对）不受这次保存影响。
  assert.equal(inCard(v, cardOf(v, 'rig 同名'), '删除')[0].attrs.disabled, '');
  await v.click(inCard(v, cardOf(v, 'rig 同名'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'rig 同名'), '删除这条来源')[0]);
  assert.equal(v.admin.posts().filter(call => call.path === '/sources/delete').length, 1, '正在保存的这一条不能删');
  saved.resolve({ ...entry(1, { owner: 'owner-y', name: 'rig 改名' }), configRevision: 2 });
  await flush();
  assert.ok(v.text().includes('已保存「rig 改名」到 rig'));
});

test('编辑读取在途时开始删除同一条：读回后不挂上表单；删除成功只收起删除前打开的那张', async t => {
  const read = deferred(), deleted = deferred();
  let hold = false;
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: TWINS }), Y], twinsAdmin({
    'GET /sources': (body, owner) => (hold ? read.promise : { sources: owner === 'owner-y' ? [entry(1, { owner: 'owner-y', name: 'rig 同名' })] : [entry(1)] }), 'POST /sources/delete': () => deleted.promise }));
  hold = true;
  const late = v.click(inCard(v, cardOf(v, 'A 聊天'), '编辑')[0]);
  hold = false;
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  read.resolve({ sources: [entry(1)] });
  await late;
  await flush();
  assert.equal(v.labelled('标识 id').length, 0, '迟到的编辑读取没有挂上正在删除的那条');
  await v.click(inCard(v, cardOf(v, 'rig 同名'), '编辑')[0]);
  await v.type(v.labelled('名称')[0], 'rig 新草稿');
  deleted.resolve({ id: 's1', deleted: true });
  await flush();
  assert.ok(v.text().includes('已删除「A 聊天」（Mac）'));
  assert.ok(v.text().includes('编辑 s1') && v.text().includes('写入目标持有机：rig'), 'Mac 的删除回包不收起 rig 同名来源的表单');
  await v.click(v.buttons('保存')[0]);
  assert.equal(v.admin.posts().at(-1).body.name, 'rig 新草稿');
});

test('删除先完成、标记已清，此前发出的编辑读取晚到也不挂回表单；别机同名来源与之后新发的读取照常', async t => {
  const read = deferred();
  let hold = false;
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: TWINS }), Y], twinsAdmin({
    'GET /sources': (body, owner) => (hold ? read.promise : { sources: owner === 'owner-y' ? [entry(1, { owner: 'owner-y', name: 'rig 同名' })] : [entry(1)] }) }));
  hold = true;
  const late = v.click(inCard(v, cardOf(v, 'A 聊天'), '编辑')[0]);
  hold = false;
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  assert.ok(v.text().includes('已删除「A 聊天」（Mac）'), '删除先完成');
  assert.equal(v.classes('card unsettled').length, 0, '删除标记已清');
  read.resolve({ sources: [entry(1)] });
  await late;
  await flush();
  assert.equal(v.labelled('标识 id').length, 0, '旧的编辑读取没有挂回已删除的那条');
  await v.click(inCard(v, cardOf(v, 'rig 同名'), '编辑')[0]);
  assert.ok(v.text().includes('编辑 s1') && v.text().includes('写入目标持有机：rig'), '别机同名、之后新发的读取照常挂上');
});

// 待核对冲突：Mac 上保存结果不明，核对到 Mac 已是别人写的第 4 版；之后锚点是 rig，测试给了 rigStatus.fn 后它的 status 由它控制，给了 rigStatus.mac 后 Mac（核对查的原节点）的由它控制。
async function conflicted(t, rigStatus) {
  const x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), y = mutable('y', 'rig', { version: [3, 'owner-x'], refreshedAt: NOW - 30_000 });
  let moved = false;
  const v = await open(t, [x, y], { answers: {
    x: { save: () => { moved = true; unknownSave(); }, status: () => (rigStatus.mac ? rigStatus.mac() : { ...statusOf(x), ...(moved ? { version: { generation: 4, editor: 'owner-q' } } : {}) }) },
    y: { status: () => (rigStatus.fn ? rigStatus.fn() : statusOf(y)) } } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  publish(v, x, [4, 'owner-q'], { other: { tiers: free([[2, 'm9']]) } });
  await flush();
  await v.click(v.buttons('核对保存结果')[0]);
  assert.ok(v.text().includes('不是这次提交写下的那一版'));
  return v;
}

for (const reload of [true, false]) test(`${reload ? '放弃并重载' : '普通核对'}遇到同版无效快照：重画后仍保稿锁定，修复后可手动重试`, async t => {
  const x = { ...X }, y = { ...Y };
  const v = await open(t, [x, y], { answers: { x: { save: unknownSave } } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  const version = [4, 'owner-x'], ours = { mine: GROUPS.g };
  publish(v, x, version, ours);
  publish(v, y, version, ours);
  if (reload) {
    await v.click(v.buttons('核对保存结果')[0]);
    await v.type(v.labelled('组名')[0], 'newer');
  }
  const target = reload ? y : x, action = reload ? '放弃修改并重新加载' : '核对保存结果';
  const entry = entryOf(target);
  entry.spec.groups = { g: {} };
  v.log.feed({ type: 'MODIFIED', entry });
  await v.click(v.buttons(action)[0]);
  await v.click(v.buttons('刷新')[0]);
  assert.match(v.text(), reload ? /没有重新加载.*快照无效.*重试/ : /核对.*快照无效.*再核对/);
  assert.doesNotMatch(v.text(), /已保存|没有生效|不是这次提交写下/);
  assert.equal(v.labelled('组名')[0].attrs.value, reload ? 'newer' : 'mine');
  assert.match(v.text(), /有尚未保存的修改/);
  assert.deepEqual(footBar(v).children.map(button => button.attrs.disabled), ['', '']);
  assert.equal(v.buttons('核对保存结果')[0].attrs.disabled, undefined);
  assert.deepEqual(v.buttons('放弃修改并重新加载').map(button => button.attrs.disabled), reload ? [undefined] : []);
  const reads = reload ? ['rec-x', 'rec-y', 'rec-x', 'rec-y', 'rec-y'] : ['rec-x', 'rec-y', 'rec-x', 'rec-y'];
  assert.deepEqual(v.log.queries.map(q => q.ref.id), reads);
  assert.equal(v.log.calls.length, 1);
  publish(v, target, version, ours);
  await v.click(v.buttons(action)[0]);
  assert.deepEqual(v.log.queries.slice(reads.length).map(q => [q.ref.id, q.operation]), [[entry.id, 'status']]);
  assert.equal(v.log.calls.length, 1);
  assert.equal(v.labelled('组名')[0].attrs.value, 'mine');
  if (reload) {
    assert.doesNotMatch(v.text(), /有尚未保存的修改|没有重新加载/);
    assert.equal(v.buttons('核对保存结果').length, 0);
    await v.type(v.labelled('组名')[0], 'again');
    await v.click(v.buttons('保存策略')[0]);
    assert.deepEqual([v.log.calls.length, lastSave(v.log).input.base], [2, versionOf(y)]);
  } else {
    assert.match(v.text(), /已应用第 4 版.*尚未确认写入磁盘/);
    assert.equal(v.buttons('放弃修改并重新加载')[0].attrs.disabled, undefined);
    assert.equal(v.buttons('保存策略')[0].attrs.disabled, '');
  }
});

test('待核对冲突时放弃并重载，但这次 status 的版本缺快照：不清稿、不丢核对入口，提示可重试；快照到了再重载才替换', async t => {
  const rigStatus = {};
  const v = await conflicted(t, rigStatus);
  rigStatus.fn = () => ({ ...statusOf(v.nodes[1]), version: { generation: 5, editor: 'owner-q' } });   // rig 已是第 5 版，本页还没有这一版的记录
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.ok(v.text().includes('没有重新加载：锚点已应用的第 5 版还没同步到本页，草稿留着，可以重试'));
  assert.equal(v.labelled('组名')[0].attrs.value, 'mine', '不清稿');
  assert.deepEqual([v.buttons('核对保存结果').length, v.buttons('放弃修改并重新加载').length], [1, 1], '核对与重载入口都在');
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, '');
  rigStatus.fn = null;
  publish(v, v.nodes[1], [5, 'owner-q'], { other: { tiers: free([[2, 'm9']]) } });
  await flush();
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'other');
  assert.equal(v.buttons('核对保存结果').length, 0);
  v.log.calls.length = 0;
  await v.type(v.labelled('组名')[0], 'other2');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(lastSave(v.log).input.base, { generation: 5, editor: 'owner-q' }, '草稿、base 与未决一并换成这次读到的那一版');
});

test('重载途中又改了草稿：回包不覆盖新修改，核对入口留着，提示可重试', async t => {
  const reply = deferred(), rigStatus = {};
  const v = await conflicted(t, rigStatus);
  rigStatus.fn = () => reply.promise;
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  await v.type(v.labelled('组名')[0], 'newer');
  reply.resolve(statusOf(v.nodes[1]));
  await flush();
  assert.ok(v.text().includes('没有重新加载：这期间草稿又有新的修改，草稿留着，可以重试'));
  assert.equal(v.labelled('组名')[0].attrs.value, 'newer', '新修改没被旧回包覆盖');
  assert.deepEqual([v.buttons('核对保存结果').length, v.buttons('保存策略')[0].attrs.disabled], [1, '']);
  assert.ok(v.text().includes('有尚未保存的修改'));
});

for (const [receipt, cases] of [
  ['成功', ['旧读先回', '旧读后回', '旧读失败', '新读失败', '目录滞后', '目录追平', '同期重载去重']],
  ['冲突', ['旧读先回', '旧读后回']],
  ['部分生效但写盘失败', ['旧读先回', '旧读后回']],
  ['结果未知', ['首次核对前']],
]) for (const scenario of cases) test(`保存期间刷新，保存${receipt}（${scenario}）`, async t => {
  const spec = { 'old-three': GROUPS.g }, x = { ...X, spec }, y = { ...Y, spec };
  const save = deferred(), old = deferred(), fresh = deferred(), answers = { save: () => save.promise };
  const v = await open(t, [x, y], { answers: { x: answers } });
  const click = label => v.click(v.buttons(label)[0]);
  const reads = () => v.log.queries.map(q => [q.ref.id, q.operation]);
  const mac = ['rec-x', 'status'], version = { generation: 4, editor: 'owner-x' };
  const conflict = receipt === '冲突', partial = receipt === '部分生效但写盘失败';
  const draft = receipt === '成功' || partial ? 'saved-four' : 'my-draft';
  const name = conflict ? 'other-four' : 'saved-four';
  const check = (group, dirty, note) => {
    assert.equal(v.labelled('组名')[0].attrs.value, group);
    assert.equal(v.text().includes('有尚未保存的修改'), dirty);
    assert.match(v.text(), note);
    assert.equal(v.log.calls.length, 1);
  };
  await v.type(v.labelled('组名')[0], draft);
  await click('保存策略');
  assert.deepEqual(reads(), [mac]);
  assert.deepEqual([lastSave(v.log).ref.id, lastSave(v.log).input.base], ['rec-x', versionOf(X)]);
  const previous = statusOf({ ...x, leaves: [] });
  answers.status = () => old.promise;
  await click('刷新');
  assert.deepEqual(reads(), [mac, mac]);
  assert.equal(v.buttons('保存中…').length, 1);
  const groups = { [name]: GROUPS.g };
  if (scenario !== '目录滞后') publish(v, x, [4, 'owner-x'], groups);
  if (scenario === '目录追平') publish(v, y, [4, 'owner-x'], groups);
  if (receipt === '结果未知') {
    save.reject(refused('timeout', '等不到回答', 'unknown'));
    await flush();
    old.resolve(previous);
    await flush();
    check(draft, true, /保存结果未知/);
    assert.deepEqual(footBar(v).children.map(b => b.attrs.disabled), ['', '']);
    assert.equal(v.buttons('核对保存结果')[0].attrs.disabled, undefined);
    assert.doesNotMatch(v.text(), /重新加载/);
    assert.deepEqual(reads(), [mac, mac]);
    return;
  }
  if (conflict) save.reject(refused('conflict', '策略已变'));
  else if (partial) save.reject(refused('write_failed', '新策略 4 已在本机内存生效，但policy.json 没写下（磁盘已满），重启后会退回旧策略', 'some'));
  else save.resolve({ version });
  await flush();
  const note = conflict ? /策略已被别处更新/ : /已保存，新版本是第 4 版/;
  if (partial) {
    check(draft, true, /保存失败：新策略 4 已在本机内存生效，但policy\.json 没写下（磁盘已满），重启后会退回旧策略/);
    assert.doesNotMatch(v.text(), /已保存，新版本|保存结果未知|核对保存结果/);
    assert.equal(v.buttons('放弃修改')[0].attrs.disabled, undefined);
    await click('放弃修改');
  }
  const checkBeforeReload = () => partial ? check('old-three', false, /锚点：Mac/) : check(draft, conflict, note);
  checkBeforeReload();
  assert.deepEqual(reads(), [mac, mac]);
  answers.status = () => fresh.promise;
  await click(conflict ? '放弃修改并重新加载' : '重新加载');
  assert.deepEqual(reads(), [mac, mac, mac], '一次重载即新查 Mac');
  const oldFirst = scenario === '旧读先回' || scenario === '同期重载去重';
  if (oldFirst) {
    old.resolve(previous);
    await flush();
    checkBeforeReload();
  }
  if (scenario === '同期重载去重') {
    await click('重新加载');
    assert.deepEqual(reads(), [mac, mac, mac], '旧读清理后，同期重载仍复用新读');
  }
  if (scenario === '新读失败') {
    v.host.down.add('y');
    fresh.reject(new Error('没连上'));
  } else fresh.resolve({ ...statusOf(x), version });
  await flush();
  if (partial && !oldFirst) check(name, false, /锚点：Mac/);
  if (scenario === '旧读失败') old.reject(new Error('旧连接超时'));
  else if (!oldFirst) old.resolve(previous);
  await flush();
  const expected = [mac, mac, mac];
  if (scenario === '新读失败') {
    check(name, false, /没有重新加载：连不上节点/);
    expected.push(['rec-y', 'status']);
  } else if (scenario === '目录滞后') check(name, false, /没有重新加载：锚点已应用的第 4 版还没同步到本页/);
  else {
    check(name, false, /锚点：Mac/);
    assert.doesNotMatch(v.text(), /没有重新加载|策略已被别处更新|已保存，新版本|锚点上没有物理模型服务|旧连接超时/);
  }
  assert.deepEqual(reads(), expected);
  await v.type(v.labelled('组名')[0], 'base-probe');
  if (partial) assert.equal(v.log.calls.length, 1);
  if (scenario === '新读失败') {
    // 先编辑再重连，避免重连自动载入快照掩盖基线回退。
    delete answers.status;
    await click('重试连接');
    expected.push(mac);
  }
  delete answers.save;
  await click('保存策略');
  assert.deepEqual(reads(), expected);
  const probe = lastSave(v.log);
  assert.deepEqual([v.log.calls.length, probe.ref.id, probe.input.base, Object.keys(probe.input.groups)], [2, 'rec-x', version, ['base-probe']]);
});

for (const pending of [true, false]) for (const order of ['旧读先回', '旧读后回', '旧读迟到失败', '新读失败']) test(
  `${pending ? '超时后再次核对' : '保存明确冲突'}，显式重载不复用作废的查询（${order}）`, async t => {
  const x = { ...X }, answers = { save: pending ? unknownSave : () => { throw refused('conflict', '本机的策略已经变了'); } };
  const v = await open(t, [x], { answers: { x: answers } });
  const click = label => v.click(v.buttons(label)[0]);
  const reload = () => click('放弃修改并重新加载');
  if (pending) {
    await v.type(v.labelled('组名')[0], 'mine');
    await click('保存策略');
    await v.type(v.labelled('组名')[0], 'manual');
    publish(v, x, [4, 'owner-x'], { mine: GROUPS.g });
    await flush();
    await click('核对保存结果');
    assert.match(v.text(), /Mac 已应用第 4 版.*尚未确认写入磁盘/);
  }
  const old = deferred(), fresh = deferred(), previous = statusOf({ ...x, leaves: [] });
  const before = v.log.queries.length;
  answers.status = () => old.promise;
  await click(pending ? '放弃修改并重新加载' : '重新加载');
  delete answers.status;
  if (!pending) await v.type(v.labelled('组名')[0], 'manual');
  await click(pending ? '核对保存结果' : '保存策略');
  const note = pending ? /Mac 已应用第 4 版.*尚未确认写入磁盘/ : /策略已被别处更新/;
  const checkDraft = message => {
    assert.match(v.text(), message);
    assert.match(v.text(), /有尚未保存的修改/);
    assert.equal(v.labelled('组名')[0].attrs.value, 'manual');
    assert.equal(v.buttons('核对保存结果').length, pending ? 1 : 0);
    assert.deepEqual(footBar(v).children.map(b => b.attrs.disabled), pending ? ['', ''] : [undefined, undefined]);
    assert.equal(v.log.calls.length, 1);
  };
  checkDraft(note);
  if (order !== '新读失败') publish(v, x, [5, 'owner-q'], theirs);
  answers.status = () => fresh.promise;
  await reload();
  const checkReads = () => assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]),
    Array(pending ? 3 : 2).fill(['rec-x', 'status']), '旧读未结束就发新查询，同期重载仍复用');
  checkReads();
  if (order === '旧读先回') {
    old.resolve(previous);
    await flush();
    checkDraft(note);
    await reload();
    checkReads();
  }
  if (order === '新读失败') {
    fresh.reject(new Error('没连上'));
    await flush();
    old.resolve(previous);
    await flush();
    checkDraft(/没有重新加载：连不上节点/);
    assert.equal(v.buttons('放弃修改并重新加载')[0].attrs.disabled, undefined);
    checkReads();
    return;
  }
  fresh.resolve(statusOf(x));
  await flush();
  assert.equal(v.labelled('组名')[0].attrs.value, 'other');
  if (order === '旧读后回') old.resolve(previous);
  if (order === '旧读迟到失败') old.reject(new Error('旧连接超时'));
  await flush();
  assert.doesNotMatch(v.text(), /核对保存结果|策略已被别处更新|没有重新加载|有尚未保存的修改/);
  assert.equal(v.log.calls.length, 1);
  await v.type(v.labelled('组名')[0], 'again');
  delete answers.save;
  await click('保存策略');
  checkReads();
  assert.doesNotMatch(v.text(), /还没有物理模型服务/, '保存后重绘仍显示新查询的叶子表');
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base], [2, 'rec-x', versionOf(x)]);
});

for (const order of ['旧重载先回', '核对先结束']) test(`冲突下先点放弃修改并重新加载、再点核对保存结果（${order}）：核对一开始旧重载就作废，不清草稿、base、核对入口，也不盖掉核对的提示；之后正常重载仍可用`, async t => {
  const conflictNote = '核对结果：Mac 已是第 4 版，不是这次提交写下的那一版';
  {
    const rigStatus = {}, reloadReply = deferred(), verifyReply = deferred();
    const v = await conflicted(t, rigStatus);
    rigStatus.fn = () => reloadReply.promise;
    await v.click(v.buttons('放弃修改并重新加载')[0]);
    const verifying = statusOf(v.nodes[0]);
    rigStatus.mac = () => (order === '旧重载先回' ? verifyReply.promise : verifying);
    await v.click(v.buttons('核对保存结果')[0]);
    if (order === '旧重载先回') {
      reloadReply.resolve(statusOf(v.nodes[1]));   // rig 第 3 版、快照齐全：旧重载若生效就会换掉草稿
      await flush();
      assert.equal(v.buttons('核对中…').length, 1, `${order}：核对还在进行`);
      verifyReply.resolve(verifying);
    } else {
      assert.ok(v.text().includes(conflictNote), `${order}：核对先结束，仍冲突`);
      reloadReply.resolve(statusOf(v.nodes[1]));
    }
    await flush();
    assert.ok(v.text().includes(conflictNote), `${order}：提示是核对的结果`);
    assert.ok(!v.text().includes('没有重新加载'), `${order}：旧重载没盖掉提示`);
    assert.equal(v.labelled('组名')[0].attrs.value, 'mine', `${order}：草稿留着`);
    assert.deepEqual([v.buttons('核对保存结果').length, v.buttons('保存策略')[0].attrs.disabled], [1, ''], `${order}：核对入口与未决留着`);
    rigStatus.fn = null;
    rigStatus.mac = null;
    publish(v, v.nodes[1], [4, 'owner-q'], { other: { tiers: free([[2, 'm9']]) } });   // rig 同步到核对到的那一版
    await flush();
    await v.click(v.buttons('放弃修改并重新加载')[0]);
    assert.equal(v.labelled('组名')[0].attrs.value, 'other', `${order}：正常重新发起的重载照常替换`);
    assert.equal(v.buttons('核对保存结果').length, 0);
    v.log.calls.length = 0;
    await v.type(v.labelled('组名')[0], 'g2');
    await v.click(v.buttons('保存策略')[0]);
    assert.deepEqual(lastSave(v.log).input.base, { generation: 4, editor: 'owner-q' }, `${order}：base 换成正常重载读到的那一版`);
  }
});

for (const order of ['保存先被拒', '旧重载先回']) test(`冲突后点放弃修改并重新加载（status 挂起），再次保存（${order}）：保存一开始旧重载就作废，不换草稿、不推进 base、不清未保存与拒绝提示；之后显式重载照常`, async t => {
  const x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] });
  const saves = [() => { throw refused('conflict', '本机的策略已经变了'); }, () => saveReply.promise, () => { throw refused('conflict', '本机的策略已经变了'); }];
  const statusReply = deferred(), saveReply = deferred();
  let hold = false;
  const v = await open(t, [x], { answers: { x: { save: () => saves.shift()(), status: () => (hold ? statusReply.promise : statusOf(x)) } } });
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  assert.ok(v.text().includes('策略已被别处更新'));
  publish(v, x, [4, 'owner-y'], { other: { tiers: free([[2, 'm9']]) } });
  await flush();
  hold = true;
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  hold = false;
  await v.click(v.buttons('保存策略')[0]);
  assert.equal(v.buttons('保存中…').length, 1, '再次保存照常发出');
  if (order === '保存先被拒') {
    saveReply.reject(refused('invalid_input', '组名不合规'));
    await flush();
    statusReply.resolve(statusOf(x));   // 第 4 版 other、快照齐全：旧重载若生效就会换掉草稿
  } else {
    statusReply.resolve(statusOf(x));
    await flush();
    assert.equal(v.buttons('保存中…').length, 1, `${order}：保存仍在途`);
    assert.equal(v.labelled('组名')[0].attrs.value, 'mine', `${order}：保存在途时旧回包不换草稿`);
    assert.ok(!v.text().includes('没有重新加载'), `${order}：保存在途时旧回包不写提示`);
    saveReply.reject(refused('invalid_input', '组名不合规'));
  }
  await flush();
  assert.equal(v.labelled('组名')[0].attrs.value, 'mine', `${order}：草稿仍是 mine`);
  assert.ok(v.text().includes('有尚未保存的修改'), `${order}：仍有未保存的修改`);
  assert.ok(v.text().includes('保存失败：组名不合规'), `${order}：第二笔的拒绝原因可见`);
  assert.ok(!v.text().includes('没有重新加载'), `${order}：旧重载没盖掉提示`);
  assert.equal(v.log.calls.length, 2, `${order}：重载没有额外写入`);
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(lastSave(v.log).input.base, { generation: 3, editor: 'owner-x' }, `${order}：之后显式保存仍带原第 3 版 base`);
  assert.equal(v.log.calls.length, 3);
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'other', `${order}：之后显式发起的重载照常替换`);
  assert.ok(!v.text().includes('有尚未保存的修改'));
  assert.equal(v.log.calls.length, 3, `${order}：重载零写入`);
});

test('重新加载等 Mac 期间编辑并保存，Mac 的 status 超时后重载转向 rig；Mac 的保存先成功回第 4 版，rig 随后回第 3 版：换锚点也不回退刚保存的草稿与 base，零额外写入', async t => {
  const x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), y = mutable('y', 'rig', { version: [3, 'owner-x'], refreshedAt: NOW - 30_000 });
  const macStatus = deferred(), rigStatus = deferred(), saveReply = deferred();
  let hold = false;
  const v = await open(t, [x, y], { answers: {
    x: { status: () => (hold ? macStatus.promise : statusOf(x)), save: () => saveReply.promise },
    y: { status: () => (hold ? rigStatus.promise : statusOf(y)) } } });
  hold = true;
  await v.click(v.buttons('重新加载')[0]);
  await v.type(v.labelled('组名')[0], 'mine');
  await v.click(v.buttons('保存策略')[0]);
  macStatus.reject(refused('timeout', '等不到回答', 'unknown'));
  await flush();
  assert.equal(v.log.queries.at(-1).ref.id, 'rec-y', '重载转向 rig');
  saveReply.resolve({ version: { generation: 4, editor: 'owner-x' } });
  await flush();
  assert.ok(v.text().includes('已保存，新版本是第 4 版'));
  rigStatus.resolve(statusOf(y));   // rig 第 3 版、快照齐全：旧重载若生效就会回退到 g 与第 3 版
  await flush();
  hold = false;
  await v.click(v.buttons('刷新')[0]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'mine', '重绘后仍是刚保存的 mine');
  assert.ok(v.text().includes('已保存，新版本是第 4 版'), '成功提示还在');
  assert.ok(!v.text().includes('有尚未保存的修改'));
  assert.equal(v.log.calls.length, 1, '旧重载零额外写入');
  await v.type(v.labelled('组名')[0], 'mine2');
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(lastSave(v.log).input.base, { generation: 4, editor: 'owner-x' }, '之后显式保存带第 4 版完整 base');
  assert.equal(v.log.calls.length, 2);
});

// #1：编辑 A 时点了编辑 B（读取在途），接着保存 A；保存一开始 B 的读取就作废，不论它先回还是保存先结束，都不挂 B、不清这次保存的提示与草稿。
for (const order of ['编辑读取先回', '保存先结束']) for (const outcome of ['成功', '失败']) test(`保存一开始就作废此前的编辑读取（${order}，保存${outcome}）：不挂回表单、不清提示与草稿；之后新发的编辑照常`, async t => {
  const slowRead = deferred(), slowSave = deferred();
  let hold = false;
  const v = await openSources(t, undefined, { admin: { replies: {
    'GET /sources': () => (hold ? slowRead.promise : { sources: [entry(1), entry(2)] }), 'POST /sources': () => slowSave.promise } } });
  await v.click(inCard(v, cards(v)[0], '编辑')[0]);
  await v.type(v.labelled('名称')[0], 'A 草稿');
  hold = true;
  const late = v.click(inCard(v, cards(v)[1], '编辑')[0]);
  hold = false;
  await v.click(v.buttons('保存')[0]);
  const finish = async () => { slowSave.resolve(outcome === '成功' ? { ...entry(1, { name: 'A 草稿' }), configRevision: 4 } : [400, { error: { message: '名称不合规' } }]); await flush(); };
  const answer = async () => { slowRead.resolve({ sources: [entry(1), entry(2)] }); await late; await flush(); };
  if (order === '编辑读取先回') { await answer(); await finish(); } else { await finish(); await answer(); }
  if (outcome === '成功') {
    assert.ok(v.text().includes('已保存「A 草稿」到 Mac（配置第 4 版）'), `${order}：成功提示还在`);
    assert.equal(v.labelled('标识 id').length, 0, `${order}：旧读取没把 B 挂上来`);
  } else {
    assert.ok(v.text().includes('保存失败：名称不合规'), `${order}：失败提示还在`);
    assert.deepEqual([v.labelled('标识 id')[0].attrs.value, v.labelled('名称')[0].attrs.value], ['s1', 'A 草稿'], `${order}：A 的草稿没被 B 换掉`);
  }
  await v.click(inCard(v, cards(v)[1], '编辑')[0]);
  assert.equal(v.labelled('标识 id')[0].attrs.value, 's2', '保存后新发的编辑照常挂上');
});

// #2：持有机先撤目录记录、再删本地配置；核对到配置仍在只说「删除未完成」，入口按持有机 + id 留在待核对处，目录没了也能核对、显式确认再删；别机同 id 的不受影响。
test('删除未完成：配置仍在时入口留着、显示当前目标，再删要显式确认且只发原持有机的这一条；再删失败仍可核对，确认没有了才结案；未结案前同机同 id 不能保存', async t => {
  let reply = () => { throw new Error('连接中断'); }, onRig = [entry(1, { owner: 'owner-y', name: 'rig 现名' })];
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: TWINS }), Y], { admin: { entries: { 'owner-x': [entry(1)] }, replies: {
    'POST /sources/delete': () => reply(), 'GET /sources': (body, owner) => ({ sources: owner === 'owner-y' ? onRig : [entry(1)] }) } } });
  await v.click(inCard(v, cardOf(v, 'rig 同名'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'rig 同名'), '删除这条来源')[0]);
  v.nodes[0].sources = [TWINS[0]];   // 持有机已先撤下目录记录
  await v.click(v.buttons('刷新')[0]);
  const panel = () => v.classes('card unsettled')[0]?.textContent ?? '';
  await v.click(v.buttons('核对删除结果')[0]);
  assert.ok(panel().includes('rig 现名（s1 · rig）') && panel().includes('核对结果：rig 上「rig 现名」（s1，配置第 1 版）的配置仍在，删除未完成'), '显示当前目标，只说删除未完成');
  assert.ok(!v.text().includes('没有生效'));
  // 未结案：同一持有机上同 id 不能新建；别机（Mac）的 s1 照常编辑。
  await v.pick(v.labelled('目标持有机')[0], 'owner-y');
  await v.click(v.buttons('新建 Source')[0]);
  await v.type(v.labelled('标识 id')[0], 's1');
  await v.type(v.labelled('名称')[0], '同 id 新建');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://n.example.com/v1');
  await v.click(v.buttons('新建来源')[0]);
  assert.ok(v.text().includes('rig 上「s1」的删除还没结案'));
  await v.click(v.buttons('取消')[0]);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '编辑')[0]);
  assert.ok(v.text().includes('编辑 s1') && v.text().includes('写入目标持有机：Mac'));
  await v.click(v.buttons('取消')[0]);
  // 再删：先「再次删除…」看确认，取消不发；确认才发，且只发 rig 的 s1。
  v.admin.calls.length = 0;
  await v.click(v.buttons('再次删除…')[0]);
  assert.ok(panel().includes('再删一次 rig 上的「rig 现名」（s1，配置第 1 版）？'));
  assert.ok(panel().includes('已分享给好友的授权不会随删除撤销，同 id 重建会恢复分享；要停止分享请先在好友页撤销'));
  await v.click(v.page.all(n => n.tag === 'button' && n.textContent === '取消', v.classes('card unsettled')[0])[0]);
  assert.deepEqual(v.admin.posts(), [], '取消不发');
  await v.click(v.buttons('再次删除…')[0]);
  await v.click(v.page.all(n => n.tag === 'button' && n.textContent === '删除这条来源', v.classes('card unsettled')[0])[0]);
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body]), [['owner-y', '/sources/delete', { target: { id: 's1', expectedRevision: 1 } }]]);
  assert.ok(panel().includes('删除结果未知：连接中断') && v.buttons('核对删除结果').length === 1, '再删失败仍可核对');
  await v.click(v.buttons('核对删除结果')[0]);
  reply = () => [404, { error: { message: '没有这条来源' } }];
  await v.click(v.buttons('再次删除…')[0]);
  await v.click(v.page.all(n => n.tag === 'button' && n.textContent === '删除这条来源', v.classes('card unsettled')[0])[0]);
  assert.match(panel(), /这次请求没有删除「rig 现名」.*rig.*「重新读取」.*0\.4\.1 或更高.*之前的删除结果仍未知/);
  assert.equal(v.buttons('核对删除结果').length, 1, '明确拒绝也留着核对入口');
  assert.equal(v.admin.posts().length, 2);
  onRig = [];
  await v.click(v.buttons('核对删除结果')[0]);
  assert.ok(v.text().includes('核对结果：rig 上已没有「rig 现名」'));
  assert.equal(v.classes('card unsettled').length, 0, '确认没有了才结案');
  assert.equal(v.admin.posts().length, 2, '核对只读');
});

// #3：冲突后再核对，节点离线或这一版缺快照，提示换了，重载入口仍跟着 pending.conflict；核对中禁用，结束后可用。
for (const kind of ['离线', '缺快照']) test(`冲突后再核对${kind}：「放弃修改并重新加载」仍在，核对中禁用、结束可用，点了照常重载`, async t => {
  const rigStatus = {}, reply = deferred();
  const v = await conflicted(t, rigStatus);
  rigStatus.mac = () => reply.promise;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.buttons('放弃修改并重新加载').map(b => b.attrs.disabled), [''], '核对中禁用');
  if (kind === '离线') reply.reject(new Error('没连上')); else reply.resolve({ ...statusOf(v.nodes[0]), version: { generation: 5, editor: 'owner-q' } });
  await flush();
  assert.ok(v.text().includes(kind === '离线' ? '核对失败：Mac（没连上）' : '这一版还没同步到本页'));
  assert.deepEqual(v.buttons('放弃修改并重新加载').map(b => b.attrs.disabled), [undefined], '核对结束仍在且可用');
  rigStatus.mac = null;
  const floor = kind === '离线' ? [4, 'owner-q'] : [5, 'owner-q'];   // 缺快照那次读到的第 5 版也抬高下限
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.ok(v.text().includes(`没有重新加载：锚点 rig 已应用的是第 3 版，比核对到的 Mac 第 ${floor[0]} 版旧`), '不载入比核对到的版本旧的 rig');
  assert.deepEqual([v.labelled('组名')[0].attrs.value, v.buttons('核对保存结果').length], ['mine', 1]);
  publish(v, v.nodes[1], floor, { other: { tiers: free([[2, 'm9']]) } });
  await flush();
  await v.click(v.buttons('放弃修改并重新加载')[0]);
  assert.equal(v.labelled('组名')[0].attrs.value, 'other');
  assert.equal(v.buttons('核对保存结果').length, 0);
});

// #4：删除绑定确认时看到的持有机、id 与配置版本；持有机上这条确认后被重建或更新就回 409，页面留只读核对入口，看清新目标再确认。
test('确认后同 id 被重建：持有机回 409 什么也没动，页面留核对入口；核对到新版本后显式确认，带新版本再删', async t => {
  let onRig = [entry(4, { owner: 'owner-y', name: '重建的', configRevision: 2 })];
  const v = await openSources(t, undefined, { admin: { replies: {
    'POST /sources/delete': body => (body.target.expectedRevision === 2 ? (onRig = [], { id: 's4', deleted: true }) : [409, { error: { message: '来源 s4 已不是确认删除时的配置第 1 版（已被更新或重建），没有删除' } }]),
    'GET /sources': (body, owner) => ({ sources: owner === 'owner-y' ? onRig : [] }) } } });
  await v.click(inCard(v, cards(v)[3], '删除')[0]);
  assert.ok(cards(v)[3].textContent.includes('删除「D 克劳德」（配置第 1 版）？'), '确认处写明绑定的版本');
  await v.click(inCard(v, cards(v)[3], '删除这条来源')[0]);
  const panel = () => v.classes('card unsettled')[0]?.textContent ?? '';
  assert.ok(panel().includes('没有删除：rig 上的「s4」已不是确认时的配置第 1 版（被更新或重建过），这次什么也没动'));
  assert.deepEqual([v.buttons('核对删除结果').length, v.buttons('再次删除…').length], [1, 0], '先核对，不能直接再删');
  await v.click(v.buttons('核对删除结果')[0]);
  assert.ok(panel().includes('rig 上「重建的」（s4）现在是配置第 2 版，不是确认删除时的第 1 版') && v.buttons('保留此来源').length === 1);
  await v.click(v.buttons('再次删除…')[0]);
  assert.ok(panel().includes('再删一次 rig 上的「重建的」（s4，配置第 2 版）？'));
  await v.click(v.page.all(n => n.tag === 'button' && n.textContent === '删除这条来源', v.classes('card unsettled')[0])[0]);
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.body]), [['owner-y', { target: { id: 's4', expectedRevision: 1 } }], ['owner-y', { target: { id: 's4', expectedRevision: 2 } }]]);
  assert.ok(v.text().includes('已删除「重建的」（rig）'));
  assert.equal(v.classes('card unsettled').length, 0);
});

test('旧版持有机不认条件删除（只读顶层 id，回 404）：写「没有删除」，不降级为带顶层 id 的无条件删除重发；缺配置版本的不发删除', async t => {
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: [src(1, { name: 'A 聊天' }), src(2, { name: 'B 无版本', configRevision: undefined })] }), Y],
    { admin: { replies: { 'POST /sources/delete': body => [404, { error: { message: `没有这个 Source：${body.id}` } }] } } });
  v.admin.calls.length = 0;
  const before = statusCount(v);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  checkDelete404(v, 1, before);
  await v.click(inCard(v, cardOf(v, 'B 无版本'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'B 无版本'), '删除这条来源')[0]);
  assert.ok(v.text().includes('没有删除「B 无版本」：不知道确认的是哪一版配置，刷新或核对后再删'));
  assert.equal(v.admin.posts().length, 1, '缺版本不盲删');
});

// #5：首次删除确认绑定打开时那一版的快照（持有机、id、名称、配置版本），刷新总览换了版本也不换绑；旧确认的按钮在取消、重新打开后作废。
// 假持有机按真实语义做条件删除：版本相符才删，否则 409、配置与 Key 不动。
function rebuiltRig() {
  const rig = { entry: entry(4, { owner: 'owner-y', name: 'D 克劳德', configRevision: 1 }) };
  const replies = {
    'POST /sources/delete': body => {
      if (!rig.entry || body.target.id !== rig.entry.id) return [404, { error: { message: `没有这个 Source：${body.target.id}` } }];
      if (body.target.expectedRevision !== rig.entry.configRevision) return [409, { error: { message: `来源 s4 已不是确认删除时的配置第 ${body.target.expectedRevision} 版（已被更新或重建），没有删除` } }];
      rig.entry = null; return { id: 's4', deleted: true };
    },
    'GET /sources': (body, owner) => ({ sources: owner === 'owner-y' && rig.entry ? [rig.entry] : [] }),
  };
  // 同机同 id 删了又重建成第 2 版（新名字、新 Key），并刷新总览。
  const rebuild = async v => {
    rig.entry = entry(4, { owner: 'owner-y', name: 'D 重建', configRevision: 2, keySet: true });
    v.nodes[0].sources = SOURCES.map(item => (item.id === 's4' ? { ...item, name: 'D 重建', configRevision: 2 } : item));
    await v.click(v.buttons('刷新')[0]);
  };
  return { rig, replies, rebuild };
}

test('打开第 1 版的删除确认后同机同 id 重建成第 2 版并刷新：确认仍写第 1 版，沿用旧确认只发第 1 版、绝不删第 2 版，第 2 版配置与 Key 不变', async t => {
  const { rig, replies, rebuild } = rebuiltRig();
  const v = await openSources(t, undefined, { admin: { replies } });
  await v.click(inCard(v, cardOf(v, 'D 克劳德'), '删除')[0]);
  await rebuild(v);
  const card = cardOf(v, 'D 重建');
  assert.ok(card.textContent.includes('配置第 2 版') && card.textContent.includes('删除「D 克劳德」（配置第 1 版）？'), '总览已是第 2 版，确认仍是打开时的第 1 版');
  await v.click(inCard(v, card, '删除这条来源')[0]);
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.body]), [['owner-y', { target: { id: 's4', expectedRevision: 1 } }]], '只按打开时的第 1 版发');
  assert.deepEqual([rig.entry?.configRevision, rig.entry?.name, rig.entry?.keySet], [2, 'D 重建', true], '第 2 版配置与 Key 不变');
  assert.ok(v.classes('card unsettled')[0].textContent.includes('已不是确认时的配置第 1 版'));
});

test('旧确认取消后重新打开：旧的「删除这条来源」「取消」都作废，新确认写当前第 2 版，点了才删第 2 版', async t => {
  const { rig, replies, rebuild } = rebuiltRig();
  const v = await openSources(t, undefined, { admin: { replies } });
  await v.click(inCard(v, cardOf(v, 'D 克劳德'), '删除')[0]);
  await rebuild(v);
  const staleDelete = inCard(v, cardOf(v, 'D 重建'), '删除这条来源')[0], staleCancel = inCard(v, cardOf(v, 'D 重建'), '取消')[0];
  await v.click(staleCancel);
  await v.click(inCard(v, cardOf(v, 'D 重建'), '删除')[0]);
  assert.ok(cardOf(v, 'D 重建').textContent.includes('删除「D 重建」（配置第 2 版）？'), '重新打开绑定当前版本');
  await v.click(staleDelete);
  await v.click(staleCancel);
  assert.deepEqual(v.admin.posts(), [], '旧按钮不越过新确认');
  assert.equal(inCard(v, cardOf(v, 'D 重建'), '删除这条来源').length, 1, '新确认还开着');
  await v.click(inCard(v, cardOf(v, 'D 重建'), '删除这条来源')[0]);
  assert.deepEqual(v.admin.posts().map(call => call.body), [{ target: { id: 's4', expectedRevision: 2 } }]);
  assert.equal(rig.entry, null);
  assert.ok(v.text().includes('已删除「D 重建」（rig）'));
});

// 409 只证明那一次没写。有过结果不明的删除，需核对到比全部未决目标更新的版本才能保留。
const deletes = v => v.admin.posts().filter(call => call.path === '/sources/delete');
const unsettledPanel = v => v.classes('card unsettled')[0]?.textContent ?? '';
const inPanel = (v, label) => v.page.all(n => n.tag === 'button' && n.textContent === label, v.classes('card unsettled')[0]);
// 编辑也按真实语义：带的 expectedRevision 不是持有机上的当前版本就 409、什么也不写。
function guardedRig() {
  const made = rebuiltRig(), { rig } = made;
  made.replies['POST /sources'] = body => {
    if (body.expectedRevision !== rig.entry?.configRevision) return [409, { error: { message: `来源 s4 已不是第 ${body.expectedRevision} 版，没有保存` } }];
    rig.entry = { ...rig.entry, name: body.name, configRevision: rig.entry.configRevision + 1 };
    return rig.entry;
  };
  return made;
}

test('确认第 1 版后被重建为第 2 版、删除回 409：核对出第 2 版仍在，给「保留此来源」；再次删除后取消仍可保留，保留零写入、不报删除成功，旧按钮作废，原机可重新编辑保存', async t => {
  const { rig, replies, rebuild } = guardedRig();
  const v = await openSources(t, undefined, { admin: { replies } });
  // 删除前已打开第 1 版的编辑表单。
  await v.click(inCard(v, cardOf(v, 'D 克劳德'), '编辑')[0]);
  await v.type(v.labelled('名称')[0], '旧稿');
  await v.click(inCard(v, cardOf(v, 'D 克劳德'), '删除')[0]);
  const staleCard = inCard(v, cardOf(v, 'D 克劳德'), '删除这条来源')[0];
  await rebuild(v);
  await v.click(inCard(v, cardOf(v, 'D 重建'), '删除这条来源')[0]);
  assert.equal(v.buttons('保留此来源').length, 0, '没核对前不给保留');
  assert.equal(v.buttons('保存')[0].attrs.disabled, '', '删除未结案，表单冻结');
  await v.click(v.buttons('核对删除结果')[0]);
  assert.ok(unsettledPanel(v).includes('rig 上「D 重建」（s4）现在是配置第 2 版，不是确认删除时的第 1 版；持有机按版本拒绝了这次删除，配置与 API Key 都没动'), unsettledPanel(v));
  assert.deepEqual([v.buttons('保留此来源').length, v.buttons('再次删除…').length], [1, 1]);
  // 再次删除…后取消：不发，仍可保留。
  await v.click(v.buttons('再次删除…')[0]);
  assert.ok(unsettledPanel(v).includes('再删一次 rig 上的「D 重建」（s4，配置第 2 版）？'));
  const staleAgain = inPanel(v, '删除这条来源')[0];
  await v.click(inPanel(v, '取消')[0]);
  assert.equal(v.buttons('保留此来源').length, 1, '取消后仍可保留');
  await v.click(v.buttons('保留此来源')[0]);
  assert.ok(v.text().includes('已结束删除，保留 rig 上的「D 重建」（s4，配置第 2 版）：这次没有删除任何东西'));
  assert.ok(!v.text().includes('已删除「'), '不报删除成功');
  assert.equal(v.classes('card unsettled').length, 0, '这次删除已结束');
  // 旧按钮（首次确认、再删确认、保留）都不再删。
  await v.click(staleCard);
  await v.click(staleAgain);
  assert.deepEqual(deletes(v).map(call => [call.owner, call.body]), [['owner-y', { target: { id: 's4', expectedRevision: 1 } }]], '只有那一次被拒的删除');
  assert.deepEqual([rig.entry.configRevision, rig.entry.name, rig.entry.keySet], [2, 'D 重建', true], '第 2 版配置与 Key 不变');
  // 已开的旧稿解冻，但仍带第 1 版保存，被持有机拒绝，不套到第 2 版上。
  assert.equal(v.buttons('保存')[0].attrs.disabled, undefined, '无需刷新即可保存');
  assert.equal(v.labelled('名称')[0].attrs.value, '旧稿');
  await v.click(v.buttons('保存')[0]);
  assert.equal(v.admin.posts().at(-1).body.expectedRevision, 1);
  assert.ok(v.text().includes('保存失败：来源 s4 已不是第 1 版，没有保存'));
  assert.equal(rig.entry.name, 'D 重建');
  // 重进编辑读当前第 2 版，保存带第 2 版。
  await v.click(v.buttons('取消')[0]);
  await v.click(inCard(v, cardOf(v, 'D 重建'), '编辑')[0]);
  assert.equal(v.labelled('名称')[0].attrs.value, 'D 重建');
  await v.type(v.labelled('名称')[0], 'D 改名');
  await v.click(v.buttons('保存')[0]);
  assert.equal(v.admin.posts().at(-1).body.expectedRevision, 2);
  assert.deepEqual([rig.entry.configRevision, rig.entry.name], [3, 'D 改名']);
  assert.equal(deletes(v).length, 1, '全程没有额外的删除写');
});

test('目录缺项时保留：持有机已存第 2 版但目录没发布，总览里没有它的卡片；保留零写入，总览上方的「编辑这条来源」点了才读原机第 2 版，保存带第 2 版', async t => {
  const { rig, replies } = guardedRig();
  const v = await openSources(t, undefined, { admin: { replies } });
  await v.click(inCard(v, cardOf(v, 'D 克劳德'), '删除')[0]);
  rig.entry = entry(4, { owner: 'owner-y', name: 'D 重建', configRevision: 2, keySet: true });   // 已存配置、目录发布失败
  await v.click(inCard(v, cardOf(v, 'D 克劳德'), '删除这条来源')[0]);
  v.nodes[0].sources = SOURCES.filter(item => item.id !== 's4');
  await v.click(v.buttons('刷新')[0]);
  await v.click(v.buttons('核对删除结果')[0]);
  assert.ok(unsettledPanel(v).includes('rig 上「D 重建」（s4）现在是配置第 2 版'));
  const reads = v.admin.calls.length;
  await v.click(v.buttons('保留此来源')[0]);
  assert.ok(!cards(v).some(card => card.textContent.includes('D 重建') || card.textContent.includes('D 克劳德')), '总览里没有它的卡片');
  assert.equal(v.labelled('标识 id').length, 0, '保留不自动开表单');
  assert.deepEqual(v.admin.calls.slice(reads).map(call => call.method), ['GET'], '保留只读');
  await v.click(v.buttons('编辑这条来源')[0]);
  assert.deepEqual([v.admin.last().method, v.admin.last().owner, v.admin.last().path], ['GET', 'owner-y', '/sources'], '点了才从原持有机读');
  assert.ok(v.text().includes('编辑 s4') && v.text().includes('写入目标持有机：rig'));
  assert.equal(v.labelled('名称')[0].attrs.value, 'D 重建');
  await v.type(v.labelled('名称')[0], 'D 改名');
  await v.click(v.buttons('保存')[0]);
  const save = v.admin.posts().at(-1);
  assert.deepEqual([save.owner, save.path, save.body.id, save.body.expectedRevision], ['owner-y', '/sources', 's4', 2]);
  assert.deepEqual([rig.entry.configRevision, rig.entry.name], [3, 'D 改名']);
  assert.deepEqual(deletes(v).map(call => call.body), [{ target: { id: 's4', expectedRevision: 1 } }], '只有那一次被拒的删除');
});

// 两台持有机上的真实语义：删除与编辑都按版本条件写；down 里的持有机读配置回 503。
function keptMachines() {
  const store = { 'owner-x': { s1: entry(1, { name: 'A 聊天', configRevision: 3 }) }, 'owner-y': { s4: entry(4, { owner: 'owner-y', name: 'D 克劳德', configRevision: 1 }) } }, down = new Set();
  const replies = {
    'GET /sources': (body, owner) => (down.has(owner) ? [503, { error: { message: '持有机暂不可用' } }] : { sources: Object.values(store[owner] ?? {}) }),
    'POST /sources/delete': (body, owner) => {
      const now = store[owner]?.[body.target.id];
      if (!now) return [404, { error: { message: `没有这个 Source：${body.target.id}` } }];
      if (body.target.expectedRevision !== now.configRevision) return [409, { error: { message: '版本不符，没有删除' } }];
      delete store[owner][body.target.id]; return { id: body.target.id, deleted: true };
    },
    'POST /sources': (body, owner) => {
      const now = store[owner]?.[body.id];
      if (body.expectedRevision !== now?.configRevision) return [409, { error: { message: `来源 ${body.id} 已不是第 ${body.expectedRevision} 版，没有保存` } }];
      return (store[owner][body.id] = { ...now, name: body.name, configRevision: now.configRevision + 1 });
    },
  };
  return { store, down, replies };
}
// 确认删除后对方改出新版本、删除回 409，目录里没有这条，核对后点「保留此来源」。
async function keepAfterConflict(v, store, owner, id, name) {
  await v.click(inCard(v, cardOf(v, name), '删除')[0]);
  store[owner][id] = { ...store[owner][id], name: `${name} 新`, configRevision: store[owner][id].configRevision + 1 };
  await v.click(inCard(v, cardOf(v, name), '删除这条来源')[0]);
  v.nodes[0].sources = v.nodes[0].sources.filter(item => !(item.owner === owner && item.id === id));
  await v.click(v.buttons('刷新')[0]);
  await v.click(v.buttons('核对删除结果')[0]);
  await v.click(v.buttons('保留此来源')[0]);
}

test('目录持续缺项时保留：首次编辑读取 503 写出原因、入口留着；原机恢复后刷新再点照常打开，取消后可重开，再保留另一条也不覆盖它，保存只带原机读到的版本', async t => {
  const { store, down, replies } = keptMachines();
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: [...SOURCES] }), Y], { admin: { replies } });
  const shelf = () => v.classes('card kept')[0];
  const editOf = label => v.page.all(n => n.attrs?.class === 'line' && n.textContent.includes(label), shelf()).map(row => v.page.all(b => b.tag === 'button' && b.textContent === '编辑这条来源', row)[0])[0];
  await keepAfterConflict(v, store, 'owner-y', 's4', 'D 克劳德');
  assert.ok(shelf().textContent.includes('D 克劳德 新（s4 · rig）'));
  // 首次读取 503：写出原因，不开表单，入口留着。
  down.add('owner-y');
  await v.click(editOf('（s4 · rig）'));
  assert.ok(v.text().includes('读不到 rig 上的配置：持有机暂不可用'));
  assert.equal(v.labelled('标识 id').length, 0);
  assert.ok(editOf('（s4 · rig）'), '读取失败后入口还在');
  // 原机恢复，页内刷新（目录仍缺这条）后重试：从原机读到第 2 版；取消后入口还在，可重开。
  down.delete('owner-y');
  await v.click(v.buttons('刷新')[0]);
  await v.click(editOf('（s4 · rig）'));
  assert.ok(v.text().includes('编辑 s4') && v.text().includes('写入目标持有机：rig'));
  assert.equal(v.labelled('名称')[0].attrs.value, 'D 克劳德 新');
  await v.click(v.buttons('取消')[0]);
  await v.click(editOf('（s4 · rig）'));
  assert.ok(v.text().includes('编辑 s4'), '取消后可重开');
  await v.click(v.buttons('取消')[0]);
  // 再保留 Mac 上的另一条：两条入口都在。
  await keepAfterConflict(v, store, 'owner-x', 's1', 'A 聊天');
  assert.ok(editOf('（s1 · Mac）') && editOf('（s4 · rig）'), '另一条保留不覆盖原入口');
  await v.click(v.buttons('刷新')[0]);
  await v.click(editOf('（s4 · rig）'));
  assert.equal(v.admin.last().owner, 'owner-y');
  await v.type(v.labelled('名称')[0], 'D 改名');
  await v.click(v.buttons('保存')[0]);
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body.target?.expectedRevision ?? call.body.expectedRevision]),
    [['owner-y', '/sources/delete', 1], ['owner-x', '/sources/delete', 3], ['owner-y', '/sources', 2]], '只有两次被拒的删除与这一次带第 2 版的保存');
  assert.deepEqual([store['owner-y'].s4.configRevision, store['owner-y'].s4.name, store['owner-x'].s1.configRevision], [3, 'D 改名', 4]);
});

test('保留项跟原持有机的配置走：目录持续缺项时改名保存后显示新名；过时回包与 503 不撤入口，另一会话删掉后读到明确没有了才撤，别的保留项不受影响', async t => {
  const { store, down, replies } = keptMachines(), get = replies['GET /sources'];
  let held = null;   // 置上时，下一次读 rig 挂住，由测试放行
  replies['GET /sources'] = (body, owner) => { if (held && owner === 'owner-y') { const gate = held; held = null; return gate.promise; } return get(body, owner); };
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: [...SOURCES] }), Y], { admin: { replies } });
  const shelf = () => v.classes('card kept')[0]?.textContent ?? '';
  const editOf = label => v.page.all(n => n.attrs?.class === 'line' && n.textContent.includes(label), v.classes('card kept')[0]).map(row => v.page.all(b => b.tag === 'button' && b.textContent === '编辑这条来源', row)[0])[0];
  await keepAfterConflict(v, store, 'owner-y', 's4', 'D 克劳德');
  await keepAfterConflict(v, store, 'owner-x', 's1', 'A 聊天');
  // 改名保存：保留项显示持有机上的新名。
  await v.click(editOf('（s4 · rig）'));
  await v.type(v.labelled('名称')[0], 'D 改名');
  await v.click(v.buttons('保存')[0]);
  assert.ok(shelf().includes('D 改名（s4 · rig）') && !shelf().includes('D 克劳德 新'), shelf());
  // 过时回包：先发的读取挂住，后发的读到 s4 还在、打开表单；先发的晚到说没有，也不撤入口、不动已开的表单。
  const stale = deferred();
  held = stale;
  await v.click(editOf('（s4 · rig）'));
  await v.click(editOf('（s4 · rig）'));
  assert.equal(v.labelled('名称')[0].attrs.value, 'D 改名');
  await v.type(v.labelled('名称')[0], '草稿');
  stale.resolve({ sources: [] });
  await flush();
  assert.ok(shelf().includes('D 改名（s4 · rig）'), '过时回包不撤入口');
  assert.equal(v.labelled('名称')[0].attrs.value, '草稿', '已开草稿不动');
  await v.click(v.buttons('取消')[0]);
  // 另一会话删掉 s4：503 不撤入口，读到明确没有了才撤。
  delete store['owner-y'].s4;
  down.add('owner-y');
  await v.click(editOf('（s4 · rig）'));
  assert.ok(v.text().includes('读不到 rig 上的配置：持有机暂不可用') && editOf('（s4 · rig）'), '503 不撤入口，可重试');
  down.delete('owner-y');
  await v.click(editOf('（s4 · rig）'));
  assert.ok(v.text().includes('rig 上没有读到「D 改名」的配置'));
  assert.ok(!shelf().includes('（s4 · rig）'), '明确没有了，入口撤掉');
  assert.ok(editOf('（s1 · Mac）'), '别的保留项还在');
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path]), [['owner-y', '/sources/delete'], ['owner-x', '/sources/delete'], ['owner-y', '/sources']], '没有额外的写');
});

test('再删确认取消后核对出第 3 版再打开：旧确认的「删除这条来源」「取消」零写入、不动新确认，只有新确认向原机发一次第 3 版的删除', async t => {
  const { rig, replies, rebuild } = rebuiltRig();
  const v = await openSources(t, undefined, { admin: { replies } });
  await v.click(inCard(v, cardOf(v, 'D 克劳德'), '删除')[0]);
  await rebuild(v);
  await v.click(inCard(v, cardOf(v, 'D 重建'), '删除这条来源')[0]);
  await v.click(v.buttons('核对删除结果')[0]);
  await v.click(v.buttons('再次删除…')[0]);
  assert.ok(unsettledPanel(v).includes('（s4，配置第 2 版）？'));
  const staleDelete = inPanel(v, '删除这条来源')[0], staleCancel = inPanel(v, '取消')[0];
  await v.click(staleCancel);
  rig.entry = { ...rig.entry, name: 'D 第三版', configRevision: 3 };
  await v.click(v.buttons('核对删除结果')[0]);
  await v.click(v.buttons('再次删除…')[0]);
  assert.ok(unsettledPanel(v).includes('再删一次 rig 上的「D 第三版」（s4，配置第 3 版）？'));
  await v.click(staleDelete);
  await v.click(staleCancel);
  assert.deepEqual(deletes(v).length, 1, '旧按钮零写入');
  assert.equal(rig.entry.configRevision, 3);
  assert.ok(unsettledPanel(v).includes('（s4，配置第 3 版）？') && inPanel(v, '删除这条来源').length === 1, '新确认还开着');
  await v.click(inPanel(v, '删除这条来源')[0]);
  assert.deepEqual(deletes(v).map(call => [call.owner, call.body]), [['owner-y', { target: { id: 's4', expectedRevision: 1 } }], ['owner-y', { target: { id: 's4', expectedRevision: 3 } }]]);
  assert.equal(rig.entry, null);
  assert.ok(v.text().includes('已删除「D 第三版」（rig）'));
});

// 假持有机：fail 置上时删除按它回（5xx、超时），否则按版本条件删除；read 置上时读配置按它回。
async function flakyRig(t) {
  const made = rebuiltRig(), { replies } = made, ctl = { fail: null, read: null };
  const v = await openSources(t, undefined, { admin: { replies: { ...replies,
    'POST /sources/delete': body => (ctl.fail ? ctl.fail() : replies['POST /sources/delete'](body)),
    'GET /sources': (body, owner) => (ctl.read ? ctl.read() : replies['GET /sources'](body, owner)) } } });
  return { ...made, ctl, v };
}

test('第 1 版删除回 409，再删第 2 版回 404，核对第 3 版后可零写入保留并重新编辑', async t => {
  const { rig, replies, rebuild } = rebuiltRig();
  const v = await openSources(t, undefined, { admin: { replies } });
  await v.click(inCard(v, cardOf(v, 'D 克劳德'), '删除')[0]);
  await rebuild(v);
  await v.click(inCard(v, cardOf(v, 'D 重建'), '删除这条来源')[0]);
  await v.click(v.buttons('核对删除结果')[0]);
  assert.match(unsettledPanel(v), /配置第 2 版.*按版本拒绝/);
  await v.click(v.buttons('再次删除…')[0]);
  assert.equal(v.admin.posts().length, 1);
  rig.entry = null;
  await v.click(inPanel(v, '删除这条来源')[0]);
  assert.match(unsettledPanel(v), /这次请求没有删除「D 重建」.*rig.*「重新读取」.*0\.4\.1 或更高/);
  assert.doesNotMatch(unsettledPanel(v), /结果仍未知|已删除/);
  assert.equal(v.buttons('保留此来源').length, 0);
  rig.entry = entry(4, { owner: 'owner-y', name: 'D 第三版', configRevision: 3 });
  await v.click(v.buttons('核对删除结果')[0]);
  assert.equal(v.buttons('保留此来源').length, 1, unsettledPanel(v));
  assert.match(unsettledPanel(v), /配置第 3 版.*HTTP 404/);
  assert.doesNotMatch(unsettledPanel(v), /按版本拒绝|结果仍不明|已删除/);
  await v.click(v.buttons('保留此来源')[0]);
  assert.match(v.text(), /已结束删除，保留 rig 上的「D 第三版」（s4，配置第 3 版）/);
  assert.doesNotMatch(v.text(), /已删除「|结果仍不明/);
  assert.equal(v.classes('card unsettled').length, 0);
  await v.click(inCard(v, cardOf(v, 'D 重建'), '编辑')[0]);
  assert.equal(v.labelled('名称')[0].attrs.value, 'D 第三版');
  assert.deepEqual(v.admin.posts().map(c => [c.owner, c.path, c.body]), [1, 2].map(expectedRevision => ['owner-y', '/sources/delete', { target: { id: 's4', expectedRevision } }]));
  await v.click(v.buttons('保存')[0]);
  assert.deepEqual(v.admin.posts().slice(2).map(c => [c.owner, c.path, c.body.id, c.body.expectedRevision]), [['owner-y', '/sources', 's4', 3]]);
});

test('第 1 版删除回 409，再删第 2 版回 403，核对同版后可零写入保留并编辑原机来源', async t => {
  const { store, plan, replies } = sameIdMachines();
  const v = await openSameId(t, replies);
  const edit = () => inCard(v, cardOf(v, 'A 聊天'), '编辑')[0];
  const before = v.admin.calls.length;
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  store['owner-x'].s1 = entry(1, { name: 'A 第二版', configRevision: 2 });
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  await v.click(v.buttons('核对删除结果')[0]);
  assert.match(unsettledPanel(v), /Mac 上「A 第二版」（s1）现在是配置第 2 版.*按版本拒绝/);
  replies['POST /sources/delete'] = () => [403, { error: { message: '无权删除' } }];
  await v.click(v.buttons('再次删除…')[0]);
  assert.equal(v.admin.posts().length, 1);
  await v.click(inPanel(v, '删除这条来源')[0]);
  assert.match(unsettledPanel(v), /没有删除：无权删除/);
  plan['owner-x'].push(503);
  await v.click(v.buttons('核对删除结果')[0]);
  assert.match(unsettledPanel(v), /核对失败.*尚未确认当前配置/);
  assert.deepEqual([v.buttons('保留此来源').length, edit().attrs.disabled], [0, '']);
  await v.click(v.buttons('核对删除结果')[0]);
  assert.equal(v.buttons('保留此来源').length, 1, unsettledPanel(v));
  assert.match(unsettledPanel(v), /Mac 上「A 第二版」（s1）现在是配置第 2 版.*HTTP 403/);
  assert.doesNotMatch(unsettledPanel(v), /不是确认删除时|按版本拒绝|结果未知|结果仍不明|删除未完成/);
  await v.click(v.buttons('保留此来源')[0]);
  assert.match(v.text(), /已结束删除，保留 Mac 上的「A 第二版」（s1，配置第 2 版）：这次没有删除任何东西/);
  assert.deepEqual([v.classes('card unsettled').length, edit().attrs.disabled], [0, undefined]);
  await v.click(edit());
  assert.deepEqual([v.labelled('标识 id')[0].attrs.value, v.labelled('名称')[0].attrs.value, v.buttons('保存')[0].attrs.disabled], ['s1', 'A 第二版', undefined]);
  const key = v.labelled('API Key')[0];
  assert.match(key.attrs.placeholder, /已配置；留空保留原 Key/);
  assert.equal(key.value, '');
  assert.deepEqual(v.admin.calls.slice(before).filter(c => c.method === 'GET').map(c => [c.owner, c.path]), Array(5).fill(['owner-x', '/sources']));
  assert.deepEqual(v.admin.posts().map(c => [c.owner, c.path, c.body]), [1, 2].map(expectedRevision => ['owner-x', '/sources/delete', { target: { id: 's1', expectedRevision } }]));
});

test('第 1 版删除超时，再删同版回 403，核对仍是第 1 版不能保留或编辑', async t => {
  const { ctl, v } = await flakyRig(t);
  ctl.fail = () => { throw new Error('超时'); };
  await v.click(inCard(v, cardOf(v, 'D 克劳德'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'D 克劳德'), '删除这条来源')[0]);
  await v.click(v.buttons('核对删除结果')[0]);
  ctl.fail = () => [403, { error: { message: '无权删除' } }];
  await v.click(v.buttons('再次删除…')[0]);
  await v.click(inPanel(v, '删除这条来源')[0]);
  assert.match(unsettledPanel(v), /没有删除：无权删除/);
  await v.click(v.buttons('核对删除结果')[0]);
  assert.match(unsettledPanel(v), /配置第 1 版.*删除未完成/);
  assert.deepEqual([v.buttons('保留此来源').length, inCard(v, cardOf(v, 'D 克劳德'), '编辑')[0].attrs.disabled], [0, '']);
  assert.deepEqual(v.admin.posts().map(c => [c.owner, c.path, c.body]), Array(2).fill(['owner-y', '/sources/delete', { target: { id: 's4', expectedRevision: 1 } }]));
});

test('第 1 版删除结果不明，原版不能保留；再删第 1 版遇 409，核对到第 2 版才可保留，编辑仍锁着', async t => {
  const { ctl, rebuild, v } = await flakyRig(t);
  ctl.fail = () => [503, { error: { message: '持有机内部错误' } }];
  await v.click(inCard(v, cardOf(v, 'D 克劳德'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'D 克劳德'), '删除这条来源')[0]);
  await v.click(v.buttons('核对删除结果')[0]);
  assert.ok(unsettledPanel(v).includes('配置仍在，删除未完成'));
  assert.equal(v.buttons('保留此来源').length, 0, '仅配置仍在不解除');
  await rebuild(v);
  ctl.fail = null;
  await v.click(v.buttons('再次删除…')[0]);
  await v.click(inPanel(v, '删除这条来源')[0]);
  assert.ok(unsettledPanel(v).includes('这次什么也没动。之前结果不明的那次删除仍未决'));
  await v.click(v.buttons('核对删除结果')[0]);
  assert.match(unsettledPanel(v), /「D 重建」（s4，配置第 2 版）.*此前的删除结果仍不明/);
  assert.deepEqual([v.buttons('保留此来源').length, inCard(v, cardOf(v, 'D 重建'), '编辑')[0].attrs.disabled], [1, ''], '只有用户选择保留才解除未决');
});

test('第 1、2 版删除都超时：第 2 版需再确认才发送，较旧或相同版本不能保留，旧按钮也不能替第 3 版作决定', async t => {
  const { ctl, rig, rebuild, v } = await flakyRig(t);
  ctl.fail = () => { throw new Error('超时'); };
  await v.click(inCard(v, cardOf(v, 'D 克劳德'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'D 克劳德'), '删除这条来源')[0]);
  await rebuild(v);
  await v.click(v.buttons('核对删除结果')[0]);
  const stale = v.buttons('保留此来源')[0];
  await v.click(v.buttons('再次删除…')[0]);
  assert.match(unsettledPanel(v), /再删一次 rig 上的「D 重建」（s4，配置第 2 版）？/);
  assert.equal(v.admin.posts().length, 1);
  await v.click(inPanel(v, '删除这条来源')[0]);
  assert.match(unsettledPanel(v), /删除结果未知：超时/);
  for (const configRevision of [2, 1, 2, 3]) {
    rig.entry = { ...rig.entry, configRevision };
    await v.click(v.buttons('核对删除结果')[0]);
    await v.click(stale);
    assert.deepEqual([v.buttons('保留此来源').length, inCard(v, cardOf(v, 'D 重建'), '编辑')[0].attrs.disabled], [Number(configRevision > 2), '']);
  }
  assert.match(unsettledPanel(v), /配置第 3 版.*版本条件.*第 2 版/);
  await v.click(v.buttons('保留此来源')[0]);
  assert.equal(v.classes('card unsettled').length, 0);
  assert.deepEqual(v.admin.posts().map(c => [c.owner, c.path, c.body]), [1, 2].map(expectedRevision => ['owner-y', '/sources/delete', { target: { id: 's4', expectedRevision } }]));
});

test('确定的 409 核对出保留出口后，再删超时：旧冲突出口不再适用，核对读失败、配置仍在都不解除', async t => {
  const { ctl, rebuild, v } = await flakyRig(t);
  await v.click(inCard(v, cardOf(v, 'D 克劳德'), '删除')[0]);
  await rebuild(v);
  await v.click(inCard(v, cardOf(v, 'D 重建'), '删除这条来源')[0]);
  await v.click(v.buttons('核对删除结果')[0]);
  assert.equal(v.buttons('保留此来源').length, 1, '确定的冲突才给保留');
  ctl.fail = () => { throw new Error('超时'); };
  await v.click(v.buttons('再次删除…')[0]);
  await v.click(inPanel(v, '删除这条来源')[0]);
  assert.ok(unsettledPanel(v).includes('删除结果未知：超时'));
  assert.equal(v.buttons('保留此来源').length, 0);
  ctl.read = () => [500, { error: { message: '读失败' } }];
  await v.click(v.buttons('核对删除结果')[0]);
  assert.ok(unsettledPanel(v).includes('核对失败'));
  assert.equal(v.buttons('保留此来源').length, 0, '读失败不解除');
  ctl.read = null;
  await v.click(v.buttons('核对删除结果')[0]);
  assert.ok(unsettledPanel(v).includes('配置第 2 版）的配置仍在，删除未完成'));
  assert.deepEqual([v.buttons('保留此来源').length, inCard(v, cardOf(v, 'D 重建'), '编辑')[0].attrs.disabled], [0, ''], '配置仍在不解除');
});

// ——— 新建表单绑定打开时的持有机 ———
// 新建表单在打开那一刻绑定显示的持有机；目标从机器列表里消失（watch 交来 DELETED）时，新建、测试、拉型号都不发，也不改发到锚点或别的机器，直到它回来或人明确另选。
const LOST = '已不在机器列表里';
const FORM_ACTIONS = [['新建来源', '/sources'], ['测试当前配置', '/sources/test'], ['拉取并回填型号', '/sources/models']];
async function draftOnRig(t) {
  const v = await openSources(t);
  await v.pick(v.labelled('目标持有机')[0], 'owner-y');
  await v.click(v.buttons('新建 Source')[0]);
  await v.type(v.labelled('标识 id')[0], 'n1');
  await v.type(v.labelled('名称')[0], '新来源');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://n.example.com/v1');
  await v.pick(v.labelled('鉴权方式')[0], 'none');
  return v;
}
const dropRig = async v => { v.log.feed({ type: 'DELETED', id: 'rec-y', entry: entryOf(Y) }); await flush(); };
for (const [label, path] of FORM_ACTIONS) {
  test(`新建表单的目标 rig 消失（锚点仍是 Mac）：「${label}」零误发，重绘与旧按钮也不绕过；rig 回来后发往 rig`, async t => {
    const v = await draftOnRig(t);
    const stale = v.buttons(label)[0];
    await dropRig(v);
    const shown = v.buttons(label)[0];
    await v.click(stale);
    assert.deepEqual(v.admin.posts(), [], '没重绘的旧按钮不发');
    await v.click(shown);
    assert.deepEqual(v.admin.posts(), [], '当前按钮也不发');
    assert.ok(v.log.queries.every(q => q.ref.id === 'rec-x'), '锚点一直是 Mac');
    assert.ok(v.text().includes('写入目标持有机：rig') && v.text().includes(`rig ${LOST}`), '仍写原目标，并明确提示');
    assert.equal(v.buttons(label)[0].attrs.disabled, '');
    await v.click(v.buttons('刷新')[0]);
    assert.ok(v.text().includes('写入目标持有机：rig') && v.text().includes(`rig ${LOST}`), '整页重绘后仍是 rig');
    await v.click(v.buttons(label)[0]);
    assert.deepEqual(v.admin.posts(), [], '没有任何 POST，尤其没有发往 Mac');
    assert.equal(v.labelled('标识 id')[0].attrs.value, 'n1', '非敏感草稿留着');
    v.log.feed({ type: 'ADDED', id: 'rec-y', entry: entryOf(Y) });
    await flush();
    assert.ok(!v.text().includes(LOST));
    assert.equal(v.buttons(label)[0].attrs.disabled, undefined);
    await v.click(v.buttons(label)[0]);
    assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path]), [['owner-y', path]]);
  });
  test(`新建表单的目标 rig 消失后明确另选 Mac：「${label}」才发往 Mac，草稿留着`, async t => {
    const v = await draftOnRig(t);
    await dropRig(v);
    const select = v.labelled('目标持有机')[0];
    assert.deepEqual(select.children.map(option => [option.attrs.value, option.textContent, option.attrs.selected]), [['owner-x', 'Mac（本机）', undefined], ['owner-y', 'rig（已不可用）', '']], '下拉仍显示原目标');
    await v.pick(select, 'owner-x');
    assert.ok(v.text().includes('写入目标持有机：Mac') && !v.text().includes(LOST));
    await v.click(v.buttons(label)[0]);
    const [call] = v.admin.posts();
    assert.deepEqual([v.admin.posts().length, call.owner, call.path], [1, 'owner-x', path]);
    assert.equal((call.body.source ?? call.body).baseUrl, 'https://n.example.com/v1');
  });
}

test('默认选中的本机作新建目标：它消失、锚点换到 rig 也不改发 rig；明确改选 rig 时不带上为 Mac 填的 Key', async t => {
  const v = await openSources(t);
  await v.click(v.buttons('新建 Source')[0]);
  assert.ok(v.text().includes('写入目标持有机：Mac'));
  await v.type(v.labelled('标识 id')[0], 'n1');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://n.example.com/v1');
  const keyBox = v.labelled('API Key')[0];
  keyBox.value = SECRET;
  await v.type(keyBox, SECRET);
  v.log.feed({ type: 'DELETED', id: 'rec-x', entry: entryOf(X) });
  await flush();
  for (const button of FORM_ACTIONS.map(([label]) => v.buttons(label)[0])) {
    await v.click(button);
    assert.deepEqual(v.admin.posts(), [], '不改发到新锚点 rig');
  }
  assert.equal(v.log.queries.at(-1).ref.id, 'rec-y', '锚点换到了 rig');
  assert.ok(v.text().includes('写入目标持有机：Mac') && v.text().includes(`Mac ${LOST}`));
  await v.pick(v.labelled('目标持有机')[0], 'owner-y');
  assert.ok(v.text().includes('写入目标持有机：rig'));
  assert.equal(keyBox.value, '', '换机时清掉为上一台填的 Key');
  await v.click(v.buttons('新建来源')[0]);
  const [call] = v.admin.posts();
  assert.deepEqual([call.owner, call.body.id, call.body.apiKeyAction, 'apiKey' in call.body], ['owner-y', 'n1', 'keep', false]);
});

test('选中 rig 后它消失、还没开表单：「新建 Source」不回退到 Mac，旧按钮与重绘都守住；rig 回来或明确另选 Mac 才可新建', async t => {
  const v = await openSources(t);
  await v.pick(v.labelled('目标持有机')[0], 'owner-y');
  const stale = v.buttons('新建 Source')[0];
  v.admin.calls.length = 0;
  await dropRig(v);
  await v.click(stale);
  assert.equal(v.labelled('标识 id').length, 0, '没重绘的旧按钮不在 Mac 上开表单');
  assert.deepEqual(v.labelled('目标持有机')[0].children.map(option => [option.textContent, option.attrs.selected]), [['Mac（本机）', undefined], ['rig（已不可用）', '']]);
  assert.ok(v.text().includes(`rig ${LOST}`));
  assert.equal(v.buttons('新建 Source')[0].attrs.disabled, '');
  await v.click(v.buttons('新建 Source')[0]);
  await v.click(v.buttons('刷新')[0]);
  await v.click(v.buttons('新建 Source')[0]);
  assert.equal(v.labelled('标识 id').length, 0);
  assert.ok(v.text().includes('rig（已不可用）'), '重绘后仍是 rig');
  assert.deepEqual(v.admin.calls.filter(call => call.owner !== 'owner-x' || call.method !== 'GET'), [], '不向任何机器写，也不读 rig');
  v.log.feed({ type: 'ADDED', id: 'rec-y', entry: entryOf(Y) });
  await flush();
  await v.click(v.buttons('新建 Source')[0]);
  assert.ok(v.text().includes('写入目标持有机：rig'), 'rig 回来后照常新建');
  await v.click(v.buttons('取消')[0]);
  await dropRig(v);
  await v.pick(v.labelled('目标持有机')[0], 'owner-x');
  await v.click(v.buttons('新建 Source')[0]);
  assert.ok(v.text().includes('写入目标持有机：Mac'), '明确另选 Mac 后可新建');
});

test('已有 rig 草稿时 rig 消失：「新建 Source」的旧按钮与当前按钮都不清稿、不换到 Mac', async t => {
  const v = await draftOnRig(t);
  const stale = v.buttons('新建 Source')[0];
  await dropRig(v);
  await v.click(stale);
  await v.click(v.buttons('新建 Source')[0]);
  await v.click(v.buttons('刷新')[0]);
  assert.deepEqual(['标识 id', '名称', '接口地址 baseUrl'].map(label => v.labelled(label)[0].attrs.value), ['n1', '新来源', 'https://n.example.com/v1'], '草稿原样留着');
  assert.ok(v.text().includes('写入目标持有机：rig') && v.text().includes(`rig ${LOST}`));
  assert.deepEqual(v.admin.posts(), []);
});

test('目标 Mac 还在、备选 rig 消失：下拉随即去掉 rig；旧下拉选 rig 不改绑、不清 Key、不发请求；明确换到可用的 rig 才清 Key', async t => {
  const v = await openSources(t);
  await v.click(v.buttons('新建 Source')[0]);
  await v.type(v.labelled('标识 id')[0], 'n1');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://n.example.com/v1');
  const keyBox = v.labelled('API Key')[0];
  keyBox.value = SECRET;
  await v.type(keyBox, SECRET);
  const stale = v.labelled('目标持有机')[0];
  v.admin.calls.length = 0;
  await dropRig(v);
  await v.pick(stale, 'owner-y');
  assert.equal(keyBox.value, SECRET, '已填的 Key 留着');
  assert.ok(v.text().includes('写入目标持有机：Mac'));
  assert.equal(v.labelled('标识 id')[0].attrs.value, 'n1');
  assert.deepEqual(v.admin.calls, [], '不向失效的 rig 发任何请求');
  assert.deepEqual(v.labelled('目标持有机')[0].children.map(option => option.textContent), ['Mac（本机）'], '选项随机器列表更新');
  await v.click(v.buttons('测试当前配置')[0]);
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.body.apiKey]), [['owner-x', SECRET]], 'Key 仍在这一台的表单里');
  v.log.feed({ type: 'ADDED', id: 'rec-y', entry: entryOf(Y) });
  await flush();
  await v.pick(v.labelled('目标持有机')[0], 'owner-y');
  assert.ok(v.text().includes('写入目标持有机：rig'));
  assert.equal(keyBox.value, '', '明确换到可用的另一台清掉原机 Key');
  await v.click(v.buttons('新建来源')[0]);
  const call = v.admin.posts().at(-1);
  assert.deepEqual([call.owner, call.body.id, call.body.apiKeyAction, 'apiKey' in call.body], ['owner-y', 'n1', 'keep', false]);
});

test('停在「路由组」时 Mac 消失、rig 还在：首次进「来源」才定默认目标，选中 rig、读 rig 的配置并能在 rig 新建；之后切页签与 Mac 回来都不改绑', async t => {
  const admin = fakeAdmin(t, { entries: { 'owner-y': [entry(4, { owner: 'owner-y' })] } });
  const v = await open(t, [node('x', 'Mac', { local: true, sources: SOURCES }), Y]);
  v.log.feed({ type: 'DELETED', id: 'rec-x', entry: entryOf(X) });
  await flush();
  assert.deepEqual(admin.calls, [], '没打开「来源」之前不碰 source-admin');
  await v.click(tabsOf(v)[1]);
  assert.deepEqual(v.labelled('目标持有机')[0].children.map(option => [option.attrs.value, option.textContent, option.attrs.selected]), [['owner-y', 'rig', '']]);
  assert.deepEqual(admin.calls.map(call => [call.method, call.path, call.owner]), [['GET', '/sources', 'owner-y']]);
  assert.ok(v.text().includes('rig 上有 1 条来源配置') && !v.text().includes(LOST));
  assert.equal(v.buttons('新建 Source')[0].attrs.disabled, undefined);
  await v.click(v.buttons('新建 Source')[0]);
  assert.ok(v.text().includes('写入目标持有机：rig'));
  await v.click(v.buttons('取消')[0]);
  await v.click(tabsOf(v)[0]);
  v.log.feed({ type: 'ADDED', id: 'rec-x', entry: entryOf(X) });
  await flush();
  await v.click(tabsOf(v)[1]);
  assert.deepEqual(v.labelled('目标持有机')[0].children.map(option => [option.attrs.value, option.attrs.selected]), [['owner-x', undefined], ['owner-y', '']], '本机回来也不改绑已显示的 rig');
  await v.click(v.buttons('新建 Source')[0]);
  await v.type(v.labelled('标识 id')[0], 'n1');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://n.example.com/v1');
  await v.click(v.buttons('新建来源')[0]);
  assert.deepEqual(admin.posts().map(call => [call.owner, call.path, call.body.id]), [['owner-y', '/sources', 'n1']]);
});

test('单节点删空最后一组、保存结果不明（锚点被标为不可达）：已加载的空草稿仍挂着提示与「核对保存结果」；重绘、切页签回来、核对失败后都在，只查原节点、不重发', async t => {
  fakeAdmin(t);
  const gate = {};
  const v = await open(t, [mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] })], { answers: { x: { save: unknownSave, status: (input, n) => (gate.status ? gate.status() : statusOf(n)) } } });
  await v.click(v.labelled('删除')[0]);
  assert.equal(v.classes('card group').length, 0);
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([lastSave(v.log).ref.id, lastSave(v.log).input], ['rec-x', { groups: {}, base: { generation: 3, editor: 'owner-x' } }]);
  assert.ok(v.text().includes('没有能连上的节点'), '原锚点被标为不可达，没有别的节点');
  const visible = () => {
    assert.ok(v.text().includes('保存结果未知：等不到回答') || v.text().includes('核对失败：Mac（离线），保存结果仍未知'), '结果提示挂在页面上');
    assert.equal(v.buttons('核对保存结果').length, 1, '核对入口挂在页面上');
    assert.deepEqual([v.buttons('保存策略')[0].attrs.disabled, v.buttons('放弃修改')[0].attrs.disabled], ['', ''], '未决时不能重复保存或直接放弃');
  };
  visible();
  await v.click(v.buttons('保存策略')[0]);
  await v.click(v.buttons('放弃修改')[0]);
  await v.click(v.buttons('刷新')[0]);
  visible();
  await v.click(tabsOf(v)[1]);
  assert.equal(v.buttons('核对保存结果').length, 0, '「来源」页签不挂路由组底栏');
  await v.click(tabsOf(v)[0]);
  visible();
  gate.status = () => { throw new Error('离线'); };
  let before = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']], '只读查原节点');
  assert.ok(v.text().includes('核对失败：Mac（离线），保存结果仍未知'));
  visible();
  delete gate.status;
  before = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-x', 'status'], ['rec-x', 'status']], '再核对仍只查原节点，核对时原节点重新连上作锚点');
  waitingAtBase(v);
  assert.equal(v.classes('card group').length, 0, '空草稿留着');
  assert.equal(v.log.calls.length, 1, '整个过程只发过一次 save');
});

test('单节点首次保存超时、目录没变：核对到原节点仍是保存前的版本后，它重新连上作锚点，提示与事实一致；手动结束等待后再点「保存策略」才发第二次，带当前草稿与原完整 base', async t => {
  const gate = {};
  let saves = 0;
  const v = await open(t, [mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] })], { answers: { x: {
    save: () => { if (++saves === 1) unknownSave(); return { version: { generation: 4, editor: 'owner-x' } }; },
    status: (input, n) => (gate.status ? gate.status() : statusOf(n)),
  } } });
  await v.type(v.labelled('组名')[0], 'g2');
  await v.click(v.buttons('保存策略')[0]);
  assert.ok(v.text().includes('保存结果未知：等不到回答'));
  assert.ok(v.text().includes('没有能连上的节点'), '原锚点被标为不可达，没有别的节点');
  gate.status = () => { throw new Error('离线'); };
  let before = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']], '核对失败只读原节点一次');
  assert.ok(v.text().includes('核对失败：Mac（离线），保存结果仍未知'));
  assert.ok(v.text().includes('没有能连上的节点') && v.text().includes('重试连接'), '核对失败不恢复连接');
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, '', '仍未决，不能盲存');
  await v.click(v.buttons('保存策略')[0]);
  assert.equal(v.log.calls.length, 1, '核对失败不重发');
  delete gate.status;
  before = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-x', 'status'], ['rec-x', 'status']], '核对只查原节点；核对时按现有选点规则重新连上的也是它');
  await endAtBase(v);
  assert.ok(v.text().includes('锚点：Mac'), '原节点重新作锚点');
  assert.ok(!v.text().includes('没有能连上的节点') && !v.text().includes('重试连接') && !v.text().includes('没有回应'), '不再挂着连不上的状态与旧提示');
  assert.equal(v.labelled('组名')[0].attrs.value, 'g2', '核对不覆盖草稿');
  assert.ok(v.text().includes('有尚未保存的修改'));
  assert.equal(v.log.calls.length, 1, '核对后仍只有一次写入');
  await v.click(v.buttons('保存策略')[0]);
  assert.equal(v.log.calls.length, 2, '显式再保存才有第二次写入');
  assert.deepEqual([lastSave(v.log).ref.id, lastSave(v.log).input.base, Object.keys(lastSave(v.log).input.groups)], ['rec-x', { generation: 3, editor: 'owner-x' }, ['g2']], '发往原节点，带当前草稿与原完整 base');
  assert.ok(v.text().includes('已保存，新版本是第 4 版'));
});

test('多节点：核对后原节点重回候选，但不抢走仍可用的锚点、不清别的节点的失败记录；锚点再失效时按原规则换到原节点', async t => {
  const z = node('z', 'phone', { version: [3, 'owner-x'], refreshedAt: NOW - 90_000 });
  const v = await open(t, [mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), Y, z], { answers: { x: { save: unknownSave } } });
  await v.type(v.labelled('组名')[0], 'g2');
  v.host.down.add('y');
  await v.click(v.buttons('保存策略')[0]);
  assert.ok(v.text().includes('锚点：phone'), 'Mac 结果不明、rig 不回应，换到 phone');
  v.host.down.delete('y');
  let before = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']], '已有可用锚点：只核对原节点，不重连');
  assert.ok(v.text().includes('核对结果：Mac 仍是保存前的版本') && v.text().includes('锚点：phone'), '锚点不变');
  assert.equal(v.log.calls.length, 1);
  v.host.down.add('z');
  before = v.log.queries.length;
  await v.click(v.buttons('刷新')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => q.ref.id), ['rec-z', 'rec-x'], 'phone 失效后换到重回候选的 Mac；rig 的失败记录还在，不去试它');
  assert.ok(v.text().includes('锚点：Mac'));
  await endAtBase(v);
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base], [2, 'rec-x', { generation: 3, editor: 'owner-x' }]);
});

test('单节点核对在途时原节点的记录从目录里删掉：回包不结案、不恢复已移除的节点，再保存不发写入', async t => {
  const reply = deferred(), x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), gate = {};
  const v = await open(t, [x], { answers: { x: { save: unknownSave, status: (input, n) => (gate.status ? gate.status() : statusOf(n)) } } });
  await v.type(v.labelled('组名')[0], 'g2');
  await v.click(v.buttons('保存策略')[0]);
  gate.status = () => reply.promise;
  const before = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  v.log.feed({ type: 'DELETED', id: 'rec-x', entry: entryOf(x) });
  reply.resolve(statusOf(x));
  await flush();
  assert.deepEqual(v.log.queries.slice(before).map(q => q.ref.id), ['rec-x'], '只有核对那一次读，不重连已删的节点');
  assertStaleCheck(v, 'g2');
  assert.ok(!v.text().includes('锚点：Mac'));
  await v.click(v.buttons('保存策略')[0]);
  assert.equal(v.log.calls.length, 1, '没有可连的节点，不写');
});

test('单节点核对在途时原节点被删又以同 ID 回来、重连它又没回应：迟到的核对回包不结案，不把这次失效的节点放回候选', async t => {
  const reply = deferred(), x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), gate = {};
  const v = await open(t, [x], { answers: { x: { save: unknownSave, status: (input, n) => (gate.status ? gate.status() : statusOf(n)) } } });
  await v.type(v.labelled('组名')[0], 'g2');
  await v.click(v.buttons('保存策略')[0]);
  gate.status = () => reply.promise;
  await v.click(v.buttons('核对保存结果')[0]);
  v.log.feed({ type: 'DELETED', id: 'rec-x', entry: entryOf(x) });
  await flush();
  v.host.down.add('x');
  v.log.feed({ type: 'ADDED', id: 'rec-x', entry: entryOf(x) });
  await flush();
  assert.ok(v.text().includes('没有能连上的节点'), '回来后重连它又没回应');
  const before = v.log.queries.length;
  v.host.down.delete('x');
  reply.resolve(statusOf(x));
  await flush();
  assertStaleCheck(v, 'g2');
  assert.equal(v.log.queries.length, before, '不凭这份旧回包重连');
  assert.ok(v.text().includes('没有能连上的节点') && v.text().includes('重试连接'));
  await v.click(v.buttons('保存策略')[0]);
  assert.equal(v.log.calls.length, 1, '不写');
});

// 首次连接时 Mac 的 status 在途，它的记录被删（目录回调复用这次请求）；旧回包不采纳，按最新目录接着选点，用新的读取确认后连上并载入，无需额外点击或目录变更。
test('首次连接在途时 Mac 被删、rig 可达：旧回包不采纳，接着连上 rig 并载入它的策略，零写入', async t => {
  const held = deferred(), x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] });
  const y = mutable('y', 'rig', { version: [3, 'owner-x'], spec: { other: { tiers: free([[2, 'm']]) } } });
  let reads = 0;
  const v = await open(t, [x, y], { answers: { x: { status: (input, n) => (++reads === 1 ? held.promise : statusOf(n)) } } });
  assert.ok(v.text().includes('正在连接锚点…'));
  v.log.feed({ type: 'DELETED', id: 'rec-x', entry: entryOf(x) });
  await flush();
  held.resolve(statusOf(x));
  await flush();
  assert.deepEqual(v.log.queries.map(q => [q.ref.id, q.operation]), [['rec-x', 'status'], ['rec-y', 'status']]);
  assert.ok(v.text().includes('锚点：rig') && !v.text().includes('正在连接锚点…'));
  assert.deepEqual(v.labelled('组名').map(input => input.attrs.value), ['other'], '载入 rig 的那一版');
  assert.equal(v.log.calls.length, 0);
});

for (const rejected of [false, true]) test(`首次连接在途时 Mac 被删又以同 ID 第 4 版恢复且可达：${rejected ? '单节点旧查询失败' : '旧回包不采纳'}，新查 Mac 连上并载入恢复后的第 4 版，零写入`, async t => {
  const held = deferred(), x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] });
  let reads = 0;
  const v = await open(t, rejected ? [x] : [x, Y], { answers: { x: { status: (input, n) => (++reads === 1 ? held.promise : statusOf(n)) } } });
  const old = statusOf(x);
  v.log.feed({ type: 'DELETED', id: 'rec-x', entry: entryOf(x) });
  await flush();
  Object.assign(x, { version: [4, 'owner-x'], spec: { fresh: { tiers: free([[1, 'm']]) } } });
  v.log.feed({ type: 'ADDED', id: 'rec-x', entry: entryOf(x) });
  await flush();
  assert.equal(v.log.queries.length, 1);
  assert.equal(v.labelled('组名').length, 0);
  if (rejected) held.reject(new Error('旧节点离线'));
  else held.resolve(old);
  await flush();
  assert.deepEqual(v.log.queries.map(q => [q.ref.id, q.operation]), [['rec-x', 'status'], ['rec-x', 'status']], '删除后新发的那次才算');
  assert.ok(v.text().includes('锚点：Mac') && !v.text().includes('正在连接锚点…'));
  assert.deepEqual(v.labelled('组名').map(input => input.attrs.value), ['fresh'], '载入恢复后的第 4 版，不是旧回包的第 3 版');
  await v.type(v.labelled('组名')[0], 'edited');
  assert.match(v.text(), /有尚未保存的修改/);
  assert.equal(v.log.calls.length, 0);
});

test('首次连接的单节点未被撤换：status 失败后只查一次，提示重试且不开放编辑，零写入', async t => {
  const held = deferred();
  const answers = { x: { status: () => held.promise } };
  const v = await open(t, [X], { answers });
  delete answers.x;
  held.reject(new Error('离线'));
  await flush();
  assert.deepEqual(v.log.queries.map(q => [q.ref.id, q.operation]), [['rec-x', 'status']]);
  assert.match(v.text(), /连不上任何节点，暂时不能编辑/);
  assert.equal(v.buttons('重试连接').length, 1);
  assert.equal(v.labelled('组名').length, 0);
  assert.equal(v.log.calls.length, 0);
});

// Mac 记录始终在目录里。只让重载时的 status 超时，控制 rig 的第 4 版回包和目录快照各自何时到。
const rigCurrent = node('y', 'rig', { version: [4, 'owner-y'], spec: { 'rig-current': { tiers: free([[2, 'm4']]) } } });
const editorInputs = v => ['组名', '型号'].map(label => v.labelled(label).map(input => input.attrs.value));
async function startRigReload(t, y) {
  const reply = deferred(), answers = { y: {
    status: () => reply.promise,
    save: ({ base }) => {
      if (base.generation !== 4 || base.editor !== 'owner-y') throw refused('conflict', '版本冲突');
      return { version: { generation: 5, editor: 'owner-y' } };
    },
  } };
  const v = await open(t, [X, y], { answers });
  answers.x = { status: () => { throw new Error('超时'); } };
  await v.click(v.buttons('重新加载')[0]);
  assert.deepEqual(v.log.queries.map(q => [q.ref.id, q.operation]), [['rec-x', 'status'], ['rec-x', 'status'], ['rec-y', 'status']]);
  assert.deepEqual(editorInputs(v), [['g'], ['m1', 'm2']]);
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, '');
  return { v, reply };
}

// 重载本身零写入。另点一次保存，从实际发给 rig 的请求核实完整基线和输入。
async function checkRigBase(v, source) {
  assert.equal(v.log.calls.length, 0);
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual(v.log.calls.map(c => [c.ref.id, c.operation, c.input]),
    [['rec-y', 'save', { base: versionOf(source), groups: { typing: Object.values(entryOf(source).spec.groups)[0] } }]]);
  assert.ok(v.text().includes(source === X ? '策略已被别处更新，你的修改没有保存' : '已保存，新版本是第 5 版'));
}

test('无修改稿重载遇到可转换但无效的快照，放弃和提交仍使用原基线', async t => {
  const { v, reply } = await startRigReload(t, rigCurrent);
  const entry = entryOf(rigCurrent);
  entry.spec.groups['rig-current'].paidFallback = 'false';
  v.log.feed({ type: 'MODIFIED', entry });
  reply.resolve(statusOf(rigCurrent));
  await flush();
  assert.match(v.text(), /没有重新加载.*快照无效.*重试/);
  assert.deepEqual(editorInputs(v), [['g'], ['m1', 'm2']]);
  await v.type(v.labelled('组名')[0], 'temporary');
  await v.click(v.buttons('放弃修改')[0]);
  assert.deepEqual(editorInputs(v), [['g'], ['m1', 'm2']]);
  await v.type(v.labelled('组名')[0], 'typing');
  await checkRigBase(v, X);
});

for (const retry of [true, false]) test(`无修改稿重载时 Mac 超时，rig 第 4 版缺快照，补齐后${retry ? '明确重试才载入新组与新基线' : '不重试仍按 Mac 第 3 版放弃和提交'}`, async t => {
  const y = mutable('y', 'rig', { version: [2, 'owner-y'] });
  const { v, reply } = await startRigReload(t, y);
  reply.resolve(statusOf(rigCurrent));
  await flush();
  assert.ok(v.text().includes('Mac（超时） 没有回应，已换到 rig'));
  const retained = () => {
    assert.deepEqual(editorInputs(v), [['g'], ['m1', 'm2']]);
    assert.ok(v.text().includes('没有重新加载：锚点已应用的第 4 版还没同步到本页，草稿留着，可以重试'));
    assert.ok(!v.text().includes('有尚未保存的修改'));
    assert.equal(v.buttons('重新加载')[0].attrs.disabled, undefined);
    assert.equal(v.log.queries.length, 3);
    assert.equal(v.log.calls.length, 0);
  };
  retained();
  publish(v, y, rigCurrent.version, rigCurrent.spec);
  await flush();
  retained();
  if (retry) {
    await v.click(v.buttons('重新加载')[0]);
    assert.deepEqual(v.log.queries.slice(3).map(q => [q.ref.id, q.operation]), [['rec-y', 'status']]);
    assert.deepEqual(editorInputs(v), [['rig-current'], ['m4']]);
    assert.ok(!v.text().includes('没有重新加载'));
  } else {
    await v.type(v.labelled('组名')[0], 'temporary');
    await v.click(v.buttons('放弃修改')[0]);
    assert.deepEqual(editorInputs(v), [['g'], ['m1', 'm2']]);
  }
  await v.type(v.labelled('组名')[0], 'typing');
  await checkRigBase(v, retry ? rigCurrent : X);
});

for (const edit of [false, true]) test(`无修改稿重载时 Mac 超时，rig 有匹配快照：${edit ? '回包不覆盖在途新输入' : '直接载入第 4 版'}`, async t => {
  const { v, reply } = await startRigReload(t, rigCurrent);
  if (edit) await v.type(v.labelled('组名')[0], 'typing');
  reply.resolve(statusOf(rigCurrent));
  await flush();
  assert.deepEqual(editorInputs(v), edit ? [['typing'], ['m1', 'm2']] : [['rig-current'], ['m4']]);
  if (edit) assert.ok(v.text().includes('没有重新加载：这期间草稿又有新的修改，草稿留着，可以重试'));
  else {
    assert.ok(!v.text().includes('没有重新加载'));
    await v.type(v.labelled('组名')[0], 'typing');
  }
  assert.equal(v.log.queries.length, 3);
  await checkRigBase(v, edit ? X : rigCurrent);
});

test('没改过草稿时点「重新加载」，Mac 的 status 在途时被删、rig 可达：连接接着换到 rig，但不借这次重连载入，提示可重试；再点才载入 rig 的策略', async t => {
  const held = deferred(), x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), gate = {};
  const y = mutable('y', 'rig', { version: [3, 'owner-x'], spec: { other: { tiers: free([[2, 'm']]) } } });
  const v = await open(t, [x, y], { answers: { x: { status: (input, n) => (gate.status ? gate.status() : statusOf(n)) } } });
  gate.status = () => held.promise;
  await v.click(v.buttons('重新加载')[0]);
  v.log.feed({ type: 'DELETED', id: 'rec-x', entry: entryOf(x) });
  await flush();
  held.resolve(statusOf(x));
  await flush();
  assert.ok(v.text().includes('锚点：rig'));
  assert.ok(v.text().includes('没有重新加载：锚点在这期间从目录里消失了'));
  assert.deepEqual(v.labelled('组名').map(input => input.attrs.value), ['g'], '草稿没被这次重连换掉');
  await v.click(v.buttons('重新加载')[0]);
  assert.deepEqual(v.labelled('组名').map(input => input.attrs.value), ['other']);
  assert.equal(v.log.calls.length, 0);
});

test('单节点核对触发的重连在途时原节点被删、同 ID 恢复且已不可达：旧回包不当成连上，保存不写；恢复可达后重新核对再显式保存才发一笔，带草稿与原 base', async t => {
  const held = deferred(), x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), gate = {};
  const v = await open(t, [x], { answers: { x: { save: unknownSave, status: (input, n) => (gate.status ? gate.status() : statusOf(n)) } } });
  await v.type(v.labelled('组名')[0], 'g2');
  await v.click(v.buttons('保存策略')[0]);
  let reads = 0;
  gate.status = () => (++reads === 2 ? held.promise : statusOf(x));
  const before = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(before).map(q => q.ref.id), ['rec-x', 'rec-x'], '核对一次，核对时重连一次（挂着）');
  v.log.feed({ type: 'DELETED', id: 'rec-x', entry: entryOf(x) });
  await flush();
  v.host.down.add('x');
  v.log.feed({ type: 'ADDED', id: 'rec-x', entry: entryOf(x) });
  await flush();
  held.resolve(statusOf(x));
  await flush();
  assert.ok(!v.text().includes('锚点：Mac'), '删除前发出的旧回包不当成连上');
  assert.ok(v.text().includes('没有能连上的节点') && v.text().includes('重试连接'), '恢复后重新请求仍不可达，如实显示');
  assert.equal(v.labelled('组名')[0].attrs.value, 'g2', '草稿留着');
  await v.click(v.buttons('保存策略')[0]);
  assert.equal(v.log.calls.length, 1, '不向未经有效重连的节点写');
  assertStaleCheck(v, 'g2');
  v.host.down.delete('x');
  v.log.feed({ type: 'MODIFIED', id: 'rec-x', entry: entryOf(x) });
  await flush();
  assert.ok(v.text().includes('锚点：Mac'));
  assert.equal(v.log.calls.length, 1, '恢复可达本身不写');
  const retry = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(retry).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']]);
  await endAtBase(v);
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base, Object.keys(lastSave(v.log).input.groups)], [2, 'rec-x', { generation: 3, editor: 'owner-x' }, ['g2']]);
});

test('单节点核对触发的重连在途时原节点被删、同 ID 恢复且不可达，旧回包放回前就点「保存策略」：核对期间禁止保存，仍只有首次 save；恢复可达后重新核对再显式保存才发一笔', async t => {
  const held = deferred(), x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), gate = {};
  let saves = 0;
  const v = await open(t, [x], { answers: { x: {
    save: () => { if (++saves === 1) unknownSave(); return { version: { generation: 4, editor: 'owner-x' } }; },
    status: (input, n) => (gate.status ? gate.status() : statusOf(n)),
  } } });
  await v.type(v.labelled('组名')[0], 'g2');
  await v.click(v.buttons('保存策略')[0]);
  let reads = 0;
  gate.status = () => (++reads === 2 ? held.promise : statusOf(x));
  await v.click(v.buttons('核对保存结果')[0]);
  assert.equal(v.buttons('保存策略')[0].attrs.disabled, '');
  v.log.feed({ type: 'DELETED', id: 'rec-x', entry: entryOf(x) });
  await flush();
  v.host.down.add('x');
  v.log.feed({ type: 'ADDED', id: 'rec-x', entry: entryOf(x) });
  await flush();
  const before = v.log.queries.length;
  await v.click(v.buttons('保存策略')[0]);
  assert.equal(v.log.queries.length, before, '核对期间点保存不发请求');
  assert.equal(v.log.calls.length, 1);
  held.resolve(statusOf(x));
  await flush();
  assert.equal(v.log.calls.length, 1, '删除前发出的旧回包不放行写入');
  assert.ok(!v.text().includes('锚点：Mac') && v.text().includes('没有能连上的节点') && v.text().includes('重试连接'), '不显示已连上');
  assertStaleCheck(v, 'g2');
  v.host.down.delete('x');
  v.log.feed({ type: 'MODIFIED', id: 'rec-x', entry: entryOf(x) });
  await flush();
  assert.ok(v.text().includes('锚点：Mac'));
  assert.equal(v.log.calls.length, 1, '恢复可达本身不写');
  const retry = v.log.queries.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.log.queries.slice(retry).map(q => [q.ref.id, q.operation]), [['rec-x', 'status']]);
  await endAtBase(v);
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base, Object.keys(lastSave(v.log).input.groups)], [2, 'rec-x', { generation: 3, editor: 'owner-x' }, ['g2']], '带当前草稿与原完整 base，base 没回退');
  assert.ok(v.text().includes('已保存，新版本是第 4 版'));
});

test('核对触发的重连在途时别的节点被删又恢复：不影响原节点这次重连，结束等待后再保存发往它', async t => {
  const held = deferred(), x = mutable('x', 'Mac', { local: true, version: [3, 'owner-x'] }), gate = {};
  const v = await open(t, [x, Y], { answers: { x: { save: unknownSave, status: (input, n) => (gate.status ? gate.status() : statusOf(n)) } } });
  await v.type(v.labelled('组名')[0], 'g2');
  v.host.down.add('y');
  await v.click(v.buttons('保存策略')[0]);
  assert.ok(v.text().includes('没有能连上的节点'));
  let reads = 0;
  gate.status = () => (++reads === 2 ? held.promise : statusOf(x));
  await v.click(v.buttons('核对保存结果')[0]);
  v.log.feed({ type: 'DELETED', id: 'rec-y', entry: entryOf(Y) });
  await flush();
  v.log.feed({ type: 'ADDED', id: 'rec-y', entry: entryOf(Y) });
  await flush();
  const before = v.log.queries.length;
  held.resolve(statusOf(x));
  await flush();
  assert.equal(v.log.queries.length, before, 'rig 的删除不让 Mac 的重连作废');
  assert.ok(v.text().includes('锚点：Mac'));
  await endAtBase(v);
  await v.click(v.buttons('保存策略')[0]);
  assert.deepEqual([v.log.calls.length, lastSave(v.log).ref.id, lastSave(v.log).input.base], [2, 'rec-x', { generation: 3, editor: 'owner-x' }]);
});

// 带 Key 新建时持有机已存下配置、发布目录失败（5xx）：目录里没有它的卡片，原机 /sources 读得到。
test('带 Key 新建结果未知、目录缺项：核对后按持有机 + id 给出测试与编辑入口，试连仍未决；取消、重读后从原机读当前版本编辑保存；别机同 id 不混用，目录恢复后不重复', async t => {
  const store = { 'owner-x': {}, 'owner-y': { n1: entry(8, { owner: 'owner-y', id: 'n1', name: 'rig 的 n1', configRevision: 5 }) } };
  const replies = {
    'GET /sources': (body, owner) => ({ sources: Object.values(store[owner]) }),
    'POST /sources': (body, owner) => {
      const { apiKeyAction, apiKey, createOnly, expectedRevision, ...config } = body, now = store[owner][config.id];
      if (createOnly) {
        if (now) return [400, { error: { message: `已有同 id 的来源：${config.id}` } }];
        store[owner][config.id] = { ...entry(7), ...config, baseUrl: config.baseUrl.replace(/\/+$/, ''), owner, keySet: apiKeyAction === 'set', configRevision: 1 };
        return [500, { error: { message: '配置已存下，发布目录失败' } }];
      }
      if (expectedRevision !== now?.configRevision) return [409, { error: { message: `来源 ${config.id} 已不是第 ${expectedRevision} 版，没有保存` } }];
      return (store[owner][config.id] = { ...now, name: config.name, configRevision: now.configRevision + 1 });
    },
    'POST /sources/test': (body, owner) => ({ ok: true, status: 200, models: [`${owner}-m`], latencyMs: 7 }),
  };
  const rigTwin = src(8, { ...rig, offline: false, id: 'n1', name: 'rig 的 n1', configRevision: 5 });
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: [rigTwin] }), Y], { admin: { replies } });
  const shelf = () => v.classes('card kept')[0];
  const row = () => v.page.all(n => n.attrs?.class === 'line' && n.textContent.includes('（n1 · Mac）'), shelf())[0];
  const inRow = label => v.page.all(n => n.tag === 'button' && n.textContent === label, row())[0];
  await v.click(v.buttons('新建 Source')[0]);
  await v.type(v.labelled('标识 id')[0], 'n1');
  await v.type(v.labelled('名称')[0], '我的');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://n.example.com/v1/');
  await v.type(v.labelled('API Key')[0], SECRET);
  await v.click(v.buttons('新建来源')[0]);
  assert.ok(v.text().includes('保存结果未知：配置已存下，发布目录失败'));
  assert.equal(shelf(), undefined, '核对前不凭猜测列入口');
  const before = v.admin.calls.length;
  await v.click(v.buttons('核对保存结果')[0]);
  assert.deepEqual(v.admin.calls.slice(before).map(call => [call.method, call.path, call.owner]), [['GET', '/sources', 'owner-x']], '核对只读原持有机');
  assert.ok(v.text().includes('这次保存仍未决') && v.text().includes('Key：持有机显示已配置'));
  // 目录里只有 rig 的 n1；Mac 的 n1 按持有机 + id 列在上方，可测试，编辑在未决时锁着。
  assert.ok(shelf().textContent.includes('我的（n1 · Mac）') && !shelf().textContent.includes('rig 的 n1'), shelf()?.textContent);
  assert.ok(v.text().includes('Mac 上有 1 条来源配置，其中 1 条目录里还没列出'));
  assert.equal(inRow('编辑这条来源').attrs.disabled, '', '未决时不能打开编辑');
  assert.deepEqual([v.buttons('保存')[0]?.attrs.disabled ?? v.buttons('新建来源')[0].attrs.disabled, v.labelled('目标持有机')[0].attrs.disabled, v.buttons('新建 Source')[0].attrs.disabled], ['', '', ''], '未决时保存与切换锁着');
  await v.click(inRow('测试连接'));
  assert.deepEqual(v.admin.posts().slice(1).map(call => [call.owner, call.path, call.body]), [['owner-x', '/sources/test', { id: 'n1' }]], '只传 id 给原持有机');
  assert.ok(shelf().textContent.includes('连接成功 · HTTP 200 · 7 毫秒 · 1 个型号：owner-x-m'), shelf().textContent);
  assert.ok(v.text().includes('这次保存仍未决') && v.buttons('核对保存结果').length === 1, '试连成功也不结案');
  assert.equal(v.labelled('标识 id').length, 1, '表单留着');
  assert.ok(!v.text().includes(SECRET) && v.labelled('API Key').every(box => box.value === ''), '不留 Key 原文');
  await v.click(v.buttons('核对保存结果')[0]);
  assert.ok(v.text().includes('这次保存仍未决'), '再核对仍未决');
  // 取消：入口不撤；重新读取仍找得到；别处把它改成第 2 版。
  await v.click(v.buttons('取消')[0]);
  assert.equal(v.labelled('标识 id').length, 0);
  store['owner-x'].n1 = { ...store['owner-x'].n1, name: '别处改的', configRevision: 2 };
  await v.click(v.buttons('重新读取')[0]);
  assert.ok(shelf().textContent.includes('别处改的（n1 · Mac）'), '重读后按原机当前名称列出');
  await v.click(v.buttons('刷新')[0]);
  assert.ok(row(), '刷新后入口还在');
  // rig 的同 id 来源仍是它自己的卡片，测试发 rig。
  await v.click(inCard(v, cardOf(v, 'rig 的 n1'), '测试连接')[0]);
  assert.deepEqual(v.admin.posts().at(-1).owner, 'owner-y');
  // 显式编辑才从原机读当前第 2 版，保存带第 2 版。
  await v.click(inRow('编辑这条来源'));
  assert.deepEqual([v.admin.last().method, v.admin.last().owner, v.admin.last().path], ['GET', 'owner-x', '/sources']);
  assert.ok(v.text().includes('编辑 n1') && v.text().includes('写入目标持有机：Mac'));
  assert.equal(v.labelled('名称')[0].attrs.value, '别处改的');
  await v.type(v.labelled('名称')[0], '我的改名');
  await v.click(v.buttons('保存')[0]);
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body.id, call.body.createOnly, call.body.expectedRevision, call.body.apiKeyAction]), [
    ['owner-x', '/sources', 'n1', true, undefined, 'set'], ['owner-x', '/sources/test', 'n1', undefined, undefined, undefined],
    ['owner-y', '/sources/test', 'n1', undefined, undefined, undefined], ['owner-x', '/sources', 'n1', undefined, 2, 'keep']], '核对、取消、刷新、测试与打开编辑都不写');
  assert.deepEqual([store['owner-x'].n1.configRevision, store['owner-x'].n1.name, store['owner-y'].n1.configRevision], [3, '我的改名', 5]);
  assert.ok(shelf().textContent.includes('我的改名（n1 · Mac）'));
  // 目录补上 Mac 的 n1：入口撤下，两台的 n1 各一张卡片，不重复。
  v.nodes[0].sources = [rigTwin, src(7, { id: 'n1', name: '我的改名', configRevision: 3 })];
  await v.click(v.buttons('刷新')[0]);
  assert.equal(shelf(), undefined, '目录恢复后不重复列出');
  assert.deepEqual(cards(v).map(card => card.textContent.split(' · ')[0]).filter(text => text.includes('n1')).length, 2);
  assert.ok(v.text().includes('Mac 上有 1 条来源配置') && !v.text().includes('目录里还没列出'));
});

// 持有机的 GET /sources 按队列答：队首是 503 就回 503，是 deferred 就挂着等测试放行（放行值同回答），队列空了照 store 答。
const plannedGet = (store, plan) => (body, owner) => {
  const step = plan[owner]?.shift();
  if (step === 503) return [503, { error: { message: '持有机暂不可用' } }];
  return step ? step.promise : { sources: Object.values(store[owner]) };
};

// 挂起核对或编辑的读取，显式删除同机的 s2，让删除后的重读先返回。
async function reverseSourceReads(t) {
  const stored = [entry(1, { configRevision: 3 }), entry(2)], plan = [], early = deferred();
  const replies = {
    'GET /sources': plannedGet({ 'owner-x': stored }, { 'owner-x': plan }),
    'POST /sources': lossyHolder(stored),
    'POST /sources/delete': body => {
      stored.splice(stored.findIndex(item => item.id === body.target.id), 1);
      return { deleted: true };
    },
  };
  const v = await openSources(t, undefined, { admin: { replies } });
  const edit = () => inCard(v, cardOf(v, 'A 聊天'), '编辑')[0];
  async function reverse(button, old) {
    const before = v.admin.calls.length;
    plan.push(early);
    await v.click(button);
    await v.click(inCard(v, cardOf(v, 'B 响应'), '删除')[0]);
    await v.click(inCard(v, cardOf(v, 'B 响应'), '删除这条来源')[0]);
    early.resolve({ sources: old });
    await flush();
    assert.deepEqual(v.admin.calls.slice(before).map(call => [call.owner, call.method, call.path, call.body]), [
      ['owner-x', 'GET', '/sources', undefined],
      ['owner-x', 'POST', '/sources/delete', { target: { id: 's2', expectedRevision: 1 } }],
      ['owner-x', 'GET', '/sources', undefined],
    ], '核对或打开编辑只读原机一次，只有显式删除 s2 写入并触发一次重读');
  }
  return { v, stored, edit, reverse };
}

test('来源逆序读取：带 Key 新建后新列表已见配置，旧核对缺项不解锁、不推断 Key 生效', async t => {
  const { v, stored, reverse } = await reverseSourceReads(t);
  const old = [...stored];
  await v.click(v.buttons('新建 Source')[0]);
  await v.type(v.labelled('标识 id')[0], 'n1');
  await v.type(v.labelled('名称')[0], '我的');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://n.example.com/v1');
  await v.type(v.labelled('API Key')[0], SECRET);
  await v.click(v.buttons('新建来源')[0]);
  assert.equal(v.labelled('API Key')[0].value, '');
  assert.deepEqual(v.admin.posts().map(({ owner, body }) => [owner, body.id, body.createOnly, body.apiKeyAction]), [['owner-x', 'n1', true, 'set']]);
  await reverse(v.buttons('核对保存结果')[0], old);
  assert.ok(v.text().includes('我的（n1 · Mac）'));
  assert.ok(!v.text().includes('没有这次保存，可以再保存'));
  assert.ok(v.text().includes('公开字段与这次提交的一致；Key：持有机显示已配置') && v.text().includes('这次保存仍未决'));
  assert.deepEqual(v.buttons('核对保存结果').map(button => button.attrs.disabled), [undefined]);
  assert.deepEqual([v.buttons('新建来源')[0].attrs.disabled, v.labelled('目标持有机')[0].attrs.disabled, v.labelled('名称')[0].attrs.value], ['', '', '我的']);
  assert.ok(!v.text().includes(SECRET) && v.labelled('API Key')[0].value === '');
});

test('来源逆序读取：编辑保留 Key，新列表已见不同的第 5 版，旧核对第 4 版与提交一致也不结案为成功', async t => {
  const { v, stored, edit, reverse } = await reverseSourceReads(t);
  await v.click(edit());
  await v.type(v.labelled('名称')[0], '我的修改');
  await v.click(v.buttons('保存')[0]);
  assert.deepEqual(v.admin.posts().map(({ owner, body }) => [owner, body.id, body.expectedRevision, body.apiKeyAction]), [['owner-x', 's1', 3, 'keep']]);
  const old = [...stored];
  assert.equal(old[0].configRevision, 4);
  stored[0] = entry(1, { name: '别处修改', configRevision: 5 });
  await reverse(v.buttons('核对保存结果')[0], old);
  assert.ok(v.text().includes('Mac 上的「s1」是配置第 5 版，与这次提交的不一致，没法确认这次保存'));
  assert.ok(!v.text().includes('核对结果：已保存'));
  assert.deepEqual([v.labelled('名称')[0].attrs.value, v.buttons('核对保存结果').length, v.buttons('保存')[0].attrs.disabled], ['我的修改', 0, undefined]);
});

for (const missing of [false, true]) test(`来源逆序读取：打开编辑时新列表已${missing ? '确认缺项' : '更新配置'}，旧读取不填回第 3 版`, async t => {
  const { v, stored, edit, reverse } = await reverseSourceReads(t);
  const old = [...stored];
  if (missing) stored.shift();
  else stored[0] = entry(1, { name: '最新名称', configRevision: 5 });
  await reverse(edit(), old);
  if (missing) {
    assert.equal(v.labelled('标识 id').length, 0);
    assert.ok(v.text().includes('Mac 上没有读到「A 聊天」的配置'));
  } else {
    assert.deepEqual([v.labelled('标识 id')[0].attrs.value, v.labelled('名称')[0].attrs.value], ['s1', '最新名称']);
    assert.ok(v.text().includes('写入目标持有机：Mac'));
  }
});

test('带 Key 新建结果未决、目录缺项、核对到配置后：重读、再核对、打开编辑遇 503 都保留上次读取的测试与编辑入口并标明，不结案、不拿缓存开表单；恢复后照常，有效读取确认缺项才撤', async t => {
  const store = { 'owner-x': {}, 'owner-y': {} }, plan = { 'owner-x': [] };
  const replies = {
    'GET /sources': plannedGet(store, plan),
    'POST /sources': (body, owner) => {
      const { apiKeyAction, apiKey, createOnly, expectedRevision, ...config } = body;
      store[owner][config.id] = { ...entry(7), ...config, owner, keySet: apiKeyAction === 'set', configRevision: 1 };
      return [500, { error: { message: '配置已存下，发布目录失败' } }];
    },
  };
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: [] }), Y], { admin: { replies } });
  const shelf = () => v.classes('card kept')[0];
  const row = () => v.page.all(n => n.attrs?.class === 'line' && n.textContent.includes('（n1 · Mac）'), shelf())[0];
  const inRow = label => v.page.all(n => n.tag === 'button' && n.textContent === label, row())[0];
  const STALE = '上次读取的结果';
  await v.click(v.buttons('新建 Source')[0]);
  await v.type(v.labelled('标识 id')[0], 'n1');
  await v.type(v.labelled('名称')[0], '我的');
  await v.type(v.labelled('接口地址 baseUrl')[0], 'https://n.example.com/v1');
  await v.type(v.labelled('API Key')[0], SECRET);
  await v.click(v.buttons('新建来源')[0]);
  await v.click(v.buttons('核对保存结果')[0]);
  assert.ok(row() && !row().textContent.includes(STALE), '核对读到配置后列出入口');
  const gets = () => v.admin.calls.filter(call => call.method === 'GET').map(call => call.owner);
  const before = gets().length;
  // 重新读取 503：写出失败，入口留着、标明是上次读取的结果，测试照常可点。
  plan['owner-x'].push(503);
  await v.click(v.buttons('重新读取')[0]);
  assert.ok(v.text().includes('读不到 Mac 的配置：持有机暂不可用'));
  assert.ok(row()?.textContent.includes(STALE), shelf()?.textContent);
  assert.equal(inRow('测试连接').attrs.disabled, undefined);
  // 再核对 503：仍未决，不结案。
  plan['owner-x'].push(503);
  await v.click(v.buttons('核对保存结果')[0]);
  assert.ok(v.text().includes('核对失败：读不到 Mac 的配置（持有机暂不可用），保存结果仍未知，可以再核对'));
  assert.deepEqual([v.labelled('标识 id').length, v.buttons('核对保存结果').length, v.buttons('新建来源')[0].attrs.disabled], [1, 1, ''], '未决、锁着');
  assert.ok(row()?.textContent.includes(STALE));
  // 取消后打开编辑 503：不拿缓存开表单，入口留着可重试。
  await v.click(v.buttons('取消')[0]);
  plan['owner-x'].push(503);
  await v.click(inRow('编辑这条来源'));
  assert.ok(v.text().includes('读不到 Mac 上的配置：持有机暂不可用'));
  assert.equal(v.labelled('标识 id').length, 0, '读取失败不开表单');
  assert.ok(row()?.textContent.includes(STALE) && inRow('编辑这条来源').attrs.disabled === undefined, '可重试');
  // 原机恢复，期间别处改成第 2 版：重试编辑从原机读到第 2 版，标记撤掉。
  store['owner-x'].n1 = { ...store['owner-x'].n1, name: '别处改的', configRevision: 2 };
  await v.click(inRow('编辑这条来源'));
  assert.equal(v.labelled('名称')[0].attrs.value, '别处改的');
  assert.ok(v.text().includes('编辑 n1') && !row().textContent.includes(STALE));
  await v.click(v.buttons('取消')[0]);
  // 另一会话删掉：失败的读取不撤，有效读取确认没有了才撤。
  delete store['owner-x'].n1;
  plan['owner-x'].push(503);
  await v.click(v.buttons('重新读取')[0]);
  assert.ok(row()?.textContent.includes(STALE), '读取失败不当作消失');
  await v.click(v.buttons('重新读取')[0]);
  assert.equal(shelf(), undefined, '有效读取确认缺项才撤');
  assert.deepEqual(gets().slice(before), Array(6).fill('owner-x'), '每次重读、核对、编辑都只读原持有机一次');
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path]), [['owner-x', '/sources']], '全程只有那一次新建');
});

test('删除确认后撤掉同机同 ID 的旧配置入口：目录先撤卡片、重读挂起或 503、删除前发出的旧列表迟到都不让它重现；同机别的条目与异机同 ID 保留，新读取确认重建后按当前配置展示', async t => {
  const store = {
    'owner-x': { s1: entry(1, { name: 'A 聊天' }), s2: entry(2, { name: 'B 响应' }), n2: entry(9, { id: 'n2', name: '未发布' }) },
    'owner-y': { s1: entry(1, { owner: 'owner-y', name: 'rig 的 s1' }) },
  }, plan = { 'owner-x': [], 'owner-y': [] };
  let unsure = false;
  const replies = {
    'GET /sources': plannedGet(store, plan),
    'POST /sources/delete': (body, owner) => {
      delete store[owner][body.target.id];
      return unsure ? [502, { error: { message: '网关超时' } }] : { id: body.target.id, deleted: true };
    },
  };
  const directory = [src(1, { name: 'A 聊天' }), src(2, { name: 'B 响应' })];
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: [...directory] }), Y], { admin: { replies } });
  const shelf = () => v.classes('card kept')[0]?.textContent ?? '';
  await v.pick(v.labelled('目标持有机')[0], 'owner-y');
  await v.pick(v.labelled('目标持有机')[0], 'owner-x');
  assert.ok(shelf().includes('未发布（n2 · Mac）') && shelf().includes('rig 的 s1（s1 · rig）') && !shelf().includes('（s1 · Mac）'), shelf());
  // 删除前发出的旧列表挂着；确认删除，目录先撤卡片、重读挂着。
  const old = deferred(), again = deferred();
  plan['owner-x'].push(old);
  await v.click(v.buttons('重新读取')[0]);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  plan['owner-x'].push(again);
  v.nodes[0].sources = directory.filter(item => item.id !== 's1');
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  assert.ok(v.text().includes('已删除「A 聊天」（Mac）'));
  assert.ok(!cards(v).some(card => card.textContent.includes('A 聊天')), '目录已撤卡片');
  assert.ok(!shelf().includes('（s1 · Mac）'), `重读未完成时不重现：${shelf()}`);
  again.resolve([503, { error: { message: '持有机暂不可用' } }]);
  await flush();
  assert.ok(v.text().includes('读不到 Mac 的配置：持有机暂不可用'));
  assert.ok(!shelf().includes('（s1 · Mac）'), `重读失败也不重现：${shelf()}`);
  old.resolve({ sources: [entry(1, { name: 'A 聊天' }), entry(9, { id: 'n2', name: '未发布' })] });
  await flush();
  assert.ok(!shelf().includes('（s1 · Mac）'), `旧列表迟到也不重现：${shelf()}`);
  assert.ok(shelf().includes('未发布（n2 · Mac）') && shelf().includes('rig 的 s1（s1 · rig）'), '同机别的条目与异机同 ID 保留');
  // 未决删除：原机其实已删，目录先撤卡片；核对确认没有了才结案，之后重读失败也不重现。
  unsure = true;
  await v.click(inCard(v, cardOf(v, 'B 响应'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'B 响应'), '删除这条来源')[0]);
  v.nodes[0].sources = [];
  await v.click(v.buttons('刷新')[0]);
  plan['owner-x'].push('', 503);   // 核对照常读到没有，随后的重读 503
  await v.click(v.buttons('核对删除结果')[0]);
  assert.ok(v.text().includes('核对结果：Mac 上已没有「B 响应」'));
  assert.ok(!shelf().includes('（s2 · Mac）'), `核对确认已删后不重现：${shelf()}`);
  // 之后的新读取确认 s1 被重建：按当前配置展示。
  store['owner-x'].s1 = entry(1, { name: 'A 重建', configRevision: 4 });
  await v.click(v.buttons('重新读取')[0]);
  assert.ok(shelf().includes('A 重建（s1 · Mac）') && shelf().includes('未发布（n2 · Mac）'), shelf());
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body]),
    [['owner-x', '/sources/delete', { target: { id: 's1', expectedRevision: 1 } }], ['owner-x', '/sources/delete', { target: { id: 's2', expectedRevision: 1 } }]], '只有两次确认的删除');
});

test('目录缺项、列表缓存第 3 版、删除 409 后核对读到改名的第 4 版：保留后的重读 503，入口仍按第 4 版名称显示并标明读取失败；之后有效读取照常改名或撤下，编辑仍须读到原机当前版本', async t => {
  const { store, down, replies } = keptMachines();
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: [...SOURCES] }), Y], { admin: { replies } });
  const shelf = () => v.classes('card kept')[0]?.textContent ?? '';
  const STALE = '上次读取的结果，最近一次读取失败';
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  store['owner-x'].s1 = { ...store['owner-x'].s1, name: 'A 第四版', configRevision: 4 };
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  v.nodes[0].sources = v.nodes[0].sources.filter(item => !(item.owner === 'owner-x' && item.id === 's1'));
  await v.click(v.buttons('刷新')[0]);
  assert.ok(shelf().includes('A 聊天（s1 · Mac）'), '目录缺项时先按缓存的第 3 版列出');
  await v.click(v.buttons('核对删除结果')[0]);
  down.add('owner-x');
  const before = v.admin.calls.length;
  await v.click(v.buttons('保留此来源')[0]);
  assert.ok(v.text().includes('已结束删除，保留 Mac 上的「A 第四版」（s1，配置第 4 版）'));
  assert.ok(v.text().includes('读不到 Mac 的配置：持有机暂不可用'));
  assert.ok(shelf().includes(`A 第四版（s1 · Mac）${STALE}`) && !shelf().includes('A 聊天（s1 · Mac）'), `入口与保留提示同名：${shelf()}`);
  assert.deepEqual(v.admin.calls.slice(before).map(call => [call.method, call.owner]), [['GET', 'owner-x']], '保留只重读原机一次');
  // 读取失败时编辑不开表单，入口留着可重试。
  await v.click(v.page.all(n => n.tag === 'button' && n.textContent === '编辑这条来源', v.classes('card kept')[0])[0]);
  assert.ok(v.text().includes('读不到 Mac 上的配置：持有机暂不可用') && v.labelled('标识 id').length === 0);
  assert.ok(shelf().includes(`A 第四版（s1 · Mac）${STALE}`));
  // 恢复后别处改成第 5 版：有效读取更新名称、撤掉失败标记；编辑读到第 5 版。
  down.delete('owner-x');
  store['owner-x'].s1 = { ...store['owner-x'].s1, name: 'A 第五版', configRevision: 5 };
  await v.click(v.buttons('重新读取')[0]);
  assert.ok(shelf().includes('A 第五版（s1 · Mac）') && !shelf().includes(STALE), shelf());
  await v.click(v.page.all(n => n.tag === 'button' && n.textContent === '编辑这条来源', v.classes('card kept')[0])[0]);
  assert.equal(v.labelled('名称')[0].attrs.value, 'A 第五版');
  await v.click(v.buttons('取消')[0]);
  // 另一会话删掉：有效读取确认缺项才撤。
  delete store['owner-x'].s1;
  await v.click(v.buttons('重新读取')[0]);
  assert.ok(!shelf().includes('（s1 · Mac）'), shelf());
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body]), [['owner-x', '/sources/delete', { target: { id: 's1', expectedRevision: 3 } }]], '只有那一次被拒的删除');
});

async function checkedFourthRevision(t) {
  const { store, replies, down } = keptMachines();
  const v = await openSources(t, undefined, { admin: { replies } });
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  store['owner-x'].s1 = entry(1, { name: 'A 第四版', configRevision: 4 });
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  await v.click(v.buttons('核对删除结果')[0]);
  assert.match(unsettledPanel(v), /Mac 上「A 第四版」（s1）现在是配置第 4 版.*持有机按版本拒绝/);
  const writes = () => v.admin.posts().map(call => [call.owner, call.path, call.body.target]);
  return { v, mac: store['owner-x'], down, writes };
}

test('409 核对第 4 版后重读到改名的第 5 版：取消后新开再删确认只发第 5 版', async t => {
  const { v, mac, writes } = await checkedFourthRevision(t);
  await v.click(v.buttons('再次删除…')[0]);
  const staleDelete = inPanel(v, '删除这条来源')[0], staleCancel = inPanel(v, '取消')[0];
  await v.click(staleCancel);
  mac.s1 = entry(1, { name: '改名第 5 版', configRevision: 5 });
  await v.click(v.buttons('重新读取')[0]);
  const panel = unsettledPanel(v);
  await v.click(v.buttons('再次删除…')[0]);
  await v.click(staleDelete);
  await v.click(staleCancel);
  assert.deepEqual(writes(), [['owner-x', '/sources/delete', { id: 's1', expectedRevision: 3 }]]);
  assert.match(unsettledPanel(v), /再删一次 Mac 上的「改名第 5 版」（s1，配置第 5 版）？/);
  assert.match(panel, /Mac 上「改名第 5 版」（s1）现在是配置第 5 版.*确认后删第 5 版/);
  await v.click(inPanel(v, '删除这条来源')[0]);
  assert.deepEqual(writes().slice(1), [['owner-x', '/sources/delete', { id: 's1', expectedRevision: 5 }]]);
  assert.equal(mac.s1, undefined);
});

test('409 核对第 4 版后重读确认缺项：不再提供再删确认，旧按钮无效，保留出口仍在', async t => {
  const { v, mac, down, writes } = await checkedFourthRevision(t);
  down.add('owner-x');
  await v.click(v.buttons('重新读取')[0]);
  assert.match(unsettledPanel(v), /现在是配置第 4 版/);
  const stale = v.buttons('再次删除…')[0];
  down.delete('owner-x');
  delete mac.s1;
  await v.click(v.buttons('重新读取')[0]);
  await v.click(stale);
  assert.deepEqual([v.buttons('再次删除…').length, inPanel(v, '删除这条来源').length, v.buttons('保留此来源').length], [0, 0, 1]);
  assert.match(unsettledPanel(v), /Mac 上已没有/);
  assert.doesNotMatch(unsettledPanel(v), /配置第 4 版/);
  assert.deepEqual(writes(), [['owner-x', '/sources/delete', { id: 's1', expectedRevision: 3 }]]);
});

test('409 核对第 4 版后先打开再删确认再重读到第 5 版：仍按第 4 版提交', async t => {
  const { v, mac, writes } = await checkedFourthRevision(t);
  await v.click(v.buttons('再次删除…')[0]);
  mac.s1 = entry(1, { name: '改名第 5 版', configRevision: 5 });
  await v.click(v.buttons('重新读取')[0]);
  assert.match(unsettledPanel(v), /再删一次 Mac 上的「A 第四版」（s1，配置第 4 版）？/);
  assert.equal(writes().length, 1);
  await v.click(inPanel(v, '删除这条来源')[0]);
  assert.deepEqual(writes().slice(1), [['owner-x', '/sources/delete', { id: 's1', expectedRevision: 4 }]]);
  assert.equal(mac.s1.configRevision, 5);
});

test('核对读到第 4 版后、保留前手动重读到改名的第 5 版：点「保留此来源」不把较早的核对结果当新读取，自动重读挂起时与 503 后入口都保持第 5 版名称并标明失败', async t => {
  const { store, replies } = keptMachines(), get = replies['GET /sources'];
  let held = null;   // 置上时，下一次读 Mac 挂住，由测试放行
  replies['GET /sources'] = (body, owner) => { if (held && owner === 'owner-x') { const gate = held; held = null; return gate.promise; } return get(body, owner); };
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: [...SOURCES] }), Y], { admin: { replies } });
  const shelf = () => v.classes('card kept')[0]?.textContent ?? '';
  const STALE = '上次读取的结果，最近一次读取失败';
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  store['owner-x'].s1 = { ...store['owner-x'].s1, name: 'A 第四版', configRevision: 4 };
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  v.nodes[0].sources = v.nodes[0].sources.filter(item => !(item.owner === 'owner-x' && item.id === 's1'));
  await v.click(v.buttons('刷新')[0]);
  await v.click(v.buttons('核对删除结果')[0]);
  store['owner-x'].s1 = { ...store['owner-x'].s1, name: 'A 第五版', configRevision: 5 };
  await v.click(v.buttons('重新读取')[0]);
  assert.ok(shelf().includes('A 第五版（s1 · Mac）'), shelf());
  const before = v.admin.calls.length, gate = deferred();
  held = gate;
  await v.click(v.buttons('保留此来源')[0]);
  assert.ok(shelf().includes('A 第五版（s1 · Mac）') && !shelf().includes('A 第四版'), `重读中：${shelf()}`);
  gate.resolve([503, { error: { message: '持有机暂不可用' } }]);
  await flush();
  assert.ok(v.text().includes('读不到 Mac 的配置：持有机暂不可用'));
  assert.ok(shelf().includes(`A 第五版（s1 · Mac）${STALE}`) && !shelf().includes('A 第四版'), `503 后：${shelf()}`);
  assert.deepEqual(v.admin.calls.slice(before).map(call => [call.method, call.owner, call.path]), [['GET', 'owner-x', '/sources']], '保留只重读原机一次');
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body]), [['owner-x', '/sources/delete', { target: { id: 's1', expectedRevision: 3 } }]], '只有那一次被拒的删除');
});

// Mac 上 s1（第 1 版）、s2 在目录里，n2 只在持有机上；rig 上另有同 ID 的 s1。删除按版本条件写，前 `timeouts` 次成功的删除回 504（其实已删）；GET 按 plan 排队（见 plannedGet）。
function sameIdMachines(timeouts = 0) {
  const store = {
    'owner-x': { s1: entry(1, { name: 'A 聊天' }), s2: entry(2, { name: 'B 响应' }), n2: entry(9, { id: 'n2', name: '未发布' }) },
    'owner-y': { s1: entry(1, { owner: 'owner-y', name: 'rig 的 s1' }) },
  }, plan = { 'owner-x': [], 'owner-y': [] };
  let slow = timeouts;
  const replies = {
    'GET /sources': plannedGet(store, plan),
    'POST /sources/delete': (body, owner) => {
      const now = store[owner][body.target.id];
      if (!now) return [404, { error: { message: `没有这个 Source：${body.target.id}` } }];
      if (now.configRevision !== body.target.expectedRevision) return [409, { error: { message: '版本不符，没有删除' } }];
      delete store[owner][body.target.id];
      if (slow) { slow--; return [504, { error: { message: '网关超时' } }]; }
      return { id: body.target.id, deleted: true };
    },
  };
  return { store, plan, replies };
}
async function openSameId(t, replies) {
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: [src(1, { name: 'A 聊天' }), src(2, { name: 'B 响应' })] }), Y], { admin: { replies } });
  await v.pick(v.labelled('目标持有机')[0], 'owner-y');
  await v.pick(v.labelled('目标持有机')[0], 'owner-x');
  const shelf = () => v.classes('card kept')[0]?.textContent ?? '';
  // 「持有机上已有、目录里还没列出的来源」里某一条的按钮。
  const shelfAct = (who, label) => { const line = v.page.all(n => n.attrs?.class === 'line' && n.textContent.includes(who), v.classes('card kept')[0])[0]; return line ? v.page.all(n => n.tag === 'button' && n.textContent === label, line)[0] : undefined; };
  return Object.assign(v, { shelf, shelfAct });
}

for (const scenario of ['retry-success', 'withdrawn-conflict', 'withdrawn-unknown']) test(`删除进度：${scenario}`, async t => {
  const { store, replies } = sameIdMachines(), mac = store['owner-x'];
  const original = src(1, { name: 'A 聊天' }), rebuilt = src(1, { name: 'A 重建', configRevision: 2 });
  const peer = src(7, { ...rig, id: 's1', name: 'rig 的 s1' });
  const retry = scenario === 'retry-success', unknown = scenario === 'withdrawn-unknown';
  const ack = deferred(), remove = replies['POST /sources/delete'];
  replies['POST /sources/delete'] = async (body, owner) => {
    if (body.target.expectedRevision === (retry ? 2 : 1)) await ack.promise;
    return unknown ? [500, { error: { message: '删除失败' } }] : remove(body, owner);
  };
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: [original, peer] }), Y], { admin: { replies } });
  v.admin.calls.length = 0;
  const requests = () => v.admin.calls.map(c => [c.owner, c.method, c.path, c.body]);
  const post = revision => ['owner-x', 'POST', '/sources/delete', { target: { id: 's1', expectedRevision: revision } }];
  const read = ['owner-x', 'GET', '/sources', undefined];
  const busy = async (target, listed) => {
    const onCard = target === listed;
    assert.equal(v.buttons('删除中…').length, 1);
    const card = listed && cardOf(v, listed.name);
    const place = onCard ? v.page.all(n => n.attrs?.class === 'confirm', card)[0] : v.classes('card unsettled')[0];
    assert.ok(place);
    assert.equal(inCard(v, place, '删除中…').length, 1);
    assert.ok(place.textContent.includes(target.name) && place.textContent.includes('配置第 ' + target.configRevision + ' 版'));
    assert.match(place.textContent, /s1.*Mac/);
    if (onCard) assert.equal(unsettledPanel(v), '');
    else if (card) assert.equal(inCard(v, card, '取消').length, 0);
    for (const label of ['核对删除结果', '再次删除…', '保留此来源', '删除这条来源']) assert.equal(v.buttons(label).length, 0);
    const locked = [v.buttons('删除中…')[0]];
    if (onCard) locked.push(inCard(v, card, '取消')[0]);
    if (card) {
      assert.equal(inCard(v, card, '删除').length, 0);
      locked.push(inCard(v, card, '编辑')[0]);
    }
    for (const button of locked) {
      assert.equal(button.attrs.disabled, '');
      await v.click(button);
    }
    for (const label of ['编辑', '删除']) assert.equal(inCard(v, cardOf(v, peer.name), label)[0].attrs.disabled, undefined);
    assert.deepEqual(requests(), retry ? [post(1), read, post(2)] : [post(1)]);
  };
  await v.click(inCard(v, cardOf(v, original.name), '删除')[0]);
  if (retry) mac.s1 = entry(1, rebuilt);
  await v.click(v.buttons('删除这条来源')[0]);
  if (retry) {
    assert.match(unsettledPanel(v), /已不是确认时的配置第 1 版/);
    await v.click(v.buttons('核对删除结果')[0]);
    await v.click(v.buttons('再次删除…')[0]);
    assert.match(unsettledPanel(v), /再删一次 Mac 上的「A 重建」.*配置第 2 版/);
    await v.click(inPanel(v, '删除这条来源')[0]);
    await busy(rebuilt, original);
    ack.resolve();
    await flush();
    assert.equal(v.buttons('删除中…').length, 0);
    assert.equal(unsettledPanel(v), '');
    assert.match(v.text(), /已删除「A 重建」/);
    assert.deepEqual(requests(), [post(1), read, post(2), read]);
    return;
  }
  await busy(original, original);
  for (const listed of [null, original, unknown ? null : rebuilt]) {
    if (listed === rebuilt) mac.s1 = entry(1, rebuilt);
    v.nodes[0].sources = listed ? [listed, peer] : [peer];
    await v.click(v.buttons('刷新')[0]);
    assert.equal(cards(v).length, listed ? 2 : 1);
    await busy(original, listed);
  }
  ack.resolve();
  await flush();
  assert.equal(v.buttons('删除中…').length, 0);
  assert.match(unsettledPanel(v), unknown ? /删除结果未知/ : /已不是确认时的配置第 1 版/);
  assert.equal(v.buttons('核对删除结果').length, 1);
  await v.click(v.buttons('核对删除结果')[0]);
  if (unknown) {
    assert.match(unsettledPanel(v), /Mac 上「A 聊天」.*配置第 1 版.*删除未完成/);
    assert.equal(v.buttons('保留此来源').length, 0);
    await v.click(v.buttons('再次删除…')[0]);
    assert.match(unsettledPanel(v), /再删一次 Mac 上的「A 聊天」.*配置第 1 版/);
    await v.click(inPanel(v, '取消')[0]);
    assert.equal(v.buttons('核对删除结果').length, 1);
  } else {
    await v.click(v.buttons('保留此来源')[0]);
    assert.match(v.text(), /已结束删除，保留 Mac 上的「A 重建」.*配置第 2 版/);
    assert.equal(inCard(v, cardOf(v, rebuilt.name), '编辑')[0].attrs.disabled, undefined);
    assert.equal(unsettledPanel(v), '');
  }
  // 保留后按原流程重读一次列表。
  assert.deepEqual(requests(), unknown ? [post(1), read] : [post(1), read, read]);
});

for (const listed of [false, true]) test(`delete-rebuilt：第 1 版已删但回执丢失，保留第 2 版，从${listed ? '普通卡片' : '目录缺项入口'}重新编辑`, async t => {
  const { store, replies } = sameIdMachines(1);
  const v = await openSameId(t, replies);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '编辑')[0]);
  await v.type(v.labelled('名称')[0], '旧稿');
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  assert.equal(store['owner-x'].s1, undefined);
  assert.ok(unsettledPanel(v).includes('删除结果未知：网关超时'));
  const rebuilt = entry(1, { name: 'A 重建', configRevision: 2, keySet: true });
  store['owner-x'].s1 = rebuilt;
  v.nodes[0].sources = v.nodes[0].sources.filter(item => item.id !== 's1');
  if (listed) v.nodes[0].sources.push(src(1, { name: rebuilt.name, configRevision: 2 }));
  await v.click(v.buttons('刷新')[0]);
  const edit = () => listed ? inCard(v, cardOf(v, 'A 重建'), '编辑')[0] : v.shelfAct('A 重建（s1 · Mac）', '编辑这条来源');
  const before = v.admin.calls.length;
  await v.click(v.buttons('核对删除结果')[0]);
  assert.deepEqual([v.buttons('保留此来源').length, v.buttons('再次删除…').length, edit().attrs.disabled, v.buttons('保存')[0].attrs.disabled], [1, 1, '', '']);
  assert.match(unsettledPanel(v), /配置第 2 版.*此前的删除结果仍不明.*版本条件.*不会删除这一版/);
  await v.click(v.buttons('再次删除…')[0]);
  assert.ok(unsettledPanel(v).includes('再删一次 Mac 上的「A 重建」（s1，配置第 2 版）？'));
  const stale = inPanel(v, '删除这条来源')[0];
  await v.click(inPanel(v, '取消')[0]);
  await v.click(stale);
  assert.equal(v.buttons('保留此来源').length, 1);
  await v.click(v.buttons('保留此来源')[0]);
  assert.match(v.text(), /已结束删除，保留 Mac 上的「A 重建」.*此前的删除结果仍不明/);
  assert.ok(!v.text().includes('这次没有删除任何东西'));
  assert.deepEqual([v.classes('card unsettled').length, edit().attrs.disabled, v.labelled('名称')[0].attrs.value], [0, undefined, '旧稿']);
  await v.click(edit());
  assert.equal(v.labelled('名称')[0].attrs.value, 'A 重建');
  assert.deepEqual(v.admin.calls.slice(before).map(c => [c.method, c.owner, c.path]), Array(3).fill(['GET', 'owner-x', '/sources']));
  assert.deepEqual(v.admin.posts().map(c => [c.owner, c.path, c.body]), [['owner-x', '/sources/delete', { target: { id: 's1', expectedRevision: 1 } }]]);
  await v.type(v.labelled('名称')[0], '新版修改');
  await v.click(v.buttons('保存')[0]);
  assert.deepEqual(v.admin.posts().slice(1).map(({ owner, path, body }) => [owner, path, body.id, body.name, body.expectedRevision, body.apiKeyAction]),
    [['owner-x', '/sources', 's1', '新版修改', 2, 'keep']]);
});

test('保留 Mac 上重建的 s1 不结束 s2 的未决删除，也不替换 rig 上同 ID 的草稿', async t => {
  const { store, replies } = sameIdMachines(2);
  const v = await openSameId(t, replies);
  await v.click(v.shelfAct('rig 的 s1（s1 · rig）', '编辑这条来源'));
  await v.type(v.labelled('名称')[0], 'rig 草稿');
  for (const name of ['A 聊天', 'B 响应']) {
    await v.click(inCard(v, cardOf(v, name), '删除')[0]);
    await v.click(inCard(v, cardOf(v, name), '删除这条来源')[0]);
  }
  store['owner-x'].s1 = entry(1, { name: 'A 重建', configRevision: 2 });
  await v.click(v.buttons('核对删除结果')[0]);
  await v.click(v.buttons('保留此来源')[0]);
  assert.deepEqual([v.buttons('核对删除结果').length, inCard(v, cardOf(v, 'B 响应'), '编辑')[0].attrs.disabled], [1, '']);
  assert.match(unsettledPanel(v), /B 响应.*删除结果未知/);
  assert.equal(v.labelled('名称')[0].attrs.value, 'rig 草稿');
  assert.ok(v.text().includes('写入目标持有机：rig'));
  assert.deepEqual(v.admin.posts().map(c => [c.owner, c.path, c.body]), ['s1', 's2'].map(id => ['owner-x', '/sources/delete', { target: { id, expectedRevision: 1 } }]));
});

test('删除未决时换机、重读失败、确认缺项和晚到的新版回包都不能用旧按钮保留或再删，不动另一条草稿', async t => {
  const { store, plan, replies } = sameIdMachines(1);
  const v = await openSameId(t, replies);
  await v.click(inCard(v, cardOf(v, 'B 响应'), '编辑')[0]);
  await v.type(v.labelled('名称')[0], '另一条草稿');
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  v.nodes[0].sources = v.nodes[0].sources.filter(item => item.id !== 's1');
  await v.click(v.buttons('刷新')[0]);
  const rebuilt = entry(1, { name: 'A 重建', configRevision: 2 });
  store['owner-x'].s1 = rebuilt;
  store['owner-y'].s1.configRevision = 9;
  await v.click(v.buttons('核对删除结果')[0]);
  const stale = v.buttons('保留此来源')[0], again = v.buttons('再次删除…')[0];
  await v.pick(v.labelled('目标持有机')[0], 'owner-y');
  await v.click(stale);
  await v.click(again);
  assert.equal(v.buttons('核对删除结果').length, 1);
  plan['owner-x'].push(503);
  await v.pick(v.labelled('目标持有机')[0], 'owner-x');
  await v.click(stale);
  assert.deepEqual([v.buttons('保留此来源').length, v.shelfAct('A 重建（s1 · Mac）', '编辑这条来源').attrs.disabled], [0, '']);
  const early = deferred();
  plan['owner-x'].push(early);
  await v.click(v.buttons('重新读取')[0]);
  delete store['owner-x'].s1;
  await v.click(v.buttons('核对删除结果')[0]);
  assert.match(v.text(), /核对结果：Mac 上已没有「A 重建」/);
  early.resolve({ sources: [rebuilt] });
  await flush();
  await v.click(stale);
  await v.click(again);
  assert.ok(!v.shelf().includes('（s1 · Mac）') && v.shelf().includes('rig 的 s1（s1 · rig）'));
  assert.deepEqual([v.classes('card unsettled').length, v.labelled('名称')[0].attrs.value], [0, '另一条草稿']);
  assert.deepEqual(v.admin.posts().map(c => [c.owner, c.path, c.body]), [['owner-x', '/sources/delete', { target: { id: 's1', expectedRevision: 1 } }]]);
});

test('删除 409 核对读到第 2 版后，重新读取确认原机已没有这条：再点「保留此来源」或旧回调都按已删除撤下入口、不报保留；之后重读挂起或 503 也不加回，同机别的条目与异机同 ID 不受影响，零额外写入', async t => {
  const { store, plan, replies } = sameIdMachines();
  const v = await openSameId(t, replies);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  store['owner-x'].s1 = entry(1, { name: 'A 重建', configRevision: 2 });
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  v.nodes[0].sources = v.nodes[0].sources.filter(item => item.id !== 's1');
  await v.click(v.buttons('刷新')[0]);
  await v.click(v.buttons('核对删除结果')[0]);
  assert.ok(unsettledPanel(v).includes('Mac 上「A 重建」（s1）现在是配置第 2 版'), unsettledPanel(v));
  const stale = v.buttons('保留此来源')[0];
  // 另一会话删掉了第 2 版：重新读取成功、确认缺项。
  delete store['owner-x'].s1;
  await v.click(v.buttons('重新读取')[0]);
  assert.ok(!v.shelf().includes('（s1 · Mac）'), v.shelf());
  const before = v.admin.calls.length, gate = deferred();
  plan['owner-x'].push(gate);
  await v.click(v.buttons('保留此来源')[0]);
  const check = when => {
    assert.ok(v.text().includes('没有保留：最近一次读取 Mac 上已没有「A 重建」（s1），这次删除没有删除任何东西'), `${when}：${v.text()}`);
    assert.ok(!v.text().includes('已结束删除'), `${when}：不报已保留`);
    assert.ok(!v.shelf().includes('（s1 · Mac）') && !v.shelfAct('（s1 · Mac）', '测试连接') && !v.shelfAct('（s1 · Mac）', '编辑这条来源'), `${when}：不恢复测试与编辑入口：${v.shelf()}`);
    assert.ok(!cards(v).some(card => card.textContent.includes('A 重建')), when);
    assert.ok(v.shelfAct('未发布（n2 · Mac）', '编辑这条来源') && v.shelfAct('rig 的 s1（s1 · rig）', '编辑这条来源'), `${when}：同机别的条目与异机同 ID 保留`);
    assert.deepEqual([v.classes('card unsettled').length, v.buttons('保留此来源').length], [0, 0], `${when}：这次删除已结束`);
  };
  check('重读挂起');
  gate.resolve([503, { error: { message: '持有机暂不可用' } }]);
  await flush();
  assert.ok(v.text().includes('读不到 Mac 的配置：持有机暂不可用'));
  check('重读 503');
  await v.click(stale);
  check('旧回调');
  assert.deepEqual(v.admin.calls.slice(before).map(call => [call.method, call.owner, call.path]), [['GET', 'owner-x', '/sources']], '保留只重读原机一次');
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body]), [['owner-x', '/sources/delete', { target: { id: 's1', expectedRevision: 1 } }]], '只有那一次被拒的删除');
});

test('删除超时后核对的读取挂起，之后发出的列表读取先读到同 ID 重建的第 2 版、早先的空列表再回来：不误报已没有，不撤新来源、不清编辑草稿、不解除未决保护；之后重读 503 也不变，仍可再核对并确认带第 2 版再删', async t => {
  const { store, plan, replies } = sameIdMachines(1);
  const v = await openSameId(t, replies);
  // 删除前已打开 s1 的编辑表单并改了草稿。
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '编辑')[0]);
  await v.type(v.labelled('名称')[0], '旧稿');
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  assert.ok(unsettledPanel(v).includes('删除结果未知：网关超时'), unsettledPanel(v));
  // 原机其实已删，别处随即以同 ID 重建为第 2 版，目录还没发布。
  store['owner-x'].s1 = entry(1, { name: 'A 重建', configRevision: 2 });
  v.nodes[0].sources = v.nodes[0].sources.filter(item => item.id !== 's1');
  await v.click(v.buttons('刷新')[0]);
  const before = v.admin.calls.length, early = deferred();
  plan['owner-x'].push(early);
  await v.click(v.buttons('核对删除结果')[0]);
  await v.click(v.buttons('重新读取')[0]);
  assert.ok(v.shelf().includes('A 重建（s1 · Mac）'), v.shelf());
  plan['owner-x'].push(503);   // 之后的下一次读取失败
  early.resolve({ sources: [store['owner-x'].s2, store['owner-x'].n2] });
  await flush();
  const check = (when, keep) => {
    assert.ok(!v.text().includes('已没有「') && !v.text().includes('已删除「'), `${when}：不误报已删除`);
    assert.ok(unsettledPanel(v).includes(keep ? 'Mac 上「A 重建」（s1，配置第 2 版）' : '请重新核对删除结果'), `${when}：${unsettledPanel(v)}`);
    assert.equal(v.buttons('保留此来源').length, keep, `${when}：只在最新读取确认新版后可保留`);
    assert.ok(v.shelf().includes('A 重建（s1 · Mac）') && v.shelf().includes('未发布（n2 · Mac）') && v.shelf().includes('rig 的 s1（s1 · rig）'), `${when}：${v.shelf()}`);
    assert.equal(v.shelfAct('A 重建（s1 · Mac）', '测试连接').attrs.disabled, undefined, `${when}：过时空列表和读取失败不使新版失效`);
    assert.equal(v.shelfAct('A 重建（s1 · Mac）', '编辑这条来源').attrs.disabled, '', `${when}：未决时编辑锁着`);
    assert.equal(v.labelled('名称')[0]?.attrs.value, '旧稿', `${when}：草稿留着`);
    assert.equal(v.buttons('保存')[0].attrs.disabled, '', `${when}：未决保护仍在，表单冻结`);
  };
  check('早先的空列表晚到', 1);
  await v.click(v.buttons('重新读取')[0]);
  assert.ok(v.text().includes('读不到 Mac 的配置：持有机暂不可用'));
  check('之后重读 503', 0);
  assert.ok(v.shelf().includes('A 重建（s1 · Mac）上次读取的结果，最近一次读取失败'), v.shelf());
  // 仍按原有规则：再核对读到第 2 版，显式确认后只带第 2 版再删原机这一条。
  await v.click(v.buttons('核对删除结果')[0]);
  check('再核对', 1);
  assert.ok(!v.text().includes('读不到 Mac 的配置') && !v.text().includes('按已知配置统计'));
  assert.ok(v.text().includes('Mac 上有 3 条来源配置，其中 2 条目录里还没列出'));
  assert.ok(unsettledPanel(v).includes('此前的删除结果仍不明'));
  assert.deepEqual(v.admin.calls.slice(before).map(c => [c.method, c.owner, c.path]), Array(4).fill(['GET', 'owner-x', '/sources']));
  await v.click(v.buttons('再次删除…')[0]);
  assert.ok(unsettledPanel(v).includes('再删一次 Mac 上的「A 重建」（s1，配置第 2 版）？'), unsettledPanel(v));
  await v.click(inPanel(v, '删除这条来源')[0]);
  assert.ok(v.text().includes('已删除「A 重建」（Mac）'));
  assert.equal(v.labelled('标识 id').length, 0, '确认删掉了正在编辑的那条才收表单');
  assert.ok(!v.shelf().includes('（s1 · Mac）') && v.shelf().includes('未发布（n2 · Mac）') && v.shelf().includes('rig 的 s1（s1 · rig）'), v.shelf());
  assert.ok(v.admin.calls.slice(before).every(call => call.owner === 'owner-x'), '核对、读取与再删只发原持有机');
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body]),
    [['owner-x', '/sources/delete', { target: { id: 's1', expectedRevision: 1 } }], ['owner-x', '/sources/delete', { target: { id: 's1', expectedRevision: 2 } }]], '只有首次删除与确认后的再删');
});

test('删除核对成功后，较早的管理读取晚回 503 不遮住另一条未决保存的试连提示，也不清异机错误', async t => {
  const { store, plan, replies } = sameIdMachines(1);
  replies['POST /sources'] = () => [504, { error: { message: '保存超时' } }];
  const v = await openSameId(t, replies);
  plan['owner-y'].push(503);
  await v.pick(v.labelled('目标持有机')[0], 'owner-y');
  assert.ok(v.text().includes('读不到 rig 的配置：持有机暂不可用'));
  await v.pick(v.labelled('目标持有机')[0], 'owner-x');
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  await v.click(inCard(v, cardOf(v, 'B 响应'), '编辑')[0]);
  await v.type(v.labelled('名称')[0], 'B 草稿');
  await v.click(v.buttons('保存')[0]);
  const before = v.admin.calls.length, early = deferred();
  plan['owner-x'].push(early);
  await v.click(v.buttons('重新读取')[0]);
  assert.equal(v.buttons('重新读取')[0].attrs.disabled, '');
  store['owner-x'].s1 = entry(1, { name: 'A 重建', configRevision: 2 });
  await v.click(v.buttons('核对删除结果')[0]);
  const check = () => {
    assert.equal(v.buttons('重新读取')[0].attrs.disabled, undefined);
    assert.ok(!v.text().includes('读不到 Mac 的配置') && !v.text().includes('按已知配置统计'));
    assert.ok(v.text().includes('保存结果未知：保存超时') && v.text().includes('可在目录卡片中对 Mac 上的「s2」点「测试连接」'));
    assert.ok(v.shelf().includes('rig 的 s1（s1 · rig）上次读取的结果，最近一次读取失败'));
    assert.ok(unsettledPanel(v).includes('「A 重建」（s1，配置第 2 版）仍在。此前的删除结果仍不明'));
  };
  check();
  early.resolve([503, { error: { message: '旧读取失败' } }]);
  await flush();
  check();
  assert.deepEqual(v.admin.calls.slice(before).map(c => [c.method, c.owner, c.path]), Array(2).fill(['GET', 'owner-x', '/sources']));
});

for (const status of ['在途', '已失败']) test(`删除核对晚到时保留较新管理读取的状态（${status}），不能凭旧核对放行再删`, async t => {
  const { store, plan, replies } = sameIdMachines(1);
  const v = await openSameId(t, replies);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  const before = v.admin.calls.length, verify = deferred(), later = deferred();
  plan['owner-x'].push(verify, later);
  await v.click(v.buttons('核对删除结果')[0]);
  await v.click(v.buttons('重新读取')[0]);
  const fail = async () => {
    later.resolve([503, { error: { message: '新读取失败' } }]);
    await flush();
  };
  if (status === '已失败') await fail();
  store['owner-x'].s1 = entry(1, { name: 'A 重建', configRevision: 2 });
  verify.resolve({ sources: Object.values(store['owner-x']) });
  await flush();
  if (status === '在途') {
    assert.ok(v.text().includes('读取中… 按已知配置统计，Mac 上有 3 条来源配置'));
    assert.equal(v.buttons('重新读取')[0].attrs.disabled, '');
    assert.equal(v.buttons('再次删除…').length, 0);
    await fail();
  }
  assert.ok(v.text().includes('读不到 Mac 的配置：新读取失败'));
  assert.ok(v.shelf().includes('未发布（n2 · Mac）上次读取的结果，最近一次读取失败'));
  assert.ok(unsettledPanel(v).includes('请重新核对删除结果'));
  assert.deepEqual([v.buttons('保留此来源').length, v.buttons('再次删除…').length], [0, 0]);
  assert.deepEqual(v.admin.calls.slice(before).map(c => [c.method, c.owner, c.path]), Array(2).fill(['GET', 'owner-x', '/sources']));
});

test('删除 409 后核对读到目标仍在、同一次读取还带回新增的未发布来源：总览入口与管理区计数按这次读取一起更新，不另发读取或写入，草稿与未决保护留着', async t => {
  const { store, replies } = sameIdMachines();
  const v = await openSameId(t, replies);
  await v.click(inCard(v, cardOf(v, 'B 响应'), '编辑')[0]);
  await v.type(v.labelled('名称')[0], 'B 草稿');
  assert.ok(v.text().includes('Mac 上有 3 条来源配置，其中 1 条目录里还没列出'));
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  store['owner-x'].s1 = entry(1, { name: 'A 重建', configRevision: 2 });
  store['owner-x'].n3 = entry(3, { id: 'n3', name: '新增未发布' });
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  const before = v.admin.calls.length;
  await v.click(v.buttons('核对删除结果')[0]);
  assert.ok(unsettledPanel(v).includes('Mac 上「A 重建」（s1）现在是配置第 2 版'), unsettledPanel(v));
  assert.ok(v.shelfAct('新增未发布（n3 · Mac）', '编辑这条来源') && v.shelfAct('未发布（n2 · Mac）', '编辑这条来源') && !v.shelf().includes('（s1 · Mac）'), v.shelf());
  assert.ok(v.text().includes('Mac 上有 4 条来源配置，其中 2 条目录里还没列出'), '管理区与总览按同一次读取');
  assert.deepEqual(v.admin.calls.slice(before).map(call => [call.method, call.owner, call.path]), [['GET', 'owner-x', '/sources']], '只有核对那一次读取');
  assert.equal(v.labelled('名称')[0].attrs.value, 'B 草稿', '别的来源的草稿留着');
  assert.equal(inCard(v, cardOf(v, 'A 聊天'), '编辑')[0].attrs.disabled, '', '未决删除的这一条仍不能编辑');
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body]), [['owner-x', '/sources/delete', { target: { id: 's1', expectedRevision: 1 } }]], '只有那一次被拒的删除');
});

test('条件删除成功回执迟到：已读到同机同 ID 重建的第 2 版，自动重读挂起或 503 也保留入口与计数，只清第 1 版表单', async t => {
  const { store, plan, replies } = sameIdMachines();
  const ack = deferred(), reread = deferred(), remove = replies['POST /sources/delete'];
  replies['POST /sources/delete'] = async (body, owner) => {
    const result = remove(body, owner);
    await ack.promise;
    return result;
  };
  const v = await openSameId(t, replies);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '编辑')[0]);
  await v.type(v.labelled('名称')[0], '旧稿');
  const keyBox = v.labelled('API Key')[0];
  keyBox.value = SECRET;
  await v.type(keyBox, SECRET);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  assert.equal(store['owner-x'].s1, undefined, '原机已删，成功回执还在路上');
  store['owner-x'].s1 = entry(1, { name: 'A 重建', configRevision: 2 });
  v.nodes[0].sources = v.nodes[0].sources.filter(item => item.id !== 's1');
  await v.click(v.buttons('刷新')[0]);
  await v.click(v.buttons('重新读取')[0]);
  const who = 'A 重建（s1 · Mac）', count = 'Mac 上有 3 条来源配置，其中 2 条目录里还没列出';
  assert.ok(v.shelf().includes(who) && v.text().includes(count));
  assert.equal(v.labelled('名称')[0].attrs.value, '旧稿');
  const before = v.admin.calls.length;
  plan['owner-x'].push(reread);
  ack.resolve();
  await flush();
  const check = () => {
    assert.ok(v.shelf().includes(who), v.shelf());
    assert.ok(v.shelf().includes('未发布（n2 · Mac）') && v.shelf().includes('rig 的 s1（s1 · rig）'));
    assert.ok(v.text().includes(count));
    assert.ok(v.text().includes('已删除「A 聊天」的第 1 版') && v.text().includes('「A 重建」（s1，配置第 2 版）'));
    for (const label of ['测试连接', '编辑这条来源']) assert.equal(v.shelfAct(who, label).attrs.disabled, undefined);
    assert.equal(v.labelled('标识 id').length, 0);
    assert.equal(keyBox.value, '');
  };
  check();
  assert.ok(v.text().includes('读取中…'));
  reread.resolve([503, { error: { message: '持有机暂不可用' } }]);
  await flush();
  check();
  assert.ok(v.text().includes('读不到 Mac 的配置：持有机暂不可用'));
  assert.ok(v.shelf().includes(who + '上次读取的结果，最近一次读取失败'));
  assert.equal(v.buttons('重新读取')[0].attrs.disabled, undefined);
  await v.click(v.shelfAct(who, '编辑这条来源'));
  assert.deepEqual(v.admin.calls.slice(before).map(call => [call.method, call.owner, call.path]),
    [['GET', 'owner-x', '/sources'], ['GET', 'owner-x', '/sources']], '自动重读与打开编辑各读一次原机');
  assert.deepEqual([v.labelled('标识 id')[0].attrs.value, v.labelled('名称')[0].attrs.value, v.labelled('API Key')[0].value], ['s1', 'A 重建', '']);
  assert.deepEqual([store['owner-x'].s1.configRevision, store['owner-x'].s1.keySet], [2, true]);
  delete store['owner-x'].s1;
  await v.click(v.buttons('重新读取')[0]);
  assert.ok(!v.shelf().includes(who) && v.text().includes('Mac 上有 2 条来源配置，其中 1 条目录里还没列出'));
  assert.deepEqual(v.admin.posts().map(call => [call.owner, call.path, call.body]), [['owner-x', '/sources/delete', { target: { id: 's1', expectedRevision: 1 } }]]);
});

test('目录仍是第 1 版，编辑已从原机读到第 2 版：旧版成功回执不关闭新版表单或清掉草稿', async t => {
  const ack = deferred();
  const v = await openSameId(t, {
    'GET /sources': () => ({ sources: [entry(1, { name: 'A 重建', configRevision: 2 })] }),
    'POST /sources/delete': () => ack.promise,
  });
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '编辑')[0]);
  assert.equal(v.labelled('名称')[0].attrs.value, 'A 重建');
  await v.type(v.labelled('名称')[0], '新版草稿');
  const keyBox = v.labelled('API Key')[0];
  keyBox.value = SECRET;
  await v.type(keyBox, SECRET);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除')[0]);
  await v.click(inCard(v, cardOf(v, 'A 聊天'), '删除这条来源')[0]);
  ack.resolve({ id: 's1', deleted: true });
  await flush();
  assert.equal(v.labelled('名称')[0].attrs.value, '新版草稿');
  assert.equal(keyBox.value, SECRET);
  assert.equal(v.buttons('保存')[0].attrs.disabled, undefined);
  assert.deepEqual(v.admin.posts().map(call => call.body), [{ target: { id: 's1', expectedRevision: 1 } }]);
});

// 锚点收到的好友分享（status.friends）：Chat 的带两个型号，Anthropic 的还没有型号。
const FRIEND_CHAT = 'a1b2c3d4e5f60718', FRIEND_ANT = '0f1e2d3c4b5a6978';
const FRIENDS = [
  { id: FRIEND_CHAT, api: CHAT, displayName: '小明的 GPT', issuerRoot: 'rootAAAA1111bbbb', models: [{ id: `${FRIEND_CHAT}/gpt-5`, upstream: 'gpt-5', displayName: 'GPT-5' }, { id: `${FRIEND_CHAT}/gpt-5-mini`, upstream: 'gpt-5-mini', displayName: 'GPT-5 mini' }] },
  { id: FRIEND_ANT, api: ANT, displayName: '小红的 Claude', issuerRoot: 'rootBBBB2222cccc', models: [] },
];

test('来源页签的「好友分享」分组：只读列出显示名、协议、型号与来自哪位好友，没有任何按钮；没有分享时不出现', async t => {
  const v = await openSources(t, [node('x', 'Mac', { local: true, sources: SOURCES, friends: FRIENDS }), Y]);
  const friendCards = v.page.all(n => n.attrs?.class === 'card friend');
  assert.equal(friendCards.length, 2);
  assert.ok(v.text().includes('好友分享只读'));
  const [chat, ant] = friendCards.map(card => card.textContent);
  assert.ok(chat.includes('小明的 GPT') && chat.includes('OpenAI Chat') && chat.includes('好友 rootAAAA') && chat.includes('2 个型号：GPT-5、GPT-5 mini'), chat);
  assert.ok(ant.includes('小红的 Claude') && ant.includes('Anthropic Messages') && ant.includes('好友 rootBBBB') && ant.includes('还没有型号'), ant);
  assert.deepEqual(friendCards.flatMap(card => v.page.all(n => n.tag === 'button', card)), [], '不能编辑、删除、测试');
  assert.equal(cards(v).length, SOURCES.length, '来源卡片不受影响');
  const none = await openSources(t);
  assert.ok(!none.text().includes('好友分享'));
});

test('路由组成员下拉：按协议列出好友分享（只显示分享的显示名），与来源、物理叶子放在一起；选中后型号直接点选，保存成员的 leafId 是好友叶子 ID', async t => {
  const v = await open(t, [node('x', 'Mac', { local: true, friends: FRIENDS }), Y]);
  const labels = select => select.children.map(option => option.textContent);
  assert.deepEqual(labels(v.labelled('叶子')[0]), ['Mac · 叶子一', 'rig · 叶子二', '小明的 GPT'], 'Chat 只列 Chat 的分享，不标好友身份');
  await v.click(v.buttons('提供此协议')[1]);
  await v.click(v.buttons('添加 tier')[1]);
  await v.type(v.labelled('tier 名称')[1], '好友');
  await v.click(v.buttons('添加成员')[1]);
  assert.deepEqual(labels(v.labelled('叶子')[2]), ['rig · 叶子三（离线）', '小红的 Claude'], 'Anthropic 只列 Anthropic 的分享');
  await v.click(v.buttons('添加成员')[0]);
  await v.pick(v.labelled('叶子')[2], FRIEND_CHAT);
  assert.deepEqual(v.classes('chip').map(chip => chip.textContent), [`${FRIEND_CHAT}/gpt-5`, `${FRIEND_CHAT}/gpt-5-mini`], '目录里的型号直接点选');
  await v.click(v.classes('chip')[0]);
  await v.pick(v.labelled('叶子')[3], FRIEND_ANT);
  await v.type(v.labelled('型号')[3], `${FRIEND_ANT}/claude`);
  await v.click(v.buttons('保存策略')[0]);
  const saved = lastSave(v.log).input.groups.g.apis;
  assert.deepEqual(saved[CHAT].tiers[0].members[2], { leafId: FRIEND_CHAT, model: `${FRIEND_CHAT}/gpt-5`, enabled: true });
  assert.deepEqual(saved[ANT].tiers[0].members[0], { leafId: FRIEND_ANT, model: `${FRIEND_ANT}/claude`, enabled: true });
});

test('好友成员的型号一律取当前 status.friends：没有「拉取型号」、不缓存；上游换了型号，刷新后只列新型号；存不进成员的超长型号不列', async t => {
  const model = upstream => ({ id: `${FRIEND_CHAT}/${upstream}`, upstream, displayName: upstream });
  const x = node('x', 'Mac', { local: true, spec: { g: { tiers: free([[FRIEND_CHAT, `${FRIEND_CHAT}/old-a`]]) } }, friends: [{ ...FRIENDS[0], models: [model('old-a'), model('old-b'), model('z'.repeat(201))] }] });
  const v = await open(t, [x]);
  const chips = () => v.classes('chip').map(chip => chip.textContent);
  await v.type(v.labelled('型号')[0], '');
  assert.deepEqual(chips(), [`${FRIEND_CHAT}/old-a`, `${FRIEND_CHAT}/old-b`], '超过 200 个字符的上游型号存不进成员，不列');
  assert.deepEqual(v.page.all(n => n.tag === 'button' && n.textContent === '拉取型号', v.classes('member')[0]), [], '好友成员没有「拉取型号」');
  x.friends = [{ ...FRIENDS[0], models: [model('new-a')] }];
  await v.click(v.buttons('刷新')[0]);
  assert.deepEqual(chips(), [`${FRIEND_CHAT}/new-a`], '只列新型号');
  assert.deepEqual(v.log.queries.filter(q => q.operation === 'models'), [], '不为好友目录另拉型号');
});
