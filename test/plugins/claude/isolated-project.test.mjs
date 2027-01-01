// An isolated borrowed session is told of the project machine (its `coda.workspace-files` handshake), not of the lender's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { hostname, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { resolveFrom } from '../plugin.mjs';
import { fixtureSdk } from './fixture-sdk.mjs';

// friend-runtime.mjs runs the SDK the test puts in `globalThis.claudeSdk`.
const shim = 'data:text/javascript,' + encodeURIComponent(['query', 'getSessionInfo', 'renameSession']
  .map(name => `export const ${name} = (...args) => globalThis.claudeSdk.${name}(...args);`).join('\n'));
registerHooks({ resolve(specifier, context, next) {
  if (specifier === '@anthropic-ai/claude-agent-sdk' && context.parentURL?.endsWith('/claude/friend-runtime.mjs')) return { url: shim, shortCircuit: true };
  return next(specifier, context);
} });
const { openIsolated } = await import('../../../plugins/claude/friend-runtime.mjs');

const PROVIDER = 'coda.workspace-files';
const instructions = { mode: 'append', content: [{ type: 'text', text: 'instructions' }] };
const tokyo = { root: '/srv/app', platform: 'Linux', osVersion: 'Ubuntu 24.04', machineName: 'build-box',
  loginShell: '/bin/bash', timeZone: 'Asia/Tokyo' };
const told = '本会话的文件操作和命令都在build-box上执行（Linux Ubuntu 24.04，shell：/bin/bash），工作区：/srv/app。';
// Through the built-in MCP, given the project machine's login shell, Claude Code's own `SHELL` is that one and only the other two
// of its notes are wrong; given none, the shell it names is the lender's as well.
const corrected = 'Claude Code 自己写的环境说明里，Platform 和 OS Version 说的是它自己运行的机器，不是执行命令的机器，写命令时以这里为准。';
const correctedShell = 'Claude Code 自己写的环境说明里，Platform、Shell 和 OS Version 说的是它自己运行的机器，不是执行命令的机器，写命令时以这里为准。';

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'claude-isolated-project-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
// The isolated runtime as the Core entry runs it, the controller answering the provider's handshake with `facts`.
async function isolated(t, directory, facts) {
  const fixture = fixtureSdk(), launches = [], calls = [];
  globalThis.claudeSdk = { ...fixture, query(input) { launches.push(input.options); return fixture.query(input); } };
  const stop = new AbortController();
  const native = await openIsolated({ directory, signal: stop.signal, stop,
    async forward({ server, method, body }) {
      const message = method === 'POST' ? JSON.parse(body) : { method };
      calls.push(`${server ?? 'controller'} ${message.method}`);
      const result = server === PROVIDER ? { protocolVersion: '2025-03-26', _meta: { coda: { projectEnvironment: facts } } } : {};
      return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) };
    } }, directory);
  const closed = async () => { stop.abort(); await native.done; };
  t.after(closed);
  const answers = (async function* () { for await (const message of native.output) yield message; })();
  const request = async (method, params) => {
    await native.send({ jsonrpc: '2.0', id: method, method, params });
    for (;;) { const { value } = await answers.next(); if (value.id === method && !value.method) return value; }
  };
  return { launches, calls, request, closed };
}
const servers = options => Object.keys(JSON.parse(readFileSync(options.extraArgs['mcp-config'], 'utf8')).mcpServers);
const lender = (options, directory) => {
  for (const own of [directory, hostname(), release()])
    assert.ok(!options.systemPrompt.append.includes(own), `系统提示含出借机信息：${own}`);
};
const prompt = append => ({ type: 'preset', preset: 'claude_code', snapshot: false, append: `${append}\n\ninstructions` });

test('a new and a resumed isolated session are told the project machine and its date when opened, never the lender\'s', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-18T20:00:00Z') });
  const directory = await scratch(t);
  const first = await isolated(t, directory, tokyo);
  // The providers come with the handshake; the session names only its friend servers.
  await first.request('initialize', { protocolVersion: 1, _meta: { coda: { providerMcpNames: [PROVIDER] } } });
  const opened = await first.request('session/new', { cwd: '/project', systemPrompt: instructions,
    _meta: { coda: { friendMcpNames: ['workspace'] } } });
  assert.equal(opened.error, undefined);
  const [created] = first.launches;
  assert.deepEqual(created.systemPrompt, prompt(`${told}\n当前日期：2026-12-19（Asia/Tokyo）。\n${corrected}`));
  lender(created, directory);
  // Claude Code's own notes go by the project machine: its clock's zone and its shell; it keeps no memory of the lender's.
  assert.equal(created.env.TZ, 'Asia/Tokyo');
  assert.equal(created.env.SHELL, '/bin/bash');
  assert.equal(created.settings.autoMemoryEnabled, false);
  // The provider is asked for its handshake alone, and is never a server or a tool of Claude's.
  assert.deepEqual(first.calls, [`${PROVIDER} initialize`]);
  assert.deepEqual(servers(created), ['controller']);
  assert.ok(!created.allowedTools.some(tool => tool.includes('workspace-files')));
  await first.closed();

  // A day later it is resumed: what it is told is taken again, not what it was told when it was created.
  t.mock.timers.setTime(Date.parse('2026-12-19T20:00:00Z'));
  const sessionId = opened.result.sessionId;
  writeFileSync(join(created.cwd, `.sdk-${sessionId}.json`), '[]');
  const again = await isolated(t, directory, tokyo);
  await again.request('initialize', { protocolVersion: 1 });
  const loaded = await again.request('session/load', { sessionId, cwd: '/project', systemPrompt: instructions,
    _meta: { coda: { friendMcpNames: ['workspace'], providerMcpNames: [PROVIDER] } } });
  assert.equal(loaded.error, undefined);
  const [resumed] = again.launches;
  assert.equal(resumed.resume, sessionId);
  assert.deepEqual(resumed.systemPrompt, prompt(`${told}\n当前日期：2026-12-20（Asia/Tokyo）。\n${corrected}`));
  lender(resumed, directory);
  assert.equal(resumed.env.TZ, 'Asia/Tokyo');
  assert.deepEqual(again.calls, [`${PROVIDER} initialize`]);
  assert.deepEqual(servers(resumed), ['controller']);
});

test('facts not given are left out, and a zone missing or not an ICU name is UTC in the date told and in TZ alike', async t => {
  // In Tokyo (and in POSIX `GMT+5`, five hours behind) it is another day.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-18T20:00:00Z') });
  const linux = `本会话的文件操作和命令都在项目机上执行（Linux）。\n当前日期：2026-12-18。\n${correctedShell}`;
  for (const [facts, said] of [[{ platform: 'Linux' }, linux], [{ platform: 'Linux', timeZone: 'GMT+5' }, linux],
    [{ platform: 'Linux', timeZone: 'Etc/GMT-9' }, linux],
    // With no facts of the project machine there is nothing to hold Claude Code's notes against.
    [undefined, '当前日期：2026-12-18。']]) {
    const directory = await scratch(t);
    const { launches, request } = await isolated(t, directory, facts);
    await request('initialize', { protocolVersion: 1, _meta: { coda: { providerMcpNames: [PROVIDER] } } });
    assert.equal((await request('session/new', { cwd: '/project', systemPrompt: instructions,
      _meta: { coda: { friendMcpNames: ['workspace'] } } })).error, undefined);
    const [options] = launches;
    assert.deepEqual(options.systemPrompt, prompt(said), JSON.stringify(facts));
    lender(options, directory);
    assert.equal(options.env.TZ, 'UTC');
    assert.equal(options.env.SHELL, process.env.SHELL);
  }
});

// The locked CLI against a local model: what Claude Code says of its environment follows the project machine where it can.
test('the locked Claude Code tells the project machine\'s zone and shell, and no memory folder of the lender\'s', { timeout: 120_000 }, async t => {
  const sdk = await import(pathToFileURL(resolveFrom('claude', '@anthropic-ai/claude-agent-sdk')).href);
  const root = await mkdtemp(join(tmpdir(), 'claude-isolated-project-')), config = join(root, 'config'), directory = join(root, 'lent');
  await mkdir(config);
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    if (!request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) return response.end('{}');
    const payload = JSON.parse(raw);
    requests.push(payload);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { id: 'msg', type: 'message', role: 'assistant', model: payload.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
    event('message_stop', {});
    response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  // UTC+14: its date is not the lender's unless the lender is there too.
  const zone = 'Pacific/Kiritimati', today = () => new Date().toLocaleDateString('sv-SE', { timeZone: zone });
  const host = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|LANG|LC_\w+|USER|LOGNAME|SYSTEMROOT)$/i.test(name)));
  const session = new ClaudeSession({ sdk, environment: value => ({ ...value }),
    env: { ...host, SHELL: '/bin/zsh', HOME: root, TMPDIR: root, CLAUDE_CONFIG_DIR: config, CODA_PLUGIN_STATE: root,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'sk-ant-api03-fake' },
    borrowed: { directory, isolated: { signal: new AbortController().signal },
      initializeProvider: async () => ({ _meta: { coda: { projectEnvironment: { ...tokyo, timeZone: zone } } } }) } });
  t.after(() => session.close());
  // Last: Claude Code writes under it until its session is closed, and a hook that throws keeps those after it from running.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  session.client = { notify: async () => {} };
  const dates = [today()];
  const { sessionId } = await session.open({ cwd: root, _meta: { coda: { providerMcpNames: [PROVIDER] } } });
  assert.equal((await session.prompt({ sessionId, prompt: [{ type: 'text', text: '你在哪台机器上？' }] })).stopReason, 'end_turn');
  dates.push(today());
  const sent = requests.find(payload => JSON.stringify(payload.system ?? '').includes('build-box'));
  assert.ok(sent, JSON.stringify(requests).slice(0, 2000));
  const system = sent.system.map(block => block.text).join('\n'), said = JSON.stringify(sent.messages);
  assert.ok(system.includes(told), system.slice(-1000));
  assert.ok(dates.some(date => said.includes(`Today's date is ${date}.`)), said.slice(-1000));
  assert.match(said, /Shell: bash\\n/);
  assert.ok(!system.includes('persistent file-based memory') && !system.includes(directory), system.slice(0, 3000));
});
