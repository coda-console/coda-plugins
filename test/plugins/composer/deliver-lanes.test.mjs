// 泳道台账与父管理判定（deliver-lib 的纯函数）：LaneBinding v1 校验、登记、释放、回收重试、旧台账兼容。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonical, cardOptions, decodeAnswer, hookInputs, laneBindingProblem, laneManaged, newLedger, nextReclaim, recordReclaim, registerLane, releaseLanes }
  from '../../../plugins/composer/scripts/deliver-lib.mjs';
import { laneBindingOf, unfinishedLanes } from '../../../plugins/composer/scripts/lanes.mjs';

const sha = seed => seed.repeat(40).slice(0, 40);
const uuid = seed => `${seed.repeat(8)}-${seed.repeat(4)}-${seed.repeat(4)}-${seed.repeat(4)}-${seed.repeat(12)}`;
const OWNER = uuid('1');
const binding = (over = {}) => ({ v: 1, ownerRunId: OWNER, attemptId: uuid('2'), backendProjectId: uuid('3'), backendCommit: sha('d'),
  heads: [{ repo: 'acme/ui', commit: sha('c') }, { repo: 'acme/coda', commit: sha('a') }], machine: uuid('4'), space: '0123456789ab', planDigest: '9'.repeat(64), ...over });
// 规范 JSON 恰为 size 字符的 64 个 head 的合法绑定（make 是给 heads 覆盖的绑定工厂）：repo 先取近 200 字的上限，再依次截短到正好。
const sizedBinding = (make, size) => {
  const b = make({ heads: Array.from({ length: 64 }, (_, i) => ({ repo: `acme/${String(i).padStart(2, '0')}${'x'.repeat(192)}`, commit: sha('c') })) });
  let excess = canonical(b).length - size;
  for (const head of b.heads) { const cut = Math.min(excess, head.repo.length - 8); head.repo = head.repo.slice(0, head.repo.length - cut); excess -= cut; }
  return b;
};
const ledgerWith = () => Object.assign(newLedger(OWNER), { stages: [{ id: '1.0', members: ['develop-1'] }, { id: '1.1', members: ['simple-1'] }] });

test('LaneBinding v1：与后端 validateBinding 一致，合法返回 null；字段、类型、格式、可选字段与不认识的键逐条拒收', () => {
  assert.equal(laneBindingProblem(binding()), null);
  assert.equal(laneBindingProblem(binding({ spaceName: '空间', network: 'net', host: 'coda-preview@rig' })), null);
  assert.equal(laneBindingProblem(binding({ heads: [{ repo: 'Acme_1/ui.web-2', commit: sha('c') }], spaceName: 'x'.repeat(200) })), null, 'owner/repo 的字符集与 200 字上限');
  for (const [why, bad] of [
    ['不是对象', null], ['数组', []], ['v 不是 1', binding({ v: 2 })], ['多余的键', binding({ extra: 1 })], ['空字符串键', binding({ '': 1 })],
    ['ownerRunId 不是 UUID', binding({ ownerRunId: 'deliver-1' })], ['UUID 大写', binding({ attemptId: uuid('a').toUpperCase() })],
    ['attemptId 缺失', Object.fromEntries(Object.entries(binding()).filter(([key]) => key !== 'attemptId'))],
    ['backendProjectId 不是 UUID', binding({ backendProjectId: 'p-1' })], ['machine 不是 UUID', binding({ machine: 3 })],
    ['SHA 短', binding({ backendCommit: 'abc' })], ['SHA 大写', binding({ backendCommit: sha('A') })],
    ['heads 不是数组', binding({ heads: {} })], ['heads 为空', binding({ heads: [] })],
    ['heads 超过 64 项', binding({ heads: Array.from({ length: 65 }, (_, i) => ({ repo: `acme/r${i}`, commit: sha('a') })) })],
    ['repo 带 github.com 前缀', binding({ heads: [{ repo: 'github.com/acme/ui', commit: sha('c') }] })], ['repo 是 URL', binding({ heads: [{ repo: 'https://github.com/acme/ui', commit: sha('c') }] })],
    ['repo 以点开头', binding({ heads: [{ repo: '.acme/ui', commit: sha('c') }] })], ['repo 缺 owner', binding({ heads: [{ repo: 'ui', commit: sha('c') }] })],
    ['repo 含凭据样式', binding({ heads: [{ repo: 'acme/sk-abcdefghijklmnopqrstu', commit: sha('c') }] })], ['heads 项缺 commit', binding({ heads: [{ repo: 'acme/ui' }] })],
    ['space 不是 12 位十六进制', binding({ space: 'space-1' })], ['space 大写', binding({ space: '0123456789AB' })],
    ['planDigest 带前缀', binding({ planDigest: 'sha256:x' })], ['planDigest 带 sha256: 前缀的 64 位', binding({ planDigest: `sha256:${'9'.repeat(64)}` })],
    ['host 带 ://', binding({ host: 'https://rig' })], ['spaceName 带 UUID', binding({ spaceName: `泳道 ${uuid('a')}` })], ['network 带 shell 字符', binding({ network: 'net;rm' })],
    ['spaceName 换行', binding({ spaceName: 'a\nb' })], ['host 带凭据样式', binding({ host: 'token=abc' })], ['spaceName 超过 200 字', binding({ spaceName: 'x'.repeat(201) })], ['后端多给的 projectId', binding({ projectId: uuid('3') })], ['后端多给的 fixtureCommit', binding({ fixtureCommit: sha('d') })],
    ['heads 项多余键', binding({ heads: [{ repo: 'acme/r', commit: sha('a'), extra: 1 }] })],
    ['heads 仓库重复', binding({ heads: [{ repo: 'acme/r', commit: sha('a') }, { repo: 'acme/r', commit: sha('b') }] })],
    ['repo 是 toString 为 null 的对象', binding({ heads: [{ repo: { toString: null }, commit: 'bad' }] })], ['repo 是对象', binding({ heads: [{ repo: { toString: null }, commit: sha('a') }] })],
    ['repo 是数字', binding({ heads: [{ repo: 1, commit: sha('a') }] })],
    ['heads 的 commit 非法', binding({ heads: [{ repo: 'acme/r', commit: 'zz' }] })], ['heads 的 repo 为空', binding({ heads: [{ repo: ' ', commit: sha('a') }] })],
    ['space 为空', binding({ space: '' })], ['planDigest 不是字符串', binding({ planDigest: 1 })],
    ['可选 spaceName 为空', binding({ spaceName: '' })], ['可选 network 不是字符串', binding({ network: 1 })],
  ]) assert.equal(typeof laneBindingProblem(bad), 'string', why);
  // 原因只写字段路径，不对畸形的原始值做字符串转换（toString 为 null 的对象也不抛异常）。
  assert.equal(laneBindingProblem(binding({ heads: [{ repo: { toString: null }, commit: 'bad' }] })), 'heads[0].commit 须为 40 位小写十六进制');
  assert.equal(laneBindingProblem(binding({ heads: [{ repo: 'acme/a', commit: sha('a') }, { repo: { toString: null }, commit: sha('a') }] })), 'heads[1].repo 须为字符串');
});

test('registerLane：校验 binding 与属主、attemptId 不能重复；同阶段原 active 转 reclaim-pending；别的阶段不动', () => {
  const ledger = ledgerWith();
  assert.match(registerLane(ledger, binding({ extra: 1 }), '1.0').error, /不认识的字段/);
  assert.match(registerLane(ledger, binding({ ownerRunId: uuid('9') }), '1.0').error, /不是本交付/);
  assert.match(registerLane(ledger, binding({ '': 1 }), '1.0').error, /不认识的字段/, '键为空字符串也拒收');
  assert.deepEqual(ledger.lanes, [], '拒绝的不登记');
  const first = registerLane(ledger, binding(), '1.0').lane;
  assert.deepEqual([first.state, first.stageId, first.reclaim], ['active', '1.0', { attempts: 0, lastError: null, at: null, run: null, instanceReclaimed: false, spaceDeleted: false, spaceDeletionPending: false }]);
  assert.match(registerLane(ledger, binding(), '1.0').error, /已登记过/, '重验、换 head、退回修改都要换新 attemptId');
  assert.match(registerLane(ledger, binding({ heads: [{ repo: 'acme/x', commit: sha('e') }] }), '1.1').error, /已登记过/, '换 stage 也不行');
  const other = registerLane(ledger, binding({ attemptId: uuid('5') }), '1.1').lane;
  const second = registerLane(ledger, binding({ attemptId: uuid('6') }), '1.0').lane;
  assert.deepEqual(ledger.lanes.map(l => l.state), ['reclaim-pending', 'active', 'active']);
  assert.deepEqual([other.state, second.state], ['active', 'active']);
});

test('releaseLanes：只把 active 转 reclaim-pending；带 stageId 只动那个阶段', () => {
  const ledger = ledgerWith();
  registerLane(ledger, binding(), '1.0');
  registerLane(ledger, binding({ attemptId: uuid('5') }), '1.1');
  assert.equal(releaseLanes(ledger, { stageId: '1.0', reason: '设备验收通过' }).length, 1);
  assert.deepEqual(ledger.lanes.map(l => l.state), ['reclaim-pending', 'active']);
  assert.equal(releaseLanes(ledger, { stageId: '1.0', reason: '再来一次' }).length, 0);
  assert.equal(releaseLanes(ledger, { reason: '放弃' }).length, 1);
  assert.deepEqual(ledger.lanes.map(l => l.state), ['reclaim-pending', 'reclaim-pending']);
});

test('nextReclaim：给出 reclaim 调用参数（host 有才给、strict 是布尔 true）；没有待收返回 null', () => {
  const ledger = ledgerWith();
  assert.equal(nextReclaim(ledger), null);
  registerLane(ledger, binding(), '1.0');
  assert.equal(nextReclaim(ledger), null, 'active 的不收');
  releaseLanes(ledger, { reason: '阶段结束' });
  const next = nextReclaim(ledger);
  assert.deepEqual([next.lane, next.project, next.commit, next.inputs], [ledger.lanes[0], uuid('3'), sha('d'), { run: uuid('2'), ownerRunId: OWNER, strict: true }]);
  assert.equal(next.inputs.strict, true);
  assert.equal('host' in next.inputs, false);
  const hosted = ledgerWith();
  registerLane(hosted, binding({ host: 'mac-1' }), '1.0');
  releaseLanes(hosted, { reason: '阶段结束' });
  assert.deepEqual(nextReclaim(hosted).inputs, { host: 'mac-1', run: uuid('2'), ownerRunId: OWNER, strict: true });
});

test('recordReclaim：成功才 reclaimed 并照实记空间删除；失败或不可达保持待收、attempts+1、记 lastError，可重试；待删不伪装成已删', () => {
  const ledger = ledgerWith();
  registerLane(ledger, binding(), '1.0');
  releaseLanes(ledger, { reason: '阶段结束' });
  assert.match(recordReclaim(ledger, uuid('9'), { ok: true }).error, /没有泳道/);
  for (const [n, outcome] of [[1, { ok: false, error: '宿主不可达' }], [2, { ok: false }], [3, { error: '没有 ok 字段按失败' }]]) {
    const { lane } = recordReclaim(ledger, uuid('2'), { ...outcome, run: 'run-1', at: '2026-01-01T00:00:00.000Z' });
    assert.deepEqual([lane.state, lane.reclaim.attempts, typeof lane.reclaim.lastError, lane.reclaim.instanceReclaimed], ['reclaim-pending', n, 'string', false], '失败不静默标成已收');
    assert.equal(nextReclaim(ledger).lane, lane, '之后可以重试');
  }
  assert.equal(ledger.lanes[0].reclaim.lastError, '没有 ok 字段按失败');
  const done = recordReclaim(ledger, uuid('2'), { ok: true, run: 'run-2', instanceReclaimed: true, spaceDeleted: true, spaceDeletionPending: true, at: '2026-01-02T00:00:00.000Z' }).lane;
  assert.deepEqual([done.state, done.reclaim.instanceReclaimed, done.reclaim.spaceDeleted, done.reclaim.spaceDeletionPending, done.reclaim.run, done.reclaim.attempts],
    ['reclaimed', true, false, true, 'run-2', 3], '空间待删：spaceDeleted 为 false、spaceDeletionPending 为 true');
  assert.equal(nextReclaim(ledger), null);
  assert.match(recordReclaim(ledger, uuid('2'), { ok: false, error: '迟到' }).error, /不在待回收/, '已收的不被迟到的失败改回');
  const clean = ledgerWith();
  registerLane(clean, binding(), '1.0');
  releaseLanes(clean, { reason: '阶段结束' });
  assert.deepEqual(recordReclaim(clean, uuid('2'), { ok: true, instanceReclaimed: true, spaceDeleted: true }).lane.reclaim,
    { attempts: 0, lastError: null, at: clean.lanes[0].reclaim.at, run: null, instanceReclaimed: true, spaceDeleted: true, spaceDeletionPending: false });
});

test('binding 缺失或不合法的泳道标 reconcile：不被 nextReclaim 返回（绝不按成员 ID 或猜出来的 UUID 去删），所在阶段仍算有 v1 记录', () => {
  const ledger = ledgerWith();
  ledger.lanes = [{ binding: null, stageId: '1.0', state: 'reclaim-pending', registeredAt: 'x', reclaim: {} },
    { binding: { ...binding(), attemptId: 'develop-1' }, stageId: '1.1', state: 'active', registeredAt: 'x', reclaim: {} }];
  ledger.lanes.push({ binding: JSON.parse(`{"v":1,"ownerRunId":"${OWNER}","attemptId":"${uuid('5')}","backendProjectId":"${uuid('3')}","backendCommit":"${sha('d')}",`
    + `"heads":[{"repo":"r","commit":"${sha('a')}"}],"machine":"${uuid('4')}","space":"s","planDigest":"p","":1}`), stageId: '1.0', state: 'reclaim-pending', registeredAt: 'x', reclaim: {} });
  assert.equal(nextReclaim(ledger), null);
  assert.deepEqual(ledger.lanes.map(l => l.state), ['reconcile', 'reconcile', 'reconcile']);
  assert.deepEqual([laneManaged(ledger, { stage: 0 }), laneManaged(ledger, { stage: 1 })], [true, true], '待对账也是 v1 记录：成员不按自己的运行 ID 回收');
});

test('laneManaged：成员所在阶段登记过任何泳道（不论状态）才算；旧台账没有 lanes 按没有；没有阶段的成员不算', () => {
  const ledger = ledgerWith();
  assert.equal(laneManaged(ledger, { stage: 0 }), false);
  delete ledger.lanes;
  assert.equal(laneManaged(ledger, { stage: 0 }), false, '旧台账没有 lanes');
  assert.deepEqual(nextReclaim(ledger), null);
  registerLane(ledger, binding(), '1.0');
  assert.equal(releaseLanes(ledger, { reason: '阶段结束' }).length, 1);
  const done = recordReclaim(ledger, uuid('2'), { ok: true, instanceReclaimed: true, spaceDeleted: true });
  assert.deepEqual([done.lane, done.lane.state, done.error], [ledger.lanes[0], 'reclaimed', undefined]);
  assert.deepEqual([laneManaged(ledger, { stage: 0 }), laneManaged(ledger, { stage: 1 }), laneManaged(ledger, { stage: null })], [true, false, false]);
  assert.deepEqual(newLedger('d').lanes, []);
});

test('父管理的 develop 成员：卡选项、答复解码都剔除 preview-lane-reclaim；simple 成员与别的挂点不受影响', () => {
  const ledger = ledgerWith();
  const reclaim = { id: 'preview-lane-reclaim', name: '回收', inputs: [{ id: 'run', label: '运行' }] }, deploy = { id: 'deploy', name: '部署' };
  const develop = { id: 'develop-1', name: 'ui', stage: 0, offered: [reclaim, deploy], ready: { source: 'develop', repo: 'github.com/acme/ui', pr: { number: 7 }, runId: 'develop-1' } };
  const simple = { id: 'simple-1', name: 'coda', stage: 1, offered: [reclaim, deploy], ready: { source: 'simple', repo: 'github.com/acme/coda', pr: { number: 1 }, runId: 'simple-1' } };
  ledger.members = [develop, simple];
  registerLane(ledger, binding(), '1.0');
  const { options, optionMap } = cardOptions(ledger, [0, 1]);
  assert.deepEqual(options.map(o => o.id), ['o_0_1', 'o_1_0', 'o_1_1']);
  assert.deepEqual(Object.keys(optionMap), ['o_0_1', 'o_1_0', 'o_1_1']);
  const stale = { o_0_0: ['develop-1', 'preview-lane-reclaim'], o_0_1: ['develop-1', 'deploy'] };
  assert.deepEqual(decodeAnswer(ledger, { options: { o_0_0: true, o_0_1: true } }, stale, {}).picked, { 'develop-1': [{ workflow: 'deploy', inputs: {} }] });
  assert.deepEqual(hookInputs(develop, { workflow: 'preview-lane-reclaim', inputs: {} }, ledger), {});
  assert.deepEqual(hookInputs(develop, { workflow: 'preview-lane-reclaim', inputs: {} }), { run: 'develop-1' }, '不传台账是老行为');
  // simple 成员挪到父管理的阶段：它的 preview-lane-reclaim 同样剔除（不注入的老行为不变）。
  simple.stage = 0;
  assert.deepEqual(cardOptions(ledger, [0, 1]).options.map(o => o.id), ['o_0_1', 'o_1_1']);
  assert.deepEqual(decodeAnswer(ledger, { options: { o_1_0: true, o_1_1: true } }, { o_1_0: ['simple-1', 'preview-lane-reclaim'], o_1_1: ['simple-1', 'deploy'] }, {}).picked,
    { 'simple-1': [{ workflow: 'deploy', inputs: {} }] });
  assert.deepEqual(hookInputs(simple, { workflow: 'preview-lane-reclaim', inputs: { note: 'x' } }, ledger), { note: 'x' });
});

test('registerLane：同一 attemptId 的待对账记录原地升级为 active；同阶段转出的旧 active 作为 released 返回', () => {
  const ledger = ledgerWith();
  const old = registerLane(ledger, binding({ attemptId: uuid('5') }), '1.0').lane;
  ledger.lanes.push({ attemptId: uuid('2'), stageId: '1.0', ownerRunId: OWNER, state: 'reconcile', binding: null, reason: 'x' });
  assert.equal(nextReclaim(ledger), null, '待对账记录不回收');
  const { lane, released } = registerLane(ledger, binding(), '1.0');
  assert.deepEqual([released, old.state, old.releaseReason], [[old], 'reclaim-pending', '同阶段登记了新泳道']);
  assert.deepEqual(ledger.lanes, [old, lane], '待对账记录被这条登记替换');
});

test('laneManaged：阶段里有任何 v1 泳道记录（含只有待对账记录、binding 为 null）就算，成员回收挂点不上卡、不注入；别的阶段与没有记录的阶段照旧', () => {
  const ledger = ledgerWith();
  ledger.lanes = [{ attemptId: uuid('2'), stageId: '1.0', ownerRunId: OWNER, state: 'reconcile', binding: null, reason: 'x' }];
  assert.deepEqual([laneManaged(ledger, { stage: 0 }), laneManaged(ledger, { stage: 1 })], [true, false]);
  const develop = { id: 'develop-1', name: 'ui', stage: 0, offered: [{ id: 'preview-lane-reclaim', name: '回收' }, { id: 'deploy', name: '部署' }], ready: { source: 'develop', repo: 'r', pr: { number: 7 }, runId: 'develop-1' } };
  ledger.members = [develop];
  const { options, optionMap } = cardOptions(ledger, [0]);
  assert.deepEqual([options.map(o => o.id), optionMap], [['o_0_1'], { o_0_1: ['develop-1', 'deploy'] }], '回收挂点剔除，其余选项 ID 按原 offered 下标');
  assert.deepEqual(hookInputs(develop, { workflow: 'preview-lane-reclaim', inputs: {} }, ledger), {}, '不注入成员运行 ID');
  develop.stage = 1;
  assert.deepEqual(cardOptions(ledger, [0]).options.map(o => o.id), ['o_0_0', 'o_0_1'], '没有 v1 记录的阶段照旧上卡');
  assert.deepEqual(hookInputs(develop, { workflow: 'preview-lane-reclaim', inputs: {} }, ledger), { run: 'develop-1' }, '没有 v1 记录的阶段照旧注入');
  develop.stage = 0;
  for (const state of ['active', 'reclaim-pending', 'reclaimed']) {
    ledger.lanes = [{ binding: binding(), stageId: '1.0', state, reclaim: {} }];
    assert.equal(laneManaged(ledger, { stage: 0 }), true, state);
  }
});

test('laneBindingOf：成员仓库带任意主机（企业主机、github.com、https、.git）都按去掉主机后的 owner/repo（不分大小写）对上绑定 heads 并核对 commit；不同主机同名有歧义拒收；对不上的照旧不比对', () => {
  const check = heads => ({ who: '本交付', owner: OWNER, attemptId: uuid('2'), entry: false, heads, headName: '成员的 head', mayRun: () => true, scope: '' });
  const text = JSON.stringify(binding({ heads: [{ repo: 'acme/ui', commit: sha('a') }] }));
  for (const repo of ['git.example.org/acme/ui', 'https://git.example.org/Acme/UI.git', 'github.com/acme/ui']) {
    assert.deepEqual(laneBindingOf(text, check([{ projectId: 'p', repo, commit: sha('b') }])), { error: `acme/ui 的 commit ${sha('a')} 不是成员的 head ${sha('b')}` }, repo);
    assert.deepEqual(laneBindingOf(text, check([{ projectId: 'p', repo, commit: sha('a') }])), { binding: JSON.parse(text) }, repo);
  }
  const ambiguous = laneBindingOf(text, check([{ projectId: 'p', repo: 'github.com/acme/ui', commit: sha('a') }, { projectId: 'q', repo: 'git.example.org/acme/ui', commit: sha('a') }]));
  assert.deepEqual(ambiguous, { error: 'acme/ui 对应多个成员仓库（github.com/acme/ui、git.example.org/acme/ui），按 owner/repo 分不清该核对哪一个的 commit' });
  assert.deepEqual(laneBindingOf(text, check([{ projectId: 'p', repo: 'git.example.org/acme/other', commit: sha('b') }])), { binding: JSON.parse(text) }, '成员里找不到的仓库不比对');
});

test('LaneBinding v1：规范 JSON（与 lane-binding-v1 字段同一序列化）超过 16384 字符拒收，恰为 16384 接受', () => {
  const ok = sizedBinding(binding, 16384), over = sizedBinding(binding, 16385);
  assert.deepEqual([canonical(ok).length, canonical(over).length, ok.heads.length], [16384, 16385, 64]);
  assert.equal(laneBindingProblem(ok), null);
  assert.equal(laneBindingProblem(over), 'LaneBinding 规范 JSON 有 16385 个字符，超过 16384 字符（宿主单个输入与卡片字段文本的上限）');
  assert.deepEqual(registerLane(ledgerWith(), over, '1.0'), { error: laneBindingProblem(over) });
});

test('LaneBinding v1：heads 里的 coda-console/coda 与 backendCommit 一致（与后端 backendHead 相同，不论后端是否在本次验收）；可选 spaceName、network、host 全是空白拒收', () => {
  const check = { who: '本交付', owner: OWNER, attemptId: uuid('2'), entry: false, heads: [], headName: '成员的 head', mayRun: () => true, scope: '' };
  const own = commit => binding({ heads: [{ repo: 'acme/ui', commit: sha('c') }, { repo: 'coda-console/coda', commit }] });
  assert.deepEqual(laneBindingOf(JSON.stringify(own(sha('e'))), check), { error: `heads 里 coda-console/coda 的提交 ${sha('e')} 须等于 backendCommit ${sha('d')}` }, '后端不在本次验收也要一致');
  assert.deepEqual(laneBindingOf(JSON.stringify(own(sha('d'))), check), { binding: own(sha('d')) });
  assert.equal(laneBindingProblem(binding({ heads: [{ repo: 'Coda-Console/coda', commit: sha('e') }] })), null, '与后端一样按原值严格比较 repo');
  for (const key of ['network', 'spaceName', 'host']) assert.equal(laneBindingProblem(binding({ [key]: '   ' })), `${key} 须含非空白字符`, key);
});

test('结束清单：有绑定的泳道回收后 spaceDeleted 不为真（找不到空间时后端两项都报 false）列为「空间删除未确认」，带 attemptId 与 space；照样转 reclaimed、照记回执；spaceDeleted 为真不列', () => {
  const ledger = ledgerWith();
  registerLane(ledger, binding(), '1.0');
  registerLane(ledger, binding({ attemptId: uuid('5') }), '1.1');
  releaseLanes(ledger, { reason: '阶段结束' });
  recordReclaim(ledger, uuid('2'), { ok: true, run: 'run-2', instanceReclaimed: true, spaceDeleted: false, spaceDeletionPending: false });
  recordReclaim(ledger, uuid('5'), { ok: true, run: 'run-5', instanceReclaimed: true, spaceDeleted: true, spaceDeletionPending: false });
  assert.deepEqual(ledger.lanes.map(l => [l.state, l.reclaim.instanceReclaimed, l.reclaim.spaceDeleted, l.reclaim.spaceDeletionPending]),
    [['reclaimed', true, false, false], ['reclaimed', true, true, false]]);
  assert.equal(nextReclaim(ledger), null, '不再重复回收实例');
  assert.deepEqual(unfinishedLanes(ledger), [{ attemptId: uuid('2'), stageId: '1.0', space: '0123456789ab', run: 'run-2', reason: '实例已回收，空间删除未确认' }]);
});
