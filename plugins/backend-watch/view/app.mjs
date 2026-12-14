import { reasons } from './labels.mjs';
import { history, historyMeasures } from './history.mjs';

const coda = window.coda;
const root = document.getElementById('root'), refresh = document.getElementById('refresh');
const WATCH = 'backend-watch/monitor@1';
const label = { ...reasons, startup: '启动期', steady: '探测有响应', waiting: '等待首次探测' };
const at = ms => new Date(ms).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
const date = ms => new Date(ms).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) + ' ' + at(ms);
const revision = id => id ? id.slice(0, 12) : '版本未知';
const unit = (n, suffix = ' ms') => n == null ? '缺样' : n + suffix;
const h = (tag, ...children) => {
  const node = document.createElement(tag);
  node.append(...children.flat().filter(v => v != null));
  return node;
};
const styled = (name, ...children) => {
  const node = h('div', ...children);
  node.className = name;
  return node;
};
const table = (columns, rows) => styled('scroll', h('table',
  h('thead', h('tr', columns.map(c => h('th', c)))),
  h('tbody', rows.map(row => h('tr', row.map(c => h('td', c)))))));
function status(state, machine, name) {
  const stale = state.at && state.readAt - state.at > 90000;
  const current = state.incidents.filter(i => !i.recovered);
  const warning = stale ? '探测机未更新' : current.length ? '异常待恢复' : label[state.state];
  const s = state.minutes.at(-1)?.sessions;
  const noReport = state.state === 'steady' && !(s?.opened || s?.failed || s?.interrupted);
  const tone = stale || current.length ? 'bad' : state.state === 'steady' && !noReport ? 'good' : 'warn';
  const mostRecent = state.probes.at(-1);
  return h('section',
    styled('line', h('strong', name), styled(tone, warning)),
    h('p', '探测机 ' + machine + ' · ' + revision(state.revision)),
    state.build ? h('small', '部署版本 ' + state.build) : null,
    mostRecent ? h('p', date(mostRecent.at) + ' · ' + label[mostRecent.status] + ' · ' + unit(mostRecent.elapsed)) : null,
    noReport ? h('p', styled('warn', '最近一分钟无会话上报，打开体验未知')) : null,
    current.map(i => h('p', styled('bad', reasons[i.reason] + ' · ' + date(i.at) + ' 起'))),
    state.gapAt ? h('p', '最近一次探测中断后于 ' + date(state.gapAt) + ' 重新采样') : null,
    state.storageError === 'read' ? h('p', styled('bad', '旧存档无法读取，已保留原文件。巡检和提醒继续，新现场仅保留到本次巡检结束。')) : null,
    state.storageError === 'write' ? h('p', styled('bad', '现场保存失败，当前记录只在内存中，下次探测会重试。')) : null,
    state.alerts === 'pending' ? h('p', styled('warn', '提醒待发布，下一轮会重试')) :
      h('p', '异常和恢复通过巡检消息提醒'));
}

function summary(row) {
  const s = row.sessions, http = row.http;
  const seen = s.opened + s.failed + s.interrupted;
  const cards = [
    ['最长秒级停顿', unit(row.longestMs), row.stallCount + ' 次停顿'],
    ['事件循环最长延迟', unit(row.loopMaxMs), 'P99 · ' + unit(row.loopP99Ms)],
    ['进程 CPU', unit(row.cpuPct, '%'), '常驻 ' + unit(row.rssMB, ' MB')],
    ['垃圾回收', unit(row.gcMs), row.gcCount + ' 次 · 堆 ' + unit(row.heapMB, ' MB')],
    ['请求 P95', unit(http.p95Ms), http.requests + ' 次 · ' + http.rejected + ' 次 4xx · ' + http.failed + ' 次 5xx · ' + http.disconnected + ' 次断开'],
    ['会话打开 P95', unit(s.p95Ms), seen ? s.opened + ' 成功 · ' + s.failed + ' 失败 · ' + s.interrupted + ' 中断' : '无当期会话上报']
  ];
  return h('div', h('p', date(row.from) + ' – ' + at(row.to) + ' · ' + revision(row.revision) +
    (row.startup ? ' · 启动期' : '') + (row.missed ? ' · 跨过 ' + row.missed + ' 个采样点' : '')),
    styled('facts', cards.map(([title, value, sub]) => h('div', h('small', title), h('b', value), h('small', sub)))),
    s.delayed ? h('p', '另有 ' + s.delayed + ' 条积压或时钟异常上报，不计入本分钟体验。') : null);
}
const measures = [
  ['主线程最长延迟', r => r.loopMaxMs, ' ms'], ['会话打开 P95', r => r.sessions.p95Ms, ' ms'],
  ['请求 P95', r => r.http.p95Ms, ' ms'], ['进程 CPU', r => r.cpuPct, '%'], ['常驻内存', r => r.rssMB, ' MB'],
  ['垃圾回收', r => r.gcMs, ' ms'], ['秒级停顿', r => r.stallCount, ' 次']
];
let measure = 0, selectedMinute;
function trend(state) {
  const end = Math.floor((state.readAt - 10000) / 60000);
  const minutes = new Map(state.minutes.map(row => [Math.floor(row.to / 60000), row]));
  const slots = Array.from({ length: 16 }, (_, i) => end - 15 + i);
  const select = h('select', measures.map(([title]) => h('option', title)));
  select.setAttribute('aria-label', '切换趋势指标');
  select.selectedIndex = measure;
  const chart = styled('chart'), value = h('b'), detail = h('div');
  function draw(index) {
    const [, read, symbol] = measures[measure];
    const values = slots.map(t => minutes.has(t) ? read(minutes.get(t)) : null);
    const max = Math.max(1, ...values.filter(Number.isFinite));
    const buttons = slots.map((slot, i) => {
      const row = minutes.get(slot), n = values[i];
      const bar = styled(row?.startup ? 'bar boot' : row?.stallCount ? 'bar stall' : 'bar');
      bar.style.height = 100 * n / max + '%';
      const button = h('button', n == null ? null : bar);
      if (n == null) button.className = 'gap';
      button.title = at(slot * 60000) + ' · ' + unit(n, symbol);
      button.setAttribute('aria-label', button.title);
      button.onclick = () => show(i);
      return button;
    });
    function show(i) {
      const row = minutes.get(slots[i]);
      selectedMinute = i === slots.length - 1 ? undefined : slots[i];
      buttons.forEach((b, j) => b.setAttribute('aria-pressed', String(i === j)));
      value.textContent = buttons[i].title;
      detail.replaceChildren(row ? summary(row) : h('p', '这一分钟没有收到后端数据，请查看独立探测记录。'));
    }
    chart.replaceChildren(...buttons);
    show(index);
  }
  select.onchange = () => { measure = select.selectedIndex; draw(15); };
  draw(slots.includes(selectedMinute) ? slots.indexOf(selectedMinute) : 15);
  return h('section', styled('line', h('h2', '最近 16 分钟'), select), chart,
    styled('line', h('time', at(slots[0] * 60000)), value, h('time', at(end * 60000))),
    h('p', '轻点查看分钟详情。橙色为启动期，红色为出现秒级停顿，斜线为缺样。'), detail);
}

function archive(state, machine) {
  const chosen = h('select', state.versions.map(v => h('option', revision(v.revision) + ' · ' + date(v.from))));
  const metric = h('select', historyMeasures.map(([, name]) => h('option', name)));
  chosen.setAttribute('aria-label', '部署时段');
  metric.setAttribute('aria-label', '历史指标');
  const area = h('div'), button = h('button', '查看历史趋势');
  let request = 0;
  const load = async () => {
    const index = ++request;
    const group = container.periods[chosen.selectedIndex];
    area.replaceChildren(h('p', '正在读取观测存储…'));
    try {
      const record = await history(coda, machine, state.sourceId, group, historyMeasures[metric.selectedIndex][0]);
      if (index !== request || !area.isConnected) return;
      if (!record || !record.bins.some(b => b.samples)) {
        area.replaceChildren(h('p', styled('warn', '所选时段没有可用样本，可能尚未采集或已过保留期。')));
        return;
      }
      const { bins, from, to, resolution } = record;
      const max = Math.max(1, ...bins.map(b => b.peak ?? 0)), detail = h('b');
      const buttons = bins.map(b => {
        const bar = styled('bar');
        bar.style.height = (b.peak ?? 0) * 100 / max + '%';
        const node = h('button', b.samples ? bar : null);
        if (!b.samples) node.className = 'gap';
        node.title = date(b.at) + ' 起 · ' + unit(b.peak, ' ' + record.unit) + ' · ' + b.samples + ' 个样本';
        node.setAttribute('aria-label', node.title);
        node.onclick = () => {
          detail.textContent = node.title;
          for (const b of buttons) b.setAttribute('aria-pressed', String(b === node));
        };
        return node;
      });
      const level = { raw: '原始点', '1m': '1 分钟桶', '15m': '15 分钟桶' };
      area.replaceChildren(h('p', group.build || revision(group.revision)),
        styled('chart', buttons), styled('line', h('time', date(from)), h('time', date(to))), detail,
        h('p', '本次部署最后至多 7 天，按时段显示峰值，含启动期。来自' + level[resolution] + '，不混用跨版本的汇总桶。斜线为缺样。'));
      buttons.at(-1).click();
    } catch {
      if (index === request) area.replaceChildren(h('p', styled('bad', '无法读取历史，请检查探测机的观测存储和权限。')));
    }
  };
  button.onclick = chosen.onchange = metric.onchange = load;
  const container = styled('archive', styled('line', chosen, metric, button), area);
  container.periods = state.versions;
  return container;
}
function comparison(state, machine) {
  const { versions } = state;
  return h('section', h('h2', '部署前后'),
    versions.length ? table(['版本 · 观察起点', '常规 / 启动 / 缺样', '停顿 / 最长', '请求 P95', '4xx / 5xx / 断开 / 请求', '打开 P95', '失败 / 成功'],
      versions.map(v => [
        h('div', revision(v.revision), h('small', date(v.from))),
        [v.steady, v.startup, v.missing].join(' / '),
        v.steady ? v.stalls + ' / ' + unit(v.longestMs) : '缺样',
        unit(v.httpPeakP95), v.http ? [v.rejected, v.failed, v.disconnected, v.http].join(' / ') : '缺样', unit(v.openPeakP95),
        v.openFailed || v.opened ? v.openFailed + ' / ' + v.opened : '缺样'
      ])) : h('p', '尚无版本样本。'),
    h('p', '每行是一次部署，最新在前。分钟数按常规、启动、缺样列出。横向滑动查看全部指标。'),
    h('p', '对比只计常规分钟，耗时为各分钟 P95 的峰值。请求耗时不含长轮询，会话耗时只统计成功打开。'),
    versions.length ? archive(state, machine) : null);
}

function checks(list) {
  return list.length ? table(['探测时间', '结果', '耗时'], [...list].reverse().map(p =>
    [date(p.at), label[p.status], unit(p.elapsed)])) : h('p', '尚无探测记录。');
}
function expandable(key, ...content) {
  const node = h('details', ...content);
  node.dataset.key = key;
  return node;
}
function incident(event) {
  const rows = event.evidence;
  const runs = [...new Set([...event.runs, ...rows.flatMap(r => r.runs)])];
  const available = new Set(rows.map(r => Math.floor(r.at / 60000)));
  const gaps = event.checks.filter(p => !available.has(Math.floor(p.at / 60000)));
  return expandable(event.kind + event.at, h('summary', date(event.at) + ' · ' + reasons[event.reason] + (event.recovered ? ' · 已恢复' : ' · 持续中')),
    h('p', (event.kind === 'probe' ? '最近已知版本 ' : '') + revision(event.revision) + (event.ms ? ' · ' + unit(event.ms) : '') +
      (event.recovered ? ' · ' + date(event.recovered) + ' 恢复' : '')),
    event.build ? h('small', event.build) : null,
    event.holders != null ? h('p', '停顿期间记录到 ' + event.holders + ' 条生命周期占用线索') : null,
    h('p', '调用栈线索'), event.frames.length ? event.frames.map(frame => h('code', frame)) : h('small', '未捕获可用栈帧'),
    h('p', '同期流程运行 ID'), runs.length ? runs.map(id => h('code', id)) : h('small', '没有可用流程记录'),
    h('p', '异常及恢复前后各 5 分钟的可用样本'),
    gaps.length ? h('p', styled('warn', '未匹配到资源样本的探测时刻 · ' + gaps.map(p => at(p.at)).join('、'))) : null,
    rows.length ? table(['截止时间', '版本', '最长延迟', 'CPU', '常驻', '堆', 'GC', '任务', '4xx / 5xx / 断开 / 请求', '打开 P95'],
      rows.map(r => [date(r.at) + (r.startup ? ' 启动' : r.missed ? ' 缺样' : ''), revision(r.revision), unit(r.loopMaxMs),
        unit(r.cpuPct, '%'), unit(r.rssMB, ' MB'), unit(r.heapMB, ' MB'), unit(r.gcMs), r.jobs,
        r.requests ? [r.rejected, r.failed, r.disconnected, r.requests].join(' / ') : '缺样', unit(r.openMs)])) : h('small', '未收到资源样本'),
    checks(event.checks));
}

let generation = 0, showing;
const observer = h('select');
observer.setAttribute('aria-label', '选择探测机');
refresh.before(observer);
function machines() {
  const selected = observer.value;
  const all = coda.machines?.length ? coda.machines : [coda.machine];
  observer.replaceChildren(...all.map(m => {
    const choice = h('option', m.name || m.id.slice(0, 8));
    choice.value = m.id;
    return choice;
  }));
  observer.hidden = all.length === 1;
  if (all.some(m => m.id === selected)) observer.value = selected;
}
async function load(automatic = false) {
  const request = ++generation;
  refresh.disabled = true;
  const machine = coda.machines?.find(m => m.id === observer.value) ?? coda.machine;
  const options = { machine: machine.id };
  try {
    const [record] = await coda.list(WATCH, { scope: 'local' }, options);
    if (request !== generation) return;
    if (!record) {
      showing = undefined;
      root.replaceChildren(h('section', h('h2', '巡检尚未启动'), h('p', '请在探测机设置被监控的机器，并在目标机的「机器诊断」中授权。')));
      return;
    }
    const state = await coda.query({ kind: WATCH, id: record.id }, 'report', {}, options);
    if (request !== generation) return;
    const name = state.targetName || state.target.slice(0, 8);
    const same = showing === state.target;
    if (!same) selectedMinute = undefined;
    const expanded = new Set(same ? [...root.querySelectorAll('details[open]')].map(n => n.dataset.key) : []);
    const compare = comparison(state, machine.id);
    // Reading history is on demand. Keep the selected snapshot across ticks until a refresh or deployment.
    const archiveView = root.querySelector('.archive');
    if (automatic && same && archiveView && root.dataset.deployment === String(state.versions[0]?.from)) {
      archiveView.periods = state.versions;
      compare.querySelector('.archive')?.replaceWith(archiveView);
    }
    showing = state.target;
    root.dataset.deployment = state.versions[0]?.from;
    root.replaceChildren(status(state, machine.name || machine.id.slice(0, 8), name),
      trend(state), expandable('probes', h('summary', '最近的独立探测'), checks(state.probes)), compare,
      h('section', h('h2', '异常现场'), state.incidents.length ? state.incidents.map(incident) : h('p', '暂无异常记录。')));
    for (const node of root.querySelectorAll('details')) node.open = expanded.has(node.dataset.key);
  } catch {
    if (request === generation) root.replaceChildren(h('section', h('h2', '无法读取探测机状态'), h('p', '请检查探测机连接、插件版本和读取权限。')));
  } finally { if (request === generation) refresh.disabled = false; }
}
function switchObserver() {
  showing = undefined;
  root.replaceChildren('正在切换探测机…');
  load();
}
coda.on('context', () => { machines(); switchObserver(); });
observer.onchange = switchObserver;
refresh.onclick = () => load();
const update = () => { if (!document.hidden && !refresh.disabled) load(true); };
document.addEventListener('visibilitychange', update);
setInterval(update, 60000);
machines();
load();
