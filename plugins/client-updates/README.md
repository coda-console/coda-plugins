# Mac 预览版更新

在构建 Coda β 的 Mac 上保存更新包。开启跟随的 Mac 连上这台机器后就能取包，离线时保留现有版本。发布成功表示包已备好，是否装好请看各台 Mac 的回报。

## 持有机记录

需要 API Level 85。只认用户选定的持有机。在它的 `/v1/snapshot` 和 `/v1/changes` 中取 `client-updates/target@1`、`provider = client-updates`、`spec.channel = mac-preview` 的唯一记录。用宿主返回的记录 ID 调用，别按渠道推算 ID。示例省略宿主其他字段。

```json
{
  "id": "8fb81391-3e1f-4d91-b383-4b4deffbb918",
  "provider": "client-updates",
  "spec": {
    "channel": "mac-preview",
    "target": {
      "sequence": 1798000000000, "version": "1.2.3", "build": "164.10193.1",
      "commit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "size": 12345678,
      "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    }
  },
  "status": {
    "clients": [
      {
        "clientId": "mac-1", "name": "MacBook", "sequence": 1798000000000,
        "version": "1.2.2", "build": "164.10192", "state": "waiting",
        "reason": "", "updatedAt": 1797999999000
      }
    ]
  }
}
```

首发前 `target` 为 `null`，无登记时 `clients` 为 `[]`。只按整数 `sequence` 判断先后，版本和构建号逐字比较，允许回到更低的构建号。大小按字节计，摘要是整份 ZIP 的小写十六进制 SHA-256。记录受宿主 64 KiB 上限约束，包只在持有机磁盘上。

客户端行里的序号是正在跟随的目标，首发前用 0。版本、构建号、`updatedAt` 是上次实际回报的值和时间。切换目标时所有登记转为 `waiting`，清空失败原因，保留实际版本和回报时间。判断已装好须看本机行、当前序号和 `installed`。所有时间均为 Unix 毫秒。

## 原生操作

直连持有机，以机主人证签名 `POST /v1/calls`，沿用 `ProductAPI.pluginCall`。下例是完整请求体，`parent.id` 用本连接认证的设备 ID（本地无设备为 `local`）。每次新请求用新 UUID。下文响应只列 `result` 的内容。两项操作均拒绝访客、页面、插件和未验机主身份的调用（`forbidden`），字段不合约为 `invalid_input`。两项使用同一个持久的客户端标识 `clientId`，由客户端生成，换连接仍沿用。

### authorize-download

只读查询。请求当前目标，未发布或序号不符返回 `conflict`，重新读取记录。

```json
{
  "record": {"kind":"client-updates/target@1","id":"8fb81391-3e1f-4d91-b383-4b4deffbb918"},
  "operation": "authorize-download",
  "input": {"clientId":"mac-1","sequence":1798000000000},
  "requestId": "9b59be37-b526-4609-b7e2-a36c28ca3c87",
  "parent": {"kind":"device","id":"local"}, "awaited": true
}
```

```json
{"token":"example-ticket","expiresAt":1798000300000}
```

凭据绑定客户端、序号和摘要，有效期 5 分钟，可重复续传。只放内存，插件重启即失效。不要记录凭据或带凭据的请求头。

### package 流

向同一持有机发 GET。将三个查询参数逐个 URL 编码。按下例发送 `Accept`，把示意值换成实际 token，不把凭据放入 URL。流处理器不依据调用者自报的机主身份放行。

```json
{
  "method":"GET",
  "path":"/v1/records/client-updates/target@1/8fb81391-3e1f-4d91-b383-4b4deffbb918/streams/package?clientId=mac-1&sequence=1798000000000&sha256=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "headers":{
    "Accept":"application/zip; ticket=example-ticket",
    "Range":"bytes=4096-",
    "If-Range":"\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\""
  }
}
```

首次省略 Range 和 If-Range。成功返回 ZIP 字节，`ETag` 为带双引号的 SHA-256，`Accept-Ranges: bytes`。续传用本地已收字节数作起点，原样带上 ETag。插件应答有 `X-Coda-Stream: answered`。

| HTTP | 客户端处理 |
| --- | --- |
| 200 | 整包。If-Range 不匹配时也返回整包，覆盖暂存文件 |
| 206 | 支持单段 `bytes=N-M`、`N-`、`-N`。核对 Content-Range 起点和总长后写入，上例为 `bytes 4096-12345677/12345678` |
| 416 | 无效、多段或越界，Content-Range 为 `bytes */12345678`。已收齐则验包，否则重新取包 |
| 403 | 凭据缺失、过期或不匹配。核对参数并重新领凭据，目标不变可续传 |
| 409 | 原凭据有效但目标已换。丢弃旧暂存，读新目标并重新授权 |
| 5xx 或中断 | 重新连接并核对目标，仍相同可续传。持有机丢包后可由发布流程重新发布同包恢复 |

整包到齐后核对大小、摘要、签名和版本等，再由客户端决定何时替换。持有机只留当前和上一个包，已打开的流可读完旧文件。

### report-installed

写调用，替换上面信封的 operation、input 和 requestId。同一请求重试沿用原 requestId 和原输入，结局不明时用原号 lookupOnly 查询。下例按顺序列出四种独立输入。

```json
[
  {"action":"follow","clientId":"mac-1","sequence":1798000000000,"name":"MacBook","version":"1.2.2","build":"164.10192"},
  {"action":"failed","clientId":"mac-1","sequence":1798000000000,"name":"MacBook","version":"1.2.2","build":"164.10192","reason":"换版后启动失败，已恢复"},
  {"action":"installed","clientId":"mac-1","sequence":1798000000000,"name":"MacBook","version":"1.2.3","build":"164.10193.1"},
  {"action":"stop","clientId":"mac-1","sequence":1798000000000}
]
```

```json
{"accepted":true}
```

- 打开跟随用 `follow` 登记当前实际版本。与目标版本和构建号都相符记为 `installed`，否则为 `waiting`。停止用 `stop`，重复移除仍成功。
- 安装后由新进程从自身读取版本和构建号，发 `installed`。两者任一不符报 `conflict`。失败发 `failed`，须带非空原因，最多 512 字，勿含敏感信息。未跟随或无目标时这两项报 `invalid_state`。
- 旧序号返回 `{"accepted":false}` 且不改记录。重新读取目标，仍需跟随或停止时用新序号重新请求，不把旧安装结果改报给新目标。未来序号报 `conflict`。登记或回报缺少名称、版本、构建号或失败缺原因报 `invalid_input`。相同行重复回报不改时间。

## 流程能力

在持有机用 `callActivity` 按名字调用。流程输出均为文本。

### publish-client

```json
{"key":"0123456789abcdef0123456789abcdef","version":"1.2.3","build":"164.10193.1","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
```

```json
{"sequence":"1798000000000","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}
```

第一步只读自己的设置，让宿主沿运行来历拒绝访客，只有 `check-setting` 返回 `current` 才发布，不改设置、不弹卡。私有操作 `publish` 的输入同上，返回同样两项，其中序号为整数。它只接受本机本插件的流程步骤，其他调用返回 `forbidden`，不向原生、好友、会话或权限组开放。

只读 `~/Library/Caches/coda-preview-packages/<key>/Coda-preview.zip`，key 为 32 位小写十六进制，拒绝符号链接。先复制到插件状态目录，解包核对 Coda β.app 完整签名、Developer ID Application、团队 `56A739S466`、标识 `dev.leavan.coda.preview` 及版本和构建号。直装包不要求公证。文件落定再写记录。权限、输入、复制、验包或写入失败则流程失败，原目标保留。相同摘要返回原序号和原目标，新的序号取上次加一与当前毫秒时间的较大者。

### client-target

只读，无输入。输出为两个 JSON 文本，解析后与记录的 `spec.target` 和 `status.clients` 完全相同。读取失败时流程失败，不能据此判定已更新。

```json
{}
```

```json
{"target":"null","clients":"[]"}
```
