// 本机唯一写队列。跨库只传原始签名事实，是否放行寄宿由持有机内核决定。
import { randomUUID } from 'node:crypto';
import { PAGE_MAX } from './friend-facts-store.mjs';

const ACCORD = { kind: 'coda/accord@1', id: 'local' };

export function createGraphCommit(coda, store, bounded, timeout) {
  let tail = Promise.resolve(), term, supported;

  async function send(current, input, expected) {
    const { epoch, tx, phase, part = 0, seq } = input;
    const { signal } = current;
    signal.throwIfAborted();
    const options = { id: [epoch, tx, phase, part].join('/'), signal, timeout };
    const result = await bounded(() => coda.call(ACCORD, 'commit-friend-facts', input, options), options).catch(e => {
      if (e?.code === 'timeout') throw coda.error('unavailable', '好友事实交接超时', { effects: 'unknown' });
      throw e;
    });
    signal.throwIfAborted();
    supported = true;
    if (result?.tx !== tx || result.seq !== seq || result.state !== expected || Object.keys(result).length !== 3) {
      throw coda.error('unavailable', '好友事实交接确认不符', { effects: 'unknown' });
    }
  }

  async function finish(current, pending, batch, live) {
    let result;
    if (pending.phase === 'begin') {
      try { await send(current, pending, 'blocked'); } catch (e) {
        current.signal.throwIfAborted();
        if (e?.effects === 'none' && ['invalid_input', 'idempotency_conflict'].includes(e.code)) store.clearPending(pending);
        throw e;
      }
      current.signal.throwIfAborted();
      live?.();
      ({ apply: pending, result } = store.commit(pending, batch));
    }
    // 即使内核拒绝 apply 时自身没有副作用，本地 SQLite 也已经提交。
    try { await send(current, pending, 'ready'); } catch (e) {
      if (batch && e?.effects === 'none') throw coda.error('unavailable', '好友事实已保存，持有机尚未确认', { effects: 'unknown' });
      throw e;
    }
    current.signal.throwIfAborted();
    store.clearPending(pending);
    return result;
  }

  async function recover(current) {
    const { ownerRoot, signal } = current;
    const pending = store.pending();
    if (pending) {
      const expected = store.seq() + (pending.phase === 'begin' ? 1 : 0);
      if (pending.epoch !== store.epoch || pending.seq !== expected) throw new Error('好友事实交接水位不符');
      await finish(current, pending);
    }
    signal.throwIfAborted();
    // 队列在末页确认前不接纳写入。重试从第 0 页开始，保持同一快照的 tx。
    current.scanTx ??= randomUUID();
    const header = { v: 1, ownerRoot, epoch: store.epoch, seq: store.seq(), tx: current.scanTx, phase: 'recover' };
    let cursor = null, part = 0;
    do {
      const page = store.scan({ servedRoot: ownerRoot, cursor, limit: PAGE_MAX });
      if (page.reset) throw new Error('好友事实快照已变');
      const items = page.heads.length ? store.fetch({ servedRoot: ownerRoot, epoch: store.epoch, heads: page.heads }).items : [];
      cursor = page.nextCursor;
      const last = cursor === null;
      await send(current, { ...header, part: part++, items, last }, last ? 'ready' : 'blocked');
    } while (cursor !== null);
    current.scanTx = null;
    current.ready = true;
  }

  function enqueue(batch, live) {
    const current = term;
    if (!batch) current.retryQueued = true;
    const work = tail.then(async () => {
      if (!batch) current.retryQueued = false;
      current.signal.throwIfAborted();
      if (!current.ready && supported !== false) {
        current.recovering = true;
        try { await recover(current); } catch (e) {
          // 只有宿主首次明确表示没有该操作才走旧同步。超时、拒权或本次运行已确认支持时不能降级。
          current.signal.throwIfAborted();
          if (supported !== undefined || e?.effects === 'unknown' || !['not_found', 'unsupported'].includes(e?.code)) throw e;
          supported = false;
        } finally {
          current.recovering = false;
        }
      }
      current.signal.throwIfAborted();
      if (!batch) return;
      live?.();
      if (supported === false) return store.push(batch);
      const { begin, result } = store.prepare(batch);
      if (!begin) return result;
      current.ready = false;
      const written = await finish(current, begin, batch, live);
      current.signal.throwIfAborted();
      current.ready = true;
      return written;
    });
    tail = work.catch(() => {});
    return work;
  }

  return {
    bind(ownerRoot, signal) {
      const pending = store.pending();
      if (pending && (term || pending.ownerRoot !== ownerRoot)) store.clearPending(pending);
      term = ownerRoot && { ownerRoot, signal, ready: false };
      if (term) enqueue();
    },
    retry() { if (term && !term.ready && supported !== false && !term.retryQueued && !term.recovering) enqueue(); },
    settled: () => tail,
    ready: () => term?.ready === true && !term.signal.aborted,
    push: (batch, live) => enqueue(batch, live),
  };
}
