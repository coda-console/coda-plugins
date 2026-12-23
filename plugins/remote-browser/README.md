# 远程浏览器

在没有桌面的 Linux 机器上开一个 Chrome，人在 Coda 的 Mac 与 iPhone 客户端里看网页、点按、滑动、打字。它给人用，不给 Agent 用：没有 MCP 工具、能力与 Skill。

装在要开浏览器的那台 Linux 上，在资源页「远程浏览器」点「连接」。别的系统装了也不出资源行。

## 怎么用

- **一台机器一个浏览器，同一时间一个连接。** 新连接直接接管旧的，旧的那边会看到是谁接管的。
- **断开后保留 10 分钟**（可改）。期间回来网页还在原处；到点正常关闭，下次连接重新打开关闭前的各标签页。Chrome 自己退出时不自动重启，再连接会重新打开。
- **地址栏**只打开 `http` 与 `https`。没写协议的补 `https`；明显不是网址的用谷歌搜索；`file:`、`chrome:`、`javascript:` 等一律拒绝，网页自己也跳不过去。
- **下拉框、弹窗**由客户端显示。下载一律取消，文件选择会被拦下，都有提示。
- **登录状态**留在这台机器的资料目录里（只有本人可读）。「清除数据」关闭浏览器并删掉整个目录。
- **只给机主自己与同空间的设备**，访客与好友一律拒绝。

## 要装什么

Chrome 或 Chromium，而且要能带沙箱启动。依次试：设置里填的路径（填了只用它）、`google-chrome-stable`、`google-chrome`、`chromium`、`chromium-browser`、`/snap/bin/chromium`、`/opt/google/chrome/chrome`。每个都真的开一次，能应答的才用，结果按路径与文件的修改时间记住。

**绝不加 `--no-sandbox`。** 自己解压的 Chrome 在新版 Ubuntu 上多半没有可用的沙箱，请装发行版的包或 snap 版。

不改 UA，不隐藏自动化标记，不加任何规避检测的东西，所以有的网站会认出这是无界面的 Chrome 而拒绝登录。

## 设置

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| 断开后多久关闭（分钟） | 10 | 0 是断开就关，至多 1440 |
| 内存上限（MB） | 0（自动） | 自动是物理内存的 45%，不低于 600、不高于 4096；靠 systemd 用户实例生效，用不了时照常启动，日志写明没有上限 |
| 浏览器程序 | 空 | Chrome 或 Chromium 的绝对路径 |

## 限制

- 没有声音、上传、下载、右键菜单；日期、颜色这类网页控件弹出的选择面板看不见，日期可以直接打字。
- 画面最多两倍像素。倍数在浏览器启动时按第一台连上的设备定（1 或 2），一直用到它关闭：中途改会让跨域 iframe 排错大小、点不准。
- 打开着的新标签页只有当前那页有画面。

## 报错

| 看到的 | 怎么办 |
| --- | --- |
| 这台机器没有装 Chrome 或 Chromium | 装一个，或在设置里填路径 |
| …的沙箱不可用，不能安全地打开网页 | 换发行版的包或 snap 版 |
| …启动不了 | 看后端日志里「远程浏览器」开头的行 |
| 设置里填的浏览器不存在 | 改路径，或清空让它自己找 |
| 浏览器意外退出了 | 多半是内存到了上限，重新连接；常发生就调高上限 |

## 接口

页面经流式服务 `page`（`coda-view://service/page/…`）使用。请求体都是 JSON，至多 512 KiB。失败回 `{ "error": { "code", "message" } }`。

### `POST /connect`

`{ viewport: { width, height, dpr, mobile }, quality? }` → `{ session, tabs, active, url, title }`。`width`、`height` 是 100–4096 的整数（CSS 像素）；`quality` 是 `auto`（默认）、`smooth`、`sharp`。浏览器没开就先开，要等一两秒。15 秒内没有读 `/view` 当作断开。`session` 只认发起连接的那台设备，断开就作废，重连再调 `/connect`。

### `GET /view?session=`

长响应，一条接一条 `[u8 类型][u32be 长度][正文]`：

- `0` 心跳：空，每 10 秒一条。
- `1` 事件：JSON，见下。
- `2` 画面：`[u32be 帧号][u8 是否清晰图][JPEG]`。帧号从 1 递增。图的像素大小与视口不同，按 `viewport` 事件的宽高铺满画布，坐标也按它换算。

连上时先把前 6 种现状各发一条，以后变了才发，每条都是完整的现状：

| `type` | 字段 |
| --- | --- |
| `viewport` | `width, height, dpr, mobile, desktop`：网页实际排版的视口；输入坐标与下拉框位置都按它的 CSS 像素 |
| `tabs` | `tabs: [{ id, url, title, loading }], active`；空白页的 `url`、`title` 是空串 |
| `page` | 当前标签页 `id, url, title, loading, back, forward` |
| `focus` | `editable, input, mode`：焦点在不在可输入处；`input` 是输入框的 `type`、`textarea` 或 `richtext`，`mode` 是网页写的 `inputmode`，没有为 `null` |
| `dialog` | `dialog: null` 或 `{ kind, message, default, url }`，`kind` 是 `alert`、`confirm`、`prompt`、`beforeunload` |
| `select` | `select: null` 或 `{ id, multiple, options: [{ index, label, group, disabled, selected }], rect }`；`rect` 是 `{ x, y, width, height }`，算不出时为 `null` |
| `file` | `multiple, message`：文件选择被拦下 |
| `download` | `url, name, message`：下载被取消 |
| `error` | `code, message`：`navigation_failed`、`blocked_scheme`、`page_crashed` |
| `taken` | `by`：被谁接管，之后流结束 |
| `exit` | `reason`（`closed`、`crashed`）、`message`：浏览器没了，之后流结束 |

### `POST /input?session=`

`{ seq, ack?, events: [...] }` → 204。`seq` 从 1 起每批加 1，一批答了再发下一批；`ack` 是已经显示的最后帧号，没有输入时也要发空的 `events` 来确认，不确认就不再给新画面。一批里有一个不对，整批不做。

| `type` | 字段 |
| --- | --- |
| `touch` | `phase`（`start`、`move`、`end`、`cancel`）、`points: [{ id, x, y }]`：这一刻还在屏幕上的全部手指，抬起的不在其中 |
| `mouse` | `phase`（`move`、`down`、`up`）、`x, y, button`（`none`、`left`、`middle`、`right`）、`buttons, clicks` |
| `wheel` | `x, y, dx, dy` |
| `key` | `phase`（`down`、`up`）、`key`，可选 `code, keyCode, repeat`；只给键名也行，如 `Backspace` |
| `text` | `text`：插入一段文字（输入法、粘贴） |

都可带 `modifiers`：Alt 1、Ctrl 2、Meta 4、Shift 8 相加。远端是 Linux，全选、复制用 Ctrl。

### `POST /act?session=`

`{ action, … }` → 200 `{}`（`goto` 回 `{ url }`）：

`goto { url }`、`back`、`forward`、`reload`、`stop`、`new-tab { url? }`、`switch-tab { tab }`、`close-tab { tab }`、`dialog { accept, text? }`、`select { id, indexes }`（`null` 是不选；选的项已被网页移除或禁用回 `select_gone`）、`viewport { viewport }`、`desktop { on }`、`quality { mode }`、`close`、`clear`。

### 错误码

| 状态 | `code` |
| --- | --- |
| 400 | `invalid_input`、`unknown_event`、`unknown_action`、`blocked_scheme` |
| 403 | `forbidden`：不是机主的设备，或不是发起这次连接的那台 |
| 404 | `not_found`、`tab_gone` |
| 409 | `seq_stale`（已经收过）、`seq_gap`（前面缺一批），都带 `expected`；`view_open`、`dialog_gone`、`select_gone`、`page_opening` |
| 410 | `session_gone`：断开、被接管或浏览器关了 |
| 413 | `too_large` |
| 502 | `browser_error` |
| 503 | `browser_unavailable`、`unsupported` |
