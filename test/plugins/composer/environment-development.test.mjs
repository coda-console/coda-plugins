import assert from 'node:assert/strict';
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
