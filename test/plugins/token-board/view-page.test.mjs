// 页面：目录聚合视图，只用不带 machine 的 watch 读目录里的记录；等第一次 watch 给完才画第一屏，不发消息、不逐台读；
// 时间窗按看页面这台的当地时间，每次打开从「今天」起；页面没有分享开关（分享在插件设置里开关）。
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { identityTitles } from '@coda-console/protocol/accord';
import { FakeNode, deferred, flush, openPage } from '../view-dom.mjs';
import { A, B, C, DAY, NOW, X, Y, bucket, mirrorToday, pricesOf, stateOf, usageOf } from './boards.mjs';

process.env.TZ = 'UTC';
const KIND = 'token-board/usage@1';

// window.coda：watch 由测试把现有的记录交完再放行；任何带 machine 的读、postMessage 都直接失败。
function fakeCoda({ machines = [X, Y], failing = [], openError = null } = {}) {
  const log = { watches: [], calls: [], toolbars: [], opens: [], openError, headers: [], handlers: {}, messages: [] };
  const first = deferred();
  const coda = {
    machine: machines[0], machines, getState: () => ({ range: '30d' }), setState: () => { throw new Error('页面不留范围'); },
    on: (name, fn) => { log.handlers[name] = fn; },
    toolbar: async items => { log.toolbars.push(items); }, header: async declaration => { log.headers.push(declaration); },
    postMessage: async message => { log.messages.push(message); },
    open: async target => { log.opens.push(target); if (log.openError) throw new Error(log.openError); },
    watch(...args) { log.watches.push(args); log.feed = args[1]; return first.promise; },
    async call(...args) { log.calls.push(args); if (failing.includes(args[0].id)) throw new Error('没连上'); return { share: args[2].on }; },
    query: async () => { throw new Error('页面不该 query'); }, list: async () => { throw new Error('页面不该 list'); }, get: async () => { throw new Error('页面不该 get'); },
  };
  return { coda, log, release: () => first.resolve({ dispose() {} }), reject: error => first.reject(error) };
}
const feed = (log, entries, type = 'ADDED') => { for (const entry of entries) log.feed({ type, id: entry.id, entry }); };
// 默认给这些测试里出现的型号都标每千 Token 1 美元（每百万 1000 美元），金额好心算；`{ priced: false }` 就一个价格记录也不给。
const NAMES = ['opus', 'gpt-5', 'gpt-5-2025', 'gpt-5-latest', 'solo', 'claude-opus-5-5', 'opus-5', 'tiny', 'big', 'idle', 'openai-responses', 'gpt‮-5', ...Array.from({ length: 7 }, (_, i) => `plain-${i}`)];
const flat = Object.fromEntries(NAMES.map(name => [name, [1000, 1000, 1000, 1000]]));
async function open(t, entries, { priced = true, now = NOW, ...options } = {}) {
  if (priced) entries = [...entries, pricesOf(X, flat)];
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now });
  t.after(() => mock.timers.reset());
  const host = fakeCoda(options);
  const page = await openPage(t, 'plugins/token-board/view/app.mjs', host.coda);
  feed(host.log, entries);
  host.release();
  await flush();
  return { page, ...host };
}
const texts = (page, cls) => page.all(n => n.attrs?.class === cls).map(n => n.textContent);
const mac = [bucket(DAY + 1000, 1000)], rig = [bucket(DAY + 2000, 300)];
const friendsOf = (...rest) => [stateOf(X, { author: A, friends: [B], lastSyncAt: DAY + 3 * 3_600_000 + 1_800_000 }), stateOf(Y, { author: A, friends: [B], lastSyncAt: DAY + 3_600_000 }),
  ...usageOf(X, { author: A, sourceId: 'x', buckets: mac }), ...usageOf(Y, { author: A, sourceId: 'y', buckets: rig }), mirrorToday(X, B, 'phone', [bucket(DAY + 3000, 50)]), ...rest];

test('第一屏等 watch 给完才画：之前没有数字也没有「读取中」，给完一次画出；只用不带 machine 的 watch，不发消息、不读别的', async t => {
  mock.timers.enable({ apis: ['Date'], now: NOW });
  t.after(() => mock.timers.reset());
  const host = fakeCoda();
  const page = await openPage(t, 'plugins/token-board/view/app.mjs', host.coda);
  feed(host.log, friendsOf());
  await flush();
  assert.equal(page.text(), '', '记录一条条到，watch 没给完之前什么都不画');
  assert.deepEqual(host.log.watches.map(args => [args[0], args.length]), [[KIND, 2]], '协议名与回调，没有筛选、没有 machine');
  host.release();
  await flush();
  const text = page.text();
  assert.ok(text.includes('我 · Mac、rig') && text.includes('1.30K') && text.includes('好友榜'));
  assert.ok(!text.includes('读取中') && !text.includes('不完整'));
  assert.deepEqual(host.log.messages, []);
});

test('默认今天，不从 getState 恢复；顶栏三段，切换后按新的窗口重算', async t => {
  const old = bucket(DAY - 2 * 86_400_000 + 36_000_000, 500);
  const { page, log } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [old, ...mac] })]);
  assert.deepEqual(log.headers.at(-1), { text: null, segments: { items: [{ id: 'today', label: '今天' }, { id: '7d', label: '近 7 天' }, { id: '30d', label: '近 30 天' }], selected: 'today' } });
  assert.ok(page.text().includes('1.00K'));
  log.handlers.header({ id: '7d' });
  await flush();
  assert.ok(page.text().includes('1.50K'), '近 7 天含两天前的用量');
  log.handlers.header({ id: 'nonsense' });
  await flush();
  assert.ok(page.text().includes('1.50K'));
  log.handlers.header({ id: 'today' });
  await flush();
  assert.ok(page.text().includes('1.00K') && !page.text().includes('1.50K'));
});

test('「我」：总 Token、回合数、四段条与图例；好友榜：排名、展示名、回合数、总量，「我」高亮带标签', async t => {
  const { page } = await open(t, friendsOf());
  assert.equal(page.all(n => n.attrs?.class === 'stack')[0].children.length, 4);
  assert.deepEqual(texts(page, 'legend')[0].replace(/\d+\.?\d*[KMB]?/g, '#'), '输入#输出#缓存读#缓存写#'.replace(/#/g, '#'));
  const rows = page.all(n => n.attrs?.class?.startsWith('row'));
  assert.equal(rows.length, 2);
  assert.ok(rows[0].textContent.startsWith('1') && rows[0].textContent.includes('1.30K') && rows[0].textContent.includes('≈ $1.30 · 2 回合') && rows[0].textContent.includes('我'));
  assert.equal(rows[0].attrs.class, 'row me');
  assert.ok(rows[1].textContent.includes('50') && rows[1].textContent.includes('≈ $0.05 · 1 回合') && !rows[1].textContent.includes('我'));
  assert.equal(page.all(n => n.attrs?.class === 'tag').length, 1);
});

test('没分享的好友不进排名，只写一行；没有好友（没装好友插件、没有身份）只写一行，也没有榜', async t => {
  const { page } = await open(t, [stateOf(X, { author: A, friends: [B, C] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: mac }), mirrorToday(X, B, 'phone', [bucket(DAY + 3000, 50)])]);
  assert.equal(page.all(n => n.attrs?.class?.startsWith('row')).length, 2);
  assert.ok(page.text().includes('还有 1 位好友没有分享'));
  const alone = await open(t, [stateOf(X), ...usageOf(X, { author: null, sourceId: 'x', buckets: mac })]);
  assert.ok(alone.page.text().includes('还没有好友。加了好友、对方也开着分享，就能在这里比一比。'));
  assert.equal(alone.page.all(n => n.attrs?.class?.startsWith('row')).length, 0);
  assert.ok(!alone.page.text().includes('没有分享的好友'));
});

test('页面没有分享开关：不论各台开没开分享，最下面都没有开关和分享状态，也不调任何操作；没有要人处理的提示就什么都不画', async t => {
  const at = Date.UTC(2026, 10, 20, 3, 30);
  for (const entries of [[stateOf(X, { author: A, lastSyncAt: at }), stateOf(Y, { author: A })], [stateOf(X, { author: A, share: false, syncState: 'disabled' })],
    [stateOf(X, { author: A, lastSyncAt: at }), stateOf(Y, { author: A, share: false, syncState: 'disabled' })], []]) {
    const { page, log } = await open(t, entries);
    assert.equal(page.all(n => n.attrs?.role === 'switch').length, 0);
    for (const gone of ['向好友分享我的用量', '已同步', '还在分享', '好友看不到你的用量', '正在向好友分享', '没有分享，好友看不到']) assert.ok(!page.text().includes(gone), gone);
    assert.deepEqual(texts(page, 'foot'), []);
    assert.deepEqual(log.calls, []);
  }
});

test('页脚只留要人处理的提示：证书过期、同步出错各一行', async t => {
  const at = Date.UTC(2026, 10, 20, 3, 30);
  let { page } = await open(t, [stateOf(X, { author: A, lastSyncAt: at })]);
  for (const gone of ['正在向好友分享', '没有分享，好友看不到']) assert.ok(!page.text().includes(gone), gone);
  ({ page } = await open(t, [stateOf(X, { author: A, share: true, syncState: 'needs_cert' }), stateOf(Y, { author: A, syncState: 'error', error: '发布 x 失败：网关拒绝了这条' })]));
  assert.deepEqual(page.all(n => n.attrs?.class === 'warn').map(n => n.textContent), ['代签证书已过期，打开 Coda 续签后自动补发', 'rig 同步出错：发布 x 失败：网关拒绝了这条']);
  for (const gone of ['读取中', '不完整', '读不到', '需要更新', '零碎', '身份']) assert.ok(!page.text().includes(gone), gone);
});

test('不再声明工具栏：没有 toolbar 声明，也不接 toolbar 事件', async t => {
  for (const entries of [[], [stateOf(X, { author: A }), stateOf(Y, { author: A })], [stateOf(X, { author: A }), stateOf(Y, { author: A, share: false })]]) {
    const { log } = await open(t, entries);
    assert.deepEqual(log.toolbars, []);
    assert.equal(log.handlers.toolbar, undefined);
  }
});

test('「添加好友」：好友榜标题右边一个，点了打开好友页并带 add；没有好友的空状态也有，打不开写在页脚', async t => {
  const target = { plugin: 'friends', view: 'friends', args: { add: true } };
  let { page, log } = await open(t, friendsOf());
  assert.equal(page.all(n => n.tag === 'button' && n.textContent === '添加好友').length, 1);
  const title = page.all(n => n.tag === 'h2' && n.textContent.startsWith('好友榜'))[0];
  assert.equal(title.children.at(-1).textContent, '添加好友');
  page.button('添加好友').fire('click');
  await flush();
  assert.deepEqual(log.opens, [target]);
  assert.ok(!page.text().includes('打不开好友页'));
  ({ page, log } = await open(t, [stateOf(X), ...usageOf(X, { author: null, sourceId: 'x', buckets: mac })], { openError: '没有安装好友插件' }));
  assert.ok(page.text().includes('还没有好友。加了好友、对方也开着分享，就能在这里比一比。'));
  assert.equal(page.all(n => n.tag === 'button' && n.textContent === '添加好友').length, 1, '空状态只有句子下面这一个');
  page.button('添加好友').fire('click');
  await flush();
  assert.deepEqual(log.opens, [target]);
  assert.deepEqual(texts(page, 'foot'), ['打不开好友页：没有安装好友插件']);
  log.openError = null;
  page.button('添加好友').fire('click');
  await flush();
  assert.equal(log.opens.length, 2);
  assert.ok(!page.text().includes('打不开好友页'), '重试成功后立即清掉页脚那行');
});

// 一台、一个型号 `opus`、整 100 万 Token：价格（每百万 Token 美元）就是金额。
const costLine = async (t, price) => {
  const { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 1_000_000)] }), pricesOf(X, { opus: [price, 0, 0, 0] })], { priced: false });
  return { page, sub: texts(page, 'sub')[0], row: heads(page)[0].children[0].textContent };
};

test('金额格式：≥ $1000 整数加千分位，≥ $100 整数，≥ $0.01 两位小数，不足 $0.01 写 <$0.01，0 写 $0', async t => {
  for (const [price, shown] of [[1445.4, '$1,445'], [1000, '$1,000'], [999.4, '$999'], [123.6, '$124'], [100, '$100'], [99.994, '$99.99'], [1.234, '$1.23'], [0.0123, '$0.01'], [0.004, '<$0.01'], [0, '$0']]) {
    const { sub, row } = await costLine(t, price);
    assert.equal(sub, `≈ ${shown} 按 API 价 · 1 个回合`, String(price));
    assert.equal(row, `opus1.00M · ${shown}`, String(price));
  }
});

test('各处金额：「我」副行、好友榜副行（Token 仍是主数字）、型号行金额加粗；价格记录各台合成，litellm 的压过内置的', async t => {
  const { page } = await open(t, [...friendsOf(), pricesOf(X, { opus: [1000, 0, 0, 0] }, { source: 'builtin', fetchedAt: null }), pricesOf(Y, { opus: [2000, 0, 0, 0] })], { priced: false });
  assert.deepEqual(texts(page, 'sub'), ['≈ $2.60 按 API 价 · 2 个回合']);
  const rows = page.all(n => n.attrs?.class?.startsWith('row'));
  assert.deepEqual(rows.map(r => page.all(n => n.attrs?.class === 's num', r)[0].textContent), ['≈ $2.60 · 2 回合', '≈ $0.10 · 1 回合']);
  assert.deepEqual(rows.map(r => page.all(n => n.attrs?.class === 'amt num', r)[0].textContent), ['1.30K', '50']);
  const amount = heads(page)[0].children[0].children.find(c => c.attrs?.class === 'num secondary');
  assert.equal(amount.textContent, '1.30K · $2.60');
  assert.deepEqual(amount.children.filter(c => typeof c !== 'string').map(c => [c.tag, c.textContent]), [['b', '$2.60']]);
});

test('型号查不到价：型号行金额写「未计价」，展开的事实与各行也写「未计价」，不写 $0；已计价的型号不受影响', async t => {
  const rows = [row({ asked: 'ghost', input: 400, turns: 1, reportedTurns: 1 }), row({ asked: 'opus', input: 600, turns: 1, reportedTurns: 1 })];
  const { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: rows })]);
  assert.deepEqual(heads(page).map(head => head.children[0].textContent), ['opus600 · $0.60', 'ghost400 · 未计价']);
  headOf(page, 'ghost').fire('click');
  headOf(page, 'opus').fire('click');
  assert.deepEqual(facts(page), ['≈ $0.60 · 1 回合 · 占 60.0%', '未计价 · 1 回合 · 占 40.0%']);
  assert.deepEqual(page.all(n => n.attrs?.class === 'sect').map(n => n.children[1].children.map(r => r.textContent)), [['codex600 · ≈ $0.60 · 1 回合'], ['codex400 · 未计价 · 1 回合']]);
  assert.deepEqual(texts(page, 'sub'), ['≈ $0.60 按 API 价 · 2 个回合']);
});

test('好友榜副行：有未计价 Token 写「≈ $x · n 未计价 · n 回合」，全部未计价金额位置写「未计价」，全部计价照旧；「我」那一行一样', async t => {
  const turn = over => row({ turns: 1, reportedTurns: 1, ...over });
  const { page } = await open(t, [stateOf(X, { author: A, friends: [B, C] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [turn({ asked: 'ghost', input: 400 }), turn({ asked: 'opus', input: 600 })] }),
    mirrorToday(X, B, 'phone', [turn({ asked: 'ghost', input: 300 })]), mirrorToday(X, C, 'tab', [turn({ asked: 'opus', input: 50 })])]);
  assert.deepEqual(rowsOf(page).map(r => page.all(n => n.attrs?.class === 's num', r)[0].textContent), ['≈ $0.60 · 400 未计价 · 2 回合', '未计价 · 1 回合', '≈ $0.05 · 1 回合']);
});

test('有未计价的 Token：「我」卡片底部一行灰字写数量和最多两个型号名；没有时不出现', async t => {
  const unpriced = [row({ asked: 'ghost-a', input: 300 }), row({ asked: 'ghost-b', input: 200 }), row({ asked: 'ghost-c', input: 100 }), row({ asked: 'opus', input: 900 })];
  let { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: unpriced })]);
  assert.deepEqual(texts(page, 'unpriced'), ['另有 600 的型号查不到公开价格，没算进金额（ghost-a、ghost-b…）']);
  const card = page.all(n => n.attrs?.class === 'card')[0];
  assert.equal(card.children.at(-1).attrs.class, 'unpriced', '在卡片底部');
  ({ page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: unpriced.slice(0, 1) })]));
  assert.deepEqual(texts(page, 'unpriced'), ['另有 300 的型号查不到公开价格，没算进金额（ghost-a）']);
  ({ page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: unpriced.slice(3) })]));
  assert.deepEqual(texts(page, 'unpriced'), []);
  ({ page } = await open(t, [stateOf(X, { author: A })]));
  assert.deepEqual(texts(page, 'unpriced'), [], '没有用量也不出现');
});

test('记录变化只重画一次（合到一帧），展开的状态保留；删除的记录从页面上去掉', async t => {
  const { page, log } = await open(t, friendsOf());
  page.all(n => n.tag === 'button' && n.attrs.class === undefined && n.attrs['aria-expanded'] !== undefined)[0].fire('click');
  assert.ok(page.all(n => n.attrs?.class === 'detail').length === 1);
  const before = page.root.children[0];
  const [first, second] = friendsOf();
  feed(log, [{ ...first, spec: { ...first.spec, lastSyncAt: DAY + 5_000_000 } }, { ...second, spec: { ...second.spec, lastSyncAt: DAY + 6_000_000 } }], 'MODIFIED');
  assert.equal(page.root.children[0], before, '同一帧里，还没重画');
  await flush();
  assert.notEqual(page.root.children[0], before);
  assert.equal(page.all(n => n.attrs?.class === 'detail').length, 1, '展开的行仍展开');
  feed(log, friendsOf().slice(-1), 'DELETED');
  await flush();
  assert.ok(page.text().includes('1.30K'));
});

// 展开后的小节：标题 → 各行文字。
const sections = page => Object.fromEntries(page.all(n => n.attrs?.class === 'sect').map(n => [n.children[0].textContent, n.children[1].children.map(row => row.textContent)]));
const heads = page => page.all(n => n.tag === 'button' && n.attrs.class === 'bar-head');
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, reportedTurns: 0 };
const row = over => ({ start: DAY + 1000, person: '', agent: 'codex', service: null, asked: 'gpt-5', served: null, ...zero, ...over });
const service = 'coda://openai-responses/11111111-2222-3333-4444-555555555555';

test('型号：先显示前 5 个，「展开全部 N 个型号」看全部；所有型号行都能展开，展开后列请求来源（直连与服务接口分开标）', async t => {
  const many = Array.from({ length: 7 }, (_, i) => row({ asked: `plain-${i}`, input: 10 + i }));
  const layered = [row({ service, served: 'gpt-5-2025', input: 9000 }), row({ service, turns: 2, reportedTurns: 2 }), row({ asked: 'gpt-5-latest', served: 'gpt-5-2025', input: 1000 })];
  const { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [...layered, ...many] })]);
  const names = () => page.all(n => n.tag === 'span' && n.attrs.class === 'truncate').map(n => n.textContent);
  assert.deepEqual(names(), ['gpt-5-2025', 'plain-6', 'plain-5', 'plain-4', 'plain-3']);
  page.button('展开全部 8 个型号').fire('click');
  assert.equal(names().length, 8);
  assert.equal(page.button('展开全部 8 个型号'), undefined);
  assert.equal(heads(page).length, 8, '每个型号行都是展开按钮');
  assert.ok(heads(page).every(head => head.attrs['aria-expanded'] === 'false' && head.children[0].children.some(c => c.attrs?.class === 'chev')));
  assert.ok(!page.text().includes('openai-responses'));
  heads(page)[0].fire('click');
  assert.equal(heads(page)[0].attrs['aria-expanded'], 'true');
  assert.deepEqual(sections(page)['请求来源'], ['gpt-5openai-responses9.00K · ≈ $9.00 · 2 回合', 'gpt-5-latest直连1.00K · ≈ $1.00 · 0 回合']);
  assert.ok(!page.text().includes('11111111'));
  heads(page)[0].fire('click');
  assert.equal(page.all(n => n.attrs.class === 'mdetail').length, 0);
});

const facts = (page, node) => page.all(n => n.attrs?.class?.startsWith('facts'), node).map(n => n.textContent);
const headOf = (page, name, node) => page.all(n => n.attrs?.class === 'bar-head', node).find(head => head.children[0].children[0].textContent === name);

test('展开：回合、占比、缓存命中、四项明细（四色条与四列数值）、按 Agent 拆分；占比小于 0.1% 写 <0.1%，没有缓存读不写命中率', async t => {
  const opus = { asked: 'opus-5', served: 'opus-5' };
  const rows = [row({ ...opus, agent: 'claude', input: 100, output: 50, cacheRead: 800, cacheWrite: 50, turns: 3, reportedTurns: 3 }), row({ ...opus, agent: 'sub', input: 40, turns: 1, reportedTurns: 1 }), row({ ...opus, agent: '_', input: 10 }),
    row({ agent: 'claude', asked: 'tiny', served: 'tiny', input: 1 }), row({ agent: 'claude', asked: 'big', served: 'big', input: 99_000 })];
  const { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: rows })]);
  headOf(page, 'opus-5').fire('click');
  assert.deepEqual(facts(page), ['≈ $1.05 · 4 回合 · 占 1.0% · 缓存命中 80.0%']);
  const detail = page.all(n => n.attrs.class === 'mdetail')[0];
  assert.deepEqual(detail.children[1].children.map(span => span.attrs.class), ['c-input', 'c-output', 'c-cacheRead', 'c-cacheWrite'], '模型自己的四色堆叠条');
  assert.equal(detail.children[2].attrs.class, 'legend');
  assert.deepEqual(detail.children[2].children.map(c => c.textContent), ['输入150', '输出50', '缓存读800', '缓存写50']);
  assert.deepEqual(sections(page)['Agent'], ['claude1.00K · ≈ $1.00 · 3 回合', 'sub40 · ≈ $0.04 · 1 回合'], '兜底占位符 _ 不列');
  assert.ok(!('请求来源' in sections(page)) && !('设备' in sections(page)), '单一直连、单机：不列请求来源与设备');
  headOf(page, 'tiny').fire('click');
  assert.deepEqual(facts(page), ['≈ $1.05 · 4 回合 · 占 1.0% · 缓存命中 80.0%', '≈ <$0.01 · 0 回合 · 占 <0.1%']);
});

test('Claude 官方直连：served-only 与请求行（含恢复首轮的少量 Token）合成一项，展开不列重复同名的请求来源', async t => {
  const rows = [row({ asked: null, served: 'claude-opus-5-5', agent: 'claude', input: 900, cacheRead: 100 }), row({ asked: 'claude-opus-5-5', agent: 'claude', turns: 149, reportedTurns: 149 }), row({ asked: 'claude-opus-5-5', agent: 'claude', input: 3, turns: 1, reportedTurns: 1 })];
  const { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: rows })]);
  assert.equal(heads(page).length, 1);
  assert.equal(heads(page)[0].children[0].children[0].textContent, 'Opus 5.5', '型号行写短名');
  heads(page)[0].fire('click');
  assert.deepEqual(texts(page, 'mid secondary selectable'), ['claude-opus-5-5'], '展开后写完整型号名');
  assert.deepEqual(facts(page), ['≈ $1.00 · 150 回合 · 占 100.0% · 缓存命中 10.0%']);
  assert.deepEqual(Object.keys(sections(page)), ['Agent']);
});

test('「我」多台设备共用一个型号才列设备小节，好友榜展开不列设备；好友榜同样有回合、Agent 与四项明细', async t => {
  const solo = { ...bucket(DAY + 1500, 7), model: 'solo' };
  const { page } = await open(t, [stateOf(X, { author: A, friends: [B] }), stateOf(Y, { author: A, friends: [B] }),
    ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 1000), solo] }), ...usageOf(Y, { author: A, sourceId: 'y', buckets: [bucket(DAY + 2000, 300)] }), mirrorToday(X, B, 'phone', [bucket(DAY + 3000, 50)])]);
  const mineList = page.all(n => n.attrs.class === 'models')[0];
  headOf(page, 'opus', mineList).fire('click');
  assert.deepEqual(sections(page)['设备'], ['Mac1.00K · ≈ $1.00 · 1 回合', 'rig300 · ≈ $0.30 · 1 回合']);
  headOf(page, 'solo', mineList).fire('click');
  assert.equal(page.all(n => n.attrs.class === 'sect' && n.children[0].textContent === '设备').length, 1, '只有一台有用量的型号不列设备');
  page.all(n => n.tag === 'button' && n.attrs.class === undefined && n.attrs['aria-expanded'] !== undefined)[1].fire('click');
  headOf(page, 'opus', page.all(n => n.attrs.class === 'detail')[0]).fire('click');
  const friend = page.all(n => n.attrs.class === 'detail')[0];
  const detail = page.all(n => n.attrs.class === 'mdetail', friend)[0];
  assert.deepEqual(facts(page, friend), ['≈ $0.05 · 1 回合 · 占 100.0%']);
  assert.deepEqual(detail.children[2].children.map(c => c.textContent), ['输入50', '输出0', '缓存读0', '缓存写0']);
  assert.deepEqual(page.all(n => n.attrs.class === 'sect', friend).map(n => n.children[0].textContent), ['Agent']);
});

test('多个请求来源：直连与服务接口同列，无服务的项标「直连」，不同别名分开列', async t => {
  const rows = [row({ asked: null, served: 'claude-opus-5-5', agent: 'claude', input: 900 }), row({ asked: 'claude-opus-5-5', service, served: 'claude-opus-5-5', agent: 'claude', input: 50 }), row({ asked: 'opus', served: 'claude-opus-5-5', agent: 'claude', input: 5, turns: 1, reportedTurns: 1 })];
  const { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: rows })]);
  heads(page)[0].fire('click');
  assert.deepEqual(sections(page)['请求来源'], ['claude-opus-5-5直连900 · ≈ $0.90 · 0 回合', 'claude-opus-5-5openai-responses50 · ≈ $0.05 · 0 回合', 'opus直连5 · ≈ <$0.01 · 1 回合']);
});

test('外来文字只经文本渲染：只带服务的行显示接口种类名，名字里的控制字符在显示时清洗；展开后 Agent 与设备名同样清洗', async t => {
  const local = [{ ...row({ service: 'coda://openai-responses/11111111-2222-3333-4444-555555555555', asked: null, input: 900, turns: 1, reportedTurns: 1 }) }, row({ asked: 'gpt‮-5', input: 100, agent: 'ag‮ent' })];
  const { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: local })]);
  const names = page.all(n => n.tag === 'span' && n.attrs.class === 'truncate').map(n => n.textContent);
  assert.ok(names.includes('openai-responses') && names.includes('gpt -5'), names.join('|'));
  assert.equal(heads(page).length, 2, '所有型号行都能点开');
  heads(page).find(head => head.textContent.startsWith('gpt -5')).fire('click');
  assert.deepEqual(sections(page)['Agent'], ['ag ent100 · ≈ $0.10 · 0 回合']);
  assert.ok(!sections(page)['请求来源'], '单一直连：不列请求来源');
});

test('watch 失败：写一行原因，不留空白页', async t => {
  mock.timers.enable({ apis: ['Date'], now: NOW });
  t.after(() => mock.timers.reset());
  const host = fakeCoda();
  const page = await openPage(t, 'plugins/token-board/view/app.mjs', host.coda);
  host.reject(new Error('forbidden'));
  await flush();
  assert.ok(page.text().includes('读不到记录：forbidden'));
});

test('关了分享、撤回没完成：页脚写「还没撤回完」和原因（出错的写明哪台）；撤完了页脚什么都不写', async t => {
  const unfinished = '已关闭分享，已发布的记录还没撤回完：';
  const off = withdrawal => stateOf(X, { author: A, share: false, syncState: 'disabled', withdrawal });
  let { page } = await open(t, [off({ state: 'needs_cert', error: null })]);
  assert.deepEqual(texts(page, 'foot'), [`${unfinished}等代签证书续签`]);
  assert.equal(page.all(n => n.attrs?.class === 'warn').length, 1);
  ({ page } = await open(t, [off({ state: 'queued', error: null })]));
  assert.ok(texts(page, 'foot')[0].startsWith(unfinished) && !page.text().includes('好友看不到'));
  ({ page } = await open(t, [stateOf(X, { author: A, share: false, syncState: 'disabled' }), stateOf(Y, { author: A, share: false, syncState: 'disabled', withdrawal: { state: 'error', error: '未安装或未启用好友插件，无法撤回好友可见记录' } })]));
  assert.deepEqual(texts(page, 'foot'), [`rig ${unfinished}未安装或未启用好友插件，无法撤回好友可见记录`]);
  ({ page } = await open(t, [off(null)]));
  assert.deepEqual(texts(page, 'foot'), []);
  assert.ok(!page.text().includes('好友看不到'));
});

test('展开：总数大于 0 而该型号只有回合（0 Token）时占比写 0%', async t => {
  const { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [row({ agent: 'claude', asked: 'big', served: 'big', input: 100 }), row({ agent: 'claude', asked: 'idle', turns: 2, reportedTurns: 2 })] })]);
  headOf(page, 'idle').fire('click');
  assert.deepEqual(facts(page), ['≈ $0 · 2 回合 · 占 0%']);
});

// ——— 趋势图：「我」卡片和好友榜之间，每人一条累计 Token 折线 ———

const HOUR = 3_600_000;
const svgOf = page => page.all(n => n.tag === 'svg')[0];
const groups = page => page.all(n => n.attrs?.class === 'line');
const rowsOf = page => page.all(n => n.attrs?.class?.startsWith('row'));
const dotsIn = (page, row) => page.all(n => n.attrs?.class === 'dot', row);
const rowButton = (page, index) => rowsOf(page)[index].children[0];
const strokes = page => groups(page).map(g => g.children[0].style.stroke);
const D = `ed25519:${'d'.repeat(64)}`;
const friendBoard = (extra = []) => [stateOf(X, { author: A, friends: [B, C], lastSyncAt: DAY + HOUR }),
  ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 1000)] }), ...usageOf(Y, { author: A, sourceId: 'y', buckets: [bucket(DAY + 3 * HOUR + 60_000, 300)] }),
  mirrorToday(X, B, 'phone', [bucket(DAY + 2 * HOUR, 50)]), mirrorToday(X, C, 'tab', [bucket(DAY + HOUR, 2000)]), ...extra];

test('趋势图：在「我」卡片与好友榜之间，标题「今天累计」，每人一条线、末端一个圆点，「我」在最上层、线更粗；线的颜色和榜单行的色点一致', async t => {
  const { page } = await open(t, friendBoard());
  const sections = page.all(n => n.tag === 'section').map(n => n.children[0].textContent.split(' ·')[0]);
  assert.deepEqual(sections, ['我', '今天累计', '好友榜添加好友']);
  assert.equal(svgOf(page).attrs.viewBox, '0 0 360 200');
  assert.equal(svgOf(page).attrs.width, '100%');
  assert.equal(groups(page).length, 3);
  assert.ok(groups(page).every(g => g.children.length === 2 && g.children[0].tag === 'polyline' && g.children[1].tag === 'circle'), '折线加末端圆点');
  const rows = rowsOf(page);
  assert.deepEqual(rows.map(row => dotsIn(page, row).length), [1, 1, 1]);
  const [c, me, b] = rows.map(row => dotsIn(page, row)[0].style.background);
  assert.ok(me.startsWith('var(--coda-accent'), '「我」用强调色');
  assert.ok(c.startsWith('var(--coda-orange') && b.startsWith('var(--coda-green'), '好友按榜单顺序从色板里取（榜单顺序：C 2.00K、我 1.30K、B 50）');
  assert.deepEqual(strokes(page), [c, b, me], '线与色点同色；「我」最后画，在最上层');
  assert.deepEqual(groups(page).map(g => g.children[1].style.fill), [c, b, me], '末端圆点同色');
  assert.deepEqual(groups(page).map(g => g.children[0].attrs['stroke-width']), ['1.8', '1.8', '2.5']);
  assert.equal(groups(page).every(g => g.attrs.opacity === undefined), true);
});

test('趋势图：每条线对应一个榜单行：「我」那行含经镜像收到的同作者别的设备，线的终点按这一行算，点这一行突出它自己的线', async t => {
  const { page } = await open(t, [stateOf(X, { author: A, friends: [B] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 1000)] }),
    mirrorToday(Y, A, 'tablet', [bucket(DAY + 2 * HOUR, 300)]), mirrorToday(X, B, 'phone', [bucket(DAY + HOUR, 50)])]);
  assert.deepEqual(texts(page, 'ylabel').at(-1), '1.50K', '最高的线是「我」那一行的 1.30K，不是本机合计 1.00K');
  assert.ok(page.text().includes('1.00K'), '「我」卡片仍是本机合计');
  assert.equal(groups(page).length, 2);
  rowButton(page, 1).fire('click');   // B：第 2 行
  assert.deepEqual(groups(page).map(g => g.attrs.opacity), [undefined, '0.18']);
});

test('趋势图：榜单前 8 位和「我」才画线；色板用完循环；没画线的行也没有色点', async t => {
  const authors = Array.from({ length: 10 }, (_, i) => `ed25519:${'123456789d'[i].repeat(64)}`);
  const entries = [stateOf(X, { author: A, friends: authors }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 5)] }),
    ...authors.map((author, i) => mirrorToday(X, author, `p${i}`, [bucket(DAY + 1000, 1000 - i * 10)]))];
  const { page } = await open(t, entries);
  const rows = rowsOf(page);
  assert.equal(rows.length, 11);
  assert.equal(groups(page).length, 9, '榜单前 8 位的好友加「我」');
  const dots = rows.map(row => dotsIn(page, row).map(d => d.style.background.replace(/^var\(--coda-(\w+),.*/, '$1')));
  assert.deepEqual(dots.map(d => d[0] ?? null), ['orange', 'green', 'pink', 'purple', 'teal', 'orange', 'green', 'pink', null, null, 'accent'], '前 8 位好友轮着取色，「我」是强调色');
  assert.deepEqual(strokes(page), [...rows.slice(0, 8).map(row => dotsIn(page, row)[0].style.background), dotsIn(page, rows[10])[0].style.background]);
});

test('趋势图：y 轴 3～5 条横向网格，刻度用 Token 格式；x 轴今天写 0、6、12、18、24；所有人都没有用量不画图，只有「我」也照常画', async t => {
  const { page } = await open(t, friendBoard());
  const grid = page.all(n => n.attrs?.class === 'grid');
  assert.ok(grid.length >= 3 && grid.length <= 5);
  assert.deepEqual(texts(page, 'ylabel'), ['0', '500', '1.00K', '1.50K', '2.00K']);
  assert.deepEqual(texts(page, 'xlabel'), ['0', '6', '12', '18', '24']);
  assert.equal(page.all(n => n.tag === 'h2' && n.textContent === '今天累计').length, 1);
  for (const entries of [[], [stateOf(X, { author: A, friends: [B] })], friendBoard().slice(0, 1)]) {
    const none = await open(t, entries);
    assert.equal(svgOf(none.page), undefined);
    assert.ok(!none.page.text().includes('今天累计'));
    assert.deepEqual(none.page.all(n => n.attrs?.class === 'dot'), []);
  }
  const alone = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: mac })]);
  assert.equal(groups(alone.page).length, 1);
  assert.equal(groups(alone.page)[0].children[0].attrs['stroke-width'], '2.5');
});

test('趋势图：点榜单一行，明细照旧展开，同时突出这个人的线、其他线变淡（0.18）；再点取消；展开与突出在重画后保留', async t => {
  const { page, log } = await open(t, friendBoard());
  const opacity = () => groups(page).map(g => g.attrs.opacity);
  rowButton(page, 2).fire('click');   // B：第 3 行
  assert.equal(page.all(n => n.attrs?.class === 'detail').length, 1, '明细照旧展开');
  assert.deepEqual(opacity(), ['0.18', undefined, '0.18'], '只有 B 的线（画在第 2 位）不变淡');
  feed(log, friendBoard().slice(0, 1), 'MODIFIED');
  await flush();
  assert.deepEqual(opacity(), ['0.18', undefined, '0.18'], '重画后仍突出');
  assert.equal(page.all(n => n.attrs?.class === 'detail').length, 1);
  rowButton(page, 1).fire('click');   // 换成「我」
  assert.deepEqual(opacity(), ['0.18', '0.18', undefined]);
  rowButton(page, 1).fire('click');
  assert.deepEqual(opacity(), [undefined, undefined, undefined], '再点一次取消突出');
});

test('趋势图：按下或移动出现竖线和浮层（时刻、各人按 Token 从大到小、色点同线色），松手、指针离开、取消都收起；图区设 touch-action: pan-y', async t => {
  const { page } = await open(t, friendBoard());
  const svg = svgOf(page), tip = () => page.all(n => n.attrs?.class === 'tip')[0], cursor = () => page.all(n => n.attrs?.class === 'cursor')[0];
  assert.equal(svg.style.touchAction, 'pan-y');
  assert.equal(tip().style.display, 'none');
  assert.equal(cursor().style.display, 'none');
  const names = rowsOf(page).map(row => page.all(n => n.attrs?.class === 'truncate', row)[0].textContent);   // C、我、B
  const rowsIn = () => page.all(n => n.attrs?.class === 'tip-row', tip()).map(row => [row.children[1].textContent, row.children[2].textContent]);
  svg.fire('pointerdown', { clientX: 80 });   // 03:00 的桶
  assert.notEqual(tip().style.display, 'none');
  assert.notEqual(cursor().style.display, 'none');
  assert.equal(tip().children[0].textContent, '03:00');
  assert.deepEqual(rowsIn(), [[names[0], '2.00K'], ['我', '1.30K'], [names[2], '50']]);
  assert.deepEqual(page.all(n => n.attrs?.class === 'dot', tip()).map(d => d.style.background), [strokes(page)[0], strokes(page)[2], strokes(page)[1]]);
  assert.equal(cursor().attrs.x1, cursor().attrs.x2);
  svg.fire('pointermove', { clientX: 60 });   // 01:30 的桶
  assert.equal(tip().children[0].textContent, '01:30');
  assert.deepEqual(rowsIn(), [[names[0], '2.00K'], ['我', '1.00K'], [names[2], '0']]);
  svg.fire('pointerup');
  assert.equal(tip().style.display, 'none');
  assert.equal(cursor().style.display, 'none');
  for (const end of ['pointercancel', 'pointerleave']) {
    svg.fire('pointermove', { clientX: 200 });
    assert.notEqual(tip().style.display, 'none');
    svg.fire(end);
    assert.equal(tip().style.display, 'none', end);
    assert.equal(cursor().style.display, 'none', end);
  }
  svg.fire('pointermove', { clientX: 5000 });
  assert.equal(tip().children[0].textContent, '04:00', '拖到图外取最后一个桶（到现在为止）');
});

test('趋势图：跟着顶栏分段切换，标题和横轴随之变；近 7 天、近 30 天的浮层写 MM-DD，横轴首日、中间、「今天」', async t => {
  const { page, log } = await open(t, friendBoard());
  log.handlers.header({ id: '7d' });
  await flush();
  assert.equal(page.all(n => n.tag === 'h2' && n.textContent === '近 7 天累计').length, 1);
  assert.deepEqual(texts(page, 'xlabel'), ['11-14', '11-17', '今天']);
  assert.equal(groups(page).length, 3);
  svgOf(page).fire('pointerdown', { clientX: 5000 });
  assert.equal(page.all(n => n.attrs?.class === 'tip')[0].children[0].textContent, '11-20');
  assert.deepEqual(page.all(n => n.attrs?.class === 'tip-row').map(row => row.children[2].textContent), ['2.00K', '1.30K', '50']);
  log.handlers.header({ id: '30d' });
  await flush();
  assert.equal(page.all(n => n.tag === 'h2' && n.textContent === '近 30 天累计').length, 1);
  assert.deepEqual(texts(page, 'xlabel'), ['10-22', '11-05', '今天']);
  log.handlers.header({ id: 'today' });
  await flush();
  assert.equal(page.all(n => n.tag === 'h2' && n.textContent === '今天累计').length, 1);
  assert.deepEqual(texts(page, 'xlabel'), ['0', '6', '12', '18', '24']);
});

test('趋势图：今天的横轴是当地零点到次日零点，夏令时切换日是 23 或 25 小时；折线、游标、钟点刻度同一个坐标映射', async t => {
  const saved = process.env.TZ;
  t.after(() => { if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved; });
  process.env.TZ = 'America/New_York';
  // [当地零点, 现在, 月份, 当地 6 点和 12 点离零点几小时, 全天几小时]
  for (const [midnight, now, month, sixAt, noonAt, hours] of [[Date.UTC(2026, 2, 8, 5), Date.UTC(2026, 2, 8, 20), '2026-03', 5, 11, 23], [Date.UTC(2026, 10, 1, 4), Date.UTC(2026, 10, 1, 20), '2026-11', 7, 13, 25]]) {
    const six = bucket(midnight + sixAt * HOUR, 500);   // 当地 6:00 的用量，落在第 2 * sixAt 个半点桶
    const { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [six, bucket(midnight + HOUR, 100)], now, month })], { now });
    const x = f => (40 + f * 306).toFixed(1);
    const labelX = Object.fromEntries(page.all(n => n.attrs?.class === 'xlabel').map(n => [n.textContent, n.attrs.x]));
    assert.deepEqual(labelX, { 0: x(0), 6: x(sixAt / hours), 12: x(noonAt / hours), 18: x((noonAt + 6) / hours), 24: x(1) }, `${hours} 小时的一天`);
    const points = groups(page)[0].children[0].attrs.points.split(' ').map(point => point.split(',')[0]);
    assert.equal(points[2 * sixAt], labelX[6], '当地 6 点的桶和「6」刻度在同一个位置');
    svgOf(page).fire('pointerdown', { clientX: Number(labelX[6]) });
    assert.equal(page.all(n => n.attrs?.class === 'tip')[0].children[0].textContent, '06:00');
    assert.equal(page.all(n => n.attrs?.class === 'cursor')[0].attrs.x1, labelX[6], '游标也落在同一处');
  }
});

// ---- 幸运尾号的统一昵称样式（coda-view://lib/v1/accord-name.js，由 test/coda-view-loader.mjs 映射到契约实现；先画后加载的升级见 view-accord-name-late.test.mjs） ----
// 昵称都是 sakura，尾号末 4 位依次 8888（曜金）、6666（铂银）、0000（寒霜）；GOLD_2 与 GOLD 撞号，撞号后各扩到 5 位（#38888、#48888），后缀保留。
const key28 = tail => `ed25519:24005142202c7fffffffffffffffffffffffffffffffffffffffffff${tail}`;
const GOLD = key28('00000ae8'), GOLD_2 = key28('000031f8'), SILVER = key28('0000023a'), FROST = key28('00000f40'), PLAIN = 'ed25519:66c8aec217cac5fa9829e4e314c2dfe6f3b3710cbf2c4b4df462c333565b4e27';
const LUCKY = identityTitles([GOLD, GOLD_2, SILVER, FROST, PLAIN]);
const styled = (page, node) => page.all(n => n.attrs['data-accord-style'] !== undefined, node).map(n => [n.textContent, n.attrs['data-accord-style']]);
const luckyBoard = () => [stateOf(X, { author: GOLD, friends: [SILVER, FROST, PLAIN, GOLD_2] }), ...usageOf(X, { author: GOLD, sourceId: 'x', buckets: [bucket(DAY + 1000, 1000)] }),
  ...[[SILVER, 400], [FROST, 300], [PLAIN, 200], [GOLD_2, 100]].map(([author, input]) => mirrorToday(X, author, `s-${input}`, [bucket(DAY + HOUR, input)]))];

test('榜单行与趋势浮层按尾号套统一昵称样式：8888 曜金、6666 铂银、0000 寒霜、其余标准，撞号扩位保留后缀；本人同款尾号生效，「我」标记不变，单一本人的「我」保持纯文字', async t => {
  const { page } = await open(t, luckyBoard());
  await flush();
  assert.match(LUCKY.get(GOLD), /#38888$/);
  assert.match(LUCKY.get(GOLD_2), /#48888$/);
  const rows = rowsOf(page);
  const expected = [[GOLD, 'gold'], [SILVER, 'silver'], [FROST, 'frost'], [PLAIN, 'standard'], [GOLD_2, 'gold']];
  assert.deepEqual(rows.map(row => styled(page, row)), expected.map(([author, style]) => [[LUCKY.get(author), style]]));
  assert.ok(rows.every(row => page.all(n => n.attrs?.class === 'truncate', row).length === 1), '单行省略的容器还在');
  assert.equal(rows[0].attrs.class, 'row me');
  assert.deepEqual(page.all(n => n.attrs?.class === 'tag').map(n => [n.textContent, styled(page, n)]), [['我', []]]);
  svgOf(page).fire('pointerdown', { clientX: 5000 });
  const tipRows = page.all(n => n.attrs?.class === 'tip-row');
  assert.deepEqual(tipRows.map(row => row.children[1].textContent), ['我', ...[SILVER, FROST, PLAIN, GOLD_2].map(author => LUCKY.get(author))], '浮层的文字不变');
  assert.deepEqual(tipRows.map(row => styled(page, row)), [[], [[LUCKY.get(SILVER), 'silver']], [[LUCKY.get(FROST), 'frost']], [[LUCKY.get(PLAIN), 'standard']], [[LUCKY.get(GOLD_2), 'gold']]], '本人的「我」纯文字，好友按尾号');
});

test('浮层里本人有两个身份时都写昵称，同款尾号同样生效；没有好友身份时「我」纯文字，没有昵称节点', async t => {
  const { page } = await open(t, [stateOf(X, { author: GOLD, friends: [PLAIN] }), stateOf(Y, { author: SILVER, friends: [PLAIN] }), ...usageOf(X, { author: GOLD, sourceId: 'x', buckets: mac }), ...usageOf(Y, { author: SILVER, sourceId: 'y', buckets: rig }),
    mirrorToday(X, PLAIN, 'phone', [bucket(DAY + 3000, 50)])]);
  await flush();
  const names = identityTitles([GOLD, SILVER, PLAIN]), expected = [[[names.get(GOLD), 'gold']], [[names.get(SILVER), 'silver']], [[names.get(PLAIN), 'standard']]];
  assert.deepEqual(rowsOf(page).map(row => styled(page, row)), expected);
  assert.equal(page.all(n => n.attrs?.class === 'tag').length, 2);
  svgOf(page).fire('pointerdown', { clientX: 5000 });
  assert.deepEqual(page.all(n => n.attrs?.class === 'tip-row').map(row => styled(page, row)), expected);
  const alone = await open(t, [stateOf(X), ...usageOf(X, { author: null, sourceId: 'x', buckets: mac })]);
  await flush();
  svgOf(alone.page).fire('pointerdown', { clientX: 5000 });
  assert.deepEqual(alone.page.all(n => n.attrs?.class === 'tip-row').map(row => row.children[1].textContent), ['我']);
  assert.deepEqual(styled(alone.page, alone.page.root), []);
});

test('昵称节点只认字符串形式的合法公钥：合法公钥套样式，数组包着的公钥、非公钥字符串保持纯文字', async t => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = { head: new FakeNode('head'), createElement: tag => new FakeNode(tag) };
  t.after(() => { if (saved) Object.defineProperty(globalThis, 'document', saved); else delete globalThis.document; });
  const { accordName, loadAccordName } = await import('../../../plugins/token-board/view/accord-name.mjs');
  await new Promise(resolve => loadAccordName(resolve));
  const style = author => accordName({ author, title: 'x' }).attrs['data-accord-style'];
  assert.equal(style(GOLD), 'gold');
  assert.equal(style([GOLD]), undefined);
  assert.equal(style('ed25519:xyz'), undefined);
});

// ——— 和好友之间的借用 ———
const { lendingBody, lendingMap, lendingParts } = await import('../../../plugins/token-board/lib/lending.mjs');
const RUNTIME = 'b0000000-0000-4000-8000-000000000001', MINE = 'c0000000-0000-4000-8000-000000000002';
let lendingCount = 0;
// X 上的借用：借 B 的 Claude（agent claude，opus，500 Token、2 回合），借给 B 的 Codex（agent claude，opus，200 Token、1 回合，额度 20 轮、累计 100 轮）。
function lendingOfX({ complete = true, lent = 200 } = {}) {
  const map = lendingMap([{ local: true, status: {
    lent: [{ authorizationId: 'g-1', friend: B, subject: 'rootAuthor', agent: 'x', agentId: 'claude', title: 'Codex', quota: { from: DAY, to: DAY + 7 * 86_400_000, limit: 20, totalLimit: 100 } }],
    borrowed: [{ providerId: RUNTIME, authorizationId: 'a', friend: B, agent: 'claude', title: 'Claude', available: true }] } }]);
  const fact = over => ({ providerId: RUNTIME, executionId: `e-${++lendingCount}`, authorizationId: 'a', startedAt: DAY + 1000, endedAt: DAY + 2000, state: 'completed',
    usage: { asked: 'opus', input: 250 }, ...over });
  const [body] = lendingParts(lendingBody([fact(), fact(), fact({ providerId: MINE, authorizationId: 'g-1', usage: { asked: 'opus', input: lent } })], map, { now: NOW, complete }));
  return { owner: X.id, location: X.name, local: true, id: `lending-x-${lendingCount}`, version: '1', spec: { record: 'lending', body } };
}

test('借用：「我」卡片底部一行借入、借出；展开好友那行按授权列我和 TA 之间的（带额度条），展开「我」那行按好友列；合计不变', async t => {
  const { page } = await open(t, friendsOf(lendingOfX()));
  assert.deepEqual(texts(page, 'mine-lend num'), ['借自 1 位好友 500（已计入）借给 1 位好友 200（计入好友）']);
  const rows = page.all(n => n.attrs?.class?.startsWith('row'));
  assert.ok(rows[0].textContent.includes('1.30K'), '我的合计不因借用改变');
  rows[1].children[0].fire('click');
  const friendBlock = page.all(n => n.attrs?.class === 'lend')[0];
  const lines = page.all(n => n.attrs?.class === 'lend-row', friendBlock).map(n => n.textContent);
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('TA 借给我') && lines[0].includes('500') && lines[0].includes('2 回合') && lines[0].includes('Claude'));
  assert.ok(lines[1].startsWith('我借给 TA') && lines[1].includes('200') && lines[1].includes('额度 1/20 轮') && lines[1].includes('累计 1/100 轮'), lines[1]);
  assert.equal(page.all(n => n.attrs?.class === 'qbar', friendBlock).length, 1);
  assert.equal(page.all(n => n.attrs?.class === 'lend-hint', friendBlock).length, 0, '读全了不写说明小字');
  rows[0].children[0].fire('click');
  const mineBlock = page.all(n => n.attrs?.class === 'lend')[0];
  assert.deepEqual(page.all(n => n.attrs?.class?.startsWith('dir'), mineBlock).map(n => n.textContent.split(' ')[0]), ['借自', '借给']);
});

test('借用：型号明细把借用的部分从原 Agent 行里拆出来，两行合计等于原小计；榜单上「我」那行不拆', async t => {
  const { page } = await open(t, friendsOf(lendingOfX()));
  // 「我」卡片：opus 1.00K（X 的 1000 加上 Y 的 300 之外，X 上 claude 的 1000 里有 500 是借来的）。
  headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
  const agents = sections(page)['Agent'];
  assert.equal(agents.length, 2, agents.join('|'));
  assert.ok(agents[0].startsWith('claude800'), agents[0]);
  assert.ok(agents[1].startsWith('Claude') && agents[1].includes('借自') && agents[1].includes('500'), agents[1]);
  // 好友 B 那行：TA 的 opus 只有 50，不够拆出借我的 200，就不列借用行，原小计不变。
  const rows = page.all(n => n.attrs?.class?.startsWith('row'));
  rows[1].children[0].fire('click');
  const friend = page.all(n => n.attrs.class === 'detail')[0];
  headOf(page, 'opus', friend).fire('click');
  const opened = page.all(n => n.attrs.class === 'detail')[0];   // 点开后整页重画，重新取
  const friendAgents = page.all(n => n.attrs?.class === 'sect', opened).map(n => n.children[1].children.map(row => row.textContent));
  assert.deepEqual(friendAgents, [['claude50 · ≈ $0.05 · 1 回合']]);
});

test('借用：好友那行的型号明细拆出 TA 借我的，两行合计等于 TA 原来的小计', async t => {
  const { page } = await open(t, friendsOf(lendingOfX({ lent: 30 })));
  page.all(n => n.attrs?.class?.startsWith('row'))[1].children[0].fire('click');
  headOf(page, 'opus', page.all(n => n.attrs.class === 'detail')[0]).fire('click');
  const opened = page.all(n => n.attrs.class === 'detail')[0];
  const agents = page.all(n => n.attrs?.class === 'sect', opened).map(n => n.children[1].children.map(row => row.textContent))[0];
  assert.equal(agents.length, 2, agents.join('|'));
  assert.ok(agents[0].startsWith('claude20 · ') && agents[0].includes('0 回合'), agents[0]);
  assert.ok(agents[1].startsWith('Codex') && agents[1].includes('借自我') && agents[1].includes('30 · ') && agents[1].includes('1 回合'), agents[1]);
});

test('借用：执行记录没读全时写明数字可能偏少，额度读数写「?」、不画额度条', async t => {
  const { page } = await open(t, friendsOf(lendingOfX({ complete: false })));
  assert.match(texts(page, 'mine-lend num')[0], /没读全/);
  page.all(n => n.attrs?.class?.startsWith('row'))[1].children[0].fire('click');
  const block = page.all(n => n.attrs?.class === 'lend')[0];
  assert.match(block.textContent, /额度 \?\/20 轮/);
  assert.equal(page.all(n => n.attrs?.class === 'qbar', block).length, 0);
});

test('借用：两个本人身份时榜单上「我」那行不列借用，按好友的明细在「我」卡片底部点开看', async t => {
  const { page } = await open(t, [...friendsOf(lendingOfX()), stateOf(Y, { author: C, friends: [B] }), ...usageOf(Y, { author: C, sourceId: 'y2', buckets: [bucket(DAY + 2500, 10)] })]);
  assert.equal(page.all(n => n.attrs?.class === 'row me').length, 2, '两个本人身份');
  for (let i = 0; i < 2; i++) page.all(n => n.attrs?.class === 'row me')[i].children[0].fire('click');
  assert.equal(page.all(n => n.attrs?.class === 'detail').length, 2);
  assert.equal(page.all(n => n.attrs?.class === 'lend').length, 0, '分不出归哪个本人身份，「我」那几行不列');
  page.all(n => n.tag === 'button' && n.attrs?.class === 'mine-lend num')[0].fire('click');
  const open_ = page.all(n => n.attrs?.class === 'lend open')[0];
  assert.deepEqual(page.all(n => n.attrs?.class?.startsWith('dir'), open_).map(n => n.textContent.split(' ')[0]), ['借自', '借给']);
});

test('借用：Agent 行有一项不够减（用量桶与执行记录对不齐）就不拆，原小计原样', async t => {
  // B 的 opus 只有输入 50；借我的那一轮报了 30 输出：输出那一项不够减，不拆。
  const map = lendingMap([{ local: true, status: { lent: [{ authorizationId: 'g-1', friend: B, subject: 'rootAuthor', agent: 'x', agentId: 'claude', title: 'Codex' }], borrowed: [] } }]);
  const [body] = lendingParts(lendingBody([{ providerId: MINE, executionId: 'odd', authorizationId: 'g-1', startedAt: DAY + 1000, endedAt: DAY + 2000, state: 'completed', usage: { asked: 'opus', output: 30 } }], map, { now: NOW }));
  const { page } = await open(t, friendsOf({ owner: X.id, location: X.name, local: true, id: 'lending-odd', version: '1', spec: { record: 'lending', body } }));
  page.all(n => n.attrs?.class?.startsWith('row'))[1].children[0].fire('click');
  headOf(page, 'opus', page.all(n => n.attrs.class === 'detail')[0]).fire('click');
  const opened = page.all(n => n.attrs.class === 'detail')[0];
  assert.deepEqual(page.all(n => n.attrs?.class === 'sect', opened).map(n => n.children[1].children.map(row => row.textContent)), [['claude50 · ≈ $0.05 · 1 回合']]);
});

test('借用：全是借来的、一轮含 Haiku 首项与 Opus asked 的多模型：Opus 与 Haiku 都拆出借用行，Agent 一节不残留裸 claude 行', async t => {
  const row = (start, over) => ({ start, agent: 'claude', model: undefined, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, reportedTurns: 0, ...over });
  const mine = [row(DAY + 1000, { asked: 'claude-opus-5-5', served: null, turns: 1, reportedTurns: 1 }), row(DAY + 1000, { asked: 'claude-opus-5-5', served: 'claude-opus-5-5', input: 100, output: 20 }),
    row(DAY + 1000, { served: 'claude-haiku-5-5', input: 20, output: 5 })];
  const map = lendingMap([{ local: true, status: { lent: [], borrowed: [{ providerId: RUNTIME, authorizationId: 'a', friend: B, agent: 'claude', title: 'Claude', available: true }] } }]);
  const [body] = lendingParts(lendingBody([{ providerId: RUNTIME, executionId: 'multi', authorizationId: 'a', startedAt: DAY + 1000, endedAt: DAY + 2000, state: 'completed',
    usage: { breakdown: [{ served: 'claude-haiku-5-5', input: 20, output: 5 }, { asked: 'claude-opus-5-5', served: 'claude-opus-5-5', input: 100, output: 20 }] } }], map, { now: NOW }));
  const entries = [stateOf(X, { author: A, friends: [B] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: mine }), { owner: X.id, location: X.name, local: true, id: 'lending-multi', version: '1', spec: { record: 'lending', body } }];
  for (const [model, tokensText, turns] of [['Opus 5.5', '120', '1 回合'], ['Haiku 5.5', '25', '0 回合']]) {
    const { page } = await open(t, entries);
    headOf(page, model, page.all(n => n.attrs.class === 'models')[0]).fire('click');
    const agents = sections(page)['Agent'];
    assert.equal(agents.length, 1, `${model}：${agents.join('|')}`);
    assert.ok(agents[0].startsWith('Claude') && agents[0].includes('借自') && agents[0].includes(tokensText) && agents[0].includes(turns), agents[0]);
  }
});

test('借用：没读全、这个时间窗里又没有借用时，「我」卡片底部照样写明没读全', async t => {
  const map = lendingMap([]);
  const [body] = lendingParts(lendingBody([], map, { now: NOW, complete: false }));
  const { page } = await open(t, friendsOf({ owner: X.id, location: X.name, local: true, id: 'lending-partial', version: '1', spec: { record: 'lending', body } }));
  assert.match(texts(page, 'mine-lend num')[0], /没读全/);
  for (const row of page.all(n => n.attrs?.class?.startsWith('row'))) row.children[0].fire('click');
  assert.equal(page.all(n => n.attrs?.class === 'lend').length, 0);
});

test('借用：执行记录没报型号的不写 unknown，只列认得出的型号；展开「我」卡片底部的明细也没有说明小字', async t => {
  const map = lendingMap([{ local: true, status: { lent: [], borrowed: [{ providerId: RUNTIME, authorizationId: 'a', friend: B, agent: 'claude', title: 'Antigravity', available: true }] } }]);
  const facts = [{ providerId: RUNTIME, executionId: 'u-1', authorizationId: 'a', startedAt: DAY + 1000, endedAt: DAY + 2000, state: 'completed', usage: { input: 900 } },
    { providerId: RUNTIME, executionId: 'u-2', authorizationId: 'a', startedAt: DAY + 1000, endedAt: DAY + 2000, state: 'completed', usage: { asked: 'opus', input: 10 } }];
  const [body] = lendingParts(lendingBody(facts, map, { now: NOW }));
  const { page } = await open(t, friendsOf({ owner: X.id, location: X.name, local: true, id: 'lending-unknown', version: '1', spec: { record: 'lending', body } }));
  page.all(n => n.attrs?.class?.startsWith('row'))[1].children[0].fire('click');
  const note = page.all(n => n.attrs?.class === 'note')[0].textContent;
  assert.ok(note.startsWith('Antigravity') && !note.includes('unknown'), note);
  page.all(n => n.tag === 'button' && n.attrs?.class === 'mine-lend num')[0].fire('click');
  assert.equal(page.all(n => n.attrs?.class === 'lend-hint').length, 0);
});

test('借用：借用行的金额和榜单行同一种写法：全部计价「≈ $x」，部分未计价「≈ $x · <Token> 未计价」，全部未计价「未计价」', async t => {
  const map = lendingMap([{ local: true, status: { lent: [], borrowed: [
    { providerId: RUNTIME, authorizationId: 'all', friend: B, agent: 'claude', title: '全计价', available: true },
    { providerId: RUNTIME, authorizationId: 'part', friend: B, agent: 'claude', title: '部分', available: true },
    { providerId: RUNTIME, authorizationId: 'none', friend: B, agent: 'claude', title: '没型号', available: true }] } }]);
  const run = (grant, usage) => ({ providerId: RUNTIME, executionId: `p-${grant}-${Math.random()}`, authorizationId: grant, startedAt: DAY + 1000, endedAt: DAY + 2000, state: 'completed', usage });
  const [body] = lendingParts(lendingBody([run('all', { asked: 'opus', input: 100 }), run('part', { asked: 'opus', input: 100 }), run('part', { input: 40 }), run('none', { input: 30 })], map, { now: NOW }));
  const { page } = await open(t, friendsOf({ owner: X.id, location: X.name, local: true, id: 'lending-price', version: '1', spec: { record: 'lending', body } }));
  page.all(n => n.attrs?.class?.startsWith('row'))[1].children[0].fire('click');
  const lines = Object.fromEntries(page.all(n => n.attrs?.class === 'lend-row').map(n => [n.children[3].textContent.split(' · ')[0], n.children[2].textContent]));
  assert.equal(lines['全计价'], '100 · ≈ $0.10 · 1 回合');
  assert.equal(lines['部分'], '140 · ≈ $0.10 · 40 未计价 · 2 回合');
  assert.equal(lines['没型号'], '30 · 未计价 · 1 回合');
  // 窄屏可折行：各项各自一段不折行，段与段之间可以折到下一行。
  const mixed = page.all(n => n.attrs?.class === 'lend-row').find(n => n.children[3].textContent.startsWith('部分')).children[2];
  const parts = page.all(n => n.attrs?.class === 'part', mixed);
  assert.deepEqual(parts.map(n => n.textContent), ['140', '≈ $0.10', '40 未计价', '2 回合']);
  assert.equal(mixed.textContent, '140 · ≈ $0.10 · 40 未计价 · 2 回合', '段与段之间是可折行的空格');
});

test('借用：没有借用记录时页面和以前一样，没有借用块、没有小字、型号明细没有借用行', async t => {
  const { page } = await open(t, friendsOf());
  assert.deepEqual(texts(page, 'mine-lend num'), []);
  for (const row of page.all(n => n.attrs?.class?.startsWith('row'))) row.children[0].fire('click');
  assert.equal(page.all(n => n.attrs?.class === 'lend').length, 0);
  assert.ok(!page.text().includes('借自') && !page.text().includes('借给'));
});
