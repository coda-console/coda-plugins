// Real OpenCode, deterministic local model, no external model or credentials.
// OPENCODE_TEST_BINARY=/absolute/path/to/opencode node --test test/plugins/opencode/shells-native.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentProcess } from '../../helpers/agent.mjs';
import { pluginDir } from '../plugin.mjs';

const binary = process.env.OPENCODE_TEST_BINARY;
// The `joined` scenario's own native plugin: writes a file once OpenCode has enqueued a background command's result.
const enqueuedPlugin = file => `import { writeFileSync } from 'node:fs';
export default { id: 'test.enqueued', async setup(ctx) {
  const abort = new AbortController(), events = ctx.event.subscribe({ signal: abort.signal })[Symbol.asyncIterator]();
  const first = events.next();
  void (async () => {
    for (let next = await first; !next.done; next = await events.next())
      if (next.value.type === 'session.inbox.enqueued' && next.value.data.item.payload?.metadata?.source === 'shell')
        writeFileSync(${JSON.stringify(file)}, '');
  })().catch(() => {});
  return () => abort.abort();
} };
`;
const quote = s => `'${s.replaceAll("'", "'\\''")}'`;
for (const scenario of ['success', 'nonzero', 'timeout', 'fast', 'cancel-handling', 'plugins-file', 'plugins-file-env', 'config-env', 'joined', 'stop', 'stop-unavailable', 'foreground'])
test(scenario === 'foreground' ? 'real OpenCode: a foreground command is shown as it runs, then by its own result'
  : `real OpenCode: background shell ${scenario}, including native notification handling`,
  { skip: !binary, timeout: 30_000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'coda-oc-shell-test-')), release = join(root, 'release'), step = join(root, 'step'), pidFile = join(root, 'pid');
    const enqueued = join(root, 'enqueued'), observer = join(root, 'observer');
    const messages = [], watchers = new Set();
    let turns = 0, requests = [];
    const server = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); res.end('{"data":[]}'); return; }
      requests.push(body);
      if (!body.stream) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: 'chat_test', object: 'chat.completion', created: 1, model: 'native',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Shell fixture' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })); return;
      }
      const primary = body.tools?.some(t => t.function?.name === 'shell');
      if (primary) turns++;
      for (const w of watchers) w();
      if (primary && turns === 3 && scenario === 'cancel-handling') return; // Coda must be able to stop this autonomous execution.
      // The result joined the user's turn: the task is over while that turn still waits for the model.
      if (primary && turns === 3 && scenario === 'joined') await until(() => waits().some(m => m.params.state === 'done'));
      const foreground = scenario === 'joined' && turns === 2;
      const tool = primary && (turns === 1 || foreground);
      res.setHeader('content-type', 'text/event-stream');
      const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_bg', type: 'function',
        function: { name: 'shell', arguments: JSON.stringify(scenario === 'foreground' ? {
          command: `echo 第一行; while ! test -f ${quote(step)}; do sleep 0.05; done; echo 第二行; while ! test -f ${quote(release)}; do sleep 0.05; done; echo 第三行` } : foreground ? {
          // Ends the user's turn's tool only once the background result is waiting in the inbox of that same turn.
          command: `touch ${quote(release)}; while ! test -f ${quote(enqueued)}; do sleep 0.05; done` } : { background: true,
          ...(scenario === 'timeout' ? { timeout: 1000 } : {}),
          command: scenario === 'fast' ? 'echo fast-shell-done'
            : `echo $$ > ${quote(pidFile)}; while ! test -f ${quote(release)}; do sleep 0.05; done; echo shell-fixture-done; exit ${scenario === 'nonzero' ? 7 : 0}` }) } }] }
        : { role: 'assistant', content: turns === 2 ? 'The command is running.' : 'The command finished.' };
      for (const choice of [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }])
        res.write(`data: ${JSON.stringify({ id: `chat_${turns}`, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [choice] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/v1`;
    const pluginsFile = join(root, 'plugins.json');
    if (scenario.startsWith('plugins-file')) writeFileSync(pluginsFile, '[]\n');
    writeFileSync(join(root, 'opencode.json'), JSON.stringify({ model: 'fixture/native', small_model: 'fixture/native',
      autoupdate: false, permission: { '*': 'allow' }, provider: { fixture: { npm: '@ai-sdk/openai-compatible',
        options: { baseURL: url, apiKey: 'none' }, models: { native: { name: 'Fixture', limit: { context: 32768, output: 4096 } } } } } }));
    if (scenario === 'joined') { mkdirSync(observer); writeFileSync(join(observer, 'server.mjs'), enqueuedPlugin(enqueued)); }
    const manifest = JSON.parse(readFileSync(join(pluginDir('opencode'), 'package.json'), 'utf8'));
    // Coda's own plugin with a stop companion that cannot load.
    const plugin = scenario === 'stop-unavailable' ? join(root, 'plugin') : pluginDir('opencode');
    if (scenario === 'stop-unavailable') {
      cpSync(pluginDir('opencode'), plugin, { recursive: true });
      writeFileSync(join(plugin, 'runtime-stop/server.mjs'), "import 'no-such-effect';\n");
    }
    const agent = new AgentProcess({ command: manifest.contributes.agents[0].command, cwd: root,
      env: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'),
        XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state'), OPENCODE_DISABLE_MODELS_FETCH: 'true',
        ...(scenario === 'plugins-file' ? { OPENCODE_CONFIG_CONTENT: `{"plugins":{file:${pluginsFile}}}` } : {}),
        ...(scenario === 'plugins-file-env' ? { PLUGINS_FILE: pluginsFile,
          OPENCODE_CONFIG_CONTENT: '{"plugins":{file:{env:PLUGINS_FILE}}}' } : {}),
        ...(scenario === 'config-env' ? { ALL_CONFIG: '{"autoupdate":false}', OPENCODE_CONFIG_CONTENT: '{env:ALL_CONFIG}' } : {}),
        ...(scenario === 'joined' ? { OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: [{ package: observer }] }) } : {}),
        CODA_NODE: process.execPath, CODA_PLUGIN_PATH: plugin, CODA_TOOLS: JSON.stringify({ opencode: binary }), OPENCODE_PRINT_LOGS: '1' },
      onMessage(m) {
        messages.push(m);
        if (m.method === 'session/request_permission') agent.respond(m.id, { outcome: { outcome: 'selected', optionId: 'once' } });
        for (const w of watchers) w();
      } });
    const nativeLogs = []; agent.child.stderr.on('data', chunk => nativeLogs.push(String(chunk)));
    t.after(() => { if (process.env.OPENCODE_TEST_DEBUG) console.error(nativeLogs.join('').split('\n').filter(l => /plugin|error|coda/i.test(l)).join('\n')); });
    t.after(async () => { await agent.terminate(1000); agent.kill(); server.closeAllConnections();
      await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); });
    const request = async (method, params, timeout = 10_000) => {
      const r = await agent.request(method, params, { timeout }); assert.equal(r.error, undefined, JSON.stringify(r) + agent.stderr); return r.result;
    };
    const waits = () => messages.filter(m => m.method === '_coda/wait' && m.params.kind !== 'subagent');
    const until = predicate => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { watchers.delete(check); reject(new Error(JSON.stringify({ messages, turns,
        requests: requests.map(r => ({ messages: r.messages, tools: r.tools?.map(t => t.function?.name) })), stderr: agent.stderr }))); }, 10_000);
      const check = () => { if (!predicate()) return; clearTimeout(timer); watchers.delete(check); resolve(); };
      watchers.add(check); check();
    });
    await request('initialize', { protocolVersion: 1, clientCapabilities: { _meta: { coda: { waits: {} } } } });
    const session = await request('session/new', { cwd: root, mcpServers: [] });
    if (scenario === 'foreground') {
      const updates = () => messages.map(m => m.params?.update).filter(u => u?.toolCallId === 'call_bg');
      const shown = text => until(() => updates().some(u => !u.status && u.content?.[0].content.text === text));
      const answered = request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Run the shell fixture.' }] }, 25_000);
      answered.catch(() => {}); // Reported below, unless what comes before it failed.
      await shown('第一行\n'); writeFileSync(step, '');
      await shown('第一行\n第二行\n'); writeFileSync(release, '');
      await answered;
      const last = updates().at(-1);
      assert.deepEqual([last.status, last.content], ['completed', [{ type: 'content', content: { type: 'text', text: '第一行\n第二行\n第三行\n' } }]]);
      assert.deepEqual(waits(), []);
      return;
    }
    await request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Run the shell fixture in the background.' }] });
    assert.equal(waits()[0]?.params.state, 'waiting', JSON.stringify({ messages, stderr: agent.stderr }));
    assert.equal(waits()[0].params.toolCallId, 'call_bg');
    assert.equal(waits()[0].params.stoppable, scenario !== 'stop-unavailable',
      '后台命令没有报为可停止：plugins/opencode/runtime-stop 取不到 OpenCode 的内部服务 @opencode/Job（多半是这个 OpenCode 版本改了它）');
    if (!['fast', 'joined'].includes(scenario)) assert.equal(waits().length, 1);
    const stop = () => agent.request('_coda/wait/stop', { sessionId: session.sessionId, waitId: waits()[0].params.waitId }, { timeout: 10_000 });
    if (scenario === 'stop') {
      let pid; // The prompt can be answered before the command has written it.
      while (!(pid = existsSync(pidFile) && Number(readFileSync(pidFile, 'utf8')))) await delay(20);
      const stopped = await Promise.all([stop(), stop()]);
      assert.deepEqual(stopped.map(r => r.result), [{}, {}],
        `停止没有成功：检查 OpenCode 内部服务 @opencode/Job 的 cancel 是否还在、返回是否变了：${JSON.stringify(stopped)}`);
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } else if (scenario !== 'timeout') {
      if (scenario === 'stop-unavailable') assert.ok((await stop()).error);
      writeFileSync(release, '');
    }
    if (scenario === 'cancel-handling') {
      await until(() => turns >= 3 && waits().some(m => m.params.state === 'handling'));
      agent.notify('session/cancel', { sessionId: session.sessionId });
    }
    const terminal = ['nonzero', 'timeout'].includes(scenario) ? 'failed' : scenario === 'stop' ? 'cancelled' : 'done';
    await until(() => waits().some(m => m.params.state === terminal));
    assert.equal(waits().at(-1).params.state, terminal);
    if (scenario === 'cancel-handling') {
      assert.match(waits().at(-1).params.detail, /停止处理/);
      await request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Continue after stopping.' }] });
    }
    if (scenario !== 'fast') assert.deepEqual(waits().map(m => m.params.state), scenario === 'joined' ? ['waiting', terminal] : ['waiting', 'handling', terminal]);
    assert.ok(turns >= (scenario === 'fast' ? 2 : 3), 'native OpenCode handled the shell completion');
    assert.ok(waits().every(m => m.params.sessionId === session.sessionId));
  });
