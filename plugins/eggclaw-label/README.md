# 小蛋标注

仅在持有机 A 的私有工作环境中使用，要求 Coda Level 76 和经审核的 `shared-v1` 快照。侧栏 `labels` 展示两道固定样题，点击「是」或「否」即可保存，再选会覆盖本人这道题的上次答案。

- `my-tasks({})` 只读，返回 `{items:[{itemId,text,label}]}`。未答为 `null`，已答为 `"yes"` 或 `"no"`。
- `set-label({itemId,label})` 只接受已知题号和 `"yes"`、`"no"`，返回 `{itemId,label}`。

模块激活时用 `public` 键写入唯一的 `eggclaw-label/dataset@1` 题面。机主和寄宿者各用宿主核验的 `ctx.caller.principal.subject`，写入前再次核对。个人答案由模块在本地按 `SHA256(JCS([subject,itemId]))` 的小写十六进制键匹配 `eggclaw-label/mark@1`，不缓存。该记录没有读权限组、操作或会话授权。宿主负责隔离模块内部记录接口与页面、会话入口，并在提交时复核授权。

## 样板配方

正式发布后可将以下内容放入配方根目录的 `.coda/work-environment.json`。不设外部记录槽位，物化后的环境为 `allowedOperations: []`。机主在 A 上批准并绑定席位。

```json
{
  "schemaVersion": 1,
  "name": "小蛋标注",
  "minimumIsolation": "app-sealed",
  "selectionMode": "preset",
  "presets": [{ "presetId": "labeler", "title": "标注助手" }],
  "defaultPresetId": "labeler",
  "plugins": [{
    "plugin": "eggclaw-label",
    "source": { "kind": "npm", "package": "@coda-console/eggclaw-label", "version": "0.1.0" },
    "grants": [
      { "protocol": "eggclaw-label/dataset@1", "operation": "my-tasks" },
      { "protocol": "eggclaw-label/dataset@1", "operation": "set-label" }
    ]
  }]
}
```

## 首发和审核

维护者通过 `npm-admin` 的 `mode=bootstrap`、`package=@coda-console/eggclaw-label` 配置信任发布。只接受正式版本的 registry integrity，不能用占位版。B12 审核时对包含 integrity 的完整 npm source 计算 `sourceDigest = hex(SHA256(UTF8(JCS(source))))`。如用已审核合入的 Git 来源，锁定仓库、插件路径和完整合入提交，单独审核和计算摘要。

审核范围仅含上述两项操作、`publicKinds: ["eggclaw-label/dataset@1"]`、`views: ["labels"]`、`streams: []`、`services: []`。插件不使用外部协议、密文、命令或网络服务。
