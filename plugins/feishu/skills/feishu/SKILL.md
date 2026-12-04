---
name: feishu
description: 在 Coda 里用 feishu-cli 以飞书 / Lark 用户身份操作消息、文档、云盘、知识库、多维表格、日历、任务等：账号由 Coda 按目录路由并注入，怎样确认当前账号、哪些命令被拦截、怎样查命令手册。要读写飞书内容、或 feishu-cli 报账号与登录错误时读。
---

# 飞书（feishu-cli）

会话里直接运行 `feishu-cli`（`riba2534/feishu-cli`），它以飞书 / Lark **用户身份**访问；不用自己登录、配置 App 凭据或写 `config.yaml`。
登录凭据由空间里一台托管机保管并自动续期，每次运行时由 Coda 注入一份短期的用户令牌，不落盘、不经命令行。

## 先确认用的是哪个账号

```sh
feishu-cli auth status          # 账号别名、托管机、登录用户、站点、令牌可用到几点
feishu-cli auth status --json   # 同样的内容，JSON 输出（不含任何令牌或密钥）
```

- 账号由 Coda 设置 `feishu.account` 按当前目录路由：目录的 Tag 覆盖、本目录覆盖、机器默认依次生效（目录有多个 Tag 时靠右的优先）；设置里直接点选空间里的飞书账号；都没选且空间里只有一个已登录账号时，自动用它。
- 临时换账号：`CODA_FEISHU_ACCOUNT=<别名或记录地址> feishu-cli …`，优先于设置。
- `auth status` 的输出（`--json` 或 `-o json`）：
  - 解析到目标账号时，向标准输出写 JSON 状态对象：`account`、`host`（托管机）、`local`、`site`、`state`、`userName`（登录用户名）、`online`（现在能不能领到令牌）。`online: true` 时多一个 `expiresAt`（令牌到期的毫秒时间戳），退出码 0；`online: false`（如已退出登录、需重新登录）时没有 `expiresAt`，改为多一个 `error: { code, message }`，退出码 1（标准输出仍是这个 JSON）。
  - 路由本身失败时，标准输出为空，向标准错误写一行 `feishu-cli：…` 中文说明并以非零码退出：本机的飞书插件没有运行、托管机离线、有多台在线机器同时托管该账号、空间里有多个账号而 `feishu.account` 没写、别名不存在。
  - 不加 `--json` 时是同样内容的文字。
- 状态是「不可用」时，原因就在输出里：托管机离线、账号未登录或登录已失效、有多台机器同时托管、有多个账号而没指定。照提示处理，不要自己找别的凭据。

## 不能做的事

这些命令被安全拦截（回一行说明，不会运行）：

| 命令 | 原因 |
| --- | --- |
| `auth login`、`auth refresh`、`auth logout`、`auth token` | 登录与退出统一在 Coda「资源」页的飞书账号上完成；令牌不导出 |
| `profile …`、`config …`、`update` | 凭据与配置由 Coda 托管；feishu-cli 由插件固定版本安装 |
| `--profile`、`--config`、`--user-access-token`、`--bot-app-id`、`--bot-app-secret` | 不能指定别的凭据 |

遇到「需要登录」之类的错误，告诉用户去托管机的 Coda「资源」页登录或重新登录，不要重试绕过。

## 查命令手册

`feishu-cli` 自带 9 大领域的详细命令手册（消息、文档 / 云盘 / 知识库、多维表格 / 电子表格、日历 / 会议 / 任务 / 审批 / 考勤 / 邮件等），不用凭记忆写命令：

```sh
feishu-cli skills list                 # 有哪些手册
feishu-cli skills read <技能名>         # 读某一本，如 feishu-cli skills read feishu-cli-docs
feishu-cli <命令> --help               # 单个命令的参数
```

## 常用命令

```sh
feishu-cli doc get <文档ID或链接>         # 读文档
feishu-cli msg send …                      # 发消息（参数见 feishu-cli msg send --help）
feishu-cli api GET /open-apis/<路径>       # 直接调开放平台接口
```

`feishu-cli auth check` 不要用：它只读 feishu-cli 本地的 `token.json`，在 Coda 的隔离 HOME 下恒报未登录。托管登录是否可用看 `auth status`；业务权限够不够，直接跑业务命令或 API，看它返回的权限错误。

具体子命令与参数以 `skills read` 的手册和 `--help` 为准，不要凭印象拼参数。

- 默认以登录用户本人的身份（`--as user`）操作，权限就是这个用户在飞书里的权限，也受应用已开通的权限限制。
- 需要以应用机器人身份（`--as bot`）的命令，按手册里该命令的说明加上；机器人身份用的是账号的 App ID 与 App Secret，同样由 Coda 注入。
- 报权限不足（缺 scope）时，是应用在飞书开放平台没有开通相应权限或没有发布版本：告诉用户去开通并发布，在「资源」页重新登录后才带上新权限。
