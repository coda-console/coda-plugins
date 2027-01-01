# Antigravity

借用和封装会话会从运行机原生 HOME 只读 `.gemini/antigravity-cli/installation_id`。文件必须是普通文件且内容为规范 UUID，符合时以 `0600` 写入私有 HOME 的同一路径。缺失、无效或不安全的源文件会安静跳过，私有 HOME 已有的有效值会在原生值有效时覆盖，原生值无效时保留。

普通、封装和隔离借用会话启动时，插件先用 `agy --disable-memory acp --help` 检查参数支持，再以 `agy --disable-memory acp` 关闭原生记忆。只有明确拒绝这个参数的老版本（如 1.5.21）沿用原启动参数。保留同一会话的保存与恢复，不清理历史文件或更改全局设置。

把 [Google Antigravity](https://antigravity.google/cli) 的 Agent 接进 Coda。清单经一个薄转发入口（`agent/entry.mjs`）启动运行机上的 `agy acp`（Antigravity CLI 的 ACP 服务），
用的是 Coda 经 `CODA_TOOLS` 交来的 `agy` 路径（见「安装」）。每个会话一个进程。

普通会话的入口改下面几处，其余消息原样双向转发（附加目录也原样透传）。第一处：会话指令。agy 在 `initialize` 声明 `_meta.antigravity.systemPrompt.append: true` 时，
入口在 `sessionCapabilities`（有 `session_capabilities` 也同样）里补声明标准的 `systemPrompt: {}`；`session/new`、`session/load`、`session/resume` 带 `systemPrompt` 时，
入口把它转译成 `_meta.antigravity.systemPrompt.append`（多个文本块用空行连起来；`_meta.antigravity.systemPrompt.append` 里已有的非空文本放在前面、与它用空行相连，`_meta` 里已有的其他字段保留；带 `_meta.coda.probe: true` 的 `session/new` 也先按同样规则校验，不合法回 -32602、不返回虚拟会话也不触发采集），不转发 `systemPrompt` 本身。
只认 `mode: "append"` 加文本块：别的形式入口直接回 -32602（「会话指令只支持 append 模式」或「会话指令只接受文本块」），不转给 agy；指令为空就什么都不注入；上游没声明该能力时不补声明。

第二处是虚拟模式 `full`（「全部放行」），见下面「全部放行」一节。第三处是配置探测：入口在 `initialize` 声明 `_meta.coda.probe`，
带探测标记的 `session/new` 由入口用本机的目录缓存应答，不转给 agy，见「已知限制」的「配置探测」。
第四处：agy 内部重试模型请求时会发一条 `agent_message_chunk`，整段文本形如 `⚠ API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded`，
Coda 会把它存成回复正文，像答到一半出错，其实这一轮还在跑。入口不转发这一种（整段去掉首尾空白后恰为单行此格式），原文写到插件自己的 stderr；
多行或夹在正文里的同样字样照常转发。重试用尽后最终失败的那一轮怎样结束，由第六处按会话记录判断，不由这条提示判断。

第五处：agy 把跑得久的命令转到后台，ACP 上看不出来；入口只读 agy 自己的会话记录，把它们作为 `_coda/wait` 后台任务报给 Coda，见「已知限制」的「后台命令」。
agy 起的子 Agent 也同样只读它自己的文件，报成 `kind: subagent` 的 `_coda/wait`，见「已知限制」的「子 Agent」。

第六处：agy 有时在上游模型请求最终失败后仍回 `end_turn`，ACP 上看起来像正常结束，入口分两层处理，见「已知限制」的「隐藏的失败」。其一，agy 在这一轮里单独发一条 `agent_message_chunk`（形如 `⚠ NOT_FOUND (code 404): Requested entity was not found.`，一行、状态码 4xx/5xx）再回 `end_turn`：入口把这条暂存、不转给 Coda，回执 `end_turn` 到时改作这一轮的错误，工具完成之后、错误没写进会话记录的情况也覆盖；个人额度用尽的提示（也可能省略状态码）标 `quota_exhausted`，有倒计时就带恢复时间，交给 Coda 等待续跑；5xx 和上例中这条特定的 404 标 `service_unavailable`，交给 Coda 有限重试。其二，会话记录兜底：这一轮在 ACP 上没出过任何回复文字或成功的工具结果、且 `transcript.jsonl` 最后一步是上游错误时，才改以错误结束。拿不准一律照转 `end_turn`。

第七处：agy 的 ACP 没有 `session/delete`（回 -32601），入口自己声明并应答它：调用 `agy conversations clean --yes -- <id>`，不转给 agy，见「已知限制」的「删除会话」。

第八处（1.25.0 起，普通与借用入口都有，封装入口没有）：agy 有时话说到冒号（如「动手前只确认两个小决策：」）就以 `end_turn` 结束。这一轮最后的可见产出是停在冒号的正文时，入口先不回答 Coda，在同一会话里自动请 agy 接着写完，再用原来的请求 ID 回答一次，见「已知限制」的「停在冒号的回复」。

要求 Antigravity CLI **1.5.20 及以上**：`agy acp` 从 1.5.0 才有，Auto 模式与模式保持的修复在 1.5.4，上下文用量在 1.5.8；
1.5.13 修好了附加目录下命令默认 cwd 的问题，并静音了重试提示；1.5.15 起非 daemon 的后台任务期间 `session/prompt` 保持打开；1.5.16 起子 Agent 的提问与审批转发为标准 `elicitation/create`；
1.5.20 起有 `agy conversations clean`（`session/delete` 靠它）与 `_meta.antigravity.systemPrompt.append`（会话指令）。
插件的行为与测试基线是 1.5.20（会话指令、附加目录、删除会话、`elicitation/create`、插话、后台命令、子 Agent 都在 1.5.20 上复核过）。

## 安装

1. **运行机装 Antigravity CLI**：插件在清单里声明依赖的外部程序 `agy`（`contributes.tools`，需要 Coda API Level 42）：Coda 在每台机器上按 `~/.local/bin/agy`、再按 PATH 上的 `agy` 的顺序找一次，用 `--version` 查版本（清单的 `versionEnv` 只在这一次问版本时带上 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，免得问版本触发 CLI 自动更新），低于 `minimum`（1.5.20）算太旧。找到且版本够才启动 Agent（`agentTools`），缺了、太旧或跑不起来时拦住 Agent 并说明原因；比 1.5.20 新的照常运行，不提示。
   入口、记录、登录和管理操作都不自己找 CLI，只用 Coda 经 `CODA_TOOLS` 交来的那一份路径；入口没有收到就报错退出，不启动任何 CLI，记录写「找不到 Antigravity CLI」。装没装好、版本够不够，都由 Coda 判断。

   安装、更新插件和在插件页点「修复」时，Coda 在工具不是可用状态时运行 `scripts/install.mjs`（环境设置里「Antigravity」的「安装」是操作 `install`，指向同一个脚本，结果 `{}`，说明写在标准错误）。脚本只做一件事，看 Coda 有没有交来 `agy`：
   没有（缺了）就用官方安装程序装上；有（太旧或跑不起来，路径仍交来）就对那一份运行 `agy update`（5 分钟超时）。官方安装程序在 `~/.local/bin/agy` 已存在时什么都不做、退出 0（它说二进制自己会在后台更新），所以不能靠它升级。
   失败时退出码非零，标准错误一行说明（退出码、结束它的信号、超时，或命令起不来的原因）。脚本退出后由 Coda 重新找、重新查版本，仍不可用就让这次准备失败。

   也可以自己装：

   ```sh
   curl -fsSL https://antigravity.google/cli/install.sh | bash
   ```

   装到 `~/.local/bin/agy`（`--dir` 可改位置）。自己用上面那行装，安装程序最后运行的 `agy install` 会把 `~/.local/bin` 写进已有的 shell 配置（`.bashrc`、`.zshrc`）的 PATH。
   插件的安装脚本不改你的 shell 配置：它在一个临时目录当 `HOME` 的环境里运行安装程序，并用 `--dir` 把二进制装进真正的 `~/.local/bin`，
   安装程序的暂存文件与 shell 配置改动都落在临时目录，装完即删；要让 `agy` 进终端的 PATH，自己加。

2. **登录**，三选一：
   - **环境设置**。在「设置 › 环境」选运行机，展开 Antigravity，点「登录与账号管理」。Coda 显示授权链接，在浏览器里用 Google 账号确认，把授权页给的授权码贴回 Coda。
   - **运行机的终端**（用运行 Coda 后端的那个账户）：

     ```sh
     agy acp --login      # 打印授权链接，贴回授权码（或落地页的完整网址），回车；成功打印「Logged in as <邮箱>.」
     ```

   - API key、Vertex 等其他认证方式：见 [Antigravity CLI 官方文档](https://antigravity.google/docs)，插件不处理。

   登录保存在这台机器的系统钥匙串里（macOS 钥匙串，条目服务 `gemini`、账号 `antigravity`；Linux 用 Secret Service），由 Antigravity CLI 自己续期。
   未登录时 `session/new` 回 -32000「Authentication required」，Coda 提示「Antigravity 未登录」。

3. **在 Coda 里装插件**：「设置 › 插件 › 从仓库添加…」，仓库填 `coda-console/coda-plugins`，读取后选「Antigravity」。
   确认里能看到会运行的命令原文：

   ```sh
   exec "$CODA_NODE" "$CODA_PLUGIN_PATH/agent/entry.mjs"
   exec "$CODA_NODE" "$CODA_PLUGIN_PATH/scripts/install.mjs"
   ```

   装好后新任务的 Agent 选择里出现 Antigravity。插件在空间里共享，安装命令在每台机器上各装一次；装不上的那台，会话启动失败并提示清单的 `setupHint`。

## 在 Coda 里是什么样

| 设置 | 来源 |
| --- | --- |
| 模型、思考档位 | Antigravity 给的配置项 `model`、`thought_level`：Gemini 4 系列，账号里有的 Claude、GPT-OSS 也在其中。在 Coda 里切换不写回 `~/.gemini/antigravity-cli/settings.json` |
| 工作模式 | `default`、`accept-edits`、`auto`、`plan`，加上插件虚拟的 `full`「全部放行」（「工作模式」，没选时用 Antigravity 自己的默认）；清单的 `modes.manual` 指向 `default`、`modes.auto` 指向 `auto`、`modes.full` 指向 `full`、`modes.safe` 是 `["plan"]`、`modes.default` 为 `null`（Agent 报什么算什么），供委派子会话与流程步骤的「人工审批」「自动审批」「全部放行」使用 |
| 审批 | `default` 与 `accept-edits` 下跑命令发 `session/request_permission`，选项是 `allow`（allow_once）与 `deny`（reject_once），Mac 与 iPhone 出审批卡片；`auto` 对安全命令不再询问；`full` 下一律不出卡片 |
| 恢复 | Antigravity 声明 `loadSession`，后端或托管重启后用 `session/load` 接着聊 |
| skills | 读工作副本的 `.agents/skills`（清单的 `skillsDir`） |
| 上下文占用、标题 | Antigravity 报 `usage_update` 与会话标题更新 |
| 模型列表何时重读 | `~/.gemini/antigravity-cli/settings.json` 变了时 |
| 资源页 | 登录后显示一条「Antigravity」，读数是各模型组的每周、每 5 小时剩余比例与重置时间（如「Gemini 每周」「Claude and GPT 5 小时」，组与周期按报告动态给出），最后是 CLI 版本。额度来自官方的只读报告 `agy -p /usage --output-format json`（CLI 1.1.11 起支持，插件要求 1.5.20 及以上）：由 CLI 自己回答，不开会话、不花额度、不留对话，插件不读 token；这一次运行只设 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，在系统临时目录里跑。整次读取给自己 25 秒（宿主只给 30 秒）：版本和额度都只用剩下的时间并留 1 秒输出，剩下不到 3 秒就不再查额度，命令失败，原因是「暂时无法获取额度：读取超时」。读数最多 8 条：额度最多 7 条，CLI 版本始终在最后。读不到额度（退出非 0、超时、报告不是成功、没有可显示的桶）时命令以非零退出，标准错误的最后一行是「暂时无法获取额度：原因」（原因是 CLI stderr 的首行，没有才写退出码），Coda 保留上一份记录，资源页显示「更新失败：原因」；缺比例、不在 0–1 内或标了 `disabled` 的桶不显示。登录状态只查钥匙串条目在不在（macOS 用 `security find-generic-password -s gemini -a antigravity`，只查条目，不读内容），也不读邮箱；钥匙串问不出来时命令同样以非零退出并写明原因，不当作登出（Linux 的细节见下）。记录命令是 `scripts/resource.mjs`，不定时（没有 `every`），资源页打开、点「刷新」和每个操作之后运行；登录了却找不到 CLI（Coda 没有交来）时，记录照写：一行说明，登录与安装入口照常在；CLI 读不出版本则命令以非零退出。登录是操作 `sign-in`（`scripts/sign-in.mjs`）：运行 `agy acp --login`，把它打印的授权链接用 `coda progress` 报给 Coda（只认完整的行，两路输出各自成行；报完才算登录结束，报失败登录就失败；20 秒内没有链接就失败，原因是那时 CLI 说的最后一行），再用 `coda ask` 要授权码、写进 CLI 的标准输入；CLI 已退出就不再问，码交出后 CLI 说的话不传出 |

### 用量

回执 `usage` 由 agy 给出，`agent/turns.mjs` 在停在冒号自动续接时把两次 agy prompt 的相加。agy 1.6.1 起，每次模型请求后的 `usage_update` 另带 `_meta.antigravity.turnUsage`：这次 agy prompt 到此刻的累计（`inputTokens` 不含缓存），最后一次与回执相同。插件（1.28.0 起，`agent/usage.mjs`）拿它做三件事：
- **按发生时间上报**：增量记在收到它的 UTC 10 分钟时段。有一笔落在回执以外的时段时，回执加 `breakdown`，每个时段一项，带 `at`（该时段最后一笔的时刻）和 `asked`（会话当前的型号 ID，与 Coda 记不带分项的合计是同一行）；没听到过的部分单列一项，不带 `at`。各项之和等于顶层，顶层仍是 agy 的原数，所以出借结算的计数、型号和金额不变。没跨时段、不知道型号时和以前一样。
- **轮中的实时用量**（`agent/live-usage.mjs`，协议见 Coda 的 docs/agent-protocol.md「实时用量」）：`session/update` 的 `session_info_update` 带 `_meta.coda.liveUsage`，值是这个会话已经用掉、还没随回执报出去的总数，续接时含前一段；没有就是 `null`。客户端在 `initialize` 里声明 `clientCapabilities._meta.coda.liveUsage`（对象）时才发，没声明时输出与以前逐字节相同。同一会话每秒至多一条，只发最新的总数，最后一次变化一定发出；每个 prompt 有了答复（成败、带不带 `usage` 都算），紧接着再发一条准确的总数或 `null`，不受每秒一条限制，节流里没发的旧数作废。普通、封装和隔离入口都发。
- **失败的轮也报**：prompt 以错误结束时，这一轮已经用掉的写进错误的 `data._meta.coda.usage`，与 `failure` 并列，身份和时段的写法同回执，错误的其他字段不变，不看客户端声明了什么。agy 的答复给了 `usage` 的以它为准（它把上游错误也答成 `end_turn`，带着用量，由入口改成错误），没给的用轮中听到的；没用掉的不带。Coda 自动重试时，每次失败只报那一次的。agy 中途退出、由入口代答的错误同样带上；隔离入口里 agy 退出由 Coda 收尾，入口改用一条没用过的 `waitId` 报 `state: 'done'` 的 `_coda/wait` 带上。错误的 `data` 是纯文本、放不进去时也这样报。出借结算只认 `result.usage`，这些不影响扣款。

用户停止的轮，agy 的答复自带 `usage`（1.6.1 实测，等于最后一次 `turnUsage`），照常转给 Coda，还没用掉就停的不带。没有 `turnUsage` 的 agy（1.5.21 及更早）不报轮中用量，回执也不分时段。

隔离入口自动续接时，如果第二段失败或 agy 中途退出，答复仍是第一段的成功答复，只带第一段的用量：借出按这份答复结算，补上第二段会改变扣款。第二段的用量在这份答复之前由一条 `_coda/wait`（`state: 'done'`）单独交出，只计入用量，不进结算，轮中报过的数不会掉。普通会话的答复两段都带。

## 封装会话

1.11.4 起，终态报错块和会话记录中的上游错误去掉首尾空白后，若错误文字恰为 `NOT_FOUND (code 404): Requested entity was not found.`，入口按 5xx 同样的方式标记 `service_unavailable` 和 `input: accepted`，由 Coda 按 15、30、60 秒重试。其他 404 说明不触发这条规则。

1.11.3 起，封装会话和明确未提供 `workspace` 的隔离会话都不发布 agy 的原生命令（1.16.0 起出借会话一律如此）。每个文本块中，块首或空白后的一串斜杠若紧跟非空白字符，入口在最后一个斜杠后分块，防止 agy 展开 `/plan` 等技能。首投、带 `<rejoin>` 上下文的输入和冷恢复都保留原文及同行图片。目录会话保持原行为。

1.11.2 在隔离运行时记录中分别发布 CLI 安装状态、凭据状态与模型目录探测结果。支持就绪状态的宿主上，未就绪的项按下面两条路复查。模型目录探测成功后，凭据未就绪时由发布器的定时器复查：首次在 30 秒后，就绪状态不变时间隔逐次翻倍，最长 10 分钟；就绪状态改变或事件触发复查时，间隔重置为 30 秒；凭据就绪后停止定时复查。本机账号资源变化仍会触发复查，若发现未就绪则恢复定时复查。这条路只读当前 CLI 登录，不再为复查打开 agy 会话。模型目录没探出来时不走这个定时器（1.27.1 起）：沙箱和 agy 通过核验后，在启动或目录探测阶段（含超时）遇到瞬时故障，由 `sandbox-catalog` 返回 `{ retry: true }`，交 Core 从 30 秒起逐次翻倍、最长 10 分钟退避重探；确定性失败不重试。状态和目录没变化时不重复发布。系统提示和图片输入能力来自 agy 初始化应答。封装和借用都在应用层隔离，冷恢复重新加载工具，保留 `list_resources`、`manage_task`、`read_resource`。回环验证中两个入口的小图结果均内联，大图结果给出私有目录内的文件引用。

从 1.11.0 起，清单声明 `packaged: true`。Coda 启动封装会话时设置 `CODA_AGENT_POLICY=packaged`，入口转到 `agent/packaged-entry.mjs`。普通会话沿用原入口行为。

- **运行环境**。封装会话支持 macOS 和 Linux，运行在 `sealed-runtime.mjs` 上（Nocturne 出借只复用其中的目录布局、清理和登录读取）。它用 `tools: []` 的 `coda-packaged` 预设，在私有 `HOME`、`TMPDIR` 和空工作区启动 `agy acp`。凭据桥只带入运行机当前的一份 Antigravity 登录，查找顺序与好友借用读出借机登录时相同。网络环境只继承白名单内的代理变量（`HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY` 及小写形式）和 CA 变量（`SSL_CERT_FILE`、`SSL_CERT_DIR`、`NODE_EXTRA_CA_CERTS`）。
- **工具**。只接收当前宿主的一个 `coda` stdio MCP 描述符，校验 Node 命令、当前线程、令牌、`mcp.sock` 和封装参数。支持源码的 `src/adapters/mcp-shim.mjs` 和正式包的 `dist/role.mjs mcp-shim`。中继冷启动时复查插件工具，按实际工具列表以 `eager` 方式装配，中继确认所有 `tools/list` 页都已写到 agy 的标准输入后，再留 150 毫秒给 agy 登记工具，才发送首轮提示。等待超时返回 `service_unavailable` 和 `input: not_accepted`。中继只处理初始化、探活、工具列表、名单内工具调用和在途工具取消。冷恢复重新发现工具，新增、修改和删除在下一轮生效。
- **模式**。对外固定显示 `full`。入口拒绝越界的 `fs/*`、`terminal/*` 和原生权限请求，宿主仍负责 MCP 调用的权限。
- **恢复与清理**。私有目录依次选用 `$CODA_SESSION_TMP/antigravity-packaged`、`$CODA_PLUGIN_STATE/antigravity-packaged/<线程 ID 的 SHA-256>` 和进程临时目录。退出时清理临时令牌、MCP 配置、工作区和进程临时文件。前两种目录保留私有会话记录供恢复，使用进程临时目录时退出即删除整个目录。
- **实测工具边界**。agy 1.5.20 发给模型的工具声明只有宿主授权的 Coda MCP 工具，以及三个精确名称的残留元工具 `list_resources`、`read_resource`、`manage_task`。原生文件、终端、编辑、搜索、网络和子 Agent 工具均未出现。测试宿主声明资源能力时，中继拒绝 `resources/list` 和 `resources/read`。正式宿主未声明该能力，两条路径均无资源请求抵达宿主。`manage_task` 的 `list` 返回无运行中的后台任务。
- **实测图片边界**。agy 1.5.20 把 24,713 字节的 ACP 提示 PNG 和小尺寸 MCP 结果 PNG 内联到模型请求。大尺寸 MCP 结果 PNG 会落盘，本次样本为 24,713 字节（超过 16 KiB），模型只收到文件路径引用。用 `read_resource` 尝试读取该引用也失败，封装会话没有原生读盘工具。

## 借给好友

在 Coda 好友详情的「借给 TA 的 Agent」中，按原生资源 UUID 把本机或同空间的 Antigravity 授给好友。授权后，好友可以反复新建会话，续话沿用原授权。

- **只走 Nocturne**（1.16.0 起）：出借只走 Core 隔离运行时（`coda/agent-runtime@1`，见下「在 Nocturne 里出借」），agy 在 Nocturne 里运行，工作区通过提供方挂载。好友插件的旧兼容入口，即 `antigravity/friend-runtime@1` 的 `session` 流（老版本借用方的 `acp-out`／`acp-in` 与 `session-v2` 会转到这里），不再启动 agy、Nocturne 或任何进程：流先发 `{"ready": true}`，对写进来的第一个请求回 JSON-RPC 错误 `-32603`「Antigravity 出借已改为在 Nocturne 中运行，请借用方把 Coda 更新到支持 Nocturne 出借的版本」，随即结束，之后再写回 `not_found`。老版本借用方看到的就是这条提示。原先的「净室 + MCP」（私有 HOME 里直接起 agy、`coda-friend` 预设、stdio 垫片 `friend-mcp.mjs` 经回环转发主控 MCP、按垫片上报等工具列表）已整段删除。这条记录本身照旧发布：好友插件授权前检查它，撤权时调它的 `forget`（结束该授权的旧流，并删掉旧版本在 `friend-sessions/<授权>` 下留的目录），Core 好友清理调 `forget-isolated`，模型目录探测也挂在它上面。
- **出借端**使用出借机当前的 Antigravity 登录与额度。在 Mac 上出借需要 Apple 芯片和 macOS 26 以上。登录凭据留在出借机，只经 Nocturne 的取件桥交给客体：macOS 先读钥匙串、失败回退文件令牌 `~/.gemini/antigravity-cli/antigravity-oauth-token`；Linux 先读该文件令牌，没有再试 Secret Service（`secret-tool`）。Antigravity 1.8.13 需要 Core 61，好友网关需要支持 Core 选路的 Friends 0.27.6。
- **借用端**新建会话或设置下一轮时，可选择出借方的模型和该模型支持的思考强度，也可以沿用「模型默认」。模型目录在出借端插件启动后用临时隔离会话采集，采集结束后清理。采集失败时仍可按默认设置借用。
- 已有 Antigravity 授权沿用原授权号；Magpie 等走好友旧流的入口只会收到上面那条更新提示。

### 在 Nocturne 里出借

Antigravity 1.23.0 需要 Core 96，不再自带平台包。旧宿主沿用已发布的兼容版本。请单独安装并放行 Nocturne。Core 通过 `coda/agent-sandbox@1` 发现沙箱，向隔离入口与 `sandbox-catalog` 提供核验快照。只接受就绪的 `lend@1` 原生文件系统沙箱，隔离方式为虚拟机或进程沙箱。卸载或失效后立即停止准入，不回落 MCP。

会话目录的 `sandbox.json` 保存提供方和实现名。冷恢复时即使首帧是初始化，也会在加载或恢复请求时核对绑定。升级前无绑定的会话仅用 Nocturne 打开，成功后补记。提供方升级可以更换版本目录。

客体的 `HOME` 和 `TMPDIR` 沿用 Nocturne 的默认值，临时文件写入私有 HOME 下的 `.tmp`。模型目录探测先按借用会话的完整要求核对运行器特性，包括 `mcp-forward`，再用只要求 `credentials` 和 `credential-writeback` 的轻量描述探测模型，探测会话开在客体私有 HOME 的 `.tmp` 里。提供方身份、制品清单、运行器或 agy 摘要、插件版本、会话所需特性任一变化，都要重新探测。

兼容预检失败时，目录发布 `installed: false`，在 `readiness.catalog.reason` 写明原因。隔离入口收到首个初始化或打开会话的请求后预检，失败时用原请求 ID 返回同一原因和 ACP 错误码 `-32603`。

模型目录探测遇到瞬时故障时，目录同样发布 `installed: false`，同时 `sandbox-catalog` 贡献返回 `{ retry: true }`，Core 从 30 秒起逐次翻倍、最长 10 分钟退避重探（1.27.1 起，需要支持该返回值的 Core）。瞬时故障指沙箱与 agy 通过核验后，在启动或目录探测阶段出现的 ACP 请求报错、流提前结束、超时等，运行器还没报任何就绪状态就超时也算。插件等运行器退出、最终就绪状态到齐后才判断。缺少 Nocturne、未放行、待初始化、制品或摘要无效、平台、版本或特性不兼容、找不到或读不了 agy、agy 给的配置不符合约定（含 select 的选项是空值、缺少字符串 `value` 或 `name` 不是字符串）、探测被取消，都不请求重探；运行器报 `installed: false`、以失败码退出而没起客体，或 ACP 错误带 `data.nocturne.reason`（运行器拒绝启动的原因），也不请求重探。运行器没有明确拒绝就在客体起来前被信号终止，目录照样发布启动失败，但仍请求重探。客体起来后中途退出时，运行器给的错误带 `data.nocturne` 而没有 `reason`，照常重探。

Core 按清单启动 `agent/isolated-entry.mjs`。插件先校验清单、`nocturne-lend` 和 `nocturne`，再核对协议与特性，把 agy 的启动参数、环境、路径、命令规则和虚拟凭据声明经描述符 3 交给 `nocturne-lend run`。运行器从同一清单校验 `nocturne`，完成自检、私有目录和策略准备、启动与审计。插件转发 ACP 标准流，在会话打开或提示应答中报告登录写回失败。普通和封装入口的提示词转换、重试提示过滤等处理不作用于出借流。

- 1.26.0 起，借用会话的描述带 `startupFiles`，列出 agy 启动时要找的工作区文件：`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`.codeium.yaml`、`.mcp.json`、`.git`、`.gitignore`、`.gemini/settings.json`，运行器据此在客体启动前一次预热。只有 `version --json` 的 `features` 含 `startup-files` 的运行器（2.7.0 起）会收到，发给旧运行器前会去掉，不写进 `requires`。模型目录探测不带。运行器由插件的同一个用户直接启动，插件环境里有 `XDG_RUNTIME_DIR` 时原样传给它。
- 工作区由运行器通过 `CODA_ISOLATED_MCP` 连接项目机的 `coda.workspace-files`，优先挂到项目机真实路径，无法对齐时回退到 `/workspace/view/ws`。普通借用仅在 `nocturne-lend version --json` 声明支持 `lend@1` 和 `project-root` 时请求整机范围。兼容但不支持整机范围的版本沿用原描述。版本查询失败、协议不匹配或缺少必需特性时拒绝启动。封装、净室和模型目录探测不请求整机范围。新建、加载和恢复会话时按运行器实际回报的范围提示 agy。整机模式下原生文件工具可访问项目机上的任意路径，工作区模式下用命令读取工作区外的文件。运行器在初始化应答中声明 `provider-mount`，设置工作目录，项目文件操作和命令由项目机按授权执行。
- 借用会话要求运行器支持 `mcp-forward`。插件先转交 `initialize`，每次启动或恢复时按 `running.mcpServers` 覆盖私有 HOME 的 `.gemini/config/mcp_config.json`，只写当次服务的名称和 HTTP 地址。工作区仍由挂载和命令提供方处理。插件经描述符 4 核对 `mcp.ready` 的会话，写入成功才确认，写入失败或会话不符会拒绝本次打开。
- 借用入口（`isolated-entry.mjs`）与普通入口一样经 `Turns` 处理 `session/prompt` 的上游终态错误：一行 `⚠ NOT_FOUND (code 404): …` 之类的终态块暂存、回执 `end_turn` 到时改作 JSON-RPC `-32603` 错误；客体里的会话记录读不到，所以不走会话记录兜底。1.24.0 起，agy 无状态码的网络报错句 `There was a network issue connecting to the server, please try again.`（去掉首尾空白后整段恰为这一句，可带 `⚠ `）同样改作这一轮的错误，是普通终态失败，不标 `service_unavailable`，Coda 不按 15、30、60 秒自动重试，也不让工作流长等待，立即交还错误；正文引用这句或带别的内容不算。普通入口同样识别这一句。
- 借用入口在每个 `session/prompt` 的终答（无论 `result`、经 `Turns` 改写的错误还是 agy 原生错误）前，附一份脱敏的 `runtimeDiagnostics`：成功答复在 `result._meta.coda.runtimeDiagnostics`，错误答复在 `error.data._meta.coda.runtimeDiagnostics`，与 `failure` 同级，原有 `_meta` 和 `data` 字段原样保留；终答之前的 `session/update` 顺序不变。内容为 `{ v: 1, substrate: "nocturne" }`，可得时加 `runnerVersion`（运行器 `version --json` 的 `version`，没有则取 `commit` 前 12 位，仅限 `[0-9A-Za-z._+-]{1,40}`）。旧中转和旧借用端不认这个字段，照常透传或忽略。
- 运行器经描述符 4 发起 `credential.read` 时，插件读取出借机的 agy 登录。虚拟令牌文件要求运行器支持 `credential-writeback`。agy 原地写入后，Nocturne 在最后一次关闭时经 `credential.commit` 提交。agy 续期时先在同一目录写临时文件再改名覆盖令牌，插件为此声明暂存前缀 `antigravity-oauth-token.tmp-`（1.22.4 起），Nocturne 把这类改名也转为 `credential.commit`，续期后的登录可以写回出借机；此前改名会被 Nocturne 以 `EXDEV` 拒绝，新令牌存不回去。插件按读取时绑定的来源重读并比较代次，再更新原钥匙串项（保留原包装）或原子替换文件。钥匙串更新与 agy 一样通过 `/usr/bin/security -i` 的标准输入执行，完整命令超过 4096 字节时拒绝写回。agy 不加锁，比较与写入之间仍可能有并发更新。Secret Service 写回和删除登录会被拒绝。冲突、超时或钥匙串拒绝等失败只向项目机报告一次，下一轮可继续。审计代次仅含来源和随机代号。描述、命令行和会话 HOME 不写入登录令牌。
- `friend-runtime.mjs` 用同一运行器在临时目录探测模型目录，不挂项目。复用探测结果前重新校验清单和两个可执行文件。插件把运行器的安装状态和凭据状态、发布状态及模型目录结果写入 `coda/agent-runtime@1`。失败短句可发布，详细诊断只留在出借机。

在插件仓根目录运行 `node --test test/plugins/lend.test.mjs` 验证粘合层。设置 `LEND_E2E_RELEASE` 为平台包目录、`CODA_TEST_AGY` 为原版 agy 可执行文件绝对路径后，运行 `node --test --test-name-pattern Antigravity test/plugins/lend-e2e.test.mjs`。用例使用临时登录和离线模型，验证正式入口、项目读写和命令、虚拟取件、冷启动后接着用同一会话。运行器内部用例见 nocturne 的 `lend/tests/`。

## 普通会话的 MCP 回归测试

在插件仓根目录运行下面的命令。测试使用临时 HOME、本地模拟模型、真实 agy 1.6.1 和已安装依赖的后端，检查大页、空正文和单次工具失败后的连续调用。另设 `CODA_TEST_AGY_HOST_ROLE` 为正式包的 `dist/role.mjs` 绝对路径可切换到编译后的 shim。

```sh
CODA_TEST_AGY="$HOME/.local/bin/agy" CODA_TEST_CODA_BACKEND="$PWD/../backend/backend" \
  node --test test/plugins/antigravity/ordinary-real.test.mjs
```

## 已知限制

| 功能 | 情况 |
| --- | --- |
| Auto 的审批 | Auto 对不可逆操作仍会请求审批：无人值守的子会话遇到会停下等人，要不停就选「全部放行」。官方文档说明 Auto 需要终端沙箱，企业账号与沙箱不可用的机器可能没有 Auto |
| 全部放行 | 插件自己实现，Antigravity 没有这个模式（`full`、`yolo` 回 -32602，按会话的配置项和 `_meta` 也不起效）。选了它，入口给 agy 的底层模式是 `default`，之后 agy 发来的每条 `session/request_permission`，入口直接答复 `allow_once` 的选项，不转给 Coda，所以 Mac 与 iPhone 都不出审批卡片；用 `allow_once` 而不是 `allow_always`，免得把放行写进 agy 的项目权限。选项里没有 `allow_once` 就照常转给 Coda。会话中途可以切进切出，当场生效、不重启进程；切到别的模式即停止代答，agy 自己报出别的模式（例如退出 plan）也算离开。agy 拒绝切换时，会话不进入全部放行。切换那一瞬间已在路上的审批不处理。记录在入口进程里，每个会话一个进程，重启后用 `session/load` 接着聊时回到 `default`，要再选一次。它和 agy 的 `--dangerously-skip-permissions`、settings 里的 `toolPermission: always-proceed` 不同：那两个只在进程启动时读，按进程或整台机器生效，插件都不用，也不碰你的 `settings.json` |
| 会话指令 | 已声明标准 `systemPrompt`（agy 声明 `_meta.antigravity.systemPrompt.append` 才补），入口把它转译成 `_meta.antigravity.systemPrompt.append`（只认 `append` 加文本块），随 `session/new`、`session/load`、`session/resume` 送给 agy，不再靠首条用户输入兜底。agy 1.5.20 实测：指令生效、跨轮保持，`session/load` 传同样的文本时 agy 自己去重，不会叠加 |
| 表单提问 `elicitation/create` | agy 1.5.20 原生发出标准 ACP `elicitation/create`（含 1.5.16 起子 Agent 的提问与审批转发），入口双向原样透传，Coda 里出交互表单。`decline` 时 Coda 附带的自定义 `_meta.coda.reason` 目前会被 agy 当作普通跳过，原因文字到不了模型 |
| 插话 `_session/steering` | 不声明。1.5.20 复测：并发发第二条 `session/prompt` 时，旧一轮的 RPC 仍会立刻以 `end_turn` 提前结束，所以仍由 Coda 停下这一轮再发出新消息 |
| 额度的口径 | 报告按模型组给额度：同组模型共享每周与 5 小时限额，不是每个模型各算一份；报告里没有套餐名。第一次在某个目录运行 `/usage` 时，CLI 会在 `implicit/` 下留一个小文件；插件固定在系统临时目录运行，之后复用，不新增会话与项目记录 |
| 后台命令 `_coda/wait` | agy 的 `run_command` 等 `WaitMsBeforeAsync` 毫秒后把命令转后台：ACP 上那张 execute 卡一直 `in_progress`、没有内容，agy 的 ACP 没有任何后台提示（文字或字段；1.5.20 复核仍是这样）。1.5.15 起非 daemon 的后台任务期间 `session/prompt` 保持打开，但转后台那一刻 ACP 上仍看不出来，`transcript.jsonl` 的格式也与 1.5.15 的样本一致，所以这套补丁保留。入口在 Coda 声明 `_meta.coda.waits` 时，对有未结束 execute 调用的会话每秒只读追加读 `~/.gemini/antigravity-cli/brain/<会话>/.system_generated/logs/transcript.jsonl`（从该会话第一次出现 execute 调用时的文件末尾起，更早的不看），按下面两种记录登记与结案，其余不碰。**开始**：状态 `RUNNING` 的步骤，正文 `Tool is running as a background task with task id: <会话>/task-N` 与 `Task Description: <命令>`（任务号不是 ACP 的 `toolCallId`）；按命令对到仍未结束的 execute 调用：命令与描述完全相同；只有步骤带 `<truncated N bytes>` 标记（超长步骤的中段被 agy 换掉）时，才用命令的首尾分别对上标记前后两段；符合的调用不是恰好一个（没有，或同样的命令并发了几个）就不登记，保持纯 ACP。报 `waiting`：`waitId` 是任务号，`toolCallId` 是那次调用，标题是 agy 给的 `toolSummary`（没有就用命令首行），说明是命令，`outputFile` 是步骤里 `Task logs are available at:` 给的日志（步骤里没有就按目录布局推出 `.system_generated/tasks/task-N.log`），文件不存在就不带。**结束**：`SYSTEM` 步骤里 `Task id "…" finished with result:`（其后第一处 `Command exited with code N.` 非 0 报 `failed`，否则 `done`）或 `was canceled with result:`（`cancelled`）；那次调用的 ACP 更新先到也算，按 `rawOutput.exit_code` 判：0 或没有（`completed`）报 `done`，-1（agy 取消命令的样子）报 `cancelled`，其他非 0，或 `failed`，报 `failed`；谁先到算谁，终态只报一次，ACP 更新引起的报在那张卡自己的更新之后。命令带 `IsDaemon: true`（常驻进程）的报 `awaited: false`：显示，但不挡调用完成与会话静止；其余按要等的。原来那张 execute 卡照 agy 报的样子留着，入口不替它编结果：Coda 对带 `toolCallId` 的后台任务把那张卡显示为「已转入后台」，不收束成结果未确认，工具卡本身也不挡静止（Coda 的 docs/session-contracts.md「会话静止」）。`session/close`、或 agy 进程自己退出（不是 Coda 停它）时还没结案的报 `cancelled`。读不到文件、路径不存在、不是 JSON 或格式不认识、读失败都安静地退回纯 ACP 转发，不写 stdout、不影响会话；入口只读这个文件（和下面「子 Agent」的 JSON），不读 agy 的 SQLite。不报 `handling`（任务结束后 agy 自己唤醒模型续说，入口分不清那是哪一轮）；不声明 `stoppable`（ACP 没有停单个后台任务的方法，只能停这一轮，agy 取消命令后经 ACP 更新结案）。**会漏判**：Coda 没声明 `_meta.coda.waits`；会话记录不在 `~/.gemini/antigravity-cli/brain/` 下，或 agy 换了这两种记录的文字、字段；转后台时那次 ACP 调用的命令与记录里的描述对不上（改写过，或中段被截断后首尾太短认不出）；入口启动前已在后台的任务（`session/load` 恢复的旧任务不登记）；转后台的不是 `execute` 调用（`schedule`；子 Agent 见「子 Agent `_coda/wait`」一行）；入口先于结案通知退出的任务（报 `cancelled`，不是真实结果）。记录样本是 1.5.15，1.5.20 复核格式一致；agy 升级后格式变了，表现是漏判，不是出错 |
| 隐藏的失败 | 1.5.13 起 agy 重试时不再发那条提示（入口的过滤器保留作兜底），1.5.20 复核兼容。agy 的上游模型请求最终失败（容量、超时、断连……）时，ACP 仍可能回 `stopReason: end_turn`，Coda 看到的是一轮正常结束、没有回复。入口分两层处理，在 Coda 声明 `_meta.coda.waits` 与否都生效。**第一层，独立的终态报错块**（1.5.20 实测：工具跑完后继续生成回复时遇到上游 404 `NOT_FOUND (code 404): Requested entity was not found.` 或 503 等，agy 发一条单独的 `agent_message_chunk`，文字是 `\n⚠ <状态> (code 4xx/5xx): <说明>\n`，随即回 `end_turn`，这一步可能只留在 agy 私有的 SQLite 里、不导出到 `transcript.jsonl`）：该会话有进行中的 `session/prompt` 时，去掉首尾空白后整段文字恰为这一行（状态为大写字母、数字与下划线，码为 4xx 或 5xx；多行或夹在正文里的不算）的块，入口暂存、不转给 Coda、也不算这一轮已出声；回执 `end_turn` 到时丢掉它，改回 -32603 错误，`message` 是去掉 `⚠ ` 的错误文字，并在 stderr 记一行，不受这一轮此前已有回复文字或成功工具结果的限制（那些照常保留）；个人额度用尽见上文，无状态码的网络报错句 `There was a network issue connecting to the server, please try again.`（可带 `⚠ `）是普通错误，不自动重试，5xx 和本例中错误文字完全一致的 404 带 `service_unavailable` 和 `input: accepted`（Coda 按 15、30、60 秒重试），其余 4xx 是普通错误。暂存期间同一会话来了别的实质进展（回复或思考文字、工具调用与更新、计划、重试提示、权限或询问请求）、又来一条同样的块（前一条放行）、或来了新的 `session/prompt`，暂存块原样放行；`usage_update` 等元信息更新不算；回执不是 `end_turn`（取消等）时原样放行再回执，回执本身是 JSON-RPC 错误时丢掉；没有进行中的 `session/prompt`（如 `session/load` 回放历史）时一律照转。会话关闭或删除、agy 进程结束时清掉暂存。**第二层，会话记录兜底**：每个 `session/prompt` 发给 agy 前记下会话记录（同上的 `transcript.jsonl`）的末尾，agy 回 `end_turn` 时读这之后新增的步骤，**最后一步**是 `source: SYSTEM`、`type: ERROR_MESSAGE` 且 `error` 有文字的，才不转 `end_turn`，改回 -32603 错误，`message` 是 `error` 原文，并在入口的 stderr 记一行。**保守判定，拿不准就照转 `end_turn`**（改成错误会让 Coda 续跑，答案已给出后再跑一轮可能重复有副作用的事）：这一轮在 ACP 上已发过回复文字（`agent_message_chunk`，不含入口截下的重试提示）或成功的工具结果（`status: completed`）的，不改；收尾这一次读记录失败（文件没了、读不了）的，不改，不拿之前读到、缓存下来的错误顶替；错误步骤之前没出现这个 prompt 的用户输入步骤（`source: USER_EXPLICIT`、`type: USER_INPUT`）的，不改（上一轮晚写入的错误落在这个 prompt 开始之后，而新一轮什么都没写；没有用户输入步骤的轮次也不改）。依据：agy 内部重试时每次失败也会写一条 `ERROR_MESSAGE`（`API error (attempt N): …`），重试成功后模型的步骤接在后面，所以只有它是这一轮的最后一步才算最终失败；`stopReason` 不是 `end_turn`（取消等），或最后一步是别的（模型的回答；工具调用自己的 `status: ERROR` 步骤，如用户拒绝了权限，本机有一个会话就以它收尾），都不算。错误文字去掉首尾空白后恰为第一层示例中的 404，或符合 `<状态> (code 5xx):`（1.5.15 的样本是 `UNAVAILABLE (code 503): No capacity available for model …`）的，错误带 `data._meta.coda.failure = {kind: "service_unavailable", input: "accepted"}`，由 Coda 按 15、30、60 秒重试；个人额度用尽照前述处理；其余（超时、断连等）是普通错误，不自动重试。**只认 1.5.15 的样本（1.5.20 复核兼容）**：本机 115 个会话里有 34 条真实的 `ERROR_MESSAGE` 步骤（503 容量不足、流空闲 5 分钟超时、连接被重置、「The stream was interrupted」），它们后面全都接着模型的步骤（重试成功了）；「最后一步就是它」的真实记录本机没有，这条判据来自 T3 Code 读 agy 数据库的同一做法（它的最后一步类型是 `CORTEX_STEP_TYPE_ERROR_MESSAGE`）。**会漏判**：agy 回 `end_turn` 时记录还没写到那一步（入口不等）；这一轮已在 ACP 出声但随后真的失败（保守不改）；轮次没有用户输入步骤（保守不改）；agy 换了步骤类型或字段；会话记录读不到、格式不认识、读失败（都安静地照 ACP 的回答转发）。**会误判**：错误之后 agy 没再写步骤、这一轮却是它自己认为正常的结束（没见过） |
| 停在冒号的回复 | 模型没发出后续内容，还是 agy 或上游丢了，从 agy 的记录里分不出，入口只做补救。**判定**：正文去掉末尾空白与 `*`、`_`、`~` 后以「：」或「:」结尾，其后只有思考、用量、会话信息之类的更新。已取消、回答是错误或其他 `stopReason`、会话记录里这一轮最后一步是上游错误（同上一行第二层的读法，但不论是否已出声；借用入口读不到记录，不看这一项）、有未答的 Agent 请求、有没结束的工具调用（转后台的命令也算，会话记录已写明它结束的除外）、子 Agent 还在跑、同会话还有别的 prompt 时都不触发。**续接**：每个 Coda prompt 最多一次，后续更新照常转发，两段的 `usage` 相加（agy 报的是单次 prompt 的用量），`_meta` 按顶层键合并，同名取后一段。续接中取消，这一轮以 `cancelled` 结束；续接出错（含会话记录里以上游错误收尾，不论续接是否已出声）或 agy 退出，按原来的 `end_turn` 结束，并在 stderr 记一行，出错那一段已经报过的用量照样交出（怎么交见上文「轮中的实时用量」）。例外：借用会话续接期间登录写回失败，与同一轮里其他时候一样，在这一轮的应答里报为错误（写回失败只报这一次，不报用户就不知道登录没存上），已显示的正文不受影响。**局限**：本来就想以冒号收尾的回复会被多问一次，多花一次请求；续接提示留在 agy 自己的会话历史里（写明由 Coda 自动发出），用 agy CLI 打开会看到，Coda 不收 `session/load` 回放的历史，不显示它；子 Agent 是否结束，Coda 声明了 `_meta.coda.waits` 的普通入口按下一行的记录判断，其余情况读不到记录，会话里起过子 Agent 就不再续接；下一行说的「结案可能不到」时同样不再续接 |
| 子 Agent `_coda/wait` | agy 的 `invoke_subagent` 起的子 Agent 在 ACP 上只有一张工具卡，卡结束了子 Agent 还在跑。入口在 Coda 声明 `_meta.coda.waits` 时，在一个 prompt 回答期间每秒、回答时、之后只要还有子 Agent 在跑每秒，只读会话目录 `.system_generated/` 下两处纯 JSON：`subagents/<子会话>.json`（`state` 为 `SUBAGENT_STATE_ALIVE` 或 `SUBAGENT_STATE_KILLED`，`subagentDescriptor.role`、`typeName`）和收件箱 `messages/*.json`。入口第一次看到这个会话的 prompt 时就已有的子 Agent 与消息不算（那是以前的）。新出现且 `ALIVE` 的报 `waiting`：`kind: subagent`，`awaited: false`（不挡会话静止：见下面「结案可能不到」），`waitId` 与 `childSessionId` 都是子会话 ID，标题是 `role`（没有就用 `typeName`），说明是子会话收件箱里 `invoke_subagent` 那条消息的正文（派给它的任务，读不到就不带）。结束只认明确的信号：系统发到本会话收件箱的 `Subagent <ID> has gone idle.` 报 `done`；子会话自己发来的消息（进展、提问、汇报）分不出是不是做完，不结案；记录里的 `state` 变成 `KILLED` 报 `cancelled`；变成没见过的值不结案（第一次看到时就不是 `ALIVE` 的，也不登记）；`session/close` 或 agy 进程自己退出时还在跑的报 `cancelled`。不带 `toolCallId`（`invoke_subagent` 在 ACP 上的 `toolCallId` 与 agy 记录里的调用号是否一致没有样本），不带 `model`，不声明 `stoppable`（ACP 没有停一个子 Agent 的方法）。`childSessionId` 让 Coda 认得这个会话：agy 不经 ACP 报子会话的过程，入口也不替它编，所以委派清单里点开没有过程。**会漏判**：没声明 `_meta.coda.waits`；agy 换了这两处文件的位置或字段；子 Agent 闲置之后又被主 Agent 叫醒继续干（入口只登记一次，不按协议第 5 条用新 `waitId` 再登记）；在 agy 自己唤醒模型的一轮（不是 Coda 发的 prompt）里起的子 Agent，要等下一个 prompt 才发现；入口启动前已在跑的子 Agent。**结案可能不到**：本机样本里五个子 Agent 都发了最终汇报，会话里只有一条 `gone idle` 通知（出在其中一个中途等指引时），记录里的 `state` 到样本时也仍是 `ALIVE`；这样的子 Agent 入口收不到结束信号，会一直报在等，直到 `session/close` 或 agy 进程结束（报 `cancelled`）；所以一律报 `awaited: false`，它在委派清单里显示，但不挡会话静止，父会话可以照常结束这一轮。字段类型不对的记录：标题只取字符串字段，处理出错的那一条跳过，不影响会话与别的子 Agent。只有 1.5.15 的样本（一次起五个 `research` 子 Agent 的会话），1.5.20 复核两处 JSON 的位置与字段一致 |
| 没做：待回复、子会话过程、数据库 | **待回复**（agy 在任务或子 Agent 完成后自己唤醒模型续说，T3 Code 靠收件箱里未读的高优先级消息、或记录末尾没有后续模型步骤的 `SYSTEM_MESSAGE` 认出）：Coda 的对应是 `handling`，要在 prompt 之外报「在处理哪一项」并在这一轮结束时放开，入口看不出 agy 的这一轮什么时候结束，也没有 agy 在 prompt 之外经 ACP 推更新的样本；报错了会让 Coda 一直占着一轮自主轮次、用户的消息排队。**子会话的过程**（子 Agent 自己的步骤作为那个会话的 `session/update`）：要把子会话的 `transcript.jsonl` 翻成 ACP 更新，子会话能否经 ACP 恢复也未验证。**`conversations/<ID>.db`**（SQLite，步骤载荷是 Protobuf；T3 Code 靠它读 `INVOKE_SUBAGENT` 步骤里的子会话与启动文字、压缩步骤等）：需要 `node:sqlite` 与手写的 Protobuf 字段号（来自 agy 私有的 `exa.cortex_pb`，没有公开定义，随版本变）；现在要的信息都能从上面的 JSON 拿到，不值得吃下这份依赖和破损风险。「压缩上下文不上报 Coda」一行同理 |
| Plan 模式 | 产出计划文件并要求审阅，审阅前不动手；plan 下只读的 shell 命令也按权限规则请求审批，这是 agy 的设计 |
| 删除会话 | 已声明并支持 `session/delete`：agy 的 ACP 没有它（回 -32601），入口不转给 agy，而是运行 `agy conversations clean --yes -- <id>`：输出确认删除回 `{}`；agy 1.5.20 实测 `conversations clean` 把参数当前缀匹配（8 位前缀就能删掉整条会话），所以只有完整 UUID 才运行命令，其他形式的 ID（含短前缀）一律不启动 CLI、直接回 -32002；非零退出且 stderr 里有指向该 ID 的 `conversation "<id>" not found` 回 -32002（信号结束不算），其他失败回 -32603 并带原因，`sessionId` 缺失或含 NUL 回 -32602；探测会话（`coda-probe:`）只忘掉，不运行命令。同一会话的 `session/close` 会等它的删除结束再转给 agy（删除与关闭串行）。插件不直接删磁盘文件：那会绕过 agy 的取消、摘要缓存和搜索索引 |
| 附加目录 | 已恢复透传：`initialize` 的 `additionalDirectories` 能力与三个会话请求里的 `additionalDirectories` 都原样交给 agy。1.5.9 曾因「无 Cwd 的命令落在字典序最前的附加根」而屏蔽，1.5.13 修好了；1.5.20 实测 `session/new` 与 `session/load` 传字典序更靠前的附加目录时，无 `Cwd` 的命令仍稳定落在会话 `cwd` |
| Auto 下的宿主 Coda MCP | 普通会话新建和加载时，入口校验宿主的 Node 命令、当前线程、令牌、`mcp.sock` 与启动参数。源码的 `src/adapters/mcp-shim.mjs` 和正式包的 `dist/role.mjs mcp-shim` 都可识别，包括带 `--as-told` 或 `--no-tool-replay` 的调用。通过校验的服务器分配本次打开专用的名称。agy 1.5.21 的权限帧从 `toolCall.name` 识别该名称，1.6.1 的 `call_mcp_tool` 则核对 `args` 和 `rawInput` 中的服务器名与工具名。只有当前会话确认处于 `auto`，且权限帧对应这个名称时，入口才代选 `allow_once`。主控 `mcp.sock` 继续执行 Coda 的权限与审批。第三方、同名冲突、无法确认归属的请求，以及 `default` 下的请求，继续按原有流程审批。`full` 的行为照旧。agy 的[原生权限规则](https://antigravity.google/docs/cli-permissions)按服务器名和工具名匹配，插件保持 `settings.json` 原样。 |
| 压缩上下文不上报 Coda | Antigravity 会压缩上下文：`/compact` 在 `agy acp` 1.5.9 上实测会跑一次摘要，对话库里留下摘要步骤；二进制里也有按 token 阈值触发的压缩配置，自动压缩没有实测触发。但 ACP 流和 `acp-server` 日志都不报压缩（没有 `compaction_update`，也没有专门的通知或工具调用），唯一的痕迹在它私有的对话库里，入口不读它，也不从文本或用量反推。所以依赖压缩的功能（如 Ultra 压缩后重发说明）在它上面压缩后不生效；入口声明 `compactCommand: false`，Coda 的「缓存过期前压缩」也不替用户发它的 `/compact`，用户自己发不受影响 |
| 额度耗尽 | 终态提示或会话记录中的 `Individual quota reached.` 标为 `quota_exhausted`，有倒计时就带恢复时间。其他 429 不按个人额度用尽处理 |
| 没有桌面会话的 Linux 登录 | 未实测：Linux 用 Secret Service（D-Bus），二进制里有「keyring 失败就落文件」的回退，但文件路径与触发条件没查清。资源页在 Linux 上用 `secret-tool lookup service gemini username antigravity` 查条目（属性名按 go-keyring 的写法，未在真机上试过），文件令牌 `~/.gemini/antigravity-cli/antigravity-oauth-token` 存在且非空时直接当作已登录（不读内容）；没有该文件、没有 `secret-tool` 或查不到条目时，资源页当作未登录（只是仍在「设置 › 环境 › Antigravity」里出现，会话不受影响）。装了 `secret-tool` 却联系不上 Secret Service（典型是没有会话 D-Bus 的无桌面机器，它带错误信息退出）时，资源页读取失败，原因是「读不了 Secret Service」，在这样的机器上要在终端里运行 `agy acp --login` 登录 |
| 第三方模型 | 账号里的 Claude、GPT-OSS 未实测 |
| 配置探测 | Coda 读模型、思考档位与模式的目录时，入口用插件状态目录里的缓存（`$CODA_PLUGIN_STATE/catalog-v1.json`）答一个只在当前连接有效的虚拟会话（`coda-probe:` 开头，不接受 prompt、不能恢复、断线即释放）：**缓存命中时不建 Antigravity 会话**。缓存不按天数过期：距上次采集或比对满 1 小时后，下一次探测先跑一次 `agy models`（不建会话，约 2～3 秒，限时 8 秒），把它列出的模型（ID 与名称）和采集时记下的清单比对，一样就只记下比对时间（`catalog-v1.check.json`），不一样才重读；`agy models` 失败（未登录、断网、超时）时照旧用缓存，5 分钟后再比对，不因此重读；旧版插件留下的没有清单的缓存，在 `agy models` 第一次答上时重读一次。此外 agy 的路径或版本、`~/.gemini/antigravity-cli/settings.json` 变化、真实会话报的配置与缓存对不上时也重读。重读用一个独立的 `agy acp` 建一条空会话逐个模型读一遍：冷采集或模型变化重采集建的这条临时空会话，在采集子进程退出后由入口用 `agy conversations clean` 异步清理（不阻塞回包与锁释放，入口关闭时有界等待收尾），会话 ID 与清理结果记在 `catalog-v1.log`，清理失败只记日志。读失败时这次探测报错、不改用普通会话，同样的 agy 与设置 5 分钟内不再重读（未登录除外）；比对发现变化而重读失败时照旧用原缓存答。要支持配置探测的新版 Coda 才生效；旧版 Coda 每次探测仍各建一条空会话 |
| 并发进程 | 不加 `--process-per-session`：Coda 交给 Agent 的 MCP 服务器都是 stdio，官方只对 HTTP MCP 要求这个参数 |

## 验收

```sh
coda plugin check plugins/antigravity                     # 默认只读静态校验：清单、贡献点、BPMN 等，不执行插件代码
coda plugin check plugins/antigravity --resources         # 执行资源记录命令，读数合格式
coda plugin check plugins/antigravity --agent             # Agent 握手：protocolVersion 1，session/new 给出会话与当前模型
coda plugin check plugins/antigravity --agent --live      # 完整对话轮次：会话指令、回复、取消、session/load
```

然后在 Coda 里：发一句话收到回复；选 plan 出计划文件并停在审阅；选 default 跑一个要审批的命令，Mac 与 iPhone 都出卡片；选 auto 跑安全命令不再询问；选「全部放行」跑 `rm -rf`、写工作区外文件、调 MCP 工具都不出卡片，再切回 default 又出卡片；
重启后端后接着聊（`session/load`）；在环境设置登录一遍（贴授权码）。
