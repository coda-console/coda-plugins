// 群籍变动之后要办到的事，由群籍操作（group-membership.mjs）与引擎的对齐（group-engine.mjs）共用：把 admit 投给受邀人、把本人退群告诉群友，
// 送不到留着、之后的对齐再投；重签本机邻居快照。退群时记下同群的直连好友（state.json 的 pendingLeavePeers），在后台把本人
// leave 补投给还没确认收到的，送不到 60 秒后或 Accord 变化、重启时再试。
import { carriers } from './group-accord.mjs';
import { EVENT_VERSION, GROUP_NEIGHBORS_KIND, eventHash, neighborsId, nodeKey, qualification, signerOf } from './group-events.mjs';
import { isMember } from './group-identity.mjs';

const LEAVE_NOTICE = 5000, INVITE_TIMEOUT = 30_000;
// 对端确定性拒收（请求本身不对、无权、冲突等），重投也一样，不再重试；408、429 是暂时的。
const refused = status => status >= 400 && status < 500 && status !== 408 && status !== 429;

/** `sync`：group-sync.mjs；`tunnels`：group-tunnel.mjs；`upkeep`：group-attachment-maintenance.mjs。 */
export function createDelivery({ ledger, identity, transport, sync, tunnels, upkeep }) {
  // 本机签出、还没交到受邀人手里的 admit：哈希 → { group, invitee }；unsigned：签不出邻居快照时记下那份名单，Accord 变了再试。
  // concludedInvites：本次绑定期间已送达或确定被拒收的邀请，不再从日志找回；leaving：在投的退群通知。
  const undelivered = new Map(), delivering = new Set(), concludedInvites = new Set(), unsigned = new Map(), leaving = new Set();

  // 把 admit 与邀请人的入群证明交给受邀人，他的哪台机器收下都行；都送不到就留着再试，确定性拒收的不再投。
  async function deliver(hash, one, peers) {
    const from = ledger.store;
    if (delivering.has(hash)) return;
    delivering.add(hash);
    let waiting = false;
    try {
      const events = qualification(await ledger.allEvents(one.group, from), identity.root, [hash]);
      if (from !== ledger.store) return;
      for (const peer of peers) {
        try {
          const { status } = await sync.send(one.group, peer, 'invite', { group: one.group, events, admitHash: hash }, { timeout: INVITE_TIMEOUT });
          if (status === 200) { waiting = false; break; }
          waiting ||= !refused(status);
        } catch { waiting = true; }
      }
      if (!waiting && from === ledger.store) {
        undelivered.delete(hash);
        concludedInvites.add(hash);
      }
    } catch { waiting = true; } finally { delivering.delete(hash); }
    if (waiting) transport.retryLater();
  }
  // 把本人退群（连同入群证明，对端漏了前面的也能当场收下）推给一位还没确认收到的群友；对端答 200 且其中的退群都是 accepted / duplicate
  // 才从 pendingLeavePeers 划掉，否则稍后再试。又入了群的不投。
  async function notifyLeave(group, peer, leaveHash) {
    const from = ledger.store, owner = identity.root, key = `${group}\n${peer.machine}`;
    if (leaving.has(key)) return;
    leaving.add(key);
    try {
      if (await from.term(group, owner)) return;
      const events = qualification(await ledger.allEvents(group, from), owner);
      if (from !== ledger.store) return;
      const { status, value } = await sync.send(group, peer, 'sync', { op: 'push', group, events }, { timeout: LEAVE_NOTICE, notice: true });
      const told = events.flatMap((one, index) => (one.author === owner && one.body.type === 'leave' ? [value?.results?.[index]] : []));
      if (status === 200 && told.length && told.every(result => result === 'accepted' || result === 'duplicate')) {
        await ledger.lock(group, async () => {
          const { pendingLeavePeers } = await from.meta(group);
          if (from === ledger.store) await from.setMeta(group, { pendingLeavePeers: pendingLeavePeers.filter(one => one.machine !== peer.machine || one.leaveHash !== leaveHash) });
        });
        return;
      }
    } catch {} finally { leaving.delete(key); }
    transport.retryLater();
  }

  return {
    /** 登记一封刚签出的 admit，送到之前每次对齐都再投。 */
    queueInvite(hash, one) { undelivered.set(hash, one); },
    deliver,
    /** 找回还没生效的本人 admit（重启后，或本人另一台签的）：没被用过，受邀人不在籍、那之后也没入过群。 */
    async recoverInvites(from, owner, group, into = undelivered) {
      if (!isMember(await from.info(group), owner)) return;
      for (const record of await ledger.allEvents(group, from)) {
        const { body } = record, hash = eventHash(record);
        if (record.author !== owner || body.type !== 'admit' || await from.consumed(group, hash) || await from.enteredAt(group, body.invitee) > record.version) continue;
        if (!concludedInvites.has(hash) && !into.has(hash)) into.set(hash, { group, invitee: body.invitee });
      }
    },
    /** 对齐一个在籍的群：还没送到的邀请，受邀人连得到（`reach`）的再投。 */
    retryInvites(group, info, reach) {
      for (const [hash, one] of undelivered) {
        if (one.group !== group) continue;
        if (isMember(info, one.invitee)) { undelivered.delete(hash); continue; }
        const to = reach.filter(each => each.author === one.invitee);
        if (to.length) transport.track(deliver(hash, one, to));
      }
    },
    /** 对齐一个已退的群：还没确认收到退群、又连得到（`reach`）的群友再投。 */
    async retryLeaves(group, reach) {
      for (const target of (await ledger.store.meta(group)).pendingLeavePeers) {
        const peer = reach.find(each => each.author === target.author && each.machine === target.machine);
        if (peer) transport.track(notifyLeave(group, peer, target.leaveHash));
      }
    },
    /** 本人退了群 `group`（`closed` 是刚结束的各期任期哈希）：记下要告诉谁、停掉这个群的全部同步与在途请求、收回附件供应。须在群锁里调。 */
    async departed(group, closed, from, owner) {
      const info = await from.info(group), leaveHash = (await ledger.allEvents(group, from)).filter(one => one.author === owner && one.body.type === 'leave').map(eventHash).at(-1);
      if (from === ledger.store) {
        tunnels.endGroup(group);
        const peers = carriers(identity.view).filter(peer => isMember(info, peer.author)).map(({ author, machine }) => ({ author, machine, leaveHash }));
        await from.setMeta(group, { pendingLeavePeers: peers });
        sync.endGroup(group);
        for (const [hash, one] of undelivered) if (one.group === group) undelivered.delete(hash);
      }
      // 退群已生效：只收回刚结束的各期附件供应（同机另一个人身份在同群的不动），正文留着；收回失败不改变退群结果。
      await upkeep.revokeTerms(group, closed);
      transport.reconcileSoon();
    },
    /** 本机邻居快照：同群、能搬运的直连好友、本机收件公钥与 Coda 机器 ID，没有邻居也发；名单、收件公钥、机器 ID 或任期变了才重签；证书过期签不出就沿用旧的。 */
    async refreshNeighbors(group, info, peers, from = ledger.store) {
      if (from !== ledger.store) return;
      const mine = info.neighbors.find(record => record.author === identity.root && signerOf(record) === identity.machine), term = await from.term(group, identity.root), id = await identity.localMachineId();
      if (!term || from !== ledger.store) return;
      const list = [...new Map(peers.map(({ author, machine }) => [nodeKey({ author, machine }), { author, machine }]))].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, node]) => node);
      const { inbox } = identity, key = JSON.stringify([list.map(nodeKey), inbox, id, term.hash]);
      if ((mine && JSON.stringify([mine.body.peers.map(nodeKey), mine.body.inboxPublicKey ?? null, mine.body.machineId ?? null, mine.body.termHash]) === key) || unsigned.get(group) === key) return;
      try {
        const { certFrom, certUntil } = identity.view, version = Math.max(certFrom ?? 0, Math.min(Math.max(identity.stamp(), (mine?.version ?? 0) + 1), certUntil ?? Infinity));
        const record = await identity.signed(GROUP_NEIGHBORS_KIND, neighborsId(group, identity.machine), { v: EVENT_VERSION, group, type: 'neighbors', termHash: term.hash, peers: list, inboxPublicKey: inbox,
          ...(id ? { machineId: id } : {}) }, version);
        if (from !== ledger.store) return;
        await from.ingest(group, [{ record, signer: signerOf(record) }]);
        if (from !== ledger.store) return;
        unsigned.delete(group);
        ledger.changed(group);
      } catch { if (from === ledger.store) unsigned.set(group, key); }
    },
    /** 换了个人身份：只留新身份待投的邀请。 */
    reset(invites) {
      undelivered.clear();
      concludedInvites.clear();
      for (const [hash, one] of invites) undelivered.set(hash, one);
    },
    /** Accord 变了：没签出来的邻居快照可以再试。 */
    forgetUnsigned() { unsigned.clear(); },
  };
}
