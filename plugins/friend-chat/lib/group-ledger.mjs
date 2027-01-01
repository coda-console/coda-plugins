// 群引擎的「账本」：当前个人身份的群日志（group-store.mjs）与它的进出。成员见 group-engine.mjs 的 startGroupEngine。
// - 签发：本人签一条群事件并随即入账；
// - 入账：别人送来的逐条验签后交给状态机；
// - 邀请验收：直连好友投来的首跳邀请逐条验签、沙箱状态机验收邀请人的入群证明，确认是这位好友发给本人的有效 admit 后当场签 join 入群，不问本人；
// - 非成员自证入群：来访者还不是成员时只收它推来的资格事件（夹带正文即 403），在本机状态的隔离副本上推演能让来访者本人有效入过群
//   （此刻在籍或已退群都行），才写入证明它所需的最小资格事件，否则 403、一条不写。
import { ACCORD, accordView } from './group-accord.mjs';
import { MAX_EVENTS, PAGE } from './group-constants.mjs';
import { EVENT_VERSION, GROUP_EVENT_KIND, GROUP_NEIGHBORS_KIND, MEMBERSHIP_TYPES, eventHash, eventId, groupEventProblem, originalOf, qualification, signerOf } from './group-events.mjs';
import { isMember } from './group-identity.mjs';
import { createGroupState } from './group-state.mjs';

export const MEMBERSHIP = new Set(MEMBERSHIP_TYPES);

/**
 * `ingested(group)`：群里有新入账；`joined(group, peer, from)`：本人刚凭 `peer` 投来的邀请入了群；`left(group, closed, from, owner)`：本人在另一台机器上退了群，`closed` 是刚结束的各期任期哈希，在群锁里调。
 * `store` 只由引擎切换身份时改。
 */
export function createLedger(coda, { accord, identity, transport, ingested, joined, left }) {
  const locks = new Map();
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });

  // 宿主验签过的才交给状态机；记录本身不合规（宿主答 invalid_input）的跳过，其余失败抛出，由同步循环从游标重来。
  async function verified(record) {
    try { return await accord.verify(originalOf(record)); } catch (e) { if (e?.code === 'invalid_input') return null; throw e; }
  }
  // `proof`：要与签出的这条一起入账的前置（已验签的 `{ record, signer }`），签不出就都不入账。
  async function issue(group, type, fields, { owner, from, check }, proof = []) {
    // 邀请要签在对方最近一次退群之后才有效：他的时钟比本机快时，只把这一条往后推，不带动本机之后的签发时间。
    const stamp = identity.stamp(), version = type === 'admit' ? Math.max(stamp, await from.leftAt(group, fields.invitee) + 1) : stamp;
    if (version > (identity.view.certUntil ?? Infinity)) throw fail('invalid_state', '对方最近一次退群的时间超出了本机签名证书的有效期，现在签不出有效的邀请，请等证书续期后再试');
    const event = { author: owner, kind: GROUP_EVENT_KIND, version, body: { v: EVENT_VERSION, group, type, ...fields } }, id = eventId(event);
    const problem = groupEventProblem({ ...event, id }, group);
    if (problem) throw fail('invalid_input', problem);
    check();
    const record = await accord.sign(owner, GROUP_EVENT_KIND, id, event.body, event.version);
    check(record.author);
    const result = (await from.ingest(group, [...proof, { record, signer: signerOf(record) }])).at(-1);
    if (result.status !== 'accepted') throw coda.error('internal_error', `本机签出的事件没能入账：${result.reason ?? result.status}`, { effects: 'unknown' });
    if (from === ledger.store) ledger.changed(group);
    return record;
  }

  const ledger = {
    store: null,
    known: new Set(),
    listeners: new Set(),
    requireStore() {
      if (!ledger.store) throw fail('invalid_state', '本机还没有绑定个人身份');
      return ledger.store;
    },
    // 同一个群的本机签发与游标落盘一个接一个。
    lock(group, run) {
      const result = (locks.get(group) ?? Promise.resolve()).then(run), tail = result.catch(() => {});
      locks.set(group, tail);
      tail.then(() => { if (locks.get(group) === tail) locks.delete(group); });
      return result;
    },
    emit(group) {
      for (const listener of ledger.listeners) try { listener({ group }); } catch {}
    },
    // 群里有新入账：收回撤回了的附件、叫醒长读、告诉监听、重对一遍邻居与连接。
    changed(group) {
      ledger.known.add(group);
      ingested(group);
      ledger.emit(group);
      transport.reconcileSoon();
    },
    // 群的路由视图（group-routing.mjs 的 buildGroupGraph 入参）：在籍的人、他们各台机器的邻居快照与本机 Accord 的好友、拉黑；没绑个人身份给 null。
    async routingView(group) {
      if (!ledger.store) return null;
      const selfAuthor = identity.root, { members, neighbors } = await ledger.store.info(group);
      return { selfAuthor, selfMachine: identity.machine, friends: identity.view.friends, blocked: identity.view.blocked, groupState: { members, neighbors } };
    },
    page: (group, after, limit) => ledger.store.exportEvents(group, { after, limit, blocked: identity.view.blocked }),
    async allEvents(group, from = ledger.store) {
      const all = [];
      for (let after; ;) {
        const page = await from.exportEvents(group, { after, limit: PAGE });
        all.push(...page.events);
        if (!page.more || !page.nextCursor) return all;
        after = page.nextCursor;
      }
    },

    // ---- 签发 ----------------------------------------------------------------------------------------------------------
    // 排队前固定个人根和账本。即便切回同一根，新加载的账本也不能接手旧操作。
    writer(owner = identity.root) {
      const from = ledger.store;
      function check(actual = identity.root) {
        if (from !== ledger.store || actual !== owner) throw fail('invalid_state', '个人身份已切换，请刷新并重新核对身份');
      }
      check();
      ledger.requireStore();
      // Accord 记录可能已经变了，引擎还在等 watch 通知或载入新账本。
      const verify = async () => check(accordView(await coda.get(ACCORD)).selfRoot);
      return { owner, from, check, verify };
    },
    async signMembership(group, type, fields, op, proof) {
      await op.verify();
      return issue(group, type, fields, op, proof);
    },
    async signContent(group, type, fields, op = ledger.writer()) {
      const term = await op.from.term(group, op.owner);
      if (!term) throw fail('invalid_state', '本机不是这个群的成员');
      return issue(group, type, { termHash: term.hash, ...fields }, op);
    },

    // ---- 入账 ----------------------------------------------------------------------------------------------------------
    // 结果与 `records` 逐条对应（至多 MAX_EVENTS 条），验签不过的记为 rejected。
    async receive(group, records, op) {
      const items = [], slots = [];
      for (const record of records.slice(0, MAX_EVENTS)) {
        const signer = record !== null && typeof record === 'object' ? await verified(record) : null;
        slots.push(signer ? items.push({ record: originalOf(record), signer }) - 1 : -1);
      }
      op?.check();
      const from = op?.from ?? ledger.store, owner = op?.owner ?? identity.root, before = await from.openEntries(group, owner);
      const results = items.length ? await from.ingest(group, items) : [];
      if (from === ledger.store && results.some(result => result.status === 'accepted')) {
        // 本人在另一台机器上退了群：这台随之停下，也帮着告诉它连得到的群友。
        if (before.length && !await from.term(group, owner)) transport.track(ledger.lock(group, () => left(group, before, from, owner)).catch(() => {}));
        ledger.changed(group);
      }
      return slots.map(index => (index < 0 ? { status: 'rejected', reason: '验签不过' } : results[index]));
    },

    // 验收直连好友 `peer` 投来的首跳邀请（形状已由 group-sync.mjs 核过），通过就当场签 join 入群，连同邀请人的入群证明落盘，给 `{}`；拒收给
    // `{ refusal: [status, message] }`。此刻签不了（个人证书过期等）什么都不记、给 503，由对方稍后重投。
    async admitInvite(group, events, admitHash, peer) {
      const op = ledger.writer(), { from, owner } = op;
      const refusal = await ledger.lock(group, async () => {
        if (isMember(await from.info(group), owner)) return [409, '本机已是这个群的成员'];
        // 沙箱里验收邀请人的入群证明：只收资格事件，每条都过宿主验签。
        const sandbox = createGroupState(group), accepted = new Set(), proof = [];
        for (const record of events) {
          if (record?.kind !== GROUP_EVENT_KIND || !MEMBERSHIP.has(record.body?.type)) return [400, '邀请只带资格事件'];
          const signer = await verified(record);
          if (!signer) return [400, '邀请里有事件验签不过'];
          proof.push({ record: originalOf(record), signer });
          for (const one of sandbox.accept(proof.at(-1).record, signer).appended) accepted.add(one.hash);
        }
        const admit = proof.find(({ record }) => eventHash(record) === admitHash)?.record;
        if (!accepted.has(admitHash) || admit.body.type !== 'admit' || admit.body.invitee !== owner
          || admit.author !== peer.author) return [403, '这不是这位好友发给你的有效邀请'];
        // 一封邀请只能用一次，本人在哪台机器上用过都算；退群之前签的邀请晚到也不能把人拉回去。
        if (await from.consumed(group, admitHash)) return [409, '邀请已用过'];
        if (admit.version <= await from.leftAt(group, owner)) return [409, '邀请早于最近一次退群'];
        try { await ledger.signMembership(group, 'join', { admitHash }, op, proof); } catch { return [503, '对方此刻不能入群，稍后再投']; }
        await from.setMeta(group, { pendingLeavePeers: [] });
        return null;
      });
      if (refusal) return { refusal };
      await joined(group, peer, from);
      return {};
    },

    // 非成员自证群籍的窄通道：只收资格事件与它本人的邻居快照，夹带正文或别的、有一条验签不过都整批拒收；在本机状态的隔离副本上
    // 推演，确实让来访者本人有效入过群（此刻在籍或已退群都行，漏收的进退群记录这样补上），才写入证明它所需的最小资格事件与它的邻居快照（判断与写入同在本群的串行里）；
    // 否则一条不写、不转发。拒收给 `{ refusal: [status, message] }`，收下给与 `records` 逐条对应的 `{ results }`。
    async enter(group, records, peer) {
      const items = [], slots = [];
      for (const record of records) {
        if (record?.kind === GROUP_NEIGHBORS_KIND && record.author !== peer.author) { slots.push(-1); continue; }
        if (record?.kind !== GROUP_NEIGHBORS_KIND && !(record?.kind === GROUP_EVENT_KIND && MEMBERSHIP.has(record.body?.type))) return { refusal: [403, '非成员只能推资格事件'] };
        const signer = await verified(record);
        if (!signer) return { refusal: [403, '推来的事件验签不过'] };
        slots.push(items.push({ record: originalOf(record), signer }) - 1);
      }
      const results = await ledger.store.enter(group, items, peer);
      if (!results) return { refusal: [403, '这些资格事件不能让来访者入群'] };
      if (results.some(result => result.status === 'accepted')) ledger.changed(group);
      return { results: slots.map(index => index < 0 ? 'rejected' : results[index].status) };
    },

    // 对方还不认本机在籍时推过去的本人入群证明与本机邻居快照；本人没入过这个群给 null。
    async introduction(group) {
      const from = ledger.store;
      if (!await from.entered(group, identity.root)) return null;
      const mine = (await from.info(group)).neighbors.filter(record => record.author === identity.root && signerOf(record) === identity.machine);
      return { events: qualification(await ledger.allEvents(group, from), identity.root), neighbors: mine };
    },
  };
  return ledger;
}
