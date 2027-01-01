# Nocturne

Nocturne 需要 Coda Core API Level 96 或更高版本。后端启动时加载 `main.mjs`，由模块在本机维护两条键为 `nocturne` 的记录。

- `coda/agent-sandbox@1` 记录隔离方式、工作区、特性、制品位置和就绪状态。插件只报告本机有没有可用的沙箱能力，不决定哪个 Agent 借用它：`status.enabled` 固定为 `true`，插件没有设置项。
- `coda/resource@1` 在资源页显示沙箱状态、平台包和运行器版本、协议、特性、制品核验和 harness 登记情况。在「设置 › 环境 › Nocturne › 管理资源」点击「重新检查」和调用沙箱的 `recheck` 都会依次重新探测并刷新两条记录。

插件按平台安装精确锁定的可选依赖。两端的运行器都支持 `timeout-optional`，出借会话可省略时长限制。

- `@coda-console/nocturne-darwin-arm64@3.0.1`。Mac 出借要求 Apple 芯片和 macOS 26 以上。运行器支持 `exec-read-local`，读取规则可以指定本地回退程序的绝对路径。
- `@coda-console/nocturne-linux-x64@2.11.5` 来自 `nocturne@f8faac1`，在沙箱内部挂载工作区和私有 HOME，不再需要 `fusermount3`；系统不限制普通程序建沙箱时会话直接用平台包，见[Linux 系统初始化](#linux-系统初始化)。启动时批量核对文件和目录。检出目录的变更订阅与清单核对都正常时，省去重复巡检。出借会话里 `stat`、`readdir`、`read` 的单次在途请求最多等 150 秒，超时返回 `EIO`。会话里有命令在跑时照常使用文件缓存。运行器特性 `machine-tree` 让会话按原路径看到整台项目机，由 Agent 插件按需请求。启用后，启动和恢复会话时扫描工作区旁的技能目录所需的跨机查询更少。Git 反复读取的小文件短时间内不再重复跨机核对和重读。其他程序对整机目录的修改，查看属性和目录可能要等约一分钟才可见，重新以只读方式打开文件最多晚 2.5 秒；已经打开的小文件可能一直读到打开时的内容。带常驻缓存服务 `nocturne cache serve`，由插件拉起，见[缓存服务](#缓存服务)。

每次探测先确认平台包与清单在插件版本根内，校验包版本、清单 SHA-256 和清单内每个文件的位置、大小及 SHA-256，再调用 `nocturne-lend version --json`。只有探测通过、支持 `lend@1`，并通过下面的平台检查时才就绪。平台不支持、缺包或核验失败时，不执行运行器，沙箱记录省略制品位置，资源页显示原因。

## macOS 引擎自检

在 macOS 上，版本与协议检查通过后，插件以空环境执行包内的 `nocturne selfcheck --json`（时限 15 秒）：

| 自检结果 | 状态 | 原因码 |
| --- | --- | --- |
| 引擎可用 | `ready` | — |
| 引擎不可用（macOS 低于 26、本机不支持虚拟化、制品不完整等） | `unavailable` | `sandbox-unavailable` |
| 进程被系统强杀（`SIGKILL` 或退出码 137），即未签名或签名损坏 | `unavailable` | `artifact-invalid` |
| 其他失败、超时或报告无效 | `unavailable` | `probe-failed` |

## Linux 系统初始化

在 `linux/x64` 上，版本与协议检查通过后，插件执行平台包里只读的 `nocturne-lend init --check --json`（时限 20 秒），由它检查本机。插件不以宿主身份执行 `probe`，不提权，也不写系统配置。

会话用哪一份 `nocturne` 看系统限不限制普通程序建沙箱：

| 系统 | 会话用的制品 | 要不要管理员 |
| --- | --- | --- |
| 不限制（如 Rocky Linux） | 平台包里的，启动前按清单核对 | 不需要装任何东西 |
| 限制（Ubuntu 24.04 起的缺省，AppArmor） | 受保护目录 `/usr/lib/coda/nocturne` 里的，须与平台包同一发布 | 首次由机主在「系统初始化」里确认，由 Coda 安装 |

- 预检失败时状态为 `unavailable`。退出码 66 表示平台不支持，其他失败（含超时或输出无效）记为 `probe-failed`。
- 必需项缺失或冲突时显示 `needs-setup`，两者并存时优先提示冲突。受保护目录里没有制品或是另一个发布时原因为 `artifact-missing`，文件损坏，或目录、文件的类型、归属、权限不对时为 `artifact-invalid`。没有制品、另一个发布，或目录归 root 但内容、权限不对，由「系统初始化」重新装好；`/usr/lib/coda/nocturne` 是符号链接、不归 root，或上级目录能被别人改动时，安装器不会替换，须由管理员先处理再重试。其他冲突项也一样。资源页「系统初始化」卡列出每项结果。`hidepid` 为可选项，不影响就绪。
- 必需项齐全后即为 `ready`，沙箱记录仍保留检查结果。
- 机主确认过一次之后，插件升级带来新制品时，sudo 免密的机器由 Coda 后端自动装上，见 [nocturne 的安装和升级](https://github.com/coda-console/nocturne/blob/main/lend/README.md#安装和升级)。sudo 要密码的机器回到 `needs-setup`，等机主再确认一次。

## 缓存服务

插件用具名进程 `cache-serve`（清单的 `contributes.processes`）拉起 `nocturne cache serve`，让同机同工作区的多个出借会话共用一份缓存。插件不传 `-dir`，监听目录由夜曲决定：`$XDG_RUNTIME_DIR/nocturne-cache`，没有这个变量时是 `/run/user/<uid>/nocturne-cache`。运行器去同一个目录找服务，找不到就用自己进程里的缓存。

- **什么时候起。** 仅 `linux/x64`：状态为 `ready`，并且已核验制品的版本不低于 `2.8.0`。macOS 不起。
- **用哪份程序。** 会话在用的那份 `nocturne`：受保护目录里的，或平台包里的（见上）。
- **跟着重新检查走。** 每次启动探测和「重新检查」之后核对一次：没在跑就拉起，在跑的和已核验清单一致就留用，清单变了就先停旧的再起新的，变成不可用就停掉。插件不定时检查，服务中途退出后等下次探测再起。
- **换代与后端重启。** 插件宿主换代、后端重启时服务照常运行，插件按名字接回同一个进程，进程条目上的标记是制品清单的 SHA-256。
- **卸载。** 卸载插件时后端停掉它。
- **旧宿主。** 后端没有 `coda.processes` 接口（API Level 105 之前）时不起。降级到没有这个接口的后端前，先卸载插件或在新后端上停掉服务：旧后端停不了已经在跑的那个。
- **出错。** 查询、停止或拉起失败只在后端日志记一行，不影响出借、沙箱状态和资源页，下次探测重新核对。服务自己的输出在插件状态目录的 `processes/cache-serve.log`。

关闭共用缓存在运行器侧设 `CODA_ISOLATED_CACHE=off`，插件没有为它加设置项。

## 制品索引

`artifacts.json` 由 `scripts/generate-artifacts.mjs` 根据平台包的 `release.json` 生成。发布前运行：

```sh
node plugins/nocturne/scripts/generate-artifacts.mjs
```
