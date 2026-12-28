// 好友对话的运行时：把 coda/accord@1 里的 friend-chat/event 同步进本机投影，投影成 coda/session@1 记录，
// 实现 read、post，并以 avatar 流服务供应几何纹头像、以 attachment 流服务供应对话里的附件。
// 引用、提及随消息一起签，撤回、回应各签一条，读出来的样子与发之前的核对都在 interactions.mjs。
// 发附件时先把上传收进自己的存储再签名发布，没发成就撤回登记（sendAttached）。
// 单聊的「正在输入」：App 经 draft 流写来的草稿只取在不在输入，由 typing.mjs 转给对方；对方在输入时写进那条记录的 status.activity。
// 好友发来的附件自动取回：要取哪些由已存的消息与附件存储现推（wanted），什么时候取由 fetcher.mjs 管。
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { attachmentParts, buildChangeEvent, buildMessageEvent, EVENT_KIND, groupParts, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_PREVIEW_BYTES, MAX_VOICE_SECONDS, outgoingAttachment, outgoingMedia,
  outgoingParts } from './envelope.mjs';
import { identityTitles, isAuthor } from '@coda-console/protocol/accord';
import { parseAddress, recordOf } from '@coda-console/protocol/address';
import { readFrames } from '@coda-console/protocol/frames';
import { createFetcher } from './fetcher.mjs';
import { fileResponse } from './file-response.mjs';
import { accordView, directPeers } from './group-accord.mjs';
import { dmConversationId, isDmId, renderIdenticonPng, resolveAccordPeers } from './identity.mjs';
import { accepted, checkInput, peopleIn, present } from './interactions.mjs';
import { createStore, fitting, storedRoots } from './store.mjs';
import { runAll } from './teardown.mjs';
import { createTyping } from './typing.mjs';

export const SESSION = 'coda/session@1';
const ACCORD = { kind: 'coda/accord@1', id: 'local' };
const AVATAR = 'avatar', ATTACHMENT = 'attachment';
const AVATAR_PATH = /^\/ed25519\/([0-9a-f]{64})\.png$/;
const AVATAR_CACHE = 256;
// 附件服务的路径：`/<本机个人身份>/<dm 或 grp>/<会话 ID 其余部分>/<sha256>`，指针因此只在那一个对话里有效。
const ATTACHMENT_PATH = /^\/([0-9a-f]{64})\/(dm|grp)\/([0-9a-f]{32})\/([0-9a-f]{64})$/;
const MACHINE = 'coda/machine@1', PLUGIN = 'friend-chat', PROVIDE = 'friend-chat.provideSessions', SHARE = 'friend-chat.shareTyping';
const RECORD_ID = /^(?:coda:\/\/sessions\/)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
// 会话的写法：裸 UUID、`coda://sessions/<UUID>` 或新址 `coda://coda.session/external/<UUID>`（不带参数），给回记录 ID；别的给 undefined。
function recordIdOf(text) {
  const address = parseAddress(text);
  if (address) return address.parameters.length ? undefined : recordOf(address, SESSION)?.id;
  return typeof text === 'string' ? RECORD_ID.exec(text)?.[1].toLowerCase() : undefined;
}
const KEY = /^(ed25519:[0-9a-f]{64}):(ed25519:[0-9a-f]{64})$/;
const GROUP_KEY = /^(ed25519:[0-9a-f]{64}):(grp:[0-9a-f]{32})$/;
const MAX_DELAY = 2 ** 31 - 1;
const SWITCHED = '本机已换成另一个个人身份，这段对话只能查看';
const EXPIRED = '本机签名证书已过期，打开客户端后自动续期';
const NOT_FRIEND = '对方已不是你的好友';
const LEFT = '你已不在这个群里，历史消息仍可查看';
const RETRY_FIRST = 5000, RETRY_MAX = 60000;
// 这里的对话收哪些附件：`read` 的 `accept` 要了才答；语音写在能发的会话的 status.accepts。
const ATTACHMENTS = { types: ['image', 'video', 'file'], maxSize: MAX_ATTACHMENT_BYTES, maxCount: MAX_ATTACHMENTS };
const VOICE = { audio: { maxDuration: MAX_VOICE_SECONDS } };
// 附件还没取到时给用户看的话。
const WAITING = { soon: '正在取回', away: '等对方的电脑上线后取回' };

const hexOf = author => author.slice('ed25519:'.length);
// 单聊运行时只认这两人之间的 dm 会话；grp: 等别的会话不入库、不投影。
const isDm = (root, peer, conv) => isAuthor(peer) && peer !== root && conv === dmConversationId(root, peer);
const keyOf = (root, peer) => `${root}:${peer}`;
function parseKey(key) {
  const match = typeof key === 'string' ? KEY.exec(key) : null;
  return match && match[1] !== match[2] ? { root: match[1], peer: match[2] } : null;
}
// 群会话的 key：`${root}:${groupId}`，群 ID 以 grp: 开头，不会撞单聊的 `${root}:${peer}`。
function parseGroupKey(key) {
  const match = typeof key === 'string' ? GROUP_KEY.exec(key) : null;
  return match && { root: match[1], group: match[2] };
}

// 由调用 ID 派生的事件 ID（UUID 形状）：同一个调用 ID 重来得到同一个，发布幂等。
function eventIdOf(callId) {
  const b = createHash('sha256').update(`friend-chat/post\n${callId}`).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50; b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// 一条会话记录是不是好友单聊：远端条目没有 key，身份只能从随记录共享的参与者与容器元数据里读。
function dmOf(entry) {
  if (entry.plugin !== PLUGIN) return null;
  const people = (entry.status?.participants ?? []).filter(one => one?.kind === 'person');
  const [sender, peer] = [people.find(one => one.self === true), people.find(one => one.self !== true)];
  if (people.length !== 2 || !sender || !peer || !isAuthor(sender.id) || !isAuthor(peer.id) || sender.id === peer.id) return null;
  // 单聊的容器就是本机身份；群容器（`${root}:groups`）与没有容器的记录都不是单聊，两人群也不例外。
  if (entry.spec?.container?.id !== sender.id) return null;
  if (entry.key !== undefined) {
    const parsed = parseKey(entry.key);
    if (parsed?.root !== sender.id || parsed.peer !== peer.id) return null;
  }
  const person = one => ({ id: one.id, name: one.name ?? one.id });
  return { sender: person(sender), peer: person(peer) };
}

/** `coda`：插件宿主；`clock`：`{ now, setTimer, clearTimer }`，测试注入；`groups`：群引擎（group-engine.mjs），群会话与单聊由这里统一投影。 */
export async function startService(coda, { now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, groups = null } = {}) {
  const stateDir = coda.plugin.state;
  // peerTyping：对方此刻在输入的单聊，只在内存里。
  const stores = new Map(), avatars = new Map(), peerTyping = new Set();
  let accord = null, published = null, timer = null, retry = null, attempts = 0, failure = null, stopped = false, activated = false, refreshAccord = false;
  let queue = Promise.resolve(), loop = null, dirty = false, provide = true, share = true, typingWatch = null, settingsWatch = null, groupWatch = null, needIngest = true;

  const storeOf = groups?.directStore ?? (root => { if (!stores.has(root)) stores.set(root, createStore(stateDir, root)); return stores.get(root); });
  // 同步与 post 的写库、写记录一个接一个。
  const exclusive = run => { const result = queue.then(run); queue = result.catch(() => {}); return result; };
  const avatarOf = author => coda.pointer(AVATAR, `ed25519/${hexOf(author)}.png`, { mime: 'image/png' });

  // 给 `root` 的对话 `context`（单聊会话 ID 或群 ID）里的附件造指针。
  const pointerIn = (root, context) => ({ sha256, size, mime }) =>
    coda.pointer(ATTACHMENT, `${hexOf(root)}/${context.replace(':', '/')}/${sha256}`, { size, sha256, ...(mime ? { mime } : {}) });

  // 证书在 current 时刻是否落在有效窗口 from <= current <= until 内（与宿主一致；缺的一端不限）。
  const within = (certificate, current) => !(Number.isFinite(certificate?.from) && current < certificate.from)
    && !(Number.isFinite(certificate?.until) && current > certificate.until);
  // 此刻的准入：`{ peers, certificate, inWindow, canSign }`；inWindow 是采样此刻证书是否在有效窗口内，canSign 另要它。
  function standing(entry) {
    const peers = resolveAccordPeers(entry), certificate = entry?.status?.certificate ?? null;
    const inWindow = certificate !== null && within(certificate, now());
    return { peers, certificate, inWindow, canSign: peers.canSign && inWindow };
  }
  // 这段对话此刻不能发的原因；能发为 null。
  function blocker({ peers, canSign }, root, peer) {
    if (peers.selfRoot === null) return peers.reason;
    if (root !== peers.selfRoot) return SWITCHED;
    if (!canSign) return peers.reason ?? EXPIRED;
    const friend = peers.friends.find(one => one.author === peer);
    return friend?.eligible ? null : friend?.unreachableReason ?? NOT_FRIEND;
  }

  // 读 Accord 里全部 friend-chat/event（version 是签名者的时间，补同步的旧消息会排在后面，所以每次翻完所有页），
  // 只收此刻可对话的好友的、还没存下原件的；翻完后入库，新的按发送先后依次拿递增的 localSeq，只有旧样子的顺带补回原件。
  async function ingest(peers) {
    const selfRoot = peers.selfRoot, store = storeOf(selfRoot);
    const byConv = new Map();
    for (const friend of peers.friends) if (friend.eligible) byConv.set(dmConversationId(selfRoot, friend.author), friend.author);
    const batches = new Map(), cursors = new Set();
    let cursor;
    do {
      const read = await coda.query(ACCORD, 'records', { kind: EVENT_KIND, limit: 200, ...(cursor ? { cursor } : {}) });
      for (const record of read?.records ?? []) {
        // 作者是自己就按 conv 反查对端，否则 conv 必须正是与作者的单聊。
        const peer = byConv.get(record?.body?.conv);
        if (!peer || (record.author !== selfRoot && record.author !== peer) || await store.hasOriginal(record.body.conv, record.author, record.body.id)) continue;
        if (!batches.has(peer)) batches.set(peer, []);
        batches.get(peer).push(record);
      }
      cursor = read?.nextCursor;
      if (cursors.has(cursor)) break;
      cursors.add(cursor);
    } while (cursor);
    for (const [conv, peer] of byConv) {
      if (!provide) return;
      if (batches.has(peer)) await store.ingestAll(batches.get(peer), peer);
      // 消息到了就不再显示他在输入；还在打的，下一次心跳又写上。
      if (batches.get(peer)?.some(({ author, body }) => author === peer && body.type === 'message')) peerTyping.delete(conv);
      groups?.directRead(conv, selfRoot, batches.has(peer));
    }
  }

  // 这一刻应有的 coda/session@1 记录：key → { spec, status }。
  async function projection(state) {
    const { selfRoot } = state.peers, entries = new Map();
    const roots = new Set(await storedRoots(stateDir));
    if (selfRoot) roots.add(selfRoot);
    const headsOf = new Map();
    for (const root of roots) {
      const heads = new Map();
      for (const { conv, peer, head } of await storeOf(root).conversations()) if (isDm(root, peer, conv)) heads.set(peer, head);
      if (root === selfRoot) for (const friend of state.peers.friends) if (friend.eligible && !heads.has(friend.author)) heads.set(friend.author, null);
      headsOf.set(root, heads);
    }
    // 展示名按本机身份、当前好友与历史会话的全部对端一起算：同昵称且尾号相撞时向左加位。
    // 本机的群：在籍的，或已退出但本地有过文本消息的（不因历史发言此刻都被拉黑隐藏而撤下）。
    const groupRoot = groups?.selfRoot() ?? null, listed = [];
    if (groupRoot) for (const info of await groups.listGroups()) {
      if (info.active || info.history) listed.push({ ...info, head: await groups.head(info.group) });
    }
    // 本人几台机器都有这些群，只由其中一台发布会话。
    const claimed = groups?.claimSessions ? await groups.claimSessions(listed.map(one => one.group), provide) : null;
    const titles = identityTitles([...roots, ...state.peers.friends.map(friend => friend.author), ...[...headsOf.values()].flatMap(heads => [...heads.keys()]),
      ...listed.flatMap(one => one.members.map(member => member.author))]);
    for (const [root, heads] of headsOf) {
      for (const [peer, head] of heads) {
        const reason = blocker(state, root, peer);
        if (reason !== null && head === null) continue;
        entries.set(keyOf(root, peer), {
          spec: { title: titles.get(peer), container: { id: root, title: '好友对话' } },
          status: {
            participants: [
              { id: root, name: titles.get(root), kind: 'person', self: true, avatar: avatarOf(root) },
              { id: peer, name: titles.get(peer), kind: 'person', avatar: avatarOf(peer) },
            ],
            notify: true,
            ...(head === null ? {} : { head }),
            ...(reason === null && peerTyping.has(dmConversationId(root, peer)) ? { activity: { participant: peer, text: '正在输入…' } } : {}),
            ...(reason === null ? { state: 'active', ...(groups ? { accepts: VOICE } : {}) } : { state: 'unreachable', reason }),
          },
        });
      }
    }
    const container = { id: `${groupRoot}:groups`, title: '群聊' };
    for (const one of listed) {
      if (claimed && !claimed.has(one.group)) continue;
      const reason = !one.active ? LEFT : state.canSign ? null : state.peers.reason ?? EXPIRED;
      entries.set(`${groupRoot}:${one.group}`, {
        spec: { title: one.title, container },
        status: {
          participants: one.members.map(({ author }) => ({
            id: author, kind: 'person', name: titles.get(author), ...(author === groupRoot ? { self: true } : {}), avatar: avatarOf(author) })),
          notify: true,
          ...(one.head === null ? {} : { head: one.head }),
          ...(reason === null ? { state: 'active', ...(groups ? { accepts: VOICE } : {}) } : { state: 'unreachable', reason }),
        },
      });
    }
    return entries;
  }

  // 首次整份 replace（清掉上次运行留下的），之后只写变了的、撤下没了的；写失败下次再整份对齐。写完按这轮的快照排到期重算。
  async function project() {
    if (!provide) return withdraw();
    const state = standing(accord), entries = await projection(state);
    if (!provide) return withdraw();
    const next = new Map([...entries].map(([key, value]) => [key, JSON.stringify(value)]));
    try {
      if (published === null) {
        await coda.replace(SESSION, [...entries].map(([key, value]) => ({ key, ...value })));
      } else {
        for (const [key, json] of next) if (published.get(key) !== json) await coda.put({ kind: SESSION, key }, entries.get(key));
        for (const key of published.keys()) if (!next.has(key)) await coda.delete({ kind: SESSION, key });
      }
      published = next;
    } catch (e) { published = null; throw e; }
    arm(state);
  }

  // 关了会话投影：撤下本插件在本机发布的会话记录（状态目录里的历史文件不动），也不再排到期重算。
  async function withdraw() {
    await groups?.claimSessions?.([], false);
    if (timer !== null) clearTimer(timer);
    timer = null;
    if (published?.size === 0) return;
    try { await coda.replace(SESSION, []); published = new Map(); } catch (e) { published = null; throw e; }
  }

  // 证书生效、到期 Accord 都不推送变更：只读一次时钟，此刻是否在有效窗口与这轮采样时不一致（写投影期间跨过了
  // from 或 until）就重读 Accord 再算一轮；还没到 from 就在 from 重读，在有效窗口内就在越过 until 的那一刻重读。
  function refresh() { refreshAccord = true; request(); }
  function arm(state) {
    if (timer !== null) clearTimer(timer);
    timer = null;
    const { certificate } = state;
    if (stopped || !certificate) return;
    const current = now(), inWindow = within(certificate, current);
    if (inWindow !== state.inWindow) { refresh(); return; }
    const delay = Number.isFinite(certificate.from) && current < certificate.from ? certificate.from - current
      : inWindow && Number.isFinite(certificate.until) ? certificate.until - current + 1 : null;
    if (delay !== null) timer = setTimer(() => { timer = null; refresh(); }, Math.min(delay, MAX_DELAY));
  }

  // 要重读就先重读 Accord；重读失败时先拿缓存的快照按此刻的时钟收紧投影，再留着标志抛出走退避重试。
  // 本机能签名时才收新记录，不能签或对端失格期间只投影已有历史。
  async function syncOnce() {
    if (!provide) return withdraw();
    if (refreshAccord) {
      try { accord = await coda.get(ACCORD); } catch (e) { if (accord !== null) await project(); throw e; }
      refreshAccord = false;
      if (!provide) return withdraw();
    }
    const state = standing(accord), fetching = needIngest;
    needIngest = false;
    if (fetching && state.peers.selfRoot !== null && state.canSign) await ingest(state.peers);
    await project();
    return !fetching;
  }

  // 激活后的同步失败：退避重试（5 秒起翻倍、封顶 60 秒），成功或停止时清掉。
  function retryLater() {
    if (retry !== null) clearTimer(retry);
    const delay = Math.min(RETRY_FIRST * 2 ** attempts++, RETRY_MAX);
    retry = setTimer(() => { retry = null; request(); }, delay);
  }

  // 要一轮同步：正在同步时只记下 dirty，跑完再跑一轮。最后一轮的失败记在 failure。`ingest` 为 false 时只重算投影（群里的变化不用重扫私聊账本）。
  function request(ingest = true) {
    dirty = true;
    needIngest ||= ingest;
    loop ??= (async () => {
      while (dirty && !stopped) {
        dirty = false;
        try {
          // 只重算投影、没扫私聊账本的一轮，不能清掉还没做完的私聊入账重试。
          if (!await exclusive(syncOnce)) {
            failure = null; attempts = 0;
            if (retry !== null) clearTimer(retry);
            retry = null;
          }
        } catch (e) {
          failure = e;
          if (!stopped && activated) { console.error('[friend-chat] 同步失败：', e?.message ?? e); retryLater(); }
        }
        fetcher?.refresh();
      }
      loop = null;
    })();
    return loop;
  }

  // ---- 附件 ------------------------------------------------------------------------------------------------------------
  // 单聊里的一条附件消息此刻去哪取：发送机器的公钥；null 是此刻拨不到（那台没绑定、消息没写明），undefined 是取不到了（自己发的、已不是好友）。
  async function directFiles(root, conv) {
    const { peer, messages } = await storeOf(root).attached(conv), { selfRoot, friends, blocked } = accordView(accord);
    const known = root === selfRoot && !blocked.has(peer) && friends.some(friend => friend.author === peer), machines = directPeers(accord).get(conv)?.machines;
    return messages.map(message => ({ ...message, from: message.author !== peer || !known ? undefined : machines?.has(message.machine) ? message.machine : null }));
  }
  // 群里同上：在籍成员从签发那条消息的机器取；自己发的（含本人另一台发的）、自己或对方已退群的取不到了。
  async function groupFiles(root, group) {
    if (groups.selfRoot() !== root) return [];
    const messages = await groups.attachedMessages(group), { active, members } = await groups.getGroup(group);
    return messages.map(message => ({ ...message, from: message.author !== root && active && members.some(member => member.author === message.author) ? message.machine : undefined }));
  }
  // 一段对话里没撤回的消息带着的每份附件与预览图，新的在前，原件紧跟在自己的预览图后面；形状见 fetcher.mjs，另带描述里的 mime 与来处 from。
  async function filesIn(root, context) {
    const direct = isDmId(context), messages = await (direct ? directFiles : groupFiles)(root, context);
    return messages.flatMap(({ id, author, from, attachments }) => {
      // 按消息各算一次取件：撤回后又发来同一份，不受上一条被回过「没有」的影响。
      const source = `${context}\n${author}\n${from}`;
      const file = ({ sha256, size, mime }, more) => ({ context, author, from, source, key: `${source}\n${id}\n${sha256}\n${size}`, sha256, size, mime, ...more,
        fetch: options => direct ? groups.cacheDirectAttachment({ peer: author, machine: from, sha256, size, ...options })
          : groups.cacheGroupAttachment({ group: context, fromAuthor: author, fromMachine: from, sha256, size, ...options }) });
      return attachments.flatMap(({ preview, ...original }) => {
        const first = preview && file(preview);
        return first ? [first, file(original, { after: first.key })] : [file(original)];
      });
    });
  }
  // 此刻该取的：可对话的好友与在籍的群里，拨得到、本机还没有的。每次现推，不另存。
  async function wanted() {
    if (!provide) return [];
    const { selfRoot } = accordView(accord), held = await groups.heldAttachments(), found = new Map();
    const contexts = [...directPeers(accord).keys(), ...(await groups.listGroups()).filter(one => one.active).map(one => one.group)];
    for (const context of contexts) for (const one of await filesIn(selfRoot, context)) {
      if (one.from && !held(context, one.sha256) && !found.has(one.key)) found.set(one.key, one);
    }
    // 算的途中关了显示也不再取。
    return provide ? [...found.values()] : [];
  }
  const fetcher = groups && createFetcher({ wanted, now, setTimer, clearTimer });

  // ---- 正在输入 --------------------------------------------------------------------------------------------------------
  const typing = groups && createTyping({ now, setTimer, clearTimer, open: groups.openTyping,
    peerOf: conv => (provide && share && standing(accord).canSign ? directPeers(accord).get(conv) : undefined) });
  function setPeerTyping(conv, on) {
    if (peerTyping.has(conv) === on) return;
    if (on) peerTyping.add(conv); else peerTyping.delete(conv);
    request(false);
  }
  // 输入框的草稿流：单聊只看在不在输入，群聊收下不理。
  async function draft(request, ctx) {
    guard(ctx);
    const parsed = parseKey(ctx.record?.key), conv = parsed && dmConversationId(parsed.root, parsed.peer), source = { frames: 0 };
    let broken = true;
    try {
      for await (const { text, version, steps } of readFrames(request.body)) {
        if (typeof text !== 'string' || !Number.isSafeInteger(version)) return refusal(400, 'invalid_input', '草稿帧不合法');
        source.frames++;
        if (conv) typing?.frame(conv, source, { text, version, steps });
      }
      broken = false;
    } catch { return refusal(400, 'invalid_input', '草稿流中断，或有一帧读不出来'); } finally { typing?.ended(conv, source, broken); }
    return Response.json({});
  }

  const refusal = (status, code, message) => Response.json({ error: { code, message } }, { status, headers: { 'cache-control': 'no-store' } });
  // 对话里的附件：有就给（200／206），还没取到 409，取不到 404。只认这段对话的消息里确有的那份，访客也不给。
  async function attachment(request, ctx) {
    guard(ctx);
    if (ctx.caller?.principal?.owner === false) throw coda.error('forbidden', '好友对话的附件不给访客', { effects: 'none' });
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
    const url = new URL(request.url), [, hex, kind, id, sha256] = (url.search ? null : ATTACHMENT_PATH.exec(url.pathname)) ?? [], context = `${kind}:${id}`;
    const found = hex ? (await filesIn(`ed25519:${hex}`, context)).filter(one => one.sha256 === sha256) : [];
    const file = found.length ? await groups.openAttachment({ context, sha256 }) : null;
    if (file) return fileResponse(request, file, found[0].mime);
    const states = found.map(one => one.from === undefined ? 'gone' : one.from === null ? 'away' : fetcher.state(one));
    const waiting = ['soon', 'away'].find(state => states.includes(state));
    return waiting ? refusal(409, 'not_ready', WAITING[waiting]) : refusal(404, 'not_found', '没有这个附件，或已经取不到');
  }

  // 其他插件不能读写好友私聊；本机客户端经宿主来的调用没有 caller.plugin。
  function guard(ctx) {
    if (ctx?.caller?.plugin && ctx.caller.plugin !== 'friend-chat') throw coda.error('forbidden', '好友私聊不允许其他插件读写', { effects: 'none' });
  }

  // 同一段对话（群 ID 或单聊会话 ID）里的发送一条接一条。
  const posting = new Map();
  function inOrder(context, run) {
    const result = (posting.get(context) ?? Promise.resolve()).then(run), tail = result.catch(() => {});
    posting.set(context, tail);
    tail.then(() => { if (posting.get(context) === tail) posting.delete(context); });
    return result;
  }

  // 上传自带的预览图（原件旁边的 `<id>.preview.jpg`）；没有、读不到或大小不合就当没有。
  async function previewOf({ id, path, preview }) {
    if (!preview) return null;
    const bytes = await readFile(join(dirname(path), `${id}.preview.jpg`)).catch(() => null);
    return bytes?.length && bytes.length <= MAX_PREVIEW_BYTES ? bytes : null;
  }

  // 带附件的发送：各个上传都核对过，原件与预览图都收进自己的存储（`where` 是哪段对话），才由 `send(描述)` 签名发布。
  // 明确没发出就撤回这次新加的登记；结果未知的留着，消息可能已经发出，对方要来取。`arrived()` 说这条消息入库了没有。
  async function sendAttached(files, where, signal, arrived, send) {
    const batch = { arrived }, take = source => groups.takeInAttachment({ ...where, ...source, signal, batch });
    let sending = false;
    try {
      const outgoing = [], attachments = [];
      for (const part of files) {
        const upload = await coda.protocols.upload(part.upload);
        outgoing.push({ upload, shown: outgoingAttachment(part, upload) });
      }
      for (const { upload, shown } of outgoing) {
        const original = await take({ path: upload.path }), bytes = shown.type === 'audio' ? null : await previewOf(upload);
        attachments.push({ ...shown, ...original, ...(bytes ? { preview: { ...await take({ bytes }), mime: 'image/jpeg' } } : {}) });
      }
      sending = true;
      return await send(attachments);
    } catch (e) {
      if (sending && e?.effects === 'unknown') throw e;
      await groups.releaseAttachments(batch, where.group ?? where.conv).catch(error => console.error('[friend-chat] 没发成的附件没能撤回登记：', error?.message ?? error));
      if (signal.aborted) throw signal.reason;
      throw e?.effects === 'none' ? e : coda.error('unavailable', `附件没能收下：${e?.message ?? e}`, { effects: 'none' });
    }
  }

  // 群会话记录的 key 只认本机引擎此刻在用的个人身份。
  function groupOf(ctx) {
    const parsed = parseGroupKey(ctx.record?.key);
    if (parsed && groups?.selfRoot() === parsed.root) return parsed;
    if (parsed) throw coda.error('not_found', '会话不存在', { effects: 'none' });
    return null;
  }

  async function readGroup({ root, group }, input) {
    const page = await groups.readMessages(group, input), { members } = await groups.getGroup(group);
    const titles = identityTitles([root, ...members.map(member => member.author), ...peopleIn(page.messages)]);
    // 撤回了的与改动那一行只有文字，别的都给片段。
    const partsOf = ({ text, parts, about, recalled }, attachments) => about || recalled ? {}
      : { parts: attachments ? attachmentParts(parts, attachments, pointerIn(root, group)) : groupParts(text, parts) };
    const messages = page.messages.map(({ attachments, late, ...message }) => ({ ...present(message, input.accept, titles), senderName: titles.get(message.sender), ...partsOf(message, attachments) }));
    // 字节预算按最终返回的消息算（senderName 与 parts 让每条更大）：放不下就从远离读取方向的一头少给，至少一条，`more` 置真。
    const kept = fitting(messages, input.after === undefined);
    if (kept === messages.length) return { ...page, messages };
    const shown = input.after === undefined ? messages.slice(messages.length - kept) : messages.slice(0, kept);
    return { messages: shown, cursor: shown.at(-1).cursor, more: true };
  }

  async function read(input, ctx) {
    guard(ctx);
    const page = await readPage(input, ctx), wants = what => input.accept?.includes(what);
    return { ...page, ...(groups && wants('attachments') ? { attachments: ATTACHMENTS } : {}), ...(wants('interactions') ? { interactions: await interactionsIn(ctx) } : {}) };
  }

  // 这段对话此刻收哪些互动；此刻不能发的（退群、不再是好友、换了身份、证书失效）给空的，读的一方靠它分清「认得改动但没有入口」与旧版的不答。
  async function interactionsIn(ctx) {
    const inGroup = groupOf(ctx), state = standing(accord);
    if (inGroup) return state.canSign && (await groups.getGroup(inGroup.group)).active ? accepted({ group: true }) : {};
    const { root, peer } = parseKey(ctx.record.key);
    return blocker(state, root, peer) === null ? accepted({ group: false }) : {};
  }

  async function readPage(input, ctx) {
    const inGroup = groupOf(ctx);
    if (inGroup) return readGroup(inGroup, input);
    const parsed = parseKey(ctx.record?.key);
    if (!parsed) throw coda.error('not_found', '会话不存在', { effects: 'none' });
    const conv = dmConversationId(parsed.root, parsed.peer);
    return storeOf(parsed.root).readMessages(conv, input, pointerIn(parsed.root, conv));
  }

  // 群里发文字、附件（`media`，见 outgoingMedia）、只当提到的引用（不带 target）与撤回、回应：已退群或本机证书不能签名时不写入、不改 head。
  // 同一次调用重跑靠签进事件的 `call` 认出已签过的那条。
  async function postGroup({ root, group }, input, ctx, media) {
    const call = eventIdOf(ctx.id), before = await groups.postedMessage(group, call);
    if (before) return { message: before };
    const parts = media ? [] : outgoingParts(input.text, input.parts?.length ? input.parts : undefined);
    if (parts.some(part => part.target)) throw coda.error('unsupported', '群里还不能把东西给大家用，只能提到', { effects: 'none' });
    const { active } = await groups.getGroup(group), state = standing(await coda.get(ACCORD));
    if (!active) throw coda.error('invalid_state', LEFT, { effects: 'none' });
    if (!state.canSign) throw coda.error('invalid_state', state.peers.reason ?? EXPIRED, { effects: 'none' });
    // 同一个群的 post 一条接一条：落盘、发布 head、返回 cursor 三步做完下一条才开始，返回的 cursor 就是当时发布的 head。
    return inOrder(group, async () => {
      const { sent: already, author } = await groups.checkInteraction(group, input);
      if (already) return { message: already };
      // 回复谁就算 @ 了谁；只留此刻在籍的，去掉自己。
      const { members } = await groups.getGroup(group), here = new Set(members.map(member => member.author));
      const mentions = [...(input.mentions ?? []), author].filter(id => id !== root && here.has(id));
      const say = async (referenced, attached) => {
        if (ctx.signal.aborted) throw ctx.signal.reason;
        try { return await groups.sendText(group, input.text, referenced, { ...attached, replyTo: input.replyTo, mentions, about: input.about, call }); } catch (e) {
          if (e?.effects === 'none') throw coda.error(e.code ?? 'unavailable', e.message, { effects: 'none' });
          throw coda.error('unknown', e?.message ?? String(e), { effects: 'unknown' });
        }
      };
      const sent = media ? await sendAttached(media.files, { group }, ctx.signal, () => groups.postedMessage(group, call), attachments => say(undefined, { attachments, caption: media.caption }))
        : await say(parts.some(part => part.type === 'reference') ? parts : undefined);
      await exclusive(project);
      // 与 read 里同一条消息的 id（`作者/事件哈希`）一致。
      return { message: { id: `${root}/${sent.id.slice(group.length + 1)}`, cursor: sent.cursor } };
    });
  }

  async function post(input, ctx) {
    guard(ctx);
    const inGroup = groupOf(ctx), parsed = inGroup ? null : parseKey(ctx.record?.key);
    if (!inGroup && !parsed) throw coda.error('not_found', '会话不存在', { effects: 'none' });
    if (ctx.signal.aborted) throw ctx.signal.reason;
    const media = groups && outgoingMedia(input.parts ?? []);
    if (!media && (input.parts ?? []).some(part => part.type !== 'text' && part.type !== 'reference')) throw coda.error('unsupported', '好友对话只能发文字、引用、图片、视频、文件与语音', { effects: 'none' });
    checkInput(input, { group: Boolean(inGroup) });
    if (input.about === undefined && (typeof input.text !== 'string' || !input.text || !input.text.isWellFormed())) throw coda.error('invalid_input', '消息文本须为非空的合法 UTF-8 字符串', { effects: 'none' });
    if (inGroup) return postGroup(inGroup, input, ctx, media);
    const { root, peer } = parsed, store = storeOf(root), conv = dmConversationId(root, peer), eventId = eventIdOf(ctx.id);
    // 已发出：不再看 signal，入库并推进 head；watch 先入库了也拿到同一个 localSeq。
    const posted = async record => {
      const { localSeq } = await exclusive(async () => {
        const result = await store.ingest(record, peer);
        groups?.reclaimDirect(conv, root);
        await project();
        return result;
      });
      return { message: { id: `${root}/${eventId}`, cursor: String(localSeq) } };
    };
    // 同一次调用重跑：已入库，或已签进账本还没入库的，就是那一条，不另签（重签会换掉 sentAt，回应的先后就变了）。
    const before = await store.posted(conv, eventId);
    if (before) return { message: before };
    const { records } = await coda.query(ACCORD, 'records', { kind: EVENT_KIND, author: root, id: `${conv}/${eventId}` });
    if (records.length) return posted(records[0]);
    const entry = await coda.get(ACCORD), reason = blocker(standing(entry), root, peer);
    if (reason !== null) throw coda.error('invalid_state', reason, { effects: 'none' });
    // 签名发布，给要入库的原件。
    const publish = async ({ recordId, body }) => {
      if (ctx.signal.aborted) throw ctx.signal.reason;
      let version;
      try {
        ({ version } = await ctx.call(ACCORD, 'publish', { kind: EVENT_KIND, id: recordId, body, audience: [peer], expectAuthor: root }, { id: `publish:${ctx.id}` }));
      } catch (e) {
        // 确知没发出才算取消或照原码失败；发没发出不确定的，即便已取消也是结果未知。
        if (e?.effects === 'none') {
          if (ctx.signal.aborted) throw ctx.signal.reason;
          throw coda.error(e.code ?? 'unavailable', e.message, { effects: 'none' });
        }
        throw coda.error('unknown', e?.message ?? String(e), { effects: 'unknown' });
      }
      return { author: root, id: recordId, version, body };
    };
    if (input.about) return inOrder(conv, async () => {
      const { sent, last } = await store.check(conv, input);
      if (sent) return { message: sent };
      // 自己对同一条、同一个表情的先后只看 sentAt，时钟没走也要比上一次的大。
      return posted(await publish(buildChangeEvent({ conv, id: eventId, sentAt: last ? Math.max(now(), last[0] + 1) : now(), about: input.about })));
    });
    const { author } = await store.check(conv, input);
    typing?.posted(conv);
    const say = content => publish(buildMessageEvent({ conv, id: eventId, sentAt: now(), text: input.text, replyTo: input.replyTo, mentions: author === peer ? [peer] : [], ...content }));
    if (!media) return posted(await say({ parts: input.parts?.length ? input.parts : undefined }));
    const { selfMachine: machine } = accordView(entry);
    return inOrder(conv, async () => posted(await sendAttached(media.files, { conv }, ctx.signal, () => store.posted(conv, eventId), attachments => say({ caption: media.caption, attachments, machine }))));
  }

  function avatar(request) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
    const url = new URL(request.url), match = url.search ? null : AVATAR_PATH.exec(url.pathname);
    if (!match) return new Response(null, { status: 404 });
    let png = avatars.get(match[1]);
    if (!png) {
      png = renderIdenticonPng(`ed25519:${match[1]}`);
      if (avatars.size >= AVATAR_CACHE) avatars.delete(avatars.keys().next().value);
      avatars.set(match[1], png);
    }
    return new Response(request.method === 'HEAD' ? null : png, { status: 200, headers: {
      'content-type': 'image/png', 'content-length': String(png.length), 'cache-control': 'private, max-age=31536000, immutable' } });
  }

  // 空间里的好友对话记录（只看记录元数据，不读私聊正文）：本插件发布、key 合法的单聊。
  async function sessionViews() {
    const [entries, machines] = await Promise.all([coda.list(SESSION, { scope: 'available' }), coda.list(MACHINE).catch(() => [])]);
    const names = new Map(machines.map(machine => [machine.owner, machine.spec?.name]));
    return entries.flatMap(entry => {
      const dm = dmOf(entry);
      if (!dm) return [];
      return [{
        recordId: entry.id, address: `coda://sessions/${entry.id}`, title: entry.spec?.title ?? '',
        machineId: entry.owner, machineName: names.get(entry.owner) || (entry.local ? '本机' : entry.location || entry.owner),
        sender: dm.sender, peer: dm.peer,
        state: entry.status?.state, reason: entry.status?.reason ?? null,
      }];
    });
  }

  async function listSessions(input) {
    const query = typeof input?.query === 'string' ? input.query.trim().toLowerCase() : '';
    const sessions = (await sessionViews())
      .filter(one => !query || [one.title, one.peer.name, one.peer.id, one.machineName, one.recordId].some(text => text.toLowerCase().includes(query)))
      .sort((a, b) => (b.state === 'active') - (a.state === 'active') || a.title.localeCompare(b.title) || a.machineName.localeCompare(b.machineName));
    return { sessions };
  }

  async function resolveSession(input) {
    const id = recordIdOf(input?.record);
    if (!id) throw coda.error('invalid_input', '会话须为 UUID、coda://sessions/<UUID> 或 coda://coda.session/external/<UUID>', { effects: 'none' });
    const session = (await sessionViews()).find(one => one.recordId.toLowerCase() === id);
    if (!session) throw coda.error('not_found', '没有这个好友对话', { effects: 'none' });
    if (input.requireActive === true && session.state !== 'active') throw coda.error('invalid_state', session.reason ?? '这段对话当前不可用', { effects: 'none' });
    return { session };
  }

  const handles = [
    coda.self.handle('list-sessions', listSessions),
    coda.self.handle('resolve-session', resolveSession),
    coda.handle(SESSION, 'read', read),
    coda.handle(SESSION, 'post', post),
    coda.handle(SESSION, 'draft', (input, ctx) => { guard(ctx); return {}; }),
  ];
  // 机器级开关：关着不收 Accord、不投影（已发布的撤下），代发与查询照常；切回打开立即同步一轮。
  const providing = settings => settings?.[PROVIDE] !== false, sharing = settings => settings?.[SHARE] !== false;
  let watcher = null;
  const served = [];
  async function stop() {
    stopped = true;
    await runAll([
      () => { for (const one of [timer, retry]) if (one !== null) clearTimer(one); timer = retry = null; },
      () => watcher?.dispose(),
      () => settingsWatch?.dispose(),
      () => groupWatch?.dispose(),
      () => typingWatch?.dispose(),
      () => typing?.stopAll(),
      () => fetcher?.stop(),
      ...[...handles, ...served].map(handle => () => handle.dispose()),
      () => loop,
    ]);
  }
  // 首次同步失败：撤下已登记的一切，把错误交给宿主，不假装激活。
  try {
    let notified = false;
    settingsWatch = coda.settings?.onChange(settings => {
      notified = true;
      share = sharing(settings);
      if (!share) typing?.stopAll();
      if (providing(settings) === provide) return;
      provide = providing(settings);
      if (!provide) { typing?.stopAll(); peerTyping.clear(); }
      // 取件不等会话投影写完：关了立即停。
      fetcher?.refresh();
      refresh();
    });
    if (coda.settings) {
      const snapshot = await coda.settings.get();
      if (!notified) { provide = providing(snapshot); share = sharing(snapshot); }
    }
    groupWatch = groups?.onChange(() => request(false)) ?? null;
    typingWatch = groups?.receiveTyping({ ready: () => provide, set: setPeerTyping }) ?? null;
    served.push(await coda.serve(AVATAR, avatar));
    served.push(await coda.stream(SESSION, 'draft', draft));
    if (groups) served.push(await coda.serve(ATTACHMENT, attachment));
    watcher = await coda.watch(ACCORD.kind, change => { accord = change.type === 'DELETED' ? null : change.entry; fetcher?.wake(); request(); }, { id: ACCORD.id });
    await (loop ?? request());
    if (failure) throw failure;
  } catch (e) {
    await stop().catch(error => console.error('[friend-chat] 启动失败后的回收出错：', error?.message ?? error));
    throw e;
  }
  activated = true;

  return {
    /** 当前这轮（及尾随的）同步跑完。 */
    settled: () => loop ?? Promise.resolve(),
    stop,
  };
}
