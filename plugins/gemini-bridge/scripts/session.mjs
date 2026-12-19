import { createHash } from 'node:crypto';

// 上游的冷建、续轮判定和完成回执分布在不同代码段。在网关切分源码之前统一适配。
export function adapt(source) {
  const edits = [
    ['cumulativeChars: prompt.length + contextFileContent.length,', 'cumulativeChars: 0,'],
    ['!needsRefresh &&', 'session.canReuse(ghostSession, messages, clientSessionId, body.codaOwner) &&'],
    ['recordSessionChars((promptText || "").length + fullCleanText.length);',
      'recordSessionChars(session.exchangeLength(promptText, finalText || fullCleanText));'],
  ];
  for (const [before, after] of edits) {
    if (!source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before))
      throw Error('网页桥会话版本不匹配');
    source = source.replace(before, after);
  }
  return source;
}

// 托管网关不再附带合成文件。输入换行按用户脚本的方式计数。
export function exchangeLength(prompt, reply) {
  return prompt.replace(/\r\n?/g, '\n').length + reply.length;
}

export function messageText(content) {
  return Array.isArray(content) ? content.map(p => p.text).join('') : content ?? '';
}

// 仅保存本次期望的历史摘要和调用 ID。上游的前缀判定忽略了 system 和 assistant。
function fingerprint(messages) {
  const hash = createHash('sha256');
  for (const { role, content, tool_call_id, tool_calls } of messages) {
    const calls = tool_calls?.map(({ id, type, function: fn }) => [id, type, fn.name, fn.arguments]);
    hash.update(JSON.stringify([role, messageText(content), tool_call_id, calls]));
  }
  return hash.digest('hex');
}

export function previousTurn(messages, calls, cleanText) {
  const reply = calls.length ? { role: 'assistant', tool_calls: calls } : { role: 'assistant', content: cleanText };
  return {
    length: messages.length + 1,
    prefix: fingerprint([...messages, reply]),
    ids: calls.map(call => call.id),
  };
}

// 仍须通过上游的标签、强制换页、轮次与严格前缀检查。超限标记一直保留到下一次独立提问。
export function canReuse(session, messages, clientSessionId, owner) {
  if ((session.codaOwner === true) !== (owner === true)) return false;
  const previous = session.previous;
  if (!previous || session.clientSessionId !== clientSessionId || messages.length <= previous.length) return false;
  if (fingerprint(messages.slice(0, previous.length)) !== previous.prefix) return false;
  const next = messages.slice(previous.length);
  if (!previous.ids.length) return !session.needsRefresh && next.every(msg => msg.role === 'user');
  const ids = new Set(previous.ids);
  return next.length === ids.size && next.every(msg => msg.role === 'tool' && ids.delete(msg.tool_call_id));
}
