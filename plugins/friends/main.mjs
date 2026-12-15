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
// - 模型分享（lib/model-share.mjs）：本机作网关 B 的模型桥 friends/model-share@1 的 `use` 流（好友请求单跳委托到持有机上原生接口或 model-router/source@1 目标的 friend-use），
//   与发现通知 friends/model-use-notice 的发出、撤回、列表（`models.announce|models.unannounce|models.list`），以及可分享的原生模型服务（`models.targets`）；
//   授权正本在持有机，好友页直调。
//   本机作好友机 D（lib/model-proxy.mjs）：同一条记录上给本机 model-router 的目录操作 `catalog` 与调用流 `call`，经好友通道转给网关 B。
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createAgentGateway } from './lib/agent-gateway.mjs';
import { createBorrowedQuota } from './lib/borrowed-quota.mjs';
import { createLending } from './lib/agent-lending.mjs';
import { createSessionRead, SHARE } from './lib/session-read.mjs';
import { createGateway } from './lib/gateway.mjs';
import { createGraphSync } from './lib/graph-sync.mjs';
import { createLendingRecord } from './lib/lending-record.mjs';
import { createModelProxy } from './lib/model-proxy.mjs';
import { MODEL_SHARE, createModelShare } from './lib/model-share.mjs';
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

// `*.lookup`：只读查回带 requestId 的写操作结果（lib/request-log.mjs），不看重试窗口。
const HOLDER_ACTIONS = ['grants.list', 'grants.grant', 'grants.restrict', 'grants.revoke', 'grants.lookup', 'ledger.list'];
const LENDING_ACTIONS = ['agents.list', 'agents.grant', 'agents.edit', 'agents.revoke', 'agents.lookup', 'agents.targets'];
const PACKET_ACTIONS = ['packets.list', 'packets.issue', 'packets.revoke', 'packets.lookup', 'packets.preview', 'packets.claim', 'packets.estimate', 'packets.sources',
  'packets.unresolved', 'packets.writeOff'];
const TARGET_KIND = 'remote-exec/machine@1';
let gateway = null, machineRecord = null, holder = null, caller = null, callerStart = null, callerDown = null, lending = null, agentGateway = null, lendingRecord = null, borrowedQuota = null;
let packetStore = null, settlement = null, packets = null, transit = null, graphSync = null;
const handles = [];

export async function activate(coda) {
  const dir = coda.plugin.state;
  gateway = createGateway(coda, dir);
  const sessionShares = createSessionRead(coda, gateway, { dir });
  const models = createModelShare(coda, { signNotice: gateway.signSessionRead, retractNotice: gateway.retractSessionRead, pages: gateway.pages });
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
    // 模型分享（正本在持有机的 coda/resource-grant@1）的发现通知：本机作网关发出、撤回、列出。
    'models.list': models.list,
    'models.announce': models.announce,
    'models.unannounce': models.unannounce,
    // 空间里可分享的原生模型服务（三种接口，不带地址与 Key），好友页的「模型」候选。
    'models.targets': models.targets,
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
  coda.views.register('friends', {
    open(view) {
      view.onMessage(async message => {
        const { type: name, rid, ...input } = message ?? {};
        if (!Object.hasOwn(shared, name) || typeof rid !== 'string') return;
        try { view.postMessage({ type: 'reply', rid, ok: true, value: await shared[name](input) }); }
        // `routed: false`：入口还没转到正本就拒了（如找不到持有机的好友桥），不是正本的业务答复。
        catch (e) { view.postMessage({ type: 'reply', rid, ok: false, error: String(e?.message ?? e), effects: e?.effects, ...(typeof e?.code === 'string' ? { code: e.code } : {}), ...(e?.routed === false ? { routed: false } : {}) }); }
      });
    },
  });
  for (const [name, fn] of Object.entries(gateway.policy)) handles.push(coda.self.handle(name, input => fn(input ?? {})));
  // 先挂上再 start：网关订阅 Accord 时给的第一次（ADDED）就是启动时写的那一次。
  machineRecord = createMachineRecord(coda);
  handles.push(gateway.onAccord(event => machineRecord.onAccord(event)));
  graphSync = createGraphSync(coda, { dir });
  const graphAccord = gateway.onAccord(event => graphSync?.onAccord(event));
  try {
    await graphSync.start();
    handles.push(graphAccord);
  } catch (e) {
    graphAccord.dispose();
    // 保留实例到 deactivate，以便重试撤回旧记录并在停用时取消重试。
    console.error(`好友事实同步没能启动：${e?.message ?? e}`);
  }
  await gateway.start();
  handles.push(await coda.stream(SHARE, 'share', sessionShares.incoming));
  const sharedRecord = await coda.put({ kind: SHARE, key: 'local' }, { spec: {} });
  handles.push(await coda.stream(SHARE, 'read', (request, ctx) => sessionShares.outgoing(sharedRecord.owner, request, ctx)));
  handles.push(await coda.stream(MODEL_SHARE, 'use', models.use));
  const modelProxy = createModelProxy(coda, { list: models.list, owner: (await models.start()).owner });
  handles.push(await coda.handle(MODEL_SHARE, 'catalog', modelProxy.catalog));
  handles.push(await coda.stream(MODEL_SHARE, 'call', modelProxy.call));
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
}

export function deactivate() {
  graphSync?.stop();
  graphSync = null;
  transit?.stop();
  transit = null;
  settlement?.stop();
  settlement = packets = null;
  borrowedQuota?.close();
  borrowedQuota = null;
  lendingRecord?.stop();
  lendingRecord = null;
  agentGateway?.stop();
  agentGateway = null;
  lending?.stop();
  lending = null;
  packetStore?.close();
  packetStore = null;
  caller?.stop();
  caller = null;
  callerStart = callerDown = null;
  holder?.stop();
  holder = null;
  gateway?.stop();
  gateway = null;
  machineRecord?.stop();
  machineRecord = null;
  for (const handle of handles.splice(0)) handle?.dispose?.();
}
