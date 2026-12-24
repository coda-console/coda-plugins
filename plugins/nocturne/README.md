# Nocturne

从 `1.1.0` 起，Nocturne 需要 Coda Core API Level 96 或更高版本。后端启动时加载 `main.mjs`，由模块在本机维护两条键为 `nocturne` 的记录。

- `coda/agent-sandbox@1` 记录隔离方式、工作区、特性、制品位置和就绪状态。插件只报告本机有没有可用的沙箱能力，不决定哪个 Agent 借用它：`status.enabled` 固定为 `true`，插件没有设置项。
- `coda/resource@1` 在资源页显示沙箱状态、平台包和运行器版本、协议、特性、制品核验和 harness 登记情况。点击「重新检查」和调用沙箱的 `recheck` 都会依次重新探测并刷新两条记录。

`1.6.0` 在 macOS 上增加引擎自检。插件按平台安装精确锁定的可选依赖。

- `@coda-console/nocturne-darwin-arm64@2.2.0` 内嵌固定版本的纯 `arm64` 客体运行时，不再依赖宿主 `dyld_shared_cache` 在不同 macOS 版本之间的兼容性。
- `@coda-console/nocturne-linux-x64@2.8.0` 来自 `nocturne@c8781d6`，带工作区变更推送需要的运行器改动。包里虽有 `nocturne cache serve`，但插件暂不拉起，各出借会话用自己进程里的缓存。

每次探测先确认平台包与清单在插件版本根内，校验包版本、清单 SHA-256 和清单内每个文件的位置、大小及 SHA-256，再调用 `nocturne-lend version --json`。只有探测通过、支持 `lend@1`，并通过下面的平台检查时才就绪。平台不支持、缺包或核验失败时，不执行运行器，沙箱记录省略制品位置，资源页显示原因。

## macOS 引擎自检

在 macOS 上，版本与协议检查通过后，插件以空环境执行包内的 `nocturne selfcheck --json`（时限 15 秒）：

| 自检结果 | 状态 | 原因码 |
| --- | --- | --- |
| HVF 引擎可用 | `ready` | — |
| HVF 引擎不可用（不含引擎、本机不支持 Hypervisor、缺授权等） | `unavailable` | `sandbox-unavailable` |
| 进程被系统强杀（`SIGKILL` 或退出码 137），即未签名或签名损坏 | `unavailable` | `artifact-invalid` |
| 其他失败、超时或报告无效 | `unavailable` | `probe-failed` |

## Linux 系统初始化

在 `linux/x64` 上，插件自带的平台包只用来核验制品和执行 `version --json`。版本与协议检查通过后，插件核验受保护目录 `/usr/lib/coda/nocturne`，不跟随符号链接：

| 受保护目录的情况 | 状态 | 原因码 |
| --- | --- | --- |
| 目录或 `manifest.json`、`nocturne`、`nocturne-lend` 不存在 | `needs-setup` | `sandbox-unavailable` |
| 类型不对、是符号链接、组或其他用户可写、二进制不可执行 | `unavailable` | `artifact-invalid` |
| 清单 SHA-256 与插件平台包不一致（如插件已升级而目录仍是旧版） | `needs-setup` | `sandbox-unavailable` |
| 二进制的大小或 SHA-256 与清单不符 | `unavailable` | `artifact-invalid` |

以上任一情况都不执行该目录里的程序。全部通过后，插件才执行只读的 `/usr/lib/coda/nocturne/nocturne-lend init --check --json`，root 属主由它自己核验。插件不会以宿主身份执行 `probe`，也不会提权或写入系统配置。升级插件后须同步更新受保护目录并重新执行 `init`。

- 预检失败时状态为 `unavailable`。退出码 66 表示平台不支持，其他失败（含超时或输出无效）记为 `probe-failed`。
- 必需项缺失或冲突时显示 `needs-setup`。必需项缺失与冲突并存时优先提示冲突。资源页「系统初始化」卡列出每项结果。请本机管理员核对并处理冲突，执行 `sudo nocturne-lend init` 后点击「重新检查」。`hidepid` 为可选项，不影响就绪。
- 必需项齐全后即为 `ready`，沙箱记录仍保留检查结果。

## 制品索引

`artifacts.json` 由 `scripts/generate-artifacts.mjs` 根据平台包的 `release.json` 生成。发布前运行：

```sh
node plugins/nocturne/scripts/generate-artifacts.mjs
```
