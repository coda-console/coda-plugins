// 模型路由管理页：目录聚合视图，只靠一个不带 machine 的 `coda.watch` 读各节点的 model-router/policy@1 记录（spec 是它已应用的完整策略快照，status 是同步摘要），
// 第一次 watch 给完才画第一屏。`status` / `models` / `save` 调「锚点」那个节点的记录：优先本机，其次已应用版本最高者；调用失败（离线、超时）自动换下一个候选并提示。
// 编辑在本地草稿里做，保存时以加载时的版本作 base，被别处更新过就回 conflict、让人重新加载，从不静默覆盖；校验直接用 lib/policy.mjs。
// 底栏左「放弃修改」（恢复到当前基线）、右「保存策略」。保存结果不明时锁住保存，另给只读的「核对保存结果」：只查原节点的 status 与记录，不重发、不改 base，
// 也不把匹配的快照当成功回执（节点写盘失败时内存与记录照样是新版本），只陈述看到的事实。
// 诊断（冷却、最近的路由记录）是锚点那台机器的本地信息。外来文字（机器名、型号名、叶子名）只经 textContent / 文本节点渲染，从不拼进 innerHTML。
// 页面分两个页签：「路由组」（上面这些）与「来源」（view/sources.mjs，全空间 Sources 总览与对持有机的管理、锚点收到的好友分享）；成员下拉同时列同协议的 Sources、物理叶子与好友分享。
import { APIS, POLICY, compare, validateSnapshot, validateVersion } from '../lib/policy.mjs';
import { API_LABELS, blankGroup, blankMember, blankTier, duplicateName, move, toDraft, toGroups } from './draft.mjs';
import { act, empty, fill, h, message, tag } from './dom.mjs';
import { sameJson } from './json.mjs';
import { editorName, highest, nodesOf, rank } from './nodes.mjs';
import { createSources } from './sources.mjs';

const coda = window.coda;
const root = document.getElementById('root');
const TIMEOUTS = { status: 8_000, models: 30_000, save: 30_000 };
// 节点自己的回答（不是连不上）：不换锚点，原样给人看。
const ANSWERED = new Set(['conflict', 'invalid_input', 'not_found', 'forbidden', 'write_failed', 'upstream_failed']);
const COST_LABELS = { free: '免费', paid: '付费' };
const CHIPS = 30;
const LEAF_PREVIEW = 20;
const PLACEHOLDER_VERSION = { generation: 1, editor: 'page' };

const pad = n => String(n).padStart(2, '0');
const stamp = at => { const d = new Date(at); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const clock = at => stamp(at).slice(6);
const span = ms => { const s = Math.max(1, Math.ceil(ms / 1000)); return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`; };
const versionText = version => `第 ${version.generation} 版`;
const shortId = id => String(id).slice(0, 8);

// ——— 状态 ———
const records = new Map();                 // 记录 ID → 目录条目
let ready = false, loadError = null;
let anchor = null, status = null, connecting = null, notice = null, lastFailure = null, unreachable = false;   // 锚点（节点 ID）、它的 status 回答、正在连的、换锚点的提示、还没交代的失败
const failed = new Set();                  // 这一轮没回应的节点 ID；它又写了记录（活着）就移出
const dropped = new Map();                 // 记录 ID → 最近一次 DELETED 的序号（drops）；同 ID 恢复也不抹掉，核对和重载靠它认出在途期间被删过的节点
let drops = 0;
let draft = [], base = null, loaded = false, dirty = false, saving = false, saveNote = null, revision = 0;   // 草稿、加载时的版本、保存后的提示 { kind, text, reload? }、草稿改过几次
let saved = {}, pending = null;            // 当前基线的 groups（「放弃修改」恢复到它）；结果不明的那次保存 { node, groups, base, revision, checking, reloadable, applied, floor（版本下限，从 base 起）, candidate（待复核的提交基线或回退版本） }
const modelLists = new Map();              // 叶子 ID → { state: 'loading' | 'ok' | 'error', ids, error }

const nodes = () => nodesOf([...records.values()]);
function currentNode(target, sentAt, list) {
  if (dropped.get(target.id) > sentAt) return;
  return list.find(node => node.id === target.id && node.owner === target.owner);
}
const anchorNode = () => nodes().find(node => node.id === anchor);
const ref = node => ({ kind: POLICY, id: node.id });
const leaves = () => status?.leaves ?? [];
const sources = () => status?.sources ?? [];
const leafTitle = id => leaves().find(leaf => leaf.id === id)?.title ?? sources().find(source => source.recordId === id)?.name ?? shortId(id);

// ——— 读记录 ———
let queued = false;
const redraw = () => {
  if (!ready || queued) return;
  queued = true;
  (globalThis.requestAnimationFrame ?? queueMicrotask)(() => { queued = false; drawTop(); if (pending) drawFoot(); });
};
function onChange({ type, entry }) {
  if (type === 'DELETED') { records.delete(entry.id); dropped.set(entry.id, ++drops); } else { records.set(entry.id, entry); failed.delete(entry.id); }
  if (!ready) return;
  // 同版保稿只对刚核对过的原记录有效，目录先推进再退回也要重新核对。
  if (pending?.candidate?.atBase && entry.id === pending.node.id) {
    const node = nodesOf([entry])[0];
    if (type === 'DELETED' || node?.owner !== pending.node.owner || compare(node.version, pending.base) !== 0) pending.candidate = null;
  }
  // 只记这次核对目标在查询期间推送的最高版本，旧记录重画不能抹掉它。目录不抬高实读下限。
  const watch = pending?.directory;
  if (watch && entry.id === watch.target.id) {
    const version = currentNode(watch.target, watch.sentAt, nodesOf([entry]))?.version;
    if (compare(version, watch.highest) > 0) watch.highest = version;
  }
  redraw();
  sourcesTab.sync();
  if (!anchor || !anchorNode()) connect().then(drawAll);
  else if (!loaded && !dirty && status) { loadDraft(); drawEditor(); }
}

// ——— 锚点 ———
// 取一台能回答 status 的节点作锚点：当前的优先，其次按 rank 排的、这一轮没失败的候选；中途失败了换下一个并留提示。
// 成功时回答这份 status 与实际请求的节点（ID、名字）及发出时的删除标记 drops（每次实际发请求时记），复用这次请求的都拿到同一份；连不上回答 null。
// 查询已过期（见下）就不采纳，按最新目录接着选点、用新的读取确认；这一轮有过过期查询，回答带 stale（最后连不上只返回已有的过期回包），
// 显式重载据此不载入、提示重试，这轮换锚点也不自动换已载入过的草稿。
function connect({ autoLoad = true } = {}) {
  // 常规连接仍可接着选锚点。显式重载不复用已作废的读取，换新后只让新连接更新状态。
  if (connecting && (autoLoad || connecting.reloadable)) return connecting.promise;
  const current = connecting = { reloadable: true };
  current.promise = (async () => {
    const round = reloads;   // 这轮连接开始后又有保存、核对或重新加载开始，换锚点时不自动换草稿（从未载入过的除外），载入留给仍有效的重新加载
    let stale = false, staleReply = null;
    for (;;) {
      const list = rank(nodes()), next = list.find(node => node.id === anchor) ?? list.find(node => !failed.has(node.id));
      if (!next) {
        anchor = null; unreachable = list.length > 0;
        if (lastFailure) notice = `${lastFailure} 没有回应，也没有别的节点可换`;
        lastFailure = null;
        return staleReply;
      }
      const sentAt = drops;
      try {
        const result = await coda.query(ref(next), 'status', {}, { timeout: TIMEOUTS.status });
        if (connecting !== current) return null;
        // 请求发出后这个节点从目录里删过（哪怕又以同 ID 回来）或已不在目录里、持有机变了：回包不算连上，不设锚点、status，不载入，接着选点（同 ID 回来的会被新请求重查）。
        if (!currentNode(next, sentAt, nodes())) {
          if (anchor === next.id) anchor = null;
          stale = true;
          staleReply = { node: next.id, name: next.name, sentAt, status: result, stale };
          continue;
        }
        const changed = anchor !== next.id;
        anchor = next.id; status = result; unreachable = false;
        if (pending && next.id !== pending.node.id) noteAnchorVersion(result.version);
        else if (pending && next.owner === pending.node.owner && (result.version === null || !validateVersion(result.version))) {
          // 下限只升不降。核对期间另记原节点实读的版本，null 是空策略，undefined 才是没有读到。
          if (compare(result.version, pending.floor) > 0) pending.floor = result.version;
          if (pending.candidate?.atBase && compare(result.version, pending.base) !== 0) pending.candidate = null;
          // 一旦读到比基线更新的版本，保留最高的那次，后续回退不能让旧核对重新有效。
          if (pending.checking && (compare(pending.reconnected, pending.base) <= 0 || compare(result.version, pending.reconnected) > 0)) {
            pending.reconnected = result.version;
          }
        }
        if (lastFailure) notice = `${lastFailure} 没有回应，已换到 ${next.name}`;
        lastFailure = null;
        // 显式重载换锚点时，已有草稿只由 reload 校验通过后替换。
        if (changed && (!loaded || (autoLoad && !dirty && round === reloads && !stale))) loadDraft();
        return { node: next.id, name: next.name, sentAt, status: result, stale };
      } catch (error) {
        if (connecting !== current) return null;
        if (currentNode(next, sentAt, nodes())) {
          failed.add(next.id);
          lastFailure = `${next.name}（${message(error)}）`;
        } else {
          // 旧节点的失败不排除同 ID 恢复的节点，已作废的重载也不再发起查询。
          if (!current.reloadable) return null;
          stale = true;
        }
        if (anchor === next.id) anchor = null;
      }
    }
  })().finally(() => { if (connecting === current) connecting = null; });
  return current.promise;
}

// 调锚点的一个操作；连不上、超时就换下一个候选再来。save 只在确认什么也没写（effects 为 none）时才换，结果不明的原样抛给人。tried.node 是最后发往的节点。
// 候选用尽时抛 effects: 'none'：之前的候选都确认没写，或者根本没发出去。
async function viaAnchor(operation, input, { safe, tried = {} }) {
  for (;;) {
    if (!anchorNode() && !(await connect())) throw Object.assign(new Error('没有能连上的节点，这次没有写入任何节点'), { effects: 'none' });
    const node = anchorNode();
    if (!node) continue;
    tried.node = node;
    try { return await (safe ? coda.query : coda.call)(ref(node), operation, input, { timeout: TIMEOUTS[operation] }); } catch (error) {
      if (ANSWERED.has(error?.code)) throw error;
      failed.add(node.id);
      lastFailure = `${node.name}（${message(error)}）`;
      anchor = null;
      if (!safe && error?.effects !== 'none') throw error;
    }
  }
}

// 草稿取自「锚点已应用的那一版」：status 里的版本对应的快照在节点记录里（锚点自己的优先）；记录还没同步到页面就先不给编辑。
// 只有明确的 null 表示无策略。先选定同版记录再校验，不用其他节点的同版内容掩盖首选记录的错误。
function snapshotOf(version, candidates = [anchorNode(), ...nodes()]) {
  if (version === null) return { version, groups: {}, draft: [] };
  if (validateVersion(version)) return { problem: '策略版本无效' };
  const snapshot = candidates.find(node => node && compare(node.version, version) === 0)?.spec;
  if (!snapshot) return;
  try {
    if (validateSnapshot(snapshot)) return { problem: '策略快照无效' };
    return { version, groups: snapshot.groups, draft: toDraft(snapshot.groups) };
  } catch {
    return { problem: '策略快照无法转换为草稿' };
  }
}
function loadDraft(snapshot = snapshotOf(status.version)) {
  if (!snapshot || snapshot.problem) {
    if (loaded || snapshot) saveNote = { kind: 'error', text: `没有载入：${snapshot?.problem ?? '策略快照还没同步到本页'}，可以重试` };
    return;
  }
  draft = snapshot.draft; saved = snapshot.groups; base = snapshot.version;
  loaded = true; dirty = false; saveNote = null;
}

async function refresh(options) {
  notice = null;
  const ok = await connect(options);
  return ok;
}
// 结果待核对时只有核对出原节点已是更新的一版（pending.reloadable：被别处更新，或与提交一致但没确认写盘）才许放弃草稿重新加载。先拿到这次 status 对应的快照，再确认这期间没有别的重新加载、
// 没有开始保存或改动未决、草稿也没再改过，才一并换掉草稿、base 与未决；读不到、缺快照或有新修改都不动草稿与核对入口，提示可以重试。
// 这份 status 所请求的节点在它发出之后被删过（哪怕又以同一 ID 回来；发出时刻按 connect 实际发请求的那一刻算，复用更早发出的请求也一样），也不拿它载入；别的节点的删除不算。
// 校验与载入只用 connect 给这次请求的那一份（节点、名字、标记、status），不认全局的 anchor / status：并发的拉型号等失败会清掉或换掉它们。
// 锚点的版本比在原节点核对到的最高版本（pending.floor，按完整版本比）旧（还没同步到）也不载入，免得拿旧版顶掉草稿；核对到的是与提交一致的那一版（pending.applied）时另重申没确认写盘。
// 同代时写上编辑者，看得出同一版号谁新谁旧。
const fullText = (version, other = version) => `${versionText(version)}${version.generation === other?.generation ? `（编辑者 ${editorName(nodes(), version)}）` : ''}`;
let reloads = 0;
function invalidateReloads() {
  reloads++;
  if (connecting) connecting.reloadable = false;
}
async function reload() {
  if (saving || (pending && (!pending.reloadable || pending.checking))) return;
  const round = ++reloads, sent = revision, held = pending;
  const got = await refresh({ autoLoad: false }), version = got?.status.version;
  if (round !== reloads) return;
  const snapshot = got && snapshotOf(version);
  const problem = saving || pending !== held ? '这期间开始了保存或核对' : revision !== sent ? '这期间草稿又有新的修改' : !got ? '连不上节点'
    : got.stale ? '锚点在这期间从目录里消失了'
    : snapshot?.problem ? snapshot.problem
    : held?.floor && compare(version, held.floor) < 0 ? `锚点 ${got.name} 已应用的是${version ? fullText(version, held.floor) : '空策略'}，比核对到的 ${held.node.name} ${fullText(held.floor, version)}旧，等它同步后再重试`
    : !snapshot ? `锚点已应用的${versionText(version)}还没同步到本页` : null;
  const unconfirmed = held?.applied && pending === held ? `；${held.node.name} 的${versionText(held.applied)}仍尚未确认写入磁盘，节点重启可能退回旧策略` : '';
  if (problem) saveNote = { kind: 'error', text: `没有重新加载：${problem}，草稿留着，可以重试或再核对${unconfirmed}`, reload: saveNote?.reload };
  else { loadDraft(snapshot); pending = null; }
  drawAll();
}

// ——— 拉型号 ———
async function fetchModels(leafId) {
  modelLists.set(leafId, { state: 'loading' });
  drawLeaves(); drawEditor();
  try { modelLists.set(leafId, { state: 'ok', ids: (await viaAnchor('models', { leafId }, { safe: true })).ids }); } catch (error) { modelLists.set(leafId, { state: 'error', error: message(error) }); }
  drawAll();
}

// ——— 保存 ———
function problemOf() {
  const duplicate = duplicateName(draft);
  if (duplicate !== undefined) return `组名重复：${JSON.stringify(duplicate)}`;
  return validateSnapshot({ version: PLACEHOLDER_VERSION, groups: toGroups(draft) });
}
async function save() {
  if (saving || pending || !dirty) return;
  const problem = problemOf();
  if (problem) { saveNote = { kind: 'error', text: `不能保存：${problem}` }; drawFoot(); return; }
  saving = true; saveNote = null; invalidateReloads(); drawFoot();
  const sent = revision, groups = toGroups(draft), tried = {};
  try {
    const { version } = await viaAnchor('save', { groups, base }, { safe: false, tried });
    invalidateReloads();   // 成功、冲突或部分生效时，保存期间的刷新可能还在读旧版。
    base = version; saved = groups;
    // 保存途中又改过草稿：提交的是旧的那一版，新的修改还没保存。
    dirty = revision !== sent;
    saveNote = { kind: 'ok', text: `已保存，新版本是${versionText(version)}${dirty ? '；保存期间又有新的修改，还没保存' : ''}` };
  } catch (error) {
    if (error?.code === 'conflict') {
      invalidateReloads();
      saveNote = { kind: 'error', text: '策略已被别处更新，你的修改没有保存。请重新加载最新的策略再改', reload: true };
    } else if (ANSWERED.has(error?.code) || error?.effects === 'none') {
      if (error.effects === 'some') invalidateReloads();
      saveNote = { kind: 'error', text: `保存失败：${message(error)}` };
    } else {
      // 结果不明（超时、断开）：草稿留着、不重发，保存锁到核对出结果或手动结束等待；viaAnchor 已把这个锚点标为连不上，后面的读都换到下一个可达的节点。
      pending = { node: tried.node, groups, base, revision: sent, checking: false, reloadable: false, floor: base };
      saveNote = { kind: 'error', text: `保存结果未知：${message(error)}。可能已经保存，草稿留着、不会重发；点「核对保存结果」只读查询 ${tried.node.name} 的现状` };
      await connect();
    }
  } finally {
    saving = false;
  }
  drawAll();
}

// 只读核对结果不明的那次保存：只认原节点这次读到的确切版本。仍是当时的 base → 原请求可能还没执行，继续等待或由用户明确结束等待；这一版的快照（同一版本各节点的快照相同）还没同步到本页 → 稍后再核对；
// 这一版比 base 新、由原节点编辑、内容与提交的一致 → 只说明节点已应用、与提交一致：节点写 policy.json 失败时内存与记录照样是这一版，没有成功回执就确认不了已写盘，
// 所以不结案、不推进 base 与「放弃修改」的基线、不清草稿与未保存标记；否则（被取代或不是这次的）确认不了。两种都留着核对，可放弃修改并重新加载。
// 不从别的节点挑一份旧的匹配快照结案；核对失败可以再核对。这笔保存的版本下限 pending.floor 从提交时的 base 起算，每次读到的原节点版本都抬高它（只升不降，缺快照也算），之后的重新加载不载入比它旧的版本；
// 读到比下限旧的版本（低于提交基线，或核对到新版后退回原 base，如节点重启）是版本回退：结果仍未确认，什么都不结案、不解锁，目录里有那一版的快照也不当成别处更新。
const sameGroups = (a, b) => sameJson(toGroups(a), b);
// 其他锚点读到的新版只限制手动采用的基线，不改变原节点的核对结论或回退判断。
function noteAnchorVersion(version) {
  if (!validateVersion(version) && compare(version, pending.anchorFloor) > 0) pending.anchorFloor = version;
}
// 原节点已移除时，目录只展示待确认的锚点和版本。锚点落后时须确认采用旧基线，与新版快照能否重载无关。
function recovery(mine) {
  if (records.has(mine.node.id)) return mine.candidate;
  const node = anchorNode();
  if (!node || compare(node.version, mine.base) < 0) return;
  const behind = compare(node.version, mine.floor) < 0;
  if (!behind && mine.reloadable) return;
  return { node, version: node.version, behind, selectedAt: drops, status };
}
async function verify(keep) {
  const mine = pending;
  if (!mine || mine.checking) return;
  const target = keep?.node ?? mine.node, alternate = target.id !== mine.node.id;
  if (alternate) {
    const selected = currentNode(target, keep.selectedAt, nodes());
    if (!selected || compare(selected.version, keep.version) !== 0 || anchor !== target.id || status !== keep.status ||
      (compare(selected.version, mine.floor) < 0) !== keep.behind || records.has(mine.node.id) || dropped.get(mine.node.id) > keep.selectedAt) return;
  }
  if (keep && !alternate && keep !== mine.candidate) return;
  if (!keep && mine.candidate?.atBase) mine.candidate = null;
  invalidateReloads();
  mine.checking = true; mine.reconnected = undefined; drawFoot();
  const sentAt = drops, previous = status, previousAnchor = anchor;
  const trackUpdates = !keep || keep.atBase || keep.behind;
  const initial = trackUpdates ? currentNode(target, sentAt, nodes())?.version : null;
  if (trackUpdates) mine.directory = { target, sentAt, highest: initial };
  let result, problem;
  try {
    result = await coda.query(ref(target), 'status', {}, { timeout: TIMEOUTS.status });
    if (result.version !== null) problem = validateVersion(result.version);
  } catch (error) { problem = message(error); }
  if (pending !== mine) return;
  if (problem != null) {
    mine.checking = false; mine.directory = null;
    saveNote = { kind: 'error', text: `核对失败：${target.name}（${problem}），保存结果仍未知；草稿留着，可以再核对` };
    drawFoot();
    return;
  }
  // 只认请求发出后没被删过、持有机仍相同的记录。重连期间目录也可能变化，判断版本和取快照前再查一次。
  let list = nodes(), node = currentNode(target, sentAt, list), render = drawFoot;
  if (!keep && node) {
    failed.delete(target.id);
    if (!anchorNode()) {
      await refresh();
      if (pending !== mine) return;
      list = nodes();
      node = currentNode(target, sentAt, list);
      render = drawAll;
    }
  }
  const pushed = mine.directory?.highest;
  mine.checking = false; mine.directory = null;
  if (!node) {
    const reason = alternate ? '锚点已从目录消失或被替换' : '原节点已从目录消失或被替换';
    saveNote = { kind: 'error', text: `${keep ? '没有结束等待' : '核对回复已过时'}：${reason}，旧保存结果仍未确认；草稿留着，请重新核对` };
    render();
    return;
  }
  let { version } = result;
  // 目录推进能让回复过时，但有效原节点实读的完整版本仍约束重载，缺快照也算。
  if (!alternate && compare(version, mine.floor) > 0) mine.floor = version;
  if (trackUpdates && compare(version, mine.reconnected) < 0) {
    saveNote = { kind: 'error', text: `核对回复已过时：重连 ${target.name} 时已读到更新的${fullText(mine.reconnected, version)}，这次保存的结果仍未确认；草稿留着，可以再核对` };
    render();
    return;
  }
  if (trackUpdates && compare(pushed, initial) > 0 && compare(pushed, version) > 0) {
    saveNote = { kind: 'error', text: `核对回复已过时：核对期间目录显示 ${target.name} 已更新到${fullText(pushed, version)}，这次保存的结果仍未确认；草稿留着，请重新核对` };
    render();
    return;
  }
  // 核对回复仍为基线，重连却读到更旧的策略时，按实读的回退版本提示，不用先前回复结案。
  const atBase = compare(version, mine.base) === 0;
  if (!keep && atBase && mine.reconnected !== undefined && compare(version, mine.floor) >= 0) version = mine.reconnected;
  const label = version ? versionText(version) : '空策略';
  const lower = compare(version, mine.floor) < 0;
  // 只有原节点的回答能参与旧保存的核对。其他锚点只用于确认用户选择的新基线。
  if (keep && (alternate || compare(version, keep.version) === 0)) {
    const snapshot = snapshotOf(version, [node]);
    const changed = connecting || status !== previous || anchor !== previousAnchor;
    if (alternate && !changed) noteAnchorVersion(version);
    const reason = changed ? '锚点正在连接或状态已变化'
      : keep.atBase && (mine.candidate !== keep || lower) ? '原节点状态已变化，请重新核对'
      : alternate && (records.has(mine.node.id) || dropped.get(mine.node.id) > sentAt) ? '原节点已恢复，请重新核对'
      : alternate && compare(version, keep.version) !== 0 ? '锚点实际版本与选择的版本不符'
      : alternate && (compare(version, keep.behind ? mine.base : mine.floor) < 0 || compare(version, mine.anchorFloor) < 0) ? '锚点版本低于已知下限'
      : compare(node.version, version) !== 0 || !snapshot || snapshot.problem ? '节点的策略快照还没同步到本页或无效'
      : compare(highest(list), version) > 0 || (anchor && anchor !== node.id && compare(status.version, version) > 0) ? '其他节点已有更新的策略' : null;
    if (reason) saveNote = { kind: 'error', text: `没有结束等待：${reason}，旧保存结果仍未确认；草稿留着，可以重试` };
    else if (keep.atBase) {
      pending = null;
      saveNote = { kind: 'error', text: '已结束本页等待，原请求仍可能生效。草稿和原基线已保留，手动保存时仍会检查版本冲突。' };
    } else {
      // 新基线只用于下一次手动保存与放弃修改，保留草稿（包括核对期间的输入）和未保存标记。
      failed.delete(node.id);
      anchor = node.id; status = result; unreachable = false; notice = null;
      base = version; saved = snapshot.groups; pending = null;
      const warning = sameGroups(snapshot.draft, toGroups(draft)) ? '' : '，草稿与当前策略不同，保存会覆盖当前策略';
      saveNote = { kind: 'error', text: `已结束等待，旧保存结果仍未确认。当前以 ${node.name} 的${version ? fullText(version) : label}为基线，草稿已保留${warning}，请确认后再手动保存或放弃修改` };
      drawAll();
      return;
    }
    drawFoot();
    return;
  }
  mine.candidate = lower && compare(version, mine.base) >= 0 ? { node, version } : null;
  const snapshot = snapshotOf(version, [node, ...list]);
  if (lower) {
    const above = compare(mine.floor, mine.base) === 0 ? '这次保存提交时基于的' : '之前核对到的';
    saveNote = { kind: 'error', text: `核对结果：${mine.node.name} 现在是${version ? fullText(version, mine.floor) : '空策略'}，比${above}${fullText(mine.floor, version)}旧（版本回退，可能节点重启），这次保存的结果仍未确认；草稿留着，可以再核对${mine.reloadable ? '，或放弃修改并重新加载' : ''}`, reload: mine.reloadable };
  } else if (snapshot?.problem) {
    saveNote = { kind: 'error', text: `核对失败：${mine.node.name} 的${label}${snapshot.problem}，保存结果仍未知；草稿留着，可以再核对` };
  } else if (atBase) {
    if (snapshot) mine.candidate = { node, version, atBase: true };
    saveNote = { kind: 'error', text: `核对结果：${mine.node.name} 仍是保存前的版本，暂未看到这次保存的结果，原请求稍后仍可能生效。草稿留着，${snapshot ? '可以再核对' : '这一版还没同步到本页，稍后再核对'}` };
  } else if (!snapshot) {
    saveNote = { kind: 'error', text: `核对：${mine.node.name} 已是${label}，这一版还没同步到本页，稍后再核对` };
  } else if (compare(version, mine.base) > 0 && version.editor.toLowerCase() === mine.node.owner.toLowerCase() && sameGroups(snapshot.draft, mine.groups)) {
    mine.reloadable = true; mine.applied = version;
    saveNote = { kind: 'error', text: `核对结果：${mine.node.name} 已应用${label}，由它编辑、内容与这次提交的一致；但没收到这次保存的成功回执，尚未确认写入磁盘，节点重启可能退回旧策略${revision !== mine.revision ? '；之后又有新的修改，还没保存' : ''}。草稿留着，可以再核对，或放弃修改并重新加载这一版后再改再存`, reload: true };
  } else {
    mine.reloadable = true;
    saveNote = { kind: 'error', text: `核对结果：${mine.node.name} 已是${label}，不是这次提交写下的那一版（可能被别处更新或已被取代），确认不了这次保存；草稿留着，没有覆盖。可以再核对，或放弃修改并重新加载最新的策略再改`, reload: true };
  }
  render();
}

// 放弃修改：草稿恢复到当前基线，base 不变；写入中、结果待核对时不可用。
function discard() {
  if (saving || pending || !dirty) return;
  draft = toDraft(saved); dirty = false; saveNote = null; revision++;
  drawEditor();
}

// ——— 画面 ———
const parts = { tabs: h('nav', { class: 'tabs', role: 'tablist' }), groups: h('div', { class: 'tabpage groups' }), top: h('section'), editor: h('section', { class: 'editor' }), foot: h('div', { class: 'foot' }), reload: h('span'), leaves: h('section', { class: 'leaves' }), diag: h('section', { class: 'diag' }), body: h('div', { class: 'body' }) };
// 只向本机索取枚举状态，不跟随锚点切换，不写进策略或节点摘要。
const webChat = h('div');
const webStates = {
  invalid: ['来源不匹配', '在模型路由的插件设置中选择本机 Gemini Bridge，或留空关闭。'],
  unavailable: ['服务未就绪', '检查本机 Gemini Bridge 插件是否已启用，启动后刷新状态。'],
  disconnected: ['网页未连接', '打开空白 Gemini 临时对话，点击「连接 Coda」并保持页面打开。自动重连只恢复连接，结果不明时请勿重发消息或工具调用。'],
  ready: ['网页已连接', '在本机普通 Pi 会话中选择「模型路由 · gemini-web」。'],
  busy: ['正在生成', '请等待上一轮结束。'],
  unknown: ['网页状态未知', '请在本机 Gemini 临时对话中确认连接状态。'],
};
async function refreshWebChat() {
  let state;
  try {
    const response = await fetch('coda-view://service/source-admin/webchat', { method: 'GET' });
    if (!response.ok) return fill(webChat);
    state = (await response.json()).state;
  } catch { return fill(webChat); }
  if (!Object.hasOwn(webStates, state)) return fill(webChat);
  const [label, help] = webStates[state];
  fill(webChat, h('section', {},
    h('h2', {}, '本机网页 Chat', act('刷新状态', refreshWebChat)),
    h('div', { class: 'card' },
      h('h3', {}, state === 'invalid' ? '未绑定' : 'Gemini Bridge · gemini-web', tag(label, state === 'ready' ? 'on' : 'warn')),
      h('p', {}, help), h('p', { class: 'secondary small' }, '仅本机机主可用。不会切换到其他来源。'))));
}
const sourcesTab = createSources({ nodes, sources, refresh: () => refresh().then(drawAll) });
let tab = 'groups';   // 默认停在「路由组」

function drawAll() { drawTabs(); drawTop(); drawEditor(); drawLeaves(); drawDiag(); sourcesTab.draw(); }

function drawTabs() {
  const item = (id, text, count) => h('button', { class: tab === id ? 'tab on' : 'tab', type: 'button', role: 'tab', 'aria-selected': tab === id ? 'true' : 'false', onclick: () => showTab(id) }, text, h('span', { class: 'count num' }, String(count)));
  fill(parts.tabs, item('groups', '路由组', draft.length), item('sources', '来源', sources().length));
}
function showTab(id) {
  tab = id;
  if (tab === 'groups') refreshWebChat();
  fill(parts.body, tab === 'groups' ? parts.groups : sourcesTab.node);
  sourcesTab.activate(tab === 'sources');
  drawTabs();
}

function drawTop() {
  const list = nodes(), best = highest(list), at = anchorNode();
  const head = best ? h('p', { class: 'version' }, `当前最高策略版本：${versionText(best)} · 编辑者 ${editorName(list, best)}`) : null;
  const rows = rank(list).map(node => h('div', { class: 'node' },
    h('span', { class: 'who truncate' }, node.name, node.local ? tag('本机') : null, node.id === anchor ? tag('锚点', 'on') : null),
    h('span', { class: 'meta num' }, node.version ? versionText(node.version) : '还没有策略', compare(node.version, best) < 0 ? tag('落后', 'warn') : null),
    h('span', { class: 'meta secondary num' }, node.refreshedAt === null ? '未刷新过' : `刷新于 ${stamp(node.refreshedAt)}`),
    h('span', { class: 'meta secondary num' }, `冷却 ${node.cooldowns}`)));
  fill(parts.top,
    h('h2', {}, '各节点的策略', act('刷新', () => refresh().then(drawAll))),
    head,
    list.length ? h('div', { class: 'card nodes' }, rows) : empty('没有找到装了模型路由的节点：节点启动后会在这里出现。'),
    list.length ? h('p', { class: 'anchor secondary' }, at ? `锚点：${at.name}（读取状态、拉型号、保存都找它）` : unreachable ? '没有能连上的节点，下面显示的是最后一次读到的内容' : '正在连接锚点…') : null,
    notice ? h('p', { class: 'warn' }, notice) : null,
    loadError ? h('p', { class: 'warn' }, `读不到记录：${loadError}`) : null,
    unreachable ? act('重试连接', () => { failed.clear(); refresh().then(drawAll); }) : null);
}

const input = (value, placeholder, oninput, label) => h('input', { type: 'text', value, placeholder, 'aria-label': label, oninput: event => { oninput(event.target.value); touch(); } });
const check = (checked, text, onchange) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked, onchange: event => { onchange(event.target.checked); touch(); drawEditor(); } }), text);
const select = (value, options, onchange, label) => h('select', { 'aria-label': label, onchange: event => { onchange(event.target.value); touch(); drawEditor(); } },
  options.map(([key, text]) => h('option', { value: key, selected: key === value }, text)));
const GLYPHS = { 上移: '↑', 下移: '↓', 删除: '删除' };
const step = (label, onclick) => h('button', { class: 'step', type: 'button', 'aria-label': label, title: label, onclick: () => { onclick(); touch(); drawEditor(); } }, GLYPHS[label]);
function touch() {
  revision++;
  if (!dirty) { dirty = true; saveNote = null; drawFoot(); }
}

function drawEditor() {
  drawTabs();
  // 只在从未载入过草稿时让位给连接提示；已载入的（哪怕删空了）照常画，保存结果与核对入口在底栏上。
  if (!anchor && !loaded) {
    fill(parts.editor, h('h2', {}, '逻辑模型组'), empty(unreachable ? '连不上任何节点，暂时不能编辑。' : nodes().length ? '正在连接锚点…' : '没有节点可连，暂时不能编辑。'));
    drawFoot();
    return;
  }
  fill(parts.editor,
    h('h2', {}, '逻辑模型组', h('span', { class: 'line' }, loaded ? act('添加组', () => { draft.push(blankGroup()); touch(); drawEditor(); }) : null, parts.reload)),
    loaded ? null : empty('锚点已应用的那一版策略还没同步到本页（记录一到会自动载入），也可以点上面的「重新加载」。'),
    loaded && !draft.length ? empty('还没有逻辑模型组。点「添加组」建第一个：组名就是 Agent 请求里的 model。') : null,
    loaded ? draft.map(groupCard) : null,
    parts.foot);
  drawFoot();
}

function groupCard(group, index) {
  return h('div', { class: 'card group' },
    h('div', { class: 'line' }, input(group.name, '组名（请求里的 model）', value => { group.name = value; }, '组名'), step('删除', () => draft.splice(index, 1))),
    h('div', { class: 'line' }, input(group.canonicalModel, '标准型号（可选）', value => { group.canonicalModel = value; }, '标准型号'),
      check(group.paidFallback, '允许付费兜底', value => { group.paidFallback = value; })),
    APIS.map(api => apiBlock(group, api)));
}

function apiBlock(group, api) {
  const config = group.apis[api];
  return h('div', { class: 'api' },
    h('h3', {}, API_LABELS[api], config ? null : tag('未提供'),
      config ? act('添加 tier', () => { config.tiers.push(blankTier()); touch(); drawEditor(); }) : act('提供此协议', () => { group.apis[api] = { tiers: [] }; touch(); drawEditor(); }),
      config ? act('不再提供', () => { delete group.apis[api]; touch(); drawEditor(); }) : null),
    config && !config.tiers.length ? empty('还没有 tier：请求到这个协议下会回 503。', true) : null,
    config?.tiers.map((tier, index) => tierBlock(api, config.tiers, tier, index)));
}

function tierBlock(api, tiers, tier, index) {
  const own = choices(api);
  return h('div', { class: 'tier' },
    h('div', { class: 'line' }, input(tier.name, 'tier 名称', value => { tier.name = value; }, 'tier 名称'),
      select(tier.cost, Object.entries(COST_LABELS), value => { tier.cost = value; }, '费用层'),
      check(tier.preferLocal !== false, '本机优先', value => { tier.preferLocal = value; }),
      step('上移', () => move(tiers, index, -1)), step('下移', () => move(tiers, index, 1)), step('删除', () => tiers.splice(index, 1))),
    tier.members.map((member, at) => memberRow(api, own, tier.members, member, at)),
    act('添加成员', () => { tier.members.push(blankMember(own[0]?.id ?? '')); touch(); drawEditor(); }, { disabled: !own.length }),
    own.length ? null : empty('没有这个协议的叶子，加不了成员。', true));
}

// 成员下拉：同协议的来源（值是记录 ID）在前，物理叶子（值是叶子 ID）在后；非对话协议的来源不是路由成员，不列。
const placeOf = item => `${item.location}${item.offline ? ' · 离线' : ''}`;
const sourceState = source => `${source.enabled ? '' : ' · 已停用'}${source.enabled && !source.ready ? ' · 未就绪' : ''}`;
const choices = api => [
  ...sources().filter(source => source.protocol === api).map(source => ({ id: source.recordId, label: `来源 · ${source.name}（${placeOf(source)}${sourceState(source)}）`, models: source.models })),
  ...leaves().filter(leaf => leaf.kind === api).map(leaf => ({ id: leaf.id, label: `${leaf.location} · ${leaf.title}${leaf.offline ? '（离线）' : ''}` })),
];

function memberRow(api, own, members, member, index) {
  const found = own.find(choice => choice.id === member.leafId), known = Boolean(found);
  const options = [...own.map(choice => [choice.id, choice.label]), ...(known ? [] : [[member.leafId, `未知叶子 ${shortId(member.leafId)}`]])];
  const chips = h('div', { class: 'chips' });
  const list = modelLists.get(member.leafId) ?? (found?.models?.length ? { state: 'ok', ids: found.models } : undefined);   // 已有静态型号的来源直接给点选
  const drawChips = () => {
    if (list?.state !== 'ok') { fill(chips); return; }
    const hits = list.ids.filter(id => id.toLowerCase().includes(member.model.toLowerCase()));
    fill(chips, ...hits.slice(0, CHIPS).map(id => h('button', { class: 'chip', type: 'button', onclick: () => { member.model = id; touch(); drawEditor(); } }, id)),
      hits.length > CHIPS ? h('span', { class: 'secondary small' }, `共 ${hits.length} 个，继续输入缩小范围`) : null, hits.length ? null : h('span', { class: 'secondary small' }, '没有匹配的型号'));
  };
  drawChips();
  return h('div', { class: member.enabled ? 'member' : 'member off' },
    h('div', { class: 'line' }, select(member.leafId, options, value => { member.leafId = value; }, '叶子'), check(member.enabled, '启用', value => { member.enabled = value; }),
      step('上移', () => move(members, index, -1)), step('下移', () => move(members, index, 1)), step('删除', () => members.splice(index, 1))),
    h('div', { class: 'line' }, input(member.model, '型号', value => { member.model = value; drawChips(); }, '型号'), input(member.pool, '额度池（可选）', value => { member.pool = value; }, '额度池'),
      act(list?.state === 'loading' ? '拉取中…' : '拉取型号', () => fetchModels(member.leafId), { disabled: !known || list?.state === 'loading' })),
    list?.state === 'error' ? h('p', { class: 'warn small' }, `拉不到型号：${list.error}`) : null,
    chips);
}

// 底栏：左「放弃修改」，右「保存策略」。冲突的提示带「放弃修改并重新加载」，结果不明的带只读的「核对保存结果」。
// 核对出原节点已是更新的一版后，重载入口跟着 pending.reloadable 走，之后再核对失败或缺快照换了提示也还在（核对中禁用）。
function drawFoot(confirmOlder = false) {
  const locked = saving || Boolean(pending), keep = pending && recovery(pending);
  const current = action => event => event.currentTarget.isConnected && action();
  // 「重新加载」只在没有未保存的修改时出现（标题旁，随底栏一起更新，打字时不会留着一个旧的）。
  fill(parts.reload, dirty ? null : act('重新加载', current(reload), { disabled: locked }));
  fill(parts.foot,
    saveNote ? h('p', { class: saveNote.kind === 'ok' ? 'ok' : 'warn' }, saveNote.text) : null,
    saveNote?.reload || pending?.reloadable ? h('div', { class: 'line' }, act('放弃修改并重新加载', current(reload), { disabled: saving || Boolean(pending && (!pending.reloadable || pending.checking)) })) : null,
    pending ? h('div', { class: 'line' }, act(pending.checking ? '核对中…' : '核对保存结果', current(verify), { disabled: pending.checking })) : null,
    keep?.behind ? h('div', {}, h('p', { class: 'warn' },
      `原请求可能已生效，尚未确认写入磁盘。备用节点 ${keep.node.name} 的${keep.version ? fullText(keep.version) : '空策略'}落后于核对到的 ${pending.node.name} 的${fullText(pending.floor)}。采用旧版基线只保留草稿并结束本页等待，不会重发。之后手动保存可能覆盖新版策略。`),
      confirmOlder ? h('div', { class: 'line' }, act('取消', current(drawFoot)), act('确认采用旧版基线', current(() => verify(keep))))
        : act('保留草稿并结束等待', current(() => drawFoot(true)), { disabled: pending.checking })) :
    keep ? h('div', {}, h('p', { class: 'secondary small' }, keep.atBase
      ? `结束等待前会只读复核 ${keep.node.name} 的${keep.version ? fullText(keep.version) : '空策略'}。只结束本页等待，不会取消原请求或重发。原请求仍可能生效，之后手动保存可能覆盖现有策略。`
      : `旧保存结果无法确认。可重新核实 ${keep.node.name} 的${keep.version ? fullText(keep.version) : '空策略'}，以它为基线保留草稿，不会重发。之后手动保存会用草稿覆盖该版策略。`),
      act('保留草稿并结束等待', current(() => verify(keep)), { disabled: pending.checking })) : null,
    dirty ? h('p', { class: 'secondary small' }, '有尚未保存的修改') : null,
    h('div', { class: 'line bar' }, act('放弃修改', current(discard), { disabled: !dirty || locked }), act(saving ? '保存中…' : '保存策略', current(save), { disabled: !loaded || !dirty || locked })));
}

function drawLeaves() {
  const at = anchorNode(), all = [...leaves()];
  const places = [...new Set(all.sort((a, b) => Number(b.local) - Number(a.local)).map(leaf => leaf.location))];
  fill(parts.leaves,
    h('h2', {}, '物理叶子', at ? h('span', { class: 'secondary' }, `来自锚点 ${at.name}`) : null),
    all.length ? places.map(place => h('div', { class: 'card place' }, h('h3', {}, place),
      APIS.map(api => { const group = all.filter(leaf => leaf.location === place && leaf.kind === api).sort((a, b) => a.title.localeCompare(b.title)); return group.length ? h('div', { class: 'proto' },
        h('div', { class: 'secondary small' }, API_LABELS[api]), group.map(leafRow)) : null; }))) : empty(status ? '锚点上没有物理模型服务：别的插件在空间里提供模型服务后会出现在这里。' : '连上锚点后列出空间里的物理模型服务。'));
}

function leafRow(leaf) {
  const list = modelLists.get(leaf.id);
  return h('div', { class: 'leaf' },
    h('div', { class: 'line' }, h('span', { class: 'who truncate' }, leaf.title, leaf.local ? tag('本机') : null, tag(leaf.offline ? '离线' : '在线', leaf.offline ? 'warn' : 'on')),
      act(list?.state === 'loading' ? '拉取中…' : '拉取型号', () => fetchModels(leaf.id), { disabled: list?.state === 'loading' })),
    list?.state === 'ok' ? h('p', { class: 'secondary small models' }, list.ids.length ? `${list.ids.length} 个型号：${list.ids.slice(0, LEAF_PREVIEW).join('、')}${list.ids.length > LEAF_PREVIEW ? '…' : ''}` : '叶子没有列出型号') : null,
    list?.state === 'error' ? h('p', { class: 'warn small' }, `拉不到型号：${list.error}`) : null);
}

// 逐候选轨迹（新节点的路由记录才有；旧节点没有 requestId、steps，照旧只画一行摘要）。
const SKIPS = { offline: '离线、停用或未就绪，跳过', budget_attempts: '尝试次数已达上限，未尝试', budget_timeout: '总时限已到，未尝试' };
const OUTCOMES = { http_error: 'HTTP 错误', quota_exhausted: '配额耗尽', transport_error: '连接失败', connect_timeout: '连接超时', headers_timeout: '等响应头超时', aborted: '客户端取消', invalid_url: '地址无效' };
const SCOPES = { leaf: '叶子', pool: '额度池' };
const KINDS = { quota: '配额耗尽', transient: '可重试', other: '鉴权或找不到' };
const opened = new Set();   // 展开了轨迹的请求（按关联号），重绘后保持

function stepText(step, known) {
  const action = step.action === 'forwarded' ? '已转发'
    : step.action === 'skipped' ? (step.reason === 'cooldown' ? `冷却中，跳过（${SCOPES[step.cooldownScope] ?? ''} · ${KINDS[step.cooldownKind] ?? ''}）` : SKIPS[step.reason] ?? step.reason)
      : `失败：${OUTCOMES[step.outcome] ?? step.outcome}${step.cooldownScope ? `，冷却${SCOPES[step.cooldownScope] ?? ''}` : ''}`;
  return [action, known(step.leafId), step.model, step.status, step.ms === undefined ? null : `${step.ms} 毫秒`].filter(x => x !== null && x !== undefined && x !== '').join(' · ');
}

function routeRow(item, known) {
  const flags = [item.streamBroken ? '流中途中断' : null, item.budgetExhausted ? '触达尝试预算' : null, item.skipped > 0 ? `跳过 ${item.skipped} 个候选` : null, item.attempts > 1 ? `尝试 ${item.attempts} 次` : null].filter(Boolean);
  const detailed = item.steps?.length && (item.switched || item.skipped > 0 || item.streamBroken || item.steps.some(step => step.action === 'failed'));
  const key = item.requestId ?? `${item.at}`;
  return h('div', { class: 'route' },
    h('div', { class: 'num' }, `${clock(item.at)} ${item.group} · ${API_LABELS[item.api] ?? item.api}${item.switched ? ' · 切换过' : ''}${item.requestId ? ` · #${item.requestId}` : ''}`),
    h('div', { class: 'secondary num' }, [item.leafId ? known(item.leafId) : item.status === 499 ? '客户端取消' : '无可用叶子', item.model, item.tier ? `${item.tier}（${COST_LABELS[item.cost] ?? item.cost}）` : null, item.status, `${item.ms} 毫秒`].filter(x => x !== null && x !== '').join(' · ')),
    flags.length ? h('div', { class: 'warn small' }, flags.join(' · ')) : null,
    detailed ? h('details', { class: 'steps', open: opened.has(key), ontoggle: event => { if (event.target.open) opened.add(key); else opened.delete(key); } },
      h('summary', {}, `逐候选轨迹（${item.steps.length} 步）`),
      item.steps.map(step => h('div', { class: 'step-line' }, stepText(step, known)))) : null);
}

function drawDiag() {
  const at = anchorNode(), now = Date.now(), cooldowns = status?.cooldowns ?? [], recent = [...(status?.recent ?? [])].reverse();
  const known = id => leafTitle(id);
  fill(parts.diag,
    h('h2', {}, '诊断', act('刷新', () => refresh().then(drawAll))),
    h('p', { class: 'secondary small' }, at ? `这是锚点 ${at.name} 这台机器的本地信息，别的机器各有各的冷却与路由记录。` : '连上锚点后显示它的冷却与最近的路由记录。'),
    status ? h('div', { class: 'card' },
      h('h3', {}, '生效中的冷却'),
      cooldowns.length ? cooldowns.map(item => h('div', { class: 'row' }, h('span', { class: 'truncate' }, `${item.scope === 'leaf' ? '叶子' : '额度池'} ${item.scope === 'leaf' ? known(item.key) : item.key}`),
        h('span', { class: 'secondary num' }, `剩余 ${span(item.until - now)} · ${item.reason}`))) : empty('没有冷却中的叶子或额度池。', true),
      h('h3', {}, '最近的路由'),
      recent.length ? recent.map(item => routeRow(item, known)) : empty('还没有路由记录。', true)) : null);
}

// ——— 启动 ———
try { coda.header({ text: '模型路由' })?.catch?.(() => {}); } catch {}
fill(parts.groups, webChat, parts.top, parts.editor, parts.leaves, parts.diag);
fill(parts.body, parts.groups);
root.replaceChildren(h('div', { class: 'page' }, parts.tabs, parts.body));
// 第一次 watch 给完（现有的记录都到了）才画第一屏。
Promise.resolve(coda.watch(POLICY, onChange)).catch(error => { loadError = message(error); }).then(() => { ready = true; refreshWebChat(); drawAll(); return connect(); }).then(() => drawAll());
