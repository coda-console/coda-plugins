// 红包的发、收回、预览与领取（好友页经视图消息与 `coda self packets.*` 调用）。
// - 发（本机是正本机）：先过本机能力门禁：Core 的 coda/usage@1 声明 capabilities.grantSettlement，且目标原生 Agent 的隔离运行时声明
//   settlementOwner 为 friends；再以本机个人根身份经 coda/accord@1:sign 签出 friends/quota-packet，编成单行分享码，正本写进 SQLite。
//   entryHint 是本机好友桥记录的 ID：领取方据此找到领取入口。
// - 转发（sourceKind 为 borrowed）：把本机借入的目标再发成红包（任意多跳）。门禁另要 Core 声明 capabilities.transitRuntime（只看本机，
//   不要求上游升级）；防环、上游可用与中转运行时发布交给 lib/transit-runtime.mjs，红包落盘时不可变地绑定上游目标、中转运行时与上游 lineage。
// - 收回：红包标为已撤，每份已领的授权排一笔撤权调整，先封 Core 旧版本再落账（lib/packet-settlement.mjs）。
// - 预览与领取（领取方）：本机验签后给人看；用户确认才经好友流向发放方正本机的 packet-claim 领一份。
import { randomUUID } from 'node:crypto';
import { budgetCeilingUsd, estimateShareableBudget } from './packet-budget.mjs';
import { FIELD_BYTES, NAME_MAX, PACKET_KIND, decodePacketCode, encodePacketCode, packetBodyProblem, packetCodeDigest, verifyPacketRecord } from './packet-code.mjs';
import { priceUsage } from './packet-settlement.mjs';
import { estimateTurnMicroUsd } from './prices.mjs';
import { LOOKUP_PENDING, createInFlight, lookupId, lookupOf, requestOf } from './request-log.mjs';
import { BRIDGE_ENTRY_ID, KIND_BRIDGE_ENTRY } from './agent-lending.mjs';
import { statusOf } from './friends.mjs';
import { KIND_AGENT_TARGETS, isAuthor, isUuid, machineOf, signerOf } from './rpc-format.mjs';

const ACCORD = { kind: 'coda/accord@1', id: 'local' }, USAGE = { kind: 'coda/usage@1', id: 'local' };
const BRIDGE = 'friends/agent-bridge@1', QUOTA = 'coda/agent-quota@1', RUNTIME = 'coda/agent-runtime@1';
const DAY = 24 * 60 * 60 * 1000, MAX_DAYS = 365, HISTORY_DAYS = 28, BUCKET = 10 * 60 * 1000, EXECUTION_PAGES = 40;
// 已结束的执行：结果不明（unknown）但有结束时刻的也算，带用量照计，缺用量就是支出没读全。
const ENDED = new Set(['completed', 'failed', 'cancelled', 'unknown']);
const PLUGIN_NAMES = { claude: 'Claude', antigravity: 'Antigravity', codex: 'Codex' };
// 公开名称（分享码 agentName、红包正本、领取应答、定向目录 label 共用）：去掉控制、换行与双向控制字符，按红包分享码（客户端按 UTF-8 字节）
// 与定向目录 label（按码点）的交集，在整码点处截到不超过 120 个码点且不超过 256 个 UTF-8 字节；截完是空的用 `fallback`（Agent 程序 ID）。
const NAME_DROPPED = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
function clip(text) {
  let bytes = 0, out = '';
  for (const char of [...text].slice(0, NAME_MAX)) {
    bytes += Buffer.byteLength(char);
    if (bytes > FIELD_BYTES) break;
    out += char;
  }
  return out;
}
export function publicAgentName(text, fallback) {
  const name = clip(String(text ?? '').toWellFormed().replace(NAME_DROPPED, '').trim()).trim();
  return name || clip(fallback);
}

/**
 * `store`：packet-store；`lending`：agent-lending（packetSource、id、drainPackets、self['agents.targets']）；`settlement`：packet-settlement；`prices`：价格来源；
 * `transit`：转借（lib/transit-runtime.mjs：check、publish、candidates、upstreamBudget、upstreamOf）；
 * `borrowed()`：好友借给本机的授权（agent-gateway 的 borrowed()：providerId、authorizationId、agent），推算时据此认出本机借入执行是哪种 Agent。
 */
export function createPackets(coda, { store, lending, settlement, prices, transit = null, borrowed = () => [], now = Date.now }) {
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });

  async function capabilities() {
    let usage = null;
    try { usage = await coda.get(USAGE); } catch (e) { if (e?.code !== 'not_found') throw e; }
    if (usage?.spec?.capabilities?.grantSettlement !== true) throw fail('unsupported', '这台电脑的 Coda 还不支持红包结算，请先升级 Coda');
    return usage.spec.capabilities;
  }

  // 转发借入目标的门禁：本机 Core 还要能托管中转（只看本机，上游不必升级），再由 transit 核对防环与上游可用（中转运行时等签出后才发布）。
  // 公开名称只取上游目录的 Agent 标题：本地 label 可能拼着上游的设备名，不往外发。
  async function transitGate(target) {
    if ((await capabilities()).transitRuntime !== true) throw fail('unsupported', '这台电脑的 Coda 还不支持转发借入的 Agent，请先升级本机 Coda');
    if (!transit) throw fail('service_unavailable', '转借还没就绪，稍后再发');
    const source = await transit.check(target);
    return { record: { id: source.targetId, spec: { title: source.catalog.title, agent: source.catalog.agent } }, friendMcp: false, source };
  }

  // 发包门禁：Core 能结算、目标原生 Agent 的隔离运行时由好友插件结算；任何一样不满足都不签。
  async function gate(agent) {
    await capabilities();
    const { record, provider, friendMcp } = await lending.packetSource(agent);
    if (!record) throw fail('not_found', '这台电脑上没有可发红包的这个 Agent');
    const name = PLUGIN_NAMES[record.spec.plugin] ?? record.spec.plugin;
    if (!provider) throw fail('service_unavailable', `请在这台电脑更新并启用 ${name} 插件`);
    if (provider.spec.settlementOwner !== 'friends') throw fail('unsupported', `这台电脑的 ${name} 插件还不支持红包结算，请先升级它`);
    return { record, friendMcp };
  }

  // `packetId`：调用方给的幂等号（同一次表单提交的重试用同一个）。正本里已有这个号、核心参数一致就原样给回那个红包与分享码，不再签第二个；
  // 不一致报 conflict。不给就新起一个。
  // `requestId`（可省）：同时到达的同号请求合流成一次；同号重试在签名之前给回首次记下的完整回答（分享码、每份、份数、实际总额、正式到期），
  // 同号不同参数报 conflict；首次发出与红包同一事务记下回答，`packets.lookup` 查回。只有首次真正落盘的才做之后的副作用。
  // 正本里还没有记录、而这次发出已受理还在落盘前（门禁、签名）的，`packets.lookup` 给 pending。
  const flights = createInFlight(), OPERATIONS = new Set(['packets.issue']);
  async function issue(input = {}) {
    const request = requestOf('packets.issue', input);
    return flights.run(request, () => issueNow(input, request));
  }

  async function lookup(input) {
    const requestId = lookupId(input), record = store.requestRecord(requestId);
    return !record && flights.has(requestId, OPERATIONS) ? LOOKUP_PENDING : lookupOf(record);
  }

  async function issueNow(input, request) {
    const { agent, sourceKind = 'native', perShareMicroUsd, shares, days, packetId = randomUUID() } = input;
    const replayed = request && store.findRequest(request);
    if (replayed) return replayed.outcome;
    if (!Number.isSafeInteger(days) || days < 1 || days > MAX_DAYS) throw fail('invalid_input', `有效天数须是 1 到 ${MAX_DAYS} 的整数`);
    if (!['native', 'borrowed'].includes(sourceKind)) throw fail('invalid_input', 'sourceKind 须是 native 或 borrowed');
    if (!isUuid(packetId)) throw fail('invalid_input', 'packetId 须是 UUID');
    const prior = store.issued({ packetId, sourceKind, sourceId: agent, perShareMicroUsd, shares, durationMs: days * DAY });
    if (prior) return request ? store.remember(request, prior).outcome : prior;
    const { record, friendMcp, source } = sourceKind === 'borrowed' ? await transitGate(agent) : await gate(agent);
    const accord = await coda.get(ACCORD), signer = signerOf(accord), machine = machineOf(accord), bridge = lending.id();
    if (!signer.person || !signer.canSign) throw fail('invalid_state', '发红包要用个人身份签名：前往客户端「设置 › 身份」绑定或续期证书');
    if (!isAuthor(machine)) throw fail('invalid_state', '读不出本机的机器钥匙');
    if (!bridge) throw fail('service_unavailable', '好友桥还在启动，稍后再发');
    const issuedAt = now();
    const body = { v: 1, issuerMachine: machine, agentName: publicAgentName(record.spec.title, record.spec.agent), perShareMicroUsd, shares,
      issuedAt, expiresAt: issuedAt + days * DAY, entryHint: bridge };
    const problem = packetBodyProblem(body);
    if (problem) throw fail('invalid_input', problem);
    const signed = (await coda.call(ACCORD, 'sign', { kind: PACKET_KIND, id: packetId, version: issuedAt, body, expectAuthor: signer.author })).record;
    if (signed?.author !== signer.author || signed.version !== issuedAt) throw fail('invalid_state', '签出的红包和请求的不一致，没有发出');
    const { author, kind, id, version, sig, cert } = signed;
    const code = encodePacketCode({ author, kind, id, version, body: signed.body, sig, ...(cert === undefined ? {} : { cert }) });
    const save = borrowed => store.createPacket({ packetId, issuerRoot: author, issuerMachine: machine, sourceId: record.id, ...borrowed, agentName: body.agentName, friendMcp,
      perShareMicroUsd, shares, issuedAt, expiresAt: body.expiresAt, code, request });
    // 校验与签名都过了才发布中转运行时，发布与落盘同在这个上游的队列里（transit.sync 回收时不会插进来）；落盘没成的由 transit.sync 对账回收。
    const made = source ? await transit.publish(source, transitRuntimeId => save({ sourceKind: 'borrowed', transitRuntimeId, upstreamLineage: source.lineage })) : save();
    if (!request) {
      // 结算订阅启动时没建起来、还在退避的，借发包马上再试一次。
      settlement.recover();
      return made;
    }
    if (!made.replayed) settlement.recover();
    return made.outcome;
  }

  // 待核算的轮次（`packet` 给了只看这个红包的）：发放方据此人工核销。
  const unresolvedOf = packet => store.unresolved().map(one => ({ packetId: store.grant(one.grantId).packetId, grantId: one.grantId, providerId: one.providerId,
    executionId: one.executionId, updatedAt: one.updatedAt })).filter(one => packet === undefined || one.packetId === packet);
  const list = () => ({ packets: store.packets().map(packet => ({ ...packet, grants: store.grants(packet.packetId), unresolved: unresolvedOf(packet.packetId) })) });

  // 人工核销一轮待核算的：按 $0 了结，同样先封 Core 旧版本再落账；不够暂停的解除暂停。没落完的结算侧退避接着做。
  // 正本在入队与落账时都核对这一轮还待核算；已结清或已有别的待办（如自动复查排上的迟到补账）就不排。
  async function writeOff({ grant, providerId, executionId } = {}) {
    if (store.charge(grant, providerId, executionId)?.state !== 'unresolved') throw fail('not_found', '没有这一轮待核算的记录，可能已经核算过了');
    if (!await settlement.enqueue(grant, { kind: 'write_off', changeKey: `off:${providerId}:${executionId}`, payload: { providerId, executionId } })) {
      throw fail('invalid_state', '这一轮已经核算过，或已有别的调整在落账，没有再核销');
    }
    // 核销已落盘：只有推进没成才说稍后重试。
    try { await settlement.runAdjustments(grant); } catch (error) {
      throw coda.error('write_off_pending', `已记下核销，但还没落账（${error?.message ?? error}），稍后会自动重试`, { effects: 'some' });
    }
    return store.grant(grant);
  }

  // 收回：已收回中的再调一次就是重试没推进完的授权。有授权没撤完，红包停在 revoking（已停止新领），报错让页面留着重试入口。
  async function revoke({ packet } = {}) {
    if (!isUuid(packet) || !store.packet(packet)) throw fail('not_found', '没有这个红包');
    const grants = store.revokePacket(packet);
    const failed = (await Promise.allSettled(grants.map(grantId => settlement.runAdjustments(grantId)))).filter(one => one.status === 'rejected');
    if (failed.length) {
      throw coda.error('revoke_incomplete', `已停止新领，但还有 ${failed.length} 份已领的没收回（${failed[0].reason?.message ?? failed[0].reason}），可重试收回`, { effects: 'some' });
    }
    return { ...store.packet(packet), grants: store.grants(packet) };
  }

  // 领取方：解码、宿主验签，验不过的不给人看。
  async function verified(code) {
    const record = decodePacketCode(code);
    if (!await verifyPacketRecord(coda, record)) throw fail('invalid_input', '红包分享码的签名验不过');
    return record;
  }
  // 能领的入口：正本机本身（机器钥匙对得上）在前，其次同一个人的其他电脑（已认证的根身份就是签发者，同空间入口替正本机收领取）。
  async function issuerFriends(record) {
    const accord = await coda.get(ACCORD), { issuerMachine } = record.body;
    const bound = (accord?.status?.friends ?? []).filter(friend => statusOf(friend) === 'bound');
    return [...bound.filter(friend => friend.machine === issuerMachine),
      ...bound.filter(friend => friend.machine !== issuerMachine && friend.certified === true && friend.author === record.author)];
  }
  // 一位好友上可试的桥：它公开的桥入口（与有没有 Agent 授权无关）在前；旧版好友没有入口记录，再试 entryHint 与它发给本机的定向目录里写的桥。
  async function bridgesOf(friend, hint) {
    const read = (kind, more) => coda.query(ACCORD, 'records', { kind, author: friend.machine, ...more }).then(one => one?.records ?? [], () => []);
    const [entries, catalogs] = await Promise.all([read(KIND_BRIDGE_ENTRY, { id: BRIDGE_ENTRY_ID, limit: 1 }), read(KIND_AGENT_TARGETS, { limit: 20 })]);
    const entry = entries.filter(one => one?.author === friend.machine && one.body?.holder === friend.machine).map(one => one.body.bridge);
    return [...new Set([...entry, hint, ...catalogs.map(one => one?.body?.bridge)].filter(isUuid))];
  }

  async function preview({ code } = {}) {
    const record = await verified(code), friends = await issuerFriends(record), { body } = record;
    return { packetId: record.id, issuerRoot: record.author, issuerMachine: body.issuerMachine, agentName: body.agentName,
      perShareMicroUsd: body.perShareMicroUsd, shares: body.shares, issuedAt: body.issuedAt, expiresAt: body.expiresAt, friend: friends.length > 0 };
  }

  // 依次试各入口：找不到这座桥、入口不认（没升级、不在同空间）就换下一个；正本答了（领到或拒领）就停。
  // `expectedRoot`：页面确认弹层上选定的根身份。每次开领取流前核对本机此刻认证的根身份还是它（预览后切换了个人身份就不发），
  // 并随请求带给正本：正本在查重、扣份之前核对它与宿主认证的来访根身份一致，开流前后身份又换了也不会按新身份扣一份。
  // 验过签的分享码一律另带摘要（codeDigest）：正本在查重、扣份之前核对与自己存的分享码是同一个，不是就不领。
  async function claim({ code, expectedRoot } = {}) {
    // 过期与否由正本判：同一根身份已领过的，过期后重试照样给回原来那份。
    const record = await verified(code), { body } = record;
    const friends = await issuerFriends(record);
    if (!friends.length) throw fail('forbidden', '发红包的人还不是这台电脑的好友：先互加好友再领');
    // 有一次结果不明（断线、超时、5xx 等，没有明确说 effects: 'none' 或在提交前就拒的 400/403/404）就可能已在正本领到：
    // 之后的入口再明确拒绝，最后的错误也不能说什么都没写。
    let last = fail('unavailable', '找不到发放方的领取入口：等 TA 的电脑在线后再试'), uncertain = false;
    async function checkRoot() {
      if (expectedRoot === undefined) return;
      let accord = null;
      try { accord = await coda.get(ACCORD); } catch (e) { if (e?.code !== 'not_found') throw coda.error('service_unavailable', `读不出这台电脑的身份：${e?.message ?? e}`, { effects: uncertain ? 'unknown' : 'none' }); }
      const signer = signerOf(accord);
      if (!signer.person || signer.author !== expectedRoot) {
        throw coda.error('identity_changed', '这台电脑的个人身份已经换了，和确认领取时选的不一样：请重新打开红包确认后再领', { effects: uncertain ? 'unknown' : 'none' });
      }
    }
    for (const friend of friends) {
      // 直连正本机不带 issuer；经同空间入口才带 issuer（签名体里的正本机），入口据此单跳交给它。
      // codeDigest 一律带；expectedRoot 给了也一律带上：对端不收就是领不到，绝不去掉它们重发。
      const search = `?${new URLSearchParams({ packet: record.id, codeDigest: packetCodeDigest(code), ...(friend.machine === body.issuerMachine ? {} : { issuer: body.issuerMachine }),
        ...(expectedRoot === undefined ? {} : { expectedRoot }) })}`;
      for (const bridge of await bridgesOf(friend, body.entryHint)) {
        const suffix = `/${[friend.node, friend.scope, BRIDGE, bridge].map(encodeURIComponent).join('/')}/streams/packet-claim`;
        await checkRoot();
        let response;
        try { response = await coda.openStream(ACCORD, 'friend', { suffix, search }); } catch (error) {
          last = error;
          uncertain ||= error?.effects !== 'none';
          continue;
        }
        if (!response.ok) {
          uncertain ||= ![400, 403, 404].includes(response.status);
          last = fail(response.status === 403 ? 'forbidden' : 'unavailable', response.status === 403 ? '发放方没有认出你的身份' : `发放方没能答复（${response.status}）`);
          continue;
        }
        const result = await response.json();
        // 正本明确拒领（含身份对不上的 conflict），但之前的入口结果不明（可能已领到）时仍是 unknown。
        if (result?.ok !== true) {
          throw coda.error(typeof result?.code === 'string' ? result.code : 'failed', typeof result?.message === 'string' ? result.message : '没有领到', { effects: uncertain ? 'unknown' : 'none' });
        }
        return { packetId: record.id, grant: result.grant, created: result.created === true, agentName: body.agentName, budgetMicroUsd: result.budgetMicroUsd,
          expiresAt: result.expiresAt, status: result.status };
      }
    }
    if (uncertain && last?.effects === 'none') throw coda.error(last.code, last.message, { effects: 'unknown' });
    throw last;
  }

  // 发红包弹层的来源：本机原生 Agent 在前，然后是本机借入的目标（标出借给本机的好友，不能转借的带 problem）。
  async function sources() {
    const native = (await lending.self['agents.targets']()).filter(one => !one.holder).map(one => ({ kind: 'native', id: one.id, title: one.title }));
    return { sources: [...native, ...(await transit?.candidates() ?? [])] };
  }

  // 本机执行记录（coda/usage@1:executions）翻页读，至多 EXECUTION_PAGES 页：已结束、在 `from` 之后结束、`match` 认的折成支出（同一轮按执行号只算一次）。
  // 给 `{ spend, complete }`，没读完、或窗口里有已结束却缺用量的执行是 complete 为 false。窗口里的每条执行（还在跑的也算）另交给 `observe`。
  async function executionSpend(match, from, table, observe = () => {}) {
    const spend = [];
    let after, complete = true;
    for (let page = 0; page < EXECUTION_PAGES; page++) {
      const read = await coda.query(USAGE, 'executions', { limit: 50, ...(after ? { after } : {}) });
      for (const fact of read?.facts ?? []) {
        // 还在跑的 endedAt 是 null（null < from 为真），没有结束时刻的照样交给 observe。
        if (fact && !(fact.endedAt != null && fact.endedAt < from)) observe(fact);
        if (!ENDED.has(fact?.state) || !(fact.endedAt >= from) || !match(fact)) continue;
        if (!fact.usage) complete = false;
        else spend.push({ at: fact.endedAt, microUsd: priceUsage(fact.usage, table).microUsd, key: `${fact.providerId}\0${fact.executionId}` });
      }
      const last = read?.facts?.at(-1);
      if (!read?.more || !last) return { spend, complete };
      after = { providerId: last.providerId, executionId: last.executionId };
    }
    return { spend, complete: false };
  }

  // 本机这个 Agent 的用量桶：查询里直接限定 agent，被截断（truncated）就把窗口对半分，分到一个桶宽仍截断就是读不全，不再往下读。
  async function agentBuckets(agent, from, to, out) {
    const result = await coda.query(USAGE, 'buckets', { from, to, agent, limit: 500 });
    if (result?.truncated) {
      const middle = from + Math.max(BUCKET, Math.floor((to - from) / 2));
      if (to - from <= BUCKET || middle >= to) return false;
      return await agentBuckets(agent, from, middle, out) && agentBuckets(agent, middle, to, out);
    }
    out.push(...(result?.buckets ?? []).filter(bucket => bucket.agent === agent));
    return true;
  }

  // 转发借入目标的推算：上游是没有待核算的红包就直读它的剩余；普通借入或有待核算的不拿本机用量套上游比例，
  // 改按本机近 4 周经这个借入目标跑完的执行（出借方运行时与授权号对得上）的周中位数估，读不到执行记录是未获准、没读全或没有是默认上限。
  async function estimateBorrowed(id) {
    const at = now(), upstream = transit?.upstreamBudget(id) ?? { kind: 'ordinary' };
    const direct = upstream.kind === 'packet' && !(upstream.pendingTurns > 0) && Number.isSafeInteger(upstream.remainingMicroUsd);
    let usageAccess = 'granted', spend = [], complete = true;
    if (!direct) {
      const target = transit?.upstreamOf(id), table = await prices.current();
      try {
        if (target) ({ spend, complete } = await executionSpend(fact => fact.providerId === target.providerId && fact.authorizationId === target.grant, at - HISTORY_DAYS * DAY, table));
      } catch { usageAccess = 'denied'; }
    }
    const result = estimateShareableBudget({ now: at, upstream, usageAccess, quota: null, spend, spendComplete: complete });
    const ceilingUsd = budgetCeilingUsd(result);
    if (result.basis === 'upstream_packet') return { ...result, ceilingUsd };
    const why = upstream.kind === 'ordinary' ? '上游是普通借入，读不到它还剩多少额度' : '上游红包有待核算的轮次或还没读到余额，暂不按它的剩余推算';
    return { ...result, ceilingUsd, hint: `${why}；${result.hint}` };
  }

  // 窗口里有没有本机会话借用好友的执行可能混进本机这个 Agent 的用量桶（用量桶按会话所在机器、按程序名记账，剥不开）：
  // 出借方运行时不在本机（本机出借、中转的不算；本机中转的一轮在上游那段执行号相同，也不算），且认不出它是别种 Agent 的（目录里对上的都是别种才放过）；
  // 明确未开轮（not_started）的不算，在跑、已结束与结果不明的都算。
  function borrowedMix(facts, local, agent) {
    const relayed = new Set(facts.filter(fact => local.has(fact.providerId)).map(fact => fact.executionId));
    const known = borrowed() ?? [];
    return facts.some(fact => {
      // 明确没开轮的（好友额度不足等）没有支出，不会混进用量桶。
      if (fact.state === 'not_started' || local.has(fact.providerId) || relayed.has(fact.executionId)) return false;
      const entries = known.filter(one => one.providerId === fact.providerId);
      return !entries.length || entries.some(one => one.agent === agent);
    });
  }

  // 发红包弹层的推算：本机这个 Agent 的套餐窗口、近 4 周本机用量桶与本机借给好友跑完的执行（用量桶按会话所在机器记账，借出的轮次不在本机桶里，
  // 两者不重复），交给块 1 的 estimateShareableBudget。用量桶读不到是未获准；桶或执行记录读不全就不按比例推算，也不拿残缺的支出算中位数；
  // 窗口里有本机会话借用好友同种（或认不出种类的）Agent 的执行，用量桶里混着好友承担的支出，同样不按比例或历史推算（borrowedMix）。
  async function estimate({ agent, sourceKind = 'native' } = {}) {
    if (sourceKind === 'borrowed') return estimateBorrowed(agent);
    const { record, provider } = await lending.packetSource(agent);
    if (!record) throw fail('not_found', '这台电脑上没有可发红包的这个 Agent');
    const at = now(), table = await prices.current();
    const quotas = (await coda.list(QUOTA, { scope: 'local' }).catch(() => [])).filter(entry => entry.spec?.plugin === record.spec.plugin);
    const quota = { ambiguous: quotas.length > 1, windows: Object.entries(quotas[0]?.spec?.windows ?? {}).map(([id, one]) => ({ id,
      remainingFraction: Number.isFinite(one?.usedFraction) ? Math.min(1, Math.max(0, 1 - one.usedFraction)) : null, resetsAt: one?.resetsAt })) };
    let usageAccess = 'granted', complete = true;
    const spend = [], buckets = [];
    try {
      for (let day = HISTORY_DAYS; day > 0 && complete; day--) complete = await agentBuckets(record.spec.agent, at - day * DAY, at - (day - 1) * DAY, buckets);
    } catch { usageAccess = 'denied'; }
    // 桶里有没报上用量的轮次（reportedTurns 少于 turns）：支出是残缺的，同样不按比例或历史推算。
    if (buckets.some(bucket => bucket.turns > (bucket.reportedTurns ?? bucket.turns))) complete = false;
    for (const bucket of buckets) {
      spend.push({ at: bucket.start, microUsd: estimateTurnMicroUsd({ input: bucket.input ?? 0, output: bucket.output ?? 0, cacheRead: bucket.cacheRead ?? 0,
        cacheWrite: bucket.cacheWrite ?? 0 }, bucket, table).microUsd });
    }
    let mixed = false;
    if (usageAccess === 'granted' && complete) {
      try {
        const local = new Set((await coda.list(RUNTIME, { scope: 'local' })).filter(one => one?.local === true).map(one => one.id)), seen = [];
        const lent = await executionSpend(fact => Boolean(provider) && fact.providerId === provider.id, at - HISTORY_DAYS * DAY, table, fact => seen.push(fact));
        spend.push(...lent.spend);
        complete = lent.complete;
        mixed = borrowedMix(seen, local, record.spec.agent);
      } catch { complete = false; }
    }
    const result = estimateShareableBudget({ now: at, usageAccess, quota, spend, spendComplete: complete, spendMixed: mixed });
    return { ...result, ceilingUsd: budgetCeilingUsd(result) };
  }

  return { self: { 'packets.list': list, 'packets.issue': issue, 'packets.revoke': revoke, 'packets.lookup': lookup, 'packets.preview': preview, 'packets.claim': claim,
    'packets.estimate': estimate, 'packets.sources': sources, 'packets.unresolved': ({ packet } = {}) => ({ rounds: unresolvedOf(packet) }), 'packets.writeOff': writeOff }, gate };
}
