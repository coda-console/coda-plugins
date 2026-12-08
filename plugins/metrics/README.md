# 观测存储

每台采集机一个本地 SQLite 时序库：后台按周期采样本机持有的各个观测来源，分三档保存，并经公开协议 `metrics/series@1` 提供目录、区间数据、统计与存储管理。
库文件是状态目录下的 `metrics.sqlite`（含 `-wal`、`-shm`），历史只存在采集它的那台机器上，不跨机汇总；别的机器要看，经协议带 `machine` 去问持有机。

## 三种身份

| 名称 | 是什么 | 用在哪 |
| --- | --- | --- |
| `objectId` | 被观测对象的规范 Coda 资源地址 `coda://<种类>/<UUID>`，UUID 入库归一化为小写 | 同一对象的多个来源共用它；`describe` 可按它筛选 |
| `sourceId` | 一条 `metrics/source@1` 来源记录的 ID | 按来源统计、`describe`、`purge-source` |
| `metrics/series@1` 记录 | 持有机发布的唯一一条发现记录（来源数、序列数与有界微曲线预览） | 查询与管理的目标：`coda.list('metrics/series@1', { scope: 'local' }, { machine })` 找到它，再带同一个 `machine` 调用操作 |

序列的全局 ID（`seriesId`）由来源 ID 与来源内序列 ID 各自 `encodeURIComponent` 后用 `/` 连接，可逆。

## 采集插件怎样接入 `metrics/source@1`

在清单里用 `optionalProtocolImplementations` 声明实现 `metrics/source@1`，并为每个被观测对象发布一条记录：

- `objectId`、`name`、`sourceType`、`intervalSeconds`（必填）与可选 `group`；
- 一条来源记录终身绑定一个 `objectId`，换目标请发布新记录；序列的 `kind`（`gauge` 瞬时值 / `counter` 单调累计值 / `delta` 区间增量）与 `unit` 一旦首次登记就不可变，类型或单位变了的样本不会写入，须换新的 `seriesId`；
- 实现只读操作 `sample`，返回这一刻的一批观测（每批至多 500 条，带稳定 `seriesId`、`observedAt`、`value`、`quality`）。`counter` 给累计原值，存储换算为「单位/s」；`delta` 可带 `bucketStartMs` / `bucketEndMs`，同一区间重报按它覆盖修正；
- `counter` 遇到设备重启、换口等累计值可能不降反升的换代，带上可选的 `resetToken`（如设备 bootId、网卡索引；与上一样本不同即换代）或 `reset: true`（显式断段）：这一样本只建新基线、记一次回退，绝不把跨代差值算成速率；
- 观测存储只拉本机持有的来源，按 `max(设置的采样周期, 来源的 intervalSeconds)` 调 `sample`，并按这个实际周期判断缺口与计数器断段（设置的周期热更新后同步生效）。

## `metrics/series@1` 的 6 个公开操作

读权限 `read`：

- `describe`：分页列出序列目录与元数据，可按 `sourceId` 或 `objectId` 筛选，`cursor` 取上一页的 `nextCursor`；
- `range`：查 UTC 半开区间 `[from, to)`（至多 400 天、50 条序列），每个序列按窗口与 `maxPoints` 选用 `raw`、`1m` 或 `15m`，返回点、缺口、覆盖率与统计；整份查询合计超过 `max(8000, maxPoints)` 个点、或结果超过 800 KiB 时各序列一起降到更粗的档（点数超配额时先降档、不先构造结果），全落到 `15m` 仍超就报 `too_many_points`；
- `storage`：持有机上库的真实路径与各文件字节、可复用空闲字节、保留策略与每档实际可查窗口、容量预算与按来源统计；已发现但还没写入过（如首轮就超时）的来源也列出，采样失败或写入被整批拒收时 `lastError` 是最近一次失败的原因，`lastWriteAt` 仍是最后一次成功写入的时刻。

管理权限 `admin`：

- `preview-retention`：按拟议保留期预演，返回各档预计删除行数、截断时刻与应用后实际最早留存的时刻 `earliestKeptAt`（没有留存数据为 `null`），不改数据；同时发一枚绑定这组保留期与截止时刻 `asOf` 的预览令牌 `previewToken`（`expiresAt` 前有效，观测存储重启后失效）；
- `apply-retention`：一个事务里记下新策略（重启仍生效）、把未汇总的数据汇总进粗粒度桶、删除过期行。任何一档比现行策略短都必须带上策略一致、未过期的 `previewToken`，按预览的 `asOf` 截断，同一枚令牌重发不会多删；令牌缺失、失效或策略不符时报 `preview_required`，须重新预览；
- `purge-source`：清除一个来源在固定截止时刻 `beforeAt` 之前的数据，跨截止的桶整桶保留，重发做同一件事。

两个写操作的结果里 `previewSynced: false` 表示数据改动已经提交、预览与发现记录尚未刷新，会由每分钟的维护自动重试。

### 统计与 P95 口径

- `min` / `max` / `avg`：`avgBasis` 为 `duration` 时按覆盖时长加权，为 `sample` 时按样本数平均（`delta` 用后者），`delta` 另给区间和 `sum`；
- `p95`：只在 `raw` 精度下按原始样本精确计算（`p95Basis: raw_samples`）；降采样桶精度下为 `null`（`unavailable_at_rollup`），不会从桶均值推算；
- `coverageRatio`：覆盖时长占实际统计区间 `[effectiveFrom, effectiveTo)` 的比例，按观测区间与窗口、桶的交集计：`gauge`、`counter` 的观测覆盖它之前的 `[at − dur, at)`，`delta` 覆盖 `[at, at + dur)`，跨几个桶就按交集计入几个桶（样本值仍只归 `at` 所在的桶），重叠的区间按并集只算一次；`gaps` 标出 `no_data`、`reset`（计数器回退）与 `interrupted`（桶内断采）；
- 精度选择：查询起点早于某档完整留存的下界（已被裁剪或按来源清除过）时不选那一档，改读仍完整的粗档，所以延长保留期后也不会从已裁空的细档读出空结果。

## 三档保留期与容量预算

| 档位 | 精度 | 默认保留 | 设置项 |
| --- | --- | --- | --- |
| raw | 原始点（来源周期，默认 10 秒） | 2 小时 | `metrics.rawRetentionHours` |
| 1m | 1 分钟桶 | 48 小时 | `metrics.m1RetentionHours`（不小于原始点保留期） |
| 15m | 15 分钟桶 | 30 天 | `metrics.m15RetentionDays`（不短于 1 分钟桶保留期） |

细档的数据只有在汇总进粗档之后才会被删；`delta` 原始点要整段区间都早于截断才删，尾部还没汇总的长区间会留着。`metrics.maxStorageMB`（默认 128）限制主库加 WAL 的合计字节：超出时从最旧的数据起裁剪并回收，仍超出就标记 `overBudget` 并暂停写入；`metrics.maxSeries`（默认 500）限制序列数，到上限后拒绝新序列并记录错误。
设置页里的三项保留期只在首次建库时定下初始策略并持久保存在库里；此后改设置不会改保留期（更不会静默缩短、删除数据），调整请在「观测存储」视图里先预览再应用。

## 「观测存储」视图

在「设置 › 插件 › 观测存储」的插件设置浮窗里打开（`contributes.settingsFloat`，需要 Coda 36 及以上），不占顶层侧栏。页面只经上面的公开协议读写，不依赖私有接口：

- 头部标明「历史存于 <机器名>」、`metrics.sqlite` 的绝对路径（可复制）、最后写入时间与刷新；
- 磁盘占用与预算：主库、WAL、SHM 三个文件合计，可复用空闲；预算进度只按主库 + WAL 对比 `metrics.maxStorageMB`（SHM 不计入），并给出超预算、存储错误告警；
- 按来源列出序列数、三档点数、估算体积、可查区间与来源错误，可展开该来源的序列目录；
- 保留期：先「预览影响」再「确认应用」，展示实际删除数；
- 按来源清理：选「清理 7 天前」「清理 24 小时前」或「清空全部历史」，截止时刻在点选那一刻固定，确认后清理并立即重读存储占用。
