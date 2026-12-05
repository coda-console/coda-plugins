# Friends v2 断流验证

状态机从实际 Friends 代理 Unix socket 进入实际出借端协议。Accord HTTP 和本机 runtime 由测试替身控制，时钟由测试推进。固定种子打乱可恢复故障的顺序、内层 ACP 切点和断线时 MCP 结果与取消的顺序。失败诊断包含种子、已执行的操作和实际命中的故障。

```sh
node --import ./test/coda-view-loader.mjs --test --test-name-pattern 'random disconnect' test/plugins/friends/agent-lending.test.mjs
FRIENDS_V2_SEED=23 node --import ./test/coda-view-loader.mjs --test --test-name-pattern 'random disconnect' test/plugins/friends/agent-lending.test.mjs
```

| 种子 | 可恢复故障顺序 | 终态或拒绝原因 |
| --- | --- | --- |
| 23 | 204 后丢回执和截断、MCP 交错、丢 ACK 和重复 | 重连期间撤权，`revoked`，新附着 `forbidden` |
| 52 | MCP 交错、丢 ACK 和重复、204 后丢回执和截断 | MCP 到期后再到断线宽限期，`grace_expired` |
| 204 | 丢 ACK 和重复、204 后丢回执和截断、MCP 交错 | 断线期间填到 1024 条，下一片触发 `buffer_overflow` |
| 411 | 丢 ACK 和重复、MCP 交错、204 后丢回执和截断 | 越界 ACK 得 `invalid_ack`，已释放位置得 `replay_lost`，乱序下行使代理结束原会话 |

每条轨迹在终态前都有三段可恢复操作。冷静期逐段核对原 runtime 的本机 POST 和 204 前缀、所有 ACP 输出及累计 ACK、MCP 单次派发与双状态码。MCP 轨迹保留部分 ACP 记录以阻止提前 ACK，断线期间排队 ACP cancel，并交错处理 MCP 结果和取消。两条 MCP 事件都从替换载体重放，MCP 在原 runtime POST 返回 204 前完成。终态检查载体、runtime、代理 socket、回调及定时器，检查保留窗口内的 410，以及下一次有效新开会话触发的终态记录回收。私有字节池数值未直接读取。

改坏检查只运行种子 23。临时将借用端 ACK 上界从完整消费的位置 `consumed` 替换成已见的位置 `seen`，原命令退出 1，并报 `ACK crossed an incomplete frame`。恢复源文件后同一用例通过。

`agent-gateway.test.mjs` 中的 `Friends compatibility matrix` 覆盖新→新、新→旧、旧→新、旧→旧。旧借用端适配直接选择现有 v1 proxy，旧出借端适配只暴露 v1 流。四组都经过真实的借用端 socket、好友路由和出借端处理器，验证 ACP 往返与反向 MCP 双状态码。新→新断言实际走 v2 探测、打开、附着和提交。现有 `borrower v2 falls back only on a capability not_found` 保留非 `not_found`、无明确接口缺失的 404，以及 v2 open 后的 404 均不降级的断言。

保留 `borrower v2 resumes the Unix socket after a lost open and confirmed prompt receipt and split event`、`borrower v2 reports an uncertain runtime write without reopening or resending it`、`v2 initialize can do two discoverTools callbacks before ACP returns 204` 及借用端对应的独立双 MCP 用例。字节边界覆盖 Friends socket 与协议替身。Magpie 含信封的 2 MiB 上限没有通过真实 Magpie 联机验证。

## MCP 结果字节边界

在 `c7c0f972` 的两端实现上运行更新后的 Unix socket 回归（`--test-name-pattern 'borrower v2 sends two MCP results'`），退出 1。发送 1.5 MiB 结果后收到 `mcpCancel`，第二个回调未到达。修复后，runtime 收到 1.5 MiB 纯文本和完整 Magpie 信封恰为 2 MiB 减 1 字节的转义结果。两次均核对外层 HTTP 200、内层状态、头和完整正文。同一会话随后通过 ACP 请求与响应，并完成取消检查。出借端边界用例拒绝编码后正好 2 MiB 的结果，同时保留原始请求体 1 MiB 和超限预算检查。

| 验证 | 结果 |
| --- | --- |
| `node --import ./test/coda-view-loader.mjs --test test/plugins/friends/agent-lending.test.mjs test/plugins/friends/agent-gateway.test.mjs test/plugins/friends/main.test.mjs` | 79 项通过，包含种子 23、52、204、411 和四组 v1/v2 兼容矩阵。 |
| `npm test` | macOS 宿主、Node 26.8.2，清除会话注入的 `CODA_*` 和 `CODEX_PATH` 后退出 0。3299 项中 3262 通过、37 跳过、0 失败。 |
| `node scripts/check-plugins.mjs` | 25 个插件的清单与工作流静态校验通过。 |
| `node scripts/check-versions.mjs origin/main` | 通过，Friends 为 0.23.0。 |
| `coda plugin check plugins/friends --module` | 22 项通过，API Level 52。 |
