import { randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';

function rangeOf(header, size) {
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!parts || (!parts[1] && !parts[2])) return null;
  const start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]));
  const end = parts[1] && parts[2] ? Math.min(size - 1, Number(parts[2])) : size - 1;
  return start <= end ? { start, end } : null;
}

export function downloads(dir, now) {
  const tickets = new Map();
  return {
    issue(clientId, { sequence, sha256 }) {
      const time = now(), expiresAt = time + 5 * 60_000;
      for (const [key, grant] of tickets) if (grant.expiresAt <= time) tickets.delete(key);
      const token = randomBytes(32).toString('base64url');
      tickets.set(token, { clientId, sequence, sha256, expiresAt });
      return { token, expiresAt };
    },
    async serve(request, { input, caller, signal }, target) {
      const token = /^application\/zip; ticket=([\w-]+)$/.exec(request.headers.get('accept'))?.[1];
      const grant = tickets.get(token);
      if (caller.plugin || caller.friend || caller.delegatedFriend || caller.principal?.owner === false ||
          !grant || grant.expiresAt <= now() || grant.clientId !== input.clientId ||
          String(grant.sequence) !== input.sequence || grant.sha256 !== input.sha256)
        return new Response(null, { status: 403 });
      if (target?.sequence !== grant.sequence || target.sha256 !== grant.sha256)
        return new Response(null, { status: 409 });

      const { size, sha256, sequence } = target, etag = '"' + sha256 + '"';
      const headers = { 'Accept-Ranges': 'bytes', ETag: etag, 'Cache-Control': 'no-store' };
      const range = request.headers.get('range'), condition = request.headers.get('if-range');
      const partial = range !== null && (condition === null || condition === etag);
      const bounds = partial ? rangeOf(range, size) : { start: 0, end: size - 1 };
      if (!bounds) return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': 'bytes */' + size } });
      const { start, end } = bounds;
      if (partial) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
      headers['Content-Type'] = 'application/zip';
      headers['Content-Length'] = String(end - start + 1);
      const file = await open(join(dir, sequence + '.zip'), 'r');
      const body = Readable.toWeb(file.createReadStream({ start, end, signal }), { strategy: { highWaterMark: 1 } });
      return new Response(body, { status: partial ? 206 : 200, headers });
    }
  };
}
