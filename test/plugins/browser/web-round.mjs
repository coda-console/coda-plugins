import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readPlainWorkbook } from './plain-workbook.mjs';
import { sample } from './sample.mjs';

// Keep the generator's typed sample intact. A plain table only supplies text and blanks.
function catalog(marker) {
  const [first, last] = sample;
  const [repeated, short] = first.rows;
  const headers = ['状态', ...first.headers];
  headers[4] = '备注';
  const row = (id, description, source) => ['在架', id, description, source[2], source[3],
    String(source[4]), String(source[5]), source[6].split('?')[0]];
  const duplicate = row('0008', '中文图册', repeated);
  return { headers, rows: [
    ['下架', '0006', '旧版', null, '存档', '1', 'false', '无'],
    row(short[0], short[1].trim(), short),
    duplicate, duplicate,
    row('0009', '新版' + marker, last.rows[1]),
  ] };
}

const pageSize = 2;
const inStock = rows => rows.filter(row => row[0] === '在架');
const letters = () => Array.from(randomBytes(12), byte => String.fromCharCode(97 + byte % 16)).join('');

function cells(tag, values) {
  return values.map(value => {
    const text = (value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    return `<${tag}>${text}</${tag}>`;
  }).join('');
}

function prepare(dir) {
  const marker = letters(), revision = letters();
  const { headers, rows } = catalog(marker);
  const site = join(dir, 'site');
  mkdirSync(dir);
  mkdirSync(site);
  writeFileSync(join(dir, 'round.json'), JSON.stringify({ marker, revision }));
  for (const [filter, prefix, list] of [['全部', 'all', rows], ['在架', 'stock', inStock(rows)]]) {
    const count = Math.ceil(list.length / pageSize);
    for (let page = 1; page <= count; page++) {
      const data = list.slice((page - 1) * pageSize, page * pageSize);
      const next = page < count ? `<form action="${prefix}-${page + 1}.html"><button>下一页</button></form>` : '';
      writeFileSync(join(site, `${prefix}-${page}.html`), `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>图册目录</title>
<style>
table { border-collapse: collapse; width: 100%; overflow-wrap: anywhere }
th, td { border: 1px solid #aaa; padding: 3px }
button { margin: 8px 0; padding: 10px; font: inherit }
</style>
<h1>图册目录</h1>
<p>数据集：公共馆藏 · 图册目录</p>
<p>版本：${revision}</p>
<p>筛选：${filter}　排序：编号升序，同号按入库顺序</p>
<p>每页 ${pageSize} 条　第 ${page} 页，共 ${count} 页</p>
${filter === '全部' ? '<form action="stock-1.html"><button>只看在架</button></form>' : ''}
<table aria-label="图册目录">
<thead><tr>${cells('th', headers)}</tr></thead>
<tbody>${data.map(row => `<tr>${cells('td', row)}</tr>`).join('\n')}</tbody>
</table>
${next}
</html>\n`);
    }
  }
}

async function check(source, file, bytes, sha256) {
  const { marker } = JSON.parse(readFileSync(source, 'utf8'));
  if (!/^[a-p]{12}$/.test(marker)) throw new Error('SOURCE');
  const buffer = readFileSync(file);
  if (String(buffer.length) !== bytes) throw new Error('LENGTH');
  if (createHash('sha256').update(buffer).digest('hex') !== sha256) throw new Error('SHA256');
  const { sheets } = await readPlainWorkbook(buffer);
  const { headers, rows } = catalog(marker);
  const expected = inStock(rows);
  if (!isDeepStrictEqual(sheets, [{ sheet: '表格', data: [headers, ...expected] }])) throw new Error('CONTENT');
  console.log(`OK rows=${expected.length} columns=${headers.length} bytes=${bytes} sha256=verified`);
}

const [, , command, ...args] = process.argv;
try {
  if (command === 'prepare' && args.length === 1) prepare(...args);
  else if (command === 'check' && args.length === 4) await check(...args);
  else throw new Error('USAGE');
} catch (error) {
  const codes = ['USAGE', 'SOURCE', 'LENGTH', 'SHA256', 'ACTIVE_CONTENT', 'CONTENT'];
  console.error(codes.includes(error.message) ? error.message : 'FILE_OR_FORMAT');
  process.exitCode = 1;
}
