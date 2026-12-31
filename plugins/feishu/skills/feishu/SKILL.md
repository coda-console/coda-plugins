---
name: feishu
description: 在 Coda 里用 feishu-cli 操作飞书 / Lark 的消息、文档、云盘、知识库、表格、日历、任务：确认账号、选用户或机器人身份、给机器人建的文档授权、分辨缺哪种权限、查命令手册。要读写飞书内容，或 feishu-cli 报账号、登录、权限错误时读。
---

# 飞书（feishu-cli）

会话里直接运行 `feishu-cli`（`riba2534/feishu-cli`），它以账号的默认身份（**用户**或**机器人**）访问；不用自己登录、配置 App 凭据或写 `config.yaml`。
登录凭据由空间里一台托管机保管并自动续期，每次运行时由 Coda 注入（用户身份是短期用户令牌，机器人身份只有应用凭据），不落盘、不经命令行。

## 先确认用的是哪个账号

```sh
feishu-cli auth status          # 账号别名、托管机、身份、登录用户、站点、令牌可用到几点
feishu-cli auth status --json   # 同样的内容，JSON 输出（不含任何令牌或密钥）
```

- 账号由 Coda 设置 `feishu.account` 按当前目录路由：本目录的覆盖、挂着它的上层环境、机器默认依次生效；设置里直接点选空间里的飞书账号；都没选且空间里只有一个可用账号时，自动用它。
- 临时换账号：`CODA_FEISHU_ACCOUNT=<别名或记录地址> feishu-cli …`，优先于设置。
- `auth status` 的输出（`--json` 或 `-o json`）：
  - 解析到目标账号时，向标准输出写 JSON 状态对象：`account`、`address`（账号记录的地址，可写进 `CODA_FEISHU_ACCOUNT`）、`host`（托管机）、`local`、`site`、`state`（用户的登录状态）、`identity`（`user` 或 `bot`）、`userName`（登录用户名，机器人身份为空）、`online`（现在能不能领到凭据）。`online: true` 时退出码 0：用户身份多一个 `expiresAt`（令牌到期的毫秒时间戳），机器人身份多一个 `ownerEmail`（文档所有者邮箱，没填为空）；`online: false`（如已退出登录、需重新登录）时没有 `expiresAt`，改为多一个 `error: { code, message }`，退出码 1（标准输出仍是这个 JSON）。
  - 路由本身失败时，标准输出为空，向标准错误写一行 `feishu-cli：…` 中文说明并以非零码退出：本机的飞书插件没有运行、托管机离线、有多台在线机器同时托管该账号、空间里有多个账号而 `feishu.account` 没写、别名不存在。
  - 不加 `--json` 时是同样内容的文字。
- 状态是「不可用」时，原因就在输出里：托管机离线、账号未登录或登录已失效、有多台机器同时托管、有多个账号而没指定。照提示处理，不要自己找别的凭据。

## 用户身份还是机器人身份

先看 `auth status` 的 `identity`：它是这个账号的默认身份，不加说明的命令都用它。单次切换：

```sh
CODA_FEISHU_IDENTITY=bot feishu-cli doc import a.md --title 标题  # 任何命令都可以这样写
feishu-cli drive import --file a.md --type docx --as bot         # 有 --as 的命令也可以直接写
```

- 优先级：命令的 `--as user|bot`，其次 `CODA_FEISHU_IDENTITY`，最后是账号的默认身份。
- 机器人身份不需要用户登录，账号是「未登录」也能用。明确要用户身份而没有登录会报错，不会改用机器人。
- 只能用另一种身份的命令会直接报错，照提示换身份。
- 账号默认是用户身份、又没有指定时，有 `--as` 的命令照手册里各自的默认来（如 `perm` 默认是机器人）；要确定用哪种身份就写明。没有 `--as` 的命令这时用用户身份，手册里的「写命令默认 Bot」不成立。
- 手册里 `--user-access-token "$(feishu-cli auth token --as user)"` 的写法在这里被拦截，要用户身份就写 `CODA_FEISHU_IDENTITY=user`。
- 换身份会换掉署名和文档归属。用户没有要求、账号默认身份也不是它时，先说明再换；发消息、改别人能看到的内容尤其如此。

### 机器人建完文档要授权

机器人新建的文档归应用所有，用户默认可能打不开，`permission_grant` 会是 `skipped`。查账号、建文档、授权必须是同一个账号，所以先固定它：

1. 建之前查一次账号（要临时换账号的，这一条也带上 `CODA_FEISHU_ACCOUNT`），记下 `address` 和 `ownerEmail`：

   ```sh
   CODA_FEISHU_IDENTITY=bot feishu-cli auth status --json
   ```

2. 用这个地址建文档：

   ```sh
   CODA_FEISHU_ACCOUNT=<address> CODA_FEISHU_IDENTITY=bot feishu-cli doc import a.md --title 标题
   ```

3. 用同一个地址授予完全访问权限。用户指定了接收人就用他说的，否则用 `ownerEmail`：

   ```sh
   CODA_FEISHU_ACCOUNT=<address> feishu-cli perm add <文档ID> --doc-type docx --member-type email --member-id <邮箱> --perm full_access --as bot
   ```

4. 授权命令成功了才能说用户可以打开；失败就把报错和文档链接一起告诉用户。
5. 没有接收人、`ownerEmail` 也为空，就在回复里给出链接，说明文档还没有授权给任何人，可以在飞书插件设置的「文档所有者邮箱」里填写。不要猜邮箱。

不转移所有权，除非用户明确要求。

### 缺权限先分清是谁缺

用户身份权限和应用（机器人）身份权限在开放平台上分开开通。先确认刚才那条命令用的是哪种身份：

| 现象 | 缺的是 | 怎么办 |
| --- | --- | --- |
| `99991679`，或提示 `under the user identity` | 用户令牌没有这项权限 | 用户说过只有机器人有权限，或应用只开了机器人权限：改用机器人身份。否则请用户在开放平台开通这项**用户身份权限**、发布版本，检查插件设置的 `scopes`，再到「设置 › 环境 › 飞书」重新登录 |
| `99991672` | 应用没有开通这项权限 | 请用户在开放平台开通报错里列的权限并发布版本。机器人身份发布后就生效，用户身份还要重新登录 |
| 机器人身份报 `forbidden`、`1770032`、`91403`、`1063002` 等 | 机器人不是这份文档的协作者，或不在群里 | 请用户把应用加为协作者或拉进群，或改用用户身份 |

不要只因为报缺权限就让用户重新登录。

## 不能做的事

这些命令被安全拦截（回一行说明，不会运行）：

| 命令 | 原因 |
| --- | --- |
| `auth login`、`auth refresh`、`auth logout`、`auth token` | 登录与退出统一在托管机的「设置 › 环境 › 飞书」中完成；令牌不导出 |
| `profile …`、`config …`、`update` | 凭据与配置由 Coda 托管；feishu-cli 由插件固定版本安装 |
| `--profile`、`--config`、`--user-access-token`、`--bot-app-id`、`--bot-app-secret` | 不能指定别的凭据 |

遇到「需要登录」之类的错误：这件事用机器人身份也能做、用户也同意，就按上面换身份；否则告诉用户到托管机的「设置 › 环境 › 飞书」登录或重新登录，不要重试绕过。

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

身份与权限不足的处理见上面「用户身份还是机器人身份」。
