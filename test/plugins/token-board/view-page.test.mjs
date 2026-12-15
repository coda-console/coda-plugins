// 页面：目录聚合视图，只用不带 machine 的 watch 读目录里的记录；等第一次 watch 给完才画第一屏，不发消息、不逐台读；
// 时间窗按看页面这台的当地时间，每次打开从「今天」起；页面没有分享开关（用量默认向好友公开）。
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { identityTitles } from '@coda-console/protocol/accord';
import { FakeNode, deferred, flush, openPage } from '../view-dom.mjs';
import { A, B, C, DAY, NOW, X, Y, bucket, lendingBodyOf, lendingOf, lendingUsageOf, meteredOf, mirrorLending, mirrorToday, pluginsOf, pricesOf, resourceUsageOf, stateOf, usageOf } from './boards.mjs';

process.env.TZ = 'UTC';
const KIND = 'token-board/usage@1';

// window.coda：watch 由测试把现有的记录交完再放行；任何带 machine 的读、postMessage 都直接失败。
function fakeCoda({ machines = [X, Y], failing = [], openError = null } = {}) {
  const log = { watches: [], calls: [], toolbars: [], opens: [], openError, headers: [], scrolls: [], handlers: {}, messages: [] };
  const first = deferred();
  const coda = {
    machine: machines[0], machines, getState: () => ({ range: '30d' }), setState: () => { throw new Error('页面不留范围'); },
    on: (name, fn) => { log.handlers[name] = fn; },
    scroll: value => log.scrolls.push(value),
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
  assert.ok(text.includes('本机明细 · Mac、rig') && text.includes('1.30K') && text.includes('好友榜'));
  assert.ok(!text.includes('读取中') && !text.includes('不完整'));
  assert.deepEqual(host.log.messages, []);
});

const timeButton = page => page.all(n => n.attrs['aria-haspopup'] === 'dialog')[0];
function preset(page, label) {
  timeButton(page).click();
  page.button(label).click();
}

test('默认今天，不从 getState 恢复；顶栏显示时间范围，切换后按新的窗口重算', async t => {
  const old = bucket(DAY - 2 * 86_400_000 + 36_000_000, 500);
  const { page, log } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [old, ...mac] })]);
  assert.deepEqual(log.headers.at(-1), { text: '今天' });
  assert.equal(timeButton(page).textContent, '今天 ▾');
  assert.ok(page.text().includes('1.00K'));
  preset(page, '近 7 天');
  await flush();
  assert.ok(page.text().includes('1.50K'), '近 7 天含两天前的用量');
  assert.deepEqual(log.headers.at(-1), { text: '近 7 天' });
  preset(page, '今天');
  await flush();
  assert.ok(page.text().includes('1.00K') && !page.text().includes('1.50K'));
});

test('消耗榜首屏从面包屑直接进入趋势图和列表，筛选后快捷入口切换为重置', async t => {
  const { page } = await open(t, friendsOf());
  const header = page.all(n => n.tag === 'section')[0];
  const big = () => page.all(n => n.attrs.class?.split(' ').includes('big'));
  assert.equal(header.children.length, 1);
  assert.deepEqual(texts(page, 'crumbs'), ['全部我的模型 ›']);
  assert.equal(page.button('重置'), undefined);
  assert.equal(big().length, 0);
  page.button('我的模型 ›').click();
  assert.deepEqual(texts(page, 'crumbs'), ['全部› 成员: 我 ×重置']);
  assert.equal(page.button('我的模型 ›'), undefined);
  assert.equal(big().length, 0);
  page.button('重置').click();
  assert.deepEqual(texts(page, 'crumbs'), ['全部我的模型 ›']);
});

test('消耗榜无本人身份也无用量时，面包屑只显示全部，保留空态', async t => {
  const { page } = await open(t, []);
  assert.deepEqual(texts(page, 'crumbs'), ['全部']);
  assert.ok(texts(page, 'empty').includes('今天没有用量'));
  assert.equal(svgOf(page), undefined);
});

test('好友榜：排名、展示名、回合数、总量，「我」高亮带标签', async t => {
  const { page } = await open(t, friendsOf());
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
  assert.ok(page.text().includes('还有 1 位好友暂无同步数据'));
  assert.ok(!page.text().includes('没有分享'), '不再有分享开关，不写「没有分享」');
  const alone = await open(t, [stateOf(X), ...usageOf(X, { author: null, sourceId: 'x', buckets: mac })]);
  assert.ok(alone.page.text().includes('还没有好友。加了好友就能在这里比一比。') && !alone.page.text().includes('开着分享'));
  assert.deepEqual(texts(alone.page, 'truncate'), ['opus']);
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
  assert.ok(page.text().includes('还没有好友。加了好友就能在这里比一比。'));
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
  return texts(page, 's num')[0];
};

test('金额格式：≥ $1000 整数加千分位，≥ $100 整数，≥ $0.01 两位小数，不足 $0.01 写 <$0.01，0 写 $0', async t => {
  for (const [price, shown] of [[1445.4, '$1,445'], [1000, '$1,000'], [999.4, '$999'], [123.6, '$124'], [100, '$100'], [99.994, '$99.99'], [1.234, '$1.23'], [0.0123, '$0.01'], [0.004, '<$0.01'], [0, '$0']]) {
    assert.equal(await costLine(t, price), `≈ ${shown} · 1 回合`, String(price));
  }
});

test('各处金额：好友榜副行（Token 仍是主数字）、型号行金额加粗；价格记录各台合成，litellm 的压过内置的', async t => {
  const { page } = await open(t, [...friendsOf(), pricesOf(X, { opus: [1000, 0, 0, 0] }, { source: 'builtin', fetchedAt: null }), pricesOf(Y, { opus: [2000, 0, 0, 0] })], { priced: false });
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
  assert.deepEqual(texts(page, 's num'), ['≈ $0.60 · 1 回合', '未计价 · 1 回合']);
  drill(page, 'ghost');
  assert.deepEqual(facts(page), ['未计价 · 1 回合 · 占 40.0%']);
  assert.deepEqual(sections(page).Agent, ['codex400 · 未计价 · 1 回合']);
  crumbs(page).at(-1).click();
  drill(page, 'opus');
  assert.deepEqual(facts(page), ['≈ $0.60 · 1 回合 · 占 60.0%']);
  assert.deepEqual(sections(page).Agent, ['codex600 · ≈ $0.60 · 1 回合']);
});

test('好友榜副行：有未计价 Token 写「≈ $x · n 未计价 · n 回合」，全部未计价金额位置写「未计价」，全部计价照旧；「我」那一行一样', async t => {
  const turn = over => row({ turns: 1, reportedTurns: 1, ...over });
  const { page } = await open(t, [stateOf(X, { author: A, friends: [B, C] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [turn({ asked: 'ghost', input: 400 }), turn({ asked: 'opus', input: 600 })] }),
    mirrorToday(X, B, 'phone', [turn({ asked: 'ghost', input: 300 })]), mirrorToday(X, C, 'tab', [turn({ asked: 'opus', input: 50 })])]);
  assert.deepEqual(rowsOf(page).map(r => page.all(n => n.attrs?.class === 's num', r)[0].textContent), ['≈ $0.60 · 400 未计价 · 2 回合', '未计价 · 1 回合', '≈ $0.05 · 1 回合']);
});

test('有未计价的 Token：趋势图卡片底部一行灰字写数量和最多两个型号名；没有时不出现', async t => {
  const unpriced = [row({ asked: 'ghost-a', input: 300 }), row({ asked: 'ghost-b', input: 200 }), row({ asked: 'ghost-c', input: 100 }), row({ asked: 'opus', input: 900 })];
  let { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: unpriced })]);
  assert.deepEqual(texts(page, 'unpriced'), ['另有 600 的型号查不到公开价格，没算进金额（ghost-a、ghost-b…）']);
  const card = page.all(n => n.attrs?.class === 'card trend')[0];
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
  rowButton(page, 0).click();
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
const crumbs = page => page.all(n => n.attrs.class === 'crumb');
const chips = page => page.all(n => n.attrs.class === 'chips')[0].children;
const drill = (page, label) => page.all(n => n.attrs.class === 'drill').find(n => page.all(c => c.attrs.class === 'truncate', n)[0].textContent === label).click();

test('型号：先显示前 5 个，「展开全部 N 个型号」看全部；所有型号行都能展开，展开后列请求来源（直连与服务接口分开标）', async t => {
  const many = Array.from({ length: 7 }, (_, i) => row({ asked: `plain-${i}`, input: 10 + i }));
  const layered = [row({ service, served: 'gpt-5-2025', input: 9000 }), row({ service, turns: 2, reportedTurns: 2 }), row({ asked: 'gpt-5-latest', served: 'gpt-5-2025', input: 1000 })];
  const { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [...layered, ...many] })]);
  const names = () => page.all(n => n.tag === 'span' && n.attrs.class === 'truncate').map(n => n.textContent);
  assert.deepEqual(names(), ['gpt-5-2025', 'plain-6', 'plain-5', 'plain-4', 'plain-3']);
  page.button('展开全部 8 个型号').fire('click');
  assert.equal(names().length, 8);
  assert.equal(page.button('展开全部 8 个型号'), undefined);
  assert.equal(texts(page, 'chev').length, 8);
  assert.ok(!page.text().includes('openai-responses'));
  drill(page, 'gpt-5-2025');
  assert.match(crumbs(page).at(-1).textContent, /模型: gpt-5-2025/);
  assert.deepEqual(sections(page)['请求来源'], ['gpt-5openai-responses9.00K · ≈ $9.00 · 2 回合', 'gpt-5-latest直连1.00K · ≈ $1.00 · 0 回合']);
  assert.ok(!page.text().includes('11111111'));
  crumbs(page).at(-1).click();
  assert.equal(page.all(n => n.attrs.class === 'mdetail').length, 0);
});

const facts = (page, node) => page.all(n => n.attrs?.class?.startsWith('facts'), node).map(n => n.textContent);
const headOf = (page, name, node) => page.all(n => n.attrs?.class === 'bar-head', node).find(head => head.children[0].children[0].textContent === name);

test('展开：回合、占比、缓存命中、四项明细（四色条与四列数值）、按 Agent 拆分；占比小于 0.1% 写 <0.1%，没有缓存读不写命中率', async t => {
  const opus = { asked: 'opus-5', served: 'opus-5' };
  const rows = [row({ ...opus, agent: 'claude', input: 100, output: 50, cacheRead: 800, cacheWrite: 50, turns: 3, reportedTurns: 3 }), row({ ...opus, agent: 'sub', input: 40, turns: 1, reportedTurns: 1 }), row({ ...opus, agent: '_', input: 10 }),
    row({ agent: 'claude', asked: 'tiny', served: 'tiny', input: 1 }), row({ agent: 'claude', asked: 'big', served: 'big', input: 99_000 })];
  const { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: rows })]);
  drill(page, 'opus-5');
  assert.deepEqual(facts(page), ['≈ $1.05 · 4 回合 · 占 1.0% · 缓存命中 80.0%']);
  const detail = page.all(n => n.attrs.class === 'mdetail')[0];
  assert.deepEqual(detail.children[1].children.map(span => span.attrs.class), ['c-input', 'c-output', 'c-cacheRead', 'c-cacheWrite'], '模型自己的四色堆叠条');
  assert.equal(detail.children[2].attrs.class, 'legend');
  assert.deepEqual(detail.children[2].children.map(c => c.textContent), ['输入150', '输出50', '缓存读800', '缓存写50']);
  assert.deepEqual(sections(page)['Agent'], ['claude1.00K · ≈ $1.00 · 3 回合', 'sub40 · ≈ $0.04 · 1 回合'], '兜底占位符 _ 不列');
  assert.ok(!('请求来源' in sections(page)) && !('设备' in sections(page)), '单一直连、单机：不列请求来源与设备');
  crumbs(page).at(-1).click();
  page.button('按模型').click();
  drill(page, 'tiny');
  assert.deepEqual(facts(page), ['≈ <$0.01 · 0 回合 · 占 <0.1%']);
});

test('Claude 官方直连：served-only 与请求行（含恢复首轮的少量 Token）合成一项，展开不列重复同名的请求来源', async t => {
  const rows = [row({ asked: null, served: 'claude-opus-5-5', agent: 'claude', input: 900, cacheRead: 100 }), row({ asked: 'claude-opus-5-5', agent: 'claude', turns: 149, reportedTurns: 149 }), row({ asked: 'claude-opus-5-5', agent: 'claude', input: 3, turns: 1, reportedTurns: 1 })];
  const { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: rows })]);
  assert.deepEqual(texts(page, 'truncate'), ['Opus 5.5']);
  drill(page, 'Opus 5.5');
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
  rowButton(page, 1).click();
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
  rowButton(page, 0).click();
  assert.deepEqual(sections(page)['请求来源'], ['claude-opus-5-5直连900 · ≈ $0.90 · 0 回合', 'claude-opus-5-5openai-responses50 · ≈ $0.05 · 0 回合', 'opus直连5 · ≈ <$0.01 · 1 回合']);
});

test('外来文字只经文本渲染：只带服务的行显示接口种类名，名字里的控制字符在显示时清洗；展开后 Agent 与设备名同样清洗', async t => {
  const local = [{ ...row({ service: 'coda://openai-responses/11111111-2222-3333-4444-555555555555', asked: null, input: 900, turns: 1, reportedTurns: 1 }) }, row({ asked: 'gpt‮-5', input: 100, agent: 'ag‮ent' })];
  const { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: local })]);
  const names = page.all(n => n.tag === 'span' && n.attrs.class === 'truncate').map(n => n.textContent);
  assert.ok(names.includes('openai-responses') && names.includes('gpt -5'), names.join('|'));
  assert.equal(rowsOf(page).length, 2);
  drill(page, 'gpt -5');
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
  drill(page, 'idle');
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

test('趋势图：在面包屑与好友榜之间，标题「今天累计」，每人一条线、末端一个圆点，「我」在最上层、线更粗；线的颜色和榜单行的色点一致', async t => {
  const { page } = await open(t, friendBoard());
  const sections = page.all(n => n.tag === 'section').map(n => n.children[0].textContent.split(' ·')[0]);
  assert.deepEqual(sections, ['全部我的模型 ›', '今天累计', '好友榜添加好友', '本机明细']);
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

test('趋势图：每条线对应一个榜单行：「我」那行含经镜像收到的同作者别的设备，线的终点按这一行算，点图例突出它自己的线', async t => {
  const { page } = await open(t, [stateOf(X, { author: A, friends: [B] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 1000)] }),
    mirrorToday(Y, A, 'tablet', [bucket(DAY + 2 * HOUR, 300)]), mirrorToday(X, B, 'phone', [bucket(DAY + HOUR, 50)])]);
  assert.deepEqual(texts(page, 'ylabel').at(-1), '1.50K', '最高的线是「我」那一行的 1.30K，不是本机合计 1.00K');
  assert.ok(page.text().includes('1.00K'), '「我」卡片仍是本机合计');
  assert.equal(groups(page).length, 2);
  chips(page)[1].click();
  assert.deepEqual(groups(page).map(g => g.attrs.opacity), [undefined, '0.18']);
});

test('趋势图：前五名各一条线，长尾共用其他虚线与色点', async t => {
  const authors = Array.from({ length: 10 }, (_, i) => `ed25519:${'123456789d'[i].repeat(64)}`);
  const entries = [stateOf(X, { author: A, friends: authors }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 5)] }),
    ...authors.map((author, i) => mirrorToday(X, author, `p${i}`, [bucket(DAY + 1000, 1000 - i * 10)]))];
  const { page } = await open(t, entries);
  const rows = rowsOf(page);
  assert.equal(rows.length, 11);
  assert.equal(groups(page).length, 6);
  assert.equal(groups(page).at(-1).children[0].attrs['stroke-dasharray'], '5 4');
  assert.equal(chips(page).at(-1).textContent, '其他（6）');
  assert.deepEqual(rows.map(r => dotsIn(page, r)[0].style.background), [...strokes(page).slice(0, 5), ...Array(6).fill(strokes(page).at(-1))]);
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
  assert.equal(groups(alone.page)[0].children[0].attrs['stroke-width'], '1.8');
});

test('趋势图：点图例不下钻，同时突出这个人的线、其他线变淡（0.18）；再点取消；展开与突出在重画后保留', async t => {
  const { page, log } = await open(t, friendBoard());
  const opacity = () => groups(page).map(g => g.attrs.opacity);
  chips(page)[2].fire('click');   // B：第 3 行
  assert.equal(crumbs(page).length, 0);
  assert.deepEqual(opacity(), ['0.18', undefined, '0.18'], '只有 B 的线（画在第 2 位）不变淡');
  feed(log, friendBoard().slice(0, 1), 'MODIFIED');
  await flush();
  assert.deepEqual(opacity(), ['0.18', undefined, '0.18'], '重画后仍突出');
  assert.equal(crumbs(page).length, 0);
  chips(page)[1].fire('click');   // 换成「我」
  assert.deepEqual(opacity(), ['0.18', '0.18', undefined]);
  chips(page)[1].fire('click');
  assert.deepEqual(opacity(), [undefined, undefined, undefined], '再点一次取消突出');
  rowButton(page, 1).click();
  assert.equal(crumbs(page).length, 1);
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

test('趋势图：跟着预设切换，标题和横轴随之变；近 7 天、近 30 天的浮层写当地日期，横轴首日、中间、「今天」', async t => {
  const { page, log } = await open(t, friendBoard());
  preset(page, '近 7 天');
  await flush();
  assert.equal(page.all(n => n.tag === 'h2' && n.textContent === '近 7 天累计').length, 1);
  assert.deepEqual(texts(page, 'xlabel'), ['11/14', '11/17', '今天']);
  assert.equal(groups(page).length, 3);
  svgOf(page).fire('pointerdown', { clientX: 5000 });
  assert.equal(page.all(n => n.attrs?.class === 'tip')[0].children[0].textContent, '今天');
  assert.deepEqual(page.all(n => n.attrs?.class === 'tip-row').map(row => row.children[2].textContent), ['2.00K', '1.30K', '50']);
  preset(page, '近 30 天');
  await flush();
  assert.equal(page.all(n => n.tag === 'h2' && n.textContent === '近 30 天累计').length, 1);
  assert.deepEqual(texts(page, 'xlabel'), ['10/22', '11/5', '今天']);
  preset(page, '今天');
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
  alone.page.button('重置').click();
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


// ——— 三榜与借用 ———
const { buildLendingSyncBodies, lendingBody, lendingMap, lendingParts } = await import('../../../plugins/token-board/lib/lending.mjs');
const RUNTIME = 'b0000000-0000-4000-8000-000000000001', MINE = 'c0000000-0000-4000-8000-000000000002';
const E = `ed25519:${'e'.repeat(64)}`, UNKNOWN = `ed25519:${'9'.repeat(64)}`;
let lendingCount = 0;
const fact = (providerId, authorizationId, usage) => ({ providerId, executionId: `e-${++lendingCount}`, authorizationId, startedAt: DAY + 1000, endedAt: DAY + 2000, state: 'completed', usage });
// X 上的一份 `lending` 记录：status 是好友插件的借用对照，facts 是执行记录；读全了又没有用量行时不会有记录体份，调用方不这么用。
const lendingEntry = (status, facts, { complete = true } = {}) => lendingOf(X, lendingParts(lendingBody(facts, lendingMap([{ local: true, status }]), { now: NOW, complete }))[0]);
const grantG1 = over => ({ authorizationId: 'g-1', friend: B, subject: 'rootAuthor', agent: 'x', agentId: 'claude', title: 'Codex', quota: { from: DAY, to: DAY + 7 * 86_400_000, limit: 20, totalLimit: 100 }, ...over });
const borrowA = over => ({ providerId: RUNTIME, authorizationId: 'a', friend: B, agent: 'claude', title: 'Claude', available: true, ...over });
// X 上的借用：借 B 的 Claude（agent claude，opus，500 Token、2 回合），借给 B 的 Codex（agent claude，opus，200 Token、1 回合，额度 20 轮、累计 100 轮）。
const lendingOfX = ({ complete = true, lent = 200, borrowed = {}, lentOver = {} } = {}) => lendingEntry({ lent: [grantG1(lentOver)], borrowed: [borrowA(borrowed)] },
  [fact(RUNTIME, 'a', { asked: 'opus', input: 250 }), fact(RUNTIME, 'a', { asked: 'opus', input: 250 }), fact(MINE, 'g-1', { asked: 'opus', input: lent })], { complete });
// 好友一天里的借用汇总（coda/token-lending v1）：`[整点, 角色（0 finalIn、1 originOut、2 transit）, 型号序号, input, output, cacheRead, cacheWrite, 回合]`。
const lrow = (role, input, turns = 1) => [DAY + HOUR, role, 0, input, 0, 0, 0, turns];
const boardOf = page => page.all(n => n.attrs?.class?.startsWith('seg-btn')).map(n => [n.textContent, n.attrs['aria-pressed']]);
const switchTo = (page, label) => page.button(label).fire('click');
const sectOf = (page, node, title) => page.all(n => n.attrs?.class === 'sect' && n.children[0].textContent === title, node)[0]?.children[1].children.map(li => li.textContent);
const detailOf = page => page.all(n => n.attrs.class === 'detail')[0];
const lendFriends = (...rest) => [stateOf(X, { author: A, friends: [B, C, D, E], lastSyncAt: DAY + HOUR }), ...usageOf(X, { author: A, sourceId: 'x', buckets: mac }),
  mirrorToday(X, B, 'phone', [bucket(DAY + 3000, 50)]), mirrorToday(X, C, 'tab', [bucket(DAY + 3000, 10)]), ...rest];

test('三榜切换：默认进消耗榜，三段「消耗｜慈善｜乞讨」，与顶栏时间窗共用；切榜重置展开全部、展开状态按榜隔离；慈善、乞讨榜没有趋势图', async t => {
  const models = Array.from({ length: 7 }, (_, i) => bucket(DAY + 1000, 10 + i)).map((b, i) => ({ ...b, model: `plain-${i}` }));
  const old = { ...bucket(DAY - 2 * 86_400_000 + 36_000_000, 500), agent: 'claude' };
  const { page, log } = await open(t, [...lendFriends(lendingOfX(), mirrorLending(X, B, 'phone', [lrow(1, 150)]), ...usageOf(X, { author: A, sourceId: 'z', buckets: [...models, old] }))]);
  assert.deepEqual(boardOf(page), [['消耗', 'true'], ['慈善', 'false'], ['乞讨', 'false']]);
  assert.equal(log.headers.length, 1, '顶栏只有时间窗，榜单切换在页面里');
  assert.ok(page.text().includes('好友榜') && svgOf(page));
  page.button('我的模型 ›').click();
  const meHeads = () => rowsOf(page).length;
  page.button('展开全部 8 个型号').fire('click');
  assert.equal(meHeads(), 8);

  assert.equal(page.all(n => n.attrs?.class === 'detail').length, 1);
  switchTo(page, '慈善');
  assert.deepEqual(boardOf(page), [['消耗', 'false'], ['慈善', 'true'], ['乞讨', 'false']]);
  assert.equal(svgOf(page), undefined, '没有趋势图');
  assert.ok(page.text().includes('慈善榜') && !page.text().includes('好友榜'));
  assert.equal(page.all(n => n.attrs?.class === 'detail').length, 0, '展开的行不串到别的榜');
  assert.equal(page.button('展开全部 8 个型号'), undefined);
  switchTo(page, '乞讨');
  assert.ok(page.text().includes('乞讨榜') && svgOf(page) === undefined);
  switchTo(page, '消耗');
  assert.equal(meHeads(), 5, '切榜重置展开全部');
  assert.equal(page.all(n => n.attrs?.class === 'detail').length, 1, '回来后消耗榜的展开还在');
  // 时间窗共用：近 7 天含两天前的借用之外，切到慈善榜时窗口也是 7 天。
  preset(page, '近 7 天');
  switchTo(page, '慈善');
  assert.ok(page.text().includes('慈善榜') && boardOf(page)[1][1] === 'true', '换时间窗不换榜');
  assert.deepEqual(log.headers.at(-1), { text: '近 7 天' });
  switchTo(page, '乞讨');
  assert.equal(timeButton(page).textContent, '近 7 天 ▾');
});

test('外层借用块已删：「我」卡片底部没有借用小字与展开块，榜单行展开后型号列表上方没有独立的借用块；展开直接是型号列表', async t => {
  const { page } = await open(t, friendsOf(lendingOfX()));
  for (const gone of ['mine-lend num', 'mine-lend', 'lend', 'lend open', 'lend-row', 'lend-title', 'lend-hint', 'dir in', 'dir out']) assert.equal(page.all(n => n.attrs?.class === gone).length, 0, gone);
  assert.ok(!page.text().includes('借自 1 位好友') && !page.text().includes('计入好友'));
  for (let i = 0; i < 2; i++) {
    rowButton(page, i).click();
    const node = detailOf(page);
    assert.equal(node.children[0].attrs.class, 'models', '展开后第一块就是型号列表');
    assert.ok(!node.textContent.includes('TA 借给我') && !node.textContent.includes('我借给 TA'));
    page.button('重置').click();
  }
  assert.equal(page.all(n => n.attrs?.class === 'lend').length, 0);
});

test('消耗榜·型号下的借用子项：「我」卡片与只有一个本人身份时的本人行，Agent 一节拆出「自用」与「借自 X」，两行合计等于原小计', async t => {
  const { page } = await open(t, friendsOf(lendingOfX()));
  headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
  const agents = sections(page).Agent;
  assert.equal(agents.length, 2, agents.join('|'));
  assert.ok(agents[0].startsWith('claude自用800') && agents[0].includes('0 回合'), agents[0]);
  assert.ok(agents[1].startsWith('Claude') && agents[1].includes('借自') && agents[1].includes('500') && agents[1].includes('2 回合'), agents[1]);
  assert.equal(sectOf(page, page.root, '其中已确认借入'), undefined, '对得齐就没有单列的一节');
  rowButton(page, 0).fire('click');
  const own = detailOf(page);
  headOf(page, 'opus', own).fire('click');
  const rowAgents = sectOf(page, detailOf(page), 'Agent');
  assert.equal(rowAgents.length, 2, rowAgents.join('|'));
  assert.ok(rowAgents[0].startsWith('claude自用800') && rowAgents[1].includes('借自') && rowAgents[1].includes('500'), rowAgents.join('|'));
});

test('消耗榜·好友行：本机有 TA 借我的就拆进 Agent 一节标「借自我」、余量标「未分解」不标「自用」；TA 分享了这个型号的借入就写「其中借入」、含借自我，不推算「其他来源」', async t => {
  const { page } = await open(t, friendsOf(lendingOfX({ lent: 30 }), mirrorLending(X, B, 'phone', [lrow(0, 80, 2)])));
  rowButton(page, 1).fire('click');
  headOf(page, 'opus', detailOf(page)).fire('click');
  const opened = detailOf(page);
  const agents = sectOf(page, opened, 'Agent');
  assert.equal(agents.length, 2, agents.join('|'));
  assert.ok(agents[0].startsWith('claude未分解20 · ') && agents[1].startsWith('Codex') && agents[1].includes('借自我') && agents[1].includes('30 · ') && agents[1].includes('1 回合'), agents.join('|'));
  assert.ok(!opened.textContent.includes('自用') && !opened.textContent.includes('其他来源'), opened.textContent);
  assert.deepEqual(texts(page, 'lend-sum secondary num'), ['其中借入 80 · 版本较旧，未含对端明细 · 含借自我 30'], '旧版好友没有对端明细：保留本机确认的，并写明原因');
  // 没有借自我的部分：只写原因，不再有「来源未分享」。
  const none = await open(t, friendsOf(mirrorLending(X, B, 'phone', [lrow(0, 80, 2)])));
  rowButton(none.page, 1).fire('click');
  headOf(none.page, 'opus', detailOf(none.page)).fire('click');
  assert.deepEqual(texts(none.page, 'lend-sum secondary num'), ['其中借入 80 · 版本较旧，未含对端明细']);
  assert.equal(none.page.all(n => n.attrs?.class === 'sect').length, 1, '只有 Agent 一节，没有借用子项');
  // 借用汇总里这个型号没有用量：不写。
  const zero = await open(t, friendsOf(mirrorLending(X, B, 'phone', [lrow(0, 0, 0)])));
  rowButton(zero.page, 1).fire('click');
  headOf(zero.page, 'opus', detailOf(zero.page)).fire('click');
  assert.deepEqual(texts(zero.page, 'lend-sum secondary num'), []);
});

test('消耗榜·对不齐：Agent 缺失或不够减时不静默丢弃也不硬扣成负数，单列「其中已确认借入」；余下差额为负不写「其他来源」', async t => {
  // 我借来的 Agent 是 gemini，「我」卡片的 opus 里没有这个 Agent 行：Agent 一节原样，借用单列。
  let { page } = await open(t, friendsOf(lendingOfX({ borrowed: { agent: 'gemini' } })));
  headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
  assert.deepEqual(sectOf(page, page.root, 'Agent').map(line => line.split(' · ')[0]), ['claude1.30K']);
  let extra = sectOf(page, page.root, '其中已确认借入');
  assert.equal(extra.length, 1);
  assert.ok(extra[0].startsWith('Claude') && extra[0].includes('借自') && extra[0].includes('500') && extra[0].includes('2 回合'), extra[0]);
  assert.ok(!page.text().includes('-'), '没有负数');
  // B 的 opus 只有 50 Token，借我的 200 不够减：不拆，单列；TA 分享的借入只有 80，借自我 200 已超过它，不写「其他来源」。
  ({ page } = await open(t, friendsOf(lendingOfX(), mirrorLending(X, B, 'phone', [lrow(0, 80, 2)]))));
  rowButton(page, 1).fire('click');
  headOf(page, 'opus', detailOf(page)).fire('click');
  const opened = detailOf(page);
  assert.deepEqual(sectOf(page, opened, 'Agent'), ['claude50 · ≈ $0.05 · 1 回合']);
  extra = sectOf(page, opened, '其中已确认借入');
  assert.equal(extra.length, 1);
  assert.ok(extra[0].startsWith('Codex') && extra[0].includes('借自我') && extra[0].includes('200'), extra[0]);
  assert.deepEqual(texts(page, 'lend-sum secondary num'), ['其中借入 80 · 版本较旧，未含对端明细 · 本地确认借自我 200'], '本地确认的比远端分享的大：分开写，不写「80 含 200」');
  assert.ok(!opened.textContent.includes('-'));
});

test('消耗榜·两个本人身份：榜单上「我」那几行分不出借用归谁，型号下不列借用；「我」卡片照常拆', async t => {
  const { page } = await open(t, [...friendsOf(lendingOfX()), stateOf(Y, { author: C, friends: [B] }), ...usageOf(Y, { author: C, sourceId: 'y2', buckets: [bucket(DAY + 2500, 10)] })]);
  assert.equal(page.all(n => n.attrs?.class === 'row me').length, 2);
  for (let i = 0; i < 2; i++) {
    page.all(n => n.attrs.class === 'row me')[i].children[0].click();
    headOf(page, 'opus', detailOf(page)).click();
    assert.doesNotMatch(detailOf(page).textContent, /借自|已确认借入/);
    page.button('重置').click();
  }
  headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
  assert.equal(sectOf(page, page.all(n => n.attrs.class === 'models')[0], 'Agent').length, 2);
});

test('慈善榜：按借出排名，0 也是真实的 0；旧版与未分享各一行提示；「我」卡片写总借出、金额、回合、四项分布与出借模型', async t => {
  const entries = lendFriends(lendingOfX(), mirrorLending(X, B, 'phone', [lrow(1, 150)]), mirrorLending(X, E, 'phone', []));
  const { page } = await open(t, entries);
  switchTo(page, '慈善');
  assert.deepEqual(texts(page, 'big num'), ['200Token']);
  assert.equal(texts(page, 'sub')[0], '≈ $0.20 · 1 个回合');
  assert.equal(page.all(n => n.attrs?.class === 'stack')[0].children.length, 4);
  assert.ok(page.all(n => n.attrs?.class === 'legend')[0].textContent.includes('输入200'));
  assert.deepEqual(heads(page).map(head => head.children[0].textContent), ['opus200 · $0.20']);
  const rows = rowsOf(page);
  assert.deepEqual(rows.map(r => [r.children[0].children[0].textContent, r.children[0].children.at(-1).textContent]), [['1', '200'], ['2', '150'], ['3', '0']]);
  assert.equal(rows[0].attrs.class, 'row me');
  assert.ok(rows[2].textContent.includes('≈ $0 · 0 回合'), '真实的 0 照常在榜');
  assert.ok(page.text().includes('还有 1 位好友已同步消耗，暂无借用榜单数据') && page.text().includes('还有 1 位好友暂无同步数据'));
  assert.equal(page.all(n => n.attrs?.class === 'dot').length, 0, '没有趋势线的色点');
});

test('慈善榜·出借模型展开：「我」卡片与本人行列借给了谁（授权名、Token、金额、回合）并带额度条，好友行写模型统计与「含借给我」', async t => {
  const hostile = '<img src=x onerror=alert(1)>';
  const { page } = await open(t, lendFriends(lendingOfX({ lentOver: { title: hostile } }), mirrorLending(X, B, 'phone', [lrow(1, 150)])));
  switchTo(page, '慈善');
  headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
  const lent = sectOf(page, page.root, '借给谁');
  assert.equal(lent.length, 1);
  assert.ok(lent[0].startsWith(hostile) && lent[0].includes('借给') && lent[0].includes('200 · ≈ $0.20 · 1 回合'), lent[0]);
  assert.equal(page.all(n => n.tag === 'img').length, 0, '外来文字只经文本节点');
  const quota = page.all(n => n.attrs?.class === 'quota')[0];
  assert.ok(quota.textContent.includes('额度 1/20 轮（到 11-27）') && quota.textContent.includes('累计 1/100 轮'), quota.textContent);
  assert.equal(page.all(n => n.attrs?.class === 'qbar', quota).length, 1);
  rowButton(page, 0).fire('click');
  headOf(page, 'opus', detailOf(page)).fire('click');
  assert.equal(sectOf(page, detailOf(page), '借给谁').length, 1, '只有一个本人身份时本人行同样列去向');
  // 好友 B：模型统计，本机有我借自 B 的 500 Token → 含借给我 500。
  rowButton(page, 1).fire('click');
  const friend = page.all(n => n.attrs.class === 'detail')[1];
  headOf(page, 'opus', friend).fire('click');
  const opened = page.all(n => n.attrs.class === 'detail')[1];
  assert.ok(opened.textContent.includes('≈ $0.15 · 1 回合'), opened.textContent);
  assert.deepEqual(texts(page, 'lend-sum secondary num'), ['版本较旧，未含对端明细 · 本地确认借给我 500'], 'B 分享的借出 150 比本机确认的 500 小：不写「含」');
  assert.equal(sectOf(page, opened, '借给谁'), undefined);
  // B 分享的借出（600、2 回合）不小于本机确认的（500、2 回合）：才写「含借给我」。
  const big = await open(t, lendFriends(lendingOfX(), mirrorLending(X, B, 'phone', [lrow(1, 600, 2)])));
  switchTo(big.page, '慈善');
  rowButton(big.page, 0).fire('click');
  headOf(big.page, 'opus', detailOf(big.page)).fire('click');
  assert.deepEqual(texts(big.page, 'lend-sum secondary num'), ['版本较旧，未含对端明细 · 含借给我 500']);
});

test('慈善榜·经手转借：原始出借为 0 也能在「我」卡片看到，单独一块、不计入名次与合计，点开按型号与好友、链路看', async t => {
  const transit = lendingEntry({ lent: [grantG1({ dir: 2, title: '中转', chain: [B, C, UNKNOWN], quota: undefined })], borrowed: [] }, [fact(MINE, 'g-1', { asked: 'opus', input: 90 })]);
  const { page } = await open(t, lendFriends(transit, mirrorLending(X, B, 'phone', [lrow(1, 5)])));
  switchTo(page, '慈善');
  assert.equal(page.all(n => n.attrs?.class === 'card')[0].children[0].textContent, '0Token');
  assert.deepEqual(texts(page, 'transit-head').map(text => text.replace(/\s/g, '')), ['另经手转借90（不计入慈善榜排名）']);
  const rows = rowsOf(page);
  assert.deepEqual(rows.map(r => [r.children[0].children[0].textContent, r.children[0].children.at(-1).textContent, r.attrs.class]), [['1', '5', 'row'], ['2', '0', 'row me']], '经手转借的 90 不占名次');
  assert.equal(page.all(n => n.attrs?.class === 'transit-list').length, 0);
  page.all(n => n.attrs?.class === 'transit-head')[0].fire('click');
  const list = page.all(n => n.attrs?.class === 'items transit-list')[0];
  assert.ok(list.textContent.includes('opus90') && list.textContent.includes('中转') && list.textContent.includes('经手'), list.textContent);
  const chain = page.all(n => n.attrs?.class === 'chain secondary', list)[0];
  assert.ok(chain.textContent.includes('等 3 人'), chain.textContent);
  assert.ok(!page.text().includes('99999999'), '未知身份不露公钥');
  // 读到了空汇总（没有用量、没有转借）：写一句没有借出。
  const empty = await open(t, lendFriends(lendingUsageOf(X, { author: A, sourceId: 'x', rows: [] })));
  switchTo(empty.page, '慈善');
  assert.ok(empty.page.text().includes('今天没有借出'));
});

test('乞讨榜：按借入排名，「我」卡片写总借入；借入模型展开列来源（好友、授权名、Token 回合）；好友行写「含借自我」', async t => {
  const { page } = await open(t, lendFriends(lendingOfX(), mirrorLending(X, B, 'phone', [lrow(0, 80, 2)]), mirrorLending(X, E, 'phone', [])));
  switchTo(page, '乞讨');
  assert.deepEqual(texts(page, 'big num'), ['500Token']);
  assert.equal(page.all(n => n.attrs?.class === 'stack')[0].children.length, 4);
  assert.ok(texts(page, 'legend')[0].includes('输入500'));
  assert.equal(texts(page, 'sub')[0], '≈ $0.50 · 2 个回合');
  const rows = rowsOf(page);
  assert.deepEqual(rows.map(r => [r.children[0].children[0].textContent, r.children[0].children.at(-1).textContent]), [['1', '500'], ['2', '80'], ['3', '0']]);
  assert.ok(page.text().includes('乞讨榜') && page.text().includes('还有 1 位好友已同步消耗，暂无借用榜单数据') && page.text().includes('还有 1 位好友暂无同步数据'));
  headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
  const source = sectOf(page, page.root, '借自谁');
  assert.equal(source.length, 1);
  assert.ok(source[0].startsWith('Claude') && source[0].includes('借自') && source[0].includes('500 · ≈ $0.50 · 2 回合'), source[0]);
  rowButton(page, 1).fire('click');
  headOf(page, 'opus', detailOf(page)).fire('click');
  assert.deepEqual(texts(page, 'lend-sum secondary num'), ['版本较旧，未含对端明细 · 本地确认借自我 200'], 'B 分享的借入 80 比本机确认的 200 小：不写「含」');
  // B 分享的借入（300、2 回合）不小于本机确认的（200、1 回合）：才写「含借自我」。
  const big = await open(t, lendFriends(lendingOfX(), mirrorLending(X, B, 'phone', [lrow(0, 300, 2)])));
  switchTo(big.page, '乞讨');
  rowButton(big.page, 1).fire('click');
  headOf(big.page, 'opus', detailOf(big.page)).fire('click');
  assert.deepEqual(texts(big.page, 'lend-sum secondary num'), ['版本较旧，未含对端明细 · 含借自我 200']);
});

test('乞讨榜·连环借链路：不超过两个节点写一行「经 X、Y」，更多的折成「经 X 等 N 人」点开纵向列全部；认不得的身份脱敏、不露公钥；没有链路的不写', async t => {
  const short = lendingOfX({ borrowed: { chain: [C, UNKNOWN] } });
  let { page } = await open(t, lendFriends(short));
  switchTo(page, '乞讨');
  headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
  const one = page.all(n => n.attrs?.class === 'chain secondary')[0];
  assert.ok(one.textContent.startsWith('经 ') && one.textContent.endsWith('、上游提供者'), one.textContent);
  assert.equal(page.all(n => n.attrs?.class === 'chain-head').length, 0);
  assert.ok(!page.text().includes('9999'));
  ({ page } = await open(t, lendFriends(lendingOfX({ borrowed: { chain: [B, C, UNKNOWN] } }))));
  switchTo(page, '乞讨');
  headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
  const head = page.all(n => n.attrs?.class === 'chain-head')[0];
  assert.ok(head.textContent.startsWith('经 ') && head.textContent.endsWith('等 3 人'), head.textContent);
  assert.equal(head.attrs['aria-expanded'], 'false');
  assert.equal(page.all(n => n.attrs?.class === 'chain-list').length, 0);
  page.all(n => n.attrs?.class === 'chain-head')[0].fire('click');
  const list = page.all(n => n.attrs?.class === 'chain-list')[0];
  assert.equal(list.children.length, 3);
  assert.equal(list.children[2].textContent, '上游提供者');
  assert.equal(page.all(n => n.attrs?.class === 'chain-head')[0].attrs['aria-expanded'], 'true');
  assert.ok(!page.text().includes('9999'), '未知身份不露公钥');
  // 没有链路：不出现。
  ({ page } = await open(t, lendFriends(lendingOfX())));
  switchTo(page, '乞讨');
  headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
  assert.equal(page.all(n => n.attrs?.class === 'chain secondary').length, 0);
});

test('慈善、乞讨榜「我」卡片保留未计价提示', async t => {
  const { page } = await open(t, lendFriends(lendingOfX()), { priced: false });
  for (const [label, amount] of [['慈善', 200], ['乞讨', 500]]) {
    switchTo(page, label);
    assert.deepEqual(texts(page, 'unpriced'), [`另有 ${amount} 的型号查不到公开价格，没算进金额（opus）`]);
  }
});

test('未读全：慈善、乞讨榜「我」卡片写一句；好友的借用记录没读全，展开那一行写一句；读全了都不写', async t => {
  const partial = await open(t, lendFriends(lendingOfX({ complete: false }), mirrorLending(X, B, 'phone', [lrow(1, 150)], { body: lendingBodyOf([lrow(1, 150)], { incomplete: true }) })));
  for (const label of ['慈善', '乞讨']) {
    switchTo(partial.page, label);
    assert.deepEqual(texts(partial.page, 'hint warn'), ['借用记录太多没读全，数字可能偏少。'], label);
  }
  switchTo(partial.page, '慈善');
  rowsOf(partial.page).find(r => !r.attrs.class.includes('me')).children[0].fire('click');
  assert.ok(texts(partial.page, 'hint warn').includes('这位好友的借用记录没读全，数字可能偏少。'));
  const full = await open(t, lendFriends(lendingOfX(), mirrorLending(X, B, 'phone', [lrow(1, 150)])));
  for (const label of ['慈善', '乞讨']) { switchTo(full.page, label); assert.deepEqual(texts(full.page, 'hint warn'), []); }
});

test('没有借用数据：慈善、乞讨榜「我」卡片写「暂未获取到借用数据」、自己不以 0 上榜，没有借用汇总的好友写已分享消耗；读到空汇总才是真实的 0；消耗榜型号明细没有借用子项', async t => {
  const { page } = await open(t, friendsOf());
  for (const row of rowsOf(page)) row.children[0].fire('click');
  assert.ok(!page.text().includes('借自') && !page.text().includes('借给'));
  for (const [label, real] of [['慈善', '今天没有借出'], ['乞讨', '今天没有借入']]) {
    switchTo(page, label);
    assert.deepEqual(rowsOf(page).map(r => r.attrs.class), [], label);
    assert.ok(page.text().includes('暂未获取到借用数据') && !page.text().includes(real), label);
    assert.ok(page.text().includes('还有 1 位好友已同步消耗，暂无借用榜单数据'), label);
  }
  const zero = await open(t, friendsOf(lendingUsageOf(X, { author: A, sourceId: 'x', rows: [] })));
  for (const [label, real] of [['慈善', '今天没有借出'], ['乞讨', '今天没有借入']]) {
    switchTo(zero.page, label);
    assert.deepEqual(rowsOf(zero.page).map(r => r.attrs.class), ['row me'], label);
    assert.ok(zero.page.text().includes(real) && !zero.page.text().includes('暂未获取到借用数据'), label);
  }
});

test('未读全：0 用量但没读全时，慈善、乞讨榜「我」卡片仍写没读全，不能当成真实的 0', async t => {
  const { page } = await open(t, lendFriends(lendingEntry({ lent: [], borrowed: [] }, [], { complete: false })));
  for (const [label, empty] of [['慈善', '今天没有借出'], ['乞讨', '今天没有借入']]) {
    switchTo(page, label);
    assert.ok(page.text().includes(empty), label);
    assert.deepEqual(texts(page, 'hint warn'), ['借用记录太多没读全，数字可能偏少。'], label);
  }
});

test('消耗榜·同一型号多个 Agent：借入留在对上的 Agent 名下，该 Agent 的自用余量标「自用」、借入来源紧随其下；没有借入的 Agent 照旧一行；对不上的单列', async t => {
  const codex = { ...bucket(DAY + 1500, 400), agent: 'codex' };
  const entries = [stateOf(X, { author: A, friends: [B] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [...mac, bucket(DAY + 1200, 300), codex] })];
  let { page } = await open(t, [...entries, lendingOfX()]);
  drill(page, 'opus');
  const lines = sectOf(page, page.root, 'Agent');
  assert.equal(lines.length, 3, lines.join('|'));
  assert.ok(lines[0].startsWith('claude自用800'), lines[0]);
  assert.ok(lines[1].startsWith('Claude借自') && lines[1].includes('500'), lines[1]);
  assert.ok(lines[2].startsWith('codex400') && !lines[2].includes('自用'), '没有借入的 Agent 保持原样：' + lines[2]);
  const items = page.all(n => n.attrs?.class === 'sect' && n.children[0].textContent === 'Agent')[0].children[1].children;
  assert.deepEqual(items.map(li => li.attrs.class), ['bar-line', 'borrow sub', 'bar-line']);
  // 借来的 Agent 在用量里没有对应行：不挂在别的 Agent 下，单列。
  ({ page } = await open(t, [...entries, lendingOfX({ borrowed: { agent: 'gemini' } })]));
  drill(page, 'opus');
  assert.deepEqual(sectOf(page, page.root, 'Agent').map(line => line.split(' · ')[0]), ['claude1.30K', 'codex400']);
  assert.equal(sectOf(page, page.root, '其中已确认借入').length, 1);
});

test('消耗榜·只有借用记录的型号：窗口里有已确认借入、却不在消耗型号列表里，本机明细、本人行与好友行末尾各有一行「仅借用记录」（消耗 0），点开是「其中已确认借入」；合计与名次不变', async t => {
  const lent = lendingEntry({ lent: [grantG1()], borrowed: [borrowA()] }, [fact(RUNTIME, 'a', { asked: 'gpt-5', input: 70 }), fact(MINE, 'g-1', { asked: 'gpt-5', input: 40 })]);
  const shared = mirrorLending(X, B, 'phone', [lrow(0, 80, 2)], { body: lendingBodyOf([lrow(0, 80, 2)], { models: ['tiny'] }) });
  const { page } = await open(t, friendsOf(lent, shared));
  const plain = await open(t, friendsOf());
  assert.deepEqual(rowsOf(page).map(r => r.children[0].textContent), rowsOf(plain.page).map(r => r.children[0].textContent), '榜单行的合计、金额、回合、名次不变');
  const card = page.all(n => n.attrs.class === 'models')[0];
  assert.deepEqual(page.all(n => n.attrs?.class === 'bar-head', card).map(head => head.children[0].textContent), ['opus1.30K · $1.30', 'gpt-5仅借用记录0']);
  headOf(page, 'gpt-5', card).fire('click');
  const mine = sectOf(page, page.all(n => n.attrs.class === 'models')[0], '其中已确认借入');
  assert.ok(mine.length === 1 && mine[0].startsWith('Claude借自') && mine[0].includes('70'), mine.join('|'));
  rowButton(page, 0).fire('click');
  headOf(page, 'gpt-5', detailOf(page)).fire('click');
  assert.ok(sectOf(page, detailOf(page), '其中已确认借入')[0].includes('70'), '单身份本人行同样有入口');
  page.button('重置').click();
  rowButton(page, 1).fire('click');
  const friend = detailOf(page);
  assert.deepEqual(page.all(n => n.attrs?.class === 'bar-head', friend).map(head => head.children[0].textContent), ['opus50 · $0.05', 'gpt-5仅借用记录0', 'tiny仅借用记录0']);
  headOf(page, 'gpt-5', friend).fire('click');
  const fromMe = sectOf(page, detailOf(page), '其中已确认借入');
  assert.ok(fromMe.length === 1 && fromMe[0].startsWith('Codex借自我') && fromMe[0].includes('40'), fromMe.join('|'));
  headOf(page, 'tiny', detailOf(page)).fire('click');
  assert.deepEqual(texts(page, 'lend-sum secondary num'), ['其中借入 80 · 版本较旧，未含对端明细']);
});

test('消耗榜·没读全：借用行为 0 但本机借用记录没读全，面包屑下方与展开的好友行各写一行简短提示；只有好友的借入汇总没读全时只在 TA 那一行写；读全了都不写', async t => {
  const { page } = await open(t, friendsOf(lendingEntry({ lent: [], borrowed: [] }, [], { complete: false })));
  assert.deepEqual(texts(page, 'lend-hint warn'), ['借用记录太多没读全，数字可能偏少。']);
  rowButton(page, 1).fire('click');
  assert.equal(texts(page, 'lend-hint warn').length, 2);
  const friend = await open(t, friendsOf(mirrorLending(X, B, 'phone', [lrow(0, 80, 2)], { body: lendingBodyOf([lrow(0, 80, 2)], { incomplete: true }) })));
  assert.deepEqual(texts(friend.page, 'lend-hint warn'), []);
  rowButton(friend.page, 0).fire('click');
  assert.deepEqual(texts(friend.page, 'lend-hint warn'), [], '本人行不写');
  friend.page.button('重置').click();
  rowButton(friend.page, 1).fire('click');
  assert.deepEqual(texts(friend.page, 'lend-hint warn'), ['借用记录太多没读全，数字可能偏少。']);
  const full = await open(t, friendsOf(lendingOfX(), mirrorLending(X, B, 'phone', [lrow(0, 80, 2)])));
  for (const row of rowsOf(full.page)) row.children[0].fire('click');
  assert.deepEqual(texts(full.page, 'lend-hint warn'), []);
});

test('消耗榜·「我」窗口里没有用量、却有已确认借入：照旧写「今天没有用量」，下面仍有「仅借用记录」入口可展开', async t => {
  const { page } = await open(t, [stateOf(X, { author: A, friends: [B] }), lendingOfX()]);
  assert.ok(page.text().includes('今天没有用量'));
  assert.equal(page.all(n => n.attrs?.class === 'card').length, 0, '0 消耗不画合计卡片');
  const list = page.all(n => n.attrs.class === 'models')[0];
  assert.deepEqual(page.all(n => n.attrs?.class === 'bar-head', list).map(head => head.children[0].textContent), ['opus仅借用记录0']);
  headOf(page, 'opus', list).fire('click');
  const borrowed = sectOf(page, page.all(n => n.attrs.class === 'models')[0], '其中已确认借入');
  assert.ok(borrowed.length === 1 && borrowed[0].startsWith('Claude借自') && borrowed[0].includes('500'), borrowed.join('|'));
  const none = await open(t, [stateOf(X, { author: A, friends: [B] })]);
  assert.equal(none.page.all(n => n.attrs?.class === 'models').length, 0, '没有借入就只有提示');
});

// ——— 整体复评的边界 ———

test('消耗榜·跨时间窗边界的借用小时：半小时时区里窗口起点落在整点中间，即使消耗足够相减也不硬扣自用，单列「其中已确认借入」', async t => {
  const tz = process.env.TZ;
  process.env.TZ = 'Asia/Kolkata';
  t.after(() => { process.env.TZ = tz; });
  const from = DAY - 5.5 * HOUR;   // 印度「今天」的起点：UTC 18:30，落在 UTC 18:00–19:00 这个整点中间
  const borrow = at => ({ providerId: RUNTIME, executionId: `e-${++lendingCount}`, authorizationId: 'a', startedAt: at, endedAt: at + 1000, state: 'completed', usage: { asked: 'opus', input: 500 } });
  const inside = lendingEntry({ lent: [], borrowed: [borrowA()] }, [borrow(DAY - 5 * HOUR + 1000)]);   // 整点完全在窗口里
  const straddle = lendingEntry({ lent: [], borrowed: [borrowA()] }, [borrow(from - 30 * 60_000 + 1000)]);   // 整点 UTC 18:00，跨过窗口起点
  const entries = [stateOf(X, { author: A, friends: [B] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(from + 5 * 60_000, 1000)] })];
  const agentsOf = async lending => {
    const { page } = await open(t, [...entries, lending], { now: DAY + 4 * HOUR });
  drill(page, 'opus');
    return { lines: sectOf(page, page.root, 'Agent'), rest: sectOf(page, page.root, '其中已确认借入') };
  };
  const whole = await agentsOf(inside);
  assert.ok(whole.lines[0].startsWith('claude自用500') && whole.rest === undefined, `整点在窗口里照常扣减：${whole.lines.join('|')}`);
  const cut = await agentsOf(straddle);
  assert.deepEqual(cut.lines.map(line => line.split(' · ')[0]), ['claude1.00K'], '不扣减自用');
  assert.equal(cut.rest?.length, 1);
  assert.ok(cut.rest[0].startsWith('Claude借自') && cut.rest[0].includes('500'), cut.rest?.join('|'));
});

test('消耗榜·余量标「未分解」而不是「自用」：本人行含仅镜像的设备的消耗，或借用记录没读全（lending.incomplete）时', async t => {
  const agentLabels = async (entries, ownRow) => {
    const { page } = await open(t, entries);
    if (ownRow) { drill(page, 'opus'); return sectOf(page, detailOf(page), 'Agent'); }
    page.button('重置').click();
    headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
    return sectOf(page, page.root, 'Agent');
  };
  const base = [stateOf(X, { author: A, friends: [B] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 1000), bucket(DAY + 1200, 300)] })];
  // 全来自本机、读全：「我」卡片与本人行都标「自用」。
  for (const row of [false, true]) { const lines = await agentLabels([...base, lendingOfX()], row); assert.ok(lines[0].startsWith("claude自用"), `全本机 ${row}：${lines.join("|")}`); }
  // 本人另一台设备只有镜像（本机没有它的用量记录）：本人行的余量里有借用明细对不上的消耗，标「未分解」；「我」卡片只看本机，仍是自用。
  const mirrored = [...base, mirrorToday(Y, A, 'tablet', [bucket(DAY + 2000, 300)]), lendingOfX()];
  const own = await agentLabels(mirrored, true);
  assert.ok(own[0].startsWith('claude未分解') && !own.join('|').includes('自用'), own.join('|'));
  assert.ok((await agentLabels(mirrored, false))[0].startsWith('claude自用'));
  // 借用记录没读全：「我」卡片与本人行都标「未分解」。
  const partial = [...base, lendingOfX({ complete: false })];
  for (const row of [false, true]) { const lines = await agentLabels(partial, row); assert.ok(lines[0].startsWith('claude未分解') && !lines.join('|').includes('自用'), `没读全 ${row}：${lines.join('|')}`); }
});

test('0 Token、非 0 回合的已确认借用关系：消耗榜好友行写「含借自我 N 回合」，慈善榜写「含借给我 N 回合」，乞讨榜写「含借自我 N 回合」（旧版好友另注明没有对端明细）', async t => {
  const zero = (providerId, authorizationId) => ({ providerId, executionId: `e-${++lendingCount}`, authorizationId, startedAt: DAY + 1000, endedAt: DAY + 2000, state: 'completed', usage: { asked: 'opus', input: 0 } });
  const lending = lendingEntry({ lent: [grantG1()], borrowed: [borrowA()] }, [zero(MINE, 'g-1'), zero(RUNTIME, 'a')]);
  const shared = mirrorLending(X, B, 'phone', [lrow(0, 0, 1), lrow(1, 0, 1)]);
  const { page } = await open(t, friendsOf(lending, shared));
  rowButton(page, 1).fire('click');
  headOf(page, 'opus', detailOf(page)).fire('click');
  assert.deepEqual(texts(page, 'lend-sum secondary num'), ['其中借入 0 · 版本较旧，未含对端明细 · 含借自我 1 回合']);
  for (const [label, note] of [['慈善', '版本较旧，未含对端明细 · 含借给我 1 回合'], ['乞讨', '版本较旧，未含对端明细 · 含借自我 1 回合']]) {
    switchTo(page, label);
    const friendRow = rowsOf(page).findIndex(row => !row.attrs.class.includes('me'));
    rowButton(page, friendRow).fire('click');
    headOf(page, 'opus', detailOf(page)).fire('click');
    assert.deepEqual(texts(page, 'lend-sum secondary num'), [note], label);
    rowButton(page, friendRow).fire('click');
  }
});

test('消耗榜·同一 Agent 仍有扣不下的借入格子：余量标「未分解」而不是「自用」，扣不下的那笔继续单列「其中已确认借入」', async t => {
  const run = (authorizationId, input) => fact(RUNTIME, authorizationId, { asked: 'opus', input });
  const lending = lendingEntry({ lent: [], borrowed: [borrowA(), borrowA({ authorizationId: 'b', friend: C, title: 'Second' })] }, [run('a', 250), run('a', 250), run('b', 5000)]);
  const { page } = await open(t, friendsOf(lending));
  headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
  const agents = sectOf(page, page.root, 'Agent');
  assert.ok(agents[0].startsWith('claude未分解800') && !agents.join('|').includes('自用'), agents.join('|'));
  assert.ok(agents[1].startsWith('Claude借自') && agents[1].includes('500'), agents.join('|'));
  const rest = sectOf(page, page.root, '其中已确认借入');
  assert.equal(rest.length, 1);
  assert.ok(rest[0].startsWith('Second借自') && rest[0].includes('5.00K'), rest.join('|'));
});

// ——— unknown 占位型号 ———

const noModelFact = (providerId, authorizationId, usage = {}) => fact(providerId, authorizationId, usage);
const unknownBorrow = (usage = {}) => lendingEntry({ lent: [grantG1()], borrowed: [borrowA()] }, [noModelFact(RUNTIME, 'a', usage), noModelFact(MINE, 'g-1', usage)]);

test('消耗榜·unknown 占位与 0 Token 的借用：「我」卡片与好友行都不出现 unknown 或「仅借用记录」；窗口里没有用量时也不画空壳型号行', async t => {
  const zeroNamed = lendingEntry({ lent: [grantG1()], borrowed: [borrowA()] }, [fact(RUNTIME, 'a', { asked: 'gpt-5', input: 0 }), fact(MINE, 'g-1', { asked: 'gpt-5', input: 0 }), noModelFact(RUNTIME, 'a')]);
  const shared = mirrorLending(X, B, 'phone', [], { body: lendingBodyOf([lrow(0, 0, 1)], { models: ['unknown'] }) });
  const { page } = await open(t, friendsOf(zeroNamed, shared));
  const plain = await open(t, friendsOf());
  assert.deepEqual(rowsOf(page).map(r => r.children[0].textContent), rowsOf(plain.page).map(r => r.children[0].textContent), '榜单行不变');
  rowButton(page, 1).fire('click');
  assert.ok(!page.text().includes('unknown') && !page.text().includes('仅借用记录'), page.text());
  assert.deepEqual(heads(page).map(head => head.children[0].textContent), ['opus50 · $0.05']);
  // 窗口里没有用量：只有 unknown 与 0 Token 借用时不画型号列表。
  const empty = await open(t, [stateOf(X, { author: A, friends: [B] }), zeroNamed]);
  assert.ok(empty.page.text().includes('今天没有用量'));
  assert.equal(empty.page.all(n => n.attrs?.class === 'models').length, 0);
  assert.ok(!empty.page.text().includes('unknown') && !empty.page.text().includes('仅借用记录'));
  // 实名且有借用 Token 的跨窗口型号仍照常给入口。
  const real = await open(t, [stateOf(X, { author: A, friends: [B] }), lendingOfX(), unknownBorrow()]);
  assert.deepEqual(real.page.all(n => n.attrs?.class === 'bar-head', real.page.all(n => n.attrs.class === 'models')[0]).map(head => head.children[0].textContent), ['opus仅借用记录0']);
});

test('慈善榜、乞讨榜·unknown 0 Token 占位行不显示：头部回合数保留；人物行展开只有占位时写「没有模型明细」，不留空壳', async t => {
  const placeholder = mirrorLending(X, B, 'phone', [], { body: lendingBodyOf([lrow(1, 0, 3), lrow(0, 0, 2)], { models: ['unknown'] }) });
  const { page } = await open(t, lendFriends(unknownBorrow(), placeholder));
  for (const [label, turns] of [['慈善', '1 个回合'], ['乞讨', '1 个回合']]) {
    switchTo(page, label);
    assert.ok(page.all(n => n.attrs?.class === 'card')[0].textContent.includes(turns), `${label}：「我」卡片总回合数保留`);
    assert.equal(page.all(n => n.attrs?.class === 'models').length, 0, `${label}：「我」卡片没有型号行`);
    const friend = rowsOf(page).findIndex(r => r.textContent.includes(label === '慈善' ? '3 回合' : '2 回合'));
    assert.ok(friend >= 0, `${label}：人物行回合数保留：${rowsOf(page).map(r => r.textContent).join('|')}`);
    rowButton(page, friend).fire('click');
    assert.deepEqual(texts(page, 'empty'), ['没有模型明细'], label);
    assert.equal(page.all(n => n.attrs?.class === 'models').length, 0, label);
    assert.ok(!page.text().includes('unknown'), label);
    rowButton(page, friend).fire('click');
  }
});

test('慈善榜、乞讨榜·unknown 且有 Token：显示「未知型号」，不露 unknown，展开明细顶部不再多写一行完整型号名；经手转借同样', async t => {
  const body = lendingBodyOf([lrow(1, 70, 2), lrow(0, 70, 2)], { models: ['unknown'] });
  const transit = lendingEntry({ lent: [grantG1({ dir: 2, title: '中转', chain: [B, C, UNKNOWN], quota: undefined })], borrowed: [borrowA()] }, [noModelFact(MINE, 'g-1', { input: 90 }), noModelFact(RUNTIME, 'a', { input: 60 })]);
  const { page } = await open(t, lendFriends(transit, mirrorLending(X, B, 'phone', [], { body })));
  for (const label of ['慈善', '乞讨']) {
    switchTo(page, label);
    const friend = rowsOf(page).findIndex(r => !r.attrs.class.includes('me'));
    rowButton(page, friend).fire('click');
    const detail = detailOf(page);
    assert.deepEqual(page.all(n => n.attrs?.class === 'bar-head', detail).map(head => head.children[0].children[0].textContent), ['未知型号'], label);
    headOf(page, '未知型号', detail).fire('click');
    assert.equal(page.all(n => n.attrs?.class?.startsWith('mid'), detailOf(page)).length, 0, `${label}：没有原始型号名那一行`);
    assert.ok(!page.text().includes('unknown'), `${label}：${page.text()}`);
    rowButton(page, friend).fire('click');
  }
  switchTo(page, '慈善');
  page.all(n => n.attrs?.class === 'transit-head')[0].fire('click');
  const list = page.all(n => n.attrs?.class === 'items transit-list')[0];
  assert.ok(list.textContent.includes('未知型号90'), list.textContent);
  assert.ok(!page.text().includes('unknown'));
});

test('慈善榜·只有 unknown 0 Token 占位的经手转借：展开后写「没有模型明细」，不渲染空列表', async t => {
  const transit = lendingEntry({ lent: [grantG1({ dir: 2, title: '中转', chain: [B, C, UNKNOWN], quota: undefined })], borrowed: [] }, [noModelFact(MINE, 'g-1')]);
  const { page } = await open(t, lendFriends(transit));
  switchTo(page, '慈善');
  const head = page.all(n => n.attrs?.class === 'transit-head')[0];
  assert.ok(head, '有一回合的经手转借仍显示入口');
  head.fire('click');
  assert.equal(page.all(n => n.attrs?.class === 'items transit-list').length, 0);
  assert.deepEqual(texts(page, 'empty'), ['没有模型明细']);
  assert.ok(!page.text().includes('unknown'));
});

test('消耗榜·请求来源：型号是 unknown 且有 Token（带服务接口）时，请求来源写「未知型号」而不是 unknown', async t => {
  const rows = [row({ asked: 'unknown', service, served: 'unknown', input: 500 }), row({ asked: 'unknown', served: 'unknown', input: 100 })];
  const { page } = await open(t, [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: rows })]);
  assert.deepEqual(texts(page, 'truncate'), ['未知型号']);
  drill(page, '未知型号');
  const sources = sections(page)['请求来源'];
  assert.ok(sources?.length, page.text());
  assert.ok(sources.every(text => text.startsWith('未知型号')), sources.join('|'));
  assert.ok(sources.some(text => text.includes('openai-responses')) && sources.some(text => text.includes('直连')), sources.join('|'));
  assert.ok(!page.text().includes('unknown'), page.text());
});

test('消耗榜·应用标签：展开签名人，型号列表下列出应用（插件显示名，没有就是原 app ID）、Token、金额与分型号；外来名字只当文本，普通会话不列', async t => {
  const SLOT = DAY + 3_600_000;
  const body = app => ({ v: 1, provider: 'prov', day: '2026-11-20', unit: 'token', items: [
    { app, model: { a: 'gpt-5', i: 'openai-responses' }, slots: [[SLOT, 1000, 0, 0, 0]] },
    { app: '', model: { a: 'gpt-5', i: 'openai-responses' }, slots: [[SLOT, 200, 0, 0, 0]] }] });
  const receipt = app => resourceUsageOf(X, { author: C, kind: 'coda/resource-usage', id: 'prov/2026-11-20', version: 1, sig: 'aa', body: body(app) });
  const expand = async (entries, label) => {
    const { page } = await open(t, [stateOf(X, { author: A, friends: [B] }), ...entries]);
    const row = page.all(n => n.attrs?.class?.startsWith('row'))[0];
    assert.ok(row, '非好友的签名人上了榜');
    page.all(n => n.tag === 'button', row)[0].fire('click');
    await flush();
    return page;
  };
  const named = await expand([receipt('eggclaw-label'), pluginsOf(X, { 'eggclaw-label': '小蛋标注' })]);
  assert.ok(named.text().includes('应用'));
  const head = named.all(n => n.attrs.class === 'bar-head' && n.textContent.includes('小蛋标注'))[0];
  assert.ok(head && head.textContent.includes('1.00K') && head.textContent.includes('$1.00'), '应用行：Token 与估算金额（只数带 app 的 1000，不含普通会话的 200）');
  assert.ok(!named.text().includes('eggclaw-label'));
  head.fire('click');
  await flush();
  assert.ok(named.all(n => n.attrs?.class === 'items app-models')[0].textContent.includes('gpt-5'), '展开后分型号');
  const bare = await expand([receipt('eggclaw-label')]);
  assert.ok(bare.text().includes('eggclaw-label'), '没有插件记录：回退原 app ID');
  const evil = await expand([receipt('<img src=x onerror=alert(1)>')]);
  assert.ok(evil.text().includes('<img src=x onerror=alert(1)>'));
  assert.equal(evil.all(n => n.tag === 'img').length, 0, '外来名字只经文本节点渲染');
  const plain = await expand([resourceUsageOf(X, { author: C, kind: 'coda/resource-usage', id: 'prov/2026-11-20', version: 1, sig: 'aa', body: { ...body(''), items: [body('').items[1]] } })]);
  assert.ok(!sections(plain).应用, '只有普通会话：不出现应用一节');
});

test('零好友（没有好友网关）但已有签认访客上榜：照常画榜单行并可展开应用标签，不当成「还没有好友」', async t => {
  const SLOT = DAY + 3_600_000;
  const receipt = resourceUsageOf(X, { author: C, kind: 'coda/resource-usage', id: 'prov/2026-11-20', version: 1, sig: 'aa', body: { v: 1, provider: 'prov', day: '2026-11-20', unit: 'token', items: [
    { app: 'eggclaw-label', model: { a: 'gpt-5', i: 'openai-responses' }, slots: [[SLOT, 1000, 0, 0, 0]] }] } });
  const { page } = await open(t, [stateOf(X, { author: null, friends: [] }), receipt, pluginsOf(X, { 'eggclaw-label': '小蛋标注' })]);
  assert.ok(!page.text().includes('还没有好友'));
  const row = page.all(n => n.attrs?.class?.startsWith('row'))[0];
  assert.ok(row, '访客行在榜上');
  page.all(n => n.tag === 'button', row)[0].fire('click');
  await flush();
  assert.ok(page.all(n => n.tag === 'button' && n.textContent.includes('小蛋标注')).length === 1);
  const empty = (await open(t, [stateOf(X, { author: A, friends: [] })])).page;
  assert.ok(empty.text().includes('还没有好友'), '没有访客时仍是空状态');
});

test('没有好友网关的宿主收到访客回执：趋势图保留机主自己的本机合计线并叠上访客的线；访客回执落在昨天、机主今天有消耗时今日图仍画机主的线', async t => {
  const SLOT = DAY + 3_600_000;
  const guest = (day, slot) => resourceUsageOf(X, { author: C, kind: 'coda/resource-usage', id: `prov/${day}`, version: 1, sig: 'aa', body: { v: 1, provider: 'prov', day, unit: 'token', items: [
    { app: 'eggclaw-label', model: { a: 'gpt-5', i: 'openai-responses' }, slots: [[slot, 1000, 0, 0, 0]] }] } });
  const owner = [stateOf(X, { author: null, friends: [] }), ...usageOf(X, { author: null, sourceId: 'x', buckets: [bucket(DAY + 1000, 400)] })];
  let { page } = await open(t, [...owner, guest('2026-11-20', SLOT)]);
  assert.equal(rowsOf(page).length, 2, '本人回落与访客各一行');
  assert.equal(groups(page).length, 2, '访客的线叠在机主自己的线上');
  assert.deepEqual(strokes(page).map(stroke => stroke.startsWith('var(--coda-accent')), [false, true], '机主的线用强调色、在最上层');
  assert.equal(texts(page, 'ylabel').at(-1), '1.00K', '纵轴按两条线里高的那条（访客 1.00K，机主自己累计 400）');
  ({ page } = await open(t, [...owner, guest('2026-11-19', SLOT - 86_400_000)]));
  assert.ok(svgOf(page), '访客回执在昨天、今天没有用量：机主今天有消耗，今日图照样画');
  assert.equal(groups(page).length, 2);
  assert.ok(strokes(page).at(-1).startsWith('var(--coda-accent'), '机主的线在');
  assert.equal(page.all(n => n.tag === 'svg').length, 1);
  ({ page } = await open(t, [stateOf(X, { author: null, friends: [] }), guest('2026-11-19', SLOT - 86_400_000)]));
  assert.equal(svgOf(page), undefined, '谁今天都没有用量：不画空图');
});

test('零好友、榜上只有本人且带着已签回执的应用明细：本人的行留在榜上，展开仍能看到应用标签、型号与估算金额，不退成「还没有好友」', async t => {
  const SLOT = DAY + 3_600_000;
  const receipt = resourceUsageOf(X, { author: A, kind: 'coda/resource-usage', id: 'prov/2026-11-20', version: 1, sig: 'aa', body: { v: 1, provider: 'prov', day: '2026-11-20', unit: 'token', items: [
    { app: 'eggclaw-label', model: { a: 'gpt-5', i: 'openai-responses' }, slots: [[SLOT, 1000, 0, 0, 0]] }] } });
  const { page } = await open(t, [stateOf(X, { author: A, friends: [] }), receipt, pluginsOf(X, { 'eggclaw-label': '小蛋标注' })]);
  assert.ok(!page.text().includes('还没有好友'));
  const rows = rowsOf(page);
  assert.equal(rows.length, 1);
  assert.match(crumbs(page)[0].textContent, /成员: 我/);
  page.all(n => n.tag === 'button', rows[0])[0].fire('click');
  await flush();
  const head = page.all(n => n.tag === 'button' && n.textContent.includes('小蛋标注'))[0];
  assert.ok(head && head.textContent.includes('1.00K') && head.textContent.includes('$1.00'), '应用标签、Token 与估算金额');
  head.fire('click');
  await flush();
  assert.ok(page.all(n => n.attrs?.class === 'items app-models')[0].textContent.includes('gpt-5'), '展开后分型号');
  // 零好友、本人的回执只有普通会话（没有应用标签）：行照样留着，展开看得到型号与金额，只是没有「应用」一节。
  const plain = resourceUsageOf(X, { author: A, kind: 'coda/resource-usage', id: 'prov/2026-11-20', version: 1, sig: 'aa', body: { v: 1, provider: 'prov', day: '2026-11-20', unit: 'token', items: [
    { app: '', model: { a: 'gpt-5', i: 'openai-responses' }, slots: [[SLOT, 1000, 0, 0, 0]] }] } });
  const bare = (await open(t, [stateOf(X, { author: A, friends: [] }), plain])).page;
  assert.equal(rowsOf(bare).length, 1);
  bare.all(n => n.tag === 'button', rowsOf(bare)[0])[0].fire('click');
  await flush();
  assert.ok(bare.text().includes('gpt-5') && !bare.text().includes('还没有好友') && !sections(bare).应用);
});

test('WebView 没有 Node 的 Buffer：带签认回执的榜单照常渲染，本人与访客的应用明细可展开', async t => {
  const SLOT = DAY + 3_600_000;
  const receipt = author => resourceUsageOf(X, { author, kind: 'coda/resource-usage', id: 'prov/2026-11-20', version: 1, sig: 'aa', body: { v: 1, provider: 'prov', day: '2026-11-20', unit: 'token', items: [
    { app: 'eggclaw-label', model: { a: 'gpt-5', i: 'openai-responses' }, slots: [[SLOT, 1000, 0, 0, 0]] }] } });
  const buffer = Object.getOwnPropertyDescriptor(globalThis, 'Buffer');
  t.after(() => Object.defineProperty(globalThis, 'Buffer', buffer));
  delete globalThis.Buffer;
  const { page } = await open(t, [stateOf(X, { author: A, friends: [B] }), receipt(C), pluginsOf(X, { 'eggclaw-label': '小蛋标注' })]);
  assert.equal(typeof globalThis.Buffer, 'undefined');
  const row = rowsOf(page)[0];
  assert.ok(row, '签认访客上榜');
  page.all(n => n.tag === 'button', row)[0].fire('click');
  await flush();
  assert.ok(page.all(n => n.tag === 'button' && n.textContent.includes('小蛋标注') && n.textContent.includes('1.00K')).length === 1);
});

test('本机记账：访客行标「已签」「未签」，展开写本机已记账、已签、未签；机主名下的插件后台用量在本人行的应用里显示插件名', async t => {
  const SLOT = DAY + 3_600_000, D = `ed25519:${'d'.repeat(64)}`;
  const guest = (person, input) => ({ start: SLOT, person, agent: 'label-guide', service: 'coda://openai-responses/11111111-2222-3333-4444-555555555555', asked: 'gpt-5', input, output: 0, cacheRead: 0, cacheWrite: 0, turns: 1, reportedTurns: 1 });
  const plugin = { start: SLOT, person: '', agent: '', app: 'eggclaw-label', service: 'coda://openai-responses/11111111-2222-3333-4444-555555555555', asked: 'gpt-5', input: 300, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, reportedTurns: 0 };
  const receipt = resourceUsageOf(X, { author: C, kind: 'coda/resource-usage', id: 'x/2026-11-20', version: 1, sig: 'aa', body: { v: 1, provider: 'x', day: '2026-11-20', unit: 'token', items: [
    { app: '', model: { a: 'gpt-5', i: 'openai-responses' }, slots: [[SLOT, 2000, 0, 0, 0]] }] } });
  const { page } = await open(t, [stateOf(X, { author: A, friends: [], provider: 'x' }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 100)] }),
    ...meteredOf(X, { author: A, sourceId: 'x', buckets: [guest(C, 2000), guest(D, 500), plugin] }), receipt, pluginsOf(X, { 'eggclaw-label': '小蛋标注' })]);
  const rowOf = text => rowsOf(page).find(row => row.textContent.includes(text));
  const tagsOf = row => page.all(n => n.attrs?.class?.startsWith('btag'), row).map(n => n.textContent);
  const signed = rowOf('2.00K'), unsigned = rowOf('500');
  assert.deepEqual([tagsOf(signed), tagsOf(unsigned)], [['已签'], ['未签']], '回执与记账同数的已签，没回执的未签；金额都按本机记账');
  assert.deepEqual(tagsOf(rowOf('我')), [], '本人行不带对账标记');
  page.all(n => n.tag === 'button', unsigned)[0].fire('click');
  await flush();
  assert.ok(page.text().includes('本机已记账 500 · 已签 0 · 未签 500'));
  page.button('重置').click();
  await flush();
  page.all(n => n.tag === 'button', rowOf('我'))[0].fire('click');
  await flush();
  const head = page.all(n => n.tag === 'button' && n.textContent.includes('小蛋标注'))[0];
  assert.ok(head && head.textContent.includes('300'), '插件后台用量按插件名列在本人的应用里');
});

// ——— 好友发来的直接对端（借自谁、借给谁、经手谁）———
// 一条好友发来的借用汇总：rows 与旧版一样，`peers` 是直接对端的公钥，`peerRows` 是 `[行序号, 对端序号, input, output, cacheRead, cacheWrite, 回合]`。
const withPeers = (rows, peers, peerRows, over = {}) => ({ ...lendingBodyOf(rows, over), peers, peerRows });
const sharedBy = (body, who = B, device = 'phone') => mirrorLending(X, who, device, [], { body });
const titleOf = author => identityTitles([author]).get(author);
const friendRowIndex = page => rowsOf(page).findIndex(r => !r.attrs.class.includes('me'));
// 打开某个榜里好友 B 那一行，展开 opus。
function openFriend(page, label) {
  if (label) switchTo(page, label);
  rowButton(page, friendRowIndex(page)).fire('click');
  headOf(page, 'opus', detailOf(page)).fire('click');
  return detailOf(page);
}
const lines = (page, node, title) => sectOf(page, node, title);

test('消耗榜·好友行的直接对端：借自我、借自别的好友、借自第三方（不在好友里）各一行，用统一的展示名，不露公钥；本机确认的借自我与 TA 的那一行是同一笔，不重计', async t => {
  // B 这天借入 100（3 回合）：借自 C 50、借自我 30、借自第三方 20。本机确认借给 B 的恰好是 30（1 回合）。
  const body = withPeers([lrow(0, 100, 3)], [UNKNOWN, A, C], [[0, 0, 20, 0, 0, 0, 1], [0, 1, 30, 0, 0, 0, 1], [0, 2, 50, 0, 0, 0, 1]]);
  const { page } = await open(t, friendsOf(lendingOfX({ lent: 30 }), sharedBy(body)));
  const opened = openFriend(page);
  assert.deepEqual(lines(page, opened, '借自谁'), [`借自 ${titleOf(C)}50 · ≈ $0.05 · 1 回合`, '借自我30 · ≈ $0.03 · 1 回合', `借自 ${titleOf(UNKNOWN)}20 · ≈ $0.02 · 1 回合`]);
  assert.deepEqual(texts(page, 'lend-sum secondary num'), ['其中借入 100'], '有完整对端明细：小计里没有降级原因');
  assert.deepEqual(texts(page, 'note secondary'), [], '本地确认的 30 不超过 TA 写的借自我 30：只展示一次，不另写、不相加');
  assert.ok(!opened.textContent.includes('99999999') && !opened.textContent.includes('来源未分享') && !opened.textContent.includes('版本较旧'), '不露公钥，没有旧版提示');
  assert.equal(page.all(n => n.attrs?.class === 'sect' && n.children[0].textContent === '借自谁').length, 1);
  // 本机确认借给 B 的 Agent 扣减与「其中已确认借入」照旧。
  assert.deepEqual(sectOf(page, opened, 'Agent').map(line => line.split(' · ')[0]), ['claude未分解20', 'Codex借自我30']);
});

test('消耗榜·好友行：本机确认的借自我比 TA 的那一行大（同步时差）就在那一行注明「本地确认 N」；TA 还没写出借自我而本机已确认，补一行只写本地确认', async t => {
  const lag = withPeers([lrow(0, 80, 2)], [A], [[0, 0, 80, 0, 0, 0, 2]]);
  const first = await open(t, friendsOf(lendingOfX(), sharedBy(lag)));
  const opened = openFriend(first.page);
  assert.deepEqual(lines(first.page, opened, '借自谁'), ['借自我80 · ≈ $0.08 · 2 回合本地确认 200']);
  assert.deepEqual(texts(first.page, 'note secondary'), ['本地确认 200']);
  assert.deepEqual(texts(first.page, 'lend-sum secondary num'), ['其中借入 80']);
  const missing = withPeers([lrow(0, 80, 2)], [C], [[0, 0, 80, 0, 0, 0, 2]]);
  const second = await open(t, friendsOf(lendingOfX(), sharedBy(missing)));
  assert.deepEqual(lines(second.page, openFriend(second.page), '借自谁'), [`借自 ${titleOf(C)}80 · ≈ $0.08 · 2 回合`, '借自我本地确认 200']);
  // 本地确认的回合比 TA 的多（Token 不多）也算时差：TA 的借自我 500 Token、0 回合，本机确认 200 Token、1 回合。
  const turns = await open(t, friendsOf(lendingOfX({ lent: 200 }), sharedBy(withPeers([lrow(0, 500, 0)], [A], [[0, 0, 500, 0, 0, 0, 0]]))));
  openFriend(turns.page);
  assert.deepEqual(texts(turns.page, 'note secondary'), ['本地确认 200']);
  // 本地确认的 Token 与回合都不超过 TA 的：不用注明。
  const fine = await open(t, friendsOf(lendingOfX({ lent: 200 }), sharedBy(withPeers([lrow(0, 500, 2)], [A], [[0, 0, 500, 0, 0, 0, 2]]))));
  openFriend(fine.page);
  assert.deepEqual(texts(fine.page, 'note secondary'), []);
});

test('慈善榜·好友行：借给我、借给别人各一行，与本机确认核对不重计；有经手转借的好友行多一块折叠的「另经手转借」，点开是经手谁（经手我、经手第三方），别的榜与没有经手的行没有它', async t => {
  const body = withPeers([lrow(1, 600, 3), lrow(2, 40, 2)], [UNKNOWN, A, C], [[0, 1, 500, 0, 0, 0, 2], [0, 2, 100, 0, 0, 0, 1], [1, 0, 20, 0, 0, 0, 1], [1, 1, 20, 0, 0, 0, 1]]);
  const { page } = await open(t, lendFriends(lendingOfX(), sharedBy(body)));
  switchTo(page, '慈善');
  const row = friendRowIndex(page);
  rowButton(page, row).fire('click');
  assert.deepEqual(texts(page, 'transit-head'), ['另经手转借 40（不计入慈善榜排名）'], '折叠着，说明不计入排名');
  assert.ok(!detailOf(page).textContent.includes('经手我'));
  page.all(n => n.attrs?.class === 'transit-head')[0].fire('click');
  assert.deepEqual(page.all(n => n.attrs?.class === 'items transit-list')[0].children.map(li => li.textContent), [`opus40 · ≈ $0.04 · 2 回合经手 ${titleOf(UNKNOWN)}20 · ≈ $0.02 · 1 回合经手我20 · ≈ $0.02 · 1 回合`]);
  assert.equal(page.all(n => n.attrs?.class === 'transit-head').length, 1, '只有这位好友的一块：我自己没有经手转借');
  headOf(page, 'opus', detailOf(page)).fire('click');
  const opened = detailOf(page);
  // 借给我 500（2 回合）：本机确认借自 B 的恰好 500（2 回合）：不超过，只展示一次。
  assert.deepEqual(lines(page, opened, '借给谁'), ['借给我500 · ≈ $0.50 · 2 回合', `借给 ${titleOf(C)}100 · ≈ $0.10 · 1 回合`]);
  assert.deepEqual(texts(page, 'note secondary'), []);
  assert.ok(!opened.textContent.includes('来源未分享'));
  // 经手转借只在慈善榜的好友行里：乞讨榜、消耗榜没有。
  switchTo(page, '乞讨');
  rowButton(page, friendRowIndex(page)).fire('click');
  assert.ok(!page.text().includes('另经手转借'));
  switchTo(page, '消耗');
  assert.ok(!page.text().includes('另经手转借'));
  // 没有经手转借的好友行没有这一块。
  const plain = await open(t, lendFriends(lendingOfX(), sharedBy(withPeers([lrow(1, 5)], [A], [[0, 0, 5, 0, 0, 0, 1]]))));
  switchTo(plain.page, '慈善');
  rowButton(plain.page, friendRowIndex(plain.page)).fire('click');
  assert.deepEqual(texts(plain.page, 'transit-head'), []);
});

test('慈善榜、乞讨榜·好友行：TA 写的借给我 / 借自我小于本机确认的时注明「本地确认」；没有对端明细的旧版好友、预算省略等按原因提示，不拿差额推算', async t => {
  // 慈善：B 借给我 150（1 回合），本机确认借自 B 的 500（2 回合）。
  const lend = await open(t, lendFriends(lendingOfX(), sharedBy(withPeers([lrow(1, 150)], [A], [[0, 0, 150, 0, 0, 0, 1]]))));
  assert.deepEqual(lines(lend.page, openFriend(lend.page, '慈善'), '借给谁'), ['借给我150 · ≈ $0.15 · 1 回合本地确认 500']);
  // 乞讨：B 借自我 80（2 回合），本机确认借给 B 的 200（1 回合）。
  const beg = await open(t, lendFriends(lendingOfX(), sharedBy(withPeers([lrow(0, 80, 2)], [A, C], [[0, 0, 30, 0, 0, 0, 1], [0, 1, 50, 0, 0, 0, 1]]))));
  assert.deepEqual(lines(beg.page, openFriend(beg.page, '乞讨'), '借自谁'), [`借自 ${titleOf(C)}50 · ≈ $0.05 · 1 回合`, '借自我30 · ≈ $0.03 · 1 回合本地确认 200']);
});

test('好友的对端明细没有完整覆盖：旧版、预算省略、未确认、新旧混用、扩展无效，都写准确的原因；新旧混用仍列出已知对端，其余不推算；本机确认的借给我 / 借自我照留', async t => {
  const rows = [lrow(1, 80, 2)];
  const phone = withPeers([lrow(1, 50, 1)], [C], [[0, 0, 50, 0, 0, 0, 1]]);
  // 慈善榜：本机确认借自 B 的是 500（2 回合），比 B 写的 80 大，所以写「本地确认」。
  const cases = [
    ['旧版', [sharedBy(lendingBodyOf(rows))], '版本较旧，未含对端明细', null],
    ['预算', [sharedBy({ ...lendingBodyOf(rows), peerDetailOmitted: 'budget' })], '明细超预算已省略', null],
    ['未确认', [sharedBy({ ...lendingBodyOf(rows), peerDetailOmitted: 'unresolved' })], '部分归属未确认', null],
    ['无效', [sharedBy({ ...lendingBodyOf(rows), peers: [C], peerRows: [[0, 0, 1, 0, 0, 0, 1]] })], '对端明细无法识别，已忽略', null],
    ['新旧混用', [sharedBy(phone), sharedBy(lendingBodyOf([lrow(1, 30, 1)]), B, 'tablet')], '部分记录版本较旧，仅展示已知对端', [`借给 ${titleOf(C)}50 · ≈ $0.05 · 1 回合`, '借给我本地确认 500']],
  ];
  for (const [label, shared, note, known] of cases) {
    const { page } = await open(t, lendFriends(lendingOfX(), ...shared));
    const opened = openFriend(page, '慈善');
    assert.deepEqual(texts(page, 'lend-sum secondary num'), [known ? note : `${note} · 本地确认借给我 500`], label);
    assert.deepEqual(lines(page, opened, '借给谁'), known ?? undefined, label);
    assert.ok(!page.text().includes('来源未分享'), label);
  }
  // 消耗榜里的小计带上「其中借入」；乞讨榜不写合计（型号行已有）。
  const shared = sharedBy({ ...lendingBodyOf([lrow(0, 80, 2)]), peerDetailOmitted: 'budget' });
  const usage = await open(t, friendsOf(shared));
  openFriend(usage.page);
  assert.deepEqual(texts(usage.page, 'lend-sum secondary num'), ['其中借入 80 · 明细超预算已省略']);
  const beg = await open(t, friendsOf(shared));
  openFriend(beg.page, '乞讨');
  assert.deepEqual(texts(beg.page, 'lend-sum secondary num'), ['明细超预算已省略']);
});

test('直接对端命中本机的另一个身份也是「我」：两个本人身份并存时，好友写的借自第二个身份同样显示借自我', async t => {
  const body = withPeers([lrow(0, 80, 2)], [C], [[0, 0, 80, 0, 0, 0, 2]]);
  const { page } = await open(t, [...friendsOf(sharedBy(body)), stateOf(Y, { author: C, friends: [B] }), ...usageOf(Y, { author: C, sourceId: 'y2', buckets: [bucket(DAY + 2500, 10)] })]);
  const friend = rowsOf(page).findIndex(r => !r.attrs.class.includes('me'));
  rowButton(page, friend).fire('click');
  headOf(page, 'opus', detailOf(page)).fire('click');
  assert.deepEqual(lines(page, detailOf(page), '借自谁'), ['借自我80 · ≈ $0.08 · 2 回合']);
});

test('页面上不再有「来源未分享」，也不再有对「分享开关」的说法：旧版好友、没有好友、没有同步数据的各自照实写', async t => {
  for (const label of ['消耗', '慈善', '乞讨']) {
    const { page } = await open(t, lendFriends(lendingOfX(), sharedBy(lendingBodyOf([lrow(0, 80, 2), lrow(1, 150, 3)]))));
    switchTo(page, label);
    for (const row of rowsOf(page)) row.children[0].fire('click');
    for (const node of page.all(n => n.attrs?.class === 'detail')) for (const head of page.all(n => n.attrs?.class === 'bar-head', node)) head.fire('click');
    for (const gone of ['来源未分享', '开着分享', '没有分享']) assert.ok(!page.text().includes(gone), `${label}：${gone}`);
  }
});

test('同一运行时有两位不同好友的候选、借用轮次又没有授权号：不把排第一的候选当成借自谁；「我」卡片把这笔标「借入（对端未确认）」、从 Agent 里扣掉不当自用，好友行的本地确认不含它；总量与「部分归属未确认」写明', async t => {
  // 我借的 Claude：同一个运行时上 B 的两条授权（a）与 C 的授权（b）；这一轮执行记录还没拿到授权号，认不出是 B 还是 C。
  const lending = lendingEntry({ lent: [grantG1()], borrowed: [borrowA(), borrowA({ authorizationId: 'b', friend: C, title: 'Second' })] },
    [fact(RUNTIME, null, { asked: 'opus', input: 300 }), fact(MINE, 'g-1', { asked: 'opus', input: 30 })]);
  const { page } = await open(t, lendFriends(lending, mirrorLending(X, B, 'phone', [lrow(0, 80, 2), lrow(1, 150)])));
  // 消耗榜「我」卡片：这笔已知是借入，只是对端没确认：从 Agent 行扣出来，余量是「自用」；借入行写「借入（对端未确认）」，不显示成任何好友。
  headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
  const mine = sectOf(page, page.root, 'Agent');
  assert.equal(mine.length, 2, mine.join('|'));
  assert.ok(mine[0].startsWith('claude自用700 · '), mine[0]);
  assert.ok(mine[1].includes('借入（对端未确认）') && mine[1].includes('300 · ') && !mine[1].includes('借自'), mine[1]);
  assert.equal(sectOf(page, page.root, '其中已确认借入'), undefined, '对得齐就没有单列的一节');
  // 乞讨榜「我」卡片：借入总量 300 照旧；这笔单列成「借入（对端未确认）」，不写成某位好友，也写明原因。
  switchTo(page, '乞讨');
  assert.equal(page.all(n => n.attrs?.class === 'card')[0].children[0].textContent, '300Token');
  headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
  const begged = sectOf(page, page.root, '借自谁');
  assert.equal(begged.length, 1);
  assert.ok(begged[0].includes('借入（对端未确认）') && begged[0].includes('300 · ') && !begged[0].includes('好友'), begged[0]);
  assert.deepEqual(texts(page, 'lend-sum secondary num'), ['部分归属未确认']);
  // 慈善榜 B 那一行：本机确认的「借自 B」只有认得出的，没有这一笔（它不被算成 B 借给我的）；旧版好友没有对端明细，只写原因。
  const friend = await open(t, lendFriends(lending, mirrorLending(X, B, 'phone', [lrow(1, 150)])));
  openFriend(friend.page, '慈善');
  assert.deepEqual(texts(friend.page, 'lend-sum secondary num'), ['版本较旧，未含对端明细']);
  // 对照：授权号对得上 B（exact）的同样一笔，才算「本地确认借给我」。
  const known = lendingEntry({ lent: [grantG1()], borrowed: [borrowA(), borrowA({ authorizationId: 'b', friend: C, title: 'Second' })] }, [fact(RUNTIME, 'a', { asked: 'opus', input: 300 })]);
  const confirmed = await open(t, lendFriends(known, mirrorLending(X, B, 'phone', [lrow(1, 150)])));
  openFriend(confirmed.page, '慈善');
  assert.deepEqual(texts(confirmed.page, 'lend-sum secondary num'), ['版本较旧，未含对端明细 · 本地确认借给我 300']);
});

test('好友发来的真实发布体里同一型号既有已确认对端又有未归属部分：好友行照常列出已确认的借自 C、另写「另有 300 对端未确认」，不丢已确认对端也不伪造对端；同块完全确认的型号保持完整', async t => {
  // B 这天借入：opus 200 借自 C（确认）+ 300 候选指向 C、D 两位好友认不出（未确认），gpt-5 7 借自 C（确认）。
  const link = (authorizationId, friend) => ({ providerId: RUNTIME, authorizationId, friend, agent: 'claude', title: authorizationId });
  const linked = lendingMap([{ status: { lent: [], borrowed: [link('a', C), link('b', D)] } }]);
  const run = (authorizationId, usage) => ({ ...fact(RUNTIME, authorizationId, usage), startedAt: DAY + HOUR, endedAt: DAY + HOUR + 1 });
  const body = buildLendingSyncBodies([run('a', { asked: 'opus', input: 200 }), run(null, { asked: 'opus', input: 300 }), run('a', { asked: 'gpt-5', input: 7 })], linked, { now: NOW })['2026-11'];
  assert.deepEqual([body.models, body.rows.map(row => row[3]), body.peers, body.unresolvedRows], [['gpt-5', 'opus'], [7, 500], [C], [[1, 300, 0, 0, 0, 1]]], '旧 8 列 rows 里 opus 是 500；opus 那一行另记未归属 300');
  const sections = page => page.all(n => n.attrs?.class === 'sect' && n.children[0].textContent === '借自谁').map(n => n.children[1].children.map(li => li.textContent));
  // 消耗榜好友行：其中借入 500，已确认的借自 C 200 照列，另有 300 对端未确认。
  const usage = await open(t, friendsOf(sharedBy(body)));
  openFriend(usage.page);
  assert.deepEqual(texts(usage.page, 'lend-sum secondary num'), ['其中借入 500 · 另有 300 对端未确认']);
  assert.deepEqual(sections(usage.page), [[`借自 ${titleOf(C)}200 · ≈ $0.20 · 1 回合`]]);
  assert.ok(!usage.page.text().includes('部分归属未确认') && !usage.page.text().includes('版本较旧'), '不套用整块的笼统提示');
  // 乞讨榜好友行：opus 同样；同块完全确认的 gpt-5 展开后没有任何提示，对端完整。
  const begging = await open(t, friendsOf(sharedBy(body)));
  const opened = openFriend(begging.page, '乞讨');
  assert.deepEqual(texts(begging.page, 'lend-sum secondary num'), ['另有 300 对端未确认']);
  headOf(begging.page, 'gpt-5', opened).fire('click');
  assert.deepEqual(sections(begging.page), [[`借自 ${titleOf(C)}200 · ≈ $0.20 · 1 回合`], [`借自 ${titleOf(C)}7 · ≈ <$0.01 · 1 回合`]]);
  assert.deepEqual(texts(begging.page, 'lend-sum secondary num'), ['另有 300 对端未确认'], 'gpt-5 保持完整确认：没有提示');
});

test('好友的有效未归属块和另一个来源的降级块并存：「另有 N 对端未确认」与降级原因各写各的，已确认对端照列，坏块、旧版、超预算都不盖住已校验的未归属数量', async t => {
  // phone 块有效：opus 借入 500（C 200 + 300 没确认）；tablet 块是同一位好友另一个来源的 opus 借入 40。
  const link = (authorizationId, friend) => ({ providerId: RUNTIME, authorizationId, friend, agent: 'claude', title: authorizationId });
  const linked = lendingMap([{ status: { lent: [], borrowed: [link('a', C), link('b', D)] } }]);
  const run = (authorizationId, usage) => ({ ...fact(RUNTIME, authorizationId, usage), startedAt: DAY + HOUR, endedAt: DAY + HOUR + 1 });
  const valid = buildLendingSyncBodies([run('a', { asked: 'opus', input: 200 }), run(null, { asked: 'opus', input: 300 })], linked, { now: NOW })['2026-11'];
  assert.deepEqual([valid.peers, valid.unresolvedRows], [[C], [[0, 300, 0, 0, 0, 1]]]);
  const slow = [lrow(0, 40, 1)], line = `借自 ${titleOf(C)}200 · ≈ $0.20 · 1 回合`;
  const cases = [
    ['坏块', { ...lendingBodyOf(slow), peers: 'x', peerRows: [] }, '另有 300 对端未确认 · 对端明细无法识别，已忽略'],
    ['旧版块', lendingBodyOf(slow), '另有 300 对端未确认 · 部分记录版本较旧，仅展示已知对端'],
    ['超预算块', { ...lendingBodyOf(slow), peerDetailOmitted: 'budget' }, '另有 300 对端未确认 · 明细超预算已省略'],
  ];
  for (const [label, body, note] of cases) {
    const usage = await open(t, friendsOf(sharedBy(valid), sharedBy(body, B, 'tablet')));
    openFriend(usage.page);
    assert.deepEqual(texts(usage.page, 'lend-sum secondary num'), [`其中借入 540 · ${note}`], label);
    assert.deepEqual(lines(usage.page, detailOf(usage.page), '借自谁'), [line], `${label}：已确认的借自 C 照列`);
    const begging = await open(t, friendsOf(sharedBy(valid), sharedBy(body, B, 'tablet')));
    openFriend(begging.page, '乞讨');
    assert.deepEqual(texts(begging.page, 'lend-sum secondary num'), [note], label);
  }
});

test('消耗榜·「我」卡片的混合借入：同一 Agent、型号消耗 1000 里 200 确认借自 B、300 已知借入但对端没确认——对得齐时写 500「自用」、「借自 B」200、「借入（对端未确认）」300；对不齐时余量标「未分解」、绝不标「自用」，未确认的 300 不计入任何好友的本地确认', async t => {
  const status = { lent: [], borrowed: [borrowA(), borrowA({ authorizationId: 'b', friend: C, title: 'Second' })] };
  const lending = lendingEntry(status, [fact(RUNTIME, 'a', { asked: 'opus', input: 200 }), fact(RUNTIME, null, { asked: 'opus', input: 300 })]);
  const used = (input, ...rest) => [stateOf(X, { author: A, friends: [B, C, D, E], lastSyncAt: DAY + HOUR }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [{ ...bucket(DAY + 1000, input), turns: 2, reportedTurns: 2 }] }),
    mirrorToday(X, B, 'phone', [bucket(DAY + 3000, 50)]), mirrorToday(X, C, 'tab', [bucket(DAY + 3000, 10)]), ...rest];   // 这个 Agent 的 opus 记两个回合：两笔借入各占一个
  // 对得齐：两笔都从 Agent 行里扣掉，余量才是真正的自用。
  const { page } = await open(t, used(1000, lending, mirrorLending(X, B, 'phone', [lrow(1, 150)])));
  headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
  const agent = sectOf(page, page.root, 'Agent');
  assert.equal(agent.length, 3, agent.join('|'));
  assert.ok(agent[0].startsWith('claude自用500 · '), agent[0]);
  assert.ok(agent[1].includes('借入（对端未确认）') && agent[1].includes('300 · ') && !agent[1].includes('借自'), agent[1]);   // 同一 Agent 下按 Token 从大到小
  assert.ok(agent[2].includes(`借自 ${titleOf(B)}`) && agent[2].includes('200 · ') && !agent[2].includes('对端未确认'), agent[2]);
  assert.equal(sectOf(page, page.root, '其中已确认借入'), undefined);
  // 好友 B 的慈善榜行：本地确认借给我的只有确认的 200，未确认的 300 不在里面。
  const friend = await open(t, used(1000, lending, mirrorLending(X, B, 'phone', [lrow(1, 150)])));
  openFriend(friend.page, '慈善');
  assert.deepEqual(texts(friend.page, 'lend-sum secondary num'), ['版本较旧，未含对端明细 · 本地确认借给我 200']);
  // 对不齐：Agent 只有 400，先扣掉较大的未确认 300，剩 100 不够扣确认的 200：余量「未分解」，确认的 200 单列；任何一处都没有「自用」。
  const small = await open(t, used(400, lending));
  headOf(small.page, 'opus', small.page.all(n => n.attrs.class === 'models')[0]).fire('click');
  const rest = sectOf(small.page, small.page.root, 'Agent');
  assert.equal(rest.length, 2, rest.join('|'));
  assert.ok(rest[0].startsWith('claude未分解100 · '), rest[0]);
  assert.ok(rest[1].includes('借入（对端未确认）') && rest[1].includes('300 · '), rest[1]);
  const extra = sectOf(small.page, small.page.root, '其中已确认借入');
  assert.equal(extra.length, 1);
  assert.ok(extra[0].includes(`借自 ${titleOf(B)}`) && extra[0].includes('200 · '), extra[0]);
  assert.ok(!small.page.text().includes('自用'), '对不齐时没有「自用」');
  // 未确认的借入对不上任何 Agent 行（Agent 一节里没有它）：落进「其中已确认借入」写「借入（对端未确认）」，Agent 余量不称「自用」。
  const stray = lendingEntry({ lent: [], borrowed: [borrowA({ agent: 'gemini' }), borrowA({ authorizationId: 'b', friend: C, agent: 'gemini' })] }, [fact(RUNTIME, null, { asked: 'opus', input: 300 })]);
  const loose = await open(t, lendFriends(stray));
  headOf(loose.page, 'opus', loose.page.all(n => n.attrs.class === 'models')[0]).fire('click');
  assert.deepEqual(sectOf(loose.page, loose.page.root, 'Agent').map(line => line.split(' · ')[0]), ['claude1.00K']);
  const looseRest = sectOf(loose.page, loose.page.root, '其中已确认借入');
  assert.equal(looseRest.length, 1);
  assert.ok(looseRest[0].includes('借入（对端未确认）') && looseRest[0].includes('300 · '), looseRest[0]);
});

test('慈善榜、乞讨榜、经手转借的「我」卡片：对端没确认的格子写「借出（对端未确认）」「借入（对端未确认）」「经手（对端未确认）」，不显示成「好友」也不露空的名字', async t => {
  // 授权里的好友不是合法公钥：方向已确认（借出、经手、借入），对端认不出。
  const odd = lendingEntry({ lent: [grantG1({ friend: 'not-a-key' }), grantG1({ authorizationId: 'pkt', friend: 'not-a-key', title: '中转', role: 'transit', quota: undefined })], borrowed: [borrowA({ friend: 'not-a-key' })] },
    [fact(MINE, 'g-1', { asked: 'opus', input: 30 }), fact(MINE, 'pkt', { asked: 'opus', input: 9 }), fact(RUNTIME, 'a', { asked: 'opus', input: 20 })]);
  const { page } = await open(t, lendFriends(odd, mirrorLending(X, B, 'phone', [lrow(1, 5)])));
  switchTo(page, '慈善');
  headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
  const gave = sectOf(page, page.root, '借给谁');
  assert.equal(gave.length, 1);
  assert.ok(gave[0].includes('借出（对端未确认）') && gave[0].includes('30 · ') && !gave[0].includes('借给'), gave[0]);
  page.all(n => n.attrs?.class === 'transit-head')[0].fire('click');
  const list = page.all(n => n.attrs?.class === 'items transit-list')[0];
  assert.ok(list.textContent.includes('经手（对端未确认）') && list.textContent.includes('9 · '), list.textContent);
  switchTo(page, '乞讨');
  headOf(page, 'opus', page.all(n => n.attrs.class === 'models')[0]).fire('click');
  const begged = sectOf(page, page.root, '借自谁');
  assert.equal(begged.length, 1);
  assert.ok(begged[0].includes('借入（对端未确认）') && begged[0].includes('20 · ') && !begged[0].includes('借自'), begged[0]);
  assert.ok(!page.text().includes('好友 ') && !page.text().includes('undefined'));
});

test('消耗榜·接口名放宽后：请求来源的接口名清掉控制符与双向控制符；型号行与应用行的展开键不因名字里的分隔符碰撞', async t => {
  const SLOT = DAY + 3_600_000;
  const receipt = resourceUsageOf(X, { author: C, kind: 'coda/resource-usage', id: 'prov/2026-11-20', version: 1, sig: 'aa', body: { v: 1, provider: 'prov', day: '2026-11-20', unit: 'token', items: [
    { app: 'foo', model: { a: 'app|foo', i: 'evil‮api\u0007' }, slots: [[SLOT, 1000, 0, 0, 0]] },
    { app: 'foo', model: { a: 'app|foo' }, slots: [[SLOT, 500, 0, 0, 0]] }] } });
  const { page } = await open(t, [stateOf(X, { author: A, friends: [B] }), receipt]);
  page.all(n => n.tag === 'button', page.all(n => n.attrs?.class?.startsWith('row'))[0])[0].fire('click');
  await flush();
  const appHead = () => page.all(n => n.tag === 'button' && n.attrs.class === 'bar-head' && n.textContent.startsWith('foo'))[0];
  const modelHead = () => page.all(n => n.tag === 'button' && n.attrs.class === 'bar-head' && n.textContent.startsWith('app|foo'))[0];
  modelHead().fire('click');
  await flush();
  assert.equal(modelHead().attrs['aria-expanded'], 'true');
  assert.equal(appHead().attrs['aria-expanded'], 'false', '型号「app|foo」展开不连带应用「foo」');
  const text = page.text();
  assert.ok(text.includes('evil api'), '接口名清洗后显示');
  assert.ok(!text.includes('‮') && !text.includes('\u0007'));
});

test('逐层下钻与反向删胶囊：本人按模型、应用、设备、构成，删成员后只比较同型号，好友不见设备', async t => {
  const extra = [bucket(DAY, 10), { ...bucket(DAY, 90), agent: 'codex' }, { ...bucket(DAY, 70), model: 'mini' }];
  const { page } = await open(t, friendsOf(...usageOf(X, { author: A, sourceId: 'extra', buckets: extra }), lendingOfX({ lent: 30 })));
  const selected = label => assert.equal(page.button(label).attrs['aria-pressed'], 'true', label);
  selected('按成员');
  assert.equal(page.button('按设备'), undefined);
  rowButton(page, 0).click();
  selected('按模型');
  assert.ok(page.button('按设备'));
  drill(page, 'opus');
  selected('按应用');
  assert.match(detailOf(page).textContent, /自用/);
  drill(page, 'claude');
  selected('按设备');
  drill(page, 'Mac');
  selected('按构成');
  assert.equal(crumbs(page).length, 4);
  rowButton(page, 1).click();
  assert.equal(chips(page)[1].attrs['aria-pressed'], 'true');
  crumbs(page).at(-1).click();
  crumbs(page).at(-1).click();
  page.button('按构成').click();
  crumbs(page)[0].click();
  selected('按成员');
  assert.deepEqual(texts(page, 'amt num'), ['1.40K', '50']);
  assert.match(crumbs(page)[0].textContent, /模型: opus/);
  assert.equal(page.button('按设备'), undefined);
  rowButton(page, 1).click();
  assert.match(detailOf(page).textContent, /借自我/);
  assert.doesNotMatch(page.text(), /Mac|rig|phone|按设备/);
  page.button('重置').click();
  page.button('我的模型 ›').click();
  selected('按模型');
  assert.match(crumbs(page)[0].textContent, /成员: 我/);
});

test('新增柱按高亮沉底，浮层小计随指标和模式切换；构成不画虚构的回合', async t => {
  const { page, log } = await open(t, friendsOf());
  page.button('新增').click();
  const base = rect => Number(rect.attrs.y) + Number(rect.attrs.height);
  assert.equal(page.all(n => n.tag === 'polyline').length, 0);
  const second = groups(page)[1].children[0];
  assert.equal(second.tag, 'rect');
  assert.ok(base(second) < 176);
  chips(page)[1].click();
  const first = groups(page)[0].children[0];
  assert.equal(first.style.fill, second.style.fill);
  assert.equal(base(first), 176);
  assert.equal(groups(page)[1].attrs.opacity, '0.18');
  assert.equal(crumbs(page).length, 0);
  svgOf(page).fire('pointermove', { clientX: 40 });
  assert.deepEqual(texts(page, 'tip-sum num'), ['小计 1.35K']);
  page.button('$').click();
  svgOf(page).fire('pointerdown', { clientX: 40 });
  assert.deepEqual(texts(page, 'tip-sum num'), ['小计 $1.35']);
  page.button('我的模型 ›').click();
  preset(page, '近 7 天');
  for (const label of ['按模型', '新增', '$']) assert.equal(page.button(label).attrs['aria-pressed'], 'true');
  assert.equal(groups(page)[0].children.length, 7);
  page.button('回合').click();
  assert.deepEqual(texts(page, 'amt num'), ['2']);
  drill(page, 'opus');
  page.button('按构成').click();
  assert.match(page.text(), /回合不支持按 Token 构成拆分，共 2 个回合/);
  assert.equal(svgOf(page), undefined);
  page.button('Token').click();
  assert.equal(groups(page).length, 4);
});

test('长尾型号可单独拉进曲线或移回其他，换窗清理过期的固定、高亮和筛选', async t => {
  const recent = Array.from({ length: 6 }, (_, i) => ({ ...bucket(DAY, i + 10), model: 'plain-' + i }));
  const old = { ...bucket(DAY - 2 * 86_400_000, 5), model: 'older' };
  const { page, log } = await open(t, usageOf(X, { author: null, sourceId: 'x', buckets: [...recent, old] }));
  preset(page, '近 7 天');
  assert.equal(rowsOf(page).length, 5);
  page.button('展开全部 7 个型号').click();
  assert.equal(chips(page).at(-1).textContent, '其他（2）');
  const pin = () => page.all(n => n.attrs.class === 'pin act').at(-1).click();
  pin();
  assert.equal(crumbs(page).length, 1);
  assert.equal(chips(page)[5].textContent, 'older');
  assert.equal(chips(page).at(-1).textContent, '其他（1）');
  page.button('移回其他').click();
  assert.equal(chips(page).length, 6);
  pin();
  chips(page)[5].click();
  page.button('收起').click();
  assert.equal(rowsOf(page).length, 5);
  preset(page, '今天');
  preset(page, '近 7 天');
  assert.equal(chips(page).length, 6);
  assert.ok(chips(page).every(c => c.attrs['aria-pressed'] === 'false'));
  page.button('展开全部 7 个型号').click();
  drill(page, 'older');
  assert.equal(crumbs(page).length, 2);
  preset(page, '今天');
  assert.equal(crumbs(page).length, 1);
  assert.doesNotMatch(page.text(), /older/);
});

test('回执未读全与同步错误在三榜页脚保留', async t => {
  const state = stateOf(X, { author: A, error: '离线' });
  state.spec.receiptsIncomplete = true;
  const { page } = await open(t, [state]);
  for (const label of ['消耗', '慈善', '乞讨']) {
    switchTo(page, label);
    assert.match(texts(page, 'foot')[0], /资源消耗回执没读全.*Mac 同步出错：离线/);
  }
});

test('时间条逐日往返、最新禁用前进，弹层所有出口均恢复滚动', async t => {
  const { page, log } = await open(t, friendsOf());
  const disabled = () => page.button('›').getAttribute('disabled') !== null;
  assert.ok(disabled());
  for (const [arrow, label] of [['‹', '昨天'], ['‹', '11/18'], ['›', '昨天'], ['›', '今天']]) {
    page.button(arrow).click();
    assert.equal(log.headers.at(-1).text, label);
    assert.equal(disabled(), label === '今天');
  }
  for (const close of [() => page.button('取消').click(), () => page.dispatch('keydown', { key: 'Escape' }),
    () => page.all(n => n.attrs.class === 'scrim')[0].click(), () => page.button('近 6 小时').click()]) {
    timeButton(page).click();
    assert.equal(timeButton(page).attrs['aria-expanded'], 'true');
    assert.equal(log.scrolls.at(-1), false);
    assert.equal(page.button('今天').attrs['aria-pressed'], 'true');
    for (const label of ['近 6 小时', '近 24 小时', '今天', '昨天', '近 7 天', '本周', '近 30 天', '本月']) assert.ok(page.button(label));
    close();
    assert.equal(timeButton(page).attrs['aria-expanded'], 'false');
    assert.equal(page.all(n => n.attrs.role === 'dialog').length, 0);
    assert.deepEqual(log.scrolls.slice(-2), [false, true]);
  }
  assert.equal(log.headers.at(-1).text, '近 6 小时');
  assert.ok(disabled());
  assert.deepEqual(texts(page, 'xlabel'), ['11/19 22:00', '11/20 01:00', '11/20 04:00']);
  svgOf(page).fire('pointerdown', { clientX: 40 });
  assert.deepEqual(texts(page, 'tip-time secondary num'), ['11/19 22:00']);
});

function applyRange(page, type, a, b) {
  const [start, end] = page.all(n => n.attrs.type === type);
  start.value = a;
  end.value = b;
  page.button('应用').click();
}

test('日期含结束整天，历史单桶居中，时分按右开区间校验并应用', async t => {
  const old = bucket(DAY - 3 * 24 * HOUR + 23 * HOUR, 500);
  const { page, log } = await open(t, [stateOf(X, { author: A }),
    ...usageOf(X, { author: A, sourceId: 'x', buckets: [old, ...mac, bucket(DAY + HOUR, 20)] })]);
  timeButton(page).click();
  assert.match(page.text(), /当前目录最早从 11\/17 开始.*近 48 小时按 30 分钟/);
  applyRange(page, 'date', '2026-11-17', '2026-11-20');
  assert.match(page.text(), /结束日尚未过完/);
  applyRange(page, 'date', '2026-11-17', '2026-11-17');
  assert.deepEqual(log.scrolls, [false, true]);
  assert.deepEqual(log.headers.at(-1), { text: '11/17' });
  assert.match(page.text(), /超过 48 小时仅保留按 UTC 日汇总/);
  assert.deepEqual(texts(page, 'xlabel'), ['11/17']);
  assert.equal(groups(page)[0].children[1].attrs.cx, '193.0');
  assert.deepEqual(texts(page, 'amt num'), ['500']);
  page.button('新增').click();
  const { x, width } = groups(page)[0].children[0].attrs;
  assert.equal(Number(x) + Number(width) / 2, 193);
  timeButton(page).click();
  page.button('精确到时分').click();
  const apply = (a, b) => applyRange(page, 'datetime-local', '2026-11-20T' + a, '2026-11-20T' + b);
  apply('01:00', '01:00');
  assert.match(page.text(), /开始时间必须早于结束时间/);
  apply('05:00', '06:00');
  assert.match(page.text(), /开始时间不能晚于当前时刻/);
  apply('00:00', '06:00');
  assert.match(page.text(), /结束时间不能晚于当前时刻/);
  assert.equal(log.scrolls.at(-1), false);
  apply('00:00', '01:00');
  assert.equal(log.scrolls.at(-1), true);
  assert.equal(log.headers.at(-1).text, '11/20 00:00 – 01:00');
  assert.deepEqual(texts(page, 'xlabel'), ['00:00', '00:30']);
  assert.deepEqual(texts(page, 'amt num'), ['1.00K']);
  page.button('$').click();
  assert.equal(texts(page, 'ylabel')[0], '$0');
  assert.ok(texts(page, 'ylabel').every(v => v.startsWith('$')));
});

test('时钟只推进相对窗口，绝对窗口等目录变化再刷新，编辑中保留输入', async t => {
  const { page, log } = await open(t, friendsOf());
  const advance = async () => {
    mock.timers.tick(HOUR);
    page.intervals[0]();
    await flush();
  };
  const points = () => groups(page)[0].children[0].attrs.points.split(' ').length;
  assert.equal(points(), 9);
  await advance();
  assert.equal(points(), 11);
  timeButton(page).click();
  page.button('精确到时分').click();
  const start = page.all(n => n.tag === 'input')[0];
  start.value = '2026-11-20T00:00';
  await advance();
  assert.ok(start.isConnected);
  applyRange(page, 'datetime-local', start.value, '2026-11-20T02:00');
  const before = svgOf(page);
  assert.equal(points(), 4);
  await advance();
  assert.equal(svgOf(page), before);
  feed(log, [mirrorToday(Y, B, 'extra', [bucket(DAY, 500)])]);
  await flush();
  assert.notEqual(svgOf(page), before);
  assert.equal(points(), 4);
  assert.equal(log.headers.at(-1).text, '11/20 00:00 – 02:00');
});
