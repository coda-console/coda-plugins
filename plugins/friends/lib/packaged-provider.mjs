// 仅 B 内部使用。宿主证据、限定签答、持久消费和当次单跳委托均未接线。
import { once } from 'node:events';
import { rootChannels } from './session-read.mjs';
import { isAuthor, isUuid } from './rpc-format.mjs';
import {
  KIND, PROFILE, DISCOVERY, gatewayStreams, OUTBOUND, JSON_HEADERS, failure, requireThat, supports, activeRound,
  currentMember, supportsProfile, matchesChannel, matchesPeer, isWrite, readEntity, readResponse, discoveryResponse,
} from './packaged-receiver.mjs';

const streams = ['hint', ...OUTBOUND];
const accept = ['accept-discovery', 'accept-use'];
const index = ({ r, p, roundId, b }, space) => JSON.stringify([space, r, p, roundId, b]);

// 水位与有效定位分开。即使撤回先到，也要挡住尚可能有效的旧包。
function directory(now, protocol) {
  const groups = new Map();
  let size = 0;

  function register(hint, hash, id, space, leaseSignal, until) {
    const key = index(hint, space), a = hint.a;
    const rows = groups.get(key) ?? new Map();
    let row = rows.get(a);
    if (row) {
      requireThat(hint.iat >= row.iat, 'conflict');
      if (hint.iat === row.iat) {
        requireThat(hash === row.hash, 'conflict');
        return;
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

    // 发现档同钥换证也须中止旧委托，同证续租才沿用原信号。
    if (row.offer && (hint.state === 'withdraw' || row.offer.id !== id || row.offer.until <= now()
      || (hint.profile === DISCOVERY && protocol.canonical(row.offer.hint.aCert) !== protocol.canonical(hint.aCert))))
      row.offer.stop();
    if (hint.state === 'withdraw') return;
    const end = row.offer?.end ?? new AbortController();
    row.offer?.detach();
    const timer = setTimeout(stop, until - now()).unref();
    function detach() {
      clearTimeout(timer);
      leaseSignal.removeEventListener('abort', stop);
    }
    function stop() {
      detach();
      delete row.offer;
      end.abort();
    }
    row.offer = { hint, id, until, end, stop, detach };
    leaseSignal.addEventListener('abort', stop, { once: true });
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

function holder({ source, members, local, leaseSignal }, hint, profile) {
  const member = currentMember(members, source, profile);
  requireThat(source.origin === 'holder-management' && isUuid(source.id) && isAuthor(source.key)
    && source.root === local.root && source.space === local.space
    && (member.id === local.id) === (member.key === local.key) && member.key === hint.a
    && ![local.root, hint.r].includes(member.key) && leaseSignal instanceof AbortSignal && !leaseSignal.aborted);
  requireThat(member.record?.id === member.id
    && supports(member.record, member.id, member.key, accept, profile, 'coda/packaged-access@1'), 'unsupported');
  return member;
}

function incoming({ source, peer, local, accord, endpoint }, profile, requestHash) {
  // 仅 evidenceFor 从宿主取回本次绑定已验且一次消费的 H(Request)，不接受请求头或 caller 补证。
  requireThat(source.origin === 'friend' && source.consumedRequestHash === requestHash);
  const { friend } = source, { rootAuthor: r, machine: c } = friend;
  requireThat(isAuthor(r) && isAuthor(c) && friend.author === r && friend.bindingAuthor === r
    && peer.channel === friend.channel && peer.scope === friend.scope);
  if (profile !== DISCOVERY) {
    const matches = channel => channel.machine === c && matchesPeer(channel, peer, local, gatewayStreams, profile);
    requireThat(rootChannels(accord.status.friends, r).some(matches));
    return { friend, r, c };
  }
  // 宿主已核 C 签名挑战中的服务和网关，按本连接、登记实例和请求唯一核销。B 只持有本侧绑定。
  requireThat(isUuid(peer.id) && isUuid(peer.recordId) && peer.machine === c
    && typeof endpoint === 'string' && endpoint && typeof peer.endpoint === 'string' && endpoint !== peer.endpoint
    && peer.author === r && peer.rootAuthor === r && peer.bindingAuthor === r && ![local.root, local.key, r].includes(c));
  // 附带的对端投影只能增加约束，等待和首读时也须完整一致。
  const projected = ['mutual', 'online', 'localKey', 'localRoot', 'root', 'record'].some(key => Object.hasOwn(peer, key));
  function check(channel) {
    if (projected) requireThat(peer.mutual === true && peer.online === true && peer.localKey === local.key
      && peer.localRoot === local.root && peer.root === r && peer.recordId === peer.record?.id
      && supports(peer.record, peer.id, c, gatewayStreams, profile));
    return matchesChannel(channel, peer, r) && channel.until === peer.cert.until;
  }
  return { friend, r, c, binding: { node: friend.channel, check } };
}

export function createPackagedProvider({ protocol, facts, profile = PROFILE, registration, consumeLocate, signLocated, now = Date.now }) {
  const discovery = profile === DISCOVERY;
  const supported = supportsProfile(protocol, profile)
    && typeof consumeLocate === 'function' && typeof signLocated === 'function'
    && ['decodeStream', 'decode', 'canonical', 'digest', 'checkCert', 'checkHint', 'checkIncoming',
      'checkTarget', 'checkReply', 'delegationTarget'].every(name => typeof protocol?.[name] === 'function');
  const hints = directory(now, protocol);

  // 仅交给本次登记的装配侧。范围和封禁由宿主独立取得，提示仍须逐条复核。
  if (discovery && supported && registration instanceof AbortSignal && !registration.aborted) {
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
    let deadline = now() + 30000, uncertainWrite = false, sent = false;
    const expire = () => end.abort();
    let timer = setTimeout(expire, 30000);
    try {
      requireThat(supported && streams.includes(stream.name) && !(discovery && stream.name === 'incoming-use'), 'unsupported');
      const { local, accord, peer, leaseSignal } = evidence;
      const { root: p, key: b, space } = local;
      const hint = stream.name === 'hint', management = discovery && hint;
      requireThat(stream.kind === KIND && stream.id === local.record.id
        && supports(local.record, local.id, b, gatewayStreams, profile), 'unsupported');
      requireThat(space && isAuthor(p) && isAuthor(b) && b !== p);
      const { certificate, blocked } = accord?.status ?? {};
      if (!discovery) requireThat(accord.spec.author === p && certificate?.active === true
        && certificate.root === p && certificate.key === b);
      signal = AbortSignal.any([stream.signal, evidence.signal, facts.signal, end.signal]);
      signal.throwIfAborted();
      const bytes = await readEntity(stream, signal);
      const request = protocol.decodeStream({ ...stream, profile }, bytes);
      const member = hint ? holder(evidence, request, profile) : null;
      const requestHash = protocol.digest(request);
      const { r, c, friend, binding } = hint ? { r: request.r } : incoming(evidence, profile, requestHash);
      requireThat(isAuthor(r) && r !== p && r !== b);
      if (management) requireThat(leaseSignal !== evidence.signal && facts.allowsHint(local, r, member.key, accord));
      else if (!discovery) requireThat(!blocked.some(row => [p, b, r, member?.key ?? c].includes(row.author)));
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
        if (discovery) {
          const cert = protocol.canonical(request.aCert);
          requireThat(member.cert && protocol.canonical(member.cert) === cert);
          if (member.id === local.id) requireThat(protocol.canonical(local.cert) === cert);
        }
        const until = Math.min(request.exp, local.cert.until);
        current();
        requireThat(now() < until && !leaseSignal.aborted);
        const lease = AbortSignal.any([leaseSignal, round.signal, ...(registration ? [registration] : [])]);
        hints.register(request, requestHash, member.id, space, lease, until);
        return json({ v: 1, profile, hintHash: requestHash });
      }

      const expected = { profile, r, p, roundId, b, c, space, friend, stream: stream.name, search: stream.search };
      protocol.checkCert(peer.cert, r, c, time);
      protocol.checkIncoming(request, stream.name, expected, time);
      deadline = Math.min(deadline, local.cert.until, peer.cert.until, request.exp);
      if (discovery) {
        const { deadline: mutual } = evidence;
        requireThat(Number.isSafeInteger(mutual));
        deadline = Math.min(deadline, mutual);
      }
      clearTimeout(timer);
      current();
      timer = setTimeout(expire, deadline - now());
      async function wait(stop, start) {
        current();
        requireThat(!stop.aborted, 'cancelled');
        const cancelled = once(stop, 'abort');
        const result = await Promise.race([start(), cancelled]);
        requireThat(!stop.aborted, 'cancelled');
        return result;
      }
      function isBlocked(a) {
        const supplied = blocked?.some(row => row.author === a);
        if (!binding) return supplied;
        const denied = !facts.allowsHint(local, r, a);
        requireThat(accord === undefined || denied === supplied);
        return denied;
      }
      function deliver(body, stop, until, offers) {
        pending = discoveryResponse(body, stop, end, now, until, () => {
          current();
          return offers.every(one => !isBlocked(one.hint.a) && hints.lookup(expected, one.hint.a)?.end === one.end);
        });
        return pending;
      }
      if (request.command.action === 'locate') {
        protocol.checkTarget(request, { ...expected, audience: b }, time);
        const used = await wait(signal, () => consumeLocate({ audience: b, r, proofId: request.proofId, exp: request.exp }, signal));
        requireThat(used === true, 'replay');
        current();
        const offers = hints.list(expected, isBlocked);
        const stop = AbortSignal.any([signal, ...offers.map(one => one.end.signal)]);
        const answer = {
          v: 1, profile, r, audience: b, generation: null, requestHash,
          result: { action: 'locate', data: { hints: offers.map(one => one.hint) } },
          iat: now(), exp: Math.min(deadline, ...offers.map(one => one.until)),
        };
        const sig = await wait(stop, () => signLocated(answer, stop));
        const reply = { ...answer, sig };
        protocol.checkReply(reply, request, now());
        current();
        requireThat(!stop.aborted && now() < answer.exp, 'cancelled');
        if (discovery) return deliver(Buffer.from(protocol.canonical(reply)), stop, answer.exp, offers);
        return json(reply);
      }

      const offer = hints.lookup(expected, request.audience);
      requireThat(offer, 'unconfirmed');
      requireThat(!isBlocked(offer.hint.a));
      requireThat(typeof evidence.openAccept === 'function', 'unsupported');
      const { record, name, method, suffix, search } = protocol.delegationTarget(request, offer.id);
      if (discovery) {
        protocol.checkTarget(request, { ...expected, audience: offer.hint.a, stream: name, search }, now());
        // 同证续租沿用目录信号，但不能延长本次委托。
        if (offer.until < deadline) {
          deadline = offer.until;
          clearTimeout(timer);
          timer = setTimeout(expire, deadline - now());
        }
      }
      const stop = AbortSignal.any([signal, offer.end.signal]);
      const response = await wait(stop, () => {
        requireThat(now() < offer.until, 'unconfirmed');
        sent = true;
        uncertainWrite = isWrite(request.command.action);
        return evidence.openAccept(record, name, {
          method, suffix, search, headers: JSON_HEADERS, body: bytes, signal: stop, delegateFriend: offer.id,
        });
      });
      if (discovery) current();
      const { status, body } = await readResponse(response, stop);
      let reply;
      if (status === 200) {
        reply = protocol.decode('Reply', body);
        protocol.checkReply(reply, request, now());
      } else {
        requireThat(protocol.decode('Failure', body).profile === profile, 'unsupported');
        if (uncertainWrite) throw failure('unknown');
      }
      current();
      requireThat(!stop.aborted && hints.lookup(expected, request.audience)?.end === offer.end, 'cancelled');
      if (discovery && reply && !reply.result.error)
        return deliver(body, stop, Math.min(deadline, reply.exp), [offer]);
      return new Response(body, { status, headers: JSON_HEADERS });
    } catch (error) {
      if (uncertainWrite) throw failure('unknown', 'unknown');
      if (end.signal.aborted || now() >= deadline) throw failure('timeout');
      if (stream.signal?.aborted || evidence?.signal?.aborted) throw failure('cancelled');
      if (signal?.aborted) throw failure('forbidden');
      if (['limit', 'replay', 'unsupported', 'invalid', 'forbidden', 'conflict', 'unconfirmed', 'cancelled', 'holder_offline'].includes(error?.code))
        throw failure(error.code);
      throw failure(sent ? 'holder_offline' : 'invalid');
    } finally {
      clearTimeout(timer);
      if (!pending) end.abort();
    }
  }
}
