// 盖在画面上的浮层：标签页、更多、下拉框、网页弹窗、右键菜单。同时只有一个。
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (name in node && name !== 'role') node[name] = value;
    else if (value !== null) node.setAttribute(name, value);
  }
  node.append(...children.filter(child => child !== null));
  return node;
}
export function icon(path, className = '') {
  const holder = document.createElement('div');
  holder.innerHTML = `<svg viewBox="0 0 24 24" class="${className}" aria-hidden="true">${path}</svg>`;
  return holder.firstChild;
}
export const ICONS = {
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>', cross: '<path d="m6 6 12 12M18 6 6 18"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>', open: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.7-1.5"/>',
  reload: '<path d="M20 11a8 8 0 1 0-2.3 6.3"/><path d="M20 5v6h-6"/>',
  warn: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
};

export const hostOf = url => { try { return new URL(url).host; } catch { return ''; } };
export const QUALITIES = { auto: '自动', smooth: '流畅', sharp: '高清' };

// 「更多」里的实时数字：每行 [名字, 数值]，还没量到的写「—」。
export function speedOf({ operation, trip, browser, local, fps, bytes, quality, scale }) {
  const span = ms => ms === null ? '—' : `${Math.max(1, Math.round(ms))} 毫秒`;
  return [['操作到画面', span(operation)], ['网络往返', span(trip)], ['浏览器出图', span(browser)], ['本机显示', span(local)],
    ['画面', `每秒 ${fps} 帧，${bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.round(bytes / 1000)} KB`}`],
    ['当前画质', quality === undefined ? '—' : scale === 0 ? `${quality}，全尺寸` : `${quality}，${scale} 倍`]];
}

// 网页弹窗要显示的字与按钮；`input` 是输入框里先写着的。
export function dialogOf({ kind, message, default: before, url }) {
  if (kind === 'beforeunload') return { title: '离开这个网页？', message: '网页说还有没保存的内容。', yes: '离开', no: '留下' };
  return { title: hostOf(url) || '网页', message, yes: '好', no: kind === 'alert' ? null : '取消', ...(kind === 'prompt' ? { input: before } : {}) };
}
// 下拉框点完交回哪些序号。能选的一项都没有时，只能关闭。
export const pickable = select => select.options.some(option => !option.disabled);

export class Panels {
  #root; #mac; #closed; #mask = null; #dismiss = null;
  kind = null;
  // `closed()`：浮层没了，键盘焦点该还给画面。
  constructor({ root, mac, closed }) {
    this.#root = root;
    this.#mac = mac;
    this.#closed = closed;
    root.addEventListener('keydown', event => this.#key(event));
  }

  close() {
    if (!this.#mask) return;
    this.#take();
    this.#closed();
  }
  #take() { this.#mask?.remove(); this.#mask = this.#dismiss = this.kind = null; }
  // `dismiss`：点外面或按 Esc；没有就不能这样关。
  #show(kind, content, { center = false, dismiss = () => this.close() } = {}) {
    this.#take();
    this.kind = kind;
    this.#dismiss = dismiss;
    this.#mask = el('div', { className: `mask${center ? ' center' : ''}`, onclick: event => { if (event.target === this.#mask) this.#dismiss?.(); } }, content);
    this.#mask.addEventListener('contextmenu', event => event.preventDefault());
    // 浮层出来时手指还按着（长按）：松开那一下不是点它。按键盘的 `detail` 是 0。
    let fresh = true;
    this.#mask.addEventListener('pointerdown', () => { fresh = false; }, true);
    this.#mask.addEventListener('click', event => { if (fresh && event.detail) event.stopImmediatePropagation(); }, true);
    this.#root.append(this.#mask);
    (content.querySelector('input, [data-first]') ?? content).focus({ preventScroll: true });
    content.querySelector('[data-first]')?.scrollIntoView({ block: 'center' });
  }
  #key(event) {
    if (!this.#mask) return;
    if (event.key === 'Escape') { event.preventDefault(); this.#dismiss?.(); return; }
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (event.key !== 'Tab' && (!step || event.target.tagName === 'INPUT')) return;
    event.preventDefault();
    const all = [...this.#mask.querySelectorAll('button:not(:disabled), input')], at = all.indexOf(document.activeElement);
    const next = event.key === 'Tab' ? (event.shiftKey ? -1 : 1) : step;
    all[at < 0 ? (next > 0 ? 0 : all.length - 1) : (at + next + all.length) % all.length]?.focus();
  }

  #sheet(kind, title, body, { left = null, right = null, dismiss } = {}) {
    const kept = this.kind === kind ? this.#mask.querySelector('.body').scrollTop : null;
    this.#show(kind, el('div', { className: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, tabIndex: -1 },
      el('header', {}, left ?? el('span'), el('h2', {}, title), right ?? el('span')), el('div', { className: 'body' }, ...body)), { dismiss });
    if (kept !== null) this.#mask.querySelector('.body').scrollTop = kept;
  }
  #alert(kind, { title, message, yes, no, input, danger = false }, answer) {
    const field = input === undefined ? null : el('input', { type: 'text', value: input, 'aria-label': message || title });
    const done = accept => answer(accept, field?.value);
    const box = el('form', { className: 'alert', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': title, tabIndex: -1, onsubmit: event => { event.preventDefault(); done(true); } },
      el('div', { className: 'say' }, el('b', {}, title), el('p', {}, message), field),
      el('footer', {}, no ? el('button', { type: 'button', onclick: () => done(false) }, no) : null, el('button', { type: 'submit', className: danger ? 'red' : '', ...(this.#mac && !field && !danger ? { 'data-first': '' } : {}) }, yes)));
    this.#show(kind, box, { center: true, dismiss: no ? () => done(false) : null });
    field?.select();
  }

  // 答了也不撤：受控端说弹窗没了才由外面关掉。
  dialog(dialog, answer) {
    this.#alert('dialog', dialogOf(dialog), (accept, text) => answer(accept, accept ? text : undefined));
  }
  confirm(words, yes) { this.#alert('confirm', words, accept => { this.close(); if (accept) yes(); }); }

  // `pick(序号们)`，不选是 null。
  select(select, pick) {
    const done = indexes => { this.close(); pick(indexes); };
    const cancel = () => done(null), chosen = new Set(select.options.filter(option => option.selected).map(option => option.index));
    const rows = [];
    let group = null;
    for (const { index, label, group: under, disabled } of select.options) {
      if (under !== group && under) rows.push(el('div', { className: 'group' }, under));
      group = under;
      const tick = icon(ICONS.check), mark = () => { tick.style.visibility = chosen.has(index) ? '' : 'hidden'; row.setAttribute('aria-checked', chosen.has(index)); };
      const row = el('button', { role: select.multiple ? 'checkbox' : 'radio', disabled, ...(chosen.has(index) && !disabled && !rows.some(each => 'first' in each.dataset) ? { 'data-first': '' } : {}),
        onclick: () => {
          if (!select.multiple) return done([index]);
          if (!chosen.delete(index)) chosen.add(index);
          mark();
        } }, el('span', { className: 'name' }, label || '（空白）'), tick);
      mark();
      rows.push(row);
    }
    const usable = pickable(select);
    this.#sheet('select', select.multiple ? '可以选几项' : '选一项', [
      rows.length ? el('div', { className: 'list', role: select.multiple ? 'group' : 'radiogroup' }, ...rows) : null,
      usable ? null : el('p', { className: 'none' }, '没有可以选的'),
    ].filter(Boolean), {
      left: el('button', { onclick: cancel }, usable ? '取消' : '关闭'),
      right: select.multiple && usable ? el('button', { onclick: () => done([...chosen].sort((a, b) => a - b)) }, '完成') : null,
      dismiss: cancel,
    });
  }

  tabs({ tabs, active }, { go, shut, open }) {
    this.#sheet('tabs', '标签页', [
      el('div', { className: 'list' }, ...tabs.map(tab => {
        const name = tab.title || hostOf(tab.url) || '新标签页';
        return el('div', { className: 'tab' },
          el('button', { className: 'go', 'aria-current': tab.id === active ? 'true' : null, onclick: () => { this.close(); if (tab.id !== active) go(tab.id); } },
            el('span', { className: 'name' }, name, el('small', {}, hostOf(tab.url) || '还没有打开网页')), tab.id === active ? icon(ICONS.check) : null),
          el('button', { className: 'close', 'aria-label': `关闭「${name}」`, onclick: () => shut(tab.id) }, icon(ICONS.cross)));
      })),
      el('div', { className: 'list' }, el('button', { className: 'tint', onclick: () => { this.close(); open(); } }, '新标签页')),
    ]);
  }

  // `speed` 是显示实时数字的那一块，外面自己更新。
  more({ machine, quality, desktop, speed }, { setQuality, setDesktop, clear, quit }) {
    this.#sheet('more', `${machine} 上的浏览器`, [
      el('div', { className: 'list' },
        el('div', {}, '画质', el('span', { className: 'segments', role: 'radiogroup', 'aria-label': '画质' }, ...Object.entries(QUALITIES).map(([id, label]) =>
          el('button', { role: 'radio', 'aria-checked': String(id === quality), onclick: () => setQuality(id) }, el('span', {}, label))))),
        this.#mac ? null : el('button', { role: 'switch', 'aria-checked': String(desktop), onclick: () => setDesktop(!desktop) }, '电脑版网页', el('i', { className: 'switch' }))),
      speed,
      el('div', { className: 'list' },
        el('button', { className: 'red', onclick: () => this.confirm({ title: '清除全部数据？', message: `你在 ${machine} 上这个浏览器里登录过的网站都要重新登录。`, yes: '清除', no: '取消', danger: true }, clear) }, '退出所有网站并清除数据'),
        el('button', { className: 'red', onclick: () => { this.close(); quit(); } }, el('span', {}, '关闭浏览器', el('small', {}, '登录状态会保留')))),
    ]);
  }

  // `items`：[字, 能不能点, 做什么]，null 是分隔线；回答各个按钮，之后还能改能不能点。`above`：放在手指上方，不被手挡住；上面放不下才在下方。
  menu(x, y, items, { above = false } = {}) {
    const buttons = [], list = el('div', { className: 'menu', role: 'menu', tabIndex: -1 }, ...items.map(item => {
      if (!item) return el('hr');
      const [label, enabled, run] = item, button = el('button', { role: 'menuitem', disabled: !enabled, onclick: () => { this.close(); run(); } }, label);
      buttons.push(button);
      return button;
    }));
    this.#show('menu', list);
    const box = this.#root.getBoundingClientRect();
    list.style.left = `${Math.max(4, Math.min(x - box.left, box.width - list.offsetWidth - 4))}px`;
    const high = list.offsetHeight, over = y - box.top - high - 24, top = !above ? y - box.top : over >= 4 ? over : y - box.top + 24;
    list.style.top = `${Math.max(4, Math.min(top, box.height - high - 4))}px`;
    return buttons;
  }
}
