// 无群主群组的引擎：装配各模块、切换个人身份、对齐与启停。对外是四个领域：群籍（group-membership.mjs）、消息（group-messages.mjs）、
// 附件（group-attachments.mjs）、加好友（group-friend-add.mjs）；它们与同步传输（group-sync.mjs）共用同一份账本、身份与传输（见 startGroupEngine）。
// 群籍按人算：同一个人的任一台机器都能签发、收发，好友的每台机器各连一条，群事件因此在相邻活跃成员之间逐跳传开。
// 对齐：对每个本人在籍的群、每台能搬运的直连好友机器（那个人也在籍）开出站同步，不该连的断开；没送到的邀请与退群通知再投（group-delivery.mjs）。
// 本人各台机器之间经搬运记录补齐（group-carry.mjs），在另一台退了群，这台随之收尾。签发走 group-accord.mjs（个人证书过期即签不出），搬运不看证书。
// 群内免扫码加好友：邻居快照带本机长期收件公钥，申请与邀请经群日志逐跳转交；引擎在每轮对齐的收尾交给它结案与推进。
// 群内多跳隧道（group-tunnel.mjs）：按双向邻居图选路、为在籍群放行中继（任期结束即断）、开放点对点附件端点；退群收回刚结束那一任期的附件供应。
// 同一个端点也供单聊取件：按 Accord 里此刻可对话的好友放行，不再可对话立即断开；附件存储（attachments.mjs）由单聊与群聊共用。
import { join } from 'node:path';
import { createAttachments } from './attachments.mjs';
import { ACCORD, accordClient, accordView, carriers, directPeers, invitees } from './group-accord.mjs';
import { createAttachmentMaintenance } from './group-attachment-maintenance.mjs';
import { createGroupAttachments } from './group-attachments.mjs';
import { createCarry } from './group-carry.mjs';
import { GROUP_SYNC, MAX_EVENTS, RETRY_MAX, SYNC_KEY } from './group-constants.mjs';
import { createDelivery } from './group-delivery.mjs';
import { createEndpoint } from './group-endpoint.mjs';
import { eventHash } from './group-events.mjs';
import { createFriendAdd } from './group-friend-add.mjs';
import { createIdentity, isMember, MACHINE } from './group-identity.mjs';
import { createLedger, MEMBERSHIP } from './group-ledger.mjs';
import { createMembership } from './group-membership.mjs';
import { createMessages } from './group-messages.mjs';
import { createPresence } from './group-presence.mjs';
import { createGroupStore } from './group-store.mjs';
import { createGroupSync } from './group-sync.mjs';
import { createGroupTunnels } from './group-tunnel.mjs';
import { createStore } from './store.mjs';
import { runAll } from './teardown.mjs';

// 本人的搬运记录隔多久整份核对一遍。
const FULL_SCAN = 600_000;

/**
 * 起群引擎。`coda`：插件宿主；`clock`：`{ now, setTimer, clearTimer }`（测试注入）；`heartbeatMs`：长读的心跳间隔。
 * 返回四个领域（`membership`、`messages`、`attachments`、`friendAdd`）供会话投影与页面调用；`stop()` 断开所有长读、取消定时器与监听。
 *
 * 各模块共用的三个对象，每次用到时现取成员（身份会切换），不要先解构出来：
 * - `ledger` 账本（group-ledger.mjs）：`store` 当前账本（没绑个人身份为 null），`requireStore()` 同上、没绑就报错，`known` 本机知道的群，`lock(group, run)` 群锁，
 *   `writer(owner?)` 排队前固定个人根与账本，`signMembership(group, type, fields, op)`、`signContent(group, type, fields, op?)` 以本人签一条群事件并入账（后者用本人当前任期），
 *   `receive(group, records, op?)` 别人送来的入账，`admitInvite(group, events, admitHash, peer)` 验收邀请，`enter(group, records, peer)` 非成员自证入群（这两个给
 *   `{ refusal: [status, message] }` 或结果），`introduction(group)` 本人的入群证明 `{ events, neighbors }`（没入过群为 null），`page(group, after, limit)` 给来访者的导出页，
 *   `allEvents(group, from?)`，`routingView(group)` 群的路由视图，`changed(group)` 有新入账，`emit(group)` 告诉 `listeners` 里的监听；
 * - `identity` 身份与签名（group-identity.mjs）：`root` 本人个人根，`machine` 本机机器钥匙，`view` 此刻的 Accord 视图，`inbox` 本机收件公钥（写进邻居快照，供群内加好友），
 *   `adopt(entry)` 换上一份 Accord 快照，`blockedPeer(peer)`，`visibleNeighbors(info)`，`visitor(caller)` 放行的来访者，`standing(info, peer)` 本机与来访者此刻在不在籍 `{ self, peer }`，
 *   `canFollow(info, peer)` 来访者此刻能不能长读，`stamp()` 下一个签发时间，`signed(kind, id, body, version)` 以本人签，
 *   `localMachineId()` 本机 coda/machine@1 记录的 ID（主仓写进好友邀请 header 的 issuerMachine），读不到为 null、下次再读；
 * - `transport` 传输（下面）：`pushOut(group, records)` 推给邻居，`track(task)` 登记后台任务、引擎停止时等它收尾，`retryLater()` 稍后再对齐，`reconcileSoon()` 马上对齐，
 *   `stopped` 引擎已停止。
 */
export async function startGroupEngine(coda, { now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, heartbeatMs } = {}) {
  const accord = accordClient(coda), stateDir = coda.plugin.state, background = new Set(), carry = createCarry(coda);
  // scan：Accord 变了，搬运记录要重读一遍；fullAt：到这时刻再整份读一遍（0 为马上），平时只读新的。
  let scan = true, fullAt = 0, fullTimer = null, adopting = Promise.resolve(), reconciling = null, again = false, retryTimer = null;

  const transport = {
    stopped: false,
    pushOut: (group, records) => sync.pushOut(group, records),
    // 同步循环与后台投递登记在 background：stop() 等它们收尾（落盘写完；它们受停止信号约束，不会被名片查询拖住）。
    track(task) { background.add(task); task.finally(() => background.delete(task)); },
    // 送不到的邀请与退群通知、没收回成的附件：60 秒后再对齐一遍（Accord 变化、重启也会补）。
    retryLater() {
      if (!transport.stopped && retryTimer === null) retryTimer = setTimer(() => { retryTimer = null; transport.reconcileSoon(); }, RETRY_MAX);
    },
    reconcileSoon() {
      again = true;
      reconciling ??= (async () => {
        while (again && !transport.stopped) {
          again = false;
          try { await reconcile(); } catch {}
        }
        reconciling = null;
      })();
      return reconciling;
    },
  };
  const stopped = () => transport.stopped;
  const identity = createIdentity(coda, { accord, now, adopt: entry => adoptSoon(entry) });
  const ledger = createLedger(coda, { accord, identity, transport, now,
    ingested: group => { upkeep.reclaimSoon(group); sync.wake(group); },
    left: (...args) => delivery.departed(...args) });

  // directStores：单聊投影，按个人身份，会话服务用的也是这几份。
  const directStores = new Map();
  function directStore(owner) {
    if (!directStores.has(owner)) directStores.set(owner, createStore(stateDir, owner));
    return directStores.get(owner);
  }
  // 附件存储（单聊、群聊共用，目录名沿用最早只存群附件时的）与附件端点、群内多跳隧道（group-tunnel.mjs）。
  const attachments = createAttachments(join(stateDir, 'group-attachments'), { now });
  const tunnels = createGroupTunnels(coda, { snapshot: ledger.routingView, direct: async () => directPeers(await coda.get(ACCORD)), attachments, setTimer, clearTimer,
    reclaim: (context, sha256) => upkeep.beforeGive(context, sha256) });
  // 附件维护（group-attachment-maintenance.mjs）：撤回、退群后的收回，没收回成的下次对齐再来。
  const upkeep = createAttachmentMaintenance(coda, { attachments, cut: (context, sha256) => tunnels.cutFile(context, sha256), ledger: () => ledger.store, owner: () => identity.root, directStore,
    stopped, track: transport.track, retryLater: transport.retryLater });

  const endpoint = createEndpoint(coda, { self: () => identity.machine, stopped, setTimer, clearTimer });
  const sync = createGroupSync(coda, { setTimer, clearTimer, heartbeatMs, endpoint, ledger, identity, transport });
  const delivery = createDelivery({ ledger, identity, transport, sync, tunnels, upkeep });
  const friendAdd = createFriendAdd(coda, { accord, now, setTimer, clearTimer, ledger, identity, transport });
  const presence = createPresence(coda, {
    kind: GROUP_SYNC, key: SYNC_KEY, now, setTimer, clearTimer,
    onChange: () => { scan = true; fullAt = 0; transport.reconcileSoon(); ledger.emit(null); },
    onRecheck: () => ledger.emit(null),
  });

  // ---- 本人各台之间 ----------------------------------------------------------------------------------------------------
  // 先收别台搬来的，再把本机新入账的搬出去；空间里只有这一台就不写。收的时候有群失败也照样往外搬，最后再抛出、留着重扫。
  async function replicate() {
    const from = ledger.store, owner = identity.root;
    if (!from) return;
    const op = ledger.writer(owner);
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
            const wanted = part.filter((_, index) => !had[index]), results = wanted.length ? await ledger.receive(group, wanted.map(({ record }) => record), op) : [];
            part.forEach(({ index }, at) => { if (had[at]) statuses[index] = 'duplicate'; });
            wanted.forEach(({ index }, at) => { statuses[index] = results[at].status; });
          }
          if (from === ledger.store) await delivery.recoverInvites(from, owner, group);
          return statuses;
        }, { full });
        if (full) {
          fullAt = now() + FULL_SCAN;
          if (fullTimer !== null) clearTimer(fullTimer);
          fullTimer = null;
        }
        if (siblings) fullTimer ??= setTimer(() => { fullTimer = null; scan = true; transport.reconcileSoon(); }, FULL_SCAN);
        fullTimer?.unref?.();
      } catch (e) { scan = true; failure = e; }
    }
    if (siblings) for (const group of ledger.known) if (await from.entered(group, owner)) await carry.write(owner, group, from.exportEvents, () => !transport.stopped && from === ledger.store);
    if (failure) throw failure;
  }

  // ---- 对齐：每个在籍的群连上能搬运的群友、刷新邻居快照、补投邀请；不该连的断开 -----------------------------------------
  async function reconcile() {
    upkeep.retry();
    if (!ledger.store) return;
    try { await replicate(); } catch { transport.retryLater(); }
    if (!ledger.store) return;
    const reach = carriers(identity.view), wanted = new Set(), terms = new Map();
    for (const group of ledger.known) {
      const info = await ledger.store.info(group);
      if (!isMember(info, identity.root)) { await delivery.retryLeaves(group, reach); continue; }
      terms.set(group, (await ledger.store.term(group, identity.root)).hash);
      const peers = [...new Map(reach.filter(peer => isMember(info, peer.author)).map(peer => [peer.machine, peer])).values()];
      for (const peer of peers) wanted.add(sync.ensureLink(group, peer));
      await delivery.refreshNeighbors(group, info, peers);
      delivery.retryInvites(group, info, reach);
    }
    sync.prune(wanted);
    tunnels.setTerms(terms);
    await friendAdd.sweep();
  }

  // ---- 身份切换 --------------------------------------------------------------------------------------------------------
  function closeAll() {
    tunnels.endAll();
    sync.closeAll();
  }
  // 换上一份 Accord 快照；个人身份换了就整套重来。
  async function adopt(entry) {
    const rootBefore = identity.root, nextView = accordView(entry);
    if (nextView.selfRoot !== identity.root) {
      // 先在临时变量里把群目录与各群状态全部载入，成功了才连同新的 Accord 快照一并换上；失败就抛出，view、root 都不变，
      // 不出现旧群列表配新身份的混合状态，下次 Accord 变化再重来。
      const nextRoot = nextView.selfRoot, nextStore = nextRoot ? createGroupStore(stateDir, nextRoot, { now }) : null, nextKnown = [], nextInvites = new Map();
      const nextInbox = nextStore ? (await nextStore.inboxKey()).publicKey : null;
      if (nextStore) for (const group of await friendAdd.recover(nextStore, nextRoot)) {
        nextKnown.push(group);
        await delivery.recoverInvites(nextStore, nextRoot, group, nextInvites);
      }
      identity.view = nextView;
      closeAll();
      ledger.known.clear();
      carry.reset();
      fullAt = 0;
      identity.root = nextRoot;
      ledger.store = nextStore;
      identity.inbox = nextInbox;
      friendAdd.reset();
      for (const group of nextKnown) { ledger.known.add(group); upkeep.reclaimSoon(group); }
      delivery.reset(nextInvites);
    } else identity.view = nextView;
    scan = true;
    delivery.forgetUnsigned();
    endpoint.forget();
    endpoint.readCards(invitees(identity.view));
    if (!endpoint.announced) await endpoint.announce();
    // 换了个人身份，本机的群随之变，通知监听重算（group 为 null：不指某个群）。
    if (identity.root !== rootBefore) ledger.emit(null);
    // 拉黑即断：涉及被拉黑钥匙的出站同步与入站长读立即结束。
    sync.cut(identity.blockedPeer);
    // 缺名片而在退避的同步，Accord 一变就补拨。
    sync.redial();
    await transport.reconcileSoon();
  }
  const adoptSoon = entry => (adopting = adopting.then(() => transport.stopped ? null : adopt(entry)).catch(() => {}));
  // Accord 变了：不再可对话的好友，单聊取件当场断开，不等上一轮对齐做完。
  function heard(entry) {
    if (!transport.stopped) tunnels.setDirect(directPeers(entry).keys());
    return adoptSoon(entry);
  }

  // ---- 启动 ------------------------------------------------------------------------------------------------------------
  const handles = [];
  let watcher = null;
  async function stop() {
    transport.stopped = true;
    await runAll([
      closeAll,
      () => tunnels.setDirect([]),
      () => watcher?.dispose(),
      () => presence.stop(),
      () => sync.dispose(),
      ...handles.map(handle => () => handle.dispose()),
      () => ledger.listeners.clear(),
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

  return {
    membership: createMembership(coda, { accord, now, ledger, identity, transport, delivery, sync, endpoint, presence, refresh: async () => heard(await coda.get(ACCORD)) }),
    messages: createMessages(coda, { ledger, identity, transport }),
    attachments: createGroupAttachments(coda, { ledger, identity, attachments, tunnels, upkeep, directStore }),
    friendAdd: {
      requestFriend: friendAdd.requestFriend,
      prepareFriendApproval: friendAdd.prepareFriendApproval,
      submitFriendInvite: friendAdd.submitFriendInvite,
      dismissFriendRequest: friendAdd.dismissFriendRequest,
      getFriendAddSummary: friendAdd.getFriendAddSummary,
    },
    /** 引擎此刻认的个人身份根；没绑为 null。 */
    selfRoot: () => identity.root,
    onChange(listener) { ledger.listeners.add(listener); return { dispose: () => ledger.listeners.delete(listener) }; },
    stop,
  };
}
