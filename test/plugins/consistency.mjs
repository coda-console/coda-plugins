// The plugin side of the consistency check (agent-layer lend/consistency/README.md「插件侧接入」), shared by every agent's check:
// what a run needs and the skip reason naming what is missing, each difference attributed to the gap (G1–G11) it shows and each
// gap's status from those, the agent's notes on the gaps, and the ratchet holding a new report's 「待修」 to the committed baseline's;
// and what both sides of every agent are run with: the tools loaded, a project machine, an ACP session opened as the backend opens
// one, the sandbox of the local side, and the run of both sides twice, compared, reported and held to the baseline.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { backendProject } from './lend-backend.mjs';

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

// What a run uses: agent-layer's lend/consistency (CODA_TEST_AGENT_LAYER), and the backend's own code (CODA_TEST_CODA_BACKEND) for
// Coda's session instructions and how it gives them. `native` is the instructions of a session on this machine.
export async function toolkit() {
  const from = path => import(join(process.env.CODA_TEST_AGENT_LAYER, 'lend/consistency', path));
  const backend = path => import(join(process.env.CODA_TEST_CODA_BACKEND, 'src', path));
  const [{ record, writeFixtures }, { compare, loadBoundaries }, { builtinRules, loadRules }, { builtinCatalog, plan }, { trigger }, { markdown },
    { sessionInstructions }, { borrowedWorkspaceContext }, { clientCapabilities, instructionsBlock, systemPrompt, takesInstructions }] = await Promise.all([
    from('run.mjs'), from('compare.mjs'), from('normalize.mjs'), from('plan.mjs'), from('recorder.mjs'), from('report.mjs'),
    backend('components/session-config/client-instructions.mjs'), backend('components/session-config/borrowed-workspace-context.mjs'),
    backend('domain/agent-protocol.mjs')]);
  return { record, writeFixtures, compare, loadBoundaries, builtinRules, loadRules, builtinCatalog, plan, trigger, markdown,
    borrowedWorkspaceContext, clientCapabilities, instructionsBlock, systemPrompt, takesInstructions, native: sessionInstructions('') };
}

// The sandbox-exec profile of a local side: no keychain, none of the real HOME's `denied` directories (the agent's own
// configuration), no network but loopback (the unix sockets of the backend's MCP shim allowed).
export const sandbox = denied => ['(version 1) (allow default)', '(deny process-exec (literal "/usr/bin/security"))',
  '(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc") (global-name "com.apple.SecurityServer") (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent"))',
  ...[...denied, 'Library/Keychains'].map(path => `(deny file-read* file-write* (subpath "${join(homedir(), path)}"))`),
  '(deny network*) (allow network-outbound (remote ip "localhost:*")) (allow network-bind (local ip "localhost:*")) (allow network-inbound (local ip "localhost:*"))',
  '(allow network-outbound (remote unix-socket))'].join(' ');

// A minimal ACP client: requests asked of it are answered "method not found" (neither side asks one here: the local session skips
// permissions, the lent one has them decided where it runs); `log()` what the process said on its standard error. `close()` ends
// its input, and after 20 s kills the entry's whole process group (spawned `detached`); closing again only waits for that end.
export function acp(child) {
  let stderr = '', id = 0;
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000); });
  const waiting = new Map();
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method && message.id !== undefined) return send({ id: message.id, error: { code: -32601, message: 'not supported by this client' } });
    if (message.method) return;
    const asked = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) asked?.reject(new Error(`${asked.method}: ${JSON.stringify(message.error)}\n${stderr}`));
    else asked?.resolve(message.result);
  });
  lines.on('close', () => { for (const asked of waiting.values()) asked.reject(new Error(`${asked.method}: 入口已退出\n${stderr}`)); });
  const closed = once(child, 'close');
  return {
    log: () => stderr,
    ask(method, params) {
      const asked = { method, ...Promise.withResolvers() };
      waiting.set(++id, asked);
      send({ id, method, params });
      return asked.promise;
    },
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 20_000);
      const [code, signal] = await closed;
      clearTimeout(timer);
      return { code, signal };
    },
  };
}

// A project machine for one run: `<tmp>/<prefix>XXXXXX` its HOME (`${home}` of a mapping), `checkout` in it with the plan's
// fixtures, a Coda backend with the session's MCP server. `ephemeral`: the random suffix and the project's ID.
export async function projectMachine(t, kit, prefix, fixtures) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const machine = await backendProject(t, scratch, { coda: true });
  await kit.writeFixtures(machine.checkout, fixtures);
  return { scratch, machine, ephemeral: [basename(scratch).slice(prefix.length), machine.projectId] };
}

// The backend's instructions for a borrowed session (session-config/service.mjs `instructions`): its own, then the project machine's
// workspace, as the runtime declared the checkout mounted.
export const borrowedInstructions = (kit, checkout, skillsDir) => async hello => {
  const mount = hello.agentCapabilities?._meta?.coda?.workspaceAccess?.root ?? null;
  return kit.native + '\n\n' + await kit.borrowedWorkspaceContext(checkout, { skills: [], skillsDirs: [skillsDir], mount });
};

// A session opened as the backend opens one (adapters/acp.mjs): Coda's instructions as `systemPrompt` to an agent that declares
// it, else ahead of the first prompt only. `connect()` starts this side's entry, `init()` the params of its initialize and
// `open(method, params)` those of opening the session as this side sends them; `around(run)` a turn. `reopen()` connects again and
// loads the session, as Coda does after the project machine dropped an idle connection. An open that fails closes its connection
// (and what the entry started) before the error goes on; `opened(session)` is the rest of opening, as the local side's mode.
const closing = async (connection, work) => {
  try { return await work(); } catch (error) { await connection.close(); throw error; }
};
export async function converse(kit, connect, init, open, instructions, around = run => run(), opened = async () => {}) {
  let connection = connect();
  const { sessionId, given, text } = await closing(connection, async () => {
    const hello = await connection.ask('initialize', init());
    const text = await instructions(hello);
    const given = kit.takesInstructions(hello) ? { systemPrompt: kit.systemPrompt(text) } : {};
    const { sessionId } = await connection.ask('session/new', open('session/new', given));
    await opened(connection, sessionId);
    return { sessionId, given, text };
  });
  let pending = given.systemPrompt ? null : text;
  return {
    sessionId,
    connection: () => connection,
    async turn(name) {
      const prompt = [{ type: 'text', text: kit.trigger(name) }];
      if (pending) { prompt.unshift(kit.instructionsBlock(pending)); pending = null; }
      const { stopReason } = await around(() => connection.ask('session/prompt', { sessionId, prompt }));
      assert.equal(stopReason, 'end_turn', connection.log());
    },
    async reopen() {
      connection = connect();
      await closing(connection, async () => {
        await connection.ask('initialize', init());
        await connection.ask('session/load', open('session/load', { ...given, sessionId }));
      });
    },
  };
}

// The background loop cross-turn.background started in this run: of the processes running it, only those working in this run's
// own directory (`scratch`, the checkout the commands run in is in it), ended as the side closes; another run's are left alone.
export function endLoop(scratch) {
  let pids;
  try { pids = execFileSync('pgrep', ['-f', 'consistency-b[g].log'], { encoding: 'utf8' }).split('\n').filter(Boolean); } catch { return; }
  for (const pid of pids) {
    let cwd = '';
    try { cwd = execFileSync('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).split('\n').find(line => line.startsWith('n'))?.slice(1) ?? ''; } catch {}
    if (cwd.startsWith(scratch + '/')) try { process.kill(Number(pid)); } catch {}
  }
}

// The check of one agent, its assets in `assets` (a directory URL: mapping.json, boundaries.json, gaps.json, baseline/, and the
// names in `normalize` of its own normalization tables, added to the built-in one): each side run twice and normalized the same,
// the report of the two with each difference under the gap it shows and the agent's notes (the same in JSON and Markdown), held to
// the committed baseline by the ratchet. CODA_TEST_CONSISTENCY_OUT: a directory for the recordings and the report (with this
// machine's temporary directory, host and user redacted, as the baseline is).
export async function check(t, kit, { assets, local, lent, meta, normalize = [] }) {
  const asset = name => JSON.parse(readFileSync(new URL(name, assets)));
  const catalog = kit.builtinCatalog(), rules = kit.loadRules(kit.builtinRules(), ...normalize.map(asset)), probes = kit.plan(catalog, asset('mapping.json'));
  const timing = {};
  const timed = async (name, side) => {
    const start = Date.now();
    try { return await kit.record(side, probes); } finally { timing[name] = Date.now() - start; }
  };
  const runs = { local: await timed('local', local), localAgain: await timed('local again', local),
    borrowed: await timed('lent', lent), borrowedAgain: await timed('lent again', lent) };
  const out = process.env.CODA_TEST_CONSISTENCY_OUT;
  if (out) {
    await mkdir(out, { recursive: true });
    for (const [name, value] of Object.entries(runs)) await writeFile(join(out, `${name}.json`), JSON.stringify(value, null, 2) + '\n');
  }

  // Run twice, each side normalizes to the same requests.
  for (const [a, b] of [[runs.local, runs.localAgain], [runs.borrowed, runs.borrowedAgain]]) {
    const stable = kit.compare({ local: a, borrowed: b, plan: probes, catalog, rules });
    assert.deepEqual(stable.differences.map(item => [item.request, item.path, item.local, item.borrowed]), [], `${a.side} 两次运行规范化后不同`);
  }
  const compared = kit.compare({ local: runs.local, borrowed: runs.borrowed, plan: probes, catalog, rules,
    boundaries: kit.loadBoundaries(asset('boundaries.json')), meta: { local: local.name, borrowed: lent.name, ...meta } });
  assert.deepEqual(compared.coverage.map(row => row.gap), GAPS);
  assert.deepEqual(compared.probes.filter(row => row.status === 'incomplete').map(row => row.id), []);
  // Each difference under the gap it shows, the coverage table of those (gaps.json), the same in JSON and Markdown.
  const gaps = asset('gaps.json'), attributed = attribute(compared, gaps);
  const { report, markdown: md } = annotate(attributed, kit.markdown(attributed), gaps.notes);
  const written = redact(JSON.stringify(report, null, 2) + '\n');
  if (out) {
    await writeFile(join(out, 'report.json'), written);
    await writeFile(join(out, 'report.md'), redact(md));
  }
  t.diagnostic(JSON.stringify({ timing, totals: report.totals, coverage: report.coverage.map(row => `${row.gap}:${row.status}`) }));
  // 「待修」 only fewer than the baseline's, never more (baseline/report.json).
  assert.deepEqual(ratchet(asset('baseline/report.json'), JSON.parse(written)), [], '待修比基线多：修好后重跑或审过后更新基线');
}

// The committed baseline of an agent's check (`assets` as `check` takes them) holds: every gap G1–G11 has an entry whose status is
// that of the differences attributed to it again (no difference without a gap), an uncovered one says why, the Markdown says the
// same as the JSON, and every boundary it names is one of the agent's list.
export function baselineHolds(assets) {
  const read = name => JSON.parse(readFileSync(new URL(name, assets)));
  const report = read('baseline/report.json'), gaps = read('gaps.json');
  assert.equal(report.schema, 'consistency-report@1');
  assert.deepEqual(report.coverage.map(row => row.gap), GAPS);
  assert.deepEqual(report.gapNotes, gaps.notes);
  assert.deepEqual(attribute(report, gaps).coverage, report.coverage);
  for (const row of report.coverage) {
    const own = report.differences.filter(item => item.gap === row.gap);
    assert.equal(row.status, row.status === 'uncovered' ? 'uncovered' : own.length ? 'differs' : 'same', row.gap);
    if (row.status === 'uncovered') assert.ok(report.gapNotes[row.gap], `${row.gap} 未覆盖却没有说明`);
  }
  assert.deepEqual(gaps.uncovered.map(gap => report.coverage.find(row => row.gap === gap).status), gaps.uncovered.map(() => 'uncovered'));
  const md = readFileSync(new URL('baseline/report.md', assets), 'utf8');
  const STATUS = { same: '无差异', differs: '观察到差异', uncovered: '未覆盖' };
  for (const row of report.coverage) assert.equal(md.match(new RegExp(`^\\| ${row.gap} \\|.*\\|$`, 'gm')).filter(line => line.includes(STATUS[row.status])).length, 2, row.gap);
  assert.match(md, new RegExp(`差异：待修 ${report.totals.fix} 条，边界 ${report.totals.boundary} 条`));
  const ids = read('boundaries.json').boundaries.map(item => item.id);
  assert.deepEqual(report.differences.filter(item => item.class === 'boundary' && !ids.includes(item.boundary.id)), []);
}
