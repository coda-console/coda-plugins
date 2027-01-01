# Grok

Grok Agent：适配运行机上 Grok CLI 的 ACP 与审批模式；资源页的「Grok」显示账号与额度，可在环境设置中安装和登录。

插件只在会话进程中设置 `GROK_MEMORY=0` 和 `GROK_SESSION_SEARCH=0`，关闭原生跨会话记忆和会话搜索。Grok 仍能按原会话号续聊。未改动运行机的配置、已有历史或 Coda 研究记忆。

清单的 `modes` 是 `manual: null`、`auto: "auto"`、`full: "always-approve"`、`safe: []`、`default: null`（没有人工审批档，新会话未选择时沿用运行机配置）。

不声明 `systemPrompt`；会话指令由 Coda 后端在新会话第一次非斜杠命令的用户输入前送入单独的文本块，恢复会话不再送，插件不用处理。

压缩上下文（自动，或用户的 `/compact`）：入口把 Grok 的 `_x.ai/session_notification` 里的 `auto_compact_started`、`auto_compact_completed`、`auto_compact_failed`、`auto_compact_cancelled`（只取主会话的）原样转发后，另按 ACP `compaction_update` 报给 Coda：开始 `in_progress`，完成 `completed`，同一次压缩用同一个 `compactionId`；`/compact` 不报开始，只报完成。失败、取消两条在 Grok 1.0.77 上只在二进制里见到名字，没有实测，按 `failed` 报。

入口声明 ACP 的 `session/delete`：Grok 原生没有，入口自己拦下，改跑官方命令 `grok sessions delete <id>`（15 秒超时）。命令对不存在的会话也退出 0，所以以它的输出为准：`Deleted session` 回 `{}`，`No session found` 回 -32002，其他回 -32603 并带原因。会话还开在 Grok 里时可以直接删，之后 `session/close` 和结束进程都不会把它写回来（1.0.77 实测）。这样 Coda 探测模型和模式留下的空会话能被清掉；`sessions delete` 核对于 1.0.77，更旧的 CLI 没有它时回错误，不抬高最低版本（审批模式通知只核对过 1.0.52）。

## 资源页：账号与额度

资源页的「Grok」显示这台机器上 Grok CLI 的登录与额度，可在环境设置中安装和登录。

- **CLI**：用 Coda 经 `CODA_TOOLS` 交来的 `grok` 路径（见下面「Grok CLI」），会话、记录、登录、安装用的是同一份；记录和登录不自己找，没有交来时记录写「这台机器上没有 Grok CLI」，登录报「找不到 Grok CLI」。
- **来源**：有 `$GROK_HOME/auth.json`（默认 `~/.grok`）才算登录了；没有就输出为空，仍可在「设置 › 环境」选择运行机，展开 Grok，点「登录与账号管理」。
  临时启动一个 `grok agent --no-leader stdio`，经 ACP 依次问 `_x.ai/auth/check_subscription`（顺带续期）、`_x.ai/auth/info`、用量，问完即关，20 秒没答完算失败。
  用量先问 `_x.ai/account/usage`（unified 版 CLI，已移除 `_x.ai/billing`）；只有它回 JSON-RPC `-32601`（方法不存在）时，才在同一个进程里改问 `_x.ai/billing`（1.0.9x 的传统 CLI）。其他错误（如 503、-32603）直接算失败，不回退；报错带上出错的方法名。
  CLI 说没人登录（登录失效或被撤销而文件还在）时输出为空。这些扩展方法是 Grok CLI 的内部接口，升级 CLI 时复核。凭据由 Grok CLI 写入并续期，Coda 不读。
- **显示**：一个资源，名字是用户在 xAI 填的名字（没有就叫「Grok」，不显示邮箱与套餐）。额度与 CLI 的 `/usage` 同源：
  按当前周期画「7 天」或「月度」的剩余，剩余 = 100 减 `creditUsagePercent`（字段缺省即已用 0%：protobuf JSON 省略零值；旧格式按 `used / monthlyLimit` 算），
  重置时间取当前周期结束；设了按需上限时另一条「按需用量」（旧格式没给按需已用时取超出额度的部分）。预付余额是金额，不折算，不显示。
  `_x.ai/account/usage` 的 `kind: planUsage`：剩余 = 100 减 `usedPercent`（钳到 0～100，缺失或不是有限数字时不当作 100%，按没有额度算，命令失败）；`period` 为 `weekly` 画「7 天」、`monthly` 画「月度」，其余（含 `null`）画「额度」；`resetsAtMs`（毫秒时间戳）为重置时间；`onDemand.mode` 为 `limited` 且有 `limitCents`、`usedCents` 时另一条「按需用量」，`disabled`、`unlimited`、`noPersonalLimit` 不画。
  `managedByTeam`、`apiKey`、`modelEndpoint`、`noBillingData` 是已登录但没有个人套餐额度：照常出一行（名字、身份），不带额度条也不带错误，不伪造 100%。其他不认识的 `kind` 按「没有额度」处理。
  登录文件读不了、CLI 的订阅查询说登录已失效（此时不再查账号信息和额度）、或有登录而 Coda 没有交来 CLI（没找到）时，记录照写：一行「Grok」写原因，登录与安装入口照常在；CLI 起不来、不答复、答复读不懂或没有额度时，命令以非零退出，原因写在标准错误的最后一行，Coda 保留上一份记录，资源页显示「更新失败：原因」。记录命令是 `scripts/resource.mjs`，不定时（没有 `every`），资源页打开、点「刷新」和每个操作之后运行。
- **身份**：`grok:<邮箱的哈希>`，邮箱本身不显示也不送出。
- **登录**：操作 `sign-in`（`scripts/sign-in.mjs`）运行 `grok login --device-auth`（设备码，可以用 X 账号确认），`BROWSER=/usr/bin/true`，运行机上不开浏览器；把它打印的登录信息用 `coda progress` 报给 Coda（只认完整的行，两路输出各自成行；报完才算登录结束，报失败登录就失败）。两种格式都认：旧版的设备码，链接（非回环地址）带 `user_code`，或设备码单独一行且排在「引导行之后的第一条非空行」的登录链接之后（与它配对），报 `{ url, code }`，通知里夹带的状态页等链接不会与设备码配对；新版 CLI 的浏览器单链接，须依次出现「Open this URL in a browser to sign in:」（或「To sign in, open this URL in your browser:」）引导行、紧跟其后（只隔空行）独占一行的 `https:` 链接（非回环地址）和 `Waiting for…` 等待行，只报 `{ url }`。设备码优先；链接后面可能还有设备码时不提前按单链接报，报错里的帮助链接也不当登录链接。20 秒内没有识别到链接就失败，原因是「等待 Grok 返回登录链接超时（最后输出：那时 CLI 说的最后一行）」（一行也没说则为「…超时，请重试。」），CLI 被结束时说的话不覆盖它，即使 CLI 以 0 退出也算失败；CLI 自己非零退出时，原因仍是它说的最后一行（如 `Error: access_denied`）。这套流程在 `scripts/device-login.mjs`。
- **安装**：操作 `install` 与清单里工具的安装命令是同一个脚本 `scripts/install.mjs`，运行官方安装脚本 `curl -fsSL https://x.ai/cli/install.sh | bash`，下载约 150 MB 装进 `~/.grok/bin`。运行时 `SHELL` 置空、`~/.grok/bin` 放在 `PATH` 最前，
  脚本因此不改 shell 配置、不往 `~/.local/bin` 建链接；除 `~/.grok` 外只写一个 fish 补全文件。安装器的输出写到标准错误；成功退出 0 并打印 `{}`（操作的结果），失败退出码非零，标准错误一行说明（退出码、结束它的信号，或安装器起不来的原因）。
  脚本不查装没装好、版本够不够，那是 Coda 的事（见下面「Grok CLI」）。

## Grok CLI

插件在清单里声明依赖的外部程序 `grok`（`contributes.tools`，需要 Coda API Level 38）：Coda 在每台机器上按 `~/.grok/bin/grok`、再按 PATH 上的 `grok` 的顺序找一次，用 `--version` 查版本，低于 `minimum`（1.0.52，审批模式通知核对过的版本）算太旧。找到且版本够才启动 Agent（`agentTools`），缺了、太旧或跑不起来时拦住 Agent 并说明原因；比 1.0.52 新的照常运行，不提示。入口、记录、登录都不自己找 CLI，只用 Coda 经 `CODA_TOOLS` 交来的那一份路径；入口没有收到就报错退出，不启动任何 CLI。

装没装好、版本够不够，都由 Coda 判断。安装、更新插件和在插件页点「修复」时，Coda 在工具不是可用状态时运行 `scripts/install.mjs`，跑完重新找、重新查版本，仍不可用就让这次准备失败。

## 提问

Grok 的 `ask_user_question` 不走 ACP 表单，而是向客户端发私有请求 `_x.ai/ask_user_question`；会话入口把它转成问答卡片（`elicitation/create`），
答复按 Grok 的格式交回。Grok 超时（默认 30 分钟）或轮次取消时不撤回请求，只把那个工具调用标成结束，入口见到这一条就收回卡片。
