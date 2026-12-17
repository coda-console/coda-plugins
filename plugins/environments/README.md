# 环境管理

持有本机的工作环境正本：`coda/work-environment@2` 与锚点 `coda/environment-manager@1` 的实现者。两种种类由 Coda 宿主定义并登记为本机种类，宿主只认 npm 包 `@coda-console/environments` 这一个实现者。设计见 coda-env 的 `docs/proposals/environment-record-holder-and-admission.md`。

这一版交付集合与读写操作；`bind`、`configure`、`retire`、`admit` 在下一版。

## 锚点

启动时按固定 key `local` 写一条 `coda/environment-manager@1`，每台持有机一条，重复启动写的是同一条。集合操作都挂在它上面：

| 操作 | 说明 |
| --- | --- |
| `list` | 列出本机环境：引用、修订、名称、图标、状态、配置是否齐全、文件来源。`fileSource` 过滤：`none` 只留无目录环境；`directory`、`composition` 按种类，给了 `project` 再按目录。`use` 下预设环境另给席位摘要，不合记录校验的环境不列。 |
| `draft` | 起草一条新环境，不建记录，回 `draftId`、`digest` 与相对空环境的对比摘要。 |
| `save` | 新建一条环境：`expectedRevision` 为 `null`，给完整 `spec`，或给 `draftId` 加 `digest` 采用一份新建草稿。结果同 `get(manage)`。 |

新记录的 key：迁移来的按来源取 `env:<旧环境 ID>`（`legacy.environmentId`）或 `project:<目录 ID>`（`legacy.project`）；本机新建的取 `env:` 加由 `requestId` 派生的 UUID。同 key 的记录已在时拒绝（`conflict`）。

## 单条环境

| 操作 | 说明 |
| --- | --- |
| `get` | `manage`：全量定义（含本机部分）、配置缺口 `gaps`、密文槽位列表 `secrets`（只有 `{slot,set}`，没有值）。`use`：先过 `workEnvironmentV2RecordProblem`，不合规拒绝（`invalid_state`）；预设环境只给名称、状态与席位摘要 `{presetId,title,icon?,summary?,available,reason?}` 和 `defaultPresetId`，无预设环境给去掉 `local` 的定义。 |
| `draft` | 起草修改：`base` 须等于当前修订，否则 `revision_conflict`。记录不变，对比摘要按 spec 顶层段。 |
| `save` | 保存修改：`expectedRevision` 须等于当前修订，否则 `revision_conflict`；给完整 `spec` 或采用本条的草稿，草稿的基准修订也须等于当前修订，否则 `revision_conflict`、草稿留着，按新修订重新起草。结果同 `get(manage)`。 |

修订号是记录信封的版本（`<sequence>:<version>`）。配置缺口：未绑定的记录或设置槽位、未绑定执行的席位；有缺口时 `status.setup` 为 `incomplete`。席位摘要里，环境有缺口或该席位没绑执行为 `setup-incomplete`，环境不在 `active` 为 `unavailable`。

密文槽位不算配置缺口：密文是否已设是执行时的事实，由宿主在准入时现查。`secrets` 照协议列出每个密文槽位，其中 `set` 由宿主现查后填写；插件给出的 `false` 只是占位。

## 写入规则

- **只认原生机主**：`draft`、`save` 只接受宿主标注 `caller.source === 'native'` 且 `principal.owner === true` 的调用，其余（页面、别的插件、会话 Agent、访客）一律 `forbidden`。读操作的准入由宿主的资源核权负责。
- **重放与续做**：同一调用号的重放、查回由宿主的可续做调用返回原结果，同号不同内容由宿主拒绝；插件不另记请求，也不落盘请求原文。插件进程在调用中途换代时，宿主把调用交给 `resume`：它读当前记录，现在的定义与要写入定义的摘要相同就回同样的结果；没写成（新建找不到这条、修改的修订还是 `expectedRevision`）以 `invalid_state` 拒绝、`effects: none`；已被改成别的内容说不清，以 `conflict` 拒绝、`effects: unknown`。起草的续做按调用号派生的草稿号找回草稿。
- **防覆盖**：插件只判业务冲突，修改按 `expectedRevision`、采用草稿再按草稿的基准修订。
- **校验**：先按协议 schema 核对 `spec` 的形状，再派生批准上限、整份过 `workEnvironmentV2RecordProblem`（以本机为持有机）；畸形或不合规一律 `invalid_input`。
- **批准上限**：本人保存即确认，`local.approved` 整份替换为这份定义所需的私有插件锁、插件授权与记录槽位操作。
- **密文**：记录只放密文键名声明（`slots` 的 `field`）。把密文槽位的键写进 `settings`、绑定密文槽位都被记录校验拒绝；值只经插件宿主的只写通道。
- **草稿**：正文存在插件状态目录的 `environments.json`（只有草稿，没有请求记录），不改记录；按 `draftId` 加 `digest` 采用，只认同一目标的草稿，保存成功后删除。
