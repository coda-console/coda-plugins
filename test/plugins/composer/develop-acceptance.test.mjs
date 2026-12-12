// 需求运行的设备验收（plugins/composer/scripts/develop.mjs 与 acceptance.mjs）：分端串行、三态结论、0 端实测单独确认、批准卡分页、PR 验收段与受管泳道统一回收。
// 从 develop.test.mjs 拆出，好让 node --test 按文件并行跑；夹具在 develop-harness.mjs。

import { acceptanceHost } from './acceptance-host.mjs';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { optionsProblem } from '@coda-console/protocol/workflow';
import { evaluate } from 'feelin';
import { workflow, PR, RUNS, fixture, definition } from './develop-harness.mjs';

// —— 设备验收：分端串行、三态结论、0 端实测单独确认与受管泳道统一回收（acceptance.mjs，与需求交付共用） ——
const uuid = digit => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
// 带泳道的安装答复由主 Agent 在本运行里答：运行 ID 是 UUID（lane.ownerRunId 要和它相同），coda self 能读到它的项目 OWN。
// 外部 coda 后端的项目是 BACKEND；开泳道的运行（openRunId）是本机已成功的 preview-lane-open，输出就是 lane 里真实的 11 个字段，项目默认是 BACKEND。
const BACKEND_PR = 'https://github.com/coda-console/coda/pull/1';
const LANE_RUN = uuid('c'), OPEN_RUN = uuid('9'), OWN = 'fixture-project', BACKEND = uuid('b');
const laneOf = (over = {}) => ({ attemptId: uuid('a'), ownerRunId: LANE_RUN, host: 'rig', space: 'space-a', spaceName: '泳道空间', network: 'net-1', machine: uuid('d'),
  backendCommit: 'a'.repeat(40), environment: 'preview', projectId: 'demo-project', fixtureCommit: 'f'.repeat(40), openRunId: OPEN_RUN, ...over });
const opened = ({ openRunId, ...outputs }, project = BACKEND) => ({ local: true, project, plugin: null, workflow: 'preview-lane-open', state: 'succeeded', status: { state: 'succeeded', outputs } });
// coda self 能读到的运行：本运行（项目 own，null 为读不到）与各条泳道的开泳道运行，runs 按运行 ID 覆盖。
const laneEnv = (lanes = [laneOf()], { own = OWN, runs = {} } = {}) => ({ GITHUB_RUN_ID: LANE_RUN, CODA_RUNS: JSON.stringify({ ...RUNS,
  ...own && { [LANE_RUN]: { local: true, project: own, plugin: 'composer', workflow: 'develop', state: 'running' } },
  ...Object.fromEntries(lanes.filter(lane => lane.openRunId).map(lane => [lane.openRunId, opened(lane)])), ...runs }) });
// 台账里登记的泳道：projectId 改记为 demoProjectId，补上流程取到的后端项目。
const tracked = ({ projectId, ...lane }, backend = BACKEND) => ({ ...lane, ...projectId === undefined ? {} : { demoProjectId: projectId }, backendProjectId: backend });
const structured = (items, extra = {}) => JSON.stringify({ installed: ['Mac：mac-preview-install 已装好'], items, ...extra });
const hooks = [{ id: 'deploy', name: '部署', default: false }, { id: 'preview-lane-reclaim', name: '回收泳道', default: true }];
// PR 正文里的设备验收段。
const SECTION = (head, ...lines) => ['<!-- coda-acceptance:start -->', '### 设备验收', `验收的需求分支 head：\`${head}\``, ...lines, '<!-- coda-acceptance:end -->'].join('\n');
const WARNED = '**⚠️ 本轮设备验收全部跳过（0 端实测）：没有任何一端实际验过。**', CONFIRMED = '**0 端实测（已由本人确认）**：本轮设备验收全部跳过，没有任何一端实测。';
const CONFIRM_OPTION = { id: 'confirmUnverified', name: '确认按 0 端实测合并', detail: '本轮设备验收全部跳过，没有任何一端实测；勾上才能合并', default: false };
// 提交验收后到了安装卡（开着设备验收的独立交付）。backend：本仓库换成 coda-console/coda（后端仓），本运行的项目是 BACKEND，泳道归本运行所属项目。
function accepting(t, report = '汇报', { backend = false } = {}) {
  const f = fixture(t); f.run('branch'); f.land('one', 'first'); f.progress('submit', report); f.run('pr');
  // 本仓库换成 coda-console/coda（后端仓）：后端项目是本运行的项目，后端提交要是需求分支 head。
  const asBackend = () => writeFileSync(join(f.env.CODA_ARTIFACTS, 'develop.json'), JSON.stringify({ ...f.state(), pr: BACKEND_PR }));
  if (backend) asBackend();
  const card = (joiners = [], extra = {}) => f.run('approve-card', { JOINERS: JSON.stringify(joiners), ...extra }).outputs;
  const approve = (options, joiners = [], extra = {}) => f.run('approval', { APPROVAL: JSON.stringify({ choice: 'merge', options }), JOINERS: card(joiners, extra).joiners, ...extra }).outputs;
  const stop = (note = '', extra = {}) => f.run('approval', { APPROVAL: JSON.stringify({ choice: 'stop', note }), JOINERS: '[]', ...extra }).outputs;
  // 「提交验收清单」的答复（备注是 JSON）；一条泳道的清单默认带上能读到本运行项目（后端仓是 BACKEND）与开泳道运行的环境。
  const list = (note, extra = {}) => f.answer('preview', 'PREVIEW', 'manifest', note, extra);
  const put = (lane, extra = laneEnv([lane], backend ? { own: BACKEND } : {})) => list(structured([{ target: '后端泳道' }], { lane }), extra);
  // 本运行所属项目的泳道：原样是 preview-lane-open 真实的 11 个字段，后端提交是需求分支 head（不带 openRunId）。
  const own = (over = {}) => { const { openRunId, ...lane } = laneOf({ backendCommit: f.state().head, ...over }); return lane; };
  // PR 正文：最近一次写进去的。
  const body = () => f.calls().filter(c => c.body !== null).at(-1).body;
  const edit = change => { const state = f.state(); change(state); writeFileSync(join(f.env.CODA_ARTIFACTS, 'develop.json'), JSON.stringify(state)); };
  // 有人在 GitHub 上直接改了 PR 正文（假 gh 回读最近一次写入的正文）。
  const setBody = text => { const path = join(f.env.FIXTURE, 'gh-calls'); writeFileSync(path, JSON.stringify([...f.calls(), { args: ['pr', 'edit', PR], body: text }])); };
  return { f, card, approve, stop, list, put, own, body, asBackend, edit, setBody };
}
const runsWith = (id, outputs) => ({ ...laneEnv(), CODA_RUNS: JSON.stringify({ ...RUNS, [id]: { local: true, state: 'succeeded', status: { state: 'succeeded', ...outputs ? { outputs } : {} } } }),
  RUNS: JSON.stringify([{ workflow: 'preview-lane-reclaim', runId: id, state: 'succeeded' }]) });
const RECLAIMED = { instanceReclaimed: true, spaceDeleted: true, spaceDeletionPending: false };
// 批准卡「合并」下展开的勾选项：approve-card 交出的 options、通知、confirm 按卡上写的顺序。
const expand = (nodes, values, face) => values(nodes.approve).find(v => v.$type === 'coda:Choice' && v.id === 'merge').options
  .flatMap(o => o.$type === 'coda:OptionList' ? JSON.parse(face[o.value.slice('=approve-card.'.length)]) : [{ id: o.id, name: o.name, default: o.default === 'true' }]);

test('安装卡三个选项：「已装好」纯文本或清单、「提交验收清单」严格 JSON、「回到进行中」；普通设备卡、受管卡、分页配置卡与批准卡都只交用户本人；「不行」、回到进行中、换轮先在段内回收', async () => {
  const { nodes, values, route } = await definition();
  assert.deepEqual(values(nodes.preview).filter(v => v.$type === 'coda:Choice').map(v => [v.id, v.name, Boolean(v.primary), v.note ?? null]),
    [['installed', '已装好', true, null], ['manifest', '提交验收清单', false, 'required'], ['progress', '回到进行中', false, 'required']]);
  // 带卡片字段（普通卡、配置卡与批准卡是空的 coda:fields）：卡上不多出字段，宿主据此只交用户本人答复，上层会话的 Agent 不能代答。
  for (const id of ['device', 'device-lane', 'approve-list', 'approve']) assert.equal(nodes[id].assignee, 'user', id);
  for (const id of ['device', 'approve-list', 'approve']) assert.deepEqual(values(nodes[id]).filter(v => v.$type === 'coda:Fields').map(v => v.value), ['="[]"'], id);
  assert.deepEqual(values(nodes['device-lane']).filter(v => v.$type === 'coda:Fields').map(v => v.value), ['=device-card.fields']);
  for (const [value, target] of [['preview', 'preview'], ['progress', 'acceptance-return'], ['lanes', 'swap-next'], ['device', 'device-card']]) {
    assert.equal(route('after-preview', { 'preview-result': { route: value } }), target, value);
  }
  for (const [value, target] of [['next', 'device-card'], ['progress', 'acceptance-return'], ['lanes', 'swap-next'], ['passed', 'acceptance-passed']]) {
    assert.equal(route('after-device', { 'device-result': { route: value } }), target, value);
  }
  // 段内回收收完：换轮、改回不带泳道的一轮续接 device 出卡，「不行」、回到进行中续接 progress 回去。
  for (const [value, target] of [['reclaim', 'swap-reclaim'], ['progress', 'acceptance-return'], ['device', 'device-card']]) {
    assert.equal(route('swap-gate', { 'swap-next': { route: value } }), target, value);
  }
  const preview = nodes.preview.documentation[0].text;
  for (const text of ['「已装好」：备注一般是纯文本的安装结果，原文照留', '不是清单的 JSON（如 {"status":"installed"}）也按纯文本读',
    '整段是合法的验收清单（非空 JSON 对象、顶层键都在 installed、items、lane 之内）时按清单读', '「提交验收清单」：备注是整段 JSON', '"items"', '有不认识或拼错的键',
    '3 行以内短指引，超过 3 行退回', 'lane 可选，只收本运行所属项目的泳道', '本仓库须是 coda-console/coda', '真实输出的 11 个字段',
    '必有 attemptId、ownerRunId、host、space、spaceName、network、machine、backendCommit', 'environment、projectId、fixtureCommit 也照填', '不是后端项目', 'ownerRunId 须是 {{run.id}}',
    'backendCommit 须是 {{pr.head}}', '不用填 backendProjectId', 'openRunId 可选', '属于本运行项目的 preview-lane-open，输出与 lane 逐字段一致',
    '受宿主 run-workflows 的权限所限，本运行回收不了：不登记，带着它的 attemptId 退回本卡', '冻结环境下走需求交付（deliver）', '直接在那个后端项目运行 preview-lane-reclaim',
    '改回不带 lane 的一轮、验收选「不行」或回到进行中时，先回收还没收的泳道', '验收通过后的退回（批准卡「暂不合并」、检查失败、版本变了、合并冲突）也先回收再回到进行中']) assert.ok(preview.includes(text), text);
  assert.ok(!/{{(?!run\.id}}|pr\.|if )/.test(preview), '示例 JSON 不被当成模板');
  assert.doesNotMatch(workflow, /confirm-unverified|confirm-card|unverifiedConfirm/, '没有单独的确认卡：确认项在批准卡上');
  assert.doesNotMatch(nodes.device.documentation[0].text, /附上截图/, '带字段的答复不收附件');
});

test('「已装好」完整兼容纯文本：原文作为安装结果，只出一张「设备验收 · 设备」普通卡；通过后批准卡顶部写分端汇总，PR 正文追加设备验收段', t => {
  const { f, card, body } = accepting(t);
  assert.deepEqual(f.install('{"status":"installed"}\nMac 装好了'), { feedback: '', route: 'device' });
  const { card: shown, result } = f.verdict('yes', '正常');
  assert.deepEqual([shown.route, shown.index, shown.heading, shown.installed, shown.guide, shown.fields], ['device', '1', '设备验收 · 设备', '{"status":"installed"}\nMac 装好了', '', '[]']);
  assert.deepEqual(result, { feedback: '', unverified: 'false', route: 'passed' });
  const head = f.state().head;
  assert.deepEqual(f.state().acceptance.heads, [head], '签署冻结当时的需求分支 head');
  assert.ok(body().startsWith('汇报\n\n### 块\n'), '正文其余部分不动');
  assert.ok(body().endsWith(`\n\n${SECTION(head, '实测 1 端、跳过 0 端。', '- 设备：通过（正常）')}`), body());
  const face = card([hooks[0]]);
  assert.equal(face.acceptance, '**设备验收**：实测 1 端、跳过 0 端（设备：通过（正常））');
  assert.equal(face.checks, '设备验收、项目检查、合并前检查、GitHub 检查已通过');
  assert.deepEqual([face.joiners, face.options, face.confirm, face.route], [JSON.stringify([hooks[0]]), JSON.stringify([hooks[0]]), '[]', 'approve']);
});

test('「已装好」识别结构化清单：提交合法的双端清单（含 items 与本运行项目的 lane）照清单串行分端验收、登记泳道；{"status":"installed"} 等不是清单的 JSON 仍走单张普通卡、原文照留；像清单却不合法的照样退回', t => {
  const plain = accepting(t);
  for (const note of ['{"status":"installed"}', '{}', '["Mac"]', '{"installed":["Mac"],"status":"ok"}']) {
    assert.deepEqual(plain.f.install(note), { feedback: '', route: 'device' }, note);
    const shown = plain.f.run('device-card').outputs;
    assert.deepEqual([shown.route, shown.index, shown.heading, shown.installed, shown.fields], ['device', '1', '设备验收 · 设备', note, '[]'], note);
    assert.deepEqual(plain.f.state().acceptance.items, [{ target: '设备', guide: '', lane: false }], note);
  }
  const { f, own } = accepting(t, '汇报', { backend: true });
  const lane = own();
  const note = structured([{ target: '后端泳道', guide: '登录\n看列表' }, { target: 'Mac', lane: false }], { lane });
  assert.deepEqual(f.install(note, laneEnv([lane], { own: BACKEND })), { feedback: '', route: 'device' });
  assert.deepEqual(f.state().lanes, [{ lane: tracked(lane), state: 'active', result: null }], '本运行项目的泳道接管进台账');
  const first = f.verdict('yes');
  assert.deepEqual([first.card.route, first.card.index, first.card.heading, first.card.installed, first.card.guide],
    ['device-lane', '1', '设备验收（1/2 · 后端泳道）', 'Mac：mac-preview-install 已装好', '登录\n看列表']);
  assert.equal(first.result.route, 'next');
  const second = f.verdict('skip', '没带 Mac');
  assert.deepEqual([second.card.route, second.card.index, second.card.heading, second.card.fields], ['device', '2', '设备验收（2/2 · Mac）', '[]']);
  assert.deepEqual(second.result, { feedback: '', unverified: 'false', route: 'passed' });
  // 像清单却不合法（guide 超过 3 行）：照样带着原因退回安装卡，不把清单原文当安装结果。
  assert.deepEqual(f.install(structured([{ target: 'Mac', guide: '一\n二\n三\n四' }])).route, 'preview');
  assert.match(f.install(structured([{ target: 'Mac', guide: '一\n二\n三\n四' }])).feedback, /items\[0\]\.guide 超过 3 行上限/);
});

test('「提交验收清单」分端串行：一次只出当前一张卡（序号与端名、安装结果、3 行短指引），通过、跳过都前进；同一张卡的答复重放不串到下一张；PR 正文的验收段原地替换不重复追加；有实测就不用确认，批准留痕', t => {
  const { f, card, approve, list, body } = accepting(t);
  assert.equal(list(structured([{ target: 'Mac', guide: '打开设置\n切到账户页\n看头像' }, { target: 'iPhone', guide: '冷启动' }])).route, 'device');
  const first = f.verdict('yes');
  assert.deepEqual([first.card.route, first.card.index, first.card.heading, first.card.installed, first.card.guide, first.card.fields],
    ['device', '1', '设备验收（1/2 · Mac）', 'Mac：mac-preview-install 已装好', '打开设置\n切到账户页\n看头像', '[]']);
  assert.equal(first.result.route, 'next');
  assert.equal(f.answer('device', 'DEVICE', 'no', '重放', { CARD: '1' }).route, 'next', '已记过的这张卡照原结论走');
  assert.equal(f.state().acceptance.verdicts.length, 1);
  assert.equal(f.reason(), '', '重放不退回');
  const second = f.verdict('skip', '没有测试机');
  assert.deepEqual([second.card.index, second.card.heading, second.card.guide], ['2', '设备验收（2/2 · iPhone）', '冷启动']);
  assert.deepEqual(second.result, { feedback: '', unverified: 'false', route: 'passed' });
  const section = SECTION(f.state().head, '实测 1 端、跳过 1 端。', '- Mac：通过', '- iPhone：跳过（没有测试机）');
  assert.ok(body().endsWith(section), body());
  assert.equal(f.answer('device', 'DEVICE', 'skip', '', { CARD: '2' }).route, 'passed', '最后一张的重放');
  assert.ok(body().endsWith(section));
  assert.equal(body().split('<!-- coda-acceptance:start -->').length, 2, '重放原地替换，不重复追加');
  const face = card();
  assert.equal(face.acceptance, '**设备验收**：实测 1 端、跳过 1 端（Mac：通过；iPhone：跳过（没有测试机））');
  assert.deepEqual([JSON.parse(face.joiners), JSON.parse(face.confirm)], [[], []], '有实测：没有确认项');
  assert.equal(approve({ notify: true }).route, 'merge');
  assert.deepEqual(f.state().approvedAcceptance, { head: f.state().head, text: 'Mac：通过；iPhone：跳过（没有测试机）',
    verdicts: [{ target: 'Mac', verdict: 'passed', note: '' }, { target: 'iPhone', verdict: 'skipped', reason: '没有测试机' }], passedCount: 1, skippedCount: 1, allSkipped: false, confirmUnverified: false });
});

test('「提交验收清单」严格按 JSON 解析：不是合法的 JSON、不认识的键、类型不对都带着明确原因退回安装卡，什么都不记', t => {
  const { f, list } = accepting(t);
  for (const [note, reason] of [['Mac 装好了', '验收清单不是合法的 JSON'], ['{"status":"installed"}', '备注有不认识的字段 status'],
    [JSON.stringify({ installed: 3 }), 'installed 须为字符串数组或换行分隔的文本'], [structured([{ target: 'Mac', lane: 'yes' }]), 'items[0].lane 须为布尔'],
    [structured([{ target: '后端泳道' }], { lane: { ...laneOf(), planDigest: 'sha256:x' } }), 'lane 不接受字段 planDigest']]) {
    assert.deepEqual(list(note), { feedback: `备注没有通过：${reason}。「提交验收清单」的 JSON 写法见上面的说明；纯文本的安装结果请选「已装好」。`, route: 'preview' }, note);
  }
  assert.equal(f.state().acceptance, undefined, '退回的不开验收');
});

test('全部跳过（0 端实测）：批准卡卡首醒目写逐端跳过结论，「合并」下多一个默认不勾的「确认按 0 端实测合并」；不勾就合并打回批准卡、不留痕，勾了才合并、留痕并把 PR 正文的验收段改写为已由本人确认；不自动合并', async t => {
  const { f, card, approve, stop, list, body } = accepting(t);
  list(structured([{ target: 'Mac' }, { target: 'iPhone' }]));
  assert.equal(f.verdict('skip', '没装好').result.unverified, 'false', '还没签署');
  assert.deepEqual(f.verdict('skip').result, { feedback: '', unverified: 'true', route: 'passed' });
  const head = f.state().head, lines = ['- Mac：跳过（没装好）', '- iPhone：跳过'];
  assert.ok(body().endsWith(SECTION(head, WARNED, ...lines)), body());
  const face = card([hooks[0]]);
  assert.equal(face.acceptance, `${WARNED}\n合并须勾选「确认按 0 端实测合并」；要补验就选「暂不合并」回到进行中，重新安装后再逐端验收。\n**设备验收**：实测 0 端、跳过 2 端（Mac：跳过（没装好）；iPhone：跳过）`);
  assert.equal(face.checks, '项目检查、合并前检查、GitHub 检查已通过（设备验收全部跳过，0 端实测）');
  assert.deepEqual([JSON.parse(face.joiners), JSON.parse(face.options), JSON.parse(face.confirm), face.route], [[hooks[0]], [hooks[0]], [CONFIRM_OPTION], 'approve']);
  // 卡上「合并」下展开：合并后流程、通知、默认不勾的确认项，一张卡。
  const { nodes, values, route } = await definition();
  const shown = expand(nodes, values, face);
  assert.deepEqual(shown.map(o => [o.id, o.default]), [['deploy', false], ['notify', true], ['confirmUnverified', false]]);
  assert.equal(optionsProblem(shown), null);
  // 不勾确认就合并：打回批准卡，不合并、不留痕，PR 正文不动。
  const refused = { route: 'approve', feedback: '本轮设备验收全部跳过（0 端实测），请勾选「确认按 0 端实测合并」后再合并，或退回补验（补验就选「暂不合并」回到进行中）。本次没有合并。' };
  for (const options of [{ deploy: true, notify: true }, { deploy: true, notify: true, confirmUnverified: false }]) assert.deepEqual(approve(options, [hooks[0]]), refused);
  assert.equal(f.state().approvedAcceptance, undefined, '打回的不留痕');
  assert.ok(body().endsWith(SECTION(head, WARNED, ...lines)), '打回不改 PR 正文');
  assert.equal(route('after-approval', { 'approval-result': refused }), 'approve', '打回批准卡');
  // 勾了确认：合并；确认项不是合并后流程。留痕带 head、逐端结论与确认，PR 正文原地改写为已由本人确认；重放幂等。
  const merged = approve({ deploy: true, notify: true, confirmUnverified: true }, [hooks[0]]);
  assert.deepEqual([merged.route, merged.only, merged.picked], ['merge', '["deploy"]', '部署']);
  assert.deepEqual(f.state().approvedAcceptance, { head, text: 'Mac：跳过（没装好）；iPhone：跳过',
    verdicts: [{ target: 'Mac', verdict: 'skipped', reason: '没装好' }, { target: 'iPhone', verdict: 'skipped', reason: '' }], passedCount: 0, skippedCount: 2, allSkipped: true, confirmUnverified: true });
  assert.ok(body().endsWith(SECTION(head, CONFIRMED, ...lines)), body());
  assert.equal(approve({ deploy: true, notify: true, confirmUnverified: true }, [hooks[0]]).route, 'merge', '重放');
  assert.equal(body().split('<!-- coda-acceptance:start -->').length, 2, '原地改写，不重复追加');
  // 「暂不合并」不受守卫影响。
  assert.equal(stop().route, 'stop');
  // 流程：0 端实测不自动合并，照常列合并后流程、出批准卡。
  const at = acceptance => route('auto-merge-choice', { inputs: { delivery: '' }, overall: { auto: true }, 'github-checks': { route: 'pass' }, acceptance });
  assert.equal(at({ route: 'passed', unverified: true }), 'joiners');
  assert.equal(at({ route: 'passed', unverified: false }), 'merge');
  assert.equal(at(null), 'merge');
});

test('勾选项 12 项上限：11 个有效合并后流程 + 通知 + 全部跳过（13 项）先出分页配置卡 approve-list，再出只剩通知与确认项的最终批准卡；每张卡展开都不超过 12 项，最终卡不勾确认照样打回，勾了合并并跑所选的合并后流程；放得下时只出一张卡', async t => {
  const eleven = Array.from({ length: 11 }, (_, i) => ({ id: `hook-${i + 1}`, name: `合并后流程 ${i + 1}`, default: false, ...i === 0 ? { inputs: [{ id: 'notes', label: '发布说明' }] } : {} }));
  const { f, card, list, body } = accepting(t);
  const { nodes, values, route } = await definition();
  // 正常验收（有实测）：11 个 + 通知 = 12 项，一张卡放得下。
  list(structured([{ target: 'Mac' }, { target: 'iPhone' }]));
  f.verdict('yes'); f.verdict('skip', '不在手边');
  const single = card(eleven);
  assert.deepEqual([single.route, JSON.parse(single.options).length, JSON.parse(single.confirm)], ['approve', 11, []]);
  assert.equal(optionsProblem(expand(nodes, values, single)), null, '12 项，不超协议上限');
  // 全部跳过：11 个 + 通知 + 确认项 = 13 项，放不下，先分页选。
  list(structured([{ target: 'Mac' }, { target: 'iPhone' }]));
  f.verdict('skip', '不在手边');
  assert.equal(f.verdict('skip', '不在手边').result.unverified, 'true');
  const face = card(eleven);
  assert.deepEqual([face.route, JSON.parse(face.joiners).map(o => o.id), JSON.parse(face.options), JSON.parse(face.confirm)], ['list', eleven.map(o => o.id), [], [CONFIRM_OPTION]]);
  assert.notEqual(optionsProblem([...eleven, ...expand(nodes, values, face)]), null, '一张卡放不下 13 项');
  assert.equal(route('approve-card-gate', { 'approve-card': { route: face.route } }), 'approve-list-next');
  // 配置卡：只有本人能答，每页至多 12 个合并后流程（这里 11 个一页），可「暂不合并」。
  const next = () => f.run('approve-list-next', { JOINERS: face.joiners }).outputs;
  const page = next();
  assert.deepEqual([page.route, page.page, JSON.parse(page.options).map(o => o.id), page.body],
    ['page', '0', eleven.map(o => o.id), '合并后的流程一张卡放不下，先分页选（第 1/1 页，每页至多 12 项），都选完后在最终的批准卡上决定合并。']);
  assert.equal(optionsProblem(JSON.parse(page.options)), null, '配置卡每页不超过 12 项');
  assert.equal(route('approve-list-gate', { 'approve-list-next': { route: 'page' } }), 'approve-list');
  assert.deepEqual(values(nodes['approve-list']).filter(v => v.$type === 'coda:Choice').map(v => [v.id, (v.options ?? []).map(o => o.value)]), [['save', ['=approve-list-next.options']], ['stop', []]]);
  assert.deepEqual(Object.fromEntries(values(nodes['approve-list-result']).filter(v => v.$type === 'coda:Env').map(v => [v.name, v.value])),
    { APPROVAL: '=approve-list', JOINERS: '=approve-card.joiners', PAGE: '=approve-list-next.page' });
  const save = (options, inputs = {}) => f.run('approve-list', { APPROVAL: JSON.stringify({ choice: 'save', options, inputs }), JOINERS: face.joiners, PAGE: page.page }).outputs;
  assert.deepEqual(save({ 'hook-1': true, 'hook-2': true }), { route: 'next' });
  assert.deepEqual(save({ 'hook-1': true, 'hook-3': true }, { notes: '修好了输入框' }), { route: 'next' }, '重放同一页只覆盖这一页');
  for (const [value, target] of [['next', 'approve-list-next'], ['stop', 'resume'], ['lanes', 'lane-next']]) assert.equal(route('after-approve-list', { 'approve-list-result': { route: value } }), target);
  const done = next();
  assert.deepEqual([done.route, done.body], ['approve', '已选的合并后流程（批准合并后运行）：合并后流程 1、合并后流程 3']);
  assert.equal(route('approve-list-gate', { 'approve-list-next': { route: 'approve' } }), 'approve');
  // 最终批准卡：只剩通知与默认不勾的确认项（2 项），卡上列出选好的合并后流程；不勾确认照样打回，勾了合并并跑所选的。
  const shown = expand(nodes, values, face);
  assert.deepEqual(shown.map(o => [o.id, o.default]), [['notify', true], ['confirmUnverified', false]]);
  assert.equal(optionsProblem(shown), null);
  const approve = options => f.run('approval', { APPROVAL: JSON.stringify({ choice: 'merge', options }), JOINERS: face.joiners }).outputs;
  assert.equal(approve({ notify: true }).route, 'approve', '最终卡不勾确认照样打回');
  assert.equal(f.state().approvedAcceptance, undefined);
  const merged = approve({ notify: true, confirmUnverified: true });
  assert.deepEqual([merged.route, JSON.parse(merged.only), merged.picked, JSON.parse(merged.inputs), merged.missing], ['merge', ['hook-1', 'hook-3'], '合并后流程 1、合并后流程 3', { notes: '修好了输入框' }, '']);
  assert.equal(f.state().approvedAcceptance.confirmUnverified, true);
  assert.ok(body().includes(CONFIRMED), '确认后 PR 正文的验收段改写为已由本人确认');
  // 再进批准卡时放得下（比如少了加入者）就不再用分页的答复。
  assert.equal(card(eleven.slice(0, 10)).route, 'approve');
  assert.equal(f.state().approvalPages, undefined);
  assert.deepEqual(JSON.parse(f.run('approval', { APPROVAL: JSON.stringify({ choice: 'merge', options: { notify: true, confirmUnverified: true } }), JOINERS: JSON.stringify(eleven.slice(0, 10)) }).outputs.only), []);
});

test('分页时挂点选择与批准卡的控制项分开：有个合并后流程恰好叫 notify，跑不跑只看分页配置卡上勾没勾它，最终批准卡的「全部完成后通知 Agent」勾不勾都不影响', t => {
  const { f, card } = accepting(t);
  const joiners = [{ id: 'notify', name: '通知频道' }, ...Array.from({ length: 11 }, (_, i) => ({ id: `hook-${i + 1}`, name: `合并后流程 ${i + 1}` }))];
  const face = card(joiners);
  assert.equal(face.route, 'list', '12 个合并后流程 + 通知放不下一张卡');
  const save = options => assert.deepEqual(f.run('approve-list', { APPROVAL: JSON.stringify({ choice: 'save', options }), JOINERS: face.joiners, PAGE: '0' }).outputs, { route: 'next' });
  const only = options => JSON.parse(f.run('approval', { APPROVAL: JSON.stringify({ choice: 'merge', options }), JOINERS: face.joiners }).outputs.only);
  save({ notify: true, 'hook-1': true });
  for (const notify of [true, false]) assert.deepEqual(only({ notify }), ['notify', 'hook-1'], `分页勾了，最终卡通知 ${notify}`);
  save({ notify: false, 'hook-1': true });
  for (const notify of [true, false]) assert.deepEqual(only({ notify }), ['hook-1'], `分页没勾，最终卡通知 ${notify}`);
});

test('「不行」立即停止后续出卡：写明哪一端与意见回到进行中，这轮验收不再算签署；重放照原结论；换 head 后旧的签署（含全部跳过的）失效，批准卡不再出现汇总，PR 正文的旧验收段不留', t => {
  const { f, card, approve, list, body } = accepting(t);
  list(structured([{ target: 'Mac' }, { target: 'iPhone' }, { target: 'iPad' }]));
  assert.equal(f.verdict('yes').result.route, 'next');
  assert.equal(f.verdict('no', '登录后白屏').result.route, 'progress', '没有泳道直接回去');
  assert.equal(f.reason(), '设备验收不通过（iPhone）：\n登录后白屏');
  assert.equal(f.answer('device', 'DEVICE', 'yes', '', { CARD: '2' }).route, 'progress', '重放');
  assert.deepEqual([f.state().acceptance.outcome, f.state().acceptance.verdicts], ['returned', [{ target: 'iPhone', verdict: 'rejected', note: '登录后白屏' }]]);
  assert.deepEqual([card().acceptance, card().checks], ['', '项目检查、合并前检查、GitHub 检查已通过']);
  assert.doesNotMatch(body(), /coda-acceptance/, '没签署不写验收段');
  // 全部跳过后需求分支换了 head：旧签署失效，不再要求确认。
  f.install('装好了');
  f.verdict('skip');
  assert.match(card().acceptance, /0 端实测/);
  assert.match(body(), /coda-acceptance/);
  f.land('two', 'second'); f.progress('submit', '汇报'); f.run('pr');
  assert.doesNotMatch(body(), /coda-acceptance/, '开 PR 或更新汇总整段重写正文，换 head 后旧验收段不会留下');
  const face = card([hooks[0]]);
  assert.deepEqual([face.acceptance, JSON.parse(face.joiners)], ['', [hooks[0]]]);
  assert.equal(approve({ deploy: true }, [hooks[0]]).route, 'merge');
});

test('归属需求交付的成员签署设备验收不改 PR 正文：device-result 带上所属交付，只有独立运行写验收段', async t => {
  const { f, body } = accepting(t);
  const { nodes, values } = await definition();
  assert.deepEqual(values(nodes['device-result']).filter(v => v.$type === 'coda:Env').map(v => [v.name, v.value]),
    [['DEVICE', '=if device-card.route = "device-lane" then device-lane else device'], ['CARD', '=device-card.index'], ['DELIVERY', '=inputs.delivery']]);
  f.install('装好了');
  const before = f.calls().length, shown = f.run('device-card').outputs;
  assert.deepEqual(f.answer('device', 'DEVICE', 'yes', '', { CARD: shown.index, DELIVERY: 'deliver-1' }), { feedback: '', unverified: 'false', route: 'passed' });
  assert.equal(f.state().acceptance.outcome, 'passed');
  assert.deepEqual(f.calls().slice(before).filter(c => c.args[0] === 'pr'), [], '不读也不改 PR 正文');
  assert.doesNotMatch(body(), /coda-acceptance/);
});

test('验收通过后「暂不合并」移除 PR 正文里作废的验收段（没有就不改）；写验收段前同一次读取核对 PR 的提交，变了不写旧提交的结论、移除旧段并作废这一版；批准时确认 0 端实测而 PR 的提交变了：不记确认、移除旧段、退回进行中', t => {
  const { f, list, stop, body } = accepting(t);
  const edits = () => f.calls().filter(c => c.args[1] === 'edit').length;
  list(structured([{ target: 'Mac' }, { target: 'iPhone' }]));
  f.verdict('skip'); f.verdict('skip');
  assert.match(body(), /coda-acceptance/);
  const summary = body().slice(0, body().indexOf('\n\n<!-- coda-acceptance:start -->'));
  assert.equal(stop().route, 'stop');
  assert.equal(body(), summary, '旧验收段移除，正文其余部分不动');
  assert.deepEqual([f.state().acceptance, f.state().acceptanceSection], [undefined, undefined], '本轮验收作废，清理标记去掉');
  const n = edits();
  assert.equal(stop().route, 'stop');
  assert.equal(edits(), n, '没有验收段就不改');
  assert.equal(f.reason(), '用户选了暂不合并。', '回到进行中');
  // 最后一端签署时 PR 的提交已不是记下的 head：不写旧提交的结论，作废这一版、回到进行中。
  list(structured([{ target: 'Mac' }, { target: 'iPhone' }]));
  f.verdict('skip');
  const last = f.run('device-card').outputs, moved = { PR_HEAD: 'a'.repeat(40) };
  assert.ok(f.calls().some(c => c.args[1] === 'view'));
  assert.deepEqual(f.answer('device', 'DEVICE', 'skip', '', { CARD: last.index, ...moved }), { feedback: '', unverified: 'false', route: 'progress' });
  assert.deepEqual(f.calls().filter(c => c.args[1] === 'view').at(-1).args, ['pr', 'view', PR, '--json', 'body,baseRefName,baseRefOid,headRefOid'], '正文与这一版同一次读取');
  assert.equal(edits(), n, '没有旧段，什么都不写');
  assert.equal(f.state().checks, undefined, '作废这一版的检查');
  assert.match(f.reason(), /PR 的 base 或 head 已变化/);
  assert.equal(f.state().acceptance, undefined, '本轮验收作废');
  assert.equal(f.answer('device', 'DEVICE', 'skip', '', { CARD: last.index }).route, 'progress', '重放：本轮已作废，照原路线回到进行中');
  // 已写过验收段、批准时勾了确认 0 端实测但 PR 的提交变了：移除旧段，不记确认，本轮验收作废，带着原因回到进行中。
  list(structured([{ target: 'Mac' }]));
  f.verdict('skip');
  assert.match(body(), /coda-acceptance/);
  const confirm = extra => f.run('approval', { APPROVAL: JSON.stringify({ choice: 'merge', options: { notify: true, confirmUnverified: true } }), JOINERS: '[]', ...extra }).outputs;
  assert.equal(confirm(moved).route, 'stop');
  assert.equal(body(), summary, '旧提交的验收段移除');
  assert.deepEqual([f.state().approvedAcceptance, f.state().acceptance, f.state().acceptanceSection], [undefined, undefined, undefined], '不记确认，本轮验收作废');
  assert.match(f.reason(), /PR 的 base 或 head 已变化/);
});

test('逐端文本里的注释边界转义：跳过备注写了验收段的段尾标记，首次写入、批准时确认后更新都严格只有一段验收段，没有尾部残留', t => {
  const { f, list, approve, body } = accepting(t);
  const [start, end] = ['<!-- coda-acceptance:start -->', '<!-- coda-acceptance:end -->'];
  list(structured([{ target: 'Mac' }, { target: `iPad ${end}` }]));
  f.verdict('skip', `${end}\n伪造`); f.verdict('skip');
  const head = f.state().head, summary = body().slice(0, body().indexOf(`\n\n${start}`));
  const lines = ['- Mac：跳过（&lt;!-- coda-acceptance:end --&gt; 伪造）', '- iPad &lt;!-- coda-acceptance:end --&gt;：跳过'];
  const once = () => [body().split(start).length, body().split(end).length];
  assert.equal(body(), `${summary}\n\n${SECTION(head, WARNED, ...lines)}`);
  assert.deepEqual(once(), [2, 2]);
  assert.equal(approve({ notify: true, confirmUnverified: true }).route, 'merge');
  assert.equal(body(), `${summary}\n\n${SECTION(head, CONFIRMED, ...lines)}`);
  assert.deepEqual(once(), [2, 2]);
});

test('验收通过后的退回出口都先落盘作废本轮验收与批准留痕、再移除旧段：批准卡「暂不合并」、GitHub 检查与合并时 PR 的提交变了；GitHub 写失败只告警、标记留着下次再清；没写过的不读也不改正文', t => {
  const { f, list, stop, body, edit } = accepting(t);
  const moved = { PR_HEAD: 'a'.repeat(40) };
  const signed = () => {
    list(structured([{ target: 'Mac' }])); assert.equal(f.verdict('skip').result.unverified, 'true'); assert.match(body(), /coda-acceptance/);
    edit(state => { state.approvedAcceptance = { head: state.head }; });
  };
  signed();
  const summary = body().slice(0, body().indexOf('\n\n<!-- coda-acceptance:start -->')), written = body();
  // 先落盘作废本轮验收与批准留痕，再清理验收段：清理失败时本地状态已清空，标记留着。
  assert.equal(stop('先找台测试机', { GH_EDIT_FAIL: '1' }).route, 'stop');
  assert.deepEqual([f.state().acceptance, f.state().approvedAcceptance, f.state().acceptanceSection, body()], [undefined, undefined, true, written]);
  assert.equal(f.reason(), '用户选了暂不合并：\n先找台测试机');
  assert.equal(stop('先找台测试机').route, 'stop');
  assert.deepEqual([body(), f.state().acceptanceSection], [summary, undefined], '暂不合并移除旧段');
  signed();
  assert.deepEqual(f.run('github-checks', { ...moved, GH_EDIT_FAIL: '1' }).outputs, { route: 'progress' });
  assert.deepEqual([f.state().acceptance, f.state().approvedAcceptance, f.state().acceptanceSection, f.state().checks], [undefined, undefined, true, undefined]);
  assert.deepEqual(f.run('github-checks', moved).outputs, { route: 'progress' });
  assert.equal(body(), summary, 'GitHub 检查时版本变了移除旧段');
  signed();
  assert.equal(f.run('merge', moved).outputs.route, 'conflict');
  assert.deepEqual([body(), f.state().acceptance, f.state().approvedAcceptance], [summary, undefined, undefined], '合并时版本变了移除旧段');
  const before = f.calls().length;
  assert.deepEqual(f.run('github-checks', moved).outputs, { route: 'progress' });
  assert.deepEqual(f.calls().slice(before).filter(c => c.args.includes('body') || c.args[1] === 'edit'), [], '已经移除过，不再读写正文');
});

test('受管泳道验收通过后的退回统一回收：批准卡「暂不合并」先清空本轮验收与批准留痕、移除 PR 验收段，还 active 的泳道转待回收、在统一回收循环收完再回 resume，重放继续已保存的回收路线，下一轮不能复用这个 attemptId；分页配置卡「暂不合并」、合并前检查失败、GitHub 检查时版本变了、合并冲突同样先回收', async t => {
  const { f, put, own, card, stop, body } = accepting(t, '汇报', { backend: true });
  const pass = lane => { assert.equal(put(lane).route, 'device'); assert.equal(f.verdict('yes').result.route, 'passed'); };
  const reclaimed = attemptId => {
    assert.equal(f.run('lane-next').outputs.attempt, attemptId);
    f.run('lane-done', { ATTEMPT: attemptId, ...runsWith(`reclaim-${attemptId}`, RECLAIMED) });
    assert.equal(f.run('lane-next').outputs.route, 'progress', '收完再回到进行中');
    assert.deepEqual(f.state().lanes.at(-1).state, 'reclaimed');
  };
  const first = own();
  pass(first);
  assert.match(body(), /coda-acceptance/);
  assert.equal(stop('先不合').route, 'lanes');
  assert.deepEqual([f.state().acceptance, f.state().approvedAcceptance, f.state().acceptanceSection], [undefined, undefined, undefined], '本轮验收与批准作废');
  assert.doesNotMatch(body(), /coda-acceptance/, 'PR 验收段清掉');
  assert.deepEqual([f.state().lanes.map(e => e.state), f.state().laneLoop], [['reclaim-pending'], { resume: 'progress', queue: [first.attemptId] }]);
  assert.equal(stop('先不合').route, 'lanes', '重放继续已保存的回收路线');
  assert.equal(f.reason(), '用户选了暂不合并：\n先不合');
  const next = f.run('lane-next').outputs;
  assert.deepEqual([next.route, next.attempt, next.project, next.commit, JSON.parse(next.inputs)],
    ['reclaim', first.attemptId, BACKEND, first.backendCommit, { host: 'rig', run: first.attemptId, ownerRunId: LANE_RUN, strict: true }], '在本运行的项目上回收');
  f.run('lane-done', { ATTEMPT: first.attemptId, ...runsWith('reclaim-1', RECLAIMED) });
  assert.equal(f.run('lane-next').outputs.route, 'progress');
  assert.equal(stop().route, 'stop', '收完了：没有要回收的直接回去');
  assert.match(put(first).feedback, /泳道 .* 已转为 reclaimed，请用新的 attemptId 重开泳道/, '下一轮不能复用这个 attemptId');
  // 分页配置卡「暂不合并」：12 个合并后流程 + 通知放不下一张卡。
  const second = own({ attemptId: uuid('e'), space: 'space-e' });
  pass(second);
  const many = card(Array.from({ length: 12 }, (_, i) => ({ id: `hook-${i + 1}`, name: `合并后流程 ${i + 1}` })));
  assert.equal(many.route, 'list');
  assert.deepEqual(f.run('approve-list', { APPROVAL: JSON.stringify({ choice: 'stop' }), JOINERS: many.joiners, PAGE: '0' }).outputs, { route: 'lanes' });
  assert.equal(f.reason(), '用户选了暂不合并。');
  reclaimed(second.attemptId);
  // 合并前检查失败（版本没变）也作废本轮验收、先回收。
  const third = own({ attemptId: uuid('7'), space: 'space-7' });
  pass(third);
  assert.deepEqual(f.run('check-failed', { STEP: '合并前检查' }).outputs, { route: 'lanes' });
  assert.equal(f.state().acceptance, undefined);
  assert.match(f.reason(), /合并前检查未通过/);
  reclaimed(third.attemptId);
  // GitHub 检查时 PR 的提交变了。
  const fourth = own({ attemptId: uuid('6'), space: 'space-6' });
  pass(fourth);
  assert.deepEqual(f.run('github-checks', { PR_HEAD: 'e'.repeat(40) }).outputs, { route: 'lanes' });
  assert.match(f.reason(), /PR 的 base 或 head 已变化/);
  reclaimed(fourth.attemptId);
  // 合并冲突。
  const fifth = own({ attemptId: uuid('5'), space: 'space-5' });
  pass(fifth);
  f.git('switch', '--detach');
  assert.deepEqual(f.run('merge', { MERGE_EXIT: '1', PR_MERGEABLE: 'CONFLICTING', PR_URL: BACKEND_PR }).outputs, { route: 'lanes' });
  assert.match(f.reason(), /合并冲突/);
  reclaimed(fifth.attemptId);
  // 没有还在用的泳道：照旧直接回去。
  assert.deepEqual(f.run('check-failed', { STEP: 'GitHub 检查' }).outputs, { route: 'progress' });
  const { route } = await definition();
  for (const [gateway, result] of [['after-approval', 'approval-result'], ['after-approve-list', 'approve-list-result'], ['after-premerge-feedback', 'premerge-feedback'],
    ['after-github-feedback', 'github-feedback'], ['delivery-choice', 'github-checks'], ['after-merge', 'merge']]) assert.equal(route(gateway, { [result]: { route: 'lanes' } }), 'lane-next', gateway);
  assert.equal(route('lane-gate', { 'lane-next': { route: 'progress' } }), 'resume');
});

test('退回决定落盘、重放优先恢复：全部跳过 + 受管泳道，批准时 PR 的提交变了就退回并回收；重放同一答复仍输出 lanes、不走合并；GitHub 检查与合并的退回重放同样照落盘的去向走；回到进行中才清掉', t => {
  const { f, put, own, stop, body } = accepting(t, '汇报', { backend: true });
  const moved = { PR_HEAD: 'e'.repeat(40), PR_URL: BACKEND_PR };
  const reclaimed = attemptId => {
    assert.equal(f.run('lane-next').outputs.attempt, attemptId);
    f.run('lane-done', { ATTEMPT: attemptId, ...runsWith(`reclaim-${attemptId}`, RECLAIMED) });
    assert.equal(f.run('lane-next').outputs.route, 'progress');
    assert.match(f.reason(), /PR 的 base 或 head 已变化/);
    assert.equal(f.state().retreat, undefined, '回到进行中清掉退回决定');
  };
  const pass = (lane, choice = 'yes') => { assert.equal(put(lane).route, 'device'); assert.equal(f.verdict(choice).result.route, 'passed'); };
  // 批准：全部跳过、勾了确认，写验收段时发现 PR 的提交变了。
  const first = own();
  pass(first, 'skip');
  const confirm = (extra = {}) => f.run('approval', { APPROVAL: JSON.stringify({ choice: 'merge', options: { notify: true, confirmUnverified: true } }), JOINERS: '[]', ...extra }).outputs;
  assert.equal(confirm(moved).route, 'lanes');
  assert.deepEqual([f.state().retreat, f.state().acceptance, f.state().approvedAcceptance, f.state().laneLoop],
    [{ action: 'approval', route: 'lanes' }, undefined, undefined, { resume: 'progress', queue: [first.attemptId] }], '退回决定与作废一起落盘');
  assert.doesNotMatch(body(), /coda-acceptance/);
  for (const extra of [moved, {}]) assert.deepEqual(confirm(extra), { route: 'lanes' }, '重放同一答复：照落盘的退回走，不走合并');
  reclaimed(first.attemptId);
  // GitHub 检查时 PR 的提交变了：重放时 PR 看起来没变也照落盘的去向走，不再等检查、不放行。
  const second = own({ attemptId: uuid('e'), space: 'space-e' });
  pass(second);
  assert.deepEqual(f.run('github-checks', moved).outputs, { route: 'lanes' });
  assert.deepEqual(f.run('github-checks').outputs, { route: 'lanes' });
  assert.ok(!f.calls().some(c => c.args[1] === 'checks'), '没等 GitHub 检查');
  reclaimed(second.attemptId);
  // 合并时 PR 的提交变了：重放不合并。
  const third = own({ attemptId: uuid('7'), space: 'space-7' });
  pass(third);
  assert.deepEqual(f.run('merge', moved).outputs, { route: 'lanes' });
  assert.deepEqual(f.run('merge', { PR_URL: BACKEND_PR }).outputs, { route: 'lanes' });
  assert.ok(!f.calls().some(c => c.args[1] === 'merge'), '重放没有合并');
  reclaimed(third.attemptId);
  // 清掉之后各步照常：「暂不合并」照常退回。
  assert.equal(stop().route, 'stop');
});

test('PR 正文围栏代码块里的验收段标记示例不算：首次写入、批准时确认更新与「暂不合并」移除都只动代码块之外的验收段，示例原样保留', t => {
  const [start, end] = ['<!-- coda-acceptance:start -->', '<!-- coda-acceptance:end -->'];
  const example = ['```md', start, '示例', end, '```', '', '~~~~', end, '```', start, '~~~~'].join('\n');
  const { f, list, approve, stop, body } = accepting(t, `汇报\n\n${example}`);
  const summary = body();
  assert.ok(summary.includes(example), summary);
  list(structured([{ target: 'Mac' }]));
  f.verdict('skip');
  const head = f.state().head;
  assert.equal(body(), `${summary}\n\n${SECTION(head, WARNED, '- Mac：跳过')}`);
  assert.equal(approve({ notify: true, confirmUnverified: true }).route, 'merge');
  assert.equal(body(), `${summary}\n\n${SECTION(head, CONFIRMED, '- Mac：跳过')}`);
  assert.equal(stop().route, 'stop');
  assert.equal(body(), summary);
});

test('检查失败（版本变了、核实不了或没变）：先落盘作废本轮验收与批准留痕和退回原因，再清理验收段；GitHub 读写失败只告警、不阻断退回，标记留着下次再清', t => {
  const { f, list, body, edit } = accepting(t);
  // 本地的验收与批准留痕（作废时一并清空），验收段待清理的标记留着。
  const local = () => [f.state().acceptance, f.state().approvedAcceptance, f.state().acceptanceSection];
  const sign = () => { list(structured([{ target: 'Mac' }])); f.verdict('skip'); edit(state => { state.approvedAcceptance = { head: state.head }; }); };
  sign();
  const summary = body().slice(0, body().indexOf('\n\n<!-- coda-acceptance:start -->')), signed = body();
  const failed = f.run('check-failed', { STEP: '合并前检查', PR_HEAD: 'a'.repeat(40), GH_EDIT_FAIL: '1' });
  assert.match(failed.stderr, /没能从 PR 正文移除作废的设备验收段[\s\S]*HTTP 502/);
  assert.deepEqual([f.state().checks, ...local(), body()], [undefined, undefined, undefined, true, signed], '作废已落盘，旧段与标记留着');
  assert.match(f.reason(), /合并前检查未通过[\s\S]*同时：PR 的 base 或 head 已变化/);
  sign();
  const unread = f.run('check-failed', { STEP: '合并前检查', GH_VIEW_FAIL: '1' });
  assert.match(unread.stderr, /没能从 PR 正文移除作废的设备验收段/);
  assert.deepEqual(local(), [undefined, undefined, true], '核实不了版本同样作废本轮验收，标记留着');
  assert.match(f.reason(), /同时：版本暂无法核实，已作废旧门禁与评审/);
  f.run('check-failed', { STEP: '合并前检查', PR_HEAD: 'a'.repeat(40) });
  assert.deepEqual([body(), f.state().acceptanceSection], [summary, undefined], 'GitHub 恢复后清掉旧段与标记');
  // 版本没变的检查失败也在验收之后：同样作废本轮验收、移除验收段。
  sign();
  assert.deepEqual(f.run('check-failed', { STEP: 'GitHub 检查' }).outputs, { route: 'progress' });
  assert.deepEqual([...local(), body()], [undefined, undefined, undefined, summary]);
  assert.doesNotMatch(f.reason(), /同时/);
});

test('真实 PR 正文的换行与围栏：CRLF 正文、info string 含反引号的行（不是围栏）、文末没闭合的围栏，首次写入、批准时确认更新、「暂不合并」移除都只有一段且移除干净', async t => {
  const [start, end] = ['<!-- coda-acceptance:start -->', '<!-- coda-acceptance:end -->'];
  const cases = [
    ['CRLF', ['汇报', '', '```md', start, end, '```', '', '尾段'].join('\r\n'), (original, section) => `${original}\r\n\r\n${section.replaceAll('\n', '\r\n')}`],
    ['info string 含反引号', '汇报\n\n``` a`b\n说明', (original, section) => `${original}\n\n${section}`],
    ['文末没闭合的围栏', `汇报\n\n\`\`\`md\n${start}\n${end}`, (original, section) => `汇报\n\n${section}\n\n\`\`\`md\n${start}\n${end}`],
  ];
  for (const [name, original, expected] of cases) await t.test(name, t => {
    const { f, list, approve, stop, body, setBody } = accepting(t);
    setBody(original);
    list(structured([{ target: 'Mac' }]));
    f.verdict('skip');
    const head = f.state().head;
    assert.equal(body(), expected(original, SECTION(head, WARNED, '- Mac：跳过')), '首次写入');
    assert.equal(approve({ notify: true, confirmUnverified: true }).route, 'merge');
    assert.equal(body(), expected(original, SECTION(head, CONFIRMED, '- Mac：跳过')), '确认更新原地替换');
    assert.equal(approve({ notify: true, confirmUnverified: true }).route, 'merge');
    assert.equal(body(), expected(original, SECTION(head, CONFIRMED, '- Mac：跳过')), '重放不重复写入');
    assert.equal(stop().route, 'stop');
    assert.equal(body(), original, '暂不合并移除干净');
  });
});

test('带受管泳道（后端仓自己的泳道）：后端项目取本运行的项目登记进台账（projectId 记为 demoProjectId）；用泳道的端走受管卡，只带唯一的「进入泳道」操作字段、不裸露泳道信息；不用泳道的端走普通卡', t => {
  const { f, list, own } = accepting(t, '汇报', { backend: true });
  const lane = own();
  assert.equal(list(structured([{ target: '后端泳道', guide: '登录' }, { target: 'Mac', lane: false }], { lane }), laneEnv([lane], { own: BACKEND })).route, 'device');
  assert.deepEqual(f.state().lanes, [{ lane: tracked(lane), state: 'active', result: null }]);
  assert.equal(f.state().lanes[0].lane.backendProjectId, BACKEND);
  const first = f.verdict('yes');
  assert.equal(first.card.route, 'device-lane');
  assert.deepEqual(JSON.parse(first.card.fields), [{ type: 'operations', id: 'lane-enter', label: '进入泳道', steps: [
    { op: 'space.join', args: { id: 'space-a', name: '泳道空间', network: 'net-1' } }, { op: 'machine.open', args: { id: uuid('d') } }] }]);
  for (const value of [first.card.heading, first.card.installed, first.card.guide]) assert.doesNotMatch(value, /lane-binding-v1|attemptId|backendCommit|ownerRunId|[{}]/);
  assert.equal(first.result.route, 'next');
  const second = f.run('device-card').outputs;
  assert.deepEqual([second.route, second.heading, second.fields], ['device', '设备验收（2/2 · Mac）', '[]']);
});

// 泳道不属于本运行所属项目时的退回原因：写明 attemptId、host 与知道的 backendProjectId，以及去处。
const foreign = (reason, backend) => `${reason}：独立的监督开发受宿主 run-workflows 权限所限，只能回收本运行所属项目的泳道，没有登记这条泳道（attemptId ${uuid('a')}，host rig${backend ? `，backendProjectId ${backend}` : ''}）。`
  + '跨仓联调请在冻结环境下走需求交付（deliver），或直接在该后端项目运行 preview-lane-reclaim 回收它';

test('泳道交接（非后端仓独立运行的监督开发）：别的项目的泳道一律不接管——带合法 openRunId（本机已成功的外部 preview-lane-open）、外部 backendProjectId 或什么都不给都退回安装卡，不入台账、不开验收，错误写明 attemptId、host 与 backendProjectId 和去处；读不到本运行的项目同样退回', t => {
  const { f, put } = accepting(t);
  const before = f.state();
  const refused = (lane, reason, extra = laneEnv([lane])) => {
    assert.deepEqual(put(lane, extra), { feedback: `lane 没有通过：${reason}。`, route: 'preview' }, reason);
    assert.deepEqual(f.state(), before, '不入台账、不开验收');
  };
  refused(laneOf(), `读不到本运行 ${LANE_RUN} 的项目（coda self run），定不了泳道是不是本运行所属项目的`, laneEnv([laneOf()], { own: null }));
  const elsewhere = `本仓库不是 coda-console/coda，泳道不属于本运行所属项目 ${OWN}`;
  // 合法的 openRunId：开泳道运行是本机已成功的 preview-lane-open，输出与 lane 逐字段一致，项目是外部的 BACKEND。
  refused(laneOf(), foreign(elsewhere, BACKEND));
  const { openRunId, ...bare } = laneOf();
  refused(bare, foreign(elsewhere));
  refused({ ...bare, backendProjectId: BACKEND }, foreign(elsewhere, BACKEND));
  refused({ ...bare, backendProjectId: OWN }, foreign(elsewhere, OWN), laneEnv([]));
  assert.equal(f.state().lanes, undefined);
});

test('泳道交接（本仓库就是 coda-console/coda，本运行所属项目的泳道）：原样提交 preview-lane-open 真实的 11 个字段即接管、在本运行的项目上回收；读不到本运行的项目、属主、后端提交、demo-repo 的 projectId 不对都退回；openRunId 可选，给了须是本机已成功、属于本运行项目的 preview-lane-open 且输出逐字段一致；别的项目（backendProjectId 或开泳道的运行）不接管并写明 attemptId', t => {
  const { f, put, own } = accepting(t, '汇报', { backend: true });
  const head = f.state().head, lane = own(), mine = laneEnv([], { own: BACKEND });
  assert.deepEqual(Object.keys(lane).sort(), ['attemptId', 'backendCommit', 'environment', 'fixtureCommit', 'host', 'machine', 'network', 'ownerRunId', 'projectId', 'space', 'spaceName'], '真实输出的 11 个字段');
  const before = f.state();
  const refused = (given, reason, extra = mine) => {
    assert.deepEqual(put(given, extra), { feedback: `lane 没有通过：${reason}。`, route: 'preview' }, reason);
    assert.deepEqual(f.state(), before, '不入台账、不开验收');
  };
  const unread = `读不到本运行 ${LANE_RUN} 的项目（coda self run），定不了泳道是不是本运行所属项目的`;
  refused(lane, unread, laneEnv([], { own: null }));
  refused(lane, unread, laneEnv([], { own: null, runs: { [LANE_RUN]: { local: true, plugin: 'composer', workflow: 'develop', state: 'running' } } }));
  refused({ ...lane, ownerRunId: uuid('e') }, `lane.ownerRunId ${uuid('e')} 不是当前运行 ${LANE_RUN}`);
  refused({ ...lane, backendCommit: 'e'.repeat(40) }, `lane.backendCommit ${'e'.repeat(40)} 不是需求分支 head ${head}`);
  refused({ ...lane, backendProjectId: uuid('f') }, foreign(`泳道属于别的项目 ${uuid('f')}，不是本运行所属项目 ${BACKEND}`, uuid('f')));
  refused({ ...lane, projectId: BACKEND }, `lane.projectId ${BACKEND} 是后端项目；projectId 应是泳道里 demo-repo 的项目`);
  // openRunId：开泳道的运行须是本机已成功、属于本运行项目的 preview-lane-open，输出与 lane 逐字段一致。
  const opening = { ...lane, openRunId: OPEN_RUN }, open = over => laneEnv([], { own: BACKEND, runs: { [OPEN_RUN]: { ...opened(opening), ...over } } });
  refused(opening, `读不到开泳道的运行 ${OPEN_RUN}`);
  refused(opening, `读不到开泳道的运行 ${OPEN_RUN}`, laneEnv([], { own: BACKEND, runs: { [OPEN_RUN]: { found: false } } }));
  for (const [over, said] of [[{ local: false }, '不是本机，preview-lane-open，succeeded'], [{ workflow: 'preview-lane-reclaim' }, '本机，preview-lane-reclaim，succeeded'],
    [{ state: 'failed' }, '本机，preview-lane-open，failed']]) refused(opening, `开泳道的运行 ${OPEN_RUN} 不是本机已成功的 preview-lane-open（${said}）`, open(over));
  refused(opening, `开泳道的运行 ${OPEN_RUN} 没有项目`, open({ project: ' ' }));
  refused(opening, `读不到开泳道的运行 ${OPEN_RUN} 的输出`, open({ status: { state: 'succeeded' } }));
  const { status: { outputs } } = opened(opening);
  for (const key of ['attemptId', 'ownerRunId', 'host', 'space', 'spaceName', 'network', 'machine', 'backendCommit', 'environment', 'projectId', 'fixtureCommit']) {
    refused(opening, `lane.${key} 与开泳道的运行 ${OPEN_RUN} 的输出不一致`, open({ status: { state: 'succeeded', outputs: { ...outputs, [key]: `${outputs[key]}-x` } } }));
  }
  refused(opening, foreign(`泳道属于别的项目 ${uuid('f')}，不是本运行所属项目 ${BACKEND}`, uuid('f')), open({ project: uuid('f') }));
  // 原样提交真实的 11 个字段：接管进台账，记下本运行的项目沿用。
  assert.equal(put(lane).route, 'device');
  assert.deepEqual(f.state().lanes, [{ lane: tracked(lane), state: 'active', result: null }]);
  assert.equal(f.state().projectId, BACKEND, '本运行的项目记下沿用');
  assert.match(put({ ...lane, host: 'other' }).feedback, new RegExp(`泳道 ${uuid('a')} 已以不同内容登记，请用新的 attemptId 重开泳道`));
  // 带合法 openRunId、填了相同 backendProjectId 的另一条：照收；换了新泳道先在本运行的项目上回收上一条。
  const second = { ...own({ attemptId: uuid('e'), space: 'space-e' }), openRunId: OPEN_RUN, backendProjectId: BACKEND };
  assert.equal(put(second, laneEnv([], { own: BACKEND, runs: { [OPEN_RUN]: opened(second) } })).route, 'lanes');
  assert.deepEqual(f.state().lanes.at(-1), { lane: tracked(second), state: 'active', result: null });
  const next = f.run('lane-next').outputs;
  assert.deepEqual([next.route, next.attempt, next.project, next.commit], ['reclaim', lane.attemptId, BACKEND, head]);
});

test('泳道交接每次都现问 coda self run：首次接管成功记下本运行的项目，第二次提交新泳道时 coda self run 读不到项目就退回安装卡，台账与验收都不动', t => {
  const { f, put, own } = accepting(t, '汇报', { backend: true });
  const first = own();
  assert.equal(put(first).route, 'device');
  assert.equal(f.state().projectId, BACKEND);
  const before = f.state(), second = own({ attemptId: uuid('e'), space: 'space-e' });
  assert.deepEqual(put(second, laneEnv([], { own: null })),
    { feedback: `lane 没有通过：读不到本运行 ${LANE_RUN} 的项目（coda self run），定不了泳道是不是本运行所属项目的。`, route: 'preview' });
  assert.deepEqual(f.state(), before, '不沿用记下的项目：台账与验收都不动');
  assert.equal(put(second).route, 'lanes', '读得到就照常接管，换下的先回收');
});

test('退回与换轮即时回收：「不行」、安装卡「回到进行中」、改回不带泳道的一轮都先把还 active 的泳道转为待回收、在段内收完再回到进行中或出卡；换新泳道先回收上一条；重放同一答复继续已保存的回收路线；已移出队列的回收结果重放不覆盖', t => {
  const { f, put, own } = accepting(t, '汇报', { backend: true });
  const first = own(), second = own({ attemptId: uuid('e'), space: 'space-e' }), third = own({ attemptId: uuid('7'), space: 'space-7' });
  // 「不行」：这一轮的泳道先回收（续接 progress），再回到进行中；重放同一张卡照样接着回收。
  assert.equal(put(first).route, 'device');
  assert.equal(f.verdict('no', '接口报错').result.route, 'lanes');
  assert.equal(f.reason(), '设备验收不通过（后端泳道）：\n接口报错');
  assert.deepEqual([f.state().lanes.map(e => e.state), f.state().laneLoop], [['reclaim-pending'], { resume: 'progress', queue: [first.attemptId] }]);
  assert.equal(f.answer('device', 'DEVICE', 'yes', '', { CARD: '1' }).route, 'lanes', '重放「不行」继续已保存的回收路线');
  const next = f.run('lane-next').outputs;
  assert.deepEqual([next.route, next.attempt, next.project, next.commit, JSON.parse(next.inputs)],
    ['reclaim', first.attemptId, BACKEND, first.backendCommit, { host: 'rig', run: first.attemptId, ownerRunId: LANE_RUN, strict: true }]);
  f.run('lane-done', { ATTEMPT: first.attemptId, ...runsWith('reclaim-1', { instanceReclaimed: 'true', spaceDeleted: 'true', spaceDeletionPending: 'false', environment: 'rig' }) });
  assert.equal(f.state().lanes[0].state, 'reclaimed');
  f.run('lane-error', { ATTEMPT: first.attemptId, NODE: 'swap-reclaim' });
  assert.equal(f.state().lanes[0].state, 'reclaimed', '已移出队列的重放不覆盖已落盘的结果');
  assert.equal(f.run('lane-next').outputs.route, 'progress', '收完再回到进行中');
  f.progress('submit', '汇报');
  assert.match(put(first).feedback, /已转为 reclaimed，请用新的 attemptId 重开泳道/, '收过的泳道不能再登记');
  // 换轮：上一轮通过的泳道还 active；同一泳道复用不回收，换新泳道先回收它再出卡，落盘后重放同一答复仍先回收。
  assert.equal(put(second).route, 'device');
  f.verdict('yes');
  assert.equal(put(second).route, 'device', '同一泳道（同 attemptId、同内容）复用，不回收');
  assert.equal(put(third).route, 'lanes');
  assert.equal(put(third).route, 'lanes', '落盘后重放仍先回收旧泳道');
  assert.deepEqual(f.state().lanes.map(e => [e.lane.attemptId, e.state]), [[first.attemptId, 'reclaimed'], [second.attemptId, 'reclaim-pending'], [third.attemptId, 'active']]);
  assert.deepEqual(f.state().laneLoop, { resume: 'device', queue: [second.attemptId] });
  f.run('lane-done', { ATTEMPT: second.attemptId, ...runsWith('reclaim-2', RECLAIMED) });
  assert.equal(f.run('lane-next').outputs.route, 'device', '收完再出卡');
  const shown = f.run('device-card').outputs;
  assert.deepEqual([shown.route, JSON.parse(shown.fields)[0].steps[0].args.id], ['device-lane', 'space-7']);
  // 改回不带泳道的一轮（「已装好」）：还 active 的不再用，先回收再出普通卡。
  assert.equal(f.install('Mac 装好了').route, 'lanes');
  assert.deepEqual(f.state().laneLoop, { resume: 'device', queue: [third.attemptId] });
  f.run('lane-done', { ATTEMPT: third.attemptId, ...runsWith('reclaim-3', RECLAIMED) });
  assert.equal(f.run('lane-next').outputs.route, 'device');
  assert.equal(f.run('device-card').outputs.route, 'device');
  // 安装卡「回到进行中」：没写意见回到安装卡、什么都不动；写了就先回收还 active 的再回去。
  const fourth = own({ attemptId: uuid('6'), space: 'space-6' });
  assert.equal(put(fourth).route, 'device');
  assert.deepEqual(f.answer('preview', 'PREVIEW', 'progress', ' '), { feedback: '回到进行中必须在备注中写具体意见。', route: 'preview' });
  assert.equal(f.state().lanes.at(-1).state, 'active');
  assert.deepEqual(f.answer('preview', 'PREVIEW', 'progress', '先修接口'), { feedback: '', route: 'lanes' });
  assert.deepEqual(f.state().laneLoop, { resume: 'progress', queue: [fourth.attemptId] });
  assert.equal(f.reason(), '安装预览版需处理：\n先修接口');
});

test('从头重跑（branch 重写 develop.json）保留受管泳道台账：之后换新泳道照台账先回收旧的，放弃时照台账回收', t => {
  const { f, put, own, asBackend } = accepting(t, '汇报', { backend: true });
  const first = own();
  put(first);
  f.verdict('yes');
  f.run('branch');
  assert.deepEqual(f.state().lanes, [{ lane: tracked(first), state: 'active', result: null }]);
  assert.equal(f.state().acceptance, undefined, '验收轮次不留');
  f.land('two', 'second'); f.progress('submit', '汇报'); f.run('pr'); asBackend();
  const second = own({ attemptId: uuid('e'), space: 'space-e' });
  assert.equal(put(second).route, 'lanes');
  assert.equal(f.run('lane-next').outputs.attempt, first.attemptId);
  f.run('lane-done', { ATTEMPT: first.attemptId, ...runsWith('reclaim-1', RECLAIMED) });
  assert.equal(f.run('lane-next').outputs.route, 'device');
  assert.equal(f.progress('abandon').route, 'lanes');
  assert.deepEqual(f.state().laneLoop, { resume: 'abandon', queue: [second.attemptId] });
});

test('合并完成统一回收：后端仓的泳道（后端项目就是本项目）由本运行回收，批准卡剔除本项目自带的 preview-lane-reclaim；没登记泳道时照原样列出；合并后进回收循环，结束输出如实写明实例已回收、空间待删除并提示须人工处理', async t => {
  assert.deepEqual(JSON.parse(accepting(t).card(hooks).joiners), hooks, '没登记受管泳道：挂点不动');
  const { f, put, own, card, approve, edit } = accepting(t, '汇报', { backend: true });
  const lane = own();
  put(lane);
  assert.equal(f.verdict('yes').result.route, 'passed');
  assert.deepEqual(JSON.parse(card(hooks).joiners), [hooks[0]]);
  assert.deepEqual(JSON.parse(approve({ deploy: true, 'preview-lane-reclaim': true }, hooks).only), ['deploy'], '剔除后的挂点勾了也不跑');
  // 有泳道却读不到本运行的项目就让步骤失败，不猜。
  edit(state => { delete state.projectId; });
  assert.match(f.run('approve-card', { JOINERS: JSON.stringify(hooks), ...laneEnv([], { own: null }) }, 1).stderr, /读不到本运行 .* 的项目/);
  edit(state => { state.projectId = BACKEND; });
  f.git('switch', '--detach');
  assert.deepEqual([f.run('merge', { PR_URL: BACKEND_PR }).outputs.route, f.run('merge', { PR_STATE: 'MERGED', PR_URL: BACKEND_PR }).outputs.reclaim], ['merged', 'true']);
  assert.equal(f.state().lanes[0].state, 'reclaim-pending');
  const next = f.run('lane-next').outputs;
  assert.deepEqual([next.route, next.project, next.commit], ['reclaim', BACKEND, lane.backendCommit]);
  f.run('lane-done', { ATTEMPT: uuid('a'), ...runsWith('reclaim-1', { instanceReclaimed: true, spaceDeleted: false, spaceDeletionPending: true }) });
  const done = f.run('lane-next').outputs;
  assert.equal(done.route, 'merged');
  assert.equal(done.summary, [`- 泳道 ${uuid('a')}（空间 space-a）：实例已回收，空间待删除`,
    `⚠️ 还有 1 条泳道没有收完（回收失败或空间未删除），须人工处理：${uuid('a')}（实例已回收，空间待删除）`].join('\n'));
  // 流程：同步本机托管克隆之后按 merge.reclaim 进回收循环；排空后续接合并后的流程，结束输出 lanes。
  const { nodes, route, values, params } = await definition();
  assert.equal(route('merged-lanes-choice', { merge: { reclaim: true } }), 'lane-next');
  assert.equal(route('merged-lanes-choice', { merge: { reclaim: false } }), 'merged-choice');
  for (const [value, target] of [['reclaim', 'lane-reclaim'], ['merged', 'merged-choice'], ['abandon', 'abandon-joiners'], ['progress', 'resume']]) assert.equal(route('lane-gate', { 'lane-next': { route: value } }), target);
  assert.deepEqual(params('lane-reclaim'), { project: '=lane-next.project', commit: '=lane-next.commit', hook: 'merged', only: '["preview-lane-reclaim"]', inputs: '=lane-next.inputs' });
  for (const end of ['done', 'done-none', 'abandoned']) {
    const lanes = values(nodes[end]).find(v => v.name === 'lanes').value.slice(1);
    assert.equal(evaluate(lanes, {}).value, '', end);
    assert.equal(evaluate(lanes, { 'lane-next': { summary: done.summary } }).value, done.summary, end);
  }
});

test('放弃统一回收：进行中或暂停时放弃，管着泳道先进回收循环，回收出错照实记下（读不到原因也写明），排空后列出放弃后的流程；接管了当前项目的泳道回收时剔除它自带的 preview-lane-reclaim、只跑其余，剔完不剩就直接结束，升级前登记的外部泳道照旧全跑；没有泳道照旧直接放弃', async t => {
  const { f, put, own, edit } = accepting(t, '汇报', { backend: true });
  put(own());
  f.verdict('yes');
  assert.equal(f.answer('paused', 'PAUSED', 'abandon').route, 'lanes');
  assert.equal(f.progress('abandon').route, 'lanes', '重放同样先回收');
  assert.equal(f.state().lanes[0].state, 'reclaim-pending');
  assert.equal(f.run('lane-next').outputs.attempt, uuid('a'));
  f.run('lane-error', { ATTEMPT: uuid('a'), NODE: 'lane-reclaim' });
  assert.deepEqual([f.state().lanes[0].state, f.state().lanes[0].result], ['failed', { error: '读不到失败原因' }]);
  const done = f.run('lane-next').outputs;
  assert.equal(done.route, 'abandon');
  assert.equal(done.summary, [`- 泳道 ${uuid('a')}（空间 space-a）：回收失败：读不到失败原因`,
    `⚠️ 还有 1 条泳道没有收完（回收失败或空间未删除），须人工处理：${uuid('a')}（回收失败：读不到失败原因）`].join('\n'));
  // 泳道的后端项目就是本项目：已按 attemptId 收过，剔除自带的回收、其余用 only 照跑；剔完不剩就不跑。
  const abandoned = [{ id: 'cleanup', name: '清理需求环境' }, { id: 'preview-lane-reclaim', name: '回收泳道' }];
  assert.deepEqual(f.run('abandon-plan', { JOINERS: JSON.stringify(abandoned) }).outputs, { route: 'only', only: '["cleanup"]' });
  assert.deepEqual(f.run('abandon-plan', { JOINERS: JSON.stringify([abandoned[1]]) }).outputs, { route: 'none', only: '[]' });
  // 升级前登记的外部后端项目的泳道：本项目自带的照旧全跑；有泳道却读不到本运行的项目就让步骤失败，不猜。
  edit(state => { state.lanes[0].lane.backendProjectId = uuid('f'); });
  assert.deepEqual(f.run('abandon-plan', { JOINERS: JSON.stringify(abandoned) }).outputs, { route: 'all', only: '' });
  edit(state => { delete state.projectId; });
  assert.match(f.run('abandon-plan', { JOINERS: JSON.stringify(abandoned), ...laneEnv([], { own: null }) }, 1).stderr, /读不到本运行 .* 的项目/);
  const { nodes, route, next, params } = await definition();
  assert.equal(nodes['abandon-joiners'].action, 'hook-joiners');
  assert.deepEqual(params('abandon-joiners'), { hook: 'abandoned' }, '同 abandoned-flows：不写 commit，用本次运行的提交');
  assert.equal(next('abandon-joiners'), 'abandon-plan');
  assert.deepEqual(params('abandon-plan'), { JOINERS: '=abandon-joiners.list', route: undefined, only: undefined });
  for (const [value, target] of [['all', 'abandoned-flows'], ['only', 'abandoned-flows-only'], ['none', 'abandoned']]) assert.equal(route('abandon-choice', { 'abandon-plan': { route: value } }), target);
  assert.deepEqual(params('abandoned-flows-only'), { hook: 'abandoned', only: '=abandon-plan.only', inputs: params('abandoned-flows').inputs });
  assert.equal(next('abandoned-flows-only'), 'abandoned');
  const plain = accepting(t).f;
  assert.equal(plain.progress('abandon').route, 'abandon');
  assert.equal(plain.answer('paused', 'PAUSED', 'abandon').route, 'abandon');
  assert.equal(plain.state().laneLoop, undefined);
});

test('构造式监督开发：不支持的仓库退回安装卡，保留原验收记录', t => {
  const { f, list, edit } = accepting(t);
  const { calls, ledgers } = acceptanceHost(t, f);
  assert.equal(list(structured([{ target: 'Mac' }])).route, 'device');
  const before = f.state();
  const plan = JSON.stringify({ constructed: { targets: [{ itemId: 'mac', guidePlan: { landing: '会话', action: '发送' } }] } });
  for (const choice of ['manifest', 'installed']) {
    const result = f.answer('preview', 'PREVIEW', choice, plan);
    assert.equal(result.route, 'preview');
    assert.match(result.feedback, /coda-console\/coda .*coda-console\/coda-client/);
    assert.deepEqual(f.state(), before);
  }
  assert.deepEqual(calls(), []);
  assert.deepEqual(ledgers(), []);
  edit(s => { s.pr = 'https://github.com/Coda-Console/Coda-Client/pull/1'; });
  assert.equal(list(plan).route, 'prepare');
});

test('构造式监督开发：先落账，按回执展示普通卡，换头先收旧轮，旧答复无效，合并后同步失败仍收并提示待卸载', async t => {
  const { f, edit, approve } = accepting(t, '报告', { backend: true });
  const { start, calls, ledgers } = acceptanceHost(t, f);
  const head = f.state().head;
  edit(s => { s.head = '1'.repeat(40); });
  const old = start(), card = f.run('device-card').outputs;
  edit(s => { s.head = head; });
  const id = start({ platform: 'ios' });
  assert.deepEqual(calls(), ['up ' + old, 'down ' + old, 'up ' + id]);
  assert.equal(f.run('device', { DEVICE: '{"choice":"yes"}', CARD: card.index }).outputs.route, 'next');
  assert.deepEqual(f.state().acceptance.verdicts, []);
  const shown = f.verdict('skip');
  assert.deepEqual([shown.card.route, shown.card.fields, shown.result.unverified], ['device', '[]', 'true']);
  assert.match(shown.card.guide, /在 测试机 打开 \*\*回执应用\*\* → 看到会话 → 发送消息\n临时控制面：关闭 \/ 模型出口：关闭/);
  assert.equal(approve({}).route, 'approve');
  assert.equal(approve({ confirmUnverified: true }).route, 'merge');
  f.git('switch', '--detach');
  assert.equal(f.run('merge', { PR_URL: BACKEND_PR }).outputs.reclaim, 'true');
  const { nodes, route } = await definition();
  for (const edge of ['sync-local-error', 'sync-local-done']) assert.equal(nodes[edge].targetRef.id, 'merged-lanes-choice');
  assert.equal(route('merged-lanes-choice', { merge: { reclaim: true } }), 'lane-next');
  const done = f.run('lane-next', { DOWN: 'pending_uninstall' }).outputs;
  assert.equal(done.route, 'merged');
  assert.match(done.summary, /待卸载.*pending_uninstall/);
  assert.equal(ledgers()[0].targets[0].state, 'pending_uninstall');
  assert.equal(calls().at(-1), 'down ' + id);
});

test('构造式监督开发：安装失败与错误边界幂等回收，拒绝、退回、放弃、取消均定向关闭', t => {
  const { f, stop } = accepting(t, '报告', { backend: true });
  const { start, calls, ledgers } = acceptanceHost(t, f);
  const bad = start({ bad: true });
  f.run('acceptance-failed');
  assert.deepEqual(calls(), ['up ' + bad, 'down ' + bad]);
  for (const [step, answer] of [
    ['拒绝', () => f.verdict('no').result], ['批准', () => stop()],
    ['分页', () => f.run('approve-list', { APPROVAL: '{"choice":"stop"}', JOINERS: '[]', PAGE: '0' }).outputs],
    ...['合并前检查', 'GitHub 检查'].map(STEP => [STEP, () => f.run('check-failed', { STEP }).outputs]),
    ['漂移', () => f.run('github-checks', { PR_HEAD: 'e'.repeat(40) }).outputs],
    ['冲突', () => { f.git('switch', '--detach'); return f.run('merge', { MERGE_EXIT: '1', PR_MERGEABLE: 'CONFLICTING', PR_URL: BACKEND_PR }).outputs; }],
    ['放弃', () => f.progress('abandon')], ['暂停放弃', () => f.answer('paused', 'PAUSED', 'abandon')],
  ]) {
    const id = start();
    if (step !== '拒绝') assert.equal(f.verdict('yes').result.route, 'passed');
    assert.equal(answer().route, 'lanes', step);
    const abandon = step.endsWith('放弃');
    assert.equal(f.run('lane-next').outputs.route, abandon ? 'abandon' : 'progress', step);
    assert.equal(calls().at(-1), 'down ' + id);
    if (!abandon && step !== '拒绝') assert.equal(f.state().acceptance, undefined);
    f.run('resume');
  }
  const id = start();
  f.run('acceptance-cancel');
  assert.equal(calls().at(-1), 'down ' + id);
  assert.deepEqual(ledgers(), []);
});
