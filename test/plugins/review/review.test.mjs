// The cross-review step and the PR identity used before that step starts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readWorkflow } from '@coda-console/protocol/workflow';
import { evaluate } from 'feelin';
import { RELEASE_REASON_MISSING } from '../../../plugins/review/scripts/step.mjs';

const script = fileURLToPath(new URL('../../../plugins/review/scripts/review.mjs', import.meta.url));

test('GitHub-returned PR URLs share the event key without deriving repository identity from origin', async () => {
  const source = readFileSync(new URL('../../../plugins/review/.coda/workflows/pull-request.bpmn', import.meta.url), 'utf8');
  const { root, problem } = await readWorkflow(source, 'pull-request'); assert.ok(!problem, problem);
  const expression = root.rootElements.find(e => e.$type === 'bpmn:Process').key?.replace(/^=/, '');
  assert.ok(expression);
  const key = (pr, event = {}, repository = 'Owner/Repo') => evaluate(expression, { inputs: { pr }, github: { event, repository } }).value;
  const expected = 'https://github.com/owner/repo/pull/402';
  for (const pr of [expected, 'https://GitHub.com/OWNER/Repo/pull/402']) assert.equal(key(pr), expected, pr);
  assert.equal(key('', { number: 402, pull_request: { html_url: expected } }), expected);
  assert.equal(key(expected, {}, 'Old/Repository'), expected);
  assert.notEqual(key('https://github.com/owner/repo/pull/403'), expected);
  assert.notEqual(key('https://github.com/other/repo/pull/402'), expected);
  for (const pr of ['', '402', '00402', 'main', `${expected}/`, `${expected}?tab=checks#comment`,
    'https://github.com/owner/repo/issues/402'])
    assert.equal(key(pr), null, pr);
});

test('a pull request starts the lifecycle as the plugin setting says, where neither the session nor its project set it', () => {
  const source = readFileSync(new URL('../../../plugins/review/.coda/workflows/pull-request.bpmn', import.meta.url), 'utf8');
  const expression = /<process id="pull-request"[^>]*coda:autoRun="=([^"]+)"/.exec(source)?.[1];
  assert.equal(expression, 'vars.review.autoRun');
  for (const on of [true, false]) assert.equal(evaluate(expression, { vars: { review: { autoRun: on } } }).value, on);
  const manifest = JSON.parse(readFileSync(new URL('../../../plugins/review/package.json', import.meta.url), 'utf8'));
  assert.deepEqual([manifest.contributes.configuration.properties['review.autoRun'].type, manifest.contributes.configuration.properties['review.autoRun'].default], ['boolean', true]);
});

test('manual review uses the explicit PR and rejects a missing one', t => {
  const root = mkdtempSync(join(tmpdir(), 'review-pr-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), summary = join(root, 'summary.md');
  mkdirSync(bin);
  const stub = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  // GitHub has no such pull request: what gh is asked shows which one the review went for.
  stub('gh', 'echo "no pull request $3" >&2; exit 1');
  const review = (pr = '', extra = {}) => {
    writeFileSync(summary, '');
    const done = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, PR: pr,
      REVIEWERS: JSON.stringify({ '*': { agent: 'codex' } }), SESSION: JSON.stringify({ agent: 'coda://agents/a0000000-0000-4000-8000-000000000001', model: 'm1' }),
      SESSION_AGENT_IMPL: 'codex', GITHUB_STEP_SUMMARY: summary, ...extra } });
    return { code: done.status, said: done.stderr.trim().split('\n').at(-1), summary: readFileSync(summary, 'utf8').trim() };
  };
  assert.deepEqual(review('https://github.com/acme/app/pull/4'), { code: 1, said: '读不到 PR https://github.com/acme/app/pull/4：no pull request https://github.com/acme/app/pull/4',
    summary: '交叉评审没有进行：读不到 PR https://github.com/acme/app/pull/4：no pull request https://github.com/acme/app/pull/4' });
  assert.deepEqual([review().code, review().said], [1, '请填写 GitHub 返回的完整 PR 地址']);
  // A reviewer chosen for the run (简易开发) is taken as it is: no row of the table need match the session.
  const table = { REVIEWERS: JSON.stringify({ kimi: { agent: 'codex' } }) };
  assert.match(review('', table).said, /评审组合里没有适用于「codex · m1」的一行/, '会话按实现 ID 说，不是实例引用');
  assert.equal(review('', { ...table, REVIEWER: JSON.stringify({ agent: 'claude-sdk' }) }).said, '请填写 GitHub 返回的完整 PR 地址');
});

test('the session that opened the pull request is given the rules the reviewer was given, word for word', t => {
  const root = mkdtempSync(join(tmpdir(), 'review-rules-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), work = join(root, 'work'), outputs = join(root, 'outputs'), prompt = join(root, 'prompt.md');
  mkdirSync(bin); mkdirSync(join(work, '.coda'), { recursive: true });
  const stub = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  stub('gh', 'exit 0');
  // The reviewer keeps what it was asked and finds one blocking problem.
  stub('coda-agent', `while [ "$1" != --prompt-file ]; do shift; done; cp "$2" ${JSON.stringify(prompt)}
printf '%s\\n' '${JSON.stringify({ session: 's', answer: '```review\n{"findings":[{"level":"must","title":"t"}]}\n```' })}'`);
  const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgSign=false', ...args],
    { cwd: work, encoding: 'utf8' }).stdout.trim();
  git('init', '-q');
  writeFileSync(join(work, '.coda/review.md'), '项目准则：只跑相关测试。');
  git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(work, 'a'), 'x'); git('add', '.'); git('commit', '-qm', 'head');
  const head = git('rev-parse', 'HEAD');
  writeFileSync(outputs, '');
  const done = spawnSync(process.execPath, [script], { cwd: work, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root,
    RUNNER_TEMP: root, GITHUB_OUTPUT: outputs, REVIEWERS: JSON.stringify({ '*': { agent: 'codex' } }), PRINCIPLES: '["tests"]',
    PULL_REQUEST: JSON.stringify({ number: 1, html_url: 'https://github.com/acme/app/pull/1', head: { sha: head, ref: 'f' }, base: { sha: base, ref: 'main' } }) } });
  assert.equal(done.status, 0, done.stderr);
  const rules = /^rules<<EOF_rules\n([\s\S]*?)\nEOF_rules$/m.exec(readFileSync(outputs, 'utf8'))?.[1];
  assert.ok(readFileSync(prompt, 'utf8').includes(`\n${rules}\n`), 'the reviewer is given the same rules');
  for (const part of ['项目准则：只跑相关测试。', '只报可操作的发现', '**测试**', 'must 必须修', 'nit 小问题', 'existing 原有问题', '以项目的为准']) assert.ok(rules.includes(part), part);
  assert.doesNotMatch(rules, /<!--|\{\{/);
});

// The plugin binds its saved preference to each card option; Coda separately tests defaults, overrides and hidden options.
test('merge options default to the configured selection, including an explicit empty selection', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../../plugins/review/package.json', import.meta.url), 'utf8'));
  const setting = manifest.contributes.configuration.properties['review.mergeOptions'];
  // What follows the merge besides these is the project's workflows joining the hook merged: each says its own default.
  assert.deepEqual(setting.items.anyOf.map(item => item.const), ['deleteBranch', 'notify']);
  const source = readFileSync(new URL('../../../plugins/review/.coda/workflows/pull-request.bpmn', import.meta.url), 'utf8');
  const options = [...source.matchAll(/<coda:option default='=([^']+)' id="([^"]+)"/g)];
  const selected = values => options.filter(([, expression]) => evaluate(expression, { vars: { review: { mergeOptions: values } } }).value === true).map(([, , id]) => id);
  assert.deepEqual(options.map(([, , id]) => id), ['deleteBranch', 'notify']);
  assert.deepEqual(selected(setting.default), []);
  assert.deepEqual(selected(['deleteBranch', 'notify']), ['deleteBranch', 'notify']);
  assert.deepEqual(selected(['notify']), ['notify']);
  assert.deepEqual(selected([]), []);
});

// The approval records which workflows joining the hook merged were ticked, and the text they ask for that the card
// left empty; after the merge, what the session wrote for each is added, and an answer with no text fails.
const JOINERS = JSON.stringify([
  { id: 'deploy', name: '部署', default: false },
  { id: 'publish-preview', name: '发布预览版', default: false, inputs: [{ id: 'notes', label: '发布说明' }] },
  { id: 'publish-release', name: '发布正式版', default: false, inputs: [{ id: 'notes', label: '发布说明' }] },
]);
const approvalRunner = t => {
  const root = mkdtempSync(join(tmpdir(), 'review-approval-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const approval = fileURLToPath(new URL('../../../plugins/review/scripts/approval.mjs', import.meta.url)), out = join(root, 'out');
  return (args, env, code = 0) => {
    writeFileSync(out, '');
    const done = spawnSync(process.execPath, [approval, ...args], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, ...env } });
    assert.equal(done.status, code, done.stderr);
    return { ...done, outputs: Object.fromEntries([...readFileSync(out, 'utf8').matchAll(/(\w+)<<EOF_\1\n([\s\S]*?)\nEOF_\1\n/g)].map(([, k, v]) => [k, v])) };
  };
};
test('the approval names the ticked workflows of the hook merged, what the card wrote for them and what it left empty', t => {
  const run = approvalRunner(t);
  const approve = (options, inputs = {}) => { const { at, ...rest } = run([], { APPROVED: JSON.stringify({ choice: 'merge', options, inputs }), JOINERS }).outputs; assert.match(at, /^\d+$/); return rest; };
  assert.deepEqual(approve({ deleteBranch: false, deploy: false, 'publish-preview': false, 'publish-release': false, notify: false }),
    { base: '', overridden: 'false', deleteBranch: 'false', notify: 'false', only: '[]', inputs: '{}', missing: '', asks: '', needs: '{}', what: '合并' });
  assert.deepEqual(approve({ deleteBranch: true, deploy: true, 'publish-preview': true, 'publish-release': true, notify: true }, { notes: '' }),
    { base: '', overridden: 'false', deleteBranch: 'true', notify: 'true', only: '["deploy","publish-preview","publish-release"]', inputs: '{}', missing: 'notes',
      asks: '「发布说明」：发布预览版、发布正式版要', needs: '{"notes":["publish-preview","publish-release"]}', what: '合并 · 合并后删除远程分支 · 部署 · 发布预览版 · 发布正式版 · 全部完成后通知 Agent' });
  assert.deepEqual(approve({ 'publish-release': true }, { notes: ' 新版说明 ' }),
    { base: '', overridden: 'false', deleteBranch: 'false', notify: 'false', only: '["publish-release"]', inputs: '{"notes":"新版说明"}', missing: '', asks: '', needs: '{}', what: '合并 · 发布正式版' });
  // 批准的是主 Agent 带问题放行的版本：记下，这份批准不跨提交沿用。
  assert.equal(run([], { APPROVED: JSON.stringify({ choice: 'merge', options: {} }), JOINERS, OVERRIDDEN: 'true' }).outputs.overridden, 'true');

  assert.deepEqual(run(['inputs'], { INPUTS: '{"notes":"卡上的"}', MISSING: '', ASKS: '', FILLS: 'null', ONLY: '["deploy"]' }).outputs, { inputs: '{"notes":"卡上的"}', only: '["deploy"]' });
  assert.deepEqual(run(['inputs'], { INPUTS: '{}', MISSING: 'notes', ASKS: '「发布说明」：发布正式版要', FILLS: JSON.stringify([{ result: 'completed', choice: 'done', note: '会话写的' }]),
    NEEDS: '{"notes":["publish-release"]}', ONLY: '["publish-release"]' }).outputs, { inputs: '{"notes":"会话写的"}', only: '["publish-release"]' });
  const empty = run(['inputs'], { INPUTS: '{}', MISSING: 'notes', ASKS: '「发布说明」：发布正式版要', FILLS: JSON.stringify([{ result: 'completed', note: '', attachments: ['/a.png'] }]) }, 1);
  assert.match(empty.stderr, /「发布说明」：发布正式版要：没有填写，不运行合并后的流程/);
  assert.deepEqual(empty.outputs, {});
});

async function pullRequestGraph() {
  const source = readFileSync(new URL('../../../plugins/review/.coda/workflows/pull-request.bpmn', import.meta.url), 'utf8');
  const { root, problem } = await readWorkflow(source, 'pull-request'); assert.ok(!problem, problem);
  const nodes = {}, flows = [];
  const index = container => { for (const e of container.flowElements ?? []) { if (e.$type === 'bpmn:SequenceFlow') flows.push(e); else nodes[e.id] = e; index(e); } };
  index(root.rootElements.find(e => e.$type === 'bpmn:Process'));
  const values = id => nodes[id].extensionElements?.values ?? [];
  const params = id => Object.fromEntries(values(id).filter(v => v.$type === 'coda:Param').map(v => [v.name, v.value]));
  const envs = id => Object.fromEntries(values(id).filter(v => v.$type === 'coda:Env').map(v => [v.name, v.value]));
  const route = (id, context) => {
    const out = flows.filter(f => f.sourceRef.id === id);
    return (out.find(f => f.conditionExpression && evaluate(f.conditionExpression.body.trim().slice(1), context).value) ?? nodes[id].default ?? out[0]).targetRef.id;
  };
  return { nodes, values, params, envs, route };
}

test('the merge card offers the workflows joining the hook merged, and after the merge only the ticked ones run', async () => {
  const { nodes, values, params, envs, route } = await pullRequestGraph();
  assert.equal(nodes.kinds, undefined);
  assert.equal(nodes.joiners.action, 'hook-joiners');
  assert.deepEqual(params('joiners'), { hook: 'merged', commit: '=reviewing.head' });
  assert.equal(route('standing', { approval: { at: '1' }, review: { changesAt: '2' } }), 'joiners');
  assert.equal(route('joiners', {}), 'approve');
  const [merge] = values('approve');
  assert.deepEqual(merge.options.map(o => o.id ?? o.value), ['deleteBranch', '=joiners.list', 'notify']);
  assert.doesNotMatch(nodes.approve.documentation[0].text, /「合并」以|部署|发布|作废|点「/);
  assert.deepEqual(envs('approval'), { APPROVED: '=approve', BASE: '=based.base', JOINERS: '=joiners.list', OVERRIDDEN: '=reviewing.overridden' });
  assert.equal(route('delivering-or-not', { approval: { only: '[]' } }), 'merged-here');
  assert.equal(route('delivering-or-not', { approval: { only: '["deploy"]' } }), 'delivering');
  assert.equal(nodes.delivering.optional, true);
  for (const [missing, target] of [['', 'merged-inputs'], ['notes', 'fill']]) assert.equal(route('fill-choice', { approval: { missing } }), target);
  const loop = nodes.fill.loopCharacteristics;
  assert.deepEqual([loop.isSequential, loop.inputElement], [true, 'input']);
  assert.deepEqual(evaluate(loop.inputCollection.slice(1), { approval: { missing: 'notes,extra' } }).value, ['notes', 'extra']);
  assert.deepEqual(values('fill').map(v => [v.id, v.note]), [['done', 'required'], ['skip', undefined]]);
  assert.equal(nodes.fill.assignee, undefined);
  assert.equal(route('fill', {}), 'merged-inputs');
  assert.deepEqual(envs('merged-inputs'), { INPUTS: '=approval.inputs', MISSING: '=approval.missing', ASKS: '=approval.asks', FILLS: '=fill', NEEDS: '=approval.needs', ONLY: '=approval.only' });
  assert.equal(route('merged-inputs', {}), 'left');
  assert.equal(route('left', { 'merged-inputs': { only: '["deploy"]' } }), 'run-merged');
  assert.deepEqual(params('run-merged'), { hook: 'merged', only: '=merged-inputs.only', commit: '=github.event.pull_request.merge_commit_sha', inputs: '=merged-inputs.inputs' });
  assert.deepEqual(Object.values(nodes).filter(n => n.action === 'run-workflows').map(n => params(n.id).hook), ['check', 'premerge', 'merged']);
  for (const id of ['notes', 'notes-user', 'publishing', 'deploy', 'publish']) assert.equal(nodes[id], undefined, id);
});

// What "这一项这次不跑" does: the session writes no text for an input, so every ticked workflow asking for it drops out of
// `only` and the rest run; with none left the run goes on to its end without run-workflows.
async function afterSkip(t, ticked, fills) {
  const run = approvalRunner(t), { nodes, params, route } = await pullRequestGraph();
  const approval = run([], { APPROVED: JSON.stringify({ choice: 'merge', options: Object.fromEntries(ticked.map(id => [id, true])), inputs: {} }), JOINERS }).outputs;
  const merged = run(['inputs'], { INPUTS: approval.inputs, MISSING: approval.missing, ASKS: approval.asks, NEEDS: approval.needs, ONLY: approval.only, FILLS: JSON.stringify(fills) }).outputs;
  return { approval, merged, next: route('left', { 'merged-inputs': merged }), nodes, params };
}

test('skipping a text drops every ticked workflow that asks for it and runs the others', async t => {
  const skipped = await afterSkip(t, ['deploy', 'publish-preview', 'publish-release'], [{ result: 'completed', choice: 'skip', note: '' }]);
  assert.equal(skipped.approval.only, '["deploy","publish-preview","publish-release"]');
  assert.deepEqual([skipped.merged.only, skipped.merged.inputs, skipped.next], ['["deploy"]', '{}', 'run-merged']);
  const written = await afterSkip(t, ['deploy', 'publish-preview', 'publish-release'], [{ result: 'completed', choice: 'done', note: '新版说明' }]);
  assert.deepEqual([written.merged.only, written.merged.inputs, written.next], ['["deploy","publish-preview","publish-release"]', '{"notes":"新版说明"}', 'run-merged']);
});

test('skipping the only texts asked for leaves nothing to run: no run-workflows, the run ends as merged', async t => {
  const skipped = await afterSkip(t, ['publish-preview', 'publish-release'], [{ result: 'completed', choice: 'skip', note: '' }]);
  assert.deepEqual([skipped.merged.only, skipped.next], ['[]', 'delivered-none']);
  assert.equal(skipped.nodes['delivered-none'].$type, 'bpmn:EndEvent');
  assert.equal(skipped.nodes['delivered-none'].status, '已合并，没有要跑的合并后流程');
});

// Each answer of a task that fixes a failed version, followed through the flow: pushed waits quietly for the new version.
test('fixing a failed version: pushed waits for the new version, again reruns the step, rejected goes to the user', async () => {
  const source = readFileSync(new URL('../../../plugins/review/.coda/workflows/pull-request.bpmn', import.meta.url), 'utf8');
  const { root, problem } = await readWorkflow(source, 'pull-request'); assert.ok(!problem, problem);
  const process = root.rootElements.find(e => e.$type === 'bpmn:Process');
  const nodes = {}, flows = [], parent = {};
  const index = container => {
    for (const e of container.flowElements ?? []) {
      if (e.$type === 'bpmn:SequenceFlow') flows.push(e); else nodes[e.id] = e;
      if (e.$type === 'bpmn:SubProcess') { for (const c of e.flowElements ?? []) parent[c.id] = e; index(e); }
    }
  };
  index(process);
  const outputs = node => Object.fromEntries((node.extensionElements?.values ?? []).filter(v => v.$type === 'coda:Output').map(v => [v.name, v.value]));
  // Where the flow goes from a node, through gateways and out of subprocesses, to the next step that waits or works.
  const STEPS = ['bpmn:UserTask', 'bpmn:ServiceTask', 'bpmn:ScriptTask', 'bpmn:ReceiveTask', 'bpmn:SubProcess'];
  const next = (id, context) => {
    const out = flows.filter(f => f.sourceRef.id === id);
    const to = (out.find(f => f.conditionExpression && evaluate(f.conditionExpression.body.trim().slice(1), context).value) ?? nodes[id].default ?? out[0]).targetRef.id;
    if (STEPS.includes(nodes[to].$type)) return to;
    if (nodes[to].$type === 'bpmn:EndEvent') { context[parent[to].id] = outputs(nodes[to]); return next(parent[to].id, context); }
    return next(to, context);
  };
  const answer = (task, choice) => next(task, { [task]: { result: 'completed', choice, chose: { [choice]: true } } });
  const boundary = task => Object.values(nodes).find(n => n.$type === 'bpmn:BoundaryEvent' && n.attachedToRef.id === task && n.eventDefinitions[0].$type === 'bpmn:ErrorEventDefinition').id;
  for (const [task, again, user] of [['fix-checks', 'run-checks', 'checks-user'], ['fix-premerge', 'premerge', 'premerge-user'], ['unblock', 'merge', 'unblock-user']]) {
    assert.deepEqual(nodes[task].extensionElements.values.map(c => c.id), ['again', 'pushed'], task);
    assert.match(nodes[task].documentation[0].text, /choice pushed/, task);
    assert.equal(answer(task, 'pushed'), 'waiting', task);
    assert.equal(answer(task, 'again'), again, task);
    assert.equal(next(boundary(task), {}), user, task);
  }
  // The new version's event takes the waiting run back to the start: checks, then review.
  assert.equal(nodes.waiting.messageRef.name, 'pull_request.synchronize');
  assert.equal(next('waiting', { github: { event: { pull_request: { draft: false } } } }), 'checking');
  assert.equal(next('after-checking', { checking: { outcome: 'passed' } }), 'reviewing');
});

// 统一「评」与「打回」：自己的 PR 每个新版本都照常评审（没有上限卡、没有仲裁），返工次数累计；超三轮每一轮都只在会话的原卡上提醒；
// 带问题放行必填理由，绑定那一版，批准卡写明并绝不沿用旧批准。
test('pull request: every new version is reviewed, past three reworks the session card reminds each round, a release needs a reason and never reuses an approval', async () => {
  const { nodes, values, envs, route } = await pullRequestGraph();
  for (const id of ['limit', 'limit-how', 'released-at-limit', 'arbitrate', 'disputed', 'upheld']) assert.equal(nodes[id], undefined, id);
  // 同一提交同一 base 通过过才不评；其余不论自动评审了多少次、返工了多少轮都照常评审（count 只作成本观测）。
  const event = { coda: { heard: 'pull_request.synchronize' }, pull_request: { head: { sha: 'h5' }, base: { ref: 'main' } } };
  const vars = { review: { maxReviews: 3 } };
  assert.equal(route('whether', { github: { event }, vars, review: { passed: true, head: 'h5', base: 'main', count: '9' } }), 'passed');
  for (const review of [{ passed: false, changes: true, head: 'h4', base: 'main', count: '4', reworks: '3' }, { passed: true, head: 'h4', base: 'main', count: '50' }, null])
    assert.equal(route('whether', { github: { event }, vars, review }), 'review', JSON.stringify(review));
  assert.equal(envs('review').LAST, '=review');
  assert.ok(values('review').some(v => v.$type === 'coda:Output' && v.name === 'reworks'));
  // 处理评审意见：两个选项，没有「不同意」交用户仲裁的出口。
  assert.deepEqual(values('fix').filter(v => v.$type === 'coda:Choice').map(v => [v.id, v.name, v.note, v.primary]),
    [['fixed', '已修改并推送', undefined, true], ['release', '不改，带问题放行', 'required', undefined]]);
  assert.deepEqual([nodes.fix.assignee, nodes.fix.completeLabel, nodes.fix.rejectLabel], [undefined, undefined, undefined]);
  assert.equal(Object.values(nodes).some(n => n.$type === 'bpmn:BoundaryEvent' && n.attachedToRef.id === 'fix'), false);
  const doc = nodes.fix.documentation[0].text, reminder = /^\{\{(if number\(review\.reworks\)[\s\S]*?)\}\}交叉评审要求修改/.exec(doc)[1];
  for (const n of [0, 1, 2]) assert.equal(evaluate(reminder, { review: { reworks: String(n) } }).value, '', `返工 ${n} 轮不提醒`);
  for (const n of [3, 4, 7]) {
    const text = evaluate(reminder, { review: { reworks: String(n) } }).value;
    assert.ok(text.startsWith(`⚠ 已超三轮：已按评审意见返工 ${n} 轮，评审仍要求修改，返工效率已经很低。`), text);
    assert.doesNotMatch(text, /第 \d+ 次评审/);
    assert.match(text, /如果不是非常大、绝对必须修的问题，这里就应该选「不改，带问题放行」，在备注写明放行理由；次要问题可按需自行记录 issue，把链接附在理由里（流程不强制建单）。只有确认存在绝对必须修的大问题时才继续修。\n\n$/);
  }
  assert.match(doc, /放行理由会直接置顶展示给用户看卡拍板，请用简明人话先给结论，再说明不修的原因与风险边界。/);
  const feedback = /\{\{(if release-check\.route[^}]*)\}\}$/.exec(doc)[1];
  const token = evaluate(envs('release-check').TOKEN.slice(1), { review: { head: 'h4', count: '5' } }).value;
  assert.equal(token, 'h4:5', '评审实例：提交与这条运行第几次评审');
  assert.equal(evaluate(feedback, { 'release-check': { route: 'fix', token, feedback: '要写理由' }, review: { head: 'h4', count: '5' } }).value, '\n要写理由');
  assert.equal(evaluate(feedback, { 'release-check': { route: 'fix', token: 'h3:4', feedback: '要写理由' }, review: { head: 'h4', count: '5' } }).value, '', '上一版的提示不带到新一版');
  assert.equal(evaluate(feedback, { 'release-check': { route: 'fix', token, feedback: '要写理由' }, review: { head: 'h4', count: '6' } }).value, '', '同一提交换 base 重评：不带出旧提示');
  assert.equal(evaluate(feedback, { review: { head: 'h4', count: '5' } }).value, '');
  // 已修改并推送：等新提交；带问题放行：先核对理由，空白回原卡，有理由从「带问题放行」出口结束评审。
  assert.equal(route('fix-how', { fix: { chose: { fixed: true } } }), 'fixing');
  assert.equal(route('fix-how', { fix: { chose: { release: true } } }), 'release-check');
  assert.deepEqual(envs('release-check'), { ANSWER: '=fix', TOKEN: '=review.head + ":" + string(review.count)',
    PR: '=if github.event.pull_request.html_url != null then github.event.pull_request.html_url else inputs.pr', HEAD: '=review.head', REWORKS: '=review.reworks', OPEN_LIST: '=review.openList', OPEN_COUNT: '=review.openCount' });
  // 放行记录写回的 PR：自动的是事件里的 PR，手动发起的是参数里的。
  assert.equal(evaluate(envs('release-check').PR.slice(1), { github: { event: { pull_request: { html_url: 'https://github.com/o/r/pull/7' } } }, inputs: { pr: 'x' } }).value, 'https://github.com/o/r/pull/7');
  assert.equal(evaluate(envs('release-check').PR.slice(1), { github: { event: {} }, inputs: { pr: 'https://github.com/o/r/pull/8' } }).value, 'https://github.com/o/r/pull/8');
  for (const name of ['openList', 'openCount', 'openDetails', 'reportDetails']) assert.ok(values('review').some(v => v.$type === 'coda:Output' && v.name === name), name);
  // 上次已带问题放行的提交（reviewing.head）交给评审：之后再推的提交（如合并前检查没过后修的）不算返工。
  // 真实的 BPMN 表达式求值：H1 带问题放行后，用户在批准卡选「合并」（随后合并前检查没过推 H2）或还没答批准卡、卡上没答复：传 H1，H2 不算评审返工；
  // 用户选「让 Agent 处理评审意见」退回（推 H2 是按评审意见修）：不传，H2 照算返工。没放行过的不传。
  const released = context => evaluate(envs('review').RELEASED.slice(1), context).value;
  const h1 = { reviewing: { overridden: true, head: 'h4' } };
  assert.equal(released(h1), 'h4', '没进过批准卡（approve 为空）');
  assert.equal(released({ ...h1, approve: null }), 'h4');
  assert.equal(released({ ...h1, approve: { result: 'completed', choice: 'merge', chose: { merge: true } } }), 'h4', '选了合并：之后的提交是修合并前检查，不算返工');
  assert.equal(released({ ...h1, approve: { result: 'completed', choice: 'merge', chose: { merge: true, send: false, close: false } } }), 'h4');
  assert.equal(released({ ...h1, approve: { result: 'completed', choice: 'send', chose: { send: true } } }), '', '选了「让 Agent 处理评审意见」：H2 算返工');
  assert.equal(released({ reviewing: { overridden: false, head: 'h4' }, approve: { chose: { merge: true } } }), '');
  assert.equal(released({}), '');
  assert.equal(route('release-how', { 'release-check': { route: 'fix' } }), 'fix');
  assert.equal(route('release-how', { 'release-check': { route: 'released' } }), 'released');
  const ended = (id, context) => Object.fromEntries(values(id).filter(v => v.$type === 'coda:Output').map(v => [v.name, v.value.startsWith('=') ? evaluate(v.value.slice(1), context).value : v.value]));
  const context = { review: { head: 'h4', reworks: 4 }, 'release-check': { reason: '只在少见路径' } };
  assert.deepEqual(ended('released', context), { outcome: 'passed', head: 'h4', overridden: true, overrideReason: '只在少见路径', overrideReworks: 4 });
  assert.deepEqual(ended('passed', context), { outcome: 'passed', head: 'h4', overridden: false, overrideReason: '' });
  // 带问题放行照常往下（看 base、请你确认）；手动发起的只写状态，不把评审报告交给会话。
  assert.equal(route('after-reviewing', { github: { event }, reviewing: { outcome: 'passed', overridden: true } }), 'based');
  const byHand = nodes['reviewed-by-hand'].status.slice(1);
  assert.equal(evaluate(byHand, { reviewing: { outcome: 'passed', overridden: true }, review: { changes: true, line: '评审要求修改（REQUEST_CHANGES）' } }).value, '评审要求修改，主 Agent 已带理由放行');
  assert.equal(evaluate(byHand, { reviewing: { outcome: 'fixing' }, review: { changes: true, line: '评审要求修改（REQUEST_CHANGES）' } }).value, '评审要求修改（REQUEST_CHANGES）');
  // 旧批准：带问题放行的版本绝不沿用（即使批准晚于最近一次要求修改），要你重新确认。
  const approved = { approval: { base: 'main', at: '30' }, based: { base: 'main' }, review: { changesAt: '10' }, 'base-changed': { at: null } };
  assert.equal(route('standing', { ...approved, reviewing: { overridden: false } }), 'premerge');
  assert.equal(route('standing', { ...approved, reviewing: { overridden: true } }), 'joiners');
  // 批准给的是带问题放行的版本（approval.overridden）：之后的提交评审通过了也不沿用这份批准。
  assert.equal(route('standing', { ...approved, approval: { ...approved.approval, overridden: true }, reviewing: { overridden: false } }), 'joiners');
  assert.equal(route('standing', { ...approved, approval: { ...approved.approval, overridden: false }, reviewing: { overridden: false } }), 'premerge');
  assert.ok(values('approval').some(v => v.$type === 'coda:Output' && v.name === 'overridden'));
  // 批准卡：带问题放行时状态与正文写明，不说「评审通过」。
  const status = nodes.approve.status.slice(1);
  assert.equal(evaluate(status, { reviewing: { overridden: true } }).value, '评审要求修改（主 Agent 带问题放行）：等你确认合并');
  assert.equal(evaluate(status, { reviewing: { overridden: false } }).value, '评审通过：等你批准合并');
  const top = /^\{\{(if reviewing\.overridden[\s\S]*?)\}\}\n/.exec(nodes.approve.documentation[0].text)[1];
  const open = '<details>\n<summary>未关闭的必须修（1 条）</summary>\n\n- abc-1 漏了空值（`a.js`）\n\n</details>';
  const card = evaluate(top, { reviewing: { overridden: true, overrideReworks: 4, overrideReason: '只在少见路径\n1. 已记 issue' }, review: { openCount: '1', openDetails: open, openList: '- abc-1 漏了空值（`a.js`）', findings: '截断了的长说明' }, github: { event: { number: 7 } } }).value;
  // 顺序：警示（返工轮数与未关闭条数）→ 主 Agent 的意见（换行与编号原样）→ 顶层默认收起的未关闭必须修 → 不同意怎么办。
  assert.match(card, /^### ⚠ 评审要求修改 · 主 Agent 带问题放行（已返工 4 轮）\n.*带着 1 条必须修放行的，不会自动合并，请你确认是否合并。\n\n\*\*主 Agent 的意见\*\*\n只在少见路径\n1\. 已记 issue\n\n<details>\n<summary>未关闭的必须修（1 条）<\/summary>\n\n- abc-1 漏了空值（`a\.js`）\n\n<\/details>\n\n不同意就选「让 Agent 处理评审意见」或「关闭 PR」。$/);
  assert.doesNotMatch(card, /截断了的长说明|评审通过|可以合并/);
  assert.doesNotMatch(card, /^ +<details/m, '折叠块 0 缩进');
  // 没有未关闭的必须修：不留空的折叠块。
  assert.doesNotMatch(evaluate(top, { reviewing: { overridden: true, overrideReworks: 4, overrideReason: '理由' }, review: { openCount: '0', openDetails: '' }, github: { event: { number: 7 } } }).value, /<details/);
  assert.equal(evaluate(top, { reviewing: { overridden: false }, github: { event: { number: 7 } } }).value, 'PR #7 可以合并。');
  // 卡尾的评审全文是顶层默认收起的折叠块（review.mjs 封装好），没有报告就省略；不再平铺 review.report。
  const approveDoc = nodes.approve.documentation[0].text;
  assert.match(approveDoc, /- \*\*PR\*\*：\{\{github\.event\.pull_request\.html_url\}\}\n\n\{\{if review\.reportDetails = null or review\.reportDetails = "" then "" else review\.reportDetails\}\}$/);
  assert.doesNotMatch(approveDoc, /review\.report\}\}|最近一次评审（提交/);
  const tail = /\{\{(if review\.reportDetails[\s\S]*?)\}\}$/.exec(approveDoc)[1];
  assert.equal(evaluate(tail, { review: { reportDetails: '<details>\n<summary>x</summary>\n\n报告\n\n</details>' } }).value, '<details>\n<summary>x</summary>\n\n报告\n\n</details>');
  for (const review of [{}, { reportDetails: '' }]) assert.equal(evaluate(tail, { review }).value, '');
  assert.deepEqual(values('approve').filter(v => v.$type === 'coda:Choice').map(v => v.id), ['merge', 'send', 'close']);
  // maxReviews 只管别人 PR 的只评审流程。
  const manifest = JSON.parse(readFileSync(new URL('../../../plugins/review/package.json', import.meta.url), 'utf8'));
  assert.match(manifest.contributes.configuration.properties['review.maxReviews'].description, /只用于别人写的 PR 的「只评审」流程（pull-request-review）/);
  assert.doesNotMatch(readFileSync(new URL('../../../plugins/review/.coda/workflows/pull-request.bpmn', import.meta.url), 'utf8'), /maxReviews/);
});

test('release.mjs: a blank reason goes back to the card, a reason is trimmed; the card shows why only for the same review (token)', t => {
  const root = mkdtempSync(join(tmpdir(), 'review-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, 'out'), release = fileURLToPath(new URL('../../../plugins/review/scripts/release.mjs', import.meta.url));
  const run = (answer, token = `${'a'.repeat(40)}:3`) => {
    writeFileSync(out, '');
    const done = spawnSync(process.execPath, [release], { encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, ANSWER: JSON.stringify(answer), TOKEN: token, RUNNER_TEMP: root } });
    assert.equal(done.status, 0, done.stderr);
    return Object.fromEntries([...readFileSync(out, 'utf8').matchAll(/(\w+)<<([^\n]+)\n([\s\S]*?)\n\2\n/g)].map(([, key, , value]) => [key, value]));
  };
  for (const note of [undefined, '', '  \n ']) {
    const blank = run({ result: 'completed', choice: 'release', note });
    assert.deepEqual([blank.route, blank.reason, blank.token], ['fix', '', `${'a'.repeat(40)}:3`]);
    assert.equal(blank.feedback, RELEASE_REASON_MISSING, '与简易开发共用同一句');
  }
  assert.deepEqual(run({ result: 'completed', choice: 'release', note: ' 只在少见路径 \n' }), { route: 'released', reason: '只在少见路径', token: `${'a'.repeat(40)}:3`, feedback: '' });
});

test('review.mjs counts a rework when the last review asked for changes and this one is of another commit; the same commit again counts nothing, nothing resets it', t => {
  const root = mkdtempSync(join(tmpdir(), 'review-reworks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), work = join(root, 'work'), outputs = join(root, 'outputs');
  mkdirSync(bin); mkdirSync(work);
  const stub = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  stub('gh', 'exit 0');
  stub('coda-agent', `printf '%s\\n' '${JSON.stringify({ session: 's', answer: '```review\n{"findings":[{"level":"must","title":"t"}]}\n```' })}'`);
  const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgSign=false', ...args], { cwd: work, encoding: 'utf8' }).stdout.trim();
  git('init', '-q'); writeFileSync(join(work, 'a'), '1'); git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(work, 'a'), '2'); git('add', '.'); git('commit', '-qm', 'head');
  const head = git('rev-parse', 'HEAD'), other = 'b'.repeat(40);
  const review = (last, extra = {}) => {
    writeFileSync(outputs, '');
    const done = spawnSync(process.execPath, [script], { cwd: work, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, RUNNER_TEMP: root, GITHUB_OUTPUT: outputs, ...extra,
      REVIEWERS: JSON.stringify({ '*': { agent: 'codex' } }), PRINCIPLES: '[]', LAST: JSON.stringify(last),
      PULL_REQUEST: JSON.stringify({ number: 1, html_url: 'https://github.com/acme/app/pull/1', head: { sha: head, ref: 'f' }, base: { sha: base, ref: 'main' } }) } });
    assert.equal(done.status, 0, done.stderr);
    const out = Object.fromEntries([...readFileSync(outputs, 'utf8').matchAll(/(\w+)<<([^\n]+)\n([\s\S]*?)\n\2\n/g)].map(([, key, , value]) => [key, value]));
    return [out.reworks, out.count, out.changes];
  };
  assert.deepEqual(review(null), ['0', '1', 'true'], '第一次评审');
  // 上次要求修改、这次是新提交（会话推了修复，不论答没答卡、是不是被新提交抢占）：算一轮。
  assert.deepEqual(review({ changes: 'true', head: other, base: 'main', reworks: '2', count: '3' }), ['3', '4', 'true']);
  assert.deepEqual(review({ changes: true, head: other, base: 'main', reworks: 5, count: 9 }), ['6', '10', 'true'], '布尔与数字同样认');
  // 同一提交重评、上次通过、上次没有提交号：不算，也不清零。
  for (const last of [{ changes: 'true', head, base: 'main', reworks: '3', count: '4' }, { changes: 'false', head: other, base: 'main', reworks: '3', count: '4' },
    { changes: 'true', base: 'main', reworks: '3', count: '4' }]) assert.deepEqual(review(last), ['3', '5', 'true'], JSON.stringify(last));
  // 上次要求修改、但主 Agent 已在那个提交上带问题放行（RELEASED），之后再推的提交（如合并前检查没过后修的）不是评审返工。
  assert.deepEqual(review({ changes: 'true', head: other, base: 'main', reworks: '3', count: '4' }, { RELEASED: other }), ['3', '5', 'true']);
  assert.deepEqual(review({ changes: 'true', head: other, base: 'main', reworks: '3', count: '4' }, { RELEASED: 'c'.repeat(40) }), ['4', '5', 'true'], '放行的是别的提交：照算');
});

test('release.mjs writes the release back to the pull request body between this run\'s markers: the author\'s text (even a fenced example of the marker) stays, a retry or a later release replaces only this run\'s block', t => {
  const root = mkdtempSync(join(tmpdir(), 'review-release-pr-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), out = join(root, 'out'), bodyFile = join(root, 'body.md'), calls = join(root, 'calls');
  mkdirSync(bin);
  // gh：gh api --hostname <主机> repos/<仓库>/pulls/<编号> 读（--jq）就给出正文，PATCH --input 就把请求里的 body 存下来。
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}\n${String.raw`
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2), root = process.env.FIXTURE;
appendFileSync(root + '/calls', JSON.stringify(args) + '\n');
if (process.env.GH_FAIL) { console.error('HTTP 502: Bad Gateway'); process.exit(1); }
if (args.slice(0, 4).join(' ') !== 'api --hostname github.com repos/acme/app/pulls/7') process.exit(2);
if (args[4] === '--jq') process.stdout.write(readFileSync(root + '/body.md', 'utf8') + '\n');
else if (args[4] === '-X' && args[5] === 'PATCH' && args[6] === '--input') writeFileSync(root + '/body.md', JSON.parse(readFileSync(args[7], 'utf8')).body);
else process.exit(3);
`}`);
  chmodSync(join(bin, 'gh'), 0o755);
  const release = fileURLToPath(new URL('../../../plugins/review/scripts/release.mjs', import.meta.url));
  const run = (note, extra = {}, code = 0) => {
    writeFileSync(out, ''); writeFileSync(calls, '');
    const done = spawnSync(process.execPath, [release], { encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, FIXTURE: root, RUNNER_TEMP: root, GITHUB_OUTPUT: out,
      ANSWER: JSON.stringify({ result: 'completed', choice: 'release', note }), TOKEN: 'h:3', PR: 'https://github.com/acme/app/pull/7', HEAD: 'a'.repeat(40), REWORKS: '4', GITHUB_RUN_ID: 'run-77',
      OPEN_LIST: '- abc-1 漏了空值（`a.js:3`）\n- abc-2 重试没有上限（`net.js:9`）', OPEN_COUNT: '2', ...extra } });
    assert.equal(done.status, code, done.stderr);
    return { stderr: done.stderr, calls: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
      outputs: Object.fromEntries([...readFileSync(out, 'utf8').matchAll(/(\w+)<<([^\n]+)\n([\s\S]*?)\n\2\n/g)].map(([, key, , value]) => [key, value])) };
  };
  const author = '## 做了什么\n\n作者写的正文，<!-- 作者自己的注释 --> 原样保留。\n';
  writeFileSync(bodyFile, author);
  const block = reason => ['<!-- coda:review-override:run-77 -->', '### ⚠ 评审要求修改 · 主 Agent 带问题放行', `- **被评提交**：\`${'a'.repeat(40)}\``, '- **已返工**：4 轮', '', `**主 Agent 的意见**：\n${reason}`, '',
    '<details>\n<summary>未关闭的必须修（2 条）</summary>\n\n- abc-1 漏了空值（`a.js:3`）\n- abc-2 重试没有上限（`net.js:9`）\n\n</details>', '<!-- /coda:review-override:run-77 -->'].join('\n');
  const first = run(' 只影响少见路径\n已记 issue #9 ');
  assert.equal(first.outputs.route, 'released');
  assert.equal(readFileSync(bodyFile, 'utf8'), `## 做了什么\n\n作者写的正文，<!-- 作者自己的注释 --> 原样保留。\n\n${block('> 只影响少见路径\n> 已记 issue #9')}`);
  assert.deepEqual(first.calls.map(c => c.slice(4, 6)), [['--jq', '.body // ""'], ['-X', 'PATCH']], '只用 gh api 读写这个 PR，不用 gh pr edit');
  // 重试（同一次放行再跑）：同一段原地替换，不叠第二段。
  run(' 只影响少见路径\n已记 issue #9 ');
  assert.equal(readFileSync(bodyFile, 'utf8').split('<!-- coda:review-override:run-77 -->').length, 2);
  // 作者正文的代码围栏里引用了通用标记的写法（文档示例），还有别的运行留下的放行记录：都不是本运行的标记，原样保留；本运行的记录接在末尾，重试只换本运行那段。
  const kept = readFileSync(bodyFile, 'utf8');
  const example = '## 说明\n\n```html\n<!-- coda:review-override -->\n示例正文\n<!-- /coda:review-override -->\n```\n\n<!-- coda:review-override:run-1 -->\n别的运行的记录\n<!-- /coda:review-override:run-1 -->';
  writeFileSync(bodyFile, example);
  run('第一次');
  assert.equal(readFileSync(bodyFile, 'utf8'), `${example}\n\n${block('> 第一次')}`);
  run('重试');
  assert.equal(readFileSync(bodyFile, 'utf8'), `${example}\n\n${block('> 重试')}`, '围栏示例与别的运行的记录原样，本运行那段幂等替换');
  writeFileSync(bodyFile, kept);
  // 作者之后在放行记录后面又写了东西；再次放行（新理由）：只替换那一段，前后的原文都在。
  writeFileSync(bodyFile, `${readFileSync(bodyFile, 'utf8')}\n\n作者后来补的一段。`);
  run('换了理由');
  assert.equal(readFileSync(bodyFile, 'utf8'), `## 做了什么\n\n作者写的正文，<!-- 作者自己的注释 --> 原样保留。\n\n${block('> 换了理由')}\n\n作者后来补的一段。`);
  // 正文原来是空的：放行记录就是整个正文。
  writeFileSync(bodyFile, '');
  run('空正文');
  assert.equal(readFileSync(bodyFile, 'utf8'), block('> 空正文'));
  // 理由里有没闭合的围栏：补上闭合，免得它吞掉后面的折叠块与标记；输出的 reason（批准卡用）同样收束。
  writeFileSync(bodyFile, '');
  const fenced = run('先说结论\n```js\nfoo()');
  assert.equal(fenced.outputs.reason, '先说结论\n```js\nfoo()\n```');
  assert.equal(readFileSync(bodyFile, 'utf8'), block('> 先说结论\n> ```js\n> foo()\n> ```'));
  // 没有未关闭的必须修：不写折叠块。
  writeFileSync(bodyFile, '');
  run('理由', { OPEN_COUNT: '0', OPEN_LIST: '（没有必须修的）' });
  assert.doesNotMatch(readFileSync(bodyFile, 'utf8'), /<details/);
  // 理由为空：不碰 PR；没给 PR 地址：不写回，照常放行；写不进去：这一步失败，不当作已放行。
  writeFileSync(bodyFile, author);
  assert.deepEqual([run('  ').calls, run('  ').outputs.route], [[], 'fix']);
  assert.deepEqual([run('有理由', { PR: '' }).calls, run('有理由', { PR: '' }).outputs.route, readFileSync(bodyFile, 'utf8')], [[], 'released', author]);
  const failed = run('有理由', { GH_FAIL: '1' }, 1);
  assert.match(failed.stderr, /没能把放行记录写回 PR https:\/\/github\.com\/acme\/app\/pull\/7：HTTP 502: Bad Gateway/);
  assert.deepEqual(failed.outputs, {});
});

test('review.mjs lists every open must in openList, number, title and place only: a first one with a very long detail does not push the second out', t => {
  const root = mkdtempSync(join(tmpdir(), 'review-open-list-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), work = join(root, 'work'), outputs = join(root, 'outputs');
  mkdirSync(bin); mkdirSync(work);
  const stub = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  stub('gh', 'exit 0');
  const findings = [{ level: 'must', title: '第一条：长说明', location: 'a.js:1', detail: '很长'.repeat(2000) }, { level: 'must', title: '第二条：排在长意见后面', location: 'b.js:2', detail: '短' }];
  writeFileSync(join(root, 'reply.txt'), JSON.stringify({ session: 's', answer: ['```review', JSON.stringify({ findings }), '```'].join('\n') }));
  stub('coda-agent', `cat ${JSON.stringify(join(root, 'reply.txt'))}`);
  const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgSign=false', ...args], { cwd: work, encoding: 'utf8' }).stdout.trim();
  git('init', '-q'); writeFileSync(join(work, 'a'), '1'); git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(work, 'a'), '2'); git('add', '.'); git('commit', '-qm', 'head');
  const head = git('rev-parse', 'HEAD');
  writeFileSync(outputs, '');
  const done = spawnSync(process.execPath, [script], { cwd: work, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, RUNNER_TEMP: root, GITHUB_OUTPUT: outputs,
    REVIEWERS: JSON.stringify({ '*': { agent: 'codex' } }), PRINCIPLES: '[]',
    PULL_REQUEST: JSON.stringify({ number: 1, html_url: 'https://github.com/acme/app/pull/1', head: { sha: head, ref: 'f' }, base: { sha: base, ref: 'main' } }) } });
  assert.equal(done.status, 0, done.stderr);
  const out = Object.fromEntries([...readFileSync(outputs, 'utf8').matchAll(/(\w+)<<([^\n]+)\n([\s\S]*?)\n\2\n/g)].map(([, key, , value]) => [key, value]));
  assert.ok(out.findings.length <= 3000 && !out.findings.includes('第二条'), '带说明的 findings 截断后第二条没了（这正是批准卡不再用它的原因）');
  const prefix = head.slice(0, 12);
  assert.equal(out.openList, `- ${prefix}-1 第一条：长说明（\`a.js:1\`）\n- ${prefix}-2 第二条：排在长意见后面（\`b.js:2\`）`);
  // 批准卡渲染出来：两条都在，长说明不在卡上。
  const source = readFileSync(new URL('../../../plugins/review/.coda/workflows/pull-request.bpmn', import.meta.url), 'utf8');
  const top = /<userTask id="approve"[\s\S]*?<documentation>\{\{(if reviewing\.overridden[\s\S]*?)\}\}\n/.exec(source)[1];
  const card = evaluate(top.replaceAll('&amp;', '&'), { reviewing: { overridden: true, overrideReworks: 3, overrideReason: '理由' }, review: out, github: { event: { number: 1 } } }).value;
  assert.ok(card.includes(`- ${prefix}-2 第二条：排在长意见后面（\`b.js:2\`）`), card);
  assert.doesNotMatch(card, /很长很长/);
  // 批准卡用的折叠块：条数、顶层 <details> 的未关闭必须修、评审全文（先截断再封装）。
  assert.equal(out.openCount, '2');
  assert.equal(out.openDetails, `<details>\n<summary>未关闭的必须修（2 条）</summary>\n\n${out.openList}\n\n</details>`);
  assert.match(out.reportDetails, new RegExp(`^<details>\\n<summary>最近一次评审全文（提交 ${head}）</summary>\\n\\n[\\s\\S]*\\n\\n</details>$`));
  assert.ok(out.reportDetails.includes(out.report.trim()), '全文就是 report');
  // 报告里有字面的 </details>、截断（12000）时正好落在围栏代码块里：封装后折叠块仍只有一个，围栏补上闭合，外层 </details> 不被吞。
  writeFileSync(join(root, 'reply.txt'), JSON.stringify({ session: 's', answer: ['```review', JSON.stringify({ findings: [{ level: 'must', title: '含标签', location: 'c.js:3', detail: `说明 </details> 与 <details> 字样\n\`\`\`js\n${'x'.repeat(13000)}` }] }), '```'].join('\n') }));
  writeFileSync(outputs, '');
  const again = spawnSync(process.execPath, [script], { cwd: work, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, RUNNER_TEMP: root, GITHUB_OUTPUT: outputs,
    REVIEWERS: JSON.stringify({ '*': { agent: 'codex' } }), PRINCIPLES: '[]',
    PULL_REQUEST: JSON.stringify({ number: 1, html_url: 'https://github.com/acme/app/pull/1', head: { sha: head, ref: 'f' }, base: { sha: base, ref: 'main' } }) } });
  assert.equal(again.status, 0, again.stderr);
  const next = Object.fromEntries([...readFileSync(outputs, 'utf8').matchAll(/(\w+)<<([^\n]+)\n([\s\S]*?)\n\2\n/g)].map(([, key, , value]) => [key, value]));
  assert.ok(next.report.length === 12000 && next.report.includes('</details>'), '报告在 12000 处截断，且含字面的 </details>');
  assert.equal(next.reportDetails.match(/<\/details>/g).length, 1, '正文里的 </details> 转义，只剩外层这一个');
  assert.ok(next.reportDetails.includes('&lt;/details>') && next.reportDetails.endsWith('\n```\n\n</details>'), '截断留下的围栏补上闭合，外层 </details> 在围栏之外');
});
