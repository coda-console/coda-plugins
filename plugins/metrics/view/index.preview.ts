// 预览用的假数据：两个有历史的来源、一个还没样本的；预览、应用与清理会真的改这里的数。
import type { OneSeries, Points, Retention, Source, Storage } from "./protocol";

const HOUR = 3_600_000, DAY = 24 * HOUR, MB = 1024 * 1024, now = Date.now();
const source = (n: number, sourceName: string, rest: Partial<Source>): Source => ({
  sourceId: `00000000-0000-4000-8000-00000000000${n}`, sourceName, objectId: `coda://machines/f3c2a7d1-2a55-4c1e-9f7e-00000000000${n}`, seriesCount: 0,
  rawPoints: 0, m1Buckets: 0, m15Buckets: 0, estimatedBytes: 0, earliestAt: null, latestAt: null, lastWriteAt: null, lastError: null, ...rest,
});
let retention: Retention = { rawRetentionHours: 2, m1RetentionHours: 48, m15RetentionDays: 30 };
let sources = [
  source(1, "Mac Studio", { seriesCount: 7, rawPoints: 12_033, m1Buckets: 48_120, m15Buckets: 20_160, estimatedBytes: 21 * MB, earliestAt: now - 30 * DAY, latestAt: now - 4000, lastWriteAt: now - 4000 }),
  source(2, "家里的路由器（OpenWrt，书房）", { seriesCount: 2, rawPoints: 1_440, m1Buckets: 5_760, m15Buckets: 2_880, estimatedBytes: 3.2 * MB, earliestAt: now - 9 * DAY, latestAt: now - 2 * HOUR, lastWriteAt: now - 2 * HOUR, lastError: "采样超时：15 秒没有应答" }),
  source(3, "NAS", {}),
];
const names = ["CPU 占用", "内存占用", "磁盘读取", "磁盘写入", "网络入站", "网络出站", "一条名字很长、用来看窄屏怎么截断的序列"];
const series = names.map((name, at): OneSeries => ({
  seriesId: `s-${at}`, name, unit: at < 2 ? "%" : "B/s", kind: at < 2 ? "gauge" : "counter", resolutions: ["raw", "1m", "15m"], earliestAt: now - 30 * DAY, latestAt: now,
}));
const PAGE = 3, NONE: Points = { rawPoints: 0, m1Buckets: 0, m15Buckets: 0 };

const size = () => {
  const usedBytes = 12 * MB + sources.reduce((sum, one) => sum + one.estimatedBytes, 0), dbBytes = 46 * MB;
  return { dbBytes, walBytes: 4 * MB, shmBytes: 32 * 1024, totalBytes: dbBytes + 4 * MB + 32 * 1024, usedBytes, reclaimableBytes: dbBytes - usedBytes };
};
const windowOf = (retentionMs: number) => ({ retentionMs, earliestAt: now - retentionMs, latestAt: now });
const storage = (): Storage => ({
  ...size(), path: "/Users/coda/.local/state/coda/data/plugins/metrics/metrics.sqlite", retention, sources,
  windows: { raw: windowOf(retention.rawRetentionHours * HOUR), m1: windowOf(retention.m1RetentionHours * HOUR), m15: windowOf(retention.m15RetentionDays * DAY) },
  budget: { maxBytes: 128 * MB, maxSeries: 500, seriesCount: 9, overBudget: false, lastError: null },
});
// 缩短多少就按比例删多少。
const cut = (points: Points, to: Retention): Points => {
  const lost = (from: number, now: number, count: number) => Math.round(count * Math.max(0, 1 - now / from));
  return {
    rawPoints: lost(retention.rawRetentionHours, to.rawRetentionHours, points.rawPoints),
    m1Buckets: lost(retention.m1RetentionHours, to.m1RetentionHours, points.m1Buckets),
    m15Buckets: lost(retention.m15RetentionDays, to.m15RetentionDays, points.m15Buckets),
  };
};
const sum = (all: Points[]) => all.reduce((a, b) => ({ rawPoints: a.rawPoints + b.rawPoints, m1Buckets: a.m1Buckets + b.m1Buckets, m15Buckets: a.m15Buckets + b.m15Buckets }), NONE);

export default {
  machines: [{ id: "m-studio", name: "Mac Studio" }],
  records: [{ kind: "metrics/series@1", id: "local", spec: { name: "观测存储", machineName: "Mac Studio" } }],
  operations: {
    "metrics/series@1": {
      storage,
      describe: (_: unknown, { sourceId, cursor = "0" }: { sourceId: string; cursor?: string }) => {
        const all = series.slice(0, sources.find((one) => one.sourceId === sourceId)?.seriesCount), next = Number(cursor) + PAGE;
        return { series: all.slice(Number(cursor), next).map((one) => ({ ...one, seriesId: `${sourceId}/${one.seriesId}` })), nextCursor: next < all.length ? String(next) : null };
      },
      "preview-retention": (_: unknown, to: Retention) => {
        const affected = sources.map((one) => ({ sourceId: one.sourceId, sourceName: one.sourceName, ...cut(one, to) }));
        const cutoffs = { raw: now - to.rawRetentionHours * HOUR, m1: now - to.m1RetentionHours * HOUR, m15: now - to.m15RetentionDays * DAY };
        return { retention: to, asOf: now, expiresAt: now + 600_000, previewToken: "preview", cutoffs, earliestKeptAt: cutoffs.m15, affected: sum(affected), sources: affected };
      },
      "apply-retention": (_: unknown, { previewToken, ...to }: Retention & { previewToken: string }) => {
        const before = size(), gone = sources.map((one) => cut(one, to));
        sources = sources.map((one, at) => ({ ...one, rawPoints: one.rawPoints - gone[at].rawPoints, m1Buckets: one.m1Buckets - gone[at].m1Buckets, m15Buckets: one.m15Buckets - gone[at].m15Buckets }));
        retention = to;
        return { retention, deleted: sum(gone), before, after: size(), previewSynced: true, previewError: null };
      },
      "purge-source": (_: unknown, { sourceId, beforeAt }: { sourceId: string; beforeAt: number }) => {
        const before = size(), one = sources.find((source) => source.sourceId === sourceId)!, part = Math.min(1, Math.max(0, (beforeAt - one.earliestAt!) / (now - one.earliestAt!)));
        const deleted = { rawPoints: part === 1 ? one.rawPoints : 0, m1Buckets: Math.round(one.m1Buckets * part), m15Buckets: Math.round(one.m15Buckets * part) };
        sources = sources.map((source) => source !== one ? source : {
          ...one, rawPoints: one.rawPoints - deleted.rawPoints, m1Buckets: one.m1Buckets - deleted.m1Buckets, m15Buckets: one.m15Buckets - deleted.m15Buckets,
          estimatedBytes: one.estimatedBytes * (1 - part), earliestAt: part === 1 ? null : Math.max(beforeAt, one.earliestAt!), latestAt: part === 1 ? null : one.latestAt,
        });
        return {
          sourceId, beforeAt, effectiveBeforeAt: beforeAt, deletedPoints: deleted.rawPoints + deleted.m1Buckets + deleted.m15Buckets,
          deleted: { ...deleted, series: 0 }, before, after: size(), previewSynced: true, previewError: null,
        };
      },
    },
  },
};
