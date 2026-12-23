// Chrome 的 DevTools 管道：以 \0 分隔的 JSON，写进 input、从 output 读。不监听任何端口。
export class Cdp {
  #input; #id = 0; #pending = new Map(); #parts = [];
  onEvent = () => {};
  closed = false;

  constructor(input, output) {
    this.#input = input;
    input.on('error', () => this.close());
    output.on('data', chunk => this.#read(chunk));
    output.on('close', () => this.close());
    output.on('error', () => this.close());
  }

  #read(chunk) {
    for (let end; (end = chunk.indexOf(0)) !== -1; chunk = chunk.subarray(end + 1)) {
      this.#parts.push(chunk.subarray(0, end));
      const message = JSON.parse(Buffer.concat(this.#parts).toString());
      this.#parts = [];
      this.#take(message);
    }
    if (chunk.length) this.#parts.push(chunk);
  }

  #take({ id, result, error, method, params, sessionId }) {
    if (id === undefined) {
      // 页面没了，它那边还没答的命令不会再有应答。
      if (method === 'Target.detachedFromTarget') this.#fail(call => call.sessionId === params.sessionId, '页面已经关闭');
      return this.onEvent(method, params, sessionId);
    }
    const call = this.#pending.get(id);
    this.#pending.delete(id);
    clearTimeout(call?.timer);
    if (error) call?.reject(new Error(`${call.method}：${error.message}`)); else call?.resolve(result);
  }

  #fail(which, reason) {
    for (const [id, call] of this.#pending) {
      if (!which(call)) continue;
      this.#pending.delete(id);
      clearTimeout(call.timer);
      call.reject(new Error(`${call.method}：${reason}`));
    }
  }

  // 不写 timeout 的一直等到应答、页面关闭或浏览器退出：弹窗开着时输入命令要等弹窗答完才有应答。
  send(method, params = {}, sessionId, { timeout } = {}) {
    if (this.closed) return Promise.reject(new Error(`${method}：浏览器已经退出`));
    return new Promise((resolve, reject) => {
      const id = ++this.#id;
      const timer = timeout && setTimeout(() => { this.#pending.delete(id); reject(new Error(`${method}：${timeout} 毫秒没有应答`)); }, timeout);
      this.#pending.set(id, { method, sessionId, resolve, reject, timer });
      this.#input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.#fail(() => true, '浏览器已经退出');
  }
}
