import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { buildTableWorkbook } from '../../../plugins/browser/lib/table-workbook.mjs';

function run(...args) {
  return spawnSync(process.execPath, [fileURLToPath(new URL('./web-round.mjs', import.meta.url)), ...args],
    { encoding: 'utf8' });
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'web-round-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'round');
  assert.equal(run('prepare', dir).status, 0);
  const source = join(dir, 'round.json');
  const { revision, marker } = JSON.parse(readFileSync(source));
  const html = name => readFileSync(join(dir, 'site', name + '.html'), 'utf8');
  assert.ok(html('all-1').includes('<form action="stock-1.html"><button>只看在架</button>'));
  assert.ok(html('all-1').includes('下架'));
  assert.ok(html('stock-1').includes('<form action="stock-2.html"><button>下一页</button>'));
  assert.ok(!html('stock-2').includes('下一页'));
  assert.ok(!html('stock-1').includes(marker) && html('stock-2').includes(marker));

  // Read just the literal cells of our fixed HTML template, independently of the checker.
  const pages = [1, 2].map(page => {
    const doc = html('stock-' + page);
    for (const fact of ['公共馆藏 · 图册目录', '筛选：在架', '排序：编号升序', '版本：' + revision,
      `每页 2 条　第 ${page} 页，共 2 页`]) assert.ok(doc.includes(fact));
    assert.ok(!/下架|<script|href=|src=|\d{8}/i.test(doc));
    const [headers, ...rows] = Array.from(doc.matchAll(/<tr>(.*?)<\/tr>/g), ([, line]) =>
      Array.from(line.matchAll(/<t[hd]>(.*?)<\/t[hd]>/g), ([, value]) =>
        value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&') || null));
    return { tableId: 'catalog', page, pageCount: 2, truncated: false, headers, rows };
  });
  const file = join(root, 'table.xlsx');
  function check(buffer, failure, bytes = buffer.length, sha256 = createHash('sha256').update(buffer).digest('hex')) {
    writeFileSync(file, buffer);
    const result = run('check', source, file, String(bytes), sha256);
    assert.equal(result.status, failure ? 1 : 0);
    assert.ok(result.stderr === (failure ? failure + '\n' : ''));
    assert.ok(result.stdout === (failure ? '' : `OK rows=4 columns=8 bytes=${bytes} sha256=verified\n`));
  }
  return { pages, check };
}

test('静态筛选与翻页所得文字逐格匹配，独立检查保存件长度和摘要', async t => {
  const { pages, check } = fixture(t);
  const { buffer } = await buildTableWorkbook(pages);
  check(buffer);
  check(buffer, 'LENGTH', buffer.length + 1);
  check(buffer, 'SHA256', buffer.length, '0'.repeat(64));
});

test('即使整件摘要正确，错轮、错序、丢行、丢零、错型、错列和空位变化也拒绝', async t => {
  const { pages, check } = fixture(t);
  const rows = pages.flatMap(p => p.rows);
  assert.ok(rows.map(row => row[1]).join() === '0007,0008,0008,0009');
  assert.ok(rows[1].every((cell, i) => cell === rows[2][i]));
  assert.ok(rows.every(row => row[3] === null));
  assert.ok(rows[1][4].startsWith('=') && rows[1][7].startsWith('https://'));
  check((await buildTableWorkbook(fixture(t).pages)).buffer, 'CONTENT');
  for (const change of [
    p => p.rows.reverse(),
    p => p.rows.shift(),
    p => p.rows.pop(),
    p => { p.rows[0][1] = '7'; },
    p => { p.rows[0][5] = 0; },
    p => { p.rows[0][6] = false; },
    p => { p.rows[0][3] = 'x'; },
  ]) {
    const copy = structuredClone(pages);
    change(copy[0]);
    check((await buildTableWorkbook(copy)).buffer, 'CONTENT');
  }
  const swapped = pages.map(p => ({ ...p, headers: p.headers.toReversed() }));
  check((await buildTableWorkbook(swapped)).buffer, 'CONTENT');
});

test('公式、外部关系和宏部件拒绝，解析错误不回显文件内容', async t => {
  const { pages, check } = fixture(t);
  const { buffer } = await buildTableWorkbook(pages);
  const parts = unzipSync(buffer);
  const sheet = 'xl/worksheets/sheet1.xml';
  check(zipSync({ ...parts, [sheet]: strToU8(strFromU8(parts[sheet]).replace('</c>', '<f>1+2</f></c>')) }), 'ACTIVE_CONTENT');
  check(zipSync({ ...parts, 'xl/_rels/test.rels': strToU8('<Relationship TargetMode="External"/>') }), 'ACTIVE_CONTENT');
  check(zipSync({ ...parts, 'xl/vbaProject.bin': new Uint8Array() }), 'ACTIVE_CONTENT');
  check(Buffer.from('invalid workbook'), 'FILE_OR_FORMAT');
});
