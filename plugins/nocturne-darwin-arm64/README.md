# @coda-console/nocturne-darwin-arm64

供 Apple Silicon Mac 使用的纯 npm 平台包。包含 Developer ID（团队 `56A739S466`）签名的 `nocturne`、`nocturne-lend`、`pv`、`pvm` 和原始 `manifest.json`，不含源码或安装脚本。

`nocturne`、`nocturne-lend`、`pv` 和 `pvm` 采用[专有许可](./LICENSE)，仅允许作为 Coda 官方插件的组件通过 npm 原样免费安装和运行，其他权利由 coda-console 保留。

`2.7.0` 的制品来自 nocturne 提交 `53fcd9d`，由 Developer ID（团队 `56A739S466`）签发，最低 macOS 26.0。带上新 Mac 引擎 `mirror`：默认引擎不变（描述不写 `engine` 时即 `hardware`），新引擎要在描述里写 `"engine":"mirror"` 才用；`pv`（启动器）和 `pvm`（监视器）只供它用，须与 `nocturne` 放在同一目录。

`2.2.0` 的制品来自 nocturne 提交 `875bc65`，由 Developer ID（团队 `56A739S466`）签发。新增代次级脱敏的 `net-stats` 特性宣告（原始 TCP/DNS 计数与字节分桶）、只读控制套接字 `-control-readonly`（避免 HVF 抢占），以及统一的 fd 4 写调度器。仍保留纯 `arm64` 内嵌客体运行时，`agy 1.6.1` 的导入覆盖检查结果为 `uncovered: 0`。

`2.1.0` 的制品来自 nocturne 提交 `073d0c9`。签名的 `nocturne` 内嵌纯 `arm64` 固定客体运行时（`guest-runtime@1`），包含 5 个 Mach-O 镜像和 `icudt78l.dat`。客体不再依赖宿主的 `dyld_shared_cache`、`/usr/share/icu` 或 `FeatureFlags`，并已移除 `guest-libc++`、`guest-libz` 和 `guest-libbz2` 授权链。

同一份二进制在 macOS `27.2.1` 和 `27.0.1` 上均通过 `sandbox-exec` 硬隔离实测。`agy 1.6.1` 的导入覆盖检查结果为 `uncovered: 0`。

`2.0.2` 的制品来自 nocturne 提交 `911e471`。出借端加入“启动面”，打开会话时一次性列出祖先目录和缓存说明类文件，仅在发现变化时刷新，大幅减少高延迟下启动期间的跨网文件查询。

`2.0.1` 的制品来自 nocturne 提交 `000abc6e8bb9620f0d8cff93b6effcd5c13e6e7f`。它沿用 Agent Layer 更名为 Nocturne 后的命名：二进制为 `nocturne`、`nocturne-lend`，发布清单 schema 为 `nocturne-release@1`，与 1.x 不兼容。

`2.0.1` 在 agy `1.5.21` 和 `1.6.1` 下均通过验收。

自 `1.4.4` 起，Nocturne 在关闭文件描述符时清理对应的 kqueue 读写注册，避免借用期间出借机续期 OAuth 时连接收发 0 字节、误报「未登录」（nocturne #46）。

自 `1.4.3` 起，Nocturne 支持 `mcp-forward`。经 Nocturne 借用时，客体可以使用借用方的 Coda MCP。

自 `1.4.2` 起，Nocturne 在 `project-root` 下将整个 `/dev` 子树保留在出借侧，修复了转发 `/dev/ptmx` 导致的伪终端创建失败。

自 `1.4.0` 起，Nocturne 支持 `project-root`，项目机提供方授权后，客体可用原生文件工具访问工作区外的项目机文件。

自 `1.3.0` 起，制品清单包含导入覆盖结果，可在出借机上用 `layer imports` 核对应用的导入项。

自 `1.2.0` 起，Nocturne 支持大映像按需装载、`nocturne-lend` 透明标准流（`transparent-stdio`）和钥匙串凭据条目，还支持 ICU 数字格式化和 `recv` 的 `MSG_PEEK` 探读（读取数据但不从接收队列移除）。policy 通过管道传递，policy 及其中的环境变量值均不写入磁盘。

发布前在 coda-plugins 根目录运行 `node scripts/stage-nocturne.mjs`，从 [nocturne-darwin-arm64-53fcd9d Release](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-darwin-arm64-53fcd9d) 下载归档，按本目录的 `release.json` 核对大小、SHA-256 和文件权限，原样暂存。更新锁定表时须同步递增 npm 版本。

首发前须由包负责人本人在 npm 创建该包名（可用 `0.0.0` 占位），将 Trusted Publishing 绑定到 GitHub 仓库 `coda-console/coda-plugins` 的 `publish.yml` 并允许发布。合入 main 后由该工作流发布。
