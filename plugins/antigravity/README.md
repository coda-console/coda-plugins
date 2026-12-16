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

1.11.3 起，封装会话和明确未提供 `workspace` 的隔离会话都不发布 agy 的原生命令（1.16.0 起出借会话一律如此）。每个文本块中，块首或空白后的一串斜杠若紧跟非空白字符，入口在最后一个斜杠后分块，防止 agy 展开 `/plan` 等技能。首投、带 `<rejoin>` 上下文的输入和冷恢复都保留原文及同行图片。目录会话保持原行为。

1.11.2 在隔离运行时记录中分别发布 CLI 安装状态、凭据状态与模型目录探测结果。支持就绪状态的宿主上，凭据或模型目录未就绪时，首次在 30 秒后复查。就绪状态不变时，复查间隔逐次翻倍，最长 10 分钟。就绪状态改变或事件触发复查时，间隔重置为 30 秒。两者都就绪后停止定时复查。本机账号资源变化仍会触发复查，若发现未就绪则恢复定时复查。目录探测成功后只读当前 CLI 登录，不再为复查打开 agy 会话。状态和目录没变化时不重复发布。系统提示和图片输入能力来自 agy 初始化应答。封装和借用都在应用层隔离，冷恢复重新加载工具，保留 `list_resources`、`manage_task`、`read_resource`。回环验证中两个入口的小图结果均内联，大图结果给出私有目录内的文件引用。

从 1.11.0 起，清单声明 `packaged: true`。Coda 启动封装会话时设置 `CODA_AGENT_POLICY=packaged`，入口转到 `agent/packaged-entry.mjs`。普通会话沿用原入口行为。

- **运行环境**。封装会话支持 macOS 和 Linux，运行在 `sealed-runtime.mjs` 上（Layer 出借只复用其中的目录布局、清理和登录读取）。它用 `tools: []` 的 `coda-packaged` 预设，在私有 `HOME`、`TMPDIR` 和空工作区启动 `agy acp`。凭据桥只带入运行机当前的一份 Antigravity 登录，查找顺序与好友借用读出借机登录时相同。网络环境只继承白名单内的代理变量（`HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY` 及小写形式）和 CA 变量（`SSL_CERT_FILE`、`SSL_CERT_DIR`、`NODE_EXTRA_CA_CERTS`）。
- **工具**。只接收当前宿主的一个 `coda` stdio MCP 描述符，校验 Node 命令、当前线程、令牌、`mcp.sock` 和封装参数。支持源码的 `src/adapters/mcp-shim.mjs` 和正式包的 `dist/role.mjs mcp-shim`。中继冷启动时复查插件工具，按实际工具列表以 `eager` 方式装配，中继确认所有 `tools/list` 页都已写到 agy 的标准输入后，再留 150 毫秒给 agy 登记工具，才发送首轮提示。等待超时返回 `service_unavailable` 和 `input: not_accepted`。中继只处理初始化、探活、工具列表、名单内工具调用和在途工具取消。冷恢复重新发现工具，新增、修改和删除在下一轮生效。
- **模式**。对外固定显示 `full`。入口拒绝越界的 `fs/*`、`terminal/*` 和原生权限请求，宿主仍负责 MCP 调用的权限。
- **恢复与清理**。私有目录依次选用 `$CODA_SESSION_TMP/antigravity-packaged`、`$CODA_PLUGIN_STATE/antigravity-packaged/<线程 ID 的 SHA-256>` 和进程临时目录。退出时清理临时令牌、MCP 配置、工作区和进程临时文件。前两种目录保留私有会话记录供恢复，使用进程临时目录时退出即删除整个目录。
- **实测工具边界**。agy 1.5.20 发给模型的工具声明只有宿主授权的 Coda MCP 工具，以及三个精确名称的残留元工具 `list_resources`、`read_resource`、`manage_task`。原生文件、终端、编辑、搜索、网络和子 Agent 工具均未出现。测试宿主声明资源能力时，中继拒绝 `resources/list` 和 `resources/read`。正式宿主未声明该能力，两条路径均无资源请求抵达宿主。`manage_task` 的 `list` 返回无运行中的后台任务。
- **实测图片边界**。agy 1.5.20 把 24,713 字节的 ACP 提示 PNG 和小尺寸 MCP 结果 PNG 内联到模型请求。大尺寸 MCP 结果 PNG 会落盘，本次样本为 24,713 字节（超过 16 KiB），模型只收到文件路径引用。用 `read_resource` 尝试读取该引用也失败，封装会话没有原生读盘工具。

## 借给好友

开发测试中的 `agent/lend-adapter.mjs` 从现有策略提取 agy 配置，`agent/lend.mjs` 按测试提供的清单路径和 SHA-256 校验并启动假运行器。可在仓库根目录运行 `node --test test/plugins/lend.test.mjs` 验证 `lend@1`。现行出借入口仍使用 `agent/layer.mjs`。

在 Coda 好友详情的「借给 TA 的 Agent」中，按原生资源 UUID 把本机或同空间的 Antigravity 授给好友。授权后，好友可以反复新建会话，续话沿用原授权。

- **只走 Layer**（1.16.0 起）：出借只走 Core 隔离运行时（`coda/agent-runtime@1`，见下「在 agent-layer 里出借」），agy 在 agent-layer 里运行，看不到、也调不了任何 MCP 工具。好友插件的旧兼容入口，即 `antigravity/friend-runtime@1` 的 `session` 流（老版本借用方的 `acp-out`／`acp-in` 与 `session-v2` 会转到这里），不再启动 agy、Layer 或任何进程：流先发 `{"ready": true}`，对写进来的第一个请求回 JSON-RPC 错误 `-32603`「Antigravity 出借已改为在 agent-layer 中运行，请借用方把 Coda 更新到支持 Layer 出借的版本」，随即结束，之后再写回 `not_found`。老版本借用方看到的就是这条提示。原先的「净室 + MCP」（私有 HOME 里直接起 agy、`coda-friend` 预设、stdio 垫片 `friend-mcp.mjs` 经回环转发主控 MCP、按垫片上报等工具列表）已整段删除。这条记录本身照旧发布：好友插件授权前检查它，撤权时调它的 `forget`（结束该授权的旧流，并删掉旧版本在 `friend-sessions/<授权>` 下留的目录），Core 好友清理调 `forget-isolated`，模型目录探测也挂在它上面。
- **出借端**须是能跑 agent-layer HVF 的 Apple Silicon Mac（见下「Layer 制品」），使用出借机当前的 Antigravity 登录与额度。登录凭据留在出借机，只经 Layer 的取件桥交给客体：macOS 先读钥匙串、失败回退文件令牌 `~/.gemini/antigravity-cli/antigravity-oauth-token`；Linux 先读该文件令牌，没有再试 Secret Service（`secret-tool`）。Antigravity 1.8.13 需要 Core 61，好友网关需要支持 Core 选路的 Friends 0.27.6。
- **借用端**新建会话或设置下一轮时，可选择出借方的模型和该模型支持的思考强度，也可以沿用「模型默认」。模型目录在出借端插件启动后用临时隔离会话采集，采集结束后清理。采集失败时仍可按默认设置借用。
- **终态错误与重试提示**：出借端（Core 隔离入口，`friend-runtime.mjs` 的 `openRun`）按本机入口同样的规则处理 agy 的 ACP 输出（`agent/turns.mjs`，复用 `failure.mjs`、`retry.mjs`、`background.mjs`）。单行 `⚠ NOT_FOUND (code 404): …` 之类的终态报错块（及个人额度用尽提示）在有进行中的 `session/prompt` 时暂存，回执 `end_turn` 到时改回 -32603 错误（5xx 和上述 1.11.4 所列的特定 404 带 `service_unavailable`，额度用尽带 `quota_exhausted`），不当作助手正文；暂存期间来了实质进展则原样放行，回执不是 `end_turn` 也放行，回执本身是错误则丢弃。单行 `⚠ API error (attempt N): …` 重试提示不转发。ACP 上没说话（无回复文字、无成功工具）就 `end_turn` 的一轮，若会话私有 `HOME` 下 `.gemini/antigravity-cli/brain/<会话>/.system_generated/logs/transcript.jsonl` 的最后一步是上游错误，同样改回错误；只读文件、不起轮询、读不到就照常 `end_turn`。这些提示只写 stderr，不碰 JSON-RPC 的 stdout。判据细则见「已知限制」的「隐藏的失败」。
- **提供方工具的发现**：`initialize` 时按 `_meta.coda.providerMcpNames` 点名的提供方向项目机问一次工具列表（见下「项目机就绪」）。发现时带上服务在 `initialize` 应答里下发的 `mcp-session-id`（头名不分大小写），`text/event-stream` 应答按 `data:` 行取对应 `id` 的那条；`initialize` 的结果须带非空字符串 `protocolVersion`，每页列表须是带 `tools` 数组的对象、数组每项都须是名字合法的工具对象，否则按无效回包；`nextCursor` 缺省、`null` 或空串才算列完，其他非字符串按无效回包；列表超过 512 个工具或 8 页后仍有 `nextCursor` 按超出上限失败。瞬时失败在 10 秒内退避重发。环境变量 `CODA_MCP_RETRY_BUDGET_MS`（毫秒，正整数）设了时，这项发现（原 10 秒）以及封装会话的宿主 MCP 发现（原 9 秒）和首轮等待（原 5 秒）都改用这个预算。封装会话的中继不走 HTTP；它在打开阶段（宿主 MCP 退出、发现超时或失败）以带 `data: { code: 'service_unavailable', effects: 'none' }` 的 -32603 拒绝，可重开。
- 已有 Antigravity 授权沿用原授权号；Magpie 等走好友旧流的入口只会收到上面那条更新提示。

### 在 agent-layer 里出借（1.12.0 起）

Core 隔离运行时（清单的 `isolated.command`，`agent/isolated-entry.mjs`）不再用「净室 + MCP 工具」：出借机在 [agent-layer](https://github.com/coda-console/agent-layer) 的 HVF 引擎里运行原版 `agy acp`（`layer guest -hardware -live-stdio`）。好友插件旧的 `antigravity/friend-runtime@1` 流见上「只走 Layer」。

- **Layer 制品**：使用 agent-layer 发布的 darwin/arm64 制品，即 `make release` 产出的 `layer` 和 `manifest.json`（见 agent-layer README 的「发布制品」）。插件设置 `antigravity.layerPath` 填 `layer` 的绝对路径，`antigravity.layerSha256` 填清单中的 `artifact.sha256`。两项未设、文件缺失或摘要不符时不启动会话。
  - 出借机这样取得制品：在 Apple Silicon Mac 上检出 agent-layer，在仓库根目录运行 `make release`（需要 Go、Xcode 命令行工具和 Python 3；不设 `LAYER_SIGN_IDENTITY` 时为 ad hoc 签名，带 Hypervisor 授权，脚本自己跑过 `selfcheck`）。产物在 `dist/release/`：`antigravity.layerPath` 填 `dist/release/layer` 的绝对路径（可以先复制到固定位置，摘要不变），`antigravity.layerSha256` 填 `dist/release/manifest.json` 里的 `artifact.sha256`（与 `shasum -a 256 layer` 一致）。
  - 空闲存盘（1.19.0 起，见下「空闲存盘与恢复」）：现在的出借配置（HVF 加工作区挂载）要存盘，需要 agent-layer `5165134`（需求分支 `req/37634256-8d26-46a1-9133-cc0a7aeee311` 的 head，合入主干后以合入后的版本为准）。它在 HVF 上支持暂停、盘点、存盘和恢复，`-control` 可以和 `-provider`、`guest.exec` 同用，挂载的节点表随快照保存。更早的 Layer 照样能出借，只是每次都冷恢复。
  - 最低版本：agent-layer `12cfd0a`（需求分支 `req/9aa74111-58c4-49b9-b852-021b75751ea3` 的提交，合入主干后以合入后的版本为准）。下面的策略要用它放宽的 `anonMiB`、`pipeMiB`、长会话预算和补上的 sysctl；更早的 Layer 会在启动前拒绝这份策略（超出它的上限），会话起不来。
- **就绪**：按出借会话实际经过的 Layer 路径判断，不沿用旧净室路径的结论。
  - 模型目录探测先检查 Layer 制品，首选 `layer selfcheck --json`（`layer-selfcheck@1`）。只要它输出结构化报告，就以报告为准：退出 0 且 `engines.hvf.available` 为真才算可用，退出非零一律判为未就绪。未就绪原因按 `engines.hvf.reason` 区分：`not-built`、`hypervisor-unsupported`、`entitlement-missing`、`hypervisor-unavailable` 各有对应说明，其他情况报「Layer 自检未通过」。
  - 程序被系统以 SIGKILL（137）结束时，报「未签名或签名已损坏」。自检超过 15 秒报「Layer 自检超时」；其他方式结束或输出无法解析的，报「Layer 自检没有给出报告」。这些情况都判为未就绪，不再看启动探针。
  - 只有明确认出是旧 Layer 时才回退为一次启动探针：退出 1、stdout 为空，stderr 是不含 `selfcheck` 的 `layer: usage: …` 用法行。探针在 `guest -hardware` 下运行一次固定摘要的 `/usr/bin/true`。
  - 制品不可用时，发布 `installed: false` 和 `catalog: {state: 'error', reason}`。
  - 制品可用时，目录探测本身也在 Layer 中运行 agy，模型目录取自客体里的 agy。只有客体经取件桥取到令牌后，`credentials` 才是 `ready`。出借机有登录、但令牌没能经 Layer 路径送达时为 `error`，原因为「Layer 路径未取到登录令牌」。
  - 此后账号资源变化时只复查本机登录，且仅限 Layer 制品未更换；换了制品就重新探测。
- **项目机就绪**（1.15.0 起）：Layer 出借要求项目机的 backend 提供工作区的提供方工具（见下「工作区挂载」「命令」）。`initialize` 时、启动 Layer 之前，适配器先看 `_meta.coda.providerMcpNames`，再经同一条回调对点名的服务做 MCP 握手和 `tools/list`（与发现主控 MCP 同一套分页与重试）。backend 的 `tools/list` 按这次授权过滤：safe 档只列读取类（`files__stat`、`readdir`、`read`）和跟进已起进程的（`write`、`output`、`close`、`wait`、`signal`），按操作收紧的授权也会藏掉一部分。所以只这样判断，不要求 backend 加任何字段：
  - 必须满足：点名了提供方，且列表里有 `files__stat`、`files__readdir`、`files__read`；列出了 `files__wait` 的，它的 `inputSchema.properties` 里必须有 `timeout`（backend `972f0b1` 起）。不满足就以 -32603 拒绝 `initialize`，`data: {code: 'invalid_state', effects: 'none'}`，消息为「项目机的 Coda 需要更新：……，不能借用在 Layer 里运行的 Antigravity」，中间写明缺的是提供方还是哪些工具（如 `files__wait.timeout`）。这是确定的拒绝，不是临时故障，不会重试；Layer 不启动。
  - 列表里没有 `files__spawn`：按「这次授权不允许跑命令」处理，会话照常启动。之后 Layer 发来的 `spawn`，适配器直接回 EACCES，并在出借机日志记「Antigravity Layer 的进程启动没有转给项目机：这次授权不允许跑命令」，不去调项目机；agy 的命令得到 `permission denied`，会话继续。这个判断在会话开始时定下，会话中途改授权不会重新判断。提供方工具和进程工具是同一次交付合入 backend 的，没有哪个已发布的 backend 有提供方却没有进程工具，所以这样不会把真正的旧版本放进来。
  - 其他工具（文件修改、`upload` 等）缺了不在这里判断：照常转给项目机，由它按档位回 EROFS 之类的错误。
  - 列表本身取不到（网络、回调失败，退避重试 10 秒后仍失败）：以 `service_unavailable` 拒绝，可重开。
  - 模型目录探测不经项目机，不做这项检查。
- **策略**：模板 `agent/layer-policy.json` 随插件版本管理，每个会话实例化一份，写进会话私有目录 `layer/<时间>/policy.json`。实例化时填入 agy 的真实路径和 SHA-256，argv 为 `acp --disable-telemetry --dangerously-skip-permissions`，不带 `--agent` 预设。agy 的 HOME 用会话的私有目录 `home/`，以 `guest.hostDir` 直通并跨次保留，供恢复会话使用。另开回环（`guest.loopback`）等；内存和长会话预算见下「会话预算」。挂了工作区时用 `guest.exec` 规则（见下「命令」），没挂时仍用 `refuseFork`（两者不能同用）：钥匙串探测的 fork 都得到 EAGAIN，agy 改用文件存储。审计目录 `layer/<时间>/state` 每次新建，保留最近 8 份。
- **网络**（1.14.0 起）：策略写 `guest.tcpDefault: "direct"`，agy 连的目标都由出借机直接拨号，不再逐个列出 Google 端点（登录态要的 `daily-cloudcode-pa`、`aicode`、`oauth2`、`www` 等 `googleapis.com:443` 照常直连），也不经出借机的 HTTP 代理。`guest.tcp` 只在有重定向时出现：测试用 `-tcp-direct` 把假模型或假 Google 的名字接到本机端口，其余目标仍直连；没有重定向时整项省略（Layer 不接受空列表）。需要 agent-layer `e484530` 及之后的 Layer。
- **登录令牌**：不再写进 HOME。策略在 agy 的令牌路径声明虚拟凭据文件（`guest.credentials`），由适配器的 `credential-file@1` 取件桥（`agent/credential-bridge.mjs`，0700 Unix 套接字，X25519 + AES-256-GCM 信封）在客体首次读取时现读钥匙串或令牌文件供给，明文不落盘。HOME 里以前留下的令牌文件和 MCP 配置在启动前删除。令牌路径是 `home/.gemini/antigravity-cli/antigravity-oauth-token`，虚拟凭据文件叠在直通的 HOME 上，需要 agent-layer `158fa65` 及之后的 Layer。已用假令牌和本机 HTTPS Sink 实测：令牌经桥只取件一次；会话目录、审计和策略里都没有明文；agy 带着令牌请求了 `www.googleapis.com/oauth2/v2/userinfo` 和 `daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist`。
- **生命周期**：`initialize`、`session/new`、`session/prompt`、`session/cancel`、`session/set_config_option` 照转，`session/load` 转成 `session/resume`。会话的 cwd 在挂了工作区时是挂载根 `/workspace/view/ws`，没挂时是客体里的 `/workspace/view/tmp`。能存盘的会话在连接静止时就已经存好、Layer 已经退出（见下「空闲存盘与恢复」）。收尾时，剩下的 Layer 照原来的做法处理：先关 agy 的标准输入让它自行退出，5 秒后仍未退出才发 SIGTERM。一收到 Layer 的退出状态，就立即以 -32603 回答所有在途请求：125 为「Layer 会话失败」，75 为「Layer 会话已挂起」；退出码为 0 但仍有请求未应答时为「Antigravity 已退出，没有应答这个请求」；被信号结束或 agy 自身的退出码另有各自的说明。`data.layer` 带退出码与信号。关闭取件桥和对本次审计运行 `layer verify` 都放在其后的后台收尾，不挡应答，结果只写进插件 stderr 日志。Layer 的诊断末行也只写进出借机的日志，不发给借用方；就绪原因同样不带 Layer 原话。
- **工作区挂载**：`initialize` 的 `_meta.coda.providerMcpNames` 点名项目机的文件服务（backend 的 `coda.workspace-files`），借用会话的工作区（项目机的 checkout）挂成客体里的 `/workspace/view/ws`（`guest.mount`，提供方名 `workspace`），挂载根以外的项目路径在客体里都不存在。没点名的出借会话在开始时就被拒绝（见上「项目机就绪」）；只有不经项目机的模型目录探测不挂。私有 HOME 照旧是出借机本地的 `guest.hostDir`。挂了工作区时（1.17.0 起），适配器在回给 Core 的 `initialize` 应答里合并声明 `agentCapabilities._meta.coda.workspaceAccess = { mode: "provider-mount", root: "/workspace/view/ws" }`，`root` 就是 agy 的 cwd。项目机（backend `3cb4599` 起）据此给 agy 挂载版工作区指令：工作目录就是挂载，用原生工具读写，回复里引用项目机上的绝对路径；没有这个声明时项目机给的是「通过 workspace MCP」的指令，对 Layer 里的 agy 不对。没挂工作区（模型目录探测）时不声明；封装入口也不声明。需要 agent-layer `d867315` 及之后的 Layer。
  - 适配器自己当提供方（`agent/files-provider.mjs`）：启动 Layer 前在 `/tmp/agy-*`（0700）里监听 Unix 套接字，经 `-provider workspace=<套接字>` 交给 Layer，只收一条连接。按 agent-layer `research/provider/README.md` 协议 1 应答：`hello` 当场答协议 1；`stat`、`readdir`、`read`、`create`、`commit`、`truncate`、`mkdir`、`unlink`、`rmdir`、`rename` 每个一对一转成项目机的 `files__<op>` 工具调用，参数原样，经现有的隔离运行时回调（`CODA_ISOLATED_MCP` → Core runtime-out → 项目机）送出；结果字段、`attr` 里的版本、`error`、`message`、`generation` 原样交回 Layer，`read` 的 base64 `data` 解成帧数据。适配器不解释 errno、不判断版本、不自造撤权事件；只有回调本身失败（503 以外的非 200、JSON-RPC 错误）时答 `EIO`，Layer 发来不认识的操作答 `ENOTSUP`，这两种和 `hello` 用最近一次见到的 `generation`。
  - 分块：Layer 的一次 `read` 至多 1 MiB，项目机一次也至多 1 MiB，一对一转发。回调请求至多 1 MiB JSON，所以 `commit` 收齐 Layer 的续帧后，超过 512 KiB 的部分先按 512 KiB 一段用 `files__upload` 依次暂存，最后一段随 `files__commit`（带 `upload`）提交。
  - 并发与阻塞：每类回调各有自己的额度，合计 16 个，正是 Core 隔离运行时一次收的回调数；同类的多出来就在适配器里排队。读输出（`output`）6 个、等结束（`wait`）2 个，合计 8 个，正是项目机同时收的长轮询数；写标准输入（含 EOF）2 个；`close`、`signal` 2 个；起进程（`spawn`）和文件操作 4 个。这样，推进在途进程的操作（读输出、写输入、关流、发信号）永远不会被等结束的 `wait`、等审批的 `spawn` 或文件提交占掉额度，两头的上限也都不会因适配器自己的调用而拒绝。`wait` 不固定占位：每次都带 `timeout: 1000`（毫秒）发出，进程一秒内没结束，项目机就回 `EAGAIN`（带 generation，不取走结束状态），适配器让出位子、排到同类队尾再问。已经结束的进程轮到就立即返回，所以无论有多少长驻进程（开发服务之类）在跑，其他进程的结束状态都能拿到，也不必为轮转去取消在途的 `wait`（那样可能丢掉退出码）。重试时都先让出位子再退避。输出流共用 6 个额度：同时有 6 条以上没有数据的流在等时，其余流要等其中之一有数据或结束（agy 的命令每条只有一条输出流）。等审批之类的长阻塞照常挂着，适配器不设超时：环回回调用 `node:http` 发（`agent/callback.mjs`），不用 fetch，因为 fetch 会在 300 秒内没收到响应头时截断请求；只有显式取消会结束它。重试：出借端入口满、回 HTTP 503 时，请求还没派发，什么操作都按 50 毫秒起、每次加倍、最长 2 秒退避后原样重发，直到执行或被取消。项目机因名额满回 `EAGAIN` 时，`output`、`wait` 等操作同样重试；`spawn` 不重试，因为它的 `EAGAIN` 是审批通过之后才因进程数满而拒绝的，再发一次就要人再批一次，所以原样交给 Layer，客体的 fork 或 spawn 得到 EAGAIN。
  - 取消与收尾：Layer 的 `cancel` 中止对应回调的 HTTP 请求，Core 据此向项目机发 `mcpCancel`，被取消的请求答 `ECANCELED`（协议允许答或不答，Layer 忽略）。ACP `session/cancel` 转给 agy 之前，先结束这一轮的文件操作和还没起来的进程（`spawn`，含等审批的）：排队的直接答 `ECANCELED`，在途的中止回调、把取消传到项目机后也答 `ECANCELED`，还在收续帧的提交丢掉已收的数据，收齐后答 `ECANCELED`。这些操作此后都不会再派发到项目机，之后的新操作照常转发。已经起来的进程，它的 `write`、`output`、`close`、`wait`、`signal` 不因取消中断：项目机在这一轮取消时结束这一轮起的进程（backend 的 `bridge.end({turn})`），结束状态照实经 `wait` 交回。Layer 退出或连接断开时，对已起来、还没 `wait` 到结束的进程各发一次带 `group` 的 `signal SIGKILL`，再中止在途回调；会话结束时关掉监听和连接，同样收尾。项目机的撤权、换档和连接换代由它的 `generation` 和 `ESTALE`／`EACCES`／`EROFS` 体现，原样到 Layer；换代时旧代的进程由项目机结束。
  - cwd 在挂载根（1.14.0 起）：agy 每轮开头在 cwd 下并发探测 `GEMINI.md`、`AGENTS.md`、`.agents/` 等，这些都经提供方问项目机，所以会读到项目里的 `AGENTS.md`、`GEMINI.md`。阻塞在提供方上的客体线程不再计入 Layer 的活动线程上限，需要 agent-layer `e484530` 及之后的 Layer。agy 自己的文件工具（`read_file`、`edit_file`）只收绝对路径 `/workspace/view/ws/…`；相对路径用在它的命令里，命令的工作目录就是项目根。
  - 已实测（`test/plugins/antigravity/layer-files.test.mjs`，真实 Layer `d867315`，1.14.0 起用 `5761e81`、1.15.0 起用 `12cfd0a` 重跑 + 原版 agy + 离线假模型）：agy 用 `read_file` 读工作区文件，用 `edit_file` 改文件并提交到项目机；提交途中另有写入时审计记 `mount-commit conflict`，agy 在 `close` 上拿到 EBUSY；safe 档 `open` 拿到 EROFS；撤权后读写都是 ESTALE。agy 1.5 没有原生的列目录工具，列目录另用 Layer 里的 `/bin/ls` 经同一挂载分页验证。另对 backend `9594e20` 的真实回调实现（`isolatedCallback` + `openRemoteMcp`）跑通读、改、提交。
- **命令**（1.14.0 起，挂了工作区时）：agy 的命令工具用 `zsh -c` 在终端上跑命令。策略的 `guest.exec` 规则决定客体每次 exec 去哪里（语法见 agent-layer README「远程执行（`guest.exec`）」：按顺序取第一条命中的，`path` 精确匹配，`prefix` 按前缀，都不中用 `default`）。交给项目机的，由适配器按提供方协议 1 的进程操作转成项目机的命令工具，项目机的命令管理器和审批照常管它们。需要 agent-layer `645cd2d` 及之后的 Layer。规则和理由都写在模板里（每条的 `why` 在实例化时去掉）：

  | 程序 | 动作 | 理由 |
  | --- | --- | --- |
  | `/usr/bin/security` | 拒绝，`EAGAIN` | agy 的钥匙串探测。出借机的钥匙串不给客体，也不交给项目机；EAGAIN 让 agy 改用文件令牌（即虚拟凭据），与原 `refuseFork` 结果相同 |
  | `/workspace/view/ws/` 下 | 项目机 | 工作区里的程序属于项目 |
  | `/workspace/view/` 下其余 | 客体映像 | agy 本体、私有 HOME、临时区里的程序只在客体里跑，不交给项目机。只有 `guest.programs` 声明过的能跑；agy 1.5.20 用不到，所以一个也没声明 |
  | `/bin/zsh`、`/bin/bash`、`/bin/sh` | 项目机 | agy 用 zsh 跑命令；写成精确规则，客体按 `PATH` 能找到它们 |
  | 其余（git、构建工具等） | 项目机 | 项目命令，按项目机的 `PATH`、审批和档位执行 |

  - 环境：只把 agy 给命令设的 `TERM`、`LANG`、`PAGER`、`GIT_PAGER` 传过去（`exec.env.inherit`），叠在项目机为项目准备的环境上；客体的 `HOME`、`TMPDIR` 等不传。客体另加 `PATH=/bin:/usr/bin`，只为让 agy 找到 zsh，不传给项目机。
  - 操作映射（一对一，经同一条 `CODA_ISOLATED_MCP` 回调）：`spawn` → `files__spawn`（`cwd` 相对挂载根，项目根为空串；程序路径在挂载内时同样换算成相对 checkout 根的路径，例如 `/workspace/view/ws/bin/tool` 送 `bin/tool`，挂载根取自 Layer `hello` 里的 `root`；挂载外的绝对路径照原样。backend `0b87863` 起按 `cwd` 同一套根锚定规则解析）；`write` → `files__write`（Layer 一帧至多 1 MiB，超过 512 KiB 时按 512 KiB 依次写，全部收下才答；`eof` 原样）；`output` → `files__output`（base64 `data` 解成帧数据，`eof` 原样）；`close` → `files__close`；`wait` → `files__wait`（带 `timeout: 1000`，`exit` 或 `signal` 原样；需要 backend `972f0b1` 起支持 `timeout`，开始时核对）；`signal` → `files__signal`。errno、`generation`、退出状态原样交回 Layer。
  - 终端：项目机目前不提供真终端（`pty` 回 ENOTSUP，而且是审批之后才判），agy 的命令却都要终端，失败后也不退回管道。所以带 `pty` 的 spawn 在项目机上按管道执行：适配器把它改成 `stdin`、`stdout` 管道加 `stderr: "stdout"`，窗口大小不传。客体这边不变：agy 照样拿到终端设备，Layer 把这一条输出流原样写回去，命令输出原样回到 agy。项目机那边的命令看到的不是终端：`isatty` 为假，颜色和分页一般自动关掉，没有行规程，交互式程序（要终端的编辑器、分页器、密码提示等）不可用。项目机提供真 PTY 是后续项。
  - 已实测（`test/plugins/antigravity/layer-commands.test.mjs`，真实 Layer `5761e81`，1.15.0 起用 `12cfd0a` 重跑 + 原版 agy 1.5.20 + 离线假模型，项目机为按 backend `4fbd277` 契约实现的假项目机）：`ls`、`echo`、写文件再 `cat` 的输出和退出码回到 agy；失败命令的非零退出码回到 agy；manual 档等审批时进程不起，批准后照跑，拒绝时 agy 得到 `permission denied`，等审批时取消这一轮则 `spawn` 被撤回（审计 `remote-spawn cancelled`），进程从未起来；safe 档拒绝启动；约 1.3 MB 的输出分多次 `output` 完整到达；每类进程调用各先被入口 503 拒一次、`output`／`wait` 再被 `EAGAIN` 拒一次，输出不丢不重、退出码不变；钥匙串探测审计为 `exec-refuse /usr/bin/security e35`，agy 照常继续。另用 C 探针（`posix_spawn` 两端管道）验证 2.5 MiB 的标准输入和输出经真实 Layer 按序完整往返，期间进程调用间歇被 `EAGAIN`／503 拒绝；客体直接 `posix_spawn` 工作区里的脚本 `/workspace/view/ws/tool`，项目机（checkout 在别的目录）收到 `tool`，在 checkout 根下跑通（这个 Layer 每次 `write` 只送客体管道里的 64 KiB，512 KiB 分段由 `files-provider.test.mjs` 按协议帧验证）。对 backend `972f0b1` 的真实回调实现（`isolatedCallback` + `openRemoteMcp` + 命令管理器，`CODA_TEST_CODA_BACKEND` 指向它）的对照组（1.15.0 起不再跳过，用 Layer `12cfd0a` 跑）：开始时的提供方核对经它的 `tools/list` 通过；safe 档下它不列 `files__spawn`，会话照常启动，`read_file` 读到工作区文件，agy 的命令在出借端就拿到 EACCES（审计 `remote-spawn e13`，backend 没收到 `files__spawn`），之后照常读文件；客体直接起 `/workspace/view/ws/tool`，在 checkout 根下跑通；命令在真实 checkout 里跑，退出码回到 agy；命令等一个放行文件，测试看到它的 `files__wait` 两次在 1 秒超时上回 `EAGAIN` 之后（在第二次应答发出前）才放行，放行后至多 10 次 `wait`（每次 1 秒超时）之内拿到退出码 0，之前的都是 `EAGAIN`（命令 30 秒没等到放行就自己结束并报出来；1.16.0 起按这个有界次数判，连跑 20 次通过）；命令里用相对路径读改 `notes.txt`，`read_file` 读到改后的内容，再 `git commit`；取消正在跑命令的一轮，结果是 `cancelled`，backend 结束这一轮的进程，同一会话的下一轮照常完成。适配器层（`files-provider.test.mjs`）另验证：两个长驻进程的 `wait` 在途时，第三个进程退出后一秒内拿到退出码（等两个 `wait` 都到项目机用显式条件加 5 秒兜底，整条 30 秒超时，连跑 20 次不挂）；十个进程各写 3 MB（项目机每条流只缓存 1 MiB）且先发了 `wait`，同时还有六个等审批的 `spawn`，另一个进程要读 2 MiB 输入后再写回，全部完成；审批通过后项目机回 `EAGAIN` 的 spawn 原样交回，只批一次。
  - 已实测（1.16.0 起，同上的真实 Layer `12cfd0a` + 原版 agy + 离线假模型 + 假项目机）：manual 档项目机把 `spawn` 压着审批 12 秒（超过旧好友流 MCP 回调的 10 秒硬上限）再批准，命令照跑，输出和退出码回到 agy，中途没有任何调用被放弃；命令先 15 秒没有输出再输出并以 4 退出，`output` 一直等着、`wait` 按 1 秒超时反复回 `EAGAIN`，agy 等满 10 秒（`WaitMsBeforeAsync` 的上限）把它转后台，命令结束时 agy 向模型报出输出和退出码 4；撤权时项目机结束这次授权的进程，正在跑的命令被收尾，agy 收到它结束，之后的命令在 Layer 查工作目录时就拿到 ESTALE（`no such directory`，项目机没收到 `spawn`；文件读写的 ESTALE 见上「工作区挂载」，项目机直接收到的 `spawn` 回 ESTALE 由 `files-provider.test.mjs` 验证），会话照常以 0 结束，不是 125；换代（档位、策略变了，代数加一）后，基于旧代版本的 `edit_file` 提交回 ESTALE、文件不变，旧代的进程被结束；在途操作收尾后，在新代用旧代的进程句柄再问回 ESRCH（项目机已遗忘它），用旧代的文件版本再读回 ESTALE，之后新代下的改文件和命令都照常。假项目机按 backend `972f0b1` 的 `expire` 处理旧代进程：关它的输入输出、结束进程，旧代进程的输出读到 EOF，结束照实报一次后遗忘；撤权用例等到 `started` 确实经回调交出后才撤权（不靠固定等待，连跑 20 次通过）。
- **MCP**：Layer 模式不向客体注入任何 MCP，`initialize` 里点名的 `friendMcpNames` 不再发现，开会话的应答里 `friendMcpNames` 为空。`CODA_ISOLATED_MCP` 只承载工作区挂载的文件和进程回调。1.16.0 起旧的「净室 + MCP」注入代码已删除。1.11.5～1.11.6 的「净室实验」（`antigravity.cleanroom` 等设置、`agy-cleanroom` 入口、插件本机 MCP 端点与它的发布门禁）也一并去掉，这几项设置不再生效。
- **会话预算**（1.15.0 起）：预算都按单个 Layer 进程（一次出借会话）累计。模板显式写出下面的取值，每项的理由写在模板的 `limits` 里（实例化时不进策略）。参考用量是本插件用 Layer `12cfd0a` 实测的：原版 agy、离线假模型，每轮一条约 3 MB 输出的命令（`seq 1 450000`），7 轮共约 18 万次调用、8.4 万次退出、1.2 万 eventWork、管道 18 MB、在用页峰值约 283 MB；agy 空闲时也按墙钟消耗，每秒约 67 次调用、33 次退出、411 eventWork。

  | 项 | 取值 | Layer 上限 | 理由 |
  | --- | --- | --- | --- |
  | `guest.anonMiB` | 512 | HVF 512 | HVF 允许的最大值。agent-layer 实测 16 轮同样的命令峰值约 405 MiB；原来的 256 在第二轮就用尽 |
  | `guest.pipeMiB` | 16384 | 65536 | 约 5,000 轮每轮 3 MB；默认 8 MiB 第三轮就用尽 |
  | `guest.hardware.calls` | 200,000,000 | 2^31 | 约 8,000 轮，或空闲约 34 天 |
  | `guest.hardware.exits` | 400,000,000 | 2^32 | 约 3 万轮，或空闲约 140 天 |
  | `guest.eventWork` | 1,073,741,824（2^30） | 2^30 | 空闲每秒约 411，7 天约 2.5 亿，留约 4 倍 |
  | `guest.stdioMiB` | 1024 | 1024 | ACP 每个方向；上面那种命令每轮约 23 KB |
  | `-timeout` | 168h | 不设上限 | 出借运行时可以开着跨过一个工作周，空闲也不结束；会话由运行时关闭结束 |

  `guest.steps` 只计软件引擎，出借只跑 HVF，不设。哪一项用尽时 Layer 仍以 125 结束会话（借用方收到「Layer 会话失败」），出借机日志里的 Layer 诊断末行写明是哪一项、用了多少、上限多少。
- **系统层缺口**（Layer `12cfd0a` 起不再结束会话）：读策略没声明的路径，agy 拿到 ENOENT（审计 `undeclared`），会话继续；明确拒绝的为 EACCES，经过普通文件的为 ENOTDIR。取消一个正在跑命令的轮次时，agy 查进程树用的 `kern.proc.pid`、`kern.proc.all` 由 Layer 按 Darwin 语义回答，这一轮回 `cancelled`，同一个 Layer 进程接着完成下一轮，项目机那边这一轮的进程被收尾。已实测（`layer-commands.test.mjs`）：取消后下一轮照常完成；每轮约 3 MB 输出连跑 6 轮再跑一轮小命令，会话不中断，审计 `exit-0`；`read_file` 读 `/opt/…` 拿到 `file does not exist`，下一轮照常读工作区文件。把策略退回原来的取值（`anonMiB` 256、默认管道、旧的调用与事件预算）时，同一条多轮用例在第二轮以 125（`guest page allocation limit`）结束；只去掉 `pipeMiB` 时在第三轮以 125（`guest pipe transfer limit`）结束。
- **仍有的限制**：`stdioMiB` 已是 Layer 的上限，ACP 往返每个方向累计 1 GiB 后会话以 125 结束；在用匿名页以 HVF 的 512 MiB 为顶，agy 自身的内存随会话变长持续增长时仍可能用尽。两种情况都可以用 `session/load` 在新的 Layer 进程里接着这个会话。

### 空闲存盘与恢复（1.18.0 起，正式出借配置 1.19.0 起）

项目机在会话静止约 5 秒后放掉借用连接，出借端随即结束这次的 Layer。原来的做法是关 agy 的标准输入让它退出，下一轮在新的 Layer 里由 `session/load`（转成 `session/resume`）冷恢复，agy 每次都往自己的上下文插一条 server restart 系统消息（「All your subagents and background tasks have been stopped due to server restart…」），这条消息会进到模型请求里。现在改为请 Layer 把整个客体存盘（agent-layer README「暂停、盘点与恢复」「存盘与跨进程恢复」），下一轮用 `-restore` 从快照接着跑：agy 还是原来那个进程状态，没有冷启动，也就没有这条消息。插件设置 `antigravity.idleSnapshot`（默认开）关掉后完全是原来的做法：不建控制套接字，不生成密钥、代次记录和快照，留下的 `snapshots/` 在下一次启动时删掉（删不掉只记日志，会话照常）。代码在 `agent/snapshot.mjs`。

- **哪些会话能存**（1.19.0 起）：能不能存，由 Layer 自己说了算。适配器不按版本号或引擎名判断：`layer selfcheck --json`（`layer-selfcheck@1`）没有存盘能力这一项，所以靠 Layer 对启动参数和控制请求的回答。
  - 设置开着时，每次启动 Layer 都带上 `-control`、`-snapshot-key`、`-generation`，正式出借配置（HVF 加工作区挂载）也一样。
  - 支持存盘的 Layer（见上「Layer 制品」）照常启动。连接静止后，适配器请求 `pause`、`inventory`、`dump`，能不能存由这几个应答决定（见下「存盘失败的分支」）。
  - 更早的 Layer 在会话开始前就拒绝这些参数，比如 agent-layer main 不接受 `-control` 与 `-provider` 同用，也不接受快照参数与 `-hardware` 同用。这时它会退出，而且不留会话的状态目录。适配器据此认出这种情况：日志记「空闲存盘不可用，本次冷启动不带存盘参数：<Layer 的原话>」，删掉 `snapshots/`，然后在同一个会话目录里不带这些参数重新启动。这次的 Layer 照旧自成进程组，连接离开时照原来的做法结束，日志记「空闲存盘未进行，按冷恢复结束 Layer：Layer 不接受存盘参数：…」，下一轮冷恢复。
  - 判断「会话已开始」的依据是 Layer 建好了 `-state` 目录：启动后每 20 毫秒看一次，直到目录出现或进程退出。
  - 模型目录探测的会话（`run.probe`）不存盘，也不记日志。
  - 经旧版直连入口打开的好友会话不存盘（1.19.1 起）。这类连接（`caller.friend`，没有 `delegatedFriend`）由好友插件按好友机器找授权，不建参与者绑定。撤权只按绑定找会话（`forget-isolated`），找不到它的会话目录；旧版 `forget` 也只删 `friend-sessions/<授权>`。它存下的快照（里面有出借机登录令牌的内存副本）就会在撤权后留在盘上，之后同一台好友机器拿到另一份授权、同一参与者再连进来时，还可能被领取。
    - 做法：隔离运行时准入这类连接（`execution-grant`，`authorizationId` 为空）时，在 Core 将用的会话目录里放一个标记文件 `unbound-grant`。适配器启动 Layer 时见到标记就不带存盘参数，删掉目录里已有的 `snapshots/`，每轮照旧冷恢复。日志记「空闲存盘不可用，本次冷启动不带存盘参数：会话经旧版直连入口打开，没有参与者绑定，撤权找不到它的会话目录」。
    - 标记只随会话目录一起删除：同一目录之后经委托入口打开，也不存盘。这样偏保守，直连只是旧版的过渡入口。
    - 没有改成「让撤权也找到这类目录」：目录按好友身份和参与者划分，不含授权号，撤权时要么找不到，要么会连同这位好友其他仍有效授权的会话一起删掉。
- **关闭时序（查实）**：
  - 借出的连接由出借端 Core 的 session host 以隔离模式托管（backend `isolated-runtimes.mjs` 的 `openHosted`，可续接的连接都走这里）。
  - 项目机在会话静止满 5 秒后放掉连接（backend `service.mjs` 的 `restDeadline`，默认 5000 毫秒，从会话最后一次变化算起），出借端随即 `close` 托管。
  - session host（backend `session-host.mjs`）收到 `close` 就给适配器的进程组发 SIGTERM，`--term-grace` 毫秒后发 SIGKILL。这个值默认是 `TERM_GRACE` = 800（`domain/agent-protocol.mjs`）。生产里构造 `IsolatedRuntimes` 时不传 `hostOptions`，只有测试才改 `termGrace`。插件也没法声明更长的宽限：清单的 `isolated` 只有 `command`，`agents.mjs` 的 `isolatedLaunch` 也只取这一项。
  - `isolated-runtimes.mjs` 的 `CLOSE_WAIT`（10 秒）是托管之外的那条路，以及之后清理残余进程用的，不是适配器能用的宽限。
  - 实测（backend main `9a799ea` 的 `session-host.mjs --isolated`，替身适配器收到 SIGTERM 后不退出）：`close` 之后 0 毫秒收到 SIGTERM，804 毫秒被 SIGKILL。与适配器同一进程组的子进程一起被收掉；自成一组的（1.18.0 起初的 Layer 就是 `detached`）还活着。
  - 也就是说，关闭时再存盘（agy 约 1 秒）在托管下做不完；而被暂停的 Layer 如果自成一组，适配器被杀后就会一直留着，占着内存。
- **在关闭之前存盘**（与 Core 的 5 秒空闲回收配合）：
  - 连接上双向都没有消息、也没有 agy 未应答的请求，静止满 `PARK_MS`（1 秒，1.19.0 起；1.18.0 为 1.5 秒）后，适配器主动存盘：`pause`（`timeoutMs` 1000），`inventory`，盘点 `saveable` 为真时 `dump` 到 `snapshots/<随机 UUID>.snap`。Layer 以 75（已挂起）退出，内存随之释放。
  - **模型长连接（1.19.2 起）**：只有上面的空闲条件成立时，适配器才在 `inventory` 和 `dump` 中分别声明 `"waive":["tcp-recent"]`（agent-layer `75e1ec8` 起）。模型已答完但仍保持连接时，agy 最近 10 秒内读过对端数据这一项不再阻挡存盘。未读、待发、等回复等其他阻挡项照常检查。盘点的豁免不延续到存盘，日志「已空闲存盘」里的 `tcp-recent waived N 条连接` 按 `dump` 应答的 `waived` 数组计数，空数组记 0。恢复后 Layer 把原有直拨连接呈现为重置，agy 自己重连。
  - **旧 Layer**：实测 `229648f` 忽略 `waive`，`inventory` 和 `dump` 成功应答都没有 `waived`。适配器记录不支持豁免的原因，沿用该次结果，后续步骤不带 `waive`。若 Layer 明确因 `waive` 报错，则在同一控制连接和预算内去掉参数重试该步。盘点仍受阻时照常 `resume`，当前会话继续运行，连接回收后下一轮冷恢复。
  - 从连上控制套接字到最后一个应答（包括失败后补发的 `resume`），共用一个预算 `CONTROL_MS` = 3.5 秒（1.19.0 起；1.18.0 为 3 秒）。所以存盘最晚在最后一条消息之后 4.5 秒结束，早于项目机的 5 秒；而项目机的 5 秒是从它收到最后一次变化时才开始算的，比出借端看到的还要晚一点。日志里写出每一步的用时（connect、pause、inventory、dump、resume），成功和失败都写。
  - 这 4.5 秒为什么这样分（1.19.0 起，实测于正式出借配置，agy 1.5.20，快照约 120–160 MB）：
    - 一次存盘的时间几乎全在 `dump`。pause 和 inventory 各只要几毫秒，最多见过一次 pause 253 毫秒。
    - dump 的用时取决于磁盘：
      - 机器较闲（load 约 7）：80 次，中位数 1.29 秒，最大 1.74 秒；
      - 只加 CPU 满载（load 35–47）：24 次，最大 2.57 秒；
      - 同时有持续写盘：3 秒上限下 18 次里有 3 次撞上上限；把上限临时放开后，29 次中位数 1.70 秒、p90 2.21 秒，有 4 次超过 3 秒，最长约 4 秒。
    - 实际出借机上有编译、备份、索引在写盘时，3 秒预算会让一部分存盘退回冷恢复。
    - 测试在并行时的失败也是同一原因：机器上别的会话在跑 Swift 编译（写盘），那时没有别的 Layer 在跑，所以不是测试互相抢 HVF。
    - 静默判断：答完一轮后 agy 的尾随消息只出现在第一轮，最晚 +800 毫秒。所以 1 秒没有消息就算静止，比 1.5 秒提前 0.5 秒开始，这 0.5 秒给了 dump；总长仍是 4.5 秒，余量不变。
    - 放到 3.5 秒后，上面写盘压力下的 dump 大部分都能存上；最长约 4 秒的那种仍会超出，照设计退回冷恢复。
  - agy 静止时一请求就能暂停；一次 dump 在较闲的机器上约 1.3 秒（约 150 MB）。存好之后 Layer 已经不在了，`close` 几十毫秒就结束。
  - 关闭时只做收尾：已经存好的，Layer 早已退出；存盘还在进行的，等它在预算内结束；然后照原来的做法关 stdin、宽限期后 SIGTERM。
  - 同一连接在存盘之后又来了请求（项目机还没放掉连接，用户就又说话了），适配器在进程内唤醒：用 `-restore` 在原会话上起新的 Layer，请求照常转给恢复后的 agy，不重发 `initialize`、`session/resume`。恢复不成（见下）就冷启动，由适配器用自己的请求号先发 `initialize`，再按原来打开会话时的参数发 `session/resume`。这两条请求的应答不往外转，然后才转这个请求。冷启动的 agy 照旧会插 server restart 通知。
  - 冷启动的 agy 回到默认配置，适配器重设客户端选过的配置（1.19.1 起）：
    - 记什么：客户端在这条连接上设过、agy 也应答成功的每项配置（`session/set_config_option`）。每项只记最后一次的值，按最后设定的先后排。
    - 怎么比：内部的 `session/resume` 之后，逐项与 agy 当前的值比对。先用 resume 应答里的 `configOptions`，每重设一项就换成那次应答里的；模型重设后思考等级可能随之变化，所以思考等级按最新应答再比。
    - 不一致就由适配器用自己的请求号重设，应答不外传。全部一致之后才转这个请求。
    - 重设被拒时按唤醒失败处理：这个请求报「Antigravity 未能重新打开会话：<原因>」，不带着错的配置发出去，下一请求重新唤醒。
    - 跨连接的冷恢复由项目机 backend（`adapters/acp.mjs`）核对并恢复配置，不经这里。
  - 按代次衔接：同一连接上，旧一代 Layer 的输出读到 EOF、进程也已回收，才启动下一代；输出按代次读，读完旧一代再接着读新一代，项目机那边看到的是同一条连接。旧 Layer 的 stdout 可能晚于唤醒才结束（存盘后进程退出了，输出却还开着），这时唤醒就等它结束。收尾时等的是当前这一代。
  - 唤醒完成（恢复成功，或者冷启动后重开成功）之后，才转发这个请求。冷启动后适配器自己的 `initialize`、`session/resume` 遇到两种情况会被明确拒绝：那一代 Layer 的输出结束了（它在应答之前退出），或者连接取消了；不会一直挂着。
  - 唤醒失败（Layer 起不来、重开时被拒或 Layer 退出）时：结束那一代 Layer，把「Antigravity 未能重新打开会话：<原因>」作为错误回给当前请求，连接仍处在待唤醒状态，下一个请求重新尝试（没有快照可恢复就冷启动）。`send` 和收尾都照常结束。连接在唤醒途中离开时（1.19.0 起），这个请求按取消结束：适配器自己的 `initialize`、`session/resume` 在连接离开时被拒，唤醒抛出的是连接的取消原因，而不是内部请求被拒的错误。所以 `send` 照常结束，入口也照常退出。以前抛的是内部错误，`agent/isolated-entry.mjs` 认不出这是取消，适配器以 1 退出。
- **不留暂停的孤儿 Layer**：
  - 能存盘的 Layer 不再自成进程组（`detached: false`），留在适配器的进程组里。session host 对适配器进程组的 SIGTERM 和 800 毫秒后的 SIGKILL 会一并落到它身上。Layer 暂停时收到 SIGTERM 会直接终止；正在 dump 时，等 dump 有了结果再退出；SIGKILL 则无条件结束它。所以无论适配器卡在哪一步被杀，都不会留下 Layer。
  - 选这个办法而不是「适配器保证先收掉它」，是因为适配器自己也会在 800 毫秒时被 SIGKILL，它保证不了什么。
  - 不带存盘参数启动的 Layer（设置关掉，或 Layer 不接受这些参数）照旧自成一组，靠 stdin 关闭让 agy 退出，行为不变。
  - 适配器在同一进程组里给 Layer 发信号时，发给 Layer 进程本身（`killSealed` 的 `run.sameGroup`）。
- **存盘失败的分支**：
  - `pause` 被拒、连不上控制套接字：Layer 照常运行，下次再有动静、又静止满 `PARK_MS` 时再试。
  - `inventory` 失败或有阻挡项、`dump` 被拒（提交之前）：补发 `resume`；`resume` 应答了，Layer 照常运行。
  - `resume` 没有应答，或者预算在任何一步耗尽（这时 Layer 可能停在暂停上）：关掉控制套接字，给 Layer 发 SIGTERM（暂停中的 Layer 会立即终止）。下一请求在进程内冷启动，下一连接冷恢复。
  - 日志分别记「空闲存盘未成，Layer 照常运行：<原因>」和「空闲存盘未成，结束 Layer，下一请求冷启动：<原因>」。阻挡项写进日志，截到 300 字。
  - `dump` 已提交时，`restorable` 为真就写 `saved.json`（先写临时文件再改名；内容是 Layer 会话目录名、快照文件名、代次、agy 对第一次 `initialize` 的应答，以及存盘时所用 Layer 制品的 SHA-256 `layerSha256`），日志记「已空闲存盘（代次 N，字节数，暂停到存好的毫秒数）」；为假就删掉快照，日志记 `problem`。
  - 会话不会因为这些失败而失败。存盘只在没有在途请求时进行，已经交给项目机的执行结果不受影响。
- **恢复**：
  - 下一连接：下一轮连接的 `initialize` 启动 Layer 时，如果 `saved.json` 可读，就在原来的 Layer 会话目录上，用原来的策略文件、`-timeout`、`-host-dir`，加 `-restore <快照>` 启动。凭据桥、提供方套接字和控制套接字都按这次连接新建；`-credential` 的记录号也是新的；`-tcp-direct` 的上游以这次为准。客体里的 HOME 不重写。等到审计里出现这一代的 `restore` 记录，才算恢复成功（最多等 120 秒）。成功后删掉被领取的快照和 `saved.json`（领取过的快照不能再恢复），这次的 `initialize` 由适配器按保存的 agy 应答直接回复，不转给已经初始化过的 agy。项目机随后发的 `session/load` 照旧转成 `session/resume`：对已恢复的 agy 再发 resume 不会产生通知。
  - 恢复不成（下一连接和进程内唤醒都一样）：除了取消（连接已经离开），恢复过程中的任何错误都走同一条路。包括：
    - 换了 Layer 制品（1.19.0 起）：每次启动 Layer 之前，适配器都重新计算 `antigravity.layerPath` 处文件的 SHA-256。这包括下一连接的第一次启动，也包括同一连接里存盘之后的再唤醒。`saved.json` 的 `layerSha256` 与这个摘要不同，或者没有这一项（1.18.0 存的），就不拿这份文件去恢复旧快照，在启动 Layer 之前放弃，原因是「快照由另一份 Layer 制品存下，制品摘要不符」。冷启动后，下一次存盘记下的是这次实际运行的文件的摘要。配置的 `antigravity.layerSha256` 仍只在连接打开时核对，不符就不启动会话；同一连接里路径上的文件被换掉之后，再唤醒冷启动用的就是换上的那份文件（1.18.0 的唤醒同样直接启动路径上的文件，也不核对）；
    - Layer 拒绝快照（损坏：`snapshot is not the one generation N was dumped as`；代次不符：换回旧代的快照；引擎不支持），在客体运行前退出；
    - 等 restore 记录超时；
    - `saved.json` 读不了或内容无效（不存在算没有快照，不算错误）；
    - 密钥丢了或读不了；
    - 审计不在了，或者轮询审计时读出错。

    这条路是：先杀掉可能已经启动的那个 Layer 进程并等它收尾；再记「快照未能恢复，改为冷恢复：<原因>」；然后把整个 `snapshots/` 换成新的一套（快照、`saved.json`、代次记录、密钥都删掉，生成新密钥）；最后在新的 Layer 会话里冷启动，`initialize` 照常转给 agy。`initialize` 不会因此失败，下一轮连接也不会再读到同一份坏快照。

    快照存储本身出错时（1.19.1 起）：
    - 换新一套时，先把 `snapshots/` 整个改名挪开（`snapshots.<随机 UUID>`，仍在会话目录里，随会话结束或撤权一起删），再删挪开的那份，然后建新目录、生成密钥。
    - 任何一步失败（比如 `snapshots/` 不可写，里面的文件删不掉），只关掉这条连接的存盘：Layer 不带存盘参数照常冷启动，这条连接之后不再存盘。日志记「空闲存盘不可用，本次冷启动不带存盘参数：快照存储出错：<原因>」。
    - 挪开在删除之前，所以只要改名成功，原处就不再有 `saved.json`，旧快照不会被下一连接领取；下一连接见不到 `snapshots/`，照常新建一套。
    - 以前这里一出错就跳过冷启动，会话起不来。
- **快照与密钥**：都放在出借会话的私有目录（`CODA_ISOLATED_DIR`，即 `<插件状态>/isolated-sessions/<调用方摘要>/<参与者>`）下的 `snapshots/`，目录为 0700，由 `privateDirectory` 核对属主和权限：
  - `key`：32 字节随机数（`crypto.randomBytes`），以 `wx`、0600 新建。会话冷启动一次就重新生成一次，同一条存盘、恢复链共用一把。
  - `generation`：Layer 的代次记录，由 Layer 用启动方密钥认证。
  - 最多一份 `*.snap`：快照被恢复领取后就删掉，换一条链时（冷启动）整个目录重建。
  - `saved.json`：0600。
  - Layer 会话目录（`layer/<时间>-<id>/`，含审计和 `config.json`）在 `snapshots/` 之外，符合 `-generation` 必须在会话目录之外的要求。
  - 会话结束（Core 的 `forget`）、撤权（好友插件的 `forget-isolated`）都由隔离运行时先停掉进程，再删整个会话目录，快照、代次记录和密钥一起删掉。会话目录里的旧版 `forget`（`friend-sessions/<授权>`）不涉及这些文件。撤权按参与者绑定找会话，没有绑定的旧版直连会话找不到，所以这类会话不存盘（见上「哪些会话能存」）。
- **密钥方案与理由**（评审重点）：
  - 密钥放在出借会话自己的私有目录里，而不是钥匙串或内存。
    - 不放内存：出借端在连接离开时就退出了，下一轮是新进程，内存里的密钥带不过去。插件宿主进程虽然常驻，但把密钥交给隔离入口要新建一条通道，施工规则不允许。
    - 不放钥匙串：每个出借会话一个条目，会话结束、撤权、出借机重装时都要另外清理；Linux 还要依赖 Secret Service；而且对同一用户的进程也不是硬边界：本插件自己就是用 `/usr/bin/security` 读出借机的 Antigravity 登录的。测试也不能碰真实钥匙串。
  - 生成：适配器在每次冷启动时生成。读取：只经继承的描述符交给 Layer（`-snapshot-key 3`，打开文件后作为第 4 个 stdio 传入，Layer 读完就关），不进命令行、环境变量或日志，也不交给客体（客体看不到控制通道和这个描述符）。
  - 保护：0600 的文件放在 0700 的目录里，目录在插件状态目录下，属主是出借机上跑 Coda 的那个用户。
  - 谁能读：这个用户的进程（Coda、插件、同一用户起的任何程序）和 root。
  - 同 UID 边界：快照就在密钥旁边，所以这把密钥防不住同一用户的进程。这一点按已接受的现状处理：同一用户本来就能读出借会话的 HOME（agy 的会话记录）、控制套接字和 Layer 的审计，能 ptrace 同用户的进程，也能直接读钥匙串里的 Antigravity 登录。
  - 这把密钥实际保证的是：
    - 快照的完整性和代次（Layer 用它认证代次记录、封装每份快照的数据密钥），损坏或回放旧代的快照会被拒绝，回退冷恢复；
    - 快照文件单独被拷走、备份或同步到别处时（没有同目录的 `key`），内容读不出来；
    - 每条链一把，冷启动就换，旧链的快照即使留下也用不了；
    - 会话结束或撤权时，密钥和快照一起删除。
  - 快照里有什么：快照是客体内存的整份副本。agy 读过的登录令牌在它的内存里，所以也在快照里（加密）。令牌文件本身是 Layer 的虚拟凭据文件，经取件桥现取，不落盘；凭据文件开着时 Layer 拒绝存盘。所以这把密钥实际保护的是出借机的 Antigravity 登录：能读到密钥的同用户进程也能解开快照，但它本来就能直接读这个登录（钥匙串或令牌文件），所以没有越过现有边界。
- **已实测**（`test/plugins/antigravity/layer-snapshot.test.mjs`，1.19.0 起整份用 agent-layer `5165134` 的 `make release` 制品重跑（1.18.0 时用的是 main `b3f5363`），同一个文件里有 HVF 和纯 Go 引擎；原版 agy 1.5.20；离线假模型只按请求里带的历史回答；不碰钥匙串，密钥是适配器在临时目录里生成的）：
  - 纯 Go、无挂载：
    - 第一轮告诉 agy 一个口令，连接静止后存盘（代次 1，约 137 MB）；
    - 第二轮由 `-restore` 接回：`initialize` 的应答与第一轮相同，agy 的标准输入上只有 `session/resume` 和 `session/prompt`，没有 `initialize`；模型请求和 agy 的 `transcript.jsonl` 里都没有 server restart；第二轮答出了第一轮的口令；被领取的快照已删掉，离开时存成代次 2，目录里只剩这一份；
    - 把代次 1 的快照和 `saved.json` 换回去，Layer 以 125 拒绝（`snapshot is not the one generation 2 was dumped as`），适配器换新的一套冷启动，会话照常答出口令；
    - Core 的 `forget` 之后，整个目录（快照、代次记录、密钥）都不在了。
  - 快照中间翻转一个字节：恢复被拒，冷启动后会话照常；好友撤权 `forget-isolated` 后，目录一并删除。
  - 设置关掉：Layer 的参数里没有 `-control`、`-snapshot-key`、`-generation`，只有三路 stdio，不建 `snapshots/`；下一轮 agy 收到的是 `initialize`、`session/resume`，模型请求里有 server restart，和以前一致。
  - 生产入口（1.19.0 起；需要 `CODA_TEST_CODA_BACKEND`，即 backend main `9a799ea` 起的目录）：
    - 用例照 Core 的做法起 session host：`--isolated -- /bin/sh -c <清单的 isolated.command>`，运行的就是 `agent/isolated-entry.mjs` 本身，不是测试另写的入口。环境只给 Core 和出借机会给的东西：
      - `CODA_PLUGIN_SETTINGS`：`antigravity.layerPath`、`antigravity.layerSha256`、`antigravity.idleSnapshot`；
      - `CODA_TOOLS`：agy 的路径；
      - `CODA_ISOLATED_DIR`；
      - `HOME`：一个空的临时目录。
    - 项目机：`CODA_ISOLATED_MCP` 是 session host 自己的入口，每个回调经托管连接交给用例，再由假项目机应答。
    - 入口有两个只在测试时生效的口子，Core 从不设置：
      - `CODA_ANTIGRAVITY_TEST_PROFILE`：指向一个 JSON 文件，作为 Layer 的 profile 叠在出借策略上，用来接假模型（agy 的 `GEMINI_API_KEY`、`GOOGLE_GEMINI_BASE_URL` 和 `modelProvider`，再加 TCP 重定向）。agy 去 Google 的连接重定向到本机一个立即关闭连接的 sink；实测一次也没连。
      - `CODA_ANTIGRAVITY_TEST_LOGIN`：指向一份临时令牌文件，作为出借机的登录，取代钥匙串和 CLI 的令牌文件，两者都不读。
    - 不碰钥匙串：观察器记下适配器启动的每个程序（`ChildProcess.prototype.spawn`，`execFile` 也经过它）。每组用例结束时断言其中没有 `security`；同时断言确实看到了 Layer 的启动，证明观察器在工作。撤掉登录口子、改回把令牌放进 `HOME` 后，这条断言变红：抓到两次 `/usr/bin/security`。
    - 观察：`test/plugins/antigravity/observe-entry.mjs` 经 `NODE_OPTIONS=--import` 只旁听，不改行为。它记下适配器收到 SIGTERM 和退出的时刻、每行日志、每个 Layer 的启动参数、写给 Layer 的 ACP 方法和 Layer 的结束；再经模块钩子 `observe-hooks.mjs` 记下 prompt 的 `send` 和整个 `done` 什么时候了结。
    - 时限断言：
      - 「存盘在 Core 的 5 秒回收之前完成」：从连接上最后一条消息（两个方向都算，含 MCP 回调）到适配器记下「已空闲存盘」，必须少于 5000 毫秒；
      - 「宽限内退出」：从适配器收到 SIGTERM 到它退出，必须少于 800 毫秒，而且退出码为 0；
      - 端到端的 `close` 用时只写进诊断，不参与断言。
    - 制品替身：替身 Layer 是一个可执行文件（`#!node`，运行 `fake-layer.mjs`），放在 `antigravity.layerPath`，摘要照样钉住。
    - 长连接对照（1.19.2）：离线假模型结束 HTTP 应答后保持连接，keep-alive 超时设为 30 秒。用 Layer `229648f` 时，盘点因 `tcp-recent` 被挡（上次读取距今 1734 毫秒），原连接和冷恢复后都能答出口令。换成 `75e1ec8` 后连续四轮都存好，每轮日志记 `tcp-recent waived 1 条连接`，第二轮起假模型每轮都收到新连接上的请求。
    - 连续四轮：每轮答完后存盘，`ps` 里这个会话的 Layer 在连接还在时就已退出，内存随之释放；`close` 不留进程。下一连接用 `-restore` 接回：启动参数同时有 `-hardware`、`-provider`、`-control`、`-restore`，且留在适配器进程组；`initialize` 的应答与第一轮相同；agy 只收到 `session/resume`、`session/prompt`。每轮都答出第一轮的口令，模型请求和 `transcript.jsonl` 里都没有 server restart，被领取的快照已删掉，`saved.json` 记着当前制品的 `layerSha256`。一次运行的数据（日志「暂停到存好」是从 `pause` 到 `dump` 应答的时间；restore 时间是从下一连接的 `initialize` 起算）：

      | 代次 | 最后一条消息到存好 | 暂停到存好 | 快照 | restore 到 `initialize` 应答 | 到 `session/load` 应答（可接收下一轮） |
      | --- | --- | --- | --- | --- | --- |
      | 1 | 2400 ms | 1397 ms | 123 MB | 1839 ms | 1847 ms |
      | 2 | 2422 ms | 1419 ms | 142 MB | 2106 ms | 2113 ms |
      | 3 | 2329 ms | 1326 ms | 146 MB | 2278 ms | 2292 ms |
      | 4 | 2404 ms | 1401 ms | 147 MB | — | — |

      连跑记录（生产入口的 8 条用例；机器上同时跑着其他会话的 Swift 编译，没有别的 Layer）：
      - 1.19.0 定稿（静默 1 秒、预算 3.5 秒）：连跑 20 次全过，load average 中位数 8.8、最大 15.2。
        - 存盘 80 次：dump 中位数 1435 毫秒、最大 1736 毫秒；pause 最多 2 毫秒。
        - 从最后一条消息到存好 260 次：中位数 2367 毫秒、最大 2751 毫秒。
        - 从收到 SIGTERM 到适配器退出 280 次：中位数 13 毫秒、最大 70 毫秒。
        - 恢复到可接收下一轮 60 次：中位数 2120 毫秒、最大 3152 毫秒。
        - 第一轮答完后的尾随消息出现在 +670 到 +819 毫秒，与 1 秒的静默判断相距约 0.2 秒。负载更重时尾随消息可能晚于 1 秒；那时存盘会在 agy 发出它之前开始：要么暂停被拒、等这条消息之后再试，要么存下的 agy 恢复后再发出它。两种都不丢东西。
      - 同样的写盘加 CPU 压力（4 路持续 1 GiB 写盘加 `sync`、12 路满载，load 中位数 14、最大 20）下：
        - 3 秒预算时 18 次存盘有 3 次超出；
        - 3.5 秒预算时 23 次有 2 次超出（那次的磁盘更慢，dump 中位数 2.0 秒）。
        - 预算的重新分配只能缓解，消除不了。在 Core 5 秒的约束下，插件这边能挪的只有这 0.5 秒；再多就得让存盘延伸进 Core 关闭后的 800 毫秒宽限期，这一点没有做。
      - 1.19.0 定稿之前的两组各 20 次（静默 1.5 秒、预算 3 秒）各有 2 次失败：
        - 2 次是写盘负载下超出 3 秒预算；
        - 1 次是冷恢复那轮的口令断言过严，已改；
        - 1 次是假项目机收到一个解析不了的请求体（`fake-project-files.mjs` 的 `JSON.parse`），原因未查明。之后的追查：
          - 请求体在传输中被截断时，Node 的 HTTP 服务端读到的是 ECONNRESET，不会拿到半截正文（实验确认），所以假项目机收到的是一个完整的请求；
          - 经 session host 入口压测 1840 次回调，并按 2 毫秒步长扫过 keep-alive 5 秒超时的窗口：0 次；
          - 在 300 个临时端口上监听 5 分钟：没有外来连接；
          - 加上两端抓取（host 客户端收到的帧、假项目机收到的原始字节）之后，又跑了 20 次全套、20 次定稿全套、32 次四轮用例和 28 次相关两条用例：0 次。
          - 现在假项目机遇到这类请求会记下 URL、请求头和原始字节并答 400，不再抛出；每组用例结束时断言两端都没有抓到。

    - 一轮结束时项目机上还有命令在跑：agy 把命令转到后台，而且要等后台命令结束才结束这一轮。所以用例在命令运行中取消这一轮，并让项目机替身对 agy 的结束请求（`signal`）答 EAGAIN，命令就还留在项目机上。用例一直等到日志里出现这条盘点阻挡项：「child pid N runs at the provider, which a save does not hold」。这是 Layer `remote-process` 类别的原文（`internal/arm64/inventory.go`；盘点应答只给阻挡项文字，类别码只写进 `dump` 被拒时的审计）。其他原因的存盘失败不算数。确认之后才检查：项目机上进程仍在跑，Layer 照常运行，没有快照，也没有「已空闲存盘」。适配器补发 `resume`，日志记「空闲存盘未成，Layer 照常运行：盘点有阻挡项：…」。`close` 时 Layer 随进程组结束，不留进程。下一连接冷启动（agy 收到 `initialize`、`session/resume`，模型请求里有 server restart），照常答出口令；这时没有命令在跑，又能存盘了。
    - 恢复被拒：快照中间翻转一个字节时，Layer 以 125 拒绝，适配器换新的一套冷启动；换成另一份制品（同一构建以别的标识重签，摘要不同）时，适配器不启动带 `-restore` 的 Layer，直接冷启动，日志记「快照由另一份 Layer 制品存下，制品摘要不符」。两种情况下旧快照和 `saved.json` 都删掉，会话照常答出口令，新链存下的 `layerSha256` 是这次的制品，下一连接能从新链恢复。去掉摘要比对后，换制品的那种情况变红：另一份制品照样把旧快照恢复了。
    - 同一连接里换制品：存盘之后，把另一份制品改名覆盖到原路径上，同一连接再发 prompt。唤醒时启动的是一个不带 `-restore` 的 Layer，写给它的依次是 `initialize`、`session/resume`、`session/prompt`，日志记摘要不符，旧快照删掉，模型请求里有 server restart，口令照常答出；下一次存盘的 `layerSha256` 是换上的那份文件。改成只在连接开始时算一次摘要后，这条用例变红：唤醒时用另一份制品恢复了旧快照。
    - 设置关掉：启动参数只有 `-hardware`、`-provider`，Layer 自成进程组，不建 `snapshots/`；下一连接冷启动，有 server restart，和以前一致。
    - Layer 不接受存盘参数（openRun 层，替身照 agent-layer main 的原话在会话开始前以 125 拒绝带 `-control` 的启动）：适配器在同一会话目录里不带这些参数重启真 Layer，第二个 Layer 自成进程组、只有三路 stdio，会话照常完成，两条日志都在，不留 `snapshots/`。
    - 用 `unsavable()` 的旧限制替换新的判断后，连续存盘那条用例变红：15 秒内没有存盘，日志记「Layer 不接受 -hardware 与快照参数同用」。
  - 恢复不成的四种情况（纯 Go、无挂载，每种都先由上一轮存好一份快照）：删掉密钥、密钥改成不可读（0000）、`saved.json` 写坏、Layer 会话的 `audit.jsonl` 改成不可读（Layer 已经带 `-restore` 起来之后，第一次轮询就读出错）。每种都是 `initialize` 成功并转给 agy，日志写明原因，`snapshots/` 里只剩新生成的密钥（和代次记录），`session/load` 照常；离开时存成新链的代次 1。最后一次正常恢复，第二轮仍答出第一轮的口令。
  - 「没有重启通知」的检查要等 agy 的 `transcript.jsonl` 里有第二轮的回复，而且 1 秒内不再增长，才去查；文件不存在或 30 秒内等不到就判失败。
  - 对假控制套接字（`suspend`，预算设为 500 毫秒）：`pause` 被拒时不发 `resume`，Layer 照常运行；盘点有阻挡项、`dump` 被拒时补发 `resume`，应答了就照常运行；补发的 `resume` 不回、`pause` 不回，都在预算内给 Layer 发 SIGTERM。原因都写进日志。
  - 同一连接进程内唤醒（纯 Go、无挂载）：存盘之后同一连接再发 prompt，第二个 Layer 带 `-restore`，agy 只收到 `session/prompt`，答出口令，模型请求里没有 server restart。把这时的快照翻一个字节再发 prompt：恢复被拒，冷启动的 Layer 依次收到适配器自己的 `initialize`、`session/resume`，然后才是 `session/prompt`，答出口令；这两条内部请求的应答没有外传。
  - 按代次衔接（替身 agy `generations-agent.mjs`，经 `openRun`，不需要 Layer）：
    - 存盘后旧一代进程已退出、stdout 还开着 1.5 秒时来了 prompt：新一代在旧 stdout 结束之后才启动，它的回复送到了客户端。换回旧代码（唤醒立刻起新一代、立刻清掉存盘状态），这个用例就超时：旧 stdout 结束时输出循环以为连接结束了，新一代的回复丢了。
    - 冷唤醒时 Layer 在应答内部 `initialize` 之前退出、内部 `session/resume` 被拒：当前 prompt 收到错误，下一个 prompt 重新唤醒后照常回复，内部请求的应答没有外传，连接能正常收尾。去掉「输出结束时拒绝内部请求」，前一种就挂住；把清除存盘状态提到重开之前，后一种的下一个 prompt 就绕过重开，打到已结束的 Layer 上。
    - 冷唤醒时 Layer 什么都不应答、连接随即取消：prompt 收到错误，收尾结束。
  - 同一连接恢复的用例（纯 Go 真 Layer）在读 `saved.json` 之前，先等 Layer 退出，再等对应代次的元数据写好（文件出现、代次对上，最多 15 秒）；连跑 20 次全过。
  - 生产入口下的替身 Layer：
    - 不回 `pause`：替身被要求暂停后不再因 stdin 结束而退出，也不理 SIGTERM，和卡住的暂停中 Layer 一样。存盘卡住时托管 `close`，适配器还在预算内等存盘，到宽限期由 session host 的 SIGKILL 连同进程组里的替身一起结束，`ps` 里没有残留。
    - 每个应答都晚 1.2 秒（单看每一个都在 3 秒内）：从 `pause` 到 Layer 被结束约 3 秒，`dump` 的应答（3.6 秒）没等到，`saved.json` 没写。所以是共用一个预算，不是逐个请求计时。`close` 之后同样不留进程。
    - 托管取消回归（1.19.0 起）：
      - 场景：替身第一代照常存盘（快照不可恢复，`dump` 应答后以 75 退出）。下一个 prompt 冷唤醒出第二代，它卡住，从不读 stdin，收到 SIGTERM 才以 125 退出，真 Layer 也是这样。
      - 触发：第二代用 `fstat` 看到管道里有了字节，也就是适配器自己的 `initialize` 已写出（观察到的写入只有这一条）。这时托管 `close`，不靠固定的等待时间。
      - 结果：从适配器收到 SIGTERM 起，prompt 的 `send` 以 AbortError 了结约 1 毫秒，`done` 约 30 毫秒，适配器以 0 退出约 30 毫秒，都在 800 毫秒内，`ps` 里没有残留。
      - 撤回修复（唤醒时照旧抛内部错误）后，这条用例变红：`send` 以普通 Error 了结，入口认不出这是取消。
  - 1.19.1 补的三处，不需要真 Layer（`layer-snapshot.test.mjs` 与 `revoke-snapshot.test.mjs`）：
    - 同连接冷唤醒重设配置：替身 agy 是 `fixture.mjs`，存盘就是让它退出，唤醒按快照被拒处理（冷启动）。先选模型 `xh`、思考等级 `high`（另有一次被拒的选择，不算数），存盘，再发 prompt：新 agy 依次收到 `initialize`、`session/resume`、两条 `set_config_option`（`model=xh`、`thought_level=high`），然后才是 prompt。下一次唤醒的替身拒绝 `xh`：prompt 报「未能重新打开会话：invalid model xh」，没有发给 agy；再下一个 prompt 重新唤醒，照常完成。去掉重设后这条用例变红。
    - 快照存储不可写：`snapshots/`（含 `key`、指向旧快照的 `saved.json`）设成 0500。这次连接冷启动照常完成，Layer（替身）只启动一次，参数里没有存盘参数和 `-restore`，原处不再有 `saved.json`；下一连接新建一套、带存盘参数启动，也不恢复。去掉兜底后这条用例变红：会话起不来。
    - 旧版直连：好友直连的准入在会话目录里留下标记，委托入口不留。直连的会话冷启动不带存盘参数，日志写明原因，已有的 `snapshots/` 删掉；委托入口的会话照常带存盘参数。去掉标记判断后这条用例变红。
    - 真实撤权路径：Friends（`agents.grant`、参与者绑定、`agents.revoke`）和激活的 Antigravity 插件各在一个测试宿主里；撤权经 `forget-isolated` 删掉 Core 用的会话目录，快照和密钥都不在了。让 Friends 不再按绑定发 `forget-isolated` 后，这条用例变红。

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
