// canon 的清单、流程定义、只读桥、核验结果的解析与硬过滤、合并策略、目标分支命令与开场说明。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { contributionProblem, manifestProblem, SCHEMAS } from '@coda-console/protocol/validate';
import { readWorkflow, workflowProblem } from '@coda-console/protocol/workflow';
import { activate, deactivate } from '../../../plugins/canon/main.mjs';
import { neverChecked, waitForChecks } from '../../../plugins/canon/scripts/github-checks.mjs';
import { currentPolicy, mergePolicy } from '../../../plugins/canon/scripts/policy.mjs';
import { isClean, openText, pickReviewer, readBlock, recordText, selfReported, settle, usedIds } from '../../../plugins/canon/scripts/verify-lib.mjs';
import { later, PLUGIN, repository, sha, world } from './engine.mjs';

const manifest = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8')), lock = JSON.parse(readFileSync(join(PLUGIN, 'package-lock.json'), 'utf8'));
const bpmn = name => readFileSync(join(PLUGIN, `.coda/workflows/${name}.bpmn`), 'utf8');

test('清单合乎协议，版本与锁文件一致，开场说明不超过 200 字并写明两种开工方式', () => {
  assert.equal(manifestProblem(manifest, PLUGIN), null);
  assert.equal(contributionProblem(SCHEMAS['instructions.json'], manifest, 'instructions', PLUGIN), null);
  assert.deepEqual([manifest.name, manifest.id, manifest.version, manifest.engines.coda, manifest.dependencies['@coda-console/protocol']], ['@coda-console/canon', 'canon', '1.1.0', 112, '6.107.0']);
  assert.deepEqual([lock.version, lock.packages[''].version, lock.packages['node_modules/@coda-console/protocol'].version], ['1.1.0', '1.1.0', '6.107.0']);
  const { instructions, configuration } = manifest.contributes;
  assert.ok([...instructions].length <= 200);
  for (const part of ['用户只提需求', 'report', 'confirm: true', 'message', 'deliver', 'develop', 'title', 'expected', 'delivery', 'handoffRef', 'handoffHead', 'base', 'canon-target-branch']) assert.ok(instructions.includes(part), part);
  assert.deepEqual(Object.keys(configuration.properties), ['canon.reviewers', 'canon.targetBranch', 'canon.mergeMethod', 'canon.mergePolicy']);
  const { items } = configuration.properties['canon.mergePolicy'];
  assert.deepEqual([Object.keys(items.properties), items.required], [['until'], ['until']]);
});

test('两条流程合乎方言，挂点与输入照约定；只有本人能答的卡都带空的 coda:fields', async () => {
  const expected = {
    develop: ['develop', ['title', 'delivery', 'handoffRef', 'handoffHead', 'base', 'reviewer', 'devices', 'device', 'contract', 'report', 'noProtectedChanges'], ['owner-ruling', 'device', 'configure', 'approve']],
    deliver: ['environment-develop', ['expected', 'reviewer', 'title', 'devices', 'device'], ['device', 'configure', 'approve', 'reconfirm']],
  };
  for (const [name, [hook, inputs, cards]] of Object.entries(expected)) {
    assert.equal(await workflowProblem(bpmn(name), name), null, name);
    const { root } = await readWorkflow(bpmn(name), name), [process] = root.rootElements.filter(e => e.$type === 'bpmn:Process');
    const values = (node, type) => (node.extensionElements?.values ?? []).filter(v => v.$type === `coda:${type}`), all = list => list.flatMap(e => [e, ...all(e.flowElements ?? [])]);
    assert.deepEqual([process.id, values(process, 'Join').map(join => join.hook), values(process, 'Input').map(input => input.name)], [name, [hook], inputs]);
    const owned = all(process.flowElements).filter(node => node.assignee === 'user');
    assert.deepEqual(owned.map(node => node.id).sort(), cards.toSorted());
    for (const node of owned) assert.deepEqual(values(node, 'Fields').map(field => field.value), ['="[]"'], node.id);
    const live = all(process.flowElements).find(node => node.id === 'live');
    assert.deepEqual(values(live, 'Choice').map(({ id, name, note }) => [id, name, note]), [['passed', '通过', 'required'], ['unverified', '没验到（写明原因）', 'required'], ['failed', '有问题', 'required']]);
  }
});

test('只读桥：owner-context 沿父会话找根，防环、至多 16 层；需求取原文并写明截断；读不到不报错', async t => {
  const threads = {}, runs = {}, requirements = {}, handlers = new Map(), reads = [];
  await activate({
    self: { handle: (name, handler) => { handlers.set(name, handler); return { dispose: () => handlers.delete(name) }; } },
    get: async ({ kind, id }) => { reads.push(id); const found = (kind === 'coda/thread@1' ? threads : runs)[id]; if (found instanceof Error) throw found; return found ?? null; },
    query: async ({ id }, name) => { if (name === 'history') return { instances: [{ executionId: 'e' }], more: 1 }; if (!requirements[id]) throw new Error('读不到'); return requirements[id]; },
    list: async (kind, filter) => { assert.deepEqual([kind, filter], ['coda/workflow-run@1', { scope: 'local' }]); return listed; },
  });
  let listed = [{ id: 'a', spec: { project: 'p', workflow: 'pull-request', key: 'https://github.com/a/b/pull/1' }, status: { state: 'running' } }, { id: 'b', spec: { project: 'p', workflow: 'pull-request', key: 'https://github.com/a/b/pull/1' }, status: { state: 'succeeded' } }];
  t.after(deactivate);
  const context = input => handlers.get('owner-context')(input);
  threads.child = { spec: { parent: { kind: 'coda/thread@1', id: 'middle' } } };
  threads.middle = { spec: { parentThreadId: 'handed' } };
  threads.handed = { spec: { handoffSource: 'root' } };
  threads.root = { spec: {} };
  requirements.run = { message: ' 五种都要 ' };
  requirements.delivery = { message: '整个环境的需求', truncated: { message: true } };
  assert.deepEqual(await context({ thread: 'child', run: 'run', delivery: 'delivery' }), { rootThreadId: 'root', rootThreadRef: 'coda://threads/root', requirement: '五种都要', deliveryRequirement: '整个环境的需求\n…（需求原文过长，已截断）', deliveryGoal: '' });
  // 交付开工时没写需求、在「写需求」卡补的整单目标单独给，不冒充机主发起时的原文；jobs 是数组或对象都认，取最新的「准备交付」。
  requirements.blank = { message: '' };
  const jobs = [{ job: 'init', outputs: { goal: '旧的' } }, { job: 'ready', outputs: {} }, { job: 'init', outputs: { title: '跨仓', goal: ' 接口兼容旧客户端 ' } }];
  for (const [shape, expected] of [[jobs, '接口兼容旧客户端'], [{ init: jobs[2] }, '接口兼容旧客户端'], [[{ job: 'init' }], ''], [undefined, '']]) {
    runs.blank = { id: 'blank', local: true, spec: {}, status: { state: 'running', jobs: shape } };
    const { deliveryRequirement, deliveryGoal, requirement } = await context({ thread: 'child', run: 'run', delivery: 'blank' });
    assert.deepEqual([requirement, deliveryRequirement, deliveryGoal], ['五种都要', '', expected]);
  }
  runs.blank = new Error('没有权限');
  assert.equal((await context({ thread: 'child', run: 'run', delivery: 'blank' })).deliveryGoal, '');
  threads.root.spec.parent = { id: 'child' };
  assert.equal((await context({ thread: 'child', run: 'run' })).rootThreadId, 'root', '成环停在最后一个没见过的');
  for (let i = 0; i < 30; i++) threads[`t${i}`] = { spec: { parent: { id: `t${i + 1}` } } };
  reads.length = 0;
  assert.equal((await context({ thread: 't0', run: 'run' })).rootThreadId, 't15');
  assert.equal(reads.length, 16);
  threads.lost = new Error('没有权限');
  assert.deepEqual(await context({ thread: 'lost', run: 'none' }), { rootThreadId: null, rootThreadRef: null, requirement: '', deliveryRequirement: '', deliveryGoal: '' });
  assert.equal((await context({ run: 'run' })).rootThreadId, null, '定时等没有会话的运行');
  await assert.rejects(context({ thread: 'child' }), /需要 run/);

  runs.run = { id: 'run', local: true, spec: { project: 'p', plugin: 'canon', workflow: 'develop' }, status: { state: 'running' } };
  assert.deepEqual(await handlers.get('run')({ run: 'run' }), { found: true, id: 'run', local: true, project: 'p', plugin: 'canon', workflow: 'develop', state: 'running', spec: runs.run.spec, status: runs.run.status, requirement: requirements.run });
  assert.deepEqual(await handlers.get('run')({ run: 'gone' }), { found: false });
  assert.deepEqual((await handlers.get('pull-request-runs')({ project: 'p', url: 'https://github.com/A/b/pull/1' })).runs.map(run => run.id), ['a']);
  // 合并提交上的本机运行：只要这个项目、这个提交的本机记录；提交记在 spec 或输出里都算，不替脚本挑是不是发布流程。
  const commit = sha('1'), row = (id, over = {}, spec = {}, status = {}) => ({ id, local: true, ...over, spec: { project: 'p', workflow: 'publish', commit, ...spec }, status: { state: 'succeeded', startedAt: 's', finishedAt: 'f', ...status } });
  listed = [row('one'), row('two', {}, { commit: undefined }, { state: 'running', finishedAt: undefined, outputs: { commit } }), row('copy', { local: false }), row('other', {}, { project: 'q' }), row('old', {}, { commit: sha('2') }), row('none', {}, { commit: undefined })];
  assert.deepEqual(await handlers.get('publish-runs')({ project: 'p', commit }), { runs: [{ id: 'one', workflow: 'publish', state: 'succeeded', startedAt: 's', finishedAt: 'f' }, { id: 'two', workflow: 'publish', state: 'running', startedAt: 's', finishedAt: null }] });
  await assert.rejects(handlers.get('publish-runs')({ project: 'p' }), /需要 project 与 commit/);
  assert.deepEqual(await handlers.get('node-history')({ run: 'run', node: 'x' }), { instances: [{ executionId: 'e' }] });
  await deactivate();
  assert.equal(handlers.size, 0);
});

const block = value => `正文\n\`\`\`canon-verify\n${JSON.stringify(value)}\n\`\`\`\n`;
const found = (over = {}) => ({ mainPath: { status: 'verified', summary: '跑通了' }, wordDeviations: [], counterexamples: [], recordOnly: [], ...over });
const counter = { title: '丢数据', location: 'a.js:1', trigger: '断网重连', consequence: '草稿没了', baseline: 'base 上还在' };

test('核验结果：取最后一个代码块，逐项报格式错误；缺触发、后果、基线任何一样都降级为只留档', () => {
  assert.equal(readBlock(`${block({ bad: 1 })}${block(found())}`).errors.length, 0);
  assert.match(readBlock('没有').errors[0], /没有 canon-verify 代码块/);
  assert.match(readBlock('```canon-verify\n{\n```').errors[0], /不是合法的 JSON/);
  assert.deepEqual(readBlock(block({ mainPath: {}, wordDeviations: [{ expectedCount: -1 }], counterexamples: [{}], recordOnly: null })).errors.length, 7);
  for (const key of ['trigger', 'consequence', 'baseline']) for (const value of [undefined, '', '  ']) {
    const { counterexamples, recordOnly } = settle(readBlock(block(found({ counterexamples: [{ ...counter, [key]: value }, counter] }))).value);
    assert.deepEqual([counterexamples.map(c => c.id), recordOnly.length], [['C1'], 1], key);
    assert.match(recordOnly[0].note, new RegExp(`缺少 ${key}`));
  }
  const settled = settle(found({ counterexamples: [counter], recordOnly: [{ title: '</details> 注入', note: 'x' }] }));
  assert.doesNotMatch(openText(settled), /注入/, '只留档的不进给主 Agent 的文字');
  assert.equal(recordText(settled.recordOnly).match(/<\/details>/g).length, 1, '核验者写的标签不能提前结束折叠块');
});

test('窄复核：上次没解的逐条判，漏判按格式错误；编号不重复，机主放行过的不再算；干净只认核验过的提交', () => {
  const first = settle(found({ wordDeviations: [{ quote: '五种', detail: '漏了' }], counterexamples: [counter, { ...counter, title: '第二个' }] }));
  const earlier = [...first.wordDeviations, ...first.counterexamples];
  assert.deepEqual(earlier.map(item => item.id), ['W1', 'C1', 'C2']);
  assert.match(readBlock(block(found({ resolutions: [{ id: 'W1', status: 'resolved', evidence: '有了' }, { id: 'C1', status: 'maybe', evidence: 'x' }] })), earlier).errors.join(), /C1[\s\S]*C2/);
  const second = settle(found({ counterexamples: [{ ...counter, title: '新的' }], resolutions: [{ id: 'W1', status: 'resolved', evidence: '有了' }, { id: 'C1', status: 'resolved', evidence: '好了' }, { id: 'C2', status: 'open', evidence: '还在' }] }), first);
  assert.deepEqual([second.wordDeviations, second.counterexamples.map(c => [c.id, c.title])], [[], [['C2', '第二个'], ['C3', '新的']]]);
  // 没判 resolved 的留着；列出来的每一条都算新的，撞了旧编号也不会被丢掉。
  const waived = { ...first, wordDeviations: [], waived: first.wordDeviations };
  const third = settle(found({ wordDeviations: [{ id: 'W1', quote: '保留旧数据', detail: '清空了' }], counterexamples: [{ ...counter, id: 'C1', title: '又一个' }], resolutions: [{ id: 'C1', status: 'resolved', evidence: '好了' }] }), waived);
  assert.deepEqual([third.wordDeviations.map(w => [w.id, w.quote]), third.waived.map(w => w.id), third.counterexamples.map(c => [c.id, c.title])], [[['W2', '保留旧数据']], ['W1'], [['C2', '第二个'], ['C3', '又一个']]]);
  const verify = { head: 'a', wordDeviations: [], counterexamples: [] };
  assert.deepEqual([isClean({ verify, head: 'a' }), isClean({ verify, head: 'b' }), isClean({ verify: null, head: 'a' }), isClean({ verify: { ...verify, counterexamples: [counter] }, head: 'a' })], [true, false, false, false]);
});

test('新条目不能用以前的编号：没解的、放行过的、已经解决的都算占用，同一数组里也不能重复', () => {
  const previous = { wordDeviations: [], counterexamples: [{ id: 'C2' }], waived: [{ id: 'W1' }], numbered: { W: 2, C: 2 } };
  assert.deepEqual(usedIds(null), []);
  assert.deepEqual(usedIds(previous).sort(), ['C1', 'C2', 'W1', 'W2']);
  assert.deepEqual(usedIds({ wordDeviations: [], counterexamples: [], waived: [{ id: 'W1' }] }), ['W1'], '没有计数时按条目算');
  const word = id => ({ id, quote: '保留旧数据', detail: '清空了' }), resolutions = [{ id: 'C2', status: 'resolved', evidence: '好了' }];
  const errors = (over, earlier = previous.counterexamples, reserved = usedIds(previous)) => readBlock(block(found({ resolutions, ...over })), earlier, reserved).errors;
  for (const id of ['W1', 'W2', ' W1 ', 'C1']) assert.match(errors({ wordDeviations: [word(id)] }).join(), /wordDeviations\[0\]\.id 的编号 \w+ 已经被以前的条目占用/, id);
  for (const id of ['C1', 'C2']) assert.match(errors({ counterexamples: [{ ...counter, id }] }).join(), /counterexamples\[0\]\.id 的编号 C\d 已经被以前的条目占用/, id);
  assert.match(errors({ counterexamples: [{ ...counter, id: 'C2' }] }, previous.counterexamples, undefined).join(), /C2 已经被以前的条目占用/, '两个参数时没解的也算占用');
  assert.match(errors({ wordDeviations: [word('W3'), word('W3')] }).join(), /wordDeviations\[1\]\.id 的编号 W3 在这个数组里重复了/);
  assert.deepEqual(errors({ wordDeviations: [word('W3'), word(''), word(undefined)], counterexamples: [{ ...counter, id: 'C3' }] }), []);
  assert.deepEqual(readBlock(block(found({ wordDeviations: [word('W1')] }))).errors, [], '首次核验没有占用的编号');
});

test('自报一节的读取与核验者的选择', () => {
  assert.equal(selfReported('### 做了什么\nx\n### 自报未做与未验\n- 没验 iPad\n#### 细节\n更多\n'), '- 没验 iPad\n#### 细节\n更多');
  for (const report of ['', '### 自报未做与未验\n\n### 别的\nx', undefined]) assert.equal(selfReported(report), '');
  const reviewers = { '*': { agent: 'x' }, codex: { agent: 'y' }, 'codex|gpt|high': { agent: 'z' } };
  assert.deepEqual([{ impl: 'codex', session: { model: 'gpt', effort: 'high' } }, { impl: 'codex', session: { model: 'gpt', effort: 'low' } }, { impl: 'kimi' }, { impl: 'kimi', picked: { agent: 'p' } }].map(input => pickReviewer({ reviewers, ...input }).agent), ['z', 'y', 'x', 'p']);
  assert.equal(pickReviewer({ impl: 'kimi' }), null);
  for (const [author, reviewer] of Object.entries(manifest.contributes.configuration.properties['canon.reviewers'].default)) assert.notEqual(author, reviewer.agent, '默认都是异厂');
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
    for (const start of [undefined, 'agent', 'schedule']) assert.match(currentPolicy({ CODA_RUN_START: start }).problem, /不是你本人开工/);
  } finally { if (before === undefined) delete process.env.CODA_PLUGIN_SETTINGS; else process.env.CODA_PLUGIN_SETTINGS = before; }
});

test('canon-target-branch：设置优先，没填问 origin 的默认分支，都没有就失败', t => {
  const w = world(t), { git } = repository(w), run = settings => spawnSync(process.execPath, [join(PLUGIN, 'scripts/target-branch.mjs')], { cwd: w.at('repo'), env: { ...w.env, CODA_PLUGIN_SETTINGS: settings }, encoding: 'utf8' });
  assert.equal(run('{"canon.targetBranch":" dev "}').stdout.trim(), 'dev');
  assert.equal(run('{}').stdout.trim(), 'main');
  git('remote', 'remove', 'origin');
  const lost = run('{}');
  assert.notEqual(lost.status, 0);
  assert.match(lost.stderr, /读不到仓库默认分支/);
  assert.equal(manifest.contributes.commands[0].name, 'canon-target-branch');
});

test('脚本不引入宿主没有的东西：流程只用宿主提供的动作，提示词的占位都由脚本填', () => {
  const actions = [...`${bpmn('develop')}${bpmn('deliver')}`.matchAll(/coda:action="([^"]+)"/g)].map(([, action]) => action);
  assert.deepEqual([...new Set(actions)].sort(), ['fast-forward-repo', 'hold-group', 'hook-joiners', 'run-workflows', 'session-environment-changes', 'tell-session']);
  const source = readFileSync(join(PLUGIN, 'scripts/verify.mjs'), 'utf8');
  for (const file of ['verify', 'scope-full', 'scope-narrow']) for (const [, name] of readFileSync(join(PLUGIN, `prompts/${file}.md`), 'utf8').replace(/^<!--[\s\S]*?-->/, '').matchAll(/\{\{(\w+)\}\}/g)) assert.match(source, new RegExp(`\\b${name}(?::|,| })`), name);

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
