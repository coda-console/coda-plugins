// 单仓开发（develop.bpmn）：照流程定义真跑脚本，核验、返工上限、签署、合并与交付成员。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { activate, deactivate } from '../../../plugins/canon/main.mjs';
import { agent, child, DELIVERY, later, PLUGIN, repository, RUN, sha, walk, world } from './engine.mjs';

const REPORT = '### 做了什么\n- 支持了五种型号\n### 需要你知道\n无\n### 自报未做与未验\n型号 E 没有实机验过';
const vars = { canon: { reviewers: { '*': { agent: 'checker', mode: 'agent' } } } };
const block = (over = {}) => `核对过了。\n\n\`\`\`canon-verify\n${JSON.stringify({ mainPath: { status: 'verified', summary: '跑了 app，五种都有', screenshots: [] }, wordDeviations: [], counterexamples: [], recordOnly: [], ...over })}\n\`\`\``;
const deviation = { id: 'W1', source: 'card', quote: '五种型号都要支持', expectedCount: 5, actualCount: 3, detail: '漏了 D 和 E' };
const counter = { id: 'C1', title: '旧响应覆盖新状态', location: 'app.js:3', trigger: '连点两次刷新', consequence: '列表回到旧数据', baseline: 'base 上没有这个请求' };
const note = { title: '变量名可以更清楚', location: 'app.js:9', note: '以后再说' };
const hook = (id, over = {}) => ({ id, name: `流程 ${id}`, default: false, ...over });

// guard 是目标分支上加入 approval 的检查：默认一条、没有理由；给函数就由它决定这一批有哪些子运行。
function setup(t, { answers = [], policy = false, joiners = [], runs, guard, ...over } = {}) {
  const w = world(t, { answers, runs: { [RUN]: { found: true, id: RUN, local: true, project: 'p-app', plugin: 'canon', workflow: 'develop', state: 'running', spec: {}, status: {} }, ...runs }, ...over }), repo = repository(w);
  if (policy) w.env.CODA_PLUGIN_SETTINGS = JSON.stringify({ 'canon.mergePolicy': [{ until: later() }] });
  const branch = `canon/${RUN}`, ran = [];
  let n = 0;
  // 交回改动的任务：先真提交再答复。
  const work = (reply = {}) => () => { repo.commit(`改动 ${++n}`, branch); return { choice: 'done', note: REPORT, ...reply }; };
  const actions = {
    'hook-joiners': params => { assert.equal(params.hook, 'merged'); return { list: JSON.stringify(joiners), count: joiners.length, optionsDigest: 'sha256:x' }; },
    'fast-forward-repo': () => ({ result: 'updated', reason: '' }),
  };
  // 用例自己的 run-workflows 不返回东西时，用这份默认的：只有 approval 有加入者。
  const batch = params => {
    ran.push(params);
    const runs = params.hook === 'merged' ? JSON.parse(params.only).map(id => ({ workflow: id, runId: id, state: 'succeeded', outputs: {} })) : params.hook !== 'approval' ? [] : guard ? guard(params, w) : [child(w, { id: 'guard', commit: params.commit, inputs: params.inputs, outputs: { approvalReason: '' } })];
    return { count: runs.length, runs };
  };
  const go = (answersOf, options = {}) => walk(w, 'develop', { inputs: { title: '支持五种型号' }, message: '五种型号都要支持', vars, ...options, actions: { ...actions, ...options.actions, 'run-workflows': params => options.actions?.['run-workflows']?.(params) ?? batch(params) }, answers: { report: [work()], ...answersOf } });
  // 别人的提交进了目标分支，返回它现在的提交。
  const advance = () => { const head = repo.commit(`别人的 ${++n}`); repo.git('push', '--quiet', 'origin', 'main'); return head; };
  const merges = () => w.calls().filter(call => call.tool === 'gh' && call.args[1] === 'merge').length;
  return { w, repo, work, go, ran, branch, advance, merges, pr: () => Object.values(w.read().prs).at(-1), ready: () => w.artifact('develop').ready };
}
// 只留档的观察在任何任务卡上都不出现。
const hidden = (result, title = note.title) => { for (const card of result.asked) assert.ok(!card.text.includes(title), `「${card.name}」里出现了只留档的观察`); };

// 每条用例各有自己的仓库与替身，互不影响，同时跑。
describe('单仓开发', { concurrency: 6 }, () => {
test('干净的核验零返工：汇报缺自报一节先退回，按合并策略自动签署，合并后直接结束，结束输出只有 outcome、commit、result', async t => {
  const f = setup(t, { answers: [block({ recordOnly: [note] })], policy: true, joiners: [hook('deploy', { default: true }), hook('notes')] });
  const result = await f.go({ report: [f.work({ note: '### 做了什么\n- 做了' }), { choice: 'done', note: REPORT }] });
  assert.equal(result.end, 'done');
  assert.deepEqual([result.times('report'), result.times('verify'), result.times('triage'), result.times('fix'), result.times('approve')], [2, 1, 0, 0, 0]);
  assert.doesNotMatch(result.cards('report')[0].text, /没有用上/, '没带 report 时不多话');
  assert.match(result.cards('report')[1].text, /没有「### 自报未做与未验」/);
  const { end, outcome, commit, result: json, asked, path, context, cards, times, ...rest } = result;
  assert.deepEqual([outcome, commit, rest], ['merged', f.pr().mergeCommit.oid, {}]);
  assert.deepEqual(JSON.parse(json), { v: 2, repo: 'github.com/acme/app', pr: { number: 1, url: f.pr().url }, base: 'main', head: f.pr().headRefOid, commit, localSync: 'updated', afterMerge: '合并后的流程都成功了：流程 deploy' });
  assert.deepEqual(f.ran.map(run => [run.hook, run.only]), [['check', undefined], ['premerge', undefined], ['approval', undefined], ['merged', '["deploy"]']]);
  // 核验提示词带机主原话、根会话引用与原样的自报；只留档的进 PR 正文的折叠块与产物。
  const [{ prompt, args }] = f.w.read().prompts;
  for (const text of ['五种型号都要支持', 'coda://threads/root', '型号 E 没有实机验过', '没有合并裁决权', '全集数量核对']) assert.ok(prompt.includes(text), text);
  assert.doesNotMatch(prompt, /\{\{|整单需求|分工：/);
  assert.equal(args[args.indexOf('--agent') + 1], 'checker');
  assert.match(f.pr().body, /<details>\s*<summary>仅留档观察（不触发返工），1 条<\/summary>[\s\S]*变量名可以更清楚/);
  assert.match(f.pr().body, /已实测。跑了 app/);
  assert.equal(f.w.artifact('verify').recordOnly.length, 1);
  hidden(result);
  // 流程自己管的 PR 不带会话，不会另起 pull-request 运行。
  assert.ok(f.w.calls().filter(call => call.tool === 'gh').every(call => !call.thread));
  assert.ok(f.w.calls().some(call => call.args[1] === 'merge' && call.args.includes('--match-head-commit') && call.args.includes(f.pr().headRefOid)));
});

test('缺触发、后果、基线之一的反例自动降级为只留档，不返工也不拦自动签署', async t => {
  const { baseline, ...unproven } = counter;
  const f = setup(t, { answers: [block({ counterexamples: [unproven] })], policy: true });
  const result = await f.go({});
  assert.deepEqual([result.end, result.times('triage'), result.times('approve')], ['done', 0, 0]);
  assert.match(f.w.artifact('verify').recordOnly[0].note, /缺少 baseline/);
  hidden(result, counter.title);
});

test('有原话偏离时「不改反例」被拦下；改一轮后只做窄复核，仍没解就交批准卡，不再开处理卡，也不自动签署', async t => {
  const f = setup(t, { policy: true, answers: [block({ wordDeviations: [deviation], counterexamples: [counter], recordOnly: [note] }),
    block({ resolutions: [{ id: 'W1', status: 'resolved', evidence: '五种都有了' }, { id: 'C1', status: 'open', evidence: '还会覆盖' }], counterexamples: [{ ...counter, id: 'N1', title: '增量带来的反例' }] })] });
  const result = await f.go({ triage: [{ choice: 'declined', note: '不想改' }, f.work({ choice: 'fixed', note: '补了 D、E' })], approve: [{ choice: 'merge' }] });
  assert.equal(result.end, 'done');
  assert.deepEqual([result.times('verify'), result.cards('triage').length, f.w.artifact('develop').reworks], [2, 2, 1]);
  assert.ok(result.cards('triage')[1].text.includes('主控无权单方放宽机主原话；确需放宽原话请选『请机主裁决原话分歧』，否则请补齐实现'));
  assert.match(result.cards('triage')[0].text, /应有 5，实际 3/);
  hidden(result);
  const narrow = f.w.read().prompts[1].prompt;
  for (const text of ['窄复核', '补了 D、E', 'W1、C1 各恰有一条']) assert.ok(narrow.includes(text), text);
  const [card] = result.cards('approve');
  assert.match(card.text, /合并策略这次没有自动签署：核验后还有没解的原话偏离或反例/);
  assert.match(card.text, /已因核验返工 1 次[\s\S]*C1[\s\S]*C2[\s\S]*增量带来的反例/);
  assert.doesNotMatch(card.text, /漏了 D 和 E/);
  assert.ok(f.pr().body.startsWith('### ⚠ 核验后仍有没解的条目'));
});

test('不改反例：理由必填，不再复核，直奔门禁；理由在批准卡最上面，机主可以暂不合并', async t => {
  const f = setup(t, { policy: true, answers: [block({ counterexamples: [counter] })] });
  const result = await f.go({ triage: [{ choice: 'declined' }, { choice: 'declined', note: '这个时序到不了' }], approve: [{ choice: 'stop' }] });
  assert.deepEqual([result.end, result.times('verify'), result.times('merge')], ['stopped', 1, 0]);
  assert.deepEqual([result.outcome, result.commit, JSON.parse(result.result)], ['stopped', '', { v: 2, pr: { number: 1, url: f.pr().url } }]);
  assert.match(result.cards('approve')[0].text, /不改上面的反例，理由\n这个时序到不了/);
});

test('原话分歧只认机主本人：放行后只剩反例回到处理卡；要求补齐则改一次再窄复核', async t => {
  const answers = [block({ wordDeviations: [deviation], counterexamples: [counter] })];
  const f = setup(t, { policy: true, answers: [...answers, block({ resolutions: [{ id: 'C1', status: 'resolved', evidence: '好了' }] })] });
  const result = await f.go({ triage: [{ choice: 'ask-owner', note: '原话说的是三种常用的' }, f.work({ choice: 'fixed', note: '修了时序' })], 'owner-ruling': [{ choice: 'allow', ...agent }, { choice: 'allow', note: '先做三种' }] });
  assert.deepEqual([result.end, result.times('verify'), result.times('approve')], ['done', 2, 0], '放行并修好反例后是干净的');
  assert.match(result.cards('owner-ruling')[0].text, /漏了 D 和 E[\s\S]*原话说的是三种常用的/);
  assert.match(result.cards('owner-ruling')[1].text, /只认机主本人/);
  assert.doesNotMatch(result.cards('triage')[1].text, /漏了 D 和 E/);
  assert.match(f.pr().body, /机主已裁决放行的原话分歧[\s\S]*先做三种/);

  const g = setup(t, { answers: [...answers, block({ resolutions: [{ id: 'W1', status: 'resolved', evidence: '有了' }, { id: 'C1', status: 'resolved', evidence: '好了' }] })] });
  const fixed = await g.go({ triage: [{ choice: 'ask-owner', note: '分歧' }], 'owner-ruling': [{ choice: 'require-fix', note: '五种都要' }], fix: [g.work()], approve: [{ choice: 'merge' }] });
  assert.match(fixed.cards('fix')[0].text, /机主要求按原话补齐：五种都要[\s\S]*漏了 D 和 E/);
  assert.deepEqual([fixed.end, fixed.times('triage'), g.w.artifact('develop').reworks], ['done', 1, 1]);
});

test('窄复核用已放行的编号报新的原话偏离：不当成旧条目略过，请核验者换编号后落成 W2，交机主决定', async t => {
  const resolutions = [{ id: 'C1', status: 'resolved', evidence: '好了' }], other = { ...deviation, source: 'chat', quote: '旧数据要保留', detail: '升级时清空了' };
  const f = setup(t, { policy: true, answers: [block({ wordDeviations: [deviation], counterexamples: [counter] }), block({ resolutions, wordDeviations: [other] }), block({ resolutions, wordDeviations: [{ ...other, id: 'W2' }] })] });
  const result = await f.go({ triage: [{ choice: 'ask-owner', note: '原话说的是三种常用的' }, f.work({ choice: 'fixed', note: '修了时序' })], 'owner-ruling': [{ choice: 'allow', note: '先做三种' }], approve: [{ choice: 'stop' }] });
  assert.deepEqual([result.end, result.times('approve'), result.times('merge')], ['stopped', 1, 0], '不能自动签署');
  const [, narrow, again] = f.w.read().prompts;
  assert.match(narrow.prompt, /编号从 W2、C2 往后编。已占用、不可复用的编号：C1、W1/);
  assert.match(narrow.prompt, /"id": "W2"[\s\S]*"id": "C2"/, '示例里也是没用过的编号');
  assert.ok(again.args.includes('--continue'));
  assert.match(again.prompt, /wordDeviations\[0\]\.id 的编号 W1 已经被以前的条目占用/);
  const verify = f.w.artifact('verify');
  assert.deepEqual([verify.wordDeviations.map(w => [w.id, w.detail]), verify.waived.map(w => w.id), verify.counterexamples], [[['W2', '升级时清空了']], ['W1'], []]);
  assert.match(result.cards('approve')[0].text, /W2[\s\S]*升级时清空了/);

  // 没有要逐条判的旧条目时也写明占用的编号；改正后仍撞号就失败，不当作通过。
  const g = setup(t, { answers: [block({ wordDeviations: [deviation] }), block({ wordDeviations: [other] }), block({ wordDeviations: [other] })] });
  let red = 0;
  await assert.rejects(g.go({ triage: [{ choice: 'ask-owner', note: '分歧' }], 'owner-ruling': [{ choice: 'allow' }], fix: [g.work()] }, { actions: { 'run-workflows': ({ hook }) => { if (hook === 'premerge' && !red++) throw new Error('没过'); } } }), /改正一次后仍读不出来[\s\S]*W1 已经被以前的条目占用/);
  assert.match(g.w.read().prompts[1].prompt, /编号从 W2、C1 往后编。已占用、不可复用的编号：W1/);
});

test('自动签署后、合并前再看 GitHub 检查：变红就作废签署、交回修改；又在跑就回去等；签署作废后中断重跑也不直接合并', async t => {
  const url = 'https://github.com/acme/app/pull/1', list = bucket => [{ name: 'CI', bucket }], merges = f => f.w.calls().filter(call => call.tool === 'gh' && call.args[1] === 'merge').length;
  for (const replay of [[], ['merge']]) await t.test(replay.length ? '作废后中断' : '变红', async t => {
    const f = setup(t, { policy: true, answers: [block(), block()], checks: { [url]: ['pass', 'fail', ...replay.length ? ['fail'] : [], 'fail', 'pass'].map(list) } });
    const result = await f.go({ fix: [() => { assert.deepEqual([merges(f), f.w.artifact('develop').approval], [0, null]); return f.work()(); }] }, { replay });
    assert.deepEqual([result.end, result.times('fix'), result.times('approve'), merges(f)], ['done', 1, 0, 1]);
    assert.match(result.cards('fix')[0].text, /GitHub 检查没通过[\s\S]*CI：没通过/);
    assert.equal(result.path[result.path.indexOf('fix') - 4], 'github-checks');
  });
  await t.test('又在跑', async t => {
    const f = setup(t, { policy: true, answers: [block()], checks: { [url]: ['pass', 'pending', 'pending', 'pass'].map(list) } }), result = await f.go({});
    assert.deepEqual([result.end, result.times('merge'), result.times('github-checks'), result.times('fix'), result.times('approve'), merges(f)], ['done', 2, 2, 0, 0, 1]);
  });
});

test('核验结果格式不对时在同一会话里请它改正一次；仍不对这一步失败，不当作通过', async t => {
  const f = setup(t, { answers: ['看过了，没问题', block()] });
  assert.equal((await f.go({ approve: [{ choice: 'merge' }] })).end, 'done');
  assert.ok(f.w.read().prompts[1].args.includes('--continue'));
  const g = setup(t, { answers: ['没有结果', '```canon-verify\n{"mainPath":{}}\n```'] });
  await assert.rejects(g.go({}), /改正一次后仍读不出来/);
});

test('项目检查与 GitHub 检查失败都退回修改；没有新提交不重推', async t => {
  const f = setup(t, { answers: [block(), block()] });
  let failed = 0, checks = 0;
  const result = await f.go({ fix: [{ choice: 'done', note: '还没提交' }, f.work(), f.work()], approve: [{ choice: 'merge' }] }, { actions: {
    'run-workflows': ({ hook }) => {
      if (hook === 'check' && !failed++) throw new Error('测试没过');
      if (hook === 'premerge') f.w.change(now => { now.checks = Object.fromEntries(Object.keys(now.prs).map(url => [url, [{ name: 'CI', bucket: checks++ ? 'pass' : 'fail' }]])); });
    } } });
  assert.equal(result.end, 'done');
  assert.match(result.cards('fix')[0].text, /项目检查没通过/);
  assert.match(result.cards('fix')[1].text, /没有新的提交/);
  assert.match(result.cards('fix')[2].text, /GitHub 检查没通过[\s\S]*CI：没通过/);
  assert.equal(f.w.artifact('develop').reworks, 0, '检查失败不算因核验返工');
});

test('自动签署的边界：非本人开工、策略写错、检查报出要本人批准的、挂点要填字，都出批准卡', async t => {
  for (const [name, change, why] of [
    ['非本人开工', f => { f.w.env.CODA_RUN_START = 'agent'; }, /不是你本人开工的/],
    ['超过 7 天', f => { f.w.env.CODA_PLUGIN_SETTINGS = JSON.stringify({ 'canon.mergePolicy': [{ until: later(8) }] }); }, /超过现在起 7 天/],
    ['挂点要填字', () => ({}), /要你填字（流程 notes 的「更新说明」）/, [hook('notes', { default: true, inputs: [{ id: 'text', label: '更新说明' }] })]],
    ['项目检查报出理由', f => { f.decide = true; }, /有 1 项改动须你批准[\s\S]*### 须你批准的改动\n- 「施工约定变了」/],
  ]) await t.test(name, async t => {
    const joiners = name === '挂点要填字' ? [hook('notes', { default: true, inputs: [{ id: 'text', label: '更新说明' }] })] : [];
    const f = setup(t, { policy: true, answers: [block()], joiners }), extra = change(f) ?? {};
    const actions = f.decide ? { 'run-workflows': ({ hook, commit }) => hook === 'check' ? { runs: [child(f.w, { id: 'skeleton', commit, outputs: { ownerDecisions: '["施工约定变了"]' } })] } : undefined } : {};
    const result = await f.go({ approve: [{ choice: 'stop' }], ...extra }, { actions });
    assert.deepEqual([result.end, result.cards('approve').length], ['stopped', 1]);
    assert.match(result.cards('approve')[0].text, why);
  });
});

test('保护检查一批里一条成功带理由、另一条失败：批准卡同时列出那条理由与失败，成员的凭据也一样', async t => {
  const guard = ({ commit, inputs }, w) => {
    const called = [child(w, { id: 'guard', commit, inputs, outputs: { approvalReason: '改了发布脚本' } }), child(w, { id: 'second', commit, inputs, state: 'failed', outputs: null })];
    throw Object.assign(new Error('调用的流程没有成功：second（失败）'), { called: called.map(({ workflow, runId: run, state }) => ({ run, workflow, state })) });
  };
  const f = setup(t, { policy: true, answers: [block()], guard }), result = await f.go({ approve: [{ choice: 'stop' }] });
  assert.deepEqual([result.end, result.times('approve'), result.times('merge'), f.merges()], ['stopped', 1, 0, 0]);
  const [{ text }] = result.cards('approve');
  assert.match(text, /- 「改了发布脚本」\n- 说不清：目标分支的保护检查（approval）没有成功：调用的流程没有成功：second（失败）/);
  assert.match(text, /说不清：检查 second（运行 second）：运行没有成功结束（failed）/);
  const m = setup(t, { answers: [block()], guard, runs: { [DELIVERY]: delivering } }), { inputs } = handoff(m, '第一版');
  await m.go({ report: [] }, { inputs: { ...inputs, report: REPORT } });
  const { approvalNeeds, checks } = m.ready();
  assert.deepEqual([approvalNeeds.items, approvalNeeds.unknown.length > 0, checks.approvalRuns.map(run => [run.runId, run.state])], [['改了发布脚本'], true, [['guard', 'succeeded'], ['second', 'failed']]]);
});

test('目标分支保护检查：以目标分支的提交运行、带待验提交；只有至少一条成功且没有理由才自动签署，其余一律出批准卡', async t => {
  const clear = setup(t, { policy: true, answers: [block()] }), signed = await clear.go({});
  assert.deepEqual([signed.end, signed.context.sign.route], ['done', 'auto']);
  const [asked] = clear.ran.filter(run => run.hook === 'approval'), { head } = clear.w.artifact('develop');
  assert.deepEqual([asked.commit, asked.inputs], [clear.repo.first, { base: clear.repo.first, head }]);
  assert.ok(signed.path.indexOf('approval-check') > signed.path.indexOf('github-checks') && signed.path.indexOf('approval-check') < signed.path.indexOf('ready'));

  const one = (outputs, over = {}) => ({ commit, inputs }, w) => [child(w, { id: 'guard', commit, inputs, outputs, ...over })];
  await Promise.all(Object.entries({
    '没有加入者': [() => [], /有 1 处说不清要不要你批准[\s\S]*说不清：目标分支 main（[0-9a-f]{12}）没有配置仓内加入 approval 的保护检查流程/],
    '只有插件的流程': [one({ approvalReason: '' }, { plugin: 'other' }), /没有配置仓内加入 approval 的保护检查流程/],
    'ownerDecisions 是空串': [one({ ownerDecisions: '' }), /有 1 处说不清要不要你批准[\s\S]*说不清：检查 guard（运行 guard）：ownerDecisions 不是合法 JSON/],
    '没有写结论': [one({}), /说不清：检查 guard（运行 guard）：缺少 approvalReason 结束输出/],
    '拿到的提交不对': [one({ approvalReason: '' }, { inputs: {} }), /说不清：检查 guard（运行 guard）：运行拿到的输入 base 不是目标分支的提交/],
    '子运行没成功': [() => { throw new Error('approval-check 失败：取不到待验提交'); }, /说不清：目标分支的保护检查（approval）没有成功：approval-check 失败：取不到待验提交/],
    '非空字符串': [one({ approvalReason: '改了发布脚本' }), /有 1 项改动须你批准[\s\S]*- 「改了发布脚本」/],
    'JSON 数组': [one({ approvalReason: JSON.stringify(['插件主版本升级：x 1 → 2', '门禁有改动：y', '门禁有改动：y']) }), /有 2 项改动须你批准[\s\S]*- 「插件主版本升级：x 1 → 2」\n- 「门禁有改动：y」/],
    '数组里有空项': [one({ approvalReason: '["有理由", ""]' }), /- 「有理由」\n- 说不清：检查 guard（运行 guard）：approvalReason 第 2 项不是非空文字/],
    '超过 200 字': [one({ approvalReason: `第一行\n${'长'.repeat(300)}` }), new RegExp(`- 「第一行 ${'长'.repeat(195)}…」`)],
    '查的不是目标分支的提交': [one({ approvalReason: '' }, { commit: sha('d') }), /说不清：检查 guard（运行 guard）：运行检查的不是目标分支的提交/],
  }).map(async ([name, [guard, why]]) => {
    const f = setup(t, { policy: true, answers: [block()], guard }), result = await f.go({ approve: [{ choice: 'stop' }] });
    assert.deepEqual([result.end, result.cards('approve').length, result.times('merge')], ['stopped', 1, 0], name);
    assert.match(result.cards('approve')[0].text, why, name);
  }));
});

const delivering = { found: true, id: DELIVERY, local: true, project: 'p-env', plugin: 'canon', workflow: 'deliver', state: 'running', spec: { inputs: { intent: '' } }, status: {} }, MEMBER = `canon/${DELIVERY}`;
// 多棒意图：会话与运行的记录写在世界里，真跑只读桥核实。
const INTENT = 'intent-1';
const intentRun = (over = {}, status = {}) => ({ id: INTENT, local: true, project: 'p-app', plugin: 'canon', workflow: 'intent', state: 'succeeded', found: true,
  spec: { project: 'p-app', plugin: 'canon', workflow: 'intent', message: '先发布协议，再改 app，最后改官网', origin: { session: 'root' }, ...over }, status: { state: 'succeeded', outputs: { outcome: 'confirmed', intentId: INTENT, startedBy: 'user' }, ...status } });
const THREADS = { root: { spec: {} }, 'thread-1': { spec: { parent: { id: 'root' } } }, elsewhere: { spec: {} } };
const withIntent = (t, found, more = {}) => setup(t, { answers: [block()], threads: THREADS, requirements: { [RUN]: '这一棒只改 app', [INTENT]: '先发布协议，再改 app，最后改官网' }, ...more, runs: { [INTENT]: found, ...more.runs } });

test('多棒意图：同一根会话里机主本人确认过的才用，整单当背景、本棒分工定范围；后续棒次不是本人开工，绝不自动签署', async t => {
  const f = withIntent(t, intentRun(), { policy: true });
  f.w.env.CODA_RUN_START = 'other';
  const result = await f.go({ approve: [{ choice: 'merge' }] }, { inputs: { title: 'app', intent: INTENT } });
  assert.deepEqual([result.end, result.times('approve'), result.context.sign.route, f.w.artifact('develop').approval.by], ['done', 1, 'card', 'user']);
  assert.match(result.cards('approve')[0].text, /合并策略这次没有自动签署：这次不是你本人开工的/);
  const [{ prompt }] = f.w.read().prompts;
  assert.match(prompt, /## 机主要的是什么\n\n机主一次确认的整单需求与分棒计划：卡片原文[\s\S]*先发布协议，再改 app，最后改官网[\s\S]*## 这一次核验的范围\n\n本棒分工：主 Agent 整理的[\s\S]*不是机主原话[\s\S]*这一棒只改 app[\s\S]*明确排在后续棒次的工作不算本 PR 遗漏/);

  await Promise.all(Object.entries({
    '没有这次运行': [null, /意图确认 intent-1 不能用：读不到这次运行/],
    '不是 canon/intent': [intentRun({ workflow: 'develop' }), /不是 canon\/intent 的运行/],
    '别的插件的 intent': [intentRun({ plugin: 'other' }), /不是 canon\/intent 的运行/],
    '没成功': [intentRun({}, { state: 'running', outputs: undefined }), /还没有确认完成（running）/],
    'Agent 代答的': [intentRun({}, { outputs: { outcome: 'confirmed', startedBy: 'other' } }), /不是机主本人点的「开工」/],
    '别的根会话': [intentRun({ origin: { session: 'elsewhere' } }), /不在同一根会话/],
    '没有会话': [intentRun({ origin: {} }), /会话的上级没有读全/],
  }).map(async ([name, [found, why]]) => {
    const g = withIntent(t, found);
    await assert.rejects(g.go({}, { inputs: { title: 'app', intent: INTENT } }), why, name);
    assert.equal(g.repo.git('branch', '--list', g.branch), '', `${name}：不开分支`);
  }));
});

test('多棒意图：成员自己没带，用所属交付绑定的那个；交付的需求不冒充机主的原文', async t => {
  const parent = { ...delivering, spec: { inputs: { intent: INTENT }, origin: { session: 'root' } } };
  const f = withIntent(t, intentRun(), { runs: { [DELIVERY]: parent }, requirements: { [RUN]: '本仓只改 app', [DELIVERY]: '第二棒：改 app 与 api', [INTENT]: '三棒的整单' } }), { inputs } = handoff(f, '第一版');
  const result = await f.go({ report: [] }, { inputs: { ...inputs, report: REPORT } });
  assert.deepEqual([result.end, result.outcome], ['delivered', 'ready']);
  assert.match(f.w.read().prompts[0].prompt, /卡片原文[\s\S]*三棒的整单[\s\S]*## 这一次核验的范围\n\n这次交付的需求：主 Agent 整理的[\s\S]*第二棒：改 app 与 api[\s\S]*本仓分工：[\s\S]*本仓只改 app/);
});

test('多棒意图：从所属交付继承的不能用，也在开分支前就停下', async t => {
  await Promise.all(Object.entries({
    '交付在别的根会话': [intentRun(), 'elsewhere', /绑定它的交付 .* 与这次运行不在同一根会话/],
    '意图在别的根会话': [intentRun({ origin: { session: 'elsewhere' } }), 'root', /意图确认 intent-1 不能用：它与这次运行不在同一根会话/],
    '意图还没确认': [intentRun({}, { state: 'running', outputs: undefined }), 'root', /还没有确认完成/],
  }).map(async ([name, [found, session, why]]) => {
    const f = withIntent(t, found, { runs: { [DELIVERY]: { ...delivering, spec: { inputs: { intent: INTENT }, origin: { session } } } } }), { inputs } = handoff(f, '第一版');
    await assert.rejects(f.go({ report: [] }, { inputs: { ...inputs, report: REPORT } }), why, name);
    assert.equal(f.repo.git('branch', '--list', f.branch), '', `${name}：不开分支`);
  }));
});

const CI = 'https://github.com/acme/app/pull/1', ci = (...buckets) => ({ [CI]: buckets.map(bucket => [{ name: 'CI', bucket }]) });
test('保护检查重跑没成功：不拿上一轮成功的结果顶替，出批准卡，不自动签署', async t => {
  // 第一轮成功并自动签署；合并前 GitHub 检查又在跑，回去等完再重跑，第二轮没成功。提交与目标分支都没变。
  const again = () => ci('pass', 'pending', 'pending', 'pass');
  await t.test('保护检查失败', async t => {
    let round = 0;
    const f = setup(t, { policy: true, answers: [block()], checks: again(), guard: ({ commit, inputs }, w) => { if (round++) throw new Error('取不到待验提交'); return [child(w, { id: 'guard', commit, inputs, outputs: { approvalReason: '' } })]; } });
    const result = await f.go({ approve: [{ choice: 'stop' }] });
    assert.deepEqual([result.end, round, result.times('merge'), result.times('approve'), f.merges()], ['stopped', 2, 1, 1, 0]);
    assert.equal(result.context['approval-check'].runs[0].state, 'succeeded', '宿主留着上一轮的结果');
    assert.match(result.cards('approve')[0].text, /有 1 处说不清要不要你批准[\s\S]*保护检查（approval）没有成功：取不到待验提交/);
    const { approvalNeeds, approvalBase } = f.w.artifact('develop');
    assert.deepEqual([approvalNeeds.unknown.length, approvalBase], [1, f.repo.first]);
  });
  await t.test('读不到目标分支', async t => {
    const f = setup(t, { policy: true, answers: [block()], checks: again() });
    const result = await f.go({ approve: [{ choice: 'stop' }] }, { before: { merge: () => f.repo.git('remote', 'set-url', 'origin', f.w.at('没有')) } });
    assert.deepEqual([result.end, result.times('approval-base'), result.times('approval-check'), result.times('approve'), f.merges()], ['stopped', 2, 1, 1, 0]);
    assert.match(result.cards('approve')[0].text, /保护检查（approval）没有成功：[\s\S]*没有/);
    assert.equal(f.w.artifact('develop').approvalBase, '');
  });
  await t.test('一开始就读不到，机主批准后照常合并', async t => {
    const f = setup(t, { policy: true, answers: [block()] });
    const result = await f.go({ approve: [{ choice: 'merge' }] }, { before: { 'approval-base': () => f.repo.git('remote', 'set-url', 'origin', f.w.at('没有')) } });
    assert.deepEqual([result.end, result.times('approval-check'), result.times('approve'), f.merges()], ['done', 0, 1, 1]);
  });
  await t.test('交付的成员：凭据里写明说不清', async t => {
    const f = setup(t, { answers: [block()], runs: { [DELIVERY]: delivering } }), { inputs } = handoff(f, '第一版');
    const result = await f.go({ report: [] }, { inputs: { ...inputs, report: REPORT }, before: { 'approval-base': () => f.repo.git('remote', 'set-url', 'origin', f.w.at('没有')) } });
    const { checkedBase, checks, approvalNeeds } = f.ready();
    assert.deepEqual([result.end, checkedBase, checks.approvalRuns, approvalNeeds.items, approvalNeeds.unknown.length], ['delivered', '', [], [], 1]);
  });
});

test('目标分支自检查后已前进：核对、签署、合并三个时点发现都出批准卡，绝不自动合并；本人批准后照常合并', async t => {
  await Promise.all(Object.entries({ ready: 0, sign: 0, merge: 1 }).map(async ([at, signed]) => {
    let once = 0;
    const f = setup(t, { policy: true, answers: [block()] });
    // 批准之后目标分支再前进一次：本人批准的照常合并。
    const result = await f.go({ approve: [() => { assert.equal(f.merges(), 0, `${at}：没有自动合并`); f.advance(); return { choice: 'merge' }; }] }, { before: { [at]: () => { if (!once++) f.advance(); } } });
    assert.deepEqual([result.end, result.times('approve'), result.times('approval-base'), result.times('merge'), result.times('fix'), f.merges(), f.w.artifact('develop').approval.by], ['done', 1, 1, 1 + signed, 0, 1, 'user'], at);
    assert.match(result.cards('approve')[0].text, /合并策略这次没有自动签署：.*目标分支 main 自检查后已前进/, at);
    if (at === 'ready') assert.match(result.cards('approve')[0].text, /- 说不清：目标分支 main 自检查后已前进/);
  }));
  // 作废签署后中断重跑、机主选暂不合并：一次都不合并。
  let once = 0;
  const g = setup(t, { policy: true, answers: [block()] }), stopped = await g.go({ approve: [{ choice: 'stop' }] }, { before: { merge: () => { if (!once++) g.advance(); } }, replay: ['merge'] });
  assert.deepEqual([stopped.end, g.merges(), g.w.artifact('develop').approval], ['stopped', 0, null]);
  // 成员：凭据写的是实际检查过的提交，并写明目标分支已前进，由交付出批准卡。
  const m = setup(t, { answers: [block()], runs: { [DELIVERY]: delivering } }), { inputs } = handoff(m, '第一版');
  const result = await m.go({ report: [] }, { inputs: { ...inputs, report: REPORT }, before: { ready: () => m.advance() } }), { checkedBase, approvalNeeds } = m.ready();
  assert.deepEqual([result.end, result.times('approval-base'), checkedBase, approvalNeeds.base, approvalNeeds.unknown], ['delivered', 1, m.repo.first, m.repo.first, ['目标分支 main 自检查后已前进']]);
});

test('目标分支前进后又因 GitHub 检查重跑了保护检查：仍算前进过，出批准卡；交了新提交、全部检查重跑才重新算', async t => {
  // 合并前同时发现检查又在跑：先回去等，保护检查这次对着新的目标分支，也不能因此自动签署。
  let once = 0;
  const f = setup(t, { policy: true, answers: [block()], checks: ci('pass', 'pending', 'pending', 'pass') });
  const result = await f.go({ approve: [{ choice: 'stop' }] }, { before: { merge: () => { if (!once++) f.advance(); } } });
  assert.deepEqual([result.end, result.times('github-checks'), result.times('approval-base'), result.times('approve'), f.merges()], ['stopped', 2, 2, 1, 0]);
  assert.match(result.cards('approve')[0].text, /目标分支 main 自检查后已前进/);
  // 检查变红、交了新提交：项目检查与保护检查都对着新的目标分支重跑过，可以自动签署。
  let twice = 0;
  const g = setup(t, { policy: true, answers: [block(), block()], checks: ci('pass', 'fail', 'fail', 'pass') });
  const fixed = await g.go({ fix: [g.work()] }, { before: { merge: () => { if (!twice++) g.advance(); } } });
  assert.deepEqual([fixed.end, fixed.times('fix'), fixed.times('approve'), g.merges(), g.w.artifact('develop').approval.by], ['done', 1, 0, 1, 'merge-policy']);
});

test('PR 在流程之外被合并：停下写明，不记成这次签署的结果；自己发起的合并中断后重跑照常收尾', async t => {
  const outside = (f, over) => f.w.change(now => Object.assign(now.prs[CI], over ?? { state: 'MERGED', headRefOid: f.w.artifact('develop').head, mergeCommit: { oid: sha('e') } }));
  await Promise.all([['批准时', {}, 'merge'], ['自动签署后', { policy: true }, 'merge'], ['签署前', { policy: true }, 'ready']].map(async ([name, over, at]) => {
    const f = setup(t, { answers: [block()], joiners: [hook('deploy', { default: true })], ...over });
    await assert.rejects(f.go(over.policy ? {} : { approve: [{ choice: 'merge' }] }, { before: { [at]: () => outside(f) } }), /已在流程之外合并/, name);
    assert.deepEqual([f.merges(), f.ran.some(run => run.hook === 'merged')], [0, false], name);
  }));
  const q = setup(t, { answers: [block()] });
  await assert.rejects(q.go({ approve: [{ choice: 'merge' }] }, { before: { merge: () => outside(q, { autoMergeRequest: { enabledAt: 'x' } }) } }), /在流程之外开了自动合并或进了合并队列/);
  const f = setup(t, { policy: true, answers: [block()] }), result = await f.go({}, { replay: ['merge'] });
  assert.deepEqual([result.end, result.outcome, f.merges()], ['done', 'merged', 1]);
});

test('没有适用的核验者就停下，不跳过也不回退', async t => {
  const f = setup(t, {});
  for (const reviewers of [{}, { other: { agent: 'checker' } }]) await assert.rejects(f.go({ report: [f.work()] }, { vars: { canon: { reviewers } } }), /没有找到适用的核验者（作者的 Agent 是 writer），核验没有做。[\s\S]*\/canon 模式里「调研／核验」角色、设置「核验组合」，或设置「角色模板」/);
  assert.equal(f.w.read().prompts.length, 0);
});

test('批准卡只认本人；超过 12 个合并后流程先分页勾，仍是一张卡批准，没写的文字交主 Agent 补', async t => {
  const joiners = Array.from({ length: 14 }, (_, i) => hook(`flow-${i}`, i === 13 ? { inputs: [{ id: 'text', label: '更新说明' }] } : {}));
  const f = setup(t, { answers: [block()], joiners });
  const result = await f.go({ configure: [{ choice: 'save', options: { 'flow-1': true } }, { choice: 'save', options: { 'flow-13': true } }], approve: [{ choice: 'merge' }], fill: [{ choice: 'done', note: '支持了更多型号' }] });
  assert.deepEqual(result.cards('configure').map(card => card.choices.save.length), [12, 2]);
  assert.deepEqual([result.cards('approve').length, result.cards('approve')[0].choices.merge.length], [1, 0]);
  assert.match(result.cards('approve')[0].text, /合并后运行\*\*：流程 flow-1、流程 flow-13/);
  assert.match(result.cards('fill')[0].text, /「更新说明」：流程 flow-13要/);
  assert.deepEqual([f.ran.at(-1).only, f.ran.at(-1).inputs], ['["flow-1","flow-13"]', '{"text":"支持了更多型号"}']);
  const g = setup(t, { answers: [block()] });
  await assert.rejects(g.go({ approve: [{ choice: 'merge', ...agent }] }), /只认机主本人/);
});

test('合并冲突退回修改并重新批准；合并后流程失败不推翻合并，写进结束输出', async t => {
  const f = setup(t, { answers: [block(), block()], joiners: [hook('deploy')] });
  const result = await f.go({ approve: [() => { f.w.change(now => { now.merge = 'fail'; Object.values(now.prs)[0].mergeable = 'CONFLICTING'; }); return { choice: 'merge', options: { deploy: true } }; }, { choice: 'merge', options: { deploy: true } }],
    fix: [() => { f.w.change(now => { now.merge = ''; Object.values(now.prs)[0].mergeable = 'MERGEABLE'; }); return f.work()(); }] }, {
    actions: { 'run-workflows': ({ hook }) => { if (hook === 'merged') throw new Error('部署失败'); return { runs: [] }; }, 'fast-forward-repo': () => { throw new Error('有本地改动'); } } });
  assert.deepEqual([result.end, result.outcome], ['done', 'merged']);
  assert.match(result.cards('fix')[0].text, /有冲突，没有合并/);
  const { afterMerge, localSync } = JSON.parse(result.result);
  assert.match(afterMerge, /没有全部成功/);
  assert.match(localSync, /这一步出错/);
});

// 交付成员：在工作树里提交、推好交接引用，返回发起 develop 的输入。
function handoff(f, text) {
  try { f.repo.git('checkout', '--quiet', 'work'); } catch { f.repo.git('checkout', '--quiet', '-b', 'work'); }
  const head = f.repo.commit(text), ref = `refs/heads/delivery/${DELIVERY}/${head}`;
  f.repo.git('push', '--quiet', 'origin', `${head}:${ref}`);
  f.repo.git('checkout', '--quiet', 'main');
  return { head, inputs: { title: '环境需求', delivery: DELIVERY, handoffRef: ref, handoffHead: head, base: 'main' } };
}

test('交付成员：从交接提交开自己的本地分支、推到远端 canon/<交付>，过了门禁把凭据交在结束输出 result 就成功结束，不出批准卡也不等合并', async t => {
  const f = setup(t, { answers: [block({ counterexamples: [counter] }), block({ resolutions: [{ id: 'C1', status: 'resolved', evidence: '好了' }] })], runs: { [DELIVERY]: delivering },
    context: { rootThreadId: 'root', rootThreadRef: 'coda://threads/root', requirement: '只做 app 里的五种型号', deliveryRequirement: 'api 加字段，app 支持五种型号', ownByUser: false, deliveryByUser: true } });
  const { head, inputs } = handoff(f, '冻结工作树里的改动');
  const fixed = () => { f.repo.commit('修好反例', f.branch); return { choice: 'fixed', note: '修好了' }; };
  const result = await f.go({ report: [{ choice: 'done', note: REPORT }], triage: [fixed] }, { inputs });
  assert.deepEqual([result.end, result.path.at(-1), result.times('approve'), result.times('merge')], ['delivered', 'delivered', 0, 0]);
  assert.deepEqual(result.asked.map(card => card.id), ['report', 'triage']);
  const ready = f.ready();
  assert.deepEqual([result.outcome, result.commit, JSON.parse(result.result)], ['ready', '', ready]);
  // 机主确认的整单原文与 Agent 写的本仓分工分在两节；复核时也一样。
  for (const { prompt } of f.w.read().prompts) {
    assert.match(prompt, /## 机主要的是什么\n\n机主发起交付时确认的整单需求：卡片原文[\s\S]*api 加字段，app 支持五种型号[\s\S]*## 这一次核验的范围\n\n本仓分工：[\s\S]*划定这个 PR 的范围边界，不是机主原话[\s\S]*只做 app 里的五种型号/);
    assert.match(prompt, /符合整单目标与跨仓约束[\s\S]*明确归其他仓的工作由交付层核对，不算本 PR 遗漏/);
  }
  assert.match(f.w.read().prompts[0].prompt, /应有数量只数分工范围内的/);
  assert.deepEqual([ready.v, ready.source, ready.delivery, ready.runId, ready.projectId, ready.repo, ready.pr.number, ready.base, ready.method], [2, 'canon', DELIVERY, RUN, 'p-app', 'github.com/acme/app', 1, 'main', 'squash']);
  assert.notEqual(ready.head, head);
  assert.deepEqual([ready.attempt, ready.cleanVerify, ready.openCounterexamples, ready.declinedReason, ready.checks, ready.approvalNeeds], [1, true, [], '',
    { approvalRuns: [{ workflow: 'guard', runId: 'guard', state: 'succeeded' }], checkRuns: [], premergeRuns: [], githubHead: ready.head }, { base: f.repo.first, head: ready.head, items: [], unknown: [] }]);
  assert.equal(f.pr().branch, MEMBER);

  for (const [name, over, why] of [
    ['引用与提交不符', { handoffHead: 'c'.repeat(40) }, /交接引用须是/],
    ['交付不在', { delivery: 'nope' }, /不是本机进行中的 canon\/deliver/],
  ]) await t.test(name, async () => { await assert.rejects(f.go({}, { inputs: { ...inputs, ...over } }), why); });
});

test('发起时直接带汇报：合规又有新提交就不出「交上改动」；同一交付重开沿用同一条分支与同一个 PR', async t => {
  const f = setup(t, { answers: [block({ counterexamples: [counter] }), block()], runs: { [DELIVERY]: delivering } });
  const first = handoff(f, '第一版');
  // 准备分支、推送都各中断一次再重跑，出口不变，汇报也只来自发起时那份。
  const one = await f.go({ report: [], triage: [{ choice: 'declined', note: '到不了' }] }, { inputs: { ...first.inputs, report: `\n${REPORT}\n` }, replay: ['lane', 'push'] });
  assert.deepEqual([one.end, one.times('report'), one.context.lane.route, one.context.push.route], ['delivered', 0, 'push', 'checks']);
  const state = f.w.artifact('develop'), old = f.ready();
  assert.deepEqual([state.report, state.awaits, state.branch, old.head, old.declinedReason], [REPORT, '', f.branch, first.head, '到不了']);
  assert.match(f.pr().body, /型号 E 没有实机验过/);
  assert.match(f.w.read().prompts[0].prompt, /型号 E 没有实机验过/);

  // 新的一条运行：自己的运行 ID、产物目录与本地分支，同一个仓库；上一条的本地分支正被工作树检出也不碍事。
  f.repo.git('worktree', 'add', '--quiet', f.w.at('wt'), f.branch);
  const second = handoff(f, '第二版'), id = another(f, 'second');
  const two = await f.go({ report: [] }, { inputs: { ...second.inputs, report: REPORT } });
  const ready = JSON.parse(two.result);
  assert.deepEqual([two.end, two.times('report'), two.context.lane.branch, ready.head, ready.pr.url, Object.keys(f.w.read().prs).length], ['delivered', 0, `canon/${id}`, second.head, old.pr.url, 1]);
  assert.deepEqual([f.repo.git('rev-parse', f.branch), f.repo.git('ls-remote', 'origin', `refs/heads/${MEMBER}`).split('\t')[0]], [first.head, second.head]);
  assert.equal(f.repo.git('branch', '--list', MEMBER), '', '本地没有按交付共用的分支');
});

// 换成另一条运行：自己的运行 ID 与产物目录，返回运行 ID。
function another(f, name) {
  const id = `run-${name}`;
  mkdirSync(f.w.at(id));
  Object.assign(f.w.env, { GITHUB_RUN_ID: id, CODA_ARTIFACTS: f.w.at(id) });
  f.w.change(now => { now.runs[id] = { ...now.runs[RUN], id }; });
  return id;
}

test('同一交付并发发起两条：各在自己的本地分支上，先准备的推的仍是自己的提交与汇报；远端被另一条推过就停下，不混用', async t => {
  const f = setup(t, { runs: { [DELIVERY]: delivering } }), mine = REPORT, theirs = REPORT.replace('五种', '六种');
  const step = (action, env = {}) => spawnSync('bash', ['-c', `node "${PLUGIN}/scripts/develop.mjs" ${action}`], { cwd: f.w.at('repo'), env: { ...f.w.env, ...env }, encoding: 'utf8' });
  const lane = ({ inputs }, report) => step('lane', { DELIVERY, HANDOFF_REF: inputs.handoffRef, HANDOFF_HEAD: inputs.handoffHead, BASE: 'main', TITLE: 'x', REPORT: report }), ok = done => assert.equal(done.status, 0, done.stderr);
  const remote = () => f.repo.git('ls-remote', 'origin', `refs/heads/${MEMBER}`).split('\t')[0], [a, b] = [handoff(f, '甲'), handoff(f, '乙')];
  const of = env => { const state = JSON.parse(readFileSync(join(env.CODA_ARTIFACTS, 'develop.json'), 'utf8')); return [state.head, state.report]; };
  const first = { ...f.w.env };
  ok(lane(a, mine));
  another(f, 'b');
  ok(lane(b, theirs));
  // 甲：乙已经准备好了，推上去的仍是甲的提交配甲的汇报。
  ok(step('push', first));
  assert.deepEqual([remote(), ...of(first)], [a.head, a.head, mine]);
  ok(step('push'));
  assert.deepEqual([remote(), ...of(f.w.env)], [b.head, b.head, theirs]);
  ok(step('pr'));
  // 甲再去开 PR：远端已经是乙的提交，不能把甲的汇报写到乙的 PR 上。
  const { body } = f.pr();
  assert.match(body, /六种/);
  writeFileSync(f.w.env.GITHUB_OUTPUT, '');
  ok(step('pr', first));
  assert.equal(f.pr().body, body);
  assert.match(readFileSync(f.w.env.GITHUB_OUTPUT, 'utf8'), /fix/);
  assert.match(JSON.parse(readFileSync(join(first.CODA_ARTIFACTS, 'develop.json'), 'utf8')).feedback, /另一条运行/);
});

test('发起时的汇报只配它说的那个提交：推送前分支变了就退到「修改后答复」，不拿旧汇报推新提交', async t => {
  const f = setup(t, { answers: [block()], runs: { [DELIVERY]: delivering } }), { head, inputs } = handoff(f, '第一版');
  const { status } = spawnSync('bash', ['-c', `node "${PLUGIN}/scripts/develop.mjs" lane`], { cwd: f.w.at('repo'), env: { ...f.w.env, DELIVERY, HANDOFF_REF: inputs.handoffRef, HANDOFF_HEAD: head, BASE: 'main', TITLE: 'x', REPORT } });
  assert.equal(status, 0);
  const moved = f.repo.commit('后来又提交的', f.branch);
  const result = await f.go({ report: [], fix: [{ choice: 'done', note: '又补了一处' }] }, { inputs: { ...inputs, report: REPORT } });
  assert.match(result.cards('fix')[0].text, new RegExp(`汇报说的是 ${head}[\\s\\S]*${moved}`));
  assert.deepEqual([result.end, JSON.parse(result.result).head, f.w.artifact('develop').notes], ['delivered', moved, ['又补了一处']]);
});

test('带来的汇报缺自报一节，或分支上还没有新提交：照旧出「交上改动」，卡上写明原因', async t => {
  const f = setup(t, { answers: [block()], runs: { [DELIVERY]: delivering } }), { inputs } = handoff(f, '第一版');
  const result = await f.go({ report: [{ choice: 'done', note: REPORT }] }, { inputs: { ...inputs, report: '### 做了什么\n- 做了\n### 自报未做与未验\n' } });
  assert.deepEqual([result.end, result.times('report')], ['delivered', 1]);
  assert.match(result.cards('report')[0].text, /发起时带的 report 没有用上：里面没有「### 自报未做与未验」这一节/);
  assert.equal(f.w.artifact('develop').report, REPORT);

  // 单仓新开的分支上没有提交：照旧出卡。
  const g = setup(t, { answers: [block()], policy: true });
  const empty = await g.go({ report: [g.work()] }, { inputs: { title: '支持五种型号', report: REPORT } });
  assert.match(empty.cards('report')[0].text, new RegExp(`分支 ${g.branch} 上还没有比 main 新的提交`));
  assert.equal(empty.end, 'done');
});

test('单仓已有提交再开工：推到 canon/handoff 交接并带汇报，跳过「交上改动」，过门禁后按合并策略自动签署', async t => {
  const f = setup(t, { answers: [block()], policy: true });
  f.repo.git('checkout', '--quiet', '-b', 'work');
  const head = f.repo.commit('会话里已经做好'), ref = `refs/heads/canon/handoff/${head}`;
  f.repo.git('push', '--quiet', 'origin', `${head}:${ref}`);
  f.repo.git('checkout', '--quiet', 'main');
  const inputs = { title: '支持五种型号', handoffRef: ref, handoffHead: head, report: REPORT };
  // 对不上的一律不开工：不成对、引用与提交不符、用了交付的引用、提交号不全、引用指着别的提交。
  const other = f.repo.git('rev-parse', 'main'), moved = `refs/heads/canon/handoff/${other}`;
  f.repo.git('push', '--quiet', 'origin', `${head}:${moved}`);
  for (const [over, why] of [[{ handoffHead: '' }, /须同时给出/], [{ handoffRef: '' }, /须同时给出/], [{ handoffHead: other }, /交接引用须是 refs\/heads\/canon\/handoff\//], [{ handoffRef: `refs/heads/delivery/${DELIVERY}/${head}` }, /交接引用须是 refs\/heads\/canon\/handoff\//],
    [{ handoffRef: 'refs/heads/canon/handoff/abc', handoffHead: 'abc' }, /40 位小写提交/], [{ handoffRef: moved, handoffHead: other }, /不是 handoffHead/]]) await assert.rejects(f.go({ report: [] }, { inputs: { ...inputs, ...over } }), why);
  const result = await f.go({ report: [] }, { inputs });
  assert.deepEqual([result.end, result.context.lane.route, result.context.sign.route, result.asked.map(card => card.id)], ['done', 'push', 'auto', []]);
  const { branch, approval, report } = f.w.artifact('develop');
  assert.deepEqual([branch, f.pr().branch, approval.by, approval.head, report], [f.branch, f.branch, 'merge-policy', head, REPORT]);
});

test('单仓分支上已有提交时直传汇报：跳过「交上改动」并自动签署；推送前没有可推的退到「修改后答复」，不回「交上改动」', async t => {
  const f = setup(t, { answers: [block()], policy: true }), inputs = { title: '支持五种型号', report: REPORT };
  f.repo.git('branch', f.branch);
  f.repo.commit('已经做好', f.branch);
  const result = await f.go({ report: [] }, { inputs });
  assert.deepEqual([result.end, result.times('report'), result.times('approve')], ['done', 0, 0]);
  // 准备分支之后、推送之前，提交从别处进了目标分支。
  const h = setup(t, { answers: [block()], policy: true });
  h.repo.git('branch', h.branch);
  h.repo.commit('已经做好', h.branch);
  const { status } = spawnSync('bash', ['-c', `node "${PLUGIN}/scripts/develop.mjs" lane`], { cwd: h.w.at('repo'), env: { ...h.w.env, REPORT, TITLE: 'x', BASE: 'main' } });
  assert.equal(status, 0);
  h.repo.git('push', '--quiet', 'origin', `${h.branch}:main`);
  const late = await h.go({ report: [], fix: [h.work({ note: '补了新的' })] }, { inputs });
  assert.deepEqual([late.times('report'), late.times('fix')], [0, 1]);
  assert.match(late.cards('fix')[0].text, /没有比 main 新的提交/);
});

test('推送落盘后中断、重跑「推送改动」：照原出口去检查，不把刚交上的提交当成没有新提交退回', async t => {
  const resolved = block({ resolutions: [{ id: 'W1', status: 'resolved', evidence: '五种都有了' }] }), pushes = result => result.context.push.route;
  const f = setup(t, { policy: true, answers: [block({ wordDeviations: [deviation] }), resolved] });
  const result = await f.go({ triage: [f.work({ choice: 'fixed', note: '补了 D、E' })] }, { replay: ['push', 'push', 'triaged'] });
  assert.deepEqual([result.end, result.times('push'), result.times('report'), result.times('fix'), result.times('verify'), pushes(result)], ['done', 2, 1, 0, 2, 'checks']);
  const { reworks, notes } = f.w.artifact('develop');
  assert.deepEqual([reworks, notes], [1, ['补了 D、E']], '返工与说明都只记一次');

  // 真没交新提交的照样退回：第一次交回没有提交、处理卡与修改卡都忘了提交。
  const g = setup(t, { policy: true, answers: [block({ wordDeviations: [deviation] }), resolved] });
  const lazy = await g.go({ report: [{ choice: 'done', note: REPORT }, g.work()], triage: [{ choice: 'fixed', note: '忘了提交' }], fix: [{ choice: 'done', note: '还是忘了' }, g.work({ note: '这次提交了' })] },
    { replay: ['push', 'push', 'push', 'push', 'push', 'triaged', 'fixed', 'fixed'] });
  assert.deepEqual([lazy.end, lazy.times('push'), lazy.times('report'), lazy.times('fix'), pushes(lazy)], ['done', 5, 2, 2, 'checks']);
  assert.match(lazy.cards('report')[1].text, /没有比 main 新的提交/);
  for (const card of lazy.cards('fix')) assert.match(card.text, /没有新的提交/);
  assert.deepEqual([g.w.artifact('develop').reworks, g.w.artifact('develop').notes], [1, ['忘了提交', '还是忘了', '这次提交了']]);

});

// 一条成员运行结束了：把宿主会记下的写进世界，给之后的只读桥读。
function record(f, id, result, day) {
  const step = (name, minute) => { const outputs = result.context[name]; return outputs ? [{ job: name, state: 'succeeded', finishedAt: `2026-01-0${day}T00:0${minute}:00.000Z`, outputs: Object.fromEntries(Object.entries(outputs).map(([key, value]) => [key, typeof value === 'object' ? JSON.stringify(value) : String(value ?? '')])) }] : []; };
  const task = name => ({ step: name, state: result.times(name) ? 'succeeded' : 'skipped', ...result.times(name) && { startedAt: '2026-01-01T00:00:00.000Z' } });
  f.w.change(now => { now.runs[id] = { ...now.runs[id], state: result.end ? 'succeeded' : 'failed', spec: { inputs: { delivery: DELIVERY }, origin: { session: 'member' } },
    status: { createdAt: `2026-01-0${day}T00:00:00.000Z`, jobs: [...step('verified', 1), ...step('triaged', 2), ...step('ruled', 3)], tasks: [task('triage'), task('owner-ruling')],
      ...result.end && { outputs: { outcome: result.outcome, commit: result.commit, result: result.result } } } }; });
}
const inMember = { spec: { inputs: { delivery: DELIVERY }, origin: { session: 'member' } } };

test('同一交付里换一条运行：接着上一条核验的提交只做窄复核，开过处理卡的不再开第二张，没解的直接进凭据交机主', async t => {
  const f = setup(t, { answers: [block({ counterexamples: [counter] }), block({ resolutions: [{ id: 'C1', status: 'resolved', evidence: '好了' }], counterexamples: [{ ...counter, id: 'C2', title: '又一处' }], wordDeviations: [deviation] })], runs: { [DELIVERY]: delivering },
    context: { rootThreadId: 'root', rootThreadRef: 'coda://threads/root', requirement: '本仓只做 app', deliveryRequirement: '五种型号都要支持', deliveryByUser: true } });
  f.w.change(now => { Object.assign(now.runs[RUN], inMember); });
  const first = handoff(f, '第一版'), one = await f.go({ report: [], triage: [{ choice: 'declined', note: '到不了' }] }, { inputs: { ...first.inputs, report: REPORT } });
  assert.deepEqual([one.end, one.times('triage'), JSON.parse(one.result).triaged, JSON.parse(one.result).reworks, JSON.parse(one.result).numbered], ['delivered', 1, true, 0, { W: 0, C: 1 }]);
  record(f, RUN, one, 1);

  const second = handoff(f, '第二版'), id = another(f, 'second');
  f.w.change(now => { now.runs[id] = { ...now.runs[id], state: 'running', ...inMember, status: { createdAt: '2026-01-02T00:00:00.000Z' } }; });
  const two = await f.go({ report: [] }, { inputs: { ...second.inputs, report: REPORT }, replay: ['lane'] }), ready = JSON.parse(two.result);
  const { prompt, args } = f.w.read().prompts.at(-1);
  assert.deepEqual([two.end, two.times('verify'), two.times('triage'), f.w.read().prompts.length], ['delivered', 1, 0, 2]);
  assert.match(prompt, new RegExp(`这是窄复核[\\s\\S]*git diff ${first.head} ${second.head}[\\s\\S]*\\*\\*C1\\*\\* 旧响应覆盖新状态`));
  assert.doesNotMatch(prompt, /这是首次核验/);
  assert.match(args[args.indexOf('--title') + 1], /^窄复核/);
  assert.deepEqual([ready.head, ready.cleanVerify, ready.openCounterexamples.map(c => c.id), ready.openDeviations.map(w => w.id), ready.triaged, ready.numbered], [second.head, false, ['C2'], ['W1'], true, { W: 1, C: 2 }]);
  assert.equal(JSON.parse(readFileSync(f.w.at(`${id}/verify.json`), 'utf8')).since, first.head);

  // 第三条：上一条核验过的就是这个提交，不再核验，照旧带着没解的交机主。
  record(f, id, two, 2);
  another(f, 'third');
  f.w.change(now => { now.runs['run-third'] = { ...now.runs['run-third'], state: 'running', ...inMember, status: {} }; });
  const three = await f.go({ report: [] }, { inputs: { ...second.inputs, report: REPORT } });
  assert.deepEqual([three.end, three.times('verify'), three.times('triage'), JSON.parse(three.result).openCounterexamples.map(c => c.id)], ['delivered', 0, 0, ['C2']]);
});

test('机主放行原话分歧后、走到交出凭据之前就取消：替换运行接着裁决后的状态，不再报、不再问；旧成员在第三个会话、列不出来时靠本机分支找回', async t => {
  const f = setup(t, { answers: [block({ wordDeviations: [deviation] }), block()], runs: { [DELIVERY]: delivering }, context: { rootThreadId: 'root', rootThreadRef: 'coda://threads/root', requirement: '本仓只做 app', deliveryRequirement: '五种型号都要支持', deliveryByUser: true } });
  f.w.change(now => { Object.assign(now.runs[RUN], inMember); });
  const first = handoff(f, '第一版'), cancelled = await f.go({ report: [], triage: [{ choice: 'ask-owner', note: '原话说的是三种常用的' }], 'owner-ruling': [{ choice: 'allow', note: '先做三种' }] }, { inputs: { ...first.inputs, report: REPORT } });
  const old = '0f6f2a58-3a52-4b0e-9b53-6f0f5b6b1c11';
  record(f, RUN, cancelled, 1);
  f.repo.git('branch', `canon/${old}`, first.head);
  f.w.change(now => {
    const { [RUN]: run } = now.runs, { outputs: _outputs, ...status } = run.status;
    assert.deepEqual(status.jobs.map(({ job }) => job), ['verified', 'triaged', 'ruled']);
    delete now.runs[RUN];
    // 没有结束输出，发起它的会话也没有记录；同项目后来又结束了一条，快照里没有它。
    now.runs[old] = { ...run, id: old, state: 'cancelled', spec: { ...run.spec, origin: { session: 'gone' } }, status };
    now.runs.newer = { found: true, id: 'newer', project: run.project, workflow: 'lint', state: 'succeeded', spec: { origin: { session: 'x' } }, status: {} };
  });
  const second = handoff(f, '第二版'), id = 'run-second';
  mkdirSync(f.w.at(id));
  Object.assign(f.w.env, { GITHUB_RUN_ID: id, CODA_ARTIFACTS: f.w.at(id) });
  f.w.change(now => { now.runs[id] = { ...now.runs[old], id, state: 'running', spec: { inputs: { delivery: DELIVERY }, origin: { session: 'third' } }, status: {} }; });
  const two = await f.go({ report: [] }, { inputs: { ...second.inputs, report: REPORT } }), ready = JSON.parse(two.result), { prompt } = f.w.read().prompts.at(-1);
  assert.match(prompt, /这是窄复核[\s\S]*机主本人已裁决放行，不要再报[\s\S]*W1/);
  assert.deepEqual([two.end, two.times('triage'), two.times('owner-ruling'), ready.cleanVerify, ready.openDeviations.length, ready.waivedDeviations.map(w => w.id), ready.triaged], ['delivered', 0, 0, true, 0, ['W1'], true]);
});

test('换运行时上一条干净、没开过处理卡：窄复核发现新问题仍开一次；读不到以前的核验就按首次核验；以前的提交取不到就重新全量、但不再开卡', async t => {
  const start = async (over = {}) => {
    const f = setup(t, { answers: [block(), block({ counterexamples: [counter] })], runs: { [DELIVERY]: delivering }, ...over });
    f.w.change(now => { Object.assign(now.runs[RUN], inMember); });
    record(f, RUN, await f.go({ report: [] }, { inputs: { ...handoff(f, '第一版').inputs, report: REPORT } }), 1);
    const next = handoff(f, '第二版'), id = another(f, 'second');
    f.w.change(now => { now.runs[id] = { ...now.runs[id], state: 'running', ...inMember, status: {} }; });
    return { f, run: triage => f.go({ report: [], triage }, { inputs: { ...next.inputs, report: REPORT } }) };
  };
  const declined = [{ choice: 'declined', note: '到不了' }];
  await Promise.all([
    (async () => { const { f, run } = await start(), two = await run(declined); assert.deepEqual([two.times('triage'), two.end], [1, 'delivered']); assert.match(f.w.read().prompts.at(-1).prompt, /这是窄复核/); })(),
    (async () => { const { f, run } = await start({ priorFails: true }), two = await run(declined); assert.equal(two.times('triage'), 1); assert.match(f.w.read().prompts.at(-1).prompt, /这是首次核验/); })(),
    (async () => {
      const { f, run } = await start();
      f.w.change(now => { const { outputs } = now.runs[RUN].status, lost = JSON.parse(outputs.result); outputs.result = JSON.stringify({ ...lost, head: sha('9'), triaged: true }); now.runs[RUN].status.jobs = []; });
      const two = await run([]);
      assert.deepEqual([two.times('triage'), JSON.parse(two.result).openCounterexamples.length], [0, 1]);
      assert.match(f.w.read().prompts.at(-1).prompt, /这是首次核验/);
    })(),
  ]);
});

test('所属交付与现在的 develop 不是同一代：不开分支，写明怎么办；第 2 代与没写 v 的 2.0.0 都收', async t => {
  const init = outputs => ({ jobs: [{ job: 'init', outputs }] });
  await Promise.all(Object.entries({
    '写着别的代': [{ inputs: { intent: '' } }, init({ v: '1' })], '上一代的输入': [{ inputs: { noProtectedChanges: '' } }, init({ title: 'x' })], '什么都认不出': [{}, {}],
  }).map(async ([name, [spec, status]]) => {
    const f = setup(t, { runs: { [DELIVERY]: { ...delivering, spec, status } } }), { inputs } = handoff(f, '第一版');
    await assert.rejects(f.go({ report: [] }, { inputs: { ...inputs, report: REPORT } }), /不是同一代[\s\S]*重新发起 canon\/deliver/, name);
    assert.equal(f.repo.git('branch', '--list', f.branch), '', name);
  }));
  const f = setup(t, { answers: [block()], runs: { [DELIVERY]: { ...delivering, spec: {}, status: init({ v: '2' }) } } }), { inputs } = handoff(f, '第一版');
  assert.equal((await f.go({ report: [] }, { inputs: { ...inputs, report: REPORT } })).end, 'delivered');
});

test('核验者取会话链上 /canon 模式的「调研／核验」角色，没有再看核验组合与角色模板；发起时选的最优先', async t => {
  const verifier = agent => ({ role: 'verify', who: { agent, model: 'opus' } }), context = { rootThreadId: 'root', rootThreadRef: 'coda://threads/root', requirement: '五种型号都要支持', modeRoles: [verifier('writer'), verifier('mode-checker')] };
  const templates = [{ template: '默认', ...verifier('template-checker') }], used = async (over, canon, inputs = {}) => {
    const f = setup(t, { answers: [block()], ...over });
    await f.go({ approve: [{ choice: 'merge' }] }, { vars: { canon }, inputs: { title: '型号', ...inputs } });
    const { args } = f.w.read().prompts[0];
    return args[args.indexOf('--agent') + 1];
  };
  assert.deepEqual(await Promise.all([used({ context }, { ...vars.canon, templates }), used({}, { ...vars.canon, templates }), used({}, { reviewers: {}, templates }), used({ context }, { templates }, { reviewer: { agent: 'picked' } })]), ['mode-checker', 'checker', 'template-checker', 'picked']);
});

test('原话偏离的来源由流程核对：没写来源请核验者改正；引文只在 Agent 写的汇报里、或标成卡片却不在卡片上的，降为只留档，不返工', async t => {
  const { source: _source, ...bare } = deviation, made = [{ ...deviation, quote: '还要支持第六种' }, { ...deviation, id: 'W2', source: 'chat', quote: '型号 E 没有实机验过' }, { ...deviation, id: 'W3', source: 'chat', quote: '支持了五种型号' }];
  const f = setup(t, { policy: true, answers: [block({ wordDeviations: [bare] }), block({ wordDeviations: made })] });
  const result = await f.go({}), { prompts } = f.w.read();
  assert.deepEqual([result.end, result.times('triage'), result.times('approve'), prompts.length], ['done', 0, 0, 2]);
  assert.match(prompts[1].prompt, /wordDeviations\[0\]\.source 须是 card/);
  assert.deepEqual(f.w.artifact('verify').recordOnly.map(r => r.title), ['「还要支持第六种」', '「型号 E 没有实机验过」', '「支持了五种型号」'], '汇报里「做了什么」一节的话也不是机主说的');
  // Agent 免确认发起的：它写的需求进范围一节，不当卡片原文；根会话也读不到，就没有原话可对照。
  const g = setup(t, { answers: [block({ wordDeviations: [deviation] })], context: { rootThreadId: null, rootThreadRef: null, requirement: '五种型号都要支持', ownByUser: false, modeRoles: [] } });
  assert.equal((await g.go({ approve: [{ choice: 'merge' }] })).times('triage'), 0);
  assert.match(g.w.read().prompts[0].prompt, /没有机主确认过的卡片原文[\s\S]*没有机主原话可以对照[\s\S]*## 这一次核验的范围\n\n这次运行的需求说明：主 Agent 整理的[\s\S]*五种型号都要支持/);
});

test('交付开工时没写需求、在「写需求」卡补的整单目标也给成员的核验者，并与机主发起时的原文分开标明', async t => {
  // 交付真走一遍「写需求」，它的「准备交付」输出就是只读桥要读的记录。
  const parent = world(t, { runs: { [RUN]: { found: true, id: RUN, project: 'p-env' } } });
  const { context: { init } } = await walk(parent, 'deliver', { message: '', answers: { brief: [{ choice: 'start', note: '跨仓需求\n\napi 加字段，接口兼容旧客户端' }], collect: [{ choice: 'stop' }] }, actions: { 'session-environment-changes': () => { throw new Error('没有本机会话'); } } });
  assert.deepEqual([init.goal, String(init.v)], ['api 加字段，接口兼容旧客户端', '2']);
  const handlers = new Map(), said = { [RUN]: '只做 app 里的五种型号', [DELIVERY]: '' };
  await activate({ self: { handle: (name, handler) => { handlers.set(name, handler); return { dispose() {} }; } }, query: async ({ id }) => ({ message: said[id] }), list: async () => [], protocols: { register: () => ({ dispose() {} }) }, watch: async () => ({ dispose() {} }), tell: async () => {},
    get: async ({ kind, id }) => kind === 'coda/thread@1' ? { spec: {} } : id === DELIVERY ? { id, spec: { origin: { by: 'user' } }, status: { state: 'running', jobs: [{ job: 'init', outputs: init }] } } : null });
  t.after(deactivate);
  const promptOf = async () => {
    const context = await handlers.get('owner-context')({ thread: 'root', run: RUN, delivery: DELIVERY });
    const f = setup(t, { answers: [block()], runs: { [DELIVERY]: delivering }, context });
    await f.go({ report: [() => { f.repo.commit('改动', f.branch); return { choice: 'done', note: REPORT }; }] }, { inputs: { title: '五种型号', delivery: DELIVERY }, message: said[RUN] });
    return f.w.read().prompts[0].prompt;
  };
  const added = await promptOf();
  assert.match(added, /## 机主要的是什么\n\n这次运行没有机主确认过的卡片原文，以根会话里机主说的话为准[\s\S]*## 这一次核验的范围\n\n交付「写需求」卡整理的整单目标与完成标准：主 Agent 整理的[\s\S]*不是机主原话[\s\S]*接口兼容旧客户端[\s\S]*本仓分工：[\s\S]*只做 app 里的五种型号/);
  assert.doesNotMatch(added, /：卡片原文/);
  // 发起时写了原文、卡上又整理过：两段都给，整理的不能放宽原文。
  said[DELIVERY] = '两个仓一起改';
  assert.match(await promptOf(), /机主发起交付时确认的整单需求：卡片原文[\s\S]*两个仓一起改[\s\S]*## 这一次核验的范围[\s\S]*「写需求」卡整理的整单目标与完成标准：[\s\S]*接口兼容旧客户端[\s\S]*本仓分工：/);
  // 发起时就写全了：目标就是那段原文，只给一次。
  said[DELIVERY] = init.goal;
  const same = await promptOf();
  assert.equal(same.split(init.goal).length, 2);
  assert.doesNotMatch(same, /「写需求」卡/);
});

test('成员没有交接提交：从远端 canon/<交付> 上一版接着做；那一版已经合并，或还没有，就从目标分支开', async t => {
  const f = setup(t, { answers: [block(), block()], runs: { [DELIVERY]: delivering } }), inputs = { title: '环境需求', delivery: DELIVERY };
  const one = await f.go({ report: [card => { assert.match(card.text, /从 main 的最新提交开的/); f.repo.commit('第一版', f.branch); return { choice: 'done', note: REPORT }; }] }, { inputs });
  const old = JSON.parse(one.result).head;
  another(f, 'second');
  const two = await f.go({ report: [] }, { inputs: { ...inputs, report: REPORT } });
  assert.deepEqual([two.end, two.context.lane.branch, JSON.parse(two.result).head, Object.keys(f.w.read().prs).length], ['delivered', 'canon/run-second', old, 1]);
  // 合并过的那一版不能再接着做：squash 之后它相对目标分支永远「有新提交」。
  f.w.change(now => { Object.assign(Object.values(now.prs)[0], { state: 'MERGED', headRefOid: old, mergeCommit: { oid: 'e'.repeat(40) } }); });
  another(f, 'third');
  await assert.rejects(f.go({ report: [card => { assert.match(card.text, /从 main 的最新提交开的[\s\S]*还没有比 main 新的提交/); throw new Error('到此为止'); }] }, { inputs: { ...inputs, report: REPORT } }), /到此为止/);
});

test('仓库没有 CI：读到没有检查就放行，只读一次；有 pull_request 工作流但还没登记就等满窗口', async t => {
  const url = 'https://github.com/acme/app/pull/1', dir = 'repos/acme/app/contents/.github/workflows', reads = f => f.w.calls().filter(call => call.tool === 'gh' && call.args[1] === 'checks').length;
  const run = async (t, more) => {
    const f = setup(t, { answers: [block()], checks: { [url]: [] } });
    const result = await f.go({ approve: [{ choice: 'stop' }] }, { actions: { 'run-workflows': ({ hook, commit }) => {
      if (hook === 'premerge') f.w.change(now => { now.api = { [`repos/acme/app/commits/${commit}/status`]: '0', [`repos/acme/app/commits/${commit}/check-runs`]: '0', ...more(commit) }; });
    } } });
    assert.equal(result.end, 'stopped');
    return reads(f);
  };
  assert.equal(await run(t, () => ({})), 1);
  assert.equal(await run(t, head => ({ [`${dir}?ref=${head}`]: [{ name: 'ci.yml', path: '.github/workflows/ci.yml' }], [`${dir}/ci.yml?ref=${head}`]: 'on: pull_request' })), 13);
});

test('没有会话设置的 PR 被别的 pull-request 运行接管时停下，不替用户取消', async t => {
  const f = setup(t, { answers: [block()] });
  await assert.rejects(f.go({}, { actions: { 'run-workflows': ({ hook }) => { if (hook === 'premerge') f.w.change(now => { now.followers[Object.keys(now.prs)[0]] = [{ id: 'other' }]; }); } } }), /已被进行中的 pull-request 运行接管：coda:\/\/workflow-runs\/other/);
});

test('核验截图拷进产物，只在批准卡上展示', async t => {
  const f = setup(t, {}), shot = f.w.at('shot.png');
  writeFileSync(shot, 'png');
  f.w.change(now => { now.answers = [block({ mainPath: { status: 'verified', summary: '看到了', screenshots: [shot, '/没有.png'] } })]; });
  const result = await f.go({ approve: [{ choice: 'stop' }] });
  assert.match(result.cards('approve')[0].text, /!\[运行态截图 1\]\(.*artifacts\/screenshots\/.*\.png\)/);
  assert.match(f.pr().body, /运行态截图\*\*：1 张/);
});
});
