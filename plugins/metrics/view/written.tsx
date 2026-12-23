// 应用保留期与按来源清理共用的：怎么说没成的原因、怎么引导核对、回执里同步没有。
import { Text, type Failure } from "coda/view";
import type { StorageRead } from "./index.page";
import type { Written } from "./protocol";

export const reason = (error: Failure) => error.message || "未提供错误详情";

/** 结果不明时让人先核对 `subject`；眼前的数据还没重读到时照实说。来源撤下后没有可核对的点数，就不给 `subject`。 */
export function checkFirst({ refreshing, error }: StorageRead, subject?: string) {
  if (refreshing) return `正在重新读取，当前显示的可能仍是旧快照。${subject ? `读取完成后请核对${subject}` : "请等待读取完成"}`;
  if (error) return `重新读取失败，当前显示的可能仍是旧快照。${subject ? `请点「刷新」后再核对${subject}` : "请点「刷新」或「核对」重试读取"}`;
  return subject ? `请先核对${subject}（已重新读取）` : "这个来源已不在列表里，无法按它的点数核对；可点「核对」重新读取（只读，不会重发）";
}

export function Synced({ previewSynced, previewError }: Written) {
  if (previewSynced === undefined) return null;
  if (previewSynced) return <Text look="note">预览与发现记录已同步。</Text>;
  return <Text look="note" tone="warn">{`历史改动已生效，但预览与发现记录尚未刷新${previewError ? `（${previewError}）` : ""}；目录预览将在后续每分钟维护中自动重试。`}</Text>;
}
