// 需求交付（plugins/composer/scripts/deliver.mjs）：脚本真跑，对着假的 coda（self run、pull-request-runs）、gh（pr view、pr merge、api）与 npm。
// 环境改动清单与勾选项直接用协议包的 environmentChangesProblem、optionsProblem（插件的运行时依赖）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { environmentChangesProblem, fieldsProblem, optionsProblem as protocolOptionsProblem } from '@coda-console/protocol/workflow';
import { DEMO_PROJECT, UNVERIFIED_REFUSAL } from '../../../plugins/composer/scripts/acceptance.mjs';
import { approvalPayload, cardOptions, currentApproval, digestOf, PR_QUERY, environmentChangesProblem as libEnvironmentChangesProblem, hookInputs, optionsProblem, readyOf, saveAtomic } from '../../../plugins/composer/scripts/deliver-lib.mjs';

const script = fileURLToPath(new URL('../../../plugins/composer/scripts/deliver.mjs', import.meta.url));
const RUN = '11111111-1111-4111-8111-111111111111';
const sha = seed => seed.repeat(40).slice(0, 40);
const DIGEST = seed => `sha256:${seed.repeat(64).slice(0, 64)}`;

// —— 环境改动清单的成员 ——
const member = (mount, over = {}) => ({ mount, repo: `github.com/acme/${mount}`, baseRef: 'main', frozenCommit: sha('f'), expectedBranch: 'work', mapping: 'unique',
  projectId: `p-${mount}`, candidates: [{ id: `p-${mount}`, name: mount }], worktree: 'present', branch: 'work', head: sha('1'), dirty: false, descendsFromFrozen: true,
  treeChanged: true, disposition: 'ready', reasons: [], ...over });
const unchanged = (mount, over = {}) => member(mount, { head: sha('f'), treeChanged: false, disposition: 'unchanged', ...over });
const snapshot = (...members) => ({ version: 1, checkoutId: 'checkout-1', entryProjectId: 'p-coda', members: [member('coda', { mapping: 'entry', head: sha('a') }), ...members] });

// —— 成员运行与它的 PR ——
function ready(id, { source = 'simple', project = 'p-coda', repo = 'github.com/acme/coda', number = 1, head = sha('a'), checkedBase = sha('b'), v = 1, attempt = 1 } = {}) {
  return { v, delivery: RUN, source, runId: id, attempt, projectId: project, repo, pr: { number, url: `https://${repo}/pull/${number}` }, base: 'main', checkedBase, head,
    lane: `lane/${id}`, method: source === 'develop' ? 'merge' : 'squash', checks: { checkRuns: [{ workflow: 'check' }], premergeRuns: [], githubHead: head } };
}
// 宿主开着人工任务时运行是 running：等答复的是 status.tasks 里开着的「待交付」（simple 是 deliver，develop 是 delivery），status.current 里也是它。
const record = (memberReady, finishedAt = '2026-01-01T00:00:00.000Z') => ({ id: memberReady.runId, local: true, project: memberReady.projectId, plugin: memberReady.source === 'simple' ? 'review' : 'composer',
  workflow: memberReady.source === 'simple' ? 'simple' : 'develop', state: 'running', spec: { inputs: { delivery: RUN } },
  status: { state: 'running', current: [{ node: memberReady.source === 'simple' ? 'deliver' : 'delivery' }], tasks: [{ step: memberReady.source === 'simple' ? 'deliver' : 'delivery', state: 'open' }], jobs: [{ job: 'ready', state: 'succeeded', finishedAt, outputs: { memberReady: JSON.stringify(memberReady) } }] } });
const prOf = r => ({ state: 'OPEN', number: r.pr.number, url: r.pr.url, baseRefName: r.base, baseRefOid: r.checkedBase, headRefOid: r.head, mergeCommit: null, mergeable: 'MERGEABLE' });
const joiner = (id, name, inputs) => ({ id, name, default: false, ...inputs ? { inputs } : {} });
const many = n => Array.from({ length: n }, (_, i) => joiner(`flow-${i}`, `流程 ${i}`, i === 0 ? [{ id: 'note', label: '说明' }] : undefined));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'composer-deliver-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), artifacts = join(root, 'artifacts');
  for (const path of [bin, artifacts]) mkdirSync(path);
  const files = { runs: {}, followers: {}, prs: {}, parents: {}, npm: {}, history: {}, actions: {} };
  const write = () => { for (const [name, value] of Object.entries(files)) writeFileSync(join(root, `${name}.json`), JSON.stringify(value)); };
  const read = name => JSON.parse(readFileSync(join(root, `${name}.json`), 'utf8'));
  const tool = (name, body) => { writeFileSync(join(bin, name), `#!${process.execPath}\nconst { readFileSync, writeFileSync, appendFileSync } = require('node:fs');\nconst { join } = require('node:path');\nconst root = process.env.FIXTURE, args = process.argv.slice(2);\nconst load = n => JSON.parse(readFileSync(join(root, n + '.json'), 'utf8'));\nappendFileSync(join(root, 'calls'), JSON.stringify([${JSON.stringify(name)}, ...args, process.env.CODA_THREAD_ID ? 'with-thread' : 'no-thread']) + '\\n');\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  tool('coda', String.raw`
const input = JSON.parse(args[2]);
if (args[1] === 'node-history') { if (input.run !== process.env.GITHUB_RUN_ID) process.exit(1); console.log(JSON.stringify({ instances: load('history')[input.node] ?? [] })); }
else if (args[1] === 'run') {
  if (input.run === 'unavailable') { console.error('宿主暂不可用（service_unavailable）'); process.exit(1); }
  console.log(JSON.stringify(load('runs')[input.run] ?? { found: false }));
}
else console.log(JSON.stringify({ runs: load('followers')[input.url] ?? [] }));`);
  // gh 替身严格核对调用：读 PR 只认那条 GraphQL 查询（参数逐个对上：owner、name 走 -f 原样字符串，number 走 -F 整数；GH_REPO 是这个仓库），pr view --json 只认真 gh 支持的字段，未知的报错。
  tool('gh', String.raw`
const prs = load('prs'), wrong = () => { console.error('gh 替身不认这个调用：' + JSON.stringify(args)); process.exit(2); };
const pick = (pr, keys) => Object.fromEntries(keys.map(key => [key, pr[key] ?? null]));
const FIELDS = 'additions assignees author autoMergeRequest baseRefName baseRefOid body changedFiles closed closedAt closingIssuesReferences comments commits createdAt deletions files fullDatabaseId headRefName headRefOid headRepository headRepositoryOwner id isCrossRepository isDraft labels latestReviews maintainerCanModify mergeCommit mergeStateStatus mergeable mergedAt mergedBy milestone number potentialMergeCommit projectCards projectItems reactionGroups reviewDecision reviewRequests reviews state statusCheckRollup title updatedAt url'.split(' ');
if (args[0] === 'api' && args[1] === 'graphql') {
  const [host, owner, name, number] = [args[3], args[7]?.slice(6), args[9]?.slice(5), args[11]?.slice(7)];
  const expected = ['api', 'graphql', '--hostname', host, '-f', 'query=' + process.env.PR_QUERY, '-f', 'owner=' + owner, '-f', 'name=' + name, '-F', 'number=' + number, '--jq', '.data.repository.pullRequest'];
  if (JSON.stringify(args) !== JSON.stringify(expected) || process.env.GH_REPO !== host + '/' + owner + '/' + name) wrong();
  if (require('node:fs').existsSync(join(root, 'view-down'))) { console.error('HTTP 502: Bad Gateway'); process.exit(1); }
  const pr = prs['https://' + host + '/' + owner + '/' + name + '/pull/' + number];
  if (!pr) { console.error('Could not resolve to a PullRequest'); process.exit(1); }
  console.log(JSON.stringify(pick(pr, ['state', 'number', 'url', 'baseRefName', 'baseRefOid', 'headRefOid', 'mergeCommit', 'mergeable', 'mergeQueueEntry', 'autoMergeRequest'])));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'view') {
  if (args.length !== 5 || args[3] !== '--json') wrong();
  const unknown = args[4].split(',').find(field => !FIELDS.includes(field));
  if (unknown) { console.error('Unknown JSON field: "' + unknown + '"'); process.exit(1); }
  console.log(JSON.stringify(pick(prs[args[2]], args[4].split(','))));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'merge') {
  const url = 'https://' + args[3] + '/pull/' + args[4], head = args[args.indexOf('--match-head-commit') + 1], pr = prs[url];
  if (process.env.GH_MERGE === 'fail' || pr.headRefOid !== head) { console.error('merge failed'); process.exit(1); }
  // queue：进了合并队列，PR 仍开着；queue-down 入队后 GitHub 暂时读不到。否则合并：合并提交落在 PR 核对时的目标分支提交上（squash、merge 的首父），测试另给的落点不覆盖。
  if (process.env.GH_MERGE?.startsWith('queue')) Object.assign(pr, { mergeQueueEntry: { id: 'mqe-1', state: 'QUEUED', position: 1 } });
  if (process.env.GH_MERGE === 'queue-down') writeFileSync(join(root, 'view-down'), '');
  if (!process.env.GH_MERGE?.startsWith('queue')) {
    const oid = ('m' + args[4]).repeat(40).slice(0, 40), parents = load('parents');
    Object.assign(pr, { state: 'MERGED', mergeCommit: { oid } });
    parents[oid] ??= pr.baseRefOid;
    writeFileSync(join(root, 'parents.json'), JSON.stringify(parents));
  }
  writeFileSync(join(root, 'prs.json'), JSON.stringify(prs));
  // queue-fail：入队已受理，但 gh 自己退出非零（如等待合并状态超时）。
  process.exit(process.env.GH_MERGE === 'queue-fail' ? 1 : 0);
}
// gh run view --json 只认真 gh 支持的字段（gh run view --help 的 JSON FIELDS），按请求的字段返回。
const RUN_FIELDS = 'attempt conclusion createdAt databaseId displayTitle event headBranch headSha jobs name number startedAt status updatedAt url workflowDatabaseId workflowName'.split(' ');
if (args[0] === 'run' && args[1] === 'view') {
  if (args.length !== 7 || args[3] !== '-R' || args[5] !== '--json') wrong();
  const unknown = args[6].split(',').find(field => !RUN_FIELDS.includes(field));
  if (unknown) { console.error('Unknown JSON field: "' + unknown + '"'); process.exit(1); }
  const found = load('actions')[args[2] + '@' + args[4]]; if (!found) process.exit(1); console.log(JSON.stringify(pick(found, args[6].split(',')))); process.exit(0);
}
if (args[0] === 'api') {
  if (args.length !== 6 || args[1] !== '--hostname' || !/^repos\/[^/]+\/[^/]+\/commits\/[0-9a-z]+$/.test(args[3]) || args[4] !== '--jq' || args[5] !== '.parents[0].sha') wrong();
  const parent = load('parents')[args[3].split('/').at(-1)]; if (!parent) process.exit(1); console.log(parent); process.exit(0);
}
process.exit(2);`);
  tool('npm', String.raw`
const found = load('npm')[args.slice(1).join(' ')];
if (!found) process.exit(1);
console.log(found);`);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE: root, CODA_ARTIFACTS: artifacts, RUNNER_TEMP: root, GITHUB_RUN_ID: RUN,
    GITHUB_OUTPUT: join(root, 'outputs'), CODA_THREAD_ID: 'thread-1', TITLE: '跨仓需求', PR_QUERY };
  writeFileSync(join(root, 'calls'), '');
  // 照流程定义接线：sign-record 的 MEMBER 来自 sign-next，hook-done 的 MEMBER、HOOK 来自 hook-next 最近一次的输出；
  // 记录验收意见的 CARD 来自 device-card，回收结果的 ATTEMPT 来自 lane-next。
  const carried = {};
  const wired = action => ({ 'sign-record': { MEMBER: carried['sign-next']?.member }, 'hook-done': { MEMBER: carried['hook-next']?.member, HOOK: carried['hook-next']?.hook },
    device: { CARD: carried['device-card']?.index }, 'lane-done': { ATTEMPT: carried['lane-next']?.attempt }, 'lane-error': { ATTEMPT: carried['lane-next']?.attempt } })[action] ?? {};
  const run = (action, extra = {}, expected = 0) => {
    write();
    writeFileSync(env.GITHUB_OUTPUT, '');
    const result = spawnSync(process.execPath, [script, action], { cwd: root, env: { ...env, ...wired(action), ...extra }, encoding: 'utf8' });
    assert.equal(result.status, expected, `${action}: ${result.stderr}`);
    Object.assign(files, { prs: read('prs'), parents: read('parents') });
    const outputs = Object.fromEntries([...readFileSync(env.GITHUB_OUTPUT, 'utf8').matchAll(/(\w+)<<([^\n]+)\n([\s\S]*?)\n\2\n/g)].map(([, key, , value]) => [key, value]));
    carried[action] = outputs;
    // 照流程定义接线：hook-next 要同步本机托管克隆（sync）时，fast-forward-repo 答 localSync（默认 up-to-date）、sync-done 记下后再回到 hook-next；
    // localSync 设为 null 时不代答，原样交给用例自己走 sync-local。
    if (action === 'hook-next' && outputs.route === 'sync' && localSync) {
      run('sync-done', { MEMBER: outputs.member, ...localSync });
      return run('hook-next', extra, expected);
    }
    return { ...result, outputs };
  };
  let localSync = { RESULT: 'up-to-date' };
  const answerSync = value => { localSync = value; };
  const answer = (action, value, extra = {}) => run(action, { RESPONSE: JSON.stringify(value), ...extra }).outputs;
  const ledger = () => JSON.parse(readFileSync(join(artifacts, 'deliver.json'), 'utf8'));
  const calls = () => readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  // 一个成员：运行记录与开着的 PR。
  const add = (memberReady, finishedAt) => { files.runs[memberReady.runId] = record(memberReady, finishedAt); files.prs[memberReady.pr.url] = prOf(memberReady); return memberReady; };
  const discover = value => run('environment', { SNAPSHOT: JSON.stringify(value) });
  const register = note => answer('register', { choice: 'register', note });
  // 签署：按顺序给每个待签成员的 hook-joiners 结果（lists 按成员 ID），直到整理批准卡。
  const sign = lists => {
    for (;;) {
      const next = run('sign-next').outputs;
      if (next.route !== 'joiners') { assert.equal(next.route, 'card'); break; }
      const id = ledger().members.find(m => m.ready.projectId === next.project && m.ready.head === next.commit).id;
      run('sign-record', { LIST: JSON.stringify(lists[id] ?? []), DIGEST: DIGEST('1') });
    }
    return run('sign-card').outputs;
  };
  run('init', { TITLE: '跨仓需求', GOAL: '目标' });
  return { root, artifacts, files, env, run, answer, ledger, calls, add, discover, register, sign, answerSync };
}

// —— 1. 环境发现与非环境降级 ——
const VALID = [
  snapshot(),
  snapshot(member('ui')),
  snapshot(unchanged('docs', { mapping: 'missing', projectId: null, candidates: [], reasons: ['NO_PROJECT'] })),
  snapshot(unchanged('docs', { mapping: 'ambiguous', projectId: null, candidates: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], reasons: ['AMBIGUOUS_PROJECT'] })),
  snapshot(member('lib', { head: sha('2'), treeChanged: false, disposition: 'no-net-change' })),
  snapshot(member('lib', { dirty: true, disposition: 'blocked', reasons: ['DIRTY'] })),
  snapshot(member('lib', { branch: 'other', disposition: 'blocked', reasons: ['WRONG_BRANCH'] })),
  snapshot(member('lib', { branch: null, disposition: 'blocked', reasons: ['DETACHED'] })),
  snapshot(member('lib', { descendsFromFrozen: false, disposition: 'blocked', reasons: ['DIVERGED'] })),
  snapshot(member('lib', { mapping: 'missing', projectId: null, candidates: [], disposition: 'blocked', reasons: ['NO_PROJECT'] })),
  snapshot(member('lib', { mapping: 'ambiguous', projectId: null, candidates: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], disposition: 'blocked', reasons: ['AMBIGUOUS_PROJECT'] })),
  ...['absent', 'foreign', 'unreadable'].map(worktree => snapshot(member('lib', { worktree, branch: null, head: null, dirty: null, descendsFromFrozen: null, treeChanged: null,
    disposition: 'blocked', reasons: [{ absent: 'TREE_ABSENT', foreign: 'FOREIGN_TREE', unreadable: 'READ_FAILED' }[worktree]] }))),
];
const gone = { worktree: 'absent', branch: null, head: null, dirty: null, descendsFromFrozen: null, treeChanged: null, reasons: ['TREE_ABSENT'] };
const INVALID = [
  null, [], { ...snapshot(), version: 2 }, { ...snapshot(), extra: 1 }, { ...snapshot(), members: [] }, { ...snapshot(), checkoutId: ' ' },
  { ...snapshot(), entryProjectId: 'other' },
  snapshot(member('lib', { mapping: 'entry' })),
  { ...snapshot(), members: [member('lib'), member('coda', { mapping: 'entry' })] },
  snapshot(member('coda')),
  snapshot(member('lib', { extra: true })),
  snapshot(Object.fromEntries(Object.entries(member('lib')).filter(([key]) => key !== 'reasons'))),
  snapshot(member('lib', { head: 'ABC' })),
  snapshot(member('lib', { frozenCommit: sha('F') })),
  // 读不到、不存在、不是这个环境的树绝不当作没有改动。
  snapshot(member('lib', { ...gone, disposition: 'unchanged', reasons: [] })),
  snapshot(member('lib', { ...gone, disposition: 'unchanged' })),
  snapshot(member('lib', { ...gone, disposition: 'blocked', reasons: ['FOREIGN_TREE'] })),
  snapshot(member('lib', { ...gone, head: sha('1'), disposition: 'blocked' })),
  snapshot(member('lib', { ...gone, worktree: 'unreadable', disposition: 'blocked', reasons: ['READ_FAILED', 'DIRTY'] })),
  snapshot(member('lib', { dirty: true, disposition: 'ready' })),
  snapshot(member('lib', { dirty: true, disposition: 'blocked', reasons: [] })),
  snapshot(member('lib', { disposition: 'blocked', reasons: ['DIRTY'] })),
  snapshot(member('lib', { branch: null, disposition: 'blocked', reasons: ['DETACHED', 'WRONG_BRANCH'] })),
  snapshot(unchanged('lib', { head: sha('2') })),
  snapshot(member('lib', { head: sha('f') })),
  snapshot(member('lib', { treeChanged: false, disposition: 'no-net-change', head: sha('f') })),
  snapshot(unchanged('lib', { mapping: 'missing', projectId: null, candidates: [], reasons: ['NO_PROJECT'], disposition: 'blocked' })),
  snapshot(member('lib', { mapping: 'missing', projectId: null, candidates: [], reasons: [] })),
  snapshot(member('lib', { mapping: 'ambiguous', projectId: null, candidates: [{ id: 'a', name: 'A' }], disposition: 'blocked', reasons: ['AMBIGUOUS_PROJECT'] })),
  snapshot(member('lib', { candidates: [{ id: 'other', name: 'x' }] })),
  snapshot(member('lib', { reasons: ['DIRTY', 'DIRTY'], dirty: true, disposition: 'blocked' })),
  snapshot(member('lib', { reasons: ['NOPE'], disposition: 'blocked' })),
  { ...snapshot(member('lib'), member('lib')) },
];

test('环境改动清单与勾选项直接用协议包的校验器（不另写一份）；读不到、不存在、异树都不当作没有改动', () => {
  // deliver-lib 从插件自己的依赖里导出协议包的校验器：与仓库根的同版本协议包逐条判定一致。
  for (const value of VALID) assert.deepEqual([libEnvironmentChangesProblem(value), environmentChangesProblem(value)], [null, null], JSON.stringify(value));
  for (const value of INVALID) assert.equal(libEnvironmentChangesProblem(value), environmentChangesProblem(value), `应拒绝：${JSON.stringify(value)}`);
  for (const value of INVALID) assert.notEqual(environmentChangesProblem(value), null, `应拒绝：${JSON.stringify(value)}`);
});

test('插件目录自己能解析运行时依赖 @coda-console/protocol/workflow（不靠仓库根的开发依赖）', () => {
  const plugin = fileURLToPath(new URL('../../../plugins/composer/', import.meta.url));
  const found = spawnSync(process.execPath, ['--input-type=module', '-e', "console.log(import.meta.resolve('@coda-console/protocol/workflow'))"], { cwd: plugin, encoding: 'utf8' });
  assert.equal(found.status, 0, found.stderr);
  assert.ok(found.stdout.trim().startsWith(new URL('node_modules/@coda-console/protocol/', `file://${plugin}`).href), found.stdout);
});

test('环境发现：收集任务逐仓列出阻塞（含候选项目）、无净改动与可交付成员的交接指引；不合规范的清单直接失败', t => {
  const f = fixture(t);
  f.run('environment', { SNAPSHOT: JSON.stringify(snapshot(member('lib', { ...gone, disposition: 'unchanged', reasons: [] }))) }, 1);
  f.discover(snapshot(
    member('ui', { head: sha('4') }),
    member('lib', { dirty: true, disposition: 'blocked', reasons: ['DIRTY'] }),
    member('site', { mapping: 'ambiguous', projectId: null, candidates: [{ id: 'p-a', name: 'site-a' }, { id: 'p-b', name: 'site-b' }], disposition: 'blocked', reasons: ['AMBIGUOUS_PROJECT'] }),
    member('docs', { head: sha('2'), treeChanged: false, disposition: 'no-net-change' }),
    unchanged('misc', { mapping: 'missing', projectId: null, candidates: [], reasons: ['NO_PROJECT'] }),
  ));
  const { checkoutId, entryProjectId } = f.ledger();
  assert.deepEqual([checkoutId, entryProjectId], ['checkout-1', 'p-coda']);
  const text = f.run('context').outputs.text;
  assert.match(text, /lib（github\.com\/acme\/lib，工作树 present）：DIRTY/);
  assert.match(text, /site（.*）：AMBIGUOUS_PROJECT\n  候选项目：site-a（p-a）、site-b（p-b）/);
  assert.match(text, /docs（github\.com\/acme\/docs）：head 222222222222 与冻结提交/);
  assert.doesNotMatch(text, /misc/, '没改动的成员只有映射诊断时不阻断，也不交付');
  const ref = `refs/heads/delivery/${RUN}/${sha('4')}`;
  assert.ok(text.includes(`git -C "ui" push --force-with-lease=${ref}: origin ${sha('4')}:${ref}`));
  assert.ok(text.includes(`workflow_run(project="p-ui", workflow="simple", inputs={ delivery: "${RUN}", handoffRef: "${ref}", handoffHead: "${sha('4')}", base: "main" })`));
  assert.match(text, /不要用跨项目 callActivity/);
  // 环境里还有待交付、被阻塞的改动时不能按「无待交付成员」结束。
  assert.equal(f.answer('register', { choice: 'none' }).route, 'collect');
  // 换了冻结环境不沿用台账。
  f.run('environment', { SNAPSHOT: JSON.stringify({ ...snapshot(), checkoutId: 'checkout-2' }) }, 1);
});

const NO_ENVIRONMENT = [{ executionId: 'e1', state: 'failed', error: '「读取环境改动」失败：运行所属的会话没有冻结的环境', called: [] }];
const plainFixture = t => {
  const f = fixture(t);
  f.files.runs[RUN] = { id: RUN, local: true, project: 'p-coda', plugin: 'composer', workflow: 'deliver', state: 'running', spec: {}, status: {} };
  f.files.history.discover = NO_ENVIRONMENT;
  return f;
};

test('非环境会话降级为多仓收集：宿主明确说没有冻结环境才降级，仍只收 memberReady v1；没有成员时可结束为无待交付成员', t => {
  const f = plainFixture(t);
  f.run('plain');
  assert.equal(f.ledger().entryProjectId, 'p-coda');
  assert.match(f.run('context').outputs.text, /非环境会话/);
  const legacy = f.add(ready('simple-old', { v: 0 }));
  assert.equal(f.register(legacy.runId).route, 'collect');
  assert.match(f.run('context').outputs.text, /没有 memberReady v1（旧版成员不收/);
  assert.equal(f.answer('register', { choice: 'none' }).route, 'none');
  assert.equal(f.ledger().state, 'empty');
  // 已在环境模式的交付，再扫描失败也不降级，即使宿主说没有冻结环境。
  const g = plainFixture(t);
  g.discover(snapshot());
  g.run('plain');
  assert.match(g.run('context').outputs.text, /读取冻结环境失败.*运行所属的会话没有冻结的环境/);
  assert.equal(g.register('simple-1').route, 'collect');
});

for (const error of ['「读取环境改动」失败：读不到环境的改动清单（read_failed）', '「读取环境改动」失败：p-ui 不属于这个环境的入口项目（forbidden）', '']) {
  test(`首次扫描读环境失败（${error || 'node-history 读不到原因'}）：明确阻断，不降级为非环境，也不能结束为无待交付成员`, t => {
    const f = plainFixture(t);
    f.files.history.discover = error ? [{ executionId: 'e1', state: 'failed', error, called: [] }] : [];
    f.run('plain');
    assert.deepEqual(JSON.parse(readFileSync(join(f.artifacts, 'environment.json'), 'utf8')).mode, 'failed');
    const text = f.run('context').outputs.text;
    assert.match(text, /读取冻结环境失败，不能登记也不能按「无待交付成员」结束/);
    assert.ok(text.includes(error || '不能确认没有冻结环境'));
    assert.equal(f.answer('register', { choice: 'none' }).route, 'collect');
    assert.equal(f.ledger().state, 'collecting');
    const member = f.add(ready('simple-1'));
    assert.equal(f.register(member.runId).route, 'collect');
    assert.equal(f.ledger().members.length, 0);
    assert.equal(f.answer('register', { choice: 'rescan' }).route, 'discover');
    assert.equal(f.answer('register', { choice: 'stop' }).route, 'stop');
  });
}

// —— 2. 登记 ——
test('simple 与 develop 双入口登记：核对本机运行、delivery、停在待交付、memberReady v1、项目在冻结环境、没被接管、PR 仍是交出的版本', t => {
  const f = fixture(t);
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const simple = f.add(ready('simple-1')), develop = f.add(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  const registered = f.register(`${simple.runId}\ncoda://workflow-runs/${develop.runId}`);
  assert.equal(registered.route, 'sign');
  const l = f.ledger();
  assert.deepEqual(Object.keys(l).sort(), ['approvals', 'checkoutId', 'cursor', 'deliveryId', 'entryProjectId', 'inputMap', 'members', 'optionMap', 'revision', 'stages', 'state', 'v']);
  assert.deepEqual([l.v, l.revision, l.state, l.stages.length], [2, 1, 'signing', 1]);
  assert.deepEqual(l.members.map(m => [m.id, m.name, m.ready.source]), [['simple-1', 'coda', 'simple'], ['develop-1', 'ui', 'develop']]);
  assert.equal(f.run('acceptance-heads').outputs.text, `github.com/acme/coda ${sha('a')}\ngithub.com/acme/ui ${sha('c')}`);
  assert.ok(f.calls().some(c => c[0] === 'gh' && c[1] === 'api' && c[2] === 'graphql' && c.at(-1) === 'no-thread'), '读 PR 不带会话');
  assert.ok(!f.calls().some(c => c[0] === 'gh' && c[1] === 'pr' && c[2] === 'view'), '读 PR 不用 gh pr view --json（它没有合并队列字段）');

  const rejected = (note, pattern) => { assert.equal(f.register(note).route, 'collect'); assert.match(f.run('context').outputs.text, pattern); };
  // 不在冻结环境的项目、别的交付、没停在待交付、不是成员流程。
  const outside = f.add(ready('simple-out', { project: 'p-elsewhere', repo: 'github.com/acme/else', number: 3 }));
  rejected(outside.runId, /不在冻结环境的 entry、unique 映射里/);
  const other = f.add(ready('simple-other', { number: 4 }));
  f.files.runs[other.runId].spec.inputs.delivery = 'deliver-9';
  rejected(other.runId, /inputs\.delivery 不是本交付/);
  const moving = f.add(ready('simple-moving', { number: 5 }));
  Object.assign(f.files.runs[moving.runId].status, { current: [{ node: 'problem' }], tasks: [{ step: 'deliver', state: 'done' }, { step: 'problem', state: 'open' }] });
  rejected(moving.runId, /没有停在「待交付」/);
  f.files.runs.stranger = { ...record(ready('stranger')), plugin: 'review', workflow: 'pull-request' };
  rejected('stranger', /不是本机的 review\/simple 或 composer\/develop 运行/);
  // 活跃的 pull-request 运行接管了 PR：写明冲突运行，绝不取消。
  f.files.followers[simple.pr.url] = [{ id: 'pr-run-1' }];
  rejected(simple.runId, /已被进行中的 pull-request 运行接管：coda:\/\/workflow-runs\/pr-run-1/);
  assert.ok(!f.calls().some(c => c[0] === 'gh' && c.includes('cancel')));
  delete f.files.followers[simple.pr.url];
  // PR 实时版本与 memberReady 不符：head、目标分支名变了拒收。目标分支只是前进了（baseRefOid 不再是 checkedBase）不算不符，保留到下面照常登记。
  f.files.prs[simple.pr.url].baseRefOid = sha('9');
  f.files.prs[simple.pr.url].headRefOid = sha('8');
  rejected(simple.runId, /head 8{40}（应为 a{40}）/);
  assert.doesNotMatch(f.run('context').outputs.text, /目标分支提交/);
  f.files.prs[simple.pr.url].headRefOid = simple.head;
  f.files.prs[simple.pr.url].baseRefName = 'dev';
  rejected(simple.runId, /目标分支 dev/);
  f.files.prs[simple.pr.url].baseRefName = simple.base;
  // 同阶段同项目两条 PR：第二条排进下一阶段。
  const second = f.add(ready('simple-2', { number: 2, head: sha('d') }));
  rejected(`${simple.runId}\n${second.runId}`, /同仓第二条请排入下一阶段/);
  assert.equal(f.register(JSON.stringify({ stages: [{ members: [simple.runId, develop.runId] }, { members: [second.runId] }] })).route, 'sign');
  assert.deepEqual(f.ledger().members.map(m => m.stage), [0, 0, 1]);
  assert.equal(f.ledger().members[0].ready.checkedBase, sha('b'), '目标分支已前进也照收，checkedBase 仍记门禁时的提交');
});

// —— 3. 单卡短 ID、超 12 项与缺必填字 ——
test('单卡跨仓同名 deploy 用确定性短 ID（o_0_0、o_1_0）并通过协议 optionsProblem；解码出每个成员本地的勾选与文字', t => {
  const f = fixture(t);
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const a = f.add(ready('simple-1')), b = f.add(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  f.register(`${a.runId}\n${b.runId}`);
  const deploy = joiner('deploy', '部署', [{ id: 'note', label: '发布说明' }]);
  const card = f.sign({ [a.runId]: [deploy], [b.runId]: [deploy, joiner('preview-lane-reclaim', '回收泳道', [{ id: 'run', label: '运行' }])] });
  assert.equal(card.route, 'approve');
  const options = JSON.parse(card.options);
  assert.equal(protocolOptionsProblem(options), null);
  assert.deepEqual(options, [
    { id: 'o_0_0', name: '[1] coda: 部署', detail: 'github.com/acme/coda PR #1 · deploy', default: false, inputs: [{ id: 'i_0_0_0', label: '发布说明' }] },
    { id: 'o_1_0', name: '[2] ui: 部署', detail: 'github.com/acme/ui PR #7 · deploy', default: false, inputs: [{ id: 'i_1_0_0', label: '发布说明' }] },
    { id: 'o_1_1', name: '[2] ui: 回收泳道', detail: 'github.com/acme/ui PR #7 · preview-lane-reclaim', default: false },
  ], 'develop 成员的 run 由系统注入，不出现在卡上');
  const l = f.ledger();
  assert.deepEqual(l.optionMap, { o_0_0: ['simple-1', 'deploy'], o_1_0: ['develop-1', 'deploy'], o_1_1: ['develop-1', 'preview-lane-reclaim'] });
  assert.deepEqual(l.inputMap, { i_0_0_0: ['simple-1', 'deploy', 'note'], i_1_0_0: ['develop-1', 'deploy', 'note'] });
  for (const text of ['第 1/1 阶段：按顺序逐仓合并', '项目 p-coda，coda', 'https://github.com/acme/coda/pull/1', `base main @ ${sha('b')}`, `expectedHead ${sha('a')}`, '合并方式 squash', '合并方式 merge', '检查：项目检查 1 项']) {
    assert.ok(card.body.includes(text), text);
  }
  // 勾了却没写文字：这次不算批准，退回重签（不在批准后补字）。
  const missing = f.answer('approval', { choice: 'approve', options: { o_0_0: true, o_1_1: true }, inputs: {} }, { MODE: 'options' });
  assert.equal(missing.route, 'approve');
  assert.match(missing.feedback, /coda: deploy 的 note/);
  assert.equal(f.ledger().approvals.length, 0);
  const approved = f.answer('approval', { choice: 'approve', options: { o_0_0: true, o_1_0: false, o_1_1: true }, inputs: { i_0_0_0: '新版', i_1_0_0: '不用' } }, { MODE: 'options' });
  assert.equal(approved.route, 'merge');
  const signed = f.ledger();
  assert.deepEqual(signed.members.map(m => m.selected), [[{ workflow: 'deploy', inputs: { note: '新版' }, state: 'pending' }], [{ workflow: 'preview-lane-reclaim', inputs: {}, state: 'pending' }]]);
  const [approval] = signed.approvals;
  assert.equal(approval.payloadDigest, digestOf(approval.payload));
  assert.deepEqual(approval.payload.members.map(m => [m.run, m.expectedHead, m.checkedBase, m.optionsDigest]), [['simple-1', sha('a'), sha('b'), DIGEST('1')], ['develop-1', sha('c'), sha('b'), DIGEST('1')]]);
});

test('勾选项按协议 optionsProblem 校验；ID 不含冒号，输入 ID 不含「-」，名字按 40 字截断', () => {
  const good = [[], [{ id: 'o_0_0', name: 'coda: 部署' }], [{ id: 'o_1_2', name: 'x', detail: 'd'.repeat(200), default: true, inputs: [{ id: 'i_1_2_0', label: '标'.repeat(40) }] }]];
  const bad = [null, {}, [{ id: 'o:1', name: 'x' }], [{ id: 'o_0_0', name: ' ' }], [{ id: 'o_0_0', name: '名'.repeat(41) }], [{ id: 'o_0_0', name: 'x', detail: 'd'.repeat(201) }],
    [{ id: 'o_0_0', name: 'x', inputs: [{ id: 'i-0', label: 'a' }] }], [{ id: 'o_0_0', name: 'x', inputs: [1, 2, 3, 4, 5].map(i => ({ id: `i${i}`, label: 'a' })) }],
    [{ id: 'o_0_0', name: 'x' }, { id: 'o_0_0', name: 'y' }], Array.from({ length: 13 }, (_, i) => ({ id: `o_0_${i}`, name: 'x' })), [{ id: 'o_0_0', name: 'x', extra: 1 }],
    [{ id: 'o_0_0', name: 'x', default: 'yes' }], [{ id: 'o_0_0', name: 'x', inputs: [{ id: 'a', label: 'x' }, { id: 'a', label: 'y' }] }]];
  for (const list of good) assert.deepEqual([optionsProblem(list), protocolOptionsProblem(list)], [null, null], JSON.stringify(list));
  for (const list of bad) { assert.notEqual(protocolOptionsProblem(list), null, JSON.stringify(list)); assert.equal(optionsProblem(list), protocolOptionsProblem(list), JSON.stringify(list)); }
  const ledger = { members: [{ id: 'r', name: '很长的项目名'.repeat(8), ready: { source: 'simple', repo: 'github.com/acme/r', pr: { number: 1 } }, offered: [{ id: 'deploy:prod', name: '部署到生产环境', inputs: [{ id: 'release-note', label: '说明'.repeat(30) }] }] }] };
  const { options, optionMap, inputMap } = cardOptions(ledger, [0]);
  assert.equal(protocolOptionsProblem(options), null);
  assert.deepEqual([optionMap, inputMap], [{ o_0_0: ['r', 'deploy:prod'] }, { i_0_0_0: ['r', 'deploy:prod', 'release-note'] }]);
  assert.equal([...options[0].name].length, 40);
  assert.ok(options[0].name.startsWith('[1] 很长的项目名') && options[0].name.endsWith('…: 部署到生产环境'), options[0].name);
});

test('本阶段两仓合计超过 12 项：按每页 12 项分页配置（缺字退回这一页），最终卡展示冻结清单，「返回修改」重配，「批准此清单」才签署', t => {
  const f = fixture(t);
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const a = f.add(ready('simple-1')), b = f.add(ready('simple-2', { project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  f.register(`${a.runId}\n${b.runId}`);
  const card = f.sign({ [a.runId]: many(7), [b.runId]: many(6) });
  assert.equal(card.route, 'configure', '13 项不截断、不取默认值');
  const first = f.run('configure-next').outputs;
  assert.equal(first.route, 'configure');
  assert.deepEqual(JSON.parse(first.options).map(o => o.id), [...[0, 1, 2, 3, 4, 5, 6].map(i => `o_0_${i}`), 'o_1_0', 'o_1_1', 'o_1_2', 'o_1_3', 'o_1_4']);
  assert.equal(protocolOptionsProblem(JSON.parse(first.options)), null);
  assert.match(first.body, /第 1\/2 页/);
  const save = (page, value) => f.answer('configure-result', { choice: 'save', ...value }, { PAGE: page });
  assert.equal(first.page, '0');
  assert.equal(save('0', { options: { o_0_0: true } }).route, 'configure');
  assert.equal(save('0', { options: { o_0_0: true, o_0_6: true }, inputs: { i_0_0_0: '说明文字' } }).route, 'next');
  // 同一页的答复重放：覆盖同一页、同样的去向，不吃掉还没看的第 2 页。
  assert.equal(save('0', { options: { o_0_0: true, o_0_6: true }, inputs: { i_0_0_0: '说明文字' } }).route, 'next');
  const second = f.run('configure-next').outputs;
  assert.deepEqual([second.route, second.page], ['configure', '1']);
  assert.deepEqual(JSON.parse(second.options).map(o => o.id), ['o_1_5']);
  assert.match(second.body, /第 2\/2 页/);
  save('1', { options: {} });
  const final = f.run('configure-next').outputs;
  assert.equal(final.route, 'card');
  assert.match(final.body, /合并后动作：flow-0（note=说明文字）；flow-6/);
  assert.match(final.body, /合并后动作：不运行/);
  assert.equal(f.answer('approval', { choice: 'revise' }, { MODE: 'list' }).route, 'configure');
  assert.equal(f.run('configure-next').outputs.route, 'configure');
  save('0', { options: { o_0_1: true } });
  assert.equal(f.run('configure-next').outputs.page, '1');
  save('1', { options: {} });
  assert.equal(f.run('configure-next').outputs.route, 'card');
  assert.equal(f.answer('approval', { choice: 'approve' }, { MODE: 'list' }).route, 'merge');
  assert.deepEqual(f.ledger().approvals[0].payload.members.map(m => m.selected), [[{ workflow: 'flow-1', inputs: {} }], []]);
});

// —— 4. 台账 v2、逐仓合并与漂移 ——
function approvedTwo(t, { hooks = {}, inputs = {} } = {}) {
  const f = fixture(t);
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const a = f.add(ready('simple-1')), b = f.add(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  f.register(`${a.runId}\n${b.runId}`);
  f.sign({ [a.runId]: hooks[a.runId] ?? [joiner('deploy', '部署')], [b.runId]: hooks[b.runId] ?? [joiner('deploy', '部署'), joiner('preview-lane-reclaim', '回收', [{ id: 'run', label: '运行' }])] });
  const options = Object.fromEntries(Object.keys(f.ledger().optionMap).map(id => [id, true]));
  assert.equal(f.answer('approval', { choice: 'approve', options, inputs }, { MODE: 'options' }).route, 'merge');
  return { f, a, b };
}

test('deliver.json v2 原子写（不留临时文件）；v1 产物不升级为已批准，要求重新登记签署', t => {
  const { f } = approvedTwo(t);
  assert.deepEqual(readdirSync(f.artifacts).sort(), ['deliver.json', 'environment.json', 'feedback.txt']);
  writeFileSync(join(f.artifacts, 'deliver.json'), JSON.stringify({ title: '旧', members: [{ url: 'https://github.com/acme/coda/pull/1' }], feedback: '', round: 2, head: '' }));
  assert.equal(f.run('merge').outputs.route, 'collect');
  const l = f.ledger();
  assert.deepEqual([l.v, l.state, l.members.length, l.approvals.length], [2, 'collecting', 0, 0]);
  assert.match(f.run('context').outputs.text, /旧版产物，不能沿用为已批准|没有本阶段有效的签署/);
  assert.ok(!f.calls().some(c => c[0] === 'gh' && c[2] === 'merge'));
});

test('逐仓串行合并：重验后写 merging intent，不带会话执行 --match-head-commit；第 2 仓 head 漂移保留首仓，只重签剩余成员', t => {
  const { f, a, b } = approvedTwo(t);
  assert.equal(f.run('merge').outputs.route, 'hooks');
  const merge = f.calls().find(c => c[0] === 'gh' && c[2] === 'merge');
  assert.deepEqual(merge, ['gh', 'pr', 'merge', '-R', 'github.com/acme/coda', '1', '--squash', '--match-head-commit', sha('a'), 'no-thread']);
  const first = f.ledger().members[0];
  assert.equal(first.phase, 'merged');
  assert.deepEqual({ ...first.merge, observedAt: undefined }, { oid: sha('m1'), prHead: sha('a'), baseRef: 'main', observedAt: undefined, firstParent: sha('b'), baseDrift: false });
  // 首仓的挂点做完再进第二仓。
  assert.equal(f.run('hook-next').outputs.route, 'run');
  f.run('hook-done', { RUNS: JSON.stringify([{ workflow: 'deploy', runId: 'child-1', state: 'succeeded' }]) });
  assert.equal(f.run('hook-next').outputs.route, 'merge');
  // 第二仓的 PR head 变了：停止写入，保留首仓的合并与挂点回执，剩余成员须重跑门禁。
  f.files.prs[b.pr.url].headRefOid = sha('d');
  assert.equal(f.run('merge').outputs.route, 'collect');
  let l = f.ledger();
  assert.equal(l.state, 'collecting');
  assert.deepEqual(l.members.map(m => [m.status, Boolean(m.merge)]), [['done', true], ['needs-recheck', false]]);
  assert.deepEqual(l.members[1].invalidated, { runId: 'develop-1', attempt: 1, head: sha('c'), checkedBase: sha('b'), reason: 'recheck' });
  assert.equal(l.members[0].selected[0].state, 'succeeded');
  assert.equal(f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 1, '不回滚、不重合首仓，也不合第二仓');
  assert.match(f.run('context').outputs.text, /已合并并保留：\ncoda https:\/\/github\.com\/acme\/coda\/pull\/1 → m1m1/);
  // 第二仓重跑门禁交出新版本后只登记它；首仓不能再登记；同一份旧 (runId, attempt) 不收。
  assert.equal(f.register(a.runId).route, 'collect');
  f.add(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('d') }));
  assert.equal(f.register('develop-1').route, 'collect');
  assert.match(f.run('context').outputs.text, /develop-1 仍是作废的旧凭据（attempt 1/);
  const renewed = f.add(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('d'), attempt: 2 }));
  // 冻结工作树同步到新 head 后重新扫描：develop 凭据的 head 就是盘面上的 head 才覆盖它。
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('d') })));
  assert.equal(f.register(renewed.runId).route, 'sign');
  l = f.ledger();
  assert.deepEqual([l.revision, l.cursor, l.stages.length, l.members.map(m => m.stage)], [2, 1, 1, [0, 0]], '部分合并的阶段保留身份，退回的成员回到同一阶段');
  assert.equal(l.members[1].invalidated, undefined);
  assert.equal(l.members[0].merge.oid, sha('m1'));
  // 冲突：合并失败、PR 仍开着，同样保留已合并的、退回收集。
  f.sign({ [renewed.runId]: [] });
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  assert.equal(f.run('merge', { GH_MERGE: 'fail' }).outputs.route, 'collect');
  assert.deepEqual(f.ledger().members.map(m => m.status), ['done', 'needs-recheck']);
});

test('签署后目标分支前进（只是 baseRefOid 变了、没有冲突）直接合并不退回登记；落点不是 checkedBase 或读不到都照常同步、跑挂点并推进第二仓，汇总写明核对时与实际合并基于的提交', t => {
  const merges = f => f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length;
  const { f, a, b } = approvedTwo(t);
  f.answerSync(null);
  // gh 替身让合并提交落在 PR 当时的 baseRefOid 上：首仓合并时目标分支已前进到 e。
  f.files.prs[a.pr.url].baseRefOid = sha('e');
  const out = f.run('merge').outputs;
  assert.deepEqual([out.route, out.hold], ['hooks', '']);
  const first = f.ledger().members[0];
  assert.deepEqual([f.ledger().state, f.ledger().reconcileSeq, first.status, first.merge.oid, first.merge.firstParent, first.merge.baseDrift, first.merge.hold, first.ready.checkedBase],
    ['approved', undefined, 'merged', sha('m1'), sha('e'), true, undefined, sha('b')]);
  assert.equal(merges(f), 1);
  const sync = f.run('hook-next').outputs;
  assert.deepEqual([sync.route, sync.member, sync.commit], ['sync', a.runId, sha('m1')]);
  f.run('sync-done', { MEMBER: a.runId, RESULT: 'up-to-date' });
  assert.equal(f.run('hook-next').outputs.route, 'run');
  f.run('hook-done', { RUNS: JSON.stringify([{ workflow: 'deploy', runId: 'child-1', state: 'succeeded' }]) });
  assert.equal(f.run('hook-next').outputs.route, 'merge');
  // 第二仓：目标分支也前进了，合并后读不到落点（父提交）同样照常记账推进。
  f.files.prs[b.pr.url].baseRefOid = sha('e');
  f.files.parents[sha('m7')] = '';
  assert.equal(f.run('merge').outputs.route, 'hooks');
  const second = f.ledger().members[1];
  assert.deepEqual([second.status, second.merge.oid, second.merge.firstParent, second.merge.baseDrift, second.merge.hold], ['merged', sha('m7'), undefined, undefined, undefined]);
  assert.deepEqual([f.run('hook-next').outputs.route, merges(f)], ['sync', 2]);
  const summary = f.run('summary').outputs.text;
  assert.match(summary, /coda\*\* https:\/\/github\.com\/acme\/coda\/pull\/1 → (m1){20}（核对时 main 为 b{40}，实际合并基于 e{40}）\n/);
  assert.match(summary, /ui\*\* https:\/\/github\.com\/acme\/ui\/pull\/7 → (m7){20}\n/);
  assert.doesNotMatch(summary, /前进到/);
  // 目标分支前进且与它冲突：仍退回登记重跑检查，不发合并。
  const g = approvedTwo(t);
  Object.assign(g.f.files.prs[g.a.pr.url], { baseRefOid: sha('e'), mergeable: 'CONFLICTING' });
  assert.equal(g.f.run('merge').outputs.route, 'collect');
  const text = g.f.run('context').outputs.text;
  assert.match(text, /coda 的 PR https:\/\/github\.com\/acme\/coda\/pull\/1 与签署的不符：与目标分支冲突。/);
  assert.deepEqual([merges(g.f), g.f.ledger().members.map(m => m.status)], [0, ['needs-recheck', 'needs-recheck']]);
});

test('组织名与仓库名是纯数字：读 PR 的 GraphQL 用 -f 原样传 owner、name（不被转成数字），number 用 -F，照常登记与合并', t => {
  const f = fixture(t);
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const a = f.add(ready('simple-1')), b = f.add(ready('simple-2', { project: 'p-ui', repo: 'github.com/2024/123', number: 7, head: sha('c') }));
  assert.equal(f.register(`${a.runId}\n${b.runId}`).route, 'sign');
  const read = f.calls().find(c => c[0] === 'gh' && c[2] === 'graphql' && c.includes('owner=2024'));
  assert.deepEqual(read.slice(7, 13), ['-f', 'owner=2024', '-f', 'name=123', '-F', 'number=7']);
  f.sign({});
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  f.run('merge'); f.run('hook-next');
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.ledger().members[1].merge.oid, sha('m7'));
});

test('合并前发现 PR 被接管：写明冲突运行并停下，不取消也不合并', t => {
  const { f, a } = approvedTwo(t);
  f.files.followers[a.pr.url] = [{ id: 'pr-run-2' }];
  const stopped = f.run('merge', {}, 1);
  assert.match(stopped.stderr, /coda:\/\/workflow-runs\/pr-run-2/);
  assert.ok(!f.calls().some(c => c[0] === 'gh' && c[2] === 'merge'));
});

test('合并且落点核对通过后才请宿主同步本机托管克隆：按成员带项目、目标分支、合并提交与仓库，每个成员一次；skipped、failed 与这一步出错都记进台账与交付结果，照常跑完挂点与后续仓', t => {
  const { f, a, b } = approvedTwo(t);
  f.answerSync(null);
  assert.equal(f.run('merge').outputs.route, 'hooks');
  const sync = f.run('hook-next').outputs;
  assert.deepEqual({ ...sync, only: undefined, expected: undefined, inputs: undefined, hook: undefined },
    { route: 'sync', member: a.runId, project: 'p-coda', branch: 'main', commit: sha('m1'), repo: 'github.com/acme/coda', only: undefined, expected: undefined, inputs: undefined, hook: undefined });
  assert.equal(f.run('hook-next').outputs.route, 'sync', '没记下结果前重放仍去同步');
  f.run('sync-done', { MEMBER: a.runId, RESULT: 'skipped', REASON: '本机克隆不在默认分支' });
  assert.deepEqual({ ...f.ledger().members[0].localSync, at: undefined }, { result: 'skipped', reason: '本机克隆不在默认分支', before: '', after: '', at: undefined });
  assert.equal(f.run('hook-next').outputs.route, 'run', '跳过不挡本仓的合并后流程');
  f.run('hook-done', { RUNS: JSON.stringify([{ workflow: 'deploy', runId: 'child-1', state: 'succeeded' }]) });
  assert.equal(f.run('hook-next').outputs.route, 'merge', '同步只做一次，挂点做完进下一仓');
  // 第二仓在别的项目、别的仓库：带它自己的项目与仓库；fast-forward-repo 这一步出错（错误边界，没有 RESULT）记为 failed，原因取节点历史。
  assert.equal(f.run('merge').outputs.route, 'hooks');
  const second = f.run('hook-next').outputs;
  assert.deepEqual([second.route, second.member, second.project, second.branch, second.commit, second.repo], ['sync', b.runId, 'p-ui', 'main', f.ledger().members[1].merge.oid, 'github.com/acme/ui']);
  f.files.history['sync-local'] = [{ executionId: 'e1', error: 'unknown action fast-forward-repo' }];
  f.run('sync-done', { MEMBER: b.runId });
  assert.deepEqual([f.ledger().members[1].localSync.result, f.ledger().members[1].localSync.reason], ['failed', '同步这一步出错：unknown action fast-forward-repo']);
  assert.equal(f.run('hook-next').outputs.route, 'run');
  // 交付结果保留每仓的合并提交，并写明本机同步结果。
  const summary = f.run('summary').outputs.text;
  assert.match(summary, /coda\*\* https:\/\/github\.com\/acme\/coda\/pull\/1 → (m1){20}\n  - 本机托管克隆：skipped（本机克隆不在默认分支）/);
  assert.match(summary, /\n  - 本机托管克隆：failed（同步这一步出错：unknown action fast-forward-repo）/);
});

test('本机同步的触发边界：只入队还没合并不同步；已合并重入、合并时目标分支已前进都照常同步', t => {
  // 进了合并队列：停在确认卡，hook-next 只会回到合并，不同步。
  const q = approvedTwo(t); q.f.answerSync(null);
  assert.equal(q.f.run('merge', { GH_MERGE: 'queue' }).outputs.route, 'reconcile');
  assert.equal(q.f.run('hook-next').outputs.route, 'merge');
  assert.equal(q.f.ledger().members[0].localSync, undefined);
  // 之后 GitHub 合并了（已合并重入）：严格对账补记后才同步，带真实合并提交。
  Object.assign(q.f.files.prs[q.a.pr.url], { state: 'MERGED', mergeQueueEntry: null, mergeCommit: { oid: sha('7') } });
  q.f.files.parents[sha('7')] = sha('b');
  q.f.answer('reconcile', { choice: 'retry' });
  assert.equal(q.f.run('merge').outputs.route, 'hooks');
  assert.deepEqual([q.f.run('hook-next').outputs.route, q.f.run('hook-next').outputs.commit], ['sync', sha('7')]);
  // 合并时目标分支已前进（落点不是 checkedBase）：不停下，直接同步。
  const d = approvedTwo(t); d.f.answerSync(null);
  d.f.files.parents[sha('m1')] = sha('e');
  assert.equal(d.f.run('merge').outputs.route, 'hooks');
  const released = d.f.run('hook-next').outputs;
  assert.deepEqual([released.route, released.project, released.branch, released.commit, released.repo], ['sync', 'p-coda', 'main', sha('m1'), 'github.com/acme/coda']);
});

// —— 5. 写 merging 后崩溃的对账 ——
test('写 merging 后崩溃、GitHub 已合并：head、目标分支、合并提交都对得上就补记并推进挂点；异 head 停在确认卡', t => {
  const { f, a } = approvedTwo(t);
  const crash = () => { const l = f.ledger(); l.members[0].phase = 'merging'; writeFileSync(join(f.artifacts, 'deliver.json'), JSON.stringify(l)); };
  crash();
  Object.assign(f.files.prs[a.pr.url], { state: 'MERGED', mergeCommit: { oid: sha('7') } });
  f.files.parents[sha('7')] = sha('b');
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.ledger().members[0].merge.oid, sha('7'));
  assert.ok(!f.calls().some(c => c[0] === 'gh' && c[2] === 'merge'), '已合并只对账，不重发合并');
  assert.equal(f.run('hook-next').outputs.commit, sha('7'));

  const g = approvedTwo(t);
  const l = g.f.ledger(); l.members[0].phase = 'merging'; writeFileSync(join(g.f.artifacts, 'deliver.json'), JSON.stringify(l));
  Object.assign(g.f.files.prs[g.a.pr.url], { state: 'MERGED', headRefOid: sha('5'), mergeCommit: { oid: sha('7') } });
  const stuck = g.f.run('merge').outputs;
  assert.equal(stuck.route, 'reconcile');
  assert.match(stuck.problem, /head 5{40}（应为 a{40}）/);
  assert.equal(g.f.ledger().state, 'reconcile');
  assert.equal(g.f.ledger().members[0].merge, null);
  Object.assign(g.f.files.prs[g.a.pr.url], { headRefOid: sha('a'), mergeCommit: null });
  assert.equal(g.f.answer('reconcile', { choice: 'retry' }).route, 'merge');
  assert.equal(g.f.run('merge').outputs.route, 'reconcile', '缺合并提交同样停在确认卡');
  // 目标分支名不符同样停下。
  Object.assign(g.f.files.prs[g.a.pr.url], { baseRefName: 'dev', mergeCommit: { oid: sha('7') } });
  assert.equal(g.f.answer('reconcile', { choice: 'retry' }).route, 'merge');
  const renamed = g.f.run('merge').outputs;
  assert.equal(renamed.route, 'reconcile');
  assert.match(renamed.problem, /已在 GitHub 合并，但与批准时记录的不符：目标分支 dev。已暂停本仓的合并后流程和后续仓的合并；流程不会重新合并，也不会回滚。/);
});

test('合并进了 GitHub 合并队列：gh 退出 0 但 PR 仍开着，保留 merging 与凭据停在确认卡，不重发合并；随后已合并就记账推进挂点，出队则明确退回登记', t => {
  const { f, a } = approvedTwo(t);
  const queued = f.run('merge', { GH_MERGE: 'queue' }).outputs;
  assert.equal(queued.route, 'reconcile');
  assert.match(queued.problem, /coda 的 PR https:\/\/github\.com\/acme\/coda\/pull\/1 已进入合并队列（或已开启自动合并），GitHub 还没合并它。流程不会重复发起合并。GitHub 合并后点「再查一次」.*再点「退回登记，重跑检查」/);
  let l = f.ledger();
  assert.deepEqual([l.state, l.members[0].phase, l.members[0].intent.queued, l.members[0].merge, l.members[0].status, l.members[0].invalidated], ['reconcile', 'merging', true, null, 'approved', undefined]);
  assert.ok(f.calls().some(c => c[0] === 'gh' && c[2] === 'graphql' && c[6].includes('mergeQueueEntry { id state position } autoMergeRequest { enabledAt mergeMethod }')), '重查 PR 带合并队列与自动合并');
  // 还在队列里：「再查一次」仍停在确认卡，不重发合并。
  assert.equal(f.answer('reconcile', { choice: 'retry' }).route, 'merge');
  assert.equal(f.run('merge').outputs.route, 'reconcile');
  assert.equal(f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 1);
  // GitHub 合并了：严格对账补记，推进挂点。
  Object.assign(f.files.prs[a.pr.url], { state: 'MERGED', mergeQueueEntry: null, mergeCommit: { oid: sha('7') } });
  f.files.parents[sha('7')] = sha('b');
  f.answer('reconcile', { choice: 'retry' });
  assert.equal(f.run('merge').outputs.route, 'hooks');
  l = f.ledger();
  assert.deepEqual([l.state, l.members[0].merge.oid, l.members[0].merge.baseDrift, l.members[0].status], ['approved', sha('7'), false, 'merged']);
  assert.equal(f.run('hook-next').outputs.commit, sha('7'));
  assert.equal(f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 1);
  // 出队（队列检查失败或被移出）：不重发合并，退回登记重跑门禁。
  const g = approvedTwo(t);
  g.f.run('merge', { GH_MERGE: 'queue' });
  delete g.f.files.prs[g.a.pr.url].mergeQueueEntry;
  g.f.answer('reconcile', { choice: 'retry' });
  assert.equal(g.f.run('merge').outputs.route, 'collect');
  assert.match(g.f.run('context').outputs.text, /已出合并队列（队列检查失败或被移出），没有合并/);
  assert.deepEqual(g.f.ledger().members.map(m => [m.status, m.phase, m.intent]), [['needs-recheck', null, null], ['needs-recheck', null, null]], '退回登记清掉 merging 与 intent');
  assert.equal(g.f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 1);
  // 入队后重查 PR 失败（断线、进程退出）：恢复时按落盘的 merging 与实时 PR 对账，记下入队、停在对账，绝不重发合并。
  const d = approvedTwo(t);
  d.f.run('merge', { GH_MERGE: 'queue-down' }, 1);
  let m = d.f.ledger().members[0];
  assert.deepEqual([m.phase, m.intent.queued], ['merging', undefined]);
  rmSync(join(d.f.root, 'view-down'));
  assert.equal(d.f.run('merge').outputs.route, 'reconcile');
  m = d.f.ledger().members[0];
  assert.deepEqual([d.f.ledger().state, m.phase, m.intent.queued, m.merge], ['reconcile', 'merging', true, null]);
  assert.equal(d.f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 1, '不重发 gh pr merge');
  // gh 替身像真 gh 一样拒绝 pr view --json 不支持的字段。
  const strict = spawnSync(join(d.f.root, 'bin', 'gh'), ['pr', 'view', d.a.pr.url, '--json', 'state,mergeQueueEntry'], { env: d.f.env, encoding: 'utf8' });
  assert.equal(strict.status, 1);
  assert.match(strict.stderr, /Unknown JSON field: "mergeQueueEntry"/);
});

test('合并后落点只尽力记下：目标分支已前进或读不到父提交，首仓都照常同步、跑完挂点，再推进第二仓完成合并，不停在确认卡', t => {
  for (const [parent, firstParent, baseDrift] of [[sha('e'), sha('e'), true], ['', undefined, undefined]]) {
    const { f, a, b } = approvedTwo(t), why = JSON.stringify(parent);
    f.answerSync(null);
    f.files.parents[sha('m1')] = parent;
    assert.deepEqual([f.run('merge').outputs.route, f.ledger().state, f.ledger().reconcileSeq], ['hooks', 'approved', undefined], why);
    const first = f.ledger().members[0];
    assert.deepEqual([first.merge.oid, first.merge.firstParent, first.merge.baseDrift, first.merge.hold, first.status], [sha('m1'), firstParent, baseDrift, undefined, 'merged'], why);
    // 首仓：本机同步、挂点做完，cursor 才推进到第二仓。
    const sync = f.run('hook-next').outputs;
    assert.deepEqual([sync.route, sync.member, sync.commit], ['sync', a.runId, sha('m1')], why);
    f.run('sync-done', { MEMBER: a.runId, RESULT: 'up-to-date' });
    const hook = f.run('hook-next').outputs;
    assert.deepEqual([hook.route, hook.member, hook.hook], ['run', a.runId, 'deploy'], why);
    f.run('hook-done', { RUNS: JSON.stringify([{ workflow: 'deploy', runId: 'child-1', state: 'succeeded' }]) });
    assert.equal(f.run('hook-next').outputs.route, 'merge', why);
    assert.deepEqual([f.ledger().cursor, f.ledger().members[0].status, f.ledger().members[0].localSync.result], [1, 'done', 'up-to-date'], why);
    // 第二仓实际合并。
    assert.equal(f.run('merge').outputs.route, 'hooks', why);
    assert.deepEqual(f.ledger().members.map(m => [m.status, m.merge?.oid]), [['done', sha('m1')], ['merged', sha('m7')]], why);
    assert.deepEqual(f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').map(c => c[4]), ['github.com/acme/coda', 'github.com/acme/ui'], why);
    assert.equal(f.run('hook-next').outputs.member, b.runId, why);
  }
  // rebase 两个提交：按重放链首个提交的父提交核对，不把最后一个提交的首父误报为漂移。
  const h = fixture(t);
  h.discover(snapshot());
  const r = h.add({ ...ready('simple-1'), method: 'rebase' });
  h.files.prs[r.pr.url].commits = [{ oid: sha('3') }, { oid: sha('4') }];
  Object.assign(h.files.parents, { [sha('m1')]: sha('6'), [sha('6')]: sha('b') });
  h.register(r.runId);
  h.sign({});
  h.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  assert.equal(h.run('merge').outputs.route, 'hooks');
  assert.deepEqual([h.ledger().members[0].merge.firstParent, h.ledger().members[0].merge.baseDrift], [sha('b'), false]);
  assert.ok(h.calls().some(c => c[0] === 'gh' && c[2] === 'merge' && c.includes('--rebase')));
});

test('兼容旧版运行：台账遗留 merge.hold 仍停在确认卡，「再查一次」记下 confirmed 放行；「退回登记，重跑检查」后重新签署，合并后续仓前先回到它', t => {
  // 旧版在合并时目标分支前进后写下 merge.hold 并停在确认卡（升级后接着答这张卡）。
  const legacy = () => {
    const g = approvedTwo(t);
    assert.equal(g.f.run('merge').outputs.route, 'hooks');
    const l = g.f.ledger();
    Object.assign(l.members[0].merge, { firstParent: sha('e'), baseDrift: true, hold: `合并时目标分支已从核对的 ${sha('b')} 前进到 ${sha('e')}` });
    Object.assign(l, { state: 'reconcile', reconcileSeq: 1 });
    writeFileSync(join(g.f.artifacts, 'deliver.json'), JSON.stringify(l));
    return g;
  };
  const { f } = legacy();
  assert.equal(f.run('hook-next').outputs.route, 'merge', '停着时不跑本仓挂点');
  const held = f.run('merge').outputs;
  assert.deepEqual([held.route, held.hold], ['reconcile', '2']);
  assert.match(held.problem, /coda 的 PR https:\/\/github\.com\/acme\/coda\/pull\/1 已合并为 (m1){20}，旧版流程因「合并时目标分支已从核对的 b{40} 前进到 e{40}」把它停在这里.*点「再查一次」继续/);
  assert.equal(f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 1);
  assert.equal(f.answer('reconcile', { choice: 'retry' }).route, 'merge');
  assert.equal(f.run('merge').outputs.route, 'hooks');
  const first = f.ledger().members[0];
  assert.equal(first.merge.hold, undefined);
  assert.match(first.merge.confirmed.problem, /前进到 e{40}/);
  assert.equal(f.run('hook-next').outputs.route, 'run');
  // 「退回登记，重跑检查」：保留已合的合并、不跑它的挂点，剩余成员须重跑门禁。
  const g = legacy();
  assert.equal(g.f.answer('reconcile', { choice: 'collect' }).route, 'collect');
  const l = g.f.ledger();
  assert.deepEqual(l.members.map(m => [m.status, Boolean(m.merge)]), [['merged', true], ['needs-recheck', false]]);
  assert.equal(l.members[0].selected[0].state, 'pending');
  assert.equal(g.f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 1);
  assert.match(g.f.run('context').outputs.text, /coda .*已合并 (m1){20}；⚠ 旧版流程把它停在确认卡上（合并时目标分支已从/);
  // 重新登记 B、批准 B：合并 B 之前钉回 A，停在 A 的确认卡，B 不合并。
  const renewed = g.f.add(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c'), attempt: 2 }));
  assert.equal(g.f.register(renewed.runId).route, 'sign');
  g.f.sign({ [renewed.runId]: [] });
  assert.equal(g.f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
  assert.equal(g.f.ledger().cursor, 1);
  const blocked = g.f.run('merge').outputs;
  assert.equal(blocked.route, 'reconcile');
  assert.match(blocked.problem, /coda 的 PR https:\/\/github\.com\/acme\/coda\/pull\/1 已合并为 (m1){20}，旧版流程因/);
  assert.deepEqual([g.f.ledger().cursor, g.f.ledger().state, g.f.ledger().members[1].merge], [0, 'reconcile', null]);
  assert.equal(g.f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 1, 'B 不合并');
  // 「再查一次」放行 A：先跑完 A 的挂点，再合并 B。
  g.f.answer('reconcile', { choice: 'retry' });
  assert.equal(g.f.run('merge').outputs.route, 'hooks');
  const hookA = g.f.run('hook-next').outputs;
  assert.deepEqual([hookA.route, hookA.member, hookA.hook], ['run', 'simple-1', 'deploy']);
  assert.equal(g.f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 1, '挂点做完前不合并 B');
  g.f.run('hook-done', { RUNS: '[]' });
  assert.equal(g.f.run('hook-next').outputs.route, 'merge');
  assert.equal(g.f.run('merge').outputs.route, 'hooks');
  assert.deepEqual(g.f.ledger().members.map(m => [m.status, m.merge?.oid]), [['done', sha('m1')], ['merged', sha('m7')]]);
});

test('签署与挂点成功步重放幂等：同一输入的 sign-record 不串写到下一仓，同一输入的 hook-done 不跳过下一项挂点', t => {
  const f = fixture(t);
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const a = f.add(ready('simple-1')), b = f.add(ready('simple-2', { project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  f.register(`${a.runId}\n${b.runId}`);
  const next = f.run('sign-next').outputs;
  assert.deepEqual([next.route, next.member, next.project], ['joiners', 'simple-1', 'p-coda']);
  const list = JSON.stringify([joiner('deploy', '部署'), joiner('notify', '通知')]);
  f.run('sign-record', { LIST: list, DIGEST: DIGEST('1') });
  f.run('sign-record', { LIST: list, DIGEST: DIGEST('1') });
  let l = f.ledger();
  assert.deepEqual(l.members.map(m => [m.id, m.optionsDigest, m.signed, m.offered?.length ?? null]), [['simple-1', DIGEST('1'), l.revision, 2], ['simple-2', null, null, null]], '重放只覆盖 A，不写到 B');
  const second = f.run('sign-next').outputs;
  assert.deepEqual([second.member, second.project], ['simple-2', 'p-ui']);
  f.run('sign-record', { LIST: '[]', DIGEST: DIGEST('2') });
  assert.equal(f.run('sign-next').outputs.route, 'card');
  f.run('sign-record', { MEMBER: 'nobody', LIST: '[]', DIGEST: DIGEST('3') }, 1);
  f.run('sign-card');
  f.answer('approval', { choice: 'approve', options: { o_0_0: true, o_0_1: true } }, { MODE: 'options' });
  f.run('merge');
  const hook = f.run('hook-next').outputs;
  assert.deepEqual([hook.member, hook.hook, hook.only], ['simple-1', 'deploy', '["deploy"]']);
  const runs = JSON.stringify([{ workflow: 'deploy', runId: 'child-1', state: 'succeeded' }]);
  f.run('hook-done', { RUNS: runs });
  f.run('hook-done', { RUNS: runs });
  l = f.ledger();
  assert.deepEqual(l.members[0].selected.map(h => [h.workflow, h.state, h.runs ?? null, h.running]), [['deploy', 'succeeded', JSON.parse(runs), undefined], ['notify', 'pending', null, undefined]], '重放不把下一项记为成功');
  assert.equal(f.run('hook-next').outputs.only, '["notify"]');
});

test('成员凭据按宿主的真实状态认「待交付」：运行 running、开着的 deliver / delivery 任务通过；已结束或开着的不是待交付都拒收', () => {
  const at = { runId: 'simple-1', deliveryId: RUN };
  const simple = record(ready('simple-1')), develop = record(ready('develop-1', { source: 'develop' }));
  assert.equal(readyOf(simple, at).error, undefined);
  assert.equal(readyOf(develop, { ...at, runId: 'develop-1' }).error, undefined);
  // 只有开着的任务（current 读不到时）也认。
  assert.equal(readyOf({ ...simple, status: { ...simple.status, current: [] } }, at).error, undefined);
  for (const [why, found] of [
    ['旧的 waiting 态', { ...simple, state: 'waiting' }],
    ['已结束', { ...simple, state: 'succeeded', status: { ...simple.status, state: 'succeeded', current: [], tasks: [{ step: 'deliver', state: 'done' }] } }],
    ['running 但开着的不是待交付', { ...simple, status: { ...simple.status, current: [{ node: 'problem' }], tasks: [{ step: 'problem', state: 'open' }] } }],
    ['待交付任务已答复', { ...simple, status: { ...simple.status, current: [], tasks: [{ step: 'deliver', state: 'done' }] } }],
    ['develop 停在 simple 的节点名', { ...develop, status: { ...develop.status, current: [{ node: 'deliver' }], tasks: [{ step: 'deliver', state: 'open' }] } }],
  ]) assert.match(readyOf(found, { ...at, runId: found.id }).error ?? '', /没有停在「待交付」/, why);
});

test('登记输错不存在的运行 ID：回到收集卡给出反馈供更正；宿主暂不可用照样让步骤失败', t => {
  const f = fixture(t);
  f.discover(snapshot());
  const a = f.add(ready('simple-1'));
  assert.equal(f.register('simple-typo').route, 'collect');
  assert.match(f.run('context').outputs.text, /登记没有通过：没有运行 simple-typo：核对成员运行 ID 后重新登记/);
  assert.equal(f.ledger().members.length, 0);
  const failed = f.run('register', { RESPONSE: JSON.stringify({ choice: 'register', note: 'unavailable' }) }, 1);
  assert.match(failed.stderr, /service_unavailable/);
  assert.equal(f.register(a.runId).route, 'sign');
});

// —— 6. 跨项目合并后流程 ——
test('run-workflows 在真实 merge.oid 上带 expectedOptions；只给 develop 成员的 preview-lane-reclaim 注入不可覆盖的 run，自己声明了 run 的 deploy 保留用户签署的值，simple 不注入', t => {
  const run = [{ id: 'run', label: '运行' }];
  const { f } = approvedTwo(t, { hooks: { 'develop-1': [joiner('deploy', '部署', run), joiner('preview-lane-reclaim', '回收', run)] }, inputs: { i_1_0_0: 'prod-42' } });
  // 卡上：deploy 的 run 照常是输入框，preview-lane-reclaim 的 run 不上卡。
  assert.deepEqual(cardOptions(f.ledger(), [1]).options, [{ id: 'o_1_0', name: '[1] ui: 部署', detail: 'github.com/acme/ui PR #7 · deploy', default: false, inputs: [{ id: 'i_1_0_0', label: '运行' }] }, { id: 'o_1_1', name: '[1] ui: 回收', detail: 'github.com/acme/ui PR #7 · preview-lane-reclaim', default: false }]);
  assert.deepEqual(f.ledger().members[1].selected.map(h => [h.workflow, h.inputs]), [['deploy', { run: 'prod-42' }], ['preview-lane-reclaim', {}]]);
  f.run('merge');
  const simple = f.run('hook-next').outputs;
  assert.deepEqual({ ...simple }, { route: 'run', member: 'simple-1', hook: 'deploy', project: 'p-coda', commit: sha('m1'), only: '["deploy"]', expected: DIGEST('1'), inputs: '{}' });
  f.run('hook-done', { RUNS: '[]' });
  assert.equal(f.run('hook-next').outputs.route, 'merge');
  f.run('merge');
  const develop = f.run('hook-next').outputs;
  assert.deepEqual([develop.project, develop.commit, develop.only, develop.expected], ['p-ui', sha('m7'), '["deploy"]', DIGEST('1')]);
  assert.deepEqual(JSON.parse(develop.inputs), { run: 'prod-42' }, 'deploy 用用户签署的 run');
  f.run('hook-done', { RUNS: '[]' });
  const reclaim = f.run('hook-next').outputs;
  assert.deepEqual([reclaim.only, JSON.parse(reclaim.inputs)], ['["preview-lane-reclaim"]', { run: 'develop-1' }]);
  const member = f.ledger().members[1];
  assert.deepEqual(hookInputs(member, { workflow: 'preview-lane-reclaim', inputs: { run: 'typed-on-card', note: 'x' } }), { run: 'develop-1', note: 'x' }, '不可覆盖');
  assert.deepEqual(hookInputs(member, { workflow: 'deploy', inputs: { run: 'typed-on-card' } }), { run: 'typed-on-card' });
  assert.deepEqual(hookInputs(f.ledger().members[0], { workflow: 'preview-lane-reclaim', inputs: { note: 'x' } }), { note: 'x' });
  f.run('hook-done', { RUNS: '[]' });
  assert.equal(f.run('hook-next').outputs.route, 'done');
  const summary = f.run('summary').outputs.text;
  assert.match(summary, /coda\*\* https:\/\/github\.com\/acme\/coda\/pull\/1 → m1m1/);
  assert.match(summary, /preview-lane-reclaim：已运行/);
  assert.match(summary, /acknowledge-merged/);
});

// —— 7. 挂点失败：先落盘原始错误与子运行，再判 binding_conflict ——
const BINDING = [{ executionId: 'e2', state: 'failed', error: '「合并后的流程」失败：项目 p-coda 在挂点 merged 的加入者已经变了（binding_conflict）', called: [] }];
const CHILD_FAILED = [{ executionId: 'e2', state: 'failed', error: '「合并后的流程」失败：调用的流程没有成功：通知（失败：「部署」失败：项目 p-ops 在挂点 merged 的加入者已经变了（binding_conflict））', called: [{ run: 'child-9', workflow: 'notify', state: 'failed' }] }];
const atNotify = t => {
  const { f } = approvedTwo(t, { hooks: { 'simple-1': [joiner('deploy', '部署'), joiner('notify', '通知')] } });
  f.run('merge');
  f.run('hook-next');
  f.run('hook-done', { RUNS: '[]' });
  assert.equal(f.run('hook-next').outputs.only, '["notify"]');
  return f;
};

test('合并后流程的真实子运行失败（期间插件更新了也一样）：保留原始错误与子运行 ID，停在挂点失败恢复，不走重签', t => {
  const f = atNotify(t);
  f.files.history['run-hook'] = CHILD_FAILED;
  const failed = f.run('hook-error').outputs;
  assert.equal(failed.route, 'failed');
  assert.match(failed.body, /调用的流程没有成功：通知（失败：.*binding_conflict））\n子运行：coda:\/\/workflow-runs\/child-9/);
  const hook = f.ledger().members[0].selected[1];
  assert.deepEqual([hook.state, hook.error, hook.run, hook.called], ['failed', CHILD_FAILED[0].error, 'child-9', CHILD_FAILED[0].called]);
  assert.notEqual(f.ledger().state, 'hooks-approval');
  assert.ok(!f.calls().some(c => c[0] === 'coda' && c[2] === 'run' && c[3]?.includes('child')), '不需要重列选项');
  assert.equal(f.answer('hook-stuck', { choice: 'skip', note: '' }).route, 'stuck');
  assert.equal(f.answer('hook-stuck', { choice: 'retry' }).route, 'next');
  assert.equal(f.run('hook-next').outputs.only, '["notify"]');
  // 重跑又失败：是 run-hook 的新实例。
  f.files.history['run-hook'] = [...CHILD_FAILED, { ...CHILD_FAILED[0], executionId: 'e4' }];
  assert.equal(f.run('hook-error').outputs.route, 'failed');
  assert.equal(f.ledger().members[0].selected[1].lastErrorExecution, 'e4');
  assert.equal(f.answer('hook-stuck', { choice: 'skip', note: '频道已下线' }).route, 'next');
  assert.equal(f.run('hook-next').outputs.route, 'merge');
  const skipped = f.ledger().members[0].selected.at(-1);
  assert.deepEqual([skipped.workflow, skipped.state, skipped.reason, skipped.run], ['notify', 'skipped', '频道已下线', 'child-9']);
});

test('真实 binding_conflict（没起子运行）：重列选项后停在重签卡展示差异，只重签未执行的动作，不重新合并；重列摘要没变按普通失败交回', t => {
  const f = atNotify(t);
  f.files.history['run-hook'] = BINDING;
  assert.equal(f.run('hook-error').outputs.route, 'rebind');
  assert.equal(f.ledger().members[0].selected[1].error, BINDING[0].error);
  const conflict = f.run('hook-failed', { LIST: JSON.stringify([joiner('notify', '通知', [{ id: 'channel', label: '频道' }])]), DIGEST: DIGEST('9') }).outputs;
  assert.equal(conflict.route, 'reapprove');
  assert.match(conflict.body, /签署时：sha256:1{64}，现在：sha256:9{64}/);
  assert.match(conflict.body, /已执行（保留）：deploy/);
  assert.match(conflict.body, /待重签：notify/);
  assert.deepEqual(JSON.parse(f.run('rebind-next').outputs.options), [{ id: 'o_0_0', name: '[1] coda: 通知', detail: 'github.com/acme/coda PR #1 · notify', default: false, inputs: [{ id: 'i_0_0_0', label: '频道' }] }]);
  assert.equal(f.ledger().state, 'hooks-approval');
  assert.equal(f.answer('rebind', { choice: 'approve', options: { o_0_0: true } }, { PAGE: '0' }).route, 'reapprove');
  assert.equal(f.answer('rebind', { choice: 'approve', options: { o_0_0: true }, inputs: { i_0_0_0: '#ops' } }, { PAGE: '0' }).route, 'next', '不超过 12 项时这一页就是批准卡');
  const next = f.run('hook-next').outputs;
  assert.deepEqual([next.only, next.expected, next.inputs], ['["notify"]', DIGEST('9'), '{"channel":"#ops"}']);
  const l = f.ledger();
  assert.deepEqual(l.members[0].selected.map(h => [h.workflow, h.state]), [['deploy', 'succeeded'], ['notify', 'pending']]);
  assert.equal(l.approvals.at(-1).kind, 'hooks');
  assert.equal(f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 1);
  // 再失败一次、重列的摘要没变：普通失败。
  f.run('hook-error');
  assert.equal(f.run('hook-failed', { LIST: '[]', DIGEST: DIGEST('9') }).outputs.route, 'failed');
  assert.equal(f.ledger().state, 'approved');
});

// —— 6（分页）. 单仓 13 个候选项 ——
test('单仓 13 个合并后流程：首次签署分两页配置后单卡批准；合并后绑定变了，重签各页只存配置，经最终清单卡（可返回修改）才批准；同一页重放不跳页', t => {
  const f = fixture(t);
  f.discover(snapshot());
  const a = f.add(ready('simple-1'));
  f.register(a.runId);
  assert.equal(f.sign({ [a.runId]: many(13) }).route, 'configure');
  const first = JSON.parse(f.run('configure-next').outputs.options);
  assert.equal(first.length, 12);
  assert.equal(protocolOptionsProblem(first), null);
  assert.equal(f.answer('configure-result', { choice: 'save', options: { o_0_0: true }, inputs: { i_0_0_0: '说明' } }, { PAGE: '0' }).route, 'next');
  assert.deepEqual(JSON.parse(f.run('configure-next').outputs.options).map(o => o.id), ['o_0_12']);
  f.answer('configure-result', { choice: 'save', options: { o_0_12: true } }, { PAGE: '1' });
  assert.equal(f.run('configure-next').outputs.route, 'card');
  assert.equal(f.answer('approval', { choice: 'approve' }, { MODE: 'list' }).route, 'merge');
  assert.deepEqual(f.ledger().members[0].selected.map(h => h.workflow), ['flow-0', 'flow-12']);
  f.run('merge');
  assert.equal(f.run('hook-next').outputs.only, '["flow-0"]');
  f.files.history['run-hook'] = BINDING;
  assert.equal(f.run('hook-error').outputs.route, 'rebind');
  assert.equal(f.run('hook-failed', { LIST: JSON.stringify(many(13)), DIGEST: DIGEST('9') }).outputs.route, 'reapprove');
  const rebind = (page, options) => f.answer('rebind', { choice: 'approve', options }, { PAGE: page }).route;
  const page1 = f.run('rebind-next').outputs;
  assert.deepEqual([page1.route, page1.page, JSON.parse(page1.options).length], ['page', '0', 12]);
  assert.equal(protocolOptionsProblem(JSON.parse(page1.options)), null);
  assert.match(page1.body, /这里只保存配置，全部配完后再统一批准/);
  assert.equal(rebind('0', { o_0_1: true }), 'page');
  assert.equal(rebind('0', { o_0_1: true }), 'page', '同一页重放：覆盖同一页，不提前完成');
  const page2 = f.run('rebind-next').outputs;
  assert.deepEqual([page2.page, JSON.parse(page2.options).map(o => o.id)], ['1', ['o_0_12']]);
  assert.equal(rebind('1', { o_0_12: true }), 'page');
  assert.equal(f.ledger().approvals.at(-1).kind, 'stage', '配完各页还没批准');
  const final = f.run('rebind-next').outputs;
  assert.equal(final.route, 'card');
  assert.match(final.body, /重签的合并后动作清单（批准后才运行）：flow-1；flow-12/);
  // 返回修改：从第一页重配。
  assert.equal(f.answer('rebind-final', { choice: 'revise' }).route, 'page');
  assert.equal(f.run('rebind-next').outputs.page, '0');
  rebind('0', { o_0_2: true });
  rebind('1', {});
  assert.match(f.run('rebind-next').outputs.body, /清单（批准后才运行）：flow-2$/);
  assert.equal(f.answer('rebind-final', { choice: 'approve' }).route, 'next');
  assert.equal(f.answer('rebind-final', { choice: 'approve' }).route, 'next', '重放不重复记批准');
  const l = f.ledger();
  assert.deepEqual(l.members[0].selected.map(h => [h.workflow, h.state]), [['flow-0', 'skipped'], ['flow-12', 'skipped'], ['flow-2', 'pending']]);
  assert.deepEqual([l.approvals.filter(x => x.kind === 'hooks').length, l.approvals.at(-1).payload.selected], [1, [{ workflow: 'flow-2', inputs: {} }]]);
  assert.deepEqual([f.run('hook-next').outputs.only, l.members[0].optionsDigest], ['["flow-2"]', DIGEST('9')]);
});

// —— #11 同一次挂点失败重放 ——
test('同一 executionId 的挂点失败重放两次只入账一次：不污染下一条挂点，最后一条重放也不崩溃', t => {
  const { f } = approvedTwo(t, { hooks: { 'simple-1': [joiner('deploy', '部署'), joiner('notify', '通知')] } });
  f.run('merge');
  assert.equal(f.run('hook-next').outputs.only, '["deploy"]');
  f.files.history['run-hook'] = [{ ...CHILD_FAILED[0], executionId: 'e2' }];
  const once = f.run('hook-error').outputs, twice = f.run('hook-error').outputs;
  assert.deepEqual(twice, once);
  let [deploy, notify] = f.ledger().members[0].selected;
  assert.deepEqual([deploy.state, deploy.lastErrorExecution, deploy.run], ['failed', 'e2', 'child-9']);
  assert.deepEqual(notify, { workflow: 'notify', inputs: {}, state: 'pending' });
  f.answer('hook-stuck', { choice: 'skip', note: '先不部署' });
  assert.equal(f.run('hook-next').outputs.only, '["notify"]');
  f.files.history['run-hook'] = [...f.files.history['run-hook'], { ...BINDING[0], executionId: 'e3' }];
  assert.equal(f.run('hook-error').outputs.route, 'rebind');
  assert.equal(f.run('hook-error').outputs.route, 'rebind', '最后一条挂点重放：复用记录，不因没有下一条而崩溃');
  [deploy, notify] = f.ledger().members[0].selected;
  assert.deepEqual([deploy.state, deploy.lastErrorExecution, notify.state, notify.lastErrorExecution], ['skipped', 'e2', 'failed', 'e3']);
});

// —— 8. 分阶段依赖发布 ——
// 成员合并后由 GitHub Actions 发布：fixture 里登记一条 headSha 为它合并提交、成功完成的运行。
const published = (f, runIdNumber, repo, headSha, { conclusion = 'success', workflowName = 'Publish', createdAt = '2026-06-01T00:00:00Z', startedAt = createdAt, updatedAt = '2026-07-02T00:00:00Z' } = {}) => {
  f.files.actions[`${runIdNumber}@${repo}`] = { headSha, status: 'completed', conclusion, workflowName, name: workflowName, createdAt, startedAt, updatedAt };
};
const receipt = (member, integrity, sourceRun, pkg = '@acme/ui') => JSON.stringify({ member, package: pkg, version: '2.0.0', integrity, sourceRun });

test('分阶段依赖发布：本阶段做完等 npm-published 回执，核实成员已合并、sourceRun 出自它的合并提交、integrity 一致；后续成员作废旧凭据，须重跑门禁并重签', t => {
  const f = fixture(t);
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const up = f.add(ready('simple-up', { project: 'p-ui', repo: 'github.com/acme/ui', number: 3, head: sha('c') })), down = f.add(ready('simple-down', { head: sha('a') }));
  const plan = { stages: [{ members: [up.runId], after: [{ kind: 'npm-published', member: up.runId, package: '@acme/ui', version: '2.0.0' }] }, { members: [down.runId] }] };
  assert.equal(f.register(JSON.stringify(plan)).route, 'sign');
  const card = f.sign({ [up.runId]: [] });
  assert.match(card.body, /第 1\/2 阶段/);
  assert.match(card.body, /依赖发布前置（不可取消）\n- 合并 ui 后等 npm 发布 @acme\/ui@2\.0\.0/);
  assert.match(card.body, /后续阶段须更新 pin、重跑门禁并另行批准，本次签署仅覆盖本阶段成员：\n- 阶段 2：coda/);
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  assert.deepEqual(f.ledger().approvals[0].payload.members.map(m => m.run), ['simple-up'], '后续阶段旧 head 不进入本阶段可执行集合');
  f.run('merge');
  assert.equal(f.run('hook-next').outputs.route, 'release');
  assert.match(f.run('release-ask').outputs.text, /@acme\/ui@2\.0\.0（由成员 simple-up「ui」的合并发布）/);
  const oid = f.ledger().members[0].merge.oid;
  f.files.npm['@acme/ui@2.0.0 dist.integrity'] = 'sha512-real';
  published(f, '501', 'github.com/acme/ui', sha('0'));
  published(f, '502', 'github.com/acme/ui', oid, { conclusion: 'failure' });
  published(f, '503', 'github.com/acme/ui', oid);
  // 同一合并提交上无关的成功检查（CI、Check）不是发布运行；npm 上的版本早于运行开始就已存在，也不是这次发布的。
  published(f, '504', 'github.com/acme/ui', oid, { workflowName: 'CI' });
  published(f, '505', 'github.com/acme/ui', oid, { workflowName: 'Check' });
  f.files.npm['@acme/ui@2.0.0 time --json'] = JSON.stringify({ created: '2025-01-01T00:00:00Z', '2.0.0': '2026-07-01T00:00:00Z' });
  published(f, '506', 'github.com/acme/ui', oid, { createdAt: '2026-08-01T00:00:00Z' });
  const refused = (note, pattern) => { const out = f.answer('release', { choice: 'published', note }); assert.equal(out.route, 'release'); assert.match(out.feedback, pattern); };
  refused(receipt(up.runId, 'sha512-real', '501'), /GitHub Actions 运行 501 不是 github\.com\/acme\/ui 在 .* 上成功完成的运行/);
  refused(receipt(up.runId, 'sha512-real', '502'), /502/);
  refused(receipt(up.runId, 'sha512-real', 'coda-run-x'), /Coda 运行 coda-run-x 不是项目 p-ui/);
  refused(receipt(down.runId, 'sha512-real', '503'), /须恰有一份回执，member 写发布它的成员/);
  refused(receipt(up.runId, 'sha512-fake', '503'), /integrity/);
  refused(receipt(up.runId, 'sha512-real', '504'), /GitHub Actions 运行 504（CI）不是发布流程/);
  refused(receipt(up.runId, 'sha512-real', '505'), /（Check）不是发布流程/);
  refused(receipt(up.runId, 'sha512-real', '506'), /发布时间 2026-07-01T00:00:00Z 不在运行 506 的起止（2026-08-01T00:00:00Z – 2026-07-02T00:00:00Z）之间（允许晚于运行结束最多 15 分钟，截止 2026-07-02T00:15:00.000Z）/);
  // 本机 Coda 运行也可作来源：项目、提交对得上、是发布流程、成功结束，且版本在它运行期间发出。
  const codaRun = (id, workflow, startedAt = '2026-06-30T00:00:00Z') => { f.files.runs[id] = { id, local: true, project: 'p-ui', plugin: null, workflow, state: 'succeeded',
    spec: { project: 'p-ui', workflow, commit: oid }, status: { state: 'succeeded', startedAt, finishedAt: '2026-07-02T00:00:00Z' } }; };
  codaRun('check-1', 'check');
  refused(receipt(up.runId, 'sha512-real', 'check-1'), /Coda 运行 check-1（check）不是发布流程/);
  codaRun('publish-0', 'publish', '2026-07-01T12:00:00Z');
  refused(receipt(up.runId, 'sha512-real', 'publish-0'), /不在运行 publish-0 的起止/);
  codaRun('publish-1', 'publish');
  assert.equal(f.answer('release', { choice: 'published', note: receipt(up.runId, 'sha512-real', 'publish-1') }).route, 'collect');
  const l = f.ledger();
  assert.deepEqual({ ...l.stages[0].receipts[0], observedAt: undefined }, { stage: l.stages[0].id, member: 'simple-up', package: '@acme/ui', version: '2.0.0', integrity: 'sha512-real', sourceRun: 'publish-1', observedAt: undefined });
  assert.deepEqual([l.state, l.members[1].status, l.members[1].invalidated.reason], ['collecting', 'needs-recheck', 'release']);
  // 旧授权失效：直接合并下游被拒；同一份旧 (runId, attempt) 重新登记也被拒，须重跑门禁交出新代次。
  assert.equal(f.run('merge').outputs.route, 'collect');
  assert.ok(!f.calls().some(c => c[0] === 'gh' && c[2] === 'merge' && c[5] === '1'));
  assert.equal(f.register(down.runId).route, 'collect');
  assert.match(f.run('context').outputs.text, /simple-down 仍是作废的旧凭据（attempt 1、.*依赖发布后/);
  // 原 head 重跑一次门禁：attempt 更高、门禁也在发布回执之后完成，仍是没更新 pin 的旧提交，不收。
  f.add(ready('simple-down', { head: sha('a'), attempt: 2 }), '2999-01-01T00:00:00.000Z');
  assert.equal(f.register(down.runId).route, 'collect');
  assert.match(f.run('context').outputs.text, /simple-down 仍是依赖发布前的 head a{40}：更新 pin 提交新 head 后重跑门禁再登记/);
  // 换了新 head，但门禁在发布回执之前就完成了：不收。
  f.add(ready('simple-down', { head: sha('9'), attempt: 3 }), '2026-01-01T00:00:00.000Z');
  assert.equal(f.register(down.runId).route, 'collect');
  assert.match(f.run('context').outputs.text, /simple-down 的门禁在依赖发布回执（.*）之前就完成了（2026-01-01T00:00:00\.000Z）/);
  const pinned = f.add(ready('simple-down', { head: sha('9'), attempt: 4 }), '2999-01-01T00:00:00.000Z');
  f.discover({ ...snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })), members: [member('coda', { mapping: 'entry', head: sha('9') }),
    member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })] });
  assert.equal(f.register(pinned.runId).route, 'sign');
  // 批准卡写明更新后的新 head 与前置发布回执。
  assert.match(f.sign({ [pinned.runId]: [] }).body, new RegExp(`依赖发布后更新：head ${sha('a')} → ${sha('9')}；前置发布回执：@acme/ui@2\\.0\\.0（integrity sha512-real，来源 publish-1，核验于 `));
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.run('hook-next').outputs.route, 'done');
});

test('发布回执绑定声明成员：两个成员声明同一包版本时不能共用一份回执；台账里 after 成员没有合并提交时不收', t => {
  const f = fixture(t);
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const a = f.add(ready('simple-1')), b = f.add(ready('simple-2', { project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  const after = [a, b].map(m => ({ kind: 'npm-published', member: m.runId, package: '@acme/ui', version: '2.0.0' }));
  f.register(JSON.stringify({ stages: [{ members: [a.runId, b.runId], after }] }));
  f.sign({});
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  f.run('merge'); f.run('hook-next'); f.run('merge');
  assert.equal(f.run('hook-next').outputs.route, 'release');
  const [oidA, oidB] = f.ledger().members.map(m => m.merge.oid);
  f.files.npm['@acme/ui@2.0.0 dist.integrity'] = 'sha512-real';
  f.files.npm['@acme/ui@2.0.0 time --json'] = JSON.stringify({ '2.0.0': '2026-07-01T00:00:00Z' });
  published(f, '601', 'github.com/acme/coda', oidA);
  published(f, '602', 'github.com/acme/ui', oidB);
  const send = note => f.answer('release', { choice: 'published', note });
  assert.match(send(receipt(a.runId, 'sha512-real', '601')).feedback, /成员 simple-2）须恰有一份回执/);
  // b 借 a 的发布运行：在 b 的仓库与合并提交上核实不了。
  assert.match(send([receipt(a.runId, 'sha512-real', '601'), receipt(b.runId, 'sha512-real', '601')].join('\n')).feedback, /GitHub Actions 运行 601 不是 github\.com\/acme\/ui/);
  // 台账被改成 after 成员没有合并提交：不收。
  const l = f.ledger(); l.members[1].merge = null; writeFileSync(join(f.artifacts, 'deliver.json'), JSON.stringify(l));
  assert.match(send([receipt(a.runId, 'sha512-real', '601'), receipt(b.runId, 'sha512-real', '602')].join('\n')).feedback, /成员 simple-2 还没有完成合并/);
  l.members[1].merge = { oid: oidB }; writeFileSync(join(f.artifacts, 'deliver.json'), JSON.stringify(l));
  assert.equal(send([receipt(a.runId, 'sha512-real', '601'), receipt(b.runId, 'sha512-real', '602')].join('\n')).route, 'done');
  assert.deepEqual(f.ledger().stages[0].receipts.map(r => [r.member, r.sourceRun]), [['simple-1', '601'], ['simple-2', '602']]);
});

// —— #5 阶段身份与 after 归属 ——
test('阶段内 A 已合、B 冲突退回且 after 依赖 B：重新登记 B 回到同一阶段并更正还没核验的 after.workflow，先合 B 再等 B 按 Ship 发布', t => {
  const f = fixture(t);
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const a = f.add(ready('simple-1')), b = f.add(ready('simple-2', { project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  f.register(JSON.stringify({ stages: [{ members: [a.runId, b.runId], after: [{ kind: 'npm-published', member: b.runId, package: '@acme/ui', version: '2.0.0' }] }] }));
  const stageId = f.ledger().stages[0].id;
  f.sign({});
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  f.run('merge');
  assert.equal(f.run('hook-next').outputs.route, 'merge', 'A 做完还没到发布等待：B 还没合');
  assert.equal(f.run('merge', { GH_MERGE: 'fail' }).outputs.route, 'collect');
  const renewed = f.add(ready('simple-2', { project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('d'), attempt: 2 }));
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('d') })));
  const ship = { kind: 'npm-published', member: b.runId, package: '@acme/ui', version: '2.0.0', workflow: 'Ship' };
  assert.equal(f.register(JSON.stringify({ stages: [{ members: [renewed.runId], after: [ship] }] })).route, 'sign');
  const l = f.ledger();
  assert.deepEqual([l.stages.length, l.stages[0].id, l.stages[0].members, l.stages[0].after, l.cursor], [1, stageId, ['simple-1', 'simple-2'], [ship], 1]);
  assert.match(f.sign({}).body, /合并 ui 后等 npm 发布 @acme\/ui@2\.0\.0（发布流程：Ship）/);
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  assert.deepEqual(f.ledger().approvals.at(-1).payload.after, [ship]);
  assert.equal(f.run('merge').outputs.route, 'hooks');
  const oid = f.ledger().members[1].merge.oid;
  assert.equal(oid, sha('m7'));
  assert.equal(f.run('hook-next').outputs.route, 'release');
  assert.match(f.run('release-ask').outputs.text, /成员 simple-2「ui」/);
  f.files.npm['@acme/ui@2.0.0 dist.integrity'] = 'sha512-real';
  f.files.npm['@acme/ui@2.0.0 time --json'] = JSON.stringify({ '2.0.0': '2026-07-01T00:00:00Z' });
  published(f, '701', 'github.com/acme/ui', oid);
  published(f, '702', 'github.com/acme/ui', oid, { workflowName: 'Ship' });
  const send = run => f.answer('release', { choice: 'published', note: receipt(b.runId, 'sha512-real', run) });
  assert.match(send('701').feedback, /（Publish）不是声明的发布流程 Ship/);
  assert.equal(send('702').route, 'done');
});

// —— #1 非环境会话的挂点边界 ——
test('非环境会话登记两个项目：只在发起项目列出并运行合并后流程，非发起项目跳过挂点、照常合并', t => {
  const f = plainFixture(t);
  f.run('plain');
  const a = f.add(ready('simple-1')), b = f.add(ready('simple-2', { project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  assert.equal(f.register(`${a.runId}\n${b.runId}`).route, 'sign');
  const joiners = [];
  for (;;) {
    const next = f.run('sign-next').outputs;
    if (next.route !== 'joiners') break;
    joiners.push(next.project);
    f.run('sign-record', { LIST: JSON.stringify([joiner('deploy', '部署')]), DIGEST: DIGEST('1') });
  }
  assert.deepEqual(joiners, ['p-coda'], '宿主不许非发起项目的跨项目挂点：不调用 hook-joiners');
  assert.deepEqual(f.ledger().members.map(m => [m.offered, m.optionsDigest]), [[[joiner('deploy', '部署')], DIGEST('1')], [[], null]]);
  const card = f.run('sign-card').outputs;
  assert.deepEqual(JSON.parse(card.options).map(o => o.id), ['o_0_0']);
  assert.match(card.body, /\*\*github\.com\/acme\/ui\*\* PR #7（ui，[\s\S]*非环境会话跳过非发起项目的合并后挂点；需跨仓挂点请从多仓环境会话发起交付/);
  f.answer('approval', { choice: 'approve', options: { o_0_0: true } }, { MODE: 'options' });
  f.run('merge');
  assert.deepEqual([f.run('hook-next').outputs.project, f.run('hook-next').outputs.commit], ['p-coda', sha('m1')]);
  f.run('hook-done', { RUNS: '[]' });
  assert.equal(f.run('hook-next').outputs.route, 'merge');
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.run('hook-next').outputs.route, 'done');
  assert.deepEqual(f.ledger().members[1].selected, []);
  assert.match(f.run('summary').outputs.text, /非环境会话跳过非发起项目的挂点/);
});

// —— #3 阻塞仓与没登记的有改动仓 ——
test('环境里有被阻塞的仓、或有改动的仓没登记进任何阶段：不进入签署，留在收集', t => {
  const f = fixture(t);
  const ui = member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') });
  const a = f.add(ready('simple-1'));
  for (const extra of [member('lib', { ...gone, disposition: 'blocked' }), member('lib', { dirty: true, disposition: 'blocked', reasons: ['DIRTY'] }),
    member('lib', { mapping: 'ambiguous', projectId: null, candidates: [{ id: 'x', name: 'X' }, { id: 'y', name: 'Y' }], disposition: 'blocked', reasons: ['AMBIGUOUS_PROJECT'] })]) {
    f.discover(snapshot(extra));
    assert.equal(f.register(a.runId).route, 'collect');
    assert.match(f.run('context').outputs.text, /环境里还有被阻塞的仓：lib/);
  }
  f.discover(snapshot(ui));
  assert.equal(f.register(a.runId).route, 'collect');
  assert.match(f.run('context').outputs.text, /有改动的仓没有登记进任何阶段（.*）：ui c{40}/);
  assert.equal(f.ledger().members.length, 0);
  f.discover(snapshot(unchanged('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }] })));
  assert.equal(f.register(a.runId).route, 'sign');
});

test('已合并的仓盘面又出现新的 head：旧的已合并记录不覆盖它，直到为新 head 登记未合并的新凭据', t => {
  const f = fixture(t);
  const ui = member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') });
  f.discover(snapshot(ui));
  const a = f.add(ready('simple-1')), b = f.add(ready('simple-2', { project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  f.register(`${a.runId}\n${b.runId}`);
  f.sign({});
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  f.run('merge'); f.run('hook-next');
  assert.equal(f.run('merge', { GH_MERGE: 'fail' }).outputs.route, 'collect');
  const renewed = f.add(ready('simple-2', { project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c'), attempt: 2 }));
  // 盘面没变（coda 仍在已合并的 H1）：已合并的记录覆盖它。
  f.discover(snapshot(ui));
  assert.equal(f.register(renewed.runId).route, 'sign');
  f.answer('register', { choice: 'rescan' });
  // coda 又有了新的 H2：不能沿用 H1 的已合并记录。
  f.discover({ ...snapshot(ui), members: [member('coda', { mapping: 'entry', head: sha('2') }), ui] });
  assert.equal(f.register(renewed.runId).route, 'collect');
  assert.match(f.run('context').outputs.text, /有改动的仓没有登记进任何阶段（已合并的旧记录、停在别的 head 的凭据都不覆盖盘面的 head）：coda 2{40}/);
  const next = f.add(ready('simple-3', { number: 5, head: sha('2') }));
  assert.equal(f.register(`${renewed.runId}\n${next.runId}`).route, 'sign');
  assert.deepEqual(f.ledger().members.map(m => [m.id, Boolean(m.merge)]), [['simple-1', true], ['simple-2', false], ['simple-3', false]]);
});

// —— #8 设备验收按阶段 ——
test('同仓两条 PR 分处两个阶段且开了设备验收：按当前阶段的（仓库, head）验收，下一阶段签署前再验收一次', t => {
  const f = fixture(t);
  f.discover(snapshot());
  const one = f.add(ready('simple-1')), two = f.add(ready('simple-2', { number: 2, head: sha('d') }));
  assert.equal(f.answer('register', { choice: 'register', note: JSON.stringify({ stages: [{ members: [one.runId] }, { members: [two.runId] }] }) }, { DEVICES: 'true' }).route, 'acceptance');
  assert.equal(f.run('acceptance-heads').outputs.text, `github.com/acme/coda ${sha('a')}`);
  const install = head => f.answer('preview', { choice: 'installed', note: `github.com/acme/coda ${head}` });
  assert.equal(install(sha('d')).route, 'preview', '下一阶段的 head 不是当前阶段的验收对象');
  assert.equal(install(sha('a')).route, 'device');
  assert.deepEqual(f.ledger().members.map(m => m.acceptance?.head ?? null), [null, null], '给出结论前不算验收');
  f.run('device-card');
  assert.equal(f.answer('device', { choice: 'yes' }).route, 'passed');
  assert.deepEqual(f.ledger().members.map(m => m.acceptance?.head ?? null), [sha('a'), null]);
  assert.match(f.sign({}).body, new RegExp(`设备验收：验收了 ${sha('a')}`));
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  f.run('merge');
  assert.equal(f.run('hook-next', { DEVICES: 'true' }).outputs.route, 'acceptance');
  assert.equal(f.run('acceptance-heads').outputs.text, `github.com/acme/coda ${sha('d')}`);
  assert.equal(install(sha('a')).route, 'preview', '已合并的上一阶段 head 不算');
  assert.equal(install(sha('d')).route, 'device');
  f.run('device-card');
  f.answer('device', { choice: 'yes' });
  assert.equal(f.ledger().members[1].acceptance.stage, f.ledger().stages[1].id);
  assert.match(f.sign({}).body, new RegExp(`第 2/2 阶段[\\s\\S]*设备验收：验收了 ${sha('d')}`));
});

// —— 收尾：#3 simple 凭据精确核对 head、#9 发布时间查不成、#11 认不出失败项 ——
test('快照出现新 head 时，停在旧 head 的未合并凭据（simple 与 develop）都不覆盖它；换成新 head 的凭据才通过；冻结工作树没有改动时独立泳道 develop 照常登记', t => {
  const f = fixture(t);
  const ui = head => member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head });
  f.discover(snapshot(ui(sha('2'))));
  const a = f.add(ready('simple-1'));
  const stale = f.add(ready('simple-2', { project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  assert.equal(f.register(`${a.runId}\n${stale.runId}`).route, 'collect');
  assert.match(f.run('context').outputs.text, /停在别的 head 的凭据都不覆盖盘面的 head）：ui 2{40}/);
  const fresh = f.add(ready('simple-3', { project: 'p-ui', repo: 'github.com/acme/ui', number: 8, head: sha('2') }));
  assert.equal(f.register(`${a.runId}\n${fresh.runId}`).route, 'sign');
  // ui 的冻结工作树有提交 2：只登记同项目、head 是 c 的 develop 会把这个提交静默顶掉，拒收并指引走 simple 交接或同步工作树后重扫。
  const lane = f.add(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 9, head: sha('c') }));
  assert.equal(f.register(`${a.runId}\n${lane.runId}`).route, 'collect');
  const text = f.run('context').outputs.text;
  assert.match(text, /ui 有冻结工作树提交 2{40}，登记的 develop 成员 develop-1 的 head 是 c{40}/);
  assert.match(text, /按 simple 交接.*改走独立 develop 泳道，请确认这些改动已进入那条 PR，清理或同步工作树后选「重新扫描」/);
  // 同项目另有 simple 覆盖了提交 2 也不行：develop 换了 head 的 PR 同样会顶掉它。
  assert.equal(f.register(JSON.stringify({ stages: [{ members: [a.runId, fresh.runId] }, { members: [lane.runId] }] })).route, 'collect');
  assert.match(f.run('context').outputs.text, /登记的 develop 成员 develop-1 的 head 是 c{40}/);
  // develop 的 PR head 就是冻结工作树的提交：覆盖。
  const same = f.add(ready('develop-2', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 10, head: sha('2') }));
  assert.equal(f.register(`${a.runId}\n${same.runId}`).route, 'sign');
  // 冻结工作树没有改动（unchanged）：独立泳道 develop 照常登记。
  f.answer('register', { choice: 'rescan' });
  f.discover(snapshot(unchanged('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }] })));
  assert.equal(f.register(`${a.runId}\n${lane.runId}`).route, 'sign');
});

test('npm view time 查询失败或返回的不是 JSON：发布时间核验暂未完成，留在发布等待，不放行', t => {
  const f = fixture(t);
  const ui = member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') });
  f.discover({ ...snapshot(), members: [unchanged('coda', { mapping: 'entry' }), ui] });
  const up = f.add(ready('simple-up', { project: 'p-ui', repo: 'github.com/acme/ui', number: 3, head: sha('c') }));
  f.register(JSON.stringify({ stages: [{ members: [up.runId], after: [{ kind: 'npm-published', member: up.runId, package: '@acme/ui', version: '2.0.0' }] }] }));
  f.sign({});
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  f.run('merge');
  assert.equal(f.run('hook-next').outputs.route, 'release');
  const oid = f.ledger().members[0].merge.oid;
  f.files.npm['@acme/ui@2.0.0 dist.integrity'] = 'sha512-real';
  published(f, '801', 'github.com/acme/ui', oid);
  const send = () => f.answer('release', { choice: 'published', note: receipt(up.runId, 'sha512-real', '801') });
  for (const answer of [undefined, 'not json']) {
    if (answer === undefined) delete f.files.npm['@acme/ui@2.0.0 time --json']; else f.files.npm['@acme/ui@2.0.0 time --json'] = answer;
    const out = send();
    assert.equal(out.route, 'release');
    assert.match(out.feedback, /发布时间暂未核验完成，请重试/);
    assert.equal(f.ledger().stages[0].receipts.length, 0);
  }
  f.files.npm['@acme/ui@2.0.0 time --json'] = JSON.stringify({ '2.0.0': '2026-07-01T00:00:00Z' });
  assert.equal(send().route, 'done');
});

test('节点历史读不到 executionId：失败记到正在运行的那一项；再调用一次认不出就不改台账，不会写到下一项', t => {
  const { f } = approvedTwo(t, { hooks: { 'simple-1': [joiner('deploy', '部署'), joiner('notify', '通知')] } });
  f.run('merge');
  assert.equal(f.run('hook-next').outputs.only, '["deploy"]');
  assert.equal(f.ledger().members[0].selected[0].running, true);
  f.files.history['run-hook'] = [{ state: 'failed', error: CHILD_FAILED[0].error, called: CHILD_FAILED[0].called }];
  assert.equal(f.run('hook-error').outputs.route, 'failed');
  const second = f.run('hook-error').outputs;
  assert.equal(second.route, 'failed');
  assert.match(second.body, /认不出是哪一项（节点历史读不到 executionId，也没有正在运行的挂点），台账没有改动/);
  const [deploy, notify] = f.ledger().members[0].selected;
  assert.deepEqual([deploy.state, deploy.running, deploy.run], ['failed', undefined, 'child-9']);
  assert.deepEqual(notify, { workflow: 'notify', inputs: {}, state: 'pending' });
  assert.equal(f.answer('hook-stuck', { choice: 'retry' }).route, 'next');
  assert.equal(f.run('hook-next').outputs.only, '["deploy"]');
  f.run('hook-done', { RUNS: '[]' });
  assert.deepEqual(f.ledger().members[0].selected.map(h => [h.workflow, h.state, h.running]), [['deploy', 'succeeded', undefined], ['notify', 'pending', undefined]]);
});

// —— 二次整体评审：入队态不丢账、阶段收尾与发布回执重放、发布来源严格核验、交接带冻结基线 ——
test('gh pr merge 退出非零但实时 PR 已入队：保留 merging 与 intent.queued 停在确认卡，不清凭据', t => {
  const { f } = approvedTwo(t);
  const out = f.run('merge', { GH_MERGE: 'queue-fail' }).outputs;
  assert.equal(out.route, 'reconcile');
  assert.match(out.problem, /已进入合并队列/);
  const l = f.ledger();
  assert.deepEqual([l.state, l.members[0].phase, l.members[0].intent.queued, l.members[0].status, l.members[1].status], ['reconcile', 'merging', true, 'approved', 'approved']);
});

test('入队态选「退回登记，重跑检查」：仍在队列里留在确认卡不丢账；期间已合并转正常记账；确认出队才退回登记', t => {
  const queuedLedger = () => { const g = approvedTwo(t); assert.equal(g.f.run('merge', { GH_MERGE: 'queue' }).outputs.route, 'reconcile'); return g; };
  // 仍在队列：留在确认卡，提示先移出合并队列或关闭自动合并。
  const { f, a } = queuedLedger();
  const held = f.answer('reconcile', { choice: 'collect' });
  assert.equal(held.route, 'reconcile');
  assert.match(held.problem, /仍在合并队列里（或自动合并仍开着），现在退回 GitHub 仍可能合并它，所以没有退回。先在 GitHub 把它移出合并队列或关闭自动合并，再点「退回登记，重跑检查」；或等它合并后点「再查一次」继续。/);
  let l = f.ledger();
  assert.deepEqual([l.state, l.members[0].phase, l.members[0].intent.queued, l.members[0].invalidated, l.members[1].status], ['reconcile', 'merging', true, undefined, 'approved']);
  // 选「退回登记，重跑检查」前 GitHub 已合并：照常记账，不退回。
  Object.assign(f.files.prs[a.pr.url], { state: 'MERGED', mergeQueueEntry: null, mergeCommit: { oid: sha('7') } });
  f.files.parents[sha('7')] = sha('b');
  const merged = f.answer('reconcile', { choice: 'collect' });
  assert.deepEqual([merged.route, merged.problem], ['hooks', '']);
  l = f.ledger();
  assert.deepEqual([l.state, l.members[0].merge.oid, l.members[0].status, l.members[1].status], ['approved', sha('7'), 'merged', 'approved']);
  assert.equal(f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 1, '不重发合并');
  // 实时确认已出队：才退回登记。
  const g = queuedLedger();
  delete g.f.files.prs[g.a.pr.url].mergeQueueEntry;
  assert.equal(g.f.answer('reconcile', { choice: 'collect' }).route, 'collect');
  assert.deepEqual(g.f.ledger().members.map(m => [m.status, m.phase, m.intent]), [['needs-recheck', null, null], ['needs-recheck', null, null]]);
  assert.match(g.f.run('context').outputs.text, /coda 的 PR https:\/\/github\.com\/acme\/coda\/pull\/1 在确认卡上选了「退回登记，重跑检查」，本轮合并已中止。/);
});

const releaseStage = (t, plan) => {
  const f = fixture(t), ui = member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') });
  const up = f.add(ready('simple-up', { project: 'p-ui', repo: 'github.com/acme/ui', number: 3, head: sha('c') })), down = f.add(ready('simple-down', { head: sha('a') }));
  // 只登记 ui 时 coda 没有改动，免得环境要求它也登记。
  const stages = plan(up, down), withDown = stages.stages.some(s => s.members.includes(down.runId));
  f.discover({ ...snapshot(), members: [withDown ? member('coda', { mapping: 'entry', head: sha('a') }) : unchanged('coda', { mapping: 'entry' }), ui] });
  assert.equal(f.register(JSON.stringify(stages)).route, 'sign');
  f.sign({});
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  f.run('merge');
  return { f, up, down };
};
const AFTER = up => [{ kind: 'npm-published', member: up.runId, package: '@acme/ui', version: '2.0.0' }];

test('阶段收尾落盘后重放 hook-next：最后一仓带 after 仍去等发布（不进 done），跨阶段签署仍去签署或设备验收（不误报未签署）', t => {
  const { f } = releaseStage(t, (up, down) => ({ stages: [{ members: [up.runId], after: AFTER(up) }, { members: [down.runId] }] }));
  assert.equal(f.run('hook-next').outputs.route, 'release');
  const cursor = f.ledger().cursor;
  assert.equal(f.run('hook-next').outputs.route, 'release', '重放不进 done');
  assert.deepEqual([f.ledger().state, f.ledger().cursor], ['releasing', cursor], 'cursor 不再前进');
  // 只有一个阶段、最后一仓带 after：重放同样仍去等发布。
  const solo = releaseStage(t, up => ({ stages: [{ members: [up.runId], after: AFTER(up) }] })).f;
  assert.equal(solo.run('hook-next').outputs.route, 'release');
  assert.equal(solo.run('hook-next').outputs.route, 'release');
  assert.equal(solo.ledger().state, 'releasing');
  // 跨阶段（无 after）：第一阶段收尾进入签署后重放。
  const g = releaseStage(t, (up, down) => ({ stages: [{ members: [up.runId] }, { members: [down.runId] }] })).f;
  assert.equal(g.run('hook-next').outputs.route, 'sign');
  assert.deepEqual([g.ledger().state, g.ledger().cursor], ['signing', 1]);
  assert.equal(g.run('hook-next').outputs.route, 'sign', '重放不落进 merge');
  assert.equal(g.run('hook-next', { DEVICES: 'true' }).outputs.route, 'acceptance');
  assert.deepEqual([g.ledger().state, g.ledger().cursor], ['signing', 1]);
});

test('release 回执落盘后用相同 STAGE 重放：照原出口返回，不报错、不重复作废', t => {
  const { f, up } = releaseStage(t, (up, down) => ({ stages: [{ members: [up.runId], after: AFTER(up) }, { members: [down.runId] }] }));
  assert.equal(f.run('hook-next').outputs.route, 'release');
  const { stage } = f.run('release-ask').outputs;
  assert.equal(stage, f.ledger().stages[0].id);
  const oid = f.ledger().members[0].merge.oid;
  f.files.npm['@acme/ui@2.0.0 dist.integrity'] = 'sha512-real';
  f.files.npm['@acme/ui@2.0.0 time --json'] = JSON.stringify({ '2.0.0': '2026-07-01T00:00:00Z' });
  published(f, '901', 'github.com/acme/ui', oid);
  const send = () => f.answer('release', { choice: 'published', note: receipt(up.runId, 'sha512-real', '901') }, { STAGE: stage });
  assert.deepEqual(send(), { feedback: '', route: 'collect' });
  const before = f.ledger();
  assert.deepEqual(send(), { feedback: '', route: 'collect' }, '重放照原出口');
  assert.deepEqual(f.ledger(), before, '不重复作废、不改回执');
  // 全部合完的单阶段：重放照样是 done。
  const solo = releaseStage(t, up => ({ stages: [{ members: [up.runId], after: AFTER(up) }] }));
  solo.f.run('hook-next');
  const only = solo.f.run('release-ask').outputs.stage;
  Object.assign(solo.f.files.npm, f.files.npm);
  published(solo.f, '901', 'github.com/acme/ui', solo.f.ledger().members[0].merge.oid);
  const again = () => solo.f.answer('release', { choice: 'published', note: receipt(solo.up.runId, 'sha512-real', '901') }, { STAGE: only }).route;
  assert.deepEqual([again(), again()], ['done', 'done']);
});

test('发布来源严格核验：GitHub 运行结束后才发布、npm 查不到发布时间、非本机 Coda 运行、spec.commit 冲突（outputs.commit 相同）都拒收', t => {
  const { f, up } = releaseStage(t, up => ({ stages: [{ members: [up.runId], after: AFTER(up) }] }));
  assert.equal(f.run('hook-next').outputs.route, 'release');
  const oid = f.ledger().members[0].merge.oid;
  f.files.npm['@acme/ui@2.0.0 dist.integrity'] = 'sha512-real';
  const send = run => f.answer('release', { choice: 'published', note: receipt(up.runId, 'sha512-real', run) });
  const refused = (run, pattern) => { const out = send(run); assert.equal(out.route, 'release', run); assert.match(out.feedback, pattern); assert.equal(f.ledger().stages[0].receipts.length, 0); };
  // 运行在 07-01 前就结束了，版本 07-01 才发布：不是这次运行发的。
  f.files.npm['@acme/ui@2.0.0 time --json'] = JSON.stringify({ '2.0.0': '2026-07-01T00:00:00Z' });
  published(f, '911', 'github.com/acme/ui', oid, { updatedAt: '2026-06-15T00:00:00Z' });
  refused('911', /发布时间 2026-07-01T00:00:00Z 不在运行 911 的起止（2026-06-01T00:00:00Z – 2026-06-15T00:00:00Z）之间（允许晚于运行结束最多 15 分钟，截止 2026-06-15T00:15:00.000Z）/);
  assert.ok(f.calls().some(c => c[0] === 'gh' && c[2] === 'view' && c[1] === 'run' && c[7] === 'headSha,status,conclusion,workflowName,name,createdAt,startedAt,updatedAt'));
  // npm 上查不到这个版本的发布时间：证据不足，留在发布等待。
  published(f, '912', 'github.com/acme/ui', oid);
  f.files.npm['@acme/ui@2.0.0 time --json'] = JSON.stringify({ created: '2025-01-01T00:00:00Z' });
  refused('912', /发布时间暂未核验完成，请重试/);
  f.files.npm['@acme/ui@2.0.0 time --json'] = JSON.stringify({ '2.0.0': '2026-07-01T00:00:00Z' });
  const codaRun = (id, over = {}, spec = {}, status = {}) => { f.files.runs[id] = { id, local: true, project: 'p-ui', plugin: null, workflow: 'publish', state: 'succeeded', ...over,
    spec: { project: 'p-ui', workflow: 'publish', commit: oid, ...spec }, status: { state: 'succeeded', startedAt: '2026-06-30T00:00:00Z', finishedAt: '2026-07-02T00:00:00Z', ...status } }; };
  codaRun('remote-1', { local: false });
  refused('remote-1', /Coda 运行 remote-1 不是项目 p-ui 在 .* 上成功结束的本机运行/);
  codaRun('conflict-1', {}, { commit: sha('9') }, { outputs: { commit: oid } });
  refused('conflict-1', /Coda 运行 conflict-1 不是项目 p-ui/);
  codaRun('no-time-1', {}, {}, { finishedAt: undefined });
  refused('no-time-1', /不在运行 no-time-1 的起止/);
  // spec.commit 为空时才按 outputs.commit 核对。
  codaRun('outputs-1', {}, { commit: null }, { outputs: { commit: oid } });
  assert.equal(send('outputs-1').route, 'done');
});

test('npm 异步处理宽限：发布时间可晚于运行结束最多 15 分钟（现场 70.4 秒、5 分 52 秒），下界与超出上界仍拒收，缺失或无效的结束时间不抛 RangeError', t => {
  // 运行 2026-06-01 ~ 2026-07-02T00:00:00Z（published 默认）；每个用例用全新阶段，成功会落盘回执。
  const END = '2026-07-02T00:00:00Z', endMs = Date.parse(END), GRACE = 15 * 60_000;
  const at = ms => new Date(endMs + ms).toISOString();
  const attempt = (time, { local = false, ...rest } = {}) => {
    const finishedAt = 'finishedAt' in rest ? rest.finishedAt : END; // 显式传 undefined 表示缺失，不套默认值
    const { f, up } = releaseStage(t, up => ({ stages: [{ members: [up.runId], after: AFTER(up) }] }));
    assert.equal(f.run('hook-next').outputs.route, 'release');
    const oid = f.ledger().members[0].merge.oid;
    f.files.npm['@acme/ui@2.0.0 dist.integrity'] = 'sha512-real';
    f.files.npm['@acme/ui@2.0.0 time --json'] = JSON.stringify({ '2.0.0': time });
    if (local) f.files.runs['pub-1'] = { id: 'pub-1', local: true, project: 'p-ui', plugin: null, workflow: 'publish', state: 'succeeded',
      spec: { project: 'p-ui', workflow: 'publish', commit: oid }, status: { state: 'succeeded', startedAt: '2026-06-30T00:00:00Z', finishedAt } };
    else published(f, '921', 'github.com/acme/ui', oid, { updatedAt: finishedAt });
    const out = f.answer('release', { choice: 'published', note: receipt(up.runId, 'sha512-real', local ? 'pub-1' : '921') });
    return { f, out };
  };
  const accepted = (time, opts) => { const { f, out } = attempt(time, opts); assert.equal(out.route, 'done', `${time} 应通过`); assert.equal(f.ledger().stages[0].receipts.length, 1, `${time} 应落盘`); };
  const rejected = (time, opts) => { const { f, out } = attempt(time, opts); assert.equal(out.route, 'release', `${time} 应被拒收`); assert.equal(f.ledger().stages[0].receipts.length, 0, `${time} 不应落盘`); return out.feedback; };
  // 现场比例的晚到、运行结束瞬间、精确上界：都通过并落盘（GitHub Actions 与本机 Coda 运行共用同一核验）。
  for (const delta of [0, 70_400, 352_000, GRACE]) { accepted(at(delta)); accepted(at(delta), { local: true }); }
  // 超出上界 1 毫秒：拒收，文案写明起止与宽限截止时刻。
  const late = rejected(at(GRACE + 1));
  assert.match(late, new RegExp(`发布时间 ${at(GRACE + 1)} 不在运行 921 的起止（2026-06-01T00:00:00Z – ${END}）之间`));
  assert.ok(late.includes('15 分钟') && late.includes(at(GRACE)), late);
  assert.match(rejected(at(GRACE + 1), { local: true }), /不在运行 pub-1 的起止/);
  // 下界仍严格：早于运行开始（旧包冒充）拒收；晚 16 天更不行。
  assert.match(rejected('2026-05-31T23:59:59.999Z'), /不在运行 921 的起止/);
  rejected(at(16 * 86_400_000));
  // 结束时间缺失或无效：照常拒收，且不因 new Date(NaN).toISOString() 抛 RangeError。
  for (const finishedAt of [undefined, null, '', 'not-a-date']) {
    const msg = rejected(at(0), { local: true, finishedAt });
    assert.match(msg, /不在运行 pub-1 的起止/, String(finishedAt));
    assert.ok(!/RangeError|Invalid time value/.test(msg), msg);
    assert.ok(!msg.includes('15 分钟'), `结束时间无效时不写宽限截止：${msg}`);
  }
  assert.match(rejected(at(0), { finishedAt: 'not-a-date' }), /不在运行 921 的起止/);
});

test('环境交接指引带上成员的冻结基线：simple 与 develop 的启动参数都显式带 base', t => {
  const f = fixture(t);
  f.discover(snapshot(member('ui', { baseRef: 'release/2.0', head: sha('4') })));
  const text = f.run('context').outputs.text;
  assert.match(text, /- ui（github\.com\/acme\/ui，项目 p-ui）head 4{40}，冻结基线 release\/2\.0/);
  const ref = `refs/heads/delivery/${RUN}/${sha('4')}`;
  assert.ok(text.includes(`workflow="simple", inputs={ delivery: "${RUN}", handoffRef: "${ref}", handoffHead: "${sha('4')}", base: "release/2.0" })`), text);
  assert.ok(text.includes(`workflow="develop"、inputs={ delivery: "${RUN}", base: "release/2.0", … }`), text);
  // 有冻结工作树提交时不引导另起不带它的 develop：只按 simple 交接交付，改走 develop 要先确认改动进了那条 PR、同步工作树再重扫。
  assert.ok(!/复杂改动用 workflow="develop"/.test(text), text);
  assert.match(text, /冻结工作树的提交 444444444444 只能按上面的 simple 交接交付：不要另起不带这个提交的 develop/);
  assert.match(text, /先确认这些改动已进入那条 PR，清理或同步工作树后选「重新扫描」/);
  assert.match(text, /若有意改投其他目标分支，请显式修改 base/);
});

test('批准卡选项防截断重名：超长项目名保留序号与完整动作名；同名不同组织仓库靠序号与 detail 区分；同成员同名动作补流程名', () => {
  const at = (id, name, repo, number, offered) => ({ id, name, ready: { source: 'simple', repo, pr: { number } }, offered });
  const long = 'a-really-long-project-name-for-the-delivery-card';
  assert.ok(long.length > 35);
  let { options } = cardOptions({ members: [at('r', long, `github.com/acme/${long}`, 3, [joiner('deploy-prod', '部署到生产'), joiner('deploy-staging', '部署到预发', [{ id: 'note', label: '说明' }])])] }, [0]);
  assert.equal(protocolOptionsProblem(options), null);
  assert.deepEqual(options.map(o => o.name), ['[1] a-really-long-project-name-f…: 部署到生产', '[1] a-really-long-project-name-f…: 部署到预发']);
  assert.ok(options.every(o => [...o.name].length <= 40));
  assert.deepEqual(options.map(o => o.detail), [`github.com/acme/${long} PR #3 · deploy-prod`, `github.com/acme/${long} PR #3 · deploy-staging`]);
  // 两个组织下同名的 app 仓提供同名挂点：展示名按序号、detail 按仓库与 PR 分得清；原 detail 接在后面。
  const deploy = { ...joiner('deploy', '部署'), detail: '部署到生产' };
  ({ options } = cardOptions({ members: [at('a', 'app', 'github.com/org-a/app', 12, [deploy]), at('b', 'app', 'github.com/org-b/app', 12, [deploy])] }, [0, 1]));
  assert.equal(protocolOptionsProblem(options), null);
  assert.deepEqual(options.map(o => [o.name, o.detail]), [['[1] app: 部署', 'github.com/org-a/app PR #12 · deploy：部署到生产'], ['[2] app: 部署', 'github.com/org-b/app PR #12 · deploy：部署到生产']]);
  // 同一成员两个挂点同名：补上流程名。
  ({ options } = cardOptions({ members: [at('c', 'app', 'github.com/org-a/app', 1, [joiner('deploy-eu', '部署'), joiner('deploy-us', '部署')])] }, [0]));
  assert.deepEqual(options.map(o => o.name), ['[1] app: 部署 (deploy-eu)', '[1] app: 部署 (deploy-us)']);
  assert.equal(protocolOptionsProblem(options), null);
});

test('同一成员的长同名动作：先给序号与区分标识留位置再截动作名，名字 ≤ 40 字、互不相同，长流程 ID 留下不同的部分', () => {
  const title = 'Deploy package to production registry', long = 'release-pipeline-for-production-registry';
  assert.equal(title.length, 37);
  const ids = ['deploy-prod-east', 'deploy-prod-west', `${long}-east`, `${long}-west`];
  const ledger = { members: [{ id: 'r', name: 'app', ready: { source: 'simple', repo: 'github.com/acme/app', pr: { number: 1 } }, offered: ids.map(id => ({ ...joiner(id, title) })) }] };
  const { options } = cardOptions(ledger, [0]);
  assert.equal(protocolOptionsProblem(options), null);
  const names = options.map(o => o.name);
  assert.deepEqual(names, ['[1] Deploy package t… (deploy-prod-east)', '[1] Deploy package t… (deploy-prod-west)', '[1] Deploy package to productio… (…east)', '[1] Deploy package to productio… (…west)']);
  assert.ok(names.every(name => [...name].length <= 40));
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(options.map(o => o.detail), ids.map(id => `github.com/acme/app PR #1 · ${id}`));
});

test('处理结果按确认卡序号落盘：「退回登记，重跑检查」查到已合并（干净或与批准记录不符）后重放同一张卡照原出口；下一张卡上的新选择照常生效', t => {
  const queuedHold = () => {
    const g = approvedTwo(t), out = g.f.run('merge', { GH_MERGE: 'queue' }).outputs;
    assert.deepEqual([out.route, out.hold], ['reconcile', '1']);
    Object.assign(g.f.files.prs[g.a.pr.url], { state: 'MERGED', mergeQueueEntry: null, mergeCommit: { oid: sha('7') } });
    return g;
  };
  const answer = (f, hold, choice) => f.answer('reconcile', { choice }, { HOLD: hold });
  // 干净合并：补记后去合并后流程；重放同一张卡（HOLD 1）照样去，不退回收集、不作废后续成员。
  const { f } = queuedHold();
  f.files.parents[sha('7')] = sha('b');
  const first = answer(f, '1', 'collect');
  assert.deepEqual(first, { route: 'hooks', problem: '', hold: '' });
  const merged = f.ledger();
  assert.deepEqual(merged.reconciles['1'], first, '结论与台账变动一起落盘');
  assert.deepEqual(merged.members.map(m => m.status), ['merged', 'approved']);
  assert.deepEqual(answer(f, '1', 'collect'), first);
  assert.deepEqual(f.ledger(), merged, '重放不改台账');
  assert.equal(f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 1);
  // 期间合并但与批准记录不符（head 变了）：标记 mismatch、停在新的确认卡（HOLD 2）；重放 HOLD 1 照原样停在这张卡。
  const q = queuedHold(), g = q.f;
  g.files.prs[q.a.pr.url].headRefOid = sha('5');
  const held = answer(g, '1', 'collect');
  assert.deepEqual([held.route, held.hold], ['reconcile', '2']);
  assert.match(held.problem, /coda 的 PR https:\/\/github\.com\/acme\/coda\/pull\/1 已在 GitHub 合并，但与批准时记录的不符：head 5{40}（应为 a{40}）。.*「退回登记，重跑检查」/);
  const before = g.ledger();
  assert.deepEqual([before.state, before.reconcileSeq, before.members[0].merge, before.members[0].intent.mismatch, before.members[1].status], ['reconcile', 2, null, true, 'approved']);
  assert.deepEqual(answer(g, '1', 'collect'), held);
  assert.deepEqual(g.ledger(), before);
  // 下一张卡（HOLD 2）上选「退回登记，重跑检查」：不再读 PR、不再停回卡上，干净退回，没合并的成员都须重跑门禁。
  const reads = () => g.calls().filter(c => c[0] === 'gh' && c[2] === 'graphql').length, seen = reads();
  assert.deepEqual(answer(g, '2', 'collect'), { problem: '', route: 'collect', hold: '' });
  assert.equal(reads(), seen);
  assert.deepEqual(g.ledger().members.map(m => [m.status, Boolean(m.merge)]), [['needs-recheck', false], ['needs-recheck', false]]);
  assert.equal(g.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 1);
});

test('写需求（brief）：备注第一行是需求名、其后是目标就去 init；缺一样回到 brief 说明怎么写（不因 output 未初始化而失败）', t => {
  const f = fixture(t);
  assert.deepEqual(f.answer('brief', { choice: 'done', note: ' 跨仓需求 \n\n目标：两仓一起上线\n完成标准：都合并 ' }),
    { feedback: '', route: 'init', title: '跨仓需求', goal: '目标：两仓一起上线\n完成标准：都合并' });
  for (const note of ['只有需求名', '', '\n\n只有目标']) {
    const out = f.answer('brief', { choice: 'done', note });
    assert.deepEqual([out.route, out.feedback], ['brief', '备注第一行写需求名，空一行后写目标与完成标准，两样都要有。'], JSON.stringify(note));
  }
});

test('整卡选项名严格不重：多对长流程 ID 的区分标识相同、不同动作名截断后相同时补确定性序号，≤ 40 字并通过 optionsProblem', () => {
  const title = 'Deploy package to production registry';
  const at = (id, offered) => ({ id, name: 'app', ready: { source: 'simple', repo: 'github.com/acme/app', pr: { number: 1 } }, offered });
  const ids = ['production-deployment-pipeline-east', 'production-deployment-pipeline-west', 'staging-deployment-pipeline-east', 'staging-deployment-pipeline-west'];
  let { options } = cardOptions({ members: [at('r', ids.map(id => joiner(id, title)))] }, [0]);
  const names = options.map(o => o.name);
  assert.deepEqual(names, ['[1] Deploy package to produc… (…east #1)', '[1] Deploy package to produc… (…west #1)', '[1] Deploy package to produc… (…east #2)', '[1] Deploy package to produc… (…west #2)']);
  assert.ok(names.every(name => [...name].length <= 40));
  assert.equal(new Set(names).size, names.length);
  assert.equal(protocolOptionsProblem(options), null);
  // 动作名不同但截断后一样：同样补序号区分。
  ({ options } = cardOptions({ members: [at('r', [joiner('a', `${title} for east`), joiner('b', `${title} for west`)])] }, [0]));
  assert.deepEqual(options.map(o => o.name), ['[1] Deploy package to production r… (#1)', '[1] Deploy package to production r… (#2)']);
  assert.equal(protocolOptionsProblem(options), null);
});

// —— 第三轮整体评审：入队与批准落盘后重放、外部自动合并、冻结工作树提交、发布约束持续、台账短写 ——
test('入队已落盘（state=reconcile、intent.queued）后直接重放 merge：仍停在同一张对账卡，入队的账都保留，绝不退回收集、不重发合并', t => {
  const { f } = approvedTwo(t);
  const first = f.run('merge', { GH_MERGE: 'queue' }).outputs;
  assert.equal(first.route, 'reconcile');
  const saved = f.ledger();
  assert.deepEqual([saved.state, saved.members[0].phase, saved.members[0].intent.queued], ['reconcile', 'merging', true]);
  const replay = f.run('merge').outputs;
  assert.deepEqual([replay.route, replay.hold], ['reconcile', first.hold], '沿用还没答复的对账卡序号');
  assert.match(replay.problem, /已进入合并队列/);
  const l = f.ledger();
  assert.deepEqual([l.state, l.reconcileSeq, l.members[0].phase, l.members[0].intent.queued, l.members[0].status, l.members[0].invalidated], ['reconcile', saved.reconcileSeq, 'merging', true, 'approved', undefined]);
  assert.equal(f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 1, '不重发合并');
  assert.doesNotMatch(f.run('context').outputs.text, /没有本阶段有效的签署/);
});

test('批准已落盘后重放同一张批准卡（普通卡与超过 12 项的清单卡）：照原出口去合并，不重复记批准、不退回收集', t => {
  const { f } = approvedTwo(t);
  const l = f.ledger(), options = Object.fromEntries(Object.keys(l.optionMap).map(id => [id, true]));
  assert.deepEqual(f.answer('approval', { choice: 'approve', options, inputs: {} }, { MODE: 'options' }), { feedback: '', route: 'merge' });
  assert.deepEqual([f.ledger().state, f.ledger().approvals.length], ['approved', 1]);
  assert.deepEqual(f.ledger(), l, '台账不动');
  // 卡上勾的不是落盘的那份：不是同一次批准的重放，台账不在签署阶段，交回收集。
  assert.equal(f.answer('approval', { choice: 'approve', options: {}, inputs: {} }, { MODE: 'options' }).route, 'collect');
  assert.equal(f.ledger().approvals.length, 1);

  const g = fixture(t);
  g.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const a = g.add(ready('simple-1')), b = g.add(ready('simple-2', { project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  g.register(`${a.runId}\n${b.runId}`);
  assert.equal(g.sign({ [a.runId]: many(7), [b.runId]: many(6) }).route, 'configure');
  g.run('configure-next');
  g.answer('configure-result', { choice: 'save', options: { o_0_6: true } }, { PAGE: '0' });
  g.run('configure-next');
  g.answer('configure-result', { choice: 'save', options: {} }, { PAGE: '1' });
  assert.equal(g.run('configure-next').outputs.route, 'card');
  assert.equal(g.answer('approval', { choice: 'approve' }, { MODE: 'list' }).route, 'merge');
  const signed = g.ledger();
  assert.deepEqual(g.answer('approval', { choice: 'approve' }, { MODE: 'list' }), { feedback: '', route: 'merge' });
  assert.deepEqual([g.ledger().approvals.length, g.ledger().approvals[0].payload.members.map(m => m.selected)], [1, [[{ workflow: 'flow-6', inputs: {} }], []]]);
  assert.deepEqual(g.ledger(), signed);
});

test('外部已开自动合并或已入队的 PR：登记时拒收；登记后、首次合并前才开的退回收集，不写 merging、不发 gh pr merge', t => {
  for (const queuedBy of [{ autoMergeRequest: { enabledAt: '2026-01-01T00:00:00Z', mergeMethod: 'SQUASH' } }, { mergeQueueEntry: { id: 'mqe-9', state: 'QUEUED', position: 1 } }]) {
    const f = fixture(t);
    f.discover(snapshot());
    const a = f.add(ready('simple-1'));
    Object.assign(f.files.prs[a.pr.url], queuedBy);
    assert.equal(f.register(a.runId).route, 'collect');
    assert.match(f.run('context').outputs.text, /simple-1 的 PR https:\/\/github\.com\/acme\/coda\/pull\/1 已开启自动合并或已在合并队列中，请先在 GitHub 取消后再登记/);
    assert.equal(f.ledger().members.length, 0);
  }
  for (const queuedBy of [{ autoMergeRequest: { enabledAt: '2026-01-01T00:00:00Z', mergeMethod: 'SQUASH' } }, { mergeQueueEntry: { id: 'mqe-9', state: 'QUEUED', position: 1 } }]) {
    const { f, a } = approvedTwo(t);
    Object.assign(f.files.prs[a.pr.url], queuedBy);
    assert.equal(f.run('merge').outputs.route, 'collect');
    assert.match(f.run('context').outputs.text, /coda 的 PR https:\/\/github\.com\/acme\/coda\/pull\/1 已在 GitHub 开启自动合并或已在合并队列中（不是本交付发起的）：请先在 GitHub 取消后重新登记/);
    assert.deepEqual(f.ledger().members.map(m => [m.status, m.phase, m.intent]), [['needs-recheck', null, null], ['needs-recheck', null, null]]);
    assert.ok(!f.calls().some(c => c[0] === 'gh' && c[2] === 'merge'), '不调用 gh pr merge');
  }
});

test('依赖发布的约束跟着下游成员直到它合并：首次重新登记后再「暂不合并」、设备验收退回，旧 head 或早于回执的门禁仍拒收；新 head 才通过，批准卡仍写明前置发布', t => {
  const { f, up, down } = releaseStage(t, (up, down) => ({ stages: [{ members: [up.runId], after: AFTER(up) }, { members: [down.runId] }] }));
  assert.equal(f.run('hook-next').outputs.route, 'release');
  f.files.npm['@acme/ui@2.0.0 dist.integrity'] = 'sha512-real';
  f.files.npm['@acme/ui@2.0.0 time --json'] = JSON.stringify({ '2.0.0': '2026-07-01T00:00:00Z' });
  published(f, '921', 'github.com/acme/ui', f.ledger().members[0].merge.oid);
  assert.equal(f.answer('release', { choice: 'published', note: receipt(up.runId, 'sha512-real', '921') }).route, 'collect');
  const { receiptAt } = f.ledger().releaseGuards[down.runId];
  const guarded = () => assert.deepEqual(f.ledger().releaseGuards, { [down.runId]: { froms: [sha('a')], receiptAt } });
  guarded();
  assert.equal(receiptAt, f.ledger().stages[0].receipts[0].observedAt);
  const coda = head => f.discover({ ...snapshot(), members: [member('coda', { mapping: 'entry', head }), member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })] });
  const refused = pattern => { assert.equal(f.register(down.runId).route, 'collect'); assert.match(f.run('context').outputs.text, pattern); };
  const preface = (body, head) => assert.match(body, new RegExp(`依赖发布后更新：head ${sha('a')} → ${head}；前置发布回执：@acme/ui@2\\.0\\.0（integrity sha512-real，来源 921`));
  // 首次重新登记：换了 head2、门禁在回执之后，通过；批准卡写明前置发布。
  f.add(ready(down.runId, { head: sha('9'), attempt: 2 }), '2999-01-01T00:00:00.000Z');
  coda(sha('9'));
  assert.equal(f.register(down.runId).route, 'sign');
  guarded();
  preface(f.sign({ [down.runId]: [] }).body, sha('9'));
  // 「暂不合并」退回收集：约束还在。
  assert.equal(f.answer('approval', { choice: 'stop', note: '再等等' }, { MODE: 'options' }).route, 'collect');
  guarded();
  // 发布前的旧 head（attempt 更高、门禁也晚）仍不收。
  f.add(ready(down.runId, { head: sha('a'), attempt: 5 }), '2999-01-01T00:00:00.000Z');
  coda(sha('a'));
  refused(/simple-down 仍是依赖发布前的 head a{40}：更新 pin 提交新 head 后重跑门禁再登记/);
  // 新 head，但门禁早于发布回执：不收。
  f.add(ready(down.runId, { head: sha('8'), attempt: 6 }), '2026-01-01T00:00:00.000Z');
  coda(sha('8'));
  refused(new RegExp(`simple-down 的门禁在依赖发布回执（${receiptAt}）之前就完成了（2026-01-01T00:00:00\\.000Z）`));
  // 用 head2 再登记、设备验收退回收集：约束仍在，旧 head 照样不收。
  f.add(ready(down.runId, { head: sha('9'), attempt: 2 }), '2999-01-01T00:00:00.000Z');
  coda(sha('9'));
  assert.equal(f.answer('register', { choice: 'register', note: down.runId }, { DEVICES: 'true' }).route, 'acceptance');
  f.run('acceptance-heads');
  assert.equal(f.answer('preview', { choice: 'installed', note: `github.com/acme/coda ${sha('9')}` }).route, 'device');
  f.run('device-card');
  assert.equal(f.answer('device', { choice: 'no', note: '闪退' }).route, 'collect');
  guarded();
  f.add(ready(down.runId, { head: sha('a'), attempt: 7 }), '2999-01-01T00:00:00.000Z');
  coda(sha('a'));
  refused(/simple-down 仍是依赖发布前的 head a{40}/);
  // 新 head3、门禁晚于回执：通过，批准卡仍展示前置发布。
  f.add(ready(down.runId, { head: sha('8'), attempt: 8 }), '2999-01-01T00:00:00.000Z');
  coda(sha('8'));
  assert.equal(f.register(down.runId).route, 'sign');
  preface(f.sign({ [down.runId]: [] }).body, sha('8'));
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  guarded();
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.deepEqual(f.ledger().releaseGuards, {}, '合并完成才解除约束');
  assert.equal(f.run('hook-next').outputs.route, 'done');
});

test('发布约束按成员运行 ID 记在台账上：换新凭据后「暂不合并」、临时改登同仓另一条运行再加回原运行，发布前旧 head 与早于回执的门禁仍拒收', t => {
  const { f, up, down } = releaseStage(t, (up, down) => ({ stages: [{ members: [up.runId], after: AFTER(up) }, { members: [down.runId] }] }));
  assert.equal(f.run('hook-next').outputs.route, 'release');
  f.files.npm['@acme/ui@2.0.0 dist.integrity'] = 'sha512-real';
  f.files.npm['@acme/ui@2.0.0 time --json'] = JSON.stringify({ '2.0.0': '2026-07-01T00:00:00Z' });
  published(f, '941', 'github.com/acme/ui', f.ledger().members[0].merge.oid);
  assert.equal(f.answer('release', { choice: 'published', note: receipt(up.runId, 'sha512-real', '941') }).route, 'collect');
  const { receiptAt } = f.ledger().releaseGuards[down.runId];
  const coda = head => f.discover({ ...snapshot(), members: [member('coda', { mapping: 'entry', head }), member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })] });
  const refused = pattern => { assert.equal(f.register(down.runId).route, 'collect'); assert.match(f.run('context').outputs.text, pattern); };
  // 换新凭据登记通过后选「暂不合并」。
  f.add(ready(down.runId, { head: sha('9'), attempt: 2 }), '2999-01-01T00:00:00.000Z');
  coda(sha('9'));
  assert.equal(f.register(down.runId).route, 'sign');
  f.sign({ [down.runId]: [] });
  assert.equal(f.answer('approval', { choice: 'stop' }, { MODE: 'options' }).route, 'collect');
  // 临时只登记同仓另一条运行：原运行从成员里省略。
  const other = f.add(ready('simple-other', { number: 6, head: sha('7') }), '2999-01-01T00:00:00.000Z');
  coda(sha('7'));
  assert.equal(f.register(other.runId).route, 'sign');
  assert.ok(!f.ledger().members.some(m => m.id === down.runId));
  assert.deepEqual(f.ledger().releaseGuards, { [down.runId]: { froms: [sha('a')], receiptAt } }, '省略成员不丢约束');
  // 再加回原运行：发布前的旧 head（attempt 更高、门禁也晚）不收；新 head 但门禁早于回执也不收。
  f.add(ready(down.runId, { head: sha('a'), attempt: 5 }), '2999-01-01T00:00:00.000Z');
  coda(sha('a'));
  refused(/simple-down 仍是依赖发布前的 head a{40}：更新 pin 提交新 head 后重跑门禁再登记/);
  f.add(ready(down.runId, { head: sha('8'), attempt: 6 }), '2026-01-01T00:00:00.000Z');
  coda(sha('8'));
  refused(new RegExp(`simple-down 的门禁在依赖发布回执（${receiptAt}）之前就完成了`));
  // 新 head、门禁晚于回执：加回通过，批准卡仍写明前置发布。
  f.add(ready(down.runId, { head: sha('8'), attempt: 7 }), '2999-01-01T00:00:00.000Z');
  assert.equal(f.register(down.runId).route, 'sign');
  assert.match(f.sign({ [down.runId]: [] }).body, new RegExp(`依赖发布后更新：head ${sha('a')} → ${sha('8')}；前置发布回执：@acme/ui@2\\.0\\.0`));
});

test('三阶段两次发布：第二次发布不覆盖第一次发布前的 head，第三阶段成员退回第一次发布前的旧 head 仍拒收', t => {
  const f = fixture(t);
  const ui = member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') });
  const lib = head => member('lib', { projectId: 'p-lib', candidates: [{ id: 'p-lib', name: 'lib' }], head });
  const env = (libHead, codaHead) => f.discover({ ...snapshot(), members: [member('coda', { mapping: 'entry', head: codaHead }), ui, lib(libHead)] });
  const up = f.add(ready('simple-up', { project: 'p-ui', repo: 'github.com/acme/ui', number: 3, head: sha('c') }));
  const mid = f.add(ready('simple-mid', { project: 'p-lib', repo: 'github.com/acme/lib', number: 4, head: sha('d') }));
  const down = f.add(ready('simple-down', { head: sha('a') }));
  const lib2 = { kind: 'npm-published', member: mid.runId, package: '@acme/lib', version: '2.0.0' };
  env(sha('d'), sha('a'));
  assert.equal(f.register(JSON.stringify({ stages: [{ members: [up.runId], after: AFTER(up) }, { members: [mid.runId], after: [lib2] }, { members: [down.runId] }] })).route, 'sign');
  f.sign({});
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.run('hook-next').outputs.route, 'release');
  for (const pkg of ['@acme/ui', '@acme/lib']) {
    f.files.npm[`${pkg}@2.0.0 dist.integrity`] = 'sha512-real';
    f.files.npm[`${pkg}@2.0.0 time --json`] = JSON.stringify({ '2.0.0': '2026-07-01T00:00:00Z' });
  }
  published(f, '951', 'github.com/acme/ui', f.ledger().members[0].merge.oid);
  assert.equal(f.answer('release', { choice: 'published', note: receipt(up.runId, 'sha512-real', '951') }).route, 'collect');
  const first = f.ledger().releaseGuards;
  assert.deepEqual(Object.keys(first).sort(), [down.runId, mid.runId].sort());
  assert.deepEqual(first[down.runId].froms, [sha('a')]);
  // 第一次发布后：中间与下游都换新 head 重新登记，合并中间阶段，等第二次发布。
  f.add(ready(mid.runId, { project: 'p-lib', repo: 'github.com/acme/lib', number: 4, head: sha('e'), attempt: 2 }), '2999-01-01T00:00:00.000Z');
  f.add(ready(down.runId, { head: sha('9'), attempt: 2 }), '2999-01-01T00:00:00.000Z');
  env(sha('e'), sha('9'));
  assert.equal(f.register(JSON.stringify({ stages: [{ members: [mid.runId], after: [lib2] }, { members: [down.runId] }] })).route, 'sign');
  f.sign({});
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.ledger().releaseGuards[mid.runId], undefined, '中间成员合并后解除约束');
  assert.equal(f.run('hook-next').outputs.route, 'release');
  published(f, '952', 'github.com/acme/lib', f.ledger().members.find(m => m.id === mid.runId).merge.oid);
  assert.equal(f.answer('release', { choice: 'published', note: receipt(mid.runId, 'sha512-real', '952', '@acme/lib') }).route, 'collect');
  const second = f.ledger().releaseGuards[down.runId];
  assert.deepEqual(second.froms, [sha('a'), sha('9')], '两次发布前的 head 都留着');
  assert.ok(Date.parse(second.receiptAt) >= Date.parse(first[down.runId].receiptAt));
  // 第三阶段退回第一次发布前的旧 head：仍拒收；第二次发布前的 head 也拒收。
  for (const [head, attempt] of [[sha('a'), 5], [sha('9'), 6]]) {
    f.add(ready(down.runId, { head, attempt }), '2999-01-01T00:00:00.000Z');
    env(sha('e'), head);
    assert.equal(f.register(down.runId).route, 'collect');
    assert.match(f.run('context').outputs.text, new RegExp(`simple-down 仍是依赖发布前的 head ${head}`));
  }
  f.add(ready(down.runId, { head: sha('8'), attempt: 7 }), '2999-01-01T00:00:00.000Z');
  env(sha('e'), sha('8'));
  assert.equal(f.register(down.runId).route, 'sign');
  assert.match(f.sign({ [down.runId]: [] }).body, new RegExp(`依赖发布后更新：head ${sha('a')}、${sha('9')} → ${sha('8')}`));
});

test('saveAtomic 短写分片时接着写满全部字节再 fsync、rename；写不进字节时抛错，原台账不动、不留临时文件', t => {
  const dir = mkdtempSync(join(tmpdir(), 'deliver-save-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'deliver.json'), value = { v: 2, members: Array.from({ length: 20 }, (_, i) => ({ id: `成员-${i}`, head: sha(String(i % 10)) })) };
  writeFileSync(path, '{"old":true}');
  const original = fs.writeSync, chunks = [];
  const short = limit => { fs.writeSync = (fd, buffer, offset, length) => { const n = Math.min(length, limit); chunks.push(n); return n ? original(fd, buffer, offset, n) : 0; }; syncBuiltinESMExports(); };
  const restore = () => { fs.writeSync = original; syncBuiltinESMExports(); };
  short(7);
  try { saveAtomic(path, value); } finally { restore(); }
  assert.ok(chunks.length > 1, '确实分片写');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), value);
  assert.deepEqual(readdirSync(dir), ['deliver.json']);
  short(0);
  try { assert.throws(() => saveAtomic(path, { v: 2, members: [] }), /没有写进字节/); } finally { restore(); }
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), value, '原台账不动');
  assert.deepEqual(readdirSync(dir), ['deliver.json'], '不留临时文件');
  // rename 失败（目标路径被非空目录占住）：抛出原错，不残留临时文件。
  const blocked = join(dir, 'blocked.json');
  mkdirSync(join(blocked, 'inside'), { recursive: true });
  assert.throws(() => saveAtomic(blocked, value), error => ['EISDIR', 'ENOTEMPTY', 'EEXIST', 'EPERM'].includes(error.code));
  assert.deepEqual(readdirSync(dir).sort(), ['blocked.json', 'deliver.json'], 'rename 失败也不留临时文件');
});

// 成员带问题放行（评审要求修改、主 Agent 写明理由放行）：memberReady 仍是 v1，可选字段 reviewOverride 照收；批准卡在该成员下醒目写明，放行内容是签署的一部分。
test('成员的 reviewOverride：v1 照收、写得不对拒收；批准卡（单卡与超 12 项的清单卡）在该成员下写明未关闭的必须修与主 Agent 理由；放行内容变了旧签署失效', t => {
  const override = { by: 'agent', reworks: 3, reason: '\n只影响少见路径\n\n1. 已记 https://github.com/acme/coda/issues/9\n\n2. 无\n\n',
    openFindings: [{ id: 'abc-1', level: 'must', title: '漏了空值', location: 'a.js:3', detail: '空值时崩溃' }] };
  const at = { runId: 'simple-1', deliveryId: RUN };
  assert.deepEqual(readyOf(record({ ...ready('simple-1'), reviewOverride: override }), at).ready.reviewOverride, override);
  assert.equal(readyOf(record(ready('simple-1')), at).ready.reviewOverride, undefined, '没有就是没有，旧成员照收');
  const developShape = { by: 'agent', reason: '块「a」（运行 p-1，已退回 4 轮）：\n理由', openFindings: [{ title: 't' }] };
  assert.deepEqual(readyOf(record({ ...ready('develop-1', { source: 'develop' }), reviewOverride: developShape }), { ...at, runId: 'develop-1' }).ready.reviewOverride, developShape, 'develop 的形状：没有 reworks');
  for (const bad of [null, 'x', { ...override, by: 'user' }, { ...override, reason: ' ' }, { ...override, openFindings: 'x' }, { ...override, openFindings: [{ id: '1' }] },
    { ...override, reworks: 1.5 }, { ...override, decision: 'REQUEST_CHANGES' }, { ...override, entries: [] }])
    assert.match(readyOf(record({ ...ready('simple-1'), reviewOverride: bad }), at).error ?? '', /memberReady 不合法：reviewOverride/, JSON.stringify(bad));

  const f = fixture(t);
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const a = f.add({ ...ready('simple-1'), reviewOverride: override }), b = f.add(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  assert.equal(f.register(`${a.runId}\n${b.runId}`).route, 'sign');
  const card = f.sign({ [a.runId]: [joiner('deploy', '部署')], [b.runId]: [] });
  assert.ok(card.body.includes('**⚠ 本阶段有成员是评审要求修改、由主 Agent 带问题放行的（coda）：请先看下面各成员的主 Agent 意见，确认后再批准。**'), card.body);
  const section = card.body.slice(card.body.indexOf('1. **github.com/acme/coda**'), card.body.indexOf('2. **github.com/acme/ui**'));
  assert.ok(section.includes('   ⚠ **评审要求修改 · 主 Agent 带问题放行**（已返工 3 轮）：未关闭的必须修 1 条\n   **主 Agent 的意见**\n   > 只影响少见路径\n   >\n   > 1. 已记 https://github.com/acme/coda/issues/9\n   >\n   > 2. 无\n'), section);
  assert.doesNotMatch(section, /主 Agent 的意见\*\*\n   >\n/, '首尾空白行裁掉');
  assert.doesNotMatch(section, /abc-1|漏了空值/, '未关闭的必须修不再铺开在成员列表项下');
  assert.doesNotMatch(card.body.slice(card.body.indexOf('2. **github.com/acme/ui**')), /带问题放行\*\*/, '没放行的成员不写');
  // 成员列表结束后，每个放行成员一个顶层（0 缩进、前后空行）折叠块，不在列表项里。
  assert.match(card.body, /\n\n<details>\n<summary>github\.com\/acme\/coda PR #\d+ 未关闭的必须修（1 条）<\/summary>\n\n- abc-1 漏了空值（a\.js:3）\n\n<\/details>\n\n/);
  assert.doesNotMatch(card.body, /^[^\S\n]+<\/?(?:details|summary)/m, '折叠标签不缩进');
  assert.ok(card.body.indexOf('<details>') > card.body.indexOf('2. **github.com/acme/ui**'), '在成员列表之后');
  assert.ok(card.body.indexOf('主 Agent 的意见') < card.body.indexOf('<details>'), '意见先于折叠块');
  // 签署内容含放行记录；放行内容变了（同一 head 上重新放行），旧签署不再有效。
  assert.equal(f.answer('approval', { choice: 'approve', options: { o_0_0: true } }, { MODE: 'options' }).route, 'merge');
  const ledger = f.ledger(), signed = ledger.approvals.at(-1);
  assert.deepEqual(signed.payload.members.map(m => [m.run, m.reviewOverride]), [['simple-1', override], ['develop-1', null]]);
  assert.equal(signed.payloadDigest, digestOf(approvalPayload(ledger, 0, { 'simple-1': [{ workflow: 'deploy', inputs: {} }] })));
  assert.equal(currentApproval(ledger, 0), signed);
  const changed = structuredClone(ledger);
  changed.members[0].ready.reviewOverride = { ...override, reason: '换了理由' };
  assert.equal(currentApproval(changed, 0), null);
  delete changed.members[0].ready.reviewOverride;
  assert.equal(currentApproval(changed, 0), null, '放行记录没了也要重签');
  // 没有放行字段的旧签署与没有放行的成员：照旧有效。
  const old = structuredClone(ledger);
  delete old.members[0].ready.reviewOverride;
  for (const m of old.approvals.at(-1).payload.members) delete m.reviewOverride;
  old.approvals.at(-1).payloadDigest = digestOf(old.approvals.at(-1).payload);
  assert.equal(currentApproval(old, 0), old.approvals.at(-1));

  // 超过 12 项走清单卡：配置完后的冻结清单卡同样写明。
  const g = fixture(t);
  g.discover(snapshot());
  const c = g.add({ ...ready('simple-1'), reviewOverride: override });
  assert.equal(g.register(c.runId).route, 'sign');
  assert.equal(g.sign({ [c.runId]: many(13) }).route, 'configure');
  g.answer('configure-result', { choice: 'save', options: {} }, { PAGE: '0' });
  g.answer('configure-result', { choice: 'save', options: {} }, { PAGE: '1' });
  const list = g.run('configure-next').outputs;
  assert.equal(list.route, 'card');
  assert.ok(list.body.includes('⚠ **评审要求修改 · 主 Agent 带问题放行**（已返工 3 轮）') && list.body.includes('   **主 Agent 的意见**\n   > 只影响少见路径\n   >\n   > 1. 已记'), list.body);
  assert.match(list.body, /\n\n<details>\n<summary>github\.com\/acme\/coda PR #\d+ 未关闭的必须修（1 条）<\/summary>\n\n- abc-1 漏了空值（a\.js:3）\n\n<\/details>/, '清单卡（approve-list）同样是顶层折叠块');
  assert.doesNotMatch(list.body, /^[^\S\n]+<\/?(?:details|summary)/m);
});

test('成员放行理由里未闭合的围栏：批准卡引用的意见在成员列表结束前补上闭合围栏，后面的折叠块照常', t => {
  const f = fixture(t);
  f.discover(snapshot());
  const a = f.add({ ...ready('simple-1'), reviewOverride: { by: 'agent', reworks: 1, reason: '先放行\n```\n没写完', openFindings: [{ id: '#1', level: 'must', title: '漏了空值', location: 'a.js:3', detail: '' }] } });
  assert.equal(f.register(a.runId).route, 'sign');
  const body = f.sign({ [a.runId]: [] }).body;
  assert.ok(body.includes('   > 先放行\n   > ```\n   > 没写完\n   > ```\n'), body);
  assert.match(body, /\n\n<details>\n<summary>github\.com\/acme\/coda PR #\d+ 未关闭的必须修（1 条）<\/summary>/);
});

test('develop 成员放行理由首行就是闭合的围栏、后面还有块意见：批准卡原样引用，不多补闭合围栏、后一段意见不进围栏', t => {
  const f = fixture(t);
  f.discover(snapshot());
  const reason = '块「a」（运行 p-1，已退回 4 轮）：\n```\n命令\n```\n块「b」（运行 p-2，已退回 3 轮）：\n意见二';
  const a = f.add({ ...ready('simple-1'), reviewOverride: { by: 'agent', reason, openFindings: [{ id: '', level: 'must', title: '漏了空值', location: '', detail: '' }] } });
  assert.equal(f.register(a.runId).route, 'sign');
  const body = f.sign({ [a.runId]: [] }).body;
  assert.ok(body.includes('   > 块「a」（运行 p-1，已退回 4 轮）：\n   > ```\n   > 命令\n   > ```\n   > 块「b」（运行 p-2，已退回 3 轮）：\n   > 意见二\n'), body);
  assert.doesNotMatch(body, /意见二\n   > ```/);
});

test('develop 成员的 reviewOverride { by, reason, openFindings }：批准卡表头不写返工轮数，放行理由逐行列明各块已退回几轮与理由', t => {
  const f = fixture(t);
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const override = { by: 'agent', reason: '块「修登录」（运行 piece-1，已退回 4 轮）：\n只影响少见路径\n整体评审（head cccccccccccc）：\n已记 issue #12',
    openFindings: [{ id: '#1', level: 'must', title: '漏了失败路径', location: 'one:1', detail: '' }, { id: '', level: 'must', title: '登录后停在空白页', location: 'app.mjs:3', detail: '' }] };
  const a = f.add(ready('simple-1')), b = f.add({ ...ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }), reviewOverride: override });
  assert.equal(f.register(`${a.runId}\n${b.runId}`).route, 'sign');
  const body = f.sign({ [a.runId]: [], [b.runId]: [] }).body;
  assert.ok(body.includes('（ui）：请先看下面各成员的主 Agent 意见'), body);
  const section = body.slice(body.indexOf('2. **github.com/acme/ui**'));
  assert.ok(section.includes('   ⚠ **评审要求修改 · 主 Agent 带问题放行**：未关闭的必须修 2 条\n   **主 Agent 的意见**\n'
    + '   > 块「修登录」（运行 piece-1，已退回 4 轮）：\n   > 只影响少见路径\n   > 整体评审（head cccccccccccc）：\n   > 已记 issue #12'), section);
  assert.match(section, /\n\n<details>\n<summary>github\.com\/acme\/ui PR #7 未关闭的必须修（2 条）<\/summary>\n\n- #1 漏了失败路径（one:1）\n- 登录后停在空白页（app\.mjs:3）\n\n<\/details>\n\n/);
  assert.doesNotMatch(section.slice(0, section.indexOf('<details>')), /- #1 漏了失败路径/, '折叠块之前不铺开');
  assert.doesNotMatch(body.slice(0, body.indexOf('2. **github.com/acme/ui**')), /主 Agent 带问题放行\*\*/, 'simple 成员没放行，不写');
});

// —— 9. 设备验收：分端串行、三态结论、0 端实测守卫与受管泳道统一回收（acceptance.mjs） ——
const uuid = digit => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const BACKEND = 'github.com/coda-console/coda';
const lane = (over = {}) => ({ attemptId: uuid('a'), ownerRunId: RUN, backendProjectId: uuid('b'), backendCommit: sha('a'), host: 'rig', space: 'space-a', spaceName: '泳道空间',
  network: 'net-1', machine: uuid('d'), ...over });
const installed = (items, extra = {}, repo = BACKEND) => JSON.stringify({ installed: [`${repo} ${sha('a')}`], items, ...extra });
const reclaimRun = (id, outputs) => ({ id, local: true, state: 'succeeded', status: { state: 'succeeded', ...outputs ? { outputs } : {} } });
const ran = id => ({ RUNS: JSON.stringify([{ workflow: 'preview-lane-reclaim', runId: id, state: 'succeeded' }]) });
// 开了设备验收的交付（后端仓 coda-console/coda 一个 simple 成员）：登记后到安装卡。withUi 再加一个 develop 成员 ui。
function accepting(t, { withUi = false, repo = BACKEND } = {}) {
  const f = fixture(t);
  // 后端成员的项目 ID 是 UUID（lane.backendProjectId 要和它相同）。
  const snap = withUi ? snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })) : snapshot();
  Object.assign(snap.members[0], { projectId: uuid('b'), candidates: [{ id: uuid('b'), name: 'coda' }] });
  f.discover({ ...snap, entryProjectId: uuid('b') });
  const coda = f.add(ready('simple-1', { repo, project: uuid('b') }));
  const ui = withUi ? f.add(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') })) : null;
  const register = () => {
    assert.equal(f.answer('register', { choice: 'register', note: [coda.runId, ...ui ? [ui.runId] : []].join('\n') }, { DEVICES: 'true' }).route, 'acceptance');
    f.run('acceptance-heads');
  };
  register();
  return { f, coda, ui, register };
}
// 安装卡：「已装好」的备注一律是纯文本，「提交验收清单」的备注是 JSON。
const install = (f, note) => f.answer('preview', { choice: 'installed', note });
const submit = (f, note) => f.answer('preview', { choice: 'manifest', note });
// 出当前这一张验收卡，再答它。
const verdict = (f, choice, note = '') => ({ card: f.run('device-card').outputs, result: f.answer('device', { choice, note }) });
// 批准后逐仓合并、跑完合并后流程，直到 hook-next 给出合并后流程与合并以外的去向。
const deliverAll = f => {
  for (let route = f.run('merge').outputs.route; ;) {
    if (route === 'merge') { route = f.run('merge').outputs.route; continue; }
    const next = f.run('hook-next').outputs;
    if (next.route === 'run') { f.run('hook-done', { RUNS: '[]' }); route = 'hooks'; continue; }
    if (next.route === 'merge') { route = 'merge'; continue; }
    return next.route;
  }
};

test('设备验收纯文本备注（旧写法）照常：严格核对安装行，只出一张「设备验收 · 设备」普通卡（无字段）；给出结论后才记下验收的 head，批准卡顶部写分端汇总、没有确认项', t => {
  const { f } = accepting(t);
  const wrong = install(f, `${BACKEND} ${sha('9')}`);
  assert.equal(wrong.route, 'preview');
  assert.match(wrong.feedback, /不是当前阶段成员的仓库与 head/);
  assert.equal(install(f, `${BACKEND} ${sha('a')}`).route, 'device');
  assert.equal(f.ledger().members[0].acceptance, null, '给出结论前不算验收');
  const { card, result } = verdict(f, 'yes', '正常');
  assert.deepEqual([card.route, card.index, card.heading, card.installed, card.guide, card.fields], ['device', '1', '设备验收 · 设备', `${BACKEND} ${sha('a')}`, '', '[]']);
  assert.equal(result.route, 'passed');
  assert.deepEqual(f.ledger().members[0].acceptance.head, sha('a'));
  assert.deepEqual(f.ledger().acceptance.heads, [{ repo: BACKEND, commit: sha('a') }], '签署冻结本阶段的 heads');
  const signed = f.sign({});
  assert.ok(signed.body.startsWith('**设备验收**：实测 1 端、跳过 0 端（设备：通过（正常））\n**交付**：跨仓需求'), signed.body);
  assert.deepEqual(JSON.parse(signed.options), []);
  assert.doesNotMatch(signed.body, /0 端实测/);
});

test('结构化备注分端串行：一次只出当前一张卡（序号与端名、安装版本、3 行短指引），通过、跳过都前进到下一张，每端都给了结论才记签署；同一张卡的答复重放不串到下一张；有实测就没有确认项', t => {
  const { f } = accepting(t);
  assert.equal(submit(f, installed([{ target: 'Mac', guide: '打开设置\n切到账户页\n看头像' }, { target: 'iPhone', guide: '冷启动' }])).route, 'device');
  const first = verdict(f, 'yes');
  assert.deepEqual([first.card.route, first.card.index, first.card.heading, first.card.installed, first.card.guide],
    ['device', '1', '设备验收（1/2 · Mac）', `${BACKEND} ${sha('a')}`, '打开设置\n切到账户页\n看头像']);
  assert.equal(first.result.route, 'next');
  assert.equal(f.ledger().members[0].acceptance, null, '还有一端没给结论');
  assert.equal(f.answer('device', { choice: 'no', note: '重放' }).route, 'next', '已记过的这张卡照原结论走');
  assert.equal(f.ledger().acceptance.verdicts.length, 1);
  const second = verdict(f, 'skip', '没有测试机');
  assert.deepEqual([second.card.index, second.card.heading, second.card.guide], ['2', '设备验收（2/2 · iPhone）', '冷启动']);
  assert.equal(second.result.route, 'passed');
  assert.equal(f.answer('device', { choice: 'skip' }).route, 'passed', '最后一张的重放');
  assert.equal(f.ledger().members[0].acceptance.head, sha('a'));
  const signed = f.sign({});
  assert.match(signed.body, /^\*\*设备验收\*\*：实测 1 端、跳过 1 端（Mac：通过；iPhone：跳过（没有测试机））\n/);
  assert.deepEqual(JSON.parse(signed.options), []);
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
  assert.deepEqual(f.ledger().approvals.at(-1).acceptance,
    { text: 'Mac：通过；iPhone：跳过（没有测试机）', passedCount: 1, skippedCount: 1, allSkipped: false, confirmUnverified: false }, '签署留痕');
});

test('全部跳过（0 端实测）：批准卡顶部醒目警示并追加不默认勾选的「确认按 0 端实测合并」；没勾就批准被打回批准卡，勾了才合并，确认项不当作合并后流程', t => {
  const { f, coda } = accepting(t);
  submit(f, installed([{ target: 'Mac' }, { target: 'iPhone' }]));
  verdict(f, 'skip', '没装好');
  assert.equal(verdict(f, 'skip').result.route, 'passed');
  const signed = f.sign({ [coda.runId]: [joiner('deploy', '部署')] });
  assert.ok(signed.body.startsWith('**⚠️ 本轮设备验收全部跳过（0 端实测）：没有任何一端实际验过。** 合并须勾选「确认按 0 端实测合并」。\n'
    + '**设备验收**：实测 0 端、跳过 2 端（Mac：跳过（没装好）；iPhone：跳过）\n**交付**：'), signed.body);
  assert.match(signed.body, new RegExp(`设备验收：已安装 ${sha('a')}（设备验收全部跳过）`));
  assert.doesNotMatch(signed.body, /验收了/);
  const options = JSON.parse(signed.options);
  assert.equal(protocolOptionsProblem(options), null);
  assert.deepEqual(options.map(o => o.id), ['o_0_0', 'confirmUnverified']);
  assert.deepEqual(options[1], { id: 'confirmUnverified', name: '确认按 0 端实测合并', detail: '本轮设备验收全部跳过，没有任何一端实测；勾上才能合并', default: false });
  for (const ticked of [{ o_0_0: true }, { o_0_0: true, confirmUnverified: false }]) {
    const refused = f.answer('approval', { choice: 'approve', options: ticked }, { MODE: 'options' });
    assert.deepEqual([refused.route, refused.feedback], ['approve', `${UNVERIFIED_REFUSAL}。本次没有批准。`]);
  }
  assert.equal(f.ledger().approvals.length, 0, '打回的不记签署');
  assert.equal(f.answer('approval', { choice: 'approve', options: { o_0_0: true, confirmUnverified: true } }, { MODE: 'options' }).route, 'merge');
  const [approval] = f.ledger().approvals;
  assert.equal(approval.acceptance.confirmUnverified, true);
  assert.equal(approval.acceptance.allSkipped, true);
  assert.deepEqual(approval.payload.members[0].selected, [{ workflow: 'deploy', inputs: {} }]);
  assert.ok(!JSON.stringify(f.ledger().members[0].selected).includes('confirmUnverified'));
  // 「暂不合并」不受守卫影响。
  assert.equal(f.run('merge').outputs.route, 'hooks');
  const hook = f.run('hook-next').outputs;
  assert.deepEqual([hook.route, hook.only], ['run', '["deploy"]'], '只跑勾了的合并后流程');
});

test('全部跳过且勾选项放不下一张卡：确认项计入 12 项上限，分页配置后出现在最终清单卡上；没勾被打回（经 configure 回到清单卡），勾了才签署', t => {
  const { f, coda } = accepting(t);
  install(f, `${BACKEND} ${sha('a')}`);
  assert.equal(verdict(f, 'skip').result.route, 'passed');
  assert.equal(f.sign({ [coda.runId]: many(12) }).route, 'configure', '12 项合并后流程加确认项放不下一张卡');
  const page = f.run('configure-next').outputs;
  assert.equal(JSON.parse(page.options).length, 12);
  assert.ok(!page.options.includes('confirmUnverified'));
  f.answer('configure-result', { choice: 'save', options: {} }, { PAGE: page.page });
  const final = f.run('configure-next').outputs;
  assert.equal(final.route, 'card');
  assert.deepEqual(JSON.parse(final.options).map(o => [o.id, o.default]), [['confirmUnverified', false]]);
  assert.match(final.body, /^\*\*⚠️ 本轮设备验收全部跳过（0 端实测）/);
  assert.match(final.body, /设备验收：已安装 [0-9a-f]{40}（设备验收全部跳过）/);
  assert.doesNotMatch(final.body, /验收了/);
  const refused = f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'list' });
  assert.deepEqual([refused.route, refused.feedback], ['configure', `${UNVERIFIED_REFUSAL}。本次没有批准。`]);
  assert.equal(f.run('configure-next').outputs.route, 'card');
  assert.equal(f.answer('approval', { choice: 'approve', options: { confirmUnverified: true } }, { MODE: 'list' }).route, 'merge');
  assert.deepEqual(f.ledger().members[0].selected, []);
});

test('「不行」立即停止后续出卡：清空本阶段的验收签署，写明哪一端与意见退回登记；重放照原结论；这轮验收不再出现在批准卡上', t => {
  const { f } = accepting(t);
  submit(f, installed([{ target: 'Mac' }, { target: 'iPhone' }, { target: 'iPad' }]));
  assert.equal(verdict(f, 'yes').result.route, 'next');
  assert.equal(verdict(f, 'no', '登录后白屏').result.route, 'collect');
  assert.equal(f.answer('device', { choice: 'yes' }).route, 'collect', '重放');
  const state = f.ledger().acceptance;
  assert.deepEqual([state.outcome, state.verdicts], ['returned', [{ target: 'iPhone', verdict: 'rejected', note: '登录后白屏' }]]);
  assert.equal(f.ledger().members[0].acceptance, null);
  assert.match(f.run('context').outputs.text, /### 待处理\n设备验收不通过（iPhone）：\n登录后白屏/);
  const body = f.sign({}).body;
  assert.doesNotMatch(body, /\*\*设备验收\*\*|0 端实测/);
  assert.match(body, /设备验收：未参与/);
});

test('换 head 后旧的验收签署失效：全部跳过的那轮验收，成员换新 head 重新登记后批准卡不再出现汇总与确认项', t => {
  const { f, coda } = accepting(t);
  install(f, `${BACKEND} ${sha('a')}`);
  verdict(f, 'skip');
  assert.match(f.sign({}).body, /0 端实测/);
  assert.equal(f.answer('approval', { choice: 'stop' }, { MODE: 'options' }).route, 'collect');
  f.add(ready(coda.runId, { repo: BACKEND, head: sha('9'), attempt: 2 }));
  f.discover({ ...snapshot(), members: [member('coda', { mapping: 'entry', head: sha('9') })] });
  assert.equal(f.register(coda.runId).route, 'sign');
  const signed = f.sign({});
  assert.doesNotMatch(signed.body, /\*\*设备验收\*\*|0 端实测/);
  assert.deepEqual(JSON.parse(signed.options), []);
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
});

test('带受管泳道：核对后登记进泳道台账；用泳道的端走受管卡，只带唯一的「进入泳道」操作字段、不裸露泳道信息；不用泳道的端走普通卡', t => {
  const { f } = accepting(t);
  assert.equal(submit(f, installed([{ target: '后端泳道', guide: '登录' }, { target: 'Mac', lane: false }], { lane: lane() })).route, 'device');
  assert.deepEqual(f.ledger().lanes, [{ lane: lane(), state: 'active', result: null }]);
  const first = verdict(f, 'yes');
  assert.equal(first.card.route, 'device-lane');
  const fields = JSON.parse(first.card.fields);
  assert.deepEqual(fields, [{ type: 'operations', id: 'lane-enter', label: '进入泳道', steps: [
    { op: 'space.join', args: { id: 'space-a', name: '泳道空间', network: 'net-1' } }, { op: 'machine.open', args: { id: uuid('d') } }] }]);
  assert.equal(fieldsProblem(fields, '设备验收'), null);
  assert.ok(!fields.some(field => field.type === 'code'));
  for (const value of [first.card.heading, first.card.installed, first.card.guide]) assert.doesNotMatch(value, /lane-binding-v1|attemptId|backendCommit|ownerRunId|[{}]/);
  assert.equal(first.result.route, 'next');
  const second = f.run('device-card').outputs;
  assert.deepEqual([second.route, second.heading, second.fields], ['device', '设备验收（2/2 · Mac）', '[]']);
});

test('泳道核对失败带明确原因回到安装卡，已有的合法台账不动：属主不是本运行、后端提交不是冻结的 coda-console/coda 成员 head、字段不合法、同 attemptId 换内容；没有后端成员时不收泳道', t => {
  const { f } = accepting(t);
  assert.equal(submit(f, installed([{ target: '后端泳道' }], { lane: lane() })).route, 'device');
  const before = f.ledger();
  const refused = (note, pattern) => {
    const out = submit(f, note);
    assert.equal(out.route, 'preview');
    assert.match(out.feedback, pattern);
    assert.deepEqual(f.ledger(), before);
  };
  refused(installed([{ target: '后端泳道' }], { lane: lane({ ownerRunId: uuid('e') }) }), new RegExp(`lane 没有通过：lane\\.ownerRunId ${uuid('e')} 不是当前运行 ${RUN}`));
  refused(installed([{ target: '后端泳道' }], { lane: lane({ backendCommit: sha('e') }) }), /lane 没有通过：lane\.backendCommit e{40} 不是冻结成员 github\.com\/coda-console\/coda 的提交 a{40}/);
  refused(installed([{ target: '后端泳道' }], { lane: lane({ host: 'other' }) }), /lane 没有通过：泳道 a{8}-.* 已以不同内容登记，请用新的 attemptId 重开泳道/);
  refused(installed([{ target: '后端泳道' }], { lane: lane({ planDigest: 'sha256:x' }) }), /备注没有通过：lane 不接受字段 planDigest/);
  refused('{"installed":', /备注没有通过：验收清单不是合法的 JSON/);
  refused(JSON.stringify({ items: [{ target: 'Mac' }] }), /「已装好」备注每行写「仓库 提交」（验收清单写在 installed 里）/);
  const other = accepting(t, { repo: 'github.com/acme/coda' }).f;
  const out = submit(other, installed([{ target: '后端泳道' }], { lane: lane() }, 'github.com/acme/coda'));
  assert.equal(out.route, 'preview');
  assert.match(out.feedback, /冻结成员里没有 coda-console\/coda，无法核对 lane\.backendCommit/);
  assert.equal(other.ledger().lanes, undefined);
});

test('lane.backendProjectId 不是登记的 coda-console/coda 成员的项目：退回安装卡重答，台账不动', t => {
  const { f } = accepting(t);
  const out = submit(f, installed([{ target: '后端泳道' }], { lane: lane({ backendProjectId: uuid('f') }) }));
  assert.deepEqual([out.route, out.feedback], ['preview', `lane 没有通过：lane.backendProjectId ${uuid('f')} 不是成员 ${BACKEND} 的项目 ${uuid('b')}。`]);
  assert.equal(f.ledger().lanes, undefined);
});

// 两阶段都有后端仓 coda-console/coda 的成员（同仓两条 PR，第 2 阶段 head d）：第 1 阶段带泳道验收通过、合并后进入第 2 阶段的安装卡，这时上一阶段的泳道还 active。
const SECOND = `${BACKEND} ${sha('d')}`;
function staged(t) {
  const f = fixture(t), snap = snapshot();
  Object.assign(snap.members[0], { repo: BACKEND, projectId: uuid('b'), candidates: [{ id: uuid('b'), name: 'coda' }] });
  f.discover({ ...snap, entryProjectId: uuid('b') });
  const one = f.add(ready('simple-1', { repo: BACKEND, project: uuid('b') })), two = f.add(ready('simple-2', { repo: BACKEND, project: uuid('b'), number: 2, head: sha('d') }));
  assert.equal(f.answer('register', { choice: 'register', note: JSON.stringify({ stages: [{ members: [one.runId] }, { members: [two.runId] }] }) }, { DEVICES: 'true' }).route, 'acceptance');
  f.run('acceptance-heads');
  assert.equal(submit(f, installed([{ target: '后端泳道' }], { lane: lane() })).route, 'device');
  assert.equal(verdict(f, 'yes').result.route, 'passed');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.run('hook-next', { DEVICES: 'true' }).outputs.route, 'acceptance');
  assert.equal(f.run('acceptance-heads').outputs.text, SECOND);
  assert.deepEqual(f.ledger().lanes.map(e => e.state), ['active'], '上一阶段的泳道还在用');
  return f;
}
const secondLane = lane({ attemptId: uuid('e'), space: 'space-e', backendCommit: sha('d') });
const stageTwo = (items, extra = {}) => JSON.stringify({ installed: [SECOND], items, ...extra });
const reclaimOk = (f, id) => { f.files.runs[id] = reclaimRun(id, { instanceReclaimed: 'true', spaceDeleted: 'true', spaceDeletionPending: 'false', environment: 'rig' }); f.run('lane-done', ran(id)); };

test('换轮：下一阶段换新泳道时，先经 run-workflows 在上一阶段泳道的后端项目、提交上回收（run=attemptId、ownerRunId、host、strict）并记下结果再出新卡', t => {
  const f = staged(t), first = lane();
  assert.equal(submit(f, stageTwo([{ target: '后端泳道' }], { lane: secondLane })).route, 'lanes');
  assert.deepEqual(f.ledger().lanes.map(e => [e.lane.attemptId, e.state]), [[first.attemptId, 'reclaim-pending'], [secondLane.attemptId, 'active']]);
  assert.deepEqual(f.ledger().laneLoop, { resume: 'device', queue: [first.attemptId] });
  const next = f.run('lane-next').outputs;
  assert.deepEqual([next.route, next.attempt, next.project, next.commit, JSON.parse(next.inputs)],
    ['reclaim', first.attemptId, first.backendProjectId, first.backendCommit, { host: 'rig', run: first.attemptId, ownerRunId: RUN, strict: true }]);
  reclaimOk(f, 'reclaim-1');
  assert.deepEqual(f.ledger().lanes[0].state, 'reclaimed');
  f.run('lane-error', { ATTEMPT: first.attemptId, NODE: 'reclaim' });
  assert.equal(f.ledger().lanes[0].state, 'reclaimed', '已移出队列的重放不覆盖已落盘的结果');
  assert.equal(f.run('lane-next').outputs.route, 'device', '收完再出卡');
  const card = f.run('device-card').outputs;
  assert.equal(card.route, 'device-lane');
  assert.equal(JSON.parse(card.fields)[0].steps[0].args.id, 'space-e');
});

test('换轮落盘后中断、重放同一安装答复：泳道复用不再换下，但台账里旧泳道仍待回收，照样先走 lanes 回收再出卡', t => {
  const f = staged(t), first = lane();
  const note = stageTwo([{ target: '后端泳道' }], { lane: secondLane });
  assert.equal(submit(f, note).route, 'lanes');
  assert.equal(submit(f, note).route, 'lanes', '重放仍先回收旧泳道');
  assert.deepEqual(f.ledger().lanes.map(e => [e.lane.attemptId, e.state]), [[first.attemptId, 'reclaim-pending'], [secondLane.attemptId, 'active']]);
  assert.equal(f.run('lane-next').outputs.attempt, first.attemptId);
});

test('多仓交付管着泳道：签署时剔除成员自带的 preview-lane-reclaim（其余挂点照常）；全部合并后统一回收，结束汇总如实写明实例已回收、空间待删除并提示须人工处理', t => {
  const { f, coda, ui } = accepting(t, { withUi: true });
  submit(f, installed([{ target: '后端泳道' }], { lane: lane() }));
  assert.equal(verdict(f, 'yes').result.route, 'passed');
  const reclaim = joiner('preview-lane-reclaim', '回收泳道', [{ id: 'run', label: '运行' }]);
  const signed = f.sign({ [coda.runId]: [joiner('deploy', '部署'), reclaim], [ui.runId]: [joiner('deploy', '部署'), reclaim] });
  // 只剔除泳道后端项目（coda 成员）自带的回收；ui 项目自己的 preview-lane-reclaim 照常列出。宿主给的 optionsDigest 原样保留。
  assert.deepEqual(f.ledger().members.map(m => m.offered.map(o => o.id)), [['deploy'], ['deploy', 'preview-lane-reclaim']]);
  assert.deepEqual(f.ledger().members.map(m => m.optionsDigest), [DIGEST('1'), DIGEST('1')]);
  assert.deepEqual(JSON.parse(signed.options).map(o => o.id), ['o_0_0', 'o_1_0', 'o_1_1']);
  assert.equal(f.answer('approval', { choice: 'approve', options: { o_0_0: true, o_1_0: true } }, { MODE: 'options' }).route, 'merge');
  assert.equal(deliverAll(f), 'lanes', '合并完成先统一回收');
  assert.deepEqual(f.ledger().members.map(m => m.selected.map(h => [h.workflow, h.state])), [[['deploy', 'succeeded']], [['deploy', 'succeeded']]]);
  assert.equal(f.ledger().lanes[0].state, 'reclaim-pending');
  const next = f.run('lane-next').outputs;
  assert.deepEqual([next.route, next.project, next.commit], ['reclaim', uuid('b'), sha('a')]);
  f.files.runs['reclaim-1'] = reclaimRun('reclaim-1', { instanceReclaimed: true, spaceDeleted: false, spaceDeletionPending: true });
  f.run('lane-done', ran('reclaim-1'));
  assert.equal(f.run('lane-next').outputs.route, 'done');
  const text = f.run('summary').outputs.text;
  assert.ok(text.includes(`### 受管泳道回收\n- 泳道 ${uuid('a')}（空间 space-a）：实例已回收，空间待删除\n`), text);
  assert.match(text, /⚠️ 还有 1 条泳道没有收完（回收失败或空间未删除），须人工处理：a{8}-.*（实例已回收，空间待删除）/);
});

test('放弃交付统一回收：暂不合并时读不到回收输出记为失败、照常回到登记，下一轮出卡前先前失败的再收一次；放弃时回收出错照实记下原始错误与回收运行，放弃的结束输出逐条写明并提示须人工处理', t => {
  const { f, register } = accepting(t);
  const first = lane(), second = lane({ attemptId: uuid('e'), space: 'space-e' });
  submit(f, installed([{ target: '后端泳道' }], { lane: first }));
  verdict(f, 'yes');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'stop' }, { MODE: 'options' }).route, 'lanes');
  f.run('lane-next');
  f.files.runs['reclaim-1'] = reclaimRun('reclaim-1');
  f.run('lane-done', ran('reclaim-1'));
  assert.deepEqual(f.ledger().lanes.map(e => e.state), ['failed']);
  assert.match(f.ledger().lanes[0].result.error, /读不到回收运行 coda:\/\/workflow-runs\/reclaim-1 的输出/);
  assert.equal(f.run('lane-next').outputs.route, 'collect', '回收失败也照常回到登记');
  register();
  assert.equal(submit(f, installed([{ target: '后端泳道' }], { lane: second })).route, 'lanes', '先前失败的在出卡前再收一次');
  assert.deepEqual(f.ledger().laneLoop, { resume: 'device', queue: [first.attemptId] });
  assert.equal(f.run('lane-next').outputs.attempt, first.attemptId);
  reclaimOk(f, 'reclaim-2');
  assert.equal(f.run('lane-next').outputs.route, 'device');
  verdict(f, 'yes');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'stop' }, { MODE: 'options' }).route, 'lanes');
  assert.equal(f.run('lane-next').outputs.attempt, second.attemptId);
  f.files.history['lane-reclaim'] = [{ executionId: 'e-1', error: 'preview-lane-reclaim 没有成功：后端不可达', called: [{ run: 'reclaim-3' }] }];
  f.run('lane-error', { NODE: 'lane-reclaim' });
  assert.equal(f.run('lane-next').outputs.route, 'collect');
  assert.equal(f.answer('register', { choice: 'stop' }).route, 'lanes');
  assert.equal(f.ledger().state, 'stopped');
  assert.deepEqual(f.ledger().lanes.map(e => e.state), ['reclaimed', 'failed']);
  assert.equal(f.run('lane-next').outputs.attempt, second.attemptId, '先前失败的再收一次');
  f.files.history['lane-reclaim'] = [{ executionId: 'e-2', error: 'preview-lane-reclaim 没有成功：后端不可达', called: [{ run: 'reclaim-4' }] }];
  f.run('lane-error', { NODE: 'lane-reclaim' });
  assert.deepEqual(f.ledger().lanes.map(e => e.state), ['reclaimed', 'failed']);
  assert.equal(f.run('lane-next').outputs.route, 'stop');
  assert.equal(f.run('stopped').outputs.lanes, [`- 泳道 ${first.attemptId}（空间 space-a）：已回收，空间已删除（rig）`,
    `- 泳道 ${second.attemptId}（空间 space-e）：回收失败：preview-lane-reclaim 没有成功：后端不可达（回收运行 coda://workflow-runs/reclaim-4）`,
    `⚠️ 还有 1 条泳道没有收完（回收失败或空间未删除），须人工处理：${second.attemptId}（回收失败：preview-lane-reclaim 没有成功：后端不可达（回收运行 coda://workflow-runs/reclaim-4））`].join('\n'));
});

test('没有泳道时各结束路径照原样：放弃直接结束（结束输出为空），合并完成直接进交付结果，不进回收循环', t => {
  const { f } = accepting(t);
  install(f, `${BACKEND} ${sha('a')}`);
  verdict(f, 'yes');
  f.sign({});
  f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  assert.equal(deliverAll(f), 'done');
  assert.doesNotMatch(f.run('summary').outputs.text, /受管泳道/);
  assert.equal(f.ledger().lanes, undefined);
  const g = accepting(t).f;
  assert.equal(g.answer('register', { choice: 'stop' }).route, 'stop');
  assert.equal(g.run('stopped').outputs.lanes, '');
});

// —— 10. 整体评审修复（块 A）：真实泳道输出、显式安装答复、退回即回收、签署覆盖逐端结论、交付结果按阶段留存验收、按项目去重回收 ——
// 批次 2（coda@be590f44）preview-lane-open（managed=true）的真实输出：没有 backendProjectId，projectId 是泳道里 demo-repo 的项目。
const realLane = (over = {}) => ({ attemptId: uuid('a'), ownerRunId: RUN, host: 'rig', space: 'space-a', spaceName: '泳道空间', network: 'net-1', machine: uuid('d'),
  backendCommit: sha('a'), environment: 'preview', projectId: 'demo-project', fixtureCommit: sha('f'), ...over });
const reclaimed = (f, id) => { f.files.runs[id] = reclaimRun(id, { instanceReclaimed: true, spaceDeleted: true }); f.run('lane-done', ran(id)); };

test('批次 2 真实泳道输出（11 字段、没有 backendProjectId）原样提交：后端项目取冻结的 coda-console/coda 成员的项目，projectId 只记为 demoProjectId；回收在后端项目上跑', t => {
  const { f } = accepting(t);
  const refused = (value, pattern) => {
    const out = submit(f, installed([{ target: '后端泳道' }], { lane: value }));
    assert.equal(out.route, 'preview');
    assert.match(out.feedback, pattern);
    assert.equal(f.ledger().lanes, undefined, '台账不动');
  };
  refused(realLane({ backendProjectId: 'other' }), new RegExp(`^lane 没有通过：lane\\.backendProjectId other 不是成员 ${BACKEND} 的项目 ${uuid('b')}。$`));
  refused(realLane({ projectId: uuid('b') }), new RegExp(`^lane 没有通过：lane\\.projectId ${uuid('b')} 是成员 ${BACKEND} 的项目；projectId 应是泳道里 demo-repo 的项目。$`));
  refused(realLane({ backendProjectId: 'demo-project' }), new RegExp(`^备注没有通过：${DEMO_PROJECT}。`));
  refused(realLane({ ownerRunId: uuid('e') }), /lane\.ownerRunId .* 不是当前运行/);
  refused(realLane({ fixtureCommit: 'abc' }), /lane\.fixtureCommit 须为 40 位小写十六进制提交/);
  refused(realLane({ planDigest: 'sha256:x' }), /lane 不接受字段 planDigest/);
  assert.equal(submit(f, installed([{ target: '后端泳道' }, { target: 'Mac', lane: false }], { lane: realLane() })).route, 'device');
  const { projectId, ...rest } = realLane(), stored = { ...rest, demoProjectId: 'demo-project', backendProjectId: uuid('b') };
  assert.deepEqual(f.ledger().lanes, [{ lane: stored, state: 'active', result: null }]);
  assert.deepEqual(f.ledger().acceptance.lane, stored);
  // 带了与成员项目相同的 backendProjectId 也照收：补齐后内容一样，同一泳道复用。
  assert.equal(submit(f, installed([{ target: '后端泳道' }, { target: 'Mac', lane: false }], { lane: realLane({ backendProjectId: uuid('b') }) })).route, 'device');
  assert.deepEqual(f.ledger().lanes, [{ lane: stored, state: 'active', result: null }]);
  const card = f.run('device-card').outputs;
  assert.equal(card.route, 'device-lane');
  assert.deepEqual(JSON.parse(card.fields)[0].steps, [{ op: 'space.join', args: { id: 'space-a', name: '泳道空间', network: 'net-1' } }, { op: 'machine.open', args: { id: uuid('d') } }]);
  for (const value of [card.heading, card.installed, card.guide]) assert.doesNotMatch(value, /demo-project|fixtureCommit|environment/);
  assert.equal(f.answer('device', { choice: 'no', note: '接口报错' }).route, 'lanes');
  const next = f.run('lane-next').outputs;
  assert.deepEqual([next.route, next.project, next.commit, JSON.parse(next.inputs)],
    ['reclaim', uuid('b'), sha('a'), { host: 'rig', run: uuid('a'), ownerRunId: RUN, strict: true }], '回收在后端项目、后端提交上跑，不在 demo-repo 的项目');
});

test('「已装好」识别合法的验收清单：双端清单（installed、items、lane）照常登记泳道、串行分端出卡；{"status":"installed"} 等仍按纯文本逐行核对；清单写错退回安装卡；「提交验收清单」严格按 JSON', t => {
  const { f } = accepting(t);
  // 不是清单的 JSON（有清单以外的键）：按纯文本逐行核对「仓库 提交」。
  const status = install(f, '{"status":"installed"}');
  assert.equal(status.route, 'preview');
  assert.ok(status.feedback.startsWith('「{"status":"installed"}」不是当前阶段成员的仓库与 head'), status.feedback);
  assert.equal(f.ledger().acceptance, undefined, '没有按 JSON 记下分端验收项');
  // 是清单就照清单校验：写错退回安装卡，不当纯文本。
  assert.match(install(f, installed([{ target: 'Mac', guide: '1\n2\n3\n4' }])).feedback, /^备注没有通过：items\[0\]\.guide 超过 3 行上限。/);
  assert.match(install(f, installed([{ target: '后端泳道' }], { lane: lane({ planDigest: 'sha256:x' }) })).feedback, /^备注没有通过：lane 不接受字段 planDigest。/);
  assert.equal(f.ledger().lanes, undefined);
  // 「提交验收清单」严格按 JSON：纯文本、未知键（如 item）都明确退回。
  assert.match(submit(f, `${BACKEND} ${sha('a')}`).feedback, /^备注没有通过：验收清单不是合法的 JSON。/);
  assert.match(submit(f, JSON.stringify({ installed: [`${BACKEND} ${sha('a')}`], status: 'installed' })).feedback, /^备注没有通过：备注有不认识的字段 status/);
  assert.match(submit(f, '{"item":[]}').feedback, /^备注没有通过：备注有不认识的字段 item。/);
  assert.equal(install(f, `  ${BACKEND} ${sha('a')}  \n`).route, 'device');
  assert.deepEqual(f.ledger().acceptance.items, [{ target: '设备', guide: '', lane: false }]);
  // 用「已装好」提交合法双端清单：登记泳道，逐张出卡（受管卡、普通卡）。
  assert.equal(install(f, installed([{ target: '后端泳道', guide: '登录' }, { target: 'Mac', lane: false }], { lane: lane() })).route, 'device');
  assert.deepEqual(f.ledger().acceptance.items.map(i => [i.target, i.lane]), [['后端泳道', true], ['Mac', false]]);
  assert.deepEqual(f.ledger().lanes, [{ lane: lane(), state: 'active', result: null }]);
  const first = verdict(f, 'yes');
  assert.deepEqual([first.card.route, first.card.heading, first.card.installed, first.result.route], ['device-lane', '设备验收（1/2 · 后端泳道）', `${BACKEND} ${sha('a')}`, 'next']);
  const second = verdict(f, 'skip', '没带电脑');
  assert.deepEqual([second.card.route, second.card.heading, second.result.route], ['device', '设备验收（2/2 · Mac）', 'passed']);
  assert.equal(f.ledger().members[0].acceptance.head, sha('a'));
});

test('受管卡选「不行」：这一轮 active 的泳道立即转为待回收，段内先收完（续接 collect）再回到登记；重放同一答复照已存的回收路线走；下一轮改用普通设备不再占着旧泳道', t => {
  const { f, register } = accepting(t);
  assert.equal(submit(f, installed([{ target: '后端泳道' }, { target: 'Mac', lane: false }], { lane: lane() })).route, 'device');
  const out = verdict(f, 'no', '接口报错');
  assert.deepEqual([out.card.route, out.result.route], ['device-lane', 'lanes']);
  assert.deepEqual(f.ledger().lanes.map(e => e.state), ['reclaim-pending']);
  assert.deepEqual(f.ledger().laneLoop, { resume: 'collect', queue: [uuid('a')] });
  assert.match(f.run('context').outputs.text, /设备验收不通过（后端泳道）：\n接口报错/);
  // 落盘后中断、重放同一张卡的答复：照已存的回收路线走，不丢回收队列与去向。
  assert.equal(f.answer('device', { choice: 'no', note: '接口报错' }).route, 'lanes');
  assert.deepEqual(f.ledger().laneLoop, { resume: 'collect', queue: [uuid('a')] });
  assert.equal(f.run('lane-next').outputs.attempt, uuid('a'));
  reclaimed(f, 'reclaim-1');
  assert.equal(f.run('lane-next').outputs.route, 'collect', '收完再交回登记');
  assert.deepEqual(f.ledger().lanes.map(e => e.state), ['reclaimed']);
  // 修改后下一轮改用普通设备：没有 active 的泳道，直接出普通卡，不再回收。
  register();
  assert.equal(install(f, `${BACKEND} ${sha('a')}`).route, 'device');
  assert.equal(f.run('device-card').outputs.route, 'device');
  // 没有泳道时「不行」照旧直接回到登记。
  assert.equal(f.answer('device', { choice: 'no', note: '还是不对' }).route, 'collect');
});

test('从受管泳道一轮改回普通设备一轮（下一阶段「已装好」不带 lane）：先回收还 active 的旧泳道（续接 device）再出普通卡；重放同一答复仍先回收', t => {
  const f = staged(t);
  assert.equal(install(f, SECOND).route, 'lanes');
  assert.equal(install(f, SECOND).route, 'lanes', '重放');
  assert.deepEqual(f.ledger().laneLoop, { resume: 'device', queue: [uuid('a')] });
  assert.deepEqual([f.ledger().lanes[0].state, f.ledger().acceptance.lane], ['reclaim-pending', null]);
  f.run('lane-next');
  reclaimOk(f, 'reclaim-1');
  assert.equal(f.run('lane-next').outputs.route, 'device');
  assert.equal(f.run('device-card').outputs.route, 'device');
});

test('安装卡「回到登记」：备注必填；还有 active 的泳道先在段内回收（续接 collect），没有泳道直接回到登记', t => {
  const { f } = accepting(t);
  assert.deepEqual(f.answer('preview', { choice: 'back', note: ' ' }), { feedback: '回到登记必须在备注中写原因。', route: 'preview' });
  assert.equal(f.answer('preview', { choice: 'back', note: '先改文案' }).route, 'collect');
  assert.match(f.run('context').outputs.text, /安装预览版需处理：\n先改文案/);
  const g = staged(t);
  assert.equal(g.answer('preview', { choice: 'back', note: '后端还要改' }).route, 'lanes');
  assert.deepEqual(g.ledger().laneLoop, { resume: 'collect', queue: [uuid('a')] });
  g.run('lane-next');
  reclaimOk(g, 'reclaim-1');
  assert.equal(g.run('lane-next').outputs.route, 'collect');
  assert.deepEqual(g.ledger().lanes.map(e => e.state), ['reclaimed']);
});

test('签署内容覆盖逐端结论、实际安装、是否全部跳过与这次的确认：「全通过」与「全跳过并确认」摘要不同；重放时没勾确认对不上已确认的签署，不放行', t => {
  const signWith = (verdicts, options) => {
    const { f, coda } = accepting(t);
    submit(f, installed([{ target: 'Mac' }, { target: 'iPhone' }]));
    for (const [choice, note] of verdicts) verdict(f, choice, note);
    f.sign({ [coda.runId]: [joiner('deploy', '部署')] });
    assert.equal(f.answer('approval', { choice: 'approve', options }, { MODE: 'options' }).route, 'merge');
    return f;
  };
  const passed = signWith([['yes', '正常'], ['yes']], { o_0_0: true }), skipped = signWith([['skip', '没带电脑'], ['skip']], { o_0_0: true, confirmUnverified: true });
  const [a] = passed.ledger().approvals, [b] = skipped.ledger().approvals;
  assert.deepEqual(a.payload.acceptance, { items: [{ target: 'Mac', verdict: 'passed', reason: '', note: '正常' }, { target: 'iPhone', verdict: 'passed', reason: '', note: '' }],
    installed: [{ repo: BACKEND, commit: sha('a') }], allSkipped: false, confirmUnverified: false });
  assert.deepEqual(b.payload.acceptance, { items: [{ target: 'Mac', verdict: 'skipped', reason: '没带电脑', note: '' }, { target: 'iPhone', verdict: 'skipped', reason: '', note: '' }],
    installed: [{ repo: BACKEND, commit: sha('a') }], allSkipped: true, confirmUnverified: true });
  const { acceptance: x, ...restA } = a.payload, { acceptance: y, ...restB } = b.payload;
  assert.deepEqual(restA, restB, '版本、成员与勾选的动作都相同');
  assert.notEqual(a.payloadDigest, b.payloadDigest);
  assert.deepEqual([a.payloadDigest, b.payloadDigest], [digestOf(a.payload), digestOf(b.payload)]);
  assert.equal(passed.ledger().members[0].approvalDigest, a.payloadDigest);
  // 重放：同样的勾选却没勾确认，对不上已确认的签署：不放行、不多记；勾了才照原出口去合并。
  const before = skipped.ledger();
  assert.equal(skipped.answer('approval', { choice: 'approve', options: { o_0_0: true } }, { MODE: 'options' }).route, 'collect');
  assert.deepEqual(skipped.ledger(), before);
  assert.equal(skipped.answer('approval', { choice: 'approve', options: { o_0_0: true, confirmUnverified: true } }, { MODE: 'options' }).route, 'merge');
  const signed = skipped.ledger();
  assert.equal(signed.approvals.length, 1);
  assert.equal(currentApproval(signed, 0), signed.approvals[0]);
});

test('合并途中按落盘的签署核对（不按已缩小的待合并成员重建）：首仓合并后签署仍有效，台账里的验收快照换了就失效', t => {
  const { f } = accepting(t, { withUi: true });
  submit(f, installed([{ target: 'Mac' }]));
  verdict(f, 'yes');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
  assert.equal(f.run('merge').outputs.route, 'hooks');
  const l = f.ledger();
  assert.deepEqual(l.members.map(m => Boolean(m.merge)), [true, false]);
  assert.equal(currentApproval(l, 0), l.approvals[0]);
  const changed = structuredClone(l);
  changed.acceptance.verdicts[0].note = '改过';
  assert.equal(currentApproval(changed, 0), null);
  delete changed.acceptance;
  assert.equal(currentApproval(changed, 0), null);
  assert.equal(deliverAll(f), 'done');
  assert.deepEqual(f.ledger().members.map(m => Boolean(m.merge)), [true, true]);
});

test('交付结果按阶段写明设备验收：验收的 head、逐端结论与跳过原因、0 端实测（已确认），不受下一阶段覆写台账里的验收影响', t => {
  const f = fixture(t);
  f.discover(snapshot());
  const one = f.add(ready('simple-1')), two = f.add(ready('simple-2', { number: 2, head: sha('d') }));
  assert.equal(f.answer('register', { choice: 'register', note: JSON.stringify({ stages: [{ members: [one.runId] }, { members: [two.runId] }] }) }, { DEVICES: 'true' }).route, 'acceptance');
  f.run('acceptance-heads');
  assert.equal(install(f, `github.com/acme/coda ${sha('a')}`).route, 'device');
  assert.equal(verdict(f, 'yes', '正常').result.route, 'passed');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.run('hook-next', { DEVICES: 'true' }).outputs.route, 'acceptance');
  f.run('acceptance-heads');
  assert.equal(submit(f, JSON.stringify({ installed: [`github.com/acme/coda ${sha('d')}`], items: [{ target: 'Mac' }, { target: 'iPhone' }] })).route, 'device');
  verdict(f, 'skip', '没带电脑');
  assert.equal(verdict(f, 'skip').result.route, 'passed');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'approve', options: { confirmUnverified: true } }, { MODE: 'options' }).route, 'merge');
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(f.run('hook-next').outputs.route, 'done');
  assert.equal(f.ledger().acceptance.stage, f.ledger().stages[1].id, '台账里的验收已是第 2 阶段的');
  const text = f.run('summary').outputs.text;
  assert.ok(text.includes(['### 设备验收',
    `- 第 1 阶段（验收 github.com/acme/coda ${sha('a')}）：实测 1 端、跳过 0 端：设备：通过（正常）`,
    `- 第 2 阶段（验收 github.com/acme/coda ${sha('d')}）：0 端实测（已确认）：Mac：跳过（没带电脑）；iPhone：跳过`].join('\n')), text);
  // 没开设备验收的交付：交付结果没有这一段。
  const g = fixture(t);
  g.discover(snapshot());
  g.add(ready('simple-1'));
  g.register('simple-1');
  g.sign({});
  g.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' });
  assert.equal(deliverAll(g), 'done');
  assert.doesNotMatch(g.run('summary').outputs.text, /设备验收/);
});

test('绑定变化重签时同样按项目去重：泳道后端项目的成员剔除 preview-lane-reclaim，别的成员项目照常列出；optionsDigest 用宿主重列的原值', t => {
  const { f, coda, ui } = accepting(t, { withUi: true });
  submit(f, installed([{ target: '后端泳道' }], { lane: lane() }));
  verdict(f, 'yes');
  f.sign({ [coda.runId]: [joiner('deploy', '部署')], [ui.runId]: [joiner('deploy', '部署')] });
  assert.equal(f.answer('approval', { choice: 'approve', options: { o_0_0: true, o_1_0: true } }, { MODE: 'options' }).route, 'merge');
  const reclaim = joiner('preview-lane-reclaim', '回收泳道', [{ id: 'run', label: '运行' }]), relisted = JSON.stringify([joiner('deploy', '部署'), reclaim]);
  const conflict = () => {
    assert.equal(f.run('hook-next').outputs.route, 'run');
    f.files.history['run-hook'] = BINDING;
    assert.equal(f.run('hook-error').outputs.route, 'rebind');
    assert.equal(f.run('hook-failed', { LIST: relisted, DIGEST: DIGEST('9') }).outputs.route, 'reapprove');
    const member = f.ledger().members[f.ledger().cursor];
    return [member.rebind.offered.map(o => o.id), member.rebind.optionsDigest];
  };
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.deepEqual(conflict(), [['deploy'], DIGEST('9')], 'coda 是泳道的后端项目：由本交付统一回收');
  assert.equal(f.answer('rebind', { choice: 'skip' }, { PAGE: '0' }).route, 'next');
  assert.equal(f.run('hook-next').outputs.route, 'merge');
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.deepEqual(conflict(), [['deploy', 'preview-lane-reclaim'], DIGEST('9')], 'ui 项目自己的回收照常列出');
});

// —— 11. 第 2 轮整体评审修复（C1）：验收通过后的退回出口统一作废本轮、回收泳道；只接管宿主允许本交付调用的项目里的泳道 ——

test('验收通过后批准卡「暂不合并」：本轮验收与未合并签署作废，先回收 active 泳道（续接 collect）再回到登记；重放同一答复照样先回收；下一轮不能复用已转待回收的 attemptId，换新泳道照常', t => {
  const { f, register } = accepting(t);
  const first = lane(), second = lane({ attemptId: uuid('e'), space: 'space-e' });
  submit(f, installed([{ target: '后端泳道' }], { lane: first }));
  assert.equal(verdict(f, 'yes').result.route, 'passed');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'stop', note: '再看看' }, { MODE: 'options' }).route, 'lanes');
  const paused = f.ledger();
  assert.deepEqual(paused.lanes.map(e => e.state), ['reclaim-pending']);
  assert.deepEqual(paused.laneLoop, { resume: 'collect', queue: [first.attemptId] });
  assert.equal(paused.acceptance, undefined, '本轮验收作废');
  assert.equal(paused.members[0].acceptance, null);
  assert.deepEqual(paused.approvals, []);
  // 落盘后中断、重放同一张批准卡的答复：照样先回收，不丢队列与去向。
  assert.equal(f.answer('approval', { choice: 'stop', note: '再看看' }, { MODE: 'options' }).route, 'lanes');
  assert.deepEqual(f.ledger().laneLoop, { resume: 'collect', queue: [first.attemptId] });
  const reused = submit(f, installed([{ target: '后端泳道' }], { lane: first }));
  assert.deepEqual([reused.route, reused.feedback], ['preview', `lane 没有通过：泳道 ${first.attemptId} 已转为 reclaim-pending，请用新的 attemptId 重开泳道。`]);
  const next = f.run('lane-next').outputs;
  assert.deepEqual([next.route, next.attempt, next.project, next.commit, JSON.parse(next.inputs)],
    ['reclaim', first.attemptId, first.backendProjectId, first.backendCommit, { host: 'rig', run: first.attemptId, ownerRunId: RUN, strict: true }]);
  reclaimOk(f, 'reclaim-1');
  assert.equal(f.run('lane-next').outputs.route, 'collect', '收完再回到登记');
  assert.match(f.run('context').outputs.text, /### 待处理\n用户选了暂不合并：\n再看看/);
  register();
  const again = submit(f, installed([{ target: '后端泳道' }], { lane: first }));
  assert.deepEqual([again.route, again.feedback], ['preview', `lane 没有通过：泳道 ${first.attemptId} 已转为 reclaimed，请用新的 attemptId 重开泳道。`]);
  assert.equal(submit(f, installed([{ target: '后端泳道' }], { lane: second })).route, 'device');
  assert.deepEqual(f.ledger().lanes.map(e => [e.lane.attemptId, e.state]), [[first.attemptId, 'reclaimed'], [second.attemptId, 'active']]);
  // 没有泳道的交付「暂不合并」照旧直接回到登记。
  const g = accepting(t).f;
  install(g, `${BACKEND} ${sha('a')}`);
  verdict(g, 'yes');
  g.sign({});
  assert.equal(g.answer('approval', { choice: 'stop' }, { MODE: 'options' }).route, 'collect');
  assert.equal(g.ledger().acceptance, undefined);
});

test('批准后合并前 PR 漂移（recheck）：本轮签署与验收作废，先回收 active 泳道（续接 collect）再回到登记；重放照样先回收', t => {
  const { f } = accepting(t);
  submit(f, installed([{ target: '后端泳道' }], { lane: lane() }));
  verdict(f, 'yes');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
  f.files.prs[f.ledger().members[0].ready.pr.url].headRefOid = sha('9');
  assert.equal(f.run('merge').outputs.route, 'lanes');
  const l = f.ledger();
  assert.deepEqual([l.state, l.members[0].status, l.members[0].acceptance, l.acceptance, l.approvals], ['collecting', 'needs-recheck', null, undefined, []]);
  assert.deepEqual(l.lanes.map(e => e.state), ['reclaim-pending']);
  assert.deepEqual(l.laneLoop, { resume: 'collect', queue: [uuid('a')] });
  assert.match(f.run('context').outputs.text, /与签署的不符/);
  assert.ok(!f.calls().some(call => call[0] === 'gh' && call[1] === 'pr' && call[2] === 'merge'), '没有发起合并');
  assert.equal(f.run('merge').outputs.route, 'lanes', '重放照样先回收');
  f.run('lane-next');
  reclaimOk(f, 'reclaim-1');
  assert.equal(f.run('lane-next').outputs.route, 'collect');
  assert.deepEqual(f.ledger().lanes.map(e => e.state), ['reclaimed']);
});

test('合并前发现没有有效签署（台账里的验收快照对不上）：同样作废本轮、先回收 active 泳道再回到登记', t => {
  const { f } = accepting(t);
  submit(f, installed([{ target: '后端泳道' }], { lane: lane() }));
  verdict(f, 'yes');
  f.sign({});
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
  const changed = f.ledger();
  changed.acceptance.verdicts[0].note = '改过';
  saveAtomic(join(f.artifacts, 'deliver.json'), changed);
  assert.equal(f.run('merge').outputs.route, 'lanes');
  const l = f.ledger();
  assert.deepEqual([l.state, l.acceptance, l.approvals, l.laneLoop], ['collecting', undefined, [], { resume: 'collect', queue: [uuid('a')] }]);
  assert.match(f.run('context').outputs.text, /没有本阶段有效的签署/);
});

test('非环境交付：后端成员不在发起项目时不接管泳道，退回安装卡、不登记，列出 attemptId、backendProjectId、host 供在后端项目直接回收；后端就在发起项目时照常接管', t => {
  const f = plainFixture(t);
  f.run('plain');
  const ui = f.add(ready('simple-1', { project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  const coda = f.add(ready('simple-2', { repo: BACKEND, project: uuid('b'), number: 2 }));
  assert.equal(f.answer('register', { choice: 'register', note: `${ui.runId}\n${coda.runId}` }, { DEVICES: 'true' }).route, 'acceptance');
  // 旧台账没记发起项目：向宿主问本运行的项目。
  saveAtomic(join(f.artifacts, 'deliver.json'), { ...f.ledger(), entryProjectId: null });
  const out = submit(f, installed([{ target: '后端泳道' }], { lane: lane() }));
  assert.equal(out.route, 'preview');
  assert.ok(out.feedback.startsWith('lane 没有通过：非环境交付无法经宿主回收外部后端项目的泳道。宿主只许本交付调用项目 p-coda，'), out.feedback);
  for (const text of [`attemptId ${uuid('a')}`, `backendProjectId ${uuid('b')}`, 'host rig', `run=${uuid('a')}、ownerRunId=${RUN}、host=rig、strict=true`, 'preview-lane-reclaim']) {
    assert.ok(out.feedback.includes(text), text);
  }
  assert.deepEqual([f.ledger().lanes, f.ledger().acceptance], [undefined, undefined], '台账不动');
  assert.equal(install(f, `${BACKEND} ${sha('a')}`).route, 'device', '不带泳道照常验收');
  const g = plainFixture(t);
  g.files.runs[RUN].project = uuid('b');
  g.run('plain');
  g.add(ready('simple-2', { repo: BACKEND, project: uuid('b'), number: 2 }));
  assert.equal(g.answer('register', { choice: 'register', note: 'simple-2' }, { DEVICES: 'true' }).route, 'acceptance');
  assert.equal(submit(g, installed([{ target: '后端泳道' }], { lane: lane() })).route, 'device');
  assert.deepEqual(g.ledger().lanes, [{ lane: lane(), state: 'active', result: null }]);
});

test('环境模式：后端成员是冻结环境里唯一登记的成员项目（不是入口）时照常接管泳道', t => {
  const f = fixture(t);
  f.discover({ version: 1, checkoutId: 'checkout-1', entryProjectId: 'p-ui', members: [member('ui', { mapping: 'entry', head: sha('c') }),
    member('coda', { repo: BACKEND, projectId: uuid('b'), candidates: [{ id: uuid('b'), name: 'coda' }], head: sha('a') })] });
  f.add(ready('simple-1', { project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  f.add(ready('simple-2', { repo: BACKEND, project: uuid('b'), number: 2 }));
  assert.equal(f.answer('register', { choice: 'register', note: 'simple-1\nsimple-2' }, { DEVICES: 'true' }).route, 'acceptance');
  assert.equal(submit(f, installed([{ target: '后端泳道' }], { lane: lane() })).route, 'device');
  assert.deepEqual(f.ledger().lanes, [{ lane: lane(), state: 'active', result: null }]);
  assert.equal(f.run('device-card').outputs.route, 'device-lane');
});
