// 由 scripts/build-views.mjs 从 index.page.tsx 生成，不要手改。

// plugins/metrics/view/index.page.tsx
import { Actions as Actions3, Banner as Banner4, Button as Button4, Card as Card3, Fact as Fact2, Facts as Facts2, Progress, Section as Section3, Text as Text5, copy, definePage, query, useAction } from "coda-view://lib/v1/view.js";

// plugins/metrics/view/format.ts
var HOUR = 36e5;
var DAY = 24 * HOUR;
var pad = (n) => String(n).padStart(2, "0");
function bytes(n) {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n / 1024, i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[i]}`;
}
var change = (before, after) => `${bytes(before)} → ${bytes(after)}`;
var count = (n) => n.toLocaleString("en-US");
var percent = (used, max) => Math.min(100, Math.round(used / max * 100));
function when(at) {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function stamp(at) {
  const offset = -new Date(at).getTimezoneOffset(), minutes = Math.abs(offset);
  return `${when(at)} UTC${offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}
var range = ({ earliestAt, latestAt }, write = when) => earliestAt === null || latestAt === null ? "暂无数据" : `${write(earliestAt)} – ${write(latestAt)}`;
function span(ms) {
  if (ms >= DAY) return `${+(ms / DAY).toFixed(1)} 天`;
  if (ms >= HOUR) return `${+(ms / HOUR).toFixed(1)} 小时`;
  return `${Math.max(1, Math.round(ms / 6e4))} 分钟`;
}
var hours = (n) => n >= 48 && n % 24 === 0 ? `${n / 24} 天` : `${n} 小时`;
var total = ({ rawPoints, m1Buckets, m15Buckets }) => rawPoints + m1Buckets + m15Buckets;
var perTier = ({ rawPoints, m1Buckets, m15Buckets }) => `原始 ${count(rawPoints)} · 1 分钟 ${count(m1Buckets)} · 15 分钟 ${count(m15Buckets)}`;

// plugins/metrics/view/protocol.ts
import { kind } from "coda-view://lib/v1/view.js";
var Series = kind("metrics/series@1");

// plugins/metrics/view/retention.tsx
import { useState } from "coda-view://lib/v1/react.js";
import { Actions, Answer, Banner, Button, Card, InputRow, Section, Text as Text2, call, useQuery } from "coda-view://lib/v1/view.js";

// plugins/metrics/view/tell.ts
var coda = () => window.coda;
var beside = () => coda().context?.session;
function tell(session, text, key) {
  if (session) coda().call({ kind: "coda/thread@1", id: session }, "tell", { text, ...key && { key } }).catch(() => {
  });
}

// plugins/metrics/view/written.tsx
import { Text } from "coda-view://lib/v1/view.js";
import { jsx } from "coda-view://lib/v1/react-jsx-runtime.js";
var reason = (error) => error.message || "未提供错误详情";
function checkFirst({ refreshing, error }, subject) {
  if (refreshing) return `正在重新读取，当前显示的可能仍是旧快照。${subject ? `读取完成后请核对${subject}` : "请等待读取完成"}`;
  if (error) return `重新读取失败，当前显示的可能仍是旧快照。${subject ? `请点「刷新」后再核对${subject}` : "请点「刷新」或「核对」重试读取"}`;
  return subject ? `请先核对${subject}（已重新读取）` : "这个来源已不在列表里，无法按它的点数核对；可点「核对」重新读取（只读，不会重发）";
}
function Synced({ previewSynced, previewError }) {
  if (previewSynced === void 0) return null;
  if (previewSynced) return /* @__PURE__ */ jsx(Text, { look: "note", children: "预览与发现记录已同步。" });
  return /* @__PURE__ */ jsx(Text, { look: "note", tone: "warn", children: `历史改动已生效，但预览与发现记录尚未刷新${previewError ? `（${previewError}）` : ""}；目录预览将在后续每分钟维护中自动重试。` });
}

// plugins/metrics/view/retention.tsx
import { jsx as jsx2, jsxs } from "coda-view://lib/v1/react-jsx-runtime.js";
var TIERS = [
  { key: "raw", field: "rawRetentionHours", name: "原始点", unit: "小时" },
  { key: "m1", field: "m1RetentionHours", name: "1 分钟桶", unit: "小时" },
  { key: "m15", field: "m15RetentionDays", name: "15 分钟桶", unit: "天" }
];
var kept = (retention, { field, unit }) => unit === "天" ? `${retention[field]} 天` : hours(retention[field]);
var eachField = (of) => Object.fromEntries(TIERS.map(({ field }) => [field, of(field)]));
function RetentionForm({ storage, host, apply, busy }) {
  const [known, setKnown] = useState({ from: storage.value, saved: storage.value.retention });
  if (known.from !== storage.value) setKnown({ from: storage.value, saved: storage.value.retention });
  const { saved } = known, unread = saved !== storage.value.retention;
  const [edits, setEdits] = useState();
  const draft = edits ?? eachField((field) => String(saved[field])), wanted = eachField((field) => Number(draft[field]));
  const valid = TIERS.every(({ field }) => Number.isInteger(wanted[field]) && wanted[field] >= 1);
  const [asked, setAsked] = useState(), previewing = asked === JSON.stringify(wanted);
  if (asked && !previewing) setAsked(void 0);
  const preview = useQuery(storage.item, "preview-retention", previewing ? wanted : null);
  const [applied, setApplied] = useState();
  const reset = () => {
    setAsked(void 0);
    setApplied(void 0);
    apply.clear();
  };
  const edit = (field, value) => {
    reset();
    setEdits({ ...draft, [field]: value });
  };
  const cancel = () => {
    reset();
    setEdits(void 0);
  };
  const ask = () => {
    reset();
    setAsked(JSON.stringify(wanted));
    void preview.refresh();
  };
  const submit = async ({ previewToken }) => {
    const session = beside();
    const outcome = await apply.run(() => call(storage.item, "apply-retention", { ...wanted, previewToken }));
    if (!outcome) return;
    const { value, error } = outcome;
    if (value) {
      tell(session, `用户把「${host}」观测存储的保留期改成：${TIERS.map((tier) => `${tier.name} ${kept(value.retention, tier)}`).join("、")}。`, "retention");
      setApplied(value);
      setKnown(({ from }) => ({ from, saved: value.retention }));
      setEdits((now) => now === edits ? void 0 : now);
    }
    if (!error || error.unknown || error.code === "preview_required") setAsked(void 0);
    void storage.refresh();
  };
  return /* @__PURE__ */ jsxs(Section, { title: "保留期", children: [
    /* @__PURE__ */ jsx2(Text2, { look: "note", children: "先点「预览影响」看会删多少（预览不改任何数据），再「确认应用」；确认后保留期会持久保存，重启仍生效。「取消」还原成这台机器上已存的保留期。" }),
    unread && /* @__PURE__ */ jsx2(Banner, { tone: "warn", children: "各档「当前」已按应用回执更新；实际可查窗口与上方占用仍是应用前读到的，尚未刷新。" }),
    /* @__PURE__ */ jsxs(Card, { children: [
      TIERS.map((tier) => {
        const { key, field, name, unit } = tier, window2 = storage.value.windows[key];
        return /* @__PURE__ */ jsx2(
          InputRow,
          {
            title: name,
            unit,
            type: "number",
            inputMode: "numeric",
            min: 1,
            value: draft[field],
            onValueChange: (value) => edit(field, value),
            note: `当前 ${kept(saved, tier)} · 实际可查 ${range(window2)}（保留期 ${span(window2.retentionMs)}${unread ? "；应用前读取，尚未刷新" : ""}）`
          },
          key
        );
      }),
      !valid && /* @__PURE__ */ jsx2(Text2, { tone: "bad", children: "保留期须填正整数" }),
      /* @__PURE__ */ jsx2(Actions, { children: /* @__PURE__ */ jsx2(Button, { pending: preview.refreshing, disabled: busy || !valid, onClick: ask, children: "预览影响" }) }),
      apply.error && /* @__PURE__ */ jsx2(ApplyProblem, { error: apply.error, storage }),
      /* @__PURE__ */ jsx2(Answer, { of: preview, children: (value) => /* @__PURE__ */ jsx2(PreviewReport, { preview: value }) }),
      applied && /* @__PURE__ */ jsx2(AppliedReport, { applied }),
      /* @__PURE__ */ jsxs(Actions, { end: true, children: [
        /* @__PURE__ */ jsx2(Button, { disabled: apply.pending || !(edits || previewing || applied || apply.error), onClick: cancel, children: "取消" }),
        /* @__PURE__ */ jsx2(Button, { look: "primary", pending: apply.pending, disabled: busy || !preview.value || preview.refreshing || !!preview.error, onClick: () => submit(preview.value), children: "确认应用" })
      ] })
    ] })
  ] });
}
function ApplyProblem({ error, storage }) {
  if (error.unknown) return /* @__PURE__ */ jsx2(Banner, { tone: "warn", children: `应用结果不明（${reason(error)}）：可能已生效，也可能没有。${checkFirst(storage, "上方各档的「当前」保留期与实际可查窗口")}，再决定是否重新预览。页面不会自动重发。` });
  if (error.code === "preview_required") return /* @__PURE__ */ jsx2(Banner, { tone: "bad", children: `预览已失效，请重新点「预览影响」后再确认（${reason(error)}）` });
  return /* @__PURE__ */ jsx2(Banner, { tone: "bad", children: `没有应用：${reason(error)}。草稿已保留，可修改后重新预览。` });
}
function PreviewReport({ preview: { affected, cutoffs, earliestKeptAt, sources } }) {
  return /* @__PURE__ */ jsxs(Banner, { children: [
    /* @__PURE__ */ jsx2(Text2, { children: total(affected) ? `预计删除 ${count(total(affected))} 行（${perTier(affected)}）` : "按这组保留期不会删除任何数据" }),
    /* @__PURE__ */ jsx2(Text2, { look: "note", children: `截断时刻：原始 ${when(cutoffs.raw)} · 1 分钟 ${when(cutoffs.m1)} · 15 分钟 ${when(cutoffs.m15)}` }),
    /* @__PURE__ */ jsxs(Text2, { look: "note", children: [
      "清理后最早保留：",
      earliestKeptAt === null ? "无留存数据" : when(earliestKeptAt)
    ] }),
    sources.filter((source) => total(source) > 0).map((source) => /* @__PURE__ */ jsx2(Text2, { look: "note", children: `${source.sourceName}：${perTier(source)}` }, source.sourceId))
  ] });
}
function AppliedReport({ applied }) {
  const { before, after, deleted } = applied;
  return /* @__PURE__ */ jsxs(Banner, { children: [
    /* @__PURE__ */ jsx2(Text2, { children: `已应用，实际删除 ${count(total(deleted))} 行（${perTier(deleted)}）` }),
    /* @__PURE__ */ jsx2(Text2, { look: "note", children: `可复用空闲：${change(before.reclaimableBytes, after.reclaimableBytes)} · 文件体积：${change(before.totalBytes, after.totalBytes)}` }),
    /* @__PURE__ */ jsx2(Synced, { ...applied })
  ] });
}

// plugins/metrics/view/sources.tsx
import { useEffect, useState as useState2 } from "coda-view://lib/v1/react.js";
import { Actions as Actions2, Answer as Answer2, Banner as Banner3, Button as Button3, Card as Card2, Collapsible, Fact, Facts, List, Row, Section as Section2, Tag, Text as Text4, call as call2, useQuery as useQuery2 } from "coda-view://lib/v1/view.js";

// plugins/metrics/view/ask.tsx
import * as library from "coda-view://lib/v1/view.js";
import { Fragment, jsx as jsx3 } from "coda-view://lib/v1/react-jsx-runtime.js";
var Askable2 = library.Askable ?? (({ children }) => /* @__PURE__ */ jsx3(Fragment, { children }));
var useSought2 = library.useSought ?? (() => void 0);

// plugins/metrics/view/purge.tsx
import { Banner as Banner2, Button as Button2, Text as Text3 } from "coda-view://lib/v1/view.js";
import { Fragment as Fragment2, jsx as jsx4, jsxs as jsxs2 } from "coda-view://lib/v1/react-jsx-runtime.js";
var DAY2 = 24 * 36e5;
var RANGES = [
  { label: "清理 7 天前", ms: 7 * DAY2 },
  { label: "清理 24 小时前", ms: DAY2 },
  { label: "清空全部历史", ms: 0, all: true }
];
function PurgeConfirm(props) {
  const { confirm: { source, all, beforeAt, unknown }, gone, host, storage, purge, busy } = props;
  return /* @__PURE__ */ jsxs2(Fragment2, { children: [
    gone && /* @__PURE__ */ jsx4(Banner2, { tone: "warn", children: `来源「${source.sourceName}」（${source.sourceId}）已不在 ${host} 的来源列表里；这不代表清理成功，也不代表被拒绝。` }),
    /* @__PURE__ */ jsxs2(Banner2, { tone: "warn", actions: /* @__PURE__ */ jsxs2(Fragment2, { children: [
      /* @__PURE__ */ jsx4(Button2, { disabled: busy, onClick: props.onCancel, children: "取消" }),
      gone && /* @__PURE__ */ jsx4(Button2, { pending: storage.refreshing, disabled: busy, onClick: storage.refresh, children: "核对" }),
      /* @__PURE__ */ jsx4(Button2, { look: "primary", danger: true, pending: purge.pending, disabled: busy, onClick: props.onSubmit, children: "确认清理" })
    ] }), children: [
      /* @__PURE__ */ jsx4(Text3, { children: `将清除 ${host} 上「${source.sourceName}」${all ? `截止 ${when(beforeAt)} 之前的全部历史` : `${when(beforeAt)} 之前的历史`}。` }),
      /* @__PURE__ */ jsx4(Text3, { look: "note", children: "截止时刻已固定，失败后重试不会多删；跨截止的整桶会保留，清除不可恢复。要换范围请先取消。" })
    ] }),
    purge.error ? /* @__PURE__ */ jsx4(PurgeProblem, { ...props }) : unknown && /* @__PURE__ */ jsx4(Banner2, { tone: "warn", children: `此前一次清理结果不明（${unknown}），可能已清掉一部分或全部，本次结果出来前仍无法确认。` })
  ] });
}
function PurgeProblem({ confirm: { beforeAt, unknown }, gone, storage, purge }) {
  const error = purge.error, why = reason(error);
  const again = `${checkFirst(storage, gone ? void 0 : "上面这个来源的点数与可查区间")}。要重试仍按同一截止时刻 ${when(beforeAt)} 发送，不会多删`;
  const leave = "点「取消」只是结束等待，不撤销可能已发生的清理。";
  if (error.unknown) return /* @__PURE__ */ jsx4(Banner2, { tone: "warn", children: `清理结果不明（${why}）：可能已清掉一部分或全部。${again}。${gone ? leave : ""}` });
  if (unknown) return /* @__PURE__ */ jsx4(Banner2, { tone: "bad", children: `没有清理：${why}。这只说明本次请求被拒绝、没有执行；此前一次清理结果不明（${unknown}），可能已清掉一部分或全部。${again}；${leave}` });
  return /* @__PURE__ */ jsx4(Banner2, { tone: "bad", children: `没有清理：${why}。截止时刻仍是 ${when(beforeAt)}，可点「确认清理」重试，或取消。` });
}
function PurgeReport({ report: { confirm: { unknown }, result, after } }) {
  const { before, deleted, deletedPoints } = result, now = after ?? result.after;
  return /* @__PURE__ */ jsxs2(Banner2, { children: [
    /* @__PURE__ */ jsx4(Text3, { children: `${unknown ? "本次" : "已"}清理 ${count(deletedPoints)} 个点（${perTier(deleted)}）` }),
    /* @__PURE__ */ jsx4(Text3, { look: "note", children: `实际生效截止 ${when(result.effectiveBeforeAt)}；序列移除 ${count(deleted.series)}` }),
    unknown && /* @__PURE__ */ jsx4(Text3, { look: "note", tone: "warn", children: `上面的点数、分档与移除序列只统计本次重试${deletedPoints ? "" : "（本次为 0 不代表从未清理：可能此前那次已经清掉）"}；此前一次清理结果不明（${unknown}），它可能已清掉一部分或全部，删除量无法确认，未计入。下面的可复用空闲与文件体积是整库数据，${after ? "比较的是本次操作前与随后刷新时的整库快照，可能包含其他变化。" : "取自本次回执里本次操作前后的整库快照。"}` }),
    /* @__PURE__ */ jsxs2(Text3, { look: "note", children: [
      "可复用空闲：",
      change(before.reclaimableBytes, now.reclaimableBytes)
    ] }),
    /* @__PURE__ */ jsxs2(Text3, { look: "note", children: [
      "文件体积：",
      change(before.totalBytes, now.totalBytes)
    ] }),
    /* @__PURE__ */ jsx4(Synced, { ...result })
  ] });
}

// plugins/metrics/view/sources.tsx
import { Fragment as Fragment3, jsx as jsx5, jsxs as jsxs3 } from "coda-view://lib/v1/react-jsx-runtime.js";
function Sources({ storage, host, purge, busy }) {
  const { sources } = storage.value;
  const [confirm, setConfirm] = useState2();
  const [reports, setReports] = useState2({});
  const sought = useSought2("source", "series");
  useSought2("source");
  const gone = (source) => !sources.some(({ sourceId }) => sourceId === source.sourceId);
  const sent = purge.pending || purge.error !== void 0;
  if (confirm && !sent && gone(confirm.source)) setConfirm(void 0);
  const choose = (source, { ms, all }) => setConfirm({ source, all, beforeAt: Date.now() - ms });
  const cancel = () => {
    purge.clear();
    setConfirm(void 0);
  };
  const submit = async (confirm2) => {
    const session = beside(), { source: { sourceId, sourceName }, beforeAt, all } = confirm2;
    const outcome = await purge.run(() => call2(storage.item, "purge-source", { sourceId, beforeAt }));
    if (!outcome) return;
    if (outcome.error) {
      if (outcome.error.unknown) setConfirm({ ...confirm2, unknown: reason(outcome.error) });
      return void storage.refresh();
    }
    tell(session, `用户清${all ? "空" : "除"}了「${host}」上观测存储来源「${sourceName}」在 ${stamp(outcome.value.effectiveBeforeAt)} 之前的${all ? "全部历史" : "历史"}。`);
    const report = { confirm: confirm2, result: outcome.value };
    setConfirm(void 0);
    setReports((all2) => ({ ...all2, [sourceId]: report }));
    const after = await storage.refresh();
    if (after) setReports((all2) => all2[sourceId] === report ? { ...all2, [sourceId]: { ...report, after } } : all2);
  };
  const panel = confirm && /* @__PURE__ */ jsx5(PurgeConfirm, { confirm, gone: gone(confirm.source), host, storage, purge, busy, onCancel: cancel, onSubmit: () => submit(confirm) });
  return /* @__PURE__ */ jsxs3(Section2, { title: "采集源", aside: /* @__PURE__ */ jsx5(Tag, { children: sources.length }), children: [
    confirm && gone(confirm.source) && /* @__PURE__ */ jsx5(Card2, { children: panel }),
    Object.values(reports).filter(({ confirm: confirm2 }) => gone(confirm2.source)).map((report) => {
      const { source, beforeAt } = report.confirm;
      return /* @__PURE__ */ jsxs3(Card2, { children: [
        /* @__PURE__ */ jsx5(Text4, { children: `${host} 上「${source.sourceName}」（${source.sourceId}）· 请求截止 ${when(beforeAt)}` }),
        /* @__PURE__ */ jsx5(PurgeReport, { report })
      ] }, source.sourceId);
    }),
    !sources.length && /* @__PURE__ */ jsx5(Text4, { look: "note", children: "尚无采集源。采集插件发布 metrics/source@1 记录后，这里会列出它们。" }),
    sources.map((source) => {
      const { sourceId } = source, report = reports[sourceId];
      return /* @__PURE__ */ jsxs3(Card2, { children: [
        /* @__PURE__ */ jsx5(Askable2, { title: source.sourceName, kind: "采集源", args: { source: sourceId }, excerpt: () => sourceExcerpt(source, host), children: /* @__PURE__ */ jsx5(SourceFacts, { source }) }),
        /* @__PURE__ */ jsx5(Catalogue, { storage, source, host, sought: sought?.args.source === sourceId ? sought : void 0 }),
        /* @__PURE__ */ jsx5(Actions2, { children: RANGES.map((range2) => /* @__PURE__ */ jsx5(Button3, { danger: true, disabled: busy || confirm !== void 0, onClick: () => choose(source, range2), children: range2.label }, range2.label)) }),
        confirm?.source.sourceId === sourceId && panel,
        report && /* @__PURE__ */ jsx5(PurgeReport, { report })
      ] }, sourceId);
    })
  ] });
}
function SourceFacts({ source }) {
  return /* @__PURE__ */ jsxs3(Fragment3, { children: [
    /* @__PURE__ */ jsx5(Row, { wrap: true, title: source.sourceName, status: total(source) === 0 && /* @__PURE__ */ jsx5(Tag, { children: "尚无样本" }) }),
    /* @__PURE__ */ jsx5(Text4, { look: "code", children: source.objectId }),
    /* @__PURE__ */ jsx5(Text4, { look: "note", children: `${count(source.seriesCount)} 条序列 · ${perTier(source)} · 估算 ${bytes(source.estimatedBytes)}` }),
    /* @__PURE__ */ jsxs3(Facts, { children: [
      /* @__PURE__ */ jsx5(Fact, { name: "可查区间", wide: true, children: range(source) }),
      /* @__PURE__ */ jsx5(Fact, { name: "最后写入", wide: true, children: source.lastWriteAt ? when(source.lastWriteAt) : "尚无写入" })
    ] }),
    source.lastError && /* @__PURE__ */ jsxs3(Banner3, { tone: "bad", children: [
      "来源错误：",
      source.lastError
    ] })
  ] });
}
var sourceExcerpt = (source, host) => [
  `采集源：${source.sourceName}`,
  `机器：${host}`,
  `对象 ID：${source.objectId}`,
  `序列数：${count(source.seriesCount)}`,
  `点数：${perTier(source)}`,
  `估算大小：${bytes(source.estimatedBytes)}`,
  `可查区间：${range(source, stamp)}`,
  `最后写入：${source.lastWriteAt ? stamp(source.lastWriteAt) : "尚无写入"}`,
  ...source.lastError ? [`来源错误：${source.lastError}`] : []
].join("\n");
function Catalogue({ sought, ...props }) {
  const [open, setOpen] = useState2(false), args = sought?.args;
  useEffect(() => {
    if (args) setOpen(true);
  }, [args]);
  return /* @__PURE__ */ jsx5(Collapsible, { title: "序列目录", open, onOpenChange: setOpen, children: /* @__PURE__ */ jsx5(SeriesPage, { ...props, seeking: sought && !sought.found ? sought.args.series : void 0 }, props.storage.readAt) });
}
function SeriesPage({ storage, source, host, seeking, cursor }) {
  const page = useQuery2(storage.item, "describe", { sourceId: source.sourceId, limit: 500, ...cursor && { cursor } });
  const [more, setMore] = useState2(false);
  useEffect(() => {
    if (seeking && page.value?.nextCursor && !page.value.series.some((one) => one.seriesId === seeking)) setMore(true);
  }, [seeking, page.value]);
  return /* @__PURE__ */ jsx5(Answer2, { of: page, children: ({ series, nextCursor }) => /* @__PURE__ */ jsxs3(Fragment3, { children: [
    /* @__PURE__ */ jsx5(List, { label: "序列", items: series.map((one) => ({ ...one, id: one.seriesId, source, host })), row: SeriesRow, empty: "这个来源还没有序列。" }),
    nextCursor && (more ? /* @__PURE__ */ jsx5(SeriesPage, { storage, source, host, seeking, cursor: nextCursor }) : /* @__PURE__ */ jsx5(Actions2, { children: /* @__PURE__ */ jsx5(Button3, { onClick: () => setMore(true), children: "加载更多" }) }))
  ] }) });
}
var precision = ({ resolutions }) => resolutions.join(" / ") || "无";
var seriesExcerpt = (item) => [
  `序列：${item.name}${item.unit && `（单位 ${item.unit}）`}`,
  `类型：${item.kind}`,
  `来源：${item.source.sourceName}`,
  `机器：${item.host}`,
  `可查窗口：${range(item, stamp)}`,
  `精度：${precision(item)}`
].join("\n");
var SeriesRow = ({ item }) => /* @__PURE__ */ jsx5(Askable2, { title: item.name, kind: "序列", args: { source: item.source.sourceId, series: item.id }, excerpt: () => seriesExcerpt(item), children: /* @__PURE__ */ jsx5(Row, { wrap: true, title: item.name, note: `可查窗口 ${range(item)} · 精度 ${precision(item)}`, status: /* @__PURE__ */ jsxs3(Fragment3, { children: [
  /* @__PURE__ */ jsx5(Tag, { children: item.kind }),
  item.unit && /* @__PURE__ */ jsx5(Tag, { children: item.unit })
] }) }) });

// plugins/metrics/view/index.page.tsx
import { Fragment as Fragment4, jsx as jsx6, jsxs as jsxs4 } from "coda-view://lib/v1/react-jsx-runtime.js";
var read = { storage: query(Series, "storage", { filter: { scope: "local" } }) };
var index_page_default = definePage({ title: "观测存储", read, Page });
function Page({ data: { storage }, machine }) {
  const apply = useAction(), purge = useAction(), busy = apply.pending || purge.pending;
  const host = storage.item.spec.machineName ?? machine.name;
  return /* @__PURE__ */ jsxs4(Fragment4, { children: [
    /* @__PURE__ */ jsx6(Where, { storage, host, busy }),
    /* @__PURE__ */ jsx6(Usage, { storage: storage.value }),
    /* @__PURE__ */ jsx6(Sources, { storage, host, purge, busy }),
    /* @__PURE__ */ jsx6(RetentionForm, { storage, host, apply, busy })
  ] });
}
function Where({ storage, host, busy }) {
  const { path, sources } = storage.value, last = Math.max(0, ...sources.map((source) => source.lastWriteAt ?? 0));
  return /* @__PURE__ */ jsxs4(Section3, { title: "观测存储", aside: /* @__PURE__ */ jsx6(Button4, { pending: storage.refreshing, disabled: busy, onClick: storage.refresh, children: "刷新" }), children: [
    /* @__PURE__ */ jsxs4(Text5, { children: [
      "历史存于 ",
      host
    ] }),
    /* @__PURE__ */ jsx6(Text5, { look: "code", children: path }),
    /* @__PURE__ */ jsx6(Text5, { look: "note", children: `最后写入：${last ? when(last) : "尚无写入"} · 读取于 ${when(storage.readAt)}` }),
    /* @__PURE__ */ jsx6(Actions3, { children: /* @__PURE__ */ jsx6(Button4, { onClick: () => copy(path), children: "复制路径" }) })
  ] });
}
function Usage({ storage }) {
  const { budget, dbBytes, walBytes } = storage, used = percent(dbBytes + walBytes, budget.maxBytes);
  return /* @__PURE__ */ jsxs4(Section3, { title: "磁盘占用与预算", children: [
    budget.overBudget && /* @__PURE__ */ jsx6(Banner4, { tone: "bad", children: `已超出容量预算（${bytes(budget.maxBytes)}）：已无更早的历史可删，新写入暂停。可调低保留期或清理来源释放空间。` }),
    budget.lastError && /* @__PURE__ */ jsxs4(Banner4, { tone: "bad", children: [
      "最近的存储错误：",
      budget.lastError
    ] }),
    /* @__PURE__ */ jsxs4(Card3, { children: [
      /* @__PURE__ */ jsx6(Text5, { look: "figure", children: bytes(storage.totalBytes) }),
      /* @__PURE__ */ jsx6(Text5, { look: "note", children: "三个文件合计（主库 + WAL + SHM）" }),
      /* @__PURE__ */ jsx6(Text5, { children: `容量预算 ${used}%：主库 + WAL ${bytes(dbBytes + walBytes)} / ${bytes(budget.maxBytes)}（SHM 不计入预算）` }),
      /* @__PURE__ */ jsx6(Progress, { label: "容量预算占用", value: used, tone: budget.overBudget ? "bad" : void 0 }),
      /* @__PURE__ */ jsxs4(Facts2, { children: [
        /* @__PURE__ */ jsx6(Fact2, { name: "主库", children: bytes(dbBytes) }),
        /* @__PURE__ */ jsx6(Fact2, { name: "WAL", children: bytes(walBytes) }),
        /* @__PURE__ */ jsx6(Fact2, { name: "SHM", children: bytes(storage.shmBytes) }),
        /* @__PURE__ */ jsx6(Fact2, { name: "已用页", children: bytes(storage.usedBytes) }),
        /* @__PURE__ */ jsx6(Fact2, { name: "可复用空闲", children: bytes(storage.reclaimableBytes) }),
        /* @__PURE__ */ jsx6(Fact2, { name: "序列数", children: `${count(budget.seriesCount)} / ${count(budget.maxSeries)}` })
      ] }),
      /* @__PURE__ */ jsx6(Text5, { look: "note", children: "可复用空闲是 SQLite 已释放、会被新数据复用的页，不一定立刻缩小文件。" })
    ] })
  ] });
}
export {
  index_page_default as default
};
