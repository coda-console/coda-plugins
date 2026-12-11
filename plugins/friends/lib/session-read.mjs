// 好友读会话的授权（保留种类 friends/session-read）：本机把一条本机持有的 coda/thread@1 或 coda/session@1 授给一位已互认的好友，许它读。
// 授权由本机机器钥匙直签（清单 reservedAccordKinds 声明它）：作者是本机机器钥匙，受众恰是那位好友的作者公钥，记录 ID 是随机 UUID，
// body 为 `{ target: { kind, id, operation: "read", title } }`。撤销是同一 ID、保留原 target、受众为空的发布（撤回）。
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
import { randomUUID } from 'node:crypto';
import { statusOf } from './friends.mjs';
import { readJson, writeJson } from './json-file.mjs';
import { LOOKUP_PENDING, createInFlight, lookupId, lookupOf, pruneRecords, recordFor, recordIn, recordOk, replayOf, requestOf, requestTable } from './request-log.mjs';
import { isAuthor, machineOf } from './rpc-format.mjs';

export const KIND_SESSION_READ = 'friends/session-read';
export const SESSION_TARGET_KINDS = Object.freeze(['coda/thread@1', 'coda/session@1']);
const ACCORD = { kind: 'coda/accord@1', id: 'local' };
export const SHARE = 'friends/session-share@1';
const REQUESTS = 'session-requests.json';
const OPERATIONS = new Set(['sessions.grant', 'sessions.revoke']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const invalid = message => Object.assign(new Error(message), { code: 'invalid_input', effects: 'none' });
const targetOk = target => Boolean(target) && typeof target === 'object' && SESSION_TARGET_KINDS.includes(target.kind)
  && typeof target.id === 'string' && target.id.length > 0 && Buffer.byteLength(target.id) <= 256;
const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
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
  async function find(id, issuer = null) {
    const machine = issuer ?? (await me()).machine;
    if (!machine) return { id, state: 'absent' };
    const { records } = await pages({ kind: KIND_SESSION_READ, author: machine, id, includeAudience: true });
    const row = records.find(record => record?.local === true && record.author === machine && record.id === id);
    if (!row) return { id, state: 'absent' };
    const target = row.body?.target ?? null;
    if (!Array.isArray(row.audience) || row.audience.length === 0) return { id, state: 'revoked', target };
    return { id, state: 'active', to: row.audience[0], target };
  }

  // 授予：`friend` 是已互认好友的作者公钥，`target` 是本机持有的会话记录的 {kind, id}。签不了（无机器钥匙）时抛出，什么也不发。
  const grant = async (input = {}) => requested('sessions.grant', input, { prepare: prepareGrant, publish: publishGrant, resume: resumeGrant,
    direct: async one => { const prepared = await prepareGrant(one); return prepared.outcome ?? publishGrant(prepared.intent); } });
  async function prepareGrant({ friend, target }) {
    if (!isAuthor(friend)) throw invalid('friend 须是好友的公钥');
    if (!targetOk(target)) throw invalid(`target 须是本机的 ${SESSION_TARGET_KINDS.join('、')} 记录（{ kind, id }）`);
    const { friends, machine } = await me();
    if (!boundAs(friends, friend)) throw invalid('这不是已互认的好友');
    const record = await localTarget(target);
    if (!record) throw invalid('目标不是本机持有的会话记录');
    const title = record.spec?.title || record.status?.title || target.id;
    if (machine) {
      const own = await pages({ kind: KIND_SESSION_READ, author: machine, includeAudience: true }, Infinity);
      const existing = own.records.find(row => row.local === true && row.author === machine && row.audience?.length === 1
        && row.audience[0] === friend && row.body?.target?.kind === target.kind && row.body.target.id === target.id);
      if (existing) return { issuer: machine, outcome: { id: existing.id, state: 'active', to: friend, target: existing.body.target } };
    }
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

  // 列表：授出（本机署的、受众非空）与收到（别人署的、受众含本机、来源通道是好友表里那台机器的已互认通道）。`truncated` 说有一边没读全。
  async function list() {
    const { author, machine, friends } = await me();
    const own = machine ? await pages({ kind: KIND_SESSION_READ, author: machine, includeAudience: true }) : { records: [], truncated: false };
    const theirs = await pages({ kind: KIND_SESSION_READ, includeAudience: true });
    const granted = own.records.filter(record => record?.local === true && record.author === machine && Array.isArray(record.audience) && record.audience.length > 0)
      .map(record => ({ id: record.id, to: record.audience[0], target: record.body?.target ?? null, state: 'active' }));
    const received = theirs.records.flatMap(record => {
      if (record?.local === true || !Array.isArray(record?.audience) || record.audience.length !== 1 || record.audience[0] !== author || !targetOk(record.body?.target) || record.body.target.operation !== 'read') return [];
      const channel = friends.find(friend => statusOf(friend) === 'bound' && friend.machine === record.author);
      return channel ? [{ id: record.id, from: record.author, target: record.body.target, channel: { node: channel.node, peerNode: channel.peerNode ?? null } }] : [];
    });
    return { granted, received, truncated: own.truncated || theirs.truncated, ...(dir ? { idempotentRequests: true } : {}) };
  }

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
    for (const selector of ['share', 'author', 'channel', 'scope']) url.searchParams.delete(selector);
    return extra => ({ suffix: url.pathname, search: '?' + new URLSearchParams([...url.searchParams, ...Object.entries(extra)]), signal, headers });
  }

  async function incoming(request, { caller, signal }) {
    const route = forward(request, signal), { searchParams } = new URL(request.url);
    const id = searchParams.get('share');
    if (!caller?.friend || !UUID.test(id ?? ''))
      throw coda.error('forbidden', '好友共享入口需要已验证的好友与授权 ID', { effects: 'none' });
    const { channel, scope } = caller.friend;
    return coda.openStream(ACCORD, 'share', route({ share: id, channel, scope }));
  }

  async function outgoing(owner, request, { caller, signal }) {
    const route = forward(request, signal), { searchParams } = new URL(request.url);
    if (caller?.friend || caller?.plugin || (caller?.machine && caller.machine !== owner)
      || !(caller?.role === 'client' || caller?.local === true))
      throw coda.error('forbidden', '只允许本机客户端读取好友会话', { effects: 'none' });
    const id = searchParams.get('share'), issuer = searchParams.get('author');
    if (!UUID.test(id ?? '') || !isAuthor(issuer)) throw invalid('需要有效的授权 ID 和签发机器公钥');
    const self = await me(), friend = self.friends.find(row => row.machine === issuer && statusOf(row) === 'bound');
    if (!friend) throw coda.error('not_found', '没有这份好友会话授权', { effects: 'none' });
    const result = await pages({ kind: KIND_SESSION_READ, author: issuer, id, includeAudience: true });
    const known = result.records.find(record => record.local === false && record.author === issuer && record.id === id);
    if (known && Array.isArray(known.audience) && known.audience.length === 0)
      throw coda.error('revoked', '共享已撤销', { effects: 'none' });
    if (known && (known.audience?.length !== 1 || known.audience[0] !== self.author))
      throw coda.error('forbidden', '这份会话共享不是给你的', { effects: 'none' });
    // The directory can take an entry down when its audience changes. The issuing machine is authoritative either way.
    const { suffix, ...options } = route({ share: id });
    const prefix = '/' + [friend.node, friend.scope, SHARE, 'local'].map(encodeURIComponent).join('/');
    return coda.openStream(ACCORD, 'friend', { ...options, suffix: prefix + '/streams/share' + suffix });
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

  return { grant, revoke, lookup, find, list, targets, incoming, outgoing };
}
