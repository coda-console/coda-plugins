// 环境交付（deliver.bpmn）：照流程定义真跑脚本，登记、签署、逐仓合并、合并后流程与结束输出。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';
import { readWorkflow } from '@coda-console/protocol/workflow';
import { cardOptions, needsOf, parseRegistration, readyOf } from '../../../plugins/canon/scripts/deliver-lib.mjs';
import { agent, digest, later, PLUGIN, RUN, sha, walk, world } from './engine.mjs';

// 工作区的改动清单 v2：成员按仓实例认，没有入口仓。state、reasons 是 delivery 里的两项。
const mount = (path, { state = 'ready', reasons = [], ...over } = {}) => { const name = path.split('/').at(-1); return { instanceId: `i-${name}`, mount: path, repo: `github.com/acme/${name}`, projectId: `p-${name}`, baseRef: 'main', frozenCommit: sha('f'), expectedBranch: 'work',
  worktree: 'present', branch: 'work', head: sha('a'), dirty: false, descendsFromFrozen: true, treeChanged: true, delivery: { state, reasons }, ...over }; };
const snapshot = (...members) => ({ version: 2, workspaceId: 'workspace-1', environmentId: 'environment-1', members: [mount('self', { projectId: 'p-env', head: sha('9'), treeChanged: false, state: 'no-net-change' }), ...members] });
// 按目录开的多仓会话的清单 v1：成员按目录与项目认，没有仓实例，入口 self 在最前。
const old = (path, over = {}) => ({ mount: path, repo: `github.com/acme/${path}`, baseRef: 'main', frozenCommit: sha('f'), expectedBranch: 'work', mapping: 'unique', projectId: `p-${path}`, candidates: [{ id: `p-${path}`, name: path }],
  worktree: 'present', branch: 'work', head: sha('a'), dirty: false, descendsFromFrozen: true, treeChanged: true, disposition: 'ready', reasons: [], ...over });
const quiet = { head: sha('f'), treeChanged: false, disposition: 'unchanged' };
const directory = (...members) => ({ version: 1, checkoutId: 'checkout-1', entryProjectId: 'p-env', members: [old('self', { repo: 'github.com/acme/env', mapping: 'entry', projectId: 'p-env', candidates: [{ id: 'p-env', name: 'env' }], ...quiet }), ...members] });
// 要动哪个仓：仓实例与项目两个参数互斥，写了空值也算写了，提交号总要写。返回这个仓在用例里的项目名。
const target = params => {
  const named = ['instance', 'project'].filter(key => Object.hasOwn(params, key));
  assert.ok(named.length === 1 && params[named[0]] && params.commit, JSON.stringify(params));
  return params.project ?? params.instance.replace(/^i-/, 'p-');
};
// 意图默认只有一条，各仓都做到了。
const GOAL = '两个仓一起改', item = (id, text, over = {}) => ({ id, text, ...over }), answer = (id, text, over = {}) => ({ id, text, result: 'done', ran: '起了服务', saw: '看到了', at: sha('a'), screenshots: [], ...over });
const ready = (name, over = {}) => ({ v: 3, delivery: RUN, source: 'canon', runId: `run-${name}`, attempt: 1, projectId: `p-${name}`, repo: `github.com/acme/${name}`, pr: { number: 1, url: `https://github.com/acme/${name}/pull/1` }, base: 'main', checkedBase: sha('b'), head: sha('a'), method: 'squash',
  checks: { approvalRuns: [{ workflow: 'guard', runId: 'guard', state: 'succeeded' }], checkRuns: [], premergeRuns: [], githubHead: sha('a') }, approvalNeeds: { base: sha('b'), head: over.head ?? sha('a'), items: [], unknown: [] }, clean: true, items: [item(1, GOAL)], results: [answer(1, GOAL)], reworded: [], openCounterexamples: [], numbered: { C: 0 }, triaged: false, reworks: 0, declinedReason: '', ...over });
// 成员运行只给结束输出：交付不看它的内部步骤。
const record = (value, over = {}) => ({ found: true, id: value.runId, local: true, project: value.projectId, plugin: 'canon', workflow: 'develop', state: 'succeeded', spec: { inputs: { delivery: RUN } },
  status: { state: 'succeeded', outputs: { outcome: 'ready', commit: '', result: JSON.stringify(value) } }, ...over });
const prOf = value => ({ state: 'OPEN', number: value.pr.number, url: value.pr.url, baseRefName: value.base, baseRefOid: sha('0'), baseTip: value.checkedBase, headRefOid: value.head, mergeCommit: null, mergeable: 'MERGEABLE' });
const counter = { id: 'C1', title: '旧响应覆盖新状态', location: 'a.js:1', trigger: '连点', consequence: '数据变旧', baseline: 'base 没有' };
const register = note => ({ choice: 'register', note });

function setup(t, { members = [ready('api'), ready('app')], mounts = members.map(m => mount(m.repo.split('/').at(-1), { head: m.head })), policy = false, joiners = {}, ...over } = {}) {
  const w = world(t, over), board = { value: snapshot(...mounts) }, ran = [], told = [];
  const put = (value, over) => w.change(now => { now.runs[value.runId] = record(value, over); now.prs[value.pr.url] = prOf(value); });
  w.change(now => { now.runs[RUN] = { found: true, id: RUN, local: true, project: 'p-env', plugin: 'canon', workflow: 'deliver', state: 'running', spec: { origin: { by: 'agent', session: 'thread-1' } }, status: {}, ...now.runs[RUN] }; });
  members.forEach(value => put(value));
  if (policy) w.env.CODA_PLUGIN_SETTINGS = JSON.stringify({ 'canon.mergePolicy': [{ until: later() }] });
  const actions = {
    'session-environment-changes': () => ({ snapshot: board.value }),
    'hook-joiners': params => { assert.equal(params.hook, 'merged'); const list = joiners[target(params)] ?? []; return { list, count: list.length, optionsDigest: digest('1') }; },
    'run-workflows': params => { target(params); ran.push(params); return { runs: [] }; },
    'fast-forward-repo': params => { target(params); return { result: 'updated', reason: '' }; },
    'tell-session': params => { told.push(params); },
  };
  const go = (answers, options = {}) => walk(w, 'deliver', { inputs: { title: '跨仓需求', expected: 'api app' }, message: GOAL, ...options, actions: { ...actions, ...options.actions },
    answers });
  return { w, board, put, go, ran, told, merges: () => w.calls().filter(call => call.args[1] === 'merge').map(call => call.args[call.args.indexOf('--repo') + 1].split('/').at(-1)) };
}

// app 换了一条新运行交新版本，仍是同一个 PR。
const renew = (f, id, head) => { f.put(ready('app', { runId: id, head })); f.board.value = snapshot(...f.board.value.members.slice(1).map(m => m.mount === 'app' ? { ...m, head } : m)); };
const wide = { inputs: { title: '跨仓需求', expected: 'api app docs' } };

describe('环境交付', { concurrency: 6 }, () => {
test('两个仓：给出交接命令，一张卡批准，串行合并并逐项跑挂点，结束输出只有 outcome 与 result，发一条短通知', async t => {
  const f = setup(t, { joiners: { 'p-api': [{ id: 'deploy', name: '部署', default: false, inputs: [{ id: 'notes', label: '更新说明' }] }], 'p-app': [{ id: 'preview', name: '预览', default: false }] } });
  const result = await f.go({ collect: [register('run-api\nrun-app')], approve: [{ choice: 'approve', options: { o_0_0: true } }, { choice: 'approve', options: { o_0_0: true, o_1_0: true }, inputs: { i_0_0_0: '新接口' } }] });
  assert.equal(result.end, 'done');
  const [collect] = result.cards('collect'), ref = `refs/heads/delivery/${RUN}/${sha('a')}`;
  for (const part of [`push --force-with-lease=${ref}: origin ${sha('a')}:${ref}`, 'workflow="develop"', 'message="<本仓分工：', `"handoffRef":"${ref}"`, `"handoffHead":"${sha('a')}"`, `"delivery":"${RUN}"`, '"base":"main"', '"title":"跨仓需求"']) assert.ok(collect.text.includes(part), part);
  assert.deepEqual([Object.keys(collect.choices), collect.choices.register], [['register', 'scope', 'reword', 'rescan', 'none', 'stop'], []]);
  assert.match(result.cards('approve')[1].text, /还缺文字（\[1\] api: 部署 的「更新说明」）/);
  assert.deepEqual(result.cards('approve')[0].choices.approve.map(o => [o.id, o.name]), [['o_0_0', '[1] api: 部署'], ['o_1_0', '[2] app: 预览']]);
  assert.deepEqual(f.merges(), ['api', 'app']);
  assert.deepEqual(f.ran.map(run => [run.instance, run.only, run.expectedOptions, run.inputs]), [['i-api', '["deploy"]', digest('1'), '{"notes":"新接口"}'], ['i-app', '["preview"]', digest('1'), '{}']]);
  assert.ok(result.path.indexOf('run-instance-hook') < result.path.lastIndexOf('merge'), '前一个仓的挂点做完才合并下一个');
  const { end, outcome, result: json, asked, path, context, cards, times, ...rest } = result, { summary, ...done } = JSON.parse(json), oid = '1e'.repeat(20);
  assert.deepEqual([outcome, rest], ['merged', {}]);
  assert.deepEqual(done, { v: 3, title: '跨仓需求', members: ['api', 'app'].map((name, i) => ({ projectId: `p-${name}`, instanceId: `i-${name}`, mount: name, repo: `github.com/acme/${name}`, pr: { number: 1, url: `https://github.com/acme/${name}/pull/1` }, base: 'main', head: sha('a'), commit: oid, runId: `run-${name}`, localSync: 'updated', afterMerge: ['deploy：已运行', 'preview：已运行'][i] })) });
  assert.match(summary, /api.*pull\/1 → 1e1e[\s\S]*deploy：已运行[\s\S]*app/);
  assert.deepEqual(f.told, [{ key: `${RUN}:merged`, text: `需求「跨仓需求」已全部合并。\n各仓的合并提交见 coda://workflow-runs/${RUN}` }]);
});

test('意图算不算机主确认过只看开工来历：Agent 提议、机主点开工的不写没确认过、自动签署；不是本人开工的，记成用户发起也写明、改由机主批准', async t => {
  const run = async (start, by, policy) => {
    const f = setup(t, { members: [ready('api')], policy });
    f.w.env.CODA_RUN_START = start;
    f.w.change(now => { now.runs[RUN].spec.origin.by = by; });
    const result = await f.go({ collect: [register('run-api'), { choice: 'stop' }], approve: [{ choice: 'stop' }] }, { inputs: { title: '跨仓需求', expected: 'api' } });
    return { f, result, collect: result.cards('collect')[0].text, approve: result.cards('approve')[0]?.text };
  };
  const [auto, carded, other] = await Promise.all([run('user', 'agent', true), run('user', 'agent', false), run('other', 'user', true)]);
  assert.deepEqual([auto.result.times('approve'), auto.f.merges(), carded.result.times('approve'), other.result.times('approve'), other.f.merges()], [0, ['api'], 1, 1, []]);
  for (const one of [auto, carded]) assert.match(one.collect, /### 意图\n两个仓一起改/);
  assert.doesNotMatch(carded.approve, /还没确认过|还没经你确认/);
  assert.match(other.collect, /### 意图（Agent 写的，机主还没确认过）\n两个仓一起改/);
  assert.match(other.approve, /^需求：跨仓需求\n\n这份意图是 Agent 写的，你还没确认过。[\s\S]*不是你本人开工的/);
});

test('意图没写全先由主 Agent 补写：批准卡写明还没经机主确认，策略有效也不自动签署；发起时写了意图、只缺需求名的不用重写', async t => {
  const f = setup(t, { members: [ready('api')], policy: true });
  const result = await f.go({ brief: [{ choice: 'start', note: '只有名字' }, { choice: 'start', note: '跨仓需求\n\n两个仓一起改' }], collect: [register('run-api')], approve: [{ choice: 'approve' }] }, { inputs: { expected: 'api' }, message: '' });
  assert.deepEqual([result.end, result.times('brief'), JSON.parse(result.result).title], ['done', 2, '跨仓需求']);
  assert.match(result.cards('collect')[0].text, /### 意图（Agent 写的，机主还没确认过）\n两个仓一起改/);
  assert.match(result.cards('approve')[0].text, /^需求：跨仓需求\n\n这份意图是 Agent 写的，你还没确认过。批准合并就算你同意它。\n\n1 条都做到了。[\s\S]*没有自动签署：意图还没经你确认/);
  const g = setup(t, { members: [ready('api')], policy: true }), named = await g.go({ brief: [{ choice: 'start', note: '跨仓需求' }], collect: [register('run-api')] }, { inputs: { expected: 'api' } });
  assert.deepEqual([named.end, named.times('approve'), g.w.artifact('deliver').intent], ['done', 0, { text: GOAL, confirmed: true, shared: false, items: [item(1, GOAL)] }]);
});

test('登记核对凭据、盘面与范围：不对的逐条退回，改对后才进签署', async t => {
  const f = setup(t), api = ready('api');
  const bad = (edit, why, note = 'run-api\nrun-app') => [() => { edit?.(); return register(note); }, why];
  const cases = [
    bad(null, /有改动的目录没有登记：app/, 'run-api'),
    bad(null, /不是本机的 canon\/develop 运行/, 'run-none\nrun-app'),
    bad(() => f.put(ready('api', { delivery: 'other' })), /run-api 的合格凭据不合法：delivery/),
    bad(() => f.put(ready('api', { openCounterexamples: [counter] })), /合格凭据不合法：clean$/m),
    bad(() => f.put(ready('api', { pr: { number: 2, url: api.pr.url } })), /合格凭据不合法：pr 与 repo、编号对不上/),
    bad(() => f.put(ready('api', { repo: 'github.com/acme/app' })), /合格凭据不合法：pr 与 repo、编号对不上/),
    bad(() => f.put(ready('api', { pr: { number: 1, url: `${api.pr.url}/files` } })), /合格凭据不合法：pr$/m),
    bad(() => f.put(ready('api', { checks: { ...api.checks, approvalRuns: [{ workflow: 'guard', runId: ' ' }] } })), /^登记没有通过：run-api 的合格凭据不合法：checks\.approvalRuns$/m),
    bad(() => f.put(ready('api', { results: [answer(1, GOAL, { saw: '' })] })), /^登记没有通过：run-api 的合格凭据不合法：results$/m),
    bad(() => f.put(ready('api', { checkedBase: '' })), /合格凭据不合法：checkedBase/),
    bad(() => f.put(api, { state: 'running' }), /run-api 还没有过门禁并成功结束（running）/),
    bad(() => f.put(api, { status: { outputs: { outcome: 'stopped', result: '{"v":3}' } } }), /run-api 的结束输出 outcome 不是 ready（stopped）/),
    bad(() => f.put(api, { status: { jobs: [{ job: 'ready', outputs: { result: JSON.stringify(api) } }] } }), /outcome 不是 ready（没有）/),
    bad(() => f.put({ ...api, v: 2 }), /不是第 3 版的合格凭据/),
    bad(() => f.put(api, { plugin: 'other' }), /不是本机的 canon\/develop 运行/),
    bad(() => f.put(ready('api', { head: sha('c') })), /api 的盘面是 a+，run-api 交出的是 c+/),
    bad(() => { f.put(api); f.w.change(now => { now.prs[api.pr.url].headRefOid = sha('d'); }); }, /与它交出的不符：提交 d+/),
    bad(() => { f.put(api); f.w.change(now => { now.prs[api.pr.url].autoMergeRequest = { enabledAt: 'x' }; }); }, /开了自动合并/),
    bad(() => { f.put(api); f.w.change(now => { now.followers[api.pr.url] = [{ id: 'other' }]; }); }, /已被进行中的 pull-request 运行接管/),
    bad(() => f.w.change(now => { now.followers = {}; }), /备注每行写一个成员的运行 ID/, '{"stages":[{"members":["run-api"]}]}'),
    bad(() => { f.board.value = snapshot(mount('api'), mount('app', { state: 'blocked', dirty: true, reasons: ['DIRTY'] })); }, /被阻塞的目录：app（DIRTY）/),
  ];
  const result = await f.go({ collect: [...cases.map(([answer]) => answer), () => { f.board.value = snapshot(mount('api'), mount('app')); return register('run-api\nrun-app'); }, { choice: 'stop' }], approve: [{ choice: 'stop', note: '再等等' }] });
  const texts = result.cards('collect').map(card => card.text);
  cases.forEach(([, why], i) => assert.match(texts[i + 1], why));
  assert.match(texts.at(-1), /用户选了暂不合并。\n再等等/);
  assert.deepEqual([result.end, f.merges(), result.outcome, result.times('approve')], ['stopped', [], 'stopped', 1]);
  assert.deepEqual(JSON.parse(result.result), { v: 3, title: '跨仓需求', members: ['api', 'app'].map(name => ({ projectId: `p-${name}`, instanceId: `i-${name}`, mount: name, repo: `github.com/acme/${name}`, pr: { number: 1, url: `https://github.com/acme/${name}/pull/1` }, base: 'main', head: sha('a'), commit: '', runId: `run-${name}`, localSync: '', afterMerge: '', state: 'registered' })) });
});

test('登记核对凭据：保护检查、条目与结论读不懂的逐项给出原因', () => {
  const { checks } = ready('api');
  const cases = [
    ...[undefined, 'x', [null], [{}], [{ workflow: 'guard' }], [{ workflow: 'guard', runId: ' ' }], [{ workflow: 1, runId: 'guard' }]].map(approvalRuns => [{ checks: { ...checks, approvalRuns } }, 'checks.approvalRuns']),
    [{ items: [] }, 'items'], [{ items: [item(2, GOAL)] }, 'items'],
    [{ results: undefined }, 'results'], [{ results: [] }, 'results'], [{ results: [answer(1, GOAL, { result: 'pass' })] }, 'results'], [{ results: [answer(1, GOAL, { saw: '' })] }, 'results'], [{ results: [answer(1, GOAL, { screenshots: 'a.png' })] }, 'results'],
    [{ results: [answer(1, GOAL, { result: 'unverified' })] }, 'clean'], [{ clean: 'yes' }, 'clean'],
    [{ reworded: null }, 'reworded'], [{ reworded: [{ id: 1, from: '旧的', text: '对不上' }] }, 'reworded'],
    [{ openCounterexamples: [null] }, 'openCounterexamples'],
  ];
  for (const [over, field] of cases) assert.deepEqual(readyOf(record(ready('api', over)), { id: 'run-api', delivery: RUN }), { error: `run-api 的合格凭据不合法：${field}` }, inspect(over, { depth: null, breakLength: Infinity }));
});

test('多出预计的目录须先核对范围；没有改动也没有成员才能按无成员结束；放弃不合并', async t => {
  const f = setup(t);
  const inputs = { title: '跨仓需求', expected: 'api' };
  const result = await f.go({ collect: [register('run-api\nrun-app'), { choice: 'none' }, { choice: 'scope', note: 'nope' }, { choice: 'scope', note: 'api app' }, { choice: 'stop' }] }, { inputs });
  const texts = result.cards('collect').map(card => card.text);
  assert.match(texts[0], /先核对范围[\s\S]*- app/);
  assert.match(texts[1], /还没核对过/);
  assert.match(texts[2], /还有没交付的改动（api、app）/);
  assert.match(texts[3], /工作区里没有目录 nope/);
  assert.match(texts[4], /范围已核对[\s\S]*/);
  assert.match(texts[4], /\*\*app\*\*/);
  assert.deepEqual([result.end, f.merges()], ['stopped', []]);
  const empty = setup(t, { members: [] });
  const nothing = await empty.go({ collect: [{ choice: 'none' }] });
  assert.deepEqual([nothing.end, nothing.outcome, nothing.result], ['nothing', 'empty', '{"v":3,"members":[]}']);
});

test('没有入口仓的工作区：多级目录写全、短名上卡，范围可以只写末尾几段；没有远端的仓没改动不挡、有改动才阻断', async t => {
  const f = setup(t, { members: [ready('api')], joiners: { 'p-api': [{ id: 'deploy', name: '部署', default: false }] } });
  const quiet = [mount('notes', { repo: null, head: sha('f'), treeChanged: false, state: 'unchanged' }), mount('桌面 端/drafts', { repo: null, head: sha('7'), treeChanged: false, state: 'no-net-change' })];
  f.board.value = { ...snapshot(), members: [...quiet, mount('services/api')] };
  const result = await f.go({ collect: [{ choice: 'scope', note: 'api' }, register('run-api')], approve: [{ choice: 'approve', options: { o_0_0: true } }] }, { inputs: { title: '接口', expected: '' } });
  const [, card] = result.cards('collect');
  assert.match(card.text, /工作区 workspace-1，环境 environment-1。目录名都是相对工作区根的路径，仓之间没有主次。/);
  // 本机没有这棵工作树：写明是相对路径，不冒充找到了。
  assert.match(card.text, /推送（目录相对工作区根）：`git -C "services\/api" push/);
  assert.deepEqual([result.end, f.merges(), f.ran.map(run => [run.instance, 'project' in run])], ['done', ['api'], [['i-api', false]]]);
  assert.deepEqual(f.w.artifact('deliver').members.map(({ instanceId, mount, name }) => [instanceId, mount, name]), [['i-api', 'services/api', 'api']]);

  const g = setup(t, { members: [ready('api')] });
  g.board.value = { ...snapshot(), members: [mount('services/api'), mount('notes', { repo: null, state: 'blocked', reasons: ['NO_REMOTE'] }), mount('misc', { projectId: null, state: 'blocked', reasons: ['NO_PROJECT'] })] };
  const stopped = await g.go({ collect: [{ choice: 'scope', note: 'services/api' }, register('run-api'), { choice: 'none' }, { choice: 'stop' }] });
  assert.match(stopped.cards('collect')[0].text, /- notes（没有远端仓库）：NO_REMOTE（没有远端仓库，推不出去）\n- misc（github\.com\/acme\/misc）：NO_PROJECT（没有登记成项目）/);
  assert.match(stopped.cards('collect')[2].text, /被阻塞的目录：notes（NO_REMOTE.*）、misc（NO_PROJECT/);
  assert.deepEqual([stopped.end, g.merges()], ['stopped', []]);
});

test('改动清单没写版本、不认识或不合规范就不登记：写明实际收到的版本，不按别的格式猜，也不降级成手动收集', async t => {
  const { version, ...missing } = snapshot(mount('api'));
  for (const [value, why] of [[{ ...snapshot(mount('api')), version: 1 }, /环境改动清单不合规范/], [missing, /须是 v1 或 v2，实际收到的没有写版本/], [{ ...snapshot(mount('api')), version: 3 }, /须是 v1 或 v2，实际收到的是 3/],
    [{ ...snapshot(mount('api')), entryProjectId: 'p-env' }, /环境改动清单不合规范/]]) {
    const f = setup(t, { members: [ready('api')] });
    f.board.value = value;
    await assert.rejects(f.go({ collect: [{ choice: 'stop' }] }), why);
    assert.deepEqual(f.merges(), []);
  }
  // 读到过一次，重扫换了工作区或环境也不接着用。
  for (const other of [{ workspaceId: 'workspace-2' }, { environmentId: 'environment-2' }]) {
    const f = setup(t, { members: [ready('api')] });
    await assert.rejects(f.go({ collect: [() => { f.board.value = { ...f.board.value, ...other }; return { choice: 'rescan' }; }] }), /工作区变了/);
  }
});

test('同一个项目放进来几份：交出的提交认得出是哪一份才登记，认不出就拒绝；另一份的改动先并过来', async t => {
  const f = setup(t, { members: [ready('api')] }), twin = over => mount('v2/api', { instanceId: 'i-api-2', ...over }), still = { head: sha('f'), treeChanged: false, state: 'unchanged' };
  const board = (...members) => { f.board.value = { ...snapshot(), members }; };
  board(mount('v1/api', still), twin(still));
  const result = await f.go({ collect: [register('run-api'), () => { board(mount('v1/api'), twin()); return { choice: 'scope', note: 'v1/api v2/api' }; }, register('run-api'),
    () => { board(mount('v1/api'), twin({ head: sha('c') })); return { choice: 'rescan' }; }, { choice: 'scope', note: 'v1/api v2/api' }, register('run-api'), () => { board(mount('v1/api', still), twin()); return { choice: 'rescan' }; }, { choice: 'scope', note: 'v2/api' }, register('run-api')],
  approve: [{ choice: 'approve' }] }, { limit: 800 });
  const texts = result.cards('collect').map(card => card.text);
  assert.match(texts[1], /项目 p-api 在工作区里有 2 份（v1\/api、v2\/api），交出的提交与哪一份工作树都对不上/);
  assert.match(texts[3], /交出的提交对得上不止一份/);
  assert.match(texts[6], /有改动的目录没有登记：v2\/api。v2\/api 与登记的成员是同一个项目，一次交付里一个项目只合一个 PR：先把改动并到一份工作树里/);
  assert.equal(result.end, 'done');
  assert.deepEqual(f.w.artifact('deliver').members.map(({ instanceId, name }) => [instanceId, name]), [['i-api-2', 'v2/api']]);
});

test('按目录开的多仓会话（清单 v1）：交接、登记、签署、合并、同步与合并后流程全程按项目，不带仓实例；合并后重扫认得出已合入', async t => {
  const f = setup(t, { joiners: { 'p-api': [{ id: 'deploy', name: '部署', default: false }] } }), synced = [];
  f.board.value = directory(old('api'), old('app'));
  const url = ready('app').pr.url;
  const result = await f.go({ collect: [register('run-api'), register('run-api\nrun-app'), () => { renewOld(sha('d')); return { choice: 'rescan' }; }, { choice: 'scope', note: 'app' }, register('run-app-2')],
    approve: [() => { f.w.change(now => { now.prs[url].mergeable = 'CONFLICTING'; }); return { choice: 'approve', options: { o_0_0: true } }; }, { choice: 'approve' }] },
  { limit: 800, actions: { 'fast-forward-repo': params => { target(params); synced.push(params); return { result: 'updated', reason: '' }; } } });
  function renewOld(head) { f.put(ready('app', { runId: 'run-app-2', head })); f.board.value = directory(old('api'), old('app', { head })); }
  const texts = result.cards('collect').map(card => card.text);
  assert.match(texts[0], /目录会话的工作树 checkout-1，入口项目 p-env。[\s\S]*\*\*api\*\*[\s\S]*project="p-api", workflow="develop"/);
  assert.doesNotMatch(texts.join('\n'), /undefined/);
  assert.match(texts[1], /有改动的目录没有登记：app/, '一个仓登记了不算另一个也登记了');
  assert.match(texts[3], /已合入、不用再登记：api/);
  assert.deepEqual([result.end, f.merges()], ['done', ['api', 'app']]);
  assert.deepEqual([synced, f.ran].map(list => list.map(params => [params.project, 'instance' in params])), [[['p-api', false], ['p-app', false]], [['p-api', false]]]);
  assert.ok(!result.path.some(id => id.includes('instance')), '不走按仓实例的节点');
  assert.deepEqual(JSON.parse(result.result).members.map(m => [m.projectId, m.instanceId, m.mount, m.runId]), [['p-api', '', 'api', 'run-api'], ['p-app', '', 'app', 'run-app-2']]);
  assert.equal(f.w.artifact('deliver').snapshot.version, 1);
});

test('清单 v1：项目对不上或有歧义的有改动就阻断并列出候选，几个对不上的不混成一个；没改动的不挡', async t => {
  const none = { mapping: 'missing', projectId: null, candidates: [], reasons: ['NO_PROJECT'] }, two = { mapping: 'ambiguous', projectId: null, candidates: [{ id: 'p-x', name: '甲' }, { id: 'p-y', name: '乙' }], reasons: ['AMBIGUOUS_PROJECT'] };
  const f = setup(t, { members: [ready('api')] });
  f.board.value = directory(old('api'), old('docs', { ...two, disposition: 'blocked' }), old('site', { ...none, disposition: 'blocked' }));
  const result = await f.go({ collect: [register('run-api'), { choice: 'scope', note: 'docs' }, { choice: 'none' }, () => { f.board.value = directory(old('api'), old('docs', { ...two, ...quiet }), old('site', { ...none, ...quiet })); return register('run-api'); }],
    approve: [{ choice: 'approve' }] }, { inputs: { title: '接口', expected: 'api' } });
  const texts = result.cards('collect').map(card => card.text);
  assert.match(texts[0], /- docs（.*）：AMBIGUOUS_PROJECT（对得上不止一个项目）。候选项目：甲（p-x）、乙（p-y），请交用户确定\n- site（.*）：NO_PROJECT（没有登记成项目）/);
  assert.match(texts[1], /被阻塞的目录：docs（AMBIGUOUS_PROJECT.*）、site（NO_PROJECT/);
  assert.match(texts[2], /docs（AMBIGUOUS_PROJECT.*现在不能交接/);
  assert.match(texts[3], /还有没交付的改动（api、docs、site）/);
  assert.deepEqual([result.end, f.merges()], ['done', ['api']]);
});

test('清单 v1 的台账按 checkoutId 续读：换了工作树、换成另一种会话的清单都停下；清单坏了重扫后接着用；3.x 的台账没记目录也认得出', async t => {
  for (const [from, to] of [[directory(old('api')), { ...directory(old('api')), checkoutId: 'checkout-2' }], [directory(old('api')), snapshot(mount('api'))], [snapshot(mount('api')), directory(old('api'))]]) {
    const f = setup(t, { members: [ready('api')] });
    f.board.value = from;
    await assert.rejects(f.go({ collect: [() => { f.board.value = to; return { choice: 'rescan' }; }] }), /工作区变了：台账来自.*请重新发起交付/);
  }
  const f = setup(t), path = f.w.at('artifacts/deliver.json');
  f.board.value = directory(old('api'), old('app'));
  const edit = change => writeFileSync(path, JSON.stringify(change(f.w.artifact('deliver'))));
  // 登记后：先坏掉清单里的成员，重扫接着用；再抹掉成员的目录与仓实例，照 3.x 的样子合并。
  const result = await f.go({ collect: [() => { edit(l => ({ ...l, snapshot: { ...l.snapshot, members: 'x' } })); return { choice: 'none' }; }, { choice: 'rescan' }, register('run-api\nrun-app')],
    approve: [() => { edit(l => ({ ...l, members: l.members.map(({ instanceId, mount: _, ...rest }) => rest) })); return { choice: 'approve' }; }] });
  assert.match(result.cards('collect')[1].text, /### 交接[\s\S]*还有没交付的改动（api、app）/, '重读后原来核对过的范围还在');
  assert.doesNotMatch(result.cards('collect')[1].text, /先核对范围/);
  assert.deepEqual([result.end, f.merges(), f.w.artifact('deliver').members.map(m => m.merge.worktreeHead)], ['done', ['api', 'app'], [sha('a'), sha('a')]]);
});

test('清单 v1：宿主给出会话的工作树才写绝对路径，给不出写明原因与相对路径', async t => {
  const f = setup(t, { members: [ready('api')] });
  f.board.value = directory(old('api'));
  const result = await f.go({ collect: [{ choice: 'stop' }] }, { inputs: { title: '接口', expected: 'api' } });
  assert.match(result.cards('collect')[0].text, /没能在本机核对哪些提交已经合入.*：读不到会话的工作树在哪[\s\S]*推送（目录相对工作区根）：`git -C "api" push/);

  const g = setup(t), root = join(realpathSync(g.w.root), 'tree');
  const head = name => {
    const git = (...args) => execFileSync('git', ['-C', join(root, name), ...args], { env: g.w.env, encoding: 'utf8' }).trim();
    mkdirSync(join(root, name), { recursive: true });
    git('init', '--quiet', '-b', 'work');
    git('commit', '--quiet', '--allow-empty', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  g.board.value = directory(old('api', { head: head('api') }), old('app', { head: head('app') }));
  // app 不在宿主列出的目录里：磁盘上有也不认。
  g.w.change(now => { now.workspace = { state: 'ready', path: root, project: { id: 'p-env' }, members: ['self', 'api'] }; });
  const { text } = (await g.go({ collect: [{ choice: 'stop' }] })).cards('collect')[0];
  assert.ok(text.includes(`推送：\`git -C "${join(root, 'api')}" push`), text);
  assert.match(text, /推送（目录相对工作区根）：`git -C "app" push/);
  assert.doesNotMatch(text, /没能在本机/);
});

test('没有哪个节点把 instance 与 project 都写上：每个按项目认的动作，都有参数相同、按仓实例认的那一个', async () => {
  const { root } = await readWorkflow(readFileSync(join(PLUGIN, '.coda/workflows/deliver.bpmn'), 'utf8'), 'deliver');
  const nodes = root.rootElements.find(e => e.$type === 'bpmn:Process').flowElements.filter(e => ['hook-joiners', 'run-workflows', 'fast-forward-repo'].includes(e.action))
    .map(node => ({ action: node.action, ...Object.fromEntries(node.extensionElements.values.map(({ name, value }) => [name, value])) }));
  const [byInstance, byProject] = [nodes.filter(node => 'instance' in node), nodes.filter(node => 'project' in node)];
  assert.deepEqual([nodes.length, byInstance.length, byProject.length], [8, 4, 4]);
  assert.deepEqual(byInstance.map(({ instance, ...rest }) => rest), byProject.map(({ project, ...rest }) => rest));
});

test('不是环境会话时手动收集，别的项目只合并；读环境的其他失败不能登记', async t => {
  const members = [ready('api'), { ...ready('env'), projectId: 'p-env' }];
  const f = setup(t, { members, joiners: { 'p-env': [{ id: 'deploy', name: '部署', default: true }], 'p-api': [{ id: 'never', name: '不该列', default: true }] } });
  const none = { 'session-environment-changes': () => { throw new Error('失败：运行所属的会话没有冻结的环境'); } };
  const result = await f.go({ collect: [register('run-api\nrun-env')], approve: [{ choice: 'approve', options: { o_1_0: true } }] }, { actions: none });
  assert.deepEqual([result.end, f.merges(), f.ran.map(run => run.project)], ['done', ['api', 'env'], ['p-env']]);
  assert.match(result.cards('collect')[0].text, /不是多仓环境的会话/);
  assert.match(result.cards('approve')[0].text, /只合并，不跑合并后流程/);
  const broken = setup(t);
  const stopped = await broken.go({ collect: [register('run-api'), { choice: 'none' }, { choice: 'stop' }] }, { actions: { 'session-environment-changes': () => { throw new Error('越权'); } } });
  assert.match(stopped.cards('collect')[2].text, /越权[\s\S]*还没读到，不能登记/);
});

test('合并策略：本人开工、各仓都干净且保护检查没有理由才自动签署；任何一条不满足都出批准卡并写明原因', async t => {
  const auto = setup(t, { policy: true, joiners: { 'p-api': [{ id: 'deploy', name: '部署', default: true }, { id: 'other', name: '别的', default: false }] } });
  const signed = await auto.go({ collect: [register('run-api\nrun-app')] });
  assert.deepEqual([signed.end, signed.times('approve'), auto.merges(), auto.ran.map(run => run.only)], ['done', 0, ['api', 'app'], ['["deploy"]']]);
  assert.match(JSON.parse(signed.result).summary, /按合并策略自动签署/);
  const head = sha('a'), base = sha('b'), app = over => [ready('api'), ready('app', over)];
  await Promise.all(Object.entries({
    '非本人开工': [{}, /不是你本人开工的/, f => { f.w.env.CODA_RUN_START = 'agent'; }],
    '策略超过 7 天': [{}, /超过现在起 7 天/, f => { f.w.env.CODA_PLUGIN_SETTINGS = JSON.stringify({ 'canon.mergePolicy': [{ until: later(8) }] }); }],
    '有没解的反例': [{ members: app({ clean: false, openCounterexamples: [counter], declinedReason: '到不了' }) }, /app 核验后还有没解的反例[\s\S]*⚠ app：核验后仍没解的反例[\s\S]*旧响应覆盖新状态[\s\S]*主 Agent 不改的理由\*\*\n到不了/],
    '有一条没验到': [{ members: app({ clean: false, results: [answer(1, GOAL, { result: 'unverified', saw: '差真机' })] }) }, /^需求：跨仓需求\n\n1 条里 0 条做到，第 1 条没验到。[\s\S]*   - app：差真机[\s\S]*没有自动签署：第 1 条没验到。/],
    '保护检查有理由': [{ members: app({ approvalNeeds: { base, head, items: ['施工约定变了'], unknown: [] } }) }, /app 有 1 项改动须你批准[\s\S]*### app：须你批准的改动\n- 「施工约定变了」/],
    '有说不清的': [{ members: app({ approvalNeeds: { base, head, items: [], unknown: ['目标分支 main 没有配置'] } }) }, /app 有 1 处说不清要不要你批准[\s\S]*- 说不清：目标分支 main 没有配置/],
    '汇总读不懂': [{ members: app({ approvalNeeds: undefined }) }, /- 说不清：凭据里的这项信息读不懂/],
    '汇总说的是别的提交': [{ members: app({ approvalNeeds: { base, head: sha('d'), items: [], unknown: [] } }) }, /- 说不清：凭据里的这项信息说的不是要合并的提交/],
    '保护检查没有成功跑过': [{ members: app({ checks: { approvalRuns: [], checkRuns: [], premergeRuns: [], githubHead: head } }) }, /- 说不清：目标分支的保护检查（approval）没有成功跑过/],
    '汇总对着别的目标分支提交': [{ members: app({ approvalNeeds: { base: sha('d'), head, items: [], unknown: [] } }) }, /- 说不清：凭据里的这项信息不是对着它检查过的目标分支提交/],
    '成员没读到目标分支': [{ members: app({ checkedBase: '', approvalNeeds: { base: '', head, items: [], unknown: ['保护检查没有成功'] }, checks: { approvalRuns: [], checkRuns: [], premergeRuns: [], githubHead: head } }) }, /app 有 1 处说不清要不要你批准/],
    '目标分支前进了': [{}, /没有自动签署：app 的目标分支 main 在保护检查之后又前进了/, f => f.w.change(now => { now.prs['https://github.com/acme/app/pull/1'].baseTip = sha('c'); })],
    'GitHub 检查没过': [{}, /GitHub 检查没有全部通过：CI/, f => f.w.change(now => { now.checks['https://github.com/acme/app/pull/1'] = [{ name: 'CI', bucket: 'pending' }]; })],
    '默认挂点要填字': [{ joiners: { 'p-app': [{ id: 'notes', name: '通知', default: true, inputs: [{ id: 'text', label: '内容' }] }] } }, /要你填字/],
  }).map(async ([name, [options, why, edit]]) => {
    const f = setup(t, { policy: true, ...options });
    edit?.(f);
    const result = await f.go({ collect: [register('run-api\nrun-app'), { choice: 'stop' }], approve: [{ choice: 'stop' }] });
    assert.deepEqual([result.times('approve'), f.merges()], [1, []], name);
    assert.match(result.cards('approve')[0].text, why, name);
  }));
  // 选过暂不合并，之后都由用户批准。开工时意图已确认，只在出第一张卡时让策略不认，第二张卡上才只剩这一个原因。
  const deferred = setup(t, { policy: true }), as = start => () => { deferred.w.env.CODA_RUN_START = start; return register('run-api\nrun-app'); };
  const result = await deferred.go({ collect: [as('agent'), as('user')], approve: [{ choice: 'stop' }, { choice: 'approve' }] });
  assert.match(result.cards('approve')[1].text, /你选过「暂不合并」/);
  assert.doesNotMatch(result.cards('approve')[1].text, /还没经你确认|不是你本人开工/);
  await assert.rejects(setup(t).go({ collect: [register('run-api\nrun-app')], approve: [{ choice: 'approve', ...agent }] }), /只认机主本人/);
});

test('自动签署后合并前再看一次策略与检查：不成立就改出批准卡，已合并的保留', async t => {
  const f = setup(t, { policy: true });
  const result = await f.go({ collect: [register('run-api\nrun-app')], approve: [{ choice: 'approve' }] }, { actions: { 'fast-forward-repo': params => {
    if (target(params) === 'p-api') f.w.change(now => { now.checks['https://github.com/acme/app/pull/1'] = [{ name: 'CI', bucket: 'fail' }]; });
    return { result: 'updated' };
  } } });
  assert.deepEqual([result.end, f.merges()], ['done', ['api', 'app']]);
  assert.match(result.cards('approve')[0].text, /合并 app 前再看：GitHub 检查没有全部通过：CI/);
  assert.match(JSON.parse(result.result).summary, /api.*按合并策略[\s\S]*app.*你批准/);
});

test('目标分支前进了：自动签署的改出批准卡写明原因，本人批准的照常合并', async t => {
  // 前一个仓合完、轮到下一个时，下一个的目标分支已经前进。
  const move = f => ({ 'fast-forward-repo': params => { if (target(params) === 'p-api') f.w.change(now => { now.prs['https://github.com/acme/app/pull/1'].baseTip = sha('c'); }); return { result: 'updated' }; } });
  const auto = setup(t, { policy: true }), signed = await auto.go({ collect: [register('run-api\nrun-app')], approve: [{ choice: 'approve' }] }, { actions: move(auto) });
  assert.deepEqual([signed.end, signed.times('approve'), signed.times('collect'), auto.merges()], ['done', 1, 1, ['api', 'app']]);
  assert.match(signed.cards('approve')[0].text, /合并 app 前再看：目标分支 main 在保护检查之后又前进了/);
  assert.match(JSON.parse(signed.result).summary, /api.*按合并策略[\s\S]*app.*你批准/);
  const mine = setup(t), approved = await mine.go({ collect: [register('run-api\nrun-app')], approve: [{ choice: 'approve' }] }, { actions: move(mine) });
  assert.deepEqual([approved.end, approved.times('approve'), mine.merges()], ['done', 1, ['api', 'app']]);
});

test('PR 在交付之外被合并：停在对账卡写明，不记成这次签署的结果，也不跑它的挂点；自己发起的合并中断后重跑只记账', async t => {
  const url = 'https://github.com/acme/app/pull/1', joiners = { 'p-api': [{ id: 'deploy', name: '部署', default: true }], 'p-app': [{ id: 'preview', name: '预览', default: true }] };
  const outside = f => f.w.change(now => { Object.assign(now.prs[url], { state: 'MERGED', mergeCommit: { oid: sha('e') } }); });
  await Promise.all([{}, { policy: true }].map(async over => {
    const f = setup(t, { joiners, ...over }), result = await f.go({ collect: [register('run-api\nrun-app'), { choice: 'stop' }], ...!over.policy && { approve: [{ choice: 'approve', options: { o_0_0: true, o_1_0: true } }] }, reconcile: [{ choice: 'retry' }, { choice: 'collect' }] },
      { actions: { 'fast-forward-repo': () => { outside(f); return { result: 'updated' }; } } });
    assert.deepEqual([result.end, f.merges(), f.ran.map(run => run.instance)], ['stopped', ['api'], ['i-api']]);
    for (const card of result.cards('reconcile')) assert.match(card.text, /app 的 PR .*已在流程之外合并，这次交付没有发起过它的合并/);
    assert.deepEqual(JSON.parse(result.result).members.map(m => [m.runId, m.state, m.commit]), [['run-api', 'merged', '1e'.repeat(20)], ['run-app', 'stale', '']]);
  }));
  const f = setup(t), result = await f.go({ collect: [register('run-api\nrun-app')], approve: [{ choice: 'approve' }] }, { replay: ['merge', 'merge'] });
  assert.deepEqual([result.end, result.times('reconcile'), f.merges()], ['done', 0, ['api', 'app']]);
});

test('一个项目合并之后又有新改动：不能再登记它的第二个 PR，也不拦其余成员，留到下一次交付', async t => {
  const f = setup(t), url = ready('app').pr.url;
  const result = await f.go({ collect: [register('run-api\nrun-app'), () => {
    f.put(ready('api', { runId: 'run-api-2', head: sha('c'), pr: { number: 2, url: 'https://github.com/acme/api/pull/2' } }));
    f.put(ready('app', { runId: 'run-app-2', head: sha('c') }));
    f.board.value = snapshot(mount('api', { head: sha('c') }), mount('app', { head: sha('c') }));
    return register('run-api-2\nrun-app-2');
  }, register('run-app-2')], approve: [() => { f.w.change(now => { now.prs[url].mergeable = 'CONFLICTING'; }); return { choice: 'approve' }; }, { choice: 'approve' }] });
  const texts = result.cards('collect').map(card => card.text);
  assert.match(texts[2], /同一个项目登记了两个 PR：一次交付里一个项目只合一个，另一个留到下一次交付/);
  assert.match(texts[2], /### 没有纳入本批\n一次交付里一个项目只合一个 PR。.*\n- api c+：合并之后又有了新改动\n/);
  assert.doesNotMatch(texts[2], /git -C "api"/);
  assert.deepEqual([result.end, f.merges(), JSON.parse(result.result).members.map(m => m.runId)], ['done', ['api', 'app'], ['run-api', 'run-app-2']]);
  assert.deepEqual(JSON.parse(result.result).notIncluded, [{ instanceId: 'i-api', mount: 'api', projectId: 'p-api', head: sha('c'), reason: 'changed-after-merge' }]);
});

test('同一个项目的两份按仓实例分别核对：v1 合并后重扫，v2 的改动不当作已覆盖，也不说成合并之后的新改动，写明没有纳入本批', async t => {
  const f = setup(t, { members: [ready('api'), ready('app')] }), url = ready('app').pr.url, still = { head: sha('f'), treeChanged: false, state: 'unchanged' };
  const v1 = over => mount('v1/api', { instanceId: 'i-v1', ...over }), v2 = over => mount('v2/api', { instanceId: 'i-v2', ...over }), board = (...members) => { f.board.value = { ...snapshot(), members }; };
  board(v1(), v2(still), mount('app'));
  const result = await f.go({ collect: [{ choice: 'scope', note: 'v1/api app' }, register('run-api\nrun-app'), () => {
    // v2 这时才有改动；app 冲突，要交新版本。
    board(v1(), v2({ head: sha('c') }), mount('app', { head: sha('d') }));
    f.put(ready('app', { runId: 'run-app-2', head: sha('d') }));
    f.put(ready('api', { runId: 'run-v2', head: sha('c'), pr: { number: 2, url: 'https://github.com/acme/api/pull/2' } }));
    return { choice: 'rescan' };
  }, { choice: 'scope', note: 'app' }, register('run-v2\nrun-app-2'), register('run-app-2')],
  approve: [() => { f.w.change(now => { now.prs[url].mergeable = 'CONFLICTING'; }); return { choice: 'approve' }; }, { choice: 'approve' }] }, { limit: 800 });
  const texts = result.cards('collect').map(card => card.text), left = /### 没有纳入本批\n.*要在这次之后另外发起一次交付。\n- v2\/api c+：与已合并的 v1\/api 是同一个项目的两份，这一份的改动没有合并/;
  assert.match(texts[3], left);
  assert.match(texts[3], /已合入、不用再登记：v1\/api/);
  assert.doesNotMatch(texts[3], /合并之后又有了新改动|git -C "v2\/api"/);
  // 登记它：写明是哪两份，不收。
  assert.match(texts[5], /同一个项目登记了两个 PR.*。v2\/api 与已合并的 v1\/api 是同一个项目的两份/);
  assert.match(result.cards('approve')[1].text, left);
  const done = JSON.parse(result.result);
  assert.deepEqual([result.end, f.merges(), done.members.map(m => [m.runId, m.instanceId, m.mount])], ['done', ['api', 'app'], [['run-api', 'i-v1', 'v1/api'], ['run-app-2', 'i-app', 'app']]]);
  assert.deepEqual(done.notIncluded, [{ instanceId: 'i-v2', mount: 'v2/api', projectId: 'p-api', head: sha('c'), reason: 'same-project-merged' }]);
  assert.match(done.summary, left);
  assert.match(f.told[0].text, /已全部合并。[\s\S]*另有 1 个目录的改动没有纳入本批，要另外交付。$/);
});

test('作废的那一份只由它自己、或同一个 PR 的新运行换掉：同项目另一份的新 PR 不算它的', async t => {
  const f = setup(t, { members: [ready('api')] }), url = ready('api').pr.url, still = { head: sha('f'), treeChanged: false, state: 'unchanged' };
  const board = (...members) => { f.board.value = { ...snapshot(), members }; };
  const v1 = over => mount('v1/api', { instanceId: 'i-v1', ...over }), v2 = over => mount('v2/api', { instanceId: 'i-v2', ...over });
  board(v1(), v2(still));
  const result = await f.go({ collect: [{ choice: 'scope', note: 'v1/api' }, register('run-api'), () => {
    board(v1(still), v2({ head: sha('c') }));
    f.put(ready('api', { runId: 'run-other', head: sha('c'), pr: { number: 2, url: 'https://github.com/acme/api/pull/2' } }));
    return { choice: 'rescan' };
  }, { choice: 'scope', note: 'v2/api' }, register('run-other'), () => { f.put(ready('api', { runId: 'run-same', head: sha('c') })); return register('run-same'); }],
  approve: [() => { f.w.change(now => { now.prs[url].mergeable = 'CONFLICTING'; }); return { choice: 'approve' }; }, { choice: 'approve' }] }, { limit: 800 });
  assert.match(result.cards('collect')[5].text, /须重新登记剩余的成员，缺 v1\/api 的新运行（原来是 run-api）/);
  assert.deepEqual([result.end, JSON.parse(result.result).members.map(m => [m.runId, m.instanceId])], ['done', [['run-same', 'i-v2']]]);
});

test('台账里的清单坏了：写明原因并要求重新扫描，不抛异常、不降级成手动收集；重扫后接着用', async t => {
  for (const [name, change, why] of [['版本与内容对不上', s => ({ ...s, version: 1 }), /环境改动清单不合规范/], ['不认识的版本', s => ({ ...s, version: 3 }), /须是 v1 或 v2，实际收到的是 3/], ['缺版本', ({ version, ...s }) => s, /实际收到的没有写版本/],
    ['成员没了', ({ members, ...s }) => s, /环境改动清单不合规范/], ['成员不是列表', s => ({ ...s, members: 'x' }), /环境改动清单不合规范/], ['空的', () => null, /实际收到的没有写版本/]]) {
    const f = setup(t, { members: [ready('api')] }), path = f.w.at('artifacts/deliver.json');
    // 扫描落盘之后、整理登记任务之前坏掉，只坏一次。
    let spoilt = false;
    const spoil = () => { if (spoilt) return; spoilt = true; const ledger = f.w.artifact('deliver'); writeFileSync(path, JSON.stringify({ ...ledger, snapshot: change(ledger.snapshot) })); };
    const result = await f.go({ collect: [register('run-api'), { choice: 'none' }, { choice: 'rescan' }, register('run-api')], approve: [{ choice: 'approve' }] }, { inputs: { title: '接口', expected: 'api' }, before: { context: spoil } });
    const texts = result.cards('collect').map(card => card.text);
    for (const text of texts.slice(0, 3)) { assert.match(text, /上次扫描留下的清单不能接着用，请选「重新扫描」/, name); assert.match(text, why, name); assert.doesNotMatch(text, /不是多仓环境的会话|没有待交付的改动/, name); }
    assert.match(texts[3], /工作区 workspace-1/, name);
    assert.deepEqual([result.end, f.merges()], ['done', ['api']], name);
  }
});

test('合并冲突只作废这个成员：先合的保留，它由新运行换掉、沿用同一个 PR，没作废的原样登记', async t => {
  const f = setup(t, { members: [ready('api'), ready('app'), ready('docs')] }), app = ready('app');
  const again = (id, head) => () => { renew(f, id, head); return register(`${id}\nrun-docs`); };
  const result = await f.go({ collect: [register('run-api\nrun-app\nrun-docs'), register('run-docs'), register('run-app\nrun-docs'), again('run-app-2', sha('a')), again('run-app-3', sha('c'))],
    approve: [() => { f.w.change(now => { now.prs[app.pr.url].mergeable = 'CONFLICTING'; }); return { choice: 'approve' }; }, () => {
      assert.deepEqual(f.w.artifact('deliver').members.map(m => [m.id, Boolean(m.merge)]), [['run-api', true], ['run-app-3', false], ['run-docs', false]], '新运行换掉旧条目，合并过的保留');
      return { choice: 'approve' };
    }] }, { ...wide, limit: 800 });
  assert.deepEqual([result.end, f.merges()], ['done', ['api', 'app', 'docs']]);
  const texts = result.cards('collect').map(card => card.text);
  assert.match(texts[1], /与签署的不符：与 main 有冲突[\s\S]*重新发起 develop（inputs 带 report，沿用原来的 PR）/);
  assert.match(texts[2], /须重新登记剩余的成员，缺 app 的新运行（原来是 run-app）/);
  assert.match(texts[3], /run-app 是作废的旧运行/);
  assert.match(texts[4], /run-app-2 仍是作废的旧提交/);
  assert.deepEqual(JSON.parse(result.result).members.map(m => [m.runId, m.head]), [['run-api', sha('a')], ['run-app-3', sha('c')], ['run-docs', sha('a')]]);
});

test('没作废的成员也能换新运行；同一轮里同一个 PR、同一个项目不能登记两次；合并一部分后放弃，结束输出写明各停在哪', async t => {
  const f = setup(t), url = ready('app').pr.url;
  f.put(ready('app', { runId: 'run-app-2' }));
  f.put(ready('app', { runId: 'run-app-3', pr: { number: 2, url: 'https://github.com/acme/app/pull/2' } }));
  const result = await f.go({ collect: [register('run-api\nrun-app\nrun-app-2'), register('run-api\nrun-app\nrun-app-3'), register('run-api\nrun-app'), register('run-api\nrun-app-2'), { choice: 'stop' }],
    approve: [{ choice: 'stop' }, () => { f.w.change(now => { now.prs[url].mergeable = 'CONFLICTING'; }); return { choice: 'approve' }; }] });
  const texts = result.cards('collect').map(card => card.text);
  assert.match(texts[1], /同一个 PR 登记了两次/);
  assert.match(texts[2], /同一个项目登记了两个 PR/);
  assert.deepEqual([result.end, result.outcome, f.merges()], ['stopped', 'stopped', ['api']]);
  assert.deepEqual(JSON.parse(result.result).members.map(m => [m.runId, m.state, m.commit]), [['run-api', 'merged', '1e'.repeat(20)], ['run-app-2', 'stale', '']]);
});

// 三段的意图：两条分给两个仓，第 3 条两个仓都做。
const THREE = '为什么：两边对不上。\n\n做成什么样\n1. 接口返回新字段\n2. 列表显示新字段\n3. 旧客户端不受影响\n\n不做、不动：不改数据库', texts = ['接口返回新字段', '列表显示新字段', '旧客户端不受影响'], three = { message: THREE };
const items = texts.map((text, i) => item(i + 1, text)), elsewhere = (id, saw) => answer(id, texts[id - 1], { result: 'elsewhere', ran: '', saw }), did = (id, over) => answer(id, texts[id - 1], over);
const pair = (over = {}, more = {}) => [ready('api', { items, results: [did(1), elsewhere(2, '归 app'), did(3)], ...over }), ready('app', { items, results: [elsewhere(1, '归 api'), did(2), did(3)], ...more })];

test('多仓只有一张清单：同一条取最差的结论，写明是哪个仓；没人做的算没做到；三条都做到才自动签署', async t => {
  const auto = setup(t, { policy: true, members: pair() }), signed = await auto.go({ collect: [register('run-api\nrun-app')] }, three);
  assert.deepEqual([signed.end, signed.times('approve')], ['done', 0]);
  const shown = async members => { const f = setup(t, { policy: true, members }), result = await f.go({ collect: [register('run-api\nrun-app'), { choice: 'stop' }], approve: [{ choice: 'stop' }] }, three); assert.equal(result.times('approve'), 1); return result.cards('approve')[0].text; };
  const [worst, nobody] = await Promise.all([
    shown(pair({}, { clean: false, results: [elsewhere(1, '归 api'), did(2), did(3, { result: 'missing', saw: '旧客户端白屏', screenshots: ['/tmp/a.png'] })] })),
    shown(pair({}, { results: [elsewhere(1, '归 api'), elsewhere(2, '归 web 仓'), did(3)] })),
  ]);
  assert.match(worst, /^需求：跨仓需求\n\n3 条里 2 条做到，第 3 条没做到。\n\n### 做成什么样\n1\. \*\*做到\*\*：接口返回新字段\n2\. \*\*做到\*\*：列表显示新字段\n3\. \*\*没做到\*\*：旧客户端不受影响\n   - app：旧客户端白屏\n\n!\[app 第 3 条 运行态截图 1\]\(\/tmp\/a\.png\)/);
  assert.match(worst, /没有自动签署：第 3 条没做到。[\s\S]*### 按顺序合并/);
  assert.doesNotMatch(worst, /真实入口|原话|elsewhere|missing/);
  assert.match(nobody, /2\. \*\*没做到\*\*：列表显示新字段\n   - 登记的仓里没有一个做这条/);
});

test('登记卡上请机主改意图：备注读不通退回；同意后回登记卡，核验过旧说法的成员按没验到算；不同意写明并附上他的话；只认本人', async t => {
  const f = setup(t, { policy: true, members: pair() }), said = { choice: 'reword', note: '第 2 条改成：详情页显示新字段\n列表放不下' };
  const result = await f.go({ collect: [{ choice: 'reword', note: '列表放不下' }, said, said, register('run-api\nrun-app'), () => { f.put(ready('app', { runId: 'run-app-2', items: [items[0], item(2, '详情页显示新字段', { was: texts[1] }), items[2]], results: [elsewhere(1, '归 api'), answer(2, '详情页显示新字段'), did(3)] })); return register('run-api\nrun-app-2'); }],
    reword: [{ choice: 'keep', note: '先照原来的' }, { choice: 'agree' }], approve: [{ choice: 'stop' }, { choice: 'approve' }] }, { ...three, replay: ['register', 'reworded'] });
  assert.deepEqual([result.end, result.times('reword'), result.times('approve')], ['done', 2, 2]);
  const cards = result.cards('collect').map(card => card.text);
  assert.match(cards[1], /请机主改意图的备注没有读通：备注里没有「第 N 条改成：…」/);
  assert.match(result.cards('reword')[0].text, /\*\*第 2 条\*\*\n- 原来：列表显示新字段\n- 改成：详情页显示新字段\n\n理由：列表放不下/);
  assert.match(cards[2], /机主没有同意改意图，按原来的做：先照原来的/);
  assert.doesNotMatch(cards[2], /机主后来改过/);
  assert.match(cards[3], /机主后来改过的条目，以这里为准：\n- 第 2 条：详情页显示新字段（原来是「列表显示新字段」）[\s\S]*机主同意改意图/);
  // 每次改动都由做改动的那一步写出，成员经只读桥读到最后一份。
  assert.deepEqual([result.context.reworded.intent, result.context.context.intent, result.context.register.intent].map(value => (typeof value === 'string' ? JSON.parse(value) : value).items[1].text), Array(3).fill('详情页显示新字段'));
  const [old, fresh] = result.cards('approve').map(card => card.text);
  assert.match(old, /2\. \*\*没验到\*\*（你改过，原来是「列表显示新字段」）：详情页显示新字段\n   - api：核验的是改之前的说法\n   - app：核验的是改之前的说法/, '还没有哪个仓对新说法给过结论：不知道改过之后归谁，都算没验到');
  assert.doesNotMatch(fresh, /改之前的说法/, 'app 按新说法做到了，api 以前说的「不在这次范围」不再列');
  assert.match(fresh, /^需求：跨仓需求\n\n3 条都做到了。/);
  await assert.rejects(setup(t, { members: pair() }).go({ collect: [said], reword: [{ choice: 'agree', ...agent }] }, three), /改意图只认机主本人的答复/);
});

test('改意图与按仓实例核对合在一起：v1 合并后机主改条目，批准卡与结果既认新说法，也写明没有纳入本批的 v2', async t => {
  const f = setup(t, { members: pair() }), url = ready('app').pr.url, still = { head: sha('f'), treeChanged: false, state: 'unchanged' }, left = /### 没有纳入本批\n.*\n- v2\/api c+：与已合并的 v1\/api 是同一个项目的两份/;
  const v1 = over => mount('v1/api', { instanceId: 'i-v1', ...over }), v2 = over => mount('v2/api', { instanceId: 'i-v2', ...over }), board = (...members) => { f.board.value = { ...snapshot(), members }; };
  const said = { choice: 'reword', note: '第 2 条改成：详情页显示新字段\n列表放不下' };
  board(v1(), v2(still), mount('app'));
  const result = await f.go({ collect: [{ choice: 'scope', note: 'v1/api app' }, register('run-api\nrun-app'), () => { board(v1(), v2({ head: sha('c') }), mount('app', { head: sha('d') })); return { choice: 'rescan' }; }, { choice: 'scope', note: 'app' }, said,
    () => { f.put(ready('app', { runId: 'run-app-2', head: sha('d'), items: [items[0], item(2, '详情页显示新字段', { was: texts[1] }), items[2]], results: [elsewhere(1, '归 api'), answer(2, '详情页显示新字段'), did(3)] })); return register('run-app-2'); }],
  reword: [{ choice: 'agree' }], approve: [() => { f.w.change(now => { now.prs[url].mergeable = 'CONFLICTING'; }); return { choice: 'approve' }; }, { choice: 'approve' }] }, { ...three, limit: 800 });
  const collect = result.cards('collect').at(-1).text, approve = result.cards('approve').at(-1).text, done = JSON.parse(result.result);
  assert.match(collect, /第 2 条：详情页显示新字段（原来是「列表显示新字段」）/);
  assert.match(collect, left);
  assert.match(approve, /2\. \*\*做到\*\*（你改过，原来是「列表显示新字段」）：详情页显示新字段/);
  assert.match(approve, left);
  assert.deepEqual([result.end, f.merges(), done.v, done.members.map(m => [m.runId, m.instanceId])], ['done', ['api', 'app'], 3, [['run-api', 'i-v1'], ['run-app-2', 'i-app']]]);
  assert.deepEqual(done.notIncluded, [{ instanceId: 'i-v2', mount: 'v2/api', projectId: 'p-api', head: sha('c'), reason: 'same-project-merged' }]);
});

test('台账里的清单坏了也能请机主改意图：改完仍要求重新扫描，重扫后按新说法登记', async t => {
  const f = setup(t, { members: pair() }), path = f.w.at('artifacts/deliver.json'), said = { choice: 'reword', note: '第 2 条改成：详情页显示新字段\n列表放不下' };
  let spoilt = false;
  const spoil = () => { if (spoilt) return; spoilt = true; const ledger = f.w.artifact('deliver'); writeFileSync(path, JSON.stringify({ ...ledger, snapshot: { ...ledger.snapshot, version: 1 } })); };
  const result = await f.go({ collect: [said, register('run-api\nrun-app'), { choice: 'rescan' }, () => { f.put(ready('app', { items: [items[0], item(2, '详情页显示新字段', { was: texts[1] }), items[2]], results: [elsewhere(1, '归 api'), answer(2, '详情页显示新字段'), did(3)] })); return register('run-api\nrun-app'); }],
    reword: [{ choice: 'agree' }], approve: [{ choice: 'approve' }] }, { ...three, before: { context: spoil } });
  const cards = result.cards('collect').map(card => card.text);
  for (const text of cards.slice(0, 3)) assert.match(text, /上次扫描留下的清单不能接着用，请选「重新扫描」/);
  for (const text of cards.slice(1)) assert.match(text, /第 2 条：详情页显示新字段（原来是「列表显示新字段」）/);
  assert.doesNotMatch(cards[3], /清单不能接着用/);
  assert.deepEqual([result.end, result.times('reword'), f.merges(), JSON.parse(result.result).v], ['done', 1, ['api', 'app'], 3]);
});

test('成员里机主同意改过的条目，登记时带进交付的意图；两个成员改得不一样就不登记', async t => {
  const changed = (name, text, others) => ready(name, { items: [items[0], items[1], item(3, text, { was: texts[2] })], reworded: [{ id: 3, from: texts[2], text }], results: [...others, answer(3, text)] });
  const api = changed('api', '近两版客户端不受影响', [did(1), elsewhere(2, '归 app')]), app = text => changed('app', text, [elsewhere(1, '归 api'), did(2)]);
  const f = setup(t, { policy: true, members: [api, app('只管最新一版')] });
  const result = await f.go({ collect: [register('run-api\nrun-app'), () => { f.put(app('近两版客户端不受影响')); return register('run-api\nrun-app'); }] }, three);
  assert.match(result.cards('collect')[1].text, /登记没有通过：第 3 条在两个成员里改得不一样：api 是「近两版客户端不受影响」，app 是「只管最新一版」/);
  assert.deepEqual([result.end, result.times('approve'), f.w.artifact('deliver').intent.items[2]], ['done', 0, item(3, '近两版客户端不受影响', { was: texts[2] })]);
});

test('多棒意图：开工前就核实；后续棒次不是本人开工，策略有效、各仓都干净也绝不自动签署', async t => {
  const intent = (spec = {}, outputs = {}) => ({ id: 'intent-1', spec: { plugin: 'canon', workflow: 'intent', message: '整单', origin: { session: 'root' }, ...spec }, status: { state: 'succeeded', outputs: { outcome: 'confirmed', startedBy: 'user', ...outputs } } });
  const start = found => setup(t, { policy: true, threads: { 'thread-1': { spec: { parent: { id: 'root' } } }, root: { spec: {} }, elsewhere: { spec: {} } }, requirements: { [RUN]: '这一棒改两个仓' }, runs: { 'intent-1': found } }), inputs = { title: '第二棒', expected: 'api app', intent: 'intent-1' };
  const f = start(intent());
  // 各仓核验的是整单意图那一条。
  for (const name of ['api', 'app']) f.put(ready(name, { items: [item(1, '整单')], results: [answer(1, '整单')] }));
  f.w.env.CODA_RUN_START = 'other';
  const result = await f.go({ collect: [register('run-api\nrun-app')], approve: [{ choice: 'approve' }] }, { inputs });
  assert.deepEqual([result.end, result.times('approve'), f.w.artifact('deliver').approval.by], ['done', 1, 'user']);
  assert.match(result.cards('approve')[0].text, /^需求：第二棒\n\n1 条都做到了。[\s\S]*整单[\s\S]*不是你本人开工的/);
  assert.deepEqual([f.w.artifact('deliver').intent.confirmed, f.w.artifact('deliver').intent.shared], [true, true]);
  for (const [found, why] of [[intent({ origin: { session: 'elsewhere' } }), /不在同一根会话/], [intent({}, { startedBy: 'other' }), /Agent 代答的不算/], [undefined, /读不到这次运行/]]) await assert.rejects(start(found).go({}, { inputs }), why);
});

// 多棒共用的意图：机主本人带着 intent 开工，合并策略可以签署。
const chained = (t, over = {}) => setup(t, { policy: true, requirements: { [RUN]: '这一棒改两个仓', 'intent-1': THREE }, ...over, runs: { 'intent-1': { id: 'intent-1', spec: { plugin: 'canon', workflow: 'intent', origin: { session: 'root' } }, status: { state: 'succeeded', outputs: { outcome: 'confirmed', startedBy: 'user' } } } } });
const baton = { inputs: { title: '第二棒', expected: 'api app', intent: 'intent-1' } }, said = { choice: 'reword', note: '第 2 条改成：详情页显示新字段\n列表放不下' };

test('多棒里各仓都按旧说法答了「不在这次范围」：改过的那条算没验到，不自动签署', async t => {
  const f = chained(t, { members: pair({}, { results: [elsewhere(1, '归 api'), elsewhere(2, '归后面的棒次'), did(3)] }) });
  const result = await f.go({ collect: [said, register('run-api\nrun-app'), { choice: 'stop' }], reword: [{ choice: 'agree' }], approve: [{ choice: 'stop' }] }, baton);
  assert.deepEqual([result.context.sign.route, result.times('approve'), f.merges()], ['card', 1, []]);
  assert.match(result.cards('approve')[0].text, /第 2 条没验到。[\s\S]*2\. \*\*没验到\*\*（你改过，原来是「列表显示新字段」）：详情页显示新字段\n   - api：核验的是改之前的说法\n   - app：核验的是改之前的说法[\s\S]*没有自动签署：第 2 条没验到/);
});

test('改意图卡：多棒共用的意图写明只改这一棒，同意后登记卡提醒后面几棒怎么改；单棒的都没有', async t => {
  const answers = { collect: [said, { choice: 'stop' }], reword: [{ choice: 'agree' }] }, [many, one] = await Promise.all([chained(t).go(answers, baton), setup(t).go(answers, three)]);
  const [card, single] = [many, one].map(result => result.cards('reword')[0].text), [back, plain] = [many, one].map(result => result.cards('collect')[1].text);
  assert.ok(card.includes('理由：列表放不下\n\n这份意图分几棒做，同意只改这一棒，后面几棒仍按原来的。要整单都改，选「按原来的做」，让 Agent 重新出一张整单的意图卡。'), card);
  assert.match(back, /机主同意改意图[\s\S]*后面几棒要跟着改的，重新发起 intent/);
  assert.doesNotMatch(`${single}${plain}`, /几棒/);
});

test('进了合并队列停在对账卡，不重复发起；合并后与批准的不符不往下走', async t => {
  const f = setup(t, { members: [ready('api')] }), url = 'https://github.com/acme/api/pull/1';
  f.w.change(now => { now.merge = 'queue'; });
  const result = await f.go({ collect: [register('run-api')], approve: [{ choice: 'approve' }], reconcile: [{ choice: 'retry' }, { choice: 'collect' },
    () => { f.w.change(now => { Object.assign(now.prs[url], { state: 'MERGED', mergeQueueEntry: null, headRefOid: sha('d'), mergeCommit: { oid: sha('e') } }); }); return { choice: 'retry' }; },
    () => { f.w.change(now => { now.prs[url].headRefOid = sha('a'); }); return { choice: 'retry' }; }] }, { inputs: { title: 'x', expected: 'api' } });
  assert.deepEqual([result.end, f.merges().length], ['done', 1]);
  const texts = result.cards('reconcile').map(card => card.text);
  assert.match(texts[2], /现在退回，GitHub 仍可能合并它/);
  assert.match(texts[3], /与批准的不符：提交 d+/);
});

test('合并后流程失败可重跑或写原因跳过；候选变了只有用户本人能决定，新出现的不会自动加进来', async t => {
  const f = setup(t, { members: [ready('api')], joiners: { 'p-api': [{ id: 'deploy', name: '部署', default: false }, { id: 'site', name: '网站', default: false }] } });
  let runs = 0;
  const result = await f.go({ collect: [register('run-api')], approve: [{ choice: 'approve', options: { o_0_0: true, o_0_1: true } }], 'hook-stuck': [{ choice: 'skip' }, { choice: 'retry' }], reconfirm: [{ choice: 'continue' }] }, { inputs: { title: 'x', expected: 'api' }, actions: {
    'run-workflows': params => {
      f.ran.push(params);
      if (++runs === 1) throw Object.assign(new Error('部署失败'), { called: [{ run: 'child-1' }] });
      if (runs === 3) throw new Error('挂点 merged 的加入者已经变了（binding_conflict）');
      return { runs: [] };
    },
    'relist-instance': () => ({ list: [{ id: 'site', name: '网站', default: false }, { id: 'extra', name: '新来的', default: true }], optionsDigest: digest('2') }) } });
  assert.equal(result.end, 'done');
  assert.match(result.cards('hook-stuck')[0].text, /部署失败[\s\S]*child-1/);
  assert.match(result.cards('hook-stuck')[1].text, /跳过要在备注写原因/);
  assert.match(result.cards('reconfirm')[0].text, /还能跑的：网站/);
  assert.deepEqual(f.ran.map(run => [run.only, run.expectedOptions]), [['["deploy"]', digest('1')], ['["deploy"]', digest('1')], ['["site"]', digest('1')], ['["site"]', digest('2')]]);
  assert.equal(JSON.parse(result.result).members[0].afterMerge, 'deploy：已运行、site：已运行');
});

test('超过 12 个合并后流程先分页，单卡至多 12 项，最后一张卡批准', async t => {
  const list = Array.from({ length: 13 }, (_, i) => ({ id: `flow-${i}`, name: `流程 ${i}`, default: false }));
  const f = setup(t, { members: [ready('api')], joiners: { 'p-api': list } });
  const result = await f.go({ collect: [register('run-api')], configure: [{ choice: 'save', options: { o_0_2: true } }, { choice: 'save', options: { o_0_12: true } }], approve: [{ choice: 'approve' }] }, { inputs: { title: 'x', expected: 'api' } });
  assert.deepEqual([...result.cards('configure').map(card => card.choices.save.length), result.cards('approve').length, result.cards('approve')[0].choices.approve.length], [12, 1, 1, 0]);
  assert.match(result.cards('approve')[0].text, /合并后运行：流程 2、流程 12/);
  assert.deepEqual(f.ran.map(run => run.only), ['["flow-2"]', '["flow-12"]']);
});

test('签署落盘后中断、重跑「记下签署」：照原来的签署去合并，分页选的不丢，不重新请人批准', async t => {
  const list = Array.from({ length: 14 }, (_, i) => ({ id: `flow-${i}`, name: `流程 ${i}`, default: i === 3 })), one = { inputs: { title: 'x', expected: 'api' }, replay: ['approval'] };
  const paged = setup(t, { members: [ready('api')], joiners: { 'p-api': list } });
  const result = await paged.go({ collect: [register('run-api')], configure: [{ choice: 'save', options: { o_0_2: true } }, { choice: 'save', options: { o_0_13: true } }], approve: [{ choice: 'approve' }] }, one);
  assert.deepEqual([result.end, result.times('configure'), result.times('approve'), paged.merges(), paged.ran.map(run => run.only)], ['done', 2, 1, ['api'], ['["flow-2"]', '["flow-13"]']]);
  assert.match(JSON.parse(result.result).summary, /你批准/);
  const auto = setup(t, { members: [ready('api')], policy: true, joiners: { 'p-api': list } });
  const signed = await auto.go({ collect: [register('run-api')] }, one);
  assert.deepEqual([signed.end, signed.times('approve'), auto.merges(), auto.ran.map(run => run.only)], ['done', 0, ['api'], ['["flow-3"]']]);
  // 重放「暂不合并」仍是退回登记，不会当成批准。
  const stopped = setup(t, { members: [ready('api')], joiners: { 'p-api': list } });
  const left = await stopped.go({ collect: [register('run-api'), { choice: 'stop' }], configure: [{ choice: 'save' }, { choice: 'save' }], approve: [{ choice: 'stop' }] }, one);
  assert.deepEqual([left.end, stopped.merges()], ['stopped', []]);
  // 重放也只认机主本人。
  await assert.rejects(setup(t, { members: [ready('api')] }).go({ collect: [register('run-api')], approve: [{ choice: 'approve', ...agent }] }, one), /只认机主本人/);
});
});

test('登记备注、要不要本人批准的汇总与勾选项的边界', () => {
  assert.deepEqual(parseRegistration('a\n\n b '), { members: ['a', 'b'] });
  const id = '0f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b', other = '1f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b';
  assert.deepEqual(parseRegistration(`${id}\ncoda://coda.workflow/run/${other}`), { members: [id, other] });
  assert.deepEqual(parseRegistration(`coda://workflow-runs/${id}\n${other}`), { members: [id, other] });
  assert.match(parseRegistration(`${id}\ncoda://coda.workflow/run/${id}`).error, /不能登记两次/);
  for (const bad of [`coda://coda.workflow/run/${id}?attempt=1`, `coda://workflow-runs/${id}?attempt=1`, `coda://coda.workflow/run/${id}#x`, `coda://workflow-runs/${id}#tail`, `coda://workflow-runs/${id}/x`, `coda://workflow-runs/${id.slice(0, 8)}`, `coda://workflow-runs/${id.toUpperCase()}`, 'coda://workflow-runs/run-api', `${id}#tail`, `coda://coda.workflow/workflow/${id}`, `coda://alice.workflow/run/${id}`]) assert.match(parseRegistration(bad).error, /每行写一个/, bad);
  for (const [note, why] of [['', /每行写一个成员/], [undefined, /每行写一个成员/], ['a\na', /不能登记两次/], [`${id}\ncoda://workflow-runs/${id}`, /不能登记两次/], ['coda://threads/x', /每行写一个成员/], ['{"stages":[]}', /每行写一个成员/]]) assert.match(parseRegistration(note).error, why, note);
  const head = sha('a'), checks = { approvalRuns: [{}] }, needs = { base: sha('b'), head, items: [], unknown: [] }, checkedBase = sha('b');
  assert.deepEqual(needsOf({ head, checkedBase, checks, approvalNeeds: needs }), { items: [], unknown: [] });
  for (const approvalNeeds of [undefined, null, [], { head, items: [] }, { head, items: [''], unknown: [] }, { head, items: ['两\n行'], unknown: [] }, { head, items: [], unknown: [1] }]) assert.deepEqual(needsOf({ head, checks, approvalNeeds }), { items: [], unknown: ['凭据里的这项信息读不懂'] });
  for (const checks of [undefined, {}, { approvalRuns: [] }, { approvalRuns: 'x' }]) assert.equal(needsOf({ head, checkedBase, checks, approvalNeeds: needs }).unknown.length, 1);
  assert.match(needsOf({ head, checkedBase: sha('d'), checks, approvalNeeds: needs }).unknown[0], /不是对着它检查过的目标分支提交/);
  const long = '一个特别特别长的合并后流程名字用来检查截断之后还能不能区分开来以及会不会超过四十个字';
  const options = cardOptions([{ name: '很长很长的项目名字到底有多长呢', ready: ready('api'), offered: [{ id: 'a', name: long }, { id: 'b', name: long }] }]);
  assert.ok(options.every(o => [...o.name].length <= 40));
  assert.notEqual(options[0].name, options[1].name);
});
