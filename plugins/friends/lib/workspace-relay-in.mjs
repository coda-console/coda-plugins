import { checkCiphertext, DIGEST, frameOf, MAX_CIPHERTEXT, MAX_CONTROL, readBounded, replay, restoreDelta, snapshot, unseal, UUID, watchLines } from './workspace-transfer.mjs';

const CDN = 'https://release-assets.githubusercontent.com';

export class IncomingWorkspaceRelay {
  constructor(cache, { fetchFile = globalThis.fetch, origins = CDN, log = text => console.error(text) } = {}) {
    this.cache = cache;
    this.fetchFile = fetchFile;
    this.setOrigins(origins);
    this.log = log;
    this.connections = new Map();
  }
  setOrigins(origins) {
    this.origins = new Set((typeof origins === 'string' ? origins : CDN).split(',').map(value => value.trim()).filter(value => {
      try { const url = new URL(value); return url.protocol === 'https:' && url.origin === value; }
      catch { return false; }
    }));
  }
  key(grant, connection) { return grant + '/' + connection; }
  observe({ grant, connection, signal, body, release }) {
    const key = this.key(grant, connection), slot = { signal, pending: null };
    this.connections.set(key, slot);
    return watchLines(body, signal, () => slot.pending?.text, line => {
      const frame = frameOf(line);
      if (frame?.type !== 'end' || frame.id !== slot.pending?.id) return;
      const { project, text, started, base, version } = slot.pending;
      slot.pending = null;
      if (!text || frame.error || signal.aborted) return;
      if (base !== version) {
        try { this.cache.put(grant, project, text); } catch { this.log('好友目录中转：缓存保存失败'); }
      }
      this.log(`好友目录中转：出借端镜像已确认，耗时 ${Math.round(performance.now() - started)} ms`);
    }, () => {
      if (this.connections.get(key) === slot) this.connections.delete(key);
      release();
    });
  }

  async receive({ request, grant, connection, signal, send }) {
    if (!this.origins.size) return new Response(null, { status: 404 });
    const slot = this.connections.get(this.key(grant, connection));
    if (!slot || slot.signal.aborted) return new Response(null, { status: 409 });
    const stop = AbortSignal.any([signal, slot.signal, AbortSignal.timeout(45_000)]);
    let action;
    try { action = JSON.parse(await readBounded(request.body, MAX_CONTROL, stop)); }
    catch { if (stop.aborted) throw stop.reason; throw new Error('好友中转请求格式不正确'); }
    if (!this.origins.size) return new Response(null, { status: 404 });
    if (action?.phase === 'hello') return new Response(null, { status: 204 });
    if (!UUID.test(action?.id)) throw new Error('好友中转请求编号不正确');
    if (slot.done) return new Response(null, { status: 409 });
    if (action.phase === 'offer') {
      if (slot.pending || !DIGEST.test(action.project) || !DIGEST.test(action.version)) throw new Error('无效的好友目录中转请求');
      let base = this.cache.get(grant, action.project);
      let offer = JSON.stringify({ base: base?.version ?? null, ...(base && base.version !== action.version ? { entries: base.entries } : {}) });
      if (Buffer.byteLength(offer) > MAX_CONTROL) {
        base = null;
        offer = JSON.stringify({ base: null });
      }
      slot.pending = { grant, connection, id: action.id, project: action.project, version: action.version,
        base: base?.version ?? null, cached: base, started: performance.now() };
      return new Response(offer, { headers: { 'content-type': 'application/json' } });
    }
    const run = slot.pending;
    if (!run || action.id !== run.id || run.busy) throw new Error('没有等待中的好友目录中转');
    run.busy = true;
    try {
      if (action.phase === 'download') {
        if (run.bytes || run.version === run.base) throw new Error('好友中转重复下载');
        const address = new URL(action.url);
        if (address.protocol !== 'https:' || address.username || address.password || address.hash || !this.origins.has(address.origin)
          || !Number.isSafeInteger(action.size) || action.size <= 0 || action.size > MAX_CIPHERTEXT || !DIGEST.test(action.digest))
          throw new Error('好友中转的下载地址或大小不受支持');
        const response = await this.fetchFile(address, { signal: stop, redirect: 'error' });
        if (response.status !== 200) {
          await response.body?.cancel();
          throw new Error('好友中转文件下载失败');
        }
        const bytes = await readBounded(response.body, action.size, stop);
        checkCiphertext(bytes, action);
        run.bytes = bytes;
        return new Response(null, { status: 204 });
      }
      if (action.phase !== 'commit') throw new Error('未知的好友中转阶段');
      let text = run.cached?.text;
      if (run.version !== run.base) {
        const payload = run.bytes ? await unseal(run.bytes, run, action) : action.delta;
        if (typeof payload !== 'string' || !run.bytes && !run.base) throw new Error('好友中转缺少待应用的数据');
        text = run.cached ? restoreDelta(payload, run.cached) : payload;
      }
      stop.throwIfAborted();
      if (!text || snapshot(text).version !== run.version) throw new Error('好友中转目录摘要验证失败');
      run.text = text;
      run.bytes = null;
      run.cached = null;
      slot.done = true;
      await replay(line => send(line, stop), run.id, text, stop);
      return new Response(null, { status: 204 });
    } catch (error) {
      slot.pending = null;
      slot.done = true;
      if (stop.aborted) throw stop.reason;
      // Never serialize errors from fetch or crypto, which can carry a URL or payload.
      throw new Error('好友中转下载、验证或交付失败');
    } finally { run.busy = false; }
  }
}
