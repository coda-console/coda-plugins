// 流程 canon 从交上到结束：照流程图走，脚本真跑，coda、gh 与核验会话是替身（engine.mjs）。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { agent, child, digest, later, PLUGIN, repository, RUN, sha, walk, world } from './engine.mjs';

const INTENT = '为什么：两处型号对不上。\n\n做成什么样\n1. 设置页能看到五种型号';
const url = (name, number = 1) => `https://github.com/acme/${name}/pull/${number}`;
const pull = (name, head, over = {}) => ({ url: url(name, over.number), number: 1, state: 'OPEN', baseRefName: 'main', headRefOid: head, baseTip: sha('b'), mergeCommit: null, mergeable: 'MERGEABLE', ...over });
// 会话的清单：环境工作区是第 2 版，按仓实例找；按目录开的是第 1 版，按项目找。
const workspace = (...names) => ({ version: 2, members: names.map(name => ({ instanceId: `i-${name}`, mount: name, repo: `github.com/acme/${name}`, projectId: `p-${name}` })) });
const directory = (...names) => ({ version: 1, members: names.map(name => ({ mount: name, repo: `github.com/acme/${name}`, projectId: `p-${name}` })) });
const block = value => `看过了。\n\n\`\`\`canon\n${JSON.stringify(value)}\n\`\`\``;
const pass = (names, over = {}) => block({ next: 'owner', say: '意图做到了。', merge: names.map(name => url(name)), ask: false, done: true, ...over });
const hand = (...names) => ({ choice: 'done', note: `${names.map(name => url(name)).join('\n')}\n改了型号列表，没验深色模式` });
const yes = { choice: 'approve' }, drop = { choice: 'stop', note: '不做了' };

// prs：仓名 → 提交。broken(挂点, 仓名, 参数) 给出原因就失败；joiners：仓名 → 合并后的候选；guard：仓名 → 保护检查给的理由，或 (目标分支的提交) => 理由；until：合并策略的到期时间。
function setup(t, { prs = { api: sha('a') }, snapshot = workspace(...Object.keys(prs)), answers = [pass(Object.keys(prs))], broken = () => '', joiners = {}, guard = {}, until, ...over } = {}) {
  const w = world(t, { runs: { [RUN]: { found: true, id: RUN, local: true, project: 'p-app', plugin: 'canon', workflow: 'canon', state: 'running' } },
    prs: Object.fromEntries(Object.entries(prs).map(([name, head]) => [url(name), pull(name, head)])), answers, ...over });
  const f = { w, snapshot, broken, guard, ran: [], synced: [], policy: until => { w.env.CODA_PLUGIN_SETTINGS = JSON.stringify(until ? { 'canon.mergePolicy': [{ until }] } : {}); } };
  f.policy(until);
  let made = 0;
  // project 与 instance 互斥，写了空值也算写了。返回仓名与按什么找的。
  const placed = params => {
    const named = ['instance', 'project'].filter(key => Object.hasOwn(params, key));
    assert.ok(named.length === 1 && params[named[0]], JSON.stringify(params));
    // 与宿主一样：跨仓动作的 commit 要写全，空着就失败。
    if (!/^[0-9a-f]{40}$/.test(params.commit)) throw new Error('commit 须为 40 位小写十六进制的完整提交号');
    return { by: named[0], name: params[named[0]].slice(2) };
  };
  const actions = {
    'session-environment-changes': () => { if (!f.snapshot) throw new Error('这个会话没有多仓环境'); return { snapshot: f.snapshot }; },
    'run-workflows': params => {
      const { by, name } = placed(params), why = f.broken(params.hook, name, params), id = `run-${++made}`, inputs = typeof params.inputs === 'string' ? JSON.parse(params.inputs) : params.inputs ?? {};
      f.ran.push({ hook: params.hook, name, by, commit: params.commit, inputs, ...params.only && { only: JSON.parse(params.only), digest: params.expectedOptions } });
      const run = child(w, { id, workflow: `${params.hook}-${name}`, commit: params.commit, inputs, state: why ? 'failed' : 'succeeded', outputs: params.hook === 'approval' ? { approvalReason: (typeof f.guard[name] === 'function' ? f.guard[name](params.commit) : f.guard[name]) ?? '' } : {} });
      if (why) throw Object.assign(new Error(why), { called: [{ run: id, workflow: run.workflow, state: 'failed' }] });
      return { count: 1, runs: [run] };
    },
    'hook-joiners': params => { if (placed(params).name === f.unlisted) throw new Error('流程定义读不了'); return { list: joiners[placed(params).name] ?? [], count: 0, optionsDigest: digest('1') }; },
    'fast-forward-repo': params => { f.synced.push([placed(params).name, params.branch, params.repo]); return { result: 'fast-forwarded', reason: '' }; },
  };
  return Object.assign(f, {
    go: (given, options = {}) => walk(w, 'canon', { message: INTENT, vars: { canon: { reviewers: { '*': { agent: 'reviewer' } } } }, actions, ...options, answers: given }),
    merges: () => w.calls().filter(call => call.args[1] === 'merge').map(call => call.args[call.args.indexOf('--repo') + 1].split('/').at(-1)),
    hooks: name => f.ran.filter(run => run.hook === name), talks: () => w.read().prompts.map(({ args }) => args[0] === '--continue' ? args[1] : 'new'),
    edit: (name, over) => w.change(now => { Object.assign(now.prs[url(name)], over); }),
  });
}
const backs = result => result.cards('submit').slice(1).map(card => card.text);

describe('canon', { concurrency: 6 }, () => {
  test('单仓会话没有清单：一个 PR 从交上到结束，每一步中断重跑结果都一样，核验者只开一次会话', async t => {
    const f = setup(t, { prs: { app: sha('a') }, snapshot: null });
    repository(f.w)('remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
    const result = await f.go({ submit: [hand('app')], approve: [yes] }, { replay: ['ask', 'take', 'checked', 'verify', 'gated', 'card', 'approved', 'merge', 'finish'] });
    assert.deepEqual([result.end, result.outcome, f.merges(), f.talks()], ['done', 'merged', ['app'], ['new']]);
    assert.deepEqual(f.ran.map(({ hook, by, name, commit }) => [hook, by, name, commit]), [['check', 'project', 'app', sha('a')], ['premerge', 'project', 'app', sha('a')], ['approval', 'project', 'app', sha('b')]]);
    assert.deepEqual(f.hooks('approval')[0].inputs, { base: sha('b'), head: sha('a') });
    const { summary, ...rest } = JSON.parse(result.result);
    assert.deepEqual(rest, { v: 1, title: '为什么：两处型号对不上。', prs: [{ url: url('app'), repo: 'github.com/acme/app', base: 'main', head: sha('a'), commit: sha('1e'), by: 'owner' }], failed: [] });
    assert.equal(summary, `### 已经合并的\n- ${url('app')} → ${sha('1e').slice(0, 12)}（机主批准）`);
    const [task] = result.cards('submit'), [card] = result.cards('approve'), [{ prompt, args }] = f.w.read().prompts;
    assert.match(task.text, /### 意图\n为什么：两处型号对不上[\s\S]*canon-target-branch/);
    assert.doesNotMatch(task.text, /为什么回到这里|已经合并的/);
    assert.ok(card.owner);
    assert.match(card.text, /意图做到了。[\s\S]*核验者：reviewer[\s\S]*1\. https:\/\/github.com\/acme\/app\/pull\/1\n   合进 main，提交 a{12}，方式 squash[\s\S]*<details>\n<summary>意图原文/);
    assert.match(card.text, /\n\n没有设合并策略，所以由你批准。\n\n<details>\n<summary>意图原文/);
    assert.doesNotMatch(card.text, /须你批准的改动|还没经你确认|自动合并/, '没设合并策略，不写成没有自动合并');
    assert.ok(!args.includes('--commit'));
    assert.match(prompt, /机主确认过下面的意图[\s\S]*<<<CANON-\w+\n为什么：两处型号对不上[\s\S]*check-app（运行 run-1，succeeded）[\s\S]*没验深色模式/);
  });

  test('只在做完时通知一次，流程不自己给会话发话，也不当默认开发入口', () => {
    const text = readFileSync(join(PLUGIN, '.coda/workflows/canon.bpmn'), 'utf8');
    assert.match(text, /<endEvent id="done"[^>]* coda:notify="true"/);
    assert.match(text, /<endEvent id="dropped"[^>]* coda:notify="false"/);
    assert.doesNotMatch(text, /tell-session|coda:join /);
  });

  for (const [what, snapshot, by] of [['环境工作区按仓实例', workspace('api', 'web'), 'instance'], ['按目录开的多仓会话按项目', directory('api', 'web'), 'project']]) test(`两个仓各一个 PR，${what}跑检查、合并、同步与合并后的流程`, async t => {
    const f = setup(t, { prs: { api: sha('a'), web: sha('c') }, snapshot, joiners: { api: [{ id: 'deploy', name: '部署', default: true }], web: [{ id: 'notes', name: '发布说明', inputs: [{ id: 'text', label: '写什么' }] }] } });
    // 勾了要填字的却没填：留在批准卡。文字里的空格与换行原样传到。
    const result = await f.go({ submit: [hand('api', 'web')], approve: [{ ...yes, options: { o_1_0: true } }, { ...yes, options: { o_0_0: true, o_1_0: true }, inputs: { i_1_0_0: '修 了\n 型号' } }] });
    assert.deepEqual([result.end, f.merges(), [...new Set(f.ran.map(run => run.by))]], ['done', ['api', 'web'], [by]]);
    assert.match(result.cards('approve')[1].text, /上次没有批成：勾了的流程要填字：\[2\] 发布说明 的「写什么」/);
    assert.deepEqual(result.cards('approve')[0].choices.approve.map(({ name, default: on }) => [name, on]), [['[1] 部署', true], ['[2] 发布说明', false]]);
    assert.deepEqual(f.synced, [['api', 'main', 'github.com/acme/api'], ['web', 'main', 'github.com/acme/web']]);
    assert.deepEqual(f.hooks('merged').map(({ name, only, commit, inputs, digest: expected }) => [name, only, commit, inputs, expected]),
      [['api', ['deploy'], sha('1e'), {}, digest('1')], ['web', ['notes'], sha('1e'), { text: '修 了\n 型号' }, digest('1')]]);
  });

  test('两个 PR 只有第二个没过项目检查：点名第二个仓和它的检查，不冤枉第一个；再交一轮换成第一个没过也对得上', async t => {
    const f = setup(t, { prs: { api: sha('a'), web: sha('c') } });
    f.broken = (hook, name) => hook === 'check' && name === 'web' ? '检查失败' : '';
    const result = await f.go({ submit: [hand('api', 'web'), () => { f.broken = (hook, name) => hook === 'check' && name === 'api' ? '检查失败' : ''; return hand('api', 'web'); }, drop] });
    const [first, second] = backs(result);
    assert.match(first, /项目检查没过[\s\S]*- acme\/web 的 \S+：check-web（coda:\/\/workflow-runs\/run-2）/);
    assert.doesNotMatch(first, /check-api|acme\/api/);
    assert.match(second, /- acme\/api 的 \S+：check-api（coda:\/\/workflow-runs\/run-3）/);
    assert.doesNotMatch(second, /check-web/);
    assert.deepEqual([result.end, result.outcome, f.talks()], ['dropped', 'stopped', []]);
  });

  test('合并前检查、GitHub 检查没过就退回，写明哪个仓、哪一项', async t => {
    const f = setup(t, { prs: { api: sha('a'), web: sha('c') }, answers: [pass(['api', 'web']), pass(['api', 'web'])] });
    f.broken = (hook, name) => hook === 'premerge' && name === 'web' ? '没过' : '';
    const fix = () => { f.broken = () => ''; f.w.change(now => { now.checks[url('api')] = [{ name: 'e2e', bucket: 'fail', state: 'FAILURE' }]; }); return hand('api', 'web'); };
    const result = await f.go({ submit: [hand('api', 'web'), fix, drop] }), [first, second] = backs(result);
    assert.match(first, /- acme\/web 的 \S+：合并前检查 premerge-web（coda/);
    assert.doesNotMatch(first, /acme\/api/);
    assert.match(second, /- acme\/api 的 \S+：GitHub 检查\n  - e2e：没通过/);
    assert.deepEqual([result.times('approve'), f.talks()], [0, ['new', 'verify-session']]);
  });

  test('核验者只说合 api，web 的合并前检查、GitHub 检查没过照样退回并点名 web；web 都过了才往下走，只合 api', async t => {
    const only = pass(['api']), f = setup(t, { prs: { api: sha('a'), web: sha('c') }, answers: [only, only, only] });
    f.broken = (hook, name) => hook === 'premerge' && name === 'web' ? '没过' : '';
    const red = () => { f.broken = () => ''; f.w.change(now => { now.checks[url('web')] = [{ name: 'e2e', bucket: 'fail', state: 'FAILURE' }]; }); return hand('api', 'web'); };
    const green = () => { f.w.change(now => { delete now.checks[url('web')]; }); return hand('api', 'web'); };
    const result = await f.go({ submit: [hand('api', 'web'), red, green], approve: [yes] }), [first, second] = backs(result);
    assert.match(first, /- acme\/web 的 \S+：合并前检查 premerge-web（coda/);
    assert.match(second, /- acme\/web 的 \S+：GitHub 检查\n  - e2e：没通过/);
    for (const text of [first, second]) assert.doesNotMatch(text, /acme\/api/);
    assert.deepEqual([result.end, f.merges(), result.times('approve')], ['done', ['api'], 1]);
    assert.doesNotMatch(result.cards('approve')[0].text, /acme\/web/);
  });

  test('读目标分支断了：不说成检查没过，写在批准卡上由机主定；合并后的流程照样列', async t => {
    const f = setup(t, { joiners: { api: [{ id: 'deploy', name: '部署' }] } }), pr = f.w.read().prs[url('api')];
    const result = await f.go({ submit: [hand('api')], approve: [yes] }, { before: { tip: () => f.w.change(now => { delete now.prs[url('api')]; }), card: () => f.w.change(now => { now.prs[url('api')] = pr; }) } });
    assert.match(result.cards('approve')[0].text, /保护检查（approval）没有成功：读不到目标分支现在的提交/);
    assert.deepEqual(result.cards('approve')[0].choices.approve.map(({ name }) => name), ['[1] 部署']);
    assert.deepEqual([result.end, f.merges(), f.hooks('approval'), result.times('submit')], ['done', ['api'], [], 1]);
  });

  test('一个仓列不出合并后的流程：批准卡写明是哪个仓、这次不跑，别的仓照列照跑', async t => {
    for (const snapshot of [workspace('api', 'web'), directory('api', 'web')]) {
      const f = setup(t, { prs: { api: sha('a'), web: sha('c') }, snapshot, joiners: { web: [{ id: 'deploy', name: '部署' }] } });
      f.unlisted = 'api';
      const result = await f.go({ submit: [hand('api', 'web')], approve: [{ ...yes, options: { o_1_0: true } }] }), [card] = result.cards('approve');
      assert.match(card.text, /没列出来合并后的流程：github.com\/acme\/api。这次不跑，要跑就合并后另外发起/);
      assert.deepEqual(card.choices.approve.map(({ name }) => name), ['[2] 部署']);
      assert.deepEqual([result.end, f.merges(), f.hooks('merged').map(({ name }) => name), JSON.parse(result.result).failed], ['done', ['api', 'web'], ['web'], []]);
    }
  });

  test('保护检查给的理由、没成功的保护检查都写在批准卡上，不退回；意图没经机主确认也写明', async t => {
    const f = setup(t, { prs: { api: sha('a'), web: sha('c') }, guard: { api: '改了登录授权' } });
    f.w.env.CODA_RUN_START = 'agent';
    f.broken = (hook, name) => hook === 'approval' && name === 'web' ? '启动不了' : '';
    const result = await f.go({ submit: [hand('api', 'web')], approve: [yes] }), [card] = result.cards('approve');
    assert.match(card.text, /还没经你确认[\s\S]*\*\*github.com\/acme\/api#1\*\*\n[\s\S]*改了登录授权[\s\S]*\*\*github.com\/acme\/web#1\*\*\n[\s\S]*保护检查（approval）没有成功：启动不了/);
    assert.deepEqual([result.end, result.times('submit')], ['done', 1]);
  });

  test('保护检查的结果，这一批的每个 PR 都写在批准卡上，不合的注明；没有理由的不写', async t => {
    const f = setup(t, { prs: { doc: sha('d'), web: sha('c'), api: sha('a') }, guard: { api: '改了登录授权', web: '改了发布脚本' }, answers: [pass(['api'])] });
    const result = await f.go({ submit: [hand('doc', 'web', 'api')], approve: [yes] }), { text } = result.cards('approve')[0];
    assert.match(text, /\*\*github.com\/acme\/web#1\*\*（这次不合）\n\n### 须你批准的改动\n- 「改了发布脚本」\n\n\*\*github.com\/acme\/api#1\*\*\n\n### 须你批准的改动\n- 「改了登录授权」/);
    assert.doesNotMatch(text, /acme\/doc/);
    assert.deepEqual([result.end, f.merges()], ['done', ['api']]);
  });

  test('保护检查排在最后：两个 PR 的别的检查都完了才跑，对着目标分支此刻的提交，各用各的，批准卡不因此写说不清', async t => {
    const f = setup(t, { prs: { api: sha('a'), web: sha('c') }, answers: [pass(['web', 'api'])] }), moved = [['api', sha('8')], ['web', sha('7')]];
    const result = await f.go({ submit: [hand('api', 'web')], approve: [yes] }, { before: { tip: () => { const [name, baseTip] = moved.shift(); f.edit(name, { baseTip }); } } });
    assert.deepEqual(f.ran.map(({ hook }) => hook), ['check', 'check', 'premerge', 'premerge', 'approval', 'approval']);
    assert.deepEqual(f.hooks('approval').map(({ name, commit, inputs }) => [name, commit, inputs]), [['api', sha('8'), { base: sha('8'), head: sha('a') }], ['web', sha('7'), { base: sha('7'), head: sha('c') }]]);
    assert.doesNotMatch(result.cards('approve')[0].text, /说不清|须你批准的改动|不是目标分支/);
    assert.deepEqual([result.end, f.w.artifact('canon').merged.map(pr => pr.needs.base)], ['done', [sha('7'), sha('8')]]);
    // 检查有了结论才读；检查读不到时不再往下读，退回。
    const reads = w => w.calls().filter(({ tool, args }) => tool === 'gh' && (args[1] === 'checks' || args[1] === 'graphql')).map(({ args }) => args[1]);
    assert.match(reads(f.w).join(' '), /checks checks graphql graphql graphql graphql/);
    const g = setup(t), lost = await g.go({ submit: [hand('api'), drop] }, { before: { gates: () => g.w.change(now => { now.checks[url('api')] = {}; }) } });
    assert.match(backs(lost)[0], /acme\/api 的 \S+：GitHub 检查\n  - 读不到/);
    assert.deepEqual([reads(g.w).at(-1), g.hooks('approval')], ['checks', []]);
  });

  test('核验者退回，再交还是同一个会话，只发新情况；格式不对改正一次', async t => {
    const f = setup(t, { answers: [block({ next: 'back', say: '列表里只有四种' }), '可以合并，没写代码块', pass(['api'])] });
    const result = await f.go({ submit: [hand('api'), hand('api')], approve: [yes] }), prompts = f.w.read().prompts.map(({ prompt }) => prompt);
    assert.match(backs(result)[0], /为什么回到这里\n核验者（reviewer）退回：\n\n列表里只有四种/);
    assert.deepEqual([result.end, f.talks()], ['done', ['new', 'verify-session', 'verify-session']]);
    assert.doesNotMatch(prompts[1], /两处型号对不上|上次之后发生的/);
    assert.match(prompts[2], /回复里没有 canon 代码块/);
  });

  test('核验者的决定读不出来，改正一次仍不对就失败，不当作通过', async t => {
    for (const wrong of [pass(['web']), pass([]), pass(['api', 'api']), pass(['api'], { done: '是' }), pass(['api'], { ask: undefined }), pass(['api'], { ask: '没有' }), pass(['api'], { say: ' ' }), block({ next: 'merge', say: '好' }), '```canon\n{\n```']) {
      const f = setup(t, { answers: [wrong, wrong] });
      await assert.rejects(f.go({ submit: [hand('api')] }), /改正一次后仍不对，不当作通过/);
      assert.deepEqual([f.talks().length, f.merges()], [2, []]);
    }
  });

  test('全满足就自动合并：不出卡，默认勾选的流程全跑（不受卡上 12 项所限），结果写明并带上核验者的话；备注只有链接时不提主 Agent 的话', async t => {
    const many = Array.from({ length: 13 }, (_, i) => ({ id: `job-${i}`, name: `流程 ${i}`, default: true }));
    const f = setup(t, { prs: { api: sha('a'), web: sha('c') }, until: later(), joiners: { api: many, web: [{ id: 'notes', name: '发布说明', inputs: [{ id: 'text', label: '写什么' }] }] }, answers: [pass(['api', 'web'], { say: '做到了，旧数据不会迁移。' })] });
    const result = await f.go({ submit: [{ choice: 'done', note: `- ${url('api')}\n- ${url('web')}` }] }, { replay: ['card', 'merge', 'finish'] }), { prs, summary } = JSON.parse(result.result);
    assert.deepEqual([result.end, result.times('approve'), f.merges(), prs.map(pr => pr.by)], ['done', 0, ['api', 'web'], ['policy', 'policy']]);
    assert.deepEqual(f.hooks('merged').map(({ name, only }) => [name, only[0]]), many.map(({ id }) => ['api', id]));
    assert.match(summary, /acme\/api\/pull\/1 → \S+（自动合并）[\s\S]*### 请转告机主：核验者的话\n最后这一批是自动合并的，机主没有看过批准卡。\n\n做到了，旧数据不会迁移。$/);
    const [{ prompt }] = f.w.read().prompts;
    assert.match(prompt, /每个 PR 做了什么、哪些没验，写在它的正文里/);
    assert.doesNotMatch(prompt, /主 Agent 的话/);
  });

  const input = [{ id: 'notes', name: '发布说明', default: true, inputs: [{ id: 'text', label: '写什么' }] }], approvalBroke = hook => hook === 'approval' ? '启动不了' : '';
  for (const [what, over, why, change = () => {}] of [
    ['策略过期', { until: later(-1) }, /合并策略已在 \S+ 到期/],
    ['策略写错', { until: '明天' }, /合并策略写得不对：until 不是带时区的有效时间/],
    ['不是本人开工', {}, /这次不是你本人开工的.*/, f => { f.w.env.CODA_RUN_START = 'other'; }],
    ['核验者要机主拿主意', { answers: [pass(['api'], { ask: true })] }, /核验者说有要你拿主意的/],
    ['有保护理由', { guard: { api: '改了登录授权' } }, /github.com\/acme\/api#1 有 1 项改动须你批准/],
    ['这次不合的 PR 有保护理由', { prs: { api: sha('a'), web: sha('c') }, answers: [pass(['api'])], guard: { web: '改了发布脚本' } }, /github.com\/acme\/web#1 有 1 项改动须你批准/],
    ['保护检查说不清', { broken: approvalBroke }, /github.com\/acme\/api#1 有 2 处说不清要不要你批准/],
    ['默认流程要填字', { joiners: { api: input } }, /默认勾选的流程要填字：\[1\] 发布说明 的「写什么」/],
    ['列不出流程', {}, /没列出来合并后的流程：github.com\/acme\/api/, f => { f.unlisted = 'api'; }],
  ]) test(`设了合并策略但${what}：照常出批准卡，最上面只写这一条原因；机主批了就合，记成机主批准`, async t => {
    const f = setup(t, { until: later(), ...over });
    change(f);
    const result = await f.go({ submit: [hand(...Object.keys(over.prs ?? { api: 1 }))], approve: [yes] }), { text } = result.cards('approve')[0];
    assert.match(text, new RegExp(`^\\*\\*这次没有自动合并：\\*\\*\\n- ${why.source}\\n\\n(?!- )`));
    assert.deepEqual([result.end, f.merges(), JSON.parse(result.result).prs.map(pr => pr.by)], ['done', ['api'], ['owner']]);
    assert.doesNotMatch(JSON.parse(result.result).summary, /转告机主|自动合并/);
  });

  test('机主说过暂不合并：这条运行之后都由机主批，别的条件都满足也不自动合', async t => {
    const f = setup(t, { until: later(), answers: [pass(['api'], { ask: true }), pass(['api'])] });
    const result = await f.go({ submit: [hand('api'), hand('api')], approve: [{ ...yes, ...agent, choice: 'stop' }, { choice: 'stop', note: '先别合' }, yes] });
    assert.match(result.cards('approve')[2].text, /^\*\*这次没有自动合并：\*\*\n- 你在这次运行里选过「暂不合并」\n\n###/);
    assert.deepEqual([result.end, f.merges(), result.times('approve')], ['done', ['api'], 3]);
  });

  test('两批里一批自动合、一批机主批：结果分得清；哪一批是自动合的，就在那一批请主 Agent 转告，机主批的不提', async t => {
    for (const [asks, by] of [[[false, true], ['policy', 'owner']], [[true, false], ['owner', 'policy']]]) {
      const f = setup(t, { prs: { api: sha('a'), web: sha('c') }, until: later(), answers: [pass(['api'], { ask: asks[0], done: false }), pass(['web'], { ask: asks[1] })] });
      const result = await f.go({ submit: [hand('api'), hand('web')], approve: [yes] }), { prs, summary } = JSON.parse(result.result), label = { policy: '自动合并', owner: '机主批准' };
      assert.deepEqual([result.end, result.times('approve'), prs.map(pr => pr.by)], ['done', 1, by]);
      assert.match(summary, new RegExp(`api/pull/1 → \\S+（${label[by[0]]}）\\n- \\S+web/pull/1 → \\S+（${label[by[1]]}）`));
      assert.match(backs(result)[0], by[0] === 'policy' ? /意图还没有做完。这一批是自动合并的，机主没有看过批准卡，请主 Agent 把下面核验者的话转告机主。核验者说：\n\n意图做到了。/ : /意图还没有做完。核验者说：\n\n意图做到了。/);
      assert.equal(summary.includes('请转告机主'), by[1] === 'policy');
    }
  });

  test('「整理批准卡」中断重跑不改判：判了自动合的，重跑时策略失效、合并前又有效，照合；判了要机主批的，策略又有效也照出卡', async t => {
    const f = setup(t, { until: later() }), auto = await f.go({ submit: [hand('api')] }, { replay: ['card'], crashed: { card: () => f.policy(later(-1)) }, before: { merge: () => f.policy(later()) } });
    assert.deepEqual([auto.end, auto.times('approve'), f.merges()], ['done', 0, ['api']]);
    const g = setup(t, { until: later(-1) }), asked = await g.go({ submit: [hand('api')], approve: [{ ...yes, ...agent }, yes] }, { replay: ['card'], crashed: { card: () => g.policy(later()) } });
    assert.match(asked.cards('approve')[1].text, /^\*\*这次没有自动合并：\*\*\n- 合并策略已在 \S+ 到期\n\n\*\*上次没有批成/);
    assert.deepEqual([asked.end, asked.times('approve'), g.merges()], ['done', 2, ['api']]);
  });

  for (const [what, until, why, asks] of [
    ['清掉了', undefined, /设置已清空/, /^(?![\s\S]*没有自动合并)/],
    ['过期了', later(-1), /合并策略已在 \S+ 到期/, /^\*\*这次没有自动合并：\*\*\n- 合并策略已在 \S+ 到期\n/],
  ]) test(`判了自动合之后、真正合并之前策略${what}：一个都不合，退回写清原因，再交时出批准卡；已经合上、只是补记的照收`, async t => {
    const f = setup(t, { prs: { api: sha('a'), web: sha('c') }, until: later(), answers: [pass(['api', 'web']), pass(['api', 'web'])] });
    const again = () => { assert.deepEqual(f.merges(), []); return hand('api', 'web'); };
    const result = await f.go({ submit: [hand('api', 'web'), again], approve: [yes] }, { before: { merge: () => f.policy(until) } });
    assert.match(backs(result)[0], new RegExp(`合并停下了：acme/api 的 \\S+ 合并策略已经失效（${why.source}），没有自动合并。后面的没有合`));
    assert.match(result.cards('approve')[0].text, asks);
    assert.deepEqual([result.end, result.times('approve'), f.merges(), JSON.parse(result.result).prs.map(pr => pr.by)], ['done', 1, ['api', 'web'], ['owner', 'owner']]);
    const g = setup(t, { until: later() }), crash = () => {
      const ledger = g.w.artifact('canon');
      writeFileSync(g.w.at('artifacts/canon.json'), JSON.stringify({ ...ledger, started: ledger.prs }));
      g.edit('api', { state: 'MERGED', mergeCommit: { oid: sha('1e') } });
      g.policy(until);
    };
    const late = await g.go({ submit: [hand('api')] }, { before: { merge: crash } });
    assert.deepEqual([late.end, late.times('approve'), g.merges(), JSON.parse(late.result).prs.map(pr => pr.by)], ['done', 0, [], ['policy']]);
  });

  // 判了自动合之后、真正合并之前，外面变了什么：只变一次。
  const once = change => { let left = 1; return { merge: () => { if (left-- > 0) change(); } }; };

  test('保护检查之后、自动合并之前目标分支前进了：不发合并命令，退回写明；再交，保护检查对着新提交跑，合上', async t => {
    const f = setup(t, { until: later(), answers: [pass(['api']), pass(['api'])] });
    const again = () => { assert.deepEqual(f.merges(), []); return hand('api'); };
    const result = await f.go({ submit: [hand('api'), again] }, { before: once(() => f.edit('api', { baseTip: sha('9') })) });
    assert.match(backs(result)[0], /合并停下了：acme\/api 的 \S+ 保护检查之后，目标分支 main 又变了（查的是 b{12}，现在是 9{12}），没有自动合并。/);
    assert.deepEqual(f.hooks('approval').map(({ commit, inputs }) => [commit, inputs.base]), [[sha('b'), sha('b')], [sha('9'), sha('9')]]);
    assert.deepEqual([result.end, result.times('approve'), f.merges(), JSON.parse(result.result).prs.map(pr => pr.by)], ['done', 0, ['api'], ['policy']]);
  });

  const check = (name, bucket, state, more = {}) => ({ name, bucket, state, ...more }), red = check('e2e', 'fail', 'FAILURE'), checks = (f, list) => f.w.change(now => { now.checks[url('api')] = list; });
  for (const [what, list, why] of [['有一项变红', [check('test', 'pass', 'SUCCESS'), red], 'GitHub 检查变了：e2e 没通过'], ['有的又在跑', [check('test', 'pending', 'IN_PROGRESS'), check('lint', 'skipping', 'SKIPPED'), red], 'GitHub 检查变了：test 还在跑、e2e 没通过'],
    ['读不到', {}, 'GitHub 检查读不到']]) test(`自动合并之前 GitHub 检查${what}：不合，退回写明是哪几项`, async t => {
    const f = setup(t, { until: later() }), result = await f.go({ submit: [hand('api'), drop] }, { before: once(() => checks(f, list)) });
    assert.match(backs(result)[0], new RegExp(`acme/api 的 \\S+ ${why}，没有自动合并。`));
    assert.deepEqual([f.merges(), result.times('approve')], [[], 0]);
  });

  test('同一提交上有一项旧的被取消、最新一次通过：等检查与合并前两处都照最新一次算，照样自动合并', async t => {
    const run = { workflow: 'CI', event: 'pull_request' }, f = setup(t, { until: later() });
    checks(f, [check('test', 'cancel', 'CANCELLED', { ...run, startedAt: '2027-01-01T01:00:00Z' }), check('test', 'pass', 'SUCCESS', { ...run, startedAt: '2027-01-01T01:05:00Z' })]);
    const result = await f.go({ submit: [hand('api')] });
    assert.deepEqual([result.end, f.merges(), result.times('submit'), result.times('approve')], ['done', ['api'], 1, 0]);
    assert.equal(f.w.calls().filter(({ args }) => args[1] === 'checks').length, 2);
  });

  test('没有 GitHub 检查的仓照样自动合并；机主批准的，目标分支前进、检查变红都不再看', async t => {
    const none = setup(t, { until: later() }), auto = await none.go({ submit: [hand('api')] }, { before: once(() => checks(none, [])) });
    assert.deepEqual([auto.end, none.merges(), auto.times('approve')], ['done', ['api'], 0]);
    const f = setup(t), result = await f.go({ submit: [hand('api')], approve: [yes] }, { before: once(() => { f.edit('api', { baseTip: sha('9') }); checks(f, [red]); }) });
    assert.deepEqual([result.end, f.merges(), result.times('submit')], ['done', ['api'], 1]);
  });

  for (const [what, guard, by] of [['保护规则没变，再交后自动合上', () => '', 'policy'], ['第一个更新了保护规则，第二个按新规则有理由：再交后出批准卡写出来，机主批了才合', commit => commit === sha('1e') ? '改了登录授权' : '', 'owner']])
    test(`同一个仓两个 PR 一批自动合：第一个合上，第二个退回，再交时保护检查对着新提交跑；${what}`, async t => {
      const two = [url('api'), url('api', 2)], merge = list => block({ next: 'owner', say: '做到了。', merge: list, ask: false, done: true }), note = list => ({ choice: 'done', note: list.join('\n') });
      const f = setup(t, { until: later(), guard: { api: guard }, answers: [merge(two), merge([two[1]])] });
      f.w.change(now => { now.prs[two[1]] = pull('api', sha('c'), { number: 2 }); });
      const again = () => { assert.deepEqual(f.merges(), ['api']); return note([two[1]]); };
      const result = await f.go({ submit: [note(two), again], approve: [yes] });
      assert.match(backs(result)[0], /合并停下了：acme\/api 的 \S+pull\/2 保护检查之后，目标分支 main 又变了（查的是 b{12}，现在是 (1e){6}），没有自动合并[\s\S]*已经合并的\n- \S+pull\/1/);
      assert.deepEqual(f.hooks('approval').map(({ inputs }) => [inputs.base, inputs.head]), [[sha('b'), sha('a')], [sha('b'), sha('c')], [sha('1e'), sha('c')]]);
      assert.deepEqual(result.cards('approve').map(({ text }) => /有 1 项改动须你批准[\s\S]*- 「改了登录授权」/.test(text)), by === 'owner' ? [true] : []);
      assert.deepEqual([result.end, f.merges(), JSON.parse(result.result).prs.map(pr => [pr.url, pr.by])], ['done', ['api', 'api'], [[two[0], 'policy'], [two[1], by]]]);
    });

  test('自动合到一半退回：没合的那个不会被顺手合上，重新交、重新核验时重新判', async t => {
    const f = setup(t, { prs: { api: sha('a'), web: sha('c') }, until: later(), answers: [pass(['api', 'web']), pass(['web'], { ask: true })] });
    let clash = () => { f.edit('web', { mergeable: 'CONFLICTING' }); clash = () => {}; };
    const again = () => { f.edit('web', { mergeable: 'MERGEABLE' }); return hand('api'); }, web = () => { assert.deepEqual(f.merges(), ['api']); return hand('web'); };
    const result = await f.go({ submit: [hand('api', 'web'), again, web], approve: [yes] }, { before: { merge: () => clash() } });
    assert.deepEqual([result.end, f.merges(), result.times('approve'), JSON.parse(result.result).prs.map(pr => pr.by)], ['done', ['api', 'web'], 1, ['policy', 'owner']]);
  });

  test('没有合适的核验者就失败，写明去哪里配；没有意图也一样', async t => {
    await assert.rejects(setup(t).go({ submit: [hand('api')] }, { vars: {} }), /没有找到适用的核验者[\s\S]*核验组合/);
    await assert.rejects(setup(t).go({}, { message: '' }), /发起时要写意图/);
  });

  test('合哪些、按什么顺序照核验者的来，没说要合的也查、但不合；太长的话截断，不破坏卡片', async t => {
    const say = `都好。\n</details>\n\`\`\`\n${'长'.repeat(7000)}`, f = setup(t, { prs: { api: sha('a'), web: sha('c'), doc: sha('d') }, answers: [pass(['web', 'api'], { say })] });
    const result = await f.go({ submit: [hand('api', 'web', 'doc')], approve: [yes] }), [card] = result.cards('approve');
    assert.deepEqual([result.end, f.merges(), f.hooks('premerge').map(({ name }) => name)], ['done', ['web', 'api'], ['api', 'web', 'doc']]);
    assert.match(card.text, /&lt;\/details>[\s\S]*截掉了[\s\S]*```\n\n核验者：[\s\S]*1\. \S+web\/pull\/1[\s\S]*2\. \S+api\/pull\/1/);
  });

  test('机主暂不合并：带着机主写的话退回，核验者也知道；不是机主本人答的不算', async t => {
    const f = setup(t, { answers: [pass(['api']), pass(['api'])] });
    const result = await f.go({ submit: [hand('api'), hand('api')], approve: [{ ...yes, ...agent }, { choice: 'stop', note: '名字先别改' }, yes] });
    assert.match(result.cards('approve')[1].text, /上次没有批成：答复的不是机主本人，不算/);
    assert.match(backs(result)[0], /机主选了暂不合并。机主说：\n\n名字先别改/);
    assert.match(f.w.read().prompts[1].prompt, /上次之后发生的[\s\S]*名字先别改/);
    assert.deepEqual([result.end, f.merges()], ['done', ['api']]);
  });

  test('第二个 PR 有冲突：第一个已合、它的流程跑了，再退回；修好再交只合第二个', async t => {
    const f = setup(t, { prs: { api: sha('a'), web: sha('c') }, answers: [pass(['api', 'web']), pass(['web'])], joiners: { api: [{ id: 'deploy', name: '部署' }] } });
    let clash = () => { f.edit('web', { mergeable: 'CONFLICTING' }); clash = () => {}; };
    const fix = () => { assert.deepEqual([f.merges(), f.hooks('merged').length], [['api'], 1]); f.edit('web', { mergeable: 'MERGEABLE', headRefOid: sha('e') }); return hand('api', 'web'); };
    const result = await f.go({ submit: [hand('api', 'web'), fix], approve: [{ ...yes, options: { o_0_0: true } }, yes] }, { before: { merge: () => clash() } });
    assert.match(backs(result)[0], /合并停下了：acme\/web 的 \S+ 和核验过的不一样了：和 main 有冲突[\s\S]*### 已经合并的\n- \S+acme\/api\/pull\/1/);
    assert.deepEqual([result.end, f.merges(), f.hooks('merged').length, f.synced.length], ['done', ['api', 'web'], 1, 2]);
    assert.deepEqual(JSON.parse(result.result).prs.map(pr => pr.head), [sha('a'), sha('e')]);
  });

  test('退回过，批准就作废：冲突没了、提交没变，只重交已合的那个也不会顺手合上另一个；要重新交、重新查、重新批', async t => {
    const f = setup(t, { prs: { api: sha('a'), web: sha('c') }, answers: [pass(['api', 'web']), pass(['web'])] });
    let clash = () => { f.edit('web', { mergeable: 'CONFLICTING' }); clash = () => {}; };
    const again = () => { f.edit('web', { mergeable: 'MERGEABLE', baseTip: sha('9') }); return hand('api'); };
    const web = () => { assert.deepEqual([f.merges(), f.hooks('premerge').length], [['api'], 2]); return hand('web'); };
    const result = await f.go({ submit: [hand('api', 'web'), again, web], approve: [yes, () => { assert.deepEqual(f.merges(), ['api']); return yes; }] }, { before: { merge: () => clash() } });
    assert.match(backs(result)[1], /还有核验者说要合的没有合：\S+web\/pull\/1。要重新交上、重新核验/);
    assert.deepEqual([result.end, f.merges(), result.times('approve'), f.hooks('premerge').map(({ name }) => name)], ['done', ['api', 'web'], 2, ['api', 'web', 'web']]);
    assert.deepEqual(f.hooks('approval').at(-1).inputs, { base: sha('9'), head: sha('c') });
  });

  test('批准后 PR 又有新提交、改了目标分支或被关掉：不合，退回；GitHub 没合成也退回', async t => {
    for (const [over, why] of [[{ headRefOid: sha('f') }, /提交 f{40}/], [{ baseRefName: 'next' }, /目标分支 next/], [{ state: 'CLOSED' }, /没有合并：CLOSED/]]) {
      const f = setup(t), result = await f.go({ submit: [hand('api'), drop], approve: [yes] }, { before: { merge: () => f.edit('api', over) } });
      assert.match(backs(result)[0], why);
      assert.deepEqual([f.merges(), f.synced], [[], []]);
    }
    const f = setup(t, { merge: 'fail' }), result = await f.go({ submit: [hand('api'), drop], approve: [yes] });
    assert.match(backs(result)[0], /没有合并：merge failed/);
    // 批准卡出来之前就变了的，也不拿去给机主批。
    const g = setup(t), early = await g.go({ submit: [hand('api'), drop] }, { before: { gated: () => g.edit('api', { headRefOid: sha('f') }) } });
    assert.match(backs(early)[0], /PR 和核验过的不一样了/);
  });

  test('意图没做完就接着交下一批，做完才结束', async t => {
    const f = setup(t, { prs: { api: sha('a'), web: sha('c') }, answers: [pass(['api'], { say: '还差首页', done: false }), pass(['web'])] });
    const result = await f.go({ submit: [hand('api'), hand('web')], approve: [yes, yes] });
    assert.match(result.cards('approve')[0].text, /意图还没有做完，之后会接着做/);
    assert.match(backs(result)[0], /这一批已经合并，意图还没有做完。核验者说：\n\n还差首页[\s\S]*### 已经合并的/);
    assert.match(f.w.read().prompts[1].prompt, /这份意图已经合并的\n\n- \S+api\/pull\/1/);
    assert.deepEqual([result.end, f.merges(), f.talks(), result.times('done'), JSON.parse(result.result).prs.length], ['done', ['api', 'web'], ['new', 'verify-session'], 1, 2]);
  });

  test('合并后的流程失败不影响结束，结果里写明是哪一条；候选超过 12 项只列 12 项，默认勾选的在前', async t => {
    const many = Array.from({ length: 14 }, (_, i) => ({ id: `job-${i}`, name: `流程 ${i}`, default: i === 13 })), f = setup(t, { joiners: { api: many } });
    f.broken = (hook, _name, { only }) => hook === 'merged' && only.includes('job-0') ? '部署失败' : '';
    const result = await f.go({ submit: [hand('api')], approve: [card => { assert.deepEqual([card.choices.approve.length, card.choices.approve[0].name], [12, '[1] 流程 13']); return { ...yes, options: { o_0_13: true, o_0_0: true } }; }] });
    const { failed, summary } = JSON.parse(result.result);
    assert.match(result.cards('approve')[0].text, /还有 2 项没列/);
    assert.deepEqual([result.end, f.hooks('merged').map(({ only }) => only[0])], ['done', ['job-13', 'job-0']]);
    assert.deepEqual(failed.map(({ repo, workflow, run }) => [repo, workflow, run]), [['github.com/acme/api', '流程 0', f.w.artifact('canon').merged[0].hooks[1].run]]);
    assert.match(summary, /没成功的合并后流程：\n- github.com\/acme\/api 的 流程 0：merged-api（coda/);
  });

  test('收不下的 PR 整批退回，一次写清全部原因', async t => {
    const states = { closed: { state: 'CLOSED' }, outside: { state: 'MERGED', mergeCommit: { oid: sha('1') } }, clash: { mergeable: 'CONFLICTING' }, queue: { mergeQueueEntry: { id: 'q' } }, taken: {}, other: {}, api: {} };
    const f = setup(t, { prs: Object.fromEntries(Object.keys(states).map(name => [name, sha('a')])), snapshot: workspace(...Object.keys(states).filter(name => name !== 'other')), followers: { [url('taken')]: [{ id: 'run-pr' }] } });
    for (const [name, over] of Object.entries(states)) f.edit(name, over);
    const result = await f.go({ submit: [{ choice: 'done', note: '改好了' }, hand(...Object.keys(states), 'typo'), drop] }), [none, all] = backs(result);
    assert.match(none, /备注里没有 PR 链接/);
    for (const why of [/closed\/pull\/1 没有开着/, /outside\/pull\/1 在流程之外合并了/, /clash\/pull\/1 和 main 有冲突/, /queue\/pull\/1 在合并队列里/, /taken\/pull\/1 被进行中的 pull-request 运行接管了：coda:\/\/workflow-runs\/run-pr/, /other\/pull\/1 所在的仓 github.com\/acme\/other 不在这个会话里/, /typo\/pull\/1 读不到：没有这个 PR/]) assert.match(all, why);
    assert.doesNotMatch(all, /acme\/api\/pull/);
    assert.deepEqual(f.ran, []);
  });

  test('发起过合并、还没记下就中断：重跑认得出是自己合的，不再合一次', async t => {
    const f = setup(t), path = f.w.at('artifacts/canon.json');
    const crash = () => {
      const ledger = f.w.artifact('canon');
      writeFileSync(path, JSON.stringify({ ...ledger, started: ledger.prs }));
      f.edit('api', { state: 'MERGED', mergeCommit: { oid: sha('1e') } });
    };
    const result = await f.go({ submit: [hand('api')], approve: [yes] }, { before: { merge: crash } });
    assert.deepEqual([result.end, f.merges(), f.synced.length, JSON.parse(result.result).prs[0].commit], ['done', [], 1, sha('1e')]);
    // 没有发起过的记号，就是别人合的：不记在这次运行上。
    const g = setup(t), outside = await g.go({ submit: [hand('api'), drop], approve: [yes] }, { before: { merge: () => g.edit('api', { state: 'MERGED', mergeCommit: { oid: sha('1e') } }) } });
    assert.match(backs(outside)[0], /在流程之外合并了/);
  });

  test('合并进了队列：退回等着，合完再交同一个链接就收尾，不重新核验', async t => {
    const f = setup(t, { merge: 'queue', joiners: { api: [{ id: 'deploy', name: '部署' }] } });
    const result = await f.go({ submit: [hand('api'), () => { f.edit('api', { state: 'MERGED', mergeQueueEntry: null, mergeCommit: { oid: sha('1e') } }); return hand('api'); }], approve: [{ ...yes, options: { o_0_0: true } }] });
    assert.match(backs(result)[0], /进了合并队列/);
    assert.deepEqual([result.end, f.merges(), f.talks(), f.hooks('merged').length], ['done', ['api'], ['new'], 1]);
    // 等的时候又交了别的、被核验者退回：补交合完的那个照样收尾，再接着做。
    const g = setup(t, { merge: 'queue', prs: { api: sha('a'), web: sha('c') }, answers: [pass(['api']), block({ next: 'back', say: '首页没改' })] });
    const landed = () => { g.edit('api', { state: 'MERGED', mergeQueueEntry: null, mergeCommit: { oid: sha('1e') } }); return hand('api'); };
    const other = await g.go({ submit: [hand('api'), hand('web'), landed, drop], approve: [yes] });
    assert.match(backs(other)[2], /意图还没有做完。核验者说：\n\n首页没改[\s\S]*已经合并的\n- \S+api/);
    assert.deepEqual([g.merges(), g.synced.length], [['api'], 1]);
  });

  test('同一批里前一个进了队列：它合上再交，后一个不接着合，重新交、重新批才合', async t => {
    const f = setup(t, { merge: 'queue', prs: { api: sha('a'), web: sha('c') }, answers: [pass(['api', 'web']), pass(['web'])] });
    const landed = () => { f.w.change(now => { now.merge = ''; }); f.edit('api', { state: 'MERGED', mergeQueueEntry: null, mergeCommit: { oid: sha('1e') } }); return hand('api'); };
    const web = () => { assert.deepEqual([f.merges(), f.synced.length], [['api'], 1]); return hand('web'); };
    const result = await f.go({ submit: [hand('api', 'web'), landed, web], approve: [yes, yes] });
    assert.match(backs(result)[1], /还有核验者说要合的没有合：\S+web\/pull\/1。要重新交上/);
    assert.deepEqual([result.end, f.merges(), result.times('approve'), f.synced.length], ['done', ['api', 'web'], 2, 2]);
  });

  test('移出队列后同一个提交再交、再批：又排进队列、合上以后，跑的是最近一次批准勾的流程', async t => {
    const f = setup(t, { merge: 'queue', answers: [pass(['api']), pass(['api'])], joiners: { api: [{ id: 'deploy', name: '部署' }, { id: 'notes', name: '发布说明' }] } });
    const out = () => { f.edit('api', { mergeQueueEntry: null }); return hand('api'); };
    const landed = () => { f.edit('api', { state: 'MERGED', mergeQueueEntry: null, mergeCommit: { oid: sha('1e') } }); return hand('api'); };
    const result = await f.go({ submit: [hand('api'), out, landed], approve: [{ ...yes, options: { o_0_0: true } }, { ...yes, options: { o_0_1: true } }] });
    assert.deepEqual([result.end, f.merges(), f.hooks('merged').map(({ only }) => only[0])], ['done', ['api', 'api'], ['notes']]);
  });

  test('排着队的 PR 没收尾就不结束：交下一批、快结束时它合上了，也要退回点名，再交它的链接、跑完它的流程才结束', async t => {
    for (const late of [{ state: 'MERGED', mergeQueueEntry: null, mergeCommit: { oid: sha('1e') } }, {}]) {
      const f = setup(t, { merge: 'queue', prs: { api: sha('a'), web: sha('c') }, answers: [pass(['api']), pass(['web'])], joiners: { api: [{ id: 'deploy', name: '部署' }] } });
      const next = () => { f.w.change(now => { now.merge = ''; }); return hand('web'); };
      const again = () => { assert.deepEqual(f.hooks('merged'), []); f.edit('api', { state: 'MERGED', mergeQueueEntry: null, mergeCommit: { oid: sha('1e') } }); return hand('api'); };
      let batch = 0;
      const result = await f.go({ submit: [hand('api'), next, again], approve: [{ ...yes, options: { o_0_0: true } }, yes] }, { before: { finish: () => { if (++batch === 2) f.edit('api', late); } } });
      assert.match(backs(result)[1], late.state ? /现在不能结束：\n- acme\/api 的 \S+：已经合上了，再交一次它的链接/ : /现在不能结束：\n- acme\/api 的 \S+：还在合并队列里，或开了自动合并：等它合上，再交一次它的链接/);
      assert.deepEqual([result.end, result.times('done'), f.merges(), f.hooks('merged').map(({ name, only }) => [name, only]), f.talks().length], ['done', 1, ['api', 'web'], [['api', ['deploy']]], 2]);
      assert.deepEqual(JSON.parse(result.result).prs.map(pr => pr.url), [url('web'), url('api')]);
    }
  });

  test('发起过合并的 PR 要么合上、要么关掉才结束：移出队列还开着的挡住，不管提交换没换；关掉的、换了提交在外面合的不挡', async t => {
    const closed = { state: 'CLOSED', mergeQueueEntry: null };
    for (const [now, why] of [[closed], [{ state: 'MERGED', headRefOid: sha('f'), mergeQueueEntry: null, mergeCommit: { oid: sha('2') } }], [{}, /：还在合并队列里/],
      ...[{}, { headRefOid: sha('f') }].map(over => [{ ...over, mergeQueueEntry: null }, /：没有合上，也不在合并队列里：要合就再交它的链接，不要了就关掉它/])]) {
      const f = setup(t, { merge: 'queue', prs: { api: sha('a'), web: sha('c') }, answers: [pass(['api']), pass(['web'])] });
      const next = () => { f.w.change(state => { state.merge = ''; }); f.edit('api', now); return hand('web'); };
      const result = await f.go({ submit: [hand('api'), next, ...why ? [() => { f.edit('api', closed); return hand('web'); }] : []], approve: [yes, yes] });
      if (why) assert.match(backs(result)[1], why);
      assert.deepEqual([result.end, f.merges(), JSON.parse(result.result).prs.map(pr => pr.url)], ['done', ['api', 'web'], [url('web')]]);
    }
  });
});
