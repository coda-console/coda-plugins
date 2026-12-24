// 好友插件的模块（Coda 的 docs/plugins.md「插件宿主」）。好友页自己的 Accord 读写在页面里发起（页面用自己的 coda.watch /
// coda.call）；模块管这几样：
// - 业务无关的社交网关 friends/social@1（lib/gateway.mjs）：别的插件经它读好友、发布与撤回记录，全部透传 coda/accord@1；
//   发布策略用 `coda self policy.get|policy.setKind` 读写；
// - 签名网关的持有方（lib/rpc-holder.mjs）：把本机或同一空间里别的机器的 remote-exec 记录的 exec 授给好友、转发好友签名的调用，
//   授权与操作记录用 `coda self grants.list|grants.grant|grants.restrict|grants.revoke|ledger.list` 读写。持有方出错不影响社交网关。
// - 签名网关的调用方（lib/rpc-caller.mjs）：把好友授给本机的记录登记成代理记录，接住对它的 exec 转给好友签名执行。调用方出错不影响社交网关与持有方。
//   好友授给本机的代理记录用 `coda self proxies.list` 读；授予时可选的 remote-exec 记录（本机的与同空间别的机器的）用 `coda self grants.targets` 读。
// - Agent 出借（lib/agent-lending.mjs）：按原生资源 UUID 授权，持有机写正本，入口机发布定向目录并委托好友请求。
//   用 `coda self agents.list|agents.grant|agents.edit|agents.revoke` 管理授权，`agents.targets` 列出本机与同空间可借出的 Agent。
// - 好友借用端（lib/agent-gateway.mjs）发布隔离运行时目录，按宿主认证转发。
// 持有方、调用方、出借端的这几样（shared）好友页也经视图消息调用。
// - 好友页是目录聚合视图，读的是目录里的 friends/machine@1：模块跟着网关已有的 Accord 订阅，把本机的身份与好友摘要写成一条记录（lib/machine-record.mjs）。
// - 借用额度（lib/borrowed-quota.mjs）：好友借给本机、目录带 shareQuota（普通授权一律带，红包授权不带）的 Agent，经好友流读脱敏额度，轮后（本机 coda/usage@1 的借用执行）按冷却刷新，
//   发布成资源看板的 coda/resource@1（scripts/resource.mjs 经 `coda self borrowed.refresh` 拉新并打印同一份）；`borrowed.list|borrowed.refresh` 给好友页。
// - 借用对照 friends/agent-lending@1（lib/lending-record.mjs）：这台借给好友的 Agent 授权与好友借给这台的目标，供 Token 消耗榜把借用执行记录对到好友。
// - 红包（lib/packets.mjs、lib/packet-store.mjs、lib/packet-settlement.mjs）：限时限额的 Agent 借用，正本在状态目录的 SQLite 里；
//   `coda self packets.list|packets.issue|packets.revoke|packets.preview|packets.claim|packets.estimate|packets.sources` 给好友页，
//   `packets.unresolved|packets.writeOff` 列出待核算的轮次、按 $0 人工核销；每轮由 Core 留待结算，这里按价扣款后确认。
// - 好友事实同步 friends/graph-sync@1（lib/graph-sync.mjs）：独立的 friend-facts.sqlite，按本机 Accord 锚定的个人根服务；
//   原生客户端走具名服务 graph-sync（只认机主人证），同空间各台经协议操作、跨空间直连好友经单跳隧道自动双向对齐。出错不影响别的功能。
// - 转借（lib/transit-runtime.mjs）：借入的 Agent 再发成红包时，本机发布中转 coda/agent-runtime@1（spec.transit），答 Core 的 transit-route、
//   execution-grant 与 forget；lineage 防环。
// - 模型分享：列收到的通知和可分享的原生模型服务（lib/model-targets.mjs，`models.targets`）；授权正本在持有机，签发、改范围、撤销由好友页直调持有机，
//   发现、接收与网关入站全由宿主原生处理。
// - 目录封装助手的好友网关 friends/packaged-access@1（packaged.mjs）：启动最后登记，宿主截获全部来路并逐次交证据；
//   默认不暴露任何候选，持有机机主在原授权上逐条启用后才可被发现。登记失败不影响上面各项。
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createAgentGateway } from './lib/agent-gateway.mjs';
import { createBorrowedQuota } from './lib/borrowed-quota.mjs';
import { createLending } from './lib/agent-lending.mjs';
import { createSessionRead, SHARE } from './lib/session-read.mjs';
import { createGateway } from './lib/gateway.mjs';
import { createGraphSync } from './lib/graph-sync.mjs';
import { createLendingRecord } from './lib/lending-record.mjs';
import { targets as modelTargets, received as receivedModels } from './lib/model-targets.mjs';
import { createMachineRecord } from './lib/machine-record.mjs';
import { openPacketStore } from './lib/packet-store.mjs';
import { createPacketSettlement } from './lib/packet-settlement.mjs';
import { createPackets } from './lib/packets.mjs';
import { createPriceSource } from './lib/prices.mjs';
import { createCaller } from './lib/rpc-caller.mjs';
import { sandboxHint } from './lib/rpc-format.mjs';
import { createHolder } from './lib/rpc-holder.mjs';
import { createRpcStore } from './lib/rpc-store.mjs';
import { createTransitRuntimes } from './lib/transit-runtime.mjs';
import { start as startPackaged } from './packaged.mjs';

// `*.lookup`：只读查回带 requestId 的写操作结果（lib/request-log.mjs），不看重试窗口。
const HOLDER_ACTIONS = ['grants.list', 'grants.grant', 'grants.restrict', 'grants.revoke', 'grants.lookup', 'ledger.list'];
const LENDING_ACTIONS = ['agents.list', 'agents.grant', 'agents.edit', 'agents.revoke', 'agents.lookup', 'agents.targets'];
const PACKET_ACTIONS = ['packets.list', 'packets.issue', 'packets.revoke', 'packets.lookup', 'packets.preview', 'packets.claim', 'packets.estimate', 'packets.sources',
  'packets.unresolved', 'packets.writeOff'];
const TARGET_KIND = 'remote-exec/machine@1';
// 此刻这次激活的图谱同步，只给 friendRounds 用；其余实例都属于各次激活自己（见 activate）。
let graphSync = null;

// 仅模块内部取当前图谱的只读轮次与取消信号，不登记对外操作。
export function friendRounds(role) {
  if (role === 'receiver') return graphSync?.receiverRounds;
  if (role === 'provider') return graphSync?.providerRounds;
  return graphSync?.rounds;
}

export async function activate(coda) {
  const dir = coda.plugin.state;
  // 这一次激活建的东西。收尾只收它们，不碰别的激活的。
  let gateway = null, machineRecord = null, holder = null, caller = null, callerStart = null, callerDown = null, lending = null, agentGateway = null, lendingRecord = null, borrowedQuota = null;
  let packetStore = null, settlement = null, packets = null, transit = null, graph = null, packaged = null, closed = false;
  const handles = [];
  // 停下与启动没成时的收尾，先后都写在这里。每步互不连累：报错记日志，后面的照做。
  coda.onDispose(async () => {
    closed = true;
    const step = async (what, work) => { try { await work(); } catch (e) { console.error(`好友插件收尾，${what}出错：${e?.message ?? e}`); } };
    // 一、停下产生新工作的，中间不等待。封装助手网关的回调用图谱的轮次与取消信号，先停它；删它的记录要等宿主，和后面的并行。
    const withdrawn = step('撤封装助手网关', () => packaged?.dispose());
    for (const handle of handles) step('撤登记', () => handle?.dispose?.());
    step('停好友事实同步', () => graph?.stop());
    if (graphSync === graph) graphSync = null;
    step('停转借', () => transit?.stop());
    step('停借用额度', () => borrowedQuota?.close());
    step('停借用对照', () => lendingRecord?.stop());
    step('停 Agent 网关', () => agentGateway?.stop());
    step('停出借', () => lending?.stop());
    step('停远程执行的调用方', () => caller?.stop());
    step('停远程执行的持有方', () => holder?.stop());
    // 二、结算不再接新的，等正在等 Core 回执的几笔落账（有上限）。
    await step('停红包结算', () => settlement?.stop());
    // 三、等完再关库；调用方、持有方、出借都用社交网关，它和目录记录最后停。
    step('关红包库', () => packetStore?.close());
    step('停社交网关', () => gateway?.stop());
    step('停目录记录', () => machineRecord?.stop());
    await withdrawn;
  });
  gateway = createGateway(coda, dir);
  const sessionShares = createSessionRead(coda, gateway, { dir });
  // 好友页的「共享」一节用的：持有方的五个操作、调用方的代理记录、可授出的 remote-exec 记录。
  const shared = {
    'sessions.list': sessionShares.list,
    'sessions.targets': sessionShares.targets,
    'sessions.grant': sessionShares.grant,
    'sessions.revoke': sessionShares.revoke,
    'sessions.lookup': sessionShares.lookup,
    // 跨机 v2 会话授权（正本在持有机的 coda/resource-grant@1）的发现通知：本机作网关发出、撤回。
    'sessions.announce': sessionShares.announce,
    'sessions.unannounce': sessionShares.unannounce,
    // 空间里可分享的原生模型服务（三种接口，不带地址与 Key），好友页的「模型」候选。
    'models.targets': () => modelTargets(coda),
    ...Object.fromEntries(HOLDER_ACTIONS.map(name => [name, input => {
      if (!holder) throw new Error('这台机器没有插件状态目录，好友授权存不下');
      return holder.self[name](input);
    }])),
    ...Object.fromEntries(LENDING_ACTIONS.map(name => [name, input => {
      if (!lending) throw new Error('这台机器没有插件状态目录，借出 Agent 的授权存不下');
      return lending.self[name](input);
    }])),
    ...Object.fromEntries(PACKET_ACTIONS.map(name => [name, input => {
      if (!packets) throw new Error('这台机器没有插件状态目录，红包存不下');
      return packets.self[name](input);
    }])),
    'borrowed.list': () => ({ targets: borrowedQuota.list() }),
    // 手动刷新：默认不看冷却；records 是同一份资源看板记录（scripts/resource.mjs 打印它）。
    'borrowed.refresh': async ({ targetId, force = true } = {}) => ({ targets: await borrowedQuota.refresh({ targetId, force }), records: borrowedQuota.records() }),
    'proxies.list': async input => {
      if (!caller) throw new Error('这台机器没有插件状态目录，好友授给本机的授权读不出来');
      await callerStart;
      if (callerDown) throw new Error(callerDown);
      return caller.list(input);
    },
    // 本机的在前，然后是同一空间里别的机器自己的；只列 remote-exec 提供的（好友分享来的代理记录 provider 是 friends，不列）。
    // `idempotentRequests`：经本机授出这一项（grants.grant，正本记在本机）按 requestId 记账、同号重试只生效一次；本机存不下授权（没有持有方）的不标。
    'grants.targets': async () => (await coda.list(TARGET_KIND)).filter(entry => entry.plugin === 'remote-exec')
      .map(entry => ({ id: entry.id, name: entry.spec?.name ?? entry.id, os: entry.spec?.os ?? '', user: entry.spec?.user ?? '', available: entry.status?.available === true, local: entry.local === true,
        owner: entry.owner ?? null,
        restrictHint: sandboxHint(entry.spec?.os), ...(holder ? { idempotentRequests: true } : {}) })),
  };
  const page = { ...shared, 'models.received': input => receivedModels(coda, gateway, input) };
  coda.views.register('friends', {
    open(view) {
      view.onMessage(async message => {
        const { type: name, rid, ...input } = message ?? {};
        if (!Object.hasOwn(page, name) || typeof rid !== 'string') return;
        try {
          if (closed) throw new Error('好友插件已停下');
          view.postMessage({ type: 'reply', rid, ok: true, value: await page[name](input) });
        }
        // `routed: false`：入口还没转到正本就拒了（如找不到持有机的好友桥），不是正本的业务答复。
        catch (e) { view.postMessage({ type: 'reply', rid, ok: false, error: String(e?.message ?? e), effects: e?.effects, ...(typeof e?.code === 'string' ? { code: e.code } : {}), ...(e?.routed === false ? { routed: false } : {}) }); }
      });
    },
  });
  for (const [name, fn] of Object.entries(gateway.policy)) handles.push(coda.self.handle(name, input => fn(input ?? {})));
  // 先挂上再 start：网关订阅 Accord 时给的第一次（ADDED）就是启动时写的那一次。
  machineRecord = createMachineRecord(coda);
  handles.push(gateway.onAccord(event => machineRecord.onAccord(event)));
  graph = graphSync = createGraphSync(coda, { dir });
  const graphAccord = gateway.onAccord(event => graph.onAccord(event));
  try {
    await graph.start();
    handles.push(graphAccord);
  } catch (e) {
    graphAccord.dispose();
    // 留着实例：它还会重试撤回旧记录，收尾时取消重试。
    console.error(`好友事实同步没能启动：${e?.message ?? e}`);
  }
  await gateway.start();
  handles.push(await coda.stream(SHARE, 'share', sessionShares.incoming));
  const sharedRecord = await coda.put({ kind: SHARE, key: 'local' }, { spec: {} });
  handles.push(await coda.stream(SHARE, 'read', (request, ctx) => sessionShares.outgoing(sharedRecord.owner, request, ctx)));
  // 等待期间已经收尾的，不再往下建。
  if (closed) return;
  borrowedQuota = createBorrowedQuota(coda, { targets: () => agentGateway?.targets() ?? [] });
  agentGateway = createAgentGateway(coda, { pages: gateway.pages, onAccord: gateway.onAccord,
    // 借入目标变了：转借红包在同空间发布的 offer（上游 lineage、可用性）跟着重发。
    onTargets: () => { lendingRecord?.refresh(); borrowedQuota.sync(); lending?.syncSpace(); },
    onPoll: () => { borrowedQuota.scan(); },
    lendRoute: request => {
      if (!lending) throw coda.error('service_unavailable', '好友 Agent 出借尚未就绪', { effects: 'none' });
      return lending.gatewayRoute(request);
    } });
  agentGateway.start().catch(e => console.error(`好友借给本机的 Agent 没能启动：${e?.message ?? e}`));
  let store = null;
  if (dir) {
    await rm(join(dir, 'workspace-relay-v1'), { recursive: true, force: true })
      .catch(error => console.error(`清理旧 Claude 目录缓存失败：${error.message}`));
    if (closed) return;
    packetStore = openPacketStore(dir);
    store = createRpcStore(dir, { extraAgentGrant: id => packetStore.agentRow(id) });
    const rpc = { store, signRpc: gateway.signRpc, retractRpc: gateway.retractRpc, onAccord: gateway.onAccord, pages: gateway.pages };
    try {
      holder = createHolder(coda, rpc);
      holder.start().catch(() => {});
    } catch { holder = null; }
    try {
      caller = createCaller(coda, rpc);
      callerStart = caller.start().catch(async e => {
        // 只有协议确实不在（读它的记录报 not_found）才说没装；别的启动失败按实际原因报。
        const absent = await coda.list(TARGET_KIND, { scope: 'local' }).then(() => false, error => error?.code === 'not_found');
        callerDown = absent ? '不可用：这台没装远程执行插件，好友授给本机的远程执行用不了' : `好友授给本机的远程执行没能启动：${e?.message ?? e}`;
      });
    } catch { caller = null; }
    lending = createLending(coda, { ...rpc, packets: packetStore, runtimeGateway: agentGateway.runtimeId, transit: () => transit });
    transit = createTransitRuntimes(coda, { store: packetStore, gateway: agentGateway, quota: borrowedQuota, lending });
    lending.start().catch(e => console.error(`借给好友的 Agent 没能启动：${e?.message ?? e}`));
    transit.start().catch(e => console.error(`转借没能启动：${e?.message ?? e}`));
    const prices = createPriceSource({ dir });
    settlement = createPacketSettlement(coda, { store: packetStore, prices, onAdjusted: () => lending?.drainPackets() });
    settlement.start().catch(e => console.error(`红包结算没能启动：${e?.message ?? e}`));
    packets = createPackets(coda, { store: packetStore, lending, settlement, prices, transit, borrowed: () => agentGateway?.borrowed() ?? [] });
  }
  lendingRecord = createLendingRecord(coda, { dir, grants: store && (async () => [...await store.listAgentGrants(), ...packetStore.agentRows()]), borrowed: agentGateway.borrowed });
  lendingRecord.start().catch(() => {});
  for (const [name, fn] of Object.entries(shared)) handles.push(coda.self.handle(name, input => fn(input ?? {})));
  try {
    packaged = await startPackaged(coda);
    if (closed) await packaged.dispose();
  } catch (e) { console.error(`好友封装助手网关登记失败：${e?.message ?? e}`); }
}
