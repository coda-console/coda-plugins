# 封装助手首次跨根选路联验（coda-env#162）

**按本批候选（backend `9151e52ab`、plugins `7ac740df`，协议 6.79.0 的 `discovery/2`），正式 loader 与发布清单的 friends 工作进程在 D≠C、A≠B 和 D=C、A=B 两种拓扑上都跑通了按需发现：没有启用行时 locate 回空的 Gathered，discover 由 A 判为 `unconfirmed`；A 的机主经原账逐条启用一行后，locate 回 A 签的 Located，discover 回 A 签的列表。提示层已删除：启用、关闭、撤权不向任何网关发东西，A 全程不主动开流。生产已接缝、默认关闭、逐条启用，use 仍关闭。** 隔离回环另验证了 D=C 和 D≠C 两向无授权选路、locate 封套经 B 原样交给候选持有机、discover 由 A 裁决和各跳拒绝路径。按 [coda-env#162](https://github.com/coda-console/coda-env/pull/162) 和协议 6.79.0 的正本，R 的 C 和 P 的 B 分别从本机 friends 工作进程取得已对齐轮次。B 为本次挑战签 GatewayProof，C 核验消费后为本次 Route 签 Selected。它只证明本次选路，不能推出有任何可见助手。未验证实体双机。

## 刀 4：好友提交一题（宿主 API Level 93）

**状态：对宿主 main `4ed7a52b`（coda#3509，API Level 93）整份跨根联验 20 例全过（0 败、0 跳过、0 todo）。提交一题两例在两种拓扑上实测了真实的四跳写入：`apply` → 测试插件写入 → `receipt` 查回（刀 4 ① 没测到的 B1b 这一段）。**

「the friend submits one question over the open session」两例，拓扑同刀 3（四机分离 A≠B、D≠C，与 D=C、A=B）。封装插件 `reader` 换成一个测试插件：它按授权行、代次与请求号保存回执，只认宿主给的协议指纹；写入只收这道题的当前版本和宿主上限内的操作；读题的 `allowed` 取宿主给的 `operations`。刀 3 的侧栏两例改用同一套夹具 `readerWorld()`，它的读题也改成按宿主上限给 `allowed`（Level 93 起为 `['draft', 'submit']`，之前为空）。C 的节点中转多两个测试钩子：`block` 截住发出的请求，`cut` 放行请求、丢掉回来的答复。

| # | 场景 | 实测 |
| --- | --- | --- |
| X1 | `messages` → `apply submit` → `messages` | 读题带 `['draft', 'submit']`；签答 `committed(1)`；再读看到新答案与版本 1；插件只写一次 |
| X2 | B 回到 C 的答复被丢掉 → `receipt` | D 拿不到签答；查回（新请求号、原 `originalId` 与原指纹）答 `committed(2)`，插件仍只写过一次 |
| X3 | 请求在 C 截住，没到 B → `receipt` | 查回答 `unknown`；插件没收到 `apply`，零写入 |
| X4 | 关页再开，同一请求号重发 | 持有机答原来的 `committed(1)`，不新写 |
| X5 | 同一个 R 的两台设备（D 与 C）在同一版本上先后提交（只在 A≠B 拓扑） | 一份 `committed`，一份 `conflict` |
| X6 | 在 A 关入口后提交 | 签回 `forbidden`，零写入 |
| X7 | 持有机是 Level 92（对宿主 `31a8e067` 跑） | 读题 `allowed` 为空；`apply` 签回 `unsupported`，零写入 |
| X8 | B 离线时机主在 A 撤权，B 回来后查回已提交的写入 | 签回 `forbidden` |

**和方案的出入（X2）**。方案写「B 回 `effects: unknown`」。实测 D 收到的是 D 本机宿主对转送失败的通用错误 `409 {"error":{"code":"handler_error","message":"本机处理失败","effects":"unknown"}}`（backend `transport/record-streams.mjs`），不是 C 或 B 给的协议 `Failure` 实体。「可能已写入」这层意思还在，也没有签答送到 D；Mac 把它当作没有可信答复，保留待查写入，只露查回。用例按实际形状断言，并在上面注明。

**判红**。在临时提交里故意改坏夹具条件，只跑提交两例（`--test-name-pattern='friend submits'`），都按预期失败，复原后通过：

- X2 不切断答复（A≠B）：D 拿到 200，「an answer cut between B and C reached D」失败；
- X3 不在 C 截住（A=B）：请求照常 200；
- X4 换新请求号重发（A≠B）：得到 `conflict`，不是原 `committed(1)`；
- X6 写入前不关入口（A=B）：得到 `committed(3)`，不是 `forbidden`；
- X8 B 离线时不撤权（A≠B）：查回得到 `committed(4)`，不是 `forbidden`；
- X1 插件不给可写操作（A=B）：`allowed` 为空，与 `['draft', 'submit']` 不等；
- X5 第二台设备先重读版本（A≠B）：得到 `committed(4)`，不是 `conflict`；
- X7 把 Level 92 的断言放到 93 的持有机上（A=B）：`allowed` 为 `['draft', 'submit']`，不为空。

**复跑**：命令同下文刀 3 一节的「复跑」，`COMMIT` 取 `4ed7a52b`（X7 另取 `31a8e067`）。

**本档案没跑的**：宿主自带的四机用例；worker 在写入中被杀、视图注销后查回等持有机层用例（B13、B14，在宿主 `packaged-use-submit` 里）；Mac 端在 WKWebView 里点小蛋 0.1.6 页面的提交（真机验收）。

## 刀 3：使用流与好友侧栏（friends 0.45.2，协议 6.81.0）

**状态：②（coda#3505）、③（coda#3508）合并后，对宿主 main `31a8e067`（API Level 92）整份 18 例全过，使用流与好友侧栏在两种拓扑上都是实测。**

使用流在正式 loader 两例里，好友侧栏另有两例，拓扑都是四机分离（A≠B、D≠C，另有 P 的第二台持有机 X）与 D=C、A=B，C、B、A 跑发布清单的 friends 工作进程。

- **归档宿主有使用流**（有 `backend/src/application/packaged-use.mjs`，即刀 3 ②）：
  - A 的原目录里放一个本人会话：一条本人输入，加一个已结束的回合，回合里有一条工具和一条 `channel: 'answer'` 的助手回答。只有已结束回合里的最终回答才给好友，写法同宿主四机用例。
  - D 对 Located 过的 A 发完整档 `list`、`open` 和两次 `refresh`（`waitMs: 0`），逐个核 A 的签名、受众与代次。
  - 投影只含本人输入与助手回答；`views` 为空，因为夹具插件没有登记带 `transact` 的视图。
  - 两次 `refresh` 之间再追加一问一答（同样落在已结束的回合里），第二次只拿到这两条。
  - `create`、`send` 和 ③ 之前的 `view-open` 都由 A 签回 `unsupported`，会话里不多一条。
  - 机主关闭这一行后，好友对已开会话的下一次 `refresh` 由 A 签回 `forbidden`。这就是 Mac 每 5 秒刷新时看到的「半途关入口」。
- **归档宿主没有使用流**：D 的 `start-use` 不回 200，各入口都没有使用档，与此前一致。
- **好友侧栏（③，API Level 92，「the friend sidebar over the open session」两例）**：封装所属插件 `reader` 绑定 A 上一个仓库的分支，跑在登记的基线 worker 里；模块登记扫码侧栏 `side`（`in: side`）和带 `transact` 的好友视图 `restricted`。好友的请求与会话一样经 D→C→B→A 四跳。
  - 用例 1：好友 `open` 只给 `restricted`；好友对 `side` 的 `view-open` 签回 `not_found`。同一个人在 A 上扫码进来，经普通实例路由能开 `side`，开 `restricted` 回 403。
  - `view-open` → `asset` → `messages` → `view-close`：资产恰是入口 HTML 和它按内容引用的 JS、CSS，同目录未被引用的文件签回 `not_found`；三份字节都与摘要相符。普通实例路由拿着好友实例 ID 也被拒（403）。`messages` 给那一题，`allowed` 为空。`view-close` 后实例消失，再读题或读资产都签回 `not_found`。插件的 `open` 从没为好友页调用过，`transact` 只读过一次，扫码访客的 `side` 页照常在。
  - 读题期间关入口：在宿主的 `readPackaged` 返回后、签答前由账本关掉这一行（同管理入口的写法）。D 收到不签名的 `unconfirmed`，不交付已读到的题；实例被清掉；重新开入口后，旧实例 ID 签回 `not_found`。
  - 机主经管理入口关入口：实例立即清掉，好友对旧实例的下一次读题签回 `forbidden`。
- **新旧混装**：C 或 B 跑 6.72 旧协议时，「legacy worker … cannot enable discovery」三例证明发现就会失败，到不了使用。6.79/6.80 与 6.81 线上格式相同，本档案没有单独装 6.79 的网关。宿主没有侧栏（Level 92 之前）时，使用流一例里 `view-open` 签回 `unsupported`，侧栏两例跳过。Mac 收到不签名的失败显示「不可确认」，收到签名的 `unsupported` 或本机 404 显示「需升级」（coda-client `FriendPackagedChecks.swift`）。

**夹具跟进**。宿主清理第一步（coda#3501）删了 `accessGrants.preparePackaged`，本档案不再观察它；此前对 main 归档跑，15 例在建机时就失败。② 把转送与入站处理按流名泛化，隔离装配改为显式传 `forward-discovery`、`incoming-discovery`；main 上多传的参数不起作用。

### 复跑

从插件仓根用 Node 24 和 zsh 运行，`BACKEND` 是 backend Git 仓根，`COMMIT` 是要验的宿主提交。安装方式同下文「当前交付归档复跑」，这里只跑跨根文件。

```sh
(
  set -eo pipefail
  d=$(mktemp -d)
  trap 'chmod -R u+w "$d" && rm -r -- "${d:?}"' EXIT
  mkdir "$d/run" "$d/legacy"
  git -C "$BACKEND" archive "$COMMIT" backend | tar -x -C "$d"
  git archive fda5873e2ee205003dc23585b6d49b0474459072 plugins/friends/package.json plugins/friends/package-lock.json |
    tar -x -C "$d/legacy" --strip-components=2
  git archive HEAD package.json package-lock.json plugins/friends test | tar -x -C "$d/run"
  cp "$d/run/package.json" "$d/run/package-lock.json" "$d/"
  for dir in "$d" "$d/legacy" "$d/backend" "$d/run" "$d/run/plugins/friends"; do
    (cd "$dir" && npm ci --ignore-scripts --no-audit --no-fund)
  done
  chmod -R a-w "$d/node_modules" "$d/backend"
  cd "$d/run"
  CODA_PACKAGED_ARCHIVE="$d" TMPDIR=/tmp node --test --test-timeout=280000 test/plugins/friends/packaged-cross-root.mjs
)
```

### 结果

Node 24.21.0，按上面的命令跑。

- **宿主 main `31a8e067`（② coda#3505 → `88da5a17`，③ coda#3508，API Level 92）**，plugins 本批提交：18 例 18 过、0 败、0 todo，退出 0。使用流两例、侧栏两例都走到了宿主的真实使用入口。
- **断言能判红**：故意改坏夹具条件、只跑侧栏两例（`--test-name-pattern='friend sidebar'`），都按预期失败，复原后通过。
  - 读题期间不关入口（A≠B）：D 拿到 200，「an answer read under a closed entry was delivered」失败。
  - 入口页不引用脚本（A=B）：资产清单只剩 HTML，与三项不等。
  - `side` 不写 `in: side`（A≠B）：扫码开 `side` 回 403（「这不是你的会话或草稿旁的视图」）。
  - 插件对好友读题给出 `allowed: ['submit']`（A=B）：宿主签回 `unavailable`，与那一题不等。
- 早先未合并时的结果：宿主 `7eb9fe110`（没有使用流）16 过 2 todo；② 候选 `7869fe85c` 16 过 2 todo。
- **本档案没跑的**：宿主自带的四机用例（加载本批 friends 原样模块）；装 6.79 协议的网关；worker 重启、插件换版本、关轮让好友实例失效，以及 60 秒租期（这几项由宿主的 `packaged-use-side`、`packaged-production` 用例覆盖）；Mac 上 WKWebView 渲染受限页（真机验收）。

## 复现

### 当前交付归档复跑

从插件仓根用 Node 24 和 zsh 运行。`BACKEND` 指向含本批 backend 候选提交 `9151e52ab`（删除提示层、改为按需发现）的 backend Git 仓根。仓根测试、friends 和归档 backend 各自按锁安装 npm 正式包 `@coda-console/protocol@6.79.0`。只取插件起点的两个清单文件在独立目录安装历史对照 6.72.0，不运行旧插件代码。

```sh
(
  set -eo pipefail
  d=$(mktemp -d)
  trap 'chmod -R u+w "$d" && rm -r -- "${d:?}"' EXIT
  mkdir "$d/run" "$d/legacy"
  git -C "$BACKEND" archive 9151e52abd09bc8eafe5f0c6858b25ce58f19201 backend | tar -x -C "$d"
  git archive fda5873e2ee205003dc23585b6d49b0474459072 plugins/friends/package.json plugins/friends/package-lock.json |
    tar -x -C "$d/legacy" --strip-components=2
  git archive HEAD package.json package-lock.json plugins/friends test | tar -x -C "$d/run"
  cp "$d/run/package.json" "$d/run/package-lock.json" "$d/"
  for dir in "$d" "$d/legacy" "$d/backend" "$d/run" "$d/run/plugins/friends"; do
    (cd "$dir" && npm ci --ignore-scripts --no-audit --no-fund)
  done
  chmod -R a-w "$d/node_modules" "$d/backend"
  cd "$d/run"
  export CODA_PACKAGED_ARCHIVE="$d" TMPDIR=/tmp
  node --test --test-timeout=280000 test/plugins/friends/packaged-cross-root.mjs
  node --import ./test/coda-view-loader.mjs --test test/plugins/friends/{packaged-address,packaged-receiver,gateway,outbox,main,friends,friend-graph,friend-graph-sync,session-read,route-startup}.test.mjs
  node --import ./test/coda-view-loader.mjs --test --test-name-pattern='scan|QR code|封装助手' test/plugins/friends/view-page.test.mjs
  (cd "$d/backend" && node test/runner.mjs --test-name-pattern='ordinary scan' test/access-grants.test.mjs)
  # 宿主自带的四机用例加载本次 friends 原样模块。
  mkdir -p "$d/plugins/friends"
  cp -R plugins/friends/{lib,main.mjs,packaged.mjs,package.json} "$d/plugins/friends/"
  (cd "$d/backend" && CODA_TEST_PACKAGED_PROTOCOL="$d/node_modules/@coda-console/protocol" CODA_TEST_PACKAGED_PLUGINS="$d" \
    node test/runner.mjs --test-name-pattern='native start-discovery relays the original Forward|mutual discovery from a native route to the provider|discovery route from native D|holder management sends no discovery traffic' test/friend-four-machine.test.mjs)
  (cd "$d/backend" && CODA_TEST_PACKAGED_PROTOCOL="$d/node_modules/@coda-console/protocol" \
    node test/runner.mjs --test-name-pattern='holder|a delegation, a bare request' test/packaged-ingress.test.mjs)
  # 另开向量副本，只有这里额外导出 graphSync。
  v="$d/vectors"
  mkdir -p "$v/plugins/friends" "$v/test/plugins/friends"
  cp -R "$d/backend" "$v/"
  chmod -R u+w "$v"
  cp -R plugins/friends/{lib,main.mjs,packaged.mjs,package.json} "$v/plugins/friends/"
  printf '\nexport { graphSync };\n' >> "$v/plugins/friends/main.mjs"
  cp -R "$v/plugins/friends" "$v/plugins/receiver"
  cp test/plugins/friends/packaged-discovery.mjs "$v/test/plugins/friends/"
  (cd "$v" && node --test test/plugins/friends/packaged-discovery.mjs)
)
```

**装配边界**。仓根、friends 和归档 backend 都按锁从 npm 解析 6.79.0。正式 loader 两例在四台（D≠C、A≠B，另有 P 的第二台持有机 X）与两台（D=C、A=B）上都用归档 backend 的正式 loader，C、B、A、X 跑发布清单的 friends 工作进程，宿主的成员证书、持续来历、好友轮次、目录读取和持有机核账全用生产来源，没有替身。夹具只有合成身份、状态层节点和 A 上的封装 Agent 插件。其余各例仍是隔离装配，用来锁住单跳拒绝路径。

**结果**。Node 24.21.0，按上述命令一次跑完，退出 0，各段均无失败和跳过。

- **独立进程跨根**。全文件 16 例全过。正式 loader 两种拓扑：默认关闭时 locate 回空的 Gathered、discover 由 A 判为 `unconfirmed`（A 都受理了一次）；A 的机主用 R 签的请求开不了，用 P 签、带 A 自己图谱里的双签事实开一行后，locate 当场回 A 签的 Located（机钥与证书即 A 的），discover 回该行的授权 ID、代次与展示名。A≠B 时 X 没有任何行：每次 locate 都问到 X（X 的 accept-discovery 各进一次），X 从不出现在 Gathered 里；指名 X 的 discover 回 `unconfirmed`，正文里没有 X 的机钥；以 X 为 B 的 locate、discover 在到达 X 之前被拒，X 不消费证明。冷切排空：A 关闸时 manage 开行被拒、原账不变；B 转送中的 locate 停在 A 时关 B 的闸，`waitDrained` 300 毫秒内未排空，新的 locate 在转送任何东西之前被拒，放行后原 locate 写完 200、带 1 份 Located，随后 `waitDrained` 与 `stillClear` 才是 `{ ok: true }`。杀掉 A 的插件宿主进程（不改任何记录），A≠B 时恢复前 locate 已不返回 A；下一代清掉上一代留下的网关记录、重新登记后，A 照常签 Located，原账修订不变。锁定模型暂时从目录消失时 A 不签、discover 为 `unconfirmed`，模型恢复后不经其他事件照常签。同一 locate、discover 重放均被拒，不再到 A。D 入口拒绝别的根签的人证和篡改签名的请求。关闭这一行后 locate 回空、discover 为 `unconfirmed`。整例 A 的 `crossing.openStream` 与好友 `openStream` 均为 0 次。不装 friends 的持有机：机主开行回 403 与「本机未安装 friends，暂时无法开启好友封装授权」，原账不写、零开流。独立工作进程那例：D 的 discover 封套经 C、B 原样到 A，A 解码的正是 C 发出的字节，按本机机钥消费后无行可签，D 收到 409 `unconfirmed`；封禁 D、关轮时 A 在消费前拒绝，无行时在消费后拒绝，对 D 都是 `unconfirmed`。隔离环境的 locate 到 B 后 `checkArrival` 通过、B 不消费证明，本空间没有候选持有机，D 收到空的 Gathered。登记的五流中只有 `select` 进处理逻辑（无证据报 `forbidden`），其余四条报 `unsupported`。地址候选的取消由探针监听信号判断：Node 24 下未被监听的组合信号只惰性读源，轮次信号被回收后会一直读到未取消。
- **宿主四机（本批 backend 候选）**。定向 7 例全过。B=A 与 A≠B 两种拓扑的按需发现：locate 与 discover 都以原封套到 A，A 按本机机钥消费、只对开着的行签答，B 不消费；B 首次遇到 A 时以 provider 角色向 A 的 `select` 互认一次，此后不再；同一 R 的第二个 locate 在第一个等 A 时回 `limit`，A 收不到；重放只得到空的 Gathered 或 `unconfirmed`；封禁 D、断流、写回前封 D、登记换代、篡改 Gathered 均按原边界处理。持有机管理计数两例：启用、关闭、撤权、换证、目录变化、关轮以及把时钟推过数小时，A、B 的跨机开流、好友开流、工作进程交接、证明消费均为 0，由封装模块排下的定时器为 0。
- **持有机入口**。packaged-ingress 定向 12 例全过，含新增的 A 只对开着的行签 Located。
- **两端向量**。packaged-discovery 14 例全过，含 B 的登记不接手任何发现：locate、discover 封套与退役样本在四条非 select 流上一律 `unsupported`，在 select 上即使带入站证据也 `forbidden`。
- **其余**。好友定向 231 例、页面扫码与封装助手定向 32 例、ordinary scan 1 例全过。仅 C 旧、仅 B 旧、双旧三组仍用历史锁 6.72.0，登记报 unsupported。

### 宿主 52714793 归档复跑（历史，生产发现试点第一段 discovery/1）

从插件仓根用 Node 24 和 zsh 运行。`BACKEND` 指向含**本批 backend 候选**提交 `52714793f`（生产发现试点第一段与三轮评审修复）的 backend Git 仓根（合并时会变成 squash 提交）。仓根测试、friends 和归档 backend 各自按锁安装 npm 正式包 `@coda-console/protocol@6.78.0`。只取插件起点的两个清单文件在独立目录安装历史对照 6.72.0，不运行旧插件代码。

```sh
(
  set -eo pipefail
  d=$(mktemp -d)
  trap 'chmod -R u+w "$d" && rm -r -- "${d:?}"' EXIT
  mkdir "$d/run" "$d/legacy"
  git -C "$BACKEND" archive 52714793f5042f9856746af58d1a8255b33b0f06 backend | tar -x -C "$d"
  git archive fda5873e2ee205003dc23585b6d49b0474459072 plugins/friends/package.json plugins/friends/package-lock.json |
    tar -x -C "$d/legacy" --strip-components=2
  git archive HEAD package.json package-lock.json plugins/friends test | tar -x -C "$d/run"
  cp "$d/run/package.json" "$d/run/package-lock.json" "$d/"
  for dir in "$d" "$d/legacy" "$d/backend" "$d/run" "$d/run/plugins/friends"; do
    (cd "$dir" && npm ci --ignore-scripts --no-audit --no-fund)
  done
  chmod -R a-w "$d/node_modules" "$d/backend"
  cd "$d/run"
  export CODA_PACKAGED_ARCHIVE="$d" TMPDIR=/tmp
  node --test --test-timeout=280000 test/plugins/friends/packaged-cross-root.mjs
  node --import ./test/coda-view-loader.mjs --test test/plugins/friends/{packaged-address,packaged-receiver,gateway,outbox,main,friends,friend-graph,friend-graph-sync,session-read,route-startup}.test.mjs
  node --import ./test/coda-view-loader.mjs --test --test-name-pattern='scan|QR code|封装助手' test/plugins/friends/view-page.test.mjs
  (cd "$d/backend" && node test/runner.mjs --test-name-pattern='ordinary scan' test/access-grants.test.mjs)
  # 宿主自带的四机用例加载本次 friends 原样模块。
  mkdir -p "$d/plugins/friends"
  cp -R plugins/friends/{lib,main.mjs,packaged.mjs,package.json} "$d/plugins/friends/"
  (cd "$d/backend" && CODA_TEST_PACKAGED_PROTOCOL="$d/node_modules/@coda-console/protocol" CODA_TEST_PACKAGED_PLUGINS="$d" \
    node test/runner.mjs --test-name-pattern='native start-discovery relays the original Forward|mutual discovery from a native route to the provider|discovery route from native D|provider hint after same-root select|holder renews provider hints' test/friend-four-machine.test.mjs)
  (cd "$d/backend" && CODA_TEST_PACKAGED_PROTOCOL="$d/node_modules/@coda-console/protocol" \
    node test/runner.mjs --test-name-pattern='holder|a delegation, a bare request' test/packaged-ingress.test.mjs)
  # 另开向量副本，只有这里额外导出 graphSync。
  v="$d/vectors"
  mkdir -p "$v/plugins/friends" "$v/test/plugins/friends"
  cp -R "$d/backend" "$v/"
  chmod -R u+w "$v"
  cp -R plugins/friends/{lib,main.mjs,packaged.mjs,package.json} "$v/plugins/friends/"
  printf '\nexport { graphSync };\n' >> "$v/plugins/friends/main.mjs"
  cp -R "$v/plugins/friends" "$v/plugins/receiver"
  cp test/plugins/friends/packaged-discovery.mjs "$v/test/plugins/friends/"
  (cd "$v" && node --test test/plugins/friends/packaged-discovery.mjs)
)
```

**装配边界**。仓根、friends 和归档 backend 都按锁从 npm 解析 6.78.0。跨根文件末尾两例「production loader and shipped workers」在四台（D≠C、A≠B）与两台（D=C、A=B）上都用归档 backend 的正式 loader（`test/application.mjs` 的 `start`），C、B、A 跑发布清单的 friends 工作进程（独立插件进程、SQLite、HTTP 与好友隧道），宿主的成员证书、持续来历、好友轮次、提示交接、目录读取与签答回调全用生产来源，没有替身。夹具只有合成身份、状态层节点和 A 上的封装 Agent 插件。其余各例仍是隔离装配（`isolatedLoader` 与宿主字段替身），用来锁住单跳拒绝路径。

**结果**。Node 24.21.0，按上述命令一次跑完，退出 0，各段均无失败和跳过。

- **独立进程跨根**。全文件 16 例全过，其中正式 loader 三例：两种拓扑各一，另有不装 friends 的持有机一例（机主开行回 403 forbidden 与「本机未安装 friends，暂时无法开启好友封装授权」，原账不写、不发提示）。拓扑两例：D≠C、A≠B 与 D=C、A=B 各一。两种拓扑都先验证默认关闭：没有启用行时 locate 回签名的空集，没有提示的 discover 不到 A（A 的 `acceptDiscovery` 零调用）。A 的机主用 R 签的请求开不了；用 P 签、带 A 自己图谱里的双签事实开一行后，D 经 C、B 定位到 A 的那条提示，locate 前后 A 零调用。discover 回该行的授权 ID、代次与展示名，A 恰好受理 1 次。A≠B 时持续续租下 B 的维护关闸：续租前后 `busyCount`、`drainCount` 为 0，`activityEpoch`、`lastActiveAt` 不动；关闸后再来一次续租，`waitDrained` 与 `stillClear` 仍是 `{ ok: true }`。冷切排空：A 关闸时 manage 开行被拒，原账修订不变，重开后照常开行；A≠B 时让 B 签答 locate 停在插件复读处再关 B 的闸，`waitDrained` 300 毫秒内回 `drain_timeout`（`drainCount` 1），关闸后新到的 locate 在消费证明前被拒，放行后原 locate 写完 200、带 1 条提示，随后 `waitDrained` 与 `stillClear` 才是 `{ ok: true }`。提示交接按 B 宿主的明确事件断言：首个提示交接在 B 宿主被拉长 300 毫秒，定位等交接完成后再严格验签与候选；撤回同样等撤回交接完成。A≠B 时 A 把同一份签名提示再交一次，B 只回执、保留原租期，随后 locate 与 discover 都成功；B 已签答的 locate 延到一次同证续租之后才交回、A 受理 discover 前先来一次续租，两者都照常完成，答复期限不晚于所带提示；续租交接在 B 的 worker 收下后、宿主读回执前被切断（只切携带这份注入提示的交接，恰好一次），worker 改列的新提示仍在原租期上，随后 locate 与 discover 都成功。A、B、C 各宿主都先等到读到本轮次再严格断言。锁定模型从目录暂时消失时提示撤回、原账修订不变，目录恢复后不经其他事件重新报出。A≠B 时另起一台 P 的网关 X（未绑 R、无对齐轮次）：A 的提示交到 X，X 的处理器以 forbidden 拒绝登记；以 X 为 B 的 locate、discover 在到达 X 之前被拒，X 不读请求、不消费证明、不签答，A 零受理。杀掉 A 的插件宿主进程（不改任何记录），A≠B 时 A 的轮次随之结束、立即向 B 撤回提示，worker 恢复前 locate 已不返回 A；再停一次并把结束任期的撤回卡在同根挑战、等 B 接纳恢复后的新 offer 才放行，B 上的新提示仍在，locate 仍返回 A；下一代清掉上一代留下的网关记录、重新登记，D 再次定位到同一条提示，A 原账修订不变。同一 locate、discover 重放均被拒，不再到 A。D 入口拒绝别的根签的人证和篡改签名的请求。四台的 `start-use` 都不存在。关闭这一行后提示撤回，locate 回空集，discover 不再到 A。其余 13 例同上一批。
- **宿主四机（本批 backend 候选）**。8 例全过。宿主来源改由宿主对象字段注入，A=B 时持有机自己的提示经 `deliverLocal` 交登记。C 同时绑着 P 的两台机器、两台都发布了地址且轮次对齐时，route 不再被拒，连续两次都选机器公钥较小的那台并完成互认；目标暂缺期间持有机撤回提示，目录恢复即重报。另有两处：A≠B 时 A 的持有记录同 ID 重建、版本已变而通知未到，B 的 locate 与 discover 均被拒，A 零业务；同根选路途中 D 另出示一张续签证书，在途的 select 被拒。
- **持有机入口**。packaged-ingress 定向 11 例全过。
- **两端向量**。packaged-discovery 27 例全过。夹具先撤下 activate 按宿主证据做的登记，再换成本夹具交证据的登记。覆盖轮次交接的绑定代次与整份快照分帧（400 对、每份声明 8 个端点的量级，每行在 1 MiB 内），以及提示答复的租期说明：首次 held、重复 none、同证续租 renewed 且不结束原交接，撤回才结束。
- **其余**。好友定向 245 例、页面扫码与封装助手定向 32 例、ordinary scan 1 例全过。仅 C 旧、仅 B 旧、双旧三组仍用历史锁 6.72.0，登记报 unsupported。

### 宿主 c723e537 归档复跑（历史，第 4 刀）


从插件仓根用 Node 24 和 zsh 运行。`BACKEND` 指向含**本批 backend 候选**提交 `c723e537`（第 4 刀，含两轮评审修复）的 backend Git 仓根（合并时会变成 squash 提交）。仓根测试、friends 和归档 backend 各自按锁安装 npm 正式包 `@coda-console/protocol@6.78.0`。只取插件起点的两个清单文件在独立目录安装历史对照 6.72.0，不运行旧插件代码。

```sh
(
  set -eo pipefail
  d=$(mktemp -d)
  trap 'chmod -R u+w "$d" && rm -r -- "${d:?}"' EXIT
  mkdir "$d/run" "$d/legacy"
  git -C "$BACKEND" archive c723e537b066f9a3959e54baae0ddebcd9586866 backend | tar -x -C "$d"
  git archive fda5873e2ee205003dc23585b6d49b0474459072 plugins/friends/package.json plugins/friends/package-lock.json |
    tar -x -C "$d/legacy" --strip-components=2
  git archive HEAD package.json package-lock.json plugins/friends test | tar -x -C "$d/run"
  cp "$d/run/package.json" "$d/run/package-lock.json" "$d/"
  for dir in "$d" "$d/legacy" "$d/backend" "$d/run" "$d/run/plugins/friends"; do
    (cd "$dir" && npm ci --ignore-scripts --no-audit --no-fund)
  done
  chmod -R a-w "$d/node_modules" "$d/backend"
  cd "$d/run"
  export CODA_PACKAGED_ARCHIVE="$d" TMPDIR=/tmp
  node --test --test-timeout=30000 test/plugins/friends/packaged-cross-root.mjs
  node --import ./test/coda-view-loader.mjs --test test/plugins/friends/{packaged-address,packaged-receiver,gateway,outbox,main,friends,friend-graph,friend-graph-sync,session-read,route-startup}.test.mjs
  node --import ./test/coda-view-loader.mjs --test --test-name-pattern='scan|QR code|封装助手' test/plugins/friends/view-page.test.mjs
  (cd "$d/backend" && node test/runner.mjs --test-name-pattern='ordinary scan' test/access-grants.test.mjs)
  # 宿主自带的四机用例加载本次 friends 原样模块。
  mkdir -p "$d/plugins/friends"
  cp -R plugins/friends/{lib,main.mjs,packaged.mjs,package.json} "$d/plugins/friends/"
  (cd "$d/backend" && CODA_TEST_PACKAGED_PROTOCOL="$d/node_modules/@coda-console/protocol" CODA_TEST_PACKAGED_PLUGINS="$d" \
    node test/runner.mjs --test-name-pattern='native start-discovery relays the original Forward|mutual discovery from a native route to the provider|discovery route from native D|provider hint after same-root select|holder renews provider hints' test/friend-four-machine.test.mjs)
  (cd "$d/backend" && CODA_TEST_PACKAGED_PROTOCOL="$d/node_modules/@coda-console/protocol" \
    node test/runner.mjs --test-name-pattern='holder|a delegation, a bare request' test/packaged-ingress.test.mjs)
  # 另开向量副本，只有这里额外导出 graphSync。
  v="$d/vectors"
  mkdir -p "$v/plugins/friends" "$v/test/plugins/friends"
  cp -R "$d/backend" "$v/"
  chmod -R u+w "$v"
  cp -R plugins/friends/{lib,main.mjs,packaged.mjs,package.json} "$v/plugins/friends/"
  printf '\nexport { graphSync };\n' >> "$v/plugins/friends/main.mjs"
  cp -R "$v/plugins/friends" "$v/plugins/receiver"
  cp test/plugins/friends/packaged-discovery.mjs "$v/test/plugins/friends/"
  (cd "$v" && node --test test/plugins/friends/packaged-discovery.mjs)
)
```

**装配边界**。仓根、friends 和归档 backend 都按锁从 npm 解析 6.78.0。C、B 使用实际插件工作进程、SQLite 和 HTTP。A 是原生持有机，没有 friends 工作进程。回环节点、成员监视、双端安装核实以及本机轮次与取消交接由隔离夹具提供。宿主四机里 B 的提示目录与 locate 交接由夹具直连本批 friends 的同进程登记实例。独立进程跨根里 B 的处理器在另一进程，宿主拿不到它的提示目录：夹具按 A 真签的一条提示供 B 定向 discover，locate 在 B 用 `checkArrival` 核过并消费证明后停在未接通的交接上，D 收到 B 的 `unsupported` Failure。

**结果**。Node 24.21.0，按上述命令一次跑完，退出 0，各段均无失败和跳过。

- **独立进程跨根**。全文件 13 例全过。D 发起的 discover 封套经 C、B 宿主原样中转到 A，返回 200；B 开流前核过 A 的提示 1 次，A 解码的正是 C 发出的字节，`checkRelay` 拒绝路径照旧。locate 封套到 B 后 `checkArrival` 通过、证明按 (audience=b, proofId) 消费 1 次，不进 `checkIncoming`，D 收到 501 与 `unsupported` Failure，A 与工作进程零业务。同一已认证好友通道上投 R 直签的裸 Request，B 在 `checkIncoming` 前回 `not_found`。登记的六流中 `select`、`hint`、`incoming-discovery` 无宿主证据报 `forbidden`，其余三条报 `unsupported`。发布清单与隔离清单都拿不到持有机 `coda/packaged-access@1` 的任何流。
- **宿主四机（本批 backend 候选）**。8 例全过：两向互认选路、D 的 route、封套分机（D≠C、B≠A）与 B=A（含 D=C）各 1 例、提示登记与原账续租 3 例。两种拓扑都跑通「原账开启 → A 登记提示 → B 签回 locate → D 独立发 discover → A 查原账」，断言 C→B、B→A 是原封套字节，locate 对 A 零业务开流，无提示、错受众或错轮次的 discover 零开流。另覆盖签答前撤回、开流前与读回包时租约失效、写完前失效，同进程、并发与跨连接重放在披露或开流前被拒、篡改 locate 答复被拒，有效提示达 17 条时（插件列举或宿主复核）D 收到 B 的 `limit` Failure；B 已封 D 时在消费证明前拒绝，签答中途或写回前封 D 同样中止；直投 B 的重放外层看到 `replay`；D、C、B 各入口的完整档报文都回 `unsupported`。
- **持有机入口**。packaged-ingress 定向 11 例全过，夹具全为 discovery/1，完整档的 discover 封套回 `unsupported`，其余结论同上一批：旧委托头、委托路径、裸请求、混合头与带流来历的封套均在 `checkRelay`、持久消费与查账前报 `not_found`。
- **两端向量**。packaged-discovery 23 例全过：在上一批之外新增 B 用真实协议终结 locate 封套并签答（空集与有效提示），以及错受众、错轮次、篡改请求或 Owner、证书不符、未消费、缺签答能力时零签答。
- **其余**。好友定向 245 例（含 locate 签答交接同步撤回提示的回归）、页面扫码与封装助手定向 32 例、ordinary scan 1 例全过。仅 C 旧、仅 B 旧、双旧三组仍用历史锁 6.72.0，登记报 unsupported。

### 宿主 bb31f88f 归档复跑（历史，第 3 刀）

以下为第 4 刀前的复跑记录。插件 `edcd4c03`（coda-plugins#723）、宿主候选 `bb31f88f`（合并为 coda#3486 的 `924f53e96`）、协议 6.77.0。须在该插件提交的检出上复跑，命令中的 `HEAD` 即指该提交。

从插件仓根用 Node 24 和 zsh 运行。`BACKEND` 指向含本批 backend 候选提交 `bb31f88f` 的 backend Git 仓根（合并时会变成 squash 提交）。仓根测试、friends 和归档 backend 各自按锁安装 npm 正式包 `@coda-console/protocol@6.77.0`。只取插件起点的两个清单文件在独立目录安装历史对照 6.72.0，不运行旧插件代码。

```sh
(
  set -eo pipefail
  d=$(mktemp -d)
  trap 'chmod -R u+w "$d" && rm -r -- "${d:?}"' EXIT
  mkdir "$d/run" "$d/legacy"
  git -C "$BACKEND" archive bb31f88f071c687eb21adbf229f65f0f2adbb47e backend | tar -x -C "$d"
  git archive fda5873e2ee205003dc23585b6d49b0474459072 plugins/friends/package.json plugins/friends/package-lock.json |
    tar -x -C "$d/legacy" --strip-components=2
  git archive HEAD package.json package-lock.json plugins/friends test | tar -x -C "$d/run"
  cp "$d/run/package.json" "$d/run/package-lock.json" "$d/"
  for dir in "$d" "$d/legacy" "$d/backend" "$d/run" "$d/run/plugins/friends"; do
    (cd "$dir" && npm ci --ignore-scripts --no-audit --no-fund)
  done
  chmod -R a-w "$d/node_modules" "$d/backend"
  cd "$d/run"
  export CODA_PACKAGED_ARCHIVE="$d" TMPDIR=/tmp
  node --test --test-timeout=30000 test/plugins/friends/packaged-cross-root.mjs
  node --import ./test/coda-view-loader.mjs --test test/plugins/friends/{packaged-address,packaged-receiver,gateway,outbox,main,friends,friend-graph,friend-graph-sync,session-read,route-startup}.test.mjs
  node --import ./test/coda-view-loader.mjs --test --test-name-pattern='scan|QR code|封装助手' test/plugins/friends/view-page.test.mjs
  (cd "$d/backend" && node test/runner.mjs --test-name-pattern='ordinary scan' test/access-grants.test.mjs)
  # 宿主自带的四机用例加载本次 friends 原样模块。
  mkdir -p "$d/plugins/friends"
  cp -R plugins/friends/{lib,main.mjs,packaged.mjs,package.json} "$d/plugins/friends/"
  (cd "$d/backend" && CODA_TEST_PACKAGED_PROTOCOL="$d/node_modules/@coda-console/protocol" CODA_TEST_PACKAGED_PLUGINS="$d" \
    node test/runner.mjs --test-name-pattern='native start-discovery relays the original Forward|mutual discovery from a native route to the provider|discovery route from native D|provider hint after same-root select|holder renews provider hints' test/friend-four-machine.test.mjs)
  (cd "$d/backend" && CODA_TEST_PACKAGED_PROTOCOL="$d/node_modules/@coda-console/protocol" \
    node test/runner.mjs --test-name-pattern='holder|a delegation, a bare request' test/packaged-ingress.test.mjs)
  # 另开向量副本，只有这里额外导出 graphSync。
  v="$d/vectors"
  mkdir -p "$v/plugins/friends" "$v/test/plugins/friends"
  cp -R "$d/backend" "$v/"
  chmod -R u+w "$v"
  cp -R plugins/friends/{lib,main.mjs,packaged.mjs,package.json} "$v/plugins/friends/"
  printf '\nexport { graphSync };\n' >> "$v/plugins/friends/main.mjs"
  cp -R "$v/plugins/friends" "$v/plugins/receiver"
  cp test/plugins/friends/packaged-discovery.mjs "$v/test/plugins/friends/"
  (cd "$v" && node --test test/plugins/friends/packaged-discovery.mjs)
)
```

**装配边界**。与 fe8cee4d 历史复跑相同：仓根、friends 和归档 backend 都按锁从 npm 解析 6.77.0。C、B 使用实际插件工作进程、SQLite 和 HTTP。A 是原生持有机，没有 friends 工作进程。回环节点、成员监视、双端安装核实以及本机轮次与取消交接由隔离夹具提供。

**结果**。Node 24.21.0，按上述命令一次跑完，退出 0，各段均无失败和跳过。

- **独立进程跨根**。全文件 13 例全过。D 发起的 discover 封套经 C、B 宿主原样中转到 A，返回 200，A 的 `checkRelay` 拒绝路径照旧。同一条已认证好友通道上投 R 直签的裸 Request，B 在 `checkIncoming` 前就回 `not_found`，没有解码互认，也没有取委托来源。登记的六流中只有 `select`、`hint` 进处理逻辑，其余四条报 `unsupported`。发布清单与隔离清单都拿不到持有机 `coda/packaged-access@1` 的任何流。
- **宿主四机（本批 backend 候选）**。8 例全过：两向互认选路、D 的 route、封套分机与 B=A 各 1 例、提示登记与原账续租 3 例。互认后 B 拒收裸 locate、裸 discover，没有中转，也没有消费任何证明。
- **持有机入口**。packaged-ingress 定向 11 例全过。旧委托头、委托路径上的封套、带委托头的封套或裸请求、裸 discover、裸 locate、带流来历的封套全部报 `not_found`。拒绝时 `checkRelay` 与持久消费都是 0 次，也没有查账。证明消费后再从旧路径重投，仍报 `not_found`，不报 `replay`。
- **两端向量**。packaged-discovery 21 例全过：提示登记、租约读口、C 的选路签答，以及隔离入口对裸 locate、裸 discover、转送和 use 的拒绝。
- **其余**。好友定向 249 例、页面扫码与封装助手定向 32 例、ordinary scan 1 例全过。仅 C 旧、仅 B 旧、双旧三组仍用历史锁 6.72.0，登记报 unsupported。

### 宿主 fe8cee4d 归档复跑（历史）

以下为第 3 刀前的复跑记录。插件 `a55447d85013aac50ac77ee62f3e73a885b5bfb8`（coda-plugins#720）、宿主 `fe8cee4d`（coda#3483）、协议 6.77.0。当时封套与单跳委托双轨并存，命令还运行已删除的 `packaged-holder.mjs` 和旧委托装配，须在该插件提交的检出上复跑，命令中的 `HEAD` 即指该提交。

从插件仓根用 Node 24 和 zsh 运行。`BACKEND` 指向含 coda 合并提交 `fe8cee4d`（coda#3483）的 backend Git 仓根。仓根测试、friends 和归档 backend 各自按锁安装 npm 正式包 `@coda-console/protocol@6.77.0`。只取插件起点的两个清单文件在独立目录安装历史对照 6.72.0，不运行旧插件代码。

```sh
(
  set -eo pipefail
  d=$(mktemp -d)
  trap 'chmod -R u+w "$d" && rm -r -- "${d:?}"' EXIT
  mkdir "$d/run" "$d/legacy"
  git -C "$BACKEND" archive fe8cee4d5c6f3b5cc066412f6e342b673eb8584c backend | tar -x -C "$d"
  git archive fda5873e2ee205003dc23585b6d49b0474459072 plugins/friends/package.json plugins/friends/package-lock.json |
    tar -x -C "$d/legacy" --strip-components=2
  git archive HEAD package.json package-lock.json plugins/friends test | tar -x -C "$d/run"
  cp "$d/run/package.json" "$d/run/package-lock.json" "$d/"
  for dir in "$d" "$d/legacy" "$d/backend" "$d/run" "$d/run/plugins/friends"; do
    (cd "$dir" && npm ci --ignore-scripts --no-audit --no-fund)
  done
  chmod -R a-w "$d/node_modules" "$d/backend"
  cd "$d/run"
  export CODA_PACKAGED_ARCHIVE="$d" TMPDIR=/tmp
  node --test --test-timeout=30000 test/plugins/friends/packaged-cross-root.mjs
  node --import ./test/coda-view-loader.mjs --test test/plugins/friends/{packaged-address,packaged-receiver,gateway,outbox,main,friends,friend-graph,friend-graph-sync,session-read,route-startup}.test.mjs
  node --import ./test/coda-view-loader.mjs --test --test-name-pattern='scan|QR code|封装助手' test/plugins/friends/view-page.test.mjs
  (cd "$d/backend" && node test/runner.mjs --test-name-pattern='ordinary scan' test/access-grants.test.mjs)
  # 合并后宿主自带的四机用例加载本次 friends 原样模块。
  mkdir -p "$d/plugins/friends"
  cp -R plugins/friends/{lib,main.mjs,packaged.mjs,package.json} "$d/plugins/friends/"
  (cd "$d/backend" && CODA_TEST_PACKAGED_PROTOCOL="$d/node_modules/@coda-console/protocol" CODA_TEST_PACKAGED_PLUGINS="$d" \
    node test/runner.mjs --test-name-pattern='native start-discovery relays the original Forward|mutual discovery from a native route to the provider|discovery route from native D' test/friend-four-machine.test.mjs)
  # 另开向量副本，只有这里额外导出 graphSync。
  v="$d/vectors"
  mkdir -p "$v/plugins/friends" "$v/test/plugins/friends"
  cp -R "$d/backend" "$v/"
  chmod -R u+w "$v"
  cp -R plugins/friends/{lib,main.mjs,packaged.mjs,package.json} "$v/plugins/friends/"
  printf '\nexport { graphSync };\n' >> "$v/plugins/friends/main.mjs"
  cp -R "$v/plugins/friends" "$v/plugins/receiver"
  cp test/plugins/friends/packaged-{discovery,holder}.mjs "$v/test/plugins/friends/"
  (cd "$v" && node --test test/plugins/friends/packaged-discovery.mjs)
  (cd "$v" && node --test --test-timeout=30000 --test-name-pattern='B 登记发现处理器' test/plugins/friends/packaged-holder.mjs)
)
```

**装配边界**。仓根、friends 和归档 backend 都按锁从 npm 解析 6.77.0，摘要为 `sha512-zCLvUZ8Q…KP03Q==`。试行宿主从 `$d/node_modules` 注入同版校验器，向量也取自该包。正例工作进程保留 friends 本级安装，旧端只在临时副本中替换协议目录。测试独立从各副本解析校验器，并与本级文件路径、工作进程探针的模块 URL、包名、版本、三个校验器和发现能力交叉核对。C、B 使用实际插件工作进程、SQLite 和 HTTP。A 是原生持有机，没有 friends 工作进程。回环节点、成员监视、双端安装核实以及本机轮次与取消交接由隔离夹具提供。

**结果**。Node 24.21.0，跨根全文件 13 例全过，未跳过，退出 0。

- **独立进程发现**。D 发起 R 直签的 discover。C 宿主把原始 Forward 封套交给 B 的 `incoming-discovery`，B 原样中转给 A 的 `accept-discovery`，返回 200。D 用 `checkReply` 验过签答，结果为空页 `{ items: [], cursor: null }`。A 的 `checkRelay` 只调用一次，sender 为 B，封套与 C 宿主 `checkForward` 所见一致。A `decodeStream` 收到的原始字节与 C→B 捕获的字节逐字节相等（实测 1851 字节）。互认只在 select 用了一次。B、C 都没有业务派发。
- **持有机拒绝**。经同一条认证通道直接把原封套重投 A，报 `replay`。改 Owner 签名的任一位、换成 C 的 dCert、把 d 换成 C 机钥，都返回 `not_found`，A 的 `checkRelay` 分别报 signature、certificate、binding。同空间另一台 P 成员冒充转发者时返回 `not_found`，`checkRelay` 报 binding。A 封禁 D 后，新请求虽通过 `checkRelay`，仍在持有机核本机封禁时被拒，返回 409。解禁后恢复 200。关轮后同样返回 409。
- **封套定位**。B 核过 `checkIncoming` 后回 501，Failure 为 `{ error: 'unsupported', effects: 'none' }`，不消费互认，C 没有新增 `checkMutualProof`。
- **其余**。仅 C 旧、仅 B 旧、双旧三组仍用历史锁 6.72.0，登记报 unsupported。合并后宿主四机 5 例，两端向量 71 例，持有机 1 例，ordinary scan 1 例。好友定向 273 例，页面扫码与封装助手定向 32 例，均通过。

### 宿主 2ecba7cc 归档复跑（历史）

以下为 coda#3483 合入前的复跑记录。插件 `a443bf09f2bff9714f32f1981a4d3f34d4cee62c`、宿主 `2ecba7cc`、协议 6.76.0。旧宿主仍走 `deliverForward`，与当前测试的封套断言不兼容，复跑时插件也须用该提交。

从插件仓根用 Node 24 和 zsh 运行（命令已把插件钉在 `a443bf09`）。`BACKEND` 指向含指定提交的 backend Git 仓根。当时仓根测试和 friends 分别按锁安装 npm 正式包 `@coda-console/protocol@6.76.0`。只取插件起点的两个清单文件在独立目录安装历史对照 6.72.0，不运行旧插件代码。

```sh
(
  set -eo pipefail
  d=$(mktemp -d)
  trap 'chmod -R u+w "$d" && rm -r -- "${d:?}"' EXIT
  mkdir "$d/run" "$d/legacy"
  git -C "$BACKEND" archive 2ecba7ccf34995e2944baba0064fa21a16f1d856 backend | tar -x -C "$d"
  git archive fda5873e2ee205003dc23585b6d49b0474459072 plugins/friends/package.json plugins/friends/package-lock.json |
    tar -x -C "$d/legacy" --strip-components=2
  git archive a443bf09f2bff9714f32f1981a4d3f34d4cee62c package.json package-lock.json plugins/friends test | tar -x -C "$d/run"
  cp "$d/run/package.json" "$d/run/package-lock.json" "$d/"
  for dir in "$d" "$d/legacy" "$d/backend" "$d/run" "$d/run/plugins/friends"; do
    (cd "$dir" && npm ci --ignore-scripts --no-audit --no-fund)
  done
  chmod -R a-w "$d/node_modules" "$d/backend"
  cd "$d/run"
  export CODA_PACKAGED_ARCHIVE="$d" TMPDIR=/tmp
  node --test --test-timeout=30000 test/plugins/friends/packaged-cross-root.mjs
  node --import ./test/coda-view-loader.mjs --test test/plugins/friends/{packaged-address,packaged-receiver,gateway,outbox,main,friends,friend-graph,friend-graph-sync,session-read,route-startup}.test.mjs
  node --import ./test/coda-view-loader.mjs --test --test-name-pattern='scan|QR code|封装助手' test/plugins/friends/view-page.test.mjs
  (cd "$d/backend" && node test/runner.mjs --test-name-pattern='ordinary scan' test/access-grants.test.mjs)
)
```

**修前**。在 `fda5873e` 仅换两份依赖和锁，跨根命令加 `--test-name-pattern='locked worker C cannot'`，退出 1。C 实际加载 6.76.0，两个互认校验器均存在，发现能力为 true，原断言仍按 6.72.0 期待缺失。地址单测也已越过能力检查，进入本机登记查询。

**装配边界**。backend 归档自身按锁解析 6.75.0。试行宿主从 `$d/node_modules` 注入 6.76.0 的校验器，向量也取自该包。正例工作进程保留 friends 本级安装，旧端只在临时副本替换协议目录。两版都用 `npm ci` 校验锁中摘要，旧锁摘要另在测试中核对。测试独立从各副本解析校验器，与本级文件路径、工作进程探针的模块 URL、包名、版本、三个校验器和发现能力交叉核对。C/B 使用实际插件工作进程、SQLite 和 HTTP，回环节点、成员监视、双端安装核实及本机轮次与取消交接由隔离夹具提供。

**修后**同一组归档下 12 项全过，未跳过，退出 0。

- C、B 两个 link 方向各自的 D=C、D≠C 首次选路均返回 200 并核验 Selected。分机 D 未安装 friends。无助手授权，互认期间助手查权、提示读取、业务派发均为零。关轮、断连和迟答对照通过。
- 仅 C 旧、仅 B 旧、双旧均用历史锁 6.72.0 作旧端，有地址校验器，缺两个互认校验器，登记报 unsupported。三组均无有效选路，授权账及修订不变，普通好友记录仍能双向收发和撤回。

**跨进程本人定位仍被拒绝**。两个分机用例中，C 核验并消费新签答后，`deliverForward` 缺绑定登记实例的一次证据交接及受限开流回调，报 `unsupported`。D 收到 409 `handler_error`，B 未收到本人正文。此项只验证拒绝，不计作发现成功。

### 历史复跑依据

历史四机和同进程实验按各节版本复跑，不要混用当前测试文件和旧宿主。`packaged-locate.mjs`、`packaged-holder.mjs` 及走单跳委托或裸本人请求的用例已在第 3 刀删除，引用它们的历史节须在插件 `a55447d85013aac50ac77ee62f3e73a885b5bfb8` 或该节注明的更早提交的检出上复跑。

在 plugins 仓根使用 Node 24 和 zsh。根测试和 friends 分别按锁文件安装正式 npm 包 `@coda-console/protocol@6.72.0`。实验通过包导出的 `friend-packaged-access-v1`、`schemas/friend-packaged-access/records-v1.json` 和 `vectors/friend-packaged-location-v1.json` 加载校验器、记录 Schema 和定位向量。

```sh
set -e
npm ci --ignore-scripts --no-audit --no-fund
npm ci --prefix plugins/friends --ignore-scripts --no-audit --no-fund
node --import ./test/coda-view-loader.mjs --test test/plugins/friends/{packaged-address,packaged-receiver,gateway,outbox,main,friends,friend-graph,friend-graph-sync,session-read}.test.mjs
node --import ./test/coda-view-loader.mjs --test --test-name-pattern='scan|QR code|封装助手' test/plugins/friends/view-page.test.mjs
```

### 工作进程登记前的互认校验

用文首定向命令和[首次选路](#首次选路)的子 shell，宿主换成 `de92f534aa8a7ac1f06bd807ded8b4f3a839ca6b`，协议只取 `880dd4aeb2bf30c8feb5ef0e0b626ecb42437844`（不能用同号主线包）。跨根文件一次已覆盖两个 link 方向和三组锁定版对照，无需另跑循环。常规测试不用归档。

- **基线**。插件 `8e3de0e05fbe4230627ee0df9b1ba7d1a72cbaaf`，仅扩展原同目录 probe，在 C link、D≠C 下复现。C、B 各自从安装副本的 `node_modules` 解析 6.72.0。两者都有 `checkGatewayAddress`，均无 `checkMutualQuery`、`checkMutualProof`，`supportsProfile(wire, DISCOVERY)` 均为 false。两端仍有六流实登记并发布定向地址。试行宿主用归档完成挑战、B 签答、C 验答消费和 Selected，绕过了业务处理器里的检查。
- **修后**。每台独立复制 friends，试行副本只把本地协议目录链接到只读归档。以 `packaged.mjs` 为基准的解析实路径与工作进程 `import.meta.resolve` 一致。两端均为归档 6.73.0，三函数齐全、发现检查通过。宿主基础依赖仍按锁，试行 wire 直接加载归档，C、B 另核互认函数同一性。空图谱、无地址无授权起步，根签事实经原单跳同步。C/B link × D=C/D≠C 均验过目录原件、挑战、签答及 pending 清零，分机 D 未装 friends。只互认时无助手查权、提示或业务派发。
- **只换 C、只换 B、双旧**。D=C、C link。旧端无实记录和运行六流，重试登记为 unsupported。两端无地址发布、无跨根发包或有效 Selected，授权账及修订未变。双签图谱、双向普通记录发布撤回正常。另保留旧宿主、缺成员监视、撤下重登、关轮及迟答对照。
- **隔离边界**。夹具可独立检查两份磁盘安装和两宿主，按各端本机图谱交接轮次和取消，提供回环节点与成员监视。探针只作断言。生产没有这项双端安装核实，不能靠目录、profile 或远端进程状态推定支持，继续关闭。

**本人定位仍为 409**。分机 D 用全新本人请求再次互认，C 已消费本次签答，`deliverForward` 缺绑定登记实例的一次证据交接和受限开流回调，报 unsupported，D 收到 handler_error。B 没收到本人正文。校验器齐全不提供 `evidenceFor`，选路通过不代表发现成功。

同进程复测沿用下两节的 `without.mjs` 和 `direct.mjs`，仅去掉宿主测试夹具补填的投影。原样夹具两例在首个 locate 返回 409，按原证据交接后三例通过。独立向量沿用下文两份插件副本，测试侧观察各自 `createGraphSync` 原返回值供向量使用。发现 71、持有机登记 1、协议 5、好友 269、页面定向 32、ordinary scan 1 例通过。同进程夹具不覆盖跨进程业务交接或实体部署。

### C 按单次互认转送

取插件起点 `ef7eac5b7504eb88e7e34c5b260a10082d008acc` 和本次提交分别在独立临时目录复跑。按[首次选路](#首次选路)准备，只把宿主换成 `ab1a54fb2537c114c9577dc44a68ba5131333a12`，协议仍用 `880dd4aeb2bf30c8feb5ef0e0b626ecb42437844`。宿主、协议归档只读，常规检查不用它们。按文首跑插件定向，并在同一子 shell 内执行首次选路和 ordinary scan。接着沿用[下节](#b-接收本次核销交接)脚本的 export、插件归档、four、native、without.mjs 和协议及向量命令。下节的两条 four 仅在起点跑，依次保留原夹具、只去掉 B 补值。去掉两端补值用以下命令。

```sh
cat > "$d/direct.mjs" <<'EOF'
import { registerHooks } from 'node:module';
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (!url.endsWith('/test/friend-four-machine.test.mjs')) return loaded;
  const original = loaded.source.toString();
  const source = original
    .replace(/    const members = \[d, c\]\.map[^]*?    \}\);/, '')
    .replace(/    const peers = \[\{ \.\.\.peer, localKey:[^]*?openStream \}\];/, '')
    .replace('{ source, local, members, peers, consumed, signal }', '{ ...evidence, openStream: inspect ? inspect(openStream) : openStream }')
    .replace('const result = await send(req, at);', `$&
    console.log('trace', action, result.status, proofs.length-count, deliveries.at(-1)?.pending, accord.callCount()-opened, used.mock.callCount()-consumed, access.accepted.mock.callCount()-accepted);`);
  if (source.includes('const members = [d, c]') || !source.includes('...evidence, openStream: inspect') || !source.includes("console.log('trace'")) throw Error('fixture changed');
  return { ...loaded, source };
} });
EOF
four --import "$d/without.mjs" --import "$d/direct.mjs" --test-name-pattern="$native|mutual discovery from a native route to the provider node"
```

只替换内存测试副本的交接，保留原 `inspect` 拒绝拦截、屏障和所有宿主断言。起点只跑 `--test-name-pattern='native start-discovery .* with A=B'`。首次空定位即失败。单独复现 discover 时，去掉前两个 replace 和对应的 members 字符串检查，将第三个 replace 的替换串改为 `"packet.request.command.action === 'discover' ? { ...evidence, openStream: inspect ? inspect(openStream) : openStream } : $&"`，仅前置 locate 走原 C 夹具。两次均退出 1。宿主已消费 B 签答，C 在 `receiverPaths → currentMember` 对缺失的 members 调 filter 时中断。即使跳过这里也没有 peers 和 peer.record。原夹具反而漏传了 C 的 endpoint。

| 每次操作 | HTTP | 互认验答 / 剩余 pending | C 业务开流 | B 本人消费 | A 受理 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 起点原样交接 locate、discover 各一次 | 409 | 1 / 0 | 0 | 0 | 0 |
| 修后 locate | 200 | 1 / 0 | 1 | 1 | 0 |
| 修后 discover，B→A | 200 | 1 / 0 | 1 | 0 | 1 |
| 修后 discover，A=B | 200 | 1 / 0 | 1 | 1 | 1 |

表中 B 本人消费对应 used，分机 discover 的本人证明由 A 消费。B 另按连接和请求摘要核销本次互认。起点原夹具 2 例、只去 B 补值含独立 node 3 例通过。修后两端同时去补值的两组 native 和独立 node 共 3 例通过。

- **同进程交接**。D 无插件和 D=C 各走原生入口，临时身份、原管理账和回环连接。只互认时助手查权、提示 list/lookup、本人消费、业务开流及委托均为零。本人空定位成功，两行仅开一行，仅返回该行且 supported=false。逐请求重新互认。关行后 A=B 的旧签答被丢弃，B→A 在撤回提示送达前已返回空行集。撤回后重新定位为空，重开换代。保留错路径、改正文、二次开流、拨号换端点及替换原答的拒绝。向量另用屏障或模拟时钟验证关轮、封禁、撤回、断线、到期及重登后的晚答或待读失效。C 读走字节后不能自行感知 B 的撤回，仍依赖宿主持续取消。
- **证据分工**。宿主从原生来历、持续成员关系、实登记和认证连接核双方实际端点、证书、双签轮次、地址和 B 的挑战签答。C 只有本次 source、local、peer、endpoint、consumed 和 signal。B 的 serviceID 与 recordId 只在已验签答中成对确定，C 插件可核 UUID，不能独立重证二者归属。本机节点实值和 D 成员唯一性也须宿主保证。受限函数再次核路径、原文和当前实例，只能使用一次。连接、成员、证书、地址、轮次或登记变化须中止本次交接，插件另核本机订阅与最短截止。旧 C 投影夹具不具备该交接，不能作为修后成功入口。
- **实际工作进程**。首次选路文件 9 例通过，link 在 C、B 各复跑 2 例通过。分机本人定位仍在 `deliverForward` 因缺少固定运行实例的证据投递与受限开流回调认证报 unsupported，D 收到 409 handler_error，B 未收到本人正文。四机实验由夹具接通实例、成员及连接监视和同进程处理器，未验证跨进程发现或实体双机。
- **版本与向量**。Node 24.21.0。分别从仓根、friends、backend、临时插件及向量副本用 `require.resolve('@coda-console/protocol/friend-packaged-access-v1')` 和包版本核对。前三者及首次选路工作进程探针为 6.72.0，注入的归档校验器、同进程登记及两端向量为 6.73.0，Ajv 8.20.0。好友定向 268、页面定向 32、ordinary scan 1、协议 5、两端向量 71、持有机 1 例通过。向量用测试签答、消费和 A 回包。

### B 接收本次核销交接

插件起点 `339316bbf349cc02b8ee049cf226fd9d4db0f51c`。先跑文首定向命令。按[首次选路](#首次选路)准备临时目录，**只将宿主提交换成 `8f6bf4bf905871d62cae26175bf67f16802df0e5`**，协议仍取 `880dd4aeb2bf30c8feb5ef0e0b626ecb42437844`。工作进程选路和扫码命令不变。在同一个子 shell 退出前从仓根追加下段。新版宿主已有两端登记，勿加载历史 `packaged-locate.mjs`。

```sh
  export CODA_TEST_PACKAGED_PROTOCOL="$proto" CODA_TEST_PACKAGED_PLUGINS="$d"
  git archive HEAD plugins/friends/{lib,main.mjs,packaged.mjs,package.json} | tar -x -C "$d"
  # C 复制目录后需创建依赖链接并清理副本，只把归档文件设为只读。
  find "$d/plugins" -type f -exec chmod a-w {} +
  four() (
    cd "$d/backend"
    TMPDIR=/tmp node test/runner.mjs "$@" test/friend-four-machine.test.mjs
  )
  native='native start-discovery via the archived receiver'
  four --test-name-pattern="$native"
  cat > "$d/without.mjs" <<'EOF'
import { registerHooks } from 'node:module';
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (!url.endsWith('/test/friend-four-machine.test.mjs')) return loaded;
  const original = loaded.source.toString();
  const source = original.replace(/      Object.assign\(peer, \{ mutual:.*\n *online: .*record: receiverRecord \}\);/,
    "      assert.equal(peer.record, undefined);")
    .replace('const original = gatewayHost', "const reads = ['list', 'lookup'].map(k => t.mock.method(provider.source, k));\n  const original = gatewayHost")
    .replace("gatewayHost['forward-discovery'] = original;", "assert.deepEqual(reads.map(f => f.mock.callCount()), [0, 0]);\n  $&");
  if (!source.includes('assert.equal(peer.record, undefined)') || !source.includes('reads.map(f => f.mock.callCount())'))
    throw Error('fixture changed');
  return { ...loaded, source };
} });
EOF
  four --import "$d/without.mjs" --test-name-pattern="$native|mutual discovery from a native route to the provider node"
  (cd "$proto" && node --test test/friend-packaged-discovery.test.mjs)
  # 另开向量副本，只有这里额外导出 graphSync。四机 C/B 使用原模块。
  v="$d/vectors"
  mkdir -p "$v/plugins/friends" "$v/test/plugins/friends"
  cp -R "$d/backend" "$v/"
  cp -R plugins/friends/{lib,main.mjs,packaged.mjs,package.json} "$v/plugins/friends/"
  printf '\nexport { graphSync };\n' >> "$v/plugins/friends/main.mjs"
  cp -R "$v/plugins/friends" "$v/plugins/receiver"
  cp test/plugins/friends/packaged-{discovery,holder}.mjs "$v/test/plugins/friends/"
  (cd "$v" && node --test test/plugins/friends/packaged-discovery.mjs)
  (cd "$v" && node --test --test-timeout=30000 --test-name-pattern='B 登记发现处理器' test/plugins/friends/packaged-holder.mjs)
```

**起点对照**。另开临时目录，插件归档用上述起点替换 HEAD。默认四机两例先通过。分别复现时，只跑 `four --import "$d/without.mjs" --test-name-pattern='native start-discovery .* with A=B'`。把钩子第一处替换串改为 `"      if (JSON.parse(raw).command.action !== 'locate') $&"`，第二次将 locate 改为 discover，让前置定位仍走原夹具。两次均退出 1，分别在原测试第 2674 行的空定位、第 2715 行的首次发现收到 409 handler_error。只在内存中的测试副本去掉目标动作的补值，B 收到的 peer 有 author、bindingAuthor、rootAuthor、machine、channel、scope、endpoint、cert、id 和 recordId。两次都在插件 `incoming` 读取不存在的 `peer.record.id` 时失败。即便跳过这一行，原 `matchesPeer` 还要求另一进程的实记录和在线投影。

| 位置 | 已核依据与失效边界 |
| --- | --- |
| C、B 宿主 | 各自 `localGateway` 核本机唯一 friends 实登记、目录原件、修订、六流和两条好友流。各自重读认证绑定、机证、封禁、实际端点、定向地址和双签。B 从原连接核来机与路径，验 C 签名挑战的 sender、两端记录与反向端点、范围、证书、轮次及期限。C 验 B 签答后消费 pending。B 的 `remember` 监视连接、登记实例和快照。撤回、换证、关轮、断线、重登或到期即失效。 |
| B 宿主交接 | `incomingRequest` 重验本人原文，在同一连接、当前快照和 H(Request) 下唯一命中并取走签答。歧义、重放或超过短截止拒绝。locate 已由 `consumeDiscovery` 提交本人证明才交插件，插件尚未确认消费或签答。discover 已按受众查提示，尚未委托，最终证明由 A 消费。 |
| B 登记处理器 | 只认本次 Request 的一次性 `evidenceFor`。核原文摘要、本机 owner 和网关六流、来机两份身份、UUID、证书、两端端点非空且不同。本机订阅经 `allowsIncoming` 复核锚、封禁、唯一通道、范围、对端节点、机钥和任期，图谱核当前轮次。C 的实记录、服务号对应关系和 B 端点实值由上游宿主核定，B 插件没有第二份独立原件。附加六字段投影必须完整一致。沿用较短截止、登记和连接取消、轮次与提示信号，等待及首读再核。 |
| 最终答复 | 插件执行 `checkIncoming` 和 `checkTarget`。定位只向宿主确认原消费键，宿主重建答复、逐条复验提示后限签一次。发现只按有效提示向唯一 A 交原文，宿主核目标、路径、摘要和单次委托，A 重核原账。 |

**本次结果**。Node 24.21.0。用各目录的 `require.resolve('@coda-console/protocol/friend-packaged-access-v1')` 核对，仓根、friends、实际工作进程和 backend 自身解析 6.72.0。归档校验器、同进程 B 和 C 副本及向量用 6.73.0，Ajv 8.20.0。好友定向 267 例、页面 32 例、普通扫码 1 例、协议 5 例、两端向量 69 例和持有机 1 例通过。

- 默认双归档仍通过 2 例。去掉 B 补值的 A=B、B→A 和独立 node 共 3 例通过。只互认时 list、lookup 均零调用。D 和 D=C 逐次验签，先定位为空，两行只开一行，定位一份提示，发现仅一条 `supported=false`。A=B 扣住已验签的旧代次答复，关行后放行仍失败。B→A 扣住撤回时 A 已返回空行集。两组撤回后再定位均为空，重开换代。独立 node 另扣住 A、B 写答，撤回、换证、断线、到期或重登记后旧答失效。
- 四机使用临时根、原管理账、回环连接、实际工作进程登记和同进程图谱。固定实例交接、成员及持续连接监视、C 的 peers 投影与受限开流接线仍由宿主夹具提供。独立 node 的提示由测试机钥签发。额外向量使用测试签答、消费和 A 回包。
- **真实工作进程只通过选路**。9 例通过，两个 link 方向各复跑 2 例通过。分机本人定位在 C 的 `deliverForward` 仍为 unsupported，D 收到 409 handler_error。B 未收到该请求正文，没有本人消费、签答或委托。未验证跨进程发现、实体双机或相机，生产仍关闭。

### 历史归档

历史实验（插件版本取 `c81f45df`）需要将 `BACKEND`、`PROTOCOL` 分别指向有下列提交的 coda、coda-protocol Git 仓根。仅在临时目录安装宿主锁定依赖，归档准备好后只读运行。未发布的 6.73.0 通过绝对路径供实验装配的宿主和发现向量使用，工作进程沿用 friends 锁定依赖。常规测试不加载这个文件。

```sh
(
  set -eo pipefail
  d=$(mktemp -d)
  trap 'chmod -R u+w "$d" && rm -rf "${d:?}"' EXIT
  proto="$d/node_modules/@coda-console/protocol"
  mkdir -p "$proto"
  git -C "$BACKEND" archive cd4d97e8dc6bbdc03dc5bf78630e4453258bade6 backend | tar -x -C "$d"
  git -C "$PROTOCOL" archive 880dd4aeb2bf30c8feb5ef0e0b626ecb42437844 | tar -x -C "$proto"
  (cd "$d/backend" && npm ci --ignore-scripts --no-audit --no-fund)
  ln -s "$PWD/plugins/friends/node_modules/ajv" "$d/node_modules/ajv"
  chmod -R a-w "$proto" "$d/backend"
  (cd "$proto" && node --test test/friend-packaged-discovery.test.mjs)
  CODA_PACKAGED_ARCHIVE="$d" node --test --test-timeout=30000 test/plugins/friends/packaged-cross-root.mjs
  for linked in C B; do
    CODA_PACKAGED_ARCHIVE="$d" node --test --test-timeout=30000 --test-name-pattern="native mutual selection, link on $linked" test/plugins/friends/packaged-cross-root.mjs
  done
  mkdir -p "$d/plugins/friends" "$d/test/plugins/friends"
  cp -R plugins/friends/{lib,main.mjs,packaged.mjs,package.json} "$d/plugins/friends/"
  cp -R "$d/plugins/friends" "$d/plugins/receiver"
  cp test/plugins/friends/packaged-{discovery,holder,hint,locate}.mjs "$d/test/plugins/friends/"
  export CODA_TEST_PACKAGED_PROTOCOL="$proto"
  (cd "$d/backend" && CODA_TEST_PACKAGED_PLUGINS="$d" TMPDIR=/tmp node test/runner.mjs --import "$d/test/plugins/friends/packaged-locate.mjs" --test-name-pattern='mutual discovery from a native route to the provider node|native start-discovery via the archived receiver' test/friend-four-machine.test.mjs)
  (cd "$d/backend" && TMPDIR=/tmp node test/runner.mjs --import "$d/test/plugins/friends/packaged-hint.mjs" --test-name-pattern='holder renews provider hints' test/friend-four-machine.test.mjs)
  (cd "$d/backend" && TMPDIR=/tmp node test/runner.mjs --test-name-pattern='ordinary scan' test/access-grants.test.mjs)
  # 仅以下独立向量和旧持有机实验需要额外导出图谱。四机用例在此之前运行。
  printf '\nexport { graphSync };\n' >> "$d/plugins/friends/main.mjs"
  cp "$d/plugins/friends/main.mjs" "$d/plugins/receiver/"
  (cd "$d" && node --test test/plugins/friends/packaged-discovery.mjs)
  (cd "$d" && node --test --test-timeout=30000 --test-name-pattern='B 登记发现处理器' test/plugins/friends/packaged-holder.mjs)
  # 以下两条仅供历史实验。复现时宿主归档换回 b401e5f1778d19fea9f690f6d88bb1096d2a2245。
  # (cd "$d" && node --test --test-timeout=30000 test/plugins/friends/packaged-holder.mjs)
  # (cd "$d/backend" && TMPDIR=/tmp node test/runner.mjs --test-name-pattern='ordinary scan|the owner grants on A|with B offline|holder discovery|holder rejects|holder requires|holder drops|holder stops|holder renews provider hints|provider hint after' test/access-grants.test.mjs test/friend-four-machine.test.mjs test/packaged-ingress.test.mjs)
)
```

### 首次选路

从插件 `c81f45dff57357b34d72349f522eb2214dcea237` 开始，用 Node 24.21.0、zsh 和文首两条 npm ci。设置 `BACKEND`、`PROTOCOL` 指向本地 Git 仓根。只在临时目录解包宿主和协议，宿主依赖按其锁安装。

```sh
(
  set -eo pipefail
  d=$(mktemp -d)
  trap 'chmod -R u+w "$d" && rm -rf "${d:?}"' EXIT
  proto="$d/node_modules/@coda-console/protocol"
  mkdir -p "$proto"
  git -C "$BACKEND" archive 7d6a84cf7f7dfbb8daacf710abbdc53590b72bff backend | tar -x -C "$d"
  git -C "$PROTOCOL" archive 880dd4aeb2bf30c8feb5ef0e0b626ecb42437844 | tar -x -C "$proto"
  (cd "$d/backend" && npm ci --ignore-scripts --no-audit --no-fund)
  ln -s "$PWD/plugins/friends/node_modules/ajv" "$d/node_modules/ajv"
  chmod -R a-w "$proto" "$d/backend"
  f=test/plugins/friends/packaged-cross-root.mjs
  CODA_PACKAGED_ARCHIVE="$d" node --test --test-timeout=30000 "$f"
  for linked in C B; do
    CODA_PACKAGED_ARCHIVE="$d" node --test --test-timeout=30000 --test-name-pattern="native mutual selection, link on $linked" "$f"
  done
  node --import ./test/coda-view-loader.mjs --test test/plugins/friends/{packaged-address,packaged-receiver,friend-graph,friend-graph-sync}.test.mjs
  node --import ./test/coda-view-loader.mjs --test --test-name-pattern='scan|QR code|封装助手' test/plugins/friends/view-page.test.mjs
  (cd "$d/backend" && TMPDIR=/tmp node test/runner.mjs --test-name-pattern='ordinary scan' test/access-grants.test.mjs)
)
```

**依赖**。用 `require.resolve('@coda-console/protocol/friend-packaged-access-v1')` 核对。仓根测试、随 friends 复制的工作进程依赖和归档 backend 各自从本级 node_modules 加载锁定版 6.72.0。跨根测试按绝对路径从只读协议归档取 6.73.0 的发现向量和注入宿主的校验器。各处 Ajv 均为 8.20.0，协议归档通过软链接使用 friends 的副本。

**原命令的首个失败**。在起点用上面子 shell 的归档步骤，只跑 `CODA_PACKAGED_ARCHIVE="$d" node --test --test-timeout=30000 --test-name-pattern='native mutual selection' "$f"`。两向均退出失败，原第 999 行期望 C 开流一次，实际为零。此时 C 已交接轮次，B 尚未交接。旧夹具给 host 的 get 能返回记录，`packagedRegistration` 要求唯一的本机落盘记录和目录原件，选路还会固定该修订。测试改用启动装配后原两向 D=C 通过。

**装配边界**。内存加载宿主四机测试时只收集用例、略去它的进程看护入口，导出 `trialPeer`、`trialReceiver`、`isolatedLoader`、`pair` 和机主查询夹具。沿用其私有启动副本注入协议、轮次读取及失效信号。宿主自己发布 host，安装原生 route。仅在测试启动时把现有 select、forward-discovery、incoming-discovery 接到宿主原处理器。C、B 各自的测试入口加载原样 friends 模块，进程内读取协议包版本均为 6.72.0。没有给工作进程补发现能力。未启动 Swift 或连接生产控制面。

**结果**。全文件 9 例通过，按 link 方向各复跑 2 例通过。地址、接收器和图谱 126 例，扫码和封装助手页面定向 32 例，宿主 ordinary scan 1 例均通过。分机启动时、打开图谱视图前另见 Core 入口因 `missing_key` 拒绝一次验签。未放宽校验，选路前由 `pair` 确认两端均已取得对方机钥。分机结果和首个交接断点见[分机选路与本人定位](#分机选路与本人定位)。

### 本机视图提交与首次单跳对齐（历史）

以下结果对应插件起点 `b66739911ad3ea414887b5f023067f4f572e4a7a`，宿主 `0a2e9af8f0eae0ff39bdc84adab70b0519772b27`。首次图谱对齐的历史对照用插件 `57948fd4`、宿主 `d6c24a3b`。

**起点复现**。两组 native mutual selection 均通过。另在起点的临时测试副本跑 `--test-name-pattern='cross-root candidate only, link on B'`。在 `missing` 后、`stop` 前读 B 的 `live()`、`current()`、`protocols.list(KIND)`，两端的 `stored(..., b.key, c.key)` 和 C 的 `snapshot()`。B 已缺流，轮次与 UUID 未变。B 本机行来源为空，C 缓存来源为 node，两行版本相同且 gone 为 0。C 重拉仍收到同一签名，验签成功。B 仍在发布，宿主已拒绝本地受理。旧签名本身不能证明在线。

**本次有效区间**。宿主 `withPackagedBinding` 在 `requireCandidate: false` 下先检查本机接纳、端点、机证和 `localGateway`，不读对端 UUID。隔离夹具另核双方独占归属与校验器。每次只在 `guarded` 回调内交接，最长 30 秒，机证更早到期则截短。终止、缺流及正常返回都会经同一临时标识通知工作进程取消。日志 `guard → worker (ms)` 从宿主收到 abort 计到工作进程执行 abort 后，本次完整六例实测 0–2 毫秒。使用同机毫秒时钟，0 表示在同一毫秒内，不包括撤回落库和目录传播。缺少生产持续交接，夹具直接检查两端能力，不能证明远端变化同步可见。没有续期或常驻隧道。

**本次结果**。完整跨根实验 6 例通过。C link 由 R 发起，B link 由 P 发起。每组仍有 4 次挑战、2 次 Selected，助手查权、提示校验和业务派发均为零。保留地址撤回前后普通记录收发、撤回、关轮在途失效和换轮拒旧答。地址、接收器和图谱共 126 例，页面扫码 23 例，宿主 ordinary scan 1 例通过。

实际经过的入口与替身见下方「实测边界」。未跑 Swift App、相机、实体双机或生产跨进程交接。常规测试不需要上述归档。

### 撤下发现地址前后的普通好友记录

历史起点 `3e5c8abab0a221334e58649dd01c8f5882f0097e`。复跑本节的额外对照时，在上节子 shell 结束前追加下列命令。只有后面的独立同进程实验需要导出图谱，本次未跑。

```sh
  (cd "$d/backend" && TMPDIR=/tmp node test/runner.mjs --test-name-pattern='ordinary scan|holder discovery follows the original managed grant' test/access-grants.test.mjs test/packaged-ingress.test.mjs)

  mkdir -p "$d/plugins/friends" "$d/test/plugins/friends"
  cp -R plugins/friends/{lib,main.mjs,packaged.mjs,package.json} "$d/plugins/friends/"
  printf '\nexport { graphSync };\n' >> "$d/plugins/friends/main.mjs"
  cp -R "$d/plugins/friends" "$d/plugins/receiver"
  cp test/plugins/friends/packaged-{discovery,holder}.mjs "$d/test/plugins/friends/"
  (cd "$d" && node --test --test-name-pattern='两端登记，空定位' test/plugins/friends/packaged-discovery.mjs)
  (cd "$d" && node --test --test-timeout=30000 --test-name-pattern='B 登记发现处理器' test/plugins/friends/packaged-holder.mjs)
```

上述同进程实验的两个插件副本没有自带依赖，向上解析到上节的协议归档。

**跨根结果**。原无授权互认两例先通过。补测后全文件 6 例通过，C link 和 B link 单跑各 1 例通过。每种拓扑用两个临时个人根、机证、独立 SQLite 和一条接纳的 node/link 好友路径。两边的 other 经本机 friends 工作进程调用 `friends/social@1`。发送端 publish 经发件箱交给 `coda/accord@1`，以机证代个人根签署，走原目录分发和受控回环。接收端 other 经 records 读出 `local: false` 后，才比对两端签名原件，验签并核对来源通道、作者、机证、唯一受众、版本和正文。每次用普通类型 `x` 和新 ID，先查空，收到后由发送端 retract，等到对端同一查询为空。

- 互认成功后 C 发给 B 一条。只撤 B 的发现地址，旧地址和新选路均被拒。绑定与双签轮次仍有效，C、B 各发一条新内容给对方，撤回均生效。恢复地址后旧地址仍无效。后续原关轮、重签及迟答拒绝另验。互认期间助手查权和业务派发均为零。
- **逐条关闭另验**。同进程两端登记 2 例通过，D 分机和 D=C 都从空定位到一条提示，发现、翻页后撤回再定位为空。该组用签答和持有机替身。独立持有机 1 例和宿主原账 1 例通过，临时授权只开一行，关闭后即使旧提示还在也查不到该行，撤回后定位为空，重开换代。
- **扫码另验**。宿主 ordinary scan 1 例通过，重复认领沿用原授权，普通响应不带好友条件。好友页扫码和二维码入口 23 例通过，使用页面桥替身。未用相机或实体双机。普通记录只证明好友定向分发，未发送真实私聊，未验证助手跨工作进程完整交接。

### C 发现按本机 Accord 复核已核销路径

插件起点 `cc27003e`。按文首用只读宿主 `cd4d97e8`、协议 `880dd4ae`，先跑工作进程和四机，再跑需要临时导出图谱的独立向量。只读对照宿主 `dcd2d6b3` 的 `forwardProvider`、`mutual`、`deliverForward` 及 native 测试。没有修改宿主交接。

**修前断点**。两端登记只去掉 C 交接的 `accord`。宿主替身已校验挑战和回证，交接带本次消费结果。第一份 `forward-discovery` 在 `receiverPaths` 读 `accord.status` 时抛错，对外为 `invalid`，尚未开流。反向探针先留一份定位待读，再向 C 本机订阅送入 D 封禁，交接仍附旧投影。旧代码签了 1 次选路，开流从 1 增至 2，旧答仍可读。

复现修前失败时，在文首临时目录完成独立向量准备后，从插件仓根单独运行下段。两条测试分别运行，均应退出 1。修后用文首全新目录复跑，不覆盖原插件。

```sh
git show cc27003e5bbe4ca0f65410e129ce719fed2f577f:plugins/friends/lib/packaged-receiver.mjs > "$d/plugins/receiver/lib/packaged-receiver.mjs"
(cd "$d" && node --test --test-name-pattern='同轮号另一位好友' test/plugins/friends/packaged-discovery.mjs)
(cd "$d" && node --test --test-name-pattern='C 等待及首读前封禁' test/plugins/friends/packaged-discovery.mjs)
```

**修后复跑**。仓内好友定向 265 例，页面扫码与封装助手定向 32 例。协议发现 5 例、持有机 1 例、提示续报 2 例和宿主普通扫码 1 例通过。

| 环境 | 观察 |
| --- | --- |
| 两端隔离登记 | 发现文件 63 例通过。D 分机与 D=C 均无附加 Accord。选路一次互认、零业务开流。空定位、单条定位、发现、翻页和撤回后空定位各一次新互认、一次限定开流，核原文、摘要及正式 `checkReply`。本机封禁、解绑、错范围、证书任期或投影冲突均不能借旧投影放行。等待和首次读取前失效拒收。 |
| 真实工作进程 | 跨根 6 例通过。C link 和 B link 两个方向均完成无助手授权互认，没有查权或业务派发。 |
| 四机回环 | 两例通过。工作进程登记六流，固定实例交接由同进程替身完成。C、B 分别经原网关订阅读本机 Accord，临时 SQLite 和单跳图谱对端对齐同一对原签名声明。C 按 D、C 夹具身份取成员，核对宿主验过的证明和本次摘要，用原限定开流。D 和 D=C 均可发现 A 原账唯一开启行，`supported=false`，撤回后定位为空。每份合法请求只开一条业务流，旧证明、重复开流和改文仍拒绝。 |
| 实体双机 | 未跑。 |

**首个生产缺口**。宿主 `forwardReceiver` 仍拒绝固定到当前登记实例的交接，不能认证该实例回调的限定开流。仅靠 `source/local/peer/endpoint/consumed` 和信号也不能补出独立成员、对端在线与服务实记录。四机仍用测试成员、对端运行证据、宿主轮次与持续监视替身和临时消费文件。未验证跨进程完整发现、持久防重放或真实授权，生产保持关闭。

### 同次登记联验

本节用文首宿主 `cd4d97e8` 和协议 `880dd4ae`，所有身份、账本、绑定和网络均为临时夹具。仓内定向检查用 `node --import ./test/coda-view-loader.mjs --test test/plugins/friends/{packaged-address,packaged-receiver}.test.mjs`，不依赖外仓。

- **断点**。插件起点 `dbaefb9c`。在临时四机测试的 `archivedProvider` 中删去改写 provider 的加载钩子，直接导入原模块，保留原目录读取。单跑文首 node 用例，原包只给出 receive 函数，没有 list、lookup 或模块级 readHints，首个空定位预期 200 实得 404，命令退出 1。用本次测试夹具复查旧包时，可在复制插件后、运行四机前执行 `git archive dbaefb9c3381507707a123d775e3ceafd5f21b59 plugins/friends/{main.mjs,packaged.mjs,lib} | tar -x -C "$d"`，只跑该行的 node 模式。实测旧包同样返回 404，换回当前包后空、单条、撤回后的空定位均为 200。
- **同进程**。两个加载钩子只截取测试夹具。四机用例加载原样的 main、packaged 和 lib，通过网关已有的 Accord 订阅和临时 SQLite 单跳对齐。按工作进程登记的 UUID 和 owner 启动同进程六流，原 Request 一次交接证据。`archivedProvider` 将该次 start 返回的两个操作交给宿主，沿用当次消费和签答能力。宿主独立验签、核成员和期限，检查被篡改的读结果无法签答或委托。没有改写插件模块或宿主校验逻辑。
- **原账**。带 `packaged-hint.mjs` 的跨机 HTTP 与 A=B 两例用原 manage 开行，原通知任务首报，推进 30 秒续报，关行撤回。重开后关轮，迟答失效。带 `packaged-locate.mjs` 的 native 用例从 D 和 D=C 发起，A 原账开行触发实际提示，宿主签空定位和单条定位，逐次用 `checkReply` 反验。定向发现原文只到 A，仅见开启行且 `supported=false`。扣住撤回时 A 已不返旧行，放行后定位为空。另一条 node 用例沿用宿主夹具由 A 测试机钥直签提示走 hint 流，核互认提前截止、错目标、重放及在途失效。两例均未直接填 B 目录。
- **证据边界**。四机测试工作进程负责真实登记和权限，插件与宿主之间的固定实例交接在同进程用 API 替身完成。图谱对端、宿主轮次、连接、候选、管理来历及成员监视仍用原夹具，消费用临时单写文件。当时独立的 `packaged-cross-root.mjs` 探针还额外导出 graphSync 触发对齐。未验证跨进程交付提示、生产持续监视或实机，生产保持关闭。

### B 入站从本机图谱核 Accord

沿用上面的同次登记。宿主 `cd4d97e8`、协议 `880dd4ae`。四机夹具的 `deliver` 对好友入站断言宿主未交 `accord`，只给 hint 保留原投影。B 从网关原订阅取得本机锚、机证任期、封禁与认证来机对应的通道。插件用 `peer.endpoint` 对照本机绑定的 `peerNode`。本机 Accord 没有 B 自己的运行端点，B 端点的实值与持续有效性仍由宿主核对。

**修前断点**。从 `fcd9522d` 开始，仅去掉好友入站补入的 Accord，保留订阅和图谱对齐。单跑 provider node，第一次空定位预期 200 实得 404，退出 1。临时旁读确认 `incomingRequest` 已核销互认，交接摘要等于原文摘要。`locateReply` 已独立消费本人证明，插件在原 `packaged-provider.mjs:145` 读 `accord.spec` 抛错，未调用 `signLocated` 或 `openAccept`。反向只跑「B 入站本机封禁」时，旧投影仍让本机已封禁 P 的定位通过，报 Missing expected rejection，退出 1。

**复跑**。在文首归档准备和复制插件及测试后、额外导出图谱前，从插件仓根运行。修前复现用单独的临时目录，先执行 `git archive fcd9522d9cc30f74e84b1464f0c14a71611a9bf6 plugins/friends/lib | tar -x -C "$d"`，四机模式只留第一项。反向用例在文首临时导出图谱后，用 `node --test --test-name-pattern='B 入站本机封禁' test/plugins/friends/packaged-discovery.mjs` 在该临时目录单跑。修后用原样插件重新装配。

```sh
node --import ./test/coda-view-loader.mjs --test test/plugins/friends/{packaged-address,packaged-receiver,friend-graph-sync}.test.mjs
CODA_PACKAGED_ARCHIVE="$d" node --test --test-timeout=30000 --test-name-pattern='native mutual selection' test/plugins/friends/packaged-cross-root.mjs
(cd "$d/backend" && CODA_TEST_PACKAGED_PROTOCOL="$proto" CODA_TEST_PACKAGED_PLUGINS="$d" TMPDIR=/tmp node test/runner.mjs --import "$d/test/plugins/friends/packaged-locate.mjs" --test-name-pattern='mutual discovery from a native route to the provider node|native start-discovery via the archived receiver' test/friend-four-machine.test.mjs)
```

- 仓内 102 例通过。另按文首临时导出图谱后的两条命令，发现向量 60 例、持有机 1 例通过。旧投影无法覆盖 P、B、R、C 封禁或失效通道。封禁 A 后定位过滤、发现不委托。相关封禁投影冲突拒绝签答和委托。错来机、范围、端点、任期和轮次均拒绝，解绑、关轮和封禁后不能首次读取旧答。
- 互认两种方向各 1 例通过，助手查权和业务派发均为零。四机 2 例通过。node 用例三次定位提示数为 0、1、0，均为 200，签答截止等于互认截止。无提示的发现被拒且未委托。原账用例从 D 和 D=C 定向发现，仅返回开启的一条且 `supported=false`。关行但扣住撤回时 A 已返回空集，撤回送达后定位为空。成功答复均经正式 `checkReply` 反验。
- 工作进程实际登记，四机业务交接在同进程。固定实例交接用一次性 Request 映射，C 的对端运行证据由夹具补齐（服务记录、在线状态、互认标记和本侧根钥），图谱对端用临时 SQLite 与单跳流。宿主轮次、连接、管理来历和成员持续监视沿用夹具，证明消费用临时单写文件。未验证生产跨进程交接、持续监视、重启后持久消费或实机，生产保持关闭。

### 隔离清单的发现权限（宿主 19f4b1ad）

本次复跑用文首的依赖和归档准备、跨根全文件、复制临时插件及 `export`、带 `packaged-locate.mjs` 的四机 node 用例和 `ordinary scan`。仓内单独回归用 `node --import ./test/coda-view-loader.mjs --test test/plugins/friends/{packaged-address,packaged-receiver}.test.mjs`，无需外仓。

- **修前复现**。插件起点 `a3245d1529082ccb7877aa1fbb94a0446320dbd9`。在上述只读归档准备好后，执行下段。先加载宿主应用登记贡献点，再用原工作进程的组装方式写临时清单。普通包和隔离包都经 `readPlugin`。不给协议定义时，两者均报该流不在任何权限组。传入指定协议的 host 定义后，两者均明确要求在 uses 或 optionalUses 声明 accept-discovery。
- **工作进程**。修后跨根 6 例通过。可加 `--test-name-pattern='only the isolated friends manifest'` 单跑许可对照。实际启动 friends 并登记六流，取网关记录的当前提供插件。仅隔离包在有定义时通过发现许可，普通包仍拒绝。隔离包的读记录、manage、route、两条 start 和 accept-use 均拒绝。C link 和 B link 的无授权互认均通过。普通扫码单独通过。
- **四机回环**。加载钩子只在内存替换四机夹具给 B 手填权限的装配。B 沿用 `packagedManifest`，去掉夹具没有的 CLI 刷新和页面声明，工作进程探针按需启动。原 `machine` 写包并用 `readPlugin` 装载。保留原普通清单拒绝断言。夹具登记宿主协议定义，`watchHolder` 核网关记录的提供插件仍是当前实例，再以 `owned: false` 调 `plugins.permit`。未给实例直接放行。
- **结果**。原 node 用例通过。无提示时 discover 被拒，委托数为零。有效提示下，B 经受限 `openAccept` 和 crossing 只到 A，A 收到同一份本人签名原文。A 的临时 AccessGrants 原账经机主 manage 开一行，仅回该行且 `supported=false`。实例离线或关闭后即使提示仍在也返回空集。重开换代，撤回会中止在途答复，再请求不增加委托。错目标、改文、重放等原拒绝断言保留。
- **边界**。四机工作进程只做测试登记。原 `archivedProvider` 在同进程运行插件 provider，读 B 本机 Accord，使用临时 SQLite 和单跳同步对齐双签的本机图谱。固定实例交接、宿主轮次、管理来历、成员和连接持续监视仍用夹具，消费证明使用临时单写文件。未验证生产跨进程交接、持续监视、持久消费或实机。

修前探针从插件仓根在文首子 shell 内运行，使用独立副本，不改当前分支。

```sh
mkdir "$d/before"
git archive a3245d1529082ccb7877aa1fbb94a0446320dbd9 plugins/friends | tar -x -C "$d/before"
(cd "$d/before" && node --input-type=module <<'JS'
import { writeFileSync } from 'node:fs';
import base from './plugins/friends/package.json' with { type: 'json' };
import { contributions } from './plugins/friends/packaged.mjs';
import { default as records } from '@coda-console/protocol/schemas/friend-packaged-access/records-v1.json' with { type: 'json' };
await import('../backend/test/application.mjs');
const { readPlugin } = await import('../backend/src/components/plugins/plugin-rules.mjs');
const { usesRefusal } = await import('../backend/src/components/plugins/plugin-extensions.mjs');
const read = () => readPlugin('plugins/friends', { kind: 'builtin' });
const ordinary = read(), contributes = contributions(base.contributes);
delete contributes.records;
writeFileSync('plugins/friends/probe.mjs', "export * from './packaged.mjs'");
writeFileSync('plugins/friends/package.json', JSON.stringify({ ...base, main: 'probe.mjs', contributes }));
for (const plugin of [ordinary, read()]) for (const definition of [undefined, records.host])
  console.log(plugin.main, usesRefusal(plugin, records.host.name, { stream: 'accept-discovery' }, definition, false));
JS
)
```

### B 定位沿用本次互认截止（历史宿主 2770191a）

文首 `packaged-locate.mjs` 只在内存调整 `2770191a` 四机测试装配。D=C，R 每次新签一份 locate。C 对这同一份含签名请求的摘要签挑战，截止比请求早 10000 毫秒，也早于两证和提示。B 经原 HTTP 入站、`incomingRequest` 和 `locateReply`，由原插件处理器调用当次 `consumeLocate`、`signLocated`。宿主独立读取原提示索引、重建整份答复并签名。测试核 HTTP 200、正式 `checkReply`、提示原件及确切截止。

| 目录 | 修前插件 exp | 修前宿主 exp | 修后 Request.exp | 修后挑战与 Reply.exp |
| --- | ---: | ---: | ---: | ---: |
| 空 | 1797507334685 | 1797507324685 | 1797507287283 | 1797507277283 |
| 一条 offer | 1797507345998 | 1797507335998 | 1797507287371 | 1797507277371 |

修前另用 `git archive e2d8018c plugins/friends/lib` 解到空目录，将 `CODA_TEST_PACKAGED_PLUGINS` 指向该目录。只在临时加载钩子中旁读宿主 `packaged-location.mjs` 第 1143 行比较前的两份 exp。第一次空目录即 404，第二次跳过首个 `await check([])`，单条也在同一比较处拒绝，均退出 1。修后两次及撤回后的空目录均为 200。

原 `archivedProvider` 在同进程交付，读取 B 本机 Accord，复用发现夹具的临时 SQLite 和单跳同步对齐同一对签名声明，供插件核轮次和 `allowsHint`。A 经原 hint 流登记和撤回。宿主侧沿用四机夹具的轮次、连接、管理来历、成员监视和文件式证明消费替身。未验证分机 D 的 Owner、生产固定实例交接、持久防重放或持续监视。常规回归只需运行文首的 `packaged-receiver.test.mjs`，无需外仓。

### 宿主 2770191a 的双签复验

- 插件起点 `801cc00e47e94950a134afe59b273546baaf8433`，在只读归档上运行 `CODA_PACKAGED_ARCHIVE="$d" node --test --test-timeout=30000 --test-name-pattern='native mutual selection' test/plugins/friends/packaged-cross-root.mjs`。两组均失败，命令退出 1。原第 756 行期望第一次开流，实际 0 次。原探针只转交轮次号和信号。宿主 `backend/src/application/packaged-location.mjs` 的 `bindingReader` 在两个方向都按本机根、对端根、实际绑定机钥读取，`checkRound` 要求明确未关轮并验证双签和方向。
- 只套用本次 `packaged-cross-root.mjs` 的探针改动，模式收窄为 `native mutual selection, link on C`。C 已能开流，首次预期成功的选路返回 409。临时观察探针去掉信号后的字段，C 有 `roundId, closed, receiver, provider`，B 只有 `roundId`。当时 `provider` 落到普通读法，`provider-hint` 又拒绝传机号。
- 补齐 B 的绑定读取后，跨根 5 例和两种拓扑各自独立复跑均通过。C link 由 R 发起，B link 由 P 发起。每组仍为 4 次挑战、2 次成功，暂停回写后关轮拒收，重新对齐才恢复。独立本人请求仍被拒绝。好友定向 259 例、扫码及封装助手页面 32 例、协议 5 例、原提示登记 2 例和宿主普通扫码 1 例通过。提示登记沿用文末同进程装配。

### 历史宿主 b401e5f1

在插件起点 `0facdf41` 上，按上面的归档步骤只换宿主，跨根命令加 `--test-name-pattern='native mutual selection'`，两例均失败，退出码 1。C link 在末尾独立请求读到 0 包（原第 899 行），B link 第三次挑战未得到签答（原第 822 行）。两处观察都复制了处理器上下文。宿主 `record-streams.mjs` 的 `takeIncomingDiscovery` 只按原对象取一次 HTTP 交换，副本在读包前即被拒绝。

改用 HTTP 回写和解码器观察后，当时的复现命令均退出 0。跨根 5 例通过，两个方向另起进程各复跑 1 例通过。好友定向 258 例、扫码及封装助手页面定向 32 例、协议 5 例、独立 `packaged-holder.mjs`（含导入用例）50 例、宿主定向 9 例均通过。持有机实验与宿主定向同用本节的 `b401e5f1` 归档。

## 实测边界

沿用 backend 的 `test/friend-four-machine.test.mjs` 方法。每机独立临时 SQLite、机钥、合成根证书与锚、插件进程、HTTP 入口和 crossing。用回环网络和 Unix socket 模拟状态节点的拓扑、链路、拨号、离线和接收节点签头。分别跑 C link / B node、C node / B link，link 经 joinLink 登记，使用本侧 ID 和绑定的 peerNode，node 按对端节点名和网络 scope 认定。未连真实控制面。

临时目录复制本仓 friends 和锁定依赖。沿用正式清单的 `reservedAccordKinds`，去掉隔离环境没有 CLI 的资源刷新命令。隔离入口 `plugins/friends/packaged.mjs` 的 `packagedManifest` 沿用 `contributions` 读取正式定义，`activate` 先启动原 `main.mjs` 再登记。插件自己通过 `coda.stream` 挂六个处理器，再以本次随机 key 调 `coda.put`，监听本机记录，停止用同一 key 调 `coda.delete`。另一插件经正式权限调用 Accord 和 social。只统计目标种类的目录行，正常好友模块仍会发布其他种类。

### 兼容边界

- 比对协议 PR #147 的 `880dd4aeb2bf30c8feb5ef0e0b626ecb42437844` 与已安装的 6.72.0，`schemas/friend-packaged-access/records-v1.json` 字节相同。候选用例仍用正式版，互认用例单独加载上述只读归档。
- 用旧宿主 `d741bc974e748af61689f0b88e1bd9679e5cf780` 的 `readPlugin` 读取临时清单，确认能加载两条 incoming 声明。查该版 `transport/record-streams.mjs`，有记录时 `friendOpening` 按绑定和声明放行，`answerStream` 交给 `protocolCalls.open`，没有网关专用拦截。旧版仅核加载和路由代码，未实际发流。因此隔离入口不进入 npm 文件清单，生产仍按原清单启动。
- 指定宿主的 `answerStream` 在通用路由前截获该种类，同根 select 和跨根 incoming-discovery 挑战分别交宿主专用处理。挑战不会交给插件流处理器。

### 本机服务和轮次

**两个本机宿主各跑自己的 friends 工作进程。** 临时入口只包装登记和观测，原样加载 `packaged.mjs` 和 `main.mjs`。按 Mac 的 `ProductAPIFriendGraphTransport`，用各自临时个人根为每次 POST 签人证，绑定本机机钥、请求 ID、方法、路径与原文字节摘要。经本机 `mobileServer` 打开 `/v1/plugins/friends/views/friends/instances`（session、args 均为 null），用返回的实例访问 `services/graph-sync/v1`，结束时签名调用该实例的 `stop`。不加载页面。宿主核人证并把身份交给具名服务。首次 push 改签给错误受众但仍发往本机，得到 401 和 `proof_audience_mismatch`，再扫仍空。

双方先从空图谱、空授权、无提示和无定向地址开始。原生信封为 `{v:1,id,op,input}`，peer 为 null，逐次核回包版本、id、ok 和结果。每份 claim 或 close 只在签署端提交一次有效 push，结果为 stored。接受端用本机 scan 返回的 epoch 和 Head 做 fetch，核对收到的 init 原件，此时两边都无有效轮次，Route 失败且未开好友流。再由接受端签交 accept。沿用网关的 Accord 订阅、事实变化通知和原计时器。在回环升级处核签开隧道票据，确认两向 friends/graph-sync 均为本机到对端单跳。用宿主 until 只读观察进展，由每例 30 秒总时限约束。

两边先各自用普通 `friendRounds()` 检查对齐，再按本端角色读取互认双签，逐份比对原件，各自就绪即由本侧宿主交接。登记自行复核并发布。首次落库时同步检查，另一侧还没有发布行，本侧也没有对端原件。没有从测试传入轮次或同步标志。只在本机主动对指定根完整扫完、已验事实提交且待推获接纳后，按本机锚和对方根折叠认定。另见 `friend-graph-sync.test.mjs` 的隔离机器实验，覆盖首批已有双签但未扫完、迟到应答、不同轮、清空再恢复、换轮、换根切回、解绑、无关更新和停止。单测的宿主与处理器依赖替身不作为跨根成功证据。

发布经工作进程调用 Accord。接收从宿主取原件和来源，以独立只读 SQL 查询当前版本。候选用例在两侧宿主装入正式 wire 与 profile。地址操作在真实 `withPackagedBinding` 回调内执行，测试模拟把快照交给工作进程和进程内的取消信号。宿主自己的监视和取消、插件登记与图谱的取消均为真实路径。没有从一端向另一端注入 UUID 或互认结果。仅候选竞态用探针扣住 B 的发布结果，观察落库后经 B 的视图实例提交本人签名关轮，检查在途发布与原候选信号已中止、晚答被拒和地址撤回。C 经原图谱同步获知关轮后也撤回本机发布。

### 地址与隔离

- 其他插件直读、代发、空受众撤回均被宿主拒绝。经 social 读、发布和撤回也被拒绝。网关单测另验旧 outbox 丢弃发布及撤回、普通排队项仍可发送。没有有效轮次时插件拒绝发布，缺本地登记时宿主拒绝交接。
- 两向通过 `RecordDirectoryHost.request` 取快照并等实际跟随落库。每向各一条，机器直签不带 cert，唯一受众和记录 ID 都是目标机钥。用 `checkGatewayAddress` 核原件，拒错来源、同根另一机器、投影、篡改与被替换版本。同 R 的 X 在 B 获接纳后仍看不到给 C 的地址。仅测试观察者跨库比对 UUID 与实际记录。
- 两端分别用 `withPackagedBinding` 的 incoming、outgoing 和 `checkLocalBinding` 核本地唯一记录、空 spec/status、归属、机钥和端点。宿主的 `localGateway` 调真实 `runningStreams` 核运行实例。未发布时要求候选会失败，发布后 `requireCandidate: true` 在两端双向读回目标 UUID。此检查只证本端。
- 同一模块重复启动、另一模块实例争用登记均被拒，原记录与运行实例不变。探针释放真实 incoming-use 句柄，缺流立即取消 B 在途检查。B 尚未停止，轮次与实记录仍在，已自动撤回。C 观察到撤回后拒绝晚答。取消 B 的单次核验也会撤回，此时六流仍在。注入第四条流登记失败和写入后订阅失败，核无残留记录，重登全部六流成功，旧实例仍失效，新 UUID 必须重新发布。B 移除 node 后取消旧候选并自动撤回，重新接纳和对齐不能复活旧操作。
- B 给同根另一机 X 单独发布后，取消 X 的核验只撤 X 那行，给 C 的原件不变。换号时在工作进程内扣住 Accord 已提交的旧发布回执。停止登记并重登，确认新输入已入队、目录仍为旧版本才放行。旧发布以 AbortError 结束，新 UUID 版本升高，旧候选被拒。全程没有等旧撤回再交新输入。
- 实测工作进程内停止再启登记，并在两端主动调用隔离入口的 `deactivate`，确认旧运行实例失效且记录清空。没有测试整机重启、崩溃清理或生产监视器。宿主 `PluginHost` 可拒绝已退出当前代的工作进程写记录。若遗留记录，插件拒绝抢占或删除，需宿主确认归属后清理。

### 仅候选阶段的边界

1. 先让 C 接纳 B。B 对 C 的 runtime 入站为空，withPackagedBinding 在查询运行服务前拒绝，C 的 renew 被拒。再让 B 接纳 C，两向 binding GET 与接纳前深等。双方各执行一次成功续交换，此阶段 C、B 实收 binding PUT 分别 2、3 次（B 含一次被拒）。`renew: true` 走 Friends 的校验及写绑定路径，成功只回 ok 和被接纳作者，可能更新状态。它不提供只读、绑定本次请求和当前双方服务的签答。
2. 两端分别用 nodeCaller、boundFriend(runtime)、packagedEndpoint 验本侧根和在线端点。本机快照不能拼接成互认。断开 B 后 C 仍能读旧投影，实时端点为空，GET 返回 502 且 B 收到 0 次该 GET。另根证书替换被锚拒绝，清除 C 证书后其本地门禁拒绝，B 新 GET 见裸机，旧绑定仍认 R，B 向 C 续交换仍成功，C 已因关轮撤回地址。未模拟成功迁锚。
3. 缺 ID 时 friendStreamOf 拒绝，目录 ID 能组成路径。两条 incoming 均拒绝同根预检 GatewayQuery。matchesPeer 拒绝仅有绑定和地址的投影，地址不能解作 GatewayProof。只有六个插件处理器的拒绝检查直接使用普通插件上下文。原候选用例两端好友开流、HTTP 流投递、授权读取和业务派发均为零。

### D=C 无授权互认

每个方向另启一对隔离宿主，复用上述登记、图谱、绑定和目录。基于宿主四机测试的 D=C 装配，在临时宿主创建 MachineRecord，状态节点只列本机 backend 在线，C 使用启动时发布的本机 host，B 的 discovery 由宿主处理。配对设备查询用测试 Bearer 映射到 phone，身份、网络拓扑、签头和平台资料均为临时环境。图谱和 Route 各走真实移动 HTTP 入口和人证校验，没有启动 Swift。

- **C 的证据**。R 用临时根私钥签给 C 的人证，绑定请求 ID、方法、路径和规范 Route 正文摘要。C 经 requestPackagedSelection 在本机定位、签验 Owner，按 P 从认证绑定和本机目录选出 B，重核本机记录、运行服务和轮次。真实 friends.openStream 经 crossing 只向 B 的实记录发一次 incoming-discovery。
- **B 的证据**。B 从原连接认证来机，在 answerPackagedDiscovery 内读前核反向接纳、C 的定向地址、本机唯一网关和本轮。按本侧通道、端点、scope、证书和记录验 MutualQuery 后签答。C 在原等待内验签、消费，再签 Selected。实验观察实际校验调用，按发现向量的字段集解码每次出站正文，核两端通道、服务与记录、挑战和 Route 摘要、期限及 Selected 双证和签名。重放同一 Route 不再开流。
- **计数**。每种拓扑各 4 次挑战，依次是 B 缺轮次交接拒绝、首次成功、签答延迟后失效、新轮成功。每次核对本次 Route 摘要、轮次、通道、两端记录和机钥目标。四个 nonce 互异，且各自与 Route 的 nonce 不同。只有单签、仅有地址未交接轮次、错机主、撤回后或新轮请求旧轮号都不开好友流。撤回后重发同一 UUID 也拒旧版本。两端先核临时授权账为空，不登记提示。观测期间 accessGrants 的 list、packagedStatus、preparePackaged，宿主 checkHint、protocolCalls.open 和 PluginHost.streamRecord 各 0 次。这四次跨根仅有规范挑战，没有 Owner、人证、本人业务正文、提示或业务派发。另在每组末尾发送一次本人请求验证拒绝，见「真实入站到哪一步」。
- **失效**。C link 暂停在 C 已收齐 HTTP 签答、尚未交回宿主时。B link 只截住目标 POST 的一次 `ServerResponse.end(bytes)`，此时 B 已签答，原 `send` 已调用 `writeHead`，正文尚未交付。两组都用当时的 C 快照独立验签。只暂阻图谱隧道升级，暂停侧向本机图谱提交根直签 friend-close。等工作进程取消传回，本端已无轮次，对端工作进程仍读到旧轮次。B link 组此时已确认 B 的原响应被销毁且未写完，C 的第三次开流失败，Route 未成功。没有替换 `send` 或读取它的内部异常。
- **恢复**。等到当次真实图谱升级请求被扣住，对端仍读不到该 close。放行同一请求后，对端信号中止、原轮次消失，scan 和 fetch 读回原签名 close。等两份地址撤回，重新双签新轮、发布地址。C link 组原开流信号持续中止，此时放行旧答，C 解出原证明，未进入证明核验，Route 失败。B link 组原 HTTP 响应仍未完成。两组都拒绝旧轮号，只有新请求在新轮成功。每组 C 的宿主只核验两次互认证明，分别对应首次和新轮的 Selected。

### 分机选路与本人定位

同一用例将 D 从 C 分出。D 和 C 共用临时个人根，各有独立 SQLite、serviceID、机钥和根直签机证。D 不装 friends，没有好友绑定或拨号对端。状态节点按四机夹具的 `/backends` 和 `/forward` 模拟同空间连接及接收节点签头。B 仅和 C 互连。D、C 的独立成员机证取自对端当前 certInfo，成员变更接对端 watchPackaged。连接和通道存续信号由测试控制，图谱轮次按下节探针交接。

1. 缺校验器或缺成员监视且无本机轮次来源时，D 的机主列表为空，route 和 start-discovery 均为 404。正例先签机主人证读 `/v1/snapshot?listing=2`，核 D 的唯一 coda host、C 和 B 各自的唯一 friends gateway。等原目录跟随取得机钥和记录，D 本地副本的来源、UUID、修订及内容与 C 原件一致。仅有候选未交接轮次时不开好友流。双方轮次就绪后，撤去 C 的独立 D 机证来源，只发出第一跳挑战，仍不开好友流。
2. R 的产品人证只发往 D 本机。D 经 crossing 对 C 的实际服务和网关连续两次 select，先验 GatewayProof，再送 Route 和 Owner。C 核来机与 Owner，沿上述两向 node/link 路径与 B 互认。检查入站来机、人证和授权头未转发、原文摘要、记录 ID 和有效期。D 执行 checkSelected，另用原协议复验并拒绝另一 nonce。沿用前四次挑战、撤回、普通好友记录和换轮对照。
3. 再扣住已通过同根 HTTP 返回的原 Selected，先独立验签，再断开同根连接、触发失效信号，确认在途请求中止。恢复连接后才释放原答。旧答及重发旧 Route 均未被 D 接受，新 Route 成功。全程无助手授权和提示，查权、提示校验、插件业务递交均为零。
4. 另签新 requestId、proofId 的 locate，经 D 本机 start-discovery。D 验本人请求并重新定位 C，C 经 forward-discovery 核 Owner 和 Request，向 B 只开一次互认流。B 签 GatewayProof，C 复核本次摘要并消费待答。首个断点为 `packaged-location.mjs` 的 `deliverForward`，抛出 `unsupported`，D 收到 409 `handler_error`。宿主能观察六流登记，缺少把当次证据交给固定运行实例、认证其受限开流回调的能力。没有补入 forwardReceiver。C 工作者未接到业务，B 未收到定位正文、未消费本人定位证明、未读提示或签 Reply，D 未执行 checkReply。该拒绝不计作发现通过。

### 最早的生产缺口

**同进程读取。** C 从 `friendRounds('receiver').current(R, P, b)`、B 从 `friendRounds('provider').current(P, R, c)` 取本机一次折叠的双签和绑定信号。B 另用 `friendRounds('provider-hint').current(P, R)` 核同身份提示，只取根对任期。宿主 `guarded` 通过 `watchEvidence` 同步重读并比较两份签名和信号身份。`friend-graph-sync.test.mjs` 的两种邀请方向用例验证 P 本机重签及 R 重签同步到 B 后，绑定信号不换，重读可见新签名，修改读出的原件不污染后续读取。

**跨进程探针。** 两端各从本机锚和绑定取三元组，按本侧宿主安装的角色调用本机工作进程。探针原样返回除信号外的字段，保留实际信号供第二次调用等待中止。宿主侧只对原三元组返回这份快照和稳定的本地信号，收到通知后取消。没有从请求、候选或对端补声明，也没有复制一次性请求上下文。

`PluginHost.contribute` 是异步调用。快照安装和中止通知都有空窗，同轮重签不会中止信号，宿主反复读取快照也看不到新签名。实验只按通知抵达顺序断言，未验证进程崩溃、实例切换或丢通知。生产仍缺固定工作进程实例的可信交接、同步重读与持续即时失效，缺失时须拒绝。没有新增产品接口、自动发布或生产装配。未验证实体分机、A 的查权和业务转送、发现结果及页面导航。

## 两端网关的隔离发现实验

本节独立于前面的宿主回环实验。验证插件 C 与 B 的登记处理器，**本节的替身不计入上面的宿主互认证据**。使用 Node 24，在本仓根执行。6.73.0 未发布，临时目录只读挂入协议 PR #147 的指定提交，Ajv 用 friends 锁定的安装。没有修改工作树的安装解析或锁文件。常规测试不加载本节脚本。

```sh
(
  set -e
  npm ci --prefix plugins/friends --ignore-scripts --no-audit --no-fund
  d=$(mktemp -d)
  proto="$d/node_modules/@coda-console/protocol"
  trap 'chmod -R u+w "$proto" && rm -r -- "${d:?}"' EXIT
  mkdir -p "$proto" "$d/plugins/friends" "$d/test/plugins/friends"
  gh api repos/coda-console/coda-protocol/tarball/880dd4aeb2bf30c8feb5ef0e0b626ecb42437844 > "$d/archive.tgz"
  tar -xzf "$d/archive.tgz" -C "$proto" --strip-components 1
  chmod -R a-w "$proto"
  ln -s "$PWD/plugins/friends/node_modules/ajv" "$d/node_modules/ajv"
  cp -R plugins/friends/{lib,main.mjs,packaged.mjs,package.json} "$d/plugins/friends/"
  printf '\nexport { graphSync };\n' >> "$d/plugins/friends/main.mjs"
  cp -R "$d/plugins/friends" "$d/plugins/receiver"
  cp test/plugins/friends/packaged-discovery.mjs "$d/test/plugins/friends/"
  cd "$d"
  (cd "$proto" && node --test test/friend-packaged-discovery.test.mjs)
  node --test test/plugins/friends/packaged-discovery.mjs
)
```

- **实际运行**。两份临时副本各自启动原 friends，仅多导出已有的 graphSync 来投递 Accord 快照和手动对齐。两侧临时 SQLite 接收根直签声明，经原单跳图谱同步，C 与 B 各用 `friendRounds()` 核本轮。只向 `packaged.mjs` 经 `coda.stream` 登记的处理器交付 Request，走来源映射、记录 ID、取消检查和原 receiver、provider。正式向量的 HintAck 摘要、定位签答、发现原文与目标逐项核对。另用新根临时签名验证同轮号隔离，用向量测试钥匙重签撤回、错档和混入可用项等反例。协议仓自己的测试另跑，不计作插件互认。
- **模拟边界**。测试宿主模拟插件 API、真实记录所需的快照、图谱连接、时钟与失效事件。D 的原生来历、成员、机证及 C/B 的实记录与运行状态由测试宿主交接。用向量测试钥匙和本次登记 UUID 为每个操作单独签挑战及证明，实跑 `decodeMutualQuery`、`checkMutualQuery`、`checkMutualProof`。未在连接上挑战。一次交接及消费只用进程内 WeakMap 模拟，按请求对象交接，按当次 peer 核对并取走原操作摘要。限定签答 `signSelected`、`signLocated`、`consumeLocate` 去重和 A 的 `openAccept` 对端答复也由测试替代。未验证持久消费、跨机委托签名、A 的授权或撤销裁决。没有接触真实授权、助手或标注。
- **实际出站**。D 经 C 与 D=C 各走一次选路，选路零业务开流。每组经原受限开流参数送出五次，依次为空定位、登记后定位、定向发现、下一页和撤回后定位。测试接线把原字节送进 B 登记的 incoming-discovery，逐次比对实际路径、头、正文和次数，只有两次发现委托给 A。另验同轮另一根不可见、错误证据零转送、过期或重放拒绝、已签选路不重签，以及 B 回包被替换后 C 独立拒绝。关轮、解绑、换根和重登走真实图谱或登记失效，断线与换证在本节模拟宿主中止信号，撤回走登记的 hint。本机证书任期另由 `friend-graph-sync.test.mjs` 实测，Accord 通知锚、有效标记、机钥、起止时间改变会清空就绪轮次，切回也须重做完整对齐。均核在途取消和晚答丢弃。
- **C 插件业务流仍缺的交接**。C 宿主须在专用入口核 D 及 Owner、绑定、候选和运行实例，挑战后原子消费并在依赖失效时中止。内部 `evidenceFor` 的 `consumed` 是这次操作的核验结果，含摘要、档位、轮次、B、通道与端点、双方 serviceID 与记录 UUID 和截止时间。若已完成 select，交接对应 `selected`，否则仅允许宿主按本次 Route 限定签答。转送须由宿主把原 `peer.openStream` 限于本次绑定并在发送前复核。缺交接拒绝，插件不发挑战或持钥。
- **B 插件业务流仍缺的交接**。`answerStream` 须在 `PluginHost.streamRecord` 交付前区分 A 的真实管理来历和 C 的好友来历，在 `withPackagedBinding` 等宿主核验内确认实际服务和本次互认的一次消费。普通 `coda.stream` 没有给 `packaged.mjs` 的 `evidenceFor` 提供这些证据、独立租约监视与同步取消，也没有给 `createPackagedProvider` 交付上述三项限定能力。测试里的摘要字段只描述可信交接结果，不能从入包或 caller 读取。宿主未接线时保持拒绝，不新增 IPC、路由或签名接口。

### 登记处理器返回后、正文首次读取前

用上节命令复现。只看最初的六例时，把最后一条命令换成 `node --test --test-name-pattern='返回 Response 后' test/plugins/friends/packaged-discovery.mjs`。对比旧实现时，在上节复制 friends 文件之后、复制 receiver 之前插入以下命令，保留当前测试。

```sh
for file in packaged-provider packaged-receiver; do
  git show "1f3c1e7744f39564c51116b059c5b3d732730145:plugins/friends/lib/$file.mjs" > "$d/plugins/friends/lib/$file.mjs"
done
```

先等原处理器返回，再在 B 通过 `hint` 撤回并重报或结束原租约，在 C 则取消本次上游证据，最后才读原 `Response`。旧实现的 `finally` 已结束操作，六例均能读出向量原文。修复后六例均拒读。当时的插件隔离实验 43 例通过，另核有效时的原文、头、状态与次数，正常续租、无关好友、空定位、关轮、换根切回、服务变更、重登、截止与清理。

**最早不可观察的位置**是本跳调用方从正文流取走唯一一块字节时。插件无法观察其后的宿主缓冲和 HTTP 完成，也没有这段期间的取消交接。实验中 C 读完 B 的原文后，只有 B 收到的撤回不会通知 C，C 仍按本次本地信号和期限处理。A 改账而通知未抵达 B 也不能视为 B 已知撤回。本节的业务正文实验没有覆盖宿主 HTTP 回写，生产入口保持关闭。

## 从提供方网关到持有机

持有机历史实验按文首注释用 `b401e5f1` 归档运行。`packaged-cross-root.mjs` 先验证真实入站的拒绝。`packaged-holder.mjs` 导入上一节的用例和共用夹具，另跑 1 个独立的 B→A 实验。两段的临时机器彼此独立，不能合算成一次贯通的发现。

### 真实入站到哪一步

- 在上述两种拓扑各一次成功换轮选路后，用当轮 R 直签规范 discover，经 C 的真实 `Friends.openStream` 发到 B 的实际 UUID。已核好友绑定，B 的 `answerStream` 在通用分发前截获，`answerPackagedDiscovery` 重核本侧绑定、候选、轮次并读完原字节。没有 `role` 的 Request 进入 `incomingRequest`。每组观察到 `decodeStream` 一次，入参逐字节等于原文，解码结果交给 `checkIncoming` 一次并通过。最终对外为 `not_found`。按该宿主源码，此处缺少可消费的同一请求证明（`only(matches)`）。本实验没有提供持续通道任期，B 不会保留跨流证明，先前 Route 的摘要也与本次 Request 不同。两组均未进入 `decodeMutualQuery`，未创建 `delegationSource`，未调用 `ProtocolCalls.open`、`PluginHost.streamRecord` 或查账。这里的目标为临时机钥，不接 A。
- 另用原工作进程的 `coda.openStream` 做拒绝对照。`adapters/plugin-modules.mjs` 清掉自带的委托与上下文头，带 `delegateFriend` 时附上目标和异步局部的 `friendContext`。普通调用没有该上下文，`components/plugins/plugin-host.mjs` 在 `delegation` 检查处返回 `forbidden`，进入 `answerPluginStream` 零次。去掉委托则进入一次，返回 `not_found`。通用好友流原本需要宿主在活跃入站上登记绑定插件和来源的上下文，随信号结束而销毁。此处没有伪造或移借上下文。
- 即使具备上下文，按 `transport/record-streams.mjs` 代码，`answerPluginStream` 只解析普通记录路径，`PACKAGED_ACCESS` 分支却要求已委托路径、无待转委托对象、无派生上下文且主体为 backend，先于通用转送拒绝。这个分支条件由源码核对。生产需宿主在已核好友入站内交接本次业务互认、来源、持续取消和只向指定 A 发原文的能力。现有清单与权限不变，缺交接继续拒绝。

### 隔离接通后的实测

1. 只读加载宿主 `test/packaged-ingress.test.mjs`，用其套件的 collect 模式跳过用例注册。Node 加载钩子仅在内存导出 `holder`、取出原夹具局部变量和 HTTP 原答字节与头。沿用 `management` 的临时项目、封装与锁资料、三条原授权、机主人证及真实 `AccessGrants`，再认领一条 R 的相邻目录授权。B、A 取同一组临时根、机钥、机证、成员目录、C 绑定和手动时钟。B 用原 friends 的 SQLite、图谱同步和 `friendRounds()` 对齐同一对直签声明。A 独立折叠这对声明，声明交接和轮次信号由夹具提供。
2. 复用插件 API 替身，B 的六个处理器由 `packaged.mjs` 登记，网关写入宿主 `Protocols`。C 的记录在独立临时库登记，未运行 C 业务。A 用原夹具在本机协议上提供的 serviceID 记录。B 从三处读记录和流定义。先空定位，直接发现拒绝，零委托。A 经带机主人证的 manage HTTP 只开 R 的目标行。错轮、有效但来自另一机钥的提示和坏签名均不入索引。A 签名 offer 登记后，定位只回原提示。非本人签名或错受众不委托。
3. B 发出的 record、name、method、suffix、search、JSON 头、delegateFriend、正文逐项与 A 的 serviceID 和原始 Request 核对。用实际参数生成 `streamSubject`，原 `Friends.delegationSource.issue` 复核认证绑定并签给实际目标，经 `crossingOf.openStream` 送原字节到 A 的 `mobileServer`。没有用夹具的 `post` 重建请求。A 只收专用 delegated POST、friends 来源、认证成员 B 和本机目标，验委托、端点与证书、同轮声明、本人签名与完整请求摘要，消费证明，再从原账筛选并在回包前重核。每次成功查询一次委托，HTTP 原答与 B 返回逐字节相同。验签后只有目标行的 ID、当次代次、展示名和 `supported=false`，无旁人、普通行或相邻目录。原证明重放由 A 拒绝，签完委托再换另一份有效原文返回 404，替换真实答复签名被 B 拒绝。
4. 模拟到 A 断路只尝试一次，报 `holder_offline`。实例离线返回空，两者均不改授权文件。管理关闭后原提示仍在，重签查询已为空。签名撤回后定位为空、发现零新增委托。重开换代，重报后只见新代次。截住 A 已发出的有效签答，关闭再撤回，B 中止并丢弃晚答。合计 9 次定向尝试，除模拟断路外 A 收到 8 次 HTTP 请求。原扫码邀请仍认领到同一授权 ID。

**隔离边界**。B 的当次互认消费摘要、C 运行状态和插件开流交接为测试输入。好友来源取自夹具接纳原签名绑定后的 runtime 重读，未从真实 C 连接传入。A 主动发提示、管理来历、续租及长租约监视未接入。B 的定位签答和内存去重沿用上一节。状态节点签头、网络可达性、A 对 B 的证书与在途委托来源跟踪、成员持续失效通知及文件式证明消费沿用宿主测试替身。未验证生产持久消费、自动重发提示、真实双机或 use，未操作真实授权和标注。

## Mac 好友页到本机导航（历史实验，both 见末节复测）

**只验到原生接纳导航。** 插件 `b794a0e9466b0bac970492b687ad72ed27171ce8`，Mac 客户端 `5628f15ee0b17227c237e4dd0c3133540163c4e5`。与上面的网关实验分开运行。未连真实双机、查授权或打开助手。该版 Mac 的 `PluginViewWindows.provide` 要求有 `packagedService` 才装配导航，`Sources` 中未找到生产赋值。缺少该来源时页面仍可读好友，入口隐藏。

### 复现与替身

Mac 上用 Xcode、Node 24，在插件仓根运行本次交付附件 `friends-webkit.sh`。把 `CLIENT` 设为含指定提交的本地客户端仓根，`DRIVER` 设为附件路径。脚本只读 Git 归档，在临时目录用 `npm pack --ignore-scripts` 打包，逐一比对包内 `view/index.html`、`view/app.mjs`、`view/packaged-navigation.mjs`、`lib/machine-record.mjs`，用临时 Swift 包构建 CodaCore 和独立窗口。

```sh
CLIENT="$CLIENT" bash "$DRIVER"
# 看到 WAIT FOR CLICK 后，在 Friends Trial · temporary 点一次「封装助手」。
CLIENT="$CLIENT" bash "$DRIVER" --click
# 仓内已有回归，按文首安装锁定依赖后运行
node --import ./test/coda-view-loader.mjs --test test/plugins/friends/{friends,machine-record,view-*}.test.mjs
```

- 非持久 WKWebView 用 `PluginViewDocument.host`（mac、document）、`page`、客户端标准库和包内原页面。沿用 `PluginViewGeometry/Rig.swift` 的文件响应方式和独立世界探针。脚本操作详情和方向标签、读取 DOM，不注入页面监听或改写 `window.coda`。
- 驱动按 `CodaUI/PluginView.swift` 转交消息，复用其 listener，未运行整个 AppModel 或 SwiftUI。原页发出 `watch {name:"friends/machine@1", machine:null, filter:null}`，原参数进 `FriendPackagedNavigation.observing`。经 `PluginViewInstances.exchange`、`PluginViewDocument.scoped`、`answered`，先回页面，再把实际 reached 实例和同一答复交给观察者。ready 接上 listen 和 loaded。变更走实例 receive、change 和 changed，原生提示经 `window.codaViewEvent` 回原页。
- 测试提供成员、安装情况、视图描述、实例 ID、目录响应和资源空答。用包内 `machineRecord` 从临时 Accord 摘要生成记录，目录补 owner 和 id。成员外行在首答和后续变更都被过滤。借用客户端 `PackagedWorld`、`FriendGraphNode` 提供临时身份、机证、机主状态、服务登记和内存同步端，授权置空。实际签署双方声明，经 `AccordFriendGraphCoordinator.packagedHints` 核验轮次和候选。测试用当前文档实例核对有效性，模拟本机服务来源和窗口打开回调。

### 观测结果

| 场景 | 页面、订阅与入口 |
| --- | --- |
| D 本机无插件，只有同根 C 连到 P | `PluginViewAnchors.mac/described/directory` 先试 D，回退 C。文档机、订阅机、行 owner 均为 C，订阅实例等于文档实例。先无可信信息，后补齐，只有 P 的「TA 授给我」显示按钮，另一人和反方向无按钮，计数一直为 0。 |
| D=C，服务和轮次先就绪 | watch 先到，ready 后原生通知，打开详情切入「TA 授给我」即见按钮。 |
| watch 答复晚于删除 | 同实例 DELETED 先到，迟到的首答未恢复好友或提示。ADDED 后恢复。打开详情时删除也会收起详情并清空提示。 |
| 登记、轮次与文档变化 | 三字段相同的重新登记替换按钮并保留焦点，旧节点脚本点击没有 open。关轮、仅一方重签、处理器停用或机主受限时隐藏。双方新签、服务恢复后重现。退出再用相同根登录，旧文档收到 MODIFIED 也未恢复入口。 |
| D 也提供视图，仍只有 C 连到 P | 本机优先选 D，C 行可见，D 自己的记录无通道。原生只取文档机持有的行，无提示。模拟 D 离线，页面向 C 的新实例发出 `again:true`，文档仍属 D。原 listener 在 D 实例消失时关闭导航，`OpenTarget.packagedDocument` 返回 nil，按钮仍隐藏。此限制在 Mac 侧，插件未换写 owner 或自行选锚。 |

无点按的五组均为 `open 0 admitted 0`。在 D 无插件组，用系统界面自动化在独立前台窗口点一次原按钮，保留 WebKit 用户激活、主帧、窗口可见性和活动文档检查。收到一次 `open`，原参数为 `{machine:null,target:{view:"friends",args:{packagedAccess:{providerRoot:P}}}}`。经 `OpenTarget.packagedProvider` 和 `navigate` 重读一次，回调一次。测试延迟空答复至机主受限，按钮未恢复。未向页面回传助手数据。仓内 Node 用例的模拟事件只作回归，不作为这次点按的证据。

## 两台都提供好友页，只有 C 连到 P（both 复测）

**需求分支打包页与修复后的 Mac 可以配合，npm 已发布页仍不显示入口。** 同一台 Mac 上分次运行，插件归档取 `0f455f37636ce2f151d4d22ebc43e873c8ecf625`，本地 `npm pack` 得到 friends 0.43.5。另直接解包 npm 的 `@coda-console/friends@0.43.4` 作发布对照。以下均为 D 文档收到 C 行、已有双签、补齐可信服务后的观察。

| 页面 | Mac | 原生与页面结果 |
| --- | --- | --- |
| 分支包 | `80f4ab7afd0712c2e78568ca48e2d7a97cfc9d4d` | 旧导航只认实例机持有的行。未调用 read，通知 0，按钮 0。 |
| 分支包 | `c240ea724e826534e8bbab4a9b922bebf33970ab` | P 的 owners 为 C，候选为 C。通知 1，P 的「TA 授给我」有 1 个「封装助手」，计数仍为 0。 |
| npm 0.43.4 | 同一修复版 | 原生发出 1 份 P 提示，按钮 0。该包 `view/app.mjs` 没订阅 `packagedNavigation`，`view/packaged-navigation.mjs` 的 `current` 恒返回 null。分支已有订阅，无需再改页面。 |

### 复现

在插件仓根按文首安装锁定依赖，使用 Node 24、Xcode 和 bash。导出 `CLIENT` 和 `BACKEND` 指向有上述 Mac 提交及下述宿主提交的本地 Git 仓根。新脚本与脱敏日志分别在 Coda 附件目录的 `friends-webkit-both.sh`、`friends-webkit-both.log`，旧附件未替换。日志按每次运行分别给机号、实例、记录、根与轮次编号。

```sh
set -e
driver="$HOME/.local/state/coda/data/uploads/friends-webkit-both.sh"
BEFORE=1 bash "$driver"
bash "$driver"
RELEASE=1 bash "$driver"
bash "$driver" --idle
# 等待 WAIT FOR CLICK，仅在 Friends Trial · temporary 窗口点一次「封装助手」
bash "$driver" --click
node --import ./test/coda-view-loader.mjs --test test/plugins/friends/{friends,machine-record,view-*}.test.mjs
```

### 走过的路径和替身

- 原驱动把 key `local` 当成 id，又用 `anchor.machine == c` 限制候选。此次临时副本从宿主 `2ed376f69d8274ae4cc77c98e8b1ac1ea2b3503c` 归档导入 `backend/src/components/protocols/record-rules.mjs`，对包内 `machineRecord` 的结果补实际 owner 和 `recordId(owner, 'friends', 'friends/machine@1', 'local')`。日志 old、new 首组中 D=id1，C=id2，C、D 的记录分别是 id3、id4，两个实验各用新生成的身份。
- 两版用相同夹具提供空间成员、安装与在线状态、机主准入、临时证书、服务登记和空授权。D 有本机宿主，好友列表为空。C 有绑定及认证摘要，网关处理器绑定 P。测试生成并签署邀请和接受，经内存图谱端同步。按各版 `AppModel+FriendPackaged` 的调用方式接线，旧版按 opener 查同一份服务表，新版将导航算出的 owners 原样传入，独立遍历当前范围成员取得服务候选。实际由 `AccordFriendGraphCoordinator.packagedHints` 核轮次及成员、服务，驱动不生成提示。未运行完整 AppModel，成员范围变化用服务查询范围模拟，未改页面的成员快照。
- `PluginViewAnchors.mac/described/directory` 自选 D。非持久 WKWebView 载入原包、客户端 host/page 脚本与标准库。独立脚本世界操作详情、切方向和读 DOM。原页发出 `watch {"filter":null,"machine":null,"name":"friends/machine@1"}`。原参数进 `FriendPackagedNavigation.observing`，经实例 exchange、scoped、answered，页面先获答，观察者收到同一答复和 reached。文档、活动实例和 reached 均为 D 的 id5，行 owner 仍为 C、D。ready 接 listen 和 loaded，增量经 receive、原 listener 和 changed，通知经客户端事件入口回页。消息转交、目录答复、变更队列、普通资源空答和打开回调由驱动提供。没有替换 window.coda 或调用页面回调。

### 失效与点按

- 两版各跑 6 组不点按实验，全部 open、接纳均为 0。D 无插件回退 C 和 D=C 均能显示。无导航、只有目录行而缺可信服务时隐藏。修复版 both 中另一好友及反方向均无按钮。D 的无关 MODIFIED 未重发提示。C 删除会撤提示、收详情，删除先于首答时迟到快照也未恢复好友或提示，ADDED 后重现。
- C 退出候选范围、处理器停用、机主受限、关轮或只有新邀请时隐藏，恢复范围、服务、机主或新轮双签后重现。同值重登记替换按钮并保留焦点，脚本点旧节点无 open。同根重登后旧文档收到 C 更新仍隐藏。另让 D 实例消失，页面带 `again:true` 改向 C 新实例订阅。原 listener 关闭导航，`OpenTarget.packagedDocument` 为空，C 再更新也不能让旧 D 文档打开入口。
- 无点按未触发助手请求、业务签名或助手查权。实验的 API 网络端和签名钥匙读取一旦调用就失败，未接真实授权账。夹具签证书与图谱事实另计。原页普通资源查询仍发生，both 首次提示前后 `coda/resource-grant@1` 的 list 均累计 10 次，post 均累计 14 次。首轮点按已验完晚答，随后驱动断言等待期间所有 post 不变而失败（first-click，退出码 133）。静置 6 秒也有两台各一次 `agents.list`、`borrowed.list`，对应原页 5 秒轮询。驱动改为核对这两类消息且无新增 list，保留原时限，独立重跑通过。
- 两次分别只在独立临时窗口用系统界面自动化点一次原按钮。保留原页可信事件、WebKit 用户激活、主帧、当前 WebView、前台窗口与活动文档检查。复验只收到一次 `open {"machine":null,"target":{"view":"friends","args":{"packagedAccess":{"providerRoot":P}}}}`。经 `OpenTarget.packagedProvider` 和 `navigate` 重读一次，打开回调一次。等待时按钮禁用，机主受限后撤下，再交回空答复仍隐藏。Node 回归 670 例通过，含扫码与焦点。

**仅验到原生导航接纳。** 修复版 `PluginViewWindows.provide` 仍要求 `packagedService`，在该提交的 Sources 未找到生产赋值。未验证生产装配、真实双机发现、助手窗口或授权裁决。生产保持关闭。

## 提供方 B 核验同身份 A 的提示

单独按文首命令准备临时归档，宿主改取 `ca1c2046b29a4a6bb897f449506a3bf91d1f17ea`，协议仍为 `880dd4aeb2bf30c8feb5ef0e0b626ecb42437844`。在设为只读后，从插件仓根执行以下命令。两个加载钩子随本次交付附上，常规测试不加载。

```sh
set -e
u="$HOME/.local/state/coda/data/uploads"
cp "$u/friends-provider-hint-round.mjs" "$d/probe.mjs"
node --import "$d/probe.mjs" --test --test-name-pattern='使用方签' test/plugins/friends/friend-graph-sync.test.mjs
export CODA_TEST_PLUGINS="$PWD" CODA_TEST_PACKAGED_PROTOCOL="$proto"
(cd "$d/backend" && TMPDIR=/tmp node test/runner.mjs --import "$u/friends-provider-hint.mjs" --test-name-pattern='provider hint after' test/friend-four-machine.test.mjs)
```

- 在插件 `abac3e977b62bcaf07cd2a77efe52bbf413347e4` 上只跑第一条测试，模式收窄为 `使用方签 init`。B 已完整对齐，但只返回轮次号和信号，宿主原 `checkRound` 第 30 行报 `forbidden`。修复后两种邀请方向均从返回值的 `receiver.author` 取 R，验签及两次复核通过。
- 第二个钩子只在内存改宿主测试夹具。用宿主临时身份签署声明，分别交给图谱测试的 B、C，走各自 SQLite 和模拟直连。把 B 的图谱实例接到同进程的 `friendRounds('provider-hint')`，替换该用例的 `alignedPair`。C 图谱节点离线时，原 HTTP 入口、`guarded` 和 `receiveHint` 接受登记、续报和撤回。各次交接前、后分别观察到 5 次双参数读取。交接时 P 本地重签或 R 重签经同步到达，信号未换，旧回执均被拒。扣住 HTTP 回执后，证书失效再恢复并重新对齐相同双签，或同步收到 R 关轮，旧回执均未完成。含反例共读取 31 次正文、交接 20 次、完成 3 次成功回执。
- 沿用宿主夹具的临时运行登记、管理来历、连接和租约信号及处理器交接替身。未验证真实工作进程同步交接、持续失效通知或实机。本节加载钩子的历史结果仅对应 `ca1c2046`。文首跨根选路在 `b401e5f1` 上独立复测，不加载这些钩子。


## 原管理提交到登记的提示处理器

文首复现命令中带 `--import "$d/test/plugins/friends/packaged-hint.mjs"` 的一行运行本节。本节历史数据来自只读宿主 `b401e5f1` 和协议 `880dd4ae` 归档。本次用 `2770191a` 复跑了登记两例。钩子只在测试进程内改四机测试装配、取发现夹具函数。当前复跑通过登记结果复核原提示。常规测试不加载钩子。

- **修前**。保留新测试，在文首复制插件后用 `git show 1a6c5c02dbdaf781dd13d29eda77bc0f772b6d36:plugins/friends/lib/$file.mjs > "$d/plugins/friends/lib/$file.mjs"` 分别还原临时副本的 `graph-sync`、`packaged-provider`。仅跑上述一行，模式收窄为 `holder renews provider hints .*over HTTP`，退出 1。首个 offer 已经宿主 `receiveHint` 第 504 行交付。B 回报 `invalid`，A 收到 `not_found`。在临时插件 catch 中打印原异常，确认是读取缺失的 `accord.status`，并非未到达处理器。
- **修后**。重新复制本仓插件，跨机和 A=B 两例均通过。临时机主经原 manage HTTP 只开启原账一行。每次由原任务构造、签发，跨机走回环 HTTP 的 select 和 hint，同机在宿主内完成。两组都走原 receiveHint。交接仅有 `source`、`members`、`local`、`signal`、`leaseSignal`，按原对象一次交给实际登记的 hint，正文逐字节核对。处理器返回的原 HintAck 字节交回宿主，B 和 A 核验包含签名的完整提示摘要。
- **时序**。首报、手动推进宿主时钟 30 秒续报、关闭该行后推进 1 毫秒撤回。两次请求信号均已结束，原索引仍返回对应 offer。撤回后租期信号仍有效，索引已无可用项，再过 30 秒无续报。重开同一行，B 生成回执后在交回前提交 P 签名关轮，原信号中止、索引失效，A 拒收迟答。B 的定位消费、定位签答、好友开流、普通协议开流、插件流派发均为 0。跨机 B 的 list、packagedStatus、preparePackaged 也均为 0。A 的管理和通知任务仍自行核账。
- **同进程边界**。沿用宿主四机夹具的临时身份、网络、机主证明、目录和运行登记。B 接纳 C 的真实签名绑定，从本机协议读取 Accord local，通过测试 watch 交给原网关订阅。复用 `pair` 在临时 SQLite 和模拟单跳上对齐管理所用的两份原声明，B 宿主读 `friendRounds('provider-hint')`。A 的管理轮次沿用夹具 alignedPair。宿主核的是测试工作进程的六流登记。相同网关 UUID 和 owner 交给同进程插件 API 替身，`registerProvider` 启动 `packaged.mjs`，按 Request 一次交接。合格 B、成员与管理来历、连接与租期监视、固定实例投递仍由夹具替代。没有补 accord、代签提示、合成成功回执或修改宿主收发校验。
- **覆盖范围**。好友定向 259 例、扫码与封装助手页面 32 例、独立发现和持有机 51 例、协议 5 例、未加载本钩子的宿主定向 12 例均通过。原无授权跨根实验 5 例另跑通过，使用真实 friends 工作进程，只验证候选与互认。本节未跨工作进程交付提示，未验证生产监视、实机、本人跨根业务或委托。
