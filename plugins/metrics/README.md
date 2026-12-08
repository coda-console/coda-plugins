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
- 观测存储只拉本机持有的来源，按 `max(设置的采样周期, 来源的 intervalSeconds)` 调 `sample`。

## `metrics/series@1` 的 6 个公开操作

读权限 `read`：

- `describe`：分页列出序列目录与元数据，可按 `sourceId` 或 `objectId` 筛选，`cursor` 取上一页的 `nextCursor`；
- `range`：查 UTC 半开区间 `[from, to)`（至多 400 天、50 条序列），每个序列按窗口与 `maxPoints` 选用 `raw`、`1m` 或 `15m`，返回点、缺口、覆盖率与统计；
- `storage`：持有机上库的真实路径与各文件字节、可复用空闲字节、保留策略与每档实际可查窗口、容量预算与按来源统计。

管理权限 `admin`：

- `preview-retention`：按拟议保留期预演，返回各档预计删除行数与截断时刻，不改数据；
- `apply-retention`：一个事务里记下新策略（重启仍生效）、把未汇总的数据汇总进粗粒度桶、删除过期行；
- `purge-source`：清除一个来源在固定截止时刻 `beforeAt` 之前的数据，跨截止的桶整桶保留，重发做同一件事。

两个写操作的结果里 `previewSynced: false` 表示数据改动已经提交、预览与发现记录尚未刷新，会由每分钟的维护自动重试。

### 统计与 P95 口径

- `min` / `max` / `avg`：`avgBasis` 为 `duration` 时按覆盖时长加权，为 `sample` 时按样本数平均（`delta` 用后者），`delta` 另给区间和 `sum`；
- `p95`：只在 `raw` 精度下按原始样本精确计算（`p95Basis: raw_samples`）；降采样桶精度下为 `null`（`unavailable_at_rollup`），不会从桶均值推算；
- `coverageRatio`：覆盖时长占实际统计区间 `[effectiveFrom, effectiveTo)` 的比例；`gaps` 标出 `no_data`、`reset`（计数器回退）与 `interrupted`（桶内断采）。

## 三档保留期与容量预算

| 档位 | 精度 | 默认保留 | 设置项 |
| --- | --- | --- | --- |
| raw | 原始点（来源周期，默认 10 秒） | 2 小时 | `metrics.rawRetentionHours` |
| 1m | 1 分钟桶 | 48 小时 | `metrics.m1RetentionHours`（不小于原始点保留期） |
| 15m | 15 分钟桶 | 30 天 | `metrics.m15RetentionDays`（不短于 1 分钟桶保留期） |

细档的数据只有在汇总进粗档之后才会被删。`metrics.maxStorageMB`（默认 128）限制主库加 WAL 的合计字节：超出时从最旧的数据起裁剪并回收，仍超出就标记 `overBudget` 并暂停写入；`metrics.maxSeries`（默认 500）限制序列数，到上限后拒绝新序列并记录错误。
通过 `apply-retention` 应用的保留期持久保存在库里，重启后不会被设置页里的默认值覆盖。

## 「观测存储」视图

在「设置 › 插件 › 观测存储」的插件设置浮窗里打开（`contributes.settingsFloat`，需要 Coda 36 及以上），不占顶层侧栏。页面只经上面的公开协议读写，不依赖私有接口：

- 头部标明「历史存于 <机器名>」、`metrics.sqlite` 的绝对路径（可复制）、最后写入时间与刷新；
- 磁盘占用与预算：主库、WAL、SHM 三个文件合计，可复用空闲；预算进度只按主库 + WAL 对比 `metrics.maxStorageMB`（SHM 不计入），并给出超预算、存储错误告警；
- 按来源列出序列数、三档点数、估算体积、可查区间与来源错误，可展开该来源的序列目录；
- 保留期：先「预览影响」再「确认应用」，展示实际删除数；
- 按来源清理：选「清理 7 天前」「清理 24 小时前」或「清空全部历史」，截止时刻在点选那一刻固定，确认后清理并立即重读存储占用。
