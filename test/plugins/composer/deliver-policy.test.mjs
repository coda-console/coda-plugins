// 需求交付的合并策略（设置 composer.mergePolicy）：自动签署的第二种授权来历。脚本真跑，夹具同 deliver.test.mjs。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { manifestProblem } from '@coda-console/protocol/validate';
import { allowedScopesOf, allowsOverrides, digestOf, MERGE_POLICY, mergePolicy, preauthorization, startProblem } from '../../../plugins/composer/scripts/deliver-lib.mjs';
import { fixture, joiner, later, member, passed, patchReads, policy, preauth, ready, setting, sha, snapshot } from './deliver-harness.mjs';

const checked = { noProtectedChanges: true };
const HELD = '你在批准卡上选过「暂不合并」，之后的签署都由你批准';
const blockedBy = reason => `合并策略有效，但这次仍需你批准：${reason}。`;
const DECLINED = '合并策略有效，但你拒绝过这次交付的预授权卡，这次仍需你批准。';
const released = r => ({ ...r, overrideReview: { head: r.head, kind: r.source === 'simple' ? 'simple' : 'overall' },
  reviewOverride: { by: 'agent', reason: '只影响已淘汰的目录', openFindings: [{ level: 'must', title: '脚本读不到旧布局' }] } });
const deciding = (items, unknown = []) => r => ({ ...passed(r), ownerDecisions: { head: r.head, items, unknown } });
const merges = f => f.calls().filter(c => c[0] === 'gh' && c[2] === 'merge').length;

// 两仓（simple 的 coda、develop 的 ui）登记好、列完候选，停在整理批准卡之前；plain 是没设策略、没出预授权卡时的批准卡。
function toSign(t, { coda = passed, ui = passed, hooks = {}, options = checked } = {}) {
  const f = fixture(t);
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const a = f.add(coda(ready('simple-1'))), b = f.add(ui(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') })));
  const note = `${a.runId}\n${b.runId}`;
  assert.equal(f.register(note, options).route, 'sign');
  return { f, a, b, note, plain: f.sign(hooks), card: env => f.run('sign-card', env).outputs };
}
function signed(t, options, env = policy()) {
  const made = toSign(t, options);
  assert.equal(made.card(env).route, 'auto');
  assert.equal(made.f.run('auto-approval', env).outputs.route, 'merge');
  return made;
}
// 合并当前成员并做完它的合并后流程，返回下一步。
function mergeOne(f, env) {
  assert.equal(f.run('merge', env).outputs.route, 'hooks');
  f.run('hook-next');
  f.run('hook-done', { RUNS: '[]' });
  return f.run('hook-next').outputs.route;
}
// 出批准卡、卡顶是 notice、其余与没设策略时逐字相同；自动签署也不写。
function asks({ f, plain, card }, env, notice, why) {
  const shown = card(env);
  assert.deepEqual([shown.route, shown.body, shown.options], ['approve', `${notice}\n${plain.body}`, plain.options], why);
  assert.equal(f.run('auto-approval', env).outputs.route, 'sign', why);
  assert.equal(f.ledger().approvals.length, 0, why);
}
const NO_CARD = '这次按没有预授权处理：没有收到你的有效预授权。现在再去答那张卡，只对以后的签署有效，不改这一次。';

test('清单里的设置声明：至多一行的列表，默认空，能整值写入；说明写清用途、留空关闭、7 天上限、只对本人开工生效、不放行受保护范围', () => {
  const dir = fileURLToPath(new URL('../../../plugins/composer', import.meta.url)), manifest = JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'));
  assert.equal(manifestProblem(manifest, dir), null);
  const { type, items, default: empty, description } = manifest.contributes.configuration.properties['composer.mergePolicy'];
  assert.deepEqual([type, empty, items.required, Object.entries(items.properties).map(([id, column]) => [id, column.type, column.default])],
    ['array', [], ['until'], [['until', 'string', undefined], ['overrides', 'boolean', false]]]);
  for (const text of ['自动签署并合并', '留空即关闭', '最长 7 天', '只对你本人开工的交付生效', '不放行受保护范围']) assert.ok(description.includes(text), text);
});

test('策略状态：没有、读不懂、已过期、超限、有效，边界按到期时刻与 7 天算；overrides 不写按关', () => {
  const now = Date.parse('2027-01-01T00:00:00Z'), state = value => mergePolicy(value, now).state, until = '2027-01-02T00:00:00Z';
  for (const value of [undefined, null, []]) assert.equal(state(value), 'none');
  for (const value of ['x', { until }, [{ until }, { until }], [null], [[]], [{}], [{ until: 5 }], [{ until: [until] }], [{ until: { until } }], [{ until: null }], [{ until: '' }], [{ until: 'tomorrow' }], [{ until: '2027-01-02' }], [{ until: '2027-01-02T00:00:00' }],
    [{ until: '2027-13-02T00:00:00Z' }], [{ until: '2027-01-01T24:00:00Z' }], [{ until: '2027-01-01T23:60:00Z' }], [{ until: '2027-01-01T23:59:60Z' }], [{ until: '2027-01-02T00:00:00+24:00' }],
    [{ until: '2027-01-02T00:00:00+08:60' }], [{ until, overrides: 'true' }], [{ until, overrides: null }], [{ until, extra: 1 }]]) assert.equal(state(value), 'unreadable', JSON.stringify(value));
  for (const [end, expected] of [['2026-12-31T23:59:59Z', 'expired'], ['2027-01-01T00:00:00Z', 'expired'], ['2027-01-01T08:00:00+08:00', 'expired'], ['2027-01-01T08:01+08:00', 'valid'],
    ['2027-01-08T00:00:00Z', 'valid'], ['2027-01-08T00:00:00.001Z', 'tooLong']]) assert.equal(state([{ until: end }]), expected, end);
  // 不存在的日期不进位成有效时间；闰日照常。
  for (const [at, end, expected] of [['2027-02-27T00:00:00Z', '2027-02-30T00:00:00Z', 'unreadable'], ['2027-02-27T00:00:00Z', '2027-02-29T12:00:00+08:00', 'unreadable'], ['2028-02-27T00:00:00Z', '2028-02-29T12:00:00+08:00', 'valid'],
    ['2027-04-29T00:00:00Z', '2027-04-31T00:00:00Z', 'unreadable']]) assert.equal(mergePolicy([{ until: end }], Date.parse(at)).state, expected, end);
  assert.deepEqual(mergePolicy([{ until }], now), { state: 'valid', until, overrides: false });
  assert.deepEqual(mergePolicy([{ until, overrides: true }], now), { state: 'valid', until, overrides: true });
});

test('开工来历只认 user，「不是本人」与「宿主没提供」分开说；策略来历按 overrides 判带问题放行、受保护范围恒为空', () => {
  assert.equal(startProblem({ CODA_RUN_START: 'user' }), '');
  for (const CODA_RUN_START of ['other', 'User', 'true']) assert.match(startProblem({ CODA_RUN_START }), /不是你本人开工/);
  for (const env of [{}, { CODA_RUN_START: '' }]) assert.match(startProblem(env), /没有提供开工来历/);
  for (const [overrides, expected] of [[true, true], [false, false], ['true', false]]) assert.equal(allowsOverrides({ kind: MERGE_POLICY, until: later(), overrides }), expected);
  assert.deepEqual(allowedScopesOf({ kind: MERGE_POLICY, until: later(), overrides: true }), []);
});

test('预授权卡三态：有效授权；明确拒绝（本人答不预授权，或任务被拒绝）；其余都按没答', () => {
  const state = env => { const { origin, declined } = preauthorization(env); return origin ? 'valid' : declined ? 'declined' : 'unanswered'; };
  assert.equal(state(preauth()), 'valid');
  assert.equal(state(preauth({ choice: 'decline' })), 'declined');
  // 宿主拒绝任务时留下的形状：没有 choice 与 responder。
  for (const answer of [{ result: 'rejected' }, { result: 'rejected', note: '不要' }]) assert.equal(state(preauth({}, { PREAUTH: JSON.stringify(answer) })), 'declined');
  for (const env of [preauth({}, { PREAUTH: '' }), preauth({}, { PREAUTH: 'null' }), preauth({}, { PREAUTH: '{' }), preauth({ choice: 'decline', responder: { kind: 'agent' } }), preauth({ result: 'cancelled' }),
    preauth({}, { PREAUTH_ATTEMPT: '' }), preauth({ choice: 'decline' }, { PREAUTH_OFFERED: '' })]) assert.equal(state(env), 'unanswered', JSON.stringify(env));
});

test('条件全满足：按合并策略自动签署并合并两仓，来历记 merge-policy、不进 payload，交付结果写明策略到期时间；没有合并后流程时照样核对候选', t => {
  const env = policy(), until = JSON.parse(env.CODA_PLUGIN_SETTINGS)['composer.mergePolicy'][0].until;
  const { f, plain } = signed(t, { hooks: { 'simple-1': [{ ...joiner('deploy', '部署'), default: true }] } }, env), [approval] = f.ledger().approvals;
  assert.ok(plain.body.startsWith('**交付**：'));
  assert.deepEqual(approval.origin, { kind: 'merge-policy', until, overrides: false });
  assert.ok(!('origin' in approval.payload));
  assert.equal(approval.payloadDigest, digestOf(approval.payload));
  assert.deepEqual(approval.payload.members.map(m => m.selected), [[{ workflow: 'deploy', inputs: {} }], []]);
  // 签署落盘后重放不重复写。
  assert.equal(f.run('auto-approval', env).outputs.route, 'merge');
  assert.equal(f.ledger().approvals.length, 1);
  assert.equal(mergeOne(f, env), 'merge');
  assert.equal(f.run('merge', env).outputs.route, 'hooks');
  assert.equal(f.run('hook-next').outputs.only, '[]', '自动签署的核对一次候选');
  f.run('hook-done', { RUNS: '[]' });
  f.run('hook-next');
  assert.equal(f.ledger().state, 'done');
  assert.ok(f.run('summary').outputs.text.endsWith(`\n### 批准\n- 第 1 阶段（coda、ui）：按合并策略自动合并（策略到期 ${until}）`));
});

test('策略不成立时出批准卡并写明：已过期、超过 7 天、读不懂、不是本人开工、宿主没有提供开工来历', t => {
  const made = toSign(t), past = later(-1), far = later(8), row = JSON.parse(policy().CODA_PLUGIN_SETTINGS)['composer.mergePolicy'];
  for (const [why, env, notice] of [
    ['已过期', policy({ until: past }), `合并策略已在 ${past} 到期，这次按没有合并策略处理。`],
    ['超过 7 天', policy({ until: far }), `合并策略的设置写得不对（到期时间 ${far} 超过现在起 7 天），这次按没有合并策略处理。`],
    ['时间没带时区', policy({ until: '2027-01-02T00:00:00' }), '合并策略的设置写得不对（until 不是有效的带时区时间），这次按没有合并策略处理。'],
    ['时间包在数组里', policy({ until: [later()] }), '合并策略的设置写得不对（until 不是有效的带时区时间），这次按没有合并策略处理。'],
    ['两行', policy({}, setting([...row, ...row])), '合并策略的设置写得不对（只能写一行，列是 until 与 overrides），这次按没有合并策略处理。'],
    ['开工来历是 other', policy({}, { CODA_RUN_START: 'other' }), '合并策略有效，但这次交付不是你本人开工的，这次仍需你批准。'],
    ['没有 CODA_RUN_START', policy({}, { CODA_RUN_START: undefined }), '合并策略有效，但这个版本的 Coda 没有提供开工来历，不能确认是你本人开工的，这次仍需你批准。'],
  ]) asks(made, env, notice, why);
});

const NO_POLICY = '没有设置合并策略，这次由你批准。';

test('没设策略、本人开工：批准卡顶写明；出过预授权卡但没答的接在它的说明后面', t => {
  const made = toSign(t);
  assert.ok(made.plain.body.startsWith('**交付**：'));
  for (const env of [{ CODA_RUN_START: 'user' }, policy({}, setting(null)), policy({}, setting([])), policy({}, { CODA_PLUGIN_SETTINGS: '{}' })]) asks(made, env, NO_POLICY, env.CODA_PLUGIN_SETTINGS);
  asks(made, { ...preauth({}, { PREAUTH: '' }), CODA_RUN_START: 'user' }, `${NO_CARD}\n${NO_POLICY}`, '没答预授权卡');
});

test('没设策略、旧版宿主没有开工来历：批准卡与没有这个功能时逐字相同', t => {
  const { plain, card } = toSign(t);
  for (const env of [{}, setting(null), setting([])]) assert.deepEqual(card(env), plain);
});

test('没设策略、不是本人开工：批准卡与没有这个功能时逐字相同', t => {
  const { plain, card } = toSign(t);
  assert.deepEqual(card({ ...setting([]), CODA_RUN_START: 'other' }), plain);
});

test('策略有效但成员条件不满足：缺当前提交的评审通过、带问题放行、放行评审不是当前提交、有本人决定项、说不清有没有，都出批准卡写明', t => {
  const stale = r => ({ ...released(r), overrideReview: { head: sha('d'), kind: 'overall' } });
  for (const [why, ui, reason, row] of [
    ['没有评审通过', r => r, 'ui PR #7 没有评审通过的证据'],
    ['评审的是别的提交', r => passed(r, { head: sha('9') }), `ui PR #7 评审通过的是 ${sha('9').slice(0, 12)}，不是要合并的 ${sha('c').slice(0, 12)}`],
    ['overrides 关着', released, 'ui PR #7 没有评审通过的证据；ui PR #7 评审要求修改，是主 Agent 带问题放行的'],
    ['放行评审不是当前提交', stale, 'ui PR #7 缺少与当前提交一致的有效评审和放行记录，或评审结论冲突', { overrides: true }],
    ['有本人决定项', deciding(['骨架计数 12 → 14']), 'ui PR #7 有 1 项留给你决定的改动', { overrides: true }],
    ['说不清', deciding([], ['检查没跑完']), 'ui PR #7 说不清有没有留给你决定的改动（检查没跑完）', { overrides: true }],
  ]) asks(toSign(t, { ui }), policy(row), blockedBy(reason), why);
});

test('策略不放行受保护范围：报备了任何类别、或没勾排除，都出批准卡写明', t => {
  for (const [options, reason] of [
    [{ dataMigration: true }, '本波涉及合并策略不放行的受保护范围：需求内数据迁移与存储变更'],
    [{ protocolMajor: true }, '本波涉及协议大版本升级，固定须本人批准'],
    [{}, '登记时未排除须本人批准的改动（数据迁移、协议大版本、对外人的授权、更新通道等），也没有报备涉及哪些受保护类别'],
  ]) asks(toSign(t, { options }), policy({ overrides: true }), blockedBy(reason), JSON.stringify(options));
});

test('策略有效但 GitHub 检查没过或读不到：出批准卡写明；签署时再判没过就交给用户，这一阶段不再自动', t => {
  for (const [checks, reason] of [['fail', 'ui PR #7 的 GitHub 检查现在不是全部通过'], ['down', 'ui PR #7 的 GitHub 检查读不到：HTTP 502: Bad Gateway']]) {
    const made = toSign(t), { f, b, plain, card } = made, env = policy();
    assert.equal(card(env).route, 'auto');
    f.files.prs[b.pr.url].checks = checks;
    asks(made, env, blockedBy(reason), checks);
    f.files.prs[b.pr.url].checks = 'pass';
    assert.deepEqual(card(env), { ...plain, body: `${blockedBy(reason)}\n${plain.body}` }, '记下的原因不再重判');
  }
});

test('拒绝过预授权卡：策略有效也出批准卡，两种说明都写；没答或没出卡不妨碍策略', t => {
  const made = toSign(t);
  for (const answer of [{ result: 'rejected' }, JSON.parse(preauth({ choice: 'decline' }).PREAUTH)]) {
    asks(made, { ...preauth({}, { PREAUTH: JSON.stringify(answer) }), ...policy() }, `${NO_CARD}\n${DECLINED}`, answer.result);
  }
  // 上面自动签署没签成，那一阶段已交给机主：没答的另起一次交付。
  const unanswered = { ...preauth({}, { PREAUTH: '' }), ...policy() }, other = toSign(t);
  assert.equal(other.card(unanswered).route, 'auto');
  assert.equal(other.f.run('auto-approval', unanswered).outputs.route, 'merge');
  assert.equal(other.f.ledger().approvals[0].origin.kind, 'merge-policy');
  // 卡没答、策略又过期：两种说明都写。
  const until = later(-1);
  asks(made, { ...unanswered, ...policy({ until }) }, `${NO_CARD}\n合并策略已在 ${until} 到期，这次按没有合并策略处理。`, '没答又过期');
});

// 整理批准卡判了自动，自动签署这一步授权来历没了：[情况, 判自动时的环境, 自动签署时的环境, 这时的卡顶, 来历恢复后的环境, 恢复后的卡顶]。
const lost = () => {
  const past = later(-1), unanswered = { ...preauth({}, { PREAUTH: '' }), ...policy() }, again = reason => `自动签署前再看时${reason}`;
  return [
    ['清掉', policy(), policy({}, setting([])), NO_POLICY, policy(), blockedBy(again('合并策略已经清掉'))],
    ['过期', policy(), policy({ until: past }), `合并策略已在 ${past} 到期，这次按没有合并策略处理。`, policy(), blockedBy(again(`合并策略已在 ${past} 到期`))],
    ['拒绝预授权卡', unanswered, { ...unanswered, ...preauth({ choice: 'decline' }) }, `${NO_CARD}\n${DECLINED}`, unanswered, `${NO_CARD}\n${blockedBy(again('你拒绝过这次交付的预授权卡'))}`],
    ['没答预授权卡又清掉，之后才答预授权', unanswered, { ...unanswered, ...setting([]) }, `${NO_CARD}\n${NO_POLICY}`, preauth(), `已预授权，但这次仍需你批准：${again('没有收到你的有效预授权；合并策略已经清掉')}。`],
  ];
};

test('判了自动、签署前授权来历没了：这一阶段交给机主，来历恢复也不再自动，卡顶写明当时哪一条不成立；重放结果一样', t => {
  for (const [why, env, gone, now, back, notice] of lost()) {
    const { f, plain, card } = toSign(t);
    assert.equal(card(env).route, 'auto', why);
    assert.equal(f.run('auto-approval', gone).outputs.route, 'sign', why);
    const { revision, stages: [{ handedBack }] } = f.ledger();
    assert.deepEqual([handedBack?.revision, handedBack?.attempt], [revision, '1'], why);
    assert.deepEqual(card(gone), { ...plain, body: `${now}\n${plain.body}` }, why);
    assert.deepEqual(card(back), { ...plain, body: `${notice}\n${plain.body}` }, why);
    assert.equal(f.run('auto-approval', back).outputs.route, 'sign', why);
    assert.deepEqual([f.ledger().approvals, f.ledger().stages[0].handedBack], [[], handedBack], why);
  }
});

test('签署前授权来历没了、交给机主之后：退回登记再登记，策略有效时照常自动签署', t => {
  const { f, a, b, note, card } = toSign(t), env = policy();
  assert.equal(card(env).route, 'auto');
  assert.equal(f.run('auto-approval', policy({}, setting([]))).outputs.route, 'sign');
  assert.equal(card(env).route, 'approve');
  assert.equal(f.answer('approval', { choice: 'approve', options: {} }, { MODE: 'options' }).route, 'merge');
  f.files.prs[a.pr.url].mergeable = 'CONFLICTING';
  assert.equal(f.run('merge', env).outputs.route, 'collect');
  for (const r of [a, b]) f.add({ ...r, attempt: 2 });
  assert.equal(f.register(note, checked).route, 'sign');
  f.sign({});
  assert.equal(card(env).route, 'auto');
  assert.equal(f.run('auto-approval', env).outputs.route, 'merge');
  assert.equal(f.ledger().approvals.at(-1).origin.kind, 'merge-policy');
});

test('选过「暂不合并」：重新登记后策略有效也由用户批准；已按策略签署的，合并前也作废', t => {
  const { f, note, card } = toSign(t), env = policy();
  assert.equal(f.answer('approval', { choice: 'stop' }, { MODE: 'options', RUN_ATTEMPT: '1' }).route, 'collect');
  assert.equal(f.register(note, checked).route, 'sign');
  const plain = f.sign({});
  asks({ f, plain, card }, env, blockedBy(HELD), '同一轮');
  asks({ f, plain, card }, { ...env, RUN_ATTEMPT: '2' }, blockedBy(HELD), '续跑');

  // 台账里已有「暂不合并」时，落盘的策略签署也不沿用。
  const { f: going } = signed(t);
  writeFileSync(join(going.artifacts, 'deliver.json'), JSON.stringify({ ...going.ledger(), deferred: { attempt: '1', preauthAttempt: '' } }));
  assert.equal(going.run('merge', env).outputs.route, 'collect');
  assert.equal(merges(going), 0);
  assert.ok(going.run('context').outputs.text.includes(`${HELD}。${VOID}`));
});

test('overrides 开着：带当前提交评审凭据与放行记录的成员自动签署，签署内容含放行记录，交付结果列出放行明细', t => {
  const env = policy({ overrides: true }), { f } = signed(t, { ui: released }, env), [{ origin, payload }] = f.ledger().approvals;
  assert.equal(origin.overrides, true);
  assert.deepEqual(payload.members.map(m => [m.reviewOverride?.reason ?? null, m.overrideReview?.kind ?? null]), [[null, null], ['只影响已淘汰的目录', 'overall']]);
  mergeOne(f, env);
  mergeOne(f, env);
  const { text } = f.run('summary').outputs;
  assert.ok(text.includes(`（coda、ui）：按合并策略自动合并（策略到期 ${origin.until}），允许主 Agent 带问题放行\n  - https://github.com/acme/ui/pull/7`), text);
  for (const part of ['只影响已淘汰的目录', '脚本读不到旧布局']) assert.ok(text.includes(part), part);
});

// 签署后、合并前策略不再成立的几种情况：[情况, 现在的环境, 原因]。签署都靠 overrides。
const lapses = () => {
  const past = later(-1), far = later(8);
  return [
    ['清掉', policy({}, setting([])), '合并策略已经清掉'],
    ['过期', policy({ until: past, overrides: true }), `合并策略已在 ${past} 到期`],
    ['关掉 overrides', policy({ overrides: false }), '合并策略现在不允许带问题放行（ui 是主 Agent 带问题放行的）'],
    ['超限', policy({ until: far, overrides: true }), `合并策略的设置写得不对（到期时间 ${far} 超过现在起 7 天）`],
    ['读不懂', policy({ until: 'x', overrides: true }), '合并策略的设置写得不对（until 不是有效的带时区时间）'],
    ['不是本人开工', policy({ overrides: true }, { CODA_RUN_START: 'other' }), '这次交付不是你本人开工的'],
  ];
};
const VOID = '本阶段是按合并策略自动签署的，这次签署作废：请重新登记剩余成员并签署。';

test('签署之后、合并之前策略清掉、过期、关掉 overrides、超限、读不懂或不是本人开工：都作废签署、退回登记写明原因，一个不合并', t => {
  for (const [why, env, reason] of lapses()) {
    const { f } = signed(t, { ui: released }, policy({ overrides: true }));
    assert.equal(f.run('merge', env).outputs.route, 'collect', why);
    const l = f.ledger();
    assert.deepEqual([l.state, l.approvals, merges(f)], ['collecting', [], 0], why);
    assert.ok(f.run('context').outputs.text.includes(`${reason}。${VOID}`), why);
  }
});

// 不真等：每次读检查把脚本的时钟拨快 40 秒，一个成员读两次；策略还剩 60 秒，读之前有效、读完已到期。
const slowReads = f => patchReads(f, 'const { now } = Date; Date.now = () => now() + 40_000; return spawnSync(bin, args, options);');
const minute = () => { const until = later(60 / 86_400); return { until, env: policy({ until }), reason: `合并策略在读 GitHub 检查期间到期（${until}）` }; };

test('签署时读 GitHub 检查期间策略到期：不落签署，交回出批准卡写明是读检查期间到期的', t => {
  const { f, plain, card } = toSign(t), { env, reason } = minute(), asked = { ...plain, body: `${reason}，这次按没有合并策略处理。\n${plain.body}` };
  assert.deepEqual(card({ ...env, ...slowReads(f) }), asked, '整理批准卡时到期');
  assert.equal(card(env).route, 'auto');
  assert.equal(f.run('auto-approval', { ...env, ...slowReads(f) }).outputs.route, 'sign');
  assert.deepEqual([f.ledger().approvals, f.ledger().stages[0].handedBack.reason], [[], reason]);
  // 交回后策略已真的到期：原因照旧。
  const path = join(f.root, 'clock.mjs');
  writeFileSync(path, 'const { now } = Date; Date.now = () => now() + 120_000;');
  assert.deepEqual(card({ ...env, NODE_OPTIONS: `--import=${path}` }), asked);
  // 同样的读法，没跨过到期时间照常签署。
  const { f: g } = toSign(t);
  assert.equal(g.run('auto-approval', { ...policy(), ...slowReads(g) }).outputs.route, 'merge');
});

test('合并前读 GitHub 检查期间策略到期：不写合并意图、不发合并命令，作废签署退回登记写明原因', t => {
  const { f } = signed(t), { env, reason } = minute();
  assert.equal(f.run('merge', { ...env, ...slowReads(f) }).outputs.route, 'collect');
  const l = f.ledger();
  assert.deepEqual([l.state, l.approvals, l.members.map(m => m.intent ?? null), merges(f)], ['collecting', [], [null, null], 0]);
  assert.ok(f.run('context').outputs.text.includes(`${reason}。${VOID}`));
  const { f: g } = signed(t);
  assert.equal(g.run('merge', { ...policy(), ...slowReads(g) }).outputs.route, 'hooks');
});

test('第一个仓已合并、第二个仓合并前策略失效：已合并的与它的签署保留，剩下的退回登记', t => {
  for (const [why, env, reason] of lapses().slice(0, 3)) {
    const { f, b } = signed(t, { ui: released }, policy({ overrides: true }));
    assert.equal(mergeOne(f, policy({ overrides: true })), 'merge', why);
    assert.equal(f.run('merge', env).outputs.route, 'collect', why);
    const l = f.ledger();
    assert.deepEqual([l.state, l.members.map(m => Boolean(m.merge)), l.approvals.length, merges(f)], ['collecting', [true, false], 1, 1], why);
    assert.ok(f.run('context').outputs.text.includes(`${reason}。${VOID}`), why);
    assert.equal(f.register(b.runId, checked).route, 'sign', why);
  }
  // 签署没靠 overrides 的，关着照常合并；待合并成员的 GitHub 检查仍重验。
  const { f, b } = signed(t);
  assert.equal(mergeOne(f, policy()), 'merge');
  f.files.prs[b.pr.url].checks = 'fail';
  assert.equal(f.run('merge', policy()).outputs.route, 'collect');
  assert.ok(f.run('context').outputs.text.includes(`ui PR #7 的 GitHub 检查现在不是全部通过。${VOID}`));
});

test('签署靠 overrides、带问题放行的仓已合并，之后关掉 overrides：剩下的仓不合并，退回登记点名那个仓；只重新登记它就能再按策略自动签署并合并', t => {
  const on = policy({ overrides: true }), off = policy(), { f, b } = signed(t, { coda: released }, on);
  assert.equal(mergeOne(f, on), 'merge');
  const [{ merge }] = f.ledger().members;
  assert.equal(f.run('merge', off).outputs.route, 'collect');
  const l = f.ledger();
  assert.deepEqual([l.state, l.members.map(m => m.merge ?? null), l.approvals.length, merges(f)], ['collecting', [merge, null], 1, 1]);
  assert.ok(f.run('context').outputs.text.includes(`合并策略现在不允许带问题放行（coda 是主 Agent 带问题放行的）。${VOID}`));

  assert.equal(f.register(b.runId, checked).route, 'sign');
  f.sign({});
  assert.equal(f.run('sign-card', off).outputs.route, 'auto');
  assert.equal(f.run('auto-approval', off).outputs.route, 'merge');
  const { origin, payload } = f.ledger().approvals.at(-1);
  assert.deepEqual([origin.overrides, payload.members.map(m => m.run)], [false, [b.runId]]);
  assert.equal(f.run('merge', off).outputs.route, 'hooks');
  assert.equal(merges(f), 2);
});

test('预授权有效时用预授权：来历是 preauthorization，合并前不看策略；预授权被条件挡住也不改用策略', t => {
  const env = { ...policy({ overrides: true }), ...preauth() }, { f } = signed(t, {}, env);
  assert.equal(f.ledger().approvals[0].origin.kind, 'preauthorization');
  assert.equal(f.run('merge', { RUN_ATTEMPT: '1' }).outputs.route, 'hooks');
  asks(toSign(t, { ui: released }), env, '已预授权，但这次仍需你批准：ui PR #7 没有评审通过的证据；ui PR #7 评审要求修改，是主 Agent 带问题放行的。', '普通预授权');
});

test('原地续跑后按当时的环境重验：策略仍有效就接着合并（读不到轮次也不算作废），已失效就退回登记', t => {
  for (const RUN_ATTEMPT of ['3', '']) assert.equal(signed(t).f.run('merge', policy({}, { RUN_ATTEMPT })).outputs.route, 'hooks');
  const { f } = signed(t);
  assert.equal(f.run('merge', policy({}, { RUN_ATTEMPT: '3', ...setting([]) })).outputs.route, 'collect');
  assert.equal(merges(f), 0);
});

test('登记成员的提醒与勾选项开关：只在策略有效且本人开工时给出', t => {
  const { f } = toSign(t), at = env => { const { text, mergePolicy: on } = f.run('context', env).outputs; return [on, text.includes('合并策略有效：逐仓核对后勾选「已逐仓排除须本人批准的改动」（noProtectedChanges）才会自动签署')]; };
  assert.deepEqual(at(policy()), ['true', true]);
  for (const env of [{}, policy({}, { CODA_RUN_START: 'other' }), policy({}, { CODA_RUN_START: undefined }), policy({ until: later(-1) })]) assert.deepEqual(at(env), ['false', false]);
});
