# 观测（observe）

在每台机器上托管一个本机时序引擎（VictoriaMetrics 单机社区版，下称引擎），按磁盘预算决定能不能收存观测数据。设计见 coda-env 的 `docs/proposals/observability-plugin.md`。

**现状**：有引擎托管、磁盘预算、上报协议 `observe/inbox@1` 与持久账本、重放，以及读的一侧：查询协议 `observe/query@1`（同时是会话里的 Agent 工具）和看板，以及让任何插件都能打点的生产方辅助库（`producer/observe-producer.mjs`），observe 自己的健康指标也用它上报。

## 引擎从哪来

- 引擎二进制在平台子包 `@coda-console/observe-vm-<平台>` 的 `bin/victoria-metrics` 里（`darwin-arm64`、`linux-x64`、`linux-arm64`）。observe 按当前平台解析这个包，核对文件存在且可执行。
- 平台不支持、子包没装或文件不能执行时，状态是「引擎不可用」并写明原因，不重试，也不影响插件激活。
- observe 在 `optionalDependencies` 里把三个子包精确钉成 `1.0.0`（不带 `^`、`~`），并带两份内容相同的锁（`scripts/install-plugins.mjs` 以 `package-lock.json` 的存在来发现要安装的插件；两份同在时 `npm ci` 优先读 `npm-shrinkwrap.json`；发到 npm 的包里只带 shrinkwrap。两份可能分别在不同路径上生效，所以要求逐项一致），都锁住三个子包的 `version`、`resolved`、`integrity`、`optional`、`os`、`cpu`。`node scripts/check-plugins.mjs` 核对这两份锁与清单的钉版本一致、两份彼此一致；联网的 `test/plugins/observe/engine-install.test.mjs`（设 `CODA_TEST_NETWORK=1` 才跑，不进 CI）再核对 integrity 与 registry 一致，并按锁在临时目录 `npm ci` 后确认引擎能被定位、`-version` 与锁定表一致。改了钉版本或升了 observe 的版本号，要在干净目录里用 `npm install --package-lock-only --ignore-scripts` 重新生成 `package-lock.json`，再 `npm shrinkwrap` 得到 `npm-shrinkwrap.json`（它会把 package-lock 改名，所以先留一份当 package-lock）。
- **发布状态**：`"private": true` 的首发门槛已撤（子包已发到 npm，observe 已接上它们），`scripts/publish-npm.mjs` 现在把 observe 当普通包处理，包内文件含 `npm-shrinkwrap.json`。**下一步**：合入 main 后，按根 README「首次接入」的步骤对 `@coda-console/observe` 做占位（bootstrap）与可信发布配置，再发布；在那之前 npm 上还没有这个包。
- 正式激活只按平台子包定位。测试与开发入口可在构造 `Observe`（`{ binary }`）或调用 `locateEngine`（`{ override }`）时显式给出二进制路径；插件不读环境变量，也没有对应的设置。仓库的真实引擎测试在测试代码里读 `CODA_OBSERVE_VM_BINARY`，不设时用 `node scripts/stage-observe-vm.mjs` 放进子包的那份。
- 本版钉住上游 v1.158.0（与仓库 `scripts/observe-vm-lock.json` 一致）。起引擎前先运行 `<二进制> -version` 读出完整发布版本（含 `-rc.1` 这类后缀，不在发布标签上的构建另带提交数），与钉住的版本完全一致才放行，否则不打开数据目录，状态为「版本不符」；读不出版本算「引擎不可用」。这两种都不重试。5 秒内没结束多半是整机太忙：终止探测进程，进「等待重启」，按 1、2、4…最多 60 秒退避后把启动前的检查整个重做；连续 8 次仍超时就改为每 5 分钟试一次，一直试下去（0.8.3 起，之前停在「引擎不可用」）。

## 引擎怎么跑

- 插件随后端启动激活，用 `coda.spawn` 把引擎起成子进程；插件停用、卸载或换代时，引擎随这一代模块被回收（宿主先 `SIGTERM`，两秒后 `SIGKILL`），新一代激活后重新起。
- **状态目录独占**（`lib/lock.mjs`，0.8.2 起）：更新插件时后端会先摘下旧宿主排空，新宿主可能已经激活，两代共用同一个状态目录。所以打开账本、起引擎、写 `nodes.json` 之前，先在状态目录的 `lock.sqlite` 上拿一把锁：用 `node:sqlite` 开一个一直不结束的独占事务，靠的是操作系统的文件锁，持有的进程怎么死（包括 `SIGKILL`）锁都随它释放，不看 PID 文件。它是单独一个空文件，不受账本压缩换文件影响。
  - 拿不到就在后台等，每 250 毫秒试一次：激活照常返回，状态是 `starting`，原因写「等上一个 observe 进程停手」，上报回 `service_unavailable`（生产方会补报）。等过 30 秒（后端收掉旧进程的时限已过）就把原因改成「继续等，不强抢」并记日志，始终不强抢。
  - 停用时先停接新任务与定时器，等在跑的重放、补写、压缩和引擎都结束，再关账本，最后才放锁。还没拿到锁就被停用的，不碰状态目录里的任何东西。拿到锁之后打开账本失败的，同样收拾完就放锁，状态是 `failed` 并留着原因，下一个实例能接手。
  - 0.8.1 及以前不认这把锁：从旧版升到 0.8.2 的那一次，两代仍可能短暂重叠。
- 只监听 `127.0.0.1`，端口由 observe 临时挑选，被占用就换一个，最多试 5 次。
- 每次起进程都生成新的随机密码，写进状态目录 `auth/` 下的 0600 文件（目录 0700），进程参数里只有文件路径；起新进程前、停用时清掉旧文件。带这份凭据能读能写，不带凭据的读和写都要被拒，两项都核对通过才算就绪。引擎端口与凭据只在 observe 模块内部用，不进记录、日志和页面。
- 数据目录是状态目录下的 `vm/data`，引擎参数：`-retentionPeriod=30d`、`-storage.minFreeDiskSpaceBytes=1GiB`、`-dedup.minScrapeInterval=1ms`。
- 就绪后每 15 秒带凭据探活一次。连续 3 次失败（单次 5 秒超时）视为挂住，强制结束。
- 意外退出、启动失败或挂住之后按 1、2、4…最多 60 秒退避重启；连续 8 次仍起不来就停在「重启失败」，不再重试。稳定运行 5 分钟后重新计数。
- **长时间不可用的提醒**（`lib/outage.mjs`，0.8.3 起）：引擎连续 3 分钟没有就绪（不论哪种状态，含等状态目录），就发布一条 `observe/outage@1` 记录，带 `problem`（状态与原因）和 `since`（开始时间），资源列表里能看到（种类「观测故障」），并记一条日志；就绪或停用后删掉记录。看板显示的是 `status` 的 `outage`，按引擎现状现算，记录没写成或没删掉都不影响它。它单独一个种类，`observe/query@1` 的记录不变，还没更新的机器照样能找到查询入口。每 15 秒看一次，内容没变不重写。记录和日志里路径只留最后一段，也不带系统与引擎的原话（只带错误码）和读来的版本号，完整原因看 `status`。磁盘预算暂停时引擎是就绪的，不算在内。没有系统通知。
- 换版本：`vm/engine.json` 记着上次写数据目录的引擎版本（二进制实际报的版本）。版本相同照常打开；不同版本只放行核对过磁盘格式的组合（目前一个都没有），否则不起引擎、显示「版本不符」，数据原样保留。数据目录有数据却没有版本记录的同样不打开。

| 状态 | 含义 |
| --- | --- |
| `starting` | 正在起引擎或等鉴权就绪，或在等上一个 observe 进程放开状态目录（见 `reason`） |
| `ready` | 引擎就绪，可以写 |
| `paused` | 引擎就绪，但磁盘预算触顶，暂停入库 |
| `backoff` | 引擎刚退出或被判挂住，等待重启；或启动前的 `-version` 超时，等着再查 |
| `failed` | 连续重启达上限，启动流程出错，或等到状态目录后打开账本失败 |
| `unavailable` | 没有可用的引擎二进制，或读不出它的版本 |
| `incompatible` | 二进制版本与钉住的不符，或数据目录由别的引擎版本写入 |
| `stopped` | 未启动或已停用 |

## 磁盘预算

- 每分钟统计整个插件状态目录的字节数（引擎数据与缓存、凭据、上报账本），并读所在磁盘的剩余空间。
- 状态目录达到预算的 90%（高水位），或磁盘剩余低于引擎停写线加 512 MiB 时，暂停入库；要状态目录降到 70%（低水位）以下、且磁盘剩余回到停写线加 1 GiB 以上才恢复。状态里记着暂停的起始时间、原因和恢复条件。
- 目录扫描或读磁盘剩余失败时，状态报 `budget_unknown` 与原因，不能入库；下一次统计成功后再按保留的暂停状态与水位判断是否恢复。
- 引擎按 30 天保留期清理旧分区，目录触顶后不一定很快回落。
- 预算用机器级设置「存储预算（MB）」`observe.storageBudgetMB` 调，默认 1024（高水位约 922 MB，低水位约 717 MB）。默认值来自 Mac 上的容量实测，数字、依据与限制见 [BENCHMARK.md](BENCHMARK.md)：预算是上限，不是占用；实测的 8 个节点、每节点 150 条序列、再加 40 个本机生产方，补满 24 小时窗口后状态目录约 125 MB，引擎 30 天约 70 MB。落稳大小高于低水位（预算的 70%）时，暂停之后不会自己恢复，要调大预算才恢复；账本压缩要把整个账本重写成一份临时文件，目录会瞬时接近翻倍，所以预算要留出「2 × 账本 + 引擎」的余量。补报突发引起的暂停，落稳值在低水位之下时，样本释放与压缩之后约 30 秒到两分钟自己恢复。

## 容量（Mac 实测）

数字来自 [BENCHMARK.md](BENCHMARK.md)（脚本 `scripts/bench-observe.mjs`，真实引擎与真实模块）；规模按设计里的「3–8 个节点、每节点 100–200 条序列、再加几十个本机生产方」建模，8 个节点是 1480 条序列、80 个生产方。

- 空载：宿主（独立 Node 进程）约 95 MiB，引擎约 49 MiB，CPU 可以忽略。8 个节点的稳态：宿主 103–207 MiB、引擎约 256 MiB，两者 CPU 合计不到 1%；每个窗口从落账本到写进引擎并读回核对约 17 毫秒；同一分钟整点来的 80 个窗口在账本里串行，最后一个约 2–3 秒到 written。
- 补报 2 小时（9600 个窗口）约 164 秒（58 个窗口/秒），宿主 RSS 峰值 381 MiB。拿到回执后立刻强杀引擎（强杀之前不读引擎）：新引擎约 1.9 秒就绪，1650 个还在保留期里的窗口约 22 秒重放完，数据齐全；宿主与引擎一起被杀、停机超过保留期，重启后照样全部重放。
- **宿主内存**：账本为补报期限（24 小时）内的重报判幂等，每个窗口在宿主内存里留一份紧凑的样本索引（见下「账本、写入与重放」）。8 个节点规模补满 23 小时（110 400 个窗口）实测：强制回收后 `heapUsed` 比空载多约 44 MiB（约 0.4 KB/窗口），索引区另占约 32 MiB；补报中宿主 RSS 最高约 0.5 GB，补完之后没有往下落（留的是补报期间的高水位）。实时稳态满 24 小时没有实测。见 BENCHMARK.md「宿主内存」。
- 查询：8 个节点的 2 小时数据上，预置的 count、P95 在 24–78 毫秒，涨幅排行 86–153 毫秒；预置查询落空时的「归属计算」读 14.4 万个样本约 100 毫秒；一次查询至多读 40 万个样本，8 个节点的全部序列读超过约 10 小时的范围会被 `too_large` 拒，要加 `producer` 或 `match` 收窄。

## 上报

### 协议与身份

- observe 定义并实现 `observe/inbox@1`，写操作 `report`（不是 `safe`）。权限组 `submit` = 读记录 + `report`，不开放给会话，也不开放给好友。生产方在清单里写 `"optionalUses": { "observe/inbox@1": ["submit"] }`，本机没装 observe 时调用照常失败（`not_found` 等），生产方自己跳过。
- observe 激活时发布本机收件记录（稳定键 `local`）。本机插件用 `coda.list('observe/inbox@1', { scope: 'local' })` 找到它，再调 `coda.call(…, 'report', 报文)`。系统标签 `producer` 取宿主认出的插件 ID，`node` 取本机短 ID。
- 从 Coda API Level 85 起，原生机主客户端可通过持有机的 `/v1/calls` 调用两项资源能力。`observe/inbox@1` 的 `submit-report` 只开放 `report`，`observe/query@1` 的 `read-range` 只开放只读的 `range`。使用宿主发现的记录引用。写入回包丢失时，先以同一主体、原记录、操作和请求号查回（`lookupOnly: true`、`input: {}`）。各端独立生成唯一请求号，避免同一机主下不同调用撞号。
- 机器设置 `observe.acceptRemote` 默认关闭。收件记录的 `spec.accepting` 随设置更新，关闭时仍保留记录。每次原生上报按持有机当前设置判定。关闭不影响本机插件上报或原生查询。
- 原生上报要求宿主给出的 `ctx.caller.source` 为 `native`、`principal.owner` 为 `true` 且有 `principal.subject`。系统标签 `producer` 固定为 `client`，按主体与宿主核验的 `device` 分配节点短 ID，无设备 ID 的本地原生端单列。两条上报路径都要求 `caller.machine` 是记录持有机。页面、访客、好友、直接调用的会话与跨机转发一律拒收。
- `node` 对照表存在状态目录的 `nodes.json`（短 ID `n1`、`n2`… → 机器 ID 或客户端标识），只增不改、不复用。报文不收任何自称字段（顶层多一个键就是 `invalid_input`），生产方不能声明 `producer`、`node`、`le` 这几个标签。

### 报文

一份报文是一个生产方的一个窗口：

```json
{
  "catalog": {
    "version": 1, "from": 1765785600000,
    "metrics": [
      { "name": "requests_total", "type": "counter", "unit": "1", "help": "请求数", "labels": { "route": ["list", "read", "other"] } },
      { "name": "queue_depth", "type": "gauge", "unit": "1", "help": "队列长度" },
      { "name": "latency_seconds", "type": "histogram", "unit": "seconds", "help": "耗时", "buckets": [0.1, 1] }
    ]
  },
  "window": { "start": 1765785600000, "end": 1765785660000 },
  "samples": [
    { "metric": "requests_total", "labels": { "route": "list" }, "value": 3 },
    { "metric": "queue_depth", "value": 2, "observedAt": 1765785660000 },
    { "metric": "latency_seconds", "buckets": [0.1, 1], "counts": [1, 4, 0] }
  ],
  "manifest": [
    { "metric": "requests_total", "labels": { "route": "list" }, "value": 3 },
    { "metric": "queue_depth", "value": 2, "observedAt": 1765785660000 },
    { "metric": "latency_seconds", "count": 5 }
  ]
}
```

- **目录**（`catalog`）：版本号 `version`（正整数）、生效起点 `from`（毫秒），和每个指标的名称、类型（`counter`、`gauge`、`histogram`）、单位、说明、标签及其枚举值、直方图桶界（严格递增的有限数，`+Inf` 隐含）。名称是 snake_case；计数器以 `_total` 结尾，读数与直方图不以 `_total`、`_bucket`、`_count`、`_sum` 结尾；`observe_window_` 前缀留给 observe。
- **目录绑定**：本机插件按（producer、目录版本）绑定，原生客户端按（producer、node、目录版本）绑定，生效起点 `from` 随绑定一起持久化。同一版本再来时内容（规范化后的摘要，不计指标与枚举的先后）与 `from` 都必须一致，否则整份拒收（`conflict`）。新版本号必须比已有的都大，`from` 不早于这个生产方已收窗口的终点；窗口归它起点所在的那个版本管（按持久化的 `from` 判）：用新版本报 `from` 之前的窗口不收，用旧版本补报只能补到新版本的 `from` 为止，跨进去的不收。
- **窗口** `[start, end)`：毫秒，长度不超过 1 小时，终点不晚于现在 5 分钟、不早于补报期限（24 小时），起点不早于目录的 `from`；越界整份不收（`invalid_input`）。
- **样本**：计数器 `value` 是窗口增量（非负有限数），时间戳取窗口终点；读数 `value` 是有限数，时间戳取 `observedAt`，须在 `(start, end]`；直方图给 `buckets`（须与目录逐项相同）与 `counts`（各桶增量，比桶界多一项，末项是最高桶界以上，非负整数），observe 展开成累计的 `<名>_bucket{le=…}`，`le="+Inf"` 是窗口总数，时间戳取窗口终点。每个声明的标签都要给，值必须在枚举里。
- **逐条拒收**：未声明的指标（`metric`）、未声明的标签键（`label_key`）、缺标签（`label_missing`）、枚举外的值（`label_value`，拒收，不归入 `other`；要归入 `other` 由生产方在报之前做）、桶界不一致（`buckets`）、非有限或为负的值（`value`）、越出窗口的 `observedAt`（`timestamp`）、同一窗口里重复的序列（`duplicate`）、形状不对（`shape`）。被拒的那条不写，其余照收，回执里逐条列出（至多 100 条）。

### 完整性标记

- **完整性清单**（`manifest`，可不带）：列出本窗口包含的每个序列（指标名加标签），各附值：计数器附 `value`（窗口增量），读数附 `value` 与 `observedAt`，直方图附 `count`（窗口内总数，即 `le="+Inf"` 那一桶）。显式的 0 也要列进去。清单里写了目录没有的指标、值不是数的，或标签不合目录（与样本同一套校验：键须恰好是声明的、值须在枚举里），整份不收（`invalid_input`）。同一窗口只认第一份清单，后来的清单与它不同就保留先收的，算一次拒收（回执里 `index` 为 `null`、原因 `manifest_conflict`）。
- **完整**：「清单已匹配」与「标记已发布」分开记。清单已匹配 = 清单不空，且清单里每一项都有收下的样本、值也对得上。标记 1 可能发出之前，收到的拒收（校验、冲突或清单不同）都记进账本，窗口就此不完整；发标记时按最新结论发 1 或 0。发标记前先把「准备发布，值为 v」记进账本；写入结果不确定（包括之后记进度失败）时按记下的值续写。标记 1 已发布或记下了要发布 1 之后再来冲突的样本，按先到者胜只拒那一条，已存的数据不变，窗口仍然完整（引擎同一毫秒留最大值，发出去的 1 降不下来）。清单里有、样本缺失或被拒收的，不完整；没带清单、清单为空（包括样本也为空）的，不完整。清单以外的序列一律不推断为 0，只当缺口；后续的查询按标记剔除不完整的窗口。
- **标记**：每个（producer、node、窗口）一条 `observe_window_complete{producer, node}`，时间戳取窗口终点，完整写 1，不完整写 0。它最后单独发：先导入业务样本、刷新并逐项读回核对齐全，再单独导入标记、单独核对一次；业务样本没核对通过时不发标记。引擎同一毫秒留最大值，0 之后补齐了可以再发 1，1 发出去就撤不回。

### 回执

`report` 的结果：

| 字段 | 含义 |
| --- | --- |
| `state` | `accepted`：收下的样本已通过校验与冲突判定、写进账本并 fsync，observe 负责写进引擎，生产方可以丢掉这个窗口；`written`：这个窗口已走到账本里的「已写」，引擎此刻就绪，且还在保留期里的窗口的标记是在当前这一代引擎核对过的：留着的样本与完整性标记都写进引擎并读回核对通过（未必已落盘，落盘前被强杀由账本重放补回）。没有样本的窗口也要标记核对过才算。引擎停了或刚重启、还没重放到它时回 `accepted` |
| `replay` | 这份里没有新样本，至少有一条是已收过的同值重放 |
| `producer`、`node`、`window` | observe 认定的生产方、节点短 ID 与窗口 |
| `complete` | 这个窗口是否完整（同完整性标记）；与 `state` 在执行器里同一次读出，回执 `written` 时等于引擎里的标记 |
| `samples`、`rejected` | 收到、新收下、同值重放的条数；逐条拒收的序号、原因码（含 `conflict`、`manifest_conflict`）与说明 |

本机插件调用失败或结果不明（超时、断线）时，用同一个窗口原样重发：已收过的样本算重放，没收过的照收。整份拒收的错误码：`forbidden`（来历不对）、`invalid_input`（报文、目录、窗口或清单不合规）、`conflict`（目录版本冲突、同一起点的窗口终点或目录版本不同、区间重叠）、`service_unavailable`（引擎不在就绪、磁盘预算暂停入库、或正在重放，带 `retryAfterMs`；这时不落账本）、`storage_error`（账本写入失败，已截回上一条完整记录，这次没收下）。

### 幂等与冲突

- 按样本键判：计数器与直方图的每个桶是（node、producer、序列、区间起点），读数是（node、producer、序列、`observedAt`）。同键同值是重放，同键异值是冲突：只拒这一条样本（直方图按整条样本），保留先到的值，同一份里的其他样本照常判；新键照收，所以同一窗口重发 A 并补上 B 时 B 收下。
- 窗口元数据单独判：同一起点的窗口终点与目录版本必须相同，同一（node、producer）的窗口区间不得重叠，否则整份是冲突。完整与否见上「完整性标记」。
- 并发的上报在账本里排成一列判定，同一样本键同时来两个不同的值，先落账本的那个赢。

### 账本、写入与重放

- **账本**：状态目录 `journal/journal.jsonl`，一行一个事件（格式行、序列 ID 登记、目录绑定、窗口元数据、完整性清单、收下的样本、已释放样本的键值、窗口进度）。第一行是格式版本（`{"t":"journal","format":2}`）；没有它的是 0.6.0 之前开发版的旧格式（样本键与清单存的是截短的哈希，换不回精确的序列），启动时改名为 `journal.v1.jsonl` 留着，从空账本开始。追加时循环写到全部字节写完再 fsync，然后才回执；写失败就把文件截回上一条已确认记录的边界（截不回就先不再追加，下次追加前再截），这次回 `storage_error`、不回执。启动读回时，末尾没有换行的残行先截掉，不让它和之后追加的行拼在一起。账本在状态目录里，计入磁盘预算。
- **读回时的重叠写入**：新旧宿主交接时可能有两个写者短暂重叠，后一个不知道某个窗口已收过，把同一窗口又追加一遍（窗口元数据、清单、样本、进度）。这种冲突收件时判不到，读回时同键异值一律取较大的值，不论谁先谁后、核对过没有，每个记一条日志（窗口、序列、时间戳、保留与丢掉的值）；引擎同一毫秒留的就是最大值，账本取较大的才能和它对上，代价是留下的不一定是先收的那个。标记同理：1 已发布或准备发布过的，不退回 0。清单有几份时，标记 1 只对发布它的写者的清单成立，所以 1 已发布或准备发布过的，留样本齐全的那份（有几份就取先到的），没有发过 1 的用最后一份重算完整性；同键同值无事，新键照常并入、补写。压缩按读回后的结果写出，再读回来相同（0.8.1 起）。
- **压缩**：已淘汰的字节（释放了的样本、被取代的窗口元数据、过期的窗口、读不懂的行）超过账本的一半或超过 4 MiB 时压缩：边生成边按块写临时文件（同样写满、fsync），核对长度对上才改名替换，否则删掉临时文件、保留原账本，下次再试。账本目录在改名之前打开，打不开就不替换；改名一成功，内存里的字节边界与清单位置当场切到新账本，之后同步或关闭目录失败只记日志。淘汰与压缩不看磁盘预算，暂停入库时照样回收。
- **窗口进度**：每个窗口的进度显式记在账本里，不从别的字段推断：`accepted`（已接收，样本待写）→ `verified`（样本已核对）→ `marking`（标记待写）→ `written`（已写，标记已核对，记下发布的值）。新样本把窗口退回 `accepted`；只改了元数据（新的空窗口、拒收、收下清单）的退回 `marking`。每推进一步先记进账本；重开账本时，凡是没到 `written` 的都补写、补核对。
- **待核对**：账本里记的 `written` 是当时那一代引擎的结论。一个窗口「核对过」，指它的样本已经释放（早已落盘），或进度是 `written` 且标记是在当前这一代引擎核对的；其余都是待核对，不看记的进度。待核对的窗口：样本不释放、不淘汰，压缩与重启之后照样待核对；回执只给 `accepted`；预置查询与涨幅排行把它当不完整的窗口剔除（引擎里可能留着它以前的标记 1）。个数在 `status` 的 `journal.pending`，其中试过没成的个数与最近一条原因在 `journal.failing`。
- **绑定引擎代次**：一次写入在开头取定引擎进程（端口与凭据，每次起进程都换）和代次，导入、读回、标记都打到它上面，每一步后核对引擎还是这一代，换了代这次就作废。样本的「已核对」带着核对时的代次，补写或发布时代次不同就在本代重新核对样本，通过后才发标记；执行时也重新查资格（是否在重放、预算、引擎是否就绪）。
- **不变量**（`lib/journal.mjs` 顶部，`test/plugins/observe/interleave.test.mjs` 按固定种子随机交错几百个序列逐步核对）：引擎里某窗口的标记为 1、且窗口核对过 ⇒ 清单里每个样本都在引擎里、值等于账本里留下的值（收件时是先到的，读回重叠的追加时是较大的，见上「读回时的重叠写入」）；回执 `written` 时窗口核对过，`complete` 等于引擎里的标记；故障停止后每个已接收的窗口经有限步都到 `written`；已回执 `written` 的样本在之后任何强杀重启后都还查得到，或者窗口待核对、样本仍留在账本里等重试。
- **宿主内存**：判幂等与冲突用的索引是紧凑而精确的，不用哈希。样本引用的序列键（指标名加全部标签）全局驻留成整数 ID，同一序列每分钟重复出现只存一份；压缩时只留活窗口的样本还引用着的序列，重新编号，别的回收。清单里的序列不登记 ID：账本里有 ID 的记 ID，没有的直接记序列键。每个窗口的样本键值是一块共用 `Float64Array` 里的一段（升序的「序列 ID × 2²² + 时间戳距窗口终点的毫秒数」，后接对应的值），二分查找；窗口回收或改索引留下的空洞过半就重排，补报期限过后内存还回去。保留期内的样本另留整行供重放。完整性清单只在窗口到 `written` 之前常驻，之后只记它在账本里的位置，要用时（同窗重报比清单、补齐后重算完整性、压缩）从账本读回。启动时逐行读回、直接建这份索引。
- **串行执行器**：账本的追加、重放、补写、改进度、淘汰与压缩都排进同一个执行器，一次只做一件。重放时本轮名单在执行器里取，之前排着的追加都已落定；每个窗口自己核对完才改成 `written`，收尾不替没核对过的窗口改进度。上报要等正在写的那个窗口做完才轮到。
- **写入引擎**：`/api/v1/import` 的 JSON Lines，带凭据。实测引擎遇到坏行只记日志、整批照样回 204，所以 HTTP 成功不算数：每行写前自检（只许 `metric`、`values`、`timestamps` 三个键，指标名与标签名合规、标签值是非空文本、一个有限数、一个毫秒整数，并都属于这个窗口），写后调 `/internal/force_flush` 让刚写的可查，再按 `{producer, node}` 与窗口 `(start, end]` 用 `/api/v1/export` 读回，每一行（序列、时间戳、值）都对上，记 `verified`，再单独导入并核对完整性标记，记 `written`。写不进或读回对不上就留在账本里，由补写重试。失败的日志带上窗口（生产方、节点、起止），读回对不上的还带第一个对不上的序列、时间戳与两边的值；同一窗口接着以同样的原因失败不重复记，原因变了、或写成过之后又失败才再记。
- **补写**：每 5 秒检查一次，把到了重试时刻的待核对窗口各试一次，坏的跳过、接着试后面的。同一窗口失败后隔 5、10、20…秒再试，最多隔 5 分钟；一轮里失败满 10 个就收手（一次失败可能要等到请求超时），剩下的留到下一轮，失败次数少的在前。每个窗口单独排进执行器，新上报插得进来；原样重报一个待核对的窗口会当场再试一次。有的窗口永远核对不过：同一序列量级悬殊、引擎丢了精度，超过引擎的 30 天保留期，或引擎里留着更大的值；它们一直待核对、一直报在状态里，不挡别的窗口。
- **保留与淘汰**：窗口的样本在「已写入」之后，再保留 60 秒的**引擎健康运行时长**才释放（引擎先在内存里攒约 1 秒，再按 `-inmemoryDataFlushInterval`，默认 5 秒，落盘；非正常退出丢的就是这几秒）。健康运行只算同一代引擎前后两次检查都就绪、且不在重放的时段：引擎停机、退避、重放期间都不计时、不淘汰。释放之后窗口的元数据与各样本键的值按墙钟保留到补报期限（24 小时），期限内重报照样判重放或冲突；更早的窗口本来也不收。「已释放」显式记在窗口元数据里（`released`），压缩写出、读回照用：已释放的窗口只留索引，不进重放名单、不算保留中，补报期限一过就回收，和「没有样本、但标记仍待写」的窗口分开。
- **重放**：重放的责任不只记在内存里。每一代模块打开账本时，不看上次的退出分类，先把保留期内的全部窗口重放一遍，重放完才收新窗口；本代里引擎每次重新就绪（不论报的是哪种退出）也照样全量重放：收到就绪通知时当场关掉普通写入资格（新上报与普通补写），取下此刻保留着的窗口作本轮名单，名单里每个都试过一遍（首轮）才重开；队列里已经排着的普通任务执行时见资格已关就让出，重开后再补写。重放期间不收新样本（回 `service_unavailable`，已收样本的重报照样回执），把账本里还留着样本的窗口按原值重写一遍并补发完整性标记（引擎开了 1ms 去重，同值重写不重复计数）。首轮里每个窗口试一次，成不成都算试过，都试过就恢复收新样本，没成的转给补写；因引擎换代、停机、没就绪或预算暂停而没试到的不算试过，下一次定时检查接着试。每个窗口的**保留期从它自己这次核对成功起重新计算**：重放后、落盘前又被强杀，窗口还在账本里，下次再重放。这一代就此停用的，下一代打开账本时照样重放。
- 磁盘预算暂停入库时，补写与重放也停下，恢复后接着做。

### 健康计数

`Observe.health()` 给出本代模块的内存计数：新收的窗口数与样本数、同值重放的样本数、按原因的拒收数（整份拒收按 `forbidden`、`invalid_input`、`conflict`、`catalog_conflict`、`engine`、`paused`、`replaying`、`unavailable`（在等状态目录或正在停用），逐条拒收按上面的原因码，另有 `storage_error`、`manifest_conflict`）、重放写入的窗口数、冲突的样本数，以及账本的状态（窗口数、留着样本的、待核对的、没核对成的个数与最近一条原因、重放进度、健康运行累计时长、账本字节与已淘汰字节）。

## 怎么给你的插件打点

辅助库只用 Node 内置模块。正本是 `plugins/observe/producer/` 下的 `observe-producer.mjs` 和它依赖的 `observe-catalog.mjs`（随 observe 一起发布），别的插件把这两个文件**照抄成自己插件里的副本**，并在 `scripts/check-plugins.mjs` 的 `COPIES` 里登记，仓库检查逐字核对；示例生产方 `examples/observe-producer/`（不在 `plugins/`，不发布）是一份可跑的参考，装法见它的 README。

清单里声明可选依赖，没装 observe 时插件照常运行：

```json
"optionalUses": { "observe/inbox@1": ["submit"] }
```

最短的接入：

```js
import { createProducer } from './lib/observe-producer.mjs';

const CATALOG = {
  version: 1,
  from: 1767225600000, // 写死的毫秒时间戳，见下
  metrics: [
    { name: 'requests_total', type: 'counter', unit: '1', help: '请求数', labels: { route: ['list', 'read', 'other'] } },
    { name: 'latency_seconds', type: 'histogram', unit: 'seconds', help: '耗时', buckets: [0.05, 0.25, 1] },
    { name: 'queue_depth', type: 'gauge', unit: '1', help: '队列长度' },
  ],
};

let producer;
export function activate(coda) {
  producer = createProducer({ coda, catalog: CATALOG });
  const listed = producer.bind('requests_total', { route: 'list' }); // 声明时绑定：标签值不在枚举里就地抛错
  const latency = producer.bind('latency_seconds');
  const depth = producer.bind('queue_depth');
  producer.start();
  // 热路径：
  listed.inc();
  latency.observe(0.12);
  depth.set(3);
}
export function deactivate() { producer?.stop(); }
```

### 三条约束

1. **标签只能取枚举值。** 目录里每个标签都列出全部取值，`bind` 时值不在枚举里、缺标签键或多标签键都立刻抛错；observe 也会逐条拒收枚举外的值（`label_value`），不会归入 `other`。要归入 `other`，由你在代码里先映射再选句柄。`bindAll(name)` 一次拿到某个指标全部标签组合的句柄。
2. **热路径上不能有动态值。** 句柄在声明时绑好，热路径只做 `inc()`、`set()`、`observe()`：对预分配的槽位做数值加减，不拼字符串、不查字典、不建对象、不派发异步任务（微基准见 `test/plugins/observe/producer.bench.mjs`）。动态的东西（路由名、错误码、用户 ID）不能直接当标签；先在冷路径把它映射到枚举值，再用对应的句柄。
3. **`from` 必须固定。** `catalog.from` 是这份目录生效的起点，写死在代码里，重启后不变，不能取 `Date.now()` 之类的运行时间。observe 按（生产方、`version`）绑定目录和它的 `from`，同一版本再来时内容或 `from` 变了整份拒收。

**改目录的规矩**：目录里任何一处变了（加指标、改枚举、改桶界，连说明和单位也算），就必须升 `version` 并换新的 `from`，新版本的 `from` 要晚于旧版本已经上报过的窗口的终点（取发布之后的一个写死的整点或整日），否则旧账本会拒收；在新 `from` 之前该版本不报。observe 自己的目录（`lib/self-metrics.mjs`）用快照测试守着这条：每个版本的摘要记在 `test/plugins/observe/self-metrics-catalog.test.mjs`，内容变了而版本没升，测试就红。

**升版本的规矩与跨切换点**：

- 目录内容只要有任何一处变，就必须升版本号，不能原地改。同一版本号再来时内容或 `from` 有一点不同，整份拒收（`conflict`，原因 `catalog_conflict`）。版本号只增不减。
- 新版本的 `from` 必须晚于旧版本已收到的所有窗口的终点。observe 的实际检查是「`from` 早于已收窗口的终点就拒」，相等也会收；但别卡着等号写，取发布之后的某个写死的整点。`from` 要对齐整分钟，否则跨过它的那一分钟窗口两边都不收（旧版本的窗口不许越过 `from`，新版本的窗口不许早于 `from`），成为缺口。
- 新版本是在 observe 收下它的第一个窗口时才绑定的，切换点前后的行为因此分两种：
  - **新版本已绑定之后**：窗口终点不晚于 `from` 的由旧版本报，起点不早于 `from` 的由新版本报。旧版本再报终点晚于 `from` 的窗口，整份拒收（`conflict`，原因 `catalog_conflict`），所以补报旧窗口只能补到 `from` 为止；新版本报起点早于 `from` 的窗口也拒收（`invalid_input`），辅助库在 `from` 之前本来就不排队、不上报。
  - **新版本绑定之前**：observe 对旧版本没有「不许越过新 `from`」的限制。旧进程若在这时补报或实时上报一个终点晚于新 `from` 的窗口，这个窗口会先被收下；新版本随后第一次上报时，`from` 早于已收窗口的终点，整份拒收（`conflict`），绑定失败，它之后的窗口也都被拒。所以部署时必须**在切换点之前停掉旧版本**，旧进程不能再报终点晚于 `from` 的窗口；新版本的进程在 `from` 之后第一次封窗时绑定。
- 新代码部署在 `from` 之前时，部署到 `from` 这段时间新进程不报、旧进程已经停了，这段时间查询里是缺口（`missing`），不会当 0。要少丢，就把 `from` 取在部署之后不久的下一个整点。
- **绑定失败怎么办**：绑定失败时 observe 什么都没写（先校验、后落账本），这个版本号还没有被占用，不需要升版本。把代码里写死的 `from` 改成比已收窗口终点更晚的整点，用同一个版本号重新部署即可；已被旧版本收下的窗口保留。只有这个版本号已经被绑定过（observe 收下过它的窗口）时，`from` 与目录内容才固定，要改就必须升版本号。

目录先序列化成实际上报的形态（JSON 往返一次）再校验，所以稀疏数组之类（`[, 1]` 变成 `[null, 1]`）声明时就被拒。目录规则（指标名 snake_case、计数器以 `_total` 结尾、保留标签、标签值须是非空文本、数量上限等）同「上报」一节。校验是 `producer/observe-catalog.mjs` 里同一份纯代码：observe 的收件用它，库在 `createProducer` 时也用它，所以库声明时拒绝的目录和 observe 拒收的目录完全一致。它是辅助库的一部分，副本与 `observe-producer.mjs` 一起抄、一起在 `COPIES` 里登记。

### 库做的事

- **按自然分钟封窗**：每个进程只用一个对齐整分钟的定时器；每个整分钟封一个窗口 `[end − 1 分钟, end)`，计数器与直方图桶取窗口增量，读数取最后一次 `set` 的值（至今没设过的不报，这一分钟没再设就沿用上一次的值，`observedAt` 取窗口终点）。所有已绑定的句柄都写进完整性清单，没有变化的计数器显式报 0，所以窗口会被判为完整。进程停止时当前这一分钟没封的计数丢弃。**封窗晚到不谎报完整**：定时器比分钟边界晚触发超过 1 秒（事件循环被占住、机器休眠），或错过了一个以上的边界时，槽位里的增量混着边界前后的打点，拆不到各分钟，所以这个窗口不报，计入 `stats().late` 并留一条诊断（`late`）。库把两件事分开判：这个窗口的增量能不能归到一个分钟（晚到超过 1 秒，或错过边界，都不能）；这次清槽有没有越过边界、吃掉下一个窗口开头的打点（晚到超过 1 秒算；错过了边界之后补封，清槽落在可归属的边界之后也算，哪怕只晚了几百毫秒——事件循环卡住一分钟以上、之后在容差内补封就是这样）。所以这两种情形下，下一个窗口也不报，再往后恢复；错过边界、但回调恰好在整分钟、清槽正落在边界上时（比如时钟跳变），只丢这一个窗口，下一个窗口是完整的，照常上报。不会把不能归属的窗口当成完整窗口，查询时那几分钟是缺报的缺口。早于 `from` 的窗口不报。
- **发现与上报**：用 `coda.list('observe/inbox@1', { scope: 'local' })` 找本机的收件记录，再用 `coda.call` 调 `report`。协议不存在（`not_found`）或本机没有记录时什么都不报，也不攒新窗口，每个整分钟重新找一次，所以 observe 中途装上或卸载都能自然恢复或停止；`forbidden`（没有权限或宿主拒绝）时同样不攒，并在 `producer.stats().diagnostic` 里留一条诊断，每分钟再试，权限给了就恢复。
- **重试**：待报队列至多 60 个窗口，满了丢最旧的并计入 `stats().dropped`；回执只对应发出去的那个窗口，等回执期间它被挤出队列的话，晚到的回执直接忽略，不会误动现在的队首。失败、结果未知、`service_unavailable`、`storage_error` 等，按 1、2、4、8 分钟（以后一直 8 分钟）的退避，用**同一份**已封好的报文对象重发，内容不会再变。收到 `accepted` 只说明 observe 已落账本，库继续用同一份报文确认到 `written` 才算完成；回执里有 `conflict` 或 `manifest_conflict` 就按回执处理、不再重发；`invalid_input`、`conflict` 的整份拒收重发结果相同，丢弃该窗口并留诊断。
- `producer.stats()` 给出 `{ state, pending, sent, dropped, late, diagnostic }`；`state` 是 `unknown`、`ready`、`absent`（没有 observe）、`forbidden`。

选项：`createProducer({ coda, catalog, clock, collect, transport })`。`collect` 在每次封窗前同步调一次，供生产方把进程内已有的计数或读数写进句柄；`transport` 换掉默认的宿主发现与调用（observe 自己进程内上报用）；`clock` 是 `{ now, setTimeout, clearTimeout }`，测试换成假的。

## observe 自己的健康指标

observe 用同一个辅助库上报自己，生产方身份固定为 `observe`。传输走进程内：直接交给 inbox 的 `report`，不经宿主与网络，但和别的生产方一样要经过目录校验、账本与回执，也和别的指标一样按窗口完整性查询。代码在 `lib/self-metrics.mjs`。第一批指标（目录版本 1）：

| 指标 | 类型 | 标签 | 来源 |
| --- | --- | --- | --- |
| `observe_ingest_windows_total` | counter | `result`：`accepted`（有新样本被收下）、`replay`（没有新样本、没有拒收项，全是已收过的同值重放）、`rejected`（没有新样本被收下且有拒收：整份被拒，或样本全被拒，如全部冲突） | 按 `report` 的回执分类（`lib/self-metrics.mjs` 的 `resultOf`），不是按调用成败 |
| `observe_rejected_samples_total` | counter | `reason`：账本健康计数里的拒收原因（`shape`、`metric`、`label_key`、`label_missing`、`label_value`、`buckets`、`value`、`timestamp`、`duplicate`、`conflict`、`manifest_conflict`、`forbidden`、`invalid_input`、`catalog_conflict`、`engine`、`paused`、`replaying`、`unavailable`、`service_unavailable`、`storage_error`，不认识的归 `other`） | 健康计数的增量 |
| `observe_replay_windows_total` | counter | 无 | 重放写进引擎的窗口数 |
| `observe_conflicts_total` | counter | 无 | 冲突的样本数 |
| `observe_engine_restarts_total` | counter | `exit`：`clean`、`unknown`、`abnormal`（上次退出的分类） | 引擎每次就绪（含启动） |
| `observe_budget_paused` | gauge | 无 | 磁盘预算暂停入库（或统计失败）为 1，否则 0 |
| `observe_journal_bytes` | gauge | 无 | 账本字节数 |
| `observe_engine_resident_memory_bytes` | gauge | 无 | 引擎自己的 `/metrics`（带凭据）的 `process_resident_memory_bytes` |
| `observe_engine_cpu_seconds` | gauge | 无 | 引擎 `/metrics` 的 `process_cpu_seconds_total`（累计 CPU 秒，用 gauge 报，求速率自己对窗口差） |

目录现在是版本 2、`from` 为 2026-12-16T00:00:00Z（版本 1 的 `result` 是 `duplicate`），在这个时刻之前 observe 不报自己的指标。

引擎的内存与 CPU 在每次封窗时读一次引擎的 `/metrics`（不起 `ps` 子进程），读到的值记进下一个窗口；读不到（引擎没就绪、请求失败、没有这一项）就是缺口，不当 0。实测 v1.158.0：Linux 的 `/metrics` 有这两项，darwin 只有 `process_cpu_seconds_total`、没有 `process_resident_memory_bytes`，所以 macOS 上内存读数是缺口。

## 查询

### 协议与工具

- observe 定义并实现 `observe/query@1`，三个操作都是 `safe` 的立即结果：`range`、`top-growth`、`status`。权限组 `read` 开放给会话，宿主据此生成 Agent 工具 `observe_query_range`、`observe_query_top-growth`、`observe_query_status`（加 Agent 的前缀）；输入的根是普通对象，互斥关系（`expr` 与 `preset` 二选一）在处理器里校验。结果连同信封不超过 1 MiB。
- observe 激活时发布一条稳定的本机记录（`key` 为 `local`，`spec` 只有 `name`）。看板与工具用 `list({ scope: 'local' })` 找到它再查询；不写 `target` 时工具取本机这条。
- 引擎的地址与凭据只在 observe 模块里用，不进记录、结果、日志和页面。引擎不在就绪状态时，`range`、`top-growth` 回 `service_unavailable`，`status` 照常回答原因。

### `status`

输入 `{}`。结果：`state`、`reason`（`paused` 时是暂停原因）、`since`，引擎 `engine`、磁盘预算 `budget`、账本 `journal`、入库闸门 `ingest`（`{ ok, reason? }`，只说能不能收新样本；在等状态目录、引擎没就绪、预算暂停、首轮重放还没试完时 `ok` 为假，重放时 `reason` 写明还剩几个窗口；有窗口没核对成不影响它，看 `journal.pending` 与 `journal.failing`）、健康计数 `health`，以及 `catalog`：各生产方当前最高目录版本里的指标摘要（`producer`、`name`、`type`、`unit`、`version`，和 `labels`：标签键 → 枚举值个数，不返回枚举值本身）。整份 `status` 序列化后不超过 256 KiB：引擎、预算、账本、暂停原因等固定部分始终保留，目录摘要放不下的部分被截掉，`truncated` 为真。查 `range` 前用它找指标名与标签。

### `range`

输入（`from` 必填；`expr` 与 `preset` 二选一）：

| 字段 | 含义 |
| --- | --- |
| `expr` | 自由表达式，至多 2000 字符 |
| `preset` | `count`：计数器（名字以 `_total` 结尾）按 `by` 标签分组的窗口计数；`p95`：直方图（名字不带 `_bucket` 等后缀）的 P95 |
| `metric`、`by`、`match`、`producer`、`node` | 只用于 `preset`：指标名；至多 4 个分组标签（可含 `producer`、`node`）；标签相等过滤（不收 `le`）；只取这个生产方 / 节点 |
| `from`、`to` | 起点、终点，epoch 毫秒；`to` 默认现在 |
| `stepMs` | 步长，默认按时间窗自选（约 300 个点，向上取整到分钟） |

结果：`status`（`ok` 或 `empty`，`empty` 带 `reason`）、`mode`、`from`、`to`（实际终点）、`stepMs`、`requestedTo`、`clamped`、`series`（`labels` 加 `points`）、`reasons`（结果里出现过的原因码的说明）；预置查询另有 `excludedWindows`（被剔除的不完整窗口数）、`unattributedIncompleteWindows`（其中归属不明的窗口数，见下文「归属不明的标记 0」）与 `warnings`。每个点 `{ t, state, v?, reason?, excluded? }`，`t` 是点所在步长格的终点（对齐到 `stepMs` 的整倍数；`t` 管终点落在 `(t − 步长, t]` 里的窗口）：

| `state` | 含义 |
| --- | --- |
| `value` | 有值 `v`；`excluded` 是这一格里被剔除的不完整窗口数（不含归属不明的） |
| `gap` | 缺口，从不当 0。`reason`：`missing`（缺报）、`incomplete`（窗口不完整或还没核对完）、`engine_unreturned`（自由表达式：引擎没给这一步的值）、`bucket_mismatch`（P95：桶界不一致，不能合并） |
| `undefined` | 输入窗口都完整，但结果没有定义；`reason` 为 `no_events`（窗口内一个事件也没有，P95 不返回 0）。按实际输入的窗口判，不看引擎返回值 |

```json
{ "preset": "p95", "metric": "latency_seconds", "from": 1797335520000, "to": 1797336060000, "stepMs": 60000 }
```
```json
{ "status": "ok", "mode": "p95", "from": 1797335520000, "to": 1797335700000, "stepMs": 60000, "requestedTo": 1797336060000, "clamped": true,
  "series": [{ "labels": {}, "points": [
    { "t": 1797335520000, "state": "value", "v": 0.94375, "excluded": 1 },
    { "t": 1797335580000, "state": "undefined", "reason": "no_events" },
    { "t": 1797335640000, "state": "gap", "reason": "missing" },
    { "t": 1797335700000, "state": "value", "v": 0.91 } ] }],
  "reasons": { "no_events": "…", "missing": "…" }, "excludedWindows": 1 }
```

**自由表达式**经引擎的 `/api/v1/query_range` 求值：PromQL 兼容、MetricsQL 求值。与 PromQL 的差异（以 <https://docs.victoriametrics.com/metricsql/> 为准）：

- `rate`、`increase` 会用窗口之前的最后一个样本，且不做 Prometheus 式外推；
- `NaN` 样本被从输出里全部去掉：PromQL 返回一串 `NaN` 的查询（如 `(-1)^0.5`），MetricsQL 返回空结果；
- 指标名：函数与二元运算默认去掉指标名，但对不改变原序列含义的函数保留（如 `min_over_time(foo)`、`round(foo)`）；`sum_over_time`、`count_over_time`、`rate`、`increase` 等会去掉；任何函数加 `keep_metric_names` 修饰都保留。结果里的指标名原样透传；
- 区间选择器的窗口可以省略（隐式窗口），PromQL 不允许。

计数器与直方图桶存的是**窗口区间值**（时间戳是窗口终点），求和用 `sum_over_time(x[步长])`，**不要对它们用 `rate()`、`increase()`**。自由表达式**不保证剔除不完整窗口**，也不剔除待核对的窗口。逐点状态的承诺收窄为：只对返回里出现的序列，给引擎没给值的步长补 `gap`（`engine_unreturned`）；整段只算出 `NaN` 的分组被引擎整条去掉，结果里没有它；整个结果为空时返回 `status: "empty"`，`reason` 为「引擎未返回任何序列」。

**预置查询**不经 PromQL：observe 用 `/api/v1/export` 取原始逐窗样本和完整性标记自己算。

- `count`：每个点是终点落在这一格里、且完整的窗口的增量之和；`by` 的每个取值一条序列。显式报的 0 是值；这一格里该序列没有样本（缺报，或清单以外）是 `gap`，不推断为 0。
- `p95`：先按（`producer`、`node`、实际窗口终点）查 `observe_window_complete` 标记，剔除不完整（标记为 0、没有标记，或账本里还待核对）的窗口，数量记在点的 `excluded` 与结果的 `excludedWindows`；再把这一格里完整窗口的同组直方图按桶合并，按桶内线性插值求分位（与 `histogram_quantile` 同口径；落在 `+Inf` 桶就取最高的有限桶界）。合并要求桶界完全一致：不一致的点是 `gap`（`bucket_mismatch`），`warnings` 写明各方的桶界与「请用 `producer` 参数分开求」。合并后总数为 0 是 `undefined`（`no_events`）。
- 终点：不晚于最后一个完整窗口所在的格，也不晚于「现在 − 31 秒」。结果的 `to` 是实际终点，`clamped` 为真说明被截（请求的终点在 `requestedTo`）；没有任何完整窗口时是 `empty`，仍带 `excludedWindows` 与 `unattributedIncompleteWindows`（同样按下一条的归属规则算）。
- 归属不明的标记 0：一个窗口只有完整性标记 0、这个指标没有样本时，标记上只有 `producer`、`node`。分组不按业务标签（`by` 为空）、或 `by` 含 `producer`、`node` 时，它按对得上的 `producer`、`node` 算进那些分组，让它们那一格是 `incomplete`（P95 不判 `no_events`）；`by` 只有业务标签时，只算进样本来自同一（`producer`、`node`）的分组。哪个分组都归不上的，不改任何分组的点（也不计进点的 `excluded`），只计入 `excludedWindows`，数量另给 `unattributedIncompleteWindows`。

**尾点与缓存**（真引擎 v1.158.0 上验证过，见 `test/plugins/observe/query-real.test.mjs`）：

- 尾点替换：引擎默认的 `-search.latencyOffset` 是 30 秒（observe 起引擎不改它，常量 `LATENCY_OFFSET_MS`）；`query_range` 会把比「现在 − 30 秒」更新的点换成更早的值（验证：每 15 秒一个点的序列，最近 30 秒内的点都被换成 30 秒前的值，加 `latency_offset=1ms` 就不换）。observe 的做法是把终点截在「现在 − 31 秒」之前（再加预置查询的上一条），所以结果里没有被替换的点；预置查询读的是 export，本来就没有这个替换。
- 查询缓存：补报写进较早的区间后，引擎的结果缓存不一定重算（验证：同一条 `query_range`，补报后不带参数仍回旧结果，带 `nocache=1` 才是新的）。自由表达式每次都带 `nocache=1`；预置查询与 `top-growth` 读 export，不经结果缓存。所以补报之后再查同一区间能看到新数据。

### `top-growth`

比较当前窗口 `(to − W, to]` 与基线窗口 `(to − 2W, to − W]`，列计数器与直方图事件数涨幅最大的序列。输入（都可省）：`windowMinutes`（W，5 到 360，默认 60）、`limit`（每一列取前几个，至多 50，默认 10）、`to`（默认现在，最晚取「现在 − 31 秒」）、`producer`、`node`。规则固定：

- **序列**：生产方 + 指标名 + 标签（不含 `node`，各节点相加）。计数器取 `*_total`；直方图取事件总数（`le="+Inf"` 那一桶），指标名去掉 `_bucket`。读数不参与。
- **涨幅** `ratio = (当前 − 基线) / 基线`（2 表示 +200%），只列当前大于基线的，在 `growth` 里按 `ratio` 从大到小，同涨幅按增量。
- **没有基线**：基线窗口里没有完整窗口给这条序列样本的，列入 `appeared`（新出现），按当前值从大到小。
- **基线为 0**：基线里有这条序列、合计为 0 的，不算涨幅，列入 `zeroBaseline`，按绝对增量（= 当前值）从大到小。
- **不完整的窗口不参与比较**：只算标记为 1 的窗口，两边各自剔除；`windows` 给出两侧完整与被剔除的窗口数。其中只有标记 0、没有样本，且这个生产方在两侧都没有任何序列（序列按生产方分，归不上）的窗口数另给 `unattributedIncompleteWindows`。基线或当前一侧没有完整窗口时，`warnings` 会说。

### 限制

| 项 | 取值 |
| --- | --- |
| 时间窗 | 至多 7 天 |
| 步长 `stepMs` | 60000 到 86400000 毫秒 |
| 每条序列的点数 | 至多 1500 |
| 序列数 | 至多 100；序列数 × 点数至多 10000 |
| 自由表达式长度 | 至多 2000 字符 |
| 同时进行的查询 | 4 个，超出回 `service_unavailable`（`retryAfterMs` 1000） |
| 超时 | 20 秒，回 `timeout` |
| 结果大小 | 序列化后至多约 900 KiB，超出回 `too_large`（信封上限 1 MiB） |
| 读引擎的数据 | export 至多 48 MiB、40 万个样本，超出回 `too_large` |
| 涨幅排行 | `windowMinutes` 5 到 360，`limit` 至多 50 |

输入不合规回 `invalid_input`，引擎拒绝表达式（4xx）也是 `invalid_input` 并带引擎的说明，引擎其他错误回 `engine_error`。

### 看板

`contributes.views` 的 `page`（单独一页）与 `side`（会话旁）指向同一个 `view/index.html`，只用 `window.coda.list` 与 `window.coda.query` 走 `observe/query@1`：状态卡（含暂停原因、引擎长时间不可用的起点、没核对过的窗口数与最近一条原因）、涨幅排行、可选指标的预置图（纯 SVG：`value` 连成线，`gap` 画浅色竖条，`undefined` 画空心圆，缺口不当 0）、自由表达式输入框。模块在激活时按清单的 `contributes.views` 逐个调 `coda.views.register` 登记这两个视图（宿主只认登记过的处理者，页面不靠处理者下发数据，处理者的 `open` 为空），停用时释放。页面里没有引擎的地址与凭据；单列布局，手机宽度（约 360pt）下可用。

## 状态目录

```
lock.sqlite     独占状态目录用的锁，空文件；别的程序不要打开它
journal/        上报账本（journal.jsonl）
nodes.json      节点短 ID 对照表
vm/data/        引擎数据（含引擎自己的缓存）
vm/engine.json  上次写数据目录的引擎版本
vm/last-exit.json  停用时确知的最坏退出（clean 或 abnormal），先写临时文件再改名；下次启动读后即删，没有或内容无效都算 unknown
auth/           当前这次起进程用的密码文件
```

卸载照插件规则保留状态目录，重装后历史还在。
