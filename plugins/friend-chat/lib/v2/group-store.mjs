// 群组的追加式持久化：`<stateDir>/roots/<rootHash>/groups-v2/<groupHash>/`（目录 0700、文件 0600）。旁边的 `groups/` 是 0.11.0 及更早的旧群，不读也不删。
// 每台机器各存一份、各自重放；本人各台之间怎么补齐见 group-carry.mjs。
// - events.ndjson：每条已验收的永久原件一行，只追加不重写；重启按行重放进状态机，localSeq 与 logSeq 随之确定性恢复。
//   末尾没写完的半截行（无换行，或最后一行解析不了）按它在原始字节里的起点截掉，前面的历史不动；
//   与前面已入账的是同一原件的行跳过、留在文件里（换版本时新旧两个进程同时活着，会把同一条各写一遍）；
//   其余每条完整行都必须直接入账，否则报带行号的损坏错误，不静默丢历史。
// - state.json：临时文件 + rename 原子替换的易变状态 `{ v: 2, group, root, neighbors, held, peerCursors, pendingInvites, pendingLeavePeers, headSeq }`。
//   held 是签名时间超前本机时钟 HOLD_MS 以上、已验签的事件：到点才入账（releaseHeld），不入账就不显示、不转发，但也不拒收；
//   每人至多 HELD_EACH 条、每群至多 HELD_MAX 条，超出的先丢最超前的。
// 每个群一条串行队列；一批的事件合成一块追加，追加或随后写 state.json 任一步失败，都把 events.ndjson 截回这批之前的长度、
// 丢掉该群的内存状态（下次访问从磁盘重建），调用报错就一定没留下这批的任何事件。待决池只在内存，重启后靠重新同步补回。
// 加好友的私密状态另存 `<stateDir>/roots/<rootHash>/friend-add-secrets.json`（0600，临时文件 + chmod + rename 原子替换，不进事件日志与 state.json）：
// `{ v: 1, inboxKey, outgoingRequests, incomingRequests }`，inboxKey 是本机持群后端的长期 X25519 收件密钥对，两类申请按 requestId 存；
// 本机发出的申请带一次性收件私钥 recipientPrivateKey，申请结案、取消、忽略或过期时由 closeOutgoingRequest 立即删掉并落盘。
import { createHash } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, readdir, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isAuthor } from '@coda-console/protocol/accord';
import { invalidInput } from '../envelope.mjs';
import { GROUP_NEIGHBORS_KIND, MEMBERSHIP_TYPES, compareOrder, eventHash, groupEventProblem, isGroupId, qualification, signerOf } from './group-events.mjs';
import { generateX25519KeyPair } from '../group-seal.mjs';
import { createGroupState } from './group-state.mjs';

export const HOLD_MS = 300_000, HELD_EACH = 20, HELD_MAX = 200;
const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 24);
const EVENTS = 'events.ndjson', STATE = 'state.json', SECRETS = 'friend-add-secrets.json', NONE = new Set(), MEMBERSHIP = new Set(MEMBERSHIP_TYPES);

const corrupt = (line, reason) => new Error(`events.ndjson 第 ${line} 行损坏：${reason}`);
const readOrNull = async path => {
  try { return await readFile(path); } catch (e) { if (e?.code === 'ENOENT') return null; throw e; }
};

/** 本机 selfRoot 在 stateDir 下的群组存储。同一群的操作按调用顺序串行，加好友的私密状态另一条串行。`now` 给私密状态的时间戳，测试注入。 */
export function createGroupStore(stateDir, selfRoot, { now = Date.now } = {}) {
  if (!isAuthor(selfRoot)) throw new TypeError('selfRoot 不是合法的 Accord 公钥');
  const rootDir = join(stateDir, 'roots', digest(selfRoot)), base = join(rootDir, 'groups-v2');
  const loaded = new Map(), queues = new Map();
  let counter = 0, secrets = null, secretQueue = Promise.resolve();
  const dirOf = group => join(base, digest(group));

  function serial(group, run) {
    if (!isGroupId(group)) return Promise.reject(invalidInput('群 ID 不合法'));
    const result = (queues.get(group) ?? Promise.resolve()).then(async () => run(await load(group)));
    queues.set(group, result.catch(() => {}));
    return result;
  }

  async function load(group) {
    if (loaded.has(group)) return loaded.get(group);
    const dir = dirOf(group), path = join(dir, EVENTS), state = createGroupState(group), bytes = await readOrNull(path);
    let size = 0;
    for (let line = 1; bytes && size < bytes.length; line++) {
      const end = bytes.indexOf(0x0a, size);
      if (end < 0) break;
      let record;
      try { record = JSON.parse(bytes.subarray(size, end).toString('utf8')); } catch {
        if (end + 1 < bytes.length) throw corrupt(line, '不是合法 JSON');
        break;
      }
      const { status, reason } = state.accept(record, signerOf(record));
      if (status !== 'accepted' && status !== 'duplicate') throw corrupt(line, reason ?? status);
      size = end + 1;
    }
    if (bytes && size < bytes.length) await truncate(path, size);
    const saved = JSON.parse((await readOrNull(join(dir, STATE))) ?? 'null');
    for (const record of saved?.neighbors ?? []) state.accept(record, signerOf(record));
    const entry = { state, size, held: saved?.held ?? [], peerCursors: saved?.peerCursors ?? {}, pendingInvites: saved?.pendingInvites ?? {}, pendingLeavePeers: saved?.pendingLeavePeers ?? [], headSeq: saved?.headSeq ?? 0 };
    loaded.set(group, entry);
    return entry;
  }

  async function saveState(group, entry) {
    const target = join(dirOf(group), STATE), temporary = `${target}.${process.pid}.${++counter}.tmp`;
    const content = { v: 2, group, root: selfRoot, neighbors: entry.state.neighbors(), held: entry.held, peerCursors: entry.peerCursors, pendingInvites: entry.pendingInvites, pendingLeavePeers: entry.pendingLeavePeers, headSeq: entry.headSeq };
    try {
      await writeFile(temporary, `${JSON.stringify(content)}\n`, { mode: 0o600 });
      await rename(temporary, target);
    } catch (e) { await rm(temporary, { force: true }).catch(() => {}); throw e; }
  }

  // 改动内存后落盘；任何一步失败都把日志截回这批之前、丢掉该群的内存状态再抛出。
  async function persist(group, entry, appended, stateChanged) {
    if (!appended.length && !stateChanged) return;
    const path = join(dirOf(group), EVENTS), before = entry.size;
    try {
      await mkdir(dirOf(group), { recursive: true, mode: 0o700 });
      if (appended.length) {
        const batch = Buffer.from(appended.map(one => `${JSON.stringify(one.record)}\n`).join(''));
        await appendFile(path, batch, { mode: 0o600 });
        entry.size += batch.length;
      }
      if (stateChanged) await saveState(group, entry);
    } catch (e) {
      loaded.delete(group);
      // 截回失败（如日志还不存在）也照样抛原来的错。
      if (appended.length) await truncate(path, before).catch(() => {});
      throw e;
    }
  }

  // 太早的先扣下；给各条的结果，null 是不用扣、照常验收的。
  function hold(group, entry, items) {
    const limit = now() + HOLD_MS, results = [];
    for (const { record, signer } of items) {
      if (!(record?.version > limit)) { results.push(null); continue; }
      // 邻居快照会反复送来，不用存。
      if (record.kind === GROUP_NEIGHBORS_KIND) { results.push({ status: 'stale' }); continue; }
      const problem = signer !== signerOf(record) ? '签名者与记录不符' : groupEventProblem(record, group);
      if (problem) { results.push({ status: 'rejected', reason: problem }); continue; }
      results.push({ status: 'held' });
      if (!entry.held.some(one => one.id === record.id)) entry.held.push(structuredClone(record));
    }
    const seen = new Map();
    entry.held = entry.held.sort((a, b) => compareOrder([a.version, a.id], [b.version, b.id]))
      .filter(({ author }) => { const count = (seen.get(author) ?? 0) + 1; seen.set(author, count); return count <= HELD_EACH; }).slice(0, HELD_MAX);
    return results;
  }

  // 一批里先收资格事件，再按签名时间先后收内容（一起补来的消息因此按时间排），最后收邻居快照；结果与 items 逐条对应。
  // `stateChanged`：调用方已改了易变状态（如放出扣留），与这批同一次落盘。
  async function accept(group, entry, items, blocked = NONE, stateChanged = false) {
    const before = JSON.stringify(entry.held.map(one => one.id)), results = hold(group, entry, items), appended = [];
    const rank = ({ record }) => (record?.kind === GROUP_NEIGHBORS_KIND ? 2 : MEMBERSHIP.has(record?.body?.type) ? 0 : 1);
    const order = items.map((item, index) => ({ item, index, rank: rank(item) })).filter(({ index }) => results[index] === null)
      .sort((a, b) => a.rank - b.rank || (a.rank === 1 ? compareOrder([a.item.record.version, a.item.record.id], [b.item.record.version, b.item.record.id]) : 0) || a.index - b.index);
    let changed = stateChanged || JSON.stringify(entry.held.map(one => one.id)) !== before;
    for (const { item: { record, signer }, index } of order) {
      const { appended: added, neighbors, ...result } = entry.state.accept(record, signer);
      appended.push(...added);
      changed ||= neighbors;
      // 会话 head 只被此刻给得出来的新消息推进：作者与签名机器没被拉黑，也不是不合规或目标还没到的变更。迟到的也推进，照算未读。
      for (const one of added) {
        const seq = entry.state.localSeqOf(one.hash);
        if (seq > entry.headSeq && entry.state.shows(one.hash, { blocked })) { entry.headSeq = seq; changed = true; }
      }
      results[index] = result;
    }
    await persist(group, entry, appended, changed);
    return results;
  }

  // 读私密状态；先删掉上次写入中断、没来得及 rename 的临时副本（其中可能有已销毁的私钥）。
  async function loadSecrets() {
    let names = [];
    try { names = await readdir(rootDir); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
    for (const name of names) if (name.startsWith(`${SECRETS}.`) && name.endsWith('.tmp')) await rm(join(rootDir, name), { force: true });
    return JSON.parse((await readOrNull(join(rootDir, SECRETS))) ?? 'null') ?? { v: 1, inboxKey: null, outgoingRequests: {}, incomingRequests: {} };
  }

  // 加好友私密状态的串行读改写：`change(state)` 返回 `{ result, dirty? }`，dirty 才落盘；落盘失败丢掉内存副本（下次从磁盘重读）再抛出。给的结果都是拷贝。
  function secretly(change) {
    const run = secretQueue.then(async () => {
      secrets ??= await loadSecrets();
      const { result, dirty } = change(secrets);
      if (dirty) {
        const target = join(rootDir, SECRETS), temporary = `${target}.${process.pid}.${++counter}.tmp`;
        try {
          await mkdir(rootDir, { recursive: true, mode: 0o700 });
          await writeFile(temporary, `${JSON.stringify(secrets)}\n`, { mode: 0o600 });
          await chmod(temporary, 0o600);
          await rename(temporary, target);
        } catch (e) { secrets = null; await rm(temporary, { force: true }).catch(() => {}); throw e; }
      }
      return structuredClone(result);
    });
    secretQueue = run.catch(() => {});
    return run;
  }
  const saveRequest = (table, request, created) => secretly(state => {
    if (typeof request?.requestId !== 'string') throw invalidInput('申请须带 requestId');
    const at = now(), known = state[table][request.requestId];
    // 已结案的出站申请（私钥已由 closeOutgoingRequest 销毁）不能再写回私钥或恢复状态。
    if (table === 'outgoingRequests' && known && !Object.hasOwn(known, 'recipientPrivateKey')) {
      throw Object.assign(new Error('这条申请已结案，不能再改'), { code: 'invalid_state', effects: 'none' });
    }
    state[table][request.requestId] = { ...known, ...request, [created]: known?.[created] ?? at, updatedAt: at };
    return { dirty: true, result: state[table][request.requestId] };
  });

  return {
    /** 本机的长期 X25519 收件密钥对 `{ publicKey, privateKey }`：第一次用时生成并落盘，重启复用。 */
    inboxKey: () => secretly(state => (state.inboxKey ? { result: state.inboxKey } : { dirty: true, result: state.inboxKey = generateX25519KeyPair() })),

    /** 换一对新的收件密钥并落盘，给新的。 */
    rotateInboxKey: () => secretly(state => ({ dirty: true, result: state.inboxKey = generateX25519KeyPair() })),

    /**
     * 存本机发出的申请（按 requestId 与已存的合并）：`{ requestId, group, targetAuthor, targetMachineKey, recipientPublicKey, recipientPrivateKey,
     * expires, status, linkId?, certUntil?（签申请原件的证书到期时刻）, inviteExpires?（接入的邀请到期时刻）, ... }`，createdAt 首存时记、updatedAt 每次记。给存后的。已经 closeOutgoingRequest 结案的再存报 invalid_state。
     */
    saveOutgoingRequest: request => saveRequest('outgoingRequests', request, 'createdAt'),

    /** 存本机收到并核验过的申请（同上合并）：`{ requestId, group, requester, requesterMachineKey, requestRecord, expires, status, ... }`，receivedAt 首存时记。 */
    saveIncomingRequest: request => saveRequest('incomingRequests', request, 'receivedAt'),

    /** 本机发出的、收到的申请：`{ [requestId]: request }`（拷贝）。 */
    outgoingRequests: () => secretly(state => ({ result: state.outgoingRequests })),
    incomingRequests: () => secretly(state => ({ result: state.incomingRequests })),

    /** 本机发出的申请结案、取消、忽略或过期：记下 `status`，立即删掉一次性收件私钥并落盘。没有这条给 null。 */
    closeOutgoingRequest: (requestId, status) => secretly(state => {
      const known = state.outgoingRequests[requestId];
      if (!known) return { result: null };
      const { recipientPrivateKey, ...rest } = known;
      return { dirty: true, result: state.outgoingRequests[requestId] = { ...rest, status, updatedAt: now() } };
    }),

    /**
     * 一批已验签的 `{ record, signer }` 依次验收并落盘：各自的 `{ status, reason? }`（status 见 createGroupState）。
     * `blocked`：此刻拉黑的公钥；这批里新入账的 text 只有作者与签名机器都不在其中，才推进会话 head。
     */
    ingest: (group, items, { blocked } = {}) => serial(group, entry => accept(group, entry, items, blocked)),

    /** 扣下的里面到点的入账：给有没有新入账。 */
    releaseHeld: (group, { blocked } = {}) => serial(group, async entry => {
      const limit = now() + HOLD_MS, due = entry.held.filter(record => record.version <= limit), held = entry.held;
      if (!due.length) return false;
      entry.held = held.filter(record => record.version > limit);
      const size = entry.state.size();
      await accept(group, entry, due.map(record => ({ record, signer: signerOf(record) })), blocked, true);
      return entry.state.size() > size;
    }),
    /** 扣下的里面最早一条到点的时刻，没有为 null。 */
    heldUntil: group => serial(group, ({ held }) => (held.length ? held[0].version - HOLD_MS : null)),

    /**
     * 非成员推来的入群证明：已验签的资格事件与它本人的邻居快照 `items`。先在当前状态重放出的隔离副本上推演这批资格事件，
     * 没有一条被拒收、最终确实让 `author` 在籍，才把证明它所需的最小资格事件连同邻居快照依次验收落盘、给各自的结果；
     * 否则什么也不写，给 null。这批资格事件本机都已入账时（如重投的退群）只答 duplicate。判断与写入在同一个串行里。
     */
    enter: (group, items, { author }) => serial(group, async entry => {
      const facts = items.filter(({ record }) => record.kind !== GROUP_NEIGHBORS_KIND);
      if (facts.length && facts.every(({ record }) => entry.state.has(eventHash(record)))) return items.map(({ record }) => ({ status: record.kind === GROUP_NEIGHBORS_KIND ? 'stale' : 'duplicate' }));
      if (facts.some(({ record }) => record.version > now() + HOLD_MS)) return null;
      const sandbox = createGroupState(group), trusted = [], proved = [];
      for (let after; ;) {
        const page = entry.state.exportEvents({ after, limit: 100 });
        for (const record of page.events) if (MEMBERSHIP.has(record.body.type)) { trusted.push(record); sandbox.accept(record, signerOf(record)); }
        if (!page.more) break;
        after = page.nextCursor;
      }
      for (const { record, signer } of facts) {
        // 夹带不合规或别的群的资格事件：整批不收。
        const result = sandbox.accept(record, signer);
        if (result.status === 'rejected') return null;
        proved.push(...result.appended.map(one => one.record));
      }
      if (!sandbox.isActive(author)) return null;
      const needed = new Set(qualification([...trusted, ...proved], author));
      const minimal = proved.filter(record => needed.has(record)).map(record => ({ record, signer: signerOf(record) }));
      return accept(group, entry, [...minimal, ...items.filter(({ record }) => record.kind === GROUP_NEIGHBORS_KIND)]);
    }),

    /** 群的当前概况：`{ title, members: [{ author }], neighbors（各台机器的快照原件）, pending, size, texts }`。 */
    info: group => serial(group, ({ state }) => ({
      title: state.title(), members: state.members(), neighbors: state.neighbors(), pending: state.pendingCount(), size: state.size(), texts: state.textCount(),
    })),

    /** 加好友事件的只读索引，见 createGroupState 的 friendEvents。 */
    friendEvents: (group, options) => serial(group, ({ state }) => state.friendEvents(options)),

    /** 见 createGroupState 的同名方法。 */
    entered: (group, author) => serial(group, ({ state }) => state.entered(author)),
    enteredAt: (group, author) => serial(group, ({ state }) => state.enteredAt(author)),
    term: (group, author) => serial(group, ({ state }) => state.term(author)),
    openEntries: (group, author) => serial(group, ({ state }) => state.openEntries(author)),
    consumed: (group, hash) => serial(group, ({ state }) => state.consumed(hash)),
    has: (group, hash) => serial(group, ({ state }) => state.has(hash)),
    latest: group => serial(group, ({ state }) => state.latest()),

    /** 磁盘上的群 ID：取自 state.json，没有它（如建群落盘了日志、还没写 state.json 就中断）就取 events.ndjson 第一行的群。 */
    async groups() {
      let dirs;
      try { dirs = await readdir(base); } catch (e) { if (e?.code === 'ENOENT') return []; throw e; }
      const found = [];
      for (const dir of dirs) {
        let group = JSON.parse((await readOrNull(join(base, dir, STATE))) ?? 'null')?.group;
        if (group === undefined) {
          const bytes = await readOrNull(join(base, dir, EVENTS)), end = bytes?.indexOf(0x0a) ?? -1;
          try { group = end > 0 ? JSON.parse(bytes.subarray(0, end).toString('utf8'))?.body?.group : undefined; } catch {}
        }
        if (isGroupId(group) && digest(group) === dir) found.push(group);
      }
      return found;
    },

    /** 对外同步页，见 createGroupState 的 exportEvents。 */
    exportEvents: (group, options) => serial(group, ({ state }) => state.exportEvents(options)),

    /** coda/session@1 read 的消息页，见 createGroupState 的 readTexts。 */
    readTexts: (group, options) => serial(group, ({ state }) => state.readTexts(options)),

    /** 带附件的消息，见 createGroupState 的 attached。 */
    attached: (group, options) => serial(group, ({ state }) => state.attached(options)),

    /** 已生效的撤回收回了哪些附件，见 createGroupState 的 withdrawn。 */
    withdrawn: group => serial(group, ({ state }) => state.withdrawn(selfRoot)),

    /** 某次 post 调用已签出的那条，见 createGroupState 的 posted。 */
    posted: (group, author, call) => serial(group, ({ state }) => state.posted(author, call)),

    /** 要发的变更或引用核对目标，见 createGroupState 的 check。 */
    check: (group, author, request, options) => serial(group, ({ state }) => state.check(author, request, options)),

    /** text 事件的 localSeq，见 createGroupState 的 localSeqOf。 */
    localSeq: (group, hash) => serial(group, ({ state }) => state.localSeqOf(hash)),

    /**
     * 会话 head：已发布过的最大消息 localSeq（落盘在 state.json 的 headSeq），没有为 null。只增不减：拉黑隐藏历史发言不让它退，
     * 被拉黑者之后的新消息不让它进（不误触发未读与提醒），其他人的新消息 localSeq 更大、照常推进。
     */
    head: group => serial(group, ({ headSeq }) => (headSeq ? String(headSeq) : null)),

    /** state.json 里给同步用的 `{ peerCursors, pendingInvites, pendingLeavePeers }`（pendingLeavePeers：还没确认收到本人那次 leave 的 `[{ author, machine, leaveHash }]`）。 */
    meta: group => serial(group, ({ peerCursors, pendingInvites, pendingLeavePeers }) => ({ peerCursors, pendingInvites, pendingLeavePeers })),

    /** 替换 `peerCursors` / `pendingInvites` / `pendingLeavePeers`（给了哪个换哪个）并原子落盘。 */
    setMeta: (group, { peerCursors, pendingInvites, pendingLeavePeers } = {}) => serial(group, async entry => {
      if (peerCursors !== undefined) entry.peerCursors = peerCursors;
      if (pendingInvites !== undefined) entry.pendingInvites = pendingInvites;
      if (pendingLeavePeers !== undefined) entry.pendingLeavePeers = pendingLeavePeers;
      await persist(group, entry, [], true);
    }),
  };
}
