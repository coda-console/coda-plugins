// memberReady 的 ownerDecisions：项目检查报出的「留给用户本人决定的改动」（README「待交付」）。composer 与 review 两份内容相同。
const MAX_LINE = 200, MAX_PER_RUN = 20, MAX_ITEMS = 20, MAX_UNKNOWN = 5;

// 一个检查的结束输出：JSON 数组的字符串，每项一行非空文字。不合法返回原因（字符串），一项都不收。
function linesOf(value) {
  if (typeof value !== 'string') return '不是字符串';
  let lines;
  try { lines = JSON.parse(value); } catch { return '不是合法 JSON'; }
  if (!Array.isArray(lines)) return '不是数组';
  if (lines.length > MAX_PER_RUN) return `超过 ${MAX_PER_RUN} 项`;
  const bad = lines.findIndex(line => typeof line !== 'string' || !line || line.length > MAX_LINE || /[\r\n\u2028\u2029]/.test(line));
  return bad < 0 ? lines : `第 ${bad + 1} 项不是 ${MAX_LINE} 字以内的单行非空文字`;
}
const capped = (list, max, rest) => list.length > max ? [...list.slice(0, max - 1), rest(list.length - max + 1)] : list;

// runs：凭据里记的检查运行 { workflow, runId }；read(runId) 给出 { state, commit, outputs }，读不到是 null 或抛错。
// 读不到、没成功结束、查的不是 head、输出不合法都记进 unknown（说不清），不让这一步失败；没有 ownerDecisions 键的检查不参与。
export function ownerDecisions(head, runs, read) {
  const items = [], unknown = [];
  for (const { workflow, runId } of runs) {
    const doubt = why => unknown.push(`检查 ${workflow}（运行 ${runId}）：${why}`);
    let found = null;
    try { found = read(runId); } catch { /* 与读到 null 同样处理 */ }
    if (!found) doubt('读不到运行记录');
    else if (found.state !== 'succeeded') doubt(`运行没有成功结束（${found.state}）`);
    else if (found.commit !== head) doubt('运行检查的不是本次交付的提交');
    else if (found.outputs && Object.hasOwn(found.outputs, 'ownerDecisions')) {
      const lines = linesOf(found.outputs.ownerDecisions);
      if (typeof lines === 'string') doubt(`ownerDecisions ${lines}`);
      else items.push(...lines);
    }
  }
  return { head, items: capped(items, MAX_ITEMS, more => `另有 ${more} 项，见各检查的报告`),
    unknown: capped(unknown, MAX_UNKNOWN, more => `另有 ${more} 个检查说不清，见各检查的运行`) };
}
