# @coda-console/nocturne-darwin-arm64

供 Apple Silicon Mac 使用的纯 npm 平台包。包含 Developer ID（团队 `56A739S466`）签名的 `nocturne`、`nocturne-lend`、`pv`、`pvm` 和原始 `manifest.json`，不含源码或安装脚本。

`nocturne`、`nocturne-lend`、`pv` 和 `pvm` 采用[专有许可](./LICENSE)，仅允许作为 Coda 官方插件的组件通过 npm 原样免费安装和运行，其他权利由 coda-console 保留。

`3.0.1` 的制品来自 nocturne 提交 `f901d5b`（[nocturne-darwin-arm64-f901d5b](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-darwin-arm64-f901d5b)，归档 SHA-256 `1218564747e21e8ab9a02b41ef4e533787604fb369f3e1d25b7140b9141353a4`，构建时设 `LAYER_VERSION=3.0.1`）。由 Developer ID（团队 `56A739S466`）签发。运行器新增 `exec-read-local`，允许文件读取规则指定本地回退程序的绝对路径。运行器新增 `timeout-optional`，出借会话可以省略时长限制。

`3.0.0` 的制品来自 nocturne 提交 `e173631`，由 Developer ID（团队 `56A739S466`）签发。

- 只有一个引擎 `mirror`，要求 Apple 芯片和 macOS 26.0 以上。系统更低时 `nocturne selfcheck --json` 仍能运行，并以 `system-too-old` 说明原因。
- `pv`（启动器）和 `pvm`（监视器）须与 `nocturne` 放在同一目录。只有 `pvm` 带 Hypervisor 授权。
- 与 2.x 不兼容：借用描述没有 `engine`、`idleSnapshot`、`network.tlsRoots` 和 `limits.heapMiB`、`threadMiB`、`maxThreads`、`steps`，特性里没有 `idle-snapshot`、`net-stats`，再写会被拒绝。Agent 插件须与夜曲主插件同时更新。

发布前在 coda-plugins 根目录运行 `node scripts/stage-nocturne.mjs`，从 [nocturne-darwin-arm64-f901d5b Release](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-darwin-arm64-f901d5b) 下载归档，按本目录的 `release.json` 核对大小、SHA-256 和文件权限，原样暂存。更新锁定表时须同步递增 npm 版本。

合入 main 后由 `publish.yml` 以 Trusted Publishing 发布。
