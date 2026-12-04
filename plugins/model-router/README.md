# 模型路由

把空间里零散的物理模型服务（别的插件提供的、各台机器上的）收成几个**逻辑模型组**：Agent 只填组名（比如 `fast`、`smart`），本机的路由器按策略挑一个物理服务（叶子）转过去，叶子出故障就自动换下一个。

需要 Coda API Level 30 及以上（`coda.modelServices`）；更旧的宿主上插件启动时会给出明确的错误，不影响别的插件。不依赖任何中心服务，每台机器自己路由。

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

- 组名只允许字母、数字、`.`、`_`、`-`（字母数字开头，至多 128 个字符）；`groups` 为空对象合法（删光组后防旧组复活）。整条记录须小于 Coda 的单记录上限，校验有组数、tier 数、成员数与字符串长度的上限。
- 版本全序：`generation` 大者胜，相同按 `editor` 字典序（大者胜）；完全相同是同一个版本。
- 每台装了本插件的机器持有**自己的一条**记录：`spec` 是本机已应用的完整快照（本机还没有策略时是 `{ version: null, groups: {} }`，这样的记录让管理页找得到这台节点、存下第一份策略；任何节点看到 `version` 为 `null` 的记录一律忽略，不当作更高的版本），`status` 是同步摘要（已应用的版本、本机名、最近刷新时间、冷却项个数，不含任何密钥与请求内容）。摘要只在策略变化时立即写，否则至多每 60 秒一次且只在摘要变了才写，冷却的频繁变化不会写记录。
- 启动先读状态目录里的 `policy.json`（损坏则忽略并记日志）使其生效，再监听全空间的策略记录。看到任何一条记录的版本**严格高于**本机已应用的、且结构合法，就立即生效、原子落盘，并把**同一个 version 原样**写进本机记录（不升 generation、不改 editor）。同版本、更低的版本和不合法的记录一律忽略。所以编辑者离线后，新上线的机器也能从任一存活节点拿到最新策略，也不会引起写入风暴。
- 操作 `save`（写权限组）：`{ groups, base? }`。给了 `base` 且不等于本机已应用的版本（`null` 表示本机还没有策略）回 `conflict`，调用方刷新后重试。新版本的 `generation` 是本机见过的最大 generation 加一，`editor` 是本机的稳定机器 ID（`coda/machine@1`，读不到则 `unavailable`）。
- 操作 `status`（safe，读权限组）：本机已应用的版本、各接口下的组名、当前的物理叶子表（不含叶子的地址；读取失败时保留上一次成功的表，按 1s、2s、4s…封顶 60s 退避自动重读直到成功）、生效中的冷却项、最近 50 条路由记录（时间、组名、接口、命中的叶子与模型、tier 名与 cost、状态码、耗时、是否切换过）。只含非密信息，管理页读它。
- 操作 `models`（safe，读权限组）：输入 `{ leafId }`，在被调用的节点上用本机的叶子表找到该叶子（找不到回 `not_found`），以占位凭据 GET 它的模型列表，只回 `{ ids }`：去重、排序、至多 2000 个型号名（超过 200 个字符的丢掉，填不进成员型号）。路径同转发规则：OpenAI 两种是 `叶子地址/models`，Anthropic 是 `叶子地址/v1/models`（叶子地址已以 `/v1` 结尾则不重复；`has_more` / `last_id` 翻页，至多 3 页）；超时 10 秒、响应体至多 4 MiB、不跟随重定向。叶子没有回答、非 2xx、响应不是 JSON 或没有 `data` 列表回 `upstream_failed`，消息里只有状态码或原因，不含上游的头与正文。管理页不能直接发 HTTP，拉型号靠它。
- 登记给 Coda 的 `revision` 随该接口下可见组名与各组已公布的窗口上限联动，细节见下文「`/models` 的口径」；成员、tier、冷却的变化本身不触发。

## 原生保存能力

`save-policy`（`.coda/capabilities/save-policy.bpmn`）让 Agent 经 `workflow_run` 保存策略，不用操作管理页：`inputs.groups` 是完整逻辑模型组的 JSON 对象文本（会替换当前 `groups`，不是增量补丁），`inputs.base` 可选，是加载策略时的 `version` JSON 文本（`null` 表示还没有策略，留空不检查冲突）。
流程步骤以本插件身份调用本机 `model-router/policy@1` 的 `node.save`，返回保存后的 `version`；`base` 的冲突检查与直接调 `save` 相同。同一次运行用运行 ID 作幂等键，重试不会重复保存。

## 同型号映射（`model-router/models@1`）

与 `magpie/models@1` 同形，让 Token 消耗榜等把走本机模型路由的请求归并成一行：协议的 spec 是 `{ version: 1 }`，模块启动后在本机发布一条记录（key `local`），一个只读的安全查询 `names`（权限组 `read`，输入 `{}`），返回

```
{ names: { "<组名>": "<底层型号名>" }, services: ["coda://<接口>/<UUID>", …] }
```

- `names`：本机已应用的策略里所有声明了非空 `canonicalModel` 的组，组名 → `canonicalModel`（不论组配在哪些接口下）；没有策略、没有声明时是 `{}`。策略更新后下一次查询就是新的。
- `services`：本机已登记的三个逻辑模型服务的资源引用（`registerLocal` 返回的 `service`），尚未登记的不列；映射只对走这些服务的请求有效。
- 只读、无副作用，不含叶子的地址、密钥与请求内容。

## 管理页

插件页里的「模型路由」页面（目录聚合视图，手机竖屏单列、Mac 宽屏分两栏，随 coda-dark / coda-light）。页面只靠一个不带 machine 的 `watch` 读空间里各节点的策略记录，第一次读齐才画；`status`、`models`、`save` 都调**锚点**那个节点的记录。

- **顶部**：当前空间最高的策略版本（第几版，编辑者的机器名）和各节点的同步状态：已应用的版本（还没有策略的写「还没有策略」）、是否「落后」、最近刷新时间、冷却项个数。
- **锚点**：在有记录的节点里选一台：先本机，再已应用版本最高的，再最近刷新的。调用失败（离线、超时）就自动换下一个候选并在页面上提示，仍可查看和编辑；那个节点又写了记录（说明活着）会被重新当作候选，全部连不上时有「重试连接」。保存只在确认什么也没写（`effects: none`）时才换节点重试；超时这类结果不明的不重发：草稿留着，提示「保存结果未知，请刷新确认」，同时把那个节点标为连不上，之后的读和拉型号都换到下一个可达的节点，你对照各节点的版本确认有没有保存成功。保存进行中又改了草稿的，成功后只清掉已提交的那一版，新的修改仍标为未保存。
- **逻辑组编辑**：增、删、改组（组名、`canonicalModel`、`paidFallback`）；Chat、Responses、Anthropic 三个协议下各自提供、增删和上下移 tier（名称、免费/付费、本机优先）；成员从叶子表里选（只列 `kind` 与该协议一致的叶子）、填型号、可设 `pool`、启用或停用、上下移、删除。编辑发生在本地草稿里，改到一半锚点换了草稿也不丢。
- **保存与冲突**：保存前用 `lib/policy.mjs` 的同一套校验（含记录大小上限）在页面里检查，不通过就不发请求，原样写出原因；通过后以**加载时的版本**作 `base` 调锚点的 `save`。节点回 `conflict`（策略已被别处更新）时页面提示「策略已被别处更新」，保留草稿，由你点「放弃修改并重新加载」换成锚点最新的一版，从不静默覆盖；节点自己的校验错误和半成功（已在内存生效但没写下）的说明也原样展示。
- **拉取型号**：每个叶子、每个成员行都有「拉取型号」，调锚点的 `models`；结果各叶子缓存一份，成员行里点型号即填，输入框里的文字用来筛选，也可以手填。
- **诊断（只读）**：锚点生效中的冷却项（范围、key、剩余时间、原因）和最近的路由记录（时间、组名、协议、命中的叶子与型号、费用层与 tier、状态码、耗时、是否切换）。这是**锚点那台机器**的本地信息，别的机器各有各的；点「刷新」重读。

全新空间里各节点的记录是 `version` 为 `null` 的空策略，照样是锚点候选：页面以空草稿加 `base: null` 保存第一份策略。页面和记录里没有任何密钥，叶子的地址也不会出现在页面上。

## 路由与故障切换

请求体里的 `model` 是组名；不是该接口下已配置的组是 `404`（由路由器本地直接返回，未知路径同理，不进入叶子尝试）。路由只走「逻辑组 → 物理叶子」一跳，叶子按 `id` 与接口（`kind`）严格匹配，找不到的成员跳过。

候选队列（按请求时冻结的策略快照）：

1. 按 tier 顺序；`cost: "paid"` 的 tier 只在组的 `paidFallback` 为 `true` 时进入。
2. 同一 tier 内，`preferLocal` 不为 `false` 时本机的叶子优先，其余保持写明的顺序。
3. 按 (叶子, 模型) 去重；跳过 `enabled: false` 的成员、宿主标为离线的叶子、处于冷却的叶子或额度池。

每次尝试把请求体的 `model` 换成成员的 `model`，转到 `叶子地址 + 剩余路径`（叶子地址已含叶子自己的路径，如 `/openai/v1/chat/completions?x=1` → `<叶子>/chat/completions?x=1`，`/anthropic/v1/messages` → `<叶子>/v1/messages`；Anthropic 叶子地址已以 `/v1` 结尾时不重复拼，如 `<叶子>/v1` → `<叶子>/v1/messages`），带占位凭据（OpenAI 系 `Authorization: Bearer coda`，Anthropic `x-api-key: coda`；客户端自己的凭据不转发，`anthropic-version`、`anthropic-beta` 等原样带）。

响应头提交**之前**按状态分类：

| 情形 | 处理 |
| --- | --- |
| 连接失败、连接超时（10 秒）、等响应头超时（10 分钟）、`404`、`500`、`502`、`503`、`504` 及别的 5xx | 该叶子冷却 15 秒，换下一个（`503` 只冷却这一个叶子，不波及同机的别的叶子；已选物理叶子返回的 `404`，无论是 Coda 资源入口的「找不到资源」「这台没有资源」还是上游供应商的 `model_not_found`，同样按叶子冷却，付费备选仍须开启 `paidFallback`） |
| `429` | 按 `Retry-After`（秒或 HTTP 日期，缺省 60 秒，钳在 5–300 秒）冷却额度池（成员的 `pool`，没写则 `叶子:模型`），换下一个 |
| `401`、`403` | 该叶子冷却 5 分钟，换下一个 |
| `400`、`413`、`422` 及别的 4xx（`401`、`403`、`404`、`429` 除外） | 不重试、不进付费兜底，原样把上游的状态、头、体返回客户端 |
| `2xx` | 透传状态、头与流；加诊断头 `x-coda-router-leaf`、`x-coda-router-model`、`x-coda-router-tier`（非 ASCII 的用 `encodeURIComponent`） |

保护：单个请求至多尝试 8 次，超过 15 分钟不再发起新尝试，请求体上限 32 MiB（超出 `413`）。全部失败（含全部叶子都返回 `404`）时回最后一个上游留下的失败响应（失败响应体读进内存，超过 256 KiB 的不留），没有就是 `503`。一旦开始往客户端写，**绝不**重试，也不拼接别的模型的输出：流中途出错直接断开客户端连接；客户端断开则立即销毁上游请求。冷却只在内存里，重启清零。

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
- 叶子不可达时的切换只发生在响应头之前；响应已经开始后出错，由客户端自己重试。
- 冷却与最近路由记录只在内存里。
