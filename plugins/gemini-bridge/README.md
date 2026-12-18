# Gemini Bridge

在运行 [Pi](https://github.com/coda-console/coda-plugins/tree/main/plugins/pi#provider) 的机器上，把 [ChuTM/gemini-bridge](https://github.com/ChuTM/gemini-bridge) 接为本机 OpenAI Chat 来源。支持一个纯文本模型 `gemini-web`。默认不启动网关、不登记模型服务，也不向其他机器发布。

## 首次安装

1. 在运行 Pi 的机器上，从 Coda 安装 npm 插件 `@coda-console/gemini-bridge`。安装会准备依赖并从 GitHub 下载固定版本的网关，无需另装命令行工具。打开「设置 › 插件 › Gemini Bridge › 启用并托管网页桥」。
2. 在同一台机器的浏览器里安装可信的用户脚本管理器（如 [Tampermonkey](https://www.tampermonkey.net/)），按浏览器提示允许用户脚本。在 Coda 资源页找到 Gemini Bridge，核对并安装[固定版本的用户脚本](https://raw.githubusercontent.com/ChuTM/gemini-bridge/5b7acfd1de44d0e9719c67a3b89f3835803f414a/public/gemini-bridge.userscript.user.js)。该第三方脚本能操作 Gemini 网页并与本机网页桥通信，请先审阅脚本及其权限。插件不会自动给浏览器授权。
3. 本人打开 [Gemini](https://gemini.google.com/app) 并登录，核对账号和模型，打开临时聊天。刷新网页，点击右下角的桥接按钮，看到 **Bridge active** 后保持标签页打开。在 Coda 资源页刷新连接状态。第一次使用前，请确认该用途符合[服务条款](https://policies.google.com/terms)及[网站自动访问指令](https://gemini.google.com/robots.txt)。网页自动化可能受限制。
4. 在「设置 › 插件 › Pi › Provider」新增一行，名称填 `web`，来源选 Gemini Bridge。地址和 Key 留空，关闭推理和图片输入，清空图片模型。点击「检查可用模型」，再让 Pi 重新读取模型。
5. 新开 Pi 会话，选择 `web/gemini-web`。先用不含敏感数据的目录和只读权限测试。可以让 Pi 读取指定文件中的测试短句，再请它复述结果，核对 Coda 的工具调用、回传和网页回复。

## 托管与外置

- **托管**使用固定的 `127.0.0.1:3182`。退出后插件会自动重启网关，连续启动失败时延长间隔，最长 30 秒。若端口被占用，请先核对并停掉自己的旧网关。插件不会接管已有服务。关闭托管会停止其子进程，浏览器和用户脚本仍由本人管理。
- **外置**沿用旧版开关和端口。关闭托管后，「使用外置网页桥」开启时才会连接你独立运行的网关。两个开关都开时优先托管。只需要托管时请保持外置关闭。外置网关的网络设置由你管理，务必只监听本机。上游日志里的地址不能证明实际监听范围，可在 Mac 用 `lsof -nP -iTCP:3182 -sTCP:LISTEN` 核对。
- **排查**时在资源页刷新，或查看 `http://127.0.0.1:3182/health`。托管时应有 `codaManaged: true`，`connected: true` 表示近期有网页连接。安装准备失败时检查 GitHub 连接并在插件页重试。如果切换模式后 Pi 仍显示缓存的旧模型，请重新读取模型并新建会话。

## 数据与额度

会话提示、工具说明和工具返回内容会经本机网页桥发往 Gemini。仅在可信机器上使用并确认内容可以外发。插件不读取或保存 Google 登录凭据。托管版禁用上游的 API 计数和远程附件下载，不记录网页消息正文。外置模式请勿给网关设置 `GEMINI_API_KEY`，否则上游可能调用计数 API。

- `gemini-web` 是桥接服务的名称。网页端决定实际模型、档位和额度。列出模型不能证明网页可用或正在消耗特定额度。插件没有备用上游，不会自动改用付费 API。请核对网页账号的额外付费选项。
- 每次发送会话内容前，插件向本机网页桥请求 `/v1/models`，检查 `gemini-web` 的 `owned_by` 是否为 `google-web-bridge`。检查失败时不发送会话内容。这只用于发现端口配置错误，不能验证服务身份。
- 网页桥从模型回复中解析工具请求。工具由 Pi 按现有权限执行，结果随后传回网页。网页可能漏掉工具请求。插件一次只允许一个生成请求，忙时返回 HTTP 409，不排队。临时聊天关闭或上下文被重置后，先核对任务进度再继续。
- 在 Coda 中取消会断开到网页桥的请求。浏览器是否停下取决于网页桥，已执行的工具不会撤销。连接中断、额度耗尽或回复异常时，先核对网页和 Coda 的工具记录再决定是否重试。插件自身不重发请求，Pi 和网页桥各自可能重试。

## 上游与许可

插件适配代码使用 MIT 许可。npm 包不包含上游网关或用户脚本。准备命令下载 [ChuTM/gemini-bridge 的 server.js](https://github.com/ChuTM/gemini-bridge/blob/5b7acfd1de44d0e9719c67a3b89f3835803f414a/server.js)，按 SHA-256 校验，启动时再核对。上游仓库的 [LICENSE](https://github.com/ChuTM/gemini-bridge/blob/5b7acfd1de44d0e9719c67a3b89f3835803f414a/LICENSE) 为 AGPL-3.0，与其 npm 元数据有差异。2026-12-18 起，托管子进程在运行时替换开放跨域策略和监听入口，限制网页消息、远程下载及日志。对应源码见[上游固定提交](https://github.com/ChuTM/gemini-bridge/tree/5b7acfd1de44d0e9719c67a3b89f3835803f414a)和[本插件适配代码](https://github.com/coda-console/coda-plugins/tree/main/plugins/gemini-bridge)，安装包中也有完整适配脚本。
