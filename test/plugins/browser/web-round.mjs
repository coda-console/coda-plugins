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
  // The client redacts a whole table containing absolute URLs. Keep only path text here.
  const row = (id, description, source) => ['在架', id, description, source[2], source[3],
    String(source[4]), String(source[5]), source[6].split('?')[0].replace('https://example.invalid', '')];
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
  // Only the first slice is in the document. Fetch later slices on demand.
  for (const [prefix, list] of [['all', rows], ['stock', inStock(rows)]]) {
    const count = Math.ceil(list.length / pageSize);
    for (let page = prefix === 'all' ? 2 : 1; page <= count; page++) {
      writeFileSync(join(site, `${prefix}-${page}.json`), JSON.stringify({
        revision, page, count, rows: list.slice((page - 1) * pageSize, page * pageSize),
      }));
    }
  }
  writeFileSync(join(site, 'all-1.html'), `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>图册目录</title>
<style>
body { font: 16px/1.4 system-ui }
figure { margin: 0; max-width: 960px }
dl { display: grid; grid-template-columns: 5em auto; margin: 0 }
dd { margin: 0 }
table { border-collapse: collapse; width: 100%; overflow-wrap: anywhere }
caption { font-weight: bold; padding: 4px }
th, td { border: 1px solid #aaa; padding: 3px }
button { margin: 6px 0; padding: 8px; font: inherit }
@media (max-width: 520px) {
  table { font-size: 13px }
  th, td { padding: 2px }
}
</style>
<figure>
<dl>
<dt>集合</dt><dd>公共馆藏</dd>
<dt>分区</dt><dd>合成馆甲 / 读者乙</dd>
<dt>筛选</dt><dd id="filter">全部</dd>
<dt>排序</dt><dd>编号升序</dd>
<dt>并列顺序</dt><dd>唯一入库序号升序</dd>
<dt>版本</dt><dd id="revision">${revision}</dd>
<dt>每页</dt><dd>${pageSize}</dd>
</dl>
只看在架 <button type="button" id="stock">应用筛选</button>
<table><caption>图册目录</caption>
<thead><tr>${cells('th', headers)}</tr></thead>
<tbody>${rows.slice(0, pageSize).map(row => `<tr>${cells('td', row)}</tr>`).join('')}</tbody>
</table>
<nav>第 1 页 共 ${Math.ceil(rows.length / pageSize)} 页</nav>
<button type="button" id="next">下一页</button>
</figure>
<script type="module">
const stock = document.querySelector('#stock');
const next = document.querySelector('#next');
const body = document.querySelector('tbody');
let page = 1, filtered = false;
async function show(inStock, number) {
  stock.disabled = next.disabled = true;
  const prefix = inStock ? 'stock' : 'all';
  const response = await fetch(prefix + '-' + number + '.json', { mode: 'same-origin', redirect: 'error' });
  const data = await response.json();
  body.replaceChildren();
  for (const row of data.rows) {
    const tr = body.insertRow();
    for (const value of row) tr.insertCell().textContent = value;
  }
  filtered = inStock;
  page = data.page;
  document.querySelector('#revision').textContent = data.revision;
  document.querySelector('#filter').textContent = filtered ? '在架' : '全部';
  document.querySelector('nav').textContent = '第 ' + page + ' 页 共 ' + data.count + ' 页';
  stock.disabled = filtered;
  next.disabled = page === data.count;
}
stock.onclick = () => show(true, 1);
next.onclick = () => show(filtered, page + 1);
</script>
</html>\n`);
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
