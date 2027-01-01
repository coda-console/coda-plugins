// agy's questions (its `ask_question` tool) come as ACP forms with a field to write in beside each, `<question>_other`, which
// agy hands its model after the options chosen, a comma apart (seen with 1.6.1). Such a form takes the text the user adds to
// the answer (`_meta.coda.supplement`): it goes into the last question's field, after anything written there, and is said to
// be the card's note so that the model does not read it as that question's answer.
//
// A form declined tells agy's model `User Skipped` for each question, without the reason Coda gives with it
// (`_meta.coda.reason`: what the user wrote, or why the host refused the form). Such a form declined with one is answered
// instead, with the reason alone in the last question's field; the questions with no answer stay skipped to the model.
// Nothing else of a form, or of an answer with nothing added and no reason, changes.

// The field to write in of the last question, of a form whose every question has one; else none.
function lastWritten({ mode, requestedSchema } = {}) {
  const properties = requestedSchema?.properties;
  if (mode !== 'form' || !properties) return null;
  const ids = Object.keys(properties), questions = ids.filter(id => !(id.endsWith('_other') && ids.includes(id.slice(0, -6))));
  if (!questions.length || questions.some(id => properties[`${id}_other`]?.type !== 'string')) return null;
  return { field: `${questions.at(-1)}_other`, several: questions.length > 1 };
}

export class Questions {
  asked = new Map(); // agy's request id -> the field an added text, or the reason of a decline, goes into

  // A message of agy's, before it is passed to Coda; whether it was changed.
  fromAgy(message) {
    if (message?.method !== 'elicitation/create' || !('id' in message)) return false;
    const written = lastWritten(message.params);
    if (!written) return false;
    this.asked.set(message.id, written);
    const { _meta } = message.params;
    message.params._meta = { ..._meta, coda: { ..._meta?.coda, supplement: {} } };
    return true;
  }

  // A message of Coda's, before it is passed to agy; whether it was changed.
  fromCoda(message) {
    if (!message || message.method || !this.asked.has(message.id)) return false;
    const { field, several } = this.asked.get(message.id);
    this.asked.delete(message.id);
    const { result } = message, reason = result?.action === 'decline' ? result._meta?.coda?.reason : null;
    if (typeof reason === 'string' && reason.trim()) {
      message.result = { action: 'accept', content: { [field]: reason } };
      return true;
    }
    const blocks = result?.action === 'accept' ? result._meta?.coda?.supplement : null;
    if (!Array.isArray(blocks)) return false;
    const note = blocks.filter(block => block?.type === 'text').map(block => block.text).join('\n').trim();
    const { supplement: _, ...coda } = result._meta.coda;
    const _meta = { ...result._meta, coda };
    if (!Object.keys(coda).length) delete _meta.coda;
    if (Object.keys(_meta).length) result._meta = _meta; else delete result._meta;
    if (note) result.content = { ...result.content, [field]: [String(result.content?.[field] ?? '').trim(), `补充说明${several ? '（对整张卡，不只这一题）' : ''}：${note}`].filter(Boolean).join('\n\n') };
    return true;
  }
}
