# 封装助手首次跨根选路联验（coda-env#162）

**仍拒绝选路。** R 的网关 C 和 P 的网关 B 可以互取候选 UUID。两端各自能判断本端接纳，续交换也能观察到对方是否接受了这次绑定更新。但 C 签 Selected 之前，现有流不能取得 B 对当前反向接纳、实际记录和在运行服务的联合证明。B 也无法从 C 的地址推得 C 当前仍合格。没有开通产品入口。

## 复现

在 plugins 仓根运行，Node 24，`BACKEND`、`PROTOCOL` 指向同一环境的两个 Git 仓根。只读指定提交，依赖按锁文件装在归档内。已有根测试依赖时可略过首条 npm ci。测试文件刻意不以 `.test.mjs` 结尾，普通测试不需要这两个仓。

```sh
(
  set -eo pipefail
  npm ci --ignore-scripts --no-audit --no-fund
  d=$(mktemp -d)
  trap 'chmod -R u+w "$d" && rm -rf "$d"' EXIT
  git -C "$BACKEND" archive 2730f14ab52211b1543610028add0886c40ce69f backend | tar -x -C "$d"
  git -C "$PROTOCOL" archive --prefix=protocol/ c8f5d7de47fdb820f3be2fee03041474c854e9d6 | tar -x -C "$d"
  (cd "$d/backend" && npm ci --ignore-scripts --no-audit --no-fund)
  ln -s ../backend/node_modules "$d/protocol/node_modules"
  chmod -R a-w "$d/backend" "$d/protocol"
  CODA_PACKAGED_ARCHIVE="$d" node --test --test-timeout=30000 test/plugins/friends/packaged-cross-root.mjs
  node --import ./test/coda-view-loader.mjs --test test/plugins/friends/gateway.test.mjs test/plugins/friends/packaged-receiver.test.mjs
)
```

backend 继续加载锁定的 protocol 6.67.0。单独从 protocol 归档读冻结版编解码器、记录定义和定位向量，复用 backend 的 Ajv 8.20.0。没有替换包、修改锁或安装待发布版本。此次在 plugins `cba066f0` 上联验 3 项、现有专项回归 86 项通过。既有单测里的成功替身不计入跨根证据。

## 实测边界

沿用 backend 的 `test/friend-four-machine.test.mjs` 方法。每机独立临时 SQLite、机钥、合成根证书与锚、插件进程、HTTP 入口和 crossing。用回环网络和 Unix socket 模拟状态节点的拓扑、链路、拨号、离线和接收节点签头。分别跑 C link / B node、C node / B link，link 经 joinLink 登记，使用本侧 ID 和绑定的 peerNode，node 按对端节点名和网络 scope 认定。未连真实控制面。

临时 friends 清单只模拟冻结网关定义、两条 friendStreams 和**测试专用**保留种类 `friends/test-packaged-address`。用真实 coda.put 生成本机记录，coda.delete 删除。宿主仅给 profile 和编解码器用于检查。未注册任何假流服务。用新到达的 binding GET 的签头单独执行入站门禁，未把 GET 当作业务入站。测试观察者能看两库作断言，两个宿主之间没有共享 UUID、互认标记或服务快照。

### 目录能给什么

- 按 `lib/gateway.mjs` 内部直调方式由 friends 调本机 `coda/accord@1.publish`，指定机器签名、预期本机作者和唯一受众（已认证对端机器钥匙）。记录按受众区分，正文只有本机网关 UUID。其他插件直读或代发、未声明的种类用机钥签、预期作者错误均被拒。没有经过通用 social 队列。其 `outbox.mjs` 与 `gateway.records` 的排除项独立于清单，正式保留还须隔离通用读写、撤回和旧队列，不能把本试验当作已有生产声明。
- 经 `RecordDirectoryHost.request` 实取快照，并独立等真实跟随落库。两向各见 1 条，用本地绑定机钥核作者，验签并验篡改失败。核对 SQLite 来源通道、版本和插件 records 投影。投影没有原签名和来源，签名本身也不担保正文所指记录仍由 friends 持有。两库比对确认 UUID 与发布机实际记录相同、区别于 serviceID，接收端没有该普通网关行。与 C 同 R 且同样获 B 接纳的另一台机器 X 快照与候选均为 0。
- B 移除 node 接纳后，仍有本地签名记录，C 的新快照为 0。重新接纳可再见原版本。B 删网关并换 key 重登记得到新 UUID，重新拉取签名目录仍见旧号，直到另发高版本。空正文、空受众撤回后快照和同步后的投影为 0，发布端仍有撤回版本，接收库有 gone 行。只核验当时的磁盘残留，未测重启、长期清理或物理擦除。

### 每次请求还缺什么

1. 先让 C 接纳 B。B 对 C 的 runtime 入站为空，withPackagedBinding 在查询运行服务前拒绝，C 的 renew 被拒。再让 B 接纳 C，两向 binding GET 与接纳前深等。双方各执行一次成功续交换，此阶段 C、B 实收 binding PUT 分别 2、3 次（B 含一次被拒）。`renew: true` 走 Friends 的校验及写绑定路径，成功只回 ok 和被接纳作者，可能更新状态。它不提供只读、绑定本次请求和当前双方服务的签答。
2. 两端分别用 nodeCaller、boundFriend(runtime)、packagedEndpoint 验本侧根和在线端点。withPackagedBinding 在两向各自检查本地唯一记录、归属、声明后，真实 runningStreams 对六流返回空，均 forbidden。删掉本机记录时更早拒绝。未获得可供 checkLocalBinding 验的完整本机快照，不能拼接两侧观察值。断开 B 后 C 仍能读旧投影，实时端点为空，GET 返回 502 且 B 收到 0 次该 GET。另根证书替换被锚拒绝，清除 C 证书后其本地门禁拒绝，B 新 GET 见裸机，旧绑定仍认 R，B 向 C 续交换仍成功，C 签的旧地址仍可见。未模拟成功迁锚。
3. 实跑 friendStreamOf，缺 ID 不能解析，两条 incoming 填入目录所得 ID 才能组成路径。冻结向量的 GatewayQuery 可按原 select 解码，两条 incoming 均拒绝该形状。select 预检只限同根同空间，`transport/record-streams.mjs` 的兼容分支也只允许 backend 的 select 进入专门处理。incoming 只收相应本人 Request，locate 已须确定 B。用它反查互认就要在满足开流条件前先开流。C 的 receiverPaths 和 B 的 incoming 共用 matchesPeer，实测两侧绑定加地址均不满足，地址也不能解作 GatewayProof。全程 crossing 好友开流、HTTP 流投递、protocolCalls.open 派发各 0 次。
4. 最小缺口在宿主跨根认证与冻结协议之间。需在业务流前让双方各自核实对端对本次请求、受众、端点与范围、有效根和轮次的接纳及其当前持有记录、提供方和运行能力。候选寻址可沿用签名目录，现有抽象没有承载其余证据的合法往返。若继续需另审宿主证明能力，通道绑定层无需知道业务。本轮未改 GET、传输或协议。未签 Selected，未发业务请求，未测 D、A、真实好友轮次及最终授权。以后即使证明齐全，仍须 A 逐次核本人签名、委托和原授权单行、代次、撤销及锁定状态。
