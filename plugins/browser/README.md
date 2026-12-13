# 浏览器提供方

本包只含内部模块，未声明外部操作。任务正本由**收到原申请的浏览器提供方持有机**负责，目标设备和窗口只执行获准动作。所有请求、本人控制、失效通知和回执必须回同一持有机，不向其他机器复制正本或故障改投。

## 任务调用契约

在持有机用 `openBrowserTasks(coda.plugin.state, { verify })` 打开 [browser-tasks.mjs](lib/browser-tasks.mjs)，退出时 `close()`。沿用仓内提供方的私有状态目录和 Node SQLite，文件为 `browser-tasks.sqlite`，WAL、FULL、`BEGIN IMMEDIATE`。每次操作在获得写锁后同步复核，提交后才返回。无需主库列、公开记录、定时任务或新桥。

下列方法只给后续提供方内部适配器用。`ctx` 是宿主持有的调用上下文，业务参数只收普通 JSON。**当前没有生产核验器**，不可把方法直接映射为工具，也不可把请求字段、网页消息或 Agent 声明当成核验结果。这里的字段描述本模块需要的事实，不代表宿主已发布 API。

| 方法 | 结果与约束 |
| --- | --- |
| `request(ctx, scope)` | 生成 `{taskId,status:'pending'}`，版本 0。任务 ID 仅定位，不授予权限。范围不可改，换设备、实例、档案、页或扩大权限须另申请。 |
| `activate(ctx, taskId)` | 本人原生确认后进入 `active`，返回递增的 `version`。首次锁定执行实例，交还须同一实例、新确认和更大的快照号。 |
| `prepare(ctx, taskId, step)` | 冻结唯一动作，返回 `unissued` 或 `needsConfirmation`。同一任务最多 128 个动作，一次一个待处理动作。 |
| `claim(ctx, taskId, step)` | 重交完全相同的步骤，含版本和快照。只有 `{status:'issued',action}` 可交给已核实的原实例执行一次。其余结果都不可执行。 |
| `report(ctx, taskId, actionId, receipt)` | 一致回填返回 `reported`，重复回填不推进页面。新页面只能由对应动作的有效回执推进。 |
| `inspect(ctx, taskId, actionId?)` | 原来历可查任务状态、版本和指定动作的状态、结果码，无内容。 |
| `stop(ctx, taskId, reason)` | 本人控制或可信生命周期事件。暂停等中断取消未发放动作。结束、撤权、到期均不可恢复。 |

示例取自[合成商品目录测试](../../test/plugins/browser/browser-tasks.test.mjs)。同一次授权可导航、观察、输入检索词、选择排序、点击翻页、滚动、等待、提取及预览。

```js
const scope = {
  device: 'phone', browser: 'app', profile: 'work', page: 'catalog',
  sites: ['https://shop.example'], expiresAt: Date.now() + 60000,
  actions: ['navigate', 'observe', 'input', 'select', 'click', 'scroll', 'wait', 'extract', 'preview'],
  returns: ['elements', 'text', 'preview'],
};
const step = {
  id: 'search1', version: 1, document: 'doc2', snapshot: 3,
  action: { kind: 'input', ref: 'search', text: '蓝色样品' },
};
```

[参数规则](lib/task-policy.mjs)要求标识符为 1–64 位 ASCII 字母、数字、下划线或连字符。最多 8 个精确 HTTPS 源，有效期最多一小时。导航只收同授权源的规范绝对 `url`，禁止用户信息、查询和片段。点击、提取只用当前快照的 `ref`，输入另带最多 256 个 UTF-16 码元的普通 `text`，选择另带 `option` 引用。滚动只用非零整数 `dy`（绝对值 ≤ 2000），等待更新只用正整数 `ms`（≤ 10000）。观察和预览无其他参数。禁止脚本、通用网络请求、凭据、网站存储、密钥和敏感表单内容，逐次确认也不能放开。

### 可信事实与待接通部分

`verify(ctx, check)` 必须同步读取宿主对此次操作的当前核验结论，缺失即拒绝。不得在事务中等待 UI、网络或本人确认。后续后端负责核实原生入口、执行实例和原始 Agent 来历，客户端负责真实页面、现场能力、内容分类、本人原生确认和执行。只有宿主核验后才能传入下列事实。测试替身仅在测试目录。

- 申请与检查均需 `self:true`、`owner/session/agent/lineage`，包括原会话和完整来历的稳定标识。除独立控制外，后续调用必须匹配申请时的四项。控制须从宿主确认本人归属及精确的 `control:{taskId,reason}`，撤销不依赖仍在线的窗口。
- 激活、准备、领取、回填均需 `native:true`、`instance/device/browser/profile/page/site/document/snapshot` 和 `connected/foreground:true`。快照号是同一实例对该页跨文档严格递增的正整数，不复用。激活另需本人对指定任务完整范围和当前页的 `approval:{taskId,version,instance,site,document,snapshot}`，版本为当前值加一。
- 准备、领取、回填均需当前有效的 `grant:{taskId,version}` 和实际 `capabilities` 动作列表。准备与领取还需 `continuous:true`，表示自本次授权以来实例、前台和页面控制未中断。断线重连或重启无法证明连续性时必须交还。宿主还须及时传入中断事件，执行端在动作落地前检查同一页面和引用，限制重定向。
- `check` 提供阶段 `phase`、任务、当前版本、范围、来历摘要和本次待核对的步骤或回执。准备及领取要求核实精确步骤的 `permitted:true`（引用、用途限制、输入及输出安全），输入和选择另需 `ordinaryField:true`。风险 `risk` 仅 `low` 可连续发放。`sensitive` 或 `unknown` 需 `canConfirm:true` 才能等本人确认，否则进入 `takenOver`。客户端逐次确认须由宿主核对为 `confirmed === check.fingerprint`。该摘要绑定任务、动作 ID、版本、文档、快照及全部参数，**摘要本身不是批准**，不可直接回显充当确认。
- 回填需宿主核实原动作 `reportedFingerprint` 与已发放摘要一致，并对本次结果、实际字节、内容范围及执行后的页面核实 `receiptAllowed:true`。普通动作仅收 `{outcome:'ok'}`，失败仅收 `{outcome:'failed'}`。观察、提取、预览成功另须 `result/bytes/sha256`，分别为 elements ≤ 32 KiB、text ≤ 64 KiB、preview ≤ 256 KiB，摘要为 64 位小写十六进制。此处只收元数据，不收内容或交付文件。对源取件及交付时的原会话复核由后续块接入。

### 状态与留存

任务从 `pending` 进入 `active`。中断状态为 `paused/takenOver/profileChanged/pageLost/background/disconnected`，只允许本人再次激活。终态为 `revoked/expired/ended`。动作从 `unissued` 进入 `cancelled` 或 `unknown`（发放事务已提交，网页效果未知），只有有效回执可从 `unknown` 进入 `reported`。断线后原实例仍可在原授权有效时补交，回填不会恢复任务。本人在回执前交还时，换版事务同时释放旧动作占用，保留其 `unknown` 状态。旧动作不能重领或回填，新快照可用新动作 ID 继续。停止不能撤回已发生的网页效果。

同 ID 异参或异回执返回 `CONFLICT`，越权或非法输入返回 `DENIED`，核验器或存储异常返回 `UNAVAILABLE`。丢失响应时查状态，不补发或推断成功。私库保存范围、绑定和进度、动作及回执摘要、结果码，不持久化输入、页面正文、截图或批准凭证。到期即禁止发放和回填，过期满 24 小时后下次操作级联删除（逻辑清理，无后台清扫）。

仓根运行 `node --test test/plugins/browser/browser-tasks.test.mjs`，使用真实临时 SQLite 和独立进程。测试不调用真实网站或宿主。

## 表格导出

客户端只交已获准的结构化 JSON。提供方核验任务、实例和来源后，按任务、表和同一快照隔离页集合，再调用本函数。
它不读取网页、文件、账号或会话，不写盘、不记日志。后续由提供方接入协议操作和会话取件，在交付前重新确认任务仍有效。

### 调用

```js
import { buildTableWorkbook } from './lib/table-workbook.mjs';

const result = await buildTableWorkbook([{
  tableId: 'sample_01', page: 1, pageCount: 1, truncated: false,
  headers: ['编号', '说明', '说明', '数量', '可用'],
  rows: [['0001234567890123456789', '中文🌐\n第二行', null, 12.5, true]],
}], { signal: new AbortController().signal });
```

- 每页只含示例六个字段。`tableId` 是 1–64 位 ASCII 字母、数字、下划线或连字符构成的不透明标识。页号和总页数为正整数，必须已知总页数。任何行、列、文本或页被裁剪都要标 `truncated: true`。
- 表头为字符串数组，允许空标题、同名列。按位置传等宽行，空位用 `null`，空字符串也显示为空格位。空行须保留所有占位。网页文本一律用字符串，换行用 LF。写入库会删除或 XML 会归一化的字符（含 CR、孤立代理项、非字符、U+FFFD、部分控制字符）会被拒绝。
- 仅明确类型的数据传 JSON 布尔或数值。数值须为零或正规有限数，绝对值小于 10¹⁵，按 15 位有效数字舍入后不变。编号和高精度值在转成 JSON 数字前就要保留为字符串。字符串不会转成公式、链接或日期。
- 一次传一张表的所有页。允许乱序，按 1 到 `pageCount` 输出，页内保序。相同页码仅接收内容一致的重试，不按行去重。表标识、总页数、表头（含顺序）必须一致。跨调用重试和任务持久化由提供方处理。
- 成功返回 `{ buffer, tableId, pageCount, rowCount, columnCount }`，其中 `buffer` 是单工作表「表格」的 XLSX Buffer，行数不含表头。可选 `signal` 是提供方的 AbortSignal，汇集前、开始写入前和压缩完成后检查，已开始的压缩可能运行至结束。失败只抛固定错误码，不返回部分文件。

### 限制和失败

导出的 `limits` 约束单次调用。最多 128 页、含重试 256 次提交，去重后最多 10,000 数据行、64 列、50,000 数据格（含空位），单格 32,767 个 UTF-16 码元。
所有表头和数据格逐个 JSON 编码后的 UTF-8 字节之和最多 2 MiB，含重试。成品最多 1 MiB。上游应在接收和缓存页面时也执行限额。

| error.code | 含义 |
| --- | --- |
| INVALID_INPUT、INVALID_PAGE、INVALID_HEADER、INVALID_ROW、INVALID_CELL、INVALID_TEXT、INVALID_NUMBER | 输入形状、文本或类型不符合约定 |
| NO_DATA | 无页，或完整集合中没有数据行 |
| TRUNCATED、MISSING_PAGE | 上游截断或缺页 |
| SOURCE_CHANGED、COLUMNS_CHANGED、PAGE_CONFLICT | 表或页数变化、表头变化、同页内容冲突 |
| LIMIT、WORKBOOK_LIMIT | 输入或汇集超限、成品超限 |
| CANCELLED、WRITE_FAILED | 取消、写入异常 |

### 验证

仓根运行 `npm ci`、`node scripts/install-plugins.mjs browser`、`node --test test/plugins/browser/table-workbook.test.mjs`。
两页合成输入见 [sample.mjs](../../test/plugins/browser/sample.mjs)。测试用独立的 read-excel-file 回读，并解包检查工作表、样式和关系。
