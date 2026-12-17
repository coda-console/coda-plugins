// 仅 B 内部使用。宿主证据、限定签答、持久消费和当次单跳委托均未接线。
import { once } from 'node:events';
import { rootChannels } from './session-read.mjs';
import { isAuthor, isUuid } from './rpc-format.mjs';
import {
  KIND, PROFILE, INBOUND, OUTBOUND, JSON_HEADERS, failure, requireThat, supports, activeRound,
  matchesPeer, isWrite, readEntity, readResponse,
} from './packaged-receiver.mjs';

const streams = ['hint', ...OUTBOUND];
const accept = ['accept-discovery', 'accept-use'];
const index = ({ r, p, roundId, b }, space) => JSON.stringify([space, r, p, roundId, b]);

// 水位与有效定位分开。即使撤回先到，也要挡住尚可能有效的旧包。
function directory(now) {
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

    // 同一持有机正常续租不打断在途请求。撤回、失联或定位变化须中止旧委托。
    if (row.offer && (hint.state === 'withdraw' || row.offer.id !== id || row.offer.until <= now())) row.offer.stop();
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
      if (offer && !blocked.some(row => row.author === a)) offers.push(offer);
      requireThat(offers.length <= 16, 'limit');
    }
    return offers;
  }
  return { register, lookup, list };
}

function holder({ source, members, local, leaseSignal }, hint) {
  const member = members.find(one => one.id === source.id);
  requireThat(source.origin === 'holder-management' && isUuid(source.id) && isAuthor(source.key)
    && member?.key === source.key && member.root === local.root && source.root === local.root
    && member.space === local.space && source.space === local.space && member.enabled === true && member.profile === PROFILE
    && (member.id === local.id) === (member.key === local.key) && member.key === hint.a
    && ![local.root, hint.r].includes(member.key) && leaseSignal instanceof AbortSignal && !leaseSignal.aborted);
  requireThat(member.record?.id === member.id
    && supports(member.record, member.id, member.key, accept, 'coda/packaged-access@1'), 'unsupported');
  return member;
}

function incoming({ source, peer, local, accord }) {
  requireThat(source.origin === 'friend');
  const { friend } = source, { rootAuthor: r, machine: c } = friend;
  requireThat(isAuthor(r) && isAuthor(c) && friend.author === r && friend.bindingAuthor === r
    && peer.channel === friend.channel && peer.scope === friend.scope
    && rootChannels(accord.status.friends, r).some(channel => channel.machine === c && matchesPeer(channel, peer, local, INBOUND)));
  return { friend, r, c };
}

export function createPackagedProvider({ protocol, facts, consumeLocate, signLocated, now = Date.now }) {
  const supported = typeof consumeLocate === 'function' && typeof signLocated === 'function'
    && ['decodeStream', 'decode', 'canonical', 'digest', 'checkCert', 'checkHint', 'checkIncoming',
      'checkTarget', 'checkReply', 'delegationTarget'].every(name => typeof protocol?.[name] === 'function');
  const hints = directory(now);

  return async function receive(stream, evidence) {
    const end = new AbortController();
    let signal;
    let deadline = now() + 30000, uncertainWrite = false, sent = false;
    const expire = () => end.abort();
    let timer = setTimeout(expire, 30000);
    try {
      requireThat(supported && streams.includes(stream.name), 'unsupported');
      const { local, accord, peer, leaseSignal } = evidence;
      const { root: p, key: b, space } = local, { certificate, blocked } = accord.status;
      requireThat(stream.kind === KIND && stream.id === local.record.id && supports(local.record, local.id, b, streams), 'unsupported');
      requireThat(space && isAuthor(p) && isAuthor(b) && b !== p && accord.spec.author === p
        && certificate?.active === true && certificate.root === p && certificate.key === b);
      signal = AbortSignal.any([stream.signal, evidence.signal, facts.signal, end.signal]);
      signal.throwIfAborted();
      const bytes = await readEntity(stream, signal);
      const request = protocol.decodeStream(stream, bytes), hint = stream.name === 'hint';
      const member = hint ? holder(evidence, request) : null;
      const { r, c, friend } = hint ? { r: request.r } : incoming(evidence);
      requireThat(isAuthor(r) && r !== p && r !== b && !blocked.some(row => [p, b, r, member?.key ?? c].includes(row.author)));
      const round = activeRound(facts, p, r, c, request);
      const { roundId } = round;
      signal = AbortSignal.any([signal, round.signal]);
      const time = now();
      protocol.checkCert(local.cert, p, b, time);
      function current() {
        requireThat(now() < deadline, 'timeout');
        requireThat(!signal.aborted, 'cancelled');
      }
      const json = value => new Response(protocol.canonical(value), { headers: JSON_HEADERS });
      if (hint) {
        protocol.checkHint(request, { r, p, roundId, b, a: member.key }, time);
        const hintHash = protocol.digest(request);
        const until = Math.min(request.exp, local.cert.until);
        current();
        requireThat(now() < until && !leaseSignal.aborted);
        hints.register(request, hintHash, member.id, space, AbortSignal.any([leaseSignal, round.signal]), until);
        return json({ v: 1, profile: PROFILE, hintHash });
      }

      const expected = { r, p, roundId, b, c, space, friend, stream: stream.name, search: stream.search };
      protocol.checkCert(peer.cert, r, c, time);
      protocol.checkIncoming(request, stream.name, expected, time);
      deadline = Math.min(deadline, local.cert.until, peer.cert.until, request.exp);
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
      if (request.command.action === 'locate') {
        protocol.checkTarget(request, { ...expected, audience: b }, time);
        const used = await wait(signal, () => consumeLocate({ audience: b, r, proofId: request.proofId, exp: request.exp }, signal));
        requireThat(used === true, 'replay');
        current();
        const offers = hints.list(expected, blocked);
        const stop = AbortSignal.any([signal, ...offers.map(one => one.end.signal)]);
        const answer = {
          v: 1, profile: PROFILE, r, audience: b, generation: null, requestHash: protocol.digest(request),
          result: { action: 'locate', data: { hints: offers.map(one => one.hint) } },
          iat: now(), exp: Math.min(deadline, ...offers.map(one => one.until)),
        };
        const sig = await wait(stop, () => signLocated(answer, stop));
        const reply = { ...answer, sig };
        protocol.checkReply(reply, request, now());
        current();
        requireThat(!stop.aborted && now() < answer.exp, 'cancelled');
        return json(reply);
      }

      const offer = hints.lookup(expected, request.audience);
      requireThat(offer, 'unconfirmed');
      requireThat(!blocked.some(row => row.author === offer.hint.a));
      requireThat(typeof evidence.openAccept === 'function', 'unsupported');
      const { record, name, method, suffix, search } = protocol.delegationTarget(request, offer.id);
      const stop = AbortSignal.any([signal, offer.end.signal]);
      const response = await wait(stop, () => {
        requireThat(now() < offer.until, 'unconfirmed');
        sent = true;
        uncertainWrite = isWrite(request.command.action);
        return evidence.openAccept(record, name, {
          method, suffix, search, headers: JSON_HEADERS, body: bytes, signal: stop, delegateFriend: offer.id,
        });
      });
      const { status, body } = await readResponse(response, stop);
      if (status === 200) protocol.checkReply(protocol.decode('Reply', body), request, now());
      else {
        protocol.decode('Failure', body);
        if (uncertainWrite) throw failure('unknown');
      }
      current();
      requireThat(!stop.aborted && hints.lookup(expected, request.audience)?.end === offer.end, 'cancelled');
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
      end.abort();
    }
  };
}
