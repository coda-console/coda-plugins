# @coda-console/nocturne-linux-x64

供 Linux x86_64 使用的 Nocturne 原生沙箱纯 npm 平台包。包含 `nocturne`、`nocturne-lend` 和原始 `manifest.json`，不含源码或安装脚本。

`nocturne` 和 `nocturne-lend` 采用[专有许可](./LICENSE)，仅允许作为 Coda 官方插件的组件通过 npm 原样免费安装和运行，其他权利由 coda-console 保留。

`2.11.5` 的制品来自 nocturne 提交 `f8faac1`（[nocturne-linux-amd64-f8faac1](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-f8faac1)，归档 SHA-256 `b1bab888c13059997dbfe25d82fa6cb711f7bbe13586871f5b124a7bf4d1f0aa`，构建时设 `LAYER_VERSION=2.11.5`）。出借会话里 `stat`、`readdir`、`read` 的单次在途请求最多等 150 秒（高于借用断线 120 秒的恢复预算），超时关闭该请求并返回 `EIO`，对端漏答时不再一直卡住。排队等名额和退避重试不计时，可能等待审批或进程的操作不设上限。

`2.11.4` 的制品来自 nocturne 提交 `f901d5b`（[nocturne-linux-amd64-f901d5b](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-f901d5b)，归档 SHA-256 `afb6a0419707f7049a27fb189376f52e56e2f0c19d56397e45d89b1c664d41c7`，构建时设 `LAYER_VERSION=2.11.4`）。启动时批量核对文件和目录。检出目录的变更订阅与清单核对都正常时，省去重复巡检。运行器新增 `timeout-optional`，出借会话可以省略时长限制。

`2.11.3` 的制品来自 nocturne 提交 `1fb3436`（[nocturne-linux-amd64-1fb3436](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-1fb3436)，归档 SHA-256 `7d0a5431962a6330564aff2c7779cd78c38f3fb9fcfbec235d0927a90f5b922f`，构建时设 `LAYER_VERSION=2.11.3`）。小文件（64 KiB 以内）读过后按版本留在会话的连接里，同一版本不再重读。整机目录（`machine-tree`）里这样的文件，2.5 秒内再次以只读方式打开时不再跨机核对，减少 Git 反复读取工作树元数据的往返。其他程序或仍在运行的命令所做的改动，重新以只读方式打开最多晚 2.5 秒看到。已经打开的文件没有这个上限：留在内存里的内容按打开时的版本读出，要看到之后的改动须重新打开。会话写入、命令结束或授权变化时立即重新核对，以写方式打开始终核对；检出目录里的打开不放宽。

`2.11.2` 的制品来自 nocturne 提交 `bba6ebe`（[nocturne-linux-amd64-bba6ebe](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-bba6ebe)，归档 SHA-256 `5a9ac58cc55fd2d84a863fe1e852358bcd2336dbc7bf37ea16789682b550dfbb`，构建时设 `LAYER_VERSION=2.11.2`）。整机目录（`machine-tree`）约每分钟核对一次工作区上级目录。启动面之外的文件和目录属性、路径不存在的结果和目录首页各缓存一分钟，减少启动和恢复会话时反复扫描技能目录的跨机往返。其他程序或仍在运行的命令所做的改动可能延迟一分钟才可见。会话写入时仍立即作废相关缓存，命令结束时仍清空属性和目录页，打开文件时仍核对版本。

`2.11.1` 的制品来自 nocturne 提交 `ec1d5bd`（[nocturne-linux-amd64-ec1d5bd](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-ec1d5bd)，归档 SHA-256 `eea0af53e0b260441535a6107cb108c702361256897b17a5be53c50516015836`，构建时设 `LAYER_VERSION=2.11.1`），修正整机目录（`machine-tree`）在高延迟出借机上很慢：工作区以上各级目录的清单整个会话保留，命令结束后一起核对，不再逐个重查；工作区外的目录属性保留 10 秒（原来 1 秒）。后台核对失败时丢掉旧的结果，重新去问。

`2.11.0` 的制品来自 nocturne 提交 `d1587b3`（[nocturne-linux-amd64-d1587b3](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-d1587b3)，归档 SHA-256 `7b252d87848dfbaac783242db16378d909cf66026156ed8e128428a9226f87e7`，构建时设 `LAYER_VERSION=2.11.0`），新增运行器特性 `machine-tree`：描述要了它，出借会话就按原路径看到项目机的整棵目录树（系统目录和 `/workspace` 仍是出借机的），项目机上的会话临时目录另走一条连接。

`2.10.2` 的制品来自 nocturne 提交 `f7f9bb1`（[nocturne-linux-amd64-f7f9bb1](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-f7f9bb1)，归档 SHA-256 `f1b273406367291e48c4120dcf9aa047ef2825d0987c0fa3b7d3961aedc7cbd0`，构建时设 `LAYER_VERSION=2.10.2`），出借会话里有命令在跑时照常使用文件缓存：不再停用属性、目录列表、启动预取和长期缓存，命令开始时也不清空；命令结束时仍等它的改动通知（至多 2 秒）并作废短时缓存。

`2.10.1` 的制品来自 nocturne 提交 `1604bb8`（[nocturne-linux-amd64-1604bb8](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-1604bb8)，归档 SHA-256 `017ae417cc1302960c4f0192ef09102aee6fefac2f69ad83d8f9fcd0bc0ba26f`），修准 `nocturne-lend init --install` 的消息：自动升级授权没写成时写明原有授权不变；写授权和清退旧版服务互不影响，没做成的都写进消息。沙箱本身没有改动。

`2.10.0` 的制品来自 nocturne 提交 `57c86e3`（[nocturne-linux-amd64-57c86e3](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-57c86e3)，归档 SHA-256 `32adadce936a645ec71a08b96c46cca091f7b24ca365bd78ecaf52becdd2099e`），Linux 沙箱减少对管理员的依赖：私有 HOME 与工作区的 FUSE 改在沙箱自己的挂载命名空间里挂载，不再需要 `fusermount3`；系统不限制普通程序建用户命名空间时，会话直接用本包里的 `nocturne`，不要求 `/usr/lib/coda/nocturne`；新增 `nocturne-lend init --install`，由 root 核对后整体替换受保护目录里的制品。替换后、安装完成（删除安装记录）前的任何失败都会尝试换回原来的制品，是否换回以命令输出的消息为准；安装完成后才失败的（旧版服务没有清退）保留新制品。

`2.9.3` 的制品来自 nocturne 提交 `3a4c4b5`（[nocturne-linux-amd64-3a4c4b5](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-3a4c4b5)，归档 SHA-256 `e36f24970c6427f6f897222ee934b11eb570c6e3fcbdc5f991f70f8fb4d6a547`），修复出借会话里直接覆盖已有文件（`>`、`cp`、`tee` 等以 `O_TRUNC` 打开）时报错并清空项目机上该文件的问题：清空与写入都按打开时的版本提交，对方同时改过时返回 `EBUSY`，保留对方内容。

`2.9.2` 的制品来自 nocturne 提交 `9e29725`（[nocturne-linux-amd64-9e29725](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-9e29725)，归档 SHA-256 `93cee88223d2b2c96a2119abf30eec8b12ec6917cff3d737957d1c50b2bdb7da`），修复升级夜曲后已有出借会话因 `engine-changed` 打不开的问题：会话绑定只锁入口、底座和隔离，升级或回退夜曲后已有出借会话照常能用。`2.9.1` 及更早的运行器仍逐项比对，回退到这些版本时只认首次绑定时就是同一组合的会话。

`2.9.1` 的制品来自 nocturne 提交 `057a624`（[nocturne-linux-amd64-057a624](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-057a624)，归档 SHA-256 `2533f1baf53bcbd9cff3d14365724056069da071c6431777cd9360af1268799a`），修复 `2.9.0` 的缓存回归：晚到的旧目录事件不再清掉目录的过期标记，写入文件后目录的修改时间和大小能重新取到新值。

`2.9.0` 的制品来自 nocturne 提交 `a4ecc72`（[nocturne-linux-amd64-a4ecc72](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-a4ecc72)，归档 SHA-256 `6ec53b84dc96570e750da237dd40e171f4640f13eef0f8e7e5e15a2f839501a3`），出借端的写入路径去掉可推出的远程 stat，rename 后保留已确认内容；共用缓存服务协议由 2 升为 3，旧 `2.8.0` 服务在新版服务就绪且自身无连接时退出。

`2.8.0` 的制品来自 nocturne 提交 `c8781d6`（[nocturne-linux-amd64-c8781d6](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-c8781d6)，归档 SHA-256 `136b69ea8b8f60c6990c8b80b54f98a879a90ad353bf3904bb9e2f7972070fbb`），出借端改为长期缓存并订阅项目机的工作区变更（推送正常时打开命中的文件不再回项目机核对），新增常驻缓存服务 `nocturne cache serve`（同机同工作区的多个会话共用一份缓存，缺省目录由夜曲自定，服务不可用时各会话改用自己的缓存），`exec.rules` 新增通用只读转发 `provider-read`（运行器特性 `exec-read`），由项目机按登记表执行。

`2.7.0` 的制品来自 nocturne 提交 `5e90a1d`（[nocturne-linux-amd64-5e90a1d](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-5e90a1d)，归档 SHA-256 `34cad7f9edcbbc4d84064d892b88a39dac089399e79bb9d520ac586cef39ccec`），Linux 原生出借改为由拉起运行器的服务用户直接启动会话，不再使用专用账号、控制 socket、服务单元与跨 UID 层（`nocturne-lend init` 停用并删除旧版服务、控制 socket 与 `client.json`，正在经旧服务运行的会话随之结束；旧专用账号与数据不动，其下会话不迁移，由机主手工清理），实际执行的 `nocturne` 固定取受保护目录 `/usr/lib/coda/nocturne` 并逐次核对归属、写位、清单与摘要；描述新增 `startupFiles`（特性 `startup-files`），提供方协议新增 `startup`，在客体运行前单包预热工作区；并修复 Linux 工作区只读打开读到缓存旧版本、版本核对与内核旧页失效死锁、FUSE splice 向子进程多继承描述符，以及 `init` 开启 linger 后误报需要重启。

`2.6.0` 的制品来自 nocturne 提交 `159e004`（[nocturne-linux-amd64-159e004](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-159e004)，归档 SHA-256 `5ce175bc5c52f547c2e4073a9f5164d5e6734e27639b16b280af7bbed82435bb`），移除 Linux 原生出借底座的单机并发 1 硬锁与预检整机静态容量余量假设（`nocturne-lend.socket` `MaxConnections=1024`，升级期通过持久 `slot.lock` 与 `2.5.x` 双向互斥排空），改为每会话 `run.lock` 状态独占与 `runs/<id>.{lock,json}` 按实例崩溃孤儿精准回收，并在共享宿主网络命名空间下补齐基于 `sockfs` inode 与 `INET_DIAG_SKV6ONLY` 的回环端口复用隔离。

`2.5.1` 的制品来自 nocturne 提交 `021b007`（[nocturne-linux-amd64-021b007](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-021b007)，归档 SHA-256 `480dd3b13241fd68d0b42d044151f8d780da6dd35a9ccead7bc1c3c5174a8856`），Linux `workspace` FUSE 挂载补齐目录首页（≤ 2 MiB）与有界续页（≤ 256 KiB）的 20 秒正向子项属性复用（多页同轮收齐统一起算、命中不续期、缺项回源、本地变更清空全部短时目录页），并将 Linux `exec.rules` 远程命令完整生命周期接入缓存失效屏障。

`2.5.0` 的制品来自 nocturne 提交 `fbe38c3`（[nocturne-linux-amd64-fbe38c3](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-fbe38c3)，归档 SHA-256 `4d330ead3b15c1f6e97ce061bf04661e1f5a44e151531147502ecf7746555bfa`），Linux 原生沙箱补齐 `exec.rules`（`exec-rules@1` 与运行器特性 `linux-exec`）的受控命令中继与命名空间内缺失命令路径覆盖；描述显式指定客体 `SHELL` 与 `provider` 规则时原样保留。

`2.4.0` 的制品来自 nocturne 提交 `f5d4c63`（[nocturne-linux-amd64-f5d4c63](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-f5d4c63)，归档 SHA-256 `e535b2c5deb3e77fc26e650ea0c590bf922d89055e6e1c7969893bd48b1bd17b`），Linux 原生沙箱支持在私有 HOME 中以 FUSE 提供虚拟凭据文件（`credential-files@1`），并通过 `credentials` / `credential-writeback` 自动刷新写回。

`2.3.0` 的制品来自 nocturne 提交 `651e436`，新增系统级 `systemd` socket 独立执行身份切换、跨 UID `home`/`forget` 会话管理、客体原路径工作区视图与固定 `/workspace/view/home`、初始化四键输出，并将版本对齐为 `LAYER_VERSION=2.3.0`。

`2.2.0` 的制品来自 nocturne 提交 `875bc65`，同步包含代次级脱敏的 `net-stats` 特性宣告、只读控制套接字 `-control-readonly` 与统一的 fd 4 写调度器。

`2.1.0` 的制品来自 nocturne 提交 `073d0c9`。`providerFS` 以 `O(1)` 时间查询文件打开历史，`providercache` 修复了重新列出目录或目录消失时缓存未正确失效的问题。本版包含 AppArmor 路径白名单对 `@` 字符的修复，未引入任何 Darwin 运行时文件。

`2.0.1` 的制品来自 nocturne 提交 `fe2ca637dcac5977ba60b2c848ef43a5c64731a7`，修复了 Ubuntu 24.04 上 AppArmor 路径白名单不支持 npm 作用域包名中 `@` 字符的问题。

发布前在 coda-plugins 根目录运行以下命令，从 [nocturne-linux-amd64-57c86e3 Release](https://github.com/coda-console/coda-plugins/releases/tag/nocturne-linux-amd64-57c86e3) 下载归档，按本目录的 `release.json` 核对大小、SHA-256 和文件权限，原样暂存。

```sh
node scripts/stage-nocturne.mjs --pending '[{"name":"@coda-console/nocturne-linux-x64","version":"2.10.0"}]'
```

更新锁定表时须同步递增 npm 版本。

首发前须由包负责人本人在 npm 创建该包名（可用 `0.0.0` 占位），将 Trusted Publishing 绑定到 GitHub 仓库 `coda-console/coda-plugins` 的 `publish.yml` 并允许发布。合入 main 后由该工作流发布。
