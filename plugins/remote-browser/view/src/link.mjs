// 与受控端的连接：连上、读画面流、断了退避重连。状态交给 `onState`：
//   opening              正在打开
//   live                 连着
//   reconnecting         断了，正在重连
//   failed { code, reason }  连不上；还在自己重试，也可以手动
//   refused { reason }   不给用，不再重试
//   unavailable { reason, install }  那台机器上没有可用的浏览器；`install` 是受控端说的能不能装、上次装成什么样，没有就是不提供
//   installing { step, percent }  正在那台机器上装浏览器，装好自动连上
//   taken { by }         被自己的另一台设备接管
//   busy { by, owner }   别人在用；`by` 只有机主看得到，`owner` 是被机主接过去了
//   ended                对方停止了分享
//   closed { crashed, reason }  浏览器关了或意外退出了
//   stopped              页面不看了
import { decoder, EVENT, FRAME } from './wire.mjs';

export const SILENCE = 25_000, CONNECT_WITHIN = 90_000, GIVE_UP = 20_000, LONGEST = 15_000, LAST_WORDS = 1500, ANSWER_WITHIN = 15_000, ASK_EVERY = 1000;
export const delayOf = tries => Math.min(LONGEST, 500 * 2 ** tries);
const FINAL = { forbidden: 'refused', unsupported: 'unavailable', browser_unavailable: 'unavailable' };
// 宿主给的：那台机器离线、那边的插件停用或正在升级。说明原因，接着重试。
const AWAY = ['offline', 'service_unavailable'];

export class Link {
  #fetch; #base; #hello; #on; #run = null; #last = null; #session = null; #tries = 0; #downAt = null; #wake = null; #been = false;
  state = { name: 'stopped' };

  // `hello()` 是 /connect 的请求体，自动重连的再带上 `auto`：那时有别人在用就不接管；`on`：{ state(状态), event(事件), frame(画面), open() 新的一次连接开始了 }。
  constructor({ fetch, base, hello, on }) { this.#fetch = fetch; this.#base = base; this.#hello = hello; this.#on = on; }

  #set(state) { this.state = state; this.#on.state(state); }
  get live() { return this.state.name === 'live'; }

  start() {
    this.#abandon();
    this.#tries = 0;
    this.#downAt = null;
    this.#set({ name: 'opening' });
    this.#go(false);
  }
  // 回到前台：手上还有上次的画面，当作重连。
  resume() {
    this.#abandon();
    this.#tries = 0;
    this.#downAt = Date.now();
    this.#set({ name: 'reconnecting' });
    this.#go(true);
  }
  // 在那台机器上装浏览器。
  install() {
    this.#abandon();
    this.#tries = 0;
    this.#downAt = null;
    this.#set({ name: 'installing', step: 'check' });
    this.#go(true, true);
  }
  stop() {
    this.#abandon();
    this.#set({ name: 'stopped' });
  }
  // 网回来了：正等着重试的马上试。
  hurry() { this.#wake?.(); }
  // 输入那边先知道连接没了：接管与关闭会在流里说明，等一下；没有说明就重连。
  gone() {
    const run = this.#run;
    setTimeout(() => { if (run && run === this.#run) run.abort(); }, LAST_WORDS);
  }
  // 浏览器关了以后，`#last` 上没答完的（如清除数据）还等着说成没成；到下一次连接开始才作废。
  #abandon() {
    this.#run = null;
    this.#session = null;
    this.#last?.abort();
    this.#wake?.();
  }

  post(path, body, signal) { return this.#ask(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal }); }
  async #ask(path, options) {
    const response = await this.#fetch(`${this.#base}/${path}`, options);
    if (response.status === 204) return null;
    const answer = await response.json().catch(error => { if (response.ok) throw error; return {}; });
    if (!response.ok) throw Object.assign(new Error(answer.error?.message ?? '连接中断'), { code: answer.error?.code, by: answer.by, owner: answer.owner, install: answer.install });
    return answer;
  }
  input(batch) { return this.post(`input?session=${this.#session}`, batch, this.#run?.signal); }
  ack(receipt) { return this.post(`ack?session=${this.#session}`, receipt, this.#run?.signal); }
  // 到时没有应答，或这次连接断了，都算没送到。
  act(body) {
    const late = new AbortController(), timer = setTimeout(() => late.abort(), ANSWER_WITHIN);
    const signal = AbortSignal.any([this.#run.signal, late.signal]);
    // 有的实现中止请求后，读着的正文不会失败，所以中止自己也算。
    const cut = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    return Promise.race([this.post(`act?session=${this.#session}`, body, signal), cut]).finally(() => clearTimeout(timer));
  }

  // 装浏览器的进度：`install` 是现在的样子，正在装就一直问到有结果。到时没有应答，当作断线。
  async #follow(run, install) {
    const ask = method => {
      const timer = setTimeout(() => run.abort(), ANSWER_WITHIN);
      return this.#ask('install', { method, signal: run.signal }).finally(() => clearTimeout(timer));
    };
    install ??= await ask('POST');
    while (install.state === 'running' && run === this.#run) {
      this.#tries = 0;
      this.#downAt = null;
      this.#set({ name: 'installing', step: install.step, percent: install.percent });
      await new Promise(resolve => setTimeout(resolve, ASK_EVERY));
      if (run === this.#run) install = await ask('GET');
    }
    return install;
  }

  // `auto`：不是用户要的，是自己重连的。`installing`：先装浏览器，装好再连。
  async #go(auto, installing = false) {
    let run;
    const mine = () => run === this.#run;
    do {
      run = this.#run = this.#last = new AbortController();
      let problem = null, install = null;
      try { if (installing) install = await this.#follow(run); else await this.#once(run, mine, auto); } catch (error) { problem = error; }
      installing = false;
      if (mine() && problem?.install) try { install = await this.#follow(run, problem.install); } catch (error) { problem = error; }
      if (!mine()) return;
      run.abort();
      this.#session = null;
      if (install?.state === 'done') {
        this.#set({ name: 'opening' });
        auto = true;
        continue;
      }
      if (install) return this.#end({ name: 'unavailable', reason: install.reason ?? problem?.message, install });
      if (problem?.code === 'taken') return this.#end({ name: 'taken', by: problem.by });
      if (problem?.code === 'busy') return this.#end({ name: 'busy', by: problem.by, owner: problem.owner });
      // 连上过又不给用了：分享停止了。
      if (problem?.code === 'forbidden' && this.#been) return this.#end({ name: 'ended' });
      const final = FINAL[problem?.code];
      if (final) return this.#end({ name: final, reason: problem.message });
      const was = this.state.name;
      this.#downAt ??= Date.now();
      if (was === 'live') this.#set({ name: 'reconnecting' });
      else if (AWAY.includes(problem?.code)) this.#set({ name: 'failed', code: problem.code, reason: problem.message });
      else if (was === 'opening' || Date.now() - this.#downAt >= GIVE_UP) this.#set({ name: 'failed', reason: problem?.code === 'browser_error' ? problem.message : null });
      await new Promise(resolve => {
        const timer = setTimeout(resolve, delayOf(this.#tries++));
        this.#wake = () => { clearTimeout(timer); resolve(); };
      });
      this.#wake = null;
      auto = true;
    } while (mine());
  }
  #end(state) {
    this.#run = null;
    this.#session = null;
    this.#set(state);
  }

  async #once(run, mine, auto) {
    let timer = setTimeout(() => run.abort(), CONNECT_WITHIN);
    const heard = () => { clearTimeout(timer); timer = setTimeout(() => run.abort(), SILENCE); };
    try {
      const { session } = await this.post('connect', { ...this.#hello(), auto }, run.signal);
      if (!mine()) return;
      this.#session = session;
      this.#been = true;
      heard();
      const response = await this.#fetch(`${this.#base}/view?session=${session}`, { signal: run.signal });
      if (!response.ok) throw new Error('画面没有接上');
      const reader = response.body.getReader(), take = decoder();
      // 有的实现中止请求后，读着的那一下不会失败。
      run.signal.addEventListener('abort', () => reader.cancel().catch(() => {}), { once: true });
      for (let first = true; ; first = false) {
        const { done, value } = await reader.read();
        if (done || !mine()) return;
        heard();
        if (first) {
          this.#tries = 0;
          this.#downAt = null;
          this.#on.open();
          this.#set({ name: 'live' });
        }
        for (const message of take(value)) {
          if (message.type === FRAME) this.#on.frame(message);
          else if (message.type === EVENT) {
            const { event } = message;
            if (event.type === 'taken') { run.abort(); return this.#end({ name: 'taken', by: event.by }); }
            if (event.type === 'busy') { run.abort(); return this.#end({ name: 'busy', by: event.by, owner: event.owner }); }
            if (event.type === 'exit' && event.reason === 'stopped') return this.#end({ name: 'ended' });
            if (event.type === 'exit') return this.#end({ name: 'closed', crashed: event.reason === 'crashed', reason: event.message });
            this.#on.event(event);
          }
        }
      }
    } finally { clearTimeout(timer); }
  }
}
