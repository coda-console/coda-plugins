// 无群主群组的资格状态机（纯内存、无 I/O）：逐条验收已验签的原件，维护成员、群名、邻居快照与追加日志。
// 资格只由各作者自己的资格链前缀决定（create/join 入群、leave 退群，都只能本人签），admit 的效力看邀请人签发时的任期，
// 重入邀请须带受邀人最近一次 leave 的哈希（afterLeaveHash），所以在职时预签不出重入邀请；
// 内容事件挂在签发者某一任期（termHash）下，该任期 leave 时封存内容上限（lastEventSeq），超出的拒收，先到的作废不显示。
// 同一批事件不论到达顺序，入账与可见结果都一样；缺前置（上一条资格事件、join 引用的 admit、内容的任期）的先进有界待决池，前置落地后级联重检。
// 加好友的 friend-request/friend-invite 同内容事件一样入账与作废，但只进只读索引 friendEvents，从不进消息（readTexts、localSeq）。
// 引用、提及、撤回、回应写在 text 事件的可选键里（`replyTo`、`mentions`、`about`），状态机照普通 text 入账、转发，怎么合成现在的样子在 interactions.mjs。
// 拉黑不影响验收：只在导出同步页与读消息、加好友事件时按 blocked 过滤 text 与 friend-request/friend-invite。进出状态机的原件都深拷贝，调用方改不动内部已验签的数据。
import { changeOf, cleanAttachments, digestsOf, invalidInput, linksOf } from './envelope.mjs';
import { createInteractions } from './interactions.mjs';
import { fitting } from './store.mjs';
import { GROUP_NEIGHBORS_KIND, MEMBERSHIP_TYPES, deriveGroupId, eventHash, groupEventProblem, neighborsProblem, originalOf, signerOf, termSeqOf } from './group-events.mjs';

export const MAX_PENDING = 512;
const CURSOR = /^[1-9]\d{0,15}$/, NONE = new Set(), MEMBERSHIP = new Set(MEMBERSHIP_TYPES), FRIEND = new Set(['friend-request', 'friend-invite']);
// 导出同步页时，作者或签名机器被拉黑就不转发的事件类型。
const BLOCKABLE = new Set(['text', ...FRIEND]);
const EMPTY = { machine: null, active: false, chain: [], consumed: NONE, term: null, lastLeave: null, terms: new Map() };
const ACCEPT = { status: 'accept' };
const reject = reason => ({ status: 'rejected', reason });

// text 事件翻成 interactions.mjs 的条目内容。带 `about` 的只能是撤回或回应，不准夹带别的；夹带了、写法不对或是别的动作的整条无效，为 null（照样入账、转发，不显示）。
const MIXED = ['parts', 'attachments', 'replyTo', 'mentions'];
const messageIdOf = ({ author, id, body }) => `${author}/${id.slice(body.group.length + 3)}`;
function eventOf(record, attachments) {
  const { author, body } = record, event = { id: messageIdOf(record), author, order: [termSeqOf(record), body.seq], at: body.sentAt, text: body.text };
  if (!Object.hasOwn(body, 'about')) return { ...event, ...linksOf(body), files: digestsOf(attachments) };
  const about = MIXED.some(key => Object.hasOwn(body, key)) ? null : changeOf(body.about);
  return about && about.change !== 'edit' ? { ...event, about } : null;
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
 * - `accepted`：本条入账；`duplicate`：同一原件已入账；`pending`：缺前置，在待决池里（重复送来也是它）；
 * - `conflict`：同一资格链 seq（或同一任期的内容 seq）已有另一条原件，按首见为准拒收；`rejected`：不合规或无资格（带 reason）；
 * - 邻居快照另有 `stale`：不比已有的新。
 * 结果里 `appended` 是这次（含级联）新入账的永久事件 `{ record, hash }` 的拷贝，按入账顺序；`neighbors` 表示邻居快照有变。
 */
export function createGroupState(group) {
  const authors = new Map(), byHash = new Map(), log = [], texts = [], profiles = [], friendEntries = [], pending = new Map(), neighbors = new Map(), conflicts = new Map();
  // calls：各作者的 post 调用（事件里的 `call`）→ 它签出的那条。
  const interactions = createInteractions(), calls = new Map();
  let created = null;
  const member = author => {
    let m = authors.get(author);
    if (!m) authors.set(author, m = { machine: null, active: false, chain: [], consumed: new Set(), term: null, lastLeave: null, terms: new Map() });
    return m;
  };

  function judgeMembership({ record, signer, hash }, m) {
    const { author, body } = record;
    if (body.seq <= m.chain.length) return m.chain[body.seq - 1] === hash ? { status: 'duplicate' } : { status: 'conflict', reason: '同一 seq 已有另一条资格事件' };
    if (body.seq > m.chain.length + 1) return { status: 'pending' };
    if (body.seq > 1 && body.prevHash !== m.chain.at(-1)) return reject('prevHash 与上一条资格事件不符');
    if (m.machine !== null && signer !== m.machine) return reject('签名机器与入群时锁定的不同');
    switch (body.type) {
      case 'create': return deriveGroupId(author, signer, body.nonce) === group ? ACCEPT : reject('群 ID 与创建者、机器、nonce 不符');
      case 'join': {
        if (m.active) return reject('已是活跃成员');
        const admit = byHash.get(body.admitHash);
        if (!admit) return { status: 'pending' };
        const invite = admit.record.body;
        if (invite.type !== 'admit' || invite.invitee !== author || invite.inviteeMachine !== signer) return reject('邀请不是发给这位作者与这台机器的');
        if (invite.afterLeaveHash !== m.lastLeave) return reject('邀请的 afterLeaveHash 与受邀人最近一次退群不符');
        return m.consumed.has(body.admitHash) ? reject('这条邀请已用过') : ACCEPT;
      }
      default: return m.active ? ACCEPT : reject('签发时不是活跃成员');
    }
  }

  function judgeContent({ record, signer, hash }, m) {
    const { body } = record;
    if (!byHash.has(body.termHash)) return { status: 'pending' };
    const term = m.terms.get(body.termHash);
    if (!term || term.seq !== termSeqOf(record)) return reject('termHash 不是签发者本人的入群事件，或与记录 ID 不符');
    const known = term.contents.get(body.seq);
    if (known) return known.hash === hash ? { status: 'duplicate' } : { status: 'conflict', reason: '同一任期同一 seq 已有另一条内容事件' };
    if (signer !== m.machine) return reject('签名机器与入群时锁定的不同');
    return term.cap !== null && body.seq > term.cap ? reject('超出该任期退群时封存的内容上限') : ACCEPT;
  }

  // 单条永久事件此刻的判定：{ status: 'accept' | 'pending' | 'duplicate' | 'conflict' | 'rejected', reason? }。
  const judge = item => (MEMBERSHIP.has(item.record.body.type) ? judgeMembership : judgeContent)(item, authors.get(item.record.author) ?? EMPTY);

  function enter(m, hash, seq) {
    m.active = true;
    m.term = hash;
    m.terms.set(hash, { seq, cap: null, contents: new Map() });
  }

  function apply({ record, signer, hash }) {
    const { author, body } = record, m = member(author), entry = { record, hash, logSeq: log.length + 1, void: false };
    byHash.set(hash, entry);
    log.push(entry);
    if (MEMBERSHIP.has(body.type)) m.chain.push(hash);
    switch (body.type) {
      case 'create': created = entry; m.machine = signer; enter(m, hash, body.seq); break;
      case 'join': m.machine ??= signer; m.consumed.add(body.admitHash); enter(m, hash, body.seq); break;
      case 'leave': {
        const term = m.terms.get(m.term);
        term.cap = body.lastEventSeq;
        for (const [seq, content] of term.contents) if (seq > term.cap) content.void = true;
        m.active = false;
        m.term = null;
        m.lastLeave = hash;
        return neighbors.delete(author);
      }
      case 'text': case 'profile': case 'friend-request': case 'friend-invite':
        m.terms.get(body.termHash).contents.set(body.seq, entry);
        if (body.type === 'profile') profiles.push(entry);
        else if (FRIEND.has(body.type)) friendEntries.push(entry);
        else {
          texts.push(entry);
          entry.localSeq = texts.length;
          entry.attachments = Object.hasOwn(body, 'about') ? [] : cleanAttachments(body.attachments);
          entry.event = eventOf(record, entry.attachments);
          interactions.add(entry);
          if (typeof body.call === 'string') calls.set(`${author}\n${body.call}`, entry);
        }
        break;
    }
    return false;
  }

  const noteConflict = item => conflicts.set(item.hash, { author: item.record.author, id: item.record.id, hash: item.hash });

  // 前置落地后反复扫待决池，直到再没有能入账的；判定已定（拒收、冲突、重复）的移出池子。
  function drain(appended) {
    let changed = false, progress = true;
    while (progress) {
      progress = false;
      for (const [hash, item] of pending) {
        const verdict = judge(item);
        if (verdict.status === 'pending') continue;
        pending.delete(hash);
        if (verdict.status === 'conflict') noteConflict(item);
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
    const m = authors.get(record.author);
    if (!m?.active) return reject('不是活跃成员');
    if (signer !== m.machine) return reject('签名机器与入群时锁定的不同');
    if (record.body.termHash !== m.term) return reject('快照不属于签发者当前的任期');
    const known = neighbors.get(record.author);
    if (known && known.body.seq >= record.body.seq) return { status: 'stale' };
    neighbors.set(record.author, record);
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
      if (verdict.status === 'conflict') noteConflict(item);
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

    /**
     * 当前群名与它的 revision：未作废的 profile 里 revision 最高者，同 revision 取 eventHash 字典序最大者；没有用 create 的（revision 0）；
     * 还没收到 create 为 null。
     */
    profile() {
      if (!created) return null;
      let best = { revision: 0, hash: created.hash, title: created.record.body.title };
      for (const entry of profiles) {
        const { revision, title } = entry.record.body;
        if (!entry.void && (revision > best.revision || (revision === best.revision && entry.hash > best.hash))) best = { revision, hash: entry.hash, title };
      }
      return { title: best.title, revision: best.revision };
    },
    title() { return this.profile()?.title ?? null; },
    /** 当前活跃成员：`[{ author, machine }]`。 */
    members: () => [...authors].filter(([, m]) => m.active).map(([author, m]) => ({ author, machine: m.machine })),
    isActive: author => authors.get(author)?.active === true,
    /** 作者资格链的最后一条：`{ seq, hash }`，没有为 null。 */
    tip(author) {
      const chain = authors.get(author)?.chain ?? [];
      return chain.length ? { seq: chain.length, hash: chain.at(-1) } : null;
    },
    /** 作者当前任期：`{ hash, seq, contentSeq }`（入群事件的哈希与资格链 seq、本任期已入账的最大内容 seq），不是活跃成员为 null。 */
    term(author) {
      const m = authors.get(author);
      if (!m?.active) return null;
      const term = m.terms.get(m.term);
      return { hash: m.term, seq: term.seq, contentSeq: Math.max(0, ...term.contents.keys()) };
    },
    /** 各活跃成员当前任期的最新邻居快照原件（拷贝）：`{ [author]: record }`。 */
    neighbors: () => structuredClone(Object.fromEntries(neighbors)),
    /** 活跃成员当前任期邻居快照里的收件公钥，没有为 null。 */
    inboxPublicKey: author => neighbors.get(author)?.body.inboxPublicKey ?? null,
    /** 活跃成员当前任期邻居快照里的 Coda 机器 ID（快照已按作者、锁定的机器钥匙与当前任期验收），没有为 null。 */
    machineId: author => neighbors.get(author)?.body.machineId ?? null,
    conflicts: () => [...conflicts.values()].map(one => ({ ...one })),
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
     * coda/session@1 read 的消息页：`{ messages, cursor, more }`，按 localSeq 升序，各条是 interactions.mjs 的 view（没按读的一方收尾）。`blocked` 里作者或签名机器的消息与作废的不出，
     * 跳过连续空洞凑满 `limit` 条或直到真正尽头；`more` 只在那一头还有可见消息（或因字节预算裁掉了）时为真。
     */
    readTexts({ after, before, limit = 50, blocked = NONE, accept } = {}) {
      limitOf(limit);
      if (after !== undefined && before !== undefined) throw invalidInput('after 与 before 不能同时带');
      const { shown, view: project } = reading(blocked);
      // 读的一方要引用片段、或消息带附件（附言在里面），才带上签名原件里的 parts（未经校验，由读的一层清洗）；附件描述已逐项校验。
      const view = entry => project(entry, ({ attachments, record: { body } }) => ({ ...((accept?.includes('reference') || attachments.length) && body.parts ? { parts: body.parts } : {}),
        ...(attachments.length ? { attachments } : {}) }));
      const found = [];
      if (after !== undefined) {
        let index = cursorOf('after', after);
        for (; index < texts.length && found.length < limit; index++) if (shown(texts[index])) found.push(view(texts[index]));
        const page = found.slice(0, fitting(found, false));
        return { messages: page, cursor: page.at(-1)?.cursor ?? null, more: page.length < found.length || texts.slice(index).some(shown) };
      }
      let index = (before === undefined ? texts.length : Math.min(cursorOf('before', before) - 1, texts.length)) - 1;
      for (; index >= 0 && found.length < limit; index--) if (shown(texts[index])) found.unshift(view(texts[index]));
      const page = found.slice(found.length - fitting(found, true));
      return { messages: page, cursor: page.at(-1)?.cursor ?? null, more: page.length < found.length || texts.slice(0, index + 1).some(shown) };
    },

    /** 带附件、没撤回的消息，新的在前：`[{ id, author, attachments }]`；`blocked` 里作者或签名机器的与作废的不出。 */
    attached({ blocked = NONE } = {}) {
      const { recalled } = reading(blocked);
      return texts.filter(entry => entry.attachments.length && visible(entry, blocked) && !recalled(entry.event.id))
        .map(({ event: { id, author }, attachments }) => ({ id, author, attachments })).reverse();
    },

    /** 已生效的撤回收回了哪些附件，见 interactions.mjs 的 withdrawn；拉黑只影响读，不影响撤回。 */
    withdrawn: self => interactions.under(entry => !entry.void).withdrawn(self),

    /** 已入账的 text 事件的 localSeq（即读消息用的游标），不是 text 或没入账为 null。 */
    localSeqOf: hash => byHash.get(hash)?.localSeq ?? null,

    /** 已入账的 text 事件此刻会不会给出来（不是 text 或没入账为假）。 */
    shows: (hash, { blocked = NONE } = {}) => { const entry = byHash.get(hash); return Boolean(entry?.localSeq) && reading(blocked).shown(entry); },

    /** `author` 的 post 调用 `call` 已签出入账的那条消息 `{ id, cursor }`，没有为 null。 */
    posted(author, call) {
      const entry = calls.get(`${author}\n${call}`);
      return entry ? { id: messageIdOf(entry.record), cursor: String(entry.localSeq) } : null;
    },

    /** `author` 要发的变更或引用 `{ about?, replyTo? }` 核对目标，见 interactions.mjs 的 check。 */
    check: (author, request, { blocked = NONE } = {}) => reading(blocked).check(author, request),

    /** 已入账、未作废、作者与签名机器都不在 `blocked` 里的 friend-request 与 friend-invite（拷贝）：`[{ record, hash }]`，按入账顺序。 */
    friendEvents: ({ blocked = NONE } = {}) => friendEntries.filter(entry => visible(entry, blocked)).map(entry => ({ record: structuredClone(entry.record), hash: entry.hash })),

    /** 已入账的 text 条数（含被拉黑隐藏的）。 */
    textCount: () => texts.length,
  };
}
