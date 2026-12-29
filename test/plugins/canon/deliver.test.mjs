// 环境交付（deliver.bpmn）：照流程定义真跑脚本，登记、签署、逐仓合并、合并后流程、依赖发布与真实环境验证。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { cardOptions, parseRegistration, timeProblem } from '../../../plugins/canon/scripts/deliver-lib.mjs';
import { agent, digest, later, RUN, sha, walk, world } from './engine.mjs';

const mount = (name, over = {}) => ({ mount: name, repo: `github.com/acme/${name}`, baseRef: 'main', frozenCommit: sha('f'), expectedBranch: 'work', mapping: 'unique', projectId: `p-${name}`, candidates: [{ id: `p-${name}`, name }],
  worktree: 'present', branch: 'work', head: sha('a'), dirty: false, descendsFromFrozen: true, treeChanged: true, disposition: 'ready', reasons: [], ...over });
const snapshot = (...members) => ({ version: 1, checkoutId: 'checkout-1', entryProjectId: 'p-env', members: [mount('self', { projectId: 'p-env', candidates: [{ id: 'p-env', name: 'env' }], mapping: 'entry', head: sha('9'), treeChanged: false, disposition: 'no-net-change' }), ...members] });
const ready = (name, over = {}) => ({ v: 1, delivery: RUN, source: 'canon', runId: `run-${name}`, attempt: 1, projectId: `p-${name}`, repo: `github.com/acme/${name}`, pr: { number: 1, url: `https://github.com/acme/${name}/pull/1` }, base: 'main', checkedBase: sha('b'), head: sha('a'), method: 'squash',
  checks: { checkRuns: [], premergeRuns: [], githubHead: sha('a') }, ownerDecisions: { head: over.head ?? sha('a'), items: [], unknown: [] }, cleanVerify: true, mainPath: { status: 'verified', summary: '跑通了', screenshots: [] }, openDeviations: [], openCounterexamples: [], declinedReason: '', ...over });
const record = (value, finishedAt = '2026-01-01T00:00:00.000Z', over = {}) => ({ found: true, id: value.runId, local: true, project: value.projectId, plugin: 'canon', workflow: 'develop', state: 'running', spec: { inputs: { delivery: RUN } },
  status: { tasks: [{ step: 'deliver', state: 'open' }], jobs: [{ job: 'ready', state: 'succeeded', finishedAt, outputs: { memberReady: JSON.stringify(value) } }] }, ...over });
const prOf = value => ({ state: 'OPEN', number: value.pr.number, url: value.pr.url, baseRefName: value.base, baseRefOid: value.checkedBase, headRefOid: value.head, mergeCommit: null, mergeable: 'MERGEABLE' });
const counter = { id: 'C1', title: '旧响应覆盖新状态', location: 'a.js:1', trigger: '连点', consequence: '数据变旧', baseline: 'base 没有' };
const register = (note, options = {}) => ({ choice: 'register', note, options });
const clear = { noProtectedChanges: true };

function setup(t, { members = [ready('api'), ready('app')], mounts = members.map(m => mount(m.repo.split('/').at(-1), { head: m.head })), policy = false, joiners = {} } = {}) {
  const w = world(t), board = { value: snapshot(...mounts) }, ran = [], told = [];
  const put = (value, finishedAt, over) => w.change(now => { now.runs[value.runId] = record(value, finishedAt, over); now.prs[value.pr.url] = prOf(value); });
  w.change(now => { now.runs[RUN] = { found: true, id: RUN, local: true, project: 'p-env', plugin: 'canon', workflow: 'deliver', state: 'running', spec: {}, status: {} }; });
  members.forEach(value => put(value));
  if (policy) w.env.CODA_PLUGIN_SETTINGS = JSON.stringify({ 'canon.mergePolicy': [{ until: later() }] });
  const actions = {
    'session-environment-changes': () => ({ snapshot: board.value }),
    'hook-joiners': ({ project, hook }) => { assert.equal(hook, 'merged'); const list = joiners[project] ?? []; return { list, count: list.length, optionsDigest: digest('1') }; },
    'run-workflows': params => { ran.push(params); return { runs: [] }; },
    'fast-forward-repo': () => ({ result: 'updated', reason: '' }),
    'tell-session': params => { told.push(params); },
  };
  const go = (answers, options = {}) => walk(w, 'deliver', { inputs: { title: '跨仓需求', expected: 'api app' }, message: '两个仓一起改', ...options, actions: { ...actions, ...options.actions },
    answers: { live: [{ choice: 'passed', note: '在 app 里看到了' }], ...answers } });
  return { w, board, put, go, ran, told, merges: () => w.calls().filter(call => call.args[1] === 'merge').map(call => call.args[call.args.indexOf('--repo') + 1].split('/').at(-1)) };
}

describe('环境交付', { concurrency: 6 }, () => {
test('两个仓：给出交接命令，一张卡批准，串行合并并逐项跑挂点，验证结论进结束输出与短通知', async t => {
  const f = setup(t, { joiners: { 'p-api': [{ id: 'deploy', name: '部署', default: false, inputs: [{ id: 'notes', label: '更新说明' }] }], 'p-app': [{ id: 'preview', name: '预览', default: false }] } });
  const result = await f.go({ collect: [register('run-api\ncoda://workflow-runs/run-app')], approve: [{ choice: 'approve', options: { o_0_0: true } }, { choice: 'approve', options: { o_0_0: true, o_1_0: true }, inputs: { i_0_0_0: '新接口' } }] });
  assert.equal(result.end, 'done');
  const [collect] = result.cards('collect'), ref = `refs/heads/delivery/${RUN}/${sha('a')}`;
  for (const part of [`push --force-with-lease=${ref}: origin ${sha('a')}:${ref}`, 'workflow="develop"', 'message="<本仓分工：', `"handoffRef":"${ref}"`, `"handoffHead":"${sha('a')}"`, `"delivery":"${RUN}"`, '"base":"main"', '"title":"跨仓需求"']) assert.ok(collect.text.includes(part), part);
  assert.equal(collect.choices.register.length, 7);
  assert.match(result.cards('approve')[1].text, /还缺文字（\[1\] api: 部署 的「更新说明」）/);
  assert.deepEqual(result.cards('approve')[0].choices.approve.map(o => [o.id, o.name]), [['o_0_0', '[1] api: 部署'], ['o_1_0', '[2] app: 预览']]);
  assert.deepEqual(f.merges(), ['api', 'app']);
  assert.deepEqual(f.ran.map(run => [run.project, run.only, run.expectedOptions, run.inputs]), [['p-api', '["deploy"]', digest('1'), '{"notes":"新接口"}'], ['p-app', '["preview"]', digest('1'), '{}']]);
  assert.ok(result.path.indexOf('run-hook') < result.path.lastIndexOf('merge'), '前一个仓的挂点做完才合并下一个');
  assert.match(result.merged, /api.*pull\/1 → 1e1e[\s\S]*deploy：已运行[\s\S]*app/);
  assert.deepEqual([result.verification, result.note], ['passed', '在 app 里看到了']);
  assert.ok(f.told[0].text.length < 200 && f.told[0].text.includes('真实环境验证：通过'));
});

test('需求没写全先由主 Agent 补写；真实环境验证三个出口都要写依据', async t => {
  const f = setup(t, { members: [ready('api')] });
  const result = await f.go({ brief: [{ choice: 'start', note: '只有名字' }, { choice: 'start', note: '跨仓需求\n\n两个仓一起改' }], collect: [register('run-api')], approve: [{ choice: 'approve' }], live: [{ choice: 'failed' }, { choice: 'unverified', note: '没有部署' }] }, { inputs: { expected: 'api' }, message: '' });
  assert.deepEqual([result.times('brief'), result.cards('live').length, result.verification, result.note], [2, 2, 'unverified', '没有部署']);
  assert.match(f.told[0].text, /没验到/);
});

test('登记核对凭据、盘面与范围：不对的逐条退回，改对后才进签署', async t => {
  const f = setup(t), api = ready('api');
  const bad = (edit, why, note = 'run-api\nrun-app', options) => [() => { edit?.(); return register(note, options); }, why];
  const cases = [
    bad(null, /有改动的目录没有登记：app/, 'run-api'),
    bad(null, /不是本机的 canon\/develop 运行/, 'run-none\nrun-app'),
    bad(() => f.put(ready('api', { delivery: 'other' })), /memberReady 不合法：delivery/),
    bad(() => f.put(ready('api', { openCounterexamples: [counter] })), /memberReady 不合法：cleanVerify/),
    bad(() => f.put(api, undefined, { status: { tasks: [], jobs: [] } }), /没有停在「待交付」/),
    bad(() => f.put(ready('api', { head: sha('c') })), /api 的盘面是 a+，run-api 交出的是 c+/),
    bad(() => { f.put(api); f.w.change(now => { now.prs[api.pr.url].headRefOid = sha('d'); }); }, /与它交出的不符：提交 d+/),
    bad(() => { f.put(api); f.w.change(now => { now.prs[api.pr.url].autoMergeRequest = { enabledAt: 'x' }; }); }, /开了自动合并/),
    bad(() => { f.put(api); f.w.change(now => { now.followers[api.pr.url] = [{ id: 'other' }]; }); }, /已被进行中的 pull-request 运行接管/),
    bad(() => f.w.change(now => { now.followers = {}; }), /互斥/, 'run-api\nrun-app', { noProtectedChanges: true, dataMigration: true }),
    bad(() => { f.board.value = snapshot(mount('api'), mount('app', { disposition: 'blocked', dirty: true, reasons: ['DIRTY'] })); }, /被阻塞的目录：app（DIRTY）/),
  ];
  const result = await f.go({ collect: [...cases.map(([answer]) => answer), () => { f.board.value = snapshot(mount('api'), mount('app')); return register('run-api\nrun-app'); }, { choice: 'stop' }], approve: [{ choice: 'stop', note: '再等等' }] });
  const texts = result.cards('collect').map(card => card.text);
  cases.forEach(([, why], i) => assert.match(texts[i + 1], why));
  assert.match(texts.at(-1), /用户选了暂不合并。\n再等等/);
  assert.deepEqual([result.end, f.merges()], ['stopped', []]);
});

test('多出预计的目录须先核对范围；没有改动也没有成员才能按无成员结束；放弃不合并', async t => {
  const f = setup(t);
  const inputs = { title: '跨仓需求', expected: 'api' };
  const result = await f.go({ collect: [register('run-api\nrun-app'), { choice: 'none' }, { choice: 'scope', note: 'nope' }, { choice: 'scope', note: 'api app' }, { choice: 'stop' }] }, { inputs });
  const texts = result.cards('collect').map(card => card.text);
  assert.match(texts[0], /先核对范围[\s\S]*- app/);
  assert.match(texts[1], /还没核对过/);
  assert.match(texts[2], /还有没交付的改动（api、app）/);
  assert.match(texts[3], /环境里没有目录 nope/);
  assert.match(texts[4], /范围已核对[\s\S]*/);
  assert.match(texts[4], /\*\*app\*\*/);
  assert.deepEqual([result.end, f.merges()], ['stopped', []]);
  const empty = setup(t, { members: [] });
  assert.equal((await empty.go({ collect: [{ choice: 'none' }] })).end, 'nothing');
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

test('合并策略：干净、本人开工、已排除受保护改动才自动签署；任何一条不满足都出批准卡并写明原因', async t => {
  const auto = setup(t, { policy: true, joiners: { 'p-api': [{ id: 'deploy', name: '部署', default: true }, { id: 'other', name: '别的', default: false }] } });
  const signed = await auto.go({ collect: [register('run-api\nrun-app', clear)] });
  assert.deepEqual([signed.end, signed.times('approve'), auto.merges(), auto.ran.map(run => run.only)], ['done', 0, ['api', 'app'], ['["deploy"]']]);
  assert.match(signed.merged, /按合并策略自动签署/);
  const head = sha('a'), app = over => [ready('api'), ready('app', over)];
  await Promise.all(Object.entries({
    '非本人开工': [{}, clear, /不是你本人开工的/, f => { f.w.env.CODA_RUN_START = 'agent'; }],
    '策略超过 7 天': [{}, clear, /超过现在起 7 天/, f => { f.w.env.CODA_PLUGIN_SETTINGS = JSON.stringify({ 'canon.mergePolicy': [{ until: later(8) }] }); }],
    '没排除受保护改动': [{}, {}, /没有确认已排除/],
    '报备受保护类别': [{}, { protocolMajor: true }, /涉及受保护改动：协议大版本升级/],
    '有没解的反例': [{ members: app({ cleanVerify: false, openCounterexamples: [counter], declinedReason: '到不了' }) }, clear, /app 核验后还有没解的[\s\S]*⚠ app：核验后仍有没解的条目[\s\S]*旧响应覆盖新状态[\s\S]*主 Agent 不改的理由\*\*\n到不了/],
    '检查报出决定项': [{ members: app({ ownerDecisions: { head, items: ['施工约定变了'], unknown: [] } }) }, clear, /留给你决定的改动[\s\S]*「施工约定变了」/],
    '决定项说不清': [{ members: app({ ownerDecisions: undefined }) }, clear, /说不清有没有/],
    'GitHub 检查没过': [{}, clear, /GitHub 检查没有全部通过：CI/, f => f.w.change(now => { now.checks['https://github.com/acme/app/pull/1'] = [{ name: 'CI', bucket: 'pending' }]; })],
    '默认挂点要填字': [{ joiners: { 'p-app': [{ id: 'notes', name: '通知', default: true, inputs: [{ id: 'text', label: '内容' }] }] } }, clear, /要你填字/],
  }).map(async ([name, [options, ticks, why, edit]]) => {
    const f = setup(t, { policy: true, ...options });
    edit?.(f);
    const result = await f.go({ collect: [register('run-api\nrun-app', ticks), { choice: 'stop' }], approve: [{ choice: 'stop' }] });
    assert.deepEqual([result.times('approve'), f.merges()], [1, []], name);
    assert.match(result.cards('approve')[0].text, why, name);
  }));
  // 选过暂不合并，之后都由用户批准。
  const deferred = setup(t, { policy: true });
  deferred.w.env.CODA_RUN_START = 'agent';
  const result = await deferred.go({ collect: [register('run-api\nrun-app', clear), () => { deferred.w.env.CODA_RUN_START = 'user'; return register('run-api\nrun-app', clear); }], approve: [{ choice: 'stop' }, { choice: 'approve' }] });
  assert.match(result.cards('approve')[1].text, /你选过「暂不合并」/);
  await assert.rejects(setup(t).go({ collect: [register('run-api\nrun-app')], approve: [{ choice: 'approve', ...agent }] }), /只认机主本人/);
});

test('自动签署后合并前再看一次策略与检查：不成立就改出批准卡，已合并的保留', async t => {
  const f = setup(t, { policy: true });
  const result = await f.go({ collect: [register('run-api\nrun-app', clear)], approve: [{ choice: 'approve' }] }, { actions: { 'fast-forward-repo': ({ project }) => {
    if (project === 'p-api') f.w.change(now => { now.checks['https://github.com/acme/app/pull/1'] = [{ name: 'CI', bucket: 'fail' }]; });
    return { result: 'updated' };
  } } });
  assert.deepEqual([result.end, f.merges()], ['done', ['api', 'app']]);
  assert.match(result.cards('approve')[0].text, /合并 app 前再看：GitHub 检查没有全部通过：CI/);
  assert.match(result.merged, /api.*按合并策略[\s\S]*app.*你批准/);
});

test('两阶段依赖发布：回执逐项核实，之后旧凭据作废，须换新提交、attempt 更大、门禁晚于回执', async t => {
  const f = setup(t), spec = '@acme/api@1.2.0', oid = '1e'.repeat(20), start = '2026-03-01T00:00:00Z', end = '2026-03-01T00:05:00Z';
  const note = JSON.stringify({ stages: [{ members: ['run-api'], after: [{ kind: 'npm-published', member: 'run-api', package: '@acme/api', version: '1.2.0' }] }, { members: ['run-app'] }] });
  const receipt = (over = {}) => JSON.stringify({ member: 'run-api', package: '@acme/api', version: '1.2.0', integrity: 'sha512-ok', sourceRun: '99', ...over });
  const action = over => f.w.change(now => { now.actions['99'] = { headSha: oid, status: 'completed', conclusion: 'success', workflowName: 'Publish', name: 'Publish', startedAt: start, createdAt: start, updatedAt: end, ...over }; });
  const npm = time => f.w.change(now => { now.npm = { [`${spec} time --json`]: JSON.stringify({ '1.2.0': time }), [`${spec} dist.integrity`]: 'sha512-ok' }; });
  const fresh = '2099-01-01T00:00:00Z', at = (head, attempt, finishedAt) => () => { f.put(ready('app', { head, attempt }), finishedAt); f.board.value = snapshot(mount('api'), mount('app', { head })); return register('run-app'); };
  const releases = [
    [() => ({ choice: 'published', note: '好了' }), /每行写一个 JSON 回执/],
    [() => ({ choice: 'published', note: receipt() }), /不是 github.com\/acme\/api 在 1e+[1e]* 上成功完成的运行/],
    [() => { action({ workflowName: 'CI', name: 'CI' }); return { choice: 'published', note: receipt() }; }, /不是发布流程/],
    [() => { action(); return { choice: 'published', note: receipt() }; }, /查不到它的发布时间/],
    [() => { npm('2026-02-01T00:00:00Z'); return { choice: 'published', note: receipt() }; }, /不在这次运行的起止/],
    [() => { npm('2026-03-01T00:06:00Z'); return { choice: 'published', note: receipt({ integrity: 'sha512-bad' }) }; }, /与回执不符/],
    [() => ({ choice: 'published', note: receipt() }), null],
  ];
  const result = await f.go({ collect: [register(note), register('run-app'), at(sha('a'), 2, fresh), at(sha('c'), 2, '2020-01-01T00:00:00Z'), at(sha('c'), 1, fresh), at(sha('c'), 2, fresh)], approve: [{ choice: 'approve' }, { choice: 'approve' }], release: releases.map(([answer]) => answer) },
    { limit: 800 }).catch(error => error);
  assert.equal(result.end, 'done', result.message);
  assert.deepEqual([f.merges(), result.times('approve')], [['api', 'app'], 2], '每个阶段各签一次');
  releases.slice(0, -1).forEach(([, why], i) => assert.match(result.cards('release')[i + 1].text, why));
  const collects = result.cards('collect').map(card => card.text);
  assert.match(result.cards('approve')[0].text, /第 1\/2 阶段[\s\S]*@acme\/api@1\.2\.0[\s\S]*第 2 阶段：app/);
  assert.match(collects[1], /已核实发布：@acme\/api@1\.2\.0/);
  assert.match(collects[2], /仍是作废的旧凭据（attempt 1）/);
  assert.match(collects[3], /仍是依赖发布前的提交/);
  assert.match(collects[4], /在依赖发布回执（.*）之前就完成了/);
  assert.match(collects[5], /仍是作废的旧凭据/);
  assert.match(result.cards('approve')[1].text, /依赖发布后更新过的新版本/);
  assert.deepEqual(Object.keys(f.w.artifact('deliver').guards), [], '合并后解除');
});

test('合并冲突只作废这个成员：先合的保留，它交出新版本后重新登记', async t => {
  const f = setup(t), app = ready('app');
  const result = await f.go({ collect: [register('run-api\nrun-app'), register('run-app'), () => { f.put(ready('app', { attempt: 2, head: sha('c') })); f.board.value = snapshot(mount('api'), mount('app', { head: sha('c') })); return register('run-app'); }],
    approve: [() => { f.w.change(now => { now.prs[app.pr.url].mergeable = 'CONFLICTING'; }); return { choice: 'approve' }; }, { choice: 'approve' }] });
  assert.deepEqual([result.end, f.merges()], ['done', ['api', 'app']]);
  assert.match(result.cards('collect')[1].text, /与签署的不符：与 main 有冲突[\s\S]*退回修改/);
  assert.match(result.cards('collect')[2].text, /仍是作废的旧凭据/);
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
    relist: () => ({ list: [{ id: 'site', name: '网站', default: false }, { id: 'extra', name: '新来的', default: true }], optionsDigest: digest('2') }) } });
  assert.equal(result.end, 'done');
  assert.match(result.cards('hook-stuck')[0].text, /部署失败[\s\S]*child-1/);
  assert.match(result.cards('hook-stuck')[1].text, /跳过要在备注写原因/);
  assert.match(result.cards('reconfirm')[0].text, /还能跑的：网站/);
  assert.deepEqual(f.ran.map(run => [run.only, run.expectedOptions]), [['["deploy"]', digest('1')], ['["deploy"]', digest('1')], ['["site"]', digest('1')], ['["site"]', digest('2')]]);
  assert.match(result.merged, /deploy：已运行[\s\S]*site：已运行/);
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
  assert.match(result.merged, /你批准/);
  const auto = setup(t, { members: [ready('api')], policy: true, joiners: { 'p-api': list } });
  const signed = await auto.go({ collect: [register('run-api', clear)] }, one);
  assert.deepEqual([signed.end, signed.times('approve'), auto.merges(), auto.ran.map(run => run.only)], ['done', 0, ['api'], ['["flow-3"]']]);
  // 重放「暂不合并」仍是退回登记，不会当成批准。
  const stopped = setup(t, { members: [ready('api')], joiners: { 'p-api': list } });
  const left = await stopped.go({ collect: [register('run-api'), { choice: 'stop' }], configure: [{ choice: 'save' }, { choice: 'save' }], approve: [{ choice: 'stop' }] }, one);
  assert.deepEqual([left.end, stopped.merges()], ['stopped', []]);
  // 重放也只认机主本人。
  await assert.rejects(setup(t, { members: [ready('api')] }).go({ collect: [register('run-api')], approve: [{ choice: 'approve', ...agent }] }, one), /只认机主本人/);
});

test('统一设备验收绑定本阶段的提交：不行退回登记，再登记要重新验收', async t => {
  const f = setup(t, { members: [ready('api')] });
  const result = await f.go({ collect: [register('run-api'), register('run-api')], preview: [{ choice: 'installed', note: '装好了' }, { choice: 'installed', note: '装好了' }], device: [{ choice: 'no', note: '闪退' }, { choice: 'yes' }], approve: [{ choice: 'approve' }] },
    { inputs: { title: 'x', expected: 'api', devices: true } });
  assert.deepEqual([result.end, result.times('device')], ['done', 2]);
  assert.match(result.cards('device')[0].text, /github\.com\/acme\/api a{40}/);
  assert.match(result.cards('collect')[1].text, /设备验收不通过：\n闪退/);
});
});

test('登记备注、勾选项与发布时间的边界', () => {
  assert.deepEqual(parseRegistration('a\ncoda://workflow-runs/b').stages, [{ members: ['a', 'b'], after: [] }]);
  for (const [note, why] of [['', /至少一个成员/], ['a\na', /不能登记两次/], ['{', /读不出来/], ['{"stages":[]}', /非空数组/], ['coda://threads/x', /至少一个成员/], ['{"stages":[{"members":["a"]}],"protected":["x"]}', /protected 每项/],
    ['{"stages":[{"members":["a"],"after":[{"kind":"npm-published","member":"b","package":"p","version":"1"}]}]}', /after 每项/], ['{"stages":[{"members":["a"],"after":[{"kind":"github-release","member":"a","package":"p","version":"1"}]}]}', /after 每项/]]) assert.match(parseRegistration(note).error, why, note);
  const long = '一个特别特别长的合并后流程名字用来检查截断之后还能不能区分开来以及会不会超过四十个字';
  const options = cardOptions([{ name: '很长很长的项目名字到底有多长呢', ready: ready('api'), offered: [{ id: 'a', name: long }, { id: 'b', name: long }] }]);
  assert.ok(options.every(o => [...o.name].length <= 40));
  assert.notEqual(options[0].name, options[1].name);
  assert.equal(timeProblem('2026-01-01T00:20:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:05:00Z'), '');
  for (const at of ['2025-12-31T23:59:59Z', '2026-01-01T00:20:01Z', '不是时间']) assert.match(timeProblem(at, '2026-01-01T00:00:00Z', '2026-01-01T00:05:00Z'), /不在这次运行的起止/);
});
