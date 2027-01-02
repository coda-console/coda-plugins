import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PI_MODE, buildConfigOptions, modelValue, parseModelValue } from './config-options.mjs';
import { discoverTools, initializeProvider } from './isolated-tools.mjs';
import { projectContext } from './project-context.mjs';
import { readLines } from './lines.mjs';
import { assertPiVersion, envForPiCommand, findPi, piVersion } from './pi-command.mjs';
import { PiRpc } from './pi-rpc.mjs';
import { stopChildren } from './shutdown.mjs';
import { TurnUsage, providerServices, answeredWith, failedWith } from './turn-usage.mjs';

const { CODA_ISOLATED_DIR: root, CODA_ISOLATED_MCP: callback } = process.env;
if (!root || !callback) throw new Error('缺少 Core 隔离运行时环境');
const settings = JSON.parse(process.env.CODA_PLUGIN_SETTINGS || '{}');
const piCommand = findPi(settings);
const services = providerServices();
const cwd = join(root, 'workspace');
const env = envForPiCommand({
  HOME: join(root, 'home'), PI_CODING_AGENT_DIR: join(root, 'agent'), PI_OFFLINE: '1',
  PATH: process.env.PATH, TMPDIR: join(root, 'tmp'),
  CODA_PLUGIN_SETTINGS: JSON.stringify({ 'pi.providers': settings['pi.providers'] }),
  CODA_PLUGIN_SECRETS: process.env.CODA_PLUGIN_SECRETS,
  CODA_MODEL_PROVIDERS: process.env.CODA_MODEL_PROVIDERS,
}, piCommand);
for (const dir of [cwd, env.HOME, env.PI_CODING_AGENT_DIR, env.TMPDIR]) mkdirSync(dir, { recursive: true, mode: 0o700 });

const emit = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
let session, providers, servers = [], busy = false, closing = false;

function event(s, record) {
  const turn = s.turn;
  if (!turn) return;
  turn.usage.record(record, s.currentModelValue);
  const update = update => emit({ method: 'session/update', params: { sessionId: s.sessionId, update } });
  const { toolCallId, toolName, result, assistantMessageEvent: chunk } = record;
  switch (record.type) {
    case 'message_update':
      if (chunk?.type === 'text_delta' || chunk?.type === 'thinking_delta')
        update({ sessionUpdate: chunk.type === 'text_delta' ? 'agent_message_chunk' : 'agent_thought_chunk',
          content: { type: 'text', text: chunk.delta } });
      break;
    case 'tool_execution_start':
      update({ sessionUpdate: 'tool_call', toolCallId, title: toolName, status: 'in_progress', rawInput: record.args });
      break;
    case 'tool_execution_end':
      update({ sessionUpdate: 'tool_call_update', toolCallId, status: record.isError || result.isError ? 'failed' : 'completed',
        rawOutput: result, content: result.content.map(content => ({ type: 'content', content })) });
      break;
    case 'agent_end':
      turn.last = record.messages.findLast(message => message.role === 'assistant');
      break;
    case 'agent_settled':
      if (record.aborted || turn.cancelled) turn.resolve({ stopReason: 'cancelled' });
      else if (turn.last?.stopReason === 'error') turn.reject(new Error(turn.last.errorMessage));
      else turn.resolve({ stopReason: turn.last?.stopReason === 'length' ? 'max_tokens' : 'end_turn' });
  }
}

async function configure(s, id, value) {
  if (id === 'mode') {
    if (value !== PI_MODE) throw Object.assign(new Error(`不支持的工作模式：${value}`), { code: -32602 });
    return { configOptions: s.configOptions };
  }
  if (id === 'model' && s.models.some(model => modelValue(model) === value)) {
    await s.pi.send('set_model', parseModelValue(value));
  } else if (id === 'thinking' && s.thinkingLevels.includes(value)) {
    await s.pi.send('set_thinking_level', { level: value });
  } else throw new Error('无效的会话选项');
  const state = await s.pi.send('get_state');
  s.currentModelValue = modelValue(state.model);
  s.currentThinkingLevel = state.thinkingLevel;
  s.thinkingLevels = (await s.pi.send('get_available_thinking_levels')).levels;
  return { configOptions: buildConfigOptions(s) };
}

async function close() {
  const old = session;
  session = undefined;
  await stopChildren([old?.pi], { closeFirst: true });
}

async function open(params, load) {
  await close();
  const sessionId = load ? params.sessionId : randomUUID();
  if (typeof sessionId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sessionId))
    throw new Error('无效的会话 ID');
  const sp = params.systemPrompt;
  if (sp && (!['append', 'replace'].includes(sp.mode) || !Array.isArray(sp.content)
    || sp.content.some(block => block.type !== 'text' || typeof block.text !== 'string'))) throw new Error('会话指令只接受文本块');
  const systemPrompt = sp?.content.some(block => block.text) ? sp.content.map(block => block.text).join('\n\n') : '';
  const [groups, context] = await Promise.all([
    discoverTools(callback, params._meta?.coda?.friendMcpNames ?? servers),
    projectContext(params._meta?.coda?.providerMcpNames ?? providers, (name, params) => initializeProvider(callback, name, params)),
  ]);
  const names = groups.flatMap(group => group.tools.map(tool => tool.name));
  const args = ['--mode', 'rpc', load ? '--session' : '--session-id', sessionId,
    '--no-approve', '--no-context-files', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-mcp', '--no-extensions',
    '--no-tools', ...(names.length ? ['--tools', names.join(',')] : []),
    '-e', join(import.meta.dirname, 'isolated-providers.mjs'), '-e', join(import.meta.dirname, 'isolated-tools.mjs')];
  const file = join(env.TMPDIR, randomUUID());
  const catalog = file + '.models';
  if (closing) throw new Error('会话已关闭');
  writeFileSync(file, JSON.stringify({ groups, systemPrompt, context }), { mode: 0o600 });
  const s = { sessionId };
  s.pi = new PiRpc({
    piCommand, args, cwd, env: { ...env, PI_SESSION_TOOLS: file, PI_SESSION_CATALOG: catalog },
    onEvent: record => event(s, record),
    onExit: () => s.turn?.reject(new Error('会话进程已退出')),
  });
  session = s;
  try {
    s.pi.spawn();
    const state = await s.pi.send('get_state');
    if (state.sessionId !== sessionId || existsSync(file)) throw new Error('隔离会话未就绪');
    const models = JSON.parse(readFileSync(catalog, 'utf8'));
    if (!models.length) throw new Error('没有可用的隔离模型');
    s.models = models.map(({ id, name }) => {
      const { provider, modelId } = parseModelValue(id);
      return { provider, id: modelId, name };
    });
    const restored = load && state.model && models.find(model => model.id === modelValue(state.model));
    return { sessionId, ...await configure(s, 'model', (restored || models[0]).id) };
  } catch (error) {
    await close();
    throw error;
  } finally {
    rmSync(file, { force: true });
    rmSync(catalog, { force: true });
  }
}

async function prompt(s, blocks) {
  // No extension commands, templates or skills are loaded. Only the literal prompt RPC is reachable.
  const message = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
  const images = blocks.filter(block => block.type === 'image').map(({ mimeType, data }) => ({ type: 'image', mimeType, data }));
  const turn = s.turn = { ...Promise.withResolvers(), usage: new TurnUsage(services) };
  s.pi.send('prompt', { message, images }).catch(turn.reject);
  try { return answeredWith(await turn.promise, turn.usage.take()); }
  catch (error) {
    const used = turn.usage.take();
    if (used) error.data = failedWith(error.data, used);
    throw error;
  }
  finally { s.turn = null; }
}

async function dispatch(method, params) {
  if (method === 'initialize') {
    providers = params._meta?.coda?.providerMcpNames;
    servers = params._meta?.coda?.friendMcpNames ?? [];
    const version = assertPiVersion(await piVersion(piCommand, { env }), piCommand);
    return { protocolVersion: 1, agentInfo: { name: 'Pi', version }, agentCapabilities: {
      loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { systemPrompt: {} },
    } };
  }
  if (method === 'session/new' || method === 'session/load') return open(params, method === 'session/load');
  if (!session || session.sessionId !== params.sessionId) throw new Error('未知会话');
  switch (method) {
    case 'session/prompt': return prompt(session, params.prompt);
    case 'session/close': await close(); return {};
    case 'session/set_config_option': return configure(session, params.configId, params.value);
    case 'session/set_model': return configure(session, 'model', params.modelId);
    case 'session/set_mode': return configure(session, 'mode', params.modeId);
    default: throw Object.assign(new Error('不支持的请求'), { code: -32601 });
  }
}

async function receive(line) {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = request;
  if (method === 'session/cancel') {
    if (session?.turn && session.sessionId === params.sessionId) {
      session.turn.cancelled = true;
      session.pi.send('abort').catch(session.turn.reject);
    }
    if (id !== undefined) emit({ id, result: {} });
    return;
  }
  if (id === undefined || !method) return;
  if (busy) return emit({ id, error: { code: -32603, message: '会话忙' } });
  busy = true;
  try { emit({ id, result: await dispatch(method, params) }); }
  catch (error) {
    const code = error.code === -32601 || error.code === -32602 ? error.code : -32603;
    emit({ id, error: { code, message: error.message, data: error.data } });
  } finally { busy = false; }
}

const input = readLines(process.stdin);
input.on('line', receive);
input.once('close', () => { closing = true; void close(); });
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, () => process.stdin.destroy());
