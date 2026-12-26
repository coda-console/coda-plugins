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
import { checkLocalSync } from '../../helpers/local-sync.mjs';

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
  git('init', '--bare', '-q', '-b', 'main', origin); git('remote', 'add', 'origin', origin); git('push', '-q', 'origin', 'main');
  const commit = (file, text) => { writeFileSync(join(work, file), text); git('add', file); git('commit', '-qm', text); return git('rev-parse', 'HEAD'); };
  // gh: a pull request it opens (GH_LIST: the open ones there already) and edits, and the pull
  // request as GitHub has it: GH_STATE (open until a merge is made), GH_MERGE_OID, and what the run last pushed unless GH_BASE, GH_BASE_OID,
  // GH_HEAD, GH_URL say otherwise. Asked about a repository, it answers upstream's default branch, as it may with several remotes. A lookup or
  // creation also notes the default repository gh would read from its environment (`resolved`), GH_REPO, GH_HOST and what GIT_CONFIG_* gives Git.
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}\n${String.raw`
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2), root = process.env.FIXTURE;
const body = args.includes('--body-file') ? readFileSync(args[args.indexOf('--body-file') + 1], 'utf8') : null;
const opening = args[0] === 'pr' && ['list', 'create'].includes(args[1]), env = process.env;
appendFileSync(root + '/gh-calls', JSON.stringify({ args, body, thread: env.CODA_THREAD_ID, ...opening && {
  resolved: require('node:child_process').spawnSync('git', ['config', '--get-regexp', '^remote\\..*\\.gh-resolved$'], { encoding: 'utf8' }).stdout,
  ghRepo: env.GH_REPO, ghHost: env.GH_HOST, config: Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => env['GIT_CONFIG_KEY_' + i] + '=' + env['GIT_CONFIG_VALUE_' + i]) } }) + '\n');
if (args[0] === 'repo') console.log('upstream-main');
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
  assert.deepEqual(opened, { url: 'https://github.com/acme/app/pull/7', head: first, review: 'true', device: 'true', summary: report, overridden: 'false' });
  const created = f.calls().find(c => c.args[1] === 'create');
  assert.deepEqual(created.args.slice(0, 9), ['pr', 'create', '--base', 'main', '--head', 'simple/run-1', '--title', '修好输入框', '--body-file']);
  assert.equal(created.body, report);
  // 评审要求修改后主 Agent 带问题放行，理由写进 PR 与批准卡；这一版之后不再评审。
  assert.deepEqual(f.run('reviewed', { REVIEW: JSON.stringify({ decision: 'REQUEST_CHANGES', line: '评审要求修改（REQUEST_CHANGES）', report: '必须修 1 条。\n\n### 必须修\n\n- 漏了空值' }) }), { route: 'answer', reworks: '0', notice: '' });
  assert.deepEqual(f.run('answered', { ANSWER: JSON.stringify({ choice: 'kept', note: '空值在上游已挡住' }) }), { route: 'pr', feedback: '' });
  const kept = f.run('pr', { DEVICES: 'true' });
  assert.deepEqual([kept.review, kept.overridden], ['false', 'true']);
  assert.equal(kept.summary, `### ⚠ 评审要求修改 · 主 Agent 带问题放行（已返工 0 轮）\n还有 0 条必须修未关闭，是主 Agent 决定带着放行的，不会自动合并，请你确认是否合并。\n\n**主 Agent 的意见**\n空值在上游已挡住\n\n${report}\n\n**评审**：评审要求修改（REQUEST_CHANGES）`);
  const edited = f.calls().filter(c => c.args[1] === 'edit');
  assert.deepEqual(edited.map(c => c.args.slice(0, 3)), [['pr', 'edit', 'https://github.com/acme/app/pull/7']]);
  assert.match(edited[0].body, /\n\n<details>\n<summary>评审意见<\/summary>\n\n必须修 1 条。\n\n### 必须修/);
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

// 评审要求修改的一轮：主 Agent 选「已修改」（算一次返工）、提交、推送、开 PR 或更新（要评审）、记下评审。
const CHANGES = JSON.stringify({ decision: 'REQUEST_CHANGES', line: '评审要求修改（REQUEST_CHANGES）', report: '必须修 1 条。', findings: '- 漏了空值',
  open: JSON.stringify([{ id: 'abc-1', level: 'must', kind: 'correctness', title: '漏了空值', location: 'a.js:3', detail: '空值时崩溃', lacking: '还缺判空' }]) });
const PASSED = JSON.stringify({ decision: 'COMMENT', line: '评审通过（COMMENT）：没有要修的', report: '没有要修的；小问题 1 条。' });
const rework = (f, n, review = CHANGES) => {
  assert.deepEqual(f.run('answered', { ANSWER: JSON.stringify({ choice: 'fixed', note: `第 ${n} 次` }) }), { route: 'push', feedback: '' });
  assert.equal(f.state().reworks, n - 1, '答「已修改」时还不算');
  f.commit('one', `第 ${n} 次`);
  assert.equal(f.run('push').route, 'checks');
  assert.deepEqual([f.state().reworks, f.state().pendingRework], [n, undefined], '推送出新提交才算一轮');
  assert.equal(f.run('pr', { DEVICES: 'false' }).review, 'true', `第 ${n} 次返工后复评`);
  return f.run('reviewed', { REVIEW: review });
};

test('评审要求修改：每轮都交回主 Agent 原卡，返工次数累计不清零；满三轮起每一轮都提醒带问题放行，不出用户卡', t => {
  const f = fixture(t);
  f.git('switch', '-q', '-c', 'agent/work'); f.commit('one', '改动');
  f.run('push', { REPORT: JSON.stringify({ note: '汇报' }) });
  assert.equal(f.run('pr', { DEVICES: 'false' }).review, 'true');
  assert.deepEqual(f.run('reviewed', { REVIEW: CHANGES }), { route: 'answer', reworks: '0', notice: '' });
  for (const n of [1, 2]) assert.deepEqual(rework(f, n), { route: 'answer', reworks: String(n), notice: '' }, `返工 ${n} 轮还不提醒`);
  // 第 3 次返工修完、第 4 次评审起，之后每一轮（第 4、5 次返工……）都提醒，不封顶、不截断，仍是主 Agent 的卡。
  for (const n of [3, 4, 5]) {
    const out = rework(f, n);
    assert.deepEqual([out.route, out.reworks], ['answer', String(n)]);
    assert.ok(out.notice.startsWith(`⚠ 已超三轮：已按评审意见返工 ${n} 轮，评审仍要求修改，返工效率已经很低。`), out.notice);
    assert.doesNotMatch(out.notice, /第 \d+ 次评审/, '只写实际返工轮数，不推算评审序号');
    assert.match(out.notice, /如果不是非常大、绝对必须修的问题，这里就应该选「不改，带问题放行」，在备注写明放行理由；次要问题可按需自行记录 issue，把链接附在理由里（流程不强制建单）/);
    assert.equal(f.state().reworks, n);
  }
  // 通过不清零；通过后再推新提交照常复评（增量），次数接着数。
  assert.deepEqual(rework(f, 6, PASSED), { route: 'passed', reworks: '6', notice: '' });
  const passed = f.run('pr', { DEVICES: 'false' });
  assert.deepEqual([passed.review, passed.summary, passed.overridden], ['false', '汇报\n\n**评审**：评审通过（COMMENT）：没有要修的', 'false']);
  assert.match(f.calls().filter(c => c.args[1] === 'edit').at(-1).body, /<summary>评审意见<\/summary>\n\n没有要修的；小问题 1 条。/);
  f.commit('one', '检查没过后修的'); f.run('push');
  assert.deepEqual([f.state().reviewed, f.state().reworks, f.state().review], [false, 6, undefined]);
  assert.equal(f.run('pr', { DEVICES: 'false' }).review, 'true', '新提交照常复评');
  const again = f.run('reviewed', { REVIEW: CHANGES });
  assert.deepEqual([again.route, again.reworks], ['answer', '6']);
  assert.match(again.notice, /已按评审意见返工 6 轮，评审仍要求修改/);
  // 设备验收、检查失败再改不算返工。
  f.run('accepted', { ROUTE: 'failed', DEVICE: JSON.stringify({ choice: 'no', note: '不行' }) });
  assert.equal(f.state().reworks, 6);
});

test('带问题放行：理由为空回到原卡；有理由记为主 Agent 放行（绑定当前提交），PR 与批准卡写明未关闭的必须修与理由；新提交作废旧放行', t => {
  const f = fixture(t);
  f.git('switch', '-q', '-c', 'agent/work'); f.commit('one', '改动');
  f.run('push', { REPORT: JSON.stringify({ note: '汇报' }) });
  f.run('pr', { DEVICES: 'false' });
  f.run('reviewed', { REVIEW: CHANGES });
  for (const n of [1, 2, 3]) rework(f, n);
  const head = f.state().head;
  // Agent 侧的卡已要求备注，脚本再兜一次底：空白理由不放行，带着原因回到「处理评审意见」。
  for (const note of [undefined, '', ' \n ']) {
    assert.deepEqual(f.run('answered', { ANSWER: JSON.stringify({ choice: 'kept', note }) }), { route: 'answer', feedback: '选「不改，带问题放行」必须在备注写明放行理由（为什么这些必须修可以不修、依据的规则；次要问题可附自行记录的 issue 链接）。这次没有放行，请重新答复。' });
    assert.deepEqual([f.state().reviewed, f.state().reviewOverride, f.state().reworks], [false, undefined, 3], JSON.stringify(note));
  }
  assert.deepEqual(f.run('answered', { ANSWER: JSON.stringify({ choice: 'kept', note: ' 只在少见路径，已记 https://github.com/acme/app/issues/9 \n' }) }), { route: 'pr', feedback: '' });
  const reason = '只在少见路径，已记 https://github.com/acme/app/issues/9';
  assert.deepEqual([f.state().reviewed, f.state().reworks, 'kept' in f.state(), 'keptBy' in f.state()], [true, 3, false, false], '放行只记在 reviewOverride 一处');
  assert.deepEqual(f.state().reviewOverride, { by: 'agent', head, reworks: 3, reason,
    openFindings: [{ id: 'abc-1', level: 'must', title: '漏了空值', location: 'a.js:3', detail: '空值时崩溃' }] });
  const released = f.run('pr', { DEVICES: 'false' });
  assert.deepEqual([released.review, released.overridden], ['false', 'true'], '这一版只重跑检查，批准卡显示带问题放行');
  const folded = '<details>\n<summary>未关闭的必须修（1 条）</summary>\n\n- abc-1 漏了空值（`a.js:3`）\n\n</details>';
  assert.equal(released.summary, `### ⚠ 评审要求修改 · 主 Agent 带问题放行（已返工 3 轮）\n还有 1 条必须修未关闭，是主 Agent 决定带着放行的，不会自动合并，请你确认是否合并。\n\n**主 Agent 的意见**\n${reason}\n\n${folded}\n\n汇报\n\n**评审**：评审要求修改（REQUEST_CHANGES）`);
  assert.ok(released.summary.indexOf('主 Agent 的意见') < released.summary.indexOf('汇报'), '主 Agent 的意见置顶，在改动汇报之前');
  assert.doesNotMatch(released.summary, /^[ \t]+<\/?details/m, '折叠块 0 缩进');
  assert.doesNotMatch(released.summary, /用户/, '放行署名主 Agent，绝不写成用户');
  assert.ok(f.calls().filter(c => c.args[1] === 'edit').at(-1).body.startsWith(released.summary), 'PR 正文同样写明');
  // 意见保留段落、换行与编号；理由里没闭合的围栏补上闭合，免得吞掉后面的折叠块与评审意见块，评审意见里的字面 </details> 不提前闭合外层。
  const multi = '先说结论：可以放行。\n\n1. 只在少见路径\n2. 已记 issue\n```sh\nrm -rf x';
  writeFileSync(join(f.env.CODA_ARTIFACTS, 'simple.json'), JSON.stringify({ ...f.state(), review: { line: '评审要求修改', report: '必须修。</details> 后面还有 <details>' }, reviewOverride: { by: 'agent', head: f.state().head, reworks: 3, reason: multi, openFindings: f.state().reviewOverride.openFindings } }));
  const fenced = f.run('pr', { DEVICES: 'false' });
  assert.ok(fenced.summary.includes(`**主 Agent 的意见**\n${multi}\n\`\`\`\n\n${folded}`), fenced.summary);
  const body = f.calls().filter(c => c.args[1] === 'edit').at(-1).body;
  assert.equal(body.match(/<\/details>/g).length, 2, '未关闭的必须修一块、评审意见一块，评审意见里的字面标签已转义');
  assert.ok(body.endsWith('必须修。&lt;/details> 后面还有 &lt;details>\n\n</details>'), body);
  // 新提交：旧版本的放行与评审结论作废，照常复评；返工次数不清。
  f.commit('one', '合并前检查没过后修的'); f.run('push');
  const now = f.state();
  assert.deepEqual([now.reviewed, now.reviewOverride, now.review, now.reworks], [false, undefined, undefined, 3]);
  const next = f.run('pr', { DEVICES: 'false' });
  assert.deepEqual([next.review, next.overridden, next.summary], ['true', 'false', '汇报']);
  // 放行只认绑定的那一版：状态里留着旧版本的放行（如重放）也不写进新版本的批准卡。
  writeFileSync(join(f.env.CODA_ARTIFACTS, 'simple.json'), JSON.stringify({ ...f.state(), reviewOverride: { by: 'agent', head, reworks: 3, reason, openFindings: [] } }));
  assert.equal(f.run('pr', { DEVICES: 'false' }).overridden, 'false');
});

test('准备分支：给了就用给的；没给就从目标分支的最新提交开 agent/simple-<运行>，再走同一遍时沿用', t => {
  const f = fixture(t);
  assert.deepEqual(f.run('lane'), { branch: 'agent/work', made: 'false' });
  assert.equal(f.git('branch', '--list', 'agent/*'), '', '给了分支时不替主 Agent 开');
  assert.equal(f.calls().length, 0);

  const made = f.run('lane', { BRANCH: '' });
  assert.deepEqual(made, { branch: 'agent/simple-run-1', made: 'true', base: 'main', repo: realpathSync(f.work) });
  assert.equal(f.git('rev-parse', 'agent/simple-run-1'), f.git('rev-parse', 'origin/main'));
  assert.deepEqual(f.calls(), [], '默认分支问 Git，不问 gh');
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
  assert.deepEqual(f.run('merge', { METHOD: 'squash' }), { route: 'merged', commit: 'f'.repeat(40), branch: 'main', repo: 'github.com/acme/app' });
  const merged = f.calls().find(c => c.args[1] === 'merge');
  assert.deepEqual(merged.args, ['pr', 'merge', 'https://github.com/acme/app/pull/7', '--repo', 'github.com/acme/app', '--squash', '--match-head-commit', head, '--delete-branch']);
  const conflict = f.run('merge', { MERGE_EXIT: '1', GH_STATE: 'OPEN', GH_MERGEABLE: 'CONFLICTING' });
  assert.equal(conflict.route, 'conflict');
  assert.match(f.run('problem').text, /与目标分支 main 有冲突[\s\S]*合入分支 agent\/work/);
  f.run('merge', { MERGE_EXIT: '1', GH_STATE: 'OPEN', GH_MERGEABLE: 'MERGEABLE' }, 1);
});

test('合并后交给 fast-forward-repo 的是 PR 真实的目标分支（不写死 main）、合并提交与 host/owner/name；已合并重入也一样', t => {
  const f = fixture(t);
  f.git('push', '-q', 'origin', 'main:refs/heads/release');
  f.git('switch', '-q', '-c', 'agent/work'); f.commit('one', '改动');
  f.run('push', { BASE: 'release', REPORT: JSON.stringify({ note: '汇报' }) }); f.run('pr', { DEVICES: 'false' });
  assert.equal(f.state().base, 'release');
  const expected = { route: 'merged', commit: '9'.repeat(40), branch: 'release', repo: 'github.com/acme/app' };
  assert.deepEqual(f.run('merge', { METHOD: 'squash', GH_MERGE_OID: '9'.repeat(40) }), expected);
  assert.deepEqual(f.run('merge', { METHOD: 'squash', GH_STATE: 'MERGED', GH_MERGE_OID: '9'.repeat(40) }), expected, '已合并重入');
  assert.equal(f.calls().filter(c => c.args[1] === 'merge').length, 1);
});

test('简易开发与反思开发：确认合并后接 fast-forward-repo（协议 6.53.0 校验通过），本机同步跳过、失败或出错都照常走完合并后的流程并写进 localSync', async () => {
  for (const name of ['simple', 'develop-reflect']) {
    const xml = readFileSync(new URL(`../../../plugins/review/.coda/workflows/${name}.bpmn`, import.meta.url), 'utf8');
    const { nodes, elements } = await checkLocalSync(xml, name, { from: 'merged', next: name === 'simple' ? 'merged-down' : 'after-merged' });
    // 冲突不同步；同步后（含 skipped、failed）没勾合并后流程就到 done-none，照样交出 PR 与合并提交。
    const route = (id, context) => {
      const flows = elements.filter(e => e.sourceRef === nodes[id]);
      return (flows.find(e => e.conditionExpression && evaluate(e.conditionExpression.body.slice(1), context).value) ?? nodes[id].default).targetRef.id;
    };
    assert.equal(route('merged', { merge: { route: 'conflict' } }), name === 'simple' ? 'gate-down' : 'problem', name);
    assert.equal(route('merged', { merge: { route: 'merged' } }), 'sync-local', name);
    for (const result of ['skipped', 'failed']) assert.equal(route('after-merged', { 'sync-local': { result }, approval: { only: '[]' } }), 'done-none', `${name} ${result}`);
  }
});

test('简易开发的流程定义：开启时什么都不必选，第一张任务不叫醒主 Agent，修改后复评，不论第几轮都交回主 Agent 原卡（没有三轮用户卡），带问题放行必须附言', async () => {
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
  for (const [id, choices] of [['report', [['done', 'required']]], ['answer', [['fixed', undefined], ['kept', 'required'], ['stop', undefined]]],
    ['device', [['yes', undefined], ['no', undefined]]], ['approve', [['merge', undefined], ['stop', undefined]]], ['preview', [['installed', undefined], ['changed', 'required']]]])
    assert.deepEqual(values(nodes[id]).map(v => [v.id, v.note]), choices, id);
  assert.deepEqual(values(nodes.answer).map(v => v.name), ['已修改', '不改，带问题放行', '暂不合并']);
  assert.equal(values(nodes.answer)[0].primary, true);
  for (const id of ['device', 'approve']) assert.equal(nodes[id].assignee, 'user');
  // 中途打扰用户的「评审三轮没过」与它的分支都没有了。
  for (const id of ['stuck', 'stuck-choice', 'again', 'kept-record', 'review-stuck', 'stuck-kept', 'again-answer']) assert.equal(nodes[id], undefined, id);
  assert.doesNotMatch(workflow, /三轮没过|次数清零|BY"/);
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
    assert.equal(route('after-pr', { inputs: { devices: true, delivery: '' }, pr: { review, device } }), target);
  for (const [value, target] of [['answer', 'answer'], ['passed', 'pr']]) assert.equal(route('verdict', { 'reviewed-record': { route: value } }), target);
  assert.equal(nodes['after-review'], undefined, '通过后经「开 PR 或更新」写上这一轮的结论，再由那里的门去验收或合并前检查');
  assert.deepEqual(values(nodes['reviewed-record']).map(v => v.name), ['REVIEW', 'route', 'reworks', 'notice']);
  // 超三轮的提醒放在原卡最上面，没有提醒时不留空行；理由为空交回的原因放在卡末。
  const doc = nodes.answer.documentation[0].text, head = /^\{\{(if reviewed-record\.notice[^}]*)\}\}/.exec(doc)[1];
  assert.match(doc, /放行理由会直接置顶展示给用户看卡拍板，请用简明人话先给结论，再说明不修的原因与风险边界。/);
  assert.equal(evaluate(head, { 'reviewed-record': { notice: '' } }).value, '');
  assert.equal(evaluate(head, { 'reviewed-record': { notice: null } }).value, '');
  assert.equal(evaluate(head, { 'reviewed-record': { notice: '⚠ 已超三轮' } }).value, '⚠ 已超三轮\n\n');
  assert.match(doc, /已返工 \{\{reviewed-record\.reworks\}\} 轮/);
  assert.match(doc, /不改，带问题放行」，备注必填[\s\S]*次要问题可按需自行记录 issue[\s\S]*由用户最终确认[\s\S]*暂不合并/);
  const tail = /\{\{(if answer-record\.feedback[^}]*)\}\}$/.exec(doc)[1];
  assert.deepEqual([evaluate(tail, { 'answer-record': null }).value, evaluate(tail, { 'answer-record': { feedback: '' } }).value, evaluate(tail, { 'answer-record': { feedback: '要写理由' } }).value], ['', '', '\n要写理由']);
  assert.equal(params('review').BLOCKING, undefined, '没有阻塞级别');
  // 交付前两次完整评审，第 3 次起也拿上次的评审。
  const last = (delivery, review) => evaluate(params('review').LAST.slice(1), { inputs: { delivery }, review }).value;
  assert.equal(last('deliver-1', null), null);
  const first = { count: '1', open: '[]' }, second = { count: '2', head: 'h', open: '[{"id":"x"}]' };
  assert.deepEqual(last('', first), first);
  assert.deepEqual(last('deliver-1', first), { count: '1' });
  assert.deepEqual(last('deliver-1', second), second);
  // 处理评审意见：暂不合并直接结束；其余经「记下处理评审意见」：理由为空回原卡，放行回「开 PR 或更新」（不再评审），已修改去推送。
  assert.equal(route('answer-how', { answer: { chose: { stop: true } } }), 'stop-down');
  for (const chose of [{ kept: true }, { fixed: true }]) assert.equal(route('answer-how', { answer: { chose } }), 'answer-record');
  assert.equal(params('answer-record').ANSWER, '=answer');
  for (const [value, target] of [['answer', 'answer'], ['pr', 'pr'], ['push', 'rework-down']]) assert.equal(route('answer-route', { 'answer-record': { route: value } }), target, value);
  // 批准卡的状态：带问题放行的版本写明，等用户确认。
  assert.equal(evaluate(nodes.approve.status.slice(1), { pr: { overridden: true } }).value, '评审要求修改（主 Agent 带问题放行）：等你确认合并');
  assert.equal(evaluate(nodes.approve.status.slice(1), { pr: { overridden: false } }).value, '检查通过：等你批准合并');
  for (const [value, target] of [['push', 'push'], ['fix', 'problem'], ['premerge', 'premerge']]) assert.equal(route('after-acceptance', { acceptance: { route: value } }), target);
  for (const [chose, target] of [[{ changed: true }, 'accepted'], [{ changed: false }, 'acceptance-prepare']]) assert.equal(route('after-preview', { preview: { chose } }), target);
  for (const [passed, delivery, target] of [[false, '', 'github-feedback'], [true, '', 'joiners'], [false, 'deliver-1', 'github-feedback'], [true, 'deliver-1', 'ready']])
    assert.equal(route('github-how', { 'github-checks': { passed }, inputs: { delivery }, github: { event: {} } }), target);
  for (const [value, target] of [['conflict', 'gate-down'], ['merged', 'sync-local']]) assert.equal(route('merged', { merge: { route: value } }), target);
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
  assert.equal(route('approved', { approve: { chose: { stop: true } } }), 'stop-down');
  assert.equal(route('approved', { approve: { chose: { stop: false } } }), 'approval');
  // 所有要主 Agent 修改的都先读出要改的地方，再进「修改后答复」，从推送重走。
  assert.deepEqual(elements.filter(e => e.targetRef?.id === 'fix').map(e => e.sourceRef.id), ['problem']);
  assert.deepEqual(elements.filter(e => e.targetRef?.id === 'problem').map(e => e.sourceRef.id).sort(), ['acknowledged-route', 'after-acceptance', 'after-pr', 'checks-feedback', 'gate-down', 'pushed', 'ready-gate', 'revise-record']);
  assert.equal(nodes['fix-push'].targetRef.id, 'rework-down');
  assert.equal(nodes['rework-push'].targetRef.id, 'push');
  assert.deepEqual(params('review').REVIEWER, '=inputs.reviewer');
  assert.deepEqual(Object.keys(params('checks')), ['hook', 'commit', 'inputs']);
  assert.deepEqual([params('checks').hook, params('checks').commit], ['check', '=push.head']);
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
const listed = extra => ({ headRefName: 'simple/run-1', baseRefName: 'main', isCrossRepository: false, url: PR, number: 7, ...extra });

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
  assert.deepEqual(made[0].args.slice(0, 9), ['pr', 'list', '--head', 'simple/run-1', '--base', 'main', '--state', 'open', '--json']);
  assert.equal(made[0].args[9], 'headRefName,baseRefName,isCrossRepository,url,number');
  assert.ok(made.every(c => c.thread === undefined));
  // 上次建出来的 PR 没来得及落盘：下次按 head 和目标分支找到它，只更新正文，不建第二个。
  const g = fixture(t);
  g.git('switch', '-q', '-c', 'agent/work'); g.commit('one', '改动');
  g.run('push', { ...env, REPORT });
  // fork 里同名分支的 PR 是别人的，不沿用。
  const forked = listed({ isCrossRepository: true, url: 'https://github.com/acme/app/pull/2' });
  assert.equal(g.run('pr', { ...env, DEVICES: 'false', GH_LIST: JSON.stringify([forked, listed()]) }).url, PR);
  assert.deepEqual(g.calls().filter(c => c.args[0] === 'pr').map(c => c.args[1]), ['list', 'edit']);
  assert.equal(g.state().pr, PR);
});

test('交付：带问题放行的版本把放行记录交给交付，理由里没闭合的围栏补上闭合，没有则原样', t => {
  const f = fixture(t), { head, env } = gated(f);
  const override = reason => { writeFileSync(join(f.env.CODA_ARTIFACTS, 'simple.json'), JSON.stringify({ ...f.state(), reviewOverride: { by: 'agent', head, reworks: 2, reason, openFindings: [{ id: 'abc-1', level: 'must', title: '漏了空值' }] } })); return JSON.parse(f.run('ready', READY(env)).memberReady).reviewOverride; };
  assert.deepEqual(override('只在少见路径\n1. 已记 issue'), { by: 'agent', reworks: 2, reason: '只在少见路径\n1. 已记 issue', openFindings: [{ id: 'abc-1', level: 'must', title: '漏了空值' }] });
  assert.equal(override('结论\n```js\nfoo()').reason, '结论\n```js\nfoo()\n```');
});

test('memberReady 的 reviewPass：交出的提交上评审通过才有；没评、「不改，带问题放行」、评的是别的提交、推了新提交、还有未关闭的必须修都没有', t => {
  const f = fixture(t), { head, env } = gated(f);
  const pass = () => JSON.parse(f.run('ready', READY(env)).memberReady).reviewPass;
  const review = (decision, at, open = []) => f.run('reviewed', { REVIEW: JSON.stringify({ decision, head: at, line: '评审', report: '原文', open: JSON.stringify(open) }) });
  for (const decision of ['APPROVE', 'COMMENT']) { review(decision, head); assert.deepEqual(pass(), { head, kind: 'simple' }, decision); }
  assert.deepEqual([f.state().review.decision, f.state().review.head], ['COMMENT', head]);
  review('APPROVE', 'a'.repeat(40)); assert.equal(pass(), undefined, '评的不是交出的提交');
  review('COMMENT', head, [{ id: 'abc-1', level: 'must', title: '上一轮带过来的' }]); assert.equal(pass(), undefined, '还有未关闭的必须修');
  // 要求修改后放行：记录也是 reviewed: true，但不是评审通过。
  review('REQUEST_CHANGES', head, [{ id: 'abc-1', level: 'must', title: '漏了空值' }]);
  assert.equal(f.run('answered', { ANSWER: JSON.stringify({ choice: 'kept', note: '只影响少见路径' }) }).route, 'pr');
  assert.equal(f.state().reviewed, true);
  assert.equal(pass(), undefined, '带问题放行');
  review('REQUEST_CHANGES', head); f.run('answered', { ANSWER: JSON.stringify({ choice: 'kept', note: '只影响少见路径' }) });
  assert.equal(pass(), undefined, '没列出条目也只认评审结论');
  // 评完又推了提交：记录清掉，重新评审通过才又有。
  review('APPROVE', head);
  const second = f.commit('two', '又改了');
  f.run('push', env); f.run('pr', { ...env, DEVICES: 'false' });
  assert.equal(f.state().review, undefined);
  assert.equal(pass(), undefined, '新提交还没评');
  review('APPROVE', second); assert.deepEqual(pass(), { head: second, kind: 'simple' });
});

test('memberReady 的 ownerDecisions：汇各项目检查报出的行，先 check 后 premerge；没有这个键的检查不参与，说不清的记进 unknown、步骤照常成功', t => {
  const f = fixture(t), { head, env } = gated(f);
  const passed = ownerDecisions => ({ state: 'succeeded', commit: head, outputs: ownerDecisions === undefined ? {} : { ownerDecisions } });
  // checks、premerge：按运行 ID 写的运行记录，undefined 是读不到。
  const hand = (checks, premerge = {}) => {
    const runs = group => Object.keys(group).map(runId => ({ workflow: `wf-${runId}`, runId, state: 'succeeded' }));
    const out = f.run('ready', READY(env, { CHECK_RUNS: JSON.stringify(runs(checks)), PREMERGE_RUNS: JSON.stringify(runs(premerge)),
      CODA_RUNS: JSON.stringify({ ...RUNS, ...checks, ...premerge }) }));
    assert.equal(out.route, 'ready');
    const { ownerDecisions } = JSON.parse(out.memberReady);
    assert.equal(ownerDecisions.head, head);
    return ownerDecisions;
  };
  const none = { head, items: [], unknown: [] };
  assert.deepEqual(hand({}), none, '没有检查');
  assert.deepEqual(hand({ c1: passed('[]') }), none);
  assert.deepEqual(hand({ c1: passed(undefined) }, { p1: { state: 'succeeded', commit: head } }), none, '没有这个键、没有任何结束输出：跳过');
  assert.deepEqual(hand({ c1: passed('["改了登录权限","删了一张表"]') }, { p1: passed('["改了发布脚本"]') }).items, ['改了登录权限', '删了一张表', '改了发布脚本']);
  const doubt = (record, why) => {
    const { items, unknown } = hand({ c1: record }, { p1: passed('["照收"]') });
    assert.deepEqual(items, ['照收'], why);
    assert.equal(unknown.length, 1, why);
    assert.match(unknown[0], new RegExp(`^检查 wf-c1（运行 c1）：.*${why}`));
  };
  doubt(undefined, '读不到运行记录');
  doubt({ ...passed('["a"]'), state: 'failed' }, '没有成功结束（failed）');
  doubt({ ...passed('["a"]'), commit: 'a'.repeat(40) }, '不是本次交付的提交');
  for (const [value, why] of [['不是 JSON', '不是合法 JSON'], ['{"a":1}', '不是数组'], ['["a","b\\nc"]', '第 2 项'], [JSON.stringify(['字'.repeat(201)]), '第 1 项'],
    ['[""]', '第 1 项'], ['[1]', '第 1 项'], [JSON.stringify(Array(21).fill('a')), '超过 20 项'],
    [['[]'], '不是字符串'], [1, '不是字符串'], [{}, '不是字符串'], [null, '不是字符串'], [false, '不是字符串']]) doubt(passed(value), why);
  // 恰好到上限的照收。
  assert.deepEqual(hand({ c1: passed(JSON.stringify(['字'.repeat(200), ...Array(19).fill('a')])) }), { head, items: ['字'.repeat(200), ...Array(19).fill('a')], unknown: [] });
  // 合计超过 20 行、说不清超过 5 条：并成最后一行。
  const lines = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
  assert.deepEqual(hand({ c1: passed(JSON.stringify(lines('甲', 20))) }, { p1: passed(JSON.stringify(lines('乙', 5))) }).items, [...lines('甲', 19), '另有 6 项，见各检查的报告']);
  const many = hand(Object.fromEntries(lines('m', 7).map(id => [id, undefined]))).unknown;
  assert.deepEqual([many.length, many.at(-1)], [5, '另有 3 个检查说不清，见各检查的运行']);
});

test('交付的门禁前记下目标分支与提交，门禁后版本没变才交出 memberReady，PR 没有别的运行跟着；它不合并', t => {
  const f = fixture(t), { head, env, base } = gated(f);
  assert.deepEqual(f.state().gate, { baseRefName: 'main', baseRefOid: base, headRefOid: head });
  const checkRuns = [{ workflow: 'check', runId: 'c1', state: 'completed' }], premergeRuns = [{ workflow: 'premerge', runId: 'p1', state: 'completed' }];
  const passed = { state: 'succeeded', commit: head };
  const ready = f.run('ready', READY(env, { METHOD: 'rebase', CHECK_RUNS: JSON.stringify(checkRuns), PREMERGE_RUNS: JSON.stringify(premergeRuns),
    CODA_RUNS: JSON.stringify({ ...RUNS, c1: passed, p1: passed }) }));
  assert.equal(ready.route, 'ready');
  const expected = { v: 1, delivery: DELIVERY, source: 'simple', runId: 'run-1', attempt: 1, projectId: 'p1', repo: 'github.com/acme/app', pr: { number: 7, url: PR },
    base: 'main', checkedBase: base, head, method: 'rebase', checks: { checkRuns, premergeRuns, githubHead: head }, ownerDecisions: { head, items: [], unknown: [] } };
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
    f.run('answered', { ANSWER: JSON.stringify({ choice: 'kept', note: '不改' }) });
    const out = f.run('ready', READY(env, extra));
    assert.deepEqual(out.route, 'drift');
    assert.equal(out.memberReady, undefined);
    const now = f.state();
    assert.deepEqual([now.reviewed, now.reworks, now.head, now.deviceHead, now.review, now.reviewOverride, now.gate, now.ready], [false, 0, '', '', undefined, undefined, undefined, undefined]);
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
  // 还开着且仍是交出的版本（目标分支名、head 都没变）：说明还没合并，回到待交付，成员状态不动。
  const open = f.run('acknowledged', { ...env, GH_STATE: 'OPEN', GH_HEAD: again.head });
  assert.deepEqual(open, { route: 'retry', feedback: `PR ${PR} 还没合并（OPEN）：等交付统一合并后再选「确认已合并」。` });
  assert.equal(readFileSync(join(f.env.CODA_ARTIFACTS, 'simple.json'), 'utf8'), delivered, '待交付的状态不动');
  // 还开着、只是目标分支前进了（门禁后合入了别的 PR）：同样回到待交付，不作废门禁。
  assert.deepEqual(f.run('acknowledged', { ...env, GH_STATE: 'OPEN', GH_HEAD: again.head, GH_BASE_OID: '1'.repeat(40) }), open);
  assert.equal(readFileSync(join(f.env.CODA_ARTIFACTS, 'simple.json'), 'utf8'), delivered, '目标分支前进不作废门禁');
  // 已关闭、开着但 head 或目标分支名变了、合并的不是交出的那个：作废这一版的门禁与评审，写明原因交回修改。
  const revised = [[{ GH_STATE: 'CLOSED' }, /没有合并（CLOSED）/],
    [{ GH_STATE: 'OPEN', GH_HEAD: head, GH_BASE_OID: '1'.repeat(40) }, new RegExp(`还开着.*提交 ${head}`)], [{ GH_STATE: 'OPEN', GH_HEAD: again.head, GH_BASE: 'release' }, /还开着.*目标分支 release/],
    [{ GH_HEAD: head }, new RegExp(`已合并，但与要合并的不符.*提交 ${head}`)],
    [{ GH_BASE: 'release' }, /目标分支 release/], [{ GH_URL: 'https://github.com/acme/other/pull/7' }, /仓库 https:\/\/github\.com\/acme\/other\/pull\/7/],
    [{ GH_URL: 'https://ghe.example.org/acme/app/pull/7' }, /仓库 https:\/\/ghe\.example\.org/], [{ GH_NUMBER: '8' }, /编号 8/], [{ GH_MERGE_OID: '' }, /没有合并提交/]];
  for (const [extra, said] of revised) {
    restore();
    assert.deepEqual(f.run('acknowledged', { ...merged, ...env, ...extra }).route, 'revise', JSON.stringify(extra));
    const now = f.state();
    assert.deepEqual([now.reviewed, now.reworks, now.head, now.deviceHead, now.review, now.gate, now.ready], [false, 0, '', '', undefined, undefined, undefined], JSON.stringify(extra));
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
  assert.deepEqual(f.run('merge', { METHOD: 'squash', GH_STATE: 'MERGED' }), { route: 'merged', commit: 'f'.repeat(40), branch: 'main', repo: 'github.com/acme/app' });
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

test('交付里评审与带问题放行属于推送时的版本：H1 过审后合并前检查没过，推 H2 要整个重新评审，不带 H1 的结论；放行的版本 memberReady 附 reviewOverride；返工次数不清零', t => {
  const f = fixture(t), { head: h1, env } = gated(f);
  assert.deepEqual([f.state().reviewed, f.state().reworks, f.state().review.line], [true, 0, '评审通过（COMMENT）']);
  assert.equal(JSON.parse(f.run('ready', READY(env)).memberReady).reviewOverride, undefined, '评审通过的版本不带放行记录');
  f.run('failed', { STEP: '合并前检查' });
  const h2 = f.commit('two', '修好合并前检查');
  assert.equal(f.run('push', env).head, h2);
  const pushed = f.state();
  assert.deepEqual([pushed.reviewed, pushed.reworks, pushed.review, pushed.reviewOverride, pushed.gate.headRefOid], [false, 0, undefined, undefined, h2]);
  const opened = f.run('pr', { ...env, DEVICES: 'false' });
  assert.equal(f.run('pr', { ...env, DEVICES: 'true' }).device, 'false', '交付成员不验收');
  assert.equal(opened.review, 'true', 'H2 要评审，不是只重跑检查');
  assert.equal(opened.summary, '汇报', 'H1 的评审结论不写在 H2 的 PR 上');
  // 带问题放行也一样：H2 上放行，memberReady 附上放行记录（v1 其余字段不变）；GitHub 检查没过后推 H3，H3 重新评审，旧放行作废。
  f.run('reviewed', { REVIEW: CHANGES });
  f.run('answered', { ANSWER: JSON.stringify({ choice: 'kept', note: '上游已挡住' }) });
  assert.deepEqual([f.run('pr', { ...env, DEVICES: 'false' }).review, f.state().reviewOverride.head], ['false', h2]);
  const released = JSON.parse(f.run('ready', READY(env)).memberReady);
  assert.deepEqual(released.reviewOverride, { by: 'agent', reworks: 0, reason: '上游已挡住',
    openFindings: [{ id: 'abc-1', level: 'must', title: '漏了空值', location: 'a.js:3', detail: '空值时崩溃' }] });
  assert.deepEqual([released.v, released.head, released.source, released.attempt], [1, h2, 'simple', 2]);
  assert.deepEqual(Object.keys(released), ['v', 'delivery', 'source', 'runId', 'attempt', 'projectId', 'repo', 'pr', 'base', 'checkedBase', 'head', 'method', 'checks', 'ownerDecisions', 'reviewOverride']);
  const h3 = f.commit('three', '修好 GitHub 检查');
  f.run('push', env);
  assert.deepEqual([f.state().reviewed, f.state().reviewOverride, f.state().reworks], [false, undefined, 0]);
  assert.equal(f.run('pr', { ...env, DEVICES: 'false' }).review, 'true');
  // 评审要求修改、主 Agent 改了再推：算一轮返工，交付的新版本整个重评，次数接着数、不清零。
  f.run('reviewed', { REVIEW: CHANGES });
  f.run('answered', { ANSWER: JSON.stringify({ choice: 'fixed', note: '按意见改' }) });
  f.commit('four', '按意见改');
  f.run('push', env);
  assert.deepEqual([f.state().reviewed, f.state().reworks], [false, 1]);
  // 交付退回修改、版本作废（renew）也不清零。
  f.run('revise', { REVISE: JSON.stringify({ choice: 'revise', note: '再补测试' }) });
  assert.equal(f.state().reworks, 1);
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
      assert.deepEqual([now.reviewed, now.review, now.reviewOverride, now.gate, now.ready, now.head, now.reworks], [false, undefined, undefined, undefined, undefined, '', 0]);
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

// gh 从环境里读到的默认仓库：同一个远端后给的盖掉先给的（仓库配置在前，环境在后）；远端名同 gh 只读到第一个点，`origin.mirror` 也算 origin。
const defaults = call => Object.fromEntries(call.resolved.split('\n').filter(Boolean).map(line => /^remote\.([^.]+)\..*?gh-resolved (.*)$/.exec(line).slice(1)));

test('PR 开在 origin 上：origin 写成 SSH、SSH 别名还是 HTTPS 都交给 gh 认主机；另有 upstream 且 set-default 选过它、有远端叫 origin.mirror、环境里还有 GH_REPO、指向别的主机的 GH_HOST 时也仍是 origin；仓库配置和 Git 已有的环境配置不动', t => {
  const forms = ['git@ghe.example.com:acme/app.git', 'git@ghe-work:acme/app.git', 'https://ghe.example.com/acme/app.git'];
  const cases = [...forms.map(origin => ({ origin, pinned: { origin: 'base' } })),
    ...forms.map(origin => ({ origin, chosen: 'upstream', pinned: { origin: 'base', upstream: '' } })),
    // set-default 在只有 origin 的克隆里选过父仓库。
    { origin: forms[1], chosen: 'origin', value: 'up/app', pinned: { origin: 'base' } },
    { origin: 'https://github.com/acme/app.git', pinned: { origin: 'base' } }];
  for (const { origin, chosen, value = 'base', pinned } of cases) {
    const g = fixture(t), label = `${origin} ${chosen ?? ''}`;
    // 地址原样记在仓库里，实际的抓取和推送改到临时仓库。
    g.git('config', `url.${g.origin}.insteadOf`, origin); g.git('remote', 'set-url', 'origin', origin);
    if (pinned.upstream !== undefined) for (const name of ['upstream', 'origin.mirror']) g.git('remote', 'add', name, 'https://github.com/up/app.git');
    if (chosen) g.git('config', `remote.${chosen}.gh-resolved`, value);
    g.git('switch', '-q', '-c', 'agent/work'); g.commit('one', '改动');
    g.run('push', { REPORT });
    const config = g.git('config', '--local', '--list');
    g.run('pr', { DEVICES: 'false', GH_REPO: 'up/app', GH_HOST: 'ghe.example.com' });
    const made = g.calls().filter(c => c.args[0] === 'pr');
    assert.deepEqual(made.map(c => c.args[1]), ['list', 'create'], label);
    for (const call of made) {
      assert.ok(!call.args.includes('-R') && !call.args.includes('--repo'), label);
      assert.deepEqual(defaults(call), pinned, label);
      assert.equal(call.ghRepo, undefined, label);
      assert.equal(call.ghHost, undefined, label);
      assert.deepEqual(call.config.slice(0, 2), ['commit.gpgsign=false', 'core.hooksPath=/dev/null'], label);
    }
    assert.equal(g.git('config', '--local', '--list'), config, label);
  }
});

test('没填目标分支时用 origin 的默认分支，不理会 gh 答的；origin 的 HEAD 没指向分支时说读不到，什么也不推不开', t => {
  const f = fixture(t);
  f.git('push', '-q', 'origin', 'main:refs/heads/trunk'); f.git('--git-dir', f.origin, 'symbolic-ref', 'HEAD', 'refs/heads/trunk');
  assert.equal(f.run('lane', { BRANCH: '' }).base, 'trunk');
  assert.deepEqual(f.calls(), []);
  const g = fixture(t);
  g.git('--git-dir', g.origin, 'update-ref', '--no-deref', 'HEAD', g.git('rev-parse', 'main'));
  g.git('switch', '-q', '-c', 'agent/work'); g.commit('one', '改动');
  for (const [action, extra] of [['lane', { BRANCH: '' }], ['push', { REPORT }]]) {
    g.run(action, extra, 1);
    assert.match(g.said(), /读不到仓库默认分支/);
  }
  assert.equal(g.remote('refs/heads/simple/run-1'), '');
  assert.deepEqual(g.calls(), []);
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
  assert.deepEqual(f.run('merge', { GH_STATE: 'MERGED' }), { route: 'merged', commit: 'f'.repeat(40), branch: 'main', repo: 'github.com/acme/app' });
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
  const others = [listed({ isCrossRepository: true, url: 'https://github.com/acme/app/pull/2', number: 2 }),
    listed({ headRefName: 'simple/run-10', url: 'https://github.com/acme/app/pull/6', number: 6 }), listed({ baseRefName: 'release', url: 'https://github.com/acme/app/pull/8', number: 8 })];
  assert.equal(f.run('pr', { ...env, DEVICES: 'false', GH_LIST: JSON.stringify(others) }).url, PR, '建出来的，不是别人的');
  assert.deepEqual(f.calls().filter(c => c.args[0] === 'pr').map(c => c.args[1]), ['list', 'create']);
  // 同一个仓库、对得上的在里面：沿用它（别的不动）。
  const g = fixture(t);
  g.git('switch', '-q', '-c', 'agent/work'); g.commit('one', '改动');
  g.run('push', { ...env, REPORT });
  assert.equal(g.run('pr', { ...env, DEVICES: 'false', GH_LIST: JSON.stringify([...others, listed({ url: 'https://github.com/acme/app/pull/9', number: 9 })]) }).url, 'https://github.com/acme/app/pull/9');
  assert.deepEqual(g.calls().filter(c => c.args[0] === 'pr').map(c => c.args[1]), ['list', 'edit']);
  assert.equal(g.calls().find(c => c.args[1] === 'edit').args[2], 'https://github.com/acme/app/pull/9');
});

test('返工只在「已修改」之后推送出新提交时算一轮：推不上去、没有新提交再答复、重复答复都不多算', t => {
  const f = fixture(t);
  f.git('switch', '-q', '-c', 'agent/work'); f.commit('one', '改动');
  f.run('push', { REPORT: JSON.stringify({ note: '汇报' }) }); f.run('pr', { DEVICES: 'false' });
  f.run('reviewed', { REVIEW: CHANGES });
  const head = f.state().head;
  f.run('answered', { ANSWER: JSON.stringify({ choice: 'fixed', note: '改了' }) });
  assert.deepEqual([f.state().reworks, f.state().pendingRework], [0, head]);
  // 没有新提交就答复：交回「修改后答复」，不算。
  assert.equal(f.run('push').route, 'fix');
  assert.deepEqual([f.state().reworks, f.state().pendingRework], [0, head]);
  f.run('answered', { ANSWER: JSON.stringify({ choice: 'fixed', note: '又答了一次' }) });
  assert.equal(f.state().reworks, 0, '重复答复不算');
  // 推送出新提交：算一轮，清掉待算的记号；之后检查没过再改的推送不算。
  f.commit('one', '真的改了');
  assert.equal(f.run('push').route, 'checks');
  assert.deepEqual([f.state().reworks, f.state().pendingRework], [1, undefined]);
  f.commit('one', '检查没过后修的');
  f.run('push');
  assert.equal(f.state().reworks, 1);
});

test('简易开发的「开 PR 或更新」声明了 overridden 输出：按声明的输出过滤后，批准卡的状态照样认出带问题放行', async t => {
  const { root, problem } = await readWorkflow(workflow, 'simple'); assert.ok(!problem, problem);
  const nodes = Object.fromEntries(root.rootElements.find(e => e.$type === 'bpmn:Process').flowElements.map(e => [e.id, e]));
  const declared = new Set((nodes.pr.extensionElements?.values ?? []).filter(v => v.$type === 'coda:Output').map(v => v.name));
  assert.ok(declared.has('overridden'), '没声明的输出引擎不拷进流程变量');
  // 真跑一次「开 PR 或更新」，只留声明了的输出（引擎照此拷贝，"true"/"false" 转布尔），再渲染批准卡的状态。
  const f = fixture(t);
  f.git('switch', '-q', '-c', 'agent/work'); f.commit('one', '改动');
  f.run('push', { REPORT: JSON.stringify({ note: '汇报' }) }); f.run('pr', { DEVICES: 'false' });
  f.run('reviewed', { REVIEW: CHANGES });
  f.run('answered', { ANSWER: JSON.stringify({ choice: 'kept', note: '上游已挡住' }) });
  const typed = value => value === 'true' ? true : value === 'false' ? false : value;
  const outputs = Object.fromEntries(Object.entries(f.run('pr', { DEVICES: 'false' })).filter(([name]) => declared.has(name)).map(([k, v]) => [k, typed(v)]));
  assert.equal(outputs.overridden, true);
  assert.equal(evaluate(nodes.approve.status.slice(1), { pr: outputs }).value, '评审要求修改（主 Agent 带问题放行）：等你确认合并');
  // simple 的评审步骤只声明它用得到的输出：count 供下次评审用，返工另计。
  const reviewOutputs = (nodes.review.extensionElements?.values ?? []).filter(v => v.$type === 'coda:Output').map(v => v.name);
  assert.ok(reviewOutputs.includes('count'));
  for (const name of ['changesAt', 'reworks']) assert.ok(!reviewOutputs.includes(name), name);
});

test('简易开发、反思开发、PR 生命流程：可选的 contract 输入只在非空时作为 contract 交给 check 挂点', async () => {
  const flows = { simple: ['checks', 'push'], 'develop-reflect': ['checks', 'push'], 'pull-request': ['run-checks', 'github'] };
  for (const [name, [id]] of Object.entries(flows)) {
    const xml = readFileSync(new URL(`../../../plugins/review/.coda/workflows/${name}.bpmn`, import.meta.url), 'utf8');
    const { root, problem } = await readWorkflow(xml, name); assert.ok(!problem, problem);
    const process = root.rootElements.find(e => e.$type === 'bpmn:Process');
    const input = (process.extensionElements?.values ?? []).find(v => v.$type === 'coda:Input' && v.name === 'contract');
    assert.ok(input && input.default === '' && !input.required, `${name} 声明可选的 contract 输入`);
    const all = [];
    const walk = nodes => { for (const e of nodes ?? []) { all.push(e); walk(e.flowElements); } };
    walk(process.flowElements);
    const checks = all.find(e => e.id === id);
    const params = Object.fromEntries((checks.extensionElements?.values ?? []).map(v => [v.name, v.value]));
    assert.equal(params.hook, 'check', name);
    for (const [contract, expected] of [[undefined, {}], [null, {}], ['', {}], ['{"approved":{"skeleton":{}}}', { contract: '{"approved":{"skeleton":{}}}' }]]) {
      assert.deepEqual(evaluate(params.inputs.slice(1), { inputs: { contract } }).value, expected, `${name} ${contract}`);
    }
  }
});

test('交付只为主 Agent 在当前提交有效评审上明确放行的必须修出具额外凭据', t => {
  const f = fixture(t), { head, env } = gated(f);
  const handIn = (review, kind = 'agent') => {
    f.run('reviewed', { REVIEW: JSON.stringify({ ...JSON.parse(CHANGES), head, ...review }) });
    f.run('answered', { ANSWER: JSON.stringify({ choice: 'kept', note: '只影响旧布局', responder: { kind } }) });
    return JSON.parse(f.run('ready', READY(env)).memberReady);
  };
  const ready = handIn({});
  assert.deepEqual(ready.overrideReview, { head, kind: 'simple' });
  assert.equal(ready.reviewPass, undefined);
  assert.match(f.run('pr', env).summary, /预授权/);
  for (const review of [{ head: 'a'.repeat(40) }, { decision: 'INCOMPLETE' }, { open: [] }]) assert.equal(handIn(review).overrideReview, undefined);
  assert.equal(handIn({}, 'user').overrideReview, undefined);
});
