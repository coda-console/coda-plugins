// 黑匣子事件按类型投影：只留列出的字段，类型不符的字段丢掉，类型未知或时间无效的整条拒收。
const text = value => typeof value === 'string' ? value : undefined;
const number = value => Number.isFinite(value) ? value : undefined;
const flag = value => typeof value === 'boolean' ? value : undefined;
const list = item => value => Array.isArray(value) ? value.map(item) : undefined;
const shaped = (shape, value) => Object.fromEntries(Object.entries(shape)
  .map(([key, read]) => [key, read(value[key])]).filter(([, item]) => item !== undefined));
const object = shape => value => value && typeof value === 'object' ? shaped(shape, value) : undefined;

const dom = object({ model: text, temporary: flag, generating: flag, latest: number, count: number,
  nodes: list(object({ role: text, tag: text, label: text, testId: text, status: text, children: list(text) })) });
// 新传输各层的错误码，编号或名称。
const codes = list(value => number(value) ?? text(value));
const errors = list(object({ layer: text, codes, bardErrorCodes: codes, late: flag }));
const state = object({ paired: flag, generating: flag, status: text, done: flag, failed: flag });
const network = object({ status: text, reason: text, requests: number, via: text, http: number, errorCode: number,
  cid: text, rid: text, rcid: text, candidates: number, completed: flag, end: text, bytes: number, ms: number,
  truncated: flag, text, thoughts: text, fragment: text,
  transport: text, claim: object({ subscription: text, turn: text }), matched: flag,
  failure: text, errors, settled: flag, frames: text });
const marks = object({ citeStart: number, cite: number, other: number, placeholder: number, before: number, after: number });
const delivery = object({ source: text, reason: text, detail: text, marks });
const buttons = list(object({ label: text, testId: text, popup: text, enabled: flag, matched: flag, within: text }));
const scene = { version: text, answer: text, network, dom, delivery, uploads: number };
const sent = { command: text, tab: text, generation: number };

// 用户脚本能发的事件。
const pageStages = {
  send: scene, answer: { ...scene, state, code: text }, complete: scene, cancel: scene,
  disconnect: { ...scene, text }, error: { ...scene, text, code: text, layer: text, during: text },
  regenerate: { ...scene, step: text, basis: text, errorCode: number, errors, blocked: text, buttons },
};
// 模块入口还收网关和模块自己的事件。
const stages = {
  ...pageStages,
  request: { model: text, effort: text, messages: number, tools: number, toolReturn: flag },
  command: sent, claim: { command: text },
  plan: { route: text, promptChars: number, attachmentBytes: number, restated: flag, questionChars: number },
  attachment: { step: text }, ack: {}, completed: { answer: text }, end: { result: text },
  verdict: { result: text, code: text, detail: text, rewriteId: text },
  cancel: { ...scene, ...sent },
  error: { ...pageStages.error, status: number },
};

function project(table, common, event) {
  if (typeof event?.stage !== 'string' || !Object.hasOwn(table, event.stage)) return;
  if (event.at !== undefined && Number.isNaN(new Date(number(event.at)).getTime())) return;
  return { stage: event.stage, ...shaped({ ...common, ...table[event.stage] }, event) };
}

export const pageEvent = event => project(pageStages, { at: number, id: number }, event);
export const diagnosticEvent = event => project(stages, { at: number, id: number, source: text }, event);
