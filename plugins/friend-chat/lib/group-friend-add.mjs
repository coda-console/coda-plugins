// 群内免扫码加好友（异步，经群日志逐跳转交，中继看不到明文）：邻居快照带本机长期收件公钥；C 把签好的 friend-invite-request 原件
// 封给 A 的收件公钥发成 friend-request 事件，A 审批后把页面封好的 EnvelopeV1 发成 friend-invite 事件，C 用一次性私钥解开后
// 在后台 accept + handshake 接成直连好友，互认后才销毁私钥。申请状态与私钥只在 0600 的私密状态里（见 group-store.mjs）。
// 这里管申请、复核、封装、签发、接入与互认、私密状态恢复、过期、撤销与摘要，自己记着处理过的加好友事件、在途的接入、失败后的重试与到期定时器；
// 群身份、在籍、签发、群锁与传输都经 `host` 交回群引擎（group-engine.mjs）。
import { createHash, randomUUID } from 'node:crypto';
import { ACCORD, accordView, activeDirectFriend, knownDirectFriend } from './group-accord.mjs';
import { compareOrder, eventHash, signerOf } from './group-events.mjs';
import { CLOCK_SKEW_MS, REQUEST_KIND, REQUEST_LIFETIME_MS, friendInviteEnvelopeProblem, generateX25519KeyPair, openFriendInviteEnvelope, openFriendRequest, sealFriendRequest,
  validateFriendInviteRequestRecord } from './group-seal.mjs';
import { RETRY_MAX } from './group-sync.mjs';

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

const isMember = (info, author) => info.members.some(one => one.author === author);

/**
 * `accord`：group-accord.mjs 的 accordClient；`now`、`setTimer`、`clearTimer`：时钟。`host` 是群引擎交回的身份、账本与操作，每次用到时现取：
 * `ledger()` 当前账本，`requireStore()` 同上、没绑个人身份就报错，`owner()` 本人个人根，`view()` 此刻的 Accord 视图，`self()` 本机机器钥匙，
 * `blockedPeer(peer)`、`visibleNeighbors(info)`，`groups()` 本机知道的群，`lock(group, run)` 群锁，`signed(kind, id, body, version)` 以本人签，
 * `signContent(group, type, fields)` 在本人当前任期签内容事件并入账，`localMachineId()`，`emit(group)` 告诉监听，`pushOut(group, records)` 推给邻居，
 * `track(task)` 登记后台任务，`retryLater()` 稍后再对齐，`reconcileSoon()` 马上对齐，`adopt(entry)` 换上一份 Accord 快照，`stopped()` 引擎已停止。
 */
export function createFriendAdd(coda, { accord, now, setTimer, clearTimer, host }) {
  const { ledger, requireStore, owner, view, self, blockedPeer, visibleNeighbors, groups, lock, signed, signContent, localMachineId, emit, pushOut, track, retryLater,
    reconcileSoon, adopt, stopped } = host;
  // seenFriend：已处理完（收下或忽略）的加好友事件哈希；upgrading：在后台接入互认的出站申请，按 linkId 记，同一对象一次只跑一条；
  // retryAt：它们失败后的下次重试时刻。expiryTimer：到最近一条未结申请的到期时刻再对齐一遍，静默的群里过期申请也按时结案、销毁私钥。
  const seenFriend = new Set(), upgrading = new Set(), retryAt = new Map();
  let expiryTimer = null;

  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  // 这个人各台机器里最新的、带收件公钥的那份快照：`{ machine, inboxPublicKey }`，没有为 null。
  const inboxOf = (info, author) => {
    const best = visibleNeighbors(info).filter(record => record.author === author && record.body.inboxPublicKey)
      .reduce((a, b) => (a && compareOrder([a.version, signerOf(a)], [b.version, signerOf(b)]) > 0 ? a : b), null);
    return best && { machine: signerOf(best), inboxPublicKey: best.body.inboxPublicKey };
  };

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
  // 群日志不能重放（隔离不成、代次认不出）的群这一轮不算共享，别的错照常抛出。
  async function stillShared(group, author, machine) {
    let info;
    try { info = await ledger().info(group); } catch (e) { if (e?.unreplayable) return false; throw e; }
    return isMember(info, owner()) && isMember(info, author) && !blockedPeer({ author, machine });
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
    if ((await ledger().incomingRequests())[body.requestId]) return true;
    const key = await ledger().inboxKey();
    let inner;
    try {
      inner = openFriendRequest(body.sealedRequest, { group, termHash: body.termHash, requester: author, target: owner(), requestId: body.requestId, inboxPublicKey: key.publicKey }, key.privateKey);
      const parsed = validateFriendInviteRequestRecord(inner, { now: at });
      if (parsed.expectedAuthor !== author || parsed.requestId !== body.requestId || inner.cert?.key !== requester.machine
        || parsed.issuerAuthor !== owner() || parsed.issuerMachineKey !== self() || parsed.expires !== body.expires) return true;
    } catch { return true; }
    if (!(await requestSigner(inner)) || knownDirectFriend(view(), author, requester.machine)) return true;
    // 撞上本人发给对方、还在等邀请、所属群仍共享的申请：本人公钥小就当签发方（先记下这条待审，再关掉自己的申请），大就当接入方（这条只记为已让出）。
    const mine = await findShared(await ledger().outgoingRequests(), one => one.targetAuthor === author && one.targetMachineKey === requester.machine && openOut(one, at),
      one => [one.targetAuthor, one.targetMachineKey]);
    const wins = mine?.status === 'pending' && owner() < author;
    await ledger().saveIncomingRequest({ requestId: body.requestId, group, requester: author, requesterMachineKey: requester.machine, requestRecord: inner, expires: body.expires,
      status: mine && !wins ? 'superseded' : 'pending' });
    if (wins) await ledger().closeOutgoingRequest(mine.requestId, 'superseded');
    emit(group);
    return true;
  }

  // 收到回给本人的 friend-invite：对上本人还持有私钥的申请、核对封套 header 并解开，交给后台接入互认；返回 true 表示不用再看。
  async function takeInvite(group, info, { author, body }, signer) {
    const at = now();
    if (!isMember(info, author) || blockedPeer({ author, machine: signer })) return true;
    const pending = (await ledger().outgoingRequests())[body.requestId];
    if (!pending || pending.group !== group || pending.targetAuthor !== author || pending.targetMachineKey !== signer || !openOut(pending, at)) return true;
    const { header } = body.envelope, issuerMachine = info.neighbors.find(record => record.author === author && signerOf(record) === signer)?.body.machineId;
    // issuerMachine 是签发后端的 Coda 机器 ID（不是机器钥匙）：须有；对方邻居快照报过机器 ID 的还须相同。
    if (header.v !== 1 || header.requestId !== pending.requestId || header.expectedAuthor !== owner() || header.issuerAuthor !== author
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
    if (stopped() || upgrading.has(linkId)) return;
    upgrading.add(linkId);
    track((async () => {
      try {
        if (pending.status !== 'connecting' || pending.inviteExpires !== inviteExpires) await ledger().saveOutgoingRequest({ requestId, status: 'connecting', inviteExpires });
        if (!activeDirectFriend(await live(), target, machine)) {
          let node = pending.node;
          if (!node) {
            try {
              ({ node } = await accord.accept({ linkId, scope: plaintext.scope, control: plaintext.control, authKey: plaintext.authKey,
                peerNode: plaintext.peerNode, bindingToken: plaintext.bindingToken, expectedAuthor: target, inviteExpires }));
            } catch (e) {
              if (e?.code !== 'conflict') throw e;
              if (!activeDirectFriend(await live(), target, machine)) {
                await ledger().saveOutgoingRequest({ requestId, error: String(e.message ?? 'conflict') });
                await ledger().closeOutgoingRequest(requestId, 'conflict');
                emit(group);
                return;
              }
            }
            if (node) await ledger().saveOutgoingRequest({ requestId, node });
          }
          if (node) {
            const shaken = await accord.handshake({ node, peerNode: plaintext.peerNode, expectedAuthor: target });
            // 这条通道此刻须绑定在对方本人、且是申请时那台机器上，才算互认完成。
            const bound = (await live()).friends.find(f => f.node === (shaken.node ?? node));
            if (shaken.author !== target || bound?.bound !== true || bound.author !== target || bound.machine !== machine || bound.conflict) throw new Error('互认出的身份或机器不是群里的对方');
          }
        }
        await ledger().closeOutgoingRequest(requestId, 'settled');
        retryAt.delete(requestId);
        emit(group);
        await adopt(await coda.get(ACCORD));
      } catch {
        retryAt.set(requestId, now() + RETRY_MAX);
        retryLater();
      } finally { upgrading.delete(linkId); }
    })());
  }

  function scheduleExpiry(at) {
    if (expiryTimer !== null) clearTimer(expiryTimer);
    expiryTimer = null;
    if (stopped() || at === Infinity) return;
    expiryTimer = setTimer(() => { expiryTimer = null; reconcileSoon(); }, Math.max(0, at - now()));
    expiryTimer?.unref?.();
  }

  // 按 requestId 对照私密状态与本人在账本 `from`（个人身份 `root`）里群 `group` 的日志，补上中断留下的不一致：落盘了申请、却没追加出 friend-request 的出站申请关掉
  // （销毁私钥，可重新申请）；已追加本人 friend-invite、却还记着待审的入站申请推进为 invited（不重复审批）。
  // 已签发的从读得出的日志（含重建过的）里找；只有没重建过的完整日志才能凭「找不到」断定申请没签出，
  // 日志隔离了、隔离不成或重建过的群，申请连同私钥留着，等自然过期或明确结案。读不了这个群就抛出。
  // `open` 见 openRequests，同一批的各群共用、可能已过时：写前按 requestId 复核当下状态。`keep()` 为假（引擎已停或已换绑）就不再写。改了什么给 true。
  const pendingOut = one => one.status === 'pending' && Object.hasOwn(one, 'recipientPrivateKey');
  async function openRequests(from) {
    return { outgoing: Map.groupBy(await from.outgoingWhere(pendingOut), one => one.group),
      incoming: Map.groupBy(await from.incomingWhere(one => one.status === 'pending'), one => one.group) };
  }
  async function settleGroup(from, root, group, open, keep = () => true) {
    const issued = { 'friend-request': new Set(), 'friend-invite': new Set() };
    for (const { record } of await from.friendEvents(group)) if (record.author === root) issued[record.body.type].add(record.body.requestId);
    let changed = false;
    for (const { requestId } of await from.rebuilt(group) ? [] : open.outgoing.get(group) ?? []) {
      if (issued['friend-request'].has(requestId)) continue;
      const one = await from.outgoingRequest(requestId);
      if (!keep()) return changed;
      if (!pendingOut(one)) continue;
      await from.closeOutgoingRequest(requestId, 'failed');
      changed = true;
    }
    const invited = (open.incoming.get(group) ?? []).map(one => one.requestId).filter(requestId => issued['friend-invite'].has(requestId));
    return await confirmInvites(from, group, invited, keep) || changed;
  }
  // 本人在群 `group` 签发、此刻有效的 friend-invite 回给的申请 `requestIds`：逐条按 requestId 读，还待审的推进为 invited；
  // 每次读完、写之前复核 `keep()`，为假就停下。改了什么给 true。
  async function confirmInvites(from, group, requestIds, keep) {
    let changed = false;
    for (const requestId of requestIds) {
      const one = await from.incomingRequest(requestId);
      if (!keep()) break;
      if (one?.group !== group || one.status !== 'pending') continue;
      await from.saveIncomingRequest({ requestId, status: 'invited' });
      changed = true;
    }
    return changed;
  }
  // 启动时对照账本 `from` 里列得出的群 `groups`，待对照的申请一次读出、按群分好。
  // 没列出的（隔离、隔离不成、代次读不了或记不下）等它读通恢复时再对照。
  async function recoverFriendAdds(from, root, groups) {
    const open = await openRequests(from);
    for (const group of groups) await settleGroup(from, root, group, open);
  }

  // 每轮对齐的收尾：过期的申请结案（销毁私钥）、已互认为直连好友的申请结案、补完同一对作者两个方向都还开着的仲裁，
  // 再扫各群发给本人的加好友事件；出口按最近一条未结申请的到期时刻重排定时器，中途失败或有加好友事件暂时处理不了（宿主验签、落盘临时失败）
  // 就隔 SWEEP_RETRY 再来一次。
  async function sweepFriends() {
    const at = now();
    let next = at + SWEEP_RETRY;
    try {
      const retry = await settleFriends(at);
      const deadlines = [...Object.values(await ledger().outgoingRequests()).filter(one => Object.hasOwn(one, 'recipientPrivateKey')).map(outDeadline),
        ...Object.values(await ledger().incomingRequests()).filter(one => OPEN_IN.has(one.status)).map(inDeadline)].filter(deadline => deadline > at);
      next = Math.min(retry ? at + SWEEP_RETRY : Infinity, ...deadlines);
    } finally { scheduleExpiry(next); }
  }
  // 给 true 表示有加好友事件这轮暂时处理不了，要早点再扫。
  async function settleFriends(at) {
    let retry = false;
    for (const one of Object.values(await ledger().outgoingRequests())) {
      if (!Object.hasOwn(one, 'recipientPrivateKey') || upgrading.has(linkIdOf(one.targetAuthor))) continue;
      const status = outDeadline(one) <= at ? 'expired' : knownDirectFriend(view(), one.targetAuthor, one.targetMachineKey) ? 'settled' : null;
      if (!status) continue;
      await ledger().closeOutgoingRequest(one.requestId, status);
      emit(one.group);
    }
    for (const one of Object.values(await ledger().incomingRequests())) {
      if (!OPEN_IN.has(one.status)) continue;
      const status = inDeadline(one) <= at ? 'expired' : knownDirectFriend(view(), one.requester, one.requesterMachineKey) ? 'settled' : null;
      if (!status) continue;
      await ledger().saveIncomingRequest({ requestId: one.requestId, status });
      emit(one.group);
    }
    // 仲裁收尾（某一方向落盘中断后补完）：对方的待审申请与本人发给对方的在途申请并存时，本人公钥小就关掉自己的、大就让出对方的。
    for (const one of Object.values(await ledger().incomingRequests())) {
      if (one.status !== 'pending' || inDeadline(one) <= at || !(await stillShared(one.group, one.requester, one.requesterMachineKey))) continue;
      const mine = await findShared(await ledger().outgoingRequests(), out => out.targetAuthor === one.requester && out.targetMachineKey === one.requesterMachineKey && openOut(out, at),
        out => [out.targetAuthor, out.targetMachineKey]);
      if (!mine) continue;
      if (owner() > one.requester) await ledger().saveIncomingRequest({ requestId: one.requestId, status: 'superseded' });
      else if (mine.status === 'pending') await ledger().closeOutgoingRequest(mine.requestId, 'superseded');
      else continue;
      emit(one.group);
    }
    for (const group of groups()) {
      const info = await ledger().info(group);
      if (!isMember(info, owner())) continue;
      for (const { record, hash } of await ledger().friendEvents(group, { blocked: view().blocked })) {
        if (seenFriend.has(hash) || record.author === owner() || record.body.to !== owner()) continue;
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
    if (!isMember(info, owner())) return '本机不是这个群的成员';
    if (!isMember(info, one.requester)) return '申请人已不是这个群的成员';
    return blockedPeer({ author: one.requester, machine: one.requesterMachineKey }) ? '申请人已被拉黑' : null;
  }
  // 待审申请此刻仍可同意：在籍、申请人仍在籍、没拉黑、还不是直连好友、没过期、内层原件仍有效。
  async function approvable(group, requestId) {
    const one = (await requireStore().incomingRequests())[requestId];
    if (!one || one.group !== group) throw fail('not_found', '没有这条好友申请');
    if (one.status !== 'pending') throw fail('invalid_state', '这条好友申请已处理');
    if (inDeadline(one) <= now()) throw fail('invalid_state', '这条好友申请已过期');
    const problem = requesterProblem(await ledger().info(group), one);
    if (problem) throw fail('invalid_state', problem);
    if (knownDirectFriend(view(), one.requester, one.requesterMachineKey)) throw fail('invalid_state', '已经是直连好友');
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
    const found = (await ledger().friendEvents(group)).find(({ record: { author, body } }) => author === owner() && body.type === 'friend-invite' && body.requestId === requestId
      && body.to === one.requester && body.envelope.header.recipientPublicKey === one.requestRecord.body.recipientPublicKey);
    if (found && one.status === 'pending') await ledger().saveIncomingRequest({ requestId, status: 'invited' });
    return found?.record ?? null;
  }

  return {
    /** 载入账本 `from`（个人身份 `root`）时按启动枚举列出的群 `groups` 补上中断留下的不一致，在换上它之前调。 */
    recover: recoverFriendAdds,
    /** 一批对照共用的待对照申请（出站、入站各读一次，按群分好）。 */
    openRequests,
    /** 运行中某个群重新读通：在群锁里按群对照，`open` 是这一批共用的 openRequests，见 settleGroup。改了什么给 true。 */
    settle: (from, root, group, open, keep) => lock(group, () => settleGroup(from, root, group, open, keep)),
    /**
     * 搬运补回（或重复搬来）的本人 friend-invite，事件哈希 `hashes`：在群锁里读一次账本 `from` 这群此刻有效（未作废）的加好友事件，
     * 只认其中本人（`root`）签发的、哈希对得上的 friend-invite，再按它们的 requestId 把还待审的申请推进为 invited（只作正向确认，不凭缺失结案）。
     * `keep()` 为假就不再写。改了什么给 true。
     */
    confirmInvites: (from, root, group, hashes, keep) => lock(group, async () => {
      const wanted = new Set(hashes), valid = (await from.friendEvents(group)).filter(({ record, hash }) => wanted.has(hash) && record.author === root && record.body.type === 'friend-invite');
      return confirmInvites(from, group, valid.map(({ record }) => record.body.requestId), keep);
    }),
    /** 换了个人身份：处理过的事件与重试时刻作废。 */
    reset() { seenFriend.clear(); retryAt.clear(); },
    /** 每轮对齐的收尾，见 sweepFriends。 */
    sweep: sweepFriends,
    /** 引擎停止：取消到期定时器。 */
    stop() {
      if (expiryTimer !== null) clearTimer(expiryTimer);
      expiryTimer = null;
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
        if (!isMember(info, owner())) throw fail('invalid_state', '本机不是这个群的成员');
        if (targetAuthor === owner()) throw fail('invalid_input', '不能加自己为好友');
        if (!isMember(info, targetAuthor)) throw fail('invalid_state', '对方不是这个群的成员');
        if (current.blocked.has(targetAuthor)) throw fail('invalid_input', '对方已被拉黑');
        if (knownDirectFriend(current, targetAuthor)) return { status: 'already_friend' };
        const incoming = await findShared(await ledger().incomingRequests(), one => one.requester === targetAuthor && one.status === 'pending' && inDeadline(one) > at,
          one => [one.requester, one.requesterMachineKey]);
        if (incoming && owner() < targetAuthor) return { status: 'incoming_pending', requestId: incoming.requestId, group: incoming.group, expires: inDeadline(incoming) };
        const existing = await findShared(await ledger().outgoingRequests(), one => one.targetAuthor === targetAuthor && openOut(one, at),
          one => [one.targetAuthor, one.targetMachineKey]);
        if (existing) return { status: 'outgoing', requestId: existing.requestId, expires: outDeadline(existing) };
        // 他有几台机器时封给最近公布过收件公钥的那台，由那台审批、接成直连。
        const target = inboxOf(info, targetAuthor);
        if (!target) throw fail('invalid_state', '等待对方同步收件公钥，稍后再试');
        if (current.certUntil !== null && current.certUntil <= at) throw fail('invalid_state', '本机的 24 小时个人证书无效，暂时不能发好友申请');
        const term = await ledger().term(group, owner()), requestId = randomUUID(), pair = generateX25519KeyPair();
        const expires = Math.min(at + REQUEST_LIFETIME_MS - REQUEST_MARGIN, current.certUntil ?? Infinity);
        const inner = await signed(REQUEST_KIND, requestId, { v: 1, issuerAuthor: targetAuthor, issuerMachineKey: target.machine, recipientPublicKey: pair.publicKey, expires });
        // 签出来用的证书若比读到的早到期（期间换过证书），申请会在证书失效后还挂着：不发，让调用方重试。
        const certUntil = inner.cert?.until ?? null;
        if (certUntil !== null && certUntil < expires) throw fail('invalid_state', '本机的个人证书刚刚变化，请重试');
        const sealedRequest = sealFriendRequest(inner, { group, termHash: term.hash, requester: owner(), target: targetAuthor, requestId, inboxPublicKey: target.inboxPublicKey });
        await ledger().saveOutgoingRequest({ requestId, group, targetAuthor, targetMachineKey: target.machine, recipientPublicKey: pair.publicKey,
          recipientPrivateKey: pair.privateKey, linkId: linkIdOf(targetAuthor), expires, certUntil, status: 'pending' });
        let record;
        try {
          record = await signContent(group, 'friend-request', { to: targetAuthor, toMachineKey: target.machine, requestId, expires, sealedRequest });
        } catch (e) { await ledger().closeOutgoingRequest(requestId, 'failed'); throw e; }
        // 本人的申请发出去了，才把对方那条让出（本人公钥大，接入方是本人）；这一步写不进去也不动已发出的申请，下轮对齐补完。
        if (incoming) await ledger().saveIncomingRequest({ requestId: incoming.requestId, status: 'superseded' }).catch(() => {});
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
        if (header.requestId !== requestId || header.expectedAuthor !== one.requester || header.issuerAuthor !== owner()
          || header.recipientPublicKey !== one.requestRecord.body.recipientPublicKey || header.expires <= now()) throw fail('invalid_input', '邀请封套与这条申请不符或已过期');
        if (header.issuerMachine !== await localMachineId()) throw fail('invalid_input', '邀请封套的签发机器不是本机');
        const invite = await signContent(group, 'friend-invite', { to: one.requester, requestId, expires: header.expires, envelope });
        await ledger().saveIncomingRequest({ requestId, status: 'invited' });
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
        const { status } = (await ledger().incomingRequests())[requestId];
        if (status !== 'pending') return { requestId, status, dismissed: false };
        await ledger().saveIncomingRequest({ requestId, status: 'dismissed' });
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
        ...Object.values(await ledger().outgoingRequests()).map(one => ({ ...one, who: one.targetAuthor, outgoing: true, deadline: outDeadline(one) })),
        ...Object.values(await ledger().incomingRequests()).filter(eligible).map(one => ({ ...one, who: one.requester, outgoing: false, deadline: inDeadline(one) })),
      ]) {
        if (one.group === group) requests.push(one);
        else if (ACTIVE_STATUSES.has(requestStatus(one, at)) && isMember(info, owner()) && isMember(info, one.who)
          && await stillShared(one.group, one.who, one.outgoing ? one.targetMachineKey : one.requesterMachineKey)) requests.push(one);
      }
      requests.sort((x, y) => x.updatedAt - y.updatedAt);
      const members = [];
      for (const { author } of info.members) {
        if (author === owner() || view().blocked.has(author)) continue;
        if (knownDirectFriend(view(), author)) { members.push({ author, status: 'friend' }); continue; }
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
  };
}
