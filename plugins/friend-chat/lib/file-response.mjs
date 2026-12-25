// 附件服务的应答：整份或一段（Range）流式给，不整份进内存。类型是对方写的，不可信：只有图片（不含 SVG 等 XML）、视频、音频按原类型给，
// 别的一律当普通二进制下载，并禁止猜类型。
import { Readable } from 'node:stream';

const MEDIA = /^(?:image|video|audio)\/[a-z0-9][a-z0-9.+-]*$/;
function mediaType(mime) {
  const type = mime?.split(';')[0].trim().toLowerCase();
  return MEDIA.test(type) && !/svg|xml/.test(type) ? type : null;
}

// Range 头要的一段 `{ start, end }`（`a-b`、`a-`、`-n`）；没有、写法不对或要几段的给 null，照整份给；start 超过 end 是一段都不在里面。
function rangeOf(header, size) {
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(header ?? '') ?? [];
  if (!from && !to) return null;
  if (!from) return { start: Math.max(0, size - Number(to)), end: size - 1 };
  if (to && Number(to) < Number(from)) return null;
  return { start: Number(from), end: to ? Math.min(Number(to), size - 1) : size - 1 };
}

/** `file` 是附件存储给的 `{ sha256, size, createReadStream(range) }`，`mime` 是描述里写的类型；`request` 是 GET 或 HEAD。 */
export function fileResponse(request, { sha256, size, createReadStream }, mime) {
  const range = rangeOf(request.headers.get('range'), size), { start, end } = range ?? { start: 0, end: size - 1 };
  if (start > end) return new Response(null, { status: 416, headers: { 'accept-ranges': 'bytes', 'content-range': `bytes */${size}` } });
  const type = mediaType(mime);
  return new Response(request.method === 'HEAD' ? null : Readable.toWeb(createReadStream({ start, end })), { status: range ? 206 : 200, headers: {
    'content-type': type ?? 'application/octet-stream', ...(type ? {} : { 'content-disposition': 'attachment' }), 'x-content-type-options': 'nosniff',
    'content-length': String(end - start + 1), 'accept-ranges': 'bytes', ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
    etag: `"${sha256}"`, 'cache-control': 'private, max-age=31536000, immutable' } });
}
