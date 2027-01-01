// What Claude asks the user, as ACP forms in plain JSON Schema: its own questions (AskUserQuestion) and those of the MCP
// servers it runs (a form, or a link to open).
import { randomUUID } from 'node:crypto';

// The choice that says the answer is the one written beside it: ACP forms carry no rule that one of two fields be filled,
// so the question stays required and this is one of its choices.
export const OTHER = 'coda:other';

// What the user added to an answer (`_meta.coda.supplement`, ACP content blocks): its text and its pictures.
function supplement(response) {
  const blocks = response._meta?.coda?.supplement;
  const of = type => Array.isArray(blocks) ? blocks.filter(block => block?.type === type) : [];
  return { note: of('text').map(block => block.text).join('\n').trim(), images: of('image') };
}

// A picture of a file on this machine as Markdown writes one. Coda takes the first of an option's words as the option's
// picture, by the same rule: not one quoted or escaped, and a web picture stays as written.
const PICTURE = /(?<![`\\])!\[(?:[^\]\\]|\\.)*\]\(\s*(?:<(\/[^<>\n]*)>|(\/(?:[^\s<>()]|\([^\s<>()]*\))*))(?:\s+"[^"\n]*")?\s*\)/g;
const picture = text => [...String(text ?? '').matchAll(PICTURE)].find(([, angled, plain]) => /\.(png|jpe?g|gif|webp|heic|heif|bmp|tiff?|svg|avif)$/i.test(angled ?? plain))?.[0];

// An option of Claude's as a choice. Of its `preview` only a picture is shown, which Claude may well put there: it goes with
// the description, unless the label or the description has one of its own.
function choice({ label, description, preview }) {
  const shown = picture(label) || picture(description) ? undefined : picture(preview);
  const words = [description, shown].filter(Boolean).join(' ');
  return { const: label, title: label + (words ? ` — ${words}` : '') };
}

// `attach`: takes the pictures of an answer into the turn that asks; without one the form takes text alone, which goes in the
// note of the last question, the one place of the tool's input Claude Code tells the model beside the answers.
export function questionForm({ sessionId, toolCallId, input, attach }) {
  const questions = Array.isArray(input?.questions) ? input.questions : [];
  const properties = {};
  questions.forEach((q, i) => {
    const choices = [...(q.options ?? []).map(choice),
      { const: OTHER, title: '其他（写在下面）' }];
    properties[`q${i}`] = { title: q.question, description: q.header ?? '', ...(q.multiSelect
      ? { type: 'array', items: { anyOf: choices }, minItems: 1 } : { type: 'string', oneOf: choices }) };
    properties[`q${i}_other`] = { type: 'string', title: '其他' };
  });
  const params = { sessionId, ...(toolCallId ? { toolCallId } : {}), mode: 'form', message: 'Claude 需要你的回答',
    _meta: { coda: { supplement: attach ? { images: true } : {} } },
    requestedSchema: { type: 'object', properties, required: questions.map((_, i) => `q${i}`) } };
  const answer = response => {
    if (response?.action !== 'accept') {
      // The host's own refusal of the form (coda-protocol「宿主当场拒绝表单」) carries its text; the model gets it as it is.
      const reason = response?.action === 'decline' ? response._meta?.coda?.reason : null;
      return { behavior: 'deny', message: typeof reason === 'string' && reason.trim() ? reason : '用户取消了问答' };
    }
    const content = response.content ?? {};
    const answers = Object.fromEntries(questions.map((q, i) => {
      const other = String(content[`q${i}_other`] ?? '').trim() || '其他', pick = value => value === OTHER ? other : value;
      const value = content[`q${i}`];
      return [q.question, Array.isArray(value) ? value.map(pick).join(', ') : pick(value)];
    }));
    const { note, images } = supplement(response), last = questions.at(-1)?.question;
    const sent = images.length ? attach?.(images) : undefined;
    const annotations = note && last !== undefined ? { ...input.annotations, [last]: { ...input.annotations?.[last],
      notes: questions.length > 1 ? `对整张卡的补充（不只这一题）：${note}` : note } } : null;
    const result = { behavior: 'allow', updatedInput: { ...input, answers, ...(annotations && { annotations }) } };
    // With pictures sent, the answer is given once they can be in the same request (attach).
    return sent ? sent.then(() => result) : result;
  };
  return { params, answer };
}

// An MCP server's request (SDK onElicitation): its form as it is, or its link with nothing to fill in.
export function elicitationForm({ sessionId, request }) {
  if (request.mode === 'url') return { params: { sessionId, mode: 'url', message: request.message ?? '', url: request.url,
    elicitationId: request.elicitationId ?? randomUUID() }, answer: response => ({ action: response?.action ?? 'cancel' }) };
  return { params: { sessionId, mode: 'form', message: request.message ?? '', requestedSchema: request.requestedSchema ?? { type: 'object', properties: {} } },
    answer: response => ['accept', 'decline', 'cancel'].includes(response?.action) ? response : { action: 'cancel' } };
}
