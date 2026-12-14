# Mac 维护

在频繁编译或创建 worktree 的 Mac 上，macOS 27 的文件事件服务 `fseventsd` 可能持续累积路径记录，占用数 GB 内存（[coda#2448](https://github.com/coda-console/coda/issues/2448)）。「文件事件服务守护」定时检查占用，超过阈值时重启服务。

## 历史迁移说明：从宿主资源（host）迁移

1. 安装「Mac 维护」（`@coda-console/mac-maintenance`）。
2. 在需要守护的每台 Mac 上打开「Mac 维护」的「守护文件事件服务」。如果以前改过周期或阈值，请在这里重新设置。
3. 关闭「宿主资源」的「守护文件事件服务」，或卸载「宿主资源」，避免两个流程重复检查。

本插件独立保存设置和重启次数，不读取 host 的设置或历史计数。

## 设置

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| `mac-maintenance.fseventsdGuard` | 关闭 | 控制定时启动（`coda:autoRun`） |
| `mac-maintenance.fseventsdSchedule` | `R/PT10M` | 每 10 分钟一次，使用 ISO 8601 重复间隔，最短 5 分钟 |
| `mac-maintenance.fseventsdThresholdMB` | 512 | 内存阈值，单位 MB，最小 64 |

## 运行与权限

流程 `mac-fseventsd-guard` 按机器运行（`coda:scope="machine"`），不申请名额。脚本只在 macOS 上由本实例的正式后端（`CODA_ARBITER`）执行检查。

用 `pgrep -x fseventsd` 找到进程，再用 `top -l 1 -pid <PID> -stats mem` 读取内存占用。未超过阈值时只记录占用，超过时执行 `sudo -n killall fseventsd`。成功后在本插件状态目录的 `fseventsd-guard.json` 中累计重启次数。

读不出占用或重启失败时，流程记录原因，本次不重试，等下个周期再检查。重启失败时，日志和步骤摘要会提示手动执行 `sudo killall fseventsd`。

自动重启需要免密权限。插件不会修改 sudoers。如需授权，请用 `sudo visudo -f /etc/sudoers.d/fseventsd` 添加以下规则，把 `<用户名>` 换成运行 Coda 的用户名。

```
<用户名> ALL=(root) NOPASSWD: /usr/bin/killall fseventsd
```
