// The consistency check of transparent lending (coda-env docs/proposals/transparent-lending.md 3.1; agent-layer
// lend/consistency/README.md) for Antigravity, offline: both sides run through this plugin's own entries, so what the plugin
// itself makes differ shows in the report.
// - Locally: the ordinary entry (`contributes.agents[0].command`, which starts `agy acp`), as Coda runs it on this machine, in a
//   checkout of its own with a temporary HOME, the session's Coda MCP server the backend's stdio shim, mode `full` (the entry answers
//   agy's permission requests), in `sandbox-exec` with no keychain, no real ~/.gemini and no network but loopback.
// - Lent: the isolated entry (`isolated.command`) and lend-adapter.mjs starting `layer-lend` from LEND_E2E_RELEASE, the project
//   machine the backend's own callbacks (CODA_TEST_CODA_BACKEND, lend-backend.mjs) over the same kind of checkout, the endpoints
//   given the guest by CODA_ANTIGRAVITY_TEST_PROFILE.
// Both in Gemini API key mode (`modelProvider: "gemini"`, a placeholder GEMINI_API_KEY, GOOGLE_GEMINI_BASE_URL) at the check's
// recorder; Coda's session instructions made by the backend's own code for each side and given as the backend gives them (ACP
// `systemPrompt` to an agent that declares it, else the first prompt). Each side runs twice and must normalize the same; the report
// of the two is held to the committed baseline (consistency/baseline) by the ratchet. CODA_TEST_CONSISTENCY_OUT: a directory for the
// recordings and the report (the report with this machine's temporary directory, host and user redacted, as the baseline is).
// Skipped, saying what is missing, without HVF, the Layer release, CODA_TEST_AGENT_LAYER, the backend or agy (CODA_TEST_AGY, else
// ~/.local/bin/agy).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { annotate, attribute, GAPS, missing, ratchet, redact, settle } from '../consistency.mjs';
import { backendProject } from '../lend-backend.mjs';

const here = new URL('./consistency/', import.meta.url);
const asset = name => JSON.parse(readFileSync(new URL(name, here)));
const AGY = process.env.CODA_TEST_AGY ?? join(homedir(), '.local/bin/agy');
const lacking = missing(AGY);
const PLUGIN = resolve('plugins/antigravity');
const { contributes } = JSON.parse(readFileSync(join(PLUGIN, 'package.json')));
const MODEL = 'model.layer.test:8080';
const PREFIX = 'agy-consistency-';
// As agent-layer's lend/tests/consistency.test.mjs runs agy natively, with the unix sockets of the backend's MCP shim allowed.
const SANDBOX = ['(version 1) (allow default)', '(deny process-exec (literal "/usr/bin/security"))',
  '(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc") (global-name "com.apple.SecurityServer") (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent"))',
  ...['.gemini', 'Library/Keychains'].map(path => `(deny file-read* file-write* (subpath "${join(homedir(), path)}"))`),
  '(deny network*) (allow network-outbound (remote ip "localhost:*")) (allow network-bind (local ip "localhost:*")) (allow network-inbound (local ip "localhost:*"))',
  '(allow network-outbound (remote unix-socket))'].join(' ');

// A minimal ACP client: requests asked of it are answered "method not found" (neither side asks one here: the local session is in
// `full`, the lent agy skips permissions); `log()` what the process said on its standard error. `close()` ends its input, and after
// 20 s kills the entry's whole process group (spawned `detached`: agy, layer-lend); closing again only waits for that end.
function acp(child) {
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

test('一致性体检：Antigravity 本机运行与经 layer-lend 借用，两侧各跑两次，报告受基线棘轮约束', { skip: lacking.length ? `缺 ${lacking.join('、')}` : false, timeout: 3_600_000 }, async t => {
  const layer = process.env.CODA_TEST_AGENT_LAYER, release = process.env.LEND_E2E_RELEASE;
  const from = path => import(join(layer, 'lend/consistency', path));
  const backend = path => import(join(process.env.CODA_TEST_CODA_BACKEND, 'src', path));
  const [{ record, writeFixtures }, { compare, loadBoundaries }, { builtinRules, loadRules }, { builtinCatalog, plan }, { trigger }, { markdown },
    { sessionInstructions }, { borrowedWorkspaceContext }, { clientCapabilities, instructionsBlock, systemPrompt, takesInstructions }] = await Promise.all([
    from('run.mjs'), from('compare.mjs'), from('normalize.mjs'), from('plan.mjs'), from('recorder.mjs'), from('report.mjs'),
    backend('components/session-config/client-instructions.mjs'), backend('components/session-config/borrowed-workspace-context.mjs'),
    backend('domain/agent-protocol.mjs')]);
  const tools = JSON.stringify({ agy: AGY });
  const version = execFileSync(AGY, ['--version'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: tmpdir(), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } }).trim();
  const manifest = join(release, 'manifest.json');
  const sha256 = createHash('sha256').update(await readFile(manifest)).digest('hex');
  const native = sessionInstructions('');

  // A project machine for one run: `<tmp>/agy-consistency-XXXXXX` its HOME (`${home}` of the mapping: agy's file tools take only
  // absolute paths, so `~` is the HOME its commands report), `checkout` in it with the plan's fixtures, a Coda backend with the
  // session's MCP server.
  async function project(fixtures) {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), PREFIX)));
    t.after(() => rm(scratch, { recursive: true, force: true }));
    const machine = await backendProject(t, scratch, { coda: true });
    await writeFixtures(machine.checkout, fixtures);
    return { scratch, machine, ephemeral: [basename(scratch).slice(PREFIX.length), machine.projectId] };
  }
  // A session opened as the backend opens one (adapters/acp.mjs): Coda's instructions as `systemPrompt` to an agent that declares
  // it, else ahead of the first prompt only. `connect()` starts this side's entry, `init()` the params of its initialize and
  // `open(method, params)` those of opening the session as this side sends them; `around(run)` a turn. `reopen()` connects again and
  // loads the session, as Coda does after the project machine dropped an idle connection. An open that fails closes its connection
  // (and what the entry started) before the error goes on; `opened(session)` is the rest of opening, as the local side's mode.
  const closing = async (connection, work) => {
    try { return await work(); } catch (error) { await connection.close(); throw error; }
  };
  async function converse(connect, init, open, instructions, around = run => run(), opened = async () => {}) {
    let connection = connect();
    const { sessionId, given, text } = await closing(connection, async () => {
      const hello = await connection.ask('initialize', init());
      const text = await instructions(hello);
      const given = takesInstructions(hello) ? { systemPrompt: systemPrompt(text) } : {};
      const { sessionId } = await connection.ask('session/new', open('session/new', given));
      await opened(connection, sessionId);
      return { sessionId, given, text };
    });
    let pending = given.systemPrompt ? null : text;
    return {
      sessionId,
      connection: () => connection,
      async turn(name) {
        const prompt = [{ type: 'text', text: trigger(name) }];
        if (pending) { prompt.unshift(instructionsBlock(pending)); pending = null; }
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
  const endLoop = scratch => {
    let pids;
    try { pids = execFileSync('pgrep', ['-f', 'consistency-b[g].log'], { encoding: 'utf8' }).split('\n').filter(Boolean); } catch { return; }
    for (const pid of pids) {
      let cwd = '';
      try { cwd = execFileSync('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).split('\n').find(line => line.startsWith('n'))?.slice(1) ?? ''; } catch {}
      if (cwd.startsWith(scratch + '/')) try { process.kill(Number(pid)); } catch {}
    }
  };

  const local = {
    name: `agy ${version} 本机运行（插件普通入口）`,
    async open({ model, fixtures }) {
      const { scratch, machine, ephemeral } = await project(fixtures);
      await mkdir(join(scratch, '.gemini/antigravity-cli'), { recursive: true });
      await writeFile(join(scratch, '.gemini/antigravity-cli/settings.json'), JSON.stringify({ disableTelemetry: true, modelProvider: 'gemini' }));
      const env = { PATH: '/usr/bin:/bin', HOME: scratch, CODA_NODE: process.execPath, CODA_PLUGIN_PATH: PLUGIN, CODA_TOOLS: tools,
        CODA_PLUGIN_STATE: join(scratch, 'plugin-state'), GEMINI_API_KEY: 'fake-' + randomUUID(), GOOGLE_GEMINI_BASE_URL: `${model.url}/gemini`,
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
      const session = await converse(() => acp(spawn('/usr/bin/sandbox-exec', ['-p', SANDBOX, '/bin/sh', '-c', contributes.agents[0].command], { cwd: machine.checkout, env, detached: true })),
        () => ({ protocolVersion: 1, clientCapabilities: clientCapabilities() }),
        (method, extra) => ({ cwd: machine.checkout, mcpServers: [machine.localCoda], ...extra }), async () => native, undefined,
        (connection, sessionId) => connection.ask('session/set_mode', { sessionId, modeId: 'full' }));
      return { vars: { root: machine.checkout, home: scratch }, ephemeral: [...ephemeral, session.sessionId], turn: session.turn,
        async close() { await session.connection().close(); endLoop(scratch); } };
    },
  };

  const lent = {
    name: `agy ${version} 经 layer-lend 借用（插件隔离入口，后端源码当项目机）`,
    async open({ model, fixtures }) {
      const { scratch, machine, ephemeral } = await project(fixtures);
      const lender = await realpath(await mkdtemp(join(tmpdir(), 'agy-consistency-lender-')));
      t.after(() => rm(lender, { recursive: true, force: true }));
      const profile = join(lender, 'profile.json'), login = join(lender, 'token'), roots = join(lender, 'roots.pem');
      await writeFile(roots, '');
      await writeFile(login, JSON.stringify({ auth_method: 'consumer', token: { access_token: randomUUID(), expiry: '2099-01-01T00:00:00Z' } }));
      await writeFile(profile, JSON.stringify({ settings: { modelProvider: 'gemini' },
        env: { GEMINI_API_KEY: 'fake-' + randomUUID(), GOOGLE_GEMINI_BASE_URL: `http://${MODEL}/gemini` },
        network: { tcpDefault: 'deny', tlsRoots: roots, tcp: { [MODEL]: `127.0.0.1:${model.port}` } } }));
      const env = { CODA_NODE: process.execPath, CODA_PLUGIN_PATH: PLUGIN, HOME: lender, CODA_ISOLATED_DIR: join(lender, 'session'),
        CODA_ISOLATED_MCP: machine.callback, CODA_TOOLS: tools,
        CODA_PLUGIN_SETTINGS: JSON.stringify({ 'antigravity.layerPath': manifest, 'antigravity.layerSha256': sha256 }),
        CODA_ANTIGRAVITY_TEST_PROFILE: profile, CODA_ANTIGRAVITY_TEST_LOGIN: login };
      let turns = 0;
      // The backend's instructions for a borrowed session (session-config/service.mjs `instructions`): its own, then the project
      // machine's workspace, as the runtime declared the checkout mounted.
      const instructions = async hello => {
        const mount = hello.agentCapabilities?._meta?.coda?.workspaceAccess?.root ?? null;
        return native + '\n\n' + await borrowedWorkspaceContext(machine.checkout, { skills: [], skillsDirs: [contributes.agents[0].skillsDir], mount });
      };
      const session = await converse(() => acp(spawn('/bin/sh', ['-c', contributes.agents[0].isolated.command], { env, detached: true })),
        () => machine.handshake('initialize', { protocolVersion: 1, clientCapabilities: clientCapabilities() }),
        (method, extra) => machine.handshake(method, { cwd: machine.checkout, mcpServers: [], ...extra }), instructions,
        async run => { machine.setTurn(`turn-${++turns}`); try { return await run(); } finally { machine.setTurn(null); } });
      const disconnect = async () => {
        const connection = session.connection(), { code } = await connection.close();
        assert.equal(code, 0, connection.log());
      };
      return { vars: { root: machine.checkout, home: scratch },
        ephemeral: [...ephemeral, basename(lender).slice('agy-consistency-lender-'.length), session.sessionId],
        // A failed turn (as a session/load refused) ends the entry non-zero: close still ends it and the loop, and the turn's error stands.
        ...settle({ async turn(name, { probe, index }) {
          // Between the two turns of persist.snapshot-restore, as Coda does with an idle borrowed session: the project machine
          // drops the connection after about 5 s, Layer parks the whole agy (idle-snapshot), the next turn connects again and
          // loads the session.
          if (probe === 'persist.snapshot-restore' && index === 1) {
            await sleep(6000);
            await disconnect();
            assert.ok(existsSync(join(lender, 'session/snapshots/saved.json')), 'Layer 没有为这次断链存盘');
            await session.reopen();
          }
          await session.turn(name);
        }, end: disconnect, cleanup: () => endLoop(scratch) }) };
    },
  };

  const catalog = builtinCatalog(), rules = loadRules(builtinRules()), probes = plan(catalog, asset('mapping.json'));
  const timing = {};
  const timed = async (name, side) => {
    const start = Date.now();
    try { return await record(side, probes); } finally { timing[name] = Date.now() - start; }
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
    const stable = compare({ local: a, borrowed: b, plan: probes, catalog, rules });
    assert.deepEqual(stable.differences.map(item => [item.request, item.path, item.local, item.borrowed]), [], `${a.side} 两次运行规范化后不同`);
  }
  const compared = compare({ local: runs.local, borrowed: runs.borrowed, plan: probes, catalog, rules,
    boundaries: loadBoundaries(asset('boundaries.json')),
    meta: { local: local.name, borrowed: lent.name, agy: version, layer: JSON.parse(await readFile(manifest)).version,
      '模型提供方': 'Gemini API Key 模式（两侧同为 modelProvider: gemini）；账号模式（cloudcode）离线比不了，未覆盖' } });
  assert.deepEqual(compared.coverage.map(row => row.gap), GAPS);
  assert.deepEqual(compared.probes.filter(row => row.status === 'incomplete').map(row => row.id), []);
  // Each difference under the gap it shows, the coverage table of those (consistency/gaps.json), the same in JSON and Markdown.
  const gaps = asset('gaps.json'), attributed = attribute(compared, gaps);
  const { report, markdown: md } = annotate(attributed, markdown(attributed), gaps.notes);
  const written = redact(JSON.stringify(report, null, 2) + '\n');
  if (out) {
    await writeFile(join(out, 'report.json'), written);
    await writeFile(join(out, 'report.md'), redact(md));
  }
  t.diagnostic(JSON.stringify({ timing, totals: report.totals, coverage: report.coverage.map(row => `${row.gap}:${row.status}`) }));
  // 「待修」 only fewer than the baseline's, never more (consistency/baseline/report.json).
  assert.deepEqual(ratchet(asset('baseline/report.json'), JSON.parse(written)), [], '待修比基线多：修好后重跑或审过后更新基线');
});
