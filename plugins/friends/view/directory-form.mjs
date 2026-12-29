// 远程执行「仅限目录」的范围：逐行校验（1–50 条、绝对路径、≤1024 字节、至少一条读写、重复或互相包含）、持有方错误码的说明，
// 与目录编辑器（每条目录一张行卡片：路径输入框、读写 / 只读分段、移除按钮、行内错误）。
// 目标机平台前提（macOS 的 /usr/bin/sandbox-exec）不满足的 sandbox_unsupported 与目录填写错误分开说：前者是整台目标机的前提，不指到某一行。
import { fill, h } from './dom.mjs';

const MAX_DIRS = 50, MAX_PATH_BYTES = 1024;
export const ACCESS = { rw: '读写', ro: '只读' };
const OVERLAP = '允许目录之间不能互相包含或重复，请去掉其中一条';
const PLATFORM = '这台目标机不满足「仅限目录」的平台前提：要是 macOS，并且有 /usr/bin/sandbox-exec。这不是目录填写的问题；没有授出，也不会改成整台机器';

// 与目标机同一套字面规则：规范掉 `.`、`..`、多余斜杠与结尾斜杠，相同或一条在另一条里面就算重叠。经链接、大小写的真实路径以目标机为准。
const normalPath = path => {
  const parts = [];
  for (const part of path.split('/')) { if (part === '..') parts.pop(); else if (part && part !== '.') parts.push(part); }
  return `/${parts.join('/')}`;
};
const within = (path, parent) => path === parent || path.startsWith(parent === '/' ? '/' : `${parent}/`);

/** 逐行校验：`rows` 是行号（从 0 起）→ 这一行的问题，`form` 是整张表的问题（条数、没有读写的）；都没有才 `ok`。 */
export function dirProblems(dirs) {
  const rows = new Map();
  let form = null;
  if (!dirs.length) form = '至少要有一个目录';
  else if (dirs.length > MAX_DIRS) form = `最多 ${MAX_DIRS} 个目录，现在有 ${dirs.length} 个`;
  dirs.forEach(({ path }, i) => {
    if (!path) rows.set(i, '还没填路径');
    else if (!path.startsWith('/')) rows.set(i, '要填目标机上的绝对路径，以 / 开头');
    else if (new TextEncoder().encode(path).length > MAX_PATH_BYTES) rows.set(i, `路径太长（至多 ${MAX_PATH_BYTES} 字节）`);
  });
  // 重叠两两比较：只跳过路径本身写不对的行；参与重叠的每一行都标出（已标过的留着先标的那条）。
  const flat = dirs.map(dir => normalPath(dir.path)), malformed = new Set(rows.keys());
  for (let i = 0; i < dirs.length; i++) {
    for (let j = i + 1; j < dirs.length; j++) {
      if (malformed.has(i) || malformed.has(j) || !(within(flat[i], flat[j]) || within(flat[j], flat[i]))) continue;
      if (!rows.has(i)) rows.set(i, `与第 ${j + 1} 行（${dirs[j].path}）重叠：${OVERLAP}`);
      if (!rows.has(j)) rows.set(j, `与第 ${i + 1} 行（${dirs[i].path}）重叠：${OVERLAP}`);
    }
  }
  if (!form && dirs.length && !dirs.some(dir => dir.access === 'rw')) form = '至少要有一个「读写」的目录';
  return { rows, form, ok: !form && rows.size === 0 };
}

// 持有方的稳定错误码；数组的是 [指到某一行时, 指不到时]。
const FAIL_TEXT = {
  sandbox_unsupported: PLATFORM,
  restrict_unsupported: '这台机器上的「远程执行」版本太旧，不认识「仅限目录」：到那台机器上升到 0.2.0 及以上再试',
  restrict_dir_not_found: ['目录在目标机上不存在', '有目录在目标机上不存在'],
  restrict_dir_not_a_directory: ['这个路径在目标机上不是目录', '有路径在目标机上不是目录'],
  restrict_protected: ['与目标机上受保护的位置重叠：目录不能包含、也不能落在 Coda 的状态目录或 ~/.ssh 里面（整个家目录因为包含 ~/.ssh 也不行）：请选与它们不重叠的目录',
    '有目录与目标机上受保护的位置重叠：目录不能包含、也不能落在 Coda 的状态目录或 ~/.ssh 里面（整个家目录因为包含 ~/.ssh 也不行）：请选与它们不重叠的目录'],
  sandbox_failed: '目标机上的沙箱起不来，没有授出',
  target_offline: '目标机现在离线，没法探测：等它回来再试，没有授出',
  target_unreachable: '读不到目标机（可能被移出了空间）：等它回到空间再试',
  target_missing: '目标机上的远程执行记录不在了：先让那台机器重新打开远程执行',
  target_changed: '目标已经不是授权时的那台机器的记录了：关掉这张表单重新选',
  timeout: '目标机 30 秒内没有回应，没有授出：确认它在线、远程执行已打开，再试一次',
  restrict_overlap: OVERLAP,
  update_unsupported: '目标机上的「远程执行」或 Coda 后端版本太旧，还不支持更新：先在那台机器上更新，或去掉「包含更新」再提交',
  restrict_too_large: '范围太大，签不出授权记录：减少目录，或缩短路径',
  already_granted: '已经授给 TA 一条范围不同的授权：到那一行的菜单选「修改范围…」',
  disabled: '目标机上的远程执行没打开',
  invalid_input: '范围的格式不对：检查每一行的路径和读写',
  invalid_state: '这条授权已撤销或已失效，不能再改范围',
  not_found: '这条授权或目标记录已经不在了：关掉这张表单刷新一下',
};

/**
 * 持有方明确拒绝（refused）的说明：`{ text, detail, rows, platform }`。`rows` 是指到的行号（目录类错误按原话里的路径找、重叠按「第 N 条」的行号核对原写法），
 * `platform` 为 true 是目标机平台前提不满足（sandbox_unsupported），不是哪一行填错了。
 */
export function problemOf(dirs, error) {
  if (!error.code) return { text: `没有成功：${error.message}`, rows: [] };
  if (error.code === 'sandbox_unsupported') return { text: PLATFORM, detail: error.message, rows: [], platform: true };
  if (error.code === 'restrict_overlap') {
    const [, a, p, b, q] = /第 (\d+) 条（(.*)）与第 (\d+) 条（(.*?)），同一目录/s.exec(error.message) ?? [];
    const hit = a && dirs[a - 1]?.path === p && dirs[b - 1]?.path === q;
    return { text: hit ? `第 ${a} 行（${p}）与第 ${b} 行（${q}）：${OVERLAP}` : OVERLAP, detail: error.message, rows: hit ? [a - 1, b - 1] : [] };
  }
  const text = FAIL_TEXT[error.code], [one, any] = Array.isArray(text) ? text : [text, text];
  const hit = Array.isArray(text) ? dirs.map((dir, i) => ({ dir, i })).filter(({ dir }) => dir.path && error.message.includes(dir.path)).sort((x, y) => y.dir.path.length - x.dir.path.length)[0] : null;
  return { text: hit ? `第 ${hit.i + 1} 行（${hit.dir.path}）：${one}` : (any ?? `没有成功（${error.code}）`), detail: error.message, rows: hit ? [hit.i] : [] };
}

/** 范围的摘要：整台机器（包不包含更新），或「仅限目录 · N 个（K 个读写）」。 */
export const scopeSummary = (restrict, update) => (restrict ? `仅限目录 · ${restrict.dirs.length} 个（${restrict.dirs.filter(d => d.access === 'rw').length} 个读写）` : update ? '整台机器 · 包含更新' : '整台机器');

/**
 * 目录编辑器：`dirs` 是表单持有的数组（就地改）。打字只改这一行的值、重算各行内联错误，不重建任何输入框；加、删行才重建行。
 * `onChange()` 在每次改动后调；`setServerRows(rows)` 标出持有方指到的行；`setFrozen(true)` 签发进行中冻结全部控件。
 */
export function createDirEditor(dirs, onChange) {
  const list = h('ul', { class: 'dir-cards' }), form = h('p', { class: 'error', role: 'alert', hidden: true });
  const add = h('button', { class: 'btn quiet small', type: 'button', onclick: () => { dirs.push({ path: '', access: 'ro' }); server = []; build(); onChange(); } }, '添加目录');
  let cards = [], server = [], frozen = false;
  function card(dir, i) {
    const path = h('input', { type: 'text', class: 'mono', placeholder: '目标机上的绝对路径，如 /Users/me/work', autocomplete: 'off', spellcheck: 'false', 'aria-label': `第 ${i + 1} 行的路径`,
      oninput: e => { dir.path = e.target.value; server = []; refresh(); onChange(); } });
    path.value = dir.path;
    const segs = Object.entries(ACCESS).map(([value, label]) => h('button', { type: 'button', role: 'radio', 'aria-label': `第 ${i + 1} 行${label}`,
      onclick: () => { dir.access = value; server = []; refresh(); onChange(); } }, label));
    const remove = h('button', { class: 'btn quiet small', type: 'button', 'aria-label': `删除第 ${i + 1} 行`, onclick: () => { dirs.splice(dirs.indexOf(dir), 1); server = []; build(); onChange(); } }, '移除');
    const error = h('p', { class: 'row-error', role: 'alert', hidden: true });
    const li = h('li', { class: 'dir-card' }, h('div', { class: 'dir-line' }, path), h('div', { class: 'dir-line' }, h('div', { class: 'segs small', role: 'radiogroup', 'aria-label': `第 ${i + 1} 行的权限` }, ...segs), h('span', { class: 'spacer' }), remove), error);
    return { dir, li, path, segs, remove, error };
  }
  function build() {
    cards = dirs.map(card);
    fill(list, cards.map(one => one.li));
    refresh();
  }
  function refresh() {
    const { rows, form: whole } = dirProblems(dirs);
    cards.forEach((one, i) => {
      const text = rows.get(i) ?? null, bad = Boolean(text) || server.includes(i);
      // 空路径的新行先不报错，免得一加行就满屏红字；提交按钮照样不可用。
      const shown = text && !(one.dir.path === '' && text === '还没填路径') ? `第 ${i + 1} 行：${text}` : null;
      one.error.textContent = shown ?? '';
      one.error.hidden = !shown;
      one.li.className = `dir-card${bad && (shown || server.includes(i)) ? ' bad' : ''}`;
      one.segs.forEach((seg, k) => { const on = Object.keys(ACCESS)[k] === one.dir.access; seg.className = on ? 'on' : ''; seg.setAttribute('aria-checked', String(on)); seg.disabled = frozen; });
      one.path.disabled = one.remove.disabled = frozen;
    });
    form.textContent = whole ?? '';
    form.hidden = !whole;
    add.disabled = frozen || dirs.length >= MAX_DIRS;
  }
  build();
  return {
    node: h('div', { class: 'dirs-edit' }, list, form, add),
    setServerRows(rows) { server = rows; refresh(); },
    setFrozen(value) { frozen = value; refresh(); },
  };
}
