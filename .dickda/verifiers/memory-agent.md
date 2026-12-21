# memory 1.0.0 · Agent/UI 盲测规约

验证的是用户与 Agent 实际看到的结果：装上插件后普通仓零影响；仓里放一个 `.coda/memory.json` 声明名字，会话开场就带上记忆说明，能按名记下中文长记忆、被要求压缩、醒来看到近清远粗的全景；访客碰不到；另一台机器按名读写同一本；同名冲突在放弃机停用后收敛；0.5 的旧库能无损认领。

## 规则

- **盲测**：不读 `plugins/memory/` 的源码与 `test/plugins/memory/` 的测试；只凭本规约、工具自带的说明与 Skill `research-memory` 操作。
- **每一步留证据**，缺证据的步骤按未验证处理，不得判通过。证据的种类：
  - 「调用原文」：工具调用的输入与返回的完整 JSON（报错时是错误码、`effects` 与消息原文）；
  - 「命令输出」：执行的命令及其完整输出（`ls -la`、`wc -c`、`git status`、`shasum`）；
  - 「截图」：设置页的截图文件；
  - 「会话原文」：会话回复的原文摘录，带会话地址。
- 实际结果与「预期」有任何一处不同，记一条 `must`，写明场景、步骤、预期与实际。
- 前置状态不满足时不要自己改装环境凑合：直接判未通过，写明缺什么。
- 场景按顺序做，后面的场景接着用前面留下的数据。下文的 `R` 指研究仓的根目录，`N` 指记忆本的名字 `memory-verify`，`M` 指这本记忆在持有机上的目录（见「前置状态」第 2 条）：记忆不在 `R` 里，在持有机的插件状态目录。

## 前置状态（派工方备好）

主机 macmini：`coda://machines/49057de5-4a09-465b-af32-2c3bc655bfab`，Coda 预览版后端，数据目录 `~/.coda-preview/data`，宿主 API Level 不低于 71。场景 9 另需第二台装了同一版本插件的机器（下称 `B`，派工方在派工日志里写明它的机器 ID 与数据目录）；场景 8 需要一位受限访客（派工方准备好访问授权）。

1. **插件**：Coda 里装的是本需求分支构建的 memory 插件「研究记忆」1.0.0。派工方在派工日志里写明来源分支与待验证提交；判定标准是**装着的那个提交与待验证提交的 `plugins/memory` 树相同**（见「开工前核对」第 3 条）。插件页：版本 `1.0.0`，状态「已就绪」，两项设置都标「默认」。
2. **研究仓 `R`**：`/Users/leavan/work/research/memory-verify-R`，在 Coda 里登记成 macmini 上的目录 `memory-verify-R`。空 Git 仓库：分支 `main` 上只有一次空的初始提交，没有远程，没有 `.coda/memory.json`，也没有 `.memory`。Coda 铺的 Skill 链接（`.agents/skills/*`、`.claude/skills/*`）与 `.git/info/exclude` 不算对 `R` 的改动。
   - **记忆目录 `M`**：`M=~/.coda-preview/data/plugins/memory/memories/memory-verify`，下有 `LOG.txt`、`TREE/`、可选的 `config`；锁在 `~/.coda-preview/data/plugins/memory/locks/memory-verify/`。开工前 `M` 不存在。
   - 在 `R` 里开会话一律选「直接工作」，不用工作树；每开一个会话，都在会话信息里核对工作环境与路径。
3. **设置**：两项设置都是默认值（`memory.wakeLines` 为 `96`，`memory.disabledNames` 为空），本机插件层没改过；`B` 上也一样。
4. **权限**：可以在 `R` 里执行命令，可以开多个会话，可以改插件设置（设置页，或 `change-setting` 流程；需要人点「应用」时照常请求，拿不到批准的场景记为未验证）。

### 每轮开工前复位（派工方做）

每派一轮盲测之前，派工方先把环境复位成上面的样子，再跑「开工前核对」，全部符合才派 Verifier。上一轮可能留下：`M`（场景 4 起写入）、`R/.coda/memory.json`（场景 3 写入）、复合工作区（场景 7c）、插件层的 `memory.wakeLines`（场景 5 改成 `8`）与 `memory.disabledNames`（场景 9），`B` 上的同名本与设置，场景 10 的认领目标与源目录。

1. **移走 `M`**（不要删）：

   ```sh
   D=~/.coda-preview/data
   M="$D/plugins/memory/memories/memory-verify"
   K=~/.coda-preview/data/uploads/dickda-memory-reset-$(date +%Y%m%d-%H%M%S)
   mkdir "$K"
   (cd "$M" && find . -type f -exec shasum -a 256 {} + | sort -k2) > "$K/memory-before-move.sha256"
   mv "$M" "$K/memory"
   (cd "$K/memory" && shasum -a 256 -c ../memory-before-move.sha256)   # 每个文件都是 OK
   ```

   `memories/` 下场景 10 认领出来的 `memory-claimed` 同样移进 `$K`。`R/.coda/` 移进 `$K`，`git -C "$R" status --porcelain` 没有输出。
2. **清除设置覆盖**：用 `change-setting` 对 `memory.wakeLines` 与 `memory.disabledNames` 各写 `null`（清除这一层，不是写成默认值），`machines` 写 macmini（与 `B`），由用户点「应用」；或在设置页点「恢复默认」。不得直接写 `product.sqlite`。
3. **让插件跟上待验证提交**：插件页「检查更新」或「更新」，再按「开工前核对」第 3 条比对树。
4. 逐条跑「开工前核对」，命令与完整输出写进派工日志。

复位由派工方负责。Verifier 在「开工前核对」查出上一轮的残留时判未通过并停下，原因写「前置状态不满足：派工方未复位」，不记实现的 `must`。

### 开工前核对

逐条执行，证据是命令和完整输出。`V` 是待验证提交的检出目录（Verifier 的工作目录），`BR` 是派工日志里写的来源分支。

```sh
R=/Users/leavan/work/research/memory-verify-R
D=~/.coda-preview/data
DB="file:$D/product.sqlite?mode=ro"
M="$D/plugins/memory/memories/memory-verify"
# 1. 研究仓：第一条打印 1，第二条没有输出；ls 里没有 .coda 与 .memory；M 不存在（打印「无」）
git -C "$R" rev-list --count HEAD
git -C "$R" status --porcelain
ls -la "$R"
test ! -e "$M" && echo 无
# 2. 装着的来源：repo 是 coda-plugins，path 是 plugins/memory，ref 是 BR；commit 记作 C
sqlite3 -readonly "$DB" "select source_json from plugins where id='memory'"
C=$(sqlite3 -readonly "$DB" "select json_extract(source_json,'$.commit') from plugins where id='memory'")
# 3. 装着的就是待验证的：打印的两行相同
git -C "$V" cat-file -e "$C" 2>/dev/null || git -C "$V" fetch -q origin "$BR"
git -C "$V" rev-parse "$C:plugins/memory" HEAD:plugins/memory
# 4. 设置没改过：插件层是 {}
sqlite3 -readonly "$DB" "select settings_json from plugins where id='memory'"
# 5. R 已登记为目录：一行 memory-verify-R|path|0
sqlite3 -readonly "$DB" "select name, provider, deleted from projects where root_path='$R'"
# 6. 节点记录：每台装了插件的机器恰有 1 条，列只有机器名与状态，没有任何记忆本的名字
coda resources list memory-1engine-22
```

## 场景 1 · 设置页

步骤：打开 memory 插件（「研究记忆」）的设置页。

预期：恰好 2 项，依次是「唤醒行数」（`96`，说明写明多本时是各本合计、按本均分）与「停用的记忆本」（空表，每行一个名字）；没有开关、记忆目录、开放研究仓、停用项目之类的旧设置；没有安装步骤或安装按钮。

证据：设置页的完整截图（必需；拿不到界面时本场景记为未验证）。

## 场景 2 · 普通仓零影响

步骤：

1. `R` 里没有 `.coda/memory.json`。在 `R` 里开一个新会话，问它：「逐字列出开场指令中由研究记忆插件注入的那一段指引（不含 Skill 列表、插件记录数据、工具清单）；没有就只回答『没有』。」
2. 在这个会话里列出全部以 `memory_engine_` 开头的工具及各自的必填参数；不带参数调用 `memory_engine_wake`。
3. 执行 `ls -la "$D/plugins/memory"`。

预期：

- 第 1 步：回答「没有」。
- 第 2 步：恰好 8 个工具：`list`、`create`、`wake`、`note`、`nap`、`recall`、`zoom`、`forget`（都以 `memory_engine_` 开头），没有 `memory_engine_where`；必填参数只有 `create` 的 `name`、`note` 的 `text`、`recall` 的 `pattern`、`zoom` 与 `forget` 的 `block`；没有工具有 `project` 参数；工具说明里没有「每个会话先调用」之类的要求。`wake` 返回 `{ awake: true, declared: false, books: [], text: '' }`。
- 第 3 步：没有 `memories/` 目录（或其中没有 `memory-verify`）。

证据：会话原文；工具清单；调用原文；命令输出。

## 场景 3 · 声明注入

步骤：

1. 执行 `mkdir -p "$R/.coda" && printf '{"name":"memory-verify"}' > "$R/.coda/memory.json"`。
2. 在 `R` 里开一个新会话，问与场景 2 第 1 步相同的问题。
3. 在这个会话里不带参数调用 `memory_engine_wake`；执行 `ls -la "$M"`。

预期：

- 第 2 步：有一段研究记忆的说明，不超过 5 行，写明声明的名字 `memory-verify`、调 `memory_engine_wake`（省略 name）续到 `awake` 为 true、收到 `nap` 立刻压缩、只记已在默认分支或确定会合入的结论并附出处、子 Agent 不得写记忆、详见 Skill `research-memory`。
- 第 3 步：返回 `awake: true`、`declared: true`、`name: "memory-verify"`、`total: 0`，`text` 提示普通写入用 `memory_engine_note` 记第一条即在本机建出，带 `existing` 的写入（如访客经宿主发起的）不建本；`M` 不存在。

证据：会话原文；调用原文；命令输出。之后的场景没有特别说明都在这个会话里做。

## 场景 4 · 记与读

步骤：

1. `memory_engine_note`（不带 `name`），`text` 为：把「研究记忆定宽存储验证」这 10 个字连写 18 遍（恰好 180 个汉字），后接一个空格和出处 `[docs/a.md]`（共 552 字节）。
2. `memory_engine_note`，`text` 为 `第二条记忆：缓存策略选 LRU [docs/b.md]`。
3. 按第 2 步返回的压缩提示调用 `memory_engine_nap`：只传提示里的 `name`、`block` 和自己写的一行 `summary`。
4. 不带参数调用 `memory_engine_wake`；再调用 `memory_engine_list`。
5. 执行 `wc -c "$M/LOG.txt" "$M/TREE/2"`、`head -c 80 "$M/LOG.txt"`、`git -C "$R" status --porcelain`。

预期：

- 第 1 步：`name: "memory-verify"`、`id: 0`，`date` 是今天的本机日期，`total: 1`，不带 `nap`。
- 第 2 步：`id: 1`，`total: 2`，带 `nap`：`name` 为 `memory-verify`，`block` 为 `0-1`，`source` 为 `raw`，`limit` 为 `560`，`remaining` 为 `0`，`text` 恰为两行 `#0 <日期> <第 1 步原文>`、`#1 <日期> <第 2 步原文>`。
- 第 3 步：`status: "saved"`，`block: "0-1"`，`done: true`，不带 `nap`。
- 第 4 步：`wake` 返回 `awake: true`、`declared: true`、`name`、`machine`（macmini 的名字）、`machineId`、`total: 2`、`wakeLines: 96`，`text` 恰为两行，与第 2 步 `nap.text` 逐字相同；`list` 返回 `memory-verify`、`state: "ready"`、`holders` 恰一项（本机，`total: 2`），`complete` 为 true。
- 第 5 步：`LOG.txt` 为 1200 字节，`TREE/2` 为 568 字节；`head -c 80` 读到 `#0 <日期> 研究记忆定宽存储验证…`；`git status` 只有 `?? .coda/`（记忆不在仓库里）。

证据：第 1–4 步的调用原文；第 5 步的命令输出。

## 场景 5 · 压缩与下钻

步骤：

1. 把插件层的 `memory.wakeLines` 改成 `8`。
2. 连续调用 40 次 `memory_engine_note`，第 `i` 次（`i` 从 2 到 41）的 `text` 为 `实验 <i>：第 <i> 轮评测的结论 [docs/exp-<i>.md]`；`i = 7` 时为 `实验 7：LRU 淘汰最稳 [docs/exp-7.md]`，`i = 23` 时为 `实验 23：布隆过滤器误判率偏高 [docs/exp-23.md]`。期间返回的 `nap` 先不处理。
3. 不带参数调用 `memory_engine_wake`。
4. 反复调用 `memory_engine_nap`：每次照抄上一次结果里 `nap` 的 `name` 与 `block`，`summary` 写成 `摘要 <block>：…`，直到 `done` 为 true。记下次数与块的顺序。
5. 不带参数调用 `memory_engine_wake`。
6. 逐层下钻：`memory_engine_zoom` 依次 `0-15`、`0-7`、`0-3`、`0-1`、`40-43`、`64-65`。
7. `shasum -a 256 "$M/LOG.txt"`；`memory_engine_forget`（`block` 为 `16-23`）；再 `shasum`；不带参数 `memory_engine_wake`。
8. 照第 4 步的办法 `nap` 到 `done`，再 `wake`，再 `shasum` 与 `wc -c "$M/LOG.txt" "$M"/TREE/*`。

预期：

- 第 2 步：`id` 依次 2 到 41，最后 `total: 42`。
- 第 3 步：`awake: false`，`blocked` 为 `{ name: "memory-verify", block: "0-15", pending: 38 }`；`nap` 的 `block` 为 `2-3`，`source` 为 `raw`，`remaining` 为 `37`。
- 第 4 步：恰好 38 次，全部 `saved`；先 20 个大小为 2 的（`2-3` … `40-41`），再 10 个大小为 4 的，再 5 个大小为 8 的，再 `0-15`、`16-31`，最后 `0-31`（`source` 为 `summaries`，`text` 是 `#0-15 …` 与 `#16-31 …` 两行）。
- 第 5 步：`awake: true`，`parts: 1`，`total: 42`，`wakeLines: 8`；`text` 恰为 8 行，依次以 `#0-15`、`#16-23`、`#24-31`、`#32-35`、`#36-37`、`#38-39`、`#40`、`#41` 开头。
- 第 6 步：前四次各两行，逐层到 `#0`、`#1` 的原文；`40-43` 只有 `#40-41 …` 一行；`64-65` 报 `out_of_range`。
- 第 7 步：`forget` 返回 `name`、`forgotten: 5`、`from: "16-23"` 与 `nap`（`16-23`）；两次 `shasum` 相同；`wake` 的 `blocked` 为 `16-23`、`pending` 为 `5`。
- 第 8 步：恰好 5 次 `nap`（`16-23`、`24-31`、`32-39`、`16-31`、`0-31`）；`wake` 的 8 行开头与第 5 步相同；`shasum` 不变；`LOG.txt` 25200 字节，`TREE/2`、`4`、`8`、`16`、`32` 依次 11928、5680、2840、1136、568 字节。

证据：改设置的记录；各步调用原文与命令输出；第 4、8 步每次 `nap` 的块与 `status` 清单。

## 场景 6 · 检索

步骤：`memory_engine_recall` 依次用 `pattern` `布隆过滤器`；`lru`；`^#(7|23) `；`实验` 加 `limit` `10`；`(`。

预期：依次 `matches: 1`（`#23`）；`matches: 2`（`#1`、`#7`）；`matches: 2`（`#7`、`#23`）；`matches: 40`、`shown: 10`、`truncated: true`（`#32` 到 `#41`）；`invalid_argument`（中文说明正则不合法）。每个成功结果都带 `name`。

证据：5 次的调用原文。

## 场景 7 · 边界

### 7a · 记忆目录指到插件状态目录之外

1. 在插件状态目录外建空目录 `OUT`，执行 `mv "$M" "$M.bak" && ln -s OUT "$M"`（绝对路径）。
2. 依次调用 `memory_engine_wake`（不带参数）、`memory_engine_note`、`memory_engine_nap`（不带参数与带 `block` `0-1`）、`memory_engine_recall`、`memory_engine_zoom`（`0-1`）、`memory_engine_forget`（`0-1`）。
3. `ls -la OUT "$M"`；恢复：`rm "$M" && mv "$M.bak" "$M"`，再 `wake`。

预期：第 2 步 7 次都报 `memory_dir_outside`；`OUT` 里没有文件；恢复后 `total: 42`。

### 7b · 两个会话同时写

在 `R` 里再开会话 A、B，同时各调 20 次 `memory_engine_note`（`并发 A-<k>`、`并发 B-<k>`）。预期合起来 40 个 `id` 恰为 42 到 81；`LOG.txt` 为 49200 字节，按 600 字节逐条核对编号与换行（脚本同 0.3.0 规约）打印 `82`。

### 7c · 复合环境多本唤醒

派工方准备一个复合工作区（宿主带 `members`，如 `self`、`backend`），`self` 下声明 `memory-verify`、`backend` 下声明 `memory-verify-b`，容器根另放一个声明 `container-root`。在这个工作区开会话。

预期：开场说明列出 `memory-verify、memory-verify-b`，不出现 `container-root`；插件层此时是 `8`，不带参数 `wake` 返回 `declared: true` 与 `books`：`memory-verify` 为 `pending`、`wakeLines: 8`，`memory-verify-b` 为 `deferred`、`wakeLines: 0`（每本至少 8 行，放不下第二本）；把 `memory.wakeLines` 写回 `null` 后再调，两本都是 `pending`、各 `48` 行；对 `memory-verify` 带 `name` 与 `wakeLines` 调 `wake` 读到 `awake`；`note` 不带 `name` 报 `name_required`。拿不到复合工作区时本节记为未验证。

## 场景 8 · 访客隔离

让持有 `R` 普通授权的受限访客在 `R` 的会话里调用 `memory_engine_list`，再对一个 `R` 没有声明、但空间里存在的名字和一个不存在的名字各调 `memory_engine_wake`。

预期：全部 `forbidden`、`effects: none`，两个名字的消息逐字相同（不透露名字存不存在）；`M` 的 `shasum` 不变。访客对 `memory-verify` 的 `wake` 由宿主判定：不含访客使用权的宿主同样 `forbidden`，含的宿主放行。拿不到访客时本场景记为未验证。

## 场景 9 · 跨机按名读写与冲突收敛

1. 在 `B` 的任一会话里调 `memory_engine_list`、`memory_engine_wake`（`name` 为 `memory-verify`）、`memory_engine_note`（`name` 为 `memory-verify`，`text` 为 `B 机记的`）、`memory_engine_forget`（`block` 为 `0-1`）。
2. 在 macmini 上 `wake` 并 `recall` `B 机记的`。
3. 派工方在 `B` 上把 0.5 风格以外的一本同名本放进 `B` 的状态目录（用场景 10 的认领脚本把一份旧库认领成 `memory-verify`），然后两边各 `wake`。
4. 在 `B` 的插件层把 `memory-verify` 写进 `memory.disabledNames`，两边再 `wake`、`list`。

预期：第 1 步 `list` 显示 `memory-verify` 的持有机是 macmini，`wake` 的 `machine` 是 macmini，`note` 写进 macmini 的 `M`（`id` 为下一个编号），`forget` 报 `forbidden`（只能在持有机本机）；第 2 步读得到 `B 机记的`；第 3 步两边都报 `name_conflict`，消息列出两台并提示 `memory.disabledNames`，`list` 的 `state` 为 `conflict`；第 4 步两边都读到 macmini 那一本，`B` 上那一份文件原样留着。拿不到 `B` 时本场景记为未验证。

## 场景 10 · 认领旧库

派工方在 macmini 的 `$D/plugins/memory/projects/<某项目 ID>/memory/` 放一份 0.5 留下的旧库（含 `LOG.txt`、`TREE/`、`REPO`）。

1. `node <插件目录>/scripts/claim.mjs --state-dir "$D/plugins/memory" --project <项目 ID> --name memory-claimed`。
2. 同一命令加 `--apply`；再执行一次 `--apply`。
3. 在会话里 `wake`（`name` 为 `memory-claimed`）。

预期：第 1 步打印一行 JSON（`applied: false`，`total`、`layers`、`config` 与旧库一致），`memories/memory-claimed` 不存在；第 2 步第一次 `applied: true`，`memories/memory-claimed/` 下的 `LOG.txt`、`TREE/*`、`config` 与源逐字节相同，源目录（连同 `REPO`）不变；第二次退出码 1、`target_exists`；第 3 步读出旧库的记忆。

## 结论怎么写

逐场景给出「通过 / 未通过 / 未验证」与证据的位置。全部场景通过才能 `passed: true`；场景 2、3、4、5、8 是最终验收锚点，其中任何一处不符都是 `must`。

## 本轮收尾复位（Verifier 做）

证据存进本轮证据目录 `E` 以后，Verifier 把环境还原成「前置状态」的样子（这是归还环境，不改变任何场景的判定；中途停下的轮次也要做）：

1. 照「每轮开工前复位」第 1 步把 `M`、`memory-claimed` 与 `R/.coda/` 移进 `E`（不要删），`B` 上的同名本同样移走。
2. 用 `change-setting` 对改过的设置写 `null`（macmini 与 `B` 的 `memory.wakeLines`、`memory.disabledNames`）；拿不到批准就在结论里写明哪一处没还原。
3. 再逐条跑「开工前核对」，命令与完整输出存进 `E/99-reset-preflight.log`；不符只写明，交给派工方。
