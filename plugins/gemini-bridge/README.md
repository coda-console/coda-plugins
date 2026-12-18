# Gemini Bridge

在运行 [Pi](https://github.com/coda-console/coda-plugins/tree/main/plugins/pi#provider) 的机器上，把 [ChuTM/gemini-bridge](https://github.com/ChuTM/gemini-bridge) 接为本机 OpenAI Chat 来源。支持一个纯文本模型 `gemini-web`。默认不启动网关、不登记模型服务，也不向其他机器发布。

## 首次安装

1. 在运行 Pi 的机器上，从 Coda 安装 npm 插件 `@coda-console/gemini-bridge`。安装会准备依赖并从 GitHub 下载固定版本的网关，无需另装命令行工具。打开「设置 › 插件 › Gemini Bridge › 启用并托管网页桥」。
2. 在同一台机器的浏览器里安装可信的用户脚本管理器（如 [Tampermonkey](https://www.tampermonkey.net/)），在扩展详情页开启「允许运行用户脚本」。到 Coda 资源页的 Gemini Bridge 点击「安装用户脚本」，审阅权限和源码，亲自确认安装。托管模式使用 [Coda Gemini Bridge 0.2.3](https://cdn.jsdelivr.net/npm/@coda-console/gemini-bridge@0.2.3/scripts/gemini-bridge.user.js)，[脚本源文件](scripts/gemini-bridge.user.js)也随 npm 包提供。脚本能读写 Gemini 页面，仅向本机 127.0.0.1 发送桥接消息。
3. 本人打开 [Gemini](https://gemini.google.com/app) 并登录，核对账号和模型。安装后先刷新页面，再打开**空白临时对话**，点击右下角「连接 Coda」。看到 **Bridge active** 后保持该页打开，刷新 Coda 资源页核对状态。不要在同一页手动发送其他消息。首次使用前，请确认该用途符合[服务条款](https://policies.google.com/terms)及[网站自动访问指令](https://gemini.google.com/robots.txt)。网页自动化可能受限制。
4. 在「设置 › 插件 › Pi › Provider」新增一行，名称填 `web`，来源选 Gemini Bridge。地址和 Key 留空，关闭推理和图片输入，清空图片模型。点击「检查可用模型」，再让 Pi 重新读取模型。
5. 新开 Pi 会话，选择 `web/gemini-web`。先用不含敏感数据的目录和只读权限测试。可以让 Pi 读取指定文件中的测试短句，再请它复述结果，核对 Coda 的工具调用、回传和网页回复。

## 升级到 0.2.3

- **从 0.2.1 或 0.2.2 升级托管模式**时，请同步更新浏览器里的 Coda Gemini Bridge 脚本。只升级 npm 插件会保留浏览器里的旧版。按首次安装第 2、3 步确认脚本版本为 0.2.3，刷新后重新连接。网页脚本继续以纯文本写入，无需更改浏览器安全设置。新开临时对话可能把 Neon 等模型重置为「自动」。脚本会在右下角提示核对模型，不代你选择档位。
- **从 0.2.0 升级托管模式**需要换脚本。在旧页面断开连接，在脚本管理器停用旧版 Gemini Web Bridge for Local Gateway，再按上面的第 2、3 步安装并启用 Coda 脚本。旧脚本不能向新托管网关领取任务。不要同时启用两个脚本。无需修改 Google 账号或浏览器语言。
- **外置模式**保留旧配置，继续使用与外置网关匹配的[上游脚本](https://raw.githubusercontent.com/ChuTM/gemini-bridge/5b7acfd1de44d0e9719c67a3b89f3835803f414a/public/gemini-bridge.userscript.user.js)。外置模式的发送、重试及停止行为由上游版本决定。
- 右下角按钮显示错误时，先核对页面、模型、网关端口和上次发送结果。脚本遇到已有草稿或附件会停止，保留未发内容。请自行处理草稿，打开空白临时对话后重新连接。页面重载或切换账号后需本人重新连接。资源页显示已连接只代表近期收到轮询。

## 托管与外置

- **托管**使用固定的 `127.0.0.1:3182`。退出后插件会自动重启网关，连续启动失败时延长间隔，最长 30 秒。若端口被占用，请先核对并停掉自己的旧网关。插件不会接管已有服务。关闭托管会停止其子进程，浏览器和用户脚本仍由本人管理。
- **外置**沿用旧版开关和端口。关闭托管后，「使用外置网页桥」开启时才会连接你独立运行的网关。两个开关都开时优先托管。只需要托管时请保持外置关闭。外置网关的网络设置由你管理，务必只监听本机。上游日志里的地址不能证明实际监听范围，可在 Mac 用 `lsof -nP -iTCP:3182 -sTCP:LISTEN` 核对。
- **排查**时在资源页刷新，或查看 `http://127.0.0.1:3182/health`。托管时应有 `codaManaged: true`，`connected: true` 表示近期有网页连接。安装准备失败时检查 GitHub 连接并在插件页重试。如果切换模式后 Pi 仍显示缓存的旧模型，请重新读取模型并新建会话。

## 数据与额度

会话提示、工具说明和工具返回内容会经本机网页桥发往 Gemini。仅在可信机器上使用并确认内容可以外发。插件不读取或保存 Google 登录凭据。托管版禁用上游的 API 计数和远程附件下载，不记录网页消息正文。外置模式请勿给网关设置 `GEMINI_API_KEY`，否则上游可能调用计数 API。

- `gemini-web` 是桥接服务的名称。网页端决定实际模型、档位和额度。列出模型不能证明网页可用或正在消耗特定额度。插件没有备用上游，不会自动改用付费 API。请核对网页账号的额外付费选项。
- 每次发送会话内容前，插件向本机网页桥请求 `/v1/models`，检查 `gemini-web` 的 `owned_by` 是否为 `google-web-bridge`。检查失败时不发送会话内容。这只用于发现端口配置错误，不能验证服务身份。
- 托管网关把任务和工具声明交给网页，要求它为本机 Pi 填写 JSON 请求。只有整条回复符合格式且请求编号与本轮一致时才会交给 Pi。普通回答、示例和旧轮次的请求都不会触发工具。插件按本轮声明检查名称、JSON 参数和调用 ID，Pi 在本机按现有权限执行，再用原调用 ID 回传结果。请以 Pi 的工具记录确认是否实际执行。插件一次只允许一个生成请求，忙时返回 HTTP 409，不排队。临时聊天关闭或上下文被重置后，先核对任务进度再继续。
- 取消会终止本轮请求。托管脚本会尝试停止网页生成，丢弃已取消轮次的迟到回复，保留标签连接。请等网页停下、网关空闲后再发下一条。已执行的工具不会撤销。连接中断、额度耗尽或回复异常时，先核对网页和 Coda 的工具记录再决定是否重试。托管网关关闭了上游自动重发和缺少结束标记时的自动追问。Pi 仍可能重试。
- 无工具时，托管脚本将网关合成的 workspace_spec.txt 作为文本上下文与指令一起写入。工具轮直接内联任务、上下文和本轮声明，不读取本机文件。超长输入可能受网页限制。脚本只点击一次发送，等待本轮新建或更新的回复，将稳定的增量与完整结果交回网关。网页布局变化可能影响识别。

## 上游与许可

插件适配代码使用 MIT 许可。npm 包含独立编写的 Coda 配套脚本，不包含上游网关及上游用户脚本。准备命令下载 [ChuTM/gemini-bridge 的 server.js](https://github.com/ChuTM/gemini-bridge/blob/5b7acfd1de44d0e9719c67a3b89f3835803f414a/server.js)，按 SHA-256 校验，启动时再核对。上游仓库的 [LICENSE](https://github.com/ChuTM/gemini-bridge/blob/5b7acfd1de44d0e9719c67a3b89f3835803f414a/LICENSE) 为 AGPL-3.0，与其 npm 元数据有差异。2026-12-18 起，托管子进程在运行时替换开放跨域策略和监听入口，限制网页消息、远程下载及日志。0.2.1 起也修改托管版的轮次校验和自动重试行为。0.2.3 更新了单轮工具指引、请求解析和取消回执。对应源码见[上游固定提交](https://github.com/ChuTM/gemini-bridge/tree/5b7acfd1de44d0e9719c67a3b89f3835803f414a)和[本插件适配代码](https://github.com/coda-console/coda-plugins/tree/main/plugins/gemini-bridge)，安装包中也有完整适配脚本。
