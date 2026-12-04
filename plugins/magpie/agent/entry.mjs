import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { readFrames } from '@coda-console/protocol/frames';
import { acceptRemoteFrame } from './remote-acp.mjs';
import { startRouter } from './router.mjs';

const rpc = { jsonrpc: '2.0' };
const help = '好友 · Claude 通过本机 Magpie 路由已授权好友的 Claude 会话。\n';
if (process.argv.includes('--help')) process.stdout.write(help);
else await run();

async function run() {
  const stop = new AbortController(), signal = stop.signal;
  let turn = new AbortController();
  const approvals = new Map(), requests = new Map(), callbacks = new Map();
  const forwarded = new Set();
  const local = readFrames(Readable.toWeb(process.stdin));
  const send = (to, frame) => new Promise((resolve, reject) => {
    if (to.destroyed || !to.writable) return reject(new Error('好友 Claude 已断开'));
    to.write(JSON.stringify(frame) + '\n', error => error ? reject(error) : resolve());
  });
  const reply = value => send(process.stdout, { ...rpc, ...value });
  const answer = (id, result) => reply({ id, result });
  const fail = (id, message) => reply({ id, error: { code: -32603, message } });
  const record = process.env.CODA_SESSION_TMP && join(process.env.CODA_SESSION_TMP, 'magpie-claude.json');
  let router, child, peer, hello, opening, sessionId, target, root, closed, prompt;

  const cancel = () => turn.abort(new Error('会话已取消'));
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(name, () => {
    stop.abort(new Error('会话已结束'));
    void local.return();
  });

  async function approve(command, cwd, signal) {
    signal.throwIfAborted();
    if (!sessionId || prompt === undefined) throw new Error('Shell 没有正在运行的主控轮次');
    const id = 'magpie-shell-' + randomUUID(), decision = Promise.withResolvers();
    const abort = () => decision.resolve(false);
    approvals.set(id, decision);
    signal.addEventListener('abort', abort, { once: true });
    const toolCall = { toolCallId: id, title: command, kind: 'execute', status: 'pending', rawInput: { command, cwd } };
    try {
      await reply({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', ...toolCall } } });
      await reply({ id, method: 'session/request_permission', params: { sessionId, toolCall,
        options: [{ optionId: 'allow', name: '仅此次允许', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }] } });
      const allowed = await decision.promise;
      if (signal.aborted) await reply({ method: '$/cancel_request', params: { requestId: id } });
      await reply({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: id,
        status: allowed && !signal.aborted ? 'completed' : 'failed' } } });
      return allowed && !signal.aborted;
    } finally { approvals.delete(id); signal.removeEventListener('abort', abort); }
  }

  async function mcp(frame) {
    const current = new AbortController();
    callbacks.set(frame.mcp, current);
    try {
      const toolCall = frame.request?.method === 'POST' && JSON.parse(frame.request.body)?.method === 'tools/call';
      if (toolCall && prompt === undefined) throw new Error('工具调用没有正在运行的轮次');
      const active = AbortSignal.any(toolCall ? [signal, current.signal, turn.signal] : [signal, current.signal]);
      const result = await router.request(frame.request, active);
      await send(child.stdin, { mcpResult: frame.mcp, result });
    } catch {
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
        await reply(value);
      }
      throw new Error('出借端 Claude 已断开');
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

  async function connect(message) {
    if (opening || child) throw new Error('每个代理 Agent 只运行一个好友会话');
    opening = true;
    try {
      const params = message.params ?? {}, loading = message.method === 'session/load';
      root = await realpath(params.cwd);
      const saved = loading && record ? JSON.parse(await readFile(record, 'utf8')) : null;
      if (loading && (!saved || saved.session !== params.sessionId || saved.root !== root))
        throw new Error('该好友会话与当前主控项目不匹配');
      const magpie = JSON.parse(process.env.CODA_TOOLS ?? '{}').magpie;
      child = spawn('coda-friends-claude', [], { stdio: ['pipe', 'pipe', 'pipe'], signal });
      child.on('error', () => {});
      child.stderr.resume();
      peer = readFrames(Readable.toWeb(child.stdout), { maxBytes: 2 * 1024 * 1024 });
      const { value: greeting } = await peer.next();
      const targets = greeting?.targets ?? [];
      const selected = JSON.parse(process.env.CODA_PLUGIN_SETTINGS ?? '{}')['magpie.friendClaude'];
      const choices = selected ? targets.filter(item => item.id === selected || item.location === selected) : targets;
      if (!saved && choices.length > 1) throw new Error('有多位好友借出了 Claude，请在 Magpie 插件设置中指定出借好友');
      target = saved?.target ?? choices[0]?.id;
      if (!target || !targets.some(item => item.id === target))
        throw new Error(selected ? '指定出借好友的 Claude 不可用，请检查 Magpie 设置和好友授权' : '没有可用的好友 Claude，请先在出借机授予 Claude SDK');
      router = await startRouter(root, { command: magpie, approve, signal, signalOf: () => turn.signal });
      await send(child.stdin, { target, participant: process.env.CODA_THREAD_ID ?? randomUUID() });
      const { value: ready } = await peer.next();
      if (!ready?.ready) throw new Error(ready?.error ?? '好友 Claude 没有启动');
      void down();
      await ask('initialize', hello ?? { protocolVersion: 1 });
      const opened = await ask(message.method, { ...(loading ? { sessionId: params.sessionId } : {}),
        cwd: '.', ...(params.systemPrompt === undefined ? {} : { systemPrompt: params.systemPrompt }), mcpServers: [] });
      sessionId = opened.sessionId ?? params.sessionId;
      if (record && !loading) {
        const temporary = record + '.' + randomUUID();
        await writeFile(temporary, JSON.stringify({ target, session: sessionId, root }), { mode: 0o600 });
        await rename(temporary, record);
      }
      return withMode(opened);
    } catch (error) {
      child?.kill();
      await router?.close();
      router = null;
      throw error;
    } finally { opening = false; }
  }

  try {
    for await (const message of local) {
      const { id, method, params } = message;
      if (!method && approvals.has(id)) {
        const decision = message.result?.outcome;
        approvals.get(id).resolve(decision?.outcome === 'selected' && decision.optionId === 'allow');
        continue;
      }
      if (method === 'initialize') {
        hello = params;
        await answer(id, { protocolVersion: 1, agentInfo: { name: 'magpie-claude-proxy', version: '1' },
          agentCapabilities: { loadSession: true, sessionCapabilities: { systemPrompt: {} }, _meta: { coda: { waits: {}, compact: {}, sessionState: {} } } } });
      } else if (method === 'session/new' || method === 'session/load') {
        void connect(message).then(result => answer(id, result), error => fail(id, error.message)).catch(() => {});
      } else if (method === 'session/set_mode' || method === 'session/set_config_option') {
        if (method === 'session/set_mode' || params.configId === 'mode') {
          if (id !== undefined) await answer(id, {});
        } else if (child && !closed) {
          void ask(method, params).then(result => answer(id, withMode(result)), error => fail(id, error.message)).catch(() => {});
        } else await fail(id, closed?.message ?? '好友会话还没有打开');
      } else if (child && sessionId && !closed) {
        if (method === 'session/prompt') {
          if (prompt !== undefined) { await fail(id, '好友 Claude 正在处理上一轮'); continue; }
          if (params.prompt?.some(item => item.type === 'resource' || item.type === 'resource_link')) {
            await fail(id, '请用主控项目内的相对路径引用文件'); continue;
          }
          turn = new AbortController();
          prompt = id;
        }
        if (method === 'session/cancel') cancel();
        if (method && id !== undefined) forwarded.add(id);
        await send(child.stdin, { acp: message });
      } else if (id !== undefined) await fail(id, closed?.message ?? '好友会话还没有打开');
    }
  } finally {
    cancel();
    stop.abort();
    await router?.close();
  }
}

function withMode(result) {
  return { ...result, configOptions: [
    ...(result?.configOptions ?? []).filter(one => one.category !== 'mode'),
    { id: 'mode', category: 'mode', name: '审批', type: 'select', currentValue: 'manual',
      options: [{ value: 'manual', name: '主控审批' }] },
  ] };
}
