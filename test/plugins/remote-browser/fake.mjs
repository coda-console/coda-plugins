// 假的 Chrome：CDP 管道的对端。`answers` 按方法给回答（值或函数），没写的回 {}；写成 null 的不应答。
import { PassThrough } from 'node:stream';
import { Cdp } from '../../../plugins/remote-browser/lib/cdp.mjs';
import { friend } from '../../../plugins/remote-browser/lib/remote.mjs';
import { decoder, FRAME } from '../../../plugins/remote-browser/view/src/wire.mjs';

export const tick = async (times = 20) => { for (let i = 0; i < times; i++) await new Promise(resolve => setImmediate(resolve)); };
export const JPEG = Buffer.from('jpeg');

export class FakeChrome {
  asked = []; closed = 0; #tabs = 0; #owed = new Map(); #input = new PassThrough(); #output = new PassThrough();
  constructor(answers = {}) {
    this.answers = answers;
    this.exited = new Promise(resolve => { this.exit = () => { this.cdp.close(); resolve(); }; });
    let rest = '';
    this.#input.setEncoding('utf8').on('data', chunk => {
      rest += chunk;
      for (let end; (end = rest.indexOf('\0')) !== -1;) { const message = JSON.parse(rest.slice(0, end)); rest = rest.slice(end + 1); this.#answer(message); }
    });
    this.cdp = new Cdp(this.#input, this.#output);
  }
  #write(message) { this.#output.write(`${JSON.stringify(message)}\0`); }
  #answer({ id, method, params, sessionId }) {
    this.asked.push({ method, params, session: sessionId });
    const given = this.answers[method], result = typeof given === 'function' ? given(params, sessionId) : given;
    if (result === null) { this.#owed.set(method, { id, sessionId }); return; }
    this.#write({ id, sessionId, result: result ?? this.#usual(method, params) });
  }
  #usual(method, params) {
    if (method === 'Target.setDiscoverTargets') this.page('about:blank');
    if (method === 'Target.createTarget') return { targetId: this.page(params.url, params.hidden ? 'other' : 'page') };
    if (method === 'Target.attachToTarget') return { sessionId: `s-${params.targetId}` };
    if (method === 'Target.closeTarget') this.emit('Target.targetDestroyed', { targetId: params.targetId });
    if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1 }] };
    if (method === 'Page.captureScreenshot') return { data: JPEG.toString('base64') };
    if (method === 'Page.navigate') this.emit('Target.targetInfoChanged', { targetInfo: { targetId: this.asked.at(-1).session.slice(2), url: params.url, title: params.url } });
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { offsetX: 0, offsetY: 0, scale: 2 } };
    if (method === 'Runtime.evaluate') return { result: { value: true } };
    return {};
  }
  // 不应答的那一次，现在答。
  reply(method, result, error) { this.#write({ ...this.#owed.get(method), result, error }); }
  // 隐藏的页，Chrome 报的种类是 `other`。
  page(url, type = 'page') {
    const targetId = `t${++this.#tabs}`;
    this.emit('Target.targetCreated', { targetInfo: { targetId, type, url, title: url } });
    return targetId;
  }
  emit(method, params, sessionId) { this.#write({ method, params, sessionId }); }
  // `size`：这一帧是多大的视口出的，不写就是现在的；`taken`：什么时候拍下的。
  frame(data, session = 's-t1', { width, height } = this.of('Emulation.setDeviceMetricsOverride').at(-1).params, taken = Date.now()) {
    this.emit('Page.screencastFrame', { data: Buffer.from(data).toString('base64'), sessionId: 7, metadata: { deviceWidth: width, deviceHeight: height, timestamp: taken / 1000 } }, session);
  }
  of(method) { return this.asked.filter(each => each.method === method); }
  async close(graceful) { this.closed++; graceful?.().catch(() => {}); this.exit(); }
}

export const VIEWPORT = { width: 390, height: 844, dpr: 3, mobile: true };
export const LOCAL = { local: true }, PHONE = { device: 'd-1', role: 'client', name: '我的 iPhone' };
// 宿主核过的好友：`who` 是哪个人（一位十六进制），`machine` 是 TA 从哪台机器来；`via` 是同空间另一台转来的。
export const author = who => `ed25519:${who.repeat(64)}`;
export function friendOf(who, { machine = '1', via } = {}) {
  const peer = { author: author(who), rootAuthor: author(who), machine: author(machine), bindingAuthor: author(who), channel: 'link:x', scope: 'coda-space/s' };
  return via ? { machine: via, delegatedFriend: { ...peer, viaMachine: via } } : { friend: peer };
}

// 照页面的用法经处理函数走一遍；`remote` 是被测的，`caller` 是发请求的设备。
// 好友走给好友的入口，别人走机主的。`acks`：像真的页面那样，每显示一帧就确认。
// 解码用页面的那一份：分几段来的画面收齐了才进 `read`。
export function client(remote, caller = LOCAL, { acks = false, from = caller.friend || caller.delegatedFriend ? friend : undefined } = {}) {
  let last = Promise.resolve();
  const gone = new AbortController(), read = [];
  const ask = async (path, body, { method = 'POST', as = caller, signal = gone.signal } = {}) => {
    const response = await remote.handle(new Request(`http://service${path}`, { method, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) }), { caller: as, signal }, from);
    return { status: response.status, response, body: response.status === 204 || method === 'GET' && response.ok ? null : await response.json() };
  };
  const self = {
    ask, read, ended: false,
    events: type => read.filter(each => each.event?.type === type).map(each => each.event),
    frames: () => read.filter(each => each.type === FRAME),
    async connect(viewport = VIEWPORT, { quality, zone, auto, page } = {}) {
      const answer = await ask('/connect', { viewport, quality, zone, auto, page });
      self.session = answer.body.session;
      return answer;
    },
    async view() {
      const answer = await ask(`/view?session=${self.session}`, null, { method: 'GET' });
      if (!answer.response.ok) return answer;
      const take = decoder();
      (async () => { for await (const chunk of answer.response.body) {
        const came = take(chunk), shown = came.findLast(each => each.type === FRAME);
        for (const each of came) if (each.jpeg) each.jpeg = Buffer.from(await each.jpeg.arrayBuffer());
        read.push(...came.filter(each => each.type !== FRAME || each.jpeg));
        if (acks && shown) self.ack(shown.number, { trip: 1 });
      } self.ended = true; })().catch(() => { self.ended = true; });
      await tick();
      return answer;
    },
    act: body => ask(`/act?session=${self.session}`, body),
    seq: 0,
    // 一批答了再发下一批。
    input: events => last = last.then(() => ask(`/input?session=${self.session}`, { seq: ++self.seq, events })),
    ack: (frame, more) => ask(`/ack?session=${self.session}`, { frame, got: [[frame, 0]], operations: [], local: [], ...more }),
    leave: () => gone.abort(),
  };
  return self;
}

// 假的浏览器程序，给启动那一段用。名字里带 lingering 的留下一个辅助进程，等测试写了 `log.go`（或目录删了）才退。
export const PROGRAM = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.RB_LOG, process.argv.slice(1).join(' ') + '\\n');
if (process.argv[1].includes('nosandbox')) { console.error('FATAL: No usable sandbox!'); process.exit(1); }
const { Socket } = await import('node:net');
if (process.argv[1].includes('lingering')) (await import('node:child_process')).spawn('sh', ['-c', 'while [ -e "$RB_LOG" ] && [ ! -e "$RB_LOG.go" ]; do sleep 0.02; done'], { stdio: 'ignore' }).unref();
const out = new Socket({ fd: 4 });
let rest = '';
new Socket({ fd: 3 }).setEncoding('utf8').on('data', chunk => {
  rest += chunk;
  for (let end; (end = rest.indexOf('\\0')) !== -1; rest = rest.slice(end + 1)) {
    const { id, method } = JSON.parse(rest.slice(0, end));
    out.write(JSON.stringify({ id, result: { product: 'Fake/1', zone: process.env.TZ } }) + '\\0', () => { if (method === 'Browser.close') process.exit(0); });
  }
}).on('end', () => process.exit(0));
`;
