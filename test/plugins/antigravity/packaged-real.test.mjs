import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { AgentProcess } from '../../helpers/agent.mjs';
import { toolResult } from './packaged-real-host.mjs';

const file = path => fileURLToPath(new URL(path, import.meta.url));
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const agy = process.env.CODA_TEST_AGY;
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const image = data => ({ type: 'image', mimeType: 'image/png', data });
const text = text => ({ type: 'text', text });
const toolName = name => 'mcp_coda_' + name;
const residualMetaTools = ['list_resources', 'manage_task', 'read_resource'];
const toolsFor = definitions => definitions.map(([name, description, field]) => ({
  name, description, inputSchema: { type: 'object', properties: { [field]: { type: 'string' } }, required: [field] },
}));

function largePng() {
  const width = 128, height = 64;
  const header = Buffer.from([0, 0, 0, width, 0, 0, 0, height, 8, 2, 0, 0, 0]);
  const rows = randomBytes(height * (1 + width * 3));
  for (let y = 0; y < height; y++) rows[y * (1 + width * 3)] = 0;
  const chunk = (type, bytes) => {
    const data = Buffer.concat([Buffer.from(type), bytes]);
    const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    checksum.writeUInt32BE(crc32(data));
    return Buffer.concat([length, data, checksum]);
  };
  return Buffer.concat([Buffer.from(png, 'base64').subarray(0, 8), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

test('real agy packaged ACP with loopback Gemini and host stdio', {
  skip: !['darwin', 'linux'].includes(process.platform) || !agy,
  timeout: 20000,
}, async t => {
  const resolved = await realpath(agy).catch(() => null);
  if (!resolved || !await access(resolved, constants.X_OK).then(() => true, () => false)) {
    t.skip('CODA_TEST_AGY does not name an executable');
    return;
  }
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agy-real-')));
  const home = join(dir, 'login'), sessionTmp = join(dir, 'session');
  const source = join(dir, 'src/adapters/mcp-shim.mjs');
  const hostRole = process.env.CODA_TEST_AGY_HOST_ROLE;
  const dist = hostRole ?? join(dir, 'dist/role.mjs');
  const socket = join(dir, 'mcp.sock');
  const token = 'fixture-host-secret', thread = 'fixture-thread';
  const entry = file('../../../plugins/antigravity/agent/entry.mjs');
  const preload = file('./packaged-real-launch.mjs');
  const large = largePng(), largeBytes = Buffer.from(large, 'base64').length;
  assert.ok(largeBytes > 16 * 1024);
  const put = async (path, body) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, body, { mode: 0o600 });
  };
  const shim = `import { host } from ${JSON.stringify(file('./packaged-real-host.mjs'))}; await host(${JSON.stringify(dir)});`;
  await put(source, shim);
  if (!hostRole) await put(dist, shim);
  await put(join(home, '.gemini/antigravity-cli/antigravity-oauth-token'),
    JSON.stringify({ auth_method: 'oauth-personal', token: { refresh_token: 'fake-local-only' } }));

  const processes = [], socketCalls = [];
  let backend, hostConfig, mock;
  t.after(async () => {
    for (const child of processes) { await child.terminate(1500); child.kill(); }
    mock?.closeAllConnections();
    mock?.close();
    if (backend?.listening) await new Promise(resolve => backend.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  if (hostRole) {
    // The packaged host role talks to Core over a Unix socket, with one reply per connection.
    backend = createSocketServer(client => {
      createInterface({ input: client }).once('line', line => {
        const { token: actualToken, thread: actualThread, message } = JSON.parse(line);
        assert.equal(actualToken, token);
        assert.equal(actualThread, thread);
        socketCalls.push(message);
        const result = message.method === 'coda/plugin_tools' ? { tools: hostConfig.tools }
          : toolResult(message.params, hostConfig.images);
        client.end(JSON.stringify({ reply: { jsonrpc: '2.0', id: message.id, result } }) + '\n');
      });
    });
    backend.listen(socket);
    await once(backend, 'listening');
  }

  const turns = [];
  let metaCalls;
  let phase, waiting;
  const kinds = ['ok', 'error', 'small', 'large'];
  mock = createServer(async (req, res) => {
    // The same loopback listener serves as a rejecting proxy for any non-loopback HTTP(S) traffic.
    if (!req.url.startsWith('/')) { res.writeHead(403).end(); return; }
    const input = await new Response(req).json();
    const main = input.systemInstruction?.parts?.some(part => part.text?.includes('Use only the MCP tools granted by Coda'));
    const turn = { phase, url: req.url, input, main };
    const attempt = turns.filter(item => item.main && item.phase === phase).length;
    turns.push(turn);
    if (main && phase === 'cancel') {
      waiting.resolve(res);
      return;
    }
    let part = { text: 'local model response ' + phase };
    if (main && phase === 'first' && attempt < kinds.length)
      part = { functionCall: { name: toolName('lookup'), args: { kind: kinds[attempt], toolSummary: 'Fixture lookup' } } };
    if (main && phase === 'reload' && attempt === 0)
      part = { functionCall: { name: toolName('added'), args: { new: 'after restart', toolSummary: 'New fixture tool' } } };
    if (main && phase.startsWith('meta') && attempt < metaCalls.length)
      part = { functionCall: metaCalls[attempt] };
    const body = { candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify(body) + '\n\n');
  });
  mock.on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const url = `http://127.0.0.1:${mock.address().port}`;
  const updates = [];
  const instructions = 'LOCAL_PACKAGED_SYSTEM_DIRECTIVE';
  async function start({ distShape = false, root = sessionTmp, tools }) {
    hostConfig = { tools, images: { small: png, large } };
    await put(join(dir, 'host.json'), JSON.stringify(hostConfig));
    const child = new AgentProcess({
      command: `exec ${quote(process.execPath)} --import ${quote(preload)} ${quote(entry)}`, cwd: home,
      env: { HOME: home, PATH: '/usr/bin:/bin', CODA_AGENT_POLICY: 'packaged',
        CODA_TOOLS: JSON.stringify({ agy: resolved }), CODA_SESSION_TMP: root, CODA_THREAD_ID: thread, CODA_TOKEN: token,
        FIXTURE_GEMINI: url, HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url, NO_PROXY: '127.0.0.1' },
      onMessage: message => updates.push(message),
    });
    processes.push(child);
    const ask = (method, params) => child.request(method, params, { timeout: 5000 });
    const call = async (method, params) => {
      const reply = await ask(method, params);
      assert.equal(reply.error, undefined, method + ': ' + JSON.stringify(reply.error));
      return reply.result;
    };
    const hello = await call('initialize', { protocolVersion: 1 });
    assert.equal(hello.agentCapabilities.promptCapabilities.image, true);
    const shimArgs = distShape ? [dist, 'mcp-shim'] : [source];
    const grants = distShape && hostRole ? [] : ['--tool', 'lookup'];
    const params = {
      cwd: dir, systemPrompt: { mode: 'append', content: [text(instructions)] },
      mcpServers: [{ name: 'coda', type: 'stdio', command: process.execPath,
        args: [...shimArgs, '--thread', thread, '--socket', socket, '--packaged', ...grants],
        env: [{ name: 'CODA_TOKEN', value: token }] }],
    };
    return { child, ask, call, params };
  }

  const declarations = input => {
    const groups = input.tools ?? [];
    assert.ok(groups.every(group => Object.keys(group).every(key => key === 'functionDeclarations')));
    return groups.flatMap(group => group.functionDeclarations ?? []);
  };
  const requests = name => turns.filter(turn => turn.main && turn.phase === name).map(turn => turn.input);
  const parts = input => input.contents.flatMap(content => content.parts);
  const version = spawnSync(resolved, ['--version'], { encoding: 'utf8', env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } });
  assert.equal(version.status, 0, version.stderr);
  t.diagnostic('agy ' + version.stdout.trim());

  const initial = toolsFor([['lookup', 'Original lookup', 'kind'], ['removed', 'Old extra tool', 'old']]);
  const refreshed = toolsFor([['lookup', 'Changed lookup', 'query'], ['added', 'New extra tool', 'new']]);
  const first = await start({ tools: initial });
  const opened = await first.call('session/new', first.params);
  const { sessionId } = opened;
  assert.ok(sessionId);
  assert.equal(opened.modes.currentModeId, 'full');
  const prompt = (run, name, blocks = []) => {
    phase = name;
    return run.call('session/prompt', { sessionId, prompt: [text('fixture ' + name), ...blocks] });
  };
  assert.equal((await prompt(first, 'first', [image(large)])).stopReason, 'end_turn');
  const sent = requests('first');
  const names = input => declarations(input).map(tool => tool.name).sort();
  assert.equal(sent.length, 5, JSON.stringify(turns.map(({ input }) => names(input))));
  t.diagnostic('1. model declarations: ' + names(sent[0]).join(', '));
  const hostTrace = async () => (await readFile(join(dir, 'host.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual((await hostTrace()).filter(row => row.call).map(({ call }) => [call.name, call.arguments.kind]),
    kinds.map(value => ['lookup', value]));
  t.diagnostic('2. first prompt called coda.lookup via source shim (ok, error, small, large)');
  const toolFrames = updates.map(frame => frame.params?.update).filter(update => update?.toolCallId);
  const ok = toolFrames.find(update => update.rawInput?.kind === 'ok');
  assert.ok(ok, JSON.stringify(toolFrames.map(({ rawInput, status }) => ({ rawInput, status }))));
  assert.match(JSON.stringify(toolFrames.find(update => update.toolCallId === ok.toolCallId && update.rawOutput)?.rawOutput), /MCP_RESULT_ok/);
  const failed = toolFrames.find(update => update.rawInput?.kind === 'error');
  assert.ok(failed);
  assert.equal(toolFrames.find(update => update.toolCallId === failed.toolCallId && update.rawOutput)?.status, 'failed');
  assert.match(JSON.stringify(parts(sent[2]).findLast(part => part.functionResponse)?.functionResponse), /MCP_RESULT_error/);

  waiting = Promise.withResolvers();
  const cancelled = prompt(first, 'cancel');
  const upstream = await Promise.race([waiting.promise, cancelled.then(() => assert.fail('cancel turn did not reach Gemini'))]);
  first.child.notify('session/cancel', { sessionId });
  assert.equal((await cancelled).stopReason, 'cancelled');
  if (!upstream.destroyed) await once(upstream, 'close', { signal: AbortSignal.timeout(5000) });
  t.diagnostic('3. rawInput/rawOutput, MCP isError, and in-flight session/cancel passed');

  assert.ok(parts(sent[0]).some(part => part.inlineData?.data === large && part.inlineData?.mimeType === 'image/png'),
    'the large prompt image did not reach Gemini');
  const smallResult = parts(sent[3]).findLast(part => part.functionResponse).functionResponse;
  const largeResult = parts(sent[4]).findLast(part => part.functionResponse).functionResponse;
  assert.deepEqual(smallResult.parts, [{ inlineData: { data: png, mimeType: 'image/png' } }]);
  const largeInline = largeResult.parts?.some(part => part.inlineData?.data === large && part.inlineData?.mimeType === 'image/png');
  const offloaded = /Resource offloaded to (file:[^\n]+)\]/.exec(largeResult.response.output)?.[1];
  if (!largeInline) {
    assert.ok(offloaded, 'the large MCP image was neither inlined nor offloaded');
    assert.equal((await readFile(new URL(offloaded))).toString('base64'), large);
  }
  t.diagnostic(`4. prompt PNG ${largeBytes} bytes inlined, MCP small PNG inlined, MCP large PNG ${largeInline ? 'inlined' : 'offloaded'}`);

  metaCalls = [
    { name: 'read_resource', args: { ServerName: 'coda', Uri: offloaded ?? 'fixture://resource' } },
    { name: 'list_resources', args: { ServerName: 'coda' } },
    { name: 'manage_task', args: { Action: 'list' } },
    ...(offloaded ? [{ name: 'read_resource', args: { Uri: offloaded } }] : []),
  ];
  async function checkMeta(run, phaseName, installedRole = false) {
    assert.equal((await prompt(run, phaseName)).stopReason, 'end_turn');
    const results = requests(phaseName).slice(1).map(input => parts(input).findLast(part => part.functionResponse)?.functionResponse);
    assert.deepEqual(results.map(result => result?.name), metaCalls.map(call => call.name));
    const [read, list, task, withoutServer] = results;
    if (installedRole) {
      assert.match(read.response.error, /mcp server does not support resources/);
      assert.match(list.response.output, /MCP server coda does not have any resources$/);
    } else {
      assert.match(read.response.error, /calling "resources\/read": 封装会话不支持该 MCP 方法/);
      assert.match(list.response.error, /calling "resources\/list": 封装会话不支持该 MCP 方法/);
    }
    assert.match(task.response.output, /No background tasks are currently running\.$/);
    if (offloaded) assert.match(withoutServer.response.error, /server .*is not allowed in this context/);
    assert.ok(results.every(result => !result.parts?.length));
    assert.deepEqual((await hostTrace()).filter(row => row.method?.startsWith('resources/')), []);
    assert.deepEqual(socketCalls.filter(message => message.method.startsWith('resources/')), []);
    t.diagnostic(`${phaseName}: ${installedRole ? 'no MCP resource capability' : 'relay rejected resources/read and resources/list'}; zero host resource requests; No background tasks are currently running.`);
  }
  await checkMeta(first, 'meta');

  await first.call('session/close', { sessionId });
  assert.notEqual(await first.child.closeInput(1500), null);
  const second = await start({ tools: refreshed, distShape: true });
  const reload = () => second.call('session/load', { ...second.params, sessionId });
  await reload();
  assert.equal((await prompt(second, 'reload')).stopReason, 'end_turn');
  const [after] = requests('reload');
  assert.deepEqual(names(after).filter(name => name.startsWith('mcp_coda_')), [toolName('added'), toolName('lookup')]);
  const lookup = declarations(after).find(tool => tool.name === toolName('lookup'));
  assert.match(lookup.description, /Changed lookup/);
  assert.deepEqual((lookup.parametersJsonSchema ?? lookup.parameters).required.filter(name => name !== 'toolSummary'), ['query']);
  const trace = await hostTrace();
  if (hostRole) {
    assert.ok(socketCalls.some(message => message.method === 'coda/plugin_tools'));
    assert.deepEqual(socketCalls.find(message => message.method === 'tools/call')?.params.arguments, { new: 'after restart' });
  } else {
    assert.deepEqual(trace.filter(row => row.shape).map(row => row.shape), ['source', 'dist']);
    assert.deepEqual(trace.find(row => row.call?.name === 'added')?.call.arguments, { new: 'after restart' });
  }
  assert.match(JSON.stringify(parts(requests('reload')[1]).findLast(part => part.functionResponse)), /MCP_RESULT_added/);
  t.diagnostic(`5. cold recovery via ${hostRole ? 'installed dist/role.mjs' : 'dist-shaped shim'}: added, removed, changed schema and description`);

  await reload();
  await reload();
  assert.equal((await prompt(second, 'repeat')).stopReason, 'end_turn');
  assert.equal(requests('repeat').length, 1);
  for (const input of [sent[0], after, ...requests('repeat')])
    assert.equal(JSON.stringify(input.systemInstruction).split(instructions).length - 1, 1);
  t.diagnostic('6. system instruction occurs once on creation, cold load, and repeated load');

  await checkMeta(second, 'meta-reload', Boolean(hostRole));

  const foreign = await start({ tools: refreshed, root: join(dir, 'other-session') });
  const denied = await foreign.ask('session/load', { ...foreign.params, sessionId });
  assert.equal(denied.error?.code, -32002, JSON.stringify(denied));
  t.diagnostic('7. cross-directory session/load returned -32002');
  assert.ok(turns.every(turn => turn.url.includes(':streamGenerateContent')));
  // Keep the native-tool check after the other assertions so a CLI regression still reports the rest of the wire contract.
  for (const { phase, input, main } of turns) {
    const sessionTools = ['first', 'cancel', 'meta'].includes(phase) ? ['lookup', 'removed'] : ['added', 'lookup'];
    const expected = main ? [...sessionTools.map(toolName), ...residualMetaTools].sort() : [];
    assert.deepEqual(names(input), expected, 'Unexpected tool declarations (' + phase + ')');
  }
});
