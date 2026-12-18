import { createHash } from 'node:crypto';

// 上游的冷建、续轮判定和完成回执分布在不同代码段。在网关切分源码之前统一适配。
export function adapt(source) {
  const edits = [
    ['cumulativeChars: prompt.length + contextFileContent.length,', 'cumulativeChars: 0,'],
    ['!needsRefresh &&', 'session.canReuse(ghostSession, messages, clientSessionId, body.codaOwner) &&'],
    ['recordSessionChars((promptText || "").length + fullCleanText.length);',
      'recordSessionChars(session.exchangeLength(promptText, files, finalText || fullCleanText));'],
  ];
  for (const [before, after] of edits) {
    if (!source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before))
      throw Error('网页桥会话版本不匹配');
    source = source.replace(before, after);
  }
  return source;
}

// 与用户脚本 start_completion 的纯文本拼接、换行规范化一致。工具轮不发送 spec。
export function exchangeLength(prompt, files, reply) {
  const spec = files[0]?.content;
  const input = spec ? '<workspace_spec.txt>\n' + spec + '\n</workspace_spec.txt>\n\n' + prompt : prompt;
  return input.replace(/\r\n?/g, '\n').length + reply.length;
}

// 仅保存本次期望的历史摘要和调用 ID。上游的前缀判定忽略了 system 和 assistant。
function fingerprint(messages) {
  const hash = createHash('sha256');
  for (const { role, content, tool_call_id, tool_calls } of messages) {
    const text = Array.isArray(content) ? content.map(p => p.text).join('') : content ?? '';
    const calls = tool_calls?.map(({ id, type, function: fn }) => [id, type, fn.name, fn.arguments]);
    hash.update(JSON.stringify([role, text, tool_call_id, calls]));
  }
  return hash.digest('hex');
}

export function pendingCalls(messages, calls) {
  if (!calls.length) return null;
  return {
    prefix: fingerprint([...messages, { role: 'assistant', tool_calls: calls }]),
    ids: calls.map(call => call.id),
  };
}

// 仍须通过上游的标签、强制换页、轮次与严格前缀检查。超限标记一直保留到下一次独立提问。
export function canReuse(session, messages, clientSessionId, owner) {
  if ((session.codaOwner === true) !== (owner === true)) return false;
  const pending = session.pendingCalls;
  if (!pending) return !session.needsRefresh && messages.at(-1)?.role !== 'tool';
  if (session.clientSessionId !== clientSessionId) return false;
  const ids = new Set(pending.ids);
  const start = messages.length - ids.size;
  if (start < 1 || fingerprint(messages.slice(0, start)) !== pending.prefix) return false;
  return messages.slice(start).every(msg => msg.role === 'tool' && ids.delete(msg.tool_call_id));
}
