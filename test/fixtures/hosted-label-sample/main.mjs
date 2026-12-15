import { createHash } from 'node:crypto';

const DATASET = 'hosted-label-sample/dataset@1';
const MARK = 'hosted-label-sample/mark@1';
const items = [
  { itemId: 'rain', text: '“出门记得带伞，下午有雨。”提到了天气吗？' },
  { itemId: 'book', text: '“我把书还给了图书馆。”提到了天气吗？' },
];

// 两个字符串的数组，JSON.stringify 即为其 JCS 编码。
const markKey = (subject, itemId) => createHash('sha256').update(JSON.stringify([subject, itemId])).digest('hex');

export async function activate(coda) {
  const dataset = await coda.put({ kind: DATASET, key: 'public' }, { spec: { title: '共同题面', items }, status: {} });
  coda.views.register('labels', { open() {} });

  function subjectOf(ctx, expected) {
    ctx.signal.throwIfAborted();
    const { subject, owner, hosted } = ctx.caller?.principal ?? {};
    if (ctx.record.id !== dataset.id || typeof subject !== 'string' || !/^ed25519:[0-9a-f]{64}$/.test(subject)
      || !(owner === true && hosted === undefined || owner === false && hosted === true)
      || (expected !== undefined && subject !== expected))
      throw coda.error('forbidden', '需要机主或寄宿者身份');
    return subject;
  }

  coda.handle(DATASET, 'my-tasks', async (input, ctx) => {
    const subject = subjectOf(ctx);
    if (Object.keys(input).length) throw coda.error('invalid_input', '查询不接受参数');
    const marks = await coda.list(MARK, { scope: 'local' });
    subjectOf(ctx, subject);
    return { items: items.map(({ itemId, text }) => {
      const key = markKey(subject, itemId);
      const mark = marks.find(row => row.key === key);
      if (mark && (mark.spec.subject !== subject || mark.spec.itemId !== itemId))
        throw coda.error('forbidden', '标注归属不符');
      return { itemId, text, label: mark?.spec.label ?? null };
    }) };
  });

  coda.handle(DATASET, 'set-label', async (input, ctx) => {
    const subject = subjectOf(ctx);
    const { itemId, label } = input;
    const current = await coda.get({ kind: DATASET, id: dataset.id });
    if (Object.keys(input).length !== 2 || !['yes', 'no'].includes(label)
      || !current.spec.items.some(item => item.itemId === itemId))
      throw coda.error('invalid_input', '题目或标注无效');
    subjectOf(ctx, subject);
    await coda.put({ kind: MARK, key: markKey(subject, itemId) }, { spec: { subject, itemId, label }, status: {} });
    return { itemId, label };
  });
}
