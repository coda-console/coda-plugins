// 卡片与汇总里的顶层 GFM 折叠块（coda-client 卡片只认 0 缩进、前后有空行的顶层 <details>）。
// 围栏代码块（``` / ~~~）与行内反引号 span 之外，正文里字面的 <details、</details 把 < 转成 &lt;，免得内容里偶然出现的标签提前闭合或另开折叠；代码里原样保留。
// 反引号围栏的信息字符串不能含反引号（「```示例```」是行内代码，不是围栏）。
const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;

// 行内代码之外的 <details、</details 转义。线性扫描：反斜杠连同后一个字符一起吃掉（转义的反引号不开 span）；
// 反引号串在当前段落（到空行为止）里找等长的闭合串，找不到就是普通字符；span 里原样保留。
function escapeInline(text) {
  let out = '', i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') { out += text.slice(i, i + 2); i += 2; continue; }
    if (c === '<' && /^<\/?details/i.test(text.slice(i, i + 10))) { out += '&lt;'; i++; continue; }
    if (c !== '`') { out += c; i++; continue; }
    let n = 1;
    while (text[i + n] === '`') n++;
    const blank = /\n[^\S\n]*\n/.exec(text.slice(i + n)), limit = blank ? i + n + blank.index : text.length;
    let end = -1;
    for (let j = i + n; j < limit;) {
      if (text[j] !== '`') { j++; continue; }
      let m = 1;
      while (text[j + m] === '`') m++;
      if (m === n) { end = j + m; break; }
      j += m;
    }
    if (end < 0) end = i + n;
    out += text.slice(i, end);
    i = end;
  }
  return out;
}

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
      if (mark && mark[0] === fence[0] && mark.length >= fence.length && !line.slice(line.indexOf(mark) + mark.length).trim()) fence = '';
    } else if (mark) {
      flush();
      out.push(line);
      fence = mark;
    } else plain.push(line);
  }
  flush();
  return { text: out.join('\n'), fence };
}

// 自由文本结束时还有没闭合的围栏，补一行闭合围栏：免得它吞掉后面拼上来的 <details> 或外层 </details>。
export const closeFence = text => { const { fence } = scan(text); return fence ? `${text}\n${fence}` : String(text ?? ''); };

export function escapeDetails(text) {
  const { text: escaped, fence } = scan(text);
  return fence ? `${escaped}\n${fence}` : escaped;
}

export const detailsBlock = (summary, body) =>
  `<details>\n<summary>${String(summary ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim().replace(/</g, '&lt;')}</summary>\n\n${escapeDetails(body).trim()}\n\n</details>`;
