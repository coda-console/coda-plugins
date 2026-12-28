// 需求交付的设备验收（plugins/composer/scripts/deliver.mjs 与 acceptance.mjs）：分端串行、三态结论、0 端实测守卫、签署摘要与构造式回收。
// 从 deliver.test.mjs 拆出，好让 node --test 按文件并行跑；夹具在 deliver-harness.mjs。

import { acceptanceHost } from './acceptance-host.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { optionsProblem as protocolOptionsProblem } from '@coda-console/protocol/workflow';
import { UNVERIFIED_REFUSAL } from '../../../plugins/composer/scripts/acceptance.mjs';
import { currentApproval, digestOf, saveAtomic } from '../../../plugins/composer/scripts/deliver-lib.mjs';
import { sha, member, snapshot, ready, joiner, many, fixture, passed, preauth } from './deliver-harness.mjs';

// —— 9. 设备验收：分端串行、三态结论、0 端实测守卫与构造式回收（acceptance.mjs） ——
const uuid = digit => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const BACKEND = 'github.com/coda-console/coda';
const installed = (items, extra = {}, repo = BACKEND) => JSON.stringify({ installed: [`${repo} ${sha('a')}`], items, ...extra });
// 开了设备验收的交付（后端仓 coda-console/coda 一个 simple 成员）：登记后到安装卡。withUi 再加一个 develop 成员 ui。
function accepting(t, { withUi = false, repo = BACKEND, pass = r => r, noProtectedChanges = false } = {}) {
  const f = fixture(t);
  const snap = withUi ? snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })) : snapshot();
  Object.assign(snap.members[0], { projectId: uuid('b'), candidates: [{ id: uuid('b'), name: 'coda' }] });
  f.discover({ ...snap, entryProjectId: uuid('b') });
  const coda = f.add(pass(ready('simple-1', { repo, project: uuid('b') })));
  const ui = withUi ? f.add(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') })) : null;
  const register = () => {
    assert.equal(f.answer('register', { choice: 'register', options: { noProtectedChanges }, note: [coda.runId, ...ui ? [ui.runId] : []].join('\n') }, { DEVICES: 'true' }).route, 'acceptance');
    f.run('acceptance-heads');
  };
  register();
  return { f, coda, ui, register };
}
// 安装卡的两个入口都接受合法清单。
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
  assert.deepEqual(card, { index: '1', heading: '设备验收 · 设备', installed: `${BACKEND} ${sha('a')}`, guide: '' });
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
  assert.deepEqual(first.card, { index: '1', heading: '设备验收（1/2 · Mac）', installed: `${BACKEND} ${sha('a')}`, guide: '打开设置\n切到账户页\n看头像' });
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

const SECOND = `${BACKEND} ${sha('d')}`;

test('交付在两个入口拒收旧清单，保留当前轮次和成员，改用普通清单才清理', t => {
  const { f } = accepting(t, { withUi: true });
  acceptanceHost(t, f).switchToPlain(`${BACKEND} ${sha('a')}`);
});

test('交付在安装失败、换轮和取消时接续待卸载记录，设备离线不重复卸载', t => {
  const { f } = accepting(t);
  acceptanceHost(t, f).offlineRecovery();
});

test('交付从头重跑不替换旧版运行的回收记录', t => {
  const { f } = accepting(t);
  const before = f.ledger();
  for (const fields of [{ lanes: [{ state: 'active' }] }, { laneLoop: { queue: ['old'] } }]) {
    const previous = { ...before, ...fields };
    saveAtomic(join(f.artifacts, 'deliver.json'), previous);
    assert.match(f.run('init', {}, 1).stderr, /未改动运行记录/);
    assert.deepEqual(f.ledger(), previous);
  }
});

test('普通验收直接放弃或完成交付，无需构造式回收', t => {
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
  assert.equal(g.ledger().cleanup, undefined);
});

test('「已装好」接受双端清单并校验纯文本安装行，「提交验收清单」严格按 JSON 解析', t => {
  const { f } = accepting(t);
  // 不是清单的 JSON（有清单以外的键）：按纯文本逐行核对「仓库 提交」。
  const status = install(f, '{"status":"installed"}');
  assert.equal(status.route, 'preview');
  assert.ok(status.feedback.startsWith('「{"status":"installed"}」不是当前阶段成员的仓库与 head'), status.feedback);
  assert.equal(f.ledger().acceptance, undefined, '没有按 JSON 记下分端验收项');
  // 是清单就照清单校验：写错退回安装卡，不当纯文本。
  assert.match(install(f, installed([{ target: 'Mac', guide: '1\n2\n3\n4' }])).feedback, /^备注没有通过：items\[0\]\.guide 超过 3 行上限。/);
  assert.equal(f.ledger().lanes, undefined);
  // 「提交验收清单」严格按 JSON：纯文本、未知键（如 item）都明确退回。
  assert.match(submit(f, `${BACKEND} ${sha('a')}`).feedback, /^备注没有通过：验收清单不是合法的 JSON。/);
  assert.match(submit(f, JSON.stringify({ installed: [`${BACKEND} ${sha('a')}`], status: 'installed' })).feedback, /^备注没有通过：备注有不认识的字段 status/);
  assert.match(submit(f, '{"item":[]}').feedback, /^备注没有通过：备注有不认识的字段 item。/);
  assert.equal(install(f, `  ${BACKEND} ${sha('a')}  \n`).route, 'device');
  assert.deepEqual(f.ledger().acceptance.items, [{ target: '设备', guide: '' }]);
  assert.equal(install(f, installed([{ target: 'iPhone', guide: '登录' }, { target: 'Mac' }])).route, 'device');
  const first = verdict(f, 'yes');
  assert.deepEqual([first.card.heading, first.card.installed, first.result.route], ['设备验收（1/2 · iPhone）', `${BACKEND} ${sha('a')}`, 'next']);
  const second = verdict(f, 'skip', '没带电脑');
  assert.deepEqual([second.card.heading, second.result.route], ['设备验收（2/2 · Mac）', 'passed']);
  assert.equal(f.ledger().members[0].acceptance.head, sha('a'));
});

test('安装卡回到登记时必须填写原因', t => {
  const { f } = accepting(t);
  assert.deepEqual(f.answer('preview', { choice: 'back', note: ' ' }), { feedback: '回到登记必须在备注中写原因。', route: 'preview' });
  assert.equal(f.answer('preview', { choice: 'back', note: '先改文案' }).route, 'collect');
  assert.match(f.run('context').outputs.text, /安装预览版需处理：\n先改文案/);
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

test('构造式交付批准退回后重放，已清理的轮次不会再次卸载', t => {
  const { f } = accepting(t);
  const { start, calls, ledgers } = acceptanceHost(t, f);
  const id = start();
  assert.equal(verdict(f, 'yes').result.route, 'passed');
  f.sign({});
  const stop = () => f.answer('approval', { choice: 'stop', note: '补验' });
  assert.equal(stop().route, 'cleanup');
  assert.equal(f.ledger().acceptance, undefined);
  assert.equal(stop().route, 'cleanup');
  for (let i = 0; i < 2; i++) assert.equal(f.run('acceptance-cleanup').outputs.route, 'collect');
  assert.deepEqual(calls(), ['up ' + id, 'down ' + id]);
  assert.deepEqual(ledgers(), []);
});
function approveConstructed(f) {
  const { card, result } = verdict(f, 'yes');
  assert.equal(result.route, 'passed');
  assert.deepEqual(Object.keys(card).sort(), ['guide', 'heading', 'index', 'installed']);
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
  assert.equal(f.run('merge').outputs.route, 'cleanup');
  assert.equal(f.run('acceptance-cleanup').outputs.route, 'collect');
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
      assert.equal(out.route, 'cleanup', reason);
      assert.equal(f.run('acceptance-cleanup').outputs.route, 'collect');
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
  assert.equal(f.answer('register', { choice: 'stop' }).route, 'cleanup');
  assert.equal(f.run('acceptance-cleanup').outputs.route, 'stop');
  assert.deepEqual(calls().slice(-2), ['down ' + first, 'down ' + second]);
  assert.deepEqual(ledgers(), []);
});

// 两个阶段的构造式交付：第一个仓合并时台账写不成（merge-log 被一个文件占着）。放弃时第二阶段还没开轮次就直接结束，开了就回收后结束。
function abandonAfterMerge(t, { cleanup, writable }) {
  const { f, coda } = accepting(t);
  const two = f.add(ready('simple-2', { repo: BACKEND, project: uuid('b'), number: 2, head: sha('d') }));
  const note = JSON.stringify({ stages: [{ members: [coda.runId] }, { members: [two.runId] }] });
  assert.equal(f.answer('register', { choice: 'register', note }, { DEVICES: 'true' }).route, 'acceptance');
  const { start } = acceptanceHost(t, f);
  const log = join(f.env.CODA_PLUGIN_STATE, 'merge-log');
  mkdirSync(f.env.CODA_PLUGIN_STATE, { recursive: true });
  writeFileSync(log, '');
  f.run('acceptance-heads');
  start({ platform: 'ios' });
  approveConstructed(f);
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.run('hook-next', { DEVICES: 'true' }).outputs.route, 'acceptance');
  if (cleanup) {
    f.run('acceptance-heads');
    start();
  }
  if (writable) rmSync(log);
  let out = f.answer('register', { choice: 'stop' });
  if (cleanup) {
    assert.deepEqual([out.route, out.unlogged], ['cleanup', undefined]);
    out = f.run('acceptance-cleanup').outputs;
    assert.equal(out.summary, '');
  }
  assert.equal(out.route, 'stop');
  assert.equal(f.ledger().state, 'stopped');
  return { unlogged: out.unlogged, log };
}

test('放弃交付：合并时台账没写成、放弃时仍写不成，两条放弃路径的运行结果都列出仓和原因', t => {
  for (const cleanup of [false, true]) {
    const { unlogged } = abandonAfterMerge(t, { cleanup, writable: false });
    assert.match(unlogged, /^### 落地台账没写成（「合并回看」里可能查不到）\n- github\.com\/coda-console\/coda PR #1：.*ENOTDIR.*$/, String(cleanup));
  }
});

test('放弃交付：放弃时状态目录已可写，两条放弃路径都补记成功、带交付标题，结果里不再报', t => {
  for (const cleanup of [false, true]) {
    const { unlogged, log } = abandonAfterMerge(t, { cleanup, writable: true });
    assert.equal(unlogged, '', String(cleanup));
    const lines = readdirSync(log).flatMap(name => readFileSync(join(log, name), 'utf8').split('\n').filter(Boolean));
    assert.deepEqual(lines.map(line => JSON.parse(line)).map(e => [e.name, e.pr, e.title, e.origin]), [['coda', 1, '跨仓需求', 'unrecorded']], String(cleanup));
  }
});

test('交付放弃时保留待卸载提示，重放同一步不立即重试，取消时只补收未结设备', t => {
  const { f } = accepting(t);
  const { start, calls, ledgers } = acceptanceHost(t, f);
  const id = start({ platform: 'ios' });
  assert.equal(f.answer('register', { choice: 'stop' }).route, 'cleanup');
  const first = f.run('acceptance-cleanup', { DOWN: 'pending_uninstall' }).outputs;
  assert.equal(first.route, 'stop');
  assert.match(first.summary, /测试机 待卸载.*pending_uninstall/);
  assert.deepEqual(f.run('acceptance-cleanup').outputs, first);
  assert.deepEqual(calls(), ['up ' + id, 'down ' + id]);
  assert.equal(ledgers()[0].targets[0].state, 'pending_uninstall');
  f.run('acceptance-cancel');
  f.run('acceptance-cancel');
  assert.deepEqual(calls(), ['up ' + id, 'down ' + id, 'down ' + id]);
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

test('预授权与设备验收：有一端实测过就能自动签署，签署带上验收；全部跳过（0 端实测）照常出批准卡，最上面写明原因并保留确认项', t => {
  const signed = (...choices) => {
    const { f } = accepting(t, { pass: passed, noProtectedChanges: true });
    submit(f, installed([{ target: 'Mac' }, { target: 'iPhone' }]));
    for (const choice of choices) verdict(f, choice);
    f.sign({});
    return { f, card: f.run('sign-card', preauth()).outputs };
  };
  const { f, card } = signed('yes', 'skip');
  assert.equal(card.route, 'auto');
  assert.equal(f.run('auto-approval', preauth()).outputs.route, 'merge');
  const [approval] = f.ledger().approvals;
  assert.deepEqual([approval.origin.kind, approval.acceptance.passedCount, approval.payload.acceptance.allSkipped, approval.payload.acceptance.confirmUnverified], ['preauthorization', 1, false, false]);
  assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks');

  const skipped = signed('skip', 'skip');
  assert.equal(skipped.card.route, 'approve');
  assert.ok(skipped.card.body.startsWith('已预授权，但这次仍需你批准：本轮设备验收全部跳过（0 端实测）。\n**⚠️ 本轮设备验收全部跳过'), skipped.card.body);
  assert.deepEqual(JSON.parse(skipped.card.options).map(o => o.id), ['confirmUnverified']);
  const extended = preauth({ choice: 'authorize-overrides' });
  assert.equal(skipped.f.run('sign-card', extended).outputs.route, 'approve');
  assert.equal(skipped.f.run('auto-approval', extended).outputs.route, 'sign');
  assert.equal(skipped.f.run('auto-approval', preauth()).outputs.route, 'sign');
  assert.equal(skipped.f.ledger().approvals.length, 0);
});

test('构造式交付：签署前验收的提交对不上了，预授权也不自动签署，照常出批准卡由批准那一步退回登记', t => {
  const { f } = accepting(t, { pass: passed, noProtectedChanges: true });
  acceptanceHost(t, f).start();
  assert.equal(verdict(f, 'yes').result.route, 'passed');
  f.sign({});
  assert.equal(f.run('sign-card', preauth()).outputs.route, 'auto');
  const l = f.ledger();
  l.acceptance.heads[0].commit = sha('e');
  saveAtomic(join(f.artifacts, 'deliver.json'), l);
  const card = f.run('sign-card', preauth()).outputs;
  assert.equal(card.route, 'approve');
  assert.match(card.body, /^已预授权，但这次仍需你批准：验收阶段或提交已变。\n/);
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'cleanup');
});
