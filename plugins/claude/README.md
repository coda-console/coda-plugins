# Claude

Claude SDK Agent：Coda 基于 Claude Agent SDK 写的 ACP 入口，一个进程一个 SDK 会话；在「设置 › 环境」展开 Claude，点「登录与账号管理」登录。资源页的「Claude」显示会话报告的额度。

Coda 启动 Claude Code 时关闭自动记忆与后台记忆整理（`autoMemoryEnabled`、`autoDreamEnabled` 和 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`），并禁用能摘录其他会话的 `SendToProjectContext`。这些限制同样适用于恢复、切换模型、封装与借用。原有会话保存和恢复方式、`CLAUDE.md` 项目指令以及 Coda 研究记忆保持不变。

借用 Claude 时，私有 `CLAUDE_CONFIG_DIR` 下的 `.claude.json` 只同步出借机原生配置中的非凭据身份标识，其他私有配置保持不变。

**审批模式**：按 API Level 21 的四级模式登记：人工审批档 `default`、自动审批档 `auto`、完全放开档 `bypassPermissions`，安全模式 `plan`、`dontAsk`；未选档时默认等效 `manual`。其余模式（如 `acceptEdits`）未登记，按 `auto` 归档。

Claude Code 有一道自带的安全检查（大范围或目标不明的 `rm`、解析不准的命令），`bypassPermissions` 也跳不过它。普通会话在这一档遇到它时不弹卡：拒绝这次调用，把 Claude Code 给的原因交回 Claude 改写后重试。只按请求里的 `decisionReasonType`（`safetyCheck`、`subcommandResults`）认，不看原因文字；你自己设的 `ask` 规则（`rule` 或带 `matchedAskRule`）、缺类型或原因的请求照常弹卡。同一会话（子 Agent 各算各的）连续退回 3 次仍没过，下一次弹卡问你；它自己有调用成功，或主会话开始新一轮（只清主会话的），就重新计数。其他审批模式照常弹卡，插件从不替你放行。

好友借用时，出借端使用本机已有登录，并把本次会话的 MCP 指向主控。出借隔离方式为内置 MCP 时，文件读写和 Bash（含后台命令的 `workspace__bash_output`、`workspace__bash_stop`，主控有这两个工具才有）由主控执行，Bash 走 Coda 审批。借用会话里给主控和各 MCP 的 HTTP 配置都带 `timeout: 660000`（毫秒）：Claude Code 对 HTTP MCP 的单次调用默认只等 60 秒，会让主控转发的远程执行（最长 600 秒）在 60 秒撞上 `The operation timed out.`。放行的主控工具是 `workspace__` 开头的那些，其余主控工具不放行；只有前三个工具的旧主控照常使用。隔离方式为 Nocturne 时，Claude 用自己的原生工具，见「[Nocturne 出借](#nocturne-出借)」。授权和操作入口见好友插件的[把 Agent 借给好友](../friends/README.md#把-agent-借给好友)。

## 模型名单

会话里列出当前登录能用的 Claude 型号，包括老版本，不用配置。Claude Code 的 `initialize` 给不少登录的默认名单只有每个系列的最新一代，其余取自随插件打包的型号名单 `agent/catalog.json`，运行时不联网。只补默认名单里已有系列的（没有 Fable 的登录不补 Fable），补的排在原名单之后，默认模型不变，名字带版本号，推理强度按名单。名单里的型号经 `applyFlagSettings` 写进 `modelPicker`，切换时不向 API 校验，本会话后来起的查询（换模型服务、隔离借用唤醒）也带着。普通、封装、隔离借用会话和出借目录都一样。

出借目录里每个型号只有一个名字（`coda/agent-runtime@1` 没有短名字段），发布的是短名，如「Fable 5.2」，与本机会话显示的一致。短名相同的型号发布带型号 ID 的全名。

下面几种情况照用 Claude Code 给的名单：

- 它已是账号自己的名单（默认模型所指型号的那一行，Claude Code 给的标签带版本号，不算「(1M context)」）；
- 用户或管理员的设置里有 `modelPicker` 或 `availableModels`；
- 登录不是第一方（`apiProvider` 不是 `firstParty`），或环境、设置里的 `ANTHROPIC_BASE_URL` 指向 `api.anthropic.com` 以外；
- 打包的名单里没有它的任何型号。

名单按锁定的 Claude SDK 生成：Claude Code 公开模型目录里适用第一方、未停用、这版 Claude Code 够得上（`min_claude_code_version`）的型号，生成办法见「[升级 SDK 时](#升级-sdk-时)」。因此两版插件之间新增的型号要等下一版插件；停用的型号仍列着，选它会在发消息时报错。账号没有权限的型号同样在发消息时报错，换一个即可。

## 隔离运行时（1.26.3）

封装按线程、借用按参与者保留独立的空工作目录、HOME、SDK 配置与历史。只有原生登录存储沿用本机设置。冷恢复沿用私有历史，刷新历史快照中的工具声明。旧借用历史按原工作目录迁入，清理会话时一并删除。普通本机编码会话仍使用项目目录和本机 HOME。

协商名单没有 `workspace` 时仅连接具名服务。旧桥没有传名单时探测根服务的全部工具页。明确未授权或没有工作区工具时省略根服务，发现失败则拒绝打开。没有任何服务时仍禁用原生工具。入口保持 `dontAsk`，只允许注册服务的工具。本段只适用于内置 MCP，Nocturne 会话从不连接根服务。

运行时分别报告借用凭据和本次目录探测状态，缓存兜底会标明原因。借用只认本机 Claude SDK 接受的原生登录。单独配置的 Messages 服务即使能列出模型，也不能让借用凭据就绪。两个入口均支持系统提示、图片输入和图片工具结果，回环测试中小图和超过 16 KiB 的 PNG 均内联，没有额外元工具。

## 封装会话（`CODA_AGENT_POLICY=packaged`）

1.26.5 起，封装会话和没有 `workspace` 的隔离会话（名单里没有，或旧桥没传名单、探测到没有工作区工具）不向宿主发布原生命令表。首投和冷恢复均按普通文本处理斜杠开头的输入，保留同行图片。带 `workspace` 的隔离会话只有 `/compact` 一条命令，见「[隔离借用的压缩](#隔离借用的压缩)」。

宿主设 `CODA_AGENT_POLICY=packaged` 启动入口时（`"packaged": true`），会话是封装会话：Agent 的工具只有宿主在 `session/new`、`session/load` 的 `mcpServers` 里交来的 stdio 服务（如 `coda`）。该变量未设是普通会话，设了而不是 `packaged`（含空字符串）一律拒绝：`entry.mjs` 往 stderr 写原因并以退出码 1 结束，`ClaudeSession` 抛错。封装与好友借用（`CODA_CLAUDE_FRIEND_MCP`、隔离入口）互斥，同时出现同样拒绝。校验在 `agent/policy.mjs`。

四条封装承诺靠这些开关兑现：

- **没有原生工具、Skill、斜杠命令：** `tools: []`（`--tools ''`）、`--disable-slash-commands`；`additionalDirectories` 不论宿主或调用方是否传入都丢弃。
- **不读外部配置、不走外部 MCP：** `settingSources: []`（`--setting-sources ''`）、`--strict-mcp-config`，并总是写出 `{ mcpServers }` 的 `mcp-config` 文件，没有 MCP 服务也是 `{ mcpServers: {} }`，Claude Code 不会回头找默认或项目里的 MCP；`ENABLE_CLAUDEAI_MCP_SERVERS=false` 关掉 claude.ai 的连接器。
- **没有宿主的环境和 Shell：** 不启会话 Shell；Claude 进程环境里删掉 `CLAUDE_CODE_SHELL` 和所有 `CODA_*`（临时文件放在独立的 `claude-tmp` 子目录）。MCP 服务自己的 `env`（如 `CODA_TOKEN`）在 `mcp-config` 文件里，不受影响。
- **审批模式照常：** 封装与审批档正交，`default`、`plan`、`dontAsk`、`auto`、`bypassPermissions` 都能切（保留 `allowDangerouslySkipPermissions`）。`bypassPermissions` 只让传入的 MCP 工具不再询问，因为 `tools: []` 与 `strict-mcp-config` 之下没有别的工具可放行。`canUseTool` 另有一道：工具名不以 `mcp__<传入的服务名>__` 开头（含 `AskUserQuestion`）一律拒绝；传入服务的工具走审批卡片，卡片上只留「仅允许本次」和 `session`、`cliArg` 范围的规则建议，写 `userSettings`、`projectSettings`、`localSettings`、增删目录、切换模式的建议不展示。

本地的 `claude.modelProviders`（如 DeepSeek 的 `anthropic-messages` 服务）和本机 Claude 登录照常可用。换模型（含在 Claude 自己的模型与服务的模型间重启查询）、换审批档和推理强度、`session/load` 续接，用的都是同一份封口后的启动参数。

旧版封装会话首次通过 `session/load` 恢复时，入口按宿主给出的原工作目录和会话 ID，从原 Claude 配置中只复制该会话的 JSONL 历史到线程私有目录。已有私有历史时直接续接，原文件保留。

封装会话不支持：`/compact`（`initialize` 不宣告 `compact`，直接请求回 `compacted: false`）、`ultracode`（不暴露，设置被拒）、借用运行。

## 受限会话的必选 MCP 服务

Claude Code 的 `initializationResult()` 只说明配置已收下，个别 MCP 服务可能还在连（`pending`）或刚失败（`failed`），会话照样开得起来。借用会话（只要求实际注册的服务就绪）和封装会话（必选的是这次 `mcpServers` 写进 `mcp-config` 的全部服务）因此在每次起查询之后——开会话（`session/new`、`session/load`）、隔离借用重新拉起 CLI、换到另一个服务的模型——先用 `mcpServerStatus()` 逐个核对：`connected` 才算好（工具表为空也算）；`pending` 或还没列出来的就等，`failed` 的用 `reconnectMcpServer` 重连后再看（正在换模型时后到的 `session/prompt` 也等这次核对结束，成功才发，失败一并拒绝），按 100 ms 起、至多 1 秒的退避，全部在约 30 秒的同一期限内（环境变量 `CODA_MCP_RETRY_BUDGET_MS` 可改，毫秒），在途的 SDK 请求、会话关闭或查询结束都会让它提前停。`needs-auth`、`disabled` 和主控显式拒绝（回环看到该服务的启动请求收到 HTTP 200 的 JSON-RPC `-32601`）不重试，直接以 -32603 报出原因，不算服务暂不可用。隔离借用在同一个 CLI 里跑下一轮之前也核对，并先对每个必选服务调一次 `reconnectMcpServer`：主控断开或工具清单变化后，Claude Code 仍报 `connected`、沿用旧清单，重连才看得到现状。重连会切断正在进行的调用，所以有后台任务或 Claude 自己的轮次在跑时不重连也不核对，输入直接交给它。期满仍有服务没连上：开会话时关掉这个会话，错误带顶层 `data: { code: 'service_unavailable', effects: 'none' }`，宿主可以重开；后续轮次或换模型时这一轮的输入不发给 Claude，`session/prompt` 以 `_meta.coda.failure: { kind: 'service_unavailable', input: 'not_accepted' }` 拒绝，隔离借用收掉这个查询，下次重投时重新拉起，换模型的照旧结束会话。普通会话（用户自己的全局或项目 MCP）、模型目录探测（`_meta.coda.probe`）和没有主控的目录探测会话不做这项核对；借用或封装会话以 `_meta.coda.probe: true` 打开的，之后的 `session/prompt` 与插话一律以 -32600 拒绝，不交给 Claude。

借用回环把 Claude Code 发给主控的 `initialize`、`notifications/initialized`、`tools/list`（都是 `POST`，不改主控上的任何东西）遇到转发异常或 HTTP 502/503/504 时，在约 15 秒内（同样受 `CODA_MCP_RETRY_BUDGET_MS` 控制）按 100 ms 起的指数退避重发，在途请求和退避共用这个期限；期满仍是 502/503/504 就只回这个状态码、不带正文，并记下该服务上游暂不可用，与 `-32601` 拒权分开记。`tools/call`、`GET`、`DELETE` 一律不重发。另外两处启动等待随这两个默认值：隔离借用向项目机的 `coda.workspace-files` 握手只发一次，给 15 秒，过时照常开会话、只是不带项目机信息；借用方没给 MCP 名单时探测主控有没有工作区工具，整个过程给 30 秒，过时按暂不可用拒绝开会话。两处同样受 `CODA_MCP_RETRY_BUDGET_MS` 控制。隔离借用（Core 入口）的会话与回环同进程，直接同步读这份内存记录；旧的好友流借用里会话在子进程 `agent/entry.mjs`，就绪核对期间挂着回环的 `GET <回环地址>?trouble`（只有这个连接的；具名服务的路由不带查询串，不会撞上），回环先推一行首份快照（记录为空也推）、之后每有变化就推一行，子进程写进自己的内存记录，核对结束、期限到、会话取消或查询结束时断开；推送连不上不影响会话。有服务 `failed`、要调 `reconnectMcpServer` 之前，子进程先在同一期限内等首份快照到（连不上也算到），免得父进程早已记下的拒权被空记录漏放去重连；全部 `connected` 时不等。子进程的回答经父进程转出时，凡是就绪核对报的「未能就绪」`service_unavailable`，只要父进程自己的记录里已有拒权，就改写成拒权错误（去掉 `data`），补上推送没赶上期限的那一刻。拿到服务状态后先看 `needs-auth`、`disabled` 和是否已全部 `connected`（全部连上就直接通过，不看这份记录），还有没连上的才对照记录：任一必选服务（含之前已连上的）已被主控显式拒权就按拒权报。期限到时即使在途的 `mcpServerStatus()` 或 `reconnectMcpServer()` 还挂着，也只同步对照这份记录、不再发任何请求，拒权优先，否则报暂不可用。

## 隔离借用的进程

隔离借用的各轮共用一个原生 Claude CLI，轮次之间不退出。插件不计时，也没有相关设置：Core 关闭适配进程的输入时，CLI、它的子进程和 Nocturne 的那次运行一起结束，插件等它们退出后再收尾；之后再用时从原生历史恢复。连接断开不等于关闭：打开连接时，两边的 Core 和途经的网关都支持、协商好按会话留着进程的，断线、出借机或项目机的后端重启后都接回同一个 CLI，后台命令接着跑（项目机后端重启会关闭命令的标准输入，靠它等着的命令会读到结尾）；没协商成的，空闲时断线就关闭。进程何时会没，见 Coda 的会话契约「连接只是线路」。

没有轮次和后台工作时，下列情况会换一个 CLI。新进程用原生历史恢复，沿用会话指令、MCP 定义、模型、强度、审批模式和主控的本会话审批：

- CLI 自己退出或被杀。会话不结束，下一条输入重新拉起，原因写进插件的 stderr 日志。期间可以改配置、取消或查执行回执。执行中退出仍会结束会话，只有 Coda 请的压缩例外（见「[隔离借用的压缩](#隔离借用的压缩)」）。
- 出借机的登录变了：原生登录续期、更换和登出，或从 Coda 做了[长期登录](#额度与登录)、又换回用户登录。CLI 只在启动时读一次账号，钥匙串里的登录也会缓存约 30 秒，所以每条输入前先比对出借机的登录，变了就换；只有订阅核验时间（`subscriptionTypeVerifiedAt`）不同的算同一份登录，不换。当前沙箱里的 CLI 自己续期并成功写回出借机的凭据已在它手里，不因此换进程。
- Linux 上的 Nocturne 还是要求写时长的旧版本（运行器没有 `timeout-optional`），而这次运行已超过 1 小时。旧运行器给一次运行 4 小时，到时不管是否在用都会停掉，提前换过之后，一轮至少还有 3 小时。新运行器不限时，不因此换；Mac 和内置 MCP 也不。
- 必选 MCP 服务没连上，见上一节。

每次重新拉起，插件的 stderr 日志记一行「Claude CLI 重新拉起：原因」。原因只有登录标记变化、期限、进程退出、MCP 检查失败和休眠五种，不带凭据、路径或错误原文；启动中被停下、CLI 没有应答等说不准的都记休眠。首次启动和沿用同一个 CLI 不记。

有后台任务时不换，留到任务结束后的下一条输入。

出借插件启动后用本机的 Claude 登录读取可用模型、默认模型和各模型支持的推理强度，退出探测进程后发布目录。借用者可以选择该模型支持的档位或保留「模型默认」。探测不发送提示词。启动时读不到目录会在首次授权时重试。支持就绪状态的宿主上，凭据或模型目录未就绪时，首次在 30 秒后复查。就绪状态不变时，复查间隔逐次翻倍，最长 10 分钟。就绪状态改变或授权触发探测时，间隔重置为 30 秒。两者都就绪后停止主动探测。Claude 没有可靠的登录变化通知，此后若登出，借用入口会在打开会话时拒绝请求。状态和目录没变化时不重复发布。

Claude 1.28.0 需要 Core 96。旧宿主继续使用已发布的兼容版本。好友网关同时需要支持 Core 选路的 Friends 0.27.6。升级后，旧版的隔离运行时并发上限设置不再生效。

1.26.6 起，隔离借用也生成会话标题，生成方式与普通会话相同：轮次成功结束后，用原生生成器根据本会话的输入生成，并持久化到出借端的原生历史。这一轮的 `session/prompt` 会等标题发出后再回答，所以 `session_info_update` 随这轮执行一起送回借用方。下一条输入也会等标题生成完。最多等 15 秒；生成器卡住或连接被放开时，这一轮照常回答，标题留到下一轮再试。已有标题的会话不再重新生成。

1.26.7 起，隔离借用在新建和恢复时，从已授权的 `coda.workspace-files` 初始化答复读取项目机名称、系统、登录 shell、工作区和时区，写在 Claude Code 预设系统提示之后、会话指令之前。缺失字段省略。时区只接受 ICU 时区名（含 `UTC`），`GMT+5`、`+05:00`、`Etc/GMT-5` 这类偏移写法和无法识别的名字都按无时区处理。提示里的当前日期和 Claude CLI 的 `TZ` 用同一个校验结果：有时区时都按项目机时区计算，无时区时都用 UTC，日期后也不标时区。这样 CLI 自己的「今天日期」和换天提示也按项目机计算。该服务只做初始化握手，不进 `mcp-config`，也不进模型工具表。项目机给了登录 shell 时，CLI 的 `SHELL` 会设成它（Nocturne 会话另算：Linux 出借机上固定为客体的 `/bin/bash`；Mac 出借机上由运行器设成项目机的登录 shell，它不是 bash、zsh、sh 或没给时用 `/bin/sh`。见「[Nocturne 出借](#nocturne-出借)」），环境说明里的 shell 会随之变化：bash、zsh 直接显示为 `bash`、`zsh`，其他 shell 显示为「本机 shell (login shell: 名字)」。系统提示不录入原生历史（`snapshot: false`），恢复时会使用当时的项目机信息。Claude Code 2.1.354 单独发送的环境说明里仍有出借机隔离目录、是否 git 仓库、平台、shell 和系统版本。其中 Shell 一行跟着 `SHELL` 和 `CLAUDE_CODE_SHELL` 变；Platform 和 OS Version 用自定义系统提示、`--exclude-dynamic-system-prompt-sections`、`CLAUDE_CODE_DISABLE_ATTACHMENTS`、`CLAUDE_CODE_HOST_PLATFORM`、`CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT` 都改不了，也去不掉。改写这段说明的宿主选项 `toolsMachine` 这个名字仍在 CLI 程序里，SDK 类型到 0.3.358 都没有它。唯一能整段关掉它的是 `--bare`，但该模式不读原生登录，借用无法使用。所以拿到项目机信息时，插件在系统提示里另起一行写明：「Claude Code 自己写的环境说明里，Platform、Shell 和 OS Version 说的是它自己运行的机器，不是执行命令的机器，写命令时以这里为准。」不经 Nocturne 且项目机给了登录 shell 时，CLI 的 `SHELL` 就是它，这句不提 Shell；项目机没给时，CLI 报的仍是出借机的 shell，这句照样提到 Shell。官方开放入口后删掉这句。本机原生会话、封装会话和旧好友流借用不受影响。

### 隔离借用的压缩

1.39.0 起，隔离借用（内置 MCP 和 Nocturne）与普通会话一样，能在缓存过期前压缩上下文：`initialize` 宣告 `compact`，Coda 用 `_coda/session/compact` 请它压缩。何时压缩由项目机上 Coda 自带的会话生命周期插件判断，开关是项目机的 `session.idleCompaction`，项目机不必装本插件，出借机的设置不参与。压缩用出借方的额度，不计入任何一轮的用量。旧的好友流入口和封装会话不能压缩。

- 压缩和普通输入排在同一个队里：CLI 不在、登录变了或运行快到时限，先换一个 CLI 再压；压缩期间来的消息等它结束再交给 CLI。
- 停止会话会停掉压缩，已经交给 CLI、还没开始的也会撤回。
- CLI 在 Coda 请的压缩途中退出时，压缩按失败答复，会话不结束，排着的消息交给新的 CLI。用户手打的 `/compact` 是一轮输入，途中 CLI 退出与其他轮次一样会结束会话（见「[隔离借用的进程](#隔离借用的进程)」）。
- `/compact` 要 Claude Code 开着命令，所以隔离借用不带 `--disable-slash-commands`。其他命令仍不执行：以 `/` 开头的输入和插话（带 `workspace` 的会话里 `/compact` 除外）都标上 `client_composed`，Claude Code 把它们原样交给模型。发布的命令表也只有 `compact`。Skill 工具不在工具清单里，仍不可用。

## 出借隔离方式

1.30.0 起，设置「出借隔离方式」（`claude.lendIsolation`）决定这台机器对外出借 Claude 时用哪种隔离运行时，按出借机单机生效。隔离入口从 `CODA_PLUGIN_SETTINGS` 读取，未设或值无法识别时按 `app-sealed`。

| 设置 | 新会话 | 目录的 `capabilities.isolation` |
| --- | --- | --- |
| 内置 MCP（`app-sealed`，默认） | 只走宿主封装与 MCP 工具桥，不检查 Nocturne | `app-sealed`，就绪状态只看 Claude 自己的模型目录和凭据 |
| Nocturne 系统沙箱（`nocturne`） | 只走本机 Nocturne 沙箱，任何不满足都拒绝打开，不回退内置 MCP | `os-sandbox`，预检未完成时 `catalog.state` 为 `probing`，未通过时为 `installed: false`、`catalog.state: error` 和不超过 200 字的原因 |

**恢复会话。** 会话只能按创建时的隔离方式恢复，方式不符时拒绝打开，ACP 错误为 `-32603`，`data.reason` 为 `isolation-mismatch`，绑定和历史都保留，切回原来的方式后可以继续。会话归属先看 `sandbox-<会话>.json`（文件损坏也算 Nocturne 会话），没有时看原生历史在私有工作区还是在 Nocturne 挂载根下。

**改设置。** 改动立即反映到目录，新打开的会话按新设置运行，已经打开的会话不受影响。切到 Nocturne 时先发布 `probing`，再重新登记 `sandbox-catalog`，由 Core 带最新候选重新探测。上一档还没返回的探测结果直接丢弃。

**旧的好友流入口。** `claude/friend-runtime@1` 的会话流没有沙箱，设置为 Nocturne 时拒绝打开。流先打开、设置后切换的，拒绝在它上面新建或恢复会话，已打开的会话照常继续。

## Nocturne 出借

「出借隔离方式」为 Nocturne 时，隔离借用让 Claude Code 在 Nocturne 里运行，做法同 Antigravity，但只有 CLI 进客体。SDK、ACP 适配、登录来源选择和模型目录都留在出借机上。会话用 SDK 的 `spawnClaudeCodeProcess` 把 SDK 起的 CLI 子进程换成一次 `nocturne-lend run`，走 lend@1 透明标准流（`agent/layer.mjs`）。

**前提。** Claude 不再自带平台包。出借机安装 Nocturne 插件后，Core 通过 `coda/agent-sandbox@1` 发现沙箱，向目录探测和隔离入口提供核验快照。新会话只使用 `nocturne` 提供方已放行、就绪且通过核验的制品。`nocturne-lend version --json` 的 `features` 须含 `transparent-stdio` 和 `workspace`。项目机须在 `coda.workspace-files` 握手里给出 `projectEnvironment.root`。在 Mac 上经 Nocturne 出借需要 Apple 芯片和 macOS 26 以上。

**原生工具（1.32.0 起）。** Claude 在 Nocturne 里用自己的工具读写项目、执行命令，不再挂主控的 `controller` 服务，MCP 只剩协商名单里的具名服务。开放的工具共 12 个：`Read`、`Edit`、`Write`、`NotebookEdit`、`Glob`、`Grep`、`Bash`、`TaskStop`、`AskUserQuestion`、`EnterPlanMode`、`ExitPlanMode`、`ToolSearch`。其余原生工具（联网、定时、子 Agent、Skill 等）都不开放，不读设置文件、不带自动记忆。没有具名服务时，会话不等待任何 MCP 服务。

- `initialize` 带 `coda.workspace-files` 且 Nocturne 可用时，提前完成一次项目机握手，并在 `agentCapabilities._meta.coda.workspaceAccess` 里报 `{ mode: 'provider-mount', root }`。`root` 须是规范的绝对路径。开会话时复用这次握手的结果，不再请求一次。目录探测和内置 MCP 不报。
- 主控工具时期建立的 Nocturne 会话可以直接恢复：历史里记录的旧工具声明会先清掉，之后用原生工具。

**命令转发。** 描述的 `exec.rules` 只把 `/bin/zsh` 设为 `provider`：客体里启动它，就是在项目机上启动一条命令，只带客体的 `TERM` 和 `LANG`，以裸名 `zsh` 启动时，运行器会换成项目机的登录 shell。`/bin/bash` 和 `/bin/sh` 留在客体里。

- 客体的 `SHELL` 固定为 `/bin/bash`。Claude Code 冷启动后首次用 Bash 时会先执行最多两次 `<shell> -c env` 探测环境，这些都在客体里完成，不占用项目机审批，也读不到项目机的环境变量。以上是 Linux 出借机的情况。Mac 出借机上，运行器把 `SHELL` 换成项目机的登录 shell，没写进规则的程序也默认转到项目机，所以这两次探测在项目机上执行。
- 每次 Bash 调用只在项目机上启动一条命令。Claude Code 会在命令后追加 `&& pwd -P >| <临时目录里的文件>`，临时目录在客体私有 HOME 里时项目机上没有这个路径，在项目机上时也用不着写。`CLAUDE_CODE_SHELL_PREFIX` 先在客体里去掉这一段，再以裸名 `zsh -c` 启动其余内容，命令原文和退出码不变。裸名经客体的 `PATH`（`/bin:/usr/bin`）命中 `/bin/zsh` 规则，运行器据此对齐为项目机的登录 shell，项目机没装 `/bin/zsh` 也能执行；写成绝对路径则不会对齐。
- 每条命令都从项目根目录开始（`CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR=1`），`cd` 不跨命令保留。
- 私有 HOME 里的 `.claude/shell-snapshots` 是一个空文件。Claude Code 因此不拍环境快照，命令里也不会去读项目机上没有的快照文件。

**客体的 `git`（1.37.3 起）。** Claude Code 会自己启动 `git`（不经 Bash），在客体里跑就要隔着网络挂载遍历仓库，看得到整台项目机时还会跟到工作区以外的 worktree `.git/`。所以客体的 `/usr/bin/git` 和 `/bin/git` 只有两种结果：

- **交给项目机。** 项目机在 `coda.workspace-files` 握手的 `projectEnvironment.readonlyPrograms` 里声明了 `git`，运行器又支持时（Linux 要 `features` 含 `exec-read`，Mac 另要 `exec-read-local`），两个路径各下发一条 `provider-read`：`program` 为 `git`，`argv0` 为 `false`，`local` 在 Linux 上是 `/bin/false`，在 Mac 上是 `/usr/bin/false`。项目机做一次只读运行，不弹审批卡；它不接这次运行时，客体里启动的是 `local`，命令以失败结束。Mac 上这两个路径同时移出 `view.absent`。
- **隐藏。** 否则（旧项目机、旧运行器，以及没有项目机信息的目录探测），客体里没有 `git`：Linux 上是两条 `exec.rules` `refuse`（`ENOENT`），Mac 上两个路径留在 `view.absent`。

Mac 上只有项目机声明了 `git` 时，预检才会多读一次运行器的 `version --json` 查 `exec-read-local`，读不到就按隐藏处理。Bash 里写的 `git` 命令照旧在项目机上执行，不受这两种结果影响。

**看到整台项目机（1.37.0 起，目前只在 Linux 出借生效）。** Claude Code 会把后台命令的输出、太长的结果写进自己的临时目录，再让模型用 `cat` 或 `Read` 去看。命令在项目机上跑，这个目录却在出借机上，`cat` 就读不到。所以运行器的 `features` 含 `machine-tree`，项目机又在 `projectEnvironment` 里给了 `sessionTmp` 时：

- 描述的 `requires` 加 `machine-tree`，客体看到项目机的整棵目录树，路径与项目机相同。仍在出借机上的只有 Claude Code 自己运行要用的 `/usr`、`/bin`、`/sbin`、`/lib`、`/lib32`、`/lib64`、`/libx32`、`/etc`、`/proc`、`/sys`、`/dev`、`/run` 和客体的 `/workspace`（含私有 HOME）。这张名单由运行器定死，不随出借机的系统配置变（解析器配置指到 `/var` 之类的目录也不占用它），插件照它判断。这些路径用 `Read` 读到的是出借机的内容，要看项目机的就在 Bash 里 `cat`。
- `CLAUDE_CODE_TMPDIR` 指到 `sessionTmp`，即项目机给这个会话的临时目录，与在项目机上直接运行时是同一处。命令的输出和读它的命令因此在同一台机器上，任务的输出文件、`Read`、`cat` 看到的一致。登录凭据、`CLAUDE_CONFIG_DIR` 和 HOME 不动，仍在出借机的私有目录。
- 在工作区以外，`Grep`、`Glob` 仍在客体里遍历挂载，很慢；说明里提醒 Claude 改在 Bash 里用 `rg`、`grep` 或 `find`。
- 代价：命令的输出由 Claude Code 写回项目机，每条命令多约两次往返。

缺任一样（旧运行器、旧后端），或工作区、临时目录在上面那些出借机目录之下时，照旧只挂工作区，临时目录在私有 HOME 里。

**搜索交给项目机（1.36.0 起，目前只在 Linux 出借生效）。** 工作区在客体里是一条网络挂载，`Grep`、`Glob` 在客体里遍历它会超过 20 秒。Linux 运行器的 `features` 含 `exec-read` 时，描述多两样，缺一不下发：

- `exec.rules` 里一条 `provider-read`：`/usr/bin/rg`，`program` 为 `rg`，`local` 是 `harness.source`，`argv0` 为 `rg`。
- `harness.env` 里 `USE_BUILTIN_RIPGREP=0`。Claude Code 因此在客体的 `PATH`（`/bin:/usr/bin`）里找 `rg`，找到的就是这条规则。

启动 `rg` 时，运行器让项目机做一次只读运行，参数原样转发，项目机怎么跑由它的登记表决定。项目机不跑时（旧后端、工作目录不在工作区内等），客体里以 `rg` 之名启动 Claude Code 自己的二进制，它这样启动就是 ripgrep；这条回退仍在客体里遍历挂载，不比原来快。这类运行不弹审批卡。没有 `exec-read` 的运行器收不到这两样。

**审批。** 审批分两层，各管各的。

项目机侧是常规审批的唯一门禁。`coda.workspace-files` 按项目机自己的档位执行，出借机不知道也改不了这个档位：

| 项目机档位 | 写文件 | 执行命令 |
| --- | --- | --- |
| `safe`（只读） | 拒绝（`EROFS`） | 拒绝（`EACCES`） |
| `manual`（默认） | 弹卡，可选择本会话放行工作区写入 | 逐条弹卡 |
| `full` | 直接执行 | 直接执行 |

会话自己的临时目录（`sessionTmp`）例外：写它在各档都直接执行，一轮结束后也能写，后台命令的输出才不会断。只放行这一个目录，别的会话的临时目录和项目外的位置照上表。

出借侧的会话有四档，运行中可以切换，其他档位不可用：

| 会话模式 | Claude Code 内部模式 | 行为 |
| --- | --- | --- |
| `default`、`bypassPermissions` | `bypassPermissions` | 不弹常规审批卡，交给项目机决定 |
| `plan` | `plan` | 直接拒绝 Bash 和写文件，只允许写计划文件 |
| `dontAsk` | `dontAsk` | 直接拒绝 Bash 和写文件 |

- 前两档遇到 Claude Code 自带的安全检查，先把原因退回 Claude 改写，规则同普通会话。连续退回 3 次仍没过，第 4 次由出借侧弹卡确认，因为项目机可能正处于 `full`。批准后仍按项目机的档位执行。
- `plan` 和 `dontAsk` 的拦截由 `PreToolUse` 钩子完成。Claude Code 自己判定为只读的命令不会请求许可，只靠 `canUseTool` 拦不住。
- `AskUserQuestion` 和 `ExitPlanMode` 照常询问。Claude 自己进入计划模式（`EnterPlanMode`）时，会话模式同步为 `plan`；计划获批后，出借侧回到进入计划前的模式。
- 卡片上只留本会话范围的规则建议，不展示写设置文件、增删目录、切换模式的建议。

**预检摘要（仅 Mac）。** 出借机算出 SDK 平台包里 `claude` 的 SHA-256 写进启动描述的 `harness.sha256`，启动的就是 SDK 自己会启动的那个文件，运行器启动前按真实文件重核，预检之后被替换会拒绝启动。目录探测和隔离会话共用插件状态目录里的摘要缓存，CLI 文件变化后重新计算。会话打开后各轮消息不重复检查。

**准入。** 在会话打开（`session/new`、`session/load`）时检查，之后各轮不再查。下列情况都拒绝打开，ACP 错误为 `-32603`，`data.reason` 带原因码：

| 情况 | 原因码 |
| --- | --- |
| Bedrock、Vertex、Foundry 依赖出借机的云服务凭据文件 | `cloud-login` |
| 未安装提供方 | `provider-missing` |
| 未放行（仍带放行开关的旧版 Nocturne 插件）、待初始化 | `not-enabled`、`needs-setup` |
| 平台不支持、缺制品、制品损坏、协议或特性不兼容 | `platform-mismatch`、`artifact-missing`、`artifact-invalid`、`protocol-mismatch`、`feature-missing` 等 |
| 算不出 Claude CLI 的摘要（仅 Mac） | `check-failed` |
| 项目机没给工作区 | `workspace-missing` |

恢复 Nocturne 会话时也做同样的检查，说明前加「这个会话在 Nocturne 里建立，Nocturne 未就绪：」。原因不包含原始报告、路径或摘要。

**旧会话。** Nocturne 会话按会话 ID 保存提供方和实现名，升级后可继续使用同一提供方。没有绑定的旧会话按原生历史所在的 cwd 判断，私有工作区属于内置 MCP，项目机挂载根只允许原 Nocturne 提供方。恢复成功后补记绑定。

**轮次。** 一次 `nocturne-lend run` 覆盖 CLI 的整个生命期，各轮都在里面跑。运行器的时限和资源上限因此按整个进程计。运行器支持不限时的，不写时限；还要求写时长的旧运行器写 4 小时，超过 1 小时的运行会在下一轮开始前换掉（见「[隔离借用的进程](#隔离借用的进程)」）。连接断了又接回同一个 CLI 时，它还在原来那次运行里；只有 CLI 要重新拉起时才是一次新的 `nocturne-lend run`，用原生 `--resume <会话>` 接上。`nocturne-lend` 的私有目录就是会话的 `claude-private`，客体 HOME `/workspace/view/home` 对应出借机的 `claude-private/home`，跨运行保留。客体的 cwd 就是 `state running` 给的对齐挂载根，私有历史按这个路径找回，出借机上的 `getSessionInfo`、标题读写也按它查找。发给模型的环境说明里，工作目录是项目机路径。

**宿主路径映射。** 描述里 `requires` 至少包含 `workspace`、`transparent-stdio`。程序是 SDK 平台包里的原版 `claude`，argv 和 env 都取自 SDK：

- `--mcp-config` 文件读出后，作为 `home.files` 的 `.coda-mcp.json` 写进私有 HOME，参数改为客体路径。其他落在私有 HOME 下的参数路径换成 `/workspace/view/home/…`。
- `CLAUDE_CONFIG_DIR` 换成 `/workspace/view/home/.claude`，`CLAUDE_CODE_TMPDIR` 换成模板的 `/workspace/view/home/.tmp`，看得到整台项目机时换成 `sessionTmp`。`TMPDIR`、`HOME` 用模板的值。宿主临时目录不进客体，MCP 配置也已经放进 HOME，所以不需要映射。
- env 只保留 Claude Code 自己的变量（`CLAUDE_*`、`ANTHROPIC_*`、`ENABLE_*`、`DISABLE_*`、`BUN_*`、`MCP_*`）以及 `TZ`、`SHELL`。出借机的语言环境不带进去，用模板的 `LANG=en_US.UTF-8`。其他值是出借机路径的变量一律去掉。`CLAUDE_SECURESTORAGE_CONFIG_DIR`（出借机原生凭据目录）不进客体。
- `SHELL` 固定写 `/bin/bash`，Mac 出借机的运行器会换成项目机的登录 shell。项目机的登录 shell 写在系统提示里。
- `startupFiles` 列出 Claude Code 启动时要找的工作区文件：`AGENTS.md`、`CLAUDE.md`、`CLAUDE.local.md`、`GEMINI.md`、`.mcp.json`、`.git`、`.gitignore`、`.ignore`、`.rgignore`、`.claude/CLAUDE.md`、`.claude/settings.json`、`.claude/settings.local.json`、`.claude/rules`、`.claude/agents`、`.claude/commands`、`.claude/skills`、`.claude/output-styles`、`.claude/scheduled_tasks.json`、`.claude/workflows`。运行器据此在客体启动前一次预热。只有 `features` 含 `startup-files` 的运行器（2.7.0 起）会收到这个字段，发给旧运行器前会去掉，因为旧运行器遇到不认识的字段会拒绝整份描述。Mac 上不把它写进 `requires`。
- 客体里的 127.0.0.1 是客体自己的，所以出借机回环上的服务（MCP 回环、本机模型端点）改用 `loopback.nocturne.test:<端口>` 访问，再由 `network.tcp` 指回 `127.0.0.1:<端口>`。
- `view.absent` 去掉托管设置和 git 等路径（不含 `/bin` 下的 shell；git 由项目机运行时不去掉，见上文「客体的 `git`」）。客体不能访问项目机的钥匙串。

**凭据。** `ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN` 和 `CLAUDE_CODE_OAUTH_TOKEN` 由 `harness.env` 传入，客体不声明凭据文件，拒绝执行 `/usr/bin/security`。`CODA_CLAUDE_OAUTH_TOKEN_FILE` 仍在出借机展开成 OAuth token，优先于云服务商设置。模型目录继续由出借机 SDK 探测，没有登录时 `readiness.credentials.state` 为 `missing`。

原生登录还要求 `credentials` 和 `credential-writeback`。客体的 `USER` 固定为 `claude`，`/usr/bin/security` 由 Nocturne 的 `provider` 处理。凭据服务名为 `Claude Code-credentials-` 加客体 `CLAUDE_CONFIG_DIR` 的 SHA-256 前八位。CLI 回退写入的 `$CLAUDE_CONFIG_DIR/.credentials.json` 与该钥匙串条目共用一份虚拟凭据。

出借机沿用 app-sealed 的 `CLAUDE_SECURESTORAGE_CONFIG_DIR`（未指定时用原配置目录），按该目录和出借机的 `USER` 用 `/usr/bin/security` 读取钥匙串。条目不存在时才读该目录里的 `.credentials.json`。刷新和回退写入都先重读正本，来源或内容变了就返回冲突。核对通过后用 `security -i` 的 `add-generic-password -U` 更新原条目，文件来源则原子替换原文件。客体请求删除一律拒绝并记日志。写回命令超过 `security -i` 的 4096 字节限制时拒绝写回，避免凭据进入进程参数。

### Linux 原生沙箱

1.29.0 起，Linux x64 出借机上，Nocturne 借用会话的 CLI 在 `nocturne-lend` 的原生沙箱（`linux-native`）里运行。其他架构不支持。上文的钥匙串、`view.absent` 和 `loopback.nocturne.test` 只用于 Mac。

1.34.0 起需要 Nocturne 运行器 2.7.0：运行器由插件的同一个服务用户直接启动，不再有专用账号。插件经 `check` 和 `run` 拉起它时，如果自己的环境里有 `XDG_RUNTIME_DIR`，会原样传给它，供它访问这个用户的 `systemd --user`。

**准入。** 除上文的情况外，Linux 上还会拒绝：

- 模型地址不合规：`ANTHROPIC_BASE_URL` 是非回环的 `http` 地址或无法解析（`plain-endpoint`）。
- 使用原生登录又设置了 `CLAUDE_CODE_CUSTOM_OAUTH_URL`（`custom-oauth-url`）。
- 运行器的 `features` 不含 `startup-files`，即 2.7.0 之前的版本（`feature-missing`，提示升级到 2.7.0）。旧版把私有 HOME 放在专用账号名下，插件读不到，所以直接拒绝，不启动它。
- `nocturne-lend check` 未通过、超时（30 秒）或名额已占用（`busy`）。

目录探测要求预检的 `supported` 和 `ready` 通过。打开会话时另带 `CODA_ISOLATED_DIR`，还要求 `startable` 通过且退出码为 0。拒绝码取自报告的 `readiness.reason`（小写字母、数字和连字符，最长 64 个字符，如 `busy`、`engine-changed`；缺失或不合格时为 `unavailable`）。公开说明取自 `readiness.message`，要求是不含换行和 NUL 的非空字符串，否则用插件对该码的说明；插件没收录的码说明为 `Nocturne 预检拒绝（<码>）`。打开会话被拒时，ACP 错误的 `data.reason` 带上拒绝码。`readiness.detail` 和 stderr 不对外展示。

**描述。** `requires` 为 `workspace`、`transparent-stdio`、`linux-native`、`linux-exec`、`startup-files`，`harness.sha256` 是本机 CLI 的摘要。`startupFiles` 同上。显式凭据（`ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`CLAUDE_CODE_OAUTH_TOKEN` 或 `CODA_CLAUDE_OAUTH_TOKEN_FILE`）经环境变量传入。未设置 `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` 时补 `1`。

`linux-exec`（1.32.0 起）用来把 shell 转发到项目机，需要 Nocturne 运行器 2.5.0。旧运行器会拒绝打开并提示升级，命令不会改在出借机上执行。

**原生登录（1.30.0 起）。** 没有显式凭据时使用出借机的 Claude 登录，`requires` 再加 `credentials` 和 `credential-writeback`，需要 Nocturne 运行器 2.4.0。旧运行器会拒绝打开，并提示升级。

- 客体只拿到 `.credentials.json` 里的 `claudeAiOauth`，`mcpOAuth` 等其他字段不进客体，出借机改动它们也不算冲突。文件不存在或没有登录时按未登录处理。
- 客体刷新登录后写回出借机的正本。写回时持有 Claude CLI 同用的 `.storage-write.lock`，最多等 4.2 秒，超过 15 秒没动的锁视为遗留并接管。锁目录里放一个只属于本次持有者的 `holder-<标识>` 文件，接管和释放都不会删掉别人刚拿到的锁。拿到锁后重读正本：登录已变则返回冲突，已退出则拒绝。只替换 `claudeAiOauth`，其他字段原样保留。正本是符号链接时写到真实文件，锁也建在真实目录里。
- 客体请求删除登录一律拒绝。
- 会话停止时，第一次 `SIGTERM` 先结束输入，留最多 3 秒让在途的刷新写回，然后才停止运行器。`SIGKILL` 或再次停止立即生效。

网络默认拒绝，只放行下列目标：

- 没有设置 `ANTHROPIC_BASE_URL` 时，放行 `api.anthropic.com:443`。
- 设置了 `https` 地址时，只放行该主机和端口。
- 使用原生登录时，另外放行刷新登录用的 `platform.claude.com:443`。
- 出借机回环上的 MCP 和模型服务，`localhost`（不分大小写）和 `127.0.0.1` 在 URL 里都写作 `127.0.0.1:<端口>`，授权键写作 `loopback.layer.test:<端口>`。

**会话历史。** 运行器与插件是同一个用户，私有 HOME 就是会话目录下的 `home/`，插件在两次运行之间直接读写它。`run` 和 `check` 用会话目录作为 `CODA_ISOLATED_DIR`。插件不再调用 `nocturne-lend home` 和 `nocturne-lend forget`。

- `sandbox-<会话>.json` 除绑定外还记录 `cwd`、`hasHistory`（首轮成功后写入）和 `title`。标题只存在这里，不写进原生历史。
- 首次启动 `nocturne-lend run` 前先写入绑定，启动中途失败也保留，这样已写下历史的会话仍只能在 Nocturne 里继续。
- 历史在 `home/.claude/projects/<cwd 编码>/<会话>.jsonl`。恢复会话前读取它，清掉过期的工具快照后原子写回（0600，缺的目录建为 0700）。文件不存在就是没有历史。
- 客体可以在自己的 HOME 里留下符号链接，插件读写历史时任何一级都不跟随。链接、非普通文件或读不了都报「无法读写 Nocturne 里的 Claude 会话历史」。
- 删除会话时直接删掉整个会话目录，私有 HOME 和绑定文件都在里面，不需要运行器。
- `.claude.json` 的身份标识不会同步进沙箱。
- 2.7.0 之前建立的 Linux 沙箱会话，历史留在旧专用账号名下，升级后无法恢复（「原生 Claude 会话不存在」）。删除这类会话只删会话目录，专用账号下的残留要由本机管理员清理。

**端到端验证。** 在 Mac 上用 nocturne `make release` 产物，将 `LEND_E2E_RELEASE` 指向其 `dist/release`，运行 `node --test test/plugins/claude/nocturne-e2e.test.mjs`。一个用例直接启动原版 CLI，检查客体 `security` 成功取件、本地假模型收到假 OAuth 令牌。另一个用例经 SDK 隔离入口在一次运行里跑两轮，再重开连接，检查会话恢复。

## MCP 配置不进命令行

Coda 交来的 MCP 服务（含 `coda` 服务 `env` 里的令牌 `CODA_TOKEN`）若交给 SDK 的 `mcpServers`，会被写成 `--mcp-config '<JSON>'` 放进 Claude 进程的命令行参数，同一台机器上别的用户看得见。
会话打开时在临时目录下（封装和借用使用各自私有的 TMPDIR） `mkdtemp` 建目录（0700），把 `{ mcpServers }` 写进里面的 `mcp.json`（0600），用 `extraArgs` 交 `--mcp-config <路径>`。
入口这一侧，令牌不再进命令行，只写进这个文件；会话结束（进程被关、查询自己结束）时连目录一起删。进程崩溃留下的目录不另外清理：令牌随托管记录作废，系统临时目录也会自己回收。普通会话没有 MCP 服务时不建目录。封装和借用仍写入严格空配置。

## 普通会话的临时目录

Claude Code 自己会在系统临时目录下建 `claude-<uid>/<cwd 编码>/<原生会话号>/`（里面是 `scratchpad`、`tasks`），它没有回收，会话多了会写满磁盘。
Coda 给会话一个临时目录时（环境变量 `CODA_SESSION_TMP`，绝对路径），入口把它交给 Claude Code 的环境变量 `CLAUDE_CODE_TMPDIR`，上面的目录就建在
`<CODA_SESSION_TMP>/claude-<uid>/…` 下，系统提示里告诉模型的 scratchpad 路径也跟着变；`resume` 恢复的原生会话照样生效，选了模型服务而另起的查询也一样。
实地核对过（SDK 0.3.322）：新会话与 `resume` 的 scratchpad 都在给定目录下。

- **什么时候没有：** `CODA_SESSION_TMP` 没有值时不设 `CLAUDE_CODE_TMPDIR`，和以前一样放在系统临时目录。旧的后端（含已发布的正式版）和没有状态根的后端不给这个变量。
- **谁回收：** Coda。它在启动 Agent 之前建好这个目录，会话归档、宽限期到了、进程关掉之后连同里面的东西一起删；插件不删，也不监听归档。
- 已经留在 `/private/tmp/claude-*` 下的存量目录不在这里处理。
- 上一节的 `coda-claude-mcp-*` 会话结束时由入口自己删，不在这个目录里。

## 会话 Shell 执行器

宿主提供 `CODA_SESSION_SHELL_EXECUTOR` 时，Claude 适配器在会话的临时目录生成 SDK 所需的 Shell 启动器。
它用执行器传递命令、输入输出、退出状态和工作目录。没有执行器时，SDK 按自己的方式启动 Shell。

## 会话怎样结束、结束后怎么答

SDK 的查询自己结束（Claude 进程被杀、崩溃、正常退出）时，入口把原因记下来（隔离借用空闲时退出的不算会话结束，见「[隔离借用的进程](#隔离借用的进程)」）：查询抛的错误文字（SDK 已把原生进程的退出码或信号和 stderr 末尾几行写在里面），没有错误就写「Claude SDK 查询结束，没有给出错误」。
原因写进插件的 stderr 日志（`Claude 会话结束：…`），并放进还在进行的那一轮的错误信息（`Claude 会话已结束：…`）。Coda 主动关闭的会话不写日志。

这些错误都标 `session_ended`（原生会话或进程已结束，不是上游服务的问题，Coda 不按服务故障重试）。`input` 只写插件能确定的：正在跑的那一轮的输入是 `accepted`，排在它后面没跑过的是 `not_accepted`，没有一轮在跑时输入有没有被读走说不准，不写。

会话已结束后再来的 `session/prompt` 当场拒绝，错误文字是 `Claude 会话未在运行：<原因>`，标 `session_ended`、`input: "not_accepted"`（输入没有进原生会话，Coda 整条重发）。
换模型服务时重启查询失败、输入还没交给新查询的，同样是 `session_ended` + `not_accepted`；失败本身已带别的类别（如额度、服务）的保留原类别，类别允许 `input` 时补上 `not_accepted`（`auth_required` 不带 `input`，原样保留）。换用另一份登录时令牌读不了，会话并没有结束：输入以 `auth_required`（`login: "Anthropic OAuth"`）拒绝，原来的 CLI 留着，下一条输入再读一次。设置项请求（`session/set_config_option`）只带原因，不带标记。

## 提问的补充说明与附件（1.43.0 起）

提问表单带 `_meta.coda.supplement: { "images": true }`，答案之外还能收一段文字和图片（Coda 放在表单结果的 `_meta.coda.supplement`，ACP 内容块）。本机和出借一样。

- **文字**（含 Coda 列出的文件路径）写进最后一题的 `annotations[题目].notes`，Claude Code 把它和答案一起写进工具结果。一张卡有多题时前面注明「对整张卡的补充（不只这一题）」。
- **图片**作为一条 `priority: "next"` 的用户消息插进正在进行的这一轮，两者在同一次模型请求里到达。为此有图片时答案要等 Claude Code 报告收到了那条消息（`command_lifecycle`）才交，最多等 2 秒，超时照交；等的时候停止这一轮，按停止处理。没有图片时不等。它和插话一起记账：这一轮的结果认下它之后才结束，停止这一轮时没被取走的一起丢掉。Coda 的时间线里不多出用户消息。Messages API 不收的格式（JPEG、PNG、GIF、WebP 之外）和没有数据的图片块跳过，路径仍在文字里。
- 子 Agent 的提问只声明 `{}`：用户消息只能进主线程，图片以路径给它。
- **选项的图片**：选项的 `preview` 里有本机图片（`![说明](/绝对路径)`）、`label` 和 `description` 里没有时，第一张接在这一项的说明后面，卡片把它画成这一项的图片；`preview` 的其它文字和网页图片不显示。交回的值仍是原来的 `label`。

## 提问被拒绝

Claude 的提问（AskUserQuestion）是一张表单，回包不是 `accept` 就回给 Claude `deny`。宿主当场拒绝表单（回 `decline`，`_meta.coda.reason` 是非空文字，协议「宿主当场拒绝表单」）时，`deny.message` 就是这段文字原文；
不带 reason 的 `decline` 与 `cancel` 仍是「用户取消了问答」。

## 失败怎样分类

一轮失败时，入口（`agent/errors.mjs` 的 `claudeFailure`，纯函数）只按最终错误标失败类别（协议 `failure.json`），重试策略归 Coda，插件里没有重试或等待。
Claude Code 自己的重试（`system/api_retry`，登记为隐藏）发生在轮次结果之前；重试用尽后才有带 `error` 类别的合成助手消息和失败的 `result`，只有它们到分类函数，所以重试中的轮次不会提前失败。

| 最终错误 | 标记 |
| --- | --- |
| 明确的用量或余额用尽（`You've hit your … limit`、`Credit balance is too low` 等） | `quota_exhausted`，上游给出窗口重置时间时带 `resetAt` |
| 网络：`ECONNRESET`、`ECONNREFUSED`、`ETIMEDOUT`、`ENOTFOUND`、`EAI_AGAIN`、`socket hang up`、`fetch failed`、`Unable to connect to API`、`Request timed out`、TLS 握手失败、传输中断 | `service_unavailable` |
| 上游：5xx、408、`overloaded_error`、529、`api_error`；Claude Code 的 `overloaded`、`server_error` 类别 | `service_unavailable` |
| Cloudflare 的拦截或挑战页（状态码加 `cloudflare`、`cf-ray`、`Just a moment`、`Attention Required`），先于「认证失败」判断：Claude Code 把它的 403 页报成 `authentication_failed`，这里不再当认证失败 | `service_unavailable` |
| 登录凭据明确失效：`Failed to authenticate: OAuth session expired and could not be refreshed`（Claude Code 自己的文案，真实样本）；类别须是 `authentication_failed` 或没有类别，且不是用量、服务故障 | `auth_required`，`login: "Anthropic OAuth"` |
| API key 错或缺失（`Invalid API key`）、权限不足、仅有 401 或 403、上下文超长、账单、请求参数错误、证书错误、普通 429、被中止 | 不标 |

证书与 TLS 配置错误（正文里出现 `certificate` 或 `altnames`，如 `unable to get local issuer certificate`、`certificate has expired`、`Hostname/IP does not match certificate's altnames`；以及不带这个词的 Node 证书错误码，如 `DEPTH_ZERO_SELF_SIGNED_CERT`、`UNABLE_TO_VERIFY_LEAF_SIGNATURE`）先按文字排除，**即使 Claude Code 把它们归在 `server_error`**：它把连接错误合成为 `Unable to connect to API: <原因>` 并标 `server_error`，代理拦截 TLS、没配 `NODE_EXTRA_CA_CERTS` 这类永久性配置错误重试也不会好，照普通错误报，完整原因留给用户。

`auth_required` 以普通执行错误（-32603）报，不带 `input`、`retryAfterMs`、`resetAt`。

`service_unavailable` 的 `input` 是 `accepted`：失败来自轮次的结果，原生会话已经收下并开始处理这一轮；会话自身失败时仍在排队、从未运行的 prompt 是 `not_accepted`，Coda 重投原输入。文字里有 `Retry-After` 或 `retry after` 时带 `retryAfterMs`（毫秒）。

## 认不出的东西

Claude Code 会自己长出新东西：SDK 升级带来新的消息类型，服务端让模型返回新的内容块，模型多了新的原生工具。
入口不认识时若悄悄丢掉，用户就看不到本该看到的。入口为此有三层防范：

1. **登记**（`agent/registry.mjs`）：锁定的 SDK 的每种消息（`SDKMessage` 的类型与子类型，如 `system/init`）、助手消息与用户消息里的每种内容块，
   各注明转给 Coda 还是明确不显示，附一句原因。SDK 没有声明、却照样转来的几种内部消息（`system/post_turn_summary` 等）也登记为不显示。
2. **升级检查**（`test/plugins/claude/sdk-registry.mjs`，`npm test` 里跑）：用 TypeScript 编译器的类型检查器（仓库的 devDependency `typescript`）
   读锁定 SDK 入口导出的 `SDKMessage`，展开联合取每个成员 `type`、`subtype` 的字面量，再顺着助手、用户消息 `message.content` 的元素类型
   展开内容块的联合取 `type`，有没登记的就失败并列出来。别名、交叉类型、再导出与泛型都由检查器解析；`type`、`subtype` 不全是字符串字面量的
   （比如 `string`）判失败并说出是哪个成员，不会悄悄放过。
3. **运行时报告**：Coda 在 `initialize` 的 `clientCapabilities._meta.coda.unrecognized` 里表示收，入口才发 `_coda/unrecognized`
   （协议 5.4.0，`docs/agent-protocol.md`「没适配的东西」），同一会话同一 `name` 只报一次；没表示就什么都不发，下面的后备显示照旧。
   - 没登记的消息报 `sdk:<type>/<subtype>`（没有子类型的报 `sdk:<type>`），没登记的内容块报 `block:<type>`，都是 `kind: output`。
     消息和助手消息里的内容块带文字的（`text`，字符串或文字块的 `content`，消息的 `message.content`）照常显示成 Claude 的回复，报 `lost: false`；
     没有文字的报 `lost: true` 并附一句说明。结果、助手与用户消息、流式事件、额度事件不论子类型都按类型处理，子类型没登记也报 `lost: false`。
   - 用户消息是给模型的输入（工具结果、Claude Code 补的说明等），不是 Claude 说的话：里面没登记的内容块只报不显示，`lost: true`，
     会话里留一条「没有显示」的说明。
   - 每轮开始的 `system/init` 列出模型能用的工具，和已知清单 `agent/known-tools.json` 对照，清单里没有的报 `tool:<名字>`（`kind: tool`、`lost: false`）。
     MCP 工具（`mcp__` 开头）是用户配的，不比。清单是锁定 SDK 在本入口的启动选项下 `system/init` 列出的工具，加上入口另外认识的
     （`agent/tools.mjs` 里的、旧版 Claude Code 的）。

### 升级 SDK 时

1. 升 `@anthropic-ai/claude-agent-sdk` 的 PR（Dependabot 开的，或手动改版本并更新 `package-lock.json`）先要让 `npm test` 里的升级检查通过：
   `node test/plugins/claude/sdk-registry.mjs` 列出新 SDK 有、登记表没有的消息类型与内容块。
2. 逐个看新 SDK 的 `sdk.d.ts` 与它带的 `@anthropic-ai/sdk`：要显示的在 `agent/session.mjs` 里处理，再登记为转给 Coda；不显示的登记并写明原因。
   检查读不出声明时，按报错补读法或改登记，不要跳过。
3. 用新 SDK 跑一轮真实会话，把新出现的原生工具加进 `agent/known-tools.json`（会话里没登记的工具会报成 `tool:<名字>`，遥测按 Agent 版本计数）；
   要按读写、命令等显示的，同时在 `agent/tools.mjs` 里归类。
4. 装好新版依赖后跑 `node plugins/claude/scripts/generate-model-catalog.mjs`（联网取公开模型目录），提交更新的 `agent/catalog.json`（见「[模型名单](#模型名单)」）；没跑的话 `npm test` 会失败。

### SDK 0.3.312 → 0.3.322（2026-11-13）

依据 npm 发布包的 `sdk.d.ts` 对比和 [SDK CHANGELOG](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md)；消息联合只新增 `system/session_writes_lost`，内容块类型无新增。保持升级前功能，不打开新的开关。

| 新消息、事件或字段 | 去向 |
| --- | --- |
| `system/session_writes_lost`；`error_code: ENOSPC/EDQUOT`、`lost: transcript/global_config`、`transcript_session_ids` | `registry.mjs` 登记为有意忽略。SDK 明确允许忽略；已收到的结果不变，Coda 自己的记录照旧，不将其报为没适配。 |
| `task_type: mcp_task` | `waits.mjs` 的普通 `task`（与 `local_bash` 一样），沿用开始、转后台、快照、结束、停止；不打开 `CLAUDE_AUTO_BACKGROUND_TASKS`。 |
| result 的 `credential_expires_at`（成功与失败均可带） | 有意不消费；登录仍由现有认证及资源路径管理，不增加到期时间展示或跨层参数。 |
| `startup_failure_reason: sandbox_required_unavailable / initialize_not_first / config_file_invalid` | 仍按 `result/error_during_execution` 处理，`errors` 原文经 `errorText`、`claudeFailure` 报执行失败；不额外按原因改变重试策略。 |
| hook 回调失败的 warning | 既有 `system/notification` 登记为运行机通知、有意不显示；不启用新增 `HookCallbackMatcher.onFailure: block`。默认 `continue` 不变。 |
| `agentProgressSummaries` 延后或省略摘要 | 既有 `system/task_progress` 有意忽略；等待项靠生命周期，不靠心跳或摘要。 |
| control initialize 的 `hook_on_failure_supported`；响应的 `pending_elicitation_requests` | SDK 控制层使用；插件只取模型、命令、账号，不自行接管控制响应或重放表单。现有表单继续经 `onElicitation`。 |
| `set_has_subscribers` 控制请求、MCP call 的 `check_permissions`、readFile 的 `lossy` | 控制层接口，插件不调用；不增加订阅、直接 MCP 调用或文件读取功能。 |
| 真实会话 init 的 `ArtifactComments / ArtifactData / DesignSync / SendToProject / SendToProjectContext` | 补进 `known-tools.json`；沿用通用工具调用及结果，不误报未适配。发布包 `BUILTIN_TOOL_NAMES` 两版相比没有新增名。 |
| `TaskCreate` 结果的 `task.description`；Read 不再返回 `file_unchanged` | 沿用 `tool_result` 的既有工具结果处理，不按这些字段分支。 |
| `prewarm` 进入 `/core`；`Settings.permissions.blockWritesOutsideWorkingDirectories / blockReadsExemptPaths / workingDirectoriesAsGiven / denyInsteadOfPrompting`、`disableReplyCheck / disableWindowsBashCommandSplit`；`PushNotificationInput.status` 可省略 | 有意不启用；继续使用现有 `query`、Stop hook 和设置。 |

ACP 2.6.0 只使用默认 stable v1。逐项经过真实连接的解析测试：`initialize` 保留 `clientCapabilities._meta.coda.unrecognized`；`new/load` 保留目录、MCP 配置及其环境变量、`systemPrompt`、`_meta`；`prompt` 保留文本及内容块的 `_meta`；配置值与模式照常到达处理器；`_session/steering`、`_coda/wait/stop`、`_coda/session/compact` 沿用原自有解析器。未发现 Coda 用到的字段被新版裁掉，因而没有新增解析器。`new/load` 原注释中“schema 不认识 systemPrompt”在 2.6.0 已不成立。

### SDK 0.3.333 → 0.3.354（2026-12-22）

`sdk-registry.mjs` 检查无新增消息或内容块类型。真实会话 init 新增原生工具 `SavePlugin`，补进 `known-tools.json`，沿用通用工具调用及结果，不误报未适配；未在 `tools.mjs` 单列归类。

## 额度与登录

环境设置负责登录，资源页的「Claude」显示会话报告的套餐额度。

- **额度从哪来**：只来自这台机器上 Claude SDK 会话自己的报告，不看本机 Claude CLI 的登录（不读 `~/.claude` 的凭据与钥匙串，也不临时启动 CLI 问 `/usage`）。
  Coda 的 Claude 会话常用 setup token，它没有 profile 权限，问不到 `/usage`，也不一定与本机 CLI 是同一个账号；
  而会话里的 CLI 在套餐窗口的已用比例或重置时间变动时发 `rate_limit_event`，入口从中读出窗口，
  经 `_coda/quota`（`{ sessionId, resourceType: 'limits', accountId, windows: [{ id, label, usedFraction, resetsAt }] }`）报给 Coda，
  Coda 写进会同步的目录记录，资源页实时显示，不再经插件状态目录里的文件，也不进会话历史。
  `unifiedWindows`（新版 CLI 的内部字段，升级 SDK 时要复核）每次带全部窗口，旧版只带顶层的 `rateLimitType`、`utilization`、`resetsAt`（当前受限的那个）；
  两处都有时取前者。`id` 是上游的窗口键（`five_hour`、`seven_day`、`seven_day_opus`、`seven_day_sonnet`、`seven_day_overage_included`），不认识的键、已用比例不是非负数或重置时间不是 Unix 秒的窗口丢掉，一个不剩就不发；
  `usedFraction` 是 0 到 1 的小数（超过 1 按 1），`resetsAt` 是 UTC 的 ISO 时间。只带这条事件里有的窗口，身份已确定时每条可归属的事件都发，去重交给 Coda。
- 会话打开后收到有效的 Claude 额度读数才上报。查询走所选模型服务时，额度归该服务。
- SDK 报出邮箱时，资源页把多台机器上同一账号的额度合成一行。`accountId` 取规范化邮箱的 SHA-256 前 32 位十六进制，明文邮箱留在入口进程。
  使用 setup token 等方式时，SDK 可能给出读数却没有邮箱。这时资源页按上报的机器单独显示额度，标识保存在这台后端的插件状态里，由该后端的 Claude 会话共用。
- 借用 Claude 时，首次启动可能先收到额度，后收到账号资料。使用 Claude 原生登录且初始化缺少邮箱时，入口暂存每个窗口的最新读数，后台核对本次查询新建的私有配置 `.claude.json` 中的 `oauthAccount.emailAddress`。确认后只上报邮箱哈希和读数，不查共享登录目录，不沿用旧查询的资料。
  后台检查约 13 秒，后续读数和回合结束时再检查。仍无法确认时不新建本机额度记录，查询结束时丢弃未确认的读数。换了 CLI 后重新以当次 SDK 返回的账号为准。显式 setup token 等无邮箱登录仍按本机显示。
- **显示**：记录命令 `scripts/resource.mjs` 只输出登录入口（类型「Claude」，不带资源），额度资源由 Coda 按上面的通知写进目录；即使还没有额度读数，也可以在环境设置登录。
- **登录**：记录里的 `signIn` 对应操作 `sign-in`，由 `scripts/sign-in.mjs` 实现，用的是插件依赖的 Claude SDK 自带的 CLI（与会话用的是同一个，不用 `PATH` 上另一份 Claude）。
  1.38.0 起先选登录方式（`signIn.methods`，要 API Level 110 的 Coda），所选的 `id` 作操作的输入 `method`，不带时按「用户登录」：

  | 方式 | `method` | 命令 | 凭据 |
  | --- | --- | --- | --- |
  | 用户登录 | `account` | `claude auth login --claudeai` | 由 Claude CLI 保存和续期，沿用服务账号的 `CLAUDE_CONFIG_DIR` |
  | 长期登录 | `long-lived` | `claude setup-token` | 一年有效的令牌，存在插件状态目录的 `setup-token`，权限 0600，不续期，到期后重新登录 |

  **以最后一次从 Coda 登录的为准**：长期登录存下令牌后，这台机器上 Coda 的 Claude 会话都用它。之后做成一次用户登录就删掉它。在终端里用 `claude` 登录不改变 Coda 用哪一份。环境里配置了 token 文件（`CODA_CLAUDE_OAUTH_TOKEN_FILE`）、OAuth token、API key、`ANTHROPIC_BASE_URL`、自定义请求头或云服务商时，仍用那些配置，不用存下的令牌，添加窗口里写明。
  取哪份登录只在 `agent/auth.mjs` 里定（`chosenLogin`）：存下的令牌当作 token 文件交给下游，普通、封装和借用会话，以及出借目录与 Nocturne 预检都照此。已打开的会话空闲时，下一条输入前若发现令牌新存、换了或删了，就换一个用新登录的 CLI 接着做，之后的额度算在新账号上；还有后台任务时留到任务结束后。存下的令牌读不了（如权限不是 0600）时拒绝那条输入，不用旧登录接着做，修好后下一条照常。
  运行机不打开浏览器（`BROWSER=/usr/bin/true`），也不导入环境里的 refresh token，而是发起新的网页登录。
  只把 CLI 输出里官方的授权链接用 `coda progress` 报给 Coda：地址只认 `claude.ai/oauth/authorize` 与 `claude.com/cai/oauth/authorize`，参数认两种写法，CLI 2.1.354 起「?」后只有一段不透明字符，更早的写明 `state` 与 `code_challenge`。其余输出不传出（可能带着授权码或令牌）；报完才算登录结束，报失败登录就失败。
  20 秒内 CLI 给了登录链接或在等授权码、但链接认不出来，写「没有认出 Claude 给出的登录链接」；没给链接，或 CLI 在拿到授权码之前就退出（也不再去问授权码），原因取 CLI 说的最后一行，不算它「Paste code here if prompted」的输入提示；长期登录的输出是画在终端上的，不取，写「Claude 登录没有完成，请重新登录。」。
  随后 `coda ask` 要授权码（`{ input: authorizationCode }`），用户贴回的授权码须是完整的 `<码>#<state>` 才交给 CLI：缺了一半写「授权码不完整」。链接写明 `state` 的，不相符就结束登录，写「授权码不对」；链接不透明的，是不是这次登录的由 CLI 核对。
  授权码交给 CLI 之后它的输出不传出，只认两句话换成固定的中文：说授权码不完整的，与说授权码没有被接受的（两种情形下 CLI 可能接着等，登录在这里结束）。其余没登成的写「Claude 登录没有完成，请重新登录。」；60 秒没有结果也结束登录。
  `claude setup-token` 只在终端里能用：由系统自带的 `script` 给它一个 1000 列宽的终端，链接和令牌不会折行；令牌要整行显示完才算拿到，中途断掉的不存。`script` 的记录写到 `/dev/null`。这台机器没有 `script`（util-linux）时长期登录做不了，会写明原因，用户登录不受影响。
  PKCE 与令牌交换由 Claude CLI 负责。
  SDK 0.3.354 的登录输出与原生二进制包布局是这里的版本边界，升级时复核。

### 用量上报的模型身份

回执 `usage` 的模型身份按 Coda 的 `coda/usage@1` 写（Coda 的 docs/plugins.md「Coda 的用量记录」）。
- 这一轮用的是 Coda 注入的模型服务时：顶层带 `service`（由注入地址 `…/resources/<接口种类>/<UUID><路径>` 得到的 `coda://<接口种类>/<UUID>`）与 `asked`（发给服务的裸模型 ID，不带服务前缀）；地址不是这个形状就不带 `service`，`asked` 写会话所选的型号 ID（Coda 里的那个 ID，带服务前缀）。SDK 的键只是请求名，不是实际型号，不报 `served`；只用了一个模型就不带分项，用了多个模型时请求的那一项写与顶层相同的 `service`、`asked`，其余项按 SDK 的名字作未分层的 `model` 标签。
- 用 Claude 自己的模型时不带 `service`，分项里 SDK 给了 `canonicalModel` 的报 `served`，只有 SDK 的键的仍是未分层的 `model` 标签。

「模型服务」设置的行为见仓库根 README 的「模型服务」。

### 用量按发生时间上报

SDK 结果里的 `modelUsage` 差值是每个型号的准数，但不说时间。插件另记每次模型响应的用量和收到时刻（主线程与子 Agent），用来把准数分到 UTC 10 分钟时段。
- 要报的用量全部落在上报所在的时段时，内容不带时间，与以前相同。只要有一笔落在别的时段，`breakdown` 就按型号和时段各列一项，`at` 是该时段最后一次响应的时刻（ISO 8601）。响应盖不住的部分（如 Claude Code 自己的请求）单列一项，不带 `at`，由 Coda 记在结束时。响应合计多于准数时压到准数以内，各项之和始终等于顶层合计。
- 一次响应跨了时段时，未缓存输入、缓存读和缓存写记在第一次听到它的时段（结束时才给准的也一样）。输出按增加的时刻记：每个时段记这段时间里累计输出多出来的部分，不超过最后一次说的数，中途报过的不再报。
- 响应按型号名只归对应的型号，超出它的准数就截掉，不分给别的型号；那个型号这次没有用量时整条不用。模型服务上，主线程的响应一律归所选型号，不看它报的名字；子 Agent 的响应照样按名字归，只有这个查询用过的型号才算对得上。名字对不上的响应，逐个时段按各型号还没被响应盖住的量的比例分，四项计数各算各的，不留零头。两个型号只差 `[1m]` 后缀时接口返回的名字分不出是哪个，也按比例分。各型号的总量始终是准数，型号之间的时段分布是近似的。
- 同一 `message.id` 只算一次。流的 `message_delta` 带最终输出数，优先于完整消息里的数。合成消息不计。
- 会话恢复后的第一个结果含全部历史，不能取差值；它不带 `modelUsage` 时，下一个带的才当作历史。主线程按结果的 `usage` 记，子 Agent 按它们的响应补上。Claude Code 不转发子 Agent 的流，响应里的输出数只有起始值，所以这一轮子 Agent 的输出会偏少，输入和缓存是准的。
- 失败的回合把用量写进错误的 `data._meta.coda.usage`，与 `failure` 并列。Claude Code 自己退出时没有结果，按已收到的响应报，只挂在正在跑的那个 prompt 上。没有正在跑的 prompt 时单独报（见下一条），隔离会话空闲时退出也一样。Coda 主动关闭会话时不报。
- Claude 自主继续的一轮没有回执，用量由让等待项离开 `handling` 的那条 `_coda/wait` 报告带上（`usage`），一轮只带一次。没有报告可带时当场单独报：用一个没用过的 `waitId` 直接报一条 `state: 'done'` 并带上用量。第一次报告就是终态的不登记，Coda 只记用量，正在处理的各项不受影响。
- `/clear` 会让 `modelUsage` 从零重新累计，并先发 `trigger` 为 `clear` 的 `conversation_reset`，插件据此从零算差值；上一个结果之后、`/clear` 之前听到的响应（如后台子 Agent 的）不会再有结果说到，按响应报。其他 `trigger` 没有确认会清零，不据此归零，以免把历史重报一遍。
- 结果的用量全为零时（不论成功还是失败），先按响应报，再从下一个带 `modelUsage` 的结果里扣掉，不重复报。先按型号名扣，扣不完的从其余有用量的型号上扣，用量大的先扣。
- Coda 发起的压缩不报用量，它的响应也不进下一轮。
- 跨时段而说不出型号的用量（恢复后第一轮没听到主线程的响应、两段不同型号的合在一起报），分项写顶层的 `service`、`asked`；用 Claude 自己的模型时写 `asked`，值是会话所选的型号 ID。Coda 把回合数和不带分项的合计也记在这一行。没跨时段的只报合计。
- 写出去的型号名都去掉 NUL、截到 200 字（宿主只收这样的，否则整份用量被丢）；收完是空的当作没给，一项一个名字都没有时，跨时段的写会话所选的型号 ID，没跨时段的整份只报合计。
- 已知的不足：后台子 Agent 的一条响应正好横跨上一轮的结束时，SDK 到下一个结果才计入它，它在上一轮结束前已听到的那部分说不出时间，记在下一次上报时。

### 轮中的实时用量

1.44.0 起，一轮当中就报用量（`agent/live-usage.mjs`，协议见 Coda 的 docs/agent-protocol.md「实时用量」）：`session/update` 的 `session_info_update` 带 `_meta.coda.liveUsage`，值是这个会话已经用掉、还没随回执、错误或 `_coda/wait` 报出去的总数，形状同 `usage`，没有就是 `null`。客户端在 `initialize` 里声明 `clientCapabilities._meta.coda.liveUsage`（对象）时才发，没声明时输出与以前逐字节相同。
- 同一会话每秒至多一条，只发最新的总数，最后一次变化一定发出。每交出一批（prompt 有了答复，成败、带不带 `usage` 都算；或发了带 `usage` 的 `_coda/wait`），紧接着再发一条此刻准确的总数或 `null`，不受每秒一条限制，节流里没发的旧数作废。
- 总数是已有结果而没报的，加上还没有结果说到的模型响应（输入和缓存在响应开始时就有，输出随响应增加）。批量的三处和数字都不变。
- 型号按批量的写法写：同一个型号以前的结果给过规范名就用它；还没有结果时，用响应里的型号名（去掉末尾的日期）作 `served`，会话所选的作 `asked`。模型服务上写 `service` 与 `asked`。
- Coda 发起的压缩不报，压缩期间手里还有没交出的用量时照报那部分。
- 与批量会有的出入：Claude Code 自己的请求（如起标题用的 Haiku）没有响应转发过来，只在批量里出现；子 Agent 没有流，轮中的输出偏少，到批量才准。

### 模型服务的上下文窗口

Claude Code 对不认识的模型按 100 万窗口算。服务列出的型号带 `context_length`（正整数）时，跑它的那个查询在进程环境里设 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`，自动压缩与界面上的窗口随之按它算；没报或不合法的型号不设。这个值只在插件内部用，不报给 Coda。
- 换模型服务上的模型或换回 Claude 自己的模型都另起查询，不带上一个模型的值。服务模型上报给界面的窗口取本次请求的那个模型：resume 过来的历史用量里还有别的模型。
- 服务模型的本轮用量以回答结束时（`message_delta`）报的为准：有的服务开头（`message_start`）只报 0 或估数，结束才给真实数字。两处都没有时不报窗口，界面不显示「上下文」。Claude 自己的模型仍取开头那份。
- 用户自己设的 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 为准，优先级：`settings.json` 的 `env` ＞ 进程环境 ＞ 服务报的值。
- 型号名被 Claude Code 认作 Claude 模型的（如 `claude-haiku-…`、`anthropic/claude-…`），它按自带的表算，不看这个变量（SDK 0.3.354 实测）。
