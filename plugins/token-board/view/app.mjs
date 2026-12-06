// Token 消耗榜页面：目录聚合视图，只读目录里本插件的记录（协议 token-board/usage@1），不给模块发消息，不逐台读。
// 不带 machine 的 `coda.watch` 把视图里各台的记录都给了：本机用量、这台的状态、镜像来的好友记录；第一次 watch 给完才画第一屏，
// 之后只在记录变化时重画（合到一帧）。时间窗按看页面这台设备的当地时间，用 rangeWindow 算；每次打开都从「今天」开始。
// 「我」卡片与好友榜之间的趋势图是 summarize 给的累计 Token（`trend`），用 SVG 画；拖动时只改浮层和竖线，不重画页面。
// 和好友之间的借用（summarize 的 `lending`）不单独成页：「我」卡片底部一行小字，榜单行展开后型号列表上方一块「借用」，型号明细的 Agent 一节里借用的部分单独成行；
// 没有借用时这些都不出现，页面和没有借用时一样。合计不变：借来的轮次本来就记在用的人名下。
// 页面没有分享开关（分享在插件设置里开关），最下面只写要人处理的提示；金额由各台的价格记录经 mergePrices 合成价格表后交给 summarize 折算。模型名等外来文字只经 textContent / 文本节点渲染，从不拼进 innerHTML。
import { identityTitles } from 'coda-view://lib/v1/accord.js';
import { summarize } from '../lib/merge.mjs';
import { mergePrices } from '../lib/prices.mjs';
import { cleanText, rangeWindow } from '../lib/usage.mjs';
import { accordName, loadAccordName } from './accord-name.mjs';
import { shortModel } from './model-name.mjs';

const coda = window.coda;
const root = document.getElementById('root');
const KIND = 'token-board/usage@1';
const RANGES = [{ id: 'today', label: '今天' }, { id: '7d', label: '近 7 天' }, { id: '30d', label: '近 30 天' }];
const PARTS = [['input', '输入'], ['output', '输出'], ['cacheRead', '缓存读'], ['cacheWrite', '缓存写']];
const TOP_MODELS = 5;
// 撤回没做完、又不是出错时，等的是什么。
const UNFINISHED = { needs_cert: '等代签证书续签', queued: '已排队，等好友网关处理', no_identity: '这台还没有好友身份', paused: '好友插件暂停了发布' };

let range = 'today';
let ready = false, queued = false, loadError = null;
let states = [], showAll = false, openError = null, prices = {}, highlight = null;
let lending = null, friendTitles = new Map();   // 这个时间窗的借用（lib/lending.mjs 的 summarizeLending）与好友的展示名   // highlight：点中的榜单行的线（行的作者；没有榜单行时的本机线是 ME）
const records = new Map();   // `<持有方>\n<记录 ID>` → 目录条目
const expanded = new Set();

const SVG = 'http://www.w3.org/2000/svg';
const build = (node, attrs, children) => {
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value); else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
  return node;
};
const h = (tag, attrs = {}, ...children) => build(document.createElement(tag), attrs, children);
const s = (tag, attrs = {}, ...children) => build(document.createElementNS(SVG, tag), attrs, children);

// ——— 数字 ———
function tokens(n) {
  if (!Number.isFinite(n)) return '0';
  if (n < 1000) return String(n);
  for (const [size, unit] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) if (n >= size) { const v = n / size; return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)}${unit}`; }
  return String(n);
}
const count = n => Number(n).toLocaleString('zh-CN');
const rangeLabel = () => RANGES.find(r => r.id === range).label;
const pad = n => String(n).padStart(2, '0');
// 金额：≥ $1000 整数加千分位，≥ $100 整数，≥ $0.01 两位小数，大于 0 不足 $0.01 写 <$0.01。
function money(n) {
  if (n >= 1000) return `$${Math.round(n).toLocaleString('en-US')}`;
  if (n >= 100) return `$${Math.round(n)}`;
  if (n >= 0.01) return `$${n.toFixed(2)}`;
  return n > 0 ? '<$0.01' : '$0';
}
const approx = n => `≈ ${money(n)}`;
// 金额：全部查得到价写「≈ $x」，全部查不到写「未计价」，部分查不到写「≈ $x · <Token> 未计价」（榜单行与借用行同一种写法）。
const worthOf = c => (!c.unpricedTokens ? approx(c.cost) : c.unpricedTokens >= c.totalTokens ? '未计价' : `${approx(c.cost)} · ${tokens(c.unpricedTokens)} 未计价`);
const hasPrice = model => Object.hasOwn(prices, model);
const clock = at => { const d = new Date(at); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

// ——— 读记录 ———
// 现有的先全部给完（await 到），再画第一屏；之后的变化合到一帧里重画。
function changed() {
  if (!ready || queued) return;
  queued = true;
  (globalThis.requestAnimationFrame ?? queueMicrotask)(() => { queued = false; render(); });
}
Promise.resolve(coda.watch(KIND, ({ type, entry }) => {
  const key = `${entry.owner}\n${entry.id}`;
  if (type === 'DELETED') records.delete(key); else records.set(key, entry);
  changed();
})).catch(error => { loadError = error?.message ?? String(error); }).then(() => { ready = true; render(); });
// 昵称的统一样式（曜金、铂银、寒霜尾号）异步接入，到了就重画一次；旧版客户端没有这个模块时照旧显示普通文字。
loadAccordName(changed);
// 跨过午夜后「今天」要跟着变：按当前时刻重算窗口，不读任何东西。
setInterval(changed, 60_000);

// ——— 顶栏与工具栏 ———
try { coda.header({ text: null, segments: { items: RANGES, selected: range } })?.catch?.(() => {}); } catch {}
coda.on?.('header', ({ id }) => {
  if (!RANGES.some(r => r.id === id)) return;
  range = id; showAll = false;
  render();
});
// ——— 画面 ———
function render() {
  const { from, to } = rangeWindow(range, Date.now());
  const all = [...records.values()];
  prices = mergePrices(all.filter(entry => entry.spec?.record === 'prices').map(entry => entry.spec));
  const board = summarize(all, { from, to, prices, range });
  states = board.states;
  lending = board.lending;
  // 好友的展示名：榜单上有的用榜单的（同一套去重），没上榜的（没分享）按借用里出现的好友另算。
  const listed = new Map(board.board.entries.map(entry => [entry.author, entry.displayId]));
  const others = identityTitles([...lending.friends.keys()].filter(author => !listed.has(author)));
  friendTitles = new Map([...others, ...listed]);
  selves = new Set(board.board.entries.filter(entry => entry.self).map(entry => entry.author));
  const lines = trendLines(board);
  root.replaceChildren(h('div', { class: 'page' }, [mine(board.mine), lines.length ? trendCard(board.trend, lines) : null, leaderboard(board.board, new Map(lines.map(line => [line.id, line.color]))), bottom()]));
}

function mine(total) {
  const body = !total.totalTokens && !total.turns ? h('p', { class: 'empty' }, `${rangeLabel()}没有用量`) : h('div', { class: 'card' },
    h('div', { class: 'big num' }, tokens(total.totalTokens), h('small', {}, 'Token')),
    h('div', { class: 'sub' }, `${approx(total.cost)} 按 API 价 · ${count(total.turns)} 个回合`),
    stack(total),
    legend(total),
    mineLending(),
    modelList(total.models, total.totalTokens, 'local', showAll ? Infinity : TOP_MODELS),
    unpriced(total));
  return h('section', {}, h('h2', {}, total.machines.length ? `我 · ${total.machines.join('、')}` : '我'), body);
}

// ——— 趋势图 ———
const ME = 'me';
const PALETTE = [['orange', '#ff9500'], ['green', '#34c759'], ['pink', '#ff2d55'], ['purple', '#bf5af2'], ['teal', '#30b0c7']];
const MAX_LINES = 8;   // 榜单前 8 位和自己的行
const cssColor = ([name, fallback]) => `var(--coda-${name}, ${fallback})`;
const dot = color => { const node = h('i', { class: 'dot' }); node.style.background = color; return node; };
// 画哪几条线（`author` 只在名字是 Accord 昵称时给，单一本人的「我」没有）：每个榜单行一条（取这一行自己的线），榜单没有行时只有「我」的本机合计；自己的行用强调色，好友行按榜单顺序从色板里轮着取，
// 只画榜单前 8 位和自己的行；所有人都没有用量就一条也不画。
function trendLines({ board, trend }) {
  if (!trend.lines.some(line => line.cumulative.at(-1) > 0)) return [];
  const rows = new Map(board.entries.map(entry => [entry.author, entry])), selves = trend.lines.filter(line => line.self).length;
  let taken = 0;
  return trend.lines.flatMap(line => {
    const row = rows.get(line.author), id = line.author ?? ME;
    if (line.self) return [{ id, author: selves > 1 ? line.author : null, self: true, name: selves > 1 ? row.displayId : '我', color: cssColor(['accent', '#0a84ff']), cumulative: line.cumulative }];
    return row.rank <= MAX_LINES ? [{ id, author: line.author, self: false, name: row.displayId, color: cssColor(PALETTE[taken++ % PALETTE.length]), cumulative: line.cumulative }] : [];
  });
}
// y 轴刻度：3 到 5 条网格（含 0），步长取 1、2、2.5、5 乘 10 的幂。
function niceTicks(max) {
  const raw = Math.max(max, 4) / 4, pow = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map(k => k * pow).find(v => v >= raw);
  return Array.from({ length: Math.ceil(Math.max(max, 4) / step) + 1 }, (_, i) => i * step);
}
const monthDay = at => { const d = new Date(at); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const W = 360, H = 200, LEFT = 40, RIGHT = 14, TOP = 10, BOTTOM = 24;
function trendCard({ starts }, lines) {
  const today = range === 'today', last = starts.length - 1;
  // 今天的横轴是当地零点到当地次日零点（夏令时切换日是 23 或 25 小时）；折线、游标、钟点刻度都按它算位置。
  const first = new Date(starts[0]), clockAt = hour => new Date(first.getFullYear(), first.getMonth(), first.getDate(), hour).getTime(), span = clockAt(24) - starts[0];
  const frac = starts.map((start, i) => (today ? (start - starts[0]) / span : i / last));   // 每个桶在横轴上的位置（0～1）
  const ticks = niceTicks(Math.max(...lines.map(line => line.cumulative.at(-1))));
  const x = f => LEFT + f * (W - LEFT - RIGHT), y = v => TOP + (1 - v / ticks.at(-1)) * (H - TOP - BOTTOM);
  const labels = today ? [0, 6, 12, 18, 24].map(hour => [(clockAt(hour) - starts[0]) / span, String(hour)]) : [[0, monthDay(starts[0])], [frac[last >> 1], monthDay(starts[last >> 1])], [1, '今天']];
  const lit = lines.some(line => line.id === highlight);
  const drawn = [...lines.filter(line => !line.self), ...lines.filter(line => line.self)].map(line => {   // 自己的线最后画，在最上层
    const isMe = line.self, path = s('polyline', { points: line.cumulative.map((v, i) => `${x(frac[i]).toFixed(1)},${y(v).toFixed(1)}`).join(' '), fill: 'none', 'stroke-width': isMe ? 2.5 : 1.8, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' });
    const end = s('circle', { cx: x(frac[last]).toFixed(1), cy: y(line.cumulative[last]).toFixed(1), r: isMe ? 3.5 : 3 });
    path.style.stroke = line.color; end.style.fill = line.color;
    return s('g', { class: 'line', opacity: lit && line.id !== highlight ? 0.18 : undefined }, path, end);
  });
  const cursor = s('line', { class: 'cursor', y1: TOP, y2: H - BOTTOM }), tip = h('div', { class: 'tip' });
  cursor.style.display = 'none'; tip.style.display = 'none';
  const hide = () => { cursor.style.display = 'none'; tip.style.display = 'none'; };
  // 按下或移动：横向位置取最近的桶，竖线落在那一桶上，浮层按数值从大到小列出各线。
  const show = event => {
    const box = svg.getBoundingClientRect(), at = (((event.clientX - box.left) / box.width) * W - LEFT) / (W - LEFT - RIGHT);
    const i = frac.reduce((best, f, j) => (Math.abs(f - at) < Math.abs(frac[best] - at) ? j : best), 0);
    cursor.setAttribute('x1', x(frac[i]).toFixed(1)); cursor.setAttribute('x2', x(frac[i]).toFixed(1)); cursor.style.display = '';
    tip.replaceChildren(h('div', { class: 'tip-time secondary num' }, today ? clock(starts[i]) : monthDay(starts[i])),
      ...lines.map(line => [line, line.cumulative[i]]).sort((a, b) => b[1] - a[1]).map(([line, v]) => h('div', { class: 'tip-row' }, dot(line.color), h('span', { class: 'truncate' }, accordName({ author: line.author, title: line.name })), h('b', { class: 'num' }, tokens(v)))));
    tip.style.left = `${(x(frac[i]) / W) * 100}%`; tip.style.transform = at > 0.5 ? 'translateX(calc(-100% - 8px))' : 'translateX(8px)'; tip.style.display = '';
  };
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', role: 'img', 'aria-label': `${rangeLabel()}累计 Token`, onpointerdown: show, onpointermove: show, onpointerup: hide, onpointercancel: hide, onpointerleave: hide },
    ticks.map(v => s('line', { class: 'grid', x1: LEFT, x2: W - RIGHT, y1: y(v).toFixed(1), y2: y(v).toFixed(1) })),
    ticks.map(v => s('text', { class: 'ylabel', x: LEFT - 6, y: (y(v) + 3.5).toFixed(1), 'text-anchor': 'end' }, tokens(v))),
    labels.map(([f, text], i) => s('text', { class: 'xlabel', x: x(f).toFixed(1), y: H - 6, 'text-anchor': i === 0 ? 'start' : i === labels.length - 1 ? 'end' : 'middle' }, text)),
    drawn, cursor);
  svg.style.touchAction = 'pan-y';   // 竖着滑仍然滚动页面，横着拖才是看数
  return h('section', {}, h('h2', {}, `${rangeLabel()}累计`), h('div', { class: 'card trend' }, h('div', { class: 'plot' }, svg, tip)));
}

// 查不到价的型号没算进金额：写出 Token 数和最多两个型号名。
function unpriced(total) {
  if (!total.unpricedTokens) return null;
  const names = total.models.filter(m => m.unpricedTokens > 0).map(m => shown(shortModel(m.model)));
  return h('div', { class: 'unpriced' }, `另有 ${tokens(total.unpricedTokens)} 的型号查不到公开价格，没算进金额（${names.slice(0, 2).join('、')}${names.length > 2 ? '…' : ''}）`);
}

function stack(c) {
  if (!c.totalTokens) return null;
  return h('div', { class: 'stack' }, PARTS.map(([key]) => { const s = h('span', { class: `c-${key}` }); s.style.width = `${(c[key] / c.totalTokens) * 100}%`; return s; }));
}

const legend = c => h('div', { class: 'legend' }, PARTS.map(([key, label]) => h('div', {}, h('span', {}, h('i', { class: `c-${key}` }), label), h('b', { class: 'num' }, tokens(c[key])))));

// 型号行写短名（view/model-name.mjs），展开后第一行是完整型号名；数字一格不折行，名字放不下就省略。
// 型号行都能点开：回合、占比、缓存命中、四项 Token，按 Agent、设备（「我」且不止一台有用量）、请求来源（有区分价值时）拆开。
// 请求来源：只有一个请求项、它的 asked 就是型号名、又没有服务时不列（和型号名同名，没有信息）。
const hasItems = m => m.items.length > 1 || m.items.some(item => (item.asked ?? m.model) !== m.model || (item.api && item.api !== m.model));
// 型号名、asked、Agent、机器名是身份或外来文字，原样存取；清洗只在显示时做。
const shown = text => cleanText(text, 200) ?? '?';
const percent = value => (value === 0 ? '0%' : value < 0.1 ? '<0.1%' : `${value.toFixed(1)}%`);
const worth = (c, priced) => (priced ? approx(c.cost) : '未计价');
const usedBy = (c, priced) => `${tokens(c.totalTokens)} · ${worth(c, priced)} · ${count(c.turns)} 回合`;
const section = (title, rows, priced) => h('div', { class: 'sect' }, h('div', { class: 'sect-title' }, title), h('ul', { class: 'items' }, rows.map(([name, note, c]) => h('li', { class: 'bar-line' },
  h('span', { class: 'truncate' }, name), note ? h('span', { class: 'secondary truncate' }, note) : null, h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, usedBy(c, priced))))));
// 型号明细的 Agent 一节：借用的部分从它所在的 Agent 行里拆出来单独成行，两行合计等于原来的小计。
// 「我」卡片（各台本机用量的合计，借来的轮次就在里面）拆出借来的；好友那一行拆出 TA 借我的（算在 TA 的合计里）。
// 榜单上「我」那几行可能含别的身份、别的设备，借用对不上是哪个身份的，不拆。
// 只在原 Agent 行的每一项（四项 Token、回合、未计价 Token）都不少于借用格子时才拆，余下的就是原行减去借用，各项、金额、回合都对得回原小计；
// 不够拆（好友的记录只留前几个 Agent，或用量桶与执行记录对不齐）的格子不列，原行原样留着。
const SPLIT = ['input', 'output', 'cacheRead', 'cacheWrite', 'turns', 'totalTokens', 'unpricedTokens'];
function splitAgents(m, agents, scope) {
  const cells = scope === 'local' ? (lending?.byModel.get(m.model) ?? []).filter(cell => cell.dir === 'in')
    : selves.has(scope) ? [] : (lending?.byModel.get(m.model) ?? []).filter(cell => cell.dir === 'out' && cell.friend === scope);
  const rows = agents.map(a => ({ ...a })), borrowed = [];
  for (const cell of cells) {
    const from = rows.find(a => a.agent === cell.agent && SPLIT.every(field => (a[field] ?? 0) >= (cell[field] ?? 0)));
    if (!from) continue;
    for (const field of SPLIT) from[field] = (from[field] ?? 0) - (cell[field] ?? 0);
    from.cost = (from.cost ?? 0) - cell.cost;
    borrowed.push(cell);
  }
  return { rows: rows.filter(a => a.totalTokens > 0 || a.turns > 0), borrowed };
}
function modelDetail(m, total, scope) {
  const cacheBase = m.input + m.cacheRead + m.cacheWrite;
  const priced = hasPrice(m.model), facts = [worth(m, priced), `${count(m.turns)} 回合`, total > 0 ? `占 ${percent((m.totalTokens / total) * 100)}` : null, m.cacheRead > 0 && cacheBase > 0 ? `缓存命中 ${percent((m.cacheRead / cacheBase) * 100)}` : null].filter(Boolean);
  const agents = (m.agents ?? []).filter(a => a.agent != null && a.agent !== '_');
  const direct = m.items.some(item => item.api);
  return h('div', { class: 'mdetail' },
    shortModel(m.model) !== m.model ? h('div', { class: 'mid secondary selectable' }, shown(m.model)) : null,
    h('div', { class: 'facts secondary num' }, facts.join(' · ')), stack(m), legend(m),
    agentSection(splitAgents(m, agents, scope), priced, scope),
    m.machines?.length > 1 ? section('设备', m.machines.map(x => [shown(x.machine), null, x]), priced) : null,
    hasItems(m) ? section('请求来源', m.items.map(item => { const name = item.asked ?? m.model; return [shown(name), item.api ? (item.api !== name ? item.api : null) : direct ? '直连' : null, item]; }), priced) : null);
}
function modelList(models, total, scope, limit) {
  if (!models?.length) return null;
  const rows = models.slice(0, limit).map(m => {
    const fill = h('span', {}), key = `${scope}|${m.model}`, open = expanded.has(key);
    fill.style.width = `${total ? Math.max(1, Math.round((m.totalTokens / total) * 100)) : 0}%`;
    return h('li', {},
      h('button', { class: 'bar-head', 'aria-expanded': open ? 'true' : 'false', onclick: () => { if (open) expanded.delete(key); else expanded.add(key); render(); } },
        h('div', { class: 'bar-line' }, h('span', { class: 'truncate' }, shown(shortModel(m.model))), h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, `${tokens(m.totalTokens)} · `, hasPrice(m.model) ? h('b', {}, money(m.cost)) : '未计价'), h('span', { class: 'chev', 'aria-hidden': 'true' })), h('div', { class: 'bar' }, fill)),
      open ? modelDetail(m, total, scope) : null);
  });
  return h('ul', { class: 'models' }, rows, models.length > limit ? h('button', { class: 'more', onclick: () => { showAll = true; render(); } }, `展开全部 ${models.length} 个型号`) : null);
}

// ——— 借用 ———
let selves = new Set();   // 榜单上「我」那几行的作者：型号明细按它认出是自己
const friendName = author => accordName({ author, title: friendTitles.get(author) ?? '好友' });
function agentSection({ rows, borrowed }, priced, scope) {
  if (!rows.length && !borrowed.length) return null;
  return h('div', { class: 'sect' }, h('div', { class: 'sect-title' }, 'Agent'), h('ul', { class: 'items' },
    rows.map(a => h('li', { class: 'bar-line' }, h('span', { class: 'truncate' }, shown(a.agent)), h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, usedBy(a, priced)))),
    borrowed.map(cell => h('li', { class: 'bar-line' }, h('span', { class: 'truncate' }, shown(cell.title || cell.agent || 'Agent')),
      h('span', { class: 'btag in' }, scope === 'local' ? h('span', {}, '借自 ', friendName(cell.friend)) : '借自我'),
      h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, usedBy(cell, priced))))));
}
const pad2 = n => String(n).padStart(2, '0');
const untilDay = at => { const d = new Date(at); return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
// 出借授权的额度（借入的没有：出借方的额度这边看不到）：时间窗还没过的写「额度 已用/上限 轮（到 MM-DD）」，有累计上限再写「累计 已用/上限」；
// 读数未知（执行记录没读全，或累计读数对不上运行时）写「?」，不拿部分计数充数。额度条取两者里用得更多的那个，未知的不画条。
function quotaOf(quota) {
  if (!quota) return null;
  const parts = [], shares = [];
  const used = (value, limit) => { if (value === null || value === undefined) return '?'; shares.push(limit ? Math.min(1, value / limit) : 1); return count(value); };
  if (quota.to > Date.now()) parts.push(`额度 ${used(quota.used, quota.limit)}/${count(quota.limit)} 轮（到 ${untilDay(quota.to)}）`);
  if (quota.totalLimit !== undefined) parts.push(`累计 ${used(quota.totalUsed, quota.totalLimit)}/${count(quota.totalLimit)} 轮`);
  if (!parts.length) return null;
  const known = shares.length && !parts.some(part => part.includes('?')), share = Math.max(0, ...shares), fill = h('span');
  fill.style.width = `${Math.round(share * 100)}%`;
  return h('span', { class: 'quota' }, parts.join(' · '), known ? h('span', { class: share > 0.7 ? 'qbar low' : 'qbar' }, fill) : null);
}
// 借用行右侧的数字：总量、金额（及未计价量）、回合各自不折行，彼此之间窄屏时可以折到下一行，不撑出榜单的宽度。
const lendNumbers = parts => h('span', { class: 'num secondary' }, parts.flatMap((part, i) => [i ? ' · ' : null, h('span', { class: 'part' }, part)]));
function lendLine(dir, label, line) {
  // 执行记录没报型号的记成 unknown：说明里只列认得出的型号。
  const note = [shown(line.title || line.agent || 'Agent'), ...line.models.filter(model => model !== 'unknown').slice(0, 2).map(model => shown(shortModel(model)))].join(' · ');
  const quota = dir === 'out' ? quotaOf(line.quota) : null;
  return h('div', { class: 'lend-row' }, h('span', { class: `dir ${dir}` }, label), h('span'),
    lendNumbers([tokens(line.totalTokens), ...worthOf(line).split(' · '), `${count(line.turns)} 回合`]),
    h('span', { class: 'note' }, note, quota ? [' · ', quota] : null));
}
const PARTIAL = '借用记录太多没读全，数字可能偏少。';
let lendOpen = false;   // 「我」卡片底部的借用明细展开没有
// 按好友逐条：借自谁、借给谁，每条授权一行。
const byFriendLines = () => [...lending.friends].flatMap(([friend, { in: inn, out }]) => [
  ...inn.map(line => lendLine('in', h('span', {}, '借自 ', friendName(friend)), line)),
  ...out.map(line => lendLine('out', h('span', {}, '借给 ', friendName(friend)), line))]);
// 榜单行展开后型号列表上方的「借用」：好友那一行只列我和 TA 之间的，「我」那一行按好友逐条列（只有一个本人身份时；几个身份分不出借用归谁）；
// 每条授权一行。没有借用不画。
function lendBlock(e) {
  if (!lending) return null;
  let rows;
  if (e.self) {
    if (selves.size > 1) return null;   // 几个本人身份分不出借用归谁：按好友的明细在「我」卡片底部展开
    rows = byFriendLines();
  } else {
    const mine = lending.friends.get(e.author);
    rows = mine ? [...mine.in.map(line => lendLine('in', 'TA 借给我', line)), ...mine.out.map(line => lendLine('out', '我借给 TA', line))] : [];
  }
  if (!rows.length) return null;
  // 没有说明小字；只有执行记录没读全时写一句。
  return h('div', { class: 'lend' }, h('div', { class: 'lend-title' }, '借用'), rows, lending.incomplete ? h('p', { class: 'lend-hint' }, PARTIAL) : null);
}
// 「我」卡片底部一行小字：借入、借出各多少，点开看按好友的明细（视图里各台的借用合在一起，不分本人身份）；没读全时另写一句。
// 没有借用、也不是没读全时整行不出现。
function mineLending() {
  const { in: inn, out } = lending?.totals ?? {};
  const used = inn?.totalTokens || inn?.turns || out?.totalTokens || out?.turns;
  if (!used && !lending?.incomplete) return null;
  const partial = lending.incomplete ? h('span', { class: 'warn' }, PARTIAL) : null;
  if (!used) return h('div', { class: 'mine-lend num' }, partial);
  const summary = [inn.totalTokens || inn.turns ? h('span', {}, `借自 ${count(inn.friends)} 位好友 `, h('b', {}, tokens(inn.totalTokens)), '（已计入）') : null,
    out.totalTokens || out.turns ? h('span', {}, `借给 ${count(out.friends)} 位好友 `, h('b', {}, tokens(out.totalTokens)), '（计入好友）') : null];
  return h('div', {},
    h('button', { class: 'mine-lend num', 'aria-expanded': lendOpen ? 'true' : 'false', onclick: () => { lendOpen = !lendOpen; render(); } }, summary, h('span', { class: 'chev', 'aria-hidden': 'true' }), partial),
    lendOpen ? h('div', { class: 'lend open' }, byFriendLines()) : null);
}

// 好友页由好友插件提供；打不开（没装好友插件等）写在页脚。
async function addFriend() {
  try { await coda.open({ plugin: 'friends', view: 'friends', args: { add: true } }); openError = null; }
  catch (error) { openError = error?.message ?? String(error); }
  render();
}
const addButton = () => h('button', { class: 'act', onclick: addFriend }, '添加好友');

function leaderboard({ friends, entries, unshared }, colors) {
  if (!friends) return h('section', {}, h('h2', {}, '好友榜'), h('p', { class: 'empty' }, '还没有好友。加了好友、对方也开着分享，就能在这里比一比。'), h('div', { class: 'empty-act' }, addButton()));
  return h('section', {},
    h('h2', {}, '好友榜', addButton()),
    h('div', { class: 'list' }, entries.map(e => entry(e, colors.get(e.author)))),
    unshared ? h('p', { class: 'empty small' }, `还有 ${unshared} 位好友没有分享`) : null);
}

// 榜单行的副行：有查不到价的 Token 时写明；全部查不到价，金额位置写「未计价」。
const rowNote = e => [worthOf(e), `${count(e.turns)} 回合`].join(' · ');

// 点一行：展开或收起明细，同时突出这个人的线（再点一次取消）；颜色是图上这条线的颜色，不在图上的没有。
function entry(e, color) {
  const open = expanded.has(e.author), id = e.author;
  return h('div', { class: e.self ? 'row me' : 'row' },
    h('button', { 'aria-expanded': open ? 'true' : 'false', onclick: () => { if (open) expanded.delete(e.author); else expanded.add(e.author); highlight = highlight === id ? null : id; render(); } },
      h('span', { class: 'rank num' }, String(e.rank)),
      color ? dot(color) : null,
      h('span', { class: 'who' }, h('span', { class: 'n' }, h('span', { class: 'truncate' }, accordName({ author: e.author, title: e.displayId })), e.self ? h('span', { class: 'tag' }, '我') : null), h('span', { class: 's num' }, rowNote(e))),
      h('span', { class: 'amt num' }, tokens(e.totalTokens))),
    open ? h('div', { class: 'detail' }, lendBlock(e), e.models.length ? modelList(e.models, e.totalTokens, e.author, Infinity) : h('p', { class: 'empty' }, '没有模型明细')) : null);
}

// 页面最下面只写要人处理的提示（读不到记录、打不开好友页、证书过期、同步出错、撤回没完成），没有就什么都不画。
function bottom() {
  const lines = [];
  if (loadError) lines.push(`读不到记录：${loadError}`);
  if (openError) lines.push(`打不开好友页：${openError}`);
  if (states.some(state => state.share && state.syncState === 'needs_cert')) lines.push('代签证书已过期，打开 Coda 续签后自动补发');
  for (const state of states) if (state.error) lines.push(`${state.machine} 同步出错：${state.error}`);
  // 关了分享，撤回没完成的写原因，出错的写是哪台。
  lines.push(...new Set(states.filter(state => state.withdrawal).map(state => `${state.withdrawal.state === 'error' ? `${state.machine} ` : ''}已关闭分享，已发布的记录还没撤回完：${UNFINISHED[state.withdrawal.state] ?? state.withdrawal.error}`)));
  return lines.length ? h('div', { class: 'foot' }, lines.map(text => h('span', { class: 'warn' }, text))) : null;
}
