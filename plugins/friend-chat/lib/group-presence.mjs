// 同一个群每台机器都有一份，会话只由本人的一台在线机器发布，免得客户端里重复、提醒多次。
// 各台把自己的情况写在本机那条 friend-chat/group-sync@1 记录的 status 里（空间里互相看得到）：`{ root, publishes, groups: { [群]: since } }`，
// since 是开始发布的时刻，0 为有这个群但没在发布。选法只看这些记录与各台在不在线，各台算出同一个结果：
// - 有在线的机器正在发布：最晚开始的那台继续（换过手的不因原来那台回来又换回去），同时刻取机器 ID 小的；
// - 没有：机器 ID 最小的那台接手。关了「在这台上显示好友对话」的不参选。

/** 群 `group` 该由谁发布：`candidates` 是在线、同一个人、肯发布且有这个群的 `[{ owner, since }]`；没有给 null。 */
export function electPublisher(candidates) {
  const holding = candidates.filter(one => one.since > 0), first = (a, b) => (a.owner < b.owner ? a : b);
  if (holding.length) return holding.reduce((a, b) => (a.since !== b.since ? (a.since > b.since ? a : b) : first(a, b)));
  return candidates.length ? candidates.reduce(first) : null;
}

const MACHINE = 'coda/machine@1', RECHECK = 60_000;

/** `onChange()` 用于别台情况变化，`onRecheck()` 用于定时重算会话。 */
export function createPresence(coda, { kind, key, now, setTimer, clearTimer, onChange, onRecheck }) {
  const watchers = [];
  let entries = new Map(), offline = new Set(), written = null, holding = {}, holder = null, timer = null, stopped = false, wanted = '';
  const others = () => [...entries.values()].filter(one => !one.local);
  function recheck() {
    if (timer !== null) clearTimer(timer);
    timer = null;
    if (!stopped && others().length) { timer = setTimer(() => { timer = null; onRecheck(); recheck(); }, RECHECK); timer?.unref?.(); }
  }
  async function load() {
    const [all, machines] = await Promise.all([coda.list(kind), coda.list(MACHINE).catch(() => [])]);
    entries = new Map(all.map(one => [one.owner, one]));
    offline = new Set(machines.filter(one => one.status?.offline === true).map(one => one.owner));
    return JSON.stringify([others().map(one => [one.owner, one.status]).sort(), [...offline].sort()]);
  }
  async function changed() {
    if (stopped) return;
    try { const next = await load(); if (next === wanted) return; wanted = next; } catch { return; }
    recheck();
    onChange();
  }
  return {
    async start() {
      wanted = await load();
      // 上次运行写下的：接着发布，不因重启换手。
      ({ root: holder = null, groups: holding = {} } = [...entries.values()].find(one => one.local)?.status ?? {});
      watchers.push(await coda.watch(kind, changed), await coda.watch(MACHINE, changed));
      recheck();
    },
    /** 本机有 `groups` 这些群、`publishes` 说肯不肯发布：给该由本机发布的那些（Set），并写下本机的情况。 */
    async claim({ root, publishes, groups }) {
      await load();
      const local = [...entries.values()].find(one => one.local), mine = local?.owner ?? '';
      // 换了个人身份：原来那个人的发布不作数。
      if (holder !== root) holding = {};
      holder = root;
      if (!root && !local?.status?.root) return new Set();
      const rivals = others().filter(one => !offline.has(one.owner) && one.status?.root === root && one.status.publishes === true);
      const next = {};
      for (const group of root ? [...groups].sort() : []) {
        const candidates = rivals.filter(one => Object.hasOwn(one.status.groups ?? {}, group)).map(one => ({ owner: one.owner, since: one.status.groups[group] }));
        const since = holding[group] ?? 0;
        const winner = publishes ? electPublisher([...candidates, { owner: mine, since }]) : null;
        // 开始时刻总比见过的都晚（含离线那台写下的），它回来时不会又抢回去。
        const seen = Math.max(0, ...others().map(one => one.status?.groups?.[group] ?? 0));
        next[group] = winner?.owner === mine ? since || Math.max(now(), seen + 1) : 0;
      }
      holding = next;
      const status = root ? { root, publishes, groups: next } : { publishes: false, groups: next }, text = JSON.stringify(status);
      if (text !== written) { await coda.put({ kind, key }, { spec: {}, status }); written = text; }
      return new Set(Object.keys(next).filter(group => next[group] > 0));
    },
    async stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      for (const watcher of watchers) await watcher.dispose();
    },
  };
}
