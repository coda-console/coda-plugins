// 需求交付（plugins/composer/scripts/deliver.mjs）：脚本真跑，对着假的 coda（self run、pull-request-runs）、gh（pr view、pr merge、api）与 npm。
// 环境改动清单与勾选项直接用协议包的 environmentChangesProblem、optionsProblem（插件的运行时依赖）。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { environmentChangesProblem, optionsProblem as protocolOptionsProblem } from '@coda-console/protocol/workflow';
import { approvalPayload, cardOptions, currentApproval, digestOf, ownerDecisionsOf, parseRegistration, readyOf, saveAtomic, workflowValidators } from '../../../plugins/composer/scripts/deliver-lib.mjs';
import { ownerDecisions } from '../../../plugins/composer/scripts/owner-decisions.mjs';
import { RUN, sha, DIGEST, member, snapshot, ready, record, joiner, many, fixture, plainFixture, BINDING, passed, preauth } from './deliver-harness.mjs';

const { environmentChangesProblem: libEnvironmentChangesProblem, optionsProblem } = await workflowValidators();

// —— 环境改动清单的成员（member、snapshot 在 deliver-harness.mjs） ——
const unchanged = (mount, over = {}) => member(mount, { head: sha('f'), treeChanged: false, disposition: 'unchanged', ...over });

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
  // deliver-lib 从插件自己的依赖里加载协议包的校验器：与仓库根的同版本协议包逐条判定一致。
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

test('插件目录自己能解析运行时依赖 @coda-console/protocol/address', () => {
  const plugin = fileURLToPath(new URL('../../../plugins/composer/', import.meta.url));
  const found = spawnSync(process.execPath, ['--input-type=module', '-e', "console.log(import.meta.resolve('@coda-console/protocol/address'))"], { cwd: plugin, encoding: 'utf8' });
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
test('登记成员：裸运行 ID、旧址与新址归一到同一运行 ID 并去重；别的类型、带参数的地址不收', () => {
  const [a, b] = ['0f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b', '1f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b'], modern = id => `coda://coda.workflow/run/${id}`, legacy = id => `coda://workflow-runs/${id}`;
  for (const [x, y] of [[a, b], [legacy(a), legacy(b)], [modern(a), modern(b)], [modern(a), legacy(b)]]) {
    assert.deepEqual(parseRegistration(`${x}\n\n ${y} `), { stages: [{ members: [a, b], after: [] }], reported: [] });
    assert.deepEqual(parseRegistration(JSON.stringify({ stages: [{ members: [x] }, { members: [y] }] })).stages.map(stage => stage.members), [[a], [b]]);
  }
  for (const [x, y] of [[a, modern(a)], [legacy(a), modern(a)], [modern(a), modern(a)]]) assert.deepEqual(parseRegistration(`${x}\n${y}`), { error: '同一个成员运行不能登记两次' });
  for (const bad of [`${modern(a)}?attempt=1`, `${legacy(a)}?attempt=1`, `${modern(a)}#x`, `coda://coda.workflow/workflow/${a}`, `coda://coda.session/thread/${a}`, `coda://alice.workflow/run/${a}`,
    'coda://coda.workflow/run/simple-1', `coda://threads/${a}`]) {
    assert.match(parseRegistration(`${b}\n${bad}`).error, /^成员须写运行 ID、/, bad);
    assert.match(parseRegistration(JSON.stringify({ stages: [{ members: [bad] }] })).error, /^成员须写运行 ID、/, bad);
  }
});
test('新址登记：核对同一条成员运行，报告里的链接仍是旧址', t => {
  const f = fixture(t), id = '0f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b';
  f.discover(snapshot());
  const only = f.add(ready(id));
  f.files.followers[only.pr.url] = [{ id: 'pr-run-1' }];
  assert.equal(f.register(`coda://coda.workflow/run/${id}`).route, 'collect');
  assert.match(f.run('context').outputs.text, /接管：coda:\/\/workflow-runs\/pr-run-1/);
  delete f.files.followers[only.pr.url];
  assert.equal(f.register(`coda://coda.workflow/run/${id}`).route, 'sign');
  assert.deepEqual(f.ledger().members.map(m => m.id), [id]);
});
test('simple 与 develop 双入口登记：核对本机运行、delivery、停在待交付、memberReady v1、项目在冻结环境、没被接管、PR 仍是交出的版本', t => {
  const f = fixture(t);
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const simple = f.add(ready('simple-1')), develop = f.add(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') }));
  const registered = f.register(`${simple.runId}\ncoda://workflow-runs/${develop.runId}`);
  assert.equal(registered.route, 'sign');
  const l = f.ledger();
  assert.deepEqual(Object.keys(l).sort(), ['approvals', 'checkoutId', 'continuous', 'cursor', 'deliveryId', 'entryProjectId', 'inputMap', 'members', 'noProtectedChanges', 'optionMap', 'protectedCategories', 'revision', 'stages', 'state', 'v']);
  assert.equal(l.noProtectedChanges, false);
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
  const card = f.sign({ [a.runId]: [deploy], [b.runId]: [deploy, joiner('publish', '发布', [{ id: 'run', label: '运行' }])] });
  assert.equal(card.route, 'approve');
  const options = JSON.parse(card.options);
  assert.equal(protocolOptionsProblem(options), null);
  assert.deepEqual(options, [
    { id: 'o_0_0', name: '[1] coda: 部署', detail: 'github.com/acme/coda PR #1 · deploy', default: false, inputs: [{ id: 'i_0_0_0', label: '发布说明' }] },
    { id: 'o_1_0', name: '[2] ui: 部署', detail: 'github.com/acme/ui PR #7 · deploy', default: false, inputs: [{ id: 'i_1_0_0', label: '发布说明' }] },
    { id: 'o_1_1', name: '[2] ui: 发布', detail: 'github.com/acme/ui PR #7 · publish', default: false, inputs: [{ id: 'i_1_1_0', label: '运行' }] },
  ]);
  const l = f.ledger();
  assert.deepEqual(l.optionMap, { o_0_0: ['simple-1', 'deploy'], o_1_0: ['develop-1', 'deploy'], o_1_1: ['develop-1', 'publish'] });
  assert.deepEqual(l.inputMap, { i_0_0_0: ['simple-1', 'deploy', 'note'], i_1_0_0: ['develop-1', 'deploy', 'note'], i_1_1_0: ['develop-1', 'publish', 'run'] });
  for (const text of ['第 1/1 阶段：按顺序逐仓合并', '项目 p-coda，coda', 'https://github.com/acme/coda/pull/1', `base main @ ${sha('b')}`, `expectedHead ${sha('a')}`, '合并方式 squash', '合并方式 merge', '检查：项目检查 1 项']) {
    assert.ok(card.body.includes(text), text);
  }
  // 勾了却没写文字：这次不算批准，退回重签（不在批准后补字）。
  const missing = f.answer('approval', { choice: 'approve', options: { o_0_0: true, o_1_1: true }, inputs: {} }, { MODE: 'options' });
  assert.equal(missing.route, 'approve');
  assert.match(missing.feedback, /coda: deploy 的 note/);
  assert.equal(f.ledger().approvals.length, 0);
  const approved = f.answer('approval', { choice: 'approve', options: { o_0_0: true, o_1_0: false, o_1_1: true }, inputs: { i_0_0_0: '新版', i_1_0_0: '不用', i_1_1_0: 'run-2' } }, { MODE: 'options' });
  assert.equal(approved.route, 'merge');
  const signed = f.ledger();
  assert.deepEqual(signed.members.map(m => m.selected), [[{ workflow: 'deploy', inputs: { note: '新版' }, state: 'pending' }], [{ workflow: 'publish', inputs: { run: 'run-2' }, state: 'pending' }]]);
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
  f.sign({ [a.runId]: hooks[a.runId] ?? [joiner('deploy', '部署')], [b.runId]: hooks[b.runId] ?? [joiner('deploy', '部署'), joiner('publish', '发布')] });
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
  assert.deepEqual({ ...first.merge, observedAt: undefined }, { oid: sha('m1'), prHead: sha('a'), baseRef: 'main', observedAt: undefined, worktreeHead: sha('a'), firstParent: sha('b'), baseDrift: false });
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
test('run-workflows 用真实合并提交和 expectedOptions，所有挂点的 run 原样取自签署，按名称无例外', t => {
  const run = [{ id: 'run', label: '运行' }];
  const { f } = approvedTwo(t, { hooks: { 'develop-1': [joiner('deploy', '部署', run), joiner('merged-hook-sample', '收尾', run)] },
    inputs: { i_1_0_0: 'prod-42', i_1_1_0: 'signed-2' } });
  assert.deepEqual(cardOptions(f.ledger(), [1]).options.map(o => o.inputs),
    [[{ id: 'i_1_0_0', label: '运行' }], [{ id: 'i_1_1_0', label: '运行' }]]);
  assert.deepEqual(f.ledger().members[1].selected.map(h => [h.workflow, h.inputs]), [['deploy', { run: 'prod-42' }], ['merged-hook-sample', { run: 'signed-2' }]]);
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
  const sample = f.run('hook-next').outputs;
  assert.deepEqual([sample.only, JSON.parse(sample.inputs)], ['["merged-hook-sample"]', { run: 'signed-2' }]);
  f.run('hook-done', { RUNS: '[]' });
  assert.equal(f.run('hook-next').outputs.route, 'done');
  const summary = f.run('summary').outputs.text;
  assert.match(summary, /coda\*\* https:\/\/github\.com\/acme\/coda\/pull\/1 → m1m1/);
  assert.match(summary, /merged-hook-sample：已运行/);
  assert.match(summary, /acknowledge-merged/);
});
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
test('快照出现新 head 时，停在旧 head 的未合并凭据（simple 与 develop）都不覆盖它；换成新 head 的凭据才通过；冻结工作树没有改动时独立分支 develop 照常登记', t => {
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
  assert.match(text, /按 simple 交接.*改走独立 develop 分支，请确认这些改动已进入那条 PR，清理或同步工作树后选「重新扫描」/);
  // 同项目另有 simple 覆盖了提交 2 也不行：develop 换了 head 的 PR 同样会顶掉它。
  assert.equal(f.register(JSON.stringify({ stages: [{ members: [a.runId, fresh.runId] }, { members: [lane.runId] }] })).route, 'collect');
  assert.match(f.run('context').outputs.text, /登记的 develop 成员 develop-1 的 head 是 c{40}/);
  // develop 的 PR head 就是冻结工作树的提交：覆盖。
  const same = f.add(ready('develop-2', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 10, head: sha('2') }));
  assert.equal(f.register(`${a.runId}\n${same.runId}`).route, 'sign');
  // 冻结工作树没有改动（unchanged）：独立分支 develop 照常登记。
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

// —— 10. 预授权后自动签署 ——
// 两仓（simple 的 coda、develop 的 ui）登记好、列完合并后流程候选，停在整理批准卡之前。over 按成员改 memberReady，默认都带评审通过的证据。
const checkedScope = { noProtectedChanges: true };
const extended = preauth({ choice: 'authorize-overrides' });
const NOTICE = /^这次按没有预授权处理：.*现在再去答那张卡，只对以后的签署有效，不改这一次。\n/;
const on = (id, name, inputs) => ({ ...joiner(id, name, inputs), default: true });
function toSign(t, { coda = passed, ui = passed, hooks = {} } = {}) {
  const f = fixture(t);
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const a = f.add(coda(ready('simple-1'))), b = f.add(ui(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') })));
  assert.equal(f.register(`${a.runId}\n${b.runId}`, checkedScope).route, 'sign');
  const plain = f.sign(hooks);
  return { f, a, b, plain, card: env => f.run('sign-card', env).outputs };
}
function autoSigned(t, options) {
  const made = toSign(t, options);
  assert.equal(made.card(preauth()).route, 'auto');
  assert.equal(made.f.run('auto-approval', preauth()).outputs.route, 'merge');
  return made;
}

// 按预授权签署时再判没过：台账只多出当前阶段的这个记号。
const handedBack = (ledger, reason) => { const l = structuredClone(ledger); l.stages[0].handedBack = { revision: l.revision, attempt: '1', reason }; return l; };

// head 不是字符串却能转成提交号的数组，与转字符串就抛错的对象：都按没带处理。
const ODD_PASS = [{ head: [sha('c')], kind: 'overall' }, { head: { toString: 'x' }, kind: 'overall' }];

test('成员没带 reviewPass 时签署内容与摘要和加这个字段之前逐字节相同；带了合法的才多出 head 与 kind，变了旧签署失效；读不懂的不拒收、不进签署内容', () => {
  const ledger = { deliveryId: RUN, revision: 1, stages: [{ id: '1.0', members: ['simple-1'], after: [] }],
    members: [{ id: 'simple-1', stage: 0, merge: null, optionsDigest: DIGEST('1'), acceptance: null, ready: { ...ready('simple-1'), ownerDecisions: undefined } }] };
  const sign = l => approvalPayload(l, 0, { 'simple-1': [{ workflow: 'deploy', inputs: {} }] });
  const withPass = reviewPass => { const l = structuredClone(ledger); l.members[0].ready.reviewPass = reviewPass; return l; };
  const PINNED = 'sha256:84817da8b8a4b74ccb49940ea4aa71a0fd06a2f1c90551a34827d9d7e032b687';
  assert.equal(digestOf(sign(ledger)), PINNED);
  const good = withPass({ head: sha('a'), kind: 'simple', extra: 1 });
  assert.deepEqual(sign(good).members[0].reviewPass, { head: sha('a'), kind: 'simple' });
  const bad = [null, 'x', [], {}, { head: 'abc', kind: 'simple' }, { head: sha('a') }, { head: sha('a'), kind: 'future' }, ...ODD_PASS, { head: sha('a'), kind: ['simple'] }];
  for (const value of bad) {
    assert.equal(digestOf(sign(withPass(value))), PINNED, JSON.stringify(value));
    const read = readyOf(record({ ...ready('simple-1'), reviewPass: value }), { runId: 'simple-1', deliveryId: RUN });
    assert.equal(read.error, undefined, JSON.stringify(value));
  }
  const signed = l => { const payload = sign(l); return { ...l, approvals: [{ kind: 'stage', revision: 1, stage: 0, payload, payloadDigest: digestOf(payload) }] }; };
  const l = signed(good);
  assert.equal(currentApproval(l, 0), l.approvals[0]);
  for (const reviewPass of [undefined, { head: sha('a'), kind: 'piece' }]) assert.equal(currentApproval({ ...withPass(reviewPass), approvals: l.approvals }, 0), null);
});

test('预授权有效且条件都满足：整理批准卡给出 auto，自动签署写下与用户批准同形的签署（合并后流程取默认勾选的），来历带轮次与答复、不进 payload；重放不重复写；两仓合并完，交付结果写明是预授权自动合并', t => {
  const { f, card } = toSign(t, { hooks: { 'simple-1': [on('deploy', '部署'), joiner('publish', '发布')], 'develop-1': [on('notify', '通知')] } });
  const auto = card(preauth());
  assert.equal(auto.route, 'auto');
  assert.ok(auto.body.startsWith('**交付**：'), '能自动签署就没有说明');
  assert.equal(f.ledger().approvals.length, 0, '整理批准卡不写签署');
  assert.deepEqual(f.run('auto-approval', preauth()).outputs, { route: 'merge' });
  const l = f.ledger(), [approval] = l.approvals;
  assert.deepEqual(approval.origin, { kind: 'preauthorization', attempt: '1', answer: JSON.parse(preauth().PREAUTH) });
  assert.deepEqual(Object.keys(approval).sort(), ['acceptance', 'at', 'kind', 'origin', 'payload', 'payloadDigest', 'revision', 'stage']);
  assert.equal(approval.payloadDigest, digestOf(approval.payload));
  assert.ok(!('origin' in approval.payload));
  assert.deepEqual(approval.payload.members.map(m => [m.selected, m.reviewPass]), [[[{ workflow: 'deploy', inputs: {} }], { head: sha('a'), kind: 'simple' }], [[{ workflow: 'notify', inputs: {} }], { head: sha('c'), kind: 'overall' }]]);
  assert.deepEqual([l.state, l.cursor, l.members.map(m => [m.status, m.approvalDigest, m.selected[0].state])], ['approved', 0, l.members.map(() => ['approved', approval.payloadDigest, 'pending'])]);
  // 签署已落盘、出口没记下就中断：同一轮、续跑后的新一轮重放都不再写一份。
  for (const attempt of ['1', '2']) assert.equal(f.run('auto-approval', preauth({}, { RUN_ATTEMPT: attempt })).outputs.route, 'merge');
  assert.deepEqual(f.ledger(), l);
  for (const only of ['["deploy"]', '["notify"]']) {
    assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks');
    assert.equal(f.run('hook-next').outputs.only, only);
    f.run('hook-done', { RUNS: '[]' });
    f.run('hook-next');
  }
  assert.equal(f.ledger().state, 'done');
  assert.match(f.run('summary').outputs.text, /\n### 批准\n- 第 1 阶段（coda、ui）：预授权后自动合并（第 1 轮的授权）$/);
});

test('自动签署的条件各缺一条都照常出批准卡，最上面写明哪个成员缺什么；没出过预授权卡时卡文与现在逐字相同', t => {
  const override = { by: 'agent', reason: '先放行', openFindings: [{ title: '漏了空值' }] };
  for (const [why, options, reason] of [
    ['没有评审通过的证据', { ui: r => r }, 'ui PR #7 没有评审通过的证据'],
    ['证据是别的提交的', { ui: r => passed(r, { head: sha('9') }) }, `ui PR #7 评审通过的是 ${sha('9').slice(0, 12)}，不是要合并的 ${sha('c').slice(0, 12)}`],
    ['证据的 kind 不认识', { coda: r => passed(r, { kind: 'future' }) }, 'coda PR #1 凭据里的评审通过证据读不懂'],
    ['带问题放行', { coda: r => ({ ...passed(r), reviewOverride: override }) }, 'coda PR #1 评审要求修改，是主 Agent 带问题放行的'],
    ['默认勾选的要填字', { hooks: { 'simple-1': [on('deploy', '部署', [{ id: 'note', label: '说明' }])] } }, '默认勾选的合并后流程要填文字（coda: deploy 的 note）'],
    ['缺两条', { coda: r => r, ui: r => r }, 'coda PR #1 没有评审通过的证据；ui PR #7 没有评审通过的证据'],
  ]) {
    const { f, plain, card } = toSign(t, options), shown = card(preauth());
    assert.deepEqual([shown.route, shown.options], ['approve', plain.options], why);
    assert.equal(shown.body, `已预授权，但这次仍需你批准：${reason}。\n${plain.body}`, why);
    assert.deepEqual(card(preauth({}, { PREAUTH_OFFERED: '' })), plain, why);
    // 进来时条件不满足：不签署，记下原因交回整理批准卡。
    const before = f.ledger();
    assert.deepEqual(f.run('auto-approval', preauth()).outputs, { route: 'sign' }, why);
    assert.deepEqual(f.ledger(), handedBack(before, reason), why);
  }
  // 要填字的没有默认勾选：不碍事。
  assert.equal(toSign(t, { hooks: { 'simple-1': [joiner('deploy', '部署', [{ id: 'note', label: '说明' }])] } }).card(preauth()).route, 'auto');
});

test('reviewPass 的 head 是数组或带怪 toString 的对象：照常登记、出批准卡，没出过预授权卡时卡文与签署摘要都和没带时相同；有预授权时写明读不懂', t => {
  const approve = f => { assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge'); return f.ledger().approvals[0].payloadDigest; };
  const base = toSign(t, { ui: r => r }), digest = approve(base.f);
  for (const reviewPass of ODD_PASS) {
    const { f, plain, card } = toSign(t, { ui: r => ({ ...r, reviewPass }) });
    assert.deepEqual(plain, base.plain);
    assert.equal(card(preauth()).body, `已预授权，但这次仍需你批准：ui PR #7 凭据里的评审通过证据读不懂。\n${base.plain.body}`);
    assert.equal(approve(f), digest);
  }
});

test('用户在批准卡或清单卡上选过「暂不合并」：重新登记后条件都满足也不自动签署，原地续跑也一样，最上面写明原因；另出过一张预授权卡才恢复；没记下出卡轮次的一直拦', t => {
  const HELD = '你在批准卡上选过「暂不合并」，之后的签署都由你批准';
  const deferred = (t, MODE, env) => {
    const made = toSign(t, MODE === 'list' ? { hooks: { 'simple-1': many(13) } } : {}), { f, a, b } = made;
    assert.equal(f.answer('approval', { choice: 'stop', note: '再等等' }, { MODE, ...env }).route, 'collect');
    assert.equal(f.register(`${a.runId}\n${b.runId}`, checkedScope).route, 'sign');
    return { ...made, plain: f.sign({}) };
  };
  const next = preauth({}, { PREAUTH_ATTEMPT: '2', RUN_ATTEMPT: '2' });
  for (const MODE of ['options', 'list']) {
    const { f, card, plain } = deferred(t, MODE, { RUN_ATTEMPT: '1', PREAUTH_ATTEMPT: '1' });
    assert.deepEqual(f.ledger().deferred, { attempt: '1', preauthAttempt: '1' });
    assert.ok(plain.body.startsWith('**交付**：'), '没出过预授权卡：卡文不变');
    const shown = card(preauth());
    assert.equal(card(extended).route, 'approve');
    assert.deepEqual([shown.route, shown.body], ['approve', `已预授权，但这次仍需你批准：${HELD}。\n${plain.body}`], MODE);
    assert.deepEqual(card(preauth({}, { RUN_ATTEMPT: '3' })), shown, '续跑后照样拦');
    // 授权无效时两件事都写明：这次按没有预授权处理；仍由用户批准，现在再答也一样。
    assert.equal(card(preauth({}, { PREAUTH: '' })).body, `这次按没有预授权处理：没有收到你的有效预授权。${HELD}，现在再去答预授权卡也不改变这一点。\n${plain.body}`);
    const before = f.ledger();
    assert.equal(f.run('auto-approval', preauth()).outputs.route, 'sign', MODE);
    assert.deepEqual(f.ledger(), handedBack(before, HELD));
    assert.equal(card(next).route, 'auto', '另一张预授权卡');
  }
  for (const env of [{}, { RUN_ATTEMPT: '1' }]) {
    const { f, card } = deferred(t, 'options', env);
    for (const now of [preauth(), next]) assert.equal(card(now).route, 'approve');
    // 台账上多记的这一项不进签署内容。
    assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
    const { deferred: _deferred, ...l } = f.ledger();
    assert.equal(l.approvals[0].payloadDigest, digestOf(approvalPayload(l, 0, {})));
  }
});

test('勾选项一张卡放不下（13 项）、默认勾选都不用填字：照样自动签署，按默认勾选跑，不分页；确实要人批准时才逐页配置，原因写在最终的清单卡最上面', t => {
  const hooks = { 'simple-1': many(13).map((o, i) => ({ ...o, default: i === 1 || i === 12 })) };
  const { f, plain, card } = toSign(t, { hooks });
  assert.equal(plain.route, 'configure', '没有预授权：照常分页');
  assert.equal(card(preauth()).route, 'auto');
  assert.equal(f.run('auto-approval', preauth()).outputs.route, 'merge');
  assert.deepEqual(f.ledger().approvals[0].payload.members.map(m => m.selected), [[{ workflow: 'flow-1', inputs: {} }, { workflow: 'flow-12', inputs: {} }], []]);
  assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks');
  for (const only of ['["flow-1"]', '["flow-12"]']) {
    const next = f.run('hook-next').outputs;
    assert.deepEqual([next.route, next.only, next.expected], ['run', only, DIGEST('1')]);
    f.run('hook-done', { RUNS: '[]' });
  }
  assert.equal(f.run('hook-next').outputs.route, 'merge');

  const g = toSign(t, { hooks, ui: r => r });
  for (const [env, first] of [[preauth(), '已预授权，但这次仍需你批准：ui PR #7 没有评审通过的证据。\n**交付**：'], [{}, '**交付**：']]) {
    assert.equal(g.card(env).route, 'configure');
    for (const PAGE of ['0', '1']) g.f.answer('configure-result', { choice: 'save', options: {} }, { PAGE });
    const list = g.f.run('configure-next').outputs;
    assert.equal(list.route, 'card');
    assert.ok(list.body.startsWith(first), list.body);
  }
  assert.equal(g.f.run('auto-approval', preauth()).outputs.route, 'sign');
});

// 预授权自动签署读 GitHub 检查的调用：gh pr checks 与随后核对 head 的 gh pr view。
const checkCalls = f => f.calls().filter(c => c[0] === 'gh' && c[1] === 'pr' && (c[2] === 'checks' || c[5] === 'headRefOid,statusCheckRollup'));
const UI = 'https://github.com/acme/ui/pull/7';
// [情况, 对 ui 的 PR 的改动, 卡上写的原因]
const DONE = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' };
const NOT_PASSED = [
  ['失败', { checks: 'fail' }, '现在不是全部通过'],
  ['还在跑', { checks: 'pending' }, '现在不是全部通过：还有没跑完的'],
  ['检查读不到', { checks: 'down' }, '读不到：HTTP 502: Bad Gateway'],
  ['PR 读不到', { checks: 'view-down' }, '读不到：HTTP 502: Bad Gateway'],
  ['退出码 0，随后清单里有没跑完的检查运行', { statusCheckRollup: [DONE, { __typename: 'CheckRun', status: 'QUEUED', conclusion: '' }] }, '现在不是全部通过：还有没跑完的'],
  ['退出码 0，随后清单里有还在等待的提交状态', { statusCheckRollup: [DONE, { __typename: 'StatusContext', state: 'PENDING' }] }, '现在不是全部通过：还有没跑完的'],
  ['退出码 0，随后清单里有已完成的失败', { statusCheckRollup: [DONE, { ...DONE, conclusion: 'FAILURE' }] }, '现在不是全部通过'],
];

test('自动签署前读每个待签成员现在的 GitHub 检查：失败、还在跑、读不到、head 变了都照常出批准卡并写明；没有任何检查按无 CI 通过；整理批准卡之后才失败的，再判时记下原因交回，照样出批准卡', t => {
  for (const [why, change, reason] of [...NOT_PASSED, ['head 变了', { headRefOid: sha('9') }, `读不到：PR head 不一致：预期 ${sha('c')}，实际 ${sha('9')}`]]) {
    const { f, plain, card } = toSign(t);
    assert.equal(card(preauth()).route, 'auto', why);
    Object.assign(f.files.prs[UI], change);
    const before = f.ledger(), shown = { ...plain, body: `已预授权，但这次仍需你批准：ui PR #7 的 GitHub 检查${reason}。\n${plain.body}` };
    assert.deepEqual(card(preauth()), shown, why);
    assert.equal(f.run('auto-approval', preauth()).outputs.route, 'sign', why);
    assert.deepEqual(f.ledger(), handedBack(before, `ui PR #7 的 GitHub 检查${reason}`), why);
    assert.deepEqual(card(preauth()), shown, why);
  }
  const { f, card } = toSign(t);
  Object.assign(f.files.prs[UI], { checks: 'none', statusCheckRollup: [] });
  assert.equal(card(preauth()).route, 'auto', '没有 CI');
  assert.deepEqual(checkCalls(f).map(c => [c[2], c[3], c.at(-1)]), ['https://github.com/acme/coda/pull/1', UI].flatMap(url => [['checks', url, 'no-thread'], ['view', url, 'no-thread']]), '每个成员两次 gh，不带会话');
});

// 照流程定义走「整理批准卡 → 按预授权签署 → 整理批准卡」，每步之前按 checks 换 ui 的 GitHub 检查，直到不再回头；转圈就停在 6 步。
function signing(f, checks) {
  const steps = [];
  for (let action = 'sign-card'; ;) {
    f.files.prs[UI].checks = checks(steps.length);
    const { outputs } = f.run(action, preauth());
    steps.push(`${action} ${outputs.route}`);
    if (!['auto', 'sign'].includes(outputs.route) || steps.length === 6) return { steps, outputs };
    action = outputs.route === 'auto' ? 'auto-approval' : 'sign-card';
  }
}
const GOT_BACK = ['sign-card auto', 'auto-approval sign', 'sign-card approve'];

test('按预授权签署时再判没过，这一阶段就出批准卡：读不到一次随后恢复、成功失败交替都不再自动，不转圈、不合并；两步重放结果一样；用户批准照常合并', t => {
  const reason = 'ui PR #7 的 GitHub 检查读不到：HTTP 502: Bad Gateway';
  for (const [why, checks] of [['读不到一次就恢复', step => step === 1 ? 'down' : 'pass'], ['成功失败交替', step => step % 2 ? 'down' : 'pass']]) {
    const { f, plain, card } = toSign(t), before = f.ledger(), { steps, outputs } = signing(f, checks);
    assert.deepEqual(steps, GOT_BACK, why);
    assert.deepEqual(outputs, { ...plain, body: `已预授权，但这次仍需你批准：${reason}。\n${plain.body}` }, why);
    assert.deepEqual(f.ledger(), handedBack(before, reason), why);
    // 记号落盘、出口没记下就中断：重放时检查已经通过，结果仍一样，也不再读。
    const read = checkCalls(f).length;
    f.files.prs[UI].checks = 'pass';
    assert.deepEqual(f.run('auto-approval', preauth()).outputs, { route: 'sign' }, why);
    assert.deepEqual(card(preauth()), outputs, why);
    assert.deepEqual([f.ledger(), checkCalls(f).length], [handedBack(before, reason), read], why);
    assert.equal(f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 0, why);
    assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
    assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks', why);
  }
});

test('再判没过的记号只管这一阶段的这一次签署：下一阶段、同一阶段重新登记后，条件满足照常自动签署', t => {
  const once = step => step === 1 ? 'down' : 'pass', approve = f => assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
  const auto = f => {
    f.sign({});
    assert.equal(f.run('sign-card', preauth()).outputs.route, 'auto');
    assert.equal(f.run('auto-approval', preauth()).outputs.route, 'merge');
    assert.equal(f.ledger().approvals.at(-1).origin.kind, 'preauthorization');
  };
  const f = fixture(t), uiReady = attempt => passed(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c'), attempt }));
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const a = f.add(passed(ready('simple-1'))), b = f.add(uiReady(1));
  // ui 在第 1 阶段，coda 在第 2 阶段。
  assert.equal(f.register(JSON.stringify({ stages: [{ members: [b.runId] }, { members: [a.runId] }] }), checkedScope).route, 'sign');
  f.sign({});
  assert.deepEqual(signing(f, once).steps, GOT_BACK);
  approve(f);
  assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks');
  assert.equal(f.run('hook-next').outputs.route, 'sign');
  auto(f);

  // 同一阶段：coda 已合并，ui 退回后重新登记，阶段的记录还在。
  const { f: g, b: ui } = toSign(t);
  assert.deepEqual(signing(g, once).steps, GOT_BACK);
  approve(g);
  assert.equal(g.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks');
  assert.equal(g.run('hook-next').outputs.route, 'merge');
  g.files.prs[UI].mergeable = 'CONFLICTING';
  assert.equal(g.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'collect');
  g.add(uiReady(2));
  assert.equal(g.register(ui.runId, checkedScope).route, 'sign');
  assert.ok(g.ledger().stages[0].handedBack, '阶段记录沿用，记号只是对不上新的登记版本');
  auto(g);
});

test('自动签署的成员合并前再读一次 GitHub 检查：第二仓不是全部通过就当作没签、退回登记，首仓的合并与合并后流程保留；重新登记后出批准卡写明，用户批准照常合并', t => {
  for (const [why, change, reason] of NOT_PASSED) {
    const { f, b } = autoSigned(t);
    assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks');
    f.run('hook-next');
    f.run('hook-done', { RUNS: '[]' });
    assert.equal(f.run('hook-next').outputs.route, 'merge');
    Object.assign(f.files.prs[UI], change);
    assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'collect', why);
    const l = f.ledger();
    assert.deepEqual([l.state, l.members.map(m => m.status), l.members[1].intent, l.approvals.length], ['collecting', ['done', 'approved'], undefined, 1], why);
    assert.equal(f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 1, why);
    assert.ok(f.run('context').outputs.text.includes(`ui PR #7 的 GitHub 检查${reason}。本阶段是按预授权自动签署的，这次签署作废：请重新登记剩余成员并签署。`), why);
    // 同一份凭据就能重新登记，不要求重跑门禁。
    assert.equal(f.register(b.runId, checkedScope).route, 'sign', why);
    f.sign({});
    const again = f.run('sign-card', preauth()).outputs;
    assert.equal(again.route, 'approve', why);
    assert.ok(again.body.startsWith(`已预授权，但这次仍需你批准：ui PR #7 的 GitHub 检查${reason}。\n`), again.body);
    const read = checkCalls(f).length;
    assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
    assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks', why);
    assert.equal(checkCalls(f).length, read, '用户批准的签署不读');
  }
});

// 只改脚本读检查的那些 gh 调用（带 20 秒时限的），别的照旧：body 是替换它的函数体，可用 spawnSync、bin、args、options。
const patchReads = (f, body) => {
  const path = join(f.root, 'patch.mjs');
  writeFileSync(path, `import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const { spawnSync } = child;
child.spawnSync = (bin, args, options) => { if (options?.timeout !== 20_000) return spawnSync(bin, args, options); ${body} };
syncBuiltinESMExports();`);
  return { NODE_OPTIONS: `--import=${path}` };
};

test('gh 卡住不返回：到调用时限就按读不到处理。签署前照常出批准卡写明超时，不再读后面的成员；合并前当作没签、退回登记', t => {
  // 20 秒的调用时限在这里缩成 3 秒。
  const quick = f => patchReads(f, 'return spawnSync(bin, args, { ...options, timeout: 3000 });');
  const CODA = 'https://github.com/acme/coda/pull/1', reason = 'coda PR #1 的 GitHub 检查读不到：超时，gh 20 秒没有返回。';
  for (const [checks, reads] of [['hang', ['checks']], ['view-hang', ['checks', 'view']]]) {
    const { f, plain, card } = toSign(t);
    f.files.prs[CODA].checks = checks;
    assert.deepEqual(card({ ...preauth(), ...quick(f) }), { ...plain, body: `已预授权，但这次仍需你批准：${reason}\n${plain.body}` }, checks);
    assert.deepEqual(checkCalls(f).map(c => [c[2], c[3]]), reads.map(read => [read, CODA]), checks);

    const g = autoSigned(t).f;
    g.files.prs[CODA].checks = checks;
    assert.equal(g.run('merge', { RUN_ATTEMPT: '1', ...quick(g) }).outputs.route, 'collect', checks);
    assert.deepEqual([g.ledger().state, g.ledger().approvals], ['collecting', []], checks);
    assert.equal(g.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length, 0, checks);
    assert.ok(g.run('context').outputs.text.includes(`${reason}本阶段是按预授权自动签署的，这次签署作废`), checks);
  }
});

test('每次 gh 都慢但成功、成员又多：读检查累计超过 2 分钟就停，按读不到处理，后面的成员不再读；按预授权签署时记下原因交回，批准卡照写、不再读一遍', t => {
  const f = fixture(t), mounts = ['r1', 'r2', 'r3', 'r4', 'r5'];
  f.discover(snapshot(...mounts.map(mount => member(mount, { head: sha('c') }))));
  const all = [f.add(passed(ready('simple-0'))), ...mounts.map((mount, i) => f.add(passed(ready(`simple-${i + 1}`, { project: `p-${mount}`, repo: `github.com/acme/${mount}`, head: sha('c') }))))];
  assert.equal(f.register(all.map(r => r.runId).join('\n'), checkedScope).route, 'sign');
  const plain = f.sign({});
  assert.equal(f.run('sign-card', preauth()).outputs.route, 'auto');
  // 不真等：每次读把脚本的时钟拨快 18 秒，一个成员 36 秒，读完第 4 个是 144 秒。
  const slow = { ...preauth(), ...patchReads(f, 'const { now } = Date; Date.now = () => now() + 18_000; return spawnSync(bin, args, options);') };
  const reads = () => checkCalls(f).filter(c => c[2] === 'checks').map(c => c[3]), first = all.slice(0, 4).map(r => r.pr.url);
  const before = f.ledger(), was = reads().length;
  assert.equal(f.run('auto-approval', slow).outputs.route, 'sign');
  assert.deepEqual(f.ledger(), handedBack(before, f.ledger().stages[0].handedBack.reason));
  assert.deepEqual(reads().slice(was), first);
  const shown = f.run('sign-card', slow).outputs, [notice, ...rest] = shown.body.split('\n');
  assert.equal(shown.route, 'approve');
  assert.match(notice, /^已预授权，但这次仍需你批准：GitHub 检查读不到：读得太慢，6 个成员只读了 4 个就花了 1[45]\d 秒。$/);
  assert.equal(rest.join('\n'), plain.body);
  assert.deepEqual(reads().slice(was), first);
});

test('只有自动签署读 GitHub 检查：开关关着、授权无效、别的条件不满足都不多调 gh；用户批准的签署，检查失败也照常合并', t => {
  for (const [why, env, options] of [['开关关着', {}], ['没答', preauth({}, { PREAUTH: '' })], ['没有评审通过的证据', preauth(), { ui: r => r }]]) {
    const { f, card } = toSign(t, options);
    for (const pr of Object.values(f.files.prs)) pr.checks = 'fail';
    const before = f.calls().length;
    assert.equal(card(env).route, 'approve', why);
    assert.equal(f.run('auto-approval', env).outputs.route, 'sign', why);
    assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
    assert.deepEqual(f.calls().slice(before).filter(c => c[0] === 'gh'), [], why);
    assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks', why);
    assert.deepEqual(checkCalls(f), [], why);
  }
});

test('预授权无效（没答、答了不预授权、答复人不是用户、没完成、轮次对不上或没记下）：照常出批准卡并说明，自动签署不写', t => {
  const { f, plain, card } = toSign(t), before = f.ledger();
  for (const [why, env] of Object.entries({
    没答: preauth({}, { PREAUTH: '' }), 不是JSON: preauth({}, { PREAUTH: '{' }), 不预授权: preauth({ choice: 'decline' }), 答复人是Agent: preauth({ responder: { kind: 'agent', threadId: 'thread-1' } }),
    没有答复人: preauth({ responder: undefined }), 没完成: preauth({ result: 'cancelled' }), 出卡轮次没记下: preauth({}, { PREAUTH_ATTEMPT: '' }),
    两个轮次都没有: preauth({}, { PREAUTH_ATTEMPT: '', RUN_ATTEMPT: '' }), 现在的轮次读不懂: preauth({}, { RUN_ATTEMPT: 'x' }), 早于出卡的轮次: preauth({}, { PREAUTH_ATTEMPT: '2' }),
  })) {
    const shown = card(env);
    assert.equal(shown.route, 'approve', why);
    assert.match(shown.body, NOTICE, why);
    assert.equal(shown.body.replace(NOTICE, ''), plain.body, why);
    assert.deepEqual(card({ ...env, PREAUTH_OFFERED: '' }), plain, why);
    assert.equal(f.run('auto-approval', env).outputs.route, 'sign', why);
  }
  assert.deepEqual(f.ledger(), before);
});

// 首仓合并、做完合并后流程，停在合并第二仓之前。
function firstMerged(t) {
  const made = autoSigned(t), { f } = made;
  assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks');
  f.run('hook-next');
  f.run('hook-done', { RUNS: '[]' });
  assert.equal(f.run('hook-next').outputs.route, 'merge');
  return made;
}

test('原地续跑保留本人预授权：续跑后才签署的照样自动签，来历记出卡的轮次；已自动签署的接着合并后面的仓；其间点过「暂不合并」就作废', t => {
  const resumed = { PREAUTH_ATTEMPT: '1', RUN_ATTEMPT: '3' };
  const { f, card } = toSign(t);
  assert.equal(card(preauth({}, resumed)).route, 'auto');
  assert.equal(f.run('auto-approval', preauth({}, resumed)).outputs.route, 'merge');
  assert.equal(f.ledger().approvals[0].origin.attempt, '1');
  assert.equal(f.run('merge', resumed).outputs.route, 'hooks');

  const going = firstMerged(t).f;
  assert.equal(going.run('merge', { PREAUTH_ATTEMPT: '1', RUN_ATTEMPT: '10' }).outputs.route, 'hooks', '轮次按数字比');

  const { f: held } = firstMerged(t), l = held.ledger();
  writeFileSync(join(held.artifacts, 'deliver.json'), JSON.stringify({ ...l, deferred: { attempt: '1', preauthAttempt: '1' } }));
  assert.equal(held.run('merge', resumed).outputs.route, 'collect');
  assert.equal(merges(held), 1);
  assert.match(held.run('context').outputs.text, /你在批准卡上选过「暂不合并」，之后的签署都由你批准。本阶段是按预授权自动签署的，这次签署作废/);
});

test('读不到轮次时不沿用自动签署合并后面的仓：退回登记重新签署剩余成员并写明原因；用户批准的签署照常继续', t => {
  const { f, b } = firstMerged(t);
  assert.equal(f.run('merge', { RUN_ATTEMPT: '' }).outputs.route, 'collect');
  const l = f.ledger();
  assert.deepEqual([l.state, l.members.map(m => Boolean(m.merge)), l.approvals.length], ['collecting', [true, false], 1], '已合并的仓与它的签署保留');
  assert.equal(merges(f), 1);
  assert.ok(f.run('context').outputs.text.includes('本阶段是第 1 轮按预授权自动签署的，现在是读不到轮次的一轮，旧的预授权不再有效：请重新登记剩余成员并签署。'));
  // 重新登记后仍读不到轮次：出批准卡。
  assert.equal(f.register(b.runId, checkedScope).route, 'sign');
  f.sign({});
  const again = f.run('sign-card', preauth({}, { RUN_ATTEMPT: '' })).outputs;
  assert.equal(again.route, 'approve');
  assert.match(again.body, NOTICE);

  const { f: approved } = approvedTwo(t);
  assert.equal(approved.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks');
  approved.run('hook-next');
  approved.run('hook-done', { RUNS: '[]' });
  approved.run('hook-next');
  assert.equal(approved.run('merge', { RUN_ATTEMPT: '2' }).outputs.route, 'hooks');
});

test('自动签署、没有要运行的合并后流程：仍在合并提交上核对一次候选（only 为空数组，不启动流程），没变就往下走，变了停在重签卡回到用户；用户批准的不核对', t => {
  const checked = t => {
    const { f } = autoSigned(t, { hooks: { 'simple-1': [joiner('deploy', '部署')] } });
    f.run('merge', { RUN_ATTEMPT: '1' });
    const next = f.run('hook-next').outputs;
    assert.deepEqual([next.route, next.member, next.project, next.commit, next.only, next.expected, next.inputs], ['run', 'simple-1', 'p-coda', sha('m1'), '[]', DIGEST('1'), '{}']);
    return f;
  };
  const same = checked(t);
  same.run('hook-done', { RUNS: '[]' });
  assert.equal(same.run('hook-next').outputs.route, 'merge', '只核对一次');

  const f = checked(t);
  f.files.history['run-hook'] = BINDING;
  assert.equal(f.run('hook-error').outputs.route, 'rebind');
  const changed = f.run('hook-failed', { LIST: JSON.stringify([joiner('deploy', '部署'), on('publish', '发布')]), DIGEST: DIGEST('9') }).outputs;
  assert.equal(changed.route, 'reapprove');
  assert.match(changed.body, /已执行（保留）：无\n待重签：无$/);
  assert.deepEqual(JSON.parse(f.run('rebind-next').outputs.options).map(o => [o.id, o.default]), [['o_0_0', false], ['o_0_1', true]]);
  assert.equal(f.answer('rebind', { choice: 'approve', options: {}, responder: { kind: 'user' } }, { PAGE: '0' }).route, 'next');
  assert.deepEqual(f.ledger().approvals.at(-1).origin, { kind: 'user' }, '重签记下是谁批的');
  assert.equal(f.run('hook-next').outputs.route, 'merge', '用户重签过就不再核对');
  assert.match(f.run('summary').outputs.text, /核对合并后流程的候选：跳过（候选变了，已重新签署）/);

  const g = approvedTwo(t, { hooks: { 'simple-1': [] } }).f;
  g.run('merge');
  assert.equal(g.run('hook-next').outputs.route, 'merge');
});

test('用户批准的签署：来历照答复里的 responder.kind 记，不进 payload，交付结果写明用户批准；读不到就不记，旧记录来源未记录的不写', t => {
  const deliver = (t, answer) => {
    const f = fixture(t);
    f.discover(snapshot());
    f.register(f.add(ready('simple-1')).runId);
    f.sign({});
    assert.equal(f.answer('approval', { choice: 'approve', options: {}, ...answer }, { MODE: 'options' }).route, 'merge');
    f.run('merge');
    assert.equal(f.run('hook-next').outputs.route, 'done');
    return { approval: f.ledger().approvals[0], text: f.run('summary').outputs.text };
  };
  const user = deliver(t, { responder: { kind: 'user', threadId: null } }), unknown = deliver(t, {});
  assert.deepEqual(user.approval.origin, { kind: 'user' });
  assert.deepEqual(user.approval.payload, unknown.approval.payload);
  assert.match(user.text, /\n### 批准\n- 第 1 阶段（coda）：用户批准$/);
  assert.ok(!('origin' in unknown.approval));
  assert.doesNotMatch(unknown.text, /### 批准/);
});

// —— 11. 留给用户本人决定的改动（memberReady.ownerDecisions） ——
// 成员凭据里这个字段换成 value（函数时按凭据算），别的条件都满足自动签署；undefined 是旧版成员流程交的，没有这个字段。
const decides = value => r => { const { ownerDecisions: _, ...rest } = passed(r), next = typeof value === 'function' ? value(r) : value; return next === undefined ? rest : { ...rest, ownerDecisions: next }; };
const found = (items, unknown = []) => decides(r => ({ head: r.head, items, unknown }));
const legacy = decides(undefined);
const CODA_AT = '- **github.com/acme/coda** PR #1（coda）', UI_AT = '- **github.com/acme/ui** PR #7（ui）';
const section = (...lines) => `### 留给你决定的改动（批准前请先看）\n${lines.join('\n')}\n\n`;
const OLD = '这份凭据是旧版成员流程交的，没有这项信息', ODD = '凭据里的这项信息读不懂';
const byUser = (f, extra = {}) => f.answer('approval', { choice: 'approve', options: {}, responder: { kind: 'user' }, ...extra }, { MODE: 'options' }).route;
const merges = f => f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length;

test('成员报出留给用户决定的改动、说不清或是旧凭据：批准卡最上面只在那个成员下列出（开没开预授权都列），整个阶段不自动签署并写明是哪个成员、几项或为什么说不清，不调 gh；都确认没有就没有这一段，照旧自动签署', t => {
  const clean = toSign(t);
  assert.ok(clean.plain.body.startsWith('**交付**：'), clean.plain.body);
  assert.equal(clean.card(preauth()).route, 'auto');

  const odd = '说不清有没有留给你决定的改动';
  for (const [why, options, lines, reason] of [
    ['有项', { ui: found(['骨架计数 12 → 14', 'SwiftLint 基线增加 `a.swift`']) }, [`${UI_AT}：检查报出 2 项`, '  - 「骨架计数 12 → 14」', '  - 「SwiftLint 基线增加 `a.swift`」'], 'ui PR #7 有 2 项留给你决定的改动'],
    ['说不清', { coda: found([], ['检查 a（运行 r-1）：读不到运行记录', '检查 b（运行 r-2）：读不到运行记录']) },
      [CODA_AT, '  - 说不清有没有：检查 a（运行 r-1）：读不到运行记录', '  - 说不清有没有：检查 b（运行 r-2）：读不到运行记录'], `coda PR #1 ${odd}（检查 a（运行 r-1）：读不到运行记录，等 2 条原因）`],
    ['旧凭据', { ui: legacy }, [UI_AT, `  - 说不清有没有：${OLD}`], `ui PR #7 ${odd}（${OLD}）`],
    ['形状不对', { ui: decides('x') }, [UI_AT, `  - 说不清有没有：${ODD}`], `ui PR #7 ${odd}（${ODD}）`],
    ['说的是别的提交', { ui: decides({ head: sha('9'), items: ['a'], unknown: [] }) }, [UI_AT, `  - 说不清有没有：凭据里的这项信息说的是 ${'9'.repeat(12)}，不是要合并的 ${'c'.repeat(12)}`],
      `ui PR #7 ${odd}（凭据里的这项信息说的是 ${'9'.repeat(12)}，不是要合并的 ${'c'.repeat(12)}）`],
    ['两个成员，其中一个又有项又说不清', { coda: found(['甲'], ['乙']), ui: found(['丙']) }, [`${CODA_AT}：检查报出 1 项`, '  - 说不清有没有：乙', '  - 「甲」', `${UI_AT}：检查报出 1 项`, '  - 「丙」'],
      `coda PR #1 有 1 项留给你决定的改动；coda PR #1 ${odd}（乙）；ui PR #7 有 1 项留给你决定的改动`],
  ]) {
    const { f, plain, card } = toSign(t, options), body = section(...lines) + clean.plain.body;
    assert.equal(plain.body, body, `${why}：没开预授权`);
    const before = f.calls().length, shown = card(preauth());
    assert.deepEqual([shown.route, shown.body], ['approve', `已预授权，但这次仍需你批准：${reason}。\n${body}`], why);
    assert.equal(f.run('auto-approval', preauth()).outputs.route, 'sign', why);
    assert.deepEqual([f.calls().slice(before).filter(c => c[0] === 'gh'), f.ledger().approvals], [[], []], why);
    assert.equal(byUser(f), 'merge', why);
    assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks', `${why}：用户批准照常合并`);
  }
});

test('清单卡最上面同样列出；原文里的折叠标签转义、围栏不生效；合计行数有上限，放不下的写明还有几条', t => {
  const f = fixture(t);
  f.discover(snapshot());
  f.register(f.add(found(['```', '</details><details> `</details>`', '# 标题'])(ready('simple-1'))).runId);
  assert.equal(f.sign({ 'simple-1': many(13) }).route, 'configure');
  for (const PAGE of ['0', '1']) f.answer('configure-result', { choice: 'save', options: {} }, { PAGE });
  const { route, body } = f.run('configure-next').outputs;
  assert.equal(route, 'card');
  assert.ok(body.startsWith(section(`${CODA_AT}：检查报出 3 项`, '  - 「```」', '  - 「&lt;/details>&lt;details> `</details>`」', '  - 「# 标题」')), body);

  const full = Array.from({ length: 20 }, (_, i) => `第 ${i} 项`), five = Array.from({ length: 5 }, (_, i) => `原因 ${i}`);
  const one = toSign(t, { ui: found(full, five) }).plain.body;
  assert.ok(one.includes(`${UI_AT}：检查报出 20 项以上\n`) && one.includes('  - 「第 19 项」\n') && !one.includes('没列出'), '一个成员的凭据全放得下');
  const two = toSign(t, { coda: found(full, five), ui: found(full) }).plain.body, lines = two.split('\n');
  assert.ok(two.includes('  - 「第 13 项」\n  - 还有 6 条没列出，见成员运行 coda://workflow-runs/simple-1\n'), two);
  assert.deepEqual([lines.filter(l => l.startsWith('  - ')).length, two.includes('「第 19 项」')], [40, true]);
  const long = toSign(t, { ui: found([], ['因'.repeat(5000)]) }).card(preauth()).body;
  assert.ok(!long.includes('因'.repeat(200)) && long.includes(`${'因'.repeat(199)}…`), '过长的原因截断');
});

test('ownerDecisions 读成规范形式，不合法的一律按说不清、不拒收成员；签署内容带上它，变了旧签署失效；没带字段的签署内容与摘要不变，旧的用户批准仍有效', () => {
  const head = sha('a'), read = ownerDecisions => ownerDecisionsOf({ head, ownerDecisions });
  assert.equal(ownerDecisionsOf({ head }), null);
  const good = { head, items: ['字'.repeat(200)], unknown: ['x'] };
  assert.deepEqual(read({ ...good, extra: 1 }), good);
  for (const value of [null, 'x', [], {}, { head, items: [] }, { head, unknown: [] }, { ...good, head: 'abc' }, { ...good, head: [head] }, { ...good, items: 'x' }, { ...good, unknown: {} },
    { ...good, unknown: [' '] }, ...['', 1, null, ['a'], '甲\n乙', '甲\r乙', '甲\u2028乙'].flatMap(line => [{ ...good, items: ['a', line] }, { ...good, unknown: [line] }]), { ...good, items: ['字'.repeat(201)] }]) {
    assert.deepEqual(read(value), { head, items: [], unknown: [ODD] }, JSON.stringify(value));
    assert.equal(readyOf(record({ ...ready('simple-1'), ownerDecisions: value }), { runId: 'simple-1', deliveryId: RUN }).error, undefined, JSON.stringify(value));
  }

  const at = ownerDecisions => ({ deliveryId: RUN, revision: 1, stages: [{ id: '1.0', members: ['simple-1'], after: [] }],
    members: [{ id: 'simple-1', stage: 0, merge: null, optionsDigest: DIGEST('1'), acceptance: null, ready: { ...ready('simple-1'), ownerDecisions } }] });
  const signed = value => { const l = at(value), payload = approvalPayload(l, 0, {}); return [{ kind: 'stage', revision: 1, stage: 0, payload, payloadDigest: digestOf(payload), origin: { kind: 'user' } }]; };
  const states = [undefined, { head, items: [], unknown: [] }, { head, items: ['a'], unknown: [] }, { head, items: ['b'], unknown: [] }, { head, items: ['a'], unknown: ['c'] }, 'x'];
  states.forEach((was, i) => {
    const approvals = signed(was);
    assert.deepEqual(approvals[0].payload.members[0].ownerDecisions, read(was) ?? undefined);
    assert.equal('ownerDecisions' in approvals[0].payload.members[0], was !== undefined);
    states.forEach((now, j) => assert.equal(currentApproval({ ...at(now), approvals }, 0) === approvals[0], i === j, JSON.stringify([was, now])));
  });
});

test('成员写凭据与交付读凭据对 items 每一行的判定一致：检查报出一行正常文字和一行纯空白，成员交出的凭据读得懂，批准卡列出那行原文', t => {
  const line = '骨架计数 12 → 14', written = r => ownerDecisions(r.head, [{ workflow: 'check', runId: 'r-1' }], () => ({ state: 'succeeded', commit: r.head, outputs: { ownerDecisions: JSON.stringify([line, ' ', '字'.repeat(200)]) } }));
  const head = sha('c'), given = written({ head });
  assert.deepEqual([given.items.length, given.unknown], [3, []], '成员那边照收');
  assert.deepEqual(ownerDecisionsOf({ head, ownerDecisions: given }), given);
  const { body } = toSign(t, { ui: decides(written) }).plain;
  assert.ok(body.startsWith(`### 留给你决定的改动（批准前请先看）\n${UI_AT}：检查报出 3 项\n  - 「${line}」\n`), body);
});

// 落盘的自动签署改成签给 options 里的凭据：不看这一项就会签下它的旧版留下的样子，签署内容与摘要对得上。
function signedBefore(t, options) {
  const made = toSign(t), { f, a, b } = made, all = { [a.runId]: options.coda ?? passed, [b.runId]: options.ui ?? passed };
  assert.equal(made.card(preauth()).route, 'auto');
  assert.equal(f.run('auto-approval', preauth()).outputs.route, 'merge');
  const l = f.ledger();
  for (const m of l.members) { m.ready = all[m.id](ready(m.id, { source: m.ready.source, project: m.ready.projectId, repo: m.ready.repo, number: m.ready.pr.number, head: m.ready.head })); f.files.runs[m.id] = record(m.ready); }
  const [approval] = l.approvals;
  Object.assign(approval, { payload: approvalPayload(l, 0, {}) });
  approval.payloadDigest = digestOf(approval.payload);
  for (const m of l.members) m.approvalDigest = approval.payloadDigest;
  writeFileSync(join(f.artifacts, 'deliver.json'), JSON.stringify(l));
  return made;
}

test('已落盘的自动签署：合并前重判，本阶段剩余成员里有项、说不清或旧凭据就一个都不合并，当作没签退回登记，不读 GitHub 检查；重新登记后出批准卡；用户批准的同样凭据照常合并', t => {
  for (const [why, options, reason] of [
    ['旧凭据', { coda: legacy }, `coda PR #1 说不清有没有留给你决定的改动（${OLD}）`],
    ['只有后一个成员有项', { ui: found(['甲']) }, 'ui PR #7 有 1 项留给你决定的改动'],
    ['说不清', { coda: found([], ['乙']) }, 'coda PR #1 说不清有没有留给你决定的改动（乙）'],
  ]) {
    const { f, a, b } = signedBefore(t, options), read = checkCalls(f).length;
    assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'collect', why);
    const l = f.ledger();
    assert.deepEqual([l.state, l.approvals, l.members.map(m => m.merge), merges(f), checkCalls(f).length - read], ['collecting', [], [null, null], 0, 0], why);
    assert.ok(f.run('context').outputs.text.includes(`${reason}。本阶段是按预授权自动签署的，这次签署作废：请重新登记剩余成员并签署。`), why);
    assert.equal(f.register(`${a.runId}\n${b.runId}`, checkedScope).route, 'sign', why);
    f.sign({});
    const again = f.run('sign-card', preauth()).outputs;
    assert.equal(again.route, 'approve', why);
    assert.ok(again.body.startsWith(`已预授权，但这次仍需你批准：${reason}。\n### 留给你决定的改动`), again.body);
    assert.equal(byUser(f), 'merge');
    assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks', why);
  }
});

// 自动签署、候选变了的那一仓：核对候选时宿主报绑定冲突，已走到「合并后流程失败」卡（重列也失败）。again 是下一次失败的实例。
const failure = (executionId, over = {}) => [{ ...BINDING[0], executionId, ...over }];
function conflicted(t) {
  const { f } = autoSigned(t, { hooks: { 'simple-1': [joiner('deploy', '部署')] } });
  f.run('merge', { RUN_ATTEMPT: '1' });
  assert.equal(f.run('hook-next').outputs.only, '[]');
  f.files.history['run-hook'] = failure('e2');
  const { route, body } = f.run('hook-error').outputs;
  assert.equal(route, 'rebind');
  return { f, body, hook: () => f.ledger().members[0].selected[0], again: (id, over) => { assert.equal(f.answer('hook-stuck', { choice: 'retry' }).route, 'next'); assert.equal(f.run('hook-next').outputs.route, 'run'); f.files.history['run-hook'] = failure(id, over); return f.run('hook-error').outputs; } };
}
const skip = (f, kind) => f.answer('hook-stuck', { choice: 'skip', note: '不管了', ...kind && { responder: { kind } } });

test('已确认绑定冲突、重列又失败：主 Agent 选「跳过」退回同一张卡，这一项不算跳过、这个仓不算完成；重跑后重列成功出用户的重签卡；用户本人写明原因才能跳过', t => {
  const { f, body, hook, again } = conflicted(t);
  assert.match(body, /候选已经变了，要等重列成功后由用户重新确认，主 Agent 不能跳过：环境修好后选「重跑这一项」；一直修不好就把这张卡交给用户/);
  assert.doesNotMatch(body, /不再运行就选「跳过」|或跳过/);
  for (const kind of ['agent', undefined]) {
    const { route, feedback } = skip(f, kind);
    assert.equal(route, 'stuck');
    assert.match(feedback, /^没有跳过：候选已经变了，要等重列成功后由用户重新确认/);
    assert.deepEqual([hook().state, f.ledger().members[0].status], ['failed', 'merged']);
  }
  // 重跑换成别的失败（没起子运行）：冲突还没有交用户确认，仍不能跳过。
  const other = again('e3', { error: '宿主暂不可用（service_unavailable）' });
  assert.equal(other.route, 'failed');
  assert.match(other.body, /service_unavailable[^]*主 Agent 不能跳过/);
  assert.equal(skip(f, 'agent').route, 'stuck');
  // 环境好了：重跑仍是冲突，重列成功，出用户的重签卡。
  assert.equal(again('e4').route, 'rebind');
  assert.equal(f.run('hook-failed', { LIST: JSON.stringify([on('publish', '发布')]), DIGEST: DIGEST('9') }).outputs.route, 'reapprove');
  assert.equal(f.ledger().state, 'hooks-approval');

  const user = conflicted(t);
  assert.equal(user.f.answer('hook-stuck', { choice: 'skip', note: '', responder: { kind: 'user' } }).feedback, '跳过必须在备注中写原因。');
  assert.equal(skip(user.f, 'user').route, 'next');
  assert.deepEqual([user.hook().state, user.hook().reason], ['skipped', '不管了']);
  assert.equal(user.f.run('hook-next').outputs.route, 'merge');
  assert.equal(user.f.ledger().members[0].status, 'done');
});

test('不是绑定冲突的失败，主 Agent 跳过照旧；冲突过的重跑后起了子运行才失败，说明候选已核对过没变，也恢复成普通失败', t => {
  const { f } = conflicted(t), called = [{ run: 'child-9', workflow: 'deploy', state: 'failed' }];
  f.answer('hook-stuck', { choice: 'retry' });
  f.run('hook-next');
  f.files.history['run-hook'] = failure('e3', { error: '调用的流程没有成功', called });
  const { route, body } = f.run('hook-error').outputs;
  assert.equal(route, 'failed');
  assert.match(body, /可以重跑这一项，或跳过（写明原因）；不会重新合并。\n主 Agent：看失败的子运行，修好环境后选「重跑这一项」；不再运行就选「跳过」，备注写原因。$/);
  assert.equal(skip(f, 'agent').route, 'next');
  assert.equal(f.run('hook-next').outputs.route, 'merge');

  const g = atNotify(t);
  g.files.history['run-hook'] = failure('e2', { error: '起不来' });
  assert.equal(g.run('hook-error').outputs.route, 'failed');
  assert.equal(skip(g, 'agent').route, 'next');
  assert.equal(g.ledger().members[0].selected[1].state, 'skipped');
});

const released = r => ({
  ...r, overrideReview: { head: r.head, kind: r.source === 'simple' ? 'simple' : 'overall' },
  reviewOverride: { by: 'agent', reason: '只影响已淘汰的目录', openFindings: [{ level: 'must', title: '脚本读不到旧布局' }] },
});

test('本人明确预授权带问题放行，才接受对应提交的简易或整体评审及主 Agent 的理由，签署和结果可追溯', t => {
  const { f, card } = toSign(t, { coda: released, ui: released });
  assert.equal(card(preauth()).route, 'approve');
  assert.equal(card(preauth({ choice: 'authorize-overrides', responder: { kind: 'agent' } })).route, 'approve');
  assert.equal(card({ ...extended, PREAUTH_OFFERED: 'false' }).route, 'approve');
  assert.equal(card({ ...extended, RUN_ATTEMPT: '2' }).route, 'auto', '原地续跑保留授权');
  assert.equal(card(extended).route, 'auto');
  assert.equal(f.run('auto-approval', extended).outputs.route, 'merge');
  const ledger = f.ledger(), [signed] = ledger.approvals;
  assert.equal(signed.origin.answer.choice, 'authorize-overrides');
  assert.equal(signed.payload.noProtectedChanges, true);
  assert.equal(currentApproval({ ...ledger, noProtectedChanges: false }, 0), null);
  assert.deepEqual(signed.payload.members.map(m => m.overrideReview.kind), ['simple', 'overall']);
  assert.ok(signed.payload.members.every(m => m.reviewOverride.reason === '只影响已淘汰的目录' && !m.reviewPass));
  for (const key of ['overrideReview', 'reviewOverride']) {
    const changed = structuredClone(ledger);
    delete changed.members[0].ready[key];
    assert.equal(currentApproval(changed, 0), null);
  }
  for (let i = 0; i < 2; ++i) {
    assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks');
    f.run('hook-next');
    f.run('hook-done', { RUNS: '[]' });
    f.run('hook-next');
  }
  const text = f.run('summary').outputs.text;
  assert.match(text, /预授权.*带问题放行/);
  assert.match(text, /脚本读不到旧布局/);
  assert.match(text, /只影响已淘汰的目录/);
});

test('允许带问题放行仍须有效评审、未决项和明确的本人决定项结论，不能用旧凭据、冲突的通过结论或不完整的记录代替', t => {
  for (const [why, change] of [
    ['未评审', () => ({ overrideReview: undefined, reviewOverride: undefined })],
    ['旧版成员或只有块放行', () => ({ overrideReview: undefined })],
    ['别的提交', () => ({ overrideReview: { head: sha('d'), kind: 'overall' } })],
    ['别的流程', r => ({ overrideReview: { head: r.head, kind: 'simple' } })],
    ['没有未决问题', r => ({ reviewOverride: { ...r.reviewOverride, openFindings: [] } })],
    ['没有必须修', r => ({ reviewOverride: { ...r.reviewOverride, openFindings: [{ level: 'nit', title: '小事' }] } })],
    ['评审结论冲突', r => ({ reviewPass: passed(r).reviewPass })],
    ['只有放行评审凭据却声称通过', r => ({ reviewPass: passed(r).reviewPass, reviewOverride: undefined })],
    ['需要本人决定', r => ({ ownerDecisions: { head: r.head, items: ['基线增加'], unknown: [] } })],
    ['说不清', r => ({ ownerDecisions: { head: r.head, items: [], unknown: ['未知'] } })],
    ['未报', () => ({ ownerDecisions: undefined })],
  ]) {
    const { f, card } = toSign(t, { ui: r => ({ ...released(r), ...change(released(r)) }) });
    assert.equal(card(extended).route, 'approve', why);
    assert.equal(f.run('auto-approval', extended).outputs.route, 'sign', why);
    assert.equal(f.ledger().approvals.length, 0, why);
  }
});

test('登记时既没排除本人批准事项也没报备类别，两档预授权都不签，重新登记不沿用先前核对', t => {
  const { f, a, b, card } = toSign(t);
  assert.equal(card(extended).route, 'auto');
  for (const options of [{}, { noProtectedChanges: false }, { noProtectedChanges: 'true' }]) {
    assert.equal(f.register(a.runId + '\n' + b.runId, options).route, 'sign');
    f.sign({});
    for (const auth of [preauth(), extended]) {
      assert.equal(card(auth).route, 'approve');
      assert.match(card(auth).body, /数据迁移、协议大版本、对外人的授权、更新通道等），也没有报备涉及哪些受保护类别/);
      assert.equal(f.run('auto-approval', auth).outputs.route, 'sign');
    }
    assert.equal(f.ledger().approvals.length, 0);
  }
});

test('放行与通过混合交付，签署前和合并前仍核实检查，续跑后沿用放行签署', t => {
  for (const when of ['签署前', '合并前', '续跑']) {
    const { a, f, card } = toSign(t, { coda: released });
    assert.equal(card(extended).route, 'auto');
    if (when === '签署前') f.files.prs[a.pr.url].checks = 'fail';
    const route = f.run('auto-approval', extended).outputs.route;
    if (when === '签署前') assert.equal(route, 'sign');
    else {
      assert.equal(route, 'merge');
      if (when === '合并前') f.files.prs[a.pr.url].checks = 'fail';
      assert.equal(f.run('merge', { RUN_ATTEMPT: when === '续跑' ? '2' : '1' }).outputs.route, when === '续跑' ? 'hooks' : 'collect');
    }
    assert.equal(merges(f), when === '续跑' ? 1 : 0);
  }
});

// —— 12. 开场预授权按类别放行受保护改动 ——
const SCOPE_NAMES = { constructionRules: '施工活路牌与约定文档', checkDecisions: '骨架与检查报出的本人决定项', dataMigration: '需求内数据迁移与存储变更', externalAuth: '需求内对外人授权与门禁裁决变更' };
const allowing = (...allowedScopes) => preauth({ values: { allowedScopes } });
const rescoped = (made, options, note = `${made.a.runId}\n${made.b.runId}`) => { assert.equal(made.f.register(note, options).route, 'sign'); made.f.sign({}); return made; };

test('报备的四类受保护改动分别要本人在预授权卡上勾选放行才自动签署；签署内容记下类别，交付结果写明放行范围', t => {
  const made = toSign(t), { f, card } = made, ids = Object.keys(SCOPE_NAMES);
  for (const id of ids) {
    rescoped(made, { [id]: true });
    assert.deepEqual([f.ledger().noProtectedChanges, f.ledger().protectedCategories], [false, [id]]);
    for (const env of [preauth(), allowing(...ids.filter(other => other !== id)), preauth({ values: { allowedScopes: id } })]) {
      const { route, body } = card(env);
      assert.equal(route, 'approve', id);
      assert.ok(body.startsWith(`已预授权，但这次仍需你批准：本波涉及开场预授权没有勾选放行的受保护范围：${SCOPE_NAMES[id]}。\n`), body);
      assert.ok(body.includes(`**登记时报备的受保护改动**：${SCOPE_NAMES[id]}\n`));
    }
    assert.equal(card(allowing(id)).route, 'auto', id);
  }
  // 勾选与 JSON 备注合并去重，按固定顺序记。
  rescoped(made, { externalAuth: true, constructionRules: true }, JSON.stringify({ stages: [{ members: [made.a.runId, made.b.runId] }], protected: ['dataMigration', 'externalAuth'] }));
  const all = ['constructionRules', 'dataMigration', 'externalAuth'];
  assert.deepEqual(f.ledger().protectedCategories, all);
  assert.equal(f.run('auto-approval', allowing(...ids)).outputs.route, 'merge');
  const ledger = f.ledger(), [{ payload }] = ledger.approvals;
  assert.deepEqual([payload.protectedCategories, 'noProtectedChanges' in payload], [all, false]);
  assert.ok(currentApproval(ledger, 0));
  assert.equal(currentApproval({ ...ledger, protectedCategories: ['dataMigration'] }, 0), null);
  assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks');
  assert.match(f.run('summary').outputs.text, /预授权后自动合并（第 1 轮的授权），按预授权放行的受保护范围：施工活路牌与约定文档、需求内数据迁移与存储变更、需求内对外人授权与门禁裁决变更$/);
});

test('协议大版本与更新通道固定须本人批准，预授权卡上放行了什么都不自动签署', t => {
  const made = toSign(t);
  for (const [id, name] of [['protocolMajor', '协议大版本升级'], ['updateChannel', '更新通道变更']]) {
    rescoped(made, { [id]: true, dataMigration: true });
    const env = allowing(...Object.keys(SCOPE_NAMES), id), { route, body } = made.card(env);
    assert.equal(route, 'approve');
    assert.ok(body.startsWith(`已预授权，但这次仍需你批准：本波涉及${name}，固定须本人批准。\n`), body);
    assert.equal(made.f.run('auto-approval', env).outputs.route, 'sign');
    assert.equal(made.f.ledger().approvals.length, 0);
  }
});

test('检查报出的本人决定项：只有勾选放行 checkDecisions 才自动签署并在结果里写明；说不清有没有的始终交本人', t => {
  const { f, card } = toSign(t, { ui: found(['骨架计数 12 → 14']) });
  assert.equal(card(allowing('constructionRules', 'dataMigration', 'externalAuth')).route, 'approve');
  assert.equal(card(allowing('checkDecisions')).route, 'auto');
  assert.equal(f.run('auto-approval', allowing('checkDecisions')).outputs.route, 'merge');
  assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks');
  assert.match(f.run('summary').outputs.text, /，按预授权放行的受保护范围：骨架与检查报出的本人决定项$/);

  const doubt = toSign(t, { ui: found(['甲'], ['乙']) }).card(allowing('checkDecisions'));
  assert.equal(doubt.route, 'approve');
  assert.ok(doubt.body.startsWith('已预授权，但这次仍需你批准：ui PR #7 说不清有没有留给你决定的改动（乙）。\n'), doubt.body);
});

test('报备写错就退回登记：排除与类别同时勾选互斥，protected 不是数组或有不认识的类别不收', t => {
  const { f, a, b } = toSign(t), before = f.ledger(), stages = [{ members: [a.runId, b.runId] }];
  for (const [note, options, reason] of [
    [`${a.runId}\n${b.runId}`, { noProtectedChanges: true, dataMigration: true }, /需求内数据迁移与存储变更）互斥/],
    [JSON.stringify({ stages, protected: ['updateChannel'] }), checkedScope, /更新通道变更）互斥/],
    [JSON.stringify({ stages, protected: ['other'] }), {}, /protected 须为数组，每项只能是 constructionRules/],
    ...[null, 'dataMigration', {}, false].map(value => [JSON.stringify({ stages, protected: value }), {}, /protected 须为数组/]),
  ]) {
    assert.equal(f.register(note, options).route, 'collect');
    assert.match(f.run('context').outputs.text, reason);
    assert.deepEqual(f.ledger(), before);
  }
});

// —— 13. 长程模式 ——
// 手动交付的长程模式：coda 停在 1 号 head，ui 没有改动。
const calm = unchanged('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }] });
const at = (head, ui = calm) => ({ ...snapshot(ui), members: [member('coda', { mapping: 'entry', head }), ui] });
function longRun(t) {
  const f = fixture(t);
  f.run('init', { TITLE: '跨仓需求', GOAL: '目标', CONTINUOUS: 'true' });
  f.discover(at(sha('a')));
  return f;
}
// 登记一波、按预授权签署、逐仓合并并做完合并后流程，返回最后的出口。
function wave(f, note, env = preauth()) {
  assert.equal(f.register(note, checkedScope).route, 'sign', f.run('context').outputs.text);
  f.sign({});
  assert.equal(f.run('sign-card', env).outputs.route, 'auto');
  assert.equal(f.run('auto-approval', env).outputs.route, 'merge');
  for (;;) {
    assert.equal(f.run('merge', env).outputs.route, 'hooks');
    let { route } = f.run('hook-next').outputs;
    while (route === 'run') { f.run('hook-done', { RUNS: '[]' }); ({ route } = f.run('hook-next').outputs); }
    if (route !== 'merge') return route;
  }
}
const uiReady = (id, over) => passed(ready(id, { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c'), ...over }));

test('长程模式：一波做完回到读取环境改动、可重放；下一波只改别的仓不被停在已合提交的仓拦住；同仓继续交新提交或独立分支的新 PR；全部做完选「完成长程交付」收尾', t => {
  const f = longRun(t), complete = () => f.answer('register', { choice: 'complete' }).route, context = () => f.run('context').outputs.text;
  assert.equal(complete(), 'collect');
  assert.match(context(), new RegExp(`不能完成长程交付：环境里还有待交付或被阻塞的改动：coda ${sha('a')}`));
  // 第 1 波：coda。
  const one = f.add(passed(ready('simple-1')));
  assert.equal(wave(f, one.runId), 'discover');
  assert.equal(f.ledger().state, 'collecting');
  const settled = f.ledger();
  assert.equal(f.run('hook-next').outputs.route, 'discover', '重放照原出口');
  assert.deepEqual(f.ledger(), settled);
  f.discover(at(sha('a')));
  assert.match(context(), /本波已全部合并.*「完成长程交付」/);
  assert.doesNotMatch(context(), /有改动，可交付/);
  // 第 2 波：只改 ui，coda 停在已合的提交上。
  const two = f.add(uiReady('develop-1'));
  assert.equal(wave(f, two.runId), 'discover');
  // 第 3 波：coda 快进到合并提交（假 gh 给的不是合法提交号，换成合法的），在独立分支又提一条 PR。
  const landed = f.ledger();
  landed.members[0].merge.oid = sha('6');
  writeFileSync(join(f.artifacts, 'deliver.json'), JSON.stringify(landed));
  f.discover(at(sha('6')));
  const three = f.add(passed(ready('develop-2', { source: 'develop', number: 2, head: sha('d') })));
  assert.equal(wave(f, three.runId), 'discover');
  // 第 4 波：coda 的工作树有了新提交，恢复为待交付。
  f.discover(at(sha('2')));
  assert.equal(complete(), 'collect');
  assert.match(context(), new RegExp(`环境里还有待交付或被阻塞的改动：coda ${sha('2')}`));
  const other = f.add(uiReady('develop-3', { number: 8, head: sha('e') }));
  assert.equal(f.register(other.runId, checkedScope).route, 'collect', '新提交没有登记');
  const four = f.add(passed(ready('simple-4', { number: 3, head: sha('2') })));
  assert.equal(wave(f, four.runId), 'discover');
  // 已合并的运行、已登记的 PR 都不能再登记。
  assert.equal(f.register(four.runId, checkedScope).route, 'collect');
  assert.match(context(), /simple-4 已合并/);
  const same = f.add(passed(ready('simple-5', { number: 3, head: sha('2') })));
  assert.equal(f.register(same.runId, checkedScope).route, 'collect');

  f.discover(at(sha('2')));
  assert.equal(complete(), 'done');
  const l = f.ledger();
  assert.deepEqual([l.state, l.members.map(m => m.id), l.stages.length], ['done', ['simple-1', 'develop-1', 'develop-2', 'simple-4'], 4]);
  const { text } = f.run('summary').outputs;
  for (const { pr } of [one, two, three, four]) assert.ok(text.includes(pr.url), pr.url);
  assert.equal(text.match(/预授权后自动合并/g).length, 4);
});

test('完成长程交付：不是长程模式、有没合并的成员、有阻塞的仓都退回登记写明；一波都没登记过按空交付结束', t => {
  const f = fixture(t), complete = f => f.answer('register', { choice: 'complete' }).route, context = f => f.run('context').outputs.text;
  f.discover(at(sha('a')));
  assert.equal(complete(f), 'collect');
  assert.match(context(f), /没有开长程模式/);

  const g = longRun(t), a = g.add(passed(ready('simple-1')));
  assert.equal(g.register(a.runId, checkedScope).route, 'sign');
  g.sign({});
  g.answer('approval', { choice: 'stop' }, { MODE: 'options' });
  assert.equal(complete(g), 'collect');
  assert.match(context(g), /还没合并或没收尾的成员：coda https:\/\/github\.com\/acme\/coda\/pull\/1；环境里还有待交付/);

  const h = longRun(t), clean = unchanged('coda', { mapping: 'entry' });
  h.discover({ ...snapshot(), members: [clean, member('ui', { projectId: 'p-ui', disposition: 'blocked', dirty: true, reasons: ['DIRTY'] })] });
  assert.equal(complete(h), 'collect');
  assert.match(context(h), /待交付或被阻塞的改动：ui（DIRTY）/);
  h.discover({ ...snapshot(), members: [clean] });
  assert.equal(complete(h), 'none');
  assert.equal(h.ledger().state, 'empty');
});

test('长程模式最后一个阶段等发布回执：核验完才算这一波做完，回到读取环境改动，重放照原出口；回收验收环境后也回到那里', t => {
  const f = longRun(t), up = f.add(passed(ready('simple-1')));
  const note = JSON.stringify({ stages: [{ members: [up.runId], after: [{ kind: 'npm-published', member: up.runId, package: '@acme/coda', version: '2.0.0' }] }] });
  assert.equal(wave(f, note), 'release');
  f.files.npm['@acme/coda@2.0.0 dist.integrity'] = 'sha512-real';
  f.files.npm['@acme/coda@2.0.0 time --json'] = JSON.stringify({ '2.0.0': '2026-07-01T00:00:00Z' });
  published(f, '503', 'github.com/acme/coda', f.ledger().members[0].merge.oid);
  const { stage } = f.run('release-ask').outputs, answer = () => f.answer('release', { choice: 'published', note: receipt(up.runId, 'sha512-real', '503', '@acme/coda') }, { STAGE: stage }).route;
  assert.equal(answer(), 'discover');
  assert.equal(answer(), 'discover');
  assert.equal(f.ledger().state, 'collecting');
  assert.equal(f.answer('register', { choice: 'complete' }).route, 'done');
});

test('手动登记的冻结环境：停在登记卡期间新增提交或弄脏工作树，选「完成长程交付」先重读的清单会把它退回；整理登记信息写明有没有冻结环境', t => {
  const f = longRun(t), complete = () => f.answer('register', { choice: 'complete' }).route;
  assert.equal(wave(f, f.add(passed(ready('simple-1'))).runId), 'discover');
  f.discover(at(sha('a')));
  assert.equal(f.run('context').outputs.hasEnvironment, 'true');
  // 流程在「完成长程交付」与登记之间重读一次（check-scope → refresh → refreshed）。
  const dirty = { ...at(sha('a')), members: [member('coda', { mapping: 'entry', head: sha('a'), dirty: true, disposition: 'blocked', reasons: ['DIRTY'] }), calm] };
  for (const [now, reason] of [[at(sha('2')), `coda ${sha('2')}`], [dirty, 'coda（DIRTY）']]) {
    f.discover(now);
    assert.equal(complete(), 'collect');
    assert.ok(f.run('context').outputs.text.includes(`环境里还有待交付或被阻塞的改动：${reason}`));
  }
  f.discover(at(sha('a')));
  assert.equal(complete(), 'done');

  const plain = plainFixture(t);
  plain.run('plain');
  assert.equal(plain.run('context').outputs.hasEnvironment, 'false');
});
