export function harnessRegistration(harnesses) {
  const list = Array.isArray(harnesses) ? harnesses : harnesses && typeof harnesses === 'object'
    ? Object.entries(harnesses).map(([name, registered]) => ({ name, registered })) : [];
  return list.length ? list.map(entry => typeof entry === 'string' ? `${entry}：已登记`
    : `${entry.name ?? entry.id ?? 'harness'}：${entry.registered === false ? '未登记' : '已登记'}`).join('、') : '未知';
}
