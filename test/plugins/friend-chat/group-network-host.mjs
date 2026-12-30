// 群同步的多端测试宿主：每一端是一台装了 friend-chat 的机器（../../helpers/mock-coda.mjs 的内存 coda，跑 group-engine.mjs），
// 各有自己的状态目录、个人根钥匙、机器钥匙与 24h 证书（真实 Ed25519 签名，到期时刻可各设），共用一个可推进的时钟。
// 这里替主仓模拟 coda/accord@1 Level 35：`sign`（个人身份代签，证书不在有效期即 invalid_state）、`verify`（纯验签，只验本插件保留种类）、
// `block`/`unblock` 与 `status.blocked`（拉黑的通道 bound: false、machine: null，拉黑即断它打进来的流），
// `publish`（这里只收群同步名片：机器钥匙签、公开）与 `records`（好友看得到对方机器钥匙签的名片，拉黑了就看不到），
// 以及好友流：`openStream` 拨 accord `local` 的 `friend` 流，到对端的 `coda.stream` 处理函数，`ctx.caller.friend` 取自绑定
// （对端个人证书过期时 `author: null`，`machine`、`bindingAuthor` 照给），中止或断网时两头一起断。
// 每台后端的记录 ID 照宿主那样由（后端 ID、插件、种类、key）派生，各不相同；拨的记录 ID 不是对端那条就 404。
// 测试可给一端设 `gate(sent, signal)`：打进来的每条流先等它；它给出 Response 就替处理函数作答（模拟对端挂起或拒收）。
// 一端的 `certified` 为 false 时，它在好友表里是裸机器钥匙好友（`certified: false`）。
// 群内加好友另模拟 Level 39 的 `accept`（凭 `sealInvite` 发出的一次性口令接入签发人的通道，`linkId` 已被别的通道占用即 conflict）与
// `handshake`（签发人离线即 peer_offline，互认成功即两端成为好友），`faults` 里排着的错误依次让下一次 accept / handshake / sign 失败（排 null 表示这次放行）。
// 接入过的通道在本端好友表里叫 `link:<linkId>`，经它也拨得通；`bindings` 按好友名覆写本端好友表里那条的字段（如另一台 machine），
// `extraFriends` 是额外的好友条目（如同一个人另一台机器的通道）。
// 每端另有本机的 coda/machine@1 记录（ID 即 `machineId`），`sealInvite` 照主仓 SpaceDirectory 把它写进邀请 header 的 issuerMachine，
// 邀请期限照 SpaceDirectory.friendInvitation 从审批时刻起算 24 小时；`renew(hours)` 给本端换一张从此刻起算的新证书。
// 群内多跳隧道另模拟 Level 43 的 `serveTunnel` / `openTunnel`（见 openTunnel）：源与终点须持有效 24h 证书，严格逐跳推进：到了一跳先核对
// 来路的直连好友绑定（中继证书过期照样按绑定放行），中间跳再问它登记的 `relay`，放行了才拨下一跳；终点只拿端到端源身份问 `authorize`，
// 放行后给一对半关闭双工流；`net.failEdge(a, b)` 让 a—b 这条边（好友绑定与邻居快照都不动）传输拨号失败，回 next_unavailable 与精确的 edge；
// 中继交回的任期信号、拉黑、断网、解除好友、停机、经过的中继或终点撤回 `serveTunnel` 登记都立即强拆经过的隧道（两端收到 interrupted 错误，
// 不是正常 EOF）；这些在拨号途中（等中继、等 authorize）发生的，拨号直接失败、不调 handle。
// `net.wire` 是传输钩子（延迟、篡改、提前结束或截断），`net.tunnels` 记每次拨号与结果，各端 `tunnelSeen` 记 relay / authorize / handle 的调用。
// 发送附件另模拟宿主的上传：`node.upload({ name, bytes, preview?, …展示信息 })` 照宿主放成 `<目录>/<id>/<name>` 与旁边的 `<id>.preview.jpg`，给上传 ID，
// `coda.protocols.upload(id)` 读回它；单聊消息的 `publish` 进账本并告诉收件的好友，`faults.publish` 里排着的 `{ error, lands? }` 依次让下一次失败
// （`lands` 为真时记录已经发出去了才失败）。
// 每次拨号另有只供测试诊断的 `events`：两端各自的写入、结束写半边、读到 EOF、销毁与隧道强拆，按发生顺序记。
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign as edSign, verify as edVerify } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Duplex } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SESSION_PROTOCOL } from '@coda-console/protocol/protocol';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { EVENT_KIND } from '../../../plugins/friend-chat/lib/envelope.mjs';
import { GROUP_EVENT_KIND, canonicalJson, eventId } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { sealFriendInviteEnvelope } from '../../../plugins/friend-chat/lib/group-seal.mjs';
import { CARRY_KIND } from '../../../plugins/friend-chat/lib/group-carry.mjs';
import { GROUP_SYNC } from '../../../plugins/friend-chat/lib/group-constants.mjs';
import { ENDPOINT_KIND, startGroupEngine } from '../../../plugins/friend-chat/lib/group-engine.mjs';
import { startService } from '../../../plugins/friend-chat/lib/service.mjs';
import { manualClock, SESSION, START } from './host.mjs';
import { MAX_ROUTE_EDGES } from '../../../plugins/friend-chat/lib/group-routing.mjs';

export const ACCORD = 'coda/accord@1', SCOPE = 'coda-tailnet/test', HOUR = 3_600_000;
const SKEW = 300_000, MACHINE = 'coda/machine@1', SHARED = new Set([MACHINE, GROUP_SYNC]);
const manifest = JSON.parse(await readFile(new URL('../../../plugins/friend-chat/package.json', import.meta.url), 'utf8'));
const RESERVED = new Set(manifest.contributes.reservedAccordKinds);

const fail = (code, message, effects = 'none') => Object.assign(new Error(message), { code, effects });
/** 一把 Ed25519 钥匙；给了 `seed` 就由它定死（固定样本用），否则随机。 */
export function keypair(seed) {
  const privateKey = seed === undefined ? generateKeyPairSync('ed25519').privateKey
    : createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), createHash('sha256').update(seed).digest()]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey);
  return { key: `ed25519:${Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex')}`, privateKey };
}
const publicOf = key => createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(key.slice(8), 'hex').toString('base64url') }, format: 'jwk' });
const signText = (privateKey, text) => edSign(null, Buffer.from(text), privateKey).toString('base64url');
function checks(key, text, sig) {
  try { return edVerify(null, Buffer.from(text), publicOf(key), Buffer.from(sig, 'base64url')); } catch { return false; }
}
const signedPart = ({ author, kind, id, version, body, cert }) => canonicalJson({ author, kind, id, version, body, ...(cert ? { cert } : {}) });
// 宿主派生记录 ID 的写法（UUID 形状）。
function derivedId(...parts) {
  const b = createHash('sha256').update(JSON.stringify(parts)).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50; b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** 等待条件，3 秒只作为测试失败的期限。 */
export async function until(check, what = '条件成立') {
  const deadline = performance.now() + 3000;
  do {
    if (await check()) return;
    await nextTurn();
  } while (performance.now() < deadline);
  assert.fail(`等不到：${what}`);
}

/** 一张网：`node()` 起一端，`befriend()` 互加好友，`offline()`/`online()` 断网与恢复，`pipes()` 数两端之间还开着的流。 */
export function groupNetwork(t, { clock = manualClock() } = {}) {
  const nodes = new Map(), pipes = new Set(), log = [], cards = new Map(), tokens = new Map();
  // events：好友单聊的 friend-chat/event 记录（账本），本端看得到作者是它或在 audience 里的。
  // tunnels：每次隧道拨号 `{ id, from, route（各跳名字）, result（'ok' 或错误码）, edge?, trace, events }`；active：还开着的隧道。
  // trace 是经 `net.wire` 送达对端的数据与 FIN；events 是诊断用的两端动作：`[role, 'write', 字节]`、`[role, 'end']`（结束写半边）、
  // `[role, 'eof']`（读到 EOF）、`[role, 'destroy', 错误码或 null]`、`['cut', 错误码]`。
  const net = { clock, nodes, log, cards, events: [], carries: new Map(), tunnels: [], active: new Set(), wire: null };
  // 注入了传输故障的边（两端名字排序后用 `\0` 连接）。
  const failedEdges = new Set(), pairKey = (a, b) => [a.name, b.name].sort().join('\0');
  const certActive = node => node.root !== null && clock.now() >= node.cert.from && clock.now() <= node.cert.until;
  const blocks = (node, other) => node.blocked.has(other.root) || node.blocked.has(other.machine);
  const cutPipes = test => { for (const pipe of [...pipes]) if (test(pipe)) pipe.ctrl.abort(fail('interrupted', '连接断了', 'unknown')); };

  // 本端到 other 的通道：接入过就是 `link:<linkId>`，否则 `link:<名字>`。
  const channelOf = (node, other) => `link:${[...node.links].find(([, peer]) => peer === other)?.[0] ?? other.name}`;
  function entry(node) {
    return { kind: ACCORD, id: 'local', local: true, spec: { author: node.root ?? node.machine },
      status: {
        ...(node.root ? { certificate: { key: node.machine, root: node.root, active: certActive(node), from: node.cert.from, until: node.cert.until } } : {}),
        friends: [...node.friends].map(name => nodes.get(name)).map(other => (blocks(node, other)
          ? { node: channelOf(node, other), mode: 'link', scope: SCOPE, author: other.root, bound: false, machine: null, certified: true }
          : { node: channelOf(node, other), mode: 'link', scope: SCOPE, author: other.root, bound: certActive(other), machine: other.machine, certified: other.certified,
            ...node.bindings.get(other.name) })).concat(structuredClone(node.extraFriends)),
        networkRemovals: [],
        blocked: [...node.blocked].map(([author, since]) => ({ author, since })),
      } };
  }
  // 监听返回的 Promise（引擎把这次 Accord 变化对齐完才落定）记在 `node.told`，`node.settled()` 等它们落定。
  const notify = node => {
    for (const listener of [...node.listeners]) {
      const told = Promise.resolve(listener({ type: 'MODIFIED', id: 'local', entry: entry(node) }));
      node.told.add(told);
      told.then(() => node.told.delete(told), () => node.told.delete(told));
    }
  };

  const siblingsOf = node => [...nodes.values()].filter(one => one !== node && one.space === node.space && one.host);
  const tellSiblings = (node, kind) => { for (const other of siblingsOf(node)) for (const one of [...other.shared]) if (one.kind === kind) Promise.resolve(one.listener({ type: 'MODIFIED' })).catch(() => {}); };

  function verify(node, { record, checkCertNow }) {
    if (!RESERVED.has(record?.kind)) throw fail('forbidden', `种类 ${record?.kind} 不是插件 friend-chat 声明保留的，不能验`);
    const { author, kind, id, version, body, sig, cert } = record;
    if (typeof author !== 'string' || typeof sig !== 'string' || !Number.isSafeInteger(version)) return { ok: false, reason: '结构不合法' };
    if (cert) {
      if (!checks(author, canonicalJson({ key: cert.key, from: cert.from, until: cert.until }), cert.sig)) return { ok: false, reason: '证书签名不对' };
      if (version < cert.from || version > cert.until) return { ok: false, reason: '版本不在证书有效期内' };
      // 同主仓 verifyRecord：此刻有效按 300 秒容差算。
      if (checkCertNow && (clock.now() < cert.from - SKEW || clock.now() > cert.until + SKEW)) return { ok: false, reason: '证书此刻无效' };
    }
    const signer = cert ? cert.key : author;
    if (!checks(signer, signedPart(record), sig)) return { ok: false, reason: '签名不对' };
    return { ok: true, author, signer, certified: Boolean(cert), kind, id, version };
  }

  function sign(node, input) {
    node.signs.push(structuredClone(input));
    const fault = node.faults.sign.shift();
    if (fault) throw fault;
    if (!RESERVED.has(input.kind)) throw fail('forbidden', '不是本插件保留的种类');
    if (input.signer !== undefined) throw fail('invalid_input', '测试宿主不该收到 signer');
    if (input.expectAuthor !== node.root) throw fail('invalid_state', '预期作者不是本机个人身份');
    if (!certActive(node)) throw fail('invalid_state', '本机签名证书已过期');
    const cert = { key: node.machine, from: node.cert.from, until: node.cert.until, sig: node.cert.sig };
    const record = { author: node.root, kind: input.kind, id: input.id, version: input.version ?? Math.max(clock.now(), cert.from), body: structuredClone(input.body), cert };
    if (record.version < cert.from || record.version > cert.until) throw fail('invalid_state', 'version 不在代签证书有效期内');
    return { record: { ...record, sig: signText(node.keys.machine.privateKey, signedPart(record)) } };
  }

  // 群同步名片：机器钥匙署名、公开；发布后告诉它的好友（目录同步过去，Accord 变了）。
  function publish(node, input) {
    node.publishes.push(structuredClone(input));
    if (input.kind === EVENT_KIND) return publishMessage(node, input);
    if (input.kind === CARRY_KIND) return publishCarry(node, input);
    if (node.holdCard) throw fail('unavailable', '测试里暂不发名片');
    assert.deepEqual([input.kind, input.id, input.signer, input.audience], [ENDPOINT_KIND, 'local', 'machine', ['public']]);
    cards.set(node.name, { author: node.machine, kind: input.kind, id: input.id, version: clock.now(), body: structuredClone(input.body) });
    for (const name of node.friends) notify(nodes.get(name));
    notify(node);
    return { author: node.machine, kind: input.kind, id: input.id, version: clock.now(), audience: input.audience };
  }
  // 单聊消息：个人身份签发，进账本，作者与收件的好友都看得到。
  function publishMessage(node, { kind, id, body, audience, expectAuthor }) {
    assert.equal(expectAuthor, node.root);
    const fault = node.faults.publish.shift();
    if (fault && !fault.lands) throw fault.error;
    const version = clock.now() + net.events.length;
    net.events.push({ kind, author: node.root, id, version, body: structuredClone(body), audience: [...audience] });
    for (const one of nodes.values()) if (one.root === node.root || audience.includes(one.root)) notify(one);
    if (fault) throw fault.error;
    return { author: node.root, kind, id, version, audience };
  }
  // 搬运记录：受众为空，只有同一个人的机器看得到；目录同步过去时那台要在线。
  function publishCarry(node, { kind, id, body, audience, expectAuthor }) {
    assert.deepEqual([expectAuthor, audience], [node.root, []]);
    if (!certActive(node)) throw fail('invalid_state', '代签证书已过期');
    const record = { kind, author: node.root, id, version: clock.now(), body: structuredClone(body) };
    net.carries.set(`${node.root}\n${id}`, { record, from: node });
    for (const one of nodes.values()) if (one.root === node.root) notify(one);
    return { author: node.root, kind, id, version: record.version, audience: [] };
  }
  // 本机读得到的名片：自己的，和没被拉黑的好友的。
  function records(node, { kind, author, id, limit = 200, cursor }) {
    if (kind === CARRY_KIND) {
      // 照宿主：新的在前，一页 `limit` 条，`cursor` 从上一页接着给。
      const all = [...net.carries.values()].filter(({ record, from }) => record.author === author && author === node.root && (from === node || (from.online && node.online))).map(({ record }) => record)
        .sort((x, y) => y.version - x.version || (x.id < y.id ? -1 : 1)), start = Number(cursor ?? 0), end = start + limit;
      return { records: structuredClone(all.slice(start, end)), truncated: end < all.length, ...(end < all.length ? { nextCursor: String(end) } : {}) };
    }
    if (kind === EVENT_KIND) return { records: net.events.filter(record => (!author || record.author === author) && (!id || record.id === id) && (record.author === node.root || record.audience?.includes(node.root))).map(record => structuredClone(record)), truncated: false };
    const found = [...cards].filter(([name, card]) => card.kind === kind && card.author === author && card.id === id
      && (name === node.name || (node.friends.has(name) && !blocks(node, nodes.get(name))))).map(([, card]) => structuredClone(card));
    return { records: found, truncated: false };
  }

  // C 端凭邀请接入签发人的通道：口令须是签发人发出的、发给预期作者的、没过期的；同一 linkId 已接到别处即 conflict。
  function accept(node, input) {
    node.accepts.push(structuredClone(input));
    const fault = node.faults.accept.shift();
    if (fault) throw fault;
    const issuer = tokens.get(input.bindingToken);
    if (!issuer || issuer.root !== input.expectedAuthor || input.inviteExpires <= clock.now() || input.scope !== SCOPE) throw fail('invalid_input', '邀请无效');
    const linked = node.links.get(input.linkId);
    if (linked && linked !== issuer) throw fail('conflict', `通道 ${input.linkId} 已接到别处`);
    node.links.set(input.linkId, issuer);
    return { node: `link:${input.linkId}` };
  }
  function handshake(node, input) {
    node.handshakes.push(structuredClone(input));
    const fault = node.faults.handshake.shift();
    if (fault) throw fault;
    const issuer = node.links.get(input.node.slice('link:'.length));
    if (!issuer) throw fail('not_found', '没有这条通道');
    if (!issuer.online || !issuer.engine) throw fail('peer_offline', '对方不在线');
    if (issuer.root !== input.expectedAuthor) throw fail('forbidden', '互认出的不是预期作者');
    net.befriend(node, issuer);
    return { node: input.node, author: issuer.root, peerNode: input.peerNode };
  }

  function setBlocked(node, author, on) {
    if (on && !node.blocked.has(author)) node.blocked.set(author, clock.now());
    if (!on) node.blocked.delete(author);
    // 宿主拉黑即断：被拉黑的一方打进本机的流立刻断开。
    if (on) cutPipes(pipe => pipe.to === node && (pipe.from.root === author || pipe.from.machine === author));
    // 隧道同样即断：路径经过本机、且路径上有被拉黑的一方的，全部强拆。
    if (on) cutTunnels(tunnel => tunnel.path.includes(node) && tunnel.path.some(one => one.root === author || one.machine === author));
    notify(node);
    return on ? { ok: true, author, since: node.blocked.get(author) } : { ok: true, author };
  }

  // `from` 经好友通道开 `to` 的记录的流；对端处理函数的 ctx.caller.friend 取自 `from` 的绑定。
  async function openStream(from, ref, name, { suffix, search, body, method, headers, signal } = {}) {
    assert.deepEqual([ref, name], [{ kind: ACCORD, id: 'local' }, 'friend']);
    const [channel, scope, kind, id, streams, stream] = suffix.slice(1).split('/').map(decodeURIComponent);
    assert.equal(streams, 'streams');
    const to = from.links.get(channel.slice('link:'.length)) ?? nodes.get(channel.slice('link:'.length));
    if (!from.online) throw fail('service_unavailable', '本机还没连上网络');
    if (!to || !from.friends.has(to.name) || scope !== SCOPE || blocks(from, to)) throw fail('not_found', '没有这位好友');
    if (!to.online || !to.engine) throw fail('peer_offline', '好友不在线');
    if (!to.friends.has(from.name) || blocks(to, from) || kind !== GROUP_SYNC || id !== to.syncRecordId) throw fail('not_found', '接口不存在');
    const ctrl = new AbortController(), pipe = { from, to, ctrl };
    signal?.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true });
    const request = new Request(`http://stream/${search ?? ''}`, { method: method ?? (body === undefined ? 'GET' : 'POST'), body, headers, duplex: 'half', signal: ctrl.signal });
    const friend = { author: certActive(from) ? from.root : null, machine: from.machine, bindingAuthor: from.root, channel: `link:${from.name}`, scope: SCOPE };
    const sent = { from: from.name, to: to.name, id, stream, method: request.method, body: typeof body === 'string' ? JSON.parse(body) : undefined, ...friend };
    log.push(sent);
    pipes.add(pipe);
    let response;
    try {
      const handling = (async () => (await to.gate?.(sent, request.signal)) ?? to.host.stream({ kind, id }, stream, request, { caller: { friend } }))();
      to.handling.add(handling);
      handling.catch(() => {}).finally(() => to.handling.delete(handling));
      response = await handling;
    } catch (e) { pipes.delete(pipe); throw e; }
    sent.status = response.status;
    const { readable, writable } = new TransformStream();
    (response.body ? response.body.pipeTo(writable, { signal: ctrl.signal }) : writable.close()).catch(() => {}).finally(() => pipes.delete(pipe));
    return new Response(response.body ? readable : null, { status: response.status, headers: response.headers });
  }

  // ---- 群内多跳隧道（Level 43）--------------------------------------------------------------------------------------------
  const cutTunnels = test => { for (const tunnel of [...net.active]) if (test(tunnel)) tunnel.cut(fail('interrupted', '隧道断了', 'unknown')); };
  // `from` 到 `to` 这一跳：两端都在线、引擎在跑，彼此是好友、没拉黑，且各自好友表里对对方的绑定按（作者, 机器）精确对上、不冲突。
  // 绑定看 `bindingAuthor ?? author`，不看对方证书此刻是否有效（中继证书过期照样放行）。
  function bound(node, other) {
    return entry(node).status.friends.some(f => (f.bindingAuthor ?? f.author) === other.root && f.machine === other.machine && f.conflict !== true);
  }
  const linked = (a, b) => a.online && b.online && a.engine && b.engine && a.friends.has(b.name) && b.friends.has(a.name)
    && !blocks(a, b) && !blocks(b, a) && bound(a, b) && bound(b, a);
  const nodeOf = hop => [...nodes.values()].find(one => one.root === hop?.author && one.machine === hop?.machine);
  const pinnedOf = node => ({ author: node.root, machine: node.machine });

  // 一对支持半关闭的双工流：`end()` 只关自己的写半边（对端读到 EOF、照样能回写）；数据与结束经 `net.wire` 过一道，按序送达。
  // 任一端在没读完、写完时被 destroy，或隧道被强拆，另一端收到 interrupted 错误（已读完且结束已送达的一端只关不报错）；两端都正常读完写完才算干净关闭。
  // 给 `{ source, target }`，并装上 `tunnel.done(role)`（这一端已读完、结束已送达）。
  function tunnelPair(tunnel) {
    const offsets = { source: 0, target: 0 }, ended = { source: false, target: false };
    const closed = new Promise(resolve => tunnel.ctrl.signal.addEventListener('abort', () => resolve(null), { once: true }));
    let clean = 0;
    const sides = {};
    async function carry(from, chunk) {
      const to = sides[from === 'source' ? 'target' : 'source'];
      if (tunnel.ctrl.signal.aborted || ended[from]) return;
      if (chunk === null) {
        ended[from] = true;
        tunnel.trace.push([from, 'fin']);
        to.push(null);
        return;
      }
      const offset = offsets[from];
      offsets[from] += chunk.length;
      const data = net.wire ? await Promise.race([net.wire({ tunnel, from, offset, chunk }), closed]) : chunk;
      if (tunnel.ctrl.signal.aborted || ended[from]) return;
      if (data === 'cut') { tunnel.cut(fail('interrupted', '隧道断了', 'unknown')); return; }
      if (data === 'fin') { carry(from, null); return; }
      tunnel.trace.push([from, 'data', data.length]);
      to.push(data);
    }
    for (const role of ['source', 'target']) {
      sides[role] = new Duplex({
        allowHalfOpen: true,
        read() {},
        write(chunk, encoding, callback) { tunnel.events.push([role, 'write', chunk.length]); carry(role, chunk).then(() => callback(), callback); },
        final(callback) { tunnel.events.push([role, 'end']); carry(role, null).then(() => callback(), callback); },
        destroy(error, callback) {
          tunnel.events.push([role, 'destroy', error ? error.code ?? error.message : null]);
          const side = sides[role];
          if (!error && side.readableEnded && side.writableFinished) {
            if (++clean === 2) net.active.delete(tunnel);
          } else tunnel.cut(fail('interrupted', '对端断开了隧道', 'unknown'));
          callback(error);
        },
      });
      sides[role].once('end', () => tunnel.events.push([role, 'eof']));
    }
    tunnel.done = role => sides[role].readableEnded && ended[role];
    return sides;
  }

  /**
   * `from` 拨隧道：`route` 是 `[hop1, …, target]`（各为 `{ author, machine }`），`endpoint` 是 `{ plugin, name }`，多跳须带 `policy`。
   * 严格逐跳推进：拨到第 i 跳时，前一跳到它的边不通（见 linked，或被 failEdge 注入了传输故障）给 `next_unavailable`（`edge` 是 i - 1，从 0 起算）；
   * 到了这一跳，它拉黑了路上已有的人（或被拉黑）给 denied；中间跳再问它的 `relay(opening, { signal })`，拒绝或没登记给 denied，放行了才拨下一跳。
   * 终点证书无效或 `authorize(peer)` 不是 true 给 denied，端点没登记给 endpoint_unavailable。以上都是 `effects: 'none'`。
   * `skipRelays` 为真时不问中继（测试模拟绕过中继策略直通终点），边照样逐跳核对。
   * 隧道从拨号一开始就登记在 `net.active`（`regs` 是经手的中继与终点的 `serveTunnel` 登记）：取消 `signal`、拉黑、撤销与撤回登记随时强拆它；
   * 每次等完中继、authorize 都复查，已失效就拒绝（取消给 aborted，其余给 denied），不调 handle、不交出流。
   */
  async function openTunnel(from, { route, endpoint, policy, context, signal } = {}, { skipRelays = false } = {}) {
    const record = { id: `tun-${randomUUID()}`, from: from.name, route: (route ?? []).map(hop => nodeOf(hop)?.name ?? '?'), trace: [], events: [] };
    net.tunnels.push(record);
    const refuse = (code, message, extra = {}) => { Object.assign(record, { result: code }, extra); return Object.assign(fail(code, message), extra); };
    if (!Array.isArray(route) || !route.length || route.length > MAX_ROUTE_EDGES || (route.length > 1 && typeof policy !== 'string')
      || typeof endpoint?.plugin !== 'string' || typeof endpoint?.name !== 'string') throw refuse('invalid_opening', '隧道请求不合法');
    if (!certActive(from)) throw refuse('no_cert', '本机个人证书无效');
    if (!from.online || !from.engine) throw refuse('service_unavailable', '本机还没连上网络');
    const hopOf = hop => ({ author: hop?.author, machine: hop?.machine });
    const source = pinnedOf(from), target = hopOf(route.at(-1)), path = [from], ctrl = new AbortController();
    const tunnel = { id: record.id, path, ctrl, trace: record.trace, events: record.events, regs: new Set(), sides: null };
    tunnel.cut = error => {
      if (ctrl.signal.aborted) return;
      tunnel.events.push(['cut', error?.code ?? error?.message]);
      ctrl.abort(error);
      net.active.delete(tunnel);
      for (const [role, side] of Object.entries(tunnel.sides ?? {})) if (!side.destroyed) side.destroy(tunnel.done(role) ? undefined : error);
    };
    const revokeOn = one => {
      if (one.aborted) tunnel.cut(fail('interrupted', '隧道被撤销', 'unknown'));
      else one.addEventListener('abort', () => tunnel.cut(fail('interrupted', '隧道被撤销', 'unknown')), { once: true });
    };
    // 等完一步后：拨号方取消了给 aborted；被强拆（拉黑、撤销、撤回登记、断边）或路径上出现拉黑给 denied。
    const recheck = () => {
      if (signal?.aborted) throw refuse('aborted', '拨号已取消');
      if (ctrl.signal.aborted || path.some(node => path.some(one => blocks(node, one)))) throw refuse('denied', '拨号途中被撤销');
    };
    net.active.add(tunnel);
    // 开通阶段：拒绝或回调同步抛错、返回 rejected Promise，都先清掉在途隧道，再原样抛出。
    let peer, served, end;
    try {
      if (signal) revokeOn(signal);
      recheck();
      for (let hop = 1; hop <= route.length; hop++) {
        // 前一跳拨向这一跳：传输不通（下线、没互为好友或绑定对不上、注入的断边）。
        const prev = path.at(-1), here = nodeOf(route[hop - 1]);
        if (!here || path.includes(here) || !linked(prev, here) || failedEdges.has(pairKey(prev, here))) throw refuse('next_unavailable', '这一跳不通', { edge: hop - 1 });
        path.push(here);
        // 到了这一跳：它不放行它拉黑了的人，路上已有的人拉黑了它也不行。
        if (path.some(one => blocks(here, one) || blocks(one, here))) throw refuse('denied', '对方拒绝');
        if (hop === route.length || skipRelays) continue;
        const opening = { tunnelId: record.id, source, target: structuredClone(target), prevHop: pinnedOf(prev), nextHop: hopOf(route[hop]),
          route: [source, ...route.map(hopOf)], hopIndex: hop, endpoint: structuredClone(endpoint), ...(policy === undefined ? {} : { policy }), ...(context === undefined ? {} : { context }) };
        here.tunnelSeen.relay.push(opening);
        if (!here.tunnel?.relay) throw refuse('denied', '中继不放行');
        tunnel.regs.add(here.tunnelReg);
        const decision = await here.tunnel.relay(opening, { signal: ctrl.signal });
        if (decision?.signal) revokeOn(decision.signal);
        recheck();
        if (decision !== true && decision?.allow !== true) throw refuse('denied', '中继不放行');
      }
      end = path.at(-1);
      served = end.tunnel?.endpoints?.[endpoint.name];
      if (!certActive(end)) throw refuse('denied', '对方个人证书无效');
      if (endpoint.plugin !== 'friend-chat' || !served) throw refuse('endpoint_unavailable', '对方没有这个端点');
      // 终点只看端到端的源身份，不含中继。
      peer = { author: source.author, machine: source.machine, endpoint: endpoint.name, ...(policy === undefined ? {} : { policy }), ...(context === undefined ? {} : { context }),
        tunnelId: record.id };
      end.tunnelSeen.authorize.push(structuredClone(peer));
      tunnel.regs.add(end.tunnelReg);
      const allowed = await served.authorize(structuredClone(peer), { signal: ctrl.signal });
      recheck();
      if (allowed !== true) throw refuse('denied', '对方拒绝');
    } catch (error) {
      tunnel.cut(error);
      throw error;
    }

    const sides = tunnel.sides = tunnelPair(tunnel);
    record.result = 'ok';
    end.tunnelSeen.handle.push(structuredClone(peer));
    Promise.resolve(served.handle(structuredClone(peer), sides.target, { signal: ctrl.signal })).catch(error => tunnel.cut(error));
    return sides.source;
  }

  /**
   * 起一端：`name`，个人证书 `certHours` 小时后到期；`sessions` 为真时一并起好友对话服务（coda/session@1 投影，群由引擎供给）；
   * `lib` 是这一端装的插件（`{ startGroupEngine, startService }`，缺省本版；旧版的见 old-modules.mjs），停下后改 `node.lib` 再起就是升级或退回；
   * 给了 `sameRoot`（另一端）就是同一空间里同一个人的另一台机器（共用个人根钥匙，机器钥匙各自的）；给了 `seed`，两把钥匙由 `<seed>/root`、`<seed>/machine` 定死。
   */
  net.node = async (name, { certHours = 48, holdCard = false, sessions = false, settings, records: elsewhere = [], sameRoot, seed, lib = { startGroupEngine, startService } } = {}) => {
    const keys = { root: sameRoot ? sameRoot.keys.root : keypair(seed && `${seed}/root`), machine: keypair(seed && `${seed}/machine`) };
    const cert = { from: START, until: START + certHours * HOUR };
    cert.sig = signText(keys.root.privateKey, canonicalJson({ key: keys.machine.key, from: cert.from, until: cert.until }));
    const node = { name, keys, root: keys.root.key, machine: keys.machine.key, cert, space: sameRoot?.space ?? name, friends: new Set(), shared: new Set(), blocked: new Map(), listeners: new Set(),
      signs: [], publishes: [], accepts: [], handshakes: [], calls: [], tunnelSeen: { relay: [], authorize: [], handle: [] }, links: new Map(), bindings: new Map(), extraFriends: [], faults: { accept: [], handshake: [], sign: [], publish: [] }, uploads: new Map(), holdCard, certified: true, online: true, handling: new Set(), told: new Set(), engine: null, dir: await mkdtemp(join(tmpdir(), `friend-chat-group-${name}-`)) };
    // 这台后端：自己的后端 ID，记录 ID 由它派生。
    node.syncRecordId = derivedId(`backend:${randomUUID()}`, 'friend-chat', GROUP_SYNC, 'local');
    node.machineId = randomUUID();
    // `records`：宿主里别处已有的记录，可以按本端的钥匙现算（给函数）。
    node.lib = lib;
    node.host = createMockCoda({ plugin: { id: 'friend-chat', state: node.dir, protocols: [...manifest.contributes.protocols, ...(sessions ? [SESSION_PROTOCOL] : [])] }, settings,
      records: [{ kind: 'coda/machine@1', id: node.machineId, owner: TEST_OWNER, spec: { name } }, ...(typeof elsewhere === 'function' ? elsewhere(node) : elsewhere)] });
    node.handlers = new Map();
    const coda = {
      ...node.host.coda,
      handle(kind, operation, fn) { node.handlers.set(operation, fn); return node.host.coda.handle(kind, operation, fn); },
      pointer: (service, path, extra) => ({ owner: TEST_OWNER, path: `plugins/friend-chat/services/${service}/${path}`, ...extra }),
      get: ref => (ref.kind === ACCORD ? Promise.resolve(entry(node)) : node.host.coda.get(ref)),
      // 宿主给的记录 ID 是这台后端派生的。
      async put(ref, value) {
        const written = await node.host.coda.put(ref, value);
        if (ref.kind === GROUP_SYNC) tellSiblings(node, GROUP_SYNC);
        return ref.kind === GROUP_SYNC ? { ...written, id: node.syncRecordId } : written;
      },
      // 空间目录：机器记录与群同步记录另看得到同一个人别的机器的，离线的带 `offline`。
      async list(kind, filter) {
        const own = await node.host.coda.list(kind, filter);
        if (!SHARED.has(kind) || filter?.scope === 'local') return own;
        const seen = own.map(one => (one.local ? { ...one, owner: node.machineId } : one));
        for (const other of siblingsOf(node)) for (const one of await other.host.coda.list(kind, { scope: 'local' })) {
          seen.push({ ...one, key: undefined, local: false, owner: other.machineId, status: { ...one.status, ...(kind === MACHINE ? { offline: !other.online } : {}) } });
        }
        return seen;
      },
      async watch(kind, listener, filter) {
        if (SHARED.has(kind)) {
          const mine = await node.host.coda.watch(kind, listener, filter), one = { kind, listener };
          node.shared.add(one);
          return { dispose() { node.shared.delete(one); mine.dispose(); } };
        }
        if (kind !== ACCORD) return node.host.coda.watch(kind, listener, filter);
        node.listeners.add(listener);
        listener({ type: 'ADDED', id: 'local', entry: entry(node) });
        return { dispose: () => node.listeners.delete(listener) };
      },
      async query(ref, operation, input) {
        assert.deepEqual(ref, { kind: ACCORD, id: 'local' });
        if (operation === 'records' && input.kind === EVENT_KIND && node.queryFault) throw node.queryFault;
        // `holdQuery`：名片查询卡在这个 promise 上，`held` 数已经卡住的查询。
        if (operation === 'records' && input.kind === ENDPOINT_KIND && node.holdQuery) { node.held = (node.held ?? 0) + 1; await node.holdQuery; }
        if (operation === 'records') return records(node, input);
        assert.equal(operation, 'verify');
        return verify(node, structuredClone(input));
      },
      async call(ref, operation, input) {
        assert.deepEqual(ref, { kind: ACCORD, id: 'local' });
        if (operation === 'sign') return sign(node, input);
        if (operation === 'publish') return publish(node, input);
        if (operation === 'block' || operation === 'unblock') return setBlocked(node, input.author, operation === 'block');
        node.calls.push(operation);
        if (operation === 'accept') return accept(node, input);
        if (operation === 'handshake') return handshake(node, input);
        throw fail('not_found', `测试宿主没有 ${operation}`);
      },
      openStream: (...args) => openStream(node, ...args),
      protocols: { upload: async id => { if (!node.uploads.has(id)) throw fail('not_found', '附件不存在或已清理', 'unknown'); return structuredClone(node.uploads.get(id)); } },
      // 群内多跳隧道（Level 43）：本端登记的中继策略与端点记在 `node.tunnel`，登记句柄记在 `node.tunnelReg`；
      // 撤回登记即强拆经它放行的中继转运与它在服务的端点交换（拨号途中的也一样）。
      async serveTunnel(handlers) {
        const reg = {
          async dispose() {
            if (node.tunnelReg === reg) { node.tunnel = null; node.tunnelReg = null; }
            cutTunnels(tunnel => tunnel.regs.has(reg));
          },
        };
        node.tunnel = handlers;
        node.tunnelReg = reg;
        return reg;
      },
      openTunnel: options => openTunnel(node, options),
    };
    node.coda = coda;
    // 本机换绑一个新的个人身份（同一台机器、证书时段不变），不通知监听：测试自己决定何时让引擎看到。
    node.renew = hours => {
      cert.until = clock.now() + hours * HOUR;
      cert.sig = signText(node.keys.root.privateKey, canonicalJson({ key: node.machine, from: cert.from, until: cert.until }));
      notify(node);
    };
    // 给了 `root`（之前的 `keys.root`）就换回那个身份。
    node.rebind = (root = keypair()) => {
      node.keys.root = root;
      node.root = node.keys.root.key;
      cert.sig = signText(node.keys.root.privateKey, canonicalJson({ key: node.machine, from: cert.from, until: cert.until }));
    };
    // 只给测试用：等到至今每次 Accord 通知，本端引擎都处理完（身份切换、对齐、隧道任期都已落定；成败都不抛出）。
    node.settled = async () => {
      while (node.told.size) await Promise.allSettled([...node.told]);
    };
    node.start = async () => {
      const timing = { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer };
      node.engine = await node.lib.startGroupEngine(coda, timing);
      if (sessions) node.service = await node.lib.startService(coda, { ...timing, groups: node.engine });
      return node;
    };
    node.stop = async () => {
      const { engine, service } = node;
      node.engine = node.service = null;
      cutPipes(pipe => pipe.from === node || pipe.to === node);
      cutTunnels(tunnel => tunnel.path.includes(node));
      await service?.stop();
      await engine?.stop();
      // 停之前已打进来的请求让它处理完（它可能还在写盘）。
      await Promise.allSettled([...node.handling]);
    };
    // 本机发布的 coda/session@1 记录（key → 记录）与对它们的 read / post（post 照 Coda 给处理函数的 ctx 调）。
    node.sessions = async () => Object.fromEntries((await node.host.coda.list(SESSION, { scope: 'local' })).map(one => [one.key, one]));
    node.self = (name, input) => node.host.self(name, input);
    node.read = async (key, input = {}) => node.host.call({ kind: SESSION, id: (await node.sessions())[key].id }, 'read', input);
    node.post = async (key, input, { id = `call-${randomUUID()}`, signal = new AbortController().signal } = {}) => node.handlers.get('post')(structuredClone(input),
      { id, record: { kind: SESSION, id: 'rec', key }, signal, call: coda.call });
    node.upload = async ({ name, bytes, preview, ...shown }) => {
      const id = randomUUID(), dir = join(node.dir, 'uploads', id), path = join(dir, name);
      await mkdir(dir, { recursive: true });
      await writeFile(path, bytes);
      if (preview) await writeFile(join(dir, `${id}.preview.jpg`), preview);
      node.uploads.set(id, { id, name, size: bytes.length, ...shown, ...(preview ? { preview: true } : {}), path });
      return id;
    };
    /** 本端眼里的好友 `other`：inviteFriend 要的 `{ author, machine, channel, scope }`。 */
    /** 本端经好友通道直接开一条流（测试替对端发请求）。 */
    node.accord = () => entry(node);
    node.open = options => openStream(node, { kind: ACCORD, id: 'local' }, 'friend', options);
    /** 本端直接拨隧道（测试替本端构造路由）；`skipRelays` 见 openTunnel。 */
    node.dial = (options, extra) => openTunnel(node, options, extra);
    node.friend = other => ({ author: other.root, machine: other.machine, channel: `link:${other.name}`, scope: SCOPE });
    /** 模拟本端页面的 `window.coda.sealFriendInvite`：为 prepareFriendApproval 给的申请发一张一次性邀请并封给申请人，给 `{ envelope, plaintext }`。 */
    node.sealInvite = ({ request }) => {
      const plaintext = { control: 'https://control.test', authKey: `tskey-auth-${randomUUID()}`, scope: SCOPE, peerNode: `peer-${name}`, bindingToken: `bt-${randomUUID()}` };
      tokens.set(plaintext.bindingToken, node);
      const envelope = sealFriendInviteEnvelope(plaintext, { requestId: request.id, expectedAuthor: request.author, issuerAuthor: node.root, issuerMachine: node.machineId,
        scope: SCOPE, expires: clock.now() + 24 * HOUR, recipientPublicKey: request.body.recipientPublicKey });
      return { envelope, plaintext };
    };
    node.texts = async group => (await node.engine.readMessages(group, { limit: 100 })).messages.map(message => message.text);
    nodes.set(name, node);
    t.after(async () => { await node.stop(); node.host.close(); await rm(node.dir, { recursive: true, force: true }); });
    return node.start();
  };

  net.befriend = (a, b) => {
    a.friends.add(b.name);
    b.friends.add(a.name);
    notify(a);
    notify(b);
  };
  net.unfriend = (a, b) => {
    a.friends.delete(b.name);
    b.friends.delete(a.name);
    cutTunnels(tunnel => tunnel.path.some((one, i) => (one === a && tunnel.path[i + 1] === b) || (one === b && tunnel.path[i + 1] === a)));
    notify(a);
    notify(b);
  };
  // a—b 这条边传输拨号失败（好友绑定、邻居快照都不动）：之后经它的拨号回 next_unavailable，已开着的经它的隧道强拆。
  net.failEdge = (a, b) => {
    failedEdges.add(pairKey(a, b));
    cutTunnels(tunnel => tunnel.path.some((one, i) => (one === a && tunnel.path[i + 1] === b) || (one === b && tunnel.path[i + 1] === a)));
  };
  // 这台的 Accord 记录变了（如名片这才发出去）：告诉它的监听。
  net.touch = node => notify(node);
  net.offline = node => { node.online = false; cutPipes(pipe => pipe.from === node || pipe.to === node); cutTunnels(tunnel => tunnel.path.includes(node)); tellSiblings(node, MACHINE); };
  // 连回来：本人各台之间的目录随之同步。
  net.online = node => { node.online = true; tellSiblings(node, MACHINE); if (siblingsOf(node).length) for (const one of [node, ...siblingsOf(node)]) notify(one); };
  net.pipes = (a, b) => [...pipes].filter(pipe => (pipe.from === a && pipe.to === b) || (pipe.from === b && pipe.to === a)).length;
  return net;
}

/** `from` 邀请好友 `to` 入群，`to` 收到邀请后同意，直到 `from` 看到它入群。 */
export async function invite(from, to, group) {
  await from.engine.inviteFriend(group, from.friend(to));
  await until(async () => (await to.engine.listPendingInvites()).some(one => one.group === group), `${to.name} 收到邀请`);
  await to.engine.acceptInvite(group);
  await until(async () => (await from.engine.getGroup(group)).members.some(member => member.author === to.root), `${from.name} 看到 ${to.name} 入群`);
}

/** 绕过引擎取时，用指定时间签一条真实的群事件。 */
export async function signGroupEvent(node, fields, version) {
  const body = { v: 2, ...fields };
  const id = eventId({ author: node.root, kind: GROUP_EVENT_KIND, version, body });
  const { record } = await node.coda.call({ kind: ACCORD, id: 'local' }, 'sign', {
    kind: GROUP_EVENT_KIND, id, body, version, expectAuthor: node.root,
  });
  return record;
}

export function pushGroupEvents(from, to, group, events) {
  const suffix = `/${[`link:${to.name}`, SCOPE, GROUP_SYNC, to.syncRecordId].map(encodeURIComponent).join('/')}/streams/sync`;
  return from.open({ suffix, body: JSON.stringify({ op: 'push', group, events }) });
}
