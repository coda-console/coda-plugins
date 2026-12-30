// 需求交付对着按目录开的多仓会话（环境改动清单 v1）：成员按目录与项目认，没有仓实例；台账按 checkoutId 续读，动作都按项目传参。
// deliver.mjs 真跑（夹具在 deliver-harness.mjs）；工作区会话（v2）的在 deliver-workspace.test.mjs。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { environmentChangesProblem } from '@coda-console/protocol/workflow';
import { boardOf, movedWorkspace, obstacles, placeOf, readSnapshot, sameMount, sameRepository, shortMount } from '../../../plugins/composer/scripts/delivery-baseline.mjs';
import { ambiguous, fixture, joiner, legacy, legacyEntry, legacySnapshot, legacyStill, missing, NO_ENVIRONMENT, ready, sha, snapshot } from './deliver-harness.mjs';

const pr = (name, head = sha('1'), over = {}) => ready(`run-${name}`, { project: `p-${name}`, repo: `github.com/acme/${name}`, head, ...over });
const develop = (t, mode = 'simple', expected = 'api') => { const f = fixture(t); f.run('init', { MODE: mode, TITLE: '接口', GOAL: '优化', EXPECTED: expected }); return f; };
const context = f => f.run('context').outputs.text;
const scope = (f, note) => f.answer('register', { choice: 'scope', note });
const target = ({ route, instance, project, commit }) => ({ route, instance, project, commit });
const approve = (f, options = {}) => assert.equal(f.answer('approval', { choice: 'approve', options }, { MODE: 'options' }).route, 'merge');

// 目录会话里的真 git 工作树：冻结提交、一个已 squash 进目标分支的提交。
function tree(f, mount = 'api') {
  const root = join(f.root, 'checkout'), path = join(root, mount);
  mkdirSync(path, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = (...args) => execFileSync('git', args, { cwd: path, env, encoding: 'utf8' }).trim();
  const commit = text => { writeFileSync(join(path, 'code'), text); git('add', 'code'); git('commit', '-qm', text); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'work');
  const frozenCommit = commit('frozen'), head = commit('previous'), squash = git('commit-tree', 'HEAD^{tree}', '-p', frozenCommit, '-m', 'squashed');
  git('update-ref', 'refs/remotes/origin/main', squash);
  Object.assign(f.files, { workspace: { state: 'ready', path: root, project: { id: 'p-coda', name: 'coda' }, members: ['self', 'api'] }, mergedPulls: {},
    comparisons: { [`repos/acme/api/compare/${squash}...refs%2Fheads%2Fmain?per_page=1`]: squash } });
  return { path: realpathSync(path), git, commit, value: legacy('api', { frozenCommit, head }) };
}

test('v1 清单用 v1 的校验器，原样给回、版本不改；换成盘面时资格放进 delivery，不编仓实例', async () => {
  const value = legacySnapshot(legacy('api'), legacyStill('docs', ambiguous));
  assert.deepEqual([environmentChangesProblem(value), await readSnapshot(JSON.stringify(value))], [null, { snapshot: value }]);
  const [, api, docs] = boardOf(value);
  assert.deepEqual([api.delivery, api.mapping, 'instanceId' in api], [{ state: 'ready', reasons: [] }, 'unique', false]);
  assert.deepEqual([docs.delivery, docs.candidates.length, obstacles(docs)], [{ state: 'unchanged', reasons: ['AMBIGUOUS_PROJECT'] }, 2, ['AMBIGUOUS_PROJECT']]);
  assert.deepEqual([shortMount(boardOf(value), boardOf(value)[0]), shortMount(boardOf(value), docs)], ['coda', 'docs']);
  // 本地入口没有远端：推不出去。
  assert.deepEqual(obstacles({ projectId: 'p', repo: 'local-project:p', delivery: { reasons: [] } }), ['NO_REMOTE']);
  for (const bad of [legacySnapshot(legacy('api', { dirty: true })), legacySnapshot(legacy('api', { ...missing, disposition: 'ready' })), { ...legacySnapshot(), members: [legacy('api')] }, { ...legacySnapshot(), checkoutId: '' }])
    assert.match((await readSnapshot(JSON.stringify(bad))).error, /环境改动清单不合规范/);
});

test('认成员：没有仓实例的绝不因为两个都没有就算同一个；v1 按目录与项目，v2 只认仓实例，两种不互认；旧台账没记目录的凭项目', () => {
  const m = (mount, projectId, instanceId) => ({ mount, projectId, ...instanceId && { instanceId } });
  assert.deepEqual([sameMount(m('a', null), m('b', null)), sameMount({}, {}), sameMount(m('a', 'p'), m('a', 'p')), sameMount(m('a', 'p', 'i-1'), m('a', 'p')), sameMount(m('a', 'p', 'i-1'), m('b', 'q', 'i-1'))], [false, false, true, false, true]);
  assert.deepEqual([sameRepository(m('a', null), m('b', null)), sameRepository(m('a', null), m('a', null)), sameRepository(m('a', 'p'), m('b', 'p')), sameRepository(m('a', 'p'), m('a', 'q')), sameRepository(m('a', 'p'), { mount: 'a', instanceId: null, ready: { projectId: 'p' } })], [false, false, false, false, true]);
  assert.deepEqual([sameRepository(m('a', 'p'), { ready: { projectId: 'p' } }), sameRepository(m('a', null), { ready: { projectId: 'p' } }), sameRepository(m('a', 'p', 'i-1'), m('a', 'p', 'i-2'))], [true, false, false]);
  assert.deepEqual([placeOf(null), placeOf({ workspaceId: 'w' }), placeOf({ checkoutId: 'c', workspaceId: 'w', environmentId: 'e' })], ['', '', '']);
  assert.equal(movedWorkspace(legacySnapshot(), legacySnapshot()), '');
  assert.match(movedWorkspace(legacySnapshot(), snapshot()), /台账来自目录会话的工作树 checkout-1，现在是工作区 workspace-1（环境 environment-1）/);
});

test('全程：首次扫描、核对范围、登记、签署、合并、同步与合并后流程，动作都只带项目；合并后重扫不再待交付，又有新提交才恢复', t => {
  const f = develop(t, 'simple', 'api web');
  f.discover(legacySnapshot(legacyStill('api'), legacyStill('web')));
  const board = legacySnapshot(legacy('api'), legacy('web', { head: sha('2') }));
  f.discover(board);
  assert.deepEqual([f.ledger().checkoutId, f.ledger().entryProjectId, f.ledger().workspaceId], ['checkout-1', 'p-coda', null]);
  assert.match(context(f), /^目录会话的工作树 checkout-1，入口项目 p-coda。目录名都是相对工作树根的路径。/);
  assert.doesNotMatch(context(f), /undefined|仓之间没有主次/);
  scope(f, 'api');
  const [a, b] = [f.add(pr('api')), f.add(pr('web', sha('2')))];
  assert.equal(f.register(a.runId).route, 'collect');
  assert.match(context(f), /有改动的仓没有登记进任何阶段.*web 2+/, '一个仓登记了不算另一个也登记了');
  assert.equal(f.register(`${a.runId}\n${b.runId}`).route, 'collect');
  scope(f, 'api web');
  assert.match(context(f), /git -C "api" push .*\n.*workflow_run\(project="p-api", workflow="simple"/);
  assert.equal(f.register(`${a.runId}\n${b.runId}`).route, 'sign', context(f));
  assert.deepEqual(f.ledger().members.map(({ instanceId, mount, name }) => [instanceId, mount, name]), [[null, 'api', 'api'], [null, 'web', 'web']]);
  // sign 逐个核对 hook-joiners 只带项目。
  assert.match(f.sign({ 'run-api': [joiner('build', '构建')] }).body, /（api，项目 p-api，api）/);
  approve(f, { o_0_0: true });
  assert.deepEqual(f.ledger().approvals[0].payload.members.map(({ projectId, mount, instanceId }) => [projectId, mount, instanceId]), [['p-api', 'api', undefined], ['p-web', 'web', undefined]]);
  assert.equal(f.run('merge').outputs.route, 'hooks');
  const [{ merge }] = f.ledger().members;
  assert.equal(merge.worktreeHead, sha('1'));
  f.answerSync(null);
  assert.deepEqual(target(f.run('hook-next').outputs), { route: 'sync', instance: '', project: 'p-api', commit: merge.oid });
  f.run('sync-done', { MEMBER: 'run-api', RESULT: 'updated' });
  assert.deepEqual(target(f.run('hook-next').outputs), { route: 'run', instance: '', project: 'p-api', commit: merge.oid });
  f.files.history['run-hook'] = [{ executionId: 'e1', state: 'failed', error: '项目流程坏了', called: [] }];
  assert.match(f.run('hook-error').outputs.body, /项目流程坏了/);

  f.discover(board);
  assert.match(context(f), /本交付已合并且没有新改动：api。/);
  assert.match(context(f), /当前有净改动：web。/);
  f.discover(legacySnapshot(legacy('api', { head: sha('5') }), legacy('web', { head: sha('2') })));
  assert.match(context(f), /当前有净改动：api、web。/);
});

test('项目对不上或有歧义：有改动就挡住登记与结束，候选交用户定；没改动的只是不能交接，几个对不上的各算各的', t => {
  const f = develop(t, 'develop'), a = f.add(pr('api'));
  f.discover(legacySnapshot(legacy('api'), legacy('docs', { ...ambiguous, disposition: 'blocked' }), legacy('site', { ...missing, disposition: 'blocked' })));
  assert.match(context(f), /- docs（.*）：AMBIGUOUS_PROJECT（对得上不止一个项目）。候选项目：甲（p-x）、乙（p-y），请交用户确定\n- site（.*）：NO_PROJECT（没有登记成项目）/);
  scope(f, 'docs');
  assert.match(context(f), /docs 无法交接（AMBIGUOUS_PROJECT.*甲（p-x）/);
  scope(f, 'site');
  assert.match(context(f), /site 无法交接（NO_PROJECT/);
  assert.equal(f.answer('register', { choice: 'none' }).route, 'collect');
  const g = fixture(t);
  g.discover(legacySnapshot(legacy('api'), legacy('docs', { ...ambiguous, disposition: 'blocked' }), legacy('site', { ...missing, disposition: 'blocked' })));
  g.add(pr('api'));
  assert.equal(g.register(a.runId).route, 'collect');
  assert.match(context(g), /环境里还有被阻塞的仓：docs（AMBIGUOUS_PROJECT）、site（NO_PROJECT）/);
  // 候选里的一个也不能替用户选。
  g.discover(legacySnapshot(legacy('api'), legacyStill('docs', ambiguous), legacyStill('site', missing)));
  const x = g.add(ready('run-x', { project: 'p-x', repo: 'github.com/acme/docs', number: 2 }));
  assert.equal(g.register(`${a.runId}\n${x.runId}`).route, 'collect');
  assert.match(context(g), /项目 p-x 不在这个工作区的仓里/);
  assert.equal(g.register(a.runId).route, 'sign', context(g));
});

test('脏工作树、没有或读不到的工作树、异树照旧阻断', t => {
  const gone = { worktree: 'absent', branch: null, head: null, dirty: null, descendsFromFrozen: null, treeChanged: null, disposition: 'blocked' };
  for (const [over, why] of [[{ dirty: true, disposition: 'blocked', reasons: ['DIRTY'] }, 'DIRTY'], [{ ...gone, reasons: ['TREE_ABSENT'] }, 'TREE_ABSENT'], [{ ...gone, worktree: 'unreadable', reasons: ['READ_FAILED'] }, 'READ_FAILED'], [{ ...gone, worktree: 'foreign', reasons: ['FOREIGN_TREE'] }, 'FOREIGN_TREE']]) {
    const f = fixture(t);
    f.discover(legacySnapshot(legacy('api'), legacy('web', over)));
    assert.equal(f.register(f.add(pr('api')).runId).route, 'collect');
    assert.match(context(f), new RegExp(`被阻塞的仓：web（${why}）`));
  }
});

test('台账按 checkoutId 续读：同一个接着用，换了工作树、换成工作区的清单都停下，不改台账', t => {
  const f = fixture(t), path = join(f.artifacts, 'deliver.json');
  f.discover(legacySnapshot(legacy('api')));
  f.discover(legacySnapshot(legacy('api')));
  const before = readFileSync(path, 'utf8');
  for (const [value, why] of [[{ ...legacySnapshot(legacy('api')), checkoutId: 'checkout-2' }, /现在是目录会话的工作树 checkout-2/], [snapshot(), /台账来自目录会话的工作树 checkout-1，现在是工作区 workspace-1/]]) {
    assert.match(f.run('environment', { SNAPSHOT: JSON.stringify(value) }, 1).stderr, why);
    assert.equal(readFileSync(path, 'utf8'), before);
  }
  // 读到过一次之后，宿主再说没有冻结的环境也不降级。
  f.files.history.discover = NO_ENVIRONMENT;
  f.run('plain');
  assert.match(context(f), /读取环境改动失败，不能登记/);
  assert.equal(f.answer('register', { choice: 'none' }).route, 'collect');
});

test('16.x 留下的台账（成员没记目录与仓实例）接着用：已合并的按项目认，不当成待交付', t => {
  const f = fixture(t), path = join(f.artifacts, 'deliver.json'), board = legacySnapshot(legacy('api'), legacy('web', { head: sha('2') }));
  f.discover(board);
  const [a, b] = [f.add(pr('api')), f.add(pr('web', sha('2')))];
  assert.equal(f.register(`${a.runId}\n${b.runId}`).route, 'sign', context(f));
  f.sign({});
  approve(f);
  assert.equal(f.run('merge').outputs.route, 'hooks');
  const { workspaceId, environmentId, ownProjectId, ...old } = f.ledger();
  writeFileSync(path, JSON.stringify({ ...old, members: old.members.map(({ instanceId, mount, ...rest }) => rest) }));
  f.discover(board);
  assert.match(context(f), /有改动，可交付[\s\S]*- web（/);
  assert.doesNotMatch(context(f), /- api（github/);
  assert.deepEqual(target(f.run('hook-next').outputs), { route: 'merge', instance: undefined, project: undefined, commit: undefined });
});

test('同一个项目放在两个目录：按目录分别核对，一份登记了不算另一份也登记了', t => {
  const f = fixture(t), twin = (mount, head) => legacy(mount, { project: 'p-api', repo: 'github.com/acme/api', head });
  f.discover(legacySnapshot(twin('api', sha('1')), twin('api-next', sha('2'))));
  assert.equal(f.register(f.add(pr('api')).runId).route, 'collect');
  assert.match(context(f), /有改动的仓没有登记进任何阶段.*：api-next 2+/);
});

test('停在已合入提交上的工作树：宿主证明了归属就排除，推送指引写绝对路径', t => {
  const f = develop(t), { value } = tree(f);
  f.discover(legacySnapshot(value));
  assert.match(context(f), /开工前已合入且本次未改动：api/);
  assert.deepEqual(JSON.parse(readFileSync(join(f.artifacts, 'environment.json'))).snapshot, legacySnapshot(value), '落盘的是原始清单');
  assert.equal(f.answer('register', { choice: 'none' }).route, 'none');

  const g = develop(t), fresh = tree(g), head = fresh.commit('new work');
  g.discover(legacySnapshot({ ...fresh.value, head }));
  scope(g, 'api');
  assert.ok(context(g).includes(`1. 推送：git -C "${fresh.path}" push --force-with-lease=`), context(g));
});

// 每一项都只改一处，别的都照能证明的来。
const UNPROVEN = {
  '问不到会话的工作树': f => { f.files.workspace = null; return /会话的多仓工作树还没就绪或已不在（状态不明）/; },
  '工作树已不在': f => { Object.assign(f.files.workspace, { state: 'gone', path: null }); return /已不在（gone）/; },
  '不是多仓的工作树': f => { delete f.files.workspace.members; return /会话的多仓工作树还没就绪/; },
  '入口项目不同': f => { f.files.workspace.project.id = 'p-other'; return /会话的项目是 p-other，与清单的入口项目 p-coda 不同/; },
  '这次运行不属于会话': f => { f.env.CODA_THREAD_ID = ''; return /这次运行不属于会话/; },
  '宿主没有列出这个目录': f => { f.files.workspace.members = ['self']; },
  '工作树是软链接': (f, { path }) => { const real = join(f.root, 'real'); renameSync(path, real); symlinkSync(real, path); },
  '停在别的分支': (f, { git }) => { git('switch', '-qc', 'other'); },
  '停在别的提交': (f, { commit }) => { commit('later'); },
};
for (const [name, change] of Object.entries(UNPROVEN)) test(`目录会话里已合入的提交证明不了归属，按待交付：${name}`, t => {
  const f = develop(t), made = tree(f), why = change(f, made);
  f.discover(legacySnapshot(made.value));
  assert.match(context(f), /首次扫描已有改动或阻塞：api/);
  if (why) assert.match(context(f), why); else assert.doesNotMatch(context(f), /首次扫描没能在本机核对/);
  assert.equal(f.answer('register', { choice: 'none' }).route, 'collect');
  assert.equal(f.calls().filter(([bin]) => bin === 'gh').length, 0, '归属没证明就不去问 GitHub');
});

test('入口仓可以单独交付，监督开发按项目派块', t => {
  const f = develop(t, 'simple', 'self');
  f.discover(legacySnapshot(legacyEntry({ head: sha('a'), treeChanged: true, disposition: 'ready' })));
  scope(f, 'self');
  assert.equal(f.register(f.add(ready('run-coda')).runId).route, 'sign', context(f));
  assert.equal(f.ledger().members[0].name, 'coda', '入口的目录名恒是 self，卡上写项目名');
  const g = develop(t, 'develop');
  g.discover(legacySnapshot(legacyStill('api')));
  scope(g, 'api');
  assert.match(context(g), /- api：workflow_run\(project="p-api", workflow="develop"/);
});
