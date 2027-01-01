// 群管理页（view/）的后端：把群引擎的读写收成一张动作表，既登记为 `coda.self.handle`，也经页面消息桥（main.mjs）供页面调用。
// 全局拉黑名单直接读本机 Accord 的原始 status.blocked（含不是好友的公钥），只在这里读写，不进 friends/machine@1。
import { identityTitles, isAuthor } from '@coda-console/protocol/accord';
import { ACCORD, accordView } from './group-accord.mjs';
import { CHUNK_BYTES } from './attachments.mjs';
import { isGroupId } from './group-events.mjs';
import { groupNames, groupTitle } from './group-title.mjs';
import { resolveAccordPeers } from './identity.mjs';

/** 快照的形状：页面只合并同一版的，别的当作那台的插件要升级。 */
export const SNAPSHOT_VERSION = 3;
const PROVIDE = 'friend-chat.provideSessions';
// 附件正文按块进出：每块原始至多 48 KiB（base64 至多 64 KiB），请求与返回都远低于 128 KiB 的页面消息与 1 MiB 的 coda.self 返回上限。
// 不用重复分组，免得长输入上回溯；长度另核是 4 的倍数。
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/, MAX_CHUNK_BASE64 = Math.ceil(CHUNK_BYTES / 3) * 4;

/** `coda`：插件宿主；`groups`：群引擎。返回 `{ 动作名: (input) => 结果 }`。 */
export function createGroupViewBridge(coda, groups) {
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const text = (value, what) => {
    if (typeof value !== 'string' || !value.trim()) throw fail('invalid_input', `${what}不能为空`);
    return value.trim();
  };
  const groupId = input => {
    if (!isGroupId(input?.group)) throw fail('invalid_input', '群 ID 不合法');
    return input.group;
  };
  const authorOf = input => {
    if (!isAuthor(input?.author)) throw fail('invalid_input', '须为 ed25519:… 公钥');
    return input.author;
  };
  const checkRoot = (owner, actual = groups.selfRoot()) => {
    if (owner !== actual) throw fail('invalid_state', '个人身份已切换，请刷新并重新核对身份');
  };
  // self.handle 保留原入参。页面把身份和必填字段一起封装，旧持有机也会因缺少顶层业务字段而拒绝。
  const personal = action => async (input, { fromView } = {}) => {
    if (!fromView) return action(input, groups.selfRoot());
    const payload = input.payload;
    if (!isAuthor(payload?.expectedRoot)) throw fail('invalid_input', '缺少有效的个人身份，请升级好友对话插件并刷新群聊页面，重新核对身份');
    checkRoot(payload.expectedRoot);
    return action(payload, payload.expectedRoot, true);
  };
  const invitation = action => personal((input, owner, fromView) => {
    if (fromView && !input?.admitHash) throw fail('invalid_input', '请刷新后重新核对邀请');
    return action(groupId(input), owner, input.admitHash);
  });
  // 一块 base64 正文：标准 base64（长度为 4 的倍数），解码后 1 字节到 48 KiB。
  const chunkOf = (value, what) => {
    const problem = () => fail('invalid_input', `${what}须为 base64，解码后 1 字节到 ${CHUNK_BYTES} 字节`);
    if (typeof value !== 'string' || !value || value.length % 4 !== 0 || value.length > MAX_CHUNK_BASE64 || !BASE64.test(value)) throw problem();
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length < 1 || bytes.length > CHUNK_BYTES) throw problem();
    return bytes;
  };

  // 页面只拿到状态、申请 ID、期限与冲突原因。
  const friendState = one => (one ? { status: one.status, ...(one.requestId ? { requestId: one.requestId, expires: one.expires } : {}), ...(one.group ? { group: one.group } : {}),
    ...(one.error ? { error: one.error } : {}) } : null);

  // 写已成功后再附刷新快照：快照读失败不能把已提交的操作报成失败，带 snapshotError 让页面照成功处理并重读核对。
  async function committed(result) {
    try { return { result, snapshot: await groupSnapshot() }; } catch (e) { return { result, snapshotError: String(e?.message ?? e) }; }
  }

  async function groupSnapshot() {
    const entry = await coda.get(ACCORD), view = accordView(entry), certificate = entry?.status?.certificate ?? null;
    const root = view.selfRoot;
    checkRoot(root);
    // 与会话投影同一口径：个人根签名、证书 active（宿主按时间窗口算好的）。
    const peers = resolveAccordPeers(entry), certActive = peers.canSign;
    const listed = (await groups.membership.listGroups()).filter(info => info.active || info.history);
    const invites = await groups.membership.listPendingInvites();
    // 在籍群的加好友摘要（只读，引擎已不含私钥与邀请凭据）；下面逐字段取，不整体转交页面。
    const adds = new Map(await Promise.all(listed.filter(info => info.active).map(async info => [info.group, await groups.friendAdd.getFriendAddSummary(info.group)])));
    const friends = groups.membership.listInvitees(), blocked = entry?.status?.blocked ?? [];
    // 群标题与成员名同会话投影用一套展示名，别的列表按页面上的所有人一起算。
    const names = groupNames(root, peers.friends, listed);
    const titles = identityTitles([...new Set([...(root ? [root] : []), ...friends.map(one => one.author), ...blocked.map(one => one.author),
      ...invites.map(one => one.from.author), ...[...adds.values()].flatMap(add => add.pending.map(one => one.requester)),
      ...listed.flatMap(info => [...info.members.map(member => member.author), ...Object.values(info.neighbors).flat()])])]);
    const provideSessions = (await coda.settings?.get())?.[PROVIDE] !== false;
    checkRoot(root);
    return {
      v: SNAPSHOT_VERSION, root, certActive,
      ...(Number.isFinite(certificate?.until) ? { certUntil: certificate.until } : {}),
      provideSessions,
      groups: listed.map(info => {
        const add = adds.get(info.group), statusOf = author => add?.members.find(one => one.author === author);
        // title 是展示标题，name 是真正的群名，没有为空串。
        return {
          group: info.group, title: groupTitle(info, root, names), name: info.title ?? '', active: info.active, size: info.size,
          members: info.members.map(member => ({ author: member.author, name: names.get(member.author),
            self: member.author === root, link: member.author === root ? null : groups.membership.reachability(info.group, member.author), blocked: view.blocked.has(member.author),
            friend: friendState(statusOf(member.author)) })),
          neighbors: Object.fromEntries(Object.entries(info.neighbors).map(([author, peers]) => [author, peers.map(peer => ({ author: peer, name: titles.get(peer) }))])),
          incoming: (add?.pending ?? []).map(one => ({ requestId: one.requestId, requester: one.requester, name: titles.get(one.requester), expires: one.expires, receivedAt: one.receivedAt })),
        };
      }),
      pendingInvites: invites.map(one => ({ group: one.group, title: one.title ?? titles.get(one.from.author), admitHash: one.admitHash,
        inviter: { author: one.from.author, name: titles.get(one.from.author) } })),
      friends: friends.map(one => ({ ...one, name: titles.get(one.author) })),
      blocked: blocked.map(one => ({ author: one.author, since: one.since, name: titles.get(one.author) })),
    };
  }

  return {
    groupSnapshot,
    groupCreate: personal((input, owner) => groups.membership.createGroup({ title: input?.title }, owner)),
    // 只认人：须是这台此刻绑定了个人身份的直连未拉黑好友，走哪条通道由引擎定。
    groupInvite: personal(async (input, owner) => {
      const group = groupId(input), view = accordView(await coda.get(ACCORD));
      checkRoot(owner, view.selfRoot);
      if (!groups.membership.listInvitees().some(one => one.author === input?.author)) throw fail('invalid_input', '对方不是可邀请的直连好友');
      return groups.membership.inviteFriend(group, { author: input.author }, owner);
    }),
    groupAcceptInvite: invitation(groups.membership.acceptInvite),
    groupDeclineInvite: invitation(async (...args) => { await groups.membership.declineInvite(...args); return {}; }),
    groupRename: personal((input, owner) => groups.membership.updateTitle(groupId(input), text(input?.title, '群名'), owner)),
    groupLeave: personal((input, owner) => groups.membership.leaveGroup(groupId(input), owner)),
    async groupBlock(input) {
      const author = authorOf(input);
      if (author === groups.selfRoot() || author === accordView(await coda.get(ACCORD)).selfMachine) throw fail('invalid_input', '不能拉黑自己');
      await groups.membership.blockAuthor(author);
      return {};
    },
    async groupUnblock(input) { await groups.membership.unblockAuthor(authorOf(input)); return {}; },
    // 群内免扫码加好友：写动作回 `{ result, snapshot | snapshotError }`；prepare 只读，回已复验的申请原件，交页面的 window.coda.sealFriendInvite 封邀请。
    async 'friend-request-send'(input) {
      const group = groupId(input), target = authorOf({ author: input?.targetAuthor });
      return committed(await groups.friendAdd.requestFriend(group, target));
    },
    async 'friend-request-prepare'(input) {
      const { request, group, requestId, requester, expires } = await groups.friendAdd.prepareFriendApproval(groupId(input), text(input?.requestId, '申请 ID'));
      return { request, group, requestId, requester, expires };
    },
    async 'friend-request-approve'(input) {
      const group = groupId(input), requestId = text(input?.requestId, '申请 ID');
      if (input.envelope === null || typeof input.envelope !== 'object') throw fail('invalid_input', '邀请封套不能为空');
      return committed(await groups.friendAdd.submitFriendInvite(group, requestId, input.envelope));
    },
    async 'friend-request-dismiss'(input) {
      const group = groupId(input);
      return committed(await groups.friendAdd.dismissFriendRequest(group, text(input?.requestId, '申请 ID')));
    },
    // 群内多跳隧道：到群友的最短路、把附件分享给群、经隧道向群友取附件。附件正文只按 base64 小块进出（见 CHUNK_BYTES），
    // 不收页面给的磁盘路径；大附件分块登记，取回的先落本机存储，再分段读回。
    async groupRoutes(input) {
      const group = groupId(input);
      return groups.attachments.listGroupRoutes(group, input.targetAuthor === undefined ? undefined : authorOf({ author: input.targetAuthor }));
    },
    async registerGroupAttachment(input) {
      const group = groupId(input);
      return groups.attachments.registerGroupAttachment({ group, bytes: chunkOf(input.bytesBase64, '附件'), name: input.name, mime: input.mime });
    },
    async beginGroupAttachment(input) {
      const group = groupId(input);
      return groups.attachments.beginGroupAttachment({ group, size: input.size, sha256: input.sha256, name: input.name, mime: input.mime });
    },
    async appendGroupAttachment(input) {
      const uploadId = text(input?.uploadId, '上传 ID');
      return groups.attachments.appendGroupAttachment({ uploadId, offset: input.offset, bytes: chunkOf(input.bytesBase64, '这一块') });
    },
    commitGroupAttachment: async input => groups.attachments.commitGroupAttachment({ uploadId: text(input?.uploadId, '上传 ID') }),
    async fetchGroupAttachment(input) {
      const group = groupId(input), fromAuthor = authorOf({ author: input.fromAuthor });
      const messages = await groups.attachments.attachedMessages(group);
      const source = messages.find(one => one.author === fromAuthor && one.attachments.some(file =>
        file.sha256 === input.sha256 || file.preview?.sha256 === input.sha256));
      const { sha256, size } = await groups.attachments.cacheGroupAttachment({ group, fromAuthor, fromMachine: source?.machine, sha256: input.sha256 });
      return { sha256, size, chunkBytes: CHUNK_BYTES };
    },
    async readGroupAttachmentChunk(input) {
      const group = groupId(input);
      const { offset, size, eof, bytes } = await groups.attachments.readGroupAttachmentChunk({ group, sha256: input.sha256, offset: input.offset, length: input.length });
      return { offset, size, eof, bytesBase64: bytes.toString('base64') };
    },
  };
}
