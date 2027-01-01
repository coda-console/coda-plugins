# Kimi Code

Kimi Code Agent：Coda 的入口在运行机的 kimi acp 与 Coda 之间转发，读 Kimi 的会话文件报出后台命令与子 Agent；资源页的「Kimi」显示账号与额度，可在环境设置中安装和登录。

**审批模式**：ACP 的模式 ID 不变（`default`、`plan`、`auto`、`yolo`），清单 `modes` 是 `manual: "default"`、`auto: "auto"`、`full: "yolo"`、`safe: ["plan"]`、`default: "manual"`。映射按 ACP 的描述修正：`auto` 是「Auto-approve safe operations」（自动批准安全操作），`yolo` 是「Auto-approve everything」（自动批准全部）；短名与之一致（`auto` →「自动审批」，`yolo` →「全部放行」）。这是按 ACP 描述的修正，没有对 Kimi 2.1.1 两种模式的实际工具审批行为做实测，不把它当作已验证的事实。

不声明 `systemPrompt`；会话指令由 Coda 后端在新会话第一次非斜杠命令的用户输入前送入单独的文本块，恢复会话不再送，插件不用处理。

压缩上下文（自动，或用户的 `/compact`）：Kimi 的 ACP 只用一段文字说，所以读主 Agent 的 wire（`agents/main/wire.jsonl`）里的 `full_compaction.begin`、`full_compaction.complete`、`full_compaction.cancel`，按 ACP `compaction_update` 报给 Coda：开始 `in_progress`，完成 `completed`，取消 `failed`，同一次压缩用同一个 `compactionId`。和其余会话文件观察一样，只认核对过的 Kimi 版本；本进程启动前就开始的压缩只报结束。子 Agent 的压缩不报。

每轮的 Token 用量（`agent/usage.mjs`）：Kimi 的 ACP 回执不带用量，所以在增量读到主 wire 的 `usage.record`（每步调一次模型记一条，`usageScope: "turn"`，不写轮次号，归它所在的轮）且明确落在当前用户轮时，把它按轮累加，随该 prompt 的成功回执 `result.usage` 报给 Coda：`inputOther`→`inputTokens`、`output`→`outputTokens`、`inputCacheRead`→`cachedReadTokens`、`inputCacheCreation`→`cachedWriteTokens`，`totalTokens` 为四项之和，各项与合计保持非负安全整数，超出或字段不可读则整笔不报；回执自带的 `result.usage` 原样保留，失败回执不带用量。相邻 `step.end` 里的相同用量不重复计；目标、定时与子 Agent 轮次的用量不属于任何 prompt，不报（子 Agent 的记在它自己的 wire 里）。只有接收请求的会话实例才能根据日志暂扣回执、判定失败或补上用量。即使首次读到日志时当前用户轮已开始或结束，也从本会话刚发出的请求对应的用户轮开始计入，跳过加载会话时已有的旧轮。成功回执先于日志末尾到达时，在原有 500 毫秒等待上限内再读一次，不重发请求。这是普通路径的尽力统计：暂扣（排队在目标轮之后的 prompt）、延迟答复、取消、恢复会话时无法配对的旧轮、多个 prompt 同时在途时配对不清的回执、截止时仍没有完整记录的轮次等配对不准的场景宁可少报或不报，不为它们改动排队、取消或回执本身。这里报的是 Token 用量，不是会员费用：五小时／七天额度与会员余额是资源页「Kimi」另问 CLI 的，两者口径无关。

## 资源页：账号与额度

资源页的「Kimi」显示这台机器上 Kimi CLI 的登录与额度，可在环境设置中安装和登录。

- **CLI**：用 Coda 经 `CODA_TOOLS` 交来的 `kimi` 路径（见下面「Kimi CLI」），入口跑会话、记录、登录、安装用的是同一份；记录和登录不自己找，没有交来时记录写「这台机器上找不到 Kimi CLI」，登录报「找不到 Kimi CLI」。
- **来源**：有 `$KIMI_CODE_HOME/credentials/kimi-code.json`（默认 `~/.kimi-code`）才算登录了；没有就输出为空，仍可在「设置 › 环境」选择运行机，展开 Kimi，点「登录与账号管理」。
  账号与额度都问 CLI 自己的本地服务：临时启动 `kimi web --no-open --host 127.0.0.1 --port 0`（临时工作目录，只听回环地址，不开浏览器），
  从启动输出取本次的地址和令牌，账号问 `GET /api/v1/oauth/userinfo`（只取昵称 `nickname` 与会员等级 `userLevelName`，不取手机号、邮箱），
  额度问 `GET /api/v1/oauth/usage`（与终端 `/status` 同用 Kimi 的 `getManagedUsage`），同一次启动问完即关；20 秒没问完算失败，退出宽限 4 秒。
  令牌续期是 CLI 自己的事，Coda 不读 OAuth 令牌，也不发起模型对话。依赖 Kimi Code CLI 2.1.1 的本地接口（实验接口），升级时复核。
- **账号**：按登录文件的修改时间问一次（CLI 登录、续期都会重写它），记在插件状态目录的 `account.json`。问不到时（CLI 向上游取资料 8 秒超时）
  沿用上次看到的，从没看到过就叫「Kimi」，下次再问；Kimi 拒绝这个登录（401）时输出为空。
- **显示**：一个资源，名字是昵称（会员等级不显示）；5 小时、7 天、月度窗口按套餐有的各一个读数，再加「Extra Usage 余额」。
  登录文件读不了、Kimi 拒绝这个登录、或有登录却找不到 CLI 时，记录照写：一行「Kimi」写原因，登录与安装入口照常在（找不到 CLI 时用「重新登录」安装）；CLI 起不来、不答复、本地服务出错或没有额度时，命令以非零退出，原因写在标准错误的最后一行，Coda 保留上一份记录，资源页显示「更新失败：原因」。记录命令是 `scripts/resource.mjs`，不定时（没有 `every`），资源页打开、点「刷新」和每个操作之后运行。
- **身份**：`kimi:<用户 ID>`。登录文件变了而这次没问到是谁时，沿用上次的昵称与等级，但不带身份。
- **登录**：操作 `sign-in`（`scripts/sign-in.mjs`）运行 `kimi login`（设备码），把它打印的链接与设备码用 `coda progress` 报给 Coda（只认完整的行，两路输出各自成行；报完才算登录结束，报失败登录就失败），20 秒内没有链接就失败，原因是那时 CLI 说的最后一行；这套流程在 `scripts/device-login.mjs`。它不看 `BROWSER`，在 macOS 上直接调 `open`、Linux 上调 `xdg-open`：
  命令把只含空操作 `open`、`xdg-open` 的目录（插件状态目录里的 `no-browser/`）放在 `PATH` 最前，运行机上不弹出没人看的浏览器页面。
- **安装**：操作 `install` 与清单里工具的安装命令是同一个脚本 `scripts/install.mjs`（结果 `{}`，说明写在标准错误）：`scripts/install.sh` 运行官方安装脚本 `curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`，固定装 `KIMI_VERSION=2.1.1`（会话文件按它的布局读），装进 `~/.kimi-code/bin`（CLI 约 180 MB）。
  运行时设 `KIMI_NO_MODIFY_PATH=1`、`PATH` 里去掉 `~/.kimi-code/bin`，脚本因此不改 shell 配置，也不改名 `PATH` 上旧版 Python 的 `kimi`。安装器失败时退出码非零，标准错误一行说明（退出码、结束它的信号，或安装器起不来的原因）。
  脚本不查装没装好、版本够不够，那是 Coda 的事（见下面「Kimi CLI」）。

## Kimi CLI

插件在清单里声明依赖的外部程序 `kimi`（`contributes.tools`，需要 Coda API Level 38）：Coda 在每台机器上按 `~/.kimi-code/bin/kimi`、再按 PATH 上的 `kimi` 的顺序找一次，用 `--version` 查版本，低于 `minimum`（2.1.1）算太旧。找到且版本够才启动 Agent（`agentTools`），缺了、太旧或跑不起来时拦住 Agent 并说明原因。入口、记录、登录都不自己找 CLI，只用 Coda 经 `CODA_TOOLS` 交来的那一份路径；入口没有收到就报错退出，不启动任何 CLI。

装没装好、版本够不够，都由 Coda 判断。安装、更新插件和在插件页点「修复」时，Coda 在工具不是可用状态时运行 `scripts/install.mjs`，跑完重新找、重新查版本，仍不可用就让这次准备失败。

最低版本只写在清单的 `minimum`。插件里的 `SUPPORTED`（`agent/observe.mjs`，2.1.1）是另一件事：会话文件的布局只核对过这个版本，所以只有握手报的版本恰是它时才读文件、声明 `waits`；别的版本（新的也一样）照常转发，但不读文件、不声明，后台任务、子 Agent、定时看不见，失败的一轮可能显示成成功；这件事每个会话对接受它的 Coda 说一次（`_coda/unrecognized`，名字 `files:version`，与另外三种对不上同一句，只有原因不同：Kimi x：版本不是核对过的，不读它的会话文件（核对过的是 2.1.1），后台任务、子 Agent、定时看不见，失败的一轮可能显示成成功）。版本对而文件布局对不上时也说一次，名字按哪里对不上分。安装脚本固定装它，测试要求清单的 `minimum` 与它相同。
