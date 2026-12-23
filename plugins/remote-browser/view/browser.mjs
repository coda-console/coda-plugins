// 最小的一页：连上、显示画面、点按、滑动、打字、输网址。
const SERVICE = 'coda-view://service/page';
const $ = id => document.getElementById(id), canvas = $('page'), note = $('note');
const mobile = matchMedia('(pointer: coarse)').matches;
let session = null, view = null, shown = 0, acked = 0, seq = 0, queue = [], sending = false, dialog = null;

const post = async (path, body) => {
  const response = await fetch(`${SERVICE}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (response.status === 204) return null;
  const answer = await response.json();
  if (!response.ok) throw Object.assign(new Error(answer.error.message), { code: answer.error.code });
  return answer;
};
const act = body => post(`act?session=${session}`, body).catch(error => say(error.message));
function say(text, ...buttons) {
  note.replaceChildren(text, ...buttons.map(([label, run]) => Object.assign(document.createElement('button'), { textContent: label, onclick: run })));
}
const size = () => ({ width: Math.max(100, Math.round(canvas.clientWidth)), height: Math.max(100, Math.round(canvas.clientHeight)), dpr: devicePixelRatio, mobile });

// —— 输入：一批没答完，后来的攒进下一批 ——
async function flush() {
  if (sending || !session || (!queue.length && acked === shown)) return;
  sending = true;
  const events = queue.splice(0, 500), ack = shown;
  try { await post(`input?session=${session}`, { seq: ++seq, ack, events }); acked = ack; }
  catch (error) { if (session) ended(error.message); }
  sending = false;
  flush();
}
const input = event => { queue.push(event); flush(); };
const point = event => {
  const box = canvas.getBoundingClientRect();
  return { x: (event.clientX - box.left) * view.width / box.width, y: (event.clientY - box.top) * view.height / box.height };
};
const modifiers = event => (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
const fingers = new Map(), BUTTONS = ['left', 'middle', 'right'];
for (const [name, phase] of [['pointerdown', 'start'], ['pointermove', 'move'], ['pointerup', 'end'], ['pointercancel', 'cancel']]) canvas.addEventListener(name, event => {
  if (!view) return;
  event.preventDefault();
  if (event.pointerType === 'mouse') {
    if (phase === 'start') { canvas.focus(); canvas.setPointerCapture(event.pointerId); }
    return input({ type: 'mouse', phase: { start: 'down', move: 'move', end: 'up', cancel: 'up' }[phase], ...point(event),
      button: phase === 'move' ? 'none' : BUTTONS[event.button] ?? 'none', buttons: event.buttons & 7, clicks: phase === 'move' ? 0 : 1, modifiers: modifiers(event) });
  }
  if (phase === 'move' && !fingers.has(event.pointerId)) return;
  if (phase === 'start' || phase === 'move') fingers.set(event.pointerId, { id: Math.abs(event.pointerId) % 1e9, ...point(event) }); else fingers.delete(event.pointerId);
  if (phase === 'cancel') fingers.clear();
  input({ type: 'touch', phase, points: [...fingers.values()] });
});
canvas.addEventListener('contextmenu', event => event.preventDefault());
canvas.addEventListener('wheel', event => { event.preventDefault(); if (view) input({ type: 'wheel', ...point(event), dx: event.deltaX, dy: event.deltaY, modifiers: modifiers(event) }); }, { passive: false });
for (const [name, phase] of [['keydown', 'down'], ['keyup', 'up']]) canvas.addEventListener(name, event => {
  event.preventDefault();
  input({ type: 'key', phase, key: event.key, code: event.code, keyCode: event.keyCode, repeat: event.repeat, modifiers: modifiers(event) });
});
$('typing').addEventListener('submit', event => {
  event.preventDefault();
  if ($('text').value) input({ type: 'text', text: $('text').value });
  else for (const phase of ['down', 'up']) input({ type: 'key', phase, key: 'Enter' });
  $('text').value = '';
});
$('bar').addEventListener('submit', event => { event.preventDefault(); $('url').blur(); act({ action: 'goto', url: $('url').value }); });
$('bar').addEventListener('click', event => { const action = event.target.dataset.act; if (action) act({ action }); });

// —— 画面与事件 ——
async function draw(number, bytes) {
  const image = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  if (canvas.width !== image.width || canvas.height !== image.height) Object.assign(canvas, { width: image.width, height: image.height });
  canvas.getContext('2d').drawImage(image, 0, 0);
  image.close();
  shown = number;
  flush();
}
const on = {
  viewport(event) { view = event; },
  page(event) { if (document.activeElement !== $('url')) $('url').value = event.url; },
  focus(event) { $('typing').hidden = !mobile || !event.editable; },
  dialog(event) {
    if (event.dialog) {
      const answer = accept => act({ action: 'dialog', accept });
      say(event.dialog.message, ['好', () => answer(true)], ...(event.dialog.kind === 'alert' ? [] : [['取消', () => answer(false)]]));
    } else if (dialog) say('');
    dialog = event.dialog;
  },
  select({ select }) {
    if (!select) return say('');
    const list = Object.assign(document.createElement('select'), { multiple: select.multiple });
    for (const option of select.options) list.append(Object.assign(new Option(option.label, option.index, false, option.selected), { disabled: option.disabled }));
    say('', ['选好', () => act({ action: 'select', id: select.id, indexes: [...list.selectedOptions].map(option => +option.value) })], ['取消', () => act({ action: 'select', id: select.id, indexes: null })]);
    note.prepend(list);
  },
  file: event => say(event.message),
  download: event => say(event.message),
  error: event => say(event.message),
  taken: event => ended(`${event.by}接着用了`),
  exit: event => ended(event.message),
};
function ended(text) {
  session = null;
  view = null;
  say(text, ['重新连接', connect]);
}

async function connect() {
  say('正在打开浏览器…');
  try {
    ({ session } = await post('connect', { viewport: size() }));
    shown = acked = seq = 0;
    queue = [];
    say('');
    const mine = session, reader = (await fetch(`${SERVICE}/view?session=${session}`)).body.getReader();
    let rest = new Uint8Array(0);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const joined = new Uint8Array(rest.length + value.length);
      joined.set(rest);
      joined.set(value, rest.length);
      rest = joined;
      for (let head; rest.length >= 5 && rest.length >= 5 + (head = new DataView(rest.buffer, rest.byteOffset).getUint32(1));) {
        const type = rest[0], body = rest.slice(5, 5 + head);
        rest = rest.subarray(5 + head);
        if (type === 1) { const event = JSON.parse(new TextDecoder().decode(body)); on[event.type]?.(event); }
        if (type === 2) await draw(new DataView(body.buffer).getUint32(0), body.subarray(5));
      }
    }
    if (session === mine) ended('连接断开了');
  } catch (error) { ended(error.message); }
}
let resizing;
new ResizeObserver(() => { clearTimeout(resizing); resizing = setTimeout(() => session && act({ action: 'viewport', viewport: size() }), 200); }).observe(canvas);
connect();
