// 数字、时刻与区间的写法。
import type { Points } from "./protocol";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const pad = (n: number) => String(n).padStart(2, "0");

export function bytes(n: number) {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n / 1024, i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[i]}`;
}
export const change = (before: number, after: number) => `${bytes(before)} → ${bytes(after)}`;
export const count = (n: number) => n.toLocaleString("en-US");
export const percent = (used: number, max: number) => Math.min(100, Math.round((used / max) * 100));

export function when(at: number) {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
/** `when` 按设备的时区写；给别处看的文字要带上这一句。偏移按此刻算。 */
export function zone() {
  const offset = -new Date().getTimezoneOffset(), minutes = Math.abs(offset);
  return `时间按 ${Intl.DateTimeFormat().resolvedOptions().timeZone}（UTC${offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}）`;
}
export const range = ({ earliestAt, latestAt }: { earliestAt: number | null; latestAt: number | null }) =>
  earliestAt === null || latestAt === null ? "暂无数据" : `${when(earliestAt)} – ${when(latestAt)}`;
export function span(ms: number) {
  if (ms >= DAY) return `${+(ms / DAY).toFixed(1)} 天`;
  if (ms >= HOUR) return `${+(ms / HOUR).toFixed(1)} 小时`;
  return `${Math.max(1, Math.round(ms / 60_000))} 分钟`;
}
export const hours = (n: number) => (n >= 48 && n % 24 === 0 ? `${n / 24} 天` : `${n} 小时`);

export const total = ({ rawPoints, m1Buckets, m15Buckets }: Points) => rawPoints + m1Buckets + m15Buckets;
/** 三档各多少：「原始 1 · 1 分钟 2 · 15 分钟 3」。 */
export const perTier = ({ rawPoints, m1Buckets, m15Buckets }: Points) => `原始 ${count(rawPoints)} · 1 分钟 ${count(m1Buckets)} · 15 分钟 ${count(m15Buckets)}`;
