# Pi Agent

把 Pi coding agent（`@earendil-works/pi-coding-agent`）接入 Coda。每个 Coda 会话启动一个 `pi --mode rpc` 子进程，由插件在 Coda 的 ACP JSON-RPC 和 Pi 的 JSONL RPC 之间转换。

## 要求

- 插件优先接管这台机器已有的 Pi：先看 `pi.commandPath`，再看 PATH，以及 npm、Homebrew、Bun、Volta、pnpm、nvm、fnm、asdf 等常见安装位置。
- 没找到可运行的 Pi 时，安装流程用 Coda 自带的 Node/npm 把插件验证过的系列（`@earendil-works/pi-coding-agent@X.Y`，即该系列最新补丁；X.Y 见下面的版本约定）装到用户预期的 `~/.local` npm prefix，入口是 `~/.local/bin/pi`。
- **版本约定**：插件独立发布。验证过的 Pi 系列为 `1.5`，最低支持稳定版 `1.5.2`，由 `agent/pi-command.mjs` 指定。插件升级到 1.6.0 后，npm 仍安装 Pi 1.5 系列的最新补丁。CI 固定验证 devDependency 中的 Pi 1.5.2。
  - 低于最低版本时升级或报错。
  - 更高的次版本或主版本照常使用，setup 会提示「尚未验证」。
- 插件只在缺失或低于最低版本时处理 Pi：缺失或插件管理的安装装验证系列的最新补丁，npm 安装在原 prefix 原地升级，Homebrew、Bun、pnpm 按各自工具给出的版本，无法识别来源的自定义安装升不了，会报错并提示用原来的安装工具升级。没有「跟随最新版」开关（1.5.0 曾有，1.5.1 起移除）：想用新于验证系列的 Pi，等插件跟进新系列；你自己升级 Pi 时插件只提示「尚未验证」，不阻止。
- 自定义脚本、独立下载等无法识别来源的安装，以及显式 `pi.commandPath` 指向的 Pi，会被接管和验证，但插件不会改动它们：显式路径是你自己的选择，低于最低版本时 setup 只会失败并给出指引。要让插件自动升级，请把 `pi.commandPath` 留为 `pi`，让它发现并接管 npm、Homebrew、Bun 或 pnpm 的安装。
- 还要在 Coda 里添加 provider（见下），或在 pi 里完成登录。
- Node 由 Coda 提供（`$CODA_NODE`）。Pi 是独立的本机安装；Pi 1.5.2 只作为开发、CI 与兼容扫描的 devDependency。
- 普通会话直接使用本机 Pi 的配置、登录、扩展与会话目录（`$PI_CODING_AGENT_DIR`，默认 `~/.pi/agent`），插件不复制也不改写它们；Coda 里开的会话也能在 `pi --resume` 里看到。

## 安装

在「设置 › 插件」的商店里选「Pi」安装（npm 包 `@coda-console/pi`，商店里看不到时点「刷新」）。

本插件在 [`coda-console/coda-plugins`](https://github.com/coda-console/coda-plugins) 的 `plugins/pi` 维护，新版本由该仓库的发布流程发布到 npm 的 `@coda-console` 下（见[发布](#发布)）。
历史提交见原仓 [sealiu1997/coda_plugins_pi_agent](https://github.com/sealiu1997/coda_plugins_pi_agent)（已迁入本仓）。

在这台机器上试改请不要用仓库地址，填本机仓库的绝对路径：Coda 只读取已提交的内容，未提交的改动看不到。

## 设置

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `pi.commandPath` | `pi` | 留为 `pi` 时自动接管本机已有 Pi；未安装时使用插件安装到 `~/.local/bin` 的 Pi。填其他命令或绝对路径时强制指定，显式路径不会被静默替换。 |
| `pi.extraArgs` | 空 | 追加到 `pi --mode rpc` 的额外 CLI 参数。 |
| `pi.providers` | 无 | 一行一个 provider：地址、Key（密文）、协议、推理、图片输入、图片模型、上下文长度、最大输出。行名就是 Pi 里的 provider 名（不能带 `/`）。 |

目录或它的父目录里有 `.pi/settings.json` 或 `.pi/extensions` 时，Coda 为那个目录单独读模型列表，改了这些文件就重读；没有的目录共用一次读取。Pi 自己只加载当前目录里的，父目录有时也单独读，是为了两边的列表不混。Pi 只在信任那个目录时加载它们，改了信任后在 Coda 里点「重新读取模型」。

## Provider

在 Coda 的「设置 › 插件 › Pi › Provider」里加一行：在「来源」里选别的插件提供的模型服务（如 CLIProxy 插件填好地址和 Key 后提供的「CLIProxy」），
或者自己填 OpenAI 兼容的地址（如 `https://example.com/v1`）和 Key。填完点「检查可用模型」就能看到这个地址列出哪些模型：地址列声明为 Coda 的模型地址（`coda-model-url`），由 Coda 统一检查，选了来源时检查那个服务。不用手写模型：

- 插件启动 Pi 时带上 `agent/providers.mjs` 扩展，它对每一行请求「地址/models」，把列出的模型注册成这个 provider 的模型；Key 从 Coda 的密文文件读（`CODA_PLUGIN_SECRETS`），不进 `models.json`。各行同时请求，按设置里的先后注册，与谁先回应无关。默认用哪个模型由 Pi 按它自己的规则选，这里的先后可能影响它选中哪个。
- 列表给了上下文长度（OpenRouter 的 `context_length`、vLLM 的 `max_model_len`、llama.cpp 的 `meta.n_ctx_train`）就用它，否则用这一行的「上下文长度」；推理与最大输出取这一行的。
- 刷新：在 Coda 里点「重新读取模型」，Pi 重新启动、重新列。地址暂时连不上时用上次列出的（存在插件状态目录的 `provider-models.json`，含各模型的 `input_modalities` 声明，图片能力按当前设置重算）。
- 与 `~/.pi/agent/models.json` 里的 provider 同名时，以 Coda 这一行为准。
- 需要支持密文、几列表格、模型服务与「检查可用模型」的 Coda（coda-console/coda#1387、#1410）。
- 「图片输入」（`vision`）默认开启，含义是允许发图，但服从模型服务：开启时每个模型按 `/models` 条目里的 `input_modalities` 声明（`["text"]` 为纯文本，不发图；`["text","image"]` 能收图；其他取值按没有声明），没有声明就对该模型启用用户图片输入和工具图片结果。关闭「图片输入」（`vision: false`）则全部模型都不发图。
- 如需限定模型，在「图片模型」（`visionModels`）中填写英文逗号分隔的裸模型 ID，如 `model-a,model-b`，不加来源前缀。运行时也接受字符串数组。去除首尾空白并忽略空项后，若列表非空，只有 ID 精确匹配的模型启用图片能力，即使「图片输入」已关闭也按列表生效。列表为空时按「图片输入」设置生效，再不然按模型服务的声明。

### 模型路由的本机网页 Chat

使用模型路由 0.10.0 或更高版本时，在同一台机器的模型路由设置中将「本机 Gemini 网页来源」设为 Gemini Bridge。本人在空白 Gemini 临时对话点「连接 Coda」后，在普通 Pi 会话重新读取模型，选择 **模型路由 · gemini-web**。若显示未连接，回到模型路由的「路由组」检查网页状态。切换临时对话可能重置网页模型。

使用模型路由 0.10.1、托管 Gemini Bridge 0.2.6 及同版用户脚本或更新版本时，普通 Pi 的「下一轮设置」还可选择 **模型路由 · Gemini 4 Hydrogen、Neon 或 Carbon**。在「推理强度」中选低、中或高。本人连接后，脚本按 Coda 的选择核对网页模型并保持同一轮工具回传的强度。原来的 `gemini-web` 沿用连接时的网页档位。网页不提供目标选项或无法核对时会停下，请检查桥按钮提示。

无需新建 Provider 行。Pi 保留完整服务名前缀供宿主识别机主专用模型，忽略指向该服务的行别名，不在模型缓存、借用和隔离目录中登记。现有「哈基米」直连、Responses 行和默认选择保持原样。该入口只支持文本和工具，消息与工具结果会发往网页。用它对话时跳过自动生成标题，避免额外的网页请求。

从 1.6.7 起，配合模型路由 0.10.2 或更高版本，显式选择后在机主插件状态中按会话保存绑定、模型和档位的指纹。重新打开时仅在绑定和 Pi 实际选择都匹配时恢复。新会话和升级前没有指纹的旧会话不会默认选中 Pi 记住的网页模型。Coda 有明确选择时会重新下发并核对，否则请先选择模型。指纹损坏、绑定变化或模型、档位不符时会停止发送，请先切换到普通模型，再重新选择网页模型和推理强度。切换模型本身不会发送消息。

从 1.6.12 起，配合模型路由 0.10.4 或更高版本，「绑定」指同一台持有机的同一本机网页服务上的同一次来源绑定，不看入口地址里的随机段和端口。清空、换来源、换回原来源，或模型路由读不出、写不进绑定记录，都算换了绑定，要重新选择：

- **恢复会话**：插件更新或网关重启换了入口、绑定没变时，选档照常恢复。1.6.10 及以前写下的指纹认整个入口路径，恢复时入口没换过就改记为认绑定；已经换过的无法核对，需重新选择。指纹改写失败时会话照常加载，按没有指纹的旧会话处理。
- **入口失效时重取**：运行中的 Pi 进程向入口发请求时，只有两种情况能确认请求没进网关：模型路由回「没有这个本机入口」或「本机入口已失效」的 404，或连接被拒。这时经插件模块向 Coda 取当前入口；绑定没变且仍列出同一模型，就把原请求（模型和强度不变）用新入口再发一次，每个请求最多一次，之后直接用新入口。启动时读模型遇到同样情况也换新入口。
- **不重发**：绑定变了照原来的错误报出，要重新选择模型。网关的任何答复、超时、连接中途断开都不重发。模型路由早于 0.10.4 时不自动重取，指纹仍认整个入口路径。

从 1.6.8 起，普通 Pi 仅向已核对的本机网页 Chat 入口发送匿名会话头 `x-session-id`。它由 Pi 会话 UUID 摘要生成，不含原始 ID，也不写入网页消息。即使历史完全相同，不同会话也会分开。没有有效 UUID 时不带头，普通追问会新开临时对话并重发完整历史。升级前已运行的 Pi 会话请关闭后重新打开，让新适配器生效。

从 1.6.9 起，机主明确选择本机 Gemini 网页模型后，**本轮获准的 Coda `mcp__coda__read_thread` 成功返回的完整纯文本会发给 Google**，包括 Pi 在 20,480 字节后省略的中段。托管网页桥按本轮组装后的输入判断长度，超过 32,000 个 UTF-16 码元时可能在内存中生成 TXT 并上传，消耗附件额度。即使随后取消或发送失败，Google 也可能已收到附件。

适配器只核对当前调用的内存结果，不打开 Pi 提示的文件，不重读会话，不改变 Pi 历史或其他模型收到的内容。同一授权下的连续工具回传和追问沿用已核对的全文前缀。切换模型、档位或会话、重新授权、压缩或重启后不能从旧记录恢复全文。来源、结果或历史前缀无法核对，或请求超过网页桥的 16 MiB 上限时，Pi 会提示工具已执行、结果未发送。请勿重复执行，可新开会话继续其他问题。

自动重连只恢复连接，结果不明时请勿重发消息或工具调用。即使 Pi 开启了自动重试，本机网页 Chat 在等待响应或接收回复时遇到连接中断也会停止，避免重复发送。若重启后无法恢复网页模型，Pi 会等你重新选择。改选普通模型后，后续重启不会再为它恢复之前的网页推理强度。

## 隔离会话

插件要求 Coda API 级别 61 或更高。旧宿主拒收能力与就绪状态字段时，插件改发基础记录，本次激活期间沿用该格式。

插件启动和设置改变时，按本机原生 Pi 记录发布 `coda/agent-runtime@1`，探测 CLI 版本与已配置来源的实时目录。模型按 `来源/模型ID` 选择，默认使用首个可用模型。目录中至少一个模型启用图片时才声明图片能力，实际收发图片请选支持图片的模型。凭据状态以能否列出模型为准。

Core 通过 `agent/isolated-entry.mjs` 开启独立的 ACP 会话。工作区、HOME、Pi 配置与会话文件都在 `CODA_ISOLATED_DIR` 内。隔离入口忽略 `pi.extraArgs` 和宿主的登录、配置、上下文文件、扩展、技能与模板。用户输入按原文发送。会话指令的 append 和 replace 均直接替换系统提示词，文本块用空行连接，无指令时使用一句中立提示。

新建和加载时，系统提示词末尾追加已授权的 `coda.workspace-files` 初始化答复中的项目机名称、系统、登录 shell、工作区和当前日期。缺失字段省略，日期按项目机时区计算，无时区时使用 UTC 日期且不标时区。该服务不加入模型工具表。

每次新建或冷恢复都向协商的反向 MCP 服务重新列出工具，按原名注册并重新启动 Pi。重名或与内置工具冲突会拒绝打开会话。没有服务时不开放任何工具。恢复时使用原会话文件和最新授权。

反向 MCP 的初始化通知和取消通知收到 HTTP 成功状态后忽略正文，兼容空正文和 `null`。带 ID 的请求收到 `null` 时会报告响应无效。

发现工具时，连接中断和 HTTP 502、503、504 会触发指数退避重试。发现超时或重试预算耗尽才报告 `service_unavailable`。默认预算为 5 秒，可通过 `CODA_MCP_RETRY_BUDGET_MS` 调整。权限、协议及工具名错误直接返回，工具调用不自动重试。

## 普通会话协议映射

- `systemPrompt` 写入插件状态目录，并通过 `--append-system-prompt` 生效。
- 模型与推理强度映射为 `configOptions`，并转成 Pi 的 `set_model` / `set_thinking_level`。两项各有一个「Pi 默认」（`_meta.coda.default`）：
  取新会话第一次启动时 Pi 自己生效的模型与推理强度，按会话存在插件状态目录的 `defaults/`，重启 Pi、恢复会话后不变；推理强度的默认只在那个模型上提供。
  此前建的会话没有这份记录，不提供「Pi 默认」。
- `agentInfo.version` 报实际运行的 `pi --version`；无法识别或低于最低版本时拒绝启动会话并给出升级指引。
- Pi 只有一个固定的「默认」工作模式（`pi`），对应 Coda 的 `full` 档，跨机隔离会话也使用这一映射。Pi 没有审批模式，工具按 Pi 自己的配置执行。Coda 会记住带模式的会话，供新会话沿用模型和推理强度。
- `mcpServers`（含 Coda 自己的 `coda` 服务器）转成 Pi 的 `mcp.json` 形式，由 `agent/coda-mcp.mjs` 扩展用 `pi.registerMcpServer` 注册、交 Pi 连接；
  配置经插件状态目录里 0600 的文件传递，不进命令行参数与环境变量；`env` 与 `headers` 的值按 Pi 的字面量写法转义（`$` 写成 `$$`，开头的 `!` 写成 `$!`），Pi 不会把它们当命令执行或展开变量。`coda` 服务器的工具直接暴露给模型（`exposure: direct`），其余按 Pi 默认（codemode）。
  `~/.pi/agent/mcp.json` 里有同名服务器时以它为准；不支持 SSE 服务器。
- Pi 的上下文整理（`compaction_start` / `compaction_end` / 摘要重试）映射为 `compaction_update`，失败带原因；Coda 未声明 `session.compaction` 时，失败改为在回复里提示。
- 每轮结束和恢复会话后，用 Pi 的 `get_session_stats` 发 `usage_update`（上下文已用 / 总量、累计费用，按 USD）；刚整理完、Pi 暂无用量时不发。
- 文本、图片与资源输入转成 Pi `prompt`；输出按 `agent_settled` 结束一轮。
- 工具执行、思考流与可用命令映射为 `session/update`。
- 每轮的 Token 用量随这一轮的答复报给 Coda（`result.usage`），失败的轮写在错误的 `data._meta.coda.usage`，见下面「每轮的用量」。
- 会话自动命名：Pi 自己不给会话起名，插件在会话首个正常结束的一轮后，用该会话同款模型起一个不超过 16 字的标题（独立的 `pi --print --no-session` 子进程，不用工具、不进会话、失败静默），经 `set_session_name` 写进 Pi 会话（`pi --resume` 里可见），并随 `session_info_changed` 报给 Coda；用户在 Pi 里手动命名的会话不被覆盖。
- `_session/steering` 映射为 Pi `steer`；空闲时返回 `promptRequired`。
- Pi 扩展的确认、选择和输入请求映射为 ACP 审批或表单。
- 执行失败按 Coda 协议分类：上报额度耗尽（`quota_exhausted`）与临时服务故障（`service_unavailable`，`input: "accepted"`）；短时限流（rate limit）刻意保留为普通错误，不自动重试。

## 每轮的用量

从 1.6.13 起，普通会话和隔离会话都报这一轮新用掉的 Token，成功、失败和用户停止都报；没用掉就不带这个字段。它与 `usage_update` 的上下文占用是两件事。

- **算哪些**：这一轮里 Pi 发出的每次模型请求，各算一次：带工具的多步、Pi 自己重试的、插话后接着跑的、轮内的上下文整理、工具自己调模型的用量（工具结果上的 `usage`），以及轮内的缓存保温。
- **换算**：Pi 的 `input`、`output`、`cacheRead`、`cacheWrite` 对应未缓存输入、输出、缓存读、缓存写。Pi 的 `output` 已含思考量，`thoughtTokens` 只是其中的部分。
- **模型身份**：`asked` 是 Pi 请求的模型 ID。`pi.providers` 里选了「来源」（Coda 的模型服务）的行另带 `service`；自填地址和 Pi 自己的登录只带 `asked`。工具和上下文整理的用量 Pi 不说是哪个模型，分别记在发起调用的模型和会话当前模型上。
- **分项**：一轮用了几个模型时用 `breakdown` 分开，顶层身份是最后一次答复的模型。用量不全在答复时所在的 UTC 10 分钟里时，`breakdown` 各项带 `at`。
- **不报的**：本机网页 Chat 只有估算数，不报。给会话起标题的 `pi --print` 子进程不报。两轮之间的缓存保温不报。上下文整理中途失败的尝试 Pi 不给用量，也就没有。

## 限制

- 不报告 Pi 后台任务、子 Agent 与定时唤醒（`_coda/wait`）。
- 不回放历史；Coda 保存自己的会话展示。
- 对尚未发过提示词、尚无会话文件的 Pi 会话执行 `session/load` 时，会以该 ID 启动一个空会话，Pi 会输出警告日志。
- 取消依赖 Pi 的 `clear_queue` / `abort`；约 10 秒未停止时会终止 Pi 子进程，后续轮次按需重新启动。


## 开发与兼容检查

Node ≥24。都在 `coda-plugins` 仓库根目录运行；插件目录里只放运行要用的文件和 Pi 扫描器，测试在仓库的 `test/plugins/pi/`。

| 命令 | 用途 |
| --- | --- |
| `npm test` | 全仓测试，含 Pi 的单元测试与无需登录、无需真实模型的 fake Pi 端到端测试（`test/plugins/pi/`）；只跑 Pi 的：`node scripts/ci-tests.mjs pi` |
| `node scripts/check-plugins.mjs` | 静态校验各插件的清单（含本插件） |
| `node scripts/check-plugin-runtime.mjs plugins/pi --live` | **人工选择运行**：对本机真实 Pi 跑仓库的运行时检查，可能需要登录并消耗模型额度 |
| `node plugins/pi/scripts/check-pi-compat.mjs` | 扫描本机自动找到的 Pi，核对 CLI/RPC/事件/扩展 API、能力新增与 changelog |
| `node plugins/pi/scripts/check-pi-compat.mjs --pi plugins/pi/node_modules/.bin/pi` | 扫描 devDependency 中锁定的 Pi 1.5.2（先在 `plugins/pi` 里 `npm ci --ignore-scripts`）；CI 跑这一项 |
| `node plugins/pi/scripts/check-pi-compat.mjs --install latest` | 手动探测 Pi 的 latest（临时安装，不动本机 Pi） |

fake Pi 端到端测试（`test/plugins/pi/fake-live.test.mjs`）用仓库的 `scripts/check-plugin-runtime.mjs` 驱动临时插件副本里的原始 `agent/` 文件，只把清单默认 `pi.commandPath` 指向 fake 可执行文件，不改你的设置或 Pi 配置：
握手、系统指令、回合、取消、新进程 `session/load` 恢复与关闭由检查器核对，插话（`_session/steering`）由同一文件里的用例直接核对。fake 也模拟 `--version`、`--help`、系统提示词文件与标题进程，并从 fake 的调用记录断言取消、恢复和插话实际发生，跳过场景不能当作通过。

CI（`.github/workflows/ci.yml`）把 `test/plugins/pi/` 分成单独的 `pi` 组：这一组在 `node scripts/install-plugins.mjs` 之后另在 `plugins/pi` 里 `npm ci --ignore-scripts` 装上开发依赖（锁定的 Pi 1.5.2），跑完测试再扫描这个 Pi，并核对没有改动仓库文件。其他组和 Coda 安装插件时都不装开发依赖。
原仓每日的上游兼容探测没有搬过来；要看 Pi 的 latest 时手动运行上表的 `--install latest`。

Pi 扫描器用法与退出码见 [compat/NOTES.md](compat/NOTES.md)。无 `--accept` 时始终只读仓库基线；候选快照在 JSON 报告里。接受前检查完整报告与 changelog：

```sh
node plugins/pi/scripts/check-pi-compat.mjs --json
node plugins/pi/scripts/check-pi-compat.mjs --pi /absolute/path/to/pi --json
# 完成人工评估后显式更新基线：
node plugins/pi/scripts/check-pi-compat.mjs --accept
```

## Pi 运行时管理

插件不会把 Pi 复制进自己的版本目录。普通会话直接使用机器上的安装和配置，所以 Coda 里的会话、`pi --resume` 与用户自己的 Pi 共用 `~/.pi/agent` 下的登录、模型、扩展和会话。

安装或更新插件、保存插件设置后，Coda 都会运行 `agent/setup.mjs`：

- 已有 Pi 且版本达标：直接使用，不改版本。
- 没有 Pi：安装插件验证过的系列（`@X.Y`，该系列最新补丁）到 `~/.local`。
- 已有 Pi 新于验证过的系列：照常使用，输出「尚未验证」提示，不降级。
- 自动发现的 npm 全局 Pi 低于最低版本：在它原来的 npm prefix 中升级到验证过的系列。Homebrew、Bun、pnpm 无法钉系列，沿用它们各自的做法，装完核对实际启动的 Pi：高于验证系列就提示「尚未验证」，不回滚；低于最低版本或不是受支持的稳定版（预发布版）则失败，同样不回滚。
- 低于最低版本、来源可识别且不是显式 `pi.commandPath` 指定的 Pi，按安装来源升级：
  - npm 全局安装（含 Homebrew 的 Node、nvm、fnm、asdf 下的）与插件安装到 `~/.local` 的：在原 npm prefix 中升级到验证系列的最新补丁（见下面的 stage 与事务）。
  - Homebrew 软件包 `pi-coding-agent`：运行 `brew upgrade pi-coding-agent`，升级到 Homebrew 提供的版本（可能高于验证系列，那就提示「尚未验证」；Homebrew 给出的版本低于最低版本则失败；按 Homebrew 的规则，过旧的依赖如 `node` 会一起升级）。
  - Bun 全局安装：在它的 `BUN_INSTALL` 中运行 `bun add --global @earendil-works/pi-coding-agent@<npm latest>`，装完核对版本，规则同上。
  - pnpm 全局安装：在它的 `PNPM_HOME` 中运行 `pnpm add --global @earendil-works/pi-coding-agent@<npm latest>`，装完核对版本，规则同上。pnpm 11 添加一个包会替换包含它的整个安装组，所以 Pi 与其他工具同组（`pnpm add -g a,b`）时，其他成员按已安装的版本（`file:`、git 等按原写法）一起重装，不会被删掉。构建脚本按用户自己的 pnpm 策略处理：用户批准过的（`allowBuilds`）照常重建，其余仍按 pnpm 默认被拦下，插件不另加 `ignore-scripts`。
  - Homebrew、Bun、pnpm 的安装由它们自己替换，插件不搬动它们管理的文件，也就没有插件自己的回滚：目标版本（Homebrew 提供的，或 npm latest）不是插件支持的稳定版时不更新、直接失败；更新后重新验证实际启动的 Pi，装出的版本低于目标版本、低于最低版本或不是受支持的稳定版也算失败（高于验证系列只提示「尚未验证」）。
- 更新失败时，若重新探测发现已有的 Pi 已达到最低版本，就继续使用它；否则准备环境失败。
- npm 只安装到同一 prefix 下的临时 stage，暂存的 Pi 能运行、不低于目标系列的最新补丁、不是预发布版之后，才由准备环境进程把旧 package 与命令入口移到备份、换入新版本，并再次验证；失败时恢复旧安装。准备环境中途被终止时，仍在运行的 npm 只能写 stage，不会改动正式安装。
- 更新锁是 prefix 下只含一个 `owner-<pid>-<token>` 条目的目录，接管陈旧锁时只重命名那个确切条目，并发回收不会夺走别人新取得的锁。事务清单与插件状态目录里的外部 prefix 记录让命令入口已移走后中断的更新也能在下次准备环境时恢复；恢复失败时准备环境报失败，不按更新前的版本当作仍可用。
- 自定义脚本、独立下载或无法识别安装来源的 Pi：可以接管，但不会覆盖；要让插件自动升级时请改用 npm、Homebrew、Bun 或 pnpm 安装（`pi.commandPath` 留为 `pi`，由插件发现并接管）；显式 `pi.commandPath` 指向的 Pi 同样不会被改动。

Coda 官方 Claude SDK 和 Codex 插件把各自的 SDK/CLI 锁在插件依赖里，更新时在插件页检查和更新整个插件。Pi 插件按你的要求改成管理机器上的 Pi；Pi 插件本体的版本仍由 Coda 插件商店的「检查更新 / 更新」机制管理。更新 Pi 不会主动结束正在运行的会话，新启动的 Pi 进程使用更新后的版本。

## 发布

合进 `coda-plugins` 的 main 后，由仓库的 `.github/workflows/publish.yml`（`scripts/publish-npm.mjs`）把 npm 上还没有的版本发布为 `@coda-console/pi`，发布前跑与 PR 相同的 CI（含上面的 `pi` 组）。

所以发新版就是在 PR 里把 `plugins/pi/package.json` 与 `package-lock.json` 的版本加一（改了 `plugins/pi/` 下任何文件都要加，CI 的 `node scripts/check-versions.mjs` 核对），合并后由发布流程发布。验证新 Pi 版本时，单独更新运行时常量、devDependency 和 `compat/pi-snapshot.json`。

## Pi 1.5 的适配结论

插件 1.5.2 验证了 Pi 1.5.2 的 RPC 与 MCP 配置，Coda 内置 MCP 工具可以继续直接提供给模型。目前最低支持版本为 Pi 1.5.2。详见 [Pi 1.5.2 评估](compat/NOTES.md#pi-152-评估基线-150--152)。

对 1.5.0 的扫描没有确定不兼容项，因此插件版本对齐到 1.5.0。与 RPC 集成相关的几项：

- Z.ai/智谱用量上限（错误码 `1308`）：Pi 1.5 不再把它当临时 429 重试，插件相应把它归为 `quota_exhausted`（此前只有错误文字里带英文额度措辞才会）；其他 429 限流仍是普通错误。
- GPT-6.1 Terra 支持思考 `off`：`get_available_thinking_levels` 返回 `off` 与其余档位，「推理强度」照常列出 `off`，选它即 `set_thinking_level off`，会话中途改档位同理。
- `Usage.cost.totalFromProvider`：Pi 的 `get_session_stats` 只返回一个合计数字 `cost`，不带这个标记，所以 `usage_update` 的 `cost` 与 `_meta.pi` 都不变。
- 其余变更（TUI、扩展更新说明、导出、终端兼容、`PI_SELF_UPDATE_COMMAND`/`selfUpdateCommand`）对 RPC 无影响，未改代码。详见 [compat/NOTES.md](compat/NOTES.md)。

