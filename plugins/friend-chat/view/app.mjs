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

const machines = (Array.isArray(coda.machines) && coda.machines.length ? coda.machines : [coda.machine]).filter(m => typeof m?.id === 'string' && m.id);
// 从好友页带目标机器打开时 coda.machine 就是它。
let current = machines.find(m => m.id === coda.machine?.id)?.id ?? machines[0]?.id;
const ui = { data: null, error: null, notice: null, busy: false, loaded: false, open: null, renaming: null, leaving: null, choice: new Map() };
let seen = '', generation = 0, reading = 0;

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
  const next = JSON.stringify([data, error]);
  ui.loaded = true;
  if (next === seen) return;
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
  if (!machines.some(m => m.id === id) || id === current) return;
  Object.assign(ui, { data: null, error: null, notice: null, loaded: false, open: null, renaming: null, leaving: null });
  ui.choice.clear();
  current = id;
  seen = '';
  generation++;
  draw();
  load();
}

// ---- 输入框：只建一次，重画时原样放回，不丢正在输入的字；输入不触发重画（重画会让输入框失去焦点），校验在点按钮时做 ----
const createInput = h('input', { type: 'text', placeholder: '群名', autocomplete: 'off', maxlength: '128' });
const renameInput = h('input', { type: 'text', placeholder: '新群名', autocomplete: 'off', maxlength: '128' });
const blockInput = h('input', { type: 'text', placeholder: 'ed25519:… 公钥', autocomplete: 'off', spellcheck: 'false' });
const names = (list, fallback) => list.map(one => one.name || shortAuthor(one.author) || fallback).join('、');
const tail = key => (typeof key === 'string' ? key.slice(-4) : '');
const when = ms => (Number.isFinite(ms) ? new Date(ms).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const button = (label, onclick, { kind = '', disabled = false } = {}) =>
  h('button', { class: `btn small ${kind}`.trim(), type: 'button', disabled, onclick }, label);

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
  return h('div', { class: 'line' },
    h('select', { 'aria-label': '邀请的好友', disabled: ui.busy, onchange: e => ui.choice.set(info.group, e.target.value) },
      options.map(one => h('option', { value: key(one), selected: one === picked() }, `${one.name || shortAuthor(one.author)} · 机器 …${tail(one.machine)}`))),
    button('邀请入群', () => {
      const { author, machine, channel, scope } = picked();
      return act('groupInvite', { group: info.group, author, machine, channel, scope }, '邀请已签发，正在投递给对方；对方暂时不可达时会自动补投');
    }, { disabled: ui.busy || !data.certActive }));
}

function detail(data, info) {
  const editable = info.active && data.certActive;
  return h('div', { class: 'stack' },
    info.active ? null : h('p', { class: 'hint' }, '你已不在这个群里，只能查看历史消息。'),
    ui.renaming === info.group
      ? h('div', { class: 'line' }, renameInput,
        button('保存', async () => { if (await act('groupRename', { group: info.group, title: renameInput.value }, '群名已更新')) ui.renaming = null; draw(); }, { disabled: ui.busy || !editable }),
        button('取消', () => { ui.renaming = null; draw(); }, { kind: 'quiet', disabled: ui.busy }))
      : button('改名', () => { renameInput.value = info.title; ui.renaming = info.group; draw(); }, { kind: 'quiet', disabled: ui.busy || !editable }),
    h('h3', { class: 'sec' }, '成员', h('span', { class: 'count' }, String(info.members.length))),
    members(data, info),
    info.active ? [h('h3', { class: 'sec' }, '邀请好友入群'), inviting(data, info)] : null,
    ui.leaving === info.group
      ? h('div', { class: 'confirm' }, h('span', {}, LEAVE_HINT),
        h('div', { class: 'line' },
          button('确认退群', async () => { if (await act('groupLeave', { group: info.group }, '已退出群聊')) ui.leaving = null; draw(); }, { kind: 'danger', disabled: ui.busy || !editable }),
          button('取消', () => { ui.leaving = null; draw(); }, { kind: 'quiet', disabled: ui.busy })))
      : info.active ? button('退出群聊', () => { ui.leaving = info.group; draw(); }, { kind: 'danger', disabled: ui.busy || !data.certActive }) : null);
}

function complain(text) { ui.notice = { kind: 'error', text }; draw(); }
function groups(data) {
  return h('section', {},
    h('h2', { class: 'sec' }, '我的群聊', h('span', { class: 'count' }, String(data.groups.length))),
    h('div', { class: 'line' }, createInput,
      button('新建群聊', async () => {
        const title = createInput.value.trim();
        if (!title) return complain('请输入群名');
        if (await act('groupCreate', { title }, '群聊已创建')) createInput.value = '';
        draw();
      }, { disabled: ui.busy || !data.certActive })),
    data.groups.length
      ? h('ul', { class: 'cards' }, data.groups.map(info => h('li', { class: 'card' },
        h('button', { class: 'head', type: 'button', 'aria-expanded': String(ui.open === info.group),
          onclick: () => { ui.open = ui.open === info.group ? null : info.group; ui.renaming = ui.leaving = null; draw(); } },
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
      button('按公钥拉黑', async () => {
        const author = blockInput.value.trim();
        if (!isAuthor(author)) return complain('公钥须形如 ed25519:… 加 64 位十六进制');
        if (await act('groupBlock', { author }, '已拉黑')) blockInput.value = '';
        draw();
      }, { disabled: ui.busy })),
    data.blocked.length
      ? h('ul', { class: 'cards' }, data.blocked.map(one => h('li', { class: 'card' },
        h('div', { class: 'line' }, h('span', { class: 'name' }, one.name || shortAuthor(one.author)), h('span', { class: 'spacer' }),
          button('解除拉黑', () => act('groupUnblock', { author: one.author }, '已解除拉黑'), { kind: 'quiet', disabled: ui.busy })),
        h('div', { class: 'hint mono' }, `${one.author}${when(one.since) ? ` · ${when(one.since)} 拉黑` : ''}`))))
      : h('p', { class: 'empty' }, '没有被拉黑的公钥。'));
}

const page = h('div', { class: 'page' });
function draw() {
  const data = ui.data, focused = [createInput, renameInput, blockInput].find(node => node === document.activeElement);
  fill(page, status(data), data ? [invites(data), requests(data), groups(data), blocklist(data)] : ui.loaded ? null : h('p', { class: 'hint' }, '正在读取…'));
  focused?.focus();
}
root.replaceChildren(page);
draw();

try { coda.header?.({ text: '群聊' })?.catch?.(() => {}); } catch {}
load();
// 自动轮询遇到还没回来的读取就跳过：不然慢响应每次都被新一轮作废，页面永远不更新。
setInterval(() => { if (!ui.busy && !reading) load(); }, POLL_MS);
