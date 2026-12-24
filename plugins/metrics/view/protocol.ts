// 这一页用到的 metrics/series@1：记录内容与各操作的输入、结果。
import { kind } from "coda/view";

export type Retention = { rawRetentionHours: number; m1RetentionHours: number; m15RetentionDays: number };
export type Points = { rawPoints: number; m1Buckets: number; m15Buckets: number };
type Range = { earliestAt: number | null; latestAt: number | null };
type Tiers<Value> = { raw: Value; m1: Value; m15: Value };
type Bytes = { dbBytes: number; walBytes: number; shmBytes: number; totalBytes: number; reclaimableBytes: number; usedBytes: number };

export type Source = Points & Range & {
  sourceId: string; sourceName: string; objectId: string; seriesCount: number; estimatedBytes: number; lastWriteAt: number | null; lastError: string | null;
};
export type Storage = Bytes & {
  path: string;
  retention: Retention;
  windows: Tiers<Range & { retentionMs: number }>;
  budget: { maxBytes: number; maxSeries: number; seriesCount: number; overBudget: boolean; lastError: string | null };
  sources: Source[];
};
export type OneSeries = Range & { seriesId: string; name: string; unit: string; kind: "gauge" | "counter" | "delta"; resolutions: string[] };
export type Preview = {
  previewToken: string; cutoffs: Tiers<number>; earliestKeptAt: number | null; affected: Points; sources: (Points & { sourceId: string; sourceName: string })[];
};
/** 两个写操作的回执共有的：操作前后的整库体积，预览与发现记录同步了没有。 */
export type Written = { before: Bytes; after: Bytes; previewSynced?: boolean; previewError?: string | null };
export type Applied = Written & { retention: Retention; deleted: Points };
export type Purged = Written & { effectiveBeforeAt: number; deletedPoints: number; deleted: Points & { series: number } };

export const Series = kind<{ machineName?: string }, {
  storage(): Storage;
  describe(input: { sourceId: string; limit: number; cursor?: string }): { series: OneSeries[]; nextCursor: string | null };
  "preview-retention"(input: Retention): Preview;
  "apply-retention"(input: Retention & { previewToken: string }): Applied;
  "purge-source"(input: { sourceId: string; beforeAt: number }): Purged;
}>("metrics/series@1");
