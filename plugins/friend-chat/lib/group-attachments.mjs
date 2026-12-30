// 群与单聊的附件：登记、分块上传、取件、读回、接管、撤回登记、打开与持有清单，以及群内路由与隧道。
// 正文存在 attachments.mjs，隧道是 group-tunnel.mjs，撤回、退群后的收回归 group-attachment-maintenance.mjs。
import { buildGroupGraph, findShortestGroupRoute } from './group-routing.mjs';
import { dmConversationId } from './identity.mjs';

/** `ledger`、`identity` 见 group-engine.mjs；`attachments`：附件存储；`directStore(owner)`：单聊投影。 */
export function createGroupAttachments(coda, { ledger, identity, attachments, tunnels, upkeep, directStore }) {
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  // 取件的落点：对方开始给正文时先告诉 `onStart`。
  const started = (sink, onStart) => ({ ...sink, start(from) { onStart?.(); return sink.start(from); } });
  // 本机在 `group` 的本人当前任期 termHash；不在籍给 invalid_state。
  async function memberTerm(group) {
    const term = await ledger.requireStore().term(group, identity.root);
    if (!term) throw fail('invalid_state', '本机不是这个群的成员');
    return term.hash;
  }

  return {
    /**
     * 群内到其他在籍的人各台机器的确定性最短路（按双向邻居图，第一跳是本机实际绑定的直连好友）：`{ group, routes: [{ target: { author, machine }, route }] }`，
     * route 是含本机的 `[self, hop1, ..., target]`，不可达为 null；给了 `targetAuthor` 只列它。
     */
    async listGroupRoutes(group, targetAuthor) {
      const graph = buildGroupGraph(await ledger.routingView(group) ?? {});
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
      if (!await ledger.requireStore().entered(group, identity.root)) throw fail('invalid_state', '本机没有加入过这个群');
      return attachments.readChunk({ context: group, sha256, offset, length });
    },
    /** 直连向好友 `peer` 的机器 `machine`（发出那条消息的那台）取单聊附件存进本机：`{ peer, machine, sha256, size?, signal?, onStart? }`，同 cacheGroupAttachment；失败的意思见 pullDirectAttachment。 */
    async cacheDirectAttachment({ peer, machine, sha256, size, signal, onStart }) {
      ledger.requireStore();
      const conv = dmConversationId(identity.root, peer), owner = identity.root;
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
    attachedMessages: group => ledger.requireStore().attached(group, { blocked: identity.view.blocked }),
    /** 经群内隧道拨群友的端点：`{ group, targetAuthor, targetMachine?, endpoint, signal?, maxAttempts? }`，给 `Duplex`。 */
    openGroupTunnel: options => tunnels.openGroupTunnel(options),
  };
}
