// 采集源：每个来源的点数、可查区间与序列目录，以及按来源清理。
import { useState } from "react";
import { Actions, Answer, Banner, Button, Card, Collapsible, Fact, Facts, List, Row, Section, Tag, Text, call, useQuery, type Action } from "coda/view";
import { bytes, count, perTier, range, total, when } from "./format";
import type { StorageRead } from "./index.page";
import type { OneSeries, Source } from "./protocol";
import { PurgeConfirm, PurgeReport, RANGES, type Confirm, type Range, type Report } from "./purge";
import { reason } from "./written";

export function Sources({ storage, host, purge, busy }: { storage: StorageRead; host: string; purge: Action; busy: boolean }) {
  const { sources } = storage.value;
  const [confirm, setConfirm] = useState<Confirm>();
  const [reports, setReports] = useState<Record<string, Report>>({});
  const gone = (source: Source) => !sources.some(({ sourceId }) => sourceId === source.sourceId);

  // 没发出过的确认，重读发现来源撤下了就撤销；发出过的（在途、被拒绝或结果不明）留到取消为止。
  const sent = purge.pending || purge.error !== undefined;
  if (confirm && !sent && gone(confirm.source)) setConfirm(undefined);

  // 截止时刻在点选范围时就定下来，之后怎么重试都是同一个请求。
  const choose = (source: Source, { ms, all }: Range) => setConfirm({ source, all, beforeAt: Date.now() - ms });
  const cancel = () => { purge.clear(); setConfirm(undefined); };
  const submit = async (confirm: Confirm) => {
    const { source: { sourceId }, beforeAt } = confirm;
    const outcome = await purge.run(() => call(storage.item, "purge-source", { sourceId, beforeAt }));
    if (!outcome) return;
    if (outcome.error) {
      if (outcome.error.unknown) setConfirm({ ...confirm, unknown: reason(outcome.error) });
      return void storage.refresh();
    }
    const report = { confirm, result: outcome.value };
    setConfirm(undefined);
    setReports((all) => ({ ...all, [sourceId]: report }));
    const after = await storage.refresh();
    if (after) setReports((all) => (all[sourceId] === report ? { ...all, [sourceId]: { ...report, after } } : all));
  };
  const panel = confirm && <PurgeConfirm confirm={confirm} gone={gone(confirm.source)} host={host} storage={storage} purge={purge} busy={busy} onCancel={cancel} onSubmit={() => submit(confirm)} />;

  return (
    <Section title="采集源" aside={<Tag>{sources.length}</Tag>}>
      {confirm && gone(confirm.source) && <Card>{panel}</Card>}
      {Object.values(reports).filter(({ confirm }) => gone(confirm.source)).map((report) => {
        const { source, beforeAt } = report.confirm;
        return (
          <Card key={source.sourceId}>
            <Text>{`${host} 上「${source.sourceName}」（${source.sourceId}）· 请求截止 ${when(beforeAt)}`}</Text>
            <PurgeReport report={report} />
          </Card>
        );
      })}
      {!sources.length && <Text look="note">尚无采集源。采集插件发布 metrics/source@1 记录后，这里会列出它们。</Text>}
      {sources.map((source) => {
        const { sourceId } = source, report = reports[sourceId];
        return (
          <Card key={sourceId}>
            <SourceFacts source={source} />
            <Collapsible title="序列目录">
              {/* 重读过存储，目录也从头读。 */}
              <SeriesPage key={storage.readAt} storage={storage} sourceId={sourceId} />
            </Collapsible>
            <Actions>
              {RANGES.map((range) => <Button key={range.label} danger disabled={busy || confirm !== undefined} onClick={() => choose(source, range)}>{range.label}</Button>)}
            </Actions>
            {confirm?.source.sourceId === sourceId && panel}
            {report && <PurgeReport report={report} />}
          </Card>
        );
      })}
    </Section>
  );
}

function SourceFacts({ source }: { source: Source }) {
  return (
    <>
      <Row title={source.sourceName} status={total(source) === 0 && <Tag>尚无样本</Tag>} />
      <Text look="code">{source.objectId}</Text>
      <Text look="note">{`${count(source.seriesCount)} 条序列 · ${perTier(source)} · 估算 ${bytes(source.estimatedBytes)}`}</Text>
      <Facts>
        <Fact name="可查区间" wide>{range(source)}</Fact>
        <Fact name="最后写入" wide>{source.lastWriteAt ? when(source.lastWriteAt) : "尚无写入"}</Fact>
      </Facts>
      {source.lastError && <Banner tone="bad">来源错误：{source.lastError}</Banner>}
    </>
  );
}

/** 序列目录的一页；还有下一页就给「加载更多」，点了在下面接着读。 */
function SeriesPage({ storage, sourceId, cursor }: { storage: StorageRead; sourceId: string; cursor?: string }) {
  const page = useQuery(storage.item, "describe", { sourceId, limit: 500, ...(cursor && { cursor }) });
  const [more, setMore] = useState(false);
  return (
    <Answer of={page}>
      {({ series, nextCursor }) => (
        <>
          <List label="序列" items={series.map((one) => ({ ...one, id: one.seriesId }))} row={SeriesRow} empty="这个来源还没有序列。" />
          {nextCursor && (more ? <SeriesPage storage={storage} sourceId={sourceId} cursor={nextCursor} /> : <Actions><Button onClick={() => setMore(true)}>加载更多</Button></Actions>)}
        </>
      )}
    </Answer>
  );
}

// 窗口与精度要看得全，不放进会截断的 `note`。
const SeriesRow = ({ item }: { item: OneSeries }) => (
  <div style={{ flex: 1, minInlineSize: 0 }}>
    <Row title={item.name} status={<><Tag>{item.kind}</Tag>{item.unit && <Tag>{item.unit}</Tag>}</>} />
    <Text look="note">{`可查窗口 ${range(item)} · 精度 ${item.resolutions.join(" / ") || "无"}`}</Text>
  </div>
);
