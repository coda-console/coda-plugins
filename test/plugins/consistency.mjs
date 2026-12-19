// The plugin side of the consistency check (agent-layer lend/consistency/README.md「插件侧接入」), shared by every agent's check:
// what a run needs and the skip reason naming what is missing, each difference attributed to the gap (G1–G11) it shows and each
// gap's status from those, the agent's notes on the gaps, and the ratchet holding a new report's 「待修」 to the committed baseline's.
import { existsSync, realpathSync } from 'node:fs';
import { hostname, tmpdir, userInfo } from 'node:os';

export const GAPS = Array.from({ length: 11 }, (_, i) => `G${i + 1}`);

// What a run of the check lacks here, as the other lend E2E tests skip: Apple Silicon (HVF), the Layer release, the agent-layer
// checkout, the backend sources, the agent's own program.
export function missing(program) {
  return [
    (process.platform !== 'darwin' || process.arch !== 'arm64') && 'Apple Silicon（HVF）',
    !process.env.LEND_E2E_RELEASE && 'LEND_E2E_RELEASE（Layer 发布目录）',
    !process.env.CODA_TEST_AGENT_LAYER && 'CODA_TEST_AGENT_LAYER（agent-layer 检出的根目录）',
    !process.env.CODA_TEST_CODA_BACKEND && 'CODA_TEST_CODA_BACKEND（Coda 的 backend 目录）',
    !existsSync(program) && program,
  ].filter(Boolean);
}

const escape = text => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
// A path pattern as the report writes paths (JSON Pointer): `*` one segment, `**` any number of them.
const glob = pattern => new RegExp(`^${pattern.replace(/^\//, '').split('/')
  .map(s => s === '**' ? '(?:/[^/]*)*' : '/' + escape(s).replace(/\*/g, '[^/]*')).join('')}$`);
const text = value => typeof value === 'string' ? value : JSON.stringify(value) ?? '';
// Two values that differ only in what `only` names: `line-endings`, the local one with `\r` before its line ends (a terminal's) and
// none in the other; `time-zone`, the times of one with a UTC offset where the other has `Z`.
const ONLY = {
  'line-endings': (local, borrowed) => typeof local === 'string' && local.includes('\r') && local.replace(/\r/g, '') === borrowed,
  'time-zone': (local, borrowed) => typeof local === 'string' && local !== borrowed && local.replace(/<time>[+-]\d\d:\d\d/g, '<time>Z') === borrowed,
};

// A rule's test of a difference. `match`: all of its keys hold — `probe` (`*` any), `path` (a path pattern), `absent`, `local`,
// `borrowed` (regular expressions on the value, a non-string value as JSON), `either` (one on either value), `only` (ONLY).
function matcher(match) {
  const keys = Object.keys(match ?? {});
  const known = ['probe', 'path', 'absent', 'local', 'borrowed', 'either', 'only'];
  if (!keys.length || keys.some(key => !known.includes(key))) throw new Error(`归属规则的 match 须非空，键只能是 ${known.join('、')}：${JSON.stringify(match)}`);
  if (match.only && !ONLY[match.only]) throw new Error(`归属规则的 only 只认 ${Object.keys(ONLY).join('、')}`);
  const probe = match.probe && new RegExp(`^${escape(match.probe).replace(/\*/g, '.*')}$`);
  const path = match.path && glob(match.path), local = match.local && new RegExp(match.local), borrowed = match.borrowed && new RegExp(match.borrowed);
  const either = match.either && new RegExp(match.either);
  return item => (!probe || probe.test(item.probe ?? '')) && (!path || path.test(item.path)) && (!match.absent || item.absent === match.absent)
    && (!local || local.test(text(item.local))) && (!borrowed || borrowed.test(text(item.borrowed)))
    && (!either || either.test(text(item.local)) || either.test(text(item.borrowed))) && (!match.only || ONLY[match.only](item.local, item.borrowed));
}

// The report with each difference's gap (`gap`, the first of `rules` — `[{ gap, match }]` — it matches) and the coverage table made
// of those: a gap that no probe ran, or that `uncovered` names (a gap the probes that ran cannot show, as a scenario the offline run
// has not), is `uncovered`; else `differs` with differences of its own, `same` without; `fix` and `boundary` count its own only.
// A difference no rule takes, or one taken for an uncovered gap, throws: no difference is left out of the table.
export function attribute(report, { rules, uncovered = [] }) {
  const tests = rules.map(rule => {
    if (!GAPS.includes(rule.gap)) throw new Error(`归属规则的 gap 须是 G1–G11：${rule.gap}`);
    return { gap: rule.gap, test: matcher(rule.match) };
  });
  const differences = report.differences.map(item => ({ ...item, gap: tests.find(rule => rule.test(item))?.gap ?? null }));
  const lost = differences.filter(item => !item.gap);
  if (lost.length) throw new Error(`${lost.length} 条差异归不到任何 G，例如：${lost.slice(0, 5).map(item => `${item.probe} ${item.path}`).join('；')}`);
  const coverage = report.coverage.map(row => {
    const own = differences.filter(item => item.gap === row.gap);
    const fix = own.filter(item => item.class === 'fix').length, boundary = own.length - fix;
    if (row.status === 'uncovered' || uncovered.includes(row.gap)) {
      if (own.length) throw new Error(`${row.gap} 未覆盖，却有 ${own.length} 条差异归给它`);
      return { ...row, covered: [], status: 'uncovered', fix: 0, boundary: 0 };
    }
    return { ...row, status: own.length ? 'differs' : 'same', fix, boundary };
  });
  return { ...report, coverage, differences };
}

// The report with the agent's notes on each gap (`notes`: { G<n>: text }), as `gapNotes`, and its Markdown with a section of them:
// why a gap is uncovered, or what its status leaves out. Every uncovered gap must have one.
export function annotate(report, md, notes) {
  const lacking = report.coverage.filter(row => row.status === 'uncovered' && !notes[row.gap]).map(row => row.gap);
  if (lacking.length) throw new Error(`未覆盖却没有说明：${lacking.join('、')}`);
  const STATUS = { same: '无差异', differs: '观察到差异', uncovered: '未覆盖' };
  const lines = ['', '## G1–G11 说明（插件侧）', '', '| 差距 | 观察 | 说明 |', '| --- | --- | --- |',
    ...report.coverage.map(row => `| ${row.gap} | ${STATUS[row.status]}${row.status === 'differs' ? `（待修 ${row.fix}，边界 ${row.boundary}）` : ''} | ${(notes[row.gap] ?? '—').replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`)];
  return { report: { ...report, gapNotes: Object.fromEntries(GAPS.filter(gap => notes[gap]).map(gap => [gap, notes[gap]])) }, markdown: md + lines.join('\n') + '\n' };
}

// The 「待修」 of `report` beyond `baseline`'s, as a whole: probe, path, the side it is absent from and both values, counted (one
// probe may hold the same one more than once). A fix the baseline does not have — a new value where an old one was included — or
// more of one than it has fails; one gone is fine. An empty list is a pass. Compare reports written the same way (both redacted).
export function ratchet(baseline, report) {
  const count = ({ differences }) => {
    const counts = new Map();
    for (const item of differences) if (item.class === 'fix') {
      const key = JSON.stringify([item.probe, item.path, item.absent ?? null, item.local ?? null, item.borrowed ?? null]);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };
  const before = count(baseline);
  return [...count(report)].filter(([key, now]) => now > (before.get(key) ?? 0)).map(([key, now]) => ({ key, baseline: before.get(key) ?? 0, now }));
}

// A side's session as agent-layer's `record()` runs it, `turn` and `close` (in its `finally`): `close()` runs `end()` (which may
// check how the side ended, as its exit code) and then `cleanup()`, whatever `end()` did; after a turn that failed, what `end()`
// throws is dropped, so the error `record()` reports is the turn's own, not one its failure caused.
export function settle({ turn, end, cleanup }) {
  let failed = false;
  return {
    async turn(...args) {
      try { return await turn(...args); } catch (error) { failed = true; throw error; }
    },
    async close() {
      try { await end(); } catch (error) { if (!failed) throw error; } finally { await cleanup(); }
    },
  };
}

// A report as committed (JSON or Markdown text): this machine's temporary directory, host name and user name written as
// `<TMPDIR>`, `<hostname>`, `<user>`. The ratchet compares the report of a run redacted the same way.
export function redact(text) {
  const user = userInfo().username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replaceAll(realpathSync(tmpdir()), '<TMPDIR>').replaceAll(hostname(), '<hostname>').replace(new RegExp(`\\b${user}\\b`, 'g'), '<user>');
}
