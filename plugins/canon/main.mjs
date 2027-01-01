// 两件事：流程脚本经 `coda self <名字> <JSON>` 问宿主的只读桥（scripts/shared.mjs 的 self），只读 coda/workflow-run@2、coda/thread@1 与 coda/composer@1 的记录，不碰数据库；输入框模式 /canon 的说明何时给会话（mode.mjs）。
import { MODE, OFF, on, rolesOf } from './mode.mjs';

const RUN = 'coda/workflow-run@2', THREAD = 'coda/thread@1', COMPOSER = 'coda/composer@1', ENDED = ['succeeded', 'failed', 'cancelled'], DEPTH = 16;
const isId = value => typeof value === 'string' && value !== '';
let handlers = [];

// 发起一次运行时写的那段文字：宿主的 requirement 查询给原文（截断过的写明），读不到就用运行记录里的。
async function messageOf(coda, { id, spec }) {
  const found = await coda.query({ kind: RUN, id }, 'requirement').catch(() => null);
  const text = (typeof found === 'string' ? found : found?.message ?? '').trim();
  return (text && found.truncated?.message ? `${text}\n…（需求原文过长，已截断）` : text) || String(spec.message ?? '').trim();
}

// 从 thread 起沿父会话往上走到根，返回走过的会话：见过的不再走，读不到就停，最多 16 层。
// 会话记录里父会话是 spec.parent（coda/thread@1），交接来源宿主目前不给；另两个名字是日后记录里直接带时用的。
async function pathOf(coda, thread) {
  const path = [];
  for (let at = thread; isId(at) && !path.includes(at) && path.length < DEPTH;) {
    const found = await coda.get({ kind: THREAD, id: at }).catch(() => null);
    if (!found) break;
    path.push(at);
    at = found.spec.parent?.id ?? (found.spec.parentThreadId || found.spec.handoffSource);
  }
  return path;
}
// 从发起会话往上，第一个开着 /canon 模式的输入框里的角色名单（输入框记录的 ID 就是会话 ID）；都没开是空的。
async function modeRolesOf(coda, path) {
  for (const id of path) {
    const mode = (await coda.get({ kind: COMPOSER, id }).catch(() => null))?.spec.modes?.find(({ mode }) => mode === MODE);
    if (mode) return Array.isArray(mode.values?.roles) ? mode.values.roles : [];
  }
  return [];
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
      return { found: true, id, local, project: spec.project ?? null, plugin: spec.plugin ?? null, workflow: spec.workflow, state: status.state, spec, status };
    }),
    // 这次运行的意图 { text, confirmed } 与 modeRoles（这条会话链上 /canon 模式的角色名单，选核验者用）。
    // 是不是机主确认的只看宿主给步骤的开工来历 start（CODA_RUN_START），与合并策略同一个依据：user 是机主本人发起或点了开工卡。运行记录的 origin.by 说的是谁提议的，不能用。
    // 会话以运行记录为准，记录里没有才用 thread。
    coda.self.handle('owner-context', async ({ thread, run, start, delivery, intent } = {}) => {
      if (!isId(run)) throw new Error('需要 run');
      // 4.x 起跑的交付成员、多棒里的一棒还会来问：它们要的是整单的意图，拿这一条自己的文字充数会核验错东西。
      if (isId(delivery) || isId(intent)) throw new Error('Canon 5.0.0 起没有 deliver 和 intent 了，这条旧运行接不下去：用 canon 重新发起');
      const ran = await coda.get({ kind: RUN, id: run });
      if (!ran) throw new Error(`读不到运行 ${run}`);
      const path = await pathOf(coda, ran.spec.origin?.session ?? thread);
      return { intent: { text: await messageOf(coda, ran), confirmed: start === 'user' }, modeRoles: await modeRolesOf(coda, path) };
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
