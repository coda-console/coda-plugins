---
name: research-memory
description: 具名研究记忆（OptMem）用法：开场说明要求唤醒时 wake 到 awake，用户指定读写某本具名记忆时按名 list、wake、note、recall、zoom，收到 nap 立刻压缩，摘要压坏用 forget 重建。只在这两种场合用，普通仓不主动调。
---

# 研究记忆

一本**具名记忆**是一份只追加的定宽日志（`LOG.txt`）加一棵按 2 的幂分层的摘要树（`TREE/`），存在**持有它的那台机器**的插件状态目录里，不随仓库提交、没有备份。`wake` 读出「近处逐条原文、远处一行摘要」的全景，总行数落在预算内（预算极小时可能超出几行）。摘要由**你**来写：插件不调用模型，没有后台任务。

名字是 1–64 字节的小写 slug（如 `company-knowledge`），全空间唯一：空间里任意机器上的机主会话按名字读写同一本，插件自己找到持有它的机器。访客会话一律被拒（`forbidden`）。

## 什么时候用

只在两种场合用，别的时候不主动调：

1. **开场要求唤醒**：会话开场说明写着「当前工作区声明了研究记忆」（仓里的 `.coda/memory.json` 声明了名字）。没有这段说明的仓不用记忆。
2. **用户指定**：用户让你读或写某本具名记忆（给了名字，或让你先 `memory_engine_list` 找）。

## 红线

- **子 Agent 红线**：主会话派出的子会话、子 Agent **不得写记忆**，不调用 `memory_engine_note`、`memory_engine_nap`、`memory_engine_forget`。子 Agent 想留下的发现，写进给主会话的汇报里，由主会话决定记不记。
- **不建无主的本**：名字不在当前工作区声明里时，不要靠 `note` 新建；用户要新本就用 `memory_engine_create`。

## 开场：唤醒

调 `memory_engine_wake`，**省略 `name`**，插件按工作区的声明处理：

1. `declared` 为 `false`：这个工作区没有声明记忆，什么都不用做。
2. 声明了一本：直接返回那一本的结果（带 `name`）。
3. 声明了多本：返回 `books`，每本有 `name`、`wakeLines`、`state`。对 `state` 为 `pending` 的逐本调 `memory_engine_wake`，带上它的 `name` 与 `wakeLines`；`deferred` 的这次预算放不下，需要时再单独唤醒。

每一本都读到 `awake` 为 `true`：

- 带 `next` 时把整个 `next` 对象（含 `name`、`part`、`snapshot`、`digest`、`wakeLines`）原样作为下一次 `wake` 的参数。提示翻页期间记忆有变时，只带 `name` 重新 `wake`。
- 带 `blocked` 时某一块还没压缩：先按结果里的 `nap` 用 `memory_engine_nap` 逐块压完，再重新 `wake` 这一本。
- 最后一片可能带 `nap`，收到就立刻压缩（见下）。
- 结果带 `problems` 时，有声明文件没生效（写着相对路径与原因）：转告用户。

读到的行里，`#12 2026-11-29 …` 是第 12 条记忆的原文，`#16-31 …` 是第 16 到 31 条的一行摘要。

## 记：note

工作中有持久价值的新发现或决定，调 `memory_engine_note` 记下一条：

- **带上 `name`**：工作区只声明了一本时可省略；声明了多本或没有声明时必须带。
- **单行精炼**：一行文本，不含换行，不超过 **560 字节**（约 186 个汉字）；太长就精简，不要拆成半截话。
- **附仓内出处**：末尾写在哪份文件里得到或能查到，如 `[docs/design.md]`。
- **只记长期有用的**：结论、取舍的理由、踩过的坑、已排除的方案；不记过程流水、临时状态、能从代码里直接读出的东西。
- **写入时机**：只记已经在默认分支上、或本次改动确定会合入默认分支的结论；对应改动后来放弃了，就追加一条更正。
- 记忆只追加，不能改、不能删。写错了，在后面再记一条更正。
- 名字已在工作区声明、空间里还没有这本时，第一条 `note` 在本机建出它；别的名字须已存在，否则报 `book_not_found`（先 `memory_engine_list` 核对名字，用户要新本再 `memory_engine_create`）。

## 压缩：nap

记忆每凑满一块（2 条、4 条、8 条……），就要把这一块压成一行摘要。任何结果里带 `nap` 提示时，**立刻**调 `memory_engine_nap` 完成它，再做别的事：

1. 读提示里的 `source`、`text`、`limit`：`size ≤ 16` 的块 `source` 是 `raw`，`text` 是原始记忆，每条一行；更大的块 `source` 是 `summaries`，`text` 是左右两半的摘要，共两行。
2. 写出一行能代表这一段的摘要：只保留有长期价值的结论、决定与出处，不要编造，不超过 `limit` 个 UTF-8 字节。
3. 调 `memory_engine_nap`，只传三项：提示里的 `name`、`block`（照抄，如 `0-1`、`16-31`）和你写的 `summary`；不要把整个提示传回。
4. 返回里带下一条 `nap` 就接着压，直到 `done` 为 `true`。块必须按提示的顺序压，压错块会被拒绝并告知正确的块。
5. 也可以只带 `name` 调 `memory_engine_nap` 查询下一个待压缩的块。

`status` 为 `already_settled`（早已压好）或 `raced`（被别的会话抢先）都不是错，什么也没改，继续下一块即可。

## 查：list、recall 与 zoom

- `memory_engine_list`：列出全空间的具名记忆本与持有机；`complete` 为 `false` 时有机器没问到，`next` 作为 `cursor` 翻页。
- `memory_engine_recall`：用正则（JavaScript 语法，不区分大小写）搜一本的全部原文，对整行 `#编号 日期 正文` 匹配，返回最新的若干条。`truncated` 为 `true` 时把正则收窄再查。
- `memory_engine_zoom`：`block` 写 `wake` 里摘要行开头的范围（如 `16-31`），展开成左右两半，逐层下钻直到原文；核对摘要有没有失真就用它。

## 修：forget

摘要压坏了，用 `memory_engine_forget` 丢掉那一块的摘要；由它建出来的所有上层摘要也会一并丢掉，**原始记忆一条不少**。丢完按返回的 `nap` 用 `memory_engine_nap` 重建。`forget` 只能在持有那本的机器上用。

## 几种状态

都没有读写、没有另建副本，把消息转告用户：

- `name_conflict`：同名本在多台机器上各有一本。请用户选定继续用的那台，在其余每台的插件设置 `memory.disabledNames` 里加上这个名字（文件不删），之后重试即收敛。不要自己挑一本接着写。
- `holder_offline`：持有那本的机器此刻连不上，等它上线再试。写入报这个错（`effects` 为 `unknown`）时是否生效未知：上线后先 `wake` 或 `recall` 核对，再决定要不要重记。
- `discovery_incomplete`：还有机器没问到，不能确认那本在哪、有没有，稍后重试。
- `name_disabled`：本机停用了这个名字、空间里又没有别的；告诉用户从 `memory.disabledNames` 删掉即恢复。
- `name_required`：工作区声明了多本或没有声明，调用要带 `name`。
- `recall_too_costly`：别台持有的本上正则在预算内没匹配完，收窄或简化它。

## 不能手工编辑

`LOG.txt` 与 `TREE/` 靠**行尾空格**把每条记录补到固定宽度，位置就是编号，所以**不能手工编辑**。编辑器保存时删去行尾空格后，读日志会报 `store_corrupt`，读摘要会报 `summary_corrupt`，原文件保留。要改摘要走 `forget` 加 `nap`，要补记走 `note`。
