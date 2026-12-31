# 飞书

让 Coda 里的 Agent 和会话以**飞书 / Lark 用户身份**或**自建应用的机器人身份**使用 [`feishu-cli`](https://github.com/riba2534/feishu-cli)（`riba2534/feishu-cli`）：
空间里一台常驻机器托管登录凭据并自动续期，别的机器随用随领一份短期令牌，不用每台机器各登录一遍。

## 架构与安全边界

```mermaid
flowchart LR
  CLI["会话里的 feishu-cli<br/>scripts/cli.mjs"] -->|"0600 Unix socket"| M["本机插件模块<br/>lib/remote.mjs"]
  M -->|"feishu/account@1 流 lease"| H["托管机插件模块<br/>lib/hub.mjs"]
  H -->|"refresh_token（串行刷新）"| F["飞书 / Lark 开放平台"]
  H --- S[("托管机状态目录<br/>tokens/ 0600")]
```

- **单宿主托管**：只有打开 `feishu.host` 的那台机器保存每个账号的 `refresh_token`，并**串行**续期。飞书的 `refresh_token` 一次性使用、续期即轮换，多台机器并发续期会触发 `20073` / `20064` 使登录作废；所以续期只在一处、同一账号同一时刻只发一次。
- **跨机下发**：别的机器经 `feishu/account@1` 记录的流 `lease`（`streams.lease`，不走调用内核）向托管机领取短期用户令牌（`user_access_token`，剩余不足 5 分钟时托管机先续期）与 App ID / App Secret / 站点，只在内存里使用（剩余 2 分钟以上复用），**不落盘**到工作机。机器人身份领到的只有 App ID / App Secret / 站点，没有用户令牌，也不缓存。记录里只有别名、App ID、站点、状态、登录用户名、登录实例标识与 App Secret 版本指纹（摘要，托管机轮换 App Secret 后工作机据此立即重领），没有令牌或密钥；流只回答别的机器上的飞书插件。
- **包装器隔离**：`feishu-cli` 命令在每次运行专用的临时目录（`TMPDIR` 下，运行结束即删，不写插件状态目录）里，以一个只含空 `.feishu-cli/config.yaml` 的独立 `HOME` 运行原生程序（它只读这个空配置，不读调用者目录里的），清掉调用者环境里的 `FEISHU_*` 凭据，只注入本次领到的凭据（用户身份是令牌与应用凭据，机器人身份只有应用凭据）；工作目录、标准流和退出状态原样传递。会保存、修改或显示凭据的命令被拦截（见下）。
- 失败的话只说固定的话，不转述飞书返回的内容，也不带令牌或密钥。

## 飞书 / Lark 自建应用前置要求

下面第 1 条和第 2 条的用户权限只有用户身份需要；只用机器人身份的，看第 3、4 条。

在[飞书开放平台](https://open.feishu.cn)（国际版 [Lark Developer](https://open.larksuite.com)）创建**企业自建应用**，并：

1. 开启「**刷新 user_access_token**」（否则不会发 `refresh_token`，登录到期后无法续期）；
2. 开通要用的业务权限（用户身份权限，即 scopes），并**发布应用版本**。插件设置里 `scopes` 留空时登录会申请下面这组内置推荐权限（取自 feishu-cli v1.44.0 的推荐用户权限），须全部开通：
   `contact:user.base:readonly`、`docx:document`、`drive:drive.metadata:readonly`、`drive:file:download`、`drive:file:upload`、`wiki:wiki`、`sheets:spreadsheet`、`bitable:app`、`im:message`、`im:message:readonly`、`im:chat:readonly`、`calendar:calendar`、`task:task`（另加总会申请的 `auth:user.id:read` 与 `offline_access`）；
   只开通了其中一部分，就在 `scopes` 里按已开通的填写；
3. 要用机器人身份的，为应用开启机器人能力，在「应用身份权限」里开通要用的业务权限（和用户身份权限分开开通，`scopes` 不管它），并发布应用版本；
4. 在「凭证与基础信息」取得 App ID 与 App Secret。

之后新增用户身份权限须重新发布版本，并在 Coda 里重新登录才会带上；新增应用身份权限发布后就生效，不用登录。

## 配置：多账号与按环境路由

1. **只在一台常驻机器**的插件设置里打开「托管飞书登录」（`feishu.host`）。在「飞书账号」（`feishu.accounts`）表格里每个账号一行：行名是账号别名，填 App ID、App Secret（密文，不会回显）、站点（飞书国内版 / Lark 国际版）和可选的权限 `scopes`（空格或逗号分隔；留空申请上面的内置推荐权限，填了就只申请所填的，只填 `auth:user.id:read` 即最小登录；总会补上 `auth:user.id:read` 与 `offline_access`），以及[默认身份和文档所有者邮箱](#身份用户或机器人)。
2. 用用户身份的账号，在 Mac 或 iPhone 打开「设置 › 环境」，选托管机，展开「飞书」，点「登录与账号管理」并选择对应账号，一键走 Device Flow 登录（扫码或打开链接授权）；可重新登录，也可「退出登录」清除托管机上的凭据。登录与退出只在托管机上做。
3. 在各台机器的插件设置页，或某个目录、某个环境的环境页，在 `feishu.account`（默认账号）里直接点选空间里的飞书账号（按记录地址 `coda://feishu-1account-21/<UUID>` 精确路由，也收 `coda://coda-console.feishu/account/<UUID>`，都须对得上空间里的账号记录，别的机器上有同名别名也不冲突）；旧配置里残留的别名仍可用。目录继承挂着它的上层环境，自己设了的以自己为准，所以把两组目录分别挂到 `公司A`、`个人` 两个环境下面，就能路由到不同的飞书账号。没填、且空间里只有一个可用账号（用户已登录，或默认用机器人身份）时，自动用它；有多个而没指定会报错并提示。目录或环境把 `feishu.account` 显式覆盖成空，也按这条规则在空间里选，不会退回机器自己的默认账号。

同一别名同时被两台在线机器托管，按别名路由会报冲突（按记录地址点选不受影响）：只在其中一台打开 `feishu.host`。

## 身份：用户或机器人

原生 `feishu-cli` 只要拿到用户令牌，建文档、导入文档这类没有 `--as` 的写命令就以用户身份执行。所以由插件决定给不给它用户令牌。

| 身份 | 需要什么 | 注入什么 | 权限看哪里 |
| --- | --- | --- | --- |
| 用户（默认） | 在「设置 › 环境 › 飞书」登录 | 用户令牌、App ID、App Secret | 用户身份权限（`scopes`），加上这个人自己在飞书里的权限 |
| 机器人 | 只要填好 App ID 与 App Secret，不用登录 | App ID、App Secret | 应用身份权限，加上机器人能看到的文档和群 |

一次命令用哪种身份，依次看：

1. 命令自己的 `--as user` 或 `--as bot`；
2. 环境变量 `CODA_FEISHU_IDENTITY=user` 或 `bot`，给没有 `--as` 的命令用，写别的值报错；
3. 账号的「默认身份」（`feishu.accounts` 里的 `identity`）。

`--as auto` 不指定身份，接着看后两条，但会原样交给原生命令：拿到用户令牌就用用户，没有就用机器人。它和不写 `--as` 不一样：账号默认用用户身份、又没有设 `CODA_FEISHU_IDENTITY` 时，不写的命令用原生各自的默认（`perm list` 是机器人），写了 `--as auto` 就是用户。

明确要用户身份而没有登录时报错，不会改用机器人。没有登录的用户身份账号，也可以用前两种办法临时以机器人身份运行。没写 `feishu.account` 时先在能用的账号里自动选（指定用户身份就只看已登录的）；一个能用的都没有，而指定的是机器人身份，就用空间里唯一填好应用凭据的账号。

有 `--as` 的原生命令各有自己的默认身份，给不给令牌管不住它们：`perm` 不写 `--as` 时有令牌也用机器人，`vc search`、`minutes get` 等不写就要用户。所以指定了身份（`CODA_FEISHU_IDENTITY`），或账号默认用机器人身份时，插件替没写 `--as` 的命令补上它；没有 `--as`、又只能用另一种身份的命令（如 `approval`、`mail send` 只能用用户，`chat create`、`msg edit` 只能用机器人）直接报错，不运行。账号默认用用户身份、又没有指定时，命令照原生的默认来，和以前一样。

每个命令有没有 `--as`、只能用哪种身份、哪些参数不带值，记在 `lib/commands.json`，由本仓的 `scripts/feishu-commands.mjs` 从固定版的源码生成；升级原生版本时要重新生成。

机器人建的文档归应用所有，托管环境里没有原生命令能认出的登录用户，所以它不会自动给你授权。在「文档所有者邮箱」（`ownerEmail`）里填你的飞书邮箱，`feishu-cli auth status` 用机器人身份时会给出它，Agent 建完文档后按它授予完全访问权限；没填时 Agent 会说明文档还没有授权给任何人。

资源页的每个账号写明默认身份。记录 `feishu/account@1` 里，默认用机器人身份的账号（配置完整时）`state` 一律写 `signed_out`，不管有没有用户登录；它带标签 `identity: bot`，用户真正的登录状态写在标签 `user`。旧版插件的机器不看标签，只在 `ready` 的账号里自动选，所以不会选中它们用不了的机器人账号；给记录加字段则会让它们丢掉整条记录。

**机器之间版本不同时**：

- 工作机是旧版：用户身份的账号照常可用，自动选账号也不受机器人账号影响。点名用默认机器人身份的账号时用不了：旧版可能误报「还没有登录」并指向旧的资源页入口，需要先更新工作机上的插件。账号刚改成机器人身份、旧版还没读到新记录时，由托管机回一句「请更新这台机器的飞书插件」。
- 托管机是旧版：选定的账号有用户登录时，机器人身份可用（只取应用凭据）；没有登录时提示更新托管机。自动选账号的规则不变，要用没有登录的那个账号就点名它。

## 命令与依赖

- 原生 `feishu-cli` 固定为 `riba2534/feishu-cli` **v1.44.0**，支持 macOS / Linux 的 arm64 / amd64；安装时按发布页的 SHA-256 校验归档，装在插件状态目录里。
- 会话里的命令是 `feishu-cli`，参数与原生程序一致。`feishu-cli auth status`（加 `--json` 或 `-o json` 得 JSON）显示当前目录路由到的账号、托管机、身份、登录用户与状态，不含任何令牌或密钥。输出约定：
  - 解析到目标账号时，向 `stdout` 写状态：JSON 是 `{ account, address, host, local, site, state, identity, userName, online, … }`，文字模式是同样的内容（不含 `address`）。`address` 是账号记录的地址，几条命令要用同一个账号时把它写进 `CODA_FEISHU_ACCOUNT`；`identity` 是 `user` 或 `bot`；这里的 `state` 是用户真正的登录状态，机器人身份能不能用只看 `online`。`online: true`（能领到凭据）时退出码 0：用户身份多一个 `expiresAt`（令牌到期的毫秒时间戳），机器人身份多一个 `ownerEmail`（没填为空文本）；`online: false`（如已退出登录、需重新登录）时没有 `expiresAt`，改为多一个 `error: { code, message }`，退出码 1，`stdout` 仍有这个 JSON。
  - 路由失败（本机飞书插件没有运行、托管机离线、多台在线机器冲突、有多个账号而没配 `feishu.account`、别名不存在）时，`stdout` 为空，向 `stderr` 写一行 `feishu-cli：…` 中文说明，退出码非零。
  - `feishu-cli auth check` 不能用：它只读 feishu-cli 本地的 `token.json`，在隔离 HOME 下恒报未登录；用 `auth status` 查托管登录，权限够不够看业务命令的返回。
- 临时换账号：`CODA_FEISHU_ACCOUNT=<别名或记录地址> feishu-cli …`，优先于设置；临时换身份见[身份：用户或机器人](#身份用户或机器人)。
- 被拦截的命令：`auth login` / `refresh` / `logout` / `token`、`profile`、`config`、`update`，以及 `--profile`、`--config`、`--user-access-token`、`--bot-app-id`、`--bot-app-secret`。`--help`、`--version`、`skills`、`schema`、`completion` 不领令牌直接运行。
- 内置的 Agent Skill `feishu`（`skills/feishu`）告诉 Agent 这些用法，并指向 `feishu-cli skills list` / `skills read <技能名>` 里的命令手册。

## 开发

- 单测与端到端测试在 `test/plugins/feishu/`；`central-hosting-e2e.test.mjs` 用两台内存里的机器（托管机、消费机）经真实 `0600` Unix socket、真实 `scripts/cli.mjs` 子进程与本地模拟的飞书 OAuth 服务走完整条链路，不碰网络。
- 不依赖任何 npm 包；改了 `plugins/feishu/` 下的文件要升 `package.json` 的 `version`。
