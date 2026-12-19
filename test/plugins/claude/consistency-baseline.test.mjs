// The committed baseline of Claude's consistency check (consistency/baseline, made by consistency.test.mjs) and its mapping, without
// HVF: every gap G1–G11 has an entry whose status is that of the differences attributed to it, the probes the catalog asks two turns
// of are two turns or not applicable with a reason, and resource tools' differences are G4's.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { attribute, baselineHolds } from '../consistency.mjs';

const read = name => JSON.parse(readFileSync(new URL(`./consistency/${name}`, import.meta.url)));

test('基线报告对 G1–G11 各有条目，状态取自归给它的差异，未覆盖的写明原因，Markdown 与 JSON 同出', () => {
  baselineHolds(new URL('./consistency/', import.meta.url));
});

test('映射：跨轮探测是两轮，存盘恢复标为不适用并写明原因，用到的工具都是录到的工具声明里的', () => {
  const { probes } = read('mapping.json'), report = read('baseline/report.json');
  assert.equal(probes['cross-turn.background'].turns.length, 2);
  assert.match(probes['persist.snapshot-restore'].unsupported, /transparent-stdio[\s\S]*--resume/);
  // Each tool a step calls is declared by one side or the other (its declaration differs, so the report has it), but for the
  // resource tools, which neither side declares and mcp.resources calls to show just that.
  const declared = new Set(report.differences.filter(item => item.probe === 'declare.first-turn' && item.path.startsWith('/tools/'))
    .map(item => item.path.split('/')[2]));
  const called = new Set(Object.values(probes).flatMap(entry => [entry.steps ?? [], ...entry.turns ?? []].flat(2)).map(call => call.name));
  assert.deepEqual([...called].filter(name => !declared.has(name)).sort(), ['ListMcpResourcesTool', 'ReadMcpResourceTool']);
});

test('归属：资源类工具的声明或调用结果一侧不同，归 G4，G4 观察到差异', () => {
  const report = read('baseline/report.json'), gaps = read('gaps.json');
  const declared = { probe: 'declare.first-turn', category: 'declarations', request: 'declare.first-turn#0', path: '/tools/ListMcpResourcesTool',
    local: { description: 'Lists available resources from configured MCP servers.', schema: {} }, borrowed: null, absent: 'borrowed', repeats: 1, class: 'fix' };
  const called = { probe: 'mcp.resources', category: 'mcp', request: 'mcp.resources#1', path: '/messages/131/parts/0/content',
    local: '[]', borrowed: '<tool_use_error>Error: No such tool available: ListMcpResourcesTool.</tool_use_error>', repeats: 1, class: 'fix' };
  for (const extra of [[declared], [called], [declared, called]]) {
    const { coverage, differences } = attribute({ ...report, differences: [...report.differences, ...extra] }, gaps);
    assert.deepEqual(differences.slice(-extra.length).map(item => item.gap), extra.map(() => 'G4'));
    const g4 = report.coverage.find(row => row.gap === 'G4');
    assert.deepEqual(coverage.find(row => row.gap === 'G4'), { ...g4, status: 'differs', fix: g4.fix + extra.length });
    assert.equal(coverage.find(row => row.gap === 'G3').fix, report.coverage.find(row => row.gap === 'G3').fix);
  }
});
