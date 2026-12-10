// 借用对照 friends/agent-lending@1：这台和好友之间互相借用 Agent 的对照，给本机与同空间的插件（Token 消耗榜）
// 把 Coda 的借用执行记录（coda/usage@1 的 executions）对到好友与授权。执行记录本身不带对方身份：
// - lent：这台借给好友的 Agent 授权。执行记录的 authorizationId 就是授权号（execution-grant 交给 Coda 的 id）；撤销了的也留着，历史用量还要对得上；
//   经本机中转运行时转借出去的（转发借入目标的红包）标 `role: 'transit'`、`dir: 2`，带本机借入的上游目标 ID（`upstreamTarget`），
//   Token 消耗榜把它记作经手转借，不算本机的借出，同一轮的上游那段也不再算本机的借入；
// - borrowed：好友借给这台的授权。执行记录的 providerId 是出借方的运行时记录 ID（网关目录项的 runtime.id），authorizationId 是出借方的授权号；
//   见过的都记在状态目录里，从目录里消失（授权撤回）后仍保留、标 `available: false`。
// 好友一律写成根身份：按机器授出的、只认得机器钥匙的，按好友表把机器钥匙归到它的根身份，见过的归属也存下来，撤回之后照样归得上。
// 只有和好友之间的：空间里自己几台机器之间的直连借用不经好友插件授权，也不在好友网关的目录里，所以不会出现在这里。
// 出借方定的额度只在出借这台：借入的没有额度。
// 一台的对照按序列化大小分成几条记录（key `part/<n>`），每条都在目录记录的上限之内。
import { readJson, writeJson } from './json-file.mjs';
import { statusOf } from './friends.mjs';
import { agentSubject, isAuthor } from './rpc-format.mjs';

export const LENDING_RECORD_KIND = 'friends/agent-lending@1';
const AGENT = 'coda/agent@1', ACCORD = { kind: 'coda/accord@1', id: 'local' };
const FILE = 'agent-lending-borrowed.json';
export const LENDING_REFRESH_MS = 60_000;
export const PART_BYTES = 56 * 1024;   // 一条记录的 spec 上限（目录记录 64 KiB，含外壳）
const text = value => (typeof value === 'string' ? [...value].slice(0, 200).join('') : '');
export const borrowedKey = (providerId, authorizationId) => `${providerId}\0${authorizationId}`;

/** 好友表里已互认的好友：机器钥匙 → 根身份（有根身份的才有）。 */
export function rootsOf(accord) {
  const friends = Array.isArray(accord?.status?.friends) ? accord.status.friends : [];
  return Object.fromEntries(friends.filter(friend => isAuthor(friend?.machine) && isAuthor(friend.author) && statusOf(friend) === 'bound')
    .map(friend => [friend.machine, friend.author]));
}

/**
 * 出借授权的对照：`grants` 是持有方的 Agent 授权行（rpc-store 的 listAgentGrants），`agents` 是本机 Agent 记录 ID → `{ id, name }`
 * （Agent 程序 ID 与展示名），`roots` 是机器钥匙 → 根身份。纯函数。
 */
export function lentOf(grants, { agents, roots }) {
  return grants.map(row => {
    const subject = agentSubject(row), agent = agents.get(row.agent);
    return {
      authorizationId: row.id,
      friend: subject.kind === 'machine' ? roots[subject.key] ?? subject.key : subject.key,
      subject: subject.kind,
      agent: row.agent,
      agentId: agent?.id ?? '',
      title: text(row.label) || agent?.name || '',
      ...(row.quota ? { quota: row.quota } : {}),
      ...(row.revokedAt !== undefined ? { revokedAt: row.revokedAt } : {}),
      ...(row.sourceKind === 'borrowed' ? { role: 'transit', dir: 2, upstreamTarget: row.agent } : {}),
    };
  }).filter(one => typeof one.friend === 'string' && one.friend);
}

/**
 * 借入授权的全集：上次存下的 `saved`（`{ "<providerId>\0<authorizationId>" → { providerId, authorizationId, friend, agent, title, seenAt } }`）
 * 并上目录里此刻的 `current`（agent-gateway 的 borrowed()）。目录里有的标 `available: true` 并刷新展示名；没有的保留、标 `available: false`。
 * 好友按 `roots` 归到根身份。没变的项留着原来的 seenAt，文件只在对照真变了时重写。
 */
export function mergeBorrowed(saved, current, { now, roots = {} }) {
  const next = { ...saved }, live = new Set();
  for (const one of current) {
    if (typeof one?.providerId !== 'string' || typeof one.authorizationId !== 'string' || typeof one.friend !== 'string') continue;
    const key = borrowedKey(one.providerId, one.authorizationId), before = next[key];
    live.add(key);
    const entry = { providerId: one.providerId, authorizationId: one.authorizationId, friend: roots[one.friend] ?? one.friend, agent: text(one.agent), title: text(one.title) };
    next[key] = before && ['friend', 'agent', 'title'].every(field => before[field] === entry[field]) ? before : { ...entry, seenAt: now };
  }
  for (const [key, one] of Object.entries(next)) if (roots[one.friend] && !live.has(key)) next[key] = { ...one, friend: roots[one.friend] };
  return {
    saved: next,
    borrowed: Object.entries(next).sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, { seenAt: _, ...one }]) => ({ ...one, available: live.has(key) })),
  };
}

/** 两张表按序列化大小切成几条记录的 status，每条不超过 `limit` 字节；没有内容时也有一条（两张空表）。 */
export function partsOf({ lent, borrowed }, limit = PART_BYTES) {
  const parts = [], empty = () => ({ lent: [], borrowed: [] });
  let part = empty(), size = JSON.stringify(part).length;
  for (const [list, items] of [['lent', lent], ['borrowed', borrowed]]) {
    for (const item of items) {
      const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (size + bytes > limit && (part.lent.length || part.borrowed.length)) { parts.push(part); part = empty(); size = JSON.stringify(part).length; }
      part[list].push(item);
      size += bytes;
    }
  }
  parts.push(part);
  return parts;
}

/**
 * 跟着授权与网关目录写这几条记录：`grants()` 读持有方的 Agent 授权行（没有状态目录时不给，lent 为空），`borrowed()` 读网关此刻的借入授权。
 * `refresh()` 重算一次（网关目录变了时叫，另有 LENDING_REFRESH_MS 的定时兜住授予、撤销）；内容没变不重写。
 * 存下的历史读不出来（文件坏了不算：坏了从空的开始）、写失败，这一轮都不写记录，等下一轮重读，不拿空表顶掉原来的文件。
 */
export function createLendingRecord(coda, { dir, grants = null, borrowed, timers = globalThis, now = Date.now, log = message => console.error(message) }) {
  let chain = Promise.resolve(), written = null, saved = null, timer = null, stopped = false;
  const agents = new Map();
  async function load() {
    if (saved) return saved;
    const read = dir ? await readJson(dir, FILE) : null;   // 读不出（不是没有、不是坏了）就抛，这一轮作罢
    saved = read && typeof read === 'object' && !Array.isArray(read) ? read : {};
    saved.borrowed ??= {};
    saved.roots ??= {};
    return saved;
  }
  async function agentOf(id) {
    if (agents.has(id)) return;
    try {
      const spec = (await coda.get({ kind: AGENT, id }))?.spec;
      if (spec) agents.set(id, { id: text(spec.agent), name: text([spec.title, spec.agent].find(one => typeof one === 'string' && one)) });
    } catch {}
  }
  async function compute() {
    const rows = grants ? await grants() : [];
    await Promise.all([...new Set(rows.map(row => row.agent))].map(agentOf));
    let accord = null;
    try { accord = await coda.get(ACCORD); } catch {}
    const before = await load();
    const roots = { ...before.roots, ...rootsOf(accord) };
    const merged = mergeBorrowed(before.borrowed, borrowed(), { now: now(), roots });
    const next = { borrowed: merged.saved, roots };
    if (dir && JSON.stringify(next) !== JSON.stringify(before)) await writeJson(dir, FILE, next);
    saved = next;
    return partsOf({ lent: lentOf(rows, { agents, roots }), borrowed: merged.borrowed }).map((status, i) => ({ key: `part/${i}`, spec: {}, status }));
  }
  function refresh() {
    chain = chain.then(async () => {
      if (stopped) return;
      const items = await compute(), body = JSON.stringify(items);
      if (stopped || body === written) return;
      await coda.replace(LENDING_RECORD_KIND, items);
      written = body;
    }).catch(e => log(`借用对照没写进去，下一轮重试：${e?.message ?? e}`));
    return chain;
  }
  return {
    refresh,
    start() {
      const tick = () => { timer = timers.setTimeout(() => { refresh().finally(() => { if (!stopped) tick(); }); }, LENDING_REFRESH_MS); timer?.unref?.(); };
      tick();
      return refresh();
    },
    stop() { stopped = true; timers.clearTimeout(timer); timer = null; },
  };
}
