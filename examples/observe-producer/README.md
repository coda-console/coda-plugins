# 打点示例（observe-producer-example）

给其他插件作者看的最小生产方：用观测插件（observe）的辅助库声明三个指标并打点。**不是产品插件**：放在 `examples/`，不在 `plugins/` 里，不会被 `scripts/publish-npm.mjs` 发布，也没有 npm 包。

| 指标 | 类型 | 标签 | 说明 |
| --- | --- | --- | --- |
| `example_requests_total` | counter | `route`：`list`、`read`、`other` | 示例请求数 |
| `example_request_seconds` | histogram | 无，桶界 0.05、0.25、1 | 示例请求耗时 |
| `example_queue_depth` | gauge | 无 | 示例队列长度 |

- `lib/observe-producer.mjs` 与 `lib/observe-catalog.mjs` 是辅助库的副本，正本在 `plugins/observe/producer/`，`node scripts/check-plugins.mjs` 逐字核对，改一份要同步另一份。
- 清单里只有 `"optionalUses": { "observe/inbox@1": ["submit"] }`：没装观测插件、或没有权限时，示例照常运行，只是不上报。
- 激活后每 2 秒模拟一次请求；也可以对它发布的本机记录 `observe-producer-example/demo@1` 调用 `hit`（输入 `route`、`count`、`seconds` 都可省）手动打点。

## 绑定本机目录装到测试后端，配合 observe 跑通

1. 先在测试后端装好并启用观测插件（`plugins/observe`，也可绑定本机目录），在它的状态里确认引擎是 `ready`。
2. 在测试后端那台电脑的 Mac 客户端里，打开「设置 › 环境」里这台电脑的页面，点「插件」右边的「＋」，选「从仓库或 npm 添加…」，填本仓库顶层的绝对路径，点「读取」，再加上「打点示例」（`examples/observe-producer`）。同一台后端上的两个插件才能互通：示例按 `list({ scope: 'local' })` 找本机的观测记录。
3. 首次使用会按 `optionalUses` 请求 `observe/inbox@1` 的 `submit` 权限，批准它。
4. 等过一个整分钟，示例封第一个窗口并上报；之后每分钟一个。在观测插件的看板里选 `example_requests_total`（按 `route` 分组），或让会话用 `observe_query_status` 看目录里已有 `observe-producer-example` 的三个指标，再用 `observe_query_range` 查：
   - `{ "preset": "count", "metric": "example_requests_total", "by": ["route"], "producer": "observe-producer-example", "from": <毫秒> }`
   - `{ "preset": "p95", "metric": "example_request_seconds", "producer": "observe-producer-example", "from": <毫秒> }`
5. 想看没装、没权限或中途卸载观测插件的行为：停用或卸载观测插件，示例不报错也不堆数据；装回后下一个整分钟起恢复上报。

窗口按自然分钟封，所以第一个窗口最多要等一分钟；刚封的窗口还要过约 30 秒才能被查询（引擎的最新点延迟）。

## 接入时记住三件事

标签只能取目录里声明的枚举值（绑定时就报错）；热路径上不能有动态值（动态值先映射到枚举值再用对应句柄，见 `main.mjs` 的 `serve`）；目录的 `from` 写死在代码里，不能取运行时的时间。详见观测插件 README「怎么给你的插件打点」。
