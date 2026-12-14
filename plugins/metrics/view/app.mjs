// 观测存储管理页（插件设置浮窗）：只经公开协议 metrics/series@1 读写持有机上的本地时序库——
// coda.list 找到持有机上的存储记录，coda.query 读 storage / describe 与预演 preview-retention，coda.call 管理 apply-retention / purge-source；没有私有桥。
// 所有外来文字（来源名、错误）一律走 textContent / DOM API，不拼 HTML。
import { PURGE_OPTIONS, beforeAt, bytes, count, hoursText, message, percent, range, signed, sourcePoints, span, when } from './format.mjs';

const coda = window.coda;
const root = document.getElementById('root');
const SERIES = 'metrics/series@1';
const DESCRIBE_PAGE = 500;
const TIERS = [
  { key: 'raw', field: 'rawRetentionHours', label: '原始点保留（小时）', name: '原始点', unit: '小时' },
  { key: 'm1', field: 'm1RetentionHours', label: '1 分钟桶保留（小时）', name: '1 分钟桶', unit: '小时' },
  { key: 'm15', field: 'm15RetentionDays', label: '15 分钟桶保留（天）', name: '15 分钟桶', unit: '天' },
];
const FIELDS = TIERS.map(tier => tier.field);

const h = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value); else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
  return node;
};

const fresh = () => ({
  phase: 'loading', error: null, refreshing: false, recordMachineName: null, machine: null, target: null, storage: null, readAt: null, saved: null, unread: false,
  expanded: new Map(), draft: null, draftVersion: 0, edits: 0, dirty: false, preview: null, retentionOut: null, retentionError: null,
  confirm: null, purged: new Map(), purgeErrors: new Map(), busy: null,
});
let state = fresh();
let retentionNode = null;
let generation = 0;

// 每个异步操作发起时就锁定当时的 state（切换持有机会换一个新的）：返回时 s !== state 说明已切机，旧机的回包一律丢弃。
const read = (s, operation, input = {}) => coda.query(s.target, operation, input, { machine: s.machine.id });
const write = (s, operation, input) => coda.call(s.target, operation, input, { machine: s.machine.id });
// 写操作失败只有持有机明确回了 effects: 'none'（什么也没改）才算拒绝；超时、断线等别的都是结果不明，可能已经改了。
const refused = error => error?.effects === 'none';
const savedDraft = retention => Object.fromEntries(FIELDS.map(field => [field, String(retention[field])]));
const machineName = () => state.recordMachineName ?? state.machine.name ?? state.machine.id;
const listed = sourceId => state.storage.sources.some(s => s.sourceId === sourceId);

async function load() {
  const run = ++generation;
  const machine = coda.machine;
  if (state.machine?.id !== machine?.id) state = fresh();
  state.machine = machine;
  state.refreshing = true;
  render();
  try {
    const records = await coda.list(SERIES, { scope: 'local' }, { machine: machine.id });
    if (run !== generation) return;
    const record = records.find(r => r?.id !== undefined);
    if (!record) throw new Error('这台机器上还没有观测存储记录，插件可能尚未启动');
    state.target = { kind: SERIES, id: record.id };
    state.recordMachineName = record.spec?.machineName;
    const storage = await read(state, 'storage');
    if (run !== generation) return;
    state.storage = storage;
    // saved 是持有机上已存的保留期：读到 storage 或应用成功的回执都更新它；unread 标明窗口与占用还是应用前读到的。
    state.saved = storage.retention; state.unread = false;
    state.readAt = Date.now();
    state.error = null;
    state.phase = 'ready';
    // 没改过的草稿跟着持有机的已存值走；值变了就作废手里的预览，确认的永远是输入框里看到的那组值。
    if (!state.dirty) {
      const draft = savedDraft(state.saved);
      if (state.draft && FIELDS.some(field => draft[field] !== state.draft[field])) { state.draftVersion++; state.preview = null; }
      state.draft = draft;
    }
    for (const sourceId of [...state.expanded.keys()]) if (!storage.sources.some(s => s.sourceId === sourceId)) state.expanded.delete(sourceId);
    // 还没发出的清理确认，所选来源在这次有效重读里已经撤下：安全撤销，其余来源的清理入口随之恢复。发出过的（在途、拒绝或结果不明）留着，移到列表外显示。
    const { confirm } = state;
    if (confirm && !confirm.sent && !listed(confirm.sourceId)) state.confirm = null;
    state.refreshing = false;
    render();
    await Promise.all([...state.expanded.keys()].map(sourceId => loadSeries(sourceId)));
  } catch (error) {
    if (run !== generation) return;
    state.error = message(error);
    state.phase = state.storage ? 'ready' : 'error';
    state.refreshing = false; render();
    return false;
  }
  if (run !== generation) return;
  state.refreshing = false; render();
  return true;
}

// 一次一页；还有下一页（cursor）时由「加载更多」按钮接着按游标拉，不静默截断。
async function loadSeries(sourceId, entry = { series: [], cursor: null, error: null }) {
  const s = state, current = () => s === state && s.expanded.get(sourceId) === entry;
  s.expanded.set(sourceId, entry);
  entry.state = 'loading'; entry.error = null;
  render();
  try {
    const result = await read(s, 'describe', { sourceId, limit: DESCRIBE_PAGE, ...(entry.cursor ? { cursor: entry.cursor } : {}) });
    if (!current()) return;
    entry.series.push(...result.series);
    entry.cursor = result.nextCursor;
    entry.state = 'ready';
  } catch (error) {
    if (!current()) return;
    Object.assign(entry, { state: 'error', error: message(error) });
  }
  render();
}

const toggle = sourceId => {
  if (state.expanded.has(sourceId)) { state.expanded.delete(sourceId); render(); } else loadSeries(sourceId);
};

// ——— 保留期：先预览、再确认 ———
const draftInput = () => {
  const input = {};
  for (const field of FIELDS) {
    const value = Number(state.draft[field]);
    if (!Number.isInteger(value) || value < 1) throw new Error('保留期须填正整数');
    input[field] = value;
  }
  return input;
};
// 成功与失败的回包一样核对：还是这台机器（s === state）、草稿还是发出时那一代（没编辑、没取消）才落到页面上，否则丢弃，旧错误不会重现。
async function previewRetention() {
  if (state.busy) return;
  const s = state, version = s.draftVersion, current = () => s === state && version === s.draftVersion;
  s.retentionError = null; s.retentionOut = null;
  try {
    const input = draftInput();
    s.busy = 'preview'; render();
    const result = await read(s, 'preview-retention', input);
    if (current()) s.preview = { input, version, result };
  } catch (error) {
    if (current()) { s.retentionError = message(error); s.preview = null; }
  }
  if (s !== state) return;
  s.busy = null; render();
}
// 确认应用时原样带上预览发的 previewToken：服务端按预览那一刻截断；令牌失效或与策略不符（preview_required）时作废这份预览，提示重新预览。
async function applyRetention() {
  const s = state;
  if (s.busy || !s.preview || s.preview.version !== s.draftVersion) return;
  const { input, result: { previewToken } } = s.preview, edits = s.edits;
  s.busy = 'apply'; s.retentionError = null; render();
  try {
    const result = await write(s, 'apply-retention', { ...input, previewToken });
    if (s !== state) return;
    s.retentionOut = result;
    s.preview = null;
    // 明确成功就以回执为已存值，后面的重读失败或还在途也不退回旧策略。只有用户在应用期间亲手改过（edits 变了）的输入留着、不算已保存；
    // 刷新带来的输入更新会换 draftVersion 却不算编辑，照样跟回执同步。
    s.saved = result.retention; s.unread = true;
    if (edits === s.edits) { s.dirty = false; s.draft = savedDraft(s.saved); }
  } catch (error) {
    if (s !== state) return;
    // 明确拒绝：什么也没改，草稿留着、原因写在原处；令牌失效（preview_required）另要重新预览。
    // 结果不明：可能已生效，作废这份预览（不拿同一枚令牌盲目重发），请人先核对持有机上的保留期与可查窗口。
    if (!refused(error)) {
      s.retentionError = { unknown: message(error) };
      s.preview = null;
    } else if (error.code === 'preview_required') {
      s.retentionError = `预览已失效，请重新点「预览影响」后再确认（${message(error)}）`;
      s.preview = null;
    } else s.retentionError = `没有应用：${message(error)}。草稿已保留，可修改后重新预览。`;
  }
  s.busy = null;
  await load();
}
// 草稿一动，版本就变：之前发出的预览回来时对不上版本即丢弃，已有的预览立刻作废。
const editDraft = (field, value) => {
  state.draft[field] = value; state.dirty = true; state.draftVersion++; state.edits++;
  state.preview = null; state.retentionOut = null; state.retentionError = null;
  drawRetentionOut();
};
// 取消：草稿还原成这台持有机上已存的保留期，丢掉预览（连同它的令牌）、结果与错误；版本照样变，在飞的预览回来也作废。应用在途时不收。
const cancelRetention = () => {
  if (state.busy === 'apply') return;
  Object.assign(state, { draft: savedDraft(state.saved), dirty: false, preview: null, retentionOut: null, retentionError: null });
  state.draftVersion++;
  render();
};

// ——— 按来源清理：持有机、来源与截止时刻在选定的一刻固定下来，确认后的重发是同一个请求 ———
// 确认开着时不能再选范围（要换范围先取消）：重试只会按原来的截止时刻发，绝不因为重新点选而往后挪、多删。
// 结果不明记在这份确认上（confirm.unknown）：之后的明确拒绝只说明那一次没执行，成功的回执也只统计那一次，所以刷新、来源进出与连续重试都不抹掉它，只有取消（换一份新确认）才结束。
// 已离开页面的旧范围按钮（比如来源撤下前画的，哪怕同一 sourceId 后来又恢复）不再生效；确认与取消都绑定画出它们的那一份确认，旧按钮动不了另一笔清理。
const choosePurge = (source, option, button) => {
  if (state.busy || state.confirm || !button.isConnected) return;
  state.confirm = { machine: machineName(), sourceId: source.sourceId, sourceName: source.sourceName, option, beforeAt: beforeAt(option, Date.now()) };
  state.purgeErrors.delete(source.sourceId); render();
};
const cancelPurge = confirm => {
  if (state.busy || state.confirm !== confirm) return;
  state.purgeErrors.delete(confirm.sourceId); state.confirm = null; render();
};
async function purge(confirm) {
  const s = state;
  if (s.busy || s.confirm !== confirm) return;
  confirm.sent = true;
  s.busy = 'purge'; s.purgeErrors.delete(confirm.sourceId); render();
  let report = null;
  try {
    const result = await write(s, 'purge-source', { sourceId: confirm.sourceId, beforeAt: confirm.beforeAt });
    if (s !== state) return;
    s.confirm = null;
    report = { result, after: null, confirm };
    s.purged.set(confirm.sourceId, report);
  } catch (error) {
    if (s !== state) return;
    const failed = { refused: refused(error), text: message(error) || '未提供错误详情' };
    s.purgeErrors.set(confirm.sourceId, failed);
    if (!failed.refused) confirm.unknown = failed;
  }
  s.busy = null;
  // 只有本次清理成功、重读 storage() 也成功、且这份报告仍在显示，才拿最新快照当「清理后」；本次失败的刷新不碰上一次成功的报告；失败时用 purge-source 自己返回的 after，刷新失败的提示由 load 留着。
  const reread = await load();
  if (reread && report && s === state && s.purged.get(confirm.sourceId) === report) { report.after = s.storage; render(); }
}

// ——— 画面 ———
// 结果不明只记录写入错误，核对提示随 load 采纳的快照重画。
function storageCheckHint(subject) {
  if (state.refreshing) return '正在重新读取，当前显示的可能仍是旧快照。' + (subject ? `读取完成后请核对${subject}` : '请等待读取完成');
  if (state.error !== null) return '重新读取失败，当前显示的可能仍是旧快照。' + (subject ? `请点「刷新」后再核对${subject}` : '请点「刷新」或「核对」重试读取');
  return subject ? `请先核对${subject}（已重新读取）` : '这个来源已不在列表里，无法按它的点数核对；可点「核对」重新读取（只读，不会重发）';
}
const note = (kind, ...children) => h('p', { class: `note ${kind}`, role: kind === 'bad' ? 'alert' : null }, ...children);
const kv = (label, value, extra) => h('div', { class: 'kv' }, h('span', { class: 'secondary' }, label), h('span', { class: `strong ${extra ?? ''}` }, value));
const copy = text => navigator.clipboard?.writeText(text).catch(() => {});
const lastWrite = storage => storage.sources.reduce((latest, s) => Math.max(latest, s.lastWriteAt ?? 0), 0);

function header() {
  const { storage } = state;
  const name = machineName();
  const last = storage ? lastWrite(storage) : 0;
  return h('header', { class: 'head' },
    h('div', { class: 'head-top' },
      h('div', { class: 'head-title' }, h('h1', {}, '观测存储'), h('p', { class: 'where' }, `历史存于 ${name}`)),
      h('button', { class: 'btn', disabled: state.refreshing || state.busy ? true : null, onclick: () => load() }, state.refreshing ? '读取中…' : '刷新')),
    storage ? h('div', { class: 'path' },
      h('code', { class: 'mono selectable path-text' }, storage.path),
      h('button', { class: 'btn small', onclick: () => copy(storage.path) }, '复制路径')) : null,
    storage ? h('p', { class: 'secondary meta' }, `最后写入：${last ? when(last) : '尚无写入'}${state.readAt ? ` · 读取于 ${when(state.readAt)}` : ''}`) : null);
}

function overview() {
  const { storage } = state, { budget } = storage;
  const budgeted = storage.dbBytes + storage.walBytes, pct = percent(budgeted, budget.maxBytes);
  return h('section', { class: 'card' },
    h('h2', {}, '磁盘占用与预算'),
    budget.overBudget ? note('bad', `已超出容量预算（${bytes(budget.maxBytes)}）：已无更早的历史可删，新写入暂停。可调低保留期或清理来源释放空间。`) : null,
    budget.lastError ? note('bad', `最近的存储错误：${budget.lastError}`) : null,
    h('div', { class: 'total' }, h('span', { class: 'big' }, bytes(storage.totalBytes)), h('span', { class: 'secondary' }, '三个文件合计（主库 + WAL + SHM）')),
    h('p', { class: 'budget' }, `容量预算 ${pct}%：主库 + WAL ${bytes(budgeted)} / ${bytes(budget.maxBytes)}（SHM 不计入预算）`),
    h('progress', { class: budget.overBudget ? 'bar over' : 'bar', max: '100', value: String(pct), 'aria-label': '容量预算占用' }),
    h('div', { class: 'kvs' },
      kv('主库', bytes(storage.dbBytes)), kv('WAL', bytes(storage.walBytes)), kv('SHM', bytes(storage.shmBytes)),
      kv('已用页', bytes(storage.usedBytes)), kv('可复用空闲', bytes(storage.reclaimableBytes)),
      kv('序列数', `${count(budget.seriesCount)} / ${count(budget.maxSeries)}`)),
    h('p', { class: 'secondary hint' }, '可复用空闲是 SQLite 已释放、会被新数据复用的页，不一定立刻缩小文件。'));
}

function sources() {
  const { storage, confirm, purged } = state;
  return h('section', {},
    h('h2', {}, '采集源', h('span', { class: 'count' }, String(storage.sources.length))),
    confirm && !listed(confirm.sourceId) ? h('div', { class: 'card source' }, purgePanel(confirm, true)) : null,
    [...purged.values()].map(report => {
      const { machine, sourceName, sourceId, beforeAt } = report.confirm;
      return listed(sourceId) ? null : h('div', { class: 'card source' },
        h('p', { class: 'strong' }, `${machine} 上「${sourceName}」（${sourceId}）· 请求截止 ${when(beforeAt)}`),
        purgeReport(report));
    }),
    storage.sources.length
      ? h('ul', { class: 'cards' }, storage.sources.map(sourceCard))
      : h('p', { class: 'empty' }, '尚无采集源。采集插件发布 metrics/source@1 记录后，这里会列出它们。'));
}

function sourceCard(source) {
  const open = state.expanded.get(source.sourceId);
  const confirm = state.confirm?.sourceId === source.sourceId ? state.confirm : null;
  const purged = state.purged.get(source.sourceId);
  const empty = sourcePoints(source) === 0;
  return h('li', { class: 'card source' },
    h('div', { class: 'line' }, h('span', { class: 'strong truncate' }, source.sourceName), h('span', { class: 'spacer' }),
      empty ? h('span', { class: 'tag' }, '尚无样本') : null),
    h('div', { class: 'mono selectable secondary wrap' }, source.objectId),
    h('div', { class: 'chips' },
      h('span', { class: 'tag' }, `${count(source.seriesCount)} 条序列`),
      h('span', { class: 'tag' }, `原始 ${count(source.rawPoints)}`), h('span', { class: 'tag' }, `1 分钟 ${count(source.m1Buckets)}`), h('span', { class: 'tag' }, `15 分钟 ${count(source.m15Buckets)}`),
      h('span', { class: 'tag' }, `估算 ${bytes(source.estimatedBytes)}`)),
    h('div', { class: 'kvs one' },
      kv('可查区间', range(source.earliestAt, source.latestAt)),
      kv('最后写入', source.lastWriteAt ? when(source.lastWriteAt) : '尚无写入')),
    source.lastError ? note('bad', `来源错误：${source.lastError}`) : null,
    h('div', { class: 'actions' },
      h('button', { class: 'btn small', onclick: () => toggle(source.sourceId) }, open ? '收起序列' : '展开序列'),
      PURGE_OPTIONS.map(option => h('button', { class: 'btn small danger', disabled: state.busy || state.confirm ? true : null, onclick: event => choosePurge(source, option, event.currentTarget) }, option.label))),
    open ? seriesList(source.sourceId, open) : null,
    confirm ? purgePanel(confirm, false) : null,
    purged ? purgeReport(purged) : null);
}

// 清理确认与它的结果。orphan：来源已不在列表里（发出过的清理才会这样留着），在列表外写明原机、来源与固定截止，给出核对（只读重读）与取消。
function purgePanel(confirm, orphan) {
  const failed = state.purgeErrors.get(confirm.sourceId);
  const check = storageCheckHint(orphan ? null : '上面这个来源的点数与可查区间');
  return [
    orphan ? note('warn', `来源「${confirm.sourceName}」（${confirm.sourceId}）已不在 ${confirm.machine} 的来源列表里；这不代表清理成功，也不代表被拒绝。`) : null,
    h('div', { class: 'confirm' },
      h('p', {}, confirm.option.id === 'all'
        ? `将清除 ${confirm.machine} 上「${confirm.sourceName}」截止 ${when(confirm.beforeAt)} 之前的全部历史。`
        : `将清除 ${confirm.machine} 上「${confirm.sourceName}」${when(confirm.beforeAt)} 之前的历史。`),
      h('p', { class: 'secondary' }, '截止时刻已固定，失败后重试不会多删；跨截止的整桶会保留，清除不可恢复。要换范围请先取消。'),
      h('div', { class: 'actions' },
        h('button', { class: 'btn small', disabled: state.busy ? true : null, onclick: () => cancelPurge(confirm) }, '取消'),
        orphan ? h('button', { class: 'btn small', disabled: state.busy || state.refreshing ? true : null, onclick: () => load() }, '核对') : null,
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn small danger-solid', disabled: state.busy ? true : null, onclick: () => purge(confirm) }, state.busy === 'purge' ? '清理中…' : '确认清理'))),
    !failed && confirm.unknown ? note('warn', `此前一次清理结果不明（${confirm.unknown.text}），可能已清掉一部分或全部，本次结果出来前仍无法确认。`) : null,
    failed ? note('bad', failed.refused && confirm.unknown
      ? `没有清理：${failed.text}。这只说明本次请求被拒绝、没有执行；此前一次清理结果不明（${confirm.unknown.text}），可能已清掉一部分或全部。${check}。要重试仍按同一截止时刻 ${when(confirm.beforeAt)} 发送，不会多删；点「取消」只是结束等待，不撤销可能已发生的清理。`
      : failed.refused
      ? `没有清理：${failed.text}。截止时刻仍是 ${when(confirm.beforeAt)}，可点「确认清理」重试，或取消。`
      : `清理结果不明（${failed.text}）：可能已清掉一部分或全部。${check}。要重试仍按同一截止时刻 ${when(confirm.beforeAt)} 发送，不会多删。${orphan ? '点「取消」只是结束等待，不撤销可能已发生的清理。' : ''}`) : null];
}

// unknown：这份确认此前有过结果不明的尝试；回执的计数只统计本次，那次可能删掉的量无法确认，分开写明。
// 可复用空闲与文件体积是整库快照：after 是随后成功刷新读到的（可能含其他变化），没有时取回执自己的 after，说明与实际取值一致。
function purgeReport({ result, after, confirm: { unknown } }) {
  const { deleted } = result, now = after ?? result.after;
  return h('div', { class: 'report' },
    h('p', { class: 'strong' }, `${unknown ? '本次' : '已'}清理 ${count(result.deletedPoints)} 个点（原始 ${count(deleted.rawPoints)} · 1 分钟 ${count(deleted.m1Buckets)} · 15 分钟 ${count(deleted.m15Buckets)}）`),
    h('p', { class: 'secondary' }, `实际生效截止 ${when(result.effectiveBeforeAt)}；序列移除 ${count(deleted.series)}`),
    unknown ? note('warn', `上面的点数、分档与移除序列只统计本次重试${result.deletedPoints ? '' : '（本次为 0 不代表从未清理：可能此前那次已经清掉）'}；此前一次清理结果不明（${unknown.text}），它可能已清掉一部分或全部，删除量无法确认，未计入。`
      + `下面的可复用空闲与文件体积是整库数据，${after ? '比较的是本次操作前与随后刷新时的整库快照，可能包含其他变化。' : '取自本次回执里本次操作前后的整库快照。'}`) : null,
    h('p', { class: 'secondary' }, `可复用空闲：${signed(result.before.reclaimableBytes, now.reclaimableBytes)}`),
    h('p', { class: 'secondary' }, `文件体积：${signed(result.before.totalBytes, now.totalBytes)}`),
    syncNote(result));
}
const syncNote = result => (result.previewSynced === false
  ? note('warn', `历史改动已生效，但预览与发现记录尚未刷新${result.previewError ? `（${result.previewError}）` : ''}；目录预览将在后续每分钟维护中自动重试。`)
  : result.previewSynced === true ? h('p', { class: 'secondary' }, '预览与发现记录已同步。') : null);

function seriesList(sourceId, entry) {
  const list = entry.series.length
    ? h('ul', { class: 'series' }, entry.series.map(s => h('li', {},
      h('div', { class: 'line' }, h('span', { class: 'strong truncate' }, s.name), h('span', { class: 'spacer' }), h('span', { class: 'tag' }, s.kind), s.unit ? h('span', { class: 'tag' }, s.unit) : null),
      h('div', { class: 'secondary small-text' }, `可查窗口 ${range(s.earliestAt, s.latestAt)} · 精度 ${s.resolutions.length ? s.resolutions.join(' / ') : '无'}`))))
    : null;
  return h('div', {},
    list,
    entry.state === 'loading' ? h('p', { class: 'secondary pad' }, '正在读取序列目录…') : null,
    entry.state === 'error' ? note('bad', `读取序列目录失败：${entry.error}`) : null,
    entry.state === 'ready' && !entry.series.length ? h('p', { class: 'empty pad' }, '这个来源还没有序列。') : null,
    entry.cursor && entry.state !== 'loading' ? h('button', { class: 'btn small', onclick: () => loadSeries(sourceId, entry) }, entry.state === 'error' ? '重试加载更多' : '加载更多') : null);
}

function retention() {
  retentionNode = h('div', { class: 'retention-out' });
  const { storage, draft, saved, unread } = state;
  return h('section', { class: 'card' },
    h('h2', {}, '保留期'),
    h('p', { class: 'secondary hint' }, '先点「预览影响」看会删多少（预览不改任何数据），再「确认应用」；确认后保留期会持久保存，重启仍生效。「取消」还原成这台机器上已存的保留期。'),
    unread ? note('warn', '各档「当前」已按应用回执更新；实际可查窗口与上方占用仍是应用前读到的，尚未刷新。') : null,
    h('div', { class: 'tiers' }, TIERS.map(tier => {
      const win = storage.windows[tier.key];
      const input = h('input', { class: 'field', type: 'number', inputmode: 'numeric', min: '1', 'aria-label': tier.label, oninput: event => editDraft(tier.field, event.target.value) });
      input.value = draft[tier.field];
      return h('div', { class: 'tier' },
        h('div', { class: 'line' }, h('span', { class: 'strong' }, tier.name), h('span', { class: 'spacer' }), input, h('span', { class: 'secondary' }, tier.unit)),
        h('div', { class: 'secondary small-text' }, `当前 ${tier.key === 'm15' ? `${saved[tier.field]} 天` : hoursText(saved[tier.field])} · 实际可查 ${range(win.earliestAt, win.latestAt)}（保留期 ${span(win.retentionMs)}${unread ? '；应用前读取，尚未刷新' : ''}）`));
    })),
    retentionNode);
}

function drawRetentionOut() {
  const out = retentionNode;
  const { preview, retentionOut, retentionError, busy, dirty } = state;
  const applied = retentionOut, items = [];
  items.push(h('div', { class: 'actions' },
    h('button', { class: 'btn small', disabled: busy ? true : null, onclick: previewRetention }, busy === 'preview' ? '预览中…' : '预览影响')));
  if (retentionError) items.push(note('bad', typeof retentionError === 'string' ? retentionError
    : `应用结果不明（${retentionError.unknown}）：可能已生效，也可能没有。${storageCheckHint('上方各档的「当前」保留期与实际可查窗口')}，再决定是否重新预览。页面不会自动重发。`));
  if (preview) items.push(previewBox(preview.result));
  if (applied) items.push(appliedBox(applied));
  items.push(h('div', { class: 'actions' },
    h('button', { class: 'btn small', disabled: busy === 'apply' || !(busy === 'preview' || dirty || preview || applied || retentionError) ? true : null, onclick: cancelRetention }, '取消'),
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn small primary', disabled: busy || !preview ? true : null, onclick: applyRetention }, busy === 'apply' ? '应用中…' : '确认应用')));
  out.replaceChildren(...items);
}
function previewBox({ affected, cutoffs, earliestKeptAt, sources: affectedSources }) {
  const total = affected.rawPoints + affected.m1Buckets + affected.m15Buckets;
  return h('div', { class: 'report' },
    h('p', { class: 'strong' }, total ? `预计删除 ${count(total)} 行（原始 ${count(affected.rawPoints)} · 1 分钟 ${count(affected.m1Buckets)} · 15 分钟 ${count(affected.m15Buckets)}）` : '按这组保留期不会删除任何数据'),
    h('p', { class: 'secondary' }, `截断时刻：原始 ${when(cutoffs.raw)} · 1 分钟 ${when(cutoffs.m1)} · 15 分钟 ${when(cutoffs.m15)}`),
    h('p', { class: 'secondary' }, `清理后最早保留：${earliestKeptAt === null ? '无留存数据' : when(earliestKeptAt)}`),
    affectedSources.filter(s => sourcePoints(s) > 0).map(s => h('p', { class: 'secondary small-text' }, `${s.sourceName}：${count(s.rawPoints)} / ${count(s.m1Buckets)} / ${count(s.m15Buckets)}`)));
}
function appliedBox(result) {
  const { deleted } = result;
  return h('div', { class: 'report' },
    h('p', { class: 'strong' }, `已应用，实际删除 ${count(deleted.rawPoints + deleted.m1Buckets + deleted.m15Buckets)} 行（原始 ${count(deleted.rawPoints)} · 1 分钟 ${count(deleted.m1Buckets)} · 15 分钟 ${count(deleted.m15Buckets)}）`),
    h('p', { class: 'secondary' }, `可复用空闲：${signed(result.before.reclaimableBytes, result.after.reclaimableBytes)} · 文件体积：${signed(result.before.totalBytes, result.after.totalBytes)}`),
    syncNote(result));
}

function render() {
  const body = [header()];
  if (state.phase === 'loading') body.push(h('p', { class: 'empty' }, '正在读取观测存储…'));
  else if (state.phase === 'error') body.push(note('bad', `读不到观测存储：${state.error}`), h('p', {}, h('button', { class: 'btn', onclick: () => load() }, '重试')));
  else {
    if (state.error) body.push(note('bad', `刷新失败：${state.error}（下面是上一次读到的内容）`));
    body.push(overview(), sources(), retention());
  }
  root.replaceChildren(h('div', { class: 'page' }, ...body));
  if (state.phase === 'ready') drawRetentionOut();
}

coda.on('context', () => load());
load();
