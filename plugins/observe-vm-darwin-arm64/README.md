# @coda-console/observe-vm-darwin-arm64

VictoriaMetrics 单机社区版（Apache-2.0）的 darwin-arm64 官方二进制。**它是纯 npm 包，不是 Coda 插件**：由 `@coda-console/observe` 以 `optionalDependencies` 引用，observe 用它起本机时序库。三个平台各有一个同类包（`darwin-arm64`、`linux-x64`、`linux-arm64`）。

包里只有 `bin/victoria-metrics`（可执行）、上游 `LICENSE` 与本说明；没有安装脚本，也不下载任何东西。

## 来源与版本

- 上游版本、资产名、字节数与 SHA-256 钉在仓库的 `scripts/observe-vm-lock.json`，三个包共用。上游的 `linux-amd64` 在这里叫 `linux-x64`。
- 二进制不提交进仓：发布前运行 `node scripts/stage-observe-vm.mjs`，按锁定表下载并核对后放入 `bin/` 与 `LICENSE`（两处都被 `.gitignore` 忽略）。校验不通过就失败。
- 上游 v1.158.0 的归档与仓库都没有 NOTICE，所以不带。

## 版本号

npm 版本是这个包自己的编号，从 `1.0.0` 起单调递增，**与上游 VictoriaMetrics 版本无关**；上游版本只记在锁定表里（当前见 `scripts/observe-vm-lock.json` 的 `version`）。
重新打包和升级上游都只是递增 npm 版本（补丁、次版本随意，只要更高），所以永远不会撞上已发布过的版本号。
锁定表里的上游版本或摘要变了，三个包的 npm 版本就必须在同一个 PR 里递增，`scripts/check-versions.mjs` 会核对。observe 主包对子包钉精确版本与完整性摘要，不按范围解析。
