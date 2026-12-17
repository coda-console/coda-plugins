// 好友页：各台电脑的 Accord 身份（Hero）、全空间好友列表与资源化的好友详情、统一的授予与发红包表单、添加好友、领红包、网络节点。目录聚合视图（清单 directoryViews）。
// 读：一个不带 machine 的 coda.watch 读目录里各台模块写下的 friends/machine@1（本机 Accord 身份与好友摘要，lib/machine-record.mjs），先读齐一次再画，
// 按条目的 owner 对到视图里的成员（lib/view-members.mjs）；离线的电脑照样显示它最后写下的，并标出离线（看 coda/machine@1 的 offline）；没有这条记录的成员不出现。
// 好友列表是全空间好友读模型（spaceFriends）：经个人证书认证的按 rootAuthor 合并成一位个人好友，写出全空间几台可达；
// 历史裸机器绑定、待互认、未认证的通道按接入它的那台电脑单独成条，明示所属电脑，绝不并入个人好友。
// 好友详情：个人 → 我授给 TA / TA 授给我 → 资源类型筛选（全部 / 会话 / Agent / 远程执行机器）→ 统一资源行（resource-model.mjs 的投影，会话经 session-adapter.mjs）；
// 每行写明类型、资源名、持有机、权限范围、状态与归属，带这一行能做的动作。通道明细、冲突提示、单机解绑与逐机移除收在次级的「连接详情」里。
// 写（授予、改范围、改名、撤销、发红包）都走统一写管线（share-form.mjs 的 createWrites）：带唯一 requestId、锁定原路径与正本机，结果不明的按恢复状态机自动重试或只读查回。
// 添加好友、互认、移除等（coda/accord@1 的 accept、handshake、remove）都带 { machine } 发往它所在的那一台，那台离线时失败并写出原因。
// 领红包只由客户端带 args.claimPacket（初次打开的 coda.args 或之后的 context）打开确认弹层，页内没有手动领取的入口；确认前只做验签预览，
// 几台电脑时须选定领到哪一台（分属几个身份时不预选，第一次提交后锁定那个身份），确认领到后回 completePacketClaim('claimed')，取消或关闭回 'cancelled'；
// 回执送到了才算这张完成、才换排着的下一张（先来先弹），没送到的留着同一个结果给人重试。
// 网络节点（friendNodes / removeFriendNode，试用）：分节标题行的入口打开抽屉，列出入了网却没完成互认的残留节点，删除由客户端弹确认框；
// 移除好友后留在网络里的节点（status.networkRemovals）显示在分节里，用户点「重试」才读、才删，页面不会自己调用。
// 弹层是一叠：role="dialog"、aria-modal、aria-labelledby；Escape 一次收一层，关掉后焦点回到打开它的那个元素。表单的输入框不随页面的整体重画重建。
// 昵称、头像都由 Accord 公钥推出（WebView 标准库 coda-view://lib/v1/accord.js、avatar.mjs）；昵称的统一样式由 accord-name.mjs 异步接入。
// 节点名等外来数据一律用 textContent / DOM API 渲染，从不拼 HTML 字符串。
import { identityTitles, isAuthor, shortAuthor } from 'coda-view://lib/v1/accord.js';
import { accordStatusSummary, resolveAvatar } from '../lib/avatar.mjs';
import { encodeInvite, parseInvite } from '../lib/friends.mjs';
import { applyEntry, applyOffline, identities, listMembers, memberOf, memberTitles, spaceFriends } from '../lib/view-members.mjs';
import { accordName, loadAccordName } from './accord-name.mjs';
import { ACCESS } from './directory-form.mjs';
import { byFocusId, fill, focusable, h, identiconSvg, keepFocus, qrSvg, svg } from './dom.mjs';
import { packagedEntry, packagedHints } from './packaged-navigation.mjs';
import { createPacketForm, daysLeft, usd } from './packet-form.mjs';
import { UNSYNCED_SCOPE, execGrantFriend, projectResources, trackNotices } from './resource-model.mjs';
import * as models from './model-adapter.mjs';
import * as sessions from './session-adapter.mjs';
import { TYPE_TEXT, createShareForm, createWrites, holderLabel, writeNote } from './share-form.mjs';

const ACCORD = 'coda/accord@1', LOCAL = { kind: ACCORD, id: 'local' };
const MACHINE_RECORD = 'friends/machine@1', MACHINE = 'coda/machine@1', PLUGIN = 'coda/plugin@1';
const coda = window.coda;
const root = document.getElementById('root');
const STATUS_TEXT = { bound: '已互认', pending: '待互认', conflict: '密钥冲突', held: '无好友连接' };
const OFFLINE_HINT = '这台电脑离线，显示的是它最后一次写下的身份与好友；添加、互认、移除等操作要等它回来才能做。';
const OFFLINE_POLL_MS = 30_000;
// 详情开着时重读 Agent 借出与借入的间隔：「使用中」跟着桥上的连接出现、消失。
const LEND_POLL_MS = 5000;

// 视图里的每台电脑各存一份数据；没有 friends/machine@1 记录的 `loaded` 为 false。成员在页面生命周期内只增不减：会话入口写明的持有机不在视图里时
// （如单网关页面），核对过后补进来，当作一台没装好友插件的成员（见 flushShare）。
// 节点的名字、忙碌、错误、已收回按（电脑, 控制服务器节点 ID）记在 m.fn 里，不与好友通道的 state.busy / state.notice 混用（那两个按好友、电脑和 Accord 的 node 记）。
const pageMember = m => ({ ...m, rows: new Map(), removals: new Map(), entry: null, author: null, friends: [], loaded: false, fn: { names: new Map(), done: new Set(), busy: new Set(), errors: new Map(), readErrors: new Map(), blocks: new Map(), noCreds: false } });
const members = listMembers(coda).map(pageMember);
const multi = members.length > 1;
let firstRead = false, loadError = null;   // firstRead：第一次读完（成功或失败）才画，之后记录变了才重画
// writing：此刻在途的重新互认、移除（按行键）；busy 里另有移除成功、等推送拿掉的通道，不算在途。
const state = { busy: new Set(), writing: new Set(), notice: new Map(), heroNotice: new Map(), groupNotice: new Map(), detail: null, removing: null, menu: null };
let netBusy = false, netView = null; // 同一页同一时间只有一个好友节点操作在途；netView 是开着的抽屉里读到的内容
const via = m => ({ machine: m.id });
const memberById = id => (typeof id === 'string' ? members.find(m => m.id.toLowerCase() === id.toLowerCase()) : undefined);
// 模型服务的持有机不在这一页（如只在网关上打开）：model-adapter 经空间机器目录核对过就补进成员（没装好友插件），之后选择器、授出、列出与撤销都直接对它。
const joinHolder = holder => { if (!memberById(holder.id)) members.push(pageMember(holder)); };
// 一台机器的名字：视图里的成员用成员名，好友的机器钥匙用短公钥，别的用短 ID。
const machineName = id => memberById(id)?.name ?? (isAuthor(id) ? `@${shortAuthor(id)}` : id ? String(id).slice(0, 8) : '—');
function say(target, text, kind = 'hint') { target.className = kind; target.textContent = text; }

// ---- 经各台的模块读写那台本机的持有方、调用方 ----
const pendingReplies = new Map();
let counter = 0;
// `late`：等不到回应时也不丢这条回复，晚到了就交给它。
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
  const { type, rid, ok, value, error, effects, code, routed } = event.data ?? {};
  const wait = type === 'reply' ? pendingReplies.get(rid) : null;
  if (!wait || (event.machine?.id && event.machine.id !== wait.machine)) return;
  // effects：模块答的原样（some 是只做了一部分，见红包的收回与核销）。refused：确认什么也没写——模块明确回了错误且 effects 为 none，或消息根本没发出去（postMessage 抛错）；别的错误、超时都是结果不明。
  // remote：正本机（那台模块）亲自答的；没有它的错误（发不出去、发之前就在本页拒了），以及入口机还没转到正本就拒了的（`routed: false`，
  // 如找不到持有机的好友桥）都不是正本机的业务答复。
  const failure = Object.assign(new Error(error), { refused: effects === 'none', effects, code, remote: routed !== false });
  if (wait.late) { pendingReplies.delete(rid); wait.late(ok ? { value } : { failure }); } else if (ok) wait.resolve(value); else wait.reject(failure);
});

// ---- 读目录里各台的 friends/machine@1 ----
// 行键跟着同一台上的同一通道走，不跟展示分组走。缺字段时保留已知钥匙；
// 裸机器的 author 是机器钥匙，绑个人证书后才有独立的根钥匙。
function channelRow(previous = {}, { author, machine, certified, createdAt }) {
  // 同一好友重新接纳后可以复用原节点和钥匙。两次都知道创建时间才能据此判定重建。
  const rebuilt = previous.createdAt != null && createdAt != null && previous.createdAt !== createdAt;
  const changedMachine = previous.machine && machine && previous.machine !== machine;
  const changedAuthor = previous.author && author && previous.author !== author;
  const upgraded = certified && !previous.certified && previous.author === (machine || previous.machine);
  const row = rebuilt || changedMachine || (changedAuthor && !upgraded) ? {} : previous;
  if (createdAt != null) row.createdAt = createdAt;
  if (machine) row.machine = machine;
  if (author) { row.author = author; row.certified ||= certified; }
  return row;
}
// 目录断过一帧后要有钥匙能对上，单凭节点不能把在途移除交给新记录。
function returningRemoval(m, { node, author, machine }) {
  const key = m.removals.get(node);
  if (key && ((author && author === key.author) || (machine && (machine === key.machine || machine === key.author)))) return key;
}
function clearRow(key) {
  gone.delete(key); state.busy.delete(key); state.notice.delete(key);
  if (state.removing === key) state.removing = null;
}
// 条目没了（DELETED）当这台没有记录。记录里的好友表一变，已成功移除而等推送确认的通道就可以清理了。
function onChange({ type, entry }) {
  const m = memberOf(members, entry?.owner);
  if (!m) return;
  const previousAuthor = m.author;
  state.detail?.modelReads.delete(m.id);
  applyEntry(m, type === 'DELETED' ? null : entry);
  const rows = new Map(m.friends.map(f => [f.node, channelRow(m.rows.get(f.node) ?? returningRemoval(m, f), f)]));
  for (const [node, key] of m.rows) {
    if (rows.get(node) !== key && m.removals.get(node) !== key) clearRow(key);
  }
  m.rows = rows;
  if (previousAuthor !== m.author && claim && !claim.outcome && claim.phase !== 'busy') drawClaim();
  if (firstRead) draw();
}
// 哪几台离线：只有 coda/machine@1 的 offline 说得出，它到点不推送，所以打开时读一次，之后隔一会儿再读；读不到就都当在线。
async function readOffline() {
  try { return applyOffline(members, await coda.list(MACHINE)); } catch { return false; }
}
// 空间里装了好友插件的各台（机器 ID 小写）：读不到、或一台也没列出就是 null。借出的 Agent 授权是否只读各台本机的正本取决于它（见 readsLocal）。
let friendHolders = null;
async function readFriendHolders() {
  try {
    const owners = (await coda.list(PLUGIN)).filter(entry => entry?.id === 'friends' && typeof entry.owner === 'string').map(entry => entry.owner.toLowerCase());
    friendHolders = owners.length ? new Set(owners) : null;
  } catch { friendHolders = null; }
}
// 每台持有机的本机正本都在视图里读得到，才让各台只列本机持有的授权（`local`）；有持有机不在视图里（单网关页面）、或拿不到持有机列表时，
// 退回不带 `local` 的旧调用：由网关代列别的持有机的授权，那几行的显示、撤销（经网关转给持有机）与持有机离线的提示才不丢。
const readsLocal = () => friendHolders !== null && [...friendHolders].every(id => members.some(m => m.loaded && m.id.toLowerCase() === id));
let navigation = new Map();
function onNavigation(value) {
  navigation = packagedHints(value);
  if (state.detail) keepFocus(drawPackaged);
}
async function start() {
  coda.on('packagedNavigation', onNavigation);
  addEventListener('pagehide', () => onNavigation([]));
  await Promise.all([
    readFriendHolders(),
    Promise.resolve(coda.watch(MACHINE_RECORD, onChange)).catch(e => { loadError = `读不到好友信息：${e.message}`; }),
    readOffline(),
  ]);
  firstRead = true;
  draw();
  readLiveGrants();
  // 上下线变了：开着的详情重读变了的那几台的数据源（读取代次丢掉此前发出、晚到的旧读数），不停在旧的离线结果上；
  // 回到在线的那几台不论详情开没开，都重读它们的有效会话授权（首页据此出现只剩授权的身份）：详情这一轮读会话时已读各台的授权簿，首页就用它那一份，不另读。
  setInterval(async () => {
    readFriendHolders();
    const before = new Map(members.map(m => [m.id, m.offline]));
    if (!await readOffline()) return;
    const changed = new Set(members.filter(m => before.get(m.id) !== m.offline).map(m => m.id));
    for (const id of changed) state.detail?.modelReads.delete(id);
    if (!readResources(undefined, { only: changed }))
      readLiveGrants(members.filter(m => before.get(m.id) === true && !m.offline).map(m => m.id));
    draw();
  }, OFFLINE_POLL_MS);
  setInterval(() => { if (state.detail) readResources(['agents', 'borrowed'], { poll: true }); }, LEND_POLL_MS);
}

// ---- 头像 ----
// 按 resolveAvatar 的描述画头像：公钥的几何纹，没有公钥时取首字。
function avatar(desc, size) {
  const node = h('span', { 'aria-hidden': 'true', class: `av ${size} k-${desc.kind}` });
  if (desc.kind === 'identicon') node.replaceChildren(identiconSvg(desc.grid)); else node.textContent = desc.text;
  return node;
}

// ---- 弹层：宽屏居中模态，窄屏底部抽屉；是一叠，Escape 一次收一层 ----
// `foot`：固定在弹层底部、不随正文滚走的确认区（表单用）。`cancel`：Escape、点遮罩、点标题栏关闭、点底栏取消时调，没给就直接关。
// `busy`：这一层此刻有写在途（提交、领取、接受、移除、删除）：页内的关闭路径（标题栏、遮罩、Escape、底栏取消）一律不收这一层与它下面的各层
// （收下面一层会连带收掉它，见 holding），别的弹层、重开同一层也不能把它顶掉、收掉或重置（见 canShow），程序收层同样不收（closeDialog）；
// 标题栏的关闭按钮跟着禁用（syncDialogs）。写结案后程序自己收层（如移除了最后一条连接）不受此限。
// 只有最上面一层能点、能用键盘到达：页面与下面各层设 inert，遮罩按 layers 的先后叠放（syncInert）。
// `wrote`：这一层本次打开以来有过写在途（见 wrote()），关掉才清；会话入口据此等它关了再预填（holdShare）。
const layers = [], made = [];
let dialogSeq = 0;
const topDialog = () => layers.at(-1) ?? null;
function makeDialog({ title, close: closeLabel, onClose, cancel, foot = false, busy = () => false }) {
  const id = `dlg-${++dialogSeq}`, heading = h('h3', { id }, title), body = h('div', { class: 'dlg-body' });
  const footNode = foot ? h('div', { class: 'dlg-foot' }) : null;
  const closeButton = h('button', { class: 'btn quiet small', type: 'button', onclick: () => dialog.cancel() }, closeLabel);
  const panel = h('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': id, tabindex: '-1' }, h('div', { class: 'grabber', 'aria-hidden': 'true' }),
    h('div', { class: 'dlg-head' }, heading, closeButton), body, footNode);
  const scrim = h('div', { class: 'scrim', onclick: e => { if (e.target === scrim) dialog.cancel(); } }, panel);
  scrim.hidden = true;
  const dialog = { scrim, panel, heading, body, foot: footNode, closeButton, onClose, busy, trigger: null,
    cancel: () => { if (!holding(dialog)) { if (cancel) cancel(); else closeDialog(dialog); } } };
  made.push(dialog);
  return dialog;
}
// 开着的这一层此刻忙就记下 wrote，给回本次打开以来有没有过写在途。
const wrote = one => { if (layers.includes(one) && one.busy()) one.wrote = true; return Boolean(one.wrote); };
// 标题栏的关闭按钮随各层此刻在不在写入中禁用、放开。
function syncDialogs() { for (const one of made) { wrote(one); one.closeButton.disabled = holding(one); } }
// 打开、回到或重开这一层要动到的各层：它自己（入口会改写它的内容）与叠在它上面的，不叠加时还有开着的所有层；其中有写在途的就不打开、不顶替。
// 入口先问这里，准入了才改写这一层的状态（对象、目标机器、草稿）。
function canShow(dialog, over = false) {
  const at = layers.indexOf(dialog), affected = at >= 0 ? layers.slice(at) : over ? [dialog] : [...layers, dialog];
  return !affected.some(one => one.busy());
}
// 这一层或叠在它上面的有写在途：页内与程序都不收它（如好友记录先于移除回执消失），等写结案再按最新记录处理。
const holding = dialog => dialog.busy() || layers.includes(dialog) && layers.slice(layers.indexOf(dialog)).some(one => one.busy());
// 页面与最上面那层以外的各层不可点、不可聚焦；各层遮罩按 layers 的先后定 z-index（样式里 .scrim 是 20），后开的叠在上面，与 DOM 里的固定次序无关。
function syncInert() {
  page.inert = layers.length > 0;
  for (const one of made) one.scrim.inert = one !== topDialog();
  layers.forEach((one, i) => { one.scrim.style.zIndex = String(20 + i); });
}
// `over`：叠在当前弹层上面（表单开在好友详情上）；否则先收掉所有开着的。`trigger`：关掉后回焦的元素，默认是此刻有焦点的。
// 回焦：除了触发元素本身，还记着它的稳定标识（data-focus-return，没有就是 data-focus-id；行尾菜单项回到它的菜单按钮）；
// 关掉时它已被重画替换（不在文档里了），按标识在当前文档里找回同一个控件，
// 原行也没了、或那个控件此刻禁用（如网络节点读取在途），就回到所在分节（详情上叠的弹层回到资源分段，别的回到好友分节标题）。
function showDialog(dialog, { over = false, trigger } = {}) {
  if (!canShow(dialog, over)) return false;
  // 已经开着：收掉叠在它上面的，留着它。
  const at = layers.indexOf(dialog);
  if (at >= 0) { if (layers[at + 1]) closeDialog(layers[at + 1], { refocus: false }); return true; }
  if (!over && layers.length) closeDialog(layers[0], { refocus: false });
  dialog.trigger = trigger ?? document.activeElement ?? null;
  dialog.focusId = dialog.trigger?.getAttribute?.('data-focus-return') ?? dialog.trigger?.getAttribute?.('data-focus-id') ?? null;
  dialog.fallbackFocus = over ? 'dir:out' : 'friends';
  dialog.scrim.hidden = false;
  layers.push(dialog);
  syncInert();
  dialog.panel.focus?.();
  if (layers.length === 1) coda.scroll?.(false)?.catch(() => {});
  return true;
}
function closeDialog(dialog = topDialog(), { refocus = true } = {}) {
  const at = layers.indexOf(dialog);
  if (!dialog || at < 0 || holding(dialog)) return false;
  // 叠在它上面的一起收。
  while (layers.length > at + 1) if (!closeDialog(topDialog(), { refocus: false })) return false;
  layers.pop();
  dialog.scrim.hidden = true;
  dialog.wrote = false;
  syncInert();
  dialog.onClose?.();
  // 上层正常退出时，跳过已取消的网络抽屉，直接回焦到它的入口。连带收层时由外层调用收尾。
  if (refocus && netView?.phase === 'canceled' && topDialog() === net.dialog) return closeDialog(net.dialog);
  syncDialogs();
  if (refocus && dialog.trigger) (focusable(dialog.trigger) ?? byFocusId(dialog.focusId) ?? byFocusId(dialog.fallbackFocus))?.focus?.();
  // 排着的添加好友、领红包、会话入口等这一轮关弹层（含被别的弹层顶掉）走完再看：添加好友先试，那时没有别的弹层开着领红包才弹。
  queueMicrotask(flushAdd);
  queueMicrotask(flushClaim);
  queueMicrotask(flushShare);
  if (!layers.length) coda.scroll?.(true)?.catch(() => {});
  return true;
}
// Escape 一次收一层：行尾菜单，再是最上面的弹层（它的 cancel 可以拒绝）。
addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (state.menu) { state.menu = null; draw(); }
  else topDialog()?.cancel();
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
function drawHero(id, loaded, titles) {
  const { author, signer } = id, ready = Boolean(signer);
  const summary = accordStatusSummary(signer?.entry, []);
  const notice = state.heroNotice.get(author ?? '');
  const name = author ? titles.get(author) : ready ? '未建身份' : '读不到身份';
  const single = !multi && loaded[0] ? { member: loaded[0], offline: loaded[0].offline, rows: mergeRows(loaded[0]) } : null;
  return h('section', { class: 'hero' },
    h('div', { class: 'banner' }, h('div', { class: 'banner-acts' },
      single ? [h('button', { class: 'pill', type: 'button', onclick: () => openGroups(single.member) }, '群聊'),
        h('button', { class: 'pill', type: 'button', 'data-focus-id': `packets:${single.member.id}`, onclick: e => openPackets(single.member, e?.currentTarget) }, '发红包'),
        h('button', { class: 'pill strong', type: 'button', 'data-focus-id': `invite:${single.member.id}`, onclick: e => openInvite(single.member, e?.currentTarget) }, '添加好友')] : null)),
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
// 接受进行中（点「接受邀请」到互认结束）：标题栏关闭、遮罩、Escape、底栏取消、切到「邀请对方」与别的弹层顶替都不收这一层。
const acceptBusy = () => accept.state === 'busy';
const invite = { target: null, tab: 'invite', message: h('p', { class: 'hint' }) };
invite.dialog = makeDialog({ title: '添加好友', close: '关闭', foot: true, busy: acceptBusy, onClose: resetInvite });
const TABS = [['invite', '邀请对方'], ['accept', '接受邀请']];
const tabButtons = TABS.map(([id, label]) => h('button', { type: 'button', role: 'tab', onclick: () => showTab(id) }, label));
const panes = { invite: h('section', { class: 'pane' }), accept: h('section', { class: 'pane' }) };
function showTab(id) {
  if (acceptBusy()) return;
  if (invite.tab === 'accept' && id !== 'accept') accept.readToken++;
  invite.tab = id;
  TABS.forEach(([name], i) => {
    tabButtons[i].className = name === id ? 'on' : '';
    tabButtons[i].setAttribute('aria-selected', String(name === id));
    panes[name].hidden = name !== id;
  });
  invite.dialog.foot.hidden = id !== 'accept';
}
// 接受邀请和随后的互认都发给打开它的那一节的电脑。
function openInvite(m, trigger) {
  if (!canShow(invite.dialog)) return;
  if (invite.target !== m) resetInvite();
  invite.target = m;
  invite.dialog.heading.textContent = multi ? `添加好友 · ${m.name}` : '添加好友';
  showDialog(invite.dialog, { trigger });
}
const inviterTitle = author => memberTitles(members).get(author) ?? identityTitles([author]).get(author);
// 头像加名字（几何纹头像由公钥推出；没有公钥的旧邀请写「对方」）。
const personView = (author, name, ...more) => h('div', { class: 'person' }, avatar(resolveAvatar({ author, name }), 'lg'), h('div', { class: 'person-info' }, h('div', { class: 'nm' }, accordName({ author, title: name })), ...more));

// 「邀请对方」：生成 coda.inviteFriend 的邀请，编成一行邀请码，配二维码。
const generated = { state: 'idle', code: '', author: null, error: '', copied: false, copyError: '', token: 0, timer: 0 };
const generate = { button: h('button', { class: 'btn', type: 'button', onclick: generateInvite }, '生成邀请码'), view: h('div', { class: 'stack', role: 'status', 'aria-live': 'polite' }) };
const canInvite = () => typeof coda.inviteFriend === 'function';
const VALID = '24 小时内有效，只能用一次';
function drawGenerated() {
  const s = canInvite() ? generated.state : 'na';
  generate.button.disabled = s === 'busy' || s === 'na';
  generate.button.textContent = s === 'fail' ? '重试' : '生成邀请码';
  if (s === 'done') {
    const { code, author } = generated;
    return fill(generate.view,
      personView(author, author ? inviterTitle(author) : '我', h('div', { class: 'secondary' }, '邀请你成为好友')),
      h('div', { class: 'qr', 'aria-hidden': 'false' }, qrSvg(code, '邀请二维码')),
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
  accept.readToken++;
  accept.input.value = '';
  say(invite.message, '');
  Object.assign(accept, { state: 'empty', parsed: null, card: null });
  drawAccept();
}

// 「接受邀请」：粘贴或扫码得到邀请码，识别后只给人看「谁邀请你、还有多久过期」，点「接受」才发请求。
// state：empty 等邀请码，found 已识别，busy 正在接受，done 接受完成（互认没成时 card.kind 是 error）。
const accept = { state: 'empty', parsed: null, card: null, readToken: 0 };
accept.input = h('textarea', { placeholder: '粘贴对方发来的邀请码', autocomplete: 'off', spellcheck: 'false', oninput: parsePaste });
const pickButtons = [h('button', { class: 'btn quiet', type: 'button', onclick: () => readCode(() => coda.paste()) }, '粘贴'),
  typeof coda.scanCode === 'function' ? h('button', { class: 'btn quiet', type: 'button', onclick: () => readCode(() => coda.scanCode()) }, '扫码') : null].filter(Boolean);
accept.pick = h('div', { class: 'line' }, ...pickButtons);
accept.cardBox = h('div', { class: 'found' });
accept.button = h('button', { class: 'btn', type: 'button', onclick: submitInvite }, '接受邀请');
// 底栏：左「取消」（接受完成后是结果页，改称「关闭」），右「接受邀请」。
accept.cancel = h('button', { class: 'btn quiet', type: 'button', onclick: () => invite.dialog.cancel() }, '取消');
accept.again = h('button', { class: 'link', type: 'button', onclick: resetAccept }, '换一个邀请码');
const left = ms => (ms <= 3_600_000 ? `${Math.max(1, Math.ceil(ms / 60_000))} 分钟` : `${Math.ceil(ms / 3_600_000)} 小时`);
const EXPIRED = '这个邀请码已经过期，请对方重新生成';
function drawAccept() {
  const { state, card } = accept, empty = state === 'empty';
  accept.input.hidden = accept.pick.hidden = !empty;
  accept.button.hidden = !(state === 'found' || state === 'busy');
  // 接受进行中（点「接受」到互认结束）输入框、粘贴、扫码、接受都不能动。
  for (const control of [accept.input, accept.button, accept.cancel, ...pickButtons, ...tabButtons]) control.disabled = state === 'busy';
  accept.cancel.textContent = state === 'done' ? '关闭' : '取消';
  syncDialogs();
  accept.again.hidden = empty || state === 'busy';
  accept.again.textContent = state === 'done' ? '再加一位' : '换一个邀请码';
  accept.cardBox.hidden = !card;
  if (!card) return;
  const line = card.kind ? h('div', { class: card.kind }, Array.isArray(card.text) ? card.text.map(part => (typeof part === 'string' ? part : accordName(part))) : card.text)
    : h('div', { class: 'secondary' }, `邀请你成为好友${card.expires ? ` · 还有 ${left(card.expires - Date.now())}过期` : ''}`);
  fill(accept.cardBox, personView(card.inviter, card.inviter ? inviterTitle(card.inviter) : '对方', line));
}
// 只认最后一次读取。关弹层、换电脑、离开接受页或改动输入都会让在途读取失效。
async function readCode(read) {
  const mine = ++accept.readToken;
  const got = await Promise.resolve().then(read).then(text => ({ text }), error => ({ error }));
  if (mine !== accept.readToken || accept.state === 'busy' || topDialog() !== invite.dialog) return;
  if (got.error) { if (got.error?.code === 'canceled') return; return say(invite.message, `读取失败：${got.error?.message ?? got.error}`, 'error'); }
  const { text } = got;
  accept.input.value = typeof text === 'string' ? text : text?.text ?? '';
  parsePaste();
}
function parsePaste() {
  accept.readToken++;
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
    // effects: none 只说明本次没有写入，无法判断此前是否已用过一次性口令。
    show(e?.effects === 'none' ? `本次没有接受邀请：${e.message}。入网码和口令已清空。如果此前有未确认的接受请求，请先核对好友列表和通道状态。`
      : `接受邀请的结果不明：${e.message}。入网码和口令已清空；可能已经加入了对方的通道，请先在好友列表里看有没有 TA（含待互认的连接），有就在好友详情里「重新互认」，没有再请对方重新生成邀请码`, 'error');
    return flushAdd();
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
  flushAdd();
}


drawGenerated();
drawAccept();
panes.invite.append(generate.view);
panes.accept.append(accept.input, accept.pick, accept.cardBox, accept.again, invite.message);
invite.dialog.foot.append(h('div', { class: 'actions' }, accept.cancel, h('span', { class: 'spacer' }), accept.button));
showTab('invite');
invite.dialog.body.append(h('div', { class: 'segs', role: 'tablist' }, ...tabButtons), panes.invite, panes.accept);

// 带 { add: true } 打开好友页（或页面开着时又被这样打开）：等页面第一次画完，自动弹出第一台有记录的电脑的添加弹层；tab 为 accept 停在「接受邀请」。
let pendingAdd = null;
function requestAdd(args) {
  if (args?.add !== true) return;
  pendingAdd ??= {};
  pendingAdd.tab = args.tab === 'accept' ? 'accept' : 'invite';
  flushAdd();
}
// 请求只在真正弹出（或添加好友已开着）时才算用掉。接受邀请在途、别的弹层有写在途（如领红包）都排着，接受结束或弹层关掉时再试；
// 领红包在途时排上的，等领红包这一层关了才弹，不盖掉领取的结果。授予表单还开着、发红包已编辑或本次打开以来有过写在途（见 wrote）也等它关了才弹：
// 写结案不再忙，不等于可以收掉——被拒回到的草稿与原因、待确认的状态与查回、签发好的分享码都还在上面。
const acceptShown = () => invite.tab === 'accept' && (accept.state !== 'empty' || Boolean(invite.message.textContent));
function flushAdd() {
  const first = members.find(m => m.loaded);
  if (!pendingAdd || !firstRead || !first) return;
  if (holdsAddForClaim(claim) && !claim.receiptOnPage) {
    // 有未决记录时先等验签。只有确认锁在原身份上才把等待延长到用户退出。
    if (claim.phase !== 'done' && layers.includes(claimDialog)) {
      if (!claim.root) return;
      pendingAdd.afterClaim = true;
    }
    if (claim.outcome === 'cancelled' && !claim.completed && typeof coda.completePacketClaim === 'function') return;
  }
  if (acceptBusy() || !canShow(invite.dialog)) return;
  if (layers.includes(shareForm.dialog) || wrote(packetForm.dialog) || packetForm.hasEdits()) return;
  if (pendingAdd.afterClaim && layers.includes(claimDialog)) return;
  const { tab } = pendingAdd;
  pendingAdd = null;
  // 已经开着：不换电脑、不清掉识别到的邀请或接受的结果；正停在接受这一页、上面有识别到的邀请或结果（含拒绝、结果不明、只做了一部分的提示）就留在这一页，人可以自己切。
  if (layers.includes(invite.dialog)) { if (!acceptShown()) showTab(tab); showDialog(invite.dialog); return; }

  showTab(tab);
  openInvite(first);
}


// ---- 全空间好友 ----
// 列表与详情都按 spaceFriends 的条目；条目的状态由通道合出：有冲突的是冲突，有已互认的是已互认，否则待互认。
const RANK = { conflict: 0, pending: 1, bound: 2, held: 3 };
// 只用于显示。个人证书失效时 Accord 仍返回已绑定的机器公钥。保留原通道 status 给授权与选路。
const connectionStatus = c => c.renewalPending ? 'bound' : c.status;
const RENEWAL = '个人授权待续签';
const friendStatus = f => (f.heldOnly ? 'held' : f.connections.some(c => c.status === 'conflict') ? 'conflict' : f.connections.some(c => connectionStatus(c) === 'bound') ? 'bound' : 'pending');
const friendAuthor = f => f.rootAuthor ?? f.author ?? null;
const friendUpdated = f => Math.max(0, ...f.connections.map(c => c.updatedAt));
let friends = [], titles = new Map();
// 持有机上尚有效、授给个人根身份的跨机会话授权（成员 ID → 那台 coda/resource-grant@1 上的这些授权），首页与详情共用：打开页面时读一次各台在线成员的，
// 某台回到在线、会话授出或撤销的写结案时（详情开没开都一样）重读那台，详情读会话时顺带读到的也记进来。和 TA 已没有好友连接（如在网关上移除了最后一条）
// 而授权还在的，好友列表据此留一条「无好友连接」的身份，点进详情照样能看、能直撤持有机上的正本，撤清了才从列表消失。
// 每台只认最后发出的那次读（单独读的与详情顺带读的共用一个代次），晚到的旧读数不覆盖新的。
// 读失败的（单独读的与详情顺带读的一样）记在 liveErrors（成员 ID → 原因）：首页写明哪台没查清、给「重读」，读成了才拿掉，不把读不到当成那台没有授权。
const liveGrants = new Map(), liveReads = new Map(), liveErrors = new Map();
const liveOf = grants => grants.filter(g => g.state === 'active' && g.subject?.kind === 'rootAuthor');
// 发起一次读：给回收这次结果的函数（读到的授权，或读失败的错误；不是最新那次就不收），收下后给回有没有变。
function liveRead(id) {
  const gen = (liveReads.get(id) ?? 0) + 1;
  liveReads.set(id, gen);
  return (grants, error) => {
    if (liveReads.get(id) !== gen) return false;
    if (error) { const changed = liveErrors.get(id) !== error.message; liveErrors.set(id, error.message); return changed; }
    const live = liveOf(grants), changed = JSON.stringify(liveGrants.get(id) ?? []) !== JSON.stringify(live), cleared = liveErrors.delete(id);
    liveGrants.set(id, live);
    return changed || cleared;
  };
}
function readLiveGrants(ids = members.filter(m => !m.offline).map(m => m.id)) {
  for (const id of ids) {
    const take = liveRead(id);
    sessions.activeGrants(coda, id).then(grants => { if (take(grants)) draw(); }, error => { if (take(null, error)) draw(); });
  }
}
// 首页：有效会话授权没读到的各台，写明哪台没查清（只剩授权、没有好友连接的身份可能没列出），原地重读。
const liveNotes = () => [...liveErrors].map(([id, message]) => h('div', { class: 'warn-box', role: 'alert' },
  h('p', {}, `没查清 ${machineName(id)} 上的会话授权（${message}）：授给已没有好友连接的人、仍可撤销的会话可能没列出`),
  h('div', { class: 'actions' }, h('button', { class: 'btn quiet small', type: 'button', 'data-focus-id': `live-retry:${id}`, onclick: () => readLiveGrants([id]) }, '重读'))));
const heldOnly = root => ({ key: `person:${root}`, identityKind: 'person', rootAuthor: root, memberId: null, title: shortAuthor(root), connections: [], online: false, removal: [], heldOnly: true });
function readFriends() {
  titles = memberTitles(members);
  const directory = spaceFriends(members, titles);
  for (const f of directory) for (const ch of f.connections) ch.row = memberById(ch.memberId).rows.get(ch.node);
  // 最后一条连接的移除回执先到时，目录里的旧记录不能再撑着详情或成为授权对象。
  const found = directory.filter(f => !gone.size || f.connections.length !== 1 || !gone.get(f.connections[0].row));
  const people = new Set(found.map(f => f.rootAuthor));
  // 撤销还没结案（结果待确认、无法确认）的身份：持有机上那份读到已撤也留着，等这笔写结案（查回、知道了）才随授权清空拿掉，详情与「查回」不被收走。
  const unsettled = writes.all().filter(e => e.pending.operation.endsWith('.revoke') && e.pending.friendKey?.startsWith('person:')).map(e => e.pending.friendKey.slice('person:'.length));
  const held = [...new Set([...[...liveGrants.values()].flat().map(g => g.subject.key), ...unsettled])].filter(root => !people.has(root));
  if (held.length) titles = identityTitles([...titles.keys(), ...held]);
  friends = [...found, ...held.map(heldOnly)].sort((a, b) => RANK[friendStatus(a)] - RANK[friendStatus(b)] || friendUpdated(b) - friendUpdated(a)
    || (friendAuthor(a) ?? '').localeCompare(friendAuthor(b) ?? '') || a.key.localeCompare(b.key));
  return friends;
}
const friendTitle = f => (friendAuthor(f) ? titles.get(friendAuthor(f)) ?? shortAuthor(friendAuthor(f)) : f.title);
const friendAvatar = f => resolveAvatar({ author: friendAuthor(f), name: friendTitle(f) });
// 个人好友写全空间几台电脑能联系上 TA；单机条目写它在哪台。
function reachText(f) {
  if (f.heldOnly) return '没有好友连接，只剩待撤销的授权';
  if (f.identityKind !== 'person') return `仅 ${machineName(f.memberId)}${f.connections.some(c => c.offline) ? '（离线）' : ''}`;
  const on = new Set(f.connections.map(c => c.memberId)), up = new Set(f.connections.filter(c => !c.offline && c.status === 'bound' && !c.conflict).map(c => c.memberId));
  return up.size ? `全空间 ${up.size}/${on.size} 台可达` : '全空间：所在电脑都离线';
}

// ---- 好友详情：个人 → 我授给 TA / TA 授给我 → 类型筛选 → 统一资源行；连接详情折叠在下面 ----
// 详情跟着条目走：条目的 key 变了（待互认的通道拿到公钥、并成个人好友）按它记着的通道找回来。
function detailFriend() {
  const d = state.detail;
  if (!d) return undefined;
  // 逐机移除的进度和结果只属于确认时的好友，不能跟着节点转给别人。
  const match = friends.find(f => f.key === d.key);
  const found = d.removeAll
    ? friends.find(f => f.connections.some(c => d.removeAll.rows.has(c.row))) ?? match
    : match ?? friends.find(f => f.connections.some(c => d.nodes.some(n => n.memberId === c.memberId && n.node === c.node)));
  if (found && found.key !== d.key) {
    const keyed = Boolean(friendAuthor(found)) && !d.author;
    // 抽屉能跟着节点换到另一位好友，最近的操作只属于发起查询的好友条目。
    Object.assign(d, { key: found.key, author: friendAuthor(found), packaged: null, ops: null, opsOpen: false });
    if (keyed) readResources();
  }
  if (found) d.nodes = found.connections.map(c => ({ memberId: c.memberId, node: c.node }));
  return found;
}
const detail = {
  // 纯查看的抽屉，退出称「关闭」；重新互认、移除、逐机移除在途时不收（state.writing、removeAll.busy），确认与结果留在原处。
  // 这次打开的详情记住撤销提交时的行对象，好友改键或行暂时消失也不丢。只在请求在途时拦关闭。
  dialog: makeDialog({ title: '好友', close: '关闭', busy: () => state.writing.size > 0 || Boolean(state.detail?.removeAll?.busy)
    || writes.all().some(e => e.busy && state.detail?.revokes.has(e.meta.row)),
    onClose: () => { state.detail = null; state.removing = null; state.menu = null; } }),
  card: h('div'), info: h('dl', { class: 'facts' }), res: h('section', { class: 'share' }), packaged: h('div'), conns: h('details', { class: 'conn-details' }),
};
detail.dialog.body.append(h('div', { class: 'stack' }, detail.card, detail.info, detail.res, detail.conns));
function openDetail(f, trigger) {
  // 先按当前弹层准入，再让这位好友在途的撤销重试锁住已显示的详情。
  if (!showDialog(detail.dialog, { trigger })) return;
  state.detail = { key: f.key, author: friendAuthor(f), nodes: f.connections.map(c => ({ memberId: c.memberId, node: c.node })), dir: 'out', dirChosen: false, filter: 'all',
    modelReads: new Map(), reads: {}, gens: new Map(), inflight: new Map(), revokes: new WeakSet(), agentTitles: new Map(), ops: null, opsOpen: false, connsOpen: false, borrowErrors: new Map(), rowErrors: new Map(), removeAll: null };
  state.removing = null; state.menu = null;
  drawDetail();
  syncDialogs();
  readResources();
}
function fact(label, ...value) { return [h('dt', {}, label), h('dd', { class: 'selectable' }, ...value)]; }
const copiedKey = author => `copy:${author}`;
async function copyFriendKey(author) {
  try { await coda.copy(author); state.notice.set(copiedKey(author), { kind: 'ok', text: '公钥已复制' }); }
  catch (e) { state.notice.set(copiedKey(author), { kind: 'error', text: `复制失败：${e.message}` }); }
  draw();
}

// 各台远程执行授权表（grants.list）的健康，按成员 ID 只记一份，详情与授予表单共用：loading（在读）、healthy、corrupt（`file` 是损坏的文件）、
// unreadable（读不到，同样未确认）；健康的另记那台是否声明了按 requestId 幂等恢复（`idempotentRequests`，旧版不声明），表单据此才自动重发经它的写。
// 详情读 grants.list 与表单补读都走 readGrantTable：每台只认最后发出的那次读（在途的记在 grantTableReads），
// 读回来（成败都算）就记下、有变化才重画，所以不会停在 loading 却没有读在途；重读核验期间留着上次的结果。ensureGrantTables 给还没读过的补读一次，
// `recheck` 时已结案的（健康、损坏、读不到）也重读一次核验；有读在途的都不重发。
const grantTables = new Map(), grantTableReads = new Map();
let grantTableSeq = 0;
function readGrantTable(m) {
  const seq = ++grantTableSeq;
  grantTableReads.set(m.id, seq);
  if (!grantTables.has(m.id)) grantTables.set(m.id, { state: 'loading' });
  const note = table => {
    if (grantTableReads.get(m.id) !== seq) return;
    grantTableReads.delete(m.id);
    const changed = JSON.stringify(grantTables.get(m.id)) !== JSON.stringify(table);
    grantTables.set(m.id, table);
    if (changed) draw();
  };
  return ask(m, 'grants.list').then(value => { note(value.corrupt ? { state: 'corrupt', file: value.corrupt } : { state: 'healthy', idempotentRequests: value.idempotentRequests === true }); return value; },
    error => { note({ state: 'unreadable', message: error.message }); throw error; });
}
function ensureGrantTables(ids, { recheck = false } = {}) {
  for (const id of ids) if (recheck ? !grantTableReads.has(id) : !grantTables.has(id)) readGrantTable(memberById(id)).catch(() => {});
}

// 详情的资源读数：各台在线成员的授出、收到与借入（原样），按 resource-model 投影。`names` 给了只重读这几项（轮询借出、借入）。
const READS = {
  grants: readGrantTable, proxies: m => ask(m, 'proxies.list'), agents: m => ask(m, 'agents.list', readsLocal() ? { local: true } : {}), borrowed: m => ask(m, 'borrowed.list'),
  titles: m => ask(m, 'agents.targets'),
};
// 读取代次：每个（成员, 数据源）各自递增，发起读取时记下；回来时（成败都一样）不是最新那次就丢掉。写结案后的重读、借入刷新都会推进代次，
// 写之前发出、晚到的旧列表因此盖不掉写之后的状态。周期轮询（`poll`）不作废任何读：这个（成员, 数据源）还有读在途就跳过，不另发、不推进代次，
// 比轮询间隔还慢的读因此照样收得到。
const nextGen = (d, memberId, name) => { const key = `${memberId}:${name}`, gen = (d.gens.get(key) ?? 0) + 1; d.gens.set(key, gen); return gen; };
const current = (d, memberId, name, gen) => state.detail === d && d.gens.get(`${memberId}:${name}`) === gen;
// `only` 给了只重读这几台（成员上下线变了）；会话、模型两项照旧整个重读（sessions.list、模型授权一次读各台）。给回这一轮读没读会话（即各台在线持有机的授权簿）。
function readResources(names = [...Object.keys(READS), 'sessions', 'models'], { poll = false, only = null } = {}) {
  const d = state.detail;
  if (!d || !d.author) return;
  const online = members.filter(m => m.loaded && (!only || only.has(m.id)));
  for (const m of online) {
    d.reads[m.id] ??= {};
    for (const name of names.filter(one => one !== 'sessions' && one !== 'models')) {
      const key = `${m.id}:${name}`;
      if (poll && d.inflight.has(key)) continue;
      const gen = nextGen(d, m.id, name);
      if (m.offline) { if (name !== 'titles') d.reads[m.id][name] = { error: Object.assign(new Error(`${m.name} 离线`), { code: 'peer_offline' }) }; continue; }
      d.inflight.set(key, gen);
      READS[name](m).finally(() => { if (d.inflight.get(key) === gen) d.inflight.delete(key); }).then(value => {
        if (!current(d, m.id, name, gen)) return;
        if (name === 'titles') for (const one of value) d.agentTitles.set(one.id, one); else d.reads[m.id][name] = value;
        if (name === 'borrowed' && names.length > 2) refreshShared(m, value.targets ?? []);
        draw();
      }, error => { if (!current(d, m.id, name, gen)) return; if (name !== 'titles') d.reads[m.id][name] = { error }; draw(); });
    }
  }
  // 会话：装了好友插件的各台的 sessions.list，另读每台在线持有机（含没装好友插件的）coda/resource-grant@1 上的会话授权。
  // 已确认发过通知的网关只按这次读回、仍是当前详情且代次没过期的那几台更新：已关的旧详情或过期的读晚到，不拿它（或旧详情存着的旧列表）抹掉新确认的。
  if (names.includes('sessions')) {
    const gens = new Map(members.map(m => [m.id, nextGen(d, m.id, 'sessions')])), takes = new Map(members.map(m => [m.id, liveRead(m.id)]));
    // 首页的有效授权：每台授权簿一读到（或读失败）就收（按代次，与首页单独读同一份处理）、有变化就重画，不等别台网关的 sessions.list；详情照旧等这一轮读齐。
    sessions.list(members, ask, coda, (id, grants, error) => { if (takes.get(id)(grants, error)) draw(); }).then(reads => {
      const fresh = Object.fromEntries(Object.entries(reads).filter(([id]) => current(d, id, 'sessions', gens.get(id))));
      for (const [id, value] of Object.entries(fresh)) Object.assign(d.reads[id] ??= {}, value);
      trackNotices(noticeGateways, members, fresh);
      draw();
    });
  }
  // 模型：每台在线持有机 coda/resource-grant@1 上的模型授权。
  if (names.includes('models')) {
    const gens = new Map(members.map(m => [m.id, nextGen(d, m.id, 'models')]));
    models.list(members, ask, coda, joinHolder).then(reads => {
      for (const [id, value] of Object.entries(reads)) {
        if (!current(d, id, 'models', gens.get(id))) continue;
        // 持有机这次读不到：留着上次读到的模型授权，标为待核实，不让只含错误的结果盖掉；只有几种资源没读成的，那几种留着上次的、逐条标待核实。
        const before = d.reads[id]?.modelGrants, unread = value.modelGrants.unread;
        if (value.modelGrants.error && before?.grants) value.modelGrants = { ...before, stale: true };
        if (unread && before?.grants) value.modelGrants.grants.push(...before.grants.filter(g => unread.some(one => one.kind === g.resource.kind)).map(g => ({ ...g, stale: true })));
        Object.assign(d.reads[id] ??= {}, value);
      }
      draw();
    });
  }
  if (d.opsOpen) readOps(d);
  return names.includes('sessions');
}
// 打开详情时，这位好友开了额度分享（或红包）的借入目标顺带后台读一次（冷却与并发去重由模块管），不挡详情首屏。
function refreshShared(m, targets) {
  const f = detailFriend();
  if (!f) return;
  for (const t of targets) if ((t.shareQuota || t.grantKind === 'packet') && ownsBorrowed(f, m, t)) refreshBorrowed(m, t.targetId, false);
}
// 借入目标是不是这位好友的：按接入的通道（或好友公钥、机器钥匙）对到条目。
const ownsBorrowed = (f, m, t) => f.connections.some(c => c.memberId === m.id && (c.node === t.channel || (friendAuthor(f) && t.friend === friendAuthor(f)) || (c.peerMachine && c.peerMachine === t.friend)));

// 这一页明确没发出发现通知的跨机会话授权（`持有机\u0000授权号`）：只记授出落盘时没有可用网关或各台都明确拒发的（announcedBy 为 null），
// 回执超时、网络出错（结果未知，undefined）的不记，补发成了或补发结果未知就拿掉；
// 投影据此标「发现同步待补」，网关离线、列表读不全时也不当成已同步。补发没成不往里记：原来确认不了的仍是「发现同步未确认」，错误另写在那一行上。
const unannounced = new Set();
const noticeKey = grant => `${grant.resource.holder}\u0000${grant.grantId}`;
// 已确认发过各份发现通知的网关（resource-model 的 trackNotices），跨刷新留着：某台这次超时、出错或只读到截断的一页，不丢它此前确认过的，
// 撤权时照样请它撤回；它读全了却不再列出、或撤回成了，才拿掉。
const noticeGateways = new Map();
// 投影：这位好友（与同作者按单机归属的旧授权）的授出、收到；带上写管线里结果不明的授出。
// 撤销还没结案的（结果待确认、无法确认）带着提交时的那一行（meta.row）：持有机此刻读不到时照它补出这一行与查回。
function projection(d) {
  const requests = writes.all().filter(e => ['grants.grant', 'agents.grant', 'sessions.grant', 'models.grant'].includes(e.pending.operation)).map(e => e.pending);
  const unsettled = writes.all().filter(e => e.meta.row).map(e => e.meta.row);
  return projectResources({ members, friends, reads: d.reads, requests, unsettled, unannounced, noticeGateways });
}
function friendGroups(d, f) {
  const all = projection(d), author = friendAuthor(f);
  const mine = all.friends.find(g => g.key === f.key);
  // 个人好友：同一作者按单机归属的（裸机器旧授权、找不到个人通道的）单独列出，写明在哪台，不并入。
  const legacy = f.identityKind === 'person' && author ? all.friends.filter(g => g.key !== f.key && g.key.endsWith(`:a:${author}`) && !friends.some(one => one.key === g.key)) : [];
  return { mine, legacy, problems: all.problems, truncated: all.truncated };
}
// 这位好友此刻的授出行（统一表单据此判断「已授给 TA」）；TA 的详情没开着时给 null（这一页不知道，表单自己向持有机核对）。
function outRowsOf(f, agentGateway) {
  const d = state.detail;
  if (!d || !f || d.key !== f.key) return null;
  // 改名只核对原入口的 agents.list，避免持有机晚到的同一授权在跨机去重时遮住它。
  if (agentGateway) {
    const reads = { [agentGateway]: { agents: d.reads[agentGateway]?.agents } };
    return projectResources({ members, friends, reads }).friends.find(g => g.key === f.key)?.out.agent ?? [];
  }
  const { mine } = friendGroups(d, f);
  return mine ? [...mine.out.session, ...mine.out.agent, ...mine.out.exec, ...mine.out.model] : [];
}

const STATUS_LABEL = { active: ['可用', 'bound'], holder_offline: ['持有机离线', 'pending'], gateway_unreachable: ['网关不可达', 'pending'], unavailable: ['不可用', 'pending'],
  target_unreachable: ['目标读取失败', 'pending'], sign_unavailable: ['本机签名不可用', 'pending'],
  catalog_pending: ['目录待同步', 'pending'], exhausted: ['已用完', 'pending'], paused_audit: ['待核算，已暂停', 'conflict'], pending: ['待确认', 'busy'],
  unconfirmed: ['结果无法确认', 'conflict'], revoked: ['已撤销', 'conflict'], expired: ['已过期', 'pending'] };
const SOURCE_TEXT = { grants: '授出的远程执行', proxies: 'TA 授给我的远程执行', agents: '借出的 Agent', borrowed: '借入的 Agent', sessions: '会话共享', resourceGrants: '持有机上的会话授权', modelGrants: '持有机上的模型授权' };
// 远程执行行的细分状态（投影只分大类）。
const EXEC_NOTE = { target_off: '目标已关闭', target_missing: '目标不在了', target_offline: '目标离线', target_unreachable: '网关读不到这台目标，持有机可能仍在线', no_identity: '读不出本机身份', revoking: '撤销中，正在取消对方的调用',
  machine_changed: '本机的机器钥匙变了，授权已停用', grantee_changed: 'TA 换了签名身份，授权已停用' };
const PROXY_NOTE = { off: 'TA 那边没开远程执行', channel: '和 TA 的通道断了', author: '本机身份变了，请 TA 重新授予', sign: '本机没有可用的签名证书' };
const EDITABLE = new Set(['available', 'target_off', 'target_offline', 'target_unreachable']);
const PACKET_GRANT_STATUS = { active: ['可用', 'bound'], exhausted: ['已用完', 'pending'], expired: ['已过期', 'pending'], revoked: ['已收回', 'conflict'],
  paused_audit: ['待核算，已暂停', 'conflict'], upstream_unavailable: ['上游不可用', 'conflict'] };
const REVOKE_NOTE = { exec: '同时取消对方正在跑的调用', agent: '同时断开 TA 正在用的连接', session: 'TA 不能再看这个会话', model: 'TA 从下一次请求起不能再调用' };
const CREATES = ['grants.grant', 'agents.grant', 'sessions.grant', 'models.grant', 'packets.issue'];
const formatUtc = ms => new Date(ms).toISOString();
// 收到的代理机器名 `<机器名>@<好友昵称>`：拆分字段齐全时只给好友身份片段上统一样式，缺字段（重启后读回的）照旧显示 name。
const proxyName = ({ name, machineName: box, ownerAuthor, ownerTitle }) => (box && ownerAuthor && ownerTitle ? [box, '@', accordName({ author: ownerAuthor, title: ownerTitle })] : name);

function rowName(d, row) {
  const { raw } = row;
  if (raw.requestId) return `${TYPE_TEXT[row.type]} · ${row.resource.id ?? '提交中'}`;
  if (row.type === 'exec') return row.direction === 'in' ? proxyName(raw) : raw.target?.name ?? row.resource.id;
  if (row.type === 'agent') return row.resource.name || d.agentTitles.get(row.resource.id)?.title || raw.title || 'Agent';
  if (row.type === 'model') return row.resource.name ?? '模型';
  return row.resource.name ?? '会话';
}
// 拒绝原因留在详情之外，关了再开、后台重试被拒也能看到。远程执行授出的正本在签发网关，
// 资源行键里的持有机是执行目标；证书恢复会改变好友分组，授权上的被授权作者不变。
const writeErrors = new Map();
const writeKey = (friendKey, rowKey) => `${friendKey}\u0000${rowKey}`;
const execGrantKey = (issuer, grant, author) => JSON.stringify(['exec', 'out', issuer, grant, author]);
const rowWriteKey = (friendKey, row) => row.type === 'exec' && row.direction === 'out'
  ? execGrantKey(row.revokeTargetMachine, row.grantId, row.raw.friend) : writeKey(friendKey, row.key);
function submittedWriteKey({ pending, meta }) {
  if (meta.row) return rowWriteKey(pending.friendKey, meta.row);
  // 改范围表单只传行键，提交时取一次作者，后续回执不再靠目录找人。
  if (pending.operation === 'grants.restrict') {
    const friend = friends.find(f => f.key === pending.friendKey);
    return execGrantKey(pending.member, pending.input.grant, friendAuthor(friend));
  }
  return writeKey(pending.friendKey, meta.rowKey);
}
// 这一行上结果还不明或在途的写（撤销、改范围、改名）。
const writeOn = (row, key) => writes.all().find(e => row.type === 'exec' || e.pending.type === 'exec'
  ? e.meta.writeKey === key
  : !CREATES.includes(e.pending.operation) && (e.pending.input.grant ?? e.pending.input.id) === row.grantId);

function resourceRow(d, f, row) {
  const key = rowWriteKey(f.key, row);
  const { raw } = row, request = raw.requestId ? writes.all().find(e => e.pending.requestId === raw.requestId) : null, write = request ?? writeOn(row, key);
  if (row.type === 'exec' && row.direction === 'out' && !row.actions.includes('revoke')) writeErrors.delete(key);
  const name = rowName(d, row), error = d.rowErrors.get(row.key) ?? writeErrors.get(key);
  let badge = STATUS_LABEL[row.status] ?? STATUS_LABEL.pending;
  const notes = [];
  if (row.type === 'exec' && row.direction === 'out' && EXEC_NOTE[raw.status]) notes.push(EXEC_NOTE[raw.status]);
  if (row.type === 'exec' && row.direction === 'in' && PROXY_NOTE[raw.status]) notes.push(PROXY_NOTE[raw.status]);
  if (row.type === 'agent' && row.direction === 'in') badge = borrowedBadge(row) ?? badge;
  if (row.type === 'agent' && row.direction === 'out') {
    // 使用中只换掉可用态的徽章；目录待同步、已用完、暂停等真实状态留着，使用中另写一条补充。
    if (raw.inUse) { if (row.status === 'active') badge = ['使用中', 'bound']; else notes.push('使用中'); }
    if (raw.catalogError) notes.push(`目录待同步：${raw.catalogError}`);
    if (raw.cleanup) { badge = ['清理没完成', 'conflict']; notes.push(raw.cleanupError ?? ''); }
    if (raw.kind === 'packet') notes.push('红包授权：在「发红包 › 已发记录」里收回');
    const subject = raw.subject ?? (raw.machine ? { kind: 'machine', key: raw.machine } : null);
    if (subject?.kind === 'machine') notes.push(`旧版单机授权（机器 @${shortAuthor(subject.key)}）`);
  }
  // 跨机会话授权已在持有机生效、看不到好友的发现通知：确实没发的写「待补」，有网关读不到、确认不了的写「未确认」；都照样能撤、能补发。
  if (row.type === 'model' && raw.stale) badge = ['持有机离线 / 状态待核实', 'pending'];
  if (row.type === 'model' && row.status === 'unavailable') { badge = ['当前不可用', 'pending']; notes.push('持有机的 Coda 需要升级，好友才能收到'); }
  if (row.type === 'session' && row.status === 'catalog_pending') {
    if (raw.discovery === 'unknown') { badge = ['发现同步未确认', 'pending']; notes.push('授权已在持有机生效；有网关此刻读不到，确认不了 TA 是否已收到发现通知：可补发，或随时撤销'); }
    else { badge = ['发现同步待补', 'pending']; notes.push('授权已在持有机生效，TA 那边还看不到入口：补发发现通知，或随时撤销'); }
  }
  if (write) {
    const revoking = write.pending.operation.endsWith('.revoke');
    badge = write.pending.state === 'unconfirmed' ? STATUS_LABEL.unconfirmed : [revoking ? '撤销待确认' : request ? '结果待确认' : '改动待确认', 'busy'];
    notes.push(revoking && write.pending.state === 'pending' ? `撤销请求已发往 ${machineName(write.pending.member)}，它确认前仍未撤销` : writeNote(write));
  }
  if (error) notes.push(error);
  const who = row.type === 'session' ? (row.direction === 'out' ? `授给 ${friendTitle(f)}` : `来自 ${friendTitle(f)}`) : null;
  const sub = [row.type === 'agent' && row.direction === 'in' ? raw.agent : null, `持有机 ${machineName(row.resource.holder)}`, row.tag, row.scopeSummary, who].filter(Boolean).join(' · ');
  const menu = write ? [write.pending.state === 'pending' ? { label: '查回', note: '凭原请求号只读查一次', run: () => { state.menu = null; writes.lookup(write.pending.requestId); } }
    : { label: '知道了', run: () => { state.menu = null; writes.dismiss(write.pending.requestId); draw(); } }]
    : [
      ...(row.actions.includes('restrict') && EDITABLE.has(raw.status ?? 'available') ? [{ label: '修改范围…', run: e => { state.menu = null; openManualShare({ mode: 'restrict', friend: f, row, trigger: e?.currentTarget }); draw(); } }] : []),
      ...(row.actions.includes('edit') ? [{ label: '修改展示名…', run: e => { state.menu = null; openManualShare({ mode: 'rename', friend: f, row, trigger: e?.currentTarget }); draw(); } }] : []),
      ...(row.actions.includes('open') ? [{ label: '打开只读会话', run: () => openSession(d, row) }] : []),
      ...(row.actions.includes('announce') ? [{ label: '补发发现通知', run: () => announceRow(d, f, row) }] : []),
      ...(row.actions.includes('details') ? [{ label: '详情', run: e => { state.menu = null; openExecDetail(f, row, e?.currentTarget); draw(); } }] : []),
      // 没有会话名或重名的会话行（row.tag）：撤销说明里写明撤的是哪一份。
      ...(row.actions.includes('revoke') ? [{ label: '撤销', note: row.tag ? `${name} · ${row.tag}：${REVOKE_NOTE[row.type]}` : REVOKE_NOTE[row.type], danger: true, run: e => revokeRow(d, f, row, e.currentTarget) }] : []),
    ];
  const borrowed = row.type === 'agent' && row.direction === 'in' && !raw.requestId ? borrowBody(d, row) : null;
  return shareRow({ key: row.key, name, tag: TYPE_TEXT[row.type], sub, busy: Boolean(write?.busy), kind: borrowed ? 'borrow' : null,
    scope: [row.type === 'exec' && !(row.direction === 'in' && raw.scope === 'unsynced') ? scopeView(`r:${row.key}`, raw.input?.restrict ?? raw.restrict) : null,
      row.type === 'model' && row.direction === 'out' && !raw.requestId ? modelScopeView(`m:${row.key}`, models.scopedModels(raw)) : null, h('span', { class: 'g-sub origin' }, row.originNote),
      ...notes.filter(Boolean).map(text => h('span', { class: `g-sub${text === error ? ' error' : ''}` }, text)),
      raw.quota && row.direction === 'out' ? h('span', { class: 'g-sub' }, `[${formatUtc(raw.quota.from)}, ${formatUtc(raw.quota.to)}) · 最多 ${raw.quota.limit} 轮`) : null],
    badge, menu: menu.length ? menu : null, body: borrowed });
}

async function revokeRow(d, f, row, trigger) {
  if (state.detail !== d || !trigger.isConnected) return;
  state.menu = null;
  // Agent 的正本持有机不在这一页（单网关页面）：经列出这一行的网关发，持有机照旧写在 holder 上（转发与查回都对它）。
  const member = memberById(row.revokeTargetMachine) ?? (row.type === 'agent' ? memberById(row.gatewayMachine) : undefined);
  d.rowErrors.delete(row.key);
  if (!member) { d.rowErrors.set(row.key, '签发这份授权的电脑不在这个视图里，没有撤销'); return draw(); }
  const { raw } = row;
  // 会话：跨机的（v2）只发给持有机，网关都离线也照样撤；撤销确认生效（直接答了或查回确认）后由写管线统一请发过通知的网关撤回（meta.retract）。
  // 历史单机的交给签发它的那台。
  // 模型：只发给持有机，发现通知由持有机的宿主撤回。
  const call = row.type === 'model' ? { operation: 'models.revoke', input: { grant: row.grantId },
    send: body => models.revoke({ member, grant: raw, requestId: body.requestId }, coda),
    look: pending => models.lookup({ member, requestId: pending.requestId }, ask, coda) }
    : row.type === 'exec' ? { operation: 'grants.revoke', input: { grant: row.grantId } }
    : row.type === 'agent' ? { operation: 'agents.revoke', input: { agent: row.resource.id, holder: row.resource.holder, grant: row.grantId } }
      : raw.v === 2 ? { operation: 'sessions.revoke', input: { grant: row.grantId }, meta: { retract: raw },
        send: body => sessions.revoke({ member, members, grant: raw, requestId: body.requestId }, ask, coda),
        look: pending => sessions.lookup({ member, requestId: pending.requestId, v2: true }, ask, coda) }
        : { operation: 'sessions.revoke', input: { id: raw.id }, send: body => sessions.revoke({ member, id: raw.id, requestId: body.requestId }, ask),
          look: pending => sessions.lookup({ member, requestId: pending.requestId }, ask) };
  // 明确没撤成（首发或之后的后台重试）由写管线的 onChange 写在这一行上。撤销按授权号收回，重发只会再收回同一份，不会恢复或盖掉什么：照旧自动重发；
  // 只有 Agent 的正本在没声明按 requestId 幂等的旧版持有机上时（列出这一行的入口没标 idempotentRequests）不重发、也不带 requestId（它的桥不收）。
  d.revokes.add(row);
  await writes.submit({ ...call, member, type: row.type, friendKey: f.key, meta: { rowKey: row.key, row, ...call.meta }, autoRetry: row.type !== 'agent' || raw.idempotentRequests === true });
  draw();
}
// 补发跨机会话授权的发现通知：经此刻在线的个人证书通道所在的网关逐台试。
async function announceRow(d, f, row) {
  state.menu = null;
  d.rowErrors.delete(row.key);
  const by = await sessions.announce({ members, friend: f, grant: row.raw, title: row.resource.name }, ask);
  if (by !== null) unannounced.delete(noticeKey(row.raw));
  if (!by) d.rowErrors.set(row.key, by === null ? '没有补发出去：TA 所在的网关此刻都连不上或都没发出去' : '补发没有收到回执：确认不了是否已发出');
  readResources(['sessions']);
  draw();
}
async function openSession(d, row) {
  state.menu = null;
  try { await sessions.open(row, (url, memberId) => coda.open(url, { machine: memberId })); d.rowErrors.delete(row.key); }
  catch (e) { d.rowErrors.set(row.key, `打不开：${e?.message ?? e}`); }
  draw();
}

// ---- 收到的远程执行：只读详情（目标机器、范围、状态、接入与来源、记录 ID 与用法） ----
const execDetail = { dialog: makeDialog({ title: '远程执行详情', close: '关闭', onClose: () => { execDetail.row = null; } }), row: null, copied: null };
function openExecDetail(f, row, trigger) {
  Object.assign(execDetail, { row, friend: f, copied: null });
  drawExecDetail();
  showDialog(execDetail.dialog, { over: true, trigger });
}
async function copyRecord(key) {
  try { await coda.copy(key); execDetail.copied = { kind: 'ok', text: '记录 ID 已复制' }; } catch (e) { execDetail.copied = { kind: 'error', text: `复制失败：${e.message}` }; }
  drawExecDetail();
}
function drawExecDetail() {
  const { row, friend } = execDetail;
  if (!row) return;
  const proxy = row.raw, [label, kind] = STATUS_LABEL[row.status] ?? STATUS_LABEL.pending;
  fill(execDetail.dialog.body, h('div', { class: 'stack' },
    h('dl', { class: 'facts' },
      ...fact('目标机器', h('span', {}, proxyName(proxy)), proxy.os || proxy.user ? h('span', { class: 'g-sub' }, [proxy.os, proxy.user].filter(Boolean).join(' · ')) : null),
      ...fact('范围', proxy.scope === 'unsynced' ? UNSYNCED_SCOPE : proxy.restrict ? h('ul', { class: 'dirs' }, proxy.restrict.dirs.map(dir => h('li', {}, h('span', { class: 'tag' }, ACCESS[dir.access]), h('span', { class: 'mono selectable' }, dir.path))))
        : '整台机器'),
      ...fact('状态', h('span', { class: `badge ${kind}` }, label), PROXY_NOTE[proxy.status] ? h('span', { class: 'g-sub' }, PROXY_NOTE[proxy.status]) : null),
      ...fact('接入', row.receiveRoutes.map(route => `经 ${machineName(route.memberId)}${route.offline ? '（离线）' : ''}`).join('、')),
      ...fact('来源', `${friendTitle(friend)} · 持有机 ${machineName(proxy.holder)}`),
      ...fact('授权号', h('span', { class: 'mono' }, proxy.grant)),
      ...fact('记录 ID', h('span', { class: 'mono selectable' }, proxy.key), h('button', { class: 'btn quiet small', type: 'button', onclick: () => copyRecord(proxy.key) }, '复制'),
        execDetail.copied ? h('span', { class: execDetail.copied.kind }, execDetail.copied.text) : null)),
    h('p', { class: 'hint' }, '用法：在会话里对这条远程执行记录调用 exec（目标写这条记录），也能拉取、推送文件；签名与收回答由接入它的那台电脑做。范围只是展示，放行与限制在对方的网关与目标机上。')));
}

// ---- 借入的 Agent：好友借给本机的目标与它们脱敏后的剩余额度（模块的缓存，与资源看板共用） ----
const QUOTA_REASON = { empty: '暂无可分享额度', expired: '已过期，刷新后更新', ambiguous: '出借方有多个账号，无法确定额度', error: '出借方读取额度出错', unsupported: '这个 Agent 不提供额度' };
// 在刷新的借入目标（`成员:目标`），跨详情开合记着：同一目标同一时间只有一个刷新在途。刷新的回应只在发出时的那次详情还开着才收（切换好友、关掉详情都丢弃）。
const borrowing = new Set();
async function refreshBorrowed(m, targetId, force) {
  const d = state.detail, key = `${m.id}:${targetId}`;
  if (!d || borrowing.has(key)) return;
  borrowing.add(key);
  d.borrowErrors.delete(key);
  draw();
  let failure = null;
  try {
    const { targets } = await ask(m, 'borrowed.refresh', { targetId, force }, undefined, 15_000);
    // 刷新得到的是最新读数：推进借入列表的代次，之前发出的 borrowed.list 晚到也不覆盖它。
    if (state.detail === d) { nextGen(d, m.id, 'borrowed'); d.reads[m.id] = { ...d.reads[m.id], borrowed: { targets } }; }
  } catch (e) { failure = `刷新没成功：${e.message}`; }
  borrowing.delete(key);
  if (failure && state.detail === d) d.borrowErrors.set(key, failure);
  draw();
  // 刷新期间详情关了又打开同一位好友：旧回应不收，读一次缓存补上新读数。
  if (state.detail !== d && state.detail?.key === d.key) readResources(['borrowed']);
}
function quotaWindow({ label, remainingFraction, resetsAt }) {
  const known = typeof remainingFraction === 'number' && !(resetsAt && Date.parse(resetsAt) <= Date.now()), pct = known ? Math.round(remainingFraction * 100) : 0, inner = h('span', { class: 'bar-fill' });
  inner.style.width = `${pct}%`;
  return h('li', { class: 'qwin' },
    h('div', { class: 'qwin-top' }, h('span', { class: 'g-name truncate' }, label), h('span', { class: 'spacer' }), h('span', { class: known ? 'qwin-v' : 'qwin-v secondary' }, known ? `剩余 ${pct}%` : '未知')),
    known ? h('div', { class: 'bar', role: 'progressbar', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct) }, inner) : null,
    known && resetsAt ? h('span', { class: 'g-sub' }, `重置于 ${formatTime(resetsAt)}`) : null);
}
// 借入红包此刻的状态：有到期时刻且时钟已过的按已过期，其余按读到的余额状态（含上游不可用）；还没读到状态的是 null。
const borrowedPacketStatus = packet => (Number.isFinite(packet?.expiresAt) && packet.expiresAt <= Date.now() ? 'expired' : packet?.status ?? null);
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
// 借入行的额度正文：取接入它的那台（选出的主路由）的缓存。
function borrowBody(d, row) {
  const route = row.receiveRoutes.find(one => one.memberId === row.gatewayMachine) ?? row.receiveRoutes[0], m = memberById(route.memberId), t = route.raw;
  const key = `${m.id}:${t.targetId}`, busy = borrowing.has(key), failure = d.borrowErrors.get(key), { quota } = t, isPacket = t.grantKind === 'packet';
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
  return h('div', { class: 'borrow-body' }, ...body,
    t.shareQuota || isPacket ? h('div', { class: 'actions' }, h('button', { class: 'btn quiet small', type: 'button', disabled: busy, onclick: () => refreshBorrowed(m, t.targetId, true) }, busy ? '刷新中…' : '刷新')) : null);
}
// 借入红包的徽标跟正文同一个此刻状态：用完、待核算、过期、上游不可用都不说可用。
function borrowedBadge(row) {
  const t = row.raw;
  if (t.grantKind !== 'packet' || row.status !== 'active') return null;
  const status = borrowedPacketStatus(t.packet);
  return status && status !== 'active' ? PACKET_GRANT_STATUS[status] ?? ['不可用', 'pending'] : null;
}

// ---- 授权的范围与操作记录 ----
const scopeOpen = new Set();
// 整台机器，或第一条目录加「等 N 个」，点开看全部目录与各自的读写；short 是操作记录里的简短标记（整台机器的不标）。展开与否按 key 记着，重画不丢。
function scopeView(key, restrict, short) {
  if (!restrict) return short ? null : h('span', { class: 'g-sub truncate' }, '整台机器');
  const { dirs } = restrict, [first] = dirs;
  return h('details', { class: 'scope', open: scopeOpen.has(key), ontoggle: e => { if (e.target.open) scopeOpen.add(key); else scopeOpen.delete(key); } },
    h('summary', { class: 'g-sub' }, short ? `仅限目录 · ${dirs.length} 个` : [h('span', { class: 'sum-main' }, `仅限目录 · ${first.path}`), h('span', { class: 'sum-tail' }, `（${ACCESS[first.access]}）${dirs.length > 1 ? `等 ${dirs.length} 个` : ''}`)]),
    h('ul', { class: 'dirs' }, dirs.map(dir => h('li', {}, h('span', { class: 'tag' }, ACCESS[dir.access]), h('span', { class: 'mono selectable' }, dir.path)))));
}
// 模型授出的型号范围：全部型号（含不带 conditions 的旧授权），或列出型号；多于 3 个折叠成「N 个型号」，展开看全部。
function modelScopeView(key, ids) {
  if (!ids) return h('span', { class: 'g-sub' }, '全部型号');
  if (ids.length <= 3) return h('span', { class: 'g-sub selectable' }, `型号：${ids.join('、')}`);
  return h('details', { class: 'scope', open: scopeOpen.has(key), ontoggle: e => { if (e.target.open) scopeOpen.add(key); else scopeOpen.delete(key); } },
    h('summary', { class: 'g-sub' }, `${ids.length} 个型号`), h('ul', { class: 'dirs' }, ids.map(id => h('li', {}, h('span', { class: 'mono selectable' }, id)))));
}
const duration = ms => (ms < 10_000 ? `${(ms / 1000).toFixed(1)} 秒` : ms < 60_000 ? `${Math.round(ms / 1000)} 秒` : `${Math.round(ms / 60_000)} 分钟`);
function outcomeOf(row) {
  if (row.outcome === 'rejected') return ['被拒绝', 'conflict'];
  if (row.outcome === 'canceled') return ['已取消', 'pending'];
  if (row.outcome === 'failed') return [`失败（${row.code ?? '未知'}）`, 'conflict'];
  if (row.exitCode === undefined || row.exitCode === 0) return ['成功', 'bound'];
  return [row.exitCode === null ? '失败' : `失败（退出码 ${row.exitCode}）`, 'conflict'];
}
function opRow(row) {
  const [label, kind] = outcomeOf(row), rejected = row.outcome === 'rejected';
  return h('div', { class: 'op' },
    h('div', { class: 'op-top' }, h('span', { class: 'op-time' }, formatTime(row.at)), h('span', { class: 'tag' }, rejected ? '请求' : '执行'), h('span', { class: 'spacer' }),
      h('span', { class: `badge ${kind}` }, label), h('span', { class: 'dur' }, rejected ? '—' : duration(row.ms))),
    h('div', { class: 'op-cmd truncate selectable' }, rejected ? `${row.code}${row.count > 1 ? ` × ${row.count}` : ''}` : row.command.summary),
    scopeView(`o:${row.request}`, row.restrict, true));
}
// 最近的操作：这条好友归属范围内（单机条目只它那台，个人好友是 TA 的通道所在的各台）的在线成员上 TA 发来的远程执行调用，合在一起按时间倒序。
async function readOps(d) {
  const f = friends.find(one => one.key === d.key);
  if (!f) return;
  const scope = new Set(f.identityKind === 'person' ? f.connections.map(c => c.memberId) : [f.memberId]);
  const online = members.filter(m => scope.has(m.id) && m.loaded && !m.offline);
  const got = await Promise.all(online.map(m => ask(m, 'ledger.list', { friend: d.author, limit: 20 }).then(rows => ({ rows }), error => ({ error, m }))));
  if (state.detail !== d || d.key !== f.key) return;
  const failed = got.filter(one => one.error);
  d.ops = { rows: got.flatMap(one => one.rows ?? []).sort((a, b) => b.at - a.at), problem: failed.length ? failed.map(one => `${one.m.name} 读不到操作记录：${one.error.message}`).join('；') : null };
  draw();
}

// 一行：名称与类型、说明、状态、行尾只有一个菜单按钮（没有菜单的行也留着这个槽，列对得齐）；`body` 是行下的正文（借入额度）。
// 菜单按钮与各菜单项各有自己的稳定标识，重画后焦点回到原来那一个；菜单项不在了（菜单收起、从它打开的弹层关掉）回到菜单按钮（data-focus-return）。
const dots = () => svg('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'currentColor', 'aria-hidden': 'true' },
  svg('circle', { cx: 5, cy: 12, r: 2 }), svg('circle', { cx: 12, cy: 12, r: 2 }), svg('circle', { cx: 19, cy: 12, r: 2 }));
const emptyRow = text => h('li', { class: 'empty g-empty' }, text);
function shareRow({ key, name, tag, sub, subKind, scope, badge, busy, menu, body, kind }) {
  const open = state.menu === key, label = typeof name === 'string' ? name : '';
  return h('li', { class: kind ? `g-row ${kind}` : 'g-row', 'aria-busy': busy ? 'true' : null },
    h('div', { class: 'g-info' }, h('span', { class: 'g-name truncate' }, name), tag ? h('span', { class: 'tag type' }, tag) : null,
      sub ? h('span', { class: `g-sub truncate${subKind === 'error' ? ' error' : ''}` }, sub) : null, scope),
    h('span', { class: `badge ${badge[1]}` }, badge[0]),
    menu ? h('button', { class: 'kebab', type: 'button', 'data-focus-id': `menu:${key}`, 'aria-label': `更多操作：${label}`, 'aria-haspopup': 'menu', 'aria-expanded': String(open), disabled: busy,
      onclick: e => { e.stopPropagation?.(); state.menu = open ? null : key; draw(); } }, dots()) : h('span', { class: 'kebab-slot', 'aria-hidden': 'true' }),
    open && menu ? h('div', { class: 'menu', role: 'menu' }, menu.map(item => h('button', { type: 'button', role: 'menuitem', class: item.danger ? 'danger' : '',
      'data-focus-id': `menuitem:${key}:${item.label}`, 'data-focus-return': `menu:${key}`,
      onclick: e => { e.stopPropagation?.(); item.run(e); } }, item.label, item.note ? h('span', { class: 'menu-note' }, item.note) : null))) : null,
    body ?? null);
}

const DIRS = [['out', '我授给 TA'], ['in', 'TA 授给我']];
const FILTERS = [['all', '全部'], ['session', '会话'], ['agent', 'Agent'], ['exec', '远程执行机器'], ['model', '模型']];
const TYPES = ['session', 'agent', 'exec', 'model'];
function receivedModelRow(service) {
  const plugin = { 'openai-completions': 'OpenCode', 'openai-responses': 'Codex', 'anthropic-messages': 'Claude' }[service.api];
  return shareRow({ name: `好友 · ${service.name}`.slice(0, 80), sub: models.apiText(service.api), badge: ['已收到通知', 'pending'],
    scope: h('span', { class: 'g-sub' }, `在「设置 › 插件 › ${plugin} › 模型服务」中勾选此服务。能否调用以实际请求为准。`) });
}
const GROUP_TITLE = { out: { session: '授给 TA 的会话', agent: '借给 TA 的 Agent', exec: '授给 TA 的远程执行机器', model: '分享给 TA 的模型' },
  in: { session: '分享给我的会话', agent: '借入的 Agent', exec: 'TA 授给我的远程执行机器', model: 'TA 分享给我的模型' } };
// 提示和打开结果只更新按钮，避免重新读取资源。
function drawPackaged() {
  const d = state.detail, f = friends.find(friend => friend.key === d.key);
  const entry = f && packagedEntry(coda, d, f, navigation, () => state.detail === d && topDialog() === detail.dialog, drawPackaged);
  detail.packaged.hidden = !entry;
  fill(detail.packaged, entry);
}
function drawResources(d, f) {
  if (!d.author) return fill(detail.res, h('p', { class: 'hint' }, '还没有和 TA 完成互认，互认后才能互相授权。'));
  const { mine, legacy, problems, truncated } = friendGroups(d, f);
  // 重开时按授权行归属接回原请求，包括个人详情下单列的单机旧授权，不受方向和类型筛选影响。
  for (const { busy, meta: { row, writeKey } } of writes.all()) {
    if (!busy || !row) continue;
    // 个人授权随认证变化换组时，按当前行的签发机、授权号和作者认回提交时的撤销。
    const belongs = [mine, ...legacy].some(group => group.key === row.friendKey
      || (row.type === 'exec' && group.out.exec.some(one => rowWriteKey(f.key, one) === writeKey)));
    // 首次列表尚未读到原行时，只用提交快照和签发机当前目录认归属，不补授权行。
    const issuer = row.type === 'exec' && memberById(row.revokeTargetMachine);
    if (belongs || (issuer?.loaded && execGrantFriend(issuer, row.raw, friends) === f)) d.revokes.add(row);
  }
  const received = models.received(f, members, d.modelReads, ask, () => { if (state.detail === d) draw(); });
  if (mine) mine.in.model = received.rows;
  const uncertain = received.loading || received.incomplete;
  const modelHint = !f.rootAuthor ? '模型分享需要与个人身份互认。' : received.loading ? '正在读取模型分享通知…' : received.incomplete ? '模型分享通知未读全，请检查好友通道和接收电脑的好友插件版本。' : null;
  const countText = (n, partial) => partial ? (n ? `${n}+` : '—') : String(n);
  const count = (group, dir) => (group ? TYPES.reduce((n, type) => n + group[dir][type].length, 0) : 0);
  const total = dir => count(mine, dir) + legacy.reduce((n, g) => n + count(g, dir), 0);
  // 没动过方向的：我授给 TA 是空的、TA 授给我有东西，就先看后者。
  if (!d.dirChosen) d.dir = !total('out') && total('in') ? 'in' : 'out';
  const dir = d.dir, types = d.filter === 'all' ? TYPES : [d.filter];
  const rowsOf = group => types.flatMap(type => (group ? group[dir][type] : []).map(row => ({ type, row })));
  const block = (rowsByType, legacyGroup = false) => types.map(type => {
    const incoming = type === 'model' && dir === 'in';
    if (incoming && legacyGroup) return null;
    const rows = rowsByType.filter(one => one.type === type).map(one => incoming ? receivedModelRow(one.row) : resourceRow(d, f, one.row));
    if (!rows.length && d.filter === 'all') return null;
    return h('div', { class: 'res-group' }, h('h4', { class: 'sub-head' }, GROUP_TITLE[dir][type], h('span', { class: 'count' }, countText(rows.length, incoming && uncertain))),
      h('ul', { class: 'glist' }, rows.length ? rows : emptyRow(type === 'session' && truncated ? '部分会话授权未读全，列不出来不等于没有'
        : incoming ? modelHint ?? '暂未收到模型分享通知'
        : dir === 'out' ? `还没有授给 TA 的${TYPE_TEXT[type]}` : `TA 还没有授给你${TYPE_TEXT[type]}`)));
  });
  const mineRows = rowsOf(mine), loading = !Object.keys(d.reads).length, empty = !mineRows.length && !legacy.some(g => rowsOf(g).length) && d.filter === 'all';
  // 会话授权没读全（有电脑的列表被截断，或读不出它的机器钥匙）：不说成确实没有；整页没有可列的就在列表处说明，否则在列表下面说明。
  const unread = truncated ? h('p', { class: 'hint' }, '部分会话授权未读全（有电脑的会话授权列表被截断，或读不出它的机器钥匙），列出的可能不全，不等于没有。') : null;
  const canGrant = f.connections.some(c => c.status === 'bound');
  drawPackaged();
  fill(detail.res,
    h('div', { class: 'segs', role: 'tablist', 'aria-label': '方向' }, DIRS.map(([id, label]) => h('button', { type: 'button', role: 'tab', class: dir === id ? 'on' : '', 'aria-selected': String(dir === id), 'data-focus-id': `dir:${id}`,
      onclick: () => { d.dir = id; d.dirChosen = true; draw(); } }, label, h('span', { class: 'count' }, countText(total(id), id === 'in' && uncertain))))),
    dir === 'in' && detail.packaged,
    h('div', { class: 'segs filter', role: 'tablist', 'aria-label': '资源类型' }, FILTERS.map(([id, label]) => h('button', { type: 'button', role: 'tab', class: d.filter === id ? 'on' : '', 'aria-selected': String(d.filter === id), 'data-focus-id': `filter:${id}`,
      onclick: () => { d.filter = id; draw(); } }, label))),
    dir === 'out' ? h('div', { class: 'line' }, h('span', { class: 'spacer' }), h('button', { class: 'btn small', type: 'button', disabled: !canGrant, 'aria-label': '授予资源', 'data-focus-id': 'grant',
      onclick: e => openManualShare({ friend: f, type: d.filter === 'all' ? null : d.filter, trigger: e?.currentTarget }) }, '授予…')) : null,
    problems.length ? h('div', { class: 'note-box' }, problems.map(p => h('p', { class: 'g-sub error' }, `${machineName(p.holder ?? p.memberId)}：读不到${SOURCE_TEXT[p.source] ?? ''}：${p.message || p.code}；那台上的此刻显示不出来，不等于没有`))) : null,
    loading ? h('p', { class: 'empty' }, '正在读取…') : empty
      ? unread ?? h('ul', { class: 'glist' }, emptyRow(dir === 'out' ? '还没有授给 TA 的东西' : modelHint ?? '暂未收到 TA 分享的资源')) : block(mineRows),
    legacy.map(group => (rowsOf(group).length ? h('div', { class: 'legacy' }, h('h4', { class: 'sub-head' }, `单机旧授权 · 在 ${machineName(group.key.split(':a:')[0])} 上`),
      h('p', { class: 'g-sub' }, '这些按单台机器签发，没有经过个人证书，不并入个人好友。'), block(rowsOf(group), true)) : null)),
    empty ? null : unread,
    dir === 'in' && modelHint && ((d.filter === 'all' && !empty) || (d.filter === 'model' && received.rows.length))
      ? h('p', { class: 'hint' }, modelHint) : null,
    h('details', { class: 'ops', open: d.opsOpen, ontoggle: e => {
      if (e.target.open === d.opsOpen) return;
      d.opsOpen = e.target.open;
      if (d.opsOpen) readOps(d);
    } }, h('summary', {}, '最近的操作'),
    h('div', { class: 'ops-list' }, d.ops?.problem ? h('p', { class: 'error' }, d.ops.problem) : null, !d.ops ? h('p', { class: 'empty' }, '正在读取…')
      : d.ops.rows.length ? [...d.ops.rows.map(opRow), h('p', { class: 'hint' }, '完整记录：coda self ledger.list')] : h('p', { class: 'empty' }, '还没有操作记录'))));
}

// ---- 连接详情：通道明细、冲突提示、单机解绑与逐机移除 ----
async function handshake(m, ch) {
  const key = ch.row;
  if (state.busy.has(key) || m.rows.get(ch.node) !== key) return;
  state.busy.add(key); state.writing.add(key); state.notice.set(key, { kind: 'progress', text: '正在互认…' }); draw();
  let notice;
  try { await coda.call(LOCAL, 'handshake', { node: ch.node, ...(ch.peerNode ? { peerNode: ch.peerNode } : {}) }, via(m)); notice = { kind: 'ok', text: '互认完成' }; }
  catch (e) { notice = { kind: 'error', text: `互认失败：${e.message}` }; }
  if (m.rows.get(ch.node) === key) state.notice.set(key, notice);
  state.busy.delete(key); state.writing.delete(key); draw();
}
// 移除回执和目录推送都可能先到。授予表单退出前不连带收掉它，退出后按最新记录再收详情。
function closeRemovedDetail() {
  if (!layers.includes(shareForm.dialog)) closeDialog(detail.dialog);
}
// 移除已成功、却还在等 Accord 推送确认这条通道消失的连接。值表示是否单独移除了最后一条。
const gone = new Map();
// 多连接详情仍展示等推送的通道，但授权时不能再经它写入。
function shareFriends() {
  return gone.size ? friends.map(f => ({ ...f, connections: f.connections.filter(ch => !gone.has(ch.row)) })) : friends;
}
// 目录可能先短暂漏掉原通道。在途时保留它的行键，恢复时仍由 channelRow 核对身份。
async function sendRemoval(m, node, key) {
  m.removals.set(node, key);
  try { await coda.call(LOCAL, 'remove', { node }, via(m)); }
  finally {
    if (m.removals.get(node) === key) m.removals.delete(node);
    if (m.rows.get(node) !== key) clearRow(key);
  }
}
async function remove(m, ch) {
  const key = ch.row;
  if (state.busy.has(key) || m.rows.get(ch.node) !== key) return;
  state.busy.add(key); state.writing.add(key); state.notice.set(key, { kind: 'progress', text: '正在移除…' }); draw();
  let failure = null;
  try { await sendRemoval(m, ch.node, key); }
  catch (e) { failure = { kind: 'error', text: `移除失败：${e.message}` }; }
  state.writing.delete(key);
  if (m.rows.get(ch.node) !== key) return draw();
  if (failure) { state.busy.delete(key); state.notice.set(key, failure); }
  else {
    if (state.removing === key) state.removing = null;
    // 只剩这一条连接就没有好友可看了；多条时留着弹层，等 Accord 推送变化后画出剩下的连接（最后一条没了，重画时弹层自己关）。
    const f = detailFriend(), last = f?.connections.length === 1 && f.connections[0].row === key;
    // 推送还没把这条通道拿掉时，它保持不可操作，免得对已移除的通道再发请求；推送到了（onChange）再清理。
    gone.set(key, last);
    if (last) closeRemovedDetail();
  }
  draw();
}
// 逐机移除：按各台的通道逐条移除，按机汇总（离线的不发、失败的写原因），不虚称全部完成。
const channelWriting = f => f.connections.some(c => state.writing.has(c.row));
async function removeEverywhere(d, f) {
  if (d.removeAll?.busy || channelWriting(f)) return;
  state.removing = null;
  d.removeAll = { busy: true, results: [], rows: new Set(f.connections.map(c => c.row)) };
  for (const { memberId, nodes } of f.removal) {
    const m = memberById(memberId);
    if (!m || m.offline) { d.removeAll.results.push({ name: machineName(memberId), ok: false, message: '离线，没有移除' }); continue; }
    const failures = [], skipped = [];
    // f.removal 固定为确认时的清单。等待前一条时，其他连接仍可独立操作，目录也可能已变化。
    for (const node of nodes) {
      const key = m.rows.get(node);
      if (!d.removeAll.rows.has(key)) { skipped.push('原连接已不在目录中'); continue; }
      if (state.busy.has(key)) { skipped.push(gone.has(key) ? '已单独移除' : '其他操作处理中'); continue; }
      if (m.offline) { skipped.push('电脑离线'); continue; }
      state.busy.add(key);
      state.notice.delete(key);
      draw();
      try {
        await sendRemoval(m, node, key);
        if (m.rows.get(node) === key) gone.set(key, false);
      } catch (e) { state.busy.delete(key); failures.push(e.message); }
    }
    const done = nodes.length - failures.length - skipped.length;
    const parts = [];
    if (done) parts.push(`已移除 ${done} 条连接`);
    if (failures.length) parts.push(`失败：${failures.join('；')}`);
    if (skipped.length) parts.push(`跳过 ${skipped.length} 条：${skipped.join('；')}`);
    d.removeAll.results.push({ name: m.name, ok: done === nodes.length, message: parts.join('；') });
  }
  d.removeAll.busy = false;
  draw();
}
function removeAllView(d, f) {
  const r = d.removeAll && f.connections.some(c => d.removeAll.rows.has(c.row)) ? d.removeAll : null;
  if (!r && f.removal.length < 2) return null;
  if (r && !r.busy) {
    const ok = r.results.every(one => one.ok);
    return h('div', { class: ok ? 'note-box' : 'warn-box', role: 'status' }, h('p', {}, ok ? `已从 ${r.results.length} 台电脑移除` : '没有全部移除：'),
      h('ul', { class: 'plain' }, r.results.map(one => h('li', {}, `${one.name}：${one.message}`))));
  }
  const busy = d.removeAll?.busy || channelWriting(f);
  if (state.removing === `all:${f.key}`) {
    return h('div', { class: 'stack' }, h('p', { class: 'secondary' }, `从 ${f.removal.length} 台电脑上逐一移除 TA，确定吗？`),
      h('div', { class: 'actions' }, h('button', { class: 'btn quiet small', type: 'button', onclick: () => { state.removing = null; draw(); } }, '取消'), h('span', { class: 'spacer' }),
        h('button', { class: 'btn danger small', type: 'button', disabled: busy, onclick: () => removeEverywhere(d, f) }, '从所有电脑移除')));
  }
  return h('div', { class: 'actions' }, h('span', { class: 'spacer' }), h('button', { class: 'btn danger small', type: 'button', disabled: busy, onclick: () => { if (busy) return; state.removing = `all:${f.key}`; draw(); } }, r?.busy ? '正在逐机移除…' : '从所有电脑移除…'));
}
// 破坏性的二次确认：说明一行，按钮左「取消」、右具体的破坏性动作；移除在途时两个都禁用，确认态留着直到有结果。
const removeConfirm = (text, label, busy, run) => [h('span', { class: 'secondary confirm-text' }, text),
  h('button', { class: 'btn quiet small', type: 'button', disabled: busy, onclick: () => { if (busy) return; state.removing = null; draw(); } }, '取消'), h('span', { class: 'spacer' }),
  h('button', { class: 'btn danger small', type: 'button', disabled: busy, onclick: run }, label)];
const CONFLICT = '对方的密钥与之前互认的不一致，可能换了设备或身份。确认是本人后可「重新互认」，否则建议移除。';
// 多条连接时，逐条列出：通道键、机器、范围只在条与条之间有差别时才写出来，否则分不清；几台电脑时写明在哪台。
function connRow(f, ch) {
  const m = memberById(ch.memberId), key = ch.row, busy = state.busy.has(key), notice = state.notice.get(key);
  const status = connectionStatus(ch);
  const machines = new Set(f.connections.map(c => c.peerMachine).filter(Boolean)), scopes = new Set(f.connections.map(c => c.scope));
  const sub = [multi ? `在 ${m.name}` : null, ch.peerNode && ch.node !== ch.peerNode ? ch.node : null, machines.size > 1 && ch.peerMachine ? `机器 @${shortAuthor(ch.peerMachine)}` : null,
    scopes.size > 1 ? ch.scope : null, ch.offline && multi ? '离线' : null, ch.renewalPending ? RENEWAL : null].filter(Boolean);
  return h('li', { class: 'g-row conn', 'aria-busy': busy ? 'true' : null },
    h('div', { class: 'g-info' }, h('span', { class: 'g-name mono conn-name' }, ch.peerNode ?? ch.node), sub.length ? h('span', { class: 'g-sub conn-sub' }, sub.join(' · ')) : null),
    h('span', { class: `badge ${status}` }, STATUS_TEXT[status]),
    h('div', { class: 'conn-body' },
      ch.status === 'conflict' ? h('p', { class: 'warn-box' }, CONFLICT) : null,
      h('div', { class: 'actions' }, ...(state.removing === key
        ? removeConfirm('移除这条连接后不再经它同步，确定吗？', '移除这条连接', busy, () => remove(m, ch))
        : [h('button', { class: 'btn quiet small', type: 'button', disabled: busy, onclick: () => handshake(m, ch) }, '重新互认'), h('span', { class: 'spacer' }),
          h('button', { class: 'btn danger small', type: 'button', disabled: busy, onclick: () => { if (state.busy.has(key)) return; state.removing = key; draw(); } }, '移除…')])),
      notice ? h('p', { class: notice.kind }, notice.text) : null));
}
function drawConnections(d, f) {
  // 只剩授权、没有好友连接的身份：没有连接可列。
  detail.conns.hidden = !f.connections.length;
  if (detail.conns.hidden) return;
  const many = f.connections.length > 1, [ch] = f.connections, m = memberById(ch.memberId), key = ch.row;
  const busy = state.busy.has(key), notice = state.notice.get(key);
  const conflicts = f.identityKind === 'person' ? f.connections.filter(c => c.conflict) : [];
  fill(detail.conns, h('summary', {}, '连接详情', h('span', { class: 'count' }, String(f.connections.length))),
    conflicts.length ? h('p', { class: 'warn-box' }, `${conflicts.map(c => machineName(c.memberId)).join('、')} 上有密钥冲突的通道：已隔离，不经它授权或同步，别的电脑上的通道不受影响。`) : null,
    many ? h('ul', { class: 'glist' }, f.connections.map(c => connRow(f, c)))
      : [h('dl', { class: 'facts' }, ...fact('节点', h('span', { class: 'mono' }, ch.peerNode ?? ch.node)),
          ...fact('连接', STATUS_TEXT[connectionStatus(ch)]), ...(ch.renewalPending ? fact('个人授权', '待续签') : []), ...(multi ? fact('电脑', m.offline ? m.name + '（离线）' : m.name) : [])),
        ch.status === 'conflict' ? h('p', { class: 'warn-box' }, CONFLICT) : null,
        h('div', { class: 'actions split' }, ...(state.removing === key
          ? removeConfirm('移除后不再同步这位好友，确定吗？', '移除好友', busy, () => remove(m, ch))
          : [h('button', { class: 'btn quiet small', type: 'button', disabled: busy, onclick: () => handshake(m, ch) }, '重新互认'), h('span', { class: 'spacer' }),
            h('button', { class: 'btn danger small', type: 'button', disabled: busy, onclick: () => { if (state.busy.has(key)) return; state.removing = key; draw(); } }, '移除好友…')])),
        notice ? h('p', { class: notice.kind }, notice.text) : null],
    // 逐机移除开始后，某台的记录先没了（只剩一台）也留着它的进度与按机汇总。
    removeAllView(d, f));
  detail.conns.open = d.connsOpen;
}
detail.conns.addEventListener('toggle', e => { if (state.detail) state.detail.connsOpen = e.target.open; });

function drawDetail() {
  const d = state.detail, f = detailFriend();
  if (!f) return;
  const author = friendAuthor(f), title = friendTitle(f), status = friendStatus(f), copied = author ? state.notice.get(copiedKey(author)) : null;
  fill(detail.dialog.heading, accordName({ author, title }), multi && f.identityKind !== 'person' ? ` · ${machineName(f.memberId)}` : null);
  detail.card.replaceChildren(h('div', { class: 'mini-card' }, h('div', { class: 'banner small' }),
    h('div', { class: 'mini-body row' }, h('span', { class: 'av-ring lg' }, avatar(friendAvatar(f), 'lg')),
      h('div', { class: 'mini-names' }, h('div', { class: 'mini-name truncate selectable' }, accordName({ author, title }))),
      h('span', { class: `badge ${status}` }, STATUS_TEXT[status])),
    h('p', { class: 'g-sub identity' }, f.identityKind === 'person' ? `个人好友 · ${reachText(f)}`
      : f.connections.some(c => c.renewalPending) ? `单机好友 · ${reachText(f)} · ${RENEWAL}，对方续签后自动更新`
      : status === 'pending' ? `待互认 · 在 ${machineName(f.memberId)}` : `单机好友 · 仅在 ${machineName(f.memberId)}：未经个人证书认证，不并入个人好友`)));
  detail.info.replaceChildren(...fact('公钥', author ? h('span', { class: 'mono key-full' }, author) : h('span', { class: 'secondary' }, '密钥未互认'),
    author ? h('button', { class: 'btn quiet small', type: 'button', onclick: () => copyFriendKey(author) }, '复制公钥') : null,
    copied ? h('span', { class: copied.kind }, copied.text) : null));
  drawResources(d, f);
  drawConnections(d, f);
}

// 领红包：客户端识别到分享码后带 { claimPacket: { requestId, code, source } } 打开好友页。确认前只验签预览、不写任何东西。
let claim = null, previewSeq = 0;
const claimQueue = [];
// 关闭时未确认领到就回 cancelled，不撤销发放方的领取。只有用户主动收起拒收提示，才把重试入口移到好友页。
const claimDialog = makeDialog({ title: '领红包', close: '关闭', foot: true, busy: () => claim?.phase === 'busy',
  cancel() {
    // 补送在途时也能收起失败提示，首次发送还没答复时则没有提示可收。
    const moveReceipt = claim.syncError != null;
    if (closeDialog(claimDialog) && moveReceipt) {
      claim.receiptOnPage = true;
      fill(claimDialog.body);
      draw();
    }
  },
  onClose: () => finishClaim(claim, 'cancelled') });
// applyEntry 会原地改写成员。选择和预览只保留当时的机器与身份，提交前再对照目录。
const claimTargets = () => members.filter(m => m.loaded && isAuthor(m.author)).map(({ id, name, author, offline }) => ({ id, name, author, offline }));
const currentClaimTarget = target => memberById(target.id)?.author === target.author;
const canUseTarget = (c, seq, target) => claim === c && !c.outcome && c.phase !== 'busy' && seq === c.previewSeq
  && currentClaimTarget(target) && (!c.root || target.author === c.root);
// 未明的领取提交（点了领取、没收到确认）按已验签的「发放人根身份:红包号」记下当时用的根身份：关掉弹层再打开同一个红包也锁在这个身份上，
// 不能换身份再领一份。存在内存里，sessionStorage 能用时同步一份（只存 issuerRoot、packetId、root、expiresAt，不存分享码）。
// 本机时钟可能快于发放方，预览不能据此解锁。只有确认领到或首次提交明确未写入才清掉。
const CLAIM_LOCKS = 'friends.claimLocks';
const claimLocks = new Map((() => { try { return Object.entries(JSON.parse(sessionStorage.getItem(CLAIM_LOCKS) ?? '{}')); } catch { return []; } })());
const lockKey = preview => `${preview.issuerRoot}:${preview.packetId}`;
function saveClaimLocks() {
  try { sessionStorage.setItem(CLAIM_LOCKS, JSON.stringify(Object.fromEntries(claimLocks))); } catch { /* 存不了就只留内存里的 */ }
}
const holdsAddForClaim = c => c?.root || (c?.phase === 'loading' && claimLocks.size > 0);
const lockedRoot = preview => claimLocks.get(lockKey(preview))?.root ?? null;
// 结果（outcome）定下就不再改；completed 只在客户端收下回执之后才置上。
const receiptFailed = c => c.outcome && !c.syncing && !c.completed;
function finishClaim(c, outcome) {
  if (c.outcome) return;
  c.outcome = outcome;
  sendReceipt(c);
}
// 送回执：没送到的留着 requestId 与结果、提示失败给「重试」，重试只重送这一个回执，不再领。送到了才换下一张。
async function sendReceipt(c) {
  c.syncing = true;
  if (c.receiptOnPage) draw();
  try {
    // 客户端没有这个接口也是没送到：同样留着重试，不当已完成。
    if (typeof coda.completePacketClaim !== 'function') throw new Error('这个客户端收不了领取结果，请升级客户端');
    await coda.completePacketClaim({ requestId: c.requestId, outcome: c.outcome });
    c.completed = true;
    c.syncError = null;
  } catch (e) { c.syncError = String(e?.message ?? e ?? '').trim() || '回执发送失败'; }
  c.syncing = false;
  if (c.receiptOnPage) return draw();
  // 重试送到了取消的回执：弹回来的那层收掉。
  if (c.completed && c.outcome === 'cancelled' && claim === c && topDialog() === claimDialog) closeDialog();
  else if (claim === c) drawClaim();
  // 首次关闭时弹层已收起。回执送达后先接续添加好友；没有回执接口时也不让入口一直等。
  if (holdsAddForClaim(c) && c.outcome === 'cancelled' && !topDialog()) flushAdd();
  flushClaim();
}
function requestClaim(args) {
  const one = args?.claimPacket;
  if (typeof one?.requestId !== 'string' || typeof one.code !== 'string') return;
  if (claim?.requestId === one.requestId || claimQueue.some(c => c.requestId === one.requestId)) return;
  claimQueue.push(one);
  flushClaim();
}
// 当前这张没完成（还开着、领取在途或失败后等用户再试或关掉、回执还没送到）就不被新来的顶掉：新的按到达先后排着，一张完成再弹下一张；
// 回执没送到就弹回来给人重试，已主动收起的留在好友页。别的弹层开着时也排着，等它关了再弹，不叠两层。
function flushClaim() {
  if (!firstRead || topDialog() && topDialog() !== claimDialog) return;
  if (claim && !claim.completed) {
    if (receiptFailed(claim) && !claim.receiptOnPage && !topDialog()) { showDialog(claimDialog); drawClaim(); }
    return;
  }
  if (!claimQueue.length) return;
  const { requestId, code } = claimQueue.shift();
  // 前一张已完成、还开着（领到的结果）：换下去。
  if (topDialog() === claimDialog) closeDialog();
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
    if (seq !== c.previewSeq || c.outcome || c.phase !== 'loading') return;
    if (c.target && !currentClaimTarget(c.target)) return drawClaim();
    Object.assign(c, next);
    // root 未定义表示还没验签成功，null 表示已确认没有本包的锁。换机重读失败也保留上次的判断。
    if (next.preview) c.root ??= lockedRoot(next.preview);
    if (c.root && c.target && c.target.author !== c.root) c.target = null;
    if (claim === c) {
      drawClaim();
      flushAdd();
    }
  });
}
// 第一次提交就记下用的根身份（root）：结果不明（断网、回执丢了）回到 ready 后只能在同一身份的电脑上重试领取，不能换身份再领一份。
async function confirmClaim(c, seq) {
  if (c.phase !== 'ready' || !c.target || !canUseTarget(c, seq, c.target)) return;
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
    // refused 也可能是本地发送或检查失败，只能说明本次没有写入。
    Object.assign(c, { phase: 'ready', error: e.refused ? `${hadLock ? '本次未能领取' : '没有领到'}：${e.message}`
      : `没有收到明确答复（${e.message}）` });
    if (claim === c) drawClaim();
    return;
  }
  c.phase = 'done';
  claimLocks.delete(lockKey(c.preview));
  saveClaimLocks();
  finishClaim(c, 'claimed');
  if (claim === c) drawClaim();
}
function receiptRetry(c) {
  const [result, message] = c.outcome === 'claimed' ? ['已领到', '，但没能告诉客户端']
    : c.root ? ['红包领取结果待核对', '，仍不确定是否领到。尚未通知客户端']
    : c.root === undefined && claimLocks.size > 0 ? ['本次领取页面已关闭。上次如有未确认的领取，请用原身份核对', '。尚未通知客户端']
    : ['已取消领取', '，但没能告诉客户端'];
  if (c.receiptOnPage && c.syncing) return h('p', { class: 'hint', role: 'status' }, `${result}。正在补送客户端回执…`);
  if (!receiptFailed(c)) return null;
  return h('div', { class: 'stack' }, h('p', { class: 'error', role: 'alert' },
    `${result}${message}：${c.syncError}。「重试」只补送客户端回执，不会再次领取。`),
    h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', 'data-focus-id': c.receiptOnPage ? 'receipt-retry' : null,
      onclick: () => { if (receiptFailed(c)) sendReceipt(c); } }, '重试')));
}
const CLAIM_STATUS = { paused_audit: '已领取，这份额度当前因待核算暂停使用', expired: '这份之前领到的红包已过期，不能再用了',
  revoked: '这份之前领到的红包已被收回，不能再用了', exhausted: '这份之前领到的红包额度已用完' };
// 底栏：待选、待领取时左「取消」、右主动作（领取 / 按原身份重试领取）；领完或已取消的结果页只有「关闭」。领取在途时都禁用。
function claimFoot(c, primary = null) {
  const over = c.phase === 'done' || c.outcome === 'cancelled';
  fill(claimDialog.foot, h('div', { class: 'actions' }, h('button', { class: 'btn quiet', type: 'button', disabled: c.phase === 'busy', onclick: () => claimDialog.cancel() }, over ? '关闭' : '取消'),
    primary ? [h('span', { class: 'spacer' }), primary] : null));
  syncDialogs();
}
function drawClaim() {
  const c = claim;
  if (!c) return;
  const targets = claimTargets(), done = c.phase === 'done';
  claimDialog.heading.textContent = '领红包';
  // 宽屏居中弹层在长错误消失后不能缩到原点击位置之上，否则第二击会点到底栏甚至遮罩。
  claimDialog.panel.style.minHeight = c.previewHeight && !done && !c.outcome ? `min(100%, ${c.previewHeight}px)` : '';
  if (c.outcome === 'cancelled') { claimFoot(c); return fill(claimDialog.body, receiptRetry(c)); }
  // 领取在途时保留提交快照。结果不明回到可重试时，也要按最新目录撤掉失效的选择，但不动身份锁。
  if (!done && c.phase !== 'busy' && (c.target ? !currentClaimTarget(c.target) : c.phase === 'loading' && !targets.length)) {
    Object.assign(c, { phase: 'error', target: null, preview: null, previewSeq: null,
      error: `${c.phase === 'ready' && c.error ? c.error + '。' : ''}领取电脑的身份已变化或不可用，请核对身份后重新预览。` });
  }
  const { preview, previewSeq: seq } = c, titles = memberTitles(members);
  function select(m, retry = false) {
    if (!canUseTarget(c, seq, m)) return;
    if (retry) c.previewHeight = claimDialog.panel.getBoundingClientRect().height;
    c.target = m;
    previewClaim(c);
  }
  // 选中的那台离线或预览失败也留着选择器，好换到别的在线电脑。提交过的，别的身份的电脑不能再选。
  const choose = targets.length > 1 && !done ? h('div', { class: 'opts', role: 'radiogroup', 'aria-label': '领到哪台电脑' },
    h('span', { class: 'g-name' }, '领到哪台电脑'),
    targets.map(m => {
      const locked = Boolean(c.root) && m.author !== c.root;
      const checked = c.target?.id === m.id && c.target.author === m.author;
      const sub = [`身份 ${titles.get(m.author)}`, m.offline ? '离线' : null, locked ? '已用另一个身份提交过领取' : null].filter(Boolean).join(' · ');
      return h('label', { class: `opt${checked ? ' on' : ''}` },
        h('input', { type: 'radio', name: 'claim-target', checked, disabled: c.phase === 'busy' || locked, onchange: () => select(m) }),
        h('span', { class: 'g-info' }, h('span', { class: 'g-name' }, m.name), h('span', { class: 'g-sub' }, sub)));
    })) : null;
  const single = targets.length === 1 && targets[0], mixed = new Set(targets.map(m => m.author)).size > 1;
  const identity = single && !done ? h('p', { class: 'hint' }, `${single.name} · 身份 ${titles.get(single.author)}`) : null;
  const pick = done || c.phase === 'busy' ? null : c.root ? h('p', { class: 'hint' },
    `已用「${titles.get(c.root) ?? identityTitles([c.root]).get(c.root)}」这个身份提交过领取：不能换身份再领一份`)
    : !c.target && mixed ? h('p', { class: 'hint' }, '这几台电脑属于不同的身份，每个身份限领一份：先选好领到哪台电脑') : null;
  // 多台电脑里只有原身份那台可选时，点已选的单选框不会触发 change。
  const eligible = c.root ? targets.filter(m => m.author === c.root) : targets;
  const retryTarget = c.target ?? single;
  // 只读重试放在正文末尾，重画时这里显示核对进度或领取提示，不与底栏的取消、领取共用位置。
  const repreview = eligible.length === 1 && eligible[0].id === retryTarget?.id && (c.phase === 'error' || (c.phase === 'ready' && !c.target))
    ? h('button', { class: 'btn', type: 'button', onclick: () => select(retryTarget, true) }, '重新预览') : null;
  if (c.phase === 'loading' || c.phase === 'error') {
    claimFoot(c);
    return fill(claimDialog.body, h('div', { class: 'stack' }, c.error ? h('p', { class: 'error' }, c.error) : null,
      c.root ? h('p', { class: 'warn-box' }, '领取结果待核对，请用原身份重试。') : null, identity, pick, choose,
      c.phase === 'loading' ? h('p', { class: 'empty' }, '正在核对红包…') : repreview));
  }
  const retry = c.phase === 'ready' && c.root;
  // 领到或查回的按正本此刻的状态说：只有 active 才说会出现在借入的 Agent 里；没给或不认识的状态只说查到了记录，不说能用。
  const status = c.result?.status;
  const said = Object.hasOwn(CLAIM_STATUS, status ?? '') ? CLAIM_STATUS[status] : '已查到这份领取记录，暂时读不出它现在能不能用';
  fill(claimDialog.body, h('div', { class: 'stack' },
    personView(preview.issuerRoot, memberTitles(members).get(preview.issuerRoot) ?? identityTitles([preview.issuerRoot]).get(preview.issuerRoot), h('div', { class: 'secondary' }, '发来的红包')),
    h('dl', { class: 'facts' }, ...fact('Agent', preview.agentName), ...fact('每份金额', usd(preview.perShareMicroUsd)), ...fact('份数', `共 ${preview.shares} 份，每人限领一份`),
      ...fact('过期时间', done ? formatTime(preview.expiresAt) : `${formatTime(preview.expiresAt)}（本机显示${daysLeft(preview.expiresAt)}，是否过期以发放方为准）`)),
    preview.friend || !c.target ? null : h('p', { class: 'warn-box' }, '发红包的人还不是你的好友：要先互加好友才能领。'),
    identity, pick, choose,
    c.error ? h('p', { class: 'error', role: 'alert' }, c.error) : null,
    c.phase === 'ready' ? h('p', { class: retry ? 'warn-box' : 'hint' },
      retry ? '领取结果待核对，上次是否领到仍不确定。' : '',
      '若尚未领取且红包仍可领，会领取并扣掉一份。若已领取，只会取回原来那份，不会重复扣份。') : null,
    repreview,
    done ? [status === 'active' ? h('p', { class: 'ok' }, `已领到${multi ? `「${c.target.name}」` : ''}：稍后会出现在 TA 的「借入的 Agent」里`) : h('p', { class: 'warn-box' }, said), receiptRetry(c)] : null));
  claimFoot(c, done || repreview ? null : h('button', { class: 'btn', type: 'button', disabled: c.phase === 'busy' || !c.target, onclick: () => confirmClaim(c, seq) },
    c.phase === 'busy' ? '正在领取…' : retry ? '按原身份重试领取' : '领取'));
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

// 纯查看的抽屉，退出称「关闭」；删除节点在途（含客户端的确认框还开着）时不收。
const net = { dialog: makeDialog({ title: '网络节点', close: '关闭', busy: () => Boolean(netView?.m.fn.busy.size), onClose: () => { netView = null; } }) };
function openNet(m, trigger) {
  // 删除在途：不换成别台的节点，也不被别的弹层顶掉。
  if (!canShow(net.dialog)) return;
  netView = { m, phase: 'loading', data: null, error: '' };
  showDialog(net.dialog, { trigger });
  loadNet(netView);
}
const loadNet = view => exclusive(view.m, null, async () => {
  Object.assign(view, { phase: 'loading', error: '' });
  const { data, error } = await readNodes(view.m);
  if (netView !== view) return;
  if (data) Object.assign(view, { phase: 'ready', data });
  else if (error?.code === 'canceled') {
    if (topDialog() === net.dialog) closeDialog(net.dialog);
    else view.phase = 'canceled';
  } else if (error?.code === 'not_found') view.phase = 'notfound';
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
  if (phase === 'canceled') return fill(net.dialog.body);
  syncDialogs();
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


// ---- 写管线与表单 ----
// 写有变化：开着的表单跟着更新；落到终态的重读详情的资源。一行上的写（撤销、改范围、改名，meta.rowKey）明确没成（首发或后台重试被正本机拒绝），
// 原因记进 writeErrors；这一行再有新的写在途就先拿掉旧原因。
const writes = createWrites({ ask, members, onChange: entry => {
  const { rowKey } = entry.meta, { state: phase, operation, error, outcome } = entry.pending;
  // 跨机会话授权落盘了、发现通知确实没发出去（announcedBy 为 null）：记下，投影据此标待补；结果未知（undefined）的不记，读全各台通知列表才定。
  if (phase === 'done' && operation === 'sessions.grant' && outcome?.announcedBy === null) unannounced.add(noticeKey(outcome));
  // 跨机会话撤销确认生效（持有机直接答了，或查回确认）：同一处收尾，请发过通知、此刻在线的网关尽力撤回。哪些网关发过按（持有机, 授权号）取此刻
  // 最新确认的（noticeGateways，含撤销待确认期间才上线、读到的），并上提交时那一行记着的。
  const { retract } = entry.meta;
  // 模型改范围结案：持有机答的授权（直接回执或查回命中）按（持有机, 授权号）写进详情现有的快照，紧接着的重读读不到也显示新范围；之后读成的再校准。
  // 只写不比快照旧的（updatedAt 不小于快照里的）：查回的历史回执盖不掉已经读到的更新的授权。
  if (phase === 'done' && operation === 'models.updateScope') {
    const grants = state.detail?.reads[outcome.resource.holder]?.modelGrants?.grants, at = grants?.findIndex(one => one.grantId === outcome.grantId) ?? -1;
    if (at >= 0 && outcome.updatedAt >= grants[at].updatedAt) grants[at] = outcome;
  }
  if (phase === 'done' && retract) {
    const key = noticeKey(retract), gateways = [...new Set([...retract.noticeGateways ?? [], ...noticeGateways.get(key) ?? []])];
    sessions.retract({ members, grant: { ...retract, noticeGateways: gateways }, onRetracted: id => noticeGateways.get(key).delete(id) }, ask);
  }
  if (rowKey) {
    const key = entry.meta.writeKey ??= submittedWriteKey(entry);
    if (phase === 'failed') writeErrors.set(key, `${operation.endsWith('.revoke') ? '没有撤销' : '没有改成'}：${error}`);
    else if (phase === 'pending') writeErrors.delete(key);
  }
  shareForm.onWrite(entry);
  packetForm.onWrite(entry);
  if (['done', 'failed', 'unconfirmed'].includes(entry.pending.state) && !entry.busy) {
    // 会话授出、撤销结案：重读那台持有机的有效会话授权（这一笔写发往的就是它），好友的详情没开也让首页跟上；开着的详情这一轮已读各台授权簿的，首页用它那一份，不另读。
    if (!readResources() && operation.startsWith('sessions.')) readLiveGrants([entry.pending.member]);
  }
  draw();
} });
const dialogs = { make: makeDialog, show: showDialog, close: closeDialog, sync: syncDialogs, canShow };
const shareForm = createShareForm({ ask, coda, members, writes, dialogs, friends: shareFriends, titleOf: friendTitle, outRows: outRowsOf, join: joinHolder,
  grantTable: id => grantTables.get(id), ensureGrantTables, onClose: succeeded => {
    if (!succeeded) shareSeq++;
    if (state.detail && !detailFriend()) queueMicrotask(draw);
  } });
const packetForm = createPacketForm({ ask, writes, dialogs, coda, multi, formatTime, shareRow, closeMenu: () => { state.menu = null; }, draw: () => draw() });
const openPackets = (m, trigger) => packetForm.open(m, trigger);

// 从会话入口带 args.sessionShare 打开：按会话目标上写明的持有机预填会话资源（session-adapter 的 locate，不默认取第一台；持有机可以没装好友插件），授予对象由人选。
// 写明的持有机不在这一页的成员里（单网关页面），locate 经空间目录核对过就补进成员，之后选择器、核对、授出、列出与撤销都直接对它。
// 新入口到达或取消表单时推进代次，丢掉迟到的旧定位；写成功自动收起时保留仍在定位的入口。
// 入口到时与定位回来时都核验：开着的弹层本次打开以来有过写在途（授予、接受邀请、发红包、领红包、移除……，含定位期间从开始到结案的整段写）就不预填，
// 入口留着；那层还开着（在途、被拒回到原草稿、结果待确认、接受或领取的结果）就等人关了它再预填，只预填一次。
let pendingShare = null, shareSeq = 0, manualShareSeq = 0;
function openManualShare(options) {
  if (shareForm.open(options)) manualShareSeq++;
}
const holdShare = () => layers.some(wrote);
function requestSessionShare(args) {
  const target = args?.sessionShare;
  if (!target?.id || !target.kind) return;
  shareSeq++;
  pendingShare = { target };
  flushShare();
}
async function flushShare() {
  if (!pendingShare || !firstRead || holdShare()) return;
  const share = pendingShare;
  if (!share.located) {
    const seq = shareSeq, manualSeq = manualShareSeq;
    pendingShare = null;
    const located = await sessions.locate(members, share.target, coda).catch(() => ({ member: null }));
    if (seq !== shareSeq) return;
    // 定位期间有弹层进了提交（表单、接受邀请……）：同样留着入口，不覆盖、不盖住在途的写。
    if (holdShare()) { pendingShare ??= share; return; }
    // 没有写占用时，定位期间手动新开的表单优先，找不到会话也不拿选择器替换它。
    if (manualSeq !== manualShareSeq) return;
    share.located = located;
    pendingShare = share;
  }
  // 已开的表单在定位前或定位期间有过人工修改：留住定位结果，等表单退出，重画不重复定位。
  if (shareForm.edited()) return;
  pendingShare = null;
  const { member, target } = share.located;
  if (member && !memberById(member.id)) members.push(pageMember(member));
  const resource = member ? { key: `session:${member.id}:${target.id}`, type: 'session', id: target.id, name: target.title ?? target.id, sub: target.kind, holder: member.id, holderName: holderLabel(members, member.id, member.name),
    why: '', raw: { ...target, memberId: member.id } } : null;
  shareForm.open({ resource, type: 'session', notice: member ? null : '找不到这个会话所在的电脑：请在下面选一个会话' });
}

// ---- 好友列表与各台电脑 ----
function friendTile(f) {
  const count = f.connections.length, status = friendStatus(f), author = friendAuthor(f), title = friendTitle(f);
  const pending = f.connections.filter(c => connectionStatus(c) === 'pending').length, renewal = f.connections.some(c => c.renewalPending);
  const meta = [author ? `@${shortAuthor(author)}` : '密钥未互认', count > 1 ? `${count} 条连接${status === 'bound' && pending ? `（${pending} 待互认）` : ''}` : null, multi || f.heldOnly ? reachText(f) : null].filter(Boolean).join(' · ');
  return h('li', {}, h('button', { class: 'f-tile', type: 'button', 'data-focus-id': `friend:${f.key}`, 'aria-label': `${title}，${STATUS_TEXT[status]}${renewal ? '，' + RENEWAL : ''}${count > 1 ? `，${count} 条连接` : ''}${multi ? `，${reachText(f)}` : ''}`, onclick: e => openDetail(f, e?.currentTarget) },
    avatar(friendAvatar(f), 'sm'),
    h('span', { class: 'f-info' }, h('span', { class: 'f-name truncate' }, accordName({ author, title })), h('span', { class: 'f-meta truncate' }, meta),
      renewal ? h('span', { class: 'g-sub' }, RENEWAL) : null),
    h('span', { class: `badge ${status}` }, STATUS_TEXT[status])));
}
const netButton = m => (canNet() ? [h('span', { class: 'spacer' }), h('button', { class: 'kebab', type: 'button', title: '网络节点', 'aria-label': '网络节点', 'data-focus-id': `net:${m.id}`, disabled: netBusy, onclick: e => openNet(m, e?.currentTarget) }, netIcon())] : null);
// 全空间的好友一节：个人好友合并显示，单机条目写明在哪台。只有一台电脑时它也带这台的网络节点入口与待移除的节点。
function friendsSection(loaded) {
  const single = !multi && loaded[0];
  return h('section', {},
    h('h2', { class: 'sec', tabindex: '-1', 'data-focus-id': 'friends' }, '好友', h('span', { class: 'count', hidden: !friends.length }, String(friends.length)), single ? netButton(single) : null),
    friends.length ? h('ul', { class: 'friends' }, friends.map(friendTile)) : h('p', { class: 'empty' }, '还没有好友。点上方「添加好友」，粘贴对方发来的邀请即可。'),
    liveNotes(), single ? removalBlock(single) : null);
}
// 一台电脑上的好友按条目合起来（身份卡的好友数、待互认、冲突按人数算）。
const mergeRows = m => friends.filter(f => f.connections.some(c => c.memberId === m.id))
  .map(f => ({ status: friendStatus({ connections: f.connections.filter(c => c.memberId === m.id) }) }));
// 几台电脑时每台一节：只放这台自己的事（离线、证书与待互认的提醒、群聊、发红包、添加好友、网络节点、待移除的节点）。
function machineSection(m) {
  const rows = mergeRows(m), summary = accordStatusSummary(m.entry, rows);
  const attention = summary.cert !== 'active' || summary.friends.pending || summary.friends.conflict;
  return h('section', { class: 'machine' },
    h('h2', { class: 'sec' }, m.name, m.offline ? h('span', { class: 'badge pending' }, '离线') : null, netButton(m)),
    m.offline ? h('p', { class: 'hint' }, OFFLINE_HINT) : null,
    attention ? statusTiles(m, rows) : null,
    state.groupNotice.has(m.id) ? h('p', { class: 'error' }, state.groupNotice.get(m.id)) : null,
    h('div', { class: 'line' }, h('button', { class: 'pill', type: 'button', onclick: () => openGroups(m) }, '群聊'), h('button', { class: 'pill', type: 'button', 'data-focus-id': `packets:${m.id}`, onclick: e => openPackets(m, e?.currentTarget) }, '发红包'),
      h('button', { class: 'pill strong', type: 'button', 'data-focus-id': `invite:${m.id}`, onclick: e => openInvite(m, e?.currentTarget) }, '添加好友')),
    removalBlock(m));
}

const page = h('div', { class: 'page' });
// 整页重画换掉有焦点的控件（方向、类型筛选、行尾菜单、好友卡等带 data-focus-id 的）时，焦点回到重画后的同一个控件。
function draw() {
  if (firstRead) keepFocus(drawPage);
}
function drawPage() {
  readFriends();
  const loaded = members.filter(m => m.loaded);
  const ids = identities(members);
  if (!ids.length) ids.push({ author: null, signer: null, members: [] });
  fill(page, claim?.receiptOnPage ? receiptRetry(claim) : null,
    ids.map(id => drawHero(id, loaded, titles)), friendsSection(loaded), multi ? loaded.map(machineSection) : null);
  if (state.detail) { if (detailFriend()) drawDetail(); else closeRemovedDetail(); }
  shareForm.refresh();
  if (netView) drawNet();
  packetForm.drawList();
  syncDialogs();
  flushAdd();
  flushShare();
  flushClaim();
}

root.replaceChildren(page, detail.dialog.scrim, invite.dialog.scrim, shareForm.dialog.scrim, net.dialog.scrim, execDetail.dialog.scrim, packetForm.dialog.scrim, claimDialog.scrim);

loadAccordName(() => { draw(); drawGenerated(); drawAccept(); });
coda.header({ text: '好友' }).catch(() => {});
requestAdd(coda.args);
requestSessionShare(coda.args);
requestClaim(coda.args);
coda.on('context', ({ args }) => { requestAdd(args); requestSessionShare(args); requestClaim(args); });
start();
