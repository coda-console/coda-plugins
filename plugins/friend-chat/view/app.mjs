// 群管理页：待处理群邀请、收到的好友申请、我的群聊（新建、改名、成员与群内加好友、邀请、退群）与全局拉黑名单。目录聚合视图（清单 directoryViews）：
// 页面按人显示，不让人选机器：向空间里每台机器上的好友对话模块各读一份快照，同一个人的合成一份（merge），写动作自动发给办得了的那台
//（postMessage 带 { machine }，动作见 lib/group-view-bridge.mjs，回复 `{ type: 'reply', rid, ok, value | error, effects, code }`）。
// 没送出去的（明确没有副作用）换下一台；拉黑、解除与拒绝邀请是发给每一台。没连上的机器只说有几台，不列名字。
// 群名、成员名、公钥、错误信息等外来文字一律用 DOM API / textContent 渲染，从不拼 HTML。
import { isAuthor, shortAuthor } from 'coda-view://lib/v1/accord.js';
import { fill, h } from './dom.mjs';

const coda = window.coda;
const root = document.getElementById('root');
const WAIT_MS = 30_000, POLL_MS = 10_000;
const NO_CERT = '个人证书未生效或已过期，暂不可新建/邀请/改名/退群，同步搬运与查看历史不受影响';
const NO_IDENTITY = '还没有绑定个人身份，暂无群聊可管理；前往客户端「设置 › 身份」创建后再来。';
const HISTORY_HINT = '接受加入后可见邻居保留的历史消息';
const LEAVE_HINT = '退群不解散群、不影响已拉入的人；重新加入需要再被邀请一次；退群后待处理邀请里仍有另一封未用邀请（例如另一台电脑还收着的）时可以直接接受。';
const TIMEOUT = '请求已发出但响应超时，结果待确认，请刷新核对';
const NO_SEAL = '当前客户端版本不支持群内免扫码同意好友申请，请升级 Coda 客户端后再试。';
const NO_CREDENTIAL = '请在保存该网络管理凭据的 Mac 或 iPhone 上打开同一申请并同意。';
const OUTDATED = '对方的「好友对话」要升级到 0.12.0 或更新才能入群';
const SYNCING = '这个群还没同步到能联系上对方的那台电脑，稍后再试。';
const BLOCK_HINT = '拉黑将拦截该公钥的全部好友入口、隐藏其发言并不再转发，不代替移除好友。';
const PENDING = '请求已发出但没等到回复，结果待确认：晚到的回复仍会结案；在此之前不能重复提交。';
const WAITING = '结束等待只是不再等这次的结果，不写任何东西；如果那次其实已生效，再提交会重复。看过上面的现状再决定。';
const CLOSED = '已结束等待（没有写任何东西），这次结果仍不确定，草稿留着；如果那次其实已生效，再提交会重复，确需时请手动重新提交。';

const machines = (Array.isArray(coda.machines) && coda.machines.length ? coda.machines : [coda.machine]).filter(m => typeof m?.id === 'string' && m.id);
// 打开页面的那台排在最前：几台身份不同时以它的为准，都办得了时先找它。
const home = machines.find(m => m.id === coda.machine?.id)?.id ?? machines[0]?.id;
const order = [home, ...machines.map(m => m.id).filter(id => id !== home)].filter(Boolean);
// 范围（scope）是个人身份。草稿、提示、退群确认、行锁与写结算都按它分开，换了身份时，同一个群 ID、同值的输入也互不相干。
// notes：写在原处的结果与错误，按「范围|操作|行」记，换身份再回来仍在。
// leaving：开着退群确认的那个「范围|群」。choice：邀请下拉框的选择，按「范围|群」记所选好友，换身份再回来仍在。
const ui = { data: null, error: null, notice: null, busy: false, writing: null, loaded: false, open: null, leaving: null, choice: new Map(), notes: new Map() };
// generation：读的代次。asked、readAt：各台最近一次发出的读、最近一次读成的代次；snaps：各台最新的快照，读不到就拿掉；down：各台最近一次读失败的原因。
// bound：新建、按公钥拉黑两个输入框眼下属于哪个范围。ready：打开页面的那台有了结果（或等够了），可以画了。
let seen = '', generation = 0, stamp = 0, bound = null, ready = false;
const asked = new Map(), readAt = new Map(), reading = new Map(), snaps = new Map(), down = new Map();
const SNAPSHOT_VERSION = 2, HOME_WAIT = 1500;
// 这几台都读成过的代次；读不到的那台不等，全都读不到就按最近读成的算。
const freshOf = ids => {
  const alive = (ids ?? []).filter(id => snaps.has(id));
  return alive.length ? Math.min(...alive.map(id => readAt.get(id))) : Math.max(0, ...[...snaps.keys()].map(id => readAt.get(id)));
};
// 结果未决的那几项（没等到回复，或失败却没标明 effects: 'none'）：按「范围|操作|行」锁住这一项、草稿留着。拉黑的行是目标公钥，
// 按公钥拉黑与各群成员行的「拉黑」共用它。收到的群邀请两种答复也共用一行，待办消失时停止等待。只有这次请求自己的回复
// （晚到的也算）能结案；发去的那台最新一次、同一个人身份的读成功落下时只写出现状（observed），不当成这次成功，
// 有了现状才给「结束等待」（零写入）。失败的读、按代次作废的旧读、别台的读、换了身份的读都不算。发给几台的，看合起来的现状。
// 群邀请答复成功后也沿用行锁，直到回执后发起的快照被采纳。此时只等列表更新，答复结果已确定。
const pending = new Map();
// 邀请签发成功只锁该群的该位好友，记下回执时的读取代次与签发的那台，仍可改选其他好友。
const issued = new Map();
// 换身份时暂存的输入（`create|范围`、`block|范围`，{ value, rev }）与收起了的改名草稿（`rename|范围|群`）。
// rev 是编辑代次：人每打一次字就换一个，写结案时只动还是提交时那一版的草稿。
const drafts = new Map();
const scope = () => `${ui.data?.root}`;
const slotOf = (who, op, row = '') => `${who}|${op}|${row}`;
const locked = (op, row) => ui.busy || pending.has(slotOf(scope(), op, row));

// ---- 与模块的往来 ----
const replies = new Map();
let counter = 0;
// late：超时只结束等待，这条请求的回复晚到时（仍按 rid 与机器对上）交给它 (value, error)。
function ask(type, input = {}, machine, late) {
  const rid = `g${++counter}`;
  return new Promise((resolve, reject) => {
    const settle = fn => v => { clearTimeout(timer); replies.delete(rid); fn(v); };
    const timer = setTimeout(() => {
      if (late) replies.set(rid, { machine, resolve: v => { replies.delete(rid); late(v, null); }, reject: e => { replies.delete(rid); late(null, e); } });
      else replies.delete(rid);
      reject(Object.assign(new Error('模块没有回应'), { timeout: true, rid }));
    }, WAIT_MS);
    replies.set(rid, { machine, resolve: settle(resolve), reject: settle(reject) });
    Promise.resolve().then(() => coda.postMessage({ type, rid, ...input }, { machine }))
      .catch(e => replies.get(rid)?.reject(Object.assign(new Error(`发送失败：${e?.message ?? e}`), { effects: e?.effects, terminalFailure: true, unsent: e?.effects === 'none' })));
  });
}
addEventListener('message', event => {
  const { type, rid, ok, value, error, effects, code } = event.data ?? {};
  const wait = type === 'reply' ? replies.get(rid) : null;
  if (!wait || (event.machine?.id && event.machine.id !== wait.machine)) return;
  if (ok) wait.resolve(value); else wait.reject(Object.assign(new Error(error), { effects, code, terminalFailure: ok === false }));
});

// 发给 `ids` 每一台，都有了结果才算完；有一台超时就先按超时结束等待，之后都到齐了再交给 late。只有每台都明确无副作用才允许立即重试。
function askAll(type, input, ids, late) {
  if (ids.length === 1) return ask(type, input, ids[0], late);
  return new Promise((resolve, reject) => {
    const results = new Map();
    let expired = false;
    const settled = (id, error) => {
      results.set(id, error);
      if (results.size < ids.length) return;
      const errors = [...results.values()].filter(Boolean);
      let failure = null;
      if (errors.length) {
        const effects = errors.length < ids.length || errors.some(e => e.effects === 'some') ? 'some'
          : errors.every(e => e.effects === 'none') ? 'none' : 'unknown';
        const detail = ids.map(id => {
          const name = machines.find(m => m.id === id)?.name || id, error = results.get(id);
          return `${name} ${!error ? '已生效' : error.effects === 'none' ? '未生效' : '待核对'}${error ? `（${error.message}）` : ''}`;
        });
        failure = Object.assign(new Error(detail.join('，')), { effects, terminalFailure: errors.every(e => e.terminalFailure) });
      }
      if (expired) late?.(null, failure);
      else if (failure) reject(failure);
      else resolve();
    };
    for (const id of ids) ask(type, input, id, (_, error) => settled(id, error)).then(() => settled(id, null), e => {
      if (e.timeout) { expired = true; reject(e); } else settled(id, e);
    });
  });
}
// 依次试 `ids`，没送出去的换下一台；`onTry(id)` 说这次发给谁。
async function askFirst(type, input, ids, late, onTry = () => {}) {
  for (const [index, id] of ids.entries()) {
    onTry(id);
    try { return await ask(type, input, id, late); } catch (e) { if (!e.unsent || index === ids.length - 1) throw e; }
  }
  throw Object.assign(new Error('暂时没有能办这件事的电脑，请让绑定同一个人身份的电脑上线后再试'), { effects: 'none' });
}

// ---- 合并各台的快照 ----
const LINKS = ['ready', 'pending', 'no_card', 'none'], FRIENDS = ['friend', 'incoming', 'connecting', 'invited', 'outgoing', 'conflict', 'expired', 'none', 'no_inbox_key'];
const best = (list, rank) => list.reduce((a, b) => (rank(b) < rank(a) ? b : a));
/**
 * 同一个人各台的快照合成一份。身份取 order 里第一台绑了的；旧版快照只合并拉黑名单。
 * - 群：同一个群取事件条数最多的那台的说法（较新）；直连、加好友状态取各台最好的，`at` 是说这话的那台；`holders` 是在籍且此刻能签名的各台；
 * - 待处理邀请、好友申请：各台的并在一起，`at` 是收着它的那台（那几台）；已在籍的群不再列邀请；
 * - 好友：按人合一位，`via` 是联系得上他的各台；拉黑：任一台拉黑了就列，`missing` 是读得到、却没拉黑他的台数。
 */
function merge() {
  const all = order.filter(id => snaps.has(id)).map(id => ({ id, data: snaps.get(id) })), root = all.find(one => one.data.root)?.data.root ?? null;
  const same = all.filter(one => one.data.root === root), mine = same.filter(one => one.data.v === SNAPSHOT_VERSION);
  if (!mine.length) return null;
  const certified = mine.filter(one => one.data.certActive), every = pick => mine.flatMap(({ id, data }) => pick(data).map(one => ({ id, one })));
  const grouped = (list, key) => { const map = new Map(); for (const item of list) map.set(key(item.one), [...map.get(key(item.one)) ?? [], item]); return [...map.values()]; };
  const groups = grouped(every(data => data.groups), info => info.group).map(list => {
    const { one: info } = best(list, ({ one }) => -one.size), told = author => list.flatMap(({ id, one }) => one.members.filter(member => member.author === author).map(member => ({ id, member })));
    return { ...info, holders: list.filter(({ id, one }) => one.active && certified.some(each => each.id === id)).map(({ id }) => id),
      members: info.members.map(member => {
        const views = told(member.author), states = views.filter(({ member: { friend } }) => friend), state = states.length ? best(states, ({ member: { friend } }) => FRIENDS.indexOf(friend.status)) : null;
        return { ...member, link: member.self ? null : best(views, view => LINKS.indexOf(view.member.link)).member.link, blocked: views.some(view => view.member.blocked),
          friend: state && { ...state.member.friend, at: state.id } };
      }),
      incoming: grouped(list.flatMap(({ id, one }) => one.incoming.map(request => ({ id, one: request }))), request => request.requestId).map(([{ id, one }]) => ({ ...one, at: id })) };
  });
  const active = new Set(groups.filter(info => info.active).map(info => info.group));
  return {
    root, certActive: certified.length > 0, provideSessions: mine.some(one => one.data.provideSessions), certified: certified.map(one => one.id), all: same.map(one => one.id),
    away: order.filter(id => !snaps.has(id) && down.has(id)).length, outdated: same.length - mine.length, groups,
    pendingInvites: grouped(every(data => data.pendingInvites), one => one.group).filter(([{ one }]) => !active.has(one.group)).map(list => {
      const { one } = list.find(({ id }) => certified.some(machine => machine.id === id)) ?? list[0];
      return { ...one, at: list.filter(item => item.one.admitHash === one.admitHash).map(item => item.id) };
    }),
    friends: grouped(every(data => data.friends), one => one.author).map(list => ({ author: list[0].one.author, name: list[0].one.name, outdated: list.every(({ one }) => one.outdated),
      via: list.filter(({ one }) => !one.outdated).map(({ id }) => id) })),
    blocked: grouped(same.flatMap(({ id, data }) => data.blocked.map(one => ({ id, one }))), one => one.author)
      .map(list => ({ author: list[0].one.author, name: list[0].one.name, since: Math.min(...list.map(({ one }) => one.since)), at: [...new Set(list.map(({ id }) => id))] })).map(one => ({ ...one, missing: same.length - one.at.length })),
  };
}

// ---- 读与写 ----
// 每次读（轮询、写后刷新）都领一个新代次，各台各读各的、谁先回来先并进去；某台回来时已不是它最新一次的就丢掉，旧快照不会盖掉新状态。
const load = (ids = order) => { const mine = ++generation; return Promise.all(ids.map(id => read(id, mine))); };
async function read(machine, mine) {
  let data = null, error = null;
  asked.set(machine, mine);
  reading.set(machine, (reading.get(machine) ?? 0) + 1);
  try { data = await ask('groupSnapshot', {}, machine); } catch (e) { error = `${e?.message ?? e}`; } finally { reading.set(machine, reading.get(machine) - 1); }
  if (mine !== asked.get(machine)) return;
  if (data) { snaps.set(machine, data); readAt.set(machine, mine); down.delete(machine); } else { snaps.delete(machine); down.set(machine, error); }
  if (machine === home) ready = true;
  if (ready) refresh(machine);
}
// 把各台此刻的快照合成一份换上；`machine` 是刚读过的那台（读失败的也算）。
function refresh(machine) {
  const held = rename && !rename.caught, data = merge();
  // 全都读不到时留着上次的画面。
  const error = data ? null : snaps.size ? '这几台电脑上的「好友对话」都要升级到 0.12.0 或更新，才能在这里管理群聊' : down.size === order.length ? `读取失败：${down.get(home)}` : null;
  if (!data && !error) return;
  const pendingChanged = observe(machine, data);
  const next = JSON.stringify([data, error]);
  ui.loaded = true;
  if (next === seen && !pendingChanged) {
    // 晚到的改名成功会暂时推进基线。回执后的首次有效读取即使内容没变，也要让当前群名框重新跟上快照。
    if (held) bindRename();
    return;
  }
  seen = next;
  if (data) { ui.data = data; rebind(); }
  ui.error = error;
  draw();
}
// 一次写：进行中所有按钮都停用；`send()` 发出去，成功返回 true，结果（含失败原因）写在 ui.notice，随后重读一次。
async function act(send, done) {
  if (ui.busy) return false;
  ui.busy = true;
  ui.notice = null;
  draw();
  let ok = false;
  try {
    const value = await send();
    ui.notice = { kind: 'ok', text: typeof done === 'function' ? done(value) : done };
    ok = true;
  } catch (e) { ui.notice = { kind: 'error', text: e?.timeout ? TIMEOUT : `${e?.message ?? e}` }; }
  ui.busy = false;
  seen = '';
  draw();
  load();
  return ok;
}
// 行级写（进行中全页按钮停用）。`to` 是办得了的各台（依次试，见 askFirst），`all` 是每台都要发。回复一到、解锁之前就按发起的身份结案（done 收
// 'ok' | 'rejected' | 'closed'，'closed' 另带核对那次读里看到的群名，只动发起那个身份、提交时那一版的草稿），之后另起一次刷新，不等它。
async function write(op, row, type, input, { to = [], all, ok, done = () => {}, target, invite }) {
  const who = scope(), slot = slotOf(who, op, row);
  if (ui.busy || pending.has(slot)) return;
  // 先给这行留出顶部提示。后续操作会替换或清掉它，晚到的回执就只在原行显示。
  Object.assign(ui, { busy: true, writing: slot, notice: { slot } });
  ui.notes.delete(slot);
  draw();
  const job = { slot, who, machines: all ?? [], op, row, input, ok, done, target, invite, root: ui.data?.root, title: ui.data?.groups.find(one => one.group === row)?.title, unblock: type === 'groupUnblock' };
  if (type === 'groupBlock') job.block = { author: row };
  try {
    const message = op === 'block' ? input : { payload: { expectedRoot: job.root, ...input } };
    const late = (_, error) => {
      if (pending.get(slot) !== job) return;
      finish(job, error);
      draw();
      load();
    };
    await (all ? askAll(type, message, all, late) : askFirst(type, message, to, late, id => { job.machines = [id]; }));
    finish(job, null);
  } catch (e) {
    job.rid = e.rid;
    finish(job, e);
  }
  Object.assign(ui, { busy: false, writing: null });
  seen = '';
  draw();
  load();
}
// 成功即结案；失败只有明确 effects: 'none' 才算拒绝（原因写在原处、草稿不动）；没回复或可能有副作用的记为未决。
// 拉黑的成功也记在它那一项（拉黑名单下按目标列），不占顶部提示：晚到时不盖别的操作的结果，群没了也认得出拉黑了谁。
function finish(job, error) {
  pending.delete(job.slot);
  // 迟到回执使超时后的核对失效。若仍未决，等本次结算后另起的读。
  job.observed = null;
  job.seen = undefined;
  const ownsNotice = job.who === scope() && ui.notice?.slot === job.slot;
  if (!error) {
    if (job.op === 'invite') issued.set(issuedKey(job.slot, job.target), { at: generation, machines: job.machines });
    if (job.op === 'respond') {
      job.confirmedAt = generation;
      pending.set(job.slot, job);
    }
    if (ownsNotice && (job.op !== 'block' || job.unblock)) {
      ui.notice = { kind: 'ok', text: job.ok };
      if (job.op === 'invite') ui.notice.inviteGroup = job.row;
      if (job.op === 'respond') ui.notice.invite = job.row;
    } else if (job.op !== 'respond' && !job.unblock && !job.block?.undone) ui.notes.set(job.slot, { kind: 'hint', text: job.ok, block: job.block, target: job.target });
    job.done('ok', undefined, job.machines);
  } else if (error.effects === 'none') {
    if (ownsNotice && job.op === 'respond') ui.notice = null;
    // 旧持有机会按旧格式校验顶层字段。保留拒绝原因，绝不降级重投。
    const incompatible = job.op !== 'block' && error.code === 'invalid_input' && ['群 ID 不合法', '群名不能为空'].includes(error.message);
    const text = incompatible ? `${error.message}。请升级电脑上的好友对话插件，刷新后重新核对身份。` : error.message;
    ui.notes.set(job.slot, { kind: 'error', rejected: true, text, target: job.target, invite: job.invite, ...(job.unblock ? { unblock: true } : {}) });
    job.done('rejected');
  } else {
    job.note = error.timeout ? PENDING : `${error.message}（结果待确认，在此之前不能重复提交）`;
    if (job.op === 'respond') {
      job.canObserve = error.timeout || error.terminalFailure;
      if (ownsNotice) ui.notice = { slot: job.slot, kind: 'error', text: error.timeout ? TIMEOUT : job.note };
    }
    pending.set(job.slot, job);
  }
}
// 未决时的现状：只描述快照里看到的，不认领同名新群、已不在籍等为这次的结果。
const OBSERVE = {
  respond: () => '当前有该群的待处理邀请，无法确认是否为原邀请，也无法确认上次操作的结果。',
  create: (job, data) => {
    const count = data.groups.filter(info => info.title === job.input.title).length;
    return count ? `列表里现有 ${count} 个名为「${job.input.title}」的群，看不出是不是这次建的。` : `列表里现在没有名为「${job.input.title}」的群。`;
  },
  rename: (job, data) => {
    const info = data.groups.find(one => one.group === job.row);
    return info ? `这个群现在叫「${info.title}」。` : '列表里现在没有这个群。';
  },
  invite: (job, data) => {
    const info = data.groups.find(one => one.group === job.row);
    if (!info) return '列表里现在没有这个群。';
    return info.members.some(one => one.author === job.input.author) ? '对方现在在群成员里。' : '对方现在不在群成员里（邀请签发后要等对方同意才入群）。';
  },
  block: (job, data) => (data.blocked.some(one => one.author === job.input.author) ? '拉黑名单里现在有这把公钥。' : '拉黑名单里现在没有这把公钥。'),
  leave: (job, data) => (data.groups.some(one => one.group === job.row && one.active) ? '你现在仍在这个群里。' : '你现在不在这个群里。'),
};
// 只在 refresh 里调用：`machine` 是刚读过的那台（读失败的没有快照，它的现状随之作废），`data` 是合起来的一份。更早发出的读已按代次丢掉（写结案后总会另起一次读）。
// 改名另记下这次读里这个群实际的群名（seen，缺群为 undefined），结束等待时只拿它当比较基线，不当成这次的结果。
function observe(machine, data) {
  let changed = false;
  const listed = data && new Set(data.pendingInvites.map(one => one.group));
  if (data) {
    reconcileBlocks(data);
    const invites = slotOf(`${data.root}`, 'invite');
    for (const [key, one] of issued) {
      if (key.startsWith(invites) && freshOf(one.machines) > one.at) {
        issued.delete(key);
        changed = true;
      }
    }
    // 行内提示随待办一起移除。顶部保留最近的结果，直到同群邀请再次出现。
    const head = slotOf(`${data.root}`, 'respond');
    for (const slot of ui.notes.keys()) if (slot.startsWith(head) && !listed.has(slot.slice(head.length))) ui.notes.delete(slot);
    const group = ui.notice?.invite;
    if (group && listed.has(group) && !ui.data.pendingInvites.some(one => one.group === group)) ui.notice = null;
  }
  for (const job of pending.values()) {
    // 没有一台办得了、或刚读的不是它发去的那台：与这一项无关。
    if (!job.machines.includes(machine)) continue;
    // 发给一台的看那台自己的说法，发给几台的看合起来的。
    const single = job.machines.length === 1;
    const told = single ? snaps.get(machine) : data;
    const mine = !!data && told?.root === job.root && data.root === job.root && (!single || job.op === 'block' || told.v === SNAPSHOT_VERSION);
    if (job.confirmedAt !== undefined) {
      // 邀请成功只随行锁显示在原行。即使投影完全相同，解锁后也不能把这次结果算到当前待办上。
      if (mine && freshOf(job.machines) > job.confirmedAt) {
        pending.delete(job.slot);
        if (job.who === scope() && ui.notice?.invite === job.row && listed.has(job.row)) {
          ui.notice.text = `上一笔邀请的处理结果：${job.ok}`;
        }
        changed = true;
      }
      continue;
    }
    // 快照按群折叠邀请。原待办消失后不再接收这笔回执，只显示现状，不认领这次操作的结果。
    if (job.op === 'respond' && mine && !told.pendingInvites.some(one => one.group === job.row)) {
      pending.delete(job.slot);
      replies.delete(job.rid);
      if (ui.notice?.slot === job.slot) ui.notice = { kind: 'ok', invite: job.row };
      changed = true;
      continue;
    }
    if (job.op === 'respond' && !job.canObserve) continue;
    const observed = mine ? OBSERVE[job.op](job, told) : null;
    const title = mine && job.op === 'rename' ? told.groups.find(one => one.group === job.row)?.title : undefined;
    if (job.observed !== observed || job.seen !== title) {
      job.observed = observed;
      job.seen = title;
      changed = true;
    }
  }
  return changed;
}
// 人工核对后结束等待：零写入，丢掉这次请求的晚到回复，草稿留着（改名稿失焦不再自动重交）。
function closeWait(job) {
  if (job.who !== scope() || pending.get(job.slot) !== job || !job.observed) return;
  pending.delete(job.slot);
  replies.delete(job.rid);
  if (job.op === 'respond' && ui.notice?.slot === job.slot) ui.notice = null;
  const text = job.op === 'respond' ? '已结束等待（没有写任何东西），上次操作的结果仍无法确认。请核对当前邀请后再决定是否处理。' : CLOSED;
  ui.notes.set(job.slot, { kind: 'error', text, target: job.target, invite: job.invite, ...(job.unblock ? { unblock: true } : {}) });
  job.done('closed', job.seen);
  draw();
}
// 新建 / 按公钥拉黑写成后清掉发起那个范围、还是提交时那一版的输入（输入框眼下属于它就是输入框，否则在 drafts 里）。
function clearIf(op, who, rev) {
  const draft = who === bound ? (op === 'create' ? createInput : blockInput) : drafts.get(`${op}|${who}`);
  if (draft?.rev === rev) Object.assign(draft, { value: '', rev: ++stamp });
}

// 同意好友申请：向收着它的那台（at）取最新核验的申请原件，交客户端原生 sealFriendInvite 验签并封邀请（凭据不出客户端），
// 再把封套回交给同一台后端。无凭据或取消都不丢申请。
async function approveFriend(group, { requestId, at: machine }) {
  if (ui.busy) return;
  if (typeof window.coda?.sealFriendInvite !== 'function') return complain(NO_SEAL);
  const who = scope();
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
  if (who === scope()) ui.notice = notice;
  seen = '';
  draw();
  load();
}
// 换了个人身份：两个输入框按旧范围暂存、换上新范围的，展开的群、退群确认与顶部提示清掉。
function rebind() {
  const who = scope();
  if (who === bound) return;
  if (bound) {
    drafts.set(`create|${bound}`, { value: createInput.value, rev: createInput.rev });
    drafts.set(`block|${bound}`, { value: blockInput.value, rev: blockInput.rev });
    Object.assign(ui, { notice: null, open: null, leaving: null });
  }
  bound = who;
  Object.assign(createInput, drafts.get(`create|${who}`) ?? { value: '', rev: 0 });
  Object.assign(blockInput, drafts.get(`block|${who}`) ?? { value: '', rev: 0 });
}

// ---- 输入框：只建一次，重画时原样放回，不丢正在输入的字；输入不触发重画（重画会让输入框失去焦点），校验在点按钮时做 ----
const createInput = h('input', { type: 'text', placeholder: '群名', autocomplete: 'off', maxlength: '128' });
const blockInput = h('input', { type: 'text', placeholder: 'ed25519:… 公钥', autocomplete: 'off', spellcheck: 'false' });
for (const input of [createInput, blockInput]) {
  input.rev = 0;
  input.addEventListener('input', () => { input.rev = ++stamp; });
}
const flag = (node, name, on) => (on ? node.setAttribute(name, '') : node.removeAttribute(name));
// 按公钥拉黑的两个按钮跟着框里的公钥锁：打字不重画，就地按这把公钥的行锁更新。
let blockNo = null, blockOk = null;
const syncBlock = () => { const off = locked('block', blockInput.value.trim()); for (const node of [blockNo, blockOk]) if (node) flag(node, 'disabled', off); };
blockInput.addEventListener('input', syncBlock);

// ---- 群名就地编辑：输入框与 ×/✓ 只建一次，绑在当前范围里展开的那个群（rename.key = 范围|群）----
// 改脏了右侧才露出 ×（取消，同 Esc）与 ✓（保存，同回车）；真正失焦（焦点离开输入框和这两个按钮）时有效脏稿提交一次。
// 不误存：按住 ×/✓ 时不让输入框先失焦（鼠标按下 preventDefault，触屏按住期间不算失焦），重画途中与重画后焦点放回的失焦不算，
// 输入法组字中的回车 / Esc 不算，焦点在 ×/✓ 上按 Esc 同样取消；在写、未决、被拒或结束等待后没再改过的稿失焦都不重交。
// 未改、只差首尾空白的不写，空的就地报错。草稿 { value, base, rev, synced, rejected }：base 是基线群名，rev 是编辑代次，
// synced 是程序最后一次写输入框时的代次（rev === synced 即人没再动过，才跟着最新群名走），rejected 是失焦不自动提交的那一版的代次，
// held 是成功回执推进基线时的读代次、heldBy 是改名发去的那台：晚于它的读落下前，旧快照的群名不覆盖基线，脏态与去重都只看基线；这期间人没再改的稿
// 收起、重开时也照样暂存，不丢已确认的群名。
const renameInput = h('input', { type: 'text', placeholder: '新群名', 'aria-label': '群名', autocomplete: 'off', maxlength: '128' });
const renameNo = h('button', { class: 'btn small quiet icon', type: 'button', 'aria-label': '取消改名', title: '取消改名（Esc）' }, '×');
const renameOk = h('button', { class: 'btn small icon', type: 'button', 'aria-label': '保存群名', title: '保存群名（回车）' }, '✓');
const editing = [renameInput, renameNo, renameOk];
const requiredTitle = { kind: 'error', text: '群名不能为空' };
let rename = null, drawing = false, pressing = null;

// 对一份改名草稿做改动：绑着的就是输入框，收起了的在 drafts 里（改完人没动过、已有晚于回执的读的就删掉）。
function renameDraft(key, change) {
  if (rename?.key === key) {
    const d = { ...rename, value: renameInput.value };
    change(d);
    renameInput.value = d.value;
    Object.assign(rename, { base: d.base, rev: d.rev, synced: d.synced, rejected: d.rejected, held: d.held, heldBy: d.heldBy });
    return;
  }
  const d = drafts.get(`rename|${key}`);
  if (!d) return;
  change(d);
  if (d.rev === d.synced && freshOf(d.heldBy) > d.held) drafts.delete(`rename|${key}`);
}
// 每次重画前：展开的群换了（含换身份、收起）就把旧群人动过的稿暂存起来、换上新群的；人没动过的跟着最新群名走。
function bindRename() {
  const info = ui.open ? ui.data?.groups.find(one => one.group === ui.open && one.active) : null;
  const key = info ? `${scope()}|${info.group}` : null;
  if (rename?.key !== key) {
    pressing = null;
    if (rename && (rename.rev !== rename.synced || freshOf(rename.heldBy) <= rename.held)) drafts.set(`rename|${rename.key}`, { value: renameInput.value, base: rename.base, rev: rename.rev, synced: rename.synced, rejected: rename.rejected, held: rename.held, heldBy: rename.heldBy });
    const saved = key ? drafts.get(`rename|${key}`) : null;
    drafts.delete(`rename|${key}`);
    rename = info ? { key, who: scope(), group: info.group, base: saved?.base ?? info.title, rev: saved?.rev ?? 0, synced: saved?.synced ?? 0, rejected: saved?.rejected ?? null, held: saved?.held ?? 0, heldBy: saved?.heldBy } : null;
    renameInput.value = saved?.value ?? info?.title ?? '';
  }
  syncRename(info);
}
// 单行框赋值时会去掉 CR/LF。只用框里能显示的初值判断改动，保留快照里的原名。
const singleLineTitle = title => title.replace(/[\r\n]/g, '');
const renameDirty = () => rename && rename.rev !== rename.synced && renameInput.value !== singleLineTitle(rename.base);
function syncRename(info) {
  const slot = rename && slotOf(rename.who, 'rename', rename.group);
  const waiting = !!rename && (ui.writing === slot || pending.has(slot));
  rename && (rename.caught = freshOf(rename.heldBy) > rename.held);
  if (info && !waiting && rename.caught) {
    // 手动改回原名的稿仍可显式保存；只差首尾空白的输入随新群名更新。
    if (info.title !== rename.base && rename.rev !== rename.synced && rename.rev !== rename.rejected) {
      const original = singleLineTitle(rename.base);
      if (renameInput.value === original) rename.rejected = rename.rev;
      else if (renameInput.value.trim() === original.trim()) rename.synced = rename.rev;
    }
    rename.base = info.title;
    if (rename.rev === rename.synced) renameInput.value = rename.base;
  }
  renameNo.hidden = renameOk.hidden = !renameDirty();
  // 只撤本行的必填提示，不重画打断组字，也不按文案误清服务端拒绝。
  if (ui.notes.get(slot) === requiredTitle && renameInput.value.trim()) {
    ui.notes.delete(slot);
    rename.note.hidden = true;
    rename.note.removeAttribute('role');
    rename.note.textContent = '';
  }
  flag(renameNo, 'disabled', waiting);
  flag(renameOk, 'disabled', !rename || !ui.data?.certActive || locked('rename', rename.group));
}
async function saveTitle(how) {
  pressing = null;
  const r = rename;
  if (!renameDirty() || r.who !== scope()) return;
  const slot = slotOf(r.who, 'rename', r.group), info = ui.data?.groups.find(one => one.group === r.group), title = renameInput.value.trim(), rev = r.rev;
  if (ui.busy || pending.has(slot) || !info?.active || !ui.data.certActive) return;
  if (how === 'blur' && rev === r.rejected) return;
  if (!title) { ui.notes.set(slot, requiredTitle); return draw(); }
  ui.notes.delete(slot);
  if (title === singleLineTitle(r.base).trim()) { renameInput.value = r.base; r.synced = r.rev; return draw(); }
  // 成功只把基线推进到新群名；人在途中又改过（哪怕改回旧名）就留着那份新稿，没改过才把输入框换成规范后的新名。
  await write('rename', r.group, 'groupRename', { group: r.group, title }, { to: info.holders, ok: '群名已更新', done: (result, seen, machines) => renameDraft(r.key, d => {
    if (result === 'ok') {
      Object.assign(d, { base: title, held: generation, heldBy: machines });
      if (d.rev === rev) Object.assign(d, { value: title, synced: d.rev });
    // 被拒只护住提交的那一版；结束等待护住此刻的稿（未决期间又改过的也算），之后失焦不交，要人显式保存。
    // 结束等待时基线换成核对用的那次读里实际的群名（缺群不猜），稿不动：A→B 实际已生效时改回的 A 仍是脏稿，可显式保存。
    } else if (result === 'closed') Object.assign(d, { rejected: d.rev }, seen === undefined ? {} : { base: seen });
    else if (d.rev === rev) d.rejected = d.rev;
  }) });
}
function cancelTitle() {
  pressing = null;
  const r = rename;
  if (!r) return;
  const slot = slotOf(r.who, 'rename', r.group);
  if (ui.writing === slot || pending.has(slot)) return;
  renameInput.value = r.base;
  Object.assign(r, { synced: r.rev, rejected: null });
  ui.notes.delete(slot);
  // 从 ×/✓ 上取消时它们随即隐藏：焦点放回输入框，不让隐藏引起的离场被当成失焦。
  if (document.activeElement === renameNo || document.activeElement === renameOk) renameInput.focus();
  draw();
}
const leaveEdit = event => {
  if (drawing || pressing || editing.includes(event.relatedTarget) || editing.includes(document.activeElement)) return;
  saveTitle('blur');
};
for (const node of editing) {
  node.addEventListener('blur', leaveEdit);
  // 回车只在输入框里拦（按钮上的回车 / 空格留给原生激活）；Esc 在输入框和 ×/✓ 上都是取消。
  node.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && node === renameInput) { event.preventDefault(); saveTitle('enter'); }
    if (event.key === 'Escape') { event.preventDefault(); cancelTitle(); }
  });
}
for (const node of [renameNo, renameOk]) {
  node.addEventListener('mousedown', event => event.preventDefault());
  node.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'mouse') pressing = { node, id: event.pointerId };
  });
  const release = event => {
    if (pressing?.node !== node || pressing.id !== event.pointerId) return false;
    pressing = null;
    return true;
  };
  node.addEventListener('pointerup', release);
  // × 的手势中断时保留草稿，只有 ✓ 中断时才补交按住期间的失焦。
  node.addEventListener('pointercancel', event => {
    if (release(event) && node === renameOk && !editing.includes(document.activeElement)) saveTitle('blur');
  });
}
renameNo.addEventListener('click', cancelTitle);
renameOk.addEventListener('click', () => saveTitle('ok'));
renameInput.addEventListener('input', () => { pressing = null; if (rename) rename.rev = ++stamp; syncRename(); });
renameInput.addEventListener('focus', () => { if (!drawing) pressing = null; });

const names = (list, fallback) => list.map(one => one.name || shortAuthor(one.author) || fallback).join('、');
const friendOf = one => one.name || shortAuthor(one.author);
const inviteTarget = one => `邀请对象：${friendOf(one)}（${shortAuthor(one.author)}）`;
const when = ms => (Number.isFinite(ms) ? new Date(ms).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const button = (label, onclick, { kind = '', disabled = false, aria } = {}) =>
  h('button', { class: `btn small ${kind}`.trim(), type: 'button', disabled, 'aria-label': aria, onclick }, label);
const OPS = { respond: '处理群邀请', create: '新建群聊', rename: '改群名', invite: '邀请入群', block: '按公钥拉黑', leave: '退群' };
// 这一项在原处的说明：未决时是待确认、现状与「结束等待」（有发去的那台、同身份的新现状才可点），否则是上次的结果或错误。
function noteOf(op, row, chosen) {
  const slot = slotOf(scope(), op, row), job = pending.get(slot), note = ui.notes.get(slot);
  if (job?.confirmedAt !== undefined) {
    return h('p', { class: 'hint', role: 'status' }, ui.notice?.invite === row ? '' : `${job.ok}。`, '邀请列表尚未更新，请刷新。');
  }
  if (op === 'respond' && !job?.observed && (job || ui.writing === slot)) {
    return h('p', { class: 'warn', role: 'status' }, job ? `${job.note} 请刷新核对。` : '正在处理邀请，结果待确认。');
  }
  if (job) {
    return h('div', { class: 'warn stack', role: 'status' }, h('span', {}, job.note),
      job.target ? h('span', {}, inviteTarget(job.target)) : null,
      job.observed ? [h('span', {}, `现状：${job.observed}`), h('span', {}, op === 'respond' ? '结束等待不会撤销原命令，原操作仍可能生效。再次提交可能重复处理。' : WAITING)] : h('span', {}, '等读到新的列表后可看现状；读不到时请点「刷新」。'),
      h('div', { class: 'line' }, button('结束等待', event => {
        if (event.currentTarget.isConnected) closeWait(job);
      }, { kind: 'quiet', aria: `结束等待：${op === 'block' ? `${job.unblock ? '解除拉黑' : OPS.block} ${shortAuthor(row)}` : OPS[op]}`, disabled: !job.observed })));
  }
  // 结案时行上可能已经换了邀请，不能等下一次读取才清理。
  if (note?.invite && note.invite.admitHash !== chosen.admitHash) {
    ui.notes.delete(slot);
    return null;
  }
  // 原对象已不可选时仍提示上次结果，改选其他直连好友后隐藏，选回时恢复。
  if (note?.target && chosen && friendKey(note.target) !== friendKey(chosen)) return null;
  return note ? h('p', { class: note.kind, role: note.kind === 'error' ? 'alert' : 'status' }, note.text) : null;
}

// ---- 各节 ----
function status(data) {
  const invite = ui.notice?.invite;
  let text = ui.notice?.inviteGroup && ui.notice.inviteGroup !== ui.open ? null : ui.notice?.text;
  if (invite && !text) text = data.groups.some(one => one.group === invite && one.active) ? '当前已加入群聊' : '该群当前暂无待处理邀请';
  return h('section', { class: 'stack' },
    h('div', { class: 'line' },
      h('button', { class: 'btn small quiet', type: 'button', disabled: ui.busy, onclick: () => { seen = ''; load(); } }, '刷新'),
      data ? h('span', { class: `badge ${data.certActive ? 'ok' : 'off'}` }, data.certActive ? '个人证书有效' : '个人证书未生效') : null,
      data && !data.provideSessions ? h('span', { class: 'badge' }, '未投影成会话') : null),
    data?.root === null ? h('p', { class: 'warn' }, NO_IDENTITY) : data && !data.certActive ? h('p', { class: 'warn' }, NO_CERT) : null,
    data?.away ? h('p', { class: 'hint' }, `有 ${data.away} 台电脑没连上，那边的好友和待办暂时看不到。`) : null,
    data?.outdated ? h('p', { class: 'warn' }, `有 ${data.outdated} 台电脑上的「好友对话」要升级到 0.12.0 或更新，升级后才会一起显示。`) : null,
    ui.error ? h('p', { class: 'error' }, ui.error) : null,
    text ? h('p', { class: ui.notice.kind === 'ok' ? 'hint' : 'error' }, text) : null);
}

function invites(data) {
  if (!data.pendingInvites.length) return null;
  // 同意只要一台签，拒绝要让收着它的每台都记下。
  const respond = (invite, type, ok, where) => event => {
    if (event.currentTarget.isConnected) write('respond', invite.group, type, { group: invite.group, admitHash: invite.admitHash }, { ...where, ok, invite });
  };
  return h('section', {},
    h('h2', { class: 'sec' }, '待处理的群邀请', h('span', { class: 'count' }, String(data.pendingInvites.length))),
    h('ul', { class: 'cards' }, data.pendingInvites.map(one => h('li', { class: 'card' },
      h('div', { class: 'name' }, one.title),
      h('div', { class: 'hint' }, `邀请人：${one.inviter.name || shortAuthor(one.inviter.author)}`),
      h('p', { class: 'hint' }, HISTORY_HINT),
      h('div', { class: 'line' },
        button('同意加入（签 join）', respond(one, 'groupAcceptInvite', '已加入群聊', { to: one.at.filter(id => data.certified.includes(id)) }), { disabled: locked('respond', one.group) || !one.at.some(id => data.certified.includes(id)) }),
        button('拒绝', respond(one, 'groupDeclineInvite', '已拒绝邀请', { all: one.at }), { kind: 'quiet', disabled: locked('respond', one.group) })),
      noteOf('respond', one.group, one)))));
}

const LINK = { ready: '直连可达', pending: '查名片中', no_card: '待同步名片', none: '非直连' };
const FRIEND = { friend: '已互为好友', no_inbox_key: '等待对方同步收件密钥', outgoing: '已发送申请，等待对方同意', connecting: '正在建立直连…',
  invited: '已同意，等待对方连接', incoming: '对方申请加你', expired: '申请已过期', conflict: '直连通道冲突，没有建立好友' };
const SENT = { already_friend: '你们已经是好友', incoming_pending: '对方已先申请加你，请在「收到的好友申请」里同意', outgoing: '已有一条申请在等待对方同意' };
function sendRequest(info, member) {
  // 先找拿到了对方收件公钥的那台。
  const to = [member.friend.at, ...info.holders].filter((id, index, list) => info.holders.includes(id) && list.indexOf(id) === index);
  return act(() => askFirst('friend-request-send', { group: info.group, targetAuthor: member.author }, to), value => SENT[value.result.status] ?? '好友申请已发出，等待对方同意');
}
function friendLine(data, info, member) {
  const state = member.friend;
  if (!info.active || member.self || member.blocked || !state) return null;
  const off = ui.busy || !data.certActive;
  return h('div', { class: 'line friend' },
    FRIEND[state.status] ? h('span', { class: `badge${state.status === 'friend' ? ' ok' : state.status === 'conflict' ? ' off' : ''}` }, FRIEND[state.status]) : null,
    state.status === 'none' ? button('加好友', () => sendRequest(info, member), { disabled: off }) : null,
    state.status === 'expired' || state.status === 'conflict' ? button('重新发起', () => sendRequest(info, member), { disabled: off }) : null,
    state.status === 'incoming' ? button('同意加好友', () => approveFriend(state.group ?? info.group, state), { disabled: off }) : null,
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
        member.self || member.blocked ? null : button('拉黑', () => block(member.author), { kind: 'danger', disabled: locked('block', member.author) })),
      h('div', { class: 'hint mono' }, shortAuthor(member.author)),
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
        button('同意加好友', () => approveFriend(info.group, one), { disabled: ui.busy || !data.certActive }),
        button('忽略', () => act(() => ask('friend-request-dismiss', { group: info.group, requestId: one.requestId }, one.at),
          value => (value.result?.dismissed === false ? '这条好友申请已在别处处理，已刷新为最新状态' : '已忽略该好友申请')), { kind: 'quiet', disabled: ui.busy }))))));
}

const friendKey = one => one.author;
const issuedKey = (slot, one) => `${slot}|${one.author}`;
// 签发邀请的机器：联系得上对方、又有这个群的；都没有是还没同步过去。
const signersOf = (info, one) => one.via.filter(id => info.holders.includes(id));
const invitable = (data, info) => { const taken = new Set(info.members.map(member => member.author)); return data.friends.filter(one => !taken.has(one.author)); };
// 没选过时默认首项；选过（含点邀请时用的默认项）的人眼下不可选就是没选，要人重新选，不落回首项。
const chosenOf = (at, options) => (ui.choice.has(at) ? options.find(one => friendKey(one) === friendKey(ui.choice.get(at))) : options[0]);
function inviting(data, info) {
  const who = scope(), at = `${who}|${info.group}`, slot = slotOf(who, 'invite', info.group), off = locked('invite', info.group);
  const alreadyIssued = one => issued.has(issuedKey(slot, one));
  // 在途或未决时只显示提交时的对象，不随名单重排、对方入群而换人。
  const sent = pending.get(slot)?.target ?? (ui.writing === slot ? ui.choice.get(at) : null);
  const options = sent ? [sent] : invitable(data, info);
  const chosen = sent ?? chosenOf(at, options);
  const note = noteOf('invite', info.group, chosen ?? ui.choice.get(at));
  if (!options.length) return [h('p', { class: 'hint' }, data.away ? '现在没有可邀请的好友：有电脑没连上，那边的好友暂时列不出来。' : '没有可邀请的好友。'), note];
  const reason = !chosen || sent ? null : chosen.outdated ? OUTDATED : signersOf(info, chosen).length ? null : data.certActive ? SYNCING : null;
  // 回调先核对：仍是画它时那个身份，群仍在籍、这一行没锁，返回这一刻的可邀请好友；失效（旧行）就不改选择、不写。
  const live = () => {
    const now = scope() === who && !locked('invite', info.group) && ui.data.groups.find(one => one.group === info.group && one.active);
    return now ? invitable(ui.data, now) : null;
  };
  const controls = h('div', { class: 'line' },
    h('select', { 'aria-label': '邀请的好友', disabled: off, onchange: e => {
      if (!e.currentTarget.isConnected) return;
      const one = live()?.find(one => friendKey(one) === e.target.value);
      if (!one) return;
      const focused = document.activeElement === e.currentTarget;
      ui.choice.set(at, one);
      draw();
      // 只展开一个群，改选前有焦点才交还给该群的新下拉框。
      if (focused && scope() === who && ui.open === info.group) document.querySelector('[aria-label="邀请的好友"]')?.focus();
    } },
      chosen ? null : h('option', { value: '', disabled: true, selected: true }, '请重新选择要邀请的好友'),
      options.map(one => h('option', { value: friendKey(one), selected: one === chosen }, friendOf(one)))),
    // 取消回到默认选择；选过的人已不可选（要人重选）时只清提示，重选要求留着。
    button('取消', () => {
      const now = live();
      if (!now) return;
      if (chosenOf(at, now)) ui.choice.delete(at);
      ui.notes.delete(slot);
      draw();
    }, { kind: 'quiet', aria: '取消邀请', disabled: off }),
    // 点按钮时按这一刻的快照与选择找人，不用画页面时的。
    button('邀请入群', () => {
      const now = live(), one = now && chosenOf(at, now);
      if (!one || alreadyIssued(one)) return;
      const to = signersOf(ui.data.groups.find(each => each.group === info.group), one);
      if (!to.length) return;
      ui.choice.set(at, one);
      write('invite', info.group, 'groupInvite', { group: info.group, author: one.author },
        { to, ok: `${inviteTarget(one)}。邀请已签发，正在投递给对方；对方暂时不可达时会自动补投`, target: one });
    }, { disabled: off || !data.certActive || !chosen || alreadyIssued(chosen) || !!reason }));
  return [controls, reason ? h('p', { class: 'hint' }, reason) : null, note];
}

function leave({ group, holders }) {
  const key = `${scope()}|${group}`;
  write('leave', group, 'groupLeave', { group }, { to: holders, ok: '已退出群聊', done: result => { if (result === 'ok' && ui.leaving === key) ui.leaving = null; } });
}
function detail(data, info) {
  const editable = info.active && data.certActive, off = locked('leave', info.group), here = `${scope()}|${info.group}`;
  if (info.active) rename.note = noteOf('rename', info.group);
  return h('div', { class: 'stack' },
    info.active ? null : h('p', { class: 'hint' }, '你已不在这个群里，只能查看历史消息。'),
    info.active ? [h('div', { class: 'line' }, renameInput, renameNo, renameOk), rename.note] : null,
    h('h3', { class: 'sec' }, '成员', h('span', { class: 'count' }, String(info.members.length))),
    members(data, info),
    info.active ? [h('h3', { class: 'sec' }, '邀请好友入群'), ...inviting(data, info)] : null,
    ui.leaving === here
      ? h('div', { class: 'confirm' }, h('span', {}, LEAVE_HINT),
        h('div', { class: 'line' },
          button('取消', event => {
            if (!event.currentTarget.isConnected) return;
            const slot = slotOf(scope(), 'leave', info.group);
            if (ui.notes.get(slot)?.rejected) ui.notes.delete(slot);
            ui.leaving = null;
            draw();
          }, { kind: 'quiet', aria: '取消退群', disabled: ui.busy }),
          button('确认退群', event => { if (event.currentTarget.isConnected) leave(ui.data.groups.find(one => one.group === info.group) ?? info); }, { kind: 'danger', disabled: off || !editable })))
      : info.active ? button('退出群聊', () => { ui.leaving = here; draw(); }, { kind: 'danger', disabled: off || !data.certActive }) : null,
    noteOf('leave', info.group));
}

function complain(text) { ui.notice = { kind: 'error', text }; draw(); }
// 新建、按公钥拉黑的就地错误；取消清掉这一项的输入与错误（待核对时不清）。
const problem = (op, text) => { ui.notes.set(slotOf(scope(), op), { kind: 'error', text }); draw(); };
const clearDraft = (op, input) => { Object.assign(input, { value: '', rev: ++stamp }); ui.notes.delete(slotOf(scope(), op)); draw(); };
function create() {
  const title = createInput.value.trim(), who = scope(), rev = createInput.rev;
  if (!title) return problem('create', '请输入群名');
  write('create', '', 'groupCreate', { title }, { to: ui.data.certified, ok: '群聊已创建', done: result => { if (result === 'ok') clearIf('create', who, rev); } });
}
// 拉黑按电脑生效：发给连得上的每一台，没连上的说清楚。
function block(author, done) {
  const { all, away } = ui.data;
  write('block', author, 'groupBlock', { author }, { all, ok: away ? `已拉黑；有 ${away} 台电脑没连上，尚未生效，连上后请在拉黑名单里点「补上」` : '已拉黑', done });
}
function blockKey() {
  const author = blockInput.value.trim(), who = scope(), rev = blockInput.rev;
  if (!isAuthor(author)) return problem('block', '公钥须形如 ed25519:… 加 64 位十六进制');
  ui.notes.delete(slotOf(who, 'block'));
  block(author, result => { if (result === 'ok') clearIf('block', who, rev); });
}
function groups(data) {
  return h('section', {},
    h('h2', { class: 'sec' }, '我的群聊', h('span', { class: 'count' }, String(data.groups.length))),
    h('div', { class: 'line' }, createInput,
      button('取消', () => clearDraft('create', createInput), { kind: 'quiet', aria: '取消新建群聊', disabled: locked('create') }),
      button('新建群聊', create, { disabled: locked('create') || !data.certActive })),
    noteOf('create'),
    elsewhere(data),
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

// 未决项的原处已不在（群从列表消失、已不在籍、卡片收起）时，在「我的群聊」下集中显示，复用同一份未决渲染；
// 只列当前个人身份的，原处能显示的不在这里重复。拉黑的另在拉黑名单下按目标列（blockNotes）。
function elsewhere(data) {
  const inline = job => {
    const info = data.groups.find(one => one.group === job.row);
    return !job.row || job.op === 'block' || job.op === 'respond' || (ui.open === job.row && !!info && (job.op === 'leave' || info.active));
  };
  const jobs = [...pending.values()].filter(job => job.who === scope() && !inline(job));
  return jobs.length ? h('ul', { class: 'cards' }, jobs.map(job => h('li', { class: 'card' },
    h('div', { class: 'name' }, `${OPS[job.op]}${job.title ? `「${job.title}」` : ''}`), noteOf(job.op, job.row)))) : null;
}

// 拉黑（不论从表单还是成员行发起）的结果、未决与核对：按目标公钥在拉黑名单下各列一项，群收起或消失也照样在。
function blockNotes(data) {
  const head = `${scope()}|block|`, targets = new Set();
  for (const job of pending.values()) if (job.who === scope() && job.op === 'block') targets.add(job.row);
  for (const slot of ui.notes.keys()) if (slot.startsWith(head) && slot.length > head.length) targets.add(slot.slice(head.length));
  if (!targets.size) return null;
  const named = [...data.groups.flatMap(info => info.members), ...data.blocked, ...data.friends];
  return h('ul', { class: 'cards' }, [...targets].map(author => {
    const slot = slotOf(scope(), 'block', author), action = pending.get(slot)?.unblock || ui.notes.get(slot)?.unblock ? '解除拉黑' : '拉黑';
    const name = named.find(one => one.author === author && one.name)?.name;
    return h('li', { class: 'card' }, h('div', { class: 'name' }, name ? `${action}「${name}」` : action), h('div', { class: 'hint mono' }, author), noteOf('block', author));
  }));
}
// 每笔拉黑从未决到成功沿用同一标记，在合起来的名单里见过入列再消失才算移除，避免投影滞后误清新结果。
// 明确解除则立即作废各身份的旧成功。未决只抑制晚到的成功提示，仍等原回执结案。
function reconcileBlocks({ blocked, removed }) {
  function expired(block) {
    if (!block) return false;
    if (removed) return block.author === removed;
    if (!blocked.some(one => one.author === block.author)) return block.listed;
    block.listed = true;
    return false;
  }
  for (const [slot, note] of ui.notes) if (expired(note.block)) ui.notes.delete(slot);
  for (const job of pending.values()) if (expired(job.block)) job.block.undone = true;
}
function unblock({ author, at }) {
  write('block', author, 'groupUnblock', { author }, { all: at, ok: '已解除拉黑',
    done: result => { if (result === 'ok') reconcileBlocks({ removed: author }); } });
}
function blocklist(data) {
  const off = locked('block', blockInput.value.trim());
  blockNo = button('取消', () => { ui.notes.delete(slotOf(scope(), 'block', blockInput.value.trim())); clearDraft('block', blockInput); }, { kind: 'quiet', aria: '取消按公钥拉黑', disabled: off });
  blockOk = button('按公钥拉黑', blockKey, { disabled: off });
  return h('section', {},
    h('h2', { class: 'sec' }, '拉黑名单', h('span', { class: 'count' }, String(data.blocked.length))),
    h('p', { class: 'hint' }, BLOCK_HINT),
    h('div', { class: 'line' }, blockInput, blockNo, blockOk),
    noteOf('block'),
    blockNotes(data),
    data.blocked.length
      ? h('ul', { class: 'cards' }, data.blocked.map(one => h('li', { class: 'card' },
        h('div', { class: 'line' }, h('span', { class: 'name' }, one.name || shortAuthor(one.author)), h('span', { class: 'spacer' }),
          one.missing ? h('span', { class: 'badge off' }, `${one.missing} 台电脑未生效`) : null,
          one.missing ? button('补上', () => block(one.author), { disabled: locked('block', one.author) }) : null,
          button('解除拉黑', () => unblock(one), { kind: 'quiet', disabled: locked('block', one.author) })),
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
// 打开页面的那台迟迟没有回音，先显示别台的。
setTimeout(() => { if (!ready) { ready = true; if (snaps.size) refresh(null); } }, HOME_WAIT);
// 自动轮询跳过还没回来的那几台：不然慢响应每次都被新一轮作废，页面永远不更新。
setInterval(() => { const idle = order.filter(id => !reading.get(id)); if (!ui.busy && idle.length) load(idle); }, POLL_MS);
