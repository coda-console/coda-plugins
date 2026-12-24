import { createHash } from 'node:crypto';

// 上游的冷建、续轮判定和完成回执分布在不同代码段。在网关切分源码之前统一适配。
export function adapt(source) {
  const edits = [
    // 机主网页入口不发后台标题请求，正文和系统指令里的标题关键词都属于实际输入。
    ['const isTitleGenRequest =', 'const isTitleGenRequest = body.codaOwner !== true &&'],
    // 上游合成的附件不会发送，只需保留工具开关，避免重新格式化整份声明。
    ['const toolsSchema = formatToolsSchema(body.tools);', 'const toolsSchema = session.hasTools(body);'],
    ['cumulativeChars: prompt.length + contextFileContent.length,', 'cumulativeChars: 0,'],
    ['!needsRefresh &&', 'session.canReuse(ghostSession, messages, clientSessionId, body) &&'],
    ['recordSessionChars((promptText || "").length + fullCleanText.length);',
      'recordSessionChars(session.exchangeLength(promptText, finalText || fullCleanText) + abortState.attachmentChars);'],
  ];
  for (const [before, after] of edits) {
    if (!source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before))
      throw Error('网页桥会话版本不匹配');
    source = source.replace(before, after);
  }
  return source;
}

// 附件在组装时已统一换行。输入换行按用户脚本的方式计数。
export function exchangeLength(prompt, reply) {
  return prompt.replace(/\r\n?/g, '\n').length + reply.length;
}

export function messageText(content) {
  return Array.isArray(content) ? content.map(p => p.text).join('') : content ?? '';
}

export function hasTools(body) {
  return Boolean(body.tools?.length && body.tool_choice !== 'none');
}

// 声明即使暂时禁用也参与摘要。只在冷建时为网页展开，描述保留原始空白。
function schema(body) {
  const choice = body.tool_choice;
  const tools = body.tools.map(({ function: { name, description, ...options } }) =>
    '- ' + name + ': ' + (description ?? '') + '\n  ' + JSON.stringify(options));
  if (choice != null) tools.push('tool_choice: ' + JSON.stringify(choice));
  return tools.join('\n\n');
}

export const toolRejection = {
  type: 'bridge_error', code: 'tool_context_before_send', message: '工具已执行，结果未发送，请勿重复执行。',
};

// 工具结果后追加用户消息也不能把未完成的调用组当作独立新请求转送。
export function isToolReturn(messages) {
  return messages.findLast(m => m.role === 'tool' || m.role === 'assistant')?.role === 'tool';
}

export function turnInput(body, previous) {
  const messages = body.messages;
  if (!previous && isToolReturn(messages))
    throw Error('工具续轮的网页连接已失效，未重发');
  const enabled = hasTools(body);
  return {
    // 工具续轮要重申的原问题：调用链之前最后一条用户消息，同一逻辑轮的每批结果都是这一条。
    ...(isToolReturn(messages) && { question: messageText(messages.findLast(message => message.role === 'user')?.content) }),
    messages: previous ? messages.slice(previous.length) : messages,
    hasTools: enabled,
    schema: enabled && !previous ? schema(body) : '',
  };
}

// 客户端可能把助手原文转为文本块，或将空正文转为 null。历史调用、结果和其他字段全部参与。
function fingerprint(messages, { model, reasoning_effort, tools, tool_choice, codaOwner }) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify({ model, reasoning_effort, tools, tool_choice, codaOwner }));
  for (const { role, content, ...fields } of messages) {
    const text = role === 'assistant' ? messageText(content) : content;
    hash.update(JSON.stringify([role, text, fields]));
  }
  return hash.digest('hex');
}

export function previousTurn(body, calls, cleanText, id) {
  const reply = calls.length ? { role: 'assistant', tool_calls: calls } : { role: 'assistant', content: cleanText };
  return {
    id,
    length: body.messages.length + 1,
    prefix: fingerprint([...body.messages, reply], body),
    ids: calls.map(call => call.id),
  };
}

// 仍须通过上游的标签、强制换页、轮次与严格前缀检查。超限标记一直保留到下一次独立提问。
export function canReuse(session, messages, clientSessionId, body) {
  const previous = session.previous;
  if (!previous?.id || session.clientSessionId !== clientSessionId || messages.length <= previous.length) return false;
  if (fingerprint(messages.slice(0, previous.length), body) !== previous.prefix) return false;
  const next = messages.slice(previous.length);
  if (!previous.ids.length) return Boolean(clientSessionId?.trim()) && !session.needsRefresh && next.every(msg => msg.role === 'user');
  // 普通 Pi 默认没有会话头。只有原页刚签发的整组随机调用 ID 可以接续这一次回传。
  const ids = new Set(previous.ids);
  return ids.size === previous.ids.length && next.length === ids.size && next.every(msg => msg.role === 'tool' && ids.delete(msg.tool_call_id));
}
