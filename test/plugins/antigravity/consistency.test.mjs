// The consistency check of transparent lending (coda-env docs/proposals/transparent-lending.md 3.1; nocturne
// lend/consistency/README.md) for Antigravity, offline: both sides run through this plugin's own entries, so what the plugin
// itself makes differ shows in the report.
// - Locally: the ordinary entry (`contributes.agents[0].command`, which starts `agy acp`), as Coda runs it on this machine, in a
//   checkout of its own with a temporary HOME, the session's Coda MCP server the backend's stdio shim, mode `full` (the entry answers
//   agy's permission requests), in `sandbox-exec` with no keychain, no real ~/.gemini and no network but loopback.
// - Lent: the isolated entry (`isolated.command`) and lend-adapter.mjs starting `nocturne-lend` from LEND_E2E_RELEASE, the project
//   machine the backend's own callbacks (CODA_TEST_CODA_BACKEND, lend-backend.mjs) over the same kind of checkout, the endpoints
//   given the guest by CODA_ANTIGRAVITY_TEST_PROFILE.
// Both in Gemini API key mode (`modelProvider: "gemini"`, a placeholder GEMINI_API_KEY, GOOGLE_GEMINI_BASE_URL) at the check's
// recorder; Coda's session instructions made by the backend's own code for each side and given as the backend gives them (ACP
// `systemPrompt` to an agent that declares it, else the first prompt). Each side runs twice and must normalize the same; the report
// of the two is held to the committed baseline (consistency/baseline) by the ratchet. CODA_TEST_CONSISTENCY_OUT: a directory for the
// recordings and the report (the report with this machine's temporary directory, host and user redacted, as the baseline is).
// Skipped, saying what is missing, without HVF, the Nocturne release, CODA_TEST_NOCTURNE, the backend or agy (CODA_TEST_AGY, else
// ~/.local/bin/agy).
import { resolveLayer } from '../../../plugins/antigravity/agent/lend.mjs';
import { layerFixture } from '../../helpers/nocturne-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { acp, borrowedInstructions, check, converse, endLoop, missing, projectMachine, sandbox, settle, toolkit } from '../consistency.mjs';

const AGY = process.env.CODA_TEST_AGY ?? join(homedir(), '.local/bin/agy');
const lacking = missing(AGY);
const PLUGIN = resolve('plugins/antigravity');
const { contributes } = JSON.parse(readFileSync(join(PLUGIN, 'package.json')));
const MODEL = 'model.nocturne.test:8080';
const PREFIX = 'agy-consistency-';
// As nocturne's lend/tests/consistency.test.mjs runs agy natively.
const SANDBOX = sandbox(['.gemini']);

test('一致性体检：Antigravity 本机运行与经 nocturne-lend 借用，两侧各跑两次，报告受基线棘轮约束', { skip: lacking.length ? `缺 ${lacking.join('、')}` : false, timeout: 3_600_000 }, async t => {
  const release = process.env.LEND_E2E_RELEASE;
  const kit = await toolkit();
  const tools = JSON.stringify({ agy: AGY });
  const version = execFileSync(AGY, ['--version'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: tmpdir(), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } }).trim();
  const manifest = join(release, 'manifest.json');
  const sha256 = createHash('sha256').update(await readFile(manifest)).digest('hex');
  // agy's file tools take only absolute paths, so `~` is the HOME its commands report (`${home}` of the mapping).
  const project = fixtures => projectMachine(t, kit, PREFIX, fixtures);

  const local = {
    name: `agy ${version} 本机运行（插件普通入口）`,
    async open({ model, fixtures }) {
      const { scratch, machine, ephemeral } = await project(fixtures);
      await mkdir(join(scratch, '.gemini/antigravity-cli'), { recursive: true });
      await writeFile(join(scratch, '.gemini/antigravity-cli/settings.json'), JSON.stringify({ disableTelemetry: true, modelProvider: 'gemini' }));
      const env = { PATH: '/usr/bin:/bin', HOME: scratch, CODA_NODE: process.execPath, CODA_PLUGIN_PATH: PLUGIN, CODA_TOOLS: tools,
        CODA_PLUGIN_STATE: join(scratch, 'plugin-state'), GEMINI_API_KEY: 'fake-' + randomUUID(), GOOGLE_GEMINI_BASE_URL: `${model.url}/gemini`,
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
      const session = await converse(kit, () => acp(spawn('/usr/bin/sandbox-exec', ['-p', SANDBOX, '/bin/sh', '-c', contributes.agents[0].command], { cwd: machine.checkout, env, detached: true })),
        () => ({ protocolVersion: 1, clientCapabilities: kit.clientCapabilities() }),
        (method, extra) => ({ cwd: machine.checkout, mcpServers: [machine.localCoda], ...extra }), async () => kit.native, undefined,
        (connection, sessionId) => connection.ask('session/set_mode', { sessionId, modeId: 'full' }));
      return { vars: { root: machine.checkout, home: scratch }, roots: [scratch], ephemeral: [...ephemeral, session.sessionId], turn: session.turn,
        async close() { await session.connection().close(); endLoop(scratch); } };
    },
  };

  const lent = {
    name: `agy ${version} 经 nocturne-lend 借用（插件隔离入口，后端源码当项目机）`,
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
        ...resolveLayer().path === manifest ? {} : layerFixture(manifest, sha256),
        CODA_ANTIGRAVITY_TEST_PROFILE: profile, CODA_ANTIGRAVITY_TEST_LOGIN: login };
      let turns = 0;
      const session = await converse(kit, () => acp(spawn('/bin/sh', ['-c', contributes.agents[0].isolated.command], { env, detached: true })),
        () => machine.handshake('initialize', { protocolVersion: 1, clientCapabilities: kit.clientCapabilities() }),
        (method, extra) => machine.handshake(method, { cwd: machine.checkout, mcpServers: [], ...extra }),
        borrowedInstructions(kit, machine.checkout, contributes.agents[0].skillsDir),
        async run => { machine.setTurn(`turn-${++turns}`); try { return await run(); } finally { machine.setTurn(null); } });
      const disconnect = async () => {
        const connection = session.connection(), { code } = await connection.close();
        assert.equal(code, 0, connection.log());
      };
      return { vars: { root: machine.checkout, home: scratch }, roots: [scratch, lender],
        ephemeral: [...ephemeral, basename(lender).slice('agy-consistency-lender-'.length), session.sessionId],
        // A failed turn (as a session/load refused) ends the entry non-zero: close still ends it and the loop, and the turn's error stands.
        ...settle({ async turn(name, { probe, index }) {
          // Between the two turns of persist.snapshot-restore, as Coda does with an idle borrowed session: the project machine
          // drops the connection after about 5 s, Nocturne parks the whole agy (idle-snapshot), the next turn connects again and
          // loads the session.
          if (probe === 'persist.snapshot-restore' && index === 1) {
            await sleep(6000);
            await disconnect();
            assert.ok(existsSync(join(lender, 'session/snapshots/saved.json')), 'Nocturne 没有为这次断链存盘');
            await session.reopen();
          }
          await session.turn(name);
        }, end: disconnect, cleanup: () => endLoop(scratch) }) };
    },
  };

  await check(t, kit, { assets: new URL('./consistency/', import.meta.url), local, lent, machine: { host: hostname(), user: userInfo().username, home: homedir() },
    meta: { agy: version, layer: JSON.parse(await readFile(manifest)).version,
      '模型提供方': 'Gemini API Key 模式（两侧同为 modelProvider: gemini）；账号模式（cloudcode）离线比不了，未覆盖' } });
});
