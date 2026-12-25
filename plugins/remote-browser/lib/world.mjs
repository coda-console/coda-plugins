// 在每个框架的隔离环境里运行的脚本：接管下拉框，报告焦点在不在可输入处、点到了可输入处，和标题的变化。网页的主环境看不到这里的任何东西，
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
  // 一根手指点按的那次 touchstart；多根手指、滑开了的是 null。
  let began = null;
  const near = ({ changedTouches: [{ clientX, clientY }] }) => Math.hypot(clientX - began.touches[0].clientX, clientY - began.touches[0].clientY) < 10;
  document.addEventListener('touchstart', event => { began = event.touches.length === 1 ? event : null; }, { capture: true, passive: true });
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
