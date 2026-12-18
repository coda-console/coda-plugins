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
export const invalidRequest = '网页工具请求格式无效，本批工具未执行。';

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
    'If an operation is needed, encode it for Pi using the exact name and JSON arguments from the task and catalog. Return only this JSON object on one line, pi_request first, without Markdown or explanation. Replace the placeholders. Pi will execute the request and supply the result in the next turn.',
    // 网页在读取前会渲染 Markdown。用 JSON 自带的 Unicode 转义，避免引号和反斜杠被二次解释。
    String.raw`Inside JSON strings use ONLY \uXXXX escapes. Encode a literal double quote as \u0022, backslash as \u005c, newline as \u000a, tab as \u0009. Encode Markdown punctuation that would cause formatting too (e.g. backtick \u0060, asterisk \u002a, less-than \u003c, ampersand \u0026). Keep normal JSON delimiter quotes. Example value: "find \u0022a|b\u0022 C:\u005ctmp".`,
    '{"pi_request":"' + id + '","calls":[{"name":"<operation>","arguments":{}}]}',
    result ? 'If the result completes the task, return only the requested answer. Do not request the same operation again.'
      : 'If the task needs no operation, answer it directly. You may use Markdown for ordinary answers only.',
  ].join('\n');
}

const exactKeys = (item, a, b) => item && Object.hasOwn(item, a) && Object.hasOwn(item, b) && Object.keys(item).length === 2;

// 不在解释、示例或历史中搜索工具。只有整条消息能代表当前轮次的请求。
function requests(text, id) {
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
  // 即使可解析，网页把双反斜杠折成一个也会把路径中的 \t 变成制表符。
  if (!Array.isArray(data.calls) || !data.calls.length || /\\(?!u[\da-fA-F]{4})/.test(text))
    throw Error(invalidRequest);
  // 此时字符串内的引号只能是 \u0022，每个字符串外的冒号对应一个字段。
  // JSON.parse 会静默覆盖同名键，不能拿覆盖后的参数交给 Pi。
  if (text.replace(/"[^"]*"/g, '').split(':').length - 1 !== fields) throw Error(invalidRequest);
  return data.calls.map(call => {
    if (!exactKeys(call, 'name', 'arguments') || typeof call.name !== 'string' ||
        !call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments))
      throw Error(invalidRequest);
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
