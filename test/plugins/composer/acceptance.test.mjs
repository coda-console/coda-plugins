// 设备验收的纯逻辑（plugins/composer/scripts/acceptance.mjs）：备注解析、串行游标与三态结论、0 端实测守卫。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAcceptanceVerdict, currentAcceptanceCard, initAcceptance, matchesAcceptanceHeads, parseInstallNote, summarizeAcceptance,
  UNVERIFIED_REFUSAL, validateApprovalWithAcceptance } from '../../../plugins/composer/scripts/acceptance.mjs';

const sha = seed => seed.repeat(40).slice(0, 40);
const note = value => JSON.stringify(value);

// —— 1. 备注解析 ——

test('纯文本备注原样作为安装结果，默认单条「设备」验收项', () => {
  const text = '  github.com/acme/app 1111\nacme/web 2222  \n';
  assert.deepEqual(parseInstallNote(text, { mode: 'plain' }), { structured: false, installedText: text, installedLines: ['github.com/acme/app 1111', 'acme/web 2222'],
    items: [{ target: '设备', guide: '' }] });
  assert.deepEqual(parseInstallNote('', { mode: 'plain' }).items, [{ target: '设备', guide: '' }]);
});

const manifest = text => parseInstallNote(text, { mode: 'manifest' });

test('结构化备注支持 installed 数组或文本、items 默认值', () => {
  const parsed = manifest(note({ installed: ['acme/app 1111', ' ', 'acme/web 2222'], items: [{ target: 'Mac', guide: ' 打开设置页 ' }, { target: 'iPhone' }] }));
  assert.deepEqual(parsed, { structured: true, installedText: 'acme/app 1111\nacme/web 2222', installedLines: ['acme/app 1111', 'acme/web 2222'],
    items: [{ target: 'Mac', guide: '打开设置页' }, { target: 'iPhone', guide: '' }] });
  assert.deepEqual(manifest(note({ installed: 'a 1\nb 2' })).installedLines, ['a 1', 'b 2']);
  assert.deepEqual(manifest(note({})).items, [{ target: '设备', guide: '' }]);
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
    [note({ items: [{ target: 'Mac', code: 'x' }] }), /不认识的字段 code/],
  ];
  for (const [text, error] of cases) assert.match(manifest(text).error, error, text);
});

test('两种安装答复都拒绝已退役的 lane 字段，包括空值、逐端关闭、混合清单和额外键', () => {
  const target = { itemId: 'mac', guidePlan: { landing: '会话', action: '发送' } };
  const old = { attemptId: 'old', network: 'private-network' };
  for (const mode of ['plain', 'manifest']) {
    for (const value of [
      { lane: old }, { lane: null }, { lane: false, status: 'installed' },
      { installed: 'ok', items: [{ target: 'Mac' }, { target: 'iPhone', lane: false }] },
      { items: [{ target: 'Mac', lane: true }], extra: 'x' },
      { constructed: { targets: [target] }, lane: old }, { constructed: { targets: [target], lane: old } },
      { constructed: { targets: [{ ...target, lane: false }] } },
    ]) {
      const { error } = parseInstallNote(note(value), { mode });
      assert.match(error, /已退役.*lane.*普通清单.*constructed/);
      assert.doesNotMatch(error, /private-network/);
    }
    assert.equal(parseInstallNote(note({ items: [{ target: 'lane', guide: '打开 lane 记录' }] }), { mode }).items[0].target, 'lane');
  }
});

test('普通清单在两个入口同样校验，纯文本和无关 JSON 仍可用「已装好」提交', () => {
  const braces = '{"status":"installed"}\ngithub.com/acme/app 1111';
  const plain = parseInstallNote(braces, { mode: 'plain' });
  assert.deepEqual(plain, { structured: false, installedText: braces, installedLines: ['{"status":"installed"}', 'github.com/acme/app 1111'],
    items: [{ target: '设备', guide: '' }] });
  // 非 JSON、不是对象、空对象、有清单以外的键：原样按纯文本读。
  for (const text of ['{"status":"installed"}', ' {} ', '[1]', '"acme/app 1111"', '{ 坏', note({ installed: ['acme/app 1111'], status: 'installed' })]) {
    const parsed = parseInstallNote(text, { mode: 'plain' });
    assert.deepEqual([parsed.structured, parsed.installedText, parsed.items], [false, text, [{ target: '设备', guide: '' }]], text);
  }
  const both = note({ installed: ['acme/app 1111'], items: [{ target: 'iPhone', guide: '登录' }, { target: 'Mac' }] });
  assert.deepEqual(parseInstallNote(`  ${both}\n`, { mode: 'plain' }), manifest(both));
  assert.equal(manifest(both).structured, true);
  assert.deepEqual(manifest(both).items.map(i => i.target), ['iPhone', 'Mac']);
  for (const [value, error] of [[{ items: [] }, /非空数组/],
    [{ installed: ['acme/app 1111'], items: [{ target: 'Mac', guide: '1\n2\n3\n4' }] }, /items\[0\]\.guide 超过 3 行上限/]]) {
    assert.match(parseInstallNote(note(value), { mode: 'plain' }).error, error, note(value));
  }
  for (const [text, error] of [['github.com/acme/app 1111', /验收清单不是合法的 JSON/], ['{ 坏', /验收清单不是合法的 JSON/], ['[1]', /备注须为 JSON 对象/],
    [note({ status: 'installed' }), /不认识的字段 status/], [note({ installed: 3 }), /installed/]]) {
    assert.match(manifest(text).error, error, text);
  }
  assert.equal(manifest(note({ installed: ['acme/app 1111'] })).structured, true);
  assert.equal(manifest(note({ item: [] })).error, '备注有不认识的字段 item');
});

test('guide 至多 3 行：换行统一成 \\n、去掉首尾空白后计数（中间空行也算一行），超出时指明是哪一项；CRLF 与 LF 同样计数', () => {
  const guides = guide => manifest(note({ items: [{ target: 'Mac' }, { target: 'iPhone', guide }] }));
  assert.equal(guides('打开设置\n切到账户页\n看头像').items[1].guide, '打开设置\n切到账户页\n看头像', '恰好 3 行');
  assert.equal(guides('\n\n 打开设置\n切到账户页\n看头像 \n\n').items[1].guide, '打开设置\n切到账户页\n看头像', '首尾空行不计');
  assert.equal(guides('打开设置\r\n切到账户页\r\n看头像').items[1].guide, '打开设置\n切到账户页\n看头像', 'CRLF 3 行');
  assert.equal(guides('打开设置\r切到账户页\r看头像').items[1].guide, '打开设置\n切到账户页\n看头像', 'CR 3 行');
  for (const text of ['打开设置\n切到账户页\n看头像\n退出', '打开设置\r\n切到账户页\r\n看头像\r\n退出', '打开设置\n\n切到账户页\n看头像', '1\r2\n3\r\n4']) {
    assert.equal(guides(text).error, 'items[1].guide 超过 3 行上限', JSON.stringify(text));
  }
  assert.equal(manifest(note({ items: [{ target: 'Mac', guide: 'a\nb\nc\nd' }] })).error, 'items[0].guide 超过 3 行上限');
});

// —— 2. 游标 ——

const heads = [{ repo: 'acme/app', commit: sha('1') }, { repo: 'acme/web', commit: sha('2') }];
const items = targets => targets.map(target => ({ target, guide: '' }));

test('单端：标题不带序号，yes 直接 passed，没有字段', () => {
  let state = initAcceptance({ heads, installedText: 'acme/app 1', items: items(['Mac']) });
  assert.deepEqual(currentAcceptanceCard(state), { index: 1, total: 1, target: 'Mac', guide: '', heading: '设备验收 · Mac' });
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
  assert.deepEqual(currentAcceptanceCard(step.state), { index: 2, total: 2, target: 'iPhone', guide: '', heading: '设备验收（2/2 · iPhone）' });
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

test('构造式计划独立提交，不能夹带 lane 或自报安装清单，纯文本入口也不能绕过', () => {
  const constructed = { targets: [{ platform: 'mac', itemId: 'm', guidePlan: { landing: '会话', action: '发送' } }] };
  for (const mode of ['plain', 'manifest']) {
    assert.deepEqual(parseInstallNote(note({ constructed }), { mode }).constructed, constructed);
    for (const extra of [{ lane: {} }, { lane: null }, { items: [] }, { installed: '自报' }]) {
      assert.match(parseInstallNote(note({ constructed, ...extra }), { mode }).error, /constructed/);
    }
    assert.match(parseInstallNote(note({ constructed: { targets: [] } }), { mode }).error, /目标/);
  }
});
