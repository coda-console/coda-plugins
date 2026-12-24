// 手指、鼠标与滚轮变成输入事件。`at(clientX, clientY)` 换算成网页坐标。
export const EDGE = 24;           // 从左边缘起手又横着滑的是返回手势
export const TAP_MOVE = 10, TAP_TIME = 500;
const LINE = 16;
const BUTTONS = ['left', 'middle', 'right'];
export const modifiers = event => (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);

export class Touch {
  #send; #at; #pan; #down = new Map(); #ids = 0; #first = null; #edge = null; #panning = null;
  // `pan(dy)`：键盘盖住了一截画面时，在本机移动画面；没有可移的回 false，这一下就归网页。
  constructor(send, at, pan = () => false) { this.#send = send; this.#at = at; this.#pan = pan; }
  #tell(phase) { this.#send({ type: 'touch', phase, points: [...this.#down.values()] }); }

  down({ pointerId, clientX, clientY, timeStamp }) {
    this.#panning = null;
    this.#edge = !this.#down.size && clientX < EDGE ? { clientX, clientY } : null;
    this.#first = this.#down.size ? null : { clientX, clientY, timeStamp };
    this.#down.set(pointerId, { id: ++this.#ids % 1000, ...this.#at(clientX, clientY) });
    this.#tell('start');
  }
  move({ pointerId, clientX, clientY }) {
    if (this.#panning?.pointerId === pointerId) {
      this.#pan(clientY - this.#panning.clientY);
      this.#panning.clientY = clientY;
      return;
    }
    const finger = this.#down.get(pointerId);
    if (!finger) return;
    if (this.#edge) {
      const across = Math.abs(clientX - this.#edge.clientX), along = Math.abs(clientY - this.#edge.clientY);
      if (Math.max(across, along) > TAP_MOVE) {
        if (across > along) return this.cancel();
        this.#edge = null;
      }
    }
    if (this.#first && Math.hypot(clientX - this.#first.clientX, clientY - this.#first.clientY) > TAP_MOVE) {
      const across = clientX - this.#first.clientX, along = clientY - this.#first.clientY;
      this.#first = null;
      if (Math.abs(along) > Math.abs(across) && this.#pan(along)) {
        this.cancel();
        this.#panning = { pointerId, clientY };
        return;
      }
    }
    this.#down.set(pointerId, { id: finger.id, ...this.#at(clientX, clientY) });
    this.#tell('move');
  }
  // 抬起；回答这一下是不是点按。
  up({ pointerId, timeStamp }) {
    if (!this.#down.delete(pointerId)) return false;
    this.#tell('end');
    return !!this.#first && timeStamp - this.#first.timeStamp < TAP_TIME;
  }
  cancel() {
    if (!this.#down.size) return;
    this.#down.clear();
    this.#tell('cancel');
  }
}

export class Mouse {
  #send; #at; #held = new Set(); #last = { x: 0, y: 0 };
  constructor(send, at) { this.#send = send; this.#at = at; }
  get holding() { return this.#held.size > 0; }
  #tell(phase, button, clicks, event) {
    const buttons = [...this.#held].reduce((sum, each) => sum + [1, 4, 2][BUTTONS.indexOf(each)], 0);
    this.#send({ type: 'mouse', phase, ...this.#last, button, buttons, clicks, modifiers: event ? modifiers(event) : 0 });
  }
  move(event) {
    this.#last = this.#at(event.clientX, event.clientY);
    this.#tell('move', this.#held.values().next().value ?? 'none', 0, event);
  }
  down(event) {
    const button = BUTTONS[event.button];
    this.#last = this.#at(event.clientX, event.clientY);
    this.#held.add(button);
    this.#tell('down', button, Math.min(Math.max(event.detail, 1), 3), event);
  }
  up(event) {
    const button = BUTTONS[event.button];
    if (!this.#held.delete(button)) return;
    this.#last = this.#at(event.clientX, event.clientY);
    this.#tell('up', button, Math.min(Math.max(event.detail, 1), 3), event);
  }
  release() {
    for (const button of [...this.#held]) { this.#held.delete(button); this.#tell('up', button, 1); }
  }
  wheel(event, height) {
    const unit = event.deltaMode === 1 ? LINE : event.deltaMode === 2 ? height : 1;
    this.#send({ type: 'wheel', ...this.#at(event.clientX, event.clientY), dx: event.deltaX * unit, dy: event.deltaY * unit, modifiers: modifiers(event) });
  }
}
