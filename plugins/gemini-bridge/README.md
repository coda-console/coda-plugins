# Gemini Bridge

让 [Pi](../pi/README.md#provider) 通过本机的 [ChuTM/gemini-bridge](https://github.com/ChuTM/gemini-bridge) 使用 Gemini 网页聊天。插件默认关闭。启用后，它在运行 Pi 的机器上登记一个 OpenAI Chat 模型来源，只提供纯文本模型 `gemini-web`。其他机器不会收到这个模型服务。

## 启用前

插件只连接你独立运行的网页桥。它不安装或启动网页桥，不包含第三方浏览器脚本，也不读取 Google 登录凭据。请先核对[服务条款](https://policies.google.com/terms)及[网站的自动访问指令](https://gemini.google.com/robots.txt)。网页桥属于第三方自动化工具，Google 没有承诺支持这种调用方式，使用可能受到限制。

会话提示、工具说明和工具返回的内容会经本机网页桥发往 Gemini。只选择允许发送给该服务的内容，先用无敏感数据的目录和只读工具试用。仅在可信机器上运行网页桥，保持回环监听，不对局域网或公网开放。

本插件按上游 [`5b7acfd`](https://github.com/ChuTM/gemini-bridge/blob/5b7acfd1de44d0e9719c67a3b89f3835803f414a/server.js#L2215-L2218) 的 HTTP 接口适配。该版本启动日志里的回环地址不能证明实际监听范围。在 Mac 上先运行 `lsof -nP -iTCP:3182 -sTCP:LISTEN`（自定义端口时替换数字）。如果显示 `*:3182`，请先限制独立网页桥的监听范围再连接。插件自己的回环监听不会改变上游的网络设置。

## 安装和连接

1. 在运行 Pi 的机器上按[上游说明](https://github.com/ChuTM/gemini-bridge#quick-start)准备网页桥。确认浏览器里选中了预期的账号和模型。用 `curl http://127.0.0.1:3182/health` 检查桥接状态，`connected: true` 表示网页标签已连接。
2. 在同一台机器的 Coda 中安装 Pi。打开「设置 › 插件 › 从仓库添加…」，选择 `https://github.com/coda-console/coda-plugins.git` 或本机的仓库副本，指定包含该插件的提交和目录 `plugins/gemini-bridge`。在「设置 › 插件 › Gemini Bridge」核对网页桥端口（默认 `3182`），再启用服务。
3. 在「设置 › 插件 › Pi › Provider」新增一行，名称可填 `web`，来源选 Gemini Bridge。无需填写地址或 Key。关闭「推理」和「图片输入」，清空「图片模型」。点「检查可用模型」，再让 Pi 重新读取模型。
4. 新开 Pi 会话，选择 `web/gemini-web`。可以让它读取一个只包含测试短句的文件，再请它根据文件内容回答。核对 Coda 中的工具请求、授权和结果，以及网页上实际收到的内容。

## 额度和工具

- `gemini-web` 是桥接服务的名称。网页端决定实际模型、档位和额度。列出模型不能证明网页可用或正在消耗特定额度。插件没有备用上游，不会自动改用付费 API。上游支持可选的 `GEMINI_API_KEY` 用于统计 token。若只用网页，请勿给网页桥进程设置该变量，并检查网页账号的额外付费选项。
- 每次发送会话内容前，插件向本机网页桥请求 `/v1/models`，检查 `gemini-web` 的 `owned_by` 是否为 `google-web-bridge`。检查失败时不发送会话内容。这只用于发现端口配置错误，不能验证服务身份。
- 网页桥从模型回复中解析工具请求。工具由 Pi 按现有权限执行，结果随后传回网页。网页可能漏掉工具请求。插件一次只允许一个生成请求，忙时返回 HTTP 409，不排队。临时聊天关闭或上下文被重置后，先核对任务进度再继续。
- 在 Coda 中取消会断开到网页桥的请求。浏览器是否停下取决于网页桥，已执行的工具不会撤销。连接中断、额度耗尽或回复异常时，先核对网页和 Coda 的工具记录再决定是否重试。插件自身不重发请求，Pi 和网页桥各自可能重试。
- 停用插件服务后，独立的网页桥和浏览器仍由你管理。如果 Pi 仍显示缓存的模型，重新读取模型并检查 Provider 的来源。
