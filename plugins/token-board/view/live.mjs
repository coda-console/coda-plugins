// 页面这头的实时榜单：只在要看的时候开着模块的流 `live`，收下一份份来源；断了慢慢重连，手里的留着，什么时候换回目录里的见 lib/merge.mjs 的 withLive。
// 刚开流时先等第一批（`waiting`），页面这时不画，免得数字分几次往上跳：模块说各处都给过了（`ready`）、流断了或打不开、或等满 FIRST_MS，就一次画出来。
import { applyFrame, sourceKey } from '../lib/live-source.mjs';

const RETRY_FIRST_MS = 5_000, RETRY_MAX_MS = 60_000;
const FIRST_MS = 500;   // 第一批最多等这么久，没赶上的到了再补

/** `changed()`：来源变了，或第一批等完了。返回 `{ sources, waiting, want }`：`waiting` 是正在等第一批；`sources` 是 sourceKey → `{ source, seen, at }`，`seen` 是最后收到它的数据的时刻，`at` 是断开的时刻，还接着是 null；断开以后 withLive 会把追上了的目录记录收进 `source.body` 和 `seen`；`want(url)` 说现在要看哪条流，不看是 null。 */
export function liveSources(changed) {
  const sources = new Map();
  let url = null, ctrl = null, deadline = null;   // deadline：等第一批的计时，没在等是 null
  const settle = () => { clearTimeout(deadline); deadline = null; changed(); };
  const leave = held => { if (held.at === null) held.at = Date.now(); };
  function take(frame) {
    if (frame.type === 'ready') return settle();
    const key = sourceKey(frame), held = sources.get(key);
    if (frame.type === 'source') sources.set(key, { source: applyFrame(held?.source, frame), seen: Date.now(), at: null });
    else if (frame.type === 'gone' && held) leave(held);
    changed();
  }
  async function read(signal) {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const reader = response.body.getReader(), decoder = new TextDecoder();
    for (let text = '';;) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) return;
      const lines = (text + decoder.decode(value, { stream: true })).split('\n');
      text = lines.pop();
      for (const line of lines) if (line) { take(JSON.parse(line)); delay = RETRY_FIRST_MS; }   // 空行是心跳
    }
  }
  let delay = RETRY_FIRST_MS;
  async function follow({ signal }) {
    delay = RETRY_FIRST_MS;
    while (!signal.aborted) {
      await read(signal).catch(() => {});   // 模块还没升级、没在跑，或流断了
      if (signal.aborted) return;
      for (const held of sources.values()) leave(held);
      settle();
      await new Promise(resolve => {
        const timer = setTimeout(resolve, delay);
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      delay = Math.min(delay * 2, RETRY_MAX_MS);
    }
  }
  return {
    sources,
    get waiting() { return deadline !== null; },
    want(next) {
      if (next === url) return;
      ctrl?.abort();
      clearTimeout(deadline);
      for (const held of sources.values()) leave(held);
      url = next;
      ctrl = url && new AbortController();
      deadline = ctrl && setTimeout(settle, FIRST_MS);
      if (ctrl) follow(ctrl);
    },
  };
}
