// 无群主群组的引擎：装配同步传输（group-sync.mjs）、群同步名片（group-endpoint.mjs）、本人各台之间的搬运（group-carry.mjs）、
// 会话由哪台发布（group-presence.mjs）与群内多跳隧道（group-tunnel.mjs），自己管身份切换、群操作、入账与对齐，群事件因此在相邻活跃成员之间逐跳传开。
// 传输经窄接口回来问的都在这里判断：来访者放不放行、双方在不在籍、给来访者的导出页、入账，以及
// - 邀请验收：直连好友投来的首跳邀请逐条验签、沙箱状态机验收邀请人的入群证明，确认是这位好友发给本人的有效 admit 后只记为待处理邀请：
//   不签 join、不开放该群同步、不公布邻居、不转发；
// - 非成员自证入群：来访者还不是成员时只收它推来的资格事件（夹带正文即 403），在本机状态的隔离副本上推演能让来访者本人在籍，
//   才写入证明它所需的最小资格事件，否则 403、一条不写。
// 群籍按人算：同一个人的任一台机器都能签发、收发，好友的每台机器各连一条。
// 对齐：对每个本人在籍的群、每台能搬运的直连好友机器（那个人也在籍）开出站同步，不该连的断开。本人各台机器之间经搬运记录补齐（group-carry.mjs），在另一台退了群，这台随之收尾。退群时记下同群的直连好友（state.json 的 pendingLeavePeers），在后台把本人
// leave 补投给还没确认收到的，送不到 60 秒后或 Accord 变化、重启时再试。签发走 group-accord.mjs（个人证书过期即签不出），搬运不看证书。
// 群内免扫码加好友（group-friend-add.mjs）：邻居快照带本机长期收件公钥，申请与邀请经群日志逐跳转交；引擎在每轮对齐的收尾交给它结案与推进。
// 群内多跳隧道（group-tunnel.mjs）：按双向邻居图选路、为在籍群放行中继（任期结束即断）、开放点对点附件端点；退群收回刚结束那一任期的附件供应。
// 同一个端点也供单聊取件：按 Accord 里此刻可对话的好友放行，不再可对话立即断开；附件存储（attachments.mjs）由单聊与群聊共用。
// 撤回、退群后的附件收回与失败重试归 group-attachment-maintenance.mjs。
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { createAttachments } from './attachments.mjs';
import { createAttachmentMaintenance } from './group-attachment-maintenance.mjs';
import { ACCORD, accordClient, accordView, carriers, directPeers, invitees, visitor } from './group-accord.mjs';
import { createCarry } from './group-carry.mjs';
import { createEndpoint } from './group-endpoint.mjs';
import { EVENT_VERSION, GROUP_EVENT_KIND, GROUP_NEIGHBORS_KIND, MEMBERSHIP_TYPES, deriveGroupId, eventHash, eventId, groupEventProblem, neighborsId, nodeKey, originalOf, qualification, signerOf } from './group-events.mjs';
import { createFriendAdd } from './group-friend-add.mjs';
import { createPresence } from './group-presence.mjs';
import { createGroupState, messageCursor } from './group-state.mjs';
import { createGroupStore } from './group-store.mjs';
import { GROUP_SYNC, MAX_EVENTS, PAGE, RETRY_MAX, SYNC_KEY, createGroupSync } from './group-sync.mjs';
import { buildGroupGraph, findShortestGroupRoute } from './group-routing.mjs';
import { createGroupTunnels } from './group-tunnel.mjs';
import { attachmentContent, changeText, linksOf } from './envelope.mjs';
import { dmConversationId } from './identity.mjs';
import { createStore } from './store.mjs';
import { runAll } from './teardown.mjs';

export { GROUP_SYNC, SYNC_KEY } from './group-sync.mjs';
export { ENDPOINT_KIND } from './group-endpoint.mjs';
export { linkIdOf } from './group-friend-add.mjs';
const MACHINE = 'coda/machine@1';
const OUTDATED = '对方的「好友对话」版本较旧，不支持现在的群聊，请让对方把插件升级到 0.12.0 或更新';
const MEMBERSHIP = new Set(MEMBERSHIP_TYPES);
const MAX_INVITES = 16;
// 本人的搬运记录隔多久整份核对一遍。
const FULL_SCAN = 600_000;
const LEAVE_NOTICE = 5000, INVITE_TIMEOUT = 30_000;
// 对端确定性拒收（请求本身不对、无权、冲突等），重投也一样，不再重试；408、429 是暂时的。
const refused = status => status >= 400 && status < 500 && status !== 408 && status !== 429;

const isMember = (info, author) => info.members.some(one => one.author === author);

/**
 * 起群引擎。`coda`：插件宿主；`clock`：`{ now, setTimer, clearTimer }`（测试注入）；`heartbeatMs`：长读的心跳间隔。
 * 返回的操作供会话投影与页面调用；`stop()` 断开所有长读、取消定时器与监听。
 */
export async function startGroupEngine(coda, { now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, heartbeatMs } = {}) {
  const accord = accordClient(coda), stateDir = coda.plugin.state;
  const known = new Set(), listeners = new Set(), locks = new Map();
  // 本机签出、还没交到受邀人手里的 admit：哈希 → { group, invitee }；unsigned：签不出邻居快照时记下那份名单，Accord 变了再试。
  // concludedInvites：本次绑定期间已送达或确定被拒收的邀请，不再从日志找回。
  const undelivered = new Map(), delivering = new Set(), concludedInvites = new Set(), unsigned = new Map(), background = new Set();
  // leaving：在投的退群通知；carry：本人各台之间的搬运；scan：Accord 变了，搬运记录要重读一遍。
  const leaving = new Set(), carry = createCarry(coda);
  // fullAt：到这时刻再整份读一遍（0 为马上），平时只读新的。
  let scan = true, fullAt = 0, fullTimer = null;
  let view = accordView(null), root = null, store = null, stopped = false, adopting = Promise.resolve(), reconciling = null, again = false, retryTimer = null, lastStamp = 0;
  // inbox：本机收件公钥（写进邻居快照，供群内加好友）；machineId：本机 coda/machine@1 记录的 ID（主仓写进好友邀请 header 的 issuerMachine），读不到为 null、下次再读。
  let inbox = null, machineId = null;
  // held：启动时只因代次文件读不了或认不出没登记的群（随账本换），每轮对齐再读一次。
  let held = new Set();
  // 附件存储（单聊、群聊共用，目录名沿用最早只存群附件时的）与附件端点、群内多跳隧道（group-tunnel.mjs）。
  const attachments = createAttachments(join(stateDir, 'group-attachments'), { now });
  const tunnels = createGroupTunnels(coda, { snapshot: routingView, direct: async () => directPeers(await coda.get(ACCORD)), attachments, now, setTimer, clearTimer,
    reclaim: (context, sha256) => upkeep.beforeGive(context, sha256) });
  // 附件维护（group-attachment-maintenance.mjs）：撤回、退群后的收回，没收回成的下次对齐再来。
  const upkeep = createAttachmentMaintenance(coda, { attachments, cut: (context, sha256) => tunnels.cutFile(context, sha256), ledger: () => store, owner: () => root, directStore,
    stopped: () => stopped, track: task => track(task), retryLater });
  // directStores：单聊投影，按个人身份，会话服务用的也是这几份。
  const directStores = new Map();
  // 取件的落点：对方开始给正文时先告诉 `onStart`。
  const started = (sink, onStart) => ({ ...sink, start(from) { onStart?.(); return sink.start(from); } });

  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const self = () => view.selfMachine;
  const blockedPeer = peer => view.blocked.has(peer.author) || view.blocked.has(peer.machine);
  // 邻居快照按作者与签名机器两头认拉黑。
  const visibleNeighbors = info => info.neighbors.filter(record => !view.blocked.has(record.author) && !view.blocked.has(signerOf(record)));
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
  // 群里有新入账：收回撤回了的附件、叫醒长读、告诉监听、重对一遍邻居与连接。
  function changed(group) {
    known.add(group);
    upkeep.reclaimSoon(group);
    sync.wake(group);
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
    for (let after, generation; ;) {
      const page = await from.exportEvents(group, { after, generation, limit: PAGE });
      all.push(...page.events);
      if (!page.more || !page.nextCursor) return all;
      ({ nextCursor: after, generation } = page);
    }
  }

  // ---- 本人各台之间 ----------------------------------------------------------------------------------------------------
  // 先收别台搬来的，再把本机新入账的搬出去；空间里只有这一台就不写。收的时候有群失败（如坏群隔离不成）也照样往外搬，最后再抛出、留着重扫。
  async function replicate() {
    const from = store, owner = root;
    if (!from) return;
    const op = writer(owner);
    const siblings = (await coda.list(MACHINE)).length > 1;
    let failure = null;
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
          // 列表里没有的群（启动枚举之后才由旧进程写进同一账本等），搬来的全是已有原件也照常登记。
          await enlist(from, owner, group);
          if (from === store) await recoverInvites(from, owner, group, undelivered);
          // 搬来的本人 friend-invite（重复搬来的也算，前次私密状态落盘失败靠它再试）：确认是这份账本里此刻有效的那条，才把还待审的申请推进为 invited。
          const invites = records.filter(record => record.author === owner && record.body.type === 'friend-invite').map(eventHash);
          if (from === store && invites.length && await friendAdd.confirmInvites(from, owner, group, invites, () => from === store && !stopped)) emit(group);
          return statuses;
        }, { full });
        if (full) {
          fullAt = now() + FULL_SCAN;
          if (fullTimer !== null) clearTimer(fullTimer);
          fullTimer = null;
        }
        if (siblings) fullTimer ??= setTimer(() => { fullTimer = null; scan = true; reconcileSoon(); }, FULL_SCAN);
        fullTimer?.unref?.();
      } catch (e) { scan = true; failure = e; }
    }
    if (siblings) for (const group of known) if (await from.entered(group, owner)) await carry.write(owner, group, from.exportEvents, () => !stopped && from === store);
    if (failure) throw failure;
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
          const { status } = await sync.send(one.group, peer, 'invite', { group: one.group, events, admitHash: hash }, { timeout: INVITE_TIMEOUT });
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
      sync.endGroup(group);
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
    await upkeep.revokeTerms(group, closed, attempt);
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
      const { status, value } = await sync.send(group, peer, 'sync', { op: 'push', group, events }, { timeout: LEAVE_NOTICE, notice: true, ready });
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

  // 登记账本 `from` 里的群：找回没送出的邀请，再登记（会话、对齐、待处理邀请随之）。
  // 读完后提交前核对仍是同一份账本、引擎没停、仍没登记；读不了就抛出。
  async function register(from, owner, group) {
    const invites = new Map();
    await recoverInvites(from, owner, group, invites);
    if (from !== store || stopped || known.has(group)) return;
    for (const [hash, one] of invites) undelivered.set(hash, one);
    changed(group);
  }
  // 搬运来的群：本人入过、还没登记的才补登记。
  async function enlist(from, owner, group) {
    if (!known.has(group) && await from.entered(group, owner)) await register(from, owner, group);
  }

  // 启动时没登记的 held 群再读一次：读通了，先在这份账本上对照本人签发过的加好友事件（已经因搬运等登记了的也对照；待对照的申请这一批读一次、
  // 各群共用），再照启动枚举的规矩（没隔离就登记，不论本人入没入过，只有待处理邀请的也算）登记。对照成功才不再等，还读不了或没对照成的 60 秒后再试。
  async function revisit() {
    const from = store, owner = root, waiting = held, keep = () => from === store && !stopped;
    let open;
    for (const group of [...waiting]) {
      try {
        if (await from.listed(group)) {
          open ??= await friendAdd.openRequests(from);
          if (await friendAdd.settle(from, owner, group, open, keep)) emit(group);
          if (!known.has(group)) await register(from, owner, group);
        }
      } catch { continue; }
      if (from !== store || stopped) return;
      waiting.delete(group);
    }
    if (waiting.size) retryLater();
  }

  // ---- 对齐：每个在籍的群连上能搬运的群友、刷新邻居快照、补投邀请；不该连的断开 -----------------------------------------
  async function reconcile() {
    upkeep.retry();
    if (!store) return;
    try { await replicate(); } catch { retryLater(); }
    if (!store) return;
    await revisit();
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
      for (const peer of peers) wanted.add(sync.ensureLink(group, peer));
      await refreshNeighbors(group, info, peers);
      for (const [hash, one] of undelivered) {
        if (one.group !== group) continue;
        if (isMember(info, one.invitee)) { undelivered.delete(hash); continue; }
        const to = reach.filter(each => each.author === one.invitee);
        if (to.length) track(deliver(hash, one, to));
      }
    }
    sync.prune(wanted);
    tunnels.setTerms(terms);
    await friendAdd.sweep();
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

  // ---- 群内加好友（group-friend-add.mjs）--------------------------------------------------------------------------------
  const friendAdd = createFriendAdd(coda, { accord, now, setTimer, clearTimer, host: {
    ledger: () => store,
    requireStore,
    owner: () => root,
    view: () => view,
    self,
    blockedPeer,
    visibleNeighbors,
    groups: () => known,
    lock,
    signed,
    signContent,
    localMachineId,
    emit,
    pushOut: (group, records) => sync.pushOut(group, records),
    track,
    retryLater,
    reconcileSoon,
    adopt: entry => adoptSoon(entry),
    stopped: () => stopped,
  } });

  // 拉黑即断：涉及被拉黑钥匙的出站同步与入站长读立即结束。
  const cut = () => sync.cut(blockedPeer);
  function closeAll() {
    tunnels.endAll();
    sync.closeAll();
  }
  // 换上一份 Accord 快照；个人身份换了就整套重来。
  async function adopt(entry) {
    const rootBefore = root, nextView = accordView(entry);
    if (nextView.selfRoot !== root) {
      // 先在临时变量里把群目录与各群状态全部载入，成功了才连同新的 Accord 快照一并换上；失败就抛出，view、root 都不变，
      // 不出现旧群列表配新身份的混合状态，下次 Accord 变化再重来。
      const nextRoot = nextView.selfRoot, nextStore = nextRoot ? createGroupStore(stateDir, nextRoot, { now }) : null, nextKnown = [], nextInvites = new Map(), nextHeld = new Set();
      const nextInbox = nextStore ? (await nextStore.inboxKey()).publicKey : null;
      // 群目录只枚举这一次：加好友对账与登记用同一份结果，这次没列出的（含代次读不了、记不下的）都进 held，读通后再登记、对账。
      const listed = nextStore ? await nextStore.groups({ held: nextHeld }) : [];
      if (nextStore) await friendAdd.recover(nextStore, nextRoot, listed);
      for (const group of listed) {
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
      held = nextHeld;
      inbox = nextInbox;
      friendAdd.reset();
      for (const group of nextKnown) { known.add(group); upkeep.reclaimSoon(group); }
      for (const [hash, one] of nextInvites) undelivered.set(hash, one);
    } else view = nextView;
    scan = true;
    unsigned.clear();
    endpoint.forget();
    endpoint.readCards(invitees(view));
    if (!endpoint.announced) await endpoint.announce();
    // 换了个人身份，本机的群随之变，通知监听重算（group 为 null：不指某个群）。
    if (root !== rootBefore) emit(null);
    cut();
    // 缺名片而在退避的同步，Accord 一变就补拨。
    sync.redial();
    await reconcileSoon();
  }
  const adoptSoon = entry => (adopting = adopting.then(() => stopped ? null : adopt(entry)).catch(() => {}));
  // Accord 变了：不再可对话的好友，单聊取件当场断开，不等上一轮对齐做完。
  function heard(entry) {
    if (!stopped) tunnels.setDirect(directPeers(entry).keys());
    return adoptSoon(entry);
  }

  // ---- 同步传输交回来的判断 ----------------------------------------------------------------------------------------------
  // 验收直连好友 `peer` 投来的首跳邀请（形状已由 group-sync.mjs 核过）：拒收给 `{ refusal: [status, message] }`，记为待处理邀请给 `{}`。
  async function admitInvite(group, events, admitHash, peer) {
    if (isMember(await store.info(group), root)) return { refusal: [409, '本机已是这个群的成员'] };
    // 沙箱里验收邀请人的入群证明：只收资格事件，每条都过宿主验签。
    const sandbox = createGroupState(group), accepted = new Set(), originals = [];
    for (const record of events) {
      if (record?.kind !== GROUP_EVENT_KIND || !MEMBERSHIP.has(record.body?.type)) return { refusal: [400, '邀请只带资格事件'] };
      const signer = await verified(record);
      if (!signer) return { refusal: [400, '邀请里有事件验签不过'] };
      originals.push(originalOf(record));
      for (const one of sandbox.accept(originals.at(-1), signer).appended) accepted.add(one.hash);
    }
    const admit = originals.find(record => eventHash(record) === admitHash);
    if (!accepted.has(admitHash) || admit.body.type !== 'admit' || admit.body.invitee !== root
      || admit.author !== peer.author) return { refusal: [403, '这不是这位好友发给你的有效邀请'] };
    // 一封邀请只能用一次，本人在哪台机器上用过都算。
    if (await store.consumed(group, admitHash)) return { refusal: [409, '邀请已用过'] };
    await lock(group, async () => {
      const { pendingInvites } = await store.meta(group);
      if (pendingInvites[admitHash]) return;
      const entries = Object.entries({ ...pendingInvites, [admitHash]: { from: peer, title: sandbox.title(), events: originals, receivedAt: now() } });
      await store.setMeta(group, { pendingInvites: Object.fromEntries(entries.slice(-MAX_INVITES)) });
    });
    known.add(group);
    emit(group);
    return {};
  }

  // 非成员自证群籍的窄通道：只收资格事件与它本人的邻居快照，夹带正文或别的、有一条验签不过都整批拒收；在本机状态的隔离副本上
  // 推演，确实让来访者本人在籍，才写入证明它所需的最小资格事件与它的邻居快照（判断与写入同在本群的串行里）；
  // 否则一条不写、不转发。拒收给 `{ refusal: [status, message] }`，收下给与 `records` 逐条对应的 `{ results }`。
  async function enter(group, records, peer) {
    const items = [], slots = [];
    for (const record of records) {
      if (record?.kind === GROUP_NEIGHBORS_KIND && record.author !== peer.author) { slots.push(-1); continue; }
      if (record?.kind !== GROUP_NEIGHBORS_KIND && !(record?.kind === GROUP_EVENT_KIND && MEMBERSHIP.has(record.body?.type))) return { refusal: [403, '非成员只能推资格事件'] };
      const signer = await verified(record);
      if (!signer) return { refusal: [403, '推来的事件验签不过'] };
      slots.push(items.push({ record: originalOf(record), signer }) - 1);
    }
    const results = await store.enter(group, items, peer);
    if (!results) return { refusal: [403, '这些资格事件不能让来访者入群'] };
    if (results.some(result => result.status === 'accepted')) changed(group);
    return { results: slots.map(index => index < 0 ? 'rejected' : results[index].status) };
  }

  // 对方还不认本机在籍时推过去的本人入群证明与本机邻居快照；本人没入过这个群给 null。
  async function introduction(group) {
    const from = store;
    if (!await from.entered(group, root)) return null;
    const mine = (await from.info(group)).neighbors.filter(record => record.author === root && signerOf(record) === self());
    return { events: qualification(await allEvents(group, from), root), neighbors: mine };
  }

  const endpoint = createEndpoint(coda, { self, stopped: () => stopped, setTimer, clearTimer });
  const sync = createGroupSync(coda, { setTimer, clearTimer, heartbeatMs, endpoint, stopped: () => stopped, track, host: {
    ledger: () => store,
    lock,
    visitor: caller => (store ? visitor(caller, view.blocked) : null),
    standing: (info, peer) => ({ self: isMember(info, root), peer: isMember(info, peer.author) }),
    canFollow: (info, peer) => isMember(info, root) && isMember(info, peer.author) && !blockedPeer(peer)
      && carriers(view).some(one => one.author === peer.author && one.machine === peer.machine),
    page: (group, after, limit, generation) => store.exportEvents(group, { after, generation, limit, blocked: view.blocked }),
    visibleNeighbors,
    receive,
    admitInvite,
    enter,
    introduction,
  } });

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
      () => sync.dispose(),
      ...handles.map(handle => () => handle.dispose()),
      () => listeners.clear(),
      () => adopting,
      () => reconciling,
      closeAll,
      () => Promise.allSettled([...background]),
      () => attachments.close(),
      () => {
        for (const timer of [retryTimer, fullTimer]) if (timer !== null) clearTimer(timer);
        retryTimer = fullTimer = null;
        friendAdd.stop();
        endpoint.stop();
      },
    ]);
  }
  try {
    await endpoint.register();
    // 每登记成功一条就记下：后面哪一步失败，stop() 都能撤回已登记的。
    await sync.serve();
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
        if (endpoint.allOutdated(peers())) throw fail('invalid_state', OUTDATED);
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
      return people.map(author => ({ author, outdated: endpoint.allOutdated(channels.filter(one => one.author === author)) }));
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
        if (from === store) await sync.send(group, invite.from, 'sync', { op: 'push', group, events, neighbors });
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
      sync.pushOut(group, [record]);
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
      if (op.from === store) sync.pushOut(group, [record]);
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
      const states = carriers(view).filter(peer => peer.author === author).map(({ machine }) => sync.reach(group, machine));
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
    // 群内加好友，见 group-friend-add.mjs。
    requestFriend: friendAdd.requestFriend,
    prepareFriendApproval: friendAdd.prepareFriendApproval,
    submitFriendInvite: friendAdd.submitFriendInvite,
    dismissFriendRequest: friendAdd.dismissFriendRequest,
    getFriendAddSummary: friendAdd.getFriendAddSummary,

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
        (offset, sink) => tunnels.pullGroupAttachment({ group, fromAuthor, fromMachine, sha256, size, offset, signal }, started(sink, onStart))).finally(() => upkeep.reclaimSoon(group));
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
        (offset, sink) => tunnels.pullDirectAttachment({ author: peer, machine, sha256, size, offset, signal }, started(sink, onStart))).finally(() => upkeep.reclaimSoon(conv, owner));
    },
    /**
     * 把本机文件 `path`（宿主的上传）或 `bytes`（预览图）接管成要发给群 `group` 或单聊 `conv` 的附件，给 `{ sha256, size }`；在签名发布之前做。
     * `signal`、`batch` 见 attachments.mjs 的 takeIn。
     */
    async takeInAttachment({ group, conv, ...source }) {
      return attachments.takeIn({ ...(group ? { group, termHash: await memberTerm(group) } : { conv }), ...source });
    },
    /** 对话 `context` 里的这一批没发成：撤回它新加的登记，见 attachments.mjs 的 release；发的途中没收回的随后收回。 */
    releaseAttachments: upkeep.release,
    /** 个人身份 `owner` 的单聊投影（store.mjs），会话服务与这里共用一份。 */
    directStore,
    /** 单聊 `conv` 有新入库：收回其中撤回了的附件。 */
    reclaimDirect: upkeep.reclaimSoon,
    /** 单聊 `conv` 的账本读完并入库了，见 group-attachment-maintenance.mjs 的 directRead。 */
    directRead: upkeep.directRead,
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
