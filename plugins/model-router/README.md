# 模型管理与路由

两件事合在一个插件里：

- **来源（Sources）**：管理空间里每台机器上的上游模型连接，支持 6 种协议；API Key 只存于持有机本地权限受限的文件（目录 `0700`、文件 `0600`），管理接口只写不回显，绝不写入跨机同步的策略与共享记录。6 种来源均可固定直连做评测，其中 3 种对话协议（Chat / Responses / Anthropic）可加入日常路由组。
- **逻辑模型组（Groups）**：把物理模型服务（别的插件提供的叶子）和来源收成几个逻辑模型组，Agent 只填组名（比如 `fast`、`smart`），本机的路由器按策略挑一个转过去，出故障就自动换下一个。

需要 Coda API Level 30 及以上（`coda.modelServices`）；更旧的宿主上插件启动时会给出明确的错误，不影响别的插件。不依赖任何中心服务，每台机器自己路由。

## 来源（Sources，`model-router/source@1`）

每条来源是**持有它的那台机器**上的一条记录（key 是来源的 `id`，单机唯一，字母、数字、`-`、`_`，至多 64 个字符；禁用的也保留，记录 ID 不漂移）。记录只含非密摘要：`name`、`protocol`、`baseUrlHost`（只有主机与端口）、`authMode`（`none` 或 `configured`）、`models`、`capabilities`、`enabled`、`keySet`（有没有 Key，不含 Key）、`configRevision`（每次保存加一；删除后同 id 重建接着已删的最高版本往上加，旧确认卡不会覆盖新来源），`status` 里有 `ready`（已启用，且免鉴权或已配 Key）与最近一次探测失败的 `lastError`。别的机器读得到这些摘要，读不到完整地址、Key、请求头与 `extraBody`。

### 6 种协议

| 协议 | 默认鉴权 | 路径后缀（直连与调用） | 能做什么 |
| --- | --- | --- | --- |
| `openai-completions`（OpenAI Chat） | `Authorization: Bearer <Key>` | `POST /chat/completions`、`GET /models` | 路由成员；有统一的型号列表 |
| `openai-responses`（OpenAI Responses） | Bearer | `POST /responses`、`GET /models` | 路由成员；有统一的型号列表 |
| `anthropic-messages`（Anthropic Messages） | `x-api-key: <Key>`，固定带 `anthropic-version: 2023-06-01` | `POST /messages`、`POST /messages/count_tokens`、`GET /models`（`baseUrl` 不含 `/v1` 时统一补 `/v1`，即 `/v1/messages`、`/v1/messages/count_tokens`、`/v1/models`；已以 `/v1` 结尾的不重复；连通测试、型号探测、直连与日常路由同一规则） | 路由成员；有统一的型号列表 |
| `google-gemini`（Google Gemini） | `x-goog-api-key: <Key>` | `POST /models/<型号>:generateContent`（及 `streamGenerateContent`）、`GET /models` | 只做直连；型号靠配置 |
| `decisions`（OpenRouter Decisions） | Bearer | `POST /decisions` | 只做直连 |
| `system-one`（vLLM-SR System One） | Bearer | `POST /systemone` | 只做直连 |

只有前三种对话协议会作为逻辑组的成员；Gemini、Decisions、System One 只在来源总览与直连里出现。调用路径与方法不在上表里的，来源一律回 `400` / `405`，不当作透传代理。

### 配置项

`{ id, name, protocol, baseUrl, authMode, authHeader?, models, headers, extraBody, capabilities, enabled }`，保存时统一规整校验：

- `baseUrl`：`http(s)`，不带用户名密码、查询串与片段；结尾的 `/` 会去掉。本地服务（vLLM、llama.cpp 等）填 `http://127.0.0.1:端口/v1`，`authMode` 选 `none` 即免鉴权。
- `authMode`：`default`（协议默认，见上表）、`bearer`、`header`（再给 `authHeader`，头名不许是传输头）、`none`（不带任何凭据）。
- `models`：静态型号名（至多 200 个）；为空时，已启用的标准协议来源由持有机去问上游的 `/models`。
- `headers`：普通请求头（至多 32 项）；不许放凭据头（`authorization`、`x-api-key`、`x-goog-api-key`、`cookie` 等）与传输头，凭据只走 API Key。
- `extraBody`：纯 JSON 对象，作请求体的顶层默认值，调用方已写的字段优先。
- `capabilities`：`text`、`structured`、`vision`、`decision`（缺省取协议的默认能力）。

### API Key 与管理通道的安全边界

- API Key 只写不读，**不是加密存储**：它明文存于持有机状态目录里该来源自己的本地权限受限文件（目录 `0700`、文件 `0600`，同机其他用户读不到），不写入记录、策略与日志，不出这台机器，管理接口也绝不回显：页面只看到 `keySet`。别的机器日常路由用到这条来源时，请求交给持有机，由它在本机拼上鉴权头。
- 管理入口是本机流式服务 `source-admin`（只给本机与已配对的客户端调用，别的后端与插件 `403`；响应一律 JSON、`no-store`，绝不回显 Key），页面经 `coda-view://service/source-admin/…?coda-machine=<持有机>` 直达，**不经 `coda.call`**：
  - `GET /sources` 列出持有机上的完整公共配置（含 `recordId`）；
  - `POST /sources` 新建或更新：body 是来源配置；新建表单加 `createOnly: true`，持有机上已有同 id（含只差大小写）就回 `400`、不覆盖原配置与 Key，编辑改带 `expectedRevision`（打开编辑表单时那条的 `configRevision`），持有机上该来源已被改动或删除就回 `409`、不写盘也不动 Key；再加 `apiKeyAction`——`keep`（默认，保留原 Key）、`set`（须同时给 `apiKey`）、`clear`（删除 Key 文件）；
  - `POST /sources/delete`：`{ id }`；
  - `POST /sources/models`：`{ id }`（已保存的）或 `{ source, apiKey? }`（临时配置，Key 只在这一次请求里用，不落盘），回 `{ ids }`；
  - `POST /sources/test`：同样两种入参，回 `{ ok, status, latencyMs, models?, error? }`。标准协议与 Gemini 发一次 `GET /models`；Decisions、System One 没有无副作用的探测接口，只校验配置与鉴权齐备（`checked: "config"`），不发推理请求。
- `models`、`receipt`、`recent-receipts` 三个只读操作（`read` 权限）在记录上：`models` 优先返回静态型号，没有静态型号时由持有机去问上游；错误信息里不含 Key、头与上游正文。

## 评测直连（流 `direct`）

`model-router/source@1` 的流 `direct`（`invoke` 权限）固定直连**这一条**来源，用来评测某个上游本身，不经日常路由的挑选：

```
/v1/records/model-router%2Fsource@1/<recordId>/streams/direct<路径后缀>
```

例如 Chat 是 `…/streams/direct/chat/completions`，Gemini 是 `…/streams/direct/models/<型号>:generateContent`，Decisions 是 `…/streams/direct/decisions`，System One 是 `…/streams/direct/systemone`。

- 方法、路径、请求头与请求体照协议原样发给上游：鉴权头由持有机按配置注入，调用方自带的凭据一律丢弃；来源的 `extraBody` 作顶层默认值；查询串转发（`key` 参数一律剥离）；不跟随重定向。上游的状态码、内容类型与响应流原样透传。
- **单次执行，不重试、不回退**，也不碰日常路由的冷却。来源不存在是 `404`，已停用是 `503`，路径或方法不合协议是 `400` / `405`。
- 查询参数 `?requestId=…`（1–128 个字母、数字或 `. _ : -`）指定回执编号，不转发给上游；不给就由持有机生成。结果落进可按编号查的**回执**：请求型号与上游实际回答的型号、状态码、耗时、脱敏的错误（不含 Key、头与正文），只在内存里，至多保留最近 200 条，重启即清。
- 查询参数 `?mode=route` 是别的机器的日常路由复用这条流（跨机来源的转发）：`mode` 与 `requestId` 都不转发，不校验 `requestId`，也不写评测回执。
- 回执用记录的操作查：`receipt`（`{ requestId }`，没有或不属于这条来源回 `null`）与 `recent-receipts`（`{ limit? }`，默认 20 条、至多 100，新的在前）。

## 三个本机逻辑模型服务

插件为每种接口提供一个 `scope: "local"` 的模型服务，名字在各台机器上相同（`models/l-…`），在模型服务的选择里就是「模型路由 · …」：

| 服务 | 接口 | 客户端请求的路径（在 Coda 的本机入口之后） |
| --- | --- | --- |
| 模型路由 · OpenAI Chat | `openai-completions` | `GET /models`、`POST /chat/completions` |
| 模型路由 · OpenAI Responses | `openai-responses` | `GET /models`、`POST /responses` |
| 模型路由 · Anthropic | `anthropic-messages` | `GET /v1/models`（也认 `/models`）、`POST /v1/messages` |

它们在本机一个只监听 `127.0.0.1` 的 HTTP 路由器上（端口随机，启动时经 `coda.modelServices.registerLocal` 登记，日志里打印各服务的 `models/l-…` 名）。路由器是**纯透传**：不转换协议，不记录请求与响应的正文，也不记录任何认证头。

## 策略与无中心同步（`model-router/policy@1`）

策略是一份快照：

```
{ version: { generation, editor },
  groups: { <组名>: { canonicalModel?, paidFallback,
    apis: { <接口>: { tiers: [{ name, cost: "free"|"paid", preferLocal?, members: [{ leafId, model, pool?, enabled }] }] } } } }
```

- 成员的 `leafId` 是物理叶子的 ID，**也可以是一条来源的记录 ID**（`status.sources[].recordId`）：见下文「路由与故障切换」。
- 组名只允许字母、数字、`.`、`_`、`-`（字母数字开头，至多 128 个字符）；`groups` 为空对象合法（删光组后防旧组复活）。整条记录须小于 Coda 的单记录上限，校验有组数、tier 数、成员数与字符串长度的上限。
- 版本全序：`generation` 大者胜，相同按 `editor` 字典序（大者胜）；完全相同是同一个版本。
- 每台装了本插件的机器持有**自己的一条**记录：`spec` 是本机已应用的完整快照（本机还没有策略时是 `{ version: null, groups: {} }`，这样的记录让管理页找得到这台节点、存下第一份策略；任何节点看到 `version` 为 `null` 的记录一律忽略，不当作更高的版本），`status` 是同步摘要（已应用的版本、本机名、最近刷新时间、冷却项个数，不含任何密钥与请求内容）。摘要只在策略变化时立即写，否则至多每 60 秒一次且只在摘要变了才写，冷却的频繁变化不会写记录。
- 启动先读状态目录里的 `policy.json`（损坏则忽略并记日志）使其生效，再监听全空间的策略记录。看到任何一条记录的版本**严格高于**本机已应用的、且结构合法，就立即生效、原子落盘，并把**同一个 version 原样**写进本机记录（不升 generation、不改 editor）。同版本、更低的版本和不合法的记录一律忽略。所以编辑者离线后，新上线的机器也能从任一存活节点拿到最新策略，也不会引起写入风暴。
- 操作 `save`（写权限组）：`{ groups, base? }`。给了 `base` 且不等于本机已应用的版本（`null` 表示本机还没有策略）回 `conflict`，调用方刷新后重试。新版本的 `generation` 是本机见过的最大 generation 加一，`editor` 是本机的稳定机器 ID（`coda/machine@1`，读不到则 `unavailable`）。
- 操作 `status`（safe，读权限组）：本机已应用的版本、各接口下的组名、当前的物理叶子表（不含叶子的地址；读取失败时保留上一次成功的表，按 1s、2s、4s…封顶 60s 退避自动重读直到成功）、空间里全部机器的来源摘要 `sources`（6 种协议，非密字段，含持有机、在线与就绪状态）、生效中的冷却项、最近 50 条路由记录（时间、组名、接口、命中的叶子与模型、tier 名与 cost、状态码、耗时、是否切换过）。只含非密信息，管理页读它。
- 操作 `models`（safe，读权限组）：输入 `{ leafId }`（也可以是一条来源的记录 ID：本机的来源由本机去问，别的机器的转给持有机），在被调用的节点上用本机的叶子表找到该叶子（找不到回 `not_found`），以占位凭据 GET 它的模型列表，只回 `{ ids }`：去重、排序、至多 2000 个型号名（超过 200 个字符的丢掉，填不进成员型号）。路径同转发规则：OpenAI 两种是 `叶子地址/models`，Anthropic 是 `叶子地址/v1/models`（叶子地址已以 `/v1` 结尾则不重复；`has_more` / `last_id` 翻页，至多 3 页）；超时 10 秒、响应体至多 4 MiB、不跟随重定向。叶子没有回答、非 2xx、响应不是 JSON 或没有 `data` 列表回 `upstream_failed`，消息里只有状态码或原因，不含上游的头与正文。管理页不能直接发 HTTP，拉型号靠它。
- 登记给 Coda 的 `revision` 随该接口下可见组名与各组已公布的窗口上限联动，细节见下文「`/models` 的口径」；成员、tier、冷却的变化本身不触发。

## 原生保存能力

`save-policy`（`.coda/capabilities/save-policy.bpmn`）让 Agent 经 `workflow_run` 保存策略，不用操作管理页：`inputs.groups` 是完整逻辑模型组的 JSON 对象文本（会替换当前 `groups`，不是增量补丁），`inputs.base` 可选，是加载策略时的 `version` JSON 文本（`null` 表示还没有策略，留空不检查冲突）。
流程步骤以本插件身份调用本机 `model-router/policy@1` 的 `node.save`，返回保存后的 `version`；`base` 的冲突检查与直接调 `save` 相同。同一次运行用运行 ID 作幂等键，重试不会重复保存。

## 来源的原生能力：`list-sources` 与 `save-source`

Agent 不用操作管理页，也能让用户在一张确认卡上核对并保存来源；两个能力都经 `workflow_run` 调用。

**`list-sources`**（只读，`.coda/capabilities/list-sources.bpmn`）：`inputs.holder` 可选，写机器名称（忽略大小写）或机器 ID，留空查全空间。返回 `holders`（候选持有机：`machine`、`name`、`local`、`offline`、`recordId`）、`sources`（各条来源的非密摘要，字段基于 `status` 里的 `sources`，其 `owner`、`location` 投影为 `holder`、`holderName`；`holderName` 取持有机显示名，回退 `location`）、`ok` 与一段中文摘要 `message`；查不到（如机器名不存在、同名歧义）是 `ok=false` 加原因，不是运行失败。绝不含 API Key、完整 `baseUrl`、`headers`、`extraBody`。

**`save-source`**（交互式，`.coda/capabilities/save-source.bpmn`）：

| 参数 | 说明 |
| --- | --- |
| `id`（必填） | 来源标识，1–64 位字母、数字、`-`、`_`，单机大小写不敏感唯一；更新就写已有的 id |
| `reason`（必填） | 一句话说明用途，显示在卡片顶部 |
| `holder` | 目标持有机的名称或机器 ID（先用 `list-sources` 确认），留空为本机 |
| `name`、`protocol`、`baseUrl` | 新建必填；更新留空保留原值 |
| `authMode`、`authHeader` | 新建 `authMode` 留空为 `default`；`authHeader` 仅 `header` 时必填；更新留空保留原值，把 `authMode` 改离 `header` 且未传 `authHeader` 时自动清掉旧头名 |
| `models` | JSON 字符串数组或逗号、换行分隔文本；新建留空为 `[]`，更新留空保留原值，传 `"[]"` 清空 |
| `capabilities` | JSON 字符串数组（`text`、`structured`、`vision`、`decision` 的子集）；新建留空取协议默认，更新留空一律保留原值（换协议也不改） |
| `headers`、`extraBody` | JSON 对象文本；新建留空为 `{}`，更新留空保留原值（`"{}"` 清空）；`headers` 不许放凭据头与传输头 |
| `enabled` | 留空（新建启用、更新保留）、`true`、`false`，其他值拒绝 |
| `clearApiKey` | 更新已有来源时清除现有 Key；新建传 `true` 直接拒绝 |
| `createOnly` | 只新建：目标机上已有同 id（含只差大小写）直接拒绝 |

流程分三步：

1. **核对（`check`）**：校验入参，经 `coda self source-get` 读目标持有机上的现状（本机直接读，别的机器经下面的 `source-ops` 流），与入参合并（没传的保留原值）后按同一套规则完整校验，再构造确认卡。任何不通过（入参不合规、id 只差大小写、`createOnly` 已存在、新建带 `clearApiKey`、目标机离线或还是旧版、内容超出卡片能展示的长度）都是 `result=invalid`、`effects=none`，**不弹卡**，运行正常结束。超长内容的原因里会写明「请在管理页配置」。
2. **确认卡**：标题是「新建/更新来源：显示名（持有机名）」，顶部是 `reason`；`summary` 写明持有机（本机或远端与机器 ID）、新建或更新（当前版本与有没有 Key）、协议、鉴权、能力、启用状态，更新里有变化的写成 `旧 → 新`，清 Key 时醒目标出；有额外请求头或请求体时用 `code` 字段完整展示；用户可以微调名称、`baseUrl`、静态型号；需要 Key 的来源（`authMode` 不是 `none` 且不是清 Key）多一个密文输入框。新建且启用时 Key 必填，更新或停用时可留空：更新留空是保留现有 Key。点「拒绝」可以附理由。卡片字段由流程动态生成，所以**只有用户本人能答**，任何一层 Agent 都不能代答。
3. **写入（`apply`）**：把卡片上微调的名称、地址、型号回填并重新校验，经 `coda self source-save` 写入持有机；`apiKeyAction` 是 `clear`（`clearApiKey`）、`set`（卡片里填了 Key）或 `keep`。写入绑定了核对时看到的持有机机器 ID 与版本（更新带 `expectedRevision`，新建带 `createOnly`），核对之后别人改过或抢先创建会失败而不是覆盖。

终态都带 `result`、`effects` 与 `message`：

| `result` | `effects` | 含义 |
| --- | --- | --- |
| `saved` | `applied` | 已写入；`created` 是新建还是更新，`source` 是保存后的非密摘要（`ready`、`keySet`、`configRevision` 等） |
| `failed` | `none` | 确定没写（版本冲突、被抢先创建、配置不合规、目标机拒绝），`reason`、`message` 写明原因 |
| `unknown` | `unknown` | 超时、断连等，可能已写入：`message` 带可直接执行的指引：先用 `list-sources`（`holder` 为目标持有机）核对目标机状态；若刚落盘但发布滞后（`list-sources` 只看已发布的记录摘要），请到持有机管理页核对实际配置，不要盲目重试 |
| `invalid` | `none` | 核对没通过，未弹卡 |
| `declined` | `none` | 用户拒绝；带理由时 `note` 是理由 |

### 跨机写入与权限

别的机器上的来源经 `model-router/policy@1` 的流 `source-ops` 读写（`get` 读非密完整配置，`save` 写入配置与可选的 Key）：只收 model-router 插件自己的后端节点，且只开在 `key` 为 `node` 的策略记录上，请求体至多 256 KiB，响应 `no-store`、绝不回显 Key。它在**独立的 `manage-sources` 权限组**里，不属于 `read` 与 `write`：本插件按这个权限组声明使用，**更新插件后需要重新确认权限**。远端写入还要求**目标机的 model-router 也升到 0.4.0**，旧版目标机会被明确拒绝（提示先升级或在该机的管理页操作），不会静默失败。

### 安全边界

- API Key 只在用户卡片的密文字段里：Coda 把它写成只有本会话用的 `0600` 临时文件（`save-source-<运行ID>/apiKey`），流程只拿到路径，经 `source-save` 的 `apiKeyFile` 交给本机模块；模块读完即删（成败都删，连同空目录），路径、符号链接、文件类型、大小与权限不合法的一概不读不删。写入步骤在没走到 `source-save`（回填校验失败、`coda` 调用失败或超时）时兜底销毁合法的临时文件。
- Key 本身从不出现在命令行、对话、SQLite、发件箱、流程输出、日志与错误文本里（命令行上只有临时文件的路径）；流程所有终态的输出里既没有密文也没有文件路径。跨机时 Key 只在这一次 `source-ops` 请求里到持有机，不落盘在发起机。
- 切勿在对话里索要或粘贴 API Key；用户在卡片上填。

## 同型号映射（`model-router/models@1`）

与 `magpie/models@1` 同形，让 Token 消耗榜等把走本机模型路由的请求归并成一行：协议的 spec 是 `{ version: 1 }`，模块启动后在本机发布一条记录（key `local`），一个只读的安全查询 `names`（权限组 `read`，输入 `{}`），返回

```
{ names: { "<组名>": "<底层型号名>" }, services: ["coda://<接口>/<UUID>", …] }
```

- `names`：本机已应用的策略里所有声明了非空 `canonicalModel` 的组，组名 → `canonicalModel`（不论组配在哪些接口下）；没有策略、没有声明时是 `{}`。策略更新后下一次查询就是新的。
- `services`：本机已登记的三个逻辑模型服务的资源引用（`registerLocal` 返回的 `service`），尚未登记的不列；映射只对走这些服务的请求有效。
- 只读、无副作用，不含叶子的地址、密钥与请求内容。

## 管理页

插件页里的「模型管理与路由」页面（目录聚合视图，手机竖屏单列、Mac 宽屏分栏，随 coda-dark / coda-light）。页面顶部是两个平级页签：**路由组**（默认）与**来源**，各带数量角标。页面只靠一个不带 machine 的 `watch` 读空间里各节点的策略记录，第一次读齐才画；`status`、`models`、`save` 都调**锚点**那个节点的记录。外来文字（机器名、来源名、型号、错误）一律只经文本节点渲染，页面不拼 `innerHTML`。

### 路由组页签

- **顶部**：当前空间最高的策略版本（第几版，编辑者的机器名）和各节点的同步状态：已应用的版本（还没有策略的写「还没有策略」）、是否「落后」、最近刷新时间、冷却项个数。
- **锚点**：在有记录的节点里选一台：先本机，再已应用版本最高的，再最近刷新的。调用失败（离线、超时）就自动换下一个候选并在页面上提示，仍可查看和编辑；那个节点又写了记录（说明活着）会被重新当作候选，全部连不上时有「重试连接」。保存只在确认什么也没写（`effects: none`）时才换节点重试；候选全都确认没写、或一个也连不上而根本没发出去时，写「保存失败」，草稿留着、可以直接重试。超时这类结果不明的不重发：草稿留着，「保存策略」与「放弃修改」锁住，提示「保存结果未知」并给出只读的「核对保存结果」，同时把那个节点标为连不上，之后的读和拉型号都换到下一个可达的节点。核对只查**原来那个节点**此刻的 `status`，只认这次读到的确切版本及它的快照，不调 `save`，「刷新」也不顶替它；别的节点上哪怕有一份这次提交的旧快照也不拿来结案：节点仍是保存前的版本 → 这次没生效，解锁可再存；这一版的快照还没同步到本页 → 稍后再核对；这一版比 `base` 新、由原节点编辑且内容与提交的一致 → 已保存，`base` 换成它；否则（别的编辑者、内容不同或已被更新的版本取代）→ 确认不了，不推进 `base`、不清草稿、保存仍锁着，可以再核对，或点「放弃修改并重新加载」（重新加载成功才了结这次保存）。核对失败（节点不回应）写明原因，可以再核对。保存或核对进行中又改了草稿的，确认保存后只清掉已提交的那一版，新的修改仍标为未保存。
- **逻辑组编辑**：增、删、改组（组名、`canonicalModel`、`paidFallback`）；Chat、Responses、Anthropic 三个协议下各自提供、增删和上下移 tier（名称、免费/付费、本机优先）；成员的下拉同时列出**同协议的来源**（值是记录 ID，标注持有机，并标出已停用、未就绪、离线）和**同协议的物理叶子**（来源在前），绝不列 Gemini、Decisions、System One；再填型号、可设 `pool`、启用或停用、上下移、删除。选中的来源按名字显示，路由记录里的来源 ID 也显示成名字。编辑发生在本地草稿里，改到一半锚点换了草稿也不丢。
- **保存与冲突**：保存前用 `lib/policy.mjs` 的同一套校验（含记录大小上限）在页面里检查，不通过就不发请求，原样写出原因；通过后以**加载时的版本**作 `base` 调锚点的 `save`。节点回 `conflict`（策略已被别处更新）时页面提示「策略已被别处更新」，保留草稿，由你点提示旁的「放弃修改并重新加载」换成锚点最新的一版，从不静默覆盖；节点自己的校验错误和半成功（已在内存生效但没写下）的说明也原样展示。
- **底栏**：左「放弃修改」、右「保存策略」，没改动时都不可用。「放弃修改」把草稿恢复到最近一次加载或保存成功的那一版（不发请求、`base` 不变）；保存在途、结果待核对时它和「重新加载」都锁着，重复点「保存策略」只发一次。没有未保存的修改时，组标题旁有「重新加载」换成锚点已应用的最新一版。重新加载（含「放弃修改并重新加载」）先读这次的 `status` 并找到这一版的快照（版本为空是确实还没有策略，有版本却没同步到本页算缺快照），再确认期间没有别的重新加载、没开始保存或核对、草稿也没再改过，才一并换掉草稿、`base` 与待核对的保存；读不到、缺快照或期间有新修改时写「没有重新加载」与原因，草稿与核对入口都留着，可以重试。页面里的按钮一律 `type="button"`、没有 `<form>`，文本框里回车不触发任何动作。
- **拉取型号**：每个叶子、每个成员行都有「拉取型号」，调锚点的 `models`；结果各叶子或来源缓存一份，成员行里点型号即填，输入框里的文字用来筛选，也可以手填。来源已配静态型号的，成员行里直接列出可点选。
- **诊断（只读）**：锚点生效中的冷却项（范围、key、剩余时间、原因）和最近的路由记录（时间、组名、协议、命中的叶子或来源与型号、费用层与 tier、状态码、耗时、是否切换）。新版节点的记录还带短关联号（`#` 加 12 位十六进制，与响应头 `x-coda-router-request` 相同），并用简短文案提示「流中途中断」「触达尝试预算」「跳过 N 个候选」「尝试 N 次」；有切换、跳过、失败或流中断的记录带一个默认折叠的「逐候选轨迹」，逐步列出叶子（来源按名字）、型号、动作与原因（离线跳过、冷却跳过及其范围与类别、预算未尝试、失败的结果枚举与状态码、已转发）与耗时，展开状态重绘后保持。旧版节点的记录没有这些字段，仍按原样一行显示；`499` 的记录显示为「客户端取消」。这是**锚点那台机器**的本地信息，别的机器各有各的；点「刷新」重读。

### 来源页签

- **全空间来源总览**：读锚点 `status.sources`，按持有机分组列出全部 6 种协议的来源：名称、协议、`id`、主机、型号数、配置版本，在线或持有机离线、已启用或已停用、就绪或未就绪，已配 Key、未配 Key 或免鉴权，以及最近一次探测失败的 `lastError`。
- **目标持有机**：从已知节点里选（默认本机），页面读取并显示它上面的来源配置；新建来源写进它，编辑与单条动作发往该来源自己的持有机。所有管理请求都是 `coda-view://service/source-admin/…?coda-machine=<持有机>`（客户端据此路由到对应成员，并把这个参数剥掉）。
- **新建与编辑**：表单显示写入的目标持有机，填 `id`（编辑时只读）、`name`、`protocol`（切换时显示默认鉴权与路径后缀）、`baseUrl`、`authMode`（选 `header` 时出现 `authHeader`）、`models`（逗号或换行分隔）、`capabilities`、可选的 `headers` 与 `extraBody`（JSON 对象，页面先检查格式）与 `enabled`。API Key 是 `type="password"` 的输入框：不回显、不放进查询串或页面状态，也不经 `coda.call`；编辑时只显示「已配置 / 未配置」，留空保存保留原 Key（`keep`），填新值保存替换（`set`），勾「清除已配置的 Key」保存删除（`clear`）；新建发 `createOnly: true`，复用已有 id 会被拒绝而不是覆盖。表单正文末尾是「测试当前配置」「拉取并回填型号」，底栏左「取消」、右「新建来源」（编辑时为「保存」）。
- **保存的在途与结果**：点保存的那一刻就清空密码框（Key 原文只在这一次请求体里，不进提示、状态与日志）；保存在途时表单冻结，切目标持有机、「新建 Source」、编辑别的来源、取消、删除正在保存的这一条与重复点击都不收，整页重绘也不动它，成功才收起表单并重读持有机的列表与锚点的 `status`。持有机明确拒绝（4xx，如校验失败、`createOnly` 撞 id、过期表单的 409）就地写「保存失败」并保留非敏感草稿；提交过新 Key 的同时说明 Key 已清除、请重新填写，重填之前不许留空保存（不会静默变成保留原 Key）。结果不明（连不上、超时、5xx）锁住保存与切换（「取消」仍可用来放弃这张表单），给出只读的「核对保存结果」：只读原持有机上的这条来源，公开配置与 Key 分开说。只改公开配置（留空 Key）的：内容（按持有机的规整规则）一致且编辑时配置版本比打开时新才算已保存并收起；编辑时版本没变、新建时没有这条 → 没保存，解锁再存；被别处改过、删了或同 id 另有内容 → 没法确认，草稿留着，再存会被持有机按 `expectedRevision` 或 `createOnly` 拒绝。设置或清除了 Key 的：「已配置 / 未配置」只说明有没有 Key，新版本加相同的公开字段证明不了换上的是这次的 Key，版本没变也证明不了 Key 没动（持有机先写 Key 再写配置），所以只列出配置版本、公开字段是否一致与有没有 Key 这些看得到的事实，这次保存保持未决、保存仍锁着；出口是再核对、在这条来源的卡片上「测试连接」（用持有机现存的 Key），或「取消」后重新打开编辑、重新填写 Key 再保存（新建时持有机上根本没有这条的，直接解锁并要求重填 Key）。页面不留 Key 原文，也不自动重写。核对失败可以再核对。
- **保存与删除互斥**：按「持有机 + id」认，别的机器上同 id 的来源不受影响。正在保存（含结果待核对）的那条不能删；正在删除（含结果待核对）的那条，已打开的编辑表单冻结、不能保存（删除的回包不会清掉删除开始之后才写的草稿），也不能再打开编辑；删除一开始，此前对这条发出的编辑读取就作废，哪怕删除先完成、标记已清，读回来也不挂回表单（别机同名来源、删除之后新发的读取不受影响），在同一台上用同一 id 新建也会被拦下，直到删除结案。
- **删除**：「删除」后在卡片里二次确认，左「取消」、右「删除这条来源」。删除在途时确认与「删除中…」留在原处，取消、删除与这条的「编辑」都锁着；持有机明确拒绝写「没有删除」与原因；结果不明的删除按原持有机与来源列在总览上方的「待核对的删除」里（只在这一处，不依赖总览目录里还有没有这条：目录记录消失不算删除成功），「核对删除结果」读原持有机实际的配置列表：这条还在 → 没生效、可再删；已没有 → 记为已删除并重读。删的正是正在编辑的那条时才收起表单、清空密码框。
- **单条动作**：「测试连接」与「拉取型号」就地显示结果（成功或失败、耗时、型号）；表单里的「测试当前配置」与「拉取并回填型号」针对当前草稿：填了临时 Key（或免鉴权）就带草稿发临时探测，Key 只在这一次请求里用；编辑已配 Key 的来源且没填 Key 时，只有协议、地址、鉴权方式、鉴权头与 headers 都没改才用已保存的配置与 Key，改过就提示先保存或填临时 Key，不会测到旧地址；拉到的型号回填到型号列表；「评测直连信息」给出记录 ID 与按协议生成的直连路径，各有一键复制（没有剪贴板权限的环境提示手动复制）。

全新空间里各节点的记录是 `version` 为 `null` 的空策略，照样是锚点候选：页面以空草稿加 `base: null` 保存第一份策略。页面和记录里没有任何密钥，叶子与来源的完整地址也不会出现在总览上。

## 路由与故障切换

请求体里的 `model` 是组名；不是该接口下已配置的组是 `404`（由路由器本地直接返回，未知路径同理，不进入叶子尝试）。路由只走「逻辑组 → 成员」一跳。成员的 `leafId` 先按物理叶子的 `id` 与接口（`kind`）严格匹配，不是叶子就看它是不是一条**来源**的记录 ID（来源的 `protocol` 须与接口一致）；两者都不是的成员跳过。

**日常路由用来源**：来源与叶子一样进候选队列、一样受 tier、`preferLocal`、冷却与 `pool` 约束。持有机是本机的来源，路由器在本机直接调用（不经环回 HTTP、不写评测回执），Key 由本机拼进鉴权头；持有机是别的机器的来源，路由器经那台机器上这条来源的 `direct` 流转发（带 `?mode=route`，所以持有机不写评测回执），Key 始终留在持有机；冷却由发起路由的这台机器按响应状态自己记，持有机上的 `direct` 流不碰冷却。已停用、持有机离线（读 `coda/machine@1` 记录的 `status.offline`；宿主不为静默断电推送变化，所以除 watch 外每 30 秒重读一次机器记录）或未就绪的来源和离线的叶子一样被跳过。来源的 `extraBody` 作请求体顶层默认值，选定成员的 `model` 盖过请求体里的 `model`。

候选队列（按请求时冻结的策略快照）：

1. 按 tier 顺序；`cost: "paid"` 的 tier 只在组的 `paidFallback` 为 `true` 时进入。
2. 同一 tier 内，`preferLocal` 不为 `false` 时本机的叶子优先，其余保持写明的顺序。
3. 按 (叶子, 模型) 去重；跳过 `enabled: false` 的成员、宿主标为离线的叶子、处于冷却的叶子或额度池。

每次尝试把请求体的 `model` 换成成员的 `model`，转到 `叶子地址 + 剩余路径`（叶子地址已含叶子自己的路径，如 `/openai/v1/chat/completions?x=1` → `<叶子>/chat/completions?x=1`，`/anthropic/v1/messages` → `<叶子>/v1/messages`；Anthropic 叶子地址已以 `/v1` 结尾时不重复拼，如 `<叶子>/v1` → `<叶子>/v1/messages`），带占位凭据（OpenAI 系 `Authorization: Bearer coda`，Anthropic `x-api-key: coda`；客户端自己的凭据不转发，`anthropic-version`、`anthropic-beta` 等原样带）。

响应头提交**之前**按状态分类（冷却的「范围」决定它挡住谁：**叶子**是这个叶子（Source）整体，**额度池**是成员的 `pool`，没写则 `叶子:型号`，**叶子+型号**只挡这一个叶子上的这个型号）：

| 情形 | 冷却 | 处理 |
| --- | --- | --- |
| 连接失败、连接超时（10 秒）、等响应头超时（10 分钟）、无法解析的叶子地址 | 叶子 15 秒（地址无法解析不冷却） | 换下一个 |
| `502`、`503`、`504` | 叶子 15 秒 | 换下一个（同一叶子上别的型号也跳过） |
| `404`（含 Coda 资源入口的「找不到资源」「这台没有资源」与上游供应商的 `model_not_found`）、`500` 及别的 5xx | 叶子+型号 15 秒 | 换下一个（同一叶子上别的型号不受影响；付费备选仍须开启 `paidFallback`） |
| `429`，响应体不是配额耗尽 | 额度池，按 `Retry-After`（秒或 HTTP 日期，缺省 60 秒，钳在 5–300 秒） | 换下一个；经别的机器 `direct` 流转发的来源，宿主响应头白名单不透传 `Retry-After`，一律按默认 60 秒 |
| `429`，响应体是长期配额耗尽（`error.code`、`code`、`error.type` 为 `insufficient_quota`、`quota_exceeded`、`billing_hard_limit_reached`、`account_deactivated`，或错误消息含 `out of its allowance`、`credits exhausted`、`额度已用尽`、`余额不足` 等；通用的 `usage limit reached`、`quota exceeded` 在没有 `rate_limit_exceeded` 等限流码、也不含 `per minute`、`rpm` 等短窗速率信号时才算；JSON 体只看错误消息字段，压缩的响应体按 `Content-Encoding` 解开后判定，回放仍是原始字节） | 额度池，缺省 15 分钟，按 `Retry-After` 钳在 5 分钟–6 小时，原因标注 `(quota)` | 换下一个；同池别的型号跳过，不同池照用。判定要读完响应体（至多 256 KiB、10 秒），读体期间先按普通 `429` 冷却 |
| `401`、`403` | 额度池（物理叶子与 Source 相同；聚合多型号且分池或未设池时，单个型号的鉴权失败不连坐同一 Source 的别的型号）；5 分钟 | 换下一个 |
| `400`、`413`、`422` 及别的 4xx（`401`、`403`、`404`、`429` 除外） | 无 | 不重试、不进付费兜底，原样把上游的状态、头、体返回客户端 |
| `2xx` | 无 | 透传状态、头与流；加诊断头 `x-coda-router-leaf`、`x-coda-router-model`、`x-coda-router-tier`（非 ASCII 的用 `encodeURIComponent`）与下面的 `x-coda-router-request` |

配额冷却长，所以**策略更新**（本机保存或别处同步来的新版本）会清掉全部冷却：充值或改策略后无需重启就能恢复被长冷却的池；首次加载不清，清冷却之前就开始的请求不会把冷却写回来。已经开始往客户端写之后上游流中断（上游出错或没传完就关闭，而客户端还在）会给该叶子记一次 15 秒的短冷却，下次请求避开它；客户端主动断开不冷却。冷却只在内存里，重启清零。

**全部失败**时回哪个响应（失败响应体读进内存，超过 256 KiB 的不留）：可重试的 HTTP 失败（`5xx`、普通 `429`）里最后一条带体的 > `503`（出现过无响应的失败——连不上、超时、响应体没留下，或有候选因非配额冷却被跳过、因预算被截断，说明只是暂时不可用）> 鉴权、`404` 等非配额失败里最后一条 > 长期配额耗尽的最后一条（透传它的 `429`）。尾部的配额耗尽不会盖掉前面的临时故障；全员确属配额耗尽才回 `429`，之后全在冷却则 `503`。回给客户端的失败响应同样带三个诊断头。

保护：单个请求至多尝试 24 个候选，超过 15 分钟不再发起新尝试，请求体上限 32 MiB（超出 `413`）。一旦开始往客户端写，**绝不**重试，也不拼接别的模型的输出：流中途出错直接断开客户端连接；客户端断开则立即销毁上游请求。

### 请求关联号与逐候选轨迹

每次推理请求（`POST` 到推理端点）生成一个 12 位小写十六进制的关联号，**所有**响应都带 `x-coda-router-request`：转发的响应、全部失败时回放的上游失败响应、路由器本地的 `400`、`404`、`413`、`503`。它只回给客户端，不转给上游（客户端自己带的同名请求头会被丢掉）；未知路径、方法不对这类没进入推理的本地错误没有关联号。进入推理端点后被本地拒绝的请求（`413`、坏 JSON 与非对象的 `400`、未知组的 `404`、`previous_response_id` 的 `400`）也留一条没有候选的记录（`attempts: 0`、`steps: []`、`group` 只在组名通过校验后才填，否则为空串，请求里未验证的 `model` 原文不会进记录），所以响应头里的关联号总查得到。

每次推理请求在 `status` 的 `recent`（内存环形缓冲，至多 50 条）里留一条记录，除原有字段外新增 `requestId`、`attempts`（实际尝试次数）、`skipped`（跳过的候选数）、`budgetExhausted`（是否有候选因预算没试）、`streamBroken`（已提交的流是否因上游中断）和脱敏的逐候选轨迹 `steps`（至多 64 条；普通跳过项至多占 `64 − 24` 条，其余只计入 `skipped`，尝试项一条不丢；条数已满时，第一条预算截断项会挤掉最后一条普通跳过项，保证截断原因与对象不丢）。新字段都是可选的：旧节点的记录没有，新节点的 `status` 对旧页面也兼容。`steps` 里先是候选队列构造时就被跳过的，再是按顺序的尝试与中途才遇到的冷却、预算截断：

| `action` | 字段 |
| --- | --- |
| `skipped` | `reason`：`offline`（离线、停用或未就绪）、`cooldown`（附 `cooldownScope`：`leaf` 或 `pool`，叶子+型号的冷却也归 `pool`；`cooldownKind`：`quota`、`transient`、`other`）、`budget_attempts`、`budget_timeout`（没试的候选，冷却挡住的不算预算截断） |
| `forwarded` | `status`、`ms`（到拿到响应头的耗时） |
| `failed` | `outcome`：`http_error`、`quota_exhausted`、`transport_error`、`connect_timeout`、`headers_timeout`、`aborted`（客户端中途取消）、`invalid_url`；有响应时附 `status`；写了冷却时附 `cooldownScope`、`cooldownKind`；`ms` |

每条都带 `leafId`、`model`、`tier`、`cost`。客户端在尝试途中取消的请求记一条 `status: 499`、`leafId: null` 的完成态记录，已走过的候选与进行中的那次（`aborted`）都在 `steps` 里。已提交的流后来中断的，记录上 `streamBroken: true` 且 `ms` 更新为最终耗时。

**隐私边界**：记录、状态输出与磁盘日志里只有叶子 ID、型号、tier 名、状态码、耗时与上面的固定枚举；没有请求体、响应体、提示词与输出文本、认证头、API Key、带查询串的地址，也没有上游的原始错误文案。

### 落盘日志 `route-trace.jsonl`

重启会清零内存里的记录，所以每条完成态的脱敏记录还会追加成一行 JSON，写到插件状态目录的 `route-trace.jsonl`（与 `recent` 的记录同形）：全失败、`503`、客户端取消的请求在结束时立即写；转发的流在下游关闭时写一次（带最终的 `ms` 与 `streamBroken`）。单文件超过 2 MiB 就轮转成 `route-trace.1.jsonl`（覆盖旧的），所以磁盘上至多两份、合计不超过 4 MiB；写入走串行队列，队列上限 200 条，写不过来时丢最旧的未写项。磁盘出错只记一次日志告警，绝不影响转发；单条序列化后超过单文件上限的记录告警一次后直接丢弃，不轮转也不写出超限文件；插件停止时先等被取消的在途请求记下 `499`，再等队列排空。连接类失败的冷却原因与运行日志只写固定文案（`连接失败`、`连接超时`、`等响应头超时`），不带异常原文。

## `/models` 的口径

`GET …/models` 返回策略里该接口下**全部**组名（叶子离线也保留），一份同时合 OpenAI 与 Anthropic 的列表。已知的窗口上限随组透出（`context_length`、`max_output_tokens`，未知的省略）：

```json
{ "object": "list", "has_more": false, "first_id": "fast", "last_id": "smart",
  "data": [{ "id": "fast", "object": "model", "type": "model", "display_name": "fast", "created": 1796000000, "created_at": "2026-12-01T00:00:00.000Z", "owned_by": "model-router", "context_length": 200000, "max_output_tokens": 32000 }] }
```

仓库里 claude、codex、opencode 插件列模型时都读 `data[].id`（Anthropic 的另看 `has_more`/`last_id` 翻页，这里恒为 `false`），opencode 等下游还会读 `context_length` / `max_output_tokens` 来定模型窗口。请求会带 `?limit=1000` 之类的查询串，路由器忽略查询串。claude 插件把模型服务地址直接接 `/models`，所以 Anthropic 服务的 `/anthropic/models` 与 `/anthropic/v1/models` 都认。

**上限怎么来**：路由器在后台向「当前策略引用的在线叶子」拉它们的 `/models`（占位凭据，不阻塞启动与 `/models`，并发至多 4；启动、叶子表变化、策略变化时触发，之后每 5 分钟刷新，失败按 15 秒起步的指数退避重试，封顶 5 分钟），按 `leaf.id` 缓存。`context_length` 依次取叶子条目的 `context_length`、`context_window`、`max_model_len`、`max_input_tokens`，`max_output_tokens` 依次取 `max_output_tokens`、`max_completion_tokens`、`max_tokens`、`max_output_length`，取第一个正的安全整数；不读 `meta.n_ctx_train`（训练窗口不是实际服务窗口）。

**组的口径**：该接口下可进入的 tier（付费 tier 只在 `paidFallback` 时计入）里、未停用、接口匹配的成员（忽略运行时冷却）为候选。`context_length` 与 `max_output_tokens` 各自独立判断：候选里只要有在线成员还没有该字段的值（首次拉取在途、失败或上游没返回该字段），就省略该字段，避免小窗口成员未知时被别的成员提前公布偏大的值；所有在线成员都有值（或当前没有在线成员）时，取全部候选已知值（含暂时离线但同身份已有缓存的成员）的最小，都未知也省略。叶子暂时离线时保留同一身份（接口、地址、`stamp`）的缓存，期间不发请求；叶子移除或身份变化则清掉缓存，拉取失败保留旧值；Anthropic 列表分页没翻完（到 3 页上限仍 `has_more`，或 `has_more` 却没有合法 `last_id`）时，刷新以旧缓存为底本合并，不删除这次没翻到的型号，翻完整的列表才整体替换。

**revision**：登记给 Coda 的 `revision` 随可见组名与各组上限联动：组名集合、上限出现、变化或消失都会更新；没有任何上限时与只按组名计算的旧值相同。

## 已知限制

- 不支持有状态的 `previous_response_id`（`openai-responses` 请求带它直接 `400`）：响应存在某一台叶子上，跨节点路由不了，请带完整上下文。
- 不跨协议转换：OpenAI Chat、Responses、Anthropic 各自的组只路由到同一接口的叶子。
- 叶子不可达时的切换只发生在响应头之前；响应已经开始后出错，只记一次短冷却，由客户端自己重试。
- 冷却与 `status` 里最近的路由记录只在内存里，重启清零；要复盘重启之前的请求看状态目录的 `route-trace.jsonl`（只留最近约 4 MiB，且只有脱敏的轨迹，没有请求与响应正文）。
- 轨迹的 `steps` 至多 64 条，候选极多时跳过项只计入 `skipped` 而不逐条记。
