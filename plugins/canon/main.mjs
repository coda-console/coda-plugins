// 两件事：流程脚本经 `coda self <名字> <JSON>` 问宿主的只读桥（scripts/shared.mjs 的 self），只读 coda/workflow-run@2、coda/thread@1 与 coda/composer@1 的记录，不碰数据库；输入框模式 /canon 的说明何时给会话（mode.mjs）。
import { MODE, OFF, on, rolesOf } from './mode.mjs';

const RUN = 'coda/workflow-run@2', THREAD = 'coda/thread@1', COMPOSER = 'coda/composer@1', ENDED = ['succeeded', 'failed', 'cancelled'], DEPTH = 16;
const isId = value => typeof value === 'string' && value !== '';
let handlers = [];

// 一次运行所为的需求（宿主的 requirement 查询，读不到是 null）；它的原文，截断过的写明。
const requirementOf = (coda, run) => coda.query({ kind: RUN, id: run }, 'requirement').catch(() => null);
const wordsOf = found => {
  const text = (typeof found === 'string' ? found : found?.message ?? '').trim();
  return text && found.truncated?.message ? `${text}\n…（需求原文过长，已截断）` : text;
};
// 运行里一个步骤最新的那一次（status.jobs 是数组或对象都认），没有是 undefined。
const jobOf = (found, name) => {
  const jobs = found?.status?.jobs ?? [];
  return (Array.isArray(jobs) ? jobs : Object.entries(jobs).map(([job, value]) => ({ job, ...value }))).findLast(({ job }) => job === name);
};
const parsed = text => { try { return JSON.parse(text); } catch { return null; } };
// 交付（deliver）的整单目标：它的「准备交付」（init）输出的 goal。开工时没写全的，是主 Agent 在「写需求」卡上补的，不在 requirement 里；读不到是空串。
async function goalOf(coda, run) {
  return String(jobOf(await coda.get({ kind: RUN, id: run }).catch(() => null), 'init')?.outputs?.goal ?? '').trim();
}

// 根会话：沿父会话往上走，见过的不再走，最多 16 层。root 是走到的最后一个，第一个就读不到是 null；
// top 说它确实是没有上级的那个：读不到记录、成环或到了上限都不算，那时 root 只能当线索，不能用来认定同根。
// path 是走过的会话，从 thread 起到 root。
// 会话记录里父会话是 spec.parent（coda/thread@1），交接来源宿主目前不给；另两个名字是日后记录里直接带时用的。
async function rootOf(coda, thread) {
  const seen = new Set(), path = [];
  let root = null;
  for (let at = thread; isId(at) && !seen.has(at) && seen.size < DEPTH;) {
    seen.add(at);
    const found = await coda.get({ kind: THREAD, id: at }).catch(() => null);
    if (!found) break;
    root = at;
    path.push(at);
    at = found.spec.parent?.id ?? (found.spec.parentThreadId || found.spec.handoffSource);
    if (!at) return { root, top: true, path };
  }
  return { root, top: false, path };
}
// 从发起会话往上，第一个开着 /canon 模式的输入框里的角色名单（输入框记录的 ID 就是会话 ID）；都没开是空的。
async function modeRolesOf(coda, path) {
  for (const id of path) {
    const mode = (await coda.get({ kind: COMPOSER, id }).catch(() => null))?.spec.modes?.find(({ mode }) => mode === MODE);
    if (mode) return Array.isArray(mode.values?.roles) ? mode.values.roles : [];
  }
  return [];
}
const sameRoot = (a, b) => a.top && b.top && a.root === b.root;

// 发起一条运行的会话（coda/workflow-run@2 的 spec.origin.session）；定时等没有会话的是 null。
const sessionOf = found => found?.spec.origin?.session ?? null;
// 多棒意图确认（canon/intent）的需求原文。必须是成功结束的 canon/intent、由机主本人确认，且与 own（这次运行的根会话）同一根会话；不符就抛出原因。
async function intentOf(coda, intent, own) {
  const no = why => { throw new Error(`意图确认 ${intent} 不能用：${why}`); };
  const found = await coda.get({ kind: RUN, id: intent }).catch(() => null);
  if (!found) no('读不到这次运行');
  const { spec, status } = found;
  if (spec.plugin !== 'canon' || spec.workflow !== 'intent') no('不是 canon/intent 的运行');
  if (status.state !== 'succeeded' || status.outputs?.outcome !== 'confirmed') no(`还没有确认完成（${status.state}）`);
  if (status.outputs.startedBy !== 'user') no('不是机主本人点的「开工」，Agent 代答的不算');
  const from = await rootOf(coda, sessionOf(found));
  if (!own.top || !from.top) no('会话的上级没有读全，确认不了是不是同一根会话');
  if (!sameRoot(from, own)) no('它与这次运行不在同一根会话');
  return wordsOf(await requirementOf(coda, intent)) || String(spec.message ?? '').trim();
}

// 同一交付、同一项目以前的 develop 运行留下的核验：替换运行接着它做窄复核，开过的处理卡不再开。
// 按标签列只有那个会话最近的一段，不带标签的快照更少，旧成员可能都挤出去了，所以三路一起找：快照；相关会话各列一遍（与交付、这次运行同一根会话的，同一项目的，没有项目的活跃会话）；
// 调用方从本机分支 canon/<运行 ID> 扫出的 candidates，按 ID 直接读。列出来的是摘要，没有 inputs，逐条读全记录才核对得了 delivery。
async function priorDevelop(coda, { delivery, excludeRun, candidates = [] }) {
  const [own, parent] = await Promise.all([excludeRun, delivery].map(id => coda.get({ kind: RUN, id })));
  if (!own || !parent) throw new Error(`读不到运行 ${own ? delivery : excludeRun}`);
  const sessions = relatedSessions(await coda.list(THREAD, { scope: 'local' }).catch(() => []), [parent, own]);
  const listed = [...await coda.list(RUN, { scope: 'local' }), ...(await batched(sessions, s => coda.list(RUN, { scope: 'local', labels: { [`session:${s}`]: 'true' } }))).flat()];
  // 没有仓的运行记录里没有 project：两边都没有不是同一个项目。
  const isMember = ({ spec }) => isId(spec.project) && spec.project === own.spec.project && spec.plugin === 'canon' && spec.workflow === 'develop';
  // 成员都在交付开工之后才发起，更早的不用读。
  const since = Date.parse(parent.status.createdAt), old = ({ status }) => Date.parse(status.createdAt) < since;
  const ids = [...new Set([...listed.filter(run => isMember(run) && !old(run)).map(({ id }) => id), ...Array.isArray(candidates) ? candidates.filter(isId) : []])].filter(id => id !== excludeRun);
  const earlier = (await batched(ids, id => coda.get({ kind: RUN, id }).catch(() => null))).filter(found => found && isMember(found) && found.spec.inputs?.delivery === delivery)
    .sort((a, b) => Date.parse(a.status.createdAt) - Date.parse(b.status.createdAt));
  const prior = { verify: null, triaged: false, reworks: 0 };
  for (const found of earlier) {
    const { states, latest: state } = statesIn(found), ready = readyIn(found);
    // tasks 里没走到的任务也列着，开过的才有开始时间。
    prior.triaged ||= jobOf(found, 'verified')?.outputs?.route === 'triage' || states.some(({ triaged }) => triaged === true) || ready?.triaged === true || ready?.cleanVerify === false
      || (found.status.tasks ?? []).some(({ step, startedAt }) => ['triage', 'owner-ruling'].includes(step) && Boolean(startedAt));
    const verify = verifyIn(state, ready);
    if (verify) Object.assign(prior, { verify, reworks: ready?.reworks ?? state?.reworks ?? 0 });
  }
  return prior;
}
// 一批批地问，会话多时不一下子全发出去。
async function batched(items, ask, size = 16) {
  const found = [];
  for (let i = 0; i < items.length; i += size) found.push(...await Promise.all(items.slice(i, i + size).map(ask)));
  return found;
}
// 可能发起过旧成员的会话。threads 是本机全部会话的记录，读不到时只剩两条运行自己的会话。
function relatedSessions(threads, runs) {
  const parents = new Map(threads.map(({ id, spec }) => [id, spec.parent?.id])), projects = runs.map(({ spec }) => spec.project).filter(isId), own = runs.map(sessionOf).filter(isId);
  const top = id => { const seen = new Set(); while (parents.get(id) && !seen.has(id)) { seen.add(id); id = parents.get(id); } return id; };
  const roots = new Set(own.map(top));
  return [...new Set([...own, ...threads.filter(({ id, spec, status }) => roots.has(top(id)) || (spec.project ? projects.includes(spec.project) : !status?.archived)).map(({ id }) => id)])];
}
// 三个步骤都会写下核验状态：记下核验、记下处理、记下裁决。最后完成的一份作数，完成时间一样的按流程先后。
function statesIn(found) {
  const written = ['verified', 'triaged', 'ruled'].map((step, order) => { const job = jobOf(found, step); return { order, at: Date.parse(job?.finishedAt) || 0, state: parsed(job?.outputs?.state) }; })
    .filter(({ state }) => state?.verify?.head).sort((a, b) => a.at - b.at || a.order - b.order);
  return { states: written.map(({ state }) => state), latest: written.at(-1)?.state ?? null };
}
const readyIn = found => { const ready = parsed(found.status.outputs?.result); return ready?.v === 2 && ready.head && ready.mainPath ? ready : null; };
// 核验状态先看步骤写下的（statesIn），没有就从凭据还原。凭据说的是同一个提交时，没解的与机主放行过的以凭据为准：它在最后。
function verifyIn(state, ready) {
  const recorded = state?.verify?.head ? state.verify : null, settled = ready && { wordDeviations: ready.openDeviations ?? [], counterexamples: ready.openCounterexamples ?? [], waived: ready.waivedDeviations ?? [] };
  const verify = recorded ? { ...recorded, ...recorded.head === ready?.head && settled } : ready && { head: ready.head, mainPath: ready.mainPath, ...settled, recordOnly: [], who: '以前的运行', numbered: ready.numbered };
  if (!verify) return null;
  // 旧凭据没有编号计数：从条目自己的编号里数，新条目才不会撞号。
  const highest = prefix => Math.max(verify.numbered?.[prefix] ?? 0, ...[verify.wordDeviations, verify.counterexamples, verify.waived].flat().map(({ id }) => id?.startsWith(prefix) ? Number(id.slice(1)) || 0 : 0));
  return { ...verify, numbered: { W: highest('W'), C: highest('C') } };
}

// 输入框模式 /canon：说明在用户的下一条消息里带上，没有消息就在一轮结束时补；对话压缩后立即再给一遍；退出时告知一次。
// 每个输入框记着 needFull（还欠一份说明）与 told（给过）。tell 被拒绝时 needFull 留着，下一轮结束再补。
// 说明随消息带去的，要等宿主真的收下才算给过：收下时输入框记录的 sent 加一。inflight 是还没得到证实的那一次：targetSent 是收下后 sent 至少是多少，key 是带去的名单。宁可多给一份，不能漏。
// 斜杠命令原样交给 Agent，宿主会丢掉随它带的说明，所以不带，也不算给过。
const isSlash = ({ text, attachments, quotes, modes }) => typeof text === 'string' && text.startsWith('/') && !attachments?.length && !quotes?.length && !modes.some(({ mode }) => mode === 'composer/shell');
const OPENING = 10 * 60_000;
async function canonMode(coda, keep) {
  const states = new Map(), running = new Set();
  const give = async (thread, state) => {
    const { key } = state;
    Object.assign(state, { needFull: true, inflight: null });
    await coda.tell(thread, on(state.roles));
    Object.assign(state, { needFull: state.key !== key, told: true });
  };
  // 照现在的 sent 核对还没证实的那一次。final：不会再有别的消息证实它了，没收下就是被拒绝。
  const settle = (state, sent, final = false) => {
    const { inflight } = state;
    if (!inflight) return;
    if (sent >= inflight.targetSent) Object.assign(state, { told: true, needFull: state.key !== inflight.key, inflight: null });
    else if (final) state.inflight = null;
  };
  // 输入框记录现在的样子记进 state，返回这期间压缩过没有。压缩会把 sent 清零，之前没证实的不再算，由调用方重新给。
  const absorb = (state, entry, mode) => {
    const roles = rolesOf(mode.values), key = JSON.stringify(roles), sent = entry.status.modes.find(({ mode }) => mode === MODE)?.sent ?? 0, compactions = entry.status.compactions ?? 0;
    const compacted = compactions > state.compactions;
    if (key !== state.key) state.needFull = true;
    Object.assign(state, { roles, key, sent, compactions: Math.max(compactions, state.compactions) }); // 压缩次数只升：晚到的旧记录不该再触发一次。
    if (compacted) state.needFull = true; else settle(state, sent);
    return compacted;
  };
  // 刚用 /canon 开出、输入框还没出现的新会话：首条是不是斜杠命令。提交时还不知道新会话的 ID，两种都有时分不清谁是谁，一律当作没带上。被宿主拒绝的不会出现，过十分钟就忘掉。
  let opening = [];
  const opened = () => {
    opening = opening.filter(({ at }) => Date.now() - at < OPENING);
    const commanded = opening.some(({ command }) => command), plain = opening.findIndex(({ command }) => !command);
    if (opening.length) opening.splice(Math.max(plain, 0), 1);
    return !commanded;
  };
  keep(coda.protocols.register('coda/submission@1', 'canon', ({ spec }) => {
    const mode = spec.modes.find(({ mode }) => mode === MODE);
    if (!mode) return null;
    const roles = rolesOf(mode.values), command = isSlash(spec), diverted = spec.modes.filter(({ mode }) => mode === 'composer/handoff' || mode === 'composer/subagent').length;
    // 这一条会开出新会话（新任务、交接、子会话）：说明随首条消息带去。
    if (spec.defaultTarget.kind === 'thread' || diverted) {
      for (let i = 0; i < (diverted || 1); i++) opening.push({ command, at: Date.now() });
      return command ? null : { tell: [on(roles)] };
    }
    const state = states.get(spec.thread);
    if (!state) return null;
    const sent = mode.sent ?? state.sent;
    settle(state, sent, true);
    if (!state.needFull || command) return null;
    state.inflight = { targetSent: sent + 1, key: JSON.stringify(roles) };
    return { tell: [on(roles)] };
  }));
  keep(await coda.watch('threads', async ({ type, id, object }) => {
    const was = running.has(id);
    if (type === 'DELETED' || object.turn == null) running.delete(id); else running.add(id);
    const state = states.get(id);
    if (!was || running.has(id) || !state) return;
    if (state.inflight) {
      // 两个观察的先后不定：读一次现在的输入框再判断。已经退出模式的，由输入框的观察告知。
      const entry = await coda.get({ kind: COMPOSER, id }).catch(() => null), mode = entry?.spec.modes.find(({ mode }) => mode === MODE);
      if (states.get(id) !== state || entry && !mode) return;
      if (entry) absorb(state, entry, mode);
      settle(state, state.sent, true);
    }
    if (state.needFull) await give(id, state);
  }));
  // watch 返回前先重放已有的输入框：插件重启后说不清给没给过，一律当作还欠一份。重放完才出现、已经发过消息的，是带着模式新建的会话，首条已带上（斜杠命令除外）。
  let replayed = false;
  keep(await coda.watch(COMPOSER, async ({ type, id, entry }) => {
    if (type === 'DELETED') { states.delete(id); return; }
    const { thread, modes } = entry.spec, state = states.get(id), mode = modes.find(({ mode }) => mode === MODE);
    if (!thread) return;
    if (!mode) {
      states.delete(id);
      if (state && (state.told || state.sent > 0 || state.inflight)) await coda.tell(thread, OFF);
      return;
    }
    if (!state) {
      const fresh = { compactions: entry.status.compactions ?? 0, inflight: null };
      absorb(fresh, entry, mode);
      const carried = replayed && fresh.sent > 0 && opened();
      states.set(id, Object.assign(fresh, { told: carried, needFull: !carried }));
      return;
    }
    if (absorb(state, entry, mode)) await give(thread, state);
  }));
  replayed = true;
}

export async function activate(coda) {
  await deactivate();
  handlers = [
    // 一条运行：没有就是 { found: false }，由脚本写明。
    coda.self.handle('run', async ({ run } = {}) => {
      if (!isId(run)) throw new Error('需要 run');
      const found = await coda.get({ kind: RUN, id: run });
      if (!found) return { found: false };
      const { id, local, spec, status } = found;
      return { found: true, id, local, project: spec.project ?? null, plugin: spec.plugin ?? null, workflow: spec.workflow, state: status.state, spec, status, requirement: await requirementOf(coda, run) };
    }),
    // 同一交付、同一项目以前的运行留下的核验状态，给替换运行接着用。
    coda.self.handle('prior-develop', async ({ delivery, excludeRun, candidates } = {}) => {
      if (!isId(delivery) || !isId(excludeRun)) throw new Error('需要 delivery 与 excludeRun');
      return priorDevelop(coda, { delivery, excludeRun, candidates });
    }),
    // 核验要对照的机主原话在哪：根会话，以及本运行与所属交付各自的需求原文。deliveryRequirement 是机主发起交付时确认的原文，deliveryGoal 是交付用的整单目标（可能是「写需求」卡上补写的），两样分开给。
    // intentRequirement 是多棒意图确认的原文：这次运行的会话以它的运行记录为准，记录里没有才用 thread。intent 须与它同一根会话；没给而所属交付绑定了一个，就用交付的，这时交付也须同根。给了却不能用就报错，绝不当作没有。
    // ownByUser、deliveryByUser 说这两份原文是不是机主本人确认启动的：不是就是 Agent 写的，只能当分工。modeRoles 是这条会话链上 /canon 模式的角色名单，选核验者用。
    coda.self.handle('owner-context', async ({ thread, run, delivery, intent } = {}) => {
      if (!isId(run)) throw new Error('需要 run');
      const ran = await coda.get({ kind: RUN, id: run });
      const [at, own, parent, deliveryGoal, parentRun] = await Promise.all([rootOf(coda, sessionOf(ran) ?? thread), requirementOf(coda, run), ...isId(delivery) ? [requirementOf(coda, delivery), goalOf(coda, delivery), coda.get({ kind: RUN, id: delivery }).catch(() => null)] : [null, '', null]]);
      let intentRequirement = '';
      if (isId(intent)) intentRequirement = await intentOf(coda, intent, at);
      else if (isId(delivery)) {
        const bound = parentRun?.spec.inputs?.intent;
        if (isId(bound)) {
          if (!sameRoot(await rootOf(coda, sessionOf(parentRun)), at)) throw new Error(`意图确认 ${bound} 不能用：绑定它的交付 ${delivery} 与这次运行不在同一根会话，或会话的上级没有读全`);
          intentRequirement = await intentOf(coda, bound, at);
        }
      }
      const rootThreadId = at.root;
      return { rootThreadId, rootThreadRef: rootThreadId ? `coda://threads/${rootThreadId}` : null, requirement: wordsOf(own), deliveryRequirement: wordsOf(parent), deliveryGoal, intentRequirement,
        ownByUser: ran?.spec?.origin?.by === 'user', deliveryByUser: parentRun?.spec?.origin?.by === 'user', modeRoles: await modeRolesOf(coda, at.path) };
    }),
    // 项目里还没结束、跟着这个 PR 的 pull-request 运行，不论谁提供、哪个会话发起：有就是 PR 已被接管。
    coda.self.handle('pull-request-runs', async ({ project, url } = {}) => {
      if (!isId(project) || !isId(url)) throw new Error('需要 project 与 url');
      const key = url.toLowerCase();
      return { runs: (await coda.list(RUN, { scope: 'local' }))
        .filter(({ spec, status }) => spec.project === project && spec.workflow === 'pull-request' && spec.key === key && !ENDED.includes(status.state))
        .map(({ id, spec, status }) => ({ id, plugin: spec.plugin ?? null, state: status.state })) };
    }),
    // 一个节点这一轮的实例，最新在最后：各自的 executionId、state、error 与 called 子运行。
    coda.self.handle('node-history', async ({ run, node } = {}) => {
      if (!isId(run) || !isId(node)) throw new Error('需要 run 与 node');
      return { instances: (await coda.query({ kind: RUN, id: run }, 'history', { node })).instances };
    }),
  ];
  try { await canonMode(coda, handle => handlers.push(handle)); } catch (error) { await deactivate(); throw error; }
  return { dispose: deactivate };
}

// 释放登记的只读桥、消息参与者与两个观察；宿主停用时 deactivate 与 activate 返回的 dispose 都可能调到，第二次没有可放的。
export async function deactivate() { for (const handler of handlers.splice(0)) await handler?.dispose(); }
