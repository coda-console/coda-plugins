import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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
  const read = name => readFileSync(join(dir, 'site', name), 'utf8');
  const file = join(root, 'table.xlsx');
  function check(buffer, failure, bytes = buffer.length, sha256 = createHash('sha256').update(buffer).digest('hex')) {
    writeFileSync(file, buffer);
    const result = run('check', source, file, String(bytes), sha256);
    assert.equal(result.status, failure ? 1 : 0);
    assert.ok(result.stderr === (failure ? failure + '\n' : ''));
    assert.ok(result.stdout === (failure ? '' : `OK rows=4 columns=8 bytes=${bytes} sha256=verified\n`));
  }

  const html = read('all-1.html');
  assert.match(html, /<figure>.*<table><caption>图册目录<\/caption>.*<nav>第 1 页 共 3 页<\/nav>.*<\/figure>/s);
  assert.doesNotMatch(html, /<form|href=|src=|\d{8}/i);
  assert.ok(html.includes('下架') && !html.includes(marker));
  assert.deepEqual(Array.from(html.matchAll(/<dt>(.*?)<\/dt><dd[^>]*>(.*?)<\/dd>/g), m => m.slice(1)), [
    ['集合', '公共馆藏'], ['分区', '合成馆甲 / 读者乙'], ['筛选', '全部'], ['排序', '编号升序'],
    ['并列顺序', '唯一入库序号升序'], ['版本', revision], ['每页', '2'],
  ]);
  assert.match(html, /只看在架 <button type="button" id="stock">应用筛选<\/button>/);
  assert.match(html, /<button type="button" id="next">下一页<\/button>/);
  const headers = Array.from(html.matchAll(/<th>(.*?)<\/th>/g), m => m[1]);
  function slice(prefix, page, count) {
    const data = read(prefix + '-' + page + '.json');
    assert.equal(data.includes(marker), page === count);
    assert.doesNotMatch(data, /下架|https?:\/\/|\d{8}/i);
    const { rows, ...facts } = JSON.parse(data);
    assert.deepEqual(facts, { revision, page, count });
    return rows;
  }
  const pages = [1, 2].map(page => ({
    tableId: 'catalog', page, pageCount: 2, truncated: false, headers, rows: slice('stock', page, 2),
  }));
  assert.deepEqual([...slice('all', 2, 3), ...slice('all', 3, 3)], pages.flatMap(p => p.rows).slice(1));
  return { pages, check, read, revision, marker };
}

test('合成页数据逐格匹配，独立检查保存件长度和摘要', async t => {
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
  assert.ok(rows[1][4].startsWith('=') && rows[1][7] === '/a');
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

const client = process.env.WEB_ROUND_CLIENT;
test('WebKit 同文档筛选和翻页，客户端重取可见来源与每一格', { skip: !client }, async t => {
  const { webkit } = createRequire(import.meta.url)('playwright-core');
  const actions = execFileSync('git', ['-C', client, 'show',
    '312f3150f9f341e6c079f5b0480e8afda1f47d12:Sources/CodaUI/Resources/BrowserActions.js'], { encoding: 'utf8' });
  const browser = await webkit.launch();
  t.after(() => browser.close());
  const site = 'https://catalog.invalid';
  for (const viewport of [{ width: 1024, height: 768 }, { width: 320, height: 568 }]) {
    const size = `${viewport.width}×${viewport.height}`;
    await t.test(size + ' 全部整表授权拒绝筛选', t => round(t, viewport, true));
    await t.test(size + ' 筛选后授权在架整表并翻页', t => round(t, viewport, false));
  }

  async function round(t, viewport, denyFilter) {
    const { read, check, revision, marker, pages: expected } = fixture(t);
    const tab = await browser.newPage({ viewport });
    t.after(() => tab.close());
    const files = ['all-1.html', 'stock-1.json', 'stock-2.json'];
    let requests = 0;
    await tab.context().route('**/*', route => {
      const name = files[requests++];
      if (route.request().url() !== site + '/' + name) return route.abort();
      return route.fulfill({ contentType: name.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/json',
        body: read(name) });
    });
    await tab.goto(site + '/all-1.html');
    // Let WebKit deliver initial viewport changes before binding the first snapshot.
    await tab.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const document = await tab.evaluateHandle(() => window.document);
    let snapshot = 1;
    let workbook = denyFilter;
    const act = (phase, action = {}, useWorkbook = false) => {
      const args = { phase, action, site, snapshot, documentID: 'doc', prefix: 'ref' + snapshot,
        deadline: Date.now() + 30000, workbook: useWorkbook };
      return tab.evaluate(`(({phase,action,site,snapshot,documentID,prefix,deadline,workbook}) => {
        ${actions}
      })(${JSON.stringify(args)})`);
    };
    const headers = ['状态', '编号', '说明', '空列', '备注', '数量', '可用', '原文'];
    const facts = filter => ['图册目录', '公共馆藏', '合成馆甲 / 读者乙', filter,
      '编号升序', '唯一入库序号升序', revision, '2'];
    async function checkScope(filter, count, rows) {
      assert.deepEqual([await tab.textContent('caption'), ...await tab.locator('dl dd').allTextContents()], facts(filter));
      assert.deepEqual(await tab.locator('th').allTextContents(), headers);
      assert.deepEqual(await tab.locator('tbody td').allTextContents(), rows.flat().map(cell => cell ?? ''));
      assert.equal(await tab.textContent('nav'), `第 1 页 共 ${count} 页`);
    }
    async function observe() {
      assert.ok(await tab.evaluate(d => d === window.document, document));
      const action = { kind: 'observe' };
      assert.deepEqual(await act('verify', action, workbook), {});
      const { content, error } = await act('execute', action);
      assert.equal(content?.state, 'complete', `${viewport.width} snapshot ${snapshot}: ${error}`);
      assert.deepEqual(await act('verify', action), {});
      return (role, label) => {
        const entry = content.data.find(item => item.role === role && item.label === label && !item.disabled);
        assert.ok(entry, label);
        return entry;
      };
    }
    async function extract(table, filter, page, pageCount, rows) {
      const action = { kind: 'extract', format: 'table', ref: table.ref, page };
      assert.deepEqual(await act('verify', action, workbook), table);
      const result = await act('execute', action, workbook);
      assert.equal(result.content?.state, 'complete', result.error);
      assert.deepEqual(result.evidence, facts(filter));
      const data = result.content.data;
      assert.equal(data.tableId, table.ref);
      assert.equal(data.page, page);
      assert.equal(data.pageCount, pageCount);
      assert.equal((await tab.content()).includes(marker), page === 2);
      assert.equal(requests, snapshot);
      assert.deepEqual(data.headers, headers);
      assert.deepEqual(data.rows, rows.map(row => row.map(cell => cell ?? '')));
      assert.deepEqual(await act('verify', action), table);
      return data;
    }
    async function click(button, nextPage) {
      const action = { kind: 'click', ref: button.ref };
      assert.deepEqual(await act('verify', action, workbook), button);
      assert.deepEqual(await act('execute', action, workbook), {});
      await tab.getByText(`第 ${nextPage} 页 共 2 页`, { exact: true }).waitFor({ timeout: 2000 });
      assert.deepEqual(await act('clickEffect'), { confirmed: true });
      snapshot++;
      assert.deepEqual(await act('renew'), {});
    }

    const firstRows = [
      ['下架', '0006', '旧版', null, '存档', '1', 'false', '无'], expected[0].rows[0],
    ];
    await checkScope('全部', 3, firstRows);
    assert.deepEqual(await act('bind'), {});
    const initial = await observe();
    const table = initial('table', '图册目录');
    const filter = initial('button', '应用筛选');
    if (denyFilter) {
      await extract(table, '全部', 1, 3, firstRows);
      const before = await tab.content();
      const clicks = await tab.evaluateHandle(() => {
        const events = [];
        document.addEventListener('click', e => events.push(e.type), true);
        return events;
      });
      const action = { kind: 'click', ref: filter.ref };
      // Probe execute independently, even though a failed verify stops the native run.
      for (const phase of ['verify', 'execute']) {
        assert.deepEqual(await act(phase, action, workbook), { error: 'DENIED' });
        assert.deepEqual(await clicks.jsonValue(), []);
        assert.ok(await tab.evaluate(d => d === window.document, document));
        assert.equal(await tab.content(), before);
        assert.equal(requests, 1);
      }
      return;
    }

    await click(filter, 1);
    await checkScope('在架', 2, expected[0].rows);
    // A new task binds to the same filtered document with a frozen workbook scope.
    workbook = true;
    assert.deepEqual(await act('bind'), {});
    const pages = [];
    let previous = table;
    for (const page of [1, 2]) {
      const current = await observe();
      const target = current('table', '图册目录');
      assert.notEqual(target.ref, previous.ref);
      previous = target;
      const data = await extract(target, '在架', page, 2, expected[page - 1].rows);
      // The unit generator needs a common id after the per-snapshot refs have been checked.
      pages.push({ ...data, tableId: 'catalog' });
      if (page === 1) await click(current('button', '下一页'), 2);
    }
    assert.ok(await tab.getByRole('button', { name: '下一页' }).isDisabled());
    assert.equal(tab.context().pages().length, 1);
    check((await buildTableWorkbook(pages)).buffer);
  }
});
