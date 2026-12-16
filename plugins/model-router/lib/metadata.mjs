// 物理叶子的窗口元数据：后台按需拉叶子 `/models` 里的 context_length / max_output_tokens，缓存后按组聚合，供 `/models` 透出与 revision 使用。
import { fetchModels as defaultFetchModels } from './models.mjs';
import { eligibleTiers } from './policy.mjs';

export const METADATA = { ttlMs: 5 * 60_000, retryMs: 15_000, concurrency: 4 };
const message = error => String(error?.message ?? error).slice(0, 200);
// Source 叶子没有地址：以来源与 ID、配置序号（stamp）为身份。
export const identityOf = leaf => `${leaf.kind}\0${leaf.origin === 'source' ? `${leaf.origin}:${leaf.id}` : leaf.url}\0${leaf.stamp ?? ''}`;

// 组在某接口下的上限，两个字段各自独立：候选成员（忽略冷却，含暂时离线但同身份已有缓存的叶子）里只要有在线成员还没有该字段的值
// （在途、失败或上游没给），就省略该字段，免得小窗口成员未知时被别的成员提前公布出偏大的值；否则取已知值的最小，都未知也省略。
export function groupLimits(policy, leaves, name, api, cache) {
  const byId = new Map(leaves.map(leaf => [leaf.id, leaf]));
  const seen = new Set(), candidates = [];
  for (const { members } of eligibleTiers(policy, name, api, byId)) {
    for (const { member, leaf } of members) {
      const same = `${member.leafId}\0${member.model}`;
      if (seen.has(same)) continue;
      seen.add(same);
      const entry = cache.get(leaf.id);
      candidates.push({ online: leaf.offline !== true, found: entry?.key === identityOf(leaf) ? entry.models?.get(member.model) : null });
    }
  }
  const limits = {};
  for (const field of ['context_length', 'max_output_tokens']) {
    if (candidates.some(({ online, found }) => online && found?.[field] === undefined)) continue;
    const known = candidates.flatMap(({ found }) => found?.[field] === undefined ? [] : [found[field]]);
    if (known.length) limits[field] = Math.min(...known);
  }
  return limits;
}

// 一个候选成员的输入模态：来源叶子以来源配置（capabilities）为准，物理叶子取它 /models 里该型号自带的合法值；读不到是 undefined（未知）。
const memberModalities = (leaf, model, cache) => {
  if (leaf.origin === 'source') return leaf.inputModalities;
  const entry = cache.get(leaf.id);
  return entry?.key === identityOf(leaf) ? entry.models?.get(model)?.input_modalities : undefined;
};

// 组在某接口下的输入模态，按策略里全部可能接单的候选（含允许的回退层，忽略冷却与离线）聚合：任一明确是纯文本 → ['text']；全部明确含图 → ['text','image']；其余（含有未知成员、没有候选）→ undefined，即不声明。
export function groupModalities(policy, leaves, name, api, cache) {
  const byId = new Map(leaves.map(leaf => [leaf.id, leaf]));
  let candidates = 0, unknown = false;
  for (const { members } of eligibleTiers(policy, name, api, byId)) {
    for (const { member, leaf } of members) {
      const found = memberModalities(leaf, member.model, cache);
      if (found?.length === 1) return ['text'];
      candidates++;
      if (!found) unknown = true;
    }
  }
  return candidates && !unknown ? ['text', 'image'] : undefined;
}

export class LeafMetadata {
  // `getPolicy()`、`getLeaves()` 同路由器；`onChange()`：缓存的型号信息变了之后。`listing` 只为测试注入 fetch、timers、limits。
  constructor({ getPolicy, getLeaves, onChange, now = Date.now, log = () => {}, timers = { set: setTimeout, clear: clearTimeout }, listing, ttlMs = METADATA.ttlMs, retryMs = METADATA.retryMs, fetchModels = defaultFetchModels }) {
    Object.assign(this, { getPolicy, getLeaves, onChange, now, log, timers, listing, ttlMs, retryMs, fetchModels });
    this.cache = new Map();      // leaf.id → { key, models, fetchedAt, failures, nextRetryAt, offline }
    this.inflight = new Map();   // leaf.id → AbortController
    this.timer = null; this.started = false; this.stopped = false;
  }

  limits(name, api) { return groupLimits(this.getPolicy(), this.getLeaves(), name, api, this.cache); }
  modalities(name, api) { return groupModalities(this.getPolicy(), this.getLeaves(), name, api, this.cache); }

  // 当前策略实际引用的在线叶子。
  referenced() {
    const policy = this.getPolicy(), byId = new Map(this.getLeaves().map(leaf => [leaf.id, leaf])), found = new Map();
    for (const [name, group] of Object.entries(policy?.groups ?? {})) {
      for (const api of Object.keys(group.apis)) {
        for (const { members } of eligibleTiers(policy, name, api, byId)) {
          for (const { leaf } of members) if (leaf.offline !== true) found.set(leaf.id, leaf);
        }
      }
    }
    return [...found.values()];
  }

  // 开始后台刷新：本机服务登记完成之后才调；之前的叶子表与策略变化只更新输入状态，不发请求。
  begin() { this.started = true; this.kick(); }

  // 叶子表刷新后：叶子移除、身份变了或离线时作废它在途的请求（旧请求之后不论怎么结束都不写回）；
  // 移除与身份变了清掉缓存，离线则保留；恢复在线则清零退避并视为待刷新，然后触发后台刷新。
  sync() {
    const byId = new Map(this.getLeaves().map(leaf => [leaf.id, leaf]));
    for (const [id, entry] of this.cache) {
      const leaf = byId.get(id), offline = leaf?.offline === true;
      if (!leaf || offline || identityOf(leaf) !== entry.key) this.invalidate(id);
      if (!leaf || identityOf(leaf) !== entry.key) { this.cache.delete(id); continue; }
      if (entry.offline && !offline) Object.assign(entry, { failures: 0, nextRetryAt: 0, fetchedAt: null });
      entry.offline = offline;
    }
    this.kick();
  }

  invalidate(id) {
    this.inflight.get(id)?.abort();
    this.inflight.delete(id);
  }

  // 后台非阻塞：拉到期的引用叶子（并发有上限），再为最近一个未到期的安排唤醒；没有要等的就不挂定时器。
  kick() {
    if (this.stopped || !this.started) return;
    this.timers.clear(this.timer); this.timer = null;
    const now = this.now();
    let wake = Infinity;
    for (const leaf of this.referenced()) {
      let entry = this.cache.get(leaf.id);
      if (!entry) this.cache.set(leaf.id, entry = { key: identityOf(leaf), models: null, fetchedAt: null, failures: 0, nextRetryAt: 0, offline: false });
      if (this.inflight.has(leaf.id)) continue;
      const due = Math.max(entry.fetchedAt === null ? 0 : entry.fetchedAt + this.ttlMs, entry.nextRetryAt);
      if (due > now) wake = Math.min(wake, due);
      else if (this.inflight.size < METADATA.concurrency) this.pull(leaf, entry).catch(error => this.log(`叶子型号信息处理出错：${message(error)}`));
    }
    if (wake < Infinity) this.timer = this.timers.set(() => { this.timer = null; this.kick(); }, wake - now);
  }

  async pull(leaf, entry) {
    const controller = new AbortController();
    this.inflight.set(leaf.id, controller);
    let listed = null, failure = null;
    try { listed = await this.fetchModels(leaf, { ...this.listing, signal: controller.signal }); } catch (error) { failure = error; }
    if (this.inflight.get(leaf.id) !== controller) return;   // 已作废（叶子离线、移除、身份变了或已停用）：什么都不写
    this.inflight.delete(leaf.id);
    if (listed) {
      // 列表没翻完（Anthropic 分页被截）时以旧缓存为底本合并，不因没翻到就丢掉已知型号。
      const models = listed.complete || !entry.models ? listed.models : new Map([...entry.models, ...listed.models]);
      Object.assign(entry, { models, fetchedAt: this.now(), failures: 0, nextRetryAt: 0 });
      this.onChange();
    } else {
      entry.nextRetryAt = this.now() + Math.min(this.retryMs * 2 ** entry.failures++, this.ttlMs);
      this.log(`拉不到叶子 ${leaf.id} 的型号信息：${message(failure)}`);
    }
    this.kick();
  }

  stop() {
    this.stopped = true;
    this.timers.clear(this.timer); this.timer = null;
    for (const controller of this.inflight.values()) controller.abort();
    this.inflight.clear();
  }
}
