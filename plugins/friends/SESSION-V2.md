# 好友 Agent 会话线协议 v2

`friends/agent-bridge@1` 的好友 HTTP 流 `session-v2` 使用子协议 `coda-friend-session/2`。在现有好友桥地址的 `/streams/session-v2` 后拼接端点路径。协议字段放在 query 和 UTF-8 JSON 中。事件响应是 `application/x-ndjson`，每行是一个 JSON 对象，以 LF 结束。

## 打开与恢复

| 方法及后缀 | Query | 请求体及结果 |
| --- | --- | --- |
| GET `/capabilities` | `grant` | 无请求体。返回 `{version:2,epoch,now,openMs,skewMs,graceMs,heartbeatMs,frameBytes,batchBytes,maxBatch}`。只验证当前好友与授权。 |
| POST `/open` | `grant,epoch,streamId,participant` | 空请求体。返回会话快照。首次接受后启动 runtime GET。可带原参数重试。 |
| GET `/events` | 同 `/open`，加 `generation,ackOutSeq` | 返回从 `ackOutSeq + 1` 开始的事件流。每次尝试使用严格递增的正整数代际，即使前一次请求的结果未知。 |
| POST `/send` | 同 `/open`，加 `generation,lane` | `lane=acp` 发送 ACP 批次，`lane=control` 发送控制。两路都返回最新会话快照。 |

快照为 `{streamId,generation,inSeq,ackOutSeq}`，初始代际和序号为 0。序号与代际均为 JSON 安全整数，query 用十进制。好友机器从宿主验证的 `caller.friend.machine` 取得。每个请求核对当前身份、好友和 grant，已存在的会话还校验其机器、grant 和 participant 绑定。授权的借用端可以用原参数查询它自己的撤权或移除终态。

借用端预生成小写 RFC 9562 UUIDv7 作为 `streamId`，出借端用它作为本机 runtime 的 `connection`。UUIDv7 首 48 位是毫秒时间戳，可用探测返回的出借端 `now` 校准，剩余位照 UUIDv7 生成。首次接受的窗口为时间戳之后 120 秒，允许时间戳比出借端当前时间超前 30 秒。保存同一份 `epoch,streamId,participant,grant` 并用它重试。探测返回的 `epoch` 只在当前出借端实例有效，重启后用新 epoch 和新 streamId 显式开始新会话。重试会合并到已有逻辑会话或返回终态。终态至少保留至首次打开窗口结束，且结束后至少保留 120 秒。到达记录上限时拒绝新会话。旧凭证在记录回收后也无法重新打开。

`/open` 表示会话已接纳。runtime 建连过程中 ACP 提交可返回 `runtime_starting`。借用端应解析下行原始 runtime 字节并等待本机 runtime 原有的 `{ready:true}` 帧。载体断开或首次打开后没有订阅，出借端保留 runtime 45 秒。新代取代旧代，心跳不延长断线宽限期。

## 下行与 ACK

首帧是 `{type:"hello",streamId,generation,inSeq,ackOutSeq}`。订阅等待输出时，每约 15 秒收到 `type:"heartbeat"` 和同样的快照字段。已挂起的读也可能收到 `{type:"superseded",generation}` 或 `{type:"terminal",...快照,reason,cause?}` 后 EOF。若载体先关闭或当时没有挂起的读，使用原参数查询终态。

| 可重放事件 | 字段 |
| --- | --- |
| `type:"acp"` | `outSeq,chunk`。标准 Base64 包装的 runtime NDJSON 原始字节片段，每片最多 64 KiB 原始字节。一条 runtime JSON 行可以跨片。 |
| `type:"mcp"` | `outSeq,callId,request`。`request` 保留本机 MCP 信封 `{method,headers,body,server?}`。 |
| `type:"mcpCancel"` | `outSeq,callId,reason`。`reason` 为 `canceled` 或 `mcp_timeout`。 |

`outSeq` 从 1 连续递增，三类事件共用。只有已经连续提交给借用端本地消费者的位置才能 ACK。应用确认跨片 ACP 记录前，要保留此前片段供续接或重放。MCP 按稳定的 `callId` 去重，保留已取得的结果以应对重放。借用端用 `lane=control` 发送累计 `ackOutSeq`，重附着在 query 中一起提交。普通控制 ACK 只接受当前代已经发出的位置，重附着允许确认上一载体已经发出的位置。较小的普通 ACK 不撤回确认。重附着要求的位置比已释放的 ACK 低时返回 `replay_lost`。

## 上行、MCP 与结束

- ACP 请求体为 `{"frames":[{"inSeq":1,"acp":{"jsonrpc":"2.0",...}}]}`。每批最多 64 条连续序号。保持消息与序号映射，允许批次与已接纳前缀重叠。排队中的同序号不同内容返回 `sequence_conflict`，缺口返回 `sequence_gap`。出借端串行写本机 runtime，每次写一条 ACP NDJSON，仅在收到 204 时递增累计 `inSeq`。载体中止不撤销已接纳的写入。
- `/send` 返回的是**响应生成时已提交**的累计 `inSeq`，可能落后于已接纳的批次。借用端保留未确认消息，读 `hello` / `heartbeat`、用空控制请求 `{}` 查询，或重送同一序号。HTTP 回执丢失时用相同批次对账。
- 控制请求体可用 `{"ackOutSeq":12,"mcpResult":{"callId":"…","result":{"status":403,"headers":{"allow":"POST"},"body":"…"}}}`。MCP 结果一次一条，走独立的控制请求。即使 ACP `inSeq` 未推进，也要立即回送 MCP 结果。本机 `mcp-local?connection=…` 依旧仅对正在运行的本机 runtime 插件开放，成功交付结果时外层 HTTP 200，MCP 自身使用内层 `status,headers,body`。回调等待最多 10 秒。本机取消或超时后丢弃迟到的结果。
- `{"close":"closed"}` 主动关闭，`{"close":"canceled"}` 主动取消整个逻辑会话。两者都立即停止本机工作并释放重放数据。若同一控制请求带关闭和 MCP 结果，关闭优先。

## 字节上限与错误

使用 UTF-8 编码后的字节数，包含 JSON 转义、序号和帧封装。ACP 单条 runtime NDJSON 上限 2 MiB（含 LF）。MCP 请求的 `body` 原始 UTF-8 上限 1 MiB，完整请求 JSON 和本机入站请求体上限均为 2 MiB。MCP 结果按 Magpie 的 `{mcpResult:callId,result}` 信封计量，编码后的完整 JSON 必须小于 2 MiB（不含 LF）。v2 单帧上限为 2 MiB + 512 字节（含 LF），HTTP 提交体上限为 2 MiB + 1024 字节。

每会话各字节池上限 8 MiB。全进程的 ACP 待写池、ACP 重放及读取池各 64 MiB。控制重放、MCP 结果、ACP 入站、控制入站及本机 MCP 入站各有独立的 32 MiB 全进程池。入站在读前预留其请求体上限，最多读 15 秒。重放队列每池至多 1024 条，每会话最多 64 条待写 ACP、16 个 MCP 等待者。最多 64 个活会话、1024 个活会话与终态记录、128 个同时处理的好友请求。事件流按读取需求产出，重放数据只存一份。

| 类别 | 借用端处理 |
| --- | --- |
| 宿主错误 `busy`、`runtime_starting`、`body_timeout`、`authorization_changed` | 退避重试原参数或原序号。 |
| `stale_generation` | 由当前代继续。载体失效时从已提交位置用新代重附着。 |
| `invalid_ack`、`sequence_gap`、`sequence_conflict`、`invalid_input`、`too_large`、`replay_lost` | 校对序号、容量和本地状态。无法可靠恢复时停止旧会话。 |
| `forbidden`、`expired`、`not_found` | 当前请求不能继续。只有确认远端没有 v2 端点时才可按旧版策略探测 v1。旧 epoch 或首次打开窗已过时停止重试旧会话。 |
| HTTP 410 `{streamId,reason,cause?,inSeq}` 或终态事件 | 终止。典型原因有 `closed`、`canceled`、`revoked`、`friend_removed`、`identity_changed`、`grace_expired`、`buffer_overflow`、`frame_too_large`、`runtime_open_failed`、`runtime_exit`、`stopped`。 |
| 终态 `write_uncertain` | 仅 `inSeq` 及之前位置确定提交。在途 runtime POST 丢失应答、未返回 204 或被终止，可能已生效。用 `cause`（例如 `runtime_non_204` 或 `revoked`）诊断，禁止自动跨会话重投。 |

## 定向复现

`node --import ./test/coda-view-loader.mjs --test test/plugins/friends/agent-lending.test.mjs test/plugins/friends/main.test.mjs`

`v2 initialize can do two discoverTools callbacks before ACP returns 204` 使用测试宿主的本机 runtime 替身。一次 initialize POST 依次等待两个 `mcp-local` 请求。每次控制回复时 ACP 累计 ACK 仍为 0，两次 MCP 内层状态及正文均到达 runtime，随后 204 才使累计 ACK 升到 1。断线、宽限期、心跳和 MCP 超时用手动时钟驱动。

借用端可复用 `agent-lending.test.mjs` 的 `borrowerV2(t, wrap)`。它从真实代理 Unix socket 进入，经可注入故障的 Accord HTTP 替身调用实际出借端协议，时钟由测试推进。本机 runtime 为替身。

`node --import ./test/coda-view-loader.mjs --test --test-name-pattern 'borrower v2' test/plugins/friends/agent-lending.test.mjs`

用例覆盖本机 prompt 204 后丢回执、带半帧换代、旧回执迟到、读空闲、重放缺口、MCP 回执丢失与双状态、取消和终态清理，以及能力探测降级边界。旧出借端兼容用例位于 `agent-gateway.test.mjs`。
