# Codex

Codex Agent：Codex 插件提供的入口运行 codex-acp，报告子 Agent、后台命令与命令的自动审核。资源页的「Codex」显示 Codex 自己的登录与额度；打开设置「多账号」（`codex.multipleAccounts`，默认关）后改为插件管理的多个账号（见下）。

实时的上下文压缩（自动或手动）作为 Coda 的「整理上下文」记录显示：开始报 `compaction_update` in_progress、完成报 completed，Coda 据此知道会话压缩过；回合失败或中断、压缩未完成时补报 failed，不再出「Compact conversation」工具卡。恢复会话时，历史里的压缩仍显示为「Compact conversation」工具卡，不上报，免得 Coda 把它当成新的压缩。

**后台命令**（`agent/waits.mjs`）：Codex 没有自己的轮次。codex-acp 报的后台命令（`async_task_spawned`）在这一轮里作为可等待的 `_coda/wait`（`task`），轮正常结束（回复给 Coda 之前）只放行属于这一轮的命令（按所属 prompt 精确归属，前一轮失败或取消留下的不会被后一轮放行）；原生子 Agent 运行中报的命令归该子 Agent 运行，在它 `completed` 时（先于 `done`）放行，`failed`/`cancelled`/`disconnected` 不放行。放行即补发 `awaited: false`（单向），不再卡住派发交回；放行后命令仍在跑，可由 `_coda/wait/stop` 停止，结束时照常上报终态（重复或迟到的终态不重复上报）。取消、出错的回复不放行；轮外才上报的命令（轮末之后、`session/load`、重连）首次即带 `awaited: false`。会话关闭时残留的后台命令在回复 `session/close` 前以 `cancelled` 收尾；进程异常退出时 codex-acp 自己报的 `failed` 照旧，漏报的补 `failed`，stdin 正常关闭则补 `cancelled`。`clock.sleep` 与原生子 Agent 不受影响。

**Coda 自己的 MCP 服务器**（名为 `coda`、经后端的 mcp-shim 接入的那一个）在交给 Codex 时多带两项按服务器的设置：`default_tools_approval_mode = "approve"`（工具请求都交到 Coda 自己的权限边界）与 `tool_timeout_sec = 900`。Codex 对单次 MCP 工具调用默认只等 300 秒，到点就报 `timed out awaiting tools/call` 并取消；Coda 的工具里有远程执行，命令最长跑 10 分钟，所以给 Coda 的服务器 15 分钟。用户自己配的其他 MCP 服务器、以及 Codex 配置里本来就有的同名 `coda` 服务器不受影响，沿用它们自己的设置（没设就是 Codex 的 300 秒）。

**会话临时目录可写**：Coda 给会话一个临时目录时（环境变量 `CODA_SESSION_TMP`，绝对路径，`<状态根>/session-tmp/<会话ID>`），它加进 Codex workspace-write 沙箱的可写根，和 Coda 经 ACP 交来的附加目录同样处理（每一轮的沙箱策略与会话配置的 `sandbox_workspace_write.writable_roots`），从别的机器拉下来的文件可以原地改再推回去。只加这个会话自己的目录，不加 `session-tmp/`（别的会话的目录在它下面）；完全放开模式本来就能写，只读的沙箱策略不加；没有这个变量（旧的后端）或不是绝对路径时和以前一样。Codex 的 `TMPDIR` 不改。

**审批模式**：除 codex-acp 自带的 `read-only`（短名「按需审批」）、`agent`（「自动审批」）、`agent-full-access`（「完全访问」）外，入口给它的唯一一张模式表加了第四个 `manual`（「人工审批」）：`approvalPolicy: untrusted`、审批人是用户、workspace-write 沙箱且不开网络（`agent/manual-mode.mjs`，锚点对不上就启动失败）。Codex 要运行不在它可信命令里的命令时，经 ACP 的 `session/request_permission` 交给 Coda 由人答复；会话临时目录同样在它的可写根里。`read-only` 保留给已有会话，它是 `on-request`（由模型自己决定问不问）且允许写工作区，所以不归入 `safe`。清单的 `modes` 因此是 `manual: "manual"`、`auto: "agent"`、`full: "agent-full-access"`、`safe: []`、`default: "full"`，与未指定模式时的启动默认（完全访问）一致。

## 封装会话（`CODA_AGENT_POLICY=packaged`）

宿主设 `CODA_AGENT_POLICY=packaged` 启动入口时（清单 `"packaged": true`），`agent/entry.mjs` 转到 `agent/packaged-entry.mjs`；未设是普通会话（`agent/ordinary-entry.mjs`），设了别的值（含空字符串）往 stderr 写原因并以退出码 1 结束。封装会话只在 macOS 上运行：其他系统，或 Seatbelt 起不来锁定的原生 CLI（启动时先在同一沙箱配置里跑一次 `codex debug models --bundled`），一律拒绝启动，不退回普通会话。

- **只宣告支持的**：`initialize` 的答复只宣告入口真正接受的：会话的新建、`session/load`、`resume`、`list`、`close` 与会话指令，MCP 只有 stdio（`http`、`sse`、`acp` 都是 `false`），没有认证方式（`authMethods` 为空），不宣告登出、模型提供方、`fork`、`delete`、目标（goal）等 codex-acp 自带的能力，扩展只留 `steering`。带 `sessionId` 的请求，会话标识必须是 UUID 字符串（`session/load`、`session/resume`、`session/close` 必须带；数组等别的类型不算），否则以 `-32602` 拒绝，不起任何服务、不读任何文件。

- **只有宿主交来的工具**：`session/new`、`session/load` 的 `mcpServers` 只收 stdio 服务（可多个或为空），由入口自己起子进程（只继承 `HOME`、`PATH` 等几个变量，加上服务自己的 `env`），`tools/list` 的工具经 app-server 的 `thread/start.dynamicTools` 交给模型（命名空间 `coda_<服务名>`），`item/tool/call` 转成对应服务的 `tools/call`（15 分钟超时）。打开一个接一个进行（前一个得到答复前，Coda 之后说的都先留着）；每次打开先在本地校验完参数（MCP 服务列表含各项的 `args`、`env`，以及 `session/new`、`session/load`、`session/resume` 的会话指令；没有请求 ID 的打开直接忽略），本地拒绝的不起任何服务，交给 codex-acp 时才为这次打开单独起一组服务：其中一个起不来就停掉已起的；打开失败（含恢复时工具清单与新建时保存的不一致）只停这一组，原来的不动；打开成功才换上它并停掉旧的。线程按这组服务登记的工具调用表也随它暂存，打开成功才生效：重新加载已打开的会话时，即使线程已恢复、后面的步骤失败，原会话的工具调用仍走原来的服务。同时只有一个打开的会话：另一个会话打开成功时，入口也在 codex-acp 里关掉被替换的旧会话（之后它不再随新会话换模型服务被恢复），此后点名旧会话（或任何非当前会话）的 `session/prompt`、`session/set_config_option`、`session/set_mode`、`session/cancel` 等请求一律以 `-32002` 拒绝。已打开的会话在换模型服务时被 codex-acp 内部恢复（重启 app-server 后的那次恢复，入口在锁定的 codex-acp 里给它打上标记），总是按它已生效的那组服务核对和登记工具：即使恰逢另一个会话正在打开，或宿主正对同一个会话 ID 加载、恢复而暂存了另一组服务（哪怕那组没能起来），也不会用上暂存的那组。这次打开的会话指令同样先暂存，打开成功才成为会话的指令；打开失败时丢掉，之后换模型服务等内部恢复仍用原来的指令。`session/close` 得到答复即停掉这个会话的服务并忘掉它的工具（答复是错误也一样：锁定的 codex-acp 无论关闭中途出了什么错都会删掉这个会话，错误照实回给宿主，之后点名它的请求以 `-32002` 拒绝；正在打开的另一会话不受影响），进程结束时也全部停掉。服务退出、管道断开、关掉输出（进程仍在也算）或被关闭后，等着它的和之后的调用都立即失败；子进程若还在，先关它的标准输入并发 `SIGTERM`，2 秒后仍未退出就 `SIGKILL`。
- **没有原生工具**：模型目录取原生 CLI 自带的每个模型的声明（保留 `supported_reasoning_levels` 与 `default_reasoning_level`，如 `gpt-6.2-sol` 的 `low`…`ultra`；速度档 `service_tiers` 与 `additional_speed_tiers` 按 slug 取本机账号的 `${CODEX_HOME:-~/.codex}/models_cache.json`，由入口在沙箱外只读读取、只取这两项且逐项校验，CLI 内置快照还没有的档如 `ultrafast` 也能选，缓存缺失、读不了或不是 JSON 时沿用内置的），逐个关掉 `shell_type`、`apply_patch_tool_type`、`experimental_supported_tools`、`multi_agent_version`、`supports_search_tool` 与 code mode，并换掉 Codex 的编程提示词；命令行再关 shell、`view_image`、网页搜索、多 Agent、`js_repl`、Skills（含内置）和 `AGENTS.md`（`project_doc_max_bytes=0`）。斜杠命令、标题生成与改动文件的回读都去掉。切模式、切模型与推理强度、`session/load` 都不会放开它们；推理强度照常经 `session/set_config_option` 切换并带到 `turn/start`。
- **不碰宿主的文件、不见别的会话**：原生 CLI 在 Seatbelt 里运行，`HOME`、`CODEX_HOME`、`TMPDIR` 与空工作区是这个会话自己的：在 `CODA_SESSION_TMP` 下的 `codex-packaged/`；没有它时在插件状态目录的 `packaged/sessions/<CODA_THREAD_ID 的 sha256>/`；两者都没有时是进程自己的临时目录，退出时删掉。别的封装会话的线程在这里既列不出也加载不到，同一会话换进程仍能 `session/load`。读不到本机或项目的 `.codex/config.toml`、MCP 配置、Skills、`AGENTS.md`/`CODEX.md`。每个线程开在空工作区、只读、从不询问；每一轮都强制 `sandboxPolicy: readOnly`、`approvalPolicy: never`。codex-acp 向 Coda 要权限、文件或终端的请求一律拒绝。
- **登录**：Codex 自己的模型由入口把登录经 `account/login/start` 交给 app-server（只放在它的内存里，不写进它的目录），在 Codex 读账号、线程在 Codex 自有端点上开启或恢复、以及每一轮开始时，按账号桥的做法核对并换到当前所选的账号：开了「多账号」或账号托管时用所选的托管账号（`chatgptAuthTokens`，登录后核对 Codex 登上的就是它），在「资源」切换后同一会话的下一轮就用新账号发出；app-server 要求续期时只为它登上的那个账号续期，`previousAccountId` 对不上或续期后的令牌属于另一个账号就拒绝；用本机自己的登录时还核对用户（令牌里的用户 ID，没有时用登录里的邮箱），轮内本机登录换成了同一工作区的另一个用户，这次续期拒绝、不把新用户的令牌交给在途的这一轮，留到下一轮开始时再签入新用户；用户 ID 和邮箱都没有、分不清是谁的登录，轮内续期一律拒绝。没有托管账号时用本机自己的登录：`${CODEX_HOME:-~/.codex}/auth.json`，没有这个文件时是 Codex 为这个目录存在 macOS 钥匙串里的登录（服务 `Codex Auth`，账户 `cli|` 加目录真实路径 sha256 的前 16 位，与锁定的 CLI 一致，由入口经 `/usr/bin/osascript -l JavaScript` 调 Security.framework 读写，数据只走它的标准输入输出、不上命令行，没有 `security -i` 约 4 KiB 的行长限制，也不会像 `security -w` 那样把多行内容改成十六进制；沙箱碰不到钥匙串），两者都没有时用宿主环境的 `OPENAI_API_KEY`；钥匙串只有「条目不存在」（`errSecItemNotFound`）才算没有登录，钥匙串被锁定、拒绝访问等别的失败照实报错、不退回 `OPENAI_API_KEY`，报错只含固定说明和状态码或退出码，不带子进程的任何输出。每次签入前重读本机登录，按存放处（`auth.json` 或钥匙串）、身份（ChatGPT 的账号与用户，或 API Key 的摘要）和 ChatGPT 令牌的代次判断是否换了：两轮之间换了账号、同一工作区的另一个用户、被外部换了令牌或换了 Key，下一轮重新签入新的（本会话自己续期得到的令牌不算换，不会因此重新签入）；登录被移除，下一轮发到 Codex 自己模型时明确报错（发到模型服务的不受影响）。登录是 API Key（`auth_mode` 为 `apikey`，或只有 `OPENAI_API_KEY`）时以 `apiKey` 方式交给 app-server；ChatGPT 登录以 `chatgptAuthTokens` 交，快过期（不到 60 秒）或 app-server 要求续期时，把这份登录单独拷进一个临时目录，由锁定的 CLI 在同样的 Seatbelt 配置里续期，再只把新令牌写回原处（文件原子替换，钥匙串经 `osascript` 的标准输入以 `SecItemUpdate` 更新），不会在本机的 `~/.codex` 上起 app-server。同一份本机登录同时只有一次续期（插件状态目录里的文件锁，进程内合并）；写回前在锁内重读，它已不是续期所据的那份（换了账号或已被更新的令牌替换）时不写回，会话改用它现在的登录。都不读本机的 `config.toml`。选了模型服务时，没有 Codex 登录（或没选定托管账号）也能打开、加载会话并在模型服务上对话，只有发到 Codex 自己模型的那一轮才因没有登录而失败。
- **模型服务**：模型按归属发送。锁定的 CLI 把线程绑在提供方 ID 上、恢复时不许换，所以所有模型走同一个提供方槽位：起初它就是 Codex 自有端点（同 Codex 自带的提供方，用上面的登录），选了某个模型服务的模型时，会话像普通会话那样移到这个服务（`providers/set`，只带这个服务的 `Authorization` Key，不带 Codex 的登录；Key 只交给 codex-acp、不上 CLI 命令行），再选回 Codex 自己的模型时移回 Codex 自有端点；一轮的模型在它开始时就定下：移动、发出的模型与用量记录都按它，移动途中再改的模型归下一轮；每次移动都重启 app-server 并恢复线程，始终在同一份 Seatbelt 配置与封印参数下。Seatbelt 的出站规则只按端口放行：本机地址按端口（如本机模型服务的端口），其余主机按目标端口（Codex 自有端点与所选模型服务用到的端口，通常是 TCP 443），不按主机名限定目的地址；请求实际发往哪台主机由应用层保证（`providers.mjs` 与封装入口交给 Codex 的提供方配置）。选用 Codex 自己的模型时，请求只发往 Codex 自有端点，不会发给模型服务；用户切到某个模型服务的模型后，为在同一段对话里继续，这个服务会收到继续对话所需的会话指令和此前的历史上下文（含之前的对话与工具结果）。
- **指令**：开发者指令只有封装运行的一句说明和宿主的会话指令（`systemPrompt` 或 `_meta["coda/sessionInstructions"]`），不读 Codex 配置里的 `developer_instructions`。

## 好友借用隔离运行时（A1）

出借机须为支持 `sandbox-exec` 的 macOS。Codex 用锁定的 CLI 与 codex-acp（版本以 `package.json` 的 `dependencies` 为准）启动隔离会话。其他平台不发布这个隔离运行时，好友借用也不会回退到普通 Codex 会话。

- **现行宿主下限与入口**：宿主下限以 `package.json` 的 `engines.coda` 为准（当前 61）。隔离运行时由 Core 托管：清单 `contributes.agents[].isolated.command` 指向 `agent/core-isolated-entry.mjs`，Core 拉起它、经 `CODA_ISOLATED_DIR` 与 `CODA_ISOLATED_MCP` 交来隔离目录与项目工具回调；`agent/isolated-entry.mjs` 是 `lib/isolated-session.mjs` 为每个隔离会话起的内层进程，不是清单入口。
- **历史**：A1 隔离运行时首次随 #558 发布，当时要求 Core 57；#566 改由 Core 托管好友 Agent 运行时，宿主下限随之升到 61，隔离入口换成 `core-isolated-entry.mjs`。

- **隔离（I2）**：每个获授权的好友身份和参与者有独立的 `HOME`、`CODEX_HOME`、临时目录和空工作区。macOS Seatbelt 限制原生 CLI 的文件、进程和网络访问。CLI 不能直接读写出借机的用户目录、`~/.ssh`、其他 Coda 状态或项目工作区。切模式、切模型、切模型服务和恢复会话都沿用隔离启动与锁定的模型目录。
- **项目工具和审批**：模型只收到项目机协商并授权的反向 MCP 工具，例如项目文件读写。工具由项目机执行并按该项目的统一权限策略审批。恢复旧隔离会话时，项目机的工具清单要与会话保存的相容：已保存的工具不能消失，非 `workspace__` 的工具必须一字不变；`workspace__` 工具允许新增（如 `workspace__bash_output`、`workspace__bash_stop`），已有的允许新增可选参数（在 `properties` 里、不在 `required` 里）和改说明文字，其余字段与 `required` 不得变化，新增必填参数仍拒绝恢复。出借机 CLI 的 shell、`apply_patch` 和网页搜索等内置工具不会进入模型请求。
- **借用授权**：Friends 验证好友的委托身份，Core 在模型调用前按出借方、授权和执行键核对准入、额度及重复执行。被拒的执行有签名的 `not_started` 回执，可用 `runtime-result` 查询执行结果。清除会话或撤回授权时结束隔离进程组并移除会话私有目录。

## 资源页：Codex 的登录与额度

资源页上的资源类型「Codex」：这台机器上 Codex 自己的登录（本机登录）和它的额度。打开「多账号」时它输出为空，「Codex」里是多账号管理的账号（类型 `accounts`，见下）。

- **来源**：记录命令 `scripts/resource.mjs` 以插件依赖的 Codex CLI（`@openai/codex`，codex-acp 也用它）临时启动 `app-server`，问完即关；
  `CODEX_HOME` 沿用后端的环境（不设就是 `~/.codex`），与 Codex 会话是同一个登录。账号问 `account/read`，额度问 `account/rateLimits/read`，
  令牌由 Codex 自己读取和续期，不经过脚本，也不进输出。凭据只在系统钥匙串里的登录同样认得。
- **显示**：没有登录时输出为空，「Codex」出现在「添加资源」里。用 ChatGPT 账号登录时一个资源，名字是账号邮箱（套餐不显示）：
  每个额度窗口一个读数（5 小时、7 天，时刻是重置时间；Codex 给出多组额度时读数名前加额度名，不知道比例的写「—」），
  然后「完全重置 剩余 N 次」（次数以 Codex 给的汇总为准），时刻是最早到期的那一次（没有到期时间的不写），合计至多 8 个读数。
  用 API Key 等别的方式登录时那一行写「不是 ChatGPT 登录，没有额度」。Codex 说登录没有了、过期或无效（认证文件读不了）时那一行写「登录已失效，请重新登录」和 Codex 说的原因，「···」里的「重新登录」仍在；别的读不到（网络、超时、服务端出错、Codex 没有给出任何额度窗口或重置次数）命令以非零退出，原因写在标准错误的最后一行，Coda 保留上一份记录，资源页显示「更新失败：原因」。
- **身份**：额度是一个人在一个工作区的，身份是邮箱与工作区账号 ID 一起的哈希 `codex:<哈希>`；Codex 没给出邮箱或工作区时不带。
- **完全重置**：有可用的那一次时，行尾有「使用完全重置」，总是用最早到期的那一次；确认框写账号与这一次的到期时间。
  动作（操作 `act` 的 `reset`，`scripts/act.mjs`）只兑换按钮指定的那一次（不让上游自己挑），没重置成（当前额度无需重置、这次已被使用或已不可用）时那一行写明。
- **登录**：操作 `sign-in`（`scripts/sign-in.mjs`）运行同一个 CLI 的 `codex login --device-auth`，把它打印的链接与设备码用 `coda progress` 报给 Coda（报完才算登录结束，报失败登录就失败），20 秒内没有链接就失败，原因是那时 CLI 说的最后一行（之后被结束时 CLI 说什么不改它，退出码 0 也不算成功）；这套流程在 `scripts/device-login.mjs`；设备码登录要在 ChatGPT 账号安全设置或工作区权限里启用
  （[OpenAI 登录说明](https://learn.chatgpt.com/docs/auth)）。重新登录替换 `CODEX_HOME` 当前的登录。打开「多账号」时这个入口改为添加或更新多账号里的账号（`scripts/cli.mjs` 转给 `scripts/login.mjs`）。
- **读取**：Coda 默认每 15 分钟采集一次，点「刷新」也会重新查询。普通 Codex 会话收到账号额度更新时，会请求提前采集，沿用原来的账号行。使用空间集中托管的会话向托管机发刷新信号，由托管机读取各账号的新额度并同步给空间。Codex 本身启动不了或不答复时命令以非零退出，原因写在标准错误的最后一行。

## 多账号

设置「多账号」（`codex.multipleAccounts`，开关，默认关）。关着时用这台机器上 Codex 自己的登录（上一节）；打开后由插件管理多个账号：
自动纳入已有登录，添加与移除账号、自动续期、查看额度和使用完全重置，所选账号在会话开始和两轮之间生效。账号的导入、添加与存放见仓库根 README 的「Codex 账号与额度」。

- **资源**：另一种资源类型 `accounts`，标题也叫「Codex」，每个账号一个资源，名字是别名（邮箱）；本机登录那一种（`login`）这时输出为空，登录入口仍在。
  额度与完全重置的读数同本机登录；会话正在用的那个多一个读数「状态 · 正在使用」。某个账号的登录没有了、过期或无效时，只写在它自己那一行；某个账号的额度读不到（网络、超时、服务端出错、Codex 没有给出它的任何额度）而别的账号读到了时，也只在它那一行写「暂时无法获取额度：原因」，别的账号照常显示；一个账号的额度都没读到、或账号列表读不了时，命令以非零退出，原因写在标准错误的最后一行，Coda 保留上一份记录，资源页显示「更新失败：原因」。
  所选的账号不在插件里时另有一行「所选账号」写明。至多 40 个账号、合计不超过 60 KiB。旧登录导入失败时记录照写：一行「Codex 账号」写原因，登录入口照常在。记录命令同是 `scripts/resource.mjs`。
- **按钮**（在「···」里；操作 `act`，`scripts/act.mjs` 在开关打开时按 `{ action, args }` 分派 `select`、`reset`、`remove`）：「切换使用」（先用这个账号核对一次，通过才记下；会话在下一个边界换过去）、
  「使用完全重置」（同本机登录，用这个账号的令牌）、「移除账号」（删掉插件保存的登录；移除的是正在用的，要再选或添加一个）。
- **身份**：知道邮箱的账号带与本机登录同一写法的身份（邮箱与工作区），同一账号在几台上、或与本机登录是同一个时，Coda 的资源页只显示一行。
- **登录**：操作 `sign-in` 运行 `scripts/cli.mjs login`，开关打开时它转给 `scripts/login.mjs`（Codex 的设备码登录，每次在私有目录里，登完核对才保存），设备码的上报与收尾同本机登录（`scripts/device-login.mjs`）。
- **会话**：入口让 codex-acp 经账号桥（`agent/accounts.mjs`）运行 Codex：在开会话、恢复、分叉和每轮开始时问账号管理（`scripts/manager.mjs`）选的是谁。
  选中的 ID 与当前已应用的相同时不读令牌；换到另一个才读这个账号的令牌，经 app-server 的 `chatgptAuthTokens` 登录交给 Codex，再核对 Codex 登上的就是这个账号。
  有轮次在跑时不换，等这一连接上的轮次都结束再换。Codex 要续期时（`account/chatgptAuthTokens/refresh`）入口为这个账号续期后再交；
  Codex 当前的账号不是交过去的那个、或续期后的令牌属于另一个账号，就拒绝。
- **换不过去**：还没选账号、所选账号的登录不可用或 Codex 登上的不是所选账号时，那一轮失败，写「没能换到所选的 Codex 账号 X：原因。去「资源」重新选择或登录」，
  不用之前的账号发出去。已交了账号时，ACP 自己的登录、登出被拒绝，免得盖掉所选的账号。
- 令牌只走账号桥与 app-server 之间的私有管道，不经 ACP，不进会话记录。连接显式指定了自己的 Codex 程序（`CODEX_PATH`）时不接账号桥。
  交令牌（`chatgptAuthTokens`）是 app-server 的实验接口：升级 codex-acp 或 Codex 时复核登录、`account/read` 的身份核对、续期请求与轮次边界。

## 空间集中托管

设置「账号托管」（`codex.accountHosting`，`local` / `host` / `remote`，默认 `local`）和「指定托管机」（`codex.accountHost`）。一个空间里只让一台机器当托管机（`host`），别的机器设成 `remote`，它们的 Codex 会话用托管机上的账号，不用各自登录。

- **`local`（默认）**：不变。各机器用自己的 Codex 登录，开了「多账号」时用本机管理的账号。
- **`host`（托管机）**：视同开了「多账号」（不用再勾），账号都存在这台机器上。托管机集中登录，独占账号的 `refresh_token`：续期只在这里、按账号串行进行，各机器领到的只是短期 `access_token`。
  资源页统一报额度：「Codex」里是托管机的账号，额度经常驻模块读取并缓存（同一账号的读取合并、Codex 子进程有并发上限，慢查询不挡领令牌），页面上注明「本机托管的账号已向空间共享」；模块没运行（独立运行命令）时退回直接读取。在资源页切换、添加、移除账号和使用完全重置后，会通知常驻模块清掉缓存、更新托管记录的状态；模块没运行时忽略这条通知。托管机自己的会话也走同一个账号池，与其他机器共用按代续期和并发优先级。
- **`remote`（消费机）**：自动发现空间里的托管机（空间里有多台时在「指定托管机」填机器 ID 或机器名）。会话仍由本机的 codex-acp 与 Codex 运行，原生 WS、提示缓存与 `service_tier` 都照旧，只是登录用的令牌向托管机领，经账号桥（`agent/accounts.mjs`）交给 Codex。
  本机登录被隔离：Codex 在插件状态目录里私有的 `remote-home`（`0700`，每次启动先删掉里面的 `auth.json`）运行，去掉 `OPENAI_API_KEY`、`CODEX_API_KEY`、`CODEX_ACCESS_TOKEN`，凭据存储强制为文件，不读本机的 `~/.codex/auth.json`、钥匙串和环境变量里的凭据。托管机选好的账号交给 Codex 之前，`account/read`、开启、恢复、分叉线程与开始一轮都不放行；ACP 自己的登录与登出始终拒绝。
  托管机离线、没选账号、账号失效或没有指定的托管机时，直接在那一轮报错，原因写明，**不退回本机登录**。资源页只剩一条空的「Codex」，提示在托管机管理或切换账号；本机的登录入口与动作（`sign-in`、`act`、`cli.mjs login`）都拒绝，写「当前机器已启用 Codex 空间集中托管，请在托管机管理或切换账号」。
- **按代续期**：每份令牌带一个不含秘密的代号（`generation`）。Codex 令牌被拒要续期时，桥把它正在用的代号作为 `rejectedGeneration` 交给托管机：托管机若已经续过，直接给新的一份，不再续第二次；几台机器同时撞到同一份旧令牌，托管机只续一次。令牌的字段只有 `accessToken`、`chatgptAccountId` 和可选的 `chatgptPlanType`，代号与到期时间不交给 Codex。
- **限流上报**：会话里 Codex 报账号被限流（429）或额度用完时，桥把这一事实（账号 ID、种类、等待时长或恢复时刻，不含错误原文）尽力告诉托管机，托管机记下这个账号的冷却，各机器经池的状态都看得到（不会据此自动换号）；上报失败不影响会话。

**跨机通道与安全边界**（协议 `codex/account-pool@1`）：托管机每台发布一条记录，只说是否就绪、账号数、是否已选，没有邮箱、账号名与令牌。
短期 `access_token` 只经一次一答的流 `coda.stream`（`tokens`）传递，不进 `coda.call`、`coda.query`、记录或 SQLite，应答带 `no-store`；非密状态（池的状态、各账号的冷却）经 `coda.query`，限流上报经 `coda.call`，两者都只收 Codex 插件自己的来访。
本机的 agent 与资源脚本不直接连托管机，也不读账号文件，只经本机常驻模块的私有 Unix socket（`agent-socket`，0600、目录 0700）问；socket 里的每一行都不打印。

「模型服务」设置、异步消息与提问见仓库根 README 的「模型服务」「Codex 异步消息与提问」。

回执 `usage` 的模型身份（Coda 的 docs/plugins.md「Coda 的用量记录」）：codex-acp 向 Codex 派发模型请求时，补丁把当时实际派发的型号绑在会话上；这一轮是服务里的模型时，`usage` 顶层带 `service`（由注入地址 `…/resources/<接口种类>/<UUID><路径>` 得到的 `coda://<接口种类>/<UUID>`）与 `asked`（发给服务的裸模型 ID）。地址不是这个形状、Codex 自己的模型、以及没有派发模型请求的 prompt（如切换模型后执行 `/status`）都不带；每个 prompt 开始时清掉上一轮的绑定。`/review`、`/goal` 这类由 codex-acp 另行派发轮次的命令，在注入服务上运行时的轮次目前不带 `service`、`asked`，用量退回按执行配置的模型 ID 记，数不会错也不会丢，只是暂时归不到服务那一行。不报 `served`。

**每轮的用量**（`agent/usage.mjs`）：codex-acp 的回执原本只带 Codex 最近一次模型响应的用量（`last`），一轮调用模型多次时只剩最后一笔，实测少算约 14 倍（长轮可少 200 倍以上）。补丁改为取这一轮内各线程累计量（`total`）的增量，三种回执（正常、命令、取消）都一样：
- 每个线程各记它上次见到的累计量，增量是这次累计减上次；线程第一次出现时基准是 `total − last`，所以恢复后的第一轮不含线程历史。Codex 在线程恢复时会重放一条当前累计量（属于上一次运行的轮次，本进程没见过它的 `turn/started`），这种通知只更新基准、不计数。
- 累计量变小（Codex 在上下文用满时重设计数）时按那一笔响应自己的 `last` 算，不出负数。
- 换算同以前：未缓存输入是 `inputTokens − cachedInputTokens − cacheWriteInputTokens`（缓存读、缓存写都含在 Codex 的输入里），缓存读 `cachedReadTokens`，缓存写 `cachedWriteTokens`（Codex 0.169 起的 `cacheWriteInputTokens`，现在都转发），输出含思考，`thoughtTokens` 是其中的思考部分。上下文占用（`usage_update`）仍取 `last`，没动。
- 这一轮没有增长的回执（`/status` 这类不调用模型的命令）不带 `usage`，不再重复带出上一轮的计数；`/review`、`/goal` 这类发起模型请求的命令照增量算。
- 子 Agent（原生子线程）的用量计入派生它的那一轮：子线程的 `thread/tokenUsage/updated` 以子线程 ID 区分、各自记基准，子线程后来新增的轮也算。记账在 codex-acp 订阅器的通知入口，每条原始事件只经过一次，在按客户端能力分流之前：Coda 现在发给 Agent 的能力里没有 `subagents`，子线程事件在 codex-acp 里是当作会话自己的事件交出去的，声明了原生子会话能力的客户端则要先暂存、建好子会话后再处理一遍，两种都不会漏记或记两次。Codex 可能先给子线程投递初始输入、让它的轮开始，之后父线程才发出带子线程 ID 的派生通知，此时适配器还没有这个子线程的处理器、会把它的通知丢掉：补丁在丢掉之前留下子线程的轮开始与用量（每个线程只留首条与最新一条用量，增量够用），父线程派生通知到了、认下这个子线程时再归到这一轮，只记一次；一直没被认领的线程（如 Codex 自己的审核子线程）不计。回执在父轮的子 Agent 等完后才发；父轮回执发出之后子线程才产生的用量（取消、等待超时后仍在跑的）计入下一份回执，不丢、不重。
- 以错误结束的轮次，其回执不带用量（Coda 对错误回执不采集用量），这一轮已发生的消耗随下一份回执上报，总量对，只是记在下一轮名下。
- 子 Agent 用的模型与父线程不同时（派生时指定了 `model`，`collabAgentToolCall`／`subAgentActivity` 的 `model`），回执带 `breakdown`：父线程一项，子 Agent 的各一项，各项带自己的四项计数；父线程在服务上时（上一段的 `service`、`asked`）子 Agent 的项带同一个 `service` 与自己的 `asked`（线程只在一个服务上运行），否则是 `model`。派生时没指定模型的子 Agent 用父线程的模型，并入父线程那一项；父线程的型号不明（服务的模型没有绑定到，如 `/review` 轮次）时不带 `breakdown`，只带合计。
异步提问被宿主当场拒绝（`decline` 带非空 `_meta.coda.reason`）时，交给 Codex 的是这段文字原文；不带 reason 的 `decline` 与 `cancel` 仍是「用户没有回答「<问题>」」。同步提问（`item/tool/requestUserInput`）由 codex-acp 回 `{ answers: {} }`，拿不到 reason。
