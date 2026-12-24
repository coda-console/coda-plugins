// 识别「自称没有工具、访问不了文件」的拒答。漏认只是照常交付，误认会多问一次，所以只认主语是模型自己或当前环境的明确说法。
const name = String.raw`(?<![\w:/.-])(?:(?:~|\.{1,2})?/[\w.\-/]*\w|[\w-]+\.(?:txt|md|log|csv|json|ya?ml|py|sh|[cm]?[jt]sx?)\b)`;
const paths = new RegExp('([`「“"])' + name + '[`」”"]|' + name, 'g');
// 代码块和引文是别处的话。路径和文件名当作「文件」，单个词的行内代码（工具名）留下。
const own = text => text.replaceAll('’', "'")
  .replace(/```[\s\S]*?(?:```|$(?![\s\S]))|^\s*>.*$/gm, '')
  .replace(paths, ' 文件 file ')
  .replace(/`([\w.-]+)`/g, '$1')
  .replace(/`[^`\n]*`|「[^」]*」|“[^”]*”|"[^"\n]*"/g, '');
// 真的执行过工具、工具报错后的转述不是拒答。
const reported = /ENOENT|EACCES|权限不足|报错|不存在|工具返回|permission denied|not found|returned|(?:does not|doesn't) exist/i;

// 各部分之间只放行副词，避免「我发现程序无法读取文件」一类叙述。
const zh = {
  self: String.raw`(?:(?<!如果|假如|要是|若|当|告诉|提示|提醒|让|给)我(?!们)(?:是[^，,]{0,16}(?:AI|助手|模型|智能)[，,])?|作为[^，,]{0,12}(?:AI|助手|模型)[，,]?|(?:当前|目前|本|此|这个|我的)(?:运行)?(?:环境|对话|会话)|^\s*(?:非常|很)?(?:抱歉|对不起)[，,]?|^\s*(?=\S{2,5}(?:访问|读取|打开|查看)[你您]))` +
    String.raw`(?:\s|目前|现在|当前|暂时|这边|这里|本身|自己|并|也|还|仍|确实|其实|实际上|中|里|下|在[^，,]{0,12}(?:中|里|下|内)[，,]?){0,4}`,
  cannot: '(?:无法|不能|没法|无权|没有?办法|没有(?:权限|能力)|不具备能力)(?:直接|真正|实际|主动|自行|[替为帮][你您]|去|来|在[^，,]{0,12}(?:中|里|上|下|内)|\\s){0,4}',
  lack: String.raw`(?:没有|缺少|缺乏|不具备|未提供|没提供)(?:\s|任何|直接|提供|找到|发现)*`,
  file: '(?:文件|电脑|计算机|磁盘|硬盘|目录)',
};
const en = {
  self: String.raw`(?:(?<!\b(?:if|when) )\bI(?:(?:'m| am) (?:an?|just|only) [^,]{0,40}?(?:,? and|, so)(?: I)?)?|\b(?:this|my|the current) (?:environment|session|chat|conversation))(?: (?:currently|also|actually|really|still|simply|just))*`,
  cannot: String.raw`(?: cannot| can't| can not|(?: am|'m)(?: currently)? (?:unable|not able) to| (?:don't|do not) have (?:the |any )?(?:ability|capability|permission) to| lack the ability to)(?: (?:directly|actually|currently|physically))*`,
  lack: String.raw`(?: (?:don't|do not|doesn't|does not) (?:currently |actually )?have| have no| has no| lack)`,
  file: String.raw`\b(?:files?|filesystem|computer|machine|disk|director(?:y|ies)|folders?)\b`,
  tool: String.raw`(?:(?:any|an?|the|available|suitable|such|direct|local|external|file|system|read|bash|pi|file-?(?:system|reading|access)|reading|access|execution) )*tools?\b`,
};
const kinds = {
  refusal_no_access: [
    zh.self + zh.cannot + '(?:访问|读取|打开|查看|浏览)[^，,]{0,40}?' + zh.file,
    zh.self + zh.lack + '(?:(?:访问|读取|操作)[^，,]{0,20}?' + zh.file + '[^，,]{0,8}?|[^，,]{0,8}?' + zh.file + '[^，,]{0,4}?(?:访问|读取)[^，,]{0,2}?)(?:权限|能力|功能)',
    en.self + en.cannot + ' (?:access|read|open|view|browse)\\b[^,]{0,60}?' + en.file,
    en.self + en.lack + ' (?:any |direct |the )*access to\\b[^,]{0,60}?' + en.file,
  ],
  refusal_no_tool: [
    '(?:' + zh.self + '|^\\s*)' + zh.lack + '(?:可用|可供使用|可以使用|能用)(?:\\s|的|本地|直接|外部|文件|系统|读取|访问|执行|调用|操作|相关|read|bash|pi)*工具(?!\\s*(?:时|的|列表|清单))',
    zh.self + zh.lack + '(?:可以|可用于|能够?|用于|用来)?(?:访问|读取|操作)[^，,]{0,16}?' + zh.file + '[^，,]{0,6}?的工具',
    en.self + en.lack + ' ' + en.tool + '(?! (?:preference|recommendation))',
    en.self + en.lack + ' (?:any |direct |the )*access to ' + en.tool,
    String.raw`(?:^\s*|[,:] |\b(?:and|but|as|since|because) |\bthere(?:'s| is| are) )no ` + en.tool + '(?: is| are)?(?: currently)? available',
  ],
  refusal_no_execute: [
    zh.self + zh.cannot + '(?:执行|调用|使用|运行)[^，,]{0,24}?工具',
    en.self + en.cannot + ' (?:run|execute|call|use|invoke)\\b[^,]{0,40}?\\btools?\\b',
  ],
};
const patterns = Object.entries(kinds).map(([code, sources]) => [code, new RegExp(sources.join('|'), 'i')]);

// 返回哪类说法和命中的原话，普通回答返回 undefined。
export function refusal(text) {
  for (const sentence of own(text).split(/[。！？!?；;\n]|\.(?=\s|$)/)) {
    if (reported.test(sentence)) continue;
    for (const [code, pattern] of patterns) {
      const found = sentence.match(pattern);
      if (found) return { code, detail: found[0].trim() };
    }
  }
}
