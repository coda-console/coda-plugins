# Magpie

把 [Magpie](https://github.com/yetone/magpie) 的本机网关作为 Coda 的[模型服务](https://github.com/coda-console/coda/blob/main/docs/plugins.md#模型服务)提供出来，
Pi 等选用模型服务的插件直接选它，不用填地址和 Key。Magpie 自己管 provider、订阅账号和路由组，额度用完时自动换下一个账号。

## 提供的模型服务

网关在 `127.0.0.1:3425`，只在本机监听，不要 Key（随便填什么都行）。它讲三种接口，各提供一个服务：

| 服务 | 接口 | 地址 |
| --- | --- | --- |
| `magpie/openai`（Magpie · OpenAI Chat） | `openai-completions` | `http://127.0.0.1:3425/v1` |
| `magpie/responses`（Magpie · OpenAI Responses） | `openai-responses` | `http://127.0.0.1:3425/v1` |
| `magpie/anthropic`（Magpie · Anthropic） | `anthropic-messages` | `http://127.0.0.1:3425` |

模型列表来自网关的 `/models`，模型 ID 写作 `<Magpie 的 provider>/<模型>`（如 `deepseek/deepseek-v4-pro`），路由组是 `group/<id>`。
接口之间的翻译（流式、工具调用、推理）由 Magpie 做，所以选哪个服务都能用全部模型；一般选 OpenAI Chat。

在 Pi 里用：在「设置 › 环境」里打开这台电脑的页面，展开「Pi」，在「Provider」添加一行（行名如 `magpie`），「来源」选「Magpie · OpenAI Chat」，地址和 Key 都不用填。

## 额度

资源页的「Magpie」列出 Magpie 手里的每个订阅、套餐和余额，一个一行，名字是服务加上它是谁的（别名，没有就是用户；Coda 别的插件也有的 Codex、Grok 等也列）：
每个额度窗口一个读数，同别的插件写「剩余 N%」和重置时间（窗口名写成「5 小时」「7 天」「月度」）；有余额、可用重置次数的各一个读数，合计至多 8 个；网关答了 200、但某个订阅读不出来（`data[].error`，如 OpenCode Zen 不让 API key 查余额）时，那一行照常列出，带单行的原因，其余订阅不受影响，命令照常退出 0。
数据来自网关的 `GET /v1/magpie/quotas`，由记录命令 `scripts/quotas.mjs` 读（`coda/resource@1`，不定时，资源页打开、点「刷新」时运行）。网关没有应答、答复不对或 20 秒内没读完时，命令以非零退出，原因写在标准错误的最后一行：Coda 保留上一份记录，资源页显示「更新失败：原因」，不会用一条只有错误的记录顶掉原来的额度。
它在跑 Magpie 的那台机器上；空间里别的机器用的是同一个 Magpie，看那台的就行。

## 同型号映射

经 Magpie 走的请求，用量里只有请求的模型 ID（如 `group/ds-flash`、`opencode-go/deepseek-v4.1-flash`），拿不到实际型号。
插件定义协议 `magpie/models@1`，本机一条记录，一个只读的安全查询 `names`（权限组 `read`），返回 `{ names: { "<请求的模型 ID>": "<底层型号名>" }, services: ["coda://<接口>/<UUID>"] }`，
别的插件（目前是 Token 消耗榜，写在它的 `optionalUses`）按它把同一个底层型号的请求并成一行。你在设置 `magpie.modelNames` 里写明的优先；下表是没写明时自动推导的规则，是确定的，不猜：

| 请求的模型 ID | 底层型号名 |
| --- | --- |
| `provider/model` | 你在 Magpie 里为它声明的同型号名（设置里的 `modelSameAs`，键是 `provider/model`）；没声明就是去掉第一段 provider 后剩下的全部，如 `opencode-go/deepseek-v4.1-flash` 是 `deepseek-v4.1-flash`；对端 Magpie 也是一个 provider，`rig/opencode-go/deepseek-v4.1-flash` 是 `opencode-go/deepseek-v4.1-flash`，要把它也当作 `deepseek-v4.1-flash`，须在 Magpie 里为它声明 |
| `auto/<名字>` | `<名字>`（Magpie 自己按同名或同型号声明建的组） |
| `group/<名字>`（你手建的组） | **所有成员的底层型号名都相同时**才归到那个名字；成员可以是普通成员，也可以是别的组（展开到底）。成员有任何不同、有展开不了的（不认识的组、`provider/*` 这样的通配、空组）或组里套了自己（有环），这个组不归并，保持自己的名字单独一行 |
| 其余 | 原样，不在结果里 |

手建组的成员可以带路由修饰，它们不是型号的一部分：`:fast`、推理强度（`:high`、`:low+high`）和账号（`#<账号>`）都先去掉再算（网关把它原样列为模型的 ID 除外，如模型自己带冒号）。
手建组里有一个「匹配不到任何模型」的模式（`provider/*` 之类），或 `magpie group show` 的输出不是 Magpie 打印的样子（读不懂就不猜），这个组不归并。
结果只含按规则能确定、且名字与请求的模型 ID 不同的项；不建全局型号表，不用厂商、目录或价格信息。

`services` 是**这台机器上**本机 Magpie 插件提供的那几个模型服务的资源引用（用量行里的 `service`）：映射只对走这些服务的请求有效。
空间里别台的 Magpie 有它自己的组和声明，A 机的 Agent 用 B 机的 Magpie 服务时，那些行的 `asked` 是 B 机 Magpie 里的名字，不能拿本机的映射去套。
引用向 Coda 问（`coda resources list <接口>`，再 `coda resources explain <引用>`，取 `ref` 是本插件的 `magpie/<id>`、来源是本机的），不自己推算资源 ID。

**怎样在 Magpie 里声明同型号**：在 Magpie 里为一个模型声明它「同于」哪个型号名，Magpie 把它存在 `settings.json` 的 `modelSameAs`（键是 `provider/model`，值是型号名）；
声明过的模型，不管在 `auto/` 组还是你手建的组里，都按这个名字算。手建组要归并，就让它的每个成员归到同一个名字：名字本来不同的成员（如对端 Magpie 的 `rig/…`）声明成同一个即可。

**免费来源后缀**：没有声明的模型，名字末尾的 `-free` 或 `:free`（大小写不敏感，只剥一次）不算型号的一部分：`opencode-zen/deepseek-v4.1-flash-free`、`opencode-go/deepseek-v4.1-flash:free` 都是 `deepseek-v4.1-flash`，`auto/<名字>` 的名字也一样处理。
手建组里混着带 `-free` 的免费来源和不带的付费来源（如 `group/ds-flash`：`opencode-zen/deepseek-v4.1-flash-free` 加 `opencode-go/deepseek-v4.1-flash`）时，成员的名字相同，自动归并到 `deepseek-v4.1-flash`；经对端 Magpie 转来的成员仍带着 `rig/…` 前缀，名字还是不同，需要声明。
只剥这一个后缀，不动 `-mini`、`-pro`、`-flash`、`-highspeed`、`-thinking`、版本号这类别的型号；剥完不能把型号剥没：最后一个 `/` 之后的部分必须非空、末尾不是 `-`、`:`、`/` 或空白，所以 `-free`、`provider/:free`、`foo--free`、`foo:-free` 原样保留，裸词 `free` 和 `my-free-model` 不匹配。
**声明过的优先于剥后缀**：`modelSameAs` 里写了某个带 `-free`／`:free` 的原 ID，就用声明的名字，原样不剥（声明成 `special:free`，`auto/special:free` 的名字也不再剥）。带后缀的 ID 声明成它自己（`"p/m-free": "p/m-free"`）表示不归并：这一项照样留在返回的映射里，Token 榜把映射给出的名字当最终名字、不再剥后缀，所以它自成一行；普通 ID 声明成自己没有这一项。要某个 ID 不归并，也可以用下面的 `magpie.modelNames`。

**直接写明型号**：自动推导对不上时（手建组的成员里有经别台 Magpie 转来的、名字本来就不同的），用设置 `magpie.modelNames` 直接写明某个请求型号就是哪个底层型号，不用去改 Magpie 的配置（那会改变它的自动分组与路由）。
值是一张表，行名是请求的模型 ID，值是底层型号名，默认空。例如把手建组 `group/ds-flash` 归到 `deepseek-v4.1-flash`：

```json
{ "magpie.modelNames": { "group/ds-flash": "deepseek-v4.1-flash" } }
```

写明的**优先于上面的自动推导**：写明的行直接用写明的名字，不管自动推导给了别的名字还是没有；名字与行名相同（如 `"group/ds-flash": "group/ds-flash"`）表示这个型号不归并，也盖掉自动推导，也盖掉 `-free`／`:free` 的自动归并（如 `"opencode-zen/deepseek-v4.1-flash-free": "opencode-zen/deepseek-v4.1-flash-free"` 让这个免费来源自成一行：带 `-free`／`:free` 的行名写成自己，返回里保留这一项，让 Token 榜不再剥它；普通行名写成自己仍是从映射里去掉）。
行名或名字不是 1–200 字的非空文本的行被忽略。返回里带 `normalized: true`（`magpie/models@1` 的 `names` 结果新增的可选布尔字段）：表示 `names` 里的名字已是最终名字（`-free`／`:free` 已按上面的规则归并，用户声明或写明的名字原样保留），Token 榜读到就原样用、不再剥后缀；没有这个字段的旧版 Magpie 插件（1.9.5 及之前），Token 榜对每个名字补做一次原始名的归并。
写明的行不依赖 Magpie 在线（它不在网关的模型列表里也照样给），所以没装 Magpie、没启动或读取超时时它们仍然返回；`services` 单独向 Coda 取，取不到就是空（没有 `services`，Token 榜不套映射）。

数据来源（只读，不要 Magpie 的图形界面开着）：网关的 `GET /v1/models`（有哪些模型 ID）、`~/.config/magpie/settings.json` 的 `modelSameAs`、
`magpie group show group/<id>`（Coda 交来的那份 `magpie`；每个手建组的成员，运行时带 `MAGPIE_NO_ACCOUNTS=1`，让它不读 Agent 的登录）。
插件自己不打开存着 Key 的 `providers.json`，不读取也不输出任何 Key；读手建组成员是调用 Magpie 命令行完成的，命令行读它自己的配置、启动时做它自己的设置迁移，是 Magpie 本身的行为，和你平时运行它一样。
没装 Magpie（Coda 没交来 `magpie`）、没启动、读不到，或整次读取（含读设置、运行命令）8 秒内没读完，自动推导的部分为空（不返回读到的一部分），不报错；`modelSameAs` 的格式读不懂就当没声明。
记录命令是 `scripts/models.mjs`，操作命令是 `scripts/names.mjs`，规则在 `scripts/same.mjs`。

## 安装

在「设置 › 环境」里打开这台电脑的页面，点「插件」右边的「＋」，搜「Magpie」添加（要 Coda API Level 108 及以上）。

**`magpie` 程序归 Coda 管**：插件在清单里把它声明为依赖的外部程序（`contributes.tools.magpie`），由 Coda 在每台机器上按顺序找
`~/.local/bin/magpie`、PATH 上的 `magpie`、`/Applications/magpie.app/Contents/MacOS/magpie`、`~/Applications/magpie.app/Contents/MacOS/magpie`，
第一份能运行的就是用的那份，问版本时带 `MAGPIE_NO_ACCOUNTS=1`（不读 Agent 的登录）。插件的脚本只用 Coda 交来的这一份（`CODA_TOOLS`），自己不找；
Coda 没交来时，设置动作报错「这台机器上没有可用的 magpie：去「设置 › 环境」展开「Magpie」点「修复」」，同型号映射读不了手建组（标准错误说同一句）。

**谁装、谁升**：只在你安装、更新插件或点「修复」时，由 Coda 运行插件的安装脚本（`scripts/install.mjs`）。它只管把程序装上、升上去，不碰正在跑的网关：

- 找不到 `magpie`：用官方安装程序装上（`curl -fsSL https://usemagpie.ai/install.sh | sh`）：Mac 上把 magpie.app 放进 `/Applications`
  （不可写时 `~/Applications`），命令链接到 `~/.local/bin/magpie`；Linux 上明确装终端版（`--tui`），只装命令。
- 找到了但低于建议版本 0.1.5226（或运行不了）：对那一份运行 `magpie update`，升到更新源当时的最新版。升不成时，如果原来那份能用，照旧用它，不算失败。
- 时限：安装器 8 分钟、`magpie update` 5 分钟，都在 Coda 给安装命令的 10 分钟之内。

平时（重启 Coda、开会话、改设置）不装也不升；Magpie 的图形界面自己会更新，没有界面的常驻服务不会，靠上面这几个时机升上去。

**以前的行为变了一处**：以前网关已经在应答、这台却找不到 `magpie` 程序时，插件不装（报错说找不到命令）；现在 Coda 把它当作缺失，用安装程序装上。

插件的设置动作（`scripts/setup.mjs`）紧接在上面之后运行，你改了插件的设置时也运行：

1. 网关已经在应答（开着 Magpie 的 App，或已有它的常驻服务）：先**让网关和盘上的程序对齐**，再看一次网关是否还在应答；还在应答，就按[设置](#设置)告诉 Magpie 读不读 Agent 的登录（这样新程序第一次动配置之前，网关已尽量换成新的；对齐没成也照常设置）：
   - 只在三条同时满足时重启一次网关（`magpie daemon restart`，PATH 同 `daemon install`）：网关由系统服务跑着（launchd 或 systemd 拉起的 `magpie serve`）；
     网关报的版本低于 0.1.5226（这样的旧网关不会自己切到新文件）；盘上那份 `magpie` 问出来的版本（带 `MAGPIE_NO_ACCOUNTS=1`）高于网关报的。
     重启后等网关重新应答、报出与重启前不同的版本。
   - 其余都不碰：0.1.5226 及以上的网关由 Magpie 自己在请求做完后切过去；**图形界面（magpie.app）占着网关**的不动；盘上版本问不出来（含 30 秒内没答、到时强行结束）、和网关一样（没升成）或比网关还旧的不重启。
   - 重启失败或等不到（重启 1 分钟，到时强行结束；等网关回来 90 秒，探测与间隔都在这 90 秒里），而网关仍在应答时，设置动作**不算失败**：标准错误写一行「重启网关：原因」，
     网关报的仍是重启前的版本时接着写「；网关仍在用旧版本运行，下次准备时会再试」。下次更新插件、改设置或点「重试」时再看一次，没对齐的会补上；手动跑过 `magpie update` 的机器也一样。
   - 重启之后网关不再应答（旧服务停了、新的没起来）：照下面第 2 步把它装成常驻服务再等它应答；还是不应答，设置动作失败，原因前面写「重启网关后网关不再应答（重启时的原因）」。
2. 网关没在应答：按设置告诉 Magpie 读不读 Agent 的登录，再运行 `magpie daemon install`，把网关装成你自己的常驻服务（Mac 是 launchd 的 `com.yetone.magpie.serve`，Linux 是 `systemctl --user` 的 `magpie`），
   登录时启动、出错后重启；然后等网关应答。这样刚拉起来的网关就是盘上的程序，不再重启。服务记住的 PATH 是 Coda 给 Coda 以外的程序的那份（`CODA_USER_PATH`，不含 Coda 自己的目录）：
   Magpie 会读 PATH 上每个目录找各家 CLI，由 launchd 启动的它去读 Coda 的目录时可能被 macOS 一直挂着，之后的请求就都卡住。

设置动作只认模型服务指向的 `127.0.0.1:3425`：后端的环境里设了指向别处的 `MAGPIE_ADDR`（magpie 和它装的服务都照它监听）时，设置动作直接报错，不安装。

provider 和账号在 Magpie 里加：Mac 打开 magpie.app，或在终端里 `magpie provider add …`、`magpie tui`。

## 设置

| 设置 | 默认 | 内容 |
| --- | --- | --- |
| `magpie.accountDiscovery`（读取 Agent 自己的登录） | 开 | 开着时 Magpie 读这台机器上 Codex（`~/.codex/auth.json` 与钥匙串）、Claude Code、Gemini、Copilot、Cursor 等自己的登录，把它们的订阅作为模型提供。关掉后一个都不读，只用在 Magpie 里以 API Key 添加的服务；它存下的登录副本留着，再打开就回来。Magpie 只有这一个总开关，不能只关某一家 |
| `magpie.modelNames`（指定请求型号的底层型号） | 空表 | 一行一个：行名是请求的模型 ID（如 `group/ds-flash`），值是底层型号名（如 `deepseek-v4.1-flash`）；写明的优先于自动推导，值与行名相同表示不归并，见[同型号映射](#同型号映射) |

`magpie.accountDiscovery` 就是 Magpie 的「Settings › Privacy › Subscription accounts」（`magpie accounts discovery on|off`）。设置动作每次运行都按这里写进 Magpie，
所以以这里为准：在 Magpie 里改了，下次安装、更新或改这个设置时会被改回来。运行中的网关立即照新的来，不用重启。

卸载插件不会卸掉 Magpie 和它的服务；要去掉就 `magpie daemon uninstall`，再删 App 与 `~/.local/bin/magpie`。
