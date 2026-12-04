import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { readFrames } from '@coda-console/protocol/frames';
import { acceptRemoteFrame } from './remote-acp.mjs';
import { startRouter } from './router.mjs';
import { sessionMcp } from './session-mcp.mjs';

const antigravity = process.argv.includes('--antigravity');
const agent = antigravity ? 'Antigravity' : 'Claude';
const rpc = { jsonrpc: '2.0' };
const modeOptions = [{ value: 'manual', name: '人工审批' }, { value: 'full', name: '跳过所有审批' }];
const claudeWorkspace = { type: 'text', text: '本会话的项目工作目录以主控端的 MCP 工作区为准。请用该工作区的工具读取、写入项目文件和执行命令；需要确认路径时，以这些工具的返回为准。Claude 进程在出借端的目录仅用于启动，目录为空不能说明主控项目为空。' };
// Older unbound sessions can still choose a lender on their first turn.
const pendingModel = {
  id: 'model', category: 'model', name: '模型', type: 'select', currentValue: 'borrower-default',
  options: [{ value: 'borrower-default', name: '出借端默认', _meta: { coda: { default: true } } }],
};
const help = `好友 · ${agent} 通过本机 Magpie 路由已授权好友的 ${agent} 会话。\n`;
if (process.argv.includes('--help')) process.stdout.write(help);
else await run();

async function run() {
  const stop = new AbortController(), signal = stop.signal;
  let turn = new AbortController();
  let mode = 'manual', turnMode = mode, configOptions = [pendingModel];

  function withMode(result = {}) {
    if (Array.isArray(result.configOptions)) configOptions = result.configOptions.filter(option => option.category !== 'mode');
    return { ...result, configOptions: [
      ...configOptions,
      { id: 'mode', category: 'mode', name: '审批', type: 'select', currentValue: mode, options: modeOptions },
    ] };
  }
  const approvals = new Map(), choices = new Map(), requests = new Map(), callbacks = new Map();
  const forwarded = new Set();
  const local = readFrames(Readable.toWeb(process.stdin));
  const send = (to, frame) => new Promise((resolve, reject) => {
    if (to.destroyed || !to.writable) return reject(new Error(`好友 ${agent} 已断开`));
    to.write(JSON.stringify(frame) + '\n', error => error ? reject(error) : resolve());
  });
  const reply = value => send(process.stdout, { ...rpc, ...value });
  const answer = (id, result) => reply({ id, result });
  const fail = (id, message) => reply({ id, error: { code: -32603, message } });
  const record = process.env.CODA_SESSION_TMP && join(process.env.CODA_SESSION_TMP, antigravity ? 'magpie-antigravity.json' : 'magpie-claude.json');
  const agentTarget = process.env.CODA_AGENT_TARGET;
  let probe, discovered, toolsReady = false, router, child, peer, hello, opening, sessionId, remoteSession, target, root, systemPrompt, connected, closed, prompt;
  let offeredMcp = [], controllerMcp, bridged = new Set();

  const cancel = () => turn.abort(new Error('会话已取消'));
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(name, () => {
    stop.abort(new Error('会话已结束'));
    void local.return();
  });

  async function approve(command, cwd, signal, existing) {
    signal.throwIfAborted();
    if (!sessionId || prompt === undefined) throw new Error('Shell 没有正在运行的主控轮次');
    if (turnMode === 'full') return true;
    const id = existing?.toolCallId ?? 'magpie-shell-' + randomUUID(), decision = Promise.withResolvers();
    const abort = () => decision.resolve(false);
    approvals.set(id, decision);
    signal.addEventListener('abort', abort, { once: true });
    const toolCall = existing ?? { toolCallId: id, title: command, kind: 'execute', status: 'pending', rawInput: { command, cwd } };
    try {
      if (!existing) await toolUpdate('tool_call', toolCall);
      await reply({ id, method: 'session/request_permission', params: { sessionId, toolCall,
        options: [{ optionId: 'allow', name: '仅此次允许', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }] } });
      const allowed = await decision.promise;
      if (signal.aborted) await reply({ method: '$/cancel_request', params: { requestId: id } });
      if (!existing) await toolUpdate('tool_call_update', { toolCallId: id, status: allowed && !signal.aborted ? 'completed' : 'failed' });
      return allowed && !signal.aborted;
    } finally { approvals.delete(id); signal.removeEventListener('abort', abort); }
  }

  const toolUpdate = (sessionUpdate, fields) => reply({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } } });

  async function runShell(command, cwd, signal, execute) {
    const toolCallId = 'magpie-shell-' + randomUUID();
    const toolCall = { toolCallId, title: command, kind: 'execute', status: 'pending', rawInput: { command, cwd } };
    await toolUpdate('tool_call', toolCall);
    try {
      if (!await approve(command, cwd, signal, toolCall)) throw new Error('主控拒绝了 Shell 命令');
      await toolUpdate('tool_call_update', { toolCallId, status: 'in_progress' });
      const text = await execute();
      const result = JSON.parse(text);
      await toolUpdate('tool_call_update', { toolCallId, status: result.exitCode === 0 ? 'completed' : 'failed', rawOutput: result,
        content: [{ type: 'content', content: { type: 'text', text: result.output } }] });
      return text;
    } catch (error) {
      await toolUpdate('tool_call_update', { toolCallId, status: 'failed', rawOutput: { error: error.message } });
      throw error;
    }
  }

  async function mcp(frame) {
    const current = new AbortController();
    callbacks.set(frame.mcp, current);
    let approvalCallId;
    try {
      const message = frame.request?.method === 'POST' ? JSON.parse(frame.request.body) : null;
      const method = message?.method;
      const toolCall = method === 'tools/call';
      if (toolCall && prompt === undefined) throw new Error('工具调用没有正在运行的轮次');
      const active = AbortSignal.any(toolCall ? [signal, current.signal, turn.signal] : [signal, current.signal]);
      const server = frame.request.server;
      const workspace = !server || server === 'workspace';
      let result = { status: 404, headers: {}, body: '' };
      if (workspace) result = await router.request(frame.request, active);
      else if (bridged.has(server)) {
        if (toolCall && server !== 'coda' && turnMode !== 'full') {
          const tool = String(message.params?.name ?? '');
          const toolCallId = 'magpie-mcp-' + randomUUID();
          const call = { toolCallId, title: server + ' / ' + tool, kind: 'other', status: 'pending', rawInput: message.params?.arguments };
          await toolUpdate('tool_call', call);
          const allowed = await approve(null, root, active, call);
          if (!allowed || active.aborted) {
            await toolUpdate('tool_call_update', { toolCallId, status: 'failed' });
            const denied = { jsonrpc: '2.0', id: message.id, error: { code: -32603, message: '主控拒绝了 MCP 工具调用' } };
            await send(child.stdin, { mcpResult: frame.mcp, result: { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(denied) } });
            return;
          }
          approvalCallId = toolCallId;
          await toolUpdate('tool_call_update', { toolCallId, status: 'in_progress' });
        }
        result = await controllerMcp.request(frame.request, active);
      }
      const answer = { mcpResult: frame.mcp, result };
      if (Buffer.byteLength(JSON.stringify(answer)) >= 2 * 1024 * 1024)
        answer.result = { status: 413, headers: {}, body: '主控 MCP 应答过大' };
      if (approvalCallId) {
        const response = answer.result.status === 200 ? JSON.parse(answer.result.body) : null;
        const status = response?.result && !response.result.isError ? 'completed' : 'failed';
        await toolUpdate('tool_call_update', { toolCallId: approvalCallId, status });
      }
      await send(child.stdin, answer);
      if (workspace && method === 'tools/list' && result.status === 200 &&
          ['workspace__read_file', 'workspace__write_file', 'workspace__bash'].every(name => result.body.includes(JSON.stringify(name))))
        discovered?.resolve();
    } catch {
      if (approvalCallId) await toolUpdate('tool_call_update', { toolCallId: approvalCallId, status: 'failed' }).catch(() => {});
      await send(child.stdin, { mcpResult: frame.mcp, result: { status: 502, headers: {}, body: '主控工具调用已中止' } }).catch(() => {});
    } finally { callbacks.delete(frame.mcp); }
  }

  async function down() {
    try {
      for await (const frame of peer) {
        if (frame.error) throw new Error(frame.error);
        if (frame.mcp) { void mcp(frame); continue; }
        if (frame.mcpCancel) { callbacks.get(frame.mcpCancel)?.abort(); continue; }
        const value = frame.acp;
        if (!value) continue;
        if (value.jsonrpc !== '2.0') continue;
        if (!('method' in value) && requests.has(value.id)) {
          requests.get(value.id).resolve(value);
          continue;
        }
        if (!acceptRemoteFrame(value, forwarded)) {
          if (typeof value.method === 'string' && Object.hasOwn(value, 'id')) {
            await send(child.stdin, { acp: { ...rpc, id: value.id, error: { code: -32601, message: '出借端只能经 MCP 调用主控工具' } } });
          }
          continue;
        }
        if (!('method' in value) && value.id === prompt) { prompt = undefined; cancel(); }
        const message = replaceSession(value, remoteSession, sessionId);
        const update = message.method === 'session/update' && message.params?.update;
        // Coda's mode describes the local approval gate, not the lender SDK's mode.
        if (update?.sessionUpdate === 'current_mode_update') continue;
        if (update?.sessionUpdate === 'config_option_update')
          message.params = { ...message.params, update: withMode(update) };
        await reply(message);
      }
      throw new Error(`出借端 ${agent} 已断开`);
    } catch (error) {
      closed = error;
      for (const request of requests.values()) request.reject(error);
      if (prompt !== undefined) {
        await fail(prompt, error.message).catch(() => {});
        prompt = undefined;
      }
      stop.abort(error);
    }
  }

  async function ask(method, params) {
    const id = 'magpie-' + randomUUID(), result = Promise.withResolvers();
    requests.set(id, result);
    result.promise.catch(() => {});
    try {
      await send(child.stdin, { acp: { ...rpc, id, method, params } });
      const value = await result.promise;
      if (value.error) throw new Error(value.error.message);
      return value.result;
    } finally { requests.delete(id); }
  }

  async function save() {
    if (!record) return;
    const temporary = record + '.' + randomUUID();
    await writeFile(temporary, JSON.stringify({ target, remoteSession, session: sessionId, root }), { mode: 0o600 });
    await rename(temporary, record);
  }

  async function choose(targets, active) {
    if (!targets.length) throw new Error(`没有可用的好友 ${agent}，请先在出借机授权`);
    if (targets.length === 1) return targets[0].id;
    const id = 'magpie-friend-' + randomUUID(), choice = Promise.withResolvers();
    const abort = () => choice.resolve(null);
    choices.set(id, choice);
    active.addEventListener('abort', abort, { once: true });
    try {
      active.throwIfAborted();
      await reply({ id, method: 'elicitation/create', params: {
        sessionId, mode: 'form', message: `选择这次会话使用的好友 ${agent}`,
        requestedSchema: { type: 'object', required: ['friend'], properties: {
          friend: { type: 'string', title: '出借方', oneOf: targets.map(({ id, location }) => ({ const: id, title: location })) },
        } },
      } });
      const result = await choice.promise;
      if (active.aborted) await reply({ method: '$/cancel_request', params: { requestId: id } });
      active.throwIfAborted();
      if (result?.action !== 'accept') throw new Error('已取消选择出借方');
      if (!targets.some(each => each.id === result.content?.friend)) throw new Error('所选出借方无效');
      return result.content.friend;
    } finally {
      active.removeEventListener('abort', abort);
      choices.delete(id);
    }
  }

  async function connect(active, { mayChoose = true } = {}) {
    let routing = false;
    const interrupt = () => child?.kill();
    active.addEventListener('abort', interrupt, { once: true });
    try {
      active.throwIfAborted();
      const magpie = JSON.parse(process.env.CODA_TOOLS ?? '{}').magpie;
      child = spawn('coda-friends-claude', [], { stdio: ['pipe', 'pipe', 'pipe'], signal });
      child.on('error', () => {});
      child.stdin.on('error', () => {});
      child.stderr.resume();
      peer = readFrames(Readable.toWeb(child.stdout), { maxBytes: 2 * 1024 * 1024 });
      const { value: greeting } = await peer.next();
      if (!Array.isArray(greeting?.targets)) throw new Error(greeting?.error ?? `本机好友 ${agent} 网关未运行`);
      const targets = greeting.targets.filter(each => antigravity === (each.agent === 'antigravity'));
      active.throwIfAborted();
      if (!mayChoose && !target && targets.length > 1) return null;
      if (target) {
        if (!targets.some(each => each.id === target)) throw new Error(`这次会话绑定的好友 ${agent} 不可用或授权已撤销`);
      } else {
        target = await choose(targets, active);
        await save();
      }
      active.throwIfAborted();
      if (antigravity) { discovered = Promise.withResolvers(); toolsReady = false; }
      router = await startRouter(root, { command: magpie, approve, signal, signalOf: () => turn.signal, ...(antigravity ? { runShell } : {}) });
      active.throwIfAborted();
      controllerMcp = sessionMcp(offeredMcp, root, signal);
      await send(child.stdin, { target, participant: process.env.CODA_THREAD_ID ?? randomUUID() });
      const { value: ready } = await peer.next();
      if (!ready?.ready) throw new Error(ready?.error ?? `好友 ${agent} 没有启动`);
      bridged = new Set(controllerMcp.names);
      routing = true;
      void down();
      const init = hello ?? { protocolVersion: 1 };
      await ask('initialize', { ...init, _meta: { coda: { friendMcpNames: controllerMcp.names } } });
      const opened = await ask(remoteSession ? antigravity ? 'session/resume' : 'session/load' : 'session/new', {
        ...(remoteSession ? { sessionId: remoteSession } : {}), cwd: '.', mcpServers: [],
        ...(systemPrompt === undefined ? {} : { systemPrompt }),
        _meta: { coda: { ...(probe ? { probe: true } : {}), friendMcpNames: controllerMcp.names } },
      });
      if (!remoteSession) {
        if (typeof opened?.sessionId !== 'string' || !opened.sessionId) throw new Error(`出借端未返回 ${agent} 会话 ID`);
        remoteSession = opened.sessionId;
        await save();
      }
      connected = true;
      const accepted = opened?._meta?.coda?.friendMcpNames;
      bridged = new Set(controllerMcp.names.filter(name => Array.isArray(accepted) && accepted.includes(name)));
      controllerMcp.retain(bridged);
      return withMode({ ...opened, sessionId, _meta: { coda: { friendMcpNames: [...bridged] } } });
    } catch (error) {
      child?.kill();
      await router?.close();
      router = null;
      controllerMcp?.close();
      throw error;
    } finally {
      active.removeEventListener('abort', interrupt);
      // A deferred or failed connection has no ACP reader to release.
      if (!routing) {
        child?.kill();
        await peer?.return();
        child = peer = null;
      }
    }
  }

  async function open(message) {
    if (opening || sessionId) throw new Error('每个代理 Agent 只运行一个好友会话');
    opening = true;
    try {
      const params = message.params ?? {};
      root = await realpath(params.cwd);
      probe = antigravity && params._meta?.coda?.probe === true;
      offeredMcp = process.env.CODA_THREAD_ID && !params._meta?.coda?.probe ? params.mcpServers ?? [] : [];
      // Background catalog probes have no Coda thread and must not send project instructions.
      if (process.env.CODA_THREAD_ID) {
        systemPrompt = params.systemPrompt;
        if (!antigravity) {
          systemPrompt ??= { mode: 'append', content: [] };
          if (systemPrompt.mode === 'append' && Array.isArray(systemPrompt.content))
            systemPrompt = { ...systemPrompt, content: [...systemPrompt.content, claudeWorkspace] };
        }
      }
      if (message.method === 'session/load') {
        const saved = record && JSON.parse(await readFile(record, 'utf8'));
        if (!saved || saved.session !== params.sessionId || saved.root !== root)
          throw new Error('该好友会话与当前主控项目不匹配');
        if (agentTarget && saved.target !== agentTarget)
          throw new Error('该好友会话与所选出借方不匹配');
        ({ session: sessionId, target, remoteSession } = saved);
      } else {
        sessionId = randomUUID();
        target = agentTarget;
        await save();
      }
      return await connect(signal, { mayChoose: false }) ?? withMode({ sessionId });
    } finally {
      opening = false;
    }
  }

  async function waitForTools(signal) {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    timeout.throwIfAborted();
    const stop = Promise.withResolvers();
    const abort = () => stop.reject(timeout.reason);
    timeout.addEventListener('abort', abort, { once: true });
    try {
      await Promise.race([discovered.promise, stop.promise]);
    } catch {
      signal.throwIfAborted();
      throw new Error('出借端 Antigravity 的主控 MCP 工具未就绪');
    } finally {
      timeout.removeEventListener('abort', abort);
    }
  }

  async function promptRemote(message) {
    if (prompt !== undefined) throw new Error(`好友 ${agent} 正在处理上一轮`);
    if (message.params?.prompt?.some(item => item.type === 'resource' || item.type === 'resource_link'))
      throw new Error('请用主控项目内的相对路径引用文件');
    turn = new AbortController();
    const active = AbortSignal.any([signal, turn.signal]), id = message.id;
    prompt = id;
    turnMode = mode;
    try {
      if (!connected) {
        const opened = await connect(active);
        await reply({ method: 'session/update', params: { sessionId, update: {
          sessionUpdate: 'config_option_update', configOptions: opened.configOptions,
        } } });
      }
      if (antigravity && !toolsReady) { await waitForTools(active); toolsReady = true; }
      active.throwIfAborted();
      forwarded.add(id);
      await send(child.stdin, { acp: replaceSession(message, sessionId, remoteSession) });
    } catch (error) {
      if (prompt !== id) return;
      prompt = undefined;
      forwarded.delete(id);
      if (turn.signal.aborted) await answer(id, { stopReason: 'cancelled' });
      else await fail(id, error.message);
    }
  }

  try {
    for await (const message of local) {
      const { id, method, params } = message;
      if (!method && approvals.has(id)) {
        const decision = message.result?.outcome;
        approvals.get(id).resolve(decision?.outcome === 'selected' && decision.optionId === 'allow');
        continue;
      }
      if (!method && choices.has(id)) {
        choices.get(id).resolve(message.result);
        continue;
      }
      if (method === 'initialize') {
        hello = params;
        await answer(id, { protocolVersion: 1, agentInfo: { name: antigravity ? 'magpie-antigravity-proxy' : 'magpie-claude-proxy', version: '1' },
          agentCapabilities: { loadSession: true, sessionCapabilities: { systemPrompt: {} }, _meta: { coda: antigravity ? { probe: {} } : { waits: {}, compact: {}, sessionState: {} } } } });
      } else if (method === 'session/new' || method === 'session/load') {
        void open(message).then(result => answer(id, result), error => fail(id, error.message)).catch(() => {});
      } else if (method === 'session/set_mode' || method === 'session/set_config_option') {
        if (method === 'session/set_mode' || params.configId === 'mode') {
          const next = method === 'session/set_mode' ? params.modeId : params.value;
          if (!sessionId || params.sessionId !== sessionId || !modeOptions.some(option => option.value === next)) {
            if (id !== undefined) await fail(id, '审批模式不可用');
            continue;
          }
          mode = next;
          if (id !== undefined) await answer(id, method === 'session/set_mode' ? {} : withMode());
        } else if (connected && !closed) {
          void ask(method, { ...params, sessionId: remoteSession }).then(result => answer(id, withMode(result)), error => fail(id, error.message)).catch(() => {});
        } else await fail(id, closed?.message ?? '好友会话还没有打开');
      } else if (method === 'session/prompt' && sessionId && !opening && !closed) {
        void promptRemote(message).catch(error => fail(id, error.message)).catch(() => {});
      } else if (method === 'session/cancel') {
        cancel();
        if (connected && !closed && forwarded.has(prompt))
          await send(child.stdin, { acp: replaceSession(message, sessionId, remoteSession) });
      } else if (connected && !closed) {
        if (method && id !== undefined) forwarded.add(id);
        await send(child.stdin, { acp: replaceSession(message, sessionId, remoteSession) });
      } else if (id !== undefined) await fail(id, closed?.message ?? '好友会话还没有打开');
    }
  } finally {
    cancel();
    stop.abort();
    await router?.close();
    controllerMcp?.close();
  }
}

function replaceSession(message, from, to) {
  return from && message.params?.sessionId === from
    ? { ...message, params: { ...message.params, sessionId: to } }
    : message;
}
