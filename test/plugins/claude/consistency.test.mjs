// The consistency check of transparent lending (coda-env docs/proposals/transparent-lending.md 3.1; nocturne
// lend/consistency/README.md) for Claude, offline: both sides run through this plugin's own entries, so what the plugin itself makes
// differ shows in the report.
// - Locally: the ordinary entry (`contributes.agents[0].command`, agent/entry.mjs), which starts the SDK's own Claude Code CLI on
//   this machine, in a checkout of its own with a temporary HOME and CLAUDE_CONFIG_DIR, the session's Coda MCP server the backend's
//   stdio shim, mode `bypassPermissions` (Coda's `full`), in `sandbox-exec` with no keychain, no real ~/.claude and no network but
//   loopback. Its model requests pass a forwarder that holds each turn until the title the session works out after it in the
//   background (titles.mjs) has been answered, as the lent session answers a turn only then: else that request races the next turn.
// - Lent: the isolated entry (`isolated.command`), whose session starts the CLI through the SDK's `spawnClaudeCodeProcess` as one
//   cold `nocturne-lend run` per turn (layer.mjs `claudeDescriptor`, `transparent-stdio`), the next turn resuming with `--resume`; the
//   Nocturne release from LEND_E2E_RELEASE, the project machine the backend's own callbacks (CODA_TEST_CODA_BACKEND, lend-backend.mjs)
//   over the same kind of checkout.
// Both with a synthetic API key and ANTHROPIC_BASE_URL at the check's recorder (the lent side's loopback address is the guest's
// `loopback.nocturne.test`, as layer.mjs maps it); Coda's session instructions made by the backend's own code for each side and given
// as the backend gives them (ACP `systemPrompt`, which both entries declare). Each side runs twice and must normalize the same; the
// report of the two is held to the committed baseline (consistency/baseline) by the ratchet (../consistency.mjs `check`).
// CODA_TEST_CONSISTENCY_OUT: a directory for the recordings and the report. Skipped, saying what is missing, without HVF, the Nocturne
// release, CODA_TEST_NOCTURNE, the backend or the plugin's installed SDK CLI.
import { layerFixture } from '../../helpers/nocturne-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { acp, borrowedInstructions, check, converse, endLoop, missing, projectMachine, sandbox, settle, toolkit } from '../consistency.mjs';

const PLUGIN = resolve('plugins/claude');
const CLI = join(PLUGIN, 'node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude');
const lacking = missing(CLI);
const { contributes, dependencies } = JSON.parse(readFileSync(join(PLUGIN, 'package.json')));
const PREFIX = 'claude-consistency-', LENDER = 'claude-consistency-lender-';
const SANDBOX = sandbox(['.claude', '.claude.json']);
// The model endpoint and key of either side: the same recorder, a synthetic key, nothing else reached for.
const modelEnv = model => ({ ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: 'sk-ant-api03-consistency-' + randomUUID(),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' });

// What the local session asks of the model, passed on to `url` as it is: `titled(turns)` is when as many requests without tools (a
// session title's, the recorder's auxiliary ones) as turns have been answered and none is in flight.
async function forwarder(t, url) {
  let titles = 0, busy = 0;
  const server = createServer(async (request, response) => {
    busy++;
    try {
      const body = await buffer(request);
      const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !['host', 'connection', 'content-length'].includes(name)));
      const upstream = await fetch(url + request.url, { method: request.method, headers, body: body.length ? body : undefined });
      const answer = Buffer.from(await upstream.arrayBuffer());
      response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/octet-stream' }).end(answer);
      let tools;
      try { tools = JSON.parse(body).tools; } catch {}
      if (!tools?.length && request.url.includes('/v1/messages') && !request.url.includes('count_tokens')) titles++;
    } finally { busy--; }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { port: server.address().port, url: `http://127.0.0.1:${server.address().port}`,
    async titled(turns) {
      for (let i = 0; titles < turns || busy; i++) {
        assert.ok(i < 600, `本地会话第 ${turns} 轮之后没有求标题`);
        await sleep(100);
      }
    } };
}

// The random names Claude Code gave this run's saved tool results (an output too large for the model, under its configuration
// directory `config`), as the side's `ephemeral`: `b0ip81m7u.txt`, `mcp-controller-workspace__bash-<epoch ms>-2f3wvj.txt`.
const saved = async config => (await readdir(join(config, 'projects'), { recursive: true }).catch(() => []))
  .filter(path => basename(dirname(path)) === 'tool-results').map(path => basename(path).replace(/\.\w+$/, '').split('-').at(-1));
// Claude Code's name for a cwd in its own paths (its history, memory, saved tool results and background tasks are kept by it): the
// checkout's path, in this run's temporary directory, made one segment. Reported first in a side's `ephemeral`, before the random
// suffix within it, so that the paths do not change with the temporary directory.
const encoded = path => path.replace(/[^a-zA-Z0-9]/g, '-');
// The IDs of this run's background commands, as the side's `ephemeral`: Claude Code's own (`tasks/<id>.output` under its temporary
// directory, by the session's cwd and ID), the controller's (`cmd_<16 hex>`, under the project machine's command state).
const tasks = async (checkout, sessionId) => (await readdir(join('/tmp', `claude-${process.getuid()}`, encoded(checkout),
  sessionId, 'tasks')).catch(() => [])).map(name => name.replace(/\.output$/, ''));
const commands = async scratch => (await readdir(join(scratch, 'commands'), { recursive: true }).catch(() => []))
  .map(path => basename(path)).filter(name => /^cmd_[0-9a-f]{16}$/.test(name));

// Claude Code sends its environment notes as a message of their own after the session's first prompt, where nocturne's recorder
// does not look for a script's trigger (the last message's text): a first turn of no probe takes them, on either side alike.
async function warmed(session) {
  try { await session.turn('warm-up', {}); } catch (error) { await session.close(); throw error; }
  return session;
}

test('一致性体检：Claude 本机运行与经 nocturne-lend 借用，两侧各跑两次，报告受基线棘轮约束', { skip: lacking.length ? `缺 ${lacking.join('、')}` : false, timeout: 3_600_000 }, async t => {
  const release = process.env.LEND_E2E_RELEASE;
  const kit = await toolkit();
  const version = execFileSync(CLI, ['--version'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: tmpdir() } }).split(' ')[0];
  const manifest = join(release, 'manifest.json');
  const sha256 = createHash('sha256').update(await readFile(manifest)).digest('hex');
  const project = fixtures => projectMachine(t, kit, PREFIX, fixtures);

  const local = {
    name: `Claude Code ${version} 本机运行（插件普通入口，SDK ${dependencies['@anthropic-ai/claude-agent-sdk']}）`,
    async open({ model, fixtures }) {
      const { scratch, machine, ephemeral } = await project(fixtures);
      ephemeral.unshift(encoded(machine.checkout));
      const gate = await forwarder(t, model.url);
      const env = { PATH: '/usr/bin:/bin', HOME: scratch, CLAUDE_CONFIG_DIR: join(scratch, '.claude'), CODA_NODE: process.execPath,
        CODA_PLUGIN_PATH: PLUGIN, CODA_PLUGIN_STATE: join(scratch, 'plugin-state'), ...modelEnv(gate) };
      const session = await converse(kit, () => acp(spawn('/usr/bin/sandbox-exec', ['-p', SANDBOX, '/bin/sh', '-c', contributes.agents[0].command], { cwd: machine.checkout, env, detached: true })),
        () => ({ protocolVersion: 1, clientCapabilities: kit.clientCapabilities() }),
        (method, extra) => ({ cwd: machine.checkout, mcpServers: [machine.localCoda], ...extra }), async () => kit.native, undefined,
        (connection, sessionId) => connection.ask('session/set_mode', { sessionId, modeId: contributes.agents[0].modes.full }));
      let turns = 0;
      ephemeral.push(session.sessionId);
      return warmed({ vars: { root: machine.checkout, home: scratch }, roots: [scratch], ephemeral, ports: [gate.port],
        async turn(name) { await session.turn(name); await gate.titled(++turns); },
        async close() {
          await session.connection().close();
          endLoop(scratch);
          ephemeral.push(...await saved(env.CLAUDE_CONFIG_DIR), ...await tasks(machine.checkout, session.sessionId));
        } });
    },
  };

  const lent = {
    name: `Claude Code ${version} 经 nocturne-lend 借用（插件隔离入口，每轮冷启动，后端源码当项目机）`,
    async open({ model, fixtures }) {
      const { scratch, machine, ephemeral } = await project(fixtures);
      ephemeral.unshift(encoded(machine.checkout));
      const lender = await realpath(await mkdtemp(join(tmpdir(), LENDER)));
      t.after(() => rm(lender, { recursive: true, force: true }));
      const directory = join(lender, 'session');
      const env = { PATH: '/usr/bin:/bin', HOME: lender, CLAUDE_CONFIG_DIR: join(lender, '.claude'), CODA_NODE: process.execPath,
        CODA_PLUGIN_PATH: PLUGIN, CODA_PLUGIN_STATE: join(lender, 'plugin-state'), CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: machine.callback,
        CODA_PLUGIN_SETTINGS: JSON.stringify({ 'claude.lendIsolation': 'nocturne' }), ...layerFixture(manifest, sha256), ...modelEnv(model) };
      // Each run of the runner leaves its record once it has ended: a turn is over once its own run is, so the next one is a cold
      // start resuming the session, as after Coda's idle borrowed session sleeps (README「Nocturne 出借」). Only the latest runs' records
      // are kept, so the runs seen ended are counted as they are seen.
      const runs = join(directory, 'claude-private/layer'), done = new Set();
      const ended = async () => {
        for (const run of await readdir(runs).catch(() => [])) {
          if (!done.has(run) && await readFile(join(runs, run, 'lend.json')).then(() => true, () => false)) done.add(run);
        }
        return done.size;
      };
      let turns = 0;
      const session = await converse(kit, () => acp(spawn('/bin/sh', ['-c', contributes.agents[0].isolated.command], { env, detached: true })),
        () => machine.handshake('initialize', { protocolVersion: 1, clientCapabilities: kit.clientCapabilities() }),
        (method, extra) => machine.handshake(method, { cwd: machine.checkout, mcpServers: [], ...extra }),
        borrowedInstructions(kit, machine.checkout, contributes.agents[0].skillsDir),
        async run => {
          machine.setTurn(`turn-${++turns}`);
          try { return await run(); } finally { machine.setTurn(null); }
        });
      const disconnect = async () => {
        const connection = session.connection(), { code } = await connection.close();
        assert.equal(code, 0, connection.log());
      };
      ephemeral.push(basename(lender).slice(LENDER.length), session.sessionId);
      return warmed({ vars: { root: machine.checkout, home: scratch }, roots: [scratch, lender], ephemeral,
        ...settle({ async turn(name) {
          await session.turn(name);
          for (let i = 0; await ended() < turns; i++) {
            assert.ok(i < 600, `出借运行器没有在 ${name} 之后结束：${session.connection().log().slice(-2000)}`);
            await sleep(100);
          }
        }, end: disconnect, async cleanup() {
          endLoop(scratch);
          ephemeral.push(...await saved(join(directory, 'claude-private/home/.claude')), ...await commands(scratch));
        } }) });
    },
  };

  await check(t, kit, { assets: new URL('./consistency/', import.meta.url), local, lent, normalize: ['normalize.json'], machine: { host: hostname(), user: userInfo().username, home: homedir() },
    meta: { claude: version, sdk: dependencies['@anthropic-ai/claude-agent-sdk'], layer: JSON.parse(await readFile(manifest)).version,
      '模型端点': 'ANTHROPIC_BASE_URL 指向录制器，两侧同为合成 API key；自定义 ANTHROPIC_BASE_URL 时 Claude Code 跳过托管设置（managed settings），这条路径未覆盖' } });
});
