# 封装助手首次跨根选路联验（coda-env#162）

**隔离环境通过本机服务登记、候选和失效检查。双机发现仍未通过。** R 的网关 C 和 P 的网关 B 可以互取候选 UUID。两端各自能判断本端接纳，续交换也能观察到对方是否接受了这次绑定更新。但 C 签 Selected 之前，现有流不能取得 B 对当前反向接纳、实际记录和在运行服务的联合证明。B 也无法从 C 的地址推得 C 当前仍合格。没有开通产品入口。

## 复现

在 plugins 仓根使用 Node 24。根测试和 friends 分别按锁文件安装正式 npm 包 `@coda-console/protocol@6.72.0`。实验通过包导出的 `friend-packaged-access-v1`、`schemas/friend-packaged-access/records-v1.json` 和 `vectors/friend-packaged-location-v1.json` 加载校验器、记录 Schema 和定位向量。

```sh
set -e
npm ci --ignore-scripts --no-audit --no-fund
npm ci --prefix plugins/friends --ignore-scripts --no-audit --no-fund
node --import ./test/coda-view-loader.mjs --test test/plugins/friends/{packaged-address,packaged-receiver,gateway,outbox,main,friends,friend-graph,friend-graph-sync,session-read}.test.mjs
node --import ./test/coda-view-loader.mjs --test --test-name-pattern='scan|QR code|封装助手' test/plugins/friends/view-page.test.mjs
```

仅跨根实验需要将 `BACKEND` 指向宿主 Git 仓根。只读指定提交，在临时归档内按宿主自己的锁文件安装依赖（含 protocol 6.72.0）。实验文件刻意不以 `.test.mjs` 结尾，常规测试不依赖外仓。

```sh
(
  set -eo pipefail
  d=$(mktemp -d)
  trap 'chmod -R u+w "$d" && rm -rf "$d"' EXIT
  git -C "$BACKEND" archive 56db786907441dbe2d5e63c176b6838a7d5c5b9b backend | tar -x -C "$d"
  (cd "$d/backend" && npm ci --ignore-scripts --no-audit --no-fund)
  chmod -R a-w "$d/backend"
  CODA_PACKAGED_ARCHIVE="$d" node --test --test-timeout=30000 test/plugins/friends/packaged-cross-root.mjs
)
```

隔离实验验证两端本机轮次、候选地址和失效拒绝路径。既有单测里的成功替身不计入跨根证据，回环实验也不能替代双机验收。

## 实测边界

沿用 backend 的 `test/friend-four-machine.test.mjs` 方法。每机独立临时 SQLite、机钥、合成根证书与锚、插件进程、HTTP 入口和 crossing。用回环网络和 Unix socket 模拟状态节点的拓扑、链路、拨号、离线和接收节点签头。分别跑 C link / B node、C node / B link，link 经 joinLink 登记，使用本侧 ID 和绑定的 peerNode，node 按对端节点名和网络 scope 认定。未连真实控制面。

临时目录复制本仓 friends 和锁定依赖。沿用正式清单的 `reservedAccordKinds`，去掉隔离环境没有 CLI 的资源刷新命令。隔离入口 `plugins/friends/packaged.mjs` 的 `contributions` 读取正式定义，`activate` 先启动原 `main.mjs` 再登记。插件自己通过 `coda.stream` 挂六个处理器，再以本次随机 key 调 `coda.put`，监听本机记录，停止用同一 key 调 `coda.delete`。另一插件经正式权限调用 Accord 和 social。只统计目标种类的目录行，正常好友模块仍会发布其他种类。

### 兼容边界

- 比对协议 PR #147 的 `880dd4aeb2bf30c8feb5ef0e0b626ecb42437844` 与已安装的 6.72.0，`schemas/friend-packaged-access/records-v1.json` 字节相同。未引入未发布校验器。
- 用旧宿主 `d741bc974e748af61689f0b88e1bd9679e5cf780` 的 `readPlugin` 读取临时清单，确认能加载两条 incoming 声明。查该版 `transport/record-streams.mjs`，有记录时 `friendOpening` 按绑定和声明放行，`answerStream` 交给 `protocolCalls.open`，没有网关专用拦截。旧版仅核加载和路由代码，未实际发流。因此隔离入口不进入 npm 文件清单，生产仍按原清单启动。
- 指定宿主的 `answerStream` 在通用路由前截获该种类，仅同空间 backend 的特定 select 可交宿主专用处理。插件既不解定位预检，也不实现互认或签答。

### 本机服务和轮次

**本机轮次和候选检查都在各自的 friends 工作进程内执行。** 仅在临时副本额外导出已启动的 `graphSync` 以手动触发原对齐。探针截取并照常登记 `coda.serve('graph-sync')` 的处理器，模拟原生机主调用上下文，把 R、P 各自根直签的声明分别交本侧 `POST /v1` 处理器。先只交 R 的声明，同步后仍无轮次。再交 P 的声明。状态节点转接原好友隧道升级，真实宿主与插件经单跳 `graph-sync` 对齐。没有助手授权、提示或地址时，两边已能各自取得同一轮次。

两边各自用 `friendRounds()`，不从测试传入轮次或同步标志。只在本机主动对指定根完整扫完、已验事实提交且待推获接纳后，按本机锚和对方根折叠认定。另见 `friend-graph-sync.test.mjs` 的隔离机器实验，覆盖首批已有双签但未扫完、迟到应答、不同轮、清空再恢复、换轮、换根切回、解绑、无关更新和停止。单测的宿主与处理器依赖替身不作为跨根成功证据。

发布经工作进程调用 Accord。接收从宿主取原件和来源，以独立只读 SQL 查询当前版本。实验在两侧宿主装入正式 wire 与 profile。地址操作在真实 `withPackagedBinding` 回调内执行，测试模拟把快照交给工作进程和进程内的取消信号。宿主自己的监视和取消、插件登记与图谱的取消均为真实路径。没有从一端向另一端注入 UUID 或互认结果。B 在一次真实发布落库后、应答交回前提交本人签名关轮，检查在途发布与原候选信号已中止、晚答被拒和地址撤回。C 经原图谱同步获知关轮后也撤回本机发布。

### 地址与隔离

- 其他插件直读、代发、空受众撤回均被宿主拒绝。经 social 读、发布和撤回也被拒绝。网关单测另验旧 outbox 丢弃发布及撤回、普通排队项仍可发送。没有有效轮次时插件拒绝发布，缺本地登记时宿主拒绝交接。
- 两向通过 `RecordDirectoryHost.request` 取快照并等实际跟随落库。每向各一条，机器直签不带 cert，唯一受众和记录 ID 都是目标机钥。用 `checkGatewayAddress` 核原件，拒错来源、同根另一机器、投影、篡改与被替换版本。同 R 的 X 在 B 获接纳后仍看不到给 C 的地址。仅测试观察者跨库比对 UUID 与实际记录。
- 两端分别用 `withPackagedBinding` 的 incoming、outgoing 和 `checkLocalBinding` 核本地唯一记录、空 spec/status、归属、机钥和端点。宿主的 `localGateway` 调真实 `runningStreams` 核运行实例。未发布时要求候选会失败，发布后 `requireCandidate: true` 在两端双向读回目标 UUID。此检查只证本端。
- 同一模块重复启动、另一模块实例争用登记均被拒，原记录与运行实例不变。探针释放真实 incoming-use 句柄，缺流立即取消 B 在途检查。B 停止登记后原候选失效，旧地址自动撤回，C 观察到撤回后也拒绝晚答。注入第四条流登记失败和写入后订阅失败，核无残留记录，重登全部六流成功，旧实例仍失效，新 UUID 必须重新发布。B 移除 node 后取消旧候选并自动撤回，重新接纳和对齐不能复活旧操作。
- 实测工作进程内停止再启登记，并在两端主动调用隔离入口的 `deactivate`，确认旧运行实例失效且记录清空。没有测试整机重启、崩溃清理或生产监视器。宿主 `PluginHost` 可拒绝已退出当前代的工作进程写记录。若遗留记录，插件拒绝抢占或删除，需宿主确认归属后清理。

### 每次请求还缺什么

1. 先让 C 接纳 B。B 对 C 的 runtime 入站为空，withPackagedBinding 在查询运行服务前拒绝，C 的 renew 被拒。再让 B 接纳 C，两向 binding GET 与接纳前深等。双方各执行一次成功续交换，此阶段 C、B 实收 binding PUT 分别 2、3 次（B 含一次被拒）。`renew: true` 走 Friends 的校验及写绑定路径，成功只回 ok 和被接纳作者，可能更新状态。它不提供只读、绑定本次请求和当前双方服务的签答。
2. 两端分别用 nodeCaller、boundFriend(runtime)、packagedEndpoint 验本侧根和在线端点。本机快照不能拼接成互认。断开 B 后 C 仍能读旧投影，实时端点为空，GET 返回 502 且 B 收到 0 次该 GET。另根证书替换被锚拒绝，清除 C 证书后其本地门禁拒绝，B 新 GET 见裸机，旧绑定仍认 R，B 向 C 续交换仍成功，C 已因关轮撤回地址。未模拟成功迁锚。
3. 实跑 friendStreamOf，缺 ID 不能解析，两条 incoming 填入目录所得 ID 才能组成路径。冻结向量的 GatewayQuery 可按原 select 解码，两条 incoming 均拒绝该形状。select 预检只限同根同空间，`transport/record-streams.mjs` 的兼容分支也只允许 backend 的 select 进入专门处理。incoming 只收相应本人 Request，locate 已须确定 B。用它反查互认就要在满足开流条件前先开流。两侧分别用 matchesPeer 核对，实测绑定加地址均不满足，地址也不能解作 GatewayProof。探针只用无正文的普通插件上下文直接核六个处理器拒绝，两个 use 均为 unsupported。全程 `accessGrants.list/packagedStatus/preparePackaged`、crossing 好友开流、HTTP 流投递、`protocolCalls.open` 和 `PluginHost.streamRecord` 各 0 次。
4. `application/packaged-location.mjs` 的 `withPackagedBinding` 只核本端。`withPackagedSelection` 的同根定位证明不能证明反向接纳。`PluginHost.streamRecord` 交给 `coda.stream` 的 record、input、caller 和断流 signal 不含当次认证快照、限定签答及依赖失效通知。需在业务流前让双方各自核实对端对本次请求、受众、端点与范围、有效根和轮次的接纳及其当前持有记录、提供方和运行能力。候选寻址可沿用签名目录，现有抽象没有承载其余证据的合法往返。若继续需另审宿主证明能力，通道绑定层无需知道业务。本轮未改 GET、传输或协议。未签 Selected，未发业务请求，未测 D、A、真实设备及最终授权。以后即使证明齐全，仍须 A 逐次核本人签名、委托和原授权单行、代次、撤销及锁定状态。

## 两端网关的隔离发现实验

本节独立于前面的宿主回环实验。验证插件 C 与 B 的登记处理器，**没有完成宿主互认或双机发现联验**。使用 Node 24，在本仓根执行。6.73.0 未发布，临时目录只读挂入协议 PR #147 的指定提交，Ajv 用 friends 锁定的安装。没有修改工作树的安装解析或锁文件。常规测试不加载本节脚本。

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
- **实际出站**。D 经 C 与 D=C 各走一次选路，选路零业务开流。每组经原受限开流参数送出五次，依次为空定位、登记后定位、定向发现、下一页和撤回后定位。测试接线把原字节送进 B 登记的 incoming-discovery，逐次比对实际路径、头、正文和次数，只有两次发现委托给 A。另验同轮另一根不可见、错误证据零转送、过期或重放拒绝、已签选路不重签，以及 B 回包被替换后 C 独立拒绝。关轮、解绑、换根和重登走真实图谱或登记失效，断线与换证模拟宿主中止信号，撤回走登记的 hint。均核在途取消和晚答丢弃。
- **C 仍缺的交接**。C 宿主须在专用入口核 D 及 Owner、绑定、候选和运行实例，挑战后原子消费并在依赖失效时中止。内部 `evidenceFor` 的 `consumed` 是这次操作的核验结果，含摘要、档位、轮次、B、通道与端点、双方 serviceID 与记录 UUID 和截止时间。若已完成 select，交接对应 `selected`，否则仅允许宿主按本次 Route 限定签答。转送须由宿主把原 `peer.openStream` 限于本次绑定并在发送前复核。缺交接拒绝，插件不发挑战或持钥。
- **B 仍缺的交接**。`answerStream` 须在 `PluginHost.streamRecord` 交付前区分 A 的真实管理来历和 C 的好友来历，在 `withPackagedBinding` 等宿主核验内确认实际服务和本次互认的一次消费。普通 `coda.stream` 没有给 `packaged.mjs` 的 `evidenceFor` 提供这些证据、独立租约监视与同步取消，也没有给 `createPackagedProvider` 交付上述三项限定能力。测试里的摘要字段只描述可信交接结果，不能从入包或 caller 读取。宿主未接线时保持拒绝，不新增 IPC、路由或签名接口。
