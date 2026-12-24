// 带码的失败，按 `status` 答给页面：{ error: { code, message }, …more }。
export class Failure extends Error {
  constructor(status, code, message, more = {}) { super(message); Object.assign(this, { status, code, more }); }
}
export const invalid = message => new Failure(400, 'invalid_input', message);
