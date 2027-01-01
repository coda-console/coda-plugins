// 群籍：建群、邀请、同意与拒绝、改名、退群、拉黑，以及列群、群概况、连接状态、会话由谁发布。投邀请、告诉群友退群、邻居快照在 group-delivery.mjs。
import { randomBytes } from 'node:crypto';
import { carriers, invitees } from './group-accord.mjs';
import { deriveGroupId, eventHash, qualification, signerOf } from './group-events.mjs';
import { isMember } from './group-identity.mjs';

const OUTDATED = '对方的「好友对话」版本较旧，不支持现在的群聊，请让对方把插件升级到 0.13.0 或更新';

/** `ledger`、`identity`、`transport` 见 group-engine.mjs；`refresh()`：重读 Accord 并换上。 */
export function createMembership(coda, { accord, now, ledger, identity, transport, delivery, sync, endpoint, presence, refresh }) {
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });

  /**
   * 群概况：`{ group, title（群名，没有为 null）, active, history（本地有过文本消息）, members: [{ author }], speakers: 发过言的人（含已退群的）[], neighbors: { [author]: 他各台机器直连的群友[] }, size }`，邻居只列没被拉黑的；
   * size 是已入账的事件条数，同一个群在本人各台上条数多的较新。
   */
  async function getGroup(group) {
    const info = await ledger.requireStore().info(group), neighbors = {};
    for (const record of identity.visibleNeighbors(info)) neighbors[record.author] = [...new Set([...neighbors[record.author] ?? [], ...record.body.peers.map(peer => peer.author)])].sort();
    return { group, title: info.title, active: isMember(info, identity.root), history: info.texts > 0, members: info.members, speakers: info.speakers, neighbors, size: info.size };
  }

  return {
    /** 建群：本机签 create，群 ID 由本人、本机机器钥匙与随机 nonce 派生。群名可以不给，空白当没给。 */
    async createGroup({ title } = {}, expectedRoot) {
      const op = ledger.writer(expectedRoot);
      const nonce = randomBytes(16).toString('hex'), group = deriveGroupId(op.owner, identity.machine, nonce), name = typeof title === 'string' ? title.trim() : title;
      await ledger.lock(group, () => ledger.signMembership(group, 'create', { nonce, ...(name === undefined || name === '' ? {} : { title: name }) }, op));
      await op.from.setMeta(group, {});
      // 首张邻居快照（带收件公钥）随即签出，没有邻居也发。
      await transport.reconcileSoon();
      return { group };
    },

    /**
     * 邀请好友 `{ author }`（只认人）：签 admit、落盘、登记待投递后立即返回；经 POST invite 投给他连得到的机器在后台进行，送不到留着，之后补投。
     * 他连得到的机器都是旧版插件时不签。
     */
    async inviteFriend(group, { author } = {}, expectedRoot) {
      const op = ledger.writer(expectedRoot), peers = () => carriers(identity.view).filter(peer => peer.author === author);
      const one = await ledger.lock(group, async () => {
        op.check();
        const info = await op.from.info(group);
        if (!isMember(info, op.owner)) throw fail('invalid_state', '本机不是这个群的成员');
        if (isMember(info, author)) throw fail('invalid_state', '对方已是群成员');
        if (identity.view.blocked.has(author)) throw fail('invalid_input', '对方已被拉黑');
        if (endpoint.allOutdated(peers())) throw fail('invalid_state', OUTDATED);
        const hash = eventHash(await ledger.signMembership(group, 'admit', { invitee: author }, op)), entry = { group, invitee: author };
        if (op.from === ledger.store) delivery.queueInvite(hash, entry);
        return { hash, entry };
      });
      if (op.from === ledger.store && peers().length) transport.track(delivery.deliver(one.hash, one.entry, peers()));
      return { admitHash: one.hash };
    },
    /** 此刻能邀请的好友（按人合并各条通道）：`[{ author, outdated }]`，outdated 是他连得到的机器都是旧版插件，要先升级。 */
    listInvitees() {
      const channels = invitees(identity.view), people = [...new Set(channels.map(one => one.author))];
      return people.map(author => ({ author, outdated: endpoint.allOutdated(channels.filter(one => one.author === author)) }));
    },

    /** 同意待处理邀请：邀请人的入群证明入账、本人签 join、签初始邻居快照后立即返回；推给邀请人、与同群直连好友同步补齐历史在后台进行。 */
    async acceptInvite(group, expectedRoot, selected) {
      const op = ledger.writer(expectedRoot), { from, owner } = op;
      const { invite } = await ledger.lock(group, async () => {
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
          const results = await ledger.receive(group, pending.events, op);
          partial ||= results.some(one => ['accepted', 'pending'].includes(one.status));
          await ledger.signMembership(group, 'join', { admitHash }, op);
          await from.setMeta(group, { pendingInvites: {}, pendingLeavePeers: [] });
          return { invite: pending };
        } catch (e) {
          // 清理过旧邀请或已导入入群证明，后续签发失败也不能声称什么都没写。
          if (partial && e.effects === 'none') throw coda.error(e.code, e.message, { effects: 'some' });
          throw e;
        }
      });
      const info = await from.info(group);
      await delivery.refreshNeighbors(group, info, carriers(identity.view).filter(peer => isMember(info, peer.author)), from);
      // 推不到也不要紧：同步连上邀请人时被拒会再把入群证明推过去。
      transport.track((async () => {
        const neighbors = (await from.info(group)).neighbors.filter(one => one.author === owner && signerOf(one) === identity.machine), events = qualification(await ledger.allEvents(group, from), owner);
        if (from === ledger.store) await sync.send(group, invite.from, 'sync', { op: 'push', group, events, neighbors });
      })().catch(() => {}));
      transport.reconcileSoon();
      return { group };
    },

    /** 拒绝邀请：记下拒过，同一条邀请再投来不再列出。 */
    async declineInvite(group, expectedRoot, selected) {
      const op = ledger.writer(expectedRoot);
      await ledger.lock(group, async () => {
        const pendingInvites = { ...(await op.from.meta(group)).pendingInvites };
        if (selected !== undefined && (!Object.hasOwn(pendingInvites, selected) || pendingInvites[selected].declined ||
          await op.from.consumed(group, selected))) throw fail('invalid_state', '这封邀请已失效，请刷新后重新核对');
        await op.verify();
        for (const hash of selected === undefined ? Object.keys(pendingInvites) : [selected]) pendingInvites[hash] = { declined: true, at: now() };
        await op.from.setMeta(group, { pendingInvites });
      });
      if (op.from === ledger.store) ledger.emit(group);
    },

    async updateTitle(group, title, expectedRoot) {
      const op = ledger.writer(expectedRoot);
      const record = await ledger.lock(group, async () => {
        await op.verify();
        return ledger.signContent(group, 'profile', { title }, op);
      });
      if (op.from === ledger.store) transport.pushOut(group, [record]);
      return { id: record.id, hash: eventHash(record) };
    },

    /**
     * 退群：对本人开着的每一期（通常一期）签 leave，把能直连的群友记进 pendingLeavePeers，立即停掉这个群的全部同步
     * 与在途请求；leave 由后台补投给它们，各自确认入账才划掉。本人别的机器经搬运记录得知，随之停下。
     */
    async leaveGroup(group, expectedRoot) {
      const op = ledger.writer(expectedRoot);
      return ledger.lock(group, async () => {
        op.check();
        const entries = await op.from.openEntries(group, op.owner);
        if (!entries.length) throw fail('invalid_state', '本机不是这个群的成员');
        let record;
        for (const entryHash of entries) record = await ledger.signMembership(group, 'leave', { entryHash }, op);
        await delivery.departed(group, entries, op.from, op.owner);
        return { id: record.id, hash: eventHash(record) };
      });
    },

    /** 全局拉黑 / 取消拉黑一把公钥（个人根或机器钥匙），随即按新的拉黑表断流、重对邻居。 */
    async blockAuthor(author) { const result = await accord.block(author); await refresh(); return result; },
    async unblockAuthor(author) { const result = await accord.unblock(author); await refresh(); return result; },

    /** 本人入过的群。 */
    async listGroups() {
      if (!ledger.store) return [];
      const groups = [];
      for (const group of ledger.known) if (await ledger.store.entered(group, identity.root)) groups.push(await getGroup(group));
      return groups;
    },
    getGroup,
    /** 本机对群友 `author` 的直连状态（他任一台机器连得上就算）：`none` 没有直连好友通道；`ready` 有通道且群同步名片已发现或同步已建立；`no_card` 有通道但名片读不到；`pending` 有通道、名片还在查。 */
    reachability(group, author) {
      const states = carriers(identity.view).filter(peer => peer.author === author).map(({ machine }) => sync.reach(group, machine));
      return ['ready', 'pending', 'no_card'].find(state => states.includes(state)) ?? 'none';
    },
    /** 本机该发布哪些群的会话，见 group-presence.mjs。 */
    claimSessions: (groups, publishes) => presence.claim({ root: identity.root, publishes, groups }),
    /** 待处理邀请 `[{ group, admitHash, title（建群时的群名，没有为 null）, from: { author }, receivedAt }]`。 */
    async listPendingInvites() {
      if (!ledger.store) return [];
      const invites = [];
      for (const group of ledger.known) {
        const { pendingInvites } = await ledger.store.meta(group);
        if (isMember(await ledger.store.info(group), identity.root)) continue;
        for (const [admitHash, one] of Object.entries(pendingInvites)) {
          if (!one.declined && !await ledger.store.consumed(group, admitHash)) invites.push({ group, admitHash, title: one.title, from: { author: one.from.author }, receivedAt: one.receivedAt });
        }
      }
      return invites;
    },
  };
}
