import { isDeepStrictEqual } from 'node:util';
import { setImmediate } from 'node:timers/promises';
import writeExcelFile from 'write-excel-file/node';

export const limits = Object.freeze({
  pages: 128, submissions: 256, rows: 10_000, columns: 64, cells: 50_000,
  cellLength: 32_767, inputBytes: 2 * 1024 ** 2, workbookBytes: 1024 ** 2,
});

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

// Reject characters stripped by the writer or normalized by XML readers (use LF).
const unsupported = /[\p{Surrogate}\p{Noncharacter_Code_Point}\uFFFD\x00-\x08\x0B-\x1F\x7F-\x84\x86-\x9F]/u;

function cellBytes(value, header) {
  if (typeof value === 'string') {
    if (value.length > limits.cellLength) fail('LIMIT');
    if (unsupported.test(value)) fail('INVALID_TEXT');
  } else if (header) {
    fail('INVALID_HEADER');
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) >= 1e15 ||
        (value !== 0 && Math.abs(value) < 2.2250738585072014e-308) ||
        Number(value.toPrecision(15)) !== value) fail('INVALID_NUMBER');
  } else if (value !== null && typeof value !== 'boolean') {
    fail('INVALID_CELL');
  }
  return Buffer.byteLength(JSON.stringify(value));
}

const fields = ['tableId', 'page', 'pageCount', 'headers', 'rows', 'truncated'];

export function validateTablePage(item) {
  let bytes = 0;
  function countRow(row, header) {
    for (const value of row) {
      bytes += cellBytes(value, header);
      if (bytes > limits.inputBytes) fail('LIMIT');
    }
  }

  if (!item || typeof item !== 'object' || Object.keys(item).length !== fields.length ||
      !fields.every(key => Object.hasOwn(item, key))) fail('INVALID_PAGE');
  const { tableId, page, pageCount, headers, rows, truncated } = item;
  if (typeof tableId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(tableId) ||
      !Number.isInteger(page) || !Number.isInteger(pageCount) || page < 1 || page > pageCount ||
      typeof truncated !== 'boolean' || !Array.isArray(headers) || !headers.length ||
      !Array.isArray(rows)) fail('INVALID_PAGE');
  if (pageCount > limits.pages || headers.length > limits.columns || rows.length > limits.rows ||
      rows.length * headers.length > limits.cells) fail('LIMIT');

  countRow(headers, true);
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== headers.length) fail('INVALID_ROW');
    countRow(row, false);
  }
  return bytes;
}

function collect(pages) {
  if (!Array.isArray(pages)) fail('INVALID_INPUT');
  if (!pages.length) fail('NO_DATA');
  if (pages.length > limits.submissions) fail('LIMIT');

  const source = pages[0];
  const byPage = new Map();
  let bytes = 0;
  let rowCount = 0;
  for (const item of pages) {
    const { tableId, page, pageCount, headers, rows, truncated } = item ?? {};
    bytes += validateTablePage(item);
    if (bytes > limits.inputBytes) fail('LIMIT');
    if (truncated) fail('TRUNCATED');
    if (tableId !== source.tableId || pageCount !== source.pageCount) fail('SOURCE_CHANGED');
    if (!isDeepStrictEqual(headers, source.headers)) fail('COLUMNS_CHANGED');
    if (byPage.has(page)) {
      if (!isDeepStrictEqual(rows, byPage.get(page))) fail('PAGE_CONFLICT');
      continue;
    }
    rowCount += rows.length;
    if (rowCount > limits.rows || rowCount * headers.length > limits.cells) fail('LIMIT');
    byPage.set(page, rows);
  }

  const { tableId, pageCount, headers } = source;
  if (byPage.size !== pageCount) fail('MISSING_PAGE');
  if (!rowCount) fail('NO_DATA');
  const data = [headers.map(value => ({
    value, wrap: true, fontWeight: 'bold', backgroundColor: '#DCEAF7',
  }))];
  for (let page = 1; page <= pageCount; page++) {
    for (const row of byPage.get(page)) {
      data.push(row.map(value => ({ value, wrap: true })));
    }
  }
  return { data, tableId, pageCount, rowCount, columnCount: headers.length };
}

// write-excel-file omits the named Normal style. Readers such as openpyxl warn and invent one.
const normalStyle = {
  files: {
    transform: {
      'xl/styles.xml': {
        transform: xml => xml
          .replace('<cellXfs ', '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs ')
          .replace('</cellXfs>', '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'),
      },
    },
  },
};

export async function buildTableWorkbook(pages, { signal } = {}) {
  if (signal?.aborted) fail('CANCELLED');
  const { data, ...summary } = collect(pages);
  await setImmediate();
  if (signal?.aborted) fail('CANCELLED');
  let buffer;
  try {
    buffer = await writeExcelFile(data, {
      sheet: '表格', stickyRowsCount: 1,
      columns: data[0].map(() => ({ width: 24 })),
    }, { features: [normalStyle] }).toBuffer();
  } catch {
    fail('WRITE_FAILED');
  }
  if (signal?.aborted) fail('CANCELLED');
  if (buffer.length > limits.workbookBytes) fail('WORKBOOK_LIMIT');
  return { ...summary, buffer };
}
