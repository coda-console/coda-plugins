import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { buildTableWorkbook, limits, validateTablePage } from './table-workbook.mjs';
import { shape } from './task-policy.mjs';

const partBytes = 512 * 1024;

// A short-lived payload cache, never a source of authority. The caller checks the
// task and the original issued action again before publishing or reading a part.
export class WorkbookDelivery {
  pages = [];
  bytes = 0;
  rows = 0;
  controller = new AbortController();

  constructor(expiresAt, dispose) {
    this.timer = setTimeout(dispose, expiresAt - Date.now());
    this.timer.unref();
  }

  close() {
    clearTimeout(this.timer);
    this.controller.abort();
    this.pages = this.file = this.refs = undefined;
  }

  observe(view, content) {
    this.snapshot = view.snapshot;
    this.refs = content?.state === 'complete'
      ? content.data.filter(e => e.role === 'table' && !e.disabled).map(e => e.ref) : [];
  }

  allows({ action, snapshot }) {
    return this.pages && action.page === this.pages.length + 1 && snapshot === this.snapshot &&
      snapshot > (this.last ?? 0) && this.refs.includes(action.ref);
  }

  append(p, content) {
    const { workbook } = p.scope;
    if (content?.state !== 'complete' || !isDeepStrictEqual(content.series, workbook)) return false;
    const page = content.data;
    if (page.pageCount !== workbook.pageCount || (this.pages.length && !isDeepStrictEqual(page.headers, this.pages[0].headers))) return false;
    this.rows += page.rows.length;
    this.bytes += validateTablePage(page);
    if (this.rows > limits.rows || this.rows * page.headers.length > limits.cells || this.bytes > limits.inputBytes) return false;
    this.pages.push({ ...page, tableId: workbook.dataset.slice(7) });
    this.refs = [];
    this.last = p.snapshot;
    return true;
  }

  async build({ call, source, version }) {
    const { buffer, rowCount, columnCount, pageCount } = await buildTableWorkbook(this.pages, { signal: this.controller.signal });
    this.pages = undefined;
    const artifact = { kind: 'agent-browser/workbook@1', id: randomUUID(), filename: 'table.xlsx',
      call, source, version, rowCount, columnCount, pageCount, bytes: buffer.length, partBytes,
      sha256: createHash('sha256').update(buffer).digest('hex') };
    return { artifact, buffer };
  }

  read(e, value) {
    if (!this.file) return;
    const { artifact: a, buffer } = this.file;
    if (a.call !== e.call || a.source !== e.source || value?.version !== a.version) return;
    if (shape(value, 'op', 'version') && value.op === 'artifact') return { artifact: a };
    if (!shape(value, 'op', 'version', 'artifact', 'part', 'offset', 'bytes', 'sha256') || value.op !== 'read') return;
    const { part, offset } = value;
    if (value.artifact !== a.id ||
        value.bytes !== a.bytes || value.sha256 !== a.sha256 || !Number.isSafeInteger(part) || part < 0 ||
        offset !== part * partBytes || offset >= a.bytes) return;
    return { artifact: a.id, part, offset, bytes: a.bytes, sha256: a.sha256,
      data: buffer.subarray(offset, offset + partBytes).toString('base64') };
  }
}
