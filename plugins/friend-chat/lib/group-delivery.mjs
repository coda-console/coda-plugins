// 群籍变动之后要办到的事，由群籍操作（group-membership.mjs）与引擎的对齐（group-engine.mjs）共用：把 admit 投给受邀人、把本人入群退群告诉群友，
// 之后的对齐再投；重签本机邻居快照。该投哪些邀请每次从群日志现推（group-state.mjs 的 invited），没送到的一直投，答过 200 或他的机器都明确拒收的不再投。
// 退群时记下同群的直连好友（state.json 的 pendingLeavePeers），在后台把本人 leave 补投给还没确认收到的，送不到 60 秒后或 Accord 变化、重启时再试。
import { carriers } from './group-accord.mjs';
import { EVENT_VERSION, GROUP_NEIGHBORS_KIND, eventHash, neighborsId, nodeKey, qualification, signerOf } from './group-events.mjs';
import { isMember } from './group-identity.mjs';

const LEAVE_NOTICE = 5000, INVITE_TIMEOUT = 30_000;
// 对端确定性拒收（请求本身不对、无权、冲突等），重投也一样，不再重试；408、429 是暂时的。
const refused = status => status >= 400 && status < 500 && status !== 408 && status !== 429;

/** 一位已邀请的人此刻的状态。`outdated`：他连得到的机器都是旧版；`answered`：本次运行期间他收下过这封邀请。没有通道、送不到、被拒收都是 waiting，不让人看出被拉黑。 */
export const inviteState = ({ outdated, answered }) => (outdated ? 'outdated' : answered ? 'delivered' : 'waiting');

/** `sync`：group-sync.mjs；`tunnels`：group-tunnel.mjs；`upkeep`：group-attachment-maintenance.mjs。 */
export function createDelivery({ ledger, identity, transport, sync, tunnels, upkeep }) {
  // 按 admit 的哈希记：delivering 在投的，stopped 不再自动投的（有一台答 200，或都明确拒收）；
  // answers 有一台答过 200（收下了）或 409（没用了）的 → 这个状态码，再邀请要签新的。都只管本次运行期间。
  // unsigned：签不出邻居快照时记下那份名单，Accord 变了再试；leaving：在投的退群通知。
  const delivering = new Set(), stopped = new Set(), answers = new Map(), unsigned = new Map(), leaving = new Set();

  // 把 admit 与邀请人的入群证明交给受邀人，他的哪台机器收下都行；有一台答 200，或都明确拒收就停，否则稍后再投。
  async function deliver(group, hash, peers) {
    const from = ledger.store;
    if (delivering.has(hash)) return;
    delivering.add(hash);
    stopped.delete(hash);
    let again = false;
    try {
      const events = qualification(await ledger.allEvents(group, from), identity.root, [hash]);
      if (from !== ledger.store) return;
      for (const peer of peers) {
        try {
          const { status } = await sync.send(group, peer, 'invite', { group, events, admitHash: hash }, { timeout: INVITE_TIMEOUT });
          if (status === 200 || status === 409) answers.set(hash, status);
          if (status === 200) { again = false; break; }
          again ||= !refused(status);
        } catch { again = true; }
      }
      if (!again) { stopped.add(hash); return; }
    } catch {} finally { delivering.delete(hash); }
    transport.retryLater();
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

  const delivery = {
    deliver,
    /** 这封邀请有一台答过的 200 或 409，都没有为 undefined。 */
    answer: hash => answers.get(hash),
    /** 对齐一个在籍的群：本人邀请了、还没入群的人（`info.invited`），连得到（`reach`）的再投，不再自动投的除外。 */
    retryInvites(group, info, reach) {
      for (const { author, hash } of info.invited) {
        const to = reach.filter(each => each.author === author);
        if (to.length && !stopped.has(hash)) transport.track(deliver(group, hash, to));
      }
    },
    /** 对齐一个已退的群：还没确认收到退群、又连得到（`reach`）的群友再投。 */
    async retryLeaves(group, reach) {
      for (const target of (await ledger.store.meta(group)).pendingLeavePeers) {
        const peer = reach.find(each => each.author === target.author && each.machine === target.machine);
        if (peer) transport.track(notifyLeave(group, peer, target.leaveHash));
      }
    },
    /** 本人刚凭 `peer` 投来的邀请入了群：签初始邻居快照，再在后台把入群证明推给他；推不到也不要紧，同步连上他时被拒会再推一次。 */
    async joined(group, peer, from) {
      const info = await from.info(group);
      await delivery.refreshNeighbors(group, info, carriers(identity.view).filter(one => isMember(info, one.author)), from);
      transport.track((async () => {
        const proof = await ledger.introduction(group);
        if (from === ledger.store) await sync.send(group, peer, 'sync', { op: 'push', group, ...proof });
      })().catch(() => {}));
    },
    /** 本人退了群 `group`（`closed` 是刚结束的各期任期哈希）：记下要告诉谁、停掉这个群的全部同步与在途请求、收回附件供应。须在群锁里调。 */
    async departed(group, closed, from, owner) {
      const info = await from.info(group), leaveHash = (await ledger.allEvents(group, from)).filter(one => one.author === owner && one.body.type === 'leave').map(eventHash).at(-1);
      if (from === ledger.store) {
        tunnels.endGroup(group);
        const peers = carriers(identity.view).filter(peer => isMember(info, peer.author)).map(({ author, machine }) => ({ author, machine, leaveHash }));
        await from.setMeta(group, { pendingLeavePeers: peers });
        sync.endGroup(group);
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
    /** Accord 变了：没签出来的邻居快照可以再试。 */
    forgetUnsigned() { unsigned.clear(); },
  };
  return delivery;
}
