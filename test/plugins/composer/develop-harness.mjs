// 需求运行测试共用的夹具（develop.test.mjs 与 develop-acceptance.test.mjs）：临时 Git 仓库、假的 gh 与执行者，读流程定义并用与引擎同版本的 FEEL 求值。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readWorkflow } from '@coda-console/protocol/workflow';
import { fakeCoda } from '../../helpers/agent-instances.mjs';
import { evaluateTyped } from './feel.mjs';

export const script = fileURLToPath(new URL('../../../plugins/composer/scripts/develop.mjs', import.meta.url));
export const workflow = readFileSync(new URL('../../../plugins/composer/.coda/workflows/develop.bpmn', import.meta.url), 'utf8');
export const PR = 'https://github.com/example/fixture/pull/1';
// coda self 回答的运行记录：这条需求运行本身，和本机进行中的需求交付。
export const RUNS = { 'run-1': { local: true, project: 'p1', plugin: 'composer', workflow: 'develop', state: 'running' },
  'deliver-1': { local: true, project: 'p1', plugin: 'composer', workflow: 'deliver', state: 'waiting' } };
// 目标分支 main 上的 PR 已在 example/fixture 开着，head 是需求分支。
export const owned = { url: PR, number: 1, headRefName: 'req/run-1', baseRefName: 'main', isCrossRepository: false };
// 系统的 git：夹具里的包装直接 exec 它，测试自己调也不经包装。
const realGit = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'].find(path => existsSync(path));
if (!realGit) throw new Error('找不到系统的 git');

export function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'composer-develop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, 'work'), origin = join(root, 'origin.git'), bin = join(root, 'bin'), artifacts = join(root, 'artifacts');
  for (const path of [work, bin, artifacts]) mkdirSync(path);
  // 本运行拷下的 review 插件（与 CODA_PLUGIN_PATH 同在 plugins/ 下）：整体评审按它的版本决定带不带 delivery。
  mkdirSync(join(root, 'plugins', 'review'), { recursive: true }); writeFileSync(join(root, 'plugins', 'review', 'package.json'), JSON.stringify({ version: '5.6.0' }));
  fakeCoda(bin);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CODA_ARTIFACTS: artifacts, RUNNER_TEMP: root,
    GITHUB_RUN_ID: 'run-1', GITHUB_OUTPUT: join(root, 'outputs'), CODA_THREAD_ID: 'thread-1', TITLE: '输入框', GOAL: '输入框可以输入', BASE: '',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false', GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '/dev/null',
    FIXTURE: root, CODA_RUNS: JSON.stringify(RUNS), GH_CONFIG_DIR: join(root, 'gh-config'), CODA_PLUGIN_PATH: join(root, 'plugins', 'composer') };
  const git = (...args) => {
    const result = spawnSync(realGit, args, { cwd: work, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  writeFileSync(join(work, 'base'), 'base');
  git('add', 'base'); git('commit', '-qm', 'base');
  git('init', '--bare', '-q', '-b', 'main', origin); git('remote', 'add', 'origin', origin); git('push', '-q', 'origin', 'main');
  const gh = join(bin, 'gh');
  writeFileSync(gh, `#!${process.execPath}\n` + String.raw`
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2), root = process.env.FIXTURE;
const calls = JSON.parse(readFileSync(join(root, 'gh-calls'), 'utf8'));
const body = args.includes('--body-file') ? readFileSync(args[args.indexOf('--body-file') + 1], 'utf8') : null;
if (process.env.GH_EDIT_FAIL && args[1] === 'edit') { console.error('HTTP 502: Bad Gateway'); process.exit(1); }
// 查和开 PR 时另记 gh 会从环境里读到的默认仓库（resolved）、GH_REPO、GH_HOST 与 GIT_CONFIG_* 给 Git 的配置。
const opening = args[0] === 'pr' && ['list', 'create'].includes(args[1]), env = process.env;
calls.push({ args, body, thread: env.CODA_THREAD_ID ?? null, config: env.GH_CONFIG_DIR ?? null, ...opening && {
  resolved: require('node:child_process').spawnSync('git', ['config', '--get-regexp', '^remote\\..*\\.gh-resolved$'], { encoding: 'utf8' }).stdout,
  ghRepo: env.GH_REPO, ghHost: env.GH_HOST, gitConfig: Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => env['GIT_CONFIG_KEY_' + i] + '=' + env['GIT_CONFIG_VALUE_' + i]) } }); writeFileSync(join(root, 'gh-calls'), JSON.stringify(calls));
const state = () => JSON.parse(readFileSync(join(process.env.CODA_ARTIFACTS, 'develop.json'), 'utf8'));
if (process.env.GH_VIEW_FAIL && args[1] === 'view') { console.error('HTTP 502: Bad Gateway'); process.exit(1); }
// 问仓库时答 upstream 的默认分支，多个远端时 gh 可能如此。
if (args[0] === 'repo') console.log('upstream-main');
else if (args[1] === 'list') console.log(process.env.GH_LIST || (process.env.OPEN_PR ? JSON.stringify([${JSON.stringify(owned)}]) : '[]'));
else if (args[1] === 'create') console.log('${PR}');
else if (args[1] === 'merge') { if (process.env.MERGE_EXIT) { process.stderr.write(process.env.MERGE_STDERR || ''); process.exit(Number(process.env.MERGE_EXIT)); } }
else if (args[1] === 'view' && args.includes('--jq')) console.log('f'.repeat(40));
else if (args[1] === 'view') {
  const remote = ref => require('node:child_process').execFileSync('git', ['ls-remote', 'origin', ref], { encoding: 'utf8' }).split('\t')[0];
  const s = state(), env = process.env;
  console.log(JSON.stringify({ state: env.PR_STATE || 'OPEN', mergeable: env.PR_MERGEABLE || 'MERGEABLE', mergeCommit: { oid: env.PR_MERGE_OID ?? 'f'.repeat(40) },
    number: Number(env.PR_NUMBER || 1), url: env.PR_URL || '${PR}', baseRefName: env.PR_BASE_NAME || s.base, baseRefOid: env.PR_BASE || remote(s.base),
    headRefOid: env.PR_HEAD || remote(s.branch), statusCheckRollup: [{}], body: calls.filter(c => c.body !== null).at(-1)?.body ?? '' }));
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
  // 设备验收：「已装好」的安装答复；出当前这一张验收卡再答它（CARD 是卡的序号，照流程从 device-card 带过来）。
  const install = (note = '', extra = {}) => answer('preview', 'PREVIEW', 'installed', note, extra);
  const verdict = (choice, note, more = {}) => {
    const card = run('device-card').outputs;
    return { card, result: run('device', { DEVICE: JSON.stringify({ choice, note, ...more }), CARD: card.index }).outputs };
  };
  // 目标分支前进：在 main 上另提交一个。
  const advanceMain = (file, text) => {
    git('fetch', '-q', 'origin', 'main'); git('switch', '-q', '--detach', 'FETCH_HEAD');
    writeFileSync(join(work, file), text); git('add', file); git('commit', '-qm', `main ${file}`); git('push', '-q', 'origin', 'HEAD:refs/heads/main');
    return git('rev-parse', 'HEAD');
  };
  const task = value => writeFileSync(join(root, 'agent-task'), JSON.stringify(value));
  const agentCalls = () => JSON.parse(readFileSync(join(root, 'agent-calls'), 'utf8'));
  return { root, work, origin, env, git, run, state, calls, asked, remote, land, answer, progress, dispatch, reason, install, verdict, advanceMain, task, agentCalls };
}

export async function definition(source = workflow) {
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
