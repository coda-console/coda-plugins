// 无群主群组的同步引擎：本机持有一条 friend-chat/group-sync@1 记录（key `local`），在它上面对相邻的直连好友开三条窄流，
// 并经好友通道拨对端的同三条流，把群事件在相邻活跃成员之间逐跳传开（半双工：POST 发完整请求体再读回答，GET 长读 ndjson）：
// - `POST invite`：直连好友投递首跳邀请 `{ group, events, admitHash }`；宿主逐条验签、沙箱状态机验收邀请人的入群证明，确认是这位好友
//   发给本人的有效 admit 后只记为待处理邀请：不签 join、不开放该群同步、不公布邻居、不转发；
// - `POST sync`：`pull` 按游标分页补齐（双方都须是活跃成员），`push` 推送事件；来访者还不是成员时只收它推来的资格事件（夹带正文即 403），
//   在本机状态的隔离副本上推演能让来访者本人在籍，才写入证明它所需的最小资格事件，否则 403、一条不写；
// - `GET events`：长读 `after` 之后新入账的已过滤事件与最新邻居快照，定时写空行心跳；任一方退群、来访者被拉黑或流中止即结束。
// 群籍按人算：同一个人的任一台机器都能签发、收发，好友的每台机器各连一条。
// 出站：对每个本人在籍的群、每台能搬运的直连好友机器（那个人也在籍），先按 state.json 的 peerCursors 分页 pull，再挂 events 长读，
// 断了退避重连；本机签的新事件另向已连上的群友 push。本人各台机器之间经搬运记录补齐（group-carry.mjs），在另一台退了群，这台随之收尾。退群时记下同群的直连好友（state.json 的 pendingLeavePeers），在后台把本人
// leave 补投给还没确认收到的，送不到 60 秒后或 Accord 变化、重启时再试。签发走 group-accord.mjs（个人证书过期即签不出），搬运不看证书。
// 寻址：同步记录的 ID 由宿主派生，好友猜不到；启动后用机器钥匙向好友目录发公开名片 friend-chat/group-endpoint（id `local`，
// body `{ v: 1, syncRecordId, groups: 2 }`，groups 是群事件格式的版本，没有它或更低的是旧版插件，不与它同步、不投邀请，页面提示对方升级；个人证书过期照常同步、受全局拉黑拦截），拨好友前按它的机器钥匙读名片拿到记录 ID，Accord 变了再补拨。
// 群内免扫码加好友（异步，经群日志逐跳转交，中继看不到明文）：邻居快照带本机长期收件公钥；C 把签好的 friend-invite-request 原件
// 封给 A 的收件公钥发成 friend-request 事件，A 审批后把页面封好的 EnvelopeV1 发成 friend-invite 事件，C 用一次性私钥解开后
// 在后台 accept + handshake 接成直连好友，互认后才销毁私钥。申请状态与私钥只在 0600 的私密状态里（见 group-store.mjs）。
// 群内多跳隧道（group-tunnel.mjs）：按双向邻居图选路、为在籍群放行中继（任期结束即断）、开放点对点附件端点；退群收回刚结束那一任期的附件供应。
// 同一个端点也供单聊取件：按 Accord 里此刻可对话的好友放行，不再可对话立即断开；附件存储（attachments.mjs）由单聊与群聊共用。
// 撤回了的附件（reclaim）：每次入账后、启动时、取件结束时和对外给之前，都从投影现推该收回哪些再落到附件存储上；没有另记的清单，断在哪一步都能重来。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createAttachments } from './attachments.mjs';
import { ACCORD, accordClient, accordView, activeDirectFriend, carriers, directPeers, invitees, knownDirectFriend, visitor } from './group-accord.mjs';
import { createCarry } from './group-carry.mjs';
import { EVENT_VERSION, GROUP_EVENT_KIND, GROUP_NEIGHBORS_KIND, MEMBERSHIP_TYPES, compareOrder, deriveGroupId, eventHash, eventId, groupEventProblem, isGroupId, neighborsId, nodeKey, originalOf, qualification, signerOf } from './group-events.mjs';
import { createPresence } from './group-presence.mjs';
import { CLOCK_SKEW_MS, REQUEST_KIND, REQUEST_LIFETIME_MS, friendInviteEnvelopeProblem, generateX25519KeyPair, openFriendInviteEnvelope, openFriendRequest, sealFriendRequest,
  validateFriendInviteRequestRecord } from './group-seal.mjs';
import { createGroupState, messageCursor } from './group-state.mjs';
import { createGroupStore } from './group-store.mjs';
import { buildGroupGraph, findShortestGroupRoute } from './group-routing.mjs';
import { createGroupTunnels } from './group-tunnel.mjs';
import { attachmentContent, changeText, linksOf } from './envelope.mjs';
import { dmConversationId } from './identity.mjs';
import { createStore } from './store.mjs';
import { runAll } from './teardown.mjs';

export const GROUP_SYNC = 'friend-chat/group-sync@1', ENDPOINT_KIND = 'friend-chat/group-endpoint';
const MACHINE = 'coda/machine@1';
// 本机那条同步记录的 key，也是名片的记录 ID。
export const SYNC_KEY = 'local';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, NO_ENDPOINT = 'no_endpoint';
const OUTDATED = '对方的「好友对话」版本较旧，不支持现在的群聊，请让对方把插件升级到 0.12.0 或更新';
const MEMBERSHIP = new Set(MEMBERSHIP_TYPES);
// 长读一帧至多 PAGE 条事件，每条正文至多 group-events.mjs 的 MAX_BODY_BYTES，读帧的行上限按它放宽。
const MAX_REQUEST_BYTES = 4 * 1024 * 1024, MAX_FRAME_BYTES = 8 * 1024 * 1024, MAX_EVENTS = 1000, PAGE = 100, MAX_INVITES = 16;
// 本人的搬运记录隔多久整份核对一遍。
const FULL_SCAN = 600_000;
const HEARTBEAT = 30_000, RETRY_FIRST = 1000, RETRY_MAX = 60_000, LEAVE_NOTICE = 5000, INVITE_TIMEOUT = 30_000;
// 对端确定性拒收（请求本身不对、无权、冲突等），重投也一样，不再重试；408、429 是暂时的。
const refused = status => status >= 400 && status < 500 && status !== 408 && status !== 429;
// 加好友：申请有效期比 24 小时上限留 30 秒余量；还没结案的出站、入站申请状态；C 端接入通道用的 linkId 由对方个人公钥确定性派生。
const REQUEST_MARGIN = 30_000, OPEN_OUT = new Set(['pending', 'connecting']), OPEN_IN = new Set(['pending', 'invited']);
// 摘要里在途的成员状态，优先于 expired、conflict 这类历史终态。
const ACTIVE_STATUSES = new Set(['incoming', 'outgoing', 'invited', 'connecting']);
// 加好友收尾中途失败（如私密状态落盘失败）后，隔这么久再清一次。
const SWEEP_RETRY = 30_000;
// 申请的有效截止：不晚于 expires，也不晚于签申请原件的证书到期后 CLOCK_SKEW_MS（同主仓 FriendInviteSeal 的容差）；
// C 端已接入邀请的出站申请，到邀请到期（inviteExpires）前都不算过期（主仓按它回收 linkId 槽位）。
const requestDeadline = (expires, certUntil) => Math.min(expires, (certUntil ?? Infinity) + CLOCK_SKEW_MS);
const outDeadline = one => Math.max(requestDeadline(one.expires, one.certUntil), one.inviteExpires ?? 0);
const inDeadline = one => requestDeadline(one.expires, one.requestRecord?.cert?.until);
export const linkIdOf = author => `fc-${createHash('sha256').update(author).digest('hex').slice(0, 60)}`;

const json = (status, value) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const refuse = (status, message) => json(status, { error: message });
const isMember = (info, author) => info.members.some(one => one.author === author);

// 请求体整个读完再解析 JSON；超过上限或不是 JSON 给 null。
async function readJson(request) {
  if (!request.body) return null;
  const reader = request.body.getReader(), chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_REQUEST_BYTES) { reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}

/**
 * 起群引擎。`coda`：插件宿主；`clock`：`{ now, setTimer, clearTimer }`（测试注入）；`heartbeatMs`：长读的心跳间隔。
 * 返回的操作供会话投影与页面调用；`stop()` 断开所有长读、取消定时器与监听。
 */
export async function startGroupEngine(coda, { now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, heartbeatMs = HEARTBEAT } = {}) {
  const accord = accordClient(coda), stateDir = coda.plugin.state;
  const known = new Set(), links = new Map(), subscribers = new Set(), listeners = new Set(), locks = new Map();
  // 本机签出、还没交到受邀人手里的 admit：哈希 → { group, invitee }；unsigned：签不出邻居快照时记下那份名单，Accord 变了再试。
  // concludedInvites：本次绑定期间已送达或确定被拒收的邀请，不再从日志找回。
  const undelivered = new Map(), delivering = new Set(), concludedInvites = new Set(), unsigned = new Map(), background = new Set();
  // endpoints：好友机器钥匙 → 它的同步记录 ID（读名片得来，Accord 变了清空）；inflight：不挂在常规同步上的出站 POST；leaving：在投的退群通知。
  // carry：本人各台之间的搬运；scan：Accord 变了，搬运记录要重读一遍。
  const carry = createCarry(coda);
  // fullAt：到这时刻再整份读一遍（0 为马上），平时只读新的。
  let scan = true, fullAt = 0, fullTimer = null;
  // outdated：名片写明还是旧版插件的好友机器。
  const outdated = new Set();
  const endpoints = new Map(), inflight = new Set(), leaving = new Set();
  let view = accordView(null), root = null, store = null, stopped = false, adopting = Promise.resolve(), reconciling = null, again = false, retryTimer = null, lastStamp = 0;
  let syncRecordId = null, announced = false, announceTimer = null, announceAttempts = 0;
  // 加好友：inbox 是本机收件公钥；seenFriend 是已处理完（收下或忽略）的加好友事件哈希；upgrading 是在后台接入互认的出站申请，retryAt 是它们失败后的下次重试时刻。
  // expiryTimer：到最近一条未结申请的到期时刻再对齐一遍，静默的群里过期申请也按时结案、销毁私钥。
  // machineId：本机 coda/machine@1 记录的 ID（主仓写进好友邀请 header 的 issuerMachine），读不到为 null、下次再读。
  let inbox = null, expiryTimer = null, machineId = null;
  // upgrading 按 linkId 记：同一对象的接入互认一次只跑一条。
  const seenFriend = new Set(), upgrading = new Set(), retryAt = new Map();
  // 附件存储（单聊、群聊共用，目录名沿用最早只存群附件时的）与附件端点、群内多跳隧道（group-tunnel.mjs）。
  const attachments = createAttachments(join(stateDir, 'group-attachments'), { now });
  const tunnels = createGroupTunnels(coda, { snapshot: routingView, direct: async () => directPeers(await coda.get(ACCORD)), attachments, now, setTimer, clearTimer,
    async reclaim(context, sha256) {
      const undone = await reclaim(context, isGroupId(context) ? root : (await live()).selfRoot);
      if (undone.includes(sha256)) throw fail('invalid_state', '单聊记录还没补齐');
    } });
  // directStores：单聊投影，按个人身份，会话服务用的也是这几份。readIn：账本读完并入库过的单聊；unclaimed：没收回成的对话 → 个人身份，下次对齐再来。
  const directStores = new Map(), readIn = new Set(), unclaimed = new Map();
  let reclaiming = Promise.resolve();
  // 取件的落点：对方开始给正文时先告诉 `onStart`。
  const started = (sink, onStart) => ({ ...sink, start(from) { onStart?.(); return sink.start(from); } });

  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const self = () => view.selfMachine;
  const blockedPeer = peer => view.blocked.has(peer.author) || view.blocked.has(peer.machine);
  // 邻居快照按作者与签名机器两头认拉黑。
  const visibleNeighbors = info => info.neighbors.filter(record => !view.blocked.has(record.author) && !view.blocked.has(signerOf(record)));
  // 这个人各台机器里最新的、带收件公钥的那份快照：`{ machine, inboxPublicKey, machineId }`，没有为 null。
  const inboxOf = (info, author) => {
    const best = visibleNeighbors(info).filter(record => record.author === author && record.body.inboxPublicKey)
      .reduce((a, b) => (a && compareOrder([a.version, signerOf(a)], [b.version, signerOf(b)]) > 0 ? a : b), null);
    return best && { machine: signerOf(best), inboxPublicKey: best.body.inboxPublicKey };
  };
  function requireStore() {
    if (!store) throw fail('invalid_state', '本机还没有绑定个人身份');
    return store;
  }
  // 群的路由视图（group-routing.mjs 的 buildGroupGraph 入参）：在籍的人、他们各台机器的邻居快照与本机 Accord 的好友、拉黑；没绑个人身份给 null。
  async function routingView(group) {
    if (!store) return null;
    const selfAuthor = root, { members, neighbors } = await store.info(group);
    return { selfAuthor, selfMachine: self(), friends: view.friends, blocked: view.blocked, groupState: { members, neighbors } };
  }

  // 同一个群的本机签发与游标落盘一个接一个。
  function lock(group, run) {
    const result = (locks.get(group) ?? Promise.resolve()).then(run), tail = result.catch(() => {});
    locks.set(group, tail);
    tail.then(() => { if (locks.get(group) === tail) locks.delete(group); });
    return result;
  }

  function emit(group) {
    for (const listener of listeners) try { listener({ group }); } catch {}
  }
  function directStore(owner) {
    if (!directStores.has(owner)) directStores.set(owner, createStore(stateDir, owner));
    return directStores.get(owner);
  }
  // 把对话 `context` 里已生效的撤回落到附件存储上，一个接一个。单聊的账本还没读完并入库时只断流、不删：
  // 上次重新发出、还没入库的那条也许正用着它；给此刻还不能供应的摘要，别的照常。
  function reclaim(context, owner) {
    const from = isGroupId(context) ? store : directStore(owner);
    const run = reclaiming.then(async () => {
      await attachments.settle(context);
      const gone = await from?.withdrawn(context) ?? [];
      if (!gone.length) return [];
      const cut = sha256 => tunnels.cutFile(context, sha256);
      if (!isGroupId(context) && !readIn.has(context)) {
        const undone = gone.filter(({ roles }) => roles.includes('sent')).map(({ sha256 }) => sha256);
        undone.forEach(cut);
        return undone;
      }
      await attachments.withdraw(context, gone, cut);
      return [];
    });
    reclaiming = run.catch(() => {});
    return run;
  }
  function reclaimSoon(context, owner = root) {
    if (stopped) return;
    track(reclaim(context, owner).catch(e => {
      console.error('[friend-chat] 撤回的附件没收回成，稍后再来：', e?.message ?? e);
      unclaimed.set(context, owner);
      retryLater();
    }));
  }
  // 群里有新入账：收回撤回了的附件、叫醒长读、告诉监听、重对一遍邻居与连接。
  function changed(group) {
    known.add(group);
    reclaimSoon(group);
    for (const sub of subscribers) if (sub.group === group) sub.wake();
    emit(group);
    reconcileSoon();
  }

  async function localMachineId() {
    if (!machineId) try { machineId = (await coda.list(MACHINE, { scope: 'local' })).find(entry => entry?.local)?.id ?? null; } catch {}
    return machineId;
  }

  // ---- 签发 ------------------------------------------------------------------------------------------------------------
  async function signed(kind, id, body, version) {
    if (!root) throw fail('invalid_state', '本机还没有绑定个人身份');
    return accord.sign(root, kind, id, body, version);
  }
  // 只按本机时钟与本机上次签发单调递增，限制在本机证书有效期内，不跟随他人事件的时间。
  function stamp() {
    const next = Math.max(now(), lastStamp + 1);
    lastStamp = Math.max(view.certFrom ?? 0, Math.min(next, view.certUntil ?? Infinity));
    return lastStamp;
  }
  // 排队前固定个人根和账本。即便切回同一根，新加载的账本也不能接手旧操作。
  function writer(owner = root) {
    const from = store;
    function check(actual = root) {
      if (from !== store || actual !== owner) throw fail('invalid_state', '个人身份已切换，请刷新并重新核对身份');
    }
    check();
    requireStore();
    // Accord 记录可能已经变了，引擎还在等 watch 通知或载入新账本。
    const verify = async () => check(accordView(await coda.get(ACCORD)).selfRoot);
    return { owner, from, check, verify };
  }
  // 只签不入账。
  async function signEvent(group, type, fields, { owner, check }) {
    const event = { author: owner, kind: GROUP_EVENT_KIND, version: stamp(), body: { v: EVENT_VERSION, group, type, ...fields } }, id = eventId(event);
    const problem = groupEventProblem({ ...event, id }, group);
    if (problem) throw fail('invalid_input', problem);
    check();
    const record = await accord.sign(owner, GROUP_EVENT_KIND, id, event.body, event.version);
    check(record.author);
    return record;
  }
  // 本机签出的一批同批落盘：写盘失败一条也不留。
  async function commit(group, records, { from }) {
    const results = await from.ingest(group, records.map(record => ({ record, signer: signerOf(record) })));
    const bad = results.find(result => result.status !== 'accepted');
    if (bad) throw coda.error('internal_error', `本机签出的事件没能入账：${bad.reason ?? bad.status}`, { effects: 'unknown' });
    if (from === store) changed(group);
  }
  async function issue(group, type, fields, op) {
    const record = await signEvent(group, type, fields, op);
    await commit(group, [record], op);
    return record;
  }
  async function signMembership(group, type, fields, op) {
    await op.verify();
    return issue(group, type, fields, op);
  }
  async function signContent(group, type, fields, op = writer()) {
    const term = await op.from.term(group, op.owner);
    if (!term) throw fail('invalid_state', '本机不是这个群的成员');
    return issue(group, type, { termHash: term.hash, ...fields }, op);
  }

  // 本机邻居快照：同群、能搬运的直连好友、本机收件公钥与 Coda 机器 ID，没有邻居也发；名单、收件公钥、机器 ID 或任期变了才重签；证书过期签不出就沿用旧的。
  async function refreshNeighbors(group, info, peers, from = store) {
    if (from !== store) return;
    const mine = info.neighbors.find(record => record.author === root && signerOf(record) === self()), term = await from.term(group, root), id = await localMachineId();
    if (!term || from !== store) return;
    const list = [...new Map(peers.map(({ author, machine }) => [nodeKey({ author, machine }), { author, machine }]))].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, node]) => node);
    const key = JSON.stringify([list.map(nodeKey), inbox, id, term.hash]);
    if ((mine && JSON.stringify([mine.body.peers.map(nodeKey), mine.body.inboxPublicKey ?? null, mine.body.machineId ?? null, mine.body.termHash]) === key) || unsigned.get(group) === key) return;
    try {
      const version = Math.max(view.certFrom ?? 0, Math.min(Math.max(stamp(), (mine?.version ?? 0) + 1), view.certUntil ?? Infinity));
      const record = await signed(GROUP_NEIGHBORS_KIND, neighborsId(group, self()), { v: EVENT_VERSION, group, type: 'neighbors', termHash: term.hash, peers: list, inboxPublicKey: inbox,
        ...(id ? { machineId: id } : {}) }, version);
      if (from !== store) return;
      await from.ingest(group, [{ record, signer: signerOf(record) }]);
      if (from !== store) return;
      unsigned.delete(group);
      changed(group);
    } catch { if (from === store) unsigned.set(group, key); }
  }

  // ---- 入账 ------------------------------------------------------------------------------------------------------------
  // 宿主验签过的才交给状态机；记录本身不合规（宿主答 invalid_input）的跳过，其余失败抛出，由同步循环从游标重来。
  // 结果与 `records` 逐条对应（至多 MAX_EVENTS 条），验签不过的记为 rejected。
  async function verified(record) {
    try { return await accord.verify(originalOf(record)); } catch (e) { if (e?.code === 'invalid_input') return null; throw e; }
  }
  async function receive(group, records, op) {
    const items = [], slots = [];
    for (const record of records.slice(0, MAX_EVENTS)) {
      const signer = record !== null && typeof record === 'object' ? await verified(record) : null;
      slots.push(signer ? items.push({ record: originalOf(record), signer }) - 1 : -1);
    }
    op?.check();
    const from = op?.from ?? store, owner = op?.owner ?? root, before = await from.openEntries(group, owner);
    const results = items.length ? await from.ingest(group, items) : [];
    if (from === store && results.some(result => result.status === 'accepted')) {
      // 本人在另一台机器上退了群：这台随之停下，也帮着告诉它连得到的群友。
      if (before.length && !await from.term(group, owner)) track(lock(group, () => departed(group, before, from, owner)).catch(() => {}));
      changed(group);
    }
    return slots.map(index => (index < 0 ? { status: 'rejected', reason: '验签不过' } : results[index]));
  }
  async function allEvents(group, from = store) {
    const all = [];
    for (let after; ;) {
      const page = await from.exportEvents(group, { after, limit: PAGE });
      all.push(...page.events);
      if (!page.more || !page.nextCursor) return all;
      after = page.nextCursor;
    }
  }
  // 游标按对端机器记：各台的日志次序不同。
  const saveCursor = (group, machine, cursor) => lock(group, async () => {
    const { peerCursors } = await store.meta(group);
    if (peerCursors[machine] !== cursor) await store.setMeta(group, { peerCursors: { ...peerCursors, [machine]: cursor } });
  });

  // ---- 本人各台之间 ----------------------------------------------------------------------------------------------------
  // 先收别台搬来的，再把本机新入账的搬出去；空间里只有这一台就不写。
  async function replicate() {
    const from = store, owner = root;
    if (!from) return;
    const op = writer(owner);
    const siblings = (await coda.list(MACHINE)).length > 1;
    if (scan) {
      const full = now() >= fullAt;
      scan = false;
      try {
        await carry.read(owner, async (group, records) => {
          const statuses = [];
          // 资格事件先收：一批里内容再多，也不会因等前置挤出待决池。
          const rank = record => (MEMBERSHIP.has(record.body.type) ? 0 : 1), order = records.map((record, index) => ({ record, index })).sort((a, b) => rank(a.record) - rank(b.record) || a.record.version - b.record.version);
          for (let start = 0; start < order.length; start += MAX_EVENTS) {
            op.check();
            const part = order.slice(start, start + MAX_EVENTS), had = await Promise.all(part.map(({ record }) => from.has(group, eventHash(record))));
            const wanted = part.filter((_, index) => !had[index]), results = wanted.length ? await receive(group, wanted.map(({ record }) => record), op) : [];
            part.forEach(({ index }, at) => { if (had[at]) statuses[index] = 'duplicate'; });
            wanted.forEach(({ index }, at) => { statuses[index] = results[at].status; });
          }
          if (from === store) await recoverInvites(from, owner, group, undelivered);
          return statuses;
        }, { full });
        if (full) {
          fullAt = now() + FULL_SCAN;
          if (fullTimer !== null) clearTimer(fullTimer);
          fullTimer = null;
        }
        if (siblings) fullTimer ??= setTimer(() => { fullTimer = null; scan = true; reconcileSoon(); }, FULL_SCAN);
        fullTimer?.unref?.();
      } catch (e) { scan = true; throw e; }
    }
    if (!siblings) return;
    for (const group of known) if (await from.entered(group, owner)) await carry.write(owner, group, from.exportEvents, () => !stopped && from === store);
  }

  // ---- 名片与拨好友 ----------------------------------------------------------------------------------------------------
  // 本机名片：目录里已是这个记录 ID 就不重发。
  async function announce() {
    const read = await coda.query(ACCORD, 'records', { kind: ENDPOINT_KIND, author: self(), id: SYNC_KEY });
    if (!read?.records?.some(record => record.author === self() && record.body?.syncRecordId === syncRecordId && record.body.groups === EVENT_VERSION)) {
      await coda.call(ACCORD, 'publish', { kind: ENDPOINT_KIND, id: SYNC_KEY, signer: 'machine', audience: ['public'], body: { v: 1, syncRecordId, groups: EVENT_VERSION } });
    }
    announced = true;
  }
  // 发名片；发不出去就按 1 秒起翻倍、封顶 60 秒退避重发，直到发出去或停止（Accord 变化时也会再试一次）。
  async function announceOrRetry() {
    try {
      await announce();
      if (announceTimer !== null) clearTimer(announceTimer);
      announceTimer = null;
    } catch {
      if (stopped || announceTimer !== null) return;
      announceTimer = setTimer(() => { announceTimer = null; if (!announced) announceOrRetry(); }, Math.min(RETRY_FIRST * 2 ** announceAttempts++, RETRY_MAX));
    }
  }
  // 好友这台机器的同步记录 ID，读它机器钥匙签的名片；还没读到或对方是旧版为 null，不记下、下次再读。
  async function endpointOf({ machine }) {
    if (endpoints.has(machine)) return endpoints.get(machine);
    const read = await coda.query(ACCORD, 'records', { kind: ENDPOINT_KIND, author: machine, id: SYNC_KEY });
    const { syncRecordId: id, groups } = read?.records?.find(record => record.author === machine)?.body ?? {};
    const known = typeof id === 'string' && UUID.test(id);
    if (known && !(groups >= EVENT_VERSION)) outdated.add(machine); else outdated.delete(machine);
    if (!known || outdated.has(machine)) return null;
    endpoints.set(machine, id);
    return id;
  }
  // 这几条通道通向的机器已知都是旧版（读得到名片，但不认现在的群事件格式）。只看已经读到的，不等查询。
  const allOutdated = peers => peers.length > 0 && peers.every(peer => outdated.has(peer.machine));
  // 后台把可邀请的好友的名片都读一遍；不登记在 background，查询卡住也不拖住停止。
  function readCards() {
    for (const { machine } of invitees(view)) endpointOf({ machine }).catch(() => {});
  }
  // 等 promise，但 signal 一响就先拒绝：名片查询等不可中止的等待不拖住停止、退群、拉黑。
  function abortable(promise, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(signal.reason); return; }
      const onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }
  // 准备、查名片、开流三步都受 signal 与停止约束：停止后不再开新流。
  // `ready`：查完名片、开流之前最后复核一次（抛出即不开流）。
  async function dial(peer, name, { search, body, signal, ready }) {
    if (stopped) throw new Error('群引擎已停止');
    const id = await abortable(endpointOf(peer), signal);
    if (ready) await abortable(ready(), signal);
    if (stopped || signal.aborted) throw signal.reason ?? new Error('群引擎已停止');
    if (!id) throw Object.assign(new Error('好友还没有公布群同步名片'), { code: NO_ENDPOINT });
    const suffix = `/${[peer.channel, peer.scope, GROUP_SYNC, id].map(encodeURIComponent).join('/')}/streams/${name}`;
    return coda.openStream(ACCORD, 'friend', { suffix, ...(search ? { search } : {}), ...(signal ? { signal } : {}),
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
  }
  async function post(peer, name, body, signal, ready) {
    const response = await dial(peer, name, { body, signal, ready });
    return { status: response.status, value: await response.json().catch(() => null) };
  }
  // 不挂在常规同步上的出站 POST（投邀请、入群推 join、退群通知）：拉黑、停止时中止，退群时中止 `notice` 以外的；给了 `timeout` 就到点中止。
  async function send(group, peer, name, body, { timeout, notice = false, ready } = {}) {
    const one = { group, peer, notice, ctrl: new AbortController(), timer: null };
    inflight.add(one);
    if (timeout) one.timer = setTimer(() => one.ctrl.abort(), timeout);
    try { return await post(peer, name, body, one.ctrl.signal, ready); } finally {
      inflight.delete(one);
      if (one.timer !== null) clearTimer(one.timer);
    }
  }
  const abortSends = test => { for (const one of [...inflight]) if (test(one)) one.ctrl.abort(); };
  // 本机新签的事件向已连上的群友推一遍；对方不在就算了，它重连 pull 时补齐。
  function pushOut(group, events) {
    const task = Promise.allSettled([...links.values()].filter(link => link.group === group)
      .map(link => post(link.peer, 'sync', { op: 'push', group, events }, link.ctrl.signal)));
    track(task);
    return task;
  }

  // 一条出站同步：先 pull 补齐，再挂 events 长读；断了按 1 秒起翻倍、封顶 60 秒退避重连，`end()` 立即停下。
  function ensureLink(group, peer) {
    const key = `${group}\n${peer.machine}`, old = links.get(key);
    if (stopped) return;
    if (old && old.peer.author === peer.author && old.peer.channel === peer.channel && old.peer.scope === peer.scope) return;
    old?.end();
    const link = { key, group, peer, ctrl: new AbortController(), timer: null, attempts: 0, wake: null, missing: false, synced: false };
    // 退避中立即重试（名片刚到）；end 再加上中止。
    link.retry = () => {
      if (link.timer !== null) clearTimer(link.timer);
      link.timer = null;
      link.wake?.();
    };
    link.end = () => {
      link.ctrl.abort();
      link.retry();
      if (links.get(key) === link) links.delete(key);
    };
    links.set(key, link);
    track(run(link));
  }
  async function run(link) {
    const { signal } = link.ctrl;
    while (!signal.aborted) {
      try {
        await pull(link);
        link.synced = true;
        link.attempts = 0;
        await follow(link);
        link.missing = false;
      } catch (e) { link.synced = false; link.missing = e?.code === NO_ENDPOINT; }
      if (signal.aborted) break;
      const delay = Math.min(RETRY_FIRST * 2 ** link.attempts++, RETRY_MAX);
      await new Promise(resolve => { link.wake = resolve; link.timer = setTimer(() => { link.timer = null; resolve(); }, delay); });
    }
  }
  async function pull(link) {
    const { group, peer, ctrl: { signal } } = link;
    let introduced = false;
    for (;;) {
      const after = (await store.meta(group)).peerCursors[peer.machine];
      const { status, value } = await post(peer, 'sync', { op: 'pull', group, ...(after ? { after } : {}), limit: PAGE }, signal);
      // 对方还不认本机在籍（join 没送到）：把本人的入群证明推过去再拉一次。
      if (status === 403 && !introduced) { introduced = true; await introduce(link); continue; }
      if (status !== 200 || !Array.isArray(value?.events)) throw new Error(`pull 被拒：${status}`);
      await receive(group, [...value.events, ...Object.values(value.neighbors ?? {})]);
      if (typeof value.nextCursor === 'string') await saveCursor(group, peer.machine, value.nextCursor);
      if (!value.hasMore) return;
    }
  }
  async function introduce(link) {
    const from = store;
    if (!await from.entered(link.group, root)) return;
    const mine = (await from.info(link.group)).neighbors.filter(record => record.author === root && signerOf(record) === self());
    await post(link.peer, 'sync', { op: 'push', group: link.group, events: qualification(await allEvents(link.group, from), root), neighbors: mine }, link.ctrl.signal);
  }
  async function follow(link) {
    const { group, peer, ctrl: { signal } } = link;
    const after = (await store.meta(group)).peerCursors[peer.machine];
    const response = await dial(peer, 'events', { search: `?group=${encodeURIComponent(group)}${after ? `&after=${after}` : ''}`, signal });
    if (response.status !== 200) { await response.body?.cancel().catch(() => {}); throw new Error(`events 被拒：${response.status}`); }
    for await (const frame of coda.frames.read(response.body, { maxBytes: MAX_FRAME_BYTES })) {
      await receive(group, [...(Array.isArray(frame.events) ? frame.events : []), ...Object.values(frame.neighbors ?? {})]);
      if (typeof frame.cursor === 'string') await saveCursor(group, peer.machine, frame.cursor);
    }
  }

  // 同步循环与后台投递登记在 background：stop() 等它们收尾（落盘写完；它们受停止信号约束，不会被名片查询拖住）。
  const track = task => { background.add(task); task.finally(() => background.delete(task)); };
  // 送不到的邀请与退群通知、没收回成的附件：60 秒后再对齐一遍（Accord 变化、重启也会补）。
  function retryLater() {
    if (!stopped && retryTimer === null) retryTimer = setTimer(() => { retryTimer = null; reconcileSoon(); }, RETRY_MAX);
  }
  // 把 admit 与邀请人的入群证明交给受邀人，他的哪台机器收下都行；都送不到就留着再试，确定性拒收的不再投。
  async function deliver(hash, one, peers) {
    const from = store;
    if (delivering.has(hash)) return;
    delivering.add(hash);
    let waiting = false;
    try {
      const events = qualification(await allEvents(one.group, from), root, [hash]);
      if (from !== store) return;
      for (const peer of peers) {
        try {
          const { status } = await send(one.group, peer, 'invite', { group: one.group, events, admitHash: hash }, { timeout: INVITE_TIMEOUT });
          if (status === 200) { waiting = false; break; }
          waiting ||= !refused(status);
        } catch { waiting = true; }
      }
      if (!waiting && from === store) {
        undelivered.delete(hash);
        concludedInvites.add(hash);
      }
    } catch { waiting = true; } finally { delivering.delete(hash); }
    if (waiting) retryLater();
  }
  // 找回还没生效的本人 admit（重启后，或本人另一台签的）：没被用过，受邀人不在籍、那之后也没入过群。
  async function recoverInvites(from, owner, group, into) {
    if (!isMember(await from.info(group), owner)) return;
    for (const record of await allEvents(group, from)) {
      const { body } = record, hash = eventHash(record);
      if (record.author !== owner || body.type !== 'admit' || await from.consumed(group, hash) || await from.enteredAt(group, body.invitee) > record.version) continue;
      if (!concludedInvites.has(hash) && !into.has(hash)) into.set(hash, { group, invitee: body.invitee });
    }
  }
  // 本人退了群 `group`（`closed` 是刚结束的各期任期哈希）：记下要告诉谁、停掉这个群的全部同步与在途请求、收回附件供应。须在群锁里调。
  // 每一步都尽力做完，有失败的最后抛出第一个。
  async function departed(group, closed, from, owner) {
    const errors = [], attempt = run => run().catch(e => { errors.push(e); });
    if (from === store) {
      // 联系人取自此刻（还是这个身份）的 Accord 视图，下面等读写时可能已换绑。
      const reach = carriers(view);
      tunnels.endGroup(group);
      for (const link of [...links.values()]) if (link.group === group) link.end();
      for (const sub of [...subscribers]) if (sub.group === group) sub.close();
      abortSends(one => one.group === group && !one.notice);
      for (const [hash, one] of undelivered) if (one.group === group) undelivered.delete(hash);
      await attempt(async () => {
        const info = await from.info(group), leaveHash = (await allEvents(group, from)).filter(one => one.author === owner && one.body.type === 'leave').map(eventHash).at(-1);
        const peers = reach.filter(peer => isMember(info, peer.author));
        try { await from.setMeta(group, { pendingLeavePeers: peers.map(({ author, machine }) => ({ author, machine, leaveHash })) }); } catch (e) {
          // 没记下要告诉谁：连得上的先投一次，只以退群的那个身份投，已换绑就不投。
          for (const peer of peers) track(notifyLeave(group, peer, leaveHash, from, owner));
          throw e;
        }
      });
    }
    // 退群已生效：只收回刚结束的各期附件供应（同机另一个人身份在同群的不动），正文留着。
    for (const termHash of closed) await attempt(() => attachments.revokeGroup(group, termHash));
    reconcileSoon();
    if (errors.length) throw errors[0];
  }
  // 把本人退群（连同入群证明，对端漏了前面的也能当场收下）推给一位还没确认收到的群友；对端答 200 且其中的退群都是 accepted / duplicate
  // 才从 pendingLeavePeers 划掉，否则稍后再试。又入了群的不投。`from`、`owner` 是退群的那份账本与个人身份，引擎或宿主已换绑就不投。
  async function notifyLeave(group, peer, leaveHash, from = store, owner = root) {
    const key = `${group}\n${peer.machine}`;
    if (from !== store || leaving.has(key)) return;
    leaving.add(key);
    try {
      if (await from.term(group, owner)) return;
      const events = qualification(await allEvents(group, from), owner);
      // 宿主可能已换绑、引擎还没收到通知：开流前按 Accord 实时核对，不以别的身份推这条退群。
      const ready = async () => {
        if (from !== store || accordView(await coda.get(ACCORD)).selfRoot !== owner) throw fail('invalid_state', '个人身份已切换，不再以新身份补投退群');
      };
      const { status, value } = await send(group, peer, 'sync', { op: 'push', group, events }, { timeout: LEAVE_NOTICE, notice: true, ready });
      const told = events.flatMap((one, index) => (one.author === owner && one.body.type === 'leave' ? [value?.results?.[index]] : []));
      if (status === 200 && told.length && told.every(result => result === 'accepted' || result === 'duplicate')) {
        await lock(group, async () => {
          const { pendingLeavePeers } = await from.meta(group);
          if (from === store) await from.setMeta(group, { pendingLeavePeers: pendingLeavePeers.filter(one => one.machine !== peer.machine || one.leaveHash !== leaveHash) });
        });
        return;
      }
    } catch {} finally { leaving.delete(key); }
    retryLater();
  }

  // ---- 对齐：每个在籍的群连上能搬运的群友、刷新邻居快照、补投邀请；不该连的断开 -----------------------------------------
  async function reconcile() {
    for (const [context, owner] of unclaimed) { unclaimed.delete(context); reclaimSoon(context, owner); }
    if (!store) return;
    try { await replicate(); } catch { retryLater(); }
    if (!store) return;
    const reach = carriers(view), wanted = new Set(), terms = new Map();
    for (const group of known) {
      const info = await store.info(group);
      if (isMember(info, root)) terms.set(group, (await store.term(group, root)).hash);
      else {
        for (const target of (await store.meta(group)).pendingLeavePeers) {
          const peer = reach.find(each => each.author === target.author && each.machine === target.machine);
          if (peer) track(notifyLeave(group, peer, target.leaveHash));
        }
        continue;
      }
      const peers = [...new Map(reach.filter(peer => isMember(info, peer.author)).map(peer => [peer.machine, peer])).values()];
      for (const peer of peers) { wanted.add(`${group}\n${peer.machine}`); ensureLink(group, peer); }
      await refreshNeighbors(group, info, peers);
      for (const [hash, one] of undelivered) {
        if (one.group !== group) continue;
        if (isMember(info, one.invitee)) { undelivered.delete(hash); continue; }
        const to = reach.filter(each => each.author === one.invitee);
        if (to.length) track(deliver(hash, one, to));
      }
    }
    for (const [key, link] of links) if (!wanted.has(key)) link.end();
    tunnels.setTerms(terms);
    await sweepFriends();
  }
  function reconcileSoon() {
    again = true;
    reconciling ??= (async () => {
      while (again && !stopped) {
        again = false;
        try { await reconcile(); } catch {}
      }
      reconciling = null;
    })();
    return reconciling;
  }

  // ---- 群内加好友 ------------------------------------------------------------------------------------------------------
  // 出站申请（C 端，带一次性收件私钥）：pending 等对方回邀请 → connecting 收到邀请、在后台接入与互认（失败且没过期就留着私钥再试）→ settled；
  // 另有 expired、conflict（接入撞上没认证对方的同名通道）、superseded（同时申请让给对方）、failed（没发出去），都经 closeOutgoingRequest 销毁私钥。
  // 入站申请（A 端）：pending 待审 → invited 已回邀请 → settled 互认完成；另有 dismissed、expired、superseded。
  // 同时申请按个人公钥 ASCII 字典序仲裁：小者签发邀请、大者接入通道，只建一条通道。
  const live = async () => accordView(await coda.get(ACCORD));
  const openOut = (one, at) => OPEN_OUT.has(one.status) && Object.hasOwn(one, 'recipientPrivateKey') && outDeadline(one) > at;
  // 宿主答 invalid_input 的原件按验不过算，其余失败抛出（下一轮再验）。
  async function requestSigner(record) {
    try { return await accord.verifyRequest(record); } catch (e) { if (e?.code === 'invalid_input') return null; throw e; }
  }

  // 一条申请所属的群里，本人与对方此刻都还在籍、对方没被拉黑：失去群籍的旧群申请不参与仲裁。
  async function stillShared(group, author, machine) {
    const info = await store.info(group);
    return isMember(info, root) && isMember(info, author) && !blockedPeer({ author, machine });
  }
  async function findShared(requests, test, peerOf) {
    for (const one of Object.values(requests)) if (test(one) && await stillShared(one.group, ...peerOf(one))) return one;
    return null;
  }

  // 收到发给本人本机的 friend-request：解开、逐项核对内层原件（含代签证书此刻在有效期 ±300 秒内）并经宿主验签，通过才记为待审；不合格的静默忽略。
  // 返回 true 表示这条处理完了（收下或忽略），不用再看。
  async function takeRequest(group, info, { author, body }, signer) {
    const at = now(), requester = { author, machine: signer };
    if (!isMember(info, author) || blockedPeer(requester) || body.expires <= at) return true;
    if ((await store.incomingRequests())[body.requestId]) return true;
    const key = await store.inboxKey();
    let inner;
    try {
      inner = openFriendRequest(body.sealedRequest, { group, termHash: body.termHash, requester: author, target: root, requestId: body.requestId, inboxPublicKey: key.publicKey }, key.privateKey);
      const parsed = validateFriendInviteRequestRecord(inner, { now: at });
      if (parsed.expectedAuthor !== author || parsed.requestId !== body.requestId || inner.cert?.key !== requester.machine
        || parsed.issuerAuthor !== root || parsed.issuerMachineKey !== self() || parsed.expires !== body.expires) return true;
    } catch { return true; }
    if (!(await requestSigner(inner)) || knownDirectFriend(view, author, requester.machine)) return true;
    // 撞上本人发给对方、还在等邀请、所属群仍共享的申请：本人公钥小就当签发方（先记下这条待审，再关掉自己的申请），大就当接入方（这条只记为已让出）。
    const mine = await findShared(await store.outgoingRequests(), one => one.targetAuthor === author && one.targetMachineKey === requester.machine && openOut(one, at),
      one => [one.targetAuthor, one.targetMachineKey]);
    const wins = mine?.status === 'pending' && root < author;
    await store.saveIncomingRequest({ requestId: body.requestId, group, requester: author, requesterMachineKey: requester.machine, requestRecord: inner, expires: body.expires,
      status: mine && !wins ? 'superseded' : 'pending' });
    if (wins) await store.closeOutgoingRequest(mine.requestId, 'superseded');
    emit(group);
    return true;
  }

  // 收到回给本人的 friend-invite：对上本人还持有私钥的申请、核对封套 header 并解开，交给后台接入互认；返回 true 表示不用再看。
  async function takeInvite(group, info, { author, body }, signer) {
    const at = now();
    if (!isMember(info, author) || blockedPeer({ author, machine: signer })) return true;
    const pending = (await store.outgoingRequests())[body.requestId];
    if (!pending || pending.group !== group || pending.targetAuthor !== author || pending.targetMachineKey !== signer || !openOut(pending, at)) return true;
    const { header } = body.envelope, issuerMachine = info.neighbors.find(record => record.author === author && signerOf(record) === signer)?.body.machineId;
    // issuerMachine 是签发后端的 Coda 机器 ID（不是机器钥匙）：须有；对方邻居快照报过机器 ID 的还须相同。
    if (header.v !== 1 || header.requestId !== pending.requestId || header.expectedAuthor !== root || header.issuerAuthor !== author
      || header.recipientPublicKey !== pending.recipientPublicKey || header.expires <= at || typeof header.issuerMachine !== 'string' || !header.issuerMachine
      || (issuerMachine && header.issuerMachine !== issuerMachine)) return true;
    let plaintext;
    try { plaintext = openFriendInviteEnvelope(body.envelope, pending.recipientPrivateKey); } catch { return true; }
    if ((retryAt.get(pending.requestId) ?? 0) > at) retryLater();
    else upgrade(pending, header.expires, plaintext);
    return false;
  }

  // 后台把出站申请接成直连好友：先记下 connecting 与邀请到期时刻；已互认就直接结案；否则 accept（撞上 conflict 只在已有通道确实认证对方时结案，从不 remove）
  // 再 handshake，互认成功才结案、销毁私钥并刷新邻居快照；其余失败留着私钥与 connecting，稍后（或重启、Accord 变化时）再试。同一 linkId 一次只跑一条。
  function upgrade(pending, inviteExpires, plaintext) {
    const { requestId, group, targetAuthor: target, targetMachineKey: machine } = pending, linkId = linkIdOf(target);
    if (stopped || upgrading.has(linkId)) return;
    upgrading.add(linkId);
    track((async () => {
      try {
        if (pending.status !== 'connecting' || pending.inviteExpires !== inviteExpires) await store.saveOutgoingRequest({ requestId, status: 'connecting', inviteExpires });
        if (!activeDirectFriend(await live(), target, machine)) {
          let node = pending.node;
          if (!node) {
            try {
              ({ node } = await accord.accept({ linkId, scope: plaintext.scope, control: plaintext.control, authKey: plaintext.authKey,
                peerNode: plaintext.peerNode, bindingToken: plaintext.bindingToken, expectedAuthor: target, inviteExpires }));
            } catch (e) {
              if (e?.code !== 'conflict') throw e;
              if (!activeDirectFriend(await live(), target, machine)) {
                await store.saveOutgoingRequest({ requestId, error: String(e.message ?? 'conflict') });
                await store.closeOutgoingRequest(requestId, 'conflict');
                emit(group);
                return;
              }
            }
            if (node) await store.saveOutgoingRequest({ requestId, node });
          }
          if (node) {
            const shaken = await accord.handshake({ node, peerNode: plaintext.peerNode, expectedAuthor: target });
            // 这条通道此刻须绑定在对方本人、且是申请时那台机器上，才算互认完成。
            const bound = (await live()).friends.find(f => f.node === (shaken.node ?? node));
            if (shaken.author !== target || bound?.bound !== true || bound.author !== target || bound.machine !== machine || bound.conflict) throw new Error('互认出的身份或机器不是群里的对方');
          }
        }
        await store.closeOutgoingRequest(requestId, 'settled');
        retryAt.delete(requestId);
        emit(group);
        await adoptSoon(await coda.get(ACCORD));
      } catch {
        retryAt.set(requestId, now() + RETRY_MAX);
        retryLater();
      } finally { upgrading.delete(linkId); }
    })());
  }

  function scheduleExpiry(at) {
    if (expiryTimer !== null) clearTimer(expiryTimer);
    expiryTimer = null;
    if (stopped || at === Infinity) return;
    expiryTimer = setTimer(() => { expiryTimer = null; reconcileSoon(); }, Math.max(0, at - now()));
    expiryTimer?.unref?.();
  }

  // 启动时按 requestId 对照私密状态与本人的群日志，补上中断留下的不一致：落盘了申请、却没追加出 friend-request 的出站申请关掉
  // （销毁私钥，可重新申请）；已追加本人 friend-invite、却还记着待审的入站申请推进为 invited（不重复审批）。
  async function recoverFriendAdds(from, owner) {
    const issued = new Set();
    for (const group of await from.groups()) {
      for (const { record } of await from.friendEvents(group)) if (record.author === owner) issued.add(`${record.body.type}\n${group}\n${record.body.requestId}`);
    }
    for (const one of Object.values(await from.outgoingRequests())) {
      if (one.status === 'pending' && Object.hasOwn(one, 'recipientPrivateKey') && !issued.has(`friend-request\n${one.group}\n${one.requestId}`)) await from.closeOutgoingRequest(one.requestId, 'failed');
    }
    for (const one of Object.values(await from.incomingRequests())) {
      if (one.status === 'pending' && issued.has(`friend-invite\n${one.group}\n${one.requestId}`)) await from.saveIncomingRequest({ requestId: one.requestId, status: 'invited' });
    }
  }

  // 每轮对齐的收尾：过期的申请结案（销毁私钥）、已互认为直连好友的申请结案、补完同一对作者两个方向都还开着的仲裁，
  // 再扫各群发给本人的加好友事件；出口按最近一条未结申请的到期时刻重排定时器，中途失败或有加好友事件暂时处理不了（宿主验签、落盘临时失败）
  // 就隔 SWEEP_RETRY 再来一次。
  async function sweepFriends() {
    const at = now();
    let next = at + SWEEP_RETRY;
    try {
      const retry = await settleFriends(at);
      const deadlines = [...Object.values(await store.outgoingRequests()).filter(one => Object.hasOwn(one, 'recipientPrivateKey')).map(outDeadline),
        ...Object.values(await store.incomingRequests()).filter(one => OPEN_IN.has(one.status)).map(inDeadline)].filter(deadline => deadline > at);
      next = Math.min(retry ? at + SWEEP_RETRY : Infinity, ...deadlines);
    } finally { scheduleExpiry(next); }
  }
  // 给 true 表示有加好友事件这轮暂时处理不了，要早点再扫。
  async function settleFriends(at) {
    let retry = false;
    for (const one of Object.values(await store.outgoingRequests())) {
      if (!Object.hasOwn(one, 'recipientPrivateKey') || upgrading.has(linkIdOf(one.targetAuthor))) continue;
      const status = outDeadline(one) <= at ? 'expired' : knownDirectFriend(view, one.targetAuthor, one.targetMachineKey) ? 'settled' : null;
      if (!status) continue;
      await store.closeOutgoingRequest(one.requestId, status);
      emit(one.group);
    }
    for (const one of Object.values(await store.incomingRequests())) {
      if (!OPEN_IN.has(one.status)) continue;
      const status = inDeadline(one) <= at ? 'expired' : knownDirectFriend(view, one.requester, one.requesterMachineKey) ? 'settled' : null;
      if (!status) continue;
      await store.saveIncomingRequest({ requestId: one.requestId, status });
      emit(one.group);
    }
    // 仲裁收尾（某一方向落盘中断后补完）：对方的待审申请与本人发给对方的在途申请并存时，本人公钥小就关掉自己的、大就让出对方的。
    for (const one of Object.values(await store.incomingRequests())) {
      if (one.status !== 'pending' || inDeadline(one) <= at || !(await stillShared(one.group, one.requester, one.requesterMachineKey))) continue;
      const mine = await findShared(await store.outgoingRequests(), out => out.targetAuthor === one.requester && out.targetMachineKey === one.requesterMachineKey && openOut(out, at),
        out => [out.targetAuthor, out.targetMachineKey]);
      if (!mine) continue;
      if (root > one.requester) await store.saveIncomingRequest({ requestId: one.requestId, status: 'superseded' });
      else if (mine.status === 'pending') await store.closeOutgoingRequest(mine.requestId, 'superseded');
      else continue;
      emit(one.group);
    }
    for (const group of known) {
      const info = await store.info(group);
      if (!isMember(info, root)) continue;
      for (const { record, hash } of await store.friendEvents(group, { blocked: view.blocked })) {
        if (seenFriend.has(hash) || record.author === root || record.body.to !== root) continue;
        try {
          const done = record.body.type === 'friend-request'
            ? record.body.toMachineKey !== self() || await takeRequest(group, info, record, signerOf(record))
            : await takeInvite(group, info, record, signerOf(record));
          if (done) seenFriend.add(hash);
        } catch { retry = true; }
      }
    }
    return retry;
  }

  // 收到的申请对本机此刻的资格：本人与申请人都在籍、申请人的个人公钥与机器钥匙都没拉黑；合格给 null，否则给原因。approvable 与摘要共用。
  function requesterProblem(info, one) {
    if (!isMember(info, root)) return '本机不是这个群的成员';
    if (!isMember(info, one.requester)) return '申请人已不是这个群的成员';
    return blockedPeer({ author: one.requester, machine: one.requesterMachineKey }) ? '申请人已被拉黑' : null;
  }
  // 待审申请此刻仍可同意：在籍、申请人仍在籍、没拉黑、还不是直连好友、没过期、内层原件仍有效。
  async function approvable(group, requestId) {
    const one = (await requireStore().incomingRequests())[requestId];
    if (!one || one.group !== group) throw fail('not_found', '没有这条好友申请');
    if (one.status !== 'pending') throw fail('invalid_state', '这条好友申请已处理');
    if (inDeadline(one) <= now()) throw fail('invalid_state', '这条好友申请已过期');
    const problem = requesterProblem(await store.info(group), one);
    if (problem) throw fail('invalid_state', problem);
    if (knownDirectFriend(view, one.requester, one.requesterMachineKey)) throw fail('invalid_state', '已经是直连好友');
    validateFriendInviteRequestRecord(one.requestRecord, { now: now() });
    return one;
  }
  // 摘要里一条申请对应的成员状态；已结案（settled、dismissed、superseded、failed）的不算。
  function requestStatus(one, at) {
    const open = { pending: one.outgoing ? 'outgoing' : 'incoming', connecting: 'connecting', invited: 'invited' }[one.status];
    if (open) return one.deadline <= at ? 'expired' : open;
    return one.status === 'expired' || (one.outgoing && one.status === 'conflict') ? one.status : null;
  }

  // 在群锁里对照本人的群日志：已签发过回给这条入站申请（同一申请人、同一一次性收件公钥）的本人 friend-invite（之前记 invited 时落盘失败）
  // 就补记为 invited，给那条邀请事件；没有给 null。
  async function issuedInvite(group, requestId) {
    const one = (await requireStore().incomingRequests())[requestId];
    if (one?.group !== group) return null;
    const found = (await store.friendEvents(group)).find(({ record: { author, body } }) => author === root && body.type === 'friend-invite' && body.requestId === requestId
      && body.to === one.requester && body.envelope.header.recipientPublicKey === one.requestRecord.body.recipientPublicKey);
    if (found && one.status === 'pending') await store.saveIncomingRequest({ requestId, status: 'invited' });
    return found?.record ?? null;
  }

  // 拉黑即断：涉及被拉黑钥匙的出站同步与入站长读立即结束。
  function cut() {
    for (const link of [...links.values()]) if (blockedPeer(link.peer)) link.end();
    for (const sub of [...subscribers]) if (blockedPeer(sub.peer)) sub.close();
    abortSends(one => blockedPeer(one.peer));
  }
  function closeAll() {
    tunnels.endAll();
    for (const link of [...links.values()]) link.end();
    for (const sub of [...subscribers]) sub.close();
    abortSends(() => true);
  }
  // 换上一份 Accord 快照；个人身份换了就整套重来。
  async function adopt(entry) {
    const rootBefore = root, nextView = accordView(entry);
    if (nextView.selfRoot !== root) {
      // 先在临时变量里把群目录与各群状态全部载入，成功了才连同新的 Accord 快照一并换上；失败就抛出，view、root 都不变，
      // 不出现旧群列表配新身份的混合状态，下次 Accord 变化再重来。
      const nextRoot = nextView.selfRoot, nextStore = nextRoot ? createGroupStore(stateDir, nextRoot, { now }) : null, nextKnown = [], nextInvites = new Map();
      const nextInbox = nextStore ? (await nextStore.inboxKey()).publicKey : null;
      if (nextStore) await recoverFriendAdds(nextStore, nextRoot);
      if (nextStore) for (const group of await nextStore.groups()) {
        nextKnown.push(group);
        await recoverInvites(nextStore, nextRoot, group, nextInvites);
      }
      view = nextView;
      closeAll();
      known.clear();
      undelivered.clear();
      concludedInvites.clear();
      carry.reset();
      fullAt = 0;
      root = nextRoot;
      store = nextStore;
      inbox = nextInbox;
      seenFriend.clear();
      retryAt.clear();
      for (const group of nextKnown) { known.add(group); reclaimSoon(group); }
      for (const [hash, one] of nextInvites) undelivered.set(hash, one);
    } else view = nextView;
    scan = true;
    unsigned.clear();
    endpoints.clear();
    readCards();
    if (!announced) await announceOrRetry();
    // 换了个人身份，本机的群随之变，通知监听重算（group 为 null：不指某个群）。
    if (root !== rootBefore) emit(null);
    cut();
    // 缺名片而在退避的同步，Accord 一变就补拨。
    for (const link of links.values()) if (link.missing) link.retry();
    await reconcileSoon();
  }
  const adoptSoon = entry => (adopting = adopting.then(() => stopped ? null : adopt(entry)).catch(() => {}));
  // Accord 变了：不再可对话的好友，单聊取件当场断开，不等上一轮对齐做完。
  function heard(entry) {
    if (!stopped) tunnels.setDirect(directPeers(entry).keys());
    return adoptSoon(entry);
  }

  // ---- 三条窄流 --------------------------------------------------------------------------------------------------------
  async function onInvite(request, ctx) {
    const peer = visitor(ctx.caller, view.blocked);
    if (!peer || !store) return refuse(403, '不接受这位好友的邀请');
    const { group, events, admitHash } = (await readJson(request)) ?? {};
    if (!isGroupId(group) || !Array.isArray(events) || events.length > MAX_EVENTS || typeof admitHash !== 'string') return refuse(400, '邀请不合法');
    if (isMember(await store.info(group), root)) return refuse(409, '本机已是这个群的成员');
    // 沙箱里验收邀请人的入群证明：只收资格事件，每条都过宿主验签。
    const sandbox = createGroupState(group), accepted = new Set(), originals = [];
    for (const record of events) {
      if (record?.kind !== GROUP_EVENT_KIND || !MEMBERSHIP.has(record.body?.type)) return refuse(400, '邀请只带资格事件');
      const signer = await verified(record);
      if (!signer) return refuse(400, '邀请里有事件验签不过');
      originals.push(originalOf(record));
      for (const one of sandbox.accept(originals.at(-1), signer).appended) accepted.add(one.hash);
    }
    const admit = originals.find(record => eventHash(record) === admitHash);
    if (!accepted.has(admitHash) || admit.body.type !== 'admit' || admit.body.invitee !== root
      || admit.author !== peer.author) return refuse(403, '这不是这位好友发给你的有效邀请');
    // 一封邀请只能用一次，本人在哪台机器上用过都算。
    if (await store.consumed(group, admitHash)) return refuse(409, '邀请已用过');
    await lock(group, async () => {
      const { pendingInvites } = await store.meta(group);
      if (pendingInvites[admitHash]) return;
      const entries = Object.entries({ ...pendingInvites, [admitHash]: { from: peer, title: sandbox.title(), events: originals, receivedAt: now() } });
      await store.setMeta(group, { pendingInvites: Object.fromEntries(entries.slice(-MAX_INVITES)) });
    });
    known.add(group);
    emit(group);
    return json(200, { ok: true });
  }

  async function onSync(request, ctx) {
    const peer = visitor(ctx.caller, view.blocked);
    if (!peer || !store) return refuse(403, '不与这位好友同步');
    const body = await readJson(request);
    if (!isGroupId(body?.group)) return refuse(400, '群 ID 不合法');
    const { group } = body, info = await store.info(group);
    if (!isMember(info, root)) return refuse(403, '本机不是这个群的成员');
    const active = isMember(info, peer.author);
    if (body.op === 'pull') {
      if (!active) return refuse(403, '来访者不是这个群的成员');
      let page;
      try { page = await store.exportEvents(group, { after: body.after, limit: body.limit ?? PAGE, blocked: view.blocked }); } catch (e) { return refuse(400, e.message); }
      return json(200, { events: page.events, nextCursor: page.nextCursor, hasMore: page.more, neighbors: visibleNeighbors(info) });
    }
    if (body.op !== 'push') return refuse(400, '未知的 op');
    if (!Array.isArray(body.events) || body.events.length > MAX_EVENTS || (body.neighbors !== undefined && !Array.isArray(body.neighbors))) return refuse(400, '推送不合法');
    const records = [...body.events, ...(body.neighbors ?? [])];
    if (active) return json(200, { results: (await receive(group, records)).map(result => result.status) });
    // 非成员自证群籍的窄通道：只收资格事件与它本人的邻居快照，夹带正文或别的、有一条验签不过都整批拒收；在本机状态的隔离副本上
    // 推演，确实让来访者本人在籍，才写入证明它所需的最小资格事件与它的邻居快照（判断与写入同在本群的串行里）；
    // 否则一条不写、不转发。
    const items = [], slots = [];
    for (const record of records) {
      if (record?.kind === GROUP_NEIGHBORS_KIND && record.author !== peer.author) { slots.push(-1); continue; }
      if (record?.kind !== GROUP_NEIGHBORS_KIND && !(record?.kind === GROUP_EVENT_KIND && MEMBERSHIP.has(record.body?.type))) return refuse(403, '非成员只能推资格事件');
      const signer = await verified(record);
      if (!signer) return refuse(403, '推来的事件验签不过');
      slots.push(items.push({ record: originalOf(record), signer }) - 1);
    }
    const results = await store.enter(group, items, peer);
    if (!results) return refuse(403, '这些资格事件不能让来访者入群');
    if (results.some(result => result.status === 'accepted')) changed(group);
    return json(200, { results: slots.map(index => index < 0 ? 'rejected' : results[index].status) });
  }

  async function onEvents(request, ctx) {
    const peer = visitor(ctx.caller, view.blocked), { group, after } = ctx.input;
    if (!peer || !store) return refuse(403, '不与这位好友同步');
    const allowed = info => isMember(info, root) && isMember(info, peer.author) && !blockedPeer(peer)
      && carriers(view).some(one => one.author === peer.author && one.machine === peer.machine);
    if (!allowed(await store.info(group))) return refuse(403, '双方须都是这个群的成员');
    const encoder = new TextEncoder(), sub = { group, peer, ended: false, wake() {}, close() {} };
    const body = new ReadableStream({
      start(controller) {
        let timer = null;
        const write = text => { try { controller.enqueue(encoder.encode(text)); } catch {} };
        const beat = () => { timer = setTimer(() => { write('\n'); beat(); }, heartbeatMs); };
        sub.close = () => { sub.ended = true; sub.wake(); };
        ctx.signal?.addEventListener('abort', sub.close, { once: true });
        subscribers.add(sub);
        write('\n');
        beat();
        (async () => {
          let cursor = after, shown = null;
          try {
            while (!sub.ended) {
              const woke = new Promise(resolve => { sub.wake = resolve; });
              const page = await store.exportEvents(group, { after: cursor, limit: PAGE, blocked: view.blocked });
              // 导出之后、写帧之前再看一次：流没关、双方仍在籍、来访者没被拉黑且仍是直连好友。
              const info = await store.info(group);
              if (sub.ended || !allowed(info)) break;
              const neighbors = visibleNeighbors(info), seen = JSON.stringify(neighbors);
              if (page.events.length || seen !== shown) write(`${JSON.stringify({ events: page.events, neighbors, cursor: page.nextCursor })}\n`);
              shown = seen;
              cursor = page.nextCursor ?? cursor;
              if (!page.more) await woke;
            }
          } catch {} finally {
            sub.ended = true;
            subscribers.delete(sub);
            clearTimer(timer);
            ctx.signal?.removeEventListener('abort', sub.close);
            try { controller.close(); } catch {}
          }
        })();
      },
      cancel() { sub.close(); },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
  }

  const presence = createPresence(coda, {
    kind: GROUP_SYNC, key: SYNC_KEY, now, setTimer, clearTimer,
    onChange: () => { scan = true; fullAt = 0; reconcileSoon(); emit(null); },
    onRecheck: () => emit(null),
  });

  // ---- 启动 ------------------------------------------------------------------------------------------------------------
  const handles = [];
  let watcher = null;
  async function stop() {
    stopped = true;
    await runAll([
      closeAll,
      () => tunnels.setDirect([]),
      () => watcher?.dispose(),
      () => presence.stop(),
      ...handles.map(handle => () => handle.dispose()),
      () => listeners.clear(),
      () => adopting,
      () => reconciling,
      closeAll,
      () => Promise.allSettled([...background]),
      () => attachments.close(),
      () => { for (const timer of [retryTimer, announceTimer, expiryTimer, fullTimer]) if (timer !== null) clearTimer(timer); retryTimer = announceTimer = expiryTimer = fullTimer = null; },
    ]);
  }
  try {
    ({ id: syncRecordId } = await coda.put({ kind: GROUP_SYNC, key: SYNC_KEY }, { spec: {} }));
    // 每登记成功一条就记下：后面哪一步失败，stop() 都能撤回已登记的。
    handles.push(await coda.stream(GROUP_SYNC, 'invite', onInvite));
    handles.push(await coda.stream(GROUP_SYNC, 'sync', onSync));
    handles.push(await coda.stream(GROUP_SYNC, 'events', onEvents));
    handles.push(await tunnels.serve());
    // 首次载入失败要让启动方知道，不吞成一张空的群列表。
    const entry = await coda.get(ACCORD), first = adopt(entry);
    tunnels.setDirect(directPeers(entry).keys());
    adopting = first.catch(() => {});
    await first;
    // 多了一台机器，或别台起停：该搬的搬，会话由谁发布重新算。
    await presence.start();
    watcher = await coda.watch(ACCORD.kind, change => heard(change.type === 'DELETED' ? null : change.entry), { id: ACCORD.id });
  } catch (e) {
    await stop().catch(error => console.error('[friend-chat] 群引擎启动失败后的回收出错：', error?.message ?? error));
    throw e;
  }

  const refresh = async () => heard(await coda.get(ACCORD));
  // 本机在 `group` 的本人当前任期 termHash；不在籍给 invalid_state。
  async function memberTerm(group) {
    const term = await requireStore().term(group, root);
    if (!term) throw fail('invalid_state', '本机不是这个群的成员');
    return term.hash;
  }
  /**
   * 群概况：`{ group, title, active, history（本地有过文本消息）, members: [{ author }], neighbors: { [author]: 他各台机器直连的群友[] }, size }`，邻居只列没被拉黑的；
   * size 是已入账的事件条数，同一个群在本人各台上条数多的较新。
   */
  async function getGroup(group) {
    const info = await requireStore().info(group), neighbors = {};
    for (const record of visibleNeighbors(info)) neighbors[record.author] = [...new Set([...neighbors[record.author] ?? [], ...record.body.peers.map(peer => peer.author)])].sort();
    return { group, title: info.title, active: isMember(info, root), history: info.texts > 0, members: info.members, neighbors, size: info.size };
  }

  return {
    /** 建群：本机签 create，群 ID 由本人、本机机器钥匙与随机 nonce 派生。 */
    async createGroup({ title } = {}, expectedRoot) {
      const op = writer(expectedRoot);
      const nonce = randomBytes(16).toString('hex'), group = deriveGroupId(op.owner, self(), nonce);
      await lock(group, () => signMembership(group, 'create', { nonce, title }, op));
      await op.from.setMeta(group, {});
      // 首张邻居快照（带收件公钥）随即签出，没有邻居也发。
      await reconcileSoon();
      return { group };
    },

    /**
     * 邀请好友 `{ author }`（只认人）：签 admit、落盘、登记待投递后立即返回；经 POST invite 投给他连得到的机器在后台进行，送不到留着，之后补投。
     * 他连得到的机器都是旧版插件时不签。
     */
    async inviteFriend(group, { author } = {}, expectedRoot) {
      const op = writer(expectedRoot), peers = () => carriers(view).filter(peer => peer.author === author);
      const one = await lock(group, async () => {
        op.check();
        const info = await op.from.info(group);
        if (!isMember(info, op.owner)) throw fail('invalid_state', '本机不是这个群的成员');
        if (isMember(info, author)) throw fail('invalid_state', '对方已是群成员');
        if (view.blocked.has(author)) throw fail('invalid_input', '对方已被拉黑');
        if (allOutdated(peers())) throw fail('invalid_state', OUTDATED);
        const hash = eventHash(await signMembership(group, 'admit', { invitee: author }, op)), entry = { group, invitee: author };
        if (op.from === store) undelivered.set(hash, entry);
        return { hash, entry };
      });
      if (op.from === store && peers().length) track(deliver(one.hash, one.entry, peers()));
      return { admitHash: one.hash };
    },
    /** 此刻能邀请的好友（按人合并各条通道）：`[{ author, outdated }]`，outdated 是他连得到的机器都是旧版插件，要先升级。 */
    listInvitees() {
      const channels = invitees(view), people = [...new Set(channels.map(one => one.author))];
      return people.map(author => ({ author, outdated: allOutdated(channels.filter(one => one.author === author)) }));
    },

    /** 同意待处理邀请：邀请人的入群证明入账、本人签 join、签初始邻居快照后立即返回；推给邀请人、与同群直连好友同步补齐历史在后台进行。 */
    async acceptInvite(group, expectedRoot, selected) {
      const op = writer(expectedRoot), { from, owner } = op;
      const { invite } = await lock(group, async () => {
        op.check();
        const { pendingInvites } = await from.meta(group);
        if (isMember(await from.info(group), owner)) throw fail('invalid_state', '本机已是这个群的成员');
        // 复核：已在别处用过的清掉。
        const kept = [];
        for (const [hash, one] of Object.entries(pendingInvites)) if (one.declined || !await from.consumed(group, hash)) kept.push([hash, one]);
        await op.verify();
        let partial = kept.length < Object.keys(pendingInvites).length;
        if (partial) await from.setMeta(group, { pendingInvites: Object.fromEntries(kept) });
        const [admitHash, pending] = kept.filter(([hash, one]) => !one.declined && (selected === undefined || hash === selected)).at(-1) ?? [];
        try {
          if (!pending) throw fail('invalid_state', '没有这个群的待处理邀请');
          const results = await receive(group, pending.events, op);
          partial ||= results.some(one => ['accepted', 'pending'].includes(one.status));
          await signMembership(group, 'join', { admitHash }, op);
          await from.setMeta(group, { pendingInvites: {}, pendingLeavePeers: [] });
          return { invite: pending };
        } catch (e) {
          // 清理过旧邀请或已导入入群证明，后续签发失败也不能声称什么都没写。
          if (partial && e.effects === 'none') throw coda.error(e.code, e.message, { effects: 'some' });
          throw e;
        }
      });
      const info = await from.info(group);
      await refreshNeighbors(group, info, carriers(view).filter(peer => isMember(info, peer.author)), from);
      // 推不到也不要紧：同步连上邀请人时被拒会再把入群证明推过去。
      track((async () => {
        const neighbors = (await from.info(group)).neighbors.filter(one => one.author === owner && signerOf(one) === self()), events = qualification(await allEvents(group, from), owner);
        if (from === store) await send(group, invite.from, 'sync', { op: 'push', group, events, neighbors });
      })().catch(() => {}));
      reconcileSoon();
      return { group };
    },

    /** 拒绝邀请：记下拒过，同一条邀请再投来不再列出。 */
    async declineInvite(group, expectedRoot, selected) {
      const op = writer(expectedRoot);
      await lock(group, async () => {
        const pendingInvites = { ...(await op.from.meta(group)).pendingInvites };
        if (selected !== undefined && (!Object.hasOwn(pendingInvites, selected) || pendingInvites[selected].declined ||
          await op.from.consumed(group, selected))) throw fail('invalid_state', '这封邀请已失效，请刷新后重新核对');
        await op.verify();
        for (const hash of selected === undefined ? Object.keys(pendingInvites) : [selected]) pendingInvites[hash] = { declined: true, at: now() };
        await op.from.setMeta(group, { pendingInvites });
      });
      if (op.from === store) emit(group);
    },

    /**
     * 发一条消息；带 `attachments`（附件描述）时 `text` 是代写文字、`caption` 是附言（见 attachmentContent），不收 `parts`。
     * `replyTo`、`mentions` 随它一起签；带 `about` 的是撤回或回应，`text` 不用给。`call` 是这次 post 调用的标记，签进事件，之后 postedMessage 认得出来。
     */
    async sendText(group, text, parts, { attachments, caption, replyTo, mentions, about, call } = {}) {
      if (parts && attachments) throw fail('invalid_input', '附件不能与其他片段混在一条消息里');
      const links = linksOf({ replyTo, mentions });
      const content = about ? { text: changeText(about), about } : attachments ? attachmentContent({ text, caption, attachments, links }) : { text, ...(parts ? { parts } : {}), ...links };
      const record = await lock(group, () => signContent(group, 'text', { ...content, ...(call ? { call } : {}) })), hash = eventHash(record);
      pushOut(group, [record]);
      return { id: record.id, hash, cursor: messageCursor(record.version, hash) };
    },

    /** 本机那次 post 调用 `call` 已经签出入账的消息 `{ id, cursor }`，没有为 null。 */
    postedMessage: (group, call) => requireStore().posted(group, root, call),
    /** 本机要发的变更或引用 `{ about?, replyTo? }` 核对目标，见 interactions.mjs 的 check。 */
    checkInteraction: (group, request) => requireStore().check(group, root, request, { blocked: view.blocked }),

    async updateTitle(group, title, expectedRoot) {
      const op = writer(expectedRoot);
      const record = await lock(group, async () => {
        await op.verify();
        return signContent(group, 'profile', { title }, op);
      });
      if (op.from === store) pushOut(group, [record]);
      return { id: record.id, hash: eventHash(record) };
    },

    /**
     * 退群：对本人开着的每一期（通常一期）签 leave，把能直连的群友记进 pendingLeavePeers，立即停掉这个群的全部同步
     * 与在途请求；leave 由后台补投给它们，各自确认入账才划掉。本人别的机器经搬运记录得知，随之停下。
     * 各期的 leave 先全部签好、复核身份与账本后同批落盘：签到一半失败一条也不写。落盘后收尾出错报 `effects: 'some'`，其余收尾照做。
     */
    async leaveGroup(group, expectedRoot) {
      const op = writer(expectedRoot);
      return lock(group, async () => {
        op.check();
        const entries = await op.from.openEntries(group, op.owner);
        if (!entries.length) throw fail('invalid_state', '本机不是这个群的成员');
        await op.verify();
        const records = [];
        for (const entryHash of entries) records.push(await signEvent(group, 'leave', { entryHash }, op));
        await op.verify();
        await commit(group, records, op);
        try { await departed(group, entries, op.from, op.owner); } catch (e) {
          throw coda.error('internal_error', `已退群，但收尾没做完：${e?.message ?? e}`, { effects: 'some' });
        }
        const record = records.at(-1);
        return { id: record.id, hash: eventHash(record) };
      });
    },

    /** 全局拉黑 / 取消拉黑一把公钥（个人根或机器钥匙），随即按新的拉黑表断流、重对邻居。 */
    async blockAuthor(author) { const result = await accord.block(author); await refresh(); return result; },
    async unblockAuthor(author) { const result = await accord.unblock(author); await refresh(); return result; },

    /** 本人入过的群。 */
    async listGroups() {
      if (!store) return [];
      const groups = [];
      for (const group of known) if (await store.entered(group, root)) groups.push(await getGroup(group));
      return groups;
    },
    getGroup,
    /** 本机对群友 `author` 的直连状态（他任一台机器连得上就算）：`none` 没有直连好友通道；`ready` 有通道且群同步名片已发现或同步已建立；`no_card` 有通道但名片读不到；`pending` 有通道、名片还在查。 */
    reachability(group, author) {
      const states = carriers(view).filter(peer => peer.author === author).map(({ machine }) => {
        const link = links.get(`${group}\n${machine}`);
        return endpoints.has(machine) || link?.synced ? 'ready' : link?.missing ? 'no_card' : 'pending';
      });
      return ['ready', 'pending', 'no_card'].find(state => states.includes(state)) ?? 'none';
    },
    /** 本机该发布哪些群的会话，见 group-presence.mjs。 */
    claimSessions: (groups, publishes) => presence.claim({ root, publishes, groups }),
    /** 会话 head：最后一条可见消息的游标，没有为 null。 */
    head: group => requireStore().head(group, { blocked: view.blocked }),
    /** 引擎此刻认的个人身份根；没绑为 null。 */
    selfRoot: () => root,
    readMessages: (group, options = {}) => requireStore().readTexts(group, { ...options, blocked: view.blocked }),
    async listPendingInvites() {
      if (!store) return [];
      const invites = [];
      for (const group of known) {
        const { pendingInvites } = await store.meta(group);
        if (isMember(await store.info(group), root)) continue;
        for (const [admitHash, one] of Object.entries(pendingInvites)) {
          if (!one.declined && !await store.consumed(group, admitHash)) invites.push({ group, admitHash, title: one.title, from: { author: one.from.author }, receivedAt: one.receivedAt });
        }
      }
      return invites;
    },
    /**
     * 向群友 `targetAuthor` 申请加直连好友：已有直连（对方证书暂时过期也算）给 `{ status: 'already_friend' }`；对方先申请且本人公钥小（本人签发）给
     * `{ status: 'incoming_pending', requestId, group, expires }`；任一仍共享的群里已有发给同一人的在途申请（含已接入邀请、还在互认的）
     * 给 `{ status: 'outgoing', requestId, expires }`，不另发；否则签好 friend-invite-request（有效期不超过 24 小时、也不超过本机证书到期）、
     * 封给对方收件公钥、先把申请连同一次性私钥落进私密状态，再签发 friend-request 群事件推给邻居，
     * 给 `{ status: 'requested', requestId, expires }`（发布前失败就关掉申请、销毁私钥）。
     */
    async requestFriend(group, targetAuthor) {
      const result = await lock(group, async () => {
        const info = await requireStore().info(group), current = await live(), at = now();
        if (!current.certified) throw fail('invalid_state', '本机的 24 小时个人证书无效，暂时不能发好友申请');
        if (!isMember(info, root)) throw fail('invalid_state', '本机不是这个群的成员');
        if (targetAuthor === root) throw fail('invalid_input', '不能加自己为好友');
        if (!isMember(info, targetAuthor)) throw fail('invalid_state', '对方不是这个群的成员');
        if (current.blocked.has(targetAuthor)) throw fail('invalid_input', '对方已被拉黑');
        if (knownDirectFriend(current, targetAuthor)) return { status: 'already_friend' };
        const incoming = await findShared(await store.incomingRequests(), one => one.requester === targetAuthor && one.status === 'pending' && inDeadline(one) > at,
          one => [one.requester, one.requesterMachineKey]);
        if (incoming && root < targetAuthor) return { status: 'incoming_pending', requestId: incoming.requestId, group: incoming.group, expires: inDeadline(incoming) };
        const existing = await findShared(await store.outgoingRequests(), one => one.targetAuthor === targetAuthor && openOut(one, at),
          one => [one.targetAuthor, one.targetMachineKey]);
        if (existing) return { status: 'outgoing', requestId: existing.requestId, expires: outDeadline(existing) };
        // 他有几台机器时封给最近公布过收件公钥的那台，由那台审批、接成直连。
        const target = inboxOf(info, targetAuthor);
        if (!target) throw fail('invalid_state', '等待对方同步收件公钥，稍后再试');
        if (current.certUntil !== null && current.certUntil <= at) throw fail('invalid_state', '本机的 24 小时个人证书无效，暂时不能发好友申请');
        const term = await store.term(group, root), requestId = randomUUID(), pair = generateX25519KeyPair();
        const expires = Math.min(at + REQUEST_LIFETIME_MS - REQUEST_MARGIN, current.certUntil ?? Infinity);
        const inner = await signed(REQUEST_KIND, requestId, { v: 1, issuerAuthor: targetAuthor, issuerMachineKey: target.machine, recipientPublicKey: pair.publicKey, expires });
        // 签出来用的证书若比读到的早到期（期间换过证书），申请会在证书失效后还挂着：不发，让调用方重试。
        const certUntil = inner.cert?.until ?? null;
        if (certUntil !== null && certUntil < expires) throw fail('invalid_state', '本机的个人证书刚刚变化，请重试');
        const sealedRequest = sealFriendRequest(inner, { group, termHash: term.hash, requester: root, target: targetAuthor, requestId, inboxPublicKey: target.inboxPublicKey });
        await store.saveOutgoingRequest({ requestId, group, targetAuthor, targetMachineKey: target.machine, recipientPublicKey: pair.publicKey,
          recipientPrivateKey: pair.privateKey, linkId: linkIdOf(targetAuthor), expires, certUntil, status: 'pending' });
        let record;
        try {
          record = await signContent(group, 'friend-request', { to: targetAuthor, toMachineKey: target.machine, requestId, expires, sealedRequest });
        } catch (e) { await store.closeOutgoingRequest(requestId, 'failed'); throw e; }
        // 本人的申请发出去了，才把对方那条让出（本人公钥大，接入方是本人）；这一步写不进去也不动已发出的申请，下轮对齐补完。
        if (incoming) await store.saveIncomingRequest({ requestId: incoming.requestId, status: 'superseded' }).catch(() => {});
        return { status: 'requested', requestId, expires, record };
      });
      const { record, ...rest } = result;
      if (record) { pushOut(group, [record]); emit(group); }
      return rest;
    },

    /**
     * 页面同意前取待审申请：复核仍可同意，给 `{ request, group, requestId, requester, expires }`（request 交给页面的 sealFriendInvite）。
     * 本人群日志里已有这条申请的邀请（上次记 invited 时落盘失败）就补记 invited 并按已处理拒绝。
     */
    async prepareFriendApproval(group, requestId) {
      const one = await lock(group, async () => {
        if (await issuedInvite(group, requestId)) throw fail('invalid_state', '这条好友申请已处理');
        return approvable(group, requestId);
      });
      return { request: one.requestRecord, group, requestId, requester: one.requester, expires: inDeadline(one) };
    },

    /**
     * 同意申请：要新签 friend-invite 时本机证书须此刻有效，申请仍可同意，`envelope` 须是发给申请人这次申请、由本机（header.issuerMachine 是本机 Coda 机器 ID）签发的合法 EnvelopeV1；
     * 签发 friend-invite 群事件推给邻居，申请记为 invited（对方接入互认后由对齐转为 settled），给 `{ requestId, status: 'invited', hash }`。
     * 本人群日志里已有这条申请的邀请（上次记 invited 时落盘失败）就补记 invited、给那条的结果，不另签。
     */
    async submitFriendInvite(group, requestId, envelope) {
      const record = await lock(group, async () => {
        const issued = await issuedInvite(group, requestId);
        if (issued) return issued;
        if (!(await live()).certified) throw fail('invalid_state', '本机的 24 小时个人证书无效，暂时不能同意好友申请');
        const one = await approvable(group, requestId), problem = friendInviteEnvelopeProblem(envelope);
        if (problem) throw fail('invalid_input', problem);
        const { header } = envelope;
        if (header.requestId !== requestId || header.expectedAuthor !== one.requester || header.issuerAuthor !== root
          || header.recipientPublicKey !== one.requestRecord.body.recipientPublicKey || header.expires <= now()) throw fail('invalid_input', '邀请封套与这条申请不符或已过期');
        if (header.issuerMachine !== await localMachineId()) throw fail('invalid_input', '邀请封套的签发机器不是本机');
        const invite = await signContent(group, 'friend-invite', { to: one.requester, requestId, expires: header.expires, envelope });
        await store.saveIncomingRequest({ requestId, status: 'invited' });
        return invite;
      });
      pushOut(group, [record]);
      emit(group);
      return { requestId, status: 'invited', hash: eventHash(record) };
    },

    /**
     * 忽略一条收到的申请：只有待审的记为 dismissed（重启后不再列出），给 `{ requestId, status: 'dismissed', dismissed: true }`；
     * 已同意（invited、settled）或已别样结案的不改，给 `{ requestId, status: 实际状态, dismissed: false }`。与同意共用群锁，先对照群日志。
     */
    async dismissFriendRequest(group, requestId) {
      const result = await lock(group, async () => {
        const known = (await requireStore().incomingRequests())[requestId];
        if (!known || known.group !== group) throw fail('not_found', '没有这条好友申请');
        await issuedInvite(group, requestId);
        const { status } = (await store.incomingRequests())[requestId];
        if (status !== 'pending') return { requestId, status, dismissed: false };
        await store.saveIncomingRequest({ requestId, status: 'dismissed' });
        return { requestId, status: 'dismissed', dismissed: true };
      });
      emit(group);
      return result;
    },

    /**
     * 群里加好友的只读摘要：`{ group, members: [{ author, status, requestId?, expires?, group?（申请在别的共享群里时）, error?（conflict 的原因） }],
     * pending: [{ requestId, requester, expires, receivedAt }] }`，status 为 friend、incoming、outgoing、invited、connecting、expired、conflict、no_inbox_key、none 之一；
     * 别的群里发给（来自）同一人、双方仍同在那个群的在途申请也投影到这里；pending 只列本群的。不含任何私钥与邀请凭据。
     */
    async getFriendAddSummary(group) {
      const info = await requireStore().info(group), at = now();
      const eligible = one => !requesterProblem(info, one);
      const requests = [];
      for (const one of [
        ...Object.values(await store.outgoingRequests()).map(one => ({ ...one, who: one.targetAuthor, outgoing: true, deadline: outDeadline(one) })),
        ...Object.values(await store.incomingRequests()).filter(eligible).map(one => ({ ...one, who: one.requester, outgoing: false, deadline: inDeadline(one) })),
      ]) {
        if (one.group === group) requests.push(one);
        else if (ACTIVE_STATUSES.has(requestStatus(one, at)) && isMember(info, root) && isMember(info, one.who)
          && await stillShared(one.group, one.who, one.outgoing ? one.targetMachineKey : one.requesterMachineKey)) requests.push(one);
      }
      requests.sort((x, y) => x.updatedAt - y.updatedAt);
      const members = [];
      for (const { author } of info.members) {
        if (author === root || view.blocked.has(author)) continue;
        if (knownDirectFriend(view, author)) { members.push({ author, status: 'friend' }); continue; }
        // 已结案（settled、dismissed、superseded、failed）的不看；在途的优先于历史终态，各取最近的一条。
        const shown = requests.filter(one => one.who === author).map(one => ({ one, status: requestStatus(one, at) })).filter(one => one.status);
        const pick = shown.findLast(one => ACTIVE_STATUSES.has(one.status)) ?? shown.at(-1);
        if (pick) members.push({ author, status: pick.status, requestId: pick.one.requestId, expires: pick.one.deadline, ...(pick.one.group === group ? {} : { group: pick.one.group }),
          ...(pick.status === 'conflict' && pick.one.error ? { error: pick.one.error } : {}) });
        else members.push({ author, status: inboxOf(info, author) ? 'none' : 'no_inbox_key' });
      }
      const pending = requests.filter(one => one.group === group && !one.outgoing && one.status === 'pending' && one.deadline > at)
        .map(({ requestId, requester, deadline, receivedAt }) => ({ requestId, requester, expires: deadline, receivedAt }));
      return { group, members, pending };
    },

    /**
     * 群内到其他在籍的人各台机器的确定性最短路（按双向邻居图，第一跳是本机实际绑定的直连好友）：`{ group, routes: [{ target: { author, machine }, route }] }`，
     * route 是含本机的 `[self, hop1, ..., target]`，不可达为 null；给了 `targetAuthor` 只列它。
     */
    async listGroupRoutes(group, targetAuthor) {
      const graph = buildGroupGraph(await routingView(group) ?? {});
      if (!graph.self) throw fail('invalid_state', '本机不是这个群的成员');
      const routes = [];
      for (const target of graph.nodes.values()) {
        if (target.author === graph.self.author || (targetAuthor !== undefined && target.author !== targetAuthor)) continue;
        routes.push({ target, route: findShortestGroupRoute({ graph, targetAuthor: target.author, targetMachine: target.machine })?.fullRoute ?? null });
      }
      return { group, routes };
    },
    /** 把附件分享给本机在籍的群 `group`（授权绑定本人当前任期）：`{ group, bytes, name?, mime? }`，给 `{ sha256, size, name?, mime? }`。 */
    async registerGroupAttachment({ group, bytes, name, mime } = {}) {
      // 先取任期：没有（已退群）直接报错；期间若退群又重入，登记到的旧任期授权本就不生效。
      return attachments.register({ group, termHash: await memberTerm(group), bytes, name, mime });
    },
    /**
     * 分块分享附件（页面桥接用，每块至多 48 KiB）：`beginGroupAttachment({ group, size, sha256?, name?, mime? })` 给 `{ uploadId, chunkBytes }`，
     * `appendGroupAttachment({ uploadId, offset, bytes })` 按序写块，`commitGroupAttachment({ uploadId })` 收满、摘要对上且本人仍在开始时那一任期
     * 才登记，给 `{ sha256, size, name?, mime? }`。
     */
    async beginGroupAttachment({ group, size, sha256, name, mime } = {}) {
      return attachments.beginUpload({ group, termHash: await memberTerm(group), size, sha256, name, mime });
    },
    appendGroupAttachment: ({ uploadId, offset, bytes } = {}) => attachments.appendUpload({ uploadId, offset, bytes }),
    commitGroupAttachment: ({ uploadId } = {}) => attachments.commitUpload({ uploadId, termOf: group => memberTerm(group).catch(() => null) }),
    /** 经群内隧道向群友 `fromAuthor` 取附件：`{ group, fromAuthor, fromMachine?, sha256, signal? }`，给 `{ sha256, size, bytes }`。 */
    fetchGroupAttachment: options => tunnels.fetchGroupAttachment(options),
    /**
     * 经群内隧道向群友 `fromAuthor` 取附件、流式写进本机存储，校验通过才原子收下：`{ group, fromAuthor, fromMachine?（发出它的那台）, sha256, size?, signal?, onStart? }`，
     * 给 `{ sha256, size }`；`size` 是描述里写的大小，对不上不收；`onStart()` 在对方开始给正文时调。断线时已收的留着，下次接着取；本机已有同一份就不再取。之后用 readGroupAttachmentChunk 分段读回。
     */
    async cacheGroupAttachment({ group, fromAuthor, fromMachine, sha256, size, signal, onStart } = {}) {
      return attachments.receive({ group, termHash: await memberTerm(group), sha256, size },
        (offset, sink) => tunnels.pullGroupAttachment({ group, fromAuthor, fromMachine, sha256, size, offset, signal }, started(sink, onStart))).finally(() => reclaimSoon(group));
    },
    /** 分段读回本机在 `group` 里发过或取回过的附件（退了群也能读）：`{ group, sha256, offset, length（1 到 48 KiB） }`，给 `{ offset, size, eof, bytes }`。 */
    async readGroupAttachmentChunk({ group, sha256, offset, length } = {}) {
      if (!await requireStore().entered(group, root)) throw fail('invalid_state', '本机没有加入过这个群');
      return attachments.readChunk({ context: group, sha256, offset, length });
    },
    /** 直连向好友 `peer` 的机器 `machine`（发出那条消息的那台）取单聊附件存进本机：`{ peer, machine, sha256, size?, signal?, onStart? }`，同 cacheGroupAttachment；失败的意思见 pullDirectAttachment。 */
    async cacheDirectAttachment({ peer, machine, sha256, size, signal, onStart }) {
      requireStore();
      const conv = dmConversationId(root, peer), owner = root;
      return attachments.receive({ conv, sha256, size },
        (offset, sink) => tunnels.pullDirectAttachment({ author: peer, machine, sha256, size, offset, signal }, started(sink, onStart))).finally(() => reclaimSoon(conv, owner));
    },
    /**
     * 把本机文件 `path`（宿主的上传）或 `bytes`（预览图）接管成要发给群 `group` 或单聊 `conv` 的附件，给 `{ sha256, size }`；在签名发布之前做。
     * `signal`、`batch` 见 attachments.mjs 的 takeIn。
     */
    async takeInAttachment({ group, conv, ...source }) {
      return attachments.takeIn({ ...(group ? { group, termHash: await memberTerm(group) } : { conv }), ...source });
    },
    /** 对话 `context` 里的这一批没发成：撤回它新加的登记，见 attachments.mjs 的 release；发的途中没收回的随后收回。 */
    releaseAttachments: (batch, context) => attachments.release(batch).finally(() => reclaimSoon(context)),
    /** 个人身份 `owner` 的单聊投影（store.mjs），会话服务与这里共用一份。 */
    directStore,
    /** 单聊 `conv` 有新入库：收回其中撤回了的附件。 */
    reclaimDirect: reclaimSoon,
    /** 单聊 `conv` 的账本读完并入库了，`fresh` 是这轮有新入库；这次运行头一回也要收回：上次可能停在没删完文件，或刚才还不能删。 */
    directRead(conv, owner, fresh) {
      if (readIn.has(conv) && !fresh) return;
      readIn.add(conv);
      reclaimSoon(conv, owner);
    },
    /** 本机在对话 `context`（单聊会话 ID 或群 ID）里发过或收到的附件：`{ context, sha256 }`，见 attachments.mjs 的 openLocal。 */
    openAttachment: options => attachments.openLocal(options),
    /** 此刻本机有哪些附件，见 attachments.mjs 的 holding。 */
    heldAttachments: () => attachments.holding(),
    /** 群里带附件的消息（看得见、没撤回的），新的在前：`[{ id, author, machine, attachments }]`。 */
    attachedMessages: group => requireStore().attached(group, { blocked: view.blocked }),
    /** 经群内隧道拨群友的端点：`{ group, targetAuthor, targetMachine?, endpoint, signal?, maxAttempts? }`，给 `Duplex`。 */
    openGroupTunnel: options => tunnels.openGroupTunnel(options),
    /** 单聊的「正在输入」，见 group-tunnel.mjs。 */
    openTyping: options => tunnels.openTyping(options),
    receiveTyping: sink => tunnels.receiveTyping(sink),

    onChange(listener) { listeners.add(listener); return { dispose: () => listeners.delete(listener) }; },
    stop,
  };
}
