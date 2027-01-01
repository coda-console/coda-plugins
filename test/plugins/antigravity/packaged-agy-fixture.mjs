import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { apiError, input } from './background-fixture.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const sessionFile = home => join(home, 'fake-history');
const CAPACITY = 'UNAVAILABLE (code 503): No capacity available for this model';

export function agy(testDir) {
  if (process.argv.includes('--help')) return;
  const scenario = JSON.parse(readFileSync(join(testDir, 'scenario.json'), 'utf8'));
  const home = process.env.HOME;
  const config = join(home, '.gemini/config/mcp_config.json');
  const credential = join(home, '.gemini/antigravity-cli/antigravity-oauth-token');
  const settings = join(home, '.gemini/antigravity-cli/settings.json');
  const preset = join(home, '.gemini/config/agents/coda-packaged/agent.md');
  const sealed = process.argv.includes('coda-packaged');
  const servers = sealed ? JSON.parse(readFileSync(config, 'utf8')).mcpServers : {};
  const trace = value => appendFileSync(join(testDir, 'agy.ndjson'), JSON.stringify(value) + '\n');
  trace({ pid: process.pid, sealed, home, cwd: process.cwd(), scratch: process.env.TMPDIR,
    empty: !readdirSync(process.cwd()).length, servers, ...(sealed && { env: process.env }), args: process.argv.slice(2),
    ...(sealed && { configMode: statSync(config).mode & 0o777, tokenMode: statSync(credential).mode & 0o777,
      tokenInstalled: JSON.parse(readFileSync(credential, 'utf8')).token.refresh_token === 'fixture-cli-credential',
      preset: readFileSync(preset, 'utf8'), settings: JSON.parse(readFileSync(settings, 'utf8')) }) });
  if (scenario.exitWith && (!scenario.exitOnOpen || servers.coda)) {
    process.stderr.write(scenario.exitWith + '\n', () => process.exit(14));
    return;
  }
  const mcp = servers.coda && relay(servers.coda, trace, scenario);
  const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const result = (id, result) => send({ id, result });
  const mode = { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'auto', options: [{ value: 'auto' }, { value: 'default' }] };
  const modes = { currentModeId: 'auto', availableModes: [{ id: 'auto' }, { id: 'default' }] };
  let model = 'flash', effort = 'low', holding, nativeCallbacks = [];
  const option = (id, currentValue, values) => ({ id, name: id, category: id, type: 'select', currentValue,
    options: values.map(value => ({ value, name: value })) });
  const options = () => [mode, option('model', model, ['flash', 'pro']), option('thought_level', effort, model === 'pro' ? ['low', 'high'] : ['low'])];
  const update = update => send({ method: 'session/update', params: { sessionId: SESSION, update } });
  const chunk = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  createInterface({ input: process.stdin }).on('line', async line => {
    const { id, method, params, error } = JSON.parse(line);
    trace({ method, params, id, ...(error && { error }) });
    if (method === 'initialize') result(id, { protocolVersion: 1, agentCapabilities: {
      loadSession: false, promptCapabilities: { image: true },
      sessionCapabilities: { additionalDirectories: {} }, _meta: { antigravity: { systemPrompt: { append: true } } },
    } });
    if (['session/new', 'session/load', 'session/resume'].includes(method)) {
      if (scenario.openDelay) await delay(scenario.openDelay);
      if (method !== 'session/new' && scenario.restoreError) { send({ id, error: scenario.restoreError }); return; }
      if (method !== 'session/new' && (!existsSync(sessionFile(home)) || params.sessionId !== SESSION)) {
        send({ id, error: { code: -32002, message: 'Session not found: ' + params.sessionId } });
        return;
      }
      writeFileSync(sessionFile(home), SESSION);
      result(id, { sessionId: SESSION, modes, configOptions: options(), received: params });
    }
    if (method === 'session/set_config_option') {
      if (params.configId === 'model') { model = params.value; effort = 'low'; }
      if (params.configId === 'thought_level') effort = params.value;
      update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
      result(id, { configOptions: options() });
    }
    if (method === 'session/cancel' && holding !== undefined) {
      result(holding, { stopReason: 'cancelled' });
      holding = undefined;
    }
    if (method === 'session/prompt') {
      const text = params.prompt[0]?.text;
      if (text === 'hold') {
        holding = id;
        chunk('holding');
        return;
      }
      if (text === 'callbacks') {
        holding = id;
        nativeCallbacks = ['fs/read_text_file', 'terminal/create', 'session/request_permission'];
        for (const method of nativeCallbacks) send({ id: method, method, params: { sessionId: SESSION,
          options: [{ kind: 'allow_once', optionId: 'bad' }], path: '/private/host' } });
        return;
      }
      if (text === 'exit') process.exit(32);
      if (text === '404') chunk('⚠ NOT_FOUND (code 404): Requested entity was not found.');
      if (text === '503') chunk('⚠ ' + CAPACITY);
      if (text === 'quota') chunk('⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h.');
      if (text === 'retry') { chunk('⚠ API error (attempt 1): request failed: stream idle timeout (5m0s)'); chunk('done'); }
      if (text === 'transcript') {
        const file = join(home, '.gemini/antigravity-cli/brain', SESSION, '.system_generated/logs/transcript.jsonl');
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, [input(1), apiError(2, CAPACITY)].map(step => JSON.stringify(step)).join('\n') + '\n');
      }
      if (['usage', 'usage-fail', 'usage-exit'].includes(text)) {
        const used = n => ({ inputTokens: 10 * n, outputTokens: n, cachedReadTokens: 0, thoughtTokens: 0, totalTokens: 11 * n });
        for (const n of [1, 2]) update({ sessionUpdate: 'usage_update', used: n, size: 100, _meta: { antigravity: { turnUsage: used(n) } } });
        if (text === 'usage-exit') { process.stdout.write('', () => process.exit(32)); return; }
        if (text === 'usage-fail') send({ id, error: { code: -32603, message: 'x', data: { service: 1 } } });
        else result(id, { stopReason: 'end_turn', usage: used(2) });
        return;
      }
      result(id, { stopReason: 'end_turn', received: params, tools: await mcp });
    }
    if (!method && nativeCallbacks.includes(id)) {
      if (error?.code !== -32601) process.exit(58);
      nativeCallbacks = nativeCallbacks.filter(value => value !== id);
      if (!nativeCallbacks.length) result(holding, { stopReason: 'end_turn' });
    }
  });
}

async function relay(config, trace, scenario) {
  if (scenario.noDelivery) return;
  if (scenario.relayDelay) await delay(scenario.relayDelay);
  const args = scenario.relayPreload ? ['--import', scenario.relayPreload, ...config.args] : config.args;
  const proc = spawn(config.command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  proc.stdin.on('error', () => {});
  const pending = new Map();
  createInterface({ input: proc.stdout }).on('line', line => {
    const frame = JSON.parse(line);
    pending.get(frame.id)?.(frame);
  });
  const ask = (id, method, params) => new Promise(resolve => {
    pending.set(id, resolve);
    send({ id, method, params });
  });
  const send = frame => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  await ask(1, 'initialize', { protocolVersion: '2025-03-26' });
  send({ method: 'notifications/initialized' });
  let cursor = scenario.mcpBoundary ? null : undefined;
  const names = [];
  do {
    const { result: page } = await ask(2, 'tools/list', cursor === undefined ? {} : { cursor });
    names.push(...page.tools.map(tool => tool.name));
    cursor = page.nextCursor;
    if (cursor && scenario.pageDelay) await delay(scenario.pageDelay);
  } while (cursor);
  trace({ delivered: names });
  if (scenario.mcpBoundary) {
    send({ method: 'notifications/fixture' });
    const blocked = {};
    for (const method of ['resources/list', 'resources/read', 'prompts/list', 'coda/plugin_tools'])
      blocked[method] = (await ask(method, method, { uri: 'fixture://resource' })).error?.code;
    const unknown = await ask('unknown', 'tools/call', { name: 'not-listed' });
    const ping = await ask('ping', 'ping');
    return { names, ping, blocked, unknown: unknown.error?.code };
  }
  if (!scenario.callMcp) return { names };
  const first = await ask(3, 'tools/call', { name: 'first', arguments: {} });
  const second = await ask(4, 'tools/call', { name: 'second' });
  const hung = ask('hung', 'tools/call', { name: 'first', arguments: { hold: true } });
  send({ method: 'notifications/cancelled', params: { requestId: 'hung', reason: 'fixture' } });
  return { names, first, second, cancelled: await hung };
}
