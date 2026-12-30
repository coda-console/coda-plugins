// 观测存储的管理页（插件设置浮窗）：只经公开协议 metrics/series@1 读写这台机器上的时序库。
import { Actions, Banner, Button, Card, Fact, Facts, Progress, Section, Text, copy, definePage, query, useAction, type PageProps } from "coda/view";
import { bytes, count, percent, when } from "./format";
import { Series, type Storage } from "./protocol";
import { RetentionForm } from "./retention";
import { Sources } from "./sources";

const read = { storage: query(Series, "storage", { filter: { scope: "local" } }) };
export type StorageRead = PageProps<typeof read>["data"]["storage"];

export default definePage({ title: "观测存储", read, Page });

function Page({ data: { storage }, machine }: PageProps<typeof read>) {
  // 两种写同时只做一个，做的时候顶部的「刷新」也按不动。
  const apply = useAction(), purge = useAction(), busy = apply.pending || purge.pending;
  const host = storage.item.spec.machineName ?? machine.name;
  return (
    <>
      <Where storage={storage} host={host} busy={busy} />
      <Usage storage={storage.value} />
      <Sources storage={storage} host={host} purge={purge} busy={busy} />
      <RetentionForm storage={storage} host={host} apply={apply} busy={busy} />
    </>
  );
}

function Where({ storage, host, busy }: { storage: StorageRead; host: string; busy: boolean }) {
  const { path, sources } = storage.value, last = Math.max(0, ...sources.map((source) => source.lastWriteAt ?? 0));
  return (
    <Section title="观测存储" aside={<Button pending={storage.refreshing} disabled={busy} onClick={storage.refresh}>刷新</Button>}>
      <Text>历史存于 {host}</Text>
      <Text look="code">{path}</Text>
      <Text look="note">{`最后写入：${last ? when(last) : "尚无写入"} · 读取于 ${when(storage.readAt)}`}</Text>
      <Actions><Button onClick={() => copy(path)}>复制路径</Button></Actions>
    </Section>
  );
}

function Usage({ storage }: { storage: Storage }) {
  const { budget, dbBytes, walBytes } = storage, used = percent(dbBytes + walBytes, budget.maxBytes);
  return (
    <Section title="磁盘占用与预算">
      {budget.overBudget && <Banner tone="bad">{`已超出容量预算（${bytes(budget.maxBytes)}）：已无更早的历史可删，新写入暂停。可调低保留期或清理来源释放空间。`}</Banner>}
      {budget.lastError && <Banner tone="bad">最近的存储错误：{budget.lastError}</Banner>}
      <Card>
        <Text look="figure">{bytes(storage.totalBytes)}</Text>
        <Text look="note">三个文件合计（主库 + WAL + SHM）</Text>
        <Text>{`容量预算 ${used}%：主库 + WAL ${bytes(dbBytes + walBytes)} / ${bytes(budget.maxBytes)}（SHM 不计入预算）`}</Text>
        <Progress label="容量预算占用" value={used} tone={budget.overBudget ? "bad" : undefined} />
        <Facts>
          <Fact name="主库">{bytes(dbBytes)}</Fact>
          <Fact name="WAL">{bytes(walBytes)}</Fact>
          <Fact name="SHM">{bytes(storage.shmBytes)}</Fact>
          <Fact name="已用页">{bytes(storage.usedBytes)}</Fact>
          <Fact name="可复用空闲">{bytes(storage.reclaimableBytes)}</Fact>
          <Fact name="序列数">{`${count(budget.seriesCount)} / ${count(budget.maxSeries)}`}</Fact>
        </Facts>
        <Text look="note">可复用空闲是 SQLite 已释放、会被新数据复用的页，不一定立刻缩小文件。</Text>
      </Card>
    </Section>
  );
}
