# Five-Layer Plan

需求：将 memory 插件底层引擎替换为零依赖 OptMem（`@coda-console/memory` 0.1.0 → 0.2.0）。
算法基准：[VictorTaelin/OptMem](https://github.com/VictorTaelin/OptMem) 提交 `1fb164cf39028047781f72ac3bb1e5a691c1dcb0`（2026-07-30）的 `memo` 脚本，下文称「上游」。

## L1 · Codebase

### 1.1 模块与依赖方向（单向，下层不认识上层）

```
main.mjs ─────────────▶ lib/service.mjs ──▶ lib/store.mjs ──▶ lib/optmem.mjs ──▶ lib/definitions.mjs
   │                        │                    │
   │                        └──▶ lib/queue.mjs   └──▶ lib/settings.mjs（只取 normalizeMemoryDir）
   └──▶ lib/settings.mjs
scripts/instructions.mjs ──▶ lib/settings.mjs、lib/definitions.mjs（不加载引擎）
```

| 文件 | 职责 | 是否碰文件系统 |
| --- | --- | --- |
| `lib/definitions.mjs` | 全部常量的唯一事实源 + `fail(code, message)` | 否 |
| `lib/optmem.mjs` | 纯算法：块代数、`cover`、待压缩块、定宽记录编解码、文本校验、分页、`config` 解析 | 否（纯函数） |
| `lib/store.mjs` | 一个记忆目录的全部磁盘读写：路径边界、定宽 seek、追加、修尾、建树、截断 | **是（引擎唯一入口）** |
| `lib/service.mjs` | 6 个操作的业务编排：读操作无锁，写操作整体在项目锁内 | 否（只经 store） |
| `lib/queue.mjs` | 保留：按项目 FIFO + 进程间目录锁；回调多收一个锁凭证 | 仅锁目录 |
| `lib/settings.mjs` | 3 项设置、`normalizeMemoryDir`、`machine-settings.json` 原子读写 | 仅状态目录 |
| `main.mjs` | 宿主适配：发布 1 条引擎记录、本机来源校验、工作区解析、6 工具路由 | 否 |
| `scripts/instructions.mjs` | 开场指令 | 仅读 `machine-settings.json` |

删除：`contributes.setup`、`optionalUses`、`scripts/setup.mjs`、`scripts/sync-project.mjs`、`lib/mnemon.mjs`、`lib/card.mjs`、`lib/repo-cards.mjs`、`lib/sync.mjs`、`.coda/`（两份 bpmn）、`files` 里的 `.coda`；测试侧删 `card/mnemon/repo-cards/sync.test.mjs`、`fake-mnemon.mjs`、`lock-child.mjs`。
`normalizeMemoryDir` 从 `repo-cards.mjs` 原样迁入 `settings.mjs`（它校验的是一项设置）。

### 1.2 常量（`lib/definitions.mjs`，清单与文档里的数字都必须等于它）

```js
export const LOG_REC = 600, TREE_REC = 568, RAW_MAX = 16;          // 物理布局，不可配置
export const ENTRY_MAX = Math.min(TREE_REC - 8, LOG_REC - 40);     // 560
export const KNOBS = { WAKE_LINES: 96, ENTRY_CHARS: 560, PART_CHARS: 20000, PART_LINES: 500 };
export const WAKE_LINES_MIN = 8, WAKE_LINES_MAX = 1000, DEFAULT_MEMORY_DIR = '.memory';
export const LOG_FILE = 'LOG.txt', TREE_DIR = 'TREE', CONFIG_FILE = 'config';
export const OPERATIONS = ['wake', 'note', 'nap', 'recall', 'zoom', 'forget'];
export const READ_ONLY = ['wake', 'recall', 'zoom'];               // 清单里标 safe: true 的恰是这三个
export const RECALL_LIMIT_MAX = 200, PATTERN_MAX = 512;
export const fail = (code, message) => Object.assign(new Error(message), { code });
```

日志记录头 `#<id> <YYYY-MM-DD> ` 最长 39 字节，`id` 最多 26 位数字；560 字节正文 ≈ 186 个汉字。

### 1.3 纯算法（`lib/optmem.mjs`）

```js
/** @typedef {{lo:number, hi:number}} Block  半开 [lo,hi)；size=hi-lo 为 2 的幂，lo % size === 0 */
export function cover(T, budget)                    // → Block[]；与上游逐块相同（同为 IEEE double，60 轮二分 + 余量细化最新块）
export function parseBlock(text)                    // "16-31" → {lo:16,hi:32}；非 ^\d+-\d+$、size<2、非 2 的幂、未对齐 → invalid_argument
export function blockLabel(block)                   // {lo:16,hi:32} → "16-31"
export function pendingBlocks(T, countAt, limit)    // countAt(size) 为该层已有记录数；最小块优先
export function pendingCount(T, countAt)            // 每层 max(0, …) 截断
export function checkText(text, entryChars)         // trim 后返回规范文本；见下「文本不变式」
export function encodeLog(id, date, text)           // → Buffer，长度恒为 LOG_REC
export function decodeLog(buf, index)               // → {id,date,text}；严格校验，失败 store_corrupt
export function encodeTree(text)                    // → Buffer，长度恒为 TREE_REC
export function decodeTree(buf)                     // → string；空白或坏记录 → summary_corrupt
export function paginate(lines, {partChars, partLines})  // → string[][]，每片至少 1 行
export function parseConfig(text, where)            // → 部分 KNOBS；未知键、非正整数、ENTRY_CHARS>ENTRY_MAX → config_invalid（带文件与行号）
```

**不变式**

- **I1 位置即身份**：记忆 `i` 在 `LOG.txt` 的 `[i·600, (i+1)·600)`；块 `[k·s,(k+1)·s)` 在 `TREE/<s>` 的 `[k·568, (k+1)·568)`。一切切片在 `Buffer` 上做，逐条解码，绝不在解码后的字符串上切。
- **I2 文本规范形**：`checkText` 接受的文本满足：`trim()` 后非空、`isWellFormed()`、不含 `[\u0000-\u001f\u007f  ]`、UTF-8 字节数 ≤ `entryChars`。因此 `decode(encode(x)) === x` 对所有合法 `x` 成立（解码用 `TextDecoder('utf-8', {fatal:true})` + `trimEnd()`）。
- **I3 严格解码**：`decodeLog` 要求末字节是 `\n`、其余字节无 `\n`、UTF-8 合法、形如 `#<id> <date> <text>` 且 `id === index`。任一不满足即 `store_corrupt` 并指出位置，不做容错。这一条同时机械地挡住三种事故：指向上游 320 字节宽的旧库、分支合并后编号重复或错位、编辑器删了行尾空格。
- **I4 预算界**：`cover(T,B)` 恰好铺满 `[0,T)`、块相邻且对齐、块大小朝现在单调不增；块数 `= min(T,B)`，唯一例外是 `popcount(T) > B` 时等于 `popcount(T)`（对齐块铺 `[0,T)` 的数学下界，已对上游实测确认，如 `B=8, T=511` 得 9 行）。`B ≥ 53` 时对所有安全整数严格 `≤ B`。

### 1.4 存储（`lib/store.mjs`）

```js
/** @typedef {{dir:string, rel:string, sizes:{wakeLines,entryChars,partChars,partLines}}} Store  只由 openStore 构造 */
export async function openStore(repoDir, memoryDir, {wakeLines})  // 校验路径 + 读 config；不创建任何东西
export async function logCount(store)                // floor(size / LOG_REC)；文件不存在为 0
export async function logSlice(store, lo, hi)        // 一次 seek 一次读
export async function* logScan(store, T)             // 分块流式，内存与日志规模无关
export async function treeCount(store, size)
export async function treeGet(store, block)          // 未建 → null
export async function logAppend(store, lock, date, text)   // → id
export async function treePut(store, lock, block, text)    // → false 表示该层长度已不是 lo/size（被别人建了或忘了）
export async function treeDrop(store, lock, block, T)      // → 被丢弃的 Block[]
```

- **I5 路径边界**：`openStore` 先 `normalizeMemoryDir`（仓内相对目录，拒绝绝对路径、`..`、`\`），再取 `<repoDir>/<memoryDir>` 最深已存在祖先的 `realpath`，必须落在 `realpath(repoDir)` 内，否则 `memory_dir_outside`。`LOG.txt`、`config`、`TREE/<size>` 必须是普通文件，`TREE` 必须是目录（`lstat`，符号链接一律拒绝）。
- **I6 读零写**：`openStore`、`logCount`、`logSlice`、`logScan`、`treeCount`、`treeGet` 不创建、不修改、不截断任何文件；残尾由 `floor` 自然忽略，短读的树记录当作未建。
- **I7 写必持锁**：三个写函数第一行 `assert(lock?.held)`。凭证由 `withProjectLock(stateDir, projectId, lock => …)` 传入，释放时置 `held = false`。
- **I8 追加协议**（`logAppend`，锁内）：首次写才 `mkdir` 记忆目录 → 若 `size % 600 ≠ 0`：残尾不含 `\n` 才截掉（崩溃残留），含 `\n` 即 `store_corrupt`（异构文件，原样不动）→ 对最后一条完整记录跑 `decodeLog` → `id = size / 600` → 单次 `write` 整条记录 → `fsync`。`LOG.txt` 除此之外没有任何写入路径。
- **I9 树是稠密前缀缓存**：`treePut` 只在 `treeCount(size) === lo/size` 时追加一条（先截残尾）；`treeDrop` 从 `size` 起逐层把文件截到 `floor(lo/size)` 条，直到 `size > T`。`TREE/` 整个删掉后可由 `nap` 重建，`LOG.txt` 字节不变。
- 尺寸优先级：仓内 `config` > 插件设置 `memory.wakeLines` > `KNOBS` 默认值。`config` 不自动生成。

### 1.5 六个操作（`lib/service.mjs`，`ctx = {projectId, repoDir, stateDir, settings, now}`）

文案一律中文；`text` 是按 `\n` 连接的多行串，行格式与上游一致（`#12 2026-11-29 …`、`#16-31 …`）。

```js
/** @typedef {{block:string, limit:number, source:'raw'|'summaries', text:string, remaining:number, instruction:string}} NapPrompt */
wake(ctx, {part = 1, snapshot})
  // 空库      {awake:true, total:0, text:<初始提示，含记忆目录>}            —— 不建目录
  // 被阻塞    {awake:false, blocked:{block, pending}, nap:NapPrompt}       —— 覆盖里有未压缩的块
  // 正常      {awake:<是否最后一片>, part, parts, snapshot, total, text, next?:{part,snapshot}, nap?:NapPrompt}
note(ctx, {text})            // {id, date, total, nap?}
nap(ctx, {block, summary})   // 无参 {done, nap?}；带参 {status:'saved'|'already_settled'|'raced', block, done, nap?}
recall(ctx, {pattern, limit})// {matches, shown, truncated, text}
zoom(ctx, {block})           // {block, text}
forget(ctx, {block})         // {forgotten, from, nap?}
```

- `wake`：`snapshot` 缺省取当前条数，之后每片都按同一个 `T` 渲染；`snapshot > 当前条数`、`part` 越界 → `invalid_argument`。`awake:true` 只出现在最后一片，`nap` 只随最后一片或阻塞结果返回。
- `note`：日期取 `ctx.now` 的本机日期；返回前按 `T = id + 1` 算下一条待压缩提示。
- `nap`：`block` 与 `summary` 必须同给或同缺；带参时「取 `T` → 算下一个待压缩块 → 比对 → `treePut`」整体在锁内。不是下一个块：已建成 → `already_settled`，否则 `wrong_block` 并指出正确的块。提示正文 `size ≤ 16` 取原始日志，`> 16` 取左右两半摘要（缺半 → `summary_corrupt`，提示 `forget`）。
- `recall`：`new RegExp(pattern, 'iu')`，对整行 `#id date text` 匹配；一趟流式扫描，只留最新的、同时满足 `limit`（1–200）、`PART_LINES`、`PART_CHARS` 的若干条，按旧到新输出；`pattern` 超 512 字符或不合法 → `invalid_argument`。
- `zoom`：两半各按 `wake` 的样子渲染；未来的半边跳过，未压缩写「尚未压缩」；`lo ≥ T` → `out_of_range`。
- `forget`：锁内 `treeDrop`；该处没有摘要 → `not_found`。
- 错误码全集：`invalid_argument`、`wrong_block`、`not_found`、`out_of_range`、`store_corrupt`、`summary_corrupt`、`config_invalid`、`memory_dir_invalid`、`memory_dir_outside`、`lock_timeout`，加 `main.mjs` 的 `forbidden`、`no_session`、`workspace_unavailable`。

### 1.6 宿主适配、设置与清单

- `main.mjs`：保留现有的「单一待发布状态 + 退避重试」「机器层设置先落盘再换内存」「`requireLocal` 先于工作区查询」三段结构；去掉 mnemon 就绪判断、`env` 参数与 `pull_request.closed` 订阅（不再调用 `coda.on`）。记录 spec 仍是 `{name, status:'就绪', projects}`，`status.ready` 恒为 `true`。
- `settings.mjs`：`readSettings(raw) → {enabled, wakeLines, memoryDir}`（`wakeLines` 非 8–1000 的整数时取 96）；`MACHINE_KEYS = ['memoryDir']`。
- `instructions.mjs`：`memory.enabled !== true` 输出空串；开启时不超过 5 行：先调 `memory_engine_wake` 直到 `awake`、记忆目录位置、收到 `nap` 立刻压缩、省略 `target`、子 Agent 不得写记忆、详见 Skill。`memoryDir` 非法时只输出配置有误的提示。
- `package.json`：`version 0.2.0`；`uses` 恰为 `{"coda/thread@1":["workspace"],"coda/machine@1":["read"]}`；设置恰 3 项（`memory.enabled` / `memory.wakeLines` / `memory.memoryDir`，`order` 0–2）；`memory/engine@1` 6 个操作，`wake`/`recall`/`zoom` 标 `safe: true`；每个 input 根为 `type: object` + `additionalProperties: false`，无 `oneOf/anyOf/allOf/$ref`、无 `target`；`block` 用 `pattern: "^\\d+-\\d+$"`；`files` 为 `["main.mjs","lib","scripts","skills","README.md"]`。

## L2 · Static Analysis

唯一规则源：`.dickda/lints/memory-architecture.mjs`，导出 `checkMemoryPlugin(root) → string[]`，直接运行时有问题即退出码 1（`dickda lint`）。
`test/plugins/memory/architecture.test.mjs` 只做一件事：断言它返回 `[]`，让同一套规则也跑在 CI 的 `npm test` 里。规则本体对 Builder 锁定。

| 规则 | 内容 |
| --- | --- |
| R1 零依赖 | 清单无 `dependencies` / `optionalDependencies` / `peerDependencies`；无 `plugins/memory/package-lock.json`；每个 import 说明符只能是白名单内置模块或解析后仍在 `plugins/memory/` 内的相对路径 |
| R2 禁用能力 | 插件 `.mjs` 不得 import `node:child_process`、`node:http(s)`、`node:http2`、`node:net`、`node:tls`、`node:dgram`、`node:sqlite`、`node:worker_threads`，不得出现 `fetch(`、`WebSocket`（没有后台模型调用、没有网络、没有外部二进制） |
| R3 残留清除 | 1.1 的删除清单逐项不存在；`.mjs`、`package.json`、`SKILL.md` 中不得出现 `mnemon`、`embedding`、`sqlite`、`autoSync`、`syncSchedule`、`lazySync`、`pull_request`、`appendToId`、`supersedes` 与旧工具名 `memory_engine_(search|get|remember|link|archive)`（`README.md` 的升级说明除外） |
| R4 分层 | `definitions.mjs`、`optmem.mjs` 不 import 任何 `node:fs*`；`node:fs*` 只允许出现在 `store.mjs`、`settings.mjs`、`queue.mjs`、`scripts/instructions.mjs`；`lib/**` 不 import `main.mjs` 与 `scripts/**`；`store.mjs` 不 import `service.mjs`、`queue.mjs`；`instructions.mjs` 只 import `settings.mjs`、`definitions.mjs` |
| R5 清单契约 | 操作集合与顺序 `=== OPERATIONS`，`permissions.use.operations` 相同且 `sessions: true`；`safe: true` 恰在 `READ_ONLY`；input 根约束如 1.6；`required` 恰为 `note:[text]`、`recall:[pattern]`、`zoom:[block]`、`forget:[block]`、`wake`/`nap` 为空；设置键集合、默认值、上下限与 `definitions.mjs` 相等；`uses`、`files` 深相等；无 `optionalUses`、`contributes.setup`；`version ≥ 0.2.0` |
| R6 写路径收口 | 标识符 `logAppend`、`treePut`、`treeDrop` 只出现在 `store.mjs`（定义）与 `service.mjs`（调用）；`withProjectLock` 只在 `service.mjs` 调用 |

不设类型检查器（仓库是无构建的 ESM）；类型契约写成 JSDoc，由 I7 的锁凭证断言与 L3 的性质测试兜住。
既有静态检查继续作为门禁：`node scripts/check-plugins.mjs`、`node scripts/check-versions.mjs origin/main`、`coda plugin check plugins/memory`。

## L3 · Verification

### Code Verifier（确定性，全部在 `test/plugins/memory/`，随 `npm test` 运行）

| 文件 | 锁定的结果 |
| --- | --- |
| `fixtures/cover-golden.json` + `optmem.test.mjs` | **忠实性**：`cover` 对上游基准提交生成的黄金表（`T` 取 0–3000、2 的幂及其 ±1、300 个 ≤10⁷ 的固定种子随机数；`budget` 取 8/16/96/1000）逐块相等。**性质**：I4 全条；`parseBlock`/`blockLabel` 往返与全部非法形状；`pendingBlocks` 最小优先、`pendingCount` 截断；`checkText` 边界（恰 560 字节通过、561 拒绝、多行、控制字符、孤立代理项）；I2 往返（中文、emoji、4 字节字符、行尾全角空格）；`paginate` 行数与字节双上限；`parseConfig` 全部错误分支 |
| `store.test.mjs` | 文件长度恒为 `n·600` / `n·568` 且每条以 `\n` 结尾；186 个汉字加出处 `[docs/x.md]` 原样读回；残尾自愈（含截在多字节字符中间的残尾）：读忽略、下一次 `note` 截掉并拿到正确 `id`；树层残尾同理；I3：320 宽文件、编号错位、行尾被删空格 → `store_corrupt` 且文件逐字节未变；I5：仓外符号链接、`LOG.txt`/`TREE` 为符号链接、6 种非法 `memoryDir`；仓内符号链接可用；I7：无凭证调用写函数即抛；`config` 覆盖 `WAKE_LINES`/`ENTRY_CHARS`/`PART_*` 生效且优先于设置 |
| `service.test.mjs` | `wake`：空库不建目录、不足预算逐条原样、小 `PART_LINES` 下分页与 `next`、两片之间插入 `note` 后第二片不漂移、`snapshot` 过大报错、缺摘要时 `awake:false` + `nap`、补完后出现 `#a-b` 行；`nap`：64 条记忆严格按「全部 2 → 4 → … → 64」共 63 步建树，`≤16` 取原文、`>16` 取两半摘要，`wrong_block`/`already_settled`/`raced`；`recall`：大小写不敏感、中文、非法正则、跨读块边界（5000 条）、预算截断保留最新并标 `truncated`、`limit`；`zoom` 四种形态；`forget`：跨层级联截断含同层后续兄弟、`LOG.txt` 哈希不变、之后 `nap` 可重建；**I6**：三个只读操作前后整个仓库目录快照（路径 + 哈希）相同，含目录不存在时；**并发**：进程内 50 个并发 `note` 与 4 个子进程各写 25 条，`id` 恰为 0..N-1、无重复、逐条通过 `decodeLog` |
| `main.test.mjs` | 恰发布 1 条记录；跨机与 `caller.machine` 缺失（`undefined`/`null`/空串/无 `caller`）对 6 个操作都 `forbidden`，且未查工作区、仓库快照不变；`no_session`、`workspace_unavailable`；6 工具经假宿主在临时仓库端到端走通（含 worktree 路径）；错误码透传；从不调用 `coda.on`；退避重试、`deactivate` 清理；`machine-settings.json` 只含 `memoryDir`、原子写、落盘失败沿用旧值；目录层覆盖 `memory.memoryDir` 时工具与开场指令仍用机器层的值 |
| `instructions.test.mjs` | 未启用输出空串且退出码 0；启用时含 `memory_engine_wake`、记忆目录、省略 `target`、子 Agent 红线、Skill 名，行数 ≤ 5；非法目录；`SKILL.md` frontmatter 与正文契约（6 个工具名、wake 至 awake、收到 nap 立刻压缩、出处写法、子 Agent 红线、代码仓红线） |
| `architecture.test.mjs` | L2 全部规则 |

命令（写入 `.dickda/verifiers/memory-code.sh` 与 `.dickda/project.md`）：

```sh
npm ci && node scripts/install-plugins.mjs
node --import ./test/coda-view-loader.mjs --test 'test/plugins/memory/*.test.mjs'
npm test
node scripts/check-plugins.mjs
node scripts/check-versions.mjs origin/main
coda plugin check plugins/memory && node scripts/check-plugin-runtime.mjs plugins/memory --module
for i in $(seq 25); do node --test test/plugins/memory/service.test.mjs || exit 1; done   # 并发用例连续 25 次
```

### Agent/UI Verifier（盲测，规约 `.dickda/verifiers/memory-agent.md`）

验证工种不读实现，只拿到规约、一个空的临时研究仓和装好本分支插件的 Coda。每步留证据（工具调用原文、`wc -c`、`git diff`、设置页截图）。

1. **设置页**：恰 3 项，标题与默认值为 关 / 96 / `.memory`；没有安装步骤、没有任何向量或路径配置。
2. **默认静默**：未开启的目录，会话开场没有任何记忆指令；开启后有，且写明先 `wake`。
3. **开箱即用**：会话里只见 6 个 `memory_engine_*` 工具，均不必填 `target`；空库 `wake` 返回友好提示，仓库里没有出现 `.memory/`。
4. **记与读**：`note` 一条 180 个汉字带 `[docs/…]` 出处的记忆 → 拿到 `#0`；第二条 `note` 带回压缩提示；按提示 `nap`；`wake` 得到 `awake: true` 与原文；`LOG.txt` 大小是 600 的整数倍，`git diff` 可读。
5. **压缩与下钻**：把 `memory.wakeLines` 调到 8，写入 40 条以上，`wake` 先要求压缩，逐条 `nap` 后醒来，行数符合预算，近处原文、远处 `#a-b` 摘要；`zoom` 能逐层下到原文；`forget` 后 `LOG.txt` 不变、`nap` 可重建。
6. **检索**：`recall` 中文与正则命中，宽泛正则被截断并说明只给了最新若干条。
7. **边界**：把 `.memory` 换成指向仓外的符号链接，6 个工具全部拒绝且仓外无新文件；两个会话同时各 `note` 20 条，编号连续无重复。

## L4 · Work Graph & Prose

| 批次 | Work Order | 工种 | 难度 | 内容 | 依赖 |
| --- | --- | --- | --- | --- | --- |
| 1 | A1 | architect | hard | 删除清单；重写 `package.json`；`definitions.mjs`、`settings.mjs` 定稿；`optmem.mjs`/`store.mjs`/`service.mjs` 带 JSDoc 契约的导出骨架；`queue.mjs` 加锁凭证与注释更新；`.dickda/lints/memory-architecture.mjs` + `architecture.test.mjs`；用上游基准提交生成 `cover-golden.json`；`.dickda/verifiers/memory-code.sh`、`memory-agent.md`；填 `.dickda/project.md` 与 `project.json.verifyCommands` | — |
| 2（并发） | B1 | builder | hard | `optmem.mjs`、`store.mjs` 实现 + `optmem.test.mjs`、`store.test.mjs` | A1 |
| 2（并发） | B2 | builder | normal | `scripts/instructions.mjs`、`skills/research-memory/SKILL.md`、`plugins/memory/README.md`、根 `README.md` 的 memory 一行 + `instructions.test.mjs` | A1 |
| 3 | B3 | builder | hard | `service.mjs`、`main.mjs` + `service.test.mjs`、`main.test.mjs`、`helpers.mjs`、并发子进程脚本 | B1 |
| 4（并发） | V1 | verifier | normal | Code Track：跑 L3 全部命令与 25 连跑；独立 `review-commit`，逐条核对 I1–I9；用上游 Python `cover` 另取一批随机 `T` 做差分 | B2、B3 |
| 4（并发） | V2 | verifier | hard | Agent/UI Track：按 `memory-agent.md` 盲测 7 个场景 | B2、B3 |

B1 与 B2 文件集不相交；B3 不改 `store.mjs` 的导出签名，需要改时退回 Lead 重派 A1。Builder 不得改 `.dickda/lints/`、`.dickda/verifiers/`、`cover-golden.json`、`architecture.test.mjs`。

**只保留的领域说明**（A1 写入 `.dickda/knowledge/`，B2 写入 README）

- `nap` 的摘要由宿主会话里的 Agent 写，插件自己从不调用模型，也没有任何后台任务；压缩债平均每条 `note` 一次。
- `LOG.txt` 与 `TREE/` 靠行尾空格定宽，不能手工编辑，编辑器的「保存时去行尾空格」会破坏它；坏了的结果是 `store_corrupt`，不是静默错位。
- 与上游 OptMem 的差别只有三处：记录宽度（600/568 对 320/288）、不提供 `init`/`config`/`import` 命令（首次 `note` 建库，`config` 手写）、`recall` 用 JavaScript 正则。
- 从 0.1.x 升级：旧的 `.memory/items/*.md` 卡片不会被读取也不会被删除；状态目录里旧的 mnemon 索引与二进制成为孤儿文件，可手工删除。

## L5 · Human Review

需要人确认的只有下面这些，其余都由 L1–L3 机械保证。

1. **记忆跟着工作树走，分支并行写会在合并时冲突**。每个会话写的是自己检出目录里的 `LOG.txt`；两个分支各自追加后，编号都从同一个数接着排，合并时必然冲突，手工解完还会重号。项目锁只管同一份文件上的并发，管不了这件事。本方案的做法是如实实现需求，并保证这种文件一读就报 `store_corrupt`、不会静默错位。是否接受「研究仓的记忆只在一条分支上写」这个使用约束，还是要另开需求做合并策略，需要拍板。
2. **`memory/engine@1` 原地换了全部操作**。协议名不变，旧的 6 个工具直接消失；旧卡片不迁移、旧索引与 mnemon 二进制不自动清理。确认不需要迁移工具与自动清理。
3. **`memory.wakeLines` 下限 8 守不住预算**。对齐块铺满历史至少要 `popcount(T)` 行，这是上游算法的数学下界（`wakeLines=8`、511 条记忆时输出 9 行）。建议保留需求里的 8–1000，并在说明里写「超出至多几行」；想要严格不超，下限需提到 53 以上。
4. **`memory.enabled` 不拦工具**。它只控制开场指令；工具在任何目录都能调，第一次 `note` 就会建 `.memory/`。隔离代码仓靠插件 Tag 与 Skill 里的红线，这是需求原样，确认可接受。
5. **`recall` 的正则在插件主进程里同步执行**。方案只限制了模式长度（512）并逐块让出事件循环；病态正则仍可能卡住插件进程。本轮不引入 worker 线程，确认可接受这个残余风险。
6. **与上游存储不互通**。600 字节宽的 `LOG.txt` 不能交给上游 `memo` 读，反之亦然；指向上游旧库时插件拒绝并保持文件不动。

最终验收锚点：Agent/UI 场景 4 与 5 —— 在一个空研究仓里不做任何安装配置，开启开关后一个会话能记下中文长记忆、被要求压缩、醒来看到近清远粗的全景。
