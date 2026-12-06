// 借用对照 friends/agent-lending@1（key `local`）：这台和好友之间互相借用 Agent 的对照，给本机与同空间的插件（Token 消耗榜）
// 把 Coda 的借用执行记录（coda/usage@1 的 executions）对到好友。执行记录本身不带对方身份：
// - lent：这台借给好友的 Agent 授权。执行记录的 authorizationId 就是授权号（execution-grant 交给 Coda 的 id）；撤销了的也留着，历史用量还要对得上；
// - borrowed：好友借给这台的目标。执行记录的 providerId 是出借方的运行时记录 ID（网关目录项的 runtime.id）；
//   见过的都记在状态目录里，目标从目录里消失（授权撤回）后仍保留、标 `available: false`。
// 只有和好友之间的：空间里自己几台机器之间的直连借用不经好友插件授权，也不在好友网关的目录里，所以不会出现在这里。
// 出借方定的额度只在出借这台：借入的目标没有额度。
import { readJson, writeJson } from './json-file.mjs';
import { agentSubject } from './rpc-format.mjs';

export const LENDING_RECORD_KIND = 'friends/agent-lending@1';
const AGENT = 'coda/agent@1';
const FILE = 'agent-lending-borrowed.json';
export const LENDING_REFRESH_MS = 60_000;
const MAX_BORROWED = 500;
const text = value => (typeof value === 'string' ? [...value].slice(0, 200).join('') : '');

/**
 * 记录的 status：`grants` 是持有方的 Agent 授权行（rpc-store 的 listAgentGrants），`names` 是本机 Agent 记录 ID → 展示名，
 * `borrowed` 是合并后的借入目标（见 mergeBorrowed）。纯函数。
 */
export function lendingStatus({ grants, names, borrowed }) {
  const lent = grants.map(row => ({ row, subject: agentSubject(row) })).map(({ row, subject }) => ({
    authorizationId: row.id,
    friend: subject.key,
    subject: subject.kind,
    agent: row.agent,
    title: text(row.label) || names.get(row.agent) || '',
    ...(row.quota ? { quota: row.quota } : {}),
    ...(row.revokedAt !== undefined ? { revokedAt: row.revokedAt } : {}),
  })).filter(one => typeof one.friend === 'string' && one.friend);
  return { lent, borrowed };
}

/**
 * 借入目标的全集：上次存下的 `saved`（`{ providerId → { friend, agent, title, seenAt } }`）并上目录里此刻的 `current`
 * （agent-gateway 的 borrowed()）。目录里有的标 `available: true` 并刷新展示名；没有的保留、标 `available: false`。
 * 同一个运行时归到别的好友（不该发生）时以目录为准。超过上限时丢最早见过的不可用项。
 */
export function mergeBorrowed(saved, current, now) {
  const next = { ...saved };
  const live = new Set();
  for (const one of current) {
    if (typeof one?.providerId !== 'string' || typeof one.friend !== 'string') continue;
    live.add(one.providerId);
    const entry = { friend: one.friend, agent: text(one.agent), title: text(one.title) }, before = next[one.providerId];
    // 没变就留着原来的 seenAt：文件只在对照真变了时重写。
    next[one.providerId] = before && before.friend === entry.friend && before.agent === entry.agent && before.title === entry.title ? before : { ...entry, seenAt: now };
  }
  let entries = Object.entries(next);
  if (entries.length > MAX_BORROWED) {
    const drop = new Set(entries.filter(([id]) => !live.has(id)).sort((a, b) => a[1].seenAt - b[1].seenAt)
      .slice(0, entries.length - MAX_BORROWED).map(([id]) => id));
    entries = entries.filter(([id]) => !drop.has(id));
  }
  return {
    saved: Object.fromEntries(entries),
    borrowed: entries.map(([providerId, one]) => ({ providerId, friend: one.friend, agent: one.agent, title: one.title, available: live.has(providerId) }))
      .sort((a, b) => (a.providerId < b.providerId ? -1 : 1)),
  };
}

/**
 * 跟着授权与网关目录写这条记录：`grants()` 读持有方的 Agent 授权行（没有状态目录时不给，lent 为空），`borrowed()` 读网关此刻的借入目标。
 * `refresh()` 重算一次（网关目录变了时叫，另有 LENDING_REFRESH_MS 的定时兜住授予、撤销）；内容没变不重写，写失败等下一次。
 */
export function createLendingRecord(coda, { dir, grants = null, borrowed, timers = globalThis, now = Date.now, log = text => console.error(text) }) {
  let chain = Promise.resolve(), written = null, saved = null, timer = null, stopped = false;
  const names = new Map();
  async function load() {
    if (saved) return saved;
    // 读不出（坏了、没有）就从空的开始：它只是对照的缓存，丢了只是撤回过的目标对不上历史。
    try { saved = dir ? await readJson(dir, FILE) : null; } catch { saved = null; }
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) saved = {};
    return saved;
  }
  async function nameOf(id) {
    if (names.has(id)) return;
    try {
      const record = await coda.get({ kind: AGENT, id });
      const name = [record?.spec?.title, record?.spec?.agent].find(one => typeof one === 'string' && one);
      if (name) names.set(id, text(name));
    } catch {}
  }
  async function compute() {
    const rows = grants ? await grants() : [];
    await Promise.all([...new Set(rows.map(row => row.agent))].map(nameOf));
    const merged = mergeBorrowed(await load(), borrowed(), now());
    if (dir && JSON.stringify(merged.saved) !== JSON.stringify(saved)) await writeJson(dir, FILE, merged.saved);
    saved = merged.saved;
    return { spec: {}, status: lendingStatus({ grants: rows, names, borrowed: merged.borrowed }) };
  }
  function refresh() {
    chain = chain.then(async () => {
      if (stopped) return;
      const record = await compute(), body = JSON.stringify(record);
      if (stopped || body === written) return;
      await coda.put({ kind: LENDING_RECORD_KIND, key: 'local' }, record);
      written = body;
    }).catch(e => log(`借用对照没写进去，稍后重试：${e?.message ?? e}`));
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
