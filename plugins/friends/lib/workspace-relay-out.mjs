import { ADAPTER, delta, DIGEST, frameOf, FRAME_BYTES, jsonFrame, MAX_CONTROL, readBounded, RELAY_MIN, replay, seal, snapshot, UUID, watchLines } from './workspace-transfer.mjs';
import { LIMITS } from '../agent-workspace/directory-mirror.mjs';
import { takeOrigin } from '../agent-workspace/relay-origin.mjs';

const noContent = () => new Response(null, { status: 204 });

export class OutgoingWorkspaceRelay {
  constructor(coda, log) {
    this.coda = coda;
    this.log = log;
    this.connections = new Map();
  }
  async begin({ target, connection, grant, signal, body }) {
    if (signal.aborted) return body;
    const key = target + '/' + connection;
    const slot = { grant, connection, signal, pending: null, native: new Map() };
    this.connections.set(key, slot);
    return watchLines(body, signal, () => slot.native.size, line => {
      const response = jsonFrame(line);
      if (!response || response.method || !slot.native.has(response.id)) return;
      const { method, start } = slot.native.get(response.id);
      slot.native.delete(response.id);
      this.log(`好友目录中转：原生 ${method} ${response.error ? '失败' : '完成'}，耗时 ${Math.round(performance.now() - start)} ms`);
      if (method !== 'initialize') this.connections.delete(key);
    }, () => {
      if (this.connections.get(key) === slot) this.connections.delete(key);
    });
  }
  async adapter(repository) {
    try {
      const records = (await this.coda.list(ADAPTER, { scope: 'local' })).filter(record => record.local === true);
      const configured = records.filter(record => record.status?.available === true);
      if (configured.length === 1) return { ref: { kind: ADAPTER, id: configured[0].id }, configured: true };
      if (repository && records.length === 1 && records[0].status?.available === false)
        return { ref: { kind: ADAPTER, id: records[0].id }, configured: false };
      return null;
    } catch { return null; }
  }
  async upload(adapter, bytes, repository, signal) {
    const headers = { 'content-type': 'application/octet-stream' };
    if (!adapter.configured) headers['x-coda-workspace-repository'] = repository;
    const response = await this.coda.openStream(adapter.ref, 'put', { body: bytes, signal, headers });
    // The original adapter uses 503 for an unconfigured repository, before any upload.
    if (response.status === 422 || (!adapter.configured && response.status === 503)) return null;
    if (response.status !== 200) throw new Error('中转适配器无法上传');
    const object = JSON.parse(await readBounded(response.body, 16 * 1024, signal));
    if (!UUID.test(object.id) || typeof object.url !== 'string' || object.url.length > 8192) throw new Error('中转适配器返回的文件不合规');
    return object;
  }
  async cleanup(adapter, id) {
    try {
      const body = JSON.stringify({ id });
      const response = await this.coda.openStream(adapter, 'drop', { body, signal: AbortSignal.timeout(10_000), headers: { 'content-type': 'application/json' } });
      if (response.status !== 204) throw new Error();
    } catch { this.log('好友目录中转：中转附件清理失败'); }
  }
  async write({ target, connection, request, signal, peer, legacy }) {
    const key = target + '/' + connection, slot = this.connections.get(key);
    if (!slot) return legacy(request.body);
    const stop = AbortSignal.any([signal, slot.signal]);
    // ACP accepts frames up to 16 MiB. Read one frame only once so that
    // fallback forwards the same bytes even after we inspect its type.
    const body = await readBounded(request.body, 16 * 1024 * 1024 + 1, stop), frame = frameOf(body);
    if (slot.mirrored) {
      const native = jsonFrame(body);
      if (['initialize', 'session/new', 'session/load', 'session/resume'].includes(native?.method) && native.id !== undefined)
        slot.native.set(native.id, { method: native.method, start: performance.now() });
      return legacy(body);
    }
    const send = (phase, fields = {}, limited = stop) => peer(JSON.stringify({ phase, ...fields }), limited);
    if (!slot.pending) {
      if (frame?.type !== 'request' || frame.command !== null || frame.cwd !== '' || !UUID.test(frame.id)) {
        this.connections.delete(key);
        return legacy(body);
      }
      slot.pending = { id: frame.id, chunks: [], size: 0 };
      return noContent();
    }
    const pending = slot.pending;
    if (frame?.id !== pending.id) return legacy(body);
    if (frame.type === 'cancel') {
      this.connections.delete(key);
      return noContent();
    }
    if (frame.type === 'files') {
      if (typeof frame.bytes !== 'string' || frame.bytes.length > FRAME_BYTES * 4 / 3) throw new Error('无效的目录镜像帧');
      const chunk = Buffer.from(frame.bytes, 'base64');
      pending.size += chunk.length;
      if (pending.size > LIMITS.text) throw new Error('好友中转消息超过大小上限');
      pending.chunks.push(chunk);
      return noContent();
    }
    if (frame.type !== 'ready') throw new Error('首次目录镜像帧顺序不正确');
    slot.pending = null;
    const started = performance.now(), raw = Buffer.concat(pending.chunks, pending.size).toString('utf8');
    const hint = JSON.parse(raw);
    const project = hint?.relayProject;
    const text = hint && Object.hasOwn(hint, 'relayOrigin') ? JSON.stringify({ ...hint, relayOrigin: undefined }) : raw;
    const direct = async reason => {
      this.connections.delete(key);
      if (reason) this.log(`好友目录中转：${reason}，使用好友直传`);
      await replay(legacy, pending.id, text, stop);
      return noContent();
    };
    if (!DIGEST.test(project)) return direct('目录镜像没有缓存标识');
    try {
      const hello = await send('hello');
      if (hello.status !== 204) return direct('出借端未启用中转');
    } catch (error) {
      if (error?.code === 'forbidden' || error?.code === 'revoked' || stop.aborted) throw error;
      return direct('出借端未启用中转');
    }
    const next = snapshot(text), id = pending.id;
    let phase = 'cache-hit', fields = { id }, adapter, stored;
    try {
      const offer = await send('offer', { id, project, version: next.version });
      if (offer.status !== 200) throw new Error('出借端拒绝好友目录中转');
      const { base, entries } = JSON.parse(await readBounded(offer.body, MAX_CONTROL, stop));
      if (base !== next.version) {
        if (base !== null && (!DIGEST.test(base) || !Array.isArray(entries))) throw new Error('好友目录缓存协商失败');
        const payload = base ? delta(next, entries) : text;
        if (!base && Buffer.byteLength(payload) < RELAY_MIN) return direct();
        if (base && Buffer.byteLength(payload) < RELAY_MIN) {
          phase = 'delta';
          fields.delta = payload;
        } else {
          const repository = takeOrigin(hint.relayOrigin, project);
          adapter = await this.adapter(repository);
          if (!adapter) return direct('主控端没有可用中转适配器或仓库');
          phase = base ? 'relay-delta' : 'relay-full';
          const binding = { grant: slot.grant, connection, id, project, version: next.version, base };
          const sealed = await seal(payload, binding);
          stop.throwIfAborted();
          stored = await this.upload(adapter, sealed.bytes, repository, stop);
          if (!stored) return direct('GitHub 中转未上传，请检查私有仓库、账号或适配器版本');
          const fetched = await send('download', { id, url: stored.url, size: sealed.bytes.length, digest: sealed.digest });
          if (fetched.status !== 204) throw new Error('出借端没有收到中转文件');
          Object.assign(fields, { key: sealed.key, iv: sealed.iv, tag: sealed.tag });
        }
      }
      const finished = await send('commit', fields);
      if (finished.status !== 204) throw new Error('出借端没有接受镜像');
      slot.mirrored = true;
      this.log(`好友目录中转：${phase}，原包 ${pending.size} 字节，交付 ${Math.round(performance.now() - started)} ms`);
      return noContent();
    } catch (error) {
      this.connections.delete(key);
      if (stop.aborted) throw stop.reason;
      throw new Error('好友目录中转失败，未能完成首轮同步');
    } finally {
      if (stored) void this.cleanup(adapter.ref, stored.id);
    }
  }
}
