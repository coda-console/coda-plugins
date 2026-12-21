# Nocturne

从 `1.1.0` 起，Nocturne 需要 Coda Core API Level 96 或更高版本。后端启动时加载 `main.mjs`，由模块在本机维护两条键为 `nocturne` 的记录。

- `coda/agent-sandbox@1` 记录隔离方式、工作区、特性、制品位置和就绪状态。首次在 `darwin/arm64` 默认放行，其他平台默认不放行。已有的 `status.enabled` 在启动和重新检查时都会保留。
- `coda/resource@1` 在资源页显示沙箱状态、平台包和运行器版本、协议、特性、制品核验和 harness 登记情况。点击「重新检查」和调用沙箱的 `recheck` 都会依次重新探测并刷新两条记录。

当前可选依赖为 `@coda-console/nocturne-darwin-arm64@2.0.2`。每次探测先确认平台包与清单在插件版本根内，校验包版本、清单 SHA-256 和清单内每个文件的位置、大小及 SHA-256，再调用 `nocturne-lend version --json`。只有探测通过、支持 `lend@1` 且本机放行时才就绪。平台不支持、缺包或核验失败时，不执行运行器，沙箱记录省略制品位置，资源页显示原因。

`artifacts.json` 由 `scripts/generate-artifacts.mjs` 根据平台包的 `release.json` 生成。发布前运行：

```sh
node plugins/nocturne/scripts/generate-artifacts.mjs
```
