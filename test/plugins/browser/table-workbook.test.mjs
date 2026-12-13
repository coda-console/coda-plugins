import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import readExcelFile from 'read-excel-file/node';
import { buildTableWorkbook, limits } from '../../../plugins/browser/lib/table-workbook.mjs';
import { sample } from './sample.mjs';

const page = { tableId: 't', page: 1, pageCount: 1, headers: ['值'], rows: [[1]], truncated: false };
const reject = (pages, code) => assert.rejects(buildTableWorkbook(pages), { code, message: code });

test('乱序和重试按页号汇集，逐格回读，保留合法重复行和类型', async () => {
  const [first, last] = sample;
  const { buffer, ...summary } = await buildTableWorkbook([last, first, structuredClone(last)]);
  assert.deepEqual(summary, { tableId: 'sample_01', pageCount: 2, rowCount: 4, columnCount: 7 });
  assert.ok(Buffer.isBuffer(buffer));
  assert.deepEqual(await readExcelFile(buffer, { trim: false }), [
    { sheet: '表格', data: [first.headers, ...first.rows, ...last.rows] },
  ]);

  const parts = unzipSync(buffer);
  for (const [path, bytes] of Object.entries(parts)) {
    assert.doesNotMatch(path, /vba|externalLinks|embeddings|\.bin$/i);
    assert.doesNotMatch(strFromU8(bytes), /<(?:\w+:)?(?:f|hyperlinks?|externalReference|definedName)\b|TargetMode\s*=\s*["']External|macroEnabled/i);
  }
  const xml = strFromU8(parts['xl/worksheets/sheet1.xml']);
  assert.match(xml, /state="frozen"/);
  assert.match(xml, /width="24"/);
  const styles = strFromU8(parts['xl/styles.xml']);
  assert.match(styles, /<cellStyle name="Normal"/);
  assert.match(styles, /wrapText="1"/);
  assert.match(styles, /<b\/>/);
});

test('空表头、末尾空列和整行空位仍占原坐标，表头也按文本写', async () => {
  const { buffer } = await buildTableWorkbook([{
    ...page, headers: ['=1', '', ''], rows: [[null, 'x', null], [null, null, null]],
  }]);
  const xml = strFromU8(unzipSync(buffer)['xl/worksheets/sheet1.xml']);
  assert.match(xml, /dimension ref="A1:C3"/);
  assert.match(xml, /<c r="A1"[^>]*t="s"/);
  assert.match(xml, /<c r="C3"[^>]*\/>/);
  assert.deepEqual((await readExcelFile(buffer))[0].data, [['=1', null], [null, 'x']]);
});

test('缺页、截断、混表、结构变化和同页冲突整批拒绝', async () => {
  const [first, last] = sample;
  await reject([first], 'MISSING_PAGE');
  await reject([last, last], 'MISSING_PAGE');
  await reject([first, last, { ...first, truncated: true }], 'TRUNCATED');
  await reject([first, { ...last, tableId: 'other' }], 'SOURCE_CHANGED');
  await reject([first, { ...last, pageCount: 3 }], 'SOURCE_CHANGED');
  await reject([first, { ...last, headers: last.headers.toReversed() }], 'COLUMNS_CHANGED');
  await reject([first, last, { ...first, rows: first.rows.toReversed() }], 'PAGE_CONFLICT');
  await reject([page, { ...page, rows: [['1']] }], 'PAGE_CONFLICT');
});

test('无数据、非结构化输入、非法页次和非矩形数据', async () => {
  await reject([], 'NO_DATA');
  await reject([{ ...page, rows: [] }], 'NO_DATA');
  for (const input of ['/tmp/file', 'https://example.invalid/', null]) await reject(input, 'INVALID_INPUT');
  for (const patch of [
    { page: 0 }, { page: 2 }, { pageCount: 1.5 }, { truncated: undefined },
    { tableId: '../foo' }, { url: 'https://example.invalid/' }, { path: '/tmp/foo' },
    { headers: [] }, { rows: {} },
  ]) await reject([{ ...page, ...patch }], 'INVALID_PAGE');
  await reject([{ ...page, headers: [1] }], 'INVALID_HEADER');
  for (const row of [[], [1, 2], null]) await reject([{ ...page, rows: [row] }], 'INVALID_ROW');
});

test('拒绝嵌套对象、非法文本和可能失真的数值，错误不带原文', async () => {
  for (const value of [{ formula: 'secret' }, ['secret'], undefined, 1n]) {
    await reject([{ ...page, rows: [[value]] }], 'INVALID_CELL');
  }
  for (const value of ['secret\0', '\uD800', '\uFFFD', '\u{1FFFE}', '\r\n']) {
    await reject([{ ...page, rows: [[value]] }], 'INVALID_TEXT');
  }
  for (const value of [NaN, Infinity, 1e15, Number.MIN_VALUE, 0.1234567890123456]) {
    await reject([{ ...page, rows: [[value]] }], 'INVALID_NUMBER');
  }
});

test('页次、提交次数、列、跨页行数和单元格总量分别有界', async () => {
  await reject([{ ...page, pageCount: limits.pages + 1 }], 'LIMIT');
  await reject(Array(limits.submissions + 1).fill(page), 'LIMIT');
  await reject([{ ...page, headers: Array(limits.columns + 1).fill('x') }], 'LIMIT');
  const first = { ...page, pageCount: 2, rows: Array(limits.rows).fill([null]) };
  await reject([first, { ...page, pageCount: 2, page: 2 }], 'LIMIT');
  const headers = Array(10).fill('x');
  const wide = { ...first, headers, rows: Array(limits.cells / 10).fill(headers) };
  await reject([wide, { ...wide, page: 2, rows: [headers] }], 'LIMIT');
});

test('单格长度上限可回读，输入字节按 UTF-8 累计且计入重试', async () => {
  const text = '中'.repeat(limits.cellLength);
  const { buffer } = await buildTableWorkbook([{ ...page, rows: [[text]] }]);
  assert.equal((await readExcelFile(buffer))[0].data[1][0], text);
  await reject([{ ...page, rows: [[text + 'a']] }], 'LIMIT');
  const large = { ...page, rows: Array(12).fill([text]) };
  await reject([large, large], 'LIMIT');
});

test('输入在限额内但压缩成品过大也拒绝返回', async () => {
  const rows = Array.from({ length: 50 }, (_, i) => [
    createHash('shake256', { outputLength: 24000 }).update(String(i)).digest('base64'),
  ]);
  assert.ok(Buffer.byteLength(JSON.stringify(rows)) < limits.inputBytes);
  await reject([{ ...page, rows }], 'WORKBOOK_LIMIT');
});

test('已取消、生成中取消均不交付文件或透传取消原因', async () => {
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const pending = buildTableWorkbook(sample, options);
  controller.abort('secret');
  const expected = { code: 'CANCELLED', message: 'CANCELLED' };
  await assert.rejects(pending, expected);
  await assert.rejects(buildTableWorkbook(sample, options), expected);
});

test('恰好达到行数和总格数上限时保留末行', async () => {
  const headers = ['a', 'b', 'c', 'd', 'e'];
  const rows = Array(limits.rows).fill([null, '0', 0, false, '末列']);
  const { buffer, rowCount, columnCount } = await buildTableWorkbook([{ ...page, headers, rows }]);
  assert.equal(rowCount * columnCount, limits.cells);
  const xml = strFromU8(unzipSync(buffer)['xl/worksheets/sheet1.xml']);
  assert.match(xml, /<c r="E10001"[^>]*t="s"/);
});

test('写入已开始时取消也不交付成品', async () => {
  const controller = new AbortController();
  const result = buildTableWorkbook(sample, { signal: controller.signal });
  setImmediate(() => controller.abort());
  await assert.rejects(result, { code: 'CANCELLED' });
});
