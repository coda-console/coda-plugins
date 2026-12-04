// 借 Agent 两条新流测试共用的替身：测试推送的请求体，与 file-out 持有方的一个按协议认单段 Range 的文件。

/** 一条测试推送的请求体：`push` 一块、`close` 收尾。 */
export function pushedBody() {
  let controller;
  const stream = new ReadableStream({ start(c) { controller = c; } });
  return { stream, push: bytes => controller.enqueue(bytes), close: () => controller.close() };
}

// file-out 的持有方：一个 16 字节的文件。没有 Range 或认不出的回 200（Content-Length、Accept-Ranges）；
// 单段 bytes=a-b、a-、-n 与文件有交集的回 206（Content-Range、实际的 Content-Length），没有交集的回 416（Content-Range: bytes */size，空正文）。
export const FILE = new TextEncoder().encode('0123456789abcdef');
export function fileResponse(range) {
  const size = FILE.length, match = /^bytes=(\d*)-(\d*)$/.exec(range ?? '');
  if (!match || (!match[1] && !match[2])) return new Response(FILE, { status: 200, headers: { 'content-type': 'application/octet-stream', 'content-length': String(size), 'accept-ranges': 'bytes' } });
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2])), end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start >= size || start > end || (!match[1] && Number(match[2]) === 0)) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
  return new Response(FILE.slice(start, end + 1), { status: 206, headers: { 'content-type': 'application/octet-stream', 'content-length': String(end - start + 1),
    'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes' } });
}
/** 一个应答的状态与 file-out 要带回的四个头。 */
export const ranged = response => [response.status, ...['content-type', 'content-range', 'content-length', 'accept-ranges'].map(name => response.headers.get(name))];
