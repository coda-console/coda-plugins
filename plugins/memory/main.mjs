// 研究记忆：具名记忆本。每台机器登记一条 memory/engine@2 节点记录（只有机器名与就绪状态，不含任何记忆本的名字、项目、日志或摘要），
// 处理八个公开工具，并在私有流 peer 上替别台的本插件按名查询、列本与读写。这里只做宿主适配：门禁、工作区声明、发现、选路与转发，
// 业务都在 lib/service.mjs（只管本机持有的记忆本），不碰文件系统。
//
// 门禁：公开工具的第一步（在任何读盘、发现、转发之前）要求调用来自本机（caller.machine 是本机）、直接父是会话（coda/thread@1）、
//   没有代调的插件。宿主先按权限父链核验机主和工具上限。插件页面、别台直接调这条记录，
//   一律 forbidden（effects: none），不透露任何名字存不存在。
// 发现：别台的本插件各有一条节点记录；按名操作时问遍每台（私有流 peer 的 probe），加上本机，恰好一台持有就用它：本机的直接读写，
//   别台的经私有流转给它。多台持有报 name_conflict（在要放弃的机器把名字加进 memory.disabledNames 即收敛）；有机器问不到时，
//   没找到持有机就报 discovery_incomplete（上次知道的持有机问不到则报 holder_offline），不在本机另建；写请求发出后断线，
//   holder_offline 的 effects 是 unknown。新建只在本机：create 显式建空本；工作区 .coda/memory.json 声明过的名字，
//   全空间确认没有持有机后，第一次 note 就地建出。note 带 existing 时只认本机已有的本：不问别台、不转发、不建，没有就报 book_not_found。forget 只在持有机本机用。
//   空间没有中心，插件不做跨机锁或选主：同机并发由记忆本锁串行，跨机新建前问遍每台；两台恰在同一窗口各建一本时，
//   之后按 name_conflict 停写、由机主用 memory.disabledNames 收敛，不丢数据。带 existing 的 note 例外：只写本机那一份，不发现、不查冲突。
// 持有端：私有流只收空间里装了本插件的机器（它们的节点记录本机看得到）上本插件后端的请求，不收好友、客户端与别的插件，
//   只开在本插件 key 为 local 的记录上；请求体里自称的任何身份都不信。本机 memory.disabledNames 里的名字对别台一律不存在。
import { hostname } from 'node:os';
import { isAbsolute } from 'node:path';
import { LIST_LIMIT_MAX, OPERATIONS, WAKE_LINES_MAX, WAKE_LINES_MIN, isName } from './lib/definitions.mjs';
import { readDeclarations } from './lib/declarations.mjs';
import * as service from './lib/service.mjs';
import { readSettings } from './lib/settings.mjs';

const ENGINE = 'memory/engine@2', MACHINE = 'coda/machine@1', THREAD = 'coda/thread@1', KEY = 'local', STREAM = 'peer', SELF = 'memory';
const FORWARDED = ['wake', 'note', 'nap', 'recall', 'zoom'], BODY_MAX = 64 * 1024, RETRY_FIRST = 5_000, RETRY_MAX = 300_000;
const EFFECTS = ['none', 'some', 'unknown'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const reply = (status, value) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const refuse = (status, code, message) => reply(status, { error: { code, message, effects: 'none' } });
const report = what => error => console.error(`研究记忆：${what}：${error?.message ?? error}`);
const disposables = [];

// 请求体至多 BODY_MAX 字节：超了立即放下读取，返回 null。
async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > BODY_MAX) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// `schedule`、`cancel` 只为测试里不真等发布重试；`timeoutMs` 是问别台的时限。
export async function activate(coda, { schedule = setTimeout, cancel = clearTimeout, regexMs, clock, timeoutMs = 15_000 } = {}) {
  const stateDir = coda.plugin.state;
  // 别台的节点记录（机器 ID → { machine, name, record, offline }）、观测到的持有状态（名字 → 机器 ID → { seq, held }，只用来把问不到说成 holder_offline）。
  // seq 是发起探查时分配的观测序号：先发起、后返回的旧观测不覆盖较新的。listSeq 是每台机器（含本机）已应用的最新完整 list 的序号：
  // 那一刻它没列出的名字都不持有，所以更早的观测对它一律作废（含缓存里当时还没有的名字）。
  const peers = new Map(), holders = new Map(), listSeq = new Map();
  let observations = 0;
  let machineId = null, machineName = null, watching = false, stopped = false;
  let pending = true, publishing = null, timer = null, delay = RETRY_FIRST, rewatching = null;
  disposables.push({ dispose() {
    stopped = true;
    if (timer !== null) cancel(timer);
    timer = null;
    return publishing;
  } });

  const error = (code, message, effects = 'none') => coda.error(code, message, { effects });
  const invalid = message => error('invalid_argument', message);
  const self = () => ({ local: true, machine: machineId, name: machineName || hostname() });
  const contextOf = (name, settings) => ({ name, stateDir, settings, holder: machineId });
  // 业务层的错误码（definitions.mjs 的 fail）原样交给调用方：改动生效前失败是 none，已写下一部分（消息里说明了）是 some。
  const rethrow = failure => /^[a-z_]+$/.test(failure?.code ?? '') && !failure.effects
    ? error(failure.code, failure.message, failure.written ? 'some' : 'none') : failure;

  // 只有一个待发布状态：发布时读的是当时最新的机器名；失败按退避重试。引擎没有外部依赖，登记了就是就绪。
  const flush = () => {
    if (!publishing) publishing = Promise.resolve().then(publish);
    return publishing;
  };
  async function publish() {
    try {
      while (pending && !stopped) {
        pending = false;
        try {
          await coda.replace(ENGINE, [{ key: KEY, spec: { machine: machineName || hostname(), status: '就绪' }, status: { ready: true } }]);
          delay = RETRY_FIRST;
        } catch (failure) {
          pending = true;
          report('登记记录失败')(failure);
          if (!stopped && timer === null) {
            timer = schedule(() => { timer = null; return flush(); }, delay);
            delay = Math.min(delay * 2, RETRY_MAX);
          }
          return;
        }
      }
    } finally { publishing = null; }
  }

  // ---- 门禁与工作区 ----

  const forbidden = () => error('forbidden', '研究记忆的工具只接受本机机主会话的调用');
  async function localId() {
    if (machineId) return machineId;
    let entry;
    try { entry = (await coda.list(MACHINE, { scope: 'local' })).find(one => one?.local); } catch { return null; }
    // 核实到的本机 ID 记下来：分页 digest 与返回的 machineId 都绑定它，watch 之后送达同一 ID 时续页不失效。
    if (entry?.id) {
      machineId = entry.id;
      machineName ??= entry.spec?.name ?? null;
    }
    return entry?.id ?? null;
  }
  async function gate(ctx) {
    const caller = ctx?.caller, parent = caller?.parent;
    if (!caller || caller.plugin || parent?.kind !== THREAD || typeof parent.id !== 'string' || !parent.id
      || typeof caller.machine !== 'string' || !caller.machine) throw forbidden();
    const id = await localId();
    if (!id) throw error('service_unavailable', '暂时无法确认本机机器身份，请稍后重试');
    if (caller.machine !== id) throw forbidden();
    return parent;
  }
  // 会话工作区里声明的记忆本：宿主说工作区没就绪或没有路径就是没有声明。
  async function declarations(parent) {
    let workspace;
    try { workspace = await coda.query(parent, 'workspace'); } catch (failure) {
      if (failure?.code === 'not_found' || failure?.code === 'no_session') throw error('no_session', '找不到调用记忆工具的会话');
      throw error('workspace_unavailable', `无法取得会话的工作区（${failure?.message ?? failure}）`);
    }
    const root = workspace?.state === 'ready' && typeof workspace.path === 'string' && isAbsolute(workspace.path) ? workspace.path : undefined;
    const found = await readDeclarations(root, root ? workspace.members : undefined);
    if (found.invalid) throw error('workspace_invalid', `${found.problems.join('；')}：没有读取任何声明`);
    return found;
  }

  // ---- 发现与转发 ----

  // 向一台别的机器的私有流发一次请求：{ status, value }；连不上、超时、中断是 status 0。
  async function send(peer, payload) {
    try {
      const response = await coda.openStream(peer.record, STREAM, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      let value;
      try { value = JSON.parse(text); } catch {}
      return { status: response.status, value };
    } catch { return { status: 0 }; }
  }
  // 问遍别的机器（并发）：answers 是回答合规的，errors 是在线却报了业务错误的（存储或配置坏了等），
  // missed 是问不到的（离线提示、连不上、超时、拒绝、回包不对）。
  async function survey(payload, accept) {
    const answers = [], errors = [], missed = [];
    await Promise.all([...peers.values()].map(async peer => {
      const { status, value } = peer.offline ? { status: 0 } : await send(peer, payload);
      if (status === 200 && accept(value?.result)) answers.push({ peer, result: value.result });
      else if (status === 200 && /^[a-z_]+$/.test(value?.error?.code ?? '')) errors.push({ peer, code: value.error.code, message: String(value.error.message ?? '').slice(0, 2000) });
      else missed.push(peer);
    }));
    if (!watching) missed.push({ name: '空间里的其他机器（还没读到它们的节点记录）' });
    return { answers, errors, missed };
  }
  const where = holder => holder.local ? `本机（${holder.name}）` : holder.name;
  const observe = (seq, name, machine, held) => {
    const seen = holders.get(name) ?? new Map();
    holders.set(name, seen);
    if (seq >= Math.max(seen.get(machine)?.seq ?? 0, listSeq.get(machine) ?? 0)) seen.set(machine, { seq, held });
  };
  const holds = (name, machine) => holders.get(name)?.get(machine)?.held === true;
  const offline = (name, holder, effects) => error('holder_offline', `记忆本 ${name} 在 ${holder.name}，那台现在连不上：`
    + `${effects === 'none' ? '这次没有读写' : '这次写入是否生效未知，等它上线后先 wake 或 recall 核对再决定，不要直接重记'}，也没有在本机另建副本；等它上线再试`, effects);
  // 名字在空间里的唯一持有机：本机的 { local, machine, name, total }、别台的 { machine, name, record, total }，没有为 null。
  // 选路顺序固定：多台持有 → name_conflict；还没建立别台节点记录的监听（看不到空间里有哪些机器）→ discovery_incomplete，
  // 本机有同名本也不放行；上次记下的持有机这次问不到 → holder_offline，哪怕别台也应答持有（不转去别台混写，也不改记下的持有机）；
  // 恰好一台持有、且不要求问遍（complete 为 false，读写）或问遍了 → 用它；每次探查（拒绝之前）都记下应答持有与否认持有的机器，记下持有的任一台问不到都报 holder_offline；其余（没找到而有机器问不到、新建前没问遍）
  // → discovery_incomplete，不把问不到当成没有、不另建。节点记录按设计不公布名单，长期合盖的笔记本会一直问不到：
  // 与这本无关的机器离线不阻断唯一在线持有机的读写；它上线后若也持有同名本，下一次即报 name_conflict 停写。
  async function locate(name, settings, complete) {
    await ensureWatch();
    const seq = ++observations;
    const mine = settings.disabledNames.includes(name) ? null : await service.count(contextOf(name, settings)).catch(failure => { throw rethrow(failure); });
    const { answers, errors, missed } = await survey({ action: 'probe', name }, result => isObject(result) && (result.total === null || (Number.isSafeInteger(result.total) && result.total >= 0)));
    const found = [...mine === null ? [] : [{ ...self(), total: mine }],
      ...answers.filter(answer => answer.result.total !== null).map(({ peer, result }) => ({ ...peer, total: result.total }))];
    observe(seq, name, machineId, mine !== null);
    for (const { peer, result } of answers) observe(seq, name, peer.machine, result.total !== null);
    if (found.length > 1) {
      throw error('name_conflict', `记忆本 ${name} 在空间里有 ${found.length} 台机器启用（${found.map(where).join('、')}）：为免混写，这次没有读写，各份原样保留。`
        + `在要放弃的那几台把 ${name} 加进研究记忆设置 memory.disabledNames（文件不删），之后重试即收敛到剩下的一份`);
    }
    // 在线的机器报存储或配置错误：它那份可能就是这本，不当作问不到、也不转去别台。
    if (errors.length) {
      const [{ peer, code, message }] = errors;
      throw error(code, `${peer.name} 上的记忆本 ${name} 报错（${code}：${message}），无法确认它在空间里的唯一归属：这次没有读写；先在那台修好再试`);
    }
    const incomplete = () => error('discovery_incomplete', `还不能确认记忆本 ${name} 在空间里有没有、在哪台（${missed.map(peer => peer.name).join('、')} 现在问不到）：`
      + '为免另建副本或混写，这次没有读写；稍后重试');
    if (!watching) throw incomplete();
    const away = missed.find(peer => peer.machine && holds(name, peer.machine));
    if (away) throw offline(name, away, 'none');
    if (found.length === 1 && (!complete || !missed.length)) return found[0];
    if (missed.length) throw incomplete();
    return null;
  }
  async function forward(holder, operation, name, input) {
    const write = operation === 'note' || (operation === 'nap' && input.block !== undefined);
    const { status, value } = await send(holder, { action: operation, name, input });
    if (status === 200 && isObject(value?.result)) return value.result;
    const failure = value?.error;
    if (status !== 0 && typeof failure?.code === 'string' && /^[a-z_]+$/.test(failure.code)) {
      throw error(failure.code, String(failure.message ?? '').slice(0, 2000), EFFECTS.includes(failure.effects) ? failure.effects : 'unknown');
    }
    throw offline(name, holder, write ? 'unknown' : 'none');
  }

  // ---- 公开工具 ----

  const checkFields = (input, ...allowed) => {
    const stray = Object.keys(input).find(key => !allowed.includes(key));
    if (stray !== undefined) throw invalid(`无法识别参数 ${stray}`);
  };
  async function list(input, settings) {
    checkFields(input, 'cursor', 'limit');
    const { cursor, limit = 50 } = input;
    if (cursor !== undefined && !isName(cursor)) throw invalid('cursor 须为上一页给出的 next');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIST_LIMIT_MAX) throw invalid(`limit 必须是 1 至 ${LIST_LIMIT_MAX} 的整数`);
    await ensureWatch();
    const seq = ++observations;
    const mine = await service.books({ stateDir, settings }, settings.disabledNames).catch(failure => { throw rethrow(failure); });
    const { answers, errors, missed: unreached } = await survey({ action: 'list' }, result => isObject(result) && Array.isArray(result.books)
      && result.books.every(book => isName(book?.name) && Number.isSafeInteger(book.total) && book.total >= 0));
    const missed = [...unreached, ...errors.map(({ peer }) => peer)];
    const byName = new Map();
    const add = (books, { machine, name }) => {
      for (const book of books) byName.set(book.name, [...byName.get(book.name) ?? [], { machine: name, machineId: machine, total: book.total }]);
    };
    add(mine, self());
    for (const { peer, result } of answers) add(result.books, peer);
    // 应答了的机器（含本机）按它这次列出的书名记下持有与否；问不到的机器保留已有记录。
    for (const [machine, books] of [[machineId, mine], ...answers.map(({ peer, result }) => [peer.machine, result.books])]) {
      const listed = new Set(books.map(book => book.name));
      for (const name of new Set([...holders.keys(), ...listed])) observe(seq, name, machine, listed.has(name));
      listSeq.set(machine, Math.max(listSeq.get(machine) ?? 0, seq));
    }
    const all = [...byName.keys()].sort().filter(name => cursor === undefined || name > cursor), page = all.slice(0, limit);
    return {
      books: page.map(name => ({ name, state: byName.get(name).length > 1 ? 'conflict' : 'ready', holders: byName.get(name) })),
      complete: !missed.length, unavailable: missed.filter(peer => peer.machine).map(peer => ({ machine: peer.name, machineId: peer.machine })),
      ...all.length > page.length && { next: page.at(-1) },
    };
  }
  const disabledHere = name => error('name_disabled', `本机已在研究记忆设置 memory.disabledNames 停用 ${name}，空间里也没有别的机器持有它：从设置里删掉即恢复`);
  // 先问遍空间（locate 不算本机停用的那本）：别台唯一持有就返回它的归属；确认空间里没有持有机、要在本机新建时，本机停用了这个名字才拒绝。
  async function create(input, settings) {
    checkFields(input, 'name');
    const holder = await locate(input.name, settings, true);
    if (holder) return { name: input.name, created: false, machine: holder.name, machineId: holder.machine, total: holder.total };
    if (settings.disabledNames.includes(input.name)) throw disabledHere(input.name);
    const created = await service.create(contextOf(input.name, settings)).catch(failure => { throw rethrow(failure); });
    return { ...created, machine: self().name, machineId };
  }
  // 省略 name 而工作区声明了多本：按总预算稳定均分（每本至少 WAKE_LINES_MIN 行、合计不超过总预算），放不下的列为 deferred。
  function several(names, input, settings) {
    checkFields(input, 'wakeLines');
    const budget = input.wakeLines ?? settings.wakeLines;
    if (!Number.isSafeInteger(budget) || budget < WAKE_LINES_MIN || budget > WAKE_LINES_MAX) throw invalid(`wakeLines 必须是 ${WAKE_LINES_MIN} 至 ${WAKE_LINES_MAX} 的整数`);
    const capacity = Math.min(names.length, Math.floor(budget / WAKE_LINES_MIN)), base = Math.floor(budget / capacity), extra = budget % capacity;
    const books = names.map((name, i) => i < capacity ? { name, wakeLines: base + (i < extra ? 1 : 0), state: 'pending' } : { name, wakeLines: 0, state: 'deferred' });
    const deferred = books.filter(book => book.state === 'deferred').map(book => book.name);
    return {
      awake: false, declared: true, books,
      text: `当前工作区声明了 ${names.length} 本记忆，共 ${budget} 行预算：依次对 books 里 state 为 pending 的每本调 memory_engine_wake，`
        + `传它的 name 与 wakeLines，各自按 next 续调到 awake 为 true。${deferred.length ? `预算放不下 ${deferred.join('、')}，这次延后，需要时再单独唤醒。` : ''}`,
    };
  }

  const handle = operation => async (input, ctx) => {
    const parent = await gate(ctx);
    if (!isObject(input)) throw invalid('参数必须是对象');
    const settings = readSettings(await coda.settings.get());
    if (input.name !== undefined && !isName(input.name)) throw invalid('name 须为 1–64 字节的小写 slug（如 company-knowledge）');
    if (operation === 'list') return list(input, settings);
    if (operation === 'create') {
      if (input.name === undefined) throw invalid('create 须给 name');
      return create(input, settings);
    }
    const { name: given, existing, ...rest } = input;
    let declared;
    const declaredNames = async () => (declared ??= await declarations(parent)).names;
    let name = given;
    if (name === undefined) {
      const { names, problems } = declared = await declarations(parent);
      const diagnosed = result => problems.length ? { ...result, problems } : result;
      if (operation === 'wake' && !names.length) return diagnosed({ awake: true, declared: false, books: [], text: '' });
      if (operation === 'wake' && names.length > 1) return diagnosed(several(names, rest, settings));
      if (names.length !== 1) {
        throw error('name_required', names.length ? `当前工作区声明了 ${names.length} 本记忆（${names.join('、')}），请带上 name` : '当前工作区没有声明记忆本（.coda/memory.json），请带上 name');
      }
      name = names[0];
    }
    // 省略 name 的 wake 另说明它来自工作区声明（连同没生效的声明文件）。
    const tagged = result => operation !== 'wake' || given !== undefined ? result
      : { ...result, declared: true, ...declared.problems.length && { problems: declared.problems } };
    // 带 existing 的 note 只认本机已有的本：不问别台、不转发、不建本。
    if (existing) {
      const mine = settings.disabledNames.includes(name) ? null : await service.count(contextOf(name, settings)).catch(failure => { throw rethrow(failure); });
      if (mine === null) throw error('book_not_found', `记忆本 ${name} 本机还没有：这次只追加到本机已有的本（existing），没有新建；请机主先在本机建好它`);
      return service.note({ ...contextOf(name, settings), create: false }, rest).catch(failure => { throw rethrow(failure); });
    }
    const holder = await locate(name, settings, false);
    if (!holder) {
      if (settings.disabledNames.includes(name)) throw disabledHere(name);
      const known = (await declaredNames()).includes(name);
      if (known && operation === 'wake') {
        if (rest.part > 1 || rest.snapshot !== undefined || rest.digest !== undefined) {
          throw error('book_not_found', `记忆本 ${name} 在续页期间已不可用：请不带 part、snapshot、digest 重新 wake`);
        }
        return tagged({ awake: true, name, total: 0, text: `记忆本 ${name} 已在工作区声明，空间里还没有：普通写入用 memory_engine_note 记下第一条即在本机建出它；带 existing 的写入（如访客经宿主发起的）不建本，要机主先在本机建好。` });
      }
      if (!known || operation !== 'note') {
        throw error('book_not_found', `没有名为 ${name} 的记忆本：先用 memory_engine_list 查已有的名字，或用 memory_engine_create 新建`);
      }
    } else if (!holder.local && operation === 'forget') {
      throw error('forbidden', `forget 只能在持有机本机使用：记忆本 ${name} 在 ${holder.name}`);
    }
    const result = holder && !holder.local
      ? await forward(holder, operation, name, rest)
      : await service[operation]({ ...contextOf(name, settings), create: !holder }, rest).catch(failure => { throw rethrow(failure); });
    const at = holder ?? self();
    return tagged(operation === 'wake' ? { ...result, machine: at.name, machineId: at.machine } : result);
  };
  for (const operation of OPERATIONS) disposables.push(coda.handle(ENGINE, operation, handle(operation)));

  // 别台节点记录的监听：启动时建不起来就在之后每次 locate、list 前重试，宿主恢复后不用重启插件；同一时刻只建一次。
  async function ensureWatch() {
    if (!watching && !stopped) await (rewatching ??= watchPeers().finally(() => { rewatching = null; }));
  }
  async function watchPeers() {
    try {
      const disposable = await coda.watch(ENGINE, ({ type, entry }) => {
        if (stopped || entry?.local !== false || entry.plugin !== SELF || typeof entry.owner !== 'string') return;
        if (type === 'DELETED') peers.delete(entry.owner);
        else peers.set(entry.owner, { machine: entry.owner, name: entry.spec?.machine || entry.location || entry.owner, record: { kind: ENGINE, id: entry.id }, offline: entry.offline === true });
      }, { scope: 'available' });
      if (stopped) await disposable.dispose();
      else {
        disposables.push(disposable);
        watching = true;
      }
    } catch (failure) { report('读不到别台的研究记忆记录，按名操作会报 discovery_incomplete')(failure); }
  }

  // ---- 持有端：私有流 ----

  async function serve(request, ctx) {
    const caller = ctx?.caller;
    if (caller?.plugin !== SELF || caller.friend || caller.local || caller.role === 'client' || typeof caller.machine !== 'string'
      || !peers.has(caller.machine) || ctx?.record?.key !== KEY) {
      return refuse(403, 'forbidden', '这条流只收空间里别台研究记忆插件对节点记录的请求');
    }
    const text = await readBody(request);
    if (text === null) return refuse(413, 'too_large', `请求体超过 ${BODY_MAX} 字节`);
    let body;
    try { body = JSON.parse(text); } catch { return refuse(400, 'invalid_input', '请求体不是合法的 JSON'); }
    const fields = { list: ['action'], probe: ['action', 'name'] }[body?.action] ?? (FORWARDED.includes(body?.action) ? ['action', 'name', 'input'] : null);
    if (!isObject(body) || !fields || Object.keys(body).some(key => !fields.includes(key)) || (body.action !== 'list' && !isName(body.name))) {
      return refuse(400, 'invalid_input', '请求体须为 { action, name?, input? }');
    }
    const write = body.action === 'note' || (body.action === 'nap' && body.input?.block !== undefined);
    try {
      const settings = readSettings(await coda.settings.get()), disabled = settings.disabledNames.includes(body.name);
      if (body.action === 'list') return reply(200, { result: { books: await service.books({ stateDir, settings }, settings.disabledNames) } });
      if (body.action === 'probe') return reply(200, { result: { total: disabled ? null : await service.count(contextOf(body.name, settings)) } });
      if (disabled) return refuse(200, 'book_not_found', `没有名为 ${body.name} 的记忆本`);
      // wake 的分页 digest 绑定本机 ID：核实不到就不签发（holder 为 null 的续页之后会失效），让对方稍后重试；
      // 显式传入核实到的 ID，期间机器记录的 DELETED 事件把 machineId 清空也不影响这一次。
      const holder = body.action === 'wake' ? await localId() : machineId;
      if (body.action === 'wake' && !holder) return refuse(200, 'service_unavailable', '持有机暂时无法核实本机身份，请稍后重试');
      return reply(200, { result: await service[body.action]({ ...contextOf(body.name, settings), holder, remote: true, regexMs, clock, signal: ctx.signal }, body.input ?? {}) });
    } catch (failure) {
      if (/^[a-z_]+$/.test(failure?.code ?? '')) return reply(200, { error: { code: failure.code, message: failure.message, effects: failure.written ? 'some' : 'none' } });
      report(`持有端处理 ${body.action} 失败`)(failure);
      return reply(500, { error: { code: 'internal', message: '持有机处理失败', effects: write ? 'unknown' : 'none' } });
    }
  }
  disposables.push(await coda.stream(ENGINE, STREAM, serve));
  if (stopped) return;

  // ---- 本机名与别台的节点记录 ----

  try {
    disposables.push(await coda.watch(MACHINE, ({ type, entry }) => {
      if (stopped || entry?.local === false) return;
      machineId = type === 'DELETED' ? null : entry?.id ?? null;
      machineName = type === 'DELETED' ? null : entry?.spec?.name ?? null;
      pending = true;
      if (timer === null) flush();
    }, { scope: 'local' }));
  } catch (failure) { report('读不到本机的机器名，用主机名')(failure); }
  await ensureWatch();
  if (stopped) return;
  await flush();
}

export async function deactivate() {
  await Promise.all(disposables.splice(0).map(disposable => disposable.dispose()));
}
