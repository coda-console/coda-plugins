# OpenCode

OpenCode Agent：接入原生子会话的状态、过程与停止，跟踪和停止后台命令，前台命令边跑边显示输出。

插件在会话进程的 `OPENCODE_FLAGS` 中固定 `-home_memory,-sqlite_fts`，关闭主目录记忆和跨会话全文检索。模型不再获得 `opencode.session.search` 和 `opencode.session.read`。已有会话仍可通过 `session/load` 恢复，配置文件和已保存的历史不变。

清单的 `modes` 登记 Coda 的四档权限：`safe` 是 `["coda-safe"]`，`manual` 是 `coda-manual`，`auto` 是 `coda-auto`，`full` 是 `coda-full`，`default` 是 `auto`；选了 Agent 的「OpenCode 默认」（`unset`）就沿用运行机的默认模式与配置。需要 OpenCode 2.1.4 及以上（核对过 2.1.4 与 2.4.3）。

四档是入口启动 `opencode acp` 时写进子进程 `OPENCODE_CONFIG_CONTENT` 的四个 `primary` Agent（`agent/modes.mjs` 定义，`agent/mode-config.mjs` 合并；用户的其他配置与自有 Agent 原样保留，同 ID 的用户 Agent 被替换，权限不会被调松），不改运行机上的任何配置文件。它们与 OpenCode 原生的 `build`、`plan` 和用户自定义的 Agent 并存，都在 ACP 的模式列表里；OpenCode 自身的强制策略（如机器、项目的限制）仍然生效。

| 模式 | 短名 | 权限边界 |
| --- | --- | --- |
| `coda-safe` | 只读 | 只能读取、搜索、提问；不修改文件、不执行命令、不访问网络；`.env` 一类文件也不读（`.env.example` 除外，直接放行读取；路径大小写匹配随 OpenCode 版本） |
| `coda-manual` | 人工审批 | 读取与搜索自动进行，其余逐项由你批准；`.env` 类文件的读取也要批准（精确小写的 `.env.example` 除外，直接放行读取；钩子按精确小写放行） |
| `coda-auto` | 自动 | 工作区内的读写、执行、联网与技能自动放行，工作区外（`external_directory`）、`.env` 类文件（`.env.example` 除外，路径大小写匹配随 OpenCode 版本）、子 Agent（`subagent`）与其他工具需要批准，并遵循 OpenCode 项目中已保存的持久批准（防穿透钩子只作用于 `coda-manual`） |
| `coda-full` | 完全放开 | 全部放行，只受 OpenCode 的强制策略限制 |

- `.env` 类文件的读取限制沿用 OpenCode 默认机制，仅作用于 `read` 工具；`grep` 按搜索表达式而非文件路径判权，在 `coda-safe` / `coda-manual` / `coda-auto` 中保持放行以便正常搜索代码（受 OpenCode 与 ripgrep 的忽略规则制约）。
- 短名：ACP 列出模式的各处（会话开启、切换答复、实时更新）给四档加 `_meta.coda.shortName`（`agent/display.mjs`）；`build`、`plan` 与用户 Agent 的 ID 和名称不动，模式 ID 也不动。
- `coda-auto` 对 `subagent` 保持询问：OpenCode 按子 Agent 的 ID 判断这项权限，而内置的 `explore` 按自己的规则就能执行任意命令、读工作区外的文件，放行它会绕开本档要问的事。
- `coda-manual` 防项目级持久批准穿透：OpenCode 把「始终允许」存给整个项目、所有 Agent，之后会把别处的询问直接变成放行。`runtime/server.mjs` 的原生插件用 `permission.evaluate` 钩子，在会话的 Agent 是 `coda-manual` 时，把本档不自动放行的请求重新改回询问（拒绝不动）；入口（`agent/mode-sessions.mjs`）还在这类会话的 `session/request_permission` 里去掉 `allow_always` 选项，只留一次允许与拒绝，不让它看起来像一个会生效的选择。

目录或它的父目录里有 `opencode.json(c)`、`.opencode/opencode.json(c)`，或 `.opencode/` 下的 Agent、模式、插件目录时，Coda 为那个目录单独读模型列表与模式，改了这些文件就重读；没有的目录共用一次读取。这些配置再引用的文件（`{file:…}`、本地插件路径）改了 Coda 看不出来，在 Coda 里点「重新读取模型」。

不声明 `systemPrompt`；会话指令由 Coda 后端在新会话第一次非斜杠命令的用户输入前送入单独的文本块，恢复会话不再送，插件不用处理。

模型服务的失败只在 `agent/errors.mjs` 的 `classifyProviderFault` 判一次，OpenCode 回执（按 `errorName`）与长等待（按重试事件 `error` 的 `type`，它与 `errorName` 同一套 `provider.*`，另看 `status` 与原文）都调用它：401/403 一律不标；其余状态码带服务自己说额度用尽的原文，标 `quota_exhausted`；408、429、5xx、容量拒绝、连接失败、超时标 `service_unavailable`；认证、内容过滤、请求无效、上下文超长不标。长等待另带 OpenCode 排定的重试等待 `retryAfterMs`。

上下文压缩（`/compact` 或自动压缩）不经本插件转换：Coda 的 `initialize` 声明 `session.compaction`，OpenCode 在该能力下自己发 `compaction_update`，入口原样转发给 Coda。

每轮用量的口径在 `agent/usage.mjs` 换算一次：OpenCode 的 `outputTokens` 不含思考量（核对的是插件实际运行的 `~/.opencode/bin/opencode` 2.1.4：`outputTokens = tokens.output`，`totalTokens = input + output + reasoning + cache.read + cache.write`，`thoughtTokens` 仅在 reasoning 大于 0 时给出），而 Coda 把思考量算在输出里，所以回执里 `outputTokens` 是非负安全整数、`thoughtTokens` 是正安全整数且两者之和仍是安全整数时，把它并入 `outputTokens`，`thoughtTokens` 仍照报作输出里的细分；`totalTokens` 与其余字段原样转发，其余回执（无思考量、字段缺失、负数、小数、非数字）原样转发。

回执 `usage` 的模型身份（Coda 的 docs/plugins.md「Coda 的用量记录」）以 OpenCode 确认过的当前模型为准，不看 Coda 发过什么设置请求：入口从 OpenCode 的答复里读各会话 `model` 选项的当前值——`session/new`、`session/load`、`session/set_config_option` 答复里的 `configOptions`，以及它自己发的 `config_option_update`；所以会话一打开就选在服务的模型上（Coda 不再发设置请求）也认得，设置被拒绝时保持原来的。`session/prompt` 发出时就定下这一轮的身份，结算用定下的，不用结算时刻的。选的是所选模型服务里的模型（值是 `<provider ID>/<模型 ID>`）时，`usage` 顶层带 `service`（由注入地址 `…/resources/<接口种类>/<UUID><路径>` 得到的 `coda://<接口种类>/<UUID>`）与 `asked`（去掉 provider 前缀的裸模型 ID）；地址不是这个形状，或选的是 OpenCode 自己的模型，两者都不带。OpenCode 的回执没有上游实际型号，不报 `served`。Coda 对真实会话不发 `session/close`、`session/delete`（只对只读的探测会话发，先 delete 再 close），会话随进程结束；入口收到这两个请求时也清掉该会话的记录。

回执 `usage` 是这个 prompt 里根会话各步（每次模型请求）的合计，不含子会话。OpenCode 每步结束发原生事件 `session.step.ended`（中断的是带 `tokens` 的 `session.step.failed`），`runtime/server.mjs` 只转会话 ID 和 `tokens` 里的五个数，不转别的内容，同一事件只转一次；模型说完的 `session.step.streamed` 不带用量，只转会话 ID；`agent/steps.mjs`（2.12.0 起）拿它做三件事，思考量同样并入输出：
- **按发生时间上报**：每步记在模型说完时（`session.step.streamed`）的 UTC 10 分钟时段，不等它带出的工具跑完；旧版没有这个事件，或客户端没声明收实时用量时，用收到这步用量的时刻。有一步落在回执以外的时段时，回执加 `breakdown`，每个时段一项，带 `at`（该时段最后一步的时刻）和身份：服务里的模型写与顶层相同的 `service`、`asked`，OpenCode 自己的模型写 `asked`（会话当前的型号 ID，与 Coda 记不带分项的合计是同一行）；各步没说到的部分单列一项，不带 `at`。各项之和等于顶层，顶层不变，所以出借结算的计数、型号和金额不变。没跨时段时和以前一样。
- **轮中的实时用量**（`agent/live-usage.mjs`，协议见 Coda 的 docs/agent-protocol.md「实时用量」）：`session/update` 的 `session_info_update` 带 `_meta.coda.liveUsage`，值是这个会话已经用掉、还没随回执报出去的总数，没有就是 `null`。客户端在 `initialize` 里声明 `clientCapabilities._meta.coda.liveUsage`（对象）时才发，没声明时输出与以前逐字节相同。同一会话每秒至多一条，只发最新的总数，最后一次变化一定发出；每个 prompt 有了答复（成败、带不带 `usage` 都算），紧接着再发一条准确的总数或 `null`，不受每秒一条限制，节流里没发的旧数作废。
- **失败的轮也报**：prompt 以错误结束时，这一轮已经用掉的写进错误的 `data._meta.coda.usage`，与 `failure` 并列，身份和时段的写法同回执，错误的其他字段不变，不看客户端声明了什么。OpenCode 的错误不带用量，用各步的合计；长等待（`agent/retries.mjs`）结束的轮，OpenCode 停下时的答复带了 `usage`，以它为准。没用掉的不带。Coda 自动重试时，每次失败只报那一次的。OpenCode 中途退出、由入口代答的错误同样带上，代答前先等私有 socket 读完（最多半秒）。错误的 `data` 是纯文本、放不进去时，改用一条没用过的 `waitId` 报 `state: 'done'` 的 `_coda/wait` 带上。

OpenCode 从收件箱取走 prompt（`session.inbox.delivered`）之后的步才算这个 prompt 的，后台命令结果的送达不算。压缩走单独的事件，不计。没有这些事件的旧版不报轮中用量，回执也不分时段。

用户停止的轮，OpenCode 的答复自带 `usage`（2.4.3 实测，等于各步合计，含被打断的那一步），照常转给 Coda，还没用掉就停的不带。

**开会话的答复等配置生效**（`agent/late-options.mjs`）：OpenCode 开会话时最多等自己的插件 5 秒，机器忙时会先用不含配置的选项作答，Coda 的四档权限模式和所选模型服务都不在里面，随后（多在 0.1 秒内）才用 `config_option_update` 补齐。Coda 照答复设置权限和型号，会因此让这一轮失败。所以答复里四档权限模式一档都没有时，入口先扣住它，等更新里有了权限模式（选了模型服务的还要有服务的型号）再用更新里的选项作答，期间这个会话的其他消息按原顺序跟在后面。最多等 10 秒，到时间就按最后一次说的选项交出去。

模型服务的上下文与输出上限由 `agent/providers.mjs` 的 `serviceProvider` 从 `/models` 读：上下文依次取 `context_length`、`context_window`、`max_model_len`、`max_input_tokens`（不读 `meta.n_ctx_train`：训练窗口不是实际服务窗口），输出依次取 `max_output_tokens`、`max_completion_tokens`、`max_tokens`、`max_output_length`，只认正的安全整数，前一个缺失或无效就看下一个。都没有时上下文取 128000、输出取 16384（不超过上下文的一半）；不用 32768 之类的小兜底，因为 OpenCode 在上下文不小于 32000 时固定保留 16000 token，会让自动整理几乎每轮触发。上限在 OpenCode 进程启动时写入，已运行的进程需重启后才生效。

## 后台命令

OpenCode 的 ACP 不报后台命令的生命周期，由随进程加载的原生插件 `runtime/server.mjs` 经私有 socket 转给入口，`agent/shells.mjs` 据此登记和结束后台任务。

- 结案：命令已退出，且结果在用户正在进行的那一轮里送达模型（子会话里则是它正在进行的那次执行），送达时立即结案，不等这一轮结束。依据是结果入队与送达在同一次 `session.execution` 内；只看有没有未答复的 prompt 会误判，因为旧的 ACP 应答可能晚到。
- 会话空闲时由结果唤醒的执行，任务保持 `handling` 到那次执行结束，免得 Coda 在两轮之间收掉进程。
- 用户取消这一轮时结果还没送达，按命令自己的结果立即结案；OpenCode 到下一条用户消息才把它交给模型。
- 停止：`_coda/wait/stop` 里 `shell:` 开头的任务由入口核对（属于这个会话、已登记、还在运行）后交给 OpenCode 停止，输出文件保留。OpenCode 会把「Cancelled」当作结果交给模型，可能因此唤醒会话，这是它的行为。5 秒内没有确认就回错误，可以再点。
- 停止靠 `runtime-stop/server.mjs`：单独一个 Effect 写法的插件，在工具钩子里取 OpenCode 的内部服务 `@opencode/Job`（非公开接口，核对过 2.4.3）。取不到或它加载失败时，后台命令报为不可停止，跟踪与其他功能不受影响。OpenCode 升级后用 `OPENCODE_TEST_BINARY=<opencode 路径> node --test test/plugins/opencode/shells-native.test.mjs` 核对它还在不在。
- 已知限制：停止后仍不退出的后代进程（忽略 SIGTERM，或自己换了进程组）不补杀。
- 上下文压缩默认带上还在跑的后台命令：入口在 `OPENCODE_FLAGS` 里加 `compaction_jobs`。不写进内联配置的 `experimental`，是因为 OpenCode 只取最后一份带 `experimental` 的配置，整块生效、不按项合并，内联一写，用户配置文件里的其他实验项就全部失效。已经在 `OPENCODE_CONFIG_CONTENT` 的 `experimental.compaction_jobs` 或 `OPENCODE_FLAGS` 里设过（开或关）就不动。只在配置文件里写的 `false` 会被盖过，要关掉请设 `OPENCODE_FLAGS=-compaction_jobs`。

## 前台命令边跑边出

OpenCode 的 ACP 在前台命令结束前不发输出。入口借原生事件 `shell.created`（同一个插件、同一条 socket）里的 `info.file` 读它边跑边写的输出文件，按 `metadata` 的 `sessionID`、`callID` 对上工具调用（子会话里是 `<子会话 ID>:<调用 ID>`），由 `agent/shell-output.mjs` 读、`agent/shells.mjs` 接入。这些事件不在公开文档里，核对过 OpenCode 2.4.3。

- 命令跑满约 1 秒才开始读，之后约每秒看一次，文件变了才读，只读末尾约 16 KiB；1 秒内跑完的不读。
- 发的是 `tool_call_update` 的 `content` 里一个文本块，内容是到此刻为止的末尾一段，整段替换上一次的，约每秒至多一次。末尾至多 16 KiB（含提示），超过时从行首截起，最前面加一行「…（前面的输出跑完后可看）」。规则在 `agent/output-tail.mjs`，与 Codex 插件的同名文件逐字相同（插件之间不共享代码），改时两份一起改。
- 命令退出、工具调用结束、转入后台（含前台命令超时后被 OpenCode 移到后台）、这一轮取消、会话关闭（根会话关闭连同它的子会话）或原生插件断开，就停止读，不再发。
- 结束以 OpenCode 最终一帧为准：2.4.3 完成、失败、取消、转后台都自带 `content`，原样转发；万一没带而之前发过运行中的输出，补 `content: []`，界面回到 `rawOutput`。
- 事件没有、缺 `file` 或 `callID`、ACP 没报过这个调用，或文件读不到时，运行中不显示输出，结束时照常显示结果，不报错，也不影响命令。
- 只改给 Coda 看的帧，不影响交给模型的内容。OpenCode 升级后同样用上面的 `shells-native.test.mjs` 核对。

## OpenCode CLI

插件在清单里声明依赖的外部程序 `opencode`（`contributes.tools`，需要 Coda API Level 38）：Coda 在每台机器上按 `~/.opencode/bin/opencode`、再按 PATH 上的 `opencode` 的顺序找一次，用 `--version` 查版本，低于 `minimum`（2.1.4）算太旧。找到且版本够才启动 Agent（`agentTools`），缺了、太旧或跑不起来时拦住 Agent 并说明原因；比 2.1.4 新的照常运行，不提示。入口不自己找 CLI，只用 Coda 经 `CODA_TOOLS` 交来的那一份路径，没有交来就报错退出。

装没装好、版本够不够，都由 Coda 判断。安装、更新插件和在插件页点「修复」时，Coda 在工具不是可用状态时运行 `scripts/install.mjs`，它只做一件事：运行 OpenCode 官方的 OpenCode 2 安装器（`https://opencode.ai/v2/install`，`--no-modify-path`，装到 `~/.opencode/bin`，不改 shell 配置），安装器的输出写到标准错误；安装器失败时退出码非零并在标准错误说明。脚本退出后由 Coda 重新找、重新查版本，仍不可用就让这次准备失败。
