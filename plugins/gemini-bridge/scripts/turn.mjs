import { randomUUID } from 'node:crypto';
import { messageText, toolRejection } from './session.mjs';
import { pageEvent } from './events.mjs';

export const responseCode = 'response_failed';
export const validResponseReason = reason => reason === undefined || reason === 'status' || reason === 'notice';
export function responseMessage(tools, reason) {
  const cause = reason === 'status' ? '网页持续标记回答失败' : reason === 'notice' ? '网页只返回英文错误提示' : '网页报告失败';
  return cause + '，未获得可靠答复。' + (tools ? '工具已执行，请勿重复执行。' : '');
}
export const selectionCode = 'selection_failed_before_send';
export const truncatedCode = 'input_truncated_before_send';
export const mismatchCode = 'input_mismatch_before_send';
export const attachmentCode = 'attachment_failed_before_send';
const failures = new Map([
  [toolRejection.code, Error('工具回传页面已改变')],
  [selectionCode, Error('网页选档失败')],
  [truncatedCode, Error('网页输入被截断')],
  [attachmentCode, Error('网页附件或输入核验失败')],
  [mismatchCode, Error('网页输入不一致')],
]);

// 网关同时只允许一个网页轮次。取消后立即封住该轮的写入，即使网页还没轮询到停止命令。
export class Turns {
  #current;
  #cancelled;
  #beforeSend;
  #started = false;
  #confirmed;
  #failed;
  #abortState;
  #plan;
  #log;
  #turn;
  #owners = new Map();

  constructor(log = () => {}) {
    this.#log = log;
  }

  // 黑匣子事件归属的轮次。轮次释放后仍保留，收得到随后的停止指令。
  begin(turn) {
    this.#turn = turn;
  }

  // 记录出错不能影响正在服务的请求。
  #record(event) {
    try { this.#log(event); }
    catch {}
  }

  #note(stage, fields) {
    if (this.#turn) this.#record({ turn: this.#turn, at: Date.now(), stage, ...fields });
  }

  // 页面记录随回报捎来。先取下再核对原消息，拒收或页面已离开也照记。
  #collect(data) {
    const { trace, tabId } = data;
    delete data.trace;
    for (const item of Array.isArray(trace) ? trace : []) {
      const entry = pageEvent(item);
      const owner = entry && this.#owners.get(entry.id);
      if (owner && owner.tab === tabId) this.#record({ ...entry, turn: owner.turn, source: 'page' });
    }
  }

  prepare({ attachment, promptText, abortState }, tab, estimateTokens) {
    this.#note('plan', { promptChars: promptText.length,
      attachmentBytes: attachment && Buffer.byteLength(attachment.content) });
    this.#abortState = abortState;
    abortState.attachmentChars = attachment?.content.length ?? 0;
    if (attachment) {
      abortState.plan = attachment.id;
      this.#plan = { attachment, promptText, abortState, tab, stage: 'claim' };
    }
    return estimateTokens(promptText) + (attachment ? estimateTokens(attachment.content) : 0);
  }

  // 上游只接收正文、空 files。长轮的正文也只随本轮附件一起领取。
  take(actions) {
    for (const { command, id } of actions) this.#note('claim', { command, id });
    if (this.#beforeSend && this.#current && actions.some(a => a.command === 'start_completion' && a.id === this.#current))
      this.#beforeSend.taken = true;
    if (!this.#plan) return actions;
    return actions.map(action => action.command === 'prompt'
      ? { command: 'text_plan', id: action.id, plan: this.#plan.attachment.id } : action);
  }

  command(command, id, tab) {
    if (this.#turn) this.#owners.set(id, { turn: this.#turn, tab: tab?.id });
    if (this.#owners.size > 32) this.#owners.delete(this.#owners.keys().next().value);
    this.#note(command === 'stop_response' ? 'cancel' : 'command',
      { command, id, tab: tab?.id, generation: tab?.generation });
    // 新建对话也会核对档位，只有开始生成才允许写入回复。
    this.#beforeSend = command === 'new_chat' || command === 'start_completion' ? { command, id, tab } : undefined;
    if (command === 'stop_response' && this.#current) this.#cancelled = this.#current;
    this.#confirmed = undefined;
    this.#current = command === 'start_completion' ? id : undefined;
    if (this.#current) {
      this.#started = true;
      this.#beforeSend.registration = tab?.registration;
    }
  }

  release() {
    this.#plan = undefined;
    this.#started = false;
    this.#failed = undefined;
    this.#confirmed = undefined;
    this.#abortState = undefined;
    this.completedId = undefined;
    this.fromNetwork = false;
    this.#current = undefined;
    this.#beforeSend = undefined;
  }

  errorFrame(error, returningTools) {
    const frame = this.#frame(error, returningTools);
    const layer = this.#failed || /stalled/.test(error.message) ? 'google'
      : /timed out|connection|disconnected|No active|断开/i.test(error.message) ? 'http' : 'bridge';
    this.#note('error', { layer, text: error.message, code: frame.code });
    return frame;
  }

  #frame(error, returningTools) {
    if (this.#failed) return { type: 'bridge_error', code: responseCode,
      reason: this.#failed.reason, message: responseMessage(returningTools, this.#failed.reason) };
    // 发出开始指令后，即使断线、取消或还没有正文，也不能推断网页尚未发送。
    if (returningTools && (!this.#started || error === failures.get(toolRejection.code))) return toolRejection;
    for (const [code, failure] of failures) {
      if (code !== toolRejection.code && error === failure) return { type: 'bridge_error', message: failure.message,
        code: returningTools && code !== selectionCode ? 'tool_' + code : code };
    }
    return { type: 'bridge_error', message: error.message === invalidRequest ? invalidRequest : '网页桥生成失败' };
  }

  accept(req, res, next, tab, pendingActions) {
    const data = req.body;
    if (data) this.#collect(data);
    // 停止生成后没有别的回报可捎带。
    if (data?.behaviour === 'trace') return res.sendStatus(204);
    if (!tab || data?.tabId !== tab.id || typeof data.href !== 'string' ||
        !data.href.startsWith('https://gemini.google.com/') || (tab.href && data.href !== tab.href)) return res.sendStatus(403);
    if (data.code === responseCode || Object.hasOwn(data, 'reason')) {
      if (data.behaviour !== 'error' || data.command !== 'start_completion' || data.code !== responseCode ||
          !validResponseReason(data.reason) || data.message !== 'Coda browser action failed' ||
          Object.keys(data).length !== (data.reason === undefined ? 7 : 8)) return res.sendStatus(409);
    }
    // 仅领取过的开始指令可由原登记页确认。流片段不能代替发送回执。
    if (data.behaviour === 'ack' && this.#current && data.id === this.#current) {
      const start = this.#beforeSend;
      if (!start?.taken || start.tab !== tab || start.registration !== tab.registration ||
          !pendingActions.has(data.id) || this.#abortState?.aborted || this.#plan?.stage ||
          Object.keys(data).length !== 4) return res.sendStatus(409);
      this.#confirmed = start;
    }
    if (data.behaviour === 'ack') this.#note('ack', { id: data.id });
    if (data.behaviour === 'ack' && this.#beforeSend?.id === data.id) this.#beforeSend = undefined;
    if (data.behaviour === 'text_plan') {
      const plan = this.#plan;
      if (!plan || plan.tab !== tab || plan.abortState.aborted || data.plan !== plan.attachment.id ||
          this.#beforeSend?.command !== 'start_completion' || this.#beforeSend.tab !== tab ||
          data.id !== this.#current || !pendingActions.has(data.id) ||
          !plan.stage || plan.stage !== data.stage) return res.sendStatus(409);
      plan.stage = { claim: 'paste', paste: 'write', write: 'send' }[data.stage];
      this.#note('attachment', { step: data.stage, id: data.id });
      const payload = data.stage === 'claim' ? { text: plan.promptText, content: plan.attachment.content } : {};
      return res.status(200).json({ id: data.id, plan: data.plan, stage: data.stage, ...payload });
    }
    // 上游会给 pending 错误加前缀，ack 后则改走事件。仅在原指令仍待确认时直接拒绝它。
    if (data.behaviour === 'error' && failures.has(data.code)) {
      const current = this.#beforeSend;
      if ((data.code === attachmentCode && (!this.#plan || this.#plan.tab !== tab || this.#plan.abortState.aborted)) ||
          current?.tab !== tab || current.command !== data.command || current.id !== data.id ||
          (data.code !== selectionCode && current.command !== 'start_completion'))
        return res.sendStatus(409);
      const action = pendingActions.get(data.id);
      if (!action) return res.sendStatus(409);
      pendingActions.delete(data.id);
      action.reject(failures.get(data.code));
      return res.sendStatus(204);
    }
    if (['message_stream', 'message_completed'].includes(data.behaviour) ||
        (data.behaviour === 'error' && data.command === 'start_completion')) {
      if (this.#cancelled && data.id === this.#cancelled) return res.status(409).json({ cancelledId: data.id });
      if (!this.#current || data.id !== this.#current) return res.sendStatus(409);
      if (data.behaviour === 'error' && data.code === responseCode) {
        if (this.#confirmed?.tab !== tab || this.#confirmed.registration !== tab.registration ||
            this.#abortState?.aborted || pendingActions.has(data.id)) return res.sendStatus(409);
        this.#failed = { reason: data.reason };
      }
      if (data.behaviour === 'error') this.#current = undefined;
      this.#beforeSend = undefined;
      if (data.behaviour === 'message_completed') {
        this.completedId = data.id;
        this.fromNetwork = data.source === 'network';
        // 网络正文已随页面记录记下，回答一栏留给 DOM 读数。
        this.#note('completed', { id: data.id, answer: this.fromNetwork ? undefined : data.finalText });
        this.#current = undefined;
      }
    }
    if (data.behaviour === 'error') data.message = 'Coda browser action failed';
    next();
  }
}

const end = '【END_RESPONSE】';
export const invalidRequest = '网页工具请求格式无效，本批工具未执行。';

// 先按原结构组装，按 LF 规范化后的实际 UTF-16 长度选路。角色边界只来自消息数组。
function planInput(messages, schema, id) {
  const single = messages.length === 1 && messages[0].role === 'user';
  if (single && !messageText(messages[0].content).trim()) throw Error('网页请求正文为空');
  const protocol = id ? [
    'Answer directly by default. Only if you need a listed tool, reply with just one JSON line using this pi_request and at least one call. Never return an empty calls array.',
    '{"pi_request":"' + id + '","calls":[{"name":"<tool>","arguments":{}}]}',
    // 网页先渲染 Markdown。转义规则只适用于工具参数，普通正文无需改变。
    String.raw`In tool argument strings use only \uXXXX escapes: quote \u0022, backslash \u005c, newline \u000a, tab \u0009. Escape Markdown punctuation the same way (e.g. \u0060, \u002a, \u003c, \u0026).`,
  ].join('\n') : '';
  const normalize = text => text.replace(/\r\n?/g, '\n');
  const declaration = id && schema ? '[TOOLS]:\n' + normalize(schema) : '';
  const records = messages.map(({ role, content, tool_call_id, tool_calls }) => {
    const label = role === 'tool' ? 'TOOL_RESULT (' + tool_call_id + ')' : role.toUpperCase();
    let text = (single && !id ? '' : '[' + label + ']:\n') + messageText(content);
    if (tool_calls?.length) {
      const calls = tool_calls.map(({ id, function: fn }) => ({ id, name: fn.name, arguments: fn.arguments }));
      text += '\n\n[TOOL_CALLS]:\n' + JSON.stringify(calls);
    }
    return normalize(text);
  });
  const join = (...parts) => parts.filter(Boolean).join('\n\n');
  const input = records.join('\n\n');
  // 增量结果或追问的尾部空白可能被网页裁掉。只调整已有规则的位置，保留原文和总长度。
  const trailing = protocol && !declaration && ['tool', 'user'].includes(messages.at(-1).role) && /\s$/.test(input);
  const promptText = trailing ? join(input, protocol) : join([protocol, declaration].filter(Boolean).join('\n'), input);
  if (promptText.length <= 32000) return { promptText };

  const key = randomUUID();
  const file = 'coda-' + key + '.txt';
  const tools = messages.at(-1).role === 'tool';
  const split = tools ? messages.findLastIndex(message => message.role !== 'tool') + 1 : messages.length - 1;
  const context = join(declaration, records.slice(0, split).join('\n\n'));
  const current = records.slice(split).join('\n\n');
  const transport = declaration ?
    ' Pi provides the tools declared in this file and can return results in this chat for calls made with this pi_request.' : '';
  const inline = join('Read ' + file + ' for context.' + transport + ' The current input follows here.', protocol, current);
  if (context && inline.length <= 32000)
    return { promptText: inline, attachment: { id: key, content: context } };

  const where = tools ? 'the complete current tool results' : 'the current input';
  return {
    promptText: join('Read ' + file + ' and respond to ' + where + ' at the end of that file.' + transport, protocol),
    attachment: { id: key, content: join(context, single && !id ? '[USER]:\n' + current : current) },
  };
}

// DOM 读数经过网页渲染。即使可解析，网页把双反斜杠折成一个也会把路径中的 \t 变成制表符，只放行 \uXXXX。
// 此时字符串内的引号只能是 \u0022，每个字符串外的冒号对应一个字段，少了就是同名键被覆盖。
const safeRendered = (text, fields) => !/\\(?!u[\da-fA-F]{4})/.test(text) &&
  text.replace(/"[^"]*"/g, '').split(':').length - 1 === fields;

const exactKeys = (item, a, b) => item && Object.hasOwn(item, a) && Object.hasOwn(item, b) && Object.keys(item).length === 2;

// text 是已通过 JSON.parse 的原文。JSON.parse 会静默覆盖同名键，按对象逐层核对，转义写法不同也算同名。
function hasDuplicateKey(text) {
  const levels = [];
  let last;
  for (const [token] of text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]:]/g)) {
    if (token === '{' || token === '[') levels.push(new Set());
    else if (token === '}' || token === ']') levels.pop();
    else if (token === ':') {
      const keys = levels.at(-1);
      if (keys.has(last)) return true;
      keys.add(last);
    } else last = JSON.parse(token);
  }
  return false;
}

// 不在解释、示例或历史中搜索工具。只有整条消息能代表当前轮次的请求。
// raw 表示 text 是网络原文，没有经过网页渲染，标准 JSON 转义都可信。
function requests(text, id, raw) {
  let data, fields = 0;
  try {
    data = JSON.parse(text, (_, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) fields += Object.keys(value).length;
      return value;
    });
  } catch {
    // 仅用开头的本轮编号识别损坏的请求，绝不从片段提取或修补调用。
    if (text.match(/^\{\s*"pi_request"\s*:\s*"([a-f0-9]{8})"/)?.[1] !== id) return [];
    // 完整对象之后另有说明，仍是示例。
    const end = text.lastIndexOf('}') + 1;
    if (end && end < text.length) {
      try { JSON.parse(text.slice(0, end)); return []; } catch {}
    }
    throw Error(invalidRequest);
  }
  if (data?.pi_request !== id) return [];
  if (!Object.hasOwn(data, 'calls')) throw Error(invalidRequest);
  if (!exactKeys(data, 'pi_request', 'calls')) return [];
  if (!Array.isArray(data.calls) || !data.calls.length) throw Error(invalidRequest);
  if (raw ? hasDuplicateKey(text) : !safeRendered(text, fields)) throw Error(invalidRequest);
  return data.calls.map(call => {
    if (!exactKeys(call, 'name', 'arguments') || typeof call.name !== 'string' ||
        !call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments))
      throw Error(invalidRequest);
    return { id: 'call_' + randomUUID().replaceAll('-', '').slice(0, 24), type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.arguments) } };
  });
}

export async function runTurn(run, { messages, schema, hasTools = Boolean(schema), abortState, emitContent, fromNetwork = () => false }) {
  const id = hasTools && randomUUID().slice(0, 8);
  const plan = planInput(messages, schema, id);
  let emitted = '', pending = '';
  const final = await run({ ...plan, files: [], thinkingLevel: 'off', abortState, maxRetries: 0,
    onCleanDelta(delta) {
      pending += delta;
      // 可能是结构化请求时等完整回复。普通回复仍实时发送，保留可能被分块的尾标记。
      if (!emitted && id && (!pending.trimStart() || pending.trimStart().startsWith('{'))) return;
      const tail = pending.lastIndexOf('【');
      const size = tail >= 0 && end.startsWith(pending.slice(tail)) ? tail : pending.length;
      if (!size) return;
      emitted += pending.slice(0, size);
      emitContent(pending.slice(0, size));
      pending = pending.slice(size);
    },
  });
  if (abortState.aborted) return {};
  if (!final.startsWith(emitted)) throw Error('网页最终回复和已发送正文不一致');
  const toolCalls = !emitted && id ? requests(final.trim(), id, fromNetwork()) : [];
  const cleanText = toolCalls.length ? '' : final.replace(/【END_RESPONSE】\s*$/, '');
  if (cleanText.length > emitted.length) emitContent(cleanText.slice(emitted.length));
  return { toolCalls, cleanText };
}
