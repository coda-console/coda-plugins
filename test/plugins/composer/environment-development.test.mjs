import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, member, ready, snapshot, sha, NO_ENVIRONMENT } from './deliver-harness.mjs';

const clean = (name, overrides) => member(name, { disposition: 'unchanged', treeChanged: false, head: sha('f'), ...overrides });
const workspace = (...members) => ({ ...snapshot(), members: [clean('coda', { mapping: 'entry' }), ...members] });
const setup = (t, mode = 'simple', extra = {}) => {
  const f = fixture(t);
  f.run('init', { MODE: mode, TITLE: '桌宠', GOAL: '优化', EXPECTED: 'plugins', ...extra });
  return { ...f, context: () => f.run('context').outputs.text, scope: note => f.answer('register', { choice: 'scope', note }) };
};
const pr = (name, head, other) => ready('run-' + name, { project: 'p-' + name, repo: 'github.com/acme/' + name, head, ...other });

// 同一工作区的上一单：工作分支还在原提交，目标分支 squash 后又前进了一次。
function previousDelivery(f) {
  const cwd = join(f.root, 'plugins');
  mkdirSync(cwd);
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const commit = text => {
    writeFileSync(join(cwd, 'code'), text);
    git('add', 'code');
    git('commit', '-qm', text);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'work');
  const frozenCommit = commit('frozen'), head = commit('previous');
  const squash = git('commit-tree', 'HEAD^{tree}', '-p', frozenCommit, '-m', 'squashed');
  git('switch', '-qc', 'main', squash);
  git('update-ref', 'refs/remotes/origin/main', commit('later'));
  git('switch', '-q', 'work');
  f.files.workspace = { state: 'ready', path: f.root, project: { id: 'p-coda', name: 'coda' }, members: ['coda', 'plugins', 'backend'] };
  f.files.mergedPulls = {};
  f.files.comparisons = { [`repos/acme/plugins/compare/${squash}...refs%2Fheads%2Fmain?per_page=1`]: squash };
  return { old: member('plugins', { frozenCommit, head }), git, commit, squash };
}

test('上一单 plugins 已合入，下一单只交 backend，不需回退或重新登记 plugins', t => {
  const f = setup(t, 'simple', { EXPECTED: 'backend' }), { old, git } = previousDelivery(f);
  f.discover(workspace(old, clean('backend')));
  f.discover(workspace(old, member('backend')));
  f.scope('backend');
  const a = f.add(pr('backend', sha('1')));
  assert.equal(f.register(a.runId).route, 'sign', f.context());
  assert.deepEqual(f.ledger().members.map(m => m.id), ['run-backend']);
  assert.doesNotMatch(f.context(), /首次扫描已有改动或阻塞|plugins 尚未核对|git -C "plugins"/);
  assert.equal(git('rev-parse', 'HEAD'), old.head);
  assert.equal(git('status', '--porcelain'), '');
});

test('同一开工起点用于范围和空交付，重扫不重建起点，也不改冻结快照', t => {
  const f = setup(t), { old } = previousDelivery(f);
  f.discover(workspace(old));
  assert.match(f.context(), /开工前已合入且本次未改动：plugins/);
  f.files.comparisons = {};
  f.discover(workspace(old));
  assert.equal(f.calls().filter(([bin]) => bin === 'gh').length, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(f.artifacts, 'environment.json'))).snapshot, workspace(old));
  f.scope('plugins');
  assert.match(f.context(), /plugins 没有净改动/);
  assert.equal(f.answer('register', { choice: 'none' }).route, 'none');
});

test('监督开发可以在已合入的旧提交上派新需求，不要求把独立分支快进到工作树', t => {
  const f = setup(t, 'develop'), { old } = previousDelivery(f);
  f.discover(workspace(old));
  f.scope('plugins');
  assert.match(f.context(), /project="p-plugins", workflow="develop"/);
  const a = f.add(pr('plugins', sha('2'), { source: 'develop' }));
  assert.equal(f.register(a.runId).route, 'sign');
});

test('开工后另有新提交，必须重新核对并覆盖它，即使刚好撤回到工作区冻结时的内容', t => {
  const f = setup(t, 'simple', { EXPECTED: 'backend' }), { old, commit } = previousDelivery(f);
  f.discover(workspace(old, clean('backend')));
  const backend = f.add(pr('backend', sha('1')));
  const next = { ...old, head: commit('new') };
  f.discover(workspace(next, member('backend')));
  f.scope('backend');
  assert.equal(f.register(backend.runId).route, 'collect');
  assert.ok(f.context().includes('plugins ' + next.head));
  const reverted = { ...old, head: commit('frozen'), treeChanged: false, disposition: 'no-net-change' };
  f.discover(workspace(reverted, member('backend')));
  assert.equal(f.register(backend.runId).route, 'collect');
  f.scope('backend plugins');
  const plugins = f.add(pr('plugins', reverted.head));
  assert.equal(f.register(backend.runId + '\n' + plugins.runId).route, 'sign');
});

test('阻塞、改映射、换分支均不能沿用旧提交的核实结果', t => {
  const f = setup(t), { old } = previousDelivery(f);
  f.discover(workspace(old));
  for (const change of [
    { dirty: true, reasons: ['DIRTY'], disposition: 'blocked' },
    { branch: 'other', reasons: ['WRONG_BRANCH'], disposition: 'blocked' },
    { mapping: 'missing', projectId: null, candidates: [], reasons: ['NO_PROJECT'], disposition: 'blocked' },
    { projectId: 'new-id', candidates: [{ id: 'new-id', name: 'plugins' }] },
    { baseRef: 'release' },
    {},
  ]) {
    f.discover(workspace({ ...old, ...change }));
    assert.equal(f.answer('register', { choice: 'none' }).route, 'collect');
    assert.doesNotMatch(f.context(), /开工前已合入且本次未改动/);
  }
});

test('只有本地同树证据、远端无法确认时，保持原有登记要求，后续重扫不吞改动', t => {
  const f = setup(t), { old } = previousDelivery(f);
  const proof = f.files.comparisons;
  f.files.comparisons = { [Object.keys(proof)[0]]: old.frozenCommit };
  f.discover(workspace(old));
  assert.match(f.context(), /首次扫描已有改动或阻塞：plugins/);
  f.files.comparisons = proof;
  f.discover(workspace(old));
  assert.equal(f.answer('register', { choice: 'none' }).route, 'collect');
  f.scope('plugins');
  assert.ok(f.context().includes('handoffHead: "' + old.head + '"'));
});

test('同步非默认目标分支后留下的本地合并提交，和分叉点同树即可核实', t => {
  const f = setup(t), { old, git, squash } = previousDelivery(f);
  const head = git('commit-tree', 'HEAD^{tree}', '-p', old.head, '-p', squash, '-m', 'sync');
  git('merge', '--ff-only', '-q', head);
  git('update-ref', 'refs/remotes/origin/release/test', squash);
  f.files.comparisons = { [`repos/acme/plugins/compare/${squash}...refs%2Fheads%2Frelease%2Ftest?per_page=1`]: squash };
  f.discover(workspace({ ...old, head, baseRef: 'release/test' }));
  assert.equal(f.answer('register', { choice: 'none' }).route, 'none');
});

test('开工前有意把文件改成分叉前旧版本，即使曾在目标分支出现也不自动排除', t => {
  const f = setup(t), { old, git, commit } = previousDelivery(f);
  git('switch', '-q', 'main');
  git('branch', '-f', 'work', 'main');
  git('switch', '-q', 'work');
  f.discover(workspace({ ...old, head: commit('previous') }));
  assert.equal(f.answer('register', { choice: 'none' }).route, 'collect');
  assert.match(f.context(), /首次扫描已有改动或阻塞：plugins/);
});

for (const exact of [true, false]) test(`主干并行改动使 squash 的树不同，${exact ? '已合并 PR 的最终提交可排除' : '中间提交和其他目标分支不能排除'}`, t => {
  const f = setup(t), { old, git } = previousDelivery(f);
  const commit = git('rev-parse', 'main');
  git('update-ref', 'refs/remotes/origin/main', old.frozenCommit);
  const pull = { head: old.head, base: 'main', repo: 'acme/plugins', commit };
  f.files.mergedPulls[`repos/acme/plugins/commits/${old.head}/pulls`] = exact ? [pull] :
    [{ ...pull, head: sha('3') }, { ...pull, base: 'release' }, { ...pull, repo: 'acme/other' }];
  f.files.comparisons = { [`repos/acme/plugins/compare/${commit}...refs%2Fheads%2Fmain?per_page=1`]: commit };
  f.discover(workspace(old));
  assert.equal(f.answer('register', { choice: 'none' }).route, exact ? 'none' : 'collect');
});

test('桌宠只交到插件仓，新增客户端须核对并在同一张批准卡列出', t => {
  const f = setup(t);
  f.discover(workspace(clean('plugins'), clean('client')));
  assert.match(f.context(), /简易开发/);
  f.discover(workspace(member('plugins'), clean('client')));
  assert.doesNotMatch(f.context(), /git -C/);
  f.scope('plugins');
  assert.match(f.context(), /workflow_run\(project="p-plugins"/);
  assert.doesNotMatch(f.context(), /project="p-coda"/);
  const a = f.add(pr('plugins', sha('1'))), b = f.add(pr('client', sha('2')));
  f.discover(workspace(member('plugins'), member('client', { head: sha('2') })));
  assert.equal(f.register(a.runId).route, 'collect');
  assert.match(f.context(), /没有登记进任何阶段/);
  const ids = [a.runId,b.runId].join('\n');
  assert.equal(f.register(ids).route, 'collect');
  assert.match(f.context(), /未核对/);
  f.scope('plugins client');
  assert.equal(f.register(ids).route, 'sign');
  assert.match(f.sign({}).body, /预计目录：plugins。实际交付：plugins、client。 新增：client/);
});

test('简易开发只交接已核对的准确提交，入口仓也能单独交付', t => {
  const f = setup(t);
  f.discover(snapshot());
  f.scope('coda');
  const a = f.add(ready('simple-1'));
  f.discover({ ...snapshot(), members: [member('coda', { mapping: 'entry', head: sha('2') })] });
  assert.equal(f.register(a.runId).route, 'collect');
  f.discover(snapshot());
  assert.equal(f.register(a.runId).route, 'sign');
  assert.match(f.sign({}).body, /实际交付：coda/);
});

test('监督开发按冻结映射派块，成员必须沿用选定执行者', t => {
  const executor = { agent: 'agent1', model: 'chosen' };
  const f = setup(t,'develop',{ EXECUTOR: JSON.stringify(executor) });
  f.discover(workspace(clean('plugins')));
  f.scope('plugins');
  assert.match(f.context(), /project="p-plugins", workflow="develop".*"executor":\{"agent":"agent1","model":"chosen"/);
  const a = f.add(pr('plugins', sha('1'), { source: 'develop' }));
  assert.equal(f.register(a.runId).route,'collect');
  assert.match(f.context(), /executor 与开工选择不符/);
  f.files.runs[a.runId].spec.inputs.executor = executor;
  assert.equal(f.register(a.runId).route,'sign');
});

test('环境缺失不降级，脏目录不交接，未确认的预存改动不产生推送指引', t => {
  const f = setup(t);
  f.files.history.discover = NO_ENVIRONMENT;
  f.run('plain');
  assert.equal(f.answer('register',{ choice:'none' }).route,'collect');
  f.discover(workspace(member('plugins',{ dirty:true, disposition:'blocked',reasons:['DIRTY'] }),member('other')));
  f.scope('plugins');
  assert.match(f.context(),/首次扫描已有改动或阻塞：plugins、other/);
  assert.match(f.context(),/无法交接/);
  assert.doesNotMatch(f.context(),/git -C/);
});

test('插件仓单独交付无需入口改动，评审者与非默认目标分支均跟随开工', t => {
  const reviewer = { agent: 'review', model: 'chosen' };
  const f = setup(t, 'simple', { REVIEWER: JSON.stringify(reviewer) });
  f.discover(workspace(member('plugins', { baseRef: 'release' })));
  f.scope('plugins');
  assert.match(f.context(), /base: "release", reviewer: .*chosen/);
  const a = f.add(pr('plugins', sha('1')));
  assert.equal(f.register(a.runId).route, 'collect');
  assert.match(f.context(), /目标分支应为 release/);
  f.add({ ...a, base: 'release' });
  f.files.runs[a.runId].spec.inputs.reviewer = reviewer;
  assert.equal(f.register(a.runId).route, 'sign');
  assert.match(f.sign({}).body, /实际交付：plugins。/);
});

test('长程环境开发：每波清空已核对的范围；停在已合提交的仓不待交付、能派新的独立分支；工作树的新提交恢复待交付', t => {
  const f = setup(t, 'develop', { CONTINUOUS: 'true' }), oid = sha('6');
  const deliver = id => {
    assert.equal(f.register(id).route, 'sign', f.context());
    f.sign({});
    assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
    assert.equal(f.run('merge').outputs.route, 'hooks');
    assert.equal(f.run('hook-next').outputs.route, 'discover');
    assert.deepEqual(f.ledger().development.scope, []);
  };
  f.discover(workspace(member('plugins'), clean('backend')));
  f.scope('plugins');
  deliver(f.add(pr('plugins', sha('1'))).runId);

  // 只改 backend：plugins 停在已合的提交上。
  f.discover(workspace(member('plugins'), clean('backend')));
  assert.match(f.context(), /本交付已合并且没有新改动：plugins/);
  assert.doesNotMatch(f.context(), /开工前已合入|plugins 尚未核对/);
  const backend = f.add(pr('backend', sha('3'), { source: 'develop' }));
  assert.equal(f.register(backend.runId).route, 'collect', '新一波先核对范围');
  f.scope('backend');
  deliver(backend.runId);

  // plugins 快进到合并提交（假 gh 给的不是合法提交号，换成合法的），在独立分支提第二条 PR。
  const l = f.ledger();
  l.members[0].merge.oid = oid;
  writeFileSync(join(f.artifacts, 'deliver.json'), JSON.stringify(l));
  f.discover(workspace(member('plugins', { head: oid }), clean('backend')));
  f.scope('plugins');
  assert.match(f.context(), /project="p-plugins", workflow="develop"/);
  deliver(f.add({ ...pr('plugins', sha('4'), { source: 'develop', number: 2 }), runId: 'run-plugins-2' }).runId);

  // 工作树又有新提交：恢复待交付，按 simple 精确交接。
  f.discover(workspace(member('plugins', { head: sha('5') }), clean('backend')));
  assert.equal(f.answer('register', { choice: 'complete' }).route, 'collect');
  f.scope('plugins');
  assert.ok(f.context().includes(`handoffHead: "${sha('5')}"`));
});

test('从干净起点开工：第 2 波把内容撤回到冻结时的样子，合入前仍待交付并拦住收尾，合入后才算已合并', t => {
  const f = setup(t, 'simple', { CONTINUOUS: 'true' }), complete = () => f.answer('register', { choice: 'complete' }).route;
  const deliver = ready => {
    f.scope('plugins');
    assert.equal(f.register(f.add(ready).runId).route, 'sign', f.context());
    f.sign({});
    assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
    assert.equal(f.run('merge').outputs.route, 'hooks');
    assert.equal(f.run('hook-next').outputs.route, 'discover');
  };
  f.discover(workspace(clean('plugins')));
  f.discover(workspace(member('plugins')));
  deliver(pr('plugins', sha('1')));

  const reverted = member('plugins', { head: sha('2'), treeChanged: false, disposition: 'no-net-change' });
  f.discover(workspace(reverted));
  assert.equal(complete(), 'collect');
  assert.ok(f.context().includes(`环境里还有待交付或被阻塞的改动：plugins ${sha('2')}`));
  deliver({ ...pr('plugins', sha('2'), { number: 2 }), runId: 'run-plugins-2' });
  // 撤回后又退回第 1 波的提交，相对最新合并的内容也有改动。
  f.discover(workspace(member('plugins')));
  assert.equal(complete(), 'collect');
  f.discover(workspace(reverted));
  assert.match(f.context(), /本交付已合并且没有新改动：plugins/);
  assert.equal(complete(), 'done');
});

for (const mode of ['develop', '']) for (const via of ['C', 'H1']) test(`${mode ? '监督开发' : '手动交付'}：冻结工作树停在原有的同树提交 C，独立分支合并后不算待交付；从 ${via} 再提交撤回才算`, t => {
  const C = sha('c'), H1 = sha('1'), H2 = sha('2'), M1 = sha('6');
  const f = setup(t, mode, { CONTINUOUS: 'true' }), ledgerPath = join(f.artifacts, 'deliver.json');
  const at = (head, over = { treeChanged: false, disposition: 'no-net-change' }) => f.discover(workspace(member('plugins', { head, ...over }), clean('backend')));
  const complete = () => f.answer('register', { choice: 'complete' }).route;
  const pending = head => {
    assert.equal(complete(), 'collect');
    assert.ok(f.context().includes(`环境里还有待交付或被阻塞的改动：plugins ${head}`));
  };
  const deliver = (name, head) => {
    if (mode) f.scope(name);
    assert.equal(f.register(f.add(pr(name, head, { source: 'develop' })).runId).route, 'sign', f.context());
    f.sign({});
    assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
    assert.equal(f.run('merge').outputs.route, 'hooks');
    assert.equal(f.run('hook-next').outputs.route, 'discover');
  };
  at(C);
  deliver('plugins', H1);
  assert.equal(f.ledger().members[0].merge.worktreeHead, C);

  // 工作树没动过：不挡只交 backend 的第 2 波，也不挡收尾。
  at(C);
  assert.match(f.context(), /没有净改动，不交付\n- plugins/);
  deliver('backend', sha('3'));
  at(C);
  const ledger = f.ledger();
  assert.equal(complete(), 'done');
  // 假 gh 给的不是合法提交号，换成合法的，回到收尾前继续。
  ledger.members[0].merge.oid = M1;
  writeFileSync(ledgerPath, JSON.stringify(ledger));

  if (via === 'H1') {
    at(H1, {});
    assert.match(f.context(), mode ? /本交付已合并且没有新改动：plugins/ : /冻结环境里没有待交付的改动/);
  }
  at(H2);
  pending(H2);
  // 离开过 C 再切回来，相对已合并的内容是撤回。
  at(C);
  pending(C);
  at(M1);
  assert.equal(complete(), 'done');
});
