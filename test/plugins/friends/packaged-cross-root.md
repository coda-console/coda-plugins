# 封装助手首次跨根选路联验（coda-env#162）

**仍拒绝选路。** R 的网关 C 和 P 的网关 B 可以互取候选 UUID。两端各自能判断本端接纳，续交换也能观察到对方是否接受了这次绑定更新。但 C 签 Selected 之前，现有流不能取得 B 对当前反向接纳、实际记录和在运行服务的联合证明。B 也无法从 C 的地址推得 C 当前仍合格。没有开通产品入口。

## 复现

在 plugins 仓根使用 Node 24。根测试和 friends 分别按锁文件安装正式 npm 包 `@coda-console/protocol@6.72.0`。实验通过包导出的 `friend-packaged-access-v1`、`schemas/friend-packaged-access/records-v1.json` 和 `vectors/friend-packaged-location-v1.json` 加载校验器、记录 Schema 和定位向量。

```sh
set -e
npm ci --ignore-scripts --no-audit --no-fund
npm ci --prefix plugins/friends --ignore-scripts --no-audit --no-fund
node --import ./test/coda-view-loader.mjs --test test/plugins/friends/{packaged-address,packaged-receiver,gateway,outbox,main,friends,friend-graph,friend-graph-sync,session-read}.test.mjs
```

仅跨根实验需要将 `BACKEND` 指向宿主 Git 仓根。只读指定提交，在临时归档内按宿主自己的锁文件安装依赖（含 protocol 6.72.0）。实验文件刻意不以 `.test.mjs` 结尾，常规测试不依赖外仓。

```sh
(
  set -eo pipefail
  d=$(mktemp -d)
  trap 'chmod -R u+w "$d" && rm -rf "$d"' EXIT
  git -C "$BACKEND" archive 5f2723a5d00faebf20fc47febb687cb9b38ffa64 backend | tar -x -C "$d"
  (cd "$d/backend" && npm ci --ignore-scripts --no-audit --no-fund)
  chmod -R a-w "$d/backend"
  CODA_PACKAGED_ARCHIVE="$d" node --test --test-timeout=30000 test/plugins/friends/packaged-cross-root.mjs
)
```

隔离实验验证两端本机轮次、候选地址和失效拒绝路径。既有单测里的成功替身不计入跨根证据，回环实验也不能替代双机验收。

## 实测边界

沿用 backend 的 `test/friend-four-machine.test.mjs` 方法。每机独立临时 SQLite、机钥、合成根证书与锚、插件进程、HTTP 入口和 crossing。用回环网络和 Unix socket 模拟状态节点的拓扑、链路、拨号、离线和接收节点签头。分别跑 C link / B node、C node / B link，link 经 joinLink 登记，使用本侧 ID 和绑定的 peerNode，node 按对端节点名和网络 scope 认定。未连真实控制面。

临时目录复制本仓 friends 和锁定依赖。沿用正式清单的 `reservedAccordKinds`，按需启动真实 `main.mjs`，去掉隔离环境没有 CLI 的资源刷新命令。仅测试副本追加冻结网关定义、实现声明和两条 friendStreams 声明，用探针调用真实 `coda.put` / `coda.delete` 和 Accord。没有注册网关流处理器。另一插件经正式权限调用 Accord 和 social。只统计目标种类的目录行，正常好友模块仍会发布其他种类。

**本机轮次和候选检查都在各自的 friends 工作进程内执行。** 仅在临时副本额外导出已启动的 `graphSync` 以手动触发原对齐。探针截取并照常登记 `coda.serve('graph-sync')` 的处理器，模拟原生机主调用上下文，把 R、P 各自根直签的声明分别交本侧 `POST /v1` 处理器。先只交 R 的声明，同步后仍无轮次。再交 P 的声明。状态节点转接原好友隧道升级，真实宿主与插件经单跳 `graph-sync` 对齐。没有助手授权、提示或地址时，两边已能各自取得同一轮次。

两边各自用 `friendRounds()`，不从测试传入轮次或同步标志。只在本机主动对指定根完整扫完、已验事实提交且待推获接纳后，按本机锚和对方根折叠认定。另见 `friend-graph-sync.test.mjs` 的隔离机器实验，覆盖首批已有双签但未扫完、迟到应答、不同轮、清空再恢复、换轮、换根切回、解绑、无关更新和停止。单测的宿主与处理器依赖替身不作为跨根成功证据。

发布经工作进程调用 Accord。接收从宿主取原件和来源，以独立只读 SQL 查询当前版本。测试模拟双端校验能力、宿主证据交接和宿主侧取消信号。没有从一端向另一端注入 UUID 或互认结果。B 在一次真实发布落库后、应答交回前提交本人签名关轮，检查在途发布与原候选信号已中止、晚答被拒和地址撤回。C 经原图谱同步获知关轮后也撤回本机发布。

### 地址与隔离

- 其他插件直读、代发、空受众撤回均被宿主拒绝。经 social 读、发布和撤回也被拒绝。网关单测另验旧 outbox 丢弃发布及撤回、普通排队项仍可发送。没有有效轮次或没有本地登记时，内部发布被拒绝。
- 两向通过 `RecordDirectoryHost.request` 取快照并等实际跟随落库。每向各一条，机器直签不带 cert，唯一受众和记录 ID 都是目标机钥。用 `checkGatewayAddress` 核原件，拒错来源、同根另一机器、投影、篡改与被替换版本。同 R 的 X 在 B 获接纳后仍看不到给 C 的地址。仅测试观察者跨库比对 UUID 与实际记录。
- 临时断连和删除登记时保留旧目录行，验证残留风险。B 移除 node 后取消旧候选并自动撤回，重新接纳和对齐不能复活旧操作，须重新发布。换 key 重登记后，另发高版本才会替换旧号。撤回时发布端留高版本，接收端只见 gone，旧原件不能再用。没有验证重启、物理擦除或生产监视器。

### 宿主最小交接

1. 在宿主内按当次绑定机钥和本机机钥定位原件，独立核来源、版本、未消失、锚、证书、端点、封禁、接纳与独占。确认双方均有新校验器并先接收再发送。不能把插件 records 投影、相同 profile 或绑定 GET 当作这些证据。
2. 发送时核本机唯一实记录的 UUID、归属与当前实现，按机器对交给同一发布实例。本机图谱负责换根、关轮、解绑及停止的取消。宿主仍须在证书到期、断连或登记变更时同步通知取消，目录来源或版本变化须废弃旧候选及在途结果。归档宿主未提供这一整套交接，生产没有自动接线。

### 每次请求还缺什么

1. 先让 C 接纳 B。B 对 C 的 runtime 入站为空，withPackagedBinding 在查询运行服务前拒绝，C 的 renew 被拒。再让 B 接纳 C，两向 binding GET 与接纳前深等。双方各执行一次成功续交换，此阶段 C、B 实收 binding PUT 分别 2、3 次（B 含一次被拒）。`renew: true` 走 Friends 的校验及写绑定路径，成功只回 ok 和被接纳作者，可能更新状态。它不提供只读、绑定本次请求和当前双方服务的签答。
2. 两端分别用 nodeCaller、boundFriend(runtime)、packagedEndpoint 验本侧根和在线端点。withPackagedBinding 在两向各自检查本地唯一记录、归属、声明后，真实 runningStreams 对六流返回空，均 forbidden。删掉本机记录时更早拒绝。未获得可供 checkLocalBinding 验的完整本机快照，不能拼接两侧观察值。断开 B 后 C 仍能读旧投影，实时端点为空，GET 返回 502 且 B 收到 0 次该 GET。另根证书替换被锚拒绝，清除 C 证书后其本地门禁拒绝，B 新 GET 见裸机，旧绑定仍认 R，B 向 C 续交换仍成功，C 已因关轮撤回地址。未模拟成功迁锚。
3. 实跑 friendStreamOf，缺 ID 不能解析，两条 incoming 填入目录所得 ID 才能组成路径。冻结向量的 GatewayQuery 可按原 select 解码，两条 incoming 均拒绝该形状。select 预检只限同根同空间，`transport/record-streams.mjs` 的兼容分支也只允许 backend 的 select 进入专门处理。incoming 只收相应本人 Request，locate 已须确定 B。用它反查互认就要在满足开流条件前先开流。C 的 receiverPaths 和 B 的 incoming 共用 matchesPeer，实测两侧绑定加地址均不满足，地址也不能解作 GatewayProof。全程 crossing 好友开流、HTTP 流投递、protocolCalls.open 派发各 0 次。
4. 最小缺口在宿主跨根认证与冻结协议之间。需在业务流前让双方各自核实对端对本次请求、受众、端点与范围、有效根和轮次的接纳及其当前持有记录、提供方和运行能力。候选寻址可沿用签名目录，现有抽象没有承载其余证据的合法往返。若继续需另审宿主证明能力，通道绑定层无需知道业务。本轮未改 GET、传输或协议。未签 Selected，未发业务请求，未测 D、A、真实设备及最终授权。以后即使证明齐全，仍须 A 逐次核本人签名、委托和原授权单行、代次、撤销及锁定状态。
