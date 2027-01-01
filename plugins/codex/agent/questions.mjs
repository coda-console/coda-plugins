// Codex's messages to the user beside a turn (`send_user_message_async`, `request_user_input_async`, which OpenAI's model
// catalogue gives the model whatever Codex runs): each is a completed agentMessage with `delivery: "async"`, and `questions`
// when it asks, said without deltas. codex-acp 1.12.0 shows an agent message only from its deltas; the patch here says the
// text of one it streamed nothing of, with its questions under `_meta.coda.asyncQuestions` (through unrecognized.mjs, which
// says the text of any other such message too). Codex's turn goes on without
// the answer, which reaches it as a later user message. CodexQuestions asks Coda one form per call, the way Claude's
// AskUserQuestion is asked (docs/agent-protocol.md「Claude 的提问」), and keeps Coda's turn going until every card of it has
// its answer: given to Codex by steering while codex-acp's prompt runs, else as a prompt of the entry's own, whose output
// and end are the same Coda turn's. What the user added to an answer (`_meta.coda.supplement`, text and pictures) follows
// its text in that message; a model that takes no images is given it without them. Fails loudly once the adapter changes.
//
// Codex's synchronous questions (`request_user_input`, Plan mode's) codex-acp asks itself, with a form of its own, and
// waits for. CodexQuestions asks Coda that form in the shape of the others (userInputForm) and gives codex-acp the answer in
// its own fields (userInputAnswer): what was added, and the reason of a refusal, as a `user_note` of the last question, which
// Codex reads in the result of the call. Pictures are steered into the turn that waits, and the answer given once codex-acp
// has answered that, so that both are in the request that follows.
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const none = { agent: [], coda: [] };
export const OTHER = 'coda:other';
// The ids of what the entry asks itself, of Coda (the cards) and of codex-acp (steering, prompts).
const OWN = 'coda-codex-question:';
const own = message => !('method' in message) && typeof message.id === 'string' && message.id.startsWith(OWN);
// codex-acp 1.12.0 refuses, steered or prompted, images given to a model that takes none.
const refusedImages = (error, blocks) => blocks?.some(block => block.type === 'image') && JSON.stringify(error ?? '').includes('does not support image input');
const withoutImages = blocks => blocks.filter(block => block.type !== 'image');

// The update said of a completed agent message: none unless it is async; its text unless that was streamed.
export function codexAsyncMessage(item, streamed) {
  const questions = item.questions?.length ? item.questions : null;
  if (item.delivery !== 'async' || (streamed && !questions)) return null;
  return { sessionUpdate: 'agent_message_chunk', messageId: item.id, content: { type: 'text', text: streamed ? '' : item.text },
    ...(questions ? { _meta: { coda: { asyncQuestions: questions } } } : {}) };
}

const patches = [
  ['  agentMessagePhases = /* @__PURE__ */ new Map();\n', before => `${before}  codaStreamedMessages = /* @__PURE__ */ new Set();\n`],
  ['  async createTextEvent(event) {\n', before => `${before}    this.codaStreamedMessages.add(event.itemId);\n`],
  [`        return this.subagents.legacyCollaborationCompleted(event.item);
      case "agentMessage":
        this.rememberAgentMessagePhase(event.item);
        return null;`, before => before.replace('return null;', 'return codexAgentMessage(event.item, this.codaStreamedMessages.delete(event.item.id));')],
];
export function shownCodexAsyncMessages(source) {
  for (const [before, after] of patches) {
    if (source.split(before).length !== 2) throw new Error('codex-acp async message patch no longer matches the locked adapter');
    source = source.replace(before, after(before));
  }
  return `import { codexAgentMessage } from ${JSON.stringify(new URL('./unrecognized.mjs', import.meta.url).href)};\n${source.replace(/^#![^\n]*\n/, '')}`;
}

// One call's questions as a form: question i is the required field `q{i}`, its options a choice with one more for an answer
// written in `q{i}_other`; without options it is text. It holds Coda's turn going only while `announce` says so.
export function questionForm(sessionId, questions) {
  const properties = {};
  questions.forEach((q, i) => {
    if (!q.options?.length) { properties[`q${i}`] = { type: 'string', title: q.title }; return; }
    properties[`q${i}`] = { type: 'string', title: q.title,
      oneOf: [...q.options.map(option => ({ const: option, title: option })), { const: OTHER, title: '其他（写在下面）' }] };
    properties[`q${i}_other`] = { type: 'string', title: '其他' };
  });
  return { sessionId, mode: 'form', message: 'Codex 需要你的回答', requestedSchema: { type: 'object', properties, required: questions.map((_, i) => `q${i}`) },
    _meta: { coda: { holdsTurn: false, supplement: { images: true } } } };
}

// codex-acp 1.12.0's form of Codex's synchronous questions: its message; and the option it adds to a question that takes an
// answer of the user's own, written in a field beside it (`user_note`).
const USER_INPUT = 'Codex needs your input to continue.';
const NONE_OF_THE_ABOVE = 'None of the above', ITS_DESCRIPTION = 'Provide a different answer in the note field.';

// That form as Coda is asked it, and what the answer needs of it: each question's id in codex-acp's form (`id`), the field
// it has in Coda's (`key`) and codex-acp's field for its note (`note`, none where it takes no answer of the user's own).
// Null for any other form, which is left as it is.
export function userInputForm(params) {
  if (params?.mode !== 'form' || params.message !== USER_INPUT || !record(params._meta?.codex) || !('autoResolutionMs' in params._meta.codex)) return null;
  const fields = Object.entries(params.requestedSchema?.properties ?? {});
  const isNote = field => field?._meta?.codex?.role === 'user_note';
  const asked = fields.filter(([, field]) => !isNote(field));
  if (!asked.length || !asked.every(([, field]) => typeof field?._meta?.codex?.isOther === 'boolean')) return null;
  // Codex asks to approve an MCP tool call this way where it does not as an MCP elicitation: an approval, not a question.
  if (asked.some(([id]) => id.startsWith('mcp_tool_call_approval'))) return null;
  const notes = new Map(fields.filter(([, field]) => isNote(field)).map(([id, field]) => [field._meta.codex.questionId, id]));
  // An id that reads as the own answer of another question (`a_other` beside `a`) would be taken for that field.
  const ids = new Set(asked.map(([id]) => id));
  const keyOf = id => {
    if (!['_other', '_custom'].some(end => id.endsWith(end) && ids.has(id.slice(0, -end.length)))) return id;
    let key = `${id}_question`;
    while (ids.has(key)) key += '_';
    return key;
  };
  const properties = {};
  const questions = asked.map(([id, field]) => {
    const key = keyOf(id), note = notes.get(id);
    if (!note) { properties[key] = field; return { id, key, note }; }
    // codex-acp adds its option unless the model gave one of that name, which stays the model's.
    const last = field.oneOf.at(-1), added = last?.const === NONE_OF_THE_ABOVE && last.description === ITS_DESCRIPTION;
    properties[key] = { ...field, oneOf: [...(added ? field.oneOf.slice(0, -1) : field.oneOf), { const: OTHER, title: '其他（写在下面）' }] };
    properties[`${key}_other`] = { type: 'string', title: '其他' };
    return { id, key, note };
  });
  const keys = new Map(questions.map(({ id, key }) => [id, key]));
  return { questions, params: { ...params, message: 'Codex 需要你的回答',
    requestedSchema: { ...params.requestedSchema, properties, required: (params.requestedSchema.required ?? []).map(id => keys.get(id) ?? id) },
    _meta: { ...params._meta, coda: { supplement: { images: true } } } } };
}

// What codex-acp is told of Coda's `result` for those questions (convertUserInputResponse reads the fields by its own ids,
// an array as several answers, and says `user_note: ` before what is in a note field). A refusal with its reason is told as
// an answer that has that alone, else Codex would read nothing of it; any other refusal, and a cancel, go as they are.
export function userInputAnswer(questions, result) {
  const accepted = result?.action === 'accept';
  const reason = result?.action === 'decline' ? String(result._meta?.coda?.reason ?? '').trim() : '';
  if (!accepted && !reason) return result;
  const content = {};
  const given = accepted && record(result.content) ? result.content : {};
  for (const { id, key, note } of questions) {
    if (given[key] !== undefined) content[id] = note && given[key] === OTHER ? NONE_OF_THE_ABOVE : given[key];
    const own = note ? String(given[`${key}_other`] ?? '').trim() : '';
    if (own) content[note] = [own];
  }
  const supplement = accepted && Array.isArray(result._meta?.coda?.supplement) ? result._meta.coda.supplement : [];
  const added = supplement.filter(block => block?.type === 'text').map(block => block.text).join('\n').trim();
  const said = reason || (added && questions.length > 1 ? `对整张卡的补充（不只这一题）：${added}` : added);
  const { id, note } = questions.at(-1);
  if (said && note) content[note] = [...content[note] ?? [], said];
  else if (said) content[id] = [...[content[id] ?? []].flat().filter(value => String(value).trim()), `user_note: ${said}`];
  return { action: 'accept', content };
}

// What the user said to a card, as the message Codex is told, a line a question. A decline with the host's reason
// (coda-protocol「宿主当场拒绝表单」) is told as that text, once, as it is.
export function answerText(questions, response) {
  const reason = response?.action === 'decline' ? response._meta?.coda?.reason : null;
  if (typeof reason === 'string' && reason.trim()) return reason;
  const content = response?.action === 'accept' && record(response.content) ? response.content : null;
  return questions.map((q, i) => {
    if (!content) return `用户没有回答「${q.title}」`;
    const value = content[`q${i}`], other = String(content[`q${i}_other`] ?? '').trim();
    return `回答你的提问「${q.title}」：${value === OTHER ? other || '其他' : value}`;
  }).join('\n');
}

// The message of a card's answer, as ACP content blocks.
function answerPrompt(questions, response) {
  const added = response?.action === 'accept' ? response._meta?.coda?.supplement : null;
  return [{ type: 'text', text: answerText(questions, response) }, ...(Array.isArray(added) ? added : [])];
}

export class CodexQuestions {
  constructor() {
    // Coda's turn: its prompt, the codex-acp prompt running in it and the answers that one was given, whether its cards hold it going, its cards and
    // steering in flight by id, the answers waiting for codex-acp's prompt to end, codex-acp's last reply, and whether a cancel withdrew what it waited for.
    this.turn = null; this.next = 0;
    // The synchronous questions asked of Coda, by codex-acp's id of the request: what the answer needs (userInputForm), and
    // whether it is waited for no more. And the answers held while their pictures are steered in, by the steer's id.
    this.inputs = new Map(); this.held = new Map();
  }
  // The answer to a synchronous question, as codex-acp is to be told it: at once, or behind the steer of its pictures.
  answered(message) {
    const input = this.inputs.get(message.id);
    this.inputs.delete(message.id);
    if (!('result' in message)) return { agent: [message], coda: [] };
    const reply = { ...message, result: userInputAnswer(input.questions, message.result) };
    const supplement = message.result?.action === 'accept' ? message.result._meta?.coda?.supplement : null;
    const pictures = !input.withdrawn && Array.isArray(supplement) ? supplement.filter(block => block?.type === 'image') : [];
    if (!pictures.length) return { agent: [reply], coda: [] };
    const id = `${OWN}${this.next++}`;
    this.held.set(id, reply);
    return { agent: [{ jsonrpc: '2.0', id, method: '_session/steering', params: { sessionId: input.sessionId,
      prompt: [{ type: 'text', text: '用户回答提问时附上的图片：' }, ...pictures], _meta: { steering: { idleBehavior: 'promptRequired' } } } }], coda: [] };
  }
  // The answers held for their pictures that `those` names are waited for no longer: as they are, or `result` instead.
  release(those = () => true, result) {
    const released = [];
    for (const [steer, reply] of this.held) {
      if (!those(reply)) continue;
      this.held.delete(steer);
      released.push(result ? { ...reply, result } : reply);
    }
    return released;
  }
  // What Coda says: `agent`, what codex-acp is told; `coda`, what Coda is told here.
  fromCoda(message) {
    if (!('method' in message) && this.inputs.has(message.id)) return this.answered(message);
    const said = this.routed(message);
    if (message.method !== 'session/cancel') return said;
    // Stopped: no pictures for a question still open. An answer held for its pictures goes as cancelled, and not at once: given
    // behind the steer's reply or the prompt's end, Codex has the stop by then and asks its model nothing more.
    for (const input of this.inputs.values()) input.withdrawn = true;
    if (this.held.size && this.turn) this.turn.stopped = true;
    for (const [steer, reply] of this.held) this.held.set(steer, { ...reply, result: { action: 'cancel' } });
    return said;
  }
  routed(message) {
    const turn = this.turn;
    if (message.method === 'session/prompt') {
      this.turn = { id: message.id, sessionId: message.params?.sessionId, running: message.id, sent: null, holds: false, cards: new Map(), steers: new Map(), queued: [], reply: null, cancelled: false };
      return { agent: [message], coda: [] };
    }
    if (own(message)) {
      const questions = turn?.cards.get(message.id);
      if (!questions) return none;
      turn.cards.delete(message.id);
      return this.deliver(answerPrompt(questions, message.result));
    }
    if (!turn) return { agent: [message], coda: [] };
    // Unanswered cards are withdrawn; the turn ends once codex-acp's prompt does, or now when none runs, as cancelled when
    // it waited for any.
    if (message.method === 'session/cancel') {
      const withdrawn = [...turn.cards.keys()].map(id => ({ jsonrpc: '2.0', method: '$/cancel_request', params: { id } }));
      turn.cancelled ||= turn.cards.size + turn.steers.size + turn.queued.length > 0;
      turn.cards.clear(); turn.steers.clear(); turn.queued = []; turn.sent = null;
      if (turn.running) return { agent: [message], coda: withdrawn };
      this.turn = null;
      return { agent: [message], coda: [...withdrawn, { jsonrpc: '2.0', id: turn.id, result: { stopReason: 'cancelled' } }] };
    }
    // Codex has stopped while its cards wait: the message runs as the turn's next prompt.
    if (message.method === '_session/steering' && !turn.running) {
      return { agent: [this.prompt(message.params.prompt)], coda: [{ jsonrpc: '2.0', id: message.id, result: { outcome: 'injected' } }] };
    }
    return { agent: [message], coda: [] };
  }
  // What codex-acp says, as said to Coda.
  fromAgent(message) {
    const turn = this.turn;
    const input = message.method === 'elicitation/create' ? userInputForm(message.params) : null;
    if (input) {
      this.inputs.set(message.id, { questions: input.questions, sessionId: message.params.sessionId, withdrawn: false });
      return { agent: [], coda: [{ ...message, params: input.params }] };
    }
    // codex-acp waits for an answer no more: a held one is given as cancelled, and one to come brings no pictures.
    if (message.method === '$/cancel_request') {
      const id = message.params?.requestId;
      if (this.inputs.has(id)) this.inputs.get(id).withdrawn = true;
      return { agent: this.release(reply => reply.id === id, { action: 'cancel' }), coda: [message] };
    }
    if ('id' in message && !('method' in message)) {
      // The steer of an answer's pictures: the answer follows, with them in the turn or, refused or not taken, without.
      if (this.held.has(message.id)) {
        const reply = this.held.get(message.id);
        this.held.delete(message.id);
        if (message.result?.outcome !== 'injected') process.stderr.write(`提问附的图片没有进这一轮：${message.error?.data ?? message.error?.message ?? message.result?.reason}\n`);
        return { agent: [reply], coda: [] };
      }
      if (turn && message.id === turn.running) {
        turn.running = null;
        if (refusedImages(message.error, turn.sent)) turn.queued.unshift(withoutImages(turn.sent)); else turn.reply = message;
        // Stopped with an answer held, Coda's turn ends as cancelled though Codex's may have ended as done by then.
        if (turn.stopped && message.result) turn.reply = { ...message, result: { ...message.result, stopReason: 'cancelled' } };
        // Its prompt over, nothing of it is waited for.
        const released = this.release(), { agent, coda } = this.settle();
        return { agent: [...released, ...agent], coda };
      }
      if (turn?.steers.has(message.id)) {
        const blocks = turn.steers.get(message.id);
        turn.steers.delete(message.id);
        // Refused for its images, it goes in again without them.
        if (refusedImages(message.error, blocks)) return this.deliver(withoutImages(blocks));
        if (message.result?.outcome !== 'injected') turn.queued.push(blocks);
        return this.settle();
      }
      return own(message) ? none : { agent: [], coda: [message] };
    }
    const u = message.params?.update, questions = u?._meta?.coda?.asyncQuestions;
    if (message.method !== 'session/update' || !questions) return { agent: [], coda: [message] };
    const { _meta, ...update } = u;
    const said = update.content.text ? [{ ...message, params: { ...message.params, update } }] : [];
    if (!turn) return { agent: [], coda: said };
    const id = `${OWN}${this.next++}`;
    turn.cards.set(id, questions);
    return { agent: [], coda: [...said, { jsonrpc: '2.0', id, method: 'elicitation/create', params: questionForm(turn.sessionId, questions) }] };
  }
  // What a call came to, with what Coda is told of whether its cards hold the turn going: only while codex-acp has no prompt
  // running of its own and a card waits, said as that changes.
  announce(said) {
    const turn = this.turn;
    if (!turn) return said;
    const holds = turn.running === null && turn.cards.size > 0;
    if (holds === turn.holds) return said;
    turn.holds = holds;
    return { agent: said.agent, coda: [...said.coda, { jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: turn.sessionId, update: { sessionUpdate: 'session_info_update', _meta: { coda: { holdsTurn: holds } } } } }] };
  }
  // An answer goes into the running prompt's turn, else runs as the next prompt.
  deliver(blocks) {
    const turn = this.turn;
    if (!turn.running) { turn.queued.push(blocks); return this.settle(); }
    const id = `${OWN}${this.next++}`;
    turn.steers.set(id, blocks);
    return { agent: [{ jsonrpc: '2.0', id, method: '_session/steering',
      params: { sessionId: turn.sessionId, prompt: blocks, _meta: { steering: { idleBehavior: 'promptRequired' } } } }], coda: [] };
  }
  // With no prompt running: the answers waiting run as one; else Coda's turn ends with the last reply once nothing waits.
  settle() {
    const turn = this.turn;
    if (turn.running) return none;
    if (turn.queued.length) {
      // Answers that are text alone are one text, a line each.
      const blocks = turn.queued.every(each => each.length === 1) ? [{ type: 'text', text: turn.queued.map(([{ text }]) => text).join('\n') }] : turn.queued.flat();
      turn.queued = [];
      const prompt = this.prompt(blocks);
      turn.sent = blocks;
      return { agent: [prompt], coda: [] };
    }
    if (turn.cards.size || turn.steers.size) return none;
    this.turn = null;
    return { agent: [], coda: [turn.cancelled ? { jsonrpc: '2.0', id: turn.id, result: { stopReason: 'cancelled' } } : { ...turn.reply, id: turn.id }] };
  }
  prompt(prompt) {
    const id = `${OWN}${this.next++}`;
    this.turn.running = id;
    this.turn.sent = null;
    return { jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: this.turn.sessionId, prompt } };
  }
}
