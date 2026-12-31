// 需求交付对着没有入口仓的多仓工作区（环境改动清单 v2）：多级目录、没有远端的仓、同一项目的几份、本机工作树的归属证明、按仓实例传参。
// deliver.mjs 真跑（夹具在 deliver-harness.mjs）；目录名的纯函数直接引入 delivery-baseline.mjs。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { memberOf, mountNamed, mountNames, quotedPath, shortMount } from '../../../plugins/composer/scripts/delivery-baseline.mjs';
import { RUN, fixture, joiner, member, ready, sha, snapshot, NO_ENVIRONMENT } from './deliver-harness.mjs';

const unchanged = (mount, over = {}) => member(mount, { head: sha('f'), treeChanged: false, state: 'unchanged', ...over });
const only = (...members) => ({ ...snapshot(), members });
const api = over => member('services/api', { projectId: 'p-api', repo: 'github.com/acme/api', head: sha('1'), ...over });
const apiReady = over => ready('run-api', { project: 'p-api', repo: 'github.com/acme/api', head: sha('1'), ...over });

// 工作区里的真 git 工作树：冻结提交、一个已推给目标分支（同树的 squash）的提交，停在仓实例自己的分支上。
function tree(f, mount = 'services/api', { workspace = 'workspace-1', branch = 'work' } = {}) {
  const path = join(f.root, 'workspaces', workspace, mount);
  mkdirSync(path, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = (...args) => execFileSync('git', args, { cwd: path, env, encoding: 'utf8' }).trim();
  const commit = text => { writeFileSync(join(path, 'code'), text); git('add', 'code'); git('commit', '-qm', text); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', branch);
  const frozenCommit = commit('frozen'), head = commit('previous'), squash = git('commit-tree', 'HEAD^{tree}', '-p', frozenCommit, '-m', 'squashed');
  git('update-ref', 'refs/remotes/origin/main', squash);
  Object.assign(f.files, { mergedPulls: {}, comparisons: { [`repos/acme/api/compare/${squash}...refs%2Fheads%2Fmain?per_page=1`]: squash } });
  return { path: realpathSync(path), git, commit, value: api({ frozenCommit, head }) };
}
const develop = (t, mode = 'simple') => { const f = fixture(t); f.run('init', { MODE: mode, TITLE: '接口', GOAL: '优化', EXPECTED: 'services/api' }); return { ...f, context: () => f.run('context').outputs.text }; };

test('目录名：清单里有的先整段认（带空格、长的优先），引号里的整段认；只写末尾几段须恰好对上一个；重名的短名写全', () => {
  const members = ['services/api', 'services/api v2', '桌面 端/client', 'mobile/client', 'web'].map(mount => ({ mount }));
  assert.deepEqual(mountNames('services/api v2、services/api, 桌面 端/client web', members), ['services/api v2', 'services/api', '桌面 端/client', 'web']);
  assert.deepEqual(mountNames('"my dir/a" b，b `c d`'), ['my dir/a', 'b', 'c d']);
  assert.deepEqual([mountNames(''), mountNames(undefined), mountNames(' 、,')], [[], [], []]);
  assert.equal(mountNamed(members, 'api').member.mount, 'services/api');
  assert.equal(mountNamed(members, '端/client').error, '工作区里没有目录 端/client', '只认整段目录名');
  assert.match(mountNamed(members, 'client').error, /对得上多个目录（桌面 端\/client、mobile\/client），请写全/);
  assert.deepEqual(members.map(m => shortMount(members, m)), ['api', 'api v2', '桌面 端/client', 'mobile/client', 'web']);
  assert.deepEqual([quotedPath('/a b/c'), quotedPath("/a$b/it's")], ['"/a b/c"', `'/a$b/it'\\''s'`]);
});

test('没有入口仓：哪个成员都可以单独交付，多级目录写全、卡上用短名；挂点、同步、合并后流程都只带仓实例，不带项目', t => {
  const f = fixture(t);
  f.discover(only(unchanged('桌面 端/client'), api()));
  assert.deepEqual([f.ledger().workspaceId, f.ledger().environmentId, f.ledger().ownProjectId], ['workspace-1', 'environment-1', null]);
  const text = f.run('context').outputs.text;
  assert.match(text, /^工作区 workspace-1，环境 environment-1。目录名都是相对工作区根的路径，仓之间没有主次。/);
  assert.match(text, /- services\/api（github\.com\/acme\/api，项目 p-api）/);
  // 本机没有这棵工作树：不冒充绝对路径，写明是相对路径。
  assert.match(text, /推送（目录相对工作区根）：git -C "services\/api" push/);
  assert.doesNotMatch(text, /入口/);

  const a = f.add(apiReady());
  assert.equal(f.register(a.runId).route, 'sign', f.run('context').outputs.text);
  const [m] = f.ledger().members;
  assert.deepEqual([m.instanceId, m.mount, m.name], ['i-services-api', 'services/api', 'api']);
  assert.deepEqual((({ route, member, instance, project, commit }) => ({ route, member, instance, project, commit }))(f.run('sign-next').outputs),
    { route: 'joiners', member: 'run-api', instance: 'i-services-api', project: '', commit: sha('1') });
  const card = f.sign({ 'run-api': [joiner('build', '构建')] });
  assert.match(card.body, /\*\*github\.com\/acme\/api\*\* PR #1（api，项目 p-api，services\/api）/);
  assert.equal(f.answer('approval', { choice: 'approve', options: { o_0_0: true } }, { MODE: 'options' }).route, 'merge');
  // 签署的内容写明是哪个仓实例。
  assert.deepEqual(f.ledger().approvals[0].payload.members.map(({ instanceId, mount }) => ({ instanceId, mount })), [{ instanceId: 'i-services-api', mount: 'services/api' }]);
  assert.equal(f.run('merge').outputs.route, 'hooks');
  const { oid } = f.ledger().members[0].merge;
  f.answerSync(null);
  const pick = ({ route, instance, project, commit }) => ({ route, instance, project, commit });
  assert.deepEqual(pick(f.run('hook-next').outputs), { route: 'sync', instance: 'i-services-api', project: '', commit: oid });
  f.run('sync-done', { MEMBER: 'run-api', RESULT: 'updated' });
  assert.deepEqual(pick(f.run('hook-next').outputs), { route: 'run', instance: 'i-services-api', project: '', commit: oid });
});

test('这些节点失败时从仓实例那一支读原因；没有工作区的会话仍按项目传参、读原来的节点', t => {
  for (const plain of [false, true]) {
    const f = fixture(t), nodes = plain ? ['sync-local', 'run-hook'] : ['sync-instance', 'run-instance-hook'];
    if (plain) {
      f.files.runs[RUN] = { id: RUN, local: true, project: 'p-api', plugin: 'composer', workflow: 'deliver', state: 'running', spec: { project: 'p-api' }, status: {} };
      f.files.history.discover = NO_ENVIRONMENT;
      f.run('plain');
    } else f.discover(only(api()));
    const a = f.add(apiReady());
    assert.equal(f.register(a.runId).route, 'sign', f.run('context').outputs.text);
    f.sign({ 'run-api': [joiner('build', '构建')] });
    f.answer('approval', { choice: 'approve', options: { o_0_0: true } }, { MODE: 'options' });
    f.run('merge');
    f.answerSync(null);
    const next = f.run('hook-next').outputs;
    assert.deepEqual([next.route, next.instance, next.project], plain ? ['sync', '', 'p-api'] : ['sync', 'i-services-api', '']);
    // 旧节点上留着的失败不会被错当成这次的。
    const failed = error => [{ executionId: `e-${error}`, state: 'failed', error, called: [] }];
    f.files.history = { ...f.files.history, 'sync-local': failed('项目同步坏了'), 'sync-instance': failed('实例同步坏了'), 'run-hook': failed('项目流程坏了'), 'run-instance-hook': failed('实例流程坏了') };
    f.run('sync-done', { MEMBER: 'run-api' });
    assert.match(JSON.stringify(f.ledger()), plain ? /项目同步坏了/ : /实例同步坏了/);
    assert.equal(f.run('hook-next').outputs.route, 'run');
    const { route, body } = f.run('hook-error').outputs;
    assert.equal(route, 'failed');
    assert.match(body, plain ? /项目流程坏了/ : /实例流程坏了/);
    assert.deepEqual(f.calls().filter(call => call[2] === 'node-history').map(call => JSON.parse(call[3]).node).slice(-2), nodes);
  }
});

test('没有远端的仓：没改动、没有净改动都不挡交付，也不去查 git 与 gh；有净改动按 NO_REMOTE 阻断签署', t => {
  const f = develop(t);
  f.discover(only(api(), unchanged('notes', { repo: null }), member('drafts', { repo: null, treeChanged: false, state: 'no-net-change', head: sha('7') })));
  assert.match(f.context(), /- drafts（没有远端仓库）：head 777777777777 与冻结提交/);
  assert.equal(f.calls().filter(([bin]) => bin === 'gh').length, 0);
  f.answer('register', { choice: 'scope', note: 'services/api' });
  const a = f.add(apiReady());
  assert.equal(f.register(a.runId).route, 'sign', f.context());

  const g = develop(t);
  g.discover(only(api(), member('notes', { repo: null, state: 'blocked', reasons: ['NO_REMOTE'] })));
  assert.match(g.context(), /- notes（没有远端仓库，工作树 present）：NO_REMOTE（没有远端仓库，推不出去）/);
  g.answer('register', { choice: 'scope', note: 'services/api notes' });
  assert.match(g.context(), /notes 无法交接（NO_REMOTE/);
  g.answer('register', { choice: 'scope', note: 'services/api' });
  assert.equal(g.register(g.add(apiReady()).runId).route, 'collect');
  assert.match(g.context(), /阻塞/);
  assert.equal(g.answer('register', { choice: 'none' }).route, 'collect');
});

test('同一个项目放进来几份：凭交接的提交或交出的提交认出是哪一份；证明不了、对上不止一份都拒绝，不取第一个', t => {
  const twins = [api({ mount: 'v1/api', instanceId: 'i-1', head: sha('1') }), api({ mount: 'v2/api', instanceId: 'i-2', head: sha('2') })];
  assert.equal(memberOf(twins, { projectId: 'p-api', head: sha('2') }).member.instanceId, 'i-2');
  assert.equal(memberOf(twins, { projectId: 'p-api', head: sha('9') }, { handoffHead: sha('1') }).member.instanceId, 'i-1');
  assert.match(memberOf(twins, { projectId: 'p-api', head: sha('9') }).error, /在工作区里有 2 份（v1\/api、v2\/api），交出的提交与哪一份工作树都对不上/);
  assert.match(memberOf(twins, { projectId: 'p-api', head: sha('2') }, { handoffHead: sha('1') }).error, /对得上不止一份/);
  assert.match(memberOf([twins[0], { ...twins[1], head: sha('1') }], { projectId: 'p-api', head: sha('1') }).error, /对得上不止一份/);
  assert.deepEqual(memberOf(twins, { projectId: 'p-other', head: sha('1') }), { member: null });

  const f = fixture(t);
  f.discover(only(twins[0], { ...unchanged('v2/api', { instanceId: 'i-2', projectId: 'p-api', repo: 'github.com/acme/api' }) }));
  const stray = f.add(apiReady({ source: 'develop', head: sha('9') }));
  assert.equal(f.register(stray.runId).route, 'collect');
  assert.match(f.run('context').outputs.text, /分不清是哪一份的改动/);
  const a = f.add(apiReady());
  assert.equal(f.register(a.runId).route, 'sign', f.run('context').outputs.text);
  assert.deepEqual([f.ledger().members[0].instanceId, f.ledger().members[0].name], ['i-1', 'v1/api']);

  // 监督开发：分不清的项目不给另起独立分支的指引。
  const g = develop(t, 'develop'), still = twins.map(m => ({ ...m, head: m.frozenCommit, treeChanged: false, delivery: { state: 'unchanged', reasons: [] } }));
  g.discover(only(...still));
  g.answer('register', { choice: 'scope', note: 'v1/api' });
  assert.match(g.context(), /v1\/api：同一个项目在工作区里不止一份，不能另起独立分支/);
  assert.doesNotMatch(g.context(), /workflow="develop"/);
});

test('多级目录里停在已合入提交上的工作树：证明了归属就排除；推送指引写证实过的绝对路径', t => {
  const f = develop(t), { value } = tree(f);
  f.discover(only(value));
  assert.match(f.context(), /开工前已合入且本次未改动：services\/api/);
  assert.equal(f.answer('register', { choice: 'none' }).route, 'none');

  const g = develop(t), fresh = tree(g);
  const head = fresh.commit('new work');
  g.discover(only({ ...fresh.value, head }));
  g.answer('register', { choice: 'scope', note: 'api' });
  assert.ok(g.context().includes(`1. 推送：git -C "${fresh.path}" push --force-with-lease=`), g.context());
});

// 每一项都只改一处，别的都照能证明的来。
const UNPROVEN = {
  '运行在别的工作区': f => { f.files.runs[RUN].spec.workspace = 'workspace-2'; return /运行记录写的是工作区 workspace-2、环境 environment-1，与清单的 workspace-1、environment-1 不同/; },
  '运行在别的环境': f => { f.files.runs[RUN].spec.environment = 'environment-2'; return /运行记录写的是工作区 workspace-1、环境 environment-2/; },
  '不是本机的运行': f => { f.files.runs[RUN].local = false; return /本次运行不是这台机器的/; },
  '读不到运行': f => { delete f.files.runs[RUN]; return /本次运行不是这台机器的/; },
  '状态目录不是宿主给插件的那种': f => { f.env.CODA_PLUGIN_STATE = join(f.root, 'elsewhere', 'composer'); return /插件的状态目录不是认得的位置（.*elsewhere\/composer）/; },
  '没有状态目录': f => { f.env.CODA_PLUGIN_STATE = undefined; return /没有 CODA_PLUGIN_STATE/; },
  '没有工作区目录': f => { renameSync(join(f.root, 'workspaces', 'workspace-1'), join(f.root, 'moved')); return /没有目录 .*workspaces\/workspace-1/; },
  'workspaces 是软链接': f => { const path = join(f.root, 'workspaces'), real = join(f.root, 'real'); renameSync(path, real); symlinkSync(real, path); return /workspaces 是软链接，不能证明是宿主放的那一份/; },
  '工作区目录是软链接': f => { const path = join(f.root, 'workspaces', 'workspace-1'), real = join(f.root, 'real'); renameSync(path, real); symlinkSync(real, path); return /workspaces\/workspace-1 是软链接/; },
  '工作树是软链接': (f, { path }) => { const real = join(f.root, 'real'); renameSync(path, real); symlinkSync(real, path); },
  '上级目录是软链接': (f, { path }) => { const real = join(f.root, 'real'); renameSync(dirname(path), real); symlinkSync(real, dirname(path)); },
  '不是工作树的顶层': (f, { path }) => { renameSync(join(path, '.git'), join(dirname(path), '.git')); },
  '停在别的分支': (f, { git }) => { git('switch', '-qc', 'other'); },
  '没停在分支上': (f, { git }) => { git('switch', '-q', '--detach'); },
  '停在别的提交': (f, { commit }) => { commit('later'); },
};
for (const [name, change] of Object.entries(UNPROVEN)) test(`已合入的提交证明不了是这个仓实例的，一律按待交付：${name}`, t => {
  const f = develop(t), made = tree(f);
  const why = change(f, made);
  f.discover(only(made.value));
  assert.match(f.context(), /首次扫描已有改动或阻塞：services\/api/);
  // 工作区定位不到的，收集任务写明原因；定位得到、只是这个工作树对不上的不写。
  if (why) { assert.match(f.context(), /首次扫描没能在本机核对哪些提交已经合入，有改动的目录都按待交付处理：/); assert.match(f.context(), why); }
  else assert.doesNotMatch(f.context(), /首次扫描没能在本机核对/);
  assert.equal(f.answer('register', { choice: 'none' }).route, 'collect');
  assert.equal(f.calls().filter(([bin]) => bin === 'gh').length, 0, '归属没证明就不去问 GitHub');
});

test('状态目录本身经软链接到达的照常认；手动交付找不到工作区时，推送指引写明原因与相对路径', t => {
  const f = develop(t), { value } = tree(f), link = join(f.root, 'linked');
  mkdirSync(link);
  symlinkSync(f.root, join(link, 'state'));
  f.env.CODA_PLUGIN_STATE = join(link, 'state', 'plugins', 'composer');
  f.discover(only(value));
  assert.match(f.context(), /开工前已合入且本次未改动：services\/api/);

  const g = fixture(t);
  g.discover(only(api()));
  assert.match(g.run('context').outputs.text, /没能在本机证实工作区在哪，下面的目录都写成相对工作区根的路径：没有目录 .*workspaces.*\n.*\n  1\. 推送（目录相对工作区根）/);
});

test('落盘的清单坏了：收集、登记都写明原因并要求重新扫描，不抛异常；已合并成员的挂点不因此跳过', t => {
  const good = only(api()), { version, ...missing } = good;
  for (const [text, why] of [['{"mode":', /上次扫描留下的记录读不出来，请选「重新扫描」/], ['null', /读不出来，请选「重新扫描」/], ['{}', /读不出来，请选「重新扫描」/],
    ...[[{ ...good, version: 1 }, /环境改动清单不合规范/], [{ ...good, version: 3 }, /须是 v1 或 v2，实际收到的是 3/], [missing, /实际收到的没有写版本/], [{ ...good, members: 'x' }, /环境改动清单不合规范/], [null, /实际收到的没有写版本/]]
      .map(([snapshot, why]) => [JSON.stringify({ mode: 'environment', snapshot }), why])]) {
    const f = fixture(t), path = join(f.artifacts, 'environment.json');
    f.discover(good);
    const { runId } = f.add(apiReady());
    writeFileSync(path, text);
    const { text: shown, hasEnvironment } = f.run('context').outputs;
    assert.match(shown, /读取环境改动失败，不能登记/, text);
    assert.match(shown, why, text);
    assert.match(shown, /重新扫描/, text);
    assert.equal(hasEnvironment, 'false');
    for (const answer of [{ choice: 'register', note: runId }, { choice: 'none' }]) assert.equal(f.answer('register', answer).route, 'collect', text);
    assert.equal(f.ledger().members.length, 0);
    f.discover(good);
    assert.equal(f.register(runId).route, 'sign');
    // 登记之后才坏的：照仓实例列合并后流程，不当成「非环境会话」跳过。
    writeFileSync(path, text);
    const next = f.run('sign-next').outputs;
    assert.deepEqual([next.route, next.instance, next.project], ['joiners', 'i-services-api', '']);
  }
});

test('目录会话留下的台账接不上工作区的清单：写明原因，不改台账', t => {
  const f = fixture(t), path = join(f.artifacts, 'deliver.json');
  const { workspaceId, environmentId, ownProjectId, ...rest } = f.ledger();
  writeFileSync(path, JSON.stringify({ ...rest, checkoutId: 'checkout-1', entryProjectId: 'p-coda' }));
  const before = readFileSync(path, 'utf8');
  assert.match(f.run('environment', { SNAPSHOT: JSON.stringify(only(api())) }, 1).stderr, /台账来自目录会话的工作树 checkout-1，现在是工作区 workspace-1/);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('只有宿主明说会话没有工作区才按单仓收；工作区丢了、没准备好、没有 worktree 都照实报读取失败', t => {
  for (const error of ['「读取环境改动」失败：会话的工作区 workspace-1 没有工作区', '工作区里没有以 worktree 放进来的仓', '工作区还没准备好']) {
    const f = fixture(t);
    f.files.runs[RUN].project = 'p-api';
    f.files.history.discover = [{ executionId: 'e1', state: 'failed', error, called: [] }];
    f.run('plain');
    assert.match(f.run('context').outputs.text, /读取环境改动失败，不能登记/, error);
    assert.equal(f.answer('register', { choice: 'none' }).route, 'collect');
  }
});
