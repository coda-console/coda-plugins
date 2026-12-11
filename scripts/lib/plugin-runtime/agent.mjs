import { randomBytes } from 'node:crypto';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { AGENT_METHODS, agentCapabilitiesProblem, agentMessageProblem, agentValueProblem } from '@coda-console/protocol/agent';
import { AgentProcess, clientCapabilities, explain, instructionsBlock, schemas } from '../../../test/helpers/agent.mjs';
import { bindTools } from './environment.mjs';

const OPEN = 30_000, TURN = 180_000, CANCEL = 15_000;
const BOOKKEEPING = new Set(['available_commands_update', 'current_mode_update', 'config_option_update', 'session_info_update', 'usage_update']);
const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const textBlock = text => ({ type: 'text', text });
const optionalValue = (schema, value, where) => value === undefined ? null : agentValueProblem(schema, value, where);

function requireValid(problem) {
  if (problem) throw new Error(problem);
}

function acp(schema, value, where) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`${where} 不合 ACP schema：${explain(parsed.error, value)}`);
}

function checkConfig(options, where) {
  if (options == null) return;
  if (!Array.isArray(options)) throw new Error(`${where} 须为数组`);
  for (const [index, config] of options.entries()) {
    const at = `${where}[${index}]`;
    acp(schemas.zSessionConfigOption, config, at);
    if (config.type !== 'select') continue;
    for (const entry of config.options.flatMap(option => option.options ?? [option])) {
      requireValid(optionalValue('default.json', entry._meta?.coda, `${at} 选项 ${entry.value} 的 _meta.coda`));
    }
  }
}

function checkModes(declared, info, say) {
  const option = info.configOptions?.find(item => item.category === 'mode' && item.type === 'select');
  if (!option && info.modes != null) acp(schemas.zSessionModeState, info.modes, 'modes');
  const offered = new Set(option
    ? option.options.flatMap(item => item.options ?? [item]).filter(item => !item._meta?.coda?.default).map(item => item.value)
    : info.modes?.availableModes.map(item => item.id));
  const missing = declared.filter(([, id]) => !offered.has(id));
  if (missing.length) say.fail('agent.modes', `模式目录缺少 ${missing.map(([slot, id]) => `${slot}=${id}`).join('、')}`);
  else say.pass('agent.modes', `模式目录包含清单声明的 ${declared.length} 个模式 ID`);
}

async function withAgent(context, workspace, agent, say, run) {
  const sessions = new Set(), waits = new Map(), pending = [];
  let opening = false, probing = false, rootSession, turnText = '';
  let waitCount = 0, invalidWaits = 0;
  function receive(message) {
    const { method, params } = message;
    if (message.jsonrpc !== '2.0' || typeof method !== 'string') return say.fail('agent.wire', 'Agent 发来了不合格式的 JSON-RPC 消息');
    if (opening && !('id' in message) && (method === '_coda/wait' || method === 'session/update')) {
      pending.push(message);
      return;
    }
    if (probing && ('id' in message || method === '_coda/wait'
      || (method === 'session/update' && !BOOKKEEPING.has(params?.update?.sessionUpdate)))) {
      say.fail('agent.probe', `配置探测期间发出了 ${method} 执行消息`);
    }
    if ('id' in message) {
      // The checker has no approval UI. Always cancel permission requests.
      if (method === 'session/request_permission') proc.respond(message.id, { outcome: { outcome: 'cancelled' } });
      else proc.respondError(message.id, -32601, 'Method not found');
      return;
    }
    try {
      if (method === 'session/update') {
        acp(schemas.zSessionNotification, params, method);
        if (!sessions.has(params.sessionId)) throw new Error(`${method} 的会话 ID 未登记：${params.sessionId}`);
        const { update } = params;
        if (update.sessionUpdate === 'config_option_update') checkConfig(update.configOptions, `${method} configOptions`);
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          requireValid(optionalValue('review.json', update._meta?.coda?.review, `${method} _meta.coda.review`));
        }
        if (update.sessionUpdate === 'usage_update') {
          requireValid(optionalValue('usage.json', update._meta?.coda, `${method} _meta.coda`));
        }
        if (params.sessionId === rootSession && update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          turnText += update.content.text;
        }
      } else if (Object.hasOwn(AGENT_METHODS, method)) {
        requireValid(agentMessageProblem(method, params));
        if (method === '_coda/wait') {
          const { sessionId, waitId, state, childSessionId } = params, key = JSON.stringify([sessionId, waitId]);
          if (!sessions.has(sessionId)) throw new Error(`_coda/wait 的会话 ID 未登记：${sessionId}`);
          if (TERMINAL.has(waits.get(key))) throw new Error(`_coda/wait 在活动 ${waitId} 已进入终态后又报告了 ${state}`);
          waits.set(key, state);
          if (childSessionId) sessions.add(childSessionId);
          waitCount++;
        }
      }
    } catch (error) {
      if (method === '_coda/wait') invalidWaits++;
      say.fail('agent.notification', error.message);
    }
  }

  const { processes } = context;
  const proc = new AgentProcess({
    command: agent.command, cwd: workspace.cwd, env: workspace.env, start: processes.spawn.bind(processes),
    onMessage: receive,
    onNoise: (_line, why) => { if (why !== 'not-json') say.fail('agent.wire', 'JSON-RPC 消息须为对象'); },
  });
  async function ask(method, params, schema, timeout = OPEN) {
    const reply = await proc.request(method, params, { timeout });
    if (reply.jsonrpc !== '2.0' || Object.hasOwn(reply, 'error') === Object.hasOwn(reply, 'result')) {
      throw new Error(`${method} 的 JSON-RPC 答复格式有误`);
    }
    if (Object.hasOwn(reply, 'error')) {
      requireValid(optionalValue('failure.json', reply.error?.data?._meta?.coda?.failure, 'error.data._meta.coda.failure'));
      const { code, message } = reply.error ?? {};
      if (code === -32000) {
        const error = new Error(`${method} 需要登录：${message}`);
        error.unverified = true;
        throw error;
      }
      throw new Error(`${method} 返回错误 ${code}：${message}`);
    }
    acp(schema, reply.result, method);
    return reply.result;
  }

  try {
    const init = await ask('initialize', { protocolVersion: PROTOCOL_VERSION, clientInfo: { name: 'coda-plugin-runtime', version: '1.0.0' },
      clientCapabilities: clientCapabilities() }, schemas.zInitializeResponse);
    if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error(`ACP 协议版本为 ${init.protocolVersion}，预期 ${PROTOCOL_VERSION}`);
    const caps = init.agentCapabilities ?? {};
    requireValid(agentCapabilitiesProblem(caps._meta));
    requireValid(optionalValue('steering.json#/$defs/capabilities', init._meta, 'initialize result._meta'));
    if (caps.sessionCapabilities?.systemPrompt != null) {
      acp(schemas.zSessionSystemPromptCapabilities, caps.sessionCapabilities.systemPrompt, 'sessionCapabilities.systemPrompt');
    }
    await run({
      caps,
      async open({ sessionId, instructions, probe } = {}) {
        if (sessionId !== undefined && caps.loadSession !== true) throw new Error('新进程未声明 loadSession');
        const params = { cwd: workspace.cwd, mcpServers: [] };
        if (instructions && caps.sessionCapabilities?.systemPrompt != null) {
          params.systemPrompt = { mode: 'append', content: [textBlock(instructions)] };
        }
        if (probe) params._meta = { coda: { probe: true } };
        if (sessionId !== undefined) params.sessionId = sessionId;
        probing = !!probe;
        opening = true;
        const info = await (sessionId === undefined
          ? ask('session/new', params, schemas.zNewSessionResponse)
          : ask('session/load', params, schemas.zLoadSessionResponse));
        if (sessionId !== undefined && info.sessionId !== undefined && info.sessionId !== sessionId) {
          throw new Error('session/load 返回了不同的会话 ID');
        }
        rootSession = sessionId ?? info.sessionId;
        if (!rootSession?.trim()) throw new Error('session/new 没有给出非空 sessionId');
        sessions.add(rootSession);
        opening = false;
        for (const message of pending.splice(0)) receive(message);
        checkConfig(info.configOptions, 'configOptions');
        return { info, sessionId: rootSession };
      },
      async prompt(prompt, { cancel = false } = {}) {
        turnText = '';
        const params = { sessionId: rootSession, prompt };
        let sent = false;
        const timer = cancel ? setTimeout(() => {
          sent = true;
          proc.notify('session/cancel', { sessionId: rootSession });
        }, 250) : null;
        try {
          const result = await ask('session/prompt', params, schemas.zPromptResponse, cancel ? CANCEL : TURN);
          if (!cancel) {
            if (result.stopReason === 'cancelled') throw new Error('普通轮次意外返回 cancelled');
            return { text: turnText, stopReason: result.stopReason };
          }
          if (!sent) say.unverified('live.cancel', '轮次在发出 session/cancel 前已结束');
          else if (result.stopReason !== 'cancelled') say.fail('live.cancel', `session/cancel 后预期 cancelled，实际为 ${result.stopReason}`);
          else say.pass('live.cancel', 'session/cancel 后轮次返回 cancelled');
        } finally { clearTimeout(timer); }
      },
    });
  } catch (error) {
    say[error.unverified ? 'unverified' : 'fail']('agent.rpc', error.message);
  } finally {
    await processes.stop(proc.child);
    proc.child.stdout.destroy();
    proc.child.stderr.destroy();
  }
  return { waitCount, invalidWaits };
}

export async function checkAgents(context, options, report) {
  const { agents = [], agentTools = {} } = context.manifest.contributes ?? {};
  const selected = agents.filter(agent => options.agentId === undefined || agent.id === options.agentId);
  if (!selected.length) {
    report.scope('agent').fail('agent.missing', options.agentId ? `清单没有 Agent ${options.agentId}` : '清单没有声明 contributes.agents');
    return;
  }

  for (const agent of selected) {
    const say = report.scope('agent', agent.id), workspace = context.workspace();
    const tools = await bindTools(context, workspace);
    const missing = (Object.hasOwn(agentTools, agent.id) ? agentTools[agent.id] : []).filter(name => !tools.get(name)?.file);
    if (missing.length) {
      for (const name of missing) say.fail('agent.tool', `缺少必需工具 ${name}：${tools.get(name)?.problem ?? '未在 contributes.tools 中声明'}`);
      continue;
    }

    const { manual, auto, full, safe = [] } = agent.modes ?? {};
    const safeModes = Array.isArray(safe) ? safe : [safe];
    const declared = [['manual', manual], ['auto', auto], ['full', full], ...safeModes.map(id => ['safe', id])]
      .filter(([, id]) => typeof id === 'string' && id);
    await withAgent(context, workspace, agent, say, async ({ caps, open }) => {
      say.pass('agent.initialize', `ACP initialize 通过（版本 ${PROTOCOL_VERSION}）`);
      const probe = caps._meta?.coda?.probe !== undefined;
      if (probe || declared.length) {
        const { info } = await open({ probe });
        if (probe) {
          const model = info.configOptions?.find(option => option.category === 'model')?.currentValue ?? info.models?.currentModelId;
          if (typeof model !== 'string' || !model.trim()) throw new Error('配置探测没有返回当前模型');
          say.pass('agent.probe', `配置探测返回当前模型 ${model}`);
        }
        if (declared.length) checkModes(declared, info, say);
      }
    });
    if (options.live && say.ok) {
      await checkLive(context, workspace, agent, options.prompt, report.scope('live', agent.id));
    }
  }
}

async function checkLive(context, workspace, agent, prompt, say) {
  const word = `coda-${randomBytes(5).toString('hex')}`;
  const instructions = `If the user asks for the Coda check word, reply with exactly ${word} and nothing else.`;
  const input = [textBlock(prompt)];
  let loadId, canLoad;
  const first = await withAgent(context, workspace, agent, say, async ({ caps, open, prompt }) => {
    const { sessionId } = await open({ instructions });
    const question = textBlock('What is the Coda check word?');
    const answer = await prompt(caps.sessionCapabilities?.systemPrompt != null ? [question] : [instructionsBlock(instructions), question]);
    if (answer.text.includes(word)) say.pass('live.instructions', '首轮回复包含会话指令里的检查词');
    else say.fail('live.instructions', '首轮回复缺少会话指令里的检查词');
    const normal = await prompt(input);
    say.pass('live.prompt', `session/prompt 完成（${normal.stopReason}）`);
    await prompt(input, { cancel: true });
    loadId = sessionId;
    canLoad = caps.loadSession === true;
  });
  let restored;
  if (loadId && !canLoad) say.unverified('live.load', 'Agent 未声明 loadSession，无法核对会话恢复');
  else if (loadId) {
    restored = await withAgent(context, workspace, agent, say, async ({ open, prompt }) => {
      await open({ sessionId: loadId, instructions });
      const turn = await prompt(input);
      say.pass('live.load', `新进程通过 session/load 恢复会话，后续轮次完成（${turn.stopReason}）`);
    });
  }
  if (loadId && !first.invalidWaits && !restored?.invalidWaits) {
    say.pass('live.waits', `已校验 ${first.waitCount + (restored?.waitCount ?? 0)} 条 _coda/wait 通知`);
  }
}
