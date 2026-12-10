// 需求运行（plugins/composer/.coda/workflows/develop.bpmn、scripts/develop.mjs）：临时 Git 仓库、假的 gh，
// 网关条件用与引擎同版本的 FEEL 求值；脚本输出先照引擎把 "true"/"false" 变成布尔值。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { fieldsProblem, readWorkflow } from '@coda-console/protocol/workflow';
import { evaluate } from 'feelin';
import { vendorOf } from '../../../plugins/composer/scripts/lead-review.mjs';
import { fakeCoda, instance } from '../../helpers/agent-instances.mjs';
import { evaluateTyped, typedOutputs } from './feel.mjs';
import { checkLocalSync } from '../../helpers/local-sync.mjs';

const script = fileURLToPath(new URL('../../../plugins/composer/scripts/develop.mjs', import.meta.url));
const workflow = readFileSync(new URL('../../../plugins/composer/.coda/workflows/develop.bpmn', import.meta.url), 'utf8');
const manifest = JSON.parse(readFileSync(new URL('../../../plugins/composer/package.json', import.meta.url), 'utf8'));
const PR = 'https://github.com/example/fixture/pull/1';
// coda self 回答的运行记录：这条需求运行本身，和本机进行中的需求交付。
const RUNS = { 'run-1': { local: true, project: 'p1', plugin: 'composer', workflow: 'develop', state: 'running' },
  'deliver-1': { local: true, project: 'p1', plugin: 'composer', workflow: 'deliver', state: 'waiting' } };
// 目标分支 main 上的 PR 已在 example/fixture 开着，head 是需求分支。
const owned = { url: PR, number: 1, headRefName: 'req/run-1', baseRefName: 'main', isCrossRepository: false, headRepositoryOwner: { login: 'example' }, headRepository: { name: 'fixture' } };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'composer-develop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, 'work'), origin = join(root, 'origin.git'), bin = join(root, 'bin'), artifacts = join(root, 'artifacts');
  for (const path of [work, bin, artifacts]) mkdirSync(path);
  fakeCoda(bin);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CODA_ARTIFACTS: artifacts, RUNNER_TEMP: root,
    GITHUB_RUN_ID: 'run-1', GITHUB_OUTPUT: join(root, 'outputs'), CODA_THREAD_ID: 'thread-1', TITLE: '输入框', GOAL: '输入框可以输入', BASE: '',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false', GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '/dev/null',
    FIXTURE: root, CODA_RUNS: JSON.stringify(RUNS), GH_CONFIG_DIR: join(root, 'gh-config') };
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: work, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  writeFileSync(join(work, 'base'), 'base');
  git('add', 'base'); git('commit', '-qm', 'base');
  git('init', '--bare', '-q', origin); git('remote', 'add', 'origin', origin); git('push', '-q', 'origin', 'main');
  const gh = join(bin, 'gh');
  writeFileSync(gh, `#!${process.execPath}\n` + String.raw`
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2), root = process.env.FIXTURE;
const calls = JSON.parse(readFileSync(join(root, 'gh-calls'), 'utf8'));
const body = args.includes('--body-file') ? readFileSync(args[args.indexOf('--body-file') + 1], 'utf8') : null;
calls.push({ args, body, thread: process.env.CODA_THREAD_ID ?? null, config: process.env.GH_CONFIG_DIR ?? null }); writeFileSync(join(root, 'gh-calls'), JSON.stringify(calls));
const state = () => JSON.parse(readFileSync(join(process.env.CODA_ARTIFACTS, 'develop.json'), 'utf8'));
if (process.env.GH_VIEW_FAIL && args[1] === 'view') { console.error('HTTP 502: Bad Gateway'); process.exit(1); }
if (args[0] === 'repo') console.log('main');
else if (args[1] === 'list') console.log(process.env.GH_LIST || (process.env.OPEN_PR ? JSON.stringify([${JSON.stringify(owned)}]) : '[]'));
else if (args[1] === 'create') console.log('${PR}');
else if (args[1] === 'merge') { if (process.env.MERGE_EXIT) { process.stderr.write(process.env.MERGE_STDERR || ''); process.exit(Number(process.env.MERGE_EXIT)); } }
else if (args[1] === 'view' && args.includes('--jq')) console.log('f'.repeat(40));
else if (args[1] === 'view') {
  const remote = ref => require('node:child_process').execFileSync('git', ['ls-remote', 'origin', ref], { encoding: 'utf8' }).split('\t')[0];
  const s = state(), env = process.env;
  console.log(JSON.stringify({ state: env.PR_STATE || 'OPEN', mergeable: env.PR_MERGEABLE || 'MERGEABLE', mergeCommit: { oid: env.PR_MERGE_OID ?? 'f'.repeat(40) },
    number: Number(env.PR_NUMBER || 1), url: env.PR_URL || '${PR}', baseRefName: env.PR_BASE_NAME || s.base, baseRefOid: env.PR_BASE || remote(s.base),
    headRefOid: env.PR_HEAD || remote(s.branch), statusCheckRollup: [{}] }));
  process.exit(Number(env.CHECKS_QUERY_EXIT || 0));
}
else if (args[1] === 'checks') {
  // 检查等待期间 PR 的提交被推走（CHECKS_PUSH 是要推到需求分支的提交）。
  if (process.env.CHECKS_PUSH) require('node:child_process').execFileSync('git', ['push', '-q', 'origin', process.env.CHECKS_PUSH + ':refs/heads/' + state().branch]);
  process.stdout.write(process.env.CHECKS_STDOUT || 'checks passed\n');
  process.stderr.write(process.env.CHECKS_STDERR || '');
  process.exit(Number(process.env.CHECKS_EXIT || 0));
}
`);
  chmodSync(gh, 0o755);
  writeFileSync(join(root, 'gh-calls'), '[]');
  writeFileSync(join(root, 'coda-calls'), '');
  // git：系统的，只有 origin 的地址是 ORIGIN_URL（GitHub 上的仓库；推送照样去临时的那个）。
  writeFileSync(join(bin, 'git'), `#!${process.execPath}\n` + String.raw`
const { existsSync } = require('node:fs'), args = process.argv.slice(2);
if (args.join(' ') === 'remote get-url origin') { console.log(process.env.ORIGIN_URL || 'https://github.com/example/fixture.git'); process.exit(0); }
const real = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'].find(path => existsSync(path));
process.exit(require('node:child_process').spawnSync(real, args, { stdio: 'inherit' }).status ?? 1);
`);
  chmodSync(join(bin, 'git'), 0o755);
  // 执行者：开新会话时从 --commit 建工作树；advance 是别人先推进需求分支的提交，merge 是要合并进来的远端分支（留着冲突，由 file 写好解决），
  // noCommit 时不提交。回答就是 answer。exit 是做完、给出回复后的退出码（失败但会话还在）；lost 时接回会话（--continue）直接失败、不给回复。
  const agent = join(bin, 'coda-agent');
  writeFileSync(agent, `#!${process.execPath}\n` + String.raw`
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const args = process.argv.slice(2), root = process.env.FIXTURE;
const value = key => args[args.indexOf(key) + 1];
const task = JSON.parse(readFileSync(join(root, 'agent-task'), 'utf8'));
const calls = JSON.parse(readFileSync(join(root, 'agent-calls'), 'utf8'));
calls.push({ args, prompt: readFileSync(value('--prompt-file'), 'utf8') }); writeFileSync(join(root, 'agent-calls'), JSON.stringify(calls));
const continued = args.includes('--continue');
if (continued && task.lost) process.exit(1);
const session = continued ? value('--continue') : 'worker-' + calls.length, cwd = join(root, session);
const git = (...params) => execFileSync('git', params, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
if (!continued) execFileSync('git', ['worktree', 'add', '-q', '--detach', cwd, value('--commit')], { stdio: 'pipe' });
if (task.advance) git('push', '-q', 'origin', task.advance + ':refs/heads/req/run-1');
if (task.merge) { git('fetch', '-q', 'origin', task.merge); spawnSync('git', ['merge', '--no-commit', 'FETCH_HEAD'], { cwd }); }
if (!task.noCommit) { writeFileSync(join(cwd, task.file), task.text ?? task.answer); git('add', '-A'); git('commit', '-qm', task.subject ?? 'fix'); }
console.log(JSON.stringify({ session, branch: null, head: git('rev-parse', 'HEAD'), answer: task.answer }));
process.exit(task.exit ?? 0);
`);
  chmodSync(agent, 0o755);
  writeFileSync(join(root, 'agent-calls'), '[]');
  const state = () => JSON.parse(readFileSync(join(artifacts, 'develop.json'), 'utf8'));
  const calls = () => JSON.parse(readFileSync(join(root, 'gh-calls'), 'utf8'));
  const asked = () => readFileSync(join(root, 'coda-calls'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const run = (action, extra = {}, expected = 0) => {
    writeFileSync(env.GITHUB_OUTPUT, '');
    const result = spawnSync(process.execPath, [script, action], { cwd: work, env: { ...env, ...extra }, encoding: 'utf8' });
    assert.equal(result.status, expected, result.stderr);
    const outputs = Object.fromEntries([...readFileSync(env.GITHUB_OUTPUT, 'utf8').matchAll(/(\w+)<<([^\n]+)\n([\s\S]*?)\n\2\n/g)].map(([, key, , value]) => [key, value]));
    return { ...result, outputs };
  };
  const remote = ref => git('ls-remote', 'origin', ref).split('\t')[0];
  // 一个块合进了需求分支：在需求分支上另提交一个；message 照块（piece）合入的提交写，带 Coda-Piece: <运行 ID>。
  const land = (file, text, message = `块 ${file}`) => {
    git('fetch', '-q', 'origin', state().branch); git('switch', '-q', '--detach', 'FETCH_HEAD');
    writeFileSync(join(work, file), text); git('add', file); git('commit', '-qm', message); git('push', '-q', 'origin', `HEAD:refs/heads/${state().branch}`);
    return git('rev-parse', 'HEAD');
  };
  const answer = (action, name, choice, note, extra = {}) => run(action, { [name]: JSON.stringify({ choice, note }), ...extra }).outputs;
  const progress = (choice, note) => { const { feedback, route } = answer('progress', 'PROGRESS', choice, note); return { feedback, route }; };
  // 「派一块」「跟上目标分支」的答复：全部输出（派块的标量）。fixer 是开工填没填执行者。
  const dispatch = (choice, note, fixer = true) => answer('progress', 'PROGRESS', choice, note, { FIXER: String(fixer) });
  const reason = () => run('resume').outputs.reason;
  // 目标分支前进：在 main 上另提交一个。
  const advanceMain = (file, text) => {
    git('fetch', '-q', 'origin', 'main'); git('switch', '-q', '--detach', 'FETCH_HEAD');
    writeFileSync(join(work, file), text); git('add', file); git('commit', '-qm', `main ${file}`); git('push', '-q', 'origin', 'HEAD:refs/heads/main');
    return git('rev-parse', 'HEAD');
  };
  const task = value => writeFileSync(join(root, 'agent-task'), JSON.stringify(value));
  const agentCalls = () => JSON.parse(readFileSync(join(root, 'agent-calls'), 'utf8'));
  return { root, work, origin, env, git, run, state, calls, asked, remote, land, answer, progress, dispatch, reason, advanceMain, task, agentCalls };
}

async function definition(source = workflow) {
  const { root, problem } = await readWorkflow(source, 'develop'); assert.ok(!problem, problem);
  const process = root.rootElements.find(e => e.$type === 'bpmn:Process');
  const subs = process.flowElements.filter(e => e.$type === 'bpmn:SubProcess');
  const elements = [...process.flowElements, ...subs.flatMap(s => s.flowElements)];
  const nodes = Object.fromEntries(elements.map(e => [e.id, e]));
  const values = node => node.extensionElements?.values ?? [];
  const params = id => Object.fromEntries(values(nodes[id]).map(v => [v.name, v.value]));
  const route = (id, context) => {
    const node = nodes[id], flows = elements.filter(e => e.sourceRef === node);
    return (flows.find(e => e.conditionExpression && evaluateTyped(e.conditionExpression.body.trim().slice(1), context)) ?? node.default).targetRef.id;
  };
  const next = id => elements.find(e => e.$type === 'bpmn:SequenceFlow' && e.sourceRef === nodes[id]).targetRef.id;
  return { process, elements, nodes, values, params, route, next };
}

test('建需求分支：从目标分支最新提交建 req/<运行 ID> 并推送；远端已有同名需求分支时沿用，从头重跑不失败', t => {
  const f = fixture(t);
  const created = f.run('branch').outputs;
  assert.deepEqual(created, { title: '输入框', goal: '输入框可以输入', base: 'main', branch: 'req/run-1' });
  assert.equal(f.remote('req/run-1'), f.remote('main'));
  const landed = f.land('one', 'first piece');
  f.git('switch', '-q', 'main');
  writeFileSync(join(f.work, 'later'), 'later'); f.git('add', 'later'); f.git('commit', '-qm', 'main moved'); f.git('push', '-q', 'origin', 'main');
  assert.equal(f.run('branch').outputs.branch, 'req/run-1');
  assert.equal(f.remote('req/run-1'), landed, '沿用已有需求分支，不重建、不丢已合进去的块');
  f.run('branch', { BASE: 'main', GITHUB_RUN_ID: 'run-2' });
  assert.equal(f.remote('req/run-2'), f.remote('main'));
  assert.equal(f.calls().filter(c => c.args[0] === 'repo').length, 2, '有 base 不查默认分支');
});

test('用户开启时主 Agent 写的需求：第一行需求名，其后是目标与完成标准，缺一样回到同一张卡', t => {
  const f = fixture(t);
  const brief = note => f.run('brief', { BRIEF: JSON.stringify({ choice: 'start', note }) }).outputs;
  assert.deepEqual(brief('输入框\n\n## 目标\n能输入\n\n## 完成标准\n- 能输入'), { feedback: '', route: 'req', title: '输入框', goal: '## 目标\n能输入\n\n## 完成标准\n- 能输入' });
  for (const note of ['只有需求名', '', '  \n  ']) {
    const written = brief(note);
    assert.equal(written.route, 'brief');
    assert.match(written.feedback, /第一行写需求名，空一行后写目标与完成标准/);
  }
});

test('需求进行中：提交验收与暂停必须写备注，缺了回到同一张卡且保留回来的原因；放弃直接结束', t => {
  const f = fixture(t); f.run('branch');
  assert.equal(f.reason(), '', '第一次进来没有原因');
  f.run('check-failed', { STEP: '合并前检查' });
  for (const [choice, text] of [['submit', '提交验收必须在备注中写给用户的改动汇报。'], ['pause', '暂停必须在备注中写为什么暂停、等什么。']]) {
    for (const note of [undefined, '', '  ']) assert.deepEqual(f.progress(choice, note), { feedback: text, route: 'progress' });
  }
  assert.match(f.reason(), /合并前检查未通过/, '没写全备注不清掉回来的原因');
  assert.deepEqual(f.progress('submit', '做了什么\n- 能输入\n需要你知道：无'), { feedback: '', route: 'submit' });
  assert.equal(f.state().report, '做了什么\n- 能输入\n需要你知道：无');
  assert.equal(f.reason(), '');
  assert.deepEqual(f.progress('pause', '等后端先上线'), { feedback: '', route: 'pause' });
  assert.deepEqual(f.progress('abandon'), { feedback: '', route: 'abandon' });
  assert.equal(f.state().report, '做了什么\n- 能输入\n需要你知道：无', '暂停、放弃不动汇报');
});

test('需求已暂停：用户选继续带着原因回到进行中，选放弃结束', t => {
  const f = fixture(t); f.run('branch');
  assert.deepEqual(f.answer('paused', 'PAUSED', 'continue'), { route: 'continue' });
  assert.equal(f.reason(), '用户在「需求已暂停」选了继续。');
  assert.deepEqual(f.answer('paused', 'PAUSED', 'continue', '后端已经上线了'), { route: 'continue' });
  assert.equal(f.reason(), '用户在「需求已暂停」选了继续。\n用户的话：\n后端已经上线了');
  assert.deepEqual(f.answer('paused', 'PAUSED', 'abandon'), { route: 'abandon' });
});

// 派块的参数照引擎读：答复的输出先把 "true"/"false" 变成布尔值，再读 callActivity 上的 FEEL（参数保留表达式的类型）。
const pieceInputs = async (outputs, inputs) => {
  const { params } = await definition();
  return Object.fromEntries(Object.entries(params('piece')).map(([name, value]) => [name, evaluate(value.slice(1), { inputs: { leadDirectReview: false, ...inputs }, req: { branch: 'req/run-1', base: 'main' }, 'progress-result': typedOutputs(outputs) }).value]));
};
// review-commit 的输出交给「记下整体评审结果」：发现按 level 分级。
const reviewed = (findings, extra = {}) => ({ DECISION: findings.some(f => f.level === 'must') ? 'REQUEST_CHANGES' : findings.length ? 'COMMENT' : 'APPROVE',
  FINDINGS: JSON.stringify(findings.map(f => ({ kind: 'correctness', location: '', detail: '', ...f }))), LINE: findings.some(f => f.level === 'must') ? '评审要求修改' : '评审通过', REPORT: '评审原文', ...extra });
const KICKOFF = { executor: { agent: instance('codex'), model: 'gpt-6.1-sol', options: { 'service-tier': 'priority' } }, executor2: { agent: instance('claude-sdk') }, reviewer: { agent: instance('kimi'), effort: 'high' }, overallReviewer: { agent: instance('grok') } };

test('派一块：第一行标题、其后任务书，人选默认取开工单的执行者、备用执行者与评审者（整体评审者不评块）', async t => {
  const f = fixture(t); f.run('branch');
  f.run('check-failed', { STEP: '项目检查' });
  const outputs = f.dispatch('piece', '修好登录跳转\n\n## 背景\n登录后停在空白页\n\n## 验收\n- 跳到首页');
  assert.deepEqual([outputs.route, outputs.feedback, outputs.title, outputs.task, outputs.sync], ['piece', '', '修好登录跳转', '## 背景\n登录后停在空白页\n\n## 验收\n- 跳到首页', 'false']);
  assert.equal(f.reason(), '', '派出去了，回来的原因已处理');
  assert.deepEqual(await pieceInputs(outputs, KICKOFF), { branch: 'req/run-1', base: 'main', title: '修好登录跳转', task: '## 背景\n登录后停在空白页\n\n## 验收\n- 跳到首页', sync: false,
    executor: KICKOFF.executor, executor2: KICKOFF.executor2, reviewer: KICKOFF.reviewer, leadDirectReview: false });
});

test('派一块：备注最前面换人的行覆盖开工值，「无」表示这一块不用，没写的照旧；开工值渲染出的行原样能读回', async t => {
  const f = fixture(t); f.run('branch');
  const note = `- 执行者：${instance('opencode')}，模型 big-1，强度 max，模式 build\n评审者: 无\n\n补测试\n给登录跳转补回归测试`;
  const outputs = f.dispatch('piece', note);
  assert.deepEqual([outputs.route, outputs.title, outputs.task], ['piece', '补测试', '给登录跳转补回归测试']);
  assert.deepEqual(await pieceInputs(outputs, KICKOFF), { branch: 'req/run-1', base: 'main', title: '补测试', task: '给登录跳转补回归测试', sync: false,
    executor: { agent: instance('opencode'), model: 'big-1', effort: 'max', mode: 'build' }, executor2: KICKOFF.executor2, reviewer: null, leadDirectReview: false });
  // 开工值在「需求进行中」里写成同样的行：抄过来就是同一组人选（其他选项不在行里）。
  const { nodes } = await definition(), doc = nodes.progress.documentation[0].text;
  const rendered = doc.replace(/{{([\s\S]*?)}}/g, (_, e) => { const v = evaluate(e, { inputs: { ...KICKOFF, delivery: '', devices: false }, req: {}, resume: { reason: '' } }).value; return v ?? ''; });
  const lines = rendered.split('\n').filter(l => /^- (执行者|评审者)：/.test(l)).slice(0, 2);
  const back = await pieceInputs(f.dispatch('piece', `${lines.join('\n')}\n标题\n任务`), { executor: null, executor2: null, reviewer: null });
  assert.deepEqual([back.executor, back.reviewer], [{ agent: instance('codex'), model: 'gpt-6.1-sol' }, { agent: instance('kimi'), effort: 'high' }]);
  // 人选只有执行者、备用执行者、评审者三行：「第二评审者」不是换人的行，不派。
  assert.equal(f.dispatch('piece', '第二评审者：cursor\n标题\n任务').title, '第二评审者：cursor', '不认第二评审者');
});

test('派一块：换人的行冒号后写 Agent 实例引用（本机的、借来的一样），各角色只输出引用与模型、强度、模式，不再有目标', async t => {
  const f = fixture(t); f.run('branch');
  const [local, borrowed] = [instance('codex'), instance('claude-sdk', true)];
  const outputs = f.dispatch('piece', `- 执行者：${local}，模型 big-1\n备用执行者：${borrowed}\n评审者: ${instance('kimi', true)}，模式 plan\n标题\n任务`);
  assert.deepEqual([outputs.route, outputs.executor, outputs.executorModel, outputs.executor2, outputs.reviewer, outputs.reviewerMode], ['piece', local, 'big-1', borrowed, instance('kimi', true), 'plan']);
  assert.ok(!Object.keys(outputs).some(name => /AgentTarget/.test(name)), Object.keys(outputs).join(' '));
  assert.deepEqual(await pieceInputs(outputs, KICKOFF), { branch: 'req/run-1', base: 'main', title: '标题', task: '任务', sync: false,
    executor: { agent: local, model: 'big-1' }, executor2: { agent: borrowed }, reviewer: { agent: instance('kimi', true), mode: 'plan' }, leadDirectReview: false });
  for (const [note, why] of [
    [`执行者：${local}，目标 ${borrowed}\n标题\n任务`, `「执行者」那一行的「目标 ${borrowed}」看不懂：实例引用之后只认「模型 …」「强度 …」「模式 …」`],
    ['执行者：codex\n标题\n任务', '「执行者」那一行冒号后要先写 Agent 实例引用（coda://agents/<UUID>'],
    [`执行者：${local}?model=big-1\n标题\n任务`, '「执行者」那一行冒号后要先写 Agent 实例引用'],
  ]) {
    const refused = f.dispatch('piece', note);
    assert.equal(refused.route, 'progress', note);
    assert.ok(refused.feedback.includes(why), refused.feedback);
  }
});

test('派块的写法解析不了、开工没填执行者备注也没写：不派，带着原因回到需求进行中，回来的原因保留', t => {
  const f = fixture(t); f.run('branch');
  f.run('check-failed', { STEP: '合并前检查' });
  for (const [choice, note, fixer, why] of [
    ['piece', '', true, '第一行写这一块的标题，其后写任务书'],
    ['piece', '只有标题', true, '第一行写这一块的标题，其后写任务书'],
    [`piece`, `执行者：${instance('codex')}\n`, true, '第一行写这一块的标题，其后写任务书'],
    ['piece', `执行者：${instance('codex')}，温度 0.3\n标题\n任务`, true, '「执行者」那一行的「温度 0.3」看不懂'],
    ['piece', `执行者：${instance('codex')}，模型 a，模型 b\n标题\n任务`, true, '「执行者」那一行的「模型 b」看不懂'],
    ['piece', '执行者：无\n标题\n任务', true, '「执行者」那一行冒号后要先写 Agent 实例引用'],
    ['piece', '评审者：Codex Big\n标题\n任务', true, '「评审者」那一行冒号后要先写 Agent 实例引用'],
    ['piece', `评审者：${instance('kimi')}\n- 评审者：无\n标题\n任务`, true, '「评审者」写了两次'],
    ['piece', '标题\n任务', false, '开工没填执行者'],
    ['sync', '', false, '开工没填执行者'],
  ]) {
    const outputs = f.dispatch(choice, note, fixer);
    assert.equal(outputs.route, 'progress', note);
    assert.ok(outputs.feedback.includes(why) && outputs.feedback.endsWith('这一块没有派出去。'), `${note}：${outputs.feedback}`);
    assert.equal(outputs.title, '', '不派');
  }
  assert.match(f.reason(), /合并前检查未通过/, '写法不对不清掉回来的原因');
  // 开工没填执行者时，备注里写了就能派。
  assert.equal(f.dispatch('piece', `执行者：${instance('codex')}\n标题\n任务`, false).route, 'piece');
});

test('跟上目标分支：派 sync=true 的块，标题与任务固定，备注写了附在后面，最前面换人的行照样认', async t => {
  const f = fixture(t); f.run('branch');
  const plain = f.dispatch('sync');
  assert.deepEqual([plain.route, plain.feedback, plain.title, plain.sync], ['piece', '', '跟上 main', 'true']);
  assert.match(plain.task, /^把目标分支 main 最新的提交合并进需求分支 req\/run-1，让需求分支跟上它：解冲突，数据库迁移等版本号和目标分支撞号时顺延需求分支这边的/);
  const inputs = await pieceInputs(plain, KICKOFF);
  assert.deepEqual([inputs.sync, inputs.executor, inputs.reviewer], [true, KICKOFF.executor, KICKOFF.reviewer]);
  const noted = f.dispatch('sync', `执行者：${instance('claude-sdk')}\n注意 migrations 目录`);
  assert.equal(noted.task, `${plain.task}\n\n注意 migrations 目录`);
  assert.deepEqual((await pieceInputs(noted, KICKOFF)).executor, { agent: instance('claude-sdk') });
});

test('块结束回到需求进行中：合进了写上提交和块的运行；没正常结束（失败、取消、主 Agent 在块里放弃）带着原因、要先核实合入状态，需求运行不失败', t => {
  const f = fixture(t); f.run('branch');
  f.run('piece-landed', { TITLE: '修好登录跳转', COMMIT: 'c'.repeat(40), PIECE_RUN: 'piece-7' });
  const landed = f.reason();
  for (const part of ['块「修好登录跳转」已合进需求分支 req/run-1', `提交 ${'c'.repeat(40)}`, 'coda://workflow-runs/piece-7']) assert.ok(landed.includes(part), part);
  assert.equal(landed, `块「修好登录跳转」已合进需求分支 req/run-1：提交 ${'c'.repeat(40)}，运行 coda://workflow-runs/piece-7。`);
  f.run('piece-landed', { TITLE: '修好登录跳转', COMMIT: 'c'.repeat(40), PIECE_RUN: 'piece-7', BY: 'agent', PIECE_OVERRIDDEN: 'false', PIECE_OPEN: '[]', PIECE_RETURNS: '1' });
  assert.equal(f.reason(), landed, '评审通过合入：写法不变');
  assert.deepEqual(f.state().pieceResults['piece-7'], { commit: 'c'.repeat(40), title: '修好登录跳转', overridden: false, reason: '', open: [], returns: 1 });
  // 带着未关闭的必须修合入（主 Agent 写了放行理由）：记下，并提醒会写进汇总与批准卡、不会自动合并。
  const open = [{ id: '#1', level: 'must', kind: 'correctness', title: '漏了失败路径', location: 'one:1', detail: '失败时没有退出码', status: 'open' }];
  f.run('piece-landed', { TITLE: '修好登录跳转', COMMIT: 'c'.repeat(40), PIECE_RUN: 'piece-7', BY: 'agent', PIECE_OVERRIDDEN: 'true',
    PIECE_REASON: ' 只影响少见路径 ', PIECE_OPEN: JSON.stringify(open), PIECE_RETURNS: '4' });
  assert.equal(f.reason(), `${landed}\n这一块带着 1 条未关闭的必须修合入（你写的放行理由：只影响少见路径）：会写进最终汇总与合并批准卡，不会自动合并，由用户最终确认；填了整体评审者的不会因为只合进这一块而跳过整体评审。`);
  assert.deepEqual(f.state().pieceResults['piece-7'], { commit: 'c'.repeat(40), title: '修好登录跳转', overridden: true, reason: '只影响少见路径',
    open: [{ id: '#1', level: 'must', title: '漏了失败路径', location: 'one:1', detail: '失败时没有退出码' }], returns: 4 });
  f.dispatch('piece', '下一块\n任务');
  assert.equal(f.reason(), '', '下一块派出去就清掉');
  // 块已推进需求分支、随后删临时分支失败（piece.test.mjs「删临时分支失败」）：块失败，但不能说没合进、需求分支没动。
  f.land('next', 'next', '下一块\n\nCoda-Piece: piece-8');
  f.run('piece-failed', { TITLE: '下一块' });
  const lost = f.reason();
  for (const part of ['块「下一块」没有正常结束', '你在块里选了放弃', '可能已经合进需求分支 req/run-1', '合入状态待核实', 'Coda-Piece: <块运行 ID>', 'coda://workflow-runs/run-1', '「块」调用的块运行', '确认没合进才重新派这一块'])
    assert.ok(lost.includes(part), part);
  assert.doesNotMatch(lost, /需求分支没动|没有合进需求分支/);
});

test('提交验收开需求分支进目标分支的 PR：不带会话开，正文是汇报、从需求分支历史读的块与改动区域；再提交更新同一个 PR', t => {
  const f = fixture(t); f.run('branch');
  const first = f.land('one', 'first', '修 `items[0]` 越界，见 <https://example.com>\n\nCoda-Piece: piece-9');
  const head = f.land('two', 'second', '补齐状态\n\nCoda-Piece: piece-12');
  // 两块都正常结束、交回了合入回执（没回执的块在汇总里另有注明，见「没收到块正常合入回执」一条）。
  for (const [run, commit] of [['piece-9', first], ['piece-12', head]]) f.run('piece-landed', { TITLE: run, COMMIT: commit, PIECE_RUN: run, BY: 'agent', PIECE_OVERRIDDEN: 'false', PIECE_OPEN: '[]', PIECE_RETURNS: '0' });
  f.progress('submit', '汇报');
  const opened = f.run('pr').outputs;
  // 紧凑 Markdown：短提交号是行内代码并链到块的运行，标题原样跟在链接后面（行内代码、网址不转义，不会截断链接），改动统计是一行 ### 标题。
  const summary = `汇报\n\n### 块\n- [\`${first.slice(0, 12)}\`](coda://workflow-runs/piece-9) 修 \`items[0]\` 越界，见 <https://example.com>\n- [\`${head.slice(0, 12)}\`](coda://workflow-runs/piece-12) 补齐状态\n\n### 改动 · 2 个文件 \`+2 -0\`\n- 根目录：2 个文件 \`+2 -0\``;
  assert.deepEqual(opened, { route: 'pass', checked: 'false', url: PR, head, base: f.remote('main'), branch: 'req/run-1', summary,
    task: '需求：输入框\n\n目标与完成标准：\n输入框可以输入\n\n主 Agent 的汇报：\n汇报' });
  assert.ok(!f.calls().some(c => c.args[1] === 'list' && c.args.includes('merged')), '块不开 PR，不从 GitHub 找');
  const created = f.calls().filter(c => c.args[1] === 'create');
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].args.slice(0, 10), ['pr', 'create', '-R', 'example/fixture', '--base', 'main', '--head', 'req/run-1', '--title', '输入框']);
  assert.equal(created[0].thread, null, '不带会话开 PR，PR 观察不会因此启动 PR 生命流程');
  assert.ok(f.calls().filter(c => c.args[0] === 'pr').every(c => c.thread === null && c.config === join(f.root, 'gh-config')), '动 PR 的 gh 都不带会话，GH_CONFIG_DIR 照旧');
  assert.equal(created[0].body, summary);
  // 从头重跑后运行暂存没了 PR：从 GitHub 找到开着的那个，只更新。
  const third = f.land('three', 'third');
  f.progress('submit', '新汇报');
  const updated = f.run('pr', { OPEN_PR: PR }).outputs;
  assert.equal(updated.url, PR);
  assert.equal(f.calls().filter(c => c.args[1] === 'create').length, 1);
  const edit = f.calls().find(c => c.args[1] === 'edit');
  assert.deepEqual(edit.args.slice(0, 3), ['pr', 'edit', PR]);
  assert.ok(edit.body.startsWith(`新汇报\n\n### 块\n- [\`${first.slice(0, 12)}\`](coda://workflow-runs/piece-9) 修 \`items[0]\` 越界，见 <https://example.com>\n- [\`${head.slice(0, 12)}\`](coda://workflow-runs/piece-12) 补齐状态\n- \`${third.slice(0, 12)}\` 块 three\n\n### 改动 · 3 个文件 \`+3 -0\``), edit.body);
  assert.deepEqual(f.calls().find(c => c.args[1] === 'list' && c.args.includes('open')).args,
    ['pr', 'list', '-R', 'example/fixture', '--head', 'req/run-1', '--base', 'main', '--state', 'open', '--json', 'headRefName,baseRefName,isCrossRepository,headRepositoryOwner,headRepository,url,number']);
});

test('块列表也列出在合并提交第二父链上的块：跟上目标分支的块开工后别的块先合入，它把需求分支合进自己再快进', t => {
  const f = fixture(t); f.run('branch');
  const start = f.remote('req/run-1');
  const other = f.land('b', 'b', '补齐状态\n\nCoda-Piece: piece-b');
  f.run('piece-landed', { TITLE: '补齐状态', COMMIT: other, PIECE_RUN: 'piece-b', BY: 'agent', PIECE_OVERRIDDEN: 'false', PIECE_OPEN: '[]', PIECE_RETURNS: '0' });
  const main = f.advanceMain('m', 'm');
  // 跟上目标分支的块：从开工时的需求分支 head 合并目标分支，再把已前进的需求分支合进来，快进进需求分支。
  f.git('switch', '-q', '--detach', start); f.git('merge', '-q', '--no-ff', '--no-edit', main);
  const synced = f.git('rev-parse', 'HEAD');
  f.git('merge', '-q', '--no-edit', other); f.git('push', '-q', 'origin', 'HEAD:refs/heads/req/run-1');
  const head = f.git('rev-parse', 'HEAD');
  assert.deepEqual(parents(f, head), [synced, other], '别的块在第二父链上');
  f.progress('submit', '汇报');
  const summary = f.run('pr').outputs.summary;
  const list = summary.split('\n\n')[1].split('\n').slice(1);
  assert.ok(list.includes(`- [\`${other.slice(0, 12)}\`](coda://workflow-runs/piece-b) 补齐状态`), summary);
  assert.deepEqual(list.filter(line => !line.includes('piece-b')).map(line => line.slice(3, 15)), [synced.slice(0, 12), head.slice(0, 12)], 'first-parent 上没带标记的照列');
});

test('项目检查按需求分支 head 复用：同一 head 通过过就不再跑，需求分支动了就再跑', async t => {
  const { route } = await definition();
  const f = fixture(t); f.run('branch'); f.land('one', 'first'); f.progress('submit', '汇报');
  assert.equal(route('reuse-checks', { pr: f.run('pr').outputs }), 'checks');
  f.run('checks-passed', { RUNS: JSON.stringify([{ workflow: 'test', state: 'succeeded', runId: 'c1' }]) });
  assert.equal(route('reuse-checks', { pr: f.run('pr').outputs }), 'overall-plan');
  assert.equal(f.run('overall-plan', { REVIEWER: 'true' }).outputs.evidence, '项目检查：\ntest: succeeded coda://workflow-runs/c1', '整体评审时项目检查已有结论，交给评审者');
  f.land('two', 'second');
  assert.equal(route('reuse-checks', { pr: f.run('pr').outputs }), 'checks');
});

test('收尾的失败与「暂不合并」都带着原因回到需求进行中', t => {
  const f = fixture(t); f.run('branch'); f.land('one', 'first'); f.progress('submit', '汇报'); f.run('pr');
  const head = f.state().head;
  for (const step of ['项目检查', '合并前检查', 'GitHub 检查']) {
    f.run('check-failed', { STEP: step });
    const text = f.reason();
    for (const part of [`${step}未通过`, head, 'coda://workflow-runs/run-1', 'workflow_status', '派一块修好后再提交验收']) assert.ok(text.includes(part), part);
  }
  for (const [action, name, choice, note, route, expected] of [
    ['preview', 'PREVIEW', 'progress', '先合入最新 main', 'progress', '安装预览版需处理：\n先合入最新 main'],
    ['device', 'DEVICE', 'no', '按钮没有响应', 'progress', '设备验收不通过：\n按钮没有响应'],
    ['delivery', 'DELIVERY_RESULT', 'revise', '需求验收：按钮没有响应', 'progress', '所属需求退回修改：\n需求验收：按钮没有响应'],
    ['approval', 'APPROVAL', 'stop', '这周先不上', 'stop', '用户选了暂不合并：\n这周先不上'],
  ]) {
    f.progress('submit', '汇报');
    assert.equal(f.answer(action, name, choice, note).route, route, action);
    assert.equal(f.reason(), expected, action);
  }
  f.progress('submit', '汇报');
  assert.equal(f.run('device', { DEVICE: JSON.stringify({ choice: 'no', note: '', attachments: ['/uploads/a/shot.png'] }) }).outputs.route, 'progress', '只附截图也算附言');
  assert.equal(f.reason(), '设备验收不通过：\n附件：\n- /uploads/a/shot.png');
  // 用户的卡不要求附言：没写备注、也没附截图照样流转，反馈干净（没有空行，没有悬空的冒号）。
  for (const note of [undefined, '', '  \n ']) {
    f.progress('submit', '汇报');
    const device = f.run('device', { DEVICE: JSON.stringify({ choice: 'no', note }) }).outputs;
    assert.deepEqual([device.route, device.feedback], ['progress', ''], '设备验收不行');
    assert.equal(f.reason(), '设备验收不通过。');
    f.progress('submit', '汇报');
    assert.equal(f.answer('approval', 'APPROVAL', 'stop', note).route, 'stop');
    assert.equal(f.reason(), '用户选了暂不合并。');
  }
  assert.equal(f.answer('device', 'DEVICE', 'yes').route, 'passed');
  f.progress('submit', '汇报');
  f.run('overall-reviewed', reviewed([{ level: 'must', title: '登录后停在空白页', location: 'app.mjs:3' }]));
  assert.deepEqual(f.answer('review', 'REVIEW', 'progress', '先修登录'), { feedback: '', route: 'progress' });
  assert.equal(f.reason(), `整体评审后主 Agent 选了回到进行中。\n先修登录\n整体评审的结论：\n评审要求修改\n必须修 1 条：\n- 登录后停在空白页（app.mjs:3）\n小问题 0 条，原有问题 0 条。\n评审原文：${join(f.env.CODA_ARTIFACTS, 'overall-review-1.md')}`);
  f.progress('submit', '汇报');
  // 还有未关闭的必须修时继续验收是带问题放行：没写理由留在原卡；写了才继续，不回到进行中。
  assert.deepEqual(f.answer('review', 'REVIEW', 'continue').route, 'review');
  assert.deepEqual(f.answer('review', 'REVIEW', 'continue', '只在旧浏览器出现，先放行'), { feedback: '', route: 'continue' });
  assert.equal(f.reason(), '', '继续验收不回去');
  // 主 Agent 的卡缺必填意见时留在原卡，不回到进行中（用户的设备验收、批准卡不要求附言，见上）。
  for (const [action, name, choice, route, text] of [['preview', 'PREVIEW', 'progress', 'preview', /回到进行中必须/], ['delivery', 'DELIVERY_RESULT', 'revise', 'delivery', /退回修改必须/]]) {
    const result = f.answer(action, name, choice, '  ');
    assert.equal(result.route, route); assert.match(result.feedback, text);
    assert.equal(f.reason(), '');
  }
  for (const [action, name, choice, route] of [['preview', 'PREVIEW', 'installed', 'device'], ['device', 'DEVICE', 'yes', 'passed'], ['delivery', 'DELIVERY_RESULT', 'acknowledge-merged', 'acknowledge']]) {
    // 没开受管泳道：合一的设备验收卡没有字段，和原来一样。
    assert.deepEqual(f.answer(action, name, choice), { feedback: '', route, ...action === 'preview' && { fields: '[]' } }, action);
  }
});

test('合并：用合并提交进目标分支（--merge），冲突带着原因回到进行中，重跑不再合并', t => {
  const f = fixture(t); f.run('branch'); f.land('one', 'first'); f.progress('submit', '汇报'); f.run('pr');
  f.git('switch', '--detach');
  assert.deepEqual(f.run('merge').outputs, { route: 'merged', commit: 'f'.repeat(40), branch: 'main', repo: 'github.com/example/fixture' });
  assert.deepEqual(f.calls().find(c => c.args[1] === 'merge').args,
    ['pr', 'merge', PR, '--repo', 'github.com/example/fixture', '--merge', '--match-head-commit', f.state().head, '--delete-branch']);
  assert.deepEqual(f.run('merge', { PR_STATE: 'MERGED' }).outputs, { route: 'merged', commit: 'f'.repeat(40), branch: 'main', repo: 'github.com/example/fixture' });
  assert.equal(f.calls().filter(c => c.args[1] === 'merge').length, 1, '重跑不再合并');
  assert.match(f.run('merge', { PR_STATE: 'MERGED', PR_HEAD: 'a'.repeat(40) }, 1).stderr, /已合并，但与要合并的不符[\s\S]*提交 a{40}/);
  assert.match(f.run('merge', { PR_STATE: 'CLOSED' }, 1).stderr, /已关闭但未合并/);

  assert.deepEqual(f.run('merge', { MERGE_EXIT: '1', PR_MERGEABLE: 'CONFLICTING' }).outputs, { route: 'conflict' });
  const text = f.reason();
  for (const part of ['合并冲突', '目标分支 main', '选「跟上目标分支」派一块', '再提交验收', '重新跑检查、批准合并及合并后的流程']) assert.ok(text.includes(part), part);
  for (const [mergeable, stderr] of [['UNKNOWN', 'network unavailable'], ['MERGEABLE', 'HTTP 403: Forbidden']]) {
    const result = f.run('merge', { MERGE_EXIT: '7', MERGE_STDERR: stderr, PR_MERGEABLE: mergeable }, 7);
    assert.equal(result.stderr, stderr);
    assert.deepEqual(result.outputs, {});
  }
});

// 提交验收到项目检查有了结论：答复「提交验收」（options 是勾选项），跟上目标分支，开或更新 PR，记下通过的检查。
// prEnv 照正式流程给「开 PR」的环境变量（develop.bpmn 的 pr 步骤传 DELIVERY：交付成员换了提交就作废这一版的门禁与整体评审）。
const submitTo = (f, options = {}, prEnv = {}) => {
  f.run('progress', { PROGRESS: JSON.stringify({ choice: 'submit', note: '汇报', options }) });
  f.run('sync-base', { FIXER: 'true' });
  const pr = f.run('pr', prEnv).outputs;
  if (pr.checked !== 'true') f.run('checks-passed', { RUNS: JSON.stringify([{ workflow: 'test', state: 'succeeded', runId: 'c1' }]) });
  return pr;
};

test('整体评审评不评：填了整体评审者、不是只合进了一块且它评成过（跟上目标分支的块、流程直推的不算）、这次运行还没评过才评；勾「重新整体评审」再评一次', t => {
  const f = fixture(t); f.run('branch');
  const plan = (reviewer = true) => f.run('overall-plan', { REVIEWER: String(reviewer) }).outputs;
  f.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
  f.run('piece-landed', { TITLE: '块一', COMMIT: 'c'.repeat(40), PIECE_RUN: 'piece-1', REVIEWED: 'true' });
  // 跟上目标分支的块是执行者的合并提交，不带 Coda-Piece；提交验收时流程直接推的合并提交同样不算。
  const main = f.advanceMain('m', 'main');
  f.git('fetch', '-q', 'origin', 'req/run-1'); f.git('switch', '-q', '--detach', 'FETCH_HEAD'); f.git('merge', '-q', '--no-ff', '--no-edit', main);
  f.git('push', '-q', 'origin', 'HEAD:refs/heads/req/run-1');
  f.advanceMain('n', 'main again');
  submitTo(f);
  assert.equal(f.state().pushed.length, 1, '提交验收时流程又推了一个合并提交');
  assert.deepEqual(plan(), { route: 'pass', review: 'false', evidence: '项目检查：\ntest: succeeded coda://workflow-runs/c1' }, '只有一块且它评成过：跳过');
  f.land('two', 'second', '块二\n\nCoda-Piece: piece-2');
  f.run('piece-landed', { TITLE: '块二', COMMIT: 'd'.repeat(40), PIECE_RUN: 'piece-2', REVIEWED: 'true' });
  submitTo(f);
  assert.deepEqual(f.state().landed, ['piece-2', 'piece-1']);
  assert.equal(plan(false).review, 'false', '没填整体评审者不评');
  assert.equal(plan().review, 'true', '两块、还没评过：评');
  // 没评成（调用没成、没评完）不算评过，下次提交验收照样评。
  f.run('overall-lost');
  submitTo(f);
  assert.equal(plan().review, 'true');
  f.run('overall-reviewed', reviewed([], { DECISION: 'INCOMPLETE', LINE: '评审没有完成：没有合格的 review 代码块', FINDINGS: '[]', REPORT: '' }));
  submitTo(f);
  assert.equal(plan().review, 'true');
  // 评过了：再提交验收不再评；勾「重新整体评审」这一次照常评，下一次又不评。
  f.run('overall-reviewed', reviewed([]));
  submitTo(f);
  assert.equal(plan().review, 'false', '评过之后不再评');
  submitTo(f, { again: true });
  assert.equal(plan().review, 'true', '勾了重新整体评审');
  submitTo(f);
  assert.equal(plan().review, 'false');

  // 只合进一块且它评成过：跳过；勾「重新整体评审」就当没评过，照常评一次，下一次又跳过。
  const single = fixture(t); single.run('branch');
  single.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
  single.run('piece-landed', { TITLE: '块一', COMMIT: 'c'.repeat(40), PIECE_RUN: 'piece-1', REVIEWED: 'true' });
  const alone = () => single.run('overall-plan', { REVIEWER: 'true' }).outputs.review;
  submitTo(single);
  assert.equal(alone(), 'false', '只有一块且它评成过：跳过');
  submitTo(single, { again: true });
  assert.equal(alone(), 'true', '勾了重新整体评审：单块也评');
  submitTo(single);
  assert.equal(alone(), 'false');

  // 只有一块，但它没评审者（评审者：无）或没评成：照常整体评审。
  for (const reviewed of ['false', undefined]) {
    const g = fixture(t); g.run('branch');
    g.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
    g.run('piece-landed', { TITLE: '块一', COMMIT: 'c'.repeat(40), PIECE_RUN: 'piece-1', ...reviewed && { REVIEWED: reviewed } });
    submitTo(g);
    assert.equal(g.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'true', `块没评成（REVIEWED=${reviewed}）`);
  }
});

test('整理整体评审：没评或没有必须修往下走，小问题与原有问题写进 PR 描述和汇总；有必须修或没评成交主 Agent 一页结论；自动合并要这次运行评成过、整体评审没出过必须修', t => {
  const f = fixture(t); f.run('branch');
  f.land('one', 'first', '块一\n\nCoda-Piece: piece-1'); f.land('two', 'second', '块二\n\nCoda-Piece: piece-2');
  const landed = (run, reviewed) => f.run('piece-landed', { TITLE: run, COMMIT: 'c'.repeat(40), PIECE_RUN: run, REVIEWED: reviewed });
  landed('piece-1', 'false'); landed('piece-2', 'false');
  let pr = submitTo(f);
  const overall = (AUTO = 'true') => f.run('overall', { SUMMARY: pr.summary, AUTO }).outputs;
  const edits = () => f.calls().filter(c => c.args[1] === 'edit');
  const report = n => join(f.env.CODA_ARTIFACTS, `overall-review-${n}.md`);
  f.run('overall-plan', { REVIEWER: 'false' });
  const before = edits().length;
  assert.deepEqual(overall(), { overridden: 'false', route: 'accept', summary: pr.summary, auto: 'false', review: '', note: '' }, '块评审者、整体评审者都没有：往下走，开了 autoMerge 也出批准卡');
  landed('piece-1', 'true');
  assert.equal(overall().auto, 'false', '块二没评成：还是出批准卡');
  landed('piece-2', 'true');
  assert.equal(overall().auto, 'true', '合进的每一块都评成过：开了 autoMerge 就自动合并');
  assert.equal(overall('false').auto, 'false', '没开 autoMerge');
  assert.equal(edits().length, before, '没有要补的，不改 PR 描述');

  // 评了，只有小问题和原有问题：往下走，写进 PR 描述和汇总，照样自动合并。
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed([{ level: 'nit', title: '变量名', location: 'one:1', detail: '可以更短' }, { level: 'existing', title: '旧的重复', location: 'base:1' }]));
  assert.equal(readFileSync(report(1), 'utf8'), '评审原文');
  const tail = '<details>\n<summary>整体评审的小问题（1 条，没有修）</summary>\n\n- 变量名（one:1）\n  可以更短\n\n</details>\n\n<details>\n<summary>整体评审提到的原有问题（1 条，不是这个需求引入的）</summary>\n\n- 旧的重复（base:1）\n\n</details>';
  assert.deepEqual(overall(), { overridden: 'false', route: 'accept', summary: `${pr.summary}\n\n${tail}`, auto: 'true', note: '，整条需求分支已整体评审',
    review: `评审通过\n必须修 0 条。\n小问题 1 条，原有问题 1 条。\n评审原文：${report(1)}` });
  assert.deepEqual([edits().at(-1).args.slice(0, 3), edits().at(-1).body], [['pr', 'edit', PR], `${pr.summary}\n\n${tail}`]);

  // 再评一次，有必须修：交主 Agent，卡上必须修每条一句加位置，小问题、原有问题只给条数；自动合并关掉。
  pr = submitTo(f, { again: true });
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed([{ level: 'must', title: '登录后停在空白页', location: 'app.mjs:3', detail: '跳转写错' }, { level: 'must', title: '第二套缓存', location: 'cache.mjs:1' },
    { level: 'nit', title: '变量名', location: 'one:1' }]));
  const must = overall();
  assert.deepEqual([must.route, must.auto], ['review', 'false']);
  assert.equal(must.review, `评审要求修改\n必须修 2 条：\n- 登录后停在空白页（app.mjs:3）\n- 第二套缓存（cache.mjs:1）\n小问题 1 条，原有问题 0 条。\n评审原文：${report(2)}`);
  // 派块修好、再提交验收：上次整体评审有没关的必须修、head 变了，在新 head 上重评（不把旧结论带过来）；这次运行出过必须修，照常出批准卡。
  // 块都正常结束、交回了合入回执（没回执的块另有规则：当前 head 上没评清就要重评、不自动合并）。
  const receipt = (run, commit) => f.run('piece-landed', { TITLE: run, COMMIT: commit, PIECE_RUN: run, REVIEWED: 'true', BY: 'agent', PIECE_OVERRIDDEN: 'false', PIECE_OPEN: '[]', PIECE_RETURNS: '0' });
  receipt('piece-3', f.land('three', 'fix', '修登录\n\nCoda-Piece: piece-3'));
  pr = submitTo(f);
  assert.equal(f.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'true');
  f.run('overall-reviewed', reviewed([{ level: 'nit', title: '变量名', location: 'one:1' }]));
  const after = overall();
  assert.deepEqual([after.route, after.auto, after.review.split('\n')[0], after.note], ['accept', 'false', '评审通过', '，整条需求分支已整体评审']);
  // 只有小问题的那次评审之后 head 又变了：不再评，往下走；小问题是在旧 head 上评的，写明。
  const old = f.state().head;
  receipt('piece-4', f.land('four', 'more', '再一块\n\nCoda-Piece: piece-4'));
  pr = submitTo(f);
  assert.equal(f.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'false');
  const later = overall();
  assert.deepEqual([later.route, later.auto, later.review, later.note], ['accept', 'false', '', `，整条需求分支在 ${old.slice(0, 12)} 时整体评审过`]);
  assert.ok(later.summary.endsWith(`<details>\n<summary>整体评审的小问题（1 条，没有修，评审时需求分支 head ${old.slice(0, 12)}）</summary>\n\n- 变量名（one:1）\n\n</details>`), later.summary);

  // 没评成：调用没成、没评完都交主 Agent，写明原因。
  pr = submitTo(f, { again: true });
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-lost');
  const lost = overall();
  assert.deepEqual([lost.route, lost.review], ['review', '没评成：调用 review-commit 没有成功，原因见本运行 coda://workflow-runs/run-1 的「评审整条需求分支」（workflow_status）。']);
  pr = submitTo(f, { again: true });
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed([], { DECISION: 'INCOMPLETE', LINE: '评审没有完成：评审方没有按格式给出结论', FINDINGS: '[]', REPORT: '' }));
  assert.deepEqual([overall().route, overall().review], ['review', '没评成：评审没有完成：评审方没有按格式给出结论']);
});

test('PR 汇总按 .coda/areas.json 最长前缀归区域，未声明走顶层目录，改名按新路径，二进制只计文件', t => {
  const f = fixture(t);
  const write = (path, text) => { mkdirSync(join(f.work, path, '..'), { recursive: true }); writeFileSync(join(f.work, path), text); };
  const lines = n => 'line\n'.repeat(n);
  write('old/Big.swift', 'big\nbody\n'); f.git('add', '-A'); f.git('commit', '-qm', 'big'); f.git('push', '-q', 'origin', 'main');
  f.run('branch'); f.progress('submit', '汇报');
  f.git('fetch', '-q', 'origin', 'req/run-1'); f.git('switch', '-q', '--detach', 'FETCH_HEAD');
  write('.coda/areas.json', '{ "iPhone 客户端": ["iOS/"], "共享": ["iOS/Shared/", "AGENTS.md"] }\n');
  write('iOS/App.swift', lines(5)); write('iOS/Shared/Model.swift', lines(6)); write('AGENTS.md', lines(1));
  write('Sources/Core.swift', lines(8)); write('notes.txt', lines(2)); write('img.png', Buffer.from([0, 1, 2, 0]));
  f.git('mv', 'old/Big.swift', 'iOS/Big.swift'); f.git('rm', '-q', 'base');
  const changes = () => {
    f.git('add', '-A'); f.git('commit', '-qm', 'change'); f.git('push', '-q', 'origin', 'HEAD:refs/heads/req/run-1');
    return f.run('pr').outputs.summary.split('\n\n').at(-1);
  };
  assert.equal(changes(), ['### 改动 · 9 个文件 `+23 -1`',
    '- Sources：1 个文件 `+8 -0`', '- 共享：2 个文件 `+7 -0`', '- iPhone 客户端：2 个文件 `+5 -0`', '- 根目录：3 个文件 `+2 -1`', '- .coda：1 个文件 `+1 -0`'].join('\n'));
  f.git('rm', '-q', '.coda/areas.json');
  assert.equal(changes(), ['### 改动 · 8 个文件 `+22 -1`', '- iOS：3 个文件 `+11 -0`', '- Sources：1 个文件 `+8 -0`', '- 根目录：4 个文件 `+3 -1`'].join('\n'));
  write('.coda/areas.json', '{ "iOS": ');
  f.git('add', '-A'); f.git('commit', '-qm', 'broken'); f.git('push', '-q', 'origin', 'HEAD:refs/heads/req/run-1');
  assert.match(f.run('pr', {}, 1).stderr, /JSON/);
});

test('GitHub 检查等待全部完成，检查失败和查询错误保持失败并留下日志', t => {
  const f = fixture(t); f.run('branch'); f.land('one', 'first'); f.progress('submit', '汇报'); f.run('pr');
  const passed = f.run('github-checks');
  assert.match(passed.stdout, /checks passed/);
  assert.deepEqual(passed.outputs, { route: 'pass' });
  const query = ['pr', 'view', PR, '--json', 'headRefOid,statusCheckRollup'];
  assert.deepEqual(f.calls().at(-3).args, ['pr', 'checks', PR, '--watch']);
  assert.deepEqual(f.calls().at(-2).args, query);
  assert.deepEqual(f.calls().at(-1).args, ['pr', 'view', PR, '--json', 'baseRefName,baseRefOid,headRefOid'], '检查之后再核对一次这一版');
  f.run('github-checks', { CHECKS_QUERY_EXIT: '1' }, 1);
  assert.deepEqual(f.run('github-checks', { PR_HEAD: 'stale' }).outputs, { route: 'progress' }, 'PR 的提交不是记下的这一版：作废、不等检查（等检查期间变的由 github-checks.test 覆盖）');
  const failed = f.run('github-checks', { CHECKS_EXIT: '1', CHECKS_STDOUT: 'build\tfail\n' }, 1);
  assert.ok(failed.stdout.includes('build\tfail'));
  assert.deepEqual(failed.outputs, {});
});

// hook-joiners 给批准卡的列表：发布预览版、发布正式版都要发布说明（notes）。
const JOINERS = JSON.stringify([
  { id: 'deploy', name: '部署', detail: '预览空间', default: false },
  { id: 'publish-preview', name: '发布预览版', default: false, inputs: [{ id: 'notes', label: '发布说明' }] },
  { id: 'publish-release', name: '发布正式版', default: false, inputs: [{ id: 'notes', label: '发布说明' }] },
]);

test('合并后的流程：从批准卡读出勾了哪些加入者、卡上写了的文字与没写的输入；主 Agent 补写的并进 inputs，没写字的失败', t => {
  const f = fixture(t); f.run('branch');
  const approve = (options, inputs = {}) => f.run('approval', { APPROVAL: JSON.stringify({ choice: 'merge', options, inputs, note: '' }), JOINERS }).outputs;
  const none = { deploy: false, 'publish-preview': false, 'publish-release': false, notify: true };
  assert.deepEqual(approve(none, { notes: '' }), { route: 'merge', only: '[]', picked: '', inputs: '{}', missing: '', asks: '', needs: '{}' });
  assert.deepEqual(approve({ ...none, deploy: true }), { route: 'merge', only: '["deploy"]', picked: '部署', inputs: '{}', missing: '', asks: '', needs: '{}' });
  assert.deepEqual(approve({ ...none, deploy: true, 'publish-preview': true, 'publish-release': true }, { notes: '  ' }),
    { route: 'merge', only: '["deploy","publish-preview","publish-release"]', picked: '部署、发布预览版、发布正式版', inputs: '{}', missing: 'notes', asks: '「发布说明」：发布预览版、发布正式版要', needs: '{"notes":["publish-preview","publish-release"]}' });
  assert.deepEqual(approve({ ...none, 'publish-preview': true }, { notes: ' 修复输入问题 ' }),
    { route: 'merge', only: '["publish-preview"]', picked: '发布预览版', inputs: '{"notes":"修复输入问题"}', missing: '', asks: '', needs: '{}' });
  assert.equal(f.reason(), '', '合并不回到进行中');

  const fill = (extra, code = 0) => f.run('inputs', extra, code);
  assert.deepEqual(fill({ INPUTS: '{"notes":"卡上写的"}', MISSING: '', ASKS: '', FILLS: '', ONLY: '["deploy"]' }).outputs, { inputs: '{"notes":"卡上写的"}', only: '["deploy"]' });
  const fills = JSON.stringify([{ result: 'completed', choice: 'done', note: ' 主 Agent 写的 ' }, { result: 'completed', choice: 'done', note: '另一段' }]);
  assert.deepEqual(fill({ INPUTS: '{"keep":"卡上的"}', MISSING: 'notes,extra', ASKS: '「发布说明」：发布预览版要\n「别的」：部署要', FILLS: fills,
    NEEDS: '{"notes":["publish-preview"],"extra":["deploy"]}', ONLY: '["deploy","publish-preview"]' }).outputs,
    { inputs: '{"keep":"卡上的","notes":"主 Agent 写的","extra":"另一段"}', only: '["deploy","publish-preview"]' });
  const empty = fill({ INPUTS: '{}', MISSING: 'notes', ASKS: '「发布说明」：发布预览版要', FILLS: JSON.stringify([{ result: 'completed', note: '', attachments: ['/a.png'] }]) }, 1);
  assert.match(empty.stderr, /「发布说明」：发布预览版要：没有填写，不运行合并后的流程/);
  assert.deepEqual(empty.outputs, {});
});

// 主 Agent 选「这一项这次不跑」：要这段文字的加入者全部从 only 里去掉，其余照跑；一个不剩就不进 run-merged、照常结束。
async function afterSkip(t, ticked, fills) {
  const f = fixture(t); f.run('branch');
  const { nodes, route, next } = await definition();
  const options = Object.fromEntries(ticked.map(id => [id, true]));
  const approval = f.run('approval', { APPROVAL: JSON.stringify({ choice: 'merge', options, inputs: {}, note: '' }), JOINERS }).outputs;
  const merged = f.run('inputs', { INPUTS: approval.inputs, MISSING: approval.missing, ASKS: approval.asks, NEEDS: approval.needs, ONLY: approval.only, FILLS: JSON.stringify(fills) }).outputs;
  const context = { inputs: { delivery: '' }, 'approval-result': approval, 'merged-inputs': merged }, visited = [];
  let step = 'merged-choice';
  while (nodes[step].$type !== 'bpmn:EndEvent') {
    if (!nodes[step].$type.endsWith('Gateway')) visited.push(step);
    step = nodes[step].$type === 'bpmn:ExclusiveGateway' ? route(step, context) : next(step);
  }
  return { visited, end: nodes[step], merged };
}

test('合并后的流程：主 Agent 选「这一项这次不跑」，要这段文字的加入者都不跑，其余照跑，运行成功结束', async t => {
  const skipped = await afterSkip(t, ['deploy', 'publish-preview', 'publish-release'], [{ result: 'completed', choice: 'skip', note: '' }]);
  assert.deepEqual([skipped.merged.only, skipped.merged.inputs], ['["deploy"]', '{}']);
  assert.deepEqual([skipped.visited, skipped.end.id], [['fill', 'merged-inputs', 'run-merged', 'after-run'], 'done']);
});

test('合并后的流程：勾了的都被「这一项这次不跑」去掉，不进 run-merged，运行成功结束', async t => {
  const skipped = await afterSkip(t, ['publish-preview', 'publish-release'], [{ result: 'completed', choice: 'skip', note: '' }]);
  assert.equal(skipped.merged.only, '[]');
  assert.deepEqual([skipped.visited, skipped.end.id, skipped.end.status], [['fill', 'merged-inputs'], 'done-none', '已完成，没有要跑的合并后流程']);
  assert.equal(skipped.end.extensionElements.values.find(v => v.name === 'afterMerge').value, '没有运行合并后的流程，没有什么要再等的', '补填时都选了不跑');
});

test('合并后的流程都成功：结束时的 afterMerge 按批准卡上的名字逐项列出，拿不到名字用流程名；没跑的几条路都写没有运行', async t => {
  const f = fixture(t); f.run('branch');
  const runs = [{ workflow: 'deploy', runId: 'r1', state: 'succeeded' }, { workflow: 'publish-preview', runId: 'r2', state: 'succeeded' }, { workflow: 'unlisted', runId: 'r3', state: 'succeeded' }];
  const joiners = [{ id: 'deploy', name: '部署' }, { id: 'publish-preview', name: '发布预览版' }];
  assert.deepEqual(f.run('ran', { RUNS: JSON.stringify(runs), JOINERS: JSON.stringify(joiners) }).outputs, { line: '合并后的流程已全部结束，不用再等：部署：成功；发布预览版：成功；unlisted：成功' });
  // 没跑的路：没勾、自动合并（留着之前批准卡的答复也一样）都不经 run-merged，直接到写着「没有运行」的结束；归属需求交付的成员不合并，到不了这里。
  const { nodes, route, next } = await definition();
  const end = context => {
    let step = 'merged-choice';
    while (nodes[step].$type !== 'bpmn:EndEvent') step = nodes[step].$type === 'bpmn:ExclusiveGateway' ? route(step, context) : next(step);
    return step;
  };
  const picked = { 'approval-result': { only: '["deploy"]', missing: '' } };
  assert.equal(end({ inputs: { delivery: '' }, overall: { auto: false }, 'approval-result': { only: '[]', missing: '' } }), 'done-none', '没勾');
  assert.equal(end({ inputs: { delivery: '' }, overall: { auto: true }, ...picked }), 'done-none', '自动合并');
  assert.equal(end({ inputs: { delivery: '' }, overall: { auto: false }, ...picked, 'merged-inputs': { only: '["deploy"]' } }), 'done', '勾了：跑完才到 done');
});

test('需求运行的定义：输入、进行中的三种答复、暂停卡、收尾各处失败回到进行中、整体评审、合并方式与合并后的流程', async () => {
  const { process, elements, nodes, values, params, route, next } = await definition();
  assert.equal(process.name, '监督开发'); assert.equal(process.kind, undefined); assert.equal(process.concurrency, undefined);
  assert.deepEqual(values(process).filter(v => v.$type === 'coda:Join').map(j => j.hook), ['develop'], '开发流程：加入挂点 develop');
  const inputs = Object.fromEntries(values(process).filter(v => v.$type === 'coda:Input').map(v => [v.name, v]));
  assert.deepEqual(Object.keys(inputs), ['title', 'devices', 'device', 'hold', 'delivery', 'executor', 'executor2', 'reviewer', 'overallReviewer', 'leadDirectReview', 'autoMerge', 'base']);
  assert.deepEqual(Object.values(inputs).filter(v => v.required), [], '用户在会话里开启时什么都不必填');
  for (const name of ['title', 'device', 'delivery', 'base']) assert.equal(inputs[name].default, '', name);
  for (const name of ['devices', 'leadDirectReview', 'autoMerge']) assert.deepEqual([inputs[name].type, inputs[name].default], ['boolean', 'false'], name);
  for (const name of ['executor', 'executor2', 'reviewer', 'overallReviewer']) assert.deepEqual([inputs[name].type, inputs[name].default, inputs[name].defaultFrom], ['agent', undefined, undefined], name);
  assert.equal(nodes.start.eventDefinitions, undefined, '不订阅 PR 事件');
  assert.ok(manifest.files.includes('.coda/workflows')); assert.ok(manifest.files.includes('scripts'));
  for (const [title, expected] of [['', '监督开发'], ['输入框', '需求：输入框']]) assert.equal(evaluate(process.title.slice(2, -2), { inputs: { title } }).value, expected);

  // 目标是发起时带的需求文字（run.message）；需求名和它缺一样就先交主 Agent 写需求，不叫醒它。
  for (const [title, message, target] of [['', '', 'brief'], ['输入框', '', 'brief'], ['', '能输入', 'brief'], ['输入框', '能输入', 'req']]) {
    assert.equal(route('brief-choice', { inputs: { title }, run: { message } }), target, `${title}|${message}`);
  }
  const briefed = [...nodes.brief.documentation[0].text.matchAll(/{{(.*?)}}/gs)].find(m => m[1].includes('run.message'))[1];
  assert.equal(evaluate(briefed, { run: { message: '' } }).value, '');
  assert.equal(evaluate(briefed, { run: { message: '能输入' } }).value, '发起时带的需求：\n能输入\n');
  assert.deepEqual([nodes.brief.wake, nodes.brief.assignee], ['false', undefined]);
  assert.deepEqual(values(nodes.brief).map(v => [v.id, v.note]), [['start', 'required']]);
  for (const [value, target] of [['brief', 'brief'], ['req', 'req']]) assert.equal(route('after-brief', { 'brief-result': { route: value } }), target);
  for (const [field, written] of [['TITLE', 'title'], ['GOAL', 'goal']]) {
    const expression = params('req')[field].slice(1);
    for (const [title, message] of [['', ''], ['输入框', ''], ['', '能输入']]) {
      assert.equal(evaluate(expression, { inputs: { title }, run: { message }, 'brief-result': { [written]: '写的' } }).value, '写的', `${field} ${title}|${message}`);
    }
    assert.equal(evaluate(expression, { inputs: { title: '输入框' }, run: { message: '能输入' } }).value, field === 'TITLE' ? '输入框' : '能输入');
  }

  // 进行中：交主 Agent，五种答复；每次进来都经过「整理回来的原因」。
  assert.equal(next('req'), 'resume');
  assert.equal(next('resume'), 'progress');
  assert.equal(nodes.progress.assignee, undefined);
  assert.deepEqual(values(nodes.progress).map(v => [v.id, v.name, v.note]), [['submit', '提交验收', 'required'], ['piece', '派一块', 'required'], ['sync', '跟上目标分支', undefined], ['pause', '暂停', 'required'], ['abandon', '放弃', undefined]]);
  for (const [value, target] of [['progress', 'progress'], ['piece', 'piece-dispatch'], ['pause', 'paused'], ['abandon', 'abandoned-scope'], ['lanes', 'lane-next'], ['submit', 'sync']]) assert.equal(route('after-progress', { 'progress-result': { route: value } }), target);
  // 派块之前先记下需求分支的 head（有检出）：跟上目标分支的块没回执时据它认出推进来的提交。
  assert.deepEqual([next('piece-dispatch'), nodes['piece-dispatch'].checkout], ['piece', undefined]);
  assert.deepEqual(params('piece-dispatch'), { TITLE: '=progress-result.title', SYNC: '=progress-result.sync' });
  // 「提交验收」带勾选项「重新整体评审」：默认不勾，只在填了整体评审者时给出。
  const again = values(nodes.progress)[0].options[0];
  assert.deepEqual([again.id, again.name, again.default], ['again', '重新整体评审', 'false']);
  for (const leadDirectReview of [false, true]) assert.equal(evaluateTyped(again.shown.slice(1), {
    inputs: { overallReviewer: KICKOFF.overallReviewer, leadDirectReview },
  }), !leadDirectReview);
  const doc = nodes.progress.documentation[0].text;
  for (const text of ['「派一块」：备注第一行是这一块的标题', '其后是自足的任务书（背景、范围、验收要求）', '块里的任务交到这个会话', '写着合入的提交和块的运行', '块失败或你在块里选了放弃，也带着原因回到这里',
    '「跟上目标分支」', '以合并提交快进进需求分支', '写了附在固定任务后面', '一次只派一块：派出后等它结束才回到这里', '在备注最前面', '有执行者名单就从名单选',
    '「模型 …」「强度 …」「模式 …」', '写「无」表示这一块不用', '写法看不懂', 'mac-preview-install', '加入挂点 premerge 的流程', '{{req.branch}}', '{{req.goal}}',
    '取舍标准：只有必须修才派块修；评审者说成立不等于现在要修。', '测试是红的或会偶发失败', '会扩散、越晚越难改的结构问题（跨模块或会被照着写', '修复块只修那一条，不顺手带小问题，不加设计改动，不把以后的需求提前做进来。',
    '分节标题用 `###`：\n### 做了什么\n- …（3～5 条）\n### 需要你知道\n…（风险、没做的、顺带改的；没有写「无」）']) assert.ok(doc.includes(text), text);
  assert.doesNotMatch(doc, /workflow_run 发起一个块|值是 JSON|可以同时发起|sync=true/, '不再让主 Agent 自己发起块、抄开工 JSON');
  // 开工人选照引擎渲染成备注的写法，没填的写「没填」。
  const render = (text, context) => text.replace(/{{([\s\S]*?)}}/g, (_, e) => { const v = evaluate(e, context).value; return v === null || v === undefined ? '' : String(v); });
  const line = (text, head) => text.split('\n').find(l => l.startsWith(head));
  const chosen = { agent: 'codex', model: 'gpt-6.1-sol', effort: 'ultra', options: { 'service-tier': 'priority' } }, backup = { agent: 'claude-sdk', mode: 'plan' };
  const people = { reviewer: { agent: 'kimi' }, overallReviewer: { agent: 'grok' }, delivery: '', devices: false };
  const filled = render(doc, { inputs: { ...people, executor: chosen, executor2: backup }, run: { id: 'run-1' }, req: {}, resume: { reason: '' } });
  assert.equal(line(filled, '- 执行者：'), '- 执行者：codex，模型 gpt-6.1-sol，强度 ultra');
  assert.equal(line(filled, '- 备用执行者：'), '- 备用执行者：claude-sdk，模式 plan');
  assert.equal(line(filled, '- 评审者：'), '- 评审者：kimi');
  const section = filled.slice(filled.indexOf('块的人选默认用开工时填的：'), filled.indexOf('难的或性质不同的块要换人'));
  assert.deepEqual(section.split('\n').slice(1).filter(Boolean).map(l => l.split('：')[0]), ['- 执行者', '- 备用执行者', '- 评审者'], '人选只列这三行，整体评审者不在其中');
  const referred = render(doc, { inputs: { ...people, executor: { ...chosen, agent: instance('codex', true) } }, run: { id: 'run-1' }, req: {}, resume: { reason: '' } });
  assert.equal(line(referred, '- 执行者：'), `- 执行者：${instance('codex', true)}，模型 gpt-6.1-sol，强度 ultra`);
  assert.ok(doc.includes('冒号后先写 Agent 实例引用（coda://agents/<UUID>') && !doc.includes('「目标 …」') && !doc.includes('目标 <'), '写法说明写实例引用，不再有目标');
  const empty = render(doc, { inputs: { ...people, executor: null, executor2: null, reviewer: null }, run: { id: 'run-1' }, req: {}, resume: { reason: '' } });
  assert.equal(line(empty, '- 执行者：'), '- 执行者：没填');
  assert.equal(line(empty, '- 评审者：'), '- 评审者：没填');

  // 派块：callActivity 调 piece（本运行的子运行），需求分支与目标分支来自建需求分支，标题、任务、是否跟上目标分支来自答复；
  // 合进了记下提交与块的运行，出错边界（含主 Agent 在块里放弃）带着原因，都回到进行中。
  assert.equal(nodes.piece.$type, 'bpmn:CallActivity');
  assert.equal(nodes.piece.calledElement, 'piece');
  const call = params('piece');
  assert.deepEqual(Object.keys(call), ['branch', 'base', 'title', 'task', 'sync', 'executor', 'executor2', 'reviewer', 'leadDirectReview'], '派块参数与块的输入匹配');
  const { root: pieceRoot } = await readWorkflow(readFileSync(new URL('../../../plugins/composer/.coda/workflows/piece.bpmn', import.meta.url), 'utf8'), 'piece');
  const pieceProcess = pieceRoot.rootElements.find(e => e.$type === 'bpmn:Process');
  assert.deepEqual(Object.keys(call), pieceProcess.extensionElements.values.filter(v => v.$type === 'coda:Input').map(v => v.name), '与块声明的输入一一对应');
  assert.deepEqual([call.branch, call.base, call.title, call.task, call.sync], ['=req.branch', '=req.base', '=progress-result.title', '=progress-result.task', '=progress-result.sync']);
  assert.equal(nodes['piece-failed'].attachedToRef.id, 'piece');
  assert.equal(nodes['piece-failed'].eventDefinitions[0].$type, 'bpmn:ErrorEventDefinition');
  assert.equal(next('piece-failed'), 'piece-lost');
  assert.equal(next('piece-lost'), 'resume', '块失败回到进行中，需求运行不失败');
  assert.equal(next('piece'), 'piece-landed');
  assert.equal(next('piece-landed'), 'resume');
  assert.deepEqual(params('piece-landed'), { TITLE: '=progress-result.title', COMMIT: '=piece.commit', PIECE_RUN: '=piece.run', REVIEWED: '=piece.reviewed', BY: '=piece.by',
    PIECE_OVERRIDDEN: '=piece.overridden', PIECE_REASON: '=piece.overrideReason', PIECE_OPEN: '=piece.open', PIECE_RETURNS: '=piece.returns', PIECE_SOURCE: '=piece.source' });
  assert.deepEqual(params('progress-result').FIXER, '=inputs.executor != null');
  // 填了整体评审者，提交验收的说明里写怎么评；批准卡写评没评过的是「整理整体评审」的 note。
  const overallSaid = [...doc.matchAll(/{{(.*?)}}/gs)].find(m => m[1].includes('inputs.overallReviewer'))[1];
  assert.equal(evaluate(overallSaid, { inputs: { overallReviewer: null } }).value, '');
  assert.equal(evaluate(overallSaid, { inputs: { overallReviewer: { agent: 'c' } } }).value, '这次运行还没整体评审过时由整体评审者评一次整条需求分支（只合进了一块、它评成过且没有块带问题放行时跳过；勾「重新整体评审」就当没评过），有必须修或没评成时交你看结论，');
  const reasonLine = [...doc.matchAll(/{{(.*?)}}/gs)].find(m => m[1].includes('resume.reason'))[1];
  assert.equal(evaluate(reasonLine, { resume: { reason: '' } }).value, '');
  assert.equal(evaluate(reasonLine, { resume: { reason: '合并前检查未通过' } }).value, '回到进行中的原因：\n合并前检查未通过\n');
  // 收尾按是否归属需求交付分段写：成员运行没有用户的批准卡和「暂不合并」。
  const ending = [...doc.matchAll(/{{(.*?)}}/gs)].find(m => m[1].includes('inputs.delivery'))[1];
  const own = evaluate(ending, { inputs: { delivery: '', devices: true } }).value, member = evaluate(ending, { inputs: { delivery: 'deliver-1', devices: true } }).value;
  assert.equal(own, '再交用户设备验收，然后跑合并前检查与 GitHub 检查，通过后由用户批准合并（合并提交）。任何失败和用户的「暂不合并」都带着原因回到这里。');
  assert.equal(evaluate(ending, { inputs: { delivery: '', devices: false } }).value, '然后跑合并前检查与 GitHub 检查，通过后由用户批准合并（合并提交）。任何失败和用户的「暂不合并」都带着原因回到这里。');
  assert.equal(evaluate(ending, { inputs: { delivery: '', devices: false, autoMerge: true } }).value,
    '然后跑合并前检查与 GitHub 检查，通过后直接合并（合并提交；这次运行一次都没评成过、整体评审出过必须修、或有带问题放行时照常由用户批准）。任何失败和用户的「暂不合并」都带着原因回到这里。', '自动合并不看填没填整体评审者');
  assert.equal(member, '然后跑合并前检查与 GitHub 检查，通过后核对版本、交出 memberReady 进入「待交付」，由需求交付运行 deliver-1 统一验收、批准、合并，合并后在「待交付」选「确认已合并」；本运行不批准、不合并，没有用户的「暂不合并」。任何失败和待交付的「退回修改」都带着原因回到这里。');
  assert.equal(nodes.paused.assignee, 'user');
  assert.deepEqual(values(nodes.paused).map(v => [v.id, v.name]), [['continue', '继续'], ['abandon', '放弃']]);
  assert.match(nodes.paused.documentation[0].text, /\{\{progress\.note\}\}/);
  assert.equal(route('after-paused', { 'paused-result': { route: 'continue' } }), 'resume');
  // 放弃路线都先按本运行台账分流（abandoned-scope）：没有 v1 泳道记录照原样运行加入挂点 abandoned 的流程（不写 only、commit，不挂出错边界；只传 run 和 branch）；
  // 有记录时先列出加入者、整理出 only（去掉 preview-lane-reclaim）再运行。两支都到整理未收完的泳道。
  assert.equal(route('after-paused', { 'paused-result': { route: 'abandon' } }), 'abandoned-scope');
  assert.deepEqual(elements.filter(e => e.targetRef === nodes['abandoned-scope']).map(e => e.sourceRef.id).sort(), ['after-paused', 'after-progress', 'lane-gate'], '三条放弃路线都先分流');
  assert.deepEqual(params('abandoned-scope'), { managed: undefined });
  assert.match(nodes['abandoned-scope'].script, /develop\.mjs" abandoned-scope$/);
  assert.equal(next('abandoned-scope'), 'abandoned-managed');
  assert.equal(route('abandoned-managed', { 'abandoned-scope': { managed: false } }), 'abandoned-flows');
  assert.equal(route('abandoned-managed', { 'abandoned-scope': { managed: true } }), 'abandoned-joiners');
  assert.deepEqual(elements.filter(e => e.targetRef === nodes['abandoned-flows']).map(e => e.sourceRef.id), ['abandoned-managed'], '原调用只从分流的「没有 v1 记录」进来');
  assert.equal(nodes['abandoned-flows'].action, 'run-workflows');
  assert.deepEqual(Object.keys(params('abandoned-flows')).sort(), ['hook', 'inputs'], '没有 v1 记录：不写 only，由宿主启动时解析加入者');
  assert.equal(params('abandoned-flows').hook, 'abandoned');
  assert.equal(nodes['abandoned-joiners'].action, 'hook-joiners');
  assert.deepEqual(params('abandoned-joiners'), { hook: 'abandoned' });
  assert.equal(next('abandoned-joiners'), 'abandoned-pick');
  assert.deepEqual(params('abandoned-pick'), { LIST: '=abandoned-joiners.list', only: undefined });
  assert.match(nodes['abandoned-pick'].script, /develop\.mjs" abandoned-joiners$/);
  assert.equal(next('abandoned-pick'), 'abandoned-own-flows');
  assert.equal(nodes['abandoned-own-flows'].action, 'run-workflows');
  assert.deepEqual(params('abandoned-own-flows'), { hook: 'abandoned', only: '=abandoned-pick.only', inputs: params('abandoned-flows').inputs });
  assert.ok(!elements.some(e => e.attachedToRef === nodes['abandoned-own-flows']), '失败就让运行失败');
  assert.equal(next('abandoned-own-flows'), 'abandoned-lanes');
  assert.ok(!elements.some(e => e.attachedToRef === nodes['abandoned-flows']), '失败就让运行失败');
  assert.equal(next('abandoned-flows'), 'abandoned-lanes');
  // 结束前整理未收完的泳道，结束输出 lanes（没有未收完的时脚本不写，输出为空）。
  assert.deepEqual(params('abandoned-lanes'), { lanes: undefined });
  assert.match(nodes['abandoned-lanes'].script, /develop\.mjs" abandoned$/);
  assert.equal(next('abandoned-lanes'), 'abandoned');
  assert.equal(nodes.abandoned.$type, 'bpmn:EndEvent');
  assert.deepEqual(params('abandoned'), { lanes: '=abandoned-lanes.lanes' });
  assert.equal(elements.filter(e => e.targetRef === nodes.abandoned).length, 1, '只有 abandoned-lanes 能到结束');
  // 函数名写错 workflow_check 也能过，所以实际求值一次：得到 {run, branch}。
  assert.deepEqual(evaluate(params('abandoned-flows').inputs.slice(1), { run: { id: 'run-1' }, req: { branch: 'req/abc' } }).value, { run: 'run-1', branch: 'req/abc' });

  // 收尾：PR → 项目检查（复用）→ 整体评审 → 设备验收 → 合并前检查 → GitHub 检查 → 待交付、批准或自动合并（顺序见「提交验收的顺序」那个用例）。
  assert.equal(next('pr'), 'pr-route');
  assert.equal(route('pr-route', { pr: { route: 'progress' } }), 'resume', '已开的 PR 被改了目标分支：这一版作废，回到进行中');
  assert.equal(route('pr-route', { pr: { route: 'pass' } }), 'pr-fork');
  // 需求分支 head 在检查的同时预编：只在随后会进设备验收时，不挡检查，失败也不算数。
  assert.deepEqual(elements.filter(e => e.sourceRef === nodes['pr-fork']).map(e => e.targetRef.id), ['reuse-checks', 'prebuild-choice']);
  for (const [devices, delivery, target] of [[true, '', 'prebuild'], [false, '', 'prebuilt'], [true, 'deliver-1', 'prebuilt']]) assert.equal(route('prebuild-choice', { inputs: { devices, delivery } }), target);
  assert.equal(params('prebuild').commit, '=pr.head');
  assert.equal(params('prebuild').hook, 'prebuild');
  for (const device of ['', 'duo-testbed']) assert.deepEqual(evaluate(params('prebuild').inputs.slice(1), { inputs: { device } }).value, device ? { device } : {});
  for (const id of ['prebuild-done', 'prebuild-failed-done', 'prebuild-skip']) assert.equal(nodes[id].targetRef.id, 'prebuilt');
  assert.deepEqual(params('checks'), { hook: 'check', commit: '=pr.head' });
  assert.equal(next('checks'), 'checks-passed');
  assert.equal(next('checks-passed'), 'overall-plan');
  assert.deepEqual(params('premerge'), { hook: 'premerge', commit: '=pr.head' });
  assert.equal(next('premerge'), 'github-checks');
  assert.equal(next('github-checks'), 'delivery-choice');
  assert.deepEqual(params('ready'), { DELIVERY: '=inputs.delivery', PREMERGE_RUNS: '=premerge.runs', route: undefined, memberReady: undefined });
  assert.deepEqual(params('req').DELIVERY, '=inputs.delivery', '开工时核对所属需求交付');
  for (const [boundary, task, step] of [['checks-failed', 'checks-feedback', '项目检查'], ['premerge-failed', 'premerge-feedback', '合并前检查'], ['github-checks-failed', 'github-feedback', 'GitHub 检查']]) {
    assert.equal(nodes[boundary].eventDefinitions[0].$type, 'bpmn:ErrorEventDefinition');
    assert.equal(next(boundary), task);
    assert.deepEqual(params(task), { STEP: step });
    assert.equal(next(task), 'resume', `${step}失败回到进行中`);
  }
  // 整体评审：「定整体评审」说评才调一次 review-commit（一位整体评审者，评整条需求分支，不增量复评）；评不评、评没评成都经过「整理整体评审」。
  assert.deepEqual(params('overall-plan'), { REVIEWER: '=inputs.overallReviewer != null', route: undefined, review: undefined, evidence: undefined });
  // 评审之前核对版本：变了回到进行中，不评一个已经不是 PR 上的版本（直审也一样）。
  for (const leadDirectReview of [false, true]) assert.equal(route('overall-choice', { inputs: { leadDirectReview }, 'overall-plan': { route: 'progress' } }), 'resume');
  assert.equal(route('overall-choice', { inputs: { leadDirectReview: true }, 'overall-plan': { route: 'pass' } }), 'lead-plan');
  assert.equal(route('overall-choice', { inputs: { leadDirectReview: false }, 'overall-plan': { route: 'pass', review: true } }), 'overall-call');
  assert.equal(route('overall-route', { inputs: { leadDirectReview: false }, overall: { route: 'progress' } }), 'resume', '评审之后版本变了：不限直审都回到进行中');
  assert.equal(next('overall-plan'), 'overall-choice');
  for (const [review, target] of [[true, 'overall-call'], [false, 'overall']]) assert.equal(route('overall-choice', { 'overall-plan': { review } }), target);
  assert.equal(nodes['overall-call'].calledElement, 'review-commit');
  assert.deepEqual(params('overall-call'), { base: '=pr.base', head: '=pr.head', task: '=pr.task', reviewer: '=inputs.overallReviewer', evidence: '=overall-plan.evidence' });
  assert.equal(nodes['overall-failed'].attachedToRef.id, 'overall-call');
  assert.deepEqual([next('overall-failed'), next('overall-lost'), next('overall-call'), next('overall-reviewed')], ['overall-lost', 'overall', 'overall-reviewed', 'overall']);
  assert.deepEqual(params('overall-reviewed'), { DECISION: '=overall-call.decision', FINDINGS: '=overall-call.findings', LINE: '=overall-call.line', REPORT: '=overall-call.report' });
  assert.deepEqual(params('overall'), { SUMMARY: '=pr.summary', AUTO: '=inputs.autoMerge', route: undefined, summary: undefined, auto: undefined, review: undefined, note: undefined, overridden: undefined });
  for (const [value, target] of [['review', 'review'], ['accept', 'acceptance-choice']]) assert.equal(route('overall-route', { overall: { route: value } }), target);
  for (const id of ['overall-round', 'reviews', 'overall-triage', 'overall-fix', 'overall-rounds', 'reviewed']) assert.ok(!nodes[id], `${id} 已删`);
  assert.equal(nodes.review.assignee, undefined);
  assert.deepEqual(values(nodes.review).map(v => [v.id, v.name]), [['continue', '继续验收'], ['progress', '回到进行中']]);
  assert.equal(route('after-review', { 'review-result': { route: 'progress' } }), 'resume');
  // 继续验收回到「整理整体评审」（写进带问题放行、重算 auto）；带着必须修继续却没写理由回到这张卡。
  assert.equal(route('after-review', { 'review-result': { route: 'continue' } }), 'overall');
  assert.equal(route('after-review', { 'review-result': { route: 'review' } }), 'review');
  assert.deepEqual(params('review-result'), { REVIEW: '=review', route: undefined, feedback: undefined });
  assert.match(nodes.review.documentation[0].text, /还有必须修时选「继续验收」就是带问题放行：备注必填，写明放行理由[\s\S]*不会自动合并/);
  const feedbackLine = /\{\{(if review-result\.feedback[^}]*)\}\}$/.exec(nodes.review.documentation[0].text.trimEnd())[1];
  assert.deepEqual([evaluate(feedbackLine, {}).value, evaluate(feedbackLine, { 'review-result': { feedback: '' } }).value, evaluate(feedbackLine, { 'review-result': { feedback: '要写理由' } }).value], ['', '', '\n要写理由']);
  // 批准卡：带问题放行时状态写明，等用户确认。
  assert.equal(evaluate(nodes.approve.status.slice(1), { overall: { overridden: true } }).value, '评审要求修改（主 Agent 带问题放行）：等你确认合并');
  assert.equal(evaluate(nodes.approve.status.slice(1), { overall: { overridden: false } }).value, '检查通过：等你批准合并');
  for (const [devices, delivery, target] of [[true, '', 'lane-attempt'], [false, '', 'premerge'], [true, 'deliver-1', 'premerge']]) {
    assert.equal(route('acceptance-choice', { inputs: { devices, delivery } }), target);
  }
  assert.equal(route('acceptance-route', { acceptance: { route: 'return' } }), 'resume');
  assert.equal(route('acceptance-route', { acceptance: { route: 'passed' } }), 'tell-device');
  const tell = (field, extra = {}) => evaluate(params('tell-device')[field].slice(1), { req: { title: '输入框' }, run: { id: 'run-1' }, pr: { head: 'head-1' }, inputs: { delivery: '' }, ...extra }).value;
  // 按之后的实际去向说：先跑合并前检查与 GitHub 检查，之后归属需求交付的进交付验收，自动合并（overall.auto）的直接合并，其余等用户批准合并。
  assert.equal(tell('text', { overall: { auto: false } }), '需求「输入框」：用户设备验收通过，接下来跑合并前检查与 GitHub 检查，通过后等用户批准合并。');
  assert.equal(tell('text', { overall: { auto: true } }), '需求「输入框」：用户设备验收通过，接下来跑合并前检查与 GitHub 检查，通过后流程自动合并。');
  assert.equal(tell('text', { inputs: { delivery: 'deliver-1' }, overall: { auto: true } }), '需求「输入框」：用户设备验收通过，接下来跑合并前检查与 GitHub 检查，通过后进入需求交付验收。');
  assert.equal(tell('key'), 'run-1:device:head-1');
  assert.equal(next('tell-device'), 'premerge');
  const passed = { 'github-checks': { route: 'pass' } };
  assert.equal(route('delivery-choice', { inputs: { delivery: '' }, ...passed }), 'auto-merge-choice');
  assert.equal(route('auto-merge-choice', { inputs: { delivery: '' }, ...passed }), 'joiners');
  assert.equal(route('delivery-choice', { inputs: { delivery: 'deliver-1' }, ...passed }), 'ready');
  assert.equal(route('delivery-choice', { inputs: { delivery: 'deliver-1' }, 'github-checks': { route: 'progress' } }), 'resume', '版本变了：作废这一版');
  assert.equal(route('delivery-choice', { inputs: { delivery: '' }, overall: { auto: true }, 'github-checks': { route: 'progress' } }), 'resume');
  assert.equal(route('auto-merge-choice', { inputs: { delivery: '' }, overall: { auto: true }, ...passed }), 'merge');
  assert.equal(route('ready-route', { ready: { route: 'progress' } }), 'resume');
  assert.equal(route('ready-route', { ready: { route: 'ready' } }), 'delivery');
  // 待交付只有两个选项：退回修改、确认已合并；没有从它到合并（写 GitHub 的）步骤的路，确认已合并只经只读核对结束。
  assert.deepEqual(values(nodes.delivery).map(v => [v.id, v.name]), [['revise', '退回修改'], ['acknowledge-merged', '确认已合并']]);
  for (const [value, target] of [['delivery', 'delivery'], ['progress', 'resume'], ['acknowledge', 'acknowledged']]) assert.equal(route('after-delivery', { 'delivery-result': { route: value } }), target);
  assert.deepEqual(elements.filter(e => e.targetRef === nodes.merge).map(e => e.sourceRef.id).sort(), ['after-approval', 'auto-merge-choice'], '只有独立交付的批准与自动合并到合并步骤');
  const reach = (from, seen = new Set()) => { if (!seen.has(from)) { seen.add(from); for (const e of elements) if (e.sourceRef === nodes[from] && e.targetRef) reach(e.targetRef.id, seen); } return seen; };
  const delivering = reach('delivery');
  assert.deepEqual(elements.filter(e => e.sourceRef === nodes['acknowledged-route']).map(e => e.targetRef.id).sort(), ['delivered', 'delivery', 'resume'], '确认已合并的出路只有结束、回待交付、回进行中，没有写合并的路');
  for (const [value, target] of [['done', 'delivered'], ['retry', 'delivery'], ['revise', 'resume']]) assert.equal(route('acknowledged-route', { acknowledged: { route: value } }), target, value);
  const retryCard = evaluate([...nodes.delivery.documentation[0].text.matchAll(/{{(.*?)}}/g)].map(m => m[1]).find(e => e.includes('acknowledged')), { acknowledged: { route: 'retry', feedback: '还没合并' } }).value;
  assert.equal(retryCard, '还没合并', '重试的说明写在待交付卡上');
  assert.equal(nodes.delivered.$type, 'bpmn:EndEvent');
  assert.deepEqual(values(nodes.delivered).map(v => [v.name, v.value]), [['pr', '=pr.url'], ['commit', '=acknowledged.commit'], ['notify', 'true'], ['afterMerge', '没有运行合并后的流程，没有什么要再等的']]);
  assert.deepEqual(params('acknowledged'), { route: undefined, feedback: undefined, commit: undefined });
  assert.ok(delivering.has('resume'), '退回修改回到进行中');
  assert.ok(!['merge', 'joiners', 'merged-joiners', 'approve'].some(id => [...delivering].filter(n => !reach('resume').has(n)).includes(id)), '待交付自己没有通到合并步骤的路');
  // 批准卡：勾选项是项目在需求分支 head 上加入挂点 merged 的流程，卡上只有数据，不写引导。
  assert.equal(nodes.joiners.action, 'hook-joiners');
  assert.deepEqual(params('joiners'), { hook: 'merged', commit: '=pr.head' });
  // 列出的加入者先经 merged-joiners 整理（本运行有 v1 泳道记录时去掉 preview-lane-reclaim），批准卡、读取批准与结束时的名字都用整理后的列表。
  assert.equal(next('joiners'), 'merged-joiners');
  assert.deepEqual(params('merged-joiners'), { LIST: '=joiners.list', list: undefined });
  assert.match(nodes['merged-joiners'].script, /develop\.mjs" merged-joiners$/);
  assert.equal(next('merged-joiners'), 'approve');
  assert.equal(nodes.approve.assignee, 'user');
  assert.deepEqual(values(nodes.approve).map(v => [v.id, v.note]), [['merge', undefined], ['stop', undefined]]);
  assert.deepEqual(values(nodes.approve)[0].options.map(o => [o.$type, o.value ?? o.id, o.default]), [['coda:OptionList', '=merged-joiners.list', undefined], ['coda:Option', 'notify', 'true']]);
  const face = nodes.approve.documentation[0].text;
  // 汇总之后用分隔线隔开检查与 PR 两行，写法同 review 插件的批准卡。
  assert.ok(face.includes('{{overall.summary}}\n\n---\n\n- **检查**：{{if inputs.devices then "设备验收、" else ""}}项目检查、合并前检查、GitHub 检查已通过{{overall.note}}\n- **PR**：{{pr.url}}'), face);
  // 汇总：「整理整体评审」每次都经过，用它的（评过有小问题、原有问题时带上）。
  for (const card of [face, nodes.delivery.documentation[0].text]) assert.deepEqual([...card.matchAll(/{{(.*?)}}/g)].map(m => m[1]).filter(e => e.includes('summary')), ['overall.summary']);
  assert.doesNotMatch(face, /勾选|默认|发布说明|暂不合并|部署/);
  const envs = id => Object.fromEntries(values(nodes[id]).filter(v => v.$type === 'coda:Env').map(v => [v.name, v.value]));
  const outputs = id => values(nodes[id]).filter(v => v.$type === 'coda:Output').map(v => v.name);
  assert.deepEqual(envs('approval-result'), { APPROVAL: '=approve', JOINERS: '=merged-joiners.list' });
  assert.deepEqual(outputs('approval-result'), ['route', 'only', 'picked', 'inputs', 'missing', 'asks', 'needs']);
  for (const [value, target] of [['stop', 'resume'], ['merge', 'merge']]) assert.equal(route('after-approval', { 'approval-result': { route: value } }), target);
  assert.equal(route('after-merge', { merge: { route: 'conflict' } }), 'resume');
  assert.equal(route('after-merge', { merge: { route: 'merged' } }), 'sync-local');
  assert.ok(!elements.some(e => e.id === 'stopped'), '暂不合并不再结束运行');
  for (const id of ['kinds', 'write-notes', 'notes-result', 'deploy', 'publish-preview', 'publish-release']) assert.ok(!nodes[id], id);

  // 合并后：只有独立交付到这里，只跑勾了的，没写的文字先交主 Agent 逐项写（成员需求运行不合并）。
  for (const delivery of ['']) for (const only of ['[]', '["deploy","publish-preview"]']) for (const missing of ['', 'notes']) {
    const visited = [], context = { inputs: { delivery }, 'approval-result': { only, missing } };
    let step = 'merged-choice';
    while (nodes[step].$type !== 'bpmn:EndEvent') {
      visited.push(step);
      step = nodes[step].$type === 'bpmn:ExclusiveGateway' ? route(step, context) : next(step);
    }
    const runs = !delivery && only !== '[]';
    assert.deepEqual(visited.filter(id => !nodes[id].$type.endsWith('Gateway')), runs ? [...(missing ? ['fill'] : []), 'merged-inputs', 'run-merged', 'after-run'] : [], `${delivery}|${only}|${missing}`);
    assert.equal(step, runs ? 'done' : 'done-none', `${delivery}|${only}|${missing}`);
  }
  const loop = nodes.fill.loopCharacteristics;
  assert.deepEqual([loop.isSequential, loop.inputElement], [true, 'input']);
  assert.deepEqual(evaluate(loop.inputCollection.slice(1), { 'approval-result': { missing: 'notes,extra' } }).value, ['notes', 'extra']);
  assert.equal(nodes.fill.assignee, undefined, '交主 Agent');
  assert.deepEqual(values(nodes.fill).map(v => [v.id, v.note]), [['done', 'required'], ['skip', undefined]]);
  const asked = [...nodes.fill.documentation[0].text.matchAll(/{{(.*?)}}/gs)].find(m => m[1].includes('loopCounter'))[1];
  assert.equal(evaluate(asked, { 'approval-result': { asks: '「发布说明」：发布预览版要\n「别的」：部署要' }, loopCounter: 2 }).value, '「别的」：部署要');
  assert.deepEqual(envs('merged-inputs'), { INPUTS: '=approval-result.inputs', MISSING: '=approval-result.missing', ASKS: '=approval-result.asks', FILLS: '=fill', NEEDS: '=approval-result.needs', ONLY: '=approval-result.only' });
  assert.equal(route('left', { 'merged-inputs': { only: '["deploy"]' } }), 'run-merged');
  assert.deepEqual(params('run-merged'), { hook: 'merged', only: '=merged-inputs.only', commit: '=merge.commit', inputs: '=merged-inputs.inputs' });
  assert.deepEqual(elements.filter(e => e.action === 'run-workflows').map(e => e.id), ['abandoned-flows', 'abandoned-own-flows', 'prebuild', 'checks', 'lane-reclaim', 'premerge', 'run-merged']);
  for (const [auto, notify] of [[true, false], [false, false], [false, true]]) {
    assert.equal(evaluate(nodes.done.notify.slice(1), { overall: { auto }, approve: { options: { notify } } }).value, auto || notify);
  }
  // 结束时交给发起会话的 afterMerge 写明合并后流程的结果：跑了的是 after-run 写的一句，没跑的各条路都到 done-none；两个结束输出的名字一样（同上一块的简易开发）。
  assert.deepEqual(values(nodes.done).map(v => v.name), ['pr', 'commit', 'notify', 'afterMerge', 'localSync', 'lanes']);
  assert.deepEqual(values(nodes['done-none']).map(v => v.name), ['pr', 'commit', 'notify', 'afterMerge', 'localSync', 'lanes']);
  // 未收完的泳道由合并步骤写出（done、done-none 都在它之后）。
  for (const end of ['done', 'done-none']) assert.equal(params(end).lanes, '=merge.lanes', end);
  assert.ok('lanes' in params('merge'));
  assert.equal(values(nodes.done).find(v => v.name === 'afterMerge').value, '=after-run.line');
  assert.equal(values(nodes['done-none']).find(v => v.name === 'afterMerge').value, '没有运行合并后的流程，没有什么要再等的');
  assert.deepEqual(params('after-run'), { RUNS: '=run-merged.runs', JOINERS: '=merged-joiners.list', line: undefined });
  assert.deepEqual(elements.filter(e => e.targetRef === nodes.done).map(e => e.sourceRef.id), ['after-run'], '只有跑了合并后的流程才到 done');
  // 流程只定位置，不写 Ultra 或模型的知识。
  assert.doesNotMatch(workflow, /ultra|codex|claude|kimi|grok|opencode|cursor|gpt|sonnet|opus|haiku|gemini/i);
  assert.doesNotMatch(workflow, /squash 合并/, '进目标分支用合并提交');
});

// 跟上目标分支（sync-base / sync-resolve）：真 Git 小仓库，需求分支与 main 各自前进。
const parents = (f, commit) => f.git('rev-list', '--parents', '-n', '1', commit).split(' ').slice(1);

test('跟上目标分支：需求分支已包含目标分支不动；需求分支是它的祖先就快进；分叉能干净合并就推保留双亲的合并提交，汇总列出它', t => {
  const f = fixture(t); f.run('branch'); f.progress('submit', '汇报');
  const sync = (extra = {}) => f.run('sync-base', { FIXER: 'true', ...extra }).outputs.route;
  assert.equal(sync(), 'pr');
  assert.equal(f.remote('req/run-1'), f.remote('main'), '刚建的需求分支就是目标分支');
  const landed = f.land('one', 'first');
  assert.equal(sync(), 'pr');
  assert.equal(f.remote('req/run-1'), landed, '已包含：不动');

  const f2 = fixture(t); f2.run('branch'); f2.progress('submit', '汇报');
  const main = f2.advanceMain('two', 'main moved');
  assert.equal(f2.run('sync-base', { FIXER: 'false' }).outputs.route, 'pr');
  assert.equal(f2.remote('req/run-1'), main, '快进到目标分支');
  assert.equal(f2.state().pushed, undefined, '快进没有流程自己做的提交');

  const landedHead = f.land('three', '块'), base = f.advanceMain('four', 'main');
  assert.equal(sync({ FIXER: 'false' }), 'pr', '干净合并不需要执行者');
  const merged = f.remote('req/run-1');
  assert.deepEqual(parents(f, merged), [landedHead, base], '需求分支在前、目标分支在后');
  assert.equal(f.git('show', '-s', '--format=%s', merged), '合并 main 到 req/run-1');
  assert.equal(f.git('ls-tree', '--name-only', merged).split('\n').sort().join(','), 'base,four,one,three');
  assert.deepEqual(f.state().pushed, [{ commit: merged, subject: '合并 main 到 req/run-1', why: '跟上 main' }]);
  const summary = f.run('pr').outputs.summary;
  assert.ok(summary.includes(`### 块\n- \`${landed.slice(0, 12)}\` 块 one\n- \`${landedHead.slice(0, 12)}\` 块 three\n\n### 流程直接推到需求分支的提交\n- \`${merged.slice(0, 12)}\` 合并 main 到 req/run-1（跟上 main）\n\n### 改动 · `), summary);
  assert.equal(f.state().head, merged, '之后的检查跑在新 head 上');
});

test('从头重跑 branch：保留流程直推的记录，之后的汇总仍把它们列在「流程直接推到需求分支的提交」里，不列成块', t => {
  const f = fixture(t); f.run('branch'); f.progress('submit', '汇报');
  const landed = f.land('one', 'first'), base = f.advanceMain('two', 'main');
  assert.equal(f.run('sync-base', { FIXER: 'false' }).outputs.route, 'pr');
  const merged = f.remote('req/run-1'), pushed = f.state().pushed;
  assert.equal(pushed.length, 1);
  f.run('branch');
  assert.deepEqual(f.state().pushed, pushed, '重跑不丢记录');
  assert.equal(f.state().feedback, '', '其余照旧重置');
  const summary = f.run('pr').outputs.summary;
  assert.ok(summary.includes(`### 块\n- \`${landed.slice(0, 12)}\` 块 one\n\n### 流程直接推到需求分支的提交\n- \`${merged.slice(0, 12)}\` 合并 main 到 req/run-1（跟上 main）\n\n### 改动 · `), summary);
});

test('跟上目标分支有冲突：没填执行者带着冲突文件回到进行中；填了就交执行者从需求分支 head 合并，两端都包含才推送', t => {
  const f = fixture(t); f.run('branch'); f.progress('submit', '汇报');
  const landedHead = f.land('shared', '块 side'), base = f.advanceMain('shared', 'main side');
  assert.equal(f.run('sync-base', { FIXER: 'false' }).outputs.route, 'progress');
  const text = f.reason();
  for (const part of ['有冲突', '- shared', '没填开工执行者', '选「跟上目标分支」派一块（备注最前面写执行者）']) assert.ok(text.includes(part), part);
  assert.equal(f.remote('req/run-1'), landedHead, '需求分支不动');

  f.progress('submit', '汇报');
  assert.equal(f.run('sync-base', { FIXER: 'true' }).outputs.route, 'resolve');
  f.task({ merge: 'main', file: 'shared', text: 'both', answer: '解好了', subject: '合并 main' });
  assert.equal(f.run('sync-resolve', { EXECUTOR: JSON.stringify({ agent: 'codex', model: 'm1' }) }).outputs.route, 'pr');
  const call = f.agentCalls()[0], resolved = f.remote('req/run-1');
  assert.deepEqual(call.args.slice(0, 8), ['--commit', landedHead, '--title', '输入框：跟上 main', '--agent', 'codex', '--model', 'm1']);
  for (const part of ['不再委派', '- shared', `git merge ${base}`, '不要变基', '顺延需求分支这边的']) assert.ok(call.prompt.includes(part), part);
  assert.deepEqual(parents(f, resolved), [landedHead, base]);
  assert.deepEqual(f.state().pushed.map(p => [p.commit, p.why]), [[resolved, '跟上 main，执行者解冲突']]);

  // 执行者没有把目标分支合并进来：不推送，回到进行中。
  const f2 = fixture(t); f2.run('branch'); f2.progress('submit', '汇报');
  const landed2 = f2.land('shared', '块 side'); f2.advanceMain('shared', 'main side');
  f2.run('sync-base', { FIXER: 'true' });
  f2.task({ file: 'other', answer: '没合' });
  assert.equal(f2.run('sync-resolve', { EXECUTOR: JSON.stringify({ agent: 'codex' }) }).outputs.route, 'progress');
  assert.match(f2.reason(), /执行者没有把 main .* 合并进需求分支[\s\S]*没合/);
  assert.equal(f2.remote('req/run-1'), landed2);
});

test('流程推需求分支被拒（需求分支被别人推进了）：不重试、不覆盖，带着原因回到进行中；需求分支没动的推送失败保留退出码', t => {
  const f = fixture(t); f.run('branch'); f.progress('submit', '汇报');
  const landedHead = f.land('shared', '块 side'); f.advanceMain('shared', 'main side');
  f.run('sync-base', { FIXER: 'true' });
  // 别人推进了需求分支：执行者解冲突期间需求分支前进一个提交。
  f.git('switch', '-q', '--detach', landedHead); writeFileSync(join(f.work, 'other'), 'other'); f.git('add', 'other'); f.git('commit', '-qm', 'other');
  const other = f.git('rev-parse', 'HEAD');
  f.task({ advance: other, merge: 'main', file: 'shared', text: 'both', answer: '解好了' });
  assert.equal(f.run('sync-resolve', { EXECUTOR: JSON.stringify({ agent: 'codex' }) }).outputs.route, 'progress');
  assert.equal(f.remote('req/run-1'), other, '别人的提交还在');
  for (const part of ['被拒', `需求分支已不是 ${landedHead}`, '流程没有覆盖', '重新提交验收']) assert.ok(f.reason().includes(part), part);
  assert.equal(f.state().pushed, undefined);

  // 服务端拒收、需求分支没动：不是被推进了，保留原退出码。
  const f2 = fixture(t); f2.run('branch'); f2.progress('submit', '汇报');
  f2.land('one', '块'); f2.advanceMain('two', 'main');
  const hook = join(f2.origin, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n'); chmodSync(hook, 0o755);
  assert.deepEqual(f2.run('sync-base', { FIXER: 'true' }, 1).outputs, {});
});

test('执行者合并目标分支失败：会话记进运行状态，再跑接回它、先核对现场；接不回（没有会话 ID）才从需求分支 head 新开一次', t => {
  const f = fixture(t); f.run('branch'); f.progress('submit', '汇报');
  const head = f.land('shared', 'branch side'), base = f.advanceMain('shared', 'main side'), executor = { EXECUTOR: JSON.stringify({ agent: 'codex' }) };
  f.run('sync-base', { FIXER: 'true' });
  f.task({ merge: 'main', file: 'shared', text: 'both', answer: '解到一半', exit: 1 });
  f.run('sync-resolve', executor, 1);
  assert.equal(f.state().sync.session, 'worker-1');
  assert.equal(f.remote('req/run-1'), head, '失败不推送');
  f.task({ noCommit: true, answer: '解好了' });
  assert.equal(f.run('sync-resolve', executor).outputs.route, 'pr');
  const resumed = f.agentCalls()[1];
  assert.deepEqual(resumed.args.slice(0, 2), ['--continue', 'worker-1']);
  for (const part of ['不再委派', '上一次没有正常结束', 'git status', '原任务：', `git merge ${base}`]) assert.ok(resumed.prompt.includes(part), part);
  assert.deepEqual(parents(f, f.remote('req/run-1')), [head, base], '上次做好的合并提交推到需求分支');

  const f2 = fixture(t); f2.run('branch'); f2.progress('submit', '汇报');
  const head2 = f2.land('shared', 'branch side'), base2 = f2.advanceMain('shared', 'main side');
  f2.run('sync-base', { FIXER: 'true' });
  f2.task({ merge: 'main', file: 'shared', text: 'both', answer: '解到一半', exit: 1 });
  f2.run('sync-resolve', executor, 1);
  f2.task({ lost: true, merge: 'main', file: 'shared', text: 'both', answer: '重新解好了' });
  assert.equal(f2.run('sync-resolve', executor).outputs.route, 'pr');
  const calls = f2.agentCalls();
  assert.deepEqual(calls.map(c => c.args[0]), ['--commit', '--continue', '--commit'], '接不回只新开一次');
  assert.deepEqual(calls[2].args.slice(0, 2), ['--commit', head2]);
  assert.ok(!calls[2].prompt.includes('上一次没有正常结束'), '新开的会话不用核对现场');
  assert.equal(f2.state().sync.session, undefined);
  assert.deepEqual(parents(f2, f2.remote('req/run-1')), [head2, base2]);
});

test('执行者做完、推需求分支因网络失败退出：会话 ID 已落盘，再跑接回同一会话推送，不另开', t => {
  const executor = { EXECUTOR: JSON.stringify({ agent: 'codex' }) };
  // 服务端拒收、需求分支没动：推送失败保留退出码（同网络失败），去掉钩子后再跑。
  const block = f => { const hook = join(f.origin, 'hooks', 'pre-receive'); writeFileSync(hook, '#!/bin/sh\nexit 1\n'); chmodSync(hook, 0o755); return () => rmSync(hook); };

  const f = fixture(t); f.run('branch'); f.progress('submit', '汇报');
  const head = f.land('shared', 'branch side'), base = f.advanceMain('shared', 'main side');
  f.run('sync-base', { FIXER: 'true' });
  let unblock = block(f);
  f.task({ merge: 'main', file: 'shared', text: 'both', answer: '解好了' });
  f.run('sync-resolve', executor, 1);
  assert.equal(f.state().sync.session, 'worker-1', '推送前已记下会话');
  assert.equal(f.remote('req/run-1'), head);
  unblock();
  f.task({ noCommit: true, answer: '已经解好了' });
  assert.equal(f.run('sync-resolve', executor).outputs.route, 'pr');
  assert.deepEqual(f.agentCalls().map(c => c.args.slice(0, 2)), [['--commit', head], ['--continue', 'worker-1']]);
  assert.deepEqual(parents(f, f.remote('req/run-1')), [head, base]);
  assert.equal(f.state().sync.session, undefined, '推送成功后清掉');
});

// 从 from 走到 stops 之一：网关按 context 分流（并行网关走检查那一支），其余走唯一的出口；返回经过的节点，最后一个是停下的。
const walk = ({ nodes, route, next }, from, context, stops) => {
  const visited = [from];
  while (!stops.includes(visited.at(-1))) {
    const step = visited.at(-1);
    visited.push(step === 'pr-fork' ? 'reuse-checks' : nodes[step].$type === 'bpmn:ExclusiveGateway' ? route(step, context) : next(step));
  }
  return visited;
};

test('提交验收的顺序：跟上目标分支、开 PR、项目检查、整体评审、设备验收、合并前检查、GitHub 检查，最后待交付、批准或自动合并', async () => {
  const flow = await definition();
  const order = ['sync', 'pr', 'checks', 'overall-plan', 'overall-call', 'overall', 'acceptance', 'premerge', 'github-checks'];
  const context = { 'progress-result': { route: 'submit' }, sync: { route: 'pr' }, pr: { checked: false }, 'overall-plan': { review: true }, overall: { route: 'accept', auto: false },
    inputs: { devices: true, delivery: '' }, acceptance: { route: 'passed' } };
  const visited = walk(flow, 'after-progress', context, ['approve', 'delivery', 'merge']);
  assert.deepEqual(visited.filter(id => order.includes(id)), order, visited.join(' → '));
  assert.equal(visited.at(-1), 'approve');
  // 同一 head 的项目检查复用，评审时检查已有结论；没评也一样往下走，合并前检查仍在设备验收之后。
  const reused = walk(flow, 'pr', { ...context, pr: { checked: true }, 'overall-plan': { review: false } }, ['approve']);
  assert.deepEqual(reused.filter(id => order.includes(id)), ['pr', 'overall-plan', 'overall', 'acceptance', 'premerge', 'github-checks']);
  // 有必须修：先交主 Agent；继续验收回到「整理整体评审」（那时 route 为 accept），才接着走设备验收和合并前检查；回到进行中就不跑。
  const escalated = { ...context, overall: { route: 'review', auto: false } };
  assert.deepEqual(walk(flow, 'overall', escalated, ['review']), ['overall', 'overall-route', 'review']);
  assert.deepEqual(walk(flow, 'review', { ...escalated, 'review-result': { route: 'continue' } }, ['overall']).at(-1), 'overall');
  assert.deepEqual(walk(flow, 'overall', context, ['approve']).filter(id => order.includes(id)), ['overall', 'acceptance', 'premerge', 'github-checks']);
  assert.deepEqual(walk(flow, 'overall', { ...escalated, 'review-result': { route: 'progress' } }, ['resume', 'premerge']).at(-1), 'resume');
});

test('自动合并：开了且这次运行的整体评审没出过必须修（overall.auto）就在合并前检查和 GitHub 检查之后直接合并、不跑合并后的流程；出过必须修照常出批准卡；成员运行照旧进待交付', async () => {
  const flow = await definition(), { nodes, values, route } = flow;
  const stops = ['merge', 'approve', 'delivery'];
  const at = (auto, inputs = {}) => walk(flow, 'overall-route', { overall: { route: 'accept', auto }, inputs: { devices: false, delivery: '', ...inputs }, acceptance: { route: 'passed' }, 'github-checks': { route: 'pass' } }, stops);
  const merged = at(true);
  assert.deepEqual([merged.at(-1), merged.includes('premerge'), merged.includes('github-checks'), merged.includes('joiners')], ['merge', true, true, false]);
  assert.equal(at(true, { devices: true }).at(-1), 'merge', '设备验收通过之后');
  assert.equal(at(false).at(-1), 'approve', '出过必须修');
  assert.equal(at(true, { delivery: 'deliver-1' }).at(-1), 'delivery');
  // 判定只在「整理整体评审」的 auto；收尾各处只引用它。
  for (const text of [nodes['auto-merge-needed'].conditionExpression.body, nodes['merged-only'].conditionExpression.body, nodes.done.notify, values(nodes.done).find(v => v.name === 'notify').value]) {
    assert.ok(text.includes('overall.auto = true') && !text.includes('inputs.autoMerge'), text);
  }
  // 自动合并后不跑合并后的流程（哪怕留着之前批准卡的答复），照常通知。
  const stale = { approve: { options: { notify: false } }, 'approval-result': { only: '["deploy"]', missing: '' }, inputs: { delivery: '' } };
  assert.equal(route('merged-choice', { ...stale, overall: { auto: true } }), 'done-none');
  assert.equal(route('merged-choice', { ...stale, overall: { auto: false } }), 'fill-choice');
  for (const expression of ['done', 'done-none'].flatMap(id => [nodes[id].notify, values(nodes[id]).find(v => v.name === 'notify').value])) {
    assert.equal(evaluate(expression.slice(1), { ...stale, overall: { auto: true } }).value, true);
    assert.equal(evaluate(expression.slice(1), { ...stale, overall: { auto: false } }).value, false, '批准卡上没勾通知');
  }
});

// 假宿主：照流程定义从开始走到结束。网关按 FEEL 分流（并行网关走检查那一支），脚本步骤真跑 develop.mjs（env 照 coda:env 求值、输出照引擎转布尔），
// 人工任务按引擎展开文字后交给 answers 里的函数答，调用的流程和服务步骤也由 answers 给结果（没给的服务步骤当作成功、没有输出）。
async function host(f, inputs, message, answers, session, sessionAgentImpl) {
  const { nodes, values, route, next } = await definition();
  const context = { inputs, run: { id: 'run-1', message }, github: { event: { coda: { session, sessionAgentImpl } } } }, visited = [], cards = [];
  const value = v => (v.startsWith('=') ? evaluateTyped(v.slice(1), context) : v);
  const render = text => text.replace(/{{([\s\S]*?)}}/g, (_, e) => { const v = evaluateTyped(e, context); return v === null || v === undefined ? '' : String(v); });
  for (let step = 'start'; nodes[step].$type !== 'bpmn:EndEvent';) {
    const node = nodes[step], type = node.$type;
    visited.push(step);
    if (type === 'bpmn:ScriptTask') {
      const env = Object.fromEntries(values(node).filter(v => v.$type === 'coda:Env').map(v => [v.name, value(v.value)]).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v ?? null)]));
      context[step] = typedOutputs(f.run(/develop\.mjs" (\S+)/.exec(node.script)[1], env).outputs);
    } else if (type === 'bpmn:UserTask') {
      const text = render(node.documentation[0].text);
      cards.push({ step, text });
      context[step] = answers[step](text);
    } else if (type === 'bpmn:CallActivity' || type === 'bpmn:ServiceTask') {
      const params = Object.fromEntries(values(node).filter(v => v.$type === 'coda:Param').map(v => [v.name, value(v.value)]));
      context[step] = answers[step]?.(params) ?? {};
    }
    step = step === 'pr-fork' ? 'reuse-checks' : type === 'bpmn:ExclusiveGateway' ? route(step, context) : next(step);
  }
  return { visited, cards, context };
}

test('假宿主走一遍：两块的需求提交验收，整体评审有必须修回到进行中，派块修好再提交验收在新 head 上重评，没有必须修了，合并前检查后出批准卡', async t => {
  const f = fixture(t);
  const pieces = [['块一', 'one'], ['块二', 'two'], ['修登录跳转', 'fix']];
  const progress = [
    { choice: 'piece', note: '块一\n做第一块' }, { choice: 'piece', note: '块二\n做第二块' }, { choice: 'submit', note: '做了什么\n- 输入框能输入\n需要你知道：无', options: { again: false } },
    { choice: 'piece', note: '修登录跳转\n只修整体评审的必须修 1' }, { choice: 'submit', note: '### 做了什么\n- 输入框能输入，登录跳转修好\n### 需要你知道\n无', options: { again: false } },
  ];
  let landed = 0, reviews = 0;
  const run = await host(f, { title: '输入框', devices: false, device: '', hold: '', delivery: '', executor: { agent: 'codex' }, executor2: null, reviewer: { agent: 'kimi' },
    overallReviewer: { agent: 'grok' }, autoMerge: true, base: '' }, '输入框可以输入', {
    progress: () => progress.shift(),
    piece: () => { const [title, file] = pieces[landed++]; return { commit: f.land(file, title, `${title}\n\nCoda-Piece: piece-${landed}`), run: `piece-${landed}` }; },
    checks: () => ({ runs: [{ workflow: 'test', state: 'succeeded', runId: 'c1' }] }),
    'overall-call': () => (reviews++ === 0
      ? { decision: 'REQUEST_CHANGES', line: '评审要求修改（REQUEST_CHANGES）', report: '评审原文', resolutions: '[]', head: f.state().head, base: f.remote('main'),
        findings: JSON.stringify([{ level: 'must', kind: 'correctness', title: '登录后停在空白页', location: 'app.mjs:3', detail: '' }, { level: 'nit', kind: 'style', title: '变量名', location: 'one:1', detail: '可以更短' }]) }
      : { decision: 'COMMENT', line: '评审通过（COMMENT）', report: '评审原文', resolutions: '[]', head: f.state().head, base: f.remote('main'),
        findings: JSON.stringify([{ level: 'nit', kind: 'style', title: '变量名', location: 'one:1', detail: '可以更短' }]) }),
    review: () => ({ choice: 'progress', note: '先修登录跳转' }),
    joiners: () => ({ list: [] }),
    approve: () => ({ choice: 'merge', options: { notify: true }, inputs: {} }),
  });
  const { visited, cards } = run;
  assert.equal(visited.filter(id => id === 'overall-call').length, 2, '第一次有必须修，改了代码（head 变了）在新 head 上重评');
  assert.deepEqual(visited.filter(id => ['overall-call', 'review', 'premerge', 'github-checks', 'approve', 'merge'].includes(id)), ['overall-call', 'review', 'overall-call', 'premerge', 'github-checks', 'approve', 'merge']);
  assert.ok(!visited.slice(0, visited.indexOf('review')).includes('premerge'), '有必须修回到进行中之前没跑合并前检查');
  const card = id => cards.find(c => c.step === id).text;
  const overallCard = card('review'), approveCard = card('approve'), backCard = cards.filter(c => c.step === 'progress')[3].text;
  for (const text of ['必须修 1 条：\n- 登录后停在空白页（app.mjs:3）\n小问题 1 条，原有问题 0 条。', `评审原文：${join(f.env.CODA_ARTIFACTS, 'overall-review-1.md')}`, '只有必须修才回到进行中派块修', '不把以后的需求提前做进来'])
    assert.ok(overallCard.includes(text), text);
  assert.ok(backCard.includes('整体评审后主 Agent 选了回到进行中。\n先修登录跳转\n整体评审的结论：'), backCard);
  // 第一次提交验收是旧的纯文本汇报，第二次照模板写了 ###：汇报都原样放在最前面，流程不另补标题。
  for (const text of ['### 做了什么\n- 输入框能输入，登录跳转修好\n### 需要你知道\n无\n\n### 块\n- [`', '<details>\n<summary>整体评审的小问题（1 条，没有修）</summary>\n\n- 变量名（one:1）', '\n\n---\n\n- **检查**：项目检查、合并前检查、GitHub 检查已通过，整条需求分支已整体评审']) assert.ok(approveCard.includes(text), text);
  t.diagnostic(`「整体评审结论」卡：\n${overallCard}`);
  t.diagnostic(`「批准合并」卡：\n${approveCard}`);
});

// 开工主会话：github.event.coda.session 是它的 Agent 组合（实例引用），sessionAgentImpl 是实现 ID；签核答复者的 agent 也是实现 ID。
const LEAD = { agent: instance('antigravity'), model: 'gemini-4-carbon-high' };
const RESPONDER = { kind: 'agent', threadId: 'thread-1', agent: 'antigravity' };
const startLead = (f, lead = LEAD, impl = 'antigravity') => f.run('branch', { LEAD_DIRECT_REVIEW: 'true', LEAD_SESSION: JSON.stringify(lead), LEAD_AGENT_IMPL: impl });
const recordSource = (f, commit, agent, extra = {}) => f.run('piece-landed', {
  COMMIT: commit, PIECE_RUN: 'piece-1', PIECE_SOURCE: JSON.stringify({ landed: commit, commits: [commit], agent, note: '交付说明\n已验证', ...extra }),
});
const prepareSignoff = f => {
  const pr = f.run('pr').outputs;
  if (pr.checked === 'false') f.run('checks-passed', { RUNS: JSON.stringify([{ workflow: 'unit', state: 'succeeded', runId: 'check-1' }]) });
  assert.equal(f.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'false');
  const plan = f.run('lead-plan').outputs;
  assert.match(plan.index, new RegExp(pr.base + '\\.\\.\\.' + pr.head));
  assert.match(plan.checks, /coda:\/\/workflow-runs\/check-1/);
  return { pr, plan };
};
const sign = (f, choice = 'approve', responder = RESPONDER, note = '核对了提交与检查结果。', extra = {}) => f.run('lead-signoff', {
  LEAD_SIGNOFF: JSON.stringify({ choice, responder, note }), ...extra,
}).outputs.route;

test('直审厂商映射按 Agent 与模型核对，代理、别名和远端降级', () => {
  const cases = [
    [{ ...LEAD, agent: 'antigravity' }, 'google'],
    [{ agent: 'antigravity', model: 'claude-opus-4-7' }, 'anthropic'],
    [{ agent: 'antigravity', model: 'gpt-oss-120b' }, 'openai'],
    [{ agent: 'antigravity' }, null],
    [{ agent: 'codex', model: 'gpt-6.2-sol', options: { 'service-tier': 'priority' } }, 'openai'],
    [{ agent: 'codex', model: 'gpt-6.2-sol', options: { provider: 'proxy' } }, null],
    [{ agent: 'codex', model: 'gpt-6.2-custom' }, null],
    [{ agent: 'codex', model: 'group/gpt-6.2-sol' }, null],
    [{ agent: 'antigravity', model: 'models/l-model-router-auto' }, null],
    [{ agent: 'open-code', model: 'gpt-6.2-sol' }, null],
    [{ agent: 'claude-sdk' }, 'anthropic'],
  ];
  for (const [{ agent, ...selection }, expected] of cases) assert.equal(vendorOf(agent, selection), expected, JSON.stringify(selection));
});

test('直审识别 Kimi 原生目录的六个精确 ID，保留旧模型匹配', () => {
  for (const model of ['kimi-k2', 'kimi-k2.5', 'kimi-k2-thinking',
    'kimi-code/kimi-for-coding', 'kimi-code/kimi-for-coding-highspeed', 'kimi-code/k3',
    'kimi-code/k3-256k', 'kimi-code/k3.1-pro', 'kimi-code/k3.1-pro-highspeed']) {
    assert.equal(vendorOf('kimi', { model }), 'moonshot', model);
  }
  for (const model of ['kimi-code/kimi-for-coding-fast', 'kimi-code/k3-512k', 'kimi-code/k3x1-pro',
    'kimi-code/k3.1-pro-highspeed-preview', 'k3.1-pro', 'proxy/kimi-code/k3']) {
    assert.equal(vendorOf('kimi', { model }), null, model);
  }
  assert.equal(vendorOf('codex', { model: 'kimi-code/k3' }), null);
  assert.equal(vendorOf('kimi', { model: 'gpt-6.2-sol' }), null);
  assert.equal(vendorOf(instance('kimi'), { model: 'kimi-code/k3' }), null, '实例引用不是实现 ID');
});

test('直审只识别已确认的 Fable、Grok Build Fast 和 Hydrogen ID，Ultracode 不改变 Claude 厂商', () => {
  const cases = [
    [{ agent: 'claude-sdk', model: 'claude-fable-5-1' }, 'anthropic'],
    [{ agent: 'claude-sdk', model: 'claude-fable-5-1[1m]', options: { ultracode: true } }, 'anthropic'],
    [{ agent: 'claude-sdk', options: { ultracode: false } }, 'anthropic'],
    [{ agent: 'claude-sdk', model: 'claude-fable-5-2' }, null],
    [{ agent: 'claude-sdk', model: 'claude-fable-5-1-preview' }, null],
    [{ agent: 'claude-sdk', model: 'claude-fable-5-1', options: { ultracode: true, provider: 'proxy' } }, null],
    [{ agent: 'claude-sdk', model: 'models/l-model-router-claude-fable-5-1', options: { ultracode: true } }, null],
    [{ agent: 'codex', model: 'gpt-6.2-sol', options: { ultracode: true } }, null],
    [{ agent: 'grok', model: 'grok-4.7-build-fast' }, 'xai'],
    [{ agent: 'grok', model: 'grok-4.8-build-fast' }, null],
    [{ agent: 'antigravity', model: 'gemini-4-hydrogen', options: { thought_level: 'xhigh' } }, 'google'],
    [{ agent: 'antigravity', model: 'gemini-4-hydrogen-preview' }, null],
    [{ agent: 'antigravity', model: 'grok-4.7-build-fast' }, null],
    [{ agent: 'grok', model: 'gemini-4-hydrogen' }, null],
  ];
  for (const [{ agent, ...selection }, expected] of cases) assert.equal(vendorOf(agent, selection), expected, JSON.stringify(selection));
});

test('直审走图：无评审插件，覆盖派块执行者、主会话签核、检查与自动合并', async t => {
  const f = fixture(t);
  const lead = { agent: instance('claude-sdk'), model: 'claude-fable-5-1[1m]', options: { ultracode: true } };
  const responder = { ...RESPONDER, agent: 'claude-sdk' };
  const executor = { agent: instance('kimi', true), model: 'kimi-code/k3.1-pro' };
  const inputs = { ...KICKOFF, title: '直审需求', base: '', leadDirectReview: true, autoMerge: true, delivery: '', devices: false };
  const progress = [
    { choice: 'piece', note: `执行者：${executor.agent}，模型 ${executor.model}\n补测试\n补登录跳转测试` },
    { choice: 'submit', note: '已完成登录跳转。' },
  ];
  const result = await host(f, inputs, '需求目标', {
    progress: () => progress.shift(),
    piece: chosen => {
      assert.equal(chosen.leadDirectReview, true);
      assert.equal(chosen.reviewer, null);
      assert.deepEqual(chosen.executor, executor);
      const commit = f.land('one', 'one', '块\n\nCoda-Piece: piece-1');
      return { commit, run: 'piece-1', reviewed: false, by: '', source: JSON.stringify({
        landed: commit, commits: [commit], agent: chosen.executor, note: '交付说明\n已验证', openMust: 0,
      }) };
    },
    checks: () => ({ runs: [{ workflow: 'unit', state: 'succeeded', runId: 'check-1' }] }),
    'lead-signoff': text => {
      assert.match(text, /reviewer、overallReviewer/);
      assert.match(text, /git diff --name-status -M/);
      assert.match(text, /coda:\/\/workflow-runs\/check-1/);
      return { choice: 'approve', note: '已核对固定 SHA 的改动。', responder };
    },
    'overall-call': () => assert.fail('未安装 review 插件'),
  }, lead, 'claude-sdk');
  const order = ['sync', 'pr', 'checks', 'lead-signoff', 'premerge', 'github-checks', 'merge'];
  assert.deepEqual(result.visited.filter(step => order.includes(step)), order);
  assert.ok(!result.visited.some(step => ['overall-call', 'approve', 'joiners', 'merged'].includes(step)));
  assert.equal(result.context.overall.auto, true);
  assert.deepEqual(f.state().signoff, { base: f.state().baseCommit, head: f.state().head,
    note: '已核对固定 SHA 的改动。', responder, heterogeneousCheck: { ok: true, leadVendor: 'anthropic' } });
  assert.ok(f.calls().some(c => c.args.includes('--match-head-commit') && c.args.includes(f.state().head)));
});

test('直审人工批准：关闭自动合并、主动上交、答复身份和来源异常、未关闭待修项', async t => {
  const f = fixture(t); startLead(f);
  const sha = f.land('one', 'one');
  recordSource(f, sha, { agent: instance('codex') }, { openMust: 1 });
  const { pr } = prepareSignoff(f);
  const overall = auto => f.run('overall', { AUTO: String(auto), SUMMARY: pr.summary }).outputs;
  const cases = [
    ['approve', RESPONDER, false, /未开启 autoMerge/],
    ['escalate', RESPONDER, true, /选择交用户批准/],
    ['approve', null, true, /宿主未提供认证/],
    ['approve', { kind: 'user', threadId: null }, true, /签核答复者不是开工主会话/],
    ['approve', { ...RESPONDER, threadId: 'parent-thread' }, true, /签核答复者不是开工主会话/],
    ['approve', { ...RESPONDER, agent: 'kimi' }, true, /签核答复者不是开工主会话/],
    ['approve', RESPONDER, true, /还有未关闭的待修项/],
  ];
  for (const [choice, responder, auto, reason] of cases) {
    f.run('overall-plan');
    f.run('lead-plan');
    assert.equal(sign(f, choice, responder), 'overall');
    const outputs = overall(auto);
    assert.equal(outputs.auto, 'false');
    assert.match(outputs.summary, reason);
    const flow = await definition();
    assert.equal(flow.route('auto-merge-choice', { inputs: { leadDirectReview: true }, overall: typedOutputs(outputs), 'github-checks': { route: 'pass' } }), 'joiners');
  }
});

test('直审按完整 PR 的 SHA 核对每个来源，包括同厂、未知模型与伪造 trailer', t => {
  const lead = { agent: instance('kimi'), model: 'kimi-code/k3-256k' };
  const cases = [
    [{ agent: instance('kimi'), model: 'kimi-code/k3.1-pro-highspeed' }, /同厂（moonshot）/],
    [{ agent: instance('kimi', true), model: 'kimi-code/k3.1-pro-highspeed' }, /同厂（moonshot）/],
    [{ agent: instance('codex'), model: 'proxy/model' }, /执行者厂商不明/],
    [{ agent: 'coda://agents/c0000000-0000-4000-8000-000000000000' }, /执行者厂商不明/],
    [{ agent: instance('codex', true), model: 'gpt-6.2-sol' }, /执行者与开工主 Agent 异厂/],
    [null, /缺少可核验的流程来源/],
  ];
  for (const [worker, reason] of cases) {
    const f = fixture(t); startLead(f, lead, 'kimi');
    recordSource(f, f.land('one', 'one'), { agent: instance('codex') });
    const head = f.land('two', 'two', '块\n\nCoda-Piece: piece-1');
    if (worker) recordSource(f, head, worker);
    const { plan } = prepareSignoff(f);
    assert.match(plan.sources, reason);
    assert.equal(sign(f, 'approve', { ...RESPONDER, agent: 'kimi' }), 'overall');
    assert.equal(f.run('overall', { AUTO: 'true' }).outputs.auto, String(/异厂/.test(plan.sources)));
  }
});

test('直审核对提交阶段的实际冲突解决者和纯 Git 同步提交', t => {
  const f = fixture(t); startLead(f);
  recordSource(f, f.land('shared', 'branch side'), { agent: instance('codex') });
  f.advanceMain('shared', 'main side');
  assert.equal(f.run('sync-base', { FIXER: 'true' }).outputs.route, 'resolve');
  f.task({ merge: 'main', file: 'shared', text: 'both', answer: '解好了' });
  assert.equal(f.run('sync-resolve', { EXECUTOR: JSON.stringify(LEAD) }).outputs.route, 'pr');
  const conflict = f.remote('req/run-1');
  assert.deepEqual(f.state().sources[conflict].agent, LEAD);
  assert.match(prepareSignoff(f).plan.sources, /同厂/);
  assert.equal(sign(f), 'overall');
  assert.equal(f.run('overall', { AUTO: 'true' }).outputs.auto, 'false');

  const clean = fixture(t); startLead(clean);
  recordSource(clean, clean.land('one', 'one'), { agent: instance('codex') });
  clean.advanceMain('unrelated', 'main side');
  assert.equal(clean.run('sync-base').outputs.route, 'pr');
  assert.equal(clean.state().sources[clean.remote('req/run-1')].cleanSync, true);
  assert.match(prepareSignoff(clean).plan.sources, /已核对提交来源/);
});

test('直审 base/head 漂移会作废签核与项目检查，合并前再核对', t => {
  for (const side of ['base', 'head']) {
    const f = fixture(t); startLead(f);
    recordSource(f, f.land('one', 'one'), { agent: instance('codex') });
    prepareSignoff(f);
    assert.equal(sign(f), 'overall');
    assert.equal(f.run('overall', { AUTO: 'true' }).outputs.auto, 'true');
    assert.equal(f.run('github-checks').outputs.route, 'pass');
    if (side === 'base') f.advanceMain('base-drift', 'main updated');
    else f.land('head-drift', 'branch updated');
    assert.equal(f.run('merge').outputs.route, 'conflict');
    assert.equal(f.state().signoff, undefined);
    assert.equal(f.state().checks, undefined);
    assert.match(f.reason(), /重新提交验收/);
    assert.ok(!f.calls().some(c => c.args[1] === 'merge'));
  }
});

test('目标分支在同步后开 PR 前推进，先同步新 base 再出直审签核卡', t => {
  const f = fixture(t); startLead(f);
  recordSource(f, f.land('one', 'one'), { agent: instance('codex') });
  assert.equal(f.run('sync-base').outputs.route, 'pr');
  f.advanceMain('two', 'main updated');
  f.run('pr');
  f.run('checks-passed', { RUNS: '[]' });
  f.run('overall-plan');
  assert.equal(f.run('lead-plan').outputs.route, 'progress');
  assert.match(f.reason(), /还未包含 PR 的目标提交/);
  assert.equal(f.state().checks, undefined);
});

test('直审退回修改后，对新 head 重新检查和签核，可重新获得自动合并资格', async t => {
  const f = fixture(t); startLead(f);
  recordSource(f, f.land('one', 'one'), { agent: instance('codex') });
  const { pr: before } = prepareSignoff(f);
  assert.equal(sign(f, 'approve', RESPONDER, '   '), 'signoff');
  assert.equal(sign(f, 'revise'), 'progress');
  const flow = await definition();
  assert.equal(flow.route('lead-signoff-choice', { 'lead-signoff-result': { route: 'progress' } }), 'resume');
  assert.match(f.reason(), /退回修改/);
  assert.equal(prepareSignoff(f).pr.checked, 'true');
  assert.equal(sign(f), 'overall');
  assert.match(f.run('overall', { AUTO: 'true' }).outputs.summary, /退回的版本还有待修项/);
  recordSource(f, f.land('one', 'fixed'), { agent: instance('codex') });
  const { pr: after } = prepareSignoff(f);
  assert.notEqual(after.head, before.head);
  assert.equal(after.checked, 'false');
  assert.equal(sign(f), 'overall');
  assert.equal(f.run('overall', { AUTO: 'true' }).outputs.auto, 'true');
});

test('直审保留设备验收与两道合并检查，delivery 优先进入待交付', async () => {
  const flow = await definition(), stops = ['merge', 'delivery', 'resume'];
  const ctx = { overall: { route: 'accept', auto: true }, inputs: { leadDirectReview: true, devices: true, delivery: '' },
    acceptance: { route: 'passed' }, 'github-checks': { route: 'pass' } };
  const good = walk(flow, 'overall', ctx, stops);
  assert.deepEqual(good.filter(s => ['acceptance', 'premerge', 'github-checks', 'merge'].includes(s)), ['acceptance', 'premerge', 'github-checks', 'merge']);
  assert.equal(walk(flow, 'acceptance-route', { ...ctx, acceptance: { route: 'return' } }, stops).at(-1), 'resume');
  for (const failure of ['premerge-failed', 'github-checks-failed']) assert.equal(walk(flow, failure, ctx, stops).at(-1), 'resume');
  assert.equal(walk(flow, 'delivery-choice', { ...ctx, 'github-checks': { route: 'progress' }, inputs: { ...ctx.inputs, delivery: 'parent' } }, stops).at(-1), 'resume');
  assert.equal(walk(flow, 'overall', { ...ctx, inputs: { ...ctx.inputs, delivery: 'parent' } }, stops).at(-1), 'delivery');
});

test('最终直审卡截断文件索引和合计交付说明，三种答复都需要备注', async t => {
  const f = fixture(t); startLead(f);
  f.git('fetch', 'origin', 'req/run-1'); f.git('switch', '--detach', 'FETCH_HEAD');
  for (let i = 0; i < 33; i++) writeFileSync(join(f.work, 'file-' + String(i).padStart(2, '0')), 'test');
  f.git('add', '.'); f.git('commit', '-m', '多文件修改'); f.git('push', 'origin', 'HEAD:refs/heads/req/run-1');
  recordSource(f, f.git('rev-parse', 'HEAD'), { agent: instance('codex') }, { note: '验证说明'.repeat(500) });
  const { plan } = prepareSignoff(f);
  assert.equal(plan.index.split('\n').filter(line => /^    A\t/.test(line)).length, 30);
  assert.match(plan.index, /已截断，剩余 3 个文件/);
  assert.match(plan.note, /交付说明已截断/);
  assert.ok(Buffer.byteLength(plan.note) <= 2048 && !plan.note.includes('\uFFFD'));
  const flow = await definition();
  assert.deepEqual(flow.values(flow.nodes['lead-signoff']).map(v => [v.id, v.note]), [
    ['approve', 'required'], ['revise', 'required'], ['escalate', 'required'],
  ]);
});

// 每个版本记下目标分支与 PR 的提交（所有模式，不只直审）；一版的检查、评审到合并或交付之间任一项变了，这一版作废。
const CHECKS = [{ workflow: 'test', state: 'succeeded', runId: 'c1' }], PREMERGE = [{ workflow: 'premerge-lint', state: 'succeeded', runId: 'p1' }];
// 到项目检查通过、整体评审评过为止：之后的版本核对有东西可作废。
const gated = (f, extra = {}) => {
  f.run('branch', extra); f.land('one', 'first'); f.progress('submit', '汇报'); f.run('sync-base', { FIXER: 'false' });
  const pr = f.run('pr').outputs;
  f.run('checks-passed', { RUNS: JSON.stringify(CHECKS) });
  f.run('overall-reviewed', reviewed([]));
  return pr;
};
const voided = f => ['checks', 'overall', 'outcome', 'settled', 'reviewedPieces', 'signoff', 'leadSnapshot', 'leadEscalation'].every(key => f.state()[key] === undefined);

test('每个版本记下目标分支与 PR 的提交：开 PR 记 baseCommit、项目检查按它复用，目标分支前进了就不复用旧检查', t => {
  const f = fixture(t); const pr = gated(f);
  assert.equal(f.state().baseCommit, pr.base);
  assert.deepEqual(f.state().checks, { head: pr.head, runs: CHECKS, base: pr.base });
  assert.equal(f.run('pr').outputs.checked, 'true');
  f.advanceMain('m', 'main moved');
  assert.equal(f.run('pr').outputs.checked, 'false', '目标分支的提交变了：旧检查不算数');
});

test('门禁前后版本变了（目标分支被改指、目标分支前进、PR 的提交变了）：作废检查与评审并落盘，带着原因回到进行中，不再等 GitHub 检查', t => {
  const cases = [
    ['目标分支改指', f => ({ PR_BASE_NAME: 'release' }), /PR 的目标分支现在是 release，应是 main：先在 GitHub 上把它改回 main（gh pr edit https:\/\/github.com\/example\/fixture\/pull\/1 --base main）/],
    ['目标分支前进', f => { f.advanceMain('m', 'main moved'); return {}; }, /PR 的 base 或 head 已变化/],
    ['PR 的提交变了', f => { f.land('late', 'late'); return {}; }, /PR 的 base 或 head 已变化/],
  ];
  for (const [name, change, reason] of cases) {
    const f = fixture(t); gated(f);
    assert.ok(f.state().overall && f.state().outcome, '评审结果在');
    const extra = change(f);
    assert.deepEqual(f.run('github-checks', extra).outputs, { route: 'progress' }, name);
    assert.ok(voided(f), name);
    assert.match(f.reason(), reason, name);
    assert.match(f.reason(), /重新提交验收|改回后请重新提交验收/, name);
    assert.ok(!f.calls().some(c => c.args[1] === 'checks'), `${name}：不再等 GitHub 检查`);
  }
  // 等检查期间变的：检查之后再核对一次，同样作废。
  const f = fixture(t); gated(f);
  f.git('fetch', '-q', 'origin', 'req/run-1'); f.git('switch', '-q', '--detach', 'FETCH_HEAD');
  writeFileSync(join(f.work, 'during'), 'during'); f.git('add', 'during'); f.git('commit', '-qm', 'during');
  assert.match(f.run('github-checks', { CHECKS_PUSH: f.git('rev-parse', 'HEAD') }, 1).stderr, /PR head 不一致/, '等检查期间提交变了：这一步失败');
  assert.deepEqual(f.run('github-checks').outputs, { route: 'progress' }, '重跑先核对版本，作废');
  assert.ok(voided(f));
  assert.match(f.reason(), /PR 的 base 或 head 已变化/);
});

test('已开的 PR 被改了目标分支：开 PR 这一步先作废再阻断，不另开第二个 PR；改回后重新跑检查与评审', t => {
  const f = fixture(t); gated(f);
  const blocked = f.run('pr', { PR_BASE_NAME: 'release', OPEN_PR: PR }).outputs;
  assert.deepEqual(blocked, { route: 'progress' });
  assert.equal(f.calls().filter(c => c.args[1] === 'create').length, 1, '没有另开 PR');
  assert.ok(voided(f));
  assert.match(f.reason(), /PR 的目标分支现在是 release，应是 main：先在 GitHub 上把它改回 main/);
  const back = f.run('pr', { OPEN_PR: PR }).outputs;
  assert.deepEqual([back.route, back.checked], ['pass', 'false'], '改回后旧检查已作废，要重新跑');
  assert.equal(f.calls().filter(c => c.args[1] === 'create').length, 1);
});

test('开 PR 只认 origin 这个仓库里同名分支进目标分支的那个：fork 的同名分支、别的分支或目标分支的 PR 不复用，开新的并显式 -R', t => {
  const f = fixture(t); f.run('branch'); f.land('one', 'first'); f.progress('submit', '汇报');
  const others = [{ ...owned, url: 'https://github.com/example/fixture/pull/2', isCrossRepository: true, headRepositoryOwner: { login: 'forker' } },
    { ...owned, url: 'https://github.com/example/fixture/pull/3', headRepositoryOwner: { login: 'forker' } },
    { ...owned, url: 'https://github.com/example/fixture/pull/4', headRepository: { name: 'other' } },
    { ...owned, url: 'https://github.com/example/fixture/pull/5', headRefName: 'req/run-1-more' }, { ...owned, url: 'https://github.com/example/fixture/pull/6', baseRefName: 'dev' }];
  assert.equal(f.run('pr', { GH_LIST: JSON.stringify(others) }).outputs.url, PR);
  assert.equal(f.calls().filter(c => c.args[1] === 'create').length, 1);
  assert.ok(!f.calls().some(c => c.args[1] === 'edit'));
  // 同仓库同名分支进目标分支的在其中：认它，只更新（仓库名、所有者不分大小写）。
  const mine = { ...owned, headRepositoryOwner: { login: 'Example' }, headRepository: { name: 'Fixture' } };
  assert.equal(f.run('pr', { GH_LIST: JSON.stringify([...others, mine]) }).outputs.url, PR);
  assert.equal(f.calls().filter(c => c.args[1] === 'create').length, 1);
  assert.deepEqual(f.calls().find(c => c.args[1] === 'edit').args.slice(0, 3), ['pr', 'edit', PR]);
  // origin 的主机不是 github.com 时带上主机：-R host/owner/repo。
  const g = fixture(t); g.run('branch'); g.land('one', 'first'); g.progress('submit', '汇报');
  g.run('pr', { ORIGIN_URL: 'git@ghe.corp.example:acme/app.git' });
  assert.deepEqual(g.calls().find(c => c.args[1] === 'create').args.slice(0, 4), ['pr', 'create', '-R', 'ghe.corp.example/acme/app']);
});

test('监督开发与契约开发：确认合并后接 fast-forward-repo（协议 6.53.0 校验通过），参数取合并步骤交出的目标分支、合并提交与仓库，同步结果不挡合并后的流程', async () => {
  for (const name of ['develop', 'develop-contract']) {
    const xml = readFileSync(new URL(`../../../plugins/composer/.coda/workflows/${name}.bpmn`, import.meta.url), 'utf8');
    await checkLocalSync(xml, name, { from: 'after-merge', next: 'merged-choice' });
  }
  // 归属需求交付的成员不在这里合并（交付合并后由需求交付按成员同步），「确认已合并」的结束不经过 sync-local。
  const { nodes, route } = await definition();
  assert.equal(route('acknowledged-route', { acknowledged: { route: 'done' } }), 'delivered');
  assert.equal(nodes.delivered.$type, 'bpmn:EndEvent');
});

test('合并交给 fast-forward-repo 的目标分支是 PR 真实的 base（不写死 main）与 GitHub 企业版的 host/owner/name', t => {
  const f = fixture(t);
  f.git('push', '-q', 'origin', 'main:refs/heads/release');
  f.run('branch', { BASE: 'release' }); f.land('one', 'first'); f.progress('submit', '汇报'); f.run('pr');
  f.git('switch', '--detach');
  const url = 'https://ghe.corp.example/acme/app/pull/1';
  writeFileSync(join(f.root, 'artifacts', 'develop.json'), JSON.stringify({ ...f.state(), pr: url }));
  assert.deepEqual(f.run('merge', { PR_STATE: 'MERGED', PR_URL: url }).outputs, { route: 'merged', commit: 'f'.repeat(40), branch: 'release', repo: 'ghe.corp.example/acme/app' });
});

test('合并写入 GitHub 之前先读 PR：开着但目标分支或提交变了作废这一版、回到进行中、不写；已合并的只读核对，不符就拒绝', t => {
  const f = fixture(t); gated(f);
  const merges = () => f.calls().filter(c => c.args[1] === 'merge').length;
  assert.deepEqual(f.run('merge', { PR_BASE_NAME: 'release' }).outputs, { route: 'conflict' });
  assert.ok(voided(f));
  assert.match(f.reason(), /PR 的目标分支现在是 release，应是 main/);
  assert.deepEqual(f.run('merge', { PR_HEAD: 'a'.repeat(40) }).outputs, { route: 'conflict' });
  assert.match(f.reason(), /PR 的 base 或 head 已变化/);
  assert.match(f.run('merge', { PR_NUMBER: '2' }, 1).stderr, /与要合并的不符[\s\S]*编号 2/);
  assert.match(f.run('merge', { PR_STATE: 'CLOSED' }, 1).stderr, /已关闭但未合并/);
  assert.equal(merges(), 0, '以上都没有写');
  // 已合并：只读核对，不再写。
  const merged = { PR_STATE: 'MERGED' };
  assert.deepEqual(f.run('merge', merged).outputs, { route: 'merged', commit: 'f'.repeat(40), branch: 'main', repo: 'github.com/example/fixture' });
  for (const [extra, wrong] of [[{ PR_BASE_NAME: 'release' }, '目标分支 release'], [{ PR_HEAD: 'a'.repeat(40) }, `提交 ${'a'.repeat(40)}`], [{ PR_NUMBER: '2' }, '编号 2'],
    [{ PR_URL: 'https://github.com/other/repo/pull/1' }, '仓库 https://github.com/other/repo/pull/1'], [{ PR_MERGE_OID: '' }, '没有合并提交']]) {
    assert.match(f.run('merge', { ...merged, ...extra }, 1).stderr, new RegExp(`已合并，但与要合并的不符[\\s\\S]*${wrong}`), wrong);
  }
  assert.equal(merges(), 0, '已合并的只读核对，不调 gh pr merge');
});

test('开工校验所属需求交付：必须是本机进行中的 composer/deliver 运行；留空不问 Coda', t => {
  const f = fixture(t);
  f.run('branch');
  assert.deepEqual(f.asked(), []);
  const own = { local: true, project: 'p1', plugin: 'composer', workflow: 'deliver', state: 'running' };
  for (const [name, record] of [['别的流程', { ...own, workflow: 'develop' }], ['别的插件', { ...own, plugin: 'review' }], ['项目自己的同名流程', { ...own, plugin: null }],
    ['别台机器的', { ...own, local: false }], ['已结束', { ...own, state: 'succeeded' }]]) {
    const g = fixture(t);
    assert.match(g.run('branch', { DELIVERY: 'deliver-9', CODA_RUNS: JSON.stringify({ 'deliver-9': record }) }, 1).stderr, /交付 deliver-9 不是本机进行中的 composer\/deliver 运行/, name);
    assert.equal(g.remote('req/run-1'), '', `${name}：不建需求分支`);
  }
  assert.match(f.run('branch', { DELIVERY: 'missing' }, 1).stderr, /运行不存在/);
  f.run('branch', { DELIVERY: 'deliver-1' });
  assert.deepEqual(f.asked().at(-1), ['self', 'run', JSON.stringify({ run: 'deliver-1' })]);
  assert.equal(f.remote('req/run-1'), f.remote('main'));
});

// 交付：到 GitHub 检查通过为止。
const delivered = f => gated(f, { DELIVERY: 'deliver-1' });
const ready = (f, extra = {}, code = 0) => f.run('ready', { DELIVERY: 'deliver-1', PREMERGE_RUNS: JSON.stringify(PREMERGE), ...extra }, code);

test('交付：版本没变、没有别的运行跟着这个 PR，交出完整的 memberReady v1（与 simple 同型），attempt 逐次加一，gh 不带会话', t => {
  const f = fixture(t); delivered(f);
  const first = ready(f).outputs, head = f.state().head;
  assert.equal(first.route, 'ready');
  const expected = { v: 1, delivery: 'deliver-1', source: 'develop', runId: 'run-1', attempt: 1, projectId: 'p1', repo: 'github.com/example/fixture', pr: { number: 1, url: PR },
    base: 'main', checkedBase: f.remote('main'), head, lane: 'req/run-1', method: 'merge', checks: { checkRuns: CHECKS, premergeRuns: PREMERGE, githubHead: head } };
  assert.deepEqual(JSON.parse(first.memberReady), expected);
  assert.deepEqual(Object.keys(JSON.parse(first.memberReady)), Object.keys(expected), '字段顺序同 simple');
  assert.equal(head, f.remote('req/run-1'));
  assert.deepEqual(f.asked().slice(-2), [['self', 'run', JSON.stringify({ run: 'run-1' })], ['self', 'pull-request-runs', JSON.stringify({ project: 'p1', url: PR })]]);
  assert.equal(JSON.parse(ready(f).outputs.memberReady).attempt, 2);
  assert.ok(f.calls().filter(c => c.args[0] === 'pr').every(c => c.thread === null && c.config === join(f.root, 'gh-config')), 'ready 的 gh 不带 CODA_THREAD_ID，GH_CONFIG_DIR 照旧');
  assert.ok(!f.calls().some(c => c.args[1] === 'merge'), '成员不写合并');
  const third = ready(f).outputs.memberReady;
  assert.deepEqual(f.state().ready, JSON.parse(third), '记下交出去的那一份，确认已合并核对它');
});

test('交付「退回修改」：作废并落盘旧的项目检查、整体评审与块评审记录；不改代码、同一 base/head 重新提交验收也要重跑项目检查与整体评审', t => {
  const f = fixture(t); delivered(f);
  const before = f.state();
  assert.ok(before.checks && before.overall);
  ready(f);
  assert.deepEqual(f.answer('delivery', 'DELIVERY_RESULT', 'revise', '交付验收：文案要改'), { feedback: '', route: 'progress' });
  assert.ok(voided(f), '退回时就作废并落盘');
  f.progress('submit', '汇报'); f.run('sync-base', { FIXER: 'true' });
  const pr = f.run('pr', { DELIVERY: 'deliver-1' }).outputs;
  assert.deepEqual([pr.base, pr.head], [before.baseCommit, before.head], '同一 base/head');
  assert.equal(pr.checked, 'false', '要重跑项目检查');
  assert.equal(f.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'true', '要重跑整体评审');
});

test('交付：PR 已有别的进行中的 pull-request 运行（任何会话、任一提供者）时阻断并写明运行链接，不取消它；PR 不是开着的、版本变了也不交出', t => {
  const f = fixture(t); delivered(f);
  const followers = [{ id: 'pr-9', plugin: 'review', state: 'running' }, { id: 'pr-8', plugin: null, state: 'waiting' }];
  const blocked = ready(f, { CODA_FOLLOWERS: JSON.stringify(followers) }, 1);
  assert.match(blocked.stderr, /PR https:\/\/github.com\/example\/fixture\/pull\/1 已有进行中的 pull-request 运行：coda:\/\/workflow-runs\/pr-9、coda:\/\/workflow-runs\/pr-8/);
  assert.deepEqual(blocked.outputs, {});
  assert.equal(f.state().ready, undefined);
  assert.ok(!f.calls().some(c => c.args[1] === 'view' && c.args.includes('state,baseRefName,baseRefOid,headRefOid')), '先查冲突，再读 PR');
  assert.match(ready(f, { PR_STATE: 'CLOSED' }, 1).stderr, /不是开着的（CLOSED）/);
  // 版本变了：作废这一版回到进行中，不交出。
  const drift = ready(f, { PR_BASE_NAME: 'release' }).outputs;
  assert.deepEqual(drift, { route: 'progress' });
  assert.ok(voided(f));
  assert.match(f.reason(), /PR 的目标分支现在是 release，应是 main/);
  assert.equal(f.state().ready, undefined);
});

test('交付：确认已合并只读核对，三条出路：核对全过 done；PR 还开着且仍是交出的版本 retry 回待交付；已关闭或任一项不符 revise 作废这一版回进行中；绝不 gh pr merge', t => {
  const f = fixture(t); delivered(f); ready(f);
  const check = (extra = {}) => f.run('acknowledged', extra).outputs;
  const merged = { PR_STATE: 'MERGED', PR_MERGE_OID: 'd'.repeat(40) };
  assert.deepEqual(check(merged), { route: 'done', feedback: '', commit: 'd'.repeat(40) });
  assert.deepEqual(f.state().feedback, '', 'done 不回到进行中');
  // retry：还开着、版本没偏离。
  const waiting = check();
  assert.deepEqual([waiting.route, waiting.feedback], ['retry', `PR ${PR} 还没合并（OPEN）：等交付合并后再选「确认已合并」。`]);
  assert.ok(f.state().checks && f.reason() === '', 'retry 不作废、不回到进行中');
  // revise：已关闭、已合并但对不上、还开着但目标分支或提交偏离，都先作废并落盘再带着原因回到进行中。
  const revise = (extra, why) => {
    const gated = fixture(t); delivered(gated); ready(gated);
    assert.ok(gated.state().checks && gated.state().overall);
    const outputs = gated.run('acknowledged', extra).outputs;
    assert.deepEqual([outputs.route, outputs.feedback], ['revise', ''], why);
    assert.ok(voided(gated), why);
    assert.match(gated.reason(), new RegExp(`确认已合并核对未通过：[\\s\\S]*${why}[\\s\\S]*已作废这次检查和评审，请重新提交验收`), why);
    assert.ok(!gated.calls().some(c => c.args[1] === 'merge'), why);
  };
  revise({ PR_STATE: 'CLOSED' }, '已关闭但未合并');
  for (const [extra, wrong] of [[{ PR_BASE_NAME: 'release' }, '目标分支 release'], [{ PR_HEAD: 'a'.repeat(40) }, `提交 ${'a'.repeat(40)}`], [{ PR_NUMBER: '2' }, '编号 2'],
    [{ PR_URL: 'https://github.com/other/repo/pull/1' }, '仓库 https://github.com/other/repo/pull/1'], [{ PR_MERGE_OID: '' }, '没有合并提交']]) {
    revise({ ...merged, ...extra }, `已合并，但与要合并的不符[\\s\\S]*${wrong}`);
  }
  for (const [extra, wrong] of [[{ PR_BASE_NAME: 'release' }, '目标分支 release'], [{ PR_HEAD: 'a'.repeat(40) }, `提交 ${'a'.repeat(40)}`],
    [{ PR_BASE: 'b'.repeat(40) }, `目标分支的提交 ${'b'.repeat(40)}（交出时是 [0-9a-f]{40}）`]]) revise(extra, `还开着，但与交付的版本不符[\\s\\S]*${wrong}`);
  assert.equal(check({ ...merged, PR_BASE: 'b'.repeat(40) }).route, 'done', '已合并的目标分支已含合并提交，不比目标分支的提交');
  // 别的运行跟着这个 PR：照旧直接失败，不取消它。
  const followed = f.run('acknowledged', { ...merged, CODA_FOLLOWERS: JSON.stringify([{ id: 'pr-9', plugin: 'review', state: 'running' }]) }, 1);
  assert.match(followed.stderr, /coda:\/\/workflow-runs\/pr-9/);
  assert.ok(!f.calls().some(c => c.args[1] === 'merge'), '从没调过 gh pr merge');
});

test('假宿主走一遍交付成员：门禁通过后核对版本、交出 memberReady，停在待交付；确认已合并只读核对就结束，不批准、不合并、不跑合并后的流程', async t => {
  const f = fixture(t);
  const inputs = { title: '输入框', devices: false, device: '', hold: '', delivery: 'deliver-1', executor: { agent: instance('codex') }, executor2: null, reviewer: null,
    overallReviewer: null, autoMerge: true, leadDirectReview: false, base: '' };
  const progress = [{ choice: 'piece', note: '块一\n做第一块' }, { choice: 'submit', note: '汇报', options: { again: false } }];
  let card = '';
  const run = await host(f, inputs, '输入框可以输入', {
    progress: () => progress.shift(),
    piece: () => ({ commit: f.land('one', 'one', '块一\n\nCoda-Piece: piece-1'), run: 'piece-1' }),
    checks: () => ({ runs: CHECKS }),
    premerge: () => ({ runs: PREMERGE }),
    delivery: text => { card = text; f.env.PR_STATE = 'MERGED'; f.env.PR_MERGE_OID = 'd'.repeat(40); return { choice: 'acknowledge-merged' }; },
  });
  const order = ['sync', 'pr', 'checks', 'premerge', 'github-checks', 'ready', 'delivery', 'acknowledged'];
  assert.deepEqual(run.visited.filter(step => order.includes(step)), order);
  assert.ok(!run.visited.some(step => ['merge', 'joiners', 'approve', 'approval-result', 'run-merged', 'after-run', 'fill'].includes(step)), '不批准、不合并、不跑合并后的流程');
  assert.ok(card.includes(run.context.ready.memberReady) && card.includes('所属需求交付：deliver-1'), card);
  assert.equal(JSON.parse(run.context.ready.memberReady).source, 'develop');
  assert.equal(run.context.acknowledged.commit, 'd'.repeat(40));
  assert.ok(!f.calls().some(c => c.args[1] === 'merge'));
});

// 门禁边界统一核对版本：检查失败的出口、整体评审前后，变了就先作废旧整体评审与检查（落盘），重新提交验收不能沿用旧评审。
test('检查失败伴随目标分支或 PR 提交漂移：旧整体评审与检查作废，重新提交验收要重跑整体评审；没漂移的失败照旧沿用评审', t => {
  const resubmit = f => {
    f.progress('submit', '汇报'); f.run('sync-base', { FIXER: 'true' }); f.run('pr');
    f.run('checks-passed', { RUNS: JSON.stringify(CHECKS) });
    return f.run('overall-plan', { REVIEWER: 'true' }).outputs;
  };
  for (const step of ['项目检查', '合并前检查', 'GitHub 检查']) {
    for (const [name, change, extra] of [['目标分支前进', f => f.advanceMain('m', 'main moved'), {}], ['PR 的提交变了', f => f.land('late', 'late'), {}], ['目标分支改指', () => {}, { PR_BASE_NAME: 'release' }]]) {
      const f = fixture(t); gated(f);
      assert.ok(f.state().overall && f.state().outcome);
      change(f);
      f.run('check-failed', { STEP: step, ...extra });
      assert.ok(voided(f), `${step}/${name}：先作废并落盘`);
      assert.match(f.reason(), new RegExp(`${step}未通过[\\s\\S]*同时：PR 的`), name);
      const plan = resubmit(f);
      assert.deepEqual([plan.route, plan.review], ['pass', 'true'], `${step}/${name}：重新提交验收重跑整体评审`);
    }
    // 没漂移：照旧沿用这次运行已有的整体评审。
    const f = fixture(t); gated(f);
    f.run('check-failed', { STEP: step });
    assert.ok(f.state().overall, '没漂移不作废');
    assert.doesNotMatch(f.reason(), /同时/);
    assert.equal(resubmit(f).review, 'false', `${step}：沿用已有的整体评审`);
  }
});

test('整体评审前后核对版本：评审之前变了不评、评审之后变了刚评完的结果也作废，都回到进行中', t => {
  const f = fixture(t); gated(f);
  f.advanceMain('m', 'main moved');
  assert.deepEqual(f.run('overall-plan', { REVIEWER: 'true' }).outputs, { route: 'progress' });
  assert.ok(voided(f));
  assert.match(f.reason(), /PR 的 base 或 head 已变化/);
  const g = fixture(t); gated(g);
  g.run('overall-plan', { REVIEWER: 'true' });
  g.run('overall-reviewed', reviewed([{ level: 'nit', title: '变量名', location: 'one:1' }]));
  assert.ok(g.state().overall);
  g.land('late', 'late');
  assert.deepEqual(g.run('overall', { AUTO: 'true', SUMMARY: 'x' }).outputs, { route: 'progress', auto: 'false' });
  assert.ok(voided(g), '评审期间版本变了，刚评完的结果作废');
  assert.match(g.reason(), /PR 的 base 或 head 已变化/);
});

test('检查失败时读不到 PR（GitHub 暂不可用）：仍正常退出回到进行中，保留失败原因，补充版本无法核实并作废旧门禁与评审', t => {
  const f = fixture(t); gated(f);
  assert.ok(f.state().overall && f.state().checks);
  const failed = f.run('check-failed', { STEP: '合并前检查', GH_VIEW_FAIL: '1' });
  assert.equal(failed.status, 0);
  assert.ok(voided(f), '先作废并落盘');
  assert.match(f.reason(), /合并前检查未通过，需求分支 head [0-9a-f]{40}[\s\S]*派一块修好后再提交验收[\s\S]*同时：版本暂无法核实，已作废旧门禁与评审/);
});

test('覆盖记下的版本之前先比：交付成员换了提交、或目标分支的提交变了，旧整体评审与检查作废并落盘，重新提交验收重跑整体评审；独立交付只换提交仍沿用评审', t => {
  const resubmit = (f, extra = {}) => {
    f.progress('submit', '汇报'); f.run('sync-base', { FIXER: 'true' });
    const pr = f.run('pr', extra).outputs;
    const plan = f.run('overall-plan', { REVIEWER: 'true' }).outputs;
    return { pr, review: plan.review };
  };
  // 交付成员：退回进行中后派块换了提交，旧评审作废。
  const member = fixture(t); delivered(member);
  assert.ok(member.state().overall);
  member.land('more', 'more');
  member.progress('submit', '汇报'); member.run('sync-base', { FIXER: 'true' });
  const pr = member.run('pr', { DELIVERY: 'deliver-1' }).outputs;
  assert.ok(voided(member), '作废并落盘');
  assert.equal(pr.checked, 'false');
  assert.equal(member.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'true');
  // 交付成员提交没变：不作废。
  const same = fixture(t); delivered(same);
  same.progress('submit', '汇报'); same.run('sync-base', { FIXER: 'true' }); same.run('pr', { DELIVERY: 'deliver-1' });
  assert.ok(same.state().overall && same.state().checks, '版本没变，沿用');
  // 独立交付：只换提交，沿用这次运行已有的整体评审；目标分支的提交变了才作废。
  const alone = fixture(t); gated(alone);
  alone.land('more', 'more');
  assert.equal(resubmit(alone).review, 'false', '只换提交不作废');
  const moved = fixture(t); gated(moved);
  moved.advanceMain('m', 'main moved');
  moved.progress('submit', '汇报'); moved.run('sync-base', { FIXER: 'true' }); moved.run('pr');
  assert.ok(voided(moved), '目标分支的提交变了：作废并落盘');
  assert.equal(moved.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'true');
});

// 带问题放行（块带着未关闭的必须修合入、或整体评审带着必须修继续验收）：写进汇总与批准卡、禁止自动合并、不跳过整体评审、随 memberReady 交出；
// 最新评完的整体评审就在当前 head 上且干净时，块的放行只作背景。
const WARN = '### ⚠ 评审要求修改 · 主 Agent 带问题放行';
const OPEN = [{ id: '#1', level: 'must', title: '漏了失败路径', location: 'one:1', detail: '失败时没有退出码' }];
const overriddenPiece = (f, run, commit, extra = {}) => f.run('piece-landed', { TITLE: `块 ${run}`, COMMIT: commit, PIECE_RUN: run, REVIEWED: 'true', BY: 'agent',
  PIECE_OVERRIDDEN: 'true', PIECE_REASON: '只影响少见路径', PIECE_OPEN: JSON.stringify(OPEN), PIECE_RETURNS: '4', ...extra });

test('带问题放行的块：只合进它一块也不跳过整体评审；没填整体评审者时直接进汇总与批准卡，不自动合并；只认需求分支上还在的块', t => {
  const f = fixture(t); f.run('branch');
  const commit = f.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
  overriddenPiece(f, 'piece-1', commit);
  // 另一块的记录，它的提交不在需求分支上（比如那次合入被别处回退）：不算。
  overriddenPiece(f, 'piece-gone', 'e'.repeat(40), { PIECE_REASON: '不该出现' });
  let pr = submitTo(f);
  assert.deepEqual(f.state().livePieces, ['piece-1']);
  assert.equal(f.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'true', '唯一的一块带问题放行：不跳过整体评审');
  // 没填整体评审者：不评，块的放行写进汇总最上面与 PR 描述，开了 autoMerge 也不自动合并。
  f.run('overall-plan', { REVIEWER: 'false' });
  const out = f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs;
  const block = '### ⚠ 评审要求修改 · 主 Agent 带问题放行\n1 个块带着 1 条未关闭的必须修合入，是主 Agent 决定带着放行的，不会自动合并，请你最终确认。\n\n**主 Agent 的意见**（块「块 piece-1」，已退回 4 轮）\n只影响少见路径\n\n<details>\n<summary>未关闭的必须修（1 条）</summary>\n\n- #1 漏了失败路径（one:1）\n\n</details>';
  assert.deepEqual([out.route, out.auto, out.overridden, out.summary], ['accept', 'false', 'true', `${block}\n\n${pr.summary}`]);
  assert.doesNotMatch(out.summary, /不该出现|piece-gone|运行 piece-1|[0-9a-f]{40}/, '不带块的运行 ID 与提交号');
  assert.equal(f.calls().filter(c => c.args[1] === 'edit').at(-1).body, `${block}\n\n${pr.summary}`, 'PR 描述同样写明');
  // 对照：同样一块评审通过合入，单块跳过整体评审，满足条件就自动合并。
  const g = fixture(t); g.run('branch');
  const clean = g.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
  g.run('piece-landed', { TITLE: '块一', COMMIT: clean, PIECE_RUN: 'piece-1', REVIEWED: 'true', BY: 'agent', PIECE_OVERRIDDEN: 'false', PIECE_OPEN: '[]', PIECE_RETURNS: '0' });
  pr = submitTo(g);
  assert.equal(g.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'false');
  const plain = g.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs;
  assert.deepEqual([plain.auto, plain.overridden, plain.summary], ['true', 'false', pr.summary]);
});

test('整体评审带着必须修继续验收：理由必填（空白回到这张卡、什么都不记），写了就记下放行、回「整理整体评审」写进汇总并禁止自动合并；当前 head 上干净的整体评审让块的放行降为背景', t => {
  const f = fixture(t); f.run('branch');
  const commit = f.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
  overriddenPiece(f, 'piece-1', commit);
  let pr = submitTo(f);
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed([{ level: 'must', title: '登录后停在空白页', location: 'app.mjs:3', detail: '跳转写错' }]));
  const overall = () => f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs;
  assert.equal(overall().route, 'review');
  for (const note of ['', '  \n']) {
    assert.deepEqual(f.answer('review', 'REVIEW', 'continue', note), { route: 'review', feedback: '还有 1 条未关闭的必须修，带着它们继续验收必须在备注写明放行理由（为什么现在不修、依据；次要问题可按需自行记录 issue 并附链接）。这次没有继续。' });
    assert.deepEqual([f.state().overallOverride, f.state().settled], [undefined, undefined]);
  }
  assert.deepEqual(f.answer('review', 'REVIEW', 'continue', ' 空白页只在旧浏览器出现，已记 issue #12 '), { route: 'continue', feedback: '' });
  assert.deepEqual(f.state().overallOverride, { head: f.state().head, reason: '空白页只在旧浏览器出现，已记 issue #12', openFindings: [{ id: '', level: 'must', title: '登录后停在空白页', location: 'app.mjs:3', detail: '跳转写错' }], reworks: 0 });
  const after = overall();
  assert.deepEqual([after.route, after.auto, after.overridden], ['accept', 'false', 'true'], '回到整理整体评审：不再出卡，不自动合并');
  assert.ok(after.summary.startsWith('### ⚠ 评审要求修改 · 主 Agent 带问题放行（已返工 0 轮）\n'), after.summary);
  // 整体放行 + 块放行同时有：整体的意见置顶，整体的未关闭必须修与块放行记录各是一个顶层折叠块。
  assert.equal(after.summary.split('\n\n<details>')[0], '### ⚠ 评审要求修改 · 主 Agent 带问题放行（已返工 0 轮）\n整体评审还有 1 条必须修未关闭，是主 Agent 决定带着放行的，不会自动合并，请你最终确认。\n\n**主 Agent 的意见**\n空白页只在旧浏览器出现，已记 issue #12');
  const folds = after.summary.match(/^<details>\n<summary>.*<\/summary>\n\n[\s\S]*?\n\n<\/details>$/gm);
  assert.deepEqual(folds, [
    '<details>\n<summary>未关闭的必须修（1 条）</summary>\n\n- 登录后停在空白页（app.mjs:3）\n\n</details>',
    '<details>\n<summary>块评审放行记录（1 个块，1 条未关闭）</summary>\n\n#### 块「块 piece-1」（已退回 4 轮，1 条未关闭）\n\n**主 Agent 的意见**\n只影响少见路径\n\n未关闭的必须修：\n- #1 漏了失败路径（one:1）\n\n</details>']);
  assert.ok(after.summary.startsWith(`${WARN}（已返工 0 轮）\n`) && after.summary.indexOf('**主 Agent 的意见**') < after.summary.indexOf('<details>'), '意见在折叠块之前');
  assert.doesNotMatch(after.summary, /运行 piece-1|[0-9a-f]{40}/);
  // 回到进行中不要理由，也不记放行。
  const g = fixture(t); g.run('branch'); g.land('one', 'first', '块一\n\nCoda-Piece: piece-1'); submitTo(g); g.run('overall-plan', { REVIEWER: 'true' });
  g.run('overall-reviewed', reviewed([{ level: 'must', title: '登录后停在空白页', location: 'app.mjs:3' }]));
  assert.equal(g.answer('review', 'REVIEW', 'progress', '').route, 'progress');
  assert.equal(g.state().overallOverride, undefined);
  // 派块修好、勾「重新整体评审」：当前 head 上评完且干净，整条需求分支不带未决问题；块的放行只作背景，可以自动合并。
  pr = submitTo(f, { again: true });
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed([]));
  assert.equal(f.state().overallOverride, undefined, '新的整体评审结论替换旧的放行');
  const passed = overall();
  assert.deepEqual([passed.route, passed.overridden], ['accept', 'false']);
  assert.ok(passed.summary.startsWith('<details>\n<summary>背景：块评审曾带问题放行（1 个块，整体评审已通过）</summary>\n\n整体评审已在当前 head 通过，块的放行不再算未决。\n\n#### 块「块 piece-1」（已退回 4 轮，1 条未关闭）\n\n**主 Agent 的意见**\n只影响少见路径'), passed.summary);
  assert.equal(passed.summary.match(/<details>/g).length, 1, '整体只有一个折叠块');
  assert.doesNotMatch(passed.summary, /### ⚠ 评审要求修改/, '没有警示');
  assert.equal(passed.auto, 'false', '这次运行整体评审出过必须修，照旧出批准卡');
});

test('带问题放行的汇总：多块放行理由原样保留段落、换行与编号，各块意见置顶、必须修标明所属块并收起；理由里的 </details> 不破坏折叠；memberReady 的 reviewOverride 结构不变', t => {
  const f = fixture(t); f.run('branch', { DELIVERY: 'deliver-1' });
  const reason = '结论：先放行。\n\n1. 只在旧浏览器出现\n2. 已记 issue #12\n\n```html\n</details>\n```\n收尾 </details> <details>';
  overriddenPiece(f, 'piece-1', f.land('one', 'first', '块一\n\nCoda-Piece: piece-1'), { PIECE_REASON: reason });
  overriddenPiece(f, 'piece-2', f.land('two', 'second', '块二\n\nCoda-Piece: piece-2'), { PIECE_REASON: '第二块只改文案\n不影响功能', PIECE_RETURNS: '3' });
  f.progress('submit', '汇报'); f.run('sync-base', { FIXER: 'false' }); f.run('pr'); f.run('checks-passed', { RUNS: JSON.stringify(CHECKS) });
  const { summary, overridden, auto } = f.run('overall', { SUMMARY: '汇报正文', AUTO: 'true' }).outputs;
  assert.deepEqual([overridden, auto], ['true', 'false']);
  assert.ok(summary.startsWith(`${WARN}\n2 个块带着 2 条未关闭的必须修合入，是主 Agent 决定带着放行的，不会自动合并，请你最终确认。\n\n**主 Agent 的意见**（块「块 piece-1」，已退回 4 轮）\n结论：先放行。\n\n1. 只在旧浏览器出现\n2. 已记 issue #12\n\n`), summary);
  assert.ok(summary.includes('```html\n</details>\n```\n收尾 &lt;/details> &lt;details>'), '围栏里的原样保留，围栏外的转义');
  assert.ok(summary.includes('\n\n**主 Agent 的意见**（块「块 piece-2」，已退回 3 轮）\n第二块只改文案\n不影响功能\n\n<details>\n<summary>未关闭的必须修（2 条）</summary>\n\n**块「块 piece-1」**\n\n- #1 漏了失败路径（one:1）\n\n**块「块 piece-2」**\n\n- #1 漏了失败路径（one:1）\n\n</details>'), summary);
  // 折叠标签配平（围栏里那个 </details> 是代码，不算）。
  const outside = summary.replace(/```[\s\S]*?```/g, '');
  assert.deepEqual([outside.match(/<details>/g).length, outside.match(/<\/details>/g).length], [1, 1]);
  assert.doesNotMatch(summary, /运行 piece-|[0-9a-f]{40}/);
  const member = JSON.parse(ready(f).outputs.memberReady);
  assert.deepEqual(Object.keys(member.reviewOverride), ['by', 'reason', 'openFindings']);
  assert.equal(member.reviewOverride.reason, `块「块 piece-1」（运行 piece-1，已退回 4 轮）：\n${reason}\n块「块 piece-2」（运行 piece-2，已退回 3 轮）：\n第二块只改文案\n不影响功能`);
  assert.equal(member.reviewOverride.openFindings.length, 2);
});

test('memberReady 的放行理由：来源标签独占一行；每段意见各自收束围栏，前一段的围栏不吞下一段、首行的闭合围栏不被前缀破坏', t => {
  for (const [first, expected] of [['```\n未闭合', '```\n未闭合\n```'], ['```\n命令\n```', '```\n命令\n```']]) {
    const f = fixture(t); f.run('branch', { DELIVERY: 'deliver-1' });
    overriddenPiece(f, 'piece-1', f.land('one', 'first', '块一\n\nCoda-Piece: piece-1'), { PIECE_REASON: first });
    overriddenPiece(f, 'piece-2', f.land('two', 'second', '块二\n\nCoda-Piece: piece-2'), { PIECE_REASON: '意见二' });
    f.progress('submit', '汇报'); f.run('sync-base', { FIXER: 'false' }); f.run('pr'); f.run('checks-passed', { RUNS: JSON.stringify(CHECKS) });
    assert.equal(JSON.parse(ready(f).outputs.memberReady).reviewOverride.reason,
      `块「块 piece-1」（运行 piece-1，已退回 4 轮）：\n${expected}\n块「块 piece-2」（运行 piece-2，已退回 4 轮）：\n意见二`);
  }
});

test('带问题放行的汇总：主 Agent 意见里未闭合的围栏在折叠块之前收束，不吞掉后面的 <details>', t => {
  const f = fixture(t); f.run('branch');
  overriddenPiece(f, 'piece-1', f.land('one', 'first', '块一\n\nCoda-Piece: piece-1'), { PIECE_REASON: '结论：先放行\n```\n命令没写完' });
  const pr = submitTo(f);
  f.run('overall-plan', { REVIEWER: 'false' });
  const { summary } = f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs;
  assert.ok(summary.includes('结论：先放行\n```\n命令没写完\n```\n\n<details>\n<summary>未关闭的必须修（1 条）</summary>'), summary);
});

test('交付：带问题放行的版本 memberReady（仍是 v1、原字段不变）附 reviewOverride；当前 head 上整体评审干净就不附；从头重跑 branch 保留块的合入结果', t => {
  const f = fixture(t); f.run('branch', { DELIVERY: 'deliver-1' });
  const commit = f.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
  overriddenPiece(f, 'piece-1', commit);
  f.progress('submit', '汇报'); f.run('sync-base', { FIXER: 'false' }); f.run('pr'); f.run('checks-passed', { RUNS: JSON.stringify(CHECKS) });
  const member = JSON.parse(ready(f).outputs.memberReady);
  assert.deepEqual(Object.keys(member), ['v', 'delivery', 'source', 'runId', 'attempt', 'projectId', 'repo', 'pr', 'base', 'checkedBase', 'head', 'lane', 'method', 'checks', 'reviewOverride']);
  assert.equal(member.v, 1);
  assert.deepEqual(member.reviewOverride, { by: 'agent', reason: '块「块 piece-1」（运行 piece-1，已退回 4 轮）：\n只影响少见路径', openFindings: OPEN }, '收口为 { by, reason, openFindings }');
  // 从头重跑建需求分支：块的合入结果留着。
  f.run('branch', { DELIVERY: 'deliver-1' });
  assert.equal(f.state().pieceResults['piece-1'].overridden, true);
  // 当前 head 上整体评审评完且干净：不附。
  f.progress('submit', '汇报'); f.run('sync-base', { FIXER: 'false' }); f.run('pr'); f.run('checks-passed', { RUNS: JSON.stringify(CHECKS) });
  f.run('overall-reviewed', reviewed([]));
  assert.equal(JSON.parse(ready(f).outputs.memberReady).reviewOverride, undefined);
});

test('整体评审要求修改后回到进行中、同一 head 不改代码再提交验收（没勾重评）：仍出「整体评审结论」，要么写理由放行要么回去修，不能绕过', t => {
  const f = fixture(t); f.run('branch');
  f.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
  let pr = submitTo(f);
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed([{ level: 'must', title: '登录后停在空白页', location: 'app.mjs:3' }]));
  const overall = () => f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs;
  assert.equal(overall().route, 'review');
  assert.equal(f.answer('review', 'REVIEW', 'progress', '先看看').route, 'progress');
  // 同一 head 再提交验收：不重评，但那次评审的必须修还开着、又没有针对这个 head 的放行，照样出卡，卡上列出那次的必须修。
  pr = submitTo(f);
  assert.equal(f.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'false');
  const again = overall();
  assert.deepEqual([again.route, again.auto], ['review', 'false']);
  assert.match(again.review, /必须修 1 条：\n- 登录后停在空白页（app\.mjs:3）/);
  assert.equal(f.answer('review', 'REVIEW', 'continue', '').route, 'review', '继续验收要写理由');
  assert.equal(f.answer('review', 'REVIEW', 'continue', '只在旧浏览器出现，先放行').route, 'continue');
  const released = overall();
  assert.deepEqual([released.route, released.overridden, released.auto], ['accept', 'true', 'false']);
  // 已有针对这个 head 的放行：同一 head 再提交验收不再出卡，放行照样在汇总里。
  pr = submitTo(f);
  f.run('overall-plan', { REVIEWER: 'true' });
  const kept = overall();
  assert.deepEqual([kept.route, kept.overridden], ['accept', 'true']);
  assert.match(kept.summary, /\*\*主 Agent 的意见\*\*\n只在旧浏览器出现，先放行/);
});

test('H1 上带理由放行整体评审后需求分支推进到 H2：旧放行作废、不挂到 H2 上，在 H2 上重评', t => {
  const f = fixture(t); f.run('branch');
  f.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
  let pr = submitTo(f);
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed([{ level: 'must', title: '登录后停在空白页', location: 'app.mjs:3' }]));
  f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' });
  assert.equal(f.answer('review', 'REVIEW', 'continue', 'H1 上的理由').route, 'continue');
  const h1 = f.state().head;
  assert.equal(f.state().overallOverride.head, h1);
  // 比如设备验收不行，派块修了再提交验收：head 变成 H2。
  f.land('two', 'fix', '修设备上的问题\n\nCoda-Piece: piece-2');
  pr = submitTo(f);
  assert.notEqual(f.state().head, h1);
  assert.equal(f.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'true', 'H2 重评');
  assert.equal(f.state().overallOverride, undefined, 'H1 的放行作废');
  // 即使这次没评成，汇总里也不会出现 H1 的理由。
  f.run('overall-lost');
  const lost = f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs;
  assert.equal(lost.route, 'review');
  assert.doesNotMatch(lost.summary, /H1 上的理由/);
  // 没填整体评审者的运行不会有整体评审，也就没有这条规则；评过但干净的不重评（上一条用例）。
});

test('同一 head 重现的「整体评审结论」卡上再选「回到进行中」：照常回到进行中，带出那次评审的结论，不读不存在的评审', t => {
  const f = fixture(t); f.run('branch');
  f.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
  let pr = submitTo(f);
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed([{ level: 'must', title: '登录后停在空白页', location: 'app.mjs:3' }]));
  f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' });
  assert.equal(f.answer('review', 'REVIEW', 'progress', '先看看').route, 'progress');
  pr = submitTo(f);
  f.run('overall-plan', { REVIEWER: 'true' });
  assert.equal(f.state().outcome, undefined, '这次没评');
  assert.equal(f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs.route, 'review');
  assert.deepEqual(f.answer('review', 'REVIEW', 'progress', '还是回去修'), { feedback: '', route: 'progress' });
  assert.equal(f.reason(), `整体评审后主 Agent 选了回到进行中。\n还是回去修\n整体评审的结论：\n评审要求修改\n必须修 1 条：\n- 登录后停在空白页（app.mjs:3）\n小问题 0 条，原有问题 0 条。\n评审原文：${join(f.env.CODA_ARTIFACTS, 'overall-review-1.md')}`);
});

test('H1 整体评审有没关的必须修、H2 复评没评成（调用没成或 INCOMPLETE）：H1 的必须修在 H2 上待复核，卡上列出，继续验收要写理由，记进放行、进汇总与 memberReady、不自动合并', t => {
  for (const fail of ['lost', 'incomplete']) {
    const f = fixture(t), asMember = { DELIVERY: 'deliver-1' }; f.run('branch', asMember);
    f.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
    let pr = submitTo(f, {}, asMember);
    f.run('overall-plan', { REVIEWER: 'true' });
    f.run('overall-reviewed', reviewed([{ level: 'must', title: '登录后停在空白页', location: 'app.mjs:3', detail: '跳转写错' }]));
    const h1 = f.state().head;
    f.answer('review', 'REVIEW', 'progress', '先修');
    f.land('two', 'fix', '修登录\n\nCoda-Piece: piece-2');
    // 照正式流程给 pr 传 DELIVERY：交付成员换了提交，这一版的门禁与整体评审作废；H1 没关的必须修留作待复核（pendingMust），不跟着丢。
    pr = submitTo(f, {}, asMember);
    assert.equal(f.state().overall, undefined, 'H1 的整体评审随版本作废');
    assert.deepEqual([f.state().pendingMust.head, f.state().pendingMust.must.map(m => m.title)], [h1, ['登录后停在空白页']]);
    assert.equal(f.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'true', fail);
    if (fail === 'lost') f.run('overall-lost');
    else f.run('overall-reviewed', reviewed([], { DECISION: 'INCOMPLETE', LINE: '评审没有完成：没有合格的 review 代码块', FINDINGS: '[]', REPORT: '' }));
    const overall = () => f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs;
    const card = overall();
    assert.equal(card.route, 'review', fail);
    assert.ok(card.review.startsWith('没评成'), card.review);
    assert.ok(card.review.endsWith(`上一次评完的整体评审（需求分支 head ${h1.slice(0, 12)}）还没关的必须修，这一轮没有重新核实，在当前 head 上待复核：\n- 登录后停在空白页（app.mjs:3）`), card.review);
    assert.deepEqual(f.answer('review', 'REVIEW', 'continue', ''), { route: 'review', feedback: '还有 1 条未关闭的必须修，带着它们继续验收必须在备注写明放行理由（为什么现在不修、依据；次要问题可按需自行记录 issue 并附链接）。这次没有继续。' });
    assert.equal(f.state().overallOverride, undefined);
    assert.equal(f.answer('review', 'REVIEW', 'continue', '已改过跳转，复评没评成，先放行').route, 'continue');
    assert.deepEqual(f.state().overallOverride, { head: f.state().head, reason: '已改过跳转，复评没评成，先放行', openFindings: [{ id: '', level: 'must', title: '登录后停在空白页', location: 'app.mjs:3', detail: '跳转写错' }], reworks: 0 });
    const released = overall();
    assert.deepEqual([released.route, released.overridden, released.auto], ['accept', 'true', 'false'], fail);
    assert.match(released.summary, /^### ⚠ 评审要求修改 · 主 Agent 带问题放行（已返工 0 轮）\n[\s\S]*已改过跳转，复评没评成，先放行[\s\S]*<summary>未关闭的必须修（1 条）<\/summary>\n\n- 登录后停在空白页（app\.mjs:3）/);
    const member = JSON.parse(ready(f).outputs.memberReady);
    assert.deepEqual(member.reviewOverride.openFindings.map(x => x.title), ['登录后停在空白页'], fail);
  }
});

test('带 Coda-Piece 却没收到块正常合入回执的块：PR 与批准卡汇总里那一行注明，收到回执的不注', t => {
  const f = fixture(t); f.run('branch');
  const one = f.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
  f.run('piece-landed', { TITLE: '块一', COMMIT: one, PIECE_RUN: 'piece-1', REVIEWED: 'true', BY: 'agent', PIECE_OVERRIDDEN: 'false', PIECE_OPEN: '[]', PIECE_RETURNS: '0' });
  // 块二推完需求分支后删临时分支失败，需求运行走了 piece-failed，主 Agent 没重跑就提交验收。
  f.land('two', 'second', '块二\n\nCoda-Piece: piece-2');
  f.run('piece-failed', { TITLE: '块二' });
  const pr = submitTo(f);
  const lines = pr.summary.split('\n').filter(line => line.startsWith('- ['));
  assert.equal(lines.length, 2);
  assert.ok(lines[0].endsWith(' 块一'), lines[0]);
  assert.ok(lines[1].endsWith(' 块二 （未收到正常合入回执，请核对块评审记录）'), lines[1]);
  assert.equal(f.calls().filter(c => c.args[1] === 'create' || c.args[1] === 'edit').at(-1).body.includes('块二 （未收到正常合入回执，请核对块评审记录）'), true, 'PR 描述同样注明');
  // 它不算评成过：只合进了这两块也照常整体评审，开了 autoMerge 也不靠块评审自动合并。
  assert.equal(f.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'true');
  f.run('overall-plan', { REVIEWER: 'false' });
  assert.equal(f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs.auto, 'false');
});


test('H1 整体评审干净后又合进一块、却没收到它的合入回执（删临时分支失败走了 piece-failed）：旧 head 的干净评审不授权，填了整体评审者就重评，没填或没评清不自动合并', t => {
  const f = fixture(t); f.run('branch');
  const one = f.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
  f.run('piece-landed', { TITLE: '块一', COMMIT: one, PIECE_RUN: 'piece-1', REVIEWED: 'true', BY: 'agent', PIECE_OVERRIDDEN: 'false', PIECE_OPEN: '[]', PIECE_RETURNS: '0' });
  let pr = submitTo(f, { again: true });
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed([]));
  assert.equal(f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs.auto, 'true', 'H1 上干净：可以自动合并');
  // 回到进行中又合进一块（它其实带着必须修），推完需求分支后删临时分支失败：需求运行只收到 piece-failed。
  f.land('two', 'second', '块二\n\nCoda-Piece: piece-2');
  f.run('piece-failed', { TITLE: '块二' });
  pr = submitTo(f);
  assert.deepEqual(f.state().landed.includes('piece-2') && !f.state().pieceResults['piece-2'], true);
  assert.equal(f.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'true', '填了整体评审者：H2 上重评');
  // 没填整体评审者（不评）：旧 head 的干净评审不授权自动合并。
  f.run('overall-plan', { REVIEWER: 'false' });
  const unreviewed = f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs;
  assert.deepEqual([unreviewed.route, unreviewed.auto], ['accept', 'false']);
  // H2 上评了但没评成：也不自动合并；评清了（H2 上干净）才行。
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-lost');
  assert.equal(f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs.auto, 'false');
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed([]));
  assert.equal(f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs.auto, 'true', 'H2 上独立的整体评审干净：可以自动合并');
});

test('跟上目标分支的块（sync，不带 Coda-Piece）推进了需求分支却没收到回执（删临时分支失败走 piece-failed）：认出它推进来的提交，汇总注明、不按单块跳过整体评审、没评清不自动合并', t => {
  const run = receiptSync => {
    const f = fixture(t); f.run('branch');
    const one = f.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
    f.run('piece-landed', { TITLE: '块一', COMMIT: one, PIECE_RUN: 'piece-1', REVIEWED: 'true', BY: 'agent', PIECE_OVERRIDDEN: 'false', PIECE_OPEN: '[]', PIECE_RETURNS: '0' });
    // 派「跟上 main」：派之前记下需求分支的 head。
    f.run('piece-dispatch', { TITLE: '跟上 main', SYNC: 'true' });
    assert.deepEqual(f.state().dispatched, { title: '跟上 main', sync: true, before: one });
    // 执行者把 main 合进来（它其实带着必须修），合并提交快进进需求分支：不带 Coda-Piece。
    const main = f.advanceMain('m', 'main moved');
    f.git('fetch', '-q', 'origin', 'req/run-1'); f.git('switch', '-q', '--detach', 'FETCH_HEAD'); f.git('merge', '-q', '--no-ff', '--no-edit', main);
    f.git('push', '-q', 'origin', 'HEAD:refs/heads/req/run-1');
    const synced = f.git('rev-parse', 'HEAD');
    if (receiptSync) f.run('piece-landed', { TITLE: '跟上 main', COMMIT: synced, PIECE_RUN: 'piece-sync', REVIEWED: 'true', BY: 'agent', PIECE_OVERRIDDEN: 'false', PIECE_OPEN: '[]', PIECE_RETURNS: '0' });
    else f.run('piece-failed', { TITLE: '跟上 main' });
    assert.equal(f.state().dispatched, undefined);
    return { f, pr: submitTo(f), synced };
  };
  const { f, pr, synced } = run(false);
  assert.deepEqual([f.state().landed, f.state().syncUnreceipted], [['piece-1'], [synced]], 'landed 只认 Coda-Piece，跟上目标分支的块按派块前的 head 认出来');
  const line = pr.summary.split('\n').find(l => l.includes(synced.slice(0, 12)));
  assert.ok(line.endsWith('（未收到正常合入回执，请核对块评审记录）'), line);
  assert.ok(pr.summary.split('\n').find(l => l.includes('piece-1')).endsWith(' 块一'), '收到回执的块不注');
  assert.equal(f.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'true', '不按「只合进了一块且评成过」跳过整体评审');
  f.run('overall-plan', { REVIEWER: 'false' });
  assert.equal(f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs.auto, 'false', '没评：不自动合并');
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed([]));
  assert.equal(f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs.auto, 'true', '当前 head 上独立的整体评审评清了才行');
  // 对照：同样的跟上目标分支的块正常交回了回执：不注、照旧按单块跳过整体评审、可以自动合并。
  const normal = run(true);
  assert.deepEqual(normal.f.state().syncUnreceipted, []);
  assert.doesNotMatch(normal.pr.summary, /未收到正常合入回执/);
  assert.equal(normal.f.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'false');
  assert.equal(normal.f.run('overall', { SUMMARY: normal.pr.summary, AUTO: 'true' }).outputs.auto, 'true');
});

test('需求运行从头重跑（branch 重写 develop.json）：整体评审没关的必须修留作待复核；重跑后复评没评成，仍列出、要写理由、进 memberReady', t => {
  const f = fixture(t), asMember = { DELIVERY: 'deliver-1' }; f.run('branch', asMember);
  const one = f.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
  f.run('piece-landed', { TITLE: '块一', COMMIT: one, PIECE_RUN: 'piece-1', REVIEWED: 'true', BY: 'agent', PIECE_OVERRIDDEN: 'false', PIECE_OPEN: '[]', PIECE_RETURNS: '0' });
  let pr = submitTo(f, { again: true }, asMember);
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed([{ level: 'must', title: '登录后停在空白页', location: 'app.mjs:3', detail: '跳转写错' }]));
  const h1 = f.state().head;
  // 从头重跑：branch 重写 develop.json，整体评审没了，没关的必须修留下来。
  f.run('branch', asMember);
  assert.equal(f.state().overall, undefined);
  assert.deepEqual(f.state().pendingMust, { head: h1, must: [{ level: 'must', kind: 'correctness', title: '登录后停在空白页', location: 'app.mjs:3', detail: '跳转写错' }] });
  // 再从头重跑一次（这次没有 overall）：沿用留下的。
  f.run('branch', asMember);
  assert.equal(f.state().pendingMust.head, h1);
  pr = submitTo(f, {}, asMember);
  assert.equal(f.run('overall-plan', { REVIEWER: 'true' }).outputs.review, 'true', '待复核的必须修：在当前 head 上重评');
  f.run('overall-reviewed', reviewed([], { DECISION: 'INCOMPLETE', LINE: '评审没有完成：没有合格的 review 代码块', FINDINGS: '[]', REPORT: '' }));
  const card = f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs;
  assert.equal(card.route, 'review');
  assert.ok(card.review.endsWith(`上一次评完的整体评审（需求分支 head ${h1.slice(0, 12)}）还没关的必须修，这一轮没有重新核实，在当前 head 上待复核：\n- 登录后停在空白页（app.mjs:3）`), card.review);
  assert.equal(f.answer('review', 'REVIEW', 'continue', '').route, 'review', '零备注不能继续');
  assert.equal(f.answer('review', 'REVIEW', 'continue', '重跑后复评没评成，先放行').route, 'continue');
  const released = f.run('overall', { SUMMARY: pr.summary, AUTO: 'true' }).outputs;
  assert.deepEqual([released.overridden, released.auto], ['true', 'false']);
  const member = JSON.parse(ready(f).outputs.memberReady);
  assert.deepEqual(member.reviewOverride.openFindings.map(x => x.title), ['登录后停在空白页']);
  assert.match(member.reviewOverride.reason, /重跑后复评没评成，先放行/);
  // 评完给出新结论才清掉。
  submitTo(f, { again: true }, asMember);
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed([]));
  assert.equal(f.state().pendingMust, undefined);
});

// —— 受管泳道（独立监督开发）：安装卡登记绑定、合一的设备验收卡、本运行（ownerRunId 是 develop 的 run.id）自己回收 ——
// 运行 ID 是 UUID（LaneBinding v1 的 ownerRunId 就是它）：泳道相关的步骤都按它跑，它的项目是 UUID('1')。
const LANE_RUN = '0e1f2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b';
const UUID = seed => `${seed.repeat(8)}-${seed.repeat(4)}-${seed.repeat(4)}-${seed.repeat(4)}-${seed.repeat(12)}`;
const hex = seed => seed.repeat(40);
const RECLAIMED = { instanceReclaimed: 'true', spaceDeleted: 'true', spaceDeletionPending: 'false' };
// 「读取环境改动」失败的节点历史（coda self node-history）：宿主明确说没有冻结环境，与读取失败。
const HISTORY = error => JSON.stringify({ 'lane-scope': [{ executionId: 'x-1', error }] });
const NO_ENV = HISTORY('运行所属的会话没有冻结的环境'), READ_FAILED = HISTORY('读取环境改动清单超时');
// 冻结环境的改动清单（session-environment-changes 的 snapshot）：本仓 entry，后端仓 UUID('3') unique 映射、没有改动。
const envMember = (mount, projectId, over = {}) => ({ mount, repo: `github.com/example/${mount}`, baseRef: 'main', frozenCommit: hex('f'), expectedBranch: 'work', mapping: 'unique',
  projectId, candidates: [{ id: projectId, name: mount }], worktree: 'present', branch: 'work', head: hex('f'), dirty: false, descendsFromFrozen: true,
  treeChanged: false, disposition: 'unchanged', reasons: [], ...over });
const SNAPSHOT = { version: 1, checkoutId: 'checkout-1', entryProjectId: UUID('1'),
  members: [envMember('fixture', UUID('1'), { mapping: 'entry', head: hex('1'), treeChanged: true, disposition: 'ready' }), envMember('backend', UUID('3'))] };
// 独立监督开发、PR 已开，进入安装与设备验收段签发了一轮：返回 attemptId、按本运行跑步骤的 lane，与登记回收子运行记录的 reclaimRun。
function atLanePreview(t, snapshot) {
  const f = fixture(t); f.run('branch'); f.land('one', 'first'); f.progress('submit', '汇报'); f.run('pr');
  const runs = { ...RUNS, [LANE_RUN]: { local: true, project: UUID('1'), plugin: 'composer', workflow: 'develop', state: 'running' } };
  const lane = (action, extra = {}) => f.run(action, { GITHUB_RUN_ID: LANE_RUN, CODA_RUNS: JSON.stringify(runs), ...extra }).outputs;
  const reclaimRun = (id, outputs, state = 'succeeded') => {
    runs[id] = { local: false, project: UUID('1'), plugin: null, workflow: 'preview-lane-reclaim', state, spec: {}, status: { state, outputs } };
    return JSON.stringify([{ workflow: 'preview-lane-reclaim', runId: id, state }]);
  };
  // 本轮勾了「登记受管泳道」时读到的冻结环境：给了 snapshot 就是读到的清单；没给是读环境失败且宿主说没有冻结环境，先经 lane-plain 记下。
  let scope = snapshot;
  const readScope = () => {
    if (!scope) lane('lane-plain', { CODA_HISTORY: NO_ENV });
    return lane('lane-projects', scope ? { SNAPSHOT: JSON.stringify(scope) } : {});
  };
  // 进一次验收段：签发本轮（不读环境），记下本轮勾了登记时要读到的冻结环境。
  const renew = next => { scope = next; return lane('lane-attempt'); };
  const attempt = renew(snapshot).attempt;
  // 安装卡的答复：binding 给了就勾上「登记受管泳道」并填它（字符串原样填）。本轮还没读过项目范围时先读冻结环境，再核对同一份答复。
  const answer = PREVIEW => {
    const out = lane('preview', { PREVIEW });
    if (out.route !== 'scope') return out;
    assert.equal(readScope().route, 'preview');
    return lane('preview', { PREVIEW });
  };
  const preview = (choice, binding, note = choice === 'progress' ? '后端接口要改' : '') => answer(JSON.stringify({ choice, note,
    ...binding === undefined ? {} : { options: { lane: true }, inputs: { laneBinding: typeof binding === 'string' ? binding : JSON.stringify(binding) } } }));
  // 后端 preview-lane-open 受管模式给的就绪绑定：本仓的 commit 是 PR 的 head，另有不核对的后端仓。
  // 后端项目默认就是本项目（在本次验收中），backendCommit 是 PR 的 head。
  const bound = (attemptId, over = {}) => ({ v: 1, ownerRunId: LANE_RUN, attemptId, backendProjectId: UUID('1'), backendCommit: f.state().head,
    heads: [{ repo: 'example/fixture', commit: f.state().head }, { repo: 'example/backend', commit: hex('e') }],
    machine: UUID('4'), space: '0123456789ab', spaceName: '需求泳道', network: 'net-1', planDigest: '9'.repeat(64), ...over });
  const device = (choice, note = '') => lane('device', { DEVICE: JSON.stringify({ choice, note }) });
  // 一轮回收循环收完全部待回收的泳道，返回续接的路线。
  const reclaimAll = () => {
    for (let i = 0; ; i++) {
      const next = lane('lane-next');
      if (next.route !== 'reclaim') return next.route;
      assert.equal(lane('lane-done', { ATTEMPT: next.attempt, RUNS: reclaimRun(`reclaim-${next.attempt}-${i}`, RECLAIMED) }).route, 'next');
    }
  };
  return { f, lane, renew, reclaimRun, attempt, answer, preview, bound, device, reclaimAll };
}

test('独立 develop 每进一次验收段签发新的 attemptId，签发不读环境：属主是本运行，备注写错回到安装卡不换；勾了「登记受管泳道」才读冻结环境，能开受管泳道的是本项目，环境会话里另有冻结环境 entry、unique 映射的成员项目', t => {
  const { renew, f, attempt, preview } = atLanePreview(t);
  assert.match(attempt, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual([f.state().ownerRunId, f.state().laneAttempt.id, f.state().laneAttempt.projects], [LANE_RUN, attempt, undefined], '签发不读环境');
  assert.deepEqual(['route', 'feedback'].map(k => preview('progress', undefined, ' ')[k]), ['preview', '回到进行中必须在备注中写具体意见。']);
  assert.equal(f.state().laneAttempt.projects, undefined, '没勾登记不读环境');
  assert.equal(preview('installed', '{').route, 'preview');
  assert.deepEqual(f.state().laneAttempt.projects, [UUID('1')], '宿主明确说没有冻结环境：只有本项目');
  assert.equal(f.state().laneAttempt.id, attempt, '回到安装卡不换 attemptId');
  assert.equal(f.state().attempt, undefined, '不占用交付模式 memberReady 的序号 attempt');
  const again = renew(SNAPSHOT).attempt;
  assert.notEqual(again, attempt, '再进一次验收段就是新一轮');
  assert.equal(f.state().laneAttempt.projects, undefined, '新一轮勾了登记再读');
  preview('installed', '{');
  assert.deepEqual(f.state().laneAttempt.projects, [UUID('1'), UUID('3')]);
});

test('独立 develop 没勾「登记受管泳道」：签发与安装答复都不读冻结环境，环境读不到也照常进安装卡和普通设备验收卡', t => {
  const { f, lane, preview } = atLanePreview(t);
  // 不读环境：给签发和安装答复塞一份读取失败的节点历史与坏清单，也不影响。
  const broken = { CODA_HISTORY: READ_FAILED, SNAPSHOT: 'null' };
  const renewed = lane('lane-attempt', broken);
  assert.deepEqual([renewed.route, renewed.error], ['install', undefined]);
  const out = lane('preview', { ...broken, PREVIEW: JSON.stringify({ choice: 'installed', note: '' }) });
  assert.deepEqual([out.route, out.fields], ['device', '[]'], '没有入场字段走普通设备验收卡');
  assert.deepEqual([f.state().laneAttempt.projects, f.state().laneScope, f.state().lanes], [undefined, undefined, undefined]);
  assert.equal(preview('installed').route, 'device');
});

test('独立 develop 勾了「登记受管泳道」读冻结环境失败（读不到、说不清原因、清单不合规范）：不登记，交主 Agent 重新扫描或回到进行中（勾过的绑定留待对账）；重新扫描成功照常核对同一份答复', t => {
  const answer = text => JSON.stringify({ choice: 'installed', note: '', options: { lane: true }, inputs: { laneBinding: text } });
  const { f, lane, attempt, bound } = atLanePreview(t);
  const PREVIEW = answer(JSON.stringify(bound(attempt)));
  assert.equal(lane('preview', { PREVIEW }).route, 'scope', '勾了登记、本轮还没读过项目范围：先读冻结环境');
  const failed = (extra, pattern) => {
    const out = lane('lane-projects', extra);
    assert.equal(out.route, 'failed');
    assert.match(out.error, pattern);
    assert.deepEqual([f.state().laneAttempt.id, f.state().laneAttempt.projects, f.state().laneScope, f.state().lanes], [attempt, undefined, undefined, undefined], '不登记');
  };
  for (const [history, pattern] of [[READ_FAILED, /^读取环境改动清单超时$/], ['{}', /读不到「读取环境改动」失败的原因，不能确认没有冻结环境/]]) {
    lane('lane-plain', { CODA_HISTORY: history });
    assert.equal(f.state().laneScope.mode, 'failed');
    failed({ SNAPSHOT: JSON.stringify(SNAPSHOT) }, pattern);
  }
  for (const snapshot of ['', 'null', JSON.stringify({ ...SNAPSHOT, version: 2 })]) failed({ SNAPSHOT: snapshot }, /^环境改动清单(不是 JSON|不合规范：)/);
  // 失败卡：「重新扫描」回到读取环境改动，成功就回到「读取安装意见」核对同一份答复。
  assert.equal(lane('lane-rescan', { RESPONSE: JSON.stringify({ choice: 'rescan' }), PREVIEW }).route, 'rescan');
  assert.equal(lane('lane-projects', { SNAPSHOT: JSON.stringify(SNAPSHOT) }).route, 'preview');
  assert.deepEqual(f.state().laneAttempt.projects, [UUID('1'), UUID('3')]);
  const out = lane('preview', { PREVIEW });
  assert.deepEqual([out.route, f.state().lanes.map(l => [l.state, l.binding.attemptId])], ['device-lane', [['active', attempt]]]);
  // 「回到进行中」：带着原因回去，勾过的绑定没能核对，留本轮的待对账记录。
  const other = atLanePreview(t), back = answer(JSON.stringify(other.bound(other.attempt, { host: 'token=abcdef123456' })));
  assert.equal(other.lane('preview', { PREVIEW: back }).route, 'scope');
  other.lane('lane-plain', { CODA_HISTORY: READ_FAILED });
  assert.equal(other.lane('lane-projects').route, 'failed');
  assert.equal(other.lane('lane-rescan', { RESPONSE: JSON.stringify({ choice: 'progress', note: '环境坏了，先修' }), PREVIEW: back }).route, 'progress');
  assert.equal(other.f.reason(), '读取冻结环境失败，受管泳道绑定没有登记：\n环境坏了，先修');
  // 原文可能带凭据，不落盘：只留通过格式校验的 space、machine、backendProjectId。
  const [record] = other.f.state().lanes;
  assert.deepEqual(record, { attemptId: other.attempt, stageId: 'acceptance', ownerRunId: LANE_RUN, state: 'reconcile', binding: null, reason: '读取冻结环境失败，绑定没有核对',
    space: other.bound(other.attempt).space, machine: other.bound(other.attempt).machine, backendProjectId: other.bound(other.attempt).backendProjectId, at: record.at });
  assert.doesNotMatch(JSON.stringify(other.f.state()), /token=/);
});

test('独立 develop 的安装卡：「登记受管泳道」的绑定逐条核对 JSON、契约、属主、本轮 attemptId、项目权限与 PR head，不合格回到安装卡不登记；合格的登记，重放不重复', t => {
  const { renew, f, lane, attempt, preview, bound } = atLanePreview(t, SNAPSHOT);
  const head = f.state().head;
  // 勾了却拒收：不登记 active 泳道，只在 develop.json 留一条本轮的待对账记录。
  const refused = (choice, binding, pattern) => {
    const out = preview(choice, binding);
    assert.equal(out.route, 'preview');
    assert.match(out.feedback, pattern);
    assert.deepEqual(f.state().lanes.map(l => [l.attemptId, l.stageId, l.ownerRunId, l.state, l.binding]), [[attempt, 'acceptance', LANE_RUN, 'reconcile', null]], '不登记');
  };
  refused('installed', '{"v":1,', /^受管泳道绑定没有登记：LaneBinding 不是 JSON。改正后重新答复；不需要泳道就不勾「登记受管泳道」。$/);
  refused('installed', ' ', /勾了「登记受管泳道」却没有填绑定/);
  refused('installed', bound(attempt, { ownerRunId: UUID('9') }), new RegExp(`ownerRunId 9{8}-9{4}-9{4}-9{4}-9{12} 不是本运行 ${LANE_RUN}`));
  refused('installed', bound(UUID('8')), new RegExp(`attemptId 8{8}-.* 不是本轮签发的 ${attempt}（旧一轮的绑定不收`));
  // 仓库标识统一成小写 owner/repo 再比对：owner/repo 与 github.com/owner/repo 两种写法带旧 SHA 都拒收。
  for (const repo of ['Example/Fixture', 'example/fixture']) {
    refused('installed', bound(attempt, { heads: [{ repo, commit: hex('e') }] }), new RegExp(`${repo.replace(/[./]/g, '\\$&')} 的 commit e{40} 不是PR 的 head ${head}`));
  }
  refused('installed', bound(attempt, { extra: 1 }), /LaneBinding 有不认识的字段。/);
  refused('installed', bound(attempt, { backendProjectId: 'backend' }), /backendProjectId 须为小写 UUID/);
  refused('installed', bound(attempt, { heads: [{ repo: 'github.com/example/fixture', commit: head }] }), /heads\[0\]\.repo 须为 owner\/repo/);
  refused('installed', JSON.stringify(bound(attempt, { heads: [{ repo: { toString: null }, commit: 'bad' }] })), /heads\[0\]\.commit 须为 40 位小写十六进制/);
  refused('installed', bound(attempt, { space: 'space-1' }), /space 须为 12 位小写十六进制/);
  // 后端项目就是本项目（在本次验收中）：backendCommit 要是 PR 的 head。
  refused('installed', bound(attempt, { backendCommit: hex('d') }),
    new RegExp(`backendCommit d{40} 不是后端项目 1{8}-1{4}-1{4}-1{4}-1{12} 的PR 的 head ${head}（后端在本次验收中时，preview-lane-open 要传 commit=它的待验 head）`));
  for (const missing of ['spaceName', 'network']) refused('installed', bound(attempt, { [missing]: undefined }), /绑定缺 spaceName 或 network/);
  refused('installed', bound(attempt, { backendProjectId: UUID('7') }), /backendProjectId 7{8}-.* 不是本运行能运行回收的项目（只有本项目或冻结环境里的成员项目能开受管泳道）/);
  refused('progress', bound(attempt, { ownerRunId: UUID('9') }), /不是本运行/);
  assert.equal(f.reason(), '', '没登记就没回到进行中');
  assert.equal(preview('installed', bound(attempt, { backendProjectId: UUID('3'), backendCommit: hex('d') })).route, 'device-lane', '冻结环境里的成员项目可以，它不在本次验收里，backendCommit 不比对');
  assert.equal(preview('installed', bound(attempt, { backendProjectId: UUID('3'), backendCommit: hex('d') })).route, 'device-lane', '重放同一份答复');
  assert.deepEqual(f.state().lanes.map(l => [l.binding.attemptId, l.stageId, l.state, l.attemptId]), [[attempt, 'acceptance', 'active', undefined]], '待对账记录升级为 active，不重复登记');
  // 没勾「登记受管泳道」时填了也不读。
  const next = renew().attempt;
  assert.equal(lane('preview', { PREVIEW: JSON.stringify({ choice: 'installed', options: { lane: false }, inputs: { laneBinding: JSON.stringify(bound(next)) } }) }).route, 'device');
  assert.equal(f.state().lanes.length, 1);
});

test('独立 develop 的设备验收卡：有 active 绑定时走受管卡 device-lane，fields 是「进入验收」与规范化的绑定（过协议 fieldsProblem，没有 machine.open-view），没有绑定走普通卡 device、fields 是空列表；换一轮登记时旧泳道转待回收', t => {
  const { renew, lane, attempt, preview, bound, f } = atLanePreview(t);
  const plain = preview('installed');
  assert.deepEqual([plain.route, plain.fields], ['device', '[]']);
  const full = bound(attempt, { host: 'coda-preview@rig' });
  const out = preview('installed', full), fields = JSON.parse(out.fields);
  assert.deepEqual(fields[0], { type: 'operations', id: 'lane-entry-v1', label: '进入验收',
    steps: [{ op: 'space.join', args: { id: '0123456789ab', name: '需求泳道', network: 'net-1' } }, { op: 'machine.open', args: { id: UUID('4') } }] });
  assert.deepEqual([fields[1].type, fields[1].id, fields[1].label, JSON.parse(fields[1].text)], ['code', 'lane-binding-v1', '泳道绑定', full]);
  assert.doesNotMatch(fields[1].text, /\s/, '规范化：无空白');
  assert.equal(fieldsProblem(fields, '设备验收'), null);
  assert.doesNotMatch(out.fields, /machine\.open-view/);
  assert.equal(out.route, 'device-lane');
  const next = renew().attempt;
  assert.match(JSON.parse(preview('installed', bound(next, { spaceName: '第二轮' })).fields)[1].text, new RegExp(`"attemptId":"${next}"`));
  assert.deepEqual(f.state().lanes.map(l => l.state), ['reclaim-pending', 'active']);
});

test('独立 develop 设备验收「通过」：泳道转待回收，出验收段进回收循环；回收参数是后端项目、提交与 { host, run: attemptId, ownerRunId, strict: true }，收完续接告诉主 Agent 验收通过', t => {
  const { renew, f, lane, reclaimRun, attempt, preview, bound, device } = atLanePreview(t);
  const stale = attempt;
  assert.equal(preview('installed', bound(stale)).route, 'device-lane');
  // 不行回到进行中、再提交验收：重新进段换一轮，上一轮的绑定不收。
  const current = renew().attempt;
  assert.equal(preview('installed', bound(stale)).route, 'preview', '本轮已换，上一轮的 attemptId 不收');
  assert.equal(preview('installed', bound(current, { host: 'coda-preview@rig' })).route, 'device-lane');
  assert.equal(device('yes').route, 'lanes');
  assert.deepEqual(f.state().laneLoop, { resume: 'passed', skipped: [] });
  assert.deepEqual(f.state().lanes.map(l => [l.state, l.releaseReason]), [['reclaim-pending', '换新一轮验收'], ['reclaim-pending', '设备验收通过']], '换一轮转出的和这次放开的都要回收');
  for (const id of [stale, current]) {
    const next = lane('lane-next');
    assert.deepEqual([next.route, next.attempt, next.project, next.commit, JSON.parse(next.inputs)],
      ['reclaim', id, UUID('1'), f.state().head, { ...id === current ? { host: 'coda-preview@rig' } : {}, run: id, ownerRunId: LANE_RUN, strict: true }]);
    assert.equal(lane('lane-done', { ATTEMPT: id, RUNS: reclaimRun(`reclaim-${id}`, { instanceReclaimed: 'true', spaceDeleted: 'false', spaceDeletionPending: 'true' }) }).route, 'next');
  }
  const { state, reclaim } = f.state().lanes[1];
  assert.deepEqual([state, reclaim.instanceReclaimed, reclaim.spaceDeleted, reclaim.spaceDeletionPending], ['reclaimed', true, false, true], '空间待删不写成已删');
  assert.equal(lane('lane-next').route, 'passed');
  assert.equal(f.reason(), '', '通过不回到进行中');
});

test('独立 develop 设备验收「不行」、带着绑定「回到进行中」都先回收再续接进行中；只为回收而登记的绑定不要求 spaceName、network', t => {
  const { renew, f, lane, attempt, preview, bound, device, reclaimAll } = atLanePreview(t);
  preview('installed', bound(attempt));
  assert.equal(device('no', '按钮错位').route, 'lanes');
  assert.deepEqual([f.state().lanes[0].releaseReason, f.state().laneLoop.resume], ['设备验收不行', 'progress']);
  assert.equal(reclaimAll(), 'progress');
  assert.equal(f.reason(), '设备验收不通过：\n按钮错位');
  f.progress('submit', '汇报');
  const second = renew().attempt;
  assert.equal(preview('progress', bound(second, { network: undefined, spaceName: undefined })).route, 'lanes');
  assert.deepEqual([f.state().lanes[1].state, f.state().lanes[1].releaseReason, f.state().laneLoop.resume], ['reclaim-pending', '回到进行中', 'progress']);
  assert.equal(reclaimAll(), 'progress');
  assert.equal(f.reason(), '安装预览版需处理：\n后端接口要改');
  assert.deepEqual(f.state().lanes.map(l => l.state), ['reclaimed', 'reclaimed']);
  // 都收完了：再给结论照原路线走，不进循环。
  assert.equal(device('no').route, 'progress');
  assert.equal(device('yes').route, 'passed');
});

test('独立 develop 放弃（进行中或暂停后）：先回收泳道再续接放弃后的流程；都收完后再放弃直接走原路线', t => {
  const { renew, f, lane, attempt, preview, bound, reclaimAll } = atLanePreview(t);
  preview('installed', bound(attempt));
  assert.equal(lane('progress', { PROGRESS: JSON.stringify({ choice: 'abandon' }) }).route, 'lanes');
  assert.deepEqual([f.state().lanes[0].releaseReason, f.state().laneLoop.resume], ['放弃需求', 'abandon']);
  assert.equal(reclaimAll(), 'abandon');
  const second = renew().attempt;
  preview('installed', bound(second));
  assert.equal(lane('paused', { PAUSED: JSON.stringify({ choice: 'abandon' }) }).route, 'lanes');
  assert.equal(reclaimAll(), 'abandon');
  assert.equal(lane('paused', { PAUSED: JSON.stringify({ choice: 'abandon' }) }).route, 'abandon');
  assert.equal(lane('progress', { PROGRESS: JSON.stringify({ choice: 'abandon' }) }).route, 'abandon');
});

test('独立 develop 回收失败保持待回收：可重试；「先保留待回收」须写理由，本轮跳过续接原路线，下一个回收点再试', t => {
  const { f, lane, reclaimRun, attempt, preview, bound, device } = atLanePreview(t);
  preview('installed', bound(attempt));
  device('yes');
  lane('lane-next');
  lane('lane-error', { ATTEMPT: attempt });
  let { state, reclaim } = f.state().lanes[0];
  assert.deepEqual([state, reclaim.attempts, reclaim.lastError], ['reclaim-pending', 1, '读不到失败原因']);
  assert.equal(lane('lane-ask', { ATTEMPT: attempt }).body, `泳道 ${attempt}（后端项目 ${UUID('1')} @ ${f.state().head}，空间 0123456789ab）回收失败，第 1 次：读不到失败原因\n泳道仍记为待回收，不会当作已收。`);
  assert.deepEqual(lane('lane-stuck', { ATTEMPT: attempt, RESPONSE: JSON.stringify({ choice: 'retry' }) }), { feedback: '', route: 'next' });
  assert.equal(lane('lane-next').attempt, attempt, '重试还是这一条');
  assert.equal(lane('lane-done', { ATTEMPT: attempt, RUNS: reclaimRun('reclaim-1', { spaceDeleted: 'true' }) }).route, 'failed');
  assert.match(lane('lane-ask', { ATTEMPT: attempt }).body, /第 2 次：回收运行 reclaim-1 没有报告实例已回收（instanceReclaimed=无；子运行已成功，回执待核对，重试时重读这个子运行）\n回收运行：coda:\/\/workflow-runs\/reclaim-1\n/);
  assert.equal(f.state().lanes[0].reclaim.unread, true, '子运行已成功：待核对，重试重读同一个子运行');
  assert.deepEqual(lane('lane-stuck', { ATTEMPT: attempt, RESPONSE: JSON.stringify({ choice: 'keep', note: ' ' }) }), { feedback: '先保留待回收必须在备注中写理由。', route: 'stuck' });
  assert.equal(lane('lane-stuck', { ATTEMPT: attempt, RESPONSE: JSON.stringify({ choice: 'keep', note: '后端主机维护中' }) }).route, 'next');
  assert.equal(lane('lane-next').route, 'passed', '本轮跳过它，续接原路线');
  ({ state } = f.state().lanes[0]);
  assert.deepEqual([state, f.state().lanes[0].deferred.reason], ['reclaim-pending', '后端主机维护中'], '绝不静默标成已收');
  // 下一个回收点（这里是放弃）再试这一条。
  assert.equal(lane('progress', { PROGRESS: JSON.stringify({ choice: 'abandon' }) }).route, 'lanes');
  assert.equal(lane('lane-next').attempt, attempt);
});

test('独立 develop 没开泳道：安装、设备验收、放弃都照原路线走，不进回收循环，develop.json 不补出 lanes；从头重跑留着登记过的泳道', t => {
  const { renew, f, lane, preview, bound, device, reclaimAll } = atLanePreview(t);
  const { attempt, route } = renew();
  assert.equal(route, 'install', '没有泳道：换一轮照原路线进安装卡');
  assert.equal(preview('progress').route, 'progress');
  assert.deepEqual(['route', 'fields'].map(k => preview('installed')[k]), ['device', '[]']);
  assert.equal(device('no').route, 'progress');
  assert.equal(device('yes').route, 'passed');
  assert.equal(lane('progress', { PROGRESS: JSON.stringify({ choice: 'abandon' }) }).route, 'abandon');
  assert.equal(lane('paused', { PAUSED: JSON.stringify({ choice: 'abandon' }) }).route, 'abandon');
  assert.deepEqual([f.state().lanes, f.state().laneLoop], [undefined, undefined]);
  preview('installed', bound(attempt));
  f.run('branch');
  assert.deepEqual([f.state().ownerRunId, f.state().lanes.map(l => l.binding.attemptId)], [LANE_RUN, [attempt]]);
  // 重跑后换一轮：上一轮还 active 的泳道立即转待回收，进新安装卡之前就回收完；新一轮不勾登记，卡面照旧。
  const renewed = renew();
  assert.notEqual(renewed.attempt, attempt);
  assert.equal(renewed.route, 'lanes');
  assert.deepEqual([f.state().lanes.map(l => [l.state, l.releaseReason]), f.state().laneLoop], [[['reclaim-pending', '换新一轮验收']], { resume: 'install', skipped: [] }]);
  assert.equal(reclaimAll(), 'install', '收完续接本轮的安装卡');
  assert.deepEqual(f.state().lanes.map(l => l.state), ['reclaimed']);
  assert.deepEqual(['route', 'fields'].map(k => preview('installed')[k]), ['device', '[]']);
  assert.equal(device('yes').route, 'passed');
});

test('独立 develop 登记时还有 active 的旧泳道：登记成功后随即进回收循环，收完回到本轮安装卡再答一次（同一份绑定按重放）', t => {
  const { f, attempt, preview, bound, reclaimAll } = atLanePreview(t);
  const path = join(f.env.CODA_ARTIFACTS, 'develop.json'), old = bound(UUID('5'));
  writeFileSync(path, JSON.stringify({ ...f.state(), lanes: [{ binding: old, stageId: 'acceptance', state: 'active', registeredAt: 'x', reclaim: {} }] }));
  const out = preview('installed', bound(attempt));
  assert.deepEqual([out.route, out.feedback], ['lanes', '本轮泳道已登记；上一条泳道已先回收。请再答一次「已装好」（同一份绑定按重放处理）。']);
  assert.deepEqual(f.state().lanes.map(l => [l.binding.attemptId, l.state]), [[UUID('5'), 'reclaim-pending'], [attempt, 'active']]);
  assert.equal(reclaimAll(), 'install');
  const again = preview('installed', bound(attempt));
  assert.deepEqual([again.route, again.feedback, JSON.parse(again.fields)[0].id], ['device-lane', '', 'lane-entry-v1']);
  assert.deepEqual(f.state().lanes.map(l => l.state), ['reclaimed', 'active']);
});

test('独立 develop 声明开过泳道却拿不到合法绑定：留待对账记录（绝不回收），改不勾照常推进；只把损坏记录改成 reconcile、没有可回收项时也落盘', t => {
  const { renew, f, attempt, preview, bound, device, lane } = atLanePreview(t);
  assert.equal(preview('progress', bound(attempt, { backendProjectId: UUID('7') })).route, 'preview');
  assert.deepEqual(f.state().lanes.map(l => [l.attemptId, l.state, l.binding, /不是本运行能运行回收的项目/.test(l.reason), l.backendProjectId, 'raw' in l]),
    [[attempt, 'reconcile', null, true, UUID('7'), false]]);
  assert.equal(preview('progress').route, 'progress', '改为不勾照常回到进行中，没有可回收的');
  assert.equal(device('yes').route, 'passed');
  assert.equal(renew().route, 'install');
  assert.deepEqual(f.state().lanes.map(l => l.state), ['reconcile'], '待对账记录不丢、不回收');
  // 损坏的 active 记录：回收点把它改成 reconcile，没有可回收的也要落盘。
  const path = join(f.env.CODA_ARTIFACTS, 'develop.json');
  writeFileSync(path, JSON.stringify({ ...f.state(), lanes: [{ binding: { ...bound(attempt), attemptId: 'develop-1' }, stageId: 'acceptance', state: 'active', registeredAt: 'x', reclaim: {} }] }));
  assert.equal(device('no').route, 'progress');
  assert.deepEqual(f.state().lanes.map(l => l.state), ['reconcile']);
});

test('独立 develop 早退也留对账，结束时（已完成、已放弃）在未收完清单里输出待对账的轮次、阶段与原因；没有就不出现；合法绑定早退照样登记为本轮 active，换轮时回收', t => {
  const { f, lane, renew, attempt, answer, bound, reclaimAll } = atLanePreview(t);
  assert.equal('lanes' in lane('abandoned'), false, '没有未收完的：已放弃不出现 lanes');
  const merged = lane('merge');
  assert.deepEqual([merged.route, 'lanes' in merged], ['merged', false], '没有未收完的：已完成不出现 lanes');
  // 「回到进行中」备注为空的早退：勾了登记、绑定不合法，先留待对账记录再回卡。
  const back = binding => answer(JSON.stringify({ choice: 'progress', note: ' ', options: { lane: true }, inputs: { laneBinding: typeof binding === 'string' ? binding : JSON.stringify(binding) } }));
  assert.deepEqual(['route', 'feedback'].map(k => back('{')[k]), ['preview', '回到进行中必须在备注中写具体意见。']);
  assert.deepEqual(f.state().lanes.map(l => [l.attemptId, l.stageId, l.state, l.binding, l.reason]), [[attempt, 'acceptance', 'reconcile', null, 'LaneBinding 不是 JSON']]);
  const text = `未收完的受管泳道（须人工处理）：\n- 泳道 ${attempt}（阶段 acceptance）：待对账：绑定缺失或不合法（LaneBinding 不是 JSON），流程不会按猜出来的 ID 回收，须人工核对删除`;
  assert.equal(lane('abandoned').lanes, text);
  assert.equal(lane('merge').lanes, text);
  // 合法绑定 + 备注为空（泳道已经开了）：答复仍拒收回卡、不回到进行中，但待对账记录原地升级为本轮 active 登记；重放同一份不重复登记。
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(['route', 'feedback'].map(k => back(bound(attempt))[k]), ['preview', '回到进行中必须在备注中写具体意见。']);
    assert.deepEqual(f.state().lanes.map(l => [l.binding?.attemptId, l.state]), [[attempt, 'active']]);
  }
  assert.equal(f.reason(), '', '没回到进行中');
  // 下一轮换 attempt：这条泳道转待回收，进安装卡之前就收掉。
  assert.equal(renew().route, 'lanes');
  assert.deepEqual(f.state().lanes.map(l => [l.state, l.releaseReason]), [['reclaim-pending', '换新一轮验收']]);
  assert.equal(reclaimAll(), 'install');
  assert.deepEqual(f.state().lanes.map(l => l.state), ['reclaimed']);
});

test('独立 develop 用了受管泳道（有 v1 记录）：合并卡与合并后、放弃后都去掉 preview-lane-reclaim，其他挂点照常；没有 v1 记录时照旧展示并执行，放弃走原调用（不带 only）', async t => {
  const { f, lane, attempt, preview } = atLanePreview(t);
  const { route, params } = await definition();
  const joiners = JSON.stringify([{ id: 'preview-lane-reclaim', name: '回收预览泳道', default: true }, { id: 'deploy', name: '部署', default: true }]);
  const tick = { 'preview-lane-reclaim': true, deploy: true, notify: true };
  const flows = () => {
    const shown = lane('merged-joiners', { LIST: joiners }).list;
    const picked = lane('approval', { APPROVAL: JSON.stringify({ choice: 'merge', options: tick, inputs: {}, note: '' }), JOINERS: shown });
    // 放弃：按 abandoned-scope 的输出分流；走原调用（abandoned-flows）时不带 only，加入者全跑。
    const step = route('abandoned-managed', { 'abandoned-scope': typedOutputs(lane('abandoned-scope')) });
    const abandoned = step === 'abandoned-flows' ? { step, only: params(step).only } : { step, only: JSON.parse(lane('abandoned-joiners', { LIST: joiners }).only) };
    return { shown: JSON.parse(shown).map(j => j.id), merged: JSON.parse(picked.only), abandoned };
  };
  assert.deepEqual(flows(), { shown: ['preview-lane-reclaim', 'deploy'], merged: ['preview-lane-reclaim', 'deploy'], abandoned: { step: 'abandoned-flows', only: undefined } },
    '没有 v1 记录：行为不变，放弃走原来不带 only 的调用、不经 hook-joiners');
  // 只有待对账记录（勾了登记、绑定不合法）也算 v1 记录。
  assert.equal(preview('installed', '{').route, 'preview');
  assert.deepEqual(f.state().lanes.map(l => [l.attemptId, l.state]), [[attempt, 'reconcile']]);
  assert.deepEqual(flows(), { shown: ['deploy'], merged: ['deploy'], abandoned: { step: 'abandoned-joiners', only: ['deploy'] } }, '合并卡不展示，合并后、放弃后都不执行回收挂点');
  assert.deepEqual(JSON.parse(lane('merged-joiners', { LIST: '[]' }).list), []);
  assert.equal(lane('abandoned-joiners', { LIST: JSON.stringify([{ id: 'preview-lane-reclaim', name: '回收' }]) }).only, '[]', '只剩回收挂点：一个都不启动');
});

test('独立 develop 结束时列出未收完的泳道：回收失败先保留（reclaim-pending）与空间待删除（spaceDeletionPending）在合并、放弃的输出里都有，附空间、回收运行与原因', t => {
  const { f, lane, reclaimRun, renew, attempt, preview, bound, device } = atLanePreview(t);
  preview('installed', bound(attempt));
  assert.equal(device('yes').route, 'lanes');
  lane('lane-next');
  assert.equal(lane('lane-done', { ATTEMPT: attempt, RUNS: reclaimRun('reclaim-1', {}, 'failed') }).route, 'failed');
  assert.equal(lane('lane-stuck', { ATTEMPT: attempt, RESPONSE: JSON.stringify({ choice: 'keep', note: '后端主机维护中' }) }).route, 'next');
  assert.equal(lane('lane-next').route, 'passed');
  const pending = `- 泳道 ${attempt}（阶段 acceptance，空间 0123456789ab，回收运行 coda://workflow-runs/reclaim-1）：未回收（reclaim-pending；已失败 1 次，最近：回收运行 reclaim-1 没有成功（failed），重试时重新回收；先保留的理由：后端主机维护中）`;
  assert.equal(lane('merge').lanes, `未收完的受管泳道（须人工处理）：\n${pending}`);
  assert.equal(lane('abandoned').lanes, `未收完的受管泳道（须人工处理）：\n${pending}`);
  // 下一轮换 attempt 时收掉它（这次实例已回收、空间待删除），再登记一条也回收成空间待删除：两条都列出。
  assert.equal(renew().route, 'lanes');
  assert.equal(lane('lane-next').attempt, attempt);
  assert.equal(lane('lane-done', { ATTEMPT: attempt, RUNS: reclaimRun('reclaim-2', { ...RECLAIMED, spaceDeleted: 'false', spaceDeletionPending: 'true' }) }).route, 'next');
  assert.equal(lane('lane-next').route, 'install');
  const second = f.state().laneAttempt.id;
  preview('installed', bound(second));
  device('no', '按钮错位');
  lane('lane-next');
  assert.equal(lane('lane-done', { ATTEMPT: second, RUNS: reclaimRun('reclaim-3', { ...RECLAIMED, spaceDeleted: 'false', spaceDeletionPending: 'true' }) }).route, 'next');
  assert.deepEqual(f.state().lanes.map(l => [l.state, l.reclaim.spaceDeletionPending]), [['reclaimed', true], ['reclaimed', true]]);
  const deleting = (id, run) => `- 泳道 ${id}（阶段 acceptance，空间 0123456789ab，回收运行 coda://workflow-runs/${run}）：实例已回收，空间待删除`;
  const text = `未收完的受管泳道（须人工处理）：\n${deleting(attempt, 'reclaim-2')}\n${deleting(second, 'reclaim-3')}`;
  assert.equal(lane('merge').lanes, text);
  assert.equal(lane('abandoned').lanes, text);
});

test('独立 develop 早退时只为回收而登记的绑定（缺 spaceName、network）不阻断设备验收：之后「已装好」不勾登记，设备卡照常发出、没有入场字段，泳道仍在台账等回收', t => {
  const { f, lane, attempt, answer, preview, bound, device } = atLanePreview(t);
  const recycleOnly = bound(attempt, { spaceName: undefined, network: undefined });
  const back = answer(JSON.stringify({ choice: 'progress', note: ' ', options: { lane: true }, inputs: { laneBinding: JSON.stringify(recycleOnly) } }));
  assert.deepEqual([back.route, back.feedback], ['preview', '回到进行中必须在备注中写具体意见。']);
  assert.deepEqual(f.state().lanes.map(l => [l.binding.attemptId, l.state, 'spaceName' in l.binding]), [[attempt, 'active', false]], '早退照样登记，用于回收');
  const out = preview('installed');
  assert.deepEqual([out.route, out.fields], ['device', '[]'], '退回普通设备卡，不出 lane-entry-v1');
  assert.equal(device('yes').route, 'lanes');
  assert.deepEqual([f.state().lanes[0].state, lane('lane-next').attempt], ['reclaim-pending', attempt], '泳道照常回收');
});

test('独立 develop 回收子运行已成功、读结果失败：子运行 ID 先落盘，重试重读同一个子运行照实记下，不再起第二个回收运行', t => {
  const { f, lane, reclaimRun, attempt, preview, bound, device } = atLanePreview(t);
  preview('installed', bound(attempt));
  device('yes');
  assert.equal(lane('lane-next').route, 'reclaim');
  const runs = JSON.stringify([{ workflow: 'preview-lane-reclaim', runId: 'reclaim-1', state: 'succeeded' }]);
  assert.equal(lane('lane-done', { ATTEMPT: attempt, RUNS: runs }).route, 'failed');
  assert.deepEqual(['run', 'unread', 'attempts'].map(k => f.state().lanes[0].reclaim[k]), ['reclaim-1', true, 1]);
  assert.equal(lane('lane-stuck', { ATTEMPT: attempt, RESPONSE: JSON.stringify({ choice: 'retry' }) }).route, 'next');
  // 还读不到：重读仍失败，交回收失败卡，不给出 reclaim。
  const unread = lane('lane-next');
  assert.deepEqual([unread.route, unread.attempt, unread.project], ['failed', attempt, undefined]);
  assert.equal(f.state().lanes[0].reclaim.attempts, 2);
  reclaimRun('reclaim-1', { instanceReclaimed: 'true', spaceDeleted: 'false', spaceDeletionPending: 'true' });
  const read = lane('lane-next');
  assert.deepEqual([read.route, read.project], ['passed', undefined]);
  const { state, reclaim } = f.state().lanes[0];
  assert.deepEqual([state, reclaim.run, reclaim.instanceReclaimed, reclaim.spaceDeleted, reclaim.spaceDeletionPending, 'unread' in reclaim], ['reclaimed', 'reclaim-1', true, false, true, false]);
});

test('develop.bpmn 的受管泳道：进段前签发 attemptId 不读环境，勾了登记才读冻结环境，安装卡两个选项带同样的可选绑定，普通设备卡不变、有入场字段才走受管设备卡，回收循环照需求交付的写法并按续接点回到原路线', async () => {
  const { nodes, values, params, route, next, elements } = await definition();
  assert.equal(route('acceptance-choice', { inputs: { devices: true, delivery: '' } }), 'lane-attempt');
  assert.equal(route('acceptance-choice', { inputs: { devices: true, delivery: 'parent' } }), 'premerge', '交付模式不进验收段');
  // 签发不读环境：没有 SNAPSHOT、没有失败出口。
  assert.deepEqual(params('lane-attempt'), { attempt: undefined, route: undefined });
  assert.equal(next('lane-attempt'), 'lane-attempt-gate');
  assert.deepEqual(elements.filter(e => e.sourceRef === nodes['lane-attempt-gate']).map(e => e.targetRef.id).sort(), ['acceptance', 'lane-next']);
  assert.equal(route('lane-attempt-gate', { 'lane-attempt': { route: 'install' } }), 'acceptance');
  assert.equal(route('lane-attempt-gate', { 'lane-attempt': { route: 'lanes' } }), 'lane-next', '换一轮先回收旧泳道');
  // 安装答复勾了登记、本轮还没读过项目范围：段内读冻结环境，读完回到「读取安装意见」核对同一份答复。
  const segment = nodes.acceptance.flowElements;
  for (const id of ['lane-scope', 'lane-plain', 'lane-projects', 'lane-scope-failed', 'lane-rescan']) assert.ok(segment.includes(nodes[id]), `${id} 在验收段内`);
  assert.equal(route('after-preview', { 'preview-result': { route: 'scope' } }), 'lane-scope');
  assert.equal(nodes['lane-scope'].action, 'session-environment-changes');
  const plain = elements.find(e => e.attachedToRef === nodes['lane-scope']);
  assert.equal(elements.find(e => e.sourceRef === plain).targetRef.id, 'lane-plain', '读环境失败先记下是没有冻结环境还是读取失败');
  assert.equal(next('lane-plain'), 'lane-projects');
  assert.equal(next('lane-scope'), 'lane-projects');
  assert.deepEqual(params('lane-projects'), { SNAPSHOT: '=lane-scope.snapshot', route: undefined, error: undefined });
  assert.equal(route('lane-projects-gate', { 'lane-projects': { route: 'preview' } }), 'preview-result', '读到就核对同一份答复');
  assert.equal(route('lane-projects-gate', { 'lane-projects': { route: 'failed' } }), 'lane-scope-failed', '读取失败交可重试卡');
  assert.ok(nodes['lane-scope-failed'].documentation[0].text.includes('{{lane-projects.error}}'));
  assert.equal(next('lane-scope-failed'), 'lane-rescan');
  assert.deepEqual(params('lane-rescan'), { RESPONSE: '=lane-scope-failed', PREVIEW: '=preview', route: undefined });
  assert.equal(route('lane-rescan-gate', { 'lane-rescan': { route: 'rescan' } }), 'lane-scope', '重新扫描');
  assert.equal(route('lane-rescan-gate', { 'lane-rescan': { route: 'progress' } }), 'acceptance-return');
  const doc = nodes.preview.documentation[0].text;
  for (const part of ['ownerRunId={{run.id}}', 'attemptId={{lane-attempt.attempt}}', 'preview-lane-open', 'requirement={{lane-attempt.attempt}}', 'managed=true', 'plan（JSON）', 'heads', 'backendProjectId 传后端项目的 UUID', 'commit={{pr.head}}',
    '在本项目（或冻结环境里的成员项目）', '「登记受管泳道」', '不会再另发一张「验收完了」卡', '选「回到进行中」也勾上「登记受管泳道」']) assert.ok(doc.includes(part), part);
  // 安装卡交主 Agent、没有 coda:field：绑定是「已装好」「回到进行中」上同一个可选勾选项带的输入。
  assert.equal(nodes.preview.assignee, undefined);
  assert.deepEqual(values(nodes.preview).map(v => [v.$type, v.id, v.options.map(o => [o.$type, o.value])]), ['installed', 'progress'].map(id => ['coda:Choice', id, [['coda:OptionList', values(nodes.preview)[0].options[0].value]]]));
  const options = evaluateTyped(values(nodes.preview)[0].options[0].value.slice(1), {});
  assert.deepEqual(options, [{ id: 'lane', name: '登记受管泳道', detail: '要验收后端或需要泳道时勾上，填 preview-lane-open 给的受管就绪绑定',
    inputs: [{ id: 'laneBinding', label: '受管泳道绑定（LaneBinding v1 JSON）' }] }]);
  assert.deepEqual(values(nodes['preview-result']).filter(v => v.$type === 'coda:Output').map(v => v.name), ['route', 'feedback', 'fields']);
  // 普通设备卡与 main 一致：没有卡片字段，文案保留截图提示；没有入场字段的路线一律走它。
  assert.equal(nodes.device.assignee, 'user');
  assert.deepEqual(values(nodes.device).map(v => [v.$type, v.id]), [['coda:Choice', 'yes'], ['coda:Choice', 'no']]);
  assert.ok(nodes.device.documentation[0].text.endsWith('请在设备上验收。选「不行」时建议写具体意见或附上截图（不强制），交回主 Agent，回到需求进行中。'));
  assert.equal(route('after-preview', { 'preview-result': { route: 'device' } }), 'device');
  // 受管设备卡：只有 route 为 device-lane 时走，带 fields 与同样的 yes/no，交用户，不提示附截图；答复交同一个「读取验收意见」。
  assert.equal(route('after-preview', { 'preview-result': { route: 'device-lane' } }), 'device-lane');
  assert.equal(nodes['device-lane'].assignee, 'user');
  assert.deepEqual(values(nodes['device-lane']).map(v => [v.$type, v.id ?? v.value]), [['coda:Fields', '=preview-result.fields'], ['coda:Choice', 'yes'], ['coda:Choice', 'no']]);
  const laneDoc = nodes['device-lane'].documentation[0].text;
  assert.doesNotMatch(laneDoc, /附上截图/);
  for (const part of ['进入验收', '选「不行」时写具体意见；截图可另发给主 Agent。']) assert.ok(laneDoc.includes(part), part);
  assert.equal(next('device'), 'device-result');
  assert.equal(next('device-lane'), 'device-result');
  const answer = params('device-result').DEVICE.slice(1);
  for (const card of ['device', 'device-lane']) {
    assert.deepEqual(evaluateTyped(answer, { 'preview-result': { route: card }, device: { choice: 'yes', card: 'device' }, 'device-lane': { choice: 'no', card: 'device-lane' } }).card, card);
  }
  for (const [gateway, result] of [['after-preview', 'preview-result'], ['after-device', 'device-result']]) assert.equal(route(gateway, { [result]: { route: 'lanes' } }), 'acceptance-lanes');
  for (const [gateway, result] of [['after-progress', 'progress-result'], ['after-paused', 'paused-result'], ['acceptance-route', 'acceptance']]) assert.equal(route(gateway, { [result]: { route: 'lanes' } }), 'lane-next');
  // 续接：通过去告诉主 Agent 验收通过（再合并前检查），不行与回到进行中去进行中，放弃去放弃后的流程；还有要收的就回收。
  for (const [value, target] of [['passed', 'tell-device'], ['progress', 'resume'], ['abandon', 'abandoned-scope'], ['install', 'acceptance'], ['failed', 'lane-ask'], ['reclaim', 'lane-reclaim']]) {
    assert.equal(route('lane-gate', { 'lane-next': { route: value } }), target, value);
  }
  assert.equal(nodes['lane-reclaim'].action, 'run-workflows');
  assert.deepEqual(params('lane-reclaim'), { project: '=lane-next.project', commit: '=lane-next.commit', hook: 'merged', only: '["preview-lane-reclaim"]', inputs: '=lane-next.inputs' });
  const broke = elements.find(e => e.attachedToRef === nodes['lane-reclaim']);
  assert.equal(elements.find(e => e.sourceRef === broke).targetRef.id, 'lane-error', '挂错误边界');
  assert.equal(next('lane-reclaim'), 'lane-done');
  assert.equal(route('lane-done-gate', { 'lane-done': { route: 'failed' } }), 'lane-ask');
  assert.equal(route('lane-done-gate', { 'lane-done': { route: 'next' } }), 'lane-next');
  assert.equal(next('lane-error'), 'lane-ask');
  assert.equal(next('lane-ask'), 'lane-stuck');
  assert.equal(nodes['lane-stuck'].assignee, undefined, '交主 Agent');
  assert.deepEqual(values(nodes['lane-stuck']).map(v => [v.id, v.note]), [['retry', undefined], ['keep', 'required']]);
  assert.equal(route('after-lane-stuck', { 'lane-stuck-result': { route: 'stuck' } }), 'lane-stuck');
  assert.equal(route('after-lane-stuck', { 'lane-stuck-result': { route: 'next' } }), 'lane-next');
  assert.doesNotMatch(workflow, /machine\.open-view/);
});

test('整体放行写明已返工轮数：首次评审即放行 0 轮、同一 head 原地重评仍 0 轮、返回修改推新 head 重评后再放行 1 轮；memberReady 的 reviewOverride 不带轮数', t => {
  const must = [{ level: 'must', title: '登录后停在空白页', location: 'app.mjs:3', detail: '跳转写错' }];
  const title = n => `### ⚠ 评审要求修改 · 主 Agent 带问题放行（已返工 ${n} 轮）\n`;
  const run = () => { const f = fixture(t); f.run('branch'); f.land('one', 'first', '块一\n\nCoda-Piece: piece-1'); return f; };
  const review = (f, findings) => { f.run('overall-plan', { REVIEWER: 'true' }); f.run('overall-reviewed', reviewed(findings)); };
  // 首次评审即放行。
  const a = run(), prA = submitTo(a);
  review(a, must);
  assert.equal(a.answer('review', 'REVIEW', 'continue', '先放行，已记 issue #1').route, 'continue');
  assert.equal(a.state().overallOverride.reworks, 0);
  const outA = a.run('overall', { SUMMARY: prA.summary, AUTO: 'true' }).outputs;
  assert.ok(outA.summary.startsWith(title(0)), outA.summary);
  assert.deepEqual(Object.keys(JSON.parse(ready(a).outputs.memberReady).reviewOverride), ['by', 'reason', 'openFindings']);
  // 同一 head 原地重评：仍 0 轮。
  const b = run();
  submitTo(b);
  review(b, must);
  assert.equal(b.answer('review', 'REVIEW', 'progress', '再看看').route, 'progress');
  submitTo(b, { again: true });
  review(b, must);
  assert.equal(b.state().overallReworks, undefined);
  assert.equal(b.answer('review', 'REVIEW', 'continue', '先放行').route, 'continue');
  assert.equal(b.state().overallOverride.reworks, 0);
  // 返回修改、推新 head、重评后再放行：1 轮。
  const c = run();
  submitTo(c);
  review(c, must);
  assert.equal(c.answer('review', 'REVIEW', 'progress', '先修').route, 'progress');
  c.land('two', 'fix', '修登录\n\nCoda-Piece: piece-2');
  const prC = submitTo(c);
  review(c, must);
  assert.equal(c.state().overallReworks, 1);
  assert.equal(c.answer('review', 'REVIEW', 'continue', '修了一半，先放行').route, 'continue');
  assert.equal(c.state().overallOverride.reworks, 1);
  const outC = c.run('overall', { SUMMARY: prC.summary, AUTO: 'true' }).outputs;
  assert.ok(outC.summary.startsWith(title(1)), outC.summary);
  assert.deepEqual(Object.keys(JSON.parse(ready(c).outputs.memberReady).reviewOverride), ['by', 'reason', 'openFindings']);
});

// 放行标记（released）绑在产生未关闭必须修的那次已完成整体评审记录上：作废成待复核、从头重跑都跟着走，被新一次评完的整体评审替换。
test('返工轮数与放行标记：同一 head 重评撤销旧放行后，返回修改推新 head 重评照算一轮', t => {
  const must = [{ level: 'must', title: '登录后停在空白页', location: 'app.mjs:3', detail: '跳转写错' }];
  const f = fixture(t); f.run('branch'); f.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
  const review = () => { f.run('overall-plan', { REVIEWER: 'true' }); f.run('overall-reviewed', reviewed(must)); };
  submitTo(f);
  review();
  assert.equal(f.answer('review', 'REVIEW', 'continue', '先放行').route, 'continue');
  assert.equal(f.state().overall.released, true);
  // 同一 head 勾「重新整体评审」：新的评审结论替换旧记录，放行连同标记一起撤销，这次主 Agent 选回去修。
  submitTo(f, { again: true });
  review();
  assert.equal(f.state().overall.released, undefined);
  assert.equal(f.answer('review', 'REVIEW', 'progress', '还是修').route, 'progress');
  f.land('two', 'fix', '修登录\n\nCoda-Piece: piece-2');
  submitTo(f);
  review();
  assert.equal(f.state().overallReworks, 1, '放行已撤销：这是实打实的一轮返工');
});

test('返工轮数与放行标记：复评没评成、主 Agent 放行了旧的待复核必须修，之后再修检查重评不多算', t => {
  const must = [{ level: 'must', title: '登录后停在空白页', location: 'app.mjs:3', detail: '跳转写错' }], asMember = { DELIVERY: 'deliver-1' };
  const f = fixture(t); f.run('branch', asMember); f.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
  submitTo(f, {}, asMember);
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed(must));
  f.answer('review', 'REVIEW', 'progress', '先修');
  f.land('two', 'fix', '修登录\n\nCoda-Piece: piece-2');
  submitTo(f, {}, asMember);
  assert.equal(f.state().overall, undefined, 'H1 的整体评审随版本作废，必须修留作待复核');
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-lost');
  assert.equal(f.answer('review', 'REVIEW', 'continue', '复评没评成，先放行').route, 'continue');
  assert.equal(f.state().pendingMust.released, true, '放行标记记在待复核的记录上');
  // 之后检查没过、再修一个提交：新 head 上的评审与评审意见无关，不算返工。
  f.land('three', 'fix checks', '修检查\n\nCoda-Piece: piece-3');
  submitTo(f, {}, asMember);
  assert.equal(f.state().pendingMust.released, true, '再次作废待复核，标记照留');
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed(must));
  assert.equal(f.state().overallReworks, undefined);
  assert.equal(f.state().pendingMust, undefined, '新一次评完的整体评审替换待复核');
});

test('返工轮数与放行标记：放行后从头重跑保留待复核与标记，重跑后新 head 上评审不多算', t => {
  const must = [{ level: 'must', title: '登录后停在空白页', location: 'app.mjs:3', detail: '跳转写错' }], asMember = { DELIVERY: 'deliver-1' };
  const f = fixture(t); f.run('branch', asMember); f.land('one', 'first', '块一\n\nCoda-Piece: piece-1');
  submitTo(f, {}, asMember);
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed(must));
  assert.equal(f.answer('review', 'REVIEW', 'continue', '先放行').route, 'continue');
  f.run('branch', asMember);
  assert.equal(f.state().overall, undefined);
  assert.equal(f.state().pendingMust.released, true);
  f.land('two', 'more', '再改\n\nCoda-Piece: piece-2');
  submitTo(f, {}, asMember);
  f.run('overall-plan', { REVIEWER: 'true' });
  f.run('overall-reviewed', reviewed(must));
  assert.equal(f.state().overallReworks, undefined);
});
