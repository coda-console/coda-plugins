// 单聊的「正在输入」，本机这一头：从输入框的草稿流里只取「在输入」这一件事，在输入时向好友的电脑各开一条流（group-tunnel.mjs 的端点 `typing`），停了就关。
// - 收到带 `steps`、文字不空、并且比上一帧变了的一帧，算在输入，管 5 秒，期间再变就续上；文字清空、消息发出、草稿流断了，立即算停；
// - App 每帧单独开一条流、写完就关（草稿快照）时，流正常结束不是停下：只带了一帧就正常结束的流不算断，停没停由那 5 秒说了算；
// - 草稿内容不存、不发、不记日志：比有没有变只留最近一帧的版本与摘要，只在内存里；
// - 一台电脑同一时间至多一次拨号，不因为停下而取消，拨到有结果为止（宿主管时限，整个开通至多 15 秒）；拨通时正在输入（哪怕停过又开始）就用在这次输入上，
//   已经不在输入、或此刻不该告诉他了，一个字节不写就关；关了开关、插件停下才立即取消；
// - 拨不通、被对方关掉：这次算了，那台 60 秒内不再拨；对方没有这个端点（旧版）是 10 分钟。自己取消、自己关的不算。收下过的电脑记着，下次只拨它们。
import { createHash } from 'node:crypto';

const PAUSE = 5000, HEARTBEAT = 3000, REST = 60_000, OLD_REST = 600_000;
export const HELLO = '{"v":1}\n', BEAT = '\n';
const markOf = text => createHash('sha256').update(text).digest('hex');

/** `peerOf(conv)`：此刻可以告诉他的那位好友 `{ author, machines }`，不该告诉就没有；`open({ peer, machine, signal })`：拨他的一台电脑，给 Duplex；`signal` 中止就放弃拨号，拨通了的随之销毁。 */
export function createTyping({ peerOf, open, now, setTimer, clearTimer }) {
  // seen：单聊 → 最近一帧 { version, mark }；bursts：单聊 → 正在进行的一次输入；accepted：收下过的机器；resting：机器 → 这之前不拨；
  // dialing：正在拨、还没有结果的机器 → 它的控制器。burst.lines：已拨通的流 → 它的控制器，自己关都经它，与被对方关掉分得开。
  const seen = new Map(), bursts = new Map(), accepted = new Set(), resting = new Map(), dialing = new Map();

  function rest(machine, ms) {
    accepted.delete(machine);
    resting.set(machine, now() + ms);
  }
  async function dial(conv, peer, machine) {
    const ctrl = new AbortController(), { signal } = ctrl;
    let stream;
    dialing.set(machine, ctrl);
    try { stream = await open({ peer, machine, signal }); } catch (e) {
      if (!signal.aborted) rest(machine, e?.code === 'endpoint_unavailable' ? OLD_REST : REST);
      return;
    } finally { if (dialing.get(machine) === ctrl) dialing.delete(machine); }
    stream.on('error', () => {});
    accepted.add(machine);
    const burst = bursts.get(conv);
    if (signal.aborted || !burst || !peerOf(conv)?.machines.has(machine)) return ctrl.abort();
    burst.lines.set(stream, ctrl);
    stream.once('close', () => { burst.lines.delete(stream); if (!signal.aborted) rest(machine, REST); });
    stream.resume();
    stream.write(HELLO);
  }
  function start(conv, { author, machines }) {
    const burst = { source: null, idle: null, beat: null, lines: new Map() };
    const beat = () => { burst.beat = setTimer(() => { for (const stream of burst.lines.keys()) stream.write(BEAT); beat(); }, HEARTBEAT); };
    bursts.set(conv, burst);
    beat();
    const known = [...machines].filter(machine => accepted.has(machine));
    for (const machine of known.length ? known : machines) if (!dialing.has(machine) && !(resting.get(machine) > now())) dial(conv, author, machine);
    return burst;
  }
  function stop(conv) {
    const burst = bursts.get(conv);
    if (!burst) return;
    bursts.delete(conv);
    clearTimer(burst.idle);
    clearTimer(burst.beat);
    for (const ctrl of burst.lines.values()) ctrl.abort();
  }

  return {
    /** 草稿流 `source`（`{ frames }`，已读到的帧数）里的一帧；版本不比见过的大的丢掉。 */
    frame(conv, source, { text, version, steps }) {
      const last = seen.get(conv), mark = markOf(text);
      if (version <= last?.version) return;
      seen.set(conv, { version, mark });
      const peer = text ? peerOf(conv) : null;
      if (!peer) return stop(conv);
      if (!steps?.length || mark === last?.mark) return;
      const burst = bursts.get(conv) ?? start(conv, peer);
      burst.source = source;
      clearTimer(burst.idle);
      burst.idle = setTimer(() => stop(conv), PAUSE);
    },
    /** 草稿流结束了，`broken` 是没有正常结束；这次输入不是它带来的不算。 */
    ended(conv, source, broken) {
      if (bursts.get(conv)?.source === source && (broken || source.frames > 1)) stop(conv);
    },
    /** 消息发出去了：框空了，之后再打同样的字也算变了。 */
    posted(conv) {
      if (seen.has(conv)) seen.get(conv).mark = markOf('');
      stop(conv);
    },
    /** 不再告诉任何人：正在传的关掉，正在拨的取消。 */
    stopAll() {
      for (const conv of [...bursts.keys()]) stop(conv);
      for (const ctrl of dialing.values()) ctrl.abort();
      dialing.clear();
    },
  };
}
