// 无群主群组的资格状态机（纯内存、无 I/O、不看时钟）：逐条验收已验签的原件，维护成员、群名、邻居快照与追加日志。
// 成员按个人身份算，机器只是替他签字的笔：宿主验签已确认签名机器持本人证书，这里不再区分是哪台签的。
// - 一期群籍由 create，或一封邀请（admit）开出：本人任一台机器签 join 引用它，几台同时签也是同一期，一封邀请只开一期；
// - leave 引用本人那次入群，结束整一期，签名时间晚于它的内容作废；几条 leave 取最早的。退了再进要新邀请；
// - admit 有效只要求邀请人有过有效入群（签发时须在籍由引擎把关），不看收到时他还在不在籍：判断只依赖「有哪些事件」，不依赖到达顺序，
//   所以各台最终得出同一份名单。代价是退群的人用改过的客户端仍签得出有效邀请。
// 缺前置（所引用的 admit 或入群事件、邀请人的入群）的先进有界待决池，前置落地后级联重检。
// 加好友的 friend-request/friend-invite 同内容事件一样入账与作废，但只进只读索引 friendEvents，从不进消息（readTexts）。
// 引用、提及、撤回、回应写在 text 事件的可选键里（`replyTo`、`mentions`、`about`），状态机照普通 text 入账、转发，怎么合成现在的样子在 interactions.mjs。
// 拉黑不影响验收：只在导出同步页与读消息、加好友事件时按 blocked 过滤 text 与 friend-request/friend-invite。进出状态机的原件都深拷贝，调用方改不动内部已验签的数据。
import { changeOf, cleanAttachments, digestsOf, linksOf } from './envelope.mjs';
import { invalidInput } from './errors.mjs';
import { createInteractions } from './interactions.mjs';
import { fitting } from './page-size.mjs';
import { GROUP_NEIGHBORS_KIND, compareOrder, deriveGroupId, eventHash, groupEventProblem, neighborsProblem, nodeKey, originalOf, signerOf } from './group-events.mjs';

export const MAX_PENDING = 512, MAX_NODES = 16;
export const messageCursor = (version, hash) => `${version}/${hash}`;
const MESSAGE_CURSOR = /^\d{1,16}\/[0-9a-f]{64}$/;
const CURSOR = /^[1-9]\d{0,15}$/, NONE = new Set(), FRIEND = new Set(['friend-request', 'friend-invite']);
// 导出同步页时，作者或签名机器被拉黑就不转发的事件类型。
const BLOCKABLE = new Set(['text', ...FRIEND]);
const ACCEPT = { status: 'accept' }, PENDING = { status: 'pending' };
const reject = reason => ({ status: 'rejected', reason });

// text 事件翻成 interactions.mjs 的条目内容。带 `about` 的只能是撤回或回应，不准夹带别的；夹带了、写法不对或是别的动作的整条无效，为 null（照样入账、转发，不显示）。
const MIXED = ['parts', 'attachments', 'replyTo', 'mentions'];
function eventOf({ author, version, body }, hash, attachments) {
  const event = { id: `${author}/${hash}`, author, order: [version, hash], at: version, text: body.text };
  if (!Object.hasOwn(body, 'about')) return { ...event, ...linksOf(body), files: digestsOf(attachments) };
  const about = MIXED.some(key => Object.hasOwn(body, key)) ? null : changeOf(body.about);
  return about && { ...event, about };
}

function cursorOf(name, value) {
  if (typeof value !== 'string' || !CURSOR.test(value)) throw invalidInput(`${name} 游标不合法`);
  return Number(value);
}
function limitOf(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalidInput('limit 须为 1 到 100 的整数');
}

/**
 * 群 `group` 的状态机。`accept(record, signer)` 的 status：
 * - `accepted`：本条入账；`duplicate`：同一事件已入账；`pending`：缺前置，在待决池里（重复送来也是它）；`rejected`：不合规或无资格（带 reason）；
 * - 邻居快照另有 `stale`：不比已有的新。
 * 结果里 `appended` 是这次（含级联）新入账的永久事件 `{ record, hash }` 的拷贝，按入账顺序；`neighbors` 表示邻居快照有变。
 */
export function createGroupState(group) {
  // people：作者 → 各期群籍 Map<期的键, { hash（本机最早入账的那条入群）, closedAt, contents }>；期的键是所引用的 admit，建群的是 'create'。
  // entries：入群事件哈希 → { author, term }；consumed：已被 join 用过的 admit；admits：还没因受邀人退群作废的 admit，按入账顺序。
  const people = new Map(), entries = new Map(), consumed = new Set(), byHash = new Map(), log = [], texts = [], profiles = [], friendEntries = [], pending = new Map();
  // neighbors：节点键 → 它的快照原件；calls：各作者的 post 调用（事件里的 `call`）→ 它签出的那条；speakers：签过 text 的人。
  const neighbors = new Map(), interactions = createInteractions(), calls = new Map(), speakers = new Set();
  let created = null, admits = [];

  const termsOf = author => [...people.get(author)?.values() ?? []], openTerm = author => termsOf(author).find(term => term.closedAt === null);
  const orderOf = entry => [entry.record.version, entry.hash];
  const leftAt = author => Math.max(0, ...termsOf(author).map(term => term.closedAt ?? 0));

  // 同步日志只追加。消息索引按签名顺序插入，翻页只需排序键，锚点不可见或不在本机也能定位。
  function boundary(order, after = false) {
    let lo = 0, hi = texts.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2), diff = compareOrder(orderOf(texts[mid]), order);
      if (diff < 0 || (after && diff === 0)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  function position(name, cursor) {
    if (typeof cursor !== 'string' || !MESSAGE_CURSOR.test(cursor)) throw invalidInput(`${name} 游标不合法`);
    const [version, hash] = cursor.split('/');
    return boundary([Number(version), hash], name === 'after');
  }

  // 单条永久事件此刻的判定：{ status: 'accept' | 'pending' | 'duplicate' | 'rejected', reason? }。
  function judge({ record: { author, version, body }, signer, hash }) {
    if (byHash.has(hash)) return { status: 'duplicate' };
    switch (body.type) {
      case 'create': return deriveGroupId(author, signer, body.nonce) === group ? ACCEPT : reject('群 ID 与创建者、机器、nonce 不符');
      case 'admit': return people.has(author) ? ACCEPT : PENDING;
      case 'join': {
        const admit = byHash.get(body.admitHash)?.record;
        if (!admit) return PENDING;
        return admit.body.type === 'admit' && admit.body.invitee === author ? ACCEPT : reject('邀请不是发给这位作者的');
      }
      default: {
        const ref = body.type === 'leave' ? body.entryHash : body.termHash, entry = entries.get(ref);
        if (!entry) return byHash.has(ref) ? reject('引用的不是入群事件') : PENDING;
        if (entry.author !== author) return reject('引用的不是签发者本人的入群事件');
        return body.type !== 'leave' && entry.term.closedAt !== null && version > entry.term.closedAt ? reject('签于退群之后') : ACCEPT;
      }
    }
  }

  function enter(author, key, hash) {
    if (!people.has(author)) people.set(author, new Map());
    const terms = people.get(author);
    if (!terms.has(key)) terms.set(key, { hash, closedAt: null, contents: [] });
    entries.set(hash, { author, term: terms.get(key) });
  }

  // 入账一条；返回邻居快照有没有因此变。
  function apply({ record, hash }) {
    const { author, version, body } = record, entry = { record, hash, logSeq: log.length + 1, void: false };
    byHash.set(hash, entry);
    log.push(entry);
    switch (body.type) {
      case 'create':
        if (!created || compareOrder(orderOf(entry), orderOf(created)) < 0) created = entry;
        enter(author, 'create', hash);
        return false;
      case 'join': consumed.add(body.admitHash); enter(author, body.admitHash, hash); return false;
      case 'admit': admits.push(entry); return false;
      case 'leave': {
        const { term } = entries.get(body.entryHash);
        // 这一期头一条 leave 入账，之前给他的邀请都作废；同一期再来的 leave 不影响之后新签的。
        if (term.closedAt === null) admits = admits.filter(one => one.record.body.invitee !== author);
        term.closedAt = Math.min(term.closedAt ?? Infinity, version);
        for (const content of term.contents) if (content.record.version > term.closedAt) content.void = true;
        let changed = false;
        for (const [key, snapshot] of neighbors) if (snapshot.author === author && entries.get(snapshot.body.termHash).term.closedAt !== null) changed = neighbors.delete(key);
        return changed;
      }
      default:
        entries.get(body.termHash).term.contents.push(entry);
        if (body.type === 'profile') profiles.push(entry);
        else if (FRIEND.has(body.type)) friendEntries.push(entry);
        else {
          entry.cursor = messageCursor(version, hash);
          texts.splice(boundary(orderOf(entry)), 0, entry);
          entry.attachments = Object.hasOwn(body, 'about') ? [] : cleanAttachments(body.attachments);
          entry.event = eventOf(record, hash, entry.attachments);
          interactions.add(entry);
          speakers.add(author);
          if (typeof body.call === 'string') calls.set(`${author}\n${body.call}`, entry);
        }
        return false;
    }
  }

  // 前置落地后反复扫待决池，直到再没有能入账的；同一趟按签名时间先后，判定已定（拒收、重复）的移出池子。
  function drain(appended) {
    let changed = false, progress = pending.size > 0;
    while (progress) {
      progress = false;
      for (const [hash, item] of [...pending].sort(([a, x], [b, y]) => compareOrder([x.record.version, a], [y.record.version, b]))) {
        const verdict = judge(item);
        if (verdict.status === 'pending') continue;
        pending.delete(hash);
        if (verdict.status !== 'accept') continue;
        changed = apply(item) || changed;
        appended.push(item);
        progress = true;
      }
    }
    return changed;
  }

  function acceptNeighbors(record, signer) {
    const problem = neighborsProblem(record, group);
    if (problem) return reject(problem);
    const entry = entries.get(record.body.termHash);
    if (entry?.author !== record.author || entry.term.closedAt !== null) return reject('快照不属于签发者在籍的一期');
    const key = nodeKey({ author: record.author, machine: signer }), known = neighbors.get(key), order = one => [one.version, eventHash(one)];
    if (known && compareOrder(order(known), order(record)) >= 0) return { status: 'stale' };
    neighbors.set(key, record);
    // 一个人至多留 MAX_NODES 台，挤掉最久没更新的。
    const own = [...neighbors].filter(([, one]) => one.author === record.author);
    if (own.length > MAX_NODES) neighbors.delete(own.reduce((a, b) => (compareOrder(order(a[1]), order(b[1])) < 0 ? a : b))[0]);
    return { status: 'accepted', neighbors: true };
  }

  // 拉黑按作者与实际签名的机器钥匙两头认。
  const blockedBy = (record, blocked) => blocked.has(record.author) || blocked.has(signerOf(record));
  const visible = (entry, blocked) => !entry.void && !blockedBy(entry.record, blocked);
  const reading = blocked => interactions.under(entry => visible(entry, blocked));

  return {
    group,

    /** 验收一条已验签的原件；`signer` 是验签得到的签名者，须与 `signerOf(record)` 一致。原件深拷贝后才入状态。 */
    accept(input, signer) {
      const none = { appended: [], neighbors: false };
      if (signer === undefined || signer !== signerOf(input)) return { ...reject('签名者与记录不符'), ...none };
      const record = structuredClone(originalOf(input));
      if (record.kind === GROUP_NEIGHBORS_KIND) return { ...none, ...acceptNeighbors(record, signer) };
      const problem = groupEventProblem(record, group);
      if (problem) return { ...reject(problem), ...none };
      const item = { record, signer, hash: eventHash(record) };
      if (pending.has(item.hash)) return { status: 'pending', ...none };
      const verdict = judge(item);
      if (verdict.status === 'pending') {
        pending.set(item.hash, item);
        if (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
        return { status: 'pending', ...none };
      }
      if (verdict.status !== 'accept') return { ...verdict, ...none };
      const appended = [item], changed = apply(item);
      const neighborsChanged = drain(appended) || changed;
      return { status: 'accepted', appended: appended.map(one => ({ record: structuredClone(one.record), hash: one.hash })), neighbors: neighborsChanged };
    },

    /** 当前群名：没作废的 profile 里签名时间最新者（同时间按哈希），没有就用 create 的；都没写，或还没收到 create，为 null。 */
    title() {
      const best = profiles.filter(entry => !entry.void).reduce((a, b) => (a && compareOrder(orderOf(a), orderOf(b)) > 0 ? a : b), null);
      return (best ?? created)?.record.body.title ?? null;
    },
    /** 当前在籍的人：`[{ author }]`。 */
    members: () => [...people.keys()].filter(openTerm).map(author => ({ author })),
    isActive: author => Boolean(openTerm(author)),
    /** 本机见过这个人的有效入群（现在不一定在籍）。 */
    entered: author => people.has(author),
    /** 这个人最近一次退群的签名时间，从没退过为 0；收到的邀请须签在它之后才有效。 */
    leftAt,
    /** 这个人此刻在籍的一期 `{ hash }`：本机最早入账的那条入群事件（重启不变），不在籍为 null。 */
    term(author) {
      const term = openTerm(author);
      return term ? { hash: term.hash } : null;
    },
    /** 这个人此刻开着的各期的入群事件哈希（同时用了两封邀请才会多于一个），退群时逐个结束。 */
    openEntries: author => termsOf(author).filter(term => term.closedAt === null).map(term => term.hash),
    /** 这封邀请已被用过。 */
    consumed: hash => consumed.has(hash),
    /** `self`（任一台机器）邀请了、还没入群的人 `[{ author, hash }]`：对方不在籍，那封 admit 在他最近一次退群之后入账；一人只取最新一封。 */
    invited(self) {
      const latest = new Map();
      for (const entry of admits) {
        const { author, body: { invitee } } = entry.record, known = latest.get(invitee);
        if (author === self && !openTerm(invitee) && (!known || compareOrder(orderOf(known), orderOf(entry)) < 0)) latest.set(invitee, entry);
      }
      return [...latest].map(([author, { hash }]) => ({ author, hash }));
    },
    has: hash => byHash.has(hash),
    /** 在籍的人各台机器最新的邻居快照原件（拷贝）。 */
    neighbors: () => structuredClone([...neighbors.values()]),
    pendingCount: () => pending.size,
    /** 已入账的永久事件条数（即最新 logSeq）。 */
    size: () => log.length,

    /**
     * 对外同步页：logSeq 在 `after` 之后的原件（拷贝），按入账顺序，至多 `limit` 条；`blocked` 里作者或签名机器的 text、friend-request、friend-invite 与作废的内容跳过不出，
     * 资格事件照常给。`nextCursor` 是扫过的最后一条的 logSeq（含跳过的），`more` 表示其后还有要给的。
     */
    exportEvents({ after, limit = 50, blocked = NONE } = {}) {
      limitOf(limit);
      let index = after === undefined ? 0 : cursorOf('after', after);
      const events = [], skip = entry => entry.void || (BLOCKABLE.has(entry.record.body.type) && blockedBy(entry.record, blocked));
      for (; index < log.length && events.length < limit; index++) if (!skip(log[index])) events.push(structuredClone(log[index].record));
      while (index < log.length && skip(log[index])) index++;
      return { events, nextCursor: index ? String(index) : null, more: index < log.length };
    },

    /**
     * coda/session@1 read 的消息页：`{ messages, cursor, more }`，按 (version, hash) 升序，各条是 interactions.mjs 的 view（没按读的一方收尾）。`blocked` 里作者或签名机器的消息与作废的不出，
     * 跳过连续空洞凑满 `limit` 条或直到真正尽头；`more` 只在那一头还有可见消息（或因字节预算裁掉了）时为真。
     */
    readTexts({ after, before, limit = 50, blocked = NONE, accept } = {}) {
      limitOf(limit);
      if (after !== undefined && before !== undefined) throw invalidInput('after 与 before 不能同时带');
      const { shown, view: project } = reading(blocked);
      // 读的一方要引用片段、或消息带附件（附言在里面），才带上签名原件里的 parts（未经校验，由读的一层清洗）；附件描述已逐项校验。
      const view = entry => project(entry, ({ attachments, record: { body } }) => ({
        ...((accept?.includes('reference') || attachments.length) && body.parts ? { parts: body.parts } : {}),
        ...(attachments.length ? { attachments } : {}),
      }));
      const found = [];
      if (after !== undefined) {
        let index = position('after', after);
        for (; index < texts.length && found.length < limit; index++) if (shown(texts[index])) found.push(view(texts[index]));
        const page = found.slice(0, fitting(found, false));
        return { messages: page, cursor: page.at(-1)?.cursor ?? null, more: page.length < found.length || texts.slice(index).some(shown) };
      }
      let index = (before === undefined ? texts.length : position('before', before)) - 1;
      for (; index >= 0 && found.length < limit; index--) if (shown(texts[index])) found.unshift(view(texts[index]));
      const page = found.slice(found.length - fitting(found, true));
      return { messages: page, cursor: page.at(-1)?.cursor ?? null, more: page.length < found.length || texts.slice(0, index + 1).some(shown) };
    },

    /** 带附件、没撤回的消息，新的在前：`[{ id, author, machine, attachments }]`，machine 是签发它的机器；`blocked` 里作者或签名机器的与作废的不出。 */
    attached({ blocked = NONE } = {}) {
      const { recalled } = reading(blocked);
      return texts.filter(entry => entry.attachments.length && visible(entry, blocked) && !recalled(entry.event.id))
        .map(({ event: { id, author }, record, attachments }) => ({ id, author, machine: signerOf(record), attachments })).reverse();
    },

    /** 看得见、没撤回的普通消息，新的在前：`[{ id, author, at, text, parts, attachments }]`，parts 未经校验；`blocked` 同上。 */
    current({ blocked = NONE } = {}) {
      const { recalled } = reading(blocked);
      return texts.filter(entry => entry.event && !entry.event.about && visible(entry, blocked) && !recalled(entry.event.id))
        .map(({ event: { id, author, at, text }, record: { body: { parts } }, attachments }) => ({ id, author, at, text, parts, attachments })).reverse();
    },

    /** 已生效的撤回收回了哪些附件，见 interactions.mjs 的 withdrawn；拉黑只影响读，不影响撤回。 */
    withdrawn: self => interactions.under(entry => !entry.void).withdrawn(self),

    head: ({ blocked = NONE } = {}) => texts.findLast(reading(blocked).shown)?.cursor ?? null,

    /** `author` 的 post 调用 `call` 已签出入账的那条消息 `{ id, cursor }`，没有为 null。 */
    posted(author, call) {
      const entry = calls.get(`${author}\n${call}`);
      return entry ? { id: `${author}/${entry.hash}`, cursor: entry.cursor } : null;
    },

    /** `author` 要发的变更或引用 `{ about?, replyTo? }` 核对目标，见 interactions.mjs 的 check。 */
    check: (author, request, { blocked = NONE } = {}) => reading(blocked).check(author, request),

    /** 已入账、未作废、作者与签名机器都不在 `blocked` 里的 friend-request 与 friend-invite（拷贝）：`[{ record, hash }]`，按入账顺序。 */
    friendEvents: ({ blocked = NONE } = {}) => friendEntries.filter(entry => visible(entry, blocked)).map(entry => ({ record: structuredClone(entry.record), hash: entry.hash })),

    /** 已入账的 text 条数（含被拉黑隐藏的）。 */
    textCount: () => texts.length,
    /** 签过 text 的人（含已退群、被拉黑的）：个人公钥。 */
    speakers: () => [...speakers],
  };
}
