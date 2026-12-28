// 搬运记录：同一个人的几台机器之间补齐群事件。群日志每台各存一份，群友只需送达其中一台；那台把每条入账的事件原件包进一条自己签的
// Accord 记录 `friend-chat/group-carry`（id 与事件相同，body `{ v: 1, record }`），受众为空，宿主因此只在本人自己的机器之间同步它，不给任何好友。
// 收的一方解出原件，照样逐条经宿主验签、状态机验收，不因为是自己搬来的就相信。
// 空间里只有一台机器时不写；之后多了机器，再从头补写。
import { ACCORD } from './group-accord.mjs';
import { isGroupId, originalOf } from './group-events.mjs';

export const CARRY_KIND = 'friend-chat/group-carry';
const PAGE = 100, READ = 200;

/** `invalid_input`（太大等）重试也没用，跳过；其余失败抛出，由调用方稍后再来。 */
export function createCarry(coda) {
  // carried：目录里已有的搬运记录 ID；retry：交给 take 时那群失败了的，写的一侧照样当已有，读的一侧下次还交；cursors：群 → 日志里已处理到哪 `{ after, generation }`。
  // reset 换一份新的；读写各自固定开始时那份，reset 之前发起、之后才结束的不碰新的。
  const fresh = () => ({ carried: new Set(), retry: new Set(), cursors: new Map() });
  let state = fresh();
  return {
    reset() { state = fresh(); },

    /**
     * 读本人 `root` 的搬运记录，没见过的按群交给 `take(group, 原件[])`；它答各条的 status，待决的下次再交。记录新的在前，平时读到整页都见过就停；
     * 别的机器离线后补上来的可能排在后面，`full` 时读完全部；上次失败待重试的还没读到时（可能被之后写出的挤到后页），也不停。
     */
    async read(root, take, { full }) {
      const { carried, retry } = state, done = id => carried.has(id) && !retry.has(id);
      const fresh = new Map(), seen = new Set(), missing = new Set(retry);
      let cursor;
      do {
        const page = await coda.query(ACCORD, 'records', { kind: CARRY_KIND, author: root, limit: READ, ...(cursor ? { cursor } : {}) });
        const records = page?.records ?? [], met = records.length > 0 && records.every(({ id }) => done(id)) && missing.size === 0;
        for (const { id, body } of records) {
          missing.delete(id);
          const original = body?.record, group = original?.body?.group;
          if (done(id) || original === null || typeof original !== 'object' || original.id !== id || !isGroupId(group)) continue;
          if (!fresh.has(group)) fresh.set(group, []);
          fresh.get(group).push(originalOf(original));
        }
        cursor = page?.nextCursor;
        if (seen.has(cursor) || (met && !full)) break;
        seen.add(cursor);
      } while (cursor);
      // 一个群收不下（如日志隔离不成、读盘出错、入账后私密状态写不进）不耽误别的群；这个群的都不记为已处理（同轮写出也不取消），抛出第一个错，由调用方稍后重读。
      let failure = null;
      for (const [group, records] of fresh) {
        let statuses;
        try { statuses = await take(group, records); } catch (e) {
          failure ??= e;
          for (const { id } of records) retry.add(id);
          continue;
        }
        records.forEach((record, index) => {
          retry.delete(record.id);
          if (statuses[index] !== 'pending') carried.add(record.id);
        });
      }
      if (failure) throw failure;
    },

    /** 把群 `group` 日志里目录还没有的事件写成搬运记录；`exportEvents` 见 group-store.mjs。 */
    async write(root, group, exportEvents, going) {
      const { carried, cursors } = state;
      for (;;) {
        const page = await exportEvents(group, { ...cursors.get(group), limit: PAGE });
        for (const record of page.events) {
          if (carried.has(record.id)) continue;
          if (!going()) return;
          try { await coda.call(ACCORD, 'publish', { kind: CARRY_KIND, id: record.id, body: { v: 1, record }, audience: [], expectAuthor: root }); } catch (e) {
            if (e?.code !== 'invalid_input') throw e;
            console.error('[friend-chat] 有一条群事件搬不到本人的其他电脑：', e.message);
          }
          if (!going()) return;
          carried.add(record.id);
        }
        if (page.nextCursor) cursors.set(group, { after: page.nextCursor, generation: page.generation });
        if (!page.more) return;
      }
    },
  };
}
