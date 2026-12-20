# Antigravity 一致性体检（插件侧）

透明借用提案（coda-env `docs/proposals/transparent-lending.md` 3.1）的体检，Antigravity 这一份。录制器、探测目录、规范化、比对与报告在 nocturne 的 `lend/consistency/`（见那里的 README），这里只放应用知识：

| 文件 | 内容 |
| --- | --- |
| [`mapping.json`](mapping.json) | 探测 → agy 工具调用的映射表（`consistency-mapping@1`），最初按录到的 agy 1.5.21 工具声明填写工具名与参数 |
| [`boundaries.json`](boundaries.json) | 边界清单（`consistency-boundaries@1`），每条对应提案第一节一条边界 |
| [`gaps.json`](gaps.json) | G1–G11 的覆盖状态怎么定：`rules` 把每条差异归到它体现的那个 G，`uncovered` 列出离线档看不到的 G，`notes` 是各 G 的说明（写进报告的 `gapNotes` 和 Markdown 末节） |
| [`baseline/`](baseline) | 基线报告 `report.json`、`report.md`，棘轮按它判定 |

用例：

- [`../consistency.test.mjs`](../consistency.test.mjs)：离线档。两侧都走插件的真实入口，各跑两次，断言同侧两次规范化后无差异、报告覆盖 G1–G11、没有未跑完的探测，最后过棘轮。
- [`../consistency-baseline.test.mjs`](../consistency-baseline.test.mjs)：不需要 HVF，检查基线的完整性和棘轮本身。
- 共用部分（缺什么就跳过、两侧的会话与项目机、跑两次加比对、归属、补充说明、棘轮、基线完整性）在 [`test/plugins/consistency.mjs`](../../consistency.mjs)，与 Claude 的体检（[`test/plugins/claude/consistency/`](../../claude/consistency/README.md)）共用。

## 两侧怎么跑

| | 本地 | 借用 |
| --- | --- | --- |
| 入口 | `contributes.agents[0].command`（普通入口，起 `agy acp`） | `isolated.command`（隔离入口，`lend-adapter.mjs` 起 `nocturne-lend`） |
| 模型 | Gemini API Key 模式：临时 HOME 的 `settings.json` 设 `modelProvider: "gemini"`，占位 `GEMINI_API_KEY`，`GOOGLE_GEMINI_BASE_URL` 指向录制器 | 同样的设置经 `CODA_ANTIGRAVITY_TEST_PROFILE` 进客体，模型主机经 `network.tcp` 映射到录制器 |
| 项目机 | 本机：`<tmp>/agy-consistency-XXXXXX` 当 HOME，其下 `checkout` | 后端源码（`CODA_TEST_CODA_BACKEND`，`lend-backend.mjs`）以同样形态的目录当项目机，命令的 HOME 也是它 |
| Coda MCP | 后端测试宿主给这个会话的 stdio 垫片，经 `session/new` 的 `mcpServers` | 同一宿主的远程桥，经 `mcp-forward` 和插件的 `writeMcp` |
| 会话指令 | 后端自己的代码生成，按后端的规则送：Agent 声明了 `systemPrompt` 就放 `session/new`，否则放首条消息 | 同左；借用会话的指令由后端另加「项目机工作区」一节（`borrowedWorkspaceContext`） |
| 授权 | 模式 `full`（插件代答 agy 的权限请求） | agy 带 `--dangerously-skip-permissions`（`layer-policy.json`） |
| 隔离 | `sandbox-exec`：挡钥匙串、真实 `~/.gemini`、回环以外的网络 | Nocturne 客体：`tcpDefault: deny`，占位登录文件，不碰钥匙串 |

## 边界清单为什么是空的

提案第一节「有意留在 B 的边界」六条，离线档里没有哪条差异该归进去，所以清单里一条也没有，而不是写几条匹配不到、或者把差异吞掉的规则：

| 边界 | 离线档的情况 |
| --- | --- |
| `model-account` 模型账号与额度 | 两侧同为 Gemini API Key 模式、同一个录制器，账号与额度相同；账号模式（cloudcode）离线比不了，未覆盖 |
| `agent-config` Agent 自己的凭据与配置 | 两侧 `settings.json` 内容相同。agy 应用数据目录、内置 Skills、artifact 目录的路径不同，原因是客体 HOME 是 `/workspace/view/home`（G7）：按提案 3.6，HOME 分离后私有路径在模型看来就在 `~/.gemini/antigravity-cli`，路径与本地相同，只有内容可以不同。所以这些现在记「待修」，不记边界 |
| `model-egress` 模型 API 出口 | 模型请求的去向模型看不到，请求内容里没有它 |
| `process-resources` 进程 CPU 与内存 | 探测没读核数、内存、负载，agy 的系统提示里也没出现这些值 |
| `authorization` 授权收窄 | 两侧都是全部放行（本地插件代答，借用侧 `--dangerously-skip-permissions`）。借用侧原生工具读不到工作区外，是测试 profile 让隔离入口没请求 project-root 的结果（G1、G2），不是授权造成的 |
| `agent-network-tools` 自带联网工具出口 | 探测目录里没有联网工具的探测；离线档也不让任何一侧出网 |

以后出现属于这些边界的差异，再按条加，`match` 写到具体的探测、位置和取值。

## 运行

资源长会话体检与 Claude 共用 `../../lend-resource-probes.mjs`，由 `test/plugins/lend-resource.test.mjs` 串行驱动。它跨 301 轮累计执行 301 次命令，轮间等待并恢复空闲快照，检查资源错误、峰值余量、`nocturne verify`，并只报告非 shell 规则命中的 `remote-spawn`。设置 `LEND_E2E_OLD_RELEASE` 可运行旧制品的回归失败检查。

```sh
LEND_E2E_RELEASE=<Nocturne b67a928 或更新的正式包目录> CODA_TEST_NOCTURNE=<nocturne 检出> \
CODA_TEST_CODA_BACKEND=<coda 的 backend 目录，已装依赖> CODA_TEST_AGY=<agy 1.6.1 可执行文件路径> \
CODA_TEST_CONSISTENCY_OUT=<输出目录> node --test test/plugins/antigravity/consistency.test.mjs
```

当前基线用 agy 1.6.1 和 Nocturne b67a928 录制，版本以 [`baseline/report.md`](baseline/report.md) 开头的元数据为准。更换 agy 版本时要[重录基线](#更新基线)，否则棘轮会拦下版本变化带来的新增「待修」。

缺 HVF（非 Apple Silicon）、`LEND_E2E_RELEASE`、`CODA_TEST_NOCTURNE`、`CODA_TEST_CODA_BACKEND` 或 agy（默认 `~/.local/bin/agy`）时整例跳过，并写明缺什么。

## G1–G11 的状态

nocturne 的覆盖表按探测归 G：一个探测覆盖几个 G，它的差异就算进每个 G，于是首轮声明里的工具表差异也会让 G10「观察到差异」。插件侧重新定状态，仍用那三种（`same` 无差异、`differs` 观察到差异、`uncovered` 未覆盖）：

- 每条差异按 `gaps.json` 的 `rules` 依次匹配，取第一条，在报告里记为 `gap`。规则键：`probe`（`*` 通配）、`path`（路径模式）、`absent`、`local`、`borrowed`、`either`（正则）、`only`（`line-endings` 只差行尾的 `\r`，`time-zone` 只差时刻的时区后缀）。归不到任何 G 的差异让体检失败，要补规则。
- 一个 G 没有探测跑过，或列在 `uncovered` 里（离线档跑不出它的情形：G5 只有 Claude 有，G10 要两台机器的版本不同），就是未覆盖，这时不许有差异归给它；其余有差异归给它就是观察到差异，没有就是无差异。`gaps.json` 的 `results` 可以指定某个 G 由哪个探测里哪个工具的实际调用结果来证明（Claude 的 G5 用它，Antigravity 没有）：两侧都录到不是错误的结果才算覆盖，这条结果里的差异先归给这个 G；任一侧失败或没有结果记「未完成」（`incomplete`），体检失败。JSON 的 `coverage` 和 Markdown 的两张表都用这一份状态。

## 没跑的探测

映射表里标了 `unsupported` 的四项，原因也写在报告的探测表里：

- `file.pseudo-zero`：macOS 没有 st_size 为 0 却读得出内容的伪文件。
- `command.long-output`：本地 agy 在伪终端里截断 1.4 MB 输出时，截断点附近的字节两次运行不一致，同侧不能稳定重跑；这类差异不该靠规范化抹掉。
- `terminal.interactive-read`、`terminal.ctrl-c`：agy 只能经 `manage_task` 对准后台任务，任务 ID 是 `<会话 ID>/task-<转录步号>`，录制器脚本在开会话时就定死，引用不了上一步的结果；ID 对不上时 `read`、`sleep` 会一直挂着，这一轮结束不了。

## 改名与删除

`file.workspace-rename`、`file.workspace-delete` 的命令写成 `mv -- '<路径>' '<路径>'`、`rm -- '<路径>'`：路径由本次运行的 `${root}` 拼出，整条单引号括起，临时目录带空格也只是一个参数。每一侧的会话把本次自己建的目录报成 `roots`，这两个探测的每一轮发出之前，`guarded` 先核对命令里的每条路径（绝对路径、没有 `.`、`..`，所在目录的真实路径在 `roots` 里），不在就直接失败，命令不会发给 Agent。

## 终端编号

`terminal.tty` 不直接跑 `tty`，跑的是 `(t=$(tty); s=$?; echo "${t%%[0-9]*}"; exit $s)`：只报设备种类（`/dev/ttys`），不报这次分到的伪终端编号；`not a tty`、行尾和退出码照旧。编号随别的终端占用而变，进了基线就会误报，规范化规则也不为它放宽。

## 跨轮探测

`cross-turn.background` 的第二轮看本次运行自己 HOME 下的 `~/consistency-bg.log` 还在不在长（还在长时再看写得是否连续），不按进程名在整机上找，同时跑的另一份体检不会算进来。循环在第一轮里来不来得及写日志有竞态（借用侧命令一返回循环就被结束），所以不比日志写了多少。每一侧收尾时只结束工作目录在本次运行临时目录里的那个循环。

## 更新基线

棘轮只许「待修」比基线少：按探测、位置、缺失侧和两侧取值整体比（同一条差异在别的请求或别的行号上出现不算新的），同一位置换了一个新值也算新增。取值里有本机的内容（内核版本、用户组、`/etc/hosts` 等），换一台机器先在那台机器上重生成基线。修掉一些差异后，或审过确实要接受新的差异时，用输出目录里的 `report.json`、`report.md` 替换 `baseline/` 下的同名文件，随改动一起评审。写出的报告已把本次运行自己建的临时目录（各侧会话报出的 `roots`，按整条路径边界匹配，如 `<TMPDIR>/agy-consistency-<tmp>`）、主机名和用户名换成 `<TMPDIR>/…`、`<hostname>`、`<user>`；系统临时目录里别的路径原样保留，所以换一个 `TMPDIR` 跑，比对和棘轮不受影响。
