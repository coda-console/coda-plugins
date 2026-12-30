// 输入框模式 /canon 的提示：开启（带现在的角色名单）与关闭（README「/canon 输入框模式」）。只说怎样分工；流程的规则写在流程自己的任务里。
const LABELS = { code: '写代码', verify: '调研／核验' };

export const MODE = 'canon/canon';
export const rolesOf = values => Array.isArray(values?.roles) ? values.roles.filter(row => row?.who?.agent) : [];

function line({ who, when }) {
  const options = who.options && Object.keys(who.options).length ? `options=${JSON.stringify(who.options)}` : null;
  const fields = [`agent=${who.agent}`, who.model && `model=${who.model}`, who.effort && `effort=${who.effort}`, who.mode && `mode=${who.mode}`, options];
  return `- ${fields.filter(Boolean).join(' ')}${when ? `：${when}` : ''}`;
}
const roster = roles => Object.entries(LABELS).map(([role, label]) => {
  const rows = roles.filter(row => row.role === role);
  return `\`${role}\`（${label}）：${rows.length ? `\n${rows.map(line).join('\n')}` : '未配置，沿用当前会话自身的 Agent 与模型。'}`;
}).join('\n');

export const on = roles => `用户为本会话开启了 Canon 模式，持续生效到收到关闭通知；用户的明确指示优先。

主会话负责界定问题、做关键决策、划分范围、审阅带回的结果。小范围的定向读取留在主会话，大段探索交给子会话，节省上下文。

日常调研、排查、复盘与本地探索直接在会话内轻量完成，无需启动工作流：
- 不改代码的调研与取证，用 Coda \`spawn\` 派给 \`verify\` 角色。任务独立写清背景、范围与返回要求：先结论，后路径、命令与实际输出。
- 代码改动或本地草稿，用 \`spawn\` 派给 \`code\` 角色，完成后跑改动相关的定向单测。
- 子会话做完的常规工作直接采用。结果缺证据或漏了范围，在原会话追问；执行失败就重试或换人。

需要把改动合入仓库目标分支时，发起 \`canon/develop\`（单仓）或 \`canon/deliver\`（多仓；跨多次交付先开 \`canon/intent\`）。发起时 \`message\` 写意图三段，机主确认的就是它，核验与批准都逐条对照：
- 为什么：现在有什么问题，要达到什么。
- 做成什么样：逐条编号，每条写在哪、看到什么。
- 不做、不动：这次明确不碰的。
实现方案留在对话里。开工后要改某一条，在处理卡或登记卡选「请机主改意图」。

流程内完成项目检查、单轮取证核验（自动复用 \`verify\` 角色）与合并前门禁。多仓成员 \`develop\` 返回 \`outcome="ready"\` 后，直接登记到 \`deliver\`，由机主在批准卡决定。

角色名单（\`spawn\` 时按任务选一行，传入 agent、model、effort、mode、options）：
${roster(roles)}`;

export const OFF = '用户关闭了 Canon 模式：角色分工与名单到此为止，之后按平常的方式与已有说明工作；进行中的流程照常走完。';
