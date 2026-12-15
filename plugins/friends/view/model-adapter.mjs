// 模型分享的薄适配层（页面只经它读写模型授权，与 session-adapter.mjs 同样的分工），返回结构即 resource-model 的 `reads[成员]`：
// - 授权正本在来源所在的持有机 A 的 coda/resource-grant@1（记录 ID 就是 A 的机器 ID，A 不必装好友插件）：资源是 model-router/source@1 的来源记录，
//   能力 `model-use`，只授给经个人证书认证的好友（rootAuthor），裸机器绑定的一律拒绝。机主在页面里直接对 A 调 issue、revoke（调用 id 就是 requestId），
//   结果待确认时按 lookup-request 查回（命中、明确查无、A 不可达照常抛错）。签发的三条路径（直接成功、原 requestId 重试、查回命中）共用一个收尾（settle）：
//   先按授权号向 A `get` 它此刻的状态，仍有效才发通知；已撤销、已过期或核对不了就不发，给回的结果带 `notice` 让表单如实写出。
// - 落盘后经一台己方在线的好友网关 B 发发现通知（models.announce，friends/model-use-notice）：没发出去不影响 A 上已生效的授权；
//   撤销确认生效后请各台在线网关尽力撤回（models.unannounce）。通知只是让好友看得见入口，准不准只看 A 上的正本。
// - 可分享的来源：用 optionalUses 读空间里的 model-router/source@1，只列启用的 Anthropic Messages 来源；没装 model-router 的空间照常运行，给可读提示。
import { selectGatewayChannel } from '../lib/view-members.mjs';
import { RESOURCE_GRANT, lookup as lookupGrant, personRoot } from './session-adapter.mjs';

export const MODEL_SOURCE = 'model-router/source@1';
const CAPABILITY = 'model-use', PAGE = 100;
export const PERSON_REQUIRED = '模型只分享给经个人证书认证的好友：TA 在这里只是单机绑定，请先让 TA 完成个人证书';
export const NO_ROUTER = '空间里没有电脑装模型管理与路由插件（model-router），没有可分享的模型来源';
export const NO_SOURCE = '空间里还没有启用的 Anthropic Messages 模型来源：先在模型管理与路由里添加并启用一条';
export const NO_GATEWAY = '没有可用的网关：请在与该好友互认的机器上安装新版 model-router';
// 网关没装带 friend-use 流的 model-router 时 models.announce 的拒绝码（lib/model-share.mjs 的 ROUTER_MISSING）。
const ROUTER_MISSING = 'model_router_missing';
const STATE_NOTICE = { revoked: '授权已签发，但它在持有机上此刻已撤销：没有发发现通知', expired: '授权已签发，但它在持有机上此刻已过期：没有发发现通知' };
const book = holder => ({ kind: RESOURCE_GRANT, id: holder });
const memberById = (members, id) => (typeof id === 'string' ? members.find(m => m.id.toLowerCase() === id.toLowerCase()) : undefined);
const refusal = (message, code) => Object.assign(new Error(message), { code, refused: true });
// 各台 models.list 的通知规整成同一种内部形状（v2 字段）：好友插件 0.38.0 的顶层 holder、source、sourceName 换成 api、target、displayName。
const noticeShape = ({ holder, source, sourceName, ...notice }) => (notice.target ? notice
  : { ...notice, api: 'anthropic-messages', target: { kind: MODEL_SOURCE, id: source, holder }, displayName: sourceName });
const listShape = reply => ({ ...reply, announced: reply.announced?.map(noticeShape), received: reply.received?.map(noticeShape) });

// 页面直调持有机的写：持有机亲自答的，明确什么也没写（effects none）是拒绝。
async function write(coda, holder, operation, input, requestId) {
  try { return await coda.call(book(holder), operation, input, { id: requestId }); }
  catch (error) { throw Object.assign(error, { refused: error?.effects === 'none', remote: true }); }
}

// 一台持有机上的模型授权（不论状态），按资源种类筛、翻页读全。
async function modelGrants(coda, holder) {
  const grants = [];
  let cursor;
  do {
    const page = await coda.query(book(holder), 'list', { resource: { kind: MODEL_SOURCE }, limit: PAGE, ...(cursor ? { cursor } : {}) });
    grants.push(...page.grants.filter(grant => grant.capability === CAPABILITY && grant.resource?.kind === MODEL_SOURCE));
    cursor = page.nextCursor;
  } while (cursor);
  return grants;
}

/** 空间里可分享的模型来源（启用的 Anthropic Messages、持有机在成员里），每条带 `memberId`；读不到或没有时 `hint` 是给人看的原因。 */
export async function targets(members, coda) {
  let entries;
  try { entries = await coda.list(MODEL_SOURCE); }
  catch (error) { return { targets: [], hint: error?.code === 'not_found' ? NO_ROUTER : `读不到模型来源：${error.message}` }; }
  const found = entries.filter(entry => entry.spec?.protocol === 'anthropic-messages' && entry.spec.enabled === true && memberById(members, entry.owner))
    .map(entry => ({ id: entry.id, name: entry.spec.name || entry.spec.id || entry.id, memberId: memberById(members, entry.owner).id }));
  return { targets: found, hint: found.length ? null : NO_SOURCE };
}

/**
 * 各台的模型授权与通知，直接作 resource-model 的 `reads`：每台在线的（含没装好友插件的持有机）读它 coda/resource-grant@1 上的模型授权
 * （`modelGrants: { grants, titles }`，`titles` 是来源记录 ID → 名称），装了好友插件的另问 models.list（`models`，发出与收到的通知）；离线的标离线。
 */
export async function list(members, ask, coda) {
  const titles = await coda.list(MODEL_SOURCE).then(entries => Object.fromEntries(entries.map(entry => [entry.id, entry.spec?.name ?? entry.id])), () => ({}));
  const pairs = await Promise.all(members.map(async member => {
    const offline = code => ({ error: Object.assign(new Error(`${member.name} 离线`), { code }) });
    const [models, modelGrantsRead] = await Promise.all([
      member.loaded === false ? undefined : member.offline ? offline('peer_offline') : ask(member, 'models.list').then(listShape, error => ({ error })),
      member.offline ? offline('holder_offline') : modelGrants(coda, member.id).then(grants => ({ grants, titles }), error => ({ error })),
    ]);
    return [member.id, { ...(models === undefined ? {} : { models }), modelGrants: modelGrantsRead }];
  }));
  return Object.fromEntries(pairs);
}

/**
 * 经己方一台在线网关发发现通知：按 selectGatewayChannel 排好的各台依次试（哪台缺新版 model-router 就试下一台），给回 `{ announcedBy }`：
 * 发出去的那台的 ID；都明确拒发或没有可用网关为 null（确实没发），有一台没收到回执为 undefined（结果未知）。
 * 试过的各台都因缺新版 model-router 拒发时另带 `notice`（NO_GATEWAY）。`grant` 是持有机给的授权。
 */
export async function announce({ members, friend, grant, name }, ask) {
  const { channel, fallbacks } = selectGatewayChannel(friend), tried = channel ? [channel, ...fallbacks] : [];
  let unknown = false, missing = 0;
  for (const one of tried) {
    const gateway = memberById(members, one.memberId);
    try {
      await ask(gateway, 'models.announce', { grantId: grant.grantId, api: 'anthropic-messages', target: { kind: MODEL_SOURCE, id: grant.resource.id, holder: grant.resource.holder },
        displayName: name || grant.resource.id, friend: grant.subject.key });
      return { announcedBy: gateway.id };
    } catch (error) {
      if (error.code === ROUTER_MISSING) missing++;
      else if (!error.refused) unknown = true;
    }
  }
  return { announcedBy: unknown ? undefined : null, ...(tried.length && missing === tried.length ? { notice: NO_GATEWAY } : {}) };
}

// 签发的收尾：按授权号向持有机核对它此刻的状态，仍有效才发通知（见文件头）。
async function settle({ member, members, friend, name, grant }, ask, coda) {
  let now;
  try { now = await coda.query(book(member.id), 'get', { grantId: grant.grantId }); }
  catch (error) { return { ...grant, announcedBy: undefined, notice: `授权已签发，但核对不了它此刻的状态（${error.message}）：没有发发现通知，可在好友详情里补发` }; }
  if (now.state !== 'active') return { ...now, announcedBy: null, notice: STATE_NOTICE[now.state] };
  return { ...now, ...await announce({ members, friend, grant: now, name }, ask) };
}

/** 授出：在持有机 `member` 的 coda/resource-grant@1 上 issue（能力 model-use），再按 settle 收尾；给回持有机此刻的授权、`announcedBy` 与可能的 `notice`。 */
export async function grant({ member, members, friend, target, requestId }, ask, coda) {
  const root = personRoot(friend);
  if (!root) throw refusal(PERSON_REQUIRED, 'invalid_input');
  const issued = await write(coda, member.id, 'issue', { resource: { kind: MODEL_SOURCE, id: target.id, holder: member.id }, subject: { kind: 'rootAuthor', key: root }, capability: CAPABILITY }, requestId);
  return settle({ member, members, friend, name: target.name, grant: issued }, ask, coda);
}

/** 撤销：只发给持有机 A，A 答已撤即生效（撤回通知在撤销确认后由页面调 retract）。 */
export const revoke = ({ member, grant: held, requestId }, coda) => write(coda, member.id, 'revoke', { grantId: held.grantId }, requestId);

/** 撤销确认生效之后：请此刻在线、装了好友插件的各台尽力撤回这份授权的通知，不等、失败也不影响 A 上的结果。 */
export function retract({ members, grant: held }, ask) {
  for (const member of members) if (member.loaded !== false && !member.offline) ask(member, 'models.unannounce', { grantId: held.grantId }).catch(() => {});
}

/**
 * 查回带 requestId 的写：只读查持有机的 lookup-request；命中给 found，查无给 not-found，持有机不可达照常抛错（仍待确认）。
 * 查的是签发（给了 `issued`：`{ members, friend, name }`）且命中了授权的，按 settle 收尾后作为结果。
 */
export async function lookup({ member, requestId, issued }, ask, coda) {
  const found = await lookupGrant({ member, requestId, v2: true }, ask, coda);
  return issued && found?.outcome ? { ...found, outcome: await settle({ member, ...issued, grant: found.outcome }, ask, coda) } : found;
}
