// 本机对话投影：按本机个人身份分目录，每个会话一个 JSON 文件（临时文件 + rename 原子替换，目录 0700、文件 0600）。
// 存的是原件，读的时候才用当前的 parseEventRecord 解释。`<会话的哈希>.v2.json` 是 `{ v: 2, conv, root, peer, head, messages }`，每条是
// `{ localSeq, author, id, version, body }`（账本给的原样，id 是记录 ID）。身份对得上、现在没有可显示内容的也存，占住位置，读的时候不给出来。
// 0.7.0 及更早的 `<会话的哈希>.json` 只存了解释结果 `{ author, id, sentAt, localSeq, text, parts?, about? }`（id 是事件 ID，没有 body）：
// 还没有 v2 文件时从它起步，条目原样带进来，账本里还有原件的在同步时换成原件；旧文件不再改动，退回旧版时照旧读它。
// 三个量严格分开：eventId 只管消息身份（按作者 + eventId 幂等去重）；sentAt 是发送方时间，只显示；
// localSeq 是会话内本机入库的严格递增序号（从 1 起），离线补进来的旧消息也拿新的更大序号。
// 撤回、回应也是一条条事件，照样各占一个序号；它们与目标怎么合成现在的样子在 interactions.mjs，索引在内存里由这些条目重建。
// head 是入库时就能显示的最新一条的 localSeq，所以来了新消息一定前进；补回原件、原来看不懂的后来看得懂都不动它。
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { attachmentParts, changeOf, digestsOf, EVENT_KIND, invalidInput, linksOf, parseEventRecord } from './envelope.mjs';
import { isAuthor } from '@coda-console/protocol/accord';
import { dmConversationId, isConversationId } from './identity.mjs';
import { createInteractions, present } from './interactions.mjs';

const CURSOR = /^[1-9]\d{0,15}$/;
// read 一页的 UTF-8 JSON 至多这么多字节（宿主信封上限 1 MiB），留 256 字节给页外壳。
const PAGE_BYTES = 768 * 1024, PAGE_SHELL = 256;
const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 24);

function cursorOf(name, value) {
  if (typeof value !== 'string' || !CURSOR.test(value)) throw invalidInput(`${name} 游标不合法`);
  return Number(value);
}

// 普通消息的片段：读的一方没在 `accept` 里要引用片段，带引用的消息就只给一段完整的正文（引用已写在里面）；带附件的给附言与媒体片段。
const partsOf = (accept, pointer) => ({ message }) => {
  const parts = message.attachments ? attachmentParts(message.parts, message.attachments, pointer) : !accept?.includes('reference') && message.parts?.some(part => part.type === 'reference')
    ? [{ type: 'text', text: message.text }] : message.parts;
  return parts ? { parts } : {};
};

// 解释结果翻成 interactions.mjs 的条目内容；变更不合规为 null。
function eventOf({ author, id, sentAt, text, about, ...message }) {
  const event = { id: `${author}/${id}`, author, order: [sentAt, id], at: sentAt, text };
  if (!about) return { ...event, ...linksOf(message), files: digestsOf(message.attachments ?? []) };
  const change = changeOf(about);
  return change && { ...event, about: change };
}

// 目录里存过的会话（文件名里的哈希），新旧两种文件算一个。
const conversationsIn = async dir => {
  try { return [...new Set((await readdir(dir)).map(name => /^([0-9a-f]{24})(?:\.v2)?\.json$/.exec(name)?.[1]).filter(Boolean))]; } catch (e) { if (e?.code === 'ENOENT') return []; throw e; }
};
const readOrNull = async path => {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch (e) { if (e?.code === 'ENOENT') return null; throw e; }
};
const readSaved = async (dir, name) => await readOrNull(join(dir, `${name}.v2.json`)) ?? await readOrNull(join(dir, `${name}.json`));

// 账本此刻的原件是不是旧条目当时的那一条：照存它的版本的规则解释原件，须正是存下的样子（0.7.0 之前不认得引用片段）。
// 同一个 ID 重新发布可以换内容，对不上的不换，免得改掉已经显示过的历史。旧版不认得取消回应的 remove，不拿它比。
function matches(old, record, interpret) {
  const { body } = record, shown = ({ sentAt, text, parts, about: { remove, ...about } = {} }) => ({ sentAt, text, parts, about });
  const then = Array.isArray(body.parts) ? [record, { ...record, body: { ...body, parts: body.parts.filter(part => part?.type !== 'reference') } }] : [record];
  return then.some(one => isDeepStrictEqual(shown(interpret(one)), shown(old)));
}

/** stateDir 下存过会话的各个人身份（会话文件里记的 root）。 */
export async function storedRoots(stateDir) {
  const found = [];
  let dirs;
  try { dirs = await readdir(join(stateDir, 'roots')); } catch (e) { if (e?.code === 'ENOENT') return found; throw e; }
  for (const dir of dirs) {
    const [name] = await conversationsIn(join(stateDir, 'roots', dir));
    if (!name) continue;
    const { root } = await readSaved(join(stateDir, 'roots', dir), name);
    if (isAuthor(root) && dir === digest(root)) found.push(root);
  }
  return found;
}

// 一页里能留下几条：从新的一头（keepNewest）或旧的一头起留，放不下就停，至少一条。
export function fitting(views, keepNewest) {
  let total = PAGE_SHELL, kept = 0;
  for (const one of keepNewest ? views.toReversed() : views) {
    total += Buffer.byteLength(JSON.stringify(one)) + 1;
    if (kept && total > PAGE_BYTES) break;
    kept++;
  }
  return kept;
}

/** 本机 selfRoot 在 stateDir 下的会话投影。所有操作按调用顺序串行。`parse` 是原件的解释，测试注入。 */
export function createStore(stateDir, selfRoot, { parse = parseEventRecord } = {}) {
  if (!isAuthor(selfRoot)) throw new TypeError('selfRoot 不是合法的 Accord 公钥');
  const root = join(stateDir, 'roots', digest(selfRoot));
  const loaded = new Map();
  let tail = Promise.resolve(), counter = 0;
  const serial = run => { const result = tail.then(run); tail = result.catch(() => {}); return result; };

  const interpreter = peer => record => parse({ ...record, kind: EVENT_KIND }, { selfRoot, peerAuthor: peer });
  // 条目的原件第一次用到时才解释，结果留在内存的 `message`（没有可显示内容的为 null）与 `event`；旧条目存的就是解释结果。
  function interpreted(state, entry) {
    if (entry.message === undefined) {
      const message = entry.saved.body ? interpreter(state.peer)(entry.saved) : entry.saved;
      entry.message = entry.saved.body && message.status !== 'ok' ? null : message;
      entry.event = entry.message && eventOf(entry.message);
    }
    return entry;
  }

  // 会话的互动索引：载入或入库后第一次用到时建一遍，之后的读都用它。
  function interactionsOf(state) {
    if (!state.interactions) {
      state.interactions = createInteractions();
      for (const entry of state.entries) state.interactions.add(interpreted(state, entry));
    }
    return state.interactions.under();
  }

  // localSeq 从 1 连续递增、不删除，所以 localSeq 为 n 的条目就是 entries[n - 1]。
  function remember(conv, saved) {
    const entries = (saved?.messages ?? []).map(one => ({ saved: one, localSeq: one.localSeq }));
    const seen = new Map(entries.map(({ saved: { author, id, body, localSeq } }) => [`${author}\n${body ? body.id : id}`, localSeq]));
    const state = { entries, seen, peer: saved?.peer ?? null, head: saved?.head ?? entries.length };
    loaded.set(conv, state);
    return state;
  }

  const load = async conv => loaded.get(conv) ?? remember(conv, await readSaved(root, digest(conv)));

  async function save(conv, { peer, head, entries }) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const target = join(root, `${digest(conv)}.v2.json`), temporary = `${target}.${process.pid}.${++counter}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify({ v: 2, conv, root: selfRoot, peer, head, messages: entries.map(entry => entry.saved) })}\n`, { mode: 0o600 });
      await rename(temporary, target);
    } catch (e) { await rm(temporary, { force: true }).catch(() => {}); throw e; }
  }

  // 与 peer 的一批账本记录入库，新的按发送先后拿 localSeq；改在副本上做，落盘成功才换上，没有变化不写文件。
  async function add(records, peer) {
    const conv = dmConversationId(selfRoot, peer), interpret = interpreter(peer), results = [];
    const accepted = records.map(record => ({ record, status: interpret(record).status }))
      .filter(({ record, status }) => (status === 'ok' || status === 'ignored') && record.body.conv === conv)
      .sort(({ record: a }, { record: b }) => (a.body.sentAt - b.body.sentAt) || (a.version - b.version)
        || (a.author < b.author ? -1 : a.author > b.author ? 1 : 0) || (a.body.id < b.body.id ? -1 : a.body.id > b.body.id ? 1 : 0));
    const known = await load(conv), state = { entries: [...known.entries], seen: new Map(known.seen), peer, head: known.head };
    const inserted = [];
    let changed = false;
    for (const { record: { author, id, version, body } } of accepted) {
      const key = `${author}\n${body.id}`, seq = state.seen.get(key), localSeq = seq ?? state.entries.length + 1;
      const old = state.entries[localSeq - 1]?.saved, saved = { localSeq, author, id, version, body };
      results.push({ inserted: !seq, localSeq });
      if (old && (old.body || !matches(old, saved, interpret))) continue;
      state.entries[localSeq - 1] = { saved, localSeq };
      state.seen.set(key, localSeq);
      if (!old) inserted.push(state.entries[localSeq - 1]);
      changed = true;
    }
    if (changed) {
      state.head = inserted.findLast(interactionsOf(state).shown)?.localSeq ?? state.head;
      await save(conv, state);
      loaded.set(conv, state);
    }
    return results;
  }

  return {
    /** 入库与 peer 的一条账本记录 `{ author, id, version, body }`：`{ inserted, localSeq }`，重复的不改已有序号；身份对不上或撤回后的空体不收，为 undefined。 */
    ingest: (record, peer) => serial(async () => (await add([record], peer))[0]),

    /** 与 peer 的一批账本记录入库；已入库、只有旧样子的，与账本原件对得上就换成原件。 */
    ingestAll: (records, peer) => serial(() => add(records, peer)),

    /** 本身份存过、有过可显示消息的会话：`[{ conv, peer, head }]`。 */
    conversations: () => serial(async () => {
      const found = [];
      for (const name of await conversationsIn(root)) {
        const saved = await readSaved(root, name);
        const { peer, head } = loaded.get(saved.conv) ?? remember(saved.conv, saved);
        if (head) found.push({ conv: saved.conv, peer, head: String(head) });
      }
      return found;
    }),

    /** `author` 的事件 `eventId` 是否已在会话 `conv` 里存了原件；`eventId` 不是字符串为 false。 */
    hasOriginal: (conv, author, eventId) => serial(async () => {
      const { entries, seen } = await load(conv);
      return typeof eventId === 'string' && Boolean(entries[seen.get(`${author}\n${eventId}`) - 1]?.saved.body);
    }),

    /** 本人的事件 `eventId` 已在会话 `conv` 里就给读出来的 `{ id, cursor }`，不在为 null。 */
    posted: (conv, eventId) => serial(async () => {
      const localSeq = (await load(conv)).seen.get(`${selfRoot}\n${eventId}`);
      return localSeq ? { id: `${selfRoot}/${eventId}`, cursor: String(localSeq) } : null;
    }),

    /** 本人要发的变更或引用 `{ about?, replyTo? }` 核对目标，见 interactions.mjs 的 check。 */
    check: (conv, request) => serial(async () => interactionsOf(await load(conv)).check(selfRoot, request)),

    /** 会话里带附件、没撤回的消息，新的在前：`{ peer, messages: [{ author, machine?, attachments, … }] }`，都是原件此刻的解释。 */
    attached: conv => serial(async () => {
      const state = await load(conv), { recalled } = interactionsOf(state);
      return { peer: state.peer, messages: state.entries.filter(entry => entry.message?.attachments && !recalled(entry.event.id)).map(entry => entry.message).reverse() };
    }),

    /** 会话里已生效的撤回收回了哪些附件，见 interactions.mjs 的 withdrawn。 */
    withdrawn: conv => serial(async () => interactionsOf(await load(conv)).withdrawn(selfRoot)),

    /** 会话的 `status.head`（十进制串），还没有可显示的消息为 null。 */
    head: conv => serial(async () => {
      const { head } = await load(conv);
      return head ? String(head) : null;
    }),

    /** coda/session@1 的 read：`{ messages, cursor, more }`，消息总按 localSeq 升序；`pointer` 见 attachmentParts。 */
    readMessages: (conv, { after, before, limit = 50, accept } = {}, pointer) => serial(async () => {
      if (!isConversationId(conv)) throw invalidInput('会话 ID 不合法');
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalidInput('limit 须为 1 到 100 的整数');
      if (after !== undefined && before !== undefined) throw invalidInput('after 与 before 不能同时带');
      const afterSeq = after === undefined ? undefined : cursorOf('after', after);
      const beforeSeq = before === undefined ? undefined : cursorOf('before', before);
      const state = await load(conv), { entries } = state, found = [], { shown, view } = interactionsOf(state), content = partsOf(accept, pointer);
      const viewed = () => found.map(entry => present(view(entry, content), accept));
      // 跳过不显示的凑满 limit 条或直到尽头；more 只在那一头还有可显示的时为真。
      // 超出字节预算时：after 页裁掉较新的，最新页与 before 页裁掉较旧的，都置 more。
      if (afterSeq !== undefined) {
        let index = afterSeq;
        for (; index < entries.length && found.length < limit; index++) if (shown(entries[index])) found.push(entries[index]);
        const views = viewed(), page = views.slice(0, fitting(views, false));
        return { messages: page, cursor: page.at(-1)?.cursor ?? null, more: page.length < views.length || entries.slice(index).some(shown) };
      }
      let index = (beforeSeq === undefined ? entries.length : Math.min(beforeSeq - 1, entries.length)) - 1;
      for (; index >= 0 && found.length < limit; index--) if (shown(entries[index])) found.unshift(entries[index]);
      const views = viewed(), page = views.slice(views.length - fitting(views, true));
      return { messages: page, cursor: page.at(-1)?.cursor ?? null, more: page.length < views.length || entries.slice(0, index + 1).some(shown) };
    }),
  };
}
