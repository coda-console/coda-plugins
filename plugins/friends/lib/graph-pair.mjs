// /pair 只由本机宿主分发。来源和邀请轮次来自已验绑定，不能用请求体里的字段分桶。
const LIMITS = {
  node: { perMinute: 60, burst: 8 }, author: { perMinute: 60, burst: 8 }, machine: { perMinute: 600, burst: 64 },
  inFlight: 2, closesPerMinute: 8,
};
const MINUTE = 60_000;
const ROUND = /^[0-9a-f]{32}$/;
const nonEmpty = value => typeof value === 'string' && value.length > 0;

function limiter() {
  const buckets = new Map(), flights = new Map();
  let sweep = 0;
  return (node, author, root, closing) => {
    const now = Date.now();
    if (now >= sweep) {
      for (const [key, bucket] of buckets) if (now - bucket.at >= MINUTE) buckets.delete(key);
      sweep = now + MINUTE;
    }
    // 纯关轮另有自己的在途名额，不被普通同步占满。
    const lane = closing ? 'close:' + node : node, busy = flights.get(lane) ?? 0;
    if (busy >= LIMITS.inFlight) return null;
    // 所有桶一起扣。纯关轮另留每对、每来源各 8 次的滚动窗口，不占普通桶。
    const next = new Map();
    if (closing) {
      for (const key of ['close:' + node, root + '/' + author]) {
        const times = (buckets.get(key)?.times ?? []).filter(t => now - t < MINUTE);
        if (times.length >= LIMITS.closesPerMinute) return null;
        next.set(key, { at: now, times: [...times, now] });
      }
    } else {
      for (const [key, { perMinute, burst }] of [[node, LIMITS.node], [author, LIMITS.author], ['machine', LIMITS.machine]]) {
        const bucket = buckets.get(key);
        const tokens = bucket ? Math.min(burst, bucket.tokens + (now - bucket.at) * perMinute / MINUTE) : burst;
        if (tokens < 1) return null;
        next.set(key, { at: now, tokens: tokens - 1 });
      }
    }
    for (const [key, bucket] of next) buckets.set(key, bucket);
    flights.set(lane, busy + 1);
    return () => {
      const left = flights.get(lane) - 1;
      if (left) flights.set(lane, left);
      else flights.delete(lane);
    };
  };
}

export function createGraphPair({ ready, checkInput, perform, fail, isKey }) {
  const admit = limiter();
  // 在异步读请求体之前固定本次分发的主体和任期，排队后、SQLite 提交前再核对。
  return function bind(caller, signal, store, commit) {
    const { principal, control, clientNode, roundId } = caller ?? {};
    const peer = principal?.subject;
    const forbidden = () => fail('forbidden', '只允许本机已验证的寄宿好友同步本对事实');
    const live = () => {
      if (signal.aborted || caller?.local !== true || caller.plugin || caller.friend || caller.role || caller.device || caller.source === 'replica'
        || caller.principal?.hosted !== true || caller.principal.owner !== false || caller.principal.subject !== peer
        || caller.control !== control || caller.clientNode !== clientNode || caller.roundId !== roundId) throw forbidden();
    };
    return async (op, { expectedRoot, ...input }) => {
      const root = ready();
      live();
      if (!isKey(peer) || peer === root || expectedRoot !== root || input.peer !== peer || op === 'legacy-candidates'
        || !nonEmpty(control) || !nonEmpty(clientNode) || typeof roundId !== 'string' || !ROUND.test(roundId)) throw forbidden();
      checkInput(op, input);
      if (op === 'scan' && input.cursor !== null && !/^[A-Za-z0-9_-]{1,512}$/.test(input.cursor)) throw fail('invalid_input', '游标不合法');
      if (op === 'fetch') {
        for (const { lane, author, id } of input.heads) {
          const other = author === root ? peer : author === peer ? root : null;
          if (!other || (lane === 'claim' ? id !== other : !id.startsWith(other + '/') || !ROUND.test(id.slice(other.length + 1)))) throw forbidden();
        }
      }
      const closing = op === 'push' && input.items.every(({ lane, record }) =>
        lane === 'close' && record.author === peer && record.id === root + '/' + roundId);
      const release = admit(JSON.stringify([control, clientNode]), peer, root, closing);
      if (!release) throw fail('rate_limited', '同步过于频繁，请稍后重试');
      try {
        if (!commit.ready()) {
          commit.retry();
          throw fail('unavailable', '事实交接尚未就绪');
        }
        const { closed } = store.hostedPair(root, peer, roundId);
        if (closed && op === 'fetch' && input.heads.some(head => head.lane !== 'close' || !head.id.endsWith('/' + roundId))) throw forbidden();
        return await perform(op, input, { peer, source: 'hosted', live, roundId, closeOnly: closed ? roundId : null });
      } finally {
        release();
      }
    };
  };
}
