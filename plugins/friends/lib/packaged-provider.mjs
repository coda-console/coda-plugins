// 仅 B 内部使用：hint 登记与租约目录，以及本人 locate 封套的定位签答。
// 宿主先截获封套、核认证通道与 checkArrival 并持久消费证明，再交给本次登记的处理器；签答能力只对本次请求有效。
// 宿主交来的 hint（evidence.held）按本次交接持有租期：答复先给一行回执，租期结束才收尾。
// discover 由宿主按提示转送给持有机，插件不接手。use 未接。
import { once } from 'node:events';
import { isAuthor, isUuid } from './rpc-format.mjs';
import {
  KIND, DISCOVERY, gatewayStreams, JSON_HEADERS, failure, requireThat, supports, activeRound,
  currentMember, supportsProfile, matchesChannel, readEntity, discoveryResponse, heldResponse,
} from './packaged-receiver.mjs';

const streams = ['hint', 'incoming-discovery'];
// 宿主交来的 hint 的答复（Coda 后端 application/packaged-host.mjs deliverHint）先一行说租期，再一行回执：held 是新开一段租期，
// 本次交接持到它结束；renewed 是同证续租，沿用原租期；none 只是回执（重复包、撤回）。
const RENEWED = Symbol('renewed');
const leaseLine = said => Buffer.from(JSON.stringify({ lease: said }) + '\n');
const index = ({ r, p, roundId, b }, space) => JSON.stringify([space, r, p, roundId, b]);

// 水位与有效定位分开。即使撤回先到，也要挡住尚可能有效的旧包。
function directory(now, protocol) {
  const groups = new Map();
  let size = 0;

  // 新的一段租期给出它的结束信号（撤回、换证、换持有机、过期或首次交接的租期结束时才结束）；同证续租只回 RENEWED，
  // 沿用原租期与原信号，不新开、不结束任何交接；撤回与重复包没有租期（null）。
  function register(hint, hash, id, space, leaseSignal, until) {
    const key = index(hint, space), a = hint.a;
    const rows = groups.get(key) ?? new Map();
    let row = rows.get(a);
    if (row) {
      requireThat(hint.iat >= row.iat, 'conflict');
      if (hint.iat === row.iat) {
        requireThat(hash === row.hash, 'conflict');
        return null;
      }
      clearTimeout(row.timer);
    } else {
      requireThat(size < 4096, 'limit');
      row = {};
      groups.set(key, rows);
      rows.set(a, row);
      size++;
    }
    row.iat = hint.iat;
    row.hash = hash;
    row.timer = setTimeout(() => {
      row.offer?.stop();
      rows.delete(a);
      if (!rows.size) groups.delete(key);
      size--;
    }, hint.iat + 60000 - now()).unref();

    // 同钥换证也须作废旧租，同证续租才沿用原信号。
    if (row.offer && (hint.state === 'withdraw' || row.offer.id !== id || row.offer.until <= now()
      || protocol.canonical(row.offer.hint.aCert) !== protocol.canonical(hint.aCert)))
      row.offer.stop();
    if (hint.state === 'withdraw') return null;
    if (row.offer) {
      const { lease, stop } = row.offer;
      clearTimeout(lease.timer);
      lease.timer = setTimeout(stop, until - now()).unref();
      row.offer = { ...row.offer, hint, until };
      return RENEWED;
    }
    const end = new AbortController(), lease = {};
    function stop() {
      clearTimeout(lease.timer);
      leaseSignal.removeEventListener('abort', stop);
      if (row.offer?.end === end) delete row.offer;
      end.abort();
    }
    lease.timer = setTimeout(stop, until - now()).unref();
    row.offer = { hint, id, until, end, stop, lease };
    leaseSignal.addEventListener('abort', stop, { once: true });
    return end.signal;
  }

  function lookup(expected, a) {
    const row = groups.get(index(expected, expected.space))?.get(a);
    if (row?.offer && row.offer.until <= now()) row.offer.stop();
    return row?.offer;
  }
  function list(expected, blocked) {
    const offers = [];
    for (const a of groups.get(index(expected, expected.space))?.keys() ?? []) {
      const offer = lookup(expected, a);
      if (offer && !blocked(a)) offers.push(offer);
      requireThat(offers.length <= 16, 'limit');
    }
    return offers;
  }
  return { register, lookup, list };
}

function holder({ source, members, local, leaseSignal }, hint) {
  const member = currentMember(members, source);
  requireThat(source.origin === 'holder-management' && isUuid(source.id) && isAuthor(source.key)
    && source.root === local.root && source.space === local.space
    && (member.id === local.id) === (member.key === local.key) && member.key === hint.a
    && ![local.root, hint.r].includes(member.key) && leaseSignal instanceof AbortSignal && !leaseSignal.aborted);
  requireThat(member.record?.id === member.id
    && supports(member.record, member.id, member.key, ['accept-discovery'], 'coda/packaged-access@1'), 'unsupported');
  return member;
}

// 只认宿主为本次入站核过并已持久消费的这份证明，不接受请求头、caller 或正文补证。
function incoming({ source, peer, local, endpoint }, request) {
  const { friend, consumed } = source;
  requireThat(source.origin === 'friend' && consumed?.audience === local.key && consumed.r === request.r
    && consumed.proofId === request.proofId && consumed.exp === request.exp && Number.isSafeInteger(consumed.consumedAt));
  const { rootAuthor: r, machine: c } = friend;
  requireThat(isAuthor(r) && isAuthor(c) && friend.author === r && friend.bindingAuthor === r
    && peer.channel === friend.channel && peer.scope === friend.scope && peer.machine === c
    && peer.author === r && peer.rootAuthor === r && peer.bindingAuthor === r && ![local.root, local.key, r].includes(c)
    && typeof endpoint === 'string' && endpoint && typeof peer.endpoint === 'string' && endpoint !== peer.endpoint);
  const check = channel => matchesChannel(channel, peer, r) && channel.until === peer.cert.until;
  return { friend, r, c, binding: { node: friend.channel, check } };
}

export function createPackagedProvider({ protocol, facts, profile, registration, now = Date.now }) {
  const supported = supportsProfile(protocol, profile)
    && ['decodeStream', 'canonical', 'digest', 'checkCert', 'checkHint', 'checkArrival', 'checkReply']
      .every(name => typeof protocol?.[name] === 'function');
  const hints = directory(now, protocol);

  // 仅交给本次登记的装配侧。范围和封禁由宿主独立取得，提示仍须逐条复核。
  if (supported && registration instanceof AbortSignal && !registration.aborted) {
    const current = expected => !registration.aborted && expected.profile === profile;
    const snapshot = ({ hint, id, until, end }) => ({ hint: structuredClone(hint), id, until, signal: end.signal });
    receive.source = {
      list(expected, blocked) {
        return current(expected) ? hints.list(expected, a => blocked.some(row => row.author === a)).map(snapshot) : [];
      },
      lookup(expected, a) {
        const offer = current(expected) && hints.lookup(expected, a);
        if (offer) return snapshot(offer);
      },
    };
  }
  return receive;

  async function receive(stream, evidence) {
    const end = new AbortController();
    let signal, pending;
    let deadline = now() + 30000;
    const expire = () => end.abort();
    let timer = setTimeout(expire, 30000);
    try {
      requireThat(supported && streams.includes(stream.name), 'unsupported');
      // 交接附带的 Accord 投影只能增加约束，不能补缺。
      const { local, peer, accord, leaseSignal } = evidence;
      const { root: p, key: b, space } = local;
      const hint = stream.name === 'hint';
      requireThat(stream.kind === KIND && stream.id === local.record.id
        && supports(local.record, local.id, b, gatewayStreams), 'unsupported');
      requireThat(space && isAuthor(p) && isAuthor(b) && b !== p);
      signal = AbortSignal.any([stream.signal, evidence.signal, facts.signal, end.signal]);
      signal.throwIfAborted();
      const packet = protocol.decodeStream({ ...stream, profile }, await readEntity(stream, signal));
      // 封套按顶层 owner 识别。裸 Request 是旧报文。
      requireThat(hint || Object.hasOwn(packet, 'owner'), 'unsupported');
      const request = hint ? packet : packet.request;
      const member = hint ? holder(evidence, request) : null;
      const { r, c, friend, binding } = hint ? { r: request.r } : incoming(evidence, request);
      requireThat(isAuthor(r) && r !== p && r !== b);
      if (hint) requireThat(leaseSignal !== evidence.signal && facts.allowsHint(local, r, member.key, accord));
      const round = activeRound(facts, p, r, c, request);
      const { roundId } = round;
      if (binding) requireThat(evidence.roundId === roundId);
      signal = AbortSignal.any([signal, round.signal]);
      const time = now();
      protocol.checkCert(local.cert, p, b, time);
      function current() {
        requireThat(now() < deadline, 'timeout');
        requireThat(!signal.aborted, 'cancelled');
        if (binding) requireThat(facts.allowsIncoming(local, r, c, accord, binding));
      }
      const json = value => new Response(protocol.canonical(value), { headers: JSON_HEADERS });
      if (hint) {
        protocol.checkHint(request, { profile, r, p, roundId, b, a: member.key }, time);
        const cert = protocol.canonical(request.aCert);
        requireThat(member.cert && protocol.canonical(member.cert) === cert);
        if (member.id === local.id) requireThat(protocol.canonical(local.cert) === cert);
        const until = Math.min(request.exp, local.cert.until);
        current();
        requireThat(now() < until && !leaseSignal.aborted);
        const lease = AbortSignal.any([leaseSignal, round.signal, ...(registration ? [registration] : [])]);
        const requestHash = protocol.digest(request);
        const held = hints.register(request, requestHash, member.id, space, lease, until);
        const ack = { v: 1, profile, hintHash: requestHash };
        if (!evidence.held) return json(ack);
        const line = Buffer.from(protocol.canonical(ack));
        const said = held === RENEWED ? 'renewed' : held ? 'held' : 'none';
        return heldResponse(Buffer.concat([leaseLine(said), line]), said === 'held' ? held : AbortSignal.abort());
      }
      // 只有 locate 止于 B。discover 由宿主按提示转送。
      requireThat(request.command.action === 'locate', 'unsupported');
      protocol.checkCert(peer.cert, r, c, time);
      protocol.checkArrival(packet, { stream: stream.name, friend, p, roundId, audience: b, now: time });
      requireThat(typeof evidence.signLocated === 'function' && Number.isSafeInteger(evidence.deadline), 'unsupported');
      deadline = Math.min(deadline, local.cert.until, peer.cert.until, request.exp, packet.owner.exp, evidence.deadline);
      clearTimeout(timer);
      current();
      timer = setTimeout(expire, deadline - now());
      const expected = { profile, r, p, roundId, b, space };
      const isBlocked = a => !facts.allowsHint(local, r, a, accord);
      const offers = hints.list(expected, isBlocked);
      const stop = AbortSignal.any([signal, ...offers.map(one => one.end.signal)]);
      const answer = {
        v: 1, profile, r, audience: b, generation: null, requestHash: protocol.digest(request),
        result: { action: 'locate', data: { hints: offers.map(one => one.hint) } },
        iat: now(), exp: Math.min(deadline, ...offers.map(one => one.until)),
      };
      current();
      requireThat(!stop.aborted, 'cancelled');
      // 先挂取消再交签答：交接本身可能同步撤回提示，abort 只发一次。
      const cancelled = once(stop, 'abort');
      const sig = await Promise.race([evidence.signLocated(answer, stop), cancelled]);
      requireThat(!stop.aborted, 'cancelled');
      const reply = { ...answer, sig };
      protocol.checkReply(reply, request, now());
      current();
      requireThat(now() < answer.exp, 'cancelled');
      pending = discoveryResponse(Buffer.from(protocol.canonical(reply)), stop, end, now, answer.exp, () => {
        current();
        return offers.every(one => !isBlocked(one.hint.a) && hints.lookup(expected, one.hint.a)?.end === one.end);
      });
      return pending;
    } catch (error) {
      if (end.signal.aborted || now() >= deadline) throw failure('timeout');
      if (stream.signal?.aborted || evidence?.signal?.aborted) throw failure('cancelled');
      if (signal?.aborted) throw failure('forbidden');
      if (['limit', 'replay', 'unsupported', 'invalid', 'forbidden', 'conflict', 'cancelled'].includes(error?.code))
        throw failure(error.code);
      throw failure('invalid');
    } finally {
      clearTimeout(timer);
      if (!pending) end.abort();
    }
  }
}
