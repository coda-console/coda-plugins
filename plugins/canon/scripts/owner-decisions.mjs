// 这次改动要不要本人批准：把目标分支保护检查（approval）与待验提交上的检查（check、premerge）各子运行的结束输出汇成一个结论。纯函数，读运行由调用方给。
// 只归 canon 自己维护：与 composer、review 的同名文件写法不同，不在 check-plugins.mjs 的逐字核对清单里。
const MAX_LINE = 200, MAX_ITEMS = 20, MAX_UNKNOWN = 5;
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
// 理由写在卡上的一行里：换行、控制字符与改变显示方向的字符换成空格，至多 200 字（JS 字符串长度，不切开代理对）。
const cut = text => text.length > MAX_LINE ? `${text.slice(0, MAX_LINE - 1).replace(/[\ud800-\udbff]$/, '')}…` : text;
const oneLine = text => cut(text.replace(/[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, ' ').replace(/ {2,}/g, ' ').trim());
const capped = (list, max, rest) => list.length > max ? [...list.slice(0, max - 1), rest(list.length - max + 1)] : list;
const parsed = text => { try { return JSON.parse(text); } catch { return undefined; } };

// 一个键的值 → { items, bad }：没有这个键与空数组是没有理由；JSON 数组逐项收，不是文字或空白的记进 bad。
// approvalReason（plain）空串也是没有理由，其他文字整段算一条；ownerDecisions 只认 JSON 数组，空串不是合法 JSON，算说不清。
function reasonsOf(value, plain) {
  if (value === undefined || plain && value === '') return { items: [], bad: '' };
  if (typeof value !== 'string') return { items: [], bad: '不是字符串' };
  const list = parsed(value);
  if (!Array.isArray(list)) {
    const line = plain ? oneLine(value) : '';
    return line ? { items: [line], bad: '' } : { items: [], bad: plain ? '只有空白' : list === undefined ? '不是合法 JSON' : '不是 JSON 字符串数组' };
  }
  const lines = list.map(item => typeof item === 'string' ? oneLine(item) : ''), at = lines.indexOf('');
  return { items: lines.filter(Boolean), bad: at < 0 ? '' : `第 ${at + 1} 项不是非空文字` };
}

// approval、check、premerge 是 run-workflows 给的 runs（{ workflow, runId, state, outputs }），没有是 null。
// approval 整批没有成功时 approvalFailed 为真、approvalError 是原因，approval 给这一批已经发起的子运行（没有 outputs，从运行记录读）：整批记成说不清，成功的那几条给出的理由照收。
// approval 的运行须在目标分支的 baseSha 上、拿到的输入 base 与 head 就是这两个提交，并写出结论；另两批须在待验提交 head 上，可以不写结论。三批的运行都得有 outputs 这个对象：没声明结束输出的流程是 {}，整个没有的是说不清。
// 至少要有一条 approval 是仓里自己的流程（plugin 为 null）：插件也能加入这个挂点，它们给的理由照收，但不能代替仓里的保护检查。
// read(runId) 给出 { state, plugin, commit, inputs, outputs }，读不到是 null 或抛错。
// items 是要本人批准的理由，unknown 是说不清的地方；两样都空才是「没有理由要拦」。
export function ownerDecisions({ base, baseSha, head, approval, check, premerge, approvalFailed = false, approvalError = '' }, read) {
  const items = [], unknown = [];
  const notGuarded = () => oneLine(`目标分支 ${base}（${baseSha.slice(0, 12)}）没有配置仓内加入 approval 的保护检查流程，说不清哪些改动要你批准`);
  let foreign = 0;
  if (approvalFailed || !Array.isArray(approval)) unknown.push(oneLine(`目标分支的保护检查（approval）没有成功${approvalError ? `：${approvalError}` : ''}`));
  else if (!approval.length) unknown.push(notGuarded());
  if (!Array.isArray(check)) unknown.push('读不到项目检查（check）的运行');
  if (!Array.isArray(premerge)) unknown.push('读不到合并前检查（premerge）的运行');
  for (const [runs, commit, where] of [[approval, baseSha, '目标分支的提交'], [check, head, '待合并的提交'], [premerge, head, '待合并的提交']]) for (const run of Array.isArray(runs) ? runs : []) {
    const doubt = why => unknown.push(oneLine(`检查 ${run?.workflow}（运行 ${run?.runId}）：${why}`));
    let found = null;
    // 提交号只在运行记录里有，所以每条都读；outputs 优先用批次自带的。
    try { found = read(run.runId); } catch { /* 与读到 null 同样处理 */ }
    const state = found?.state ?? run?.state, outputs = isObject(run?.outputs) ? run.outputs : isObject(found?.outputs) ? found.outputs : null;
    if (!outputs) doubt('缺少结束输出 outputs');
    // 已给出的理由照收：别的地方说不清，不抵消它。
    for (const [key, plain] of outputs ? [['approvalReason', true], ['ownerDecisions', false]] : []) {
      const { items: lines, bad } = reasonsOf(outputs[key], plain);
      items.push(...lines);
      if (bad) doubt(`${key} ${bad}`);
    }
    if (runs === approval) {
      if (found && found.plugin !== null) foreign++;
      // 宿主把没声明结束输出的流程投影成 {}：这不是「没有理由」。
      if (outputs && !Object.hasOwn(outputs, 'approvalReason') && !Object.hasOwn(outputs, 'ownerDecisions')) doubt('缺少 approvalReason 结束输出');
    }
    if (!found) doubt('读不到运行记录，核对不了它查的是哪个提交');
    else if (state !== 'succeeded' || run.state && run.state !== 'succeeded') doubt(`运行没有成功结束（${state !== 'succeeded' ? state : run.state}）`);
    else if (found.commit !== commit) doubt(`运行检查的不是${where} ${commit.slice(0, 12)}`);
    else if (runs === approval && found.inputs?.base !== baseSha) doubt('运行拿到的输入 base 不是目标分支的提交');
    else if (runs === approval && found.inputs?.head !== head) doubt('运行拿到的输入 head 不是待合并的提交');
  }
  if (!approvalFailed && approval?.length && foreign === approval.length) unknown.push(notGuarded());
  return { base: baseSha, head, items: capped([...new Set(items)], MAX_ITEMS, more => `另有 ${more} 项，见各检查的运行`),
    unknown: capped([...new Set(unknown)], MAX_UNKNOWN, more => `另有 ${more} 处说不清，见各检查的运行`) };
}
