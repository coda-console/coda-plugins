# observe 客户端窗口写流验证

验证范围为 observe 0.7.1 和 [coda 3f9ee067ce](https://github.com/coda-console/coda/tree/3f9ee067cef7657d83404655ded56b36b6c33494/backend)。
[提案 §9.1 方案 (a)](https://github.com/coda-console/coda-env/blob/main/docs/proposals/observability-plugin.md) 在该版本受阻。以下路径只用于测试 HTTP 分派，尚无可供客户端使用的窗口流。

## 原生机主和受限身份

在上述 coda 版本的临时副本中，从 `backend/` 执行 `npm ci`。复用
`test/signed-forward.test.mjs` 的 `world`，用真实 HTTP 入口及测试密钥签名，模拟已识别的连接身份和流分派终点。
以下实验的验收断言应当判红。请求体只需一帧空对象，拒绝发生在读取窗口内容之前。

```sh
sed '/^const ok =/,$d' test/signed-forward.test.mjs > test/observe-probe.test.mjs
cat >> test/observe-probe.test.mjs <<'JS'
test.transport('only the signed owner reaches the window stream', async t => {
  const w = await world(t), path = '/v1/records/observe/inbox@1/local/streams/window', body = '{}\n';
  CALLERS.visitor = { friend: true, friendClient: true, device: 'visiting' };
  w.service.protocolCalls = {
    spaces: new Set(), coreOrigin: () => false, friendIngress: () => null,
    open: async (record, name, { caller }) => {
      console.log('open', caller);
      return new Response('ok');
    }
  };
  const accepted = [];
  for (const [who, as, proof] of [
    ['owner', 'client', w.sign('POST', path, body)],
    ['restricted', 'client', w.sign('POST', path, body, { key: w.guest })],
    ['visitor', 'visitor'], ['friend', 'friend'], ['unsigned', 'client'], ['paired', 'device']
  ]) {
    const res = await w.ask('POST', path, { body, as, proof });
    console.log(who, res.status, res.body.error?.code);
    if (res.status === 200) accepted.push(who);
  }
  assert.deepEqual(accepted, ['owner']);
});
JS
TMPDIR=/tmp node test/runner.mjs test/observe-probe.test.mjs
```

| 身份 | HTTP 结果 |
| --- | --- |
| 机主签名、受限用户签名 | 403 `proof_scope_mismatch` |
| 访客、未绑定好友 | 404 `not_found` |
| 空间客户端无签名 | 401 `proof_invalid` |
| 仅配对设备 | 200，模拟的 `open` 收到 `{ device: 'phone', role: 'client' }` |

200 只证明进入分派。已绑定好友还受 `src/transport/record-streams.mjs:38` 的 `friendStreams` 白名单限制，见 `test/plugin-streams.test.mjs` 的 `a friend bound now opens` 用例。

- `src/components/protocols/types.mjs:34` 规定写流只收 POST。已锚定机器要求空间客户端带人证，但 `src/transport/http.mjs:505–509,556–562,679–683` 在分派前拒绝携带人证的流式 POST。
- `src/components/network/record-directory-host.mjs:68–76` 验证目录同步条目。`src/components/protocols/calls.mjs:317–327` 查找持有记录，`src/components/plugins/plugin-host.mjs:830–842` 把 caller 交给插件。这条路径没有把已验证的机主身份交给窗口处理器。

## 单帧大小

在本仓根目录安装依赖后执行。用 1,000 个机器别名、10 个轮询类型组成 10,000 条计数和对应清单，验证现有格式能否保证单窗装入一帧。

```sh
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { readFrames } from '@coda-console/protocol/frames';
import { parseCatalog, parseWindow, expand, parseManifest } from './plugins/observe/lib/inbox.mjs';

const end = Date.now(), start = end - 60000, who = { node: 'n1', producer: 'client' };
const machine = Array.from({ length: 1000 }, (_, i) => 'm' + (i + 1));
const kind = Array.from({ length: 10 }, (_, i) => 'k' + i);
const name = 'changes_polls_total';
const catalog = { from: start, version: 1, metrics: [
  { name, type: 'counter', unit: 'polls', help: 'Polls', labels: { machine, kind } }
] };
const samples = machine.flatMap(m => kind.map(k => ({ metric: name, labels: { machine: m, kind: k }, value: 0 })));
const report = { catalog, window: { start, end }, samples, manifest: samples };
const ctx = { catalog: parseCatalog(catalog), window: parseWindow(report.window, catalog, end), samples };
assert.equal(expand(ctx, who).groups.length, 10000);
assert.equal(parseManifest(report.manifest, ctx, who).length, 10000);
const read = line => readFrames(new Response(line + '\n').body).next();
const bytes = JSON.stringify(report);
console.log(Buffer.byteLength(bytes));
await assert.rejects(read(bytes), { code: 'too_large' });
const frame = n => JSON.stringify({ x: 'a'.repeat(n - 8) });
assert.equal((await read(frame(1048576))).done, false);
await assert.rejects(read(frame(1048577)), { code: 'too_large' });
JS
```

紧凑 JSON 为 1,665,049 字节，尚未加节点标识和信封。客户端枚举规模尚未确定，此例给出超限反例。默认 `readFrames` 接受 1,048,576 字节，超过一字节报 `too_large`，换行不计入帧长。

继续方案 (a) 需要宿主对有大小限制的写入完整读体验签，向持有端提供可核验的同空间机主身份，并约定完整信封的字节预算和超限回执。另一选择是提案 (b)，由宿主允许插件显式声明原生机主可调用的操作。
