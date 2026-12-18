// ==UserScript==
// @name         Coda Gemini Bridge
// @namespace    https://github.com/coda-console/coda-plugins
// @version      0.2.11
// @description  将本人开启的 Gemini 临时对话连接到本机 Coda。仅处理文本。
// @license      MIT
// @match        https://gemini.google.com/*
// @noframes
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';
  if (window.top !== window || location.origin !== 'https://gemini.google.com') return;

  const account = () => location.pathname.match(/^\/(?:u\/\d+\/)?app(?:\/|$)/)?.[0].replace(/\/$/, '');
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const visible = el => el.getClientRects().length && !el.closest('[hidden],[aria-hidden="true"]') && getComputedStyle(el).visibility !== 'hidden';
  const all = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const label = el => el.getAttribute('aria-label')?.trim() || el.innerText?.trim() || '';
  const enabled = el => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  const editor = () => all(document, 'rich-textarea [contenteditable="true"], .ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"]').at(-1);
  const buttons = 'button, [role="button"], a[aria-label], a[data-test-id="new-chat-button"]';
  const sendLabel = /^(?:send message|发送消息|傳送訊息|送出訊息)$/i;
  const stopLabel = /^(?:stop(?: generating| response| generation| responding)?|cancel response|停止(?:生成|回答|回复|回覆|回應|生成回答)?|取消生成)$/i;
  const temporaryOn = /^(?:turn on temporary chat|开启临时对话|開啟臨時對話|开启临时聊天|開啟臨時聊天)$/i;
  const temporaryOff = /^(?:turn off temporary chat|关闭临时对话|關閉臨時對話|关闭临时聊天|關閉臨時聊天)$/i;
  const newChat = /^(?:new chat|new conversation|发起新对话|發起新對話|新建对话|新增對話)$/i;

  function composerButton(pattern) {
    const input = editor();
    const area = input?.closest('input-area-v2, input-area, form, .input-area-container, .input-area');
    const candidates = all(document, buttons).filter(el => enabled(el) && pattern.test(label(el)));
    return candidates.find(el => area?.contains(el)) || (candidates.length === 1 ? candidates[0] : undefined);
  }

  // 可见按钮文字可能只有 Neon。完整的无障碍标签还能区分同一模型的不同强度。
  function modelButton(input) {
    const area = input?.closest('input-area-v2, input-area, form, .input-area-container, .input-area');
    const choices = [];
    for (const el of all(document, 'button[aria-label], [role="button"][aria-label]')) {
      if (el.closest('nav, aside, bard-sidenav, user-query, model-response, message-content, [contenteditable="true"]')) continue;
      const match = el.getAttribute('aria-label')?.trim().match(
        /^(?:已[选選](?:[择擇])?的?模型|selected model|model selected|current model)\s*[:：]\s*(.+)$/i);
      if (match) choices.push({ el, model: match[1].replace(/\s+/g, ' ').trim().replace(/^(Hydrogen|Neon|Carbon) 低$/, '$1') });
    }
    const local = choices.filter(({ el }) => area?.contains(el));
    const matches = local.length ? local : choices;
    return matches.length === 1 ? matches[0] : undefined;
  }

  const selectedModel = input => modelButton(input)?.model;

  function checkModel(expected, input) {
    const model = selectedModel(input);
    if (!model) throw Error('无法确认网页模型档位，未发送，请核对后重新连接');
    if (model !== expected) throw Error('网页模型档位已改变，未发送，请核对后重新连接');
  }

  function temporary() {
    if (all(document, buttons).some(el => temporaryOff.test(label(el)))) return true;
    // 发送后切换按钮会变成顶部的临时对话标题。
    return all(document, 'header, [role="banner"], h1, h2, [class*="temp-chat"], [class*="temporary"], [data-test-id*="temporary"], .conversation-title, .top-bar-actions, mat-toolbar, [class*="top-bar"] span, [class*="title"]')
      .some(el => !el.closest('nav, aside, bard-sidenav, user-query, model-response, message-content, [contenteditable="true"]') &&
        /^(temporary chat|临时对话|臨時對話|临时聊天|臨時聊天)$/i.test(el.innerText?.trim()));
  }

  const ignored = 'button, [role="button"], [role="toolbar"], model-thoughts, script, style, svg, mat-icon, message-actions, [data-test-id*="thought"]';

  function replies() {
    const nodes = all(document, 'model-response, [data-test-id="model-response"], [data-message-author-role="assistant"], [role="group"][aria-label="Gemini"], [role="group"][aria-label^="Gemini (turn "]');
    return nodes.length ? nodes : all(document, 'message-content, .model-response-text, .markdown')
      .filter(el => !el.closest('user-query, [contenteditable="true"], nav, aside, ' + ignored));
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

  // 只读可见 DOM。innerText 会折叠参数空格、丢掉列表标记和代码边界。
  function readReply(node) {
    const parts = all(node, 'message-content, .model-response-text, .markdown, [data-test-id="response-text"]')
      .filter(el => !el.closest(ignored) && el.innerText?.trim());
    // 不单独取带说明的多个正文片段中的某一个作为工具请求。
    const body = parts.length && parts.every(el => el === parts[0] || parts[0].contains(el)) ? parts[0] : node;
    const hasCodeFrame = !!body.querySelector('pre, code-block');
    let formatted = false;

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
        if (el.nodeType !== 1 || el.matches(ignored) || !visible(el)) continue;
        const tag = el.localName;
        if (tag === 'br') { line += raw ? '\n' : '  \n'; continue; }
        if (checkHeader && codeHeader(el, inCodeBlock)) continue;
        if (raw) { line += content(el, true); continue; }
        if (!el.matches('p, div, span, message-content')) formatted = true;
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
    // 格式化过的片段即使拼起来正好是合法 JSON，也不能当成裸请求。
    const example = 'pre, code, code-block, blockquote, q, li';
    return text.startsWith('{') && (formatted || body.closest(example) || body.querySelector(example))
      ? codeText(text, true) : text;
  }

  function snapshot() {
    return new Map(replies().map(node => [node, readReply(node)]));
  }

  function blank() {
    return !all(document, 'user-query').length && !replies().some(node => readReply(node));
  }

  function response(before) {
    const node = replies().at(-1);
    if (!node) return;
    const text = readReply(node);
    // 新节点可以合法地给出与上轮完全相同的答案。复用旧节点则必须观察到变化。
    if (!text || before.get(node) === text) return;
    const area = node.closest('model-response, .conversation-container, [data-test-id="model-response"]') || node;
    const done = all(area, 'message-actions, [role="toolbar"], button')
      .some(el => el.matches('message-actions') || /^(response actions|copy response|复制回答|複製回覆|回复操作|回答操作)$/i.test(label(el)));
    const codeControls = all(node, 'button, [role="button"]').some(isCodeAction);
    return { text, done, codeControls, hold: text.startsWith('{') || !!node.querySelector('pre, code, code-block') };
  }

  function hasAttachment() {
    return all(document, 'button[aria-label]').some(el => /^(remove (file|attachment|“)|移除“|移除附件)/i.test(label(el)));
  }

  function ensureEmpty(input) {
    if (!input || input.textContent || input.innerText.trim() || hasAttachment())
      throw Error('请先清空草稿或附件');
  }

  function write(expected, input, text) {
    ensureEmpty(input);
    input.focus();
    // 上一轮发送后 Quill 的根节点可能暂时为空。按逻辑行写段落，不依赖空白占位。
    const paragraphs = input.matches('.ql-editor');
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
    if (editor() !== input) throw Error('输入框已切换');
    ensureEmpty(input);
    checkModel(expected, input);
    input.replaceChildren(content);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    // 输入事件可能重建 Quill 段落。只把独占空段的 br 当占位，不能用
    // textContent 忽略段内换行或嵌入对象，也不能用 innerText 猜段落间距。
    return () => {
      if (!paragraphs) return input.innerText;
      const lines = [];
      for (const p of input.childNodes) {
        if (p.localName !== 'p') throw Error('输入框段落结构已变化，未发送');
        if (p.childNodes.length === 1 && p.firstChild.localName === 'br') lines.push('');
        else if ([...p.childNodes].every(node => node.nodeType === 3)) lines.push(p.textContent);
        else throw Error('输入框段落含额外换行或非文本内容，未发送');
      }
      return lines.join('\n');
    };
  }

  function request(method, path, data) {
    return new Promise((resolve, reject) => {
      const url = 'http://127.0.0.1:3182/bridge/' + path;
      const fail = () => reject(Error('本机网页桥未响应'));
      GM_xmlhttpRequest({
        method, url, anonymous: true, redirect: 'error', timeout: 5000,
        headers: data ? { 'Content-Type': 'application/json' } : {},
        data: data && JSON.stringify(data),
        onerror: fail, ontimeout: fail, onabort: fail,
        onload(r) {
          if (r.finalUrl && r.finalUrl !== url) return fail();
          if (r.status === 204) return resolve({});
          // 取消与末帧上报可能交错。仅接受托管网关对这次上报的明确取消回执。
          if (r.status === 409 && ['message_stream', 'message_completed'].includes(data?.behaviour)) {
            try {
              if (JSON.parse(r.responseText).cancelledId === data.id) return resolve({ cancelled: true });
            } catch {}
          }
          if (method === 'GET' && r.status === 200) {
            try { return resolve(JSON.parse(r.responseText)); } catch { return fail(); }
          }
          reject(Error('网页桥 HTTP ' + r.status));
        },
      });
    });
  }

  let session;
  const button = document.createElement('button');
  button.type = 'button';
  button.style.cssText = 'position:fixed;right:14px;bottom:12px;z-index:2147483647;padding:6px 14px;border-radius:18px;border:1px solid #809590;font:13px system-ui;color:white;cursor:pointer';
  function show(text, active = false) {
    button.textContent = text;
    button.style.background = active ? '#12604e' : '#30343a';
  }
  function post(s, behaviour, fields = {}) {
    return request('POST', 'message', { behaviour, ...fields, tabId: s.id, href: location.origin + s.account });
  }
  function live(s) { return s === session && s.account === account(); }
  function stop(s) {
    if (s.turn?.sent && s.account === account()) composerButton(stopLabel)?.click();
    s.turn = null;
    s.completedPath = null;
    s.spec = '';
    s.prompt = '';
  }
  function disconnect(s, reason) {
    if (session !== s) return;
    session = null;
    stop(s);
    show(reason + ' · 点击连接');
    post(s, 'disconnect').catch(() => {});
  }

  async function waitFor(s, find, error, turn = null) {
    for (let i = 0; i < 75; i++) {
      if (!live(s) || (turn && s.turn !== turn)) throw Error('本轮已取消');
      const result = find();
      if (result) return result;
      await sleep(100);
    }
    throw Error(error);
  }

  // 只在模型按钮关联的菜单中选档。页面可能把子菜单渲染在独立的浮层中。
  function linkedMenu(trigger) {
    const menus = all(document, '[role="menu"]').filter(menu => {
      if (menu.closest('nav, aside, user-query, model-response, message-content, [contenteditable="true"]')) return false;
      const controls = trigger.getAttribute('aria-controls');
      if (controls) return controls === menu.id;
      const by = menu.getAttribute('aria-labelledby');
      if (by) return by === trigger.id;
      return menu.getAttribute('aria-label') === label(trigger);
    });
    if (menus.length > 1) throw Error('网页模型菜单不唯一，未发送');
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
      .filter(el => el.closest('[role="menu"]') === menu);
  }

  function menuItem(menu, pattern) {
    if (!menu) return;
    const items = menuItems(menu).filter(el => pattern.test(menuLabel(el)));
    if (items.length > 1 || (items.length && !enabled(items[0]))) throw Error('网页模型选项不明确或不可用，未发送');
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
    const failure = '无法确认网页模型和强度，未发送，请核对后重新连接';
    const check = () => {
      if (!live(s) || s.turn !== turn || location.pathname !== path ||
          !temporary() || composerButton(stopLabel)) throw Error(failure);
      const input = editor();
      ensureEmpty(input);
      return modelButton(input);
    };
    const wait = find => waitFor(s, () => find(check()), failure, turn);
    const item = (trigger, pattern, model) => wait(current => {
      if (current?.model !== model || !trigger.isConnected) throw Error(failure);
      return menuItem(linkedMenu(trigger), pattern);
    });
    const open = model => {
      const current = check();
      if (current?.model !== model || !enabled(current.el) || all(document, '[role="menu"]').length)
        throw Error(failure);
      current.el.click();
      return current.el;
    };
    if (!knownModel(expected) || (current !== '自动' && !knownModel(current))) throw Error(failure);
    const familyOf = value => value?.split(' ')[0];
    if (familyOf(current) !== family) {
      const trigger = open(current);
      const choices = {
        Hydrogen: /^(?:日常帮助 *)?4 Hydrogen(?: *日常帮助)?$/,
        // 首答后回到自动时，菜单里的 Neon 有时不带版本号。仍然匹配完整选项。
        Neon: /^(?:更深入的分析 Neon|(?:更深入的分析 *)?4 Neon(?: *更深入的分析)?)$/,
        Carbon: /^(?:代码和复杂工作 *)?4 Carbon(?: *代码和复杂工作)?$/,
      };
      const option = await item(trigger, choices[family], current);
      if (check()?.model !== current || !option.isConnected) throw Error(failure);
      option.click();
      current = await wait(next => next && familyOf(next.model) === family &&
        !all(document, '[role="menu"]').length && next.model);
    }
    if (current !== expected) {
      if (!knownModel(current)) throw Error(failure);
      const trigger = open(current);
      const previous = current.split(' ')[1] || '低';
      const submenu = await item(trigger, new RegExp('^思考等级 *' + previous + '$'), current);
      const root = linkedMenu(trigger);
      if (check()?.model !== current || !root || !submenu.isConnected || submenu.closest('[role="menu"]') !== root)
        throw Error(failure);
      submenu.focus();
      if (!linkedMenu(submenu)) submenu.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, bubbles: true, cancelable: true,
      }));
      const choices = { 低: /^低(?: *快速、高效)?$/, 中: /^中(?: *深度适中)?$/, 高: /^高(?: *超级详尽)?$/ };
      const option = await wait(next => {
        if (next?.model !== current || next.el !== trigger || linkedMenu(trigger) !== root) throw Error(failure);
        if (submenu.isConnected) return menuItem(linkedMenu(submenu), choices[level]);
        // 窄屏会移除“思考等级”入口并在原菜单内显示强度。只认同一个菜单和已核实的原档位。
        if (submenu.getAttribute('aria-haspopup') !== 'menu') throw Error(failure);
        const target = menuItem(root, choices[level]);
        if (!target) return;
        const checked = menuItems(root).filter(el => el.getAttribute('aria-checked') === 'true');
        if (checked.length !== 1 || checked[0].getAttribute('role') !== 'menuitemradio' ||
            !choices[previous].test(menuLabel(checked[0])) || target.getAttribute('role') !== 'menuitemradio' ||
            target.getAttribute('aria-checked') !== 'false') throw Error(failure);
        return target;
      });
      if (check()?.model !== current || !option.isConnected) throw Error(failure);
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
      if (model !== '自动' && !knownModel(model)) throw Error('无法确认网页模型档位，未发送');
    };
    check();
    if (composerButton(stopLabel)) throw Error('网页正在生成');
    if (temporary() && blank()) return;
    if (!s.used) throw Error('请先打开空白临时对话');
    const find = pattern => all(document, buttons).find(el => enabled(el) && pattern.test(label(el)));
    const next = find(newChat);
    if (!next) throw Error('请手动新建临时对话');
    show('Bridge active · 新对话可能重置为「自动」，请核对模型 · 点击断开', true);
    s.opening = true;
    next.click();
    const ready = await waitFor(s, () => blank() && editor() && (find(temporaryOn) || temporary()), '请确认离开上个临时对话');
    if (ready !== true) ready.click();
    await waitFor(s, () => temporary() && blank() && editor(), '请打开空白临时对话');
    check();
  }

  async function monitor(s, turn) {
    let last = '', emitted = '', changedAt = Date.now(), sawStop = false, sawCodeControls = false;
    while (live(s) && s.turn === turn) {
      if (location.pathname !== turn.path) {
        // 新对话首次发送后可能由 /app 原地切到 /app/<id>。
        if (turn.path.replace(/\/$/, '') !== s.account || !temporary()) throw Error('对话页面已切换');
        turn.path = location.pathname;
      }
      const current = response(turn.before);
      const generating = !!composerButton(stopLabel);
      sawStop ||= generating;
      if (current) {
        const { text, done } = current;
        // 语言栏和后文可能先于代码区出现。首次看到代码操作时重新计时，重绘时按钮短暂消失也继续等。
        if (text !== last || (current.codeControls && !sawCodeControls)) {
          changedAt = Date.now();
          last = text;
        }
        sawCodeControls ||= current.codeControls;
        const stable = Date.now() - changedAt;
        const fastEnd = !sawCodeControls && done && /【END_RESPONSE】$/.test(text);
        const complete = !generating && stable >= (fastEnd ? 450 : done || sawStop ? 1500 : 3000);
        // Markdown 最后一行在生成时仍可变。结束时把尚未发送的单行也交给网关。
        const hold = sawCodeControls || current.hold;
        const prefix = complete ? text : hold ? emitted : text.slice(0, text.lastIndexOf('\n') + 1);
        if (!text.startsWith(emitted)) throw Error('已输出的内容被网页改写');
        if (prefix.length > emitted.length) {
          const reply = await post(s, 'message_stream', { id: turn.id, delta: prefix.slice(emitted.length) });
          if (!live(s) || s.turn !== turn) return;
          if (reply.cancelled) return stop(s);
          emitted = prefix;
        }
        if (complete && live(s) && s.turn === turn) {
          const reply = await post(s, 'message_completed', { id: turn.id, finalText: text });
          if (!live(s) || s.turn !== turn) return;
          if (reply.cancelled) return stop(s);
          s.completedPath = turn.path;
          s.completedModel = turn.target || s.model;
          s.turn = null;
          return;
        }
      }
      if (Date.now() - changedAt > 120000) throw Error('未检测到本轮回复进展');
      await sleep(150);
    }
  }

  async function start(s, turn, text) {
    if (!temporary() || composerButton(stopLabel)) throw Error('请确认临时对话空闲');
    const path = location.pathname;
    const expected = turn.target || s.model;
    const current = selectedModel(editor());
    if (turn.toolContinuation && (s.completedPath !== path || s.completedModel !== expected))
      throw Error('工具回传的网页对话或目标档位已改变，未发送');
    // 工具续轮只纠正网页重置为自动。手动选到其他模型时保留现场。
    if (current !== expected && (turn.toolContinuation ? current === '自动' : turn.target)) {
      await selectModel(s, turn, current, expected);
      if (!live(s) || s.turn !== turn) return;
    }
    if (location.pathname !== path || !temporary() || composerButton(stopLabel))
      throw Error('对话页面已切换，未发送');
    const input = editor();
    checkModel(expected, input);
    const plain = text.replace(/\r\n?/g, '\n');
    const readBack = write(expected, input, plain);
    const send = await waitFor(s, () => composerButton(sendLabel), '找不到发送按钮', turn);
    if (!live(s) || s.turn !== turn) return;
    if (!temporary() || location.pathname !== path) throw Error('已离开临时对话，未发送');
    if (editor() !== input) throw Error('输入框已切换，未发送');
    checkModel(expected, input);
    if (hasAttachment()) throw Error('输入框出现附件，未发送');
    if (readBack() !== plain) throw Error('输入框文字或换行已变化，未发送');
    turn.before = snapshot();
    turn.path = location.pathname;
    turn.sent = true;
    s.used = true;
    s.opening = false;
    send.click();
    await post(s, 'ack', { id: turn.id });
    await monitor(s, turn);
  }

  async function command(s, action) {
    const { command: name, id } = action;
    if (!Number.isSafeInteger(id) || id <= s.lastId) return;
    s.lastId = id;
    if (name === 'stop_response') {
      stop(s);
      return;
    }
    if (s.turn) throw Error('上一轮尚未结束');
    switch (name) {
      case 'new_chat':
        s.completedPath = null;
        s.spec = s.prompt = '';
        await fresh(s, targetModel(action.webTarget));
        break;
      case 'add_file':
        // 纯文本桥的 workspace_spec 由网关合成。作为上下文内联，无需访问本机文件。
        if (action.fileName !== 'workspace_spec.txt' || action.isBase64 || action.mimeType !== 'text/plain' ||
            typeof action.content !== 'string' || s.spec) throw Error('仅接受文本上下文');
        s.spec = action.content;
        break;
      case 'prompt':
        if (typeof action.text !== 'string' || !action.text || s.prompt) throw Error('指令为空或重复');
        s.prompt = action.text;
        break;
      case 'start_completion': {
        if (!s.prompt) throw Error('缺少指令');
        const text = s.spec ? '<workspace_spec.txt>\n' + s.spec + '\n</workspace_spec.txt>\n\n' + s.prompt : s.prompt;
        s.spec = s.prompt = '';
        const turn = s.turn = { id, sent: false, target: targetModel(action.webTarget), toolContinuation: action.toolContinuation === true };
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

  function fail(s, action, error) {
    const message = error.message;
    post(s, 'error', { id: action.id, command: action.command, message: 'Coda browser action failed' }).catch(() => {});
    disconnect(s, (s.opening ? '点击新建对话后桥接失败：' : '桥接失败：') + message);
  }

  async function poll(s) {
    let claim = true;
    while (live(s)) {
      const params = new URLSearchParams({ tab: s.id, top: '1', href: location.origin + s.account, coda: '1', models: '1', reply: '1', claim: claim ? '1' : '0' });
      const batch = await request('GET', 'poll?' + params);
      if (!live(s)) break;
      if (batch.replaced) return disconnect(s, '另一标签已连接');
      if (claim) show('Bridge active · 点击断开', true);
      claim = false;
      for (const action of batch.commands || []) {
        if (!live(s)) break;
        try { await command(s, action); }
        catch (error) { fail(s, action, error); return; }
      }
      await sleep(300);
    }
    disconnect(s, '账号或页面已更改');
  }

  show('连接 Coda · Use this tab as bridge');
  document.body.append(button);
  button.addEventListener('click', event => {
    if (!event.isTrusted) return;
    if (session) return disconnect(session, '已断开');
    if (!account() || !temporary() || !blank() || !editor() || editor().innerText.trim())
      return show('请先打开空白临时对话 · 点击连接');
    const model = selectedModel(editor());
    if (!model) return show('无法确认网页模型档位，请核对后再连接');
    const s = session = { account: account(), model, id: crypto.randomUUID(), lastId: 0, spec: '', prompt: '' };
    show('连接中…');
    poll(s).catch(error => disconnect(s, error.message));
  });
  window.addEventListener('pagehide', () => { if (session) disconnect(session, '已断开'); });
})();
