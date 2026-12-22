# 环境管理

持有本机的工作环境正本：`coda/work-environment@2` 与锚点 `coda/environment-manager@1` 的实现者。两种种类由 Coda 宿主定义并登记为本机种类，宿主只认 npm 包 `@coda-console/environments` 这一个实现者。设计见 coda-env 的 `docs/proposals/environment-record-holder-and-admission.md`。

0.4.0 需要宿主 API Level 98，支持从 @1 单向迁移、登记目录型环境、绑定、启停、退役与准入；`approve`、`pull`、`derive` 不在这一版。

## 锚点

启动时按固定 key `local` 写一条 `coda/environment-manager@1`，每台持有机一条，重复启动写的是同一条。集合操作都挂在它上面：

| 操作 | 说明 |
| --- | --- |
| `list` | 列出本机环境：引用、修订、名称、图标、状态、配置是否齐全、文件来源。`fileSource` 过滤：`none` 只留无目录环境；`directory`、`composition` 按种类，给了 `project` 再按目录。`use` 下预设环境另给席位摘要，不合记录校验的环境不列。 |
| `draft` | 起草一条新环境，不建记录，回 `draftId`、`digest` 与相对空环境的对比摘要。 |
| `save` | 新建一条环境，初始 `state` 默认 active，导入给 disabled。`expectedRevision` 为 `null`，给完整 `spec`，或给 `draftId` 加 `digest` 采用一份新建草稿。结果同 `get(manage)`。 |
| `migrate` | 仅本机编排可续做写，返回 `{record,revision}`。两种输入二选一：按来源 ID 和修订逐条迁移 `{requestId,environmentId,revision,spec,status}`，或逐个登记目录 `{requestId,project:{id,name,kind}}`（见「目录型环境」）。 |

本机新建的 key 取 `env:` 加由 `requestId` 派生的 UUID。同 key 的记录已在时拒绝（`conflict`）。

迁移按 `env:<旧环境 ID>` 先写不带基准的定义，再写 `legacy.base`，记录来源修订和首写修订。首写不出现在列表，不能使用或编辑。宿主在写入事务中核对来源，补基准时冻结旧定义。中断后重读，按相同来源补基准，来源抢先变化则按宿主核准的新定义重新准备。已生效的记录不再覆盖，重放返回原切换修订。

普通起草与保存必须省略 `legacy`，已有来源由插件保留。使用态列表与单读仅在顶层带 `legacy.environmentId`。本人确认恢复由宿主推进旧修订，宿主过滤已失效的记录。插件保留原基准，拒绝按新修订再迁。开关关闭不解冻旧定义。

## 目录型环境

本机编排逐个交来目录，插件以固定键 `project:<目录 ID>` 写一条 `{name, fileSource:{kind,project}, capabilities:{mode:"directory"}}`，状态 `active`、`ready`。`kind` 是 `directory` 或 `composition`。记录只作登记：生效的插件与设置仍由宿主按目录现算，记录里没有它们，也不带 `legacy` 与 `local`。

- 同样的内容再交来不写，修订不变；名称或种类与交来的不同就改写同一条，ID 不变。
- 键上的记录已不是目录型（改成了显式配置）时原样返回它的引用与修订，不写，重启后的扫描不会把它盖回去。
- 机主改这类记录由宿主的写入核对拒绝，插件的 `save`、`bind`、`configure`、`retire` 不另判。
- `get`、`list` 照常给出这类记录；从默认列表里隐去它们也是宿主的事。

## 单条环境

| 操作 | 说明 |
| --- | --- |
| `get` | `manage`：全量定义（含本机部分）、配置缺口 `gaps`、密文槽位列表 `secrets`（只有 `{slot,set}`，没有值）。`use`：先过 `workEnvironmentV2RecordProblem`，不合规拒绝（`invalid_state`）；预设环境只给名称、状态与席位摘要 `{presetId,title,icon?,summary?,available,reason?}` 和 `defaultPresetId`，无预设环境给去掉 `local` 的定义。 |
| `draft` | 起草修改：`base` 须等于当前修订，否则 `revision_conflict`。记录不变，对比摘要按 spec 顶层段。 |
| `save` | 保存修改：`expectedRevision` 须等于当前修订，否则 `revision_conflict`；给完整 `spec` 或采用本条的草稿，草稿的基准修订也须等于当前修订，否则 `revision_conflict`、草稿留着，按新修订重新起草。结果同 `get(manage)`。 |
| `bind` | 改本机绑定：`presets[]{presetId,binding\|null}` 与 `slots[]`（记录槽位 `{slot,record}`、设置槽位 `{slot,value}`），只动点名的项，`null` 为解绑。席位与槽位须已声明、类型相符；密文槽位一律不能绑定；记录槽位只绑本机持有的记录（`holder` 缺省或等于本机），派生的操作授权随绑定物化进 `capabilities.allowedOperations`，手写的授权留着，两者重合拒绝；环境原本没有能力段时补出完整的一段，`mode` 取 `explicit`（已声明的 `mode` 原样保留）。写入前过记录校验与合成上限（见「写入规则」）。结果 `{revision}`。 |
| `configure` | 启用或停用：`state` 取 `active` 或 `disabled`，结果 `{revision,state}`。宿主开关关着时只放行 `disabled`，由宿主核权，插件不再判。 |
| `retire` | 退役，终态：结果 `{revision,state:"retired"}`。记录保留、不删。 |
| `admit` | 准入，只读，只认本机编排（见下）。 |

`bind`、`configure`、`retire` 都带 `expectedRevision`，不等于当前修订为 `revision_conflict`。退役后的 `draft`、`save`、`bind`、`configure`、`retire` 一律 `invalid_state`。

## 准入 `admit`

用锚点的 `owner`（稳定的后端服务 ID）核对来机，`location` 仅供显示。准入与迁移只接受本机宿主自己的调用（`caller` 只有本机的 `machine`，可带 `parent`、`principal`）；页面、原生客户端、插件、别台转来的调用都是 `forbidden`。每次现读记录、现算，不缓存、不写记录。输入 `{requestId, entry, session, participant, principal, preset?}`，结果二选一：

- `{decision:"deny", reason}`，按序判：`retired`、`disabled`（记录状态）；`invalid`（过不了 `workEnvironmentV2RecordProblem`，或超出合成上限）；`not-permitted`（点名的席位不存在，或给无预设环境点了席位）；`setup-incomplete`（环境的配置缺口，或这个席位没绑执行）；`not-permitted`（参与者不是席位绑定的 Agent，或不满足下限：环境与席位的 `requires` 合并取高、隔离再与 `harness.minimumIsolation` 取高，席位 `agent.implementations` 限定实现；这两项按 `participant.runtime` 的 `coda/agent-runtime@1` 记录的 `capabilities` 与 `agent` 核对，没有运行时记录就不满足。读运行时记录用清单 `uses` 里声明的 `coda/agent-runtime@1` 的 `runtime` 组，这是该协议唯一带读取的权限组）。
- `{decision:"allow", revision, effective}`。预设环境没点席位时用 `defaultPresetId`。`effective` 从已校验的记录派生：文件来源、插件（私有插件只留批准上限里锁相同的）、能力（插件授权只留批准上限里的；记录槽位派生的操作授权记下全部来源槽位，任一来源在批准上限里就留）、`harness`、合并后的 `requires`、`preferredAgents`、设置（非敏感设置加设置槽位的本机取值）、角色（环境角色后接席位角色）、指令，预设会话另带执行绑定 `binding`。席位给了 `tools` 时再收紧：只留列出的插件及其设置与授权，只留至少有一个来源槽位既被列出、又在批准上限里的操作授权。省略的一类按空集合处理，手写授权不保留，`tools: {}` 不给工具。槽位声明、`local`、密文都不进快照。

准入用锚点的 `owner` 核对后端服务 ID，`location` 仅供显示。需要核验运行时时，先确认 `participant.runtime.holder` 是本机，再用 `{kind, id}` 读取记录。

主体由宿主填写；本机记录只给机主，现在没有可拒的主体。插件不在、超时按暂不可用处理是宿主的事，插件只回 `allow` 或 `deny`。

修订号是记录信封的版本（`<sequence>:<version>`）。配置缺口：未绑定的记录或设置槽位、未绑定执行的席位；有缺口时 `status.setup` 为 `incomplete`。席位摘要里，环境有缺口或该席位没绑执行为 `setup-incomplete`，环境不在 `active` 为 `unavailable`。

密文槽位不算配置缺口：密文是否已设是执行时的事实，由宿主在准入时现查。`secrets` 照协议列出每个密文槽位，其中 `set` 由宿主现查后填写；插件给出的 `false` 只是占位。

## 写入规则

- **只认原生机主**：`draft`、`save`、`bind`、`configure`、`retire` 只接受宿主标注 `caller.source === 'native'` 且 `principal.owner === true` 的调用，其余（页面、别的插件、会话 Agent、访客）一律 `forbidden`。读操作的准入由宿主的资源核权负责。
- **重放与续做**：同一调用号的重放、查回由宿主的可续做调用返回原结果，同号不同内容由宿主拒绝；插件不另记请求，也不落盘请求原文。插件进程在调用中途换代时，宿主把调用交给 `resume`：它读当前记录，现在的定义与要写入定义的摘要相同（`bind` 是再套一次这次绑定记录不变，`configure`、`retire` 是状态已是要的那个）就回同样的结果；没写成（新建找不到这条、修改的修订还是 `expectedRevision`）以 `invalid_state` 拒绝、`effects: none`；已被改成别的内容说不清，以 `conflict` 拒绝、`effects: unknown`。起草的续做按调用号派生的草稿号找回草稿。
- **防覆盖**：插件只判业务冲突，修改（`save`、`bind`、`configure`、`retire`）按 `expectedRevision`、采用草稿再按草稿的基准修订。
- **校验**：先按协议 schema 核对 `spec` 的形状，再派生批准上限、整份过 `workEnvironmentV2RecordProblem`（以本机为持有机）；畸形或不合规一律 `invalid_input`。
- **合成上限**：`save`、`draft`、`bind` 写入前核对有效定义合成后的大小：每个席位的角色接上环境角色后不超过协议正文上限（32768 个码位），每个插件的设置并入设置槽位的取值后不超过 64 项；超了是 `invalid_input`。
- **批准上限**：本人保存即确认，`local.approved` 整份替换为这份定义所需的私有插件锁、插件授权与记录槽位操作。
- **密文**：记录只放密文键名声明（`slots` 的 `field`）。把密文槽位的键写进 `settings`、绑定密文槽位都被拒绝（`bind` 按槽位声明先拒，`save` 由记录校验拒）；值只经插件宿主的只写通道。
- **草稿**：正文存在插件状态目录的 `environments.json`（只有草稿，没有请求记录），不改记录；按 `draftId` 加 `digest` 采用，只认同一目标的草稿，保存成功后删除。
