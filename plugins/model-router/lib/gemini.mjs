// Gemini 格式服务（gemini-generate）的协议翻译：Gemini generateContent 请求 → OpenAI Chat 请求，OpenAI Chat 回复（JSON 或 SSE）→ Gemini 回复。
// 路由本身（选叶子、换叶子、冷却、轨迹）全交给 router.mjs 的 openai-completions 路由；这里不记录、不打印任何正文。
import { Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { GEMINI_INPUT_MODALITIES } from './policy.mjs';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// 翻译不了的请求：status 是回给客户端的状态码。
export class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = text => { throw new RequestError(400, text); };

const STATUS = { 400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED', 404: 'NOT_FOUND', 409: 'ABORTED', 429: 'RESOURCE_EXHAUSTED', 499: 'CANCELLED', 500: 'INTERNAL', 501: 'UNIMPLEMENTED', 502: 'UNAVAILABLE', 503: 'UNAVAILABLE', 504: 'DEADLINE_EXCEEDED' };
export const errorBody = (status, message) => ({ error: { code: status, message, status: STATUS[status] ?? (status >= 500 ? 'INTERNAL' : 'INVALID_ARGUMENT') } });

export function sendError(res, status, message, headers = {}) {
  if (res.headersSent) { res.destroy(); return; }
  const body = Buffer.from(JSON.stringify(errorBody(status, message)));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, ...headers });
  res.end(body);
}

// 客户端的路径（服务基址之后）：/v1beta/models、/v1beta/models/<型号>、/v1beta/models/<型号>:<动作>（也认 /v1）；不认识为 null。
export function parsePath(path) {
  const match = /^\/v1(?:beta)?\/models(?:\/([^/:]+)(?::([A-Za-z]+))?)?$/.exec(path);
  if (!match) return null;
  let name = null;
  try { name = match[1] === undefined ? null : decodeURIComponent(match[1]); } catch { return null; }
  return { name, action: match[2] ?? null };
}

// Gemini 的 Schema（OpenAPI 子集，类型名大写，nullable）→ JSON Schema；其余关键字原样保留，只丢 propertyOrdering。
export function schemaOf(schema) {
  if (Array.isArray(schema)) return schema.map(schemaOf);
  if (!isObject(schema)) return schema;
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'type') {
      const types = (Array.isArray(value) ? value : [value]).map(one => String(one).toLowerCase()).filter(one => one !== 'type_unspecified');
      if (types.length) out.type = Array.isArray(value) ? types : types[0];
    } else if (key === 'properties' && isObject(value)) out.properties = Object.fromEntries(Object.entries(value).map(([name, one]) => [name, schemaOf(one)]));
    else if (key === 'items' || key === 'anyOf' || key === 'oneOf' || key === 'allOf' || key === 'not' || key === 'additionalProperties') out[key] = schemaOf(value);
    else if (key !== 'nullable' && key !== 'propertyOrdering') out[key] = value;
  }
  if (schema.nullable === true && typeof out.type === 'string') out.type = [out.type, 'null'];
  return out;
}

// 一段 parts 的分拣：thought 段与只带 thoughtSignature 的段忽略；图片、文件、代码执行等没有对应的报 400。
const UNSUPPORTED = ['inlineData', 'fileData', 'executableCode', 'codeExecutionResult', 'videoMetadata'];
function sortParts(parts, where) {
  if (!Array.isArray(parts)) fail(`${where}.parts 须为数组`);
  return parts.flatMap((part, index) => {
    const at = `${where}.parts[${index}]`;
    if (!isObject(part)) fail(`${at} 须为对象`);
    const bad = UNSUPPORTED.find(key => key in part);
    if (bad) fail(`${at} 是 ${bad}：这一路只转文本与函数调用`);
    if (part.thought === true) return [];
    if (typeof part.text === 'string') return [{ text: part.text }];
    if (isObject(part.functionCall)) return [{ call: part.functionCall, index }];
    if (isObject(part.functionResponse)) return [{ response: part.functionResponse, index }];
    if (Object.keys(part).every(key => key === 'thoughtSignature' || key === 'thought')) return [];
    return fail(`${at} 不认识：${Object.keys(part).join('、') || '空对象'}`);
  });
}

const FUNCTION_MODES = { AUTO: 'auto', VALIDATED: 'auto', ANY: 'required', NONE: 'none' };

// Gemini generateContent 请求体 → { chat（不含 model）, thoughts（客户端要不要思考段）}。翻不了抛 RequestError。
// 调用 ID：functionCall 有 id 就用，没有按位置生成 `call_<轮>_<段>`（同一份历史每次生成的一样）；functionResponse 有 id 就用，
// 没有就配上一轮 model 里同名、还没配过的那个调用。
export function toChat(body, { stream }) {
  if (body.cachedContent !== undefined) fail('不支持 cachedContent');
  const messages = [];
  if (body.systemInstruction !== undefined) {
    const system = typeof body.systemInstruction === 'string' ? [{ text: body.systemInstruction }] : sortParts(body.systemInstruction?.parts, 'systemInstruction');
    if (system.some(part => part.text === undefined)) fail('systemInstruction 只能有文本');
    const text = system.map(part => part.text).join('\n');
    if (text) messages.push({ role: 'system', content: text });
  }
  if (!Array.isArray(body.contents) || body.contents.length === 0) fail('contents 须为非空数组');
  let pending = [];
  body.contents.forEach((content, turn) => {
    const where = `contents[${turn}]`;
    if (!isObject(content)) fail(`${where} 须为对象`);
    const parts = sortParts(content.parts, where), role = content.role ?? 'user';
    if (role !== 'user' && role !== 'model' && role !== 'function') fail(`${where}.role 须为 user 或 model`);
    const texts = [], calls = [];
    for (const part of parts) {
      if (part.text !== undefined) texts.push(part.text);
      else if (part.call) {
        if (role !== 'model') fail(`${where}.parts[${part.index}]：只有 model 轮里能有 functionCall`);
        const { id, name, args = {} } = part.call;
        if (typeof name !== 'string' || !name) fail(`${where}.parts[${part.index}].functionCall.name 须为非空字符串`);
        if (!isObject(args)) fail(`${where}.parts[${part.index}].functionCall.args 须为对象`);
        calls.push({ id: typeof id === 'string' && id ? id : `call_${turn}_${part.index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
      }
    }
    if (role === 'model' && (texts.length || calls.length)) {
      messages.push({ role: 'assistant', content: texts.length ? texts.join('') : null, ...(calls.length ? { tool_calls: calls } : {}) });
      if (calls.length) pending = calls.map(call => ({ id: call.id, name: call.function.name, used: false }));
    }
    // functionResponse 不论在哪个角色里都是工具结果（agy 把它放在 role 为 model 的一轮里）。
    for (const part of parts.filter(one => one.response)) {
      const { id, name, response = {} } = part.response;
      const match = typeof id === 'string' && id ? pending.find(one => one.id === id) : pending.find(one => !one.used && one.name === name);
      if (match) match.used = true;
      messages.push({ role: 'tool', tool_call_id: typeof id === 'string' && id ? id : match?.id ?? `call_${turn}_${part.index}`, content: JSON.stringify(response) });
    }
    if (role !== 'model' && texts.length) messages.push({ role: 'user', content: texts.join('\n') });
  });

  const chat = { messages };
  const tools = [];
  for (const [index, tool] of (body.tools ?? []).entries()) {
    if (!isObject(tool)) fail(`tools[${index}] 须为对象`);
    // googleSearch、codeExecution、urlContext 等 Google 内置工具没有对应，忽略。
    for (const [at, declaration] of (tool.functionDeclarations ?? []).entries()) {
      if (!isObject(declaration) || typeof declaration.name !== 'string' || !declaration.name) fail(`tools[${index}].functionDeclarations[${at}].name 须为非空字符串`);
      const parameters = declaration.parametersJsonSchema ?? (declaration.parameters === undefined ? { type: 'object', properties: {} } : schemaOf(declaration.parameters));
      tools.push({ type: 'function', function: { name: declaration.name, ...(typeof declaration.description === 'string' ? { description: declaration.description } : {}), parameters } });
    }
  }
  if (tools.length) {
    // ANY 带白名单：只把白名单里的声明交给上游（一个都对不上是 400）；NONE 照样带上工具，设 tool_choice: none。
    const { mode, allowedFunctionNames } = body.toolConfig?.functionCallingConfig ?? {};
    const whitelist = mode === 'ANY' && Array.isArray(allowedFunctionNames) && allowedFunctionNames.length > 0;
    chat.tools = whitelist ? tools.filter(tool => allowedFunctionNames.includes(tool.function.name)) : tools;
    if (chat.tools.length === 0) fail('toolConfig.functionCallingConfig.allowedFunctionNames 里的函数一个也没在 functionDeclarations 里声明');
    if (FUNCTION_MODES[mode]) chat.tool_choice = FUNCTION_MODES[mode];
  }

  const config = body.generationConfig ?? {};
  if (!isObject(config)) fail('generationConfig 须为对象');
  if (config.candidateCount !== undefined && config.candidateCount !== 1) fail('只支持 candidateCount 为 1');
  const fields = { temperature: 'temperature', topP: 'top_p', maxOutputTokens: 'max_tokens', stopSequences: 'stop', presencePenalty: 'presence_penalty', frequencyPenalty: 'frequency_penalty', seed: 'seed' };
  for (const [from, to] of Object.entries(fields)) if (config[from] !== undefined) chat[to] = config[from];
  if (config.responseMimeType === 'application/json') chat.response_format = { type: 'json_object' };
  if (stream) Object.assign(chat, { stream: true, stream_options: { include_usage: true } });
  else chat.stream = false;
  return { chat, thoughts: config.thinkingConfig?.includeThoughts === true };
}

const FINISH = { stop: 'STOP', length: 'MAX_TOKENS', tool_calls: 'STOP', function_call: 'STOP', content_filter: 'SAFETY' };

// OpenAI usage → Gemini usageMetadata：candidatesTokenCount 不含思考段（与 Gemini 一致），只给能算出来的字段。
export function usageOf(usage) {
  if (!isObject(usage)) return null;
  const number = value => Number.isFinite(value) ? value : undefined;
  const prompt = number(usage.prompt_tokens), completion = number(usage.completion_tokens), total = number(usage.total_tokens);
  const thoughts = number(usage.completion_tokens_details?.reasoning_tokens), cached = number(usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens);
  const out = {
    promptTokenCount: prompt, candidatesTokenCount: completion === undefined ? undefined : completion - (thoughts ?? 0),
    totalTokenCount: total, thoughtsTokenCount: thoughts || undefined, cachedContentTokenCount: cached || undefined,
  };
  return Object.fromEntries(Object.entries(out).filter(([, value]) => value !== undefined));
}

// 上游一条回复（key 为 message 是整条 JSON，delta 是 SSE 的一个块）的形状：合格回 null，否则回原因。
// 宁宽勿严，只拒确实读不了的：choices 须是对象数组；message / delta 可以缺（或为 null，按空增量处理，照常读 finish_reason：
// 有的上游最后一帧只带 finish_reason，Azure 的内容过滤注释帧只带 content_filter_results / content_filter_offsets，这些字段不读），
// 在就须是对象；文本须是字符串，tool_calls 须是对象数组；整条回复还须有第 0 个候选。
export function shapeProblem(value, key) {
  if (!isObject(value)) return '不是 JSON 对象';
  if (!Array.isArray(value.choices)) return '缺少 choices 数组';
  if (value.usage != null && !isObject(value.usage)) return 'usage 不是对象';
  for (const choice of value.choices) {
    if (!isObject(choice)) return 'choices 里有不是对象的项';
    if (choice.index != null && !Number.isInteger(choice.index)) return 'choice.index 不是整数';
    if (choice.finish_reason != null && typeof choice.finish_reason !== 'string') return 'finish_reason 不是字符串';
    const body = choice[key] ?? {};
    if (!isObject(body)) return `${key} 不是对象`;
    for (const field of ['content', 'reasoning_content']) if (body[field] != null && typeof body[field] !== 'string') return `${key}.${field} 不是字符串`;
    if (body.tool_calls == null) continue;
    if (!Array.isArray(body.tool_calls)) return `${key}.tool_calls 不是数组`;
    for (const call of body.tool_calls) {
      if (!isObject(call)) return `${key}.tool_calls 里有不是对象的项`;
      if (call.index != null && !Number.isInteger(call.index)) return 'tool_calls[].index 不是整数';
      if (call.id != null && typeof call.id !== 'string') return 'tool_calls[].id 不是字符串';
      if (call.function == null) continue;
      if (!isObject(call.function)) return 'tool_calls[].function 不是对象';
      if (call.function.name != null && typeof call.function.name !== 'string') return 'tool_calls[].function.name 不是字符串';
      if (call.function.arguments != null && typeof call.function.arguments !== 'string') return 'tool_calls[].function.arguments 不是字符串';
    }
  }
  if (key === 'message' && !value.choices.some(choice => (choice.index ?? 0) === 0)) return 'choices 里没有第 0 个候选';
  return null;
}

// 累积一次 OpenAI 回复（形状已经 shapeProblem 查过）：文本与思考段边到边给出；tool_calls 的参数分片按 index 拼齐，结束时才变成 functionCall。
export class Accumulator {
  constructor({ thoughts, id }) {
    Object.assign(this, { thoughts, id });
    this.text = ''; this.thought = ''; this.calls = new Map(); this.finish = null; this.usage = null;
  }

  // 一个流式块（delta）或整条回复（message）；回新出的文本段。
  add(chunk, key = 'delta') {
    if (isObject(chunk.usage)) this.usage = chunk.usage;
    const parts = [];
    for (const choice of chunk.choices) {
      if ((choice.index ?? 0) !== 0) continue;
      const delta = choice[key] ?? {};
      if (this.thoughts && delta.reasoning_content) { this.thought += delta.reasoning_content; parts.push({ text: delta.reasoning_content, thought: true }); }
      if (delta.content) { this.text += delta.content; parts.push({ text: delta.content }); }
      for (const [position, call] of (delta.tool_calls ?? []).entries()) {
        const index = call.index ?? position, slot = this.calls.get(index) ?? { id: '', name: '', args: '' };
        if (call.id) slot.id = call.id;
        if (call.function?.name) slot.name ||= call.function.name;
        if (call.function?.arguments) slot.args += call.function.arguments;
        this.calls.set(index, slot);
      }
      if (choice.finish_reason) this.finish = choice.finish_reason;
    }
    return parts;
  }

  // 结束：拼好的 functionCall 段（参数不是 JSON 对象的丢掉并标 MALFORMED_FUNCTION_CALL）、结束原因与用量。
  end() {
    let malformed = false;
    const calls = [...this.calls.entries()].sort(([a], [b]) => a - b).flatMap(([index, { id, name, args }]) => {
      let parsed;
      try { parsed = args.trim() === '' ? {} : JSON.parse(args); } catch { parsed = null; }
      if (!isObject(parsed) || !name) { malformed = true; return []; }
      return [{ functionCall: { id: id || `call_${this.id}_${index}`, name, args: parsed } }];
    });
    const finishReason = malformed ? 'MALFORMED_FUNCTION_CALL' : this.finish ? FINISH[this.finish] ?? 'OTHER' : 'OTHER';
    return { calls, finishReason, usage: usageOf(this.usage) };
  }
}

// 失败回复体里的错误文案：OpenAI 的 error.message、error（字符串）或 message；读不出就只给状态码。
function messageOf(buffer, status) {
  try {
    const parsed = JSON.parse(buffer.toString('utf8'));
    const text = [parsed?.error?.message, parsed?.error, parsed?.message].find(value => typeof value === 'string' && value);
    if (text) return text.slice(0, 2000);
  } catch { /* 不是 JSON */ }
  return `上游返回 HTTP ${status}`;
}

const PASS = name => name.startsWith('x-coda-router-') || name === 'retry-after';
const ERROR_LIMIT = 256 * 1024;

// 路由器眼里的「客户端响应」：路由器照常 writeHead、写入 OpenAI 的回复（或本地错误），这里翻成 Gemini 写给真正的客户端 `res`。
// 2xx：流式请求回 SSE（`data: <GenerateContentResponse>`），非流式回一条 JSON；上游回的是 SSE 还是 JSON 都认。非 2xx：翻成 Gemini 错误，状态码不变。
// 上游 2xx 却给不出有效回复（形状不对、错误对象、不是 JSON、SSE 没有完成信号就结束）按失败处理，见 fail()。
// 诊断头 x-coda-router-* 与 Retry-After 原样带给客户端。被销毁（上游流中断）就销毁 `res`；`res` 先关了由调用方销毁它。
// `outcome`：转换后判成失败时的 { status, broken }，路由器据此改写这次的路由记录。
export class GeminiReply extends Writable {
  constructor(res, { stream, model }) {
    super();
    Object.assign(this, { res, stream, model });
    this.thoughts = false; this.headersSent = false; this.statusCode = 0; this.passed = {};
    this.chunks = []; this.size = 0; this.decoder = new StringDecoder('utf8'); this.buffer = '';
    this.failed = false; this.completed = false; this.outcome = null;
  }

  writeHead(status, headers = {}) {
    this.statusCode = status; this.headersSent = true;
    this.passed = Object.fromEntries(Object.entries(headers).filter(([name]) => PASS(name.toLowerCase())));
    this.ok = status >= 200 && status < 300;
    this.sse = String(headers['content-type'] ?? '').includes('text/event-stream');
    this.acc = new Accumulator({ thoughts: this.thoughts, id: this.passed['x-coda-router-request'] ?? 'gemini' });
    return this;
  }

  flushHeaders() { if (this.res.headersSent) this.res.flushHeaders(); }

  chunk(parts, extra = {}) {
    const { finishReason, usage } = extra;
    return {
      candidates: [{ content: { role: 'model', parts }, index: 0, ...(finishReason ? { finishReason } : {}) }],
      ...(usage ? { usageMetadata: usage } : {}), modelVersion: this.model, responseId: this.acc.id,
    };
  }

  // SSE 的 200 头到第一次真要写块时才发：在那之前出了错还能回 502。
  send(parts, extra) {
    if (!this.res.headersSent) this.res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', ...this.passed });
    this.res.write(`data: ${JSON.stringify(this.chunk(parts, extra))}\r\n\r\n`);
  }

  // 上游给不出有效回复：还没开始写就回 Gemini 502；SSE 已经开始写就发一个 `data: { error }` 块，写出后断开连接（不正常结束），
  // 不管客户端认不认 error 块都看得出失败。之后上游再来的数据都丢掉。
  fail(text) {
    if (this.failed) return;
    this.failed = true;
    const started = this.res.headersSent;
    this.outcome = { status: 502, broken: started };
    if (!started) sendError(this.res, 502, text, this.passed);
    else this.res.write(`data: ${JSON.stringify(errorBody(502, text))}\r\n\r\n`, () => this.res.destroy());
  }

  // 一条上游回复（整条或一个流式块）：错误对象或形状不对就 fail，否则累积并把新的文本段发出去。
  take(value, key) {
    if (isObject(value) && value.error !== undefined) { this.fail(messageOf(Buffer.from(JSON.stringify(value)), 502)); return; }
    const problem = shapeProblem(value, key);
    if (problem) { this.fail(`上游的回答形状不对：${problem}`); return; }
    const parts = this.acc.add(value, key);
    if (this.stream && parts.length) this.send(parts);
  }

  // 一个 OpenAI SSE 事件。没有 data 行的事件（`:` 注释、keepalive、只有 event: 的）按 SSE 规范本来就不带内容，跳过；
  // data 是 [DONE] 记下完成；别的 data 不是 JSON 就报错，不跳过。
  event(text) {
    const data = text.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
    if (!data) return;
    if (data === '[DONE]') { this.completed = true; return; }
    let parsed;
    try { parsed = JSON.parse(data); } catch { this.fail('上游的流里有不是 JSON 的事件'); return; }
    this.take(parsed, 'delta');
  }

  _write(chunk, encoding, callback) {
    if (this.failed) { callback(); return; }
    if (!this.ok || !this.sse) {
      if (this.ok || this.size < ERROR_LIMIT) { this.chunks.push(chunk); this.size += chunk.length; }
      callback();
      return;
    }
    this.buffer += this.decoder.write(chunk);
    const events = this.buffer.split(/\r?\n\r?\n/);
    this.buffer = events.pop();
    for (const one of events) if (!this.failed) this.event(one);
    callback();
    if (this.failed) this.destroy();   // 不再收上游的数据：路由器见这里关了就销毁上游请求
  }

  _final(callback) {
    const { res } = this;
    if (this.failed) { callback(); return; }
    if (!this.ok) { sendError(res, this.statusCode, messageOf(Buffer.concat(this.chunks), this.statusCode), this.passed); callback(); return; }
    if (this.sse) {
      this.event(this.buffer + this.decoder.end());
      if (!this.completed && !this.acc.finish) this.fail('上游的流没有完成信号（finish_reason 或 [DONE]）就结束了');
    } else {
      let parsed, bad = false;
      try { parsed = JSON.parse(Buffer.concat(this.chunks).toString('utf8')); } catch { bad = true; }
      if (bad) this.fail('上游的回答不是 JSON'); else this.take(parsed, 'message');
    }
    if (this.failed) { callback(); return; }
    const { calls, finishReason, usage } = this.acc.end();
    if (this.stream) {
      this.send(calls.length ? calls : [{ text: '' }], { finishReason, usage });
      res.end();
    } else {
      const parts = [...(this.acc.thought ? [{ text: this.acc.thought, thought: true }] : []), ...(this.acc.text ? [{ text: this.acc.text }] : []), ...calls];
      const body = Buffer.from(JSON.stringify(this.chunk(parts.length ? parts : [{ text: '' }], { finishReason, usage })));
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, ...this.passed });
      res.end(body);
    }
    callback();
  }

  // fail() 已经自己收尾（写完 error 块再断开），这里不抢先断开。
  _destroy(error, callback) {
    if (!this.failed && !this.res.writableEnded) this.res.destroy();
    callback(error);
  }
}

// 模型列表里的一项：型号名 → 它映射到的逻辑组；组已知的窗口上限随项给出。输入模态固定是 GEMINI_INPUT_MODALITIES（生成入口拒绝 inlineData，见 sortParts）。
export function modelEntry(name, group, limits = {}) {
  const { context_length: input, max_output_tokens: output } = limits;
  return {
    name: `models/${name}`, baseModelId: name, version: group, displayName: name, description: `模型路由：映射到逻辑组 ${group}`,
    ...(input !== undefined ? { inputTokenLimit: input } : {}), ...(output !== undefined ? { outputTokenLimit: output } : {}), input_modalities: GEMINI_INPUT_MODALITIES,
    supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
  };
}
