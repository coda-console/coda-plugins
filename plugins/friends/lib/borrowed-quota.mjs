// 借用侧的好友额度：好友借给本机、目录里带 shareQuota 的 Agent（出借方对普通授权默认都带），经认证的好友流读它脱敏后的剩余额度，缓存在内存里，
// 发布成本机的 `coda/resource@1`（资源看板）并供好友页读（borrowed.list / borrowed.refresh）。
// - 只对 shareQuota 的借入目标发请求；同一目标进行中的请求共用一个 Promise；自动（目录出现、轮后）的有最短冷却，手动（force）没有；每次请求有时限。
//   自动刷新撞上冷却时不丢弃：按目标预约一次冷却到期后的补刷（同一目标只留一个，force、目标没了、close 都会清掉）。
// - 缓存与 coda/agent-runtime-gateway@1 无关：额度更新不动目录的 catalogRevision。
// - 目标从目录消失、关了分享、出借方答 forbidden / not_found：马上清掉读数并重投影。离线、超时：留着上次的读数与时刻，只标失败。
// - 过了重置点的窗口一律是「未知」，不给 fraction；缓存里最早的未来重置点到了就重投影。
// - 红包授权（目录带 grantKind: packet）不读出借方套餐：读 packet-budget，只展示这份红包剩余的美元（含待核算提示）与到期时间。
//   读到可恢复的状态（待核算暂停、还能用但有待核算、上游不可用）或没读到（离线、超时）时，过 RECOVER_MS 再自动读一次，直到恢复或不可恢复：
//   中转机据此读数拦下游，上游解除暂停后不必等新的执行或重启就能放行。
import { BRIDGE } from './agent-lending.mjs';

const ACCORD = { kind: 'coda/accord@1', id: 'local' }, USAGE = { kind: 'coda/usage@1', id: 'local' };
export const RESOURCE = 'coda/resource@1';
export const COOLDOWN_MS = 15_000, TIMEOUT_MS = 8_000, RECOVER_MS = 60_000;
const MAX_PAGES = 4000, MAX_TIMER_MS = 2 ** 31 - 1, MAX_RESOURCES = 50, MAX_VALUES = 8;
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'unknown']);
// coda/resource@1 的 time 取值格式。
const TIME = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)?)?$/;
const REASONS = {
  empty: '出借方暂无额度数据', expired: '出借方的额度读数已过期', ambiguous: '出借方有多个账号，无法确定额度',
  error: '出借方读取额度出错', unsupported: '这个 Agent 不提供额度',
};

const text = (value, max = 80) => [...String(value ?? '').replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()].slice(0, max).join('');
const timeOf = value => (typeof value === 'string' && TIME.test(value) && Number.isFinite(Date.parse(value)) ? value : undefined);
const expired = (window, now) => window.resetsAt !== undefined && Date.parse(window.resetsAt) <= now;

// 出借方（好友）答来的额度只认这几个字段、这几种形状。
function sanitize(body) {
  const status = body?.status === 'ok' ? 'ok' : 'unavailable';
  const windows = status === 'ok' && Array.isArray(body.windows) ? body.windows.flatMap(one => {
    const label = text(one?.label);
    if (!label) return [];
    const fraction = typeof one.remainingFraction === 'number' && one.remainingFraction >= 0 && one.remainingFraction <= 1 ? one.remainingFraction : null;
    return [{ label, remainingFraction: fraction, ...(timeOf(one.resetsAt) ? { resetsAt: one.resetsAt } : {}) }];
  }).slice(0, MAX_VALUES) : [];
  const observed = body?.observedAt;
  return { status, ...(status === 'unavailable' && Object.hasOwn(REASONS, body?.reason) ? { reason: body.reason } : {}), windows,
    ...(typeof observed === 'number' && Number.isFinite(observed) || timeOf(observed) ? { observedAt: observed } : {}) };
}

const PACKET_STATUS = { revoked: '已被收回', expired: '已过期', exhausted: '已用完', paused_audit: '有待核算的轮次，暂停使用', upstream_unavailable: '上游不可用' };
const isPacket = target => target?.grantKind === 'packet';
// 红包读数里过一阵可能自己好的状态：再读一次才知道。还能用但有一笔待核算的（出借方结清或核销后清掉）也算。
const RECOVERABLE = new Set(['paused_audit', 'upstream_unavailable']);
const recoverable = entry => entry.status === 'failed' || Boolean(entry.error) || RECOVERABLE.has(entry.packetStatus)
  || entry.packetStatus === 'active' && entry.pendingAudit === true;
const money = microUsd => `$${(microUsd / 1_000_000).toFixed(2)}`;
const count = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
// 出借方答来的红包余额只认这几个字段。
function sanitizePacket(body) {
  if (body?.kind !== 'packet_budget') return { status: 'unavailable', reason: 'error', windows: [] };
  return { status: 'ok', kind: 'packet', windows: [], budgetMicroUsd: count(body.budgetMicroUsd), spentMicroUsd: count(body.spentMicroUsd),
    remainingMicroUsd: count(body.remainingMicroUsd), expiresAt: count(body.expiresAt), packetStatus: Object.hasOwn(PACKET_STATUS, body.status) ? body.status : 'active',
    unpricedTokens: count(body.unpricedTokens), pendingAudit: body.pendingAudit === true };
}
const daysLeft = (expiresAt, now) => (expiresAt <= now ? '已过期' : `剩 ${Math.ceil((expiresAt - now) / 86_400_000)} 天`);
function packetValues(entry, now) {
  if (entry?.kind !== 'packet') return valuesOf(entry, now);
  return [{ label: '剩余', value: `${money(entry.remainingMicroUsd)}${entry.pendingAudit ? '（有待核算）' : ''}` },
    { label: '到期', value: daysLeft(entry.expiresAt, now), time: new Date(entry.expiresAt).toISOString() },
    ...(entry.packetStatus !== 'active' ? [{ label: '状态', value: PACKET_STATUS[entry.packetStatus] }] : []),
    ...(entry.error ? [{ label: '状态', value: '暂时读不到，显示上次读数' }] : [])];
}

// 展示用的窗口：过了重置点的是未知，没有读数的也是未知，都不带 remainingFraction 的数值。
const windowsAt = (entry, now) => (entry?.windows ?? []).map(window => ({ ...window,
  remainingFraction: window.remainingFraction === null || expired(window, now) ? null : window.remainingFraction }));

function valuesOf(entry, now) {
  if (!entry) return [{ label: '额度', value: '尚未读取' }];
  if (entry.status === 'denied') return [{ label: '额度', value: '出借方没有开放额度' }];
  if (entry.status === 'failed') return [{ label: '额度', value: '暂时读不到：好友离线或超时' }];
  if (entry.status === 'unavailable') return [{ label: '额度', value: REASONS[entry.reason] ?? '出借方暂时没有额度数据' }];
  const shown = windowsAt(entry, now).map(window => (window.remainingFraction === null ? { label: window.label, value: '未知' }
    : { label: window.label, value: `剩余 ${Math.round(window.remainingFraction * 100)}%`, fraction: window.remainingFraction,
      ...(window.resetsAt ? { time: window.resetsAt } : {}) }));
  if (!shown.length) return [{ label: '额度', value: '暂无可用的额度窗口' }];
  return entry.error ? [...shown.slice(0, MAX_VALUES - 1), { label: '状态', value: '暂时读不到，显示上次读数' }] : shown;
}

/**
 * 资源看板上的「好友借用」：`targets` 是网关此刻的借入目标，`cache` 是目标 ID → 缓存项的 Map。纯函数。
 * 只收开了 shareQuota 且有可展示窗口的目标（未读取、被拒、不提供额度、窗口为空的不占行；离线但留着上次窗口的照常显示）。
 * 一条记录至多 50 个资源，多出来的按组拆成同名「好友借用」的记录（borrowed、borrowed-2……），不丢。不写 identity、signIn、按钮。
 */
export function projectResourceRecords(targets, cache, now) {
  const shown = (targets ?? []).filter(target => (isPacket(target) ? cache.get(target.targetId)?.kind === 'packet'
    : target.shareQuota === true && cache.get(target.targetId)?.windows?.length));
  const records = [];
  for (let from = 0; from < shown.length; from += MAX_RESOURCES) {
    const resources = shown.slice(from, from + MAX_RESOURCES).map(target => ({
      name: text([target.friendName, target.label].filter(Boolean).join(' · ')) || '好友借用的 Agent',
      values: (isPacket(target) ? packetValues : valuesOf)(cache.get(target.targetId), now).slice(0, MAX_VALUES), buttons: [],
    }));
    const key = from ? `borrowed-${from / MAX_RESOURCES + 1}` : 'borrowed';
    records.push({ key, spec: { type: key, title: '好友借用', resources } });
  }
  return records;
}

/**
 * `targets()`：网关此刻的借入目标；`timers`、`now`、`timeoutMs`、`cooldownMs`、`recoverMs` 供测试注入。
 */
export function createBorrowedQuota(coda, { targets, timers = globalThis, now = Date.now, timeoutMs = TIMEOUT_MS, cooldownMs = COOLDOWN_MS, recoverMs = RECOVER_MS,
  log = message => console.error(message) }) {
  const cache = new Map(), inflight = new Map(), attempted = new Map(), later = new Map(), seen = new Set(), startedAt = now();
  let stopped = false, expiry = null, written = null, chain = Promise.resolve(), scanning = null, baselined = false;
  const shared = () => (targets() ?? []).filter(target => target.shareQuota === true || isPacket(target));
  const find = id => shared().find(target => target.targetId === id);

  function project() {
    chain = chain.then(async () => {
      if (stopped) return;
      const records = projectResourceRecords(targets(), cache, now()), body = JSON.stringify(records);
      if (body === written) return;
      await coda.replace(RESOURCE, records);
      written = body;
    }).catch(e => log(`好友借用额度没写进资源看板：${e?.message ?? e}`));
    return chain;
  }

  // 缓存里最早的未来重置点到了就重投影（一次一个）。
  function schedule() {
    timers.clearTimeout(expiry);
    expiry = null;
    if (stopped) return;
    const at = now();
    const next = Math.min(...[...cache.values()].flatMap(entry => (entry.windows ?? [])
      .filter(window => window.remainingFraction !== null && window.resetsAt !== undefined).map(window => Date.parse(window.resetsAt))).filter(time => time > at));
    if (!Number.isFinite(next)) return;
    expiry = timers.setTimeout(() => { expiry = null; project(); schedule(); }, Math.min(next - at, MAX_TIMER_MS));
    expiry?.unref?.();
  }

  const changed = () => { schedule(); return project(); };

  async function query(target, signal) {
    const stream = isPacket(target) ? 'packet-budget' : 'quota-summary';
    const suffix = `/${[target.channel, target.scope, BRIDGE, target.bridge].map(encodeURIComponent).join('/')}/streams/${stream}`;
    const response = await coda.openStream(ACCORD, 'friend', { suffix, search: `?${new URLSearchParams({ grant: target.grant })}`, signal });
    if (!response.ok) throw Object.assign(new Error(`好友答 ${response.status}`), { code: response.status === 403 ? 'forbidden' : response.status === 404 ? 'not_found' : 'failed' });
    return (isPacket(target) ? sanitizePacket : sanitize)(await response.json());
  }

  // 一笔进行中的请求：到时限、或被取消（abort）都让它立刻结束，不管好友那头有没有理会 signal。
  async function limited(request, work) {
    const { controller } = request;
    const cut = new Promise((_, reject) => {
      request.timer = timers.setTimeout(() => { reject(Object.assign(new Error('好友没有及时答复'), { code: 'timeout' })); controller.abort(); }, timeoutMs);
      controller.signal.addEventListener('abort', () => reject(Object.assign(new Error('请求已取消'), { code: 'aborted' })), { once: true });
    });
    cut.catch(() => {});
    const running = work(controller.signal);
    running.catch(() => {});
    try { return await Promise.race([running, cut]); } finally { timers.clearTimeout(request.timer); }
  }

  function clearLater(id) {
    timers.clearTimeout(later.get(id));
    later.delete(id);
  }

  // 红包读数可恢复：过 recoverMs 再读一次（与冷却补刷共用一个预约，已有的先到先读，读完仍可恢复的再约）。
  function recoverLater(id) {
    if (stopped || later.has(id)) return;
    const timer = timers.setTimeout(() => { later.delete(id); refreshTarget(id, false); }, recoverMs);
    timer?.unref?.();
    later.set(id, timer);
  }

  // 取消进行中的请求并从表里拿掉：它的结果不会再写缓存。
  function cancel(id) {
    const request = inflight.get(id);
    if (!request) return;
    inflight.delete(id);
    timers.clearTimeout(request.timer);
    request.controller.abort();
  }

  async function read(target, request) {
    let entry;
    try {
      entry = { ...await limited(request, signal => query(target, signal)), fetchedAt: now() };
    } catch (error) {
      const before = cache.get(target.targetId);
      if (error?.code === 'forbidden' || error?.code === 'not_found') entry = { status: 'denied', reason: error.code, windows: [], fetchedAt: now() };
      else {
        const failure = { code: error?.code === 'timeout' ? 'timeout' : 'offline', at: now() };
        entry = before?.status === 'ok' || before?.status === 'unavailable' ? { ...before, error: failure } : { status: 'failed', windows: [], error: failure, fetchedAt: now() };
      }
    }
    // 读的这段时间里被取消了（目标没了、关了分享、关闭）：读数作废。
    if (stopped || inflight.get(target.targetId) !== request) return null;
    if (entry.status === 'denied') clearLater(target.targetId);
    cache.set(target.targetId, entry);
    if (isPacket(target) && recoverable(entry)) recoverLater(target.targetId);
    await changed();
    return entry;
  }

  // 读一个目标；没开 shareQuota 的目标不发请求，关闭之后（如 scan 查到一半）也不再发。
  function refreshTarget(id, force) {
    const target = stopped ? undefined : find(id);
    if (!target) return Promise.resolve(null);
    if (force) clearLater(id);
    if (inflight.has(id)) return inflight.get(id).promise;
    if (!force && now() - (attempted.get(id) ?? -Infinity) < cooldownMs) {
      if (!later.has(id)) {
        const timer = timers.setTimeout(() => { later.delete(id); refreshTarget(id, false); }, attempted.get(id) + cooldownMs - now());
        timer?.unref?.();
        later.set(id, timer);
      }
      return Promise.resolve(cache.get(id) ?? null);
    }
    attempted.set(id, now());
    const request = { controller: new AbortController(), timer: null };
    inflight.set(id, request);
    request.promise = read(target, request).finally(() => { if (inflight.get(id) === request) inflight.delete(id); });
    return request.promise;
  }

  async function refresh({ targetId, force = false } = {}) {
    await Promise.all((targetId === undefined ? shared().map(target => target.targetId) : [targetId]).map(id => refreshTarget(id, force)));
    return list();
  }

  function list() {
    const at = now();
    // `channel`：接入这份授权的好友通道节点（本机收到的那条），页面据此在本机好友表里认出出借方是谁；
    // `lender`（`{ machine, name }`）是实际出借机，`gateway`（`{ machine, channel }`）是本机经哪条通道、对面哪台接入（托管出借时与出借机不同）。
    return (targets() ?? []).map(({ targetId, providerId, grant, friend, friendName, label, agent, location, available, shareQuota, grantKind, expiresAt, channel, lender, gateway }) => {
      const route = { ...(channel ? { channel } : {}), ...(lender ? { lender } : {}), ...(gateway ? { gateway } : {}) };
      if (grantKind === 'packet') {
        const entry = cache.get(targetId), packet = entry?.kind === 'packet' ? entry : null;
        return { targetId, providerId, grant, friend, friendName, label, agent, location, available, ...route, shareQuota: false, grantKind, quota: null,
          packet: { expiresAt: packet?.expiresAt ?? expiresAt ?? null, ...(packet ? { budgetMicroUsd: packet.budgetMicroUsd, spentMicroUsd: packet.spentMicroUsd,
            remainingMicroUsd: packet.remainingMicroUsd, status: packet.packetStatus, unpricedTokens: packet.unpricedTokens, pendingAudit: packet.pendingAudit,
            fetchedAt: packet.fetchedAt, ...(packet.error ? { error: packet.error } : {}) } : {}), ...(entry?.status === 'denied' || entry?.status === 'failed' ? { state: entry.status } : {}) } };
      }
      const entry = shareQuota === true ? cache.get(targetId) : undefined;
      return { targetId, providerId, grant, friend, friendName, label, agent, location, available, ...route, shareQuota,
        quota: entry ? { status: entry.status, ...(entry.reason ? { reason: entry.reason } : {}), ...(entry.observedAt !== undefined ? { observedAt: entry.observedAt } : {}),
          windows: windowsAt(entry, at), fetchedAt: entry.fetchedAt, ...(entry.error ? { error: entry.error } : {}) } : null };
    });
  }

  // 目录换了：不在目录里、或没开分享的目标，读数马上清掉并重投影；新出现的目标读一次。
  function sync() {
    const live = new Set(shared().map(target => target.targetId));
    for (const id of new Set([...cache.keys(), ...attempted.keys(), ...inflight.keys(), ...later.keys()])) {
      if (live.has(id)) continue;
      cancel(id);
      clearLater(id);
      cache.delete(id);
      attempted.delete(id);
    }
    changed();
    for (const id of live) if (!cache.has(id)) refreshTarget(id, false);
  }

  // 本机的借用执行记录：第一次只把模块启动前结束的终态作基线，之后（以及启动后才结束的）新出现的终态执行对上哪个目标，就按冷却读哪个目标。读不出来就跳过。
  function scan() {
    if (scanning) return scanning;
    scanning = (async () => {
      if (stopped || !shared().length) return;
      const facts = [];
      try {
        for (let page = 0, after; page < MAX_PAGES; page++) {
          const result = await coda.query(USAGE, 'executions', { limit: 50, ...(after ? { after } : {}) });
          const batch = result?.facts ?? [], last = batch.at(-1);
          facts.push(...batch);
          if (!result?.more || !last) break;
          after = { providerId: last.providerId, executionId: last.executionId };
        }
      } catch { return; }
      const fresh = [];
      for (const fact of facts) {
        const key = `${fact?.providerId}\0${fact?.executionId}`;
        if (!TERMINAL.has(fact?.state) || seen.has(key)) continue;
        seen.add(key);
        if (baselined || fact.endedAt >= startedAt) fresh.push(fact);
      }
      baselined = true;
      await Promise.all(shared().filter(target => fresh.some(fact => fact.providerId === target.providerId && fact.authorizationId === target.grant))
        .map(target => refreshTarget(target.targetId, false)));
    })().finally(() => { scanning = null; });
    return scanning;
  }

  return {
    list, refresh, sync, scan, records: () => projectResourceRecords(targets(), cache, now()),
    close() {
      stopped = true;
      for (const id of [...inflight.keys()]) cancel(id);
      for (const id of [...later.keys()]) clearLater(id);
      timers.clearTimeout(expiry);
      expiry = null;
    },
  };
}
