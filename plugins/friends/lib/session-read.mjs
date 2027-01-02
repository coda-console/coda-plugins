// 好友读会话的授权（保留种类 friends/session-read）：本机把一条本机持有的 coda/thread@1 或 coda/session@1 授给一位已互认的好友，许它读。
// 授权由本机机器钥匙直签（清单 reservedAccordKinds 声明它）：作者是本机机器钥匙，受众恰是那位好友的作者公钥，记录 ID 是随机 UUID，
// body 为 `{ target: { kind, id, operation: "read", title } }`。撤销是同一 ID、保留原 target、受众为空的发布（撤回）。
// 撤销、撤回发现通知都要先按本机机器钥匙查过正本才给 absent；读不出机器钥匙报 invalid_state（effects none），不记账、不当成没有。
// 签名与撤回只经网关的专用入口（signSessionRead、retractSessionRead），不进通用的待发队列；这里只做校验、查找与列表。
// 授出只看本机署的（local 且作者是本机机器钥匙、受众非空）；收到只看别人署的（非 local）、受众含本机作者、来源通道是好友表里那台机器的已互认通道。
// 请求号：grant、revoke 带了 `requestId` 的，记在插件状态目录的 session-requests.json（lib/request-log.mjs），带号的写排成一条队、同号同时到达的合流成一次：
// 先定下授权 ID（撤销就是要撤的那个 ID）、要发的内容与签发机器钥匙（`issuer`），原子记一条 `status: 'pending'` 的意图，再签发（撤回），成功后改成带不可变回答的完成记录。
// 同号重试：完成的给回原回答；还是意图的先按原签发者的正本（find(id, issuer)）对账——已生效就补记完成；没生效的授予重新校验此刻的好友、目标与签发身份，
// 用意图里同一个 ID 再发，不会多出第二份授权。账本只在写入路径上更新。
// 授予、撤销（首次与续做）都把意图里的签发者作为 expectAuthor 交给网关：机器钥匙换了，网关不发，账也不记成已授出或已撤。
// 请求账只有不存在才当空账；坏了（不是 JSON、形状不对，或哪一条记录形状不对）报 corrupt，查回与带号的写都停下，不覆盖原文件。
// 每一条按（操作, 状态）核对：键与 requestId 一致、操作是会话的写；意图要有授权 ID、签发者（读不出机器钥匙时记的 null）与目标，
// 授予的意图另要受众；完成的授予回答要有授权 ID、active、受众（`to`）与目标，撤销回答要有授权 ID 与 revoked / absent。缺一样就是 corrupt。
// `list`、`targets` 带 `idempotentRequests: true`：本机能记请求账（有状态目录），带号的授予、撤销同号重试只生效一次（旧版不声明，页面据此才自动重发）。
// lookup 纯只读：完成的给回答；意图按原签发者的正本对账——已生效给 found，这次写还在进行给 pending，正本明确没有给 not-found；
// 盘上还没有记录、而这次写已受理还在进行（意图都还没记下）的也给 pending；
// 意图没记下签发者（读不出机器钥匙）就确认不了，报错而不是当成查无。
// 边界：目标须是本机持有的（coda.get 读得到且 local）；好友须是此刻已互认、作者对得上的那一位；kind 只许 SESSION_TARGET_KINDS 里的两种。
// 跨机 v2（API Level 72）：授权正本在持有会话的那台 A 的 coda/resource-grant@1（页面直调，A 不必装好友插件），这里只管两样：
// - 发现通知：独立的保留种类 friends/session-read-notice（KIND_SESSION_READ_NOTICE），`body.v === 2` 的 `{ v, grantId, holder, issuerRoot, target }`，ID 即授权号，
//   受众是好友的根身份，由己方任一台网关 B 机器钥匙直签（announce）、撤回（unannounce）。它只是让好友那边看得见入口，放不放行只看 A 上的正本；
//   不与 v1 授权同种类，A 同时当网关、撤权后通知没撤回时，v1 的读取入口也认不出它（v1 的读另外显式只认 friends/session-read、`body.v` 不是 2 的记录）。
//   列表里本机发的 v2 通知在 `announced`（不混进 v1 的 `granted`）；收到的 v2 通知要求签它的机器钥匙正是本机连到 `issuerRoot` 的、带个人证书的已互认、无冲突通道那一头
//   （签名机器属于所声明的根身份），对不上的一律不列；按（签发人根身份, 授权号）去重。
// - 读：接收网关 C 的 `read` 流（outgoing）带 `holder`、`kind`、`session` 的是 v2，按签发人根身份依次试本机连到它的个人证书通道（对方的网关 B1、B2…），
//   按（本机, 签发人）记着上次读成（HTTP 2xx）的那条通道，它此刻仍是这样的通道就先走它，其余按新鲜度；
//   开流时抛出的 not_found、peer_offline、service_unavailable 是这条路没打通（通道此刻解绑、端点不符、对方没在线或没开这条流），换下一条（记着的那条没打通就忘掉它），
//   都不通答 gateway_unreachable；一条这样的通道都没有时，是好友、只是对方个人证书此刻过期的也答它，没有带个人证书的好友绑定答 forbidden；
//   对方应答了的（HTTP 应答，含业务 404）与它答的别的错误原样带回；从不因本机没收到（或收到已撤的）通知就拒绝。
//   签发网关 B 的 `share` 流（incoming）收到 v2 的，只认带 rootAuthor 的好友，经单跳委托（`delegateFriend: holder`）打开持有机 A 上那条会话记录的
//   `friend-read` 流，A 连不上答 holder_offline；A 自己的回答（206、revoked、forbidden）原样带回，A 答的 not_found 作 HTTP 404 应答带回
//   （`{ error: { code, message } }`），C 由此分得清它和没打通的路。不带这三个参数的照旧是 v1：B 先看本机署的这条记录确是 v1 授权（种类 friends/session-read、
//   `body.v` 不是 2）才交给 Accord 的 share，不是的答 forbidden；C 读回的那条不是 v1 授权的同样答 forbidden。
import { randomUUID } from 'node:crypto';
import { hasMachineBinding, statusOf } from './friends.mjs';
import { readJson, writeJson } from './json-file.mjs';
import { LOOKUP_PENDING, createInFlight, lookupId, lookupOf, pruneRecords, recordFor, recordIn, recordOk, replayOf, requestOf, requestTable } from './request-log.mjs';
import { isAuthor, machineOf } from './rpc-format.mjs';

export const KIND_SESSION_READ = 'friends/session-read';
export const KIND_SESSION_READ_NOTICE = 'friends/session-read-notice';
export const SESSION_TARGET_KINDS = Object.freeze(['coda/thread@1', 'coda/session@1']);
const ACCORD = { kind: 'coda/accord@1', id: 'local' };
export const SHARE = 'friends/session-share@1';
const REQUESTS = 'session-requests.json';
const OPERATIONS = new Set(['sessions.grant', 'sessions.revoke']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MACHINE = 'coda/machine@1';
// 带了其中任何一个就是 v2 读取。
const V2_PARAMS = ['holder', 'kind', 'session'];
// 持有机连不上（不是它的业务回答）。
const UNREACHABLE = new Set(['peer_offline', 'service_unavailable']);
// 接收网关 C 开流时抛出的这几种：这条路没打通，换下一条（对方网关的业务回答不会这样抛，见文件头）。
const UNROUTED = new Set(['not_found', ...UNREACHABLE]);

const invalid = message => Object.assign(new Error(message), { code: 'invalid_input', effects: 'none' });
const targetOk = target => Boolean(target) && typeof target === 'object' && SESSION_TARGET_KINDS.includes(target.kind)
  && typeof target.id === 'string' && target.id.length > 0 && Buffer.byteLength(target.id) <= 256;
const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// 授权号、持有机（后端 ID）：coda/resource-grant@1 的写法，1–2048 个字符。
const textOk = value => typeof value === 'string' && value.length > 0 && value.length <= 2048;
// 一条 v2 发现通知（见文件头）：ID 就是授权号。
const noticeOk = record => record?.body?.v === 2 && textOk(record.body.grantId) && record.body.grantId === record.id && textOk(record.body.holder)
  && isAuthor(record.body.issuerRoot) && targetOk(record.body.target) && record.body.target.operation === 'read';
// 本机连到这个根身份的、带个人证书的已互认通道（裸机器绑定、待互认、冲突的都不算），更新新的在前。
export const rootChannels = (friends, root) => friends.filter(friend => statusOf(friend) === 'bound' && friend.certified === true && friend.author === root)
  .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
// v1 的读只认 v1 授权：friends/session-read 种类、`body.v` 不是 2（历史上混在这个种类里的发现通知也不认）。
const legacyGrant = record => record.kind === KIND_SESSION_READ && record.body?.v !== 2;
// 请求账的一条（`key` 是它在表里的键）按（操作, 状态）核对，见文件头。意图的签发者可以是 null（当时读不出机器钥匙，查回据此报确认不了）。
const issuerOk = issuer => issuer === null || isAuthor(issuer);
// 先认字符串：数组（['<uuid>']）会被正则隐式转成字符串放行，无原型对象转字符串直接抛错。
const uuidOk = id => typeof id === 'string' && UUID.test(id);
const ENTRY = {
  'sessions.grant': {
    intent: ({ id, issuer, body, audience }) => uuidOk(id) && issuerOk(issuer) && isPlain(body) && targetOk(body.target)
      && Array.isArray(audience) && audience.length === 1 && isAuthor(audience[0]),
    outcome: ({ id, state, to, target }) => uuidOk(id) && state === 'active' && isAuthor(to) && targetOk(target),
  },
  'sessions.revoke': {
    intent: ({ id, issuer, target }) => uuidOk(id) && issuerOk(issuer) && targetOk(target),
    outcome: ({ id, state }) => uuidOk(id) && ['revoked', 'absent'].includes(state),
  },
};
const entryOk = (key, record) => recordOk(record) && record.requestId === key && OPERATIONS.has(record.operation)
  && (record.status === 'pending' ? isPlain(record.intent) && ENTRY[record.operation].intent(record.intent) : ENTRY[record.operation].outcome(record.outcome));

/**
 * `signSessionRead`、`retractSessionRead`、`pages`：网关的专用签名、撤回入口与翻页读取（见 gateway.mjs）。`dir`：插件状态目录（请求号记在这里，没有就不收 requestId）。
 */
export function createSessionRead(coda, { signSessionRead, retractSessionRead, pages }, { dir = null, now = Date.now } = {}) {
  let queue = Promise.resolve();
  const serial = work => {
    const run = queue.then(work);
    queue = run.then(() => {}, () => {});
    return run;
  };
  async function readRequests() {
    const value = dir ? await readJson(dir, REQUESTS, { strict: true }) : null;
    if (value !== null && (value.v !== 1 || !isPlain(value.requests) || Object.entries(value.requests).some(([key, record]) => !entryOk(key, record))))
      throw Object.assign(new Error(`${REQUESTS} 形状不对，已停止使用`), { code: 'corrupt', effects: 'none' });
    return requestTable(value?.requests);
  }
  const writeRequests = records => writeJson(dir, REQUESTS, { v: 1, requests: records });
  const flights = createInFlight();

  // 带请求号的写：`prepare(input)` 做校验并给 `{ outcome }`（用不着发，直接是回答）或 `{ intent }`（要发的：授权 ID、签发者与内容）；
  // `publish(intent)` 发出并给回答；`resume(intent, input)` 续上次没记完的意图（先对账正本，确需补发才重新校验后发）。不带号的照旧直接做（`direct`）。
  async function requested(operation, input, { prepare, publish, resume, direct }) {
    const request = requestOf(operation, input);
    if (!request) return direct(input);
    if (!dir) throw invalid('这台机器没有插件状态目录，requestId 存不下');
    return flights.run(request, () => serial(async () => {
      const records = await readRequests(), prior = replayOf(recordIn(records, request.requestId), request, now());
      if (prior && prior.status !== 'pending') return prior.outcome;
      let record = prior, outcome;
      if (record) outcome = await resume(record.intent, input);
      else {
        const prepared = await prepare(input);
        pruneRecords(records, now());
        if (prepared.outcome) {
          records[request.requestId] = recordFor(request, prepared.outcome, now());
          await writeRequests(records);
          return prepared.outcome;
        }
        record = { requestId: request.requestId, operation, fingerprint: request.fingerprint, status: 'pending', intent: prepared.intent, createdAt: now() };
        records[request.requestId] = record;
        await writeRequests(records);
        outcome = await publish(prepared.intent);
      }
      records[request.requestId] = recordFor(record, outcome, record.createdAt);
      await writeRequests(records);
      return outcome;
    }));
  }

  // 本机此刻的作者与好友表。
  async function me() {
    const accord = await coda.get(ACCORD);
    return { author: accord?.spec?.author ?? null, machine: machineOf(accord), friends: Array.isArray(accord?.status?.friends) ? accord.status.friends : [] };
  }
  // 已互认的好友：绑定着、作者对得上（冲突或待互认的不算）。
  const boundAs = (friends, author) => friends.find(friend => statusOf(friend) === 'bound' && friend.author === author) ?? null;
  // 本机持有的目标记录；读不到、不是本机的给 null。
  async function localTarget({ kind, id }) {
    let record;
    try { record = await coda.get({ kind, id }); } catch (e) { if (e?.code === 'not_found') return null; throw e; }
    return record?.local === true ? record : null;
  }
  // 本机此刻署的这一条（不论是否已撤）：有且受众非空是 active，受众空是已撤，没有是 absent。`issuer` 给了就按它署的找（意图对账用原签发者）。
  // 读不出本机机器钥匙就查不了正本：报 invalid_state，不当成 absent（撤销据此不记成已结案）。
  async function find(id, issuer = null) {
    const machine = issuer ?? (await me()).machine;
    if (!machine) throw coda.error('invalid_state', '读不出本机的机器钥匙，查不了这份授权的正本', { effects: 'none' });
    const { records } = await pages({ kind: KIND_SESSION_READ, author: machine, id, includeAudience: true });
    const row = records.find(record => record?.local === true && record.author === machine && record.id === id);
    if (!row) return { id, state: 'absent' };
    const target = row.body?.target ?? null;
    if (!Array.isArray(row.audience) || row.audience.length === 0) return { id, state: 'revoked', target };
    return { id, state: 'active', to: row.audience[0], target };
  }

  // 授予：`friend` 是已互认好友的作者公钥，`target` 是本机持有的会话记录的 {kind, id}。读不出本机机器钥匙时记意图之前就拒绝（invalid_state），什么也不记、不发。
  const grant = async (input = {}) => requested('sessions.grant', input, { prepare: prepareGrant, publish: publishGrant, resume: resumeGrant,
    direct: async one => { const prepared = await prepareGrant(one); return prepared.outcome ?? publishGrant(prepared.intent); } });
  async function prepareGrant({ friend, target }) {
    if (!isAuthor(friend)) throw invalid('friend 须是好友的公钥');
    if (!targetOk(target)) throw invalid(`target 须是本机的 ${SESSION_TARGET_KINDS.join('、')} 记录（{ kind, id }）`);
    const { friends, machine } = await me();
    if (!machine) throw coda.error('invalid_state', '读不出本机的机器钥匙，签不了这份授权', { effects: 'none' });
    if (!boundAs(friends, friend)) throw invalid('这不是已互认的好友');
    const record = await localTarget(target);
    if (!record) throw invalid('目标不是本机持有的会话记录');
    const title = record.spec?.title || record.status?.title || target.id;
    const own = await pages({ kind: KIND_SESSION_READ, author: machine, includeAudience: true }, Infinity);
    const existing = own.records.find(row => row.local === true && row.author === machine && row.audience?.length === 1 && row.body?.v !== 2
      && row.audience[0] === friend && row.body?.target?.kind === target.kind && row.body.target.id === target.id);
    if (existing) return { issuer: machine, outcome: { id: existing.id, state: 'active', to: friend, target: existing.body.target } };
    return { intent: { id: randomUUID(), issuer: machine, body: { target: { kind: target.kind, id: target.id, operation: 'read', title } }, audience: [friend] } };
  }
  const grantOutcome = ({ id, body, audience }) => ({ id, state: 'active', to: audience[0], target: body.target });
  async function publishGrant(intent) {
    await signSessionRead({ id: intent.id, body: intent.body, audience: intent.audience, expectAuthor: intent.issuer });
    return grantOutcome(intent);
  }
  // 续没记完的授予意图：原签发者的正本里已有就补记；确需补发，按此刻重新校验好友、目标与签发身份，沿用意图里的授权 ID。
  // 此刻已有同一好友、同一目标的授权也只在它是原签发者署的时才拿来结案：钥匙换了，新钥匙下的那份不顶原请求，意图留着。
  async function resumeGrant(intent, input) {
    const settled = await settledOutcome({ operation: 'sessions.grant', intent });
    if (settled) return settled;
    const prepared = await prepareGrant(input);
    if ((prepared.intent?.issuer ?? prepared.issuer) !== intent.issuer)
      throw coda.error('invalid_state', '本机的机器钥匙变了，原来的授权意图不能再用这把钥匙补发或结案', { effects: 'none' });
    return prepared.outcome ?? publishGrant({ ...prepared.intent, id: intent.id });
  }

  // 撤销：同一 ID、保留原 target，受众为空。已撤或没有的不再发，给对应状态。
  const revoke = async (input = {}) => requested('sessions.revoke', input, { prepare: prepareRevoke, publish: publishRevoke, resume: resumeRevoke,
    direct: async one => { const prepared = await prepareRevoke(one); return prepared.outcome ?? publishRevoke(prepared.intent); } });
  async function prepareRevoke({ id }) {
    if (typeof id !== 'string' || !UUID.test(id)) throw invalid('id 须是授权的 UUID');
    const { machine } = await me(), row = await find(id, machine);
    return row.state === 'active' ? { intent: { id, issuer: machine, target: row.target } } : { outcome: row };
  }
  async function publishRevoke({ id, issuer, target }) {
    await retractSessionRead({ id, body: { target }, expectAuthor: issuer });
    return { id, state: 'revoked', target };
  }
  async function resumeRevoke(intent) {
    return await settledOutcome({ operation: 'sessions.revoke', intent }) ?? publishRevoke(intent);
  }

  // 意图对账（按原签发者的正本）：已生效给回答（`target` 取正本里实际发布的那份，补发时可能已改名），正本明确没有（授予）或还没撤（撤销）给 null；没记下签发者确认不了，报错。
  async function settledOutcome({ operation, intent }) {
    if (!isAuthor(intent.issuer)) throw coda.error('invalid_state', '这次写没记下签发的机器钥匙，确认不了它是否已生效', { effects: 'none' });
    const row = await find(intent.id, intent.issuer);
    if (operation === 'sessions.grant') return row.state === 'absent' ? null : { ...grantOutcome(intent), target: row.target ?? intent.body.target };
    return row.state === 'revoked' ? { id: intent.id, state: 'revoked', target: intent.target } : null;
  }

  // 列表：授出（本机署的 v1、受众非空）、本机发的 v2 发现通知（announced）与收到（别人署的、受众含本机：v1 来源通道是好友表里那台机器的已互认通道；
  // v2 的签名机器须是本机连到签发人根身份的个人证书通道那一头，按（签发人根身份, 授权号）只列一次）。`truncated` 说有一边没读全。
  // 读不出本机机器钥匙时本机署的授出与通知查不了：按没读全（truncated）报，不当成确实没有（页面据此不清网关的通知跟踪、不判发现同步待补）。
  async function list() {
    const { author, machine, friends } = await me();
    const unread = { records: [], truncated: true };
    const [own, ownNotices, theirs, theirNotices] = await Promise.all([
      machine ? pages({ kind: KIND_SESSION_READ, author: machine, includeAudience: true }) : unread,
      machine ? pages({ kind: KIND_SESSION_READ_NOTICE, author: machine, includeAudience: true }) : unread,
      pages({ kind: KIND_SESSION_READ, includeAudience: true }),
      pages({ kind: KIND_SESSION_READ_NOTICE, includeAudience: true }),
    ]);
    const mine = record => record?.local === true && record.author === machine && Array.isArray(record.audience) && record.audience.length > 0;
    const toMe = record => record?.local !== true && Array.isArray(record?.audience) && record.audience.length === 1 && record.audience[0] === author;
    const granted = own.records.filter(record => mine(record) && record.body?.v !== 2).map(record => ({ id: record.id, to: record.audience[0], target: record.body?.target ?? null, state: 'active' }));
    const announced = ownNotices.records.filter(record => mine(record) && noticeOk(record))
      .map(record => ({ grantId: record.id, holder: record.body.holder, to: record.audience[0], target: record.body.target }));
    const legacy = theirs.records.flatMap(record => {
      if (!toMe(record) || record.body?.v === 2 || !targetOk(record.body?.target) || record.body.target.operation !== 'read') return [];
      const channel = friends.find(friend => statusOf(friend) === 'bound' && friend.machine === record.author);
      return channel ? [{ id: record.id, from: record.author, target: record.body.target, channel: { node: channel.node, peerNode: channel.peerNode ?? null } }] : [];
    });
    const seen = new Set();
    const notices = theirNotices.records.flatMap(record => {
      if (!toMe(record) || !noticeOk(record)) return [];
      const { issuerRoot } = record.body, key = `${issuerRoot}\u0000${record.id}`;
      const channel = rootChannels(friends, issuerRoot).find(friend => friend.machine === record.author);
      if (!channel || seen.has(key)) return [];
      seen.add(key);
      return [{ v: 2, id: record.id, from: issuerRoot, holder: record.body.holder, target: record.body.target, channel: { node: channel.node, peerNode: channel.peerNode ?? null } }];
    });
    return { granted, announced, received: [...legacy, ...notices], truncated: [own, ownNotices, theirs, theirNotices].some(read => read.truncated),
      ...(dir ? { idempotentRequests: true } : {}) };
  }

  // v2 发现通知：本机（网关 B）把持有机 A 上已生效的授权 `grantId` 告诉好友 `friend`（根身份）。签发人根身份是本机的作者，要本机绑着个人证书；
  // 同一授权号再发是同一条（补发）。签不了（读不出机器钥匙）或没有个人证书当场失败，什么也不发。
  async function announce({ grantId, holder, friend, target } = {}) {
    if (!textOk(grantId) || !textOk(holder) || !isAuthor(friend) || !targetOk(target))
      throw invalid(`需要授权号、持有机、好友的根身份与会话（kind 只许 ${SESSION_TARGET_KINDS.join('、')}）`);
    const accord = await coda.get(ACCORD), issuerRoot = accord?.spec?.author;
    if (!isPlain(accord?.status?.certificate) || !isAuthor(issuerRoot))
      throw coda.error('invalid_state', '这台电脑没有个人证书，发不了跨机会话的发现通知', { effects: 'none' });
    const title = typeof target.title === 'string' && target.title ? target.title : target.id;
    await signSessionRead({ kind: KIND_SESSION_READ_NOTICE, id: grantId, body: { v: 2, grantId, holder, issuerRoot, target: { kind: target.kind, id: target.id, operation: 'read', title } },
      audience: [friend], expectAuthor: machineOf(accord) });
    return { grantId, state: 'announced' };
  }
  // 撤回本机发的那条 v2 发现通知（保留原内容、受众为空）；查过本机机器钥匙署的、没有或已撤的给 absent，读不出机器钥匙报 invalid_state。
  async function unannounce({ grantId } = {}) {
    if (!textOk(grantId)) throw invalid('需要授权号');
    const { machine } = await me();
    if (!machine) throw coda.error('invalid_state', '读不出本机的机器钥匙，查不了这条发现通知，没有撤回', { effects: 'none' });
    const { records } = await pages({ kind: KIND_SESSION_READ_NOTICE, author: machine, id: grantId, includeAudience: true });
    const row = records.find(record => record?.local === true && record.author === machine && noticeOk(record) && record.audience?.length > 0);
    if (!row) return { grantId, state: 'absent' };
    await retractSessionRead({ kind: KIND_SESSION_READ_NOTICE, id: grantId, body: row.body, expectAuthor: machine });
    return { grantId, state: 'retracted' };
  }

  // 只供旧页面（0.45.3 及更早）：一条消息装下全部会话，超过宿主的 128 KiB 会被丢弃；现在的页面自己用 coda.list 读（view/session-adapter.mjs 的 targets）。
  async function targets() {
    const records = await Promise.all(SESSION_TARGET_KINDS.map(kind => coda.list(kind, { scope: 'local' })));
    return records.flatMap((entries, index) => entries.filter(row => row.local === true).map(row => ({
      kind: SESSION_TARGET_KINDS[index], id: row.id, title: row.spec?.title || row.status?.title || row.id, ...(dir ? { idempotentRequests: true } : {}),
    })));
  }

  function forward(request, signal) {
    if (request.method !== 'GET') throw coda.error('method_not_allowed', '共享会话只读', { effects: 'none' });
    const url = new URL(request.url);
    if (!/^\/(?:status|messages|history(?:\/process\/[^/]+)?|items\/[^/]+|media\/[^/]+\/\d+(?:\/preview)?)$/.test(url.pathname))
      throw coda.error('not_found', '没有这个会话读取入口', { effects: 'none' });
    const headers = Object.fromEntries(['range', 'if-range'].map(name => [name, request.headers.get(name)]).filter(([, value]) => value !== null));
    for (const selector of ['share', 'author', 'channel', 'scope', ...V2_PARAMS]) url.searchParams.delete(selector);
    return extra => ({ suffix: url.pathname, search: '?' + new URLSearchParams([...url.searchParams, ...Object.entries(extra)]), signal, headers });
  }

  // v2 读取的定位：持有机与会话记录（kind 只许 SESSION_TARGET_KINDS 里的两种）。授权号 share 可省：放不放行由持有机按正本现查，不看它。
  function v2Of(searchParams) {
    const share = searchParams.get('share'), holder = searchParams.get('holder'), kind = searchParams.get('kind'), session = searchParams.get('session');
    if (!textOk(holder) || !targetOk({ kind, id: session }))
      throw invalid(`v2 读取需要有效的持有机与会话（kind 只许 ${SESSION_TARGET_KINDS.join('、')}）`);
    return { share, holder, kind, session };
  }
  // 持有机此刻不在（目录里没有它，或它离线）：openStream 的 not_found 是因为它，不是持有机答的。
  async function holderGone(holder) {
    try { return (await coda.get({ kind: MACHINE, id: holder }))?.status?.offline === true; } catch (error) { return error?.code === 'not_found'; }
  }

  async function incoming(request, { caller, signal }) {
    const route = forward(request, signal), { searchParams } = new URL(request.url);
    if (V2_PARAMS.some(name => searchParams.has(name))) return incomingV2(route, searchParams, caller);
    const id = searchParams.get('share');
    if (!caller?.friend || !UUID.test(id ?? ''))
      throw coda.error('forbidden', '好友共享入口需要已验证的好友与授权 ID', { effects: 'none' });
    const { machine } = await me();
    const { records } = machine ? await pages({ kind: KIND_SESSION_READ, author: machine, id, includeAudience: true }) : { records: [] };
    const row = records.find(record => record?.local === true && record.author === machine && record.id === id);
    if (!row || !legacyGrant(row)) throw coda.error('forbidden', '没有这份单机会话授权', { effects: 'none' });
    const { channel, scope } = caller.friend;
    return coda.openStream(ACCORD, 'share', route({ share: id, channel, scope }));
  }
  // 签发网关 B：只认带个人证书（rootAuthor）的好友，单跳委托打开持有机 A 上的 friend-read 流；准不准由 A 按正本定。
  async function incomingV2(route, searchParams, caller) {
    if (!caller?.friend || !isAuthor(caller.friend.rootAuthor))
      throw coda.error('forbidden', '跨机共享的会话只给经个人证书认证的好友读', { effects: 'none' });
    const { holder, kind, session } = v2Of(searchParams);
    try { return await coda.openStream({ kind, id: session }, 'friend-read', { ...route({}), delegateFriend: holder }); }
    catch (error) {
      if (UNREACHABLE.has(error?.code) || (error?.code === 'not_found' && await holderGone(holder)))
        throw coda.error('holder_offline', `持有这个会话的电脑现在连不上：${error.message}`, { effects: 'none' });
      if (error?.code === 'not_found') return Response.json({ error: { code: 'not_found', message: error.message } }, { status: 404, headers: { 'cache-control': 'no-store' } });
      throw error;
    }
  }

  async function outgoing(owner, request, { caller, signal }) {
    const route = forward(request, signal), { searchParams } = new URL(request.url);
    if (caller?.friend || caller?.plugin || (caller?.machine && caller.machine !== owner)
      || !(caller?.role === 'client' || caller?.local === true))
      throw coda.error('forbidden', '只允许本机客户端读取好友会话', { effects: 'none' });
    if (V2_PARAMS.some(name => searchParams.has(name))) return outgoingV2(route, searchParams);
    const id = searchParams.get('share'), issuer = searchParams.get('author');
    if (!UUID.test(id ?? '') || !isAuthor(issuer)) throw invalid('需要有效的授权 ID 和签发机器公钥');
    const self = await me(), friend = self.friends.find(row => row.machine === issuer && statusOf(row) === 'bound');
    if (!friend) throw coda.error('not_found', '没有这份好友会话授权', { effects: 'none' });
    const result = await pages({ kind: KIND_SESSION_READ, author: issuer, id, includeAudience: true });
    const known = result.records.find(record => record.local === false && record.author === issuer && record.id === id);
    if (known && !legacyGrant(known)) throw coda.error('forbidden', '这不是一份单机会话授权', { effects: 'none' });
    if (known && Array.isArray(known.audience) && known.audience.length === 0)
      throw coda.error('revoked', '共享已撤销', { effects: 'none' });
    if (known && (known.audience?.length !== 1 || known.audience[0] !== self.author))
      throw coda.error('forbidden', '这份会话共享不是给你的', { effects: 'none' });
    // The directory can take an entry down when its audience changes. The issuing machine is authoritative either way.
    const { suffix, ...options } = route({ share: id });
    const prefix = '/' + [friend.node, friend.scope, SHARE, 'local'].map(encodeURIComponent).join('/');
    return coda.openStream(ACCORD, 'friend', { ...options, suffix: prefix + '/streams/share' + suffix });
  }
  // 接收网关 C：依次试本机连到签发人根身份的个人证书通道（对方的网关 B1、B2…），没打通的换下一条；对方答了什么（HTTP 应答、holder_offline、revoked 等）原样带回。
  // 按（本机作者, 签发人根身份）记着上次读成的通道（节点与对方机器钥匙）：它此刻还在这些通道里（已互认、无冲突、个人证书认到签发人）就先走它，
  // 不先等更新却不通的那条失败；它没打通就忘掉，换下一条。只有 HTTP 2xx 才算读成：对方答的 404、403 等业务应答照样原样带回、不换路，但不记。
  const lastRoutes = new Map();
  async function outgoingV2(route, searchParams) {
    const { share, holder, kind, session } = v2Of(searchParams), issuer = searchParams.get('author');
    if (!isAuthor(issuer)) throw invalid('需要有效的签发人根身份');
    const self = await me(), memo = `${self.author}\u0000${issuer}`, last = lastRoutes.get(memo);
    const channels = rootChannels(self.friends, issuer);
    if (!channels.length) {
      // 是好友、只是对方的个人证书此刻过期的，不能答 forbidden：客户端据它清掉已缓存的会话。
      if (self.friends.some(friend => friend.author === issuer && friend.certified === true && hasMachineBinding(friend, isAuthor)))
        throw coda.error('gateway_unreachable', '对方的个人证书此刻过期，暂时连不上', { effects: 'none' });
      throw coda.error('forbidden', '你和对方还不是好友，打不开对方分享的会话', { effects: 'none' });
    }
    const first = channels.find(friend => friend.node === last?.node && friend.machine === last?.machine);
    const { suffix, ...options } = route({ ...(share ? { share } : {}), holder, kind, session });
    for (const friend of first ? [first, ...channels.filter(one => one !== first)] : channels) {
      const prefix = '/' + [friend.node, friend.scope, SHARE, 'local'].map(encodeURIComponent).join('/');
      try {
        const response = await coda.openStream(ACCORD, 'friend', { ...options, suffix: prefix + '/streams/share' + suffix });
        if (response.ok) lastRoutes.set(memo, { node: friend.node, machine: friend.machine });
        return response;
      } catch (error) {
        if (!UNROUTED.has(error?.code)) throw error;
        if (friend === first) lastRoutes.delete(memo);
      }
    }
    throw coda.error('gateway_unreachable', '签发人的各台网关此刻都连不上', { effects: 'none' });
  }

  // 查回写操作的请求号：不看重试窗口，纯只读（不改请求文件）。完成的直接给；还是意图的按原签发者的正本对账（见文件头）。
  // 盘上没有记录时，这次写在读盘前或读盘后在途（已受理、意图还没落盘，或读盘期间刚落完）都给 pending。
  async function lookup(input) {
    const requestId = lookupId(input), running = flights.has(requestId, OPERATIONS), record = recordIn(await readRequests(), requestId);
    if (!record) return running || flights.has(requestId, OPERATIONS) ? LOOKUP_PENDING : lookupOf(record);
    if (record.status !== 'pending') return lookupOf(record);
    if (flights.has(requestId, OPERATIONS)) return LOOKUP_PENDING;
    const outcome = await settledOutcome(record);
    return outcome ? { status: 'found', operation: record.operation, outcome } : { status: 'not-found' };
  }

  return { grant, revoke, lookup, find, list, announce, unannounce, targets, incoming, outgoing };
}
