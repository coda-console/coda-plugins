// 群管理页：待处理群邀请、收到的好友申请、我的群聊（新建、改名、成员与群内加好友、邀请、退群）与全局拉黑名单。目录聚合视图（清单 directoryViews）：
// 页面只显示一台机器的数据，顶部可切到空间里别的机器；读写都发给那台机器上的好友对话模块（postMessage 带 { machine }，
// 动作见 lib/group-view-bridge.mjs，回复 `{ type: 'reply', rid, ok, value | error }`）。
// 群名、成员名、公钥、错误信息等外来文字一律用 DOM API / textContent 渲染，从不拼 HTML。
import { isAuthor, shortAuthor } from 'coda-view://lib/v1/accord.js';
import { fill, h } from './dom.mjs';

const coda = window.coda;
const root = document.getElementById('root');
const WAIT_MS = 30_000, POLL_MS = 10_000;
const NO_CERT = '个人证书未生效或已过期，暂不可新建/邀请/改名/退群，同步搬运与查看历史不受影响';
const NO_IDENTITY = '这台机器还没有绑定个人身份，暂无群聊可管理；前往客户端「设置 › 身份」创建后再来。';
const HISTORY_HINT = '接受加入后可见邻居保留的历史消息';
const LEAVE_HINT = '退群不解散群、不影响已拉入的人；重新加入需要再被邀请一次。';
const TIMEOUT = '请求已发出但响应超时，结果待确认，请刷新核对';
const NO_SEAL = '当前客户端版本不支持群内免扫码同意好友申请，请升级 Coda 客户端后再试。';
const NO_CREDENTIAL = '请在保存该网络管理凭据的 Mac 或 iPhone 上打开同一申请并同意。';
const BLOCK_HINT = '拉黑将拦截该公钥的全部好友入口、隐藏其发言并不再转发，不代替移除好友。';
const PENDING = '请求已发出但响应超时，结果待确认：等这台随后刷新的列表核对，核对前不能重复提交；读不到时请点「刷新」。';
const CHECKED = '（已按刷新后的列表核对）';

const machines = (Array.isArray(coda.machines) && coda.machines.length ? coda.machines : [coda.machine]).filter(m => typeof m?.id === 'string' && m.id);
// 从好友页带目标机器打开时 coda.machine 就是它。
let current = machines.find(m => m.id === coda.machine?.id)?.id ?? machines[0]?.id;
// notes：新建、改名、邀请、按公钥拉黑、退群这几项写在原处的错误与待确认，按「机器|操作|行」记，换机器再回来仍在。
const ui = { data: null, error: null, notice: null, busy: false, writing: null, loaded: false, open: null, leaving: null, choice: new Map(), notes: new Map() };
let seen = '', generation = 0, reading = 0;
// 写超时、结果未决的那几项：同样按「机器|操作|行」记着并锁住这一项，等这台在超时之后发出的一次 groupSnapshot 成功落下、
// 核对过才放开（失败的读、超时前发出的读、别台的读都不算）；核对不出的只放开、不当成功，也不自动重发。
const pending = new Map();
// 换机器时暂存的输入（`create|机器`、`block|机器`）与收起了的改名草稿（`rename|机器|群`）。
const drafts = new Map();
const slotOf = (machine, op, row = '') => `${machine}|${op}|${row}`;
const locked = (op, row) => ui.busy || pending.has(slotOf(current, op, row));

// ---- 与模块的往来 ----
const replies = new Map();
let counter = 0;
function ask(type, input = {}, machine = current) {
  const rid = `g${++counter}`;
  return new Promise((resolve, reject) => {
    const settle = fn => v => { clearTimeout(timer); replies.delete(rid); fn(v); };
    const timer = setTimeout(() => { replies.delete(rid); reject(Object.assign(new Error('模块没有回应'), { timeout: true })); }, WAIT_MS);
    replies.set(rid, { machine, resolve: settle(resolve), reject: settle(reject) });
    Promise.resolve().then(() => coda.postMessage({ type, rid, ...input }, { machine })).catch(e => replies.get(rid)?.reject(new Error(`发送失败：${e?.message ?? e}`)));
  });
}
addEventListener('message', event => {
  const { type, rid, ok, value, error } = event.data ?? {};
  const wait = type === 'reply' ? replies.get(rid) : null;
  if (!wait || (event.machine?.id && event.machine.id !== wait.machine)) return;
  if (ok) wait.resolve(value); else wait.reject(new Error(error));
});

// ---- 读与写 ----
// 每次读（轮询、写后刷新、切换机器）都领一个新代次；回来时已不是最新一次的就丢掉，旧快照不会盖掉新状态。
async function load() {
  const machine = current, mine = ++generation;
  let data = null, error = null;
  reading++;
  try { data = await ask('groupSnapshot', {}, machine); } catch (e) { error = `读取失败：${e?.message ?? e}`; } finally { reading--; }
  if (mine !== generation) return;
  const settled = data ? settle(machine, data, mine) : false;
  const next = JSON.stringify([data, error]);
  ui.loaded = true;
  if (next === seen && !settled) return;
  seen = next;
  if (data) ui.data = data;
  ui.error = error;
  draw();
}
// 一次写：进行中所有按钮都停用；成功返回 true，结果（含失败原因）写在 ui.notice，随后重读一次。
async function act(type, input, done) {
  if (ui.busy) return false;
  ui.busy = true;
  ui.notice = null;
  draw();
  let ok = false;
  try {
    const value = await ask(type, input);
    ui.notice = { kind: 'ok', text: typeof done === 'function' ? done(value) : done };
    ok = true;
  } catch (e) { ui.notice = { kind: 'error', text: e?.timeout ? TIMEOUT : `${e?.message ?? e}` }; }
  ui.busy = false;
  seen = '';
  await load();
  draw();
  return ok;
}
// 新建、改名、邀请、按公钥拉黑、退群的一次写：只锁这一项（进行中全页按钮停用）。回 'ok'、'rejected'（明确拒绝，原因写在原处、草稿不动）、
// 'pending'（没等到回复，记进 pending 等核对）；这一项已在写或待核对时回 null，不重复发。
async function write(op, row, type, input, { raw, ok }) {
  const machine = current, slot = slotOf(machine, op, row), known = new Set(ui.data?.groups.map(info => info.group));
  if (ui.busy || pending.has(slot)) return null;
  Object.assign(ui, { busy: true, writing: slot, notice: null });
  ui.notes.delete(slot);
  draw();
  let result;
  try {
    await ask(type, input, machine);
    result = 'ok';
    ui.notice = { kind: 'ok', text: ok };
  } catch (e) {
    result = e?.timeout ? 'pending' : 'rejected';
    if (e?.timeout) pending.set(slot, { machine, op, row, input, raw, ok, known, after: generation });
    ui.notes.set(slot, { kind: e?.timeout ? 'warn' : 'error', text: e?.timeout ? PENDING : `${e?.message ?? e}` });
  }
  Object.assign(ui, { busy: false, writing: null });
  seen = '';
  await load();
  draw();
  return result;
}
// 待核对的写怎么按快照判：只认这次写本身留下的痕迹。新建看有没有提交前列表里没有的、同名的新群（光有同名的旧群不算）；
// 邀请只在对方已入群时才看得出，看不出就只放开。
const VERIFY = {
  create: (p, data) => data.groups.some(info => info.title === p.input.title && !p.known.has(info.group)),
  rename: (p, data) => data.groups.find(info => info.group === p.row)?.title === p.input.title,
  invite: (p, data) => !!data.groups.find(info => info.group === p.row)?.members.some(one => one.author === p.input.author),
  block: (p, data) => data.blocked.some(one => one.author === p.input.author),
  leave: (p, data) => !data.groups.some(info => info.group === p.row && info.active),
};
const UNSURE = {
  create: p => `刷新后的列表里没有新出现的「${p.input.title}」，没能确认已建成；核对后可再点新建。`,
  rename: p => `刷新后群名还不是「${p.input.title}」，没能确认已改名；可修改后再保存。`,
  invite: () => '列表看不出这次邀请是否已签发（对方同意入群后才会出现在成员里）；确有需要可再邀请。',
  block: () => '刷新后的拉黑名单里没有这把公钥，没能确认已拉黑；可再拉黑。',
  leave: () => '刷新后你仍在这个群里，没能确认已退群；可再退群。',
};
function settle(machine, data, mine) {
  let any = false;
  for (const [slot, p] of pending) {
    if (p.machine !== machine || mine <= p.after) continue;
    pending.delete(slot);
    any = true;
    const done = VERIFY[p.op](p, data);
    if (done) {
      ui.notes.delete(slot);
      ui.notice = { kind: 'ok', text: `${p.ok}${CHECKED}` };
    } else ui.notes.set(slot, { kind: 'error', text: UNSURE[p.op](p) });
    if (p.op === 'create' && done) clearIf(createInput, p.raw);
    if (p.op === 'block' && done) clearIf(blockInput, p.raw);
    if (p.op === 'leave' && done && ui.leaving === p.row) ui.leaving = null;
    // 核对不出的改名稿当作被拒过：失焦不再自动重交，要人点 ✓ 或回车。
    if (p.op === 'rename') renameDraft(`${machine}|${p.row}`, d => { if (d.value !== p.raw) return; if (done) d.value = d.base = p.input.title; else d.rejected = p.raw; });
  }
  return any;
}
// 写成后只清掉还是提交时那份的输入：在途期间又改过的较新输入留着。
function clearIf(input, raw) { if (input.value === raw) input.value = ''; }

// 同意好友申请：向当前这台取最新核验的申请原件，交客户端原生 sealFriendInvite 验签并封邀请（凭据不出客户端），
// 再把封套回交给同一台后端；中途切了机器也只提交给原机器，不动别台的页面状态。无凭据或取消都不丢申请。
async function approveFriend(group, requestId) {
  if (ui.busy) return;
  if (typeof window.coda?.sealFriendInvite !== 'function') return complain(NO_SEAL);
  const machine = current;
  ui.busy = true;
  ui.notice = null;
  draw();
  let notice;
  try {
    const { request } = await ask('friend-request-prepare', { group, requestId }, machine);
    let envelope;
    try { envelope = await window.coda.sealFriendInvite({ machine, request }); } catch (e) {
      if (e?.code === 'not_found') notice = { kind: 'error', text: e.message || NO_CREDENTIAL };
      else if (e?.code === 'canceled') notice = { kind: 'ok', text: '已取消，好友申请仍保留，可稍后再同意。' };
      else notice = { kind: 'error', text: `${e?.message ?? e}` };
    }
    if (envelope) {
      await ask('friend-request-approve', { group, requestId, envelope }, machine);
      notice = { kind: 'ok', text: '已发送加密好友邀请，等待对方自动连接' };
    }
  } catch (e) { notice = { kind: 'error', text: e?.timeout ? TIMEOUT : `${e?.message ?? e}` }; }
  ui.busy = false;
  if (machine === current) {
    ui.notice = notice;
    seen = '';
    await load();
  }
  draw();
}
function switchMachine(id) {
  // 新建、改名等写在途时不切（同意好友申请照旧：它只认发起时那台）。
  if (ui.writing || !machines.some(m => m.id === id) || id === current) return;
  drafts.set(`create|${current}`, createInput.value);
  drafts.set(`block|${current}`, blockInput.value);
  Object.assign(ui, { data: null, error: null, notice: null, loaded: false, open: null, leaving: null });
  ui.choice.clear();
  current = id;
  createInput.value = drafts.get(`create|${id}`) ?? '';
  blockInput.value = drafts.get(`block|${id}`) ?? '';
  seen = '';
  generation++;
  draw();
  load();
}

// ---- 输入框：只建一次，重画时原样放回，不丢正在输入的字；输入不触发重画（重画会让输入框失去焦点），校验在点按钮时做 ----
const createInput = h('input', { type: 'text', placeholder: '群名', autocomplete: 'off', maxlength: '128' });
const blockInput = h('input', { type: 'text', placeholder: 'ed25519:… 公钥', autocomplete: 'off', spellcheck: 'false' });
const flag = (node, name, on) => (on ? node.setAttribute(name, '') : node.removeAttribute(name));

// ---- 群名就地编辑：输入框与 ×/✓ 只建一次，绑在当前机器上展开的那个群（rename.key = 机器|群）----
// 改脏了右侧才露出 ×（取消，同 Esc）与 ✓（保存，同回车）；真正失焦（焦点离开输入框和这两个按钮）时有效脏稿提交一次。
// 不误存：按住 ×/✓ 时不让输入框先失焦（鼠标按下 preventDefault，触屏按住期间不算失焦），重画途中与重画后焦点放回的失焦不算，
// 输入法组字中的回车 / Esc 不算；在写、待核对、被拒后没改过的原稿失焦都不重交。未改、只差首尾空白的不写，空的就地报错。
const renameInput = h('input', { type: 'text', placeholder: '新群名', 'aria-label': '群名', autocomplete: 'off', maxlength: '128' });
const renameNo = h('button', { class: 'btn small quiet icon', type: 'button', 'aria-label': '取消改名', title: '取消改名（Esc）' }, '×');
const renameOk = h('button', { class: 'btn small icon', type: 'button', 'aria-label': '保存群名', title: '保存群名（回车）' }, '✓');
const editing = [renameInput, renameNo, renameOk];
let rename = null, drawing = false, pressing = false;

// 对一份改名草稿 { value, base, rejected } 做改动：绑着的就是输入框，收起了的在 drafts 里（改回未脏就删掉）。
function renameDraft(key, change) {
  if (rename?.key === key) {
    const d = { value: renameInput.value, base: rename.base, rejected: rename.rejected };
    change(d);
    renameInput.value = d.value;
    Object.assign(rename, { base: d.base, rejected: d.rejected });
    return;
  }
  const d = drafts.get(`rename|${key}`);
  if (!d) return;
  change(d);
  if (d.value === d.base) drafts.delete(`rename|${key}`);
}
// 每次重画前：展开的群换了（含换机器、收起）就把旧群没存的脏稿暂存起来、换上新群的；没改过的跟着最新群名走。
function bindRename() {
  const info = ui.open ? ui.data?.groups.find(one => one.group === ui.open && one.active) : null;
  const key = info ? `${current}|${info.group}` : null;
  if (rename?.key !== key) {
    if (rename && renameInput.value !== rename.base) drafts.set(`rename|${rename.key}`, { value: renameInput.value, base: rename.base, rejected: rename.rejected });
    const saved = key ? drafts.get(`rename|${key}`) : null;
    drafts.delete(`rename|${key}`);
    rename = info ? { key, machine: current, group: info.group, base: saved?.base ?? info.title, rejected: saved?.rejected ?? null } : null;
    renameInput.value = saved?.value ?? info?.title ?? '';
  }
  if (rename && renameInput.value === rename.base) renameInput.value = rename.base = info.title;
  syncRename();
}
function syncRename() {
  const slot = rename && slotOf(rename.machine, 'rename', rename.group);
  renameNo.hidden = renameOk.hidden = !rename || renameInput.value === rename.base;
  flag(renameNo, 'disabled', !!rename && (ui.writing === slot || pending.has(slot)));
  flag(renameOk, 'disabled', !rename || !ui.data?.certActive || locked('rename', rename.group));
}
async function saveTitle(how) {
  const r = rename;
  if (!r) return;
  const slot = slotOf(r.machine, 'rename', r.group), info = ui.data?.groups.find(one => one.group === r.group), raw = renameInput.value, title = raw.trim();
  if (raw === r.base || ui.busy || pending.has(slot) || !info?.active || !ui.data.certActive) return;
  if (how === 'blur' && raw === r.rejected) return;
  if (!title) { ui.notes.set(slot, { kind: 'error', text: '群名不能为空' }); return draw(); }
  ui.notes.delete(slot);
  if (title === info.title) { renameInput.value = r.base = info.title; return draw(); }
  const result = await write('rename', r.group, 'groupRename', { group: r.group, title }, { raw, ok: '群名已更新' });
  renameDraft(r.key, d => {
    if (d.value !== raw) return;
    if (result === 'ok') d.value = d.base = title;
    else if (result === 'rejected') d.rejected = raw;
  });
  draw();
}
function cancelTitle() {
  const r = rename;
  if (!r) return;
  const slot = slotOf(r.machine, 'rename', r.group);
  if (ui.writing === slot || pending.has(slot)) return;
  renameInput.value = r.base;
  r.rejected = null;
  ui.notes.delete(slot);
  draw();
}
const leaveEdit = event => {
  if (drawing || pressing || editing.includes(event.relatedTarget) || editing.includes(document.activeElement)) return;
  saveTitle('blur');
};
for (const node of editing) node.addEventListener('blur', leaveEdit);
for (const node of [renameNo, renameOk]) {
  node.addEventListener('mousedown', event => event.preventDefault());
  node.addEventListener('pointerdown', event => { if (event.pointerType !== 'mouse') pressing = true; });
  node.addEventListener('pointercancel', () => { pressing = false; if (!editing.includes(document.activeElement)) saveTitle('blur'); });
}
renameNo.addEventListener('click', () => { pressing = false; cancelTitle(); });
renameOk.addEventListener('click', () => { pressing = false; saveTitle('ok'); });
renameInput.addEventListener('input', syncRename);
renameInput.addEventListener('focus', () => { pressing = false; });
renameInput.addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter') { event.preventDefault(); saveTitle('enter'); }
  if (event.key === 'Escape') { event.preventDefault(); cancelTitle(); }
});

const names = (list, fallback) => list.map(one => one.name || shortAuthor(one.author) || fallback).join('、');
const tail = key => (typeof key === 'string' ? key.slice(-4) : '');
const when = ms => (Number.isFinite(ms) ? new Date(ms).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const button = (label, onclick, { kind = '', disabled = false, aria } = {}) =>
  h('button', { class: `btn small ${kind}`.trim(), type: 'button', disabled, 'aria-label': aria, onclick }, label);
function noteOf(op, row) {
  const note = ui.notes.get(slotOf(current, op, row));
  return note ? h('p', { class: note.kind, role: note.kind === 'error' ? 'alert' : 'status' }, note.text) : null;
}

// ---- 各节 ----
function status(data) {
  return h('section', { class: 'stack' },
    h('div', { class: 'line' },
      machines.length > 1
        ? h('select', { 'aria-label': '选择机器', disabled: ui.busy, onchange: e => switchMachine(e.target.value) },
          machines.map(m => h('option', { value: m.id, selected: m.id === current }, m.name || m.id)))
        : h('span', { class: 'name' }, machines.find(m => m.id === current)?.name || current),
      h('button', { class: 'btn small quiet', type: 'button', disabled: ui.busy, onclick: () => { seen = ''; load(); } }, '刷新'),
      data ? h('span', { class: `badge ${data.certActive ? 'ok' : 'off'}` }, data.certActive ? '个人证书有效' : '个人证书未生效') : null,
      data && !data.provideSessions ? h('span', { class: 'badge' }, '未投影成会话') : null),
    data?.root === null ? h('p', { class: 'warn' }, NO_IDENTITY) : data && !data.certActive ? h('p', { class: 'warn' }, NO_CERT) : null,
    ui.error ? h('p', { class: 'error' }, ui.error) : null,
    ui.notice ? h('p', { class: ui.notice.kind === 'ok' ? 'hint' : 'error' }, ui.notice.text) : null);
}

function invites(data) {
  if (!data.pendingInvites.length) return null;
  return h('section', {},
    h('h2', { class: 'sec' }, '待处理的群邀请', h('span', { class: 'count' }, String(data.pendingInvites.length))),
    h('ul', { class: 'cards' }, data.pendingInvites.map(one => h('li', { class: 'card' },
      h('div', { class: 'name' }, one.title),
      h('div', { class: 'hint' }, `邀请人：${one.inviter.name || shortAuthor(one.inviter.author)} · 机器 …${tail(one.inviter.machine)}`),
      h('p', { class: 'hint' }, HISTORY_HINT),
      h('div', { class: 'line' },
        button('同意加入（签 join）', () => act('groupAcceptInvite', { group: one.group }, '已加入群聊'), { disabled: ui.busy || !data.certActive }),
        button('拒绝', () => act('groupDeclineInvite', { group: one.group }, '已拒绝邀请'), { kind: 'quiet', disabled: ui.busy }))))));
}

const LINK = { ready: '直连可达', pending: '查名片中', no_card: '待同步名片', none: '非直连' };
const FRIEND = { friend: '已互为好友', no_inbox_key: '等待对方同步收件密钥', outgoing: '已发送申请，等待对方同意', connecting: '正在建立直连…',
  invited: '已同意，等待对方连接', incoming: '对方申请加你', expired: '申请已过期', conflict: '直连通道冲突，没有建立好友' };
const SENT = { already_friend: '你们已经是好友', incoming_pending: '对方已先申请加你，请在「收到的好友申请」里同意', outgoing: '已有一条申请在等待对方同意' };
function sendRequest(info, member) {
  return act('friend-request-send', { group: info.group, targetAuthor: member.author }, value => SENT[value.result.status] ?? '好友申请已发出，等待对方同意');
}
function friendLine(data, info, member) {
  const state = member.friend;
  if (!info.active || member.self || member.blocked || !state) return null;
  const off = ui.busy || !data.certActive;
  return h('div', { class: 'line friend' },
    FRIEND[state.status] ? h('span', { class: `badge${state.status === 'friend' ? ' ok' : state.status === 'conflict' ? ' off' : ''}` }, FRIEND[state.status]) : null,
    state.status === 'none' ? button('加好友', () => sendRequest(info, member), { disabled: off }) : null,
    state.status === 'expired' || state.status === 'conflict' ? button('重新发起', () => sendRequest(info, member), { disabled: off }) : null,
    state.status === 'incoming' ? button('同意加好友', () => approveFriend(state.group ?? info.group, state.requestId), { disabled: off }) : null,
    state.status === 'conflict' && state.error ? h('span', { class: 'hint' }, state.error) : null);
}
function members(data, info) {
  return info.members.map(member => {
    const peers = info.neighbors[member.author];
    return h('div', { class: 'member' },
      h('div', { class: 'line' },
        h('span', { class: 'name' }, member.name || shortAuthor(member.author)),
        member.self ? h('span', { class: 'badge ok' }, '我') : null,
        info.active && !member.self ? h('span', { class: `badge${member.link === 'ready' ? ' ok' : ''}` }, LINK[member.link]) : null,
        member.blocked ? h('span', { class: 'badge off' }, '已拉黑') : null,
        h('span', { class: 'spacer' }),
        member.self || member.blocked ? null : button('拉黑', () => act('groupBlock', { author: member.author }, '已拉黑'), { kind: 'danger', disabled: ui.busy })),
      h('div', { class: 'hint mono' }, `${shortAuthor(member.author)} · 机器 …${tail(member.machine)}`),
      friendLine(data, info, member),
      peers ? h('div', { class: 'hint' }, peers.length ? `公布的群内邻居：${names(peers)}` : '没有公布群内邻居') : null);
  });
}

function requests(data) {
  const list = data.groups.filter(info => info.active).flatMap(info => (info.incoming ?? []).map(one => ({ info, one })));
  if (!list.length) return null;
  return h('section', {},
    h('h2', { class: 'sec' }, '收到的好友申请', h('span', { class: 'count' }, String(list.length))),
    h('ul', { class: 'cards' }, list.map(({ info, one }) => h('li', { class: 'card' },
      h('div', { class: 'name' }, one.name || shortAuthor(one.requester)),
      h('div', { class: 'hint mono' }, shortAuthor(one.requester)),
      h('div', { class: 'hint' }, `来自群「${info.title}」· 有效至 ${when(one.expires)}`),
      h('div', { class: 'line' },
        button('同意加好友', () => approveFriend(info.group, one.requestId), { disabled: ui.busy || !data.certActive }),
        button('忽略', () => act('friend-request-dismiss', { group: info.group, requestId: one.requestId },
          value => (value.result?.dismissed === false ? '这条好友申请已在别处处理，已刷新为最新状态' : '已忽略该好友申请')), { kind: 'quiet', disabled: ui.busy }))))));
}

function inviting(data, info) {
  const taken = new Set(info.members.map(member => member.author));
  const options = data.friends.filter(one => !taken.has(one.author));
  if (!options.length) return h('p', { class: 'hint' }, '没有可邀请的直连好友。');
  const key = one => `${one.author}|${one.machine}|${one.channel}`;
  // 点按钮时再按下拉框当前的选择找人，不用上次画页面时的。
  const picked = () => options.find(one => key(one) === ui.choice.get(info.group)) ?? options[0];
  const off = locked('invite', info.group);
  return h('div', { class: 'line' },
    h('select', { 'aria-label': '邀请的好友', disabled: off, onchange: e => ui.choice.set(info.group, e.target.value) },
      options.map(one => h('option', { value: key(one), selected: one === picked() }, `${one.name || shortAuthor(one.author)} · 机器 …${tail(one.machine)}`))),
    button('取消', () => { ui.choice.delete(info.group); ui.notes.delete(slotOf(current, 'invite', info.group)); draw(); }, { kind: 'quiet', aria: '取消邀请', disabled: off }),
    button('邀请入群', () => {
      const { author, machine, channel, scope } = picked();
      return write('invite', info.group, 'groupInvite', { group: info.group, author, machine, channel, scope }, { ok: '邀请已签发，正在投递给对方；对方暂时不可达时会自动补投' });
    }, { disabled: off || !data.certActive }));
}

async function leave(group) {
  if (await write('leave', group, 'groupLeave', { group }, { ok: '已退出群聊' }) === 'ok' && ui.leaving === group) ui.leaving = null;
  draw();
}
function detail(data, info) {
  const editable = info.active && data.certActive, off = locked('leave', info.group);
  return h('div', { class: 'stack' },
    info.active ? null : h('p', { class: 'hint' }, '你已不在这个群里，只能查看历史消息。'),
    info.active ? [h('div', { class: 'line' }, renameInput, renameNo, renameOk), noteOf('rename', info.group)] : null,
    h('h3', { class: 'sec' }, '成员', h('span', { class: 'count' }, String(info.members.length))),
    members(data, info),
    info.active ? [h('h3', { class: 'sec' }, '邀请好友入群'), inviting(data, info), noteOf('invite', info.group)] : null,
    ui.leaving === info.group
      ? h('div', { class: 'confirm' }, h('span', {}, LEAVE_HINT),
        h('div', { class: 'line' },
          button('取消', () => { ui.leaving = null; draw(); }, { kind: 'quiet', aria: '取消退群', disabled: ui.busy }),
          button('确认退群', () => leave(info.group), { kind: 'danger', disabled: off || !editable })))
      : info.active ? button('退出群聊', () => { ui.leaving = info.group; draw(); }, { kind: 'danger', disabled: off || !data.certActive }) : null,
    noteOf('leave', info.group));
}

function complain(text) { ui.notice = { kind: 'error', text }; draw(); }
// 新建、按公钥拉黑的就地错误；取消清掉这一项的输入与错误（待核对时不清）。
const problem = (op, text) => { ui.notes.set(slotOf(current, op), { kind: 'error', text }); draw(); };
const clearDraft = (op, input) => { input.value = ''; ui.notes.delete(slotOf(current, op)); draw(); };
async function create() {
  const raw = createInput.value, title = raw.trim();
  if (!title) return problem('create', '请输入群名');
  if (await write('create', '', 'groupCreate', { title }, { raw, ok: '群聊已创建' }) === 'ok') clearIf(createInput, raw);
  draw();
}
async function blockKey() {
  const raw = blockInput.value, author = raw.trim();
  if (!isAuthor(author)) return problem('block', '公钥须形如 ed25519:… 加 64 位十六进制');
  if (await write('block', '', 'groupBlock', { author }, { raw, ok: '已拉黑' }) === 'ok') clearIf(blockInput, raw);
  draw();
}
function groups(data) {
  return h('section', {},
    h('h2', { class: 'sec' }, '我的群聊', h('span', { class: 'count' }, String(data.groups.length))),
    h('div', { class: 'line' }, createInput,
      button('取消', () => clearDraft('create', createInput), { kind: 'quiet', aria: '取消新建群聊', disabled: locked('create') }),
      button('新建群聊', create, { disabled: locked('create') || !data.certActive })),
    noteOf('create'),
    data.groups.length
      ? h('ul', { class: 'cards' }, data.groups.map(info => h('li', { class: 'card' },
        // 写在途时不收起、不换展开的群：在途那一项的确认与草稿留在原处。
        h('button', { class: 'head', type: 'button', disabled: ui.busy, 'aria-expanded': String(ui.open === info.group),
          onclick: () => { if (ui.busy) return; ui.open = ui.open === info.group ? null : info.group; ui.leaving = null; draw(); } },
        h('span', { class: 'name' }, info.title), info.active ? null : h('span', { class: 'badge' }, '已退群（只读历史）'),
        h('span', { class: 'spacer' }), h('span', { class: 'badge' }, `${info.members.length} 人`)),
        ui.open === info.group ? detail(data, info) : null)))
      : h('p', { class: 'empty' }, '还没有群聊。'));
}

function blocklist(data) {
  return h('section', {},
    h('h2', { class: 'sec' }, '拉黑名单', h('span', { class: 'count' }, String(data.blocked.length))),
    h('p', { class: 'hint' }, BLOCK_HINT),
    h('div', { class: 'line' }, blockInput,
      button('取消', () => clearDraft('block', blockInput), { kind: 'quiet', aria: '取消按公钥拉黑', disabled: locked('block') }),
      button('按公钥拉黑', blockKey, { disabled: locked('block') })),
    noteOf('block'),
    data.blocked.length
      ? h('ul', { class: 'cards' }, data.blocked.map(one => h('li', { class: 'card' },
        h('div', { class: 'line' }, h('span', { class: 'name' }, one.name || shortAuthor(one.author)), h('span', { class: 'spacer' }),
          button('解除拉黑', () => act('groupUnblock', { author: one.author }, '已解除拉黑'), { kind: 'quiet', disabled: ui.busy })),
        h('div', { class: 'hint mono' }, `${one.author}${when(one.since) ? ` · ${when(one.since)} 拉黑` : ''}`))))
      : h('p', { class: 'empty' }, '没有被拉黑的公钥。'));
}

const page = h('div', { class: 'page' });
function draw() {
  const data = ui.data, focused = [createInput, blockInput, ...editing].find(node => node === document.activeElement);
  drawing = true;
  try {
    bindRename();
    fill(page, status(data), data ? [invites(data), requests(data), groups(data), blocklist(data)] : ui.loaded ? null : h('p', { class: 'hint' }, '正在读取…'));
    focused?.focus();
  } finally { drawing = false; }
}
root.replaceChildren(page);
draw();

try { coda.header?.({ text: '群聊' })?.catch?.(() => {}); } catch {}
load();
// 自动轮询遇到还没回来的读取就跳过：不然慢响应每次都被新一轮作废，页面永远不更新。
setInterval(() => { if (!ui.busy && !reading) load(); }, POLL_MS);
