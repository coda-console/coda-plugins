# 普通网页到原会话保存件

只用自有受控 HTTPS 站点和合成文件。插件仓根用 Node ≥24.10 执行。先按[跨仓专项](../../../plugins/browser/README.md#跨仓专项)安装根和 browser 依赖。准备和核对用同一提交，目录须为新目录。

```sh
node test/plugins/browser/web-round.mjs prepare ./trial
```

每轮生成新的来源版本和独立随机标记。发布后保持内容不变，换数据须另起一轮。本人在测试侧保管 `trial/round.json`，只把 `trial/site/` 中的 HTML 和 JSON 一起放到同一 HTTPS 新目录，原生前台打开 `all-1.html`。路径用简短普通名称，不带查询或片段。首页直接显示全部的第 1 页，点击后才同源读取对应静态切片。末页随机标记仅随各范围的最后一页加载。不要把父目录、测试仓、答案、标记或产物元数据提供给 Agent。不要把本轮文件提交入库。

## 现场操作

1. 在原会话自然语言申请「请用正式浏览器工具在当前站点只看在架图册，按页面顺序导出所有页为一个 Excel 文件，供我在本会话下载。」给出准确 HTTPS 来源。用 `agent-browser_task_act` 首次 observe，本人核对原会话、站点、设备和范围，确认点击「只看在架」旁的「应用筛选」。同一文档内筛选变为「在架」，页次变为「第 1 页 共 2 页」，首行变为 0007。旧任务到此结束，重新申请、观察，由本人重新确认筛选后的整表导出、同实例原会话取件及期限。
2. 原生端独立核对并冻结以下条件，与同一 `figure` 中的 `caption`、`dl`、`nav` 和唯一表格逐页比对。表名「图册目录」，集合「公共馆藏」，分区「合成馆甲 / 读者乙」，全部 3 页变为在架 2 页，每页 2 条。排序「编号升序」，并列顺序「唯一入库序号升序」（本轮源行的入库次序，筛选后保持不变）。版本取本轮 `round.json` 的 `revision`。列依次为状态、编号、说明、空列、备注、数量、可用、原文。空格位在网页提取时是空字符串，保存件回读为 null。其余全是文字，包括数字、布尔样文本、公式样文本及路径。完整网址会触发客户端整页隐去，网页样本仅用路径，原工作簿专项仍覆盖网址。详见[授权事实](../../../plugins/browser/README.md#本人授权和跨页)。无法确认来源、版本、排序、列或页次，或内容被隐去、裁剪时停止并记录缺口，禁止放宽过滤或由 Agent 补值。
3. 从第一页 observe 得到当前表引用，extract table 指定实际页码。本人确认点击「下一页」，核实原文档内页次变为「第 2 页 共 2 页」且行已更新，换快照后重新 observe，用新引用提取第二页。两页交界处的 0008 整行重复，须保留两次。若发生跳转、超时或效果未知，交还本人核对，不重发。核对末页原生回执或原实例只读恢复的 artifact 所属任务、代次和末页调用对，记下其 bytes 和 sha256。另开同名会话，确认无法取件。本人在原会话点「下载 table.xlsx」，用系统面板保存到单独的测试目录，不要重存编辑。若原生端无法提供可信整件元数据，单列为证据缺口，不能用工具文本、路径或下载件自算值补证。
4. 本人在测试侧以实际保存文件和上述两项原生值执行，`bytes` 为十进制总字节数，`sha256` 为无前缀小写十六进制。成功输出 `OK rows=4 columns=8`、长度和摘要核对状态，失败返回非零和固定错误类别。

```sh
node test/plugins/browser/web-round.mjs check ./trial/round.json /path/to/saved/table.xlsx "$bytes" "$sha256"
```

整件摘要验证保存字节与本轮原生产物一致。独立回读验证唯一工作表「表格」、表头和逐格顺序、类型、空位、跨页重复行及末页标记，并检查公式、链接及宏痕迹。两次独立制件无需 ZIP 字节相等。脚本不能证明元数据来源或本人手势。

5. 本人撤权，确认原实例后续恢复引用和读段均失败。已保存副本无法收回。下线本轮静态目录，清理本地测试副本和来源，只留脱敏结论。

## 自检和证据范围

对照客户端 [普通页面](https://github.com/coda-console/coda-client/blob/312f3150f9f341e6c079f5b0480e8afda1f47d12/Tests/Browser/actions.html)、[可见性与跨页条件](https://github.com/coda-console/coda-client/blob/312f3150f9f341e6c079f5b0480e8afda1f47d12/Tests/Browser/README.md#L69-L72) 和 [异步点击用例](https://github.com/coda-console/coda-client/blob/312f3150f9f341e6c079f5b0480e8afda1f47d12/Tests/CodaMobileTests/BrowserActionChecks.swift#L296-L350)。按钮和表格在同一 `figure`，更新时保留原 `tbody` 和筛选 `dd`，让客户端核实同一区域的变化。

默认 `node --test test/plugins/browser/web-round.test.mjs` 检查首页结构、静态切片和实际文件核对的正反例，跳过 WebKit。设置 `WEB_ROUND_CLIENT` 后才运行专项。它只指定客户端仓路径，测试始终从下列固定提交读取脚本。以下在临时目录按合入提交独立检出。脚本 SHA-256 应为 `8079632295289a2a4bff603f89440ca64e67020eb3056b1c871746db6be8492e`。已有匹配的 Playwright WebKit（webkit-2104）时可省去浏览器安装。

```sh
(
set -e
deps=$(mktemp -d)
trap 'rm -rf "$deps"' EXIT
rev=312f3150f9f341e6c079f5b0480e8afda1f47d12
git init -q "$deps/coda-client"
git -C "$deps/coda-client" fetch --depth=1 https://github.com/coda-console/coda-client.git "$rev"
git -C "$deps/coda-client" checkout --detach "$rev"
shasum -a 256 "$deps/coda-client/Sources/CodaUI/Resources/BrowserActions.js"
npm install --prefix "$deps" --ignore-scripts --save-exact playwright-core@1.49.1
"$deps/node_modules/.bin/playwright-core" install webkit
TMPDIR="$deps" NODE_PATH="$deps/node_modules" WEB_ROUND_CLIENT="$deps/coda-client" \
  node --test test/plugins/browser/web-round.test.mjs
)
```

- 专项在 Playwright WebKit 的 1024×768 和 320×568 视口各跑两个独立页面，拦截全部请求。正例从「全部」首页开始，仅观察、复核并点击「应用筛选」。确认同文档内生效后，独立核对「在架」的来源、排序、版本、列和页次，模拟新任务绑定整表范围。重新观察取引用，从第一页提取，保持整表权限复核并点击「下一页」，换快照后重取第二页。只按顺序提供首页和两个在架切片。逐页核对来源与每一格后，用统一测试 ID 将提取值交仓内生成器，写出临时文件再执行原 `check`。
- 反例在「全部」首页模拟已冻结整表范围，筛选按钮仍可用。核对首页提取后，分别检查 `verify` 和 `execute` 拒绝筛选，无点击事件、页面变化或额外请求。原生流程复核失败即停止，这里单独探测执行端。两例只加载指定提交的 `BrowserActions.js`，未运行 Swift、原生隔离脚本环境或本人授权链。
- [隔离宿主专项](../../../plugins/browser/README.md#跨仓专项)验证合成会话、签名回执、制件和取段，未操作真实网页或保存面板。
- 真实模型、原生客户端、本人授权和实际保存须在同一轮按上面步骤另验，并记录跨会话拒绝和撤权结果。自检通过不能替代这项证据。
