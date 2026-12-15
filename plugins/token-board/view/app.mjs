// Token 消耗榜页面：目录聚合视图，只读目录里本插件的记录（协议 token-board/usage@1），不给模块发消息，不逐台读。
// 不带 machine 的 `coda.watch` 把视图里各台的记录都给了：本机用量、这台的状态、镜像来的好友记录；第一次 watch 给完才画第一屏，
// 之后只在记录变化时重画（合到一帧）。时间窗按看页面这台设备的当地时间，用 rangeWindow 算；每次打开都从「今天」开始。
// 消耗榜查询 Cube，慈善与乞讨榜仍按原有借用汇总展开。
// 好友发来的借用汇总带直接对端（借自谁、借给谁、经手谁）：好友行展开型号后列出，对端是我的写「借自我」，第三方按统一的展示名；已确认的对端照列，没确认出对端的那部分另写「另有 N 对端未确认」，
// 不伪造对端；版本较旧、预算省略等没有对端明细的，写明原因，不猜。本机已确认方向、对端没确认的借用（格子的好友为空串）写「借入（对端未确认）」，不当作自用，也不记到任何好友名下。
// 页面没有分享开关（用量默认向好友公开），最下面只写要人处理的提示；金额由各台的价格记录经 mergePrices 合成价格表后交给 summarize 折算。模型名等外来文字只经 textContent / 文本节点渲染，从不拼进 innerHTML。
import { DIMENSIONS, DRILL_ORDER, dimensionLabel, queryCube, removeFilter, sliceFacts, totals } from '../lib/cube.mjs';
import { summarize } from '../lib/merge.mjs';
import { mergePrices } from '../lib/prices.mjs';
import { cleanText } from '../lib/usage.mjs';
import { RANGES, canShiftForward, midnight, relative, resolveWindow, shiftWindow } from '../lib/time-window.mjs';
import { accordName, loadAccordName } from './accord-name.mjs';
import { shortModel } from './model-name.mjs';

const coda = window.coda;
const root = document.getElementById('root');
const KIND = 'token-board/usage@1';
const labels = { '6h': '近 6 小时', '24h': '近 24 小时', today: '今天', yesterday: '昨天', '7d': '近 7 天', week: '本周', '30d': '近 30 天', month: '本月' };
const BOARDS = [{ id: 'usage', label: '消耗' }, { id: 'charity', label: '慈善' }, { id: 'begging', label: '乞讨' }];
const PARTS = [['input', '输入'], ['output', '输出'], ['cacheRead', '缓存读'], ['cacheWrite', '缓存写']];
const TOP_MODELS = 5;
// 空间里还没升级的旧机关了分享、撤回没做完又不是出错时，等的是什么（页脚继续兼容显示）。
const UNFINISHED = { needs_cert: '等代签证书续签', queued: '已排队，等好友网关处理', no_identity: '这台还没有好友身份', paused: '好友插件暂停了发布' };

let selection = relative('today'), picker, now, from, to;
let ready = false, queued = false, loadError = null;
let states = [], showAll = false, openError = null, prices = {}, highlight = null;
let board = 'usage', lending = null, begging = null, friendTitles = new Map();   // 当前榜单；这个时间窗的借用（lib/lending.mjs 的 summarizeLending）、乞讨榜与好友的展示名
const records = new Map();   // `<持有方>\n<记录 ID>` → 目录条目
const expanded = new Set();   // 展开键都带榜单名：切榜互不串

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
  (globalThis.requestAnimationFrame ?? queueMicrotask)(() => { queued = false; refresh(); });
}
Promise.resolve(coda.watch(KIND, ({ type, entry }) => {
  const key = `${entry.owner}\n${entry.id}`;
  if (type === 'DELETED') records.delete(key); else records.set(key, entry);
  changed();
})).catch(error => { loadError = error?.message ?? String(error); }).then(() => { ready = true; refresh(); });
// 昵称的统一样式（曜金、铂银、寒霜尾号）异步接入，到了就重画一次；旧版客户端没有这个模块时照旧显示普通文字。
loadAccordName(changed);
// 跨过午夜后「今天」要跟着变：按当前时刻重算窗口，不读任何东西。
setInterval(() => { if (selection.kind === 'relative') changed(); }, 60_000);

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
  showAll = false;
  refresh();
  syncHeader();
}
function timeBar() {
  const shift = dir => select(shiftWindow(selection, dir, Date.now()));
  return h('div', { class: 'time-bar num' },
    h('button', { 'aria-label': '上一时间段', onclick: () => shift(-1) }, '‹'),
    h('button', { class: 'range-label truncate', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', onclick: openPicker }, rangeLabel(), ' ▾'),
    h('button', { 'aria-label': '下一时间段', disabled: !canShiftForward(selection, now), onclick: () => shift(1) }, '›'));
}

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

function openPicker({ currentTarget }) {
  currentTarget.setAttribute('aria-expanded', 'true');
  document.querySelector('[class="page"]').inert = true;
  coda.scroll?.(false);
  const error = h('div', { class: 'warn', role: 'alert' });
  const fields = h('div', { class: 'range-fields' });
  const modes = h('div', { class: 'choices' });
  let precise, start, end;
  function edit(timed) {
    if (timed === precise) return;
    precise = timed;
    const input = at => {
      const node = h('input', { type: timed ? 'datetime-local' : 'date', oninput: () => { error.textContent = ''; } });
      node.value = dateValue(at) + (timed ? 'T' + clock(at) : '');
      return node;
    };
    start = input(from);
    end = input(timed ? to : to - 1);
    modes.replaceChildren(choice('按日期', !timed, () => edit(false)), choice('精确到时分', timed, () => edit(true)));
    fields.replaceChildren(h('label', {}, '开始', start), h('label', {}, timed ? '结束' : '结束（含当天）', end));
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
  const presets = RANGES.map(key => choice(labels[key], selection.range === key, () => closePicker(relative(key))));
  picker = h('div', { class: 'scrim', onclick: event => { if (event.target === picker) closePicker(); } },
    h('div', { class: 'range-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': '选择时间范围' },
      h('strong', {}, '快捷范围'), h('div', { class: 'presets' }, presets),
      h('div', { class: 'tools' }, h('strong', {}, '自定义范围'), modes), fields, error,
      h('div', { class: 'secondary' }, coverageText()),
      h('div', { class: 'range-actions' }, cancel, h('button', { class: 'apply', onclick: apply }, '应用'))));
  root.append(picker);
  presets[Math.max(0, RANGES.indexOf(selection.range))].focus();
}

// 仅在目录、时钟或时间窗变化时重新聚合。切换维度和高亮复用本次快照。
let summary;
function refresh() {
  now = Date.now();
  ({ from, to } = resolveWindow(selection, now));
  const all = [...records.values()];
  prices = mergePrices(all.filter(entry => entry.spec?.record === 'prices').map(entry => entry.spec));
  summary = summarize(all, { from, to, prices, now, range: selection.range ?? selection.unit });
  states = summary.states;
  lending = summary.lending;
  begging = summary.begging;
  // 展示名与本机各身份都由 summarize 统一算一次：榜上的作者、借用里的好友与三榜的直接对端（含第三方）同一套去重。
  friendTitles = summary.titles;
  selves = summary.selves;
  allLocal = new Set(summary.board.entries.filter(entry => entry.self && entry.allLocal).map(entry => entry.author));
  render();
}

function render() {
  if (picker) return;   // 目录刷新时保留正在编辑的表单，关闭后展示最新快照。
  const machines = summary.mine.machines;
  const sections = board === 'usage' ? exploration(summary) : [lendMine(summary[board].mine, machines), lendBoard(summary[board])];
  root.replaceChildren(h('div', { class: 'page' }, [h('div', { class: 'toolbar' }, timeBar(), boardSwitch()), ...sections, bottom()]));
}

// 三榜切换：和顶栏的时间窗是两件事，放在页面最上面，三段平分一行，窄屏也不折；切榜清掉展开的「展开全部」与突出的线。
const boardSwitch = () => h('div', { class: 'seg', role: 'group', 'aria-label': '榜单' }, BOARDS.map(({ id, label }) => h('button', {
  class: id === board ? 'seg-btn on' : 'seg-btn', 'aria-pressed': id === board ? 'true' : 'false',
  onclick: () => { if (id === board) return; board = id; showAll = false; highlight = null; render(); } }, label)));

const mineTitle = (machines, text = '我') => h('h2', {}, machines.length ? `${text} · ${machines.join('、')}` : text);
let filters = [], groupBy = 'person', mode = 'cum', metric = 'tokens', pinned = [], initialized = false;
const modes = { cum: '累计', inc: '新增' }, metrics = { tokens: 'Token', cost: '$', turns: '回合' };
const format = v => metric === 'cost' ? money(v) : metric === 'turns' ? count(v) : tokens(v);
const choice = (text, active, onclick) => h('button', { class: 'pill', 'aria-pressed': String(active), onclick }, text);
const controls = (options, selected, change) => h('div', { class: 'choices' }, Object.entries(options).map(([key, label]) =>
  choice(label, key === selected, () => { change(key); render(); })));
const labelOf = (dim, key, label) => dim === 'model' ? modelLabel(key) : shown(label);

function navigate(nextFilters, nextGroup) {
  filters = nextFilters; groupBy = nextGroup;
  showAll = false; highlight = null; pinned = [];
  render();
}
function light(key) {
  highlight = highlight === key ? null : key;
  render();
}

function exploration({ cube, board: ranking, mine }) {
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
    return { ...row, name, color, author: me ? null : row.author };
  });
  const plot = empty ? null : h('section', {}, h('h2', {}, rangeLabel() + modes[mode]), h('div', { class: 'card trend' }, dimensions,
    h('div', { class: 'tools' }, controls(modes, mode, key => mode = key), controls(metrics, metric, key => metric = key)),
    summary.dayOnly && h('div', { class: 'secondary' }, '超过 48 小时仅保留按 UTC 日汇总'),
    q.metricUnsupported ? h('p', { class: 'empty' }, `回合不支持按 Token 构成拆分，共 ${count(total.turns)} 个回合`) : trendPlot(q.starts, lines),
    !q.metricUnsupported && h('div', { class: 'chips' }, lines.map(line => choice([dot(line.color), line.name], highlight === line.key, () => light(line.key)))),
    unpriced(total)));

  const detail = usageDetail(cube, mine, personData, person, model);
  const local = !filters.length && groupBy === 'person' && (mine.models.length || borrowedOnly(mine.models, 'local').length)
    ? h('section', {}, mineTitle(mine.machines.map(shown), '本机明细'), modelList(mine.models, mine.totalTokens, 'local', showAll ? Infinity : TOP_MODELS)) : null;
  const noPeers = !ranking.friends && !ranking.entries.some(e => !e.self || e.apps?.length);
  const list = q.rows.length || ranking.unshared ? usageList(q, lines, ranking, noPeers) : null;
  return [header, plot, list, detail, local, noPeers ? noFriends('好友榜') : null];
}

function usageList(q, lines, ranking, noPeers) {
  const colors = new Map(lines.map(l => [l.key, l.color]));
  const models = groupBy === 'model', people = groupBy === 'person';
  const limited = models && q.rows.length > TOP_MODELS;
  const rows = limited && !showAll ? q.rows.slice(0, TOP_MODELS) : q.rows;
  return h('section', {}, h('h2', {}, people && !noPeers ? '好友榜' : DIMENSIONS[groupBy].label, people && !noPeers ? addButton() : null),
    h('div', { class: 'list' }, rows.map((row, i) => {
      const color = colors.get(row.key) ?? colors.get('__other__');
      const drill = () => navigate([...filters, { dim: groupBy, value: row.key }], row.nextDim);
      const pin = models && i >= TOP_MODELS ? h('button', { class: 'pin act', onclick: event => {
        event.stopPropagation?.();
        pinned = pinned.includes(row.key) ? pinned.filter(k => k !== row.key) : [...pinned, row.key];
        render();
      } }, pinned.includes(row.key) ? '移回其他' : '拉进曲线') : null;
      const label = people ? accordName({ author: row.author, title: row.label }) : labelOf(groupBy, row.key, row.label);
      const ledger = people ? ranking.entries.find(e => e.author === row.author)?.ledger : null;
      const note = !q.canDrill ? (metric === 'tokens' ? worthOf(row) : tokens(row.totalTokens) + ' Token')
        : metric === 'tokens' ? rowNote(row) : `${tokens(row.totalTokens)} Token · ${metric === 'cost' ? count(row.turns) + ' 回合' : worthOf(row)}`;
      return h('div', { class: row.self ? 'row me' : 'row' },
        h('button', { class: 'drill', disabled: q.metricUnsupported, onclick: q.canDrill ? drill : () => light(row.key) },
          people && h('span', { class: 'rank num' }, String(i + 1)), !q.metricUnsupported && dot(color),
          h('span', { class: 'who' }, h('span', { class: 'n' }, h('span', { class: 'truncate' }, label), row.self && row.author ? h('span', { class: 'tag' }, '我') : null, ledgerTag(ledger)),
            !q.metricUnsupported && h('span', { class: 's num' }, note)),
          h('span', { class: 'amt num' }, q.metricUnsupported ? '—' : format(row.val)), q.canDrill && h('span', { class: 'chev', 'aria-hidden': 'true' })), pin);
    })),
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
    data && ledgerNote(data.ledger), data && appSection(data.apps, scope), data && person !== 'me' && !data.self && (begging.entries.find(e => e.author === person)?.incomplete || lending.incomplete) ? h('p', { class: 'lend-hint warn' }, PARTIAL) : null);
}

const PALETTE = [['orange', '#ff9500'], ['green', '#34c759'], ['pink', '#ff2d55'], ['purple', '#bf5af2'], ['teal', '#30b0c7']];
const cssColor = ([name, fallback]) => `var(--coda-${name}, ${fallback})`;
const seriesColor = i => PALETTE[i] ? cssColor(PALETTE[i]) : `hsl(${(i * 137.5) % 360} 62% 49%)`;
const dot = color => { const node = h('i', { class: 'dot' }); node.style.background = color; return node; };
// y 轴刻度：3 到 5 条网格（含 0），步长取 1、2、2.5、5 乘 10 的幂。
function niceTicks(max) {
  const limit = metric === 'cost' ? max || 1 : Math.max(max, 4);
  const raw = limit / 4, pow = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map(k => k * pow).find(v => v >= raw);
  return Array.from({ length: Math.ceil(limit / step) + 1 }, (_, i) => i * step);
}
const W = 360, H = 200, LEFT = 40, RIGHT = 14, TOP = 10, BOTTOM = 24;
function trendPlot(starts, lines) {
  const today = selection.range === 'today', last = starts.length - 1;
  // 今天的横轴是当地零点到当地次日零点（夏令时切换日是 23 或 25 小时）；折线、游标、钟点刻度都按它算位置。
  const first = new Date(starts[0]), clockAt = hour => new Date(first.getFullYear(), first.getMonth(), first.getDate(), hour).getTime(), span = clockAt(24) - starts[0];
  const frac = starts.map((start, i) => (last === 0 ? 0.5 : today ? (start - starts[0]) / span : i / last));   // 每个桶在横轴上的位置（0～1）
  const bases = starts.map(() => 0);
  const ticks = niceTicks(Math.max(...(mode === 'cum' ? lines.map(line => line.cum.at(-1)) : starts.map((_, i) => lines.reduce((sum, l) => sum + l.inc[i], 0)))));
  const x = f => LEFT + f * (W - LEFT - RIGHT), y = v => TOP + (1 - v / ticks.at(-1)) * (H - TOP - BOTTOM);
  const crossDay = midnight(from) !== midnight(to - 1);
  const crossYear = first.getFullYear() !== new Date(to - 1).getFullYear();
  const time = at => {
    if (summary.granularity === 'slot') return (crossDay ? monthDay(at) + ' ' : '') + clock(at);
    return !crossYear && midnight(at) === midnight(now) ? '今天' : monthDay(at, crossYear);
  };
  const labels = today ? [0, 6, 12, 18, 24].map(hour => [(clockAt(hour) - starts[0]) / span, String(hour)])
    : [...new Set([0, last >> 1, last])].map(i => [frac[i], time(starts[i])]);
  const order = mode === 'cum' ? [...lines.filter(l => !l.self), ...lines.filter(l => l.self)]
    : [...lines.filter(l => l.key === highlight), ...lines.filter(l => l.key !== highlight)];
  const drawn = order.map(line => {
    const attrs = { class: 'line', opacity: highlight !== null && line.key !== highlight ? 0.18 : undefined };
    if (mode === 'inc') {
      const width = Math.min(20, (W - LEFT - RIGHT) * (frac[1] ?? 1) * 0.8);
      return s('g', attrs, line.inc.map((v, i) => {
        const bottom = y(bases[i]);
        bases[i] += v;
        const top = y(bases[i]);
        const bar = s('rect', { x: x(frac[i]) - width / 2, width, y: top, height: bottom - top });
        bar.style.fill = line.color;
        return bar;
      }));
    }
    const isMe = line.self, path = s('polyline', { points: line.cum.map((v, i) => `${x(frac[i]).toFixed(1)},${y(v).toFixed(1)}`).join(' '), fill: 'none', 'stroke-dasharray': line.dashed ? '5 4' : undefined, 'stroke-width': isMe ? 2.5 : 1.8, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' });
    const end = s('circle', { cx: x(frac[last]).toFixed(1), cy: y(line.cum[last]).toFixed(1), r: isMe ? 3.5 : 3 });
    path.style.stroke = line.color; end.style.fill = line.color;
    return s('g', attrs, path, end);
  });
  const cursor = s('line', { class: 'cursor', y1: TOP, y2: H - BOTTOM }), tip = h('div', { class: 'tip' });
  cursor.style.display = 'none'; tip.style.display = 'none';
  const hide = () => { cursor.style.display = 'none'; tip.style.display = 'none'; };
  // 按下或移动：横向位置取最近的桶，竖线落在那一桶上，浮层按数值从大到小列出各线。
  const show = event => {
    const box = svg.getBoundingClientRect(), at = (((event.clientX - box.left) / box.width) * W - LEFT) / (W - LEFT - RIGHT);
    const i = frac.reduce((best, f, j) => (Math.abs(f - at) < Math.abs(frac[best] - at) ? j : best), 0);
    cursor.setAttribute('x1', x(frac[i]).toFixed(1)); cursor.setAttribute('x2', x(frac[i]).toFixed(1)); cursor.style.display = '';
    tip.replaceChildren(h('div', { class: 'tip-time secondary num' }, time(starts[i])),
      ...lines.map(line => [line, line[mode][i]]).sort((a, b) => b[1] - a[1]).map(([line, v]) => h('div', { class: 'tip-row' }, dot(line.color), h('span', { class: 'truncate' }, accordName({ author: line.author, title: line.name })), h('b', { class: 'num' }, format(v)))),
      h('div', { class: 'tip-sum num' }, '小计 ', format(lines.reduce((sum, l) => sum + l[mode][i], 0))));
    tip.style.left = `${(x(frac[i]) / W) * 100}%`; tip.style.transform = at > 0.5 ? 'translateX(calc(-100% - 8px))' : 'translateX(8px)'; tip.style.display = '';
  };
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', role: 'img', 'aria-label': `${rangeLabel()}${modes[mode]} ${metrics[metric]}`, onpointerdown: show, onpointermove: show, onpointerup: hide, onpointercancel: hide, onpointerleave: hide },
    ticks.map(v => s('line', { class: 'grid', x1: LEFT, x2: W - RIGHT, y1: y(v).toFixed(1), y2: y(v).toFixed(1) })),
    ticks.map(v => s('text', { class: 'ylabel', x: LEFT - 6, y: (y(v) + 3.5).toFixed(1), 'text-anchor': 'end' }, metric === 'cost' ? '$' + Number(v.toPrecision(3)) : tokens(v))),
    labels.map(([f, text], i) => s('text', { class: 'xlabel', x: x(f).toFixed(1), y: H - 6, 'text-anchor': labels.length === 1 ? 'middle' : i === 0 ? 'start' : i === labels.length - 1 ? 'end' : 'middle' }, text)),
    drawn, cursor);
  svg.style.touchAction = 'pan-y';   // 竖着滑仍然滚动页面，横着拖才是看数
  return h('div', { class: 'plot' }, svg, tip);
}

// 查不到价的型号没算进金额：写出 Token 数和最多两个型号名。
function unpriced(total) {
  if (!total.unpricedTokens) return null;
  const names = total.unpricedModels?.map(modelLabel) ?? total.models.filter(m => m.unpricedTokens > 0).map(m => modelLabel(m.model));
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
// 占位型号 `unknown`（没报出型号）：0 Token 的占位行（失败、取消、运行中的借用没报用量产生）不显示；有 Token 时显示「未知型号」，不露原始英文，也不在明细顶部重复写完整型号名。
const UNKNOWN_MODEL = 'unknown', UNKNOWN_LABEL = '未知型号';
const modelLabel = name => (name === UNKNOWN_MODEL ? UNKNOWN_LABEL : shown(shortModel(name)));
const fullModel = name => (name !== UNKNOWN_MODEL && shortModel(name) !== name ? h('div', { class: 'mid secondary selectable' }, shown(name)) : null);
const visibleModels = models => (models ?? []).filter(m => !(m.model === UNKNOWN_MODEL && !(m.totalTokens > 0)));
const percent = value => (value === 0 ? '0%' : value < 0.1 ? '<0.1%' : `${value.toFixed(1)}%`);
const worth = (c, priced) => (priced ? approx(c.cost) : '未计价');
const usedBy = (c, priced) => `${tokens(c.totalTokens)} · ${worth(c, priced)} · ${count(c.turns)} 回合`;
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
  const groups = agents.map(a => ({ row: { ...a }, borrowed: [] })), rest = [];
  for (const cell of cells) {
    const from = !cell.partialBoundary && groups.find(({ row }) => row.agent === cell.agent && SPLIT.every(field => (row[field] ?? 0) >= (cell[field] ?? 0)));
    if (!from) { rest.push(cell); continue; }
    for (const field of SPLIT) from.row[field] = (from.row[field] ?? 0) - (cell[field] ?? 0);
    from.row.cost = (from.row.cost ?? 0) - cell.cost;
    from.borrowed.push(cell);
  }
  return { groups, rest };
}
// 这个范围（「我」卡片、榜单行）能不能对上本机的借用：「我」卡片与只有一个本人身份时的本人行可以。
const isLocal = scope => scope === 'local' || (selves.size === 1 && selves.has(scope));
const cellsOf = (model, test) => (lending?.byModel.get(model) ?? []).filter(test);
function modelDetail(m, total, scope) {
  const cacheBase = m.input + m.cacheRead + m.cacheWrite;
  const priced = hasPrice(m.model), facts = [worth(m, priced), `${count(m.turns)} 回合`, total > 0 ? `占 ${percent((m.totalTokens / total) * 100)}` : null, m.cacheRead > 0 && cacheBase > 0 ? `缓存命中 ${percent((m.cacheRead / cacheBase) * 100)}` : null].filter(Boolean);
  const agents = (m.agents ?? []).filter(a => a.agent != null && a.agent !== '_');
  const direct = m.items.some(item => item.api);
  return h('div', { class: 'mdetail' },
    fullModel(m.model),
    h('div', { class: 'facts secondary num' }, facts.join(' · ')), stack(m), legend(m),
    ...(scope ? borrowParts(m, agents, scope, priced) : []),
    m.machines?.length > 1 ? section('设备', m.machines.map(x => [shown(x.machine), null, x]), priced) : null,
    hasItems(m) ? section('请求来源', m.items.map(item => { const name = item.asked ?? m.model; return [name === UNKNOWN_MODEL ? UNKNOWN_LABEL : shown(name), item.api ? (item.api !== name ? shown(item.api) : null) : direct ? '直连' : null, item]; }), priced) : null);
}
// 消耗榜上，这个时间窗里有已确认借入、却不在消耗型号列表里的型号（借用与消耗跨时段错位）：「我」与单身份本人行看本机借入，好友行看本机借给 TA 的与 TA 分享的借入。
function borrowedOnly(models, scope) {
  if (board !== 'usage') return [];
  const local = isLocal(scope), friend = !local && !selves.has(scope);
  if (!local && !friend) return [];
  // 只列实名、且确有借用 Token 的型号：`unknown` 占位与 0 Token（只有回合）的借用不单独成行。
  const names = new Set([...(lending?.byModel ?? [])].filter(([, cells]) => sumOf(cells.filter(cell => (local ? cell.dir === 'in' : cell.dir === 'out' && cell.friend === scope))) > 0).map(([name]) => name));
  if (friend) for (const m of begging?.entries.find(e => e.author === scope)?.models ?? []) if (m.totalTokens > 0) names.add(m.model);
  return [...names].filter(name => name !== UNKNOWN_MODEL && !models.some(m => m.model === name)).sort();
}
// 只有借用记录的型号：列表末尾一行紧凑的入口，消耗写 0 并标「仅借用记录」，点开是「其中已确认借入」与来源；不改人物与「我」的合计、金额、回合与排名。
function borrowedOnlyRow(name, scope) {
  const key = JSON.stringify([board, scope, 'borrowed', name]), open = expanded.has(key);
  return h('li', {},
    h('button', { class: 'bar-head', 'aria-expanded': open ? 'true' : 'false', onclick: () => { if (open) expanded.delete(key); else expanded.add(key); render(); } },
      h('div', { class: 'bar-line' }, h('span', { class: 'truncate' }, modelLabel(name)), h('span', { class: 'btag self' }, '仅借用记录'), h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, '0'), h('span', { class: 'chev', 'aria-hidden': 'true' }))),
    open ? h('div', { class: 'mdetail' }, fullModel(name), ...borrowParts({ model: name }, [], scope, hasPrice(name))) : null);
}
function modelList(all, total, scope, limit) {
  const models = visibleModels(all), extra = borrowedOnly(models, scope);
  if (!models.length && !extra.length) return null;
  const rows = models.slice(0, limit).map(m => {
    const fill = h('span', {}), key = JSON.stringify([board, scope, 'model', m.model]), open = expanded.has(key);
    fill.style.width = `${total ? Math.max(1, Math.round((m.totalTokens / total) * 100)) : 0}%`;
    return h('li', {},
      h('button', { class: 'bar-head', 'aria-expanded': open ? 'true' : 'false', onclick: () => { if (open) expanded.delete(key); else expanded.add(key); render(); } },
        h('div', { class: 'bar-line' }, h('span', { class: 'truncate' }, modelLabel(m.model)), h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, `${tokens(m.totalTokens)} · `, hasPrice(m.model) ? h('b', {}, money(m.cost)) : '未计价'), h('span', { class: 'chev', 'aria-hidden': 'true' })), h('div', { class: 'bar' }, fill)),
      open ? (board === 'usage' ? modelDetail(m, total, scope) : lendModelDetail(m, total, scope)) : null);
  });
  return h('ul', { class: 'models' }, rows, extra.map(name => borrowedOnlyRow(name, scope)), models.length > limit ? h('button', { class: 'more', onclick: () => { showAll = true; render(); } }, `展开全部 ${models.length} 个型号`) : null);
}

// ——— 借用：型号明细里的子项 ———
let selves = new Set();   // 榜单上「我」那几行的作者：型号明细按它认出是自己
let allLocal = new Set();   // 其中消耗全部来自本机各台（没有仅镜像的远端设备）的作者
const friendName = author => accordName({ author, title: friendTitles.get(author) ?? '好友' });
const PARTIAL = '借用记录太多没读全，数字可能偏少。';
// 出借授权的额度（借入的没有：出借方的额度这边看不到）：时间窗还没过的写「额度 已用/上限 轮（到 MM-DD）」，有累计上限再写「累计 已用/上限」；
// 读数未知（执行记录没读全，或累计读数对不上运行时）写「?」，不拿部分计数充数。额度条取两者里用得更多的那个，未知的不画条。
const pad2 = n => String(n).padStart(2, '0');
const untilDay = at => { const d = new Date(at); return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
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
// 借用格子的标签「verb 谁」：对端没确认出来（好友为空串）的写「借入（对端未确认）」，不显示成某位好友。
const UNCONFIRMED = { in: '借入', out: '借出', transit: '经手' };
const cellLabel = (cell, verb) => (cell.friend ? h('span', {}, `${verb} `, friendName(cell.friend)) : `${UNCONFIRMED[cell.dir]}（对端未确认）`);
// 一个借用格子一行：授权名、方向标签、总量金额回合；下面可跟链路、额度。
const chainKey = (scope, model, cell) => ['chain', board, scope, model, cell.dir, cell.friend, cell.key].join('|');
function borrowRow(cell, { priced, label, tone, scope, model, quota = false, sub = false }) {
  const bar = quota ? quotaOf(lending?.friends.get(cell.friend)?.out.find(line => line.key === cell.key)?.quota) : null;
  return h('li', { class: sub ? 'borrow sub' : 'borrow' },
    h('div', { class: 'bar-line wrap' }, h('span', { class: 'truncate' }, shown(cell.title || cell.agent || 'Agent')), h('span', { class: `btag ${tone}` }, label),
      h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, usedBy(cell, priced))),
    chainNote(cell, chainKey(scope, model, cell)), bar ? h('div', { class: 'note' }, bar) : null);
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
  const label = cell => (local ? cellLabel(cell, '借自') : '借自我');
  const row = (cell, sub) => borrowRow(cell, { priced, label: label(cell), tone: 'in', scope, model: m.model, sub });
  const remote = friend ? begging?.entries.find(e => e.author === scope)?.models.find(x => x.model === m.model) : null;
  const lines = groups.flatMap(({ row: a, borrowed }) => {
    const own = a.totalTokens > 0 || a.turns > 0;
    if (!own && !borrowed.length) return [];
    const undone = rest.some(cell => !cell.agent || cell.agent === a.agent);   // 还有没扣减的借入归它（或不知归谁）：余量里可能含借入，不能称「自用」
    return [h('li', { class: 'bar-line' }, h('span', { class: 'truncate' }, shown(a.agent)), own && borrowed.length ? h('span', { class: 'btag self' }, whole && !undone ? '自用' : '未分解') : null, h('span', { class: 'spacer' }), own ? h('span', { class: 'num secondary' }, usedBy(a, priced)) : null),
      ...borrowed.map(cell => row(cell, true))];
  });
  return [
    lines.length ? h('div', { class: 'sect' }, h('div', { class: 'sect-title' }, 'Agent'), h('ul', { class: 'items' }, lines)) : null,
    borrowSection('其中已确认借入', rest.map(cell => row(cell, false))),
    remote && hasBorrow(remote) ? peerBreakdown(remote, confirmed(cells), { verb: '借自', lead: `其中借入 ${tokens(remote.totalTokens)}`, priced, title: '借自谁' }) : null,
  ];
}
// 本机确认的借用格子合计，和好友分享的汇总比：本地确认值只有不大于远端分享值（Token 与回合都是）才说「含」；
// 同步时差让本地更大时，分开写远端分享值与本地确认值，不写「80 含 200」。
const confirmed = cells => ({ totalTokens: sumOf(cells), turns: cells.reduce((sum, cell) => sum + cell.turns, 0) });
// 0 Token 但有回合的确认借用也是真实的借用关系：没有 Token 可写时写回合数。
const hasBorrow = c => c.totalTokens > 0 || c.turns > 0;
const amountOf = c => (c.totalTokens > 0 ? tokens(c.totalTokens) : `${count(c.turns)} 回合`);
const within = (local, remote) => local.totalTokens <= remote.totalTokens && local.turns <= remote.turns;
// 好友的某个型号没有完整对端明细的原因（merge 的 peerDetail）：旧版没有、预算放不下省略了、有借用对不出唯一的对端、新旧块混用只有已知的一部分、扩展字段坏了。
const DETAIL_NOTES = { legacy: '版本较旧，未含对端明细', budget: '明细超预算已省略', unresolved: '部分归属未确认', partial: '部分记录版本较旧，仅展示已知对端', invalid: '对端明细无法识别，已忽略' };
// 一位直接对端：命中本机各身份写「verb我」，别人按统一的展示名写「verb 展示名」（第三方对端也一样，不露公钥）。
const peerLabel = (verb, peer) => (selves.has(peer) ? `${verb}我` : h('span', {}, `${verb} `, friendName(peer)));
// 好友分享的某个型号的借用汇总 `remote`（merge 的型号行，带 peers 与 peerDetail）按直接对端逐位列出「verb 谁」，合计之外不另加数：
// `fromMe` 是本机确认的、和这位好友之间的借用合计，与汇总里对端是我的那一行核对、不重计：本地不超过远端只写远端的一行，同步时差让本地更大（或远端还没写出这一行）就在那一行注明「本地确认 N」。
// 没有已知对端（旧版没有、预算省略、没确认出来、扩展坏了）时不列，在小计里写原因，并保留本机确认的「含借自我 / 本地确认借自我 N」；
// 校验通过的未归属计数（`remote.unresolved`）与降级原因各写各的：另一个块坏了、旧版或超预算时，「另有 N 对端未确认」照写，不被降级原因盖住。`lead` 是小计开头（消耗榜写「其中借入 N」，别的榜型号行已有合计就不写）。
function peerBreakdown(remote, fromMe, { verb, lead, priced, title }) {
  const known = remote.peers.length > 0, mine = remote.peers.filter(one => selves.has(one.peer)), mineTotal = { totalTokens: sumOf(mine), turns: mine.reduce((sum, one) => sum + one.turns, 0) };
  const local = known && hasBorrow(fromMe) && !(mine.length && within(fromMe, mineTotal)) ? `本地确认 ${amountOf(fromMe)}` : null;
  const open = remote.unresolved && hasBorrow(remote.unresolved) ? `另有 ${amountOf(remote.unresolved)} 对端未确认` : null;
  const reason = remote.peerDetail === 'full' || (remote.peerDetail === 'unresolved' && open) ? null : DETAIL_NOTES[remote.peerDetail];
  const note = [lead, open, reason, !known && hasBorrow(fromMe) ? `${within(fromMe, remote) ? '含' : '本地确认'}${verb}我 ${amountOf(fromMe)}` : null].filter(Boolean);
  const line = (label, c, extra) => h('li', { class: 'borrow' }, h('div', { class: 'bar-line wrap' }, h('span', { class: 'truncate' }, label), h('span', { class: 'spacer' }), c ? h('span', { class: 'num secondary' }, usedBy(c, priced)) : null), extra ? h('div', { class: 'note secondary' }, extra) : null);
  const rows = remote.peers.map(one => line(peerLabel(verb, one.peer), one, local && one === mine[0] ? local : null));
  if (local && !mine.length) rows.push(line(`${verb}我`, null, local));
  const list = rows.length ? h('ul', { class: 'items' }, rows) : null;
  return [note.length ? h('div', { class: 'lend-sum secondary num' }, note.join(' · ')) : null, list && title ? h('div', { class: 'sect' }, h('div', { class: 'sect-title' }, title), list) : list];
}
// 慈善榜（借给别人）与乞讨榜（从别人那里借）的型号明细：事实与四项 Token 照旧；
// 「我」那一行按本机的借用格子列去向（慈善，带额度条）或来源（乞讨）；好友那一行只有 TA 分享的型号汇总，再标出其中和我之间的部分。
function lendModelDetail(m, total, scope) {
  const out = board === 'charity', priced = hasPrice(m.model), cacheBase = m.input + m.cacheRead + m.cacheWrite;
  const facts = [worth(m, priced), `${count(m.turns)} 回合`, total > 0 ? `占 ${percent((m.totalTokens / total) * 100)}` : null, m.cacheRead > 0 && cacheBase > 0 ? `缓存命中 ${percent((m.cacheRead / cacheBase) * 100)}` : null].filter(Boolean);
  const local = isLocal(scope), mixed = !local && !selves.has(scope) ? confirmed(cellsOf(m.model, cell => cell.dir === (out ? 'in' : 'out') && cell.friend === scope)) : null;   // 本机确认的、和这位好友之间的借用
  return h('div', { class: 'mdetail' },
    fullModel(m.model),
    h('div', { class: 'facts secondary num' }, facts.join(' · ')), stack(m), legend(m),
    local && DETAIL_NOTES[m.peerDetail] ? h('div', { class: 'lend-sum secondary num' }, DETAIL_NOTES[m.peerDetail]) : null,   // 有借用没确认出是哪位好友：不列在下面的格子里，写明原因
    local ? borrowSection(out ? '借给谁' : '借自谁', cellsOf(m.model, cell => cell.dir === (out ? 'out' : 'in')).map(cell => borrowRow(cell, { priced, label: cellLabel(cell, out ? '借给' : '借自'), tone: out ? 'out' : 'in', scope, model: m.model, quota: out }))) : null,
    mixed ? peerBreakdown(m, mixed, { verb: out ? '借给' : '借自', lead: null, priced, title: out ? '借给谁' : '借自谁' }) : null);
}
// 慈善榜里的经手转借（「我」卡片与好友行同款）：不计入名次与合计，单独一块，点开按型号（和链路、好友）看；原始出借为 0 也看得到。
// 「我」卡片按本机的借用格子列经手给谁；好友行按 TA 发来的直接对端列「经手 谁」，没有对端明细的写原因。
function transitBlock(transit, scope) {
  if (!hasBorrow(transit)) return null;
  const key = `${board}|${scope}|transit`, open = expanded.has(key), models = visibleModels(transit.models);
  return h('div', { class: 'transit' },
    h('button', { class: 'transit-head', 'aria-expanded': open ? 'true' : 'false', onclick: () => { if (open) expanded.delete(key); else expanded.add(key); render(); } },
      h('span', { class: 'num' }, '另经手转借 ', h('b', {}, tokens(transit.totalTokens)), '（不计入慈善榜排名）'), h('span', { class: 'chev', 'aria-hidden': 'true' })),
    open ? (!models.length ? h('p', { class: 'empty' }, '没有模型明细') : h('ul', { class: 'items transit-list' }, models.map(m => h('li', {},
      h('div', { class: 'bar-line' }, h('span', { class: 'truncate' }, modelLabel(m.model)), h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, usedBy(m, hasPrice(m.model)))),
      scope === 'local'
        ? h('ul', { class: 'items' }, cellsOf(m.model, cell => cell.dir === 'transit').map(cell => borrowRow(cell, { priced: hasPrice(m.model), label: cellLabel(cell, '经手'), tone: 'out', scope, model: m.model })))
        : peerBreakdown(m, { totalTokens: 0, turns: 0 }, { verb: '经手', lead: null, priced: hasPrice(m.model), title: null }))))) : null);
}
// 慈善榜、乞讨榜的「我」卡片：借出（借入）的总量、金额、回合、四项分布与型号列表；经手转借（慈善榜）另起一块；没读全写一句。
function lendMine(total, machines) {
  const out = board === 'charity', transit = out ? total.transit : null;
  const empty = !total.totalTokens && !total.turns && !(transit?.totalTokens || transit?.turns);
  // 本机一个借用来源都没有（没权限、没装好友插件、还没读到）：不是真实的 0，和「没有借出 / 借入」分开写。
  const body = !total.available ? h('p', { class: 'empty' }, '暂未获取到借用数据') : empty ? h('p', { class: 'empty' }, `${rangeLabel()}没有${out ? '借出' : '借入'}`) : h('div', { class: 'card' },
    h('div', { class: 'big num' }, tokens(total.totalTokens), h('small', {}, 'Token')),
    h('div', { class: 'sub' }, `${worthOf(total)} · ${count(total.turns)} 个回合`),
    stack(total),
    legend(total),
    transit ? transitBlock(transit, 'local') : null,
    modelList(total.models, total.totalTokens, 'local', showAll ? Infinity : TOP_MODELS),
    unpriced(total));
  // 没读全的提示在空态与非空态之外：0 用量但没读全不能当成真实的 0。
  return h('section', {}, mineTitle(machines, out ? '我借出' : '我借入'), body, total.incomplete || lending?.incomplete ? h('p', { class: 'hint warn' }, PARTIAL) : null);
}

// 好友页由好友插件提供；打不开（没装好友插件等）写在页脚。
async function addFriend() {
  try { await coda.open({ plugin: 'friends', view: 'friends', args: { add: true } }); openError = null; }
  catch (error) { openError = error?.message ?? String(error); }
  render();
}
const addButton = () => h('button', { class: 'act', onclick: addFriend }, '添加好友');

const NO_FRIENDS = '还没有好友。加了好友就能在这里比一比。';
const noFriends = title => h('section', {}, h('h2', {}, title), h('p', { class: 'empty' }, NO_FRIENDS), h('div', { class: 'empty-act' }, addButton()));
// 慈善榜与乞讨榜的好友榜：0 Token 的好友照常在榜；只同步了消耗、没有借用汇总的（版本较旧或收回了借用权限）与什么都没同步的各写一行。
function lendBoard({ friends, entries, unshared, legacy }) {
  const title = board === 'charity' ? '慈善榜' : '乞讨榜';
  if (!friends) return noFriends(title);
  return h('section', {},
    h('h2', {}, title, addButton()),
    h('div', { class: 'list' }, entries.map(e => entry(e))),
    legacy ? h('p', { class: 'empty small' }, `还有 ${legacy} 位好友已同步消耗，暂无借用榜单数据`) : null,
    unshared ? h('p', { class: 'empty small' }, `还有 ${unshared} 位好友暂无同步数据`) : null);
}

// 榜单行的副行：有查不到价的 Token 时写明；全部查不到价，金额位置写「未计价」。
const rowNote = e => [worthOf(e), `${count(e.turns)} 回合`].join(' · ');

// 本机记账的访客：榜单行标出和回执对账的结果，展开后写本机已记账、已签与未签的 Token（金额一律按本机记账算，回执只对账）。
const LEDGER = { signed: ['已签', 'in'], unsigned: ['未签', 'out'], partial: ['部分未签', 'out'], mismatch: ['不一致', 'out'] };
const ledgerTag = ledger => (ledger ? h('span', { class: `btag ${LEDGER[ledger.state][1]}` }, LEDGER[ledger.state][0]) : null);
const ledgerNote = ledger => (ledger ? h('p', { class: 'hint' }, `本机已记账 ${tokens(ledger.meteredTokens)} · 已签 ${tokens(ledger.signedTokens)} · 未签 ${tokens(ledger.unsignedTokens)}`,
  ledger.mismatch ? ` · ${ledger.mismatch} 格与回执不一致，以本机记账为准` : '') : null);

// 消耗榜展开人物后，型号列表下面按应用列出带应用标签的消耗（回执里的 `app`，名字取本机插件的显示名、没有就是原应用 ID），点开是分型号的 Token 与金额；
// 没有应用标签的普通消耗（空 `app`）不列，别的展示不变。名字与型号名都经文本节点渲染。
function appSection(apps, author) {
  const named = (apps ?? []).filter(app => app.app !== '');
  if (!named.length) return null;
  return h('div', { class: 'sect' }, h('div', { class: 'sect-title' }, '应用'), h('ul', { class: 'items apps' }, named.map(app => {
    const key = JSON.stringify([board, author, 'app', app.app]), open = expanded.has(key);
    return h('li', {},
      h('button', { class: 'bar-head', 'aria-expanded': open ? 'true' : 'false', onclick: () => { if (open) expanded.delete(key); else expanded.add(key); render(); } },
        h('div', { class: 'bar-line' }, h('span', { class: 'truncate' }, shown(app.name)), h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, `${tokens(app.totalTokens)} · ${worthOf(app)}`), h('span', { class: 'chev', 'aria-hidden': 'true' }))),
      open ? h('ul', { class: 'items app-models' }, visibleModels(app.models).map(m => h('li', { class: 'bar-line' },
        h('span', { class: 'truncate' }, modelLabel(m.model)), h('span', { class: 'spacer' }), h('span', { class: 'num secondary' }, `${tokens(m.totalTokens)} · ${worth(m, hasPrice(m.model))}`)))) : null);
  })));
}

// 慈善、乞讨榜的好友行展开型号及经手转借。
function entry(e) {
  const key = `${board}|${e.author}`, open = expanded.has(key);
  return h('div', { class: e.self ? 'row me' : 'row' },
    h('button', { 'aria-expanded': open ? 'true' : 'false', onclick: () => { if (open) expanded.delete(key); else expanded.add(key); render(); } },
      h('span', { class: 'rank num' }, String(e.rank)),
      h('span', { class: 'who' }, h('span', { class: 'n' }, h('span', { class: 'truncate' }, accordName({ author: e.author, title: e.displayId })), e.self ? h('span', { class: 'tag' }, '我') : null), h('span', { class: 's num' }, rowNote(e))),
      h('span', { class: 'amt num' }, tokens(e.totalTokens))),
    open ? h('div', { class: 'detail' }, board === 'charity' && !e.self ? transitBlock(e.transit, e.author) : null, modelList(e.models, e.totalTokens, e.author, Infinity) ?? h('p', { class: 'empty' }, '没有模型明细'),
      e.incomplete ? h('p', { class: 'hint warn' }, '这位好友的借用记录没读全，数字可能偏少。') : null) : null);
}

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
