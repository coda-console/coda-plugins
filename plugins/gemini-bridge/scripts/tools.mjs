import Ajv from 'ajv';

function invalid(status, message) {
  if (status === 502) message += '，本批工具未执行。';
  throw Object.assign(new Error(message), { status, layer: 'bridge' });
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validName = name => typeof name === 'string' && /^[\w.-]+$/.test(name);
const validId = id => typeof id === 'string' && id.length > 0 && !/\s/.test(id);

// 网关裁决和插件入口共用。核对参数文本，返回第一处不符。历史调用不带声明，只看格式。
function mismatch(fn, declarations) {
  if (!validName(fn?.name) || (declarations && !declarations.has(fn.name)))
    return { code: 'undeclared_tool', detail: 'name 不是本轮可用的工具' };
  let args;
  try { args = JSON.parse(fn.arguments); } catch {}
  if (!object(args)) return { code: 'fields', detail: 'arguments 不是 JSON 对象' };
  const validate = declarations?.get(fn.name);
  if (!validate || validate(args)) return;
  const { instancePath, message, params } = validate.errors.at(-1);
  const path = instancePath + (params.additionalProperty === undefined ? '' : '/' + params.additionalProperty);
  return { code: 'schema', detail: 'arguments 不符合 Schema：' + (path + ' ' + message).replace(/\s+/g, ' ').trim().slice(0, 300) };
}

function check(call, status, declarations) {
  const issue = mismatch(call?.function, declarations);
  if (call?.type !== 'function' || !validId(call.id) || typeof call.function?.arguments !== 'string' || issue?.code === 'undeclared_tool')
    invalid(status, '工具调用未声明或缺少有效的调用 ID');
  if (issue) invalid(status, '工具参数不符合声明');
}

// 每次只使用本次 Chat 的声明，历史结果按调用 ID 配对，不能占用另一轮的调用。
export function toolContract({ tools, tool_choice: choice, messages }) {
  if (tools != null && !Array.isArray(tools)) invalid(400, '工具声明应为数组');
  const declarations = new Map();
  const ajv = tools?.length && new Ajv({ strict: false, ownProperties: true, validateFormats: false, addUsedSchema: false });
  for (const tool of tools ?? []) {
    const fn = tool?.function;
    if (tool?.type !== 'function' || !validName(fn?.name) || declarations.has(fn.name) ||
        (fn.parameters !== undefined && !object(fn.parameters)))
      invalid(400, '无效或重复的工具声明');
    try {
      const validate = ajv.compile(fn.parameters ?? { type: 'object' });
      if (validate.$async) throw Error();
      declarations.set(fn.name, validate);
    } catch { invalid(400, '无法校验工具参数声明'); }
  }
  const pending = new Set(), ids = new Set();
  for (const msg of messages) {
    if (msg.role === 'tool') {
      if (!pending.delete(msg.tool_call_id)) invalid(400, '工具结果与原调用 ID 不匹配');
      continue;
    }
    if (pending.size) invalid(400, '缺少对应的工具结果');
    if (msg.tool_calls == null) continue;
    if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls)) invalid(400, '无效的工具调用历史');
    for (const call of msg.tool_calls) {
      // 历史中允许有已撤下的工具，不能据此授权新调用。
      check(call, 400);
      if (ids.has(call.id)) invalid(400, '工具调用 ID 重复');
      pending.add(call.id);
      ids.add(call.id);
    }
  }
  if (pending.size) invalid(400, '缺少对应的工具结果');
  if (choice === 'none') declarations.clear();
  else if (object(choice)) {
    if (choice.type !== 'function' || !declarations.has(choice.function?.name)) invalid(400, '指定了未声明的工具');
    for (const name of declarations.keys()) if (name !== choice.function.name) declarations.delete(name);
  }
  function checkCalls(calls, finish) {
    if (!Array.isArray(calls) || (calls.length && !declarations.size) ||
        Boolean(calls.length) !== (finish === 'tool_calls'))
      invalid(502, '网页桥返回了未声明或空的工具调用');
    for (const call of calls) {
      check(call, 502, declarations);
      if (ids.has(call.id)) invalid(502, '网页桥重复使用工具调用 ID');
      ids.add(call.id);
    }
  }
  return {
    checkCalls,
    // 网关在网页轮次结束前核对将要交付的整批工具，返回第一处不符。
    mismatch(functions) {
      for (const [index, fn] of functions.entries()) {
        const issue = mismatch(fn, declarations);
        if (issue) return { ...issue, detail: '第 ' + (index + 1) + ' 个调用的 ' + issue.detail };
      }
    },
    collect(calls, parts) {
      if (parts?.length && !declarations.size) invalid(502, '网页桥返回了未声明或空的工具调用');
      appendFragments(calls, parts);
    },
  };
}

// OpenAI 增量里的 JSON 参数可能横跨多帧。只有整组校验通过才能把工具交给 Pi。
function appendFragments(calls, parts) {
  if (!Array.isArray(parts)) invalid(502, '工具增量格式错误');
  for (const part of parts) {
    const index = part?.index;
    if (!Number.isSafeInteger(index) || index < 0 || index > calls.length)
      invalid(502, '工具调用索引错误');
    const fn = part.function;
    if (index === calls.length) calls.push({ id: part.id, type: part.type, function: { name: fn?.name, arguments: '' } });
    const call = calls[index];
    if ((part.id != null && part.id !== call.id) || (part.type != null && part.type !== call.type) ||
        (fn?.name != null && fn.name !== call.function.name) ||
        (fn?.arguments != null && typeof fn.arguments !== 'string'))
      invalid(502, '工具调用增量不一致');
    call.function.arguments += fn?.arguments ?? '';
  }
}
