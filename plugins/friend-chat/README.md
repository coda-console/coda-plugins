# 好友对话（原型）

和已经互认、并且双方都绑了个人身份的好友收发文字消息。消息是 `coda/accord@1` 签名的记录，插件把它们投影成 `coda/session@1` 会话，所以在 Coda 的会话列表里像别的外部会话一样读、发、提醒。

版本 `0.6.2`，需要 Coda API Level 43（`engines.coda: 43`）。`uses['coda/accord@1']` 为 `read`、`publish`、`manage`、`friend-streams`、`friend-tunnels`；清单 `contributes.friendTunnels` 声明 `{ relay: true, endpoints: ['attachment'] }`（本插件为群隧道做中继放行，并开放点对点附件端点 `attachment`）。保留的 Accord 种类（只归本插件）：`friend-chat/event`、`friend-chat/group-event`、`friend-chat/group-neighbors`、`friend-chat/group-endpoint`、`friend-chat/friend-invite-request`（群内加好友的申请原件，只出现在密封的 `friend-request` 里）。

## 职责边界

- **只给本机客户端**：`read`、`post`、`draft` 只接 Coda 宿主转来的本机客户端调用；本机别的插件来调（`caller.plugin` 不是本插件）一律 `forbidden`（`effects: none`）。
- **只做对话**：好友关系、邀请、互认、身份与证书都归 Coda 的 Accord 和「好友」插件，本插件只读 `coda/accord@1` 的本机记录（`status.certificate`、`status.friends`），从不改它们。
- **只认个人身份**：本机必须以个人根钥匙签名（`status.certificate.root`，且 `spec.author` 就是它），对方也必须是绑了个人身份的好友（好友表里同一公钥至少一条通道已互认、无冲突、`certified: true`）。机器钥匙裸绑、未互认或通道冲突的好友不建会话，他们发来的消息也不收。只有本机此刻能签名（证书在有效期内）时才收新记录，且只收此刻可对话的好友的（本人另一台设备发的也要对方此刻可对话）；失格或证书失效期间晚到的记录不入库、不推进 `head`，也不会为没有历史的对端建会话，等恢复后的同步再收。
- **单聊会话**：两个公钥之间一个会话，ID 是 `dm:` 加两把公钥排序后 SHA-256 的前 32 位十六进制，对称、确定，不含通道。会话记录的 key 是 `<本机个人身份>:<对方公钥>`，`spec.container` 是本机个人身份，名字和头像都由公钥推出（与「好友」页同一套算法）。
- **只发文字**：`post` 收到图片、语音等媒体片段，或带 `replyTo`、非空 `mentions`，回 `unsupported`（`effects: none`），不静默丢掉；收到的附件指针照协议透给读的一方，不在这里取内容。

## 本机开关：`friend-chat.provideSessions`

设置项，默认开。关掉后这台不再收 Accord 记录、不再把好友对话投影成会话：本机发布的会话记录撤下（状态目录里的历史不删），本机的对话从查询列表里消失，也不能经代发能力选中。本机仍能用 `friend-chat-list` / `friend-chat-send` 查询并代发**空间里其他开着投影的机器**上的好友对话。同一好友绑在多台机器上时，可只在一台打开，客户端里就不会有重复会话。

## Agent 代发（纯文本）

两项能力给会话里的 Agent 用，不经客户端会话，也不读私聊正文：

- `friend-chat-list`（`query` 可选）：经 `coda self list-sessions` 列出空间里各台机器上的好友对话（好友、机器、状态）。多条同名、同一好友在多台上或无匹配时，要先问用户，不要猜。
- `friend-chat-send`（`record`、`text`）：先预检（目标须仍 `active`、文本合规），再发出。来源会话只认宿主给的 `CODA_THREAD_ID`，不在会话里运行一律拒绝。
  - **默认弹确认卡**，逐字展示收件人、发件账号与机器和正文；用户可取消，取消不写授权、不发信。
  - **免确认**只在勾选「本会话对该联系人免确认」后生效，按（会话、对话记录、发件身份、对端公钥）记在状态目录 `agent-send-grants.json`：换会话、换机器、换发件身份或对端公钥都回到弹卡。
  - 发出前再核对一次目标仍可用、身份没变；用运行 ID 派生的稳定调用 ID 调 `post`，同一运行重来不会发两条。
  - 结果 `result`：`sent`（含 `messageId`、`cursor`）、`failed`（确定没发出，`effects=none`）、`cancelled`（用户取消）、`unknown`（失败信息没标明 `effects: none`、超时或回包异常，`effects=unknown`）。`unknown` 要先核对对话，不要换新请求重发。

## 消息：`friend-chat/event` 不可变信封

每条消息一条 Accord 记录，种类 `friend-chat/event`（只归本插件），记录 ID 是 `<会话 ID>/<事件 ID>`，`audience` 只有对方，发布时带 `expectAuthor`（本机个人身份），署名不符 Accord 拒签。记录体：

```json
{ "v": 1, "conv": "dm:…", "id": "<事件 ID>", "type": "message", "sentAt": 1700000000000, "text": "你好", "parts": [{ "type": "text", "text": "你好" }] }
```

- **事件 ID** 由 `post` 调用的 ID 派生（UUID 形状）：插件同一次运行里同一个调用 ID 重来发布同一条，不会多出一条。插件不登记 `resume`：重启时还在进行的 `post` 由宿主记为 `interrupted` 或结果未知（`unknown`），不续跑；若那条当时已经发出，重启后经 Accord 的 watch 同步照样补进历史。
- **`sentAt`** 是发送方的时间，只用于显示（`createdAt`）。
- **记录的 `version`** 是签名者自己的时间：离线的好友后来补同步上来的旧消息，`version` 可能比本机刚发的新消息还小，排在列表更后面。所以每次同步都沿 `nextCursor` 翻完全部页（游标重复即停），按「作者 + 事件 ID」跳过已入库的，不按最大 `version` 提前停。翻完后把这轮的新消息按 `sentAt`、`version`、作者、事件 ID 正序入库，离线期间连发（哪怕跨页）的几条按发送先后排。
- **本人另一台设备**（同一空间、同一个个人身份）发出的消息作者是自己：按记录里的 `conv` 反查对方（此刻可对话的好友），照样入库。

## 本机投影与 `localSeq` 游标

消息存在插件状态目录 `roots/<个人身份的哈希>/<会话的哈希>.json`（目录 0700、文件 0600，临时文件加 rename 原子替换），按个人身份分开。每条消息入库时拿会话内严格递增的 `localSeq`（从 1 起），补进来的旧消息也拿新的更大序号，所以：

- `read` 的游标就是 `localSeq`，消息按入库先后排，`after`、`before`、`limit` 照 `coda/session@1`；一页的 JSON 另限 768 KiB（宿主信封上限 1 MiB），放不下时最新页与 `before` 页少给较旧的、`after` 页少给较新的，至少一条，`more` 为 `true`；没有消息的页（含 `after` 之后没有新的）`cursor` 为 `null`；
- 会话记录的 `status.head` 是最新的 `localSeq`，有新消息就一定前进；`post` 返回的 `cursor` 与 `head` 一致，Accord 的 watch 抢先入库了也不会重复。

## 无群主群组（`lib/group-*.mjs`）

- **群 ID**：`grp:` 加 SHA-256(`friend-chat:group:1\n` + 规范化 JSON `{ author, machine, nonce }`) 的前 32 位 hex，`nonce` 是 16～64 位小写 hex；不依赖任何事件，创建前就能算出。
- **资格事件**（`create`、`admit`、`join`、`leave`）：种类 `friend-chat/group-event`，记录 ID `<群 ID>/m/<seq>`，记录体 `{ v: 1, group, seq, prevHash, type, sentAt, … }`。每个作者一条只含资格事件、从 1 起连续的自签链，`prevHash` 是本人上一条资格事件签名原件（`author/kind/id/version/body/sig/cert`）规范化 JSON 的 SHA-256。`create` 带 `nonce`、`title`；`admit` 带 `invitee`、`inviteeMachine`、`afterLeaveHash`；`join` 带 `admitHash`；`leave` 带 `lastEventSeq`。
- **内容事件**（`text`、`profile`）：同一种类，记录 ID `<群 ID>/e/<termSeq>/<seq>`，记录体 `{ v: 1, group, seq, termHash, type, sentAt, … }`，不进资格链。`termHash` 是签发者这一任期的 `create`/`join` 的哈希，`termSeq` 是它在资格链上的 seq，`seq` 是任期内递增的正整数；`text` 带 `text`（≤ 16 KiB），`profile` 带 `title`、`revision`。所以过滤掉任何一条 `text` 都不会让资格链或别的事件断开。
- **加好友事件**（`friend-request`、`friend-invite`）：同为内容事件（同样的记录 ID、`termHash`、去重与退群封存），但不是聊天内容，不进会话消息、`localSeq` 与未读，只进只读索引。`friend-request` 恰带 `to`、`toMachineKey`、`requestId`（小写 UUIDv4）、`expires`（不晚于签发后 24 小时）、`sealedRequest`：申请人签的 `friend-chat/friend-invite-request` 原件，经 X25519 + HKDF-SHA256（`info` 为 `friend-chat/sealed-request/v1`）+ AES-256-GCM 封给目标的收件公钥，`{ v: 1, epk, salt, nonce, ciphertext, tag }`，附加认证数据绑定 `{ v: 1, group, termHash, requester, target, requestId, inboxPublicKey }`。`friend-invite` 恰带 `to`、`requestId`、`expires`、`envelope`：主仓的 EnvelopeV1 邀请封套，其 header 的 `requestId`、`expectedAuthor`、`issuerAuthor`、`expires` 须分别等于事件的 `requestId`、`to`、作者、`expires`。
- **资格只看各人自己的资格链前缀**：`create` / `join` 入群、`leave` 退群都只能本人签；`admit` 的效力看邀请人签发它时是否在任期内，邀请人之后退群不连坐；一条邀请只能用一次；首次入群锁定签名机器，之后换机器签的一律拒收。
- **重入须用退群之后签的邀请**：`admit.afterLeaveHash` 首次邀请为 `null`，重入时须等于受邀人最近一次 `leave` 的哈希；在职时预测不出将来的 `leave`，所以预签不出能重入的邀请。
- **退群封存内容**：`leave.lastEventSeq` 是本任期发出的最后一条内容 seq（没有为 0）。之后只补收 `seq ≤ lastEventSeq` 的历史内容，超出的拒收；超出的若先于 `leave` 到，`leave` 落地后作废、不显示也不导出。
- 同一批事件不论到达顺序，入账与可见结果都一样；缺前置（上一条资格事件、所引 `admit`、内容的任期）的进每群至多 512 条的待决池，前置落地后级联重检。同一资格 seq（或同一任期的内容 seq）另一条原件按首见为准拒收，记为冲突。
- **群名**：未作废的 `profile` 里 `revision` 最高者胜，同 `revision` 取哈希字典序最大者；没有时用 `create` 的。
- **邻居快照**：种类 `friend-chat/group-neighbors`，记录 ID `<群 ID>/neighbors`，`{ v: 1, group, type: 'neighbors', termHash, seq, updatedAt, peers, inboxPublicKey?, machineId? }`（`inboxPublicKey` 是本机持群后端的 X25519 收件公钥，无填充规范 base64url 的 32 字节；`machineId` 是这台后端在 `coda/machine@1` 里的机器 ID，即好友邀请 header 的 `issuerMachine`；旧快照都没有）；只收活跃成员锁定机器签的、属于其当前任期的，每人只留 `seq` 最高的一条，不进永久日志，退群即清，重入后旧任期的一律拒收。
- **拉黑只影响读**：验收不看拉黑；对外同步页跳过被拉黑者的 `text`、`friend-request`、`friend-invite`，资格链完整照给，游标照样推进过跳过的；读消息隐藏被拉黑者的发言，跨空洞凑满一页；会话 `head` 单独记在 `state.json` 的 `headSeq`（见下）。
- **落盘**：`roots/<个人身份的哈希>/groups/<群的哈希>/events.ndjson` 每条已验收原件一行、只追加，重启重放恢复同样的 `localSeq`；末尾半截行按原始字节起点截掉，其余完整行必须直接入账，否则报带行号的损坏错误。`state.json`（邻居快照、同步元数据与 `headSeq`）临时文件加 rename 原子替换。加好友的私密状态（长期收件密钥对、发出与收到的申请，发出的带一次性收件私钥，结案即删）另存 `roots/<个人身份的哈希>/friend-add-secrets.json`（0600），不进事件日志与 `state.json`。一批写入中任一步失败，日志截回这批之前，内存从磁盘重建。

## 群内多跳隧道与点对点附件（`lib/group-routing.mjs`、`lib/group-tunnel.mjs`、`lib/group-attachments.mjs`）

经 Level 43 的 `coda.openTunnel` / `coda.serveTunnel`，同群成员即使不是直连好友，也能经群里的直连好友逐跳转运一条端到端的双工流。

- **选路**：图的节点是群里活跃、未拉黑成员钉死的（个人公钥, 机器）；边只在双方当前任期的邻居快照**互相**列出对方时才有（单边公布不建边）；本机出发的第一跳另须是本机 Accord 里实际绑定的直连好友（机器一致、无冲突、未拉黑；对方 24h 证书过期照样算）。确定性地取最短简单路径：边数最少者优先，同长按途经作者逐个字典序取最小（即按作者字典序遍历邻居的 BFS 结果），至多 6 条边。
- **换路**：建链前失败且宿主明确标了 `effects: 'none'`、错误码是 `next_unavailable`、`opening_timeout`、`hop_error` 或 `busy` 的，带了合法 `edge`（从 0 起算）就排除那条断边，没带就只排除试过的整条路径（不误伤路上的健康边），再按同样规则选下一条不同的路；`maxAttempts` 须为 1 到 3 的整数（默认 3，否则 `invalid_input`）；其余失败（`denied`、`no_cert`、`endpoint_unavailable` 等）或 `effects` 不是 `none` 的立即停止，不重放、不盲目绕路，免得重复触发终点。
- **发起端随任期中止**：拨号前取本机在该群的当前任期信号，与调用方的 `signal` 合并，管住整个换路循环、`coda.openTunnel` 与交出的流：退群、任期变化、换身份、停机或调用方取消，立即停止换路、取消开通，已交出的流以 `interrupted` 销毁，取附件丢弃已收部分。
- **中继放行**：票据的 `policy` 是本插件、`context` 是群 ID，本机在籍，路由上的源、目标、前后跳都是该群钉死机器的活跃未拉黑成员，前后两条边都在双向图里，才放行，并交出本人当前任期的信号 `{ allow: true, signal }`。退群、任期变化、换身份或引擎停止即撤销这个信号，宿主立即强拆借道本机的该群隧道，本机作为终点在服务的端点流也一并销毁。中继只经手开通票据和密文流，不碰附件内容。
- **附件端点 `attachment`**：终点只认宿主端到端认证的源 `peer`（不看中继身份），源须是该群钉死机器的活跃未拉黑成员。请求是一行 `{ "v": 1, "sha256": "…" }` 后结束写半边（半关闭），终点回一行响应头 `{ ok: true, sha256, size }` 再流式写正文，或 `{ ok: false, code, message }`（如 `not_found`）。请求至多留 1 KiB：超过的或带多余内容的，等源端正常结束写半边后回 `{ ok: false, code: 'invalid_request', message }` 并结束；超过 8 KiB 视为滥用直接强拆。
- **授权与跨群隔离**：附件存在私有数据目录的 `group-attachments/`（目录 0700、文件 0600）：`blobs/` 是本机分享给群的正文，`cache/` 是经隧道取回、校验过的下载缓存，`incoming/` 是分块上传与下载中的临时文件（引擎停止即清空）；`index.json` 给每个摘要分别记分享授权与读回授权各给了哪些（群, 本人当时的任期）。只有授权给该群本人当前任期的摘要才能经该群取或读回：持有摘要本身不授权，登记在别的群的取不到（`not_found`）；退群只撤销刚结束的那一个（群, 任期）的授权，同机另一个人身份在同群的授权不动，没有任何授权引用的正文才删；重入（新任期）后旧授权也不生效。单个附件 1 字节到 16 MiB。
- **完整性**：合法的失败响应头 `{ ok: false, code, message }`（如 `not_found`）按其错误码原样透传（`code` 不是 1 到 64 位小写字母或下划线的记为 `not_found`）。成功响应头 `{ ok: true, sha256, size }` 须 `sha256` 与请求的一致、`size` 是 1 字节到 16 MiB 的整数，否则 `integrity_error`（响应头不是这两种形状的也是）；其后正文边收边核对：累计字节数一超过 `size` 即中止，收完后实际字节数须恰为 `size`、SHA-256 须与请求的一致，才交出。被篡改、提前结束、中途断流（`interrupted`）都抛错并丢弃已收部分。

## 群聊会话（`coda/session@1`）

群引擎与私聊服务同启同停（`main.mjs`），投影由私聊服务统一维护：私聊与群聊共用一份 `coda/session@1` 记录集，首次整份 `replace`、之后只写变了的、撤下没了的，所以互不覆盖。群里有新入账、群名变了、拉黑名单变了、换了个人身份，都会重算投影。切换个人身份后，原身份的群会话暂时撤下（群聊只投影当前个人身份的群，历史文件不动），切回原身份后恢复。

- **会话身份**：key 是 `<本机个人身份>:<群 ID>`（群 ID 以 `grp:` 开头，撞不上私聊的 `<本机个人身份>:<对方公钥>`），`spec.container` 是独立的群容器 `{ id: "<本机个人身份>:groups", title: "群聊" }`；`spec.title` 是当前收敛的群名，`status.participants` 是当前成员（本机标 `self`），`status.notify` 恒为 `true`。
- **`status.state`**：在籍且本机个人证书有效为 `active`；已退群（原因「你已不在这个群里」）或证书过期暂不能签名为 `unreachable`，历史照读；已退群且本地没有过文本消息的不投影（有过就保留只读会话，不因历史发言此刻都被拉黑隐藏而撤下）。
- **`status.head`**：已发布过的最大消息 `localSeq`，落盘在 `state.json` 的 `headSeq`，**只增不减**，重启不变、不会二次提醒。只有作者与签名机器都没被拉黑的新入账消息才推进它：拉黑某成员隐藏其历史发言时 `head` 不退（已读游标不失效），被拉黑者之后发来的消息不推进（不误触发未读与提醒），其他人的新消息 `localSeq` 更大、照常推进。
- **`read`**：消息带 `sender`、`senderName`（退群者的历史发言也有名字）与 `parts`，按当前拉黑名单过滤并跨空洞翻页；一页的字节预算（768 KiB）按最终返回的消息对象算，放不下时少给，至少一条，`more` 为 `true`。
- **`post`**：与私聊一样只收纯文本；同一个群的 `post` 一条接一条（落盘、发布 `head`、返回 `cursor` 做完下一条才开始），`cursor` 就是当时发布的 `head`。已退群或本机证书不能签名回 `invalid_state`（`effects: none`），不写入、不改 `head`。
- **`provideSessions` 关闭**：撤下私聊与群聊两类投影，群同步引擎与待处理邀请照常；重开后立即恢复。
- **代发只服务私聊**：`friend-chat-list` / `friend-chat-send` 只认容器是本机个人身份、参与者恰好两人的记录，群容器（`…:groups`）、`grp:` key 与没有容器的记录一律不列、不可选，两人群也不例外。

## 群管理页（`view/`，视图 `groups`）

目录聚合视图（清单 `directoryViews`），在「好友」页点「群聊」打开，会带上目标机器；页面顶部可切到空间里别的机器，读写都发给那台机器上的好友对话模块。外来文字（群名、成员名、公钥、错误信息）一律用 DOM API 渲染，不拼 HTML；手机窄屏优先，不依赖外部 CDN。

- **状态栏**：当前机器、「刷新」与个人证书状态（与私聊同一口径：个人根签名且证书 `active`）。证书未生效或已过期时提示「暂不可新建/邀请/改名/退群，同步搬运与查看历史不受影响」，并停用这些按钮；拉黑、拒绝邀请、查看历史照常可用。没绑个人身份时提示去创建。
- **待处理的群邀请**：显示群名、邀请人与「接受加入后可见邻居保留的历史消息」。「同意加入（签 join）」与「拒绝」共用同一行锁。请求在途、超时或失败但未明确无副作用时，行内提示待确认，两项都不能再提交。超时后可点「刷新」核对，其他群、机器和个人身份照常操作。收到匹配的成功回执（含迟到的）后立即显示结果，旧行继续停用，不提供「结束等待」。只有采纳回执后发起的原机、原身份新快照，才按当前待办更新：邀请消失就撤行，顶部保留最近的成功反馈。同群仍有邀请时，即使邀请人和内容完全相同，也会解除行锁、移除行内旧结果。若顶部仍显示这次结果，会注明它属于上一笔邀请。读取失败时保留成功结果，可点「刷新」再读。明确未生效（`effects: 'none'`）则显示原因，可手动重试。
- **核对群邀请**：只看原机器、原个人身份最新采纳的快照。超时后发起的新读取若仍列出同群邀请，即使内容没变，也可核对现状后在该行点「结束等待」。未点之前仍等待回执，不能重复提交。若发送失败或收到失败回执且副作用不明（包括超时后才失败），须用失败后发起的新读取重新核对。「结束等待」只解除该行等待，丢弃这笔请求的迟到回执，不触发读取、写入或签署，也不会撤销原命令。上次结果仍无法确认，原操作仍可能生效。另点同意或拒绝才会提交新请求。读取失败不能结束等待，也不算邀请消失。待办消失后停止等待，丢弃这笔请求的迟到回执。群列表显示在籍才能确认当前已入群，单凭邀请消失只能知道当前没有这项待办。快照按群汇总邀请，无法据此认定哪笔操作生效或哪份邀请被拒绝。同群邀请再出现时不沿用旧提示。
- **我的群聊**：新建群聊；点开一个群看成员（标「我」「直连可达 / 待同步名片 / 非直连」「已拉黑」、机器尾号、成员公布的群内邻居，非自己成员可拉黑）、就地改群名、从直连未拉黑好友里邀请入群、退出群聊（二次确认：退群不解散群、不影响已拉入的人、重入需重新被邀请）。已退群但有历史的群标「已退群（只读历史）」，没有写入口。
- **就地改群名**：展开的在籍群顶上是群名输入框，改脏了右侧才露出「×」（读屏名「取消改名」）与「✓」（「保存群名」）：回车同 ✓，Esc 同 ×；焦点真正离开输入框和这两个按钮时，有效的脏稿提交一次。× / Esc 只还原、从不保存：按下 × / ✓ 时不让输入框先失焦（鼠标按下不夺焦，触屏按住期间不算失焦，按住 × 后因滚动等中断手势时保留草稿、不补交改名，Tab 到 × / ✓ 不算离开），输入法组字中的回车与 Esc 不算，轮询重画与重画后焦点放回引起的失焦不算；焦点在 × / ✓ 上时 Esc 同样是取消（焦点回到输入框，之后离开不误交），按钮上的回车、空格仍是原生激活。保存在途、结果未决、被拒或结束等待后没再改过的稿，失焦都不重交（回车或 ✓ 才重试）。没改、只差首尾空白的不写；空名或纯空白在失焦或保存时会在原行下方报错，不提交。输入有效群名后立即撤下必填提示，手动改回原名时隐藏 × 和 ✓，无需提交。明确拒绝也在原处写原因，原稿留着可改可重试。草稿按（机器，个人身份，群）记、带编辑代次：收起、换机器、这台换了身份时暂存，换回来原样还在；人没动过的才跟着最新群名走，动过的（哪怕改回原名）轮询不覆盖。本群没有在途或未决的改名时，按最新采纳的群名判断是否改动。例如手动改回 A 后轮询读到 B，输入框保留 A，失焦、点标题收起和重开都不会自动写回 A。此时仍可用 ✓ 或回车保存 A，用 × 或 Esc 还原到 B。再次输入有效的新群名后，失焦照常提交一次。保存成功只把基线推进到新群名：在途期间人又改了（包括改回旧名）就留着那份新稿，没改才换成规范后的新名；回执之后发出的读落下前，旧快照的群名不把基线拉回去，脏态、去重（与基线相同不写）都只看基线，所以 A→B 在途又改回 A、B 成功后点 ✓ 或回车会发出保存 A 的第二笔。在那次读落下前，没再改过的稿收起、重开（包括收起期间才晚到的成功）也仍显示 B。若回执晚到前已读到群名 C，回执后再读到完全相同的快照，比较基线也会更新为 C。没再编辑的输入框同步显示 C，有新草稿则保留，取消时还原为 C。
- **按机器与个人身份分开**：身份取这台最新快照里的个人身份。同一台换了身份时，新建 / 按公钥拉黑的输入、改名稿、邀请选择、原处的提示、未决锁与「结束等待」都按旧身份暂存，新身份从自己的状态开始；展开的群、还没提交的退群确认与顶部提示清掉，旧身份的改名稿失焦不提交。切回原身份后草稿还在、未决仍可核对（已提交但未决的退群也在），退群确认不自动恢复，要再点「退出群聊」；旧身份晚到的回复只结算到旧身份。
- **左取消右动作**：新建群聊、邀请入群、按公钥拉黑都是「输入 / 选择 → 左「取消」、右具体动作」，退群确认是左「取消」、右「确认退群」；取消清掉这一项的输入、选择与就地错误。文本框里回车不触发这些动作。写在途时全页按钮停用，群卡片不能收起或换展开的、不能切机器，重复点只发一次。回复一到、解锁之前就按发起的机器与个人身份结案：只清那台那个身份、提交时那一版（编辑代次）的输入，只收它那个群的退群确认（别台或同台换了身份后同值的输入、同一群 ID 的确认与顶部提示都不动），然后另起一次刷新，不等它。同意好友申请走客户端原生封邀请，不受这些限制（它只认发起时那台）。
- **拒绝与未决分开**：上面五项（改名、新建、邀请、按公钥拉黑、退群）只有失败回复明确带 `effects: 'none'` 才算拒绝：在原处写原因、草稿不动、可立即重试。等不到回复（30 秒）只是不再等：这条请求的回复晚到时仍按请求 ID 与机器对上并结案（成功照成功处理，明确拒绝照拒绝处理）；失败却没标明无副作用的同样算未决。若超时后才收到这类失败，先前的现状和「结束等待」入口立即失效，失败前发起的读取即使晚到也不算。须等失败后发起的原机、原身份新读取被采纳，才能重新核对并结束等待。未决时按（机器，个人身份，操作，行）锁住这一项（别的群、别的操作、这台换了的身份都照常），草稿留着。这台最新一次、同一个人身份的 `groupSnapshot` 成功落下后，在原处写出「现状」（如列表里有几个同名群、这个群现在叫什么、你是否仍在群里、名单里有没有这把公钥），只描述所见，不把同名新群、已不在籍等认领为这次的结果，也不因此解锁；读失败、按代次作废的旧读、别台的读、换了身份的读都不给现状。有了现状才可点「结束等待」：只解除本地等待，不读写，也不撤销原操作，丢掉这次请求的晚到回复，草稿留着，并提示如果那次其实已生效、再提交会重复；之后要人显式再点（改名稿护住结案时此刻的稿，含未决期间又改的，失焦不重交，再改一笔或 Esc 照常；比较基线换成给出现状的那次读里这个群实际的群名，列表里没有这个群时不猜、基线不变——所以 A→B 实际已生效、回执未决时人改回 A 再结束等待，A 仍是脏稿，✓ 或回车向原机原群补发一笔保存 A，Esc / × 还原成所见的 B 且不写，与 B 相同不写）。群从列表消失、已不在籍或卡片收起，未决项的原处不在时，它（带当时的群名、待确认、现状与「结束等待」）集中列在「我的群聊」的新建行下面，原处还在的不重复列；只列这台、同一个人身份的。从不自动重发；结束等待后旧请求的晚到回复不影响新的提交。邀请的选择按（机器，个人身份，群）记，切机器、换身份再回来仍在。邀请成功会标明邀请对象。明确拒绝（含超时后才收到的拒绝）或结束等待后，刷新、名单重排和切群再回来都保留原对象的提示。改选其他好友时隐藏这条提示，未再次提交前选回原对象仍能看到。邀请在途或未决时，下拉框只显示提交时的对象，原处与集中提示都写明「邀请对象」（名字、机器尾号与公钥缩写），名单重排、对方已入群或不再可选都不换人，快照只用来写现状。没选过时默认首项；选过（含点邀请时用的默认项）的人不再可选时，下拉框显示「请重新选择要邀请的好友」、邀请停用，结束等待、「取消」（这时只清提示）、重画或旧按钮都不会落回首项发给别人，要人明确选定后再点；原对象仍可选时保留原选择，可显式重试。邀请行的改选、取消、提交都先核对画它时的机器、个人身份、群仍在籍且这一行没锁，切机器或换身份后留下的旧行回调不改任何一台的选择、不发请求。
- **加好友**：成员行按状态显示「加好友」「重新发起」「同意加好友」或说明文字；「收到的好友申请」区列出各群待审申请（申请人、来自哪个群、有效期），可「同意加好友」「忽略」。同意走客户端 `window.coda.sealFriendInvite`，流程见上文「群内免扫码加好友」；个人证书失效时这些入口停用。
- **拉黑名单**：列出本机 Accord 原始 `status.blocked` 里的全部公钥（含不是好友的），可「解除拉黑」，也可输入 `ed25519:…` 按公钥拉黑。按公钥拉黑与群成员行的「拉黑」是同一项，按（机器，个人身份，目标公钥）记（公钥去掉首尾空白）：同一把公钥在途或未决时，框里是这把公钥的「按公钥拉黑」与各群里这位成员的「拉黑」都停用、点了也不发，别的公钥与成员照常；成员行发起的同样分拒绝与未决、给现状与「结束等待」，结果（含成功，不占顶部提示，晚到也不盖别的操作的提示）与核对按目标（完整公钥，有名字时带名字，名字依次从群成员、拉黑名单、可邀请好友里按同一公钥取）列在拉黑名单下；「解除拉黑」明确成功后清掉同一机器、同一身份这把公钥旧的「已拉黑」，更早那笔还未决的拉黑晚到成功也不再记（未决核对与防重照旧），解除失败或没等到回复不算，群收起或消失也能核对；成员行的结案不清公钥框里的草稿。拉黑拦截该公钥的全部好友入口、隐藏其发言并不再转发，不代替移除好友。这份名单只在本插件读写，不进 `friends/machine@1`。

后端动作在 `lib/group-view-bridge.mjs`，同时登记为 `coda.self.handle` 与 `groups` 视图的页面消息（`{ type, rid, … }` → `{ type: 'reply', rid, ok, value | error, effects, code }`）。附件正文只按 base64 小块进出（每块原始至多 48 KiB、base64 至多 64 KiB），每条请求与回复都远低于宿主 128 KiB 的页面消息上限与 1 MiB 的 `coda.self` 返回上限；不接受页面给的磁盘路径：

| 动作 | 入参 | 说明 |
| --- | --- | --- |
| `groupSnapshot` | 无 | `{ root, machine, certActive, certUntil?, provideSessions, groups, pendingInvites, friends, blocked }`；`groups` 含在籍的群与有历史的已退群（成员带展示名、`self`、`link`（按（公钥，机器）对的直连状态：`ready` 直连可达（名片已发现或同步已建立）、`pending` 有直连通道、名片还在查、`no_card` 有直连通道但对方的群同步名片读不到、`none` 非直连；同一个人换了机器不算直连；自己为 `null`）、`blocked`、机器公钥，`neighbors` 为成员公布的邻居）；成员另带 `friend`（加好友状态 `{ status, requestId?, expires?, group?（申请在另一个共享群里时）, error? }`，自己为 `null`），群另带 `incoming`（待审批的入站申请 `{ requestId, requester, name, expires, receivedAt }`）；快照从不含私钥、`authKey`、`bindingToken` 与邀请封套明文；`friends` 是此刻可邀请的直连未拉黑、绑定了个人身份（`certified: true`）的好友（带 `channel`、`scope`；裸机器钥匙好友不列）；`blocked` 取自 `status.blocked`（`{ author, since, name }`） |
| `groupCreate` | `{ title }` | 建群，回 `{ group }` |
| `groupInvite` | `{ group, author, machine, channel, scope }` | 须与本机 Accord 此刻的某个绑定了个人身份（`certified: true`）的直连未拉黑好友通道完全一致，否则 `invalid_input`；签 `admit` 并落盘登记后立即回 `{ admitHash }`，投递在后台进行、送不到自动补投，对端确定性拒收（4xx，408、429 除外）就本次运行内不再投（重启后至多再试一次）（页面不会因对端网络卡住而超时） |
| `groupAcceptInvite` / `groupDeclineInvite` | `{ group }` | 同意（签 `join`，落盘后立即返回，推给邀请人在后台进行）/ 拒绝待处理邀请 |
| `groupRename` | `{ group, title }` | 签 `profile` 改群名 |
| `groupLeave` | `{ group }` | 退群（签 `leave`，立即停掉该群同步；同群直连好友连同这条 `leave` 的哈希记进 `state.json` 的 `pendingLeavePeers`，后台带上本人资格链前缀补投，对方答 200 且这条 `leave` 已入账（`accepted` / `duplicate`）才划掉） |
| `groupBlock` / `groupUnblock` | `{ author }` | 全局拉黑 / 解除一把 `ed25519:…` 公钥；不能拉黑自己的个人根或机器钥匙 |
| `friend-request-send` | `{ group, targetAuthor }` | 向群友申请加好友，回 `{ result, snapshot }`；写入成功后读快照失败时保留 `result`，改回 `snapshotError` 而不带 `snapshot`，页面照成功处理并重读核对；`result.status` 为 `requested`、`outgoing`（已有在途申请）、`already_friend` 或 `incoming_pending`（对方先申请且本人公钥较小，去审批即可） |
| `friend-request-prepare` | `{ group, requestId }` | 只读，回已复验的 `{ request, group, requestId, requester, expires }`，`request` 交 `window.coda.sealFriendInvite` |
| `friend-request-approve` | `{ group, requestId, envelope }` | 提交客户端封好的 EnvelopeV1，签发 `friend-invite`，回 `{ result: { requestId, status: 'invited', hash }, snapshot }`；写入成功后读快照失败时保留 `result`，改回 `snapshotError` 而不带 `snapshot`，页面照成功处理并重读核对 |
| `groupRoutes` | `{ group, targetAuthor? }` | 到群里其他活跃成员的确定性最短路：`{ group, routes: [{ target: { author, machine }, route }] }`，`route` 是含本机的 `[self, hop1, …, target]`，不可达为 `null`；给了 `targetAuthor` 只列它 |
| `registerGroupAttachment` | `{ group, bytesBase64, name?, mime? }` | 一步分享小附件给本机在籍的群（授权绑定本人当前任期）；`bytesBase64` 是标准 base64（长度为 4 的倍数），解码后 1 字节到 48 KiB，否则 `invalid_input`（更大的走下面的分块）；回 `{ sha256, size, name?, mime? }` |
| `beginGroupAttachment` | `{ group, size, sha256?, name?, mime? }` | 开始分块分享（授权绑定本人当前任期）：`size` 为 1 字节到 16 MiB 的整数；同时在传的至多 4 个（闲置 10 分钟以上的让位），满了 `busy`；回 `{ uploadId, chunkBytes }`（`chunkBytes` 为 49152） |
| `appendGroupAttachment` | `{ uploadId, offset, bytesBase64 }` | 按序写一块：`offset` 须正好等于已收字节数，块解码后 1 字节到 48 KiB 且不超出 `size`；回 `{ received }`；上传不存在或已作废 `not_found` |
| `commitGroupAttachment` | `{ uploadId }` | 收满 `size` 才可提交：摘要与声明的不符 `integrity_error`，本人已不在开始时那一任期 `invalid_state`（这两种上传都作废）；成功回 `{ sha256, size, name?, mime? }` |
| `fetchGroupAttachment` | `{ group, fromAuthor, sha256 }` | 经群内隧道向群友流式取授权给本群的附件，大小与 SHA-256 校验通过才原子存进本机下载缓存（授权本人当前任期读回），只回 `{ sha256, size, chunkBytes }`，正文用下一个动作分段读；无路 `no_route`，对方没有或没授权给本群 `not_found`，校验失败 `integrity_error`，退群或中断 `interrupted` |
| `readGroupAttachmentChunk` | `{ group, sha256, offset, length }` | 从下载缓存分段读回：`offset` 在 `[0, size)`，`length` 为 1 到 49152；本人当前任期没在这个群取回过 `not_found`；回 `{ offset, size, eof, bytesBase64 }` |
| `friend-request-dismiss` | `{ group, requestId }` | 忽略一条收到的申请，回 `{ result, snapshot }`（`result` 为 `{ requestId, status, dismissed }`：只有待审的改为 `dismissed`，已同意或已结案的不改、给实际状态与 `dismissed: false`）；写入成功后读快照失败时保留 `result`，改回 `snapshotError` 而不带 `snapshot` |

页面每次读快照都领递增代次，旧的读取晚到会被丢弃，10 秒自动轮询遇到还没回来的读取就跳过（写后刷新与切换机器仍作废旧读取）；写操作等不到回复时写明「请求已发出但响应超时，结果待确认，请刷新核对」，并立即重读核对。新建群聊、改名、邀请入群或退群的成功回执晚到时，若已发起其他操作，成功提示只记在原行，不覆盖后来操作的顶部结果或待确认提示。入参不合法一律 `invalid_input`（`effects: none`）；签发类动作在个人证书过期时由宿主回 `invalid_state`。

## 群内免扫码加好友

同一个群里、还不是直连好友的两个人（比如 A—B—C，只有 A↔B、B↔C 是好友）不用扫码，在群管理页点「加好友」即可互认成直连好友：

1. **收件公钥**：每台持群后端都有一把长期 X25519 收件密钥，公钥（连同本机 Coda 机器 ID `machineId`）放在自己的邻居快照 `neighbors.inboxPublicKey` 里，经群同步在邻居间传播；对方的公钥还没同步到时状态是「等待对方同步收件密钥」，不能申请。
2. **申请**：申请人签一份 `friend-chat/friend-invite-request`（带一次性收件公钥），用目标的收件公钥密封，以定向的 `friend-request` 群事件发进群日志。有效期不超过 24 小时，也不超过签申请的个人证书到期；同一人同一台机器在任一仍共享的群里已有在途申请时直接复用，不另发。中继（B）与聊天记录里只有密文，申请原件、一次性公钥、邀请凭据都不以明文出现；一次性私钥只存在申请人本机私密状态（`friend-add-secrets.json`，0600），结案即销毁。
3. **审批**：对方在页面「收到的好友申请」或成员行点「同意加好友」。页面先向本机后端 `friend-request-prepare` 取回刚复验过的申请原件（不改状态），再调客户端原生 `window.coda.sealFriendInvite({ machine, request })`：由客户端验申请人签名、在本机持有的网络管理凭据下发一次性邀请并封给申请人，凭据不经过页面与插件。页面拿到封套后用 `friend-request-approve` 提交给**同一台**后端，签发 `friend-invite` 群事件；封套 header 的 `issuerMachine` 须是这台后端的机器 ID，申请人也按对方邻居快照里的 `machineId` 核对。已签发过邀请、只是没记下状态的，再审批被拒、再提交给首次的结果，不另签。
   - 客户端没有 `sealFriendInvite`（旧版）：提示升级，不发任何写请求。
   - 这台设备没有网络管理凭据（`not_found`）：申请照旧保留，提示换到保存凭据的 Mac 或 iPhone 上打开同一申请并同意，那台同意同一个 `requestId` 即可；用户取消（`canceled`）同样保留申请；其他错误（`forbidden`、`invalid_input`、`service_unavailable`、`unsupported`）显示原因并刷新。
   - 「忽略」记为 `dismissed`，不再列出；与同意共用一把锁，已同意（`invited`、`settled`）的申请不会被别处的旧「忽略」覆盖。
4. **仲裁**：双方同时互相申请时，按个人公钥 ASCII 字典序，较小者签发邀请、较大者接入，只建一条通道，另一条记为 `superseded`。
5. **建链**：申请人收到邀请后在后台用稳定的 `linkId`（由对方公钥确定）调 Level 39 的 `accept`，再 `handshake` 互认；失败且未过期会重试（同一 `linkId` 一次只跑一条），重复接入幂等，撞上没认证对方的同名通道记为 `conflict`（不会拆别人的通道，可「重新发起」）。接入后申请按邀请到期时刻（从对方同意起约 24 小时）保留私钥与 `connecting`，到期前不放行重发。互认成功后两边都是直连好友，原中继 B 离线，A、C 也能直接同步。
6. **过期与重发**：申请在有效期与签申请证书的可验证窗口（到期后 300 秒容差）都过了就过期，两端同步结案，显示「申请已过期」，点「重新发起」即可（证书过期的续证后即可重发）；过期、取消、失败的申请与私钥都会清理。对方证书暂时过期的已有直连好友仍显示为好友，不再开放申请。

页面上每位非本人、未拉黑的现役成员显示其中一种状态：`friend` 已互为好友、`none` 可「加好友」、`no_inbox_key` 等收件密钥、`outgoing` 已发送申请、`incoming` 对方申请加你（可同意）、`invited` 已同意等对方连接、`connecting` 正在建立直连、`expired` 可重新发起、`conflict` 冲突（带原因，可重新发起）。

## 会话状态与 `unreachable`

| 情形 | 有本地消息 | 没有本地消息 |
| --- | --- | --- |
| 本机个人身份证书有效，对方可对话 | `active` | `active`（空会话，可直接发） |
| 解除好友、未互认、冲突、对方没绑个人身份 | `unreachable`，写明原因 | 不建（已建的撤下） |
| 证书过期或未生效 | `unreachable`，写明原因 | 不建（已建的撤下） |
| 换了个人身份、解绑了个人身份 | 原身份下的会话 `unreachable` | 不建 |

`unreachable` 的会话照旧能读历史；`post` 在发布之前就以 `invalid_state`（`effects: none`）拒绝。证书的有效期是 `from` 到 `until`（含两端）。证书生效、自然到期时 Accord 不推送变更，插件在还没到 `from` 时于 `from` 重读，在有效期内于越过 `until` 时重读，再算一轮。会话记录在启动时整份 `replace`（清掉上次运行留下的），之后只写变了的。

启动时的首次同步失败，插件撤下已登记的处理函数、服务与 watch，把错误交给宿主；之后的同步暂时失败则 5 秒起翻倍退避重试（封顶 60 秒），成功或停用时清掉。

## 头像

插件登记流式服务 `avatar`，路径 `ed25519/<64 位十六进制公钥>.png`，`GET`、`HEAD` 给由公钥确定性生成的 96×96 PNG 几何纹（长期缓存）；别的方法 `405`，路径不对或带查询串 `404`。会话参与者的 `avatar` 是指向它的指针。
