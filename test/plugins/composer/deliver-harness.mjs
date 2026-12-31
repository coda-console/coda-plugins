// 需求交付测试共用的夹具（deliver.test.mjs 与 deliver-acceptance.test.mjs）：脚本真跑，对着假的 coda、gh 与 npm。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PR_QUERY } from '../../../plugins/composer/scripts/deliver-lib.mjs';

export const script = fileURLToPath(new URL('../../../plugins/composer/scripts/deliver.mjs', import.meta.url));
export const RUN = '11111111-1111-4111-8111-111111111111';
export const sha = seed => seed.repeat(40).slice(0, 40);
export const DIGEST = seed => `sha256:${seed.repeat(64).slice(0, 64)}`;

// —— 环境改动清单的成员 ——
// 工作区的改动清单 v2：成员按仓实例认，state、reasons 是 delivery 里的两项。没有入口仓。
export const member = (mount, { state = 'ready', reasons = [], ...over } = {}) => { const name = mount.split('/').at(-1); return { instanceId: `i-${mount.replaceAll('/', '-')}`, mount, repo: `github.com/acme/${name}`, projectId: `p-${name}`,
  baseRef: 'main', frozenCommit: sha('f'), expectedBranch: 'work', worktree: 'present', branch: 'work', head: sha('1'), dirty: false, descendsFromFrozen: true, treeChanged: true, delivery: { state, reasons }, ...over }; };
export const snapshot = (...members) => ({ version: 2, workspaceId: 'workspace-1', environmentId: 'environment-1', members: [member('coda', { head: sha('a') }), ...members] });
// 按目录开的多仓会话的改动清单 v1：成员按目录与项目认，没有仓实例；入口在最前、目录是 self。over 可以改 disposition、reasons、mapping 等。
export const legacy = (mount, { project = `p-${mount}`, ...over } = {}) => ({ mount, repo: `github.com/acme/${mount}`, baseRef: 'main', frozenCommit: sha('f'), expectedBranch: 'work', mapping: 'unique', projectId: project,
  candidates: [{ id: project, name: mount }], worktree: 'present', branch: 'work', head: sha('1'), dirty: false, descendsFromFrozen: true, treeChanged: true, disposition: 'ready', reasons: [], ...over });
export const legacyStill = (mount, over = {}) => legacy(mount, { head: sha('f'), treeChanged: false, disposition: 'unchanged', ...over });
export const legacyEntry = (over = {}) => legacyStill('self', { mapping: 'entry', project: 'p-coda', repo: 'github.com/acme/coda', candidates: [{ id: 'p-coda', name: 'coda' }], ...over });
export const legacySnapshot = (...members) => ({ version: 1, checkoutId: 'checkout-1', entryProjectId: 'p-coda', members: members[0]?.mapping === 'entry' ? members : [legacyEntry(), ...members] });
// 对不上项目的两种：没有登记、对得上两个。
export const missing = { mapping: 'missing', projectId: null, candidates: [], reasons: ['NO_PROJECT'] };
export const ambiguous = { mapping: 'ambiguous', projectId: null, candidates: [{ id: 'p-x', name: '甲' }, { id: 'p-y', name: '乙' }], reasons: ['AMBIGUOUS_PROJECT'] };

// —— 成员运行与它的 PR ——
// 凭据默认照现行成员流程带 ownerDecisions，确认没有留给用户决定的改动。
export function ready(id, { source = 'simple', project = 'p-coda', repo = 'github.com/acme/coda', number = 1, head = sha('a'), checkedBase = sha('b'), v = 1, attempt = 1 } = {}) {
  return { v, delivery: RUN, source, runId: id, attempt, projectId: project, repo, pr: { number, url: `https://${repo}/pull/${number}` }, base: 'main', checkedBase, head,
    method: source === 'develop' ? 'merge' : 'squash', checks: { checkRuns: [{ workflow: 'check' }], premergeRuns: [], githubHead: head }, ownerDecisions: { head, items: [], unknown: [] } };
}
// 宿主开着人工任务时运行是 running：等答复的是 status.tasks 里开着的「待交付」（simple 是 deliver，develop 是 delivery），status.current 里也是它。
export const record = (memberReady, finishedAt = '2026-01-01T00:00:00.000Z') => ({ id: memberReady.runId, local: true, project: memberReady.projectId, plugin: memberReady.source === 'simple' ? 'review' : 'composer',
  workflow: memberReady.source === 'simple' ? 'simple' : 'develop', state: 'running', spec: { inputs: { delivery: RUN } },
  status: { state: 'running', current: [{ node: memberReady.source === 'simple' ? 'deliver' : 'delivery' }], tasks: [{ step: memberReady.source === 'simple' ? 'deliver' : 'delivery', state: 'open' }], jobs: [{ job: 'ready', state: 'succeeded', finishedAt, outputs: { memberReady: JSON.stringify(memberReady) } }] } });
export const prOf = r => ({ state: 'OPEN', number: r.pr.number, url: r.pr.url, baseRefName: r.base, baseRefOid: r.checkedBase, headRefOid: r.head, mergeCommit: null, mergeable: 'MERGEABLE', statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }] });
export const joiner = (id, name, inputs) => ({ id, name, default: false, ...inputs ? { inputs } : {} });
export const many = n => Array.from({ length: n }, (_, i) => joiner(`flow-${i}`, `流程 ${i}`, i === 0 ? [{ id: 'note', label: '说明' }] : undefined));

export function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'composer-deliver-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), artifacts = join(root, 'artifacts');
  for (const path of [bin, artifacts]) mkdirSync(path);
  // 本次交付的运行记录：在哪个工作区、哪个环境里。工作区在宿主状态目录的 workspaces 下，与插件的状态目录（plugins/<插件>）同级。
  const files = { runs: { [RUN]: { id: RUN, local: true, project: null, plugin: 'composer', workflow: 'deliver', state: 'running', spec: { workspace: 'workspace-1', environment: 'environment-1' }, status: {} } }, followers: {}, prs: {}, parents: {}, npm: {}, history: {}, actions: {} };
  const write = () => { for (const [name, value] of Object.entries(files)) writeFileSync(join(root, `${name}.json`), JSON.stringify(value)); };
  const read = name => JSON.parse(readFileSync(join(root, `${name}.json`), 'utf8'));
  const tool = (name, body) => { writeFileSync(join(bin, name), `#!${process.execPath}\nconst { readFileSync, writeFileSync, appendFileSync } = require('node:fs');\nconst { join } = require('node:path');\nconst root = process.env.FIXTURE, args = process.argv.slice(2);\nconst load = n => JSON.parse(readFileSync(join(root, n + '.json'), 'utf8'));\nappendFileSync(join(root, 'calls'), JSON.stringify([${JSON.stringify(name)}, ...args, process.env.CODA_THREAD_ID ? 'with-thread' : 'no-thread']) + '\\n');\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  tool('coda', String.raw`
// 目录会话的工作树在哪：用例没给 workspace 就是问不到。
if (args[0] === 'query') {
  if (JSON.stringify(args) !== JSON.stringify(['query', 'coda/thread@1', 'thread-1', 'workspace']) || !require('node:fs').existsSync(join(root, 'workspace.json'))) process.exit(2);
  console.log(JSON.stringify(load('workspace'))); process.exit(0);
}
if (args[0] !== 'self') process.exit(2);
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
  if (prs[args[2]].checks === 'view-hang') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
  if (prs[args[2]].checks === 'view-down') { console.error('HTTP 502: Bad Gateway'); process.exit(1); }
  console.log(JSON.stringify(pick(prs[args[2]], args[4].split(','))));
  process.exit(0);
}
// 不带 --watch 的 gh pr checks：退出码与输出照真 gh。checks 没设是全部通过；down 是读不到，view-down 是检查读到了、再读 PR 读不到；hang、view-hang 是对应的那次卡住 10 秒（比用例里的调用时限长），之后照通过返回：没了调用时限，用例会报错而不是挂住。
if (args[0] === 'pr' && args[1] === 'checks') {
  if (args.length !== 3) wrong();
  const { checks = 'pass' } = prs[args[2]];
  if (checks === 'hang') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
  if (checks === 'none') { console.error("no checks reported on the 'work' branch"); process.exit(1); }
  if (checks === 'down') { console.error('HTTP 502: Bad Gateway'); process.exit(1); }
  console.log('test\t' + checks + '\t1s\thttps://example.invalid');
  process.exit({ fail: 1, pending: 8 }[checks] ?? 0);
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
  if (args[3]?.endsWith('/pulls')) {
    if (args[5] !== '[.[] | select(.merged_at != null) | {head: .head.sha, repo: .base.repo.full_name, base: .base.ref, commit: .merge_commit_sha}]') wrong();
    console.log(JSON.stringify(load('mergedPulls')[args[3]] ?? [])); process.exit(0);
  }
  if (args[3]?.includes('/compare/')) {
    if (args.length !== 6 || args[1] !== '--hostname' || args[2] !== 'github.com' || args[4] !== '--jq' || args[5] !== '.merge_base_commit.sha') wrong();
    const sha = load('comparisons')[args[3]]; if (!sha) process.exit(1);
    console.log(sha); process.exit(0);
  }
  if (args.length !== 6 || args[1] !== '--hostname' || !/^repos\/[^/]+\/[^/]+\/commits\/[0-9a-z]+$/.test(args[3]) || args[4] !== '--jq' || args[5] !== '.parents[0].sha') wrong();
  const parent = load('parents')[args[3].split('/').at(-1)]; if (!parent) process.exit(1); console.log(parent); process.exit(0);
}
process.exit(2);`);
  tool('npm', String.raw`
const found = load('npm')[args.slice(1).join(' ')];
if (!found) process.exit(1);
console.log(found);`);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE: root, CODA_ARTIFACTS: artifacts, RUNNER_TEMP: root, GITHUB_RUN_ID: RUN,
    GITHUB_OUTPUT: join(root, 'outputs'), CODA_THREAD_ID: 'thread-1', TITLE: '跨仓需求', PR_QUERY,
    // 测试可能就跑在 Coda 的流程步骤里：不沿用外面的插件设置与开工来历，落地台账写进自己的状态目录。
    CODA_PLUGIN_SETTINGS: undefined, CODA_RUN_START: undefined, CODA_PLUGIN_STATE: join(root, 'plugins', 'composer') };
  writeFileSync(join(root, 'calls'), '');
  // 照流程定义接线：sign-record 的 MEMBER 来自 sign-next，hook-done 的 MEMBER、HOOK 来自 hook-next 最近一次的输出；
  // 记录验收意见的 CARD 来自 device-card。
  const carried = {};
  const wired = action => ({ 'sign-record': { MEMBER: carried['sign-next']?.member }, 'hook-done': { MEMBER: carried['hook-next']?.member, HOOK: carried['hook-next']?.hook },
    device: { CARD: carried['device-card']?.index } })[action] ?? {};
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
  const register = (note, options = {}) => answer('register', { choice: 'register', note, options });
  // 签署：按顺序给每个待签成员的 hook-joiners 结果（lists 按成员 ID），直到整理批准卡。
  const sign = lists => {
    for (;;) {
      const next = run('sign-next').outputs;
      if (next.route !== 'joiners') { assert.equal(next.route, 'card'); break; }
      // project 与 instance 互斥：环境里的成员只带仓实例，其余只带项目。
      const { ready: r, instanceId } = ledger().members.find(m => m.id === next.member);
      assert.deepEqual([next.project, next.instance, next.commit], instanceId ? ['', instanceId, r.head] : [r.projectId, '', r.head]);
      run('sign-record', { LIST: JSON.stringify(lists[next.member] ?? []), DIGEST: DIGEST('1') });
    }
    return run('sign-card').outputs;
  };
  run('init', { TITLE: '跨仓需求', GOAL: '目标' });
  return { root, artifacts, files, env, run, answer, ledger, calls, add, discover, register, sign, answerSync };
}

export const NO_ENVIRONMENT = [{ executionId: 'e1', state: 'failed', error: '「读取环境改动」失败：运行所属的会话没有冻结的环境', called: [] }];
export const plainFixture = t => {
  const f = fixture(t);
  f.files.runs[RUN] = { id: RUN, local: true, project: 'p-coda', plugin: 'composer', workflow: 'deliver', state: 'running', spec: {}, status: {} };
  f.files.history.discover = NO_ENVIRONMENT;
  return f;
};

// —— 7. 挂点失败：先落盘原始错误与子运行，再判 binding_conflict ——
export const BINDING = [{ executionId: 'e2', state: 'failed', error: '「合并后的流程」失败：项目 p-coda 在挂点 merged 的加入者已经变了（binding_conflict）', called: [] }];

// —— 预授权：成员带评审通过的证据，流程定义传来第 1 轮出的卡、本人答的「预授权」，现在也是第 1 轮 ——
export const passed = (memberReady, over = {}) => ({ ...memberReady, reviewPass: { head: memberReady.head, kind: memberReady.source === 'simple' ? 'simple' : 'overall', ...over } });
export const preauth = (answer = {}, over = {}) => ({ PREAUTH_OFFERED: 'true', PREAUTH: JSON.stringify({ result: 'completed', choice: 'authorize', responder: { kind: 'user', threadId: null }, ...answer }),
  PREAUTH_ATTEMPT: '1', RUN_ATTEMPT: '1', ...over });

// —— 合并策略：流程由本人开工，设置 composer.mergePolicy 是一行 ——
export const later = (days = 1) => new Date(Date.now() + days * 86_400_000).toISOString();
export const setting = value => ({ CODA_PLUGIN_SETTINGS: JSON.stringify({ 'composer.templates': [], 'composer.mergePolicy': value }) });
export const policy = (row = {}, over = {}) => ({ ...setting([{ until: later(), overrides: false, ...row }]), CODA_RUN_START: 'user', RUN_ATTEMPT: '1', ...over });

// 只改脚本读检查的那些 gh 调用（带 20 秒时限的），别的照旧：body 是替换它的函数体，可用 spawnSync、bin、args、options。
export const patchReads = (f, body) => {
  const path = join(f.root, 'patch.mjs');
  writeFileSync(path, `import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const { spawnSync } = child;
child.spawnSync = (bin, args, options) => { if (options?.timeout !== 20_000) return spawnSync(bin, args, options); ${body} };
syncBuiltinESMExports();`);
  return { NODE_OPTIONS: `--import=${path}` };
};
