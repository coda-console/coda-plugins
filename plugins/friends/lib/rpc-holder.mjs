// 好友签名网关的持有方：把一条 remote-exec/machine@1 记录的 exec 授给一位好友，收好友签名的调用请求（friends/rpc-call），
// 验过、核对本机授权后调那条记录的 exec，再签回答（friends/rpc-answer）发回去。格式、窗口、配额、恢复以 coda#3011 为准。
//
// - 目标可以是本机的记录，也可以是同一空间里别的机器自己的 remote-exec 记录（本机作网关，调用经 Coda 的跨机调用转到那台）；逐条授予，
//   好友分享来的代理记录（provider 是 friends）不能转授。授权记下目标归哪台机器（`target.owner`），每次准入、提交前核对目标仍是那台机器上
//   remote-exec 的那条记录。别台的记录读不到时，那台的机器记录（coda/machine@1）还在才算记录确实没了、授权失效；那台被移出空间或分不清时
//   只拒不失效。那台离线时目录库留着它的副本，读得到：机器记录已说离线（空间约 3 分钟没听到它）的，准入与提交前就拒绝；还没说离线的那几分钟，
//   跨机调用排在本机调用内核的发件箱里，到「命令时限 + 余量」由内核放弃（放弃即发取消，取消顶替还没送到的调用信，那台回来先收到取消，不再执行）。
// - 准入前就拒绝的请求：授权在、请求方就是被授权人、此刻仍是已绑定的好友、本机机器钥匙仍是授权时那把，就照提交前拒绝的同一条路
//   签回失败终态（原因写明，effects none），对方立刻知道没执行；其余（没有这条授权、不是好友、超了配额）照旧只记账、不回话。
//
// - 授权表（rpc-store 的 grants.json）是权威：撤权与失效先落盘、不可逆，之后尚未提交的不再启动，已提交的走「对方发来取消」同一条路径取消；授权记录（friends/rpc-grant）的发与撤
//   按授权号排成一条队，发不出去等能发了再补，撤回要等原来那把机器钥匙能签时补发。启动后查一次目录，本机机器钥匙签出、授权表里却没有对应有效授权的
//   （清过状态目录后留下的）也排进这条队撤回；授权表损坏时不查。
// - 授权的范围（授权行的 `restrict`）：没有是整台机器，有是仅限目录。范围只在这里强制：好友请求里的 `restrict` 与任何未知字段在重建输入时丢掉，
//   不透传；仅限目录的授权，每次调用都带授权行里的 `restrict`（提交那一刻读最新的授权行记进在途项，改范围对之后的调用立即生效、已提交的不动），
//   没给 cwd 就让目标机用第一条 `rw` 目录。授「仅限目录」与改成仅限目录之前，先向目标机发一次带这份 `restrict` 的探测，目标机拒绝就不授、不改。
// - 授权包不包含更新（授权行的 `update`，只有整台机器的能有）：每条授权都另签一条同号的 friends/rpc-grant-update 告诉好友包不包含（没有这一条的，好友就知道网关太旧）；更新的两个操作（updates、update）
//   准入与提交时都核对它，没有就以 update_not_granted 拒绝。它们与 exec 走同一条路，转给目标机的远程执行插件做；对方本人有没有确认由对方那一侧负责，这里核验不了。
//   授出包含更新之前先问目标机一次，太旧不认识的不授。
// - 持有方始终以机器出现：授权记录与回答用本机机器钥匙签（rpc-format 的 machineOf，网关带 `signer: "machine"`），与有没有绑个人身份、
//   证书是否有效无关；证书过期照常准入、执行、签回答、撤回答。授权记下授予时的机器钥匙，机器钥匙变了授权就此失效；
//   本机绑定、解绑个人身份或换根都不影响它授出的授权。
// - 要核验的是调用方：准入时已验的作者须是被授权者、好友绑定此刻有效（个人作者证书过期即无效，只拒不失效）；
//   被授权的作者在好友表里已经对不上（调用方绑了个人身份、解绑、换了根，或通道已不在），授权就此失效，要重新授予。
// - 请求经网关已有的 Accord 变化通知与每 15 秒的兜底查询发现，翻页读全（一轮读不完下一轮从游标续）；每条过 verifyCall 与准入的各项，
//   先写在途项再签 running，最后提交。时钟回拨、时钟基准落盘失败只暂停新请求的准入，已知请求的取消照常处理；
//   时钟基准没读到时同样不提交、不按原键重调，已提交、此刻接不上的按结果不明收尾。
// - 在途表是唯一的工作队列：准入、提交、终态（连同要记的那一行操作记录）、记账、签出、撤回答都落在它上面，重启与证书恢复后照它接着做；
//   这几步都做完的才会被清掉。
// - 签名只经网关的内部入口（signRpc、retractRpc），签不了时什么也不发。
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { certStateOf, statusOf } from './friends.mjs';
import { KIND_ANSWER, KIND_CALL, KIND_GRANT, KIND_GRANT_UPDATE, PROTOCOL, answerId, answerRecord, cleanRestrict, clockWentBack, firstRw, grantRecord, grantUpdateRecord, idempotencyKey, isAuthor, rebuildInput,
  machineNameOk, machineOf, replayWindow, requestDigest, verifyCall } from './rpc-format.mjs';
import { MAX_BODY_BYTES } from './outbox.mjs';
import { LOOKUP_PENDING, createInFlight, lookupId, lookupOf, requestOf } from './request-log.mjs';
import { answerDueAt, commandInfo, inflightKey, isCorrupt } from './rpc-store.mjs';
export { ANSWER_KEEP_MS } from './rpc-store.mjs';

// 远程执行授权在共用请求表里记下的操作；grants.lookup 只解释这些。
const EXEC_OPERATIONS = new Set(['grants.grant', 'grants.restrict', 'grants.revoke']);

const ACCORD = { kind: 'coda/accord@1', id: 'local' };
const PROVIDER = 'remote-exec', MACHINE_KIND = 'coda/machine@1';
export const POLL_MS = 15_000;
// exec 不给 timeout 时 remote-exec 的默认时限（秒）；remote-exec 的操作时限比命令时限多 30 秒（630 对 600），收尾用。
// 跨机调用的总时限是命令时限加 CALL_GRACE_MS（remote-exec 的 30 秒余量，再留 30 秒给结局送回）：到点由内核放弃，排着没送出的不会再执行。
const DEFAULT_TIMEOUT_S = 120, CALL_GRACE_MS = 60_000;
// 更新的两个操作在目标机上的时限（plugins/remote-exec/package.json）：查来源要联网。
const UPDATE_TIMEOUT_S = 150;
// 授「仅限目录」前探测目标机的时限：够目标机起一次沙箱、跑一条 `true`；目标机没有及时回应就按没通过。
const PROBE_TIMEOUT_MS = 30_000;
// 见过的最大时刻至多每分钟落一次盘。
const CLOCK_STEP_MS = 60_000;
// 失效落盘失败后重试的退避：从 1 秒起翻倍，至多 1 分钟。
const END_RETRY_MS = 1_000, END_RETRY_MAX_MS = 60_000;
const TERMINAL = ['completed', 'failed', 'canceled'];
// 状态文件里这几个坏了就停止准入；操作记录坏了只是记不下。
const ADMISSION_FILES = ['grants.json', 'inflight.json'];
// 一观察到就让授权失效（写进授权表、不可逆）的原因，及记在授权行上的失效原因。
const ENDING = { machine_changed: 'machine_changed', grantee_changed: 'grantee_changed', target_missing: 'target_missing', target_changed: 'target_missing' };

// 准入与提交前核对不过的原因；提交前不过的，作为失败回答的 code 与 message。
const REASONS = {
  no_grant: '没有这条授权，或授权不是给这位好友的',
  revoked: '授权已撤销',
  machine_changed: '本机的机器钥匙变了，旧钥匙下的授权已停用',
  grantee_changed: '这位好友的签名身份变了，授给旧身份的授权已停用',
  not_friend: '和这位好友的通道已不在',
  target_missing: '授权的目标记录已不在了',
  target_changed: '授权的目标不再是授权时那台机器上 remote-exec 提供的那条记录',
  target_unreachable: '此刻读不到授权的目标机器上的这条记录（那台不在空间里）',
  target_offline: '授权的目标机器此刻离线',
  expired: '过了最晚启动时刻',
  update_not_granted: '授权里没有包含更新',
};

const message = e => String(e?.message ?? e);
const invalid = text => Object.assign(new Error(text), { code: 'invalid_input', effects: 'none' });
const EFFECTS = ['none', 'some', 'unknown'];

/**
 * `store`：rpc-store；`signRpc`、`retractRpc`、`onAccord`、`pages`：网关的内部签名、撤回入口、Accord 变化通知、翻页读取。
 * `now` 是墙钟（窗口、时刻），`monotonic` 是单调时钟（只用来算操作记录里的耗时）。
 * 时钟基准落盘失败用 `clock_maintenance` 错误交给 `onMaintenanceError`（与 rpc-store 的同一个出口，默认写到 stderr），下一轮再写。
 */
export function createHolder(coda, { store, signRpc, retractRpc, onAccord, pages, now = Date.now, monotonic = () => performance.now(), timers = globalThis, pollMs = POLL_MS,
  onMaintenanceError = e => console.error(e.message) } = {}) {
  // clockLoaded：时钟基准已读到（或确认 clock.json 不存在）；读不出来之前不放新准入、不提交、不按原键重调，每一轮再读。
  // clockWritten：该落盘的基准上一次写成了；没写成只暂停新准入，下一轮再写。
  let stopped = false, corrupt = null, maxSeen = null, persistedClock = 0, clockLoaded = false, clockWritten = true, timer = null, lastIdentity = null, lastMachine = null, lastFriends = null;
  let ticking = Promise.resolve(), queued = null, wantGrants = false;
  // 孤儿授权记录（见 readOrphans）：目录读全了没有、正在读的那一次。
  let orphansRead = false, orphanRead = null;
  const orphans = new Map(); // 授权号 → 签出它的机器钥匙：查到了、还没撤成的孤儿授权记录
  const orphanBusy = new Set(); // 授权号：撤回正排在它的队里
  // 扫请求：一轮读不完时下一轮从 `scanCursor` 续；`passPresent` 是这一遍（可能跨几轮）见到的记录，整遍读完才拿它清 `seen`。
  let scanCursor = null, passPresent = new Set();
  const subscriptions = [];
  const seen = new Map(); // `${作者}/${请求号}` → 已经处理过的版本
  const drives = new Map(); // 在途键 → { again }：同一项同时只有一个在做
  const running = new Map(); // 在途键 → 已提交那次调用的 AbortController
  const unissued = new Set(); // 在途键：本进程提交了、还没向内核发过调用的，留到首次调用发出或终态落盘成功（重启后接手的不在里面，之前发没发过无从知道）
  const announced = new Set(); // 在途键：本进程已签出 running 的（重启后接手的 admitted 项要补签）
  const outcomes = new Map(); // 在途键 → 已得出、还没落盘成功的结局：终态写盘失败重来时照它补写，不再调内核
  const since = new Map(); // 在途键 → 本进程开始经手它的单调时刻
  const availability = new Map(); // 目标记录 id → 上次看到的授权记录里公开的内容（spec 的公开字段与 available）
  const dirtyGrants = new Set(); // 授权记录还没跟上（发或撤还没成）的授权号
  const grantQueues = new Map(); // 授权号 → 这条授权的发与撤排成的队
  // 待落盘的失效：`machine:<旧机器钥匙>`、`grantee:<对不上的好友作者>`、`target:<目标 id>` → { match, endedBy, after }。落盘成功才去掉；在表里的授权一律当作已失效。
  // `after` 是事件之后才授出的授权号，不归这一笔失效管。重启后内存清空，由启动时的补查兜底。
  const pendingEnds = new Map();

  const fail = (code, text) => coda.error(code, text, { effects: 'none' });
  // 状态文件损坏：停止准入，授权列表与 coda self 能看出来。
  const note = e => { if (isCorrupt(e) && ADMISSION_FILES.includes(e.file)) corrupt ??= e.file; };

  async function identity() {
    let accord = null;
    try { accord = await coda.get(ACCORD); } catch { /* 没有 Accord：没有身份 */ }
    // `author` 是本机此刻的作者（机器钥匙或根），只用来认出本机自己署的请求；`owner` 是本机后端的 ID（本机记录的 owner），用来认出本机的目标。
    return { machine: machineOf(accord), author: accord?.spec?.author ?? null, owner: typeof accord?.owner === 'string' ? accord.owner : null,
      certState: certStateOf(accord), ...friendsOf(accord) };
  }
  // `bound`：此刻绑定有效的好友作者 → 是不是个人作者（好友表的 `certified`，宿主还不写时是 null）；个人作者证书过期的不在里面。
  // `listed`：好友表里出现的所有作者（证书过期的仍以原作者列着）；好友表读不出时是 null，不拿它判失效。
  function friendsOf(accord) {
    const friends = accord?.status?.friends;
    if (!Array.isArray(friends)) return { bound: new Map(), listed: null };
    return { bound: new Map(friends.filter(friend => statusOf(friend) === 'bound' && isAuthor(friend.author))
      .map(friend => [friend.author, typeof friend.certified === 'boolean' ? friend.certified : null])),
    listed: new Set(friends.map(friend => friend?.author).filter(isAuthor)) };
  }
  // 被授权的好友作者在好友表里已经对不上：换了作者（绑了个人身份、解绑、换根），或通道已不在。
  const granteeGone = (grant, me) => me.listed !== null && !me.listed.has(grant.grantee);

  async function targetOf({ kind, id }) {
    try { return await coda.get({ kind, id }); } catch (e) { if (e?.code === 'not_found') return null; throw e; }
  }
  // 一条授权的目标此刻怎样：`{ entry, problem }`，`entry` 是读到的记录（没有是 null），`problem` 为 null 是目标仍是授权时那台机器上
  // remote-exec 的那条记录。本机的目标照旧：不在了是 target_missing，换了样子是 target_changed，都让授权失效。
  // 别台的目标：读不到时那台的机器记录还在（还在空间里），才是 target_missing；那台被移出空间（目录库不再跟随它，它的副本连同机器记录一起没了）、
  // 本机此刻没有这个协议、或读到的不是那台的那条，都是 target_unreachable：只拒绝，不失效，那台回来就接着能用。
  // `live`（准入、提交、列出时）另看别台的机器记录：已说离线的是 target_offline，同样只拒不失效。发授权记录时不看，离线不妨碍授出。
  async function targetCheck(grant, me, { live = false } = {}) {
    const here = me?.owner != null && grant.target.owner === me.owner;
    let entry;
    try { entry = await coda.get({ kind: grant.target.kind, id: grant.target.id }); } catch (e) {
      if (e?.code !== 'not_found') throw e;
      // 本机的读不到就是没有；别台的 not_found 是本机没有这个协议（远程执行插件不在），分不清那台的记录在不在。
      if (!here) return { entry: null, problem: 'target_unreachable' };
      entry = null;
    }
    if (entry) {
      // owner 相同就是同一台上的那条（本机的 owner 是本机，别台的副本 owner 是那台）。
      const same = entry.plugin === grant.target.provider && entry.owner === grant.target.owner;
      if (!same) return { entry, problem: here ? 'target_changed' : 'target_unreachable' };
      return { entry, problem: live && entry.local !== true && await machineOffline(entry.owner) ? 'target_offline' : null };
    }
    if (here) return { entry: null, problem: 'target_missing' };
    return { entry: null, problem: await machineInSpace(grant.target.owner) ? 'target_missing' : 'target_unreachable' };
  }
  // 那台机器此刻还在空间里：本机读得到它的机器记录。读的时候出错按「不知道」答 false，调用方据此只拒不失效（不会因读错让授权失效）。
  async function machineInSpace(owner) {
    try { return Boolean(await coda.get({ kind: MACHINE_KIND, id: owner })); } catch { return false; }
  }
  // 授权此刻还能不能用来准入、提交：没撤（撤了的给失效原因）、本机机器钥匙仍是授权时记下的那把、被授权的好友作者还在好友表里、
  // 它的好友绑定此刻有效、目标仍是授权时那台机器上那条 remote-exec 记录（`check` 是 targetCheck 的结果）。读不出本机的机器钥匙（没有 Accord）不算钥匙变了，给 `no_identity`。
  const grantProblem = (grant, me, check) => {
    if (!grant) return 'no_grant';
    if (grant.revokedAt !== undefined) return grant.endedBy ?? 'revoked';
    const pending = pendingEnd(grant);
    if (pending) return pending;
    if (!isAuthor(me.machine)) return 'no_identity';
    if (me.machine !== grant.holder.machine) return 'machine_changed';
    if (granteeGone(grant, me)) return 'grantee_changed';
    if (!me.bound.has(grant.grantee)) return 'not_friend';
    return check?.problem ?? null;
  };
  // 这条授权在不在待落盘的失效里：在就给失效原因。
  function pendingEnd(grant) {
    for (const one of pendingEnds.values()) if (!one.after.has(grant.id) && one.match(grant)) return one.endedBy;
    return null;
  }
  // 事件里观察到的失效：先记进内存的表，再落盘；落盘失败不丢，按退避重试到成功为止。
  // 同一个键再来一次（同一目标又删一次、又从同一把钥匙换走）：新条目替掉旧的。同键的 `match` 相同，旧条目管的授权（授出在旧事件之前）
  // 新条目都管，只是 `after` 从这次事件重新算；旧条目的重试不再做，免得按旧的 `after` 撤掉之后新授出的授权。
  function endGrants(key, match, endedBy) {
    const one = { match, endedBy, after: new Set() };
    pendingEnds.set(key, one);
    persistEnd(key, one, END_RETRY_MS);
  }
  function persistEnd(key, one, delay) {
    if (stopped || pendingEnds.get(key) !== one) return;
    store.endGrants(grant => !one.after.has(grant.id) && one.match(grant), one.endedBy).then(ended => {
      if (pendingEnds.get(key) === one) pendingEnds.delete(key);
      for (const grant of ended) dirtyGrants.add(grant.id);
      cancelNow();
      kick();
    }, e => {
      note(e);
      if (!stopped) timers.setTimeout(() => persistEnd(key, one, Math.min(delay * 2, END_RETRY_MAX_MS)), delay)?.unref?.();
    });
  }
  // 看到机器钥匙变了、被授权的好友换了作者、目标没了：授权就此失效，写进授权表（不等证书），授权记录的撤回留作待补。
  // 不在 ENDING 里的（target_unreachable 等）只拒不失效。
  async function invalidate(grant, problem) {
    if (!grant || grant.revokedAt !== undefined || !ENDING[problem]) return;
    await endGrant(grant.id, ENDING[problem]);
    dirtyGrants.add(grant.id);
  }
  // 失效落盘，随即独立调度已提交调用的取消，不等授权记录的撤回。
  async function endGrant(id, endedBy) {
    const row = await store.revokeGrant(id, now(), endedBy);
    cancelNow();
    return row;
  }

  // 读时钟基准：文件不存在是没有基准；别的读取错误（I/O 错误、内容不合法）只让准入暂停，留着没读到，每一轮再读。
  async function loadClock() {
    try { maxSeen = await store.readClock(); persistedClock = maxSeen ?? 0; clockLoaded = true; } catch { /* 下一轮再读 */ }
  }

  // 本机时钟靠不住：基准还没读到，或比见过的最大时刻早 5 分钟以上。这时不放新准入、不提交、不按原键重调。
  const clockUnsure = () => !clockLoaded || clockWentBack(now(), maxSeen);
  // 此刻放不放新准入（grants.list 的 admitting 同用这一个判断）：状态文件没坏、时钟靠得住、该落盘的基准写成了。
  const admissionOpen = () => !corrupt && clockWritten && !clockUnsure();

  // 每轮扫请求前：基准没读到就再读；时钟靠得住就记下此刻，见过的最大时刻比已落盘的大出一分钟就落盘，写成了才算落过。
  // 落盘失败只暂停新准入（已有项的取消与收尾照常），报出去，下一轮再写。
  async function clockOk() {
    if (!clockLoaded) await loadClock();
    if (!clockUnsure()) {
      const at = now();
      if (maxSeen === null || at > maxSeen) maxSeen = at;
      if (maxSeen - persistedClock >= CLOCK_STEP_MS) {
        const high = maxSeen;
        try { await store.writeClock(high); persistedClock = high; clockWritten = true; } catch (cause) {
          clockWritten = false;
          onMaintenanceError(Object.assign(new Error(`好友调用的时钟基准落盘失败（${cause?.message ?? cause}），暂停新准入，下一轮再写`), { code: 'clock_maintenance', cause }));
        }
      }
    }
    return admissionOpen();
  }

  const reject = (friend, code) => isAuthor(friend) ? store.recordRejection({ friend, code }).catch(() => {}) : undefined;

  // ---- 授权记录 ----

  // 同一授权号的发与撤排成一条队，队里读最新的授权行再决定发还是撤。
  function syncGrant(id, work = () => syncGrantNow(id)) {
    const run = (grantQueues.get(id) ?? Promise.resolve()).then(work);
    const tail = run.then(() => {}, () => {});
    grantQueues.set(id, tail);
    tail.then(() => { if (grantQueues.get(id) === tail) grantQueues.delete(id); });
    return run;
  }

  // 让一条授权在 Accord 里的样子跟上授权表，成了给 true，要等（读不出机器钥匙、原来那把钥匙此刻签不了、中途撤了）给 false：
  // - 机器钥匙变了、被授权的好友换了作者、目标没了：先失效落盘；
  // - 撤了或失效的：用原来那把机器钥匙签撤回，签过记下，已撤的绝不再发；
  // - 有效的：Accord 里的不一样就发（目标的 available 变了就是重发同号），签之前再读一次授权行，撤了就不发。
  async function syncGrantNow(id) {
    const me = await identity();
    let row = await store.getGrant(id), target = null;
    if (!row) return true;
    // 失效还没落盘：不发也不撤，等它落盘后再来。
    if (row.revokedAt === undefined && pendingEnd(row)) return false;
    if (row.revokedAt === undefined) {
      if (isAuthor(me.machine) && me.machine !== row.holder.machine) row = await endGrant(id, ENDING.machine_changed);
      else if (granteeGone(row, me)) row = await endGrant(id, ENDING.grantee_changed);
      else {
        const check = await targetCheck(row, me);
        if (ENDING[check.problem]) row = await endGrant(id, ENDING[check.problem]);
        // 别台的目标此刻读不到：已发出的授权记录原样留着（只拒不失效），那台回来后照常。
        // 但授权的范围改过、新正文还没签出的，待发布要留着（返回 false，由后面的节拍再来），目标回来后签出新范围。
        else if (check.problem) {
          await syncUpdate(row, me);
          const [mine] = (await coda.query(ACCORD, 'records', { kind: KIND_GRANT, author: me.machine, id, limit: 1 }))?.records ?? [];
          return isDeepStrictEqual(mine?.body?.restrict ?? null, row.restrict ?? null);
        }
        target = check.entry;
      }
    }
    if (row.revokedAt !== undefined) {
      if (row.retractedAt !== undefined) return true;
      if (stopped || me.machine !== row.holder.machine) return false;
      await retractRpc({ kind: KIND_GRANT, id, author: me.machine });
      await retractRpc({ kind: KIND_GRANT_UPDATE, id, author: me.machine });
      await store.markGrantRetracted(id);
      return true;
    }
    if (stopped || !isAuthor(me.machine)) return false;
    const record = grantRecordOf(row, target);
    const [mine] = (await coda.query(ACCORD, 'records', { kind: KIND_GRANT, author: me.machine, id, limit: 1 }))?.records ?? [];
    // 签之前再读一次：撤了，或这时落进了待落盘的失效，都不发（失效落盘后再来撤）。
    const latest = await store.getGrant(id);
    if (stopped || latest?.revokedAt !== undefined || pendingEnd(latest)) return false;
    // 附带的那条先发：好友看到授权时已经知道包不包含更新，不会误当成网关太旧。
    await syncUpdate(latest, me);
    if (stopped) return false;
    if (mine?.local !== true || !isDeepStrictEqual(mine.body, record.body)) await signRpc(record);
    return true;
  }
  // 附带的那条跟上授权行：写明包不包含更新。
  async function syncUpdate(row, me) {
    if (stopped || me.machine !== row.holder.machine) return;
    const record = grantUpdateRecord({ holder: row.holder.machine, grantee: row.grantee, grant: row.id, update: row.update === true, grantedAt: row.createdAt });
    const [mine] = (await coda.query(ACCORD, 'records', { kind: KIND_GRANT_UPDATE, author: me.machine, id: row.id, limit: 1 }))?.records ?? [];
    if (mine?.local !== true || !isDeepStrictEqual(mine.body, record.body)) await signRpc(record);
  }
  const pickSpec = spec => ({ name: spec?.name, os: spec?.os, user: spec?.user, cwd: spec?.cwd });
  // 一条授权发给好友的授权记录。仅限目录的授权，记录里的默认目录是第一条 rw 目录（目标机上不给 cwd 时用的也是它）。
  function grantRecordOf(row, target) {
    const spec = pickSpec(target.spec);
    return grantRecord({ holder: row.holder.machine, grantee: row.grantee, grant: row.id, spec: row.restrict ? { ...spec, cwd: firstRw(row.restrict) } : spec,
      available: target.status?.available === true, grantedAt: row.createdAt, restrict: row.restrict });
  }
  // 落盘之前先量实际要签的授权记录：网关签发的字节上限是 MAX_BODY_BYTES，含 JSON 转义；超了落盘也永远签不出去，当场拒绝。
  // 记录的大小只取决于范围、机器的 spec 与固定长度的各项，所以用占位的授权号量（UUID 长度固定）。
  function checkFits(machine, grantee, target, restrict) {
    const row = { id: '00000000-0000-4000-8000-000000000000', holder: { machine }, grantee, createdAt: now(), restrict };
    if (Buffer.byteLength(JSON.stringify(grantRecordOf(row, target).body)) > MAX_BODY_BYTES)
      throw fail('restrict_too_large', `仅限目录的范围写进授权记录超过 ${MAX_BODY_BYTES} 字节的上限（路径里的引号、反斜杠、控制字符转义后更长），签不出去：请减少目录或缩短路径`);
  }

  // 跟上一条授权：开始前先取走它的待补标记，没成再标回去；同步进行中新来的标记留着，由随后的节拍再补一次。
  async function settle(id) {
    dirtyGrants.delete(id);
    let done = false;
    try { done = await syncGrant(id); } catch (e) { note(e); }
    if (!done) dirtyGrants.add(id);
  }

  async function syncGrants(filter = () => true) {
    for (const grant of (await store.listGrants()).filter(filter)) {
      if (stopped) return;
      await settle(grant.id);
    }
  }

  // 孤儿授权记录的清理，节拍只触发、不等它：启动后目录还没读全就再读一次（同时只读一次），读全了就只让没撤成的各自重试。
  function orphanWork() {
    if (stopped) return;
    if (orphansRead) retryOrphans();
    else orphanRead ??= readOrphans().catch(note).finally(() => { orphanRead = null; });
  }
  // 启动后读一遍目录：本机机器钥匙签出、还没撤回、授权表里却没有对应有效授权的授权记录（清过状态目录后留下的），记下来交给 retryOrphans。
  // 授权表读不出（损坏）就不做，不拿空表当依据；表不存在算空表。读不到机器钥匙、读目录失败或没读全，下一拍再读；读全了就不再读。
  async function readOrphans() {
    const me = await identity();
    if (!isAuthor(me.machine)) return;
    const live = new Set((await store.listGrants()).filter(grant => grant.revokedAt === undefined).map(grant => grant.id));
    const { records, truncated } = await pages({ kind: KIND_GRANT, author: me.machine }, Infinity);
    if (truncated) return;
    for (const record of records) {
      if (record?.local === true && record.author === me.machine && !live.has(record.id) && Object.keys(record.body ?? {}).length) orphans.set(record.id, me.machine);
    }
    orphansRead = true;
    retryOrphans();
  }
  // 没撤成的孤儿各自排进自己授权号的队，同一号同时只排一次；撤成了（或表里这一号有效）就不再管，没成的下一拍再排。
  function retryOrphans() {
    for (const [id, machine] of orphans) {
      if (stopped || orphanBusy.has(id)) continue;
      orphanBusy.add(id);
      syncGrant(id, () => retractOrphan(id, machine)).then(done => { if (done) orphans.delete(id); }, note).finally(() => orphanBusy.delete(id));
    }
  }
  // 队里再按授权号对一次：表里这一号有效就不动；撤了的照常跟上；表里没有的，用签出它的那把机器钥匙撤回。
  async function retractOrphan(id, machine) {
    const row = await store.getGrant(id);
    if (row) return row.revokedAt === undefined || syncGrantNow(id);
    if (stopped) return false;
    await retractRpc({ kind: KIND_GRANT, id, author: machine });
    await retractRpc({ kind: KIND_GRANT_UPDATE, id, author: machine });
    return true;
  }

  // ---- 请求 ----

  // 一轮：从上一轮停下的游标续读（读不完照样记下游标）；准入暂停时只处理已知请求。整遍读完才按缺失清 `seen`。
  async function scan() {
    if (corrupt) return;
    const me = await identity();
    if (!isAuthor(me.machine)) return;
    const grants = await store.listGrants();
    // 期望的发送方：本机这把机器钥匙授出过的被授权者（撤了的也算：他们还能取消已在跑的）。
    const grantees = new Set(grants.filter(grant => grant.holder.machine === me.machine).map(grant => grant.grantee));
    if (!grantees.size) return;
    const admitting = await clockOk();
    const read = await pages({ kind: KIND_CALL, includeAudience: true, ...(scanCursor ? { cursor: scanCursor } : {}) });
    for (const record of read.records) {
      if (stopped || corrupt) return;
      if (record?.local === true || record?.author === me.machine || record?.author === me.author) continue;
      const slot = `${record?.author}/${record?.id}`;
      passPresent.add(slot);
      if (seen.get(slot) === record?.version) continue;
      if (await consider(record, me, grantees, admitting)) seen.set(slot, record?.version);
    }
    if (read.nextCursor) { scanCursor = read.nextCursor; return; }
    // 这一遍读到了头才清；截断了又续不上（游标缺失或重复），下一轮从头再来一遍，不清。
    if (!read.truncated) for (const slot of seen.keys()) if (!passPresent.has(slot)) seen.delete(slot);
    scanCursor = null;
    passPresent = new Set();
  }

  // 一条请求：验签后的作者与受众、同号去重、取消，新的再走授权、窗口、配额、输入重建，准入后签 running 再交给 drive。
  // 处理完（含拒绝）给 true；准入暂停时的新请求给 false，留到恢复后再看。
  async function consider(record, me, grantees, admitting) {
    const author = record?.author;
    if (!grantees.has(author)) { await reject(author, 'bad_author'); return true; }
    // 受众与正文的 holder 都须恰好是本机机器钥匙（写成本机的根也不行）。
    const checked = verifyCall(record, { self: me.machine, peer: author });
    if (!checked.ok) { await reject(author, checked.code); return true; }
    const { body } = checked, digest = requestDigest(body);
    const existing = await store.get(author, body.request);
    if (existing) {
      if (existing.digest !== digest) await reject(author, 'digest_conflict');
      // 取消：比准入时那条请求的版本新才算。
      else if (body.cancel === true) { if (existing.version === undefined || record.version > existing.version) await cancel(existing); }
      // 同号同摘要：不再准入，只补发已有的结局。
      else drive(author, body.request);
      return true;
    }
    if (!admitting) return false;
    const grant = await store.getGrant(body.grant);
    const problem = grant && grant.grantee !== author ? 'no_grant' : grantProblem(grant, me, grant ? await targetCheck(grant, me, { live: true }) : null)
      ?? (body.op !== 'exec' && grant.update !== true ? 'update_not_granted' : null);
    if (problem) {
      await invalidate(grant, problem);
      if (!(await answerRefusal(record, body, digest, grant, me, problem))) await reject(author, problem);
      return true;
    }
    const window = replayWindow(body.createdAt, body.expiresAt, now());
    if (!window.ok) { await reject(author, window.code); return true; }
    const { verdict } = await store.quota(author);
    if (!verdict.ok) { await reject(author, verdict.code); return true; }
    const input = rebuildInput(body.op, body.input);
    if (!input.ok) { await reject(author, input.code); return true; }
    if (stopped) return false;
    const key = inflightKey(author, body.request);
    since.set(key, monotonic());
    const admitted = await store.admit({ caller: author, request: body.request, op: body.op, grant: grant.id, digest, key: idempotencyKey(author, body.request),
      notAfter: body.expiresAt, call: { target: grant.target, input: input.input }, canceled: body.cancel === true, version: record.version });
    if (!admitted.ok) { since.delete(key); await reject(author, admitted.code); return true; }
    drive(author, body.request);
    return true;
  }

  // 准入前就拒绝、又该让对方知道的（见文件头）：在 store 准入的同一次写入里直接登记成拒绝的终态（同号去重、配额照算），
  // 盘上从来没有可执行的一项；签回答走在途表的老路（之后照常撤回）。
  // 给 true 是已经这样处理了；窗口、输入不合，或配额、表容量不让准入的，给 false，由调用方照旧只记账。先到的取消（没人在等）也不回话。
  async function answerRefusal(record, body, digest, grant, me, problem) {
    const caller = body.caller;
    if (!grant || !REASONS[problem] || grant.grantee !== caller || !me.bound.has(caller) || me.machine !== grant.holder.machine || body.cancel === true || stopped) return false;
    if (!replayWindow(body.createdAt, body.expiresAt, now()).ok) return false;
    const input = rebuildInput(body.op, body.input);
    if (!input.ok) return false;
    const call = { target: grant.target, input: input.input };
    const refusal = await closing({ caller, request: body.request, op: body.op, grant: grant.id, call }, refused(problem));
    const admitted = await store.admit({ caller, request: body.request, op: body.op, grant: grant.id, digest, key: idempotencyKey(caller, body.request),
      notAfter: body.expiresAt, call, version: record.version, refusal });
    if (!admitted.ok) return false;
    drive(caller, body.request);
    return true;
  }

  const answerBody = (entry, grant, { state, finishedAt, result, error }) =>
    ({ holder: grant.holder.machine, caller: entry.caller, grant: entry.grant, request: entry.request, op: entry.op, digest: entry.digest, state, acceptedAt: entry.admittedAt, finishedAt, result, error });

  // 取消：没提交的标记后答 canceled；已提交的中止那次调用，结局见 execute。`by` 是授权失效的原因：撤销与失效取消已提交的调用时给，
  // 记在在途项上，结局与回答里写明。
  async function cancel(entry, by) {
    if (!TERMINAL.includes(entry.state)) {
      await store.cancel(entry.caller, entry.request, by);
      running.get(inflightKey(entry.caller, entry.request))?.abort();
    }
    drive(entry.caller, entry.request);
  }

  // ---- 在途项的推进 ----

  // 授权已撤销或失效落盘：它名下已提交、还没取消的调用走取消的路径（失效还没落盘的只挡新的准入与提交，不在这里）。
  // 撤销与失效一落盘就独立调度，不排在授权记录的同步、扫请求后面；没取消成的，下一轮扫在途表再补。
  async function cancelEnded() {
    const grants = new Map((await store.listGrants()).map(grant => [grant.id, grant]));
    for (const entry of await store.listInflight()) {
      if (stopped) return;
      const grant = entry.state === 'submitted' && !entry.canceled ? grants.get(entry.grant) : null;
      // 逐条隔离：一条取消写不进去，只记下它，其余的接着取消。
      if (grant?.revokedAt !== undefined) try { await cancel(entry, grant.endedBy ?? 'revoked'); } catch (e) { note(e); }
    }
  }
  const cancelNow = () => { cancelEnded().catch(note); };

  // 同一项同时只有一个在做；做的时候又被叫，做完再从头看一遍。
  function drive(caller, request) {
    const key = inflightKey(caller, request), current = drives.get(key);
    if (current) { current.again = true; return; }
    const job = { again: true };
    drives.set(key, job);
    (async () => {
      while (job.again && !stopped) {
        job.again = false;
        try { await step(caller, request); } catch (e) { note(e); }
      }
      drives.delete(key);
    })();
  }

  async function step(caller, request) {
    let entry = await store.get(caller, request);
    if (!entry) return;
    if (!since.has(inflightKey(caller, request))) since.set(inflightKey(caller, request), monotonic());
    if (entry.state === 'admitted') entry = await start(entry);
    if (entry?.state === 'submitted') entry = await execute(entry);
    if (!entry || !TERMINAL.includes(entry.state)) return;
    if (entry.ledger) entry = await log(entry);
    if (!entry.signed) await deliver(entry);
  }

  // 提交之前：标了取消的答 canceled；核对身份、好友绑定与目标，不过的答失败；然后在 store 的同一个串行操作里读最新的授权行、
  // 按此刻判最晚启动时刻，都过了才改成 submitted。同时执行的名额满了就留在 admitted，等有名额时再来；时钟基准没读到、时钟回拨、读不出身份时也先等着。
  async function start(entry) {
    if (entry.canceled) return end(entry, canceledOutcome());
    if (clockUnsure()) return null;
    const [me, grant] = await Promise.all([identity(), store.getGrant(entry.grant)]);
    const problem = grantProblem(grant, me, grant ? await targetCheck(grant, me, { live: true }) : null);
    if (stopped || problem === 'no_identity') return null;
    if (problem) { await invalidate(grant, problem); return end(entry, refused(problem)); }
    // 已过最晚启动时刻：答失败，不签 running、不提交。
    if (now() >= entry.notAfter) return end(entry, refused('expired'));
    // 签出 running 才提交：没签出留在 admitted，下一拍再签；等签名期间停了的，不再提交。
    const key = inflightKey(entry.caller, entry.request);
    if (!announced.has(key)) {
      try { await signRpc(answerRecord(answerBody(entry, grant, { state: 'running' }))); } catch { return null; }
      announced.add(key);
      if (stopped) return null;
    }
    // 签出之后再复查取消、授权与窗口。待落盘的失效也在 store 的同一个串行操作里查：排队期间才观察到的失效同样挡住提交。
    const marked = await store.markSubmitted(entry.caller, entry.request, pendingEnd);
    if (marked.ok) unissued.add(key);
    if (marked.ok || marked.code === 'terminal') return marked.entry;
    if (marked.code === 'canceled') return end(marked.entry, canceledOutcome());
    if (marked.code === 'revoked' || marked.code === 'expired') return end(marked.entry, refused(marked.reason ?? marked.code));
    return null;
  }
  const refused = problem => ({ state: 'failed', error: { code: problem, message: `${REASONS[problem]}，命令没有启动`, effects: 'none' } });
  const endedReason = by => by === 'revoked' ? '对方撤销了授权' : REASONS[by];
  const canceledOutcome = by => ({ state: 'canceled', error: { code: 'canceled', message: by ? `${endedReason(by)}，命令没有启动` : '调用方取消了这次调用，命令没有启动', effects: 'none' } });
  const interrupted = why => ({ state: 'failed', error: { code: 'interrupted', message: `${why}；命令可能已经执行，结果不明`, effects: 'unknown' } });

  // 调那条记录的 exec（别台的由 Coda 转过去），带内核幂等键：重启后再调接上原来的调用、拿到它的结局，不会再执行一遍。
  // 取消之后绝不再用这个幂等键调内核（SDK 没有只查不建的调用，路由期间取消的那次还没登记，再调就会新建、把命令跑起来），结局只按本进程确认得了的写：
  // - 首次调用发出之前就取消了：canceled、效果 none，命令一次也没跑；
  // - 那次调用在中止生效之前自己结束了：照它的结局；
  // - 其余（已发出，或重启后接手、发没发过不知道）：interrupted、效果 unknown。
  // SDK 的 coda.call 中止后立即以 signal 的中止原因失败，之后内核怎么结束不再交回，所以中止之后拿不到原调用的结局。
  async function execute(entry) {
    const key = inflightKey(entry.caller, entry.request), controller = new AbortController();
    running.set(key, controller);
    try {
      // 先登记中止的手柄、再读一次：取消落在这之前的，这里看得到；落在之后的，会经手柄中止。
      if ((await store.get(entry.caller, entry.request))?.canceled) controller.abort();
      // 范围取自提交那一刻记下的（见 store.markSubmitted），不取好友的请求；重启后接手的也是同一份。
      const { target, input: given, restrict } = entry.call, op = entry.op ?? 'exec', input = restrict ? { ...given, restrict } : given;
      const limit = (op === 'exec' ? input.timeout ?? DEFAULT_TIMEOUT_S : UPDATE_TIMEOUT_S) * 1000 + CALL_GRACE_MS;
      let outcome = outcomes.get(key);
      if (outcome === undefined && controller.signal.aborted) {
        // 「没发出」的标记留到终态落盘成功：落盘失败重来时仍签 canceled。重启后接手的不在 `unissued` 里。
        const by = (await store.get(entry.caller, entry.request))?.canceledBy;
        outcome = unissued.has(key) ? canceledOutcome(by) : interrupted('重启前这次调用是否已发出无法确认，已取消、不再重调');
      } else if (outcome === undefined && !unissued.has(key) && !(await mayStartNow(entry))) {
        // 重启后接手、此刻已不允许首次启动：内核里可能没有这个幂等键（没发出，或超过保留期已忘），再调就会当新调用执行，所以不再调。
        outcome = interrupted('重启前这次调用是否已发出无法确认，此刻已不允许首次启动、不再重调');
      } else if (outcome === undefined) try {
        unissued.delete(key);
        outcome = { state: 'completed', result: await coda.call({ kind: target.kind, id: target.id }, op, input,
          { id: entry.key, timeout: limit, signal: controller.signal }) };
      } catch (e) {
        const by = (await store.get(entry.caller, entry.request))?.canceledBy;
        // 中止后交回的是中止原因（AbortError），不是原调用的结局；中止前已自己结束的，照它的结局分类。
        if (controller.signal.aborted && (e === controller.signal.reason || e?.name === 'AbortError')) {
          outcome = interrupted(by ? `${endedReason(by)}，已中止这次调用` : '调用方取消了这次调用，已中止');
        } else {
          const effects = EFFECTS.includes(e?.effects) ? e.effects : 'unknown';
          // 调用内核确认是取消的才记 canceled；跑完的照实完成，执行端以别的原因失败的（interrupted 等）照实记它自己的错误，拿不到结局的效果记 unknown。
          if (by && ['canceled', 'cancelled'].includes(e?.code)) {
            outcome = { state: 'canceled', error: { code: 'canceled', message: `${endedReason(by)}，调用已取消`, effects } };
          } else if (e?.code === 'timeout') {
            // 到了命令时限加余量还没结局（多半是目标机器连不上）：内核已放弃并发了取消，还没送到的不会再执行。
            outcome = { state: 'failed', error: { code: 'timeout', message: `命令时限加 ${CALL_GRACE_MS / 1000} 秒内没有结局，已放弃这次调用（目标机器可能连不上）；命令可能已经执行，结果不明`, effects } };
          } else outcome = { state: 'failed', error: { code: String(e?.code ?? 'internal'), message: message(e), effects } };
        }
      }
      outcomes.set(key, outcome);
      // 停了就不再落盘、不签：下次启动用同一个幂等键取回结局。
      if (stopped) return null;
      const done = await end(entry, outcome);
      outcomes.delete(key);
      unissued.delete(key);
      return done;
    } finally {
      running.delete(key);
      kick();
    }
  }

  // 重启后接手的已提交项，只有此刻仍允许首次启动才用原幂等键再调（内核查不到就会新建）：没过最晚启动时刻、时钟基准已读到且没有回拨、授权没撤（也不在待落盘的失效里）、
  // 调用方此刻的好友绑定仍有效。时钟与窗口在读身份、授权之后再查一次：读的期间过了截止也不调。
  async function mayStartNow(entry) {
    const timely = () => now() < entry.notAfter && !clockUnsure();
    if (!timely()) return false;
    const [me, grant] = await Promise.all([identity(), store.getGrant(entry.grant)]);
    return timely() && grant !== null && grant.revokedAt === undefined && !pendingEnd(grant) && me.bound.has(entry.caller);
  }

  // 落终态（先落盘），连同要写进操作记录的那一行一起落：之后中途退出，重启照它补写。已有终态的不改。
  // 耗时用单调时钟，从本进程开始经手它算起（重启后接手的，从接手时算）。
  async function end(entry, outcome) {
    const key = inflightKey(entry.caller, entry.request), { state, ending, row } = await closing(entry, outcome);
    const done = await store.finish(entry.caller, entry.request, { state, ...ending }, row);
    since.delete(key);
    announced.delete(key);
    return done.entry;
  }
  // 终态要落的两样：结局（`ending`：finishedAt 与 result、error）和操作记录的那一行。`entry` 只用到 caller、request、grant 与 call。
  async function closing(entry, { state, result, error }) {
    const finishedAt = now(), key = inflightKey(entry.caller, entry.request), { target, input } = entry.call;
    let name = target.id;
    try { name = (await targetOf(target))?.spec?.name || target.id; } catch { /* 名字只是展示 */ }
    // 当时的授权范围：提交过的是提交那一刻记下的，没提交过的（拒绝、取消）取授权行此刻的。
    const restrict = entry.call.restrict !== undefined ? entry.call.restrict : (await store.getGrant(entry.grant))?.restrict;
    const row = { v: 1, at: finishedAt, request: entry.request, friend: entry.caller, grant: entry.grant, target: { kind: target.kind, id: target.id, name }, op: entry.op ?? 'exec',
      command: commandInfo(told(entry.op, input)), outcome: state, ...(error ? { code: error.code } : {}), ...(result && 'exitCode' in result ? { exitCode: result.exitCode } : {}),
      ...(restrict ? { restrict } : {}), ms: Math.round(monotonic() - (since.get(key) ?? monotonic())) };
    return { state, ending: { finishedAt, ...(result === undefined ? {} : { result }), ...(error === undefined ? {} : { error }) }, row };
  }

  // 操作记录里怎么写这一次：命令原文，或更新的是什么。
  const told = (op = 'exec', input) => op === 'exec' ? input.command : op === 'updates' ? (input.updateId ? '查更新的结果' : '查可更新的版本')
    : input.what === 'backend' ? `更新 Coda 后端到 ${input.to}` : `更新插件：${input.plugins.map(one => one.id).join('、')}`;

  // 把随终态落盘的那一行写进操作记录（按调用方 + 请求号幂等），再去掉它。写不进去不吞掉：留在在途项上，下一次扫在途表时补写。
  async function log(entry) {
    try {
      await store.appendLedgerRow(entry.ledger);
      return (await store.markLogged(entry.caller, entry.request)).entry;
    } catch (e) { note(e); return entry; }
  }

  // 签结局（截到 60 KiB，用本机机器钥匙），然后标「已签出」。读不出、或机器钥匙变了，签不出去，留着等下次。
  async function deliver(entry) {
    const grant = await store.getGrant(entry.grant);
    if (!grant || stopped) return;
    await signRpc(answerRecord(answerBody(entry, grant, { state: entry.state, ...entry.outcome })));
    await store.markSigned(entry.caller, entry.request);
  }

  // 扫一遍在途表：没做完的接着做（恢复、记账、补签），签出 24 小时的撤回答（记账没成也照撤）；最后清掉这几步都做完、过期满 24 小时的。
  async function sweep() {
    const entries = await store.listInflight();
    // 取消没跟上的（落盘失败、重启）这里补上。
    await cancelEnded().catch(note);
    let me = null;
    for (const entry of entries) {
      if (stopped) return;
      if (!entry.signed) { drive(entry.caller, entry.request); continue; }
      // 操作记录还没写成的另外接着补写，不挡着到期撤回答。
      if (entry.ledger) drive(entry.caller, entry.request);
      if (entry.retracted || now() < answerDueAt(entry.finishedAt)) continue;
      me ??= await identity();
      try { await retractAnswer(entry, me); } catch (e) { note(e); }
    }
    await store.purge();
  }
  async function retractAnswer(entry, me) {
    const grant = await store.getGrant(entry.grant);
    // 读不到本机机器钥匙：留着待撤，下次扫在途表再试。
    if (!isAuthor(me.machine)) return;
    // 旧机器钥匙署的回答本机不再能撤：不再惦记它。
    if (grant && grant.holder.machine === me.machine) await retractRpc({ kind: KIND_ANSWER, id: answerId(entry.caller, entry.request), author: me.machine });
    await store.markRetracted(entry.caller, entry.request);
  }

  // ---- 节拍 ----

  // 一次节拍：授权记录跟上（`grants` 时全部，否则只补待补的）、找请求、扫在途表；孤儿授权记录的清理只在这里触发、不等。排成一条队，排着的只留一次。
  function tick({ grants = false } = {}) {
    wantGrants ||= grants;
    if (queued) return queued;
    const run = ticking.then(async () => {
      queued = null;
      if (stopped) return;
      const all = wantGrants;
      wantGrants = false;
      orphanWork();
      for (const work of [() => syncGrants(all ? undefined : grant => dirtyGrants.has(grant.id)), scan, sweep]) {
        if (stopped) return;
        try { await work(); } catch (e) { note(e); }
      }
    });
    queued = run;
    ticking = run.catch(() => {});
    return run;
  }
  const kick = () => { if (!stopped) tick().catch(() => {}); };
  const schedule = () => {
    if (stopped) return;
    timer = timers.setTimeout(() => { tick().finally(schedule); }, pollMs);
    // 兜底查询不该把进程拖住。
    timer?.unref?.();
  };

  // 本机 Accord 变了（网关已在 watch）：可能来了新请求；机器钥匙变了、好友表变了，授权记录全部过一遍、结局补发。
  // - 机器钥匙从记下的那把变成了别的：就地把旧钥匙授出的授权一并失效落盘（撤回留给旧钥匙能签时补发），不等后面再查；
  // - 好友表里原来有的作者不见了（好友绑了个人身份、解绑、换根，或通道已不在）：授给它的授权一并失效落盘；
  // - 本机绑定、解绑个人身份或换根，机器钥匙不变，什么也不失效。
  function onAccordChange({ type, entry } = {}) {
    const live = type === 'DELETED' ? null : entry, machine = machineOf(live), { listed } = friendsOf(live);
    if (isAuthor(machine) && isAuthor(lastMachine) && machine !== lastMachine) {
      const old = lastMachine;
      endGrants(`machine:${old}`, grant => grant.holder.machine === old, ENDING.machine_changed);
    }
    if (isAuthor(machine)) lastMachine = machine;
    if (listed && lastFriends) for (const gone of lastFriends) if (!listed.has(gone)) endGrants(`grantee:${gone}`, grant => grant.grantee === gone, ENDING.grantee_changed);
    if (listed) lastFriends = listed;
    const current = machine === null ? 'none' : `${machine}/${[...(listed ?? [])].sort().join(',')}`;
    const changed = current !== lastIdentity;
    lastIdentity = current;
    tick({ grants: changed }).catch(() => {});
  }
  // 目标记录变了：本机的没了就地把指向它的授权失效落盘（之后同 id 重建的也不再生效），再去补撤回；公开的 spec 字段或 available 变了就重发它的授权记录。
  // 别台的没了：那台被移出空间时它的副本也一起以 DELETED 交来，所以要那台的机器记录还在、这条也确实还读不到，才失效（见 targetCheck）。
  function onTarget({ type, id, entry } = {}) {
    if (type === 'DELETED') {
      const owner = typeof entry?.owner === 'string' ? entry.owner : null;
      const pointsHere = grant => grant.target.kind === PROTOCOL && grant.target.id === id && (owner === null || grant.target.owner === owner);
      // 别台的：公开内容留着，那台回来时照它比，变了才重发。
      if (entry?.local === false && owner !== null) { remoteGone(id, owner, pointsHere).catch(note); return; }
      availability.delete(id);
      endGrants(`target:${id}`, pointsHere, ENDING.target_missing);
      return;
    }
    const before = availability.get(id), after = JSON.stringify([pickSpec(entry?.spec), entry?.status?.available === true]);
    availability.set(id, after);
    if (before === undefined || before === after) return;
    store.listGrants().then(grants => { for (const grant of grants) if (grant.target.id === id) dirtyGrants.add(grant.id); kick(); }, note);
  }

  async function remoteGone(id, owner, pointsHere) {
    const check = await targetCheck({ target: { kind: PROTOCOL, id, owner, provider: PROVIDER } }, null);
    if (stopped || check.problem !== 'target_missing') return;
    endGrants(`target:${owner}/${id}`, pointsHere, ENDING.target_missing);
  }

  // ---- 授予、撤销与列出 ----

  // 授权的范围：不给（或 null）是整台机器；给了须是合格的 `{ dirs: [{ path, access }] }`，按固定键序抄一份。
  function scopeOf(restrict) {
    if (restrict === undefined || restrict === null) return null;
    const scope = cleanRestrict(restrict);
    if (!scope) throw invalid('restrict 须是 { dirs: [{ path, access }] }：1 到 50 项，path 是绝对路径（至多 1024 字节），access 是 rw 或 ro，至少一项 rw');
    return scope;
  }

  // 探测失败的原因（给调用的页面看）：码是稳定的，目标机拒绝的码原样带回，旧版目标机按 schema 拒绝 restrict 这个字段（invalid_input）记为 restrict_unsupported。
  const PROBE_CAUSES = {
    sandbox_unsupported: '目标机不支持受限执行（只有 macOS 且有 /usr/bin/sandbox-exec 的机器可以）',
    restrict_unsupported: '目标机上的远程执行版本太旧，不认识 restrict',
    restrict_dir_not_found: '目标机上有目录不存在',
    restrict_dir_not_a_directory: '目标机上有路径不是目录',
    restrict_protected: '有目录与目标机上受保护的位置（Coda 状态根、~/.ssh）重叠',
    restrict_overlap: '有允许目录互相重叠（重复，或一条在另一条里面）',
    sandbox_failed: '目标机上的沙箱起不来',
    target_offline: REASONS.target_offline,
  };
  // 授「仅限目录」之前向目标机发一次带这份 restrict 的 exec（`true`，不给 cwd，没有副作用）：目标机认、目录都能用才算数。
  // 目标机拒绝、版本太旧、连不上、或沙箱起不来，都当场失败：什么也不授。
  async function probe(target, restrict) {
    let result;
    try { result = await coda.call({ kind: target.kind, id: target.id }, 'exec', { command: 'true', restrict }, { timeout: PROBE_TIMEOUT_MS }); } catch (e) {
      const code = e?.code === 'invalid_input' ? 'restrict_unsupported' : e?.code === 'peer_offline' ? 'target_offline' : String(e?.code ?? 'probe_failed');
      throw fail(code, `没有授出仅限目录的范围，目标机探测没通过${PROBE_CAUSES[code] ? `（${PROBE_CAUSES[code]}）` : ''}：${message(e)}`);
    }
    if (result?.exitCode !== 0) throw fail('sandbox_failed', `没有授出仅限目录的范围，目标机探测没通过（${PROBE_CAUSES.sandbox_failed}）：true 退出码 ${result?.exitCode}，${String(result?.stderr ?? '').trim()}`);
  }

  // 授出「包含更新」之前问目标机一次（查一次不存在的更新，不联网、没有副作用）：远程执行太旧的没有这个操作，不授，免得好友以为能更新。
  async function probeUpdate(target) {
    try { await coda.call({ kind: target.kind, id: target.id }, 'updates', { updateId: randomUUID() }, { timeout: PROBE_TIMEOUT_MS }); } catch (e) {
      const old = ['not_found', 'unsupported', 'invalid_input'].includes(e?.code), code = old ? 'update_unsupported' : e?.code === 'peer_offline' ? 'target_offline' : String(e?.code ?? 'probe_failed');
      throw fail(code, old ? '没有授出更新：目标机上的远程执行或 Coda 后端版本太旧，还不支持更新。先在那台机器上更新，或去掉「包含更新」再授' : `没有授出更新，目标机没有通过核对：${message(e)}`);
    }
  }
  const updateOf = (update, scope) => {
    if (update !== undefined && typeof update !== 'boolean') throw invalid('update 须是 true 或 false');
    if (update && scope) throw invalid('仅限目录的授权不能包含更新');
    return update === true;
  };

  // 带 `requestId` 的写：同时到达的同号请求合流成一次（异参直接 conflict）；同号重试在任何检查与探测之前给回首次记下的完整回答（同号不同参数报 conflict）。
  // 回答在写授权行的同一个串行操作里拼好、与授权行一同落盘；只有真正首次落盘的（replayed 为 false）才发授权记录、取消在途。
  const flights = createInFlight();
  const alreadyGranted = row => fail('already_granted', `已经授给这位好友一条（授权号 ${row.id}），范围不同：改范围请用 grants.restrict，不要再授一条`);

  async function grant(input = {}) {
    if (stopped) throw fail('interrupted', '好友网关已停止');
    const request = requestOf('grants.grant', input);
    return flights.run(request, () => grantNow(input, request));
  }

  async function grantNow({ friend, target, restrict, update }, request) {
    const prior = request && await store.findRequest(request);
    if (prior) return prior.outcome;
    const scope = scopeOf(restrict), updates = updateOf(update, scope);
    if (!isAuthor(friend)) throw invalid('friend 须是好友的公钥（ed25519:…）');
    if (!target || typeof target !== 'object' || target.kind !== PROTOCOL || typeof target.id !== 'string' || !target.id) throw invalid(`target 须是一条 ${PROTOCOL} 记录的 { kind, id }`);
    const entry = await targetOf(target);
    if (!entry) throw fail('not_found', `没有记录 ${target.kind}/${target.id}`);
    // 本机的，或同一空间里别的机器自己的（目录库只跟随空间里的机器，好友的记录不在里面）；好友分享来的代理记录 provider 是 friends，在这里拒掉。
    if (entry.plugin !== PROVIDER) throw invalid(`只能授出 ${PROVIDER} 提供的记录，这条是 ${entry.plugin ?? '未知插件'} 的`);
    if (typeof entry.owner !== 'string' || !entry.owner) throw invalid('读不出这条记录归哪台机器');
    if (!machineNameOk(entry.spec?.name)) throw invalid('这台机器的名字含控制字符、换行、双向控制符，或首尾有空白，对方不会登记它：请先改名');
    const me = await identity();
    if (!me.bound.has(friend)) throw invalid('这位不是已绑定好友通道的好友');
    if (!isAuthor(me.machine)) throw fail('invalid_state', '读不出本机的机器钥匙，不能授权');
    const at = { owner: entry.owner, provider: entry.plugin, kind: target.kind, id: target.id };
    const fields = { holder: { machine: me.machine }, grantee: friend, granteePerson: me.bound.get(friend), target: at, createdAt: now(), ...(scope ? { restrict: scope } : {}), ...(updates ? { update: true } : {}) };
    // 给回已有的有效授权时，状态与 grants.list 一样按目标此刻的实况（离线就是 target_offline），只是不做 exec 探测。
    const liveCheck = await targetCheck({ target: at }, me, { live: true }).catch(() => ({ entry: null, problem: 'target_unreachable' }));
    // 新授出的：不归此前的失效管（与写入同一个串行操作里标上）。
    const respond = (row, created) => {
      if (created) for (const one of pendingEnds.values()) one.after.add(row.id);
      return describe(row, me, created ? { entry, problem: null } : liveCheck);
    };
    // 先只复用（同一好友、同一目标已有有效授权：范围相同原样给回，不同报已存在，改范围走 grants.restrict；都不探测，目标离线也一样）。
    const reused = await store.addGrant(fields, pendingEnd, { request, respond, reuseOnly: true });
    if (reused.mismatch) throw alreadyGranted(reused.entry);
    if (reused.entry || reused.replayed) return reused.outcome;
    if (scope) {
      checkFits(me.machine, friend, entry, scope);
      if (entry.local !== true && await machineOffline(entry.owner)) throw fail('target_offline', `没有授出仅限目录的范围，目标机探测没通过（${REASONS.target_offline}）`);
      await probe(target, scope);
    }
    if (updates) await probeUpdate(target);
    // 探测期间别处又授出了同一条：复用还是新建在 store 的同一个串行操作里定，给回的是实际生效的那一行，范围不同照样报已存在。
    const added = await store.addGrant(fields, pendingEnd, { request, respond });
    if (added.mismatch) throw alreadyGranted(added.entry);
    if (added.created && !added.replayed) await settle(added.entry.id);
    return added.outcome;
  }

  // 改一条有效授权的范围：整台机器 ↔ 仅限目录，或换目录（`restrict` 不给是整台机器）。改成仅限目录先探测，目标机拒绝就不改。
  // 落盘之后立即对之后的准入与提交生效，已经提交的调用不动；随后重新签发授权记录（同一授权号、更高版本），好友那边看到新范围。
  async function restrictGrant(input = {}) {
    if (stopped) throw fail('interrupted', '好友网关已停止');
    if (typeof input.grant !== 'string' || !input.grant) throw invalid('grant 须是授权号');
    const request = requestOf('grants.restrict', input);
    return flights.run(request, () => restrictNow(input, request));
  }

  async function restrictNow({ grant: id, restrict, update }, request) {
    const prior = request && await store.findRequest(request);
    if (prior) return prior.outcome;
    const scope = scopeOf(restrict), row = await store.getGrant(id);
    if (!row) throw fail('not_found', `没有授权 ${id}`);
    const gone = () => fail('invalid_state', '这条授权已撤销或已失效，不能改范围');
    if (row.revokedAt !== undefined || pendingEnd(row)) throw gone();
    // 不写 `update`（旧版页面）：改成仅限目录就不再包含，还是整台机器的照原样。
    const updates = updateOf(update ?? (scope ? false : row.update === true), scope);
    const me = await identity(), check = await targetCheck(row, me, { live: true });
    if (updates && !row.update) {
      if (check.problem) throw fail(check.problem, `没有改范围，目标机没有通过核对（${REASONS[check.problem]}）`);
      await probeUpdate(row.target);
    }
    if (scope) {
      if (check.problem) throw fail(check.problem, `没有改范围，目标机探测没通过（${REASONS[check.problem]}）`);
      checkFits(row.holder.machine, row.grantee, check.entry, scope);
      await probe(row.target, scope);
    }
    const set = await store.setRestrict(id, scope, pendingEnd, { request, update: updates, respond: one => describe(one, me, check) });
    if (!set.ok) throw set.code === 'not_found' ? fail('not_found', `没有授权 ${id}`) : gone();
    if (!set.replayed) await settle(id);
    return set.outcome;
  }

  async function revoke(input = {}) {
    const { grant: id } = input;
    if (typeof id !== 'string' || !id) throw invalid('grant 须是授权号');
    const request = requestOf('grants.revoke', input);
    return flights.run(request, async () => {
      // 撤权先落盘（与请求号记录同一次）：之后排队中、恢复中尚未提交的都不再启动（提交前在同一个串行操作里再读授权行）。同号重试给回首次的回答，取消与撤回不再做一遍。
      // 返回值只用本地状态，不等读身份与目标。
      // 撤权与请求意图先落盘，同一个串行操作里再尽力读在途表看名下还有没有已提交的调用（revoking）；读不出（表损坏、读失败）不影响撤权，回答里说取消进度不明（`cancel: 'unknown'`）。
      // 回答记不进请求号（第二次落盘失败）也照样去取消：记录留作意图，查回按撤权本身给已撤、取消进度不明。
      const done = await store.revokeGrant(id, undefined, undefined, { request,
        respond: (row, submitted) => (submitted ? describe(row, null, null, submitted) : { ...describe(row, null, null), cancel: 'unknown' }) });
      if (!done) throw fail('not_found', `没有授权 ${id}`);
      if (done.replayed) return done.outcome;
      if (done.inflightError) note(done.inflightError);
      // 取消与授权记录的撤回各自另行进行，都不等：撤销落盘后立即返回。
      cancelNow();
      settle(id).then(kick);
      return done.outcome;
    });
  }

  // 还有已提交、没落到终态的调用的授权号。
  async function submittedGrants() {
    return new Set((await store.listInflight()).filter(entry => entry.state === 'submitted').map(entry => entry.grant));
  }

  // 一条授权此刻的状态：available（可用）、target_off（目标已关）、target_offline（别台的目标此刻离线，这期间的请求被拒）、target_missing（目标不在）、
  // target_unreachable（别台的目标此刻读不到，授权仍在）、no_identity（读不出本机的机器钥匙）、
  // revoking（已撤或失效，名下已提交的调用还没都落到终态）、revoked（已撤）、machine_changed（本机的机器钥匙变了，旧钥匙下的授权停用）、grantee_changed（这位好友换了签名身份，授给旧身份的停用）。
  // 在待落盘的失效里的，与准入一样当作已失效。本机证书过期不影响这里。
  // `check` 是 targetCheck 的结果。
  function describe(row, me, check, revoking = new Set()) {
    const target = check?.entry ?? null, problem = check?.problem ?? null;
    const status = row.revokedAt !== undefined ? (revoking.has(row.id) ? 'revoking' : row.endedBy ?? 'revoked') : pendingEnd(row)
      ?? (isAuthor(me.machine) && row.holder.machine !== me.machine ? 'machine_changed' : granteeGone(row, me) ? 'grantee_changed'
        : ['target_unreachable', 'target_offline'].includes(problem) ? problem : problem ? 'target_missing' : !isAuthor(me.machine) ? 'no_identity'
          : target.status?.available === true ? 'available' : 'target_off');
    // `granteePerson`：授予时这位好友是不是个人作者（null 是当时宿主还不写）；`target.owner`：目标实际所在的持有机（本机作网关授出别台的就是那台）。
    return { grant: row.id, friend: row.grantee, granteePerson: row.granteePerson ?? null,
      target: { kind: row.target.kind, id: row.target.id, name: target?.spec?.name ?? null, owner: row.target.owner },
      createdAt: row.createdAt, ...(row.restrict ? { restrict: row.restrict } : {}), ...(row.update ? { update: true } : {}), ...(row.revokedAt === undefined ? {} : { revokedAt: row.revokedAt }), status };
  }

  async function list() {
    const me = await identity();
    let grants = [], revoking = new Set();
    try { grants = await store.listGrants(); revoking = await submittedGrants(); } catch (e) { note(e); if (!isCorrupt(e)) throw e; }
    const rows = [];
    for (const row of grants) {
      const check = await targetCheck(row, me, { live: row.revokedAt === undefined }).catch(() => ({ entry: null, problem: 'target_unreachable' }));
      rows.push(describe(row, me, check, revoking));
    }
    // idempotentRequests：本机这份正本的 grants.grant、grants.restrict、grants.revoke 按 requestId 记账、同号重试只生效一次（旧版不声明，页面据此才自动重发）。
    return { certState: me.certState, admitting: admissionOpen(), corrupt, grants: rows, idempotentRequests: true };
  }

  // 别台的机器此刻离线（它的机器记录的 status.offline，读的时候算）。读不出按不离线：调用另有「命令时限 + 余量」兜底。
  async function machineOffline(owner) {
    try { return (await coda.get({ kind: MACHINE_KIND, id: owner }))?.status?.offline === true; } catch { return false; }
  }

  function ledger({ limit = 50, friend } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw invalid('limit 须是 1 到 1000 的整数');
    if (friend !== undefined && !isAuthor(friend)) throw invalid('friend 须是好友的公钥（ed25519:…）');
    return store.readLedger({ limit, ...(friend === undefined ? {} : { friend }) });
  }

  return {
    // `coda self` 的处理函数。
    self: { 'grants.list': list, 'grants.grant': grant, 'grants.restrict': restrictGrant, 'grants.revoke': revoke, 'ledger.list': ledger,
      // 只读查回写操作的请求号：不看重试窗口。
      // 撤权的回答没记完（意图）的：撤权已落盘，按意图里的那一行给已撤、取消进度不明。
      // 请求表与 Agent 授权共用：别的入口（agents.*）记下的不归这里解释，按查无给。
      // 盘上还没有记录、而 grants.* 的这次写在读盘前后在本进程进行中（已受理、还在落盘前的检查与探测里）给 pending；agents.* 的在途不算。
      'grants.lookup': async input => {
        const requestId = lookupId(input), running = flights.has(requestId, EXEC_OPERATIONS), record = await store.lookupRequest(requestId);
        if (record && !EXEC_OPERATIONS.has(record.operation)) return { status: 'not-found' };
        if (!record && (running || flights.has(requestId, EXEC_OPERATIONS))) return LOOKUP_PENDING;
        return record?.status === 'pending' ? { status: 'found', operation: record.operation, outcome: { ...describe(record.grantSnapshot, null, null), cancel: 'unknown' } }
          : lookupOf(record);
      } },
    tick: () => tick(),
    // 测试与诊断用：此刻还在推进的在途项数。
    busy: () => drives.size,
    // 测试与诊断用：此刻待落盘的失效有几笔。
    pendingEnds: () => pendingEnds.size,
    async start() {
      await loadClock();
      if (stopped) return;
      ({ machine: lastMachine, listed: lastFriends } = await identity());
      if (onAccord) subscriptions.push(onAccord(onAccordChange));
      try { subscriptions.push(await coda.watch(PROTOCOL, onTarget)); } catch { /* 没有 remote-exec：授权照样能列 */ }
      if (stopped) { for (const one of subscriptions.splice(0)) one?.dispose?.(); return; }
      lastIdentity = null;
      schedule();
      await tick({ grants: true });
    },
    // 停了不再发起新的签名、落盘；已提交的调用不中止（内核按幂等键留着结局，下次启动取回）。
    stop() {
      stopped = true;
      if (timer) timers.clearTimeout(timer);
      timer = null;
      for (const one of subscriptions.splice(0)) one?.dispose?.();
    },
  };
}
