// 消息内容的写法：引用片段、互动、附件描述，发出前核对，读的时候逐项校验（装进群事件见 group-events.mjs）。
import { isAuthor } from '@coda-console/protocol/accord';
import { SESSION_PROTOCOL } from '@coda-console/protocol/protocol';
import { pointProblem } from '@coda-console/protocol/validate';

const MAX_BODY_BYTES = 60000, MAX_ID = 2048;
const MEDIA = new Set(['audio', 'image', 'video', 'file']);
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

const isText = value => typeof value === 'string' && value.length > 0 && value.isWellFormed();
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// JSON Schema 的 maxLength 数 Unicode 码点：码元数不超过 max 一定符合，超过 2 倍一定不符，之间才展开计数。
const isString = (value, max = Infinity) => typeof value === 'string' && value.isWellFormed()
  && (value.length <= max || (value.length <= max * 2 && [...value].length <= max));
const isCount = (value, min) => Number.isSafeInteger(value) && value >= min;
const SHA256 = /^[0-9a-f]{64}$/;
export const isSha256 = value => typeof value === 'string' && SHA256.test(value);

// 引用片段照协议原文判：多余键、超长、种类或 ID 写法不对都算不合规。
const { $defs } = SESSION_PROTOCOL.operations.read.result;
const REFERENCE = { $defs, ...$defs.part.oneOf.find(one => one.properties.type.const === 'reference') };
const isWellFormed = value => typeof value === 'string' ? value.isWellFormed() : Object.values(value).every(isWellFormed);

// 附件描述里与媒体片段同名同义的可选字段：拷进 out，任何一项不合规给 null。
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

// 合规的文本或引用片段；别的给 null。文本去掉多余键后留下，引用带多余键就算不合规。
function cleanPart(part) {
  if (!isObject(part)) return null;
  if (part.type === 'text') return isString(part.text) ? { type: 'text', text: part.text } : null;
  return part.type === 'reference' && !pointProblem(REFERENCE, part, '引用') && isWellFormed(part) ? structuredClone(part) : null;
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

/** 消息读给要引用的一方的片段：引用按完整格式校验，不合格的丢掉；剩下的与正文对不上就只给文字。 */
export const groupParts = (text, parts) => matched(text, cleanParts(parts));

// ---- 互动：引用、提及随普通消息签名；撤回、回应各签一条（读的时候怎么解释见 interactions.mjs）----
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
    default: return null;
  }
}

/** 撤回、回应写给旧版看的一行字，不含原消息的任何内容。 */
export const changeText = ({ change, value, remove }) => change === 'recall' ? '撤回了一条消息' : `${remove ? '取消了回应' : '回应了'} ${value}`;

// ---- 附件描述：消息正文里的可选键 `attachments` ----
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
 * `post` 的片段里要发的附件：没有附件给 null，否则 `{ caption?, files }`，files 是引用本机上传的媒体片段。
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
 * 带附件的消息读给 App 的片段：附言（有才有）＋各媒体片段。`parts` 是正文里的片段，`attachments` 是校验过的描述，
 * `pointer({ sha256, size, mime? })` 给本机附件服务的指针；取没取到都带，取内容时由附件服务分清。
 */
export function attachmentParts(parts, attachments, pointer) {
  return [...cleanParts(parts).filter(part => part.type === 'text' && part.text),
    ...attachments.map(({ sha256, preview, ...media }) => ({ ...media, blob: pointer({ sha256, size: media.size }), ...(preview ? { preview: pointer(preview) } : {}) }))];
}

/**
 * 带附件的正文内容：`{ text, parts?, attachments }`。`text` 是给旧版看的代写文字（含附言），由 App 写好，原样放进正文；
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
