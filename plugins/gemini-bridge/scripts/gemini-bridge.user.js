// ==UserScript==
// @name         Coda Gemini Bridge
// @namespace    https://github.com/coda-console/coda-plugins
// @version      0.2.20
// @description  将本人开启的 Gemini 临时对话连接到本机 Coda。可为当前账号开启自动连接，长文本会在发送消息前上传给 Google，可能消耗附件额度。
// @license      MIT
// @match        https://gemini.google.com/*
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        unsafeWindow
// @connect      127.0.0.1
// @run-at       document-start
// ==/UserScript==

(() => {
  'use strict';
  if (window.top !== window || location.origin !== 'https://gemini.google.com') return;

  // 网络响应解析器。独立纯函数，只用 TextDecoder，不引用本函数以外的变量，测试单独取出运行。
  // 协议依据 HanaokaYuzu/Gemini-API@f14269ab，控制帧另据 dsdanielpark/Bard-API 收录的真实响应。未知形状不猜，记下原因和原始片段后停止解析。
  function streamParser(maxSize) {
    const maxFragment = 2048;
    const decoder = new TextDecoder();
    // 每帧带的是候选当时的全文，后帧可能改写前文，只存快照不拼接。
    const result = { candidates: new Map() };
    let buffer = '', head = '', size = 0, started = false;

    function broken(issue, raw) {
      result.issue = issue;
      result.fragment = raw.slice(0, maxFragment);
      buffer = '';
    }

    // 稀疏字段包是数组末尾的对象，键是比所在位置更靠后的字段号，不是该位置的值。
    function bundled(list, index) {
      const value = list[index];
      return value && typeof value === 'object' && !Array.isArray(value) && index === list.length - 1 &&
        Object.keys(value).every(key => Number(key) > index + 1);
    }
    const at = (list, index) => bundled(list, index) ? undefined : list[index] ?? undefined;
    // 沿下标取值。缺失返回 undefined，途中不是数组返回 null。带 "0" 键的对象不是数组。
    function read(value, ...path) {
      for (const index of path) {
        if (value === undefined) return;
        if (!Array.isArray(value)) return null;
        value = at(value, index);
      }
      return value;
    }
    function string(...path) {
      const value = read(...path);
      return value === undefined || typeof value === 'string' ? value : null;
    }

    // 列出数组的全部字段，稀疏字段包按字段号加一展开。
    const fields = list => list.flatMap((value, index) => bundled(list, index)
      ? Object.entries(value).map(([key, item]) => [key - 1, item]) : [[index, value]]);
    // 空值只有 null、空串和只装着空值的容器。0 和 false 也是内容。
    const hollow = value => value == null || value === '' || (typeof value === 'object' && Object.values(value).every(hollow));
    // 候选里已知的纯文本字段：候选编号、正文、完成标记、思考。其他位置或类型不符的值都不算纯文本。
    const plain = { 0: 'string', '1.0': 'string', '8.0': 'number', '37.0.0': 'string' };
    const foreign = (value, path) => !hollow(value) && (Array.isArray(value)
      ? fields(value).some(([index, item]) => foreign(item, path + '.' + index)) : typeof value !== plain[path]);
    // 只写类型、长度和数组里的字段号。对象的键可能是内容，不写。
    function shape(value) {
      if (typeof value === 'string') return 'string(' + value.length + ')';
      if (typeof value !== 'object') return typeof value;
      const list = Array.isArray(value);
      const items = (list ? fields(value) : Object.entries(value)).filter(([, item]) => !hollow(item));
      return (list ? 'array(' : 'object(') + Object.keys(value).length + '){' +
        items.map(([index, item]) => (list ? index + ':' : '') + shape(item)).join(',') + '}';
    }
    // 返回候选里纯文本以外的字段号和值的形状，纯文本返回空串。
    function richFields(item) {
      const found = fields(item).filter(([index, value]) => foreign(value, String(index)))
        .map(([index, value]) => index + ' ' + shape(value));
      return found.join('; ').slice(0, maxFragment);
    }

    // 返回未识别的位置。只略过已知的控制帧，其余都按正文帧核对。正文帧里没用到的字段不管。
    function readPart(part) {
      if (!Array.isArray(part)) return 'part';
      if (['di', 'af.httprm', 'e'].includes(part[0])) return;
      const code = read(part, 5, 2, 0, 1, 0);
      if (code !== undefined) {
        if (!Number.isInteger(code)) return 'status';
        // 禁止重试的错误码一出现就保留，不让后来的错误码盖掉真正的停止原因。
        if (![1037, 1050, 1052, 1060].includes(result.errorCode)) result.errorCode = code;
      }
      // 错误和排队状态放在 [5]，以状态码开头，可以没有正文载荷。
      if (part[2] == null && Number.isInteger(read(part, 5, 0))) return;
      // JSON.parse 会把单元素数组隐式转成字符串，先核对类型。
      if (typeof part[2] !== 'string') return 'payload';
      let data;
      try { data = JSON.parse(part[2]); }
      catch { return 'payload'; }
      if (!Array.isArray(data)) return 'payload';
      const list = at(data, 4);
      const cid = string(data, 1, 0), rid = string(data, 1, 1);
      if (cid === null || rid === null) return 'ids';
      // 编号以第一次出现的为准。后帧换了编号就说不清候选属于哪一轮。
      for (const [key, id] of Object.entries({ cid, rid })) {
        if (!id) continue;
        result[key] ??= id;
        if (result[key] !== id) result.mixed = true;
      }
      if (list !== undefined && !Array.isArray(list)) return 'candidates';
      // 不带候选的载荷须有会话编号、工具名或保存标记之一。
      if (!list?.length) return cid || rid || string(data, 6, 1, 0) || string(data, 25) ? undefined : 'payload';
      for (const item of list) {
        const rcid = string(item, 0);
        if (!rcid) return 'candidate';
        let text = string(item, 1, 0);
        const thoughts = string(item, 37, 0, 0), state = read(item, 8, 0);
        const known = result.candidates.get(rcid);
        const completed = state === 2;
        if (text === null || thoughts === null || state === null) return 'candidate';
        // 只有正文出现之前的思考阶段可以没有正文，不能拿旧快照顶替。
        if (text === undefined && (known?.text !== undefined || completed || !thoughts)) return 'candidate';
        const rich = richFields(item) || known?.rich;
        if (/^https?:\/\/googleusercontent\.com\/card_content\/\d+/.test(text)) {
          const card = string(item, 22, 0);
          if (card === null) return 'candidate';
          text = card || text;
        }
        result.candidates.set(rcid, { text, thoughts: thoughts ?? known?.thoughts, completed, ...(rich && { rich }) });
      }
    }

    function drain() {
      const prefix = ")]}'";
      if (!started) {
        if (buffer.length < prefix.length && prefix.startsWith(buffer)) return;
        if (buffer.startsWith(prefix)) buffer = buffer.slice(prefix.length);
        started = true;
      }
      while (!result.issue) {
        buffer = buffer.trimStart();
        const length = /^(\d{1,9})\n/.exec(buffer)?.[1];
        if (!length) {
          if (buffer && !/^\d{1,9}$/.test(buffer)) broken('length', buffer);
          return;
        }
        // 长度按 UTF-16 码元计，从数字后的换行算起。
        const end = length.length + Number(length);
        if (buffer.length < end) return;
        const raw = buffer.slice(length.length, end);
        buffer = buffer.slice(end);
        if (!raw.trim()) continue;
        let parts;
        try { parts = JSON.parse(raw); }
        catch { return broken('frame', raw); }
        if (!Array.isArray(parts)) return broken('frame', raw);
        for (const part of parts) {
          const issue = readPart(part);
          if (issue) return broken(issue, raw);
        }
      }
    }

    function feed(text) {
      head += text.slice(0, maxFragment - head.length);
      buffer += text;
      drain();
    }

    return {
      result,
      // chunk 是字节（fetch）或已解码的文字（XHR）。返回 false 表示不必再送。
      push(chunk) {
        size += chunk.length;
        if (size > maxSize) result.truncated = true;
        else if (!result.issue) feed(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }));
        return !result.truncated && !result.issue;
      },
      // 响应正常收完后调用。余下半帧是中途断开，整条没有候选也没有错误码则是未知协议。
      finish() {
        if (result.truncated || result.issue) return;
        feed(decoder.decode());
        if (result.issue) return;
        if (buffer) {
          result.cut = true;
          result.fragment = buffer.slice(0, maxFragment);
        } else if (!result.candidates.size && result.errorCode === undefined) broken('empty', head);
      },
    };
  }

  // executeGraphqlStream 的下行解析器，接口与 streamParser 相同，同样独立。协议依据 2026-12 真实页面采样，见测试夹具。
  // claim 是本轮 start 的订阅编号和客户端轮次编号。WebChannel 帧 → 本订阅的事件 → GraphQL 结果 → 选中的候选。
  function graphqlParser(maxSize, claim) {
    const maxFragment = 2048;
    // 每帧是累计全文快照，只留选中候选的最新一份。
    // errors 按层依次记，不合并：channel 是 WebChannel 状态，graphql 是 errors[].extensions，generate 是 generate.error。
    const result = { candidates: new Map(), errors: [] };
    // final：最新快照里已标完成的候选编号。sealed：生成阶段已标完成的候选编号。ended：随后整轮以同一候选进入 COMPLETED。
    let buffer = '', size = 0, lastId = -1, final, sealed, ended = false, complete = false;
    // lost：重连时丢下的半帧还没有补发。gap：数组编号不连续，中间有没收到的。
    let lost = false, gap = false;
    // 报过错时，订阅结束后还要把已经开了头的帧读完，里面可能是另一个错误码。
    const finished = () => complete && !(result.failure && (buffer || lost));

    function broken(issue, raw) {
      result.issue = issue;
      result.fragment = raw.slice(0, maxFragment);
      buffer = '';
    }
    const hollow = value => value == null || value === '' || (typeof value === 'object' &&
      Object.entries(value).every(([key, item]) => key === '__typename' || hollow(item)));
    const filled = value => Object.keys(value ?? {}).filter(key => key !== '__typename' && !hollow(value[key]));
    // 真实普通回答里出现过的字段。其他字段有值就不算纯文本，只记字段名。
    const plain = ['responseId', 'textResponse', 'markdownResponse', 'completeness', 'thoughts', 'structuredThought', 'detectedLanguage'];
    function richFields(item) {
      const found = filled(item).filter(key => !plain.includes(key))
        .flatMap(key => key === 'attachments' ? filled(item[key]).map(name => key + '.' + name) : key);
      return found.join('; ').slice(0, maxFragment);
    }

    // 同一处的状态码、状态名和 Bard 错误码可能不止一个，也可能互相矛盾，全部记下，由控制侧判断。
    // 规范状态统一写成名称，认不出的照记。Bard 错误码的 0 和 1000 表示未定义，不记。
    const names = ['OK', 'CANCELLED', 'UNKNOWN', 'INVALID_ARGUMENT', 'DEADLINE_EXCEEDED', 'NOT_FOUND', 'ALREADY_EXISTS', 'PERMISSION_DENIED',
      'RESOURCE_EXHAUSTED', 'FAILED_PRECONDITION', 'ABORTED', 'OUT_OF_RANGE', 'UNIMPLEMENTED', 'INTERNAL', 'UNAVAILABLE', 'DATA_LOSS', 'UNAUTHENTICATED'];
    const collect = (values, read) => [...new Set(values.filter(value => value != null && value !== '').map(read))];
    const codesOf = (...values) => collect(values, value => names[Number(value)] ?? (Number(value) || String(value).toUpperCase()));
    const bardCodesOf = (...values) => collect(values, value => Number(value) || value)
      .filter(value => ![0, '0', 1000, 'BARD_ERROR_CODE_UNDEFINED'].includes(value));
    // google.rpc.Status 的 details 里，Bard 错误码有两种写法。
    const detailed = details => (Array.isArray(details) ? details : []).flatMap(item =>
      /BardErrorInfo$/.test(item?.['@type']) ? item.code :
      /google\.rpc\.ErrorInfo$/.test(item?.['@type']) && /BardErrorCode$/.test(item.domain) ? [item.metadata?.bard_error_code, item.reason] : []);
    // late：整轮已带着完成标记进入 COMPLETED，之后才报错。
    function fail(reason, layer, codes, bardErrorCodes) {
      result.failure ??= reason;
      const error = { layer, codes, bardErrorCodes, late: ended || undefined };
      if (!result.errors.some(item => JSON.stringify(item) === JSON.stringify(error))) result.errors.push(error);
    }
    // 状态帧没有订阅编号，但会终止通道上的全部订阅，包括本轮。有 JSON 和 [code, message, details] 两种写法，后者的 details 不解码。
    function readStatus(status) {
      const value = status?.[0]?.[0], error = value?.error, listed = Array.isArray(value);
      const codes = listed ? codesOf(value[0] ?? 0) : codesOf(error?.code, error?.status);
      const bardErrorCodes = bardCodesOf(...detailed(error?.details));
      if (codes.length && codes.every(code => code === 'OK') && !bardErrorCodes.length) return;
      fail('channel_status', 'channel', codes, listed && value[2]?.length ? ['UNDECODED'] : bardErrorCodes);
    }

    // 以下两个函数返回未识别的位置。
    function readResponse(response) {
      const { modelResponses, selectedResponseId: id, finalResponse } = response;
      // 刚分派时还没有候选。
      if (!modelResponses?.length && !finalResponse) return;
      const item = id && modelResponses?.find?.(item => item?.responseId === id);
      if (!item) return 'candidate_mismatch';
      const display = item.textResponse?.text;
      const text = (display || item.markdownResponse) ?? display ?? undefined;
      if (text !== undefined && typeof text !== 'string') return 'candidate';
      const rich = richFields(item) || result.candidates.get(id)?.rich;
      result.candidates = new Map([[id, { text, completed: false, ...(rich && { rich }) }]]);
      final = finalResponse === true && item.completeness?.state === 'STATE_COMPLETE' && text !== undefined ? id : undefined;
    }
    function readEvent({ payloadJson }) {
      let payload;
      try { payload = JSON.parse(payloadJson); }
      catch { return 'payload'; }
      const generate = payload?.data?.generate;
      const { error, phase, clientTurnId, turn } = generate ?? {};
      // 订阅编号对上后，再核对一次轮次。报错的结果可能不带轮次编号。
      if (generate && clientTurnId === claim.turn) result.matched = true;
      else if (generate && !(error && clientTurnId == null)) {
        result.foreign = 'other_turn';
        return;
      }
      for (const item of payload?.errors ?? []) {
        const { status, code, bardErrorCode } = item?.extensions ?? {};
        const { code: number, status: name, details, bardErrorCode: bard } = typeof status === 'object' && status || { status };
        fail('graphql_errors', 'graphql', codesOf(number, name, code), bardCodesOf(...detailed(details), bard, bardErrorCode));
      }
      if (error) fail('generate_error', 'generate', codesOf(error.code), bardCodesOf(error.bardErrorCode));
      // 没有 generate 时，只有这条事件自己带着 errors 才算读懂，与之前报没报过错无关。
      if (!generate) return payload?.errors?.length ? undefined : 'payload';
      if (['FAILED', 'STOPPED'].includes(phase) || turn?.response?.responseFailed || turn?.response?.responseAborted)
        result.failure ??= 'response_failed';
      for (const [key, id] of [['cid', generate.conversationId], ['rid', generate.requestId]]) {
        if (!id) continue;
        result[key] ??= id;
        if (result[key] !== id) result.mixed = true;
      }
      const issue = turn?.response && readResponse(turn.response);
      if (issue) return issue;
      if (phase === 'STREAMING') sealed = final;
      ended = phase === 'COMPLETED' && !!final && final === sealed;
    }

    function drain() {
      while (!result.issue && !finished()) {
        const length = /^(\d{1,9})\n/.exec(buffer)?.[1];
        if (!length) {
          if (buffer && !/^\d{1,9}$/.test(buffer)) broken('length', buffer);
          return;
        }
        // 长度按 UTF-16 码元计，从换行之后算起。
        const start = length.length + 1, end = start + Number(length);
        if (buffer.length < end) return;
        const raw = buffer.slice(start, end);
        buffer = buffer.slice(end);
        let parts;
        try { parts = JSON.parse(raw); }
        catch { return broken('frame', raw); }
        if (!Array.isArray(parts)) return broken('frame', raw);
        for (const part of parts) {
          if (!Array.isArray(part) || !Array.isArray(part[1])) return broken('part', raw);
          // 下行重连后可能重发已收到的数组。
          if (part[0] <= lastId) continue;
          if (lastId >= 0 && part[0] !== lastId + 1) gap = true;
          lastId = part[0];
          lost = false;
          for (const message of part[1]) {
            if (message?.__sm__?.status) readStatus(message.__sm__.status);
            if (message?.subscriptionId !== claim.subscription) continue;
            const issue = message.event ? readEvent(message.event) : message.complete ? undefined : 'event';
            if (issue) return broken(issue, raw);
            if (!message.complete) continue;
            complete = true;
            for (const item of result.candidates.values()) item.completed = ended;
          }
        }
      }
    }

    return {
      result,
      // 换了一条下行请求，从新的帧边界读起。
      restart() {
        lost ||= !!buffer;
        buffer = '';
        result.cut = undefined;
      },
      // 返回 false 表示不必再送。
      push(chunk) {
        size += chunk.length;
        if (size > maxSize) result.truncated = true;
        else if (!result.issue) {
          buffer += chunk;
          drain();
        }
        return !result.truncated && !result.issue && !finished();
      },
      complete: () => complete,
      // 订阅已结束，没有半帧、缺口和读不懂的内容。此后才能断定没有漏掉别的错误码。
      settled: () => complete && !buffer && !lost && !gap && !result.issue && !result.truncated,
      // 订阅结束前下行就断开时调用。
      finish() {
        if (result.truncated || result.issue || !buffer) return;
        result.cut = true;
        result.fragment = buffer.slice(0, maxFragment);
      },
    };
  }

  // 去掉正文里的引用标记，两种传输共用。同样独立。标记语法依据 2026-12 的 Gemini 页面代码，代码区按 Markdown 规则判断，里面的原样保留。
  // 代码区的边界判不准时一处也不删，doubt 写明原因。rich 表示要整轮改用 DOM。marks 是处数和前后长度，一处都没有时不填。
  function citations(text) {
    const cuts = [], counts = { citeStart: 0, cite: 0, other: 0, placeholder: text.match(/:\/\/googleusercontent\.com\//g)?.length ?? 0 };
    let doubt;
    // 在原文上一次扫完一个段落。行内代码两端的反引号串须等长，代码里的反斜杠不转义。
    function inline(from, to) {
      const part = text.slice(from, to);
      const token = /\\(?:\[cite|[^])|(`+)|(\[cite_start\])|([ \t]*\[cite:\s*\d+(?:,\s*\d+)*\])|\[cite/gi;
      for (let found; (found = token.exec(part));) {
        const [raw, ticks, start, number] = found;
        if (ticks) {
          const runs = /`+/g;
          runs.lastIndex = token.lastIndex;
          let end;
          do end = runs.exec(part); while (end && end[0] !== ticks);
          if (!end) return void (doubt ??= 'unpaired_backticks');
          token.lastIndex = runs.lastIndex;
        } else if (start || number) {
          counts[start ? 'citeStart' : 'cite']++;
          cuts.push([from + found.index, from + token.lastIndex]);
        } else if (/cite$/i.test(raw)) counts.other++;
      }
    }

    // 逐行分块。可能另起一块的行都断开：断多了只会让反引号配不上对而退回 DOM，断少了才会配错。
    function blocks() {
      const lines = text.split('\n');
      // 表格的分隔行。上一行是表头，之后到空行都是表格，单元格各自成段。
      const divider = i => /^[ \t>|:-]*-[ \t>|:-]*\r?$/.test(lines[i]) && (/[|:]/.test(lines[i]) || !!lines[i - 1]?.includes('|'));
      const width = space => space.replaceAll('\t', '    ').length;
      // begin 是还没扫的段落起点。fresh 表示上一行已结束段落，此时缩进 4 格可能是代码块。
      let at = 0, begin = 0, fresh = true, listed = false, table = false, fence;
      for (const [i, line] of lines.entries()) {
        const start = at;
        at += line.length + 1;
        if (fence) {
          const [, run] = /^ {0,3}(`+|~+)[ \t\r]*$/.exec(line) ?? [];
          if (run?.startsWith(fence)) fence = undefined;
          begin = at;
          continue;
        }
        // lead 是引用和列表标记。
        const [, lead, gap, body] = /^((?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t\r]|$)))*)([ \t]*)([^]*)$/.exec(line);
        const [left, ...inner] = (lead + gap).split(/[^ \t]+/).map(width);
        const [opener] = /^(?:`{3,}(?=[^`]*$)|~{3,})/.exec(body) ?? [];
        listed ||= /[^ \t>]/.test(lead);
        if (opener && (lead || left > 3 || (left && listed))) return 'fence_in_container';
        const indented = body.trim() && ((fresh && left > 3) || inner.some(size => size > 4));
        if (indented && /\[cite|`/i.test(line)) return 'indented_code';
        const single = !body.trim() || /^(?:#{1,6}(?:[ \t]|$)|[-=*_ \t]+\r?$|<)/.test(body);
        table = divider(i) || (table && !!line.trim());
        const cells = !opener && (table || divider(i + 1));
        if (fresh || lead || single || cells || opener || indented) {
          inline(begin, start);
          begin = start;
        }
        if (cells) for (const cell of line.split('|')) {
          inline(begin, begin + cell.length);
          begin += cell.length + 1;
        }
        if (opener || indented) begin = at;
        fresh = !!(single || cells || opener || indented);
        fence = opener;
      }
      if (fence) return 'unclosed_fence';
      inline(begin, text.length);
    }
    const total = text.match(/\[cite/gi)?.length ?? 0;
    if (total) doubt = blocks() ?? doubt;

    let clean = '', at = 0, before;
    for (const [from, to] of cuts) {
      clean += text.slice(at, from);
      if (from > at) before = text[from - 1];
      at = to;
      // 删掉后两边的反引号会连成一串，改变代码的边界。
      if (before === '`' && text[to] === '`') doubt ??= 'joined_backticks';
    }
    clean += text.slice(at);
    if (doubt) {
      clean = text;
      Object.assign(counts, { citeStart: 0, cite: 0, other: total });
    }
    const { citeStart, cite, other, placeholder } = counts;
    return { text: clean, doubt, rich: placeholder + other > 0,
      ...(citeStart + cite + other + placeholder && { marks: { ...counts, before: text.length, after: clean.length } }) };
  }

  // 页面探针。只用传入的页面窗口和 report，不接触 GM 权限、配对凭据和本机请求。
  // 仅在武装期间旁读同源 POST StreamGenerate 的响应，以及 executeGraphqlStream 上本轮 start 所在通道的下行 GET。
  // 任何异常就地吞掉，网页的调用原样保留。
  // report 收下消息后返回 true，返回其他值就取消这条观察支路。
  function installProbe(page, maxTime, report) {
    // 在页面框架改写之前取原函数，观察用的回调和计时不进入框架的任务统计。
    const proto = page.XMLHttpRequest.prototype;
    const { fetch: nativeFetch, setTimeout: timer, clearTimeout: untimer } = page;
    const { open: nativeOpen, send: nativeSend } = proto;
    const { addEventListener: listen, removeEventListener: unlisten } = page.EventTarget.prototype;
    const { then } = page.Promise.prototype;
    const { clone } = page.Response.prototype;
    const getter = (type, name) => Object.getOwnPropertyDescriptor(type.prototype, name).get;
    const readText = getter(page.XMLHttpRequest, 'responseText'), readStatus = getter(page.XMLHttpRequest, 'status');
    const readHref = getter(page.URL, 'href');
    const requestURL = getter(page.Request, 'url'), requestMethod = getter(page.Request, 'method');
    const opened = new WeakMap();
    // 网页在点击发送前就打开下行。未武装时只记住各通道在途的那一条，不读内容。
    const downlinks = new Map();
    let armed, current;

    // 参数里可能有网页自己的 getter 或 toString，原生调用已读过一次，这里不能再触发。
    // 只认字符串、数据属性，以及经原生 getter 核对的 URL 和 Request，其余一律不观察。
    const native = (read, value) => {
      try { return Reflect.apply(read, value, []); }
      catch {}
    };
    function methodOf(input, init) {
      if (init != null) {
        const own = Object.getOwnPropertyDescriptor(init, 'method');
        if (own || 'method' in init) return own?.value;
      }
      return native(requestMethod, input);
    }
    const isPost = method => typeof method === 'string' && /^post$/i.test(method);
    // 只认两种生成接口和上传。上传发往 Google 的其他域名，只计次数。
    function identify(input) {
      const url = typeof input === 'string' ? input : native(readHref, input) ?? native(requestURL, input);
      if (!/StreamGenerate|\/upload|\/executeGraphqlStream/.test(url)) return {};
      const { origin, pathname, searchParams } = new URL(url, page.document.baseURI);
      if (origin === page.location.origin && pathname.endsWith('/StreamGenerate')) return { kind: 'generation' };
      if (origin === 'https://geminiweb-pa.clients6.google.com' && pathname === '/v1/executeGraphqlStream')
        return { kind: 'graphql', channel: searchParams.get('SID') };
      return { kind: /\/upload(?:\/|$)/.test(pathname) ? 'upload' : undefined };
    }
    // 从 WebChannel 上行表单里取出生成操作的 start，只留两个编号和用户消息。读不懂的上行也算一个，不能当作没有。
    function starts(body, channel) {
      if (typeof body !== 'string') return [];
      return [...new URLSearchParams(body)].filter(([name]) => /^req\d+___data__$/.test(name)).flatMap(([, value]) => {
        try {
          const { start } = JSON.parse(value);
          if (start?.operationName !== 'graphqlSubscriptionChatTransportSubscription') return [];
          const { clientTurnId, request } = JSON.parse(start.variablesJson).input;
          // 没有通道编号就找不到下行，与没有订阅编号一样。
          return [{ claim: { subscription: channel ? start.subscriptionId : undefined, turn: clientTurnId }, question: request?.query?.text }];
        } catch { return [{ claim: {} }]; }
      });
    }
    function release(watch) {
      if (current === watch) current = undefined;
      Reflect.apply(untimer, page, [watch.timer]);
      const cancel = watch.cancel;
      watch.cancel = undefined;
      cancel?.();
    }
    function tell(watch, type, fields) {
      if (current !== watch) return;
      if (report({ key: watch.key, type, ...fields }) !== true) release(watch);
    }
    function end(watch, reason) {
      tell(watch, 'end', { end: reason });
      release(watch);
    }
    function attempt(work) {
      try { work(); }
      catch (error) { fault(error); }
    }
    function fault(error) {
      const key = armed;
      try {
        if (current) release(current);
        if (key) report({ key, type: 'fault', text: String(error?.message).slice(0, 200) });
      } catch {}
    }
    function begin(via, known, start) {
      const watch = { key: armed, bytes: 0 };
      if (current) release(current);
      current = watch;
      tell(watch, 'request', { via, known, ...start });
      if (current === watch) watch.timer = Reflect.apply(timer, page, [() => attempt(() => end(watch, 'limit')), maxTime]);
      return watch;
    }

    async function pump(watch, response) {
      try {
        tell(watch, 'response', { http: response.status });
        if (current !== watch) return;
        const body = Reflect.apply(clone, response, []).body;
        if (!body) return end(watch, 'eof');
        const reader = body.getReader();
        watch.cancel = () => { reader.cancel().catch(() => {}); };
        while (current === watch) {
          let chunk;
          try { chunk = await reader.read(); }
          catch (error) { return end(watch, error?.name === 'AbortError' ? 'abort' : 'error'); }
          if (chunk.done) return end(watch, 'eof');
          watch.bytes += chunk.value.length;
          tell(watch, 'chunk', { data: chunk.value, bytes: watch.bytes });
        }
      } catch (error) { if (current === watch) fault(error); }
    }

    // 下行 GET 由本轮 start 的观察支路接管，一轮里可能重连几次。它结束不等于回答结束，不收起支路。
    function follow(xhr, call, watch = begin('xhr', call.key === armed)) {
      const downlink = call.kind === 'downlink';
      // 网页按 readystatechange 读下行，读到订阅结束后不久就中止请求。progress 有节流，可能赶不上最后一块。
      const events = [...(downlink ? ['readystatechange'] : []), 'progress', 'load', 'error', 'abort', 'timeout'];
      let read = 0, responded = false;
      const handler = event => attempt(() => {
        // 同一实例重新 open 后，旧监听不能读新响应。
        if (current !== watch || opened.get(xhr) !== call) return release(watch);
        const http = Reflect.apply(readStatus, xhr, []);
        // 请求中止时也有 readystatechange，状态码为 0。
        const loading = event.type === 'progress' || event.type === 'load' || (event.type === 'readystatechange' && http !== 0);
        if (loading && !responded) {
          responded = true;
          tell(watch, 'response', { http });
        }
        if (loading && current === watch) {
          const text = Reflect.apply(readText, xhr, []);
          const data = text.slice(read);
          read = text.length;
          watch.bytes += data.length;
          if (data) tell(watch, 'chunk', { data, bytes: downlink ? watch.bytes : event.loaded });
        }
        if (event.type === 'progress' || event.type === 'readystatechange') return;
        const reason = event.type === 'load' ? 'eof' : event.type;
        if (!downlink) return end(watch, reason);
        watch.cancel?.();
        tell(watch, 'end', { end: reason });
      });
      if (current !== watch) return;
      watch.cancel?.();
      for (const type of events) Reflect.apply(listen, xhr, [type, handler]);
      watch.cancel = () => { for (const type of events) Reflect.apply(unlisten, xhr, [type, handler]); };
    }
    function track(xhr, call) {
      downlinks.set(call.channel, xhr);
      Reflect.apply(listen, xhr, ['loadend', () => {
        if (downlinks.get(call.channel) === xhr) downlinks.delete(call.channel);
      }]);
      if (current?.channel === call.channel) follow(xhr, call, current);
    }
    function claim(call, body) {
      for (const start of starts(body, call.channel)) {
        const watch = begin('xhr', call.key === armed, start);
        if (current !== watch) continue;
        watch.channel = call.channel;
        const xhr = downlinks.get(call.channel);
        if (xhr) follow(xhr, opened.get(xhr), watch);
      }
    }

    const fetch = function fetch(input) {
      const reply = Reflect.apply(nativeFetch, this, arguments);
      let result = reply;
      if (armed) attempt(() => {
        const { kind } = identify(input);
        if (!['generation', 'upload'].includes(kind) || !isPost(methodOf(input, arguments[1]))) return;
        if (kind === 'upload') return report({ key: armed, type: 'upload' });
        const watch = begin('fetch', true);
        // 把观察后的 Promise 交还网页，拒绝原样传下去，网页没处理时照常报未处理。克隆先于网页读取响应体。
        result = Reflect.apply(then, reply, [response => {
          pump(watch, response);
          return response;
        }, error => {
          // 没等到响应就失败，不能一直当作还在生成。
          attempt(() => end(watch, error?.name === 'AbortError' ? 'abort' : 'error'));
          throw error;
        }]);
      });
      return result;
    };
    const open = function open(method, url) {
      const result = Reflect.apply(nativeOpen, this, arguments);
      attempt(() => {
        opened.delete(this);
        const { kind, channel } = identify(url);
        if (kind === 'graphql') {
          if (isPost(method)) opened.set(this, { key: armed, kind: 'uplink', channel });
          else if (channel) opened.set(this, { kind: 'downlink', channel });
        } else if (kind && isPost(method)) opened.set(this, { key: armed, kind });
      });
      return result;
    };
    const send = function send() {
      attempt(() => {
        const call = opened.get(this);
        if (call?.kind === 'downlink') return track(this, call);
        if (!armed) return;
        if (call?.kind === 'upload') report({ key: armed, type: 'upload' });
        else if (call?.kind === 'uplink') claim(call, arguments[0]);
        else if (call) follow(this, call);
      });
      return Reflect.apply(nativeSend, this, arguments);
    };
    page.fetch = fetch;
    Object.assign(proto, { open, send });
    if (page.fetch !== fetch || proto.open !== open || proto.send !== send) throw Error('页面不允许替换请求函数');
    return {
      arm(key) { armed = key; },
      disarm() {
        armed = undefined;
        if (current) release(current);
      },
    };
  }

  // 控制侧：每轮发送前武装一次，只收键相符的消息。结果写进黑匣子，并决定本轮交付网络正文还是 DOM 读数。
  const maxStream = 16 * 1024 * 1024, maxText = 512 * 1024;
  const documentId = crypto.randomUUID();
  let probe, probeIssue, capture, registrations = 0;
  try {
    if (typeof unsafeWindow === 'undefined') throw Error('脚本管理器未提供页面窗口');
    // 隔离环境里的函数交给页面会让网页自己的请求报错，此时宁可不观察。
    if (unsafeWindow.Object !== Object) throw Error('脚本未在页面环境运行');
    probe = installProbe(unsafeWindow, 15 * 60_000, message => capture?.receive(message) ?? false);
  } catch (error) { probeIssue = error.message; }

  // previous 是同页上一轮已确认的 Google 编号，用来识别晚到的旧响应。
  function createCapture(key, previous) {
    let parser = streamParser(maxStream);
    const state = { requests: 0, uploads: 0 };
    const armedAt = Date.now();
    const suspect = reason => {
      state.ambiguous ??= reason;
      return false;
    };
    function accept({ type, via, known, claim, question, http, data, bytes, end, text }) {
      if (type === 'upload') return !!++state.uploads;
      state.heardAt = Date.now();
      switch (type) {
        case 'request':
          state.requests++;
          if (state.requests > 1) return suspect('multiple_requests');
          state.via = via;
          state.startedAt = Date.now();
          if (claim) {
            state.claim = claim;
            state.question = question;
            state.frames = '';
            if (!claim.subscription) return suspect('no_subscription');
            if (!claim.turn) return suspect('no_turn');
            parser = graphqlParser(maxStream, claim);
          }
          if (!known) return suspect('unknown_origin');
          return Date.now() - armedAt <= 10_000 || suspect('late_request');
        case 'response':
          state.http = http;
          if (state.claim) {
            // 下行断开后又连上，接着等本轮结束。
            state.end = state.endedAt = undefined;
            parser.restart();
          }
          // 出错页不是流协议，只记状态码。
          if (http !== 200) finish('eof');
          return http === 200;
        case 'chunk': {
          state.bytes = bytes;
          if (!(data?.length <= maxStream)) throw Error('页面消息超限');
          // 每帧都带累计全文，超限时留最近的。
          if (state.claim) state.frames = (state.frames + data).slice(-maxText);
          const more = parser.push(data);
          if (!more) finish(parser.result.truncated ? 'limit' : parser.complete?.() ? 'eof' : 'open');
          return more;
        }
        case 'end':
          if (end === 'eof') parser.finish();
          finish(end);
          return true;
        case 'fault':
          state.fault = text;
          return false;
        default: throw Error('未知的页面消息');
      }
    }
    function finish(end) {
      state.end = end;
      state.endedAt = Date.now();
    }
    return {
      key,
      uploads: () => state.uploads,
      // 本轮唯一的 start 是否原样带着这段题文。只在内存里比对，不进 summary。还没看到请求时返回 undefined。
      asked(text) {
        if (!state.requests && Date.now() - armedAt <= 10_000) return;
        return !!state.claim && state.question === text && this.summary().status !== 'ambiguous';
      },
      receive(message) {
        if (message.key !== key) return false;
        try { return accept(message); }
        catch (error) {
          state.fault = error.message;
          return false;
        }
      },
      summary() {
        const { issue, fragment, cut, errorCode, cid, rid, mixed, foreign, failure, candidates, errors, matched } = parser.result;
        const { requests, via, http, bytes, startedAt, endedAt, claim, frames, end = 'open' } = state;
        const [rcid, answer] = candidates.size === 1 ? [...candidates][0] : [];
        const ambiguous = state.ambiguous ?? foreign ?? (mixed ? 'mixed_ids' : rid && rid === previous?.rid ? 'stale_response' :
          cid && previous?.cid && cid !== previous.cid ? 'other_conversation' :
          candidates.size > 1 ? 'multiple_candidates' : undefined);
        const base = { requests, via, http, bytes, ms: startedAt && (endedAt ?? Date.now()) - startedAt, end: startedAt && end,
          errorCode, cid, rid, candidates: candidates.size,
          ...(claim && { transport: 'graphql', claim, matched, failure, errors, settled: parser.settled?.(), frames }) };
        // 先看归属。归属不符的响应，里面的内容和错误码都不能算到本轮。
        if (ambiguous) return { ...base, status: 'ambiguous', reason: ambiguous };
        if (state.fault) return { ...base, status: 'unavailable', reason: state.fault };
        if (issue) return { ...base, status: 'unparsable', reason: issue, fragment };
        if (!requests) return { ...base, status: 'armed' };
        // 响应收完，且候选带完成标记才算完整。没有候选时只有明确的错误回应算完整。
        const completed = !!answer?.completed;
        const text = answer?.text && citations(answer.text).text;
        const reason = cut ? 'partial_frame' : end === 'open' ? 'still_open' : end !== 'eof' ? end :
          completed || (!answer && (errorCode !== undefined || failure || http !== 200)) ? undefined : 'not_completed';
        return { ...base, status: reason ? 'truncated' : 'captured', reason, fragment, rcid, completed,
          text: text?.slice(0, maxText), thoughts: answer?.thoughts?.slice(0, maxText),
          truncated: !!reason || [text, answer?.thoughts].some(value => value?.length > maxText) };
      },
      // 整轮选源。只有归属唯一、解析有效、带完成标记且没有错误码的纯文本才用网络，其余说明原因后用 DOM。
      choose() {
        const { status, reason, http, errorCode, failure } = this.summary();
        const dom = (reason, detail) => ({ source: 'dom', reason, detail });
        if (status === 'armed') return dom('unavailable', 'no_request');
        if (['unavailable', 'ambiguous'].includes(status)) return dom(status, reason);
        if (failure) return dom('error_code', failure);
        if (status === 'unparsable') return dom(status, reason);
        if (errorCode !== undefined) return dom('error_code', String(errorCode));
        if (http !== undefined && http !== 200) return dom('error_code', 'http_' + http);
        if (reason === 'still_open') return { ...dom('incomplete', reason), heardAt: state.heardAt };
        if (reason) return dom(reason === 'not_completed' ? 'incomplete' : 'truncated', reason);
        // 引用标记只看最终正文，其他富内容由解析器逐帧累计。
        const [answer] = parser.result.candidates.values();
        const { text, rich, doubt, marks } = citations(answer.text);
        const choice = rich || answer.rich ? dom('rich_content', [rich && (doubt ? 'text:' + doubt : 'text'), answer.rich].filter(Boolean).join('; ').slice(0, 2048)) :
          text.trim() ? { source: 'network', text } : dom('incomplete', 'empty_text');
        return marks ? { ...choice, marks } : choice;
      },
      // 只有归属唯一、解析有效且完整的捕获才更新跨轮锚点，否则沿用之前的。
      anchor() {
        const { status, failure, cid, rid } = this.summary();
        return status === 'captured' && !failure && cid && rid ? { cid, rid } : previous;
      },
    };
  }

  function armCapture(s, turn) {
    // 旧网关不收记录，也不会按原文解析工具请求，不必观察。
    const reason = s.diagnostics ? probeIssue : '网关版本较旧';
    if (reason) {
      turn.capture = { summary: () => ({ status: 'unavailable', reason }), asked: () => false,
        choose: () => ({ source: 'dom', reason: 'unavailable', detail: reason }) };
      return;
    }
    // 文档实例、登记代次、指令和尝试序号。请模型重写或重新生成时，同一指令会再来一次。
    const key = [documentId, registrations, turn.id, turn.attempt].join(':');
    turn.capture = capture = createCapture(key, s.google);
    probe.arm(key);
  }
  function endCapture() {
    capture = undefined;
    probe?.disarm();
  }

  const account = () => location.pathname.match(/^\/(?:u\/\d+\/)?app(?:\/|$)/)?.[0].replace(/\/$/, '');
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const visible = el => el.getClientRects().length && !el.closest('[hidden],[aria-hidden="true"]') && getComputedStyle(el).visibility !== 'hidden';
  const all = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const editable = '[contenteditable="true"]';
  const label = el => el.closest(editable) || el.querySelector(editable) ? '' :
    el.getAttribute('aria-label')?.trim() || el.innerText?.trim() || '';
  const enabled = el => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  const questions = 'user-query, [data-test-id="user-query"]';
  const answers = 'model-response, [data-test-id="model-response"], [data-message-author-role="assistant"], [role="group"][aria-label="Gemini"], [role="group"][aria-label^="Gemini (turn "]';
  const messages = questions + ', ' + answers + ', [data-message-author-role]';
  const bodies = 'message-content, .model-response-text, .markdown';
  const inMessage = messages + ', ' + bodies;
  const outside = el => !el.closest(inMessage + ', ' + editable);

  function editor() {
    const inputs = all(document, 'rich-textarea [contenteditable="true"], .ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"]');
    const composers = inputs.filter(el => !el.closest(inMessage));
    if (composers.length === 1) return composers[0];
  }
  const buttons = 'button, [role="button"], a[aria-label], a[data-test-id="new-chat-button"]';
  const controls = () => all(document, buttons).filter(outside);
  const sendLabel = /^(?:send message|发送消息|傳送訊息|送出訊息)$/i;
  const stopLabel = /^(?:stop(?: generating| response| generation| responding)?|cancel response|停止(?:生成|回答|回复|回覆|回應|生成回答)?|取消生成)$/i;
  const temporaryOn = /^(?:turn on temporary chat|开启临时对话|開啟臨時對話|开启临时聊天|開啟臨時聊天)$/i;
  const temporaryOff = /^(?:turn off temporary chat|关闭临时对话|關閉臨時對話|关闭临时聊天|關閉臨時聊天)$/i;
  const newChat = /^(?:new chat|new conversation|发起新对话|發起新對話|新建对话|新增對話)$/i;

  function composerButton(pattern) {
    const input = editor();
    const area = input?.closest('input-area-v2, input-area, form, .input-area-container, .input-area');
    const candidates = controls().filter(el => enabled(el) && pattern.test(label(el)));
    return candidates.find(el => area?.contains(el)) || (candidates.length === 1 ? candidates[0] : undefined);
  }

  // 可见按钮文字可能只有 Neon。完整的无障碍标签还能区分同一模型的不同强度。
  function modelButton(input) {
    const area = input?.closest('input-area-v2, input-area, form, .input-area-container, .input-area');
    const choices = [];
    for (const el of all(document, 'button[aria-label], [role="button"][aria-label]')) {
      if (el.closest('nav, aside, bard-sidenav') || !outside(el)) continue;
      const match = el.getAttribute('aria-label')?.trim().match(
        /^(?:已[选選](?:[择擇])?的?模型|selected model|model selected|current model)\s*[:：]\s*(.+)$/i);
      if (match) choices.push({ el, model: match[1].replace(/\s+/g, ' ').trim().replace(/^(Hydrogen|Neon|Carbon) 低$/, '$1') });
    }
    const local = choices.filter(({ el }) => area?.contains(el));
    const matches = local.length ? local : choices;
    return matches.length === 1 ? matches[0] : undefined;
  }

  const selectedModel = input => modelButton(input)?.model;

  class SelectionError extends Error {}

  function checkModel(expected, input) {
    const model = selectedModel(input);
    if (!model) throw new SelectionError('无法确认网页模型档位');
    if (model !== expected) throw new SelectionError('网页模型档位已改变');
  }

  function temporary() {
    const toggles = controls();
    if (toggles.some(el => temporaryOn.test(label(el)))) return false;
    if (toggles.some(el => temporaryOff.test(label(el)))) return true;
    // 发送后切换按钮会变成顶部的临时对话标题。
    return all(document, 'header, [role="banner"], h1, h2, [class*="temp-chat"], [class*="temporary"], [data-test-id*="temporary"], .conversation-title, .top-bar-actions, mat-toolbar, [class*="top-bar"] span, [class*="title"]')
      .some(el => !el.closest('nav, aside, bard-sidenav') && outside(el) && !el.querySelector(editable) &&
        /^(temporary chat|临时对话|臨時對話|临时聊天|臨時聊天)$/i.test(el.innerText?.trim()));
  }

  const ignored = 'button, [role="button"], [role="toolbar"], model-thoughts, script, style, svg, mat-icon, message-actions, [data-test-id*="thought"]';

  // 点过重新生成的旧回答，以及之后显示过的新回答。网页可能把旧版藏起来留着，本轮的回答是当前显示的那一版。
  const superseded = new WeakSet(), renewed = new WeakSet();
  const retired = node => superseded.has(node) && !visible(node);

  // 同一次查询保留文档顺序。裸正文只在没有回答外壳的旧页面上作为回答。
  function conversation() {
    return [...document.querySelectorAll(inMessage)].filter(node => !retired(node)).filter(node => node.matches(messages) ||
      (visible(node) && !node.parentElement.closest(inMessage + ', [contenteditable="true"], nav, aside, ' + ignored)));
  }

  function codeText(text, block, language = '') {
    let size = block ? 3 : 1;
    for (const ticks of text.matchAll(/`+/g)) size = Math.max(size, ticks[0].length + 1);
    const fence = '`'.repeat(size);
    if (block) return fence + language + '\n' + text + (text.endsWith('\n') ? '' : '\n') + fence;
    const pad = /^[` ]|[` ]$/.test(text) ? ' ' : '';
    return fence + pad + text + pad + fence;
  }

  // Gemini 有时把语言栏和 pre 并排放在普通容器中。只认紧邻代码区的单个标签和代码操作。
  const codeAction = /^(?:(?:copy|download) code|(?:复制|下载)代码|(?:複製|下載)(?:程式碼|代碼))$/i;
  const isCodeAction = el => codeAction.test(label(el)) || codeAction.test(el.getAttribute('title')?.trim());
  const substantive = node => node.nodeType === 3 ? !!node.nodeValue.trim() : node.nodeType === 1 && visible(node);
  function codeHeader(el, inCodeBlock) {
    if (!el.nextSibling || !el.matches('div, header, span')) return false;
    let caption = '', action = false;
    function part(node) {
      if (!substantive(node)) return true;
      if (node.nodeType === 3) {
        if (caption) return false;
        caption = node.nodeValue.trim();
        return !/[\r\n]/.test(caption);
      }
      if (node.matches('button, [role="button"]')) {
        action ||= isCodeAction(node);
        return true;
      }
      return node.matches('mat-icon, svg') || node.matches('div, span') && [...node.childNodes].every(part);
    }
    if (![...el.childNodes].every(part) || !caption) return false;
    // 标签和按钮分开时，额外要求代码区明确标有同名标签。
    const grouped = action;
    let block = el.nextSibling;
    while (block && (grouped ? !substantive(block) : part(block))) block = block.nextSibling;
    if (!action) return false;
    // 窄屏的代码区可能多包一层。不能跨过任何正文。
    while (block?.nodeType === 1 && block.matches('div, section')) {
      const children = [...block.childNodes].filter(substantive);
      if (children.length !== 1) return false;
      [block] = children;
    }
    return block?.nodeType === 1 && (block.matches('pre, code-block') || inCodeBlock && block.localName === 'code') &&
      (grouped || block.getAttribute('aria-label')?.trim() === caption);
  }

  const hasDirectText = el => [...el.childNodes].some(node => node.nodeType === 3 && substantive(node));

  // 仅排除已完成回答中紧随操作栏的独立界面说明。正文里同样的句子仍属于回答。
  const responseBody = 'div[data-model-response-turn-id]';
  function responseNotice(node) {
    if (node.localName !== 'section' ||
        !node.matches('[data-test-id="model-response"][aria-label="Gemini"][data-turn-status="settled"]') ||
        hasDirectText(node)) return;
    const [body, bar, note, extra] = [...node.children].filter(el => !retired(el));
    if (!note || extra) return;
    if (body.matches(responseBody) && visible(body) &&
        bar.matches('div[role="toolbar"][data-testid="chat-response-action-bar"][aria-label="回答操作"]') &&
        visible(bar) && !extraText(bar, []) &&
        note.localName === 'p' && visible(note) && note.childNodes.length === 1 &&
        note.firstChild.nodeType === 3 && note.firstChild.nodeValue === 'Gemini 是一款 AI 工具，其回答未必正确无误。') return note;
  }

  // 只读可见 DOM。innerText 会折叠参数空格、丢掉列表标记和代码边界。
  // 回答外壳中的说明和后文也参与提取与续轮核验，不能只取其中的 Markdown。
  function readReply(body) {
    const notice = responseNotice(body);
    const hasCodeFrame = !!body.querySelector('pre, code-block');
    let formatted = false, unmarkedSection = false;

    function list(el) {
      const items = [];
      let n = Number(el.getAttribute('start') ?? 1);
      for (const li of el.children) {
        if (li.localName !== 'li' || !visible(li)) continue;
        n = Number(li.getAttribute('value') ?? n);
        const marker = el.localName === 'ol' ? n++ + '.' : '-';
        const indent = ' '.repeat(marker.length + 1);
        const item = content(li, false, marker).trim();
        items.push(marker + ' ' + item.replace(/\n(?=[^\n])/g, '\n' + indent));
      }
      return items.join('\n');
    }

    function content(root, raw = false, marker) {
      const blocks = [];
      const inCodeBlock = root.localName === 'code-block';
      const checkHeader = hasCodeFrame && (!raw || inCodeBlock);
      let line = '';
      function flush() {
        if (line.trim()) blocks.push(line.trim());
        line = '';
      }
      for (const el of root.childNodes) {
        if (el.nodeType === 3) { line += el.nodeValue; continue; }
        if (el.nodeType !== 1 || el === notice || el.matches(ignored) || !visible(el)) continue;
        const tag = el.localName;
        if (tag === 'br') { line += raw ? '\n' : '  \n'; continue; }
        if (checkHeader && codeHeader(el, inCodeBlock)) continue;
        // 重新生成后，正文之外的「2/2」版本切换条不属于回答。
        if (renewed.has(body) && el.matches('div, span') && el.querySelector('button, [role="button"]') &&
            !el.closest(bodies + ', ' + responseBody) && /^\d+\s*\/\s*\d+$/.test(content(el).trim())) continue;
        if (raw) { line += content(el, true); continue; }
        if (el.matches('section, article')) {
          unmarkedSection ||= !all(el, bodies + ', [data-test-id="response-text"]')
            .some(part => !part.closest(ignored) && part.innerText.trim());
        } else if (!el.matches('p, div, span, message-content')) formatted = true;
        let block;
        if (tag === 'ul' || tag === 'ol') block = list(el);
        else if (tag === 'pre' || tag === 'code-block') {
          const pre = all(el, 'pre')[0] || el;
          const code = all(pre, 'code')[0] || pre;
          const language = code.getAttribute('class')?.match(/(?:^|\s)language-([\w#+.-]+)(?=\s|$)/)?.[1];
          block = codeText(content(pre, true), true, language);
        } else if (tag === 'code') line += codeText(content(el, true), false);
        else if (/^h[1-6]$/.test(tag)) block = '#'.repeat(Number(tag[1])) + ' ' + content(el).trim();
        else if (tag === 'blockquote') block = content(el).trim().replace(/^/gm, '> ');
        else if (el.matches('p, div, message-content, section, article, tr, li')) block = content(el).trim();
        else {
          const mark = el.matches('strong, b') ? '**' : el.matches('em, i') ? '*' : '';
          line += mark + content(el) + mark;
        }
        if (block) {
          flush();
          if (!blocks.length && block === marker) continue;
          // 有的编号和正文分别占一个段落。只合并相邻正文块，不处理代码中的数字。
          if (el.matches('p, div') && /^\d{1,9}\.$/.test(blocks.at(-1))) blocks[blocks.length - 1] += ' ' + block;
          else blocks.push(block);
        }
      }
      if (!blocks.length) return line;
      flush();
      return blocks.join('\n\n');
    }
    const text = (body.childNodes.length ? content(body) : body.innerText).trim();
    // 中性分区不改变独立失败提示的含义。工具请求仍要求整条都是未经格式化的正文。
    const example = 'pre, code, code-block, blockquote, q, li';
    const styled = formatted || body.closest(example);
    if (text.startsWith('{') && (styled || unmarkedSection)) return { text: codeText(text, true) };
    return { text, failed: !styled && text === failureText };
  }

  function blank() {
    if (document.querySelectorAll(latest).length) return false;
    const nodes = conversation();
    // 旧页面会预先挂载一个空回答占位。
    return !nodes.length || (nodes.length === 1 && nodes[0].matches('model-response') &&
      !nodes[0].matches(questions) && !nodes[0].childNodes.length && !nodes[0].textContent);
  }

  class VerificationError extends Error {}
  const causes = {
    status: '网页持续标记回答失败', notice: '网页只返回英文错误提示', temporary: 'Gemini 报告临时故障',
    quota: 'Gemini 网页额度已用完', history: 'Gemini 报告模型与对话历史不一致',
    protocol: 'Gemini 报告网页协议已过时', ip: 'Gemini 临时限制了当前 IP',
    thinking: 'Gemini 思考额度已用完', storage: 'Google 账号存储空间已用完', mode: 'Gemini 报告模型模式不匹配',
    region: 'Gemini 在当前地区不可用', account: 'Gemini 报告当前账号不符合使用条件', unconfirmed: '未确认的 Google 错误',
  };
  // StreamGenerate 的流内错误码。只有 1013 可以重新生成。
  const codeReasons = new Map([[1013, 'temporary'], [1037, 'quota'], [1050, 'history'], [1052, 'protocol'], [1060, 'ip']]);
  class ResponseError extends VerificationError {
    // blocked 是没有重新生成的原因，交给网关换成固定提示。
    constructor(reason, blocked) {
      super(causes[reason] + (blocked === 'repeated' ? '，已自动重新生成一次仍然失败' : '') + '，未获得可靠答复');
      this.reason = reason;
      this.blocked = blocked;
    }
  }
  const failureText = 'I encountered an error doing what you asked. Could you try again?';

  function response(node) {
    if (!node || !visible(node)) return;
    const status = node.getAttribute('data-turn-status');
    const { text, failed } = readReply(node);
    if (status === 'failed' || status === 'error') return { text, statusFailed: true };
    const done = all(node, 'message-actions, [role="toolbar"], button')
      .some(el => el.matches('message-actions') || /^(response actions|copy response|复制回答|複製回覆|回复操作|回答操作)$/i.test(label(el)));
    const codeControls = all(node, 'button, [role="button"]').some(isCodeAction);
    return { text, done: done || status === 'settled', pending: status !== null && status !== 'settled',
      failed, codeControls };
  }

  const composer = input => input?.closest('input-area-v2, input-area, form, .input-area-container, .input-area');
  const uploadNotice = '长文本会在发送消息前上传给 Google，可能消耗附件额度';
  const tileSelector = '[data-test-id="attachment-tile"]';
  function hasAttachment(own) {
    const area = composer(editor());
    if (area?.querySelector?.('file-preview, upload-preview, attachment-chip, uploaded-file, [data-test-id="file-preview"], [data-test-id="attachment-preview"], [data-test-id="uploaded-file"]') ||
        [...(area?.querySelectorAll?.(tileSelector) ?? [])].some(tile => tile !== own?.tile) ||
        [...(area?.querySelectorAll?.('input[type=file]') ?? [])].some(el => el.files?.length)) return true;
    return all(document, 'button[aria-label], [role="button"][aria-label]').some(el =>
      el !== own?.remove && outside(el) &&
      /^(remove (file|attachment|image|“)|移除[“「]|移除附件|移除文件|移除檔案|移除图片|移除圖片)/i.test(el.getAttribute('aria-label')?.trim()));
  }

  async function confirmPlan(s, turn, stage) {
    const { id, plan } = turn;
    const reply = await post(s, 'text_plan', { id, plan, stage });
    if (reply.id !== id || reply.plan !== plan || reply.stage !== stage || !live(s) || s.turn !== turn)
      throw Error('本轮附件指令已失效');
    return reply;
  }

  // 只认编辑区里的完整移除标签。上传中发送按钮也可能已亮，不能用它判断文件就绪。
  function uploaded(own) {
    const { area, name } = own;
    if (own.changed) throw Error('附件状态变化');
    const tile = area.querySelector('ul > li > div' + tileSelector);
    if (area.querySelector('[role="alert"], [aria-invalid="true"], [data-test-id*="error"], [data-status="failed"]'))
      throw Object.assign(Error('附件上传失败'), { google: true });
    if (!tile && !own.tile && !hasAttachment()) return false;
    const remove = tile?.querySelector('button[type="button"][aria-label="移除“' + name + '”"]');
    if (!remove || !visible(tile) || !visible(remove) || !enabled(remove) ||
        (own.tile && (own.tile !== tile || own.remove !== remove)) ||
        /失败|出错|重试|failed|error|retry/i.test(tile.innerText)) throw Error('附件归属不明');
    own.tile = tile;
    own.remove = remove;
    if (hasAttachment(own)) throw Error('检测到其他附件');
    return !area.querySelector('[role="progressbar"], [aria-busy="true"]') &&
      all(tile, 'div > span').some(el => el.innerText === 'TXT');
  }

  async function upload(s, turn, input, check) {
    const { text, content } = await confirmPlan(s, turn, 'claim');
    const name = 'coda-' + turn.plan + '.txt';
    if (typeof text !== 'string' || !text.includes(name) || text.length > 32000 ||
        typeof content !== 'string' || !content) throw Error('无效的附件计划');
    const file = new File([content], name, { type: 'text/plain' });
    const bytes = new Uint8Array(await file.arrayBuffer());
    const expected = new TextEncoder().encode(content);
    if (bytes.length !== expected.length || !bytes.every((byte, i) => byte === expected[i]) ||
        await file.text() !== content) throw Error('附件文字不一致');
    const dt = new DataTransfer();
    dt.items.add(file);
    const event = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true, composed: true });
    await confirmPlan(s, turn, 'paste');
    check();
    ensureEmpty(input);
    const own = turn.own = { area: composer(input), name };
    // 轮询间隔内也要固定最先出现的节点，不能接受同名替换或一度消失的就绪标记。
    turn.watch = new MutationObserver(() => {
      try {
        check();
        if (!own.ready && (!placeholder(input) || (!uploaded(own) && own.stable !== undefined))) own.changed = true;
      } catch { own.changed = true; }
    });
    turn.watch.observe(own.area, { childList: true, subtree: true, attributes: true, characterData: true });
    if (event.clipboardData?.files.length !== 1 || input.dispatchEvent(event) || !event.defaultPrevented)
      throw Error('网页未接收附件');
    await waitFor(s, () => {
      check();
      if (!placeholder(input)) throw Error('出现草稿');
      if (!uploaded(own)) {
        if (own.stable !== undefined) throw Error('附件状态变化');
        return false;
      }
      own.stable ??= Date.now();
      return Date.now() - own.stable >= 400;
    }, '附件未就绪', turn);
    own.ready = true;
    await confirmPlan(s, turn, 'write');
    return text;
  }

  // 只看空编辑器的结构，不取草稿内容。空格、附件和不认识的节点都不当作占位符。
  function placeholder(input) {
    let nodes = input.childNodes;
    if (nodes.length === 1 && nodes[0].localName === 'p') nodes = nodes[0].childNodes;
    return !nodes.length || (nodes.length === 1 && nodes[0].localName === 'br');
  }

  function empty(input) {
    return input && !hasAttachment() && placeholder(input);
  }

  function ensureEmpty(input) {
    if (!empty(input)) throw Error('请先检查草稿或附件，未发送');
  }

  class InputError extends Error {
    constructor(truncated = false) {
      super(truncated ? '网页输入被截断' : '输入框文字或换行不一致');
      this.truncated = truncated;
    }
  }

  // Lexical 把原始换行保存在文本节点里，自动链接与文字并列。只读链接文字，不用 href。
  function lexicalText(input) {
    const p = input.firstChild;
    if (input.childNodes.length !== 1 || p.localName !== 'p' || !p.isContentEditable || !visible(p))
      throw new InputError();
    for (const part of p.childNodes) {
      if (part.nodeType !== 1 || !part.matches('span[data-lexical-text], a') ||
          !part.isContentEditable || !visible(part) ||
          part.childNodes.length !== 1 || part.firstChild.nodeType !== 3) throw new InputError();
    }
    const text = p.textContent;
    if (text !== input.innerText) throw new InputError();
    return text;
  }

  // innerText 会折叠空格并略过隐藏内容。独立读取文本节点和显式换行，再与显示结果逐字比较。
  function plainText(input) {
    function part(node) {
      if (node.nodeType === 3) return node.nodeValue;
      if (node.localName === 'br' && visible(node)) return '\n';
      throw new InputError();
    }
    const first = input.childNodes[0].localName;
    const blocks = first === 'div' || first === 'p';
    const text = [...input.childNodes].map(node => {
      if (!blocks && node.localName !== 'span') return part(node);
      // 只认同类行块，混合结构不能靠浏览器渲染的段间距猜换行。
      if ((blocks && node.localName !== first) || node.contentEditable === 'false' || !visible(node))
        throw new InputError();
      return [...node.childNodes].map(part).join('');
    }).join(blocks ? '\n' : '');
    if (text !== input.innerText) throw new InputError();
    return text;
  }

  function write(input, text, check) {
    check();
    if (!placeholder(input)) throw Error('请先检查草稿，未发送');
    input.focus();
    // 上一轮发送后 Quill 的根节点可能暂时为空。按逻辑行写段落，不依赖空白占位。
    const paragraphs = input.matches('.ql-editor');
    const lexical = input.matches('[data-lexical-editor]');
    const content = paragraphs ? document.createDocumentFragment() : document.createElement('span');
    if (paragraphs) {
      for (const line of text.split('\n')) {
        const p = document.createElement('p');
        p.append(line ? document.createTextNode(line) : document.createElement('br'));
        content.append(p);
      }
    } else {
      // 只保留本次文本的缩进和换行，避免普通编辑器按页面样式折叠空格。
      content.style.whiteSpace = 'pre-wrap';
      content.textContent = text;
    }
    // 聚焦可能恢复草稿或切换编辑器，写入前再次核对。
    check();
    if (!placeholder(input)) throw Error('请先检查草稿，未发送');
    input.replaceChildren(content);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    return () => {
      if (input.matches('.ql-editor') !== paragraphs || input.matches('[data-lexical-editor]') !== lexical)
        throw new InputError();
      if (!paragraphs) {
        // 普通编辑器提交前可能只剩空占位。
        if (placeholder(input)) return undefined;
        return lexical ? lexicalText(input) : plainText(input);
      }
      // Quill 只把独占空段的 br 当占位，空段不能靠猜补。
      const lines = [];
      for (const p of input.childNodes) {
        if (p.localName !== 'p' || !visible(p) || p.contentEditable === 'false') throw new InputError();
        if (p.childNodes.length === 1 && p.firstChild.localName === 'br') lines.push('');
        else {
          const line = p.textContent;
          if (!line || line.includes('\n') || ![...p.childNodes].every(node => node.nodeType === 3))
            throw new InputError();
          lines.push(line);
        }
      }
      return lines.join('\n');
    };
  }

  // 只等最初的空占位。见过真实差异后即使恢复也不发送，短前缀只再观察以确认截断。
  async function readyToSend(check, readBack, plain) {
    const settleMs = 400, start = Date.now();
    let prefix, seenText = false, stableSince;
    for (let i = 0; i < 75; i++) {
      check();
      const send = composerButton(sendLabel);
      const value = readBack();
      const now = Date.now();
      if (prefix !== undefined) {
        if (value !== prefix) throw new InputError();
        if (now - stableSince >= settleMs) throw new InputError(true);
      } else if (value === plain) {
        seenText = true;
        if (!send) stableSince = undefined;
        else {
          stableSince ??= now;
          if (now - stableSince >= settleMs) return send;
        }
      } else if (value && plain.startsWith(value)) {
        prefix = value;
        stableSince = now;
      } else if (value !== undefined || seenText || now - start >= settleMs) {
        throw new InputError();
      }
      // 同步占位后先核对微任务提交，再按轮询节奏复核。
      if (i === 0) await Promise.resolve();
      else await sleep(100);
    }
    throw Error('找不到稳定的发送按钮');
  }

  function request(method, path, data) {
    return new Promise((resolve, reject) => {
      const probe = path === 'health';
      const url = 'http://127.0.0.1:3182/' + (probe ? path : 'bridge/' + path);
      const fail = () => reject(Object.assign(new VerificationError('本机网页桥未响应'), { offline: true, http: true }));
      GM_xmlhttpRequest({
        method, url, anonymous: true, redirect: 'error', timeout: 5000,
        headers: probe ? { 'X-Coda-Bridge': '2' } : data ? { 'Content-Type': 'application/json' } : {},
        data: data && JSON.stringify(data),
        onerror: fail, ontimeout: fail, onabort: fail,
        onload(r) {
          if (r.finalUrl && r.finalUrl !== url) return reject(Object.assign(Error('本机网页桥地址不匹配'), { http: true }));
          if (r.status === 0) return fail();
          if (r.status === 204) return resolve({});
          // 取消与末帧上报可能交错。仅接受托管网关对这次上报的明确取消回执。
          if (r.status === 409 && ['message_stream', 'message_completed'].includes(data?.behaviour)) {
            try {
              if (JSON.parse(r.responseText).cancelledId === data.id) return resolve({ cancelled: true });
            } catch {}
          }
          if ((method === 'GET' || ['text_plan', 'message_completed'].includes(data?.behaviour)) && r.status === 200) {
            try { return resolve(JSON.parse(r.responseText)); }
            catch { return reject(Object.assign(Error('网页桥响应不匹配'), { http: true })); }
          }
          reject(Object.assign(new VerificationError(r.status === 403 ? '网页桥 HTTP 403' :
            r.status === 409 ? '网页桥 HTTP 409' : '网页桥回执异常'), { http: true }));
        },
      });
    });
  }

  // 账号序号会复用。只认 Google 账号控件上明确且唯一的账号，不读 Cookie、存储或聊天内容。
  function identity() {
    const links = all(document, 'a[href^="https://accounts.google.com/SignOutOptions"][aria-label], [data-test-id="google-account-button"][aria-label]')
      .filter(outside);
    if (links.length !== 1) return;
    const label = links[0].getAttribute('aria-label').trim();
    if (!/^(?:Google Account|Google\s*(?:账号|帐号|账户|帳戶|帳號))\s*[:：]/i.test(label)) return;
    const emails = label.match(/[^\s()<>,，（）:：@]+@[^\s()<>,，（）:：@]+/g);
    if (emails?.length === 1) return emails[0].toLowerCase();
  }

  // 开关在脚本管理器的私有存储里。账号只在当前页比对，既不存原文也不发给网关。
  const grantKey = 'coda-auto-v1';
  const canPair = typeof GM_getValue === 'function' && typeof GM_setValue === 'function' &&
    typeof GM_addValueChangeListener === 'function';
  function grant() {
    if (!canPair) return '';
    try { return GM_getValue(grantKey, ''); } catch { return null; }
  }
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  async function fingerprint(s, site, salt) {
    const bytes = new TextEncoder().encode(JSON.stringify([salt, site, s.account, s.identity]));
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return salt + '.' + Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
  }

  // 新文档没有原对话的归属证据，即使它是同账号的临时对话也不能接管。
  function noConversation() {
    return account() && location.pathname.replace(/\/$/, '') === account() &&
      !document.querySelectorAll(latest).length && !conversation().length;
  }
  function emptyPage() {
    return noConversation() && empty(editor()) && temporary() && !composerButton(stopLabel) && selectedModel(editor());
  }
  const latest = '[data-testid="latest-turn-exchange"]';
  const queryControls = ignored + ', ' + tileSelector + ', [data-testid="user-turn-actions"]';

  // 已知附件和操作栏可独立挂载。正文外的可见文字不能悄悄丢弃。
  function extraText(root, parts) {
    return [...root.childNodes].some(node => !parts.includes(node) && substantive(node) &&
      (node.nodeType === 3 || (!node.matches(queryControls) && extraText(node, parts))));
  }

  // 气泡或题文分批挂载时，正文之外只认空容器、本轮文件和已知操作。
  function questionShell(pair, query, bubble, body, view) {
    if ((!pair.numberedQuery && query.getAttribute('aria-label') !== '你') ||
        query.querySelectorAll('[data-testid="user-turn-actions"]').length > 1)
      return false;
    pair.shell ??= new Map();
    function known(root) {
      if (hasDirectText(root)) return false;
      for (const el of root.children) {
        if (el === body) continue;
        pair.shell.set(el, root);
        if (el.matches('button, [role="button"]')) {
          if (el.querySelector('button, [role="button"], input, a')) return false;
          if (el !== view && !(bubble?.contains(el) && el.ariaLabel === '展开') &&
              !(root.dataset.testid === 'user-turn-actions' && ['复制提示', '修改提示'].includes(el.ariaLabel))) return false;
          continue;
        }
        if (el.localName !== 'div') return false;
        if (el !== bubble && el.getAttributeNames().some(name =>
            name !== 'class' && !(name === 'data-testid' && el.dataset.testid === 'user-turn-actions'))) return false;
        if (!known(el)) return false;
      }
      return true;
    }
    return known(query);
  }

  const collapsed = body => !!body?.closest('[data-testid="user-prompt-bubble"]')?.querySelector('button[aria-label="展开"]');

  // 按原始文本节点和显式换行还原，独占一段的 br 仅为空行占位。
  // waiting 是还没挂全。folded 是只剩开头又没有别的证据，pending 是证据还没到。undefined 是真的不符。
  function questionState(body, pair) {
    const modern = body.matches('[data-testid="user-prompt-content"]');
    // 折叠可能把后面的段落藏起来，藏起的仍是题文。
    const paragraphs = modern ? [...body.querySelectorAll(':scope > p')] : all(body, ':scope > p');
    function line(root) {
      const shown = visible(root);
      return [...root.childNodes].map(node => {
        if (node.nodeType === 3) return node.nodeValue;
        if (node.nodeType !== 1 || (shown && !visible(node)) || node.matches(queryControls)) return '';
        return node.localName === 'br' ? '\n' : line(node);
      }).join('');
    }
    if (!paragraphs.length && body.matches('user-query')) {
      const text = line(body);
      return text === pair.question ? 'ready' : text === '' ? 'waiting' : undefined;
    }
    if (extraText(body, paragraphs)) return;
    if (!paragraphs.length) return 'waiting';
    const expected = modern ? pair.question.split('\n') : [];
    // 单个 NBSP 只能占原文对应的空行。分批挂载必须逐段核对整行，不能按字符串前缀放行。
    const lines = paragraphs.map(p => p.childNodes.length === 1 && p.firstChild.localName === 'br' ? '' : line(p));
    const shown = lines.map((value, i) => expected[i] === '' && value === '\u00a0' && paragraphs[i].firstChild.nodeType === 3 ? '' : value);
    const segmented = paragraphs.length <= expected.length && paragraphs.length === body.children.length &&
      paragraphs.every((p, i) => p.dir === 'ltr' && shown[i] === expected[i]);
    const complete = segmented ? lines.length === expected.length : lines.join('\n') === pair.question;
    const strict = segmented && paragraphs.every(p => p.childNodes.length === 1 &&
      (p.firstChild.nodeType === 3 || p.firstChild.localName === 'br'));
    // 节点换过或文字变过。整段题文仍与原文相同就是同文重挂，改记新节点。
    const changed = pair.lines?.some(({ node, child, value }, i) =>
      node !== paragraphs[i] || node.firstChild !== child || node.textContent !== value);
    let state;
    if (complete && (!pair.lines || pair.questionReady || strict)) {
      state = 'ready';
      if (changed) pair.questionCode = 'question_remounted';
      else if (collapsed(body)) pair.questionCode ??= 'question_collapsed';
    } else if (strict && !changed && !pair.questionReady) state = 'waiting';
    // 只剩开头时，前缀相符不算数，须有本轮请求证明发出的就是这段题文。
    if (modern && (!state || (state === 'waiting' && collapsed(body)))) {
      const start = shown.join('\n').replace(/\s*(?:…|\.{3})$/, '');
      const folded = start.trim() && pair.question.startsWith(start);
      if (folded && pair.asked) {
        state = 'ready';
        pair.questionCode = 'question_collapsed_sent';
      } else if (folded && !state)
        return pair.questionReady && pair.text === undefined && pair.asked === undefined ? 'pending' : 'folded';
    }
    if (state && modern && (changed || pair.lines?.length !== paragraphs.length))
      pair.lines = paragraphs.map(node => ({ node, child: node.firstChild, value: node.textContent }));
    return state;
  }

  // 最新轮可直接挂问答，也可在带 id 的外层下仅包一层 div。先出现的空壳也要固定。
  function matchExchange(pair, exchange, query, reply) {
    if (!exchange || (pair.exchange && pair.exchange !== exchange)) return false;
    // 嵌套问答可先于外层编号出现。已有编号和旧版直挂容器的身份仍须保持不变。
    if ((pair.exchangeId || pair.parent === exchange) && pair.exchangeId !== exchange.id) return false;
    const article = exchange.closest('article');
    if (!article || (pair.article && pair.article !== article) ||
        (exchange.id && document.querySelectorAll('#' + CSS.escape(exchange.id)).length !== 1)) return false;
    if (hasDirectText(exchange) || (!query && exchange.localName !== 'div')) return false;
    let parent;
    if (exchange.firstElementChild?.localName === 'div') {
      parent = exchange.firstElementChild;
      if (exchange.localName !== 'div' || /\s/.test(exchange.id) || exchange.children.length !== 1 ||
          parent.getAttributeNames().some(name => name !== 'class') || hasDirectText(parent)) return false;
    } else if (query) parent = exchange;
    else if (exchange.children.length) return false;
    if (pair.parent && pair.parent !== parent) return false;
    const parts = parent && [...parent.children].filter(el => !retired(el));
    if (parts && (parts[0] !== query || parts[1] !== reply || parts.length > 2)) return false;
    Object.assign(pair, { exchange, exchangeId: exchange.id, parent, article });
    return true;
  }

  // 一次核验的冲突：text 是分类说明，code 是题文诊断码，只有题文冲突才有。
  const exchangeIssue = { text: '问答外层或编号不符' };
  const replyIssue = { text: '回答节点或编号不符' };
  const queryIssue = { text: '问题节点不符' };
  const fileIssue = { text: '问题附件不符' };
  // 账号、临时页或会话地址变了，不是问答本身的冲突。
  const moved = { moved: true };
  // 诊断码只随抛出的错误走，不留在问答或会话上，后来的别的错误不会沾上。blocked 是交给 Pi 的原因，归不了类就是 page。
  // 折叠后无法核实不等于文字被改，单独算一种。
  const conflictError = (conflict, Type, text = conflict.text) => Object.assign(new Type(text), { code: conflict?.code,
    blocked: conflict?.code === 'question_collapsed_unverified' ? 'folded' : conflict?.code ? 'question' : conflict?.moved || !temporary() ? 'session' : 'page' });

  // 只接受同一容器中按顺序出现的一问一答。新一轮开始后，上一轮不再带 latest 标记。
  function pairConflict(pair, query, reply, current) {
    if (!query || (pair.query && query !== pair.query) ||
        !query.matches(questions) || query.matches(answers) || !visible(query) ||
        query.matches(editable) || query.querySelector(editable)) return queryIssue;
    const parent = query.parentElement;
    if (!outside(parent) || parent.closest('nav, aside, ' + ignored)) return exchangeIssue;
    const author = 'data-message-author-role';
    if (/^Gemini(?: \(turn .+\))?$/i.test(query.getAttribute('aria-label')?.trim()) ||
        (query.hasAttribute(author) && query.getAttribute(author) !== 'user')) return queryIssue;
    if (pair.reply && reply !== pair.reply) return replyIssue;
    if (reply && (/^(?:你|您|You)$/i.test(reply.getAttribute('aria-label')?.trim()) ||
        (reply.hasAttribute(author) && reply.getAttribute(author) !== 'assistant') ||
        !reply.matches(answers + ', ' + bodies) || reply.matches(questions) ||
        reply.parentElement !== parent || reply.matches(editable) || reply.querySelector(editable))) return replyIssue;
    const article = parent.closest('article');
    let bubble, view, answer, answerId, body = query;
    if (query.matches('section[data-test-id="user-query"]')) {
      if (reply && !reply.matches('section[data-test-id="model-response"]')) return replyIssue;
      // 轮次由已核验的历史决定。允许补上本轮标签，已有轮次不能消失或改变。
      const suffix = '（第 ' + pair.number + ' 轮）';
      const q = query.getAttribute('aria-label'), a = reply?.getAttribute('aria-label');
      if (q === '你' + suffix) pair.numberedQuery = true;
      else if (pair.numberedQuery || (q && !/^(?:你|您|You)$/i.test(q))) return { text: '问答角色或轮次不符' };
      if (a === 'Gemini' + suffix || a === 'Gemini (turn ' + pair.number + ')') pair.numberedReply = true;
      else if (pair.numberedReply || (a && a !== 'Gemini')) return { text: '问答角色或轮次不符' };
      const exchanges = current ? document.querySelectorAll(latest) : [pair.exchange];
      if (exchanges.length !== 1 || !matchExchange(pair, exchanges[0], query, reply)) return exchangeIssue;
      if (reply) {
        const roots = [...reply.querySelectorAll(responseBody)].filter(el => !retired(el));
        [answer] = roots;
        answerId = answer?.dataset.modelResponseTurnId;
        if (roots.length > 1 || (answer && answer.parentElement !== reply) ||
            (pair.answer && pair.answer !== answer) || (pair.answerId && pair.answerId !== answerId) ||
            (answerId && document.querySelectorAll('[data-model-response-turn-id="' + CSS.escape(answerId) + '"]').length !== 1))
          return replyIssue;
        if (answer && !answerId && (reply.dataset.turnStatus !== 'generating' || reply.children.length !== 1 ||
            hasDirectText(reply) || answer.childNodes.length)) return replyIssue;
      }
      const views = query.querySelectorAll('button[aria-label^="查看文件“"], [role="button"][aria-label^="查看文件“"]');
      [view] = views;
      if (views.length > 1 || (pair.view && pair.view !== view) ||
          (view && (!pair.fileName || view.getAttribute('aria-label') !== '查看文件“' + pair.fileName + '”'))) return fileIssue;
      const bubbles = query.querySelectorAll('[data-testid="user-prompt-bubble"]');
      const parts = [...query.querySelectorAll('[data-testid="user-prompt-content"]')];
      [bubble] = bubbles;
      [body] = parts;
      if (pair.shell) {
        for (const [node, owner] of pair.shell) if (node.parentElement !== owner || !query.contains(node)) return queryIssue;
      }
      if (bubbles.length > 1 || parts.length > 1 || extraText(query, parts) ||
          (body && (!bubble?.contains(body) || !visible(body) || body.closest(queryControls)))) return queryIssue;
    } else if (pair.exchange || !query.matches('user-query') || (current && document.querySelectorAll(latest).length)) return exchangeIssue;
    if (pair.query && (parent !== pair.parent || article !== pair.article || (pair.bubble && bubble !== pair.bubble) ||
        (pair.body && !body))) return queryIssue;
    const state = body ? questionState(body, pair) : 'waiting';
    const verified = state === 'ready';
    if (!state || state === 'folded' || (pair.questionReady && state === 'waiting'))
      return { text: '问题文字或分段不符', code: state === 'folded' ? 'question_collapsed_unverified' : 'question_mismatch' };
    // 同一气泡里的正文容器只能整段同文重挂。
    if (pair.body && body !== pair.body && !verified) return queryIssue;
    const mounting = state === 'waiting' && (pair.lines || (!bubble && !body && query.childNodes.length));
    if (pair.shell || mounting) {
      const name = pair.fileName;
      if (query.querySelector('file-preview, ' + tileSelector) ||
          (view && !['', 'TXT', name, 'TXT' + name, name + 'TXT', view.ariaLabel].includes(view.textContent.trim()))) return fileIssue;
      if (!questionShell(pair, query, bubble, body, view)) return { text: '问题控件不符' };
    }
    if (pair.text !== undefined) {
      if (answer !== pair.answer || !visible(reply) || pair.status !== reply.getAttribute('data-turn-status') ||
          readReply(reply).text !== pair.text) return replyIssue;
      return;
    }
    // 已核实题文也不能跳过嵌套外层的编号。等待期间先完成的回答同样要防改写。
    const ready = verified && (!pair.exchange || parent === pair.exchange || !!pair.exchangeId);
    if (reply && (pair.pendingText || (!ready && reply.getAttribute('data-turn-status') === 'settled'))) {
      const text = readReply(reply).text;
      if (pair.pendingText && (reply.getAttribute('data-turn-status') !== 'settled' || text !== pair.pendingText)) return replyIssue;
      pair.pendingText = text;
    }
    Object.assign(pair, { query, parent, article, bubble, view, body, reply, questionReady: verified || pair.questionReady, ready, answer, answerId });
  }

  function historyConflict(history, nodes, idle) {
    for (const [i, pair] of history.entries()) {
      const conflict = pairConflict(pair, nodes[i * 2], nodes[i * 2 + 1], idle && i === history.length - 1);
      if (conflict) return conflict;
    }
  }

  // 返回冲突。没有冲突时仍要等 pair.ready，不能交回未核实的回答。
  function observePair(turn) {
    // 点了重新生成、新回答还没出现时，网页可以沿用或换掉回答节点。问题和外层仍须是原来的。
    if (turn.renewal) Object.assign(turn.pair, { reply: undefined, answer: undefined, answerId: undefined,
      numberedReply: undefined, pendingText: undefined });
    const nodes = conversation();
    const offset = turn.history.length * 2;
    const past = historyConflict(turn.history, nodes, false);
    if (past) return { text: '前轮问答已变化', code: past.code };
    if (nodes.length > offset + 2) return exchangeIssue;
    const query = nodes[offset], reply = nodes[offset + 1];
    const previous = turn.history.at(-1);
    if (!query || query === turn.placeholder) {
      if (turn.pair.query || reply) return queryIssue;
      const exchanges = document.querySelectorAll(latest);
      if (exchanges.length > 1) return exchangeIssue;
      // 旧轮可能先撤去标记，再挂新轮，期间不能把旧回答交给本轮。
      if (!exchanges.length || exchanges[0] === previous?.exchange) return turn.pair.exchange ? exchangeIssue : undefined;
      if (!matchExchange(turn.pair, exchanges[0])) return exchangeIssue;
    } else {
      const issue = pairConflict(turn.pair, query, reply, true);
      if (issue) return issue;
    }
    if (previous && (turn.pair.article !== previous.article ||
        (turn.pair.exchange && turn.pair.exchange === previous.exchange))) return exchangeIssue;
    if (turn.renewal && turn.pair.reply) renewed.add(turn.pair.reply);
  }

  function pageAnchor(turn, text) {
    const status = turn.pair.reply.getAttribute('data-turn-status');
    return { href: location.href, history: [...turn.history, { ...turn.pair, text, status }] };
  }

  // 页面仍停在本会话的问答上时没有返回值。各处都最后才核对它，带码就说明只有题文不符。
  function pageConflict(s) {
    if (!s.used) return (s.auto ? noConversation() : location.pathname.replace(/\/$/, '') === s.account && blank()) ? undefined : moved;
    if (!s.page || s.page.href !== location.href) return moved;
    const nodes = conversation();
    return nodes.length === s.page.history.length * 2 ? historyConflict(s.page.history, nodes, true) : exchangeIssue;
  }
  function checkIdle(s) {
    let conflict;
    if (!live(s) || !temporary() || composerButton(stopLabel) || !selectedModel(editor()) || (conflict = pageConflict(s)))
      throw conflictError(conflict, Error, '账号、临时页或连接授权已改变');
    ensureEmpty(editor());
  }

  async function handshake(s) {
    checkIdle(s);
    const health = await request('GET', 'health');
    const { site, epoch } = health.auto ?? {};
    if (health.codaManaged !== true || !uuid.test(site) || !uuid.test(epoch))
      throw Error('请检查本机托管网关版本');
    const salt = s.enroll ? crypto.randomUUID() : s.grant.split('.')[0];
    if (!uuid.test(salt)) throw Error('请重新开启自动连接');
    const digest = await fingerprint(s, site, salt);
    checkIdle(s);
    if (s.enroll) {
      // 只有本人点击专用按钮、账号与空白临时页经异步检查后仍未改变才落盘。
      if (health.connected !== false || health.busy !== false) throw Error('请先检查已有连接');
      if (grant() !== '' || !emptyPage()) throw Error('授权或页面已改变');
      GM_setValue(grantKey, digest);
      s.grant = digest;
      s.enroll = false;
      updateSwitch();
    }
    if (s.grant !== digest || !live(s)) throw Error('账号或本机托管授权不匹配');
    s.site = site;
    if (s.epoch && s.epoch !== epoch) {
      s.id = crypto.randomUUID();
      s.lastId = 0;
      s.completedId = null;
    }
    s.epoch = epoch;
  }

  let session;
  const button = document.createElement('button');
  button.type = 'button';
  button.style.cssText = 'position:fixed;right:14px;bottom:12px;z-index:2147483647;padding:6px 14px;border-radius:18px;border:1px solid #809590;font:13px system-ui;color:white;cursor:pointer';
  function show(text, active = false) {
    button.textContent = text;
    button.style.background = active ? '#12604e' : '#30343a';
  }
  const version = typeof GM_info === 'object' ? GM_info.script.version : undefined;

  // 黑匣子的页面现场：问答节点的角色与结构、回答状态标记和档位读数，不含正文或 HTML。
  function domSummary() {
    const nodes = conversation();
    return { model: selectedModel(editor()), temporary: temporary(), generating: !!composerButton(stopLabel),
      latest: document.querySelectorAll(latest).length, count: nodes.length,
      nodes: nodes.slice(-4).map(node => ({
        role: node.matches(questions) ? 'question' : node.matches(answers) ? 'answer' : 'other',
        tag: node.localName, label: node.getAttribute('aria-label'), testId: node.getAttribute('data-test-id'),
        status: node.getAttribute('data-turn-status'),
        children: Array.from(node.children ?? [], child => child.localName).slice(0, 8),
      })) };
  }

  // 记录随下一条回报捎给声明支持的网关，旧网关按原格式回报。读取失败不影响本轮。
  // 正文只用最近一次通过核验的快照，核验失败或断开时不从当前页面另取。
  function note(s, stage, fields) {
    if (!s.diagnostics) return;
    try {
      const { source, reason, detail, marks } = s.turn?.capture?.choose() ?? {};
      // 回答状态变化频繁，网络捕获只随发送和各种结束事件带一次。
      s.trace.push({ at: Date.now(), stage, id: s.turn?.id ?? s.lastId, version, ...fields,
        answer: s.turn?.answer, network: stage === 'answer' ? undefined : s.turn?.capture?.summary(), dom: domSummary(),
        // 重新生成期间网页发出的上传请求数，用来核对有没有重传附件。
        uploads: stage !== 'answer' && regenerating(s.turn) ? s.turn.capture.uploads() : undefined,
        // 选源只在完成或失败时才有定论。
        delivery: source && ['complete', 'error'].includes(stage) ? { source, reason, detail, marks } : undefined });
    } catch {}
  }

  // 本次尝试是否由重新生成而来。同一轮之后的工具重写不算。
  const regenerating = turn => !!turn?.regenerated && turn.regenerated === turn.attempt;
  // 本轮中断但不能算回答失败时，交给 Pi 的原因。
  function interruption(s, cause) {
    if (!s.diagnostics || !s.turn?.sent) return;
    if (s.turn.intervened) return 'user';
    return regenerating(s.turn) && !['question', 'folded', 'session', 'user'].includes(cause) ? 'unclear' : cause;
  }

  function post(s, behaviour, fields = {}) {
    const trace = s.trace.splice(0);
    return request('POST', 'message', { behaviour, ...fields, ...(trace.length && { trace }),
      tabId: s.id, href: location.origin + s.account });
  }
  function authorized(s) {
    return s.account === account() && (!s.auto || s.grant === grant()) && s.identity === identity();
  }
  function live(s) { return s === session && !s.failing && authorized(s); }
  function stop(s) {
    endCapture();
    s.turn?.watch?.disconnect();
    if (s.turn?.sent && s.turn.href === location.href && authorized(s) && temporary() &&
        !observePair(s.turn) && s.turn.pair.ready && !hasAttachment(s.turn.own)) {
      composerButton(stopLabel)?.click();
      if (session === s && s.turn.pair.reply) s.page = pageAnchor(s.turn, readReply(s.turn.pair.reply).text);
    }
    s.working = false;
    s.turn = null;
    s.completedId = null;
    s.plan = undefined;
    s.prompt = '';
  }
  function disconnect(s, reason, cause) {
    if (session !== s) return;
    session = null;
    const blocked = s.failing ? undefined : interruption(s, cause);
    // 发过消息，或已往输入框写入、上传的页不能再连。没用过的空白页可以直接重连。
    const spent = s.used || ['upload', 'write'].includes(s.turn?.stage);
    if (s.working) {
      reason += ' · 本轮结果未确认，未自动重发';
      if (s.turn?.sent && s.turn.returningTools) reason += ' · 工具已执行，请勿重复执行';
    }
    if (s.turn?.uploading) reason += ' · 文件可能已上传给 Google，请勿手动发送残留内容或重复执行工具';
    if (s.working || s.turn) note(s, 'disconnect', { text: reason });
    stop(s);
    show(reason + (spent ? ' · 恢复连接请另开一个空白临时对话' : ' · 点击连接'));
    if (s.polled && !s.claiming) post(s, 'disconnect', { blocked }).catch(() => {});
    s.release?.();
  }

  async function waitFor(s, find, error, turn = null) {
    for (let i = 0; i < 75; i++) {
      if (!live(s) || (turn && s.turn !== turn)) throw Error('本轮已取消');
      const result = find();
      if (result) return result;
      await sleep(100);
    }
    throw error instanceof Error ? error : Error(error);
  }

  // 只在模型按钮关联的菜单中选档。页面可能把子菜单渲染在独立的浮层中。
  function linkedMenu(trigger) {
    const menus = all(document, '[role="menu"]').filter(menu => {
      if (!outside(menu) || menu.closest('nav, aside')) return false;
      const controls = trigger.getAttribute('aria-controls');
      if (controls) return controls === menu.id;
      const by = menu.getAttribute('aria-labelledby');
      if (by) return by === trigger.id;
      return menu.getAttribute('aria-label') === label(trigger);
    });
    if (menus.length > 1) throw new SelectionError('网页模型菜单不唯一');
    return menus[0];
  }

  // innerText 还包含 aria-hidden 图标的字体名（如 keyboard_arrow_right）。
  // 只忽略不可见的内容，保留完整选项名和说明，避免按前缀误选。
  function menuLabel(el) {
    const name = el.getAttribute('aria-label')?.trim();
    if (name) return name.replace(/\s+/g, ' ');
    const parts = [];
    function collect(node) {
      for (const child of node.childNodes) {
        if (child.nodeType === 3 && visible(node)) parts.push(child.nodeValue);
        else if (child.nodeType === 1) collect(child);
      }
    }
    collect(el);
    return parts.join(' ').trim().replace(/\s+/g, ' ');
  }

  function menuItems(menu) {
    return all(menu, '[role="menuitemradio"], [role="menuitem"], [role="menuitemcheckbox"]')
      .filter(el => outside(el) && el.closest('[role="menu"]') === menu);
  }

  function menuItem(menu, pattern) {
    if (!menu) return;
    const items = menuItems(menu).filter(el => pattern.test(menuLabel(el)));
    if (items.length > 1 || (items.length && !enabled(items[0]))) throw new SelectionError('网页模型选项不明确或不可用');
    return items[0];
  }

  const families = new Map([
    ['gemini-web-hydrogen', 'Hydrogen'],
    ['gemini-web-neon', 'Neon'],
    ['gemini-web-carbon', 'Carbon'],
  ]);
  const levels = new Map([['low', ''], ['medium', ' 中'], ['high', ' 高']]);
  const knownModel = model => /^(Hydrogen|Neon|Carbon)( [中高])?$/.test(model);

  function targetModel(target) {
    if (target === undefined) return;
    const family = families.get(target?.model);
    if (!family || !levels.has(target.effort)) throw Error('不支持的网页模型或推理强度，未发送');
    return family + levels.get(target.effort);
  }

  // 只操作明确关联的菜单，不按序号选档。低强度在主按钮上只显示模型名。
  async function selectModel(s, turn, current, expected) {
    const [family, level = '低'] = expected.split(' ');
    const path = location.pathname;
    const failure = new SelectionError('无法确认网页模型和强度');
    const check = () => {
      let conflict;
      if (!live(s) || s.turn !== turn || location.pathname !== path || !temporary() || composerButton(stopLabel) ||
          (conflict = pageConflict(s))) throw conflictError(conflict, Error, '对话页面已切换或正在生成');
      const input = editor();
      ensureEmpty(input);
      return modelButton(input);
    };
    const wait = find => waitFor(s, () => find(check()), failure, turn);
    const item = (trigger, pattern, model) => wait(current => {
      if (current?.model !== model || !trigger.isConnected) throw failure;
      return menuItem(linkedMenu(trigger), pattern);
    });
    const open = model => {
      const current = check();
      if (current?.model !== model || !enabled(current.el) || all(document, '[role="menu"]').length)
        throw failure;
      current.el.click();
      return current.el;
    };
    if (!knownModel(expected) || (current !== '自动' && !knownModel(current))) throw failure;
    const familyOf = value => value?.split(' ')[0];
    if (familyOf(current) !== family) {
      const trigger = open(current);
      const choices = {
        Hydrogen: /^(?:日常帮助 *)?4 Hydrogen(?: *日常帮助)?$/,
        // 只接受已核实的完整无版本标签。
        Neon: /^(?:更深入的分析 Neon|(?:更深入的分析 *)?4 Neon(?: *更深入的分析)?)$/,
        Carbon: /^(?:代码和复杂工作 Carbon|代码和复杂工作 *4 Carbon|4 Carbon(?: *代码和复杂工作)?)$/,
      };
      const option = await item(trigger, choices[family], current);
      if (check()?.model !== current || !option.isConnected) throw failure;
      option.click();
      current = await wait(next => next && familyOf(next.model) === family &&
        !all(document, '[role="menu"]').length && next.model);
    }
    if (current !== expected) {
      if (!knownModel(current)) throw failure;
      const trigger = open(current);
      const previous = current.split(' ')[1] || '低';
      const submenu = await item(trigger, new RegExp('^思考等级 *' + previous + '$'), current);
      const root = linkedMenu(trigger);
      if (check()?.model !== current || !root || !submenu.isConnected || submenu.closest('[role="menu"]') !== root)
        throw failure;
      submenu.focus();
      if (!linkedMenu(submenu)) submenu.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, bubbles: true, cancelable: true,
      }));
      const choices = { 低: /^低(?: *快速、高效)?$/, 中: /^中(?: *深度适中)?$/, 高: /^高(?: *超级详尽)?$/ };
      const option = await wait(next => {
        if (next?.model !== current || next.el !== trigger || linkedMenu(trigger) !== root) throw failure;
        if (submenu.isConnected) return menuItem(linkedMenu(submenu), choices[level]);
        // 窄屏会移除“思考等级”入口并在原菜单内显示强度。只认同一个菜单和已核实的原档位。
        if (submenu.getAttribute('aria-haspopup') !== 'menu') throw failure;
        const target = menuItem(root, choices[level]);
        if (!target) return;
        const checked = menuItems(root).filter(el => el.getAttribute('aria-checked') === 'true');
        if (checked.length !== 1 || checked[0].getAttribute('role') !== 'menuitemradio' ||
            !choices[previous].test(menuLabel(checked[0])) || target.getAttribute('role') !== 'menuitemradio' ||
            target.getAttribute('aria-checked') !== 'false') throw failure;
        return target;
      });
      if (check()?.model !== current || !option.isConnected) throw failure;
      option.click();
    }
    await wait(next => next?.model === expected && !all(document, '[role="menu"]').length);
  }

  async function fresh(s, target) {
    const check = () => {
      const input = editor();
      ensureEmpty(input);
      if (!target) return checkModel(s.model, input);
      const model = selectedModel(input);
      if (model !== '自动' && !knownModel(model)) throw new SelectionError('无法确认网页模型档位');
    };
    if (composerButton(stopLabel)) throw Error('网页正在生成');
    check();
    if (temporary() && blank()) return;
    if (!s.used) throw Error('请先打开空白临时对话');
    const find = pattern => controls().find(el => enabled(el) && pattern.test(label(el)));
    const next = find(newChat);
    if (!next) throw Error('请手动新建临时对话');
    show('Bridge active · 新对话可能重置为「自动」，请核对模型 · 点击断开', true);
    s.opening = true;
    next.click();
    const ready = await waitFor(s, () => blank() && editor() && (find(temporaryOn) || temporary()), '请确认离开上个临时对话');
    if (ready !== true) ready.click();
    await waitFor(s, () => temporary() && blank() && editor(), '请打开空白临时对话');
    check();
    s.used = false;
    s.page = null;
    s.google = undefined;
  }

  // 点击后立即核验，不能等发送回执返回后才发现空壳期间的切页。
  function observeTurn(s, turn) {
    if (!authorized(s) || !temporary()) return { ...moved, text: '临时页或账号核验失败' };
    const waiting = turn.pair.exchange && !turn.pair.ready;
    // 重新生成另有一次请求，题文仍以原来那次为证。
    if (!regenerating(turn)) turn.pair.asked = turn.capture.asked(turn.pair.question);
    const issue = observePair(turn);
    if (location.href === turn.href) return issue;
    // 新对话首次发送后可能由 /app 原地切到 /app/<id>。
    const renamed = !turn.sawFailure && !waiting && !turn.history.length && turn.path.replace(/\/$/, '') === s.account &&
      location.pathname.startsWith(s.account + '/') && /^\/[^/]+$/.test(location.pathname.slice(s.account.length));
    // 其他换址是换了会话，不算题文的问题，不带诊断码。
    if (issue) return renamed ? issue : { ...moved, text: issue.text };
    if (!renamed || !turn.pair.ready) return { ...moved, text: '临时页地址已变化' };
    turn.href = location.href;
    turn.path = location.pathname;
  }

  const retryLabel = /^(?:redo|retry|try again|regenerate(?: response)?|重做|重试|重新生成(?:回答|回复)?|重試|重新產生(?:回覆|回應)?)$/i;
  const attention = '[role="dialog"], [role="alertdialog"], a[href^="https://accounts.google.com/ServiceLogin"], a[href^="https://consent.google.com"]';

  // executeGraphqlStream 各层错误合起来的原因。独立纯函数。含义取自 2026-12 的页面代码，没有真实错误样本。
  // Bard 错误码的编号和名称见 boq-xqG9Nd,ERTlm.js 的 XZb（2032 行）。
  function googleVerdict(errors) {
    // 额度、地区、模式和账号类，重试没有用。只要出现过，就以最先出现的为准。
    const banned = [
      ['thinking', [1037, 1055, 1069], /^USER_OUT_OF_\w*THINKING_PROMPT_QUOTA$/],
      ['storage', [1031, 1032], /^USER_OUT_OF_(STORAGE|DRIVE)_QUOTA$/],
      ['quota', [1023, 1030, 1036, 1053, 1056, 1068, 1071, 1075, 1087, 1093, 1094, 1161, 1173], /^USER_OUT_OF_/],
      ['mode', [1050], /^MISMATCHED_BARD_MODE$/],
      ['region', [1060], /^NOT_AVAILABLE_IN_LOCATION$/],
      ['account', [1033, 1034, 1035, 1040, 1041, 1042, 1043, 1044, 1054, 1057, 1061, 1062, 1063, 1064, 1065, 1070, 1214],
        /^(NOT_AVAILABLE_|REQUIRES_|TOS_NOT_ACCEPTED$)/],
    ];
    // 页面两处重试判断都列为可重试的只有这两种：boq-xqG9Nd,ERTlm.js 的 oxe 与 wLe，shared-ffc697a0-D3eJ3OFR.js 的 ei 与 ai（Bard 码减 1000）。
    // CANCELLED、UNKNOWN、ABORTED 只有后者认；INTERNAL（1013）和 TPU_OVERLOAD（1155）等过载码则被后者的 $r 明确排除。
    const transient = new Map([['DEADLINE_EXCEEDED', 4], [1004, 4], ['UNAVAILABLE', 14], [1014, 14]]);
    const valuesOf = ({ codes, bardErrorCodes }) => [...codes, ...bardErrorCodes];
    const fatal = errors.flatMap(valuesOf).map(value => banned.find(([, codes, name]) => codes.includes(value) || name.test(value))?.[0]).find(Boolean);
    if (fatal) return fatal;
    // 回答已带完成标记后才出现的，只认上面这些。
    const current = errors.filter(({ late }) => !late).map(error => [...new Set(valuesOf(error).map(value => transient.get(value)))]);
    if (!current.length) return;
    // 每条错误的所有值都要指向同一种临时故障，没有值、认不出或互相矛盾的都不算。
    return current.every(([kind, ...rest]) => kind && !rest.length) ? 'temporary' : 'unconfirmed';
  }

  // 网络响应能否证明本轮已送达，以及它带来的失败原因 cause。归属不符时错误码一律不用。failed 是不必等网页标错就算失败的原因。
  // 属于本轮的禁止重试错误码只要出现过就算失败，1013 则不算在已带完成标记的回答头上。
  function networkFailure(turn) {
    const { status, reason, http, errorCode, completed, transport, matched, failure, errors, settled } = turn.capture.summary();
    const ambiguous = status === 'ambiguous';
    if (transport === 'graphql') {
      // 新传输的临时故障要等网页也标错。没有确认是临时故障的，一律不重新生成。
      const verdict = ambiguous ? undefined : googleVerdict(errors);
      // 有读不懂的内容时，漏掉的可能是别的错误码，除了已经出现的禁止码都算未确认。
      const cause = status === 'unparsable' && (!verdict || verdict === 'temporary') ? 'unconfirmed' : verdict;
      // 临时故障还要等本轮响应确认收完整，后面可能跟着禁止码。
      const delivered = (['captured', 'truncated'].includes(status) || (status === 'unparsable' && !!failure)) && http === 200 && !!matched;
      return { delivered, ambiguous, cause, errors,
        fatal: !!cause && !['temporary', 'unconfirmed'].includes(cause), unconfirmed: cause !== 'temporary', incomplete: !settled,
        failed: verdict && cause !== 'temporary' ? cause : undefined };
    }
    const delivered = ['captured', 'truncated'].includes(status) && http === 200;
    const known = ambiguous ? undefined : codeReasons.get(errorCode);
    const fatal = !!known && known !== 'temporary';
    return { delivered, ambiguous, fatal, cause: fatal || delivered ? known : undefined, code: fatal || delivered ? errorCode : undefined,
      failed: fatal || (delivered && reason !== 'still_open' && !completed) ? known : undefined };
  }

  // 本轮失败后能不能重新生成。页面、账号和问答归属已由 observeTurn 核对，尚未交付由网关在点击前确认。
  function recovery(s, turn, network) {
    const controls = turn.pair.ready && turn.pair.reply ? all(turn.pair.reply, 'button, [role="button"]') : [];
    const found = controls.filter(el => retryLabel.test(label(el)));
    const blocked = turn.intervened ? 'user' : turn.regenerated ? 'repeated' :
      network.fatal ? 'code' :
      network.ambiguous ? 'ambiguous' : !network.delivered ? 'undelivered' : network.unconfirmed ? 'unconfirmed' : network.incomplete ? 'incomplete' :
      selectedModel(editor()) !== (turn.target || s.model) ? 'model' :
      all(document, attention).length ? 'attention' : composerButton(stopLabel) ? 'generating' :
      found.length > 1 ? 'multiple' : !found.length || !enabled(found[0]) ? 'missing' : undefined;
    // 找不到时记下回答里实际有哪些按钮，便于核对真实网页。
    const buttons = (found.length ? found : controls.slice(0, 12)).map(el => ({ label: label(el).slice(0, 40),
      testId: el.getAttribute('data-test-id'), popup: el.getAttribute('aria-haspopup'), enabled: enabled(el),
      matched: found.includes(el), within: el.parentElement?.localName }));
    return { blocked, buttons, button: found[0] };
  }

  // 只点网页自带的按钮，不重发消息。点击后同一指令换尝试序号，重新武装网络捕获。
  function regenerate(s, turn, button) {
    const { reply, answer } = turn.pair;
    superseded.add(reply);
    if (answer) superseded.add(answer);
    turn.renewal = { reply, answer, idleAt: Date.now() };
    turn.attempt++;
    Object.assign(turn, { regenerated: turn.attempt, sawFailure: false, seen: undefined, answer: undefined, stage: 'regenerate' });
    armCapture(s, turn);
    button.click();
    note(s, 'regenerate', { step: 'clicked' });
    return monitor(s, turn);
  }

  // 重新生成后，网页上的正文是否确属新的一次生成。只发出请求不算，须有本次响应，且正文没在点击前出现过。
  // 新回答与旧版逐字相同时，只有完整的网络原文能证明。
  const ownsReply = (turn, text, network, choice) => !regenerating(turn) ||
    (network.delivered && (choice.source === 'network' || !turn.texts.has(text)));

  // 点击后网页可能还留着旧版回答。返回 true 表示眼前的不能算新一次生成的结果。
  function awaitingRenewal(turn, current, busy, network, choice) {
    const { renewal, pair } = turn;
    const failing = !!(current?.statusFailed || current?.failed);
    renewal.left ||= !(failing && pair.reply === renewal.reply && pair.answer === renewal.answer);
    if (busy) renewal.idleAt = Date.now();
    if (failing ? renewal.left || (network.delivered && !busy) : !current?.text || ownsReply(turn, current.text, network, choice)) {
      // 新正文已出现，此后节点和文字按平常的规则固定。
      if (!failing && current?.text && !turn.texts.has(current.text)) turn.renewal = undefined;
      return false;
    }
    if (Date.now() - renewal.idleAt > 10_000) throw new VerificationError('重新生成后没有确认到新回答');
    return true;
  }

  // 收完整条回答才交付。等待期间按时发空增量，网关据此知道本轮还在生成，也能带回取消。
  async function monitor(s, turn) {
    const beatMs = 15_000, networkGrace = 5000;
    let beatAt = Date.now(), aliveAt = 0;
    let last = '', changedAt = Date.now(), pending = false, sawStop = false, sawCodeControls = false;
    let failedAt, failedText, notice = false, codeAt, confirmed = false;
    while (live(s) && s.turn === turn) {
      // 网关的确认只对紧接着的这一次核对有效。
      const cleared = confirmed;
      confirmed = false;
      const issue = observeTurn(s, turn);
      if (issue) throw conflictError(issue, VerificationError);
      if (turn.own && !turn.own.area.contains(turn.own.tile)) turn.own = undefined;
      if (hasAttachment(turn.own) || (turn.own && (Date.now() - turn.sentAt > 3000 || !uploaded(turn.own))))
        throw conflictError({ text: '附件残留或状态变化' }, VerificationError);
      const current = turn.pair.ready && (!turn.pair.answer || turn.pair.answerId) && response(turn.pair.reply);
      if (current?.text) turn.answer = current.text;
      if (current?.text && !turn.regenerated) turn.texts.add(current.text);
      const generating = !!composerButton(stopLabel);
      sawStop ||= generating;
      const state = { paired: !!turn.pair.ready, generating, status: turn.pair.reply?.getAttribute('data-turn-status'),
        done: !!current?.done, failed: !!(current?.statusFailed || current?.failed) };
      const code = turn.pair.questionCode;
      const seen = JSON.stringify([state, code]);
      if (seen !== turn.seen) {
        turn.seen = seen;
        note(s, 'answer', { state, code });
      }
      const choice = turn.capture.choose();
      // 响应还开着或停止按钮还在，就是还在生成。长时间思考没有正文也不算停滞，由网关的整轮时限兜底。
      const open = choice.detail === 'still_open';
      if (open || generating) aliveAt = Date.now();
      // 只按连续失败计时，错误文字变化和停止按钮都不能延期。
      const network = networkFailure(turn);
      let failure = network.failed;
      if (failure) codeAt ??= Date.now();
      const stale = turn.renewal && awaitingRenewal(turn, current, open || generating, network, choice);
      if (failure || (!stale && (current?.statusFailed || current?.failed))) turn.sawFailure = true;
      if (stale) failedAt = undefined;
      else if (current?.statusFailed) {
        failedAt ??= Date.now();
        failedText = current.text;
        if (Date.now() - failedAt >= 1500) failure = 'status';
      } else if (current?.text) {
        const { text, done } = current;
        // 恢复后即使正文完全相同，也要重新等待稳定。
        if (failedAt !== undefined || text !== last || current.pending !== pending ||
            current.failed !== notice || (current.codeControls && !sawCodeControls)) {
          failedAt = undefined;
          notice = current.failed;
          pending = current.pending;
          changedAt = Date.now();
          last = text;
        }
        sawCodeControls ||= current.codeControls;
        const stable = Date.now() - changedAt;
        // 状态可能先于错误正文清除。同文仍需等完整稳定窗口，不能提前交付。
        const lingering = text === failedText;
        const fastEnd = !lingering && !sawCodeControls && done && /【END_RESPONSE】$/.test(text);
        const complete = !turn.own && !current.pending && !generating && stable >= (fastEnd ? 450 : done || sawStop ? 1500 : 3000);
        if (notice && (complete || stable >= 5000)) failure = 'notice';
        // 网页可能先显示完整回答，稍等响应收完。迟迟没有新数据才整轮退回 DOM。
        if (!failure && complete && ownsReply(turn, text, network, choice) && !(open && Date.now() - choice.heardAt < networkGrace)) {
          // 续轮只核对网页上的问答，锚点始终用 DOM 读数，不用网络正文。
          s.page = pageAnchor(turn, text);
          turn.renewal = undefined;
          turn.stage = 'complete';
          note(s, 'complete');
          if (capture) s.google = capture.anchor();
          endCapture();
          // 向新网关声明能在同页重写。网关整批校验后才回执，不合格时回执带着纠错消息，本轮继续。
          const reply = await post(s, 'message_completed', { id: turn.id, rewrite: s.diagnostics || undefined,
            ...(choice.source === 'network' ? { finalText: choice.text, source: 'network' } : { finalText: text }) });
          if (!live(s) || s.turn !== turn) return;
          if (reply.cancelled) return stop(s);
          let conflict;
          if (!temporary() || (conflict = pageConflict(s))) throw conflictError(conflict, VerificationError, '完成回执后页面核验失败');
          s.completedId = turn.id;
          s.completedModel = turn.target || s.model;
          if (reply.rewrite) {
            // 附件已随原题发出，这里只发一条正文，按同页续轮重新核对页面和档位。
            Object.assign(turn, { attempt: turn.attempt + 1, previousId: turn.id, plan: undefined, seen: undefined });
            return start(s, turn, reply.rewrite);
          }
          s.working = false;
          s.turn = null;
          return;
        }
      } else {
        failedAt = undefined;
        last = '';
      }
      let ready = false;
      if (failure) {
        const reason = network.cause ?? failure;
        const { blocked, buttons, button } = recovery(s, turn, network);
        // 错误码可能先于网页的失败界面到达，稍等按钮出现。临时故障的响应还没收完整时，也稍等后面的错误码。
        const waiting = blocked === 'incomplete' || (failure === network.failed && ['missing', 'generating'].includes(blocked));
        if (waiting) codeAt ??= Date.now();
        if (!waiting || Date.now() - codeAt >= 5000) {
          if (blocked || cleared)
            note(s, 'regenerate', { step: blocked ? 'stop' : 'click', basis: failure, errorCode: network.code, errors: network.errors,
              blocked, buttons });
          if (blocked) throw new ResponseError(reason, s.diagnostics ? blocked : undefined);
          if (cleared) return regenerate(s, turn, button);
          ready = true;
        }
      }
      if (Date.now() - Math.max(changedAt, aliveAt) > 120000) {
        const code = !turn.pair.questionReady && collapsed(turn.pair.body) ? 'question_collapsed_unverified' : undefined;
        throw Object.assign(new VerificationError('未检测到本轮回复进展'), { blocked: code ? 'folded' : 'stalled', code });
      }
      // 点击前先问网关：已取消或已结束的轮不点。随后立即从头核对一遍再点。
      if (ready || Date.now() - beatAt >= beatMs) {
        beatAt = Date.now();
        const reply = await post(s, 'message_stream', { id: turn.id, delta: '' });
        if (!live(s) || s.turn !== turn) return;
        if (reply.cancelled) return stop(s);
        confirmed = ready;
        if (ready) continue;
      }
      await sleep(150);
    }
  }

  async function start(s, turn, text) {
    if (!temporary() || composerButton(stopLabel)) throw Error('请确认临时对话空闲');
    const placeholder = !s.used && conversation()[0];
    const href = location.href;
    const original = editor();
    const area = composer(original);
    const expected = turn.target || s.model;
    const current = selectedModel(original);
    let conflict;
    if ((s.used ? !s.completedId || s.completedId !== turn.previousId || s.completedModel !== expected
      : turn.previousId != null || turn.returningTools || turn.toolContinuation) || (conflict = pageConflict(s)))
      throw conflictError(conflict, Error, '续轮的网页对话或目标档位已改变，未发送');
    // 原页仅允许机主在网页退回自动时恢复原档位，手动换到其他档位则停止。
    if (current !== expected && (s.used ? current === '自动' && (turn.toolContinuation || turn.target) : turn.target)) {
      turn.stage = 'select';
      await selectModel(s, turn, current, expected);
      if (!live(s) || s.turn !== turn) return;
    }
    const input = editor();
    const check = () => {
      if (!live(s) || s.turn !== turn) throw Error('本轮已取消');
      let conflict;
      if (!temporary() || (location.href !== href && (conflict = moved)) || composerButton(stopLabel) ||
          (!s.used && placeholder !== conversation()[0]) || (conflict = pageConflict(s)))
        throw conflictError(conflict, Error, '对话页面已切换');
      if (editor() !== input) throw Error('输入框已切换');
      checkModel(expected, input);
      if (turn.plan && (!area || composer(input) !== area || original !== input))
        throw Error('附件页面已改变');
      if (!turn.own && hasAttachment()) throw Error('输入框出现附件');
      if (turn.own?.ready && !uploaded(turn.own)) throw Error('附件状态变化');
    };
    if (turn.plan) {
      check();
      ensureEmpty(input);
      turn.uploading = true;
      turn.stage = 'upload';
      text = await upload(s, turn, input, check);
    }
    const plain = text.replace(/\r\n?/g, '\n');
    turn.stage = 'write';
    const readBack = write(input, plain, check);
    const send = await readyToSend(check, readBack, plain);
    if (turn.plan) await confirmPlan(s, turn, 'send');
    check();
    if (composerButton(sendLabel) !== send || (turn.plan && !area.contains(send))) throw Error('发送按钮已变化');
    if (readBack() !== plain) throw new InputError();
    turn.history = s.page?.history ?? [];
    turn.texts = new Set();
    turn.placeholder = placeholder;
    turn.pair = { question: plain, fileName: turn.own?.name, number: turn.history.length + 1 };
    turn.href = href;
    turn.path = location.pathname;
    turn.watch?.disconnect();
    turn.sentAt = Date.now();
    turn.sent = true;
    s.used = true;
    s.opening = false;
    armCapture(s, turn);
    send.click();
    turn.stage = 'sent';
    const issue = observeTurn(s, turn);
    note(s, 'send');
    if (turn.attempt === 1) await post(s, 'ack', { id: turn.id });
    if (issue) throw conflictError(issue, VerificationError);
    await monitor(s, turn);
  }

  async function command(s, action) {
    const { command: name, id } = action;
    if (!Number.isSafeInteger(id) || id <= s.lastId) return;
    s.lastId = id;
    if (name === 'stop_response') {
      if (s.turn) note(s, 'cancel');
      if (s.turn?.plan) return disconnect(s, '本轮已取消');
      stop(s);
      if (s.trace.length) post(s, 'trace').catch(() => {});
      return;
    }
    if (s.turn) throw Error('上一轮尚未结束');
    if (s.auto) checkIdle(s);
    else {
      const conflict = pageConflict(s);
      if (conflict) throw conflictError(conflict, Error, '临时对话已切换');
    }
    s.working = true;
    switch (name) {
      case 'new_chat':
        s.completedId = null;
        s.plan = undefined;
        s.prompt = '';
        await fresh(s, targetModel(action.webTarget));
        break;
      case 'text_plan':
        if (s.prompt || s.plan || typeof action.plan !== 'string' || !uuid.test(action.plan)) throw Error('无效的附件计划');
        s.plan = action.plan;
        break;
      case 'prompt':
        if (typeof action.text !== 'string' || !action.text || s.prompt || s.plan) throw Error('指令为空或重复');
        s.prompt = action.text;
        break;
      case 'start_completion': {
        if ((!s.prompt && !s.plan) || s.plan !== action.plan) throw Error('缺少本轮指令');
        const text = s.prompt;
        const turn = s.turn = { id, attempt: 1, plan: s.plan, sent: false, target: targetModel(action.webTarget),
          previousId: action.previousId, returningTools: action.returningTools, toolContinuation: action.toolContinuation === true };
        s.plan = undefined;
        s.prompt = '';
        // 继续收取 stop_response，避免等待完成期间阻塞取消。
        start(s, turn, text).catch(error => {
          if (live(s) && s.turn === turn) fail(s, action, error);
        });
        return;
      }
      default: throw Error('不支持该网页操作');
    }
    if (live(s)) await post(s, 'ack', { id });
  }

  function localFailure(s, error) {
    if (s.turn?.sent) return error instanceof VerificationError ? error.message : '发送后核验异常';
    return s.turn?.uploading ? '附件轮次中断' : error.message;
  }

  async function fail(s, action, error) {
    const beforeStart = action.command === 'start_completion' && s.turn?.id === action.id && !s.turn.sent;
    const failed = error instanceof ResponseError && s.turn?.sent;
    const attachment = beforeStart && s.turn.uploading && live(s);
    const input = error instanceof InputError && beforeStart && live(s);
    const selection = error instanceof SelectionError && live(s) &&
      (beforeStart || (action.command === 'new_chat' && !s.turn && s.lastId === action.id));
    const context = action.returningTools && !selection && !input && live(s) &&
      (beforeStart || (action.command === 'start_completion' && !s.turn && s.lastId === action.id));
    // 停止取指令，先交回错误。断开会让网关拒绝所有仍在等待回执的指令。
    s.failing = true;
    note(s, 'error', { text: error.message, code: error.code, during: s.turn?.stage ?? action.command,
      layer: error instanceof ResponseError || error.google ? 'google' : error.http ? 'http' : 'bridge' });
    const reported = await post(s, 'error', { id: action.id, command: action.command,
      reason: failed ? error.reason : undefined,
      blocked: failed ? error.blocked : interruption(s, error.blocked),
      message: 'Coda browser action failed', code: failed ? 'response_failed' : attachment ? 'attachment_failed_before_send' :
        context ? 'tool_context_before_send' : selection ? 'selection_failed_before_send' :
        input ? (error.truncated ? 'input_truncated_before_send' : 'input_mismatch_before_send') : undefined,
    }).catch(() => null);
    let message = localFailure(s, error);
    if (failed) {
      if (reported && authorized(s)) {
        s.working = false;
        if (action.returningTools) message += '。工具已执行，请勿重复执行';
      } else message = '网页失败回执未确认';
    } else if (attachment && reported && authorized(s)) {
      s.working = false;
      message = '网页附件或输入核验失败，本次网页消息未发送。';
      if (action.returningTools) message += '工具已执行，结果未发送，请勿重复执行。';
    } else if (context && reported && authorized(s)) {
      s.working = false;
      message = '工具已执行，结果未发送，请勿重复执行';
    } else if ((selection || input) && reported && authorized(s)) {
      s.working = false;
      message += '，本次网页消息未发送';
      if (selection) message += '，请核对档位后重新连接';
      else {
        if (action.returningTools === true || action.toolContinuation === true)
          message += '。工具已执行，结果未送达网页，请勿重复执行';
        message += '。请勿手动发送残留内容，请先核对记录';
        if (error.truncated) message += '。请缩短输入或减少上下文';
      }
    }
    disconnect(s, (s.opening ? '点击新建对话后桥接失败：' : '桥接失败：') + message);
  }

  async function poll(s) {
    let claim = true, delay = 1000;
    while (live(s)) {
      if (s.auto && !s.turn) checkIdle(s);
      let batch;
      try {
        if (s.auto && claim) await handshake(s);
        if (!live(s)) break;
        const params = new URLSearchParams({ tab: s.id, top: '1', href: location.origin + s.account,
          coda: s.auto ? '2' : '1', models: '1', reply: '2', context: '2', claim: claim ? '1' : '0' });
        if (s.auto) params.set('epoch', s.epoch);
        s.polled = true;
        s.claiming = claim;
        try { batch = await request('GET', 'poll?' + params); }
        finally {
          s.claiming = false;
          // 登记在网关生效前点了断开，等该请求结束再释放，避免留下没有轮询者的连接。
          if (claim && session !== s) post(s, 'disconnect').catch(() => {});
        }
        if (s.auto && batch.reconnect === true) throw Object.assign(Error('网关已重启'), { offline: true });
      } catch (error) {
        if (s.failing) return;
        // 只重试空闲连接。任何命令、回执或网页生成一经开始，结果不明就停下。
        if (!error.offline || !s.grant || !live(s) || s.working) throw error;
        checkIdle(s);
        show('等待本机网关 · 点击断开');
        claim = true;
        await sleep(delay);
        delay = Math.min(delay * 2, 15000);
        continue;
      }
      if (!live(s)) break;
      // 重新登记后须由新的指令批次再次声明，换代的网关可能不支持。
      if (claim || batch.commands) s.diagnostics = batch.diagnostics === true;
      if (batch.replaced) return disconnect(s, '另一标签已连接');
      if (batch.interrupted) return disconnect(s, '上轮结果未确认，未自动重发');
      if (s.auto && !s.turn && !batch.commands?.length) checkIdle(s);
      if (s.auto && (claim || batch.commands) && batch.site !== s.site) throw Error('本机托管授权不匹配');
      if (s.auto && claim && (batch.connected !== true || batch.commands))
        throw Error('未确认本机网关连接');
      if (claim) registrations++;
      if (claim) show('Bridge active · ' + uploadNotice + ' · 点击断开', true);
      claim = false;
      delay = 1000;
      for (const action of batch.commands || []) {
        if (!live(s)) break;
        try { await command(s, action); }
        catch (error) { fail(s, action, error); return; }
      }
      await sleep(300);
    }
    if (!s.failing) disconnect(s, '账号、页面或授权已更改', 'session');
  }

  function connect(auto, enroll = false) {
    if (session) return;
    if (!account() || !temporary() || !empty(editor()) || (auto ? !emptyPage() : !blank()))
      return show('请先打开空白临时对话 · 点击连接');
    const model = selectedModel(editor());
    if (!model) return show('无法确认网页模型档位，请核对后再连接');
    const profile = identity();
    if (!profile) return show('无法确认当前 Google 账号');
    const saved = auto && grant();
    if (auto && (typeof saved !== 'string' || (enroll ? saved !== '' : !saved))) return show('请核对自动连接授权');
    const s = session = { account: account(), model, id: crypto.randomUUID(), lastId: 0, prompt: '', trace: [],
      auto, enroll, identity: profile, grant: saved };
    show('连接中…');
    const failed = error => disconnect(s, localFailure(s, error));
    // 网关重启时也为原标签保留优先权。不同浏览器间的互斥由网关裁定。
    if (auto && navigator.locks) {
      navigator.locks.request('coda-gemini-bridge', { ifAvailable: true }, lock => {
        if (!lock) return disconnect(s, '另一标签已连接');
        if (session !== s) return;
        return new Promise(resolve => {
          s.release = resolve;
          poll(s).catch(failed);
        });
      }).catch(failed);
    } else poll(s).catch(failed);
  }

  const autoButton = canPair && document.createElement('button');
  function updateSwitch() {
    if (canPair) autoButton.textContent = grant() ? '关闭自动连接' : '为本账号开启自动连接';
  }
  function revoke() {
    if (session) disconnect(session, '已断开', 'user');
    if (canPair) {
      try { GM_setValue(grantKey, ''); }
      catch { return show('未能关闭自动连接，请停用脚本'); }
      updateSwitch();
      if (grant() !== '') show('未能关闭自动连接，请停用脚本');
    }
  }
  // Gemini 可能在用户脚本启动后才挂载编辑器或进入临时对话。仅在已授权时等候。
  let waiting = false;
  function watchPage() {
    if (waiting || session || !grant()) return;
    if (emptyPage() && identity()) return connect(true);
    waiting = true;
    setTimeout(() => { waiting = false; watchPage(); }, 1500);
  }

  // 探针须赶在网页发请求前挂上，界面和连接仍等文档就绪再启动。
  function launch() {
    show('连接 Coda · ' + uploadNotice);
    document.body.append(button);
    button.addEventListener('click', event => {
      if (!event.isTrusted) return;
      if (session) return revoke();
      connect(Boolean(grant()));
    });
    if (canPair) {
      autoButton.type = 'button';
      autoButton.style.cssText = button.style.cssText + ';bottom:52px;background:#30343a';
      updateSwitch();
      document.body.append(autoButton);
      autoButton.addEventListener('click', event => {
        if (!event.isTrusted) return;
        if (grant()) return revoke();
        if (grant() !== '') return show('请检查脚本管理器的存储权限');
        if (session) return show('请先断开手动连接，再开启自动连接');
        connect(true, true);
      });
      GM_addValueChangeListener(grantKey, (_key, _old, value, remote) => {
        if (!remote) return;
        if (session?.auto && session.grant !== value) disconnect(session, '自动连接授权已更改', 'user');
        updateSwitch();
      });
      window.addEventListener('pageshow', event => { if (event.persisted) watchPage(); });
      watchPage();
    }
    for (const name of ['beforeinput', 'input', 'paste', 'drop']) {
      document.addEventListener(name, event => {
        if (event.isTrusted && session && editor()?.contains(event.target)) disconnect(session, '检测到手动编辑', 'user');
      }, true);
    }
    // 本人点了停止或重试，本轮就不再自动重新生成。脚本自己的点击不是可信事件。
    document.addEventListener('click', event => {
      const el = event.isTrusted && session?.turn && event.target.closest?.('button, [role="button"]');
      if (el && (stopLabel.test(label(el)) || retryLabel.test(label(el)))) session.turn.intervened = true;
    }, true);
    window.addEventListener('pagehide', () => { if (session) disconnect(session, '已断开', 'page'); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', launch, { once: true });
  else launch();
})();
