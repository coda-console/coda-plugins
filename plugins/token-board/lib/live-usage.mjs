// 本机的实时用量：读后端 coda/usage@1 的流 `live`，把已入账的行和各会话还没入账的行合起来，写法同查询 buckets 的一行，
// 后面照旧走发布那条记录的管线。怎么合见 coda-protocol 的 docs/agent-protocol.md「实时用量」。纯逻辑，不读时钟。
import { BUCKET_MS } from './usage.mjs';

const COUNTS = [['input', 'inputTokens'], ['output', 'outputTokens'], ['cacheRead', 'cachedReadTokens'], ['cacheWrite', 'cachedWriteTokens']];
// 一行是哪个服务的哪个型号；服务引用里 `?` 之后的参数不算。
const identityOf = row => JSON.stringify([row.service?.split('?')[0] ?? null, row.asked ?? null, row.served ?? null, row.model ?? null]);
const keyOf = row => JSON.stringify([row.start, row.person, row.agent, identityOf(row)]);

// 一份用量原话换成行：没写时刻的、写得比 `at` 还晚的算在 `at`；没有分项的整份记在 `asked`，没写就是会话的型号。
function rowsOf(usage, at, { person, agent, model }) {
  const items = usage.breakdown ?? [{ ...usage, asked: usage.asked ?? model, model: null }];
  return items.map(item => {
    const told = Date.parse(item.at ?? ''), used = Math.min(told || at, at);
    const row = { start: used - used % BUCKET_MS, person, agent, service: item.service ?? null, asked: item.asked ?? null, served: item.served ?? null, model: item.model ?? null,
      turns: 0, reportedTurns: 0, used: told ? used : 0 };
    for (const [count, field] of COUNTS) row[count] = item[field] ?? 0;
    return { ...row, identity: identityOf(row) };
  });
}

// 从还没入账的里减掉入账的：先减同一型号、同一个十分钟的，再减同一型号的，最后才减别的；同一档里从早到晚，减到没有为止。
const PASSES = [(a, b) => a.identity === b.identity && a.start === b.start, (a, b) => a.identity === b.identity, () => true];
function takeOff(held, counted) {
  held.sort((a, b) => a.start - b.start);
  for (const same of PASSES) for (const due of counted) for (const row of held) {
    if (!same(row, due)) continue;
    for (const [count] of COUNTS) {
      const taken = Math.min(row[count], due[count]);
      row[count] -= taken;
      due[count] -= taken;
    }
  }
}

/** 一个会话还没入账的行：Agent 最后说的那一份，减去说完以后入账的每一份。每次都从头算，不留中间结果。 */
export function pendingRows({ said, counted = [], ...session }) {
  if (!said) return [];
  const held = rowsOf(said.usage, said.at, session);
  for (const usage of counted) takeOff(held, rowsOf(usage, said.at, session));
  return held.filter(row => COUNTS.some(([count]) => row[count] > 0));
}

/** 一个会话最近一次用量写的型号：时刻最晚的那一行，都没写时刻就是最后一行。 */
const latestOf = session => rowsOf(session.said.usage, session.said.at, session).reduce((last, row) => (row.used >= last.used ? row : last));

export class LiveUsage {
  constructor() { this.cells = new Map(); this.sessions = new Map(); }
  take(frame) {
    if (frame.type === 'snapshot') {
      const before = this.sessions;
      this.cells = new Map();
      this.sessions = new Map();
      for (const session of frame.sessions) this.#put(session, before.get(session.key));
    } else if (frame.type === 'session') this.#put(frame, this.sessions.get(frame.key));
    else if (frame.type === 'counted') {
      const session = this.sessions.get(frame.key);
      if (session?.said && frame.usage) this.#put({ ...session, counted: [...session.counted ?? [], frame.usage] }, session);
    }
    for (const row of frame.buckets ?? []) this.cells.set(keyOf(row), row);
  }
  // `latest` 沿用到 Agent 说没有未交出的用量之后：会话还在跑，仍算在它上次用的型号上。
  #put(session, before) {
    if (!session.running && !session.said) { this.sessions.delete(session.key); return; }
    this.sessions.set(session.key, { ...session, latest: session.said ? latestOf(session) : before?.latest, pending: pendingRows(session) });
  }
  /** `from` 之前的行不再要。 */
  drop(from) { for (const [key, row] of this.cells) if (row.start < from) this.cells.delete(key); }
  get counted() { return [...this.cells.values()]; }
  get pending() { return [...this.sessions.values()].flatMap(session => session.pending); }
  /** 每个在跑的会话一行，型号写在它最近一次用量的写法里；还没有用量的按会话的型号。 */
  get running() {
    return [...this.sessions.values()].filter(session => session.running).map(({ person, agent, model, latest }) => latest ?? { person, agent, service: null, asked: model, served: null, model: null });
  }
}
