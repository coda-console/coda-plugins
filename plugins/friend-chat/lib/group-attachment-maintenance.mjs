// 附件存储（attachments.mjs）的维护：撤回了的附件（reclaim）每次入账后、启动时、取件结束时和对外给之前，都从群账本现推该收回哪些
// 再落到附件存储上，一个接一个；没有另记的清单，断在哪一步都能重来，没收回成的记下、下次对齐再来。另管退群后收回刚结束那几期任期的群附件供应、
// 没发成的一批撤回它新加的登记。登记、读取、隧道与摘要校验走 group-attachments.mjs。

/**
 * `attachments`：附件存储；`cut(group, sha256)`：断开正在传的那一份（group-tunnel.mjs 的 cutFile）；`ledger()` 当前群账本；
 * `stopped()` 引擎已停止；`track(task)` 登记后台任务；`retryLater()` 稍后再对齐（对齐开头调 retry）。
 */
export function createAttachmentMaintenance({ attachments, cut, ledger, stopped, track, retryLater }) {
  // unclaimed：没收回成的群，下次对齐再来；reclaiming：收回一个接一个。
  const unclaimed = new Set();
  let reclaiming = Promise.resolve();

  // 把群里已生效的撤回落到附件存储上，一个接一个。
  function reclaim(group) {
    const from = ledger();
    const run = reclaiming.then(async () => {
      await attachments.settle(group);
      const gone = await from?.withdrawn(group) ?? [];
      if (gone.length) await attachments.withdraw(group, gone, sha256 => cut(group, sha256));
    });
    reclaiming = run.catch(() => {});
    return run;
  }
  function reclaimSoon(group) {
    if (stopped()) return;
    track(reclaim(group).catch(e => {
      console.error('[friend-chat] 撤回的附件没收回成，稍后再来：', e?.message ?? e);
      unclaimed.add(group);
      retryLater();
    }));
  }

  return {
    /** 在后台收回群里撤回了的附件；没收回成的下次对齐再来。 */
    reclaimSoon,
    /** 对外给 `group` 里的附件之前先收回撤回了的；收不回就抛出（group-tunnel.mjs 的 reclaim）。 */
    beforeGive: reclaim,
    /** 对齐开头：把上次没收回成的再来一遍。 */
    retry() {
      for (const group of unclaimed) { unclaimed.delete(group); reclaimSoon(group); }
    },
    /** 群里的这一批没发成：撤回它新加的登记，见 attachments.mjs 的 release；发的途中没收回的随后收回。 */
    release: (batch, group) => attachments.release(batch).finally(() => reclaimSoon(group)),
    /** 本人退了群 `group`：只收回刚结束的各期 `closed` 的附件供应（同机另一个人身份在同群的不动），正文留着；收回失败不改变退群结果。 */
    async revokeTerms(group, closed) {
      for (const termHash of closed) await attachments.revokeGroup(group, termHash).catch(() => {});
    },
  };
}
