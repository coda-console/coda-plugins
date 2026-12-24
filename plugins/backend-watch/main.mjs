import { readFileSync } from 'node:fs';
import { journal } from './lib/journal.mjs';
import { SESSION, feed, readNotices } from './lib/notices.mjs';
import { initial, MINUTE, observe } from './lib/monitor.mjs';
import { probe } from './lib/probe.mjs';
import { sample } from './lib/source.mjs';

const WATCH = 'backend-watch/monitor@1', SOURCE = 'metrics/source@1';
const id = value => value?.split('/').at(-1) || '';
export class Watch {
  constructor(coda, store, now = Date.now) {
    this.coda = coda;
    this.store = store;
    this.now = now;
    this.serial = Promise.resolve();
  }
  async start() {
    const { coda } = this;
    const value = ({ record }) => {
      if (!this.data || this.stopper.signal.aborted || record.key !== this.data.target)
        throw coda.error('unavailable', '巡检已停用或目标已变更', { effects: 'none' });
      return this.data;
    };
    coda.handle(WATCH, 'report', (_, ctx) => {
      const { notices, ...state } = value(ctx);
      return { ...state, targetName: this.targetName, sourceId: this.sourceId, readAt: this.now(),
        alerts: this.published !== notices.at(-1)?.cursor ? 'pending' : 'enabled', storageError: this.storageError };
    });
    coda.handle(SOURCE, 'sample', (_, ctx) => sample(value(ctx), this.now()));
    coda.handle(SESSION, 'read', (input, ctx) => readNotices(value(ctx), input));
    coda.handle(SESSION, 'post', () => {
      throw coda.error('forbidden', '后端巡检只提供只读提醒', { effects: 'none' });
    });
    let updated = false;
    this.subscription = coda.settings.onChange(settings => {
      updated = true;
      this.configure(settings).catch(() => console.error('后端巡检配置失败'));
    });
    const settings = await coda.settings.get();
    if (!updated) await this.configure(settings);
    else await this.serial;
  }
  stop() {
    this.disposed = true;
    this.subscription?.dispose();
    clearTimeout(this.timer);
    this.stopper?.abort();
  }
  configure(settings) {
    if (this.disposed) return;
    const target = id(settings['backend-watch.target']);
    clearTimeout(this.timer);
    this.stopper?.abort();
    this.data = null;
    this.stopper = new AbortController();
    const { signal } = this.stopper;
    const apply = async () => {
      if (signal.aborted) return;
      this.sourceId = null;
      this.storageError = null;
      this.targetName = null;
      if (!target) await this.store.clear();
      let data = null;
      if (target) {
        try { data = await this.store.load(target, this.now()); }
        catch {
          // A damaged or newer checkpoint may still be recoverable. Keep monitoring without replacing it.
          this.storageError = 'read';
          data = initial(target);
          console.error('后端巡检无法读取存档，本次仅在内存中巡检');
        }
      }
      if (signal.aborted) return;
      this.data = data;
      this.published = null;
      try { await this.publish(data); }
      catch (error) {
        if (!target) throw error;
        console.error('后端巡检提醒待发布，下一轮重试');
      }
      const key = target, name = '后端 · ' + target.slice(0, 8);
      await this.coda.replace(WATCH, target ? [{ key, spec: { name, target }, status: {} }] : []);
      const [source] = await this.coda.replace(SOURCE, target ? [{ key, spec: { name, objectId: 'coda://machines/' + target,
        sourceType: 'backend', intervalSeconds: 60, group: '后端巡检' }, status: { state: 'idle' } }] : []);
      this.sourceId = source?.id ?? null;
      if (target && !signal.aborted) this.schedule(signal, this.now());
    };
    return this.serial = this.serial.then(apply, apply);
  }
  schedule(signal, due) {
    this.timer = setTimeout(() => {
      if (signal.aborted) return;
      const tick = async () => {
        try { await this.poll(signal, due); }
        catch { console.error('后端巡检本轮失败，下一分钟重试'); }
        if (signal.aborted) return;
        // The minute closes one second after the boundary, followed by an optional five-second path probe.
        const now = this.now();
        this.schedule(signal, Math.ceil((now + 30000 - 10000) / MINUTE) * MINUTE + 10000);
      };
      this.serial = this.serial.then(tick, tick);
    }, Math.max(0, due - this.now()));
    this.timer.unref();
  }
  async poll(signal, due) {
    const start = this.now();
    if (signal.aborted) return;
    const data = this.data;
    const reading = await probe(this.coda, data.target, signal);
    if (signal.aborted) return;
    const at = this.now();
    const delayed = start - due > 30000 || at - start > 15000;
    if (reading.name) this.targetName = reading.name;
    observe(data, delayed ? { state: 'observer' } : reading, at, Math.max(0, at - start));
    if (this.storageError !== 'read') {
      try { await this.store.save(data); this.storageError = null; }
      catch {
        this.storageError = 'write';
        console.error('后端巡检无法保存现场，当前记录只在内存中');
      }
    }
    if (!signal.aborted) await this.publish(data);
  }
  async publish(data) {
    const head = data?.notices.at(-1)?.cursor;
    if (head === this.published) return;
    await this.coda.replace(SESSION, feed(data));
    this.published = head;
  }
}

// 宿主打开带 main 的插件视图时，只认模块经 coda.views.register 登记过的，没登记就拒绝（view_failed）。
// 页面只走 window.coda，不靠处理者下发消息，所以 open 是空的。
const declared = () => JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).contributes.views;

let watch, views = [];
export async function activate(coda) {
  views = declared().map(({ id }) => coda.views.register(id, { open() {} }));
  watch = new Watch(coda, journal(coda.plugin.state));
  await watch.start();
}
export function deactivate() {
  watch?.stop();
  watch = null;
  for (const view of views.splice(0)) view.dispose();
}
