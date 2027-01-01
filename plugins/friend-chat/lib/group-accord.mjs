// 群引擎对 coda/accord@1（API Level 39）的适配：签发、独立验签、全局拉黑、按本机 Accord 快照判谁能搬运群同步，
// 以及群内加好友时 C 端凭邀请接入通道（`accept`）并与签发人互认（`handshake`）。
// - 签发新群事件只用个人身份（`expectAuthor: selfRoot`，从不带 `signer: 'machine'`）：24h 个人证书过期或没绑个人根时宿主报 invalid_state，
//   不退回裸机器钥匙；
// - 入站的每条原件都经宿主 `verify`，`ok` 且作者对得上才把宿主给的 `signer` 交给状态机；
// - 搬运（出站选邻居、入站放行）只看机器钥匙与绑定署的作者，不看 24h 证书此刻是否有效（`bound`、`author` 可以已失效）。
import { GROUP_EVENT_KIND, GROUP_NEIGHBORS_KIND } from './group-events.mjs';
import { REQUEST_KIND } from './group-seal.mjs';

export const ACCORD = { kind: 'coda/accord@1', id: 'local' };
const KINDS = new Set([GROUP_EVENT_KIND, GROUP_NEIGHBORS_KIND]);

const NO_IDENTITY = '请先在「设置 › 身份」绑定个人身份';
const NOT_ACTIVE = '本机签名证书已过期或未生效，打开客户端后自动续期';
const NOT_PERSONAL = '本机当前不是以个人身份签名，请先在「设置 › 身份」绑定个人身份';

/**
 * 本机 Accord 记录里插件要用的：`{ selfRoot, selfMachine, certified, reason, certFrom, certUntil, friends, blocked }`；没绑个人根时 selfRoot 为 null，
 * certified 表示此刻能以个人身份签发（24h 个人证书有效、本机记录的作者就是个人根），不能时 reason 是给用户看的原因（能则为 null），
 * certFrom、certUntil 是这张证书的起止时刻（不知道为 null）。
 */
export function accordView(entry) {
  const certificate = entry?.status?.certificate ?? null;
  const reason = !certificate?.root ? NO_IDENTITY : certificate.active !== true ? NOT_ACTIVE : entry?.spec?.author !== certificate.root ? NOT_PERSONAL : null;
  return {
    selfRoot: certificate?.root ?? null,
    selfMachine: certificate?.key ?? entry?.spec?.author ?? null,
    certified: reason === null,
    reason,
    certFrom: Number.isSafeInteger(certificate?.from) ? certificate.from : null,
    certUntil: Number.isSafeInteger(certificate?.until) ? certificate.until : null,
    friends: entry?.status?.friends ?? [],
    blocked: new Set((entry?.status?.blocked ?? []).map(one => one.author)),
  };
}

/** 能搬运群同步的直连好友通道：`[{ author, machine, channel, scope }]`，对端 24h 证书过期（`bound: false`）照样算；一个人可以有多条。 */
export function carriers({ selfRoot, friends, blocked }) {
  return friends.filter(f => f.machine && !f.conflict && f.author && f.author !== selfRoot && !blocked.has(f.author) && !blocked.has(f.machine))
    .map(f => ({ author: f.author, machine: f.machine, channel: f.node, scope: f.scope }));
}

/** 可邀请入群的直连好友的通道：能搬运、且绑定了个人身份（`certified: true`，裸机器钥匙好友不算）；形状同 carriers。 */
export const invitees = view => carriers({ ...view, friends: view.friends.filter(f => f.certified === true) });

/** 好友来访放行：`ctx.caller.friend` 的机器钥匙与绑定作者都在、都没被拉黑（此刻作者可以为 null），给 `{ author, machine, channel, scope }`，否则 null。 */
export function visitor(caller, blocked) {
  const f = caller?.friend;
  if (!f?.machine || !f.bindingAuthor || [f.machine, f.bindingAuthor, f.author].some(key => key && blocked.has(key))) return null;
  return { author: f.bindingAuthor, machine: f.machine, channel: f.channel, scope: f.scope };
}

/** 来访者（visitor 给的）绑了个人身份：裸机器钥匙好友的绑定作者就是机器钥匙。只看来访自带的绑定，不查好友快照（它可能比来访晚更新）；证书此刻过期照样算。 */
export const personal = peer => peer.author !== peer.machine;

/**
 * 已有与 `author` 的直连关系：有一条 `node:` 或 `link:` 通道绑定署名是他、不冲突，个人公钥与机器钥匙都没拉黑；给了 `machine` 还须是这台机器。
 * 对方 24h 证书暂时过期（`bound: false`）照样算，用来防重复申请、重复建链。
 */
export const knownDirectFriend = ({ friends, blocked }, author, machine) => friends.some(f => /^(node|link):/.test(f.node ?? '') && f.author === author
  && !f.conflict && (!machine || f.machine === machine) && !blocked.has(author) && !blocked.has(f.machine));

/** 此刻生效的直连好友：同 knownDirectFriend，且绑定此刻有效（`bound: true`）；C 端接入互认时用来核验绑定。 */
export const activeDirectFriend = (view, author, machine) => knownDirectFriend({ ...view, friends: view.friends.filter(f => f.bound === true) }, author, machine);

export function accordClient(coda) {
  return {
    /** 以本机个人身份签出一条保留种类的完整原件；`version` 是签名时间，不给由宿主取此刻。 */
    async sign(selfRoot, kind, id, body, version) {
      const { record } = await coda.call(ACCORD, 'sign', { kind, id, body, ...(version === undefined ? {} : { version }), expectAuthor: selfRoot });
      return record;
    },
    /** 宿主验签：通过给签名者，不通过或不是群的保留种类给 null。历史补齐与邀请链不要求证书此刻有效。 */
    async verify(record) {
      if (!KINDS.has(record?.kind)) return null;
      const result = await coda.query(ACCORD, 'verify', { record, checkCertNow: false });
      return result?.ok === true && result.author === record.author && typeof result.signer === 'string' ? result.signer : null;
    },
    /**
     * 宿主验好友申请原件（friend-invite-request）的签名与签发时证书有效：通过给签名者，否则 null。证书此刻是否有效由调用方按 300 秒容差另核
     * （validateFriendInviteRequestRecord），与主仓一致。
     */
    async verifyRequest(record) {
      if (record?.kind !== REQUEST_KIND) return null;
      const result = await coda.query(ACCORD, 'verify', { record, checkCertNow: false });
      return result?.ok === true && result.author === record.author && typeof result.signer === 'string' ? result.signer : null;
    },
    /** 凭邀请接入对方的通道（Level 39）：`expectedAuthor` 与 `inviteExpires` 由宿主核对，给 `{ node }`。 */
    async accept({ linkId, scope, control, authKey, hostname, peerNode, peerPort, bindingToken, expectedAuthor, inviteExpires }) {
      const { node } = await coda.call(ACCORD, 'accept', { linkId, scope, control, authKey, ...(hostname === undefined ? {} : { hostname }),
        peerNode, ...(peerPort === undefined ? {} : { peerPort }), bindingToken, expectedAuthor, inviteExpires });
      return { node };
    },
    /** 在接入的通道上与对方互认（Level 39），互认出的作者须是 `expectedAuthor`：给 `{ node, author, peerNode }`。 */
    async handshake({ node, peerNode, expectedAuthor }) {
      const result = await coda.call(ACCORD, 'handshake', { node, peerNode, expectedAuthor });
      return { node: result?.node, author: result?.author, peerNode: result?.peerNode };
    },
    block: author => coda.call(ACCORD, 'block', { author }),
    unblock: author => coda.call(ACCORD, 'unblock', { author }),
  };
}
