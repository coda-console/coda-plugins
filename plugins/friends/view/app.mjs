// 好友页：各台电脑的 Accord 身份（Hero）、按电脑分节的好友列表与详情、添加好友。目录聚合视图（清单 directoryViews）。
// 读：一个不带 machine 的 coda.watch 读目录里各台模块写下的 friends/machine@1（本机 Accord 身份与好友摘要，lib/machine-record.mjs），先读齐一次再画，
// 按条目的 owner 对到视图里的成员（lib/view-members.mjs）；身份按公钥归组、好友按电脑分节；离线的电脑照样显示它最后写下的，并标出离线（看 coda/machine@1 的 offline）；
// 没有这条记录的成员不出节。写：添加好友、互认、移除等（coda/accord@1 的 accept、handshake、remove）都带 { machine } 发往它所在的那一台，那台离线时失败并写出原因。
// 「共享」（授给好友的、好友授给本机的远程执行、最近的操作）经 postMessage(…, { machine }) 问各台的模块。
// 「借给 TA 的 Agent」（出借端的 Agent 授权行：授出、撤销、状态）同样问详情所在那台的模块；状态都由模块的 agents.list 给，详情开着时每隔几秒重读一次。
// 授出与修改只填展示名（历史授权的轮次额度只读显示，改名不动它），好友默认能读脱敏的剩余套餐额度；「借入的 Agent」读详情所在那台模块的 borrowed.list / borrowed.refresh（脱敏额度的缓存，与资源看板同一份），不碰隐私字段。
// 红包：身份卡（几台时是各节）上的「发红包」在那台电脑上发本机原生 Agent 或转发它借入的 Agent 的红包（packets.*），出分享码与二维码、列出发过的并可收回；
// 领红包只由客户端带 args.claimPacket（初次打开的 coda.args 或之后的 context）打开确认弹层，页内没有手动领取的入口；确认前只做验签预览，
// 几台电脑时须选定领到哪一台（分属几个身份时不预选，第一次提交后锁定那个身份），确认领到后回 completePacketClaim('claimed')，取消或关闭回 'cancelled'；
// 回执送到了才算这张完成、才换排着的下一张（先来先弹），没送到的留着同一个结果给人重试。
// 网络节点（friendNodes / removeFriendNode，试用）：分节标题行的入口打开抽屉，列出入了网却没完成互认的残留节点，删除由客户端弹确认框；
// 移除好友后留在网络里的节点（status.networkRemovals）显示在分节里，用户点「重试」才读、才删，页面不会自己调用。
// 昵称、头像都由 Accord 公钥推出（WebView 标准库 coda-view://lib/v1/accord.js、avatar.mjs），没有可编辑的名片；
// 昵称的统一样式（曜金、铂银、寒霜尾号）由 accord-name.mjs 异步接入，旧版客户端没有时照旧显示普通文字。
// 节点名等外来数据一律用 textContent / DOM API 渲染，从不拼 HTML 字符串。
import { identityTitles, isAuthor, shortAuthor } from 'coda-view://lib/v1/accord.js';
import { accordStatusSummary, resolveAvatar } from '../lib/avatar.mjs';
import { encodeInvite, parseInvite } from '../lib/friends.mjs';
import { MICRO_USD, alignPacketBudget } from '../lib/packet-budget.mjs';
import { applyEntry, applyOffline, friendSections, identities, listMembers, memberOf, memberTitles } from '../lib/view-members.mjs';
import { accordName, loadAccordName } from './accord-name.mjs';
import { fill, h, identiconSvg, svg } from './dom.mjs';
import qrcode from './vendor/qrcode.mjs';

const ACCORD = 'coda/accord@1', LOCAL = { kind: ACCORD, id: 'local' };
const MACHINE_RECORD = 'friends/machine@1', MACHINE = 'coda/machine@1';
const coda = window.coda;
const root = document.getElementById('root');
const STATUS_TEXT = { bound: '已互认', pending: '待互认', conflict: '密钥冲突' };
const MACHINE_KIND = 'remote-exec/machine@1';
const RECOVER_MS = 3000;
const OFFLINE_HINT = '这台电脑离线，显示的是它最后一次写下的身份与好友；添加、互认、移除等操作要等它回来才能做。';
const OFFLINE_POLL_MS = 30_000;
// 详情开着时重读 Agent 授权行的间隔：「使用中」跟着桥上的连接出现、消失。
const LEND_POLL_MS = 5000;
// 结果不明的撤销：连续读到这么多遍有效列表、授权仍可用，就不再自动重发。
const REVOKE_RETRIES = 3;
// 结果不明的授予：连续读到这么多遍有效列表、里面都没有这条授权，就回滚这一行，允许重试（持有方对同一目标的授予幂等）。
const GRANT_CONFIRMS = 3;
// 仅限目录的授予、改范围要先到目标机探测（持有方最长等 30 秒）：页面多等一会儿再算没有回应。
const PROBE_WAIT_MS = 45_000;

// 视图里的每台电脑（成员在页面生命周期内不变）各存一份数据；没有 friends/machine@1 记录的 `loaded` 为 false，不出节。
// 节点的名字、忙碌、错误、已收回按（电脑, 控制服务器节点 ID）记在 m.fn 里，不与好友行的 state.busy / state.notice 混用（那两个按 Accord 的 node 记）。
const members = listMembers(coda).map(m => ({ ...m, entry: null, author: null, friends: [], loaded: false, fn: { names: new Map(), done: new Set(), busy: new Set(), errors: new Map(), readErrors: new Map(), blocks: new Map(), noCreds: false } }));
const multi = members.length > 1;
let firstRead = false, loadError = null;   // firstRead：第一次读完（成功或失败）才画，之后记录变了才重画
const state = { busy: new Set(), notice: new Map(), heroNotice: new Map(), groupNotice: new Map(), detail: null, removing: null, menu: null };
let netBusy = false, netView = null; // 同一页同一时间只有一个好友节点操作在途；netView 是开着的抽屉里读到的内容
const via = m => ({ machine: m.id });
const rowKey = (m, node) => `${m.id}\u0000${node}`;
function say(target, text, kind = 'hint') { target.className = kind; target.textContent = text; }

// ---- 共享：经各台的模块读写那台本机的持有方、调用方 ----
const pendingReplies = new Map();
let counter = 0;
// `late`：等不到回应时也不丢这条回复，晚到了就交给它（授予这类不能重发的写操作用）。
function ask(m, type, input = {}, late, wait = 10_000) {
  const rid = `n${++counter}`;
  return new Promise((resolve, reject) => {
    const settle = fn => v => { clearTimeout(timer); pendingReplies.delete(rid); fn(v); };
    const timer = setTimeout(() => {
      if (late) pendingReplies.get(rid).late = late; else pendingReplies.delete(rid);
      reject(new Error('模块没有回应'));
    }, wait);
    pendingReplies.set(rid, { machine: m.id, resolve: settle(resolve), reject: settle(reject) });
    Promise.resolve().then(() => coda.postMessage({ type, rid, ...input }, via(m))).catch(error => pendingReplies.get(rid)?.reject(Object.assign(new Error(`发送失败：${error?.message ?? error}`), { refused: true })));
  });
}
addEventListener('message', event => {
  const { type, rid, ok, value, error, effects, code } = event.data ?? {};
  const wait = type === 'reply' ? pendingReplies.get(rid) : null;
  if (!wait || (event.machine?.id && event.machine.id !== wait.machine)) return;
  // refused：确认什么也没写——模块明确回了错误且 effects 为 none，或消息根本没发出去（postMessage 抛错）；别的错误、超时都是结果不明。
  const failure = Object.assign(new Error(error), { refused: effects === 'none', code });
  if (wait.late) { pendingReplies.delete(rid); wait.late(ok ? { value } : { failure }); } else if (ok) wait.resolve(value); else wait.reject(failure);
});

// ---- 读目录里各台的 friends/machine@1 ----
// 条目没了（DELETED）当这台没有记录。记录里的好友表一变，已成功移除而等推送确认的通道就可以清理了。
function onChange({ type, entry }) {
  const m = memberOf(members, entry?.owner);
  if (!m) return;
  applyEntry(m, type === 'DELETED' ? null : entry);
  for (const one of gone) {
    if (one.m !== m || m.friends.some(f => f.node === one.node)) continue;
    gone.delete(one); state.busy.delete(one.key); state.notice.delete(one.key);
  }
  if (firstRead) draw();
}
// 哪几台离线：只有 coda/machine@1 的 offline 说得出，它到点不推送，所以打开时读一次，之后隔一会儿再读；读不到就都当在线。
async function readOffline() {
  try { return applyOffline(members, await coda.list(MACHINE)); } catch { return false; }
}
async function start() {
  await Promise.all([
    Promise.resolve(coda.watch(MACHINE_RECORD, onChange)).catch(e => { loadError = `读不到好友信息：${e.message}`; }),
    readOffline(),
  ]);
  firstRead = true;
  draw();
  setInterval(async () => { if (await readOffline()) draw(); }, OFFLINE_POLL_MS);
  setInterval(() => { const m = state.detail?.member; if (m && state.detail.author) { readAgents(m); readBorrowed(m, false); } }, LEND_POLL_MS);
}

// ---- 头像 ----
// 按 resolveAvatar 的描述画头像：公钥的几何纹，没有公钥时取首字。
function avatar(desc, size) {
  const node = h('span', { 'aria-hidden': 'true', class: `av ${size} k-${desc.kind}` });
  if (desc.kind === 'identicon') node.replaceChildren(identiconSvg(desc.grid)); else node.textContent = desc.text;
  return node;
}
const rowAvatar = row => resolveAvatar({ author: row.author, name: row.title });

// ---- 弹层：宽屏居中模态，窄屏底部抽屉；同一时间只开一个 ----
let openDialog = null;
function makeDialog({ title, close: closeLabel, onClose, cancel = () => closeDialog() }) {
  const heading = h('h3', {}, title), body = h('div', { class: 'dlg-body' });
  const panel = h('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true' }, h('div', { class: 'grabber', 'aria-hidden': 'true' }),
    h('div', { class: 'dlg-head' }, heading, h('button', { class: 'btn quiet small', type: 'button', onclick: () => cancel() }, closeLabel)),
    body);
  const scrim = h('div', { class: 'scrim', onclick: e => { if (e.target === scrim) cancel(); } }, panel);
  scrim.hidden = true;
  return { scrim, heading, body, onClose };
}
function showDialog(dialog) {
  if (openDialog && openDialog !== dialog) closeDialog();
  dialog.scrim.hidden = false;
  openDialog = dialog;
  coda.scroll?.(false)?.catch(() => {});
}
function closeDialog() {
  const dialog = openDialog;
  if (!dialog) return;
  openDialog = null;
  dialog.scrim.hidden = true;
  dialog.onClose?.();
  // 排着的领红包等这一轮关弹层（含被别的弹层顶掉）走完再看：那时没有别的弹层开着才弹。
  queueMicrotask(flushClaim);
  coda.scroll?.(true)?.catch(() => {});
}
// Escape 一次收一层：授予选择框，再是行尾菜单，再是弹层。
addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (picker.ctx) cancelPicker();
  else if (state.menu) { state.menu = null; draw(); }
  else if (openDialog && !claimBusy()) closeDialog();
});
addEventListener('click', () => { if (state.menu) { state.menu = null; draw(); } });

// ---- 本机身份：每个身份一张 Hero ----
// 只有一台电脑时，Hero 上带这台的状态条和「添加好友」；几台时这两样都在各自的节里。
const CERT = {
  active: { dot: 'ok-dot', text: '可发布' },
  needs_cert: { dot: 'warn-dot', text: '需要证书', sub: '需绑定或续期代签证书：前往客户端「设置 › 身份」处理' },
  no_identity: { dot: 'off-dot', text: '未建身份', sub: '前往客户端「设置 › 身份」创建' },
};
const formatTime = ms => new Date(ms).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
function tile(label, value, sub, dot) {
  return h('div', { class: 'tile' }, h('span', { class: 'tile-k' }, label), h('span', { class: 'tile-v' }, dot ? h('span', { class: `dot ${dot}` }) : null, value), sub);
}
// 一台电脑的好友数与证书状态。
function statusTiles(m, rows) {
  const summary = accordStatusSummary(m.entry, rows), { bound, pending, conflict, total } = summary.friends, cert = CERT[summary.cert];
  const sub = summary.cert === 'active' ? (summary.certUntil ? `证书有效至 ${formatTime(summary.certUntil)}` : '可正常发布记录') : cert.sub;
  return h('div', { class: 'bento' },
    tile('好友', `${bound} 位已互认`, h('span', { class: 'tile-s' },
      conflict ? h('span', { class: 'badge conflict' }, `${conflict} 冲突`) : null,
      pending ? h('span', { class: 'badge pending' }, `${pending} 待互认`) : null,
      conflict || pending ? null : total ? '全部已互认' : '还没有好友')),
    tile('身份', cert.text, h('span', { class: 'tile-s' }, sub), cert.dot));
}
function drawHero(id, sections, titles) {
  const { author, signer } = id, ready = Boolean(signer);
  const summary = accordStatusSummary(signer?.entry, []);
  const notice = state.heroNotice.get(author ?? '');
  const name = author ? titles.get(author) : ready ? '未建身份' : '读不到身份';
  const single = !multi && sections[0];
  return h('section', { class: 'hero' },
    h('div', { class: 'banner' }, h('div', { class: 'banner-acts' },
      single ? [h('button', { class: 'pill', type: 'button', onclick: () => openGroups(single.member) }, '群聊'),
        h('button', { class: 'pill', type: 'button', onclick: () => openPackets(single.member) }, '发红包'),
        h('button', { class: 'pill strong', type: 'button', onclick: () => openInvite(single.member) }, '添加好友')] : null)),
    h('div', { class: 'hero-body' },
      h('div', { class: 'hero-id' },
        h('span', { class: 'av-ring' }, avatar(resolveAvatar({ author, name }), 'lg')),
        h('div', { class: 'hero-names' }, h('div', { class: 'name-line' }, h('h2', { class: 'hero-name selectable' }, accordName({ author, title: name })), h('span', { class: 'tag' }, '我的身份')),
          h('button', { class: 'fp mono', type: 'button', disabled: !author, title: author ? '复制完整公钥' : '', onclick: () => copyKey(author),
          }, author ? `ed25519:${summary.short}… · 复制` : !ready ? '读不到公钥' : summary.cert === 'no_identity' ? '未建身份' : '未取得公钥'))),
      !author && ready ? h('p', { class: 'hint' }, '这台电脑还没有 Accord 身份：前往客户端「设置 › 身份」创建后，好友才能认出你。') : null,
      loadError ? h('p', { class: 'error selectable' }, loadError) : null,
      single?.offline ? h('p', { class: 'hint' }, OFFLINE_HINT) : null,
      notice ? h('p', { class: notice.kind }, notice.text) : null,
      single && state.groupNotice.has(single.member.id) ? h('p', { class: 'error' }, state.groupNotice.get(single.member.id)) : null,
      single ? statusTiles(single.member, single.rows) : null));
}
// 群管理页由好友对话插件提供，在这台电脑上打开；没装或打不开时在这台电脑的身份卡 / 分节里写出原因。
async function openGroups(m) {
  try { await coda.open({ plugin: 'friend-chat', view: 'groups' }, via(m)); state.groupNotice.delete(m.id); }
  catch (e) { state.groupNotice.set(m.id, `打不开群聊页（需要安装好友对话插件）：${e?.message ?? e}`); }
  draw();
}
async function copyKey(author) {
  try { await coda.copy(author); state.heroNotice.set(author, { kind: 'ok', text: '公钥已复制' }); } catch (e) { state.heroNotice.set(author, { kind: 'error', text: `复制失败：${e.message}` }); }
  draw();
}

// ---- 添加好友 ----
// 弹层分「邀请对方」「接受邀请」两页，切换时各自的状态保留。邀请码是凭据：生成的只放在 generated.code 里显示，
// 识别出的放在 accept.parsed 里，都不进 setState、存储或日志；生成的和识别出的都随弹层关闭、换目标电脑清掉，识别出的在交给 accept 时也清掉。
const invite = { target: null, tab: 'invite', message: h('p', { class: 'hint' }) };
invite.dialog = makeDialog({ title: '添加好友', close: '关闭', onClose: resetInvite });
const TABS = [['invite', '邀请对方'], ['accept', '接受邀请']];
const tabButtons = TABS.map(([id, label]) => h('button', { type: 'button', role: 'tab', onclick: () => showTab(id) }, label));
const panes = { invite: h('section', { class: 'pane' }), accept: h('section', { class: 'pane' }) };
function showTab(id) {
  invite.tab = id;
  TABS.forEach(([name], i) => {
    tabButtons[i].className = name === id ? 'on' : '';
    tabButtons[i].setAttribute('aria-selected', String(name === id));
    panes[name].hidden = name !== id;
  });
}
// 接受邀请和随后的互认都发给打开它的那一节的电脑。
function openInvite(m) {
  if (invite.target !== m) { say(invite.message, ''); resetInvite(); }
  invite.target = m;
  invite.dialog.heading.textContent = multi ? `添加好友 · ${m.name}` : '添加好友';
  showDialog(invite.dialog);
}
const inviterTitle = author => memberTitles(members).get(author) ?? identityTitles([author]).get(author);
// 头像加名字（几何纹头像由公钥推出；没有公钥的旧邀请写「对方」）。
const personView = (author, name, ...more) => h('div', { class: 'person' }, avatar(resolveAvatar({ author, name }), 'lg'), h('div', { class: 'person-info' }, h('div', { class: 'nm' }, accordName({ author, title: name })), ...more));

// 「邀请对方」：生成 coda.inviteFriend 的邀请，编成一行邀请码，配二维码。
const generated = { state: 'idle', code: '', author: null, error: '', copied: false, copyError: '', token: 0, timer: 0 };
const generate = { button: h('button', { class: 'btn', type: 'button', onclick: generateInvite }, '生成邀请码'), view: h('div', { class: 'stack', role: 'status', 'aria-live': 'polite' }) };
const canInvite = () => typeof coda.inviteFriend === 'function';
const VALID = '24 小时内有效，只能用一次';
function qrSvg(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount(), edge = count + 8;
  let path = '';
  for (let r = 0; r < count; r++) for (let c = 0; c < count; c++) if (qr.isDark(r, c)) path += `M${c} ${r}h1v1h-1z`;
  return svg('svg', { viewBox: `-4 -4 ${edge} ${edge}`, 'shape-rendering': 'crispEdges', role: 'img', 'aria-label': '邀请二维码' },
    svg('rect', { x: -4, y: -4, width: edge, height: edge, fill: '#fff' }), svg('path', { d: path, fill: '#000' }));
}
function drawGenerated() {
  const s = canInvite() ? generated.state : 'na';
  generate.button.disabled = s === 'busy' || s === 'na';
  generate.button.textContent = s === 'fail' ? '重试' : '生成邀请码';
  if (s === 'done') {
    const { code, author } = generated;
    return fill(generate.view,
      personView(author, author ? inviterTitle(author) : '我', h('div', { class: 'secondary' }, '邀请你成为好友')),
      h('div', { class: 'qr', 'aria-hidden': 'false' }, qrSvg(code)),
      h('div', { class: 'code-line mono selectable', 'aria-label': '好友邀请码' }, h('span', { class: 'truncate' }, code)),
      h('div', { class: 'line' },
        h('button', { class: 'btn', type: 'button', onclick: copyInvite }, generated.copied ? '已复制' : '复制邀请码'),
        h('button', { class: 'btn quiet', type: 'button', onclick: generateInvite }, '换一个')),
      generated.copyError ? h('p', { class: 'error' }, generated.copyError) : h('p', { class: 'hint center' }, VALID));
  }
  const text = { idle: '生成一个邀请码，发给对方或让对方扫码', busy: '正在生成…', fail: generated.error, na: '请在 Coda 客户端里打开好友页来生成邀请' }[s];
  fill(generate.view, h('p', { class: s === 'fail' ? 'error center' : 'hint center' }, text), generate.button, s === 'idle' ? h('p', { class: 'hint center' }, VALID) : null);
}
async function generateInvite() {
  if (generated.state === 'busy' || !canInvite()) return;
  const mine = ++generated.token, target = invite.target;
  Object.assign(generated, { state: 'busy', code: '', author: null, error: '', copied: false, copyError: '' });
  drawGenerated();
  let outcome;
  try {
    const { text, expires } = await coda.inviteFriend({ machine: target.id });
    const { control, authKey, scope, peerNode, bindingToken } = JSON.parse(text);
    outcome = { state: 'done', author: target.author, code: encodeInvite({ control, authKey, peerNode, bindingToken, scope, author: target.author ?? undefined, expires }) };
  // 在确认框里取消：回到空闲，不显示错误。
  } catch (e) { outcome = e?.code === 'canceled' ? { state: 'idle' } : { state: 'fail', error: e?.message ?? String(e) }; }
  if (mine !== generated.token) return;
  Object.assign(generated, outcome);
  drawGenerated();
}
async function copyInvite() {
  clearTimeout(generated.timer);
  try { await coda.copy(generated.code); Object.assign(generated, { copied: true, copyError: '' }); }
  catch (e) { Object.assign(generated, { copied: false, copyError: `复制失败：${e.message}` }); }
  drawGenerated();
  generated.timer = setTimeout(() => { generated.copied = false; drawGenerated(); }, 1500);
}
function resetGenerated() {
  clearTimeout(generated.timer);
  Object.assign(generated, { state: 'idle', code: '', author: null, error: '', copied: false, copyError: '', token: generated.token + 1 });
  drawGenerated();
}

// 生成侧和接受侧一起清。接受进行中（凭据已交出）不动，等它自己走完。
function resetInvite() {
  resetGenerated();
  if (accept.state === 'busy') return;
  accept.input.value = '';
  Object.assign(accept, { state: 'empty', parsed: null, card: null });
  drawAccept();
}

// 「接受邀请」：粘贴或扫码得到邀请码，识别后只给人看「谁邀请你、还有多久过期」，点「接受」才发请求。
// state：empty 等邀请码，found 已识别，busy 正在接受，done 接受完成（互认没成时 card.kind 是 error）。
const accept = { state: 'empty', parsed: null, card: null };
accept.input = h('textarea', { placeholder: '粘贴对方发来的邀请码', autocomplete: 'off', spellcheck: 'false', oninput: parsePaste });
const pickButtons = [h('button', { class: 'btn quiet', type: 'button', onclick: () => readCode(() => coda.paste()) }, '粘贴'),
  typeof coda.scanCode === 'function' ? h('button', { class: 'btn quiet', type: 'button', onclick: () => readCode(() => coda.scanCode()) }, '扫码') : null].filter(Boolean);
accept.pick = h('div', { class: 'line' }, ...pickButtons);
accept.cardBox = h('div', { class: 'found' });
accept.button = h('button', { class: 'btn', type: 'button', onclick: submitInvite }, '接受');
accept.again = h('button', { class: 'link', type: 'button', onclick: resetAccept }, '换一个邀请码');
const left = ms => (ms <= 3_600_000 ? `${Math.max(1, Math.ceil(ms / 60_000))} 分钟` : `${Math.ceil(ms / 3_600_000)} 小时`);
const EXPIRED = '这个邀请码已经过期，请对方重新生成';
function drawAccept() {
  const { state, card } = accept, empty = state === 'empty';
  accept.input.hidden = accept.pick.hidden = !empty;
  accept.button.hidden = !(state === 'found' || state === 'busy');
  // 接受进行中（点「接受」到互认结束）输入框、粘贴、扫码、接受都不能动。
  for (const control of [accept.input, accept.button, ...pickButtons]) control.disabled = state === 'busy';
  accept.again.hidden = empty || state === 'busy';
  accept.again.textContent = state === 'done' ? '再加一位' : '换一个邀请码';
  accept.cardBox.hidden = !card;
  if (!card) return;
  const line = card.kind ? h('div', { class: card.kind }, Array.isArray(card.text) ? card.text.map(part => (typeof part === 'string' ? part : accordName(part))) : card.text)
    : h('div', { class: 'secondary' }, `邀请你成为好友${card.expires ? ` · 还有 ${left(card.expires - Date.now())}过期` : ''}`);
  fill(accept.cardBox, personView(card.inviter, card.inviter ? inviterTitle(card.inviter) : '对方', line));
}
// 读到的文字放进输入框并识别；在扫码页取消不算错误；接受进行中或弹层已关时回来的结果直接丢掉。
async function readCode(read) {
  const got = await Promise.resolve().then(read).then(text => ({ text }), error => ({ error }));
  if (accept.state === 'busy' || openDialog !== invite.dialog) return;
  if (got.error) { if (got.error?.code === 'canceled') return; return say(invite.message, `读取失败：${got.error?.message ?? got.error}`, 'error'); }
  const { text } = got;
  accept.input.value = typeof text === 'string' ? text : text?.text ?? '';
  parsePaste();
}
function parsePaste() {
  Object.assign(accept, { state: 'empty', parsed: null, card: null });
  const text = accept.input.value;
  say(invite.message, '');
  if (text.trim()) {
    try {
      const { inviter, expires, ...input } = parseInvite(text);
      if (expires <= Date.now()) throw new Error(EXPIRED);
      Object.assign(accept, { state: 'found', parsed: input, card: { inviter: isAuthor(inviter) ? inviter : null, expires } });
    } catch (e) { say(invite.message, e.message, 'error'); }
  }
  drawAccept();
}
function resetAccept() {
  accept.input.value = '';
  parsePaste();
}
async function submitInvite() {
  let input = accept.parsed;
  if (!input) return;
  // 入网码和一次性口令是凭据：取出后立刻清空输入框和记着的邀请，不写进任何存储或日志。
  accept.parsed = null;
  accept.input.value = '';
  if (accept.card.expires <= Date.now()) { resetAccept(); return say(invite.message, EXPIRED, 'error'); }
  const target = invite.target, opts = via(target), show = (text, kind) => { if (invite.target === target) say(invite.message, text, kind); };
  accept.state = 'busy';
  drawAccept();
  show('正在接受邀请，加入对方的通道…', 'progress');
  const peerNode = input.peerNode;
  let node;
  try {
    // 先发出调用，立刻放掉页面手里的入参（含口令），再等结果。
    const pending = coda.call(LOCAL, 'accept', input, opts);
    input = null;
    ({ node } = await pending);
  } catch (e) {
    input = null;
    Object.assign(accept, { state: 'empty', card: null });
    drawAccept();
    return show(`接受邀请失败：${e.message}。入网码和口令已清空，请重新粘贴邀请再试`, 'error');
  }
  show('已加入通道，正在与对方互认…', 'progress');
  try {
    const { author } = await coda.call(LOCAL, 'handshake', { node, ...(peerNode ? { peerNode } : {}) }, opts) ?? {};
    const { card } = accept, coded = card.inviter;
    // 按互认出的真实身份显示；和邀请码里写的不是同一个人时写明，不说成码里那个人成了好友。
    if (isAuthor(author)) card.inviter = author;
    if (isAuthor(author) && coded && coded !== author) {
      const titles = identityTitles([coded, author]);
      Object.assign(card, { kind: 'error', text: ['互认出的身份是 ', { author, title: titles.get(author) }, '，和邀请码里写的 ', { author: coded, title: titles.get(coded) }, ' 不一样'] });
    } else Object.assign(card, { kind: 'ok', text: '已成为好友' });
    show('', 'hint');
  } catch (e) {
    accept.card.kind = 'error';
    accept.card.text = '已加入通道，但互认暂未完成';
    show(`互认暂未完成（${e.message}）。可稍后在好友详情里点「重新互认」重试`, 'error');
  }
  accept.state = 'done';
  drawAccept();
}

drawGenerated();
drawAccept();
panes.invite.append(generate.view);
panes.accept.append(accept.input, accept.pick, accept.cardBox, accept.button, accept.again, invite.message);
showTab('invite');
invite.dialog.body.append(h('div', { class: 'segs', role: 'tablist' }, ...tabButtons), panes.invite, panes.accept);

// 带 { add: true } 打开好友页（或页面开着时又被这样打开）：等页面第一次画完，自动弹出第一节那台电脑的添加弹层；tab 为 accept 停在「接受邀请」。
let pendingAdd = null;
function requestAdd(args) {
  if (args?.add !== true) return;
  pendingAdd = { tab: args.tab === 'accept' ? 'accept' : 'invite' };
  flushAdd();
}
function flushAdd() {
  if (!pendingAdd || !firstRead || !drawn.length) return;
  showTab(pendingAdd.tab);
  pendingAdd = null;
  openInvite(drawn[0].member);
}

// ---- 好友详情：重新互认、移除都发给这一行所在的电脑 ----
// 不同电脑上的 node 可能相同，忙碌与提示按（电脑, node）记。
let drawn = []; // 最近一次 draw 的分节，详情按它找当前行

async function handshake(m, ch) {
  const key = rowKey(m, ch.node);
  state.busy.add(key); state.notice.set(key, { kind: 'progress', text: '正在互认…' }); draw();
  let notice;
  try { await coda.call(LOCAL, 'handshake', { node: ch.node, ...(ch.peerNode ? { peerNode: ch.peerNode } : {}) }, via(m)); notice = { kind: 'ok', text: '互认完成' }; }
  catch (e) { notice = { kind: 'error', text: `互认失败：${e.message}` }; }
  state.notice.set(key, notice); state.busy.delete(key); draw();
}
// 移除已成功、却还在等 Accord 推送确认这条通道消失的连接。
const gone = new Set();
async function remove(m, ch) {
  const key = rowKey(m, ch.node);
  state.busy.add(key); state.notice.set(key, { kind: 'progress', text: '正在移除…' }); draw();
  let failure = null;
  try { await coda.call(LOCAL, 'remove', { node: ch.node }, via(m)); }
  catch (e) { failure = { kind: 'error', text: `移除失败：${e.message}` }; }
  if (failure) { state.busy.delete(key); state.notice.set(key, failure); }
  else {
    if (state.removing === key) state.removing = null;
    // 只剩这一条连接就没有好友可看了；多条时留着弹层，等 Accord 推送变化后画出剩下的连接（最后一条没了，重画时弹层自己关）。
    const open = detailRow();
    const last = open && state.detail.member === m && open.channels.length === 1 && open.channels[0].node === ch.node;
    // 推送还没把这条通道拿掉时，它保持不可操作，免得对已移除的通道再发请求；推送到了（onChange）再清理。
    if (!last && m.friends.some(f => f.node === ch.node)) gone.add({ key, m, node: ch.node });
    else { state.busy.delete(key); state.notice.delete(key); }
    if (last) closeDialog();
  }
  draw();
}
const detail = {
  dialog: makeDialog({ title: '好友', close: '完成', onClose: () => { state.detail = null; state.removing = null; state.menu = null; closePicker(); } }),
  card: h('div'),
  info: h('dl', { class: 'facts' }),
  conns: h('section', { class: 'conns' }),
  share: h('section', { class: 'share' }),
  actions: h('div', { class: 'actions split' }),
  notice: h('div'),
};
detail.dialog.body.append(h('div', { class: 'stack' }, detail.card, detail.info, detail.conns, detail.share, detail.actions, detail.notice));
// 详情按公钥跟着好友走；还没有公钥的待互认通道按节点找，互认成功拿到公钥后改按公钥跟，并读出共享。
function detailRow() {
  const d = state.detail;
  if (!d) return undefined;
  const rows = drawn.find(section => section.member === d.member).rows;
  if (d.author) return rows.find(row => row.author === d.author);
  const found = rows.find(row => row.channels.some(c => c.node === d.node));
  if (found?.author) { d.author = found.author; loadShare(d.member, found); }
  return found;
}
function openDetail(m, row) {
  state.detail = { member: m, author: row.author, node: row.node }; state.removing = null; state.menu = null;
  shareOf(m).opsOpen = false;
  drawDetail();
  showDialog(detail.dialog);
  loadShare(m, row);
}
function fact(label, ...value) { return [h('dt', {}, label), h('dd', { class: 'selectable' }, ...value)]; }
const copiedKey = (m, row) => rowKey(m, `copy:${row.author}`);
async function copyFriendKey(m, row) {
  const key = copiedKey(m, row);
  try { await coda.copy(row.author); state.notice.set(key, { kind: 'ok', text: '公钥已复制' }); }
  catch (e) { state.notice.set(key, { kind: 'error', text: `复制失败：${e.message}` }); }
  draw();
}
// 多条连接时，逐条列出：通道键、机器、范围只在条与条之间有差别时才写出来，否则分不清。
function connRow(m, row, ch) {
  const key = rowKey(m, ch.node), busy = state.busy.has(key), notice = state.notice.get(key);
  const machines = new Set(row.channels.map(c => c.machine).filter(Boolean)), scopes = new Set(row.channels.map(c => c.scope));
  const sub = [ch.peerNode && ch.node !== ch.peerNode ? ch.node : null, machines.size > 1 && ch.machine ? `机器 @${shortAuthor(ch.machine)}` : null, scopes.size > 1 ? ch.scope : null].filter(Boolean);
  return h('li', { class: 'g-row conn', 'aria-busy': busy ? 'true' : null },
    h('div', { class: 'g-info' }, h('span', { class: 'g-name mono conn-name' }, ch.peerNode ?? ch.node), sub.length ? h('span', { class: 'g-sub conn-sub' }, sub.join(' · ')) : null),
    h('span', { class: `badge ${ch.status}` }, STATUS_TEXT[ch.status]),
    h('div', { class: 'conn-body' },
      ch.status === 'conflict' ? h('p', { class: 'warn-box' }, '对方的密钥与之前互认的不一致，可能换了设备或身份。确认是本人后可「重新互认」，否则建议移除。') : null,
      h('div', { class: 'actions' }, ...(state.removing === key
        ? [h('span', { class: 'secondary' }, '移除这条连接后不再经它同步，确定吗？'), h('span', { class: 'spacer' }),
          h('button', { class: 'btn danger small', type: 'button', disabled: busy, onclick: () => remove(m, ch) }, '确认移除'),
          h('button', { class: 'btn quiet small', type: 'button', onclick: () => { state.removing = null; draw(); } }, '再想想')]
        : [h('button', { class: 'btn quiet small', type: 'button', disabled: busy, onclick: () => handshake(m, ch) }, '重新互认'), h('span', { class: 'spacer' }),
          h('button', { class: 'btn danger small', type: 'button', disabled: busy, onclick: () => { state.removing = key; draw(); } }, '移除…')])),
      notice ? h('p', { class: notice.kind }, notice.text) : null));
}
function drawDetail() {
  const row = detailRow(), { member: m } = state.detail;
  if (!row) return;
  const many = row.channels.length > 1, [ch] = row.channels, key = rowKey(m, ch.node);
  const busy = state.busy.has(key), notice = state.notice.get(key), copied = row.author ? state.notice.get(copiedKey(m, row)) : null;
  fill(detail.dialog.heading, accordName({ author: row.author, title: row.title }), multi ? ` · ${m.name}` : null);
  detail.card.replaceChildren(h('div', { class: 'mini-card' }, h('div', { class: 'banner small' }),
    h('div', { class: 'mini-body row' }, h('span', { class: 'av-ring lg' }, avatar(rowAvatar(row), 'lg')),
      h('div', { class: 'mini-names' }, h('div', { class: 'mini-name truncate selectable' }, accordName({ author: row.author, title: row.title }))),
      h('span', { class: `badge ${row.status}` }, STATUS_TEXT[row.status]))));
  detail.info.replaceChildren(
    ...fact('公钥', row.author ? h('span', { class: 'mono key-full' }, row.author) : h('span', { class: 'secondary' }, '密钥未互认'),
      row.author ? h('button', { class: 'btn quiet small', type: 'button', onclick: () => copyFriendKey(m, row) }, '复制公钥') : null,
      copied ? h('span', { class: copied.kind }, copied.text) : null),
    ...(many ? [] : [...fact('节点', h('span', { class: 'mono' }, row.peerNode ?? row.node)), ...fact('连接', STATUS_TEXT[row.status])]));
  detail.conns.hidden = !many;
  detail.conns.replaceChildren(...(many ? [h('h4', { class: 'sub-head' }, '连接', h('span', { class: 'count' }, String(row.channels.length))),
    h('ul', { class: 'glist' }, row.channels.map(c => connRow(m, row, c)))] : []));
  detail.actions.hidden = many;
  detail.actions.replaceChildren(...(many ? [] : state.removing === key
    ? [h('span', { class: 'secondary' }, '移除后不再同步这位好友，确定吗？'), h('span', { class: 'spacer' }),
      h('button', { class: 'btn danger small', type: 'button', disabled: busy, onclick: () => remove(m, ch) }, '确认移除'),
      h('button', { class: 'btn quiet small', type: 'button', onclick: () => { state.removing = null; draw(); } }, '再想想')]
    : [h('button', { class: 'btn quiet small', type: 'button', disabled: busy, onclick: () => handshake(m, ch) }, '重新互认'), h('span', { class: 'spacer' }),
      h('button', { class: 'btn danger small', type: 'button', disabled: busy, onclick: () => { state.removing = key; draw(); } }, '移除好友…')]));
  drawShare(m, row);
  fill(detail.notice, ...(many ? [] : [
    row.status === 'conflict' ? h('p', { class: 'warn-box' }, '对方的密钥与之前互认的不一致，可能换了设备或身份。确认是本人后可「重新互认」，否则建议移除。') : null,
    notice ? h('p', { class: notice.kind }, notice.text) : null]));
}

// ---- 共享：授给这位好友的远程执行、好友授给本机的、最近的操作 ----
// 授权按机器存在各台本机的持有方里，所以这一节读的、写的都是详情所在的那一台（节标题写明是哪台）。
// 本地先行：授予、撤销先改界面，进行中只显示在那一行的状态位置；模块明确拒绝（refused）就回滚、原因写在那一行；
// 超时、发不出去这类结果不明的，保持本机的选择，后台每隔几秒重读授权恢复。
const SHARE_STATUS = {
  available: ['可用', 'bound'], target_off: ['目标已关闭', 'pending'], target_missing: ['目标不在了', 'pending'], target_offline: ['目标离线', 'pending'], target_unreachable: ['读不到目标', 'pending'], no_identity: ['读不出本机身份', 'pending'],
  granting: ['授予中', 'busy'], revoking: ['撤销中', 'busy'], machine_changed: ['已停用', 'pending'], grantee_changed: ['已停用', 'pending'],
};
const PENDING = ['待确认', 'busy'];
const PROXY_STATUS = {
  available: ['可用', 'bound'], off: ['TA 那边没开远程执行', 'pending'], channel: ['和 TA 的通道断了', 'pending'],
  author: ['本机身份变了，请 TA 重新授予', 'pending'], sign: ['本机没有可用的签名证书', 'pending'],
};
// 授出的范围不让选，由对方的身份决定：个人身份授给他名下的机器，机器身份只授给那一台；基座还没给 certified 时不写。
const scopeNote = certified => (certified === true ? '授给这个人名下的机器' : certified === false ? '只授给对方那一台机器' : null);
const shareOf = m => (m.share ??= { agents: null, agentTitles: null, agentsProblem: null, lending: new Map(), grants: null, problem: null, corrupt: null, clock: 0, writes: 0, touched: 0, reread: false, pending: [], revoking: new Map(), theirs: new Map(), ops: new Map(), targets: null, targetsProblem: null, opsOpen: false, scopeOpen: new Set(), rescoping: new Map(), timer: null, borrowed: null, borrowedProblem: null, borrowing: new Set(), borrowErrors: new Map() });
const mergeGrant = (sh, made) => { const all = sh.grants ?? []; sh.grants = all.some(g => g.grant === made.grant) ? all.map(g => (g.grant === made.grant ? made : g)) : [...all, made]; };
// 已撤的不显示；撤销中的（名下的调用还在取消）显示。
// 能改范围的：还在用的授权（已撤销、已失效、目标不在了的不行）。
const EDITABLE = new Set(['available', 'target_off', 'target_offline', 'target_unreachable']);
const visibleGrant = g => g.status === 'revoking' || (g.status !== 'revoked' && g.revokedAt === undefined);

function loadShare(m, row) {
  readGrants(m);
  if (!row.author) return;
  readAgents(m);
  readBorrowed(m);
  readTheirs(m, row);
  if (shareOf(m).opsOpen) readOps(m, row);
}
// 授权的读与写在同一台机器上按顺序记版本：写开始、结束都记一笔；写之前（或写还没结束时）发出的列表，晚到就丢掉，没有写在途时再读一次，
// 免得迟到的旧列表盖掉已确认的授予或撤销。
const beginWrite = sh => { sh.writes++; sh.touched = ++sh.clock; };
function endWrite(m) {
  const sh = shareOf(m);
  sh.writes--; sh.touched = ++sh.clock;
  if (!sh.writes && sh.reread) readGrants(m);
}
// 给回这一遍读到的有效列表；没读到（失败、晚到的旧结果、持有方故障）给回 null。`round`：恢复循环里的这一遍，读完不另排下一轮。
async function readGrants(m, round = false) {
  const sh = shareOf(m), issued = ++sh.clock, clean = sh.writes === 0;
  sh.reread = false;
  let read, failure;
  try { read = await ask(m, 'grants.list'); } catch (e) { failure = e; }
  // 先看版本，再看成败：写之前发出的列表，晚到的结果与晚到的错误都不算数。
  if (!clean || sh.touched > issued) { sh.reread = true; if (!sh.writes) readGrants(m); return null; }
  if (failure) { sh.problem = `读不到授权：${failure.message}`; draw(); return null; }
  sh.problem = null; sh.corrupt = read.corrupt || null;
  // 持有方的授权数据读不出来时，列表是空的但不是真的空：不拿它改显示，也不用它判断待确认的操作；已打开的授予选择框关掉。
  if (sh.corrupt) {
    if (picker.ctx?.m === m) closePicker();
  } else {
    sh.grants = read.grants;
    // 授予：读到了就是授出了；读不到不算被拒，等这笔操作有确定的结果（回应晚到、或读到）。
    sh.pending = sh.pending.filter(p => (p.state !== 'granting' && !p.expired) || !read.grants.some(g => g.friend === p.friend && g.target.id === p.target.id && g.revokedAt === undefined));
    // 结果不明的授予：列表连续读到上限遍都没有它，就当没授出，这一行回滚、目标重新可选。
    for (const p of sh.pending) {
      if (p.state !== 'granting' || !p.unknown || (p.misses = (p.misses ?? 0) + 1) < GRANT_CONFIRMS) continue;
      Object.assign(p, { state: 'denied', reason: '没有确认授予成功，请重试', unknown: false, expired: true });
    }
    // 结果不明的改范围：列表里是想改成的范围（或授权已不在了）就是核对完了；连续读到上限遍都不是，就写明没确认，回到原范围可再改。
    for (const [grant, one] of sh.rescoping) {
      if (!one.unknown) continue;
      const found = read.grants.find(g => g.grant === grant);
      if (!found || found.revokedAt !== undefined || JSON.stringify(found.restrict ?? null) === JSON.stringify(one.restrict)) sh.rescoping.delete(grant);
      else if ((one.misses = (one.misses ?? 0) + 1) >= GRANT_CONFIRMS) sh.rescoping.set(grant, { error: '没有确认范围改成功，仍是原来的范围，可以再改一次' });
    }
    // 结果不明的撤销：读到已撤或在撤销中就是核对完了，留下的是仍可用的，由恢复循环再发一次。
    for (const [grant, one] of sh.revoking) if (one.unknown && !read.grants.some(g => g.grant === grant && visibleGrant(g) && g.status !== 'revoking')) sh.revoking.delete(grant);
  }
  draw();
  if (!round) recover(m);
  return sh.corrupt ? null : read.grants;
}
async function readTheirs(m, row) {
  const sh = shareOf(m);
  try { sh.theirs.set(row.author, { rows: await ask(m, 'proxies.list', { friend: row.author }) }); }
  catch (e) { sh.theirs.set(row.author, { problem: `读不到 TA 授给你的：${e.message}` }); }
  draw();
}
async function readOps(m, row) {
  const sh = shareOf(m);
  try { sh.ops.set(row.author, { rows: await ask(m, 'ledger.list', { friend: row.author, limit: 20 }) }); }
  catch (e) { sh.ops.set(row.author, { problem: `读不到操作记录：${e.message}` }); }
  draw();
}
// 还有要恢复的（结果不明的授予与撤销、读到的撤销中）就隔几秒来一轮，直到状态变化。一轮 = 读一遍列表，读到有效列表、且结果不明的撤销
// 对应的授权仍可用，才重发；读和重发都结束了才排下一轮（所以同一授权的撤销不会有两个在途重试）。
function recover(m) {
  const sh = shareOf(m);
  const need = sh.pending.some(p => p.unknown) || [...sh.revoking.values()].some(r => r.unknown) || [...sh.rescoping.values()].some(r => r.unknown) || (sh.grants ?? []).some(g => g.status === 'revoking');
  if (!need || sh.timer) return;
  sh.timer = setTimeout(async () => {
    if (await readGrants(m, true)) {
      for (const [grant, one] of sh.revoking) {
        if (!one.unknown) continue;
        // 授权仍可用的有效列表已连续读到上限遍：不再自动重发，写明没确认，这一行回到可手动再撤。
        if ((one.reads = (one.reads ?? 0) + 1) >= REVOKE_RETRIES) sh.revoking.set(grant, { error: '撤销没有确认，可再撤一次' });
        else await sendRevoke(m, grant);
      }
    }
    sh.timer = null;
    draw();
    recover(m);
  }, RECOVER_MS);
  sh.timer?.unref?.();
}
async function sendRevoke(m, grant) {
  const sh = shareOf(m), reads = sh.revoking.get(grant)?.reads;
  beginWrite(sh);
  try { mergeGrant(sh, await ask(m, 'grants.revoke', { grant })); sh.revoking.delete(grant); }
  catch (e) { sh.revoking.set(grant, e.refused ? { error: e.message } : { unknown: true, reads }); }
  endWrite(m);
}
async function revokeGrant(m, g) {
  const sh = shareOf(m);
  state.menu = null;
  sh.revoking.set(g.grant, {});
  draw();
  await sendRevoke(m, g.grant);
  recover(m);
  draw();
}
// 同一好友、同一目标的本地操作只留一条：重试替掉原来的失败，确认成功就清掉。结果不明的（回应超时）不重发，
// 它的回应晚到了照样接住；读到了、或回应晚到之前这一行一直是「授予中」，目标一直占着。
async function grantTo(m, row, target) {
  const sh = shareOf(m);
  if (sh.corrupt) return;
  const one = { friend: row.author, target: { id: target.id, name: target.name }, state: 'granting' };
  sh.pending = [...sh.pending.filter(p => !(p.friend === one.friend && p.target.id === target.id)), one];
  closePicker();
  draw();
  const settle = (outcome, failure) => {
    if (!sh.pending.includes(one)) return;
    if (outcome) { mergeGrant(sh, outcome); sh.pending = sh.pending.filter(p => p !== one); } else if (failure.refused) Object.assign(one, { state: 'denied', reason: failure.message, unknown: false });
    else one.unknown = true;
  };
  beginWrite(sh);
  try { settle(await ask(m, 'grants.grant', { friend: row.author, target: { kind: MACHINE_KIND, id: target.id } }, late => {
    beginWrite(sh); settle(late.value, late.failure); endWrite(m); draw();
  })); } catch (e) { settle(null, e); recover(m); }
  endWrite(m);
  draw();
}

const dots = () => svg('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'currentColor', 'aria-hidden': 'true' },
  svg('circle', { cx: 5, cy: 12, r: 2 }), svg('circle', { cx: 12, cy: 12, r: 2 }), svg('circle', { cx: 19, cy: 12, r: 2 }));
const emptyRow = text => h('li', { class: 'empty g-empty' }, text);
const ACCESS = { rw: '读写', ro: '只读' };
// 授权的范围：整台机器，或第一条目录加「等 N 个」，点开看全部目录与各自的读写；short 是操作记录里的简短标记（整台机器的不标）。展开与否按 key 记着，重画不丢。
function scopeView(sh, key, restrict, short) {
  if (!restrict) return short ? null : h('span', { class: 'g-sub truncate' }, '整台机器');
  const { dirs } = restrict, [first] = dirs;
  return h('details', { class: 'scope', open: sh.scopeOpen.has(key), ontoggle: e => { if (e.target.open) sh.scopeOpen.add(key); else sh.scopeOpen.delete(key); } },
    // 长路径在摘要里截断，读写标记与「等 N 个」留在后面不被截掉。
    h('summary', { class: 'g-sub' }, short ? `仅限目录 · ${dirs.length} 个` : [h('span', { class: 'sum-main' }, `仅限目录 · ${first.path}`), h('span', { class: 'sum-tail' }, `（${ACCESS[first.access]}）${dirs.length > 1 ? `等 ${dirs.length} 个` : ''}`)]),
    h('ul', { class: 'dirs' }, dirs.map(dir => h('li', {}, h('span', { class: 'tag' }, ACCESS[dir.access]), h('span', { class: 'mono selectable' }, dir.path)))));
}
// 一行：名称与说明、状态、行尾只有一个菜单按钮（没有菜单的行也留着这个槽，列对得齐）。
function shareRow({ key, name, sub, subKind, scope, badge, busy, menu }) {
  const open = state.menu === key;
  return h('li', { class: 'g-row', 'aria-busy': busy ? 'true' : null },
    h('div', { class: 'g-info' }, h('span', { class: 'g-name truncate' }, name), sub ? h('span', { class: `g-sub truncate${subKind === 'error' ? ' error' : ''}` }, sub) : null, scope),
    h('span', { class: `badge ${badge[1]}` }, badge[0]),
    menu ? h('button', { class: 'kebab', type: 'button', 'aria-label': `更多操作：${name}`, 'aria-haspopup': 'menu', 'aria-expanded': String(open), disabled: busy,
      onclick: e => { e.stopPropagation?.(); state.menu = open ? null : key; draw(); } }, dots()) : h('span', { class: 'kebab-slot', 'aria-hidden': 'true' }),
    open && menu ? h('div', { class: 'menu', role: 'menu' }, menu.map(item => h('button', { type: 'button', role: 'menuitem', class: item.danger ? 'danger' : '',
      onclick: e => { e.stopPropagation?.(); item.run(); } }, item.label, item.note ? h('span', { class: 'menu-note' }, item.note) : null))) : null);
}
// 收到的代理机器名 `<机器名>@<好友昵称>`：拆分字段齐全时只给好友身份片段上统一样式，缺字段（重启后读回的）照旧显示 name。
const proxyName = ({ name, machineName, ownerAuthor, ownerTitle }) => machineName && ownerAuthor && ownerTitle ? [machineName, '@', accordName({ author: ownerAuthor, title: ownerTitle })] : name;
function drawShare(m, row) {
  const sh = shareOf(m), scope = scopeNote(row.certified);
  const mine = [
    ...(sh.grants ?? []).filter(g => g.friend === row.author && visibleGrant(g)).map(g => {
      const local = sh.revoking.get(g.grant), re = sh.rescoping.get(g.grant), waiting = re?.unknown, failed = local?.error ?? re?.error;
      const busy = g.status === 'revoking' || (local && !local.error) || waiting;
      return shareRow({ key: `g:${g.grant}`, name: g.target.name ?? g.target.id, sub: failed ?? (waiting ? '范围改动待确认：下面还是原来的范围' : scope), subKind: failed ? 'error' : null, scope: scopeView(sh, `g:${g.grant}`, g.restrict),
        badge: waiting ? PENDING : busy ? SHARE_STATUS.revoking : SHARE_STATUS[g.status] ?? ['已失效', 'pending'], busy,
        menu: [...(EDITABLE.has(g.status) ? [{ label: '修改范围…', run: () => openScope(m, row, g) }] : []),
          { label: '撤销', note: '同时取消对方正在跑的调用', danger: true, run: () => revokeGrant(m, g) }] });
    }),
    ...sh.pending.filter(p => p.friend === row.author).map(p => shareRow({ key: `p:${p.target.id}`, name: p.target.name, sub: p.state === 'denied' ? p.reason : p.restrict && p.unknown ? '授予待确认：正在核对列表' : scope, subKind: p.state === 'denied' ? 'error' : null, scope: scopeView(sh, `p:${p.target.id}`, p.restrict ?? null),
      badge: p.state === 'denied' ? ['未授予', 'conflict'] : p.restrict && p.unknown ? PENDING : SHARE_STATUS.granting, busy: p.state === 'granting',
      menu: [{ label: '移除', run: () => { sh.pending = sh.pending.filter(one => one !== p); state.menu = null; draw(); } }] })),
  ];
  const their = sh.theirs.get(row.author);
  const theirRows = (their?.rows ?? []).map(proxy => shareRow({ key: `t:${proxy.key}`, name: proxyName(proxy), scope: scopeView(sh, `t:${proxy.key}`, proxy.restrict), badge: PROXY_STATUS[proxy.status] ?? ['不可用', 'pending'] }));
  const ops = sh.ops.get(row.author);
  const canGrant = row.channels.some(c => c.status === 'bound') && Boolean(row.author) && sh.grants !== null && !sh.corrupt;
  fill(detail.share,
    h('h4', {}, `共享 · ${m.name}`),
    h('div', {}, h('div', { class: 'sub-head' }, '我授给 TA', h('span', { class: 'spacer' }),
      h('button', { class: 'btn quiet small', type: 'button', disabled: !canGrant, 'aria-label': '授予远程执行', onclick: () => openPicker(m, row) }, '授予…')),
    h('ul', { class: 'glist' }, sh.problem ? h('li', { class: 'error g-empty' }, sh.problem) : sh.corrupt ? h('li', { class: 'error g-empty' }, `持有方出了故障：授权数据读不出来${typeof sh.corrupt === 'string' ? `（${sh.corrupt}）` : ''}，暂时不能授予和撤销`) : sh.grants === null ? emptyRow('正在读取…') : mine.length ? mine : emptyRow('还没有授给 TA 的东西'))),
    lendBlock(m, row),
    h('div', {}, h('div', { class: 'sub-head' }, 'TA 授给我'),
      h('ul', { class: 'glist' }, their?.problem ? h('li', { class: 'error g-empty' }, their.problem) : !their ? emptyRow(row.author ? '正在读取…' : 'TA 还没有授给你东西')
        : theirRows.length ? theirRows : emptyRow('TA 还没有授给你东西'))),
    borrowBlock(m, row),
    h('details', { class: 'ops', open: sh.opsOpen, ontoggle: e => {
      if (e.target.open === sh.opsOpen) return;
      sh.opsOpen = e.target.open;
      if (sh.opsOpen && row.author) readOps(m, row);
    } }, h('summary', {}, '最近的操作'),
    h('div', { class: 'ops-list' }, ops?.problem ? h('p', { class: 'error' }, ops.problem) : !ops ? h('p', { class: 'empty' }, row.author ? '正在读取…' : '还没有操作记录')
      : ops.rows.length ? [...ops.rows.map(one => opRow(sh, one)), h('p', { class: 'hint' }, '完整记录：coda self ledger.list')] : h('p', { class: 'empty' }, '还没有操作记录'))));
}
// ---- 借给 TA 的 Agent：从详情所在机授给一个好友根身份或一台机器 ----
const LEND_STATUS = { available: ['可用', 'bound'], inUse: ['使用中', 'bound'], catalog_pending: ['目录待同步', 'pending'], cleanup: ['清理没完成', 'conflict'],
  revoking: ['撤销中', 'busy'] };
async function readAgents(m) {
  const sh = shareOf(m);
  try {
    const [list, targets] = await Promise.all([ask(m, 'agents.list'), ask(m, 'agents.targets')]);
    Object.assign(sh, { agents: list.grants, agentTitles: new Map(targets.map(one => [one.id, one])), agentsProblem: null });
  } catch (e) { sh.agentsProblem = `读不到借给 TA 的 Agent：${e.message}`; }
  draw();
}
const mergeAgent = (sh, made) => { const all = sh.agents ?? []; sh.agents = all.some(g => g.grant === made.grant) ? all.map(g => (g.grant === made.grant ? made : g)) : [...all, made]; };
// 这位好友已互认的机器：机器钥匙 → 连接的名字（同详情里那条连接）。
const friendMachines = row => new Map(row.channels.filter(c => c.status === 'bound' && c.machine).map(c => [c.machine, c.peerNode ?? c.node]));
// 这位好友已认证的根身份：有作者且至少一条已绑定的通道经证书认证；没有就不能授出 Agent。
const certifiedRoot = row => (row.author && row.channels.some(c => c.status === 'bound' && c.certified === true) ? row.author : null);
const grantSubject = g => g.subject ?? { kind: 'machine', key: g.machine };
// 出借机的名字：候选里有就用；候选里没有了的跨机授权按持有机找成员名，找不到写持有机短标识，只有本机授权回退本机名。
const lenderName = (m, sh, agent, holder) => sh.agentTitles?.get(agent)?.machineName
  ?? (holder ? members.find(one => one.id === holder)?.name ?? holder.slice(0, 8) : m.name);
// 新授权只授给根身份；存量的单机授权仍列出并可撤销，副标题标明是旧版。
const lendSub = (m, sh, g, machines) => {
  const subject = grantSubject(g);
  return `出借机：${lenderName(m, sh, g.agent, g.holder)}${subject.kind === 'machine' ? ` · 旧版单机授权（${machines.get(subject.key)}）` : ''}`;
};
const utc = ms => new Date(ms).toISOString();

function openLendForm(m, row, choice, grant) {
  const ctx = picker.ctx = { m, stage: 'agent-form', busy: false };
  const sh = shareOf(m), subject = grant ? grantSubject(grant) : choice.subject, agent = grant?.agent ?? choice.agent;
  const target = sh.agentTitles?.get(agent), resource = target?.title ?? 'Agent';
  const holder = grant?.holder ?? target?.holder;
  const recipient = lendSub(m, sh, { agent, subject, holder }, friendMachines(row));
  picker.dialog.heading.textContent = grant ? '修改展示名' : '把 Agent 借给 TA';
  const input = h('input', { type: 'text', placeholder: `${resource} · ${lenderName(m, sh, agent, holder)}`, 'aria-label': '展示名' });
  input.value = grant?.label ?? '';
  const notice = h('p', { class: 'error', role: 'alert', hidden: true });
  const save = h('button', { class: 'btn', type: 'submit' }, grant ? '保存' : '授出');
  const form = h('form', { class: 'stack scope-form', onsubmit: async event => {
    event.preventDefault();
    if (ctx.busy) return;
    ctx.busy = save.disabled = true;
    save.textContent = grant ? '正在保存…' : '正在授出…';
    notice.hidden = true;
    try {
      const label = input.value;
      // 改名只发展示名：不带 quota、shareQuota，持有机原样留着历史授权的轮次额度。
      mergeAgent(sh, await ask(m, grant ? 'agents.edit' : 'agents.grant',
        grant ? { agent, holder, grant: grant.grant, label } : { subject, agent, holder, label }));
      if (picker.ctx === ctx) closePicker();
    } catch (error) {
      notice.textContent = error.message;
      notice.hidden = false;
    } finally {
      ctx.busy = save.disabled = false;
      save.textContent = grant ? '保存' : '授出';
      draw();
    }
  } }, h('div', { class: 'target-box' }, h('span', { class: 'g-name' }, resource), h('span', { class: 'g-sub' }, recipient)),
  h('label', { class: 'stack' }, '展示名（选填）', input),
  h('p', { class: 'g-sub' }, 'TA 可以看到这个 Agent 脱敏后的剩余套餐额度（剩余百分比与重置时间）。'),
  notice, h('div', { class: 'actions' }, save));
  fill(picker.dialog.body, form);
  picker.dialog.scrim.hidden = false;
  input.focus();
}

async function unlend(m, g) {
  const sh = shareOf(m);
  state.menu = null;
  sh.lending.set(g.grant, {});
  draw();
  try { mergeAgent(sh, await ask(m, 'agents.revoke', { agent: g.agent, holder: g.holder, grant: g.grant })); sh.lending.delete(g.grant); }
  catch (e) { sh.lending.set(g.grant, { error: `没有撤销：${e.message}` }); }
  draw();
}
function lendBlock(m, row) {
  const sh = shareOf(m), machines = friendMachines(row);
  const grants = (sh.agents ?? []).filter(g => {
    const subject = grantSubject(g);
    return (g.revokedAt === undefined || g.cleanup)
      && (subject.kind === 'rootAuthor' ? subject.key === row.author : machines.has(subject.key));
  });
  const nameOf = g => {
    const target = sh.agentTitles?.get(g.agent);
    return g.label || `${target?.title ?? 'Agent'} · ${lenderName(m, sh, g.agent, g.holder)}`;
  };
  const names = new Map();
  for (const g of grants) names.set(nameOf(g), (names.get(nameOf(g)) ?? 0) + 1);
  const rows = grants.map(g => {
    const local = sh.lending.get(g.grant), busy = Boolean(local && !local.error);
    const name = nameOf(g), display = names.get(name) > 1 ? `${name} · ${(g.target ?? g.grant).slice(0, 8)}` : name;
    const recipient = lendSub(m, sh, g, machines);
    const [badge, problem] = busy ? [LEND_STATUS.revoking] : g.revokedAt !== undefined ? [LEND_STATUS.cleanup, g.cleanupError]
      : local?.error ? [LEND_STATUS[g.inUse ? 'inUse' : g.status] ?? LEND_STATUS.available, local.error]
      : g.inUse ? [LEND_STATUS.inUse] : g.status === 'catalog_pending' ? [LEND_STATUS.catalog_pending, g.catalogError] : [LEND_STATUS.available];
    const quota = g.quota && h('div', { class: 'g-sub' },
      `[${utc(g.quota.from)}, ${utc(g.quota.to)}) · 最多 ${g.quota.limit} 轮`,
      g.quota.totalLimit === undefined ? '' : ` · 运行时累计最多 ${g.quota.totalLimit} 轮`);
    // 红包授权在「发红包」里收回，这里只看剩余与到期。
    if (g.kind === 'packet') {
      return shareRow({ key: `a:${g.grant}`, name: display, sub: `红包 · 剩余 ${usd(Math.max(0, g.packet.budgetMicroUsd - g.packet.spentMicroUsd))} / ${usd(g.packet.budgetMicroUsd)} · ${formatTime(g.packet.expiresAt)} 到期`,
        badge: PACKET_GRANT_STATUS[g.packet.status] ?? PACKET_GRANT_STATUS.active });
    }
    return shareRow({ key: `a:${g.grant}`, name: display, sub: recipient, scope: [problem ? h('div', { class: 'g-sub error' }, problem) : null, quota], badge, busy,
      menu: g.revokedAt === undefined ? [
        { label: '修改展示名…', run: () => { state.menu = null; openLendForm(m, row, null, g); draw(); } },
        { label: '撤销', note: '同时断开 TA 正在用的连接', danger: true, run: () => unlend(m, g) },
      ] : null });
  });
  return h('div', {}, h('div', { class: 'sub-head' }, '借给 TA 的 Agent', h('span', { class: 'spacer' }),
    h('button', { class: 'btn quiet small', type: 'button', disabled: Boolean(certifiedRoot(row)) && sh.agents === null, 'aria-label': '授出 Agent', onclick: () => openLendPicker(m, row) }, '授出…')),
  h('ul', { class: 'glist' }, sh.agentsProblem ? h('li', { class: 'error g-empty' }, sh.agentsProblem) : sh.agents === null ? emptyRow(row.author ? '正在读取…' : '还没有借给 TA 的 Agent')
    : rows.length ? rows : emptyRow('还没有借给 TA 的 Agent')));
}
// ---- 借入的 Agent：好友借给本机的目标与它们脱敏后的剩余额度（模块的缓存，与资源看板共用） ----
// 列表是详情所在那台的全部借入目标，画的时候按这位好友筛；请求的回应只在发出时的那次详情还开着才收（切换好友、关掉详情都丢弃）。
const QUOTA_REASON = { empty: '暂无可分享额度', expired: '已过期，刷新后更新', ambiguous: '出借方有多个账号，无法确定额度', error: '出借方读取额度出错', unsupported: '这个 Agent 不提供额度' };
const ownsBorrowed = (row, friend) => friend === row.author || friendMachines(row).has(friend);
const borrowedOf = (sh, row) => (sh.borrowed ?? []).filter(t => ownsBorrowed(row, t.friend));
// 只读模块里已有的缓存（打开详情、详情开着时定时重读）；`auto`：开了分享的目标顺带后台读一次（旧读数、上次失败的也刷；冷却与并发去重由模块管），不挡详情首屏。
async function readBorrowed(m, auto = true) {
  const sh = shareOf(m), d = state.detail;
  try {
    const { targets } = await ask(m, 'borrowed.list');
    if (state.detail !== d) return;
    Object.assign(sh, { borrowed: targets, borrowedProblem: null });
    if (auto) for (const t of borrowedOf(sh, detailRow())) if (t.shareQuota || t.grantKind === 'packet') refreshBorrowed(m, t.targetId, false);
  } catch (e) { if (state.detail === d) sh.borrowedProblem = `读不到借入的 Agent：${e.message}`; }
  draw();
}
async function refreshBorrowed(m, targetId, force) {
  const sh = shareOf(m), d = state.detail, friend = sh.borrowed.find(t => t.targetId === targetId).friend;
  if (sh.borrowing.has(targetId)) return;
  sh.borrowing.add(targetId);
  sh.borrowErrors.delete(targetId);
  draw();
  let failure = null;
  try {
    const { targets } = await ask(m, 'borrowed.refresh', { targetId, force }, undefined, 15_000);
    if (state.detail === d) sh.borrowed = targets;
  } catch (e) { failure = `刷新没成功：${e.message}`; }
  sh.borrowing.delete(targetId);
  if (failure && state.detail === d) sh.borrowErrors.set(targetId, failure);
  draw();
  // 刷新期间详情关了又打开：旧回应不收，但新详情若还在看这位好友，读一次缓存补上新读数。
  if (state.detail !== d && state.detail?.member === m && ownsBorrowed(detailRow(), friend)) readBorrowed(m, false);
}
function quotaWindow({ label, remainingFraction, resetsAt }) {
  const known = typeof remainingFraction === 'number' && !(resetsAt && Date.parse(resetsAt) <= Date.now()), pct = known ? Math.round(remainingFraction * 100) : 0, inner = h('span', { class: 'bar-fill' });
  inner.style.width = `${pct}%`;
  return h('li', { class: 'qwin' },
    h('div', { class: 'qwin-top' }, h('span', { class: 'g-name truncate' }, label), h('span', { class: 'spacer' }), h('span', { class: known ? 'qwin-v' : 'qwin-v secondary' }, known ? `剩余 ${pct}%` : '未知')),
    known ? h('div', { class: 'bar', role: 'progressbar', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct) }, inner) : null,
    known && resetsAt ? h('span', { class: 'g-sub' }, `重置于 ${formatTime(resetsAt)}`) : null);
}
// 借入红包此刻的状态（徽标与正文共用）：有到期时刻且时钟已过的按已过期，其余按读到的余额状态（含上游不可用）；还没读到状态的是 null。
const borrowedPacketStatus = packet => (Number.isFinite(packet?.expiresAt) && packet.expiresAt <= Date.now() ? 'expired' : packet?.status ?? null);
// 借入的红包：只有这份红包剩余的美元（有待核算时注明）与剩余天数、到期时间，没有出借方的套餐百分比。
function packetBody(t, busy) {
  const { packet } = t, expiresAt = packet?.expiresAt;
  if (packet?.remainingMicroUsd === undefined) {
    return [h('p', { class: 'g-sub' }, packet?.state === 'denied' ? '发放方没有答复这份红包' : packet?.state === 'failed' ? '暂时读不到：好友离线或超时' : busy ? '正在读取…' : '尚未读取'),
      expiresAt ? h('p', { class: 'g-sub' }, `${daysLeft(expiresAt)} · ${formatTime(expiresAt)} 到期`) : null];
  }
  return [h('p', { class: 'qwin-v' }, `剩余 ${usd(packet.remainingMicroUsd)}`, packet.pendingAudit ? h('span', { class: 'g-sub' }, '（有待核算的轮次）') : null),
    h('p', { class: 'g-sub' }, `${daysLeft(packet.expiresAt)} · ${formatTime(packet.expiresAt)} 到期`),
    borrowedPacketStatus(packet) !== 'active' ? h('p', { class: 'g-sub error' }, PACKET_GRANT_STATUS[borrowedPacketStatus(packet)]?.[0] ?? '不可用') : null,
    packet.error ? h('p', { class: 'g-sub error' }, '刷新失败，显示的是上次读数') : null];
}
function borrowRow(m, t, busy, failure) {
  const { quota } = t, isPacket = t.grantKind === 'packet', status = isPacket && t.available ? borrowedPacketStatus(t.packet) : null;
  const badge = status && status !== 'active' ? PACKET_GRANT_STATUS[status] ?? ['不可用', 'pending'] : t.available ? ['可用', 'bound'] : ['不可用', 'pending'];
  let body;
  if (isPacket) body = packetBody(t, busy);
  else if (!t.shareQuota) body = [h('p', { class: 'g-sub' }, '对端未提供套餐额度')];
  else if (!quota) body = [h('p', { class: 'g-sub' }, busy ? '正在读取…' : '尚未读取')];
  else if (quota.status === 'denied') body = [h('p', { class: 'g-sub' }, '出借方没有开放额度')];
  else if (quota.status === 'failed') body = [h('p', { class: 'g-sub' }, '暂时读不到：好友离线或超时')];
  else if (quota.status === 'unavailable') body = [h('p', { class: 'g-sub' }, QUOTA_REASON[quota.reason] ?? '暂无可分享额度')];
  else body = [quota.windows.length ? h('ul', { class: 'qwins' }, quota.windows.map(quotaWindow)) : h('p', { class: 'g-sub' }, '暂无可分享额度')];
  if (!isPacket && quota?.error && quota.status !== 'failed') body.push(h('p', { class: 'g-sub error' }, '刷新失败，显示的是上次观测'));
  if (quota?.observedAt !== undefined && quota.status !== 'denied') body.push(h('p', { class: 'g-sub' }, `上次观测 ${formatTime(quota.observedAt)}`));
  if (failure) body.push(h('p', { class: 'g-sub error' }, failure));
  return h('li', { class: 'g-row borrow', 'aria-busy': busy ? 'true' : null },
    h('div', { class: 'g-info' }, h('span', { class: 'g-name truncate' }, t.label), h('span', { class: 'g-sub truncate' }, isPacket ? `红包 · ${t.agent}` : t.agent)),
    h('span', { class: `badge ${badge[1]}` }, badge[0]),
    h('div', { class: 'borrow-body' }, ...body,
      t.shareQuota || isPacket ? h('div', { class: 'actions' }, h('button', { class: 'btn quiet small', type: 'button', disabled: busy, onclick: () => refreshBorrowed(m, t.targetId, true) }, busy ? '刷新中…' : '刷新')) : null));
}
function borrowBlock(m, row) {
  const sh = shareOf(m), targets = borrowedOf(sh, row);
  if (!targets.length && !sh.borrowedProblem) return null;
  return h('div', {}, h('div', { class: 'sub-head' }, '借入的 Agent'),
    h('ul', { class: 'glist' }, sh.borrowedProblem ? h('li', { class: 'error g-empty' }, sh.borrowedProblem) : targets.map(t => borrowRow(m, t, sh.borrowing.has(t.targetId), sh.borrowErrors.get(t.targetId)))));
}
// 先选资源记录和授权对象，再填展示名。
function openLendPicker(m, row) {
  picker.ctx = { m, row, stage: 'agents' };
  picker.dialog.heading.textContent = '把 Agent 借给 TA';
  fill(picker.dialog.body, picker.list);
  picker.dialog.scrim.hidden = false;
  drawLendPicker();
}
function drawLendPicker() {
  if (picker.ctx?.stage !== 'agents') return;
  const { m, row } = picker.ctx, sh = shareOf(m);
  const root = certifiedRoot(row);
  if (!root) return fill(picker.list, emptyRow('对方尚未完成身份认证，暂无法借出 Agent。'));
  const agents = [...(sh.agentTitles ?? [])].map(([agent, { title, machineName, holder }]) =>
    ({ agent, title, holder, machine: machineName ?? m.name }));
  const order = (x, y) => x.localeCompare(y, 'zh');
  agents.sort((x, y) => Number(Boolean(x.holder)) - Number(Boolean(y.holder)) || order(x.machine, y.machine) || order(x.title, y.title) || order(x.agent, y.agent));
  const counts = new Map();
  for (const { machine, title } of agents) counts.set(`${machine}\0${title}`, (counts.get(`${machine}\0${title}`) ?? 0) + 1);
  fill(picker.list, agents.length ? agents.map(({ agent, title, machine }) => {
    const choice = { agent, subject: { kind: 'rootAuthor', key: root } };
    return h('li', {}, h('button', { class: 'pick', type: 'button', onclick: () => openLendForm(m, row, choice) },
      h('span', { class: 'g-info' }, h('span', { class: 'g-name truncate' }, counts.get(`${machine}\0${title}`) > 1 ? `${title} · ${agent.slice(0, 8)}` : title),
        h('span', { class: 'g-sub truncate' }, `出借机：${machine}`))));
  }) : emptyRow('当前没有可授出的 Agent。'));
}

// 操作记录的摘要：时间、操作、命令摘要、结局、耗时。
const duration = ms => (ms < 10_000 ? `${(ms / 1000).toFixed(1)} 秒` : ms < 60_000 ? `${Math.round(ms / 1000)} 秒` : `${Math.round(ms / 60_000)} 分钟`);
function outcomeOf(row) {
  if (row.outcome === 'rejected') return ['被拒绝', 'conflict'];
  if (row.outcome === 'canceled') return ['已取消', 'pending'];
  if (row.outcome === 'failed') return [`失败（${row.code ?? '未知'}）`, 'conflict'];
  if (row.exitCode === undefined || row.exitCode === 0) return ['成功', 'bound'];
  return [row.exitCode === null ? '失败' : `失败（退出码 ${row.exitCode}）`, 'conflict'];
}
function opRow(sh, row) {
  const [label, kind] = outcomeOf(row), rejected = row.outcome === 'rejected';
  return h('div', { class: 'op' },
    h('div', { class: 'op-top' }, h('span', { class: 'op-time' }, formatTime(row.at)), h('span', { class: 'tag' }, rejected ? '请求' : '执行'), h('span', { class: 'spacer' }),
      h('span', { class: `badge ${kind}` }, label), h('span', { class: 'dur' }, rejected ? '—' : duration(row.ms))),
    h('div', { class: 'op-cmd truncate selectable' }, rejected ? `${row.code}${row.count > 1 ? ` × ${row.count}` : ''}` : row.command.summary),
    scopeView(sh, `o:${row.request}`, row.restrict, true));
}

// 授予与修改范围用同一张表单，叠在好友详情上：授予先在列表里选机器、选定后出范围；修改范围直接是表单（机器固定）。
// 表单里的输入框不随页面的整体重画重建（否则打字时会丢焦点）：只有结构变化（切范围、加删行、出错）才重画表单。
const MAX_DIRS = 50, MAX_PATH_BYTES = 1024;
const picker = { dialog: makeDialog({ title: '授予远程执行', close: '取消', cancel: () => cancelPicker() }), ctx: null, list: h('ul', { class: 'glist' }) };
function openPicker(m, row) {
  picker.ctx = { m, row, stage: 'list' };
  picker.dialog.heading.textContent = '授予远程执行';
  fill(picker.dialog.body, picker.list);
  picker.dialog.scrim.hidden = false;
  drawPicker();
  const sh = shareOf(m);
  ask(m, 'grants.targets').then(targets => { sh.targets = targets; sh.targetsProblem = null; }, e => { sh.targetsProblem = `读不到远程执行记录：${e.message}`; }).then(drawPicker);
}
function closePicker() {
  picker.ctx = null;
  picker.dialog.scrim.hidden = true;
}
// 探测在途时不能关：结果要落在这张表单上。
function cancelPicker() { if (!picker.ctx?.busy) closePicker(); }
function drawPicker() {
  if (picker.ctx?.stage !== 'list') return;
  const { m, row } = picker.ctx, sh = shareOf(m), scope = scopeNote(row.certified);
  const taken = new Set([...(sh.grants ?? []).filter(g => g.friend === row.author && visibleGrant(g)).map(g => g.target.id), ...sh.pending.filter(p => p.friend === row.author && p.state !== 'denied').map(p => p.target.id)]);
  fill(picker.list, sh.targetsProblem ? h('li', { class: 'error g-empty' }, sh.targetsProblem) : sh.targets === null ? emptyRow('正在读取…')
    : sh.targets.length ? sh.targets.map(target => {
      const why = sh.corrupt ? '持有方出了故障' : !target.available ? '远程执行没打开' : taken.has(target.id) ? '已授给 TA' : '';
      return h('li', {}, h('button', { class: 'pick', type: 'button', disabled: Boolean(why), onclick: () => { if (!why) chooseTarget(target); } },
        h('span', { class: 'g-info' }, h('span', { class: 'g-name truncate' }, target.name), h('span', { class: 'g-sub truncate' }, `${target.os} · ${target.user}`), scope ? h('span', { class: 'g-sub truncate' }, scope) : null),
        why ? h('span', { class: 'why' }, why) : null));
    }) : emptyRow('没有可授出的远程执行记录'));
}
const blankDir = access => ({ path: '', access });
// 选定机器：范围回到「整台机器」，目录清空（换机器重选时也一样）。
function chooseTarget(target) {
  if (!picker.ctx) return;
  Object.assign(picker.ctx, { stage: 'form', target, mode: 'whole', dirs: [blankDir('rw')], problem: null, busy: false });
  drawForm();
}
function openScope(m, row, g) {
  state.menu = null;
  const sh = shareOf(m), target = sh.targets?.find(t => t.id === g.target.id) ?? { id: g.target.id, name: g.target.name ?? g.target.id };
  const ctx = picker.ctx = { m, row, stage: 'form', grant: g, target, mode: g.restrict ? 'dirs' : 'whole', dirs: g.restrict?.dirs.map(dir => ({ ...dir })) ?? [blankDir('rw')], problem: null, busy: false };
  picker.dialog.scrim.hidden = false;
  drawForm();
  // 目标机的系统（能不能选仅限目录）取自可授出的记录；读到了与已有的不同才重画。
  ask(m, 'grants.targets').then(targets => {
    sh.targets = targets;
    const found = targets.find(t => t.id === g.target.id);
    if (found && picker.ctx === ctx && !ctx.busy && found.restrictHint !== ctx.target.restrictHint) { ctx.target = found; drawForm(); }
  }, () => {});
}
// 允许目录互相重叠的字面部分，与目标机同一套规则：规范掉 `.`、`..`、多余斜杠与结尾斜杠，相同或一条在另一条里面就算。经链接、大小写的真实路径层面以目标机为准。
const OVERLAP = '允许目录之间不能互相包含或重复，请去掉其中一条';
const normalPath = path => {
  const parts = [];
  for (const part of path.split('/')) { if (part === '..') parts.pop(); else if (part && part !== '.') parts.push(part); }
  return `/${parts.join('/')}`;
};
const within = (path, parent) => path === parent || path.startsWith(parent === '/' ? '/' : `${parent}/`);
// 表单上方的校验：不合规就给出缺什么（第一处），确认按钮不可用，不发请求。
function scopeProblem(dirs) {
  if (!dirs.length) return '至少要有一个目录';
  if (dirs.length > MAX_DIRS) return `最多 ${MAX_DIRS} 个目录，现在有 ${dirs.length} 个`;
  for (const [i, { path }] of dirs.entries()) {
    if (!path) return `第 ${i + 1} 行还没填路径`;
    if (!path.startsWith('/')) return `第 ${i + 1} 行：要填目标机上的绝对路径，以 / 开头`;
    if (new TextEncoder().encode(path).length > MAX_PATH_BYTES) return `第 ${i + 1} 行：路径太长（至多 ${MAX_PATH_BYTES} 字节）`;
  }
  const flat = dirs.map(dir => normalPath(dir.path));
  for (const [i, one] of flat.entries()) {
    const j = flat.findIndex((other, at) => at > i && (within(one, other) || within(other, one)));
    if (j >= 0) return `第 ${i + 1} 行（${dirs[i].path}）与第 ${j + 1} 行（${dirs[j].path}）重叠：${OVERLAP}`;
  }
  if (!dirs.some(dir => dir.access === 'rw')) return '至少要有一个「读写」的目录';
  return null;
}
// 失败按持有方给的稳定错误码说明；后端的原话作补充。目录类的错误尽量指到是哪一行（持有方的原话里带路径，取路径最长的那行）。
const FAIL_TEXT = {
  sandbox_unsupported: '这台机器不能用「仅限目录」：目标机要是 macOS，并且有 /usr/bin/sandbox-exec',
  restrict_unsupported: '这台机器上的「远程执行」版本太旧，不认识「仅限目录」：到那台机器上升到 0.2.0 及以上再试',
  restrict_dir_not_found: ['目录在目标机上不存在', '有目录在目标机上不存在'],
  restrict_dir_not_a_directory: ['这个路径在目标机上不是目录', '有路径在目标机上不是目录'],
  restrict_protected: ['与目标机上受保护的位置重叠：目录不能包含、也不能落在 Coda 的状态目录或 ~/.ssh 里面（整个家目录因为包含 ~/.ssh 也不行）：请选与它们不重叠的目录', '有目录与目标机上受保护的位置重叠：目录不能包含、也不能落在 Coda 的状态目录或 ~/.ssh 里面（整个家目录因为包含 ~/.ssh 也不行）：请选与它们不重叠的目录'],
  sandbox_failed: '目标机上的沙箱起不来，没有授出',
  target_offline: '目标机现在离线，没法探测：等它回来再试',
  target_unreachable: '读不到目标机（可能被移出了空间）：等它回到空间再试',
  target_missing: '目标机上的远程执行记录不在了：先让那台机器重新打开远程执行',
  target_changed: '目标已经不是授权时的那台机器的记录了：关掉这张表单重新选',
  timeout: '目标机 30 秒内没有回应，没有授出：确认它在线、远程执行已打开，再试一次',
  restrict_overlap: OVERLAP,
  restrict_too_large: '范围太大，签不出授权记录：减少目录，或缩短路径',
  already_granted: '已经授给 TA 一条范围不同的授权：到「我授给 TA」里那一行的菜单选「修改范围…」',
  disabled: '目标机上的远程执行没打开',
  invalid_input: '范围的格式不对：检查每一行的路径和读写',
  invalid_state: '这条授权已撤销或已失效，不能再改范围',
  not_found: '这条授权或目标记录已经不在了：关掉这张表单刷新一下',
};
function problemOf(c, e) {
  if (!e.code) return { text: e.refused ? `没有发出：${e.message}` : '没有收到目标机的回应，不能确定有没有成功：先看「我授给 TA」里有没有这一条，再决定要不要重试' };
  if (e.code === 'restrict_overlap') {
    // 目标机的消息里是「第 N 条（原写法）与第 M 条（原写法）」，序号就是表单的行号；两条的原写法都对得上才指到行，对不上就只给说明。
    const [, a, p, b, q] = /第 (\d+) 条（(.*)）与第 (\d+) 条（(.*?)），同一目录/s.exec(e.message) ?? [];
    const rows = a && c.dirs[a - 1]?.path === p && c.dirs[b - 1]?.path === q ? [c.dirs[a - 1], c.dirs[b - 1]] : [];
    return { text: rows.length ? `第 ${a} 行（${p}）与第 ${b} 行（${q}）：${OVERLAP}` : OVERLAP, detail: e.message, rows };
  }
  const text = FAIL_TEXT[e.code], [one, any] = Array.isArray(text) ? text : [text, text];
  const hit = Array.isArray(text) ? c.dirs.filter(dir => dir.path && e.message.includes(dir.path)).sort((a, b) => b.path.length - a.path.length)[0] : null;
  return { text: hit ? `第 ${c.dirs.indexOf(hit) + 1} 行（${hit.path}）：${one}` : (any ?? `没有成功（${e.code}）`), detail: e.message, rows: hit ? [hit] : [] };
}
async function confirmScope() {
  const c = picker.ctx;
  if (!c || c.busy || (c.mode === 'dirs' && scopeProblem(c.dirs))) return;
  if (!c.grant && c.mode === 'whole') return grantTo(c.m, c.row, c.target);
  const { m, grant, row, target } = c, sh = shareOf(m), restrict = c.mode === 'dirs' ? { dirs: c.dirs.map(({ path, access }) => ({ path, access })) } : null;
  c.busy = true; c.problem = null;
  drawForm();
  // 记着这次写：回应超时了才登记（授予是一行待确认的授权，改范围是授权行上的待确认）。晚到的回应、列表核对都按它收尾。
  const unknown = grant ? { restrict, unknown: true } : { friend: row.author, target: { id: target.id, name: target.name }, state: 'granting', restrict, unknown: true };
  const kept = () => (grant ? sh.rescoping.get(grant.grant) === unknown : sh.pending.includes(unknown));
  const lose = text => { if (grant) sh.rescoping.set(grant.grant, { error: text }); else Object.assign(unknown, { state: 'denied', reason: text, unknown: false }); };
  const late = reply => {
    if (!kept()) return;
    beginWrite(sh);
    if (reply.value) { mergeGrant(sh, reply.value); if (grant) sh.rescoping.delete(grant.grant); else sh.pending = sh.pending.filter(p => p !== unknown); } else lose(problemOf({ dirs: c.dirs }, reply.failure).text);
    endWrite(m);
    readGrants(m);
    draw();
  };
  if (grant) sh.rescoping.delete(grant.grant);
  beginWrite(sh);
  let made, failure;
  try { made = await ask(m, grant ? 'grants.restrict' : 'grants.grant', grant ? { grant: grant.grant, restrict } : { friend: row.author, target: { kind: MACHINE_KIND, id: target.id }, restrict }, late, PROBE_WAIT_MS); } catch (e) { failure = e; }
  endWrite(m);
  c.busy = false;
  if (made) mergeGrant(sh, made);
  if (failure && !failure.code && !failure.refused) {
    // 没有回应：不知道有没有写成。表单关掉，那一行显示待确认；晚到的回应与后台读列表谁先有结果听谁的。
    if (grant) sh.rescoping.set(grant.grant, unknown); else sh.pending = [...sh.pending.filter(p => !(p.friend === unknown.friend && p.target.id === target.id)), unknown];
    if (picker.ctx === c) closePicker();
    recover(m);
  } else if (picker.ctx === c) { if (made) closePicker(); else { c.problem = problemOf(c, failure); drawForm(); } }
  draw();
}
function noticeOf(c) {
  if (c.busy) return h('p', { class: 'progress' }, c.mode === 'dirs' ? '正在目标机上探测这些目录，最多约 30 秒，请稍候…' : '正在保存…');
  return c.problem ? h('div', { class: 'warn-box', role: 'alert' }, h('div', {}, c.problem.text), c.problem.detail && c.problem.detail !== c.problem.text ? h('div', { class: 'detail selectable' }, c.problem.detail) : null) : null;
}
// 输入时只更新校验说明与确认按钮，不重建输入框。
function refreshForm() {
  const c = picker.ctx, bad = c.mode === 'dirs' ? scopeProblem(c.dirs) : null;
  if (c.form.hint) { c.form.hint.textContent = bad ?? ''; c.form.hint.hidden = !bad; }
  c.form.confirm.disabled = c.busy || Boolean(bad);
  c.form.confirm.textContent = c.busy ? (c.mode === 'dirs' ? '正在探测…' : '正在保存…') : c.grant ? '保存范围' : '授予';
  fill(c.form.notice, noticeOf(c));
}
function dirRow(c, dir, i) {
  const path = h('input', { type: 'text', class: 'mono', placeholder: '目标机上的绝对路径，如 /Users/me/work', autocomplete: 'off', spellcheck: 'false', 'aria-label': `第 ${i + 1} 行的路径`, disabled: c.busy,
    oninput: e => { dir.path = e.target.value; refreshForm(); } });
  path.value = dir.path;
  const access = h('select', { 'aria-label': `第 ${i + 1} 行的权限`, disabled: c.busy, onchange: e => { dir.access = e.target.value; refreshForm(); } },
    h('option', { value: 'rw' }, ACCESS.rw), h('option', { value: 'ro' }, ACCESS.ro));
  access.value = dir.access;
  return h('li', { class: `dir-row${c.problem?.rows?.includes(dir) ? ' bad' : ''}` }, path, access,
    h('button', { class: 'btn quiet small', type: 'button', 'aria-label': `删除第 ${i + 1} 行`, disabled: c.busy, onclick: () => { c.dirs.splice(c.dirs.indexOf(dir), 1); c.problem = null; drawForm(); } }, '删除'));
}
function drawForm() {
  const c = picker.ctx, { m, row, target } = c, modify = Boolean(c.grant), dirsMode = c.mode === 'dirs', scope = scopeNote(row.certified);
  const option = (mode, label, note, off) => h('label', { class: `opt${c.mode === mode ? ' on' : ''}${off ? ' off' : ''}` },
    h('input', { type: 'radio', name: 'scope', checked: c.mode === mode, disabled: off || c.busy, onchange: () => { c.mode = mode; c.problem = null; drawForm(); } }),
    h('span', { class: 'g-info' }, h('span', { class: 'g-name' }, label), h('span', { class: 'g-sub' }, note)));
  // 仅限目录只有 macOS 的目标机能用；已经是仅限目录的授权，选项不灰（灰了就没法留在原范围）。
  const off = target.restrictHint !== true && !dirsMode;
  c.form = { hint: dirsMode ? h('p', { class: 'hint', role: 'status' }) : null, notice: h('div', { 'aria-live': 'polite' }), confirm: h('button', { class: 'btn', type: 'button', onclick: confirmScope }) };
  picker.dialog.heading.textContent = modify ? '修改范围' : '授予远程执行';
  fill(picker.dialog.body, h('div', { class: 'stack scope-form' },
    h('div', { class: 'target-box' }, h('span', { class: 'g-name truncate' }, target.name), target.os ? h('span', { class: 'g-sub truncate' }, `${target.os} · ${target.user}`) : null, scope ? h('span', { class: 'g-sub truncate' }, scope) : null),
    h('div', { class: 'opts', role: 'radiogroup', 'aria-label': '范围' },
      option('whole', '整台机器', '等同于登录这台机器上的这个账号'),
      option('dirs', '仅限目录', off ? `第一期只支持 macOS 的机器${target.os ? `（这台是 ${target.os}）` : ''}` : 'TA 的命令只能读写下面列出的目录（外加系统运行所需的只读路径和本次专用的临时目录）；家目录里其余文件的内容、~/.ssh、Coda 数据读写不到', off)),
    dirsMode ? h('div', { class: 'dirs-edit' }, h('ul', { class: 'glist' }, c.dirs.map((dir, i) => dirRow(c, dir, i))),
      h('button', { class: 'btn quiet small', type: 'button', disabled: c.busy, onclick: () => { c.dirs.push(blankDir('ro')); c.problem = null; drawForm(); } }, '添加目录'), c.form.hint) : null,
    c.form.notice,
    h('div', { class: 'actions' }, c.form.confirm, modify ? null : h('button', { class: 'btn quiet', type: 'button', disabled: c.busy, onclick: () => { c.stage = 'list'; fill(picker.dialog.body, picker.list); picker.dialog.heading.textContent = '授予远程执行'; drawPicker(); } }, '换一台机器'))));
  refreshForm();
}

// ---- 红包 ----
const DAY_MS = 86_400_000, PACKET_DAYS = [1, 3, 7, 14, 30];
const usd = microUsd => `$${(microUsd / MICRO_USD).toFixed(2)}`;
const daysLeft = expiresAt => (expiresAt <= Date.now() ? '已过期' : `剩 ${Math.ceil((expiresAt - Date.now()) / DAY_MS)} 天`);
const PACKET_STATUS = { active: ['可领', 'bound'], exhausted: ['已领完', 'pending'], expired: ['已过期', 'pending'], revoking: ['收回未完成', 'conflict'], revoked: ['已收回', 'conflict'] };
const PACKET_GRANT_STATUS = { active: ['可用', 'bound'], exhausted: ['已用完', 'pending'], expired: ['已过期', 'pending'], revoked: ['已收回', 'conflict'],
  paused_audit: ['待核算，已暂停', 'conflict'], upstream_unavailable: ['上游不可用', 'conflict'] };

// 发红包：在那台电脑上发它自己的原生 Agent，或转发它借入的 Agent（注明借自谁；不能转的列出原因、不可选）。表单里的输入框不随重画重建（打字不丢焦点），输入只更新合计与按钮。
// 总额先按推算填上；用户动过总额（输入框或滑杆）之后，推算只更新滑杆上限与提示，不再改用户的金额。滑杆按「每份整美分」的网格走（步长 N 美分），停在哪都能平分；
// 还没有推算上限（在推算、推算失败）或上限连一格都放不下时滑杆禁用，只能手输。
// 选项的值是「来源种类:ID」。
const sourceOf = value => { const at = value.indexOf(':'); return at < 0 ? null : { kind: value.slice(0, at), id: value.slice(at + 1) }; };
let pk = null;
const packetsDialog = makeDialog({ title: '发红包', close: '完成', onClose: () => { pk = null; } });
function openPackets(m) {
  const form = {
    agent: h('select', { 'aria-label': 'Agent', onchange: e => { pk.issuing = null; choosePacketAgent(e.target.value); } }),
    slider: h('input', { type: 'range', min: '0.01', step: '0.01', 'aria-label': '总额滑杆', oninput: () => {
      if (pk.form.slider.disabled) return;
      pk.edited = true;
      pk.issuing = null;
      pk.form.slider.value = pk.form.total.value = onGrid(pk.form.slider.value);
      drawPacketSummary();
    } }),
    total: h('input', { type: 'number', min: '0.01', step: '0.01', inputmode: 'decimal', 'aria-label': '总额（美元）', oninput: e => { pk.edited = true; pk.issuing = null; pk.form.slider.value = e.target.value; drawPacketSummary(); } }),
    shares: h('input', { type: 'number', min: '1', step: '1', inputmode: 'numeric', 'aria-label': '份数', oninput: () => { pk.issuing = null; syncSlider(); drawPacketSummary(); } }),
    custom: h('input', { type: 'number', min: '1', step: '1', inputmode: 'numeric', 'aria-label': '自定义天数', placeholder: '自定义天数',
      oninput: e => { pk.issuing = null; pk.days = e.target.value ? null : pk.days ?? 7; drawPacketDays(); drawPacketSummary(); } }),
    days: h('div', { class: 'segs', role: 'radiogroup', 'aria-label': '有效期' }),
    hint: h('p', { class: 'hint' }), summary: h('p', { class: 'hint', role: 'status' }), notice: h('div', { 'aria-live': 'polite' }),
    issue: h('button', { class: 'btn', type: 'button', onclick: issuePacket }, '发出红包'), list: h('ul', { class: 'glist' }),
  };
  form.shares.value = '1';
  form.slider.disabled = true;
  pk = { m, form, agents: null, agentsProblem: null, agent: null, estimate: null, estimateSeq: 0, edited: false, days: 7, busy: false, made: null, copied: false, problem: null, list: null, listProblem: null, revoking: new Set(), revokeErrors: new Map(),
    writingOff: new Set(), writeOffErrors: new Map() };
  packetsDialog.heading.textContent = multi ? `发红包 · ${m.name}` : '发红包';
  showDialog(packetsDialog);
  drawPackets();
  const mine = pk;
  ask(m, 'packets.sources').then(({ sources }) => { mine.agents = sources; }, e => { mine.agentsProblem = `读不到这台电脑的 Agent：${e.message}`; })
    .then(() => { if (pk === mine) drawPackets(); });
  readPackets(mine);
}
async function readPackets(mine) {
  try { mine.list = (await ask(mine.m, 'packets.list')).packets; mine.listProblem = null; } catch (e) { mine.listProblem = `读不到发过的红包：${e.message}`; }
  // 列表确认已收回完的（收回的回执可能丢了）：那一行的收回失败提示作废。
  for (const packet of mine.list ?? []) if (packet.status === 'revoked') mine.revokeErrors.delete(packet.packetId);
  if (pk === mine) drawPackets();
}
// 每次选 Agent 一个递增序号，只认最新那次的推算：快速换 Agent（含 A→B→A）时先发的晚到不算。
async function choosePacketAgent(agent) {
  const mine = pk, seq = ++mine.estimateSeq;
  Object.assign(mine, { agent: agent || null, estimate: null, problem: null });
  // 换了来源：上一个来源的上限作废，滑杆等新的推算。
  syncSlider();
  drawPackets();
  const source = agent && sourceOf(agent);
  if (!source) return;
  let estimate;
  try { estimate = await ask(mine.m, 'packets.estimate', { agent: source.id, sourceKind: source.kind }, undefined, 30_000); }
  catch (e) { estimate = { error: e.message }; }
  if (pk !== mine || seq !== mine.estimateSeq) return;
  mine.estimate = estimate;
  // 用户动过总额、或已提交过还待重试（重试要沿用同一 packetId 与同一金额）：推算只更新滑杆上限与提示，不改总额。
  if (!mine.edited && !mine.issuing && sliderGrid().usable) mine.form.total.value = onGrid(Math.min(estimate.estimatedRemainingMicroUsd / MICRO_USD, estimate.ceilingUsd));
  syncSlider();
  drawPackets();
}
// 滑杆的网格：N 份时一格 N 美分；上限是推算上限往下取到 N 美分的整数倍。没有推算上限、或上限不到一格（usable 为 false）就没有可停的档位。
function sliderGrid() {
  const shares = Number(pk.form.shares.value), n = Number.isSafeInteger(shares) && shares > 0 ? shares : 1;
  const ceiling = pk.estimate?.ceilingUsd ? Math.floor(Math.round(pk.estimate.ceilingUsd * 100) / n) * n : null;
  return { n, ceiling, usable: ceiling !== null && ceiling >= n };
}
const centsUsd = cents => (cents / 100).toFixed(2);
// 金额落到最近的格上，夹在一格与上限之间（只在有档位时用）。
function onGrid(usd) {
  const { n, ceiling } = sliderGrid();
  return centsUsd(Math.min(Math.max(n, Math.round(Math.round(Number(usd) * 100) / n) * n), ceiling));
}
// 份数、来源或推算上限变了：有档位就换网格、停到总额就近的格上，没有就禁用并去掉旧上限；总额输入框不动（手输的不能平分的金额照样按整美分对齐提示）。
function syncSlider() {
  const { form } = pk, { n, ceiling, usable } = sliderGrid();
  form.slider.disabled = !usable;
  form.slider.setAttribute('min', centsUsd(n));
  form.slider.setAttribute('step', centsUsd(n));
  if (!usable) return form.slider.removeAttribute('max');
  form.slider.setAttribute('max', centsUsd(ceiling));
  form.slider.value = onGrid(form.total.value || 0);
}
// 按表单现值算出要发的：每份按整美分对齐（与模块同一套 alignPacketBudget），不合规给 problem。
function packetDraft() {
  const { form } = pk, total = Number(form.total.value), shares = Number(form.shares.value), days = pk.days ?? Number(form.custom.value);
  if (!pk.agent) return { problem: '先选一个 Agent' };
  if (!(total > 0)) return { problem: '总额须大于 0' };
  if (!Number.isSafeInteger(shares) || shares < 1) return { problem: '份数须是正整数' };
  if (!Number.isSafeInteger(days) || days < 1 || days > 365) return { problem: '有效天数须是 1 到 365 的整数' };
  try { return { ...alignPacketBudget({ totalMicroUsd: Math.round(total * MICRO_USD), shares }), days, totalMicroUsd: Math.round(total * MICRO_USD) }; }
  catch (e) { return { problem: e.message }; }
}
function drawPacketSummary() {
  if (!pk) return;
  const draft = packetDraft(), { form } = pk;
  form.summary.className = draft.problem ? 'error' : 'hint';
  form.summary.textContent = draft.problem ?? `共 ${draft.shares} 份，每份 ${usd(draft.perShareMicroUsd)}，合计 ${usd(draft.actualTotalMicroUsd)}`
    + `${draft.adjusted ? `（按整美分对齐，原 ${usd(draft.totalMicroUsd)}）` : ''}；发出后 ${draft.days} 天、${formatTime(Date.now() + draft.days * DAY_MS)} 过期`;
  form.issue.disabled = pk.busy || Boolean(draft.problem);
  form.issue.textContent = pk.busy ? '正在签发…' : draft.adjusted ? `按 ${usd(draft.actualTotalMicroUsd)} 发出` : '发出红包';
}
function drawPacketDays() {
  fill(pk.form.days, PACKET_DAYS.map(days => h('button', { type: 'button', role: 'radio', class: pk.days === days ? 'on' : '', 'aria-checked': String(pk.days === days),
    onclick: () => { if (pk.days !== days || pk.form.custom.value !== '') pk.issuing = null; pk.days = days; pk.form.custom.value = ''; drawPacketDays(); drawPacketSummary(); } }, `${days} 天`)));
}
// 页面在 sandbox iframe（coda-view://）里，iOS WKWebView 下不算安全上下文，crypto.randomUUID 是 undefined；
// 用不受此限的 getRandomValues 拼一个 RFC 4122 v4 UUID（小写 8-4-4-4-12，正本按 UUID 校验 packetId）。
function uuidV4() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
// 发包的幂等号（pk.issuing）：没动过表单的超时或失败重试沿用同一个 packetId，正本据此给回已发的那个，不会发出第二个；
// 任一表单项一编辑就清掉（改了又改回原值也算新的一份），弹层关了（pk 作废）或发成功了同样换新号。
async function issuePacket() {
  const mine = pk, draft = packetDraft();
  if (!mine || mine.busy || draft.problem) return;
  Object.assign(mine, { busy: true, problem: null });
  // 置忙之后的每一步（含取幂等号、发出请求）都在 try 里：哪一步抛错都要解除忙碌、写出原因，按钮不能停在「正在签发…」。
  try {
    drawPackets();
    const source = sourceOf(mine.agent), input = { agent: source.id, sourceKind: source.kind, perShareMicroUsd: draft.perShareMicroUsd, shares: draft.shares, days: draft.days };
    mine.issuing ??= uuidV4();
    mine.made = await ask(mine.m, 'packets.issue', { ...input, packetId: mine.issuing }, undefined, 60_000);
    mine.copied = false;
    mine.issuing = null;
  } catch (e) { mine.problem = e?.message ?? String(e); }
  finally {
    mine.busy = false;
    if (pk === mine) { drawPackets(); readPackets(mine); }
  }
}
async function copyPacket() {
  const mine = pk;
  try { await coda.copy(mine.made.code); mine.copied = true; } catch (e) { mine.problem = `复制失败：${e.message}`; }
  if (pk === mine) drawPackets();
}
// 发过的、还能领的红包：随时再拿出它的分享码与二维码（正本里存着原签名的分享码）；`copy` 是顺带复制一次。
function showPacket(packet, copy) {
  state.menu = null;
  Object.assign(pk, { made: packet, copied: false, problem: null });
  drawPackets();
  if (copy) copyPacket();
}
async function revokePacket(packet) {
  const mine = pk;
  state.menu = null;
  mine.revoking.add(packet.packetId);
  drawPackets();
  // 收回没做完的原因记在这一行上，重读列表不清掉；重试成功才清。
  try { await ask(mine.m, 'packets.revoke', { packet: packet.packetId }, undefined, 30_000); mine.revokeErrors.delete(packet.packetId); }
  catch (e) { mine.revokeErrors.set(packet.packetId, `没有收回完：${e.message}`); }
  mine.revoking.delete(packet.packetId);
  readPackets(mine);
}
// 人工核销一轮待核算的（按 $0 解除待核算）：没落账的原因记在这个红包那一行上，重试成功才清。
async function writeOffRound(round) {
  const mine = pk;
  state.menu = null;
  mine.writingOff.add(round.packetId);
  drawPackets();
  try {
    await ask(mine.m, 'packets.writeOff', { grant: round.grantId, providerId: round.providerId, executionId: round.executionId }, undefined, 30_000);
    mine.writeOffErrors.delete(round.packetId);
  } catch (e) { mine.writeOffErrors.set(round.packetId, `核销没落账：${e.message}`); }
  mine.writingOff.delete(round.packetId);
  readPackets(mine);
}
function packetRow(packet) {
  const busy = pk.revoking.has(packet.packetId) || pk.writingOff.has(packet.packetId), claimed = packet.shares - packet.remainingShares;
  const failed = pk.revokeErrors.get(packet.packetId) ?? pk.writeOffErrors.get(packet.packetId), rounds = packet.unresolved ?? [];
  const audit = rounds.length ? ` · ${rounds.length} 轮待核算` : '';
  // 同一分钟可能有几轮：带上这份授权与这一轮执行号的短前缀，各项才分得开。
  const menu = [...rounds.map(round => ({ label: '人工核销（按 $0 解除待核算）',
      note: `${formatTime(round.updatedAt)} · 授权 ${round.grantId.slice(0, 8)} · 轮次 ${round.executionId.slice(0, 8)}`, run: () => writeOffRound(round) })),
    ...packet.status === 'active' ? [{ label: '复制分享码', run: () => showPacket(packet, true) }, { label: '查看分享码与二维码', run: () => showPacket(packet, false) }] : [],
    ...packet.status === 'revoked' ? [] : [packet.status === 'revoking'
      ? { label: '继续收回', note: '还有已领的没收回完', danger: true, run: () => revokePacket(packet) }
      : { label: '收回', note: '已领的也一并停用', danger: true, run: () => revokePacket(packet) }]];
  return shareRow({ key: `pk:${packet.packetId}`, name: packet.agentName, busy, sub: failed ?? `每份 ${usd(packet.perShareMicroUsd)} × ${packet.shares} · 已领 ${claimed} 份 · ${formatTime(packet.expiresAt)} 过期${audit}`,
    subKind: failed ? 'error' : null,
    badge: busy ? [pk.writingOff.has(packet.packetId) ? '核销中' : '收回中', 'busy'] : rounds.length ? ['待核算', 'conflict'] : PACKET_STATUS[packet.status] ?? PACKET_STATUS.expired,
    menu: menu.length ? menu : null });
}
function drawPackets() {
  if (!pk) return;
  // 按钮的禁用态与文案先画：后面哪块渲染出错，也不会让按钮停在上一次的忙碌态。
  drawPacketSummary();
  const { form, made } = pk;
  form.agent.disabled = pk.busy;
  fill(form.agent, h('option', { value: '' }, '选择要发的 Agent'), (pk.agents ?? []).map(one => {
    const value = `${one.kind}:${one.id}`;
    const label = one.kind === 'borrowed' ? `${one.title} · 借自 ${one.friendName}${one.problem ? `（${one.problem}）` : ''}` : one.title;
    const option = h('option', { value }, label);
    if (one.problem) option.setAttribute('disabled', '');
    if (value === pk.agent) option.setAttribute('selected', '');
    return option;
  }));
  form.agent.value = pk.agent ?? '';
  form.hint.className = pk.estimate?.error ? 'error' : 'hint';
  form.hint.textContent = pk.estimate?.error ? `读不到推算：${pk.estimate.error}，可直接手输总额` : pk.estimate?.hint ?? (pk.agent ? '正在推算可分享的额度…' : '');
  drawPacketDays();
  fill(form.notice, pk.problem ? h('p', { class: 'error', role: 'alert' }, pk.problem) : null);
  const result = made ? h('div', { class: 'stack' },
    h('p', { class: 'ok' }, `已发出：${made.agentName} · 每份 ${usd(made.perShareMicroUsd)} × ${made.shares} 份`),
    packetQr(made.code),
    h('div', { class: 'code-line mono selectable', 'aria-label': '红包分享码' }, h('span', { class: 'truncate' }, made.code)),
    h('div', { class: 'line' }, h('button', { class: 'btn', type: 'button', onclick: copyPacket }, pk.copied ? '已复制' : '复制分享码'),
      h('button', { class: 'btn quiet', type: 'button', onclick: () => { pk.made = null; drawPackets(); } }, '再发一个')),
    h('p', { class: 'hint center' }, '把分享码或二维码发给好友，对方在 Coda 客户端里识别后领取；每人限领一份。')) : null;
  const issueForm = made ? null : pk.agentsProblem ? h('p', { class: 'error' }, pk.agentsProblem) : pk.agents === null ? h('p', { class: 'empty' }, '正在读取…')
    : !pk.agents.length ? h('p', { class: 'empty' }, '这台电脑没有可发红包的 Agent')
      : h('div', { class: 'stack scope-form' }, h('label', { class: 'stack' }, 'Agent', form.agent), form.hint,
        h('label', { class: 'stack' }, '总额（美元）', form.slider, form.total), h('label', { class: 'stack' }, '份数', form.shares),
        h('div', { class: 'stack' }, '有效期', form.days, form.custom), form.summary, form.notice, h('div', { class: 'actions' }, form.issue));
  fill(packetsDialog.body, h('div', { class: 'stack' }, issueForm, result, h('h4', { class: 'sub-head' }, '发过的红包'), pk.form.list));
  drawPacketList();
}
// 二维码画不出（编码库抛错）时照样给出分享码与复制按钮，只在二维码处写明原因。
function packetQr(code) {
  try { return h('div', { class: 'qr' }, qrSvg(code)); }
  catch (e) { return h('p', { class: 'error', role: 'alert' }, `二维码画不出来：${e?.message ?? String(e)}，请复制分享码发给好友`); }
}
// 发过的红包单独重画（行尾菜单经整页 draw 开合），不动上面的输入框。
function drawPacketList() {
  if (!pk) return;
  fill(pk.form.list, pk.listProblem ? h('li', { class: 'error g-empty' }, pk.listProblem) : pk.list === null ? emptyRow('正在读取…')
    : pk.list.length ? pk.list.map(packetRow) : emptyRow('还没有发过红包'));
}

// 领红包：客户端识别到分享码后带 { claimPacket: { requestId, code, source } } 打开好友页。确认前只验签预览、不写任何东西。
let claim = null, previewSeq = 0;
const claimQueue = [];
const claimBusy = () => openDialog === claimDialog && claim?.phase === 'busy';
// 关掉时没领到的算取消（回执没送到的再关一次就是重送同一个结果）；排着的下一张等这张的回执送到再换上。
const claimDialog = makeDialog({ title: '领红包', close: '关闭', cancel: () => { if (!claimBusy()) closeDialog(); }, onClose: () => finishClaim(claim, 'cancelled') });
// 能领到的电脑：有身份的各台。
const claimTargets = () => members.filter(m => m.loaded && isAuthor(m.author));
// 未明的领取提交（点了领取、没收到确认）按已验签的「发放人根身份:红包号」记下当时用的根身份：关掉弹层再打开同一个红包也锁在这个身份上，
// 不能换身份再领一份。存在内存里，sessionStorage 能用时同步一份（只存 issuerRoot、packetId、root、expiresAt，不存分享码）；确认领到或过期后清掉。
const CLAIM_LOCKS = 'friends.claimLocks';
const claimLocks = new Map((() => { try { return Object.entries(JSON.parse(sessionStorage.getItem(CLAIM_LOCKS) ?? '{}')); } catch { return []; } })());
const lockKey = preview => `${preview.issuerRoot}:${preview.packetId}`;
function saveClaimLocks() {
  try { sessionStorage.setItem(CLAIM_LOCKS, JSON.stringify(Object.fromEntries(claimLocks))); } catch { /* 存不了就只留内存里的 */ }
}
function lockedRoot(preview) {
  const lock = claimLocks.get(lockKey(preview));
  if (lock && lock.expiresAt <= Date.now()) { claimLocks.delete(lockKey(preview)); saveClaimLocks(); return null; }
  return lock?.root ?? null;
}
// 结果（outcome）定下就不再改；completed 只在客户端收下回执之后才置上。
function finishClaim(c, outcome) {
  if (!c || c.completed || c.syncing) return;
  c.outcome ??= outcome;
  sendReceipt(c);
}
// 送回执：没送到的留着 requestId 与结果、提示失败给「重试」，重试只重送这一个回执，不再领。送到了才换下一张。
async function sendReceipt(c) {
  Object.assign(c, { syncing: true, syncError: null });
  try {
    // 客户端没有这个接口也是没送到：同样留着重试，不当已完成。
    if (typeof coda.completePacketClaim !== 'function') throw new Error('这个客户端收不了领取结果，请升级客户端');
    await coda.completePacketClaim({ requestId: c.requestId, outcome: c.outcome });
    c.completed = true;
  } catch (e) { c.syncError = e?.message ?? String(e); }
  c.syncing = false;
  // 重试送到了取消的回执：弹回来的那层收掉。
  if (c.completed && c.outcome === 'cancelled' && claim === c && openDialog === claimDialog) closeDialog();
  else if (claim === c) drawClaim();
  flushClaim();
}
function requestClaim(args) {
  const one = args?.claimPacket;
  if (typeof one?.requestId !== 'string' || typeof one.code !== 'string') return;
  claimQueue.push(one);
  flushClaim();
}
// 当前这张没完成（还开着、领取在途或失败后等用户再试或关掉、回执还没送到）就不被新来的顶掉：新的按到达先后排着，一张完成再弹下一张；
// 回执没送到的那张关掉后又弹回来给人重试。别的弹层（如添加好友）开着时也排着，等它关了再弹，不叠两层。
function flushClaim() {
  if (!firstRead || openDialog && openDialog !== claimDialog) return;
  if (claim && !claim.completed) {
    if (claim.syncError && !openDialog) { showDialog(claimDialog); drawClaim(); }
    return;
  }
  if (!claimQueue.length) return;
  const { requestId, code } = claimQueue.shift();
  // 前一张已完成、还开着（领到的结果）：换下去。
  if (openDialog === claimDialog) closeDialog();
  // 几台都是同一个身份：默认领到第一台在线的，都离线才退回第一台。分属不同身份（每个身份各限领一份）：不预选，要用户自己选领到哪个身份。
  const targets = claimTargets(), preset = new Set(targets.map(m => m.author)).size > 1 ? null : targets.find(m => !m.offline) ?? targets[0] ?? null;
  const mine = claim = { requestId, code, phase: 'loading', preview: null, target: preset, error: null, completed: false };
  showDialog(claimDialog);
  if (!targets.length) return Object.assign(mine, { phase: 'error', error: '这里没有建好身份的电脑，领不了红包：先在客户端「设置 › 身份」创建身份' }), drawClaim();
  previewClaim(mine);
}
// 预览与好友关系都按此刻选中的那台读：换一台就重读；还没选（几个身份）的先用一台在线的解码给人看，不说好友关系。每次预览一个递增序号，
// 只认最新那次的答复；已在领取或领完了的不再被预览改写（A→B→A 切回同一台时，先发的那次晚到也不算）。
function previewClaim(c) {
  const seq = c.previewSeq = ++previewSeq, targets = claimTargets();
  Object.assign(c, { phase: 'loading', preview: null, error: null });
  drawClaim();
  ask(c.target ?? targets.find(m => !m.offline) ?? targets[0], 'packets.preview', { code: c.code }, undefined, 15_000).then(preview => ({ phase: 'ready', preview }),
    e => ({ phase: 'error', error: `这个红包读不出来：${e.message}` })).then(next => {
    if (seq !== c.previewSeq || c.phase === 'busy' || c.phase === 'done') return;
    Object.assign(c, next);
    // 这个红包之前有未明的提交：恢复那个身份的锁，选着别的身份的那台就取消选中。
    c.root ??= next.preview && lockedRoot(next.preview);
    if (c.root && c.target && c.target.author !== c.root) c.target = null;
    if (claim === c) drawClaim();
  });
}
// 第一次提交就记下用的根身份（root）：没领到（断网、回执丢了）回到 ready 后只能在同一身份的电脑上重试核对，不能换身份再领一份。
async function confirmClaim() {
  const c = claim;
  if (!c || c.phase !== 'ready' || !c.target || c.root && c.target.author !== c.root) return;
  const hadLock = Boolean(c.root);
  Object.assign(c, { phase: 'busy', error: null, attempted: true, root: c.root ?? c.target.author });
  claimLocks.set(lockKey(c.preview), { issuerRoot: c.preview.issuerRoot, packetId: c.preview.packetId, root: c.root, expiresAt: c.preview.expiresAt });
  saveClaimLocks();
  drawClaim();
  try { c.result = await ask(c.target, 'packets.claim', { code: c.code, expectedRoot: c.root }, undefined, 30_000); }
  catch (e) {
    // 模块明确什么也没写（refused）且这是头一次提交：撤掉这次记下的身份锁，可以改选别的身份；之前已有结果不明的提交就留着原来的锁。
    if (e.refused && !hadLock) {
      claimLocks.delete(lockKey(c.preview));
      saveClaimLocks();
      c.root = null;
    }
    Object.assign(c, { phase: 'ready', error: `没有领到：${e.message}` });
    if (claim === c) drawClaim();
    return;
  }
  c.phase = 'done';
  claimLocks.delete(lockKey(c.preview));
  saveClaimLocks();
  finishClaim(c, 'claimed');
  if (claim === c) drawClaim();
}
// 结果已定、回执没送到客户端：提示并给「重试」，只重送同一个回执。
const receiptRetry = c => (c.syncError ? h('div', { class: 'stack' }, h('p', { class: 'error', role: 'alert' }, `${c.outcome === 'claimed' ? '已领到' : '已取消领取'}，但没能告诉客户端：${c.syncError}`),
  h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', onclick: () => { if (!c.syncing) sendReceipt(c); } }, '重试'))) : null);
const CLAIM_STATUS = { paused_audit: '已领取，这份额度当前因待核算暂停使用', expired: '这份之前领到的红包已过期，不能再用了',
  revoked: '这份之前领到的红包已被收回，不能再用了', exhausted: '这份之前领到的红包额度已用完' };
function drawClaim() {
  const c = claim;
  if (!c) return;
  const { preview } = c, targets = claimTargets(), done = c.phase === 'done';
  claimDialog.heading.textContent = '领红包';
  if (c.outcome === 'cancelled') return fill(claimDialog.body, receiptRetry(c));
  // 选中的那台离线或预览失败也留着选择器，好换到别的在线电脑。分属几个身份的标出各台的身份；提交过的，别的身份的电脑不能再选。
  const mixed = new Set(targets.map(m => m.author)).size > 1, titles = memberTitles(members);
  const choose = targets.length > 1 && !done ? h('div', { class: 'opts', role: 'radiogroup', 'aria-label': '领到哪台电脑' },
    h('span', { class: 'g-name' }, '领到哪台电脑'),
    targets.map(m => {
      const locked = Boolean(c.root) && m.author !== c.root;
      const sub = [mixed ? `身份 ${titles.get(m.author)}` : null, m.offline ? '离线' : null, locked ? '已用另一个身份提交过领取' : null].filter(Boolean).join(' · ');
      return h('label', { class: `opt${c.target === m ? ' on' : ''}` },
        h('input', { type: 'radio', name: 'claim-target', checked: c.target === m, disabled: c.phase === 'busy' || locked,
          onchange: () => { if (locked) return; c.target = m; previewClaim(c); } }),
        h('span', { class: 'g-info' }, h('span', { class: 'g-name' }, m.name), sub ? h('span', { class: 'g-sub' }, sub) : null));
    })) : null;
  const pick = !mixed || done ? null : c.root ? h('p', { class: 'hint' }, `已用「${titles.get(c.root)}」这个身份提交过领取：只能在这个身份的电脑上重试或查询，不能换身份再领一份`)
    : !c.target ? h('p', { class: 'hint' }, '这几台电脑属于不同的身份，每个身份限领一份：先选好领到哪台电脑') : null;
  if (c.phase === 'loading' || c.phase === 'error') {
    return fill(claimDialog.body, h('div', { class: 'stack' }, h('p', { class: c.phase === 'error' ? 'error' : 'empty' }, c.error ?? '正在核对红包…'), pick, choose));
  }
  const expired = preview.expiresAt <= Date.now();
  // 领到或查回的按正本此刻的状态说：只有 active 才说会出现在借入的 Agent 里；没给或不认识的状态只说查到了记录，不说能用。
  const status = c.result?.status;
  const said = Object.hasOwn(CLAIM_STATUS, status ?? '') ? CLAIM_STATUS[status] : '已查到这份领取记录，暂时读不出它现在能不能用';
  fill(claimDialog.body, h('div', { class: 'stack' },
    personView(preview.issuerRoot, memberTitles(members).get(preview.issuerRoot) ?? identityTitles([preview.issuerRoot]).get(preview.issuerRoot), h('div', { class: 'secondary' }, '发来的红包')),
    h('dl', { class: 'facts' }, ...fact('Agent', preview.agentName), ...fact('每份金额', usd(preview.perShareMicroUsd)), ...fact('份数', `共 ${preview.shares} 份，每人限领一份`),
      ...fact('过期时间', `${formatTime(preview.expiresAt)}（${daysLeft(preview.expiresAt)}）`)),
    preview.friend || !c.target ? null : h('p', { class: 'warn-box' }, '发红包的人还不是你的好友：要先互加好友才能领。'),
    expired && !done ? h('p', { class: 'warn-box' }, '红包已过期，领不了新的一份；之前领到过的可以查回来。') : null,
    pick, choose,
    c.error ? h('p', { class: 'error', role: 'alert' }, c.error) : null,
    done ? [status === 'active' ? h('p', { class: 'ok' }, `已领到${multi ? `「${c.target.name}」` : ''}：稍后会出现在 TA 的「借入的 Agent」里`) : h('p', { class: 'warn-box' }, said), receiptRetry(c)]
      : h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', disabled: c.phase === 'busy' || !c.target, onclick: confirmClaim },
        c.phase === 'busy' ? '正在领取…' : expired ? '查询已领结果' : '领取'))));
}

// ---- 网络节点 ----
const canNet = () => typeof coda.friendNodes === 'function';
const NO_CREDS = '需在有网络凭据的设备上移除';
const netIcon = () => svg('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'aria-hidden': 'true' },
  svg('circle', { cx: 12, cy: 5, r: 2.4 }), svg('circle', { cx: 5, cy: 18, r: 2.4 }), svg('circle', { cx: 19, cy: 18, r: 2.4 }), svg('path', { d: 'M11 7.2 6 15.8M13 7.2l5 8.6M7.6 18h8.8' }));
const unreadableText = (data, verb) => `${data.unreadable.map(u => u.name).join('、')} 读不到，暂时不能${verb}`;
function heldText(ids = []) {
  const names = ids.map(id => members.find(m => m.id === id)?.name).filter(Boolean);
  if (!names.length) return `还有后端认着它，先在${ids.length > 1 ? '那几台' : '那台'}上移除好友`;
  if (names.length < ids.length) return `${names[0]} 等 ${ids.length} 台还认着它，先在那几台上移除好友`;
  return `${names.join('、')} 还认着它，先在${names.length > 1 ? '那几台' : '那台'}上移除好友`;
}
// lastSeen：基座给 RFC 3339 字符串，控制服务器也可能给毫秒数；解析不出就当没有。
const lastSeenMs = v => { const ms = typeof v === 'string' ? Date.parse(v) : v; return typeof ms === 'number' && Number.isFinite(ms) ? ms : null; };
// 一次好友节点操作：同一时间只放一个进来；node 给了就在那一行显示忙碌。task 自己处理失败，结束后统一重画。
async function exclusive(m, node, task) {
  if (netBusy) return;
  netBusy = true;
  if (node) { m.fn.busy.add(node); m.fn.errors.delete(node); m.fn.readErrors.delete(node); m.fn.blocks.delete(node); }
  const running = task();
  draw();
  try { await running; } finally { netBusy = false; if (node) m.fn.busy.delete(node); draw(); }
}
// 读：不弹确认框；顺带记下每个节点的名字。没有网络凭据（not_found）记在这台上；读成功就撤掉没凭据、已收回和读取失败的旧记录，已有的阻止提示按这次的结果重算，当前这个节点由调用方重判。
async function readNodes(m) {
  try {
    const data = await coda.friendNodes({ machine: m.id });
    m.fn.noCreds = false;
    m.fn.readErrors.clear();
    for (const node of m.fn.blocks.keys()) {
      const found = data.nodes.find(n => n.node === node);
      if (!data.complete) m.fn.blocks.set(node, unreadableText(data, '移除'));
      else if (found?.state === 'friend') m.fn.blocks.set(node, heldText(found.heldBy));
      else m.fn.blocks.delete(node);
    }
    for (const n of data.nodes) { m.fn.names.set(n.node, n.name); m.fn.done.delete(n.node); }
    return { data };
  } catch (error) { if (error?.code === 'not_found') m.fn.noCreds = true; return { error }; }
}
// 删：确认框由客户端弹。成功、或节点已删只是待移除没结清（effects: some）算已收回；取消什么也不留；别的错误写在行上。给回错误。
async function dropNode(m, node) {
  const f = m.fn;
  try { await coda.removeFriendNode({ machine: m.id, node }); f.done.add(node); return null; } catch (error) {
    if (error?.effects === 'some') f.done.add(node);
    else if (error?.code === 'not_found') f.noCreds = true;
    else if (error?.code !== 'canceled') f.errors.set(node, error?.message ?? String(error));
    return error;
  }
}

const net = { dialog: makeDialog({ title: '网络节点', close: '完成', onClose: () => { netView = null; } }) };
function openNet(m) {
  netView = { m, phase: 'loading', data: null, error: '' };
  showDialog(net.dialog);
  loadNet(netView);
}
const loadNet = view => exclusive(view.m, null, async () => {
  Object.assign(view, { phase: 'loading', error: '' });
  const { data, error } = await readNodes(view.m);
  if (netView !== view) return;
  if (data) Object.assign(view, { phase: 'ready', data });
  else if (error?.code === 'canceled') closeDialog();
  else if (error?.code === 'not_found') view.phase = 'notfound';
  else Object.assign(view, { phase: 'error', error: error?.message ?? String(error) });
});
const deleteFromDrawer = (view, node) => exclusive(view.m, node, async () => {
  const error = await dropNode(view.m, node);
  if (error?.code === 'not_found' && netView === view) view.phase = 'notfound';
});

function nodeRow(view, n, kind) {
  const f = view.m.fn, busy = f.busy.has(n.node), error = f.errors.get(n.node);
  return h('li', { class: `g-row stripe ${kind}` },
    h('span', { class: 'g-info' },
      h('span', { class: 'g-name truncate selectable' }, n.name),
      h('span', { class: 'g-sub meta' }, h('span', { class: `dot ${n.online ? 'ok-dot' : 'off-dot'}` }),
        n.online ? '在线' : lastSeenMs(n.lastSeen) !== null ? `${formatTime(lastSeenMs(n.lastSeen))} 离线` : '离线', ' · ', n.state === 'pending' ? '已断交' : '未完成互认'),
      error ? h('span', { class: 'g-sub error' }, error) : null),
    n.inviteOpen ? h('span', { class: 'badge pending' }, '邀请待用')
      : busy ? h('span', { class: 'badge busy' }, '正在删除…')
      : h('button', { class: 'btn danger small', type: 'button', disabled: netBusy || !view.data.complete, onclick: () => deleteFromDrawer(view, n.node) }, '删除'));
}
function nodeGroup(view, title, dot, kind, nodes) {
  return nodes.length ? h('div', { class: 'group' },
    h('h4', { class: 'sub-head' }, h('span', { class: `dot ${dot}` }), title, h('span', { class: 'count' }, String(nodes.length))),
    h('ul', { class: 'glist' }, nodes.map(n => nodeRow(view, n, kind)))) : null;
}
function drawNet() {
  const view = netView, { m, phase, data } = view;
  net.dialog.heading.textContent = multi ? `网络节点 · ${m.name}` : '网络节点';
  const reread = h('button', { class: 'btn quiet small', type: 'button', disabled: netBusy, onclick: () => loadNet(view) }, '重新读取');
  if (phase !== 'ready') {
    return fill(net.dialog.body, phase === 'loading' ? h('p', { class: 'empty' }, '正在读取…') : phase === 'notfound' ? h('p', { class: 'empty' }, NO_CREDS)
      : h('div', { class: 'stack' }, h('p', { class: 'error selectable' }, view.error), h('div', { class: 'line' }, reread)));
  }
  const nodes = data.nodes.filter(n => n.state !== 'friend' && !m.fn.done.has(n.node));
  fill(net.dialog.body, h('div', { class: 'stack' },
    h('div', { class: 'line' }, h('span', { class: 'tag' }, data.network.kind === 'headscale' ? 'Headscale' : 'Tailscale'), h('span', { class: 'secondary selectable' }, data.network.name)),
    data.complete ? null : h('div', { class: 'note-box' }, unreadableText(data, '删除'), h('span', { class: 'spacer' }), reread),
    nodeGroup(view, '本空间邀请带入的', 'ok-dot', 'attr', nodes.filter(n => n.attributed)),
    nodeGroup(view, '归属未确认', 'warn-dot', 'unk', nodes.filter(n => !n.attributed)),
    nodes.length ? null : h('p', { class: 'empty' }, '没有残留节点')));
}

// 移除好友后留在网络里的节点：不需要网络凭据就能看到，点「重试」才读、才删。
function retryRemoval(m, node) {
  return exclusive(m, node, async () => {
    const f = m.fn, { data, error } = await readNodes(m);
    if (error) { if (error.code !== 'canceled' && error.code !== 'not_found') f.readErrors.set(node, error.message); return; }
    const found = data.nodes.find(n => n.node === node);
    if (!data.complete) f.blocks.set(node, unreadableText(data, '移除'));
    else if (!found) f.done.add(node);
    else if (found.state === 'friend') f.blocks.set(node, heldText(found.heldBy));
    else await dropNode(m, node);
  });
}
function removalRow(m, { node, since }) {
  const f = m.fn, name = f.names.get(node), error = f.errors.get(node) ?? f.readErrors.get(node) ?? f.blocks.get(node);
  return h('li', { class: 'g-row' },
    h('span', { class: 'g-info' },
      h('span', { class: `g-name truncate selectable${name ? '' : ' mono'}` }, name ?? `节点 ${node}`),
      h('span', { class: f.noCreds || !error ? 'g-sub' : 'g-sub error' }, f.noCreds ? NO_CREDS : error ?? `${formatTime(since)} 移除`)),
    f.busy.has(node) ? h('span', { class: 'badge busy' }, '正在移除…')
      : f.noCreds ? null : h('button', { class: 'btn quiet small', type: 'button', disabled: netBusy, onclick: () => retryRemoval(m, node) }, '重试'));
}
function removalBlock(m) {
  const removals = canNet() ? (m.entry?.status?.networkRemovals ?? []).filter(r => !m.fn.done.has(r.node)) : [];
  return removals.length ? h('div', { class: 'netblock' },
    h('h3', { class: 'sub-head' }, h('span', { class: 'dot warn-dot' }), '网络节点待移除', h('span', { class: 'count' }, String(removals.length))),
    h('ul', { class: 'glist' }, removals.map(r => removalRow(m, r)))) : null;
}

function friendTile(m, row) {
  const count = row.channels.length, pending = row.channels.filter(c => c.status === 'pending').length;
  const meta = row.short ? `@${row.short}` : '密钥未互认';
  return h('li', {}, h('button', { class: 'f-tile', type: 'button', 'aria-label': `${row.title}，${STATUS_TEXT[row.status]}${count > 1 ? `，${count} 条连接` : ''}`, onclick: () => openDetail(m, row) },
    avatar(rowAvatar(row), 'sm'),
    h('span', { class: 'f-info' }, h('span', { class: 'f-name truncate' }, accordName({ author: row.author, title: row.title })),
      h('span', { class: 'f-meta truncate' }, count > 1 ? `${meta} · ${count} 条连接${row.status === 'bound' && pending ? `（${pending} 待互认）` : ''}` : meta)),
    h('span', { class: `badge ${row.status}` }, STATUS_TEXT[row.status])));
}

const sessionSharing = new Map();
function sharingFor(m) {
  if (!sessionSharing.has(m.id)) sessionSharing.set(m.id, { list: null, targets: null, target: null, friend: '', busy: false, problem: '' });
  return sessionSharing.get(m.id);
}

async function readSessionShares(m) {
  const sharing = sharingFor(m);
  try { sharing.list = await ask(m, 'sessions.list'); sharing.problem = ''; }
  catch (error) { sharing.problem = error.message; }
  draw();
}

async function chooseSession(m, target = null) {
  const sharing = sharingFor(m);
  sharing.open = true;
  sharing.target = target;
  sharing.friend = '';
  sharing.choosing = true;
  if (target) { draw(); return; }
  sharing.busy = true;
  draw();
  try { sharing.targets = await ask(m, 'sessions.targets'); sharing.problem = ''; }
  catch (error) { sharing.problem = error.message; }
  finally { sharing.busy = false; draw(); }
}

async function actOnSessionShare(m, operation, input) {
  const sharing = sharingFor(m);
  if (sharing.busy) return;
  sharing.busy = true;
  sharing.problem = '';
  draw();
  try {
    await ask(m, 'sessions.' + operation, input);
    if (operation === 'grant') sharing.choosing = false;
    await readSessionShares(m);
  } catch (error) { sharing.problem = error.message; }
  finally { sharing.busy = false; draw(); }
}

function sessionSharePicker(m, rows, sharing) {
  const friends = rows.filter(row => row.author && row.channels.some(channel => channel.status === 'bound'));
  const targets = sharing.targets ?? [];
  const targetKey = one => one.kind + '/' + one.id;
  const select = (label, current, choices, changed) => h('label', {}, label,
    h('select', { 'aria-label': label, onchange: event => { changed(event.target.value); draw(); }, disabled: sharing.busy },
      h('option', { value: '', selected: !current }, '请选择'),
      choices.map(([key, title]) => h('option', { value: key, selected: current === key }, title))));
  return h('div', { class: 'line' },
    sharing.target && !sharing.targets ? h('span', {}, sharing.target.title || sharing.target.id)
      : select('会话', sharing.target ? targetKey(sharing.target) : '', targets.map(target => [targetKey(target), target.title]),
        key => { sharing.target = targets.find(target => targetKey(target) === key) ?? null; }),
    select('好友', sharing.friend, friends.map(row => [row.author, row.title || shortAuthor(row.author)]), key => { sharing.friend = key; }),
    h('button', { class: 'pill strong', type: 'button', disabled: sharing.busy || !sharing.friend || !sharing.target,
      onclick: () => actOnSessionShare(m, 'grant', { friend: sharing.friend, target: sharing.target }) }, '授权只读'),
    h('button', { class: 'pill', type: 'button', disabled: sharing.busy, onclick: () => { sharing.choosing = false; draw(); } }, '取消'));
}

function sessionShareSection(m, rows, offline) {
  const sharing = sharingFor(m);
  const button = (label, action) => h('button', { class: 'btn quiet small', type: 'button', disabled: offline || sharing.busy, onclick: action }, label);
  const rowFor = (entry, action) => h('li', { class: 'line' }, h('span', {}, entry.target?.title || entry.target?.id || '会话'), action);
  const granted = (sharing.list?.granted ?? []).map(entry => rowFor(entry, button('撤销', () => actOnSessionShare(m, 'revoke', { id: entry.id }))));
  const received = (sharing.list?.received ?? []).map(entry => rowFor(entry, button('打开只读会话', async () => {
    try { await coda.open('coda://shared-sessions/' + entry.id + '?author=' + encodeURIComponent(entry.from), via(m)); }
    catch (error) { sharing.problem = error.message; draw(); }
  })));
  return h('details', { class: 'session-sharing', open: sharing.open === true, ontoggle: event => {
    if (event.target.open === (sharing.open === true)) return;
    sharing.open = event.target.open;
    if (sharing.open && !offline) void readSessionShares(m);
    draw();
  } }, h('summary', {}, '会话共享'), sharing.open ? [
    h('div', { class: 'line' }, button('授权好友只读…', () => chooseSession(m)), button('刷新', () => readSessionShares(m))),
    sharing.choosing ? sessionSharePicker(m, rows, sharing) : null,
    sharing.problem ? h('p', { class: 'error' }, sharing.problem) : null,
    sharing.list ? [
      h('h4', {}, '我授出的会话'), h('ul', { class: 'glist' }, granted.length ? granted : emptyRow('暂无')),
      h('h4', {}, '好友分享给我的会话'), h('ul', { class: 'glist' }, received.length ? received : emptyRow('暂无')),
    ] : null] : null);
}

function requestSessionShare(args) {
  const target = args?.sessionShare, m = members[0];
  if (!target?.id || !target.kind || !m) return;
  sharingFor(m).targets = null;
  void chooseSession(m, target);
  void readSessionShares(m);
}

// 每台电脑一节；只有一台时没有节标题，也不重复画身份卡上已有的状态条和「添加好友」。
function drawSection({ member: m, title, offline, rows }) {
  const summary = accordStatusSummary(m.entry, rows);
  // 几台时状态条只在有需要提示的状态（证书有问题、待互认、冲突）时出；只有一台时状态条在身份卡上。
  const attention = summary.cert !== 'active' || summary.friends.pending || summary.friends.conflict;
  return h('section', {},
    h('h2', { class: 'sec' }, title ?? '好友', h('span', { class: 'count', hidden: !rows.length }, String(rows.length)),
      offline && multi ? h('span', { class: 'badge pending' }, '离线') : null,
      canNet() ? [h('span', { class: 'spacer' }), h('button', { class: 'kebab', type: 'button', title: '网络节点', 'aria-label': '网络节点', disabled: netBusy, onclick: () => openNet(m) }, netIcon())] : null),
    multi && offline ? h('p', { class: 'hint' }, OFFLINE_HINT) : null,
    multi && attention ? statusTiles(m, rows) : null,
    multi && state.groupNotice.has(m.id) ? h('p', { class: 'error' }, state.groupNotice.get(m.id)) : null,
    multi ? h('div', { class: 'line' }, h('button', { class: 'pill', type: 'button', onclick: () => openGroups(m) }, '群聊'), h('button', { class: 'pill', type: 'button', onclick: () => openPackets(m) }, '发红包'),
      h('button', { class: 'pill strong', type: 'button', onclick: () => openInvite(m) }, '添加好友')) : null,
    rows.length ? h('ul', { class: 'friends' }, rows.map(row => friendTile(m, row))) : multi ? null : h('p', { class: 'empty' }, '还没有好友。点上方「添加好友」，粘贴对方发来的邀请即可。'),
    sessionShareSection(m, rows, offline), removalBlock(m));
}

const page = h('div', { class: 'page' });
function draw() {
  if (!firstRead) return;
  const titles = memberTitles(members), sections = friendSections(members, titles);
  drawn = sections;
  const ids = identities(members);
  if (!ids.length) ids.push({ author: null, signer: null, members: [] });
  fill(page, ids.map(id => drawHero(id, sections, titles)), sections.map(drawSection));
  if (state.detail) { if (detailRow()) drawDetail(); else closeDialog(); }
  drawPicker();
  drawLendPicker();
  if (netView) drawNet();
  drawPacketList();
  flushAdd();
  flushClaim();
}

picker.dialog.scrim.hidden = true;
root.replaceChildren(page, detail.dialog.scrim, invite.dialog.scrim, picker.dialog.scrim, net.dialog.scrim, packetsDialog.scrim, claimDialog.scrim);

loadAccordName(() => { draw(); drawGenerated(); drawAccept(); });
coda.header({ text: '好友' }).catch(() => {});
requestAdd(coda.args);
requestSessionShare(coda.args);
requestClaim(coda.args);
coda.on('context', ({ args }) => { requestAdd(args); requestSessionShare(args); requestClaim(args); });
start();
