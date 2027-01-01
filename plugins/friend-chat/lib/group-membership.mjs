// 群籍：建群、邀请、改名、退群、拉黑，以及列群、群概况、连接状态、会话由谁发布。投邀请、告诉群友入群退群、邻居快照在 group-delivery.mjs；收到邀请当场入群在 group-ledger.mjs。
import { randomBytes } from 'node:crypto';
import { carriers, invitees } from './group-accord.mjs';
import { inviteState } from './group-delivery.mjs';
import { deriveGroupId, eventHash } from './group-events.mjs';
import { isMember } from './group-identity.mjs';

const OUTDATED = '对方的「好友对话」版本较旧，不支持现在的群聊，请让对方把插件升级到 0.13.0 或更新';

/** `ledger`、`identity`、`transport` 见 group-engine.mjs；`refresh()`：重读 Accord 并换上。 */
export function createMembership(coda, { accord, ledger, identity, transport, delivery, sync, endpoint, presence, refresh }) {
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const channelsTo = author => carriers(identity.view).filter(peer => peer.author === author);

  /**
   * 群概况：`{ group, title（群名，没有为 null）, active, history（本地有过文本消息）, members: [{ author }], invited: 本人邀请了、还没入群的人 [{ author, state（见 inviteState） }]，不在籍为空, speakers: 发过言的人（含已退群的）[], neighbors: { [author]: 他各台机器直连的群友[] }, size }`，邻居只列没被拉黑的；
   * size 是已入账的事件条数，同一个群在本人各台上条数多的较新。
   */
  async function getGroup(group) {
    const info = await ledger.requireStore().info(group), neighbors = {};
    for (const record of identity.visibleNeighbors(info)) neighbors[record.author] = [...new Set([...neighbors[record.author] ?? [], ...record.body.peers.map(peer => peer.author)])].sort();
    const active = isMember(info, identity.root);
    const invited = active ? info.invited.map(({ author, hash }) => ({ author, state: inviteState({ outdated: endpoint.allOutdated(channelsTo(author)), answered: delivery.answer(hash) === 200 }) })) : [];
    return { group, title: info.title, active, history: info.texts > 0, members: info.members, invited, speakers: info.speakers, neighbors, size: info.size };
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
     * 邀请好友 `{ author }`（只认人）：签 admit、落盘后返回；经 POST invite 投给他连得到的机器在后台进行，没送到就一直补投。
     * 对他已有一封没作废的邀请时不再签，给回那一封并立即再投；那封他有一台答过 200 或 409 的，签新的。先把他各台的名片读一遍，都是旧版插件时不签。
     */
    async inviteFriend(group, { author } = {}, expectedRoot) {
      const op = ledger.writer(expectedRoot);
      await endpoint.readCards(channelsTo(author));
      const admitHash = await ledger.lock(group, async () => {
        op.check();
        const info = await op.from.info(group);
        if (!isMember(info, op.owner)) throw fail('invalid_state', '本机不是这个群的成员');
        if (isMember(info, author)) throw fail('invalid_state', '对方已是群成员');
        if (identity.view.blocked.has(author)) throw fail('invalid_input', '对方已被拉黑');
        if (endpoint.allOutdated(channelsTo(author))) throw fail('invalid_state', OUTDATED);
        return info.invited.find(one => one.author === author && !delivery.answer(one.hash))?.hash ?? eventHash(await ledger.signMembership(group, 'admit', { invitee: author }, op));
      });
      if (op.from === ledger.store && channelsTo(author).length) transport.track(delivery.deliver(group, admitHash, channelsTo(author)));
      return { admitHash };
    },
    /** 此刻能邀请的好友（按人合并各条通道）：`[{ author, outdated }]`，outdated 是他连得到的机器都是旧版插件，要先升级。 */
    listInvitees() {
      const channels = invitees(identity.view), people = [...new Set(channels.map(one => one.author))];
      return people.map(author => ({ author, outdated: endpoint.allOutdated(channels.filter(one => one.author === author)) }));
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
      const states = channelsTo(author).map(({ machine }) => sync.reach(group, machine));
      return ['ready', 'pending', 'no_card'].find(state => states.includes(state)) ?? 'none';
    },
    /** 本机该发布哪些群的会话，见 group-presence.mjs。 */
    claimSessions: (groups, publishes) => presence.claim({ root: identity.root, publishes, groups }),
  };
}
