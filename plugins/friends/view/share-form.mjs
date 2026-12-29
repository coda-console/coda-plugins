// 统一填单：授予会话只读、借出 Agent、授予远程执行、分享模型（指定好友），改范围、改展示名都走这一张表单；发红包另见 packet-form.mjs，共用这里的写管线与资源选择器。
// - 写管线（createWrites）：每次提交先生成唯一 requestId、锁定原路径（发往哪台、哪个操作）与正本持有机，按 resource-model 的恢复状态机推进：
//   结果不明的写只在保留窗口内按原路径、原 requestId 自动重写，超窗（含重写到正本时答 request_expired）不再写、只读查回；查回命中转终态，正本明确查无转「结果无法确认」并停止重发，
//   传输或离线错误保持「结果待确认」。随时可以点「查回」凭原 requestId 只读查一次。
// - 资源选择器（createPicker）：关键词实时搜索、按持有机 ID 分组（同名的持有机带 ID 短尾号），同名的条目带上可辨认的信息，不能选的在条目里写明原因；搜索框不随列表重画重建。
// - 表单：上面是授予对象（预填、可核对、可改）、资源与资源专属配置，底部固定一条确认摘要（对象、资源、持有机、实际权限与提交按钮）。
//   输入框只在结构变化（换对象、换资源、换范围）时重建，打字只更新摘要与校验。
import { selectGatewayChannel } from '../lib/view-members.mjs';
import { fill, h, keepFocus } from './dom.mjs';
import { createDirEditor, dirProblems, problemOf, scopeSummary } from './directory-form.mjs';
import { fillConfirm } from './form-shell.mjs';
import { REQUEST_LABELS, canAutoRetryWrite, lookupRequestOf, nextRecoveryStep, reconcilePendingRequest, startPendingRequest } from './resource-model.mjs';
import * as models from './model-adapter.mjs';
import * as sessions from './session-adapter.mjs';

const RECOVER_MS = 3000;
export const TYPE_TEXT = { session: '会话', agent: 'Agent', exec: '远程执行机器', model: '模型' };
// 统一表单的选择器列的资源类型，也是筛选项的顺序。
const PICK_TYPES = ['session', 'agent', 'exec', 'model'];
const MACHINE_KIND = 'remote-exec/machine@1';
const LABEL_MAX = 120;
// 选择器每个持有机分组先画的条数，也是「显示更多」每次多画的条数：一台上可以有上万个会话，一次全画会卡住页面。
const PICK_PAGE = 50;
// 仅限目录要先到目标机探测（持有方最长等 30 秒），页面多等一会儿再算没有回应。
const PROBE_WAIT_MS = 45_000;

// 页面在 sandbox iframe（coda-view://）里，iOS WKWebView 下不算安全上下文，crypto.randomUUID 是 undefined；
// 用不受此限的 getRandomValues 拼一个 RFC 4122 v4 UUID（小写 8-4-4-4-12）。
export function uuidV4() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---- 写管线 ----

/**
 * `ask(member, type, input, late, wait)` 是页面发给那台模块的消息；`onChange(entry)` 在每笔写的状态变化后调。
 * 一笔写（entry）：`pending` 是 resource-model 的恢复状态（state：pending / unconfirmed / done / failed），`busy` 是此刻有请求在途，`error` 是最近一次的错误。
 */
// 传输层的失败（发不出去、离线、连不上）：没有正本机的业务答复。
const TRANSPORT = new Set(['peer_offline', 'unavailable', 'service_unavailable']);
const isTransport = error => !error.code || TRANSPORT.has(error.code);

export function createWrites({ ask, members, onChange, now = () => Date.now() }) {
  const entries = new Map();
  let timer = null;
  const memberOf = id => members.find(m => m.id === id);
  const defaultLook = pending => { const q = lookupRequestOf(pending); return ask(memberOf(q.member), q.operation, q.input); };
  function schedule() {
    if (timer || ![...entries.values()].some(entry => entry.pending.state === 'pending')) return;
    timer = setTimeout(tick, RECOVER_MS);
    timer?.unref?.();
  }
  // 一轮：每笔还待确认的，窗口内按原路径原 requestId 重写，超窗只读查回；做完这一轮才排下一轮。
  async function tick() {
    for (const entry of [...entries.values()]) {
      if (entry.busy || entry.pending.state !== 'pending') continue;
      const step = nextRecoveryStep(entry.pending, now());
      if (step === 'retry-write' && canAutoRetryWrite(entry.pending, entry.path, now())) await attempt(entry, 'write');
      else if (step === 'lookup') await attempt(entry, 'lookup');
    }
    timer = null;
    schedule();
  }
  async function attempt(entry, kind) {
    entry.busy = true;
    onChange(entry);
    let event;
    try { event = kind === 'write' ? { kind, value: await entry.send(entry.pending.input) } : { kind, result: await entry.look(entry.pending) }; }
    catch (error) { event = { kind, error }; }
    entry.busy = false;
    entry.error = event.error ?? null;
    // 曾经发出、结果不明的写：重试时在发往正本机之前就失败（本页重检通道拒绝、发不出去）、离线、连不上，都不说明首发没写成，
    // 仍待确认（保留原 requestId，可查回）；只有正本机亲自答的业务错误才终结为失败。
    if (entry.uncertain && event.error?.refused && (!event.error.remote || isTransport(event.error))) event = { kind, error: { message: event.error.message, refused: false } };
    entry.pending = reconcilePendingRequest(entry.pending, event);
    // 实际写入端没声明按 requestId 幂等恢复（旧版成员）：重发会多出一份、恢复已撤的或盖掉别处的新改动，首发结果不明就停在「结果无法确认」，不自动重发。
    if (kind === 'write' && entry.pending.state === 'pending') {
      if (entry.autoRetry) entry.uncertain = true; else entry.pending = { ...entry.pending, state: 'unconfirmed', unrecoverable: true };
    }
    if (entry.pending.state === 'done' || entry.pending.state === 'failed') entries.delete(entry.pending.requestId);
    onChange(entry);
    // 重写时正本答已超窗（request_expired，见 reconcilePendingRequest）：不再重写，立即凭原 requestId 只读查回，按查回结案。
    if (kind === 'write' && entry.pending.state === 'pending' && entry.pending.expired) return attempt(entry, 'lookup');
    schedule();
  }
  return {
    /**
     * 提交一笔写：`send(input)` 与 `look(pending)` 可省（默认发 `operation` 给 `member`、问它的 *.lookup）。给回这笔写（首次写有结果后）。
     * `autoRetry`：这次写的实际写入端明确声明过按 requestId 幂等恢复（同号重试只生效一次）才给 true，首发结果不明时才自动重发；
     * 默认不重发，结果不明就停在「结果无法确认」，留给人核对，默认的发送也不带 requestId（旧版入口会把它原样转给只收旧字段的持有机桥）。
     */
    async submit({ operation, member, input, type, friendKey, holderMachine, send, look, wait, meta = {}, autoRetry = false }) {
      const requestId = uuidV4();
      const pending = startPendingRequest({ requestId, operation, member: member.id, input, type, friendKey, holderMachine }, now());
      const deliver = autoRetry ? body => body : ({ requestId: _requestId, ...body }) => body;
      const entry = { pending, path: { member: member.id, operation, requestId, holderMachine: pending.holderMachine ?? null },
        send: send ?? (body => ask(member, operation, deliver(body), undefined, wait)), look: look ?? defaultLook, meta, busy: false, error: null, uncertain: false, autoRetry };
      entries.set(requestId, entry);
      await attempt(entry, 'write');
      return entry;
    },
    /** 凭原 requestId 只读查回一次（在途的不重复发）。 */
    lookup(requestId) { const entry = entries.get(requestId); if (entry && !entry.busy && entry.pending.state === 'pending') return attempt(entry, 'lookup'); },
    /** 结果无法确认的，用户看过后拿掉。 */
    dismiss(requestId) { const entry = entries.get(requestId); if (entry && entry.pending.state === 'unconfirmed') { entries.delete(requestId); onChange(entry); } },
    all: () => [...entries.values()],
  };
}

/** 一笔还没落到终态的写的说明：结果待确认（在途 / 自动重试或查回中）或结果无法确认。 */
export function writeNote(entry) {
  const { state } = entry.pending;
  if (state === 'unconfirmed' && entry.pending.unrecoverable) return `${REQUEST_LABELS.unconfirmed}：没有收到回应；接收这次写入的电脑是旧版好友插件，不能按请求号恢复，没有自动重发。`
    + `请先刷新列表核对${entry.pending.operation.endsWith('.grant') ? '是否已经授出' : '这次改动是否已经生效'}，再决定要不要重新提交`;
  if (state === 'unconfirmed') return `${REQUEST_LABELS.unconfirmed}：正本机上查不到这次请求，已停止自动重发；请核对后再决定要不要重新提交`;
  if (entry.busy) return '正在提交或查回…';
  return `${REQUEST_LABELS.pending}：没有收到回应${entry.error ? `（${entry.error.message}）` : ''}。在保留窗口内按原请求号自动重试，超出后只查回、不再重发`;
}

// ---- 资源选择器 ----

/**
 * 一个资源项：`{ key, type, id, name, sub, holder, holderName, holderHint, why, raw }`；`why` 是不能选的原因。按 `holder`（持有机 ID）分组、`holderName` 作组名，
 * 没有持有机 ID 的（红包的来源）按 `holderName` 分组；`holderHint`（可省）是条目上另外写明的持有机（同名持有机时带 ID 短尾号，见 holderLabel）。
 * `onPick(item)`；`types` 给了就出类型筛选（全部 / 会话 / Agent / 远程执行机器 / 模型）。`set` 的 `hints` 是按类型的空列表说明（筛到这一类却没有时显示）。
 * 每组先画 PICK_PAGE 条，组名后写的是总数，没画出的点「显示更多」接着画；搜索与类型筛选都对全部条目，换了搜索词或类型就从头画起，换数据、选中不收起已展开的。
 * `set` 的 `pending` 是还在读的类型：读到的照常列出、可选，没读完的写在列表最上面；筛到的类型还没读完时不说成没有。
 * `onSearch(text, confirmed)`（可省）在每次输入后先调：`confirmed` 是这次是整段粘贴或按了回车（逐字输入为 false）；答 true 表示它已按输入的内容处理
 * （如粘贴的引用选中了条目），不再重画列表。
 */
export function createPicker({ label, onPick, types = null, onEdit, onSearch }) {
  const search = h('input', { type: 'search', placeholder: '搜索名称或电脑', 'aria-label': `搜索${label}`, autocomplete: 'off', spellcheck: 'false',
    oninput: e => { onEdit?.(); if (!onSearch?.(search.value, e.inputType === 'insertFromPaste')) redraw(); },
    onkeydown: e => { if (e.key === 'Enter' && onSearch?.(search.value, true)) e.preventDefault(); } });
  const segs = types ? h('div', { class: 'segs', role: 'tablist', 'aria-label': '资源类型' }) : null;
  const list = h('div', { class: 'pick-groups', role: 'listbox', 'aria-label': label }), notes = h('div', {});
  let items = null, problem = null, hints = {}, pending = [], type = 'all', selected = null, frozen = false, failures = [], retry = null;
  // 展开过的分组各画到第几条（键是分组的键）。
  const limits = new Map();
  // 读不到的来源：哪类资源、哪台机器、原因，醒目写在列表上面，读到的照常可选；给了 retry 就带「重新读取」。
  function drawNotes() {
    fill(notes, failures.length ? h('div', { class: 'warn-box', role: 'alert' }, failures.map(one => h('p', {}, one)),
      retry ? h('div', { class: 'actions' }, h('button', { class: 'btn quiet small', type: 'button', disabled: frozen, onclick: () => retry() }, '重新读取')) : null) : null);
  }
  // 类型筛选的选项各带稳定标识：点了（或键盘触发）重画后，焦点回到重画出的同一个选项。
  function drawSegs() {
    if (!segs) return;
    keepFocus(() => fill(segs, ['all', ...types].map(one => h('button', { type: 'button', role: 'tab', class: type === one ? 'on' : '', 'aria-selected': String(type === one), disabled: frozen,
      'data-focus-id': `pick-type:${one}`, onclick: () => { onEdit?.(); type = one; drawSegs(); redraw(); } }, one === 'all' ? '全部' : TYPE_TEXT[one]))));
  }
  // 条目各带稳定标识（data-focus-id）：选中、换数据重画后，键盘焦点回到重画出的同一个条目。
  function drawList() { keepFocus(paintList); }
  // 筛出来的条目换了一批：各组从头画起。
  function redraw() { limits.clear(); drawList(); }
  function paintList() {
    if (problem) return fill(list, h('p', { class: 'error' }, problem));
    if (items === null) return fill(list, h('p', { class: 'empty' }, '正在读取…'));
    const q = search.value.trim().toLowerCase();
    const shown = items.filter(item => (type === 'all' || item.type === type) && (!q || `${item.name} ${item.sub ?? ''} ${item.holderName}`.toLowerCase().includes(q)));
    const waiting = pending.filter(one => type === 'all' || type === one), reading = waiting.length ? `正在读取${waiting.map(one => TYPE_TEXT[one]).join('、')}…` : null;
    if (!shown.length) return fill(list, h('p', { class: 'empty' }, reading ?? (!q && hints[type] ? hints[type] : items.length ? '没有符合的资源' : failures.length ? '读到的来源里没有可选的资源' : '没有可选的资源')));
    const groups = new Map();
    for (const item of shown) { const key = item.holder ?? item.holderName; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(item); }
    fill(list, reading ? h('p', { class: 'hint' }, reading) : null, [...groups].map(([key, group]) => {
      const limit = limits.get(key) ?? PICK_PAGE, rest = group.length - limit, open = item => !item.why;
      // 画完最后一批「显示更多」就没了：焦点落到这一批里第一条能选的，整批都不能选就回到前面最近一条能选的。
      const next = rest > 0 ? group.slice(limit, limit + PICK_PAGE).find(open) ?? group.slice(0, limit).findLast(open) : null;
      const counts = new Map();
      for (const item of group) counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
      return h('section', { class: 'pick-group' }, h('h5', { class: 'pick-head' }, group[0].holderName, h('span', { class: 'count' }, String(group.length))),
        h('ul', { class: 'glist' }, group.slice(0, limit).map(item => h('li', {}, h('button', { class: 'pick', type: 'button', role: 'option', 'aria-selected': String(selected === item.key), 'data-focus-id': `pick:${item.key}`,
          disabled: frozen || Boolean(item.why), onclick: () => { if (!item.why && !frozen) onPick(item); } },
          h('span', { class: 'g-info' }, h('span', { class: 'g-name truncate' }, counts.get(item.name) > 1 ? `${item.name} · ${item.tag ?? item.id.slice(0, 8)}` : item.name),
            item.sub ? h('span', { class: 'g-sub truncate' }, item.sub) : null,
            // 同名持有机的短尾号单独一行、不截断（不跟着说明行在窄屏被省略号裁掉）。
            item.holderHint ? h('span', { class: 'g-sub holder' }, item.holderHint) : null),
          types ? h('span', { class: 'tag' }, TYPE_TEXT[item.type]) : null,
          item.why ? h('span', { class: 'why' }, item.why) : null)))),
        rest > 0 ? h('button', { class: 'btn quiet small', type: 'button', disabled: frozen, 'data-focus-id': `pick-more:${key}`, 'data-focus-return': next && `pick:${next.key}`,
          onclick: () => { limits.set(key, limit + PICK_PAGE); drawList(); } }, `显示更多（还有 ${rest} 条）`) : null);
    }));
  }
  drawSegs();
  drawList();
  return {
    node: h('div', { class: 'picker' }, search, segs, notes, list),
    set(next, why = null, notes = {}, unread = []) { items = next; problem = why; hints = notes; pending = unread; drawList(); },
    setType(next) { type = next; drawSegs(); redraw(); },
    select(key) { selected = key; drawList(); },
    /** 清空搜索词。 */
    clear() { search.value = ''; redraw(); },
    /** 读不到的来源（每条一句，含类型与机器）与重新读取。 */
    setFailures(next, onRetry = null) { failures = next; retry = onRetry; drawNotes(); },
    setFrozen(value) { if (frozen === value) return; frozen = value; search.disabled = value; drawSegs(); drawNotes(); drawList(); },
    focus() { search.focus(); },
  };
}

// ---- 统一表单 ----

/**
 * 持有机的显示名：别的持有机（`members` 里的成员，或 `others` 里的 [ID, 名字]）同名时带上 ID 的短尾号（`Mac Studio · a1b2c3`），
 * 两台同名的电脑在分组标题、资源条目、预填的资源与确认栏都分得清。
 */
export function holderLabel(members, id, name, others = []) {
  const clash = [...members.map(m => [m.id, m.name]), ...others].some(([other, n]) => n === name && other !== id);
  return clash ? `${name} · ${String(id).slice(-6)}` : name;
}

const bound = friend => friend.connections.some(c => c.status === 'bound');
// 还算授着的会话、模型授出行：可用、持有机离线、发现同步待补，以及正在授出的。
const SESSION_LIVE = ['active', 'holder_offline', 'catalog_pending', 'pending'];
const authorOf = friend => friend.rootAuthor ?? friend.author ?? null;
const certifiedRoot = friend => (friend.identityKind === 'person' ? friend.rootAuthor : null);
const LABEL_BAD = /[\u0000-\u001f\u007f]/;
const labelProblem = label => (label.length > LABEL_MAX ? `展示名至多 ${LABEL_MAX} 个字符，现在 ${label.length} 个` : LABEL_BAD.test(label) ? '展示名不能有换行或控制字符' : null);
const utc = ms => new Date(ms).toISOString();

/**
 * `env`：`ask`、`coda`（页面的 window.coda，会话授权直调持有机）、`members`、`writes`（createWrites）、`dialogs`（`make`、`show`、`close`、`sync`、`canShow`）、`friends()`（此刻的全空间好友）、
 * `titleOf(friend)`、`outRows(friend, agentGateway)`（这位好友的授出行，指定入口时只取该入口列出的 Agent 授权；TA 的详情没开着时为 null）、`onDone(entry)`（写落到终态后，页面据此重读）、
 * `grantTable(memberId)`（页面与详情共用的那台远程执行授权表健康：`{ state: 'loading' | 'healthy' | 'corrupt' | 'unreadable' }`，没读过是 undefined）、
 * `ensureGrantTables(memberIds, { recheck })`（给还没读过的补读一次 grants.list，`recheck` 时已结案的也重读核验；在读的不重发，读回来页面会重画）、
 * `onClose(succeeded)`（表单关闭时告知页面是否因写成功自动收起）。
 */
export function createShareForm(env) {
  const { ask, coda, members, writes, dialogs } = env;
  // 提交在途（首发，或结果不明的这笔正在后台重试、查回）：标题栏关闭、遮罩、Escape、底栏取消与别的弹层顶替都不收这张表单。
  const dialog = dialogs.make({ title: '授予', close: '关闭', foot: true, busy: () => Boolean(f && (f.busy || f.entry?.busy)),
    onClose: () => { const succeeded = f.succeeded; f = null; env.onClose(succeeded); } });
  let f = null;
  const edit = () => { f.edited = true; };
  const memberById = id => members.find(m => m.id === id);
  const nameOf = id => memberById(id)?.name ?? (id ? String(id).slice(0, 8) : '本机');
  const labelOf = (id, name = nameOf(id), others = []) => holderLabel(members, id, name, others);
  // 提交中、或这笔写还没落到终态：表单里的可改控件一律冻结，确认栏停在提交那一刻的快照。
  const locked = () => f.busy || Boolean(f.entry) || Boolean(f.settled);

  // 可经哪几台成员机授出：个人好友是 selectGatewayChannel 排好的在线已认证通道所在的各台，单机条目就是它那台；一台都没有的给原因。
  function gatewayIds(friend) {
    if (!friend) return { ids: [], why: '先选授予对象' };
    if (friend.identityKind === 'person') {
      const { channel, fallbacks, reason } = selectGatewayChannel(friend);
      return channel ? { ids: [channel, ...fallbacks].map(one => one.memberId) }
        : { ids: [], why: reason === 'no_online_gateway' ? 'TA 所在的各台电脑此刻都离线' : '和 TA 还没有可用的已认证通道' };
    }
    return memberById(friend.memberId) && bound(friend) ? { ids: [friend.memberId] } : { ids: [], why: '和 TA 还没有已互认的通道' };
  }
  // 网关：经第一台授出。远程执行（`type` 为 exec）只经授权表已确认健康的（见 execTableProblem）：个人好友改经下一台，都不行就写明第一台的原因。
  // 选择器的条目与提交都按它判定。
  function gatewayOf(friend, type) {
    const { ids, why } = gatewayIds(friend);
    if (!ids.length) return { member: null, why };
    if (type !== 'exec') return { member: memberById(ids[0]) };
    const healthy = ids.find(id => !execTableProblem(id));
    return healthy ? { member: memberById(healthy) } : { member: null, why: execTableProblem(ids[0]) };
  }
  // 一台的远程执行授权表（页面共用的 env.grantTable）：健康给 null；还在读（读不到的同样未确认）、损坏的给不经它授出的原因。
  function execTableProblem(id) {
    const table = env.grantTable(id), name = nameOf(id);
    if (table?.state === 'healthy') return null;
    if (table?.state === 'corrupt') return `${name} 上的远程执行授权表 ${table.file} 损坏，已停止准入，不能经它授出远程执行`;
    if (table?.state === 'unreadable') return `读不到 ${name} 的远程执行授权表（${table.message}），确认它完好之前不经它授出`;
    return `正在读取 ${name} 的远程执行授权表，确认它完好才能经它授出`;
  }

  // 这张表单或叠在它上面的有写在途（含结果不明的这笔在后台重试、查回）时不换掉此刻的表单：在途的草稿与它的结果原样留着，给回 null。
  function open({ mode = 'grant', friend = null, type = null, resource = null, row = null, notice = null, trigger }) {
    if (!dialogs.canShow(dialog, true)) return null;
    f = { mode, friendKey: friend?.key ?? null, choosingFriend: !friend, type, resource, row, label: row?.raw?.label ?? '', exec: { mode: row?.raw?.restrict ? 'dirs' : 'whole', update: row ? row.raw?.update === true : true,
      dirs: row?.raw?.restrict?.dirs.map(dir => ({ ...dir })) ?? [{ path: '', access: 'rw' }] }, catalog: { exec: null, agent: null, session: null, model: null, modelHint: null, problems: [] }, catalogGen: 0, problem: null, notice,
      entry: null, busy: false, succeeded: false, edited: false, held: null, model: row?.type === 'model' ? modelDraft(models.scopedModels(row.raw) ?? []) : null };
    // 列出授权的管理机可以没有好友直连。开表时兼作直连入口的，不能在这条连接消失后改走别台。
    if (mode === 'rename') f.requiresDirectGateway = gatewayIds(friend).ids.includes(row.gatewayMachine);
    dialog.heading.textContent = mode === 'restrict' ? '修改范围' : mode === 'rename' ? '修改展示名' : '授予';
    f.picker = createPicker({ label: '资源', types: PICK_TYPES, onEdit: edit, onPick: item => pick(item), onSearch: searchRef });
    if (type) f.picker.setType(type);
    f.parts = { who: h('section', { class: 'form-sec' }), res: h('section', { class: 'form-sec' }), cfg: h('section', { class: 'form-sec' }), notice: h('div', { 'aria-live': 'polite' }),
      summary: h('dl', { class: 'facts sum' }), status: h('div', { 'aria-live': 'polite' }), submit: h('button', { class: 'btn', type: 'button', onclick: submit }),
      cancel: h('button', { class: 'btn quiet', type: 'button', onclick: () => dialog.cancel() }, '取消') };
    fill(dialog.body, h('div', { class: 'stack' }, f.parts.who, f.parts.res, f.parts.cfg, f.parts.notice));
    // 底栏：左「取消」，右具体的主动作（授权只读 / 借出 / 授予 / 保存范围 / 保存）。
    fill(dialog.foot, f.parts.summary, f.parts.status, h('div', { class: 'actions' }, f.parts.cancel, h('span', { class: 'spacer' }), f.parts.submit));
    dialogs.show(dialog, { over: true, trigger });
    build();
    if (mode === 'grant') load();
    if (mode === 'restrict' && row.type === 'model') loadModels(f, row.resource);
    else if (mode === 'restrict') loadTarget(f);
    return f;
  }
  // 选定一项资源；模型另起一份型号范围草稿（给了 `model` 就切到「指定型号」并预选它），原生服务去读它的型号列表。
  function pick(item, model) {
    edit(); f.resource = item; f.problem = null; f.picker.select(item.key);
    if (item.type === 'model') f.model = modelDraft(model ? [model] : []);
    build();
    if (item.type === 'model') loadModels(f, { kind: item.raw.kind, id: item.id, holder: item.holder });
  }
  // 整段粘贴或按回车确认的模型服务引用 coda://<接口名>/<UUID>?model=<型号> 或 coda://coda.model/source/<UUID>?model=<型号>（型号经 URL 解码）记作 `f.ref`；逐字输入只当搜索词，并丢掉没用上的引用。
  function searchRef(text, confirmed) {
    f.ref = confirmed ? models.parseRef(text) : null;
    return applyRef();
  }
  // 应用记下的引用：选中这项服务，带型号的切到「指定型号」并预选它，清空搜索框（点「更换」能换别的、重画也不再选回）。模型清单还在读时留着，
  // 读到后 drawPicker 再对一次；对不上（不在清单里、不能选）的丢掉，照常当搜索词。
  function applyRef() {
    if (!f.ref || f.resource || f.catalog.model === null) return false;
    const { ref } = f, { model } = ref;
    f.ref = null;
    const item = models.findRef(items().filter(one => one.type === 'model' && !one.why), ref);
    if (!item) return false;
    f.picker.clear();
    pick(item, model);
    return true;
  }
  // 模型的型号范围草稿：`mode` 是 all（全部型号）或 some（指定型号），`picked` 是选中的型号 ID；`ids` 是读到的型号列表（读之前为 null），
  // 读不到（`idsError`）或列表为空时退为手动填写（`text`，每行一个）。
  const modelDraft = picked => ({ mode: picked.length ? 'some' : 'all', picked, ids: null, idsError: null, text: picked.join('\n') });
  // 读一项原生服务的型号列表（model-adapter.modelIds）。读回来这张表单、这份草稿还在才重画。
  function loadModels(mine, { id, holder }) {
    const draft = mine.model;
    models.modelIds(coda, { id, holder }).then(ids => { draft.ids = ids; }, error => { draft.idsError = error.message; })
      .then(() => { if (f !== mine || mine.model !== draft || locked()) return; drawConfig(); update(); });
  }
  // 改范围：目标机的系统（能不能选仅限目录）取自可授出的记录；读到了、与已知的不同才重画范围一段。
  function loadTarget(mine) {
    const member = memberById(mine.row.revokeTargetMachine);
    if (!member) return;
    ask(member, 'grants.targets').then(list => {
      const found = list.find(t => t.id === mine.row.resource.id);
      if (!found || f !== mine || mine.busy || found.restrictHint === mine.targetInfo?.restrictHint) return;
      mine.targetInfo = found;
      drawConfig(); update();
    }, () => {});
  }
  const friendNow = () => (f?.friendKey ? env.friends().find(one => one.key === f.friendKey && bound(one)) ?? null : null);
  // 这个会话此刻已授给（或正在授给）这位好友：选择器与会话入口预填共用这一条，已授出的不再签第二份（写入层另按持有机现状复用）。
  // TA 的详情开着时看它投影出的授出行；没开（如从会话入口预填）时看这张表单此刻向持有机核对的结果（checkHeld 的 `f.held`）。
  const heldKey = (holder, kind, id, friend) => [holder, kind, id, sessions.personRoot(friend)].join('\u0000');
  const heldOf = (holder, kind, id, friend) => (f.held?.key === heldKey(holder, kind, id, friend) ? f.held : null);
  // 只认同一种类的记录：coda/thread@1 与 coda/session@1 各有各的授权，授了一种不等于授了另一种。给回按（持有机, 种类, ID）判断的函数，
  // 授出行只算一次：选择器要对上万个会话逐条问。
  const sessionTakenBy = friend => {
    const rows = env.outRows(friend), keyOf = (...session) => session.join('\u0000');
    if (!rows) return (holder, kind, id) => heldOf(holder, kind, id, friend)?.state === 'held';
    const live = new Set(rows.filter(r => r.type === 'session' && SESSION_LIVE.includes(r.status)).map(r => keyOf(r.resource.holder, r.resource.kind, r.resource.id)));
    return (...session) => live.has(keyOf(...session));
  };
  // TA 的详情没开时，每次选定（或重选）个人好友与会话都向持有机重新核对 TA 此刻对它的有效授权：只记此刻选定的这一份
  // `{ key, seq, state: checking | held | none | failed, message }`，按递增的 seq 丢掉已换掉的那次核对晚到的回答。
  // 只有持有机明确答没有（none）才放提交；核对不了（failed）不当成没有，可「重新核对」或重选。提交中与结果待确认时不重查。
  let heldSeq = 0;
  function checkHeld() {
    const mine = f, friend = friendNow(), r = mine.mode === 'grant' ? mine.resource : null, root = sessions.personRoot(friend);
    if (locked()) return;
    if (r?.type !== 'session' || !root || env.outRows(friend)) { mine.held = null; return; }
    const seq = ++heldSeq;
    mine.held = { key: heldKey(r.holder, r.raw.kind, r.id, friend), seq, state: 'checking' };
    sessions.liveGrant(coda, r.holder, { kind: r.raw.kind, id: r.id }, root).then(grant => ({ state: grant ? 'held' : 'none' }), error => ({ state: 'failed', message: error.message }))
      .then(result => { if (f !== mine || mine.held?.seq !== seq) return; mine.held = { ...mine.held, ...result }; update(); });
  }

  // 资源清单：远程执行与 Agent 读网关那台的（grants.targets 列整个空间的远程执行记录），会话读全空间能经 coda/resource-grant@1 授出的持有机（见 session-adapter）；可能经它授出的各台里
  // 远程执行授权表交给页面重读核验（env.ensureGrantTables，在读的不重发；读回来页面重画，refresh 跟着重算选择器与提交）：临时读不到、损坏后恢复的，
  // 重开表单、换好友或点「重新读取」就能用回来。
  // 每轮读（打开、换好友、「重新读取」）推进代次 catalogGen，在自己的结果对象里收条目与错误；回来时这张表单已换好友、已重读或已关的，
  // 成功与失败都丢掉，不写也不画。四类各读各的，哪类先回来就先画、先能选，一类慢或读不到不拖住别的。读不到的按「类型 · 机器：原因」记下，不当作空目录。
  function load() {
    const mine = f, gen = ++mine.catalogGen, friend = friendNow(), { member } = gatewayOf(friend);
    const catalog = mine.catalog = { exec: null, agent: null, session: null, model: null, modelHint: null, problems: [] };
    const take = fn => value => { if (f !== mine || mine.catalogGen !== gen) return; fn(value); if (!f.resource) drawPicker(); else if (relabel()) { drawResource(); update(); } };
    const fail = (type, machine, message) => catalog.problems.push(`读不到${machine ? ` ${machine} 上的` : ''}${TYPE_TEXT[type]}：${message}`);
    sessions.targets(members, coda).then(take(({ targets, problems }) => {
      catalog.session = targets;
      for (const one of problems) fail('session', nameOf(one.memberId), one.message);
    }), take(e => { catalog.session = []; fail('session', null, e.message); }));
    // 模型：空间里可分享的原生模型服务；一条也没有不算读取故障，只在筛到「模型」时说明。
    // 原生服务的持有机不在这一页的成员里的，经空间机器目录核对后由页面补进成员（env.join）。
    models.targets(members, ask, coda, env.join).then(take(({ targets, hint, problems }) => {
      catalog.model = targets; catalog.modelHint = hint;
      catalog.problems.push(...problems.map(one => one.message));
    }));
    if (member) {
      ask(member, 'grants.targets').then(take(list => { catalog.exec = list.map(t => ({ ...t, gateway: member.id })); }), take(e => { catalog.exec = []; fail('exec', member.name, e.message); }));
      ask(member, 'agents.targets').then(take(list => { catalog.agent = list.map(t => ({ ...t, gateway: member.id })); }), take(e => { catalog.agent = []; fail('agent', member.name, e.message); }));
    } else Object.assign(catalog, { exec: [], agent: [] });
    env.ensureGrantTables(gatewayIds(friend).ids, { recheck: true });
    drawPicker();
  }

  function items() {
    const friend = friendNow(), taken = new Set((env.outRows(friend) ?? []).filter(r => r.type === 'exec' && ['active', 'holder_offline', 'target_unreachable', 'unavailable', 'pending'].includes(r.status)).map(r => r.resource.id));
    const { member: gateway, why: noGateway } = gatewayOf(friend), { member: execGateway, why: noExec } = gatewayOf(friend, 'exec');
    const exec = (f.catalog.exec ?? []).map(t => ({ key: `exec:${t.id}`, type: 'exec', id: t.id, name: t.name, sub: [t.os, t.user].filter(Boolean).join(' · '), tag: t.user || undefined,
      holder: t.owner ?? t.gateway, holderName: nameOf(t.owner ?? t.gateway), why: !execGateway ? noExec : !t.available ? '远程执行没打开' : taken.has(t.id) ? '已授给 TA' : '', raw: t }));
    const agent = (f.catalog.agent ?? []).map(t => ({ key: `agent:${t.id}`, type: 'agent', id: t.id, name: t.title,
      holder: t.holder ?? t.gateway, holderName: t.machineName ?? nameOf(t.holder ?? t.gateway), why: !gateway ? noGateway : friend && !certifiedRoot(friend) ? '对方尚未完成身份认证，暂无法借出 Agent' : '', raw: t }));
    const sessionTaken = sessionTakenBy(friend);
    const session = (f.catalog.session ?? []).map(t => {
      const member = memberById(t.memberId);
      return { key: `session:${t.memberId}:${t.id}`, type: 'session', id: t.id, name: t.title || t.id, sub: t.archived ? `${t.kind} · 已归档` : t.kind, holder: t.memberId, holderName: nameOf(t.memberId),
        why: !friend || !member ? '' : !sessions.personRoot(friend) ? '对方尚未完成个人证书认证，暂无法授权会话' : sessionTaken(t.memberId, t.kind, t.id) ? '已授给 TA' : '', raw: t };
    });
    const modelTaken = (holder, id) => (env.outRows(friend) ?? []).some(r => r.type === 'model' && SESSION_LIVE.includes(r.status) && r.resource.holder === holder && r.resource.id === id);
    const model = (f.catalog.model ?? []).map(t => ({ key: `model:${t.memberId}:${t.id}`, type: 'model', id: t.id, name: t.name, sub: models.apiText(t.api), holder: t.memberId, holderName: nameOf(t.memberId),
      why: models.unavailable(t, memberById(t.memberId)) ?? (!friend ? '' : !sessions.personRoot(friend) ? '对方尚未完成个人证书认证，暂无法分享模型' : modelTaken(t.memberId, t.id) ? '已授给 TA' : ''),
      raw: t }));
    const all = [...session, ...agent, ...exec, ...model], keyOf = item => `${item.holder}\u0000${item.holderName}`;
    // 持有机没几台、条目可以上万：每台的显示名只算一次。
    const holders = new Map(all.map(item => [keyOf(item), [item.holder, item.holderName]])), others = [...holders.values()];
    const labels = new Map([...holders].map(([key, [id, name]]) => [key, labelOf(id, name, others)]));
    // 同名持有机：条目上也写明带短尾号的持有机（Agent 的说明行本来就写出借机）。
    return all.map(item => {
      const holderName = labels.get(keyOf(item));
      return { ...item, holderName, ...(item.type === 'agent' ? { sub: `出借机：${holderName}` } : holderName !== item.holderName ? { holderHint: `持有机 ${holderName}` } : {}) };
    });
  }
  function drawPicker() {
    if (!f || f.resource) return;
    f.picker.setFailures(f.catalog.problems, load);
    f.picker.set(items(), null, f.catalog.modelHint ? { model: f.catalog.modelHint } : {}, PICK_TYPES.filter(type => f.catalog[type] === null));
    applyRef();
  }
  // 选好之后别的类别才读到：这时才看出持有机有同名的，选中的资源照选择器补上短尾号，改了给 true（由调用方重画）。
  // 锁着的时候（写在途、结果待确认）停在提交那一刻的快照，不改；被明确拒绝解锁后由 settle 补一次。
  function relabel() {
    const r = f.resource, now = !r || locked() ? null : items().find(item => item.key === r.key);
    if (!now || now.holderName === r.holderName) return false;
    Object.assign(r, { holderName: now.holderName, ...(r.type === 'agent' ? { sub: now.sub } : {}) });
    return true;
  }

  // 结构变化才整段重画：对象、资源、配置三段。
  function build() {
    if (!f) return;
    drawWho();
    drawResource();
    drawConfig();
    checkHeld();
    update();
  }
  // 重画换掉了有焦点的「更换」或某位好友的选项时，焦点回到重画后的同一个控件。
  // 选定的那一条好友从此刻的记录里没了（如目录刷新去掉了它的连接；同一人可能还以别的条目留在某台上）：照旧写出它上次的名字，只说原选定的对象当前不可用；
  // 能不能提交只看此刻的记录（draft），不凭这份旧显示，也不自动对上别的条目。
  function drawWho() {
    const friend = friendNow(), fixed = f.mode !== 'grant';
    const choices = env.friends().filter(bound);
    if (friend) f.whoSeen = { key: friend.key, title: env.titleOf(friend) };
    const seen = !friend && f.friendKey && f.whoSeen?.key === f.friendKey ? f.whoSeen : null;
    const chip = friend || seen ? h('div', { class: 'chip-line' }, h('span', { class: 'g-info' }, h('span', { class: 'g-name truncate' }, seen ? seen.title : env.titleOf(friend)),
      h('span', { class: 'g-sub truncate' }, seen ? '原选定的授权对象当前不可用' : friend.identityKind === 'person' ? '个人好友（全空间）' : `单机好友 · 仅在 ${nameOf(friend.memberId)}`)),
    fixed ? null : h('button', { class: 'btn quiet small', type: 'button', 'data-focus-id': 'who-toggle', disabled: locked(), onclick: () => { f.choosingFriend = !f.choosingFriend; drawWho(); } }, f.choosingFriend ? '收起' : '更换')) : null;
    keepFocus(() => fill(f.parts.who, h('h4', { class: 'sub-head' }, '授予对象'), chip ?? h('p', { class: 'hint' }, '先选一位好友'),
      f.choosingFriend && !fixed ? h('ul', { class: 'glist', role: 'radiogroup', 'aria-label': '授予对象' }, choices.length ? choices.map(one => h('li', {},
        h('button', { class: 'pick', type: 'button', role: 'radio', 'aria-checked': String(one.key === f.friendKey), 'data-focus-id': `who:${one.key}`, disabled: locked(),
          onclick: () => { edit(); f.friendKey = one.key; f.choosingFriend = false; if (f.resource && !['session', 'model'].includes(f.resource.type)) f.resource = null; build(); load(); } },
        h('span', { class: 'g-info' }, h('span', { class: 'g-name truncate' }, env.titleOf(one)), h('span', { class: 'g-sub truncate' }, one.identityKind === 'person' ? '个人好友' : `仅在 ${nameOf(one.memberId)}`)))))
        : h('p', { class: 'empty' }, '还没有已互认的好友')) : null));
  }
  function drawResource() {
    const r = f.resource;
    if (f.mode !== 'grant') {
      const row = f.row;
      return fill(f.parts.res, h('h4', { class: 'sub-head' }, '资源'), h('div', { class: 'chip-line' }, h('span', { class: 'g-info' },
        h('span', { class: 'g-name truncate' }, row.resource.name ?? row.resource.id), h('span', { class: 'g-sub truncate' }, `${TYPE_TEXT[row.type]} · 持有机 ${labelOf(row.resource.holder)}`))));
    }
    if (!r) { fill(f.parts.res, h('h4', { class: 'sub-head' }, '选择资源'), f.picker.node); drawPicker(); return; }
    fill(f.parts.res, h('h4', { class: 'sub-head' }, '资源'), h('div', { class: 'chip-line' },
      h('span', { class: 'g-info' }, h('span', { class: 'g-name truncate' }, r.name), h('span', { class: 'g-sub truncate' }, `${TYPE_TEXT[r.type]} · 持有机 ${r.holderName}${r.sub ? ` · ${r.sub}` : ''}`)),
      h('button', { class: 'btn quiet small', type: 'button', disabled: locked(), onclick: () => { edit(); f.resource = null; f.problem = null; f.picker.select(null); build(); } }, '更换')));
  }
  function drawConfig() {
    const type = f.mode === 'grant' ? f.resource?.type : f.row.type;
    f.labelInput = null; f.labelError = null; f.dirEditor = null;
    if (!type) return fill(f.parts.cfg);
    if (type === 'session') return fill(f.parts.cfg, h('h4', { class: 'sub-head' }, '权限'), h('p', { class: 'note-box' }, '只读：TA 只能查看这个会话的消息与进度，不能发消息、不能操作；随时可以撤销。'));
    if (type === 'model') return fill(f.parts.cfg, f.mode === 'grant' ? [h('h4', { class: 'sub-head' }, '权限'), h('p', { class: 'note-box' },
      '调用模型：TA 可以经你的好友网关调用这个模型服务（只限对话、列型号等模型接口），API Key 不离开持有机。不限额、不记账；随时可以撤销，撤销对 TA 的下一次请求生效。')] : null,
    modelConfig());
    if (type === 'agent') {
      const input = f.labelInput = h('input', { type: 'text', maxlength: String(LABEL_MAX + 1), 'aria-label': '展示名', placeholder: f.resource?.name ?? f.row?.resource.name ?? 'Agent',
        oninput: e => { edit(); f.label = e.target.value; update(); } });
      input.value = f.label;
      f.labelError = h('p', { class: 'row-error', role: 'alert', hidden: true });
      const quota = f.row?.raw?.quota;
      return fill(f.parts.cfg, h('h4', { class: 'sub-head' }, '展示名（选填）'), input, f.labelError,
        quota ? h('p', { class: 'g-sub' }, `历史额度（只读）：[${utc(quota.from)}, ${utc(quota.to)}) · 最多 ${quota.limit} 轮${quota.totalLimit === undefined ? '' : ` · 运行时累计最多 ${quota.totalLimit} 轮`}；改名不动它`) : null,
        h('p', { class: 'g-sub' }, 'TA 可以看到这个 Agent 脱敏后的剩余套餐额度（剩余百分比与重置时间）。'));
    }
    const target = f.resource?.raw ?? f.targetInfo ?? f.row?.raw?.target ?? {}, user = target.user;
    const canDirs = target.restrictHint === true || f.exec.mode === 'dirs';
    const option = (mode, label, note, off) => h('label', { class: `opt${f.exec.mode === mode ? ' on' : ''}${off ? ' off' : ''}` },
      h('input', { type: 'radio', name: 'scope', checked: f.exec.mode === mode, disabled: off || locked(), onchange: () => { edit(); f.exec.mode = mode; f.problem = null; drawConfig(); update(); } }),
      h('span', { class: 'g-info' }, h('span', { class: 'g-name' }, label), h('span', { class: 'g-sub' }, note)));
    f.dirEditor = f.exec.mode === 'dirs' ? createDirEditor(f.exec.dirs, () => { edit(); f.problem = null; update(); }) : null;
    fill(f.parts.cfg, h('h4', { class: 'sub-head' }, '范围'),
      h('div', { class: 'opts', role: 'radiogroup', 'aria-label': '范围' },
        option('whole', '整台机器', `TA 的命令会以目标机后端所在的系统用户${user ? `（${user}）` : ''}身份执行，等同于登录这台机器上的这个账号`),
        option('dirs', '仅限目录', canDirs ? 'TA 的命令只能读写下面列出的目录（外加系统运行所需的只读路径和本次专用的临时目录）；家目录里其余文件的内容、~/.ssh、Coda 数据读写不到'
          : `需要目标机是 macOS 并有 /usr/bin/sandbox-exec${target.os ? `（这台是 ${target.os}）` : ''}`, !canDirs)),
      f.exec.mode === 'whole' ? h('p', { class: 'warn-box' }, `整台机器：TA 能以 ${user ?? '目标机后端所在的系统用户'} 的身份在这台机器上读写任何这个账号能碰到的文件、执行任何命令。`) : null,
      f.exec.mode === 'whole' ? h('div', { class: 'opts' }, h('label', { class: 'opt' },
        h('input', { type: 'checkbox', checked: f.exec.update, disabled: locked(), onchange: e => { edit(); f.exec.update = e.target.checked; f.problem = null; update(); } }),
        h('span', { class: 'g-info' }, h('span', { class: 'g-name' }, '包含更新'), h('span', { class: 'g-sub' }, 'TA 能把这台机器的 Coda 后端与已装插件更新到最新版。每次由 TA 自己确认，不会问你；更新后端时会重启')))) : null,
      f.dirEditor?.node);
  }

  // 型号范围一段：「全部型号」与「指定型号」。指定型号时从读到的型号列表多选，读不到或列表为空就退为手动填写型号 ID（保留已预填的）。
  function modelConfig() {
    const m = f.model, frozen = locked();
    const option = (mode, label, note, off) => h('label', { class: `opt${m.mode === mode ? ' on' : ''}${off ? ' off' : ''}` },
      h('input', { type: 'radio', name: 'model-scope', checked: m.mode === mode, disabled: off || frozen, onchange: () => { edit(); m.mode = mode; f.problem = null; drawConfig(); update(); } }),
      h('span', { class: 'g-info' }, h('span', { class: 'g-name' }, label), h('span', { class: 'g-sub' }, note)));
    const manual = m.idsError !== null || m.ids?.length === 0;
    const toggle = id => e => { edit(); m.picked = e.target.checked ? [...m.picked, id] : m.picked.filter(one => one !== id); update(); };
    const list = m.mode !== 'some' ? null
      : manual ? h('div', {}, h('p', { class: 'hint' }, `${m.idsError ? `读不到这个服务的型号列表（${m.idsError}）` : '这个服务没有列出型号'}：请手动填写型号 ID，每行一个`),
        Object.assign(h('textarea', { 'aria-label': '型号 ID', rows: '4', autocomplete: 'off', spellcheck: 'false', disabled: frozen,
          oninput: e => { edit(); m.text = e.target.value; m.picked = m.text.split('\n').map(line => line.trim()).filter(Boolean); update(); } }), { value: m.text }))
      : m.ids === null ? h('p', { class: 'hint' }, '正在读取这个服务的型号…')
        : h('div', { class: 'opts', role: 'group', 'aria-label': '型号' }, [...m.picked.filter(id => !m.ids.includes(id)), ...m.ids].map(id => h('label', { class: 'opt' },
          h('input', { type: 'checkbox', checked: m.picked.includes(id), disabled: frozen, onchange: toggle(id) }), h('span', { class: 'g-name mono' }, id))));
    return [h('h4', { class: 'sub-head' }, '型号'), h('div', { class: 'opts', role: 'radiogroup', 'aria-label': '型号范围' },
      option('all', '全部型号', 'TA 能调这个服务的全部型号'), option('some', '指定型号', 'TA 只能调选中的型号，别的型号持有机直接拒绝')), list];
  }
  // 这次写的型号范围：`conditions`（{} 或 { models }）与摘要，或 { problem }。
  function modelScope() {
    const { mode, picked } = f.model;
    if (mode === 'all') return { conditions: {}, scope: '调用模型 · 全部型号' };
    const problem = models.modelsProblem(picked);
    return problem ? { problem } : { conditions: { models: [...picked] }, scope: `调用模型 · ${picked.length > 3 ? `${picked.length} 个型号` : picked.join('、')}` };
  }

  // 这次要提交的：{ problem } 或写管线的参数与摘要。
  function draft() {
    const friend = friendNow();
    if (!friend) return { problem: f.friendKey ? '原选定的授权对象当前不可用' : '先选授予对象' };
    if (f.mode === 'restrict' && f.row.type !== 'model' && !gatewayIds(friend).ids.includes(f.row.gatewayMachine)) return { problem: '原授权网关当前不可用' };
    const type = f.mode === 'grant' ? f.resource?.type : f.row.type;
    if (!type) return { problem: '先选一个资源' };
    if (type === 'agent') { const bad = labelProblem(f.label); if (bad) return { problem: bad, label: true }; }
    let restrict = null;
    const updates = type === 'exec' && f.exec.mode === 'whole' && f.exec.update;
    if (type === 'exec' && f.exec.mode === 'dirs') {
      const check = dirProblems(f.exec.dirs);
      if (!check.ok) return { problem: check.form ?? '目录有要改的地方，见各行的提示' };
      restrict = { dirs: f.exec.dirs.map(({ path, access }) => ({ path, access })) };
    }
    // 模型改范围：只发给持有机的 update-scope（只写 conditions），结果以持有机的答复为准；旧宿主改不了。
    if (f.mode === 'restrict' && type === 'model') {
      const member = memberById(f.row.revokeTargetMachine);
      if (!member) return { problem: '这份授权的持有机不在这个视图里' };
      if (member.offline) return { problem: '持有机离线，暂不能改范围' };
      const { problem, conditions, scope } = modelScope();
      if (problem) return { problem };
      return { type, member, operation: 'models.updateScope', input: { grant: f.row.grantId, conditions }, scope, autoRetry: true,
        send: body => models.updateScope({ member, grant: f.row.raw, conditions, requestId: body.requestId }, coda),
        look: pending => models.lookup({ member, requestId: pending.requestId }, ask, coda) };
    }
    // 自动重发只给实际写入端明确声明过按 requestId 幂等恢复的（见 createWrites 的 autoRetry）：远程执行的正本在网关机，看它自己的 grants.list
    // （页面共用的授权表 env.grantTable，经它授出、改范围的那台一定读过）；改名经列出这一行的那台转给持有机，看它的 agents.list 给这一行标的。
    if (f.mode === 'restrict') {
      const member = memberById(f.row.revokeTargetMachine);
      return member ? { type, member, operation: 'grants.restrict', input: { grant: f.row.grantId, restrict, ...(restrict ? {} : { update: updates }) }, scope: scopeSummary(restrict, updates), wait: restrict || updates ? PROBE_WAIT_MS : undefined,
        autoRetry: env.grantTable(member.id)?.idempotentRequests === true }
        : { problem: '签发这条授权的电脑不在这个视图里' };
    }
    if (f.mode === 'rename') {
      const { row } = f, member = memberById(row.gatewayMachine), { ids } = gatewayIds(friend);
      if (!ids.length || (f.requiresDirectGateway && !ids.includes(row.gatewayMachine))) return { problem: '原授权网关当前不可用' };
      // outRows 已按好友分组，行键包含类型、方向、持有机和授权号，另核对管理入口和 Agent。
      const current = env.outRows(friend, row.gatewayMachine)?.find(one => one.key === row.key);
      if (!member || !current || current.gatewayMachine !== row.gatewayMachine || current.resource.id !== row.resource.id
        || !current.actions.includes('edit') || !['active', 'catalog_pending'].includes(current.status)) return { problem: '原授权或管理入口当前不可用' };
      return { type, member, operation: 'agents.edit', input: { agent: row.resource.id, holder: row.resource.holder, grant: row.grantId, label: f.label }, scope: `展示名：${f.label.trim() || '（默认）'}`,
        autoRetry: row.raw.idempotentRequests === true };
    }
    const r = f.resource;
    if (r.why) return { problem: r.why };
    // 会话授权的正本在持有这个会话的那台的 coda/resource-grant@1（可以没装好友插件）：只授给个人好友的根身份；它在保留窗口内按 requestId 去重，
    // 结果不明的按原 requestId 自动重发，超窗只查回。
    if (type === 'session') {
      const member = memberById(r.holder), root = sessions.personRoot(friend);
      if (!member) return { problem: '找不到这个会话所在的电脑' };
      if (!root) return { problem: sessions.PERSON_REQUIRED };
      const target = { kind: r.raw.kind, id: r.id };
      if (sessionTakenBy(friend)(member.id, target.kind, target.id)) return { problem: '已授给 TA' };
      if (!env.outRows(friend)) {
        const held = heldOf(member.id, target.kind, target.id, friend);
        if (held?.state === 'failed') return { problem: `核对不了 TA 是否已有这个会话的授权（${held.message}），核对清楚之前不授出`, recheck: true };
        if (held?.state !== 'none') return { problem: '正在核对 TA 是否已有这个会话的授权…' };
      }
      return { type, member, operation: 'sessions.grant', input: { subject: { kind: 'rootAuthor', key: root }, target }, scope: '只读', autoRetry: true,
        send: body => sessions.grant({ member, members, friend, target: { ...target, title: r.name }, requestId: body.requestId }, ask, coda),
        look: pending => sessions.lookup({ member, requestId: pending.requestId, v2: true }, ask, coda) };
    }
    // 模型授权的正本在服务所在的持有机（coda/resource-grant@1，可以没装好友插件），只授给个人好友的根身份；结果不明的按原 requestId 重发，超窗只查回。
    // 一律带型号范围（conditions）。
    if (type === 'model') {
      const member = memberById(r.holder), root = sessions.personRoot(friend);
      if (!member) return { problem: '找不到这个模型服务所在的电脑' };
      const blocked = models.unavailable(r.raw, member);
      if (blocked) return { problem: blocked };
      if (!root) return { problem: models.PERSON_REQUIRED };
      const { problem, conditions, scope } = modelScope();
      if (problem) return { problem };
      return { type, member, operation: 'models.grant', input: { subject: { kind: 'rootAuthor', key: root }, target: { kind: r.raw.kind, id: r.id }, conditions }, scope, autoRetry: true,
        send: body => models.grant({ member, friend, target: { kind: r.raw.kind, id: r.id }, conditions, requestId: body.requestId }, coda),
        look: pending => models.lookup({ member, requestId: pending.requestId, issued: true }, ask, coda) };
    }
    const { member, why } = gatewayOf(friend, type);
    if (!member) return { problem: why };
    if (type === 'agent') {
      const root = certifiedRoot(friend);
      if (!root) return { problem: '对方尚未完成身份认证，暂无法借出 Agent' };
      // 结果不明时自动重发要两头都确认按 requestId 幂等：列出这个 Agent 的就是这次发往的入口（旧版入口不带 idempotentRequests），
      // 且入口给这一项标了 true（它按实际落盘的持有机判定：本机持有的，或别台持有机自己声明过的）。
      return { type, member, operation: 'agents.grant', input: { subject: { kind: 'rootAuthor', key: root }, agent: r.id, holder: r.holder, label: f.label }, scope: `借用${f.label.trim() ? ` · 展示名 ${f.label.trim()}` : ''}`,
        autoRetry: r.raw.gateway === member.id && r.raw.idempotentRequests === true };
    }
    // 远程执行的目录可能读自别台（第一台授权表没确认健康时改经下一台授出），以实际经它授出的那台自己的 grants.list 为准。
    return { type, member, operation: 'grants.grant', input: { friend: authorOf(friend), target: { kind: MACHINE_KIND, id: r.id }, ...(restrict ? { restrict } : {}), ...(updates ? { update: true } : {}) }, scope: scopeSummary(restrict, updates), wait: restrict || updates ? PROBE_WAIT_MS : undefined,
      autoRetry: env.grantTable(member.id)?.idempotentRequests === true };
  }
  // 确认栏此刻的内容（对象、资源、持有机、权限）。
  function confirmOf(d) {
    const friend = friendNow();
    const resource = f.mode === 'grant' ? f.resource : f.row && { name: f.row.resource.name ?? f.row.resource.id, type: f.row.type, holderName: labelOf(f.row.resource.holder) };
    return { audience: friend ? env.titleOf(friend) : '未选', resource: resource ? `${TYPE_TEXT[resource.type]} · ${resource.name}` : '未选', holder: resource?.holderName, scope: d.scope };
  }

  // 打字、切换后的轻量更新：摘要、内联错误、提交按钮与结果状态；不动任何输入框。
  function update() {
    if (!f) return;
    const d = draft(), frozen = locked();
    if (f.labelError) {
      const bad = labelProblem(f.label);
      f.labelError.textContent = bad ?? ''; f.labelError.hidden = !bad;
      f.labelInput.disabled = frozen;
    }
    f.dirEditor?.setFrozen(frozen);
    f.dirEditor?.setServerRows(f.problem?.rows ?? []);
    if (f.frozen !== frozen) { f.frozen = frozen; f.picker.setFrozen(frozen); }
    fillConfirm(f.parts.summary, frozen ? f.sent : confirmOf(d));
    const label = { session: '授权只读', agent: '借出', exec: '授予', model: '授权调用' }[d.type ?? (f.mode === 'grant' ? f.resource : f.row)?.type] ?? '授予';
    f.parts.submit.disabled = frozen || Boolean(d.problem);
    f.parts.submit.textContent = f.busy ? '正在提交…' : f.mode === 'restrict' ? '保存范围' : f.mode === 'rename' ? '保存' : label;
    // 结果待确认时已没有可取消的草稿，退出改称「关闭」（这笔写照旧留在写管线里，在资源行上可查回）。
    f.parts.cancel.textContent = f.entry || f.settled ? '关闭' : '取消';
    f.parts.cancel.disabled = dialog.busy();
    dialogs.sync();
    fill(f.parts.notice, f.notice ? h('p', { class: 'hint' }, f.notice) : null,
      f.problem ? h('div', { class: f.problem.platform ? 'note-box platform' : 'warn-box', role: 'alert' }, h('div', {}, f.problem.text),
        f.problem.detail && f.problem.detail !== f.problem.text ? h('div', { class: 'detail selectable' }, f.problem.detail) : null) : null);
    const entry = f.entry;
    fill(f.parts.status, entry && !f.busy ? h('div', { class: 'note-box', role: 'status' }, h('p', {}, writeNote(entry)),
      h('div', { class: 'actions' }, entry.pending.state === 'pending' ? h('button', { class: 'btn quiet small', type: 'button', disabled: entry.busy, onclick: () => writes.lookup(entry.pending.requestId) }, '查回')
        : h('button', { class: 'btn quiet small', type: 'button', onclick: () => { writes.dismiss(entry.pending.requestId); close(); } }, '知道了')))
      : d.problem && !f.problem && (f.resource || f.mode !== 'grant') && !d.label ? (d.recheck ? h('div', { class: 'warn-box', role: 'alert' }, h('p', {}, d.problem),
        h('div', { class: 'actions' }, h('button', { class: 'btn quiet small', type: 'button', onclick: () => { checkHeld(); update(); } }, '重新核对'))) : h('p', { class: 'hint' }, d.problem)) : null);
  }

  async function submit() {
    const d = draft(), mine = f;
    if (!mine || mine.busy || mine.entry || d.problem) return;
    // 进入提交态：先锁下确认栏的快照，再整段重画，让「更换」、范围、好友选项等此刻画着的可改控件一起冻结（输入框与目录编辑由 update 冻结）。
    mine.busy = true; mine.problem = null; mine.sent = confirmOf(d);
    build();
    // 改范围、改名带上这一行的键：表单关了以后后台重试失败，页面把原因写在这一行上。
    const entry = await writes.submit({ operation: d.operation, member: d.member, input: d.input, type: d.type, friendKey: mine.friendKey ?? mine.row?.friendKey,
      send: d.send, look: d.look, wait: d.wait, autoRetry: d.autoRetry, meta: { scope: d.scope, ...(mine.row ? { rowKey: mine.row.key } : {}) } });
    mine.busy = false;
    if (f !== mine) return;
    settle(entry);
  }
  // 写有了结果：成功关表单；明确拒绝写出原因、留着表单可改；结果不明的留着这笔写的状态与「查回」。
  function settle(entry) {
    const { state } = entry.pending;
    // 模型授权已落盘、却核对不成（持有机上已撤或过期、核对不了）：表单留着如实写出原因，只能关闭。
    // 带 `info` 的（模型授权成了，写明好友那边怎么用）：表单留着显示它，只能关闭；带 `notice` 的优先写原因。
    const outcome = entry.pending.outcome;
    if (state === 'done' && !outcome?.notice && !outcome?.info) { f.succeeded = true; close(); return; }
    if (state === 'done') Object.assign(f, { succeeded: true, settled: true, entry: null, ...(outcome.notice ? { problem: { text: outcome.notice } } : { notice: outcome.info }) });
    // 持有机明确答不能附 conditions（低于 Level 80）：全部、指定型号都写版本太旧；别的输入错误照常写出原因。也不因此把整台记成旧宿主。
    else if (state === 'failed' && f.resource?.type === 'model' && models.conditionsUnsupported(entry.error)) { f.problem = { text: models.OLD_HOST }; f.entry = null; }
    else if (state === 'failed') { f.problem = problemOf(f.exec.dirs, entry.error ?? new Error(entry.pending.error)); f.entry = null; }
    else f.entry = entry;
    relabel();
    drawWho(); drawResource(); drawConfig();
    update();
  }
  function close() { if (f && !dialog.busy()) dialogs.close(dialog); }

  return {
    dialog, open, edited: () => f?.edited,
    // 写管线有变化：表单正在看的那笔成了或被明确拒绝（含后台重试时）就按 settle 收尾（拒绝的解锁表单、写出原因），否则只更新状态。
    onWrite(entry) { if (f?.entry === entry) { if (['done', 'failed'].includes(entry.pending.state)) settle(entry); else update(); } },
    // 页面重画了（好友、上下线、授权表健康有变化）：对象的显示跟着更新，资源清单不重读；候选网关里新出现、还没读过授权表的补读一次，
    // 选择器与提交按此刻共用的授权表健康重算。
    refresh() {
      if (!f || f.busy) return;
      if (f.mode === 'grant') { env.ensureGrantTables(gatewayIds(friendNow()).ids); drawPicker(); }
      drawWho(); update();
    },
  };
}

