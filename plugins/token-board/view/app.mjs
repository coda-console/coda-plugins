// Token 消耗榜页面：目录聚合视图，读目录里本插件的记录（协议 token-board/usage@1），不给模块发消息，不逐台读；看得见、时间段又包含此刻时另开这台模块的流 `live`，
// 收到的实时来源换掉目录里同一条当天曲线（lib/merge.mjs 的 withLive），其余照旧。
// 不带 machine 的 `coda.watch` 把视图里各台的记录都给了：本机用量、这台的状态、镜像来的好友记录；第一次 watch 给完、实时的第一批也到了（最多等半秒，见 live.mjs）才画第一屏，
// 之后只在记录变化时重画（合到一帧）。看不见时不画，切回来也等这一批，这段时间屏上一直是离开时那一屏。时间窗按看页面这台设备的当地时间，用 rangeWindow 算；每次打开都从「今天」开始。
// 榜单与曲线查询 Cube；重画时同一个人、同一个型号沿用同一个节点（dom.mjs），只改变了的文字、只挪换了名次的那几栏。
// 好友发来的借入汇总带直接对端（借自谁）：好友的型号展开后列出，对端是我的写「借自我」，第三方按统一的展示名；已确认的对端照列，没确认出对端的那部分另写「另有 N 对端未确认」，
// 不伪造对端；版本较旧、预算省略等没有对端明细的，写明原因，不猜。本机已确认方向、对端没确认的借用（格子的好友为空串）写「借入（对端未确认）」，不当作自用，也不记到任何好友名下。
// 页面没有分享开关（用量默认向好友公开），最下面只写要人处理的提示；金额由各台的价格记录经 mergePrices 合成价格表后交给 summarize 折算。模型名等外来文字只经 textContent / 文本节点渲染，从不拼进 innerHTML。
import { DIMENSIONS, DRILL_ORDER, curvePoints, dimensionLabel, queryCube, removeFilter, sliceFacts, totals } from '../lib/cube.mjs';
import { UNSIGNED, summarize, withLive } from '../lib/merge.mjs';
import { mergePrices } from '../lib/prices.mjs';
import { cleanText, unreported } from '../lib/usage.mjs';
import { RANGES, SLOT_MS, canShiftForward, midnight, relative, resolveWindow, shiftWindow } from '../lib/time-window.mjs';
import { accordName, loadAccordName } from './accord-name.mjs';
import { create, draw, h, patch, s, widget } from './dom.mjs';
import { dots } from './dots.mjs';
import { liveSources } from './live.mjs';
import { shortModel } from './model-name.mjs';
import { rolling } from './roller.mjs';

const coda = window.coda;
const root = document.getElementById('root');
const KIND = 'token-board/usage@1';
const labels = { '6h': '近 6 小时', '24h': '近 24 小时', today: '今天', yesterday: '昨天', '7d': '近 7 天', week: '本周', '30d': '近 30 天', month: '本月' };
const PARTS = [['input', '输入'], ['output', '输出'], ['cacheRead', '缓存读'], ['cacheWrite', '缓存写']];
const TOP_MODELS = 5;
// 空间里还没升级的旧机关了分享、撤回没做完又不是出错时，等的是什么（页脚继续兼容显示）。
const UNFINISHED = { needs_cert: '等代签证书续签', queued: '已排队，等好友网关处理', no_identity: '这台还没有好友身份', paused: '好友插件暂停了发布' };

let selection = relative('today'), picker, now, from, to;
let ready = false, queued = false, loadError = null;
let states = [], showAll = false, openError = null, prices = {}, highlight = null;
let lending = null, borrowed = new Map(), friendTitles = new Map();   // 这个时间窗里本机的借用（lib/lending.mjs 的 summarizeLending）、好友分享的借入、各人的展示名
const records = new Map();   // `<持有方>\n<记录 ID>` → 目录条目
const expanded = new Set();

// ——— 数字 ———
function tokens(n) {
  if (!Number.isFinite(n)) return '0';
  if (n < 1000) return String(n);
  for (const [size, unit] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) if (n >= size) { const v = n / size; return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)}${unit}`; }
  return String(n);
}
const count = n => Number(n).toLocaleString('zh-CN');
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
// 一行 Token 是 0、又有没报用量的回合：用了多少不知道，不写「0」和「$0」。
const SILENT = '没报用量';
const silent = c => !c.totalTokens && unreported(c) > 0;
const turnsOf = c => `${count(c.turns)} 回合${unreported(c) > 0 ? `（${count(unreported(c))} 个没报用量）` : ''}`;
const hasPrice = model => Object.hasOwn(prices, model);
const clock = at => { const d = new Date(at); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

// ——— 读记录 ———
// 现有的先全部给完（await 到），再画第一屏；之后的变化合到一帧里重画。
// 轮到这一帧时页面看不见、或正在等实时的第一批，就不画，切回来、等完时会再来一次：App 把页面藏着时动画帧照给，
// 那时没接着实时，画出来是短的那条，切回来就先看到它；在后台排下的那一帧，也可能切回来才轮到。
function changed() {
  if (!ready || queued) return;
  queued = true;
  (globalThis.requestAnimationFrame ?? queueMicrotask)(() => { queued = false; if (!document.hidden && !live.waiting) refresh(); });
}
Promise.resolve(coda.watch(KIND, ({ type, entry }) => {
  const key = `${entry.owner}\n${entry.id}`;
  if (type === 'DELETED') records.delete(key); else records.set(key, entry);
  changed();
})).catch(error => { loadError = error?.message ?? String(error); }).then(() => { ready = true; follow(); changed(); });   // 先开流，changed 就会等它的第一批
// 昵称的统一样式（曜金、铂银、寒霜尾号）异步接入，到了就把已画的昵称换掉；旧版客户端没有这个模块时照旧显示普通文字。
let nameStyle = 0;
loadAccordName(() => { nameStyle++; changed(); });
const makeName = (author, title) => accordName({ author, title });
const nameOf = (author, title) => widget(makeName, [author, title, nameStyle]);
// 曲线画到此刻、「N 分钟前更新」、跨过午夜后的「今天」都跟着时钟走：每分钟按当前时刻重算，不读任何东西。
setInterval(changed, 60_000);

// ——— 实时 ———
// 页面看得见、时间段又包含此刻，才开着自己这台模块的流；别的时候关掉，各台机器与好友也就不再往外发。没有这条流（还没升级）就照目录里的记录画。
const live = liveSources(changed);
function follow() {
  now = Date.now();
  ({ from, to } = resolveWindow(selection, now));
  const state = !document.hidden && from <= now && now < to ? [...records.values()].find(({ owner, spec }) => owner === coda.machine?.id && spec?.record === 'state') : null;
  live.want(state ? `coda-view://record/${KIND}/${encodeURIComponent(state.id)}/streams/live?scope=all` : null);
}
document.addEventListener('visibilitychange', () => { follow(); if (!document.hidden) changed(); });

// ——— 时间条与选择弹层 ———
const dateValue = at => {
  const d = new Date(at);
  return `${String(d.getFullYear()).padStart(4, '0')}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const monthDay = (at, year = false) => {
  const d = new Date(at);
  return `${year ? d.getFullYear() + '/' : ''}${d.getMonth() + 1}/${d.getDate()}`;
};
function rangeLabel() {
  if (selection.kind === 'relative') return labels[selection.range];
  const precise = from !== midnight(from) || to !== midnight(to);
  const end = precise ? to : to - 1;
  const year = new Date(from).getFullYear() !== new Date(end).getFullYear();
  const same = midnight(from) === midnight(end);
  const start = monthDay(from, year);
  if (!precise) return same ? start : `${start} – ${monthDay(end, year)}`;
  return `${start} ${clock(from)} – ${same ? '' : monthDay(end, year) + ' '}${clock(end)}`;
}

function syncHeader() {
  try { coda.header({ text: rangeLabel() })?.catch?.(() => {}); } catch {}
}
syncHeader();
function select(next) {
  selection = next;
  showAll = false; probe = null;
  refresh();
  syncHeader();
}
function timeBar() {
  const shift = dir => select(shiftWindow(selection, dir, Date.now()));
  return h('div', { class: 'time-bar num' },
    h('button', { 'aria-label': '上一时间段', onclick: () => shift(-1) }, '‹'),
    h('button', { class: 'range-label truncate', 'aria-haspopup': 'dialog', 'aria-expanded': String(Boolean(picker)), onclick: openPicker }, `${rangeLabel()} ▾`),
    h('button', { 'aria-label': '下一时间段', disabled: !canShiftForward(selection, now), onclick: () => shift(1) }, '›'));
}

const make = (...args) => create(h(...args));
function coverageText() {
  const { earliestDayStart, earliestCurveStart } = summary.coverage;
  const start = Math.min(earliestDayStart ?? Infinity, earliestCurveStart ?? Infinity);
  if (!Number.isFinite(start)) return '当前目录暂无用量记录';
  const precision = earliestCurveStart === null ? '仅有 UTC 日汇总' : '近 48 小时按 30 分钟，更早按 UTC 日汇总';
  return `当前目录最早从 ${monthDay(start)} 开始 · ${precision}`;
}
function closePicker(next) {
  picker = null;
  coda.scroll?.(true);
  if (next) select(next);
  else render();
  document.querySelector('[aria-haspopup="dialog"]').focus();
}
addEventListener('keydown', event => { if (picker && event.key === 'Escape') closePicker(); });

// 弹层自己管内部的节点：目录刷新时榜单照常更新，正在编辑的表单原样留着。
function openPicker() {
  coda.scroll?.(false);
  const error = make('div', { class: 'warn', role: 'alert' });
  const fields = make('div', { class: 'range-fields' });
  const modes = make('div', { class: 'choices' });
  let precise, start, end;
  function edit(timed) {
    if (timed === precise) return;
    precise = timed;
    const input = at => {
      const node = make('input', { type: timed ? 'datetime-local' : 'date', oninput: () => { error.textContent = ''; } });
      node.value = dateValue(at) + (timed ? 'T' + clock(at) : '');
      return node;
    };
    start = input(from);
    end = input(timed ? to : to - 1);
    draw(modes, [choice('按日期', !timed, () => edit(false)), choice('精确到时分', timed, () => edit(true))]);
    draw(fields, [h('label', {}, '开始', start), h('label', {}, timed ? '结束' : '结束（含当天）', end)]);
    error.textContent = '';
  }
  edit(false);
  function apply() {
    const parse = value => new Date(precise ? value : value + 'T00:00').getTime();
    const a = parse(start.value), b = precise ? parse(end.value) : midnight(parse(end.value), 1);
    const current = Date.now();
    if (!Number.isFinite(a) || !Number.isFinite(b)) error.textContent = '请填写开始和结束时间';
    else if (a > current) error.textContent = '开始时间不能晚于当前时刻';
    else if (a >= b) error.textContent = '开始时间必须早于结束时间';
    else if (b > current + 1) error.textContent = precise ? '结束时间不能晚于当前时刻' : '结束日尚未过完，请选择已结束的日期或精确到时分';
    else closePicker({ kind: 'absolute', unit: 'custom', from: a, to: b });
  }
  const cancel = h('button', { onclick: () => closePicker() }, '取消');
  const presets = RANGES.map(key => create(choice(labels[key], selection.range === key, () => closePicker(relative(key)))));
  picker = make('div', { class: 'scrim', onclick: event => { if (event.target === picker) closePicker(); } },
    h('div', { class: 'range-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': '选择时间范围' },
      h('strong', {}, '快捷范围'), h('div', { class: 'presets' }, presets),
      h('div', { class: 'tools' }, h('strong', {}, '自定义范围'), modes), fields, error,
      h('div', { class: 'secondary' }, coverageText()),
      h('div', { class: 'range-actions' }, cancel, h('button', { class: 'apply', onclick: apply }, '应用'))));
  render();
  presets[Math.max(0, RANGES.indexOf(selection.range))].focus();
}

// 仅在目录、时钟或时间窗变化时重新聚合。切换维度和高亮复用本次快照。
let summary;
function refresh() {
  follow();
  const all = withLive([...records.values()], now < to ? live.sources : new Map(), now);
  prices = mergePrices(all.filter(entry => entry.spec?.record === 'prices').map(entry => entry.spec));
  summary = summarize(all, { from, to, prices, now, range: selection.range ?? selection.unit });
  states = summary.states;
  lending = summary.lending;
  borrowed = summary.borrowed;
  // 展示名与本机各身份都由 summarize 统一算一次：榜上的作者、借用里的好友与直接对端（含第三方）同一套去重。
  friendTitles = summary.titles;
  selves = summary.selves;
  allLocal = new Set(summary.board.entries.filter(entry => entry.self && entry.allLocal).map(entry => entry.author));
  render();
}

function render() {
  const focused = document.activeElement;
  draw(root, [h('div', { class: 'page', inert: Boolean(picker) }, timeBar(), exploration(summary), bottom()), picker]);
  // 挪动节点会丢焦点：还在页面上的就还给它。
  if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
}

const mineTitle = machines => h('h2', {}, `本机明细${machines.length ? ` · ${machines.join('、')}` : ''}`);
let filters = [], groupBy = 'person', mode = 'cum', metric = 'tokens', pinned = [], initialized = false;
const modes = { cum: '累计', inc: '新增' }, metrics = { tokens: 'Token', cost: '$', turns: '回合' };
const format = v => metric === 'cost' ? money(v) : metric === 'turns' ? count(v) : tokens(v);
const choice = (text, active, onclick) => h('button', { class: 'pill', 'aria-pressed': String(active), onclick }, text);
const controls = (options, selected, change) => h('div', { class: 'choices' }, Object.entries(options).map(([key, label]) =>
  choice(label, key === selected, () => { change(key); render(); })));
const labelOf = (dim, key, label) => dim === 'model' ? modelLabel(key) : shown(label);

function navigate(nextFilters, nextGroup) {
  filters = nextFilters; groupBy = nextGroup;
  showAll = false; highlight = null; pinned = []; probe = null;
  render();
}
function light(key) {
  highlight = highlight === key ? null : key;
  render();
}

function exploration({ cube, board: ranking, mine, friendUse }) {
  const members = [...cube.members], own = members.filter(([, m]) => m.self);
  if (!initialized && members.length) {
    initialized = true;
    if (members.length === 1 && own.length) {
      filters = [{ dim: 'person', value: own[0][0] }];
      groupBy = 'model';
    }
  }
  // 窗口或目录变化后逐个验证胶囊组合，保留有数据的前缀及仍能匹配的后续条件。
  const valid = [];
  for (const filter of filters) {
    if (filter.dim === 'person' && !valid.length ? cube.members.has(filter.value) : sliceFacts(cube, [...valid, filter]).length) valid.push(filter);
  }
  // 失效的条件等于被去掉：停在构成那一层的退回它原来的那一层。
  const lost = filters.find(filter => !valid.includes(filter));
  if (lost) ({ groupBy } = removeFilter(cube, [...valid, lost], lost.dim, groupBy));
  filters = valid;
  const q = queryCube(cube, { filters, groupBy, metric, pinned, topN: TOP_MODELS });
  groupBy = q.effGroupBy;
  pinned = pinned.filter(key => q.rows.some(r => r.key === key));
  if (!q.series.some(r => r.key === highlight)) highlight = null;
  const selected = dim => filters.find(f => f.dim === dim)?.value;
  const person = selected('person'), model = selected('model');
  const member = cube.members.get(person);
  const personData = person === 'me' ? mine : ranking.entries.find(e => e.author === person);
  const total = q.summary, empty = !total.totalTokens && !total.turns;
  const title = ({ dim, value }) => dim === 'person' && member.self && own.length === 1 ? '我' : labelOf(dim, value, dimensionLabel(cube, dim, value));
  const myKey = states.find(state => state.owner === coda.machine?.id)?.author ?? own[0]?.[0];
  const action = filters.length ? h('button', { class: 'act', onclick: () => navigate([], 'person') }, '重置')
    : myKey ? h('button', { class: 'act', onclick: () => navigate([{ dim: 'person', value: myKey }], 'model') }, '我的模型 ›') : null;
  const crumbs = h('div', { class: 'crumbs' }, '全部', filters.map(f => h('button', { class: 'crumb', onclick: () => {
    const next = removeFilter(cube, filters, f.dim, groupBy);
    navigate(next.filters, next.groupBy);
  } }, `› ${DIMENSIONS[f.dim].label}: ${title(f)} ×`)), h('span', { class: 'spacer' }), action);
  const header = h('section', {}, crumbs,
    selected('agent') === UNSIGNED ? h('p', { class: 'hint secondary' }, UNSIGNED_NOTE) : null,
    empty ? h('p', { class: 'empty' }, `${rangeLabel()}没有用量`) : null,
    lending.incomplete ? h('p', { class: 'lend-hint warn' }, PARTIAL) : null);
  const dimensions = h('div', { class: 'choices dims' }, DRILL_ORDER.filter(dim => q.availableDims[dim]).map(dim =>
    choice('按' + DIMENSIONS[dim].label, dim === groupBy, () => navigate(filters, dim))));
  let colorIndex = 0, usedAccent = false;
  const lines = q.series.map(row => {
    const me = row.self && own.length === 1;
    const accent = row.self && !usedAccent;
    if (accent) usedAccent = true;
    const color = row.dashed ? cssColor(['tertiary', '#8e8e93']) : accent ? cssColor(['accent', '#0a84ff']) : seriesColor(colorIndex++);
    const name = row.dashed ? `其他（${row.otherCount}）` : me ? '我' : labelOf(groupBy, row.key, row.label);
    return { ...row, name, color, silent: silentIn(q, row), author: me ? null : row.author, points: curvePoints(q, row) };
  });
  const plot = empty ? null : h('section', {}, h('h2', {}, rangeLabel() + modes[mode]), h('div', { class: 'card' }, dimensions,
    h('div', { class: 'tools' }, controls(modes, mode, key => mode = key), controls(metrics, metric, key => metric = key)),
    summary.dayOnly && h('div', { class: 'secondary' }, '超过 48 小时仅保留按 UTC 日汇总'),
    q.metricUnsupported ? h('p', { class: 'empty' }, `回合不支持按 Token 构成拆分，共 ${count(total.turns)} 个回合`) : trendPlot(q, lines),
    !q.metricUnsupported && h('div', { class: 'chips' }, lines.map(line => choice([dot(line.color), line.name], highlight === line.key, () => light(line.key)))),
    unpriced(total), unheard(q)));

  const detail = usageDetail(cube, mine, personData, person, model);
  const local = !filters.length && groupBy === 'person' && (mine.models.length || borrowedOnly(mine.models, 'local').length)
    ? h('section', {}, mineTitle(mine.machines.map(shown)), modelList(mine.models, mine.totalTokens, 'local', showAll ? Infinity : TOP_MODELS)) : null;
  const shared = friendUse.length && (filters.length ? filters.length === 1 && member?.self : groupBy === 'person') ? friendSection(friendUse) : null;
  const noPeers = !ranking.friends && !ranking.entries.some(e => !e.self || e.apps?.length);
  const list = (!empty || !filters.length || q.rows.some(row => row.running)) && (q.rows.length || ranking.unshared) ? usageList(q, lines, ranking, noPeers) : null;
  return [header, plot, list, detail, local, shared, noPeers ? noFriends() : null];
}

// 一栏左下角那一格：接着实时的写几个会话在跑，没有的写这个人（或这一项所属的人）的数据有多新。
function statusOf({ running, val, updatedAt }, color) {
  if (running) return [dots(running, val, color), h('span', {}, `${running} 个在跑`)];
  if (running === 0) return '没在跑';
  if (!updatedAt) return null;
  const minutes = Math.floor((now - updatedAt) / 60_000);
  return h('span', { class: 'fresh' }, minutes < 1 ? '刚刚更新' : minutes < 60 ? `${minutes} 分钟前更新` : minutes < 1440 ? `${Math.floor(minutes / 60)} 小时前更新` : `${Math.floor(minutes / 1440)} 天前更新`);
}
// 右上角的主指标：窗口包含此刻时 Token 写完整数字、逐位滚动，别的用缩写。
const amountOf = (row, mute) => (mute && metric !== 'turns' ? SILENT : metric === 'tokens' && to > now ? rolling(count(row.val)) : format(row.val));
// 右下角的次要信息。有一部分查不到价的，窄屏不写那一部分（卡片底部写着总数），免得挤掉别的字。
function noteOf(row, canDrill, mute) {
  const worth = row.unpricedTokens && row.unpricedTokens < row.totalTokens ? [approx(row.cost), h('span', { class: 'extra' }, ` · ${tokens(row.unpricedTokens)} 未计价`)] : worthOf(row);
  const turns = `${count(row.turns)} 回合`;
  if (mute) return !canDrill ? null : metric === 'turns' ? SILENT : turns;
  if (!canDrill) return metric === 'tokens' ? worth : `${tokens(row.totalTokens)} Token`;
  return metric === 'tokens' ? [worth, ` · ${turns}`] : [`${tokens(row.totalTokens)} Token · `, metric === 'cost' ? turns : worth];
}

// 构成那一层分不出回合，看整个范围报没报。
const silentIn = (q, row) => silent(q.canDrill ? row : q.summary);

// 榜单：一项一栏，上下两行；人、型号、应用、设备、构成都是同一种栏。
function usageList(q, lines, ranking, noPeers) {
  const colors = new Map(lines.map(l => [l.key, l.color]));
  const models = groupBy === 'model', people = groupBy === 'person';
  const limited = models && q.rows.length > TOP_MODELS;
  const all = q.canDrill || q.metricUnsupported ? q.rows : q.rows.toSorted((a, b) => b.val - a.val);   // 构成在图里按固定次序，在榜上按大小
  const row = (row, i) => {
    const color = colors.get(row.key) ?? colors.get('__other__') ?? cssColor(['tertiary', '#8e8e93']);
    const drill = () => navigate([...filters, { dim: groupBy, value: row.key }], row.nextDim);
    const pin = models && i >= TOP_MODELS ? h('button', { class: 'pin act', onclick: () => {
      pinned = pinned.includes(row.key) ? pinned.filter(k => k !== row.key) : [...pinned, row.key];
      render();
    } }, pinned.includes(row.key) ? '移回其他' : '拉进曲线') : null;
    const label = people ? nameOf(row.author, row.label) : labelOf(groupBy, row.key, row.label), mute = silentIn(q, row);
    const ledger = people ? ranking.entries.find(e => e.author === row.author)?.ledger : null;
    return h('div', { key: row.key, class: `row${row.self ? ' me' : ''}${row.running ? ' on' : ''}` },
      h('button', { class: 'drill', disabled: q.metricUnsupported, onclick: row.nextDim ? drill : () => light(row.key) },
        h('span', { class: 'rank num', style: { background: q.metricUnsupported ? '' : `color-mix(in srgb, ${color} 24%, transparent)` } }, String(i + 1), row.running ? h('i', { class: 'ring', style: { borderColor: color } }) : null),
        h('span', { class: 'cells' },
          h('span', { class: 'upper' }, h('span', { class: 'name' }, h('span', { class: 'truncate' }, label), row.self && row.author ? h('span', { class: 'tag' }, '我') : null, ledgerTag(ledger)),
            h('span', { class: 'amt num' }, q.metricUnsupported ? '—' : amountOf(row, mute))),
          h('span', { class: 'lower' }, h('span', { class: 'live num' }, statusOf(row, color)), h('span', { class: 'sub num' }, q.metricUnsupported ? null : noteOf(row, q.canDrill, mute)))),
        h('span', { class: row.nextDim ? 'chev' : 'chev none', 'aria-hidden': 'true' })), pin);
  };
  return h('section', { key: JSON.stringify([filters, groupBy]) }, h('h2', {}, people && !noPeers ? '好友榜' : DIMENSIONS[groupBy].label, people && !noPeers ? addButton() : null),
    h('div', { class: 'list', slide: true }, (limited && !showAll ? all.slice(0, TOP_MODELS) : all).map(row)),
    limited ? h('button', { class: 'more', onclick: () => { showAll = !showAll; render(); } }, showAll ? '收起' : `展开全部 ${q.rows.length} 个型号`) : null,
    people && ranking.unshared ? h('p', { class: 'empty small' }, `还有 ${ranking.unshared} 位好友暂无同步数据`) : null);
}

function usageDetail(cube, mine, data, person, model) {
  if (!data && !model) return null;
  const scope = data?.author ?? 'local';
  let detail;
  if (model) {
    if (data) {
      const m = data.models.find(m => m.model === model);
      const machines = data.allLocal && selves.size === 1 ? mine.models.find(m => m.model === model)?.machines : m.machines;
      detail = modelDetail({ ...m, machines }, data.totalTokens, scope);
    } else {
      // 跨成员时只列切片内的请求来源，借用格子不能跨人扣减。
      const facts = sliceFacts(cube, filters);
      const items = [...Map.groupBy(facts, f => JSON.stringify([f.asked, f.api])).values()].map(group => {
        const { asked, api } = group[0];
        return { asked, api, ...totals(cube, group) };
      });
      detail = modelDetail({ model, items, ...totals(cube, facts) }, 0, null);
    }
  } else if (groupBy !== 'model' && data.models.length === 1) detail = modelList(data.models, data.totalTokens, scope, Infinity);
  else {
    const extra = borrowedOnly(data.models, scope);
    if (extra.length) detail = h('ul', { class: 'models' }, extra.map(name => borrowedOnlyRow(name, scope)));
  }
  return h('div', { class: 'detail' }, model && h('h2', {}, modelLabel(model), h('span', {}, data ? '该成员的完整型号统计' : '请求明细')), detail,
    data && ledgerNote(data.ledger), data && appSection(data.apps, scope), data && person !== 'me' && !data.self && (borrowed.get(person)?.incomplete || lending.incomplete) ? h('p', { class: 'lend-hint warn' }, PARTIAL) : null);
}

const PALETTE = [['orange', '#ff9500'], ['green', '#34c759'], ['pink', '#ff2d55'], ['purple', '#bf5af2'], ['teal', '#30b0c7']];
const cssColor = ([name, fallback]) => `var(--coda-${name}, ${fallback})`;
const seriesColor = i => PALETTE[i] ? cssColor(PALETTE[i]) : `hsl(${(i * 137.5) % 360} 62% 49%)`;
const dot = color => h('i', { class: 'dot', style: { background: color } });
// y 轴刻度：0 与三格，最高一格盖过最大值；Token 与回合的步长取整数。
function niceTicks(max) {
  const top = max > 0 ? max * 1.04 : 1, pow = 10 ** Math.floor(Math.log10(top / 3));
  const step = [1, 1.5, 2, 2.5, 3, 4, 5, 7.5, 10].map(k => k * pow).find(v => v * 3 >= top && (metric === 'cost' || Number.isInteger(v))) ?? Math.ceil(top / 3);
  return [0, step, step * 2, step * 3];
}
const tickText = v => (metric === 'cost' ? `$${Number(v.toPrecision(3))}` : tokens(v).replace(/\.0+(?=\D)|(\.\d*[1-9])0+(?=\D)/, '$1'));
// 过每个点、不冲过头也不往下掉的平滑曲线（单调三次插值）。
function smooth(points) {
  const n = points.length - 1, slope = points.slice(1).map(([x, y], i) => (y - points[i][1]) / (x - points[i][0]));
  const tangent = points.map((_, i) => (i === 0 ? slope[0] : i === n ? slope[n - 1] : slope[i - 1] * slope[i] <= 0 ? 0 : (2 * slope[i - 1] * slope[i]) / (slope[i - 1] + slope[i])));
  const at = (x, y) => `${x.toFixed(2)},${y.toFixed(2)}`;
  return points.slice(1).reduce((path, [x, y], i) => {
    const [x0, y0] = points[i], third = (x - x0) / 3;
    return `${path}C${at(x0 + third, y0 + tangent[i] * third)} ${at(x - third, y - tangent[i + 1] * third)} ${at(x, y)}`;
  }, `M${at(...points[0])}`);
}
const W = 360, H = 170, LEFT = 40, RIGHT = 14, TOP = 8, BOTTOM = 22;
let probe = null;   // 手指或指针停在图上的横向位置（0～1），没有就是 null
/**
 * 趋势图。累计：每条线从窗口起点的 0 起，各点落在时间桶的结束时刻，画到这个人数据最后更新的时刻，终点就是榜上的数。新增：每个时间桶一根柱子。
 * 横轴按时间走：当天与整天的窗口是当地零点到次日零点（夏令时切换日 23 或 25 小时），别的窗口到末端或此刻。
 */
function trendPlot({ starts, ends }, lines) {
  const cum = mode === 'cum', slot = summary.granularity === 'slot', last = starts.length - 1, start = starts[0];
  const wholeDay = slot && start === midnight(start) && (selection.range === 'today' || to === midnight(start, 1));
  const closing = slot ? starts[last] + SLOT_MS : midnight(starts[last], 1);   // 最后一个桶过完的时刻
  const finish = wholeDay ? midnight(start, 1) : cum ? ends[last] : closing;
  const x = at => LEFT + ((at - start) / (finish - start || 1)) * (W - LEFT - RIGHT);
  const spots = starts.map((at, i) => (cum ? ends[i] : (at + (starts[i + 1] ?? closing)) / 2));   // 每个桶的数画在哪一刻

  const crossDay = midnight(from) !== midnight(to - 1), crossYear = new Date(from).getFullYear() !== new Date(to - 1).getFullYear();
  const day = at => (!crossYear && midnight(at) === midnight(now) ? '今天' : monthDay(at, crossYear));
  // 一段时间结束的时刻：零点写成前一天的 24:00。
  const ending = at => { const midnightly = at === midnight(at) && at > start; return `${crossDay ? `${monthDay(midnightly ? at - 1 : at)} ` : ''}${midnightly ? '24:00' : clock(at)}`; };
  const asOf = at => `截至${slot ? ` ${ending(at)}` : at === midnight(at) ? ` ${day(at - 1)}` : `${day(at) === '今天' ? '' : ' '}${day(at)} ${clock(at)}`}`;
  const span = i => (slot ? `${crossDay ? `${monthDay(starts[i])} ` : ''}${clock(starts[i])}–${ends[i] === midnight(ends[i]) ? '24:00' : clock(ends[i])}` : day(starts[i]));
  const marks = wholeDay ? [0, 6, 12, 18, 24].map(hour => { const d = new Date(start); return [new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour).getTime(), String(hour)]; })
    : slot ? [[start, `${crossDay ? `${monthDay(start)} ` : ''}${clock(start)}`], ...(last > 1 ? [[starts[(last + 1) >> 1], `${crossDay ? `${monthDay(starts[(last + 1) >> 1])} ` : ''}${clock(starts[(last + 1) >> 1])}`]] : []), [finish, ending(finish)]]
      : last === 0 ? [[(start + finish) / 2, day(start)]] : [[start, day(start)], ...(last > 1 ? [[(starts[last >> 1] + starts[(last >> 1) + 1]) / 2, day(starts[last >> 1])]] : []), [finish, day(starts[last])]];
  const anchor = i => (marks.length === 1 ? 'middle' : i === 0 ? 'start' : i === marks.length - 1 ? 'end' : 'middle');

  // 某一刻某条线的数：数据更新到这里为止的，往后就是它最后的总数。
  const valueAt = (line, i) => (!cum ? line.inc[i] : line.until !== null && ends[i] >= line.until ? line.val : line.cum[i]);
  const ticks = niceTicks(Math.max(...(cum ? lines.map(line => line.val) : starts.map((_, i) => lines.reduce((sum, line) => sum + line.inc[i], 0)))));
  const y = v => TOP + (1 - v / ticks.at(-1)) * (H - TOP - BOTTOM), bases = starts.map(() => 0);
  const order = cum ? [...lines.filter(l => !l.self), ...lines.filter(l => l.self)]
    : [...lines.filter(l => l.key === highlight), ...lines.filter(l => l.key !== highlight)];
  const shapes = order.map(line => {
    const attrs = { key: line.key, class: 'line', opacity: highlight !== null && line.key !== highlight ? 0.18 : undefined };
    if (!cum) {
      const width = Math.min(20, (x((starts[1] ?? closing)) - x(start)) * 0.8);
      return s('g', attrs, line.inc.map((v, i) => {
        const bottom = y(bases[i]);
        bases[i] += v;
        return s('rect', { x: x(spots[i]) - width / 2, width, y: y(bases[i]), height: bottom - y(bases[i]), style: { fill: line.color } });
      }));
    }
    if (!line.points.length) return null;
    const points = line.points.map(([at, v]) => [x(at), y(v)]), [cx, cy] = points.at(-1);
    return s('g', attrs,
      s('path', { d: smooth(points), fill: 'none', 'stroke-dasharray': line.dashed ? '5 4' : undefined, 'stroke-width': line.self ? 2.5 : 1.6, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', style: { stroke: line.color } }),
      line.running && !line.dashed ? s('circle', { class: 'halo', cx: cx.toFixed(2), cy: cy.toFixed(2), r: 3, style: { fill: line.color } }) : null,
      s('circle', { cx: cx.toFixed(2), cy: cy.toFixed(2), r: 3, style: { fill: line.color } }));
  });

  // 按下或移动：取横向最近的桶，竖线落在那里，浮层按数值从大到小列出各线。
  const at = probe === null ? null : spots.reduce((best, spot, i) => { const off = j => Math.abs((x(spots[j]) - LEFT) / (W - LEFT - RIGHT) - probe); return off(i) < off(best) ? i : best; }, 0);
  const show = event => {
    const svg = event.currentTarget, box = svg.getBoundingClientRect();
    probe = (((event.clientX - box.left) / box.width) * W - LEFT) / (W - LEFT - RIGHT);
    patch(svg.parentNode, trendPlot({ starts, ends }, lines));
  };
  const hide = event => { if (probe === null) return; probe = null; patch(event.currentTarget.parentNode, trendPlot({ starts, ends }, lines)); };
  const tip = at !== null && h('div', { class: 'tip', style: { left: `${(x(spots[at]) / W) * 100}%`, transform: probe > 0.5 ? 'translateX(calc(-100% - 8px))' : 'translateX(8px)' } },
    h('div', { class: 'tip-time secondary num' }, cum ? asOf(ends[at]) : span(at)),
    lines.map(line => [line, valueAt(line, at)]).sort((a, b) => b[1] - a[1]).map(([line, v]) => h('div', { key: line.key, class: 'tip-row' }, dot(line.color), h('span', { class: 'truncate' }, nameOf(line.author, line.name)),
      cum && line.until !== null && ends[at] - line.until >= 60_000 ? h('span', { class: 'tip-until secondary num' }, `到 ${midnight(line.until) === midnight(ends[at] - 1) ? clock(line.until) : monthDay(line.until)}`) : null, h('b', { class: 'num' }, line.silent && metric !== 'turns' ? SILENT : format(v)))),
    h('div', { class: 'tip-sum num' }, `小计 ${format(lines.reduce((sum, line) => sum + valueAt(line, at), 0))}`));

  return h('div', { class: 'plot' },
    s('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', role: 'img', 'aria-label': `${rangeLabel()}${modes[mode]} ${metrics[metric]}，${cum ? asOf(ends[last]) : slot ? '每 30 分钟一格' : '每天一格'}`, onpointerdown: show, onpointermove: show, onpointerup: hide, onpointercancel: hide, onpointerleave: hide },
      ticks.map(v => s('line', { class: 'grid', x1: LEFT, x2: W - RIGHT, y1: y(v).toFixed(1), y2: y(v).toFixed(1) })),
      ticks.map(v => s('text', { class: 'ylabel', x: LEFT - 6, y: (y(v) + 3.5).toFixed(1), 'text-anchor': 'end' }, tickText(v))),
      marks.map(([at, text], i) => s('text', { class: 'xlabel', x: x(at).toFixed(1), y: H - 6, 'text-anchor': anchor(i) }, text)),
      shapes, at !== null && s('line', { class: 'cursor', x1: x(spots[at]).toFixed(1), x2: x(spots[at]).toFixed(1), y1: TOP, y2: H - BOTTOM })),
    tip);
}

// 查不到价的型号没算进金额：写出 Token 数和最多两个型号名。
function unpriced(total) {
  if (!total.unpricedTokens) return null;
  const names = total.unpricedModels?.map(modelLabel) ?? total.models.filter(m => m.unpricedTokens > 0).map(m => modelLabel(m.model));
  return h('div', { class: 'unpriced' }, `另有 ${tokens(total.unpricedTokens)} 的型号查不到公开价格，没算进金额（${names.slice(0, 2).join('、')}${names.length > 2 ? '…' : ''}）`);
}

// 没报用量的回合不当成用了 0：写出个数和最多两个应用名（折叠占位的 `_` 不是应用）。
function unheard({ summary: total, unreported: apps }) {
  const names = apps.filter(([name]) => name !== '_').map(([name, n]) => `${shown(name)} ${count(n)}`);
  return unreported(total) > 0 ? h('div', { class: 'unpriced' }, `有 ${count(unreported(total))} 个回合没报用量，实际用得更多${names.length ? `（${names.slice(0, 2).join('、')}${names.length > 2 ? '…' : ''}）` : ''}`) : null;
}

function stack(c) {
  if (!c.totalTokens) return null;
  return h('div', { class: 'stack' }, PARTS.map(([key]) => h('span', { class: `c-${key}`, style: { width: `${(c[key] / c.totalTokens) * 100}%` } })));
}

const legend = c => h('div', { class: 'legend' }, PARTS.map(([key, label]) => h('div', {}, h('span', {}, h('i', { class: `c-${key}` }), label), h('b', { class: 'num' }, tokens(c[key])))));

// 型号行写短名（view/model-name.mjs），展开后第一行是完整型号名；数字一格不折行，名字放不下就省略。
// 型号行都能点开：回合、占比、缓存命中、四项 Token，按 Agent、设备（「我」且不止一台有用量）、请求来源（有区分价值时）拆开。
// 请求来源：只有一个请求项、它的 asked 就是型号名、又没有服务时不列（和型号名同名，没有信息）。
const hasItems = m => m.items.length > 1 || m.items.some(item => (item.asked ?? m.model) !== m.model || (item.api && item.api !== m.model));
// 型号名、asked、Agent、机器名是身份或外来文字，原样存取；清洗只在显示时做。
const shown = text => cleanText(text, 200) ?? '?';
// 占位型号 `unknown`（没报出型号）：报了 0 Token 的、运行中的借用留下的占位行不显示；有 Token 或有没报用量的回合时显示「未知型号」，不露原始英文，也不在明细顶部重复写完整型号名。
const UNKNOWN_MODEL = 'unknown', UNKNOWN_LABEL = '未知型号';
const modelLabel = name => (name === UNKNOWN_MODEL ? UNKNOWN_LABEL : shown(shortModel(name)));
const fullModel = name => (name !== UNKNOWN_MODEL && shortModel(name) !== name ? h('div', { class: 'mid secondary selectable' }, shown(name)) : null);
const visibleModels = models => (models ?? []).filter(m => !(m.model === UNKNOWN_MODEL && !(m.totalTokens > 0) && !silent(m)));
const percent = value => (value === 0 ? '0%' : value < 0.1 ? '<0.1%' : `${value.toFixed(1)}%`);
const worth = (c, priced) => (priced ? approx(c.cost) : '未计价');
const usedBy = (c, priced) => `${silent(c) ? SILENT : `${tokens(c.totalTokens)} · ${worth(c, priced)}`} · ${count(c.turns)} 回合`;
const section = (title, rows, priced) => h('div', { class: 'sect' }, h('div', { class: 'sect-title' }, title), h('ul', { class: 'items' }, rows.map(([name, note, c]) => h('li', { class: 'bar-line' },
  h('span', { class: 'truncate' }, name), note ? h('span', { class: 'secondary truncate' }, note) : null, h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, usedBy(c, priced))))));
// 型号明细的 Agent 一节：借用的部分从它所在的 Agent 行里拆出来单独成行，两行合计等于原来的小计。
// 「我」卡片与只有一个本人身份时榜单上「我」那一行（各台本机用量的合计，借来的轮次就在里面）拆出借来的；好友那一行拆出 TA 借我的（算在 TA 的合计里）。
// 榜单上「我」那几行含几个身份时借用对不上是哪个身份的，不拆。
// 借入的格子留在它对上的 Agent 名下，借入来源紧随其下：「我」与单身份本人行（消耗全部来自本机、借用明细读全）掌握全部本机借入，余量标「自用」，否则标「未分解」；好友行只扣了本机确认的借自我，余量标「未分解」。没有借入的 Agent 照旧一行。
// 只在原 Agent 行的每一项（四项 Token、回合、未计价 Token）都不少于借用格子时才拆，余下的就是原行减去借用，各项、金额、回合都对得回原小计；
// 对不齐（时间槽偏差、Agent 缺失、好友的记录只留前几个 Agent）、或有整点跨过时间窗边界（partialBoundary，如半小时时区的午夜）的格子不扣、不丢，进 rest，在 Agent 一节下面单列「其中已确认借入」。
const SPLIT = ['input', 'output', 'cacheRead', 'cacheWrite', 'turns', 'totalTokens', 'unpricedTokens'];
function splitAgents(agents, cells) {
  const groups = agents.map(a => ({ row: { ...a }, taken: [] })), rest = [];
  for (const cell of cells) {
    const from = !cell.partialBoundary && groups.find(({ row }) => row.agent === cell.agent && SPLIT.every(field => (row[field] ?? 0) >= (cell[field] ?? 0)));
    if (!from) { rest.push(cell); continue; }
    for (const field of SPLIT) from.row[field] = (from.row[field] ?? 0) - (cell[field] ?? 0);
    from.row.cost = (from.row.cost ?? 0) - cell.cost;
    // 有 Token 的借用格子，它的回合都报过；分不清的不扣，宁可少说也不编出「没报」。
    from.row.reportedTurns = Math.min(from.row.turns, Math.max(0, (from.row.reportedTurns ?? from.row.turns) - (cell.totalTokens ? cell.turns : 0)));
    from.taken.push(cell);
  }
  return { groups, rest };
}
// 这个范围（「我」卡片、榜单行）能不能对上本机的借用：「我」卡片与只有一个本人身份时的本人行可以。
const isLocal = scope => scope === 'local' || (selves.size === 1 && selves.has(scope));
const cellsOf = (model, test) => (lending?.byModel.get(model) ?? []).filter(test);
function modelDetail(m, total, scope) {
  const cacheBase = m.input + m.cacheRead + m.cacheWrite;
  const priced = hasPrice(m.model), mute = silent(m), facts = [mute ? null : worth(m, priced), turnsOf(m), !mute && total > 0 ? `占 ${percent((m.totalTokens / total) * 100)}` : null, m.cacheRead > 0 && cacheBase > 0 ? `缓存命中 ${percent((m.cacheRead / cacheBase) * 100)}` : null].filter(Boolean);
  const agents = (m.agents ?? []).filter(a => a.agent != null && a.agent !== '_');
  const direct = m.items.some(item => item.api);
  return h('div', { class: 'mdetail' },
    fullModel(m.model),
    h('div', { class: 'facts secondary num' }, facts.join(' · ')), stack(m), mute ? null : legend(m),
    ...(scope ? borrowParts(m, agents, scope, priced) : []),
    m.machines?.length > 1 ? section('设备', m.machines.map(x => [shown(x.machine), null, x]), priced) : null,
    hasItems(m) ? section('请求来源', m.items.map(item => { const name = item.asked ?? m.model; return [name === UNKNOWN_MODEL ? UNKNOWN_LABEL : shown(name), item.api ? (item.api !== name ? shown(item.api) : null) : direct ? '直连' : null, item]; }), priced) : null);
}
// 消耗榜上，这个时间窗里有已确认借入、却不在消耗型号列表里的型号（借用与消耗跨时段错位）：「我」与单身份本人行看本机借入，好友行看本机借给 TA 的与 TA 分享的借入。
function borrowedOnly(models, scope) {
  const local = isLocal(scope), friend = !local && !selves.has(scope);
  if (!local && !friend) return [];
  // 只列实名、且确有借用 Token 的型号：`unknown` 占位与 0 Token（只有回合）的借用不单独成行。
  const names = new Set([...(lending?.byModel ?? [])].filter(([, cells]) => sumOf(cells.filter(cell => (local ? cell.dir === 'in' : cell.dir === 'out' && cell.friend === scope))) > 0).map(([name]) => name));
  if (friend) for (const m of borrowed.get(scope)?.models ?? []) if (m.totalTokens > 0) names.add(m.model);
  return [...names].filter(name => name !== UNKNOWN_MODEL && !models.some(m => m.model === name)).sort();
}
// 只有借用记录的型号：列表末尾一行紧凑的入口，消耗写 0 并标「仅借用记录」，点开是「其中已确认借入」与来源；不改人物与「我」的合计、金额、回合与排名。
function borrowedOnlyRow(name, scope) {
  const key = JSON.stringify([scope, 'borrowed', name]), open = expanded.has(key);
  return h('li', { key },
    h('button', { class: 'bar-head', 'aria-expanded': open ? 'true' : 'false', onclick: () => { if (open) expanded.delete(key); else expanded.add(key); render(); } },
      h('div', { class: 'bar-line' }, h('span', { class: 'truncate' }, modelLabel(name)), h('span', { class: 'btag self' }, '仅借用记录'), h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, '0'), h('span', { class: 'chev', 'aria-hidden': 'true' }))),
    open ? h('div', { class: 'mdetail' }, fullModel(name), ...borrowParts({ model: name }, [], scope, hasPrice(name))) : null);
}
function modelList(all, total, scope, limit) {
  const models = visibleModels(all), extra = borrowedOnly(models, scope);
  if (!models.length && !extra.length) return null;
  const rows = models.slice(0, limit).map(m => {
    const key = JSON.stringify([scope, 'model', m.model]), open = expanded.has(key);
    const width = `${total && !silent(m) ? Math.max(1, Math.round((m.totalTokens / total) * 100)) : 0}%`;
    return h('li', { key: m.model },
      h('button', { class: 'bar-head', 'aria-expanded': open ? 'true' : 'false', onclick: () => { if (open) expanded.delete(key); else expanded.add(key); render(); } },
        h('div', { class: 'bar-line' }, h('span', { class: 'truncate' }, modelLabel(m.model)), h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, silent(m) ? SILENT : [`${tokens(m.totalTokens)} · `, hasPrice(m.model) ? h('b', {}, money(m.cost)) : '未计价']), h('span', { class: 'chev', 'aria-hidden': 'true' })), h('div', { class: 'bar' }, h('span', { style: { width } }))),
      open ? modelDetail(m, total, scope) : null);
  });
  return h('ul', { class: 'models' }, rows, extra.map(name => borrowedOnlyRow(name, scope)), models.length > limit ? h('button', { class: 'more', onclick: () => { showAll = true; render(); } }, `展开全部 ${models.length} 个型号`) : null);
}

// ——— 借用：型号明细里的子项 ———
let selves = new Set();   // 榜单上「我」那几行的作者：型号明细按它认出是自己
let allLocal = new Set();   // 其中消耗全部来自本机各台（没有仅镜像的远端设备）的作者
const friendName = author => nameOf(author, friendTitles.get(author) ?? '好友');
const PARTIAL = '借用记录太多没读全，数字可能偏少。';
// 连环借的链路（借用项带 `chain`：经手的各节点，二期才有；没有就不出现）：认得的好友写展示名，认不得的脱敏成「上游提供者」「好友」，不露公钥；
// 不超过两个节点写一行「经 B、C」，更多的折成「经 B 等 N 人」，点开纵向列全部。
const hopName = (hop, dir) => (friendTitles.has(hop) ? friendName(hop) : selves.has(hop) ? '我' : dir === 'in' ? '上游提供者' : '好友');
function chainNote(cell, key) {
  const hops = cell.chain;
  if (!hops) return null;
  if (hops.length <= 2) return h('div', { class: 'chain secondary' }, '经 ', hops.flatMap((hop, i) => [i ? '、' : null, hopName(hop, cell.dir)]));
  const open = expanded.has(key);
  return h('div', { class: 'chain secondary' },
    h('button', { class: 'chain-head', 'aria-expanded': open ? 'true' : 'false', onclick: () => { if (open) expanded.delete(key); else expanded.add(key); render(); } }, '经 ', hopName(hops[0], cell.dir), ` 等 ${hops.length} 人`, h('span', { class: 'chev', 'aria-hidden': 'true' })),
    open ? h('ul', { class: 'chain-list' }, hops.map(hop => h('li', {}, hopName(hop, cell.dir)))) : null);
}
// 借用格子的标签「借自 谁」：对端没确认出来（好友为空串）的写「借入（对端未确认）」，不显示成某位好友。
const cellLabel = cell => (cell.friend ? h('span', {}, '借自 ', friendName(cell.friend)) : '借入（对端未确认）');
// 一个借用格子一行：授权名、方向标签、总量金额回合；下面可跟链路。
const chainKey = (scope, model, cell) => JSON.stringify(['chain', scope, model, cell.dir, cell.friend, cell.key]);
function borrowRow(cell, { priced, label, scope, model, sub }) {
  return h('li', { class: sub ? 'borrow sub' : 'borrow' },
    h('div', { class: 'bar-line wrap' }, h('span', { class: 'truncate' }, shown(cell.title || cell.agent || 'Agent')), h('span', { class: 'btag in' }, label),
      h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, usedBy(cell, priced))),
    chainNote(cell, chainKey(scope, model, cell)));
}
const borrowSection = (title, rows) => (rows.length ? h('div', { class: 'sect' }, h('div', { class: 'sect-title' }, title), h('ul', { class: 'items' }, rows)) : null);
const sumOf = cells => cells.reduce((sum, cell) => sum + cell.totalTokens, 0);
// 消耗榜的型号明细：Agent 一节里拆出余量与「借自 X」，对不齐的单列「其中已确认借入」；好友那一行还写 TA 自己分享的这个型号借入多少（含借自我多少）。
function borrowParts(m, agents, scope, priced) {
  const local = isLocal(scope), friend = !local && !selves.has(scope);
  const cells = local ? cellsOf(m.model, cell => cell.dir === 'in') : friend ? cellsOf(m.model, cell => cell.dir === 'out' && cell.friend === scope) : [];
  const { groups, rest } = splitAgents(agents, cells);
  // 余量只有掌握了这个范围全部借入时才算「自用」：「我」卡片看本机全部；单身份本人行还要消耗全部来自本机；借用明细没读全一律「未分解」。
  const whole = !lending?.incomplete && (scope === 'local' || (local && allLocal.has(scope)));
  const label = cell => (local ? cellLabel(cell) : '借自我');
  const row = (cell, sub) => borrowRow(cell, { priced, label: label(cell), scope, model: m.model, sub });
  const remote = friend ? borrowed.get(scope)?.models.find(x => x.model === m.model) : null;
  const lines = groups.flatMap(({ row: a, taken }) => {
    const own = a.totalTokens > 0 || a.turns > 0;
    if (!own && !taken.length) return [];
    const undone = rest.some(cell => !cell.agent || cell.agent === a.agent);   // 还有没扣减的借入归它（或不知归谁）：余量里可能含借入，不能称「自用」
    return [h('li', { class: 'bar-line' }, h('span', { class: 'truncate' }, shown(a.agent)), own && taken.length ? h('span', { class: 'btag self' }, whole && !undone ? '自用' : '未分解') : null, h('span', { class: 'spacer' }), own ? h('span', { class: 'num secondary' }, usedBy(a, priced)) : null),
      ...taken.map(cell => row(cell, true))];
  });
  return [
    lines.length ? h('div', { class: 'sect' }, h('div', { class: 'sect-title' }, 'Agent'), h('ul', { class: 'items' }, lines)) : null,
    borrowSection('其中已确认借入', rest.map(cell => row(cell, false))),
    remote && hasBorrow(remote) ? peerBreakdown(remote, confirmed(cells), priced) : null,
  ];
}
// 本机确认的借用格子合计，和好友分享的汇总比：本地确认值只有不大于远端分享值（Token 与回合都是）才说「含」；
// 同步时差让本地更大时，分开写远端分享值与本地确认值，不写「80 含 200」。
const confirmed = cells => ({ totalTokens: sumOf(cells), turns: cells.reduce((sum, cell) => sum + cell.turns, 0) });
// 0 Token 但有回合的确认借用也是真实的借用关系：没有 Token 可写时写回合数。
const hasBorrow = c => c.totalTokens > 0 || c.turns > 0;
const sizeOf = c => (c.totalTokens > 0 ? tokens(c.totalTokens) : `${count(c.turns)} 回合`);
const within = (local, remote) => local.totalTokens <= remote.totalTokens && local.turns <= remote.turns;
// 好友的某个型号没有完整对端明细的原因（merge 的 peerDetail）：旧版没有、预算放不下省略了、有借用对不出唯一的对端、新旧块混用只有已知的一部分、扩展字段坏了。
const DETAIL_NOTES = { legacy: '版本较旧，未含对端明细', budget: '明细超预算已省略', unresolved: '部分归属未确认', partial: '部分记录版本较旧，仅展示已知对端', invalid: '对端明细无法识别，已忽略' };
// 一位直接对端：命中本机各身份写「借自我」，别人按统一的展示名写「借自 展示名」（第三方对端也一样，不露公钥）。
const peerLabel = peer => (selves.has(peer) ? '借自我' : h('span', {}, '借自 ', friendName(peer)));
// 好友分享的某个型号的借入汇总 `remote`（merge 的 borrowed 型号行，带 peers 与 peerDetail）：小计之后按直接对端逐位列出「借自谁」，不另加数：
// `fromMe` 是本机确认的、TA 借我的合计，与汇总里对端是我的那一行核对、不重计：本地不超过远端只写远端的一行，同步时差让本地更大（或远端还没写出这一行）就在那一行注明「本地确认 N」。
// 没有已知对端（旧版没有、预算省略、没确认出来、扩展坏了）时不列，在小计里写原因，并保留本机确认的「含借自我 / 本地确认借自我 N」；
// 校验通过的未归属计数（`remote.unresolved`）与降级原因各写各的：另一个块坏了、旧版或超预算时，「另有 N 对端未确认」照写，不被降级原因盖住。
function peerBreakdown(remote, fromMe, priced) {
  const known = remote.peers.length > 0, mine = remote.peers.filter(one => selves.has(one.peer)), mineTotal = { totalTokens: sumOf(mine), turns: mine.reduce((sum, one) => sum + one.turns, 0) };
  const local = known && hasBorrow(fromMe) && !(mine.length && within(fromMe, mineTotal)) ? `本地确认 ${sizeOf(fromMe)}` : null;
  const open = remote.unresolved && hasBorrow(remote.unresolved) ? `另有 ${sizeOf(remote.unresolved)} 对端未确认` : null;
  const reason = remote.peerDetail === 'full' || (remote.peerDetail === 'unresolved' && open) ? null : DETAIL_NOTES[remote.peerDetail];
  const note = [`其中借入 ${tokens(remote.totalTokens)}`, open, reason, !known && hasBorrow(fromMe) ? `${within(fromMe, remote) ? '含' : '本地确认'}借自我 ${sizeOf(fromMe)}` : null].filter(Boolean);
  const line = (label, c, extra) => h('li', { class: 'borrow' }, h('div', { class: 'bar-line wrap' }, h('span', { class: 'truncate' }, label), h('span', { class: 'spacer' }), c ? h('span', { class: 'num secondary' }, usedBy(c, priced)) : null), extra ? h('div', { class: 'note secondary' }, extra) : null);
  const rows = remote.peers.map(one => line(peerLabel(one.peer), one, local && one === mine[0] ? local : null));
  if (local && !mine.length) rows.push(line('借自我', null, local));
  return [h('div', { class: 'lend-sum secondary num' }, note.join(' · ')), borrowSection('借自谁', rows)];
}

// 好友页由好友插件提供；打不开（没装好友插件等）写在页脚。
async function addFriend() {
  try { await coda.open({ plugin: 'friends', view: 'friends', args: { add: true } }); openError = null; }
  catch (error) { openError = error?.message ?? String(error); }
  render();
}
const addButton = () => h('button', { class: 'act', onclick: addFriend }, '添加好友');

const NO_FRIENDS = '还没有好友。加了好友就能在这里比一比。';
const noFriends = () => h('section', {}, h('h2', {}, '好友榜'), h('p', { class: 'empty' }, NO_FRIENDS), h('div', { class: 'empty-act' }, addButton()));
// 本机记账的访客：榜单行标出和回执对账的结果，展开后写本机已记账、已签与未签的 Token（金额一律按本机记账算，回执只对账）。
const LEDGER = { signed: ['已签', 'in'], unsigned: ['未签', 'out'], partial: ['部分未签', 'out'], mismatch: ['不一致', 'out'] };
const ledgerTag = ledger => (ledger ? h('span', { class: `btag ${LEDGER[ledger.state][1]}` }, LEDGER[ledger.state][0]) : null);
const ledgerNote = ledger => (ledger ? h('p', { class: 'hint' }, `本机已记账 ${tokens(ledger.meteredTokens)} · 已签 ${tokens(ledger.signedTokens)} · 未签 ${tokens(ledger.unsignedTokens)}`,
  ledger.mismatch ? ` · ${ledger.mismatch} 格与回执不一致，以本机记账为准` : '') : null);

// 消耗榜展开人物后，型号列表下面按应用列出带应用标签的消耗（回执里的 `app`，名字取本机插件的显示名、没有就是原应用 ID），点开是分型号的 Token 与金额；
// 没有应用标签的普通消耗（空 `app`）不列，别的展示不变。名字与型号名都经文本节点渲染。
const UNSIGNED_NOTE = '走模型服务时没带 Coda 给的 Key';
// 一个名字一行：Token 与金额，点开先写 `note`，再分型号。
function usedRow(key, name, c, note) {
  const open = expanded.has(key);
  return h('li', { key },
    h('button', { class: 'bar-head', 'aria-expanded': open ? 'true' : 'false', onclick: () => { if (open) expanded.delete(key); else expanded.add(key); render(); } },
      h('div', { class: 'bar-line' }, h('span', { class: 'truncate' }, name), h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, `${tokens(c.totalTokens)} · ${worthOf(c)}`), h('span', { class: 'chev', 'aria-hidden': 'true' }))),
    open ? h('ul', { class: 'items app-models' }, note ? h('li', { class: 'secondary' }, note) : null, visibleModels(c.models).map(m => h('li', { class: 'bar-line' },
      h('span', { class: 'truncate' }, modelLabel(m.model)), h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, `${tokens(m.totalTokens)} · ${worth(m, hasPrice(m.model))}`)))) : null);
}
function appSection(apps, author) {
  const named = (apps ?? []).filter(app => app.app !== '');
  if (!named.length) return null;
  return h('div', { class: 'sect' }, h('div', { class: 'sect-title' }, '应用'), h('ul', { class: 'items apps' },
    named.map(app => usedRow(JSON.stringify([author, 'app', app.app]), shown(app.name), app, app.name === UNSIGNED ? UNSIGNED_NOTE : null))));
}
// 好友用了我分享的模型服务：只在首页和「我」那一页单列（榜上只有我时页面直接开在后者），不进排名与任何合计。
const friendSection = list => h('section', {}, h('h2', {}, '好友用了我的模型', h('span', {}, '不算进排名')),
  h('ul', { class: 'models' }, list.map(one => usedRow(JSON.stringify([one.author, 'friend-use']), friendName(one.author), one))));

// 页面最下面只写要人处理的提示（读不到记录、打不开好友页、证书过期、同步出错），没有就什么都不画；
// 空间里还没升级的旧机可能关着分享、留着没撤完的记录，它们写出的状态也照旧提示。
function bottom() {
  const lines = [];
  if (loadError) lines.push(`读不到记录：${loadError}`);
  if (openError) lines.push(`打不开好友页：${openError}`);
  if (states.some(state => state.share && state.syncState === 'needs_cert')) lines.push('代签证书已过期，打开 Coda 续签后自动补发');
  if (states.some(state => state.receiptsIncomplete)) lines.push('资源消耗回执没读全，数字可能偏少');
  for (const state of states) if (state.error) lines.push(`${state.machine} 同步出错：${state.error}`);
  // 旧机关了分享，撤回没完成的写原因，出错的写是哪台。
  lines.push(...new Set(states.filter(state => state.withdrawal).map(state => `${state.withdrawal.state === 'error' ? `${state.machine} ` : ''}已关闭分享，已发布的记录还没撤回完：${UNFINISHED[state.withdrawal.state] ?? state.withdrawal.error}`)));
  return lines.length ? h('div', { class: 'foot' }, lines.map(text => h('span', { class: 'warn' }, text))) : null;
}
