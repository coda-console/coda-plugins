// 卡片与汇总里的顶层 GFM 折叠块（coda-client 卡片只认 0 缩进、前后有空行的顶层 <details>）。composer 与 review 各有一份逐字相同的 details.mjs：两个插件各自独立发布 npm，不能跨插件导入。
// 围栏代码块（``` / ~~~）与行内反引号 span 之外，正文里字面的 <details、</details 把 < 转成 &lt;，免得内容里偶然出现的标签提前闭合或另开折叠；代码里原样保留。
// 反引号围栏的信息字符串不能含反引号（「```示例```」是行内代码，不是围栏）。
const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;

// 行内代码之外的 <details、</details 转义。线性扫描：反斜杠连同后一个字符一起吃掉（转义的反引号不开 span）；
// 反引号串在当前块（scan 切到空行、ATX 标题行与行首 details 标签行为止）里找等长的闭合串，找不到就是普通字符；span 里原样保留。
// 先一遍扫出块里所有反引号串，按长度分组记下起点；配对时从该长度组的指针往后取下一个，指针只前进，整块严格 O(N)。
function escapeInline(text) {
  const runs = {};
  for (const run of text.matchAll(/`+/g)) (runs[run[0].length] ??= { at: [], next: 0 }).at.push(run.index);
  let out = '', i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') { out += text.slice(i, i + 2); i += 2; continue; }
    if (c === '<' && /^<\/?details/i.test(text.slice(i, i + 10))) { out += '&lt;'; i++; continue; }
    if (c !== '`') { out += c; i++; continue; }
    let n = 1;
    while (text[i + n] === '`') n++;
    const group = runs[n];
    while (group && group.next < group.at.length && group.at[group.next] < i + n) group.next++;
    const end = group && group.next < group.at.length ? group.at[group.next] + n : i + n;
    out += text.slice(i, end);
    i = end;
  }
  return out;
}

// 围栏之外的行按块切开：空行、ATX 标题行与行首的 <details / </details 行都是块边界，后两者自成一块，行内代码不跨块配对。
// 行首标签行单独成块，前后行的反引号就包不住它，coda-client 渲染时它一定是真标签，必须转义。
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|\r?$)/;
const DETAILS_TAG = /^ {0,3}<\/?details(?:[\s>]|$)/i;
function scan(text) {
  const out = [];
  let fence = '', plain = [];
  const flush = () => {
    if (plain.length) out.push(escapeInline(plain.join('\n')));
    plain = [];
  };
  for (const line of String(text ?? '').split('\n')) {
    const mark = FENCE.exec(line)?.[1];
    if (fence) {
      out.push(line);
      if (mark && mark[0] === fence[0] && mark.length >= fence.length && /^[ \t]*\r?$/.test(line.slice(line.indexOf(mark) + mark.length))) fence = '';
    } else if (mark) {
      flush();
      out.push(line);
      fence = mark;
    } else if (!line.trim()) {
      flush();
      out.push(line);
    } else if (HEADING.test(line) || DETAILS_TAG.test(line)) {
      flush();
      out.push(escapeInline(line));
    } else plain.push(line);
  }
  flush();
  return { text: out.join('\n'), fence };
}

// 自由文本结束时还有没闭合的围栏，补一行闭合围栏：免得它吞掉后面拼上来的 <details> 或外层 </details>。
export const closeFences = text => { const { fence } = scan(text); return fence ? `${text}\n${fence}` : String(text ?? ''); };

export function escapeDetails(text) {
  const { text: escaped, fence } = scan(text);
  return fence ? `${escaped}\n${fence}` : escaped;
}

export const detailsBlock = (summary, body) =>
  `<details>\n<summary>${String(summary ?? '').replace(/\s+/g, run => /[\r\n]/.test(run) ? ' ' : run).trim().replace(/</g, '&lt;')}</summary>\n\n${escapeDetails(body).trim()}\n\n</details>`;
