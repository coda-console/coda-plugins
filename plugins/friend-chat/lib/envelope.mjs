// 不可变事件信封：发出时构造 Accord 记录，入站时校验并前向兼容地解析成会话消息。
import { parseBlobPath } from '@coda-console/protocol/blob';
import { isAuthor } from '@coda-console/protocol/accord';
import { SESSION_PROTOCOL } from '@coda-console/protocol/protocol';
import { pointProblem } from '@coda-console/protocol/validate';
import { dmConversationId, isConversationId } from './identity.mjs';

export const EVENT_KIND = 'friend-chat/event';
const MAX_RECORD_ID_CHARS = 200, MAX_RECORD_ID_BYTES = 256, MAX_BODY_BYTES = 60000, MAX_DATE = 8.64e15, MAX_ID = 2048;
const MEDIA = new Set(['audio', 'image', 'video', 'file']);
const CHANGES = new Set(['recall', 'edit', 'reaction']);
/** 单个附件原件、一条消息的附件个数、单张预览图的上限。 */
export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024, MAX_ATTACHMENTS = 9, MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
/** 一条语音最长多少秒，按界面取整后的秒数算。 */
export const MAX_VOICE_SECONDS = 60;
// 一条消息里缩略图合计至多这么多；带附件的正文内容另给信封的其余字段留 1 KiB。
const MAX_THUMBS_BYTES = 36 * 1024, MAX_CONTENT_BYTES = MAX_BODY_BYTES - 1024;

export function invalidInput(message) {
  return Object.assign(new Error(message), { code: 'invalid_input', effects: 'none' });
}

export const unsupported = message => Object.assign(new Error(message), { code: 'unsupported', effects: 'none' });

const isEventId = id => typeof id === 'string' && id.length > 0 && id.isWellFormed() && /^[^\s/\p{Cc}]+$/u.test(id);
const isRecordId = (conv, id) => {
  const recordId = `${conv}/${id}`;
  return recordId.length <= MAX_RECORD_ID_CHARS && Buffer.byteLength(recordId) <= MAX_RECORD_ID_BYTES;
};
const isSentAt = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_DATE;
const isText = value => typeof value === 'string' && value.length > 0 && value.isWellFormed();
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// JSON Schema 的 maxLength 数 Unicode 码点：码元数不超过 max 一定符合，超过 2 倍一定不符，之间才展开计数。
const isString = (value, max = Infinity) => typeof value === 'string' && value.isWellFormed()
  && (value.length <= max || (value.length <= max * 2 && [...value].length <= max));
const isCount = (value, min) => Number.isSafeInteger(value) && value >= min;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
export const isSha256 = value => typeof value === 'string' && SHA256.test(value);

// coda/session@1 read 结果里的 blob 指针：只留 schema 认的键；任何一项不合规给 null。
function cleanBlob(blob) {
  if (!isObject(blob) || typeof blob.owner !== 'string' || !UUID.test(blob.owner) || !parseBlobPath(blob.path)) return null;
  const out = { owner: blob.owner, path: blob.path };
  if (blob.name !== undefined) { if (!isString(blob.name, 1024)) return null; out.name = blob.name; }
  if (blob.size !== undefined) { if (!isCount(blob.size, 0)) return null; out.size = blob.size; }
  if (blob.mime !== undefined) { if (!isString(blob.mime, 255)) return null; out.mime = blob.mime; }
  if (blob.sha256 !== undefined) { if (!isSha256(blob.sha256)) return null; out.sha256 = blob.sha256; }
  return out;
}

// 引用片段照协议原文判：多余键、超长、种类或 ID 写法不对都算不合规。
const { $defs } = SESSION_PROTOCOL.operations.read.result;
const REFERENCE = { $defs, ...$defs.part.oneOf.find(one => one.properties.type.const === 'reference') };
const isWellFormed = value => typeof value === 'string' ? value.isWellFormed() : Object.values(value).every(isWellFormed);

// 媒体片段与附件描述同名同义的可选字段：拷进 out，任何一项不合规给 null。
const MEDIA_FIELDS = [['size', v => isCount(v, 0)], ['width', v => isCount(v, 1)], ['height', v => isCount(v, 1)],
  ['duration', v => Number.isFinite(v) && v >= 0], ['mime', v => isString(v, 255)], ['thumb', v => isString(v, 8192)]];
function mediaFields(part, out) {
  for (const [key, ok] of MEDIA_FIELDS) {
    if (part[key] === undefined) continue;
    if (!ok(part[key])) return null;
    out[key] = part[key];
  }
  return out;
}

/**
 * 严格符合 coda/session@1 read 结果的消息片段（文本、引用，或带 blob 指针的 audio/image/video/file）；不合规给 null。
 * 文本与媒体去掉多余键后留下，引用带多余键就算不合规。
 */
function cleanPart(part) {
  if (!isObject(part)) return null;
  if (part.type === 'text') return isString(part.text) ? { type: 'text', text: part.text } : null;
  if (part.type === 'reference') return !pointProblem(REFERENCE, part, '引用') && isWellFormed(part) ? structuredClone(part) : null;
  if (!MEDIA.has(part.type) || !isString(part.name, 1024)) return null;
  const blob = cleanBlob(part.blob);
  if (!blob) return null;
  const out = mediaFields(part, { type: part.type, name: part.name, blob });
  if (!out) return null;
  if (part.preview !== undefined) {
    const preview = cleanBlob(part.preview);
    if (!preview) return null;
    out.preview = preview;
  }
  return out;
}

// 收到的片段：不合规的丢掉。
const cleanParts = parts => (Array.isArray(parts) ? parts : []).map(cleanPart).filter(Boolean);
// 片段依次接起来的正文，引用写成 `@<title> · <machine>`。
const written = parts => parts.map(part => part.type === 'reference' ? `@${part.title} · ${part.machine}` : part.text).join('');
// 原本带引用的消息：清洗后的片段与正文对不上，就只给一段完整的正文。
const matched = (text, parts) => written(parts) === text ? parts : [{ type: 'text', text }];

/** 要发的片段：须全部合规；带引用时正文须正好是各段依次接起来的结果，旧版看到的就是这行字。 */
export function outgoingParts(text, parts) {
  const clean = parts === undefined ? [{ type: 'text', text }] : Array.isArray(parts) ? parts.map(cleanPart) : null;
  if (!clean || clean.includes(null)) throw invalidInput('消息片段不合法');
  if (clean.some(part => part.type === 'reference') && written(clean) !== text) throw invalidInput('带引用时正文须等于各片段依次接起来的结果');
  return clean;
}

/** 群消息读给要引用的一方的片段：引用按完整格式校验后去掉 target，只当提到；剩下的与正文对不上就只给文字。 */
export function groupParts(text, parts) {
  const mentioned = cleanParts(parts).filter(part => part.type === 'text' || part.type === 'reference').map(({ target, ...part }) => part);
  return matched(text, mentioned);
}

// ---- 互动：引用、提及随普通消息签名；撤回、回应各签一条，单聊、群聊只在装法上不同（读的时候怎么解释见 interactions.mjs）----
/** 允许的表情。 */
export const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

/** 正文里的 `replyTo` 与 `mentions`：写法不对的去掉，提及去重。 */
export function linksOf({ replyTo, mentions }) {
  const people = [...new Set((Array.isArray(mentions) ? mentions : []).filter(isAuthor))];
  return { ...(replyTo && isString(replyTo, MAX_ID) ? { replyTo } : {}), ...(people.length ? { mentions: people } : {}) };
}

/** 一条变更 `{ message, change, value?, remove? }` 的合规写法；不合规给 null。回应只认 REACTIONS 里的表情，取消写 `remove: true`。 */
export function changeOf(about) {
  if (!isObject(about) || !about.message || !isString(about.message, MAX_ID)) return null;
  const { message, change, value, remove } = about;
  switch (change) {
    case 'recall': return { message, change };
    case 'reaction': return REACTIONS.includes(value) && (remove === undefined || remove === true) ? { message, change, value, ...(remove ? { remove } : {}) } : null;
    case 'edit': return value === undefined || isString(value, MAX_ID) ? { message, change, ...(value === undefined ? {} : { value }) } : null;
    default: return null;
  }
}

/** 撤回、回应写给旧版看的一行字，不含原消息的任何内容；别的变更没有，为 undefined。 */
export const changeText = ({ change, value, remove }) => change === 'recall' ? '撤回了一条消息' : change === 'reaction' ? `${remove ? '取消了回应' : '回应了'} ${value}` : undefined;

// ---- 附件描述：单聊 friend-chat/event 与群 friend-chat/group-event 正文里同一个可选键 `attachments` ----
const isBytes = (value, max) => isCount(value, 1) && value <= max;

// 一个附件的描述：`{ type, name, size, sha256, mime?, width?, height?, duration?, thumb?, preview?: { sha256, size, mime? } }`；不合规给 null，多余的键去掉。
function cleanAttachment(one) {
  if (!isObject(one) || !MEDIA.has(one.type) || !isText(one.name) || !isString(one.name, 1024) || !isBytes(one.size, MAX_ATTACHMENT_BYTES) || !isSha256(one.sha256)) return null;
  const out = mediaFields(one, { type: one.type, name: one.name, size: one.size, sha256: one.sha256 }), { preview } = one;
  if (!out || preview === undefined) return out;
  if (!isObject(preview) || !isSha256(preview.sha256) || !isBytes(preview.size, MAX_PREVIEW_BYTES) || (preview.mime !== undefined && !isString(preview.mime, 255))) return null;
  out.preview = { sha256: preview.sha256, size: preview.size, ...(preview.mime === undefined ? {} : { mime: preview.mime }) };
  return out;
}

/** 收到的附件描述：不合规的那个丢掉，其余至多取前 9 个。 */
export const cleanAttachments = value => (Array.isArray(value) ? value : []).map(cleanAttachment).filter(Boolean).slice(0, MAX_ATTACHMENTS);

/** 这些描述里写着的全部摘要：原件与预览图。 */
export const digestsOf = attachments => attachments.flatMap(({ sha256, preview }) => preview ? [sha256, preview.sha256] : [sha256]);

/**
 * `post` 的片段里要发的附件（单聊、群聊共用的校验）：没有附件给 null，否则 `{ caption?, files }`，files 是引用本机上传的媒体片段。
 * 至多一段非空附言、放在最前，其后至多 9 个附件；语音单独成一条、不带附言；不与引用混在一条。不合的一律 unsupported。
 */
export function outgoingMedia(parts) {
  const files = parts.filter(part => MEDIA.has(part.type));
  if (!files.length) return null;
  if (parts.some(part => part.type === 'reference')) throw unsupported('附件和引用不能放在一条消息里');
  const caption = parts[0].type === 'text' ? parts[0].text : undefined;
  if (caption === '' || parts.length !== files.length + (caption === undefined ? 0 : 1)) throw unsupported('附言至多一段、不能为空，须放在附件前面');
  if (files.length > MAX_ATTACHMENTS) throw unsupported(`一条消息至多 ${MAX_ATTACHMENTS} 个附件`);
  if (files.some(part => part.type === 'audio') && parts.length > 1) throw unsupported('语音须单独成一条，不带附言');
  if (files.some(part => part.upload === undefined)) throw unsupported('附件须先上传到这台电脑');
  return { ...(caption === undefined ? {} : { caption }), files };
}

/**
 * 一个要发的附件的描述，还差接管后才知道的 size、sha256 与 preview：type、name 与展示信息以片段为准，片段没写的用上传自带的；
 * 语音只有类型与时长。超过 100 MiB，或语音超过 60 秒，给 unsupported。
 */
export function outgoingAttachment(part, upload) {
  const given = { ...upload, ...part }, out = { type: part.type, name: part.name };
  for (const key of part.type === 'audio' ? ['mime', 'duration'] : ['mime', 'width', 'height', 'duration', 'thumb']) if (given[key] !== undefined) out[key] = given[key];
  if (upload.size > MAX_ATTACHMENT_BYTES) throw unsupported(`「${part.name}」超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB，发不了`);
  if (part.type === 'audio' && Math.round(out.duration) > MAX_VOICE_SECONDS) throw unsupported(`语音超过 ${MAX_VOICE_SECONDS} 秒，发不了`);
  return out;
}

/**
 * 带附件的消息读给 App 的片段（单聊、群聊共用）：附言（有才有）＋各媒体片段。`parts` 是正文里的片段，`attachments` 是校验过的描述，
 * `pointer({ sha256, size, mime? })` 给本机附件服务的指针；取没取到都带，取内容时由附件服务分清。
 */
export function attachmentParts(parts, attachments, pointer) {
  return [...cleanParts(parts).filter(part => part.type === 'text' && part.text),
    ...attachments.map(({ sha256, preview, ...media }) => ({ ...media, blob: pointer({ sha256, size: media.size }), ...(preview ? { preview: pointer(preview) } : {}) }))];
}

/**
 * 带附件的正文内容（单聊、群聊共用）：`{ text, parts?, attachments }`。`text` 是给旧版看的代写文字（含附言），由 App 写好，原样放进正文；
 * `caption` 是附言，单独放进 parts 的文字片段，没有就不写 parts；`links` 是一起签的 replyTo 与 mentions，算进大小。缩略图合计超过 36 KiB，或整条放不进正文上限，就从大的开始去掉 thumb，描述本身不丢。
 */
export function attachmentContent({ text, caption, attachments, links }) {
  if (!Array.isArray(attachments) || !attachments.length || attachments.length > MAX_ATTACHMENTS) throw invalidInput(`一条消息须带 1 到 ${MAX_ATTACHMENTS} 个附件`);
  const list = attachments.map(cleanAttachment);
  if (list.includes(null)) throw invalidInput('附件描述不合法');
  if (!isText(text)) throw invalidInput('代写文字须为非空的合法 UTF-8 字符串');
  if (caption !== undefined && !isText(caption)) throw invalidInput('附言须为非空的合法 UTF-8 字符串');
  const content = { text, ...(caption ? { parts: [{ type: 'text', text: caption }] } : {}), ...links, attachments: list };
  const thumbs = list.filter(one => one.thumb !== undefined).sort((a, b) => Buffer.byteLength(b.thumb) - Buffer.byteLength(a.thumb));
  while (thumbs.length && (thumbs.reduce((sum, one) => sum + Buffer.byteLength(one.thumb), 0) > MAX_THUMBS_BYTES
    || Buffer.byteLength(JSON.stringify(content)) > MAX_CONTENT_BYTES)) delete thumbs.shift().thumb;
  return content;
}

// 带附件的单聊正文：没有别的片段，另带发送机器自己的公钥 machine（收的一方去哪取的线索）。
function attached({ text, caption, parts, attachments, machine, links }) {
  if (parts !== undefined) throw invalidInput('附件不能与其他片段混在一条消息里');
  if (!isAuthor(machine)) throw invalidInput('带附件的消息须写明发送机器的公钥');
  return { ...attachmentContent({ text, caption, attachments, links }), machine };
}

/**
 * 构造要发布的消息事件：`{ recordId, body }`，recordId 是 `${conv}/${id}`。`replyTo`、`mentions` 有才写进正文。
 * 带 `attachments` 时 `text` 是代写文字、`caption` 是附言（见 attachmentContent），不收 `parts`，须给发送机器的公钥 `machine`。
 */
export function buildMessageEvent({ conv, id, sentAt, text, caption, parts, attachments, machine, replyTo, mentions } = {}) {
  if (!isText(text)) throw invalidInput('消息文本须为非空的合法 UTF-8 字符串');
  const links = linksOf({ replyTo, mentions });
  return event({ conv, id, sentAt }, 'message', attachments === undefined ? { text, parts: outgoingParts(text, parts), ...links } : attached({ text, caption, parts, attachments, machine, links }));
}

/** 构造要发布的撤回、回应事件：`about` 是 `{ message, change, value?, remove? }`；正文另带给旧版看的一行字。 */
export function buildChangeEvent({ conv, id, sentAt, about }) {
  const { message: target, change, ...rest } = about;
  return event({ conv, id, sentAt }, change, { target, ...rest, text: changeText(about) });
}

function event({ conv, id, sentAt }, type, content) {
  if (!isConversationId(conv)) throw invalidInput('会话 ID 不合法');
  if (!isEventId(id) || !isRecordId(conv, id)) throw invalidInput('事件 ID 不合法');
  if (!isSentAt(sentAt)) throw invalidInput('sentAt 须为非负安全整数毫秒时间戳');
  const body = { v: 1, conv, id, type, sentAt, ...content };
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES) throw invalidInput('消息太大');
  return { recordId: `${conv}/${id}`, body };
}

// 发送前预检纯文本（与 post 一致：非空、合法 UTF-8、事件体积上限）；占位事件 ID 与真实的等长，不合规抛 invalid_input。
const SAMPLE_ID = '00000000-0000-5000-8000-000000000000';
export function checkPlainText(text, conv, sentAt = Date.now()) {
  buildMessageEvent({ conv, id: SAMPLE_ID, sentAt, text });
}

// 变更目标写成 `<作者>/<eventId>`；不含 `/` 的裸 eventId 指作者自己的消息。
function targetOf(target, author) {
  const cut = target.indexOf('/');
  const [owner, id] = cut < 0 ? [author, target] : [target.slice(0, cut), target.slice(cut + 1)];
  return isAuthor(owner) && isEventId(id) && id.length <= MAX_RECORD_ID_CHARS ? `${owner}/${id}` : null;
}

const invalid = reason => ({ status: 'invalid', reason });

/**
 * 解析入站的 Accord 记录。结果的 status：
 * - `empty`：撤回后的空体记录；`invalid`：不合规（带 reason）；
 * - `ignored`：身份都对得上，但现在没有可显示的内容，或信封版本比现在新；
 * - `ok`：`{ conv, id, author, sentAt, text, parts?, replyTo?, mentions?, about?, attachments?, machine? }`；about 照原件给（目标归一化），合不合规、生不生效由 interactions.mjs 判；attachments 是逐项校验后留下的附件描述，
 *   machine 是发送方自己写的机器公钥（写法不对就不给），只当去哪取的线索，不当身份。
 * 传了 `{ selfRoot, peerAuthor }` 时，单聊会话必须正是这两人之间的，且记录作者是其中之一。
 */
export function parseEventRecord(record, context) {
  if (record?.kind !== EVENT_KIND || !isAuthor(record.author)) return invalid('不是好友对话事件');
  // 只有完全没给成员上下文才不做成员校验；给了任一个，两个都必须是合法公钥。
  const scoped = context != null && ('selfRoot' in context || 'peerAuthor' in context);
  if (scoped && !(isAuthor(context.selfRoot) && isAuthor(context.peerAuthor))) return invalid('成员上下文不完整');
  const body = record.body;
  if (!body || Object.keys(body).length === 0) return { status: 'empty' };
  if (!isCount(body.v, 1)) return invalid('信封版本不合法');
  if (!isConversationId(body.conv)) return invalid('会话 ID 不合法');
  if (!isEventId(body.id) || !isRecordId(body.conv, body.id) || record.id !== `${body.conv}/${body.id}`) return invalid('事件 ID 与记录 ID 不一致');
  if (!isSentAt(body.sentAt)) return invalid('sentAt 不合法');
  if (scoped && body.conv.startsWith('dm:')) {
    const { selfRoot, peerAuthor } = context;
    let expected;
    try { expected = dmConversationId(selfRoot, peerAuthor); } catch { return invalid('会话成员不合法'); }
    if (body.conv !== expected) return invalid('会话不属于本机与该好友');
    if (record.author !== selfRoot && record.author !== peerAuthor) return invalid('记录作者不是会话成员');
  }
  if (body.v > 1) return { status: 'ignored' };
  const base = { status: 'ok', conv: body.conv, id: body.id, author: record.author, sentAt: body.sentAt };
  const text = typeof body.text === 'string' ? body.text : '';
  if (body.type === 'message') {
    const clean = cleanParts(body.parts);
    const shown = text || clean.filter(part => part.type === 'text').map(part => part.text).join('\n');
    const parts = Array.isArray(body.parts) && body.parts.some(part => part?.type === 'reference') ? matched(shown, clean) : clean;
    if (!parts.length && !shown) return { status: 'ignored' };
    const attachments = cleanAttachments(body.attachments);
    return { ...base, text: shown, ...(parts.length ? { parts } : {}), ...linksOf(body), ...(attachments.length ? { attachments, ...(isAuthor(body.machine) ? { machine: body.machine } : {}) } : {}) };
  }
  if (CHANGES.has(body.type)) {
    if (typeof body.target !== 'string' || !body.target) return { status: 'ignored' };
    const message = targetOf(body.target, record.author);
    if (!message) return invalid('变更目标不合法');
    if (body.value !== undefined && !isString(body.value, MAX_ID)) return invalid('变更内容不合法');
    return { ...base, text, about: { message, change: body.type, ...(body.value !== undefined ? { value: body.value } : {}), ...(body.remove !== undefined ? { remove: body.remove } : {}) } };
  }
  return text ? { ...base, text, parts: [{ type: 'text', text }] } : { status: 'ignored' };
}
