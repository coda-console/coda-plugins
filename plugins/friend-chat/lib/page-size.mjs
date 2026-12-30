// read 一页的 UTF-8 JSON 至多这么多字节（宿主信封上限 1 MiB），留 256 字节给页外壳。
const PAGE_BYTES = 768 * 1024, PAGE_SHELL = 256;

/** 一页里能留下几条：从新的一头（keepNewest）或旧的一头起留，放不下就停，至少一条。 */
export function fitting(views, keepNewest) {
  let total = PAGE_SHELL, kept = 0;
  for (const one of keepNewest ? views.toReversed() : views) {
    total += Buffer.byteLength(JSON.stringify(one)) + 1;
    if (kept && total > PAGE_BYTES) break;
    kept++;
  }
  return kept;
}
