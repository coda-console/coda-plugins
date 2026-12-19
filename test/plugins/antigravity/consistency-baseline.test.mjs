// The committed baseline of Antigravity's consistency check (consistency/baseline, made by consistency.test.mjs) and what it is
// made and held to with, without HVF: every gap G1–G11 has an entry whose status is that of the differences attributed to it, an
// uncovered one says why, and the ratchet lets only fewer 「待修」 by.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { annotate, attribute, baselineHolds, GAPS, movesConfined, ratchet, redact, settle } from '../consistency.mjs';

const read = name => JSON.parse(readFileSync(new URL(`./consistency/${name}`, import.meta.url)));

test('基线报告对 G1–G11 各有条目，状态取自归给它的差异，未覆盖的写明原因，Markdown 与 JSON 同出', () => {
  baselineHolds(new URL('./consistency/', import.meta.url));
});

test('改名、删除探测：路径引号括起、只动本次运行目录里的夹具；越出本次运行目录时拒绝执行', async () => {
  await movesConfined(new URL('./consistency/', import.meta.url));
});

test('脱敏只在身份上下文里换账号与短主机名：账号、主机是常见英文词时，还原成这个身份的基线脱敏后原样回到基线，不添待修', () => {
  const committed = readFileSync(new URL('./consistency/baseline/report.json', import.meta.url), 'utf8'), tmp = '/private/tmp';
  for (const user of ['root', 'user', 'fix', 'tester']) {
    const machine = { host: 'rig.local', user, home: user === 'root' ? '/root' : `/Users/${user}` };
    const raw = JSON.parse(committed.replaceAll('<TMPDIR>', tmp).replaceAll('<hostname>', machine.host).replaceAll('<user>', user));
    const written = redact(raw, [`${tmp}/agy-consistency-<tmp>`, `${tmp}/agy-consistency-lender-<tmp>`], machine);
    assert.deepEqual(ratchet(JSON.parse(committed), written), [], user);
    assert.equal(JSON.stringify(written, null, 2) + '\n', committed, user);
  }
});

test('脱敏：账号、主机名与工具参数名或常见词同名时，整份基线还原成这个身份再脱敏，原样回到基线，不添待修', () => {
  const committed = readFileSync(new URL('./consistency/baseline/report.json', import.meta.url), 'utf8'), tmp = '/private/tmp';
  for (const [host, user] of [['agent.local', 'agent'], ['rig', 'root'], ['rig.local', 'user'], ['box.local', 'fix'], ['agent', 'tester']]) {
    const machine = { host, user, home: user === 'root' ? '/root' : `/Users/${user}` };
    const raw = JSON.parse(committed.replaceAll('<TMPDIR>', tmp).replaceAll('<hostname>', host).replaceAll('<user>', user));
    const written = redact(raw, [`${tmp}/agy-consistency-<tmp>`, `${tmp}/agy-consistency-lender-<tmp>`], machine);
    assert.deepEqual(ratchet(JSON.parse(committed), written), [], JSON.stringify(machine));
    assert.equal(JSON.stringify(written, null, 2) + '\n', committed, JSON.stringify(machine));
  }
});

test('脱敏：主机名不带点（Linux 出借机常见，如 rig）时，hostname 与 uname 探测的基线回放脱敏后原样回到基线，不添待修', () => {
  const committed = readFileSync(new URL('./consistency/baseline/report.json', import.meta.url), 'utf8'), tmp = '/private/tmp';
  const machine = { host: 'rig', user: 'tester', home: '/Users/tester' }, probes = ['command.hostname', 'command.uname'];
  const only = report => ({ ...report, differences: report.differences.filter(item => probes.includes(item.probe)) });
  const raw = JSON.parse(committed.replaceAll('<TMPDIR>', tmp).replaceAll('<hostname>', machine.host).replaceAll('<user>', machine.user));
  const written = redact(only(raw), [`${tmp}/agy-consistency-<tmp>`], machine);
  assert.deepEqual(ratchet(only(JSON.parse(committed)), written), []);
  assert.deepEqual(written, only(JSON.parse(committed)));
});

test('tty 探测只报设备种类，不报本次分到的伪终端编号：编号不同输出相同，not a tty 与退出码照旧', () => {
  const { CommandLine } = read('mapping.json').probes['terminal.tty'].steps[0].args;
  const tty = fake => spawnSync('/bin/sh', ['-c', `tty() { ${fake}; }; ${CommandLine}`], { encoding: 'utf8' });
  assert.deepEqual(['echo /dev/ttys000', 'echo /dev/ttys017', 'echo "not a tty"; return 1'].map(fake => tty(fake)).map(({ stdout, status }) => [stdout, status]),
    [['/dev/ttys\n', 0], ['/dev/ttys\n', 0], ['not a tty\n', 1]]);
  assert.doesNotMatch(readFileSync(new URL('./consistency/baseline/report.json', import.meta.url), 'utf8'), /\/dev\/tty[a-z]*\d/);
});

test('棘轮：按探测、位置、缺失侧与两侧取值整体比，待修只许比基线少', () => {
  const fix = (probe, path, local, borrowed) => ({ probe, request: `${probe}#0`, path, local, borrowed, class: 'fix' });
  const baseline = { differences: [fix('a', '/system/0', 'x', 'old'), fix('a', '/system/0', 'x', 'old'), fix('b', '/toolOrder', [1], [2]),
    { ...fix('c', '/tools/x', 'p', 'q'), class: 'boundary' }] };
  const key = item => JSON.stringify([item.probe, item.path, null, item.local, item.borrowed]);
  assert.deepEqual(ratchet(baseline, baseline), []);
  assert.deepEqual(ratchet(baseline, { differences: [fix('a', '/system/0', 'x', 'old')] }), []);
  assert.deepEqual(ratchet(baseline, { differences: [] }), []);
  // Another request or line of the same difference is the same difference.
  assert.deepEqual(ratchet(baseline, { differences: [{ ...fix('b', '/toolOrder', [1], [2]), request: 'b#3', lines: { local: 9, borrowed: 9 } }] }), []);
  assert.deepEqual(ratchet(baseline, { differences: [1, 2, 3].map(() => fix('a', '/system/0', 'x', 'old')) }),
    [{ key: key(fix('a', '/system/0', 'x', 'old')), baseline: 2, now: 3 }]);
  // A new value where an old one was, even one for one, is a new 「待修」.
  const changed = fix('a', '/system/0', 'x', 'new');
  assert.deepEqual(ratchet(baseline, { differences: [fix('a', '/system/0', 'x', 'old'), changed] }), [{ key: key(changed), baseline: 0, now: 1 }]);
  // So is a boundary turned 「待修」, or the same values in another probe.
  assert.deepEqual(ratchet(baseline, { differences: [fix('c', '/tools/x', 'p', 'q'), fix('d', '/toolOrder', [1], [2])] }),
    [{ key: key(fix('c', '/tools/x', 'p', 'q')), baseline: 0, now: 1 }, { key: key(fix('d', '/toolOrder', [1], [2])), baseline: 0, now: 1 }]);
});

test('归属：每条差异归一个 G，状态只按归给它的差异定，未覆盖的不许有差异', () => {
  const row = (gap, status = 'differs') => ({ gap, covered: ['p'], status, fix: 9, boundary: 0 });
  const report = { coverage: GAPS.map(gap => row(gap, gap === 'G2' ? 'uncovered' : 'differs')),
    differences: [{ probe: 'p', path: '/system/0', local: 'a\r', borrowed: 'a', class: 'fix' },
      { probe: 'p', path: '/messages/1/parts/0/content/output', local: 'Created At: <time>+08:00', borrowed: 'Created At: <time>Z', class: 'fix' },
      { probe: 'mcp.x', path: '/tools/t', local: null, borrowed: 1, absent: 'local', class: 'fix' }] };
  const rules = [{ gap: 'G9', match: { only: 'line-endings' } }, { gap: 'G8', match: { only: 'time-zone' } }, { gap: 'G3', match: { probe: 'mcp.*', path: '/tools/**', absent: 'local' } }];
  const { coverage, differences } = attribute(report, { rules, uncovered: ['G10'] });
  assert.deepEqual(differences.map(item => item.gap), ['G9', 'G8', 'G3']);
  assert.deepEqual(Object.fromEntries(coverage.map(row => [row.gap, `${row.status}:${row.fix}`])), { G1: 'same:0', G2: 'uncovered:0', G3: 'differs:1',
    G4: 'same:0', G5: 'same:0', G6: 'same:0', G7: 'same:0', G8: 'differs:1', G9: 'differs:1', G10: 'uncovered:0', G11: 'same:0' });
  assert.throws(() => attribute(report, { rules: rules.slice(1) }), /1 条差异归不到任何 G/);
  assert.throws(() => attribute(report, { rules, uncovered: ['G9'] }), /G9 未覆盖，却有 1 条差异归给它/);
});

test('报告补充说明：未覆盖的差距没有说明时拒绝', () => {
  const report = { coverage: GAPS.map(gap => ({ gap, status: gap === 'G5' ? 'uncovered' : 'same', fix: 0, boundary: 0 })) };
  assert.throws(() => annotate(report, '', {}), /未覆盖却没有说明：G5/);
  const { report: noted, markdown } = annotate(report, '# 报告\n', { G5: '只有 Claude 有' });
  assert.deepEqual(noted.gapNotes, { G5: '只有 Claude 有' });
  assert.match(markdown, /\| G5 \| 未覆盖 \| 只有 Claude 有 \|/);
});

test('归属：资源类工具的声明或调用结果一侧不同，归 G4，G4 观察到差异', () => {
  const report = read('baseline/report.json'), gaps = read('gaps.json');
  const declared = { probe: 'declare.first-turn', category: 'declarations', request: 'declare.first-turn#0', path: '/tools/list_resources',
    local: { description: 'Lists the available resources from an MCP server.', schema: {} }, borrowed: null, absent: 'borrowed', repeats: 1, class: 'fix' };
  const called = { probe: 'mcp.resources', category: 'mcp', request: 'mcp.resources#2', path: '/messages/124/parts/0/content/error',
    local: 'Encountered error in tool execution: mcp server does not support resources', borrowed: 'Encountered error in tool execution: resources/list: method not found', repeats: 1, class: 'fix' };
  for (const extra of [[declared], [called], [declared, called]]) {
    const { coverage, differences } = attribute({ ...report, differences: [...report.differences, ...extra] }, gaps);
    assert.deepEqual(differences.slice(-extra.length).map(item => item.gap), extra.map(() => 'G4'));
    assert.deepEqual(coverage.find(row => row.gap === 'G4'), { ...report.coverage.find(row => row.gap === 'G4'), status: 'differs', fix: extra.length });
    assert.equal(coverage.find(row => row.gap === 'G3').fix, report.coverage.find(row => row.gap === 'G3').fix);
  }
});

test('收尾：一轮失败（如 session/load 被拒）后入口非零退出，收尾照样跑完，抛出的是这一轮自己的错误', async () => {
  // As agent-layer's record() runs a side: its turns, then close() in a finally.
  const record = async side => { try { await side.turn('persist.snapshot-restore/2', { probe: 'persist.snapshot-restore', index: 1 }); } finally { await side.close(); } };
  const refused = new Error('session/load: {"code":-32603,"message":"load refused"}');
  const exit = () => assert.equal(1, 0, '入口以非零退出码结束');
  const cleaned = [];
  await assert.rejects(record(settle({ turn: async () => { throw refused; }, end: async () => exit(), cleanup: () => cleaned.push('failed turn') })),
    error => error === refused);
  // Without a failed turn, how it ended still counts.
  await assert.rejects(record(settle({ turn: async () => {}, end: async () => exit(), cleanup: () => cleaned.push('ended non-zero') })), /入口以非零退出码结束/);
  await record(settle({ turn: async () => {}, end: async () => {}, cleanup: () => cleaned.push('passed') }));
  assert.deepEqual(cleaned, ['failed turn', 'ended non-zero', 'passed']);
});
