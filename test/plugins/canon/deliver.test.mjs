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
const record = (value, finishedAt = '2026-01-01T00:00:00.000Z', over = {}) => ({ found: true, id: value.runId, local: true, project: value.projectId, plugin: 'canon', workflow: 'develop', state: 'succeeded', spec: { inputs: { delivery: RUN } },
  status: { jobs: [{ job: 'ready', state: 'succeeded', finishedAt, outputs: { memberReady: JSON.stringify(value) } }] }, ...over });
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

// 两阶段：api 先发包，app 用上它，docs 不消费它。GitHub 与 npm 上的样子由用例给。
const SPEC = '@acme/api@1.2.0', OID = '1e'.repeat(20), START = '2026-03-01T00:00:00Z', END = '2026-03-01T00:05:00Z', FRESH = '2099-01-01T00:00:00Z';
const VIEW = `${SPEC} time dist.integrity --json`, flow = (over = {}) => ({ headSha: OID, status: 'completed', conclusion: 'success', workflowName: 'Publish', name: 'Publish', startedAt: START, createdAt: START, updatedAt: END, ...over });
const onNpm = (time = '2026-03-01T00:06:00Z') => JSON.stringify({ time: { created: START, '1.2.0': time }, 'dist.integrity': 'sha512-ok' });
const after = (dependents, over = {}) => ({ kind: 'npm-published', member: 'run-api', package: '@acme/api', version: '1.2.0', ...dependents && { dependents }, ...over });
const staged = (dependents, ...later) => JSON.stringify({ stages: [{ members: ['run-api'], after: [after(dependents)] }, ...later.length ? [{ members: later }] : []] });
const publish = (f, { npm = { [VIEW]: onNpm() }, runs = { 99: flow() } } = {}) => f.w.change(now => { Object.assign(now, { npm, actions: runs }); });
// app 换了一条新运行交新版本，仍是同一个 PR。
const renew = (f, id, head, finishedAt = FRESH) => { f.put(ready('app', { runId: id, head }), finishedAt); f.board.value = snapshot(...f.board.value.members.slice(1).map(m => m.mount === 'app' ? { ...m, head } : m)); };
const wide = { inputs: { title: '跨仓需求', expected: 'api app docs' } };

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
    bad(() => f.put(api, undefined, { state: 'running' }), /run-api 还没有过门禁并成功结束（running）/),
    bad(() => f.put(api, undefined, { status: { jobs: [] } }), /没有 memberReady v1/),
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

test('依赖发布自动核验通过、后续阶段都已登记：不出登记卡与发布卡，直接进下一阶段；没点名依赖的成员不作废', async t => {
  const f = setup(t, { policy: true, members: [ready('api'), ready('app'), ready('docs')] });
  publish(f);
  const result = await f.go({ collect: [register(staged(undefined, 'run-app', 'run-docs'), clear)] }, { ...wide, replay: ['release-auto'] });
  assert.deepEqual([result.end, f.merges(), result.times('collect'), result.times('release'), result.times('approve'), result.times('release-auto')], ['done', ['api', 'app', 'docs'], 1, 0, 0, 1], '落盘后重跑也走原出口');
  const { stages, guards } = f.w.artifact('deliver');
  assert.deepEqual(stages[0].receipts.map(({ at, ...receipt }) => receipt), [{ member: 'run-api', package: '@acme/api', version: '1.2.0', integrity: 'sha512-ok', sourceRun: '99' }]);
  assert.deepEqual(guards, {});
});

test('只作废 dependents 点名的成员：它换新运行、新提交、门禁晚于回执才收，同一阶段的文档仓原样登记', async t => {
  const f = setup(t, { members: [ready('api'), ready('app'), ready('docs')] });
  publish(f);
  const again = (id, head, finishedAt) => () => { renew(f, id, head, finishedAt); return register(`${id}\nrun-docs`); };
  const result = await f.go({ collect: [register(staged(['coda://workflow-runs/run-app'], 'run-app', 'run-docs')), register('run-app\nrun-docs'), again('run-app-2', sha('a')), again('run-app-3', sha('c'), '2020-01-01T00:00:00Z'), again('run-app-4', sha('c'))], approve: [{ choice: 'approve' }, () => {
    const { members, guards } = f.w.artifact('deliver');
    assert.deepEqual(members.map(m => [m.id, Boolean(m.merge), Boolean(m.stale)]), [['run-api', true, false], ['run-app-4', false, false], ['run-docs', false, false]], '新运行换掉旧条目');
    assert.deepEqual([Object.keys(guards), guards['p-app'].heads], [['p-app'], [sha('a')]], '按项目记，换了运行也还在');
    return { choice: 'approve' };
  }] }, { ...wide, limit: 800 });
  assert.deepEqual([result.end, f.merges(), result.times('release')], ['done', ['api', 'app', 'docs'], 0]);
  const texts = result.cards('collect').map(card => card.text);
  assert.match(texts[1], /已核实发布：@acme\/api@1\.2\.0[\s\S]*app 要更新依赖版本/);
  assert.doesNotMatch(texts[1], /docs 要更新|run-docs[^\n]*须交出新版本/);
  assert.match(texts[1], /"report":"<三节汇报>"/);
  assert.match(texts[2], /run-app 是作废的旧运行/);
  assert.match(texts[3], /run-app-2 仍是作废的旧提交/);
  assert.match(texts[4], /run-app-3 的门禁在依赖发布回执（.*）之前就完成了/);
  assert.match(result.cards('approve')[1].text, /\*\*app\*\*[\s\S]*依赖发布后更新过的新版本[\s\S]*\*\*docs\*\*/);
  assert.equal(result.cards('approve')[1].text.split('依赖发布后更新过的新版本').length, 2);
  assert.deepEqual(f.w.artifact('deliver').guards, {}, '合并后解除');
});

test('下游还没登记：预计目录里有它就回登记；确实没有别的成员了选「无待交付成员」接着往下走，不卡死', async t => {
  const rest = () => mount('app', { head: sha('9'), treeChanged: false, disposition: 'no-net-change' });
  const f = setup(t, { members: [ready('api')], mounts: [mount('api'), rest()] });
  publish(f);
  const result = await f.go({ collect: [register(staged()), () => { f.put(ready('app', { head: sha('c') }), FRESH); f.board.value = snapshot(mount('api'), mount('app', { head: sha('c') })); return register('run-app'); }], approve: [{ choice: 'approve' }, { choice: 'approve' }] });
  assert.deepEqual([result.end, f.merges()], ['done', ['api', 'app']]);
  assert.match(result.cards('collect')[1].text, /预计目录里还没登记：app/);

  for (const inputs of [{ title: 'x', expected: 'api app' }, { title: 'x', expected: '' }]) {
    const g = setup(t, { members: [ready('api')], mounts: [mount('api'), rest()] });
    publish(g);
    const scope = inputs.expected ? [] : [{ choice: 'scope', note: 'api' }];
    const none = await g.go({ collect: [...scope, register(staged()), { choice: 'none' }], approve: [{ choice: 'approve' }] }, { inputs });
    assert.deepEqual([none.end, none.verification, g.merges(), none.times('release-auto')], ['done', 'passed', ['api'], 1]);
  }
  // 还有登记了没合并的，不能这样结束；预计目录登记全了就不回登记。
  const h = setup(t, { members: [ready('api')] });
  publish(h);
  const all = await h.go({ collect: [register('run-api'), { choice: 'none' }, register(staged())], approve: [{ choice: 'stop' }, { choice: 'approve' }] }, { inputs: { title: 'x', expected: 'api' } });
  assert.match(all.cards('collect')[2].text, /还有没交付的改动（api），不能按没有成员结束/);
  assert.deepEqual([all.end, all.times('collect')], ['done', 3]);
});

test('自动核验会等：运行没登记、还在跑、npm 还没更新都接着查，好了就过；带 scope 的包默认源查不到再查公网源', async t => {
  const f = setup(t, { policy: true }), busy = { databaseId: 99, ...flow({ status: 'in_progress', conclusion: '' }) }, done = { databaseId: 99, ...flow() };
  f.w.env.RELEASE_TIMEOUT_MS = '60000';
  f.w.change(now => { now.actions = { 99: flow() }; now.lists = [null, [], [{ databaseId: 7, ...flow({ workflowName: 'CI', name: 'CI', conclusion: 'failure' }) }], [busy], [done]]; now.npm = { [`${VIEW} --registry=https://registry.npmjs.org --@acme:registry=https://registry.npmjs.org`]: onNpm() }; });
  const result = await f.go({ collect: [register(staged(undefined, 'run-app'), clear)] });
  assert.deepEqual([result.end, result.times('release'), f.w.calls().filter(call => call.args[0] === 'run' && call.args[1] === 'list').length], ['done', 0, 5]);
  assert.ok(f.w.calls().some(call => call.args[1] === 'list' && call.args.includes('--commit') && call.args.includes(OID) && call.args.includes('github.com/acme/api')));
});

// 本机 Coda 上的发布运行：publish-runs 列得到，回执核对时 run 也读得到。
const coda = (id, state = 'succeeded', over = {}) => ({ id, project: 'p-api', commit: OID, workflow: 'publish', state, startedAt: START, finishedAt: state === 'running' ? null : END, ...over });
const recordOf = run => ({ found: true, id: run.id, local: true, project: run.project, plugin: null, workflow: run.workflow, state: run.state, spec: { commit: run.commit }, status: { startedAt: run.startedAt, finishedAt: run.finishedAt } });
const onCoda = (f, lists, npm = { [VIEW]: onNpm() }) => f.w.change(now => { now.local = lists; now.npm = npm; for (const run of lists.flat()) if (run) now.runs[run.id] = recordOf(run); });

test('发布跑在本机 Coda 上也自动核验：没有 GitHub 发布运行、或它们全红时，等本机的跑完就过，不出卡', async t => {
  const auto = [register(staged(undefined, 'run-app'), clear)], red = { 98: flow({ conclusion: 'failure' }) };
  for (const [name, lists, actions, reads] of [
    ['只有本机的，已成功', [coda('pub-1')], {}, 1],
    ['GitHub 全红，本机还在跑，随后成功', [[coda('pub-1', 'running')], [coda('pub-1')]], red, 2],
    ['GitHub 全红，本机已成功', [coda('pub-0', 'failed'), coda('pub-1')], red, 1],
    ['GitHub 全红，本机先读不到', [null, [coda('pub-1')]], red, 2],
    ['本机先失败、又起了一次', [[coda('pub-0', 'failed'), coda('pub-1', 'waiting')], [coda('pub-0', 'failed'), coda('pub-1')]], {}, 2],
  ]) await t.test(name, async t => {
    const f = setup(t, { policy: true });
    f.w.env.RELEASE_TIMEOUT_MS = '60000';
    onCoda(f, lists);
    f.w.change(now => { now.actions = actions; now.runs['pub-1'] = recordOf(coda('pub-1')); });
    const result = await f.go({ collect: auto });
    assert.deepEqual([result.end, result.times('release'), f.w.artifact('deliver').stages[0].receipts[0].sourceRun], ['done', 0, 'pub-1']);
    assert.equal(f.w.calls().filter(call => call.args[1] === 'publish-runs').length, reads);
  });
  // 等也没用的立刻停：两边都查得到，且都没有还在跑或成功的。别的流程、别的提交不算。
  for (const [name, lists, actions, why] of [
    ['只有本机的，全失败', [coda('pub-1', 'failed'), coda('pub-2', 'cancelled'), coda('ci', 'running', { workflow: 'ci' }), coda('old', 'running', { commit: sha('d') })], {}, /发布运行没有成功：publish（pub-1） failed、publish（pub-2） cancelled/],
    ['两边全失败', [coda('pub-1', 'failed')], red, /没有成功：Publish（98） failure、publish（pub-1） failed/],
    ['本机的时间对不上', [coda('pub-1', 'succeeded', { startedAt: '2026-04-01T00:00:00Z', finishedAt: '2026-04-01T00:05:00Z' })], {}, /不在这次运行的起止/],
  ]) await t.test(name, async t => {
    const f = setup(t, { policy: true });
    f.w.env.RELEASE_TIMEOUT_MS = '600000';
    onCoda(f, lists);
    f.w.change(now => { now.actions = actions; });
    const result = await f.go({ collect: auto, release: [card => { assert.match(card.text, why); publish(f); return { choice: 'published', note: JSON.stringify({ ...after(), integrity: 'sha512-ok', sourceRun: '99' }) }; }] });
    assert.deepEqual([result.end, result.times('release')], ['done', 1]);
  });
});

test('两个包先后核实：下游的门禁时间门槛按它点名的那几份回执里最晚的算，不看回执的排列', async t => {
  const f = setup(t, { members: [ready('api'), ready('app'), ready('docs')] }), LIB = '@acme/lib@2.0.0';
  Object.assign(f.w.env, { RELEASE_POLL_MS: '300', RELEASE_TIMEOUT_MS: '60000' });
  // 第一轮 @acme/api 的发布还没登记、@acme/lib 已经好了；第二轮 @acme/api 才好。@acme/lib 排在后面，它的回执却更早。
  const done = { databaseId: 99, ...flow() };
  f.w.change(now => { now.actions = { 99: flow() }; now.lists = [[], [done], [done]]; now.npm = { [VIEW]: onNpm(), [`${LIB} time dist.integrity --json`]: JSON.stringify({ time: { '2.0.0': '2026-03-01T00:06:00Z' }, 'dist.integrity': 'sha512-lib' }) }; });
  const note = JSON.stringify({ stages: [{ members: ['run-api'], after: [after(['run-app']), after(['run-docs'], { package: '@acme/lib', version: '2.0.0' })] }, { members: ['run-app', 'run-docs'] }] });
  const at = name => Date.parse(f.w.artifact('deliver').stages[0].receipts.find(r => r.package === name).at), docs = () => { f.put(ready('docs', { runId: 'run-docs-2', head: sha('d') }), new Date(at('@acme/lib') + 1).toISOString()); f.board.value = snapshot(...f.board.value.members.slice(1).map(m => m.mount === 'docs' ? { ...m, head: sha('d') } : m)); };
  const result = await f.go({ collect: [register(note),
    () => { assert.ok(at('@acme/lib') < at('@acme/api')); docs(); renew(f, 'run-app-2', sha('c'), new Date(at('@acme/api') - 1).toISOString()); return register('run-app-2\nrun-docs-2'); },
    () => { renew(f, 'run-app-3', sha('c'), new Date(at('@acme/api') + 1).toISOString()); return register('run-app-3\nrun-docs-2'); }], approve: [{ choice: 'approve' }, { choice: 'approve' }] }, { ...wide, limit: 800 });
  assert.match(result.cards('collect')[2].text, /run-app-2 的门禁在依赖发布回执（.*）之前就完成了/);
  assert.deepEqual([result.end, result.times('collect'), f.merges()], ['done', 3, ['api', 'app', 'docs']], '只点名先核实那个包的，不受后一份拖累');
});

test('自动核验写不出结果：没落盘就照常请人交回执；已经落盘的不再要回执，自己回到正确的出口', async t => {
  const answer = { choice: 'published', note: JSON.stringify({ ...after(), integrity: 'sha512-ok', sourceRun: '99' }) };
  const first = setup(t, { policy: true });
  publish(first);
  const asked = await first.go({ collect: [register(staged(undefined, 'run-app'), clear)], release: [() => { assert.deepEqual(first.w.artifact('deliver').stages[0].receipts, [], '结果没写出去就不落盘'); return answer; }] }, { unwritable: ['release-auto'] });
  assert.deepEqual([asked.end, asked.times('release')], ['done', 1]);
  // 上一次已落盘，重跑又写不出结果：走到「整理依赖发布」时已经不欠了。
  for (const [dependents, collects] of [[undefined, 1], [['run-app'], 2]]) {
    const f = setup(t, { policy: true });
    publish(f);
    const result = await f.go({ collect: [register(staged(dependents, 'run-app'), clear), () => { renew(f, 'run-app-2', sha('c')); return register('run-app-2', clear); }] }, { replay: ['release-auto'], unwritable: ['release-auto'] });
    assert.deepEqual([result.end, result.times('release-ask'), result.times('release'), result.times('collect'), f.merges()], ['done', 1, 0, collects, ['api', 'app']]);
  }
});

test('自动核验没过才出「等依赖发布」卡并写明原因：发布运行都失败、时间对不上立刻停，超时才停的写明在等什么', async t => {
  for (const [name, state, why] of [
    ['都失败', { runs: { 98: flow({ conclusion: 'failure' }), 99: flow({ conclusion: 'cancelled' }), 7: flow({ workflowName: 'CI', name: 'CI' }) } }, /发布运行没有成功：.*Publish（98） failure、Publish（99） cancelled/],
    ['拿旧版本冒充', { npm: { [VIEW]: onNpm('2026-02-01T00:00:00Z') } }, /不在这次运行的起止/],
    ['没有发布运行', { runs: {} }, /等了 \d+ 分钟仍没核实：@acme\/api@1\.2\.0：合并提交 1e+[1e]* 上还没有发布运行/],
    ['npm 查不到', { npm: {} }, /npm 上还查不到发布时间或 integrity/],
  ]) await t.test(name, async t => {
    const f = setup(t, { policy: true }), hopeless = ['都失败', '拿旧版本冒充'].includes(name);
    if (hopeless) f.w.env.RELEASE_TIMEOUT_MS = '600000';
    publish(f, state);
    const result = await f.go({ collect: [register(staged(undefined, 'run-app'), clear)], release: [card => { assert.match(card.text, why); publish(f); return { choice: 'published', note: JSON.stringify({ ...after(), integrity: 'sha512-ok', sourceRun: '99' }) }; }] });
    assert.deepEqual([result.end, result.times('release'), result.times('collect')], ['done', 1, 1], '手动回执也不株连没点名的成员');
  });
  // 这一步自己出错（这里是 GitHub 给了读不懂的一项）也落到同一张卡，不会卡住。
  const f = setup(t, { policy: true });
  publish(f);
  f.w.change(now => { now.lists = [[null]]; });
  const broken = await f.go({ collect: [register(staged(undefined, 'run-app'), clear)], release: [card => { assert.match(card.text, /没有通过：这一步出错/); return { choice: 'published', note: JSON.stringify({ ...after(), integrity: 'sha512-ok', sourceRun: '99' }) }; }] });
  assert.deepEqual([broken.end, broken.times('release')], ['done', 1]);
});

test('手动回执逐项核实，不对的写明原因再问；核实后同样只作废点名的成员', async t => {
  const f = setup(t), receipt = (over = {}) => JSON.stringify({ member: 'run-api', package: '@acme/api', version: '1.2.0', integrity: 'sha512-ok', sourceRun: '99', ...over });
  const releases = [
    [() => ({ choice: 'published', note: '好了' }), /每行写一个 JSON 回执/],
    [() => ({ choice: 'published', note: receipt() }), /不是 github.com\/acme\/api 在 1e+[1e]* 上成功完成的运行/],
    [() => { publish(f, { npm: {}, runs: { 99: flow({ workflowName: 'CI', name: 'CI' }) } }); return { choice: 'published', note: receipt() }; }, /不是发布流程/],
    [() => { publish(f, { npm: {} }); return { choice: 'published', note: receipt() }; }, /查不到它的发布时间/],
    [() => { publish(f, { npm: { [VIEW]: onNpm('2026-02-01T00:00:00Z') } }); return { choice: 'published', note: receipt() }; }, /不在这次运行的起止/],
    [() => { publish(f); return { choice: 'published', note: receipt({ integrity: 'sha512-bad' }) }; }, /与回执不符/],
    [() => ({ choice: 'published', note: receipt() }), null],
  ];
  const result = await f.go({ collect: [register(staged(['run-app'], 'run-app')), () => { renew(f, 'run-app-2', sha('c')); return register('run-app-2'); }], approve: [{ choice: 'approve' }, { choice: 'approve' }], release: releases.map(([answer]) => answer) }, { limit: 800 });
  assert.deepEqual([result.end, f.merges(), result.times('approve')], ['done', ['api', 'app'], 2], '每个阶段各签一次');
  releases.slice(0, -1).forEach(([, why], i) => assert.match(result.cards('release')[i + 1].text, why));
  assert.match(result.cards('approve')[0].text, /第 1\/2 阶段[\s\S]*@acme\/api@1\.2\.0[\s\S]*第 2 阶段：app/);
  assert.match(result.cards('collect')[1].text, /app 要更新依赖版本/);
});

test('合并冲突只作废这个成员：先合的保留，它由新运行换掉、沿用同一个 PR，回到原来的阶段', async t => {
  const f = setup(t, { members: [ready('api'), ready('app'), ready('docs')] }), app = ready('app');
  publish(f);
  // app 在第一阶段冲突；它换了运行之后，docs 仍被 api 的发布点名，登记没再写 after 也不丢。
  const first = JSON.stringify({ stages: [{ members: ['run-api', 'run-app'], after: [after(['run-docs'])] }, { members: ['run-docs'] }] }), second = id => JSON.stringify({ stages: [{ members: [id] }, { members: ['run-docs'] }] });
  const result = await f.go({ collect: [register(first), register('run-docs'), register(second('run-app')), () => { renew(f, 'run-app-2', sha('c')); return register(second('run-app-2')); },
    () => { f.put(ready('docs', { runId: 'run-docs-2', head: sha('d') }), FRESH); f.board.value = snapshot(mount('api'), mount('app', { head: sha('c') }), mount('docs', { head: sha('d') })); return register('run-docs-2'); }],
    approve: [() => { f.w.change(now => { now.prs[app.pr.url].mergeable = 'CONFLICTING'; }); return { choice: 'approve' }; }, () => {
      const { stages, members } = f.w.artifact('deliver');
      assert.deepEqual([stages.length, members.map(m => [m.id, stages.findIndex(stage => stage.id === m.stage)])], [2, [['run-api', 0], ['run-app-2', 0], ['run-docs', 1]]]);
      assert.deepEqual(stages[0].after.map(a => [a.member, a.dependents]), [['run-api', ['run-docs']]]);
      return { choice: 'approve' };
    }, { choice: 'approve' }] }, { ...wide, limit: 800 });
  assert.deepEqual([result.end, f.merges()], ['done', ['api', 'app', 'docs']]);
  const texts = result.cards('collect').map(card => card.text);
  assert.match(texts[1], /与签署的不符：与 main 有冲突[\s\S]*重新发起 develop（inputs 带 report，沿用原来的 PR）/);
  assert.match(texts[2], /须重新登记剩余的成员，缺 app 的新运行（原来是 run-app）/);
  assert.match(texts[3], /run-app 是作废的旧运行/);
  assert.match(texts[4], /docs 要更新依赖版本/);
  for (const card of result.asked) assert.doesNotMatch(card.text, /停在「待交付」|退回修改|确认已合并/);
});

test('发布点名的成员自己换过运行：点名跟着换，发布后照样作废它；没作废的成员也能换新运行', async t => {
  const f = setup(t);
  publish(f);
  const url = ready('api').pr.url;
  // 先在第一阶段冲突一次：api 换成 run-api-2，app 没作废也换成 run-app-2，after 用新的写。
  const note = JSON.stringify({ stages: [{ members: ['run-api-2'], after: [after(['run-app-2'], { member: 'run-api-2' })] }, { members: ['run-app-2'] }] });
  const result = await f.go({ collect: [register(staged(['run-app'], 'run-app')), () => {
    f.w.change(now => { now.prs[url].mergeable = 'MERGEABLE'; });
    f.put(ready('api', { runId: 'run-api-2', head: sha('d') }), FRESH); f.board.value = snapshot(mount('api', { head: sha('d') }), mount('app'));
    renew(f, 'run-app-2', sha('c'));
    return register(note);
  }, () => { renew(f, 'run-app-3', sha('e')); return register('run-app-3'); }],
    approve: [() => { f.w.change(now => { now.prs[url].mergeable = 'CONFLICTING'; }); return { choice: 'approve' }; }, { choice: 'approve' }, { choice: 'approve' }] }, { limit: 800 });
  assert.deepEqual([result.end, f.merges()], ['done', ['api', 'app']]);
  assert.match(result.cards('collect')[2].text, /app 要更新依赖版本/);
  // 同一轮里同一个项目、同一个 PR 仍不能登记两次。
  const g = setup(t);
  g.put(ready('app', { runId: 'run-app-2' }));
  const twice = await g.go({ collect: [register('run-api\nrun-app\nrun-app-2'), { choice: 'stop' }] });
  assert.match(twice.cards('collect')[1].text, /同一个 PR 登记了两次/);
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
  assert.deepEqual(parseRegistration(staged(undefined, 'run-app')).stages[0].after[0].dependents, []);
  assert.deepEqual(parseRegistration(staged(['coda://workflow-runs/run-app'], 'run-app')).stages[0].after[0].dependents, ['run-app']);
  for (const dependents of ['run-app', ['run-api'], ['nope'], [''], [null], null]) assert.match(parseRegistration(JSON.stringify({ stages: [{ members: ['run-api'], after: [{ ...after(), dependents }] }, { members: ['run-app'] }] })).error, /dependents 须是数组，每项都是排在后面的阶段里的成员/, JSON.stringify(dependents));
  const long = '一个特别特别长的合并后流程名字用来检查截断之后还能不能区分开来以及会不会超过四十个字';
  const options = cardOptions([{ name: '很长很长的项目名字到底有多长呢', ready: ready('api'), offered: [{ id: 'a', name: long }, { id: 'b', name: long }] }]);
  assert.ok(options.every(o => [...o.name].length <= 40));
  assert.notEqual(options[0].name, options[1].name);
  assert.equal(timeProblem('2026-01-01T00:20:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:05:00Z'), '');
  for (const at of ['2025-12-31T23:59:59Z', '2026-01-01T00:20:01Z', '不是时间']) assert.match(timeProblem(at, '2026-01-01T00:00:00Z', '2026-01-01T00:05:00Z'), /不在这次运行的起止/);
});
