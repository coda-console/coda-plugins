// 落地台账与「合并回看」（scripts/merge-log.mjs）：需求交付的脚本真跑（夹具同 deliver.test.mjs），回看脚本对着临时状态目录。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readWorkflow, workflowProblem } from '@coda-console/protocol/workflow';
import { append, entryOf, parseLog, readLog, report } from '../../../plugins/composer/scripts/merge-log.mjs';
import { fixture, member, passed, policy, preauth, ready, RUN, sha, snapshot } from './deliver-harness.mjs';
import { evaluateTyped } from './feel.mjs';

const released = r => ({ ...r, overrideReview: { head: r.head, kind: r.source === 'simple' ? 'simple' : 'overall' },
  reviewOverride: { by: 'agent', reworks: 2, reason: '只影响已淘汰的目录\n下一版删掉', openFindings: [{ level: 'must', title: '脚本读不到旧布局' }] } });
// at 往前第 back 个月（YYYY-MM）。
const month = (at, back = 0) => { const date = new Date(at); return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - back, 15)).toISOString().slice(0, 7); };
const logDir = f => join(f.root, 'state', 'merge-log');
const linesIn = dir => existsSync(dir) ? readdirSync(dir).sort().flatMap(name => readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean)) : [];
const entries = f => linesIn(logDir(f)).map(line => JSON.parse(line));
const tempDir = t => { const dir = mkdtempSync(join(tmpdir(), 'composer-merge-log-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };

// 两仓（coda、ui）登记并签署到「可以合并」：auto 是自动签署用的环境，不给就由 answer 那样的批准卡答复批准。
function signed(t, { coda = passed, ui = passed, options = { noProtectedChanges: true }, auto, answer = { responder: { kind: 'user' } } } = {}) {
  const f = fixture(t);
  f.discover(snapshot(member('ui', { projectId: 'p-ui', candidates: [{ id: 'p-ui', name: 'ui' }], head: sha('c') })));
  const a = f.add(coda(ready('simple-1'))), b = f.add(ui(ready('develop-1', { source: 'develop', project: 'p-ui', repo: 'github.com/acme/ui', number: 7, head: sha('c') })));
  assert.equal(f.register(`${a.runId}\n${b.runId}`, options).route, 'sign');
  f.sign({});
  if (auto) assert.equal(f.run('auto-approval', auto).outputs.route, 'merge');
  else assert.equal(f.answer('approval', { choice: 'approve', ...answer }, { MODE: 'options' }).route, 'merge');
  return f;
}
// 合并当前成员并做完它的合并后流程。
function mergeOne(f, env) {
  assert.equal(f.run('merge', env).outputs.route, 'hooks');
  if (f.run('hook-next').outputs.route === 'run') { f.run('hook-done', { RUNS: '[]' }); f.run('hook-next'); }
}

test('每合并一个仓恰好一条：字段取自交付台账；合并步骤重放、整理结果补记都不多记', t => {
  const f = signed(t), before = readFileSync(join(f.artifacts, 'deliver.json'), 'utf8');
  assert.deepEqual(entries(f), []);
  assert.equal(f.run('merge').outputs.route, 'hooks');
  const [first] = entries(f);
  assert.deepEqual(first, { v: 1, at: f.ledger().members[0].merge.observedAt, delivery: RUN, title: '跨仓需求', member: 'simple-1', name: 'coda',
    repo: 'github.com/acme/coda', pr: 1, url: 'https://github.com/acme/coda/pull/1', base: 'main', head: sha('a'), mergeCommit: f.ledger().members[0].merge.oid, origin: 'user' });
  assert.equal(f.run('merge').outputs.route, 'hooks');
  // PR 已合并、交付台账还停在合并前（记账落盘前中断）：再进合并步骤只对账。
  writeFileSync(join(f.artifacts, 'deliver.json'), before);
  assert.equal(f.run('merge').outputs.route, 'hooks');
  assert.equal(entries(f).length, 1);
  f.run('hook-next');
  mergeOne(f);
  assert.ok(!f.run('summary').outputs.text.includes('落地台账'));
  assert.deepEqual(entries(f).map(e => [e.name, e.pr]), [['coda', 1], ['ui', 7]]);
});

test('两条交付各记各的：同一状态目录、同一个合并提交，交付运行不同就是两条', t => {
  const dir = tempDir(t), merged = { id: 'simple-1', name: 'coda', ready: ready('simple-1'), merge: { oid: sha('d'), prHead: sha('a'), baseRef: 'main', observedAt: new Date().toISOString() } };
  for (const GITHUB_RUN_ID of ['delivery-1', 'delivery-2', 'delivery-1']) append(dir, entryOf({ GITHUB_RUN_ID, TITLE: '需求' }, merged));
  assert.deepEqual(linesIn(dir).map(line => JSON.parse(line).delivery), ['delivery-1', 'delivery-2']);
});

test('签署来历：合并策略记到期时间，预授权记放行的受保护范围，没有来历的记 unrecorded；带问题放行记理由、返工轮数与未关条目', t => {
  const env = policy({ overrides: true }), until = JSON.parse(env.CODA_PLUGIN_SETTINGS)['composer.mergePolicy'][0].until;
  const byPolicy = signed(t, { ui: released, auto: env });
  mergeOne(byPolicy, env);
  mergeOne(byPolicy, env);
  const [coda, ui] = entries(byPolicy);
  assert.deepEqual([coda.origin, coda.until, 'override' in coda, 'releasedScopes' in coda], ['merge-policy', until, false, false]);
  assert.deepEqual([ui.origin, ui.until, ui.override], ['merge-policy', until,
    { reason: '只影响已淘汰的目录\n下一版删掉', reworks: 2, openFindings: ['脚本读不到旧布局'] }]);

  const authorized = preauth({ values: { allowedScopes: ['dataMigration'] } });
  const byPreauth = signed(t, { options: { dataMigration: true }, auto: authorized });
  mergeOne(byPreauth, authorized);
  assert.deepEqual([entries(byPreauth)[0].origin, entries(byPreauth)[0].releasedScopes, 'until' in entries(byPreauth)[0]], ['preauthorization', ['dataMigration'], false]);

  const unrecorded = signed(t, { answer: {} });
  mergeOne(unrecorded);
  assert.equal(entries(unrecorded)[0].origin, 'unrecorded');
});

test('台账写不成不拦合并：没有状态目录或目录写不进，合并照常、出口不变，交付结果逐仓写明原因', t => {
  for (const [state, reason] of [[undefined, '这个版本的 Coda 没有提供插件状态目录（CODA_PLUGIN_STATE）'], ['file', 'ENOTDIR']]) {
    const f = signed(t);
    if (state) writeFileSync(join(f.root, state), '');
    const env = { CODA_PLUGIN_STATE: state && join(f.root, state) };
    const merged = f.run('merge', env);
    assert.equal(merged.outputs.route, 'hooks');
    assert.match(merged.stderr, /落地台账没写成/);
    assert.ok(f.ledger().members[0].merge);
    f.run('hook-next');
    mergeOne(f, env);
    const { text } = f.run('summary', env).outputs;
    assert.ok(text.includes('### 落地台账没写成（「合并回看」里可能查不到）\n- github.com/acme/coda PR #1：'), text);
    assert.ok(text.includes('- github.com/acme/ui PR #7：'), text);
    assert.ok(text.includes(reason), text);
  }
});

test('合并时没写成、整理结果时能写了：补上且结果里不提', t => {
  const f = signed(t);
  mergeOne(f, { CODA_PLUGIN_STATE: undefined });
  assert.deepEqual(entries(f), []);
  assert.ok(!f.run('summary').outputs.text.includes('落地台账'));
  assert.deepEqual(entries(f).map(e => [e.name, e.origin, e.title]), [['coda', 'user', '跨仓需求']]);
});

const NOW = Date.parse('2027-01-01T12:00:00Z');
const entry = (over = {}) => ({ v: 1, at: '2027-01-01T11:00:00.000Z', delivery: 'd1', title: '需求一', member: 'm', name: 'coda', repo: 'github.com/acme/coda', pr: 1,
  url: 'https://github.com/acme/coda/pull/1', base: 'main', head: sha('a'), mergeCommit: sha('b'), origin: 'merge-policy', until: '2027-01-02T00:00:00+08:00', ...over });

test('跨月重放：去重查到上月的那条，两个月以前的不查', t => {
  const at = '2027-02-01T00:00:01.000Z', now = new Date(at);
  for (const [earlier, expected] of [['2027-01-15T00:00:00.000Z', ['2027-01-15T00:00:00.000Z']], ['2026-12-15T00:00:00.000Z', ['2026-12-15T00:00:00.000Z', at]]]) {
    const dir = tempDir(t);
    writeFileSync(join(dir, `${earlier.slice(0, 7)}.jsonl`), `${JSON.stringify(entry({ at: earlier }))}\n`);
    append(dir, entry({ at }), now);
    assert.deepEqual(linesIn(dir).map(line => JSON.parse(line).at), expected);
  }
});

test('读不懂的行不算记过：缺到期时间的合并策略行，同一次合并再记会补一条读得懂的，之后不再多记', t => {
  const dir = tempDir(t), path = join(dir, '2027-01.jsonl'), broken = JSON.stringify(entry({ until: undefined }));
  writeFileSync(path, `${broken}\n`);
  for (let i = 0; i < 2; i++) append(dir, entry(), new Date(NOW));
  assert.equal(readFileSync(path, 'utf8'), `${broken}\n${JSON.stringify(entry())}\n`);
  assert.equal(report(readLog(dir), { hours: 24, all: false, now: NOW }), [
    '过去 24 小时自动合并了 1 个仓，属于 1 条交付，其中带问题放行 0 个。',
    '',
    '### 需求一',
    '2027-01-01 11:00 UTC',
    '',
    '- [acme/coda #1](https://github.com/acme/coda/pull/1) · `bbbbbbbbbbbb` · 合并策略（到期 2027-01-02T00:00:00+08:00）',
    '',
    '⚠ 台账里有 1 行读不懂，没有列出。',
  ].join('\n'));
});

test('追加时删掉 12 个月以前的月份文件，近的不动；上次只写了半行不连累下一条', t => {
  const dir = tempDir(t), now = new Date('2027-01-15T00:00:00Z');
  mkdirSync(dir, { recursive: true });
  for (const name of ['2025-11', '2025-12', '2026-01', '2026-12']) writeFileSync(join(dir, `${name}.jsonl`), '');
  writeFileSync(join(dir, 'notes.txt'), '');
  writeFileSync(join(dir, '2027-01.jsonl'), '{"v":1,"at":');
  append(dir, entry({ at: '2027-01-15T00:00:00.000Z' }), now);
  assert.deepEqual(readdirSync(dir).sort(), ['2026-01.jsonl', '2026-12.jsonl', '2027-01.jsonl', 'notes.txt']);
  assert.deepEqual(readFileSync(join(dir, '2027-01.jsonl'), 'utf8').split('\n').slice(1), [JSON.stringify(entry({ at: '2027-01-15T00:00:00.000Z' })), '']);
});

test('回看成文：按交付分组、新的在前，来历没有记录的不算自动合并、照样列出；all 连用户批准的一起列', () => {
  const list = [
    entry({ at: '2027-01-01T09:00:00.000Z' }),
    entry({ delivery: 'd2', title: '需求二', at: '2027-01-01T10:00:00.000Z', repo: 'github.com/acme/ui', pr: 7, url: 'https://github.com/acme/ui/pull/7', mergeCommit: sha('c'),
      origin: 'preauthorization', until: undefined, releasedScopes: ['dataMigration'], override: { reason: '理由', openFindings: ['条目'] } }),
    entry({ pr: 2, url: 'https://github.com/acme/coda/pull/2', at: '2027-01-01T11:00:00.000Z', origin: 'unrecorded', until: undefined,
      override: { reason: '只影响已淘汰的目录\n下一版删掉', reworks: 2, openFindings: ['脚本读不到旧布局'] } }),
    entry({ pr: 3, url: 'https://github.com/acme/coda/pull/3', at: '2027-01-01T08:00:00.000Z', origin: 'user' }),
    entry({ pr: 4, url: 'https://github.com/acme/coda/pull/4', at: '2026-12-31T11:59:59.000Z' }),
  ];
  assert.equal(report({ entries: list, unreadable: 0 }, { hours: 24, all: false, now: NOW }), [
    '过去 24 小时自动合并了 2 个仓，属于 2 条交付，其中带问题放行 1 个。',
    '另有 1 个仓的签署来历没有记录，单独标出。',
    '',
    '### 需求一',
    '2027-01-01 11:00 UTC',
    '',
    '- [acme/coda #2](https://github.com/acme/coda/pull/2) · `bbbbbbbbbbbb` · ⚠ 签署来历没有记录',
    '  - ⚠ 带问题放行（已返工 2 轮），主 Agent 的理由：',
    '    > 只影响已淘汰的目录',
    '    > 下一版删掉',
    '  - 未关条目：',
    '    - 脚本读不到旧布局',
    '- [acme/coda #1](https://github.com/acme/coda/pull/1) · `bbbbbbbbbbbb` · 合并策略（到期 2027-01-02T00:00:00+08:00）',
    '',
    '### 需求二',
    '2027-01-01 10:00 UTC',
    '',
    '- [acme/ui #7](https://github.com/acme/ui/pull/7) · `cccccccccccc` · 预授权，放行了受保护范围：需求内数据迁移与存储变更',
    '  - ⚠ 带问题放行，主 Agent 的理由：',
    '    > 理由',
    '  - 未关条目：',
    '    - 条目',
  ].join('\n'));
  const all = report({ entries: list, unreadable: 2 }, { hours: 25, all: true, now: NOW });
  assert.ok(all.startsWith('过去 25 小时自动合并了 3 个仓，属于 2 条交付，其中带问题放行 1 个。\n另有 1 个仓的签署来历没有记录，单独标出。\n另有你批准的 1 个一并列出。\n'), all);
  assert.ok(all.includes('pull/3) · `bbbbbbbbbbbb` · 用户批准'), all);
  assert.ok(all.includes('pull/4)'), all);
  assert.ok(all.endsWith('\n\n⚠ 台账里有 2 行读不懂，没有列出。'), all);
  assert.equal(report({ entries: [list[3]], unreadable: 0 }, { hours: 24, all: false, now: NOW }), '过去 24 小时没有自动合并。');
});

test('回看成文：只有来历没有记录的：第一行是没有自动合并，另行计数并列出', () => {
  const list = [entry({ origin: 'unrecorded', until: undefined, override: { reason: '理由', openFindings: ['条目'] } }),
    entry({ pr: 2, url: 'https://github.com/acme/coda/pull/2', at: '2027-01-01T10:00:00.000Z', origin: 'unrecorded', until: undefined })];
  assert.equal(report({ entries: list, unreadable: 0 }, { hours: 24, all: false, now: NOW }), [
    '过去 24 小时没有自动合并。',
    '另有 2 个仓的签署来历没有记录，单独标出。',
    '',
    '### 需求一',
    '2027-01-01 11:00 UTC',
    '',
    '- [acme/coda #1](https://github.com/acme/coda/pull/1) · `bbbbbbbbbbbb` · ⚠ 签署来历没有记录',
    '  - ⚠ 带问题放行，主 Agent 的理由：',
    '    > 理由',
    '  - 未关条目：',
    '    - 条目',
    '- [acme/coda #2](https://github.com/acme/coda/pull/2) · `bbbbbbbbbbbb` · ⚠ 签署来历没有记录',
  ].join('\n'));
});

test('回看成文：记录时间晚于现在的不计入时段，写明个数、单独列在最后；时间正好等于现在的算时段内', () => {
  const at = (hour, pr, over = {}) => entry({ at: `2027-01-01T${hour}:00:00.000Z`, pr, url: `https://github.com/acme/coda/pull/${pr}`, ...over });
  const list = [at('11', 1), at('13', 2), at('14', 3, { origin: 'user' })];
  const line = (pr, origin = '合并策略（到期 2027-01-02T00:00:00+08:00）') => `- [acme/coda #${pr}](https://github.com/acme/coda/pull/${pr}) · \`bbbbbbbbbbbb\` · ${origin}`;
  const head = '过去 24 小时自动合并了 1 个仓，属于 1 条交付，其中带问题放行 0 个。';
  const note = n => `另有 ${n} 个仓的记录时间晚于现在（机器时钟可能被往回调过），不计入上面的时段，单独列出。`;
  const group = ['', '### 需求一', '2027-01-01 11:00 UTC', '', line(1)];
  const section = ['', '### 记录时间晚于现在（不计入上面的时段）'];
  assert.equal(report({ entries: list, unreadable: 1 }, { hours: 24, all: false, now: NOW }),
    [head, note(1), ...group, ...section, '', '2027-01-01 13:00 UTC', '', line(2), '', '⚠ 台账里有 1 行读不懂，没有列出。'].join('\n'));
  assert.equal(report({ entries: list, unreadable: 0 }, { hours: 24, all: true, now: NOW }),
    [head, note(2), ...group, ...section, '', '2027-01-01 14:00 UTC', '', line(3, '用户批准'), '', '2027-01-01 13:00 UTC', '', line(2)].join('\n'));
  assert.equal(report({ entries: [list[0], list[2]], unreadable: 0 }, { hours: 24, all: false, now: NOW }), [head, ...group].join('\n'));
  assert.equal(report({ entries: [at('12', 1)], unreadable: 0 }, { hours: 24, all: false, now: NOW }),
    [head, '', '### 需求一', '2027-01-01 12:00 UTC', '', line(1)].join('\n'));
});

test('合并策略的条目要带能解析成时间的到期时间，否则读不懂；别的来历可以没有', () => {
  for (const until of [undefined, 1, '明天']) assert.deepEqual(parseLog(JSON.stringify(entry({ until }))), { entries: [], unreadable: 1 }, String(until));
  for (const origin of ['user', 'preauthorization']) assert.equal(parseLog(JSON.stringify(entry({ origin, until: undefined }))).entries.length, 1, origin);
});

// 对着状态目录 root 跑回看脚本。
function lookBack(root, env = {}) {
  const summary = join(root, 'summary'), script = fileURLToPath(new URL('../../../plugins/composer/scripts/merge-log.mjs', import.meta.url));
  writeFileSync(summary, '');
  const done = spawnSync(process.execPath, [script], { env: { ...process.env, CODA_PLUGIN_STATE: root, GITHUB_STEP_SUMMARY: summary, HOURS: '24', ALL: 'false', ...env }, encoding: 'utf8' });
  return { status: done.status, stderr: done.stderr, text: readFileSync(summary, 'utf8') };
}

test('回看脚本：成文要用的字段类型不对的行计入读不懂，其余照常列出', t => {
  const root = tempDir(t), at = new Date().toISOString(), override = { reason: '理由', openFindings: ['条目'] };
  const good = [entry({ at, override }), entry({ at, pr: 2, url: 'https://github.com/acme/coda/pull/2', origin: 'preauthorization', releasedScopes: ['dataMigration'] })];
  const bad = [{ delivery: 1 }, { title: 1 }, { repo: null }, { url: undefined }, { mergeCommit: undefined }, { origin: 1 }, { pr: '3' }, { override: null }, { override: {} },
    { override: { ...override, reason: 1 } }, { override: { ...override, openFindings: 'x' } }, { override: { ...override, openFindings: [1] } }, { releasedScopes: 'dataMigration' }]
    .map(over => entry({ at, pr: 3, ...over }));
  mkdirSync(join(root, 'merge-log'));
  writeFileSync(join(root, 'merge-log', `${at.slice(0, 7)}.jsonl`), [good[0], ...bad, good[1]].map(line => `${JSON.stringify(line)}\n`).join(''));
  const { status, stderr, text } = lookBack(root);
  assert.equal(status, 0, stderr);
  assert.ok(text.startsWith('过去 24 小时自动合并了 2 个仓，') && text.includes('pull/1)') && text.includes('pull/2)'), text);
  assert.ok(text.endsWith(`⚠ 台账里有 ${bad.length} 行读不懂，没有列出。\n`), text);
});

test('回看脚本与追加：日期、类别名、到期时间里的异常值和四种以外的来历只废掉那一行', t => {
  const root = tempDir(t), dir = join(root, 'merge-log'), at = new Date().toISOString(), path = join(dir, `${at.slice(0, 7)}.jsonl`), odd = { toString: null };
  const good = [entry({ at }), entry({ at, pr: 2, url: 'https://github.com/acme/coda/pull/2' })];
  mkdirSync(dir);
  for (const over of [{ at: odd }, { origin: 'preauthorization', releasedScopes: [odd] }, { origin: '__proto__' }, { origin: 'foo' }, { until: odd }]) {
    const bad = JSON.stringify(entry({ at, pr: 3, ...over }));
    writeFileSync(path, `${JSON.stringify(good[0])}\n${bad}\n${JSON.stringify(good[1])}\n`);
    const { status, stderr, text } = lookBack(root);
    assert.equal(status, 0, stderr);
    assert.ok(text.includes('pull/1)') && text.includes('pull/2)'), text);
    assert.ok(!text.includes('#3]') && text.endsWith('⚠ 台账里有 1 行读不懂，没有列出。\n'), text);
    const added = entry({ at, pr: 4 });
    append(dir, added);
    append(dir, added);
    assert.deepEqual(readFileSync(path, 'utf8').split('\n').slice(3), [JSON.stringify(added), '']);
  }
});

test('回看脚本：跨月读全部月份文件、读不懂的行计数；没有台账是没有记录；hours 不是正整数报错', t => {
  const root = tempDir(t), run = env => lookBack(root, env);
  assert.equal(run().text, '过去 24 小时没有自动合并。\n');
  const dir = join(root, 'merge-log'), at = new Date().toISOString(), last = month(at, 1);
  mkdirSync(dir);
  writeFileSync(join(dir, `${last}.jsonl`), `${JSON.stringify(entry({ at: `${last}-15T00:00:00.000Z` }))}\n坏行\n`);
  writeFileSync(join(dir, `${at.slice(0, 7)}.jsonl`), `${JSON.stringify(entry({ at, pr: 2 }))}\n\n{"v":2,"at":"${at}"}\n{"v":1}\n`);
  const day = run().text;
  assert.ok(day.startsWith('过去 24 小时自动合并了 1 个仓，') && day.endsWith('⚠ 台账里有 3 行读不懂，没有列出。\n'), day);
  assert.ok(run({ HOURS: '2000', ALL: 'true' }).text.startsWith('过去 2000 小时自动合并了 2 个仓，'));
  for (const HOURS of ['0', '-1', '1.5', 'abc', '']) {
    const bad = run({ HOURS });
    assert.deepEqual([bad.status, bad.text], [1, ''], HOURS);
    assert.match(bad.stderr, /须是正整数/);
  }
});

test('流程定义：合并回看手动发起、不检出代码；写台账的交付步骤都拿得到交付标题', async () => {
  const read = async name => {
    const xml = readFileSync(new URL(`../../../plugins/composer/.coda/workflows/${name}.bpmn`, import.meta.url), 'utf8');
    assert.equal(await workflowProblem(xml, name), null);
    const elements = (await readWorkflow(xml, name)).root.rootElements.find(e => e.$type === 'bpmn:Process').flowElements;
    return Object.fromEntries(elements.map(e => [e.id, e]));
  };
  const env = node => Object.fromEntries(node.extensionElements.values.filter(v => v.$type === 'coda:Env').map(v => [v.name, v.value]));
  const log = await read('merge-log'), deliver = await read('deliver');
  assert.ok(!log.start.eventDefinitions?.length);
  assert.deepEqual(env(log.report), { HOURS: '=inputs.hours', ALL: '=inputs.all' });
  for (const id of ['merge', 'reconcile-result', 'summary', 'register', 'acceptance-cleanup']) assert.equal(env(deliver[id]).TITLE, '=init.title', id);
  // 放弃的两条路径各自把补记结果带到结束输出。
  const unlogged = deliver.stopped.extensionElements.values.find(v => v.name === 'unlogged').value.slice(1);
  assert.equal(evaluateTyped(unlogged, { register: { route: 'stop', unlogged: '直接' } }), '直接');
  assert.equal(evaluateTyped(unlogged, { register: { route: 'cleanup' }, 'acceptance-cleanup': { unlogged: '回收后' } }), '回收后');
});

const declined = (over = {}) => ({ v: 1, kind: 'declined', at: '2027-01-01T11:00:00.000Z', run: 'p1', title: '块一', develop: 'dev1', finding: '#1', findingTitle: '漏了失败路径', reason: '', ...over });
const verification = (over = {}) => ({ v: 1, kind: 'verification', at: '2027-01-01T11:00:00.000Z', delivery: 'd1', title: '需求一', choice: 'yes', note: '', attachments: 0, ...over });

test('决定不改与验证结论写在同一本台账：读回原样，各按自己的键只记一次；字段不全、类别不认识的算读不懂', t => {
  const dir = tempDir(t), now = new Date(NOW);
  const recorded = [entry(), declined(), verification(), declined({ finding: '#2' }), declined({ run: 'p2' }), verification({ delivery: 'd2' })];
  for (const item of [...recorded, entry(), declined({ reason: '重放' }), verification({ choice: 'no' })]) append(dir, item, now);
  assert.deepEqual(readLog(dir), { entries: recorded, unreadable: 0 });

  const broken = [...['at', 'run', 'title', 'develop', 'finding', 'findingTitle', 'reason'].map(field => declined({ [field]: undefined })),
    ...['at', 'delivery', 'title', 'choice', 'note', 'attachments'].map(field => verification({ [field]: undefined })),
    verification({ choice: 'maybe' }), declined({ kind: 'other' })];
  assert.deepEqual(parseLog(broken.map(item => JSON.stringify(item)).join('\n')), { entries: [], unreadable: broken.length });
});

test('kind 不是缺省也不是认识的字符串：算读不懂、不抛错，同一文件里的正常行照常读出、照常去重', t => {
  const dir = tempDir(t), bad = [{ toString: null }, {}, ['verification'], 1, null].map(kind => JSON.stringify(verification({ delivery: 'bad', kind })));
  writeFileSync(join(dir, '2027-01.jsonl'), [...bad, JSON.stringify(entry()), JSON.stringify(verification()), ''].join('\n'));
  assert.deepEqual(readLog(dir), { entries: [entry(), verification()], unreadable: bad.length });
  for (const item of [entry(), verification(), declined()]) append(dir, item, new Date(NOW));
  assert.deepEqual(readLog(dir), { entries: [entry(), verification(), declined()], unreadable: bad.length });
});

test('合并回看只列合并行：混进新的两类，输出与读不懂的计数都不变', () => {
  const lines = items => parseLog(items.map(item => JSON.stringify(item)).join('\n'));
  const merges = [entry(), { v: 2 }], mixed = [declined(), ...merges, verification()];
  for (const all of [false, true]) {
    const options = { hours: 24, all, now: NOW };
    assert.equal(report(lines(mixed), options), report(lines(merges), options));
  }
});

test('真实环境验证：答复通过校验记一条、重放不多记；退回卡片的那次不记', t => {
  const f = fixture(t);
  assert.equal(f.answer('verify', { choice: 'no', note: '  ' }).route, 'verify');
  assert.deepEqual(entries(f), []);
  for (let i = 0; i < 2; i++) assert.equal(f.answer('verify', { choice: 'no', note: '登录页白屏', attachments: ['a.png', 'b.png'] }).route, 'done');
  const [{ at, ...written }, ...rest] = entries(f);
  assert.equal(new Date(at).toISOString(), at);
  assert.deepEqual([written, rest], [{ v: 1, kind: 'verification', delivery: RUN, title: '跨仓需求', choice: 'no', note: '登录页白屏', attachments: 2 }, []]);
  // 流程定义把交付标题交给这一步。
  const step = /<scriptTask id="verify-result"[\s\S]*?<\/scriptTask>/.exec(readFileSync(new URL('../../../plugins/composer/.coda/workflows/deliver.bpmn', import.meta.url), 'utf8'))[0];
  assert.ok(step.includes('<coda:env name="TITLE" value="=init.title" />'), step);
});

test('验证备注超过 4000 字截断并标明，没超的原样记', t => {
  for (const [length, expected] of [[4000, '验'.repeat(4000)], [4001, `${'验'.repeat(4000)}…（超过 4000 字，已截断）`]]) {
    const f = fixture(t);
    f.answer('verify', { choice: 'yes', note: '验'.repeat(length) });
    assert.equal(entries(f)[0].note, expected);
  }
});

test('验证结论写不成不拦收尾：没有状态目录或目录写不进，这一步照常走到结束、日志里写原因', t => {
  for (const [state, reason] of [[undefined, /CODA_PLUGIN_STATE/], ['file', /ENOTDIR/]]) {
    const f = fixture(t);
    if (state) writeFileSync(join(f.root, state), '');
    const result = f.run('verify', { RESPONSE: JSON.stringify({ choice: 'yes' }), CODA_PLUGIN_STATE: state && join(f.root, state) });
    assert.deepEqual([result.outputs.route, result.outputs.feedback], ['done', '']);
    assert.match(result.stderr, /落地台账没写成/);
    assert.match(result.stderr, reason);
  }
});
