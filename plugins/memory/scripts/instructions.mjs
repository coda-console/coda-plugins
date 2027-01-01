// 会话开场指令（contributes.instructions）：会话所在环境的设置 memory.book 选了哪本记忆，就把它的地址和用法写给 Agent；没选时一个字节都不写。
const book = JSON.parse(process.env.CODA_PLUGIN_SETTINGS ?? '{}')['memory.book'];
if (book) {
  console.log([
    `这个环境选用了研究记忆 ${book}。memory_book_* 每次调用都带 target=${book}，不要省略。`,
    '开工前调 memory_book_wake，按 next 续读到 awake 为 true；返回 blocked 时先按 nap 提示压缩再重调。任何结果带 nap 时，立刻调 memory_book_nap 压缩，再做别的。',
    '只记已在默认分支或本次改动确定会合入的长期结论，用 memory_book_note 记成一行并附仓内出处。',
    '子 Agent 不写记忆（不调 note、nap、forget）。返回 forbidden 就跳过研究记忆，不重试，继续任务；其他错误按提示处理或转告用户。详见 Skill research-memory。',
  ].join('\n'));
}
