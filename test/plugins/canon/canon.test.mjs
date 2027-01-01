// canon 的清单、流程定义、只读桥、选核验者、要不要本人批准的汇总、合并策略、GitHub 检查与目标分支命令。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { contributionProblem, manifestProblem, SCHEMAS } from '@coda-console/protocol/validate';
import { readWorkflow, workflowProblem } from '@coda-console/protocol/workflow';
import { activate, deactivate } from '../../../plugins/canon/main.mjs';
import { neverChecked, waitForChecks } from '../../../plugins/canon/scripts/github-checks.mjs';
import { ownerDecisions } from '../../../plugins/canon/scripts/owner-decisions.mjs';
import { currentPolicy, mergePolicy } from '../../../plugins/canon/scripts/policy.mjs';
import { pickReviewer } from '../../../plugins/canon/scripts/reviewer.mjs';
import { later, PLUGIN, repository, sha, world } from './engine.mjs';

const manifest = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8'));
// activate 里模式那部分要的宿主接口：只读桥的用例不看它们。
const quiet = { protocols: { register: () => ({ dispose() {} }) }, watch: async () => ({ dispose() {} }), tell: async () => {} };
const bpmn = readFileSync(join(PLUGIN, '.coda/workflows/canon.bpmn'), 'utf8');

test('清单合乎协议，没有依赖与多要的权限，开场说明不超过 200 字并写明怎么开', () => {
  assert.equal(manifestProblem(manifest, PLUGIN), null);
  assert.equal(contributionProblem(SCHEMAS['instructions.json'], manifest, 'instructions', PLUGIN), null);
  assert.deepEqual([manifest.name, manifest.id, manifest.version, manifest.engines.coda, manifest.dependencies], ['@coda-console/canon', 'canon', '5.0.0', 114, undefined]);
  assert.deepEqual([manifest.uses, manifest.optionalUses], [{ 'coda/composer@1': ['read'], 'coda/thread@1': ['read'], 'coda/workflow-run@2': ['read'] }, undefined]);
  const { instructions, configuration } = manifest.contributes;
  assert.ok([...instructions].length <= 200);
  for (const part of ['合入目标分支', ' canon ', 'confirm: true', 'message', '为什么', '做成什么样（编号，写在哪、看到什么）', '不做不动', '怎么做不写', '意图变了重新出卡', '一个意图一条', '分几次交', '另写 project']) assert.ok(instructions.includes(part), part);
  assert.doesNotMatch(JSON.stringify(manifest), /develop|deliver|试跑|多棒/);
  assert.deepEqual(Object.keys(configuration.properties), ['canon.templates', 'canon.reviewers', 'canon.targetBranch', 'canon.mergeMethod', 'canon.mergePolicy']);
  assert.deepEqual(configuration.properties['canon.reviewers'].default, {}, '核验者由用户自己配，不替他选');
  const { items } = configuration.properties['canon.mergePolicy'];
  assert.deepEqual([Object.keys(items.properties), items.required], [['until'], ['until']]);
});

test('只有 canon 一条流程，合乎方言；输入、结束输出照约定，只有本人能答的卡带空的 coda:fields，只用宿主提供的动作', async () => {
  assert.deepEqual(readdirSync(join(PLUGIN, '.coda/workflows')), ['canon.bpmn']);
  assert.equal(await workflowProblem(bpmn, 'canon'), null);
  const { root } = await readWorkflow(bpmn, 'canon'), [process] = root.rootElements.filter(e => e.$type === 'bpmn:Process');
  const values = (node, type) => (node.extensionElements?.values ?? []).filter(v => v.$type === `coda:${type}`), all = list => list.flatMap(e => [e, ...all(e.flowElements ?? [])]), nodes = all(process.flowElements);
  assert.deepEqual([process.id, process.name, values(process, 'Join').length, values(process, 'Input').map(input => input.name)], ['canon', 'Canon', 0, ['title', 'reviewer']]);
  assert.deepEqual(nodes.filter(node => node.assignee === 'user').map(node => [node.id, values(node, 'Fields').map(field => field.value)]), [['approve', ['="[]"']]]);
  assert.deepEqual(nodes.filter(node => node.$type === 'bpmn:EndEvent' && ['done', 'dropped'].includes(node.id)).map(node => [node.id, values(node, 'Output').map(output => output.name)]), [['done', ['outcome', 'result']], ['dropped', ['outcome']]]);
  assert.deepEqual([...new Set(nodes.flatMap(node => node.action ?? []))].sort(), ['fast-forward-repo', 'hook-joiners', 'run-workflows', 'session-environment-changes']);
});

test('只读桥：run 只取一次运行记录；owner-context 给这次运行自己的需求原文，是不是机主确认的只看开工来历', async t => {
  const runs = {}, requirements = {}, handlers = new Map(), reads = [];
  const listed = [{ id: 'a', spec: { project: 'p', workflow: 'pull-request', key: 'https://github.com/a/b/pull/1' }, status: { state: 'running' } }, { id: 'b', spec: { project: 'p', workflow: 'pull-request', key: 'https://github.com/a/b/pull/1' }, status: { state: 'succeeded' } }];
  await activate({
    self: { handle: (name, handler) => { handlers.set(name, handler); return { dispose: () => handlers.delete(name) }; } },
    ...quiet,
    get: async ({ kind, id }) => { reads.push(['get', kind, id]); if (runs[id] instanceof Error) throw runs[id]; return runs[id] ?? null; },
    query: async ({ id }, name) => { if (name === 'history') return { instances: [{ executionId: 'e' }], more: 1 }; if (!requirements[id]) throw new Error('读不到'); return requirements[id]; },
    list: async (kind, filter) => { assert.deepEqual([kind, filter], ['coda/workflow-run@2', { scope: 'local' }]); return listed; },
  });
  t.after(deactivate);
  // 4.2.0 起跑的 canon 还会来问，多带两个空串；名字与它用到的返回形状不能变。
  const context = input => handlers.get('owner-context')({ run: 'run', thread: 't', intent: '', delivery: '', ...input });
  const make = (spec = {}) => { runs.run = { id: 'run', local: true, spec: { project: 'p', plugin: 'canon', workflow: 'canon', message: '记录里的', ...spec }, status: { state: 'running' } }; };
  // origin.by 说的是谁提议的：记成哪个都不改结果。
  for (const by of ['agent', 'user']) {
    make({ origin: { by, session: 'b' } });
    for (const [start, confirmed] of [['user', true], ['other', false], ['', false], [undefined, false]]) assert.deepEqual(await context({ start }), { intent: { text: '记录里的', confirmed }, modeRoles: [] }, `${by}/${start}`);
  }
  requirements.run = { message: ' 五种都要 ', truncated: { message: true } };
  assert.equal((await context({})).intent.text, '五种都要\n…（需求原文过长，已截断）');
  for (const old of [{ delivery: 'd' }, { intent: 'i' }]) await assert.rejects(context(old), /这条旧运行接不下去/, '旧的交付成员与多棒：不拿自己的文字充当整单的意图');
  runs.torn = new Error('断网');
  await assert.rejects(context({ run: 'torn' }), /断网/);
  await assert.rejects(context({ run: 'none' }), /读不到运行 none/);
  await assert.rejects(context({ run: '' }), /需要 run/);

  reads.length = 0;
  assert.deepEqual(await handlers.get('run')({ run: 'run' }), { found: true, id: 'run', local: true, project: 'p', plugin: 'canon', workflow: 'canon', state: 'running', spec: runs.run.spec, status: runs.run.status });
  assert.deepEqual(await handlers.get('run')({ run: 'gone' }), { found: false });
  assert.deepEqual(reads, [['get', 'coda/workflow-run@2', 'run'], ['get', 'coda/workflow-run@2', 'gone']]);
  assert.deepEqual((await handlers.get('pull-request-runs')({ project: 'p', url: 'https://github.com/A/b/pull/1' })).runs.map(run => run.id), ['a']);
  assert.deepEqual(await handlers.get('node-history')({ run: 'run', node: 'x' }), { instances: [{ executionId: 'e' }] });
  await deactivate();
  assert.equal(handlers.size, 0);
});

test('只读桥：owner-context 带上会话链上最近一个开着 /canon 模式的角色名单', async t => {
  const composers = {}, runs = {}, handlers = {}, threads = { child: { spec: { parent: { id: 'middle' } } }, middle: { spec: { parent: { id: 'root' } } }, root: { spec: {} } };
  await activate({ ...quiet, self: { handle: (name, handler) => { handlers[name] = handler; return { dispose() {} }; } }, list: async () => [], query: async () => null,
    get: async ({ kind, id }) => { const found = ({ 'coda/thread@1': threads, 'coda/composer@1': composers }[kind] ?? runs)[id]; if (found instanceof Error) throw found; return found ?? null; } });
  t.after(deactivate);
  runs.run = { spec: { origin: { by: 'agent', session: 'child' } }, status: {} };
  const ask = input => handlers['owner-context']({ run: 'run', ...input }), composer = (...modes) => ({ spec: { modes } }), roles = agent => [{ role: 'verify', who: { agent } }];
  assert.deepEqual((await ask({})).modeRoles, []);
  composers.root = composer({ mode: 'canon/canon', values: { roles: roles('top') } });
  composers.child = composer({ mode: 'composer/ultra', values: {} });
  composers.middle = new Error('没有权限');
  assert.deepEqual((await ask({})).modeRoles, roles('top'));
  composers.middle = composer({ mode: 'canon/canon', values: { roles: roles('near') } });
  assert.deepEqual((await ask({})).modeRoles, roles('near'), '从发起会话往上，先遇到的算数');
  composers.child = composer({ mode: 'canon/canon' });
  assert.deepEqual((await ask({})).modeRoles, [], '开着但没有名单');
});

test('核验者的选择', () => {
  const reviewers = { '*': { agent: 'x' }, writer: { agent: 'y' }, 'writer|m1|high': { agent: 'z' } };
  assert.deepEqual([{ impl: 'writer', session: { model: 'm1', effort: 'high' } }, { impl: 'writer', session: { model: 'm1', effort: 'low' } }, { impl: 'other' }, { impl: 'other', picked: { agent: 'p' } }].map(input => pickReviewer({ reviewers, ...input }).agent), ['z', 'y', 'x', 'p']);
  assert.equal(pickReviewer({ impl: 'other' }), null);
  assert.equal(pickReviewer({ impl: 'writer', reviewers: { other: { agent: 'x' } } }), null, '没有适用的就是没有，不回退');
  // 依次是发起时选的、/canon 模式的角色、核验组合、角色模板第一套；几行时优先与作者不同的 Agent 或模型。
  const row = (agent, over = {}) => ({ role: 'verify', who: { agent, ...over } }), session = { agent: 'writer', model: 'm1' };
  const templates = [{ role: 'verify', who: { agent: 'unnamed' } }, { template: '甲', role: 'code', who: { agent: 'coder' } }, { template: '乙', ...row('second') }, { template: '甲', ...row('writer', { model: 'm1' }) }, { template: '甲', ...row('first') }];
  const every = { picked: { agent: 'p' }, modeRoles: [{ role: 'code', who: { agent: 'coder' } }, row('writer'), row('mode')], reviewers: { '*': { agent: 'table' } }, templates, impl: 'writer', session };
  const pick = over => pickReviewer({ ...every, ...over })?.agent;
  assert.deepEqual([pick(), pick({ picked: null }), pick({ picked: {}, modeRoles: [] }), pick({ picked: null, modeRoles: undefined, reviewers: {} })], ['p', 'mode', 'table', 'first']);
  assert.equal(pick({ picked: null, modeRoles: [{ role: 'code', who: { agent: 'coder' } }, { role: 'verify', who: {} }] }), 'table', '名单里没有可用的调研／核验就往下找');
  assert.equal(pick({ picked: null, modeRoles: [], reviewers: null, templates: [{ template: '甲', role: 'code', who: { agent: 'coder' } }, { template: '乙', ...row('second') }] }), undefined, '只看第一套模板');
  const among = (rows, over = {}) => pickReviewer({ modeRoles: rows, impl: 'writer', session, ...over });
  assert.deepEqual(among([row('writer', { model: 'm1' }), row('writer', { model: 'm2' })]), { agent: 'writer', model: 'm2' }, '同一 Agent 换个模型也行');
  assert.deepEqual(among([row('writer', { model: 'm1' }), row('writer')]), { agent: 'writer', model: 'm1' }, '都一样就用第一行');
  assert.equal(among([row('writer', { model: 'm1' }), row('other')], { session: { agent: 'coda://agents/x', model: 'm1' } }).agent, 'other', '作者按实例引用记的，也认它的实现 ID');
  assert.equal(among([row('one'), row('two')], { impl: '', session: null }).agent, 'one', '不知道作者是谁就用第一行');
});

test('要不要本人批准：两种写法的理由、说不清的地方、去重保序、200 字与条数上限；核对每条子运行的提交', () => {
  const base = 'main', baseSha = sha('b'), head = sha('a'), records = {};
  const item = (id, commit, outputs = {}, over = {}) => { records[id] = { state: 'succeeded', plugin: null, commit, inputs: { base: baseSha, head }, outputs, ...over }; return { workflow: id, runId: id, state: 'succeeded', outputs }; };
  const ask = (over = {}, read = id => records[id] ?? null) => ownerDecisions({ base, baseSha, head, approval: [item('default-guard', baseSha, { approvalReason: '' })], check: [], premerge: [], ...over }, read);
  assert.deepEqual(ask(), { base: baseSha, head, items: [], unknown: [] });
  const reasons = outputs => { const { items, unknown } = ask({ approval: [item('guard', baseSha, outputs)] }); return [items, unknown.map(text => text.replace('检查 guard（运行 guard）：', ''))]; };
  for (const [outputs, items, unknown = []] of [
    [{ approvalReason: '' }, []], [{ approvalReason: '[]' }, []], [{ ownerDecisions: '[]' }, []], [{ approvalReason: '', ownerDecisions: '[]' }, []],
    [{ ownerDecisions: '' }, [], ['ownerDecisions 不是合法 JSON']], [{ approvalReason: '甲', ownerDecisions: '' }, ['甲'], ['ownerDecisions 不是合法 JSON']], [{ ownerDecisions: '{}' }, [], ['ownerDecisions 不是 JSON 字符串数组']],
    [{ approvalReason: '改了 门禁\n\u0007第二行\u202e' }, ['改了 门禁 第二行']], [{ approvalReason: '{"a":1}' }, ['{"a":1}']], [{ approvalReason: 'null' }, ['null']],
    [{ approvalReason: '["甲","乙","甲"]', ownerDecisions: '["丙","乙"]' }, ['甲', '乙', '丙']],
    [{ approvalReason: ' \n ' }, [], ['approvalReason 只有空白']], [{ approvalReason: 3 }, [], ['approvalReason 不是字符串']], [{ approvalReason: ['甲'] }, [], ['approvalReason 不是字符串']],
    [{ approvalReason: '["甲",3,""]' }, ['甲'], ['approvalReason 第 2 项不是非空文字']], [{ ownerDecisions: '一句话' }, [], ['ownerDecisions 不是合法 JSON']],
  ]) assert.deepEqual(reasons(outputs), [items, unknown], JSON.stringify(outputs));
  const [[long]] = reasons({ approvalReason: '字'.repeat(201) }), [[full]] = reasons({ approvalReason: '字'.repeat(200) });
  assert.deepEqual([[...long].length, long.endsWith('…'), full], [200, true, '字'.repeat(200)]);
  // 按 JS 字符串长度算，与各仓的检查脚本一致；切口落在代理对中间就多退一个，不留半个字。
  for (const [text, expected] of [['😀'.repeat(100), '😀'.repeat(100)], ['😀'.repeat(101), `${'😀'.repeat(99)}…`], [`a${'😀'.repeat(100)}`, `a${'😀'.repeat(99)}…`]]) {
    const [[line]] = reasons({ approvalReason: text });
    assert.deepEqual([line, line.length <= 200, line.isWellFormed()], [expected, true, true]);
  }
  const [many] = reasons({ approvalReason: JSON.stringify(Array.from({ length: 25 }, (_, i) => `第 ${i} 项`)) });
  assert.deepEqual([many.length, many.at(-1)], [20, '另有 6 项，见各检查的运行']);

  // 0 个加入者、没成功、读不到、提交不符：都是说不清；已经给出的理由照收。
  const unknown = (over, read) => ask(over, read).unknown;
  assert.match(unknown({ approval: [] })[0], /目标分支 main（b{12}）没有配置仓内加入 approval 的保护检查流程/);
  assert.match(unknown({ approval: null, approvalError: '超时\n重试过' })[0], /没有成功：超时 重试过$/);
  assert.deepEqual(unknown({ check: null, premerge: null }), ['读不到项目检查（check）的运行', '读不到合并前检查（premerge）的运行']);
  assert.match(unknown({}, () => null)[0], /读不到运行记录/);
  assert.match(unknown({}, () => { throw new Error('断网'); })[0], /读不到运行记录/);
  assert.match(unknown({ approval: [item('guard', head, { approvalReason: '' })] })[0], /不是目标分支的提交/);
  const none = { approvalReason: '' }, guard = over => unknown({ approval: [item('guard', baseSha, none, over)] });
  for (const [inputs, why] of [[{ base: baseSha, head: sha('d') }, /输入 head 不是待合并的提交/], [{ base: baseSha }, /输入 head 不是/], [{ base: sha('d'), head }, /输入 base 不是目标分支的提交/], [{ head }, /输入 base 不是/], [undefined, /输入 base 不是/]]) {
    const found = guard({ inputs });
    assert.deepEqual(found.map(text => why.test(text)), [true], JSON.stringify(inputs));
  }
  // 插件也能加入 approval：只有它们的不算有保护检查，给出的理由照收；仓里自己有一条就够。
  const others = { plugin: 'other' }, foreign = ask({ approval: [item('theirs', baseSha, { approvalReason: '插件给的' }, others)] });
  assert.deepEqual([foreign.items, foreign.unknown.length], [['插件给的'], 1]);
  assert.match(foreign.unknown[0], /没有配置仓内加入 approval/);
  assert.match(guard({ plugin: undefined })[0], /没有配置仓内加入 approval/, '说不清归谁的不当作仓里的');
  assert.deepEqual(unknown({ approval: [item('theirs', baseSha, none, others), item('guard', baseSha, none)] }), []);
  // 没声明结束输出的流程，宿主给的是 {}：approval 必须写出结论，另两批可以不写；两个键写了一个就行。
  assert.deepEqual(unknown({ approval: [item('guard', baseSha)] }), ['检查 guard（运行 guard）：缺少 approvalReason 结束输出']);
  assert.deepEqual(unknown({ approval: [item('guard', baseSha, { ownerDecisions: '[]' })], check: [item('ci', head, {}, { inputs: {} })], premerge: [item('late', head, {}, { inputs: {} })] }), []);
  assert.match(unknown({ check: [item('ci', baseSha)] })[0], /不是待合并的提交/);
  assert.match(unknown({ premerge: [item('late', head, {}, { state: 'failed' })] })[0], /没有成功结束（failed）/);
  // 三批都一样：批次与运行记录里都没有 outputs 这个对象是说不清；有对象、只是没写这两个键的 check 与 premerge 是未上报，不拦。
  for (const [key, commit] of [['approval', baseSha], ['check', head], ['premerge', head]]) for (const missing of [undefined, null, 'x', []]) {
    const lost = { ...item('lost', commit), outputs: missing };
    records.lost.outputs = missing;
    assert.deepEqual(unknown({ [key]: [lost] }), ['检查 lost（运行 lost）：缺少结束输出 outputs'], `${key}：${JSON.stringify(missing)}`);
    records.lost.outputs = key === 'approval' ? none : {};
    assert.deepEqual(unknown({ [key]: [lost] }), [], `${key}：批次没带，记录里有`);
  }
  assert.deepEqual(unknown({ check: [item('ci', head)] }, id => id === 'ci' ? null : records[id]), ['检查 ci（运行 ci）：读不到运行记录，核对不了它查的是哪个提交']);
  // 整批没有成功：成功的那几条给出的理由照收，失败的写明；一条都没发起的只说整批，不说没有配置。
  item('told', baseSha, { approvalReason: '改了门禁' }); item('broke', baseSha, {}, { state: 'failed', outputs: undefined });
  const called = ['told', 'broke'].map(id => ({ workflow: id, runId: id, state: records[id].state })), part = ask({ approval: called, approvalFailed: true, approvalError: '其中一条失败' });
  assert.deepEqual([part.items, part.unknown], [['改了门禁'], ['目标分支的保护检查（approval）没有成功：其中一条失败', '检查 broke（运行 broke）：缺少结束输出 outputs', '检查 broke（运行 broke）：运行没有成功结束（failed）']]);
  assert.deepEqual(unknown({ approval: [], approvalFailed: true }), ['目标分支的保护检查（approval）没有成功']);
  const stale = ask({ approval: [item('guard', sha('d'), { approvalReason: '改了门禁' })] });
  assert.deepEqual([stale.items, stale.unknown.length], [['改了门禁'], 1]);
  // 批次里没带结束输出的，从运行记录里读；记录里也没有就是没给理由，提交仍要对得上。
  const bare = item('guard', baseSha, { approvalReason: '记录里有' });
  delete bare.outputs;
  assert.deepEqual(ask({ approval: [bare] }).items, ['记录里有']);
});

test('合并策略：至多一行、只认 until、带时区、最长 7 天；还要本人开工', () => {
  const now = Date.parse('2026-01-01T00:00:00Z'), until = '2026-01-08T00:00:00Z';
  assert.deepEqual([undefined, null, []].map(value => mergePolicy(value, now)), [null, null, null]);
  assert.deepEqual(mergePolicy([{ until }], now), { until });
  assert.deepEqual(mergePolicy([{ until: '2026-01-01T09:00:00+08:00' }], now), { until: '2026-01-01T09:00:00+08:00' });
  for (const [value, why] of [[[{ until }, { until }], /只能有一行/], [[{ until, overrides: true }], /只有 until/], [{ until }, /只能有一行/], [[{}], /时区/], [[{ until: '2026-01-02T00:00:00' }], /时区/], [[{ until: '2026-02-30T00:00:00Z' }], /时区/],
    [[{ until: [until] }], /时区/], [[{ until: '2026-01-01T00:00:00Z' }], /到期/], [[{ until: '2026-01-08T00:00:01Z' }], /超过现在起 7 天/]]) assert.match(mergePolicy(value, now).problem, why, JSON.stringify(value));
  const before = process.env.CODA_PLUGIN_SETTINGS;
  try {
    process.env.CODA_PLUGIN_SETTINGS = JSON.stringify({ 'canon.mergePolicy': [{ until: later() }] });
    assert.ok(currentPolicy({ CODA_RUN_START: 'user' }).until);
    for (const start of [undefined, 'other', 'agent', 'schedule']) assert.match(currentPolicy({ CODA_RUN_START: start }).problem, /不是你本人开工/);
  } finally { if (before === undefined) delete process.env.CODA_PLUGIN_SETTINGS; else process.env.CODA_PLUGIN_SETTINGS = before; }
});

test('canon-target-branch：设置优先，没填问 origin 的默认分支，都没有就失败', t => {
  const w = world(t), git = repository(w), run = settings => spawnSync(process.execPath, [join(PLUGIN, 'scripts/target-branch.mjs')], { cwd: w.at('repo'), env: { ...w.env, CODA_PLUGIN_SETTINGS: settings }, encoding: 'utf8' });
  assert.equal(run('{"canon.targetBranch":" dev "}').stdout.trim(), 'dev');
  assert.equal(run('{}').stdout.trim(), 'main');
  git('remote', 'remove', 'origin');
  const lost = run('{}');
  assert.notEqual(lost.status, 0);
  assert.match(lost.stderr, /读不到仓库默认分支/);
  assert.equal(manifest.contributes.commands[0].name, 'canon-target-branch');
});

test('插件里不写任何一家 Agent 或厂商的名字，也没有发包等待、设备与真实环境验证的残留', () => {
  const files = readdirSync(PLUGIN, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => join(e.parentPath, e.name)).filter(path => !path.includes('node_modules') && !/LICENSE$/.test(path));
  assert.ok(files.length > 12);
  for (const path of files) assert.doesNotMatch(readFileSync(path, 'utf8'), /异厂|同厂|claude|codex|kimi|grok|opencode|npm-published|publish-runs|memberReady|release-auto|live-record/i, path);
});

test('提示词的占位都由脚本填', () => {
  const source = readFileSync(join(PLUGIN, 'scripts/canon-verify.mjs'), 'utf8');
  for (const [, name] of readFileSync(join(PLUGIN, 'prompts/canon-verify.md'), 'utf8').replace(/^<!--[\s\S]*?-->/, '').matchAll(/\{\{(\w+)\}\}/g)) assert.match(source, new RegExp(`\\b${name}(?::|,| })`), name);
});

test('等 GitHub 检查：确认不会有检查就零等待放行；说不准照旧等 120 秒登记，期间登记了就等它跑完；读不到不算通过', async () => {
  const run = async (lists, silent) => {
    let reads = 0, slept = 0, asked = 0;
    const list = await waitForChecks('url', { list: () => lists[Math.min(reads++, lists.length - 1)], silent: () => { asked++; return silent; }, sleep: async ms => { assert.equal(ms, 10_000); slept += ms; } });
    return [list, slept, asked];
  };
  const pass = [{ name: 'CI', bucket: 'pass' }], pending = [{ name: 'CI', bucket: 'pending' }];
  assert.deepEqual(await run([[]], true), [[], 0, 1], '没有 CI：一次都不等');
  assert.deepEqual(await run([[]], false), [[], 120_000, 1], '有工作流但一直没登记：等满窗口，只问一次');
  assert.deepEqual(await run([[], [], pending, pass], false), [pass, 30_000, 1], '有工作流、稍后才登记：等它跑完');
  assert.deepEqual(await run([pass], true), [pass, 0, 0], '已有检查就不用问');
  assert.deepEqual(await run([null, []], true), [[], 10_000, 1], '先读不到，读到没有检查时再问');
  assert.deepEqual(await run([null], true), [null, 40_000, 0], '连续 5 次读不到');
});

test('确认不会有检查：两个分支都没有相关工作流、提交上也没有检查与状态才算；有工作流或查不明白都不算', () => {
  const head = sha('a'), at = (path, ref) => `repos/acme/app/contents/${path}?ref=${ref}`, dir = '.github/workflows', none = { [`repos/acme/app/commits/${head}/status`]: '0', [`repos/acme/app/commits/${head}/check-runs`]: '0' };
  const file = name => ({ name, path: `${dir}/${name}`, type: 'file' });
  const ask = (api, url = 'https://github.com/acme/app/pull/1') => neverChecked(url, (args, env) => {
    assert.equal(env.GH_REPO, 'github.com/acme/app');
    if (args[0] === 'pr') return { status: 0, stdout: JSON.stringify({ headRefOid: head, baseRefName: 'main' }), stderr: '' };
    const found = api[args.find(arg => arg.startsWith('repos/'))];
    if (found === undefined) return { status: 1, stdout: '{}', stderr: 'gh: Not Found (HTTP 404)' };
    return found.stderr ? { status: 1, stdout: '', ...found } : { status: 0, stdout: typeof found === 'string' ? found : JSON.stringify(found), stderr: '' };
  });
  const flow = (name, text, refs = [head, 'main']) => Object.fromEntries(refs.flatMap(ref => [[at(dir, ref), [file(name)]], [at(`${dir}/${name}`, ref), text]]));
  assert.equal(ask(none), true, '没有 .github/workflows');
  assert.equal(ask({ ...none, [at(dir, head)]: [], [at(dir, 'main')]: [file('README.md')] }), true, '目录里没有工作流文件');
  assert.equal(ask({ ...none, ...flow('nightly.yml', 'on:\n  schedule:\n    - cron: 0 0 * * *\n') }), true, '只有定时的工作流');
  for (const [name, api] of Object.entries({
    '有 pull_request 工作流，检查还没登记': flow('ci.yaml', 'on: [pull_request]'),
    '有 push 工作流': flow('ci.yml', 'on:\n  push:\n'),
    '只有目标分支上新加了工作流': flow('ci.yml', 'on: pull_request_target', ['main']),
    '已有外部状态': { [`repos/acme/app/commits/${head}/status`]: '1' },
    '已有检查运行': { [`repos/acme/app/commits/${head}/check-runs`]: '2' },
    '查询出错': { [at(dir, head)]: { stderr: 'gh: Server Error (HTTP 502)' } },
    '引用不在': { [at(dir, 'main')]: { stderr: 'gh: No commit found for the ref main (HTTP 404)' } },
    '工作流内容读不到': { [at(dir, head)]: [file('ci.yml')] },
    '状态读不到': { [`repos/acme/app/commits/${head}/status`]: { stderr: 'gh: Not Found (HTTP 404)' } },
  })) assert.equal(ask({ ...none, ...api }), false, name);
  assert.equal(ask(none, '不是 PR 地址'), false);
});
