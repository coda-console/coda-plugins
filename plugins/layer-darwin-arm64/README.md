# @coda-console/layer-darwin-arm64

供 Apple Silicon Mac 使用的纯 npm 平台包。包含 Developer ID（团队 `56A739S466`）签名的 `layer`、`layer-lend` 和原始 `manifest.json`，不含源码或安装脚本。

`layer` 和 `layer-lend` 采用[专有许可](./LICENSE)，仅允许作为 Coda 官方插件的组件通过 npm 原样免费安装和运行，其他权利由 coda-console 保留。

`1.2.0` 的制品来自 agent-layer 提交 `610fc60e37ba212020db45f27fe216d33d3cf1c3`，新增大映像按需装载、`layer-lend` 透明标准流（`transparent-stdio`）和钥匙串凭据条目。此版本还支持 ICU 数字格式化和 `recv` 的 `MSG_PEEK` 探读（读取数据但不从接收队列移除）。policy 通过管道传递，policy 及其中的环境变量值均不写入磁盘。

发布前在 coda-plugins 根目录运行 `node scripts/stage-layer.mjs`，从 [layer-darwin-arm64-610fc60 Release](https://github.com/coda-console/coda-plugins/releases/tag/layer-darwin-arm64-610fc60) 下载归档，按本目录的 `release.json` 核对大小、SHA-256 和文件权限，原样暂存。更新锁定表时须同步递增 npm 版本。

首发前须由包负责人本人在 npm 创建该包名（可用 `0.0.0` 占位），将 Trusted Publishing 绑定到 GitHub 仓库 `coda-console/coda-plugins` 的 `publish.yml` 并允许发布。合入 main 后由该工作流发布。
