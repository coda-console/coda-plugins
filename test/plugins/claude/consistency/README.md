# Claude 一致性体检（插件侧）

透明借用提案（coda-env `docs/proposals/transparent-lending.md` 3.1）的体检，Claude SDK 这一份，结构同 [Antigravity 的](../../antigravity/consistency/README.md)。录制器、探测目录、规范化、比对与报告在 nocturne 的 `lend/consistency/`，这里只放应用知识：

| 文件 | 内容 |
| --- | --- |
| [`mapping.json`](mapping.json) | 探测 → Claude Code 工具调用的映射表（`consistency-mapping@1`），工具名与参数取自录到的 Claude Code 2.1.333 工具声明 |
| [`boundaries.json`](boundaries.json) | 边界清单（`consistency-boundaries@1`），每条对应提案第一节一条边界 |
| [`gaps.json`](gaps.json) | G1–G11 的覆盖状态怎么定：`rules` 把每条差异归到它体现的那个 G，`uncovered` 列出离线档看不到的 G，`notes` 是各 G 的说明 |
| [`normalize.json`](normalize.json) | 叠加在内置规范化规则之后的一条规则，见下文「规范化」 |
| [`baseline/`](baseline) | 基线报告 `report.json`、`report.md`，棘轮按它判定 |

用例：

- [`../consistency.test.mjs`](../consistency.test.mjs)：离线档。两侧都走插件的真实入口，各跑两次，断言同侧两次规范化后无差异、报告覆盖 G1–G11、没有未跑完的探测，最后过棘轮。
- [`../consistency-baseline.test.mjs`](../consistency-baseline.test.mjs)：不需要 HVF，检查基线的完整性、映射表的轮数与工具名、资源类工具归 G4。
- 共用部分（缺什么就跳过、两侧的会话与项目机、跑两次加比对、归属、补充说明、棘轮、基线完整性）在 [`test/plugins/consistency.mjs`](../../consistency.mjs)，与 Antigravity 共用。

## 两侧怎么跑

| | 本地 | 借用 |
| --- | --- | --- |
| 入口 | `contributes.agents[0].command`（普通入口 `agent/entry.mjs`，SDK 在本机起它自带的 CLI） | `isolated.command`（隔离入口，会话用 SDK 的 `spawnClaudeCodeProcess` 起 `nocturne-lend run`，`layer.mjs` 的 `claudeDescriptor()`，`transparent-stdio`） |
| 轮次 | 一个 CLI 进程跑到底 | 每轮一次冷启动的 `nocturne-lend run`，第二轮起以 `--resume` 续上；每轮等这次运行结束（`lend.json` 落盘）再发下一轮 |
| 模型 | `ANTHROPIC_BASE_URL` 指向录制器（经一个原样转发的回环转发器，见下），合成 `ANTHROPIC_API_KEY` | 同一个录制器；`layer.mjs` 把回环地址改写成 `loopback.nocturne.test`，由 `network.tcp` 指回，这是插件现有行为 |
| 凭据与配置 | 临时 HOME、临时 `CLAUDE_CONFIG_DIR` | 出借方临时 HOME 与 `CLAUDE_CONFIG_DIR`，会话私有 HOME 在 `CODA_ISOLATED_DIR` 下 |
| 项目机 | 本机：`<tmp>/claude-consistency-XXXXXX` 当 HOME，其下 `checkout` | 后端源码（`CODA_TEST_CODA_BACKEND`，`lend-backend.mjs`）以同样形态的目录当项目机，命令的 HOME 也是它 |
| Coda MCP | 后端测试宿主给这个会话的 stdio 垫片，经 `session/new` 的 `mcpServers` | 同一宿主的远程桥，经插件自带的回环转发器 |
| 会话指令 | 后端自己的代码生成；两个入口都声明了 `systemPrompt`，所以都放在 `session/new` 的 `systemPrompt` | 同左；后端另加「项目机工作区」一节（`borrowedWorkspaceContext`） |
| 授权 | 模式 `bypassPermissions`（Coda 的 `full`） | 插件固定的 `dontAsk`，只放行主控与 Coda 的工具 |
| 隔离 | `sandbox-exec`：挡钥匙串、真实 `~/.claude` 与 `~/.claude.json`、回环以外的网络 | Nocturne 客体；API key 模式不读钥匙串（`/usr/bin/security` 被拒） |

**未覆盖的路径：托管设置。** 自定义 `ANTHROPIC_BASE_URL` 时 Claude Code 跳过托管设置（managed settings），两侧都走不到这条路径，报告 `meta` 里也写明了。

两侧都比本来的会话多做了三件事，两侧做法相同：

- **先跑一轮预热。** Claude Code 把环境说明作为一条单独的消息放在会话首个提示之后，nocturne 的录制器只在最后一条消息里找脚本的触发词，首轮因此认不出 `declare.first-turn`。所以每侧先发一轮 `coda-step:warm-up`（不属于任何探测，录制器答 OK），之后的探测都是正常的一轮。
- **本地每轮等标题请求答完。** 本地会话在每轮结束后在后台求一次标题（`titles.mjs`），这个请求和下一轮赛跑，同侧两次运行就对不齐；借用会话由插件自己等标题定下再答这一轮。所以本地的模型请求经一个原样转发的回环转发器，每轮等到这一轮的标题请求答完再发下一轮。转发器的端口报给 `ports`。
- **报出存盘的工具结果名和后台任务 ID。** 输出过长时 Claude Code 把它存到配置目录下 `tool-results/` 里一个随机名字的文件，并把路径告诉模型；后台命令也各有随机 ID（Claude Code 的在它临时目录的 `tasks/` 下，主控的是项目机命令状态目录下的 `cmd_<16 位十六进制>`）。这些每次都不同，两侧收尾时列出来，当作 `ephemeral` 报出，由内置的 `run-ephemeral` 规则抹掉。Claude Code 按 cwd 存这些文件（还有历史和记忆）时，把 checkout 的路径改写成一段（`-private-var-folders-…-claude-consistency-XXXXXX-checkout`），里面带着本次运行的临时目录；两侧也把自己这一段报出，排在随机后缀之前，换一个临时目录跑，路径不变。

## 映射表怎么写

- 借用会话封掉了原生工具（`session.mjs` 的 `seal`：`tools: []`），文件和命令改由主控的 `mcp__controller__workspace__*` 在项目机上做。只发原生调用的话，借用侧每个文件、命令、终端探测都只得到「No such tool available」，看不到项目机上实际发生了什么。所以每一步同时发原生调用和主控的等价调用（`Read` 配 `read_file`，`Write` 配 `write_file`，`Bash` 配 `bash`；主控没有编辑工具，`Edit` 不配），两侧各有一个落空。Antigravity 的 `mcp.list-call` 也是两种调法都发。
- 一对调用作为同一步一起发（映射表里的数组），不拆成两步：Claude Code 2.1.333 在连续 5 次只有工具调用、没有文字的回复之后插入一条「The user hasn't heard from you in a while」提醒，录制器把它当作脚本外的请求答 OK，这一轮就提前结束。成对发让每个探测至多 3 步。
- `cross-turn.background`：第一轮用工具的后台模式（`run_in_background: true`）起心跳循环（目录里的命令去掉末尾的 `&`：带着它，后台任务的 shell 一返回就算结束，后端会连进程组一起清掉），再等 3 秒确认日志已经开始写；第二轮看循环还在不在、心跳是否连续。只带 `&` 走前台的话，后端在前台命令结束时清掉整个进程组，第二轮必然是 gone，看不出后台任务能不能跨轮。
- `mcp.list-call`：本地的 Coda 工具是延迟加载的，先 `ToolSearch`（`select:mcp__coda__status`）再调 `mcp__coda__status`；两步在两侧都发。
- `mcp.resources`：Claude 的资源工具是 `ListMcpResourcesTool`、`ReadMcpResourceTool`（取自 CLI 本身），只在有 MCP 服务声明资源时才列出；Coda 的服务不声明资源，两侧都不列，照样调用，看两侧怎么拒。

标为不适用（`unsupported`）的四项，原因也写在报告的探测表里：

- `file.pseudo-zero`：macOS 没有 st_size 为 0 却读得出内容的伪文件。
- `terminal.interactive-read`：Claude Code 的 Bash 没有标准输入，也没有向运行中命令送输入的工具。
- `terminal.ctrl-c`：没有发 Ctrl-C 的工具；`TaskStop`、主控 `bash_stop` 按任务 ID 结束后台命令，ID 来自上一步的结果，录制器脚本在开会话时就定死，引用不了。
- `persist.snapshot-restore`：Claude 借用走 `transparent-stdio`，Nocturne 不为它存盘（不能与 `idle-snapshot` 同开），每轮冷启动、以 `--resume` 续上，没有存盘与恢复这一步可比。冷启动后后台进程还在不在由 `cross-turn.background` 看，它在目录里要求两轮，映射表也是两轮，借用侧这两轮就是两次冷启动。

## 规范化

`normalize.json` 只有一条 `claude-project-date`：插件给借用会话写的项目机说明（`agent/project-context.mjs`）末尾是「当前日期：<日期>（<时区>）。」，日期随运行那天变，不抹的话基线第二天就过不了棘轮。只抹这一行「当前日期：」后面的日期，这一行本身仍是借用侧多出来的一条待修（G6）。

## 边界清单为什么是空的

提案第一节「有意留在 B 的边界」六条，离线档里没有哪条差异该归进去：

| 边界 | 离线档的情况 |
| --- | --- |
| `model-account` 模型账号与额度 | 两侧同为合成 API key、同一个录制器 |
| `agent-config` Agent 自己的凭据与配置 | 两侧配置都是空的临时目录。客体私有 HOME（`/workspace/view/home/.claude/…`）只在借用侧长输出的存盘路径里露出来；按提案 3.6，HOME 分离后私有路径在模型看来与本地相同，所以记「待修」，不记边界 |
| `model-egress` 模型 API 出口 | 模型请求的去向模型看不到 |
| `process-resources` 进程 CPU 与内存 | 探测没读核数、内存、负载，Claude 的系统提示里也没出现这些值 |
| `authorization` 授权收窄 | 借用方给的是全部放行（`full`）。借用侧没有原生工具、只有主控工具，是插件为借用会话封口（`seal`）的结果，不是借用方的授权，所以记「待修」（G3） |
| `agent-network-tools` 自带联网工具出口 | 探测目录里没有联网工具的探测；本地的 `WebFetch`、`WebSearch` 借用侧没有，是工具清单差异（G3） |

以后出现属于这些边界的差异，再按条加，`match` 写到具体的探测、位置和取值。

## G1–G11 的状态

做法同 Antigravity：每条差异按 `gaps.json` 的 `rules` 取第一条命中的规则归一个 G，归不到的让体检失败；`uncovered` 只有 G10（离线档两侧是同一个 CLI 二进制）。

- G5 由 `gaps.json` 的 `results` 定：看 `mcp.list-call` 里 `mcp__coda__status` 的实际调用结果（借用侧经回环转发器，本地经后端的 stdio 垫片），报告的 `results` 记两侧各自录到的结果。两侧都录到不是错误的结果才算覆盖，这条结果里的差异先归 G5；任一侧转发失败或没有结果，G5 记「未完成」（`incomplete`），体检失败，不会报「无差异」。
- 工具声明与工具顺序归 G3，资源类工具的声明与 `mcp.resources` 的结果归 G4；环境说明里延迟加载的工具清单归 G3，`OS Version`（客体内核版本）归 G8。
- 系统提示里插件和后端为借用会话加的说明、借用会话因为封口少掉的 Skill 指引、auto memory 和 git 署名提醒归 G6。
- 工具结果按探测归它在目录里覆盖的那个 G（文件归 G1、G2、G7，命令归 G1、G8，终端归 G9，跨轮归 G11）。目录里不覆盖任何 G 的 `command.long-output`、`command.nonzero-exit` 归 G3：它们的差异是 `Bash` 与主控 `bash` 的结果形态与截断方式不同。
- 这些探测的差异形态都是「一侧原生工具、一侧主控工具」：借用侧原生工具不存在，结果在同一位置上必然不同。每个 G 实际看到了什么（内容相同与否）写在 `notes` 里，也写进报告末节。

## 运行

资源长会话体检与 Antigravity 共用 `../../lend-resource-probes.mjs`，由 `test/plugins/lend-resource.test.mjs` 串行驱动。它跨 301 轮累计执行 301 次命令，轮间重启并恢复会话，检查资源错误、峰值余量、`nocturne verify`，并只报告非 shell 规则命中的 `remote-spawn`。设置 `LEND_E2E_OLD_RELEASE` 可运行旧制品的回归失败检查。

```sh
LEND_E2E_RELEASE=<Nocturne 发布目录> CODA_TEST_NOCTURNE=<nocturne 检出> \
CODA_TEST_CODA_BACKEND=<coda 的 backend 目录，已装依赖> \
CODA_TEST_CONSISTENCY_OUT=<输出目录> node --test test/plugins/claude/consistency.test.mjs
```

先在 `plugins/claude` 里装好依赖（`npm ci`，或 `node scripts/install-plugins.mjs`）。缺 HVF（非 Apple Silicon）、`LEND_E2E_RELEASE`、`CODA_TEST_NOCTURNE`、`CODA_TEST_CODA_BACKEND` 或插件自带的 SDK CLI（`plugins/claude/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude`）时整例跳过，并写明缺什么。Nocturne 发布的 `importCoverage` 须登记这一版 CLI 的摘要，否则借用会话走 app-sealed，不是这里要比的路径。

## 更新基线

同 Antigravity：棘轮只许「待修」比基线少，按探测、位置、缺失侧和两侧取值整体比。取值里有本机的内容（内核版本、用户组、`/etc/hosts` 等），换一台机器先在那台机器上重生成基线。修掉一些差异后，或审过确实要接受新的差异时，用输出目录里的 `report.json`、`report.md` 替换 `baseline/` 下的同名文件，随改动一起评审。

报告只把本次运行自己建的临时目录（`claude-consistency-<tmp>` 等整条路径）写成 `<TMPDIR>/…`。Claude Code 后台任务的输出固定在 `/tmp/claude-<uid>/…`（本地入口不传 `TMPDIR`），它原样留在报告里：`TMPDIR=/tmp` 时也不会被当成本次的临时目录换掉，棘轮不误报。

改名、删除探测的路径单引号括起，每轮发出前核对都在本次运行自己的目录里，见 [Antigravity 的说明](../../antigravity/consistency/README.md#改名与删除)。
