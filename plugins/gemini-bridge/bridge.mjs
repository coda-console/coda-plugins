import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { toolContract } from './scripts/tools.mjs';
import { isToolReturn, toolRejection } from './scripts/session.mjs';
import { attachmentCode, interruptedCode, interruptions, invalidRequest, mismatchCode, responseCode, responseMessage, rewriteFailed, validResponseReason, selectionCode, truncatedCode, uploadMark } from './scripts/turn.mjs';

const MODEL = 'gemini-web';
const managedModels = ['gemini-web-hydrogen', 'gemini-web-neon', 'gemini-web-carbon'];
const MAX = 16 * 1024 * 1024;

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store',
    ...(status >= 400 ? { 'x-should-retry': 'false' } : {}) });
  res.end(JSON.stringify(value));
}

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

async function readJSON(stream) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX) throw failure(413, '网页桥消息过大');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

// 只转发 Chat 用到的字段。网页桥只在正文为空时才读取 assistant.tool_calls。
function chatBody(input, owner, managed) {
  const named = owner && managedModels.includes(input?.model);
  if ((!named && input?.model !== MODEL) || !Array.isArray(input.messages) || !input.messages.length)
    throw failure(400, '需要 gemini-web 和非空 messages');
  if (named && !['low', 'medium', 'high'].includes(input.reasoning_effort))
    throw failure(400, '请为 Gemini 网页模型选择低、中或高推理强度');
  const messages = [];
  for (const msg of input.messages) {
    const content = msg?.content;
    if (!msg || msg.images || msg.audio || msg.files || !(typeof content === 'string' ||
        (content == null && msg.role === 'assistant' && msg.tool_calls?.length) ||
        (Array.isArray(content) && content.every(p => p?.type === 'text' && typeof p.text === 'string'))))
      throw failure(400, 'Gemini Bridge 仅支持文本消息和工具调用');
    if (msg.role === 'assistant' && content?.length && msg.tool_calls?.length) {
      messages.push({ role: msg.role, content }, { ...msg, content: null });
    } else messages.push(msg);
  }
  return { model: input.model, codaOwner: owner || undefined, reasoning_effort: named ? input.reasoning_effort : undefined,
    messages, tools: !managed && input.tool_choice === 'none' ? [] : input.tools, tool_choice: input.tool_choice,
    stream: input.stream !== false };
}

// 用过的临时页不能再连。
const recovery = '网页若已断开，请在本机另开一个空白 Gemini 临时对话恢复连接，先核对上次结果再继续。';

const rejected = error => [invalidRequest, rewriteFailed].includes(error?.message);

class ResponseFailure extends Error {
  constructor({ reason, blocked }) {
    super('网页答复失败');
    this.reason = reason;
    this.blocked = blocked;
  }
}

function checkGatewayError(error, beforeContent = true) {
  if (error?.type !== 'bridge_error') return;
  const { code } = error;
  if (code === responseCode) {
    if (validResponseReason(error.reason, error.blocked) && typeof error.message === 'string' &&
        Object.keys(error).length === 3 + (error.reason !== undefined) + (error.blocked !== undefined))
      throw new ResponseFailure(error);
    return;
  }
  if (code === interruptedCode && Object.hasOwn(interruptions, error.reason))
    throw Object.assign(failure(502, interruptions[error.reason]), { layer: 'bridge' });
  if (!beforeContent) return;
  if (code === toolRejection.code) throw toolRejection;
  if (code === selectionCode)
    throw failure(422, '无法确认网页模型和强度，本次网页消息未发送，请核对档位后重新连接。');
  if (code === attachmentCode || code === 'tool_' + attachmentCode)
    throw Object.assign(failure(422, '网页附件或输入核验失败，本次网页消息未发送。' +
      (code.startsWith('tool_') ? '工具已执行，结果未发送，请勿重复执行。' : '') +
      '文件可能已上传给 Google，请勿手动发送残留内容，核对记录后另开空白临时对话重新连接。'), { code: attachmentCode });
  const truncated = code === truncatedCode || code === 'tool_' + truncatedCode;
  if (!truncated && code !== mismatchCode && code !== 'tool_' + mismatchCode) return;
  const reason = truncated ? '网页输入被截断' : '输入框文字或换行不一致';
  const tool = code.startsWith('tool_') ? '工具已执行，结果未送达网页，请勿重复执行。' : '';
  throw failure(422, reason + '，本次网页消息未发送。' + tool +
    '请勿手动发送残留内容，核对记录后另开空白临时对话重新连接。' + (truncated ? '请缩短输入或减少上下文。' : ''));
}

// 固定 IPv4 回环，独立构造请求，不使用代理环境变量、不转发凭据、不跟随跳转。
async function upstream(port, prefix, signal, body, session, turn, onMark) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (session) headers['x-session-id'] = session;
  if (turn) headers['x-coda-turn'] = turn;
  const req = request({ host: '127.0.0.1', port, signal, agent: false, headers,
    method: body ? 'POST' : 'GET', path: prefix + (body ? '/v1/chat/completions' : '/v1/models') });
  // 收到响应头以后仍可取消。此时 ClientRequest 也会收到 error，监听保留到请求结束。
  const reply = await new Promise((resolve, reject) => {
    req.once('response', resolve);
    req.on('error', reject);
    req.end(body);
  });
  onMark?.(reply.headers[uploadMark]);
  if (reply.statusCode !== 200) {
    // 只透出已知的固定提示，不把上游报错或参数原文交给客户端。
    if (prefix && body && reply.statusCode === 502 && reply.headers['content-type']?.startsWith('application/json')) {
      const detail = await readJSON(reply).catch(() => null);
      checkGatewayError(detail?.error);
      if (rejected(detail?.error)) throw failure(422, detail.error.message);
    }
    reply.destroy();
    throw failure(reply.statusCode >= 400 ? reply.statusCode : 502, '网页桥请求失败 (HTTP ' + reply.statusCode + ')');
  }
  return reply;
}

// 上游每个 data 行是一帧。200 也会在流中报错，且正常结束必须有 finish_reason 和 [DONE]。
async function forwardStream(reply, res, signal, { collect, checkCalls }, managed, onMark) {
  if (!reply.headers['content-type']?.startsWith('text/event-stream'))
    throw failure(502, '网页桥未返回事件流');
  reply.setEncoding('utf8');
  let rest = '', finished = false, buffered = '';
  const calls = [];
  let beforeContent = managed;
  for await (const chunk of reply) {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    if (rest.length > MAX) throw failure(502, '网页桥事件过大');
    for (const line of lines) {
      if (line === ': ' + uploadMark) onMark('1');
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        if (!finished) throw failure(502, '网页桥未完成生成');
        if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        res.end(buffered + 'data: [DONE]\n\n');
        return calls.length;
      }
      const frame = JSON.parse(data);
      if (managed) checkGatewayError(frame?.error, beforeContent);
      if (rejected(frame?.error)) throw failure(422, frame.error.message);
      if (frame?.error || !Array.isArray(frame?.choices)) throw failure(502, managed ? '网页桥生成失败' : '网页桥生成失败，请检查网页连接及额度');
      const choice = frame.choices[0];
      if (frame.choices.length > 1 || (choice && finished)) throw failure(502, '网页桥返回了多余的回复');
      // 上游在网页取指令前就发出空的 assistant 首帧。
      if (choice?.delta?.role !== 'assistant' || choice.delta.content !== '' || choice.finish_reason ||
          Object.keys(choice.delta).length !== 2) beforeContent = false;
      if (choice?.delta?.tool_calls != null) collect(calls, choice.delta.tool_calls);
      if (choice?.finish_reason) {
        checkCalls(calls, choice.finish_reason);
        finished = true;
      }
      if (calls.length) {
        buffered += 'data: ' + data + '\n\n';
        if (buffered.length > MAX) throw failure(502, '网页桥工具调用过大');
        continue;
      }
      if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      if (!res.write('data: ' + data + '\n\n')) await once(res, 'drain', { signal });
    }
  }
  throw failure(502, '网页桥响应中断');
}

// 长时间思考没有任何正文。SSE 注释行不进入回复，只让 Pi 的空闲计时（默认 5 分钟，最短可设 30 秒）重新开始。
const keepAliveMs = 15_000;

export function handler(base, port, gateway, ownerBase, box) {
  let busy = false;
  return async (req, res) => {
    // 权限取自宿主登记的独立入口，绝不信任 Chat 传入的标志或请求头。
    const owner = Boolean(gateway && ownerBase && req.url.startsWith(ownerBase + '/'));
    const path = owner ? ownerBase : base;
    const list = req.method === 'GET' && req.url === path + '/models';
    const chat = req.method === 'POST' && req.url === path + '/chat/completions';
    if (!list && !chat) return json(res, 404, { error: { message: '未知接口' } });
    const session = req.headers['x-session-id'];
    const turn = chat ? box?.open({ entry: owner ? 'webchat' : 'openai',
      session: session && createHash('sha256').update(session).digest('hex').slice(0, 16) }, gateway?.revision) : undefined;
    if (chat && busy) {
      const message = '网页桥忙，请等待上一轮结束';
      box?.add(turn, { stage: 'error', layer: 'http', status: 409, text: message });
      box?.finish(turn, { result: 'failed', toolsDelivered: false, message });
      return json(res, 409, { error: { message } });
    }
    if (chat) {
      busy = true;
      // 网页不给用量，答复里的数是估的：Coda 的模型服务入口见到这个头就不记账。
      res.setHeader('x-coda-usage', 'estimated');
    }
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    let submitted = false, mark, input, beat;
    const onMark = value => { mark = value; };
    try {
      let body, contract;
      if (chat) {
        try { input = await readJSON(req); }
        catch (error) { throw error.status ? error : failure(400, '无法解析 Chat 请求'); }
        const accepted = chatBody(input, owner, gateway);
        body = JSON.stringify(accepted);
        contract = toolContract(input);
        // 档位只记核对过、实际交给网关的值。
        box?.add(turn, { stage: 'request', model: accepted.model, effort: accepted.reasoning_effort,
          messages: input.messages.length, tools: input.tools?.length ?? 0, toolReturn: isToolReturn(input.messages) });
      }
      const prefix = gateway ? gateway.prefix : '';
      if (prefix === undefined) throw failure(503, '托管网页桥未就绪，请检查资源页和 3182 端口');
      const check = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
      const models = await readJSON(await upstream(port, prefix, check));
      const model = models?.data?.find(m => m?.id === MODEL && m.owned_by === 'google-web-bridge');
      if (!model) throw failure(502, '该端口未提供 Gemini 网页桥模型');
      // 直连 Provider 仍只发布原 ID。具名档位由本机机主路由显式展开。
      if (list) return json(res, 200, { object: 'list', data: [{
        ...model, input_modalities: ['text'],
        web_models: owner ? managedModels : undefined,
      }] });

      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60_000)]);
      if (gateway && prefix !== gateway.prefix) throw failure(503, '网页桥正在重启');
      submitted = true;
      const reply = await upstream(port, prefix, signal, body, session, turn, onMark);
      let calls;
      if (input.stream !== false) {
        beat = setInterval(() => { if (res.headersSent) res.write(': keep-alive\n\n'); }, keepAliveMs);
        calls = await forwardStream(reply, res, signal, contract, Boolean(prefix), onMark);
      } else {
        const result = await readJSON(reply);
        if (result?.error || !result?.choices?.[0]?.message) throw failure(502, '网页桥未返回完整回复');
        const choice = result.choices[0];
        if (result.choices.length !== 1) throw failure(502, '网页桥返回了多余的回复');
        contract.checkCalls(choice.message.tool_calls ?? [], choice.finish_reason);
        json(res, 200, result);
        calls = choice.message.tool_calls?.length;
      }
      box?.finish(turn, { result: 'completed', toolsDelivered: calls > 0 });
    } catch (error) {
      if (res.destroyed) return box?.finish(turn, { result: 'cancelled', toolsDelivered: false });
      const failed = error instanceof ResponseFailure;
      box?.add(turn, { stage: 'error', text: error.message, code: error.code, status: error.status,
        layer: failed ? 'google' : error.layer ?? (error.status === 422 || error === toolRejection ? 'bridge' : 'http') });
      if (failed) error = failure(422, responseMessage(isToolReturn(input.messages), error.reason, error.blocked) + recovery);
      const rejected = error === toolRejection && isToolReturn(input.messages);
      if (rejected) error = failure(422, toolRejection.message);
      let message = error.status ? error.message : '无法读取 Gemini 网页桥响应，请检查本机端口和网页连接';
      if (submitted && (!error.status || error.status >= 500)) {
        if (gateway) message += '。未获得可靠答复，本轮结果未确认。' + (isToolReturn(input.messages) ? '工具已执行，' : '') +
          '请勿重复发送或执行工具。' + recovery;
        // 只有托管网关明确回应过、又没标记上传，才确知没有上传。流式断开或超时时没有 status，标记可能还没到。
        const clear = mark === '0' && (error.status || input.stream === false);
        if (!clear) message += (gateway ? '' : '。') + '长文本文件可能已上传给 Google，请勿手动发送残留内容。';
      }
      const value = { error: { type: 'bridge_error', message } };
      // 机主路由仅透传成功响应的事件流。网页离线时网关可能在首帧前就拒绝工具结果或附件。
      if (!res.headersSent && (failed || rejected || error.code === attachmentCode) && input.stream !== false)
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      box?.finish(turn, { result: 'failed', toolsDelivered: false, message });
      if (res.headersSent) res.end('data: ' + JSON.stringify(value) + '\n\n');
      else json(res, error.status ?? 502, value);
    } finally {
      clearInterval(beat);
      controller.abort();
      if (chat) busy = false;
    }
  };
}
