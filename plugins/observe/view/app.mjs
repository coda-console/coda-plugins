// 观测看板（page 与 side 共用）：只经 window.coda 的 list / query 走公开协议 observe/query@1，读本机 observe 的 status、top-growth、range。
// 页面里没有引擎的地址或凭据；所有外来文字走 textContent，不拼 HTML。
import { COLORS, chart, clock, number } from './chart.mjs';

const coda = window.coda;
const root = document.getElementById('root');
const QUERY = 'observe/query@1';
const HOUR = 3_600_000;
const RANGES = [['1 小时', HOUR], ['6 小时', 6 * HOUR], ['24 小时', 24 * HOUR]];
const STATE = { ready: ['运行中', 'good'], paused: ['已暂停入库', 'warn'], starting: ['正在启动', 'warn'], backoff: ['等待重启', 'bad'], failed: ['启动失败', 'bad'],
  unavailable: ['引擎不可用', 'bad'], incompatible: ['引擎版本不符', 'bad'], stopped: ['已停止', 'bad'] };

const h = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value); else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
  return node;
};
const mib = bytes => `${(bytes / 2 ** 20).toFixed(bytes < 10 * 2 ** 20 ? 1 : 0)} MB`;
const percent = ratio => `+${Math.round(ratio * 100)}%`;
const labelText = labels => Object.entries(labels ?? {}).filter(([key]) => key !== '__name__').map(([k, v]) => `${k}=${v}`).join(' ') || '全部';
const failure = error => error?.message || String(error);

const state = { machine: null, target: null, since: null, phase: 'loading', error: null, status: null, growth: null, growthError: null,
  metric: '', by: '', range: HOUR, chart: null, chartError: null, expr: 'sum by (producer) (sum_over_time(observe_window_complete[5m]))', exprResult: null, exprError: null, busy: false };
let generation = 0;
// 切换机器、发起表达式请求时各加一：表达式的回包只在代次没变时才写回。
let epoch = 0;

const read = (operation, input) => coda.query(state.target, operation, input, { machine: state.machine.id });
const metrics = () => (state.status?.catalog ?? []).filter(m => m.type !== 'gauge');
const current = () => metrics().find(m => `${m.producer}/${m.name}` === state.metric);

async function loadChart(run) {
  const metric = current();
  if (!metric) { state.chart = null; state.chartError = null; return; }
  const now = Date.now();
  try {
    const result = await read('range', { preset: metric.type === 'histogram' ? 'p95' : 'count', metric: metric.name, producer: metric.producer,
      ...state.by ? { by: [state.by] } : {}, from: now - state.range, to: now });
    if (run !== generation) return;
    state.chart = result; state.chartError = null;
  } catch (error) { if (run === generation) { state.chart = null; state.chartError = failure(error); } }
}

async function load() {
  const run = ++generation;
  state.machine = coda.machines?.find(m => m.id === state.machine?.id) ?? coda.machine;
  state.busy = true;
  render();
  try {
    const [record] = await coda.list(QUERY, { scope: 'local' }, { machine: state.machine.id });
    if (run !== generation) return;
    if (!record) throw new Error('这台机器上还没有观测记录，插件可能尚未启动');
    state.target = { kind: QUERY, id: record.id };
    state.since = record.spec?.since ? Date.parse(record.spec.since) : null;
    const [status, growth] = await Promise.allSettled([read('status', {}), read('top-growth', {})]);
    if (run !== generation) return;
    if (status.status === 'rejected') throw status.reason;
    state.status = status.value;
    state.growth = growth.status === 'fulfilled' ? growth.value : null;
    state.growthError = growth.status === 'rejected' ? failure(growth.reason) : null;
    if (!current()) { state.metric = ''; state.by = ''; }
    if (!state.metric && metrics().length) {
      const first = metrics().find(m => m.type === 'histogram') ?? metrics()[0];
      state.metric = `${first.producer}/${first.name}`;
    }
    state.error = null;
    state.phase = 'ready';
    await loadChart(run);
  } catch (error) {
    if (run !== generation) return;
    state.error = failure(error);
    state.phase = state.status ? 'ready' : 'error';
  }
  if (run === generation) { state.busy = false; render(); }
}

async function runExpr() {
  const run = ++epoch, now = Date.now();
  state.busy = true;
  render();
  let result = null, error = null;
  try { result = await read('range', { expr: state.expr, from: now - state.range, to: now }); }
  catch (e) { error = failure(e); }
  // 等的时候切了机器、或又发了新的请求：这个回答不属于现在这一页，丢掉（busy 不动，由新的一轮管）。
  if (run !== epoch) return;
  state.exprResult = result;
  state.exprError = error;
  state.busy = false;
  render();
}

const select = (label, options, value, onChange) => {
  const node = h('select', { 'aria-label': label }, options.map(([v, text]) => h('option', { value: v }, text)));
  node.value = value;
  node.addEventListener('change', () => onChange(node.value));
  return node;
};

function statusCard() {
  const s = state.status, [text, tone] = STATE[s.state] ?? [s.state, 'warn'];
  const { engine, budget, journal } = s;
  return h('section', { class: 'card' },
    h('div', { class: 'line' }, h('h2', {}, '状态'), h('span', { class: `badge ${tone}` }, text)),
    s.reason ? h('p', { class: `note ${tone}` }, s.reason) : null,
    // 记录里的起点可能比状态旧一拍：引擎已经就绪就不提。
    state.since && s.engine.state !== 'ready' ? h('p', { class: 'note bad' }, `从 ${new Date(state.since).toLocaleString('zh-CN', { hour12: false })} 起一直不可用，已 ${Math.floor((Date.now() - state.since) / 60_000)} 分钟`) : null,
    !s.ingest.ok && s.state === 'ready' ? h('p', { class: 'note warn' }, s.ingest.reason) : null,
    journal.failing ? h('p', { class: 'note warn' }, `${journal.failing.windows} 个窗口没核对成，会再试，查询里当不完整剔除。最近一条：${journal.failing.reason}`) : null,
    h('dl', { class: 'kv' },
      h('dt', {}, '引擎'), h('dd', {}, `${engine.state}${engine.version ? ` · v${engine.version}` : ''}`),
      h('dt', {}, '磁盘预算'), h('dd', {}, budget.usedBytes === undefined ? '还没统计' : `已用 ${mib(budget.usedBytes)} / ${mib(budget.limits.maxBytes)}`),
      h('dt', {}, '账本'), h('dd', {}, `${journal.windows} 个窗口，${journal.pending} 个没核对过${journal.replaying ? `，重放中剩 ${journal.replaying.left}` : ''}`)));
}

function growthRow(item, tone) {
  return h('li', {}, h('span', { class: 'name' }, `${item.metric}${item.kind === 'histogram' ? '（次数）' : ''}`),
    h('span', { class: 'sub' }, `${item.producer}${Object.keys(item.labels).length ? ' · ' + labelText(item.labels) : ''}`),
    h('span', { class: `num ${tone}` }, item.ratio !== undefined ? `${percent(item.ratio)}（${number(item.baseline)} → ${number(item.current)}）` : `+${number(item.delta)}`));
}
function growthCard() {
  const g = state.growth;
  const group = (title, hint, items, tone) => items.length ? h('div', {}, h('h3', {}, title), h('p', { class: 'hint' }, hint), h('ul', { class: 'rows' }, items.map(i => growthRow(i, tone)))) : null;
  const empty = g && !g.growth.length && !g.zeroBaseline.length && !g.appeared.length;
  return h('section', { class: 'card' }, h('h2', {}, '涨幅排行'),
    state.growthError ? h('p', { class: 'note bad' }, state.growthError) : null,
    g ? [h('p', { class: 'hint' }, `最近 ${g.windowMs / 60_000} 分钟 对比 前 ${g.windowMs / 60_000} 分钟，完整窗口 ${g.windows.current.complete} / ${g.windows.baseline.complete}，剔除不完整 ${g.windows.current.excluded} / ${g.windows.baseline.excluded}`),
      g.unattributedIncompleteWindows ? h('p', { class: 'hint' }, `其中 ${g.unattributedIncompleteWindows} 个只有完整性标记 0、生产方没有任何序列，归不到序列`) : null,
      ...g.warnings.map(w => h('p', { class: 'note warn' }, w)),
      group('涨幅', '(当前 − 基线) / 基线', g.growth, 'up'), group('基线为 0', '按绝对增量排序', g.zeroBaseline, 'up'), group('新出现', '基线里没有这条序列', g.appeared, 'up'),
      empty && !g.warnings.length ? h('p', { class: 'empty' }, '没有序列涨幅超过基线') : null] : null);
}

function legend(result) {
  return h('ul', { class: 'legend' }, result.series.slice(0, COLORS.length).map((s, i) =>
    h('li', {}, h('i', { style: `background:${COLORS[i]}` }), labelText(s.labels))));
}
// 剔除说明：空结果也显示，让人知道是因为什么被剔除了。
const excludedNotes = result => [
  result.excludedWindows ? h('p', { class: 'hint' }, `已剔除 ${result.excludedWindows} 个不完整窗口`) : null,
  result.unattributedIncompleteWindows ? h('p', { class: 'hint' }, `其中 ${result.unattributedIncompleteWindows} 个只有完整性标记 0、归不到任何分组（标记上只有 producer、node，没有业务标签），没有算进各组的点`) : null];
function notes(result) {
  return [result.clamped ? h('p', { class: 'hint' }, `终点截到 ${clock(result.to)}（${result.mode === 'expr' ? '当前时间前 31 秒' : '最后一个完整窗口'}）`) : null,
    ...excludedNotes(result),
    ...(result.warnings ?? []).map(w => h('p', { class: 'note warn' }, w)),
    Object.keys(result.reasons).length ? h('details', {}, h('summary', {}, '缺口与未定义的说明'), ...Object.entries(result.reasons).map(([k, v]) => h('p', { class: 'hint' }, `${k}：${v}`))) : null];
}
const resultView = result => result.status === 'empty'
  ? [h('p', { class: 'empty' }, result.reason), ...excludedNotes(result)] : [chart(result, result.reasons), legend(result), ...notes(result)];

function chartCard() {
  const choices = metrics(), metric = current();
  return h('section', { class: 'card' }, h('h2', {}, '预置图'),
    choices.length ? h('div', { class: 'controls' },
      select('指标', choices.map(m => [`${m.producer}/${m.name}`, `${m.name}（${m.producer}）`]), state.metric, v => { state.metric = v; state.by = ''; load(); }),
      select('分组标签', [['', '不分组'], ...Object.keys(metric?.labels ?? {}).map(k => [k, `按 ${k}`])], state.by, v => { state.by = v; load(); }),
      select('时间范围', RANGES.map(([text, ms]) => [String(ms), text]), String(state.range), v => { state.range = Number(v); load(); })) : null,
    metric ? h('p', { class: 'hint' }, `${metric.type === 'histogram' ? 'P95' : '窗口计数'} · ${metric.unit}`) : h('p', { class: 'empty' }, '还没有生产方上报指标'),
    state.chartError ? h('p', { class: 'note bad' }, state.chartError) : null,
    state.chart ? resultView(state.chart) : null);
}

function exprCard() {
  const input = h('input', { type: 'text', value: state.expr, 'aria-label': '表达式', spellcheck: 'false', autocapitalize: 'off' });
  input.value = state.expr;
  input.addEventListener('input', () => { state.expr = input.value; });
  return h('section', { class: 'card' }, h('h2', {}, '自由表达式'),
    h('p', { class: 'hint' }, 'PromQL 兼容、MetricsQL 求值。计数器与直方图桶是窗口区间值，用 sum_over_time，不要用 rate。'),
    h('div', { class: 'controls' }, input, h('button', { class: 'btn primary', disabled: state.busy || !state.target, onclick: runExpr }, '运行')),
    state.exprError ? h('p', { class: 'note bad' }, state.exprError) : null,
    state.exprResult ? resultView(state.exprResult) : null);
}

function render() {
  const all = coda.machines?.length ? coda.machines : [coda.machine];
  const picker = all.length > 1 ? select('选择机器', all.map(m => [m.id, m.name || m.id.slice(0, 8)]), state.machine.id, id => {
    epoch++;
    state.machine = all.find(m => m.id === id);
    Object.assign(state, { phase: 'loading', target: null, status: null, growth: null, growthError: null, error: null, metric: '', by: '', chart: null, chartError: null, exprResult: null, exprError: null });
    load();
  }) : null;
  const head = h('header', {}, h('h1', {}, '观测'), picker, h('button', { class: 'btn', disabled: state.busy, onclick: load }, state.busy ? '读取中…' : '刷新'));
  if (state.phase === 'loading') return root.replaceChildren(head, h('p', { class: 'empty' }, '正在读取观测记录…'));
  if (state.phase === 'error') return root.replaceChildren(head, h('p', { class: 'note bad' }, state.error), h('p', { class: 'empty' }, '请检查这台机器的 observe 插件是否在运行。'));
  root.replaceChildren(...[head, state.error ? h('p', { class: 'note bad' }, state.error) : null, state.status ? statusCard() : null, growthCard(), chartCard(), exprCard()].filter(Boolean));
}

load();
