// 在每个框架的隔离环境里运行的脚本：接管下拉框，长按选字，报告焦点在不在可输入处、点到了可输入处、剪贴板变了，和标题的变化。网页的主环境看不到这里的任何东西，
// 绑定也只登记给这个名字的隔离环境（Runtime.addBinding 的 executionContextName）。
export const WORLD = 'coda-remote-browser', BINDING = 'codaRemoteBrowserTell';

function world(binding) {
  // 刚附着就换网页时，脚本会比绑定先到新文档：这时什么也不装，等绑定生效后补跑的那次（browser.mjs 的 #install）。
  if (!globalThis[binding]) return;
  // 同源的新窗口会沿用初始空白页的全局对象，所以按文档认，监听也都挂在文档上。
  if (globalThis.codaDocument === document) return;
  globalThis.codaDocument = document;
  const tell = value => globalThis[binding](JSON.stringify(value));
  let open = null, serial = 0;

  const offer = (select, at = null) => {
    // 留住选项元素本身：弹出后网页增删选项，序号会变。
    open = { select, options: [...select.options] };
    const { left, top, width, height } = select.getBoundingClientRect();
    const options = [...select.options].flatMap((option, index) => {
      const group = option.parentElement.tagName === 'OPTGROUP' ? option.parentElement : null;
      return option.hidden ? [] : [{ index, label: option.label.trim(), group: group?.label ?? null, disabled: option.disabled || !!group?.disabled, selected: option.selected }];
    });
    // 屏幕位置由浏览器那边换算：这里只知道框架里的坐标，和这次点按落在框架里的哪一点。
    tell({ kind: 'select', serial: ++serial, multiple: select.multiple, options, rect: [left, top, width, height], at });
  };
  const target = event => event.composedPath()[0];
  const selectOf = event => target(event).closest?.('select');
  const point = event => {
    const select = event.isTrusted && selectOf(event), { clientX, clientY } = event.changedTouches?.[0] ?? event;
    if (!select || select.disabled) return;
    event.preventDefault();
    select.focus({ preventScroll: true });
    offer(select, [clientX, clientY]);
  };
  document.addEventListener('mousedown', event => { if (event.button === 0) point(event); }, true);
  // 电脑版的 Chrome 不会用手指选字：长按时选中手指下没有空格的一整串，输入框是全部。按钮（可能要人按住）、网页自己处理触摸的、不让选的不动。
  const HOLD = 500, NEAR = 16;
  let pressing;
  // 能粘贴的：焦点真的进去了才算，不然字会落到别的输入框里。
  const enter = element => { element.focus({ preventScroll: true }); return document.hasFocus() && focused() === element; };
  // 字从它里面接着排过去，中间不断开：行内的标签算，链接、按钮、换行、图片与透明的不算。
  const flows = element => {
    const { display, opacity, userSelect } = getComputedStyle(element);
    return ['inline', 'inline-block', 'contents'].includes(display) && opacity !== '0' && userSelect !== 'none' && !element.matches('a, br, button, img, input, select, svg, textarea, [role=button]');
  };
  // 不占地方的：没显示的，和不随着字排、又小得看不见的（只给读屏念的多是这样）。
  const aside = element => {
    const { display, position } = getComputedStyle(element), { width, height } = element.getBoundingClientRect();
    return display === 'none' || ['absolute', 'fixed'].includes(position) && Math.min(width, height) <= 1;
  };
  const rangeOf = (from, to) => { const range = document.createRange(); range.setStart(...from); range.setEnd(...to); return range; };
  const sized = text => [...rangeOf([text, 0], [text, text.length]).getClientRects()].some(({ width, height }) => width > 0 && height > 0);
  // 这一点上没有空格的一整串，按看得见的算：一串字常被网页拆在几个标签里，中间还夹着看不见的。不在看得见的字上是 null。
  const wordAt = (node, offset) => {
    let block = node.parentNode, run = [], found;
    while (block instanceof Element && flows(block)) block = block.parentNode;
    const cut = () => { if (run.includes(node)) found = run; run = []; };
    const visit = parent => {
      const seen = !(parent instanceof Element) || getComputedStyle(parent).visibility === 'visible';
      for (const child of parent.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
          // 空白总算隔开。看不见又占着地方的，看上去是一段空。
          if (/\S/.test(child.data) && !sized(child)) continue;
          if (seen) run.push(child); else cut();
        } else if (child instanceof Element && !aside(child)) if (flows(child)) visit(child); else cut();
      }
    };
    visit(block);
    cut();
    if (!found) return null;
    const text = found.map(each => each.data).join(''), at = found.slice(0, found.indexOf(node)).reduce((sum, each) => sum + each.length, offset);
    const start = at - text.slice(0, at).match(/\S*$/)[0].length, end = at + text.slice(at).match(/^\S*/)[0].length;
    const place = index => { for (const each of found) { if (index <= each.length) return [each, index]; index -= each.length; } };
    return { text: text.slice(start, end), range: rangeOf(place(start), place(end)) };
  };
  const press = (event, path) => {
    const [element] = path, { clientX: x, clientY: y } = event.touches[0], input = typed(element);
    if (began !== event || event.defaultPrevented || element.closest('button, [role=button]')) return;
    if (input !== 'richtext' && (input !== null || typeof element.selectionStart === 'number')) {
      const editable = enter(element) && input !== null, text = element.type === 'password' ? '' : element.value;
      element.select();
      if (text || editable) tell({ kind: 'picked', text, editable });
      return;
    }
    // 按到的多半是编辑区里的一小段，能得到焦点的是整个编辑区。
    let host = input === 'richtext' ? element : null;
    while (host?.parentElement?.isContentEditable) host = host.parentElement;
    const editable = !!host && enter(host);
    const { offsetNode: node, offset } = document.caretPositionFromPoint(x, y, { shadowRoots: path.filter(each => each instanceof ShadowRoot) }) ?? {};
    const word = node?.nodeType === Node.TEXT_NODE && !(node.parentElement && getComputedStyle(node.parentElement).userSelect === 'none') ? wordAt(node, offset) : null;
    // 空白处也会给出最近的字，隔多远都给：手指在字上或紧挨着才算。
    const text = word && [...word.range.getClientRects()].some(({ left, right, top, bottom }) => x >= left - NEAR && x <= right + NEAR && y >= top - NEAR && y <= bottom + NEAR) ? word.text : '';
    if (text) getSelection().setBaseAndExtent(word.range.startContainer, word.range.startOffset, word.range.endContainer, word.range.endOffset);
    else if (editable && host.contains(node)) getSelection().collapse(node, offset);
    if (text || editable) tell({ kind: 'picked', text, editable });
  };
  // 一根手指点按的那次 touchstart；多根手指、滑开了的是 null。
  let began = null;
  const near = ({ changedTouches: [{ clientX, clientY }] }) => Math.hypot(clientX - began.touches[0].clientX, clientY - began.touches[0].clientY) < 10;
  document.addEventListener('touchstart', event => {
    began = event.touches.length === 1 ? event : null;
    clearTimeout(pressing);
    if (began?.isTrusted) pressing = setTimeout(press, HOLD, event, event.composedPath());
  }, { capture: true, passive: true });
  for (const name of ['touchend', 'touchcancel']) document.addEventListener(name, () => clearTimeout(pressing), { capture: true, passive: true });
  document.addEventListener('touchmove', event => { if (began && !near(event)) began = null; }, { capture: true, passive: true });
  document.addEventListener('touchend', event => {
    if (!event.isTrusted || !began || !near(event)) return;
    // 铺开成列表的（多选、size 大于 1）用手指点时，Chrome 不等 mousedown 就改了选中，要在抬手时拦下；滑动它的不算点。
    const select = selectOf(event);
    if (select?.multiple || select?.size > 1) point(event);
    // 网页取消了触摸就没有 click：等它处理完这次抬手，焦点在点到的输入处才算点到。按住 500 毫秒以上是长按。
    const start = began, path = event.composedPath();
    if (event.timeStamp - start.timeStamp < 500) setTimeout(() => {
      if ((start.defaultPrevented || event.defaultPrevented) && typed(path[0]) && document.hasFocus() && typed(focused()) && path.includes(focused())) tell({ kind: 'tap' });
    });
  }, { capture: true, passive: false });
  document.addEventListener('keydown', event => {
    const select = event.isTrusted && selectOf(event);
    const opens = [' ', 'Enter', 'F4'].includes(event.key) || (event.altKey && ['ArrowDown', 'ArrowUp'].includes(event.key));
    if (!select || !opens) return;
    event.preventDefault();
    offer(select);
  }, true);

  const TYPED = ['text', 'search', 'url', 'tel', 'email', 'password', 'number', 'date', 'time', 'datetime-local', 'month', 'week'];
  const typed = element => {
    const input = element?.tagName === 'INPUT' && TYPED.includes(element.type) ? element.type
      : element?.tagName === 'TEXTAREA' ? 'textarea' : element?.isContentEditable ? 'richtext' : null;
    return input !== null && !element.readOnly && !element.disabled ? input : null;
  };
  const focus = element => {
    const input = typed(element);
    tell({ kind: 'focus', editable: input !== null, input, mode: input && (element.inputMode || null) });
  };
  document.addEventListener('focusin', event => focus(target(event)), true);
  document.addEventListener('focusout', () => focus(null), true);
  if (document.hasFocus()) focus(document.activeElement);
  document.addEventListener('click', event => { if (event.isTrusted && typed(target(event))) tell({ kind: 'tap' }); }, true);

  // 网页写了剪贴板：只说一声，字由 browser.mjs 去读。`clipboardchange` 是真的写了才有（Chrome 144 起，https 网页，用户在这一页操作过）。
  // 没有它的网页只能看 `copy`、`cut`：它们在写之前就来，网页还能取消。等这一下做完，没被取消、又有选中的字，才肯定写了（`sure`）。
  const copied = sure => tell({ kind: 'copied', sure });
  if ('onclipboardchange' in (navigator.clipboard ?? {})) navigator.clipboard.addEventListener('clipboardchange', () => copied(true));
  else for (const name of ['copy', 'cut']) document.addEventListener(name, event => {
    const writes = !!codaSelected() && (name === 'copy' || typed(focused()) !== null);
    if (event.isTrusted) setTimeout(() => copied(writes && !event.defaultPrevented));
  }, true);

  // Chrome 只在换网址时报一次标题，网页后来改的由这里报。
  if (globalThis === globalThis.top) {
    const title = () => tell({ kind: 'title', title: document.title });
    const follow = () => { title(); if (document.head) new MutationObserver(title).observe(document.head, { childList: true, subtree: true, characterData: true }); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', follow, { once: true }); else follow();
  }

  const focused = () => { let element = document.activeElement; while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement; return element; };
  // 选中的文字；焦点不在这个框架里的回 null。密码框照 Chrome 的规矩不给。
  globalThis.codaSelected = () => {
    const element = focused();
    if (!document.hasFocus() || ['IFRAME', 'FRAME'].includes(element?.tagName)) return null;
    const { value, type, selectionStart, selectionEnd } = element ?? {};
    return typeof selectionStart !== 'number' ? String(getSelection()) : type === 'password' ? '' : value.slice(selectionStart, selectionEnd);
  };
  globalThis.codaReveal = () => {
    const element = focused(), view = visualViewport;
    element.scrollIntoViewIfNeeded();
    const { top, bottom } = element.getBoundingClientRect();
    return globalThis === globalThis.top ? { top: (top - view.offsetTop) * view.scale, bottom: (bottom - view.offsetTop) * view.scale } : null;
  };

  globalThis.codaPick = (asked, indexes) => {
    if (asked !== serial || !open?.select.isConnected) return false;
    const { select } = open, now = [...select.options], picked = indexes.map(index => open.options[index]);
    // 本来就选着的禁用项照样留着，只是不能新选。
    if (picked.some(option => !now.includes(option) || (option.matches(':disabled') && !option.selected))) return false;
    const before = now.map(option => option.selected);
    if (select.multiple) for (const option of now) option.selected = picked.includes(option);
    else picked[0].selected = true;
    if (now.some((option, index) => option.selected !== before[index])) {
      select.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
  };
}
export const SOURCE = `(${world})(${JSON.stringify(BINDING)})`;
