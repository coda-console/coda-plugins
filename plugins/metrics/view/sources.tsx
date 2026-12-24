// 采集源：每个来源的点数、可查区间与序列目录，以及按来源清理。
import { useEffect, useState } from "react";
import { Actions, Answer, Banner, Button, Card, Collapsible, Fact, Facts, List, Row, Section, Tag, Text, call, useQuery, type Action } from "coda/view";
import { Askable, useSought } from "./ask";
import { bytes, count, perTier, range, total, when, zone } from "./format";
import type { StorageRead } from "./index.page";
import type { OneSeries, Source } from "./protocol";
import { PurgeConfirm, PurgeReport, RANGES, type Confirm, type Range, type Report } from "./purge";
import { reason } from "./written";

export function Sources({ storage, host, purge, busy }: { storage: StorageRead; host: string; purge: Action; busy: boolean }) {
  const { sources } = storage.value;
  const [confirm, setConfirm] = useState<Confirm>();
  const [reports, setReports] = useState<Record<string, Report>>({});
  // 点引用回来要找的序列。采集源自己一直画着，不用找；这里声明 "source"，是让一个来源都没有时页顶也能写「没找到」。
  const sought = useSought("source", "series");
  useSought("source");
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
            <Askable title={source.sourceName} kind="采集源" args={{ source: sourceId }} excerpt={() => sourceExcerpt(source, host)}>
              <SourceFacts source={source} />
            </Askable>
            <Catalogue storage={storage} source={source} host={host} sought={sought?.args.source === sourceId ? sought : undefined} />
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
      <Row wrap title={source.sourceName} status={total(source) === 0 && <Tag>尚无样本</Tag>} />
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

/** `times` 是摘录里写到的时刻：有时刻才在末尾写明时区，Agent 未必和这台设备同一个时区。 */
const excerptOf = (lines: string[], ...times: (number | null)[]) => (times.some((at) => at !== null) ? [...lines, zone()] : lines).join("\n");

const sourceExcerpt = (source: Source, host: string) => excerptOf([
  `采集源：${source.sourceName}`,
  `机器：${host}`,
  `对象 ID：${source.objectId}`,
  `序列数：${count(source.seriesCount)}`,
  `点数：${perTier(source)}`,
  `估算大小：${bytes(source.estimatedBytes)}`,
  `可查区间：${range(source)}`,
  `最后写入：${source.lastWriteAt ? when(source.lastWriteAt) : "尚无写入"}`,
  ...(source.lastError ? [`来源错误：${source.lastError}`] : []),
], source.earliestAt, source.lastWriteAt);

type CatalogueProps = { storage: StorageRead; source: Source; host: string };

type Sought = ReturnType<typeof useSought<"source" | "series">>;

/** `sought`：点引用回来要找这个来源里的一条。自己展开一次，之后开合由人定。 */
function Catalogue({ sought, ...props }: CatalogueProps & { sought: Sought }) {
  const [open, setOpen] = useState(false), args = sought?.args;
  useEffect(() => { if (args) setOpen(true); }, [args]);
  return (
    <Collapsible title="序列目录" open={open} onOpenChange={setOpen}>
      {/* 重读过存储，目录也从头读。 */}
      <SeriesPage key={props.storage.readAt} {...props} seeking={sought && !sought.found ? sought.args.series : undefined} />
    </Collapsible>
  );
}

/** 序列目录的一页；还有下一页就给「加载更多」，点了在下面接着读。`seeking` 是还没找到的那条序列，这一页没有就自己接着读。 */
function SeriesPage({ storage, source, host, seeking, cursor }: CatalogueProps & { seeking?: string; cursor?: string }) {
  const page = useQuery(storage.item, "describe", { sourceId: source.sourceId, limit: 500, ...(cursor && { cursor }) });
  const [more, setMore] = useState(false);
  useEffect(() => {
    if (seeking && page.value?.nextCursor && !page.value.series.some((one) => one.seriesId === seeking)) setMore(true);
  }, [seeking, page.value]);
  return (
    <Answer of={page}>
      {({ series, nextCursor }) => (
        <>
          <List label="序列" items={series.map((one) => ({ ...one, id: one.seriesId, source, host }))} row={SeriesRow} empty="这个来源还没有序列。" />
          {nextCursor && (more ? <SeriesPage storage={storage} source={source} host={host} seeking={seeking} cursor={nextCursor} /> : <Actions><Button onClick={() => setMore(true)}>加载更多</Button></Actions>)}
        </>
      )}
    </Answer>
  );
}

type SeriesItem = OneSeries & { id: string; source: Source; host: string };

const precision = ({ resolutions }: OneSeries) => resolutions.join(" / ") || "无";

const seriesExcerpt = (item: SeriesItem) => excerptOf([
  `序列：${item.name}${item.unit && `（单位 ${item.unit}）`}`,
  `类型：${item.kind}`,
  `来源：${item.source.sourceName}`,
  `机器：${item.host}`,
  `可查窗口：${range(item)}`,
  `精度：${precision(item)}`,
], item.earliestAt);

const SeriesRow = ({ item }: { item: SeriesItem }) => (
  <Askable title={item.name} kind="序列" args={{ source: item.source.sourceId, series: item.id }} excerpt={() => seriesExcerpt(item)}>
    <Row wrap title={item.name} note={`可查窗口 ${range(item)} · 精度 ${precision(item)}`} status={<><Tag>{item.kind}</Tag>{item.unit && <Tag>{item.unit}</Tag>}</>} />
  </Askable>
);
