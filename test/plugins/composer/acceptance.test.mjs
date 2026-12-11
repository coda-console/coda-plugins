// 设备验收的纯逻辑（plugins/composer/scripts/acceptance.mjs）：备注解析、串行游标与三态结论、0 端实测守卫、受管泳道台账与回收记账。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fieldsProblem } from '@coda-console/protocol/workflow';
import { applyAcceptanceVerdict, currentAcceptanceCard, initAcceptance, laneBackendProblem, laneProblem, matchesAcceptanceHeads, memberMergedHooks,
  parseInstallNote, pendingReclaims, reclaimOutputs, reclaimRequest, reclaimSummary, recordReclaim, releaseAllLanes, summarizeAcceptance, trackLane,
  UNVERIFIED_REFUSAL, validateApprovalWithAcceptance } from '../../../plugins/composer/scripts/acceptance.mjs';

const sha = seed => seed.repeat(40).slice(0, 40);
const uuid = digit => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const RUN = uuid('1');
const lane = (over = {}) => ({ attemptId: uuid('a'), ownerRunId: RUN, backendProjectId: uuid('b'), backendCommit: sha('c'), host: 'rig',
  space: 'space-1', spaceName: '泳道空间', network: 'net-1', machine: uuid('d'), ...over });
const note = value => JSON.stringify(value);

// —— 1. 备注解析 ——

test('纯文本备注原样作为安装结果，默认单条「设备」验收项', () => {
  const text = '  github.com/acme/app 1111\nacme/web 2222  \n';
  assert.deepEqual(parseInstallNote(text), { structured: false, installedText: text, installedLines: ['github.com/acme/app 1111', 'acme/web 2222'],
    items: [{ target: '设备', guide: '', lane: false }], lane: null });
  assert.deepEqual(parseInstallNote('').items, [{ target: '设备', guide: '', lane: false }]);
});

test('结构化备注：installed 数组或文本、items 默认值、lane 时 item 默认用泳道', () => {
  const parsed = parseInstallNote(note({ installed: ['acme/app 1111', ' ', 'acme/web 2222'], items: [{ target: 'Mac', guide: ' 打开设置页 ' }, { target: 'iPhone' }] }));
  assert.deepEqual(parsed, { structured: true, installedText: 'acme/app 1111\nacme/web 2222', installedLines: ['acme/app 1111', 'acme/web 2222'],
    items: [{ target: 'Mac', guide: '打开设置页', lane: false }, { target: 'iPhone', guide: '', lane: false }], lane: null });
  assert.deepEqual(parseInstallNote(note({ installed: 'a 1\nb 2' })).installedLines, ['a 1', 'b 2']);
  assert.deepEqual(parseInstallNote(note({})).items, [{ target: '设备', guide: '', lane: false }]);
  const withLane = parseInstallNote(note({ lane: lane(), items: [{ target: '后端泳道' }, { target: 'Mac', lane: false }] }));
  assert.deepEqual(withLane.items.map(i => i.lane), [true, false]);
  assert.deepEqual(withLane.lane, lane());
  // 给了 lane 又省略 items：默认单项用泳道，能出「进入泳道」。
  const laneOnly = parseInstallNote(note({ lane: lane() }));
  assert.deepEqual(laneOnly.items, [{ target: '设备', guide: '', lane: true }]);
  assert.equal(currentAcceptanceCard(initAcceptance({ heads: [], installedText: '', items: laneOnly.items, lane: laneOnly.lane })).useLane, true);
});

test('结构化备注的非法输入都拒收', () => {
  const cases = [
    ['{ 不是 json', /不是合法的 JSON/],
    [note({ extra: 1 }), /不认识的字段 extra/],
    [note({ installed: 3 }), /installed/],
    [note({ installed: ['a', 1] }), /installed/],
    [note({ items: [] }), /非空数组/],
    [note({ items: {} }), /非空数组/],
    [note({ items: ['Mac'] }), /items\[0\] 须为对象/],
    [note({ items: [{ target: 1 }] }), /target 须为非空字符串/],
    [note({ items: [{ target: '  ' }] }), /target 须为非空字符串/],
    [note({ items: [{ target: 'x'.repeat(41) }] }), /target 超过/],
    [note({ items: [{ target: 'Mac', guide: 'x'.repeat(501) }] }), /guide 超过/],
    [note({ items: [{ target: 'Mac', guide: 3 }] }), /guide 须为字符串/],
    [note({ items: [{ target: 'Mac', lane: 'true' }] }), /lane 须为布尔/],
    [note({ items: [{ target: 'Mac', code: 'x' }] }), /不认识的字段 code/],
    [note({ items: [{ target: '后端泳道', lane: true }] }), /没有给出合法的 lane/],
    [note({ lane: lane({ planDigest: 'sha256:x' }) }), /不接受字段 planDigest/],
    [note({ lane: lane({ walkthrough: {} }) }), /不接受字段 walkthrough/],
    [note({ lane: lane({ v: 1 }) }), /不认识的字段 v/],
  ];
  for (const [text, error] of cases) assert.match(parseInstallNote(text).error, error, text);
  assert.ok(parseInstallNote('[1]').error === undefined, '不以 { 开头按纯文本');
});

test('lane 字段逐项校验', () => {
  assert.equal(laneProblem(lane()), null);
  assert.match(laneProblem([]), /须为对象/);
  const { machine, ...missing } = lane();
  assert.match(laneProblem(missing), /缺字段 machine/);
  for (const key of ['attemptId', 'ownerRunId', 'backendProjectId', 'machine']) {
    assert.match(laneProblem(lane({ [key]: uuid('a').toUpperCase() })), new RegExp(`${key} 须为小写 UUID`));
  }
  assert.match(laneProblem(lane({ backendCommit: sha('C') })), /backendCommit/);
  assert.match(laneProblem(lane({ backendCommit: 'abc' })), /backendCommit/);
  for (const key of ['host', 'space', 'spaceName', 'network']) assert.match(laneProblem(lane({ [key]: ' ' })), new RegExp(`${key} 须为非空字符串`));
});

test('多仓 deliver：lane 的后端提交与属主核对', () => {
  const members = [{ repo: 'github.com/acme/app', commit: sha('1') }, { repo: 'https://github.com/Coda-Console/coda.git', commit: sha('c') }];
  assert.equal(laneBackendProblem(lane(), { members, runId: RUN }), null);
  assert.equal(laneBackendProblem(lane(), { members: [{ repo: 'coda-console/coda', commit: sha('c') }], runId: RUN }), null);
  assert.match(laneBackendProblem(lane(), { members, runId: uuid('2') }), /不是当前运行/);
  assert.match(laneBackendProblem(lane({ backendCommit: sha('e') }), { members, runId: RUN }), /不是冻结成员 .*coda/);
  assert.match(laneBackendProblem(lane(), { members: members.slice(0, 1), runId: RUN }), /没有 coda-console\/coda/);
  assert.match(laneBackendProblem(lane(), { members: [...members, { repo: 'ghe.example.com/coda-console/coda', commit: sha('c') }], runId: RUN }), /多个/);
});

// —— 2. 游标 ——

const heads = [{ repo: 'acme/app', commit: sha('1') }, { repo: 'acme/web', commit: sha('2') }];
const items = targets => targets.map(target => ({ target, guide: '', lane: false }));

test('单端：标题不带序号，yes 直接 passed，没有字段', () => {
  let state = initAcceptance({ heads, installedText: 'acme/app 1', items: items(['Mac']) });
  assert.deepEqual(currentAcceptanceCard(state), { index: 1, total: 1, target: 'Mac', guide: '', heading: '设备验收 · Mac', useLane: false, fields: [] });
  const done = applyAcceptanceVerdict(state, { choice: 'yes', note: ' 正常 ' });
  assert.equal(done.route, 'passed');
  assert.deepEqual(done.state.verdicts, [{ target: 'Mac', verdict: 'passed', note: '正常' }]);
  assert.equal(currentAcceptanceCard(done.state), null);
  assert.deepEqual(state.verdicts, [], '原状态不被改动');
  assert.deepEqual(JSON.parse(JSON.stringify(done.state)), done.state, '可原样序列化');
  assert.throws(() => applyAcceptanceVerdict(done.state, { choice: 'yes' }), /已结束/);
});

test('双端串行：一次只出一张卡，跳过也前进', () => {
  let state = initAcceptance({ heads, installedText: '', items: items(['Mac', 'iPhone']) });
  assert.equal(currentAcceptanceCard(state).heading, '设备验收（1/2 · Mac）');
  let step = applyAcceptanceVerdict(state, { choice: 'skip', note: '电脑不在' });
  assert.equal(step.route, 'next');
  assert.deepEqual(currentAcceptanceCard(step.state), { index: 2, total: 2, target: 'iPhone', guide: '', heading: '设备验收（2/2 · iPhone）', useLane: false, fields: [] });
  step = applyAcceptanceVerdict(step.state, { choice: 'yes' });
  assert.equal(step.route, 'passed');
  assert.deepEqual(step.state.verdicts, [{ target: 'Mac', verdict: 'skipped', reason: '电脑不在' }, { target: 'iPhone', verdict: 'passed', note: '' }]);
  assert.equal(step.state.outcome, 'passed');
});

test('不行立即终止后续出卡并清空已通过', () => {
  const state = initAcceptance({ heads, installedText: '', items: items(['Mac', 'iPhone', 'iPad']) });
  const first = applyAcceptanceVerdict(state, { choice: 'yes' });
  const back = applyAcceptanceVerdict(first.state, { choice: 'no', note: '闪退' });
  assert.equal(back.route, 'return');
  assert.deepEqual(back.state.verdicts, [{ target: 'iPhone', verdict: 'rejected', note: '闪退' }]);
  assert.equal(back.state.outcome, 'returned');
  assert.equal(currentAcceptanceCard(back.state), null);
  assert.throws(() => applyAcceptanceVerdict(back.state, { choice: 'yes' }), /已结束/);
  assert.equal(summarizeAcceptance(back.state).passedCount, 0);
});

test('非法结论报错', () => {
  const state = initAcceptance({ heads, installedText: '', items: items(['Mac']) });
  for (const choice of ['ok', '', undefined, 'toString', ['no'], ['yes'], 1, null]) assert.throws(() => applyAcceptanceVerdict(state, { choice }), /不认识的验收结论/);
});

test('泳道卡只带一个干净的进入泳道操作，不裸露绑定', () => {
  const parsed = parseInstallNote(note({ lane: lane(), items: [{ target: '后端泳道', guide: '登录后台' }, { target: 'Mac', lane: false }] }));
  const state = initAcceptance({ heads, installedText: parsed.installedText, items: parsed.items, lane: parsed.lane });
  const card = currentAcceptanceCard(state);
  assert.equal(card.useLane, true);
  assert.deepEqual(card.fields, [{ type: 'operations', id: 'lane-enter', label: '进入泳道', steps: [
    { op: 'space.join', args: { id: 'space-1', name: '泳道空间', network: 'net-1' } },
    { op: 'machine.open', args: { id: uuid('d') } }] }]);
  assert.equal(fieldsProblem(card.fields), null);
  const text = JSON.stringify(card);
  for (const leak of ['lane-binding-v1', 'code', 'ownerRunId', 'backendCommit', 'planDigest', 'walkthrough']) assert.ok(!text.includes(leak), leak);
  const next = currentAcceptanceCard(applyAcceptanceVerdict(state, { choice: 'yes' }).state);
  assert.equal(next.useLane, false);
  assert.deepEqual(next.fields, []);
  // item 标了 lane 但状态里没有 lane：不用泳道。
  assert.equal(currentAcceptanceCard(initAcceptance({ heads, installedText: '', items: [{ target: 'X', guide: '', lane: true }] })).useLane, false);
});

test('换 head 后旧签署失效，顺序不同仍算同一组', () => {
  const state = initAcceptance({ heads, installedText: '', items: items(['Mac']) });
  assert.equal(matchesAcceptanceHeads(state, [...heads].reverse()), true);
  assert.equal(matchesAcceptanceHeads(state, [heads[0], { ...heads[1], commit: sha('3') }]), false);
  assert.equal(matchesAcceptanceHeads(state, heads.slice(0, 1)), false);
  // 调用方原地改了传入的 heads，不影响本轮冻结的签署。
  const mutable = structuredClone(heads), frozen = initAcceptance({ heads: mutable, installedText: '', items: items(['Mac']) });
  mutable[1].commit = sha('3');
  mutable.push({ repo: 'acme/api', commit: sha('4') });
  assert.equal(matchesAcceptanceHeads(frozen, heads), true);
  assert.equal(matchesAcceptanceHeads(frozen, mutable), false);
});

// —— 3. 汇总与 0 端实测 ——

const finish = (targets, choices) => choices.reduce((state, [choice, note]) => applyAcceptanceVerdict(state, { choice, note }).state,
  initAcceptance({ heads, installedText: '', items: items(targets) }));

test('汇总：有实测时不警示', () => {
  const summary = summarizeAcceptance(finish(['Mac', 'iPhone'], [['yes'], ['skip', '手机不在手边']]));
  assert.deepEqual(summary, { passedCount: 1, skippedCount: 1, allSkipped: false, text: 'Mac：通过；iPhone：跳过（手机不在手边）', warning: '', requiresUnverifiedConfirm: false });
  assert.equal(validateApprovalWithAcceptance({ acceptanceSummary: summary, choice: 'merge', options: {} }), null);
});

test('全跳过：警示 0 端实测，合并须勾确认', () => {
  const summary = summarizeAcceptance(finish(['Mac', 'iPhone'], [['skip', '不在'], ['skip']]));
  assert.equal(summary.allSkipped, true);
  assert.equal(summary.requiresUnverifiedConfirm, true);
  assert.match(summary.warning, /0 端实测/);
  assert.equal(summary.text, 'Mac：跳过（不在）；iPhone：跳过');
  assert.equal(validateApprovalWithAcceptance({ acceptanceSummary: summary, choice: 'merge', options: {} }), UNVERIFIED_REFUSAL);
  assert.equal(validateApprovalWithAcceptance({ acceptanceSummary: summary, choice: 'merge' }), UNVERIFIED_REFUSAL);
  assert.equal(validateApprovalWithAcceptance({ acceptanceSummary: summary, choice: 'merge', options: { confirmUnverified: 'true' } }), UNVERIFIED_REFUSAL);
  assert.match(UNVERIFIED_REFUSAL, /请勾选「确认按 0 端实测合并」后再合并，或退回补验/);
  assert.equal(validateApprovalWithAcceptance({ acceptanceSummary: summary, choice: 'merge', options: { confirmUnverified: true } }), null);
  assert.equal(validateApprovalWithAcceptance({ acceptanceSummary: summary, choice: 'return', options: {} }), null);
  assert.equal(summarizeAcceptance(initAcceptance({ heads, installedText: '', items: items(['Mac']) })).allSkipped, false, '还没有结论不算全跳过');
});

// —— 4. 泳道台账 ——

test('同 attemptId 复用，换新一轮把上一轮排入待回收', () => {
  const first = lane(), second = lane({ attemptId: uuid('e') });
  let { ledger, released } = trackLane({}, first);
  assert.deepEqual(released, []);
  assert.deepEqual(pendingReclaims(ledger), []);
  const again = trackLane(ledger, first);
  assert.deepEqual(again.released, []);
  assert.deepEqual(again.ledger, ledger);
  ({ ledger, released } = trackLane(ledger, second));
  assert.deepEqual(released, [first.attemptId]);
  assert.deepEqual(ledger.lanes.map(e => e.state), ['reclaim-pending', 'active']);
  assert.deepEqual(pendingReclaims(ledger), [{ project: first.backendProjectId, workflow: 'preview-lane-reclaim', commit: first.backendCommit,
    inputs: { host: 'rig', run: first.attemptId, ownerRunId: RUN, strict: true } }]);
  assert.deepEqual(pendingReclaims(releaseAllLanes(ledger)), [reclaimRequest(first), reclaimRequest(second)]);
  assert.deepEqual(JSON.parse(JSON.stringify(ledger)), ledger);
  // 已转待回收或已回收的 attemptId 重放、仍 active 但内容不同：都要换新 attemptId。
  assert.throws(() => trackLane(ledger, first), /转为 reclaim-pending.*新的 attemptId/);
  const reclaimed = recordReclaim(releaseAllLanes(ledger), first.attemptId, { outputs: { instanceReclaimed: true, spaceDeleted: true } });
  assert.throws(() => trackLane(reclaimed, first), /转为 reclaimed.*新的 attemptId/);
  assert.throws(() => trackLane(ledger, { ...second, host: 'other' }), /不同内容.*新的 attemptId/);
  assert.deepEqual(trackLane(ledger, { ...second }).released, []);
});

test('多仓挂点：父流程管理泳道时精确剔除 preview-lane-reclaim', () => {
  const hooks = [{ id: 'deploy', name: '部署' }, { id: 'preview-lane-reclaim', name: '回收泳道' }, { id: 'preview-lane-reclaim-x', name: '别的' }];
  assert.deepEqual(memberMergedHooks(hooks, { laneManaged: true }).map(h => h.id), ['deploy', 'preview-lane-reclaim-x']);
  assert.equal(memberMergedHooks(hooks, { laneManaged: false }), hooks);
});

test('回收输出兼容布尔与文字', () => {
  assert.deepEqual(reclaimOutputs({ instanceReclaimed: 'true', spaceDeleted: false, spaceDeletionPending: 'false', environment: 'rig', note: '好' }),
    { instanceReclaimed: true, spaceDeleted: false, spaceDeletionPending: false, environment: 'rig', note: '好' });
  assert.deepEqual(reclaimOutputs({}), { instanceReclaimed: false, spaceDeleted: false, spaceDeletionPending: false, environment: '', note: '' });
});

test('三态回收记账与结束汇总，未删空间与失败都列入待处理', () => {
  const lanes = ['a', 'e', 'f', '9'].map(d => lane({ attemptId: uuid(d), space: `space-${d}` }));
  let ledger = lanes.reduce((l, x) => trackLane(l, x).ledger, {});
  ledger = releaseAllLanes(ledger);
  ledger = recordReclaim(ledger, lanes[0].attemptId, { outputs: { instanceReclaimed: true, spaceDeleted: 'true', environment: 'rig' } });
  ledger = recordReclaim(ledger, lanes[1].attemptId, { outputs: { instanceReclaimed: 'true', spaceDeleted: 'false', spaceDeletionPending: true } });
  ledger = recordReclaim(ledger, lanes[2].attemptId, { error: '后端不可达' });
  assert.deepEqual(ledger.lanes.map(e => e.state), ['reclaimed', 'space-pending', 'failed', 'reclaim-pending']);
  assert.deepEqual(pendingReclaims(ledger).map(r => r.inputs.run), [lanes[2].attemptId, lanes[3].attemptId], '失败的仍待回收');
  const { lines, pending } = reclaimSummary(ledger);
  assert.deepEqual(lines, [
    `泳道 ${lanes[0].attemptId}（空间 space-a）：已回收，空间已删除（rig）`,
    `泳道 ${lanes[1].attemptId}（空间 space-e）：实例已回收，空间待删除`,
    `泳道 ${lanes[2].attemptId}（空间 space-f）：回收失败：后端不可达`,
    `泳道 ${lanes[3].attemptId}（空间 space-9）：未回收（reclaim-pending）`]);
  assert.deepEqual(pending.map(p => p.attemptId), lanes.slice(1).map(l => l.attemptId));
  // 实例回收了但空间删除没确认、回收运行没报告实例已回收：都不算已收。
  ledger = recordReclaim(ledger, lanes[3].attemptId, { outputs: { instanceReclaimed: 'true' } });
  assert.equal(reclaimSummary(ledger).pending.at(-1).reason, '实例已回收，空间删除未确认');
  ledger = recordReclaim(ledger, lanes[3].attemptId, { outputs: { instanceReclaimed: 'false', spaceDeleted: true } });
  assert.equal(ledger.lanes[3].state, 'failed');
  assert.equal(reclaimSummary(ledger).pending.at(-1).reason, '回收运行没有报告实例已回收');
  assert.throws(() => recordReclaim(ledger, uuid('0'), { error: 'x' }), /没有泳道/);
});
