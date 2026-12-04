// 好友读会话的授权（保留种类 friends/session-read）：本机把一条本机持有的 coda/thread@1 或 coda/session@1 授给一位已互认的好友，许它读。
// 授权由本机机器钥匙直签（清单 reservedAccordKinds 声明它）：作者是本机机器钥匙，受众恰是那位好友的作者公钥，记录 ID 是随机 UUID，
// body 为 `{ target: { kind, id, operation: "read", title } }`。撤销是同一 ID、保留原 target、受众为空的发布（撤回）。
// 签名与撤回只经网关的专用入口（signSessionRead、retractSessionRead），不进通用的待发队列；这里只做校验、查找与列表。
// 授出只看本机署的（local 且作者是本机机器钥匙、受众非空）；收到只看别人署的（非 local）、受众含本机作者、来源通道是好友表里那台机器的已互认通道。
// 边界：目标须是本机持有的（coda.get 读得到且 local）；好友须是此刻已互认、作者对得上的那一位；kind 只许 SESSION_TARGET_KINDS 里的两种。
import { randomUUID } from 'node:crypto';
import { statusOf } from './friends.mjs';
import { isAuthor, machineOf } from './rpc-format.mjs';

export const KIND_SESSION_READ = 'friends/session-read';
export const SESSION_TARGET_KINDS = Object.freeze(['coda/thread@1', 'coda/session@1']);
const ACCORD = { kind: 'coda/accord@1', id: 'local' };
export const SHARE = 'friends/session-share@1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const invalid = message => Object.assign(new Error(message), { code: 'invalid_input', effects: 'none' });
const targetOk = target => Boolean(target) && typeof target === 'object' && SESSION_TARGET_KINDS.includes(target.kind)
  && typeof target.id === 'string' && target.id.length > 0 && Buffer.byteLength(target.id) <= 256;

/**
 * `signSessionRead`、`retractSessionRead`、`pages`：网关的专用签名、撤回入口与翻页读取（见 gateway.mjs）。
 */
export function createSessionRead(coda, { signSessionRead, retractSessionRead, pages }) {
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
  // 本机此刻署的这一条（不论是否已撤）：有且受众非空是 active，受众空是已撤，没有是 absent。
  async function find(id) {
    const { machine } = await me();
    if (!machine) return { id, state: 'absent' };
    const { records } = await pages({ kind: KIND_SESSION_READ, author: machine, id, includeAudience: true });
    const row = records.find(record => record?.local === true && record.author === machine && record.id === id);
    if (!row) return { id, state: 'absent' };
    const target = row.body?.target ?? null;
    if (!Array.isArray(row.audience) || row.audience.length === 0) return { id, state: 'revoked', target };
    return { id, state: 'active', to: row.audience[0], target };
  }

  // 授予：`friend` 是已互认好友的作者公钥，`target` 是本机持有的会话记录的 {kind, id}。签不了（无机器钥匙）时抛出，什么也不发。
  async function grant({ friend, target } = {}) {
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
      if (existing) return { id: existing.id, state: 'active', to: friend, target: existing.body.target };
    }
    const id = randomUUID(), body = { target: { kind: target.kind, id: target.id, operation: 'read', title } };
    await signSessionRead({ id, body, audience: [friend] });
    return { id, state: 'active', to: friend, target: body.target };
  }

  // 撤销：同一 ID、保留原 target，受众为空。已撤或没有的不再发，给对应状态。
  async function revoke({ id } = {}) {
    if (typeof id !== 'string' || !UUID.test(id)) throw invalid('id 须是授权的 UUID');
    const row = await find(id);
    if (row.state !== 'active') return row;
    await retractSessionRead({ id, body: { target: row.target } });
    return { id, state: 'revoked', target: row.target };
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
    return { granted, received, truncated: own.truncated || theirs.truncated };
  }

  async function targets() {
    const records = await Promise.all(SESSION_TARGET_KINDS.map(kind => coda.list(kind, { scope: 'local' })));
    return records.flatMap((entries, index) => entries.filter(row => row.local === true).map(row => ({
      kind: SESSION_TARGET_KINDS[index], id: row.id, title: row.spec?.title || row.status?.title || row.id,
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

  return { grant, revoke, find, list, targets, incoming, outgoing };
}
