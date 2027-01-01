// 群组的追加式持久化：`<stateDir>/roots/<rootHash>/groups-v2/<groupHash>/`（目录 0700、文件 0600）。旁边的 `groups/` 是 0.11.0 及更早的旧群，不读也不删。
// 每台机器各存一份、各自重放；本人各台之间怎么补齐见 group-carry.mjs。
// - events.ndjson：每行 { receivedAt, record }，只追加不重写。重放只取签名原件，按行恢复 logSeq。
//   末尾没写完、没有换行的半截行按它在原始字节里的起点截掉，前面的历史不动；
//   与前面已入账的是同一原件的行跳过、留在文件里（换版本时新旧两个进程同时活着，会把同一条各写一遍）；
//   其余每条完整行（带换行的，最后一行也算）都必须直接入账。做不到（不是合法 JSON、缺 receivedAt / record、签名者公钥不合法、验收不是 accepted / duplicate，
//   如缺 create 的 text）的群整个目录原样 rename 进 `<rootDir>/groups-v2.discarded/<groupHash>.<时刻>/`、记一行错误日志，内存从空状态起，groups() 不列它，
//   等本人其他电脑的搬运记录（group-carry.mjs）照常入账后在原路径重新落盘；rename 失败就抛原错，下次载入再试。
//   没有 state.json、完整首行又认不出群的目录按目录名同样移走。
// - state.json：临时文件 + rename 原子替换的易变状态 `{ v: 2, group, root, neighbors, peerCursors, pendingInvites, pendingLeavePeers }`。
// 每个群一条串行队列；一批的事件合成一块追加，追加或随后写 state.json 任一步失败，都把 events.ndjson 截回这批之前的长度、
// 丢掉该群的内存状态（下次访问从磁盘重建），调用报错就一定没留下这批的任何事件。待决池只在内存，重启后靠重新同步补回。
// 加好友的私密状态另存 `<stateDir>/roots/<rootHash>/friend-add-secrets.json`（0600，临时文件 + chmod + rename 原子替换，不进事件日志与 state.json）：
// `{ v: 1, inboxKey, outgoingRequests, incomingRequests }`，inboxKey 是本机持群后端的长期 X25519 收件密钥对，两类申请按 requestId 存；
// 本机发出的申请带一次性收件私钥 recipientPrivateKey，申请结案、取消、忽略或过期时由 closeOutgoingRequest 立即删掉并落盘。
import { createHash } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, readdir, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isAuthor } from '@coda-console/protocol/accord';
import { invalidInput } from './errors.mjs';
import { GROUP_NEIGHBORS_KIND, MEMBERSHIP_TYPES, compareOrder, eventHash, isGroupId, qualification, signerOf } from './group-events.mjs';
import { generateX25519KeyPair } from './group-seal.mjs';
import { createGroupState } from './group-state.mjs';

const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 24);
const EVENTS = 'events.ndjson', STATE = 'state.json', SECRETS = 'friend-add-secrets.json', DISCARDED = 'groups-v2.discarded', MEMBERSHIP = new Set(MEMBERSHIP_TYPES);

const eventRecord = parsed => (parsed && typeof parsed === 'object' && Number.isSafeInteger(parsed.receivedAt) && parsed.receivedAt >= 0 && parsed.record && typeof parsed.record === 'object' && !Array.isArray(parsed.record) ? parsed.record : null);
const corrupt = (line, reason) => Object.assign(new Error(`events.ndjson 第 ${line} 行损坏：${reason}`), { unreplayable: true });
const readOrNull = async path => {
  try { return await readFile(path); } catch (e) { if (e?.code === 'ENOENT') return null; throw e; }
};

/** 本机 selfRoot 在 stateDir 下的群组存储。同一群的操作按调用顺序串行，加好友的私密状态另一条串行。`now` 用于记录入账与私密状态的时间戳。 */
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

  // groups-v2 下的目录 `name` 不能重放（`error`）：整个目录原样移进旁路目录，记一行日志；移不走就记下并抛出 `error`。`label` 写进日志。
  async function discard(name, label, error) {
    const from = join(base, name), target = join(rootDir, DISCARDED, `${name}.${now()}`);
    try {
      await mkdir(join(rootDir, DISCARDED), { recursive: true, mode: 0o700 });
      await rename(from, target);
    } catch (e) {
      console.error(`[friend-chat] ${label}的日志无法完整入账（${error.message}），移到 ${target} 失败（${e?.message ?? e}），原件留在 ${from}，下次再试`);
      throw error;
    }
    console.error(`[friend-chat] ${label}的日志无法完整入账（${error.message}），已把 ${from} 整个移到 ${target}，等本人其他电脑的搬运补回`);
  }

  async function load(group) {
    if (loaded.has(group)) return loaded.get(group);
    let entry;
    try { entry = await replay(group); } catch (e) {
      if (!e?.unreplayable) throw e;
      await discard(digest(group), `群 ${group} `, e);
      entry = { state: createGroupState(group), size: 0, peerCursors: {}, pendingInvites: {}, pendingLeavePeers: [], discarded: true };
    }
    loaded.set(group, entry);
    return entry;
  }

  async function replay(group) {
    const dir = dirOf(group), path = join(dir, EVENTS), state = createGroupState(group), bytes = await readOrNull(path);
    let size = 0;
    for (let line = 1; bytes && size < bytes.length; line++) {
      const end = bytes.indexOf(0x0a, size);
      if (end < 0) break;
      let parsed;
      try { parsed = JSON.parse(bytes.subarray(size, end).toString('utf8')); } catch { throw corrupt(line, '不是合法 JSON'); }
      const record = eventRecord(parsed);
      if (!record) throw corrupt(line, '缺少有效的 receivedAt 或 record');
      if (!isAuthor(signerOf(record))) throw corrupt(line, '签名者公钥不合法');
      const { status, reason } = state.accept(record, signerOf(record));
      if (status !== 'accepted' && status !== 'duplicate') throw corrupt(line, reason ?? status);
      size = end + 1;
    }
    if (bytes && size < bytes.length) await truncate(path, size);
    const saved = JSON.parse((await readOrNull(join(dir, STATE))) ?? 'null');
    for (const record of saved?.neighbors ?? []) state.accept(record, signerOf(record));
    return { state, size, peerCursors: saved?.peerCursors ?? {}, pendingInvites: saved?.pendingInvites ?? {}, pendingLeavePeers: saved?.pendingLeavePeers ?? [] };
  }

  async function saveState(group, entry) {
    const target = join(dirOf(group), STATE), temporary = `${target}.${process.pid}.${++counter}.tmp`;
    const content = { v: 2, group, root: selfRoot, neighbors: entry.state.neighbors(), peerCursors: entry.peerCursors, pendingInvites: entry.pendingInvites, pendingLeavePeers: entry.pendingLeavePeers };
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
        const receivedAt = now();
        const batch = Buffer.from(appended.map(({ record }) => `${JSON.stringify({ receivedAt, record })}\n`).join(''));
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

  // 一批里先收资格事件，再按签名时间先后收内容（一起补来的消息因此按时间排），最后收邻居快照；结果与 items 逐条对应。
  async function accept(group, entry, items) {
    const appended = [], results = [];
    const rank = ({ record }) => (record?.kind === GROUP_NEIGHBORS_KIND ? 2 : MEMBERSHIP.has(record?.body?.type) ? 0 : 1);
    const order = items.map((item, index) => ({ item, index, rank: rank(item) }))
      .sort((a, b) => a.rank - b.rank || (a.rank === 1 ? compareOrder([a.item.record.version, a.item.record.id], [b.item.record.version, b.item.record.id]) : 0) || a.index - b.index);
    let changed = false;
    for (const { item: { record, signer }, index } of order) {
      const { appended: added, neighbors, ...result } = entry.state.accept(record, signer);
      appended.push(...added);
      changed ||= neighbors;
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
     */
    ingest: (group, items) => serial(group, entry => accept(group, entry, items)),

    /**
     * 非成员推来的入群证明：已验签的资格事件与它本人的邻居快照 `items`。在当前状态重放出的隔离副本上推演资格事件，
     * 没有一条被拒收、最终确实让 `author` 在籍，才把证明它所需的最小资格事件连同邻居快照依次验收落盘、给各自的结果；
     * 否则什么也不写，给 null。这批资格事件本机都已入账时（如重投的退群）只答 duplicate。判断与写入在同一个串行里。
     */
    enter: (group, items, { author }) => serial(group, async entry => {
      const facts = items.filter(({ record }) => record.kind !== GROUP_NEIGHBORS_KIND);
      if (facts.length && facts.every(({ record }) => entry.state.has(eventHash(record)))) {
        return items.map(({ record }) => ({ status: record.kind === GROUP_NEIGHBORS_KIND ? 'stale' : 'duplicate' }));
      }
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
      const minimal = proved.filter(record => needed.has(record));
      const neighbors = items.filter(({ record }) => record.kind === GROUP_NEIGHBORS_KIND);
      const batch = [...minimal.map(record => ({ record, signer: signerOf(record) })), ...neighbors];
      const accepted = await accept(group, entry, batch);
      const proofResults = new Map(minimal.map((record, index) => [eventHash(record), accepted[index]]));
      let nextNeighbor = minimal.length;
      return items.map(({ record }) => {
        if (record.kind === GROUP_NEIGHBORS_KIND) return accepted[nextNeighbor++];
        const hash = eventHash(record), result = proofResults.get(hash);
        if (proofResults.delete(hash)) return result;
        return entry.state.has(hash) ? { status: 'duplicate' } : { status: 'rejected', reason: '不属于来访者的入群证明' };
      });
    }),

    /** 群的当前概况：`{ title, members: [{ author }], neighbors（各台机器的快照原件）, pending, size, texts, speakers（签过 text 的人） }`。 */
    info: group => serial(group, ({ state }) => ({
      title: state.title(), members: state.members(), neighbors: state.neighbors(), pending: state.pendingCount(), size: state.size(), texts: state.textCount(), speakers: state.speakers(),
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

    /** 磁盘上的群 ID：取自 state.json，没有它（如建群落盘了日志、还没写 state.json 就中断）就取 events.ndjson 第一行的群；日志不能重放的移走、不列（见文件头）。 */
    async groups() {
      let dirs;
      try { dirs = await readdir(base); } catch (e) { if (e?.code === 'ENOENT') return []; throw e; }
      const found = [];
      for (const dir of dirs) {
        let group = JSON.parse((await readOrNull(join(base, dir, STATE))) ?? 'null')?.group;
        if (group === undefined) {
          const bytes = await readOrNull(join(base, dir, EVENTS)), end = bytes?.indexOf(0x0a) ?? -1;
          try { group = end > 0 ? eventRecord(JSON.parse(bytes.subarray(0, end).toString('utf8')))?.body?.group : undefined; } catch {}
          if (end >= 0 && !(isGroupId(group) && digest(group) === dir)) {
            await discard(dir, `目录 ${dir} `, corrupt(1, '认不出是哪个群')).catch(() => {});
            continue;
          }
        }
        // 逐个载入：日志不能重放的已移走或移不走，都不列，不拖累别的群。
        if (isGroupId(group) && digest(group) === dir && await serial(group, entry => !entry.discarded).catch(e => { if (e?.unreplayable) return false; throw e; })) found.push(group);
      }
      return found;
    },

    /** 对外同步页，见 createGroupState 的 exportEvents。 */
    exportEvents: (group, options) => serial(group, ({ state }) => state.exportEvents(options)),

    /** coda/session@1 read 的消息页，见 createGroupState 的 readTexts。 */
    readTexts: (group, options) => serial(group, ({ state }) => state.readTexts(options)),

    /** 带附件的消息，见 createGroupState 的 attached。 */
    attached: (group, options) => serial(group, ({ state }) => state.attached(options)),

    /** 看得见、没撤回的普通消息，见 createGroupState 的 current。 */
    current: (group, options) => serial(group, ({ state }) => state.current(options)),

    /** 已生效的撤回收回了哪些附件，见 createGroupState 的 withdrawn。 */
    withdrawn: group => serial(group, ({ state }) => state.withdrawn(selfRoot)),

    /** 某次 post 调用已签出的那条，见 createGroupState 的 posted。 */
    posted: (group, author, call) => serial(group, ({ state }) => state.posted(author, call)),

    /** 要发的变更或引用核对目标，见 createGroupState 的 check。 */
    check: (group, author, request, options) => serial(group, ({ state }) => state.check(author, request, options)),

    /** 当前最后一条可见消息的排序游标，与 readTexts 共用可见性规则。 */
    head: (group, options) => serial(group, ({ state }) => state.head(options)),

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
