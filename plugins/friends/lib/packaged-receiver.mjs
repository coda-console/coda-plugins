// 仅 C 的内部处理器。protocol 由调用方注入冻结版 friend-packaged-access-v1。
// evidence 是宿主为本次入站核过的快照，宿主侧依赖失效须同步中止其 signal。
// openStream 必须绑定这次双向认证，在 crossing 拨号后、发送前重核，不能直接传普通插件开流函数。
import { once } from 'node:events';
import { rootChannels } from './session-read.mjs';
import { isAuthor, isUuid } from './rpc-format.mjs';

const KIND = 'friends/packaged-access@1';
export const DISCOVERY = 'discovery/1';
const PROFILE = 'root-lock-revoke-receipt-view/1';
const INCOMING = new Map([['forward-discovery', 'incoming-discovery'], ['forward-use', 'incoming-use']]);
const INBOUND = ['select', ...INCOMING.keys()];
const OUTBOUND = [...INCOMING.values()];
export const gatewayStreams = [...INBOUND, 'hint', ...OUTBOUND];
const JSON_HEADERS = { 'content-type': 'application/json' };
const LIMIT = 65536;
const failure = (code, effects = 'none') => Object.assign(new Error(code), { code, effects });
function requireThat(ok, code = 'forbidden') {
  if (!ok) throw failure(code);
}

export function supportsProfile(protocol, profile) {
  return (profile === PROFILE || profile === DISCOVERY)
    && typeof protocol?.checkMutualQuery === 'function' && typeof protocol.checkMutualProof === 'function';
}

function supports(record, id, machine, streams, profile, kind = KIND) {
  return isUuid(id) && record?.kind === kind && isUuid(record.id) && record.owner === id && record.machine === machine
    && record.profile === profile && record.enabled === true
    && (kind !== KIND || Object.keys(record.streams ?? {}).length === gatewayStreams.length)
    && streams.every(name => record.streams?.[name]?.shape === 'http' && record.streams[name].subprotocol === 'friend-packaged-access/1');
}

function currentMember(members, { id, key, root, space }, profile) {
  const matches = members.filter(one => one.id === id || one.key === key);
  const [member] = matches;
  requireThat(matches.length === 1 && member.id === id && member.key === key && member.root === root
    && member.space === space && member.enabled === true && member.profile === profile);
  return member;
}

function activeRound(facts, root, peer, machine, request) {
  const round = facts.current(root, peer, machine);
  requireThat(round && !round.signal.aborted && (request === undefined || round.roundId === request.roundId));
  return round;
}

// B 也用同一份认证绑定、实际记录及流版本判断。开流能力只在出站侧要求。
export function matchesChannel({ node, mode, linkId, scope, peerNode, machine, bound, author }, peer, root) {
  if (bound !== true || !peerNode || !scope || scope === '.' || scope === '..' || (mode === 'node' ? node !== 'node:' + peerNode
    : mode !== 'link' || !linkId || node !== 'link:' + linkId)) return false;
  return peer.channel === node && peer.scope === scope
    && peer.endpoint === peerNode && peer.machine === machine && root === author;
}

function matchesBinding(channel, peer, local) {
  return peer?.online === true && matchesChannel(channel, peer, peer.root)
    && peer.localKey === local.key && peer.localRoot === local.root;
}

export function matchesPeer(channel, peer, local, streams, profile = PROFILE) {
  return peer?.mutual === true && matchesBinding(channel, peer, local)
    && supports(peer.record, peer.id, channel.machine, streams, profile);
}

export const isWrite = action => ['create', 'send', 'apply', 'view-open', 'view-close'].includes(action);
export { KIND, PROFILE, INBOUND, OUTBOUND, JSON_HEADERS, failure, requireThat, supports, activeRound, currentMember };

// 宿主已核同空间唯一成员、出站连接和 B 的本次签答。旧清单和额外开流能力不能混入。
function discoveryPeer({ source, local, peer, endpoint, members, peers, consumed, direction }, direct) {
  if (!direct) {
    const bound = peers.filter(one => one.channel === consumed.channel && one.scope === consumed.scope);
    requireThat(bound.length === 1, 'gateway_unreachable');
    return bound[0];
  }
  requireThat((source.id === local.id) === (source.key === local.key) && members === undefined && peers === undefined
    && (direction === undefined || direction === 'outgoing')
    && typeof endpoint === 'string' && endpoint && typeof peer?.endpoint === 'string' && endpoint !== peer.endpoint
    && typeof peer.scope === 'string' && peer.scope
    && Object.keys(peer).every(k =>
      ['author', 'bindingAuthor', 'rootAuthor', 'machine', 'channel', 'scope', 'endpoint', 'cert'].includes(k)));
  return peer;
}

// 只以 p 和已签的 b 作检索条件。expected 的各项来自当前成员、锚、已验事实库和认证绑定。
export function receiverPaths(evidence, facts, stream, request, profile = PROFILE) {
  const { source, local, members, accord, peers, consumed } = evidence;
  const direct = profile === DISCOVERY && stream.name === 'forward-discovery';
  const { root: r, key: c, space } = local;
  requireThat(source.origin === 'native-owner' && isUuid(source.id) && isAuthor(source.key)
    && source.root === r && source.space === space && space && r !== c && r !== source.key);
  const sender = direct ? source : currentMember(members, source, profile);
  const gateway = direct ? (source.id === local.id ? sender : local) : currentMember(members, local, profile);
  requireThat(isAuthor(r) && isAuthor(c));
  requireThat(INBOUND.includes(stream.name) && stream.kind === KIND && supports(local.record, local.id, c, gatewayStreams, profile)
    && stream.id === local.record.id, 'unsupported');
  if (profile === DISCOVERY) {
    // 只查宿主已核销的那条绑定。可选投影不能代替本机订阅。
    requireThat(consumed);
    const peer = discoveryPeer(evidence, direct);
    const { channel: node, scope, machine: b, rootAuthor: p } = peer;
    requireThat(isAuthor(p) && ![r, c, sender.key].includes(p)
      && isAuthor(b) && ![r, p, c, sender.key].includes(b)
      && peer.author === p && peer.bindingAuthor === p && (direct || peer.root === p));
    const binding = { node, sender: sender.key, check: channel => channel.until === peer.cert.until
      && (direct ? matchesChannel(channel, peer, p) : matchesPeer(channel, peer, local, gatewayStreams, profile)) };
    const valid = () => facts.allowsIncoming(local, p, b, accord, binding);
    requireThat(valid());
    const { roundId, signal } = activeRound(facts, r, p, b, request);
    return [{ node, scope, peer, signal, sender, gateway, valid, expected: { r, p, roundId, d: sender.key, c, space, b } }];
  }
  const { certificate, friends, blocked } = accord.status;
  requireThat(accord.spec.author === r && certificate?.active === true && certificate.root === r && certificate.key === c);
  const channels = rootChannels(friends, request.p);
  const p = channels[0]?.author;
  requireThat(isAuthor(p) && ![r, c, sender.key].includes(p)
    && !blocked.some(({ author }) => [r, p, c, sender.key].includes(author)));
  const paths = [];
  for (const channel of channels) {
    const { node, scope, machine: b } = channel;
    if (!isAuthor(b) || [r, p, c, sender.key].includes(b) || blocked.some(row => row.author === b)) continue;
    if (stream.name !== 'select' && b !== request.b) continue;
    const bound = peers.filter(one => one.channel === node && one.scope === scope);
    if (bound.length !== 1) continue;
    const [peer] = bound;
    // 这里只选候选。宿主挑战前没有互认证明或业务开流能力。
    if (!matchesBinding(channel, peer, local)) continue;
    const { roundId, signal } = activeRound(facts, r, p, b, request);
    paths.push({ node, scope, peer, signal, sender, gateway, expected: { r, p, roundId, d: sender.key, c, space, b } });
  }
  return paths;
}

export async function readEntity({ headers, body }, signal, limit = LIMIT) {
  requireThat(headers.get('content-type') === 'application/json' && !headers.has('content-encoding') && body, 'invalid');
  const reader = body.getReader(), chunks = [];
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', stop, { once: true });
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      requireThat(size <= limit, 'limit');
      if (value.byteLength) chunks.push(value);
    }
  } catch (error) {
    stop();
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

// 调用方已用 decodeStream、checkForward 绑定动作和流。只重建内层 Request 的规范字节。
export async function forward({ channel, scope, recordId }, capability, name, bytes, signal) {
  const incoming = INCOMING.get(name);
  requireThat(incoming, 'invalid');
  const path = [channel, scope, KIND, recordId].map(encodeURIComponent).join('/');
  signal.throwIfAborted();
  const response = await capability.openStream({ kind: 'coda/accord@1', id: 'local' }, 'friend', {
    method: 'POST', suffix: '/' + path + '/streams/' + incoming, headers: JSON_HEADERS, body: bytes, signal,
  });
  return readResponse(response, signal);
}

export async function readResponse(response, signal) {
  requireThat(response.status === 200 || !response.ok, 'invalid');
  const body = await readEntity(response, signal, response.ok ? 524288 : LIMIT);
  return { status: response.status, body };
}

// 不预取。只有调用方拉取时才交出这一块原文，之后插件无法再撤回字节。
export function discoveryResponse(body, signal, end, now, until, valid) {
  let timer, abort;
  function finish() {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    end.abort();
  }
  return new Response(new ReadableStream({
    start(controller) {
      abort = () => {
        controller.error(failure(end.signal.aborted ? 'timeout' : 'cancelled'));
        finish();
      };
      signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => end.abort(), until - now()).unref();
    },
    pull(controller) {
      try {
        requireThat(now() < until, 'timeout');
        requireThat(!signal.aborted && (!valid || valid()), 'cancelled');
        controller.enqueue(body);
        controller.close();
      } finally {
        finish();
      }
    },
    cancel: finish,
  }, { highWaterMark: 0 }), { headers: JSON_HEADERS });
}

export function createPackagedReceiver({ protocol, facts, profile = PROFILE, signSelected, now = Date.now }) {
  const supported = supportsProfile(protocol, profile)
    && ['decodeStream', 'checkCert', 'checkForward', 'checkSelected', 'canonical', 'decode', 'checkReply']
      .every(name => typeof protocol?.[name] === 'function');
  const seen = new Map();
  function consume(owner, time) {
    for (const [id, exp] of seen) if (exp <= time) seen.delete(id);
    const key = owner.d + owner.requestHash;
    requireThat(!seen.has(key), 'replay');
    requireThat(seen.size < 65536, 'limit');
    seen.set(key, owner.exp);
  }

  return async function receive(stream, evidence) {
    const end = new AbortController();
    let signal, pending, valid;
    let deadline = now() + 30000, uncertainWrite = false, sent = false;
    const expire = () => end.abort(failure('timeout'));
    let timer = setTimeout(expire, 30000);
    try {
      requireThat(supported && INBOUND.includes(stream.name) && !(profile === DISCOVERY && stream.name === 'forward-use'), 'unsupported');
      signal = AbortSignal.any([stream.signal, evidence.signal, facts.signal, end.signal]);
      function current() {
        requireThat(now() < deadline, 'timeout');
        requireThat(!signal.aborted, 'cancelled');
        if (valid) requireThat(valid());
      }
      current();
      const packet = protocol.decodeStream({ ...stream, profile }, await readEntity(stream, signal));
      const { request, owner } = packet, select = stream.name === 'select';
      current();
      const paths = receiverPaths(evidence, facts, stream, request, profile);
      const time = now();
      protocol.checkCert(evidence.local.cert, evidence.local.root, evidence.local.key, time);
      // 宿主已选定并消费本次互认，只核对这条路径，不再按本地通道顺序选路。
      const { consumed } = evidence;
      requireThat(consumed && consumed.sender === evidence.local.id && consumed.senderRecordId === stream.id);
      const direct = profile === DISCOVERY && stream.name === 'forward-discovery';
      const matches = paths.filter(({ node, scope, peer, expected }) =>
        consumed.b === expected.b && consumed.channel === node && consumed.scope === scope
        && consumed.endpoint === peer.endpoint && (direct || (consumed.serviceID === peer.id && consumed.recordId === peer.record?.id)));
      requireThat(matches.length === 1, 'gateway_unreachable');
      const [path] = matches;
      const { peer, expected } = path;
      valid = path.valid;
      if (direct) {
        requireThat(isUuid(consumed.serviceID) && isUuid(consumed.recordId)
          && consumed.exp <= Math.min(owner.exp, evidence.local.cert.until, peer.cert.until));
      } else {
        requireThat(supports(peer.record, peer.id, expected.b, gatewayStreams, profile), 'gateway_unreachable');
        requireThat(peer.mutual === true);
      }
      protocol.checkCert(peer.cert, expected.p, expected.b, time);
      signal = AbortSignal.any([signal, path.signal]);
      protocol.checkForward(packet, stream.name, { ...expected, profile }, time);
      const cCert = evidence.local.cert, bCert = peer.cert;
      requireThat(protocol.canonical(path.sender.cert) === protocol.canonical(owner.dCert)
        && protocol.canonical(path.gateway.cert) === protocol.canonical(cCert));
      requireThat(consumed.requestHash === owner.requestHash
        && consumed.profile === profile && consumed.roundId === expected.roundId
        && Number.isSafeInteger(consumed.exp) && consumed.exp > time);
      deadline = Math.min(deadline, owner.exp, cCert.until, bCert.until, consumed.exp);
      clearTimeout(timer);
      current();
      timer = setTimeout(expire, deadline - now());
      const capability = direct ? evidence : peer;
      if (!select) requireThat(evidence.selected === undefined && typeof capability.openStream === 'function', 'unsupported');
      consume(owner, time);
      const cancelled = once(signal, 'abort');
      if (select) {
        let answer = evidence.selected;
        if (answer === undefined) {
          requireThat(typeof signSelected === 'function', 'unsupported');
          const selected = { ...request, b: expected.b, bCert, cCert, iat: time, exp: deadline };
          const sig = await Promise.race([signSelected(selected, signal), cancelled]);
          answer = { ...selected, sig };
        }
        current();
        protocol.checkSelected(answer, request, now());
        requireThat(answer.b === expected.b && answer.iat >= owner.iat && answer.exp <= deadline
          && protocol.canonical(answer.bCert) === protocol.canonical(bCert)
          && protocol.canonical(answer.cCert) === protocol.canonical(cCert));
        current();
        const body = protocol.canonical(answer);
        if (profile !== DISCOVERY) return new Response(body, { headers: JSON_HEADERS });
        pending = discoveryResponse(Buffer.from(body), signal, end, now, answer.exp, valid);
        return pending;
      }
      const bytes = Buffer.from(protocol.canonical(request));
      current();
      sent = true;
      uncertainWrite = isWrite(request.command.action);
      const response = await Promise.race([forward(consumed, capability, stream.name, bytes, signal), cancelled]);
      current();
      const { status, body } = response;
      let reply;
      if (status === 200) {
        reply = protocol.decode('Reply', body);
        protocol.checkReply(reply, request, now());
      } else {
        requireThat(protocol.decode('Failure', body).profile === profile, 'unsupported');
        if (uncertainWrite) throw failure('unknown');
      }
      current();
      if (profile === DISCOVERY && reply) {
        const hints = !reply.result.error && reply.result.action === 'locate' ? reply.result.data.hints : [];
        const until = Math.min(deadline, reply.exp, ...hints.map(hint => hint.exp));
        pending = discoveryResponse(body, signal, end, now, until, valid);
        return pending;
      }
      return new Response(body, { status, headers: JSON_HEADERS });
    } catch (error) {
      if (uncertainWrite) throw failure('unknown', 'unknown');
      if (now() >= deadline || end.signal.aborted) throw failure('timeout');
      if (stream.signal?.aborted || evidence?.signal?.aborted) throw failure('cancelled');
      if (signal?.aborted) throw failure('forbidden');
      if (['limit', 'replay', 'unsupported', 'invalid', 'forbidden', 'gateway_unreachable', 'holder_offline', 'unconfirmed'].includes(error?.code))
        throw failure(error.code);
      throw failure(sent ? 'gateway_unreachable' : 'invalid');
    } finally {
      clearTimeout(timer);
      if (!pending) end.abort();
    }
  };
}
