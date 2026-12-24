// 按来源清理的两块画面：发出前后的确认，和成功后的报告。
import { Banner, Button, Text, type Action } from "coda/view";
import { change, count, perTier, when } from "./format";
import type { StorageRead } from "./index.page";
import type { Purged, Source, Storage } from "./protocol";
import { Synced, checkFirst, reason } from "./written";

const DAY = 24 * 3_600_000;
export type Range = { label: string; ms: number; all?: boolean };
export const RANGES: Range[] = [
  { label: "清理 7 天前", ms: 7 * DAY },
  { label: "清理 24 小时前", ms: DAY },
  { label: "清空全部历史", ms: 0, all: true },
];

/** 一次清理：来源和截止时刻都定死。`unknown` 是这份确认里有过一次结果不明的原因，之后的拒绝或成功都不抹掉它。 */
export type Confirm = { source: Source; all?: boolean; beforeAt: number; unknown?: string };
/** `after` 是清理后重读到的整库；没读到就只有回执。 */
export type Report = { confirm: Confirm; result: Purged; after?: Storage };

type ConfirmProps = { confirm: Confirm; gone: boolean; host: string; storage: StorageRead; purge: Action; busy: boolean; onCancel: () => void; onSubmit: () => void };

/** `gone`：来源已不在列表里，确认画在列表外，多一个只读的「核对」。 */
export function PurgeConfirm(props: ConfirmProps) {
  const { confirm: { source, all, beforeAt, unknown }, gone, host, storage, purge, busy } = props;
  return (
    <>
      {gone && <Banner tone="warn">{`来源「${source.sourceName}」（${source.sourceId}）已不在 ${host} 的来源列表里；这不代表清理成功，也不代表被拒绝。`}</Banner>}
      <Banner tone="warn" actions={
        <>
          <Button disabled={busy} onClick={props.onCancel}>取消</Button>
          {gone && <Button pending={storage.refreshing} disabled={busy} onClick={storage.refresh}>核对</Button>}
          <Button look="primary" danger pending={purge.pending} disabled={busy} onClick={props.onSubmit}>确认清理</Button>
        </>
      }>
        <Text>{`将清除 ${host} 上「${source.sourceName}」${all ? `截止 ${when(beforeAt)} 之前的全部历史` : `${when(beforeAt)} 之前的历史`}。`}</Text>
        <Text look="note">截止时刻已固定，失败后重试不会多删；跨截止的整桶会保留，清除不可恢复。要换范围请先取消。</Text>
      </Banner>
      {purge.error ? <PurgeProblem {...props} /> : unknown && <Banner tone="warn">{`此前一次清理结果不明（${unknown}），可能已清掉一部分或全部，本次结果出来前仍无法确认。`}</Banner>}
    </>
  );
}

function PurgeProblem({ confirm: { beforeAt, unknown }, gone, storage, purge }: ConfirmProps) {
  const error = purge.error!, why = reason(error);
  const again = `${checkFirst(storage, gone ? undefined : "上面这个来源的点数与可查区间")}。要重试仍按同一截止时刻 ${when(beforeAt)} 发送，不会多删`;
  const leave = "点「取消」只是结束等待，不撤销可能已发生的清理。";
  if (error.unknown) return <Banner tone="warn">{`清理结果不明（${why}）：可能已清掉一部分或全部。${again}。${gone ? leave : ""}`}</Banner>;
  if (unknown) return <Banner tone="bad">{`没有清理：${why}。这只说明本次请求被拒绝、没有执行；此前一次清理结果不明（${unknown}），可能已清掉一部分或全部。${again}；${leave}`}</Banner>;
  return <Banner tone="bad">{`没有清理：${why}。截止时刻仍是 ${when(beforeAt)}，可点「确认清理」重试，或取消。`}</Banner>;
}

/** 点数只算这一次；可复用空闲与文件体积是整库的，重读到了就用重读的。 */
export function PurgeReport({ report: { confirm: { unknown }, result, after } }: { report: Report }) {
  const { before, deleted, deletedPoints } = result, now = after ?? result.after;
  return (
    <Banner>
      <Text>{`${unknown ? "本次" : "已"}清理 ${count(deletedPoints)} 个点（${perTier(deleted)}）`}</Text>
      <Text look="note">{`实际生效截止 ${when(result.effectiveBeforeAt)}；序列移除 ${count(deleted.series)}`}</Text>
      {unknown && <Text look="note" tone="warn">
        {`上面的点数、分档与移除序列只统计本次重试${deletedPoints ? "" : "（本次为 0 不代表从未清理：可能此前那次已经清掉）"}；此前一次清理结果不明（${unknown}），它可能已清掉一部分或全部，删除量无法确认，未计入。`
          + `下面的可复用空闲与文件体积是整库数据，${after ? "比较的是本次操作前与随后刷新时的整库快照，可能包含其他变化。" : "取自本次回执里本次操作前后的整库快照。"}`}
      </Text>}
      <Text look="note">可复用空闲：{change(before.reclaimableBytes, now.reclaimableBytes)}</Text>
      <Text look="note">文件体积：{change(before.totalBytes, now.totalBytes)}</Text>
      <Synced {...result} />
    </Banner>
  );
}
