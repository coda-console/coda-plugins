// 带码的失败，按 `status` 答给页面：{ error: { code, message }, …more }。
export class Failure extends Error {
  constructor(status, code, message, more = {}) { super(message); Object.assign(this, { status, code, more }); }
}
export const invalid = message => new Failure(400, 'invalid_input', message);
// 浏览器的进程没有全退：不能再开新的，等插件重启时由宿主清掉。
export class Stuck extends Failure {
  constructor() { super(503, 'browser_unavailable', '浏览器没有关干净，需要重启插件'); }
}
// 一个浏览器都没有，设置里也没填：机主可以在页面里点着装。
export class Missing extends Failure {
  constructor() { super(503, 'browser_unavailable', '这台机器没有装 Chrome 或 Chromium'); }
}
// 有浏览器，但真的开过，用不起来。
export class Unopened extends Failure {
  constructor(message) { super(503, 'browser_unavailable', message); }
}
export const unlessStuck = error => { if (error instanceof Stuck) throw error; };
