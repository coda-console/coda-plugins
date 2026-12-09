// 红包的发、收回、预览与领取（好友页经视图消息与 `coda self packets.*` 调用）。
// - 发（本机是正本机）：先过本机能力门禁：Core 的 coda/usage@1 声明 capabilities.grantSettlement，且目标原生 Agent 的隔离运行时声明
//   settlementOwner 为 friends；再以本机个人根身份经 coda/accord@1:sign 签出 friends/quota-packet，编成单行分享码，正本写进 SQLite。
//   entryHint 是本机好友桥记录的 ID：领取方据此找到领取入口。
// - 转发（sourceKind 为 borrowed）：把本机借入的目标再发成红包（任意多跳）。门禁另要 Core 声明 capabilities.transitRuntime（只看本机，
//   不要求上游升级）；防环、上游可用与中转运行时发布交给 lib/transit-runtime.mjs，红包落盘时不可变地绑定上游目标、中转运行时与上游 lineage。
// - 收回：红包标为已撤，每份已领的授权排一笔撤权调整，先封 Core 旧版本再落账（lib/packet-settlement.mjs）。
// - 预览与领取（领取方）：本机验签后给人看；用户确认才经好友流向发放方正本机的 packet-claim 领一份。
import { randomUUID } from 'node:crypto';
import { estimateShareableBudget, MICRO_USD, sliderCeilingUsd } from './packet-budget.mjs';
import { FIELD_BYTES, NAME_MAX, PACKET_KIND, decodePacketCode, encodePacketCode, packetBodyProblem, verifyPacketRecord } from './packet-code.mjs';
import { estimateTurnMicroUsd } from './prices.mjs';
import { BRIDGE_ENTRY_ID, KIND_BRIDGE_ENTRY } from './agent-lending.mjs';
import { statusOf } from './friends.mjs';
import { KIND_AGENT_TARGETS, isAuthor, isUuid, machineOf, signerOf } from './rpc-format.mjs';

const ACCORD = { kind: 'coda/accord@1', id: 'local' }, USAGE = { kind: 'coda/usage@1', id: 'local' };
const BRIDGE = 'friends/agent-bridge@1', QUOTA = 'coda/agent-quota@1';
const DAY = 24 * 60 * 60 * 1000, MAX_DAYS = 365, HISTORY_DAYS = 28;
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
 * `transit`：转借（lib/transit-runtime.mjs：check、publish、candidates、upstreamBudget）。
 */
export function createPackets(coda, { store, lending, settlement, prices, transit = null, now = Date.now }) {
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
    const source = transit.check(target);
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

  async function issue({ agent, sourceKind = 'native', perShareMicroUsd, shares, days } = {}) {
    if (!Number.isSafeInteger(days) || days < 1 || days > MAX_DAYS) throw fail('invalid_input', `有效天数须是 1 到 ${MAX_DAYS} 的整数`);
    if (!['native', 'borrowed'].includes(sourceKind)) throw fail('invalid_input', 'sourceKind 须是 native 或 borrowed');
    const { record, friendMcp, source } = sourceKind === 'borrowed' ? await transitGate(agent) : await gate(agent);
    const accord = await coda.get(ACCORD), signer = signerOf(accord), machine = machineOf(accord), bridge = lending.id();
    if (!signer.person || !signer.canSign) throw fail('invalid_state', '发红包要用个人身份签名：前往客户端「设置 › 身份」绑定或续期证书');
    if (!isAuthor(machine)) throw fail('invalid_state', '读不出本机的机器钥匙');
    if (!bridge) throw fail('service_unavailable', '好友桥还在启动，稍后再发');
    const issuedAt = now(), packetId = randomUUID();
    const body = { v: 1, issuerMachine: machine, agentName: publicAgentName(record.spec.title, record.spec.agent), perShareMicroUsd, shares,
      issuedAt, expiresAt: issuedAt + days * DAY, entryHint: bridge };
    const problem = packetBodyProblem(body);
    if (problem) throw fail('invalid_input', problem);
    const signed = (await coda.call(ACCORD, 'sign', { kind: PACKET_KIND, id: packetId, version: issuedAt, body, expectAuthor: signer.author })).record;
    if (signed?.author !== signer.author || signed.version !== issuedAt) throw fail('invalid_state', '签出的红包和请求的不一致，没有发出');
    const { author, kind, id, version, sig, cert } = signed;
    const code = encodePacketCode({ author, kind, id, version, body: signed.body, sig, ...(cert === undefined ? {} : { cert }) });
    const save = borrowed => store.createPacket({ packetId, issuerRoot: author, issuerMachine: machine, sourceId: record.id, ...borrowed, agentName: body.agentName, friendMcp,
      perShareMicroUsd, shares, issuedAt, expiresAt: body.expiresAt, code });
    // 校验与签名都过了才发布中转运行时，发布与落盘同在这个上游的队列里（transit.sync 回收时不会插进来）；落盘没成的由 transit.sync 对账回收。
    return source ? transit.publish(source, transitRuntimeId => save({ sourceKind: 'borrowed', transitRuntimeId, upstreamLineage: source.lineage })) : save();
  }

  const list = () => ({ packets: store.packets().map(packet => ({ ...packet, grants: store.grants(packet.packetId) })) });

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
  async function claim({ code } = {}) {
    // 过期与否由正本判：同一根身份已领过的，过期后重试照样给回原来那份。
    const record = await verified(code), { body } = record;
    const friends = await issuerFriends(record);
    if (!friends.length) throw fail('forbidden', '发红包的人还不是这台电脑的好友：先互加好友再领');
    let last = fail('unavailable', '找不到发放方的领取入口：等 TA 的电脑在线后再试');
    for (const friend of friends) {
      // 直连正本机只传 { packet }（旧版正本的流只收它）；经同空间入口才带 issuer（签名体里的正本机），入口据此单跳交给它。
      const search = `?${new URLSearchParams({ packet: record.id, ...(friend.machine === body.issuerMachine ? {} : { issuer: body.issuerMachine }) })}`;
      for (const bridge of await bridgesOf(friend, body.entryHint)) {
        const suffix = `/${[friend.node, friend.scope, BRIDGE, bridge].map(encodeURIComponent).join('/')}/streams/packet-claim`;
        let response;
        try { response = await coda.openStream(ACCORD, 'friend', { suffix, search }); } catch (error) {
          last = error;
          continue;
        }
        if (!response.ok) {
          last = fail(response.status === 403 ? 'forbidden' : 'unavailable', response.status === 403 ? '发放方没有认出你的身份' : `发放方没能答复（${response.status}）`);
          continue;
        }
        const result = await response.json();
        if (result?.ok !== true) throw fail(typeof result?.code === 'string' ? result.code : 'failed', typeof result?.message === 'string' ? result.message : '没有领到');
        return { packetId: record.id, grant: result.grant, created: result.created === true, agentName: body.agentName, budgetMicroUsd: result.budgetMicroUsd,
          expiresAt: result.expiresAt, status: result.status };
      }
    }
    throw last;
  }

  // 发红包弹层的来源：本机原生 Agent 在前，然后是本机借入的目标（标出借给本机的好友，不能转借的带 problem）。
  async function sources() {
    const native = (await lending.self['agents.targets']()).filter(one => !one.holder).map(one => ({ kind: 'native', id: one.id, title: one.title }));
    return { sources: [...native, ...(transit?.candidates() ?? [])] };
  }

  // 转发借入目标的推算：上游是没有待核算的红包就直读它的剩余；普通借入或有待核算的不拿本机用量套上游比例，回退到默认上限并说明原因。
  function estimateBorrowed(target) {
    const at = now(), upstream = transit?.upstreamBudget(target) ?? { kind: 'ordinary' };
    const result = estimateShareableBudget({ now: at, upstream, usageAccess: 'granted', quota: null, spend: [] });
    const ceilingUsd = sliderCeilingUsd(result.estimatedRemainingMicroUsd / MICRO_USD);
    if (result.basis === 'upstream_packet') return { ...result, ceilingUsd };
    const why = upstream.kind === 'ordinary' ? '上游是普通借入，读不到它还剩多少额度' : '上游红包有待核算的轮次或还没读到余额，暂不按它的剩余推算';
    return { ...result, reason: upstream.kind === 'ordinary' ? 'upstream_ordinary' : 'upstream_pending', ceilingUsd,
      hint: `${why}，使用默认上限 $${(result.estimatedRemainingMicroUsd / MICRO_USD).toFixed(2)}，可手输（仅供参考）` };
  }

  // 发红包弹层的推算：本机这个 Agent 的套餐窗口与近 4 周用量（读不到就是未获准），交给块 1 的 estimateShareableBudget。
  async function estimate({ agent, sourceKind = 'native' } = {}) {
    if (sourceKind === 'borrowed') return estimateBorrowed(agent);
    const { record } = await lending.packetSource(agent);
    if (!record) throw fail('not_found', '这台电脑上没有可发红包的这个 Agent');
    const at = now(), table = await prices.current();
    const quotas = (await coda.list(QUOTA, { scope: 'local' }).catch(() => [])).filter(entry => entry.spec?.plugin === record.spec.plugin);
    const quota = { ambiguous: quotas.length > 1, windows: Object.entries(quotas[0]?.spec?.windows ?? {}).map(([id, one]) => ({ id,
      remainingFraction: Number.isFinite(one?.usedFraction) ? Math.min(1, Math.max(0, 1 - one.usedFraction)) : null, resetsAt: one?.resetsAt })) };
    let usageAccess = 'granted';
    const spend = [];
    try {
      for (let day = HISTORY_DAYS; day > 0; day--) {
        const { buckets = [] } = await coda.query(USAGE, 'buckets', { from: at - day * DAY, to: at - (day - 1) * DAY, limit: 500 });
        for (const bucket of buckets) {
          if (bucket.agent !== record.spec.agent) continue;
          spend.push({ at: bucket.start, microUsd: estimateTurnMicroUsd({ input: bucket.input ?? 0, output: bucket.output ?? 0, cacheRead: bucket.cacheRead ?? 0,
            cacheWrite: bucket.cacheWrite ?? 0 }, bucket, table).microUsd });
        }
      }
    } catch { usageAccess = 'denied'; }
    const result = estimateShareableBudget({ now: at, usageAccess, quota, spend });
    return { ...result, ceilingUsd: sliderCeilingUsd(result.estimatedRemainingMicroUsd / MICRO_USD) };
  }

  return { self: { 'packets.list': list, 'packets.issue': issue, 'packets.revoke': revoke, 'packets.preview': preview, 'packets.claim': claim,
    'packets.estimate': estimate, 'packets.sources': sources }, gate };
}
