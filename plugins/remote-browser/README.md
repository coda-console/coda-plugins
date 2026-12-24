# 远程浏览器

在没有桌面的 Linux 机器上开一个 Chrome，人在 Coda 的 Mac 与 iPhone 客户端里看网页、点按、滑动、打字。它给人用，不给 Agent 用：没有 MCP 工具、能力与 Skill。

装在要开浏览器的那台 Linux 上，在资源页「远程浏览器」点「连接」。别的系统装了也不出资源行。

## 怎么用

- **一台机器一个浏览器，同一时间一个连接。** 在别处打开就直接接管旧的，旧的那边会看到是谁接管的；自动重连不接管。
- **断开后保留 10 分钟**（可改）。期间回来网页还在原处；到点正常关闭，下次连接重新打开关闭前的各标签页。Chrome 自己退出时不自动重启，再连接会重新打开。
- **地址栏**只打开 `http` 与 `https`。没写协议的补 `https`；明显不是网址的用谷歌搜索；`file:`、`chrome:`、`javascript:` 等一律拒绝，网页自己也跳不过去。
- **下拉框、弹窗**由客户端显示。下载一律取消，文件选择会被拦下，都有提示。
- **登录状态**留在这台机器的资料目录里（只有本人可读）。「清除数据」关闭浏览器并删掉整个目录。
- **只给机主自己与同空间的设备**，访客与好友一律拒绝。
- **插件停下或启动没成**时，停掉定时器与设置监听，开着的浏览器正常关闭。需要 API Level 102 的 Coda。

## 界面

页面是 `view/browser.html`，由 `view/page.html` 与 `view/src/` 拼成，改完跑 `node view/build.mjs`；测试用 `--check` 核对产物没有过期。

**iPhone**：直接点、滑、双指缩放。底部两行：地址栏（点开改网址），后退、前进、键盘、标签页、更多。只有点到网页里能打字的地方，键盘才弹出（已经在输入的再点一下也行），网页自己把光标放进输入框不弹；网页的焦点离开输入框就收起。点别的地方时键盘不会先收，点按照样生效。中文选定后才发出去。键盘上方一排是 esc、tab、⌃、⌥、⇧ 与方向键，修饰键点一下管下一个键。键盘只是盖住画面，网页不跟着变矮；正在输入的框被盖住时，画面上移把它露出来，也可以自己拖。接着外接键盘时没有上面那一排，底部两行照旧。

**Mac**：开在独立窗口。后退、前进、重新载入、标签页、更多在窗口工具栏，地址栏在页顶。鼠标、滚轮、触控板、键盘直接操作网页。

| 按键 | 做什么 |
| --- | --- |
| ⌘C、⌘X、⌘V | 复制、剪切所选文字到这台 Mac（没取到字或没写进剪贴板就不剪），把这台 Mac 剪贴板里的字粘贴进网页 |
| ⌘[、⌘] | 后退、前进 |
| ⌘L、⌘R、⌘T、⌘W | 改网址、重新载入、新标签页、关标签页（关掉最后一个会留下一个空白页） |
| ⌘A、⌘Z、⌘B、⌘I、⌘U、⌘K，⌘ 或 ⌥ 加方向键 | 换成 Linux 上的同一件事发给网页 |

- 右键是自己的菜单：返回、重新载入、复制所选文字、粘贴，右键本身不发给网页。
- ⌘Q、⌘H、⌘M、⌘, 等由 Coda 或系统先收走，到不了网页。
- 密码框里的字复制不出来，与普通浏览器一样。只有文字能复制粘贴，图片与文件不行。

**滑动不做本地预移动**：画面里不带滚动位置，网页固定的页头和内部滚动区会来回跳，所以滑动完全按远端的画面走，手感取决于网络延迟；画面左下角显示当前延迟。

断网会自动重连（间隔从 0.5 秒加到 15 秒），25 秒没收到任何数据也当作断开。离开页面立即断开，回来自动重连。断开期间别的设备接管了，自动重连就停下，显示被谁接管，不会抢回来；要用就点「重新连接」。

## 要装什么

Chrome 或 Chromium，而且要能带沙箱启动。依次试：设置里填的路径（填了只用它）、`google-chrome-stable`、`google-chrome`、`chromium`、`chromium-browser`、`/snap/bin/chromium`、`/opt/google/chrome/chrome`。每个都真的开一次，能应答的才用，结果按路径与文件的修改时间记住。

**绝不加 `--no-sandbox`。** 自己解压的 Chrome 在新版 Ubuntu 上多半没有可用的沙箱，请装发行版的包或 snap 版。

## 网页看到的是什么

一个普通的 Linux 版 Chrome：这里是人在看、人在操作，身份就和人平时用的一样。

- **启动方式**：走 Chrome 普通有窗口的路径，只是不接显示器（`--ozone-platform=headless`），不需要 `DISPLAY`、Xvfb 或桌面环境。UA 与 Client Hints 由 Chrome 自己生成，不改写；`navigator.webdriver` 是 `false`。
- **屏幕**是 1920×1080，浏览器窗口铺满它；Mac 上把窗口拉得比这还大时，网页读到的屏幕跟着变大。iPhone 上屏幕就是手机视口，「电脑版」同 Mac。
- **时区**跟着连接的设备，浏览器启动时定下，一直用到它关闭：开着时换一台别的时区的设备来连，不为它重启。设备没带或带的不认识，就用这台机器自己的。
- **WebGL** 用这台机器真的显卡（经 Vulkan），`/dev/dri/` 下有渲染节点（`renderD*`）才启用。没有节点（多数 VPS），或有节点但没有可用的驱动时，网页没有 WebGL，其余照常；不用软件冒充。
- 不往网页的主环境注入脚本，不随机化画布与字体，不自动过人机验证，不换网络出口。网站仍可能要求验证。

看不见的原生提示都关着：保存密码、保存地址与银行卡、翻译、恢复上次的页面。这几项写在资料目录的 Chrome 设置里，每次启动时写一遍。登录状态用 Chrome 自带的方式加密（`--password-store=basic`），不依赖桌面钥匙串。

在 macOS 上（只有测试会这样开）仍是无头启动，不在桌面上弹窗口。

## 设置

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| 断开后多久关闭（分钟） | 10 | 0 是断开就关，至多 1440 |
| 内存上限（MB） | 0（自动） | 自动是物理内存的 45%，不低于 600、不高于 4096；靠 systemd 用户实例生效，用不了时照常启动，日志写明没有上限 |
| 浏览器程序 | 空 | Chrome 或 Chromium 的绝对路径 |

## 限制

- 没有声音（那台机器上也不放出来）、上传、下载、打印：网页调用打印时什么都不发生，接着往下走。
- 通知、定位一律拒绝；要 HTTP 登录框（401）的网页打不开。
- 网页自己的右键菜单用不了；日期、颜色这类网页控件弹出的选择面板看不见，日期可以直接打字。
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

`{ viewport: { width, height, dpr, mobile }, quality?, page?, auto?, zone? }` → `{ session, tabs, active, url, title }`（能打开网页了才回答）。`width`、`height` 是 100–4096 的整数（CSS 像素）；`quality` 是 `auto`（默认）、`smooth`、`sharp`；`zone` 是这台设备的时区（IANA 名，如 `Asia/Shanghai`），只在这次要开浏览器时用，没带或不认识就用机器自己的，不报错。浏览器没开就先开，要等一两秒。15 秒内没有读 `/view` 当作断开。`session` 只认发起连接的那台设备，断开就作废，重连再调 `/connect`。

有别的连接在用时直接接管。自动重连的带 `auto: true`：那时不接管，回 409 `taken` 与 `by`（谁在用），对方不受影响；没人在用照常连上。`page` 是这个页面自己取的一串字，受控端还没发觉断线时，靠它认出占着的是这个页面自己上一次的连接。

### `GET /view?session=`

长响应，一条接一条 `[u8 类型][u32be 长度][正文]`：

- `0` 心跳：空，每 10 秒一条。
- `1` 事件：JSON，见下。
- `2` 画面：`[u32be 帧号][u8 是否清晰图][JPEG]`。帧号从 1 递增。图的像素大小与视口不同，按 `viewport` 事件的宽高铺满画布，坐标也按它换算。

连上时先把前 6 种现状各发一条，以后变了才发，每条都是完整的现状；后面的是发生一次说一次：

| `type` | 字段 |
| --- | --- |
| `viewport` | `width, height, dpr, mobile, desktop`：网页实际排版的视口，改一次说一次，没变也说，之后的画面都是它的；输入坐标与下拉框位置都按它的 CSS 像素 |
| `tabs` | `tabs: [{ id, url, title, loading }], active`；空白页的 `url`、`title` 是空串 |
| `page` | 当前标签页 `id, url, title, loading, back, forward` |
| `focus` | `editable, input, mode`：焦点在不在可输入处；`input` 是输入框的 `type`、`textarea` 或 `richtext`，`mode` 是网页写的 `inputmode`，没有为 `null` |
| `dialog` | `dialog: null` 或 `{ kind, message, default, url }`，`kind` 是 `alert`、`confirm`、`prompt`、`beforeunload` |
| `select` | `select: null` 或 `{ id, multiple, options: [{ index, label, group, disabled, selected }], rect }`；`rect` 是 `{ x, y, width, height }`，算不出时为 `null` |
| `tap` | 无：刚才点到了能打字的地方，在它引起的 `focus` 之后；网页自己聚焦不说，网页取消了触摸又没让那里得到焦点的也不说 |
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

坐标都是视口里看到的位置，网页自己的缩放由受控端换算。都可带 `modifiers`：Alt 1、Ctrl 2、Meta 4、Shift 8 相加。远端是 Linux，全选、复制用 Ctrl。

### `POST /act?session=`

`{ action, … }` → 200 `{}`（`goto` 回 `{ url }`，`new-tab` 回 `{ tab }`，`selection` 回 `{ text }`，`reveal` 回 `{ box }`）：

`goto { url, tab? }`（不写 `tab` 就是当前标签页）、`back`、`forward`、`reload`、`stop`、`new-tab { url? }`（能打开网页了才回答）、`switch-tab { tab }`、`close-tab { tab }`、`dialog { accept, text? }`、`select { id, indexes }`（`null` 是不选；选的项已被网页移除或禁用回 `select_gone`）、`selection`（选中的文字，没有选中或在密码框里是空串）、`viewport { viewport }`、`reveal`（把正在输入的地方滚进视口，`box` 是它在视口里的 `{ top, bottom }`；没在输入或算不出时为 `null`）、`desktop { on }`、`quality { mode }`、`close`、`clear`。

### 错误码

| 状态 | `code` |
| --- | --- |
| 400 | `invalid_input`、`unknown_event`、`unknown_action`、`blocked_scheme` |
| 403 | `forbidden`：不是机主的设备，或不是发起这次连接的那台 |
| 404 | `not_found`、`tab_gone` |
| 409 | `seq_stale`（已经收过）、`seq_gap`（前面缺一批），都带 `expected`；`taken`（自动重连时有别人在用），带 `by`；`view_open`、`dialog_gone`、`select_gone`、`page_opening` |
| 410 | `session_gone`：断开、被接管或浏览器关了 |
| 413 | `too_large` |
| 502 | `browser_error` |
| 503 | `browser_unavailable`、`unsupported` |
