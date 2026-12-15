// 每人使用完全相同的 key。正例依赖宿主分区，负例把别人的记录送回时必须拒绝。
const kind = 'hosted-isolated/note@1';
const ref = { kind, key: 'same' };

export async function activate(coda) {
  if (!(await coda.list(kind)).length) await coda.put(ref, { spec: {}, status: {} });

  async function note(ctx) {
    const principal = ctx.caller?.principal;
    if (principal?.hosted !== true || principal.owner !== false || !principal.subject)
      throw coda.error('forbidden', '缺少寄宿身份');
    const { spec } = await coda.get(ctx.record);
    if (spec.subject !== undefined && spec.subject !== principal.subject)
      throw coda.error('forbidden', '记录归属不符');
    return { subject: principal.subject, text: spec.text ?? '' };
  }

  coda.handle(kind, 'read', async (_, ctx) => (await note(ctx)).text);
  coda.handle(kind, 'write', async ({ text }, ctx) => {
    const { subject } = await note(ctx);
    await coda.put(ref, { spec: { subject, text }, status: {} });
    return text;
  });
}
