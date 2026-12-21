# @coda-console/nocturne-linux-x64

供 Linux x86_64 使用的 Nocturne 原生沙箱纯 npm 平台包。包含 `nocturne`、`nocturne-lend` 和原始 `manifest.json`，不含源码或安装脚本。

`nocturne` 和 `nocturne-lend` 采用[专有许可](./LICENSE)，仅允许作为 Coda 官方插件的组件通过 npm 原样免费安装和运行，其他权利由 coda-console 保留。

`2.0.0` 的制品来自 nocturne 提交 `faad8c938cd55d66bf821477c6c3db2e4a475ad0`。发布前在 coda-plugins 根目录运行以下命令，从 [nocturne-linux-amd64-faad8c9 Release](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-faad8c9) 下载归档，按本目录的 `release.json` 核对大小、SHA-256 和文件权限，原样暂存。

```sh
node scripts/stage-nocturne.mjs --pending '[{"name":"@coda-console/nocturne-linux-x64","version":"2.0.0"}]'
```

更新锁定表时须同步递增 npm 版本。

首发前须由包负责人本人在 npm 创建该包名（可用 `0.0.0` 占位），将 Trusted Publishing 绑定到 GitHub 仓库 `coda-console/coda-plugins` 的 `publish.yml` 并允许发布。合入 main 后由该工作流发布。
