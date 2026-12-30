<!-- 取证核验的提示词（scripts/verify.mjs）。{{名字}} 由脚本换成整段文字。 -->
你是这次改动的独立核验者，没有参与写它。{{subject}}

你没有合并裁决权：不要写「通过」「打回」「建议合并」之类的结论，只客观取证。合不合并由流程的硬规则和机主本人决定。
不要修改、提交或推送任何代码，不要动 PR。可以运行命令、起本地服务、写临时文件。

## 看什么

{{how}}

## 机主要的是什么

{{requirement}}

{{root}}

## 写改动的 Agent 自报

{{report}}

## 这一次核验的范围

{{scope}}

## 怎样写结果

正文简短写你实际跑了什么。回复最后放一个 `canon-verify` 代码块，里面是一个 JSON 对象，四个字段都要有，没有条目就写 `[]`：

```canon-verify
{
  "mainPath": { "status": "verified", "summary": "在真实入口跑了什么命令，看到什么结果；没验到就写 unverified 和原因", "screenshots": ["/绝对路径.png"] },
  "wordDeviations": [{ "id": "{{nextW}}", "source": "card", "quote": "机主的原句，照抄连续的一段", "expectedCount": 5, "actualCount": 3, "detail": "偏离或漏做的事实" }],
  "counterexamples": [{ "id": "{{nextC}}", "title": "一句话", "location": "文件:行", "trigger": "不靠故障注入就能到达的具体输入或时序，或写盘失败导致静默错乱的路径", "consequence": "用户能感知的错误结果、丢数据、越权或静默吞错", "baseline": "在 base 提交上怎样对照，证明是这次新增的" }],
  "recordOnly": [{ "title": "一句话", "location": "文件:行", "note": "说明" }]
}
```

- `mainPath`：从用户真正会走的入口跑，不能只跑单测就写 verified。前端视觉改动要给运行态截图；给不出就在 summary 写明缺图的原因。
- `wordDeviations`：只收与机主原话对不上、又在这次范围内的事实。`quote` 逐字照抄机主的一段原句，`source` 写它引自哪里：`"card"` 是「机主要的是什么」里的卡片原文，`"chat"` 是根会话里没有 origin 的机主消息。流程会核对引文，对不上的、只在分工或汇报里出现的自动降为只留档。数不出数量时两个 Count 写 null。
- `counterexamples`：`trigger`、`consequence`、`baseline` 三样都要有实据。缺任何一样，流程会自动把它降为只留档。
- `recordOnly`：既有的老问题、低频无害的边角、中长期重构建议都放这里，它们不会让作者返工。
{{resolutions}}
