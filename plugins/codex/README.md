# Codex

Codex Agent：Codex 插件提供的入口运行 codex-acp，报告子 Agent、后台命令与命令的自动审核。资源页的「Codex」显示 Codex 自己的登录与额度；打开设置「多账号」（`codex.multipleAccounts`，默认关）后改为插件管理的多个账号（见下）。

Coda 启动的普通会话关闭 Codex 原生记忆的读取、生成、专用工具和外部记忆导入，也不写共享的 `history.jsonl`。启动和恢复都应用这组设置，包括多账号、切换模型服务后重启的进程和换服务时分叉出的线程。封装和隔离借用沿用私有目录并禁用 `features.memories`。仍保存同一线程的记录供续聊，不删除已有记录，不修改用户配置或 Coda 研究记忆。

实时的上下文压缩（自动或手动）作为 Coda 的「整理上下文」记录显示：开始报 `compaction_update` in_progress、完成报 completed，Coda 据此知道会话压缩过；回合失败或中断、压缩未完成时补报 failed，不再出「Compact conversation」工具卡。恢复会话时，历史里的压缩仍显示为「Compact conversation」工具卡，不上报，免得 Coda 把它当成新的压缩。

**后台命令**（`agent/waits.mjs`）：Codex 没有自己的轮次。codex-acp 报的后台命令（`async_task_spawned`）在这一轮里作为可等待的 `_coda/wait`（`task`），轮正常结束（回复给 Coda 之前）只放行属于这一轮的命令（按所属 prompt 精确归属，前一轮失败或取消留下的不会被后一轮放行）；原生子 Agent 运行中报的命令归该子 Agent 运行，在它 `completed` 时（先于 `done`）放行，`failed`/`cancelled`/`disconnected` 不放行。放行即补发 `awaited: false`（单向），不再卡住派发交回；放行后命令仍在跑，可由 `_coda/wait/stop` 停止，结束时照常上报终态（重复或迟到的终态不重复上报）。取消、出错的回复不放行；轮外才上报的命令（轮末之后、`session/load`、重连）首次即带 `awaited: false`。会话关闭时残留的后台命令在回复 `session/close` 前以 `cancelled` 收尾；进程异常退出时 codex-acp 自己报的 `failed` 照旧，漏报的补 `failed`，stdin 正常关闭则补 `cancelled`。`clock.sleep` 与原生子 Agent 不受影响。

**命令边跑边出**（`agent/output-tail.mjs`，由 `agent/waits.mjs` 接入，普通、封装与借用会话和子 Agent 都走这里）：codex-acp 把运行中的输出一块块放在 `tool_call_update` 的 `_meta.terminal_output_delta` 里，Coda 只读 `content` 与 `rawOutput`。入口按会话和 `toolCallId` 累积，把增量换成 `content` 里一个文本块，内容是到此刻为止的末尾一段（每次都是完整快照，不是增量）；同一帧的其他字段立即照发。第一块立即发，之后同一个工具每秒至多一次，停下来后补发最后一段。末尾至多 16 KiB（含提示），超过时从行首截起（只有一行时不切坏字符），最前面加一行「…（前面的输出跑完后可看）」，`\r` 与颜色码原样保留。转入后台的命令照发，到这个工具的最终一帧为止，不看任务何时结束。最终一帧取消没发的快照，自己没带 `content` 时补 `content: []` 清掉快照，界面回到 `rawOutput` 的完整输出；之后迟到的增量忽略。会话关闭、输入断开或 Codex 进程退出时清掉累积与定时器。这只改给 Coda 看的帧，不影响交给模型的内容。`output-tail.mjs` 不认识 Codex 也不引用别的文件，别的 Agent 插件要用同一套规则时逐字复制一份（插件入口只能用自己目录里的代码）。

**普通会话中 Coda 自己的 MCP 服务器**（由宿主以 `coda` 名称注入，使用源码的 `src/adapters/mcp-shim.mjs` 或正式包的 `dist/role.mjs mcp-shim`，可带 `--root`、`--remote`、`--as-told`、`--no-tool-replay`）在交给 Codex 时多带两项按服务器的设置：`default_tools_approval_mode = "approve"`（工具请求都交到 Coda 自己的权限边界）与 `tool_timeout_sec = 900`。Codex 对单次 MCP 工具调用默认只等 300 秒，到点就报 `timed out awaiting tools/call` 并取消；Coda 的工具里有远程执行，命令最长跑 10 分钟，所以给 Coda 的服务器 15 分钟。用户自己配的其他 MCP 服务器、以及 Codex 配置里本来就有的同名 `coda` 服务器不受影响，沿用它们自己的设置（没设就是 Codex 的 300 秒）。

**会话临时目录可写**：Coda 给会话一个临时目录时（环境变量 `CODA_SESSION_TMP`，绝对路径，`<状态根>/session-tmp/<会话ID>`），它加进 Codex workspace-write 沙箱的可写根，和 Coda 经 ACP 交来的附加目录同样处理（每一轮的沙箱策略与会话配置的 `sandbox_workspace_write.writable_roots`），从别的机器拉下来的文件可以原地改再推回去。只加这个会话自己的目录，不加 `session-tmp/`（别的会话的目录在它下面）；完全放开模式本来就能写，只读的沙箱策略不加；没有这个变量（旧的后端）或不是绝对路径时和以前一样。Codex 的 `TMPDIR` 不改。

**审批模式**：除 codex-acp 自带的 `read-only`（短名「按需审批」）、`agent`（「自动审批」）、`agent-full-access`（「完全访问」）外，入口给它的唯一一张模式表加了第四个 `manual`（「人工审批」）：`approvalPolicy: untrusted`、审批人是用户、workspace-write 沙箱且不开网络（`agent/manual-mode.mjs`，锚点对不上就启动失败）。Codex 要运行不在它可信命令里的命令时，经 ACP 的 `session/request_permission` 交给 Coda 由人答复；会话临时目录同样在它的可写根里。`read-only` 保留给已有会话，它是 `on-request`（由模型自己决定问不问）且允许写工作区，所以不归入 `safe`。清单的 `modes` 因此是 `manual: "manual"`、`auto: "agent"`、`full: "agent-full-access"`、`safe: []`、`default: "full"`，与未指定模式时的启动默认（完全访问）一致。

## 封装会话与好友借用的净室运行时

2.8.3 在隔离运行时记录上区分登录凭据和模型目录状态。凭据来自已选账户、本机登录、API Key 或能列出模型的 Responses 服务。内置模型可见不代表已登录。旧宿主拒收新字段时先保留结算归属，仍拒收才去掉归属。封装和借用都能只用业务 MCP，支持系统提示、图片输入和图片工具结果，冷恢复重新发现工具。

封装和隔离借用共用 `agent/sealed-entry.mjs`，运行锁定版本的 codex-acp 和原生 Codex CLI。支持 macOS（`darwin-arm64`、`darwin-x64`）和 Linux（`linux-arm64`、`linux-x64`，两者均为 musl 构建）。所需原生包不可用或内置模型目录加载失败时，会话启动失败。

- **借用身份**：隔离 HOME 只复制出借机 `${CODEX_HOME:-~/.codex}/installation_id` 中的安装标识，不读取或复制登录凭据。
- **隔离边界**：这是应用和配置层的净室隔离，无 macOS Seatbelt 或额外的操作系统级文件、进程、网络隔离。CLI 使用会话私有的 `HOME`、`CODEX_HOME`、`TMPDIR` 和空工作区，线程只能从这份私有目录列出和恢复。线程和每轮强制只读、从不询问审批。关闭 shell、`apply_patch`、网页搜索、多 Agent、Skills 和项目指令文件（如 `AGENTS.md`）等内置能力。CLI 不加载宿主或项目的 Codex 配置，适配器也拒绝 ACP 的文件、终端和权限请求。
- **模型目录**：从 `codex debug models --bundled` 读取 CLI 内置目录，保留各模型的推理档位和默认值。CLI 0.177.3 内置目录优先使用 GPT‑6.3 Astra，并提供其 Persistent 推理档。按模型 slug 合入 `${CODEX_HOME:-~/.codex}/models_cache.json` 中通过校验的 `service_tiers`、`additional_speed_tiers`。例如，本机缓存已收录的 `ultrafast` 可以在内置目录尚无该档时使用。缓存缺失、无法读取或无效时沿用内置值。运行时为目录关闭原生工具、替换编程提示词，并加入已配置的模型服务的模型。
- **会话指令**：接受 ACP 原生 `systemPrompt` 的 `append` 模式和文本块，兼容历史 `_meta["coda/sessionInstructions"]`。运行时说明和宿主指令作为开发者指令交给 Codex。新建成功后记录内容哈希，恢复沿用线程历史中的指令，仅在内容变化时于下一轮追加并更新哈希。配置关闭 `include_permissions_instructions`，因此模型输入不含 `<permissions instructions>`。
- **原生 MCP**：新会话用 Codex 原生 MCP，封装接宿主交来的 stdio 服务，借用接项目机的 Streamable HTTP 反向工具。宿主授权的服务统一配 `default_tools_approval_mode: "approve"` 和 `tool_timeout_sec: 900`，工具调用由提供方按自己的权限策略审批。冷恢复时用当前服务配置重新发现工具，热恢复时显式卸载已加载线程再重载，以刷新同一服务地址上的工具表。关闭 `incremental_tools`、`incremental_tools_legacy` 和 `incremental_tools_legacy_gcp`，每轮发送当前工具表。Codex 可附带 `list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource` 三个空壳工具。宿主工具服务和借用 router 均拒绝资源方法，因此列表为空，读取不可用。
- **历史工具兼容**：已有落盘动态工具清单的 `dynamicTools` 会话继续走原来的工具发现、调用转发和恢复校验。已保存的工具必须保留，非 `workspace__` 工具定义须一致。`workspace` 服务的 `workspace__` 工具可新增，已有工具只允许调整说明或增加可选参数，仍拒绝新增必填参数。
- **账号与续期**：开启多账号或使用空间托管时，两个运行时都用账号桥取所选账号。否则依次读取本机 `${CODEX_HOME:-~/.codex}/auth.json`、macOS 钥匙串（`Codex Auth` 服务）和宿主的 `OPENAI_API_KEY`。Linux 跳过钥匙串和 `osascript`。macOS 上仅钥匙串条目不存在时继续查环境变量，锁定或拒绝访问会报告状态或退出码。登录交给 app-server 并留在内存中，两轮间切换登录于下一轮生效。ChatGPT 本机登录临近过期或收到续期请求时，用临时净室副本续期，加锁确认原登录未变后只写回新令牌。轮内续期只为当轮已登录的账号进行，防止换账号或同一工作区换用户时混用令牌。会话可在配置的模型服务上使用该服务自己的 Key，Codex 登录只用于自有端点。切换模型服务时重启 app-server 并恢复同一线程，沿用同一私有目录和限制：这里的线程从创建起就绑在同一个 provider 名（`custom-gateway`）上，换服务和换回自己的型号都只换它的地址，不用分叉。所选服务会收到继续对话所需的指令和历史上下文。
- **网络与登录错误**：启动、目录探测和续期以白名单透传大小写形式的 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY`，以及 `SSL_CERT_FILE`、`SSL_CERT_DIR`、`NODE_EXTRA_CA_CERTS`。代理、DNS、TLS 或账号服务暂时不可用等登录故障，在提交轮次前报告 `service_unavailable (not_accepted)`。缺少登录、未选账号或确认登录失效需要重登时报告 `auth_required`。

### 封装会话（`CODA_AGENT_POLICY=packaged`）

清单声明 `"packaged": true`，宿主设 `CODA_AGENT_POLICY=packaged` 时，`agent/entry.mjs` 转到 `agent/packaged-entry.mjs`。未设置时走普通会话入口。其他值（含空字符串）会报错并以退出码 1 结束。

会话私有目录优先用 `CODA_SESSION_TMP/codex-packaged/`（`CODA_SESSION_TMP` 须为绝对路径）。否则有 `CODA_THREAD_ID` 时用插件状态目录下的 `packaged/sessions/<线程 ID 的 SHA-256>/`，无线程 ID 时用退出即删除的进程临时目录。

入口支持会话新建、加载、恢复、列表、关闭和 steering，加载、恢复和关闭须提供 UUID 会话标识。打开会话前校验参数，只接受宿主提供的 stdio MCP 列表。一个进程同时只打开一个会话。新打开的会话成功后才替换原会话，此后针对被替换会话的 prompt 或配置等操作会被拒绝。

### 好友借用隔离运行时（A1）

现行出借仍走 `app-sealed`。Core 不设置 `CODA_CODEX_TEST_LEND`。只有显式设为 `1` 时，`agent/core-isolated-entry.mjs` 才在本进程复用 sealed 的 ACP 入口和锁定的 codex-acp。

Codex 2.12.0 需要 Core 96，旧宿主沿用已发布的兼容版本。Codex 不自带平台包。Core 通过 `coda/agent-sandbox@1` 发现沙箱，向隔离入口与 `sandbox-catalog` 提供核验快照。正式借用只使用内置 MCP，隔离级别保持 `app-sealed`。仅在 `CODA_CODEX_TEST_LEND=1` 时要求已核验、就绪且放行的外部 `lend@1`，不满足就拒绝启动。测试夹具从 `LEND_E2E_RELEASE` 指定的目录提供制品清单并计算摘要。在 Mac 上经 Nocturne 出借需要 Apple 芯片和 macOS 26 以上。入口校验清单和两个可执行文件，子进程运行 `nocturne-lend`，把 codex-acp 的私有协议交给 Nocturne 内的原生 `codex app-server`。

出借描述的 `startupFiles` 列出 Codex 启动时要找的工作区路径：`.git`、`.git/HEAD`、`.codex`、`.codex/config.toml`、`.codex/hooks.json`、`.codex/rules`、`.codex/agents`、`.codex/skills`、`.agents/skills`。运行器据此在客体启动前一次预热。只有 `version --json` 的 `features` 含 `startup-files` 的运行器（2.7.0 起）会收到，发给旧运行器前会去掉，不写进 `requires`。借用配置的 `project_doc_max_bytes` 为 0，CLI 不找 `AGENTS.md`，清单里也不列。清单按锁定的 CLI 0.177.3 实测，升级 CLI 时要重新核对。

Nocturne 测试路和 `app-sealed` 共用借用会话策略。启动和打开线程时都关闭账号插件、apps、MCP apps、内置 skills、记忆、图片生成、多代理、code mode 和启动更新检查。Nocturne 通过 `codex debug models --bundled` 读取锁定 CLI 的内置模型，写入私有 HOME 的 `.codex/model-catalog.json`，用 `model_catalog_json` 指向它，不联网拉取目录。Nocturne 保留原生 shell、补丁和图片读取，审批由 ACP 模式决定。仅 sealed 禁用这些原生工具、固定只读且不请求审批。

测试入口在 `initialize` 的 `agentCapabilities._meta.coda.workspaceAccess` 声明 `provider-mount`，新建、加载、恢复和列出会话都使用运行器报告的实际挂载根，无法对齐时回退到 `/workspace/view/ws`。有项目机环境信息时，开发者指令追加机器、系统、shell 和对齐后的工作区路径。原生文件和命令经挂载与项目机交互，不挂反向 MCP 文件工具。审批沿用所选模式，Nocturne 负责隔离。运行器让 Nocturne 自成进程组，收到停止通知或输入断开时关闭客体输入并回收进程。出借端回收后，下一轮冷启动 codex-acp 和 app-server。`session/load` 和 `session/resume` 沿用原线程 ID，通过 `thread/resume` 从私有 HOME 的 Codex 会话记录接续对话，不插入额外消息。

Nocturne 与 `app-sealed` 共用签入和刷新逻辑。出借机按当前配置使用本机多账号、托管中心本机或托管消费者的所选账号。未启用多账号和托管时，沿用本机 Codex 登录（文件、钥匙串或 API key）。读账号、开始或恢复线程、开始新一轮时重新检查选择。切换在下一轮生效，进行中的刷新仍绑定原账号。账号已删除或不可用时报告原因，托管消费者不会回退到本机登录。

宿主的 codex-acp 通过私有 JSON-RPC 管道调用 `account/login/start`。ChatGPT 登录用 `chatgptAuthTokens` 交付短期访问令牌，API key 登录用 `apiKey`。客体 app-server 的认证存储为 `ephemeral`，HOME 中没有 `auth.json`，Nocturne 只要求 `workspace`。客体请求刷新时，由持有登录的本机账号管理器或托管中心续期并更新正本，refresh token 留在持有端。

未选账号、托管机不可达或拒绝请求时显示具体原因。服务端明确拒绝刷新时显示 `refresh_token_reused`、`refresh_token_expired` 或 `refresh_token_invalidated` 等分类并提示在出借机重新登录。通用 `-32000` 显示「出借的 Codex 认证失败」并保留原始信息。

安装锁定依赖后，在仓库根目录运行 `node --test --test-name-pattern Codex test/plugins/lend.test.mjs test/plugins/lend-e2e.test.mjs`，用临时插件状态目录、假托管中心和本地 HTTPS 服务验证签入、刷新和账号切换。要同时跑 Nocturne 用例，设置 `CODA_CODEX_TEST_LEND=1` 和 `LEND_E2E_RELEASE`（指向平台包发布目录）。用例用 `CODA_CODEX_TEST_MODEL` 和 `CODA_CODEX_TEST_TLS_ROOTS` 指定本地模型与 OAuth 服务及临时根证书，根证书写进客体私有 HOME，由 `SSL_CERT_FILE` 指过去。只使用测试登录。

出借命令在项目机执行，无法读取客体 HOME 中的 shell 快照，因此出借测试入口关闭 `shell_snapshot`。

宿主下限以 `package.json` 的 `engines.coda` 为准（当前 108）。Core 通过清单中的 `agent/core-isolated-entry.mjs` 启动隔离运行时，用 `CODA_ISOLATED_DIR` 和 `CODA_ISOLATED_MCP` 提供隔离目录和项目工具回调。每个隔离会话由 `lib/isolated-session.mjs` 启动内层的 `agent/isolated-entry.mjs`，按授权身份和参与者使用独立目录。A1 首次随 #558 发布，要求 Core 57，#566 起由 Core 托管并将宿主下限升至 61。

- **模型发现**：插件激活时先发布借用运行时，重启时保留已发布的目录。随后在后台临时目录运行 `agent/catalog-probe.mjs`，通过同一目录加载逻辑读取内置模型和速度档，可向已配置服务查询模型。探测无需登录、不开线程、不写模型服务缓存，结束后清理临时目录。成功时回填可见模型、默认模型和推理档位。
- **项目机环境**：仅 `app-sealed` 借用入口关闭 Codex 的 `include_environment_context`。进程和线程仍在私有工作区运行。新建、加载和恢复时，从已授权的 `coda.workspace-files` 初始化答复读取项目机名称、系统、登录 shell、工作区和时区，追加到开发者指令。缺失字段省略，当前日期按项目机时区计算，无时区时使用 UTC 日期且不标时区。该服务不加入模型工具表。
- **借用登录变化**：支持就绪状态的宿主上，凭据或模型目录未就绪时，首次在 30 秒后复查。就绪状态不变时，复查间隔逐次翻倍，最长 10 分钟。就绪状态改变或事件触发复查时，间隔重置为 30 秒。两者都就绪后停止定时复查。设置变化、托管机的账号通知、远程账号池变化和本机账号资源变化仍会触发复查，若发现未就绪则恢复定时复查。复查不领租约、不续期。只有内置模型时沿用已探出的目录，有 Responses 服务时重新查询其模型。状态和目录没变化时不重复发布。
- **凭据探测**。没有可用的 Responses 服务时，多账号和托管模式通过账号桥只读核验所选账号的登录文件、身份和有效期。未选中可用条目时报 `missing`，文件缺失、不可读、身份不符或已进入租约续期窗口（剩余不超过 60 秒）时报 `error`。探测不导入登录、不领租约、不续期。远程模式经现有 `tokens` 流请求 `credentialState`，由托管机核验并只返回状态。旧托管机不支持该请求时按 `error` 处理。
- **反向 MCP 的瞬时故障与开会话失败**：借用 router（`lib/isolated-session.mjs`）转发给项目机的 `initialize`、`notifications/initialized`、`tools/list` 无副作用，遇到转发异常或 HTTP 502/503/504 时在约 5 秒内按 100 ms 起的指数退避重发（环境变量 `CODA_MCP_RETRY_BUDGET_MS` 可改预算，毫秒；在途请求、退避、调用方连接和它所属的开会话共用这些期限，期满只返回最后一次失败的状态码，不带上游正文：原生 CLI 会把收到的内容拼进自己的启动错误，服务端的话不该进去）。原生 MCP 与历史 `dynamicTools` 的发现都走这个 router，因此都有这层重试。`tools/call` 不重发，以免重复执行有副作用的工具。开会话（`session/new`、`session/load`、`session/resume`）一次只处理一个：带字符串或数字请求 ID 的才算，前一个拿到应答之后后一个才协商它的服务；没有请求 ID（或 ID 为 `null`）的不会有人应答，也就不占这个位置，直接忽略。每个 HTTP 请求进来时就归属当时在办的那次开会话：重试耗尽记在它名下（耗尽的服务名），这次开会话收到应答时，还在途的启动重试随之中止，不会把后来的开会话误记成失败。必须同时满足三条，才把这次开会话的错误改成顶层 `data: {code: 'service_unavailable', effects: 'none'}` 交还宿主，宿主可放心重试：这次开会话中有服务的启动请求重试耗尽；错误码是 -32603；错误由适配器标成 `data._meta.coda.mcpUnavailable: {servers}`，且所标的每个服务都在这次耗尽的服务里。适配器（`agent/sealed-adapter.mjs`）只在 app-server 对 `thread/start` 或 `thread/resume` 自己的应答是 `Failed to initialize session: required MCP servers failed to initialize: <服务>: …; …` 时按原生启动失败标出这些服务，只认这次调用配置给 app-server 的服务名，上游正文或链路错误里碰巧长得像 `名: ` 的字样不算服务；历史发现（`agent/isolated-tools.mjs`）只在向某服务的路由发请求时传输失败或收到 502/503/504 才标出该服务，服务自己在 HTTP 200 里返回的 JSON-RPC 错误（如 -32601）不标，错误文案里碰巧有同样的词也不算。登录失败（-32000）、-32601 拒权、-32602 参数错误、自带结构化 `data` 的错误，以及与耗尽的服务无关的其他失败，无论 router 是否重试耗尽，都照原样返回。
- **项目工具与授权**：模型的项目工具来自项目机协商并授权的反向 MCP 服务（例如项目文件读写）。工具在项目机执行并按该项目的策略审批。Friends 验证好友委托身份，Core 在模型调用前按出借方、授权和执行键核对准入、额度及重复执行。被拒的执行有签名的 `not_started` 回执，可用 `runtime-result` 查询。清除会话或撤回授权时结束隔离进程组并移除私有目录。

## 环境设置登录与资源页额度

在「设置 › 环境」选择运行机，展开 Codex，点「登录与账号管理」完成登录、重新登录和账号操作。资源页上的资源类型「Codex」：这台机器上 Codex 自己的登录（本机登录）和它的额度。打开「多账号」时它输出为空，「Codex」里是多账号管理的账号（类型 `accounts`，见下）。

- **来源**：记录命令 `scripts/resource.mjs` 以插件依赖的 Codex CLI（`@openai/codex`，codex-acp 也用它）临时启动 `app-server`，问完即关；
  `CODEX_HOME` 沿用后端的环境（不设就是 `~/.codex`），与 Codex 会话是同一个登录。账号问 `account/read`，额度问 `account/rateLimits/read`，
  令牌由 Codex 自己读取和续期，不经过脚本，也不进输出。凭据只在系统钥匙串里的登录同样认得。
- **显示**：没有登录时输出为空，「Codex」出现在「设置 › 环境 › Codex」里。用 ChatGPT 账号登录时一个资源，名字是账号邮箱（套餐不显示）：
  每个额度窗口一个读数（5 小时、7 天，时刻是重置时间；Codex 给出多组额度时读数名前加额度名，不知道比例的写「—」），
  然后「完全重置 剩余 N 次」（次数以 Codex 给的汇总为准），时刻是最早到期的那一次（没有到期时间的不写），合计至多 8 个读数。
  用 API Key 等别的方式登录时那一行写「不是 ChatGPT 登录，没有额度」。Codex 说登录没有了、过期或无效（认证文件读不了）时那一行写「登录已失效，请重新登录」和 Codex 说的原因，可在环境设置重新登录；别的读不到（网络、超时、服务端出错、Codex 没有给出任何额度窗口或重置次数）命令以非零退出，原因写在标准错误的最后一行，Coda 保留上一份记录，资源页显示「更新失败：原因」。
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
- **按钮**（在「登录与账号管理」里；操作 `act`，`scripts/act.mjs` 在开关打开时按 `{ action, args }` 分派 `select`、`reset`、`remove`）：「切换使用」（先用这个账号核对一次，通过才记下；会话在下一个边界换过去）、
  「使用完全重置」（同本机登录，用这个账号的令牌）、「移除账号」（删掉插件保存的登录；移除的是正在用的，要再选或添加一个）。
- **身份**：知道邮箱的账号带与本机登录同一写法的身份（邮箱与工作区），同一账号在几台上、或与本机登录是同一个时，Coda 的资源页只显示一行。
- **登录**：操作 `sign-in` 运行 `scripts/cli.mjs login`，开关打开时它转给 `scripts/login.mjs`（Codex 的设备码登录，每次在私有目录里，登完核对才保存），设备码的上报与收尾同本机登录（`scripts/device-login.mjs`）。
- **会话**：入口让 codex-acp 经账号桥（`agent/accounts.mjs`）运行 Codex：在开会话、恢复、分叉和每轮开始时问账号管理（`scripts/manager.mjs`）选的是谁。
  选中的 ID 与当前已应用的相同时不读令牌；换到另一个才读这个账号的令牌，经 app-server 的 `chatgptAuthTokens` 登录交给 Codex，再核对 Codex 登上的就是这个账号。
  有轮次在跑时不换，等这一连接上的轮次都结束再换。Codex 要续期时（`account/chatgptAuthTokens/refresh`）入口为这个账号续期后再交；
  Codex 当前的账号不是交过去的那个、或续期后的令牌属于另一个账号，就拒绝。
- **换不过去**：还没选账号、所选账号的登录不可用或 Codex 登上的不是所选账号时，那一轮失败，写「没能换到所选的 Codex 账号 X：原因。去「设置 › 环境 › Codex」重新选择或登录」，
  不用之前的账号发出去。已交了账号时，ACP 自己的登录、登出被拒绝，免得盖掉所选的账号。
- 令牌只走账号桥与 app-server 之间的私有管道，不经 ACP，不进会话记录。连接显式指定了自己的 Codex 程序（`CODEX_PATH`）时不接账号桥。
  交令牌（`chatgptAuthTokens`）是 app-server 的实验接口：升级 codex-acp 或 Codex 时复核登录、`account/read` 的身份核对、续期请求与轮次边界。

## 空间集中托管

设置「账号托管」（`codex.accountHosting`，`local` / `host` / `remote`，默认 `local`）和「指定托管机」（`codex.accountHost`）。一个空间里只让一台机器当托管机（`host`），别的机器设成 `remote`，它们的 Codex 会话用托管机上的账号，不用各自登录。

- **`local`（默认）**：不变。各机器用自己的 Codex 登录，开了「多账号」时用本机管理的账号。
- **`host`（托管机）**：视同开了「多账号」（不用再勾），账号都存在这台机器上。托管机集中登录，独占账号的 `refresh_token`：续期只在这里、按账号串行进行，各机器领到的只是短期 `access_token`。
  资源页统一报额度：「Codex」里是托管机的账号，额度经常驻模块读取并缓存（同一账号的读取合并、Codex 子进程有并发上限，慢查询不挡领令牌），页面上注明「本机托管的账号已向空间共享」；模块没运行（独立运行命令）时退回直接读取。在环境设置切换、添加、移除账号和使用完全重置后，会通知常驻模块清掉缓存、更新托管记录的状态；模块没运行时忽略这条通知。托管机自己的会话也走同一个账号池，与其他机器共用按代续期和并发优先级。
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

**换模型服务**（`agent/threads.mjs`、`agent/providers.mjs`，只管普通会话）：Codex 把线程绑在创建它的 provider 上，换了 provider 就拒绝恢复。所以会话在自己的型号与服务之间换时，下一轮先重启 app-server，再把线程分叉（`thread/fork`）到新的 provider 上，历史、名字和目标都带过去；分叉不带计划模式，由插件补设。两个服务之间换用的是同一个 provider 名，只重启、不分叉。
- **会话号不变**：Coda 和 codex-acp 始终用会话原来的 ID。新线程号只在插件与 app-server 的连接上换算，发出的请求和收到的通知、应答、提问都在这一处换。
- **记录**：会话在哪个线程、哪个服务上，记在插件状态目录的 `threads/<会话ID>.json`，先写临时文件再改名。没换过服务的会话没有这个文件，也不多一次请求。记不下来时这一轮失败，会话留在原线程，下一轮重来。
- **留下的线程**：记录写好后归档（`thread/archive`），不删除，所以 Codex 的线程列表里一个会话只有一条。新线程依赖它，不要手动删。记录丢了时，会话从原线程打开（自动取消归档），只有第一次换服务之前的历史，之后的历史在列表里的那条分叉中。
- **打开会话**：`session/load`、`session/resume` 直接恢复记录里的线程和服务，不分叉。服务已不在设置里时，用一个不会应答的占位地址打开，下一轮再换到所选型号该在的地方。没有记录、线程却在 `custom-gateway` 上的会话（Codex 0.165 及更早换过服务）也这样打开。
- **用量**：分叉出的线程累计量接着原线程算，基准随之清掉重取，每轮仍只报这一轮新用掉的。

**ChatGPT 用量归类**（`agent/usage.mjs`）按手动聊天处理新建和分支会话（`threadSource=user`），普通输入默认用 `turnTrigger=composer`。当前入口无法区分手动输入和走同一入口的自动任务，这些任务也会采用默认值。原生子 Agent 的 `subagent` 标记由 Codex 自己设置，自动标题单独标为 `thread_title`。恢复会话保留原来源，旧会话缺失的来源和历史用量不会回填。

**每轮的用量**（`agent/usage.mjs`）：codex-acp 的回执原本只带 Codex 最近一次模型响应的用量（`last`），一轮调用模型多次时只剩最后一笔，实测少算约 14 倍（长轮可少 200 倍以上）。补丁改为取这一轮内各线程累计量（`total`）的增量，三种回执（正常、命令、取消）都一样：
- 每个线程各记它上次见到的累计量，增量是这次累计减上次；线程第一次出现时基准是 `total − last`，所以恢复后的第一轮不含线程历史。Codex 在线程恢复时会重放一条当前累计量（属于上一次运行的轮次，本进程没见过它的 `turn/started`），这种通知只更新基准、不计数。
- 累计量变小（Codex 在上下文用满时重设计数）时按那一笔响应自己的 `last` 算，不出负数。
- 换算同以前：未缓存输入是 `inputTokens − cachedInputTokens − cacheWriteInputTokens`（缓存读、缓存写都含在 Codex 的输入里），缓存读 `cachedReadTokens`，缓存写 `cachedWriteTokens`（Codex 0.169 起的 `cacheWriteInputTokens`，现在都转发），输出含思考，`thoughtTokens` 是其中的思考部分。上下文占用（`usage_update`）仍取 `last`，没动。
- 这一轮没有增长的回执（`/status` 这类不调用模型的命令）不带 `usage`，不再重复带出上一轮的计数；`/review`、`/goal` 这类发起模型请求的命令照增量算。
- 子 Agent（原生子线程）的用量计入派生它的那一轮：子线程的 `thread/tokenUsage/updated` 以子线程 ID 区分、各自记基准，子线程后来新增的轮也算。记账在 codex-acp 订阅器的通知入口，每条原始事件只经过一次，在按客户端能力分流之前：Coda 现在发给 Agent 的能力里没有 `subagents`，子线程事件在 codex-acp 里是当作会话自己的事件交出去的，声明了原生子会话能力的客户端则要先暂存、建好子会话后再处理一遍，两种都不会漏记或记两次。Codex 可能先给子线程投递初始输入、让它的轮开始，之后父线程才发出带子线程 ID 的派生通知，此时适配器还没有这个子线程的处理器、会把它的通知丢掉：补丁在丢掉之前留下子线程的轮开始与用量（每个线程只留首条与最新一条用量，增量够用），父线程派生通知到了、认下这个子线程时再归到这一轮，只记一次；一直没被认领的线程（如 Codex 自己的审核子线程）不计。回执在父轮的子 Agent 等完后才发；父轮回执发出之后子线程才产生的用量（取消、等待超时后仍在跑的）计入下一份回执，不丢、不重。
- 每笔增量记在用掉它的 UTC 10 分钟时段里：有 `rawResponse/completed`（见下「轮中的实时用量」）时是那次响应结束的时刻，它没说到的部分和没有它的线程用收到增量的时刻。子 Agent 被认领前暂存的通知按当时收到的时刻记。要报的用量全部落在回执所在的时段时，上报内容不带时间，与以前相同。只要有一笔落在别的时段，回执就带 `breakdown`，按型号和时段各一项，`at` 是该时段最后一笔的时刻（ISO 8601）。各项之和始终等于顶层合计，不论带不带时间。带时间的分项里 Codex 自己的型号写 `asked`，和 Coda 记回合数的那一行是同一行。服务里的型号写 `service` 与 `asked`。型号不明时（注入服务上的 `/review`、服务地址认不出）`asked` 写会话所选的型号 ID（Coda 里的那个 ID），和 Coda 记回合数、记不带分项的合计是同一行；子 Agent 有自己型号的写它自己的。写出去的型号名都去掉 NUL、截到 200 字（宿主只收这样的，否则整份用量被丢）；收完是空的当作没给，一项一个名字都没有时，跨时段的写会话所选的型号 ID，没跨时段的整份只报合计。
- 以错误结束的轮次（额度用尽、服务报错、内容被拦）把这一轮已统计的用量写进错误的 `data._meta.coda.usage`，与 `failure` 并列，其他错误数据原样保留。Codex 进程自己退出时，正在等的那一轮同样带上；没有 prompt 在等而还有没报过的用量时，用一个没用过的 `waitId` 直接报一条 `state: 'done'` 的 `_coda/wait` 带上，Coda 只记用量。错误的 `data` 是纯文本时放不进去，用量留给下一份回执，时间照实。报过的不再报。统计出错只写日志，不影响回合的结束、失败分类和重试。
- 子 Agent 用的模型与父线程不同时（派生时指定了 `model`，`collabAgentToolCall`／`subAgentActivity` 的 `model`），回执带 `breakdown`：父线程一项，子 Agent 的各一项，各项带自己的四项计数；父线程在服务上时（上一段的 `service`、`asked`）子 Agent 的项带同一个 `service` 与自己的 `asked`（线程只在一个服务上运行），否则是 `model`（跨时段时是 `asked`，见上）。派生时没指定模型的子 Agent 用父线程的模型，并入父线程那一项；父线程的型号不明（服务的模型没有绑定到，如 `/review` 轮次）又没跨时段时不带 `breakdown`，只带合计。

**轮中的实时用量**（2.15.0 起，`agent/live-usage.mjs`；协议见 Coda 的 docs/agent-protocol.md「实时用量」）：每次收到 `thread/tokenUsage/updated` 后，用 `session/update` 的 `session_info_update` 带 `_meta.coda.liveUsage`，值是这个会话已经用掉、还没随回执、错误或 `_coda/wait` 报出去的总数，与回执读同一份记账，所以子 Agent、恢复时的重放、累计量回落、型号写法和时段都和回执一致；没有就是 `null`。客户端在 `initialize` 里声明 `clientCapabilities._meta.coda.liveUsage`（对象）时才发，没声明时输出与以前逐字节相同。`thread/tokenUsage/updated` 要等那次请求带出的工具全跑完才来（实测 0.177.3），跑十分钟的构建就迟十分钟，所以客户端声明时，新开的线程另要 `rawResponse/completed`（`experimentalRawEvents`，同时用 `optOutNotificationMethods` 不收响应正文）：请求一结束就把那次用的先算进实时的数，正式的累计来了再换成它。回执的数量只认正式的累计，时刻用那次请求结束的时刻。Codex 只在 `thread/start` 认这个开关，恢复的线程（`thread/resume`）仍等工具跑完才报，时刻也是那时。
- 同一会话每秒至多一条，只发最新的总数，最后一次变化一定发出。每交出一批（prompt 有了答复，成败、带不带 `usage` 都算；或发了带 `usage` 的 `_coda/wait`），紧接着再发一条此刻准确的总数或 `null`，不受每秒一条限制，节流里没发的旧数作废。
- 普通、封装和隔离入口都发；隔离入口只把客户端的这一项能力转给 codex-acp，其余能力照旧不转。会话 ID 一律是根会话的。

**提问的补充说明与附件（2.14.0 起）**：异步提问的表单带 `_meta.coda.supplement: { "images": true }`。用户补充的文字（含文件路径）和图片接在答案文字后面，随同一条用户消息交给 Codex，插话和另起 `session/prompt` 两条路都带。当前模型不收图片时（codex-acp 以 `does not support image input` 拒绝），去掉图片块马上重发，路径仍在文字里，答案不丢。计划模式的同步提问（`request_user_input`）的卡片同样声明：补充说明作为 `user_note: …` 放在最后一题的答案里（几道题时注明是对整张卡的补充），图片先插进这一轮、随答案在同一次模型请求里到达。

异步提问被宿主当场拒绝（`decline` 带非空 `_meta.coda.reason`）时，交给 Codex 的是这段文字原文；不带 reason 的 `decline` 与 `cancel` 仍是「用户没有回答「<问题>」」。同步提问被不答且带 reason 时（用户写的和宿主拒绝的都是），Codex 在这次提问的结果里读到 `user_note: <这段文字>`；不带 reason 的不答和取消仍是 `{ answers: {} }`。
