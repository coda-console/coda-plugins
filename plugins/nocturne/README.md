# Nocturne

从 `1.1.0` 起，Nocturne 需要 Coda Core API Level 96 或更高版本。后端启动时加载 `main.mjs`，由模块在本机维护两条键为 `nocturne` 的记录。

- `coda/agent-sandbox@1` 记录隔离方式、工作区、特性、制品位置和就绪状态。首次在 `darwin/arm64` 默认放行，其他平台默认不放行。已有的 `status.enabled` 在启动和重新检查时都会保留。
- `coda/resource@1` 在资源页显示沙箱状态、平台包和运行器版本、协议、特性、制品核验和 harness 登记情况。点击「重新检查」和调用沙箱的 `recheck` 都会依次重新探测并刷新两条记录。

`1.4.0` 按平台安装精确锁定的可选依赖。

- `@coda-console/nocturne-darwin-arm64@2.2.0` 内嵌固定版本的纯 `arm64` 客体运行时，不再依赖宿主 `dyld_shared_cache` 在不同 macOS 版本之间的兼容性。
- `@coda-console/nocturne-linux-x64@2.2.0` 与 macOS 平台包同步到 `nocturne@875bc65`，新增代次级脱敏 `net-stats`、`-control-readonly` 只读采样控制套接字与统一 fd 4 写调度器。

每次探测先确认平台包与清单在插件版本根内，校验包版本、清单 SHA-256 和清单内每个文件的位置、大小及 SHA-256，再调用 `nocturne-lend version --json`。只有探测通过、支持 `lend@1` 且本机放行时才就绪。平台不支持、缺包或核验失败时，不执行运行器，沙箱记录省略制品位置，资源页显示原因。

## Linux 系统初始化

在 `linux/x64` 上，版本与协议检查通过后，插件执行只读的 `nocturne-lend init --check --json`。插件不会以宿主身份执行 `probe`，也不会提权或写入系统配置。

- 预检失败时状态为 `unavailable`。退出码 66 表示平台不支持，其他失败（含超时或输出无效）记为 `probe-failed`。
- 必需项缺失或冲突时，即使尚未放行也显示 `needs-setup`。必需项缺失与冲突并存时优先提示冲突。资源页「系统初始化」卡列出每项结果。请本机管理员核对并处理冲突，执行 `sudo nocturne-lend init` 后点击「重新检查」。`hidepid` 为可选项，不影响就绪。
- 必需项齐全后仍保留检查结果。Linux 首次默认不放行，未放行时显示 `unavailable`（`not-enabled`），已放行才显示 `ready`。重新检查不会改变放行决定。

## 制品索引

`artifacts.json` 由 `scripts/generate-artifacts.mjs` 根据平台包的 `release.json` 生成。发布前运行：

```sh
node plugins/nocturne/scripts/generate-artifacts.mjs
```
