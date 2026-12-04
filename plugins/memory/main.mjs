// 研究记忆：在本机登记一条 memory/engine@1 记录，处理六个工具；按会话工作区的项目 ID 定位记忆（存在插件状态目录里，同一项目的会话共用）。
// 本机的会话省略 target 与 project 即用自己的工作区。空间里别的机器上的会话经 target 指到这条记录、再用 project 指明持有机上的项目时，
// 只有持有方在设置 memory.shared 里开放的研究仓放行：每次调用都读当时的设置，调用方给的 project、记录里公布的列表都不算授权，撤销立即生效。
// 开放的仓由持有端的本机调用准备（检查并导入旧仓内记忆、建空日志，见 lib/service.mjs）：开放当下按已生效的那份设置对已知会话补做一次，之后本机每次调用都会补；共享调用只按项目 ID 读写。
//
// 同仓默认路径（0.5）：本机会话照旧省略 target 与 project。宿主按目录给出规范化的 Git origin（coda/project@1 的 repository-identity，
// 含主机与完整仓库路径，不含机器名和本地路径）；同一 origin 就是同一个研究仓，不看路径、分支和显示名，origin 为 null 的目录只用自己的记忆。
//   · 公布：每台在后台按已登记的目录查出哪些项目有非空日志、各属哪个仓，把 { repo: origin 的摘要, project } 写进记录的 held，
//     不等会话开口；空日志、memory.retired 里停用的不公布。首写、转发写、导入与写后失败都经 touched 收口：从空变非空的写会等到重算
//     与发布完成才返回（发布失败只记日志重试，不推翻已生效的写入）。
//   · 选路：本机会话的每次调用，在本机（含同机别的检出）与别台的 held 里找这个仓的非空日志：恰好一份就用它（别台的经 ctx.query/ctx.call
//     转给持有机，parent 仍是发起会话）；判空（一份都没有）先实时问每台已知引擎——记录与本机 flush 都是滞后的副本，等它们证明不了
//     别台此刻没有（对每台做一次 where 只读查询，持有端按发起会话现查回答，不返回笔记、不绑定、不迁移）；拿不准就重扫重查并报
//     discovery_incomplete，不读写不另建；多于一份就停下报 repo_conflict，各份原样保留。已知持有机连不上报 holder_offline，
//     不返回空、不在本机另建。别台公布的行带 off/mismatch 只供发现，读写由持有端现查定夺。引擎记录尚未跟随到达的冷启动窗口，
//     插件拿不到可判的宿主信号（目录跟随的进度对插件 API 不可见）：已知范围内没有就是没有，普通会话照常本地首写；真有别台历史时
//     记录到达后的下一次调用如实报冲突，按 memory.retired 选定即接回，要确定接回用显式开放（memory.shared）。
//   · 持有端：别台来的调用不带 project 就是同仓转发（where 不带 project 即同仓位置探测，走同一套判定）：不信任何参数，按真实发起会话的
//     工作区查出它的目录、再向宿主问那个目录的 origin；交出前先做同一份本地判定——本机还有没认出的非空目录（未决项）时保全原件
//     报无法确认，已识别的快照行走快路径，快照没有时现查本机已登记的项目（纯读，不绑定不导入不迁移，未绑定的旧库在内存中比较，
//     无可识别来源的不串仓），先识别同仓非空历史、再判当前目录生效状态：停用、Tag 不符报 holder_disabled，与「没有」（not_holder）
//     分开；memory.retired 只表达用户选型，不参与识别。交出前用已声明的读取权限现查停用/Tag，核实不到就如实拒绝。
//     带 project 的仍是 0.4 的显式共享，只认 memory.shared，不带发起仓的来源。
// 这里只做宿主适配：发布记录、来源与授权校验、工作区解析、选路与转发，把七个工具路由到 lib/service.mjs（where 不进 service，只做判定）。不碰文件系统，不订阅任何事件。
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { isAbsolute } from 'node:path';
import { OPERATIONS, READ_ONLY } from './lib/definitions.mjs';
import { safeProjectId } from './lib/queue.mjs';
import * as service from './lib/service.mjs';
import { readMachineSettings, readSettings, writeMachineSettings } from './lib/settings.mjs';

const ENGINE = 'memory/engine@1', MACHINE = 'coda/machine@1', THREAD = 'coda/thread@1', PROJECT = 'coda/project@1', PLUGIN = 'coda/plugin@1', KEY = 'local';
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
// 别台记录的 held 与 uncertain（JSON 数组字符串）：解析不了或形状不对的行丢掉。
function readList(text) {
  try { const rows = JSON.parse(text ?? '[]'); return Array.isArray(rows) ? rows : []; } catch { return []; }
}
const readHeld = text => readList(text).filter(row => typeof row?.repo === 'string' && typeof row?.project === 'string' && row.project)
  .map(({ repo, project, state }) => ({ repo, project, ...['off', 'mismatch'].includes(state) && { state } }));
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
  // 同仓选路的现状：本机登记的目录（ID → 记录的 spec）、本插件生效的 Tag（null 是还不知道）、三路观察是否建立、
  // 本机公布的非空日志与拿不准的仓（doubt：仓库来源摘要，'*' 是说不出属于哪个仓）、没有来源的非空日志、别台记录公布的这两样。
  const projects = new Map(), peers = new Map(), watching = { project: false, plugin: false, engine: false };
  let held = [], doubt = [], bare = new Set(), pluginTags = null, refreshing = null, dirty = false, scanTimer = null, scanDelay = RETRY_FIRST;
  let settings = readSettings(readMachineSettings(stateDir)), shared = [], offered = [], deferred = false, machineId = null, machineName = null;
  let started = false, stopped = false, pending = false, publishing = null, timer = null, delay = RETRY_FIRST, notified = false;
  let saving = Promise.resolve();
  disposables.push({ dispose() {
    stopped = true;
    if (timer !== null) cancel(timer);
    if (scanTimer !== null) cancel(scanTimer);
    timer = scanTimer = null;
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
          await coda.replace(ENGINE, [{ key: KEY, spec: { name: machineName || hostname(), status: '就绪', projects: knownProjects.size, ...shared.length && { repos: JSON.stringify(shared.map(({ name, project }) => ({ name, project }))) }, ...held.length && { held: JSON.stringify(held) }, ...doubt.length && { uncertain: JSON.stringify(doubt) } }, status: { ready: true } }]);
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
      if (started) refresh(); // memory.retired 可能变了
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
  const where = hit => hit.peer ? `${hit.peer.name} 的项目 ${hit.project}` : `本机的项目 ${hit.project}`;
  const conflict = hits => coda.error('repo_conflict',
    `这个研究仓在空间里有 ${hits.length} 份非空记忆（${hits.map(where).join('、')}），为免混写，这次没有读写，各份原样保留。`
    + '选定继续用的一份，在其余每份所在的机器上把它的项目 ID 加进研究记忆设置 memory.retired（那份留在原处，不删不改），之后各端默认都用选定的那份；从设置里删掉即恢复。',
    { effects: 'none' });
  const mismatch = hit => coda.error('repo_mismatch', `${where(hit)}的记忆原属另一个 Git 仓库来源，那个目录现在的 origin 已经不同：为免两个仓混读混写，这次没有读写，原件保留，不自动改归属。`
    + '把那个目录的 origin 改回原来的即恢复，或在它所在机器的 memory.retired 停用这份', { effects: 'none' });
  const disabled = hit => coda.error('holder_disabled', `这个研究仓的记忆在${where(hit)}，研究记忆插件在那个目录没有生效（目录里停用、插件 Tag 与目录的不匹配，或此刻核实不到生效状态）：`
    + '恢复生效后再用；这次没有读写，也没有另建副本', { effects: 'none' });
  const incomplete = reasons => coda.error('discovery_incomplete', `还不能确认这个研究仓在空间里有没有已有的记忆（${reasons.join('；')}）：为免另建副本，这次没有读写；稍后重试`, { effects: 'none' });
  const notHolder = () => coda.error('not_holder', '这台机器上已没有这个研究仓可用的非空记忆（可能已停用）：稍后重试即按最新公布的位置选路', { effects: 'none' });
  const owner = (projectId, repo, extra = {}) => service.owner({ projectId, repoDir: null, stateDir, settings, ...extra }, repo);
  // 宿主的生效规则：目录里没停用本插件，且插件没写 Tag 或目录带其中之一。
  const effective = id => {
    const spec = projects.get(id);
    return !!spec && pluginTags !== null && !(spec.disabledPlugins ?? []).includes(coda.plugin.id)
      && (!pluginTags.length || (spec.tags ?? []).some(tag => pluginTags.includes(tag)));
  };

  // 后台扫描：按已登记的目录重算本机公布的非空日志。每份非空日志第一次确认来源时写下归属（之后不改），
  // 现在的 origin 与归属不同的标 mismatch，插件在那个目录不生效的标 off：照样公布，别台据此说出状态而不另建。
  // 一个目录这次查不清时保留它上次确认的那行；从没确认过的记进 doubt。进行中再要一次就在结束后接着算。
  const refresh = () => {
    dirty = true;
    refreshing ??= (async () => {
      try { while (dirty && !stopped) { dirty = false; await computeHeld(); } } finally { refreshing = null; }
    })();
    return refreshing;
  };
  async function computeHeld() {
    const retired = readRetired(await coda.settings.get()), next = [], unsure = new Set(), plain = new Set();
    if (!watching.project || pluginTags === null) unsure.add('*');
    for (const project of projects.keys()) {
      if (retired.includes(project)) continue;
      const before = held.filter(row => row.project === project);
      try {
        const found = await owner(project);
        if (!found.total) continue;
        let identity;
        try { identity = await identityOf(project); } catch (error) {
          if (!found.repo) throw error;
          if (!stopped) report(`查不到项目 ${project} 的来源，沿用上次确认的归属`)(error);
          next.push(...before.length ? before : [{ repo: found.repo, project }]);
          continue;
        }
        const current = identity && repoKey(identity), repo = found.repo ?? (current && (await owner(project, current)).repo);
        if (!repo) { plain.add(project); continue; }
        next.push({ repo, project, ...current !== repo ? { state: 'mismatch' } : !effective(project) && { state: 'off' } });
      } catch (error) {
        if (!stopped) report(`查不到项目 ${project} 的记忆或来源，保留上次确认的归属`)(error);
        if (before.length) next.push(...before); else unsure.add('*');
      }
    }
    const changed = JSON.stringify([next, [...unsure]]) !== JSON.stringify([held, doubt]);
    held = next; doubt = [...unsure]; bare = plain;
    if (changed) publishLater();
    if (started) retryScan();
  }
  // 观察没建立或扫描有拿不准的，按退避重来，恢复后别台随即看到。
  const retryScan = () => {
    if (!doubt.length && Object.values(watching).every(Boolean)) { scanDelay = RETRY_FIRST; return; }
    if (stopped || scanTimer !== null) return;
    scanTimer = schedule(() => { scanTimer = null; return rescan(); }, scanDelay);
    scanDelay = Math.min(scanDelay * 2, RETRY_MAX);
  };
  const rescan = async () => { await observe(); return refresh(); };
  // 公布的唯一入口：一次调用碰过的项目还没公布、又已有非空日志，就重算并等到发布完成再返回（写操作；发布失败
  // 只记日志按退避重试，不推翻已生效的写入）。本机首写、同仓转发的写、显式共享的远程首写、开放时的导入、
  // 条目已写下而后续步骤失败，都经这里；首写的归属已由写入路径在同一把锁内写下，这里只补扫未及的场合。
  // 在 finally 里运行：自己的失败只记日志，绝不上抛。
  const touched = async (projectId, repo, wait) => {
    if (stopped) return;
    if (held.some(row => row.project === projectId) || bare.has(projectId)) return;
    const { total } = await owner(projectId, repo)
      .catch(error => { if (!stopped) report(`查不到项目 ${projectId} 的记忆`)(error); return {}; });
    if (!total || stopped) return;
    try {
      await refresh();
      if (wait && !stopped) await flush();
    } catch (error) { if (!stopped) report(`查项目 ${projectId} 的记忆或来源失败`)(error); }
  };

  // 这一轮还拿不准有没有这个仓的历史的原因：别台记录没读到、本机或别台有查不清的目录（只算说不出仓或正是这个仓的）。
  // denied 是已实时否认过的台（探测里回答了 not_holder），它们公布的 uncertain 已过时，不再算数。
  const unsure = (repo, denied = new Set()) => [
    ...watching.engine ? [] : ['还没读到别台的研究记忆记录'],
    ...doubt.some(key => key === '*' || key === repo) ? ['本机有目录还查不清记忆归属'] : [],
    ...[...peers.values()].filter(peer => !denied.has(peer.id) && peer.uncertain.some(key => key === '*' || key === repo)).map(peer => `${peer.name} 有目录还查不清记忆归属`),
  ];
  const find = (projectId, repo, mine, retired) => [
    ...!retired.includes(projectId) && mine.total ? [{ project: projectId }] : [],
    ...held.filter(row => row.repo === repo && row.project !== projectId),
    ...[...peers.values()].flatMap(peer => peer.held.filter(row => row.repo === repo).map(row => ({ ...row, peer }))),
  ];
  // 持有端交出一份前现查（授权不依赖观察缓存，观察事件只供发现）：设置里的停用、宿主里该目录记录此刻的停用、
  // 本插件记录此刻的生效 Tag，都问宿主；核实不到就如实拒绝，不猜。设置一变，旧记录随即不再放行。
  async function verify(project, repo) {
    if (readRetired(await coda.settings.get()).includes(project)) throw notHolder();
    let spec;
    try { spec = (await coda.get({ kind: PROJECT, id: project }))?.spec ?? {}; } catch { throw notHolder(); }
    let tags;
    try { tags = (await coda.get({ kind: PLUGIN, id: coda.plugin.id }))?.status?.tags ?? []; } catch { throw disabled({ project }); }
    const active = !(spec.disabledPlugins ?? []).includes(coda.plugin.id)
      && (!Array.isArray(tags) || !tags.length || (spec.tags ?? []).some(tag => tags.includes(tag)));
    if (!active) throw disabled({ project });
    let identity;
    try { identity = await identityOf(project); } catch (error) { throw unconfirmed(error); }
    const bound = (await owner(project)).repo; // 未绑定的 0.4 旧库为 null：以目录当前 origin 为准，不凭「还没写归属」判错
    if (bound !== null && bound !== repo || !identity || repoKey(identity) !== repo) throw mismatch({ project });
  }

  // 判空的实时确认：记录与本机 flush 都是滞后的副本，等它们或查本机空间目录都证明不了别台此刻没有。
  // 对每台已知引擎做一次 where 查询（只读，与读写共用持有端判定，自己不返回笔记、不绑定、不迁移）：
  // 持有端按发起目录现查回答，not_holder 即实时没有；探测连不上不能凭陈旧公布放行首写，如实报未决。
  // 返回实时命中与已实时否认的台。不确定与真空仓分开：查不到不是没有。
  const probe = async (repo, ctx) => {
    const hits = [], denied = new Set();
    for (const peer of peers.values()) {
      let result;
      try { result = await ctx.query({ kind: ENGINE, id: peer.id }, 'where', {}); }
      catch (error) {
        if (error?.code === 'not_holder') { denied.add(peer.id); continue; } // 实时回答：没有
        if (UNREACHABLE.has(error?.code)) {
          throw incomplete([`${peer.name} 现在连不上（${error.code}）：可能有这个仓的记忆，不能确认，这次没有另建`]);
        }
        throw error; // 拿不准、冲突、停用、来源不符等如实透传，不落成本机首写
      }
      hits.push({ peer, project: result.project });
      denied.add(peer.id); // 已实时核实：它公布的过时 uncertain 不再算数
    }
    return { hits, denied };
  };

  // 本机会话的选路：返回本机要读写的 { projectId, repoDir, prepare, repo }，或别台的 { peer, project }。
  // 别台公布的 mismatch/off 只是提示，不据以定夺：读写的最终结果由持有端按当前来源与生效范围现查。
  // 判空（一份都没有）前先实时问每台已知引擎：副本滞后、推送未达都问得出实况；引擎记录还没到而空间里
  // 确有别台机器时，peers 暂空只算发现未完成，不当作没有。
  async function route(projectId, path, ctx) {
    const prepare = !deferred && shared.some(row => row.project === projectId), own = { projectId, repoDir: path, prepare, repo: null };
    let identity;
    try { identity = await identityOf(projectId); } catch (error) { throw unconfirmed(error); }
    const repo = identity && repoKey(identity);
    // 0.4 显式开放的本机项目先补准备（导入旧仓内记忆或建空日志），再按结果选路。
    const mine = await owner(projectId, repo, prepare ? { repoDir: path, prepare } : {});
    if (mine.repo && mine.repo !== repo) throw mismatch({ project: projectId });
    if (!repo) return own; // 没有可靠来源：不据名称串仓，只用自己的
    own.repo = repo;
    const retired = readRetired(await coda.settings.get());
    await refreshing;
    let hits = find(projectId, repo, mine, retired), denied = new Set();
    if (!hits.length && peers.size) {
      // 引擎记录尚未到达的冷启动窗口，插件拿不到任何可判的宿主信号（目录跟随的进度对插件 API 不可见，
      // 机器列表与引擎镜像同样滞后）：已知范围内没有就是没有，普通会话照常本地首写；真有别台历史时，
      // 记录到达后的下一次调用会如实报 repo_conflict，按 memory.retired 选定即可接回；要确定接回，用显式开放。
      const probed = await probe(repo, ctx);
      hits = probed.hits;
      denied = probed.denied;
    }
    // 拿不准就先重扫重查再下结论：命中一份也一样——别台可能另有一份还没认出的非空历史，此刻不能确认唯一。
    // 重查的去重合并保留探测的实时命中：副本滞后不应把刚问到的持有抹掉。
    if (unsure(repo, denied).length) {
      await rescan();
      await flush();
      const keyOf = hit => hit.peer ? `${hit.peer.id}/${hit.project}` : hit.project;
      const seen = new Map(hits.map(hit => [keyOf(hit), hit]));
      for (const hit of find(projectId, repo, mine, retired)) seen.set(keyOf(hit), hit);
      hits = [...seen.values()];
      if (unsure(repo, denied).length) throw incomplete(unsure(repo, denied));
    }
    if (hits.length > 1) throw conflict(hits);
    const [hit] = hits;
    if (!hit) {
      if (retired.includes(projectId)) {
        throw coda.error('retired', `本机这个目录的记忆（项目 ${projectId}）已在设置 memory.retired 里停用，空间里也没有这个仓别的记忆：从设置里删掉它即恢复使用`, { effects: 'none' });
      }
      return own;
    }
    if (hit.peer) return hit;
    if (hit.project === projectId) return own;
    await verify(hit.project, repo);
    return { projectId: hit.project, repoDir: null, prepare: false, repo };
  }

  // 持有端：别台转来的同仓调用（含判空的 where 探测）。不信任何参数，按真实发起会话的工作区查出它的目录、
  // 再向宿主问那个目录的 origin。没有旧疑点时已识别的快照行走快路径；快照没有、或旧 doubt 提示本机还有
  // 没认出的非空目录时，按当前来源只读现查一遍可能影响唯一性的非空库（纯读：owner 不带 repo、repoDir、
  // prepare，不绑定、不导入、不建任何东西；未绑定的 0.4 旧库用持有端自己查到的 origin 在内存中比较，
  // 无可识别来源的不串仓）：仍未确认的目录是同仓疑点，保全原件报无法确认；已恢复的当次就允许继续——
  // 同仓多于一份报冲突。先识别非空历史、再判当前目录生效状态：停用、Tag 不符报 holder_disabled，与
  // 「没有这份日志」（not_holder）分开；memory.retired 只表达用户选型，不参与识别。
  async function holding(ctx) {
    const parent = sessionOf(ctx, '来源');
    let project;
    try { project = (await coda.query(parent, 'workspace'))?.project?.id; }
    catch (error) { throw coda.error('workspace_unavailable', `无法确认发起会话所在的目录（${error?.message ?? error}）`, { effects: 'none' }); }
    if (typeof project !== 'string' || !project) throw coda.error('workspace_unavailable', '发起会话没有所在目录', { effects: 'none' });
    let identity;
    try { identity = await identityOf(project); } catch (error) { throw unconfirmed(error); }
    if (identity === null) throw coda.error('forbidden', '发起会话的目录没有可确认的仓库来源，不能读写这台的同仓记忆', { effects: 'none' });
    const repo = repoKey(identity);
    await refreshing;
    const retired = readRetired(await coda.settings.get());
    const rows = held.filter(row => row.repo === repo);
    if (!doubt.some(key => key === '*' || key === repo)) {
      if (rows.length > 1) throw conflict(rows);
      if (rows.length === 1) {
        await verify(rows[0].project, repo);
        return { project: rows[0].project, repo };
      }
    }
    // 现查：快照没有（后台还没扫到），或旧 doubt 提示本机有没认出的非空目录（它可能正是这个仓）。
    const found = [], unresolved = [];
    for (const candidate of projects.keys()) {
      if (retired.includes(candidate)) continue; // 用户停用的不参与选型，其余都要识别
      const { total, repo: bound } = await owner(candidate); // 纯读：本地条数与已知归属
      if (!total) continue;
      let at = bound;
      if (at === null) {
        let candidateIdentity;
        try { candidateIdentity = await identityOf(candidate); } catch { unresolved.push(candidate); continue; } // 仍未确认：同仓疑点，先保全
        if (candidateIdentity === null) continue; // 宿主说没有可识别来源：不是身份错误，不串仓也不挡别的仓
        at = repoKey(candidateIdentity);
      }
      if (at === repo) found.push(candidate);
    }
    if (unresolved.length) throw incomplete(['本机有目录还查不清记忆归属，此刻不能确认这个仓的唯一一份，先保全原件']);
    if (found.length > 1) throw conflict(found.map(project => ({ project })));
    if (!found.length) throw notHolder();
    await verify(found[0], repo); // 再判生效：停用/Tag 不符报 holder_disabled，不与 not_holder 混同
    return { project: found[0], repo };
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
    const remote = await isRemote(ctx), explicit = remote && input?.project !== undefined, wait = !READ_ONLY.includes(operation);
    // where：确认记忆位置，只读、不返回笔记、不绑定、不迁移。别台不带 project 即同仓位置探测，与读写
    // 共用持有端判定（holding），交出前同样的未决与生效检查；本机调用只报本机目录的项目 ID（填显式开放用）。
    if (operation === 'where') {
      if (!remote || explicit) {
        if (explicit) throw coda.error('invalid_argument', 'where 不带 project：它确认发起会话所在目录的记忆位置', { effects: 'none' });
        const parent = sessionOf(ctx, '的工作区来定位研究仓');
        const { projectId } = await workspaceOf(parent);
        return { project: projectId };
      }
      const located = await holding(ctx);
      return { project: located.project };
    }
    let target, sessionProject;
    if (explicit) {
      await requireShared(operation, input.project);
      sessionOf(ctx, '来源');
      target = { projectId: input.project, repoDir: null }; // 不带 repo：不把来访仓的来源绑成持有仓的
    } else if (remote) {
      const held = await holding(ctx);
      target = { projectId: held.project, repo: held.repo, repoDir: null };
    } else {
      if (input?.project !== undefined) throw coda.error('invalid_argument', '本机的会话省略 target 与 project，作用于当前研究仓', { effects: 'none' });
      const parent = sessionOf(ctx, '的工作区来定位研究仓');
      const { path, projectId } = await workspaceOf(parent);
      sessions.set(sessionProject = projectId, parent);
      try { target = await route(projectId, path, ctx); } finally { await touched(projectId, target?.repo, wait); }
    }
    const projectId = target.peer ? target.project : target.projectId;
    if (!knownProjects.has(projectId)) {
      knownProjects.add(projectId);
      publishLater();
    }
    if (input === null) throw coda.error('invalid_argument', '参数必须是对象', { effects: 'none' });
    // wake 另给会话自己目录的本机项目 ID（只在记忆不在本目录时）：按项目 ID 显式开放本机目录时填的是它，不是 project（持有机上的 ID）。
    const here = result => operation === 'wake' && sessionProject && sessionProject !== result.project ? { ...result, localProject: sessionProject } : result;
    if (target.peer) return here(await forward(operation, input, ctx, target));
    const { project, ...rest } = input;
    try {
      return here(tag(operation, await service[operation]({ projectId, repoDir: target.repoDir, stateDir, settings, ...remote ? { remote, regexMs, clock, signal: ctx.signal } : { prepare: target.prepare }, ...target.repo !== null && target.repo !== undefined && { repo: target.repo } }, rest), projectId, explicit));
    } catch (error) {
      // 业务层的错误码（definitions.mjs 的 fail）原样透传给调用方；别的错误照常抛出。
      throw /^[a-z_]+$/.test(error?.code ?? '') && !error.effects ? coda.error(error.code, error.message) : error;
    } finally { await touched(projectId, target.repo, wait); }
  };
  for (const operation of OPERATIONS) disposables.push(coda.handle(ENGINE, operation, handle(operation)));

  // 公布的开放列表随设置变；它只供发现，放行不看它。
  // 新开放的仓：用记得的本机会话现查它此刻的工作区，项目身份对得上才补做准备（会话没了、工作区换了项目就不做，等本机下一次调用）。
  // 需要仓库来源时查持有机自己的登记项目，不拿来访者自报的值；随导入原子发布。
  const prepare = async project => {
    const parent = sessions.get(project);
    if (!parent) return;
    try {
      const { path, projectId } = await workspaceOf(parent);
      if (projectId === project) {
        const identity = await identityOf(projectId);
        await owner(projectId, identity && repoKey(identity), { repoDir: path, prepare: true });
      }
    } catch (error) { report(`准备开放的研究仓 ${project} 失败，等本机的下一次调用`)(error); }
    await touched(project, null, true);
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
  await observe();
  if (stopped) return;
  await refresh();
  started = true;
  retryScan();
  pending = true;
  await flush();

  // 三路观察：本机登记的目录（后台据此公布，不等会话开口）、本插件的生效 Tag、别台的引擎记录（断线期间保留最后一份）。
  // 没建立的在重扫时再试；建立前选路与公布都把它当作拿不准。
  async function observe() {
    if (!watching.project) watching.project = await watchOne(PROJECT, ({ type, entry }) => {
      if (entry?.local === false || typeof entry?.id !== 'string') return;
      if (type === 'DELETED') projects.delete(entry.id); else projects.set(entry.id, entry.spec ?? {});
      refresh();
    }, { scope: 'local' }, '读不到本机登记的目录');
    if (!watching.plugin) watching.plugin = await watchOne(PLUGIN, ({ type, entry }) => {
      if (entry?.id !== coda.plugin.id) return;
      pluginTags = type === 'DELETED' ? null : Array.isArray(entry.status?.tags) ? entry.status.tags : [];
      refresh();
    }, { scope: 'local', id: coda.plugin.id }, '读不到本插件生效的 Tag');
    if (!watching.engine) watching.engine = await watchOne(ENGINE, ({ type, entry }) => {
      if (entry?.local !== false || typeof entry?.id !== 'string') return;
      if (type === 'DELETED') peers.delete(entry.id);
      else peers.set(entry.id, { id: entry.id, name: entry.spec?.name || entry.id, held: readHeld(entry.spec?.held), uncertain: readList(entry.spec?.uncertain) });
    }, { scope: 'available' }, '读不到别台的研究记忆记录');
  }
  async function watchOne(kind, listener, filter, what) {
    try {
      const watcher = await coda.watch(kind, event => { if (!stopped) listener(event); }, filter);
      if (stopped) { watcher.dispose(); return false; }
      disposables.push(watcher);
      return true;
    } catch (error) { report(`${what}，稍后重试`)(error); return false; }
  }
}

export async function deactivate() {
  await Promise.all(disposables.splice(0).map(disposable => disposable.dispose()));
}
