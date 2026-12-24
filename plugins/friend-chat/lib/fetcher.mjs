// 自动取回附件：单聊、群聊共用的一套取件调度，只管什么时候取哪一个，去哪取、怎么取由调用方给。
// - 不落盘、不存待取队列：`wanted()` 从已存的消息与附件存储现推出还缺的，`refresh()` 重算一遍；重启后头一遍就接着取，没取完的下载由附件存储续；
// - 预览图、原件两路，各至多 LANE 个、同一个人在一路里至多 1 个，原件等自己的预览图有了结论再取：别人的大文件或不在线占不满位置，
//   大文件在取时预览图照样来。几个人都在等时，最久没轮到的先取；
// - 没取成按来源（哪段对话里谁的哪台机器）退避，5 秒起翻倍、封顶 60 秒，同一来源的别的附件一起等；`wake()`（Accord 变了，好友可能刚回来）
//   让离上次已满 5 秒的立即再试；
// - 对方明确没有（not_found），或给的大小、摘要与描述不符（integrity_error）：只搁下这一个，6 小时后再试。
const LANE = 4, RETRY_FIRST = 5000, RETRY_MAX = 60_000, REFUSED_RETRY = 6 * 60 * 60 * 1000;
const REFUSED = new Set(['not_found', 'integrity_error']);

/**
 * `wanted()` 给此刻该取的 `[{ key, sha256, author, source, preview, after?, fetch }]`，先取的在前：`key` 认一次取件，`source` 是来源，
 * `after` 是要等它先有结论的那个的 key，`fetch({ signal, onStart })` 取一次，对方开始给正文时调 `onStart()`。
 */
export function createFetcher({ wanted, now, setTimer, clearTimer }) {
  // active：在取的，按摘要；waits：来源 → { at, tried, attempts }；refused：搁下的 key → 何时再试；turns：各人上次轮到的次序。
  const active = new Map(), waits = new Map(), refused = new Map(), turns = new Map();
  let list = [], timer = null, recompute = null, loop = null, again = false, stopped = false, turn = 0;

  function settle({ one, ctrl }, error) {
    if (!error || REFUSED.has(error.code)) {
      waits.delete(one.source);
      if (error) refused.set(one.key, now() + REFUSED_RETRY);
      else list = list.filter(other => other.key !== one.key);
    } else if (!ctrl.signal.aborted && !(waits.get(one.source)?.at > now())) {
      const attempts = (waits.get(one.source)?.attempts ?? 0) + 1;
      waits.set(one.source, { attempts, tried: now(), at: now() + Math.min(RETRY_FIRST * 2 ** (attempts - 1), RETRY_MAX) });
    }
  }
  function start(one) {
    const job = { one, ctrl: new AbortController(), moving: false };
    active.set(one.sha256, job);
    turns.set(one.author, ++turn);
    job.done = one.fetch({ signal: job.ctrl.signal, onStart() { job.moving = true; } })
      .then(() => settle(job), error => settle(job, error))
      .finally(() => { active.delete(one.sha256); fill(); });
  }
  // 有空位就开始取；都在退避的，到最近一个的时刻再来。
  function fill() {
    if (timer !== null) clearTimer(timer);
    timer = null;
    if (stopped) return;
    const at = now(), due = one => Math.max(waits.get(one.source)?.at ?? 0, refused.get(one.key) ?? 0);
    const open = new Set(list.filter(one => !(refused.get(one.key) > at)).map(one => one.key));
    for (const one of list.toSorted((a, b) => (turns.get(a.author) ?? 0) - (turns.get(b.author) ?? 0))) {
      const lane = [...active.values()].filter(job => job.one.preview === one.preview);
      if (due(one) > at || active.has(one.sha256) || open.has(one.after) || lane.length >= LANE || lane.some(job => job.one.author === one.author)) continue;
      start(one);
    }
    const next = Math.min(...list.map(due).filter(time => time > at));
    if (next !== Infinity) timer = setTimer(() => { timer = null; fill(); }, next - at);
  }

  return {
    /** 重算该取的并接着取；不再该取的（关了显示、不再是好友、退群）立即停下。算不出来就隔 60 秒再算。 */
    refresh() {
      again = true;
      if (recompute !== null) clearTimer(recompute);
      recompute = null;
      loop ??= (async () => {
        while (again && !stopped) {
          again = false;
          try {
            list = await wanted();
            const keys = new Set(list.map(one => one.key));
            for (const { one, ctrl } of active.values()) if (!keys.has(one.key)) ctrl.abort();
            fill();
          } catch (e) {
            console.error('[friend-chat] 待取附件没算出来，稍后再算：', e?.message ?? e);
            if (!stopped) recompute = setTimer(() => { recompute = null; this.refresh(); }, RETRY_MAX);
          }
        }
        loop = null;
      })();
      return loop;
    },
    /** 好友可能刚回来：在退避的来源，离上次试满 5 秒的随下一次 refresh 立即再试。 */
    wake() { for (const one of waits.values()) one.at = Math.min(one.at, one.tried + RETRY_FIRST); },
    /** 还没取到的一个此刻怎样：`gone` 取不到（对方没有，或给的不对），`soon` 正在取或马上会取，`away` 对方此刻连不上。 */
    state({ key, source }) {
      if (refused.get(key) > now()) return 'gone';
      return waits.has(source) && ![...active.values()].some(job => job.moving && job.one.source === source) ? 'away' : 'soon';
    },
    /** 停止：掐断在取的（已收的留着续），等它们收尾。 */
    async stop() {
      stopped = true;
      for (const one of [timer, recompute]) if (one !== null) clearTimer(one);
      timer = recompute = null;
      const jobs = [...active.values()];
      for (const job of jobs) job.ctrl.abort();
      await Promise.all([loop, ...jobs.map(job => job.done)]);
    },
  };
}
