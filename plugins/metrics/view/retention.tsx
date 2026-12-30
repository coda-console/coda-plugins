// 保留期：改输入 → 预览影响（只读）→ 拿预览给的令牌确认应用。
import { useState } from "react";
import { Actions, Answer, Banner, Button, Card, InputRow, Section, Text, call, useQuery, type Action, type Failure } from "coda/view";
import { change, count, hours, perTier, range, span, total, when } from "./format";
import type { StorageRead } from "./index.page";
import type { Applied, Preview, Retention } from "./protocol";
import { beside, tell } from "./tell";
import { Synced, checkFirst, reason } from "./written";

const TIERS = [
  { key: "raw", field: "rawRetentionHours", name: "原始点", unit: "小时" },
  { key: "m1", field: "m1RetentionHours", name: "1 分钟桶", unit: "小时" },
  { key: "m15", field: "m15RetentionDays", name: "15 分钟桶", unit: "天" },
] as const;
type Draft = Record<keyof Retention, string>;
const kept = (retention: Retention, { field, unit }: (typeof TIERS)[number]) => unit === "天" ? `${retention[field]} 天` : hours(retention[field]);
const eachField = <Value,>(of: (field: keyof Retention) => Value) => Object.fromEntries(TIERS.map(({ field }) => [field, of(field)])) as Record<keyof Retention, Value>;

export function RetentionForm({ storage, host, apply, busy }: { storage: StorageRead; host: string; apply: Action; busy: boolean }) {
  // 机器上已存的保留期：读到的，或应用成功的回执里的（窗口与占用这时还是应用前读到的，标明尚未刷新）。
  const [known, setKnown] = useState({ from: storage.value, saved: storage.value.retention });
  if (known.from !== storage.value) setKnown({ from: storage.value, saved: storage.value.retention });
  const { saved } = known, unread = saved !== storage.value.retention;

  // 没动过手就没有 edits，输入框跟着已存值走。
  const [edits, setEdits] = useState<Draft>();
  const draft = edits ?? eachField((field) => String(saved[field])), wanted = eachField((field) => Number(draft[field]));
  const valid = TIERS.every(({ field }) => Number.isInteger(wanted[field]) && wanted[field] >= 1);

  // 预览只认要它那一刻的三个值：输入变了，在途的和手里的预览（连同令牌）就都作废。
  const [asked, setAsked] = useState<string>(), previewing = asked === JSON.stringify(wanted);
  if (asked && !previewing) setAsked(undefined); // 已存值变了带着输入变，再变回来也不自己恢复
  const preview = useQuery(storage.item, "preview-retention", previewing ? wanted : null);
  const [applied, setApplied] = useState<Applied>();

  const reset = () => { setAsked(undefined); setApplied(undefined); apply.clear(); };
  const edit = (field: keyof Retention, value: string) => { reset(); setEdits({ ...draft, [field]: value }); };
  const cancel = () => { reset(); setEdits(undefined); };
  const ask = () => { reset(); setAsked(JSON.stringify(wanted)); void preview.refresh(); };
  const submit = async ({ previewToken }: Preview) => {
    const session = beside();
    const outcome = await apply.run(() => call(storage.item, "apply-retention", { ...wanted, previewToken }));
    if (!outcome) return;
    const { value, error } = outcome;
    if (value) {
      tell(session, `用户把「${host}」观测存储的保留期改成：${TIERS.map((tier) => `${tier.name} ${kept(value.retention, tier)}`).join("、")}。`, "retention");
      setApplied(value);
      setKnown(({ from }) => ({ from, saved: value.retention }));
      setEdits((now) => (now === edits ? undefined : now)); // 应用期间又改过的留着
    }
    // 只有明确拒绝、令牌还有效时，这份预览才能再用。
    if (!error || error.unknown || error.code === "preview_required") setAsked(undefined);
    void storage.refresh();
  };

  return (
    <Section title="保留期">
      <Text look="note">先点「预览影响」看会删多少（预览不改任何数据），再「确认应用」；确认后保留期会持久保存，重启仍生效。「取消」还原成这台机器上已存的保留期。</Text>
      {unread && <Banner tone="warn">各档「当前」已按应用回执更新；实际可查窗口与上方占用仍是应用前读到的，尚未刷新。</Banner>}
      <Card>
        {TIERS.map((tier) => {
          const { key, field, name, unit } = tier, window = storage.value.windows[key];
          return (
            <InputRow key={key} title={name} unit={unit} type="number" inputMode="numeric" min={1} value={draft[field]} onValueChange={(value) => edit(field, value)}
              note={`当前 ${kept(saved, tier)} · 实际可查 ${range(window)}（保留期 ${span(window.retentionMs)}${unread ? "；应用前读取，尚未刷新" : ""}）`} />
          );
        })}
        {!valid && <Text tone="bad">保留期须填正整数</Text>}
        <Actions><Button pending={preview.refreshing} disabled={busy || !valid} onClick={ask}>预览影响</Button></Actions>
        {apply.error && <ApplyProblem error={apply.error} storage={storage} />}
        <Answer of={preview}>{(value) => <PreviewReport preview={value} />}</Answer>
        {applied && <AppliedReport applied={applied} />}
        <Actions end>
          <Button disabled={apply.pending || !(edits || previewing || applied || apply.error)} onClick={cancel}>取消</Button>
          <Button look="primary" pending={apply.pending} disabled={busy || !preview.value || preview.refreshing || !!preview.error} onClick={() => submit(preview.value!)}>确认应用</Button>
        </Actions>
      </Card>
    </Section>
  );
}

function ApplyProblem({ error, storage }: { error: Failure; storage: StorageRead }) {
  if (error.unknown) return <Banner tone="warn">{`应用结果不明（${reason(error)}）：可能已生效，也可能没有。${checkFirst(storage, "上方各档的「当前」保留期与实际可查窗口")}，再决定是否重新预览。页面不会自动重发。`}</Banner>;
  if (error.code === "preview_required") return <Banner tone="bad">{`预览已失效，请重新点「预览影响」后再确认（${reason(error)}）`}</Banner>;
  return <Banner tone="bad">{`没有应用：${reason(error)}。草稿已保留，可修改后重新预览。`}</Banner>;
}

function PreviewReport({ preview: { affected, cutoffs, earliestKeptAt, sources } }: { preview: Preview }) {
  return (
    <Banner>
      <Text>{total(affected) ? `预计删除 ${count(total(affected))} 行（${perTier(affected)}）` : "按这组保留期不会删除任何数据"}</Text>
      <Text look="note">{`截断时刻：原始 ${when(cutoffs.raw)} · 1 分钟 ${when(cutoffs.m1)} · 15 分钟 ${when(cutoffs.m15)}`}</Text>
      <Text look="note">清理后最早保留：{earliestKeptAt === null ? "无留存数据" : when(earliestKeptAt)}</Text>
      {sources.filter((source) => total(source) > 0).map((source) => <Text key={source.sourceId} look="note">{`${source.sourceName}：${perTier(source)}`}</Text>)}
    </Banner>
  );
}

function AppliedReport({ applied }: { applied: Applied }) {
  const { before, after, deleted } = applied;
  return (
    <Banner>
      <Text>{`已应用，实际删除 ${count(total(deleted))} 行（${perTier(deleted)}）`}</Text>
      <Text look="note">{`可复用空闲：${change(before.reclaimableBytes, after.reclaimableBytes)} · 文件体积：${change(before.totalBytes, after.totalBytes)}`}</Text>
      <Synced {...applied} />
    </Banner>
  );
}
