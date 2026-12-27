// 开工预计范围只用来解释差异。交接依据是主 Agent 核对过的挂载、项目与盘面，最终签署仍依据各仓的 memberReady。
import { canonical } from './deliver-lib.mjs';

const names = value => [...new Set((value ?? '').split(/[\s,，、]+/).filter(Boolean))];
const changed = m => m.disposition === 'ready' || m.disposition === 'blocked';
const describe = list => list.join('、') || '未指定';
export function development(env) {
  if (!['simple', 'develop'].includes(env.MODE)) throw new Error('环境开发模式须为 simple 或 develop');
  const executor = JSON.parse(env.EXECUTOR || 'null'), reviewer = JSON.parse(env.REVIEWER || 'null');
  return { mode: env.MODE, expected: names(env.EXPECTED), scope: [],
    agents: { ...env.MODE === 'develop' && executor ? { executor } : {}, ...reviewer ? { reviewer } : {} } };
}

export function selectScope(plan, members, note) {
  const selected = names(note), scope = [];
  if (!selected.length) return '请写本需求涉及的目录名，以空格分隔';
  for (const mount of selected) {
    const m = members.find(item => item.mount === mount);
    if (!m) return `冻结环境里没有目录 ${mount}`;
    if (m.disposition === 'blocked' || !['entry', 'unique'].includes(m.mapping))
      return `${mount} 无法交接（${m.reasons.join('、')}），先处理工作树或项目映射`;
    if (plan.mode === 'simple' && m.disposition !== 'ready') return `${mount} 没有净改动，请核对提交所在仓库`;
    scope.push({ mount, projectId: m.projectId, head: m.head });
  }
  plan.scope = scope;
}

const selected = (plan, m) => plan.scope.some(item => item.mount === m.mount && item.projectId === m.projectId && item.head === m.head);
export function handoffProblem(plan, m, ready, inputs) {
  if (!m || !selected(plan, m)) return '项目或提交未核对，请重新核对本次范围';
  if (m.baseRef && ready.base !== m.baseRef) return `${m.mount} 的目标分支应为 ${m.baseRef}`;
  if (plan.mode === 'simple' && ready.source !== 'simple') return '简易开发须交接本次工作树的提交';
  if (ready.source === 'simple' && (m.disposition !== 'ready' || ready.head !== m.head))
    return `${m.mount} 的交付提交与核对过的工作树不符`;
  for (const [key, value] of Object.entries(plan.agents)) {
    if (key === 'executor' && ready.source === 'simple') continue;
    if (canonical(inputs[key]) !== canonical(value)) return `${m.mount} 的 ${key} 与开工选择不符`;
  }
}

export function scopeSummary(plan, actual) {
  const added = actual.filter(name => !plan.expected.includes(name));
  return `预计目录：${describe(plan.expected)}。实际交付：${describe(actual)}。` +
    (plan.expected.length && added.length ? ` 新增：${describe(added)}。` : '');
}

export function developmentContext(plan, snapshot, runId) {
  const supervised = plan.mode === 'develop', members = snapshot.members;
  const lines = [`### ${supervised ? '监督' : '简易'}开发 · 本需求已开工一次`,
    `预计目录：${describe(plan.expected)}。当前有净改动：${describe(members.filter(m => m.disposition === 'ready').map(m => m.mount))}。`,
    '先核对差异与需求。遇到无关改动、归属不明或开工前尚未确认合入的工作，先向用户澄清，不得擅自提交、清理或推送。',
    '选「核对本次范围」，备注写本需求全部目录名（空格分隔，入口仓写 self）。新增仓或盘面提交变化时重新核对。成员不再 confirm，按项目复用已发起的运行，不重做已完成的改动。',
    '成员返工后，如原工作树仍有旧提交，核实无额外改动后快进至已评审提交再核对。不得强制重置。'];
  if (plan.initial?.length) lines.push(`首次扫描已有改动或阻塞：${describe(plan.initial)}。`);
  const merged = members.filter(m => m.disposition === 'already-merged');
  for (const [text, before] of [['开工前已合入且本次未改动', true], ['本交付已合并且没有新改动', false]]) {
    const mounts = merged.filter(m => Boolean(plan.baseline?.some(b => b.mount === m.mount && !b.changed)) === before).map(m => m.mount);
    if (mounts.length) lines.push(`${text}：${describe(mounts)}。无需登记这些旧提交，不要回退工作树。`);
  }
  if (!supervised) lines.push('直接在本环境各目标目录实现并提交，再核对本次范围。不要在入口仓替其他仓交改动。');
  else lines.push('先核对要派块的目录，在各仓的监督开发「需求进行中」派块，沿用开工所选执行者和评审者。未指定评审时按项目规则配置异厂评审。已有环境提交走精确交接，无需重复开发。');
  const ready = [];
  for (const m of members) {
    if (!selected(plan, m)) {
      if (changed(m) || plan.scope.some(item => item.mount === m.mount)) lines.push(`- ${m.mount} 尚未核对或已变化，不能交接。`);
      if (supervised && !['entry', 'unique'].includes(m.mapping)) lines.push(`- ${m.mount} 映射异常：${m.reasons.join('、')} ${m.candidates.map(c => c.name).join('、')}`);
      continue;
    }
    if (m.disposition === 'blocked' || !['entry', 'unique'].includes(m.mapping)) continue;
    if (m.disposition === 'ready') { ready.push(m); continue; }
    if (supervised) {
      const inputs = { delivery: runId, base: m.baseRef || '', ...plan.agents };
      lines.push(`- ${m.mount}：workflow_run(project=${JSON.stringify(m.projectId)}, workflow="develop", inputs=${JSON.stringify(inputs)}, message=本需求原文)，另给 inputs.title。`);
    }
  }
  return { lines, ready };
}
