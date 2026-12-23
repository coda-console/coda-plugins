// 空间管家的模块（Coda 的 docs/plugins.md「插件宿主」）。浮窗（视图 butler）开着时，它向每个打开的浮窗推同一份状态：
// 设置（所用 Agent、悬浮角色）、本机的管家目录（自动定位，找不到时一键准备）、本机控制面的待签数（0 与未知分开）、
// 管家目录里近期的根会话（至多 5 条）与有没有管家会话在运行。只看本机：本机的目录、会话与控制面记录。

const PROJECT = 'coda/project@1', THREAD = 'coda/thread@1', CONTROL = 'coda/control@1', MACHINE = 'coda/machine@1';
const PLUGIN = 'space-butler', TOOLS = 'control', NAME = '空间管家';
// 管家目录里要生效的两个插件：控制面（它的工具），和带管家 Skill 的这个插件。
const NEEDED = [TOOLS, PLUGIN];
const CHARACTERS = ['pina', 'miyu', 'codi', 'lumi'];
const RECENT = 5, LOCAL = { scope: 'local' };

export const agentOf = value => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length ? value : null;
export const characterOf = value => CHARACTERS.includes(value) ? value : 'pina';
export const projectIdOf = value => typeof value === 'string' ? value.trim() : '';

// 管家目录：配置的还在就认配置的（查到它没开控制面时带 missingControl）；没配或已不在（记下 staleProjectId 作提示）时找
// 控制面和空间管家都生效的空目录，一个就选中，多个交给用户按名称选（chosen 是他选过的），都没有是 missing。
// `effective`：目录 ID → 在那里生效的插件 ID；还没查到的目录没有这一项。
export function locateProject(projects, effective, configured, chosen = null) {
  const configuredEntry = configured ? projects.find(each => each.id === configured) : null;
  if (configuredEntry) {
    return { status: 'ready', id: configuredEntry.id, name: configuredEntry.spec?.name ?? '', missingControl: effective.get(configuredEntry.id)?.has(TOOLS) === false };
  }
  const stale = configured ? { staleProjectId: configured } : {};
  const found = projects.filter(entry => entry.spec?.provider === 'empty' && NEEDED.every(id => effective.get(entry.id)?.has(id)));
  if (!found.length) return { status: 'missing', ...stale };
  const entry = found.length === 1 ? found[0] : found.find(each => each.id === chosen);
  if (entry) return { status: 'ready', id: entry.id, name: entry.spec?.name ?? '', missingControl: false, ...stale };
  return { status: 'ambiguous', candidates: found.map(each => ({ id: each.id, name: each.spec?.name ?? '' })), ...stale };
}

// 管家目录里未归档的根会话，按侧栏顺序（rank：会话 ID → 秩，小的在前，还没有秩的排最后）；running 与 needsAction 来自会话的运行态
// （`threads`），没有就是都没有。
export function butlerThreads(threads, runtime, projectId, rank = new Map()) {
  const mine = projectId ? threads.filter(entry => entry.spec?.project === projectId && !entry.spec?.parent && !entry.status?.archived) : [];
  const at = entry => rank.get(entry.id) ?? Infinity;
  mine.sort((a, b) => at(a) - at(b));
  const rows = mine.map(entry => ({ id: entry.id, title: entry.status?.title || runtime.get(entry.id)?.title || '一个会话',
    running: Boolean(runtime.get(entry.id)?.turn), needsAction: runtime.get(entry.id)?.needsAction === true }));
  return { threads: rows.slice(0, RECENT), working: rows.some(row => row.running) };
}

// 待签数：非负整数才算数，别的都是未知（null），绝不当成 0。
export const countOf = result => {
  const count = typeof result === 'number' ? result : result?.count ?? result?.pending ?? result?.pendingCount;
  return Number.isInteger(count) && count >= 0 ? count : null;
};

const actionsOf = result => Array.isArray(result) ? result : result?.actions ?? result?.result?.actions ?? [];
// 本机上排着的、正是我们要的那条提议：新建名为「空间管家」、开着那两个插件的空目录。
const isProposal = (action, machineId) => action?.state === 'pending' && action.machine === machineId && action.record === machineId
  && action.kind === MACHINE && action.operation === 'create-project' && action.input?.provider === 'empty' && action.input.name === NAME
  && NEEDED.every(id => action.input.plugins?.[id]?.enabled === true);
const apply = (map, { type, id, entry }) => { if (type === 'DELETED') map.delete(id); else if (entry) map.set(id, entry); };

let stop = null;

export async function activate(coda) {
  const views = new Set(), disposables = [];
  const projects = new Map(), threads = new Map(), runtime = new Map(), rank = new Map();
  // 查过的目录里生效的插件（`locateProject` 的 effective），和每个目录最近一次查询的序号。头一遍查完（surveyed）之前不说有没有管家目录。
  const effective = new Map(), asked = new Map(), inspecting = new Set();
  let surveyed = false;
  let settings = { agent: null, character: 'pina', project: '' };
  let replayed = false, topRank = 0, batch = null;
  let chosen = null, machineId = null, pendingCount = null, countRun = 0, proposed = null, preparing = null, stopped = false;
  let state = null;

  const snapshot = () => {
    const project = surveyed ? locateProject([...projects.values()], effective, settings.project, chosen) : null;
    return { agent: settings.agent, character: settings.character, project, pendingCount,
      ...butlerThreads([...threads.values()], runtime, project?.status === 'ready' ? project.id : null, rank) };
  };
  const update = () => {
    if (stopped) return;
    const next = snapshot();
    if (next.project && next.project.status !== 'missing') proposed = null;
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    for (const view of views) view.postMessage({ type: 'state', ...state });
  };
  const watch = async (name, fn, options) => {
    const watcher = await coda.watch(name, fn, options);
    if (stopped) { watcher.dispose(); return; }
    disposables.push(watcher);
  };
  const readProjects = async () => {
    const entries = await coda.list(PROJECT, LOCAL);
    projects.clear();
    for (const entry of entries) projects.set(entry.id, entry);
  };
  const control = () => ({ kind: CONTROL, id: machineId });

  // 只问可能是管家目录的：空目录，和设置里指定的那个。
  const relevant = entry => entry.spec?.provider === 'empty' || entry.id === settings.project;
  // 一个目录现在生效的插件，由宿主算。`plugin-contributions` 不在任何权限组里，经控制面的只读查询问。
  // 只认最近一次问的结果；问不到就保留上一次的，返回这次的错误。
  const inspect = async id => {
    const run = (asked.get(id) ?? 0) + 1;
    asked.set(id, run);
    try {
      const { result } = await coda.query(control(), 'query', { kind: PROJECT, id, operation: 'plugin-contributions' });
      if (asked.get(id) === run) effective.set(id, new Set(result.plugins.map(each => each.plugin)));
      return null;
    } catch (error) { return error; }
  };
  // 查这几个目录（默认所有相关的），查完推状态；返回头一个错误。
  const survey = async (entries = [...projects.values()].filter(relevant)) => {
    const run = Promise.all(entries.map(entry => inspect(entry.id)));
    inspecting.add(run);
    const failures = await run.finally(() => inspecting.delete(run));
    update();
    return failures.find(Boolean) ?? null;
  };
  // 目录或设置变了：只重查那一个。控制面就绪之前的由激活时的头一遍带上。
  const recheck = id => {
    const entry = projects.get(id);
    if (machineId && entry && relevant(entry)) survey([entry]);
  };

  const readSettings = values => {
    settings = { agent: agentOf(values['space-butler.agent']), character: characterOf(values['space-butler.character']), project: projectIdOf(values['space-butler.project']) };
    update();
    recheck(settings.project);
  };

  // 一次只有最新一次查询的结果算数；查询失败或后端不支持就是未知。
  const refreshCount = async () => {
    if (!machineId) return;
    const run = ++countRun;
    let count = null;
    try { count = countOf(await coda.query(control(), 'pending-count', {})); } catch {}
    if (run !== countRun) return;
    pendingCount = count;
    update();
  };

  // 待签列表一页页读（next 是下一页的游标），读到那条提议或读完。
  const queuedProposal = async () => {
    let cursor;
    do {
      const page = await coda.query(control(), 'actions', { state: 'pending', ...(cursor ? { cursor } : {}) });
      const found = actionsOf(page).find(action => isProposal(action, machineId));
      if (found) return found.id;
      cursor = page?.next;
    } while (cursor);
    return null;
  };

  const prepareProject = async (force) => {
    try { await readProjects(); } catch (error) {
      return { ok: false, status: 'error', error: { code: error?.code ?? 'error', message: `读不到本机的目录：${error?.message ?? error}` } };
    }
    if (!machineId) return { ok: false, status: 'error', error: { code: 'unavailable', message: '本机的控制面还没就绪' } };
    // 提议前把相关目录重查一遍；有查不到的就不知道是不是已经有了，不提议。
    const failure = await survey();
    surveyed = true;   // 激活时的头一遍可能还没查完
    update();
    const located = snapshot().project;
    if (located.status !== 'missing') return { ok: true, status: 'exists', project: located };
    if (failure) return { ok: false, status: 'error', error: { code: failure.code ?? 'error', message: `读不到目录里生效的插件：${failure.message ?? failure}` } };
    // 宿主未必让待签列表认出插件自己发起的项，所以刚排进去的那条记在 proposed 里，待签队列清空（0）或目录出现才放弃它；
    // 强制只是这一次不复用它，新的提议排上了才换掉它。
    // 读不到待签列表就不知道有没有排着，不提议，交给用户重试。
    let queued;
    try { queued = await queuedProposal(); } catch (error) {
      return { ok: false, status: 'error', error: { code: error?.code ?? 'error', message: `读不到控制面的待签：${error?.message ?? error}` } };
    }
    if (!queued && proposed && !force) {
      // 内存里的待签数可能还是入队前的旧值：现查一次，明确为 0 才算队列清空，可以重提。
      let fresh = null;
      try { fresh = countOf(await coda.query(control(), 'pending-count', {})); } catch {}
      if (fresh === 0) proposed = null;
    }
    // 查待签期间，watch 可能已经收到了管家目录。
    await Promise.all(inspecting);
    const current = snapshot().project;
    if (current.status !== 'missing') return { ok: true, status: 'exists', project: current };
    if (queued) return { ok: true, status: 'reused', actionId: queued, canForce: true };
    // 旧编号只能防止重复提议，其他操作也可能让待签数不为零。
    if (proposed && !force) return { ok: true, status: 'unconfirmed', actionId: proposed, canForce: true };
    let called;
    try {
      called = await coda.call(control(), 'invoke', { kind: MACHINE, id: machineId, operation: 'create-project',
        input: { provider: 'empty', name: NAME, plugins: Object.fromEntries(NEEDED.map(id => [id, { enabled: true }])) }, reason: '准备一个可使用控制面工具的管家会话目录', mode: 'propose' });
    } catch (error) {
      // 明确拒绝（forbidden）或确定没调成（effects: none）可以直接重试；超时、断线等可能已经送达，是 unknown，要先去控制面核对。
      const status = error?.code === 'forbidden' ? 'rejected' : error?.effects === 'none' ? 'error' : 'unknown';
      return { ok: false, status, error: { code: error?.code ?? 'error', message: error?.message ?? String(error) } };
    }
    if (called?.state === 'pending' && called.actionId) { proposed = called.actionId; return { ok: true, status: 'pending', actionId: proposed }; }
    return { ok: false, status: 'unknown', error: { code: 'unknown', message: '控制面没有给出明确的结果，请到控制面页确认' } };
  };

  coda.views.register('butler', {
    open(view) {
      views.add(view);
      view.onClose(() => views.delete(view));
      view.onMessage(async message => {
        if (message?.type === 'hello') { update(); view.postMessage({ type: 'state', ...state }); }
        // 用户展开了面板：改环境里的插件开关不会惊动目录记录，这时重查一遍。
        else if (message?.type === 'refresh') { if (surveyed) await survey(); }
        else if (message?.type === 'selectProject') {
          if (typeof message.id === 'string' && projects.has(message.id)) { chosen = message.id; update(); }
        } else if (message?.type === 'prepareProject') {
          preparing ??= prepareProject(message.force === true).finally(() => { preparing = null; });
          view.postMessage({ type: 'prepared', request: message.request, ...await preparing });   // 回显这一轮的 request，页面只认自己在等的那一轮
        }
      });
    },
  });

  disposables.push(coda.settings.onChange(readSettings));
  readSettings(await coda.settings.get());

  // watch 返回前的初始回放只填表。逐条重算会为每个会话扫描并排序整张会话表，拖迟浮窗首条状态。
  await readProjects();
  await watch(PROJECT, event => { apply(projects, event); if (replayed) { update(); recheck(event.id); } }, LOCAL);

  for (const entry of await coda.list(THREAD, LOCAL)) threads.set(entry.id, entry);
  await watch(THREAD, event => { apply(threads, event); if (replayed) update(); }, LOCAL);
  // 侧栏顺序：`threads` 的初始回放（watch 返回前）按侧栏新到旧投递，依次记秩 0、1、2…；之后新到的会话与有动静的会话排到最前。
  // 同一批（同一微任务里同步投递）的几条共用一个更小的基准秩，按到达顺序落在它与上一个最前之间，保持宿主给的先后。
  await watch('threads', ({ type, id, object }) => {
    if (type === 'DELETED') { runtime.delete(id); rank.delete(id); } else {
      runtime.set(id, object);
      if (!replayed) rank.set(id, rank.size);
      else {
        if (!batch) { batch = { base: --topRank, count: 0 }; queueMicrotask(() => { batch = null; }); }
        const n = batch.count++;
        rank.set(id, batch.base + n / (n + 1));
      }
    }
    if (replayed) update();
  });
  replayed = true;
  update();

  machineId = (await coda.list(CONTROL, LOCAL))[0]?.id ?? null;
  await watch(CONTROL, ({ type, id }) => { if (type !== 'DELETED') machineId = id; refreshCount(); }, LOCAL);
  await refreshCount();
  await survey();
  surveyed = true;
  update();

  stop = () => {
    stopped = true;
    for (const disposable of disposables.splice(0)) disposable.dispose();
    views.clear();
  };
}

export function deactivate() { stop?.(); stop = null; }
