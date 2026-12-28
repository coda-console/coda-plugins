// 附件存储（attachments.mjs，单聊与群聊共用）的维护：撤回了的附件（reclaim）每次入账后、启动时、取件结束时和对外给之前，都从投影现推该收回哪些
// 再落到附件存储上，一个接一个；没有另记的清单，断在哪一步都能重来，没收回成的记下、下次对齐再来。另管退群后收回刚结束那几期任期的群附件供应、
// 没发成的一批撤回它新加的登记。登记、读取、隧道与摘要校验仍走群引擎（group-engine.mjs）原来的入口。
import { ACCORD, accordView } from './group-accord.mjs';
import { isGroupId } from './group-events.mjs';

/**
 * `attachments`：附件存储；`cut(context, sha256)`：断开正在传的那一份（group-tunnel.mjs 的 cutFile）；`ledger()` 当前群账本；`owner()` 本人个人根；
 * `directStore(owner)` 单聊投影；`stopped()` 引擎已停止；`track(task)` 登记后台任务；`retryLater()` 稍后再对齐（对齐开头调 retry）。
 */
export function createAttachmentMaintenance(coda, { attachments, cut, ledger, owner, directStore, stopped, track, retryLater }) {
  // readIn：账本读完并入库过的单聊；unclaimed：没收回成的对话 → 个人身份，下次对齐再来；reclaiming：收回一个接一个。
  const readIn = new Set(), unclaimed = new Map();
  let reclaiming = Promise.resolve();
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });

  // 把对话 `context` 里已生效的撤回落到附件存储上，一个接一个。单聊的账本还没读完并入库时只断流、不删：
  // 上次重新发出、还没入库的那条也许正用着它；给此刻还不能供应的摘要，别的照常。
  function reclaim(context, who) {
    const from = isGroupId(context) ? ledger() : directStore(who);
    const run = reclaiming.then(async () => {
      await attachments.settle(context);
      const gone = await from?.withdrawn(context) ?? [];
      if (!gone.length) return [];
      const cutOne = sha256 => cut(context, sha256);
      if (!isGroupId(context) && !readIn.has(context)) {
        const undone = gone.filter(({ roles }) => roles.includes('sent')).map(({ sha256 }) => sha256);
        undone.forEach(cutOne);
        return undone;
      }
      await attachments.withdraw(context, gone, cutOne);
      return [];
    });
    reclaiming = run.catch(() => {});
    return run;
  }
  function reclaimSoon(context, who = owner()) {
    if (stopped()) return;
    track(reclaim(context, who).catch(e => {
      console.error('[friend-chat] 撤回的附件没收回成，稍后再来：', e?.message ?? e);
      unclaimed.set(context, who);
      retryLater();
    }));
  }

  return {
    /** 在后台收回对话 `context`（个人身份 `who`，默认本人此刻的）里撤回了的附件；没收回成的下次对齐再来。 */
    reclaimSoon,
    /** 对外给 `context` 里的 `sha256` 之前先收回撤回了的；这份还收不回就抛出（group-tunnel.mjs 的 reclaim）。 */
    async beforeGive(context, sha256) {
      const undone = await reclaim(context, isGroupId(context) ? owner() : accordView(await coda.get(ACCORD)).selfRoot);
      if (undone.includes(sha256)) throw fail('invalid_state', '单聊记录还没补齐');
    },
    /** 对齐开头：把上次没收回成的再来一遍。 */
    retry() {
      for (const [context, who] of unclaimed) { unclaimed.delete(context); reclaimSoon(context, who); }
    },
    /** 单聊 `conv` 的账本读完并入库了，`fresh` 是这轮有新入库；这次运行头一回也要收回：上次可能停在没删完文件，或刚才还不能删。 */
    directRead(conv, who, fresh) {
      if (readIn.has(conv) && !fresh) return;
      readIn.add(conv);
      reclaimSoon(conv, who);
    },
    /** 对话 `context` 里的这一批没发成：撤回它新加的登记，见 attachments.mjs 的 release；发的途中没收回的随后收回。 */
    release: (batch, context) => attachments.release(batch).finally(() => reclaimSoon(context)),
    /**
     * 本人退了群 `group`：只收回刚结束的各期 `closed` 的附件供应（同机另一个人身份在同群的不动），正文留着。
     * 每期都交给退群收尾的 `attempt(run)`，失败由它记下、接着收下一期。
     */
    async revokeTerms(group, closed, attempt) {
      for (const termHash of closed) await attempt(() => attachments.revokeGroup(group, termHash));
    },
  };
}
