// 研究记忆：在本机登记一条 memory/engine@1 记录，处理六个工具；按会话工作区的项目 ID 定位记忆（存在插件状态目录里，同一项目的会话共用）。
// 本机的会话省略 target 与 project 即用自己的工作区。空间里别的机器上的会话经 target 指到这条记录、再用 project 指明持有机上的项目时，
// 只有持有方在设置 memory.shared 里开放的研究仓放行：每次调用都读当时的设置，调用方给的 project、记录里公布的列表都不算授权，撤销立即生效。
// 开放的仓由持有端的本机调用准备（检查并导入旧仓内记忆、建空日志，见 lib/service.mjs）：开放当下按已生效的那份设置对已知会话补做一次，之后本机每次调用都会补；共享调用只按项目 ID 读写。
//
// 同仓默认路径（0.5）：本机会话照旧省略 target 与 project。宿主按目录给出规范化的 Git origin（coda/project@1 的 repository-identity，
// 含主机与完整仓库路径，不含机器名和本地路径）；同一 origin 就是同一个研究仓，不看路径、分支和显示名，origin 为 null 的目录只用自己的记忆。
//   · 公布：每台在后台按已登记的目录查出哪些项目有非空日志、各属哪个仓，把 { repo: origin 的摘要, project } 写进记录的 held，
//     不等会话开口；空日志、memory.retired 里停用的不公布。
//   · 选路：本机会话的每次调用，在本机（含同机别的检出）与别台公布的 held 里找这个仓的非空日志：恰好一份就用它（别台的经 ctx.query/ctx.call
//     转给持有机，parent 仍是发起会话）；一份都没有才用自己的项目（第一次 note 建出，旧仓内记忆也只在这时导入）；多于一份就停下报 repo_conflict，
//     各份原样保留。已知持有机连不上报 holder_offline，不返回空、不在本机另建。
//   · 持有端：别台来的调用不带 project 就是同仓转发：不信任何参数，按真实发起会话的工作区查出它的目录、再向宿主问那个目录的 origin，
//     只有本机公布着同一仓的非空日志才读写；带 project 的仍是 0.4 的显式共享，只认 memory.shared。
// 这里只做宿主适配：发布记录、来源与授权校验、工作区解析、选路与转发，把六个工具路由到 lib/service.mjs。不碰文件系统，不订阅任何事件。
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { isAbsolute } from 'node:path';
import { OPERATIONS, READ_ONLY } from './lib/definitions.mjs';
import { safeProjectId } from './lib/queue.mjs';
import * as service from './lib/service.mjs';
import { readMachineSettings, readSettings, writeMachineSettings } from './lib/settings.mjs';

const ENGINE = 'memory/engine@1', MACHINE = 'coda/machine@1', THREAD = 'coda/thread@1', PROJECT = 'coda/project@1', KEY = 'local';
// 转给持有机时，这几种失败说明那台此刻够不着（不是业务上的拒绝）。
const UNREACHABLE = new Set(['peer_offline', 'timeout', 'service_unavailable', 'interrupted']);
const RETRY_FIRST = 5_000, RETRY_MAX = 300_000;

// memory.shared：一行一个 { project: 持有机上的项目 ID, name: 仓名 }。ID 编不成状态目录名的行丢掉，同 ID 取第一行，仓名留空用 ID。
function readShared(raw = {}) {
  const rows = Array.isArray(raw['memory.shared']) ? raw['memory.shared'] : [], seen = new Set(), shared = [];
  for (const row of rows) {
    const project = typeof row?.project === 'string' ? row.project.trim() : '', name = typeof row?.name === 'string' ? row.name.trim() : '';
    try { safeProjectId(project); } catch { continue; }
    if (!seen.has(project)) shared.push({ project, name: name || project });
    seen.add(project);
  }
  return shared;
}
// memory.retired：这台机器上停用的本机记忆，一行一个 { project }，不公布、不参与选路，文件原样留着。
const readRetired = (raw = {}) => Array.isArray(raw['memory.retired'])
  ? raw['memory.retired'].map(row => typeof row?.project === 'string' ? row.project.trim() : '').filter(Boolean) : [];
// 记录里只放 origin 的摘要：同仓比对够用，不把仓库地址写进空间里的记录。
const repoKey = identity => createHash('sha256').update(identity).digest('hex').slice(0, 32);
// 别台记录的 held：解析不了或形状不对的行丢掉。
function readHeld(text) {
  let rows;
  try { rows = JSON.parse(text ?? '[]'); } catch { return []; }
  return Array.isArray(rows) ? rows.filter(row => typeof row?.repo === 'string' && typeof row?.project === 'string' && row.project) : [];
}
// 结果带回项目 ID：wake 总带（持有方由此知道要填进 memory.shared 的 ID）；显式共享的调用另把它写进续调用的 next 与压缩提示的 nap，
// 调用方照抄它们就不会丢项目（target 由调用方照旧给）。同仓转发的不带：发起会话照旧省略 project，每次由它那台重新选路。
const tag = (operation, result, project, explicit) => ({
  ...result,
  ...operation === 'wake' && { project },
  ...explicit && result.next && { next: { ...result.next, project } },
  ...explicit && result.nap && { nap: { ...result.nap, project, instruction: `${result.nap.instruction} 这是共享的远程记忆：提交时只传 target（与本次调用相同）、project=${project}、block、summary 四项，不要把整个 nap 对象传回。` } },
});

const report = what => error => console.error(`研究记忆：${what}：${error?.message ?? error}`);
const disposables = [];

// `schedule`、`cancel` 只为测试里不真等：重试的计时器可以换掉。
export async function activate(coda, { schedule = setTimeout, cancel = clearTimeout, regexMs, clock } = {}) {
  const stateDir = coda.plugin.state, knownProjects = new Set(), sessions = new Map();
  // 同仓选路的现状：本机登记的目录、查过的 origin、本机公布的非空日志、别台记录公布的非空日志。
  const projects = new Set(), identities = new Map(), peers = new Map();
  let held = [], refreshing = null, dirty = false;
  let settings = readSettings(readMachineSettings(stateDir)), shared = [], offered = [], deferred = false, machineId = null, machineName = null;
  let started = false, stopped = false, pending = false, publishing = null, timer = null, delay = RETRY_FIRST, notified = false;
  let saving = Promise.resolve();
  disposables.push({ dispose() {
    stopped = true;
    if (timer !== null) cancel(timer);
    timer = null;
    return Promise.all([saving, publishing, refreshing]);
  } });

  // 只有一个待发布状态：发布时读的是当时最新的机器名和项目数；失败按退避重试。引擎没有外部依赖，登记了就是就绪。
  const flush = () => {
    if (!publishing) publishing = Promise.resolve().then(publish);
    return publishing;
  };
  async function publish() {
    try {
      while (pending && !stopped) {
        pending = false;
        try {
          await coda.replace(ENGINE, [{ key: KEY, spec: { name: machineName || hostname(), status: '就绪', projects: knownProjects.size, ...shared.length && { repos: JSON.stringify(shared.map(({ name, project }) => ({ name, project }))) }, ...held.length && { held: JSON.stringify(held) } }, status: { ready: true } }]);
          delay = RETRY_FIRST;
        } catch (error) {
          pending = true;
          report('登记记录失败')(error);
          if (!stopped && timer === null) {
            timer = schedule(() => { timer = null; return flush(); }, delay);
            delay = Math.min(delay * 2, RETRY_MAX);
          }
          return;
        }
      }
    } finally { publishing = null; }
  }
  // 每份设置串行处理：先落盘机器层设置，写成功才换内存里的设置（内存与落盘始终是同一版本），再按宿主这份 memory.shared 发布开放列表、准备新开放的仓。
  // 落盘失败不影响发布（发现与放行都以宿主的 memory.shared 为准），但 memoryDir 与生效的不同时推迟一切准备（deferred）：
  // 不拿旧目录为还没准备的仓建空日志遮住旧记忆；宿主再存一次同样的设置、落盘成功后，补做推迟的准备。
  const save = raw => {
    const next = readSettings(raw);
    saving = saving.then(async () => {
      if (stopped) return;
      try {
        await writeMachineSettings(stateDir, next);
        settings = next;
      } catch (error) { report('保存机器层设置失败，沿用上一份设置')(error); }
      deferred = next.memoryDir !== settings.memoryDir;
      refresh(); // memory.retired 可能变了
      await share(raw);
    });
    return saving;
  };
  const publishLater = () => { pending = true; if (started && timer === null) flush(); };

  // 调用方的机器号和本机号都必须已知；任何一个缺失都拒绝，且发生在查工作区、读写文件之前。返回调用是否来自别的机器。
  const isRemote = async ctx => {
    const caller = ctx?.caller?.machine;
    const forbidden = () => coda.error('forbidden', '记忆引擎只允许本机的会话调用', { effects: 'none' });
    if (typeof caller !== 'string' || !caller) throw forbidden();
    let id = machineId;
    if (!id) {
      try { id = (await coda.list(MACHINE, { scope: 'local' })).find(entry => entry?.local)?.id; }
      catch { throw forbidden(); }
    }
    if (!id) throw forbidden();
    return id !== caller;
  };
  // 别的机器的调用：project 必须是此刻设置里开放着的；forget 只在持有机本机用。未开放、已撤销、没给 project 都是同一个拒绝。
  const requireShared = async (operation, project) => {
    const forbidden = () => coda.error('forbidden', '这个研究仓没有对空间开放，或开放已撤销', { effects: 'none' });
    if (typeof project !== 'string' || !readShared(await coda.settings.get()).some(row => row.project === project)) throw forbidden();
    if (operation === 'forget') throw coda.error('forbidden', 'forget 只能在持有机本机使用', { effects: 'none' });
  };
  const sessionOf = (ctx, what) => {
    const parent = ctx?.caller?.parent;
    if (parent?.kind !== THREAD || typeof parent.id !== 'string' || !parent.id) {
      throw coda.error('no_session', `记忆工具需要会话${what}`, { effects: 'none' });
    }
    return parent;
  };
  const workspaceOf = async parent => {
    let workspace;
    try { workspace = await coda.query(parent, 'workspace'); }
    catch (error) {
      if (error?.code === 'not_found' || error?.code === 'no_session') {
        throw coda.error('no_session', '找不到调用记忆工具的会话', { effects: 'none' });
      }
      throw coda.error('workspace_unavailable', `无法取得会话的工作区（${error?.message ?? error}）`, { effects: 'none' });
    }
    const { path, project, state } = workspace ?? {};
    if (state !== 'ready' || typeof path !== 'string' || !isAbsolute(path) || typeof project?.id !== 'string' || !project.id) {
      throw coda.error('workspace_unavailable', `会话的工作区缺少就绪的检出目录或项目（${state ?? '未知'}）`, { effects: 'none' });
    }
    return { path, projectId: project.id };
  };
  // 一个目录的仓库身份：宿主给的规范化 origin，没有可靠来源时为 null。查不到就抛，由调用处说清状态。
  const identityOf = async id => {
    const identity = (await coda.query({ kind: PROJECT, id }, 'repository-identity', {}))?.identity;
    if (identity !== null && (typeof identity !== 'string' || !identity)) throw new Error('宿主给出的仓库身份不合规');
    return identity;
  };
  const unconfirmed = error => coda.error('identity_unavailable',
    `无法确认这个目录属于哪个 Git 仓库（${error?.message ?? error}）：同仓的记忆可能在别处，为免另建副本，这次没有读写；稍后重试`, { effects: 'none' });
  const local = row => ({ ...row, local: true });
  const where = hit => hit.peer ? `${hit.peer.name} 的项目 ${hit.project}` : `本机的项目 ${hit.project}`;
  const conflict = hits => coda.error('repo_conflict',
    `这个研究仓在空间里有 ${hits.length} 份非空记忆（${hits.map(where).join('、')}），为免混写，这次没有读写，各份原样保留。`
    + '选定继续用的一份，在其余每份所在的机器上把它的项目 ID 加进研究记忆设置 memory.retired（那份留在原处，不删不改），之后各端默认都用选定的那份；从设置里删掉即恢复。',
    { effects: 'none' });
  const total = projectId => service.total({ projectId, repoDir: null, stateDir, settings });

  // 后台：按已登记的目录重算本机公布的非空日志；进行中再要一次就在结束后接着算。
  const refresh = () => {
    dirty = true;
    refreshing ??= (async () => {
      try { while (dirty && !stopped) { dirty = false; await computeHeld(); } } finally { refreshing = null; }
    })();
    return refreshing;
  };
  async function computeHeld() {
    const retired = readRetired(await coda.settings.get()), next = [];
    for (const project of projects) {
      if (retired.includes(project)) continue;
      try {
        if (!await total(project)) continue;
        if (!identities.has(project)) identities.set(project, await identityOf(project));
        const identity = identities.get(project);
        if (identity) next.push({ repo: repoKey(identity), project });
      } catch (error) { report(`查不到项目 ${project} 的记忆或来源，暂不公布`)(error); }
    }
    if (JSON.stringify(next) !== JSON.stringify(held)) { held = next; publishLater(); }
  }

  // 本机会话的选路：返回本机要读写的 { projectId, repoDir, prepare, repo? }，或别台的 { peer, project }。
  async function route(projectId, path) {
    const own = { projectId, repoDir: path, prepare: !deferred && shared.some(row => row.project === projectId) };
    let identity;
    try { identity = await identityOf(projectId); } catch (error) { throw unconfirmed(error); }
    identities.set(projectId, identity);
    projects.add(projectId);
    if (identity === null) return own; // 没有可靠来源：不据名称串仓，只用自己的
    const repo = repoKey(identity), retired = readRetired(await coda.settings.get());
    await refreshing;
    const hits = [];
    if (!retired.includes(projectId) && await total(projectId)) hits.push(local({ project: projectId }));
    for (const row of held) if (row.repo === repo && row.project !== projectId) hits.push(local(row));
    for (const peer of peers.values()) for (const row of peer.held) if (row.repo === repo) hits.push({ peer, project: row.project });
    if (hits.length > 1) throw conflict(hits);
    const [hit] = hits;
    if (hit?.peer) return hit;
    if (hit && hit.project !== projectId) return { projectId: hit.project, repoDir: null, prepare: false, repo };
    if (!hit && retired.includes(projectId)) {
      throw coda.error('retired', `本机这个目录的记忆（项目 ${projectId}）已在设置 memory.retired 里停用，空间里也没有这个仓别的记忆：从设置里删掉它即恢复使用`, { effects: 'none' });
    }
    return { ...own, repo };
  }

  // 持有端：别台转来的同仓调用。不信参数，按真实发起会话的目录查 origin，只认本机公布着的同仓非空日志。
  async function holding(ctx) {
    const parent = sessionOf(ctx, '来源');
    let project;
    try { project = (await coda.query(parent, 'workspace'))?.project?.id; }
    catch (error) { throw coda.error('workspace_unavailable', `无法确认发起会话所在的目录（${error?.message ?? error}）`, { effects: 'none' }); }
    if (typeof project !== 'string' || !project) throw coda.error('workspace_unavailable', '发起会话没有所在目录', { effects: 'none' });
    let identity;
    try { identity = await identityOf(project); } catch (error) { throw unconfirmed(error); }
    if (identity === null) throw coda.error('forbidden', '发起会话的目录没有可确认的仓库来源，不能读写这台的同仓记忆', { effects: 'none' });
    await refreshing;
    const rows = held.filter(row => row.repo === repoKey(identity));
    if (rows.length > 1) throw conflict(rows.map(local));
    if (!rows.length) throw coda.error('not_holder', '这台机器上已没有这个研究仓的非空记忆（可能已停用）：稍后重试即按最新公布的位置选路', { effects: 'none' });
    return rows[0].project;
  }

  // 转给持有机：parent 仍是发起会话（ctx.query、ctx.call），持有端据此核对来源。
  async function forward(operation, input, ctx, { peer, project }) {
    const readOnly = READ_ONLY.includes(operation);
    try {
      const result = await (readOnly ? ctx.query : ctx.call)({ kind: ENGINE, id: peer.id }, operation, input);
      return operation === 'wake' ? { ...result, machine: peer.name } : result;
    } catch (error) {
      if (!UNREACHABLE.has(error?.code)) throw error;
      const effects = readOnly ? 'none' : error.effects ?? 'unknown';
      throw coda.error('holder_offline', `这个研究仓的记忆在 ${peer.name}（项目 ${project}），那台现在连不上（${error.code}）：`
        + `${effects === 'none' ? '这次没有读写' : '这次写入是否生效未知，等它上线后先 wake 或 recall 核对再决定，不要直接重记'}，也没有在本机另建副本；等它上线再试`, { effects });
    }
  }

  const handle = operation => async (input, ctx) => {
    const remote = await isRemote(ctx), explicit = remote && input?.project !== undefined;
    let target;
    if (explicit) {
      await requireShared(operation, input.project);
      sessionOf(ctx, '来源');
      target = { projectId: input.project, repoDir: null };
    } else if (remote) {
      target = { projectId: await holding(ctx), repoDir: null };
    } else {
      if (input?.project !== undefined) throw coda.error('invalid_argument', '本机的会话省略 target 与 project，作用于当前研究仓', { effects: 'none' });
      const parent = sessionOf(ctx, '的工作区来定位研究仓');
      const { path, projectId } = await workspaceOf(parent);
      sessions.set(projectId, parent);
      target = await route(projectId, path);
    }
    const projectId = target.peer ? target.project : target.projectId;
    if (!knownProjects.has(projectId)) {
      knownProjects.add(projectId);
      publishLater();
    }
    if (input === null) throw coda.error('invalid_argument', '参数必须是对象', { effects: 'none' });
    if (target.peer) return forward(operation, input, ctx, target);
    const { project, ...rest } = input;
    try {
      const result = await service[operation]({ projectId, repoDir: target.repoDir, stateDir, settings, ...remote ? { remote, regexMs, clock, signal: ctx.signal } : { prepare: target.prepare } }, rest);
      // 本机这个仓的第一份非空日志：随即公布，别台之后默认用它。
      if (target.repo && !held.some(row => row.project === projectId) && await total(projectId)) refresh();
      return tag(operation, result, projectId, explicit);
    } catch (error) {
      // 业务层的错误码（definitions.mjs 的 fail）原样透传给调用方；别的错误照常抛出。
      throw /^[a-z_]+$/.test(error?.code ?? '') && !error.effects ? coda.error(error.code, error.message) : error;
    }
  };
  for (const operation of OPERATIONS) disposables.push(coda.handle(ENGINE, operation, handle(operation)));

  // 公布的开放列表随设置变；它只供发现，放行不看它。
  // 新开放的仓：用记得的本机会话现查它此刻的工作区，项目身份对得上才补做准备（会话没了、工作区换了项目就不做，等本机下一次调用）。
  const prepare = async project => {
    const parent = sessions.get(project);
    if (!parent) return;
    try {
      const { path, projectId } = await workspaceOf(parent);
      if (projectId === project) await service.wake({ projectId, repoDir: path, stateDir, settings, prepare: true }, {});
    } catch (error) { report(`准备开放的研究仓 ${project} 失败，等本机的下一次调用`)(error); }
  };
  // offered 是上一次按生效设置准备过的开放列表：推迟期间不前进，恢复后新开放的仓仍算「新」。
  const share = raw => {
    const next = readShared(raw);
    if (JSON.stringify(next) !== JSON.stringify(shared)) {
      shared = next;
      publishLater();
    }
    if (deferred) return;
    const added = next.filter(row => !offered.some(old => old.project === row.project));
    offered = next;
    return Promise.all(added.map(row => prepare(row.project)));
  };
  disposables.push(coda.settings.onChange(next => {
    notified = true;
    return save(next);
  }));
  const snapshot = await coda.settings.get();
  if (!notified) save(snapshot);
  await saving;
  if (stopped) return;
  try {
    const watcher = await coda.watch(MACHINE, ({ type, entry }) => {
      if (stopped || entry?.local === false) return;
      machineId = type === 'DELETED' ? null : entry?.id ?? null;
      machineName = type === 'DELETED' ? null : entry?.spec?.name ?? null;
      publishLater();
    }, { scope: 'local' });
    if (stopped) { watcher.dispose(); return; }
    disposables.push(watcher);
  } catch (error) { report('读不到本机的机器名，用主机名')(error); }
  // 本机登记的目录：后台据此公布哪些项目有非空日志，不等会话开口。
  try {
    const watcher = await coda.watch(PROJECT, ({ type, entry }) => {
      if (stopped || entry?.local === false || typeof entry?.id !== 'string') return;
      identities.delete(entry.id);
      if (type === 'DELETED') projects.delete(entry.id); else projects.add(entry.id);
      refresh();
    }, { scope: 'local' });
    if (stopped) { watcher.dispose(); return; }
    disposables.push(watcher);
  } catch (error) { report('读不到本机登记的目录，只按会话所在的目录选路')(error); }
  // 别台的引擎记录：它们公布的同仓非空日志（断线期间保留最后一份，转过去连不上时如实报 holder_offline）。
  try {
    const watcher = await coda.watch(ENGINE, ({ type, entry }) => {
      if (stopped || entry?.local !== false || typeof entry?.id !== 'string') return;
      if (type === 'DELETED') peers.delete(entry.id);
      else peers.set(entry.id, { id: entry.id, name: entry.spec?.name || entry.id, held: readHeld(entry.spec?.held) });
    }, { scope: 'available' });
    if (stopped) { watcher.dispose(); return; }
    disposables.push(watcher);
  } catch (error) { report('读不到别台的研究记忆记录，只用本机的记忆')(error); }
  started = true;
  pending = true;
  await flush();
}

export async function deactivate() {
  await Promise.all(disposables.splice(0).map(disposable => disposable.dispose()));
}
