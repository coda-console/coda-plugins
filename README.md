# Coda 插件

Coda 的公开插件仓库。Agent 插件（Codex、Claude、Kimi、Grok、OpenCode）和 PR 生命流程也在这里维护，用户在 Coda 的商店里安装。

Coda 是一个多 Agent 客户端（Mac、iPhone 与运行在你机器上的后端）。Agent 与资源页上的资源都以插件接入：
插件是一个目录，清单就是它的 `package.json`（`contributes.agents`、`contributes.records` 等，照 VS Code 扩展的写法）；
Agent 讲 [ACP](https://agentclientprotocol.com)，外加 Coda 的 Agent 活动报告 `_coda/wait`，见 [接入协议](https://github.com/coda-console/coda-protocol/blob/main/docs/agent-protocol.md)。
插件清单的类型、它们的 schema 与接入协议都在协议包 `@coda-console/protocol`（[coda-console/coda-protocol](https://github.com/coda-console/coda-protocol)）里；本仓库文中与代码注释说的 `docs/agent-protocol.md` 指那里的那份。

```
plugins/codex/           Codex：入口在同一进程里运行锁定版本的 codex-acp（npm 依赖），资源「Codex」；设置「多账号」管理多个账号
plugins/claude/          Claude SDK：基于 Claude Agent SDK 的 ACP 入口（npm 依赖），资源「Claude」
plugins/kimi/            Kimi Code：在运行机的 kimi acp 与 Coda 之间转发，资源「Kimi」
plugins/grok/            Grok：转发运行机上 Grok CLI 的 ACP，并适配审批模式，资源「Grok」
plugins/grok-bot/        Grok Bot：每个云端 Bot 的原生主会话是一条会话 Provider 记录，环境设置登录
plugins/opencode/        OpenCode：在运行机的 opencode acp 与 Coda 之间转发，送入所选模型服务，模型按来源分组
plugins/cursor/          Cursor：直接启动运行机的 cursor-agent acp
plugins/pi/              Pi：每个会话起一个运行机的 pi --mode rpc，在 ACP 与 Pi 的 JSONL RPC 之间转换（迁自 sealiu1997/coda_plugins_pi_agent）
plugins/antigravity/     Antigravity：转发运行机的 agy acp，不把附加目录交给它，加「全部放行」模式，环境设置登录
plugins/feishu/          飞书：空间里一台常驻机器托管飞书 / Lark 用户登录并自动续期，别的机器领短期令牌，会话里用 feishu-cli（每个目录按环境路由账号，用户或机器人身份），环境设置登录
plugins/git/             Git 源与快照：本机仓库 provider、运行关联的工作树／提交快照、临时 ref 回收与只读 smart HTTP v2
plugins/mac-maintenance/ Mac 维护：按机器定时检查 fseventsd 的内存占用，超过阈值时重启服务，默认关闭
plugins/gemini-bridge/   Gemini Bridge：自动准备并按需托管本机网页桥，也可连接外置网页桥，提供纯文本 OpenAI Chat 模型服务，默认关闭
plugins/magpie/          Magpie：把本机的 Magpie 网关作为模型服务提供给 Pi 等插件，安装时装好 Magpie 并让网关常驻
plugins/model-router/    模型管理与路由：管理空间里各机的上游模型连接（Sources，OpenAI Chat / Responses、Anthropic、Gemini、Decisions、System One 共 6 种协议，API Key 只存持有机本机），按逻辑模型组把物理服务与来源路由并在故障时切换，也可固定直连某条来源做评测，Agent 可经控制面新建、修改来源，API Key 由用户在批准的卡片上填（create-source、update），策略在各机之间无中心同步
plugins/network-log/     网络记录：默认关闭，按需开启建连等待与定时探测采集；关闭后仍可查看历史
plugins/backend-watch/   后端巡检：从另一台获授权的机器探测后端，查看会话体验与版本趋势，接收异常与恢复提醒
plugins/observe/         观测：在本机托管 VictoriaMetrics 时序引擎（鉴权、探活、退避重启、换版本核对），按磁盘预算暂停或恢复入库；上报协议与持久账本、查询（含会话里的 Agent 工具）与看板；生产方辅助库待后续版本
plugins/friends/         好友：Accord 身份与好友关系管理、接受好友邀请并互认、业务无关的好友网关
plugins/friend-chat/      好友对话（原型）：与已绑定个人身份的好友收发 coda/accord@1 签名的对话消息，实现 coda/session@1
plugins/review/          PR 生命流程：会话开的 PR 先跑项目的检查、再交叉评审，你批准后合并、部署与发布，别人的 PR 只评审；也是写 PR 流程的样例
plugins/desktop-pet/     桌面宠物：Coda 娘待在 Mac 桌面上，Agent 在跑时打字，有事等你时举卡片叫你（Coda 的浮窗）
plugins/token-board/     Token 消耗榜：看本机的 Token 用量，默认向好友公开用量（含按型号的借用汇总与直接借用对端归属）；熟人消耗榜按 Accord 身份合并多台机器的用量，看着时实时更新、写几个会话在跑（coda/usage@1 与 coda/machine@1 只读，friends/social@1 可选读与发布）
plugins/space-butler/    空间管家：悬浮在屏幕上的 Q 版管家，在本机开着「控制面」与「空间管家」两个插件的空目录里发起管家会话，显示本机等你批准的操作数与近期管家会话（Coda 的浮窗）
plugins/testbed/         测试机：长插在 Mac 上的 iPhone、iPad 只经 use-testbed 使用，排到后装 App、交给会话操作、用完切黑屏
plugins/remote-exec/     远程执行：默认关闭，打开后空间里别的机器上的 Agent 能以这台后端所在用户的身份在这台上执行命令、拉取和推送文件，发起的人本人确认后还能更新这台的 Coda 后端与插件，每次操作记在状态目录里；两侧都要装
plugins/remote-browser/  远程浏览器：在没有桌面的 Linux 机器上开一个 Chrome，人在客户端里看网页、点按、滑动、打字；给人用，不给 Agent 用
plugins/memory/          研究记忆：零依赖 OptMem 引擎，每本记忆是一条记录，存在持有机插件状态目录里的定宽文本日志，唤醒时近处原文、远处摘要，行数按固定预算控制（预算极小时可能超出几行）；在环境的插件设置里选用哪一本，空间里各机器的机主会话按记录地址读写同一本，访客不能用
plugins/canon/           /canon 双角色输入框模式（写代码、调研／核验）与一条开发流程 `canon`：一个意图从开工到合并只用一条运行，主 Agent 交 PR 链接，核验 Agent 对着用户确认过的意图判断，用户批准或按合并策略自动合并；结束输出供外部流程接着用
plugins/composer/        输入框模式与开发流程：监督开发（一个需求一条需求分支，主 Agent 把一块块改动合进需求分支，用户批准一次）与需求交付；Ultra 名单引用 composer.templates
test/                    测试；test/plugins/ 是各插件的测试（插件目录里只放运行要用的文件）
```

## 商店

Coda 插件页的「商店」列出 Coda 自带的插件，以及 npm 上 `@coda-console` 下的包（Coda 的 docs/plugins.md「商店」）：
本仓库的插件合进 main 后发布为 `@coda-console/<id>`（[npm 发布](#npm-发布)），发出来就在商店里，不用另写索引。

- **分类**写在插件清单的 `categories` 里（照 VS Code，取第一个），只用这几个，Coda 的插件页按它分组：`Agent`、`模型与账号`、`工作流程`、`机器与资源`、`Skills 与工具`。
  `coda plugin check` 对没写的、写了别的给出提醒。
- **下架**：给它的最新版标 `npm deprecate`，商店就不再列它。
- 别处的插件（别的仓库、别的 npm 包）不在商店里，用户在 Coda 里填仓库地址或包名添加。

## 常用的 Agent 与流程插件

`codex`、`claude`、`kimi`、`grok`、`opencode`、`review` 的源码在这里维护。
合进 main 后它们发布为 npm 包 `@coda-console/<id>`（[npm 发布](#npm-发布)）；Coda 不随安装包带它们，用户在商店里安装，装的就是 npm 上的包。

- **改它们先在这里提 PR、合并**，发布流程发出新版本就完了：不用给 Coda 开改依赖的 PR，各台 Coda 自己更新（默认自动更新插件，也可在「设置 › 插件」点「检查更新」）。
- **改了哪个插件就升哪个插件的 `version`**（`plugins/<id>/` 下任何文件，含 `package-lock.json`；只改 `test/` 不用）：Coda 的插件页与遥测按版本认插件。
  CI 在 PR 上运行 `node scripts/check-versions.mjs origin/<目标分支>` 核对；Dependabot 升 CLI、SDK 的 PR 也要补一个升版本的提交。
- Coda 自带插件的 ID 和 `coda`，外部插件不能用。
- 测的是插件自己代码的用例在 `test/plugins/<id>/`；把 Coda 与入口合在一起测的（启动 Coda 后端、写进 Coda 的存储）留在 Coda，对它装的 npm 包跑。
  `review` 是一个流程，要 Coda 的流程引擎才跑得起来，它的用例都在 Coda。

| 插件 | npm 依赖 | 运行机上另要 |
| --- | --- | --- |
| `gemini-bridge` | `express` 5.3.0 | 本人授权的 Gemini 临时对话和[配套用户脚本](plugins/gemini-bridge/README.md#首次安装)，外置模式自备网关与上游脚本 |
| `codex` | `@agentclientprotocol/codex-acp` 1.12.0、`@openai/codex` 0.169.0；`overrides` 让 codex-acp 用同一个 `@openai/codex`；`proper-lockfile` 4.1.2（多账号的凭据锁） | — |
| `claude` | `@agentclientprotocol/sdk` 1.4.0、`@anthropic-ai/claude-agent-sdk` 0.3.312（平台二进制是 SDK 自己的可选依赖） | — |
| `kimi` | 无 | Kimi CLI 2.1.1 及以上（缺失或更旧时设置动作装入口核对过的 2.1.1，更新的不动；可在环境设置安装、登录） |
| `grok` | 无 | Grok CLI 1.0.52 及以上（`sessions delete` 核对于 1.0.77，更旧的 CLI 没有它时删除会话回错误；设置动作安装或升级；可在环境设置安装、登录） |
| `opencode` | `jsonc-parser` 3.3.1 | 已登录的 OpenCode CLI 2.1.4 及以上（设置动作安装或升级，OpenCode 1 升到 2） |
| `friends` | `@coda-console/protocol` 6.79.0（npm；Node 侧用 `accord` 子路径：展示名、尾号撞号加位、代理记录名，与 `protocol`、`validate`：借用端按 `catalog` 结果的 schema 逐项校验目标；页面用 Coda 客户端提供的 `coda-view://lib/v1/accord.js`） | — |
| `friend-chat` | `@coda-console/protocol` 6.29.0（引用片段的格式与会话标题的上限照 `coda/session@1`；`accord` 子路径的展示名、撞号加位与几何纹格子） | — |

带依赖的插件各有自己的 `package-lock.json`（`node_modules` 不提交）；Coda 在插件的版本目录里 `npm ci` 装它们，
这几个插件不是本仓库根的 npm workspaces（根包是私有的测试根，装它不该带上 Codex、Claude 的平台二进制）。

### 紧凑显示名

模型与模式的 `_meta.coda.shortName` 供 Coda 的工具栏使用，完整名称仍供选择面板与辅助功能读取，执行始终使用原 ID。
Claude 的短名取 SDK 的显示名（不再附上完整 ID），保留模型版本与上下文变体；Codex 的模型短名去掉重复的 GPT 前缀，审批模式提供中文短名（含新增的 `manual`「人工审批」，`read-only` 改称「按需审批」以免与它混淆）。
Kimi 的模式提供中文短名（`auto`「自动审批」、`yolo`「全部放行」，与 ACP 描述和清单的 `auto: "auto"`、`full: "yolo"` 一致），高速模型缩短 Highspeed 文案但保留 2×用量；Grok 声明自己的审批模式名称。
OpenCode 的四档权限模式 `coda-safe`、`coda-manual`、`coda-auto`、`coda-full` 提供中文短名（只读、人工审批、自动、完全放开），原生 `build`、`plan` 与用户自己的 Agent 不改。
OpenCode 已按来源分组去掉模型的 provider 前缀，沿用现有名称；build／plan 是它的 Agent 模式，不改称审批。

### 会话指令与设置动作

Claude、Codex 声明并原生接受 Coda 的会话指令（`systemPrompt`），只接受 `append` 模式的文本块，其他回 -32602、不建立会话：
Claude 追加在 `claude_code` 预设的系统提示词后面；Codex 经 `thread/start`、`thread/resume` 作为 `developerInstructions` 交给 Codex，
接在会话目录下 Codex 自己配置的 `developer_instructions`（`config/read`）后面
（codex-acp 按 ACP 的 schema 读请求会丢掉 `systemPrompt`，入口改放在请求的 `_meta` 里交给打过补丁的 codex-acp）。
Kimi、Grok、OpenCode、Cursor 不声明支持它，插件不用为此写代码。Coda 后端在 `session/new` 建立的原生会话第一次非斜杠命令的 `session/prompt` 时，
把指令包在 `<coda-session-instructions>` 里作为单独的一段文本放在用户输入前面，之后与 `session/load` 恢复的会话不再送；
Agent 报来的标题以指令块开头时由 Coda 丢掉。Codex 与 Claude 另声明插话：一轮已经结束时收到的 `_session/steering` 回 `promptRequired`，不另开一轮。
Claude 把一轮进行中的插话标上 `priority: 'next'` 交给 Claude Code，回 `injected`：Claude Code 在这一轮的下一个工具间隙把它并进去，
不打断正在跑的工具；这一轮没再调工具就结束时，Claude Code 紧接着为它另跑一轮，入口把那一轮也算进原来的 `session/prompt`，跑完才答复。
这一轮被停止或失败时，还没并进去的插话随之撤掉（`interrupt` 带 `cancelQueued`），不会在之后再跑，原来的 `session/prompt` 等撤掉了才答复。
结果最多列出 64 条它接收的消息，所以同时在途的插话最多 32 条，再多的回 `promptRequired`，由 Coda 在这一轮结束后作为下一轮发出。

Claude 的工具调用与审批卡片按原生工具名报告 ACP `kind`，读写文件带 `locations`，Read 的 `offset` 对应起始行。
执行标题取命令第一行，搜索与联网标题取模式、查询或 URL（最多 200 字符）；没有相应输入时保留工具名，`rawInput` 始终原样保留。
Edit、MultiEdit 与 Write 的输入生成标准 `diff` 预览；成功结果用 SDK 的写入前后全文或 `structuredPatch` 修正 diff，覆盖写入与多处替换均按实际结果报告，同时保留结果文本。NotebookEdit 只报告路径，不把单元格源码当成整个笔记本的 diff。
计划工具归 `think`，Task/Agent 子 Agent、MCP 与未知工具归 `other`，子 Agent 的活动卡片沿用原有报告。
进行中的工具保留到结果到达；为处理重复结果，已完成调用仅缓存最近 128 条，且估算字符串存储不超过 4 MiB。超限 diff 正常发送但不缓存，淘汰后忽略重复结果，不覆盖客户端已有的 diff。

Claude 的额度耗尽按[执行失败](https://github.com/coda-console/coda-protocol/blob/main/docs/agent-protocol.md#额度不足)报 `quota_exhausted`；
本轮窗口为 `rejected` 且有有效的 Unix 秒 `resetsAt` 时，同时写 `failure.resetAt`（UTC ISO 8601），并保持正文的 `<t:…>` 改写。没有确切时间就不写。
只认明确的额度原因，或本轮 `rate_limit` 错误配合订阅窗口的 `rejected`，不把普通 429、登录失败或额度预警算进去。
SDK 作为 `assistant` 消息发来的 API 错误不当成回复正文；由本轮 `result` 报告失败。
后台结果或定时唤醒后的自主轮次没有 `session/prompt` 可回复，失败时以自己的活动卡片报 `failed` 和原因，额度耗尽的卡片标题为「额度不足」；
唤醒它的任务保留任务自己的结果，周期定时保留下次触发。

OpenCode 遇到模型服务的 429，会照 `Retry-After` 等（OpenCode 2 每次最多 15 分钟、最多 10 次），并在 ACP 里用 `session_info_update` 的
`_meta["opencode/retry"]` 说下次什么时候重试、服务报了什么。子 Agent（OpenCode 的 `subagent`）从子会话事件报告等待，入口保留它所属的 ACP 轮次与发起调用：
只有当前轮次仍沿前台调用链等待它时，才按主轮次处理重试；后台、已返回、跨轮次或无法确定归属的子会话只转发状态，不取消主请求。
子会话事件没有发起工具的 ID，同时有多个可能的调用时，仅在它们全部仍是同一轮的前台调用时才处理，无法确定的长等待仍由 OpenCode 自己管理。
Coda 自己对服务故障只等一分钟以内，所以主请求或它仍在等待的前台子会话要等超过一分钟才重试时，入口先 `session/cancel` 停下这一轮（前台子 Agent 随之停下），
再把这一轮答成失败，原因是服务给的原文加上 OpenCode 要等多久；停下后 OpenCode 回的是什么都不转出。一分钟以内的等待照旧由 OpenCode 自己处理。
明确的 `[ttft_admission_refused]` 或 `[prefill_cap_refused]` 加 `the cell is at capacity` 容量拒绝、状态码 500–599 的等待，以及没有额度原文的 429，在停下原生轮次后报告为 `service_unavailable`，
带 `input: accepted` 与 OpenCode 实际安排的剩余等待 `retryAfterMs`；Coda 按该等待决定是否重试，长等待以已知失败结束。
保留服务原文（其中建议的短等待也原样保留），不把它当成 OpenCode 的实际重试时间，不把普通 429 或认证失败归为容量拒绝。
等待的错误是 429 且服务自己说明额度用尽（`Free usage limit reached`、`Credits exhausted`、`额度已用尽`、`用量已超出限制`，
前两句来自 OpenCode Zen 与 WorkBuddy 的英文提示，后两句是 WorkBuddy 的中文提示）时报 `quota_exhausted`。
这些原文没有带时区的恢复时刻（WorkBuddy 只给本地时间「将在 … 重置」），不推算 `resetAt`；OpenCode 自己的重试时间受 15 分钟上限，也不当作重置时间。

OpenCode 把失败的 `session/prompt` 答成 -32603 `Internal error: <原因>`，`data.errorName` 是它对模型服务响应的分类。
入口在转出时据此补 `error.data._meta.coda.failure`，不改原因与其他字段：`provider.quota`、`provider.free-limit` 报 `quota_exhausted`；
网关（WorkBuddy、OpenCode Zen 经 Magpie 等）把额度用尽答成 429，OpenCode 归为 `provider.rate-limit`，此时按上面的原文判断；
不带额度原文的 `provider.rate-limit`、`provider.internal`（5xx 等上游故障）、`provider.transport`（连接失败）与 `provider.timeout`（超时）
都是会自己好的故障，OpenCode 已重试过，报 `service_unavailable`、`input: accepted`；这条回执不带 `retryAfterMs`（OpenCode 没有说等多久）。
长等待路径里的 429 同理：没有额度原文就报 `service_unavailable`，带 OpenCode 实际安排的 `retryAfterMs`。
认证（`provider.auth`，OpenCode 答 `auth_required`）、内容过滤、请求无效（含上下文超长与参数错误）、
未知服务与路由、不支持的操作、输出无效等失败不带类别。登录凭据过期（OAuth 刷新失败）由 Claude、Codex、Kimi 报 `auth_required`（协议 6.2.0 的类别），Coda 提醒用户重新登录，登录后续上。WorkBuddy 经 OpenCode 使用，没有单独的插件。

OpenCode 的原生子会话经 ACP 的 `opencode/child-session-updates` 能力接入（入口 `agent/children.mjs`，核对 OpenCode 2.1.4）：
`opencode/session/child_update` 的创建与运行状态登记成 `_coda/wait`，带原生 `childSessionId`；子会话的回复、思考与工具调用各归自己的过程，
嵌套子会话归发起它的子会话。主会话答复以后仍保留后台子会话，收到原生完成、失败、被中断事件才了结；错误原文留在卡片详情。
审批从 OpenCode 附带的 `opencode/child-session` 元数据归到子会话，审批响应的身份不变。
停止按钮走 `session/close`：OpenCode 的这个接口中断原生会话而不删除历史；`session/cancel` 只能取消 ACP 正在执行的 prompt，不能单独停止原生子会话。
上游再次报告同一子会话开始执行时，用新的 `waitId` 登记同一张卡片的下一次运行。

这条接口的边界也沿用 OpenCode 2.1.4：它只跟踪当前 ACP prompt 里新建的子会话，恢复历史或在后续 prompt 续用已有子会话时不补发它们的过程；
后台子会话结束后主 Agent 自主继续的输出也不经此接口发来，所以入口不凭子会话完成事件自造 `handling` 轮次。
原生表单提问没有子会话身份元数据，仍显示在主会话。以上需要上游补充事件；普通 Coda `spawn` 的独立会话不受这些限制。
协议公开副本记录的是同步时的插件行为，OpenCode 当前的接入以本节为准。

OpenCode 的后台 shell 命令由随插件带的原生观察器 `runtime/server.mjs` 接入（OpenCode 2.1.4 的公开插件 API）：
入口只在这个进程的 `OPENCODE_CONFIG_CONTENT.plugins` 里追加观察器，保留已有插件和配置，不写运行机的配置文件。
观察器通过私有临时目录中的 Unix socket 交回 shell 的创建、退出、结果通知的投递与原生执行结束事件；不轮询进程、日志或数据库。
后台工具返回前先确认 `_coda/wait` 已登记，带启动工具的 `toolCallId` 和原生输出文件，子会话起的命令归子会话。
工具返回 `running` 不等于命令结束；主 prompt 结束也不关闭任务。命令退出后，等原生结果通知被处理，才按退出码、超时或停止事实了结。
轮外接手结果时报告 `handling`，处理失败显示失败原因；停止这次自主处理走原生插件的 `session.interrupt`，等原生中断事件才结束，并保留 ACP 会话供下一轮继续。
观察器被 OpenCode 配置禁止加载或事件连接断开时，卡片明确显示结果未确认，不伪造成功。

这部分仍有上游边界：公开插件 API 没有独立取消 shell 的操作，因此运行中的命令不显示单独停止按钮；
原生自动续跑的正文、工具、审批和提问仍未由 ACP 转来，观察器只补足活动状态，不自行拼装另一套对话协议。
任务的结果文件可查看原始命令输出。有限的后台实验应直接用 `background: true`，不要再套 `nohup … &`：
原生生命周期对应外层 shell，不能据此断言已经脱离它的后代进程也完成。观察器在 shell 工具说明里补充了这一点。

Kimi、Grok、OpenCode、Cursor 带设置动作（`contributes.setup`，`scripts/setup.mjs`），用户安装或更新插件时 Coda 在每台机器上运行：
CLI 不在或运行不了就用它自己的安装程序安装，低于插件要求的版本就升级，较新的版本保留。要求的版本：Kimi 2.1.1（入口读得懂的会话文件布局）、
Grok 1.0.52（审批模式通知核对过的版本；`sessions delete` 核对于 1.0.77）、OpenCode 2.1.4（入口核对过的版本；OpenCode 1 遇到模型服务的 `Retry-After` 会一声不响地等，多久都等，见下文。用 OpenCode 2 自己的安装程序 `https://opencode.ai/v2/install`，装在同一个 `~/.opencode/bin`，OpenCode 1 的会话由它按原 ID 接过去）；Cursor 没有已知的下限，能运行就行（它自己会更新）。
Codex 与 Claude 的 CLI、SDK 是插件的 npm 依赖，不需要设置动作。

### 模型服务

Claude、Codex 与 OpenCode 各有一项设置「模型服务」（`claude.modelProviders`、`codex.modelProviders`、`opencode.modelProviders`），
勾选任意几个别的插件提供的[模型服务](https://github.com/coda-console/coda/blob/main/docs/plugins.md#模型服务)，如 Magpie、CLIProxy；
设置写的是 Coda 的「多个模型服务」（`type: array`，`items.format: coda-model-provider`，`items.modelApis` 写各自接得住的接口，客户端只列这些）。
会话的模型按来源分组上报（ACP 选择型配置项的分组，Coda 的 docs/agent-protocol.md「模型的分组」）：Agent 自己的一组，每个勾选的服务一组、组名是服务标题，组内只写模型名。
只经会话进程的启动参数与按会话的覆盖生效，不改运行机上的 `~/.claude/settings.json`、`~/.codex/config.toml`、`opencode.json`；不选、或提供它的插件卸载了，与原来一样。

- **接口**：Claude 只接 `anthropic-messages` 的服务，Codex 只接 `openai-responses` 的（Codex 0.162 已不接受 `wire_api = "chat"`）。
  OpenCode 接 `openai-completions`、`openai-responses` 与 `anthropic-messages`。
  勾了别的接口的服务（旧设置留下的），入口只在标准错误记一行，不列它的模型。
- **Claude / Codex 模型**：会话打开时从每个服务的「地址/models」列出模型（各服务同时问），问法同 Coda 的「检查可用模型」（Claude 带 `x-api-key`，Codex 带 `Authorization: Bearer`），
  按勾选的先后排在 Agent 自己的模型后面：ID 是 `<服务>/<模型>`（如 `magpie/anthropic/deepseek/deepseek-v4-pro`），名字只是模型（如 `deepseek/deepseek-v4-pro`），
  在服务那一组里，没有推理强度可选。Codex 的分组在 codex-acp 生成模型配置项的地方打补丁做。
- **列不出来时**（三个插件一样）：每个服务列出的模型记在插件状态目录（`CODA_PLUGIN_STATE`）的 `service-models/` 下（文件名是服务名，`/` 换成 `.`），
  有变化才重写；某次问不到（那台机器在重启、网络暂时不通、超时）就沿用上次列出的，在标准错误记一行，那一组照常出现，
  选它的模型时请求照常失败。从没列出过、或后端没有状态目录的，这次就没有它那一组，其他的照旧。
  这样 Coda 的模型目录（读到后保留一小时）不会因为一次没问到就整整一小时缺这一组。
- **Claude / Codex 何时换**：选模型只是记下（Coda 读模型目录时会把每个模型都选一遍，不该因此启动什么）；下一轮开始前，所选模型的服务与会话正在用的不同（换到另一个服务、或回到自己的），才把会话换过去。
- **Claude**：以 `resume` 新起一个 SDK 会话（还没说过话的会话用同一个会话 ID 新起），flag settings 的 `env` 设 `ANTHROPIC_BASE_URL`、
  `ANTHROPIC_AUTH_TOKEN`（服务的 Key，没有 Key 写 `none`）与 `ANTHROPIC_MODEL`、`ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL`、
  `CLAUDE_CODE_SUBAGENT_MODEL`（子 Agent、标题等后台调用也用这个模型）。运行机自己通往 API 的办法一样都不带过去：`ANTHROPIC_API_KEY`、
  `CLAUDE_CODE_OAUTH_TOKEN`、`ANTHROPIC_CUSTOM_HEADERS`、云服务商开关等置空，`apiKeyHelper` 置空（不然 API Key、helper 给的 Key 会作为 `x-api-key` 发给服务）。
  flag settings 高于运行机与项目的 settings，它们 `env` 里的同名变量盖不过它；换回 Claude 自己的模型时新起的会话不带这些，运行机的配置照旧。
  换回 Claude 自己的模型同样新起一个，不带这些；审批模式与推理强度沿用。还有后台任务、子 Agent 或定时唤醒没结束时，换到另一边的模型被拒绝（-32602），因为它们随原来的进程结束。
  新起的那个起不来（SDK 当场报错、初始化失败或超时），这一轮失败，会话随即结束（同 SDK 会话自己结束），Coda 下次再打开它。
- **Codex**：Codex 一个线程只绑一个模型 provider，换了 provider 就拒绝恢复。所以照 codex-acp 处理 ACP `providers/set`、`providers/disable` 的办法重启 app-server，
  把服务作为它 OpenAI 槽位的 gateway（`model_providers.custom-gateway`，`wire_api = "responses"`，Key 放在 `Authorization` 头），再把会话接上：
  自己的模型与服务之间换，provider 变了，把线程分叉（`thread/fork`）到新的上；两个服务之间是同一个 provider 名，直接 resume。会话号始终不变（`plugins/codex/agent/threads.mjs`）。两种都带着会话打开时的 Coda 会话指令与 MCP 服务器，app-server 里的后台命令按 codex-acp 原有的做法报为停止。
  换的过程中失败（重启的 app-server 起不来、分叉或 resume 失败）时这一轮失败，下一轮从重启起重新换（会话在哪个 provider 上由入口自己记：
  codex-acp 在接上会话之前就记下了 gateway，新 app-server 起不来时还留着已关闭的旧客户端，都不能拿来当换成了）。
  一句话都还没说的线程 Codex 没有写下来，接不上：先以第一条消息（前 80 字）为名 `thread/name/set` 把它写下，这也就成了会话标题（不再由 Codex 生成）。
  Codex 没有服务的模型的元数据，它为此发的「Model metadata … not found」与恢复时的「recorded with model …」提示不进会话。
- **OpenCode**：启动 `opencode acp` 前按接口从每个服务的「地址/models」列出模型，通过子进程的 `OPENCODE_CONFIG_CONTENT` 给每个服务加一个独立 Provider，
  ID 为 `coda-<插件>.<服务>`（如 `coda-magpie.openai`），模型 ID 为 `<Provider>/<模型>`，保留模型名里的斜杠。模型列表、选择与恢复由 OpenCode 原生处理，
  切模型不用重启；服务的标题作为 Provider 名。入口把 OpenCode 报给 Coda 的模型配置项按 Provider 分组（OpenCode 写作「Provider ID/模型名」，
  组内去掉前缀）：服务的组名是它完整的标题，OpenCode 自己的 Provider 各成一组，组名是 Provider ID（OpenCode 只报这个）；模型 ID 不变。Chat 用 `@ai-sdk/openai-compatible`，Responses 用 `@ai-sdk/openai`，Anthropic 用 `@ai-sdk/anthropic`，
  都是 OpenCode 自带的 SDK。Anthropic 请求模型列表用服务给的地址，生成请求的地址若未以 `/v1` 结尾则补上。
  Key 只用服务的；无 Key 时显式传 `none`，避免 SDK 回退到机器自己的环境变量凭据。接口不支持或 Key 文件读不到，就不添加那一个；列不出模型时同上沿用上次列出的，从没列出过的才不添加。其他的与原来的模型照旧。
  已有的 inline 配置支持 JSONC（注释、尾逗号），合并时保留用户自己的变量与字符串转义；服务生成片段中的 `{` 在 JSON 字符串内编码成 `\u007b`，
  防止模型 ID、标题等服务数据触发 OpenCode 的 `{env:…}` / `{file:…}` 展开。真正无效的配置仍明确报错。机器与项目的 Provider 启停限制也仍然有效。
  用户未加引号的布尔值、数字等变量节点在解析时暂用等长占位节点，合并后原样还原，由 OpenCode 自己展开；合并器不读取它们引用的环境变量或文件。
  `"provider":{env:VAR}` 也可由环境变量提供整个 Provider 对象：合并器只读取该对象的结构，结果放进子进程独有的变量，
  仍交给 OpenCode 做一次环境变量展开，再处理文件模板。原变量及其他配置入口保持不变；对象里的相对文件引用仍以原生会话目录为基准。
  `/models` 没有上下文与输出上限时暂用 32768 / 4096 tokens，
  服务给出 `context_length` / `max_output_tokens` 时用它们；不根据模型名猜测图片与推理能力。
  真 CLI 的本地验证（不使用实际模型服务与登录）：`OPENCODE_TEST_BINARY=/absolute/path/to/opencode node --test test/plugins/opencode/native.test.mjs`，
  覆盖三种接口的请求、服务与原生模型切换、进程重启后恢复，服务模型的变量模板、用户 JSONC 和 Provider 对象模板配置，以及主会话与子 Agent 里长短两种 `Retry-After`；
  原生子会话另覆盖过程与工具、审批归属、后台完成、独立停止和嵌套父子关系；四档权限模式覆盖模式目录与短名、切换后重启恢复，以及 `coda-safe` 拒绝改动与命令、`coda-manual` 在项目已有持久批准时仍询问且不带 `allow_always`、`coda-full` 自动放行。模型服务全由本地 HTTP fixture 提供。

### Claude 会话来源与订阅额度

Claude 插件启动 SDK 时固定传入 `CLAUDE_CODE_ENTRYPOINT=coda`，覆盖父进程继承的同名变量；新建、恢复会话及切换模型服务后的 SDK 进程都沿用这一标记。
这是针对上游 [SDK 入口消耗更多 5 小时订阅额度](https://github.com/anthropics/claude-code/issues/97074)的临时处理，额度仍以上游报告为准，不承诺固定节省比例。
该变量还参与 Claude Code 的功能分类；升级 SDK 时须复核审批、子 Agent 与后台任务的行为。更新插件后，新启动的会话进程才使用新标记。

### Agent 插件怎样支持缓存过期前压缩

什么时候压由 Coda 自带的会话生命周期插件统一判断（设置 `session.idleCompaction`，对所有 Agent 生效，规则见 Coda 的 docs/extensions/plugins.md「内置插件：会话生命周期」）。
Agent 插件不带自己的策略和开关。

**多数 Agent 什么都不用做**：命令列表里有 `/compact`、用量里报 `used`、压缩时报 `compaction_update` 的，由 Coda 在到点时直接发它的 `/compact`，时间与用量也由 Coda 补齐。
Codex、OpenCode 就是这样生效的，Kimi 也具备这些条件（未实测）。下面几种情况要插件处理：

- **有 `/compact` 但不报 `compaction_update`**：Coda 没法知道压没压成，`initialize` 的 `agentCapabilities._meta.coda` 里带 `compactCommand: false`，Coda 就不替用户发。现在是 Antigravity。
- **要支持借用，或两轮之间不收 `/compact` 提示**：声明专用接口，做下面三件事：
  - **声明**：`initialize` 的 `agentCapabilities._meta.coda` 里带 `compact: {}`。
  - **执行**：收到 `_coda/session/compact`（`{ sessionId }`，两轮之间也会发）就压缩。压完答 `{ compacted: true, before, after }`（前后的上下文 token 数）；
    会话没在运行、正在跑一轮、压缩失败或没压成，答 `{ compacted: false, reason }`。期间 Coda 发来的一轮排在它后面。过程照常用 `compaction_update` 上报。
  - **报数据**：每轮结束时在 `usage_update` 的 `_meta.coda` 里带 `lastRequestAt`（主线程最后一次请求模型的时刻；压缩那一轮不算）和
    `contextTokens`（那次请求带的上下文 token 数），压缩过的再带 `compactedAt`（最近一次压缩，不管是谁压的）。前两项缺一就不会提前压。

还没有生效的：Grok（不报 `used`）、Pi（命令列表里没有 `/compact`）、Antigravity。

专用接口目前只有 Claude 声明。它的做法：收到请求就往 SDK 的输入送一条 `/compact`，这一轮不归 Coda 的哪个 `session/prompt`，也不登记活动，命令输出不转成回复，期间插话回 `promptRequired`。
`usage_update` 的 `used` 取主线程最近一次请求的上下文量（含缓存读取与写入），压缩后取摘要留下的 token 数；不累加一轮中的多次请求，也不包含子 Agent 的上下文。
尚无上下文量时不显示窗口用量；`cost` 保留 SDK 报的累计费用估算。它还报 `cacheTtl`（`PT1H` 或 `PT5M`，从回复写缓存的明细看出），现在的规则一律按一小时算，不看它。

### Claude Ultracode

Ultracode 是 Claude Agent SDK 的会话设置 `ultracode`：每个任务都用动态工作流派多个子 Agent 完成，与推理强度无关。
入口用布尔配置项 `ultracode`（「Ultracode」）报告它，只在当前模型能开时出现（SDK `getSettings()` 的 `applied.ultracodeAvailable`），
开关经 `applyFlagSettings` 设给 SDK；改推理强度时同时带上 `ultracode`，不会把它关掉。打开后用量明显更大。

### Grok 审批模式

Grok 插件通过 ACP 提供原来的「自动审批」「全部放行」两个选项；新会话未选择时沿用运行机配置。
`session/set_mode` 转为 Grok 自己的界面使用的 `_x.ai/yolo_mode_changed` 通知，在原进程中切换，
不修改运行机配置。自动审批的判断、禁止规则与 hooks 都由 Grok 执行。
该通知已核对 Grok CLI 1.0.52，升级 CLI 时需复核。

### Codex 主动等待

Codex 调用 `clock.sleep` 时，会话底部显示一个后台等待项（例如「等待 2 小时」），等待结束后留在结束时的位置。
这次等待仍属于当前一轮；发送消息并选择「立即插话」可提前继续，停止会话会同时结束等待。
Codex 没有只取消单个 sleep 的接口，因此等待项不提供单独的停止按钮。正常结束、插话唤醒、整轮取消或失败都会了结等待，
子 Agent 的等待归它自己的会话。

### Codex 异步消息与提问

OpenAI 的模型目录给模型开了 `send_user_message_async` 与 `request_user_input_async`（不随 Codex 版本，本地设置关不掉）。
Codex 把每次调用报成一条 `delivery: "async"` 的完整 Agent 消息、提问另带 `questions`，不发增量；codex-acp 1.12.0 只从增量显示 Agent 消息，
插件打补丁接住它（适配器一变就启动失败）。Codex 的这一轮不等回答，回答之后作为新的用户消息到达它。

- **消息**：没有收到过增量的异步消息，把它的文字作为 Agent 消息显示。
- **提问**：文字照常作为 Agent 消息显示（Codex 把问题与选项写在里面，链接可以点开）；这次调用的全部问题再作为一张表单卡片，只用来收回答。
  字段同 Claude 的提问：第 i 题是必填字段 `q{i}`，标题是问题；有选项时单选，末尾多一项「其他（写在下面）」配可选字段 `q{i}_other`；没有选项时填文字。
- **这一轮**：卡片都有结果之前，Coda 的这一轮一直在进行，codex-acp 那次 `session/prompt` 的答复先不转给 Coda。
  回答作为用户消息交给 Codex，每题一行：「回答你的提问「<问题>」：<答案>」；用户取消或卡片被撤回，就说「用户没有回答「<问题>」」。
  宿主当场拒绝这张表单（回 `decline`，`_meta.coda.reason` 是非空文字，协议「宿主当场拒绝表单」）时，交给 Codex 的就是这段文字原文，只一条，不再逐题写；不带 reason 的 `decline` 照旧。
  用户随答案补充的说明和图片（表单声明 `_meta.coda.supplement: { "images": true }`）接在这段文字后面，同一条消息；模型不收图片时去掉图片重发。
  codex-acp 那次 prompt 还在跑时经插话（`idleBehavior: "promptRequired"`）加进去；回 `promptRequired` 或已经跑完，入口自己向 codex-acp 发 `session/prompt`，
  它的输出照常算在 Coda 的这一轮里，最后一次答复才结束这一轮。
- **等卡片时**：停止会话撤回没答的卡片（`$/cancel_request`），把取消转给 codex-acp，这一轮按取消结束；
  Codex 已停下时收到的插话作为下一次 `session/prompt` 跑、回 `injected`，仍算这一轮，卡片保留。
- **同步提问**（`request_user_input`，计划模式里用；`item/tool/requestUserInput`）：表单由 codex-acp 自己发，插件在它和 Coda 之间改写成与上面同样的样子
  （标题、补充说明声明、按 Codex 问的先后编号的字段 `q{i}` 与 `q{i}_other`、「其他（写在下面）」），去掉 codex-acp 加的 `None of the above` 选项和 `Additional answer or note` 字段；
  答案再改回 codex-acp 的字段，Codex 收到的和在它自己的终端里答的一样（选自填是 `None of the above` 加 `user_note: <文字>`）。
  补充说明和不答的原因都作为 `user_note: …` 放在最后一题的答案里。图片先经插话进到这一轮，插话有了结果才放行答案，所以两者在同一次模型请求里；
  模型不收图片时只少了图片。等卡片时停止，扣着的答案按取消处理。Codex 给 MCP 工具审批用的同名请求不改。

### Codex 没适配的东西

Codex 或 OpenAI 的服务端加了新东西（新的 item 类型、字段取值、通知，模型能用的新工具），入口不认识就会悄悄丢掉，谁也不知道。
codex 入口分三层，让这类情况在升级时或运行时被发现，经 `_coda/unrecognized`（协议[没适配的东西](https://github.com/coda-console/coda-protocol/blob/main/docs/agent-protocol.md#没适配的东西)）报给 Coda：

- **登记表与升级检查**：`agent/registry.json` 对锁定的 `@openai/codex` 的 app-server 协议，列出每种 ThreadItem 类型、agentMessage 的每个字段与
  `delivery`、`phase` 的每个取值、codex-acp 收到的每个服务端通知与服务端请求，各注明转给 Coda（`shown: true`）还是明确不显示，附一句原因。
  `scripts/check-codex-protocol.mjs` 用插件锁定的 Codex 跑 `codex app-server generate-json-schema --experimental`，有没登记的就失败并列出来。
  改动 codex 插件时，`npm test` 跑它（`test/plugins/codex/protocol.test.mjs`），所以升级 `@openai/codex` 的 PR 要先登记新东西。
  它要这个平台的 Codex 二进制：`@openai/codex` 的可选依赖，`install-plugins.mjs` 带 `--include=optional` 装上（CI 的 ubuntu x64 是 `@openai/codex-linux-x64`）；
  没装上就失败，并说明怎么装，不跳过。
- **运行时报告**：codex-acp 的补丁（适配器一变就启动失败）把到了却没登记的报上来。Coda 在握手里声明了 `_meta.coda.unrecognized` 才发，同一会话同一 `name` 只报一次。
  - 没登记的 item 类型，完成时报 `item:<类型>`：有 `text`、`message` 或 `summary` 文字的照样作为 Agent 消息显示，报 `lost: false`；显示不了的报 `lost: true`。
  - agentMessage 完成时有文字、没收到过增量，又不是已接住的 async：照样显示，报 `item:agentMessage.unstreamed`（`lost: false`）。这是「文字没送到 Coda」的通用兜底。
  - agentMessage 没登记的字段（有值时）与 `delivery`、`phase` 的取值，报 `lost: false`，文字照常显示。
  - 没登记的通知报 `notification:<方法>`（`lost: false`）；没登记的服务端请求报 `request:<方法>`（`lost: true`），照 codex-acp 原来的做法回 MethodNotFound。
- **工具清单对照**：codex-acp 开的线程（`thread/start`、`thread/resume`，答复里有 rollout 的 `path`）一轮结束后，读 rollout 里给模型的 `additional_tools`，
  按 `namespace.name`（托管的工具没有名字，按类型，如 `web_search`）对照 `agent/known-tools.json`，新出现的报 `tool:<namespace.name>`（`kind: tool`）。
  MCP 工具（`mcp__<服务器>`）是用户配的，不比。每个线程读到工具为止，读文件不挡开会话，也不挡这一轮。

升级 `@openai/codex` 时：

1. 跑 `node scripts/check-codex-protocol.mjs`（`npm test` 也跑），把列出的新东西登记进 `agent/registry.json`；要转给 Coda 的，先在入口补上。
2. 用新 Codex 跑一轮真实会话，看它的 rollout（`~/.codex/sessions/…`）里 `additional_tools` 的原生工具，把新的加进 `agent/known-tools.json`；入口专门接住的标「已适配」。
3. codex-acp 跟着变了，补丁对不上会启动失败，照新代码改补丁。

### Codex 权限默认值与 Coda 工具

从 codex 插件 1.9.0 起，未指定模式的会话默认「完全访问」（`agent-full-access`）：Codex 原生轮次使用
`approvalPolicy: never`、`dangerFullAccess`，不再叠加 Codex 自己的文件与网络沙箱或自动审核。
显式的 `INITIAL_AGENT_MODE`、Coda 保存或用户选择的模式仍优先；更新不强改已有会话的选择。
这遵循「Agent 与它委派的流程命令统一由 Coda 约束」的方向。风险是 Codex 自身不再提供第二层隔离，
实际能访问的文件、网络与执行命令取决于 Coda 的权限约束和运行机权限；离开 Coda 单独运行这个入口，也会得到该默认值。

另一个独立变化是：Coda 通过 ACP 注入的保留名 `coda`、使用当前 Node 和 `src/adapters/mcp-shim.mjs`
传输形状的 stdio MCP，设置 `default_tools_approval_mode = "approve"`。包括 `workflow_run` 发起批准卡在内的
Coda 工具调用直接到达 Coda，即使用户显式选了 Codex 自动审批模式，也不会先被 Codex 自动审核拦下。
放行的是发起请求，Coda 的命令约束、流程审批及必须本人答复的卡片照常执行；这不是批准所请求的命令。
其他 MCP 服务、同名 HTTP 服务，以及 codex-acp 去重时选用的已有原生配置服务不获得该例外。
风险是 Coda 工具不再经过 Codex 的额外风险判断，因此依赖可信 ACP 宿主保留 `coda` 名称并由 Coda 正确执行权限边界。

每台运行机在「设置 › 插件」更新 Codex 后，新启动的 Agent 进程才加载这些行为；正在运行的进程不变。
已有会话保存了人工／自动审批模式时仍沿用，需要改变的在会话里手动选择「完全访问」。
codex 插件 2.4.0（`engines.coda` 21）起另有真实人工审批模式 `manual`，见 `plugins/codex/README.md`。

### Codex 自动审核

Codex 在运行一条命令或工具调用之前，可能先让自动审核判断风险、决定放不放行（codex-acp 报成一个叫「Guardian Review」的工具调用）。
插件把审核结果报成被审核那条调用的一部分（Coda 协议的「工具调用的审核」，`_meta.coda.review`），不再单独算一步：
审核期间那条调用写「审核中」，没放行写「审核未通过」，放行的不另加标记；点开调用看审核结果、风险与理由。
审核在调用出现之前就开始的，插件先报出这条调用（等待中），codex-acp 随后报的就是对它的更新。审核结果里的授权程度不转交。

### Codex 速度

Codex 用普通 ACP 选择型配置项 `service-tier`（「速度」）报告速度，Coda 按通用 `configOptions` 展示和设置。
选项包含「标准」以及当前模型的 `serviceTiers`：`priority` 显示为「加速」，`ultrafast` 显示为「超高速」，其余档位保留原名与说明。
没有加速档位的模型不显示速度选项；可用档位取决于 Codex 返回的模型和账号能力，不按模型名字硬编码。
打开或恢复会话时沿用 Codex 报的实际档位；换模型时使用新模型的默认档位，调整推理强度保留速度。
下一轮将选中的档位传给 Codex，选择「标准」明确清除加速。

### Codex 账号与额度

多账号是 `codex` 自己的设置「多账号」（`codex.multipleAccounts`，默认关），不另装插件（原来的 `codex-accounts` 已并入 `codex` 2.0.0，商店不再列它）。
关着时用 Codex 原生登录与额度看板；打开后由 Codex 插件管理多个账号，关上后恢复原生登录。不需要预装账号管理器或 Python。

- 首次使用会把运行机 `$CODEX_HOME/auth.json`（默认 `~/.codex/auth.json`）里的 ChatGPT 登录导入，作为第一个
  普通受控账号并默认选用。原文件保留；之后的凭据、续期与选择都由插件维护，原登录文件后续变化不会替换受控账号。
  只有系统钥匙串里的凭据无法从文件导入，需要在插件中登录一次。
- 没有已有登录时，在「设置 › 环境」选运行机，展开 Codex，点「登录与账号管理」完成设备码登录。已有账号后，用「登录或更新账号」
  添加其他账号；登录同一身份会更新其凭据。添加第二个账号不会改变已选账号。
- 打开后「Codex」不再显示 Codex 自己的登录，只显示管理的账号（资源类型 `accounts`，标题同为「Codex」，同一账号在几台上合成一行）。原 Codex 登录入口也改为添加账号，
  避免建立另一套登录；没有「使用本机账号」。
- 每个账号支持选择（会话正在用的那一行写「正在使用」）、查看额度、使用完全重置和移除。选择在新会话和轮次交界处生效；移除已选账号后须重新选择或添加，
  会话不会回退到原登录。首次导入只发生一次，移除的账号不会再次被自动导入。

账号存放于 `CODA_PLUGIN_STATE/accounts/`（`accounts.json`、`selection.json`，每个账号 `accounts/<身份摘要>/auth.json`），目录权限 0700、文件权限 0600。
每个账号有独立的 `CODEX_HOME`，由插件依赖中的 Codex 执行设备码授权及 refresh-token 续期。
跨进程的每账号锁覆盖续期、额度读取、重新登录和移除，避免多个会话同时使用同一个轮换凭据。
会话的账号桥（`plugins/codex/agent/accounts.mjs`）直接调账号管理（`plugins/codex/scripts/manager.mjs`）拿 access token；refresh token 留在受控登录文件中。
登录存储与续期采用 [Codex 官方认证机制](https://learn.chatgpt.com/docs/auth#credential-storage)。

旧版的 `selection.json` 仍然识别：`native` 转为首次导入的账号；指向其他旧账号的选择保留，并提示重新登录该账号，
不会悄悄切换。

### Agent 的错误

Codex 插件在 ACP 出口把 codex-acp 错误 `data.message`、`data.details` 或字符串 `data` 中的原因补进标准 `error.message`，
详情裁掉两端空白并去重，错误码、请求 ID 与原始 `data` 保留。Coda 和其他 ACP 客户端直接显示 `message` 即可；
这层适配由插件维护，客户端无需理解 codex-acp 的内部错误格式。

Codex 的原生失败统一以 ACP 错误结束，包括只有 `turn/completed.failed` 而没有单独错误通知的情况。
插件将服务端内部错误、5xx、响应流中断、模型容量不足，以及已知的 `model '…' is not enabled in rustponsesapi` 报成
`error.data._meta.coda.failure: {kind: "service_unavailable", input: "accepted"}`。新轮请求明确被拒绝、只给
`Internal error` 时按临时故障报告 `input: "not_accepted"`；这表示允许有限重试，不表示已确定历史故障根因。
额度耗尽 `usageLimitExceeded` 单独报 `failure.kind: "quota_exhausted"`；上下文限制、参数、配置或沙箱错误不带此标记。
ChatGPT 登录的令牌刷新彻底失败（正文以 `Your access token could not be refreshed` 开头并含 `sign in again`：刷新令牌过期、已被使用、被撤销，或已登出、换了账号；这是 Codex 二进制里 `RefreshTokenFailedReason` 的文案）
报 `failure: {kind: "auth_required", login: "ChatGPT 账号"}`，仍是 -32603 的执行错误。`unauthorized` 类别和单独的 401、403 也可能是 API key 错或权限不足，重新登录解决不了，不带此标记。
带 HTTP 429 的 `httpConnectionFailed`（消息形如 `unexpected status 429 Too Many Requests: <响应体>, url: …`）按响应体区分：
含 `insufficient_quota`、`quota_exceeded`、`usage_limit_reached` 或「exceeded your current quota」「hit your usage limit」这些提供方自己的额度用词才报 `quota_exhausted`，
其余按限流报 `service_unavailable`，正文里的「try again in 1m30.5s」写进 `retryAfterMs`（没有就不带）。401、403 与其他状态码照旧。
Codex 仅从本次错误的 `additionalDetails`、`message`、`details` 或外层错误正文提取重置时间：JSON（也认嵌在 HTTP 失败消息里的响应体）的 `error.resets_at`（有效 Unix 秒），
或 `try again at` / `resets at` / `resets` 后明确带 `Z` 的 ISO 8601 时间；取到就写 UTC `failure.resetAt`，可读正文中的这些 ISO 时间改写为 `<t:…>`。
未给时间、只有相对时间或没有时区时不写。`account/rateLimits/read` 是账号级快照，可能含多个模型额度池，
失败未指出阻断本轮的额度池，因此不从该快照推断重置时间，也不另开连接查询。
Coda 对接时，`backend/test/codex-errors.test.mjs` 中 `usageLimitExceeded` 原先预期的 `unknown` 应改为 `quota_exhausted`；没有时间仍属额度不足。
插件不做退避或重新发送；Coda 按通用协议统一退避，客户端只支持 ACP 时仍能读到完整错误。

Kimi 2.1.1 会把五小时额度耗尽（`403 You've reached your 5-hour usage limit.`）误报为 ACP `auth_required`。
Kimi 插件在 `session/prompt` 的回执中将这条已知错误改为普通执行错误（-32603），在标准 `error.message` 中保留服务端完整原因，
同时按[执行失败协议](https://github.com/coda-console/coda-protocol/blob/main/docs/agent-protocol.md#执行失败)报告 `error.data._meta.coda.failure: {kind: "quota_exhausted"}`。
Coda 按这个通用类别显示「额度不足」，不触发服务故障重试；其他 ACP 客户端仍能读取完整原因。
插件不推算额度重置时间；其他认证失败、403、短时限流与普通错误原样保留。
Kimi 2.1.1 的 ACP 把失败的一轮（包括现在以 429 报的五小时额度耗尽）答成 `end_turn`，错误只记在它主 wire 的 `turn.ended` 里。
插件在交出 `session/prompt` 的回执前读到这一轮以 `failed` 结束，就改答 -32603，`error.message` 是这一轮的错误原文；
Kimi 自己归为 `APIProviderQuotaExhaustedError`（如 `429 You've reached your weekly (7-day) usage limit.`）的另报 `quota_exhausted`（原文没有确切恢复时间，不带 `resetAt`）；
`APIProviderOverloadedError`、状态码 500–599、状态码 429 的非额度限流（`APIProviderRateLimitError`），以及连接失败与超时（`APIConnectionError`、`APITimeoutError`，错误码 `provider.connection_error`）
另报 `service_unavailable`、`input: accepted`（Kimi 自己已重试过才结束这一轮；错误里没有等待时间，不带 `retryAfterMs`）；Kimi 自己的错误码 `auth.login_required`（它的 OAuth 提供方令牌刷新失败，`OAuthUnauthorizedError`，这是 Kimi 二进制里的定义）报 `auth_required`、`login: "Kimi Code OAuth"`，是 -32603 的执行错误。Kimi 的 ACP 对这样结束的一轮回的是 -32000（`Authentication required: …`，不带错误码，与握手阶段的「未登录」同形），
插件按这一轮 wire 里记的 `auth.login_required` 改回 -32603 并保留这一轮的原文；没有这一轮记录的 -32000（如发出前就被拒）原样转出；
`provider.auth_error`、401、403 等可能是 key 错或权限不足，重新登录解决不了，仍不带类别；其他失败（上下文、请求无效）不带类别。被过滤的回复 Kimi 已答 `refusal`，不改。
Kimi 在一轮失败后暂停 goal，goal 的定时随之以 `failed` 结束，说明是那一轮的原因，额度耗尽时标题为「额度不足」。
`CODA_DISABLE_RUNTIME_PATCHES=kimi` 关闭这层适配。

### 升级 Agent 的 CLI 与 SDK

Codex 会话、资源与登录用的 Codex CLI 就是 `codex` 插件依赖的 `@openai/codex`；Claude 的是 `claude` 插件依赖的
`@anthropic-ai/claude-agent-sdk`。插件按包名从自己的依赖里找它们，Coda 不另给路径。升级就是改这两个版本：
Dependabot（`.github/dependabot.yml`）每周为它们各开一个 PR，连同 `package-lock.json` 一起改；合并后在 Coda「设置 › 插件」
对该插件点「检查更新」（默认自动更新的各台 Coda 自己会取到）。升 `@openai/codex` 时 codex-acp 经 `overrides` 跟着用新版本；合并前用真实会话跑一轮。
升 `@openai/codex` 还要登记新 Codex 带来的东西，见 [Codex 没适配的东西](#codex-没适配的东西)。
升 `@anthropic-ai/claude-agent-sdk` 要先把新 SDK 的消息类型与内容块登记进 `plugins/claude/agent/registry.mjs`，`npm test` 里的升级检查会列出没登记的，
见 [plugins/claude/README.md](plugins/claude/README.md)「认不出的东西」。
升它还要跑 `node plugins/claude/scripts/generate-model-catalog.mjs` 更新随插件打包的型号名单（同一份 README「升级 SDK 时」）。

## 在 Coda 里安装

「设置 › 插件 › 从仓库添加…」：

1. **仓库**填 `coda-console/coda-plugins`（或 `https://github.com/coda-console/coda-plugins`）；**版本**留空是默认分支，也可以填分支、标签或完整的提交号。
2. **读取**：Coda 拉取那个提交，把仓库根与两层以内 `package.json` 带 `contributes` 的目录各列成一个插件——这个仓库里是 `plugins/` 下的各个插件。已装的外部插件（如商店里装的 `@coda-console/<id>`）可以用这里的同名插件替换；Coda 真正自带的插件（Coda 资源目录里的那些）的 ID 外部不能占用，装不了同名的。
3. 选一个，确认里逐条列出它会运行的命令（Agent 的 `command`、资源的记录命令与 `act` 等命令），确认就是批准：这些命令以你的账户在空间里每台机器上运行，Coda 不做隔离，只装你信任的来源。

**Coda 只认提交**：安装时钉在读取到的那个提交上，每台机器各自取同一个提交。「检查更新」用记下的仓库与版本再读一次，提交变了才有更新；
上一个提交留着，可以回退。清单里的 `version` 只作显示，不参与比较——改了行为就把它加一，方便人看。这个仓库不打标签、不发 release；发 npm 的方式见下面的「npm 发布」。

自己的插件可以放在自己的仓库里（单插件仓库让仓库根就是插件目录），在自己的 Mac 上试的时候，仓库填本机仓库的绝对路径即可：Coda 读的是**提交**，没提交的改动它看不到。

## 写一个插件

插件是一个目录，清单是它的 `package.json`。写完用 Coda 宿主检查：`coda plugin check <插件目录>`（或 MCP 工具 `plugin_check`），见下面的「校验」。
目录名就是插件 ID（小写字母开头，小写字母、数字和 `-`，至多 40 个字符）。可以照 `plugins/` 下现成的插件写：Agent 看 `plugins/cursor`，带资源记录的看 `plugins/claude`。

**清单**（`package.json`）

- `name` 是包名；另写 `id` 时以它为 Coda 插件 ID，否则以 `name` 为 ID。ID 只能用小写字母、数字和 `-`，以字母开头，至多 40 个字符。
  本仓库的包名是 `@coda-console/<id>`，设置名与 Agent ID 仍使用原来的插件 ID。可以与已装的外部插件同名（用别的来源替换它）；不能与 Coda 自带的插件（Coda 资源目录里的那些）同名：这是安装时的规矩，Coda 拒绝装与自带插件同 ID 的外部插件。`coda plugin check` 不因同 ID 判失败，`manifest.name` 只提示一句「Coda 也自带这个 ID」。
- `displayName`、`description`、`version` 显示在安装确认与插件页。
- `contributes` 只能有 Coda 认识的贡献：`agents`、`records`、`protocolImplementations`、`configuration`、`capabilities`、`instructions`、`extensionPoints`、`extensions`、`commands`、`services`、`setup`；读不懂的键一律报错，不会被悄悄忽略。
- `setup` 是插件的设置动作：`{ "command": "…" }`，一行、不超过 4000 字（与资源命令同样的规则），没有别的键。

安装或更新插件时，插件自身的文件合计不超过 100 MiB。Git 按提交中的插件目录算，npm 按包解开后的文件算。另装的依赖不计入。

**从仓库安装的限制**：带 npm 依赖（`dependencies`、`optionalDependencies`）就要把 `package-lock.json` 一起提交，Coda 在插件的版本目录里
`npm ci`（较早的 Coda 不收带 npm 依赖的插件）；不能有符号链接或子模块；不要提交 `node_modules`；
目录名只用字母、数字和 `._-`，在仓库根下两层以内。

**Agent**（`contributes.agents`，例子见 `plugins/cursor/package.json`）

| 字段 | 内容 |
| --- | --- |
| `id` | Agent ID：小写字母、数字和 `-`，以字母开头，至多 40 个字符；会话按它存，所有插件里不能重复（不能用 `codex`、`claude`、`claude-sdk`、`kimi`、`grok`、`opencode`） |
| `displayName` | 显示名，一行，不超过 40 字 |
| `icon` | `light`：插件目录里的 PDF，不超过 32 KiB；可选 `dark`；`template: true` 表示单色、随文字着色。画布按 256 px 出（iOS 按 96 pt 光栅化、只缩不放） |
| `command` | 启动命令，一行，`sh -c` 运行，以 `exec` 开头，进程就是 Agent 本身 |
| `modes` | 可省：`title`、`unset`、`note` 是模式选择的标题与说明；`manual`、`auto`、`full` 是这个 Agent 的「人工审批」「自动审批」「全部放行」各是哪个 ACP 模式（`null` 表示没有这一档），`safe` 是只读、规划等安全模式的 ID 列表，`default` 是 ACP 没报当前模式时相当于哪一档，取值 `"safe"`、`"manual"`、`"auto"`、`"full"` 或 `null`。`engines.coda` ≥ 21 必须声明 `modes`，且 `manual`、`auto`、`full` 三键都要显式写出（可为 `null`）；非空的档位 ID 之间、以及它们与 `safe` 之间不得重复 |
| `skillsDir`、`configFiles`、`setupHint` | 可省：Agent 在工作副本里找 skills 的目录；它读模型列表的配置文件（变了 Coda 重读，也可以写目录；相对路径在会话目录和各级父目录里找，找到的目录单独读。会改变模型的目录级配置都要写上，没写的会用上别的目录读到的模型）；用不了时给用户的一句话 |

Agent 进程的环境是会话的环境再加插件进程的那组变量（资源的记录命令与 act 命令、放在会话 `PATH` 上的命令也一样；继承来的同名变量先去掉，一个插件的进程拿不到别的插件的）：
`CODA_NODE`（Coda 后端自己的 Node，插件自带的入口用它运行，不在 Agent 的 `PATH` 上）、`CODA_PLUGIN_PATH`（插件目录，从仓库装的是它钉住的版本目录）、
`CODA_PLUGIN_STATE`（插件在这台机器上的状态目录，跨会话、跨版本保留）、`CODA_PLUGIN_SETTINGS`（插件设置的 JSON）、
`CODA_PLUGIN_EXTENSIONS`（别的插件接在它扩展点上的东西，没有就不设）、`CODA_PLUGIN_DEPENDENCIES`（它依赖的插件的目录，没有就不设）、
`CODA_ARBITER`（`1`：这是它所在实例自己的正式后端；动本机共享的东西前看它）。
插件自带的入口只能用插件目录里的代码、Node 自带的模块与清单里声明的 npm 依赖。

照 [接入协议](https://github.com/coda-console/coda-protocol/blob/main/docs/agent-protocol.md) 实现，另外几条容易漏的：

- 标准输出只写 JSON-RPC，一行一条；日志写标准错误（Coda 不读它）。请求 ID 是字符串。
- 原生接受会话指令的 Agent 在 `initialize` 声明 `agentCapabilities.sessionCapabilities.systemPrompt: {}`，让 `session/new`、`session/load` 的
  `systemPrompt`（`append` 模式）在第一轮之前生效。没有原生入口的不要声明：Coda 后端会在新会话第一次非斜杠命令的 `session/prompt` 中，
  把指令作为单独的文本块放在用户输入前面；`session/load` 不再送，插件不用处理。
- 插话可选：在 `initialize` 结果顶层声明 `_meta.steering.supported: true`，就要处理 `_session/steering`：一轮进行中回 `injected`，
  这一轮已经结束回 `promptRequired`（`reason: "noRunningTurn"`），且不自己另开一轮。
- `session/new` 要报当前模型：`configOptions` 里 `category: "model"` 的那一项的 `currentValue`（或 `models.currentModelId`）。Coda 每轮开始前核对，没有就不发这一轮。
- 没登录时在 `initialize`、`session/new` 或 `session/load` 回 -32000，Coda 提示用户去登录。
- `session/cancel` 后 30 秒内结束这一轮（`stopReason: "cancelled"`），否则 Coda 关掉它的进程组。
- Coda 关会话是对 Agent 的进程组发 SIGTERM，0.8 秒后 SIGKILL：收到 SIGTERM 要尽快退出。
- 一轮之外的审批与提问 Coda 一律拒绝，除非正有活动在 `handling`（那是一轮自主轮次）。

**资源**（`coda/resource@1`，例子见 `plugins/claude`）：插件写资源记录，资源页展示状态和用量。登录、安装与资源按钮都在「设置 › 环境」的对应插件中。清单里两处：
`contributes.records` 里 `{ "kind": "coda/resource@1", "command": "scripts/resource.mjs" }`（可选 `every`，不短于 `PT1M`，按周期重跑），
`contributes.protocolImplementations` 里 `{ "kind": "coda/resource@1", "commands": { "act": "scripts/act.mjs" } }`（`act`、`sign-in`、`install` 有哪个写哪个）。
`contributes.resources`、`contributes.panels` 已退役：清单里还写着的插件，Coda 判「需要更新」，`coda plugin check` 报 `manifest.retired`。

- **记录命令**：Coda 以插件身份在插件目录里运行它（`{}` 在标准输入，`CODA_RECORD_KIND`，30 秒），标准输出是这个插件在这台机器上这一类的整组记录
  `[{ key, spec }]`，每条不超过 64 KiB，key 不重复；`spec.type` 等于 `key`，`spec.title`（类型名，如「CPU」「Claude」：资源页上只写它，不写插件）与 `spec.resources`，至多 50 个资源。
  命令失败（非零退出，原因写在标准错误的最后一行）时 Coda 保留上一份记录，资源页写「更新失败：原因」。
- **资源**：

| 字段 | 内容 |
| --- | --- |
| `name` | 可省：资源的名字（账号、磁盘、设备），一行不超过 80 字；类型只有一个资源时不写 |
| `identity` | 可省：它是哪个外部身份（如 `codex:<哈希>`）：几台机器、几个插件说同一个身份时资源页只显示一行 |
| `values` | 必写，至多 8 个读数，每个可选 `label`（只有一个读数时不写）、`value`、`fraction`（0–1，**还剩多少**，不知道就不写）、`time`（ISO 8601，如额度何时恢复），`value` 与 `fraction` 至少有一个 |
| `error` | 可省：哪里不对，一行不超过 80 字 |
| `buttons` | 必写，至多 8 个按钮，每个 `label` 和 `action`（调 `act` 操作）、`view`（插件的视图）或 `url`（`https://` 网页）之一，可选 `args`（序列化后不超过 4096 字节）、`disabled`、`confirm` |

`name` 与 `values` 至少有一个。没有副标题、说明行或整段文字：资源页上只有类型名、名字、读数与状态，要说明的写进插件自己的文档或视图。
- **`act` 命令**：点按钮（并确认）后 Coda 运行它，`{ action, args }` 在标准输入里，至多 10 分钟；成功就在标准输出写 `{}`，失败退出 1、原因写在标准错误的最后一行；不认识的动作要让调用失败。
- 命令的环境是后端的环境（不带会话 ID）加上插件进程的那组变量（同上），`PATH` 最前面是 Coda 后端的 `node`；`CODA_GROUPS_STATE` 是这一刻这个后端各并发组的占用与排队（`{now, groups}`）。

## 插件页面：用页面库写（试行）

这一套还在试行，写法与文件名还会改。页面用 TSX 写，画面与读写交给 Coda App 自带的页面库（`coda/view`）；App 太旧（没有页面库，或页面库里缺这一页导入的名字）时，打开页面会提示更新 App。

**写**：在 `plugins/<id>/view/` 放 `<名字>.page.tsx`，清单里视图的入口写 `view/<名字>.html`。

- 只能导入 `coda/view`、`react`、`react/jsx-runtime` 和同目录的文件；React 与页面库不打进插件。
- 样式写在同目录的 `<名字>.css`，不在代码里导入。
- 页面跑在没有来源的沙箱里：不能联网，没有 `localStorage`。
- 清单的 `files` 里加 `"!view/*.page.tsx"`、`"!view/*.preview.ts"`，页面源文件与假数据不进 npm 包；页面拆成几个文件时写 `"!view/*.tsx"`、`"!view/*.ts"`。

**编**：产物是同目录的 `<名字>.html` 与 `<名字>.js`，提交进仓库，不手改。

```sh
npm run build:views    # 编译，按 scripts/view-kit/v1/view.d.ts 检查类型（还没有副本时跳过）
npm run watch:views    # 改了就重编
npm run check:views    # 不写文件：产物过期或类型不对就失败；check-plugins.mjs 也跑这一项
```

**预览**：假数据写在 `view/<名字>.preview.ts`，默认导出下面这样的对象。页面在第一台机器上；记录按持有机区分，不写 `owner` 的归它；`operations` 里的函数用第三个参数的 `write(record, spec)` / `remove(record)` 改记录：

```ts
export default {
  machines: [{ id: "m1", name: "Mac Studio" }],
  records: [{ kind: "demo/source@1", id: "cpu", spec: { name: "处理器占用", on: true } }],
  operations: {
    "demo/source@1": { toggle: (record, input, fake) => fake.write(record, { on: !record.spec.on }) },
  },
};
```

```sh
npm run preview:view -- <插件 id>[/<名字>]   # 打印本机地址；只编这一页；它、它的依赖和 view/ 里的静态资源改了自动刷新
```

外框勾上「断线」后，页面的断线提示要满 5 秒才出现。「旁边有输入框」决定页面有没有「问 Agent」，「放进输入框会失败」看失败的样子；放进去过一次以后，可以点回那一条，或点回一条已删掉的看「没找到」。

**测**：`test/helpers/view-page.mjs` 的 `openView(t, 'plugins/<id>/view/<名字>.js', coda)` 在 jsdom 里跑编译产物和真的页面库，`coda` 是测试自己给的假桥；例子见 `test/plugins/metrics-view.test.mjs`，写法的例子见 `plugins/metrics/view/`。

页面库的副本在 `scripts/view-kit/v1/`，用 `npm run sync:view-kit -- <client 仓目录>` 更新，只供类型检查、测试与预览；每个文件的 sha256 记在 `scripts/view-kit/lock.json`。还没有副本时不能预览。

## npm 发布

`plugins/*` 各自发布为公开 npm 包；仓库根是私有的测试根（`coda-plugins`），不发布；包名带 scope，插件 ID 单独写在清单的 `id`。
`repository.directory` 指向插件所在目录。Coda 必须先支持清单的 `id`，才能从改名后的仓库或 npm 读取这些插件。
插件在仓库里的锁文件仍供 Git 来源安装与本仓库测试使用；npm 包不带 `package-lock.json`，从 npm 安装时按依赖声明解析；observe 另带 `npm-shrinkwrap.json`（锁住三个平台子包的完整性摘要）：发到 npm 的包里只带它，从 npm 安装时按它解析。observe 同时有两份锁：`scripts/install-plugins.mjs` 以 `package-lock.json` 的存在来发现要安装的插件，而两份锁同时存在时 `npm ci` 优先读 `npm-shrinkwrap.json`；两份锁可能分别在不同路径上生效，所以 `scripts/check-plugins.mjs` 要求它们逐项一致。

合入 main 或手动发起时，`.github/workflows/publish.yml` 串行排队，先查 npm 上还缺哪些版本。有包要发时，全量 CI 与包内容检查并行，两者都通过才在 main 上逐包发布。
空清单不打包、不发布。仅当 main 推送对应的本仓 PR 首次运行 CI 就成功、全部分片通过，且测试合并提交的文件树与 main 一致时，才省去这轮全量 CI。手动触发、计划失败、直接推送或无法确认检查结果时照跑全量。
只有发布步骤有 `id-token: write`，由 GitHub 托管运行机通过 npm Trusted Publishing 鉴权并生成 provenance，不配置 npm 写令牌。
`package.json` 带 `"private": true` 的包不发布：不进 `--emit-plan`、`--dry-run`、`--bootstrap` 与真正的发布，也不要求公开包名（清单校验与版本校验照常）。查询 registry 失败会停下，只有明确的 404 才按未发布处理；已发布的版本跳过；`npm publish` 被拒绝、且 npm 说明该版本已存在时（如刚发的版本 registry 还读不到）也当作已发布，接着发后面的包，其他失败仍停下。修复失败后可重新运行同一个工作流。

首次接入（或新增包）由组织维护者执行，要求 npm 11.15.0 以上、账号已启用 2FA，并有对应包的写权限：

```sh
npm login
node scripts/publish-npm.mjs --dry-run   # 检查所有包实际会打入哪些文件，不发布（先执行 node scripts/stage-observe-vm.mjs 和 node scripts/stage-nocturne.mjs 暂存平台制品）
node scripts/publish-npm.mjs --bootstrap
gh workflow run publish.yml --repo coda-console/coda-plugins --ref main
```

先让 `publish.yml` 合入 main，再运行 bootstrap。它只给 npm 上还不存在的包发布 `0.0.0` 占位版（`bootstrap` 标签），
逐包配置 GitHub 仓库 `coda-console/coda-plugins`、流程文件 `publish.yml`、允许 `npm publish`、不指定 environment。
已有可信发布配置会显示出来供维护者核对，不自动覆盖。首次 2FA 验证可选择五分钟内不再询问，包与包之间停两秒以免限流。
配置后立即发起上述 GitHub 工作流：npm 要求新配置在两天内完成第一次成功发布，由 CI 发布仓库里的实际版本并验证信任关系。
npm 包设置里的 Publishing access 保持 npm 的默认设置，不另行收紧；CI 经 OIDC 发布，不配置 npm 写令牌。

### observe 的 VictoriaMetrics 子包（纯 npm 包）

`plugins/observe-vm-darwin-arm64`、`observe-vm-linux-x64`、`observe-vm-linux-arm64` 是 observe 插件以 `optionalDependencies` 引用的三个平台子包，只装 VictoriaMetrics 单机社区版的上游官方二进制与 `LICENSE`。
它们**不是 Coda 插件**：没有 `contributes`，`scripts/check-plugins.mjs` 不按插件规则校验，只核对它们自己的清单约定（名字、版本、`os` / `cpu`、`files` 白名单、不带脚本与依赖）。

- 上游版本、资产名、字节数、SHA-256 与归档内成员名钉在 `scripts/observe-vm-lock.json`，三个包共用；二进制不进仓（`.gitignore` 忽略 `bin/` 与 `LICENSE`）。
- `node scripts/stage-observe-vm.mjs [<平台> …]` 按锁定表下载、核对大小与 SHA-256、解出二进制并设可执行位、放入 `LICENSE`；任何一项不符就失败，不写文件。`publish.yml` 先由 `plan` job 用 `node scripts/publish-npm.mjs --emit-plan` 算出本次要发的包与版本（npm 上还没有的那些），`archives` 与 `publish` 两个 job 共用这份清单：各自运行 `stage-observe-vm.mjs --pending <清单>`，再把清单写成文件交给 `publish-npm.mjs --plan <文件>`（job 之间不共享文件）。带 `--plan` 时 `--dry-run` 和真正发布只处理清单里的包，执行时不再查 registry 决定发哪些，所以不会出现「plan 时已发布、执行时又查到 404」而去检查或发布没暂存过的 VM 子包。清单里有 VM 子包才下载那个平台的归档与 LICENSE，没有就一个字节都不下载，所以只升普通插件版本的发布不依赖上游下载地址。
- `publish-npm.mjs` 对这三个包在 `--dry-run` 和真正发布前都核对打包清单：有二进制且带可执行位、有 `LICENSE`、`os` / `cpu` 正确、没有多余文件；不带 `--plan` 单独跑 `--dry-run --package <VM 子包>` 时，不管 registry 上有没有这个版本，都照常检查本地打包内容，本地没暂存二进制就失败。
- 子包的 npm 版本是独立编号，从 `1.0.0` 起单调递增，与上游版本无关；上游版本只记在锁定表里。换上游版本（先核对发布页的最新稳定版，摘要取自资产的 sha256）、重新打包都只是递增 npm 版本，不会撞上已发布的版本号。锁定表里的上游版本、LICENSE 或某个平台的条目变了，`scripts/check-versions.mjs` 要求对应子包的 npm 版本同时升（上游版本或 LICENSE 变了是三个都要升）。细则见各包的 README。

**首发步骤**。新名字有四个：`@coda-console/observe-vm-darwin-arm64`、`@coda-console/observe-vm-linux-x64`、`@coda-console/observe-vm-linux-arm64`，以及 `@coda-console/observe`（已接上三个子包、去掉了 `private` 门槛，合入 main 后照下面第 2 步占位）。占位与可信发布配置要逐个做，但发布只想整批跑一次，所以用 npm-admin 流程（`workflow_run`，`.coda/workflows/npm-admin.bpmn`）的两个模式配合：

1. 包目录先合入 main（`bootstrap` 与 `verify` 都按 main 上 `plugins/` 的清单与版本工作）。合入时 `publish.yml` 的 push 运行会在这些还没有 npm 名字的包上失败，属预期；`plugins/` 里排在它们之后的包这一轮没发出去，等第 3 步的整批发布一并补上。
2. 对每个新名字各跑一次 `mode=bootstrap defer=true package=<名字>`：发 `0.0.0` 占位、配置可信发布，到此为止，不触发发布也不核验。`defer` 只接受留空、`true`、`false`，且 `true` 只配 `bootstrap`；别的值（如拼错的 `tru`）在预检就失败，此时 npm 上什么都还没写。顺序：`observe-vm-darwin-arm64`、`observe-vm-linux-x64`、`observe-vm-linux-arm64`，`@coda-console/observe` 排在三个子包之后（它的包目录已在 main）。
3. 所有要首发的名字都占位后，对每个名字各跑一次 `mode=verify package=<名字>`：第一个会触发（或复用 main 当前 HEAD 上进行中的）`publish.yml`，一次发布全部缺失的版本；其余的发现版本已上线，只核验 SHA-1 与 provenance。`verify` 不登录 npm。
4. 第 2 步的新配置须在两天内完成第一次成功发布（npm 的限制），第 3 步要赶在这个窗口内。

核验时本机装不了的平台包（例如在 Mac 上核验 Linux 子包）不跑 `npm install`，改用 `npm view <名>@<版本> dist.integrity os cpu --json` 与 registry 的版本文档比对完整性摘要与 `os` / `cpu`。
三个子包已发布（`1.0.0`），observe 的 `npm-shrinkwrap.json` 与 `package-lock.json` 已锁住它们的完整性摘要；现在只剩 `@coda-console/observe` 本身：对它做第 2、3 步（占位、可信发布配置，再整批发布）。

## 校验

在 Coda 宿主用 `coda plugin check <插件目录>` 做只读静态预检，在 Coda 会话里也可调用 MCP 工具 `plugin_check`。预检覆盖清单、贡献点、来源与锁文件、BPMN、本机冲突和最低 `engines.coda` API Level。

开发期动态试跑用仓库脚本：

```sh
node scripts/check-plugin-runtime.mjs <插件目录> [--module] [--resources] [--agent] [--live] [--sealed]
```

| 选项 | 检查内容 |
| --- | --- |
| `--module` | 试跑模块的 `activate` / `deactivate` |
| `--resources` | 执行资源记录命令，输出照协议校验 |
| `--agent` | 试跑 Agent 握手和退出，所需 CLI 由插件清单指定 |
| `--live` | 手动运行真实模型轮次，需要登录，可用 `--prompt` 指定提示词 |
| `--sealed` | 在净室检查封装和隔离入口，用回环模型与 MCP 夹具核验权限边界、工具、图片、取消和冷恢复，无需登录或配额 |

在本仓根目录运行 `node scripts/check-plugin-runtime.mjs --sealed` 可一次检查 Codex、Claude 和 Antigravity。封装入口和无 `workspace` 隔离入口的 `sealed.slash` 检查首投、多行上下文和冷恢复时斜杠命令、路径与同行图片是否原样抵达模型，同时检查原生命令表和技能展开。

`--sealed` 对隔离入口（`isolated`，经 HTTP 接具名服务）另有两项必选 MCP 就绪检查，规则为 `sealed.mcp.readiness`：具名服务 `coda-fixture` 的首次 `initialize` 和首次 `tools/list` 各返回一次 503、首个成功的 `tools/list` 延迟返回，Agent 要重试，且首个模型请求须在它列出之后发出，同时带 `workspace` 与 `named_probe` 工具并真能调通；再起一个同样戴代理陷阱和 Seatbelt 审计的子检查（报告里的 `<id> (isolated outage)`），让 `coda-fixture` 持续 503（环境变量 `CODA_MCP_RETRY_BUDGET_MS=1000` 把重试预算缩到 1 秒；整个子检查另有总截止时间，默认 10 秒，`CODA_SEALED_OUTAGE_TIMEOUT_MS` 可改，到期没拒绝就判失败，进程组和外联审计照常收尾），Agent 必须真的请求过它，且在向模型发出任何请求之前（以模型路由收到请求的那一刻、读请求体之前的到达计数为准），让 `initialize` 或 `session/new` 返回 `error.data` 为 `{code: "service_unavailable", effects: "none"}` 的错误，或让首个 `session/prompt` 返回 `error.data._meta.coda.failure` 为 `{kind: "service_unavailable", input: "not_accepted"}` 的错误；静默少挂服务、只带 `workspace` 工具开轮、不碰具名服务就卡住都判失败。

`--agent-id` 可筛选 Agent，`--json` 输出分项报告。`--live` 含 `--agent`，与 `--sealed` 互斥。无法用夹具驱动的模型层记为「未验证」，动态检查有失败或未验证项时退出 1。

插件自己的测试用协议包 `@coda-console/protocol` 的出口，不必另装检查包：

- 公开类型：`@coda-console/protocol/types`。
- 资源记录命令的输出：`resourceRecordsProblem(输出)`（`@coda-console/protocol/validate`）返回 `null` 或哪里不对；记录命令自己怎么跑由插件的测试起进程，输出交它判。
- 清单与流程：`manifestProblem`（`@coda-console/protocol/validate`）、`workflowProblem`（`@coda-console/protocol/workflow`）。

记录命令读不到数据时的规则：Coda 在命令失败（非零退出）时保留上一份记录、资源页显示「更新失败：原因」，所以只有「重新登录才能恢复」的错才打印带 `error` 和 `signIn` 的记录（凭据缺失、过期、无效，认证文件读不了或内容坏了；有登录却没有 CLI 也算，登录入口会装它）；没登录、没账号不是错，照常打印有效记录、带 `signIn`；其余读失败（网络、超时、5xx、响应读不懂、本地登记损坏、查询失败）一律以非零退出，原因写在标准错误的最后一行，不要打印一条只有错误的记录去顶掉上一份好读数。

CI 另用仓库脚本做清单和工作流的静态校验：

```sh
node scripts/check-plugins.mjs   # plugins/* 的 package.json 对协议 schema，.coda/workflows、.coda/capabilities 的 BPMN 对 Coda 的流程方言
```

通过退出 0；有问题逐条打印「文件：原因」并退出 1。

## 开发

本地按需选用以下命令。

```sh
npm ci
node scripts/install-plugins.mjs          # 在每个带 package-lock.json 的插件目录里 npm ci（照 Coda 装版本目录的参数）
npm test                                  # 只跑本次改动涉及的测试
node scripts/check-plugins.mjs            # 静态校验清单与工作流
npm run check:page-writes                 # 插件页面不走协议操作的写动作只许减少
```

`scripts/page-writes.txt` 列着插件页面上会改东西、却没走协议操作的动作。检查从源码里读出页面消息、插件自己的 HTTP 服务和客户端桥上的动作，新动作默认算写，判红；改成协议操作、删掉原来的入口后，把那一行也删掉。确实不改东西的写进 `[不算]` 并说明理由，新增的会在输出里单独列出。已有的动作里多加按钮或字段查不出来，要靠评审。

仓库根的 `package.json` 是私有的测试根，只放测试与脚本用的依赖（`@coda-console/protocol`、`feelin`、`typescript`、`esbuild`、`jsdom`、`@types/react`）。
`test/plugins/` 的测试从插件目录自己的 `node_modules` 找依赖，没装就报错提示先跑 `install-plugins.mjs`。

`npm test` 比较当前分支与 `origin/main` 的分叉点，并计入暂存、未暂存和未被 Git 忽略的新文件。其他目标分支用 `npm test -- origin/分支名`。块检查的 `node scripts/ci-tests.mjs --changed origin/main` 只比较到当前提交。
两者都按插件挑测试。改了插件或它的测试，就跑这个插件的测试。改了不属于任何插件的测试文件，就跑该文件。develop 组和需要 Pi、agy 的独立测试留给 PR CI。没有匹配项时打印 0 个测试文件并结束。

本地每轮最多并行跑 3 个测试文件。默认测试、手动全量复跑（`npm run test:all`）、块检查和分组、分片复跑共用当前 Git 工作树的锁。重复启动会报错退出，等前一轮结束再重试。不同工作树可以同时跑。

GitHub PR CI 始终检查插件版本、所有插件的清单与工作流，以及插件页面的写动作名单，结果汇总到 `check`。如果能确认整个 PR 只改了仓库根 `AGENTS.md` 或 `.coda/review.md` 的普通文本（可同时修改），就跳过测试分片。增删、改名、文件模式变化或无法确认范围时照跑全量。发布时始终跑全量。

全量测试把 `test/**/*.test.mjs` 的全部文件分成几个分片并行跑。分片由 `scripts/ci-tests.mjs` 按 `scripts/ci-durations.json` 里每个文件的实测秒数装得一样重，最慢的几个文件（`SLICES`）再按用例切开。一个分片失败时其余的继续跑，全部通过才放行。
新增的测试文件自动进分片，没有实测数字的先按半秒估；分片之间差得多了，就照日志里的 `[文件耗时]` 行更新 `ci-durations.json`。
复跑某个分片用 `node scripts/ci-tests.mjs --shard 3/12`。
本地用 `node scripts/ci-tests.mjs --matrix` 查看组名，用 `node scripts/ci-tests.mjs develop` 等命令复跑一组。

全量测试包含 `--sealed` 的假对端回归和真实 Codex 封装、隔离入口。联网的 `--live` 由开发者手动运行。

## 许可

MIT，见 [LICENSE](LICENSE)。各插件的品牌图形归各自权利人所有，来源写在插件的 `icons/README.md`。

`plugins/codex/agent/` 里的 `relay.mjs`、`titles.mjs`、`network.mjs`、`process-exit.mjs`、`options.mjs`、`subagents.mjs`、`instructions.mjs`、`steering.mjs`、`providers.mjs`、`usage.mjs`、`sleep.mjs`、`mcp-policy.mjs` 在加载时给锁定版本的
[codex-acp](https://github.com/agentclientprotocol/codex-acp)（Apache-2.0，Copyright 2025 JetBrains s.r.o.）打补丁，补丁里含 codex-acp 构建产物的原文片段。
这些片段按 [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) 使用，许可全文也随 npm 包装在 `node_modules/@agentclientprotocol/codex-acp/LICENSE`；
codex-acp 本身作为 npm 依赖安装，不在本仓库里。
