// 选核验者，依次看：发起时选的；会话链上 /canon 模式的「调研／核验」角色；核验组合里最具体的一行（`*`、agent、agent|model、agent|model|effort，各级都要等于作者的，作者的 Agent 按实现 ID 认）；角色模板第一套里的「调研／核验」。都没有是 null。
// 角色有几行时优先与作者不同 Agent 或不同模型的，没有就用第一行。
export function pickReviewer({ picked, modeRoles = [], reviewers = {}, templates = [], impl, session }) {
  if (picked?.agent) return picked;
  const own = [session?.agent, impl].filter(Boolean);
  const verifier = rows => {
    const found = (Array.isArray(rows) ? rows : []).filter(row => row?.role === 'verify' && row.who?.agent).map(({ who }) => who);
    return found.find(who => own.length && !own.includes(who.agent) || who.model && session?.model && who.model !== session.model) ?? found[0];
  };
  const level = key => key === '*' ? 0 : key.split('|').length;
  const row = Object.keys(reviewers ?? {}).filter(key => {
    const [agent, model, effort] = key.split('|');
    return reviewers[key]?.agent && (key === '*' || agent === impl && (!model || model === session?.model) && (!effort || effort === session?.effort));
  }).sort((a, b) => level(b) - level(a))[0];
  const rows = Array.isArray(templates) ? templates : [], first = rows.find(row => typeof row?.template === 'string' && row.template.trim())?.template;
  return verifier(modeRoles) ?? reviewers?.[row] ?? verifier(rows.filter(row => first && row?.template === first)) ?? null;
}
