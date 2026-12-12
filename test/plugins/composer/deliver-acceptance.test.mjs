// 需求交付的设备验收（plugins/composer/scripts/deliver.mjs 与 acceptance.mjs）：分端串行、三态结论、0 端实测守卫、签署摘要、退回回收与受管泳道统一回收。
// 从 deliver.test.mjs 拆出，好让 node --test 按文件并行跑；夹具在 deliver-harness.mjs。

import { acceptanceHost } from './acceptance-host.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { fieldsProblem, optionsProblem as protocolOptionsProblem } from '@coda-console/protocol/workflow';
import { DEMO_PROJECT, UNVERIFIED_REFUSAL } from '../../../plugins/composer/scripts/acceptance.mjs';
import { currentApproval, digestOf, saveAtomic } from '../../../plugins/composer/scripts/deliver-lib.mjs';
import { RUN, sha, DIGEST, member, snapshot, ready, joiner, many, fixture, plainFixture, BINDING } from './deliver-harness.mjs';

// —— 9. 设备验收：分端串行、三态结论、0 端实测守卫与受管泳道统一回收（acceptance.mjs） ——
const uuid = digit => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const BACKEND = 'github.com/coda-console/coda';
const lane = (over = {}) => ({ attemptId: uuid('a'), ownerRunId: RUN, backendProjectId: uuid('b'), backendCommit: sha('a'), host: 'rig', space: 'space-a', spaceName: '泳道空间',
  network: 'net-1', machine: uuid('d'), ...over });
const installed = (items, extra = {}, repo = BACKEND) => JSON.stringify({ installed: [`${repo} ${sha('a')}`], items, ...extra });
const reclaimRun = (id, outputs) => ({ id, local: true, state: 'succeeded', status: { state: 'succeeded', ...outputs ? { outputs } : {} } });
const ran = id => ({ RUNS: JSON.stringify([{ workflow: 'preview-lane-reclaim', runId: id, state: 'succeeded' }]) });
// 开了设备验收的交付（后端仓 coda-console/coda 一个 simple 成员）：登记后到安装卡。withUi 再加一个 develop 成员 ui。
function accepting(t, { withUi = false, repo = BACKEND } = {}) {
  const f = fixture(t);
  // 后端成员的项目 ID 是 UUID（lane.backendProjectId 要和它相同）。
  const snap = withUi ? snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })) : snapshot();
  Object.assign(snap.members[0], { projectId: uuid('b'), candidates: [{ id: uuid('b'), name: 'coda' }] });
  f.discover({ ...snap, entryProjectId: uuid('b') });
  const coda = f.add(ready('simple-1', { repo, project: uuid('b') }));
  const ui = withUi ? f.add(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') })) : null;
  const register = () => {
    assert.equal(f.answer('register', { choice: 'register', note: [coda.runId, ...ui ? [ui.runId] : []].join('\n') }, { DEVICES: 'true' }).route, 'acceptance');
    f.run('acceptance-heads');
  };
  register();
  return { f, coda, ui, register };
}
// 安装卡：「已装好」的备注一律是纯文本，「提交验收清单」的备注是 JSON。
const install = (f, note) => f.answer('preview', { choice: 'installed', note });
const submit = (f, note) => f.answer('preview', { choice: 'manifest', note });
// 出当前这一张验收卡，再答它。
const verdict = (f, choice, note = '') => ({ card: f.run('device-card').outputs, result: f.answer('device', { choice, note }) });
// 批准后逐仓合并、跑完合并后流程，直到 hook-next 给出合并后流程与合并以外的去向。
const deliverAll = f => {
  for (let route = f.run('merge').outputs.route; ;) {
    if (route === 'merge') { route = f.run('merge').outputs.route; continue; }
    const next = f.run('hook-next').outputs;
    if (next.route === 'run') { f.run('hook-done', { RUNS: '[]' }); route = 'hooks'; continue; }
    if (next.route === 'merge') { route = 'merge'; continue; }
    return next.route;
  }
};

test('设备验收纯文本备注（旧写法）照常：严格核对安装行，只出一张「设备验收 · 设备」普通卡（无字段）；给出结论后才记下验收的 head，批准卡顶部写分端汇总、没有确认项', t => {
  const { f } = accepting(t);
  const wrong = install(f, `${BACKEND} ${sha('9')}`);
  assert.equal(wrong.route, 'preview');
  assert.match(wrong.feedback, /不是当前阶段成员的仓库与 head/);
  assert.equal(install(f, `${BACKEND} ${sha('a')}`).route, 'device');
  assert.equal(f.ledger().members[0].acceptance, null, '给出结论前不算验收');
  const { card, result } = verdict(f, 'yes', '正常');
  assert.deepEqual([card.route, card.index, card.heading, card.installed, card.guide, card.fields], ['device', '1', '设备验收 · 设备', `${BACKEND} ${sha('a')}`, '', '[]']);
  assert.equal(result.route, 'passed');
  assert.deepEqual(f.ledger().members[0].acceptance.head, sha('a'));
  assert.deepEqual(f.ledger().acceptance.heads, [{ repo: BACKEND, commit: sha('a') }], '签署冻结本阶段的 heads');
  const signed = f.sign({});
  assert.ok(signed.body.startsWith('**设备验收**：实测 1 端、跳过 0 端（设备：通过（正常））\n**交付**：跨仓需求'), signed.body);
  assert.deepEqual(JSON.parse(signed.options), []);
  assert.doesNotMatch(signed.body, /0 端实测/);
});

test('结构化备注分端串行：一次只出当前一张卡（序号与端名、安装版本、3 行短指引），通过、跳过都前进到下一张，每端都给了结论才记签署；同一张卡的答复重放不串到下一张；有实测就没有确认项', t => {
  const { f } = accepting(t);
  assert.equal(submit(f, installed([{ target: 'Mac', guide: '打开设置\n切到账户页\n看头像' }, { target: 'iPhone', guide: '冷启动' }])).route, 'device');
  const first = verdict(f, 'yes');
  assert.deepEqual([first.card.route, first.card.index, first.card.heading, first.card.installed, first.card.guide],
    ['device', '1', '设备验收（1/2 · Mac）', `${BACKEND} ${sha('a')}`, '打开设置\n切到账户页\n看头像']);
  assert.equal(first.result.route, 'next');
  assert.equal(f.ledger().members[0].acceptance, null, '还有一端没给结论');
  assert.equal(f.answer('device', { choice: 'no', note: '重放' }).route, 'next', '已记过的这张卡照原结论走');
  assert.equal(f.ledger().acceptance.verdicts.length, 1);
  const second = verdict(f, 'skip', '没有测试机');
  assert.deepEqual([second.card.index, second.card.heading, second.card.guide], ['2', '设备验收（2/2 · iPhone）', '冷启动']);
  assert.equal(second.result.route, 'passed');
  assert.equal(f.answer('device', { choice: 'skip' }).route, 'passed', '最后一张的重放');
  assert.equal(f.ledger().members[0].acceptance.head, sha('a'));
  const signed = f.sign({});
  assert.match(signed.body, /^\*\*设备验收\*\*：实测 1 端、跳过 1 端（Mac：通过；iPhone：跳过（没有测试机））\n/);
  assert.deepEqual(JSON.parse(signed.options), []);
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
  assert.deepEqual(f.ledger().approvals.at(-1).acceptance,
    { text: 'Mac：通过；iPhone：跳过（没有测试机）', passedCount: 1, skippedCount: 1, allSkipped: false, confirmUnverified: false }, '签署留痕');
});

test('全部跳过（0 端实测）：批准卡顶部醒目警示并追加不默认勾选的「确认按 0 端实测合并」；没勾就批准被打回批准卡，勾了才合并，确认项不当作合并后流程', t => {
  const { f, coda } = accepting(t);
  submit(f, installed([{ target: 'Mac' }, { target: 'iPhone' }]));
  verdict(f, 'skip', '没装好');
  assert.equal(verdict(f, 'skip').result.route, 'passed');
  const signed = f.sign({ [coda.runId]: [joiner('deploy', '部署')] });
  assert.ok(signed.body.startsWith('**⚠️ 本轮设备验收全部跳过（0 端实测）：没有任何一端实际验过。** 合并须勾选「确认按 0 端实测合并」。\n'
    + '**设备验收**：实测 0 端、跳过 2 端（Mac：跳过（没装好）；iPhone：跳过）\n**交付**：'), signed.body);
  assert.match(signed.body, new RegExp(`设备验收：已安装 ${sha('a')}（设备验收全部跳过）`));
  assert.doesNotMatch(signed.body, /验收了/);
  const options = JSON.parse(signed.options);
  assert.equal(protocolOptionsProblem(options), null);
  assert.deepEqual(options.map(o => o.id), ['o_0_0', 'confirmUnverified']);
  assert.deepEqual(options[1], { id: 'confirmUnverified', name: '确认按 0 端实测合并', detail: '本轮设备验收全部跳过，没有任何一端实测；勾上才能合并', default: false });
  for (const ticked of [{ o_0_0: true }, { o_0_0: true, confirmUnverified: false }]) {
    const refused = f.answer('approval', { choice: 'approve', options: ticked }, { MODE: 'options' });
    assert.deepEqual([refused.route, refused.feedback], ['approve', `${UNVERIFIED_REFUSAL}。本次没有批准。`]);
  }
  assert.equal(f.ledger().approvals.length, 0, '打回的不记签署');
  assert.equal(f.answer('approval', { choice: 'approve', options: { o_0_0: true, confirmUnverified: true } }, { MODE: 'options' }).route, 'merge');
  const [approval] = f.ledger().approvals;
  assert.equal(approval.acceptance.confirmUnverified, true);
  assert.equal(approval.acceptance.allSkipped, true);
  assert.deepEqual(approval.payload.members[0].selected, [{ workflow: 'deploy', inputs: {} }]);
  assert.ok(!JSON.stringify(f.ledger().members[0].selected).includes('confirmUnverified'));
  // 「暂不合并」不受守卫影响。
  assert.equal(f.run('merge').outputs.route, 'hooks');
  const hook = f.run('hook-next').outputs;
  assert.deepEqual([hook.route, hook.only], ['run', '["deploy"]'], '只跑勾了的合并后流程');
});

test('全部跳过且勾选项放不下一张卡：确认项计入 12 项上限，分页配置后出现在最终清单卡上；没勾被打回（经 configure 回到清单卡），勾了才签署', t => {
  const { f, coda } = accepting(t);
  install(f, `${BACKEND} ${sha('a')}`);
  assert.equal(verdict(f, 'skip').result.route, 'passed');
  assert.equal(f.sign({ [coda.runId]: many(12) }).route, 'configure', '12 项合并后流程加确认项放不下一张卡');
  const page = f.run('configure-next').outputs;
  assert.equal(JSON.parse(page.options).length, 12);
  assert.ok(!page.options.includes('confirmUnverified'));
  f.answer('configure-result', { choice: 'save', options: {} }, { PAGE: page.page });
  const final = f.run('configure-next').outputs;
  assert.equal(final.route, 'card');
  assert.deepEqual(JSON.parse(final.options).map(o => [o.id, o.default]), [['confirmUnverified', false]]);
  assert.match(final.body, /^\*\*⚠️ 本轮设备验收全部跳过（0 端实测）/);
  assert.match(final.body, /设备验收：已安装 [0-9a-f]{40}（设备验收全部跳过）/);
  assert.doesNotMatch(final.body, /验收了/);
  const refused = f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'list' });
  assert.deepEqual([refused.route, refused.feedback], ['configure', `${UNVERIFIED_REFUSAL}。本次没有批准。`]);
  assert.equal(f.run('configure-next').outputs.route, 'card');
  assert.equal(f.answer('approval', { choice: 'approve', options: { confirmUnverified: true } }, { MODE: 'list' }).route, 'merge');
  assert.deepEqual(f.ledger().members[0].selected, []);
});

test('「不行」立即停止后续出卡：清空本阶段的验收签署，写明哪一端与意见退回登记；重放照原结论；这轮验收不再出现在批准卡上', t => {
  const { f } = accepting(t);
  submit(f, installed([{ target: 'Mac' }, { target: 'iPhone' }, { target: 'iPad' }]));
  assert.equal(verdict(f, 'yes').result.route, 'next');
  assert.equal(verdict(f, 'no', '登录后白屏').result.route, 'collect');
  assert.equal(f.answer('device', { choice: 'yes' }).route, 'collect', '重放');
  const state = f.ledger().acceptance;
  assert.deepEqual([state.outcome, state.verdicts], ['returned', [{ target: 'iPhone', verdict: 'rejected', note: '登录后白屏' }]]);
  assert.equal(f.ledger().members[0].acceptance, null);
  assert.match(f.run('context').outputs.text, /### 待处理\n设备验收不通过（iPhone）：\n登录后白屏/);
  const body = f.sign({}).body;
  assert.doesNotMatch(body, /\*\*设备验收\*\*|0 端实测/);
  assert.match(body, /设备验收：未参与/);
});

test('换 head 后旧的验收签署失效：全部跳过的那轮验收，成员换新 head 重新登记后批准卡不再出现汇总与确认项', t => {
  const { f, coda } = accepting(t);
  install(f, `${BACKEND} ${sha('a')}`);
  verdict(f, 'skip');
  assert.match(f.sign({}).body, /0 端实测/);
  assert.equal(f.answer('approval', { choice: 'stop' }, { MODE: 'options' }).route, 'collect');
  f.add(ready(coda.runId, { repo: BACKEND, head: sha('9'), attempt: 2 }));
  f.discover({ ...snapshot(), members: [member('coda', { mapping: 'entry', head: sha('9') })] });
  assert.equal(f.register(coda.runId).route, 'sign');
  const signed = f.sign({});
  assert.doesNotMatch(signed.body, /\*\*设备验收\*\*|0 端实测/);
  assert.deepEqual(JSON.parse(signed.options), []);
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
});

test('带受管泳道：核对后登记进泳道台账；用泳道的端走受管卡，只带唯一的「进入泳道」操作字段、不裸露泳道信息；不用泳道的端走普通卡', t => {
  const { f } = accepting(t);
  assert.equal(submit(f, installed([{ target: '后端泳道', guide: '登录' }, { target: 'Mac', lane: false }], { lane: lane() })).route, 'device');
  assert.deepEqual(f.ledger().lanes, [{ lane: lane(), state: 'active', result: null }]);
  const first = verdict(f, 'yes');
  assert.equal(first.card.route, 'device-lane');
  const fields = JSON.parse(first.card.fields);
  assert.deepEqual(fields, [{ type: 'operations', id: 'lane-enter', label: '进入泳道', steps: [
    { op: 'space.join', args: { id: 'space-a', name: '泳道空间', network: 'net-1' } }, { op: 'machine.open', args: { id: uuid('d') } }] }]);
  assert.equal(fieldsProblem(fields, '设备验收'), null);
  assert.ok(!fields.some(field => field.type === 'code'));
  for (const value of [first.card.heading, first.card.installed, first.card.guide]) assert.doesNotMatch(value, /lane-binding-v1|attemptId|backendCommit|ownerRunId|[{}]/);
  assert.equal(first.result.route, 'next');
  const second = f.run('device-card').outputs;
  assert.deepEqual([second.route, second.heading, second.fields], ['device', '设备验收（2/2 · Mac）', '[]']);
});

test('泳道核对失败带明确原因回到安装卡，已有的合法台账不动：属主不是本运行、后端提交不是冻结的 coda-console/coda 成员 head、字段不合法、同 attemptId 换内容；没有后端成员时不收泳道', t => {
  const { f } = accepting(t);
  assert.equal(submit(f, installed([{ target: '后端泳道' }], { lane: lane() })).route, 'device');
  const before = f.ledger();
  const refused = (note, pattern) => {
    const out = submit(f, note);
    assert.equal(out.route, 'preview');
    assert.match(out.feedback, pattern);
    assert.deepEqual(f.ledger(), before);
  };
  refused(installed([{ target: '后端泳道' }], { lane: lane({ ownerRunId: uuid('e') }) }), new RegExp(`lane 没有通过：lane\\.ownerRunId ${uuid('e')} 不是当前运行 ${RUN}`));
  refused(installed([{ target: '后端泳道' }], { lane: lane({ backendCommit: sha('e') }) }), /lane 没有通过：lane\.backendCommit e{40} 不是冻结成员 github\.com\/coda-console\/coda 的提交 a{40}/);
  refused(installed([{ target: '后端泳道' }], { lane: lane({ host: 'other' }) }), /lane 没有通过：泳道 a{8}-.* 已以不同内容登记，请用新的 attemptId 重开泳道/);
  refused(installed([{ target: '后端泳道' }], { lane: lane({ planDigest: 'sha256:x' }) }), /备注没有通过：lane 不接受字段 planDigest/);
  refused('{"installed":', /备注没有通过：验收清单不是合法的 JSON/);
  refused(JSON.stringify({ items: [{ target: 'Mac' }] }), /「已装好」备注每行写「仓库 提交」（验收清单写在 installed 里）/);
  const other = accepting(t, { repo: 'github.com/acme/coda' }).f;
  const out = submit(other, installed([{ target: '后端泳道' }], { lane: lane() }, 'github.com/acme/coda'));
  assert.equal(out.route, 'preview');
  assert.match(out.feedback, /冻结成员里没有 coda-console\/coda，无法核对 lane\.backendCommit/);
  assert.equal(other.ledger().lanes, undefined);
});

test('lane.backendProjectId 不是登记的 coda-console/coda 成员的项目：退回安装卡重答，台账不动', t => {
  const { f } = accepting(t);
  const out = submit(f, installed([{ target: '后端泳道' }], { lane: lane({ backendProjectId: uuid('f') }) }));
  assert.deepEqual([out.route, out.feedback], ['preview', `lane 没有通过：lane.backendProjectId ${uuid('f')} 不是成员 ${BACKEND} 的项目 ${uuid('b')}。`]);
  assert.equal(f.ledger().lanes, undefined);
});

// 两阶段都有后端仓 coda-console/coda 的成员（同仓两条 PR，第 2 阶段 head d）：第 1 阶段带泳道验收通过、合并后进入第 2 阶段的安装卡，这时上一阶段的泳道还 active。
const SECOND = `${BACKEND} ${sha('d')}`;
function staged(t) {
  const f = fixture(t), snap = snapshot();
  Object.assign(snap.members[0], { repo: BACKEND, projectId: uuid('b'), candidates: [{ id: uuid('b'), name: 'coda' }] });
  f.discover({ ...snap, entryProjectId: uuid('b') });
  const one = f.add(ready('simple-1', { repo: BACKEND, project: uuid('b') })), two = f.add(ready('simple-2', { repo: BACKEND, project: uuid('b'), number: 2, head: sha('d') }));
  assert.equal(f.answer('register', { choice: 'register', note: JSON.stringify({ stages: [{ members: [one.runId] }, { members: [two.runId] }] }) }, { DEVICES: 'true' }).route, 'acceptance');
  f.run('acceptance-heads');
  assert.equal(submit(f, installed([{ target: '后端泳道' }], { lane: lane() })).route, 'device');
  assert.equal(verdict(f, 'yes').result.route, 'passed');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.run('hook-next', { DEVICES: 'true' }).outputs.route, 'acceptance');
  assert.equal(f.run('acceptance-heads').outputs.text, SECOND);
  assert.deepEqual(f.ledger().lanes.map(e => e.state), ['active'], '上一阶段的泳道还在用');
  return f;
}
const secondLane = lane({ attemptId: uuid('e'), space: 'space-e', backendCommit: sha('d') });
const stageTwo = (items, extra = {}) => JSON.stringify({ installed: [SECOND], items, ...extra });
const reclaimOk = (f, id) => { f.files.runs[id] = reclaimRun(id, { instanceReclaimed: 'true', spaceDeleted: 'true', spaceDeletionPending: 'false', environment: 'rig' }); f.run('lane-done', ran(id)); };

test('换轮：下一阶段换新泳道时，先经 run-workflows 在上一阶段泳道的后端项目、提交上回收（run=attemptId、ownerRunId、host、strict）并记下结果再出新卡', t => {
  const f = staged(t), first = lane();
  assert.equal(submit(f, stageTwo([{ target: '后端泳道' }], { lane: secondLane })).route, 'lanes');
  assert.deepEqual(f.ledger().lanes.map(e => [e.lane.attemptId, e.state]), [[first.attemptId, 'reclaim-pending'], [secondLane.attemptId, 'active']]);
  assert.deepEqual(f.ledger().laneLoop, { resume: 'device', queue: [first.attemptId] });
  const next = f.run('lane-next').outputs;
  assert.deepEqual([next.route, next.attempt, next.project, next.commit, JSON.parse(next.inputs)],
    ['reclaim', first.attemptId, first.backendProjectId, first.backendCommit, { host: 'rig', run: first.attemptId, ownerRunId: RUN, strict: true }]);
  reclaimOk(f, 'reclaim-1');
  assert.deepEqual(f.ledger().lanes[0].state, 'reclaimed');
  f.run('lane-error', { ATTEMPT: first.attemptId, NODE: 'reclaim' });
  assert.equal(f.ledger().lanes[0].state, 'reclaimed', '已移出队列的重放不覆盖已落盘的结果');
  assert.equal(f.run('lane-next').outputs.route, 'device', '收完再出卡');
  const card = f.run('device-card').outputs;
  assert.equal(card.route, 'device-lane');
  assert.equal(JSON.parse(card.fields)[0].steps[0].args.id, 'space-e');
});

test('换轮落盘后中断、重放同一安装答复：泳道复用不再换下，但台账里旧泳道仍待回收，照样先走 lanes 回收再出卡', t => {
  const f = staged(t), first = lane();
  const note = stageTwo([{ target: '后端泳道' }], { lane: secondLane });
  assert.equal(submit(f, note).route, 'lanes');
  assert.equal(submit(f, note).route, 'lanes', '重放仍先回收旧泳道');
  assert.deepEqual(f.ledger().lanes.map(e => [e.lane.attemptId, e.state]), [[first.attemptId, 'reclaim-pending'], [secondLane.attemptId, 'active']]);
  assert.equal(f.run('lane-next').outputs.attempt, first.attemptId);
});

test('多仓交付管着泳道：签署时剔除成员自带的 preview-lane-reclaim（其余挂点照常）；全部合并后统一回收，结束汇总如实写明实例已回收、空间待删除并提示须人工处理', t => {
  const { f, coda, ui } = accepting(t, { withUi: true });
  submit(f, installed([{ target: '后端泳道' }], { lane: lane() }));
  assert.equal(verdict(f, 'yes').result.route, 'passed');
  const reclaim = joiner('preview-lane-reclaim', '回收泳道', [{ id: 'run', label: '运行' }]);
  const signed = f.sign({ [coda.runId]: [joiner('deploy', '部署'), reclaim], [ui.runId]: [joiner('deploy', '部署'), reclaim] });
  // 只剔除泳道后端项目（coda 成员）自带的回收；ui 项目自己的 preview-lane-reclaim 照常列出。宿主给的 optionsDigest 原样保留。
  assert.deepEqual(f.ledger().members.map(m => m.offered.map(o => o.id)), [['deploy'], ['deploy', 'preview-lane-reclaim']]);
  assert.deepEqual(f.ledger().members.map(m => m.optionsDigest), [DIGEST('1'), DIGEST('1')]);
  assert.deepEqual(JSON.parse(signed.options).map(o => o.id), ['o_0_0', 'o_1_0', 'o_1_1']);
  assert.equal(f.answer('approval', { choice: 'approve', options: { o_0_0: true, o_1_0: true } }, { MODE: 'options' }).route, 'merge');
  assert.equal(deliverAll(f), 'lanes', '合并完成先统一回收');
  assert.deepEqual(f.ledger().members.map(m => m.selected.map(h => [h.workflow, h.state])), [[['deploy', 'succeeded']], [['deploy', 'succeeded']]]);
  assert.equal(f.ledger().lanes[0].state, 'reclaim-pending');
  const next = f.run('lane-next').outputs;
  assert.deepEqual([next.route, next.project, next.commit], ['reclaim', uuid('b'), sha('a')]);
  f.files.runs['reclaim-1'] = reclaimRun('reclaim-1', { instanceReclaimed: true, spaceDeleted: false, spaceDeletionPending: true });
  f.run('lane-done', ran('reclaim-1'));
  assert.equal(f.run('lane-next').outputs.route, 'done');
  const text = f.run('summary').outputs.text;
  assert.ok(text.includes(`### 受管泳道回收\n- 泳道 ${uuid('a')}（空间 space-a）：实例已回收，空间待删除\n`), text);
  assert.match(text, /⚠️ 还有 1 条泳道没有收完（回收失败或空间未删除），须人工处理：a{8}-.*（实例已回收，空间待删除）/);
});

test('放弃交付统一回收：暂不合并时读不到回收输出记为失败、照常回到登记，下一轮出卡前先前失败的再收一次；放弃时回收出错照实记下原始错误与回收运行，放弃的结束输出逐条写明并提示须人工处理', t => {
  const { f, register } = accepting(t);
  const first = lane(), second = lane({ attemptId: uuid('e'), space: 'space-e' });
  submit(f, installed([{ target: '后端泳道' }], { lane: first }));
  verdict(f, 'yes');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'stop' }, { MODE: 'options' }).route, 'lanes');
  f.run('lane-next');
  f.files.runs['reclaim-1'] = reclaimRun('reclaim-1');
  f.run('lane-done', ran('reclaim-1'));
  assert.deepEqual(f.ledger().lanes.map(e => e.state), ['failed']);
  assert.match(f.ledger().lanes[0].result.error, /读不到回收运行 coda:\/\/workflow-runs\/reclaim-1 的输出/);
  assert.equal(f.run('lane-next').outputs.route, 'collect', '回收失败也照常回到登记');
  register();
  assert.equal(submit(f, installed([{ target: '后端泳道' }], { lane: second })).route, 'lanes', '先前失败的在出卡前再收一次');
  assert.deepEqual(f.ledger().laneLoop, { resume: 'device', queue: [first.attemptId] });
  assert.equal(f.run('lane-next').outputs.attempt, first.attemptId);
  reclaimOk(f, 'reclaim-2');
  assert.equal(f.run('lane-next').outputs.route, 'device');
  verdict(f, 'yes');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'stop' }, { MODE: 'options' }).route, 'lanes');
  assert.equal(f.run('lane-next').outputs.attempt, second.attemptId);
  f.files.history['lane-reclaim'] = [{ executionId: 'e-1', error: 'preview-lane-reclaim 没有成功：后端不可达', called: [{ run: 'reclaim-3' }] }];
  f.run('lane-error', { NODE: 'lane-reclaim' });
  assert.equal(f.run('lane-next').outputs.route, 'collect');
  assert.equal(f.answer('register', { choice: 'stop' }).route, 'lanes');
  assert.equal(f.ledger().state, 'stopped');
  assert.deepEqual(f.ledger().lanes.map(e => e.state), ['reclaimed', 'failed']);
  assert.equal(f.run('lane-next').outputs.attempt, second.attemptId, '先前失败的再收一次');
  f.files.history['lane-reclaim'] = [{ executionId: 'e-2', error: 'preview-lane-reclaim 没有成功：后端不可达', called: [{ run: 'reclaim-4' }] }];
  f.run('lane-error', { NODE: 'lane-reclaim' });
  assert.deepEqual(f.ledger().lanes.map(e => e.state), ['reclaimed', 'failed']);
  assert.equal(f.run('lane-next').outputs.route, 'stop');
  assert.equal(f.run('stopped').outputs.lanes, [`- 泳道 ${first.attemptId}（空间 space-a）：已回收，空间已删除（rig）`,
    `- 泳道 ${second.attemptId}（空间 space-e）：回收失败：preview-lane-reclaim 没有成功：后端不可达（回收运行 coda://workflow-runs/reclaim-4）`,
    `⚠️ 还有 1 条泳道没有收完（回收失败或空间未删除），须人工处理：${second.attemptId}（回收失败：preview-lane-reclaim 没有成功：后端不可达（回收运行 coda://workflow-runs/reclaim-4））`].join('\n'));
});

test('没有泳道时各结束路径照原样：放弃直接结束（结束输出为空），合并完成直接进交付结果，不进回收循环', t => {
  const { f } = accepting(t);
  install(f, `${BACKEND} ${sha('a')}`);
  verdict(f, 'yes');
  f.sign({});
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  assert.equal(deliverAll(f), 'done');
  assert.doesNotMatch(f.run('summary').outputs.text, /受管泳道/);
  assert.equal(f.ledger().lanes, undefined);
  const g = accepting(t).f;
  assert.equal(g.answer('register', { choice: 'stop' }).route, 'stop');
  assert.equal(g.run('stopped').outputs.lanes, '');
});

// —— 10. 整体评审修复（块 A）：真实泳道输出、显式安装答复、退回即回收、签署覆盖逐端结论、交付结果按阶段留存验收、按项目去重回收 ——
// 批次 2（coda@be590f44）preview-lane-open（managed=true）的真实输出：没有 backendProjectId，projectId 是泳道里 demo-repo 的项目。
const realLane = (over = {}) => ({ attemptId: uuid('a'), ownerRunId: RUN, host: 'rig', space: 'space-a', spaceName: '泳道空间', network: 'net-1', machine: uuid('d'),
  backendCommit: sha('a'), environment: 'preview', projectId: 'demo-project', fixtureCommit: sha('f'), ...over });
const reclaimed = (f, id) => { f.files.runs[id] = reclaimRun(id, { instanceReclaimed: true, spaceDeleted: true }); f.run('lane-done', ran(id)); };

test('批次 2 真实泳道输出（11 字段、没有 backendProjectId）原样提交：后端项目取冻结的 coda-console/coda 成员的项目，projectId 只记为 demoProjectId；回收在后端项目上跑', t => {
  const { f } = accepting(t);
  const refused = (value, pattern) => {
    const out = submit(f, installed([{ target: '后端泳道' }], { lane: value }));
    assert.equal(out.route, 'preview');
    assert.match(out.feedback, pattern);
    assert.equal(f.ledger().lanes, undefined, '台账不动');
  };
  refused(realLane({ backendProjectId: 'other' }), new RegExp(`^lane 没有通过：lane\\.backendProjectId other 不是成员 ${BACKEND} 的项目 ${uuid('b')}。$`));
  refused(realLane({ projectId: uuid('b') }), new RegExp(`^lane 没有通过：lane\\.projectId ${uuid('b')} 是成员 ${BACKEND} 的项目；projectId 应是泳道里 demo-repo 的项目。$`));
  refused(realLane({ backendProjectId: 'demo-project' }), new RegExp(`^备注没有通过：${DEMO_PROJECT}。`));
  refused(realLane({ ownerRunId: uuid('e') }), /lane\.ownerRunId .* 不是当前运行/);
  refused(realLane({ fixtureCommit: 'abc' }), /lane\.fixtureCommit 须为 40 位小写十六进制提交/);
  refused(realLane({ planDigest: 'sha256:x' }), /lane 不接受字段 planDigest/);
  assert.equal(submit(f, installed([{ target: '后端泳道' }, { target: 'Mac', lane: false }], { lane: realLane() })).route, 'device');
  const { projectId, ...rest } = realLane(), stored = { ...rest, demoProjectId: 'demo-project', backendProjectId: uuid('b') };
  assert.deepEqual(f.ledger().lanes, [{ lane: stored, state: 'active', result: null }]);
  assert.deepEqual(f.ledger().acceptance.lane, stored);
  // 带了与成员项目相同的 backendProjectId 也照收：补齐后内容一样，同一泳道复用。
  assert.equal(submit(f, installed([{ target: '后端泳道' }, { target: 'Mac', lane: false }], { lane: realLane({ backendProjectId: uuid('b') }) })).route, 'device');
  assert.deepEqual(f.ledger().lanes, [{ lane: stored, state: 'active', result: null }]);
  const card = f.run('device-card').outputs;
  assert.equal(card.route, 'device-lane');
  assert.deepEqual(JSON.parse(card.fields)[0].steps, [{ op: 'space.join', args: { id: 'space-a', name: '泳道空间', network: 'net-1' } }, { op: 'machine.open', args: { id: uuid('d') } }]);
  for (const value of [card.heading, card.installed, card.guide]) assert.doesNotMatch(value, /demo-project|fixtureCommit|environment/);
  assert.equal(f.answer('device', { choice: 'no', note: '接口报错' }).route, 'lanes');
  const next = f.run('lane-next').outputs;
  assert.deepEqual([next.route, next.project, next.commit, JSON.parse(next.inputs)],
    ['reclaim', uuid('b'), sha('a'), { host: 'rig', run: uuid('a'), ownerRunId: RUN, strict: true }], '回收在后端项目、后端提交上跑，不在 demo-repo 的项目');
});

test('「已装好」识别合法的验收清单：双端清单（installed、items、lane）照常登记泳道、串行分端出卡；{"status":"installed"} 等仍按纯文本逐行核对；清单写错退回安装卡；「提交验收清单」严格按 JSON', t => {
  const { f } = accepting(t);
  // 不是清单的 JSON（有清单以外的键）：按纯文本逐行核对「仓库 提交」。
  const status = install(f, '{"status":"installed"}');
  assert.equal(status.route, 'preview');
  assert.ok(status.feedback.startsWith('「{"status":"installed"}」不是当前阶段成员的仓库与 head'), status.feedback);
  assert.equal(f.ledger().acceptance, undefined, '没有按 JSON 记下分端验收项');
  // 是清单就照清单校验：写错退回安装卡，不当纯文本。
  assert.match(install(f, installed([{ target: 'Mac', guide: '1\n2\n3\n4' }])).feedback, /^备注没有通过：items\[0\]\.guide 超过 3 行上限。/);
  assert.match(install(f, installed([{ target: '后端泳道' }], { lane: lane({ planDigest: 'sha256:x' }) })).feedback, /^备注没有通过：lane 不接受字段 planDigest。/);
  assert.equal(f.ledger().lanes, undefined);
  // 「提交验收清单」严格按 JSON：纯文本、未知键（如 item）都明确退回。
  assert.match(submit(f, `${BACKEND} ${sha('a')}`).feedback, /^备注没有通过：验收清单不是合法的 JSON。/);
  assert.match(submit(f, JSON.stringify({ installed: [`${BACKEND} ${sha('a')}`], status: 'installed' })).feedback, /^备注没有通过：备注有不认识的字段 status/);
  assert.match(submit(f, '{"item":[]}').feedback, /^备注没有通过：备注有不认识的字段 item。/);
  assert.equal(install(f, `  ${BACKEND} ${sha('a')}  \n`).route, 'device');
  assert.deepEqual(f.ledger().acceptance.items, [{ target: '设备', guide: '', lane: false }]);
  // 用「已装好」提交合法双端清单：登记泳道，逐张出卡（受管卡、普通卡）。
  assert.equal(install(f, installed([{ target: '后端泳道', guide: '登录' }, { target: 'Mac', lane: false }], { lane: lane() })).route, 'device');
  assert.deepEqual(f.ledger().acceptance.items.map(i => [i.target, i.lane]), [['后端泳道', true], ['Mac', false]]);
  assert.deepEqual(f.ledger().lanes, [{ lane: lane(), state: 'active', result: null }]);
  const first = verdict(f, 'yes');
  assert.deepEqual([first.card.route, first.card.heading, first.card.installed, first.result.route], ['device-lane', '设备验收（1/2 · 后端泳道）', `${BACKEND} ${sha('a')}`, 'next']);
  const second = verdict(f, 'skip', '没带电脑');
  assert.deepEqual([second.card.route, second.card.heading, second.result.route], ['device', '设备验收（2/2 · Mac）', 'passed']);
  assert.equal(f.ledger().members[0].acceptance.head, sha('a'));
});

test('受管卡选「不行」：这一轮 active 的泳道立即转为待回收，段内先收完（续接 collect）再回到登记；重放同一答复照已存的回收路线走；下一轮改用普通设备不再占着旧泳道', t => {
  const { f, register } = accepting(t);
  assert.equal(submit(f, installed([{ target: '后端泳道' }, { target: 'Mac', lane: false }], { lane: lane() })).route, 'device');
  const out = verdict(f, 'no', '接口报错');
  assert.deepEqual([out.card.route, out.result.route], ['device-lane', 'lanes']);
  assert.deepEqual(f.ledger().lanes.map(e => e.state), ['reclaim-pending']);
  assert.deepEqual(f.ledger().laneLoop, { resume: 'collect', queue: [uuid('a')] });
  assert.match(f.run('context').outputs.text, /设备验收不通过（后端泳道）：\n接口报错/);
  // 落盘后中断、重放同一张卡的答复：照已存的回收路线走，不丢回收队列与去向。
  assert.equal(f.answer('device', { choice: 'no', note: '接口报错' }).route, 'lanes');
  assert.deepEqual(f.ledger().laneLoop, { resume: 'collect', queue: [uuid('a')] });
  assert.equal(f.run('lane-next').outputs.attempt, uuid('a'));
  reclaimed(f, 'reclaim-1');
  assert.equal(f.run('lane-next').outputs.route, 'collect', '收完再交回登记');
  assert.deepEqual(f.ledger().lanes.map(e => e.state), ['reclaimed']);
  // 修改后下一轮改用普通设备：没有 active 的泳道，直接出普通卡，不再回收。
  register();
  assert.equal(install(f, `${BACKEND} ${sha('a')}`).route, 'device');
  assert.equal(f.run('device-card').outputs.route, 'device');
  // 没有泳道时「不行」照旧直接回到登记。
  assert.equal(f.answer('device', { choice: 'no', note: '还是不对' }).route, 'collect');
});

test('从受管泳道一轮改回普通设备一轮（下一阶段「已装好」不带 lane）：先回收还 active 的旧泳道（续接 device）再出普通卡；重放同一答复仍先回收', t => {
  const f = staged(t);
  assert.equal(install(f, SECOND).route, 'lanes');
  assert.equal(install(f, SECOND).route, 'lanes', '重放');
  assert.deepEqual(f.ledger().laneLoop, { resume: 'device', queue: [uuid('a')] });
  assert.deepEqual([f.ledger().lanes[0].state, f.ledger().acceptance.lane], ['reclaim-pending', null]);
  f.run('lane-next');
  reclaimOk(f, 'reclaim-1');
  assert.equal(f.run('lane-next').outputs.route, 'device');
  assert.equal(f.run('device-card').outputs.route, 'device');
});

test('安装卡「回到登记」：备注必填；还有 active 的泳道先在段内回收（续接 collect），没有泳道直接回到登记', t => {
  const { f } = accepting(t);
  assert.deepEqual(f.answer('preview', { choice: 'back', note: ' ' }), { feedback: '回到登记必须在备注中写原因。', route: 'preview' });
  assert.equal(f.answer('preview', { choice: 'back', note: '先改文案' }).route, 'collect');
  assert.match(f.run('context').outputs.text, /安装预览版需处理：\n先改文案/);
  const g = staged(t);
  assert.equal(g.answer('preview', { choice: 'back', note: '后端还要改' }).route, 'lanes');
  assert.deepEqual(g.ledger().laneLoop, { resume: 'collect', queue: [uuid('a')] });
  g.run('lane-next');
  reclaimOk(g, 'reclaim-1');
  assert.equal(g.run('lane-next').outputs.route, 'collect');
  assert.deepEqual(g.ledger().lanes.map(e => e.state), ['reclaimed']);
});

test('签署内容覆盖逐端结论、实际安装、是否全部跳过与这次的确认：「全通过」与「全跳过并确认」摘要不同；重放时没勾确认对不上已确认的签署，不放行', t => {
  const signWith = (verdicts, options) => {
    const { f, coda } = accepting(t);
    submit(f, installed([{ target: 'Mac' }, { target: 'iPhone' }]));
    for (const [choice, note] of verdicts) verdict(f, choice, note);
    f.sign({ [coda.runId]: [joiner('deploy', '部署')] });
    assert.equal(f.answer('approval', { choice: 'approve', options }, { MODE: 'options' }).route, 'merge');
    return f;
  };
  const passed = signWith([['yes', '正常'], ['yes']], { o_0_0: true }), skipped = signWith([['skip', '没带电脑'], ['skip']], { o_0_0: true, confirmUnverified: true });
  const [a] = passed.ledger().approvals, [b] = skipped.ledger().approvals;
  assert.deepEqual(a.payload.acceptance, { items: [{ target: 'Mac', verdict: 'passed', reason: '', note: '正常' }, { target: 'iPhone', verdict: 'passed', reason: '', note: '' }],
    installed: [{ repo: BACKEND, commit: sha('a') }], allSkipped: false, confirmUnverified: false });
  assert.deepEqual(b.payload.acceptance, { items: [{ target: 'Mac', verdict: 'skipped', reason: '没带电脑', note: '' }, { target: 'iPhone', verdict: 'skipped', reason: '', note: '' }],
    installed: [{ repo: BACKEND, commit: sha('a') }], allSkipped: true, confirmUnverified: true });
  const { acceptance: x, ...restA } = a.payload, { acceptance: y, ...restB } = b.payload;
  assert.deepEqual(restA, restB, '版本、成员与勾选的动作都相同');
  assert.notEqual(a.payloadDigest, b.payloadDigest);
  assert.deepEqual([a.payloadDigest, b.payloadDigest], [digestOf(a.payload), digestOf(b.payload)]);
  assert.equal(passed.ledger().members[0].approvalDigest, a.payloadDigest);
  // 重放：同样的勾选却没勾确认，对不上已确认的签署：不放行、不多记；勾了才照原出口去合并。
  const before = skipped.ledger();
  assert.equal(skipped.answer('approval', { choice: 'approve', options: { o_0_0: true } }, { MODE: 'options' }).route, 'collect');
  assert.deepEqual(skipped.ledger(), before);
  assert.equal(skipped.answer('approval', { choice: 'approve', options: { o_0_0: true, confirmUnverified: true } }, { MODE: 'options' }).route, 'merge');
  const signed = skipped.ledger();
  assert.equal(signed.approvals.length, 1);
  assert.equal(currentApproval(signed, 0), signed.approvals[0]);
});

test('合并途中按落盘的签署核对（不按已缩小的待合并成员重建）：首仓合并后签署仍有效，台账里的验收快照换了就失效', t => {
  const { f } = accepting(t, { withUi: true });
  submit(f, installed([{ target: 'Mac' }]));
  verdict(f, 'yes');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
  assert.equal(f.run('merge').outputs.route, 'hooks');
  const l = f.ledger();
  assert.deepEqual(l.members.map(m => Boolean(m.merge)), [true, false]);
  assert.equal(currentApproval(l, 0), l.approvals[0]);
  const changed = structuredClone(l);
  changed.acceptance.verdicts[0].note = '改过';
  assert.equal(currentApproval(changed, 0), null);
  delete changed.acceptance;
  assert.equal(currentApproval(changed, 0), null);
  assert.equal(deliverAll(f), 'done');
  assert.deepEqual(f.ledger().members.map(m => Boolean(m.merge)), [true, true]);
});

test('交付结果按阶段写明设备验收：验收的 head、逐端结论与跳过原因、0 端实测（已确认），不受下一阶段覆写台账里的验收影响', t => {
  const f = fixture(t);
  f.discover(snapshot());
  const one = f.add(ready('simple-1')), two = f.add(ready('simple-2', { number: 2, head: sha('d') }));
  assert.equal(f.answer('register', { choice: 'register', note: JSON.stringify({ stages: [{ members: [one.runId] }, { members: [two.runId] }] }) }, { DEVICES: 'true' }).route, 'acceptance');
  f.run('acceptance-heads');
  assert.equal(install(f, `github.com/acme/coda ${sha('a')}`).route, 'device');
  assert.equal(verdict(f, 'yes', '正常').result.route, 'passed');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.run('hook-next', { DEVICES: 'true' }).outputs.route, 'acceptance');
  f.run('acceptance-heads');
  assert.equal(submit(f, JSON.stringify({ installed: [`github.com/acme/coda ${sha('d')}`], items: [{ target: 'Mac' }, { target: 'iPhone' }] })).route, 'device');
  verdict(f, 'skip', '没带电脑');
  assert.equal(verdict(f, 'skip').result.route, 'passed');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'approve', options: { confirmUnverified: true } }, { MODE: 'options' }).route, 'merge');
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.run('hook-next').outputs.route, 'done');
  assert.equal(f.ledger().acceptance.stage, f.ledger().stages[1].id, '台账里的验收已是第 2 阶段的');
  const text = f.run('summary').outputs.text;
  assert.ok(text.includes(['### 设备验收',
    `- 第 1 阶段（验收 github.com/acme/coda ${sha('a')}）：实测 1 端、跳过 0 端：设备：通过（正常）`,
    `- 第 2 阶段（验收 github.com/acme/coda ${sha('d')}）：0 端实测（已确认）：Mac：跳过（没带电脑）；iPhone：跳过`].join('\n')), text);
  // 没开设备验收的交付：交付结果没有这一段。
  const g = fixture(t);
  g.discover(snapshot());
  g.add(ready('simple-1'));
  g.register('simple-1');
  g.sign({});
  g.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  assert.equal(deliverAll(g), 'done');
  assert.doesNotMatch(g.run('summary').outputs.text, /设备验收/);
});

test('绑定变化重签时同样按项目去重：泳道后端项目的成员剔除 preview-lane-reclaim，别的成员项目照常列出；optionsDigest 用宿主重列的原值', t => {
  const { f, coda, ui } = accepting(t, { withUi: true });
  submit(f, installed([{ target: '后端泳道' }], { lane: lane() }));
  verdict(f, 'yes');
  f.sign({ [coda.runId]: [joiner('deploy', '部署')], [ui.runId]: [joiner('deploy', '部署')] });
  assert.equal(f.answer('approval', { choice: 'approve', options: { o_0_0: true, o_1_0: true } }, { MODE: 'options' }).route, 'merge');
  const reclaim = joiner('preview-lane-reclaim', '回收泳道', [{ id: 'run', label: '运行' }]), relisted = JSON.stringify([joiner('deploy', '部署'), reclaim]);
  const conflict = () => {
    assert.equal(f.run('hook-next').outputs.route, 'run');
    f.files.history['run-hook'] = BINDING;
    assert.equal(f.run('hook-error').outputs.route, 'rebind');
    assert.equal(f.run('hook-failed', { LIST: relisted, DIGEST: DIGEST('9') }).outputs.route, 'reapprove');
    const member = f.ledger().members[f.ledger().cursor];
    return [member.rebind.offered.map(o => o.id), member.rebind.optionsDigest];
  };
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.deepEqual(conflict(), [['deploy'], DIGEST('9')], 'coda 是泳道的后端项目：由本交付统一回收');
  assert.equal(f.answer('rebind', { choice: 'skip' }, { PAGE: '0' }).route, 'next');
  assert.equal(f.run('hook-next').outputs.route, 'merge');
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.deepEqual(conflict(), [['deploy', 'preview-lane-reclaim'], DIGEST('9')], 'ui 项目自己的回收照常列出');
});

// —— 11. 第 2 轮整体评审修复（C1）：验收通过后的退回出口统一作废本轮、回收泳道；只接管宿主允许本交付调用的项目里的泳道 ——

test('验收通过后批准卡「暂不合并」：本轮验收与未合并签署作废，先回收 active 泳道（续接 collect）再回到登记；重放同一答复照样先回收；下一轮不能复用已转待回收的 attemptId，换新泳道照常', t => {
  const { f, register } = accepting(t);
  const first = lane(), second = lane({ attemptId: uuid('e'), space: 'space-e' });
  submit(f, installed([{ target: '后端泳道' }], { lane: first }));
  assert.equal(verdict(f, 'yes').result.route, 'passed');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'stop', note: '再看看' }, { MODE: 'options' }).route, 'lanes');
  const paused = f.ledger();
  assert.deepEqual(paused.lanes.map(e => e.state), ['reclaim-pending']);
  assert.deepEqual(paused.laneLoop, { resume: 'collect', queue: [first.attemptId] });
  assert.equal(paused.acceptance, undefined, '本轮验收作废');
  assert.equal(paused.members[0].acceptance, null);
  assert.deepEqual(paused.approvals, []);
  // 落盘后中断、重放同一张批准卡的答复：照样先回收，不丢队列与去向。
  assert.equal(f.answer('approval', { choice: 'stop', note: '再看看' }, { MODE: 'options' }).route, 'lanes');
  assert.deepEqual(f.ledger().laneLoop, { resume: 'collect', queue: [first.attemptId] });
  const reused = submit(f, installed([{ target: '后端泳道' }], { lane: first }));
  assert.deepEqual([reused.route, reused.feedback], ['preview', `lane 没有通过：泳道 ${first.attemptId} 已转为 reclaim-pending，请用新的 attemptId 重开泳道。`]);
  const next = f.run('lane-next').outputs;
  assert.deepEqual([next.route, next.attempt, next.project, next.commit, JSON.parse(next.inputs)],
    ['reclaim', first.attemptId, first.backendProjectId, first.backendCommit, { host: 'rig', run: first.attemptId, ownerRunId: RUN, strict: true }]);
  reclaimOk(f, 'reclaim-1');
  assert.equal(f.run('lane-next').outputs.route, 'collect', '收完再回到登记');
  assert.match(f.run('context').outputs.text, /### 待处理\n用户选了暂不合并：\n再看看/);
  register();
  const again = submit(f, installed([{ target: '后端泳道' }], { lane: first }));
  assert.deepEqual([again.route, again.feedback], ['preview', `lane 没有通过：泳道 ${first.attemptId} 已转为 reclaimed，请用新的 attemptId 重开泳道。`]);
  assert.equal(submit(f, installed([{ target: '后端泳道' }], { lane: second })).route, 'device');
  assert.deepEqual(f.ledger().lanes.map(e => [e.lane.attemptId, e.state]), [[first.attemptId, 'reclaimed'], [second.attemptId, 'active']]);
  // 没有泳道的交付「暂不合并」照旧直接回到登记。
  const g = accepting(t).f;
  install(g, `${BACKEND} ${sha('a')}`);
  verdict(g, 'yes');
  g.sign({});
  assert.equal(g.answer('approval', { choice: 'stop' }, { MODE: 'options' }).route, 'collect');
  assert.equal(g.ledger().acceptance, undefined);
});

test('批准后合并前 PR 漂移（recheck）：本轮签署与验收作废，先回收 active 泳道（续接 collect）再回到登记；重放照样先回收', t => {
  const { f } = accepting(t);
  submit(f, installed([{ target: '后端泳道' }], { lane: lane() }));
  verdict(f, 'yes');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
  f.files.prs[f.ledger().members[0].ready.pr.url].headRefOid = sha('9');
  assert.equal(f.run('merge').outputs.route, 'lanes');
  const l = f.ledger();
  assert.deepEqual([l.state, l.members[0].status, l.members[0].acceptance, l.acceptance, l.approvals], ['collecting', 'needs-recheck', null, undefined, []]);
  assert.deepEqual(l.lanes.map(e => e.state), ['reclaim-pending']);
  assert.deepEqual(l.laneLoop, { resume: 'collect', queue: [uuid('a')] });
  assert.match(f.run('context').outputs.text, /与签署的不符/);
  assert.ok(!f.calls().some(call => call[0] === 'gh' && call[1] === 'pr' && call[2] === 'merge'), '没有发起合并');
  assert.equal(f.run('merge').outputs.route, 'lanes', '重放照样先回收');
  f.run('lane-next');
  reclaimOk(f, 'reclaim-1');
  assert.equal(f.run('lane-next').outputs.route, 'collect');
  assert.deepEqual(f.ledger().lanes.map(e => e.state), ['reclaimed']);
});

test('合并前发现没有有效签署（台账里的验收快照对不上）：同样作废本轮、先回收 active 泳道再回到登记', t => {
  const { f } = accepting(t);
  submit(f, installed([{ target: '后端泳道' }], { lane: lane() }));
  verdict(f, 'yes');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
  const changed = f.ledger();
  changed.acceptance.verdicts[0].note = '改过';
  saveAtomic(join(f.artifacts, 'deliver.json'), changed);
  assert.equal(f.run('merge').outputs.route, 'lanes');
  const l = f.ledger();
  assert.deepEqual([l.state, l.acceptance, l.approvals, l.laneLoop], ['collecting', undefined, [], { resume: 'collect', queue: [uuid('a')] }]);
  assert.match(f.run('context').outputs.text, /没有本阶段有效的签署/);
});

test('非环境交付：后端成员不在发起项目时不接管泳道，退回安装卡、不登记，列出 attemptId、backendProjectId、host 供在后端项目直接回收；后端就在发起项目时照常接管', t => {
  const f = plainFixture(t);
  f.run('plain');
  const ui = f.add(ready('simple-1', { project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  const coda = f.add(ready('simple-2', { repo: BACKEND, project: uuid('b'), number: 2 }));
  assert.equal(f.answer('register', { choice: 'register', note: `${ui.runId}\n${coda.runId}` }, { DEVICES: 'true' }).route, 'acceptance');
  // 旧台账没记发起项目：向宿主问本运行的项目。
  saveAtomic(join(f.artifacts, 'deliver.json'), { ...f.ledger(), entryProjectId: null });
  const out = submit(f, installed([{ target: '后端泳道' }], { lane: lane() }));
  assert.equal(out.route, 'preview');
  assert.ok(out.feedback.startsWith('lane 没有通过：非环境交付无法经宿主回收外部后端项目的泳道。宿主只许本交付调用项目 p-coda，'), out.feedback);
  for (const text of [`attemptId ${uuid('a')}`, `backendProjectId ${uuid('b')}`, 'host rig', `run=${uuid('a')}、ownerRunId=${RUN}、host=rig、strict=true`, 'preview-lane-reclaim']) {
    assert.ok(out.feedback.includes(text), text);
  }
  assert.deepEqual([f.ledger().lanes, f.ledger().acceptance], [undefined, undefined], '台账不动');
  assert.equal(install(f, `${BACKEND} ${sha('a')}`).route, 'device', '不带泳道照常验收');
  const g = plainFixture(t);
  g.files.runs[RUN].project = uuid('b');
  g.run('plain');
  g.add(ready('simple-2', { repo: BACKEND, project: uuid('b'), number: 2 }));
  assert.equal(g.answer('register', { choice: 'register', note: 'simple-2' }, { DEVICES: 'true' }).route, 'acceptance');
  assert.equal(submit(g, installed([{ target: '后端泳道' }], { lane: lane() })).route, 'device');
  assert.deepEqual(g.ledger().lanes, [{ lane: lane(), state: 'active', result: null }]);
});

test('环境模式：后端成员是冻结环境里唯一登记的成员项目（不是入口）时照常接管泳道', t => {
  const f = fixture(t);
  f.discover({ version: 1, checkoutId: 'checkout-1', entryProjectId: 'p-ui', members: [member('ui', { mapping: 'entry', head: sha('c') }),
    member('coda', { repo: BACKEND, projectId: uuid('b'), candidates: [{ id: uuid('b'), name: 'coda' }], head: sha('a') })] });
  f.add(ready('simple-1', { project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  f.add(ready('simple-2', { repo: BACKEND, project: uuid('b'), number: 2 }));
  assert.equal(f.answer('register', { choice: 'register', note: 'simple-1\nsimple-2' }, { DEVICES: 'true' }).route, 'acceptance');
  assert.equal(submit(f, installed([{ target: '后端泳道' }], { lane: lane() })).route, 'device');
  assert.deepEqual(f.ledger().lanes, [{ lane: lane(), state: 'active', result: null }]);
  assert.equal(f.run('device-card').outputs.route, 'device-lane');
});

function approveConstructed(f) {
  const { card, result } = verdict(f, 'yes');
  assert.deepEqual([card.route, card.fields, result.route], ['device', '[]', 'passed']);
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
}

test('构造式交付：阶段仅含其他仓库时退回安装卡，保留原验收记录', t => {
  const repo = 'github.com/acme/coda';
  const { f } = accepting(t, { repo, withUi: true });
  const { calls, ledgers } = acceptanceHost(t, f);
  assert.equal(install(f, `${repo} ${sha('a')}`).route, 'device');
  const before = f.ledger();
  const plan = JSON.stringify({ constructed: { targets: [{ itemId: 'mac', guidePlan: { landing: '会话', action: '发送' } }] } });
  for (const send of [submit, install]) {
    const result = send(f, plan);
    assert.equal(result.route, 'preview');
    assert.match(result.feedback, /coda-console\/coda .*coda-console\/coda-client/);
    assert.deepEqual(f.ledger(), before);
  }
  assert.deepEqual(calls(), []);
  assert.deepEqual(ledgers(), []);
});

test('构造式交付：错 SHA 回滚，换计划先回收，签署绑定实际回执、计划和答复，部分合并后作废只退未合并成员', t => {
  const { f, coda } = accepting(t, { withUi: true });
  const { start, calls, ledgers } = acceptanceHost(t, f);
  const bad = start({ bad: true });
  f.run('acceptance-failed');
  const first = start(), old = f.run('device-card').outputs;
  const id = start({ action: '切换项目' });
  assert.deepEqual(calls(), ['up ' + bad, 'down ' + bad, 'up ' + first, 'down ' + first, 'up ' + id]);
  assert.equal(f.answer('device', { choice: 'yes' }, { CARD: old.index }).route, 'next');
  approveConstructed(f);
  const ledger = f.ledger(), signed = ledger.approvals[0].payload.acceptance;
  assert.equal(signed.planDigest, ledgers()[0].planDigest);
  assert.equal(signed.receipts[0].attemptId, id);
  assert.equal(signed.receipts[0].commits.backendSha, coda.head);
  assert.equal(signed.items[0].itemId, 'app');
  assert.deepEqual(signed.installed, [{ repo: BACKEND, commit: coda.head }]);
  assert.equal(ledger.members[1].acceptance, null);
  for (const change of [a => { a.planDigest = ''; }, a => { a.receipts[0].bundleId = 'other'; }, a => { a.verdicts[0].note = '改'; }]) {
    const copy = structuredClone(ledger);
    change(copy.acceptance);
    assert.equal(currentApproval(copy, 0), null);
  }
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.run('hook-next').outputs.route, 'merge');
  assert.equal(ledgers().length, 1);
  const changed = f.ledger();
  changed.acceptance.planDigest = 'changed';
  saveAtomic(join(f.artifacts, 'deliver.json'), changed);
  assert.equal(f.run('merge').outputs.route, 'lanes');
  assert.equal(f.run('lane-next').outputs.route, 'collect');
  assert.equal(calls().at(-1), 'down ' + id);
  assert.deepEqual(f.ledger().members[0].merge, changed.members[0].merge);
  assert.deepEqual(f.ledger().approvals, changed.approvals);
  assert.equal(f.ledger().acceptance, undefined);
});

test('构造式交付：拒绝、安装卡退回、批准退回、核对漂移、对账退回及取消', t => {
  for (const reason of ['no', 'back', 'stop', 'drift', 'reconcile', 'cancel']) {
    const { f, coda } = accepting(t);
    const { start, calls } = acceptanceHost(t, f);
    const id = start();
    let out;
    if (reason === 'cancel') f.run('acceptance-cancel');
    else if (reason === 'back') out = f.answer('preview', { choice: 'back', note: '重装' });
    else if (reason === 'no') out = verdict(f, 'no').result;
    else if (reason === 'stop') {
      verdict(f, 'yes');
      f.sign({});
      out = f.answer('approval', { choice: 'stop' });
    } else {
      approveConstructed(f);
      if (reason === 'drift') {
        f.files.prs[coda.pr.url].headRefOid = sha('e');
        out = f.run('merge').outputs;
      } else {
        assert.equal(f.run('merge', { GH_MERGE: 'queue' }).outputs.route, 'reconcile');
        f.files.prs[coda.pr.url].mergeQueueEntry = null;
        out = f.answer('reconcile', { choice: 'collect' });
      }
    }
    if (reason !== 'cancel') {
      assert.equal(out.route, 'lanes', reason);
      assert.equal(f.run('lane-next').outputs.route, 'collect');
    }
    assert.deepEqual(calls(), ['up ' + id, 'down ' + id], reason);
  }
});

test('构造式交付：阶段末立即回收，待卸载不挡下一阶段，放弃收齐所有未结阶段', t => {
  const { f, coda } = accepting(t);
  const two = f.add(ready('simple-2', { repo: BACKEND, project: uuid('b'), number: 2, head: sha('d') }));
  const note = JSON.stringify({ stages: [{ members: [coda.runId] }, { members: [two.runId] }] });
  assert.equal(f.answer('register', { choice: 'register', note }, { DEVICES: 'true' }).route, 'acceptance');
  const { start, calls, ledgers } = acceptanceHost(t, f);
  f.run('acceptance-heads');
  const first = start({ platform: 'ios' });
  approveConstructed(f);
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.run('hook-next', { DEVICES: 'true', DOWN: 'pending_uninstall' }).outputs.route, 'acceptance');
  assert.equal(calls().at(-1), 'down ' + first);
  assert.match(f.run('summary').outputs.text, /pending_uninstall/);
  assert.equal(f.run('acceptance-heads').outputs.text, SECOND);
  const second = start();
  assert.equal(f.ledger().acceptance.installed[0].commit, two.head);
  assert.equal(ledgers().length, 2);
  assert.equal(f.answer('register', { choice: 'stop' }).route, 'lanes');
  assert.equal(f.run('lane-next').outputs.route, 'stop');
  assert.deepEqual(calls().slice(-2), ['down ' + first, 'down ' + second]);
  assert.deepEqual(ledgers(), []);
});

test('关闭设备验收的交付直接签署、合并，不创建构造式台账或调用 CLI', t => {
  const { f, coda } = accepting(t);
  const host = acceptanceHost(t, f);
  assert.equal(f.answer('register', { choice: 'register', note: coda.runId }, { DEVICES: 'false' }).route, 'sign');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }).route, 'merge');
  assert.equal(deliverAll(f), 'done');
  assert.deepEqual(host.calls(), []);
  assert.deepEqual(host.ledgers(), []);
});

test('构造式交付：等依赖发布前已回收，回执后重新登记保留已合并签署且不重复卸载', t => {
  const { f, coda, ui } = accepting(t, { withUi: true });
  const { start, calls, ledgers } = acceptanceHost(t, f);
  const release = { member: coda.runId, package: '@acme/api', version: '2.0.0' };
  const note = JSON.stringify({ stages: [{ members: [coda.runId], after: [{ kind: 'npm-published', ...release }] }, { members: [ui.runId] }] });
  assert.equal(f.answer('register', { choice: 'register', note }, { DEVICES: 'true' }).route, 'acceptance');
  f.run('acceptance-heads');
  const id = start();
  approveConstructed(f);
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.run('hook-next', { DEVICES: 'true' }).outputs.route, 'release');
  assert.deepEqual(ledgers(), []);
  const merged = f.ledger();
  f.files.actions['501@' + BACKEND] = { headSha: merged.members[0].merge.oid, status: 'completed', conclusion: 'success',
    workflowName: 'Publish', startedAt: '2026-07-01T00:00:00Z', updatedAt: '2026-07-01T00:03:00Z' };
  f.files.npm['@acme/api@2.0.0 dist.integrity'] = 'sha512-real';
  f.files.npm['@acme/api@2.0.0 time --json'] = JSON.stringify({ '2.0.0': '2026-07-01T00:02:00Z' });
  const receipt = JSON.stringify({ ...release, integrity: 'sha512-real', sourceRun: '501' });
  assert.equal(f.answer('release', { choice: 'published', note: receipt }).route, 'collect');
  assert.equal(f.ledger().acceptance, undefined);
  assert.deepEqual(f.ledger().approvals, merged.approvals);
  assert.deepEqual(calls(), ['up ' + id, 'down ' + id]);
});
