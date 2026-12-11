// 填单的共用骨架：固定在弹层底部的确认栏。指定好友与红包分享码两种模式按同一结构复述：
// 分发方式 / 对象 → 资源 → 持有机 → 权限 / 范围，红包模式再追加「份数 × 每份 = 实际总额」与有效期。没有的项写「—」，不省略。
import { fill, h } from './dom.mjs';

/** `audienceLabel`：「对象」或「分发方式」；`extra`：追加的 `[标题, 值]`。 */
export function fillConfirm(dl, { audienceLabel = '对象', audience, resource, holder, scope, extra = [] }) {
  const rows = [[audienceLabel, audience], ['资源', resource], ['持有机', holder], ['权限', scope], ...extra];
  fill(dl, ...rows.flatMap(([label, value]) => [h('dt', {}, label), h('dd', {}, value || '—')]));
}
