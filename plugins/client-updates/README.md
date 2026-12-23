# Coda β 更新

只在**要更新的 Mac**（例如维护者的 MacBook）上给 Coda 后端安装这个插件，在插件详情中打开「分享到空间」。构建机和其他机器不用安装。在构建机的机主会话里直接运行命令，或由这个会话发起的项目流程脚本步骤运行。

```sh
coda-preview-update install "./Coda-preview.zip"
coda-preview-update status
```

把 ZIP 路径写在命令行上，Coda 会把文件传到 MacBook，单文件上限 1 GiB。命令在 MacBook 上执行，先把 ZIP 复制进插件状态目录。只接受解开后只有一个 App、通过深度严格签名校验的 Developer ID 包，团队须为 `56A739S466`，Bundle ID 须为 `dev.leavan.coda.preview`，版本和构建号须可读。允许换回较低构建号。

跨机借用命令时宿主拒绝访客和定时运行。**持有机上的本机访客会话可以使用本机命令**，命令拿不到可验证的访客身份。在给访客开放的目录中请留意这项权限。

## 看进度

两个命令成功都退出 0，stdout 只有一行 JSON。例如：

```json
{"installed":{"version":"1.2.3","build":"30"},"job":{"sha256":"37ee23a035a5b65533081b44db45e86453d67e9b41fe99ea504e42d46db99165","version":"1.2.3","build":"31","state":"waiting","reason":"请手动退出一次 Coda β","updatedAt":1798000000000}}
```

`install` 登记后就返回。包有问题会退出非零并返回 `{"error":"原因"}`，不改已有任务。部署流程用 `status` 核对 `job.sha256` 和本次 ZIP 的 SHA-256，等同一摘要的任务变为 `installed`。摘要不同表示当前显示的是另一包。没有任务时 `job` 为 `null`。`installed` 实读 `/Applications/Coda β.app` 的 Info.plist，没有可识别的预览版时为 `null`。资源页也能查看已装版本、构建号、任务状态、原因和更新时间（epoch 毫秒），记录只读。

| 状态 | 含义 |
| --- | --- |
| waiting | 看 reason。可能在等上一包完成，或等 Coda β 空闲、保存草稿并自行退出。旧版需手动退出一次。 |
| installing | 正在替换或验证启动。新提交会排队，status 显示最新提交。 |
| installed | 安装完成。 |
| failed | 看 reason，处理后可重新提交相同 ZIP。 |

同一摘要的任务等待中或安装中时，重复提交直接返回该任务。已完成的任务只在当前 App 的目录 inode、版本和构建号仍与该任务一致时复用。若其他渠道换过 App，重新提交原包会再次安装。不同包只保留最后一个等待任务，正在安装的会先完成。

## 退出、恢复和授权

常驻模块随后端启动，从插件状态目录恢复任务。运行中的客户端若支持 `CodaReplaceRequestVersion = 1`，插件在 `~/Library/Application Support/Coda Preview/Replace/` 写入 `request.json`，每 30 秒以相同 UUID 续期至 90 秒后。收到匹配的 `accepted.json` 后再等进程退出，60 秒仍未退出就换 UUID 重发。插件不会给客户端发信号。

插件只按 Info.plist 中的 `CFBundleExecutable` 判断主程序是否在运行，附带进程不阻塞更新。替换前复查主程序和目标目录，拒绝符号链接、非目录或其他 Bundle ID。已有 App 通过系统 Ruby 调用 macOS 的 `renamex_np(RENAME_SWAP)` 原子交换，插件状态目录须与目标在同一卷。只有按请求退出才会在后台重开。新包和回滚后的旧包都用 `open -g <App 路径> --args --coda-update-relaunch` 启动。15 秒内未启动或启动后未持续存活 15 秒，会放回旧包、重新打开旧版并记为失败。确认成功后才清理旧包和 ZIP。

通常同团队签名可直接替换。若 macOS 拒绝更改 App，请到「系统设置 → 隐私与安全性 → App 管理」允许 Coda 后端，再重新提交。若系统也拒绝回滚，按失败原因查看保留的暂存目录。
