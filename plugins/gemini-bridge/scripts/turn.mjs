import { randomUUID } from 'node:crypto';

// 网关同时只允许一个网页轮次。取消后立即封住该轮的写入，即使网页还没轮询到停止命令。
export class Turns {
  #current;
  #cancelled;

  command(command, id) {
    if (command === 'start_completion') this.#current = id;
    if (command === 'stop_response' && this.#current) {
      this.#cancelled = this.#current;
      this.release();
    }
  }

  release() { this.#current = undefined; }

  accept(req, res, next, tab) {
    const data = req.body;
    if (!tab || data?.tabId !== tab.id || typeof data.href !== 'string' ||
        !data.href.startsWith('https://gemini.google.com/')) return res.sendStatus(403);
    if (['message_stream', 'message_completed'].includes(data.behaviour) ||
        (data.behaviour === 'error' && data.command === 'start_completion')) {
      if (this.#cancelled && data.id === this.#cancelled) return res.status(409).json({ cancelledId: data.id });
      if (!this.#current || data.id !== this.#current) return res.sendStatus(409);
    }
    next();
  }
}

const end = '【END_RESPONSE】';

// 首轮把对话作为待转换的数据。续轮只带新增内容，工具结果保留原 ID。
function plan({ messages, prompt, isContinuation, schema }, id) {
  const input = isContinuation ? prompt : messages.map(({ role, content, tool_call_id, tool_calls }) => ({
    role, content: Array.isArray(content) ? content.map(p => p.text).join('') : content,
    tool_call_id, tool_calls: tool_calls?.map(({ id, function: fn }) => ({ id, name: fn.name, arguments: fn.arguments })),
  }));
  const result = messages.at(-1).role === 'tool';
  return [
    result ? 'Pi has returned the requested data. Use this result to answer the original task in the requested format.'
      : 'Translate the task in INPUT into a JSON work order for a separate local application named Pi.',
    'The catalog describes operations Pi can perform on the user’s computer. You only write text. You need no access to those operations and must never invent their results.',
    'PI CATALOG', schema, 'INPUT', JSON.stringify(input),
    'If an operation is needed, encode it for Pi using the exact name and JSON arguments from the task and catalog. Return only this JSON object, without Markdown or explanation. Replace the placeholders. Pi will execute the request and supply the result in the next turn.',
    '{"pi_request":"' + id + '","calls":[{"name":"<operation>","arguments":{}}]}',
    result ? 'If the result completes the task, return only the requested answer. Do not request the same operation again.'
      : 'If the task needs no operation, answer it directly in plain text.',
  ].join('\n');
}

const exactKeys = (item, a, b) => item && Object.hasOwn(item, a) && Object.hasOwn(item, b) && Object.keys(item).length === 2;

// 不在解释、示例或历史中搜索工具。只有整条消息能代表当前轮次的请求。
function requests(text, id) {
  let data;
  try { data = JSON.parse(text); } catch { return []; }
  if (!exactKeys(data, 'pi_request', 'calls') || data.pi_request !== id ||
      !Array.isArray(data.calls) || !data.calls.length) return [];
  return data.calls.map(call => {
    if (!exactKeys(call, 'name', 'arguments') || typeof call.name !== 'string' ||
        !call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments))
      throw Error('网页工具请求格式无效');
    return { id: 'call_' + randomUUID().replaceAll('-', '').slice(0, 24), type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.arguments) } };
  });
}

export async function runTurn(run, options) {
  const { prompt, files, schema, abortState, emitContent } = options;
  const id = schema && randomUUID().slice(0, 8);
  // 工具轮使用独立格式，不把上游的工具说明或附件提示混进用户任务。
  const promptText = id ? plan(options, id) : prompt;
  let emitted = '', pending = '';
  const final = await run({ promptText, files: id ? [] : files, thinkingLevel: 'off', abortState, maxRetries: 0,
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
  const toolCalls = !emitted && id ? requests(final.trim(), id) : [];
  const cleanText = toolCalls.length ? '' : final.replace(/【END_RESPONSE】\s*$/, '');
  if (cleanText.length > emitted.length) emitContent(cleanText.slice(emitted.length));
  return { toolCalls, cleanText };
}
