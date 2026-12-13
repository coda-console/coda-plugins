# 浏览器表格导出

供持有授权任务的浏览器提供方在本机调用。当前包只含内部模块，未声明外部操作。
客户端只交已获准的结构化 JSON。提供方核验任务、实例和来源后，按任务、表和同一快照隔离页集合，再调用本函数。
它不读取网页、文件、账号或会话，不写盘、不记日志。后续由提供方接入协议操作、取消状态和会话取件，在交付前重新确认任务仍有效。

## 调用

```js
import { buildTableWorkbook } from './lib/table-workbook.mjs';

const result = await buildTableWorkbook([{
  tableId: 'sample_01', page: 1, pageCount: 1, truncated: false,
  headers: ['编号', '说明', '说明', '数量', '可用'],
  rows: [['0001234567890123456789', '中文🌐\n第二行', null, 12.5, true]],
}], { signal: new AbortController().signal });
```

- 每页只含示例六个字段。`tableId` 是 1–64 位 ASCII 字母、数字、下划线或连字符构成的不透明标识。页号和总页数为正整数，必须已知总页数。任何行、列、文本或页被裁剪都要标 `truncated: true`。
- 表头为字符串数组，允许空标题、同名列。按位置传等宽行，空位用 `null`，空字符串也显示为空格位。空行须保留所有占位。网页文本一律用字符串，换行用 LF。写入库会删除或 XML 会归一化的字符（含 CR、孤立代理项、非字符、U+FFFD、部分控制字符）会被拒绝。
- 仅明确类型的数据传 JSON 布尔或数值。数值须为零或正规有限数，绝对值小于 10¹⁵，按 15 位有效数字舍入后不变。编号和高精度值在转成 JSON 数字前就要保留为字符串。字符串不会转成公式、链接或日期。
- 一次传一张表的所有页。允许乱序，按 1 到 `pageCount` 输出，页内保序。相同页码仅接收内容一致的重试，不按行去重。表标识、总页数、表头（含顺序）必须一致。跨调用重试和任务持久化由提供方处理。
- 成功返回 `{ buffer, tableId, pageCount, rowCount, columnCount }`，其中 `buffer` 是单工作表「表格」的 XLSX Buffer，行数不含表头。可选 `signal` 是提供方的 AbortSignal，汇集前、开始写入前和压缩完成后检查，已开始的压缩可能运行至结束。失败只抛固定错误码，不返回部分文件。

## 限制和失败

导出的 `limits` 约束单次调用。最多 128 页、含重试 256 次提交，去重后最多 10,000 数据行、64 列、50,000 数据格（含空位），单格 32,767 个 UTF-16 码元。
所有表头和数据格逐个 JSON 编码后的 UTF-8 字节之和最多 2 MiB，含重试。成品最多 1 MiB。上游应在接收和缓存页面时也执行限额。

| error.code | 含义 |
| --- | --- |
| INVALID_INPUT、INVALID_PAGE、INVALID_HEADER、INVALID_ROW、INVALID_CELL、INVALID_TEXT、INVALID_NUMBER | 输入形状、文本或类型不符合约定 |
| NO_DATA | 无页，或完整集合中没有数据行 |
| TRUNCATED、MISSING_PAGE | 上游截断或缺页 |
| SOURCE_CHANGED、COLUMNS_CHANGED、PAGE_CONFLICT | 表或页数变化、表头变化、同页内容冲突 |
| LIMIT、WORKBOOK_LIMIT | 输入或汇集超限、成品超限 |
| CANCELLED、WRITE_FAILED | 取消、写入异常 |

## 验证

仓根运行 `npm ci`、`node scripts/install-plugins.mjs browser`、`node --test test/plugins/browser/table-workbook.test.mjs`。
两页合成输入见 [sample.mjs](../../test/plugins/browser/sample.mjs)。测试用独立的 read-excel-file 回读，并解包检查工作表、样式和关系。
