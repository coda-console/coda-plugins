# OpenCode

OpenCode Agent：接入原生子会话的状态、过程与停止，跟踪后台命令。

清单的 `modes` 登记 Coda 的四档权限：`safe` 是 `["coda-safe"]`，`manual` 是 `coda-manual`，`auto` 是 `coda-auto`，`full` 是 `coda-full`，`default` 是 `auto`；选了 Agent 的「OpenCode 默认」（`unset`）就沿用运行机的默认模式与配置。需要 OpenCode 2.1.4 及以上（核对过 2.1.4 与 2.4.3）。

四档是入口启动 `opencode acp` 时写进子进程 `OPENCODE_CONFIG_CONTENT` 的四个 `primary` Agent（`agent/modes.mjs` 定义，`agent/mode-config.mjs` 合并；用户的其他配置与自有 Agent 原样保留，同 ID 的用户 Agent 被替换，权限不会被调松），不改运行机上的任何配置文件。它们与 OpenCode 原生的 `build`、`plan` 和用户自定义的 Agent 并存，都在 ACP 的模式列表里；OpenCode 自身的强制策略（如机器、项目的限制）仍然生效。封装会话（`CODA_AGENT_POLICY=packaged`，清单的 `packaged`）另有整线固定，模式不可切换，见下文「封装策略」。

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

不声明 `systemPrompt`；会话指令由 Coda 后端在新会话第一次非斜杠命令的用户输入前送入单独的文本块，恢复会话不再送，插件不用处理。

## 封装策略（CODA_AGENT_POLICY=packaged）

清单声明 `packaged: true`（API Level 48）：启动环境带 `CODA_AGENT_POLICY=packaged` 时，入口把 `opencode acp` 固定在一条受控线上（`agent/packaged.mjs`），其余值（含未设）与从前完全一样。new、load、resume、fork 每个入口都受它约束，恢复与派生的会话同此一线。

- **一个配置来源**：子进程的全局配置目录换成进程自建的一次性空目录（`OPENCODE_CONFIG_DIR`），项目文件不再读（`OPENCODE_CONFIG_PROJECT_DISABLE`），`.claude` 不读（`OPENCODE_DISABLE_CLAUDE_CODE`），环境交来的 `OPENCODE_CONFIG` 与 `OPENCODE_CONFIG_CONTENT` 一律丢弃，受控内容从空配置起建：只有所选模型服务的 provider（providers.mjs，另把默认模型定为服务列出的第一个模型）、四个 Coda 档（mode-config.mjs）与固定默认 Agent `coda-manual`，以及带着 packaged 旗标的原生运行时插件。项目文件、全局文件、显式文件与内联内容里的诱饵 MCP、插件、自定义 Agent、预放行与命令一概进不来；进程结束时一次性目录随之删除。
- **只连 Coda 的 stdio MCP**：入口把 session 请求里的 `mcpServers` 过滤成 stdio 项（HTTP/SSE 丢弃），并把放行的服务器名经事件插座告诉运行时插件；插件按 OpenCode 自己的命名（`<服务器>_<工具>`）精确放行这些服务器的工具。允许的服务器工具被改成直连模型工具（OpenCode 默认把 MCP 工具裹进 Code Mode 的 `execute`，插件逐次注册表读取时关掉这一层），其余工具从模型清单里拿掉（`session.hook('context')`，核对过 2.1.4 与 2.4.3）。
- **权限默认拒绝**：`permission.hook('evaluate')` 把允许服务器之外的动作一律改判 `deny`（入口的名单为准，不看会话的 Agent、项目存的持久批准或旧会话的状态；允许的改判 `allow`，永不询问），`tool.hook('execute.before')` 再在执行前拦一次：shell/bash、子 Agent、Code Mode、别的 MCP 与未公布的伪造名字（含仿 `coda_` 前缀）都到不了执行，拒绝不转成可批准项。模型清单、权限与执行三层同步一条线。
- **模式固定**：`default_agent` 固定为 `coda-manual`；`session/set_mode` 与模式类 `session/set_config_option` 被入口拒绝（「封装会话的模式已固定，不能切换」），模型等其他选项照常。ACP 的 initialize 双向剥掉 fs 与 terminal（含 terminal auth），入口自己回答 CLI 发来的 `session/request_permission`（cancelled）与 `elicitation/create`（cancel），审批卡片一张不出。

实地核对过（`test/plugins/opencode/packaged-native.test.mjs`，本地模型端点，2.1.4 由源码以发布定义跑起、2.4.3 为本机安装的 CLI）：诱饵（项目/全局/显式/内联配置里的 MCP 与插件、入口给的 HTTP 服务器）一次都没启动，工作目录无文件副作用；模型每个请求的工具清单只有 `coda_echo`；shell、subagent、execute、诱饵 MCP 与伪造 `coda_hijack` 一律失败且无审批；正常进程里存下的「始终允许」与 Agent `build` 的旧会话，load 后同样被拒；resume 与 fork 后同此一线。注意两点边界：模型目录不受封装收窄（CLI 自带的免费模型目录仍在，工具隔离不变）；机器管理员的 MDM/系统配置源与已登记的 wellknown 集成不属受控配置要阻断的三类来源，未另设开关。

模型服务的失败只在 `agent/errors.mjs` 的 `classifyProviderFault` 判一次，OpenCode 回执（按 `errorName`）与长等待（按重试事件 `error` 的 `type`，它与 `errorName` 同一套 `provider.*`，另看 `status` 与原文）都调用它：401/403 一律不标；其余状态码带服务自己说额度用尽的原文，标 `quota_exhausted`；408、429、5xx、容量拒绝、连接失败、超时标 `service_unavailable`；认证、内容过滤、请求无效、上下文超长不标。长等待另带 OpenCode 排定的重试等待 `retryAfterMs`。

上下文压缩（`/compact` 或自动压缩）不经本插件转换：Coda 的 `initialize` 声明 `session.compaction`，OpenCode 在该能力下自己发 `compaction_update`，入口原样转发给 Coda。

每轮用量的口径在 `agent/usage.mjs` 换算一次：OpenCode 的 `outputTokens` 不含思考量（核对的是插件实际运行的 `~/.opencode/bin/opencode` 2.1.4：`outputTokens = tokens.output`，`totalTokens = input + output + reasoning + cache.read + cache.write`，`thoughtTokens` 仅在 reasoning 大于 0 时给出），而 Coda 把思考量算在输出里，所以回执里 `outputTokens` 是非负安全整数、`thoughtTokens` 是正安全整数且两者之和仍是安全整数时，把它并入 `outputTokens`，`thoughtTokens` 仍照报作输出里的细分；`totalTokens` 与其余字段原样转发，其余回执（无思考量、字段缺失、负数、小数、非数字）原样转发。

回执 `usage` 的模型身份（Coda 的 docs/plugins.md「Coda 的用量记录」）以 OpenCode 确认过的当前模型为准，不看 Coda 发过什么设置请求：入口从 OpenCode 的答复里读各会话 `model` 选项的当前值——`session/new`、`session/load`、`session/set_config_option` 答复里的 `configOptions`，以及它自己发的 `config_option_update`；所以会话一打开就选在服务的模型上（Coda 不再发设置请求）也认得，设置被拒绝时保持原来的。`session/prompt` 发出时就定下这一轮的身份，结算用定下的，不用结算时刻的。选的是所选模型服务里的模型（值是 `<provider ID>/<模型 ID>`）时，`usage` 顶层带 `service`（由注入地址 `…/resources/<接口种类>/<UUID><路径>` 得到的 `coda://<接口种类>/<UUID>`）与 `asked`（去掉 provider 前缀的裸模型 ID）；地址不是这个形状，或选的是 OpenCode 自己的模型，两者都不带。OpenCode 的回执没有上游实际型号，不报 `served`。Coda 对真实会话不发 `session/close`、`session/delete`（只对只读的探测会话发，先 delete 再 close），会话随进程结束；入口收到这两个请求时也清掉该会话的记录。

模型服务的上下文与输出上限由 `agent/providers.mjs` 的 `serviceProvider` 从 `/models` 读：上下文依次取 `context_length`、`context_window`、`max_model_len`、`max_input_tokens`（不读 `meta.n_ctx_train`：训练窗口不是实际服务窗口），输出依次取 `max_output_tokens`、`max_completion_tokens`、`max_tokens`、`max_output_length`，只认正的安全整数，前一个缺失或无效就看下一个。都没有时上下文取 128000、输出取 16384（不超过上下文的一半）；不用 32768 之类的小兜底，因为 OpenCode 在上下文不小于 32000 时固定保留 16000 token，会让自动整理几乎每轮触发。上限在 OpenCode 进程启动时写入，已运行的进程需重启后才生效。

## OpenCode CLI

插件在清单里声明依赖的外部程序 `opencode`（`contributes.tools`，需要 Coda API Level 38）：Coda 在每台机器上按 `~/.opencode/bin/opencode`、再按 PATH 上的 `opencode` 的顺序找一次，用 `--version` 查版本，低于 `minimum`（2.1.4）算太旧。找到且版本够才启动 Agent（`agentTools`），缺了、太旧或跑不起来时拦住 Agent 并说明原因；比 2.1.4 新的照常运行，不提示。入口不自己找 CLI，只用 Coda 经 `CODA_TOOLS` 交来的那一份路径，没有交来就报错退出。

装没装好、版本够不够，都由 Coda 判断。安装、更新插件和在插件页点「修复」时，Coda 在工具不是可用状态时运行 `scripts/install.mjs`，它只做一件事：运行 OpenCode 官方的 OpenCode 2 安装器（`https://opencode.ai/v2/install`，`--no-modify-path`，装到 `~/.opencode/bin`，不改 shell 配置），安装器的输出写到标准错误；安装器失败时退出码非零并在标准错误说明。脚本退出后由 Coda 重新找、重新查版本，仍不可用就让这次准备失败。
