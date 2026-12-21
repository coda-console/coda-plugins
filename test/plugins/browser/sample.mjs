const source = {
  tableId: 'sample_01', pageCount: 2, truncated: false,
  headers: ['编号', '说明', '空列', '说明', '数量', '可用', '原文'],
};
const repeated = ['0001234567890123456789', '中文🌐\n第二行', null, '=1+2', 12.5, true, 'https://example.invalid/a?x=1&y=2'];

export const sample = [
  { ...source, page: 1, rows: [
    repeated,
    ['0007', '  café 東京  ', null, '+123', 0, false, '<标签> & "文字"'],
  ] },
  { ...source, page: 2, rows: [
    repeated,
    ['98765432109876543210', '-42', null, '@原文', -42, true, '=HYPERLINK("https://example.invalid/")'],
  ] },
];
