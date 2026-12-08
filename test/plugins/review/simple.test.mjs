// The simple development flow (plugins/review/.coda/workflows/simple.bpmn): its routes as Coda reads them, and its steps
// against a throwaway repository, a fake gh and the run's artifacts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readWorkflow } from '@coda-console/protocol/workflow';
import { evaluate } from 'feelin';

const script = fileURLToPath(new URL('../../../plugins/review/scripts/simple.mjs', import.meta.url));
const workflow = readFileSync(new URL('../../../plugins/review/.coda/workflows/simple.bpmn', import.meta.url), 'utf8');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'review-simple-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, 'work'), origin = join(root, 'origin.git'), bin = join(root, 'bin'), artifacts = join(root, 'artifacts');
  for (const path of [work, bin, artifacts]) mkdirSync(path);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CODA_ARTIFACTS: artifacts, RUNNER_TEMP: root, FIXTURE: root,
    GITHUB_RUN_ID: 'run-1', GITHUB_OUTPUT: join(root, 'outputs'), BRANCH: 'agent/work', BASE: '',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false', GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '/dev/null' };
  const git = (...args) => {
    const done = spawnSync('git', args, { cwd: work, env, encoding: 'utf8' });
    assert.equal(done.status, 0, done.stderr);
    return done.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  writeFileSync(join(work, 'base'), 'base'); git('add', 'base'); git('commit', '-qm', 'base');
  git('init', '--bare', '-q', origin); git('remote', 'add', 'origin', origin); git('push', '-q', 'origin', 'main');
  const commit = (file, text) => { writeFileSync(join(work, file), text); git('add', file); git('commit', '-qm', text); return git('rev-parse', 'HEAD'); };
  // gh: the repository's address and default branch, a pull request it opens (GH_LIST: the open ones there already) and edits, and the pull
  // request as GitHub has it: GH_STATE (open until a merge is made), GH_MERGE_OID, and what the run last pushed unless GH_BASE, GH_BASE_OID,
  // GH_HEAD, GH_URL say otherwise.
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}\n${String.raw`
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2), root = process.env.FIXTURE;
const body = args.includes('--body-file') ? readFileSync(args[args.indexOf('--body-file') + 1], 'utf8') : null;
appendFileSync(root + '/gh-calls', JSON.stringify({ args, body, thread: process.env.CODA_THREAD_ID }) + '\n');
if (args[0] === 'repo') console.log(args.includes('url') ? 'https://github.com/someone/else' : 'main');
else if (args[1] === 'create') console.log(process.env.GH_CREATED || 'https://github.com/acme/app/pull/7');
else if (args[1] === 'merge') { if (process.env.MERGE_EXIT) { console.error('merge refused'); process.exit(Number(process.env.MERGE_EXIT)); } }
else if (args[1] === 'list') console.log(process.env.GH_LIST || '[]');
else if (args[1] === 'view') {
  const saved = JSON.parse(readFileSync(process.env.CODA_ARTIFACTS + '/simple.json', 'utf8')), env = process.env;
  const merged = readFileSync(root + '/gh-calls', 'utf8').includes('"args":["pr","merge"');
  console.log(JSON.stringify({ state: env.GH_STATE || (merged ? 'MERGED' : 'OPEN'), mergeable: env.GH_MERGEABLE || 'MERGEABLE', mergeCommit: { oid: env.GH_MERGE_OID ?? 'f'.repeat(40) },
    number: Number(env.GH_NUMBER || 7), url: env.GH_URL || 'https://github.com/acme/app/pull/7', baseRefName: env.GH_BASE || saved.base, baseRefOid: env.GH_BASE_OID || saved.gate?.baseRefOid,
    headRefOid: (merged && env.GH_AFTER_HEAD) || env.GH_HEAD || saved.head }));
}
`}`);
  chmodSync(join(bin, 'gh'), 0o755);
  writeFileSync(join(root, 'gh-calls'), '');
  // git: the system's, but origin's address is ORIGIN_URL (a GitHub repository; the pushes go to the throwaway one all the same).
  writeFileSync(join(bin, 'git'), `#!${process.execPath}\n${String.raw`
const { existsSync } = require('node:fs'), args = process.argv.slice(2);
if (args.join(' ') === 'remote get-url origin') { console.log(process.env.ORIGIN_URL || 'https://github.com/acme/app.git'); process.exit(0); }
const real = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'].find(path => existsSync(path));
const done = require('node:child_process').spawnSync(real, args, { stdio: 'inherit' });
process.exit(done.status ?? 1);
`}`);
  chmodSync(join(bin, 'git'), 0o755);
  // coda: what the plugin's module answers (main.mjs) from CODA_RUNS (the runs by ID) and CODA_FOLLOWERS (the pull-request runs there are).
  writeFileSync(join(bin, 'coda'), `#!${process.execPath}\n${String.raw`
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2), env = process.env;
appendFileSync(env.FIXTURE + '/coda-calls', JSON.stringify(args) + '\n');
if (args[0] !== 'self') process.exit(9);
const input = JSON.parse(args[2]), found = JSON.parse(env.CODA_RUNS || '{}')[input.run];
if (args[1] === 'run') { if (!found) { console.error('运行不存在或宿主暂不可用'); process.exit(1); } console.log(JSON.stringify({ id: input.run, ...found })); }
else if (args[1] === 'pull-request-runs') console.log(JSON.stringify({ runs: JSON.parse(env.CODA_FOLLOWERS || '[]') }));
else process.exit(9);
`}`);
  chmodSync(join(bin, 'coda'), 0o755);
  writeFileSync(join(root, 'coda-calls'), '');
  let said = '';
  const run = (action, extra = {}, expected = 0) => {
    writeFileSync(env.GITHUB_OUTPUT, '');
    const done = spawnSync(process.execPath, [script, action], { cwd: work, env: { ...env, ...extra }, encoding: 'utf8' });
    said = done.stderr;
    assert.equal(done.status, expected, done.stderr);
    return Object.fromEntries([...readFileSync(env.GITHUB_OUTPUT, 'utf8').matchAll(/(\w+)<<([^\n]+)\n([\s\S]*?)\n\2\n/g)].map(([, key, , value]) => [key, value]));
  };
  const calls = () => readFileSync(join(root, 'gh-calls'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const asked = () => readFileSync(join(root, 'coda-calls'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const state = () => JSON.parse(readFileSync(join(artifacts, 'simple.json'), 'utf8'));
  const remote = ref => spawnSync('git', ['ls-remote', origin, ref], { encoding: 'utf8' }).stdout.split('\t')[0];
  return { work, origin, env, git, commit, run, calls, asked, state, remote, said: () => said };
}

test('简易开发推送主 Agent 分支的最新提交到运行自己的分支，开一个 PR，之后每次修改更新同一个 PR', t => {
  const f = fixture(t);
  const report = '做了什么\n- 输入框可以正常输入\n需要你知道：无';
  // 分支还没有比目标分支新的提交：交回主 Agent 的「交上改动」。
  f.git('branch', 'agent/work');
  assert.deepEqual(f.run('push', { REPORT: JSON.stringify({ choice: 'done', note: report }) }), {
    feedback: '分支 agent/work 上没有比 main 新的提交：请把改动提交到这个分支再答复。', route: 'report' });
  f.git('switch', '-q', 'agent/work');
  const first = f.commit('input', '修好输入框');
  const pushed = f.run('push', { REPORT: JSON.stringify({ choice: 'done', note: report }) });
  assert.deepEqual(pushed, { route: 'checks', feedback: '', head: first, lane: 'simple/run-1' });
  assert.equal(f.remote('refs/heads/simple/run-1'), first);
  assert.equal(f.remote('refs/heads/agent/work'), '', '主 Agent 的分支不推');
  const opened = f.run('pr', { DEVICES: 'true' });
  assert.deepEqual(opened, { url: 'https://github.com/acme/app/pull/7', head: first, review: 'true', device: 'true', summary: report });
  const created = f.calls().find(c => c.args[1] === 'create');
  assert.deepEqual(created.args.slice(0, 10), ['pr', 'create', '-R', 'acme/app', '--base', 'main', '--head', 'simple/run-1', '--title', '修好输入框']);
  assert.equal(created.body, report);
  // 评审要求修改后主 Agent 不改，理由写进 PR 与批准卡；之后不再评审。
  assert.deepEqual(f.run('reviewed', { REVIEW: JSON.stringify({ decision: 'REQUEST_CHANGES', line: '评审要求修改（REQUEST_CHANGES）', report: '必须修 1 条。\n\n### 必须修\n\n- 漏了空值' }) }), { route: 'answer' });
  f.run('kept', { ANSWER: JSON.stringify({ choice: 'kept', note: '空值在上游已挡住' }) });
  const kept = f.run('pr', { DEVICES: 'true' });
  assert.equal(kept.review, 'false');
  assert.equal(kept.summary, `${report}\n\n**评审**：评审要求修改（REQUEST_CHANGES）\n\n**没有照评审意见改的**：\n空值在上游已挡住`);
  const edited = f.calls().filter(c => c.args[1] === 'edit');
  assert.deepEqual(edited.map(c => c.args.slice(0, 3)), [['pr', 'edit', 'https://github.com/acme/app/pull/7']]);
  assert.match(edited[0].body, /<details><summary>评审意见<\/summary>\n\n必须修 1 条。\n\n### 必须修/);
  // 设备验收不行：意见和截图交回主 Agent；没有新提交就答复的，再交回一次。
  assert.deepEqual(f.run('accepted', { ROUTE: 'failed', DEVICE: JSON.stringify({ choice: 'no', note: '', attachments: ['/uploads/a/shot.png'] }) }), {
    feedback: `设备验收不通过（提交 ${first}）：\n附件：\n- /uploads/a/shot.png`, route: 'fix' });
  assert.equal(f.run('problem').text, `设备验收不通过（提交 ${first}）：\n附件：\n- /uploads/a/shot.png`);
  // 用户的卡不要求附言：没写意见也没附截图时只说不通过，不留空行和悬空的冒号。
  for (const note of [undefined, '', '  \n']) assert.deepEqual(f.run('accepted', { ROUTE: 'failed', DEVICE: JSON.stringify({ choice: 'no', note }) }), { feedback: `设备验收不通过（提交 ${first}）。`, route: 'fix' });
  assert.deepEqual(f.run('accepted', { ROUTE: 'failed', DEVICE: JSON.stringify({ choice: 'no', note: '按钮没反应' }) }), { feedback: `设备验收不通过（提交 ${first}）：\n按钮没反应`, route: 'fix' });
  assert.equal(f.run('push').route, 'fix');
  assert.match(f.run('problem').text, /分支 agent\/work 上没有新的提交/);
  const second = f.commit('input', '按截图修好');
  assert.equal(f.run('push').head, second);
  assert.equal(f.remote('refs/heads/simple/run-1'), second);
  assert.equal(f.state().report, report, '开了 PR 之后汇报不变');
  assert.deepEqual(f.run('pr', { DEVICES: 'true' }).device, 'true', '新提交要重新验收');
  assert.deepEqual(f.run('accepted', { ROUTE: 'passed' }), { route: 'premerge' });
  assert.deepEqual([f.run('pr', { DEVICES: 'true' }).device, f.run('pr', { DEVICES: 'false' }).device], ['false', 'false']);
  assert.deepEqual(f.run('accepted', { ROUTE: 'changed' }), { route: 'push' });
  assert.equal(f.calls().filter(c => c.args[1] === 'create').length, 1);
});

test('评审三轮没过用户选「不改，往下走」：理由写进 PR 和批准卡并注明是用户定的，之后不再评审；主 Agent 选「不改」的写法不变', t => {
  const f = fixture(t);
  f.git('switch', '-q', '-c', 'agent/work'); f.commit('one', '改动');
  f.run('push', { REPORT: JSON.stringify({ note: '汇报' }) });
  const changes = JSON.stringify({ decision: 'REQUEST_CHANGES', line: '评审要求修改（REQUEST_CHANGES）', report: '必须修 1 条。' });
  for (let n = 1; n <= 3; n++) { if (n > 1) { f.commit('one', `第 ${n} 次`); f.run('push'); } assert.equal(f.run('pr', { DEVICES: 'false' }).review, 'true'); f.run('reviewed', { REVIEW: changes }); }
  assert.equal(f.state().rounds, 3);
  f.run('kept', { ANSWER: JSON.stringify({ choice: 'kept', note: '这条风险我接受' }), BY: 'user' });
  const opened = f.run('pr', { DEVICES: 'false' });
  assert.equal(opened.review, 'false', '之后不再评审');
  assert.equal(opened.summary, '汇报\n\n**评审**：评审要求修改（REQUEST_CHANGES）\n\n**评审三轮没过，用户决定不改，放行的理由**：\n这条风险我接受');
  assert.match(f.calls().filter(c => c.args[1] === 'edit').at(-1).body, /用户决定不改，放行的理由\*\*：\n这条风险我接受/);
  f.commit('one', '检查没过后修的'); f.run('push');
  assert.equal(f.run('pr', { DEVICES: 'false' }).review, 'false', '放行后再改只重跑检查');
  // 用户的卡不要求附言：没写理由也放行，PR 和批准卡只写用户的决定，没有空的理由。
  for (const note of [undefined, '', '  ']) {
    f.run('kept', { ANSWER: JSON.stringify({ choice: 'kept', note }), BY: 'user' });
    assert.equal(f.run('pr', { DEVICES: 'false' }).summary, '汇报\n\n**评审**：评审要求修改（REQUEST_CHANGES）\n\n**评审三轮没过，用户决定不改，放行。**');
  }
});

test('评审要求修改：改了就复评；第三次仍要求修改出用户卡，继续修清零；通过后不再评审', t => {
  const f = fixture(t);
  f.git('switch', '-q', '-c', 'agent/work'); f.commit('one', '改动');
  f.run('push', { REPORT: JSON.stringify({ note: '汇报' }) });
  const changes = JSON.stringify({ decision: 'REQUEST_CHANGES', line: '评审要求修改（REQUEST_CHANGES）', report: '必须修 1 条。' });
  const round = (n, review = changes) => { f.commit('one', `第 ${n} 次`); f.run('push'); assert.equal(f.run('pr', { DEVICES: 'false' }).review, 'true', `第 ${n} 次`); return f.run('reviewed', { REVIEW: review }).route; };
  assert.equal(f.run('pr', { DEVICES: 'false' }).review, 'true');
  assert.equal(f.run('reviewed', { REVIEW: changes }).route, 'answer');
  assert.equal(round(2), 'answer');
  assert.equal(round(3), 'stuck');
  assert.equal(f.state().rounds, 3);
  f.run('again');
  assert.equal(f.state().rounds, 0);
  assert.equal(round(4), 'answer');
  assert.equal(round(5, JSON.stringify({ decision: 'COMMENT', line: '评审通过（COMMENT）：没有要修的', report: '没有要修的；小问题 1 条。' })), 'passed');
  // 复评通过后回到「开 PR 或更新」：批准卡的 summary 和 PR 正文都是这一轮的结论，不再评审。
  const passed = f.run('pr', { DEVICES: 'false' });
  assert.deepEqual([passed.review, passed.summary], ['false', '汇报\n\n**评审**：评审通过（COMMENT）：没有要修的']);
  assert.match(f.calls().filter(c => c.args[1] === 'edit').at(-1).body, /<summary>评审意见<\/summary>\n\n没有要修的；小问题 1 条。/);
  f.commit('one', '检查没过后修的'); f.run('push');
  assert.equal(f.run('pr', { DEVICES: 'false' }).review, 'false', '通过后再改只重跑检查');
});

test('准备分支：给了就用给的；没给就从目标分支的最新提交开 agent/simple-<运行>，再走同一遍时沿用', t => {
  const f = fixture(t);
  assert.deepEqual(f.run('lane'), { branch: 'agent/work', made: 'false' });
  assert.equal(f.git('branch', '--list', 'agent/*'), '', '给了分支时不替主 Agent 开');
  assert.equal(f.calls().length, 0);

  const made = f.run('lane', { BRANCH: '' });
  assert.deepEqual(made, { branch: 'agent/simple-run-1', made: 'true', base: 'main', repo: realpathSync(f.work) });
  assert.equal(f.git('rev-parse', 'agent/simple-run-1'), f.git('rev-parse', 'origin/main'));
  assert.deepEqual(f.calls().map(c => c.args[0]), ['repo'], '目标分支留空时读仓库的默认分支');
  // 主 Agent 在这条分支上提交，推送照常；再走一遍准备分支，分支不被重置。
  f.git('switch', '-q', 'agent/simple-run-1');
  const head = f.commit('lane', '在流程开的分支上改');
  assert.equal(f.run('push', { BRANCH: 'agent/simple-run-1', REPORT: JSON.stringify({ note: '汇报' }) }).head, head);
  assert.equal(f.run('lane', { BRANCH: '', BASE: 'main' }).branch, 'agent/simple-run-1');
  assert.equal(f.git('rev-parse', 'agent/simple-run-1'), head);
});

test('检查没过交回主 Agent 并写明运行；合并冲突交回，其余合并失败让步骤失败；合并后交出合并提交', t => {
  const f = fixture(t);
  f.git('switch', '-q', '-c', 'agent/work'); const head = f.commit('one', '改动');
  f.run('push', { REPORT: JSON.stringify({ note: '汇报' }) }); f.run('pr', { DEVICES: 'false' });
  f.run('failed', { STEP: 'GitHub 检查', LINES: '\n  - ci：没通过' });
  assert.equal(f.run('problem').text, `GitHub 检查没通过，提交 ${head}。运行：coda://workflow-runs/run-1，用 workflow_status 查看「GitHub 检查」调用的流程、失败的步骤和日志，查明原因修好。\n- ci：没通过`);
  assert.deepEqual(f.run('merge', { METHOD: 'squash' }), { route: 'merged', commit: 'f'.repeat(40) });
  const merged = f.calls().find(c => c.args[1] === 'merge');
  assert.deepEqual(merged.args, ['pr', 'merge', 'https://github.com/acme/app/pull/7', '--repo', 'github.com/acme/app', '--squash', '--match-head-commit', head, '--delete-branch']);
  const conflict = f.run('merge', { MERGE_EXIT: '1', GH_STATE: 'OPEN', GH_MERGEABLE: 'CONFLICTING' });
  assert.equal(conflict.route, 'conflict');
  assert.match(f.run('problem').text, /与目标分支 main 有冲突[\s\S]*合入分支 agent\/work/);
  f.run('merge', { MERGE_EXIT: '1', GH_STATE: 'OPEN', GH_MERGEABLE: 'MERGEABLE' }, 1);
});

test('简易开发的流程定义：开启时什么都不必选，第一张任务不叫醒主 Agent，修改后复评、三轮没过交用户，用户的卡不要求附言、主 Agent 的拒绝必须附言', async () => {
  const { root, problem } = await readWorkflow(workflow, 'simple'); assert.ok(!problem, problem);
  const process = root.rootElements.find(e => e.$type === 'bpmn:Process');
  const acceptance = process.flowElements.find(e => e.id === 'acceptance');
  assert.equal(acceptance.optional, true);
  const elements = [...process.flowElements, ...acceptance.flowElements];
  const nodes = Object.fromEntries(elements.map(e => [e.id, e]));
  const values = node => node.extensionElements?.values ?? [];
  const params = id => Object.fromEntries(values(nodes[id]).map(v => [v.name, v.value]));
  const route = (id, context) => {
    const node = nodes[id], flows = elements.filter(e => e.sourceRef === node);
    return (flows.find(e => e.conditionExpression && evaluate(e.conditionExpression.body.trim().slice(1), context).value) ?? node.default).targetRef.id;
  };
  assert.equal(process.name, '简易开发');
  assert.equal(process.kind, undefined);
  assert.deepEqual(values(process).filter(v => v.$type === 'coda:Join').map(j => j.hook), ['develop'], '开发流程：加入挂点 develop');
  const inputs = Object.fromEntries(values(process).filter(v => v.$type === 'coda:Input').map(v => [v.name, v]));
  assert.deepEqual([inputs.branch.type, inputs.branch.defaultFrom, inputs.branch.required], ['branch', 'session.branch', undefined], '没给、会话也没有时由准备分支开一条');
  assert.deepEqual([inputs.reviewer.type, inputs.reviewer.defaultFrom, inputs.reviewer.required], ['agent', undefined, undefined], '不选按评审组合');
  assert.deepEqual([inputs.devices.type, inputs.devices.default], ['boolean', 'false']);
  assert.deepEqual([nodes.report.wake, nodes.report.assignee], ['false', undefined]);
  for (const [id, choices] of [['report', [['done', 'required']]], ['answer', [['fixed', undefined], ['kept', 'required']]],
    ['device', [['yes', undefined], ['no', undefined]]], ['approve', [['merge', undefined], ['stop', undefined]]], ['stuck', [['more', undefined], ['kept', undefined], ['stop', undefined]]], ['preview', [['installed', undefined], ['changed', 'required']]]])
    assert.deepEqual(values(nodes[id]).map(v => [v.id, v.note]), choices, id);
  for (const id of ['device', 'approve', 'stuck']) assert.equal(nodes[id].assignee, 'user');
  for (const id of ['report', 'answer', 'fix', 'preview', 'fill']) assert.equal(nodes[id].assignee, undefined, id);
  // 先准备分支，之后所有步骤与任务都用它定下的分支。
  assert.equal(nodes['start-lane'].targetRef.id, 'lane');
  assert.equal(nodes['lane-report'].targetRef.id, 'report');
  assert.equal(params('lane').BRANCH, '=inputs.branch');
  for (const id of ['push', 'merge']) assert.equal(params(id).BRANCH, '=lane.branch', id);
  assert.doesNotMatch(workflow, /\{\{inputs\.branch\}\}/);
  const told = evaluate(/\{\{(if lane\.made[\s\S]*?)\}\}/.exec(nodes.report.documentation[0].text)[1], { lane: { made: true, base: 'main', repo: '/work/app' } }).value;
  assert.equal(told, '这条分支是流程从 main 的最新提交替你开的，在仓库 /work/app 里：在那里用 git worktree add 开你自己的工作树，改动提交到这条分支。');
  assert.equal(evaluate(/\{\{(if lane\.made[\s\S]*?)\}\}/.exec(nodes.report.documentation[0].text)[1], { lane: { made: false, branch: 'agent/work' } }).value, '');
  // 推送：没推上去回到交上改动或修改；推上去跑检查。
  for (const [value, target] of [['report', 'report'], ['fix', 'problem'], ['checks', 'checks']]) assert.equal(route('pushed', { push: { route: value } }), target);
  // 开 PR 之后：没评审过先评审，要验收先验收，否则合并前检查。
  for (const [review, device, target] of [[true, true, 'review'], [false, true, 'acceptance'], [false, false, 'premerge']])
    assert.equal(route('after-pr', { pr: { review, device } }), target);
  for (const [value, target] of [['answer', 'answer'], ['stuck', 'stuck'], ['passed', 'pr']]) assert.equal(route('verdict', { 'reviewed-record': { route: value } }), target);
  assert.equal(nodes['after-review'], undefined, '通过后经「开 PR 或更新」写上这一轮的结论，再由那里的门去验收或合并前检查');
  // 评审三轮没过：继续修先清零再回到处理评审意见，暂不合并走批准卡同一个结束。
  assert.equal(route('stuck-choice', { stuck: { chose: { more: true } } }), 'again');
  assert.equal(route('stuck-choice', { stuck: { chose: { stop: true } } }), 'stopped');
  assert.equal(route('stuck-choice', { stuck: { chose: { kept: true } } }), 'kept-record', '不改，往下走：与「处理评审意见」选「不改」同一步');
  assert.equal(nodes['stuck-kept'].targetRef.id, 'kept-record');
  assert.equal(nodes['again-answer'].targetRef.id, 'answer');
  // 记下不改的理由取谁的答复：用户在三轮没过卡上选了就取那张卡，否则取主 Agent 的（之前选过「继续修」留下的旧答复不算）。
  const taken = chose => { const context = { answer: { choice: 'fixed', note: '主 Agent 的答复' }, stuck: { choice: chose, note: '用户的答复', chose: { [chose]: true } } };
    return [evaluate(params('kept-record').ANSWER.slice(1), context).value.note, evaluate(params('kept-record').BY.slice(1), context).value]; };
  assert.deepEqual(taken('kept'), ['用户的答复', 'user']);
  assert.deepEqual(taken('more'), ['主 Agent 的答复', 'agent']);
  assert.deepEqual([evaluate(params('kept-record').ANSWER.slice(1), { answer: { note: 'x' } }).value.note, evaluate(params('kept-record').BY.slice(1), { answer: { note: 'x' } }).value], ['x', 'agent'], '没出过用户卡');
  assert.match(nodes.stuck.documentation[0].text, /继续修[\s\S]*不改，往下走[\s\S]*备注可不写[\s\S]*注明是你定的[\s\S]*暂不合并/);
  assert.match(nodes.stuck.documentation[0].text, /评审了三次仍要求修改。还开着的必须修：\n\n\{\{review\.findings\}\}/);
  assert.equal(params('review').BLOCKING, undefined, '没有阻塞级别');
  // 复评拿上次的评审；交付的每个新版本整个重评，不拿。
  const last = (delivery, review) => evaluate(params('review').LAST.slice(1), { inputs: { delivery }, review }).value;
  assert.deepEqual([last('', { open: ['x'] }), last('deliver-1', { open: ['x'] })], [{ open: ['x'] }, null]);
  assert.equal(route('answer-how', { answer: { chose: { kept: true } } }), 'kept-record');
  assert.equal(route('answer-how', { answer: { chose: { kept: false } } }), 'push');
  assert.equal(nodes['kept-pr'].targetRef.id, 'pr', '不改也只更新 PR，不再评审（kept 记下 reviewed）');
  for (const [value, target] of [['push', 'push'], ['fix', 'problem'], ['premerge', 'premerge']]) assert.equal(route('after-acceptance', { accepted: { route: value } }), target);
  for (const [chose, target] of [[{ changed: true }, 'acceptance-changed'], [{ changed: false }, 'device']]) assert.equal(route('after-preview', { preview: { chose } }), target);
  for (const [passed, delivery, target] of [[false, '', 'github-feedback'], [true, '', 'joiners'], [false, 'deliver-1', 'github-feedback'], [true, 'deliver-1', 'ready']])
    assert.equal(route('github-how', { 'github-checks': { passed }, inputs: { delivery }, github: { event: {} } }), target);
  for (const [value, target] of [['conflict', 'problem'], ['merged', 'after-merged']]) assert.equal(route('merged', { merge: { route: value } }), target);
  // 批准卡：勾选项是项目在这个提交上加入挂点 merged 的流程，卡上只有数据。
  assert.deepEqual(params('joiners'), { hook: 'merged', commit: '=pr.head' });
  assert.equal(nodes['joiners-approve'].targetRef.id, 'approve');
  assert.deepEqual(values(nodes.approve)[0].options.map(o => [o.id ?? o.value, o.default]), [['=joiners.list', undefined], ['notify', 'true']]);
  assert.doesNotMatch(nodes.approve.documentation[0].text, /「合并」以|部署|发布|暂不合并/);
  assert.match(nodes.approve.documentation[0].text, /^{{pr\.summary}}\n\n---\n\n- \*\*检查\*\*：[^\n]*\n- \*\*PR\*\*：{{pr\.url}}$/, '汇总与检查、PR 两行之间用分隔线隔开');
  assert.deepEqual([params('approval').APPROVED, params('approval').JOINERS], ['=approve', '=joiners.list']);
  // 合并后：没勾就结束；勾了的先补没写的文字，再在合并提交上运行。
  for (const only of ['[]', '["deploy"]']) for (const missing of ['', 'notes']) {
    const visited = [], context = { approval: { only, missing } };
    let step = 'after-merged';
    while (nodes[step].$type !== 'bpmn:EndEvent') {
      if (!nodes[step].$type.endsWith('Gateway')) visited.push(step);
      step = nodes[step].$type === 'bpmn:ExclusiveGateway' ? route(step, context) : elements.find(e => e.sourceRef === nodes[step]).targetRef.id;
    }
    assert.deepEqual(visited, only === '[]' ? [] : [...(missing ? ['fill'] : []), 'merged-inputs', 'run-merged', 'after-run'], `${only}|${missing}`);
    assert.equal(step, only === '[]' ? 'done-none' : 'done', `${only}|${missing}`);
  }
  assert.deepEqual([nodes.fill.loopCharacteristics.isSequential, nodes.fill.loopCharacteristics.inputCollection], [true, '=split(approval.missing, ",")']);
  assert.deepEqual(values(nodes.fill).filter(v => v.$type === 'coda:Choice').map(v => [v.id, v.note]), [['done', 'required'], ['skip', undefined]]);
  assert.deepEqual([params('merged-inputs').FILLS, params('merged-inputs').MISSING, params('merged-inputs').NEEDS, params('merged-inputs').ONLY], ['=fill', '=approval.missing', '=approval.needs', '=approval.only']);
  for (const id of ['kinds', 'notes', 'publishing', 'deploy', 'publish']) assert.equal(nodes[id], undefined, id);
  assert.equal(route('approved', { approve: { chose: { stop: true } } }), 'stopped');
  assert.equal(route('approved', { approve: { chose: { stop: false } } }), 'approval');
  // 所有要主 Agent 修改的都先读出要改的地方，再进「修改后答复」，从推送重走。
  assert.deepEqual(elements.filter(e => e.targetRef?.id === 'fix').map(e => e.sourceRef.id), ['problem']);
  assert.deepEqual(elements.filter(e => e.targetRef?.id === 'problem').map(e => e.sourceRef.id).sort(), ['acknowledged-route', 'after-acceptance', 'after-pr', 'checks-feedback', 'github-feedback', 'merged', 'premerge-feedback', 'pushed', 'ready-gate', 'revise-record']);
  assert.equal(nodes['fix-push'].targetRef.id, 'push');
  assert.deepEqual(params('review').REVIEWER, '=inputs.reviewer');
  assert.deepEqual(params('checks'), { hook: 'check', commit: '=push.head' });
  assert.deepEqual(params('premerge'), { hook: 'premerge', commit: '=pr.head' });
  assert.deepEqual(params('run-merged'), { hook: 'merged', only: '=merged-inputs.only', commit: '=merge.commit', inputs: '=merged-inputs.inputs' });
  for (const [failed, target] of [['checks-failed', 'checks'], ['premerge-failed', 'premerge']]) assert.equal(nodes[failed].attachedToRef.id, target);
  assert.equal(evaluate(nodes.done.notify.slice(1), { approval: { notify: false } }).value, false);
  // 结束时交给发起会话的结果写明合并后的流程：都成功的逐项列出，一项都没跑的写没跑；两个结束都有，名字一样。
  assert.deepEqual(params('after-run'), { RUNS: '=run-merged.runs', JOINERS: '=joiners.list', line: undefined });
  const ended = id => Object.fromEntries(values(nodes[id]).filter(v => v.$type === 'coda:Output').map(v => [v.name, v.value]));
  assert.equal(ended('done').afterMerge, '=after-run.line');
  assert.equal(ended('done-none').afterMerge, '没有运行合并后的流程，没有什么要再等的');
  assert.deepEqual(Object.keys(ended('done')), Object.keys(ended('done-none')));
});

test('合并后的流程都成功：结束时的输出按合并卡上的名字列出每一项，拿不到名字用流程名', t => {
  const scripts = fileURLToPath(new URL('../../../plugins/review/scripts/approval.mjs', import.meta.url));
  const root = mkdtempSync(join(tmpdir(), 'review-simple-ran-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ran = (RUNS, JOINERS) => {
    const out = join(root, 'out');
    writeFileSync(out, '');
    const done = spawnSync(process.execPath, [scripts, 'ran'], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, RUNS: JSON.stringify(RUNS), JOINERS: JSON.stringify(JOINERS) } });
    assert.equal(done.status, 0, done.stderr);
    return readFileSync(out, 'utf8');
  };
  const runs = [{ workflow: 'deploy', runId: 'r1', state: 'completed' }, { workflow: 'publish-preview', runId: 'r2', state: 'completed' }, { workflow: 'unlisted', runId: 'r3', state: 'completed' }];
  const joiners = [{ id: 'deploy', name: '部署' }, { id: 'publish-preview', name: '发布预览版' }];
  assert.equal(ran(runs, joiners), 'line<<EOF_line\n合并后的流程已全部结束，不用再等：部署：成功；发布预览版：成功；unlisted：成功\nEOF_line\n');
});

// What "这一项这次不跑" does after the merge: the session writes no text for an input, so every ticked workflow asking for it
// drops out of `only` and the rest run; with none left the run ends as merged without run-workflows.
async function afterSkip(t, ticked, fills) {
  const root = mkdtempSync(join(tmpdir(), 'review-simple-skip-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scripts = fileURLToPath(new URL('../../../plugins/review/scripts/approval.mjs', import.meta.url)), out = join(root, 'out');
  const run = (args, env) => {
    writeFileSync(out, '');
    const done = spawnSync(process.execPath, [scripts, ...args], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, ...env } });
    assert.equal(done.status, 0, done.stderr);
    return Object.fromEntries([...readFileSync(out, 'utf8').matchAll(/(\w+)<<EOF_\1\n([\s\S]*?)\nEOF_\1\n/g)].map(([, k, v]) => [k, v]));
  };
  const JOINERS = JSON.stringify([
    { id: 'deploy', name: '部署' },
    { id: 'publish-preview', name: '发布预览版', inputs: [{ id: 'notes', label: '发布说明' }] },
    { id: 'publish-release', name: '发布正式版', inputs: [{ id: 'notes', label: '发布说明' }] },
  ]);
  const approval = run([], { APPROVED: JSON.stringify({ choice: 'merge', options: Object.fromEntries(ticked.map(id => [id, true])), inputs: {} }), JOINERS });
  const merged = run(['inputs'], { INPUTS: approval.inputs, MISSING: approval.missing, ASKS: approval.asks, NEEDS: approval.needs, ONLY: approval.only, FILLS: JSON.stringify(fills) });
  const { root: definition, problem } = await readWorkflow(workflow, 'simple'); assert.ok(!problem, problem);
  const flow = definition.rootElements.find(e => e.$type === 'bpmn:Process');
  const elements = [...flow.flowElements, ...flow.flowElements.find(e => e.id === 'acceptance').flowElements];
  const nodes = Object.fromEntries(elements.map(e => [e.id, e])), context = { approval, 'merged-inputs': merged }, visited = [];
  let step = 'after-merged';
  while (nodes[step].$type !== 'bpmn:EndEvent') {
    const flows = elements.filter(e => e.sourceRef === nodes[step]);
    if (nodes[step].$type !== 'bpmn:ExclusiveGateway') visited.push(step);
    step = (nodes[step].$type === 'bpmn:ExclusiveGateway'
      ? flows.find(e => e.conditionExpression && evaluate(e.conditionExpression.body.trim().slice(1), context).value) ?? { targetRef: nodes[step].default.targetRef }
      : flows[0]).targetRef.id;
  }
  return { visited, end: nodes[step], merged };
}

test('skipping a text drops every ticked workflow that asks for it and runs the others', async t => {
  const skipped = await afterSkip(t, ['deploy', 'publish-preview', 'publish-release'], [{ result: 'completed', choice: 'skip', note: '' }]);
  assert.deepEqual([skipped.merged.only, skipped.merged.inputs], ['["deploy"]', '{}']);
  assert.deepEqual([skipped.visited, skipped.end.id], [['fill', 'merged-inputs', 'run-merged', 'after-run'], 'done']);
});

test('skipping the only texts asked for leaves nothing to run: no run-workflows, the run ends as merged', async t => {
  const skipped = await afterSkip(t, ['publish-preview', 'publish-release'], [{ result: 'completed', choice: 'skip', note: '' }]);
  assert.equal(skipped.merged.only, '[]');
  assert.deepEqual([skipped.visited, skipped.end.id, skipped.end.status], [['fill', 'merged-inputs'], 'done-none', '已合并，没有要跑的合并后流程']);
});


test('反思开发在项目检查后把自审交给原会话，修订回到推送，合并仍需批准', async () => {
  const xml = readFileSync(new URL('../../../plugins/review/.coda/workflows/develop-reflect.bpmn', import.meta.url), 'utf8');
  const { root, problem } = await readWorkflow(xml, 'develop-reflect');
  assert.ok(!problem, problem);
  const process = root.rootElements.find(e => e.$type === 'bpmn:Process');
  const nodes = Object.fromEntries(process.flowElements.map(e => [e.id, e]));
  const values = node => node.extensionElements?.values ?? [];
  assert.equal(process.name, '反思开发');
  assert.deepEqual(values(process).filter(v => v.$type === 'coda:Join').map(v => v.hook), ['develop']);
  assert.deepEqual(process.flowElements.filter(e => e.$type === 'bpmn:UserTask' && e.assignee === 'user').map(e => e.id), ['approve']);
  for (const id of ['report', 'reflect', 'fix']) assert.equal(nodes[id].assignee, undefined);
  assert.deepEqual(values(nodes.reflect).map(v => [v.id, v.note]), [['done', 'required'], ['revised', 'required']]);
  assert.doesNotMatch(xml, /review\.mjs|coda-agent|callActivity/);
  assert.equal(nodes['checks-reflect'].targetRef.id, 'reflect');
  const revised = nodes['reflect-push'];
  assert.equal(evaluate(revised.conditionExpression.body.slice(1), { reflect: { chose: { revised: true } } }).value, true);
  assert.equal(revised.targetRef.id, 'push');
  assert.equal(nodes.reflected.default.targetRef.id, 'pr');
  assert.equal(values(nodes.pr).find(v => v.name === 'REFLECTION').value, '=reflect.note');
  assert.equal(nodes['fix-push'].targetRef.id, 'push');
  assert.equal(nodes['approved-merge'].sourceRef.id, 'approved');
  assert.equal(nodes['approve-how'].sourceRef.id, 'approve');
});

test('反思开发按完整改动范围自审，PR 不上报给会话，修订后更新同一个 PR 的结论', t => {
  const f = fixture(t);
  const env = { SELF_REVIEW: 'true', CODA_THREAD_ID: 'original-session' };
  const base = f.git('rev-parse', 'main');
  f.git('switch', '-q', '-c', 'agent/work');
  const first = f.commit('one', '实现需求');
  // 目标分支在开发过程中前进，完整 diff 用共同祖先。
  f.git('switch', '-q', 'main');
  f.commit('base', '并行更新目标分支');
  f.git('push', '-q', 'origin', 'main');
  f.git('switch', '-q', 'agent/work');
  const report = '添加请求校验';
  assert.deepEqual(f.run('push', { ...env, REPORT: JSON.stringify({ note: report }) }),
    { route: 'checks', feedback: '', head: first, lane: 'develop-reflect/run-1', comparison: base });
  f.run('pr', { ...env, REFLECTION: ' ' }, 1);
  assert.equal(f.calls().filter(c => c.args[1] === 'create').length, 0);
  const firstPr = f.run('pr', { ...env, REFLECTION: '确认了成功路径' });
  assert.equal(firstPr.head, first);
  assert.equal(firstPr.review, 'false');
  const created = f.calls().find(c => c.args[1] === 'create');
  assert.equal(created.thread, undefined);
  assert.equal(created.body, report + '\n\n### 自审与反思\n\n确认了成功路径');

  const second = f.commit('one', '补充边界处理');
  assert.equal(f.run('push', env).head, second);
  const updated = f.run('pr', { ...env, REFLECTION: '确认了成功路径和边界处理' });
  assert.equal(updated.url, firstPr.url);
  assert.equal(updated.head, second);
  assert.equal(f.calls().filter(c => c.args[1] === 'create').length, 1);
  assert.equal(f.calls().find(c => c.args[1] === 'edit').body, updated.summary);
  assert.match(updated.summary, /确认了成功路径和边界处理/);
});

// ---- 交付：本运行是 composer/deliver 的一个成员，门禁过后交出 memberReady，由交付合并 ----
const DELIVERY = 'deliver-1', REPORT = JSON.stringify({ note: '汇报' }), PR = 'https://github.com/acme/app/pull/7';
const RUNS = { 'deliver-1': { local: true, project: 'p1', plugin: 'composer', workflow: 'deliver', state: 'running' },
  'run-1': { local: true, project: 'p1', plugin: 'review', workflow: 'simple', state: 'running' } };
const delivered = (extra = {}) => ({ DELIVERY, CODA_RUNS: JSON.stringify(RUNS), CODA_THREAD_ID: 'session-1', ...extra });
const OPEN = { GH_STATE: 'OPEN' };
// An open pull request as `gh pr list` has it: this run's lane into main, of this repository unless said otherwise.
const listed = extra => ({ headRefName: 'simple/run-1', baseRefName: 'main', isCrossRepository: false, headRepositoryOwner: { login: 'acme' }, headRepository: { name: 'app' }, url: PR, number: 7, ...extra });

// A commit the delivery pushed from another clone under its ref, which this repository has not got.
function handoff(f, name, ref = head => `refs/heads/delivery/${DELIVERY}/${head}`) {
  const other = join(dirname(f.work), name);
  f.git('clone', '-q', '--branch', 'main', f.origin, other);
  writeFileSync(join(other, name), name); f.git('-C', other, 'add', name); f.git('-C', other, 'commit', '-qm', name);
  const head = f.git('-C', other, 'rev-parse', 'HEAD');
  f.git('-C', other, 'push', '-q', '--force', 'origin', `HEAD:${ref(head)}`);
  return { head, ref: `refs/heads/delivery/${DELIVERY}/${head}`, other };
}
// A delivery run's version through the gates: pushed, pull request opened, reviewed.
function gated(f) {
  f.git('switch', '-q', '-c', 'agent/work');
  const head = f.commit('one', '实现需求'), env = delivered();
  f.run('push', { ...env, REPORT });
  f.run('pr', { ...env, DEVICES: 'false' });
  f.run('reviewed', { REVIEW: JSON.stringify({ decision: 'COMMENT', line: '评审通过（COMMENT）', report: '没有要修的' }) });
  return { head, env, base: f.git('rev-parse', 'main') };
}
const READY = (env, extra = {}) => ({ ...env, ...OPEN, BRANCH: 'agent/work', METHOD: 'squash', CHECK_RUNS: '[]', PREMERGE_RUNS: '[]', ...extra });

test('交付从交付的引用开 simple/<运行>：引用与提交对得上才开，不用会话所在的分支；单边、写法不对、对不上都报错、不开分支', t => {
  const f = fixture(t), { head, ref } = handoff(f, 'one');
  const env = delivered({ HANDOFF_REF: ref, HANDOFF_HEAD: head });
  assert.deepEqual(f.run('lane', env), { branch: 'simple/run-1', made: 'true', base: 'main', repo: realpathSync(f.work) });
  assert.equal(f.git('rev-parse', 'simple/run-1'), head, '会话的分支 agent/work 不参与');
  assert.deepEqual(f.asked(), [['self', 'run', JSON.stringify({ run: DELIVERY })]]);
  // 主 Agent 在这条分支上又提交了，再走一遍准备分支不重置它。
  f.git('switch', '-q', 'simple/run-1');
  const next = f.commit('two', '主 Agent 的补充');
  f.run('lane', env);
  assert.equal(f.git('rev-parse', 'simple/run-1'), next);
  assert.equal(f.run('push', { ...delivered(), BRANCH: 'simple/run-1', REPORT }).head, next);
  assert.equal(f.remote('refs/heads/simple/run-1'), next);

  // 对不上的：引用指向另一个提交（SHA 失配）、别的交付的引用、别的提交的引用、大写或不足 40 位、只给一边。
  const g = fixture(t), real = handoff(g, 'real'), other = handoff(g, 'other');
  handoff(g, 'lie', () => real.ref); // 另一个提交推到了 real 的引用名下
  const bad = [[{ HANDOFF_REF: real.ref }, /同时给出或同时留空/], [{ HANDOFF_HEAD: real.head }, /同时给出或同时留空/],
    [{ HANDOFF_REF: `refs/heads/delivery/${DELIVERY}/${real.head.toUpperCase()}`, HANDOFF_HEAD: real.head.toUpperCase() }, /40 位小写十六进制/],
    [{ HANDOFF_REF: `refs/heads/delivery/${DELIVERY}/${real.head.slice(0, 7)}`, HANDOFF_HEAD: real.head.slice(0, 7) }, /40 位小写十六进制/],
    [{ HANDOFF_REF: `refs/heads/delivery/other/${real.head}`, HANDOFF_HEAD: real.head }, /handoffRef 须是/],
    [{ HANDOFF_REF: other.ref, HANDOFF_HEAD: real.head }, /handoffRef 须是/],
    [{ HANDOFF_REF: real.ref, HANDOFF_HEAD: real.head }, /不是 handoffHead/]];
  for (const [extra, said] of bad) {
    g.run('lane', delivered(extra), 1);
    assert.match(g.said(), said, JSON.stringify(extra));
    assert.equal(g.git('branch', '--list', 'simple/*'), '', JSON.stringify(extra));
  }
});

test('交付要求 delivery 是本机进行中的 composer/deliver 运行；没有交付的引用时照原来的准备分支；独立运行不问 coda', t => {
  const f = fixture(t), { head, ref } = handoff(f, 'one'), env = { HANDOFF_REF: ref, HANDOFF_HEAD: head };
  const runs = patch => JSON.stringify({ ...RUNS, [DELIVERY]: { ...RUNS[DELIVERY], ...patch } });
  for (const patch of [{ local: false }, { plugin: 'review' }, { workflow: 'simple' }, { state: 'succeeded' }, { state: 'cancelling' }, { state: 'failed' }]) {
    f.run('lane', { DELIVERY, ...env, CODA_RUNS: runs(patch) }, 1);
    assert.match(f.said(), /不是本机进行中的 composer\/deliver 运行/, JSON.stringify(patch));
  }
  f.run('lane', { DELIVERY, ...env, CODA_RUNS: JSON.stringify({}) }, 1);
  assert.match(f.said(), /运行不存在/);
  assert.equal(f.git('branch', '--list', 'simple/*'), '');
  assert.deepEqual(f.run('lane', delivered()), { branch: 'agent/work', made: 'false' }, '交付没给引用：用给的分支');
  assert.deepEqual(f.run('lane', { ...delivered(), BRANCH: '' }, 0).branch, 'agent/simple-run-1');
  // 独立运行（delivery 空）：交付的引用不看，也不问 coda。
  const alone = fixture(t);
  assert.deepEqual(alone.run('lane', { HANDOFF_REF: ref, HANDOFF_HEAD: 'x' }), { branch: 'agent/work', made: 'false' });
  alone.git('switch', '-q', '-c', 'agent/work'); alone.commit('one', '改动');
  alone.run('push', { REPORT }); alone.run('pr', { DEVICES: 'false', CODA_THREAD_ID: 'session-1' });
  assert.equal(alone.calls().find(c => c.args[1] === 'create').thread, 'session-1', '独立运行的 PR 属于会话，PR 流程照常跟进');
  assert.deepEqual(alone.asked(), []);
  assert.deepEqual(Object.keys(alone.state()).filter(key => ['gate', 'ready', 'attempt'].includes(key)), []);
});

test('交付的 PR 不挂会话：查、建、改都剔除 CODA_THREAD_ID 而留下其余环境；本运行已建而没记下的 PR 沿用', t => {
  const f = fixture(t);
  f.git('switch', '-q', '-c', 'agent/work'); f.commit('one', '改动');
  const env = delivered({ GH_CONFIG_DIR: '/accounts/acme' });
  f.run('push', { ...env, REPORT });
  f.run('pr', { ...env, DEVICES: 'false' });
  f.run('pr', { ...env, DEVICES: 'false' });
  const made = f.calls().filter(c => c.args[0] === 'pr');
  assert.deepEqual(made.map(c => c.args[1]), ['list', 'create', 'view', 'edit']);
  assert.deepEqual(made[0].args.slice(0, 11), ['pr', 'list', '-R', 'acme/app', '--head', 'simple/run-1', '--base', 'main', '--state', 'open', '--json']);
  assert.equal(made[0].args[11], 'headRefName,baseRefName,isCrossRepository,headRepositoryOwner,headRepository,url,number');
  assert.ok(made.every(c => c.thread === undefined));
  // 上次建出来的 PR 没来得及落盘：下次按 head 和目标分支找到它，只更新正文，不建第二个。
  const g = fixture(t);
  g.git('switch', '-q', '-c', 'agent/work'); g.commit('one', '改动');
  g.run('push', { ...env, REPORT });
  assert.equal(g.run('pr', { ...env, DEVICES: 'false', GH_LIST: JSON.stringify([listed()]) }).url, PR);
  assert.deepEqual(g.calls().filter(c => c.args[0] === 'pr').map(c => c.args[1]), ['list', 'edit']);
  assert.equal(g.state().pr, PR);
});

test('交付的门禁前记下目标分支与提交，门禁后版本没变才交出 memberReady，PR 没有别的运行跟着；它不合并', t => {
  const f = fixture(t), { head, env, base } = gated(f);
  assert.deepEqual(f.state().gate, { baseRefName: 'main', baseRefOid: base, headRefOid: head });
  const checkRuns = [{ workflow: 'check', runId: 'c1', state: 'completed' }], premergeRuns = [{ workflow: 'premerge', runId: 'p1', state: 'completed' }];
  const ready = f.run('ready', READY(env, { METHOD: 'rebase', CHECK_RUNS: JSON.stringify(checkRuns), PREMERGE_RUNS: JSON.stringify(premergeRuns) }));
  assert.equal(ready.route, 'ready');
  const expected = { v: 1, delivery: DELIVERY, source: 'simple', runId: 'run-1', attempt: 1, projectId: 'p1', repo: 'github.com/acme/app', pr: { number: 7, url: PR },
    base: 'main', checkedBase: base, head, lane: 'simple/run-1', method: 'rebase', checks: { checkRuns, premergeRuns, githubHead: head } };
  assert.deepEqual(JSON.parse(ready.memberReady), expected);
  assert.deepEqual(f.state().ready, expected);
  assert.ok(f.asked().some(args => args[1] === 'pull-request-runs' && args[2] === JSON.stringify({ project: 'p1', url: PR })), '问的是这个项目里跟着这个 PR 的运行');
  // 合并方式不认识的按 squash；再交出一次的次数是 2。
  const again = JSON.parse(f.run('ready', READY(env, { METHOD: '' })).memberReady);
  assert.deepEqual([again.attempt, again.method], [2, 'squash']);
  assert.ok(f.calls().every(c => c.args[1] !== 'merge' && c.args[1] !== 'ready'), '不合并');
  // 别的 pull-request 运行已经跟着这个 PR：写明是哪一条并停下，不取消它，也不交出 memberReady。
  const g = fixture(t), other = gated(g);
  const blocked = g.run('ready', READY(other.env, { CODA_FOLLOWERS: JSON.stringify([{ id: 'pr-run-9', plugin: null, state: 'running' }]) }), 1);
  assert.deepEqual(blocked, {});
  assert.match(g.said(), /PR https:\/\/github\.com\/acme\/app\/pull\/7 已有进行中的 pull-request 运行：coda:\/\/workflow-runs\/pr-run-9/);
  assert.equal(g.state().ready, undefined);
  assert.ok(g.asked().every(args => args[1] === 'run' || args[1] === 'pull-request-runs'), '只读，不取消');
  // PR 已不是开着的。
  g.run('ready', READY(other.env, { GH_STATE: 'CLOSED' }), 1);
  assert.match(g.said(), /不是开着的（CLOSED）/);
});

test('交付的门禁前后目标分支、目标分支的提交、PR 的提交任一变了：旧版本的评审与不改的决定不继承，从推送重来', t => {
  const f = fixture(t), { head, env } = gated(f);
  assert.equal(f.state().reviewed, true);
  const drifts = [[{ GH_BASE_OID: '1'.repeat(40) }, /目标分支的提交 [0-9a-f]{40} → 1{40}/], [{ GH_HEAD: '2'.repeat(40) }, new RegExp(`PR 的提交 ${head} → 2{40}`)]];
  for (const [extra, said] of drifts) {
    f.run('kept', { ANSWER: JSON.stringify({ choice: 'kept', note: '不改' }), BY: 'agent' });
    const out = f.run('ready', READY(env, extra));
    assert.deepEqual(out.route, 'drift');
    assert.equal(out.memberReady, undefined);
    const now = f.state();
    assert.deepEqual([now.reviewed, now.rounds, now.head, now.deviceHead, now.review, now.kept, now.keptBy, now.gate, now.ready], [false, 0, '', '', undefined, undefined, undefined, undefined, undefined]);
    assert.match(now.feedback, /之前的检查和评审不算数/);
    assert.match(now.feedback, said);
    assert.equal(f.run('problem').text, now.feedback);
    // 推送重来：同一个提交也再推（强推，补回 PR 的分支），记下新的门禁版本，之后的 PR 步骤又要评审。
    assert.equal(f.run('push', env).head, head);
    assert.equal(f.state().gate.headRefOid, head);
    assert.equal(f.run('pr', { ...env, DEVICES: 'false' }).review, 'true', JSON.stringify(extra));
    f.run('reviewed', { REVIEW: JSON.stringify({ decision: 'COMMENT', line: '评审通过（COMMENT）', report: '没有要修的' }) });
  }
  assert.equal(f.run('ready', READY(env)).route, 'ready', '版本没变就过');
});

test('待交付：退回修改把交付的话交回主 Agent 并清掉旧版本的结论，修好再走一遍交出第 2 次 memberReady；确认已合并只读核对，不合并', t => {
  const f = fixture(t), { head, env } = gated(f);
  f.run('ready', READY(env));
  const signed = f.state().ready;
  f.run('revise', { REVISE: JSON.stringify({ choice: 'revise', note: ' 补一条测试 ' }) });
  const now = f.state();
  assert.deepEqual([now.feedback, now.reviewed, now.head, now.gate, now.ready], ['交付要求修改：补一条测试', false, '', undefined, undefined]);
  assert.equal(f.run('problem').text, '交付要求修改：补一条测试');
  const second = f.commit('two', '补测试');
  assert.equal(f.run('push', env).head, second);
  assert.equal(f.run('pr', { ...env, DEVICES: 'false' }).review, 'true');
  const again = JSON.parse(f.run('ready', READY(env)).memberReady);
  assert.deepEqual([again.attempt, again.head], [2, second]);

  // 确认已合并：核对的是交出去的版本（交出的是 memberReady 的 head）。
  const merged = { GH_STATE: 'MERGED', GH_HEAD: again.head };
  assert.deepEqual(f.run('acknowledged', { ...env, ...merged }), { route: 'done', feedback: '', commit: 'f'.repeat(40) });
  assert.ok(f.calls().every(c => c.args[1] !== 'merge'), '只读，不合并');
  assert.equal(f.calls().filter(c => c.args[1] === 'view').at(-1).args[2], PR);
  const delivered = readFileSync(join(f.env.CODA_ARTIFACTS, 'simple.json'), 'utf8'), restore = () => writeFileSync(join(f.env.CODA_ARTIFACTS, 'simple.json'), delivered);
  // 还开着且仍是交出的版本（目标分支、它的提交、head 都没变）：说明还没合并，回到待交付，成员状态不动。
  const open = f.run('acknowledged', { ...env, GH_STATE: 'OPEN', GH_HEAD: again.head });
  assert.deepEqual(open, { route: 'retry', feedback: `PR ${PR} 还没合并（OPEN）：等交付统一合并后再选「确认已合并」。` });
  assert.equal(readFileSync(join(f.env.CODA_ARTIFACTS, 'simple.json'), 'utf8'), delivered, '待交付的状态不动');
  // 已关闭、开着但版本漂移、合并的不是交出的那个：作废这一版的门禁与评审，写明原因交回修改。
  const revised = [[{ GH_STATE: 'CLOSED' }, /没有合并（CLOSED）/], [{ GH_STATE: 'OPEN', GH_HEAD: again.head, GH_BASE_OID: '1'.repeat(40) }, /还开着，但与交付的版本不符.*目标分支的提交 1{40}（交出时是 /],
    [{ GH_STATE: 'OPEN', GH_HEAD: head }, new RegExp(`还开着.*提交 ${head}`)], [{ GH_STATE: 'OPEN', GH_HEAD: again.head, GH_BASE: 'release' }, /还开着.*目标分支 release/],
    [{ GH_HEAD: head }, new RegExp(`已合并，但与要合并的不符.*提交 ${head}`)],
    [{ GH_BASE: 'release' }, /目标分支 release/], [{ GH_URL: 'https://github.com/acme/other/pull/7' }, /仓库 https:\/\/github\.com\/acme\/other\/pull\/7/],
    [{ GH_URL: 'https://ghe.example.org/acme/app/pull/7' }, /仓库 https:\/\/ghe\.example\.org/], [{ GH_NUMBER: '8' }, /编号 8/], [{ GH_MERGE_OID: '' }, /没有合并提交/]];
  for (const [extra, said] of revised) {
    restore();
    assert.deepEqual(f.run('acknowledged', { ...merged, ...env, ...extra }).route, 'revise', JSON.stringify(extra));
    const now = f.state();
    assert.deepEqual([now.reviewed, now.rounds, now.head, now.deviceHead, now.review, now.gate, now.ready], [false, 0, '', '', undefined, undefined, undefined], JSON.stringify(extra));
    assert.match(now.feedback, /^确认已合并核对未通过：/);
    assert.match(now.feedback, said, JSON.stringify(extra));
    // 作废落盘后重放：ready 已清掉，不崩溃，照样交回修改，不再改状态。
    assert.equal(now.acknowledged, 'revise');
    assert.deepEqual(f.run('acknowledged', { ...merged, ...env, ...extra }), { route: 'revise', feedback: '' }, JSON.stringify(extra));
    assert.deepEqual(f.state(), now);
    assert.equal(f.run('problem').text, now.feedback);
  }
  // 再交出 memberReady 时作废标记清掉。
  writeFileSync(join(f.env.CODA_ARTIFACTS, 'simple.json'), JSON.stringify({ ...JSON.parse(delivered), acknowledged: 'revise' }));
  assert.equal(f.run('ready', READY(env)).route, 'ready');
  assert.equal(f.state().acknowledged, undefined);
  // 别的运行跟着这个 PR：仍直接失败，不取消它。
  restore();
  assert.deepEqual(f.run('acknowledged', { ...env, ...merged, CODA_FOLLOWERS: JSON.stringify([{ id: 'pr-run-9', state: 'running' }]) }, 1), {});
  assert.match(f.said(), /coda:\/\/workflow-runs\/pr-run-9/);
  assert.ok(signed.head !== again.head);
});

test('确认已合并核对失败且 PR 已是终态（合并的不是交出的版本、已关闭）：解除旧 PR 绑定并留下原地址，修好重推后另开新 PR，不再编辑终态 PR；开着漂移的沿用原 PR', t => {
  const NEW = 'https://github.com/acme/app/pull/8';
  for (const [extra, said] of [[{ GH_STATE: 'MERGED', GH_HEAD: '9'.repeat(40) }, /已合并，但与要合并的不符.*提交 9{40}/], [{ GH_STATE: 'MERGED', GH_BASE: 'release' }, /已合并，但与要合并的不符.*目标分支 release/],
    [{ GH_STATE: 'CLOSED' }, /没有合并（CLOSED）/]]) {
    const f = fixture(t), { head, env } = gated(f);
    f.run('ready', READY(env));
    assert.equal(f.run('acknowledged', { ...env, ...extra }).route, 'revise', JSON.stringify(extra));
    const now = f.state();
    assert.deepEqual([now.pr, now.priorPrs, now.ready, now.acknowledged], [null, [PR], undefined, 'revise'], JSON.stringify(extra));
    assert.match(now.feedback, said);
    assert.ok(now.feedback.includes(`原 PR ${PR} 已${extra.GH_STATE === 'MERGED' ? '合并' : '关闭'}，不再沿用，修好后另开新 PR`), now.feedback);
    // 修好重推：pr 步骤为修正版另开新 PR，不对终态的原 PR 调 gh pr edit。
    const before = f.calls().length;
    const fixed = f.commit('two', '修正');
    assert.equal(f.run('push', { ...env, REPORT }).head, fixed);
    assert.notEqual(fixed, head);
    const opened = f.run('pr', { ...env, DEVICES: 'false', GH_CREATED: NEW });
    assert.equal(opened.url, NEW);
    const made = f.calls().slice(before).filter(c => c.args[0] === 'pr');
    assert.deepEqual(made.map(c => c.args[1]), ['list', 'create'], JSON.stringify(extra));
    assert.ok(!made.some(c => c.args.includes(PR)), '不再碰终态的原 PR');
    assert.deepEqual([f.state().pr, f.state().priorPrs], [NEW, [PR]]);
    f.run('reviewed', { REVIEW: JSON.stringify({ decision: 'COMMENT', line: '评审通过（COMMENT）', report: '没有要修的' }) });
    const again = JSON.parse(f.run('ready', READY(env, { GH_URL: NEW, GH_NUMBER: '8' })).memberReady);
    assert.deepEqual([again.pr, again.head, again.attempt], [{ number: 8, url: NEW }, fixed, 2]);
  }
  // 还开着、只是版本漂移：仍绑定原 PR，修好后更新它。
  const f = fixture(t), { env } = gated(f);
  f.run('ready', READY(env));
  assert.equal(f.run('acknowledged', { ...env, GH_STATE: 'OPEN', GH_HEAD: '9'.repeat(40) }).route, 'revise');
  assert.deepEqual([f.state().pr, f.state().priorPrs], [PR, undefined]);
  f.commit('two', '修正');
  f.run('push', env);
  const before = f.calls().length;
  assert.equal(f.run('pr', { ...env, DEVICES: 'false' }).url, PR);
  assert.deepEqual(f.calls().slice(before).filter(c => c.args[0] === 'pr').map(c => c.args[1]), ['view', 'edit']);
});

test('独立运行遇到 PR 已合并：仓库、编号、目标分支、提交与合并提交都对得上才算合并，异 head 或没有合并提交报错停止', t => {
  const f = fixture(t);
  f.git('switch', '-q', '-c', 'agent/work'); const head = f.commit('one', '改动');
  f.run('push', { REPORT }); f.run('pr', { DEVICES: 'false' });
  assert.deepEqual(f.run('merge', { METHOD: 'squash', GH_STATE: 'MERGED' }), { route: 'merged', commit: 'f'.repeat(40) });
  for (const [extra, said] of [[{ GH_HEAD: '3'.repeat(40) }, new RegExp(`应是 github\\.com/acme/app#7、目标分支 main、提交 ${head}.*提交 3{40}`)], [{ GH_BASE: 'release' }, /目标分支 release/],
    [{ GH_NUMBER: '9' }, /编号 9/], [{ GH_URL: 'https://github.com/acme/other/pull/7' }, /仓库 /], [{ GH_MERGE_OID: '' }, /没有合并提交/]]) {
    assert.deepEqual(f.run('merge', { METHOD: 'squash', GH_STATE: 'MERGED', ...extra }, 1), {}, JSON.stringify(extra));
    assert.match(f.said(), said, JSON.stringify(extra));
  }
});

test('简易开发的交付流程定义：门禁过后核对版本交出 memberReady，停在待交付，只有退回修改与确认已合并，不批准、不合并、不运行合并后的流程', async () => {
  const { root, problem } = await readWorkflow(workflow, 'simple'); assert.ok(!problem, problem);
  const process = root.rootElements.find(e => e.$type === 'bpmn:Process');
  const elements = [...process.flowElements, ...process.flowElements.find(e => e.id === 'acceptance').flowElements];
  const nodes = Object.fromEntries(elements.map(e => [e.id, e])), values = node => node.extensionElements?.values ?? [];
  const params = id => Object.fromEntries(values(nodes[id]).map(v => [v.name, v.value]));
  const route = (id, context) => {
    const flows = elements.filter(e => e.sourceRef === nodes[id]);
    return (flows.find(e => e.conditionExpression && evaluate(e.conditionExpression.body.trim().slice(1), context).value) ?? nodes[id].default).targetRef.id;
  };
  const inputs = Object.fromEntries(values(process).filter(v => v.$type === 'coda:Input').map(v => [v.name, v]));
  for (const name of ['delivery', 'handoffRef', 'handoffHead']) assert.deepEqual([inputs[name].type, inputs[name].default, inputs[name].required], [undefined, '', undefined], name);
  for (const id of ['lane', 'push', 'pr', 'ready']) assert.equal(params(id).DELIVERY, '=inputs.delivery', id);
  assert.deepEqual([params('lane').HANDOFF_REF, params('lane').HANDOFF_HEAD], ['=inputs.handoffRef', '=inputs.handoffHead']);
  assert.deepEqual([params('ready').BRANCH, params('ready').METHOD, params('ready').CHECK_RUNS, params('ready').PREMERGE_RUNS], ['=lane.branch', '=vars.review.mergeMethod', '=checks.runs', '=premerge.runs']);
  assert.equal(nodes['ready-how'].targetRef.id, 'ready-gate');
  for (const [value, target] of [['drift', 'problem'], ['ready', 'deliver']]) assert.equal(route('ready-gate', { ready: { route: value } }), target);
  assert.deepEqual(values(nodes.deliver).map(v => [v.id, v.note]), [['revise', 'required'], ['acknowledge-merged', undefined]]);
  assert.equal(nodes.deliver.assignee, undefined);
  assert.match(nodes.deliver.documentation[0].text, /\{\{ready\.memberReady\}\}/);
  assert.equal(route('delivered-how', { deliver: { chose: { revise: true } } }), 'revise-record');
  assert.equal(route('delivered-how', { deliver: { chose: { revise: false } } }), 'acknowledged');
  assert.equal(params('revise-record').REVISE, '=deliver');
  assert.equal(nodes['revise-problem'].targetRef.id, 'problem');
  // 核对结论三路：done 结束，retry 回到待交付，revise 与退回修改一样回到「要修改的地方」。
  assert.deepEqual(values(nodes.acknowledged).map(v => v.name), ['route', 'feedback', 'commit']);
  for (const [value, target] of [['done', 'delivered'], ['retry', 'deliver'], ['revise', 'problem']]) assert.equal(route('acknowledged-route', { acknowledged: { route: value } }), target, value);
  assert.equal(nodes['acknowledged-route-flow'].targetRef.id, 'acknowledged-route');
  assert.match(nodes.deliver.documentation[0].text, /\{\{if acknowledged\.route = "retry" then acknowledged\.feedback else ""\}\}/);
  assert.equal(nodes.delivered.$type, 'bpmn:EndEvent');
  // 待交付之后只到这几步：不经批准、合并、合并后的流程；退回修改走「要修改的地方」。
  const reach = new Set(['deliver']), queue = ['deliver'];
  while (queue.length) {
    const from = nodes[queue.shift()];
    for (const e of elements.filter(e => e.sourceRef === from)) if (!reach.has(e.targetRef.id) && e.targetRef.id !== 'problem') { reach.add(e.targetRef.id); queue.push(e.targetRef.id); }
  }
  assert.deepEqual([...reach].sort(), ['acknowledged', 'acknowledged-route', 'delivered', 'delivered-how', 'deliver', 'revise-record'].sort());
});

test('交付里评审与不改的决定属于推送时的版本：H1 过审后合并前检查没过，推 H2 要整个重新评审，不带 H1 的结论；还在改评审意见时轮数照旧', t => {
  const f = fixture(t), { head: h1, env } = gated(f);
  assert.deepEqual([f.state().reviewed, f.state().rounds, f.state().review.line], [true, 0, '评审通过（COMMENT）']);
  f.run('failed', { STEP: '合并前检查' });
  const h2 = f.commit('two', '修好合并前检查');
  assert.equal(f.run('push', env).head, h2);
  const pushed = f.state();
  assert.deepEqual([pushed.reviewed, pushed.rounds, pushed.review, pushed.kept, pushed.keptBy, pushed.gate.headRefOid], [false, 0, undefined, undefined, undefined, h2]);
  const opened = f.run('pr', { ...env, DEVICES: 'false' });
  assert.equal(opened.review, 'true', 'H2 要评审，不是只重跑检查');
  assert.equal(opened.summary, '汇报', 'H1 的评审结论不写在 H2 的 PR 上');
  // 不改的决定也一样：H1 上不改放行，GitHub 检查没过后推 H2，H2 重新评审。
  f.run('reviewed', { REVIEW: JSON.stringify({ decision: 'REQUEST_CHANGES', line: '评审要求修改', report: '必须修 1 条。' }) });
  f.run('kept', { ANSWER: JSON.stringify({ choice: 'kept', note: '上游已挡住' }), BY: 'agent' });
  assert.equal(f.run('pr', { ...env, DEVICES: 'false' }).review, 'false');
  const h3 = f.commit('three', '修好 GitHub 检查');
  f.run('push', env);
  assert.deepEqual([f.state().reviewed, f.state().kept, f.state().rounds], [false, undefined, 0]);
  assert.equal(f.run('pr', { ...env, DEVICES: 'false' }).review, 'true');
  // 评审要求修改、主 Agent 改了再推：还没有结论，次数接着数（三次交用户），不清零。
  f.run('reviewed', { REVIEW: JSON.stringify({ decision: 'REQUEST_CHANGES', line: '评审要求修改', report: '必须修 1 条。' }) });
  f.commit('four', '按意见改');
  f.run('push', env);
  assert.deepEqual([f.state().reviewed, f.state().rounds], [false, 1]);
  assert.ok(h1 !== h2 && h2 !== h3);
});

test('交付里 PR 的目标分支被改成别的：pr 与 ready 先作废这一版的门禁与评审再退回，要先改回；改回后从推送重来，必须重跑评审，不沿用旧结论', t => {
  const review = JSON.stringify({ decision: 'COMMENT', line: '评审通过（COMMENT）', report: '没有要修的' });
  for (const where of ['pr', 'ready']) {
    const f = fixture(t), { env, head } = gated(f), edits = () => f.calls().filter(c => c.args[1] === 'edit').length, before = edits();
    assert.equal(f.state().reviewed, true);
    // PR 持续指向 release：每次都是作废、退回，不写正文、不交 memberReady；评审、不改的决定、门禁都清掉，提交清空（要重推）。
    const drifted = () => where === 'pr' ? f.run('pr', { ...env, DEVICES: 'false', GH_BASE: 'release' }) : f.run('ready', READY(env, { GH_BASE: 'release' }));
    for (let i = 0; i < 2; i++) {
      const out = drifted();
      assert.equal(out.route, 'drift');
      assert.equal(out.memberReady, undefined);
      const now = f.state();
      assert.deepEqual([now.reviewed, now.review, now.kept, now.keptBy, now.gate, now.ready, now.head, now.rounds], [false, undefined, undefined, undefined, undefined, undefined, '', 0]);
      assert.match(now.feedback, /PR https:\/\/github\.com\/acme\/app\/pull\/7 的目标分支现在是 release，应是 main：先在 GitHub 上把这个 PR 的目标分支改回 main[\s\S]*合入 main 解决不了[\s\S]*改回后再答复/);
      assert.equal(out.feedback, now.feedback);
      assert.equal(f.run('problem').text, now.feedback);
      if (i === 0) assert.equal(f.run('push', env).head, head, '答复后同一个提交也重新推送');
    }
    assert.equal(edits(), before, '指向别处的 PR 不写正文');
    // 改回 main：推送、重跑检查，PR 要整个重新评审，之后才交得出 memberReady。
    assert.equal(f.run('push', env).head, head);
    assert.equal(f.state().gate.headRefOid, head);
    assert.equal(f.run('pr', { ...env, DEVICES: 'false' }).review, 'true', where);
    assert.equal(f.state().reviewed, false);
    f.run('reviewed', { REVIEW: review });
    const ready = f.run('ready', READY(env));
    assert.equal(ready.route, 'ready', where);
    assert.equal(JSON.parse(ready.memberReady).head, head);
  }
  // 独立运行不动状态，步骤失败，不往别的目标分支里写。
  const g = fixture(t);
  g.git('switch', '-q', '-c', 'agent/work'); g.commit('one', '改动');
  g.run('push', { REPORT }); g.run('pr', { DEVICES: 'false' });
  g.run('reviewed', { REVIEW: review });
  g.run('pr', { DEVICES: 'false', GH_BASE: 'release' }, 1);
  assert.match(g.said(), /目标分支现在是 release，应是 main/);
  assert.equal(g.state().reviewed, true);
});

test('PR 开在 origin 指向的仓库：gh 默认仓库是别的也不影响，查重与创建都限定 -R <origin 的仓库>，各种写法的 origin 都认', t => {
  const f = fixture(t);
  f.git('switch', '-q', '-c', 'agent/work'); f.commit('one', '改动');
  const env = delivered();
  f.run('push', { ...env, REPORT });
  f.run('pr', { ...env, DEVICES: 'false' });
  const pr = f.calls().filter(c => c.args[0] === 'pr' && ['list', 'create'].includes(c.args[1]));
  assert.deepEqual(pr.map(c => [c.args[1], c.args[2], c.args[3]]), [['list', '-R', 'acme/app'], ['create', '-R', 'acme/app']]);
  assert.ok(f.calls().every(c => !(c.args[0] === 'repo' && c.args.includes('url'))), '不问 gh 的默认仓库');
  for (const [origin, repo] of [['git@github.com:acme/app.git', 'acme/app'], ['ssh://git@github.com/acme/app', 'acme/app'], ['https://git.example.org/acme/app.git', 'git.example.org/acme/app'],
    ['ssh://git@ghe.corp.internal:2222/acme/app.git', 'ghe.corp.internal/acme/app'], ['https://GitHub.com/Acme/App/', 'Acme/App']]) {
    const g = fixture(t);
    g.git('switch', '-q', '-c', 'agent/work'); g.commit('one', '改动');
    g.run('push', { ...env, REPORT });
    g.run('pr', { ...env, DEVICES: 'false', ORIGIN_URL: origin });
    assert.deepEqual(g.calls().filter(c => c.args[0] === 'pr').map(c => [c.args[1], c.args[3]]), [['list', repo], ['create', repo]], origin);
  }
  // origin 里的所有者与仓库不是列表里 PR 的 head 仓库：不沿用。
  const h = fixture(t);
  h.git('switch', '-q', '-c', 'agent/work'); h.commit('one', '改动');
  h.run('push', { ...env, REPORT });
  h.run('pr', { ...env, DEVICES: 'false', ORIGIN_URL: 'https://github.com/other/thing.git', GH_LIST: JSON.stringify([listed()]) });
  assert.deepEqual(h.calls().filter(c => c.args[0] === 'pr').map(c => c.args[1]), ['list', 'create']);
  // 不是仓库地址：不猜，步骤失败，什么也没开。
  const k = fixture(t);
  k.git('switch', '-q', '-c', 'agent/work'); k.commit('one', '改动');
  k.run('push', { ...env, REPORT });
  k.run('pr', { ...env, DEVICES: 'false', ORIGIN_URL: '/srv/git/app.git' }, 1);
  assert.match(k.said(), /origin 不是 GitHub 仓库的地址/);
  assert.deepEqual(k.calls().filter(c => c.args[0] === 'pr'), []);
});

test('独立合并在写入之前先核对 PR：目标分支、提交、仓库不符或已关闭都不执行 gh pr merge；已合并的只读核对；合并后仍复核', t => {
  const f = fixture(t);
  f.git('switch', '-q', '-c', 'agent/work'); const head = f.commit('one', '改动');
  f.run('push', { REPORT }); f.run('pr', { DEVICES: 'false' });
  const writes = () => f.calls().filter(c => c.args[1] === 'merge').length;
  for (const [extra, said] of [[{ GH_BASE: 'release' }, /与要合并的不符（应是 github\.com\/acme\/app#7、目标分支 main、提交 \w+），没有合并：目标分支 release/],
    [{ GH_HEAD: '4'.repeat(40) }, /没有合并：提交 4{40}/], [{ GH_URL: 'https://github.com/acme/other/pull/7' }, /没有合并：仓库 https:\/\/github\.com\/acme\/other/],
    [{ GH_NUMBER: '9' }, /没有合并：编号 9/], [{ GH_STATE: 'CLOSED' }, /是 CLOSED，没有合并/]]) {
    assert.deepEqual(f.run('merge', { METHOD: 'squash', GH_STATE: extra.GH_STATE ?? 'OPEN', ...extra }, 1), {}, JSON.stringify(extra));
    assert.match(f.said(), said, JSON.stringify(extra));
    assert.equal(writes(), 0, `${JSON.stringify(extra)}：写入前拒绝`);
  }
  // 已经合并的：不再合并，只读核对。
  assert.deepEqual(f.run('merge', { GH_STATE: 'MERGED' }), { route: 'merged', commit: 'f'.repeat(40) });
  assert.equal(writes(), 0);
  // 对得上的才合并；合并的瞬间 PR 的提交变了，合并后复核仍报错停止。
  f.run('merge', { METHOD: 'squash', GH_AFTER_HEAD: '5'.repeat(40) }, 1);
  assert.equal(writes(), 1);
  assert.match(f.said(), /已合并，但与要合并的不符[\s\S]*提交 5{40}/);
  assert.ok(head);
});

test('本运行已建的 PR 只认同一个仓库里 head 与目标分支都精确对得上的；同名分支的 fork PR 不沿用，照常新建', t => {
  const f = fixture(t);
  f.git('switch', '-q', '-c', 'agent/work'); f.commit('one', '改动');
  const env = delivered();
  f.run('push', { ...env, REPORT });
  const others = [listed({ isCrossRepository: true, headRepositoryOwner: { login: 'forker' }, url: 'https://github.com/acme/app/pull/3', number: 3 }),
    listed({ headRepositoryOwner: { login: 'forker' }, url: 'https://github.com/acme/app/pull/4', number: 4 }), listed({ headRepository: { name: 'other' }, url: 'https://github.com/acme/app/pull/5', number: 5 }),
    listed({ isCrossRepository: true, url: 'https://github.com/acme/app/pull/2', number: 2 }), listed({ headRefName: 'simple/run-10', url: 'https://github.com/acme/app/pull/6', number: 6 }), listed({ baseRefName: 'release', url: 'https://github.com/acme/app/pull/8', number: 8 })];
  assert.equal(f.run('pr', { ...env, DEVICES: 'false', GH_LIST: JSON.stringify(others) }).url, PR, '建出来的，不是别人的');
  assert.deepEqual(f.calls().filter(c => c.args[0] === 'pr').map(c => c.args[1]), ['list', 'create']);
  assert.equal(f.calls().find(c => c.args[1] === 'list').args[3], 'acme/app');
  // 同一个仓库、对得上的在里面：沿用它（别的不动）。
  const g = fixture(t);
  g.git('switch', '-q', '-c', 'agent/work'); g.commit('one', '改动');
  g.run('push', { ...env, REPORT });
  assert.equal(g.run('pr', { ...env, DEVICES: 'false', GH_LIST: JSON.stringify([...others, listed({ url: 'https://github.com/acme/app/pull/9', number: 9 })]) }).url, 'https://github.com/acme/app/pull/9');
  assert.deepEqual(g.calls().filter(c => c.args[0] === 'pr').map(c => c.args[1]), ['list', 'edit']);
  assert.equal(g.calls().find(c => c.args[1] === 'edit').args[2], 'https://github.com/acme/app/pull/9');
});
