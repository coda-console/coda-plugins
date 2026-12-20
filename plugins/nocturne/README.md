# Nocturne

Nocturne 是 Agent 隔离出借的运行器，作为独立插件发布。插件通过可选依赖提供当前平台的 Nocturne npm 制品目录，并在资源页显示平台包、运行器、`lend@1` 协议、特性、制品摘要和 harness 登记情况。

`1.0.2` 在第一阶段将可选依赖钉到 `@coda-console/nocturne-darwin-arm64@2.0.2`，与启动面制品及其制品摘要保持一致，确保两包在同一次发布中配套。

没有当前平台制品时，资源页会显示「本平台没有 Nocturne 制品」。插件不提供模块、依赖命令、开发覆盖、`friendCapabilities`、自有协议或 `resolve` 操作。

`artifacts.json` 由 `scripts/generate-artifacts.mjs` 根据平台包的 `release.json` 生成。发布前运行：

```sh
node plugins/nocturne/scripts/generate-artifacts.mjs
```
