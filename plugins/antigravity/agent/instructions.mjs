// Coda's session instructions (docs/agent-protocol.md「会话指令」) are ACP's `systemPrompt`. agy takes them as
// `_meta.antigravity.systemPrompt.append` of the session request (and does not stack the same text again on `session/load`).
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

// ACP's `systemPrompt`: its text, '' when there is none; throws on anything but text appended to the agent's own.
export function sessionInstructions(systemPrompt) {
  if (systemPrompt === undefined || systemPrompt === null) return '';
  if (!isObject(systemPrompt) || systemPrompt.mode !== 'append') throw new Error('会话指令只支持 append 模式');
  const { content } = systemPrompt;
  if (!Array.isArray(content) || content.some(block => !isObject(block) || block.type !== 'text' || typeof block.text !== 'string')) throw new Error('会话指令只接受文本块');
  return content.map(block => block.text).join('\n\n');
}

// Moves `params.systemPrompt` into `_meta.antigravity.systemPrompt.append`, keeping what else is there (an append already there comes first). Throws as sessionInstructions does.
export function translateInstructions(params, extra) {
  if (!isObject(params)) return;
  const instructions = [sessionInstructions(params.systemPrompt), extra].filter(Boolean).join('\n\n');
  delete params.systemPrompt;
  if (!instructions) return;
  const meta = isObject(params._meta) ? params._meta : {};
  const antigravity = isObject(meta.antigravity) ? meta.antigravity : {};
  const systemPrompt = isObject(antigravity.systemPrompt) ? antigravity.systemPrompt : {};
  params._meta = { ...meta, antigravity: { ...antigravity, systemPrompt: { ...systemPrompt, append: typeof systemPrompt.append === 'string' && systemPrompt.append ? `${systemPrompt.append}\n\n${instructions}` : instructions } } };
}
