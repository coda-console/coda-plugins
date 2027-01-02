// Token 消耗榜的模块（Coda 的 docs/plugins.md「插件宿主」）。随后端启动（onStartupFinished）：
// - 读本机用量（coda/usage@1 的 buckets，按需拉取）；本机用量与当天曲线只靠本机用量，不依赖签名发布；
// - 实时：有人看榜单时才接本机、自己别的机器与好友的实时用量，经流 `live`（给页面与自己别的机器）与 `shared`（给好友）发出去，没人看就全关掉（lib/live-hub.mjs）；
// - 好友能力只经可选的 friends/social@1 网关：用量默认向好友公开，没有分享开关；有网关、有本机身份就每 10 分钟把月块日归档（`coda/token-day`）和 48 小时曲线（`coda/token-today`）交给网关发布，
//   规范哈希去重、证书过期与暂停的排队、恢复后自动补发都由网关负责；没装或停用好友插件时，本机统计与曲线照常，同步状态报 no_gateway；
// - 同型号映射只来自可选的 magpie/models@1（本机 Magpie 插件）与 model-router/models@1（本机模型路由插件）：取数时各读一次，各自的映射只套在各自提供的服务的行上，且只套本机自己的行；发布的记录各行带上归并名（`u`），别台读到后直接用，不拿本机映射去套别人的行；
//   两个都没装或读不到时没有映射；
// - 来源 ID 优先用 coda/machine@1 里本机的稳定 ID，读不到就沿用上次的，不会因为一时读不到换成新的随机 UUID；
// - 维护性清理：换了月块拆法的旧块、过期或明确失权的借用块、换成机器 ID 之前的旧随机 UUID 留下的记录，按本机 sourceId 逐条（带 id）经网关撤回；绝不按 kind 批量撤回，免得误撤同作者其他设备的记录；
// - 页面（view `board`）是目录聚合视图，只读目录里本模块写的记录（协议 token-board/usage@1）：本机用量（月块日归档与 48 小时曲线）、这台的状态、
//   镜像来的好友与自己别的设备的签名记录、这台的价格记录；模块不回页面消息，协议没有操作，只有上面两条流。每种记录都是一份全集，用 `coda.replace` 整份交出；
// - 借用：本机的借用执行记录（可选的 coda/usage@1 `executions`）对着好友插件的借用对照（可选的 friends/agent-lending@1）汇总成两样（lib/lending.mjs）：
//   这台的 `lending` 记录（和好友之间的、近 32 天的，按大小切成几条，含好友与授权，只在本机目录里）；和按型号汇总、不含授权号的 `coda/token-lending` v1 月块（基础行之外只带直接对端公钥的扩展字段，见 lib/lending.mjs），
//   与用量一起放进本机记录，经好友网关发布给好友（只写借入，好友点开型号看得到借自谁）；读不到（没有这组权限、没装好友插件）就不写、不发假的 0，也不影响用量与榜单；
//   借用的 `lending` 记录写不进去时去掉它们再写一次，不挡住用量与榜单；
// - 价格：每天分别刷新 LiteLLM 和 Models.dev（失败各自留上次成功结果），价格记录只放榜单上出现过的型号；金额由读的一方算，发给好友的记录不带费用。
// - 消费方根签的通用资源消耗记录（`coda/resource-usage`）：提供机（coda/usage@1 的 `receipts`，老后端没有就当空）的本地回执与好友网关镜像的同类记录一起放进目录（只读，不进 SHARED_KINDS，不发布、不撤回），
//   页面按 (作者, kind, id) 去重后并进消耗榜；应用名（回执里的 app）经可选的 coda/plugin@1 读本机插件的显示名；
// - 机主身份（哪些带 person 的桶算机主自用）：有好友网关就用它给的本机作者；没有（没装、停用）就退到本机核心资源 `coda/accord@1` 的 `spec.author`（可选，监听它的变化），
//   两者都没有就没有机主身份，只留无 person 的匿名桶；不管哪种，别的 person 的桶（访客与他人的未签用量）都不算机主自用。
// - 好友用了我分享的模型服务（`friend-use` 记录，只在本机目录里，不发布、不撤回）：宿主声明 friendScope 才有，页面单列一节，不进任何人的用量；
// - 本机记账（`metered` 记录，只在本机目录里，不发布、不撤回）：本机作为提供方已记账、却不进本机用量记录的那部分——Agent 轮次桶里的访客行（回不回签都算），
//   与宿主支持 `scope: 'app'`（coda/usage@1 记录的 `spec.capabilities.bucketScope`）时的插件自报桶；按（UTC 日, 人）各一条，每次同步按归档窗口用宿主已落库的桶整份重算（旧口径不叠加）。
//   旧宿主没有这个能力就跳过插件自报这一路，访客照常。页面按提供方给回执去重与对账（lib/merge.mjs）。
// `activate` 里不读任何记录：初始化的读取放在延迟的定时器里，并且全都 try/catch。
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MODELS_DEV_PROVIDERS, MODELS_DEV_URL, PRICE_URL, buildPriceRecord, modelsDevTable, priceTable, resolveAcross, usedModels } from './lib/prices.mjs';
import {
  DAY_ARCHIVE_KIND, DAY_MS, LENDING_SYNC_KIND, RESOURCE_USAGE_KIND, SOURCE_ID, TODAY_CURVE_KIND, buildArchiveBodies, buildTodayBody,
  buildMeteredBodies, confirmServices, fetchUsageBuckets, isPublicAudience, isWithdrawn, markSame, namedServices, needsInterface, needsSame, outranksReceipt, ownBuckets, ownedBySource, recoverBuckets,
} from './lib/usage.mjs';
import { LiveHub } from './lib/live-hub.mjs';
import { LENDING_KIND, buildLendingSyncBodies, lendingBody, lendingMap, lendingParts, lendingUsageItems, markFactsSame } from './lib/lending.mjs';

const KIND = 'token-board/usage@1';
const USAGE = { kind: 'coda/usage@1', id: 'local' };
const SOCIAL = 'friends/social@1';
const SAME = ['magpie/models@1', 'model-router/models@1'];   // 排前面的先套：同一个服务（不该发生）出现在两路里时先到者生效
const MACHINE = 'coda/machine@1';
const ACCORD = { kind: 'coda/accord@1', id: 'local' };
const PLUGIN = 'coda/plugin@1';
export const SYNC_INTERVAL_MS = 10 * 60_000;
export const FIRST_SYNC_DELAY_MS = 5_000;
export const CURVE_INTERVAL_MS = 60_000;
export const MIRROR_DEBOUNCE_MS = 800;
export const PRICE_REFRESH_MS = DAY_MS;
export const PRICE_TIMEOUT_MS = 60_000;
// 缓存的价格表是按哪一版规则从价目表筛出来的；规则变了就启动重拉（2：转售商兜底价；3：按各家公布的型号名对价，裸名忽略大小写，不再拼厂商前缀）。
export const PRICE_RULES = 3;
const CURVE_HOURS = 48;
// 目录里一条记录不超过 64 KiB（含持有方、ID 等外壳）；replace 一条超限整份都写不进去，所以镜像来的记录按 spec 的序列化大小留足余量。
const MAX_RECORD_BYTES = 62 * 1024;
const MAX_RESOURCE_RECORD_BYTES = 63 * 1024;   // coda/resource-usage 带 audience，给它多留 1 KiB；仍在目录 64 KiB 之内
const SAME_TIMEOUT_MS = 10_000;   // 每一路各自的期限；Magpie 插件自己 8 秒读不完就交空映射
const ARCHIVE_DAYS = 32;   // 归档从 32 天前所在的月初起，盖住「近 30 天」
const MAX_PAGES = 10_000;   // 翻页读回执与网关记录的熔断：只防后端一直给新游标把内存吃光；游标重复就早停，正常的几十页以上数据集不受它限制
const MAX_EXECUTION_PAGES = 4000;   // 借用执行记录一页 50 条，最多读二十万条；再多就标没读全
const SHARED_KINDS = [DAY_ARCHIVE_KIND, TODAY_CURVE_KIND, LENDING_SYNC_KIND];
// 从好友网关只读镜像的 kind：多出消费方签的 `coda/resource-usage`。它绝不进 SHARED_KINDS：那份清单决定本机发布与撤回什么，关掉分享不能撤别人（含访客）签的记录。
const MIRROR_KINDS = [...SHARED_KINDS, RESOURCE_USAGE_KIND];
const RECEIPT_PAGE = 100;
const NO_CAPABILITY = new Set(['not_found', 'forbidden']);   // 老后端、没权限：当作没有
const SCOPES = { app: 'bucketScope', friend: 'friendScope' };   // coda/usage@1 的 buckets 接受这种 scope（插件自报的、好友用本机模型服务的）要有的能力位
const receiptKey = receipt => createHash('sha256').update(JSON.stringify([receipt.author, receipt.kind, receipt.id])).digest('hex');
const lendingKey = id => `${LENDING_SYNC_KIND}\0${id}`;
const message = e => String(e?.message ?? e).slice(0, 200);
// 找不到网关的几种错：没装、没权限、服务还没就绪。
const NO_GATEWAY = new Set(['not_found', 'forbidden', 'service_unavailable']);
// 同一轮同步里各条发布的状态，按这个顺序取最要紧的一个当整体状态。
const STATE_ORDER = ['error', 'no_identity', 'needs_cert', 'paused', 'queued', 'synced'];
const worst = states => STATE_ORDER.find(one => states.includes(one));
// 本机已发记录的索引键带上作者：只用来知道要撤回哪些 ID，换了作者不会拿旧作者的 ID 去撤新作者的记录。
const publishedKey = (author, kind, id) => `${author}:${kind}:${id}`;
// 没有作者前缀的旧键：`<kind>:<id>`。
function oldKey(key) {
  const kind = SHARED_KINDS.find(candidate => key.startsWith(`${candidate}:`));
  return kind ? { kind, id: key.slice(kind.length + 1) } : null;
}
// published.json 的键 key 若是 author 名下 kind 的记录（或没有作者前缀的旧键），它的记录 ID；否则 null。
function recordIdOf(key, author, kind) {
  const prefix = publishedKey(author, kind, '');
  if (key.startsWith(prefix)) return key.slice(prefix.length);
  const old = oldKey(key);
  return old?.kind === kind ? old.id : null;
}

// 曲线的用量内容有没有变：只比窗口里的槽。窗口随时间滚动，上一份滚出窗口的旧槽不算变；窗口起点以前的不比，其余槽的内容不同（含新增）才算。
const usageChanged = (prev, next) => JSON.stringify(Object.fromEntries(Object.entries(prev?.slots ?? {}).filter(([at]) => Number(at) >= next.windowStart))) !== JSON.stringify(next.slots);

let running = null;

export function activate(coda, { fetch = globalThis.fetch } = {}) {
  running?.stop();
  const board = new Board(coda, fetch);
  running = board;
  board.start();
}

export function deactivate() {
  running?.stop();
  running = null;
}

// 状态文件写盘：先写临时文件再改名，读到的不是半截。
function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
}
// Only removing the file withdraws a recovery. Never publish a lower total
// just because the local snapshot could not be read.
function readRecovery(dir) {
  if (!dir) return null;
  try {
    const data = JSON.parse(readFileSync(join(dir, 'recovered.json'), 'utf8'));
    if (typeof data?.sourceId !== 'string' || !SOURCE_ID.test(data.sourceId) || !Array.isArray(data.buckets))
      throw new Error();
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('读取用量补算文件 recovered.json 失败，保留上次结果', { cause: error });
  }
}
function writeJson(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value));
  renameSync(temporary, file);
}

async function fetchPriceTable(fetch, url, parse) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(PRICE_TIMEOUT_MS) });
    if (response.ok) {
      const table = parse(await response.json());
      if (Object.keys(table).length > 0) return table;
    }
  } catch {}
  return null;
}

class Board {
  constructor(coda, fetch) {
    this.coda = coda;
    this.fetch = fetch;
    this.dir = coda.plugin?.state ?? null;
    this.disposables = [];
    this.timers = new Set();
    this.queue = Promise.resolve();
    this.writes = Promise.resolve();   // 写目录记录排成一个序列
    this.stopped = false;
    this.ready = false;                // 第一轮同步各部分都算好之前不写记录：写出去的是全集，不能拿半份换掉上次的
    this.published = new Map(Object.entries(this.dir ? readJson(join(this.dir, 'published.json'), {}) : {}).filter(([key]) => key.includes(`:${DAY_ARCHIVE_KIND}:`) || key.includes(`:${TODAY_CURVE_KIND}:`) || key.includes(`:${LENDING_SYNC_KIND}:`) || oldKey(key)));
    this.source = this.loadSource();
    this.builtin = { source: 'builtin', fetchedAt: null, table: readJson(new URL('./lib/prices-builtin.json', import.meta.url), {}) };
    this.prices = this.loadPrices();
    const supplement = this.dir ? readJson(join(this.dir, 'models-dev-prices.json'), {}) : {};
    this.modelsDevAttemptAt = supplement?.attemptedAt ?? null;
    this.modelsDevPrices = supplement?.prices ?? null;
    this.retired = new Set();
    this.gatewayAvailable = null; // 好友网关在不在：还没找过是 null
    this.gatewayUnready = false;  // 没找到网关是因为好友插件还没就绪（service_unavailable），不是没装：读不到，不当作它没有
    this.currentAuthor = null;   // 最近一次读到的本机好友作者
    this.owner = null;           // 最近一次读到的本机 coda/accord@1 的 spec.author（没有好友网关时的机主身份）
    this.lastSync = null;        // { state: 'synced' | 'needs_cert' | 'paused' | 'queued' | 'error', author }：哪个作者上次同步成了什么
    this.lastSyncAt = null;
    this.lastError = null;
    this.curveError = null;      // 分钟曲线重建失败不改写完整同步的结果；任一路重建曲线成功就清除。
    this.meteredError = null;    // 本机记账（读宿主用量桶）上次重算失败、或有未决行没计入的原因：只写进状态的 error 给页脚，不碰好友发布与撤回的状态；重算成功就清除
    this.local = new Map();      // 本机用量记录的全集：月块日归档与 48 小时曲线，按 `<kind>\0<id>`
    this.friends = [];           // 好友网关给的好友作者
    this.mirror = new Map();     // 镜像来的签名记录的全集：`<作者>\0<kind>` → 这一批的 spec
    this.debounce = null;
    this.lendingPending = false;   // 上次读借用记录遇到瞬时错误没读到：曲线下一分钟即使用量没变也补读一次
    this.lendingState = null;      // 最近一次 refreshLending 的结果：'fresh' 读到了、'unavailable' 明确没有这组能力、'stale' 瞬时没读到
    this.lending = [];           // 这台的借用记录体（lib/lending.mjs 的 lendingParts）；没有借用或读不到是空的
    this.lendingFresh = null;    // 最近一次 refreshLending 读到的、要发给好友的借用汇总 `{ 月块键: 记录体 }`；没读成是 null
    this.services = new Map(Object.entries(this.dir ? readJson(join(this.dir, 'services.json'), {}) : {}));   // 见过的模型服务：UUID → 带接口的引用（`coda://<接口>/<UUID>`），只留在本机
    this.servicesDirty = false;  // 上面的映射有变化还没写进 services.json：没写成就一直留着，下次认接口时再写
    this.metered = [];           // 本机记账的记录 spec（访客的 Agent 轮次与插件自报，buildMeteredBodies），每次同步整份重算
    this.friendUse = [];         // 好友用本机模型服务的记录 spec（friend-use），每次同步整份重算，读失败留着上一份
    this.friendUseError = null;  // 上次没读成的原因，同 meteredError 只给页脚
    this.provider = null;        // 本机记账生效（至少重算成功过一次）后是这台的来源 ID，写进状态记录：页面据此把这台提供的回执只当对账
    this.receipts = [];          // 本机提供机投影来的已签 coda/resource-usage 回执（coda/usage@1 的 receipts），去掉 audience 后的 `{ author, kind, id, version, sig, body }`
    this.receiptsIncomplete = false;   // 本机回执上次没读全、沿用着旧快照
    this.mirrorCut = new Set();        // 镜像里 coda/resource-usage 被截断、沿用着旧快照的作者
    this.receiptSeq = null;      // 最近一次看到的提供机状态里的 receiptSeq：变了才重读回执
    this.usedNames = new Set();  // 价格记录算过的型号名
    this.same = null;            // 最近一次 querySameNames 的结果，给实时用；还没查过是 null
    this.asking = null;          // 实时引出的第一次查询（askSame），只有一次
    this.live = new LiveHub(coda, KIND, this);
    this.pluginNames = {};       // 本机已安装插件的 `{ [插件 ID]: 显示名 }`，给页面把回执里的 app 换成名字
  }

  // 本机的来源 ID：记录 ID 里带它，同一作者的多台设备靠它分开。`source.json` 是 `{ source: 'machine' | 'random', sourceId, legacy }`，
  // 旧版只有 `{ sourceId }`（随机 UUID）。`legacy` 是换成机器 ID 之前用过的随机 UUID。
  loadSource() {
    const saved = this.dir ? readJson(join(this.dir, 'source.json'), null) : null;
    if (typeof saved?.sourceId === 'string' && SOURCE_ID.test(saved.sourceId)) {
      return { source: saved.source === 'machine' ? 'machine' : 'random', sourceId: saved.sourceId,
        legacy: Array.isArray(saved.legacy) ? [...new Set(saved.legacy.filter(id => typeof id === 'string' && SOURCE_ID.test(id)))] : [] };
    }
    const source = { source: 'random', sourceId: randomUUID(), legacy: [] };
    this.save('source.json', source);
    return source;
  }
  get sourceId() { return this.source.sourceId; }
  // 机器 ID 稳定：读到了就从随机 UUID 切过去，旧的记进 legacy；读不到（或还没就绪）就沿用现在的，绝不重新生成。
  async refreshSource() {
    if (this.source.source === 'machine') return;
    let id;
    try { id = (await this.coda.list(MACHINE, { scope: 'local' })).find(entry => entry?.local)?.id; } catch { return; }
    if (typeof id !== 'string' || !SOURCE_ID.test(id)) return;
    const legacy = id === this.source.sourceId ? this.source.legacy : [...new Set([...this.source.legacy, this.source.sourceId])];
    this.source = { source: 'machine', sourceId: id, legacy };
    this.save('source.json', this.source);
  }
  // 价格表：上次拉到的缓存和上次尝试都在 `prices.json`（`{ attemptedAt, attemptedRules, rules, fetchedAt, table }`），没有缓存就用内置快照。
  // 按旧规则筛的缓存（rules 不是 PRICE_RULES）照用、连同它的规则版本原样留着，直到按新规则拉成功才换掉；
  // 还没按新规则尝试过（attemptedRules 不是 PRICE_RULES，即刚升级）就不认上次尝试的时刻，启动即拉；按新规则试过的照样一天最多一次。
  loadPrices() {
    const saved = this.dir ? readJson(join(this.dir, 'prices.json'), null) : null;
    const cached = Number.isFinite(saved?.fetchedAt) && saved.table && typeof saved.table === 'object';
    this.priceRules = cached ? saved.rules ?? null : null;
    const upgrading = cached && this.priceRules !== PRICE_RULES && saved.attemptedRules !== PRICE_RULES;
    this.priceAttemptAt = upgrading ? null : Number.isFinite(saved?.attemptedAt) ? saved.attemptedAt : cached ? saved.fetchedAt : null;
    if (cached) return { source: 'litellm', fetchedAt: saved.fetchedAt, table: saved.table };
    return this.builtin;
  }
  // 距上次尝试不满一天不请求，成功失败都算一次尝试；拉不到不报错，继续用已有缓存，没有缓存就用内置快照。
  async refreshPrices() {
    if (this.stopped || (this.priceAttemptAt !== null && Date.now() - this.priceAttemptAt < PRICE_REFRESH_MS)) return;
    this.priceAttemptAt = Date.now();
    const table = await fetchPriceTable(this.fetch, PRICE_URL, priceTable);
    if (this.stopped) return;
    const got = table !== null;
    if (got) { this.prices = { source: 'litellm', fetchedAt: Date.now(), table }; this.priceRules = PRICE_RULES; }
    this.save('prices.json', { attemptedAt: this.priceAttemptAt, attemptedRules: PRICE_RULES, ...(this.prices.source === 'litellm' && { ...(this.priceRules !== null && { rules: this.priceRules }), fetchedAt: this.prices.fetchedAt, table: this.prices.table }) });
    if (got) await this.project();
  }
  async refreshModelsDevPrices() {
    if (this.stopped || (this.modelsDevAttemptAt !== null && Date.now() - this.modelsDevAttemptAt < PRICE_REFRESH_MS)) return;
    this.modelsDevAttemptAt = Date.now();
    const table = await fetchPriceTable(this.fetch, MODELS_DEV_URL, modelsDevTable);
    if (this.stopped) return;
    if (table) this.modelsDevPrices = { source: 'models.dev', fetchedAt: Date.now(), table };
    this.save('models-dev-prices.json', { attemptedAt: this.modelsDevAttemptAt, prices: this.modelsDevPrices });
    if (table) await this.project();
  }
  // 写成了返回 true；没有状态目录或写不进去返回 false，不抛错。
  save(name, value) {
    if (!this.dir) return false;
    try { mkdirSync(this.dir, { recursive: true }); writeJson(join(this.dir, name), value); return true; } catch (e) { console.error(`Token 消耗榜存不下 ${name}：`, message(e)); return false; }
  }

  start() {
    const { coda } = this;
    this.disposables.push(coda.views.register('board', { open: () => {} }));
    this.stream('live', (request, { input, signal }) => this.live.serve(input.scope ?? 'all', signal));
    // 好友来访由插件自己核对：此刻绑定着的作者，且在好友网关给的名单里；看着的时候不再是好友了，就到此为止。
    this.stream('shared', (request, { caller, signal }) => {
      const author = caller?.friend?.author, allowed = () => Boolean(author) && this.friends.includes(author);
      return allowed() ? this.live.serve('shared', signal, allowed) : Response.json({ error: '不是好友' }, { status: 403 });
    });
    this.live.run();
    // 首跳不阻塞 activate；首跳之后每 10 分钟同步一次、每分钟重算曲线。
    const first = setTimeout(() => { this.timers.delete(first); this.begin().catch(() => {}); }, FIRST_SYNC_DELAY_MS);
    first.unref?.();
    this.timers.add(first);
  }
  stream(name, handler) {
    Promise.resolve(this.coda.stream(KIND, name, handler)).then(handle => { if (this.stopped) handle.dispose(); else this.disposables.push(handle); })
      .catch(e => console.error(`Token 消耗榜登记不了流 ${name}：`, message(e)));
  }
  async begin() {
    await this.loadRecords();
    if (this.stopped) return;
    for (const [work, every] of [[() => this.tick(), SYNC_INTERVAL_MS], [() => this.curveTick(), CURVE_INTERVAL_MS]]) {
      const timer = setInterval(() => { work().catch(() => {}); }, every);
      timer.unref?.();
      this.timers.add(timer);
    }
    await this.tick();
    if (!this.stopped) await this.watchFriends();
  }
  stop() {
    this.stopped = true;
    this.live.stop();
    for (const timer of this.timers) { clearTimeout(timer); clearInterval(timer); }
    this.timers.clear();
    for (const disposable of this.disposables.splice(0)) { try { disposable.dispose(); } catch {} }
  }

  // 同步状态：没有好友网关 no_gateway；没有身份 no_identity；上次同步的是当前作者才沿用它的结果，否则 pending
  // （还没发布过、刚切了作者、刚从没身份恢复）。
  syncStateFor(author) {
    if (this.gatewayAvailable === false) return 'no_gateway';
    if (!author) return 'no_identity';
    if (this.curveError) return 'error';
    return this.lastSync?.author === author ? this.lastSync.state : 'pending';
  }

  // ——— 目录里的记录 ———

  // 重启后先把自己已有的记录读回内存全集：之后哪一部分这一次读失败，就留着它的上一份，不拿空集合把目录里的覆盖掉。
  async loadRecords() {
    try {
      for (const { spec } of await this.coda.list(KIND, { scope: 'local' })) {
        if (spec.record === 'usage') this.local.set(`${spec.kind}\0${spec.id}`, spec);
        else if (spec.record === 'metered') this.metered.push(spec);
        else if (spec.record === 'friend-use') this.friendUse.push(spec);
        else if (spec.record === 'resource-usage') { if (isPublicAudience(spec.audience)) this.receipts.push(spec); }   // 没有受众（旧缓存）或不是公开的，恢复时就丢掉
        else if (spec.record === 'plugins') this.pluginNames = spec.names;
        else if (spec.record === 'mirror' && MIRROR_KINDS.includes(spec.kind) && (spec.kind !== RESOURCE_USAGE_KIND || isPublicAudience(spec.audience))) this.mirror.set(`${spec.author}\0${spec.kind}`, [...this.mirror.get(`${spec.author}\0${spec.kind}`) ?? [], spec]);
        else if (spec.record === 'state') { this.friends = spec.friends; if (spec.provider === this.sourceId) this.provider = spec.provider; }
        else if (spec.record === 'lending') this.lending.push(spec.body);
      }
    } catch (e) { console.error('Token 消耗榜读不到已有的记录：', message(e)); }
  }
  // 几种记录各是一份全集，合起来整份交给 `coda.replace`：内容没变的记录宿主不重写。
  // 这台的状态；本机用量（月块日归档与曲线，只含当前作者与无身份的行）；镜像来的签名记录（好友与自己别的设备）；这台的价格记录（榜单上出现过的型号，型号名集合变了随之重算）。
  items() {
    // share、withdrawal 是兼容空间里还没升级的旧机（页面按它们画页脚）：本机固定默认公开、没有撤回。
    const error = [...new Set([this.lastError, this.curveError, this.meteredError, this.friendUseError].filter(Boolean))].join(' · ') || null;
    const state = { record: 'state', share: true, syncState: this.syncStateFor(this.currentAuthor), lastSyncAt: this.lastSyncAt,
      error, withdrawal: null, author: this.currentAuthor, friends: this.friends, receiptsIncomplete: this.receiptsIncomplete || this.mirrorCut.size > 0, provider: this.provider };
    const used = usedModels([...this.local.values(), ...[...this.mirror.values()].flat(), ...this.receipts, ...this.metered, ...this.friendUse, ...this.lending.map(body => ({ record: 'lending', body })), ...this.live.records]);
    this.usedNames = new Set(used.keys());
    // 缓存里缺的型号也查内置表。按来源分别投影，不把快照报价写成新拉到的在线价。
    const sources = [{ ...this.prices, key: 'prices' }];
    if (this.prices !== this.builtin) sources.push({ ...this.builtin, key: 'prices/builtin' });
    if (this.modelsDevPrices) sources.push({ ...this.modelsDevPrices, providers: MODELS_DEV_PROVIDERS, key: 'prices/models-dev' });
    const hits = new Map([...used.keys()].map(name => [name, resolveAcross(name, sources)]));
    const prices = sources.map(({ key, ...source }, at) => ({
      key, spec: buildPriceRecord({ used, ...source, resolve: name => {
        const hit = hits.get(name);
        return hit?.at === at ? hit.price : null;
      } }),
    })).filter(({ spec }, i) => !i || Object.keys(spec.models).length);
    return [{ key: 'state', spec: state },
      ...[...this.local.values()].map(spec => ({ key: `usage/${spec.kind}/${spec.id}`, spec })),
      ...this.metered.map((spec, i) => ({ key: `metered/${i}`, spec })),
      ...this.friendUse.map((spec, i) => ({ key: `friend-use/${i}`, spec })),
      ...[...this.mirror.values()].flat().map(spec => ({ key: `mirror/${createHash('sha256').update(JSON.stringify([spec.author, spec.kind, spec.id])).digest('hex')}`, spec })),
      ...this.receipts.map(spec => ({ key: `receipt/${receiptKey(spec)}`, spec: { record: 'resource-usage', ...spec } })),
      ...(Object.keys(this.pluginNames).length ? [{ key: 'plugins', spec: { record: 'plugins', names: this.pluginNames } }] : []),
      ...prices,
      ...this.lending.map((body, i) => ({ key: `lending/${i}`, spec: { record: 'lending', body } }))];
  }
  project() {
    if (!this.ready || this.stopped) return Promise.resolve();
    // 借用的记录写不进去（不该超限，但宿主拒了）时去掉它们再写一次：用量、榜单与状态照常更新。
    const next = this.writes.then(() => this.coda.replace(KIND, this.items()).catch(e => {
      if (!this.lending.length) throw e;
      console.error('Token 消耗榜写不进借用记录，先不写它们：', message(e));
      return this.coda.replace(KIND, this.items().filter(item => item.spec.record !== 'lending'));
    }));
    this.writes = next.catch(e => console.error('Token 消耗榜写不进记录：', message(e)));
    this.live.refresh();
    return this.writes;
  }

  // ——— 实时（lib/live-hub.mjs）要的 ———

  // 哪些行算机主自用，同 readBuckets；第一轮同步读过网关才知道。
  get person() { return this.gatewayAvailable ? this.currentAuthor : this.owner; }
  // 网关还没就绪时 person 读出来是空的，照它算会把机主自己的行当成访客。
  get identified() { return this.ready && this.gatewayAvailable !== null && !this.gatewayUnready; }
  // 映射用最近查到的那一份，没有就先不套：现查要等 Magpie 起进程，第一份实时会晚一秒。重算曲线每分钟在查，实时和目录用的就是同一份。
  async liveLabels(rows) {
    const same = this.same ?? [];
    await this.confirmed(rows, same.flatMap(([, services]) => services));
    return { same, recovery: readRecovery(this.dir) };
  }
  // 实时里有该套映射的行，而目录那边还一次没查过：在后台查，查到了实时再套一遍，总数不变，只换名字。
  askSame() { if (!this.same) this.asking ??= this.querySameNames().then(() => this.live.refresh()); }
  // 实时里出现了还没查过价的型号：记上，重写一次价格记录。
  priceModels(names) {
    const unseen = [...names].filter(name => !this.usedNames.has(name));
    if (!unseen.length) return;
    for (const name of unseen) this.usedNames.add(name);
    this.project();
  }
  // 好友拨到这台看实时用量要的：这台 `state` 记录的 ID 与本机的好友机器钥匙。还没写过记录、没有 Accord 时是 null，好友就当这台没有实时。
  async liveEndpoint() {
    try {
      const id = (await this.coda.list(KIND, { scope: 'local' })).find(entry => entry.spec?.record === 'state')?.id, accord = await this.coda.get(ACCORD);
      const machine = accord?.status?.certificate?.key ?? accord?.spec?.author;
      return id && machine ? { id, machine } : null;
    } catch { return null; }
  }
  // 本机桶里算作机主的：匿名桶（无 person）与机主本人的桶（person 是机主身份）；别的 person 的访客与他人的未签桶一律不算机主自用。
  // 机主身份：有好友网关就是它给的本机作者（没有身份就没有机主身份）；没有网关就退到本机 coda/accord@1 的 spec.author，读不到也是没有。
  async ownRows(gateway, from, to, loadSame = this.sameLoader()) {
    const { owner, buckets } = await this.readBuckets(gateway, from, to, loadSame);
    return recoverBuckets(ownBuckets(buckets, owner), this.sourceId, readRecovery(this.dir));
  }
  // 本机的 Agent 轮次桶（套好同型号映射）与机主身份。
  async readBuckets(gateway, from, to, loadSame) {
    const owner = gateway ? gateway.status.author ?? null : await this.accordOwner();
    return { owner, buckets: await this.mapped((await fetchUsageBuckets(input => this.coda.query(USAGE, 'buckets', input), { from, to })).buckets, loadSame) };
  }
  async mapped(fetched, loadSame) {
    const same = await loadSame(fetched);
    await this.confirmed(fetched, same.flatMap(([, services]) => services));
    return this.labelled(fetched, same);
  }
  labelled(rows, same) {
    return same.reduce((marked, [names, services, final]) => markSame(marked, names, services, { final }), confirmServices(rows, [...this.services.values()]));
  }
  // 服务写成对象地址（不说接口）的行要换成同一个 UUID 的带接口的引用，把用得上的引用记进 this.services：只认见过并存下的、同型号映射给的与空间的模型服务目录里的（后面的更新前面的）；目录只在有这样的行时读，读不到就按前两者。
  async confirmed(rows, refs) {
    const listed = needsInterface(rows) ? await this.coda.modelServices.listPhysical().catch(() => []) : [];
    const services = new Map([...namedServices(rows.map(row => row.service)), ...this.services, ...namedServices([...refs, ...listed.map(({ kind, id }) => `coda://${kind}/${id}`)])]);
    if ([...services].some(([id, ref]) => this.services.get(id) !== ref)) {
      this.services = services;
      this.servicesDirty = true;
    }
    if (this.servicesDirty) this.servicesDirty = !this.save('services.json', Object.fromEntries(services));
  }
  // 另一种 scope 的桶（SCOPES）：宿主没声明这个能力（旧宿主）、没有提供机记录或报 invalid_input 就没有这一路，返回空；别的错照抛，留着上一份。
  async scopedBuckets(scope, from, to) {
    let entry;
    try { entry = (await this.coda.list(USAGE.kind, { scope: 'local' }))?.[0]; } catch (e) { if (NO_CAPABILITY.has(e?.code)) return []; throw e; }
    if (entry?.spec?.capabilities?.[SCOPES[scope]] !== true) return [];
    try { return (await fetchUsageBuckets(input => this.coda.query(USAGE, 'buckets', { ...input, scope }), { from, to })).buckets; } catch (e) { if (e?.code === 'invalid_input' || NO_CAPABILITY.has(e?.code)) return []; throw e; }
  }
  // 本机记账：Agent 轮次桶里不算机主自用的（访客）加上插件自报桶，按（UTC 日, 人）打成记录；提供方是这台的来源 ID（即提供机给回执写的 provider）。
  async refreshMetered(buckets, owner, from, to, loadSame, author) {
    const isGuest = bucket => bucket.person && bucket.person !== owner;
    const all = [...buckets.filter(isGuest), ...await this.mapped(await this.scopedBuckets('app', from, to), loadSame)];
    // 访客行的服务还说不出接口的是未决，不记：写成没有接口就和它的回执对不上，会被错算成未签。
    const rows = all.filter(bucket => !isGuest(bucket) || !needsInterface([bucket])), pending = all.length - rows.length;
    this.metered = buildMeteredBodies(rows, { provider: this.sourceId, owner }).map(({ body }) => ({ record: 'metered', author, sourceId: this.sourceId, body }));
    this.provider = this.sourceId;
    this.meteredError = pending ? `有 ${pending} 条访客用量暂时查不到模型服务的接口，这次先不计入本机记账` : null;
  }
  // 好友用了本机分享出去的模型服务：打包同本机记账，另成一种记录。不从这些行里认服务的接口：认得的接口会写进发布给好友的行。
  async refreshFriendUse(from, to, loadSame, author) {
    const buckets = await this.scopedBuckets('friend', from, to);
    const rows = this.labelled(buckets, await loadSame(buckets)).filter(bucket => bucket.person);
    this.friendUse = buildMeteredBodies(rows, { provider: this.sourceId }).map(({ body }) => ({ record: 'friend-use', author, sourceId: this.sourceId, body }));
    this.friendUseError = null;
  }
  // 本机核心资源 coda/accord@1 的 spec.author（机主本人的根身份，与好友网关签名用的是同一个）；没装、没权限、没绑定都是 null，不抛错。
  async accordOwner() {
    try {
      const author = (await this.coda.get(ACCORD))?.spec?.author;
      this.owner = typeof author === 'string' && author ? author : null;
    } catch { this.owner = null; }
    return this.owner;
  }
  usageSpec(kind, id, body, author) { return { record: 'usage', kind, id, author, sourceId: this.sourceId, legacy: this.source.legacy, body }; }
  // 本机曲线约每分钟重算一次，只查最近 48 小时的桶。
  curveTick() {
    return this.serial(async () => {
      if (this.stopped) return;
      try {
        await this.refreshSource();
        const gateway = await this.gateway(), now = Date.now();
        const loadSame = this.sameLoader();
        const buckets = await this.ownRows(gateway, now - CURVE_HOURS * 3_600_000, now + 1, loadSame);
        const key = `${TODAY_CURVE_KIND}\0${this.sourceId}`, body = buildTodayBody(buckets, { now });
        // 本机用量有变化（刚结束了一轮）、或上次没读到，就先把借用记录读到最新，两者经下面同一次 project 写进目录；没变化不翻页读执行记录。
        if (usageChanged(this.local.get(key)?.body, body) || this.lendingPending) this.lendingPending = await this.refreshLending(loadSame) === 'stale';
        this.local.set(key, this.usageSpec(TODAY_CURVE_KIND, this.sourceId, body, gateway?.status.author ?? null));
        this.curveError = null;
      } catch (e) {
        this.curveError = message(e);
        console.error('Token 消耗榜算不出曲线：', this.curveError);
      }
      await this.project();
    });
  }

  // 好友在两种时候重算：同步时，和好友网关有变化时（去抖）。
  async watchFriends() {
    let primed = false;
    try {
      this.disposables.push(await this.coda.watch(SOCIAL, () => { if (primed) this.later(); }, { scope: 'local' }));
    } catch {}   // 没装或没启用好友插件：没有可订阅的，同步时再看
    try {
      this.disposables.push(await this.coda.watch(USAGE.kind, arg => {
        const status = arg?.entry?.status;
        if (primed && status && status.receiptSeq !== this.receiptSeq) { this.receiptSeq = status.receiptSeq; this.later('receiptDebounce', () => this.receiptTick()); }
      }, { scope: 'local' }));
    } catch {}   // 老后端没有可订阅的提供机状态：同步时照读
    // 没有好友网关时机主身份取自本机 Accord：它的作者变了（绑了身份、换了身份），带 person 的自用桶归属跟着变，重算本机用量；有网关时用网关的，不理它。
    try {
      this.disposables.push(await this.coda.watch(ACCORD.kind, ({ entry } = {}) => {
        if (primed && !this.gatewayAvailable && (entry?.spec?.author ?? null) !== this.owner) this.later('ownerDebounce', () => this.sync());
      }, { id: ACCORD.id }));
    } catch {}   // 没有 Accord：机主身份读不到，只留匿名桶
    primed = true;
  }
  later(slot = 'debounce', run = () => this.mirrorTick()) {
    clearTimeout(this[slot]);
    this.timers.delete(this[slot]);
    this[slot] = setTimeout(() => { this.timers.delete(this[slot]); run().catch(() => {}); }, MIRROR_DEBOUNCE_MS);
    this[slot].unref?.();
    this.timers.add(this[slot]);
  }
  receiptTick() {
    return this.serial(async () => {
      if (this.stopped) return;
      await this.refreshReceipts();
      await this.project();
    });
  }
  mirrorTick() {
    return this.serial(async () => {
      if (this.stopped) return;
      try { await this.refreshMirror(await this.gateway()); } catch (e) { console.error('Token 消耗榜读不到好友的记录：', message(e)); }
      await this.project();
    });
  }
  // 本机提供机投影（coda/usage@1）里消费方签好的 `coda/resource-usage` 回执，从榜单归档窗口的起点起翻页读全（`receipts`，只读，只收受众恰为公开的），连同本机已安装插件的显示名（coda/plugin@1 的 spec.name）一起放进目录。
  // 提供机的记录明确可读、却没声明 `capabilities.resourceUsage`（老后端）就不查；老后端、没权限（not_found、forbidden）当作没有，清空；
  // 没读全（翻页到上限仍有更多、游标缺失或重复）与别的错一样是瞬时的，留着上一份完整快照，不拿半份覆盖。
  async refreshReceipts() {
    let supported = true;
    try {
      const entry = (await this.coda.list(USAGE.kind, { scope: 'local' }))?.[0];
      if (entry && entry.spec?.capabilities?.resourceUsage !== true) { supported = false; this.receipts = []; this.receiptsIncomplete = false; }
    } catch {}
    if (supported) try {
      const found = [], from = Math.floor((Date.now() - ARCHIVE_DAYS * DAY_MS) / DAY_MS) * DAY_MS;
      const seen = new Set();
      let after, complete = false;
      for (let page = 0; page < MAX_PAGES; page++) {
        const read = await this.coda.query(USAGE, 'receipts', { from, limit: RECEIPT_PAGE, ...(after ? { after } : {}) });
        found.push(...(Array.isArray(read?.receipts) ? read.receipts : []));
        if (!read?.more) { complete = true; break; }
        if (typeof read.nextCursor !== 'string' || seen.has(read.nextCursor)) break;
        seen.add(read.nextCursor);
        after = read.nextCursor;
      }
      this.receiptsIncomplete = !complete;
      if (!complete) console.error('Token 消耗榜没读全提供机的资源消耗回执，先留着上一份完整的');
      else {
        const newest = new Map();   // 目录里一个 (作者, kind, id) 一条：提供机万一给了几个版本，按 (version, sig) 留胜出的
        for (const receipt of found) if (receipt && (!newest.has(receiptKey(receipt)) || outranksReceipt(receipt, newest.get(receiptKey(receipt))))) newest.set(receiptKey(receipt), receipt);
        const specs = [...newest.values()].filter(receipt => receipt?.kind === RESOURCE_USAGE_KIND && typeof receipt.author === 'string' && typeof receipt.id === 'string' && receipt.id.length <= 256 && Number.isFinite(receipt.version)
          && typeof receipt.sig === 'string' && isPublicAudience(receipt.audience) && !('cert' in receipt) && receipt.body && typeof receipt.body === 'object' && !Array.isArray(receipt.body))
          .map(({ author, kind, id, version, sig, body }) => ({ author, kind, id, version, sig, audience: ['public'], body }));
        this.receipts = specs.filter(spec => Buffer.byteLength(JSON.stringify({ record: 'resource-usage', ...spec })) <= MAX_RESOURCE_RECORD_BYTES);
        this.receiptsIncomplete = this.receipts.length < specs.length;   // 极端超限被滤掉的，不报完整
      }
    } catch (e) {
      if (NO_CAPABILITY.has(e?.code)) { this.receipts = []; this.receiptsIncomplete = false; }
      else { this.receiptsIncomplete = true; console.error('Token 消耗榜读不到提供机的资源消耗回执：', message(e)); }
    }
    try {
      this.pluginNames = Object.fromEntries((await this.coda.list(PLUGIN, { scope: 'local' })).flatMap(entry => {
        const id = entry?.id ?? entry?.spec?.id, name = entry?.spec?.name;
        return typeof id === 'string' && typeof name === 'string' && name ? [[id, name]] : [];
      }));
    } catch (e) { if (NO_CAPABILITY.has(e?.code)) this.pluginNames = {}; }
  }
  // 好友网关里的好友（includePending: false）、好友与自己别的设备发布的三种记录，镜像成目录里的记录。本机自己发布的不镜像（本机用量记录就是它们的正本）。
  // 某个作者的某一种读失败或没读全，留着上一份，不让它从目录里消失；没有好友网关就清空。
  async refreshMirror(gateway) {
    if (!gateway) {
      if (!this.gatewayUnready) { this.friends = []; this.mirror.clear(); this.mirrorCut.clear(); }
      return;
    }
    const self = gateway.status.author ?? null, mine = [this.sourceId, ...this.source.legacy];
    try {
      const read = await this.coda.query(gateway.ref, 'friends', { includePending: false });
      this.friends = [...new Set((Array.isArray(read.friends) ? read.friends : []).map(friend => friend?.author).filter(author => typeof author === 'string' && author))];
    } catch {}
    const authors = [...new Set([self, ...this.friends].filter(Boolean))];
    for (const key of [...this.mirror.keys()]) if (!authors.includes(key.split('\0')[0])) this.mirror.delete(key);
    for (const author of this.mirrorCut) if (!authors.includes(author)) this.mirrorCut.delete(author);
    for (const author of authors) {
      for (const kind of MIRROR_KINDS) {
        let read;
        try { read = await this.fetchAllRecords(gateway.ref, { kind, author, ...(kind === RESOURCE_USAGE_KIND && { includeAudience: true }) }); } catch { if (kind === RESOURCE_USAGE_KIND) this.mirrorCut.add(author); continue; }   // 读失败：留着上一份，回执另标成没读全
        if (read.truncated) { if (kind === RESOURCE_USAGE_KIND) this.mirrorCut.add(author); continue; }   // 没读全（游标重复或缺失、翻到上限）：四种记录一样留着这个作者这一种上一份完整的，不拿截断的前缀覆盖
        const sized = read.records
          .filter(record => typeof record?.id === 'string' && record.id.length <= 256 && Number.isFinite(record.version) && record.body && typeof record.body === 'object' && !Array.isArray(record.body)
            && !(author === self && mine.some(sourceId => ownedBySource(kind, record.id, sourceId))) && !(kind === RESOURCE_USAGE_KIND && ('cert' in record || !isPublicAudience(record.audience))))
          .map(record => ({ record: 'mirror', author, kind, id: record.id, version: record.version, body: record.body, ...(kind === RESOURCE_USAGE_KIND && { audience: ['public'], ...(typeof record.sig === 'string' && { sig: record.sig }) }) }))
        const limit = kind === RESOURCE_USAGE_KIND ? MAX_RESOURCE_RECORD_BYTES : MAX_RECORD_BYTES, specs = sized.filter(spec => Buffer.byteLength(JSON.stringify(spec)) <= limit);
        if (kind === RESOURCE_USAGE_KIND) { if (specs.length < sized.length) this.mirrorCut.add(author); else this.mirrorCut.delete(author); }
        this.mirror.set(`${author}\0${kind}`, specs);
      }
    }
  }

  // 本机 Magpie 插件与本机模型路由插件各自的同型号映射，每一路一个 `[names, services, final]`（顺序同 SAME）：`names` 是 `{ [asked]: 名字 }`，`services` 是这个插件提供的模型服务的引用；
  // `final` 为真表示 names 已是最终名字：模型路由的名字是策略显式写下的 `canonicalModel`，新版 Magpie 回 `normalized: true`；旧版 Magpie 没有这个字段，名字没按 -free／:free 归并过，套的时候补做一次；
  // 每一路的 names 只套在它自己的 services 上（两路不合并：同一个 asked 名在两个插件里可能指向不同的型号）。
  // 只在有行用得上时读，两路并行、各自超时；没装、没启动、读不到或超时的那一路就是没有映射，不抛错，也不影响另一路。
  // 一轮（同步或曲线重算）里消耗与借用共用的懒加载：用得上才查，查一次，成功或失败兜底的结果都给两边复用。
  sameLoader() {
    let pending = null;
    return buckets => (!needsSame(buckets) ? Promise.resolve([]) : (pending ??= this.querySameNames()));
  }
  async querySameNames() {
    return this.same = await Promise.all(SAME.map(async kind => {
      try {
        const entry = (await this.coda.list(kind, { scope: 'local' }))?.[0];
        const { names, services, normalized } = await this.coda.query({ kind, id: entry.id }, 'names', {}, { timeout: SAME_TIMEOUT_MS });
        return [names, services, normalized === true || kind === 'model-router/models@1'];
      } catch { return [{}, [], true]; }
    }));
  }
  // 好友网关（friends/social@1）：本机记录里取第一条；没装、没权限、服务没就绪，或没有记录，都是 null（没有网关），不抛错。
  async gateway() {
    let entry, unready = false;
    try { entry = (await this.coda.list(SOCIAL, { scope: 'local' }))?.[0]; } catch (e) { if (!NO_GATEWAY.has(e?.code)) throw e; unready = e.code === 'service_unavailable'; }
    this.gatewayUnready = unready;
    this.gatewayAvailable = Boolean(entry);
    const status = entry?.status ?? {};
    this.observe(entry ? status.author ?? null : null);
    return entry ? { ref: { kind: SOCIAL, id: entry.id }, status } : null;
  }
  // 翻页读网关的记录，沿 nextCursor 往后；cursor 重复或翻得太多页就停，标记为没读全。
  async fetchAllRecords(ref, query) {
    const records = [], seen = new Set();
    let cursor;
    for (let page = 0; page < MAX_PAGES; page++) {
      const read = await this.coda.query(ref, 'records', { ...query, limit: 200, ...(cursor ? { cursor } : {}) });
      records.push(...(read?.records ?? []));
      cursor = read?.nextCursor;
      if (!read?.truncated) return { records, truncated: false };
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    }
    return { records, truncated: true };
  }

  // 借用：本机的借用执行记录翻页读全，对着各台好友插件写的借用对照汇总两样：这台的 `lending` 记录（只在本机目录），和要发给好友的 `coda/token-lending`（按型号汇总、不含授权号，另带直接对端好友的公钥明细）。
  // 没有 executions 权限组、好友插件没装（协议不在、读不到）时没有借用，不生成记录；别的读失败留着上一份（含 this.local 里上次的借用汇总）。
  // 对不上好友的一条也没有时不写 lending 记录，页面就和没有借用时一样；发给好友的汇总照样有，读全了没有借用是真实的 0。
  // 返回并记下（lendingState）这次的结果：读完是 'fresh'；明确没有借用能力（not_found、forbidden）是 'unavailable'，sync 据此撤回此前发布的借用汇总；
  // 瞬时错误没读到、或好友插件还没写出任何借用对照（空数组）是 'stale'，两份旧缓存留着、绝不误撤。
  async refreshLending(loadSame = this.sameLoader()) {
    this.lendingFresh = null;
    this.lendingState = 'stale';
    if (this.stopped) return this.lendingState;
    const facts = [];
    let entries, complete = false;
    try {
      let after;
      for (let page = 0; page < MAX_EXECUTION_PAGES; page++) {
        const read = await this.coda.query(USAGE, 'executions', { limit: 50, ...(after ? { after } : {}) });
        facts.push(...(read?.facts ?? []));
        const last = read?.facts?.at(-1);
        if (!read?.more || !last) { complete = true; break; }
        after = { providerId: last.providerId, executionId: last.executionId };
      }
      entries = await this.coda.list(LENDING_KIND);
      // 好友插件算完后至少写出一条（可以是空的）对照；一条都没有是它还没就绪或首次计算失败，按瞬时处理，不发假的 0。
      if (!entries.length) return this.lendingState;
    } catch (e) {
      // 明确没有这组能力（没权限、没装好友插件）：两份本地投影一起清空；别的错（含服务还没就绪）是瞬时的，两份一起留着，等下次读。
      if (e?.code === 'not_found' || e?.code === 'forbidden') { this.setLending([], {}); return (this.lendingState = 'unavailable'); }
      console.error('Token 消耗榜读不到借用记录：', message(e));
      return this.lendingState;
    }
    if (!complete) console.error(`Token 消耗榜的借用执行记录超过 ${MAX_EXECUTION_PAGES * 50} 条，没读全：页面标出数字可能偏少`);
    // 两份投影出自同一次读取：都算完才一起换上，算不出来就都不动。
    let parts, bodies;
    try {
      const map = lendingMap(entries), now = Date.now();
      // 本机对应服务的执行项也走同一份同型号映射（和用量桶一样），借用明细、同步汇总与消耗榜的型号键才一致；映射读不到就是没有映射。
      const maps = await loadSame(lendingUsageItems(facts));
      const mapped = maps.length ? markFactsSame(facts, maps) : facts;
      parts = lendingParts(lendingBody(mapped, map, { now, complete }));
      bodies = buildLendingSyncBodies(mapped, map, { now, complete });
    } catch (e) {
      console.error('Token 消耗榜算不出借用记录：', message(e));
      return this.lendingState;
    }
    this.setLending(parts, bodies);
    this.lendingFresh = bodies;
    return (this.lendingState = 'fresh');
  }

  // 换上这台的借用明细与要发给好友的借用汇总（本机记录里的 coda/token-lending 块）。
  setLending(parts, bodies) {
    this.lending = parts;
    for (const key of [...this.local.keys()]) if (key.startsWith(lendingKey(''))) this.local.delete(key);
    for (const [part, body] of Object.entries(bodies)) this.local.set(lendingKey(`${this.sourceId}/${part}`), this.usageSpec(LENDING_SYNC_KIND, `${this.sourceId}/${part}`, body, this.currentAuthor));
  }

  // ——— 发布与撤回（一次一件，按顺序做） ———

  serial(work) {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }
  async tick() {
    if (this.stopped) return;
    await this.sync();
    this.refreshPrices();   // 两路独立刷新，不等网络、不拖住后面的订阅
    this.refreshModelsDevPrices();
  }
  // 每轮同步：重算本机的月块日归档与曲线、镜像好友的记录，把全集写进目录，再把归档、曲线与借用汇总交给好友网关发布（历史上关过分享的设备升级后也一样：直接对当前 ID 正常发布覆盖）：
  // 规范哈希去重、证书过期与暂停时的排队、恢复后自动补发都在网关里；没有网关就不发布，不碰上次同步的结果。
  sync() {
    return this.serial(async () => {
      if (this.stopped) return;
      this.lastError = null;
      let author = null;
      try {
        await this.refreshSource();
        const gateway = await this.gateway();
        author = gateway?.status.author ?? null;
        // 借用与用量互不牵连：读不到借用不挡用量，也不发假的 0；读到了随用量一起发布。
        // 这一轮的消耗与借用共用一次映射查询的结果（成功或失败兜底），两边的型号键不会分裂。
        const loadSame = this.sameLoader();
        if (await this.refreshLending(loadSame) !== 'stale') this.lendingPending = false;
        const now = Date.now(), d = new Date(now - ARCHIVE_DAYS * DAY_MS);
        const from = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), sourceId = this.sourceId;
        // 本机用量记录与发布的都只有这个作者名下的用量：person 是它或无身份的行；别的身份的行不进以它签名的记录，另进本机记账。
        const { owner, buckets: all } = await this.readBuckets(gateway, from, now + 1, loadSame);
        const buckets = recoverBuckets(ownBuckets(all, owner), sourceId, readRecovery(this.dir));
        const jobs = [...Object.entries(buildArchiveBodies(buckets)).map(([part, body]) => [DAY_ARCHIVE_KIND, `${sourceId}/${part}`, body]), [TODAY_CURVE_KIND, sourceId, buildTodayBody(buckets, { now })],
          ...Object.entries(this.lendingFresh ?? {}).map(([part, body]) => [LENDING_SYNC_KIND, `${sourceId}/${part}`, body])];
        // 借用汇总没读成时，local 里上次读到的原样留着，不发布。
        const kept = [...this.local].filter(([key]) => key.startsWith(lendingKey('')));
        this.local = new Map([...kept, ...jobs.map(([kind, id, body]) => [`${kind}\0${id}`, this.usageSpec(kind, id, body, author)])]);
        this.curveError = null;
        try { await this.refreshMetered(all, owner, from, now + 1, loadSame, author); } catch (e) { this.meteredError = `读不到本机记账的用量：${message(e)}`; }
        try { await this.refreshFriendUse(from, now + 1, loadSame, author); } catch (e) { this.friendUseError = `读不到好友用我模型的用量：${message(e)}`; }
        await this.refreshMirror(gateway);
        await this.refreshReceipts();
        if (!gateway) return;
        const { certState, pausedKinds = [] } = gateway.status;
        let live = await this.liveEndpoint();
        // 全新安装还没写过记录，好友拨不到：这时各部分都算好了，先写一次，第一次发布就带得上。
        if (!live && !this.ready) { this.ready = true; await this.project(); live = await this.liveEndpoint(); }
        const sent = [];
        let switched = false;
        for (const [kind, id, body] of jobs) {
          let result;
          try { result = await this.coda.call(gateway.ref, 'publish', { kind, id, body: kind === TODAY_CURVE_KIND && live ? { ...body, live } : body }); } catch (e) { result = { state: 'error', error: message(e) }; }
          if (result.state === 'error') this.lastError = `发布 ${id} 失败：${result.error ?? '未知错误'}`;
          else {
            // 按网关实际签名的作者登记；途中身份换了，后面的清理与成功确认都不再基于旧作者。
            if (result.author && result.author !== author) { switched = true; author = this.observe(result.author); }
            if (author) this.published.set(publishedKey(author, kind, id), true);
          }
          if (!result.skipped) sent.push(result.state);
        }
        if (switched) { this.lastSync = null; this.save('published.json', Object.fromEntries(this.published)); return; }
        // 全是网关已同步过的（没有新记录可发），整体状态看网关自己的证书与暂停情况。
        let state = worst(sent)
          ?? (!author ? 'no_identity' : certState === 'needs_cert' ? 'needs_cert' : pausedKinds.some(kind => jobs.some(job => job[0] === kind)) ? 'paused' : 'synced');
        // 月块拆法变了（整月 ↔ 半月 ↔ 周），同一个月里不再用的旧块逐条（带 id）撤回，免得和新块重复；撤回没确认完成，整体就不是 synced。
        // 借用块只在借用汇总读全了的这一轮清理：本机名下已发布却不在这份快照里的借用块一并撤（轮次改记到别的月以后，旧月的最后一块不会残留）；
        // 明确失去借用能力（收回了 executions 权限、卸了好友插件）的这一轮，本机名下发布过的借用块全部撤回，且不等用量发布成功（某类用量暂停也照撤）；
        // 瞬时没读成、没读全（含新快照拆成了别的块、旧块还在同一个月里）就一块也不撤，等读全了再清。
        const unavailable = this.lendingState === 'unavailable' && author;
        const wholeLending = unavailable || (this.lendingFresh && Object.values(this.lendingFresh).every(body => !body.incomplete));
        const kinds = state === 'synced' ? [DAY_ARCHIVE_KIND, LENDING_SYNC_KIND] : unavailable ? [LENDING_SYNC_KIND] : [];
        if (kinds.length) {
          const current = new Set(jobs.map(([kind, id]) => publishedKey(author, kind, id)));
          const stale = [];
          for (const kind of kinds) {
            const sweep = kind === LENDING_SYNC_KIND;
            if (sweep && !wholeLending) continue;
            const months = new Set(jobs.filter(job => job[0] === kind).map(([, id]) => id.split('/')[1].slice(0, 7)));
            const prefix = publishedKey(author, kind, '');
            for (const key of [...this.published.keys()]) {
              const id = key.slice(prefix.length);
              if (!key.startsWith(prefix) || current.has(key) || !ownedBySource(kind, id, sourceId) || !(sweep || months.has(id.split('/')[1].slice(0, 7)))) continue;
              const result = await this.retractOne(gateway.ref, kind, id);
              if (result.state === 'retracted') this.published.delete(key);
              else if (result.state === 'error') this.lastError = `撤回 ${id} 失败：${result.error ?? '未知错误'}`;
              else stale.push(result.state);
            }
          }
          state = worst([state, ...stale]);
        }
        this.save('published.json', Object.fromEntries(this.published));
        // 借用对照还没就绪（stale）时只撤旧消耗记录，旧借用块与「已撤」标记留到下一次同步，免得借用块先被撤、新的却还发不出去。
        if (state === 'synced' && !this.lastError) state = worst([state, await this.retireLegacy(gateway, author, { skipLending: this.lendingState === 'stale' })]);
        if (this.lastError) state = 'error';
        this.lastSync = { state, author };
        if (state === 'synced') this.lastSyncAt = Date.now();
      } catch (e) {
        this.lastError = message(e);
        if (author) this.lastSync = { state: 'error', author };
      } finally {
        this.ready = true;
        await this.project();
      }
    });
  }

  // 记下最近读到的作者；读不到、或换成了别的作者，上次的同步结果就作废（A → B → A 也不恢复旧的 synced），从 pending 重新算。
  observe(author) {
    this.currentAuthor = author;
    if (!author || (this.lastSync && author !== this.lastSync.author)) this.lastSync = null;
    return author;
  }

  // 经网关撤回一条记录，一定带 id：网关省略 id 会按 kind 把同作者所有记录都撤了，包括别的设备的。
  async retractOne(ref, kind, id) {
    try { return await this.coda.call(ref, 'retract', { kind, id }); } catch (e) { return { state: 'error', error: message(e) }; }
  }

  // 把 sourceIds 名下的记录（三种 kind）逐条经网关撤回：远端查到的（有作者才查，只取非空记录体）、网关待发队列里的、本机 published.json 记着发过的。
  // 没有身份时网关的撤回只取消本机还没发出去的待发项，返回 no_identity，这也算撤完。
  // 返回 { complete, state }：查询被截断或有一条没撤回成（排了队、出错），complete 为 false，本机索引原样留着下次再清；已确认撤回的键等整轮完成才一起删。
  async retire(gateway, author, sourceIds, kinds = SHARED_KINDS) {
    let complete = true;
    const states = [], confirmed = [];
    const fail = text => { this.lastError = text; complete = false; states.push('error'); };
    for (const kind of kinds) {
      const owned = id => sourceIds.some(sourceId => ownedBySource(kind, id, sourceId));
      const emptyBody = body => !body || !Object.keys(body).length || isWithdrawn(kind, body);
      const ids = new Set();
      if (author) {
        const read = await this.fetchAllRecords(gateway.ref, { kind, author });
        if (read.truncated) fail('记录太多，没能查全，旧记录可能还没撤回完');
        for (const record of read.records) if (owned(record.id) && !emptyBody(record.body)) ids.add(record.id);
      }
      for (const item of (await this.coda.query(gateway.ref, 'outbox', { kind })).items ?? []) if (item.desired === 'publish' && owned(item.id)) ids.add(item.id);
      // 本机记着发过的，即使远端这次没查到（落在截断页外、还在网关队列里）也按记着的 ID 撤；键有带作者的，也有没有作者前缀的旧键。
      const keysOf = new Map();
      for (const key of this.published.keys()) {
        const id = recordIdOf(key, author, kind);
        if (id === null || !owned(id)) continue;
        keysOf.set(id, [...(keysOf.get(id) ?? []), key]);
        ids.add(id);
      }
      for (const id of ids) {
        const result = await this.retractOne(gateway.ref, kind, id);
        if (result.state === 'retracted' || (!author && result.state === 'no_identity')) { confirmed.push(...keysOf.get(id) ?? []); continue; }
        if (result.state === 'error') fail(`撤回 ${id} 失败：${result.error ?? '未知错误'}`);
        else { complete = false; states.push(result.state); }
      }
    }
    if (complete) for (const key of confirmed) this.published.delete(key);
    return { complete, state: worst(states) ?? 'synced' };
  }
  // 换成机器 ID 之前的随机 UUID 留下的记录，同步成功后撤回；没撤回完整就下次同步再来（skipLending：不碰借用块、也不记已撤）。返回这一步的状态。
  async retireLegacy(gateway, author, { skipLending = false } = {}) {
    const todo = this.source.legacy.filter(id => !this.retired.has(id));
    if (!todo.length) return 'synced';
    let state = 'synced';
    try {
      const done = await this.retire(gateway, author, todo, skipLending ? SHARED_KINDS.filter(kind => kind !== LENDING_SYNC_KIND) : undefined);
      state = done.state;
      if (done.complete && !skipLending) for (const id of todo) this.retired.add(id);
    } catch (e) { this.lastError = message(e); }
    this.save('published.json', Object.fromEntries(this.published));
    return state;
  }
}
