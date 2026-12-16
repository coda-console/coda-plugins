# Antigravity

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

要求 Antigravity CLI **1.5.20 及以上**：`agy acp` 从 1.5.0 才有，Auto 模式与模式保持的修复在 1.5.4，上下文用量在 1.5.8；
1.5.13 修好了附加目录下命令默认 cwd 的问题，并静音了重试提示；1.5.15 起非 daemon 的后台任务期间 `session/prompt` 保持打开；1.5.16 起子 Agent 的提问与审批转发为标准 `elicitation/create`；
1.5.20 起有 `agy conversations clean`（`session/delete` 靠它）与 `_meta.antigravity.systemPrompt.append`（会话指令）。
插件的行为与测试基线是 1.5.20（会话指令、附加目录、删除会话、`elicitation/create`、插话、后台命令、子 Agent 都在 1.5.20 上复核过）。

## 安装

1. **运行机装 Antigravity CLI**：插件在清单里声明依赖的外部程序 `agy`（`contributes.tools`，需要 Coda API Level 42）：Coda 在每台机器上按 `~/.local/bin/agy`、再按 PATH 上的 `agy` 的顺序找一次，用 `--version` 查版本（清单的 `versionEnv` 只在这一次问版本时带上 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，免得问版本触发 CLI 自动更新），低于 `minimum`（1.5.20）算太旧。找到且版本够才启动 Agent（`agentTools`），缺了、太旧或跑不起来时拦住 Agent 并说明原因；比 1.5.20 新的照常运行，不提示。
   入口、记录、登录和管理操作都不自己找 CLI，只用 Coda 经 `CODA_TOOLS` 交来的那一份路径；入口没有收到就报错退出，不启动任何 CLI，记录写「找不到 Antigravity CLI」。装没装好、版本够不够，都由 Coda 判断。

   安装、更新插件和在插件页点「修复」时，Coda 在工具不是可用状态时运行 `scripts/install.mjs`（资源页「Antigravity」的「安装」是操作 `install`，指向同一个脚本，结果 `{}`，说明写在标准错误）。脚本只做一件事，看 Coda 有没有交来 `agy`：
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
   - **资源页**：「资源 › 添加资源」里选「Antigravity」，Coda 显示授权链接，在浏览器里用 Google 账号确认，把授权页给的授权码贴回 Coda。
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

## 封装会话

1.11.4 起，终态报错块和会话记录中的上游错误去掉首尾空白后，若错误文字恰为 `NOT_FOUND (code 404): Requested entity was not found.`，入口按 5xx 同样的方式标记 `service_unavailable` 和 `input: accepted`，由 Coda 按 15、30、60 秒重试。其他 404 说明不触发这条规则。

1.11.3 起，封装会话和明确未提供 `workspace` 的隔离会话都不发布 agy 的原生命令。每个文本块中，块首或空白后的一串斜杠若紧跟非空白字符，入口在最后一个斜杠后分块，防止 agy 展开 `/plan` 等技能。首投、带 `<rejoin>` 上下文的输入和冷恢复都保留原文及同行图片。目录会话和带 `workspace` 的借用会话保持原行为。

1.11.2 在隔离运行时记录中分别发布 CLI 安装状态、凭据状态与模型目录探测结果。支持就绪状态的宿主上，凭据或模型目录未就绪时，首次在 30 秒后复查。就绪状态不变时，复查间隔逐次翻倍，最长 10 分钟。就绪状态改变或事件触发复查时，间隔重置为 30 秒。两者都就绪后停止定时复查。本机账号资源变化仍会触发复查，若发现未就绪则恢复定时复查。目录探测成功后只读当前 CLI 登录，不再为复查打开 agy 会话。状态和目录没变化时不重复发布。系统提示和图片输入能力来自 agy 初始化应答。封装和借用都在应用层隔离，冷恢复重新加载工具，保留 `list_resources`、`manage_task`、`read_resource`。回环验证中两个入口的小图结果均内联，大图结果给出私有目录内的文件引用。

从 1.11.0 起，清单声明 `packaged: true`。Coda 启动封装会话时设置 `CODA_AGENT_POLICY=packaged`，入口转到 `agent/packaged-entry.mjs`。普通会话沿用原入口行为。

- **运行环境**。封装会话支持 macOS 和 Linux，与好友借用共用 `sealed-runtime.mjs`。它用 `tools: []` 的 `coda-packaged` 预设，在私有 `HOME`、`TMPDIR` 和空工作区启动 `agy acp`。凭据桥只带入运行机当前的一份 Antigravity 登录，查找顺序与好友借用相同。网络环境只继承白名单内的代理变量（`HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY` 及小写形式）和 CA 变量（`SSL_CERT_FILE`、`SSL_CERT_DIR`、`NODE_EXTRA_CA_CERTS`）。
- **工具**。只接收当前宿主的一个 `coda` stdio MCP 描述符，校验 Node 命令、当前线程、令牌、`mcp.sock` 和封装参数。支持源码的 `src/adapters/mcp-shim.mjs` 和正式包的 `dist/role.mjs mcp-shim`。中继冷启动时复查插件工具，按实际工具列表以 `eager` 方式装配，中继确认所有 `tools/list` 页都已写到 agy 的标准输入后，再留 150 毫秒给 agy 登记工具，才发送首轮提示。等待超时返回 `service_unavailable` 和 `input: not_accepted`。中继只处理初始化、探活、工具列表、名单内工具调用和在途工具取消。冷恢复重新发现工具，新增、修改和删除在下一轮生效。
- **模式**。对外固定显示 `full`。入口拒绝越界的 `fs/*`、`terminal/*` 和原生权限请求，宿主仍负责 MCP 调用的权限。
- **恢复与清理**。私有目录依次选用 `$CODA_SESSION_TMP/antigravity-packaged`、`$CODA_PLUGIN_STATE/antigravity-packaged/<线程 ID 的 SHA-256>` 和进程临时目录。退出时清理临时令牌、MCP 配置、工作区和进程临时文件。前两种目录保留私有会话记录供恢复，使用进程临时目录时退出即删除整个目录。
- **实测工具边界**。agy 1.5.20 发给模型的工具声明只有宿主授权的 Coda MCP 工具，以及三个精确名称的残留元工具 `list_resources`、`read_resource`、`manage_task`。原生文件、终端、编辑、搜索、网络和子 Agent 工具均未出现。测试宿主声明资源能力时，中继拒绝 `resources/list` 和 `resources/read`。正式宿主未声明该能力，两条路径均无资源请求抵达宿主。`manage_task` 的 `list` 返回无运行中的后台任务。
- **实测图片边界**。agy 1.5.20 把 24,713 字节的 ACP 提示 PNG 和小尺寸 MCP 结果 PNG 内联到模型请求。大尺寸 MCP 结果 PNG 会落盘，本次样本为 24,713 字节（超过 16 KiB），模型只收到文件路径引用。用 `read_resource` 尝试读取该引用也失败，封装会话没有原生读盘工具。

## 净室实验

1.11.5 起，Core 隔离会话可以改由 Layer 的 `agy-cleanroom` 入口启动 agy。这是实验功能，默认关闭，只在本机离线假模型下用过。设置在「设置 › 插件 › Antigravity」，按机器分别填写：

| 设置 | 含义 |
| --- | --- |
| `antigravity.cleanroom` | 开关，默认 `false`。关闭时与之前完全一样。 |
| `antigravity.cleanroomLayer` | 本机 layer 可执行文件的绝对路径。填相对路径时拒绝启动（核对和启动要落在同一个文件上，相对路径会随两处的工作目录指向不同文件）。 |
| `antigravity.cleanroomLayerSha256` | 期望的 layer 整文件 SHA-256（64 位十六进制，大小写不拘），没有默认值。1.11.7 起开关打开时必须设置。 |
| `antigravity.cleanroomModelRelay` | 模型中继的 Unix 套接字，原样交给 `-model-relay`。 |

打开后，隔离入口（`agent/isolated-entry.mjs`）不读 Antigravity 登录，也不写 `mcp_config.json`、令牌文件或 agy 预设，而是以空环境运行 `layer agy-cleanroom`，参数依次为 `-agy`、`-sha256`、`-session`、`-home-parent`、`-model-relay`、`-mcp-socket`。

- **摘要**：启动时现算 agy 整文件的 SHA-256，按路径、大小、mtime、inode 和 ctime 缓存在 `$CODA_PLUGIN_STATE/cleanroom-agy-sha256.json`，有一项变化就重算（同大小、保留 mtime 的替换或原地改写也会重算）。就绪探测和启动可能同时刷新这份缓存，所以先写同目录的临时文件再改名替换；读到解析不了、或格式不对（不是对象，或字段缺失、类型不对，摘要不是字符串、不是 64 位小写十六进制）的缓存，按未命中处理，重新计算，并写一条「摘要缓存读取失败」的日志；不放行任何摘要，也不会因缓存损坏拒绝一个本来对的 layer 或 agy。
- **核对 layer**：1.11.7 起，每次启动入口前，插件先算 layer 整文件的 SHA-256，与 `antigravity.cleanroomLayerSha256` 对照，只在开关打开时生效。期望值写在这台机器的 Coda 设置里，由你在带外核对后填写（例如自己构建、签名后算出，或从构建记录里取）；插件不从 layer 同目录的任何旁路文件读取（能换掉程序的人也能换掉旁路文件），也不会在首次使用时记下当前值（那等于没有核对）。设置里的期望值不分大小写。
  - 拒绝启动的情形有六种，会话以 `service_unavailable` 回错，原因为「净室入口 layer 不可启动：」加下列之一，agy 和 layer 都不启动，更不会改用普通启动：「未设置 Layer 路径」；「Layer 路径不是绝对路径」；「未设置 Layer 摘要」；「Layer 摘要不符」；「Layer 不是普通文件」（例如命名管道，用非阻塞方式打开、对同一个描述符 `fstat` 判断，不会卡住）；「Layer 读取失败：<错误码>」（例如文件不存在 `ENOENT`）。按这个顺序判断，但期望摘要没有设置时，不论 layer 读不读得到，原因都是「未设置 Layer 摘要」。日志里写出 layer 的路径；读到了就同时写实际摘要，例如「净室实验：Layer 摘要不符（路径，SHA-256 …）」，方便你核对后填入。
  - 隔离运行时记录的就绪状态与启动共用同一个校验：开关打开后，只要有上面任何一种情形（包括什么都没填），`readiness.catalog` 就是 `error`（不可用），`reason` 与启动时拒绝的原因一致（读取失败带错误码）。改设置后重新判断。agy 的门禁提示读取失败与此分开处理：只写日志，不影响就绪状态。
  - layer 的摘要和 agy 的摘要用同一套缓存：按路径、大小、mtime、inode 和 ctime 命中，原子写入。元数据和内容都取自同一个已打开的文件（`fstat`），读完再核对一次元数据，读取期间变过就不写缓存（符号链接在两次查找之间改指向，不会把一个文件的摘要记在另一个文件名下）。缓存这一侧的任何步骤出错（读缓存，包括内容解析不了或格式不对；写暂存文件、改名、清理暂存文件，例如目录不存在或不可写、磁盘满），核对仍用算出来的摘要，只各写一条「摘要缓存读取失败」「摘要缓存写入失败」或「摘要缓存暂存文件清理失败」的日志，不影响核对结果和启动；只有读文件和算散列失败才会让核对失败。layer 的缓存在 `$CODA_PLUGIN_STATE/cleanroom-layer-sha256.json`（缓存只存一项，与 agy 的分文件存放，免得互相覆盖）。
  - **已知局限**：核对完到 layer 真正被执行之间有一个时间窗口，期间有人能写这个文件的话，可以把它换成别的程序。这里没有消除：要消除只能让核对和执行落在同一个已打开的文件上，而 layer 需要带 Hypervisor 权限声明的签名，从文件描述符路径执行并不可靠，为此改动启动方式超出本项的范围。所以 layer 所在目录和文件应只有你自己能写。
- **会话与 HOME**：会话 ID 每次随机生成。HOME 的父目录是隔离目录下的 `cleanroom/`，权限 0700。ACP 的 `session/new` 用 `cwd: /workspace/view/tmp`、`mcpServers: []`。
- **不能恢复**：每个会话的 HOME 都是新的，随会话删除，所以 `initialize` 的应答不声明恢复能力：`loadSession` 与 agy 以 snake_case 重复声明的 `load_session` 都为 `false`，`sessionCapabilities` 与 `session_capabilities` 去掉 `resume` 和 `load`。收到 `session/load` 或 `session/resume` 时回错，原因是「净室会话不能恢复」。
- **MCP**：插件在宿主进程里提供 Streamable HTTP 端点，监听系统临时目录下私有目录里的 `mcp.sock`，客体里只有这一个 `coda` 服务器，不起 stdio 垫片。工作区工具保持原名，具名服务的工具加 `<服务名>__` 前缀。工具名单只取启动时发现、已授权的那些，调用在列出时的上游会话里转给主控，由主控逐次核权。对 GET、DELETE 等请求一律回 405。
  - 合并后只要有重名（例如 `foo` 的 `bar__baz` 与 `foo__bar` 的 `baz`），就在启动前以 `service_unavailable` 拒绝 `initialize`，原因列出重名的工具，入口不启动。
  - 端点把 `tools/list` 应答写出后，才算工具已交付。判定条件与好友借用的垫片相同：每个有工具的服务，已授权的工具都已交给 agy。agy 首次列工具时，主控若少了任何一个已授权工具（被刷新掉或授权变了），或用 -32601 拒绝、列不出整个服务，端点回 -32603「主控 MCP 未列出全部已授权工具」，正在等工具的开会话立即以 `service_unavailable` 失败，不标成就绪。这次运行不会再列出工具，所以隔离入口回完这条错误就以失败退出，由编排层重启，不再接收新的请求。
  - 路由表只在完整列出、且应答已完整写给 agy 时整张替换。之后 agy 再列工具若遇到上面任何一种情况，或在应答写完前断开，已交付工具仍按原来的路由和上游会话调用；前一种情况端点同样回 -32603。
- **失败**：layer 路径、layer 摘要或模型中继未设置，layer 摘要不符，或 layer 起不来，`initialize` 以 `service_unavailable` 回错，并写明原因。入口在 agy 答 `initialize` 之前退出 126 时，同样以 `service_unavailable` 回错，原因取自它那一行 JSON 的 `refused`、`capability` 和 `message`。initialize 之后入口自己退出 125（或其他非零退出码）时，正在进行的工具等待立即结束（包括 agy 已答开会话、工具还没列完，或列完后那 150 ms 等待期间的情况）。入口不是被要求停止、自己退出时，不论退出码（包括 0），转给 agy 而 agy 还没答的请求都各回一次错，原因为 `净室会话失败：layer: …`（退出码 0 时为 `净室会话失败：退出码 0`）；agy 已经答过的（包括答错的 `initialize`）不再回。`initialize`、开会话和 `session/set_config_option` 按 `service_unavailable`，进行中的 `session/prompt` 按会话已结束（`_meta.coda.failure.kind: session_ended`，与本机入口在 agy 意外退出时相同）。入口在会话开起来之前（开会话的应答放行之前）自己退出，不论退出码（包括 0），都按开会话失败处理（以入口进程的退出为准，不等它的 stderr 关闭：它留下的子进程可以让 stderr 开着很久），原因为 `净室入口在会话就绪前退出：退出码 0`（非零退出码仍用上面的原因），等工具的开会话立即以 `service_unavailable` 失败，不会等到就绪时限，也不会被当作会话已经开起来；会话开起来之后入口以 0 自行退出，不算失败。向入口写请求时遇到 EPIPE（它的输入已经关了）不单独算失败：这次请求照旧留在途（进行中的 `session/prompt` 也一样，不因这次写入失败被丢出结算），同时入口被要求结束：立即发 SIGTERM，`GRACE_MS`（5 秒）内没退出就对整组发 SIGKILL（入口只关了输入、进程不退，也不会让请求一直挂着），在途请求随入口结束，和其他在途请求一样以上述原因收尾；之后再写同样处理。入口自己退出时也一样：在途请求以入口进程退出（或上述停机期限已到）为准结算，不等它的 stderr 关闭（它留下的子进程可以让 stderr 一直开着）；失败原因取退出时已收到的 stderr，晚到的部分不再挡结算。没有在途请求、入口又是非零退出时，隔离入口带着这条原因失败退出。任何情况下都不改用普通启动。
- **停止**：会话停止时不直接强杀入口：先关它的标准输入（agy 读到 EOF 正常结束），5 秒内没退出再发 SIGTERM，再过 5 秒仍没退出才 SIGKILL 它的进程组，让已建立的会话由入口自己删除 HOME、写完审计。
- **清理**：插件不删入口在 HOME 父目录下建的任何东西，不论入口怎样结束（126 的各种拒启包括 `session-exists`、125、被信号杀死），`<会话>` 这个 HOME 和 `<会话>.audit` 都不删。正常路径上入口自己清理；被异常杀死后留下的残留，与审计目录一样由运维按时间统一回收。插件只删自己建的 MCP 套接字目录。
- **未经门禁的 agy**：1.11.6 起，插件随发布带 `cleanroom-verified.json`，列出发布门禁验证过的 agy 版本和整文件 SHA-256。开关打开时，本机 agy 的摘要若不在清单里，会话照常启动，入口在日志里写「净室实验：agy 版本未经门禁验证（路径，SHA-256 …）」。隔离运行时记录的就绪状态在 `readiness.catalog.reason` 里写「agy 版本未经门禁验证」，不改变各项状态。改设置后重新判断。
- **范围**：好友借用（v1 流）和模型目录探测仍按普通方式启动。

### 发布门禁

发布前在有 HVF 的 Apple Silicon Mac 上手动运行。CI 不跑这一项，`npm test` 也不需要 HVF：

```sh
node scripts/antigravity-cleanroom-gate.mjs --layer <layer> [--agy <agy>] [--bench]
```

`<layer>` 是本机自用的 layer：用 `hvexperiment` 标签构建，以 ad hoc 方式签名，只带 `com.apple.security.hypervisor` 一项权限声明，不对外分发。`--agy` 默认 `~/.local/bin/agy`。

脚本先用 `cp -p` 把 agy 复制成一份临时快照，保留签名，并用 `codesign --verify --strict` 检查。之后读版本、算 SHA-256、跑验收和 `--bench`，用的都是这份快照，跑完删除。这样即使原路径上的 agy 中途被原地升级，清单登记的也还是验收过的那个二进制。

脚本用快照和 layer 运行 `test/plugins/antigravity/cleanroom-real.test.mjs`，要求全部用例都运行并通过，不能有跳过的用例。全部通过后，把快照的版本和整文件 SHA-256 写进 `plugins/antigravity/cleanroom-verified.json`，这个文件随发布一起提交。用例未全部通过时不写清单。

真机用例本身由 `CODA_TEST_AGY` 与 `CODA_TEST_AGY_CLEANROOM_LAYER` 两个环境变量开启，没有设置时跳过；它自己算出 layer 的整文件 SHA-256，按 `antigravity.cleanroomLayerSha256` 传入，门禁的对照测量也一样。它们从 Core 隔离调用方一侧启动 `agent/isolated-entry.mjs`，使用离线假模型和只授予一个工具的假 Core，检查以下几点：

- 每次模型请求（包括没有 `tools` 字段的请求）都整体校验。`tools` 里只能有 `functionDeclarations` 组，只声明已登记的空壳元工具（`call_mcp_tool`、`list_resources`、`read_resource`、`manage_task`）；`googleSearch` 这类额外工具组也算未登记工具。系统指令里的 MCP 清单按 `<mcp_servers>` 标签边界逐段校验，只能有一个 `coda` 服务器和那一个获授权工具。出现任何未登记的工具，用例都会失败。
- 主控列出、但不是工作区工具的根工具，由端点拒绝，调用不会到达主控。
- 主控撤掉授权后，agy 按原路由再调这个工具，会以失败结束这一轮，不会卡住，也不会到达业务处理器。
- 适配器重启后，`session/load` 和 `session/resume` 被拒绝。新开的会话带的是新的系统指令，agy 落盘的工具 schema 与授权的一致，工具可以调用。重启前后的全部模型请求都按上面的规则检查。

`--bench` 在验收通过后，在同一套夹具下对照净室与现有启动方式（开关关闭，宿主上直接启动 agy，再给出假模型的地址和 API Key），结果以 JSON 和表格输出。适配器和包装它的 `/usr/bin/time` 在同一个独立进程组里。每轮结束时，不论成败，都先关闭这一轮的适配器：关输入后 30 秒内没退出，就对整组发 SIGTERM，5 秒后仍没退出再发 SIGKILL，然后才删这一轮的目录。首个适配器和冷恢复的适配器都必须以退出码 0 结束，否则这一轮失败，报错里带它的 stderr，不计入样本。并发的几路要全部清理完，才关闭共用夹具；从建好临时目录起，后面任何一步出错（包括读不到本机型号），都会关闭夹具、删除目录。任何一路失败，脚本都以非零退出码结束，不会挂住。每轮在适配器答完时登记它的 layer 入口的进程组 ID（适配器被杀后 layer 在自己的进程组里，不随适配器的进程组一起结束，组长退出后组员的命令行里也认不出来），每轮收尾和整个对照收尾时，不论成败，按登记的进程组 ID 结束这些进程组，再删目录。关闭夹具、结束进程组、删目录互不依赖，各做各的，某一项出错不挡后面的，最后抛出最初的那个错误。

### 对照数据

2026-12-15 在 Mac17,14（Apple M5 Max）、macOS 27.2.1（26B131）上运行门禁和 `--bench`。agy 1.5.20 的 SHA-256 为 `5928eb6cde4b8d0bdf40808e5b9ced4769ed1ca3ca9d95e2344678ef0bebbf14`。真机验收 3 项全部通过，这个版本已写进清单。

两条路径用同一套夹具：离线假模型、只授予一个工具的假 Core、提示「reply OK」。每次测量都新起一个 Core 隔离入口。各项先跑 1 轮预热（不计入），再单路跑 5 轮，然后 4 路同时启动跑 5 轮。每轮取各会话的 p50 和 p95，表中是 5 轮的中位数。

| 指标 | 净室 单路 | 净室 4 路 p50 | 净室 4 路 p95 | 现有 单路 | 现有 4 路 p50 | 现有 4 路 p95 |
| --- | --: | --: | --: | --: | --: | --: |
| 启动（ms） | 311 | 324 | 326 | 104 | 113 | 114 |
| 首次回复（ms） | 668 | 695 | 729 | 337 | 358 | 360 |
| CPU（s） | 0.52 | 0.63 | 0.63 | 0.24 | 0.29 | 0.29 |
| 峰值 RSS（MiB） | 494 | 494 | 494 | 181 | 181 | 182 |
| 冷恢复（ms） | 594 | 652 | 669 | 324 | 354 | 356 |

- **启动**：从入口进程启动到 `initialize` 应答。
- **首次回复**：从入口进程启动，经 `session/new`，到这次提示的第一段 `agent_message_chunk`。
- **CPU、峰值 RSS**：由 `/usr/bin/time -l` 统计整棵进程树，CPU 为用户态加系统态之和，RSS 取其中最大的单个进程。净室为 layer（agy 在其中运行），现有方式为 agy。
- **冷恢复**：会话结束后，在同一隔离目录新起入口，到会话重新可用为止。净室不能恢复，所以测的是新开一个会话（`session/new` 应答）。现有方式测的是 `session/resume` 原会话的应答。
- 净室在启动时现算 agy 的摘要，并按路径、大小、mtime、inode 和 ctime 缓存在插件状态目录。测量共用同一个状态目录，预热后命中缓存。入口自己启动前还会整份核对一遍摘要，这部分计入净室的启动时间。

## 借给好友

在 Coda 好友详情的「借给 TA 的 Agent」中，按原生资源 UUID 把本机或同空间的 Antigravity 授给好友。授权后，好友可以反复新建会话，续话沿用原授权。

- **出借端**为 macOS 或 Linux，使用出借机当前的 Antigravity 登录与额度。不再使用 OS 沙箱（不用 Seatbelt 或 `bwrap`），`agy acp` 直接在出借机启动，靠应用层隔离：私有 `HOME` 与 `TMPDIR`、空工作区、`tools: []` 的 `coda-friend` 预设、只含主控 MCP 的配置，会话结束清理临时令牌与目录。登录凭据留在出借机：macOS 先读钥匙串、失败回退文件令牌 `~/.gemini/antigravity-cli/antigravity-oauth-token`；Linux 先读该文件令牌，没有再试 Secret Service（`secret-tool`）。Antigravity 1.8.13 需要 Core 61，好友网关需要支持 Core 选路的 Friends 0.27.6。
- **借用端**新建会话或设置下一轮时，可选择出借方的模型和该模型支持的思考强度，也可以沿用「模型默认」。模型目录在出借端插件启动后用临时隔离会话采集，采集结束后清理。采集失败时仍可按默认设置借用。
- **终态错误与重试提示**：出借端（Core 隔离与好友借用两条路径共用 `friend-runtime.mjs`）按本机入口同样的规则处理 agy 的 ACP 输出（`agent/turns.mjs`，复用 `failure.mjs`、`retry.mjs`、`background.mjs`）。单行 `⚠ NOT_FOUND (code 404): …` 之类的终态报错块（及个人额度用尽提示）在有进行中的 `session/prompt` 时暂存，回执 `end_turn` 到时改回 -32603 错误（5xx 和上述 1.11.4 所列的特定 404 带 `service_unavailable`，额度用尽带 `quota_exhausted`），不当作助手正文；暂存期间来了实质进展则原样放行，回执不是 `end_turn` 也放行，回执本身是错误则丢弃。单行 `⚠ API error (attempt N): …` 重试提示不转发。ACP 上没说话（无回复文字、无成功工具）就 `end_turn` 的一轮，若隔离 `HOME` 下 `.gemini/antigravity-cli/brain/<会话>/.system_generated/logs/transcript.jsonl` 的最后一步是上游错误，同样改回错误；只读文件、不起轮询、读不到就照常 `end_turn`。这些提示只写 stderr，不碰 JSON-RPC 的 stdout。判据细则见「已知限制」的「隐藏的失败」。
- **主控 MCP 的发现与重试**：`initialize` 的 `_meta.coda.friendMcpNames` 里点名的每个具名服务都要发现成功，主控显式回 `tools: []` 或 -32601 拒权的照旧省略，其余失败（含 `coda`）在 10 秒内退避重发，仍失败就以 `service_unavailable` 拒绝 `initialize`，不再静默少挂服务。发现时带上服务在 `initialize` 应答里下发的 `mcp-session-id`（头名不分大小写），`text/event-stream` 应答按 `data:` 行取对应 `id` 的那条；`initialize` 的结果须带非空字符串 `protocolVersion`，每页列表须是带 `tools` 数组的对象、数组每项都须是名字合法的工具对象（如 `[{}]`、`[null]` 或混有这样一项），否则按无效回包；`nextCursor` 缺省、`null` 或空串才算列完，其他非字符串（含 `0`、`false`）按无效回包；列表超过 512 个工具或 8 页后仍有 `nextCursor` 按超出上限失败，不截断放行。agy 的 stdio 垫片（`agent/friend-mcp.mjs`）遇到网络异常、HTTP 502/503/504、回包读取中断或 JSON（含 `data:` 行）无法解析时，对无副作用的 `initialize`、`notifications/initialized`、`tools/list` 在约 5 秒内按 100 ms 起的指数退避重发（在途请求、读回包和退避共用这一个 5 秒期限，到期不再多发；会话头和协议版本头只取自成功且带 result、无 error 的回包，`initialize` 开始时先清掉旧头）；完整的 HTTP 200 回包解析成功、协议上却不对（没有对应 `id` 的应答，或 `initialize` 没有 error 也没有带非空字符串 `protocolVersion` 的 result）时不重发，当场向 agy 回 -32603，不留任何会话头和协议版本头；垫片把 `initialize`、`notifications/initialized`、`tools/list` 逐个串行处理，其他请求（含 `tools/call`）排在它们之后；只有 `initialize` 和 `notifications/initialized` 都在当前上游会话被接受（通知回非 2xx 也算失败）才算握手完成，收到新 `initialize`、通知失败，或 `initialize`、`tools/list` 遇可重试失败即作废；`tools/call` 失败只拒绝这一条，不作废已完成的握手，之后的调用照常发给主控。`notifications/initialized` 重发前先用 agy 最近一次的 `initialize` 静默重新开会话；`tools/list` 在握手未完成时，先在同一期限内静默重做 `initialize` 与通知、换上新会话头再发，重做遇不可重试失败或超时就在本地回 -32603、不发列表；都不向 agy 重复写 `initialize` 应答。`tools/call` 等其他请求在握手未完成时直接在本地回 -32603，不发给主控。分页列表的续页若遇上会话重建（旧会话的游标不再有效），垫片在同一期限内从新会话首页起重拉已交付过的页数拿到对应游标（重拉各页的工具名同样上报回环），再以 agy 原请求的 `id` 应答这一页；新会话页数不够时回空页。`tools/call` 不重发，以免重复执行有副作用的工具。环境变量 `CODA_MCP_RETRY_BUDGET_MS`（毫秒，正整数）设了时，发现与阶段二等待（原 10 秒）、垫片重试（原 5 秒；出借端把它写进 agy 的环境和 MCP 配置里每个垫片的 `env`）以及封装会话的宿主 MCP 发现（原 9 秒）和首轮等待（原 5 秒）都改用这个预算。封装会话的中继不走 HTTP，无此问题；它在打开阶段（宿主 MCP 退出、发现超时或失败）以带 `data: { code: 'service_unavailable', effects: 'none' }` 的 -32603 拒绝，可重开。
- **工具执行**在借用方项目里。`initialize` 的 `friendMcpNames` 明确包含 `workspace` 时，根 MCP 必须列出至少一个 `workspace__` 工具。根拒权（-32601）、列完所有页仍无工作区工具或重试后仍不可用时，出借端以 `service_unavailable`、`effects: none` 拒绝初始化，不接收提示。显式名单不含 `workspace`（包括空名单）时不探测根。旧桥未传名单时仍探测根，拒权或没有工作区工具时省略工作区服务。出借端只向 agy 露出项目机 `tools/list` 实际列出的、名字以 `workspace__` 开头的工具（启动时沿分页问一次，瞬时失败同样在预算内退避重发，不再写死工具名）：只有前三个的旧项目机照常就绪，`workspace__bash_output`、`workspace__bash_stop` 及之后新增的 `workspace__` 工具自动露出，其余根工具（如 `remote_exec`）不露出。发现超时、持续 503 或回包无效时，初始化返回 `service_unavailable`。就绪按各页实际交付的工具累积判定：写进 agy 配置、工具非空的每个服务（`workspace` 和每个具名服务，如 `coda`）已发现的工具都经回环 `tools/list` 交给 agy，才算就绪（以垫片 `friend-mcp.mjs` 把 `tools/list` 应答写给 agy 之后向回环上报的工具名为准，主控回了什么不算；垫片只上报成功应答里实际写出的、名单内的工具）；没有任何服务有工具可列时不等 agy 列表，直接就绪。agy 在 `session/new`、`session/resume` 时（不必等 `session/prompt`，1.5.20 实测新建与恢复都如此）就启动全部服务并逐个 `initialize`、`tools/list`，出借端据此在这两个请求的应答之前等就绪，再留 150 ms 给 agy 异步登记，这次开会话从发出到选定会话（或失败、放弃）一直占着，期间再来的开会话请求以「Antigravity 会话不匹配」拒绝；预算 10 秒，超时则这次开会话失败为 `service_unavailable`（顶层 `data: {code: 'service_unavailable', effects: 'none'}`；同一请求 ID 不会再有第二条应答：它从开会话的在途表里移除并记为已放弃，agy 之后迟到的成功或错误应答都被丢弃，也不挡住之后的开会话），首个 `session/prompt` 前仍有同一道兜底，超时不把 prompt 交给 agy：Core 隔离入口回 -32603 并带 `data._meta.coda.failure: {kind: 'service_unavailable', input: 'not_accepted'}`（借用端按未接收输入重试），好友借用 v1 旧桥回 `service_unavailable`。封装会话在首个 `session/prompt` 前等 `coda` 的全部工具页交付，超时同样带 `not_accepted`。文件读写限项目内，命令默认人工审批，也可在会话中明确选择「跳过所有审批」。命令卡显示工作目录和执行结果。好友离线、MCP 未就绪或撤权时，会话说明原因；撤权中止连接和在途工具。
- 已有 Antigravity 授权沿用原授权号，Magpie 的旧入口仍可用。

更多见[好友插件](../friends/README.md#把-agent-借给好友)。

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
| 隐藏的失败 | 1.5.13 起 agy 重试时不再发那条提示（入口的过滤器保留作兜底），1.5.20 复核兼容。agy 的上游模型请求最终失败（容量、超时、断连……）时，ACP 仍可能回 `stopReason: end_turn`，Coda 看到的是一轮正常结束、没有回复。入口分两层处理，在 Coda 声明 `_meta.coda.waits` 与否都生效。**第一层，独立的终态报错块**（1.5.20 实测：工具跑完后继续生成回复时遇到上游 404 `NOT_FOUND (code 404): Requested entity was not found.` 或 503 等，agy 发一条单独的 `agent_message_chunk`，文字是 `\n⚠ <状态> (code 4xx/5xx): <说明>\n`，随即回 `end_turn`，这一步可能只留在 agy 私有的 SQLite 里、不导出到 `transcript.jsonl`）：该会话有进行中的 `session/prompt` 时，去掉首尾空白后整段文字恰为这一行（状态为大写字母、数字与下划线，码为 4xx 或 5xx；多行或夹在正文里的不算）的块，入口暂存、不转给 Coda、也不算这一轮已出声；回执 `end_turn` 到时丢掉它，改回 -32603 错误，`message` 是去掉 `⚠ ` 的错误文字，并在 stderr 记一行，不受这一轮此前已有回复文字或成功工具结果的限制（那些照常保留）；个人额度用尽见上文，5xx 和本例中错误文字完全一致的 404 带 `service_unavailable` 和 `input: accepted`（Coda 按 15、30、60 秒重试），其余 4xx 是普通错误。暂存期间同一会话来了别的实质进展（回复或思考文字、工具调用与更新、计划、重试提示、权限或询问请求）、又来一条同样的块（前一条放行）、或来了新的 `session/prompt`，暂存块原样放行；`usage_update` 等元信息更新不算；回执不是 `end_turn`（取消等）时原样放行再回执，回执本身是 JSON-RPC 错误时丢掉；没有进行中的 `session/prompt`（如 `session/load` 回放历史）时一律照转。会话关闭或删除、agy 进程结束时清掉暂存。**第二层，会话记录兜底**：每个 `session/prompt` 发给 agy 前记下会话记录（同上的 `transcript.jsonl`）的末尾，agy 回 `end_turn` 时读这之后新增的步骤，**最后一步**是 `source: SYSTEM`、`type: ERROR_MESSAGE` 且 `error` 有文字的，才不转 `end_turn`，改回 -32603 错误，`message` 是 `error` 原文，并在入口的 stderr 记一行。**保守判定，拿不准就照转 `end_turn`**（改成错误会让 Coda 续跑，答案已给出后再跑一轮可能重复有副作用的事）：这一轮在 ACP 上已发过回复文字（`agent_message_chunk`，不含入口截下的重试提示）或成功的工具结果（`status: completed`）的，不改；收尾这一次读记录失败（文件没了、读不了）的，不改，不拿之前读到、缓存下来的错误顶替；错误步骤之前没出现这个 prompt 的用户输入步骤（`source: USER_EXPLICIT`、`type: USER_INPUT`）的，不改（上一轮晚写入的错误落在这个 prompt 开始之后，而新一轮什么都没写；没有用户输入步骤的轮次也不改）。依据：agy 内部重试时每次失败也会写一条 `ERROR_MESSAGE`（`API error (attempt N): …`），重试成功后模型的步骤接在后面，所以只有它是这一轮的最后一步才算最终失败；`stopReason` 不是 `end_turn`（取消等），或最后一步是别的（模型的回答；工具调用自己的 `status: ERROR` 步骤，如用户拒绝了权限，本机有一个会话就以它收尾），都不算。错误文字去掉首尾空白后恰为第一层示例中的 404，或符合 `<状态> (code 5xx):`（1.5.15 的样本是 `UNAVAILABLE (code 503): No capacity available for model …`）的，错误带 `data._meta.coda.failure = {kind: "service_unavailable", input: "accepted"}`，由 Coda 按 15、30、60 秒重试；个人额度用尽照前述处理；其余（超时、断连等）是普通错误，不自动重试。**只认 1.5.15 的样本（1.5.20 复核兼容）**：本机 115 个会话里有 34 条真实的 `ERROR_MESSAGE` 步骤（503 容量不足、流空闲 5 分钟超时、连接被重置、「The stream was interrupted」），它们后面全都接着模型的步骤（重试成功了）；「最后一步就是它」的真实记录本机没有，这条判据来自 T3 Code 读 agy 数据库的同一做法（它的最后一步类型是 `CORTEX_STEP_TYPE_ERROR_MESSAGE`）。**会漏判**：agy 回 `end_turn` 时记录还没写到那一步（入口不等）；这一轮已在 ACP 出声但随后真的失败（保守不改）；轮次没有用户输入步骤（保守不改）；agy 换了步骤类型或字段；会话记录读不到、格式不认识、读失败（都安静地照 ACP 的回答转发）。**会误判**：错误之后 agy 没再写步骤、这一轮却是它自己认为正常的结束（没见过） |
| 子 Agent `_coda/wait` | agy 的 `invoke_subagent` 起的子 Agent 在 ACP 上只有一张工具卡，卡结束了子 Agent 还在跑。入口在 Coda 声明 `_meta.coda.waits` 时，在一个 prompt 回答期间每秒、回答时、之后只要还有子 Agent 在跑每秒，只读会话目录 `.system_generated/` 下两处纯 JSON：`subagents/<子会话>.json`（`state` 为 `SUBAGENT_STATE_ALIVE` 或 `SUBAGENT_STATE_KILLED`，`subagentDescriptor.role`、`typeName`）和收件箱 `messages/*.json`。入口第一次看到这个会话的 prompt 时就已有的子 Agent 与消息不算（那是以前的）。新出现且 `ALIVE` 的报 `waiting`：`kind: subagent`，`awaited: false`（不挡会话静止：见下面「结案可能不到」），`waitId` 与 `childSessionId` 都是子会话 ID，标题是 `role`（没有就用 `typeName`），说明是子会话收件箱里 `invoke_subagent` 那条消息的正文（派给它的任务，读不到就不带）。结束只认明确的信号：系统发到本会话收件箱的 `Subagent <ID> has gone idle.` 报 `done`；子会话自己发来的消息（进展、提问、汇报）分不出是不是做完，不结案；记录里的 `state` 变成 `KILLED` 报 `cancelled`；变成没见过的值不结案（第一次看到时就不是 `ALIVE` 的，也不登记）；`session/close` 或 agy 进程自己退出时还在跑的报 `cancelled`。不带 `toolCallId`（`invoke_subagent` 在 ACP 上的 `toolCallId` 与 agy 记录里的调用号是否一致没有样本），不带 `model`，不声明 `stoppable`（ACP 没有停一个子 Agent 的方法）。`childSessionId` 让 Coda 认得这个会话：agy 不经 ACP 报子会话的过程，入口也不替它编，所以委派清单里点开没有过程。**会漏判**：没声明 `_meta.coda.waits`；agy 换了这两处文件的位置或字段；子 Agent 闲置之后又被主 Agent 叫醒继续干（入口只登记一次，不按协议第 5 条用新 `waitId` 再登记）；在 agy 自己唤醒模型的一轮（不是 Coda 发的 prompt）里起的子 Agent，要等下一个 prompt 才发现；入口启动前已在跑的子 Agent。**结案可能不到**：本机样本里五个子 Agent 都发了最终汇报，会话里只有一条 `gone idle` 通知（出在其中一个中途等指引时），记录里的 `state` 到样本时也仍是 `ALIVE`；这样的子 Agent 入口收不到结束信号，会一直报在等，直到 `session/close` 或 agy 进程结束（报 `cancelled`）；所以一律报 `awaited: false`，它在委派清单里显示，但不挡会话静止，父会话可以照常结束这一轮。字段类型不对的记录：标题只取字符串字段，处理出错的那一条跳过，不影响会话与别的子 Agent。只有 1.5.15 的样本（一次起五个 `research` 子 Agent 的会话），1.5.20 复核两处 JSON 的位置与字段一致 |
| 没做：待回复、子会话过程、数据库 | **待回复**（agy 在任务或子 Agent 完成后自己唤醒模型续说，T3 Code 靠收件箱里未读的高优先级消息、或记录末尾没有后续模型步骤的 `SYSTEM_MESSAGE` 认出）：Coda 的对应是 `handling`，要在 prompt 之外报「在处理哪一项」并在这一轮结束时放开，入口看不出 agy 的这一轮什么时候结束，也没有 agy 在 prompt 之外经 ACP 推更新的样本；报错了会让 Coda 一直占着一轮自主轮次、用户的消息排队。**子会话的过程**（子 Agent 自己的步骤作为那个会话的 `session/update`）：要把子会话的 `transcript.jsonl` 翻成 ACP 更新，子会话能否经 ACP 恢复也未验证。**`conversations/<ID>.db`**（SQLite，步骤载荷是 Protobuf；T3 Code 靠它读 `INVOKE_SUBAGENT` 步骤里的子会话与启动文字、压缩步骤等）：需要 `node:sqlite` 与手写的 Protobuf 字段号（来自 agy 私有的 `exa.cortex_pb`，没有公开定义，随版本变）；现在要的信息都能从上面的 JSON 拿到，不值得吃下这份依赖和破损风险。「压缩上下文不上报 Coda」一行同理 |
| Plan 模式 | 产出计划文件并要求审阅，审阅前不动手；plan 下只读的 shell 命令也按权限规则请求审批，这是 agy 的设计 |
| 删除会话 | 已声明并支持 `session/delete`：agy 的 ACP 没有它（回 -32601），入口不转给 agy，而是运行 `agy conversations clean --yes -- <id>`：输出确认删除回 `{}`；agy 1.5.20 实测 `conversations clean` 把参数当前缀匹配（8 位前缀就能删掉整条会话），所以只有完整 UUID 才运行命令，其他形式的 ID（含短前缀）一律不启动 CLI、直接回 -32002；非零退出且 stderr 里有指向该 ID 的 `conversation "<id>" not found` 回 -32002（信号结束不算），其他失败回 -32603 并带原因，`sessionId` 缺失或含 NUL 回 -32602；探测会话（`coda-probe:`）只忘掉，不运行命令。同一会话的 `session/close` 会等它的删除结束再转给 agy（删除与关闭串行）。插件不直接删磁盘文件：那会绕过 agy 的取消、摘要缓存和搜索索引 |
| 附加目录 | 已恢复透传：`initialize` 的 `additionalDirectories` 能力与三个会话请求里的 `additionalDirectories` 都原样交给 agy。1.5.9 曾因「无 Cwd 的命令落在字典序最前的附加根」而屏蔽，1.5.13 修好了；1.5.20 实测 `session/new` 与 `session/load` 传字典序更靠前的附加目录时，无 `Cwd` 的命令仍稳定落在会话 `cwd` |
| Auto 下的宿主 Coda MCP | 入口在新建和恢复时校验宿主提供的 stdio shim、当前线程、令牌与 `mcp.sock` 参数。agy 1.5.21 的权限帧用 `toolCall.name` 报工具名，入口给通过校验的服务器分配本次打开专用的 MCP 名称，避免与本机配置中的同名服务混淆。只有当前会话确认处于 `auto`，且权限帧对应这个名称时，入口才代选 `allow_once`。主控 `mcp.sock` 继续执行 Coda 的权限与审批。第三方、同名冲突、无法确认归属的请求，以及 `default` 下的请求，继续按原有流程审批。`full` 的行为照旧。agy 的[原生权限规则](https://antigravity.google/docs/cli-permissions)按服务器名和工具名匹配，插件保持 `settings.json` 原样。 |
| 压缩上下文不上报 Coda | Antigravity 会压缩上下文：`/compact` 在 `agy acp` 1.5.9 上实测会跑一次摘要，对话库里留下摘要步骤；二进制里也有按 token 阈值触发的压缩配置，自动压缩没有实测触发。但 ACP 流和 `acp-server` 日志都不报压缩（没有 `compaction_update`，也没有专门的通知或工具调用），唯一的痕迹在它私有的对话库里，入口不读它，也不从文本或用量反推。所以依赖压缩的功能（如 Ultra 压缩后重发说明）在它上面压缩后不生效 |
| 额度耗尽 | 终态提示或会话记录中的 `Individual quota reached.` 标为 `quota_exhausted`，有倒计时就带恢复时间。其他 429 不按个人额度用尽处理 |
| 没有桌面会话的 Linux 登录 | 未实测：Linux 用 Secret Service（D-Bus），二进制里有「keyring 失败就落文件」的回退，但文件路径与触发条件没查清。资源页在 Linux 上用 `secret-tool lookup service gemini username antigravity` 查条目（属性名按 go-keyring 的写法，未在真机上试过），文件令牌 `~/.gemini/antigravity-cli/antigravity-oauth-token` 存在且非空时直接当作已登录（不读内容）；没有该文件、没有 `secret-tool` 或查不到条目时，资源页当作未登录（只是仍在「添加资源」里出现，会话不受影响）。装了 `secret-tool` 却联系不上 Secret Service（典型是没有会话 D-Bus 的无桌面机器，它带错误信息退出）时，资源页读取失败，原因是「读不了 Secret Service」，在这样的机器上要在终端里运行 `agy acp --login` 登录 |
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
重启后端后接着聊（`session/load`）；资源页登录一遍（贴授权码）。
