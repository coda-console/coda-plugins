// 好友页的纯逻辑：解析邀请、证书状态、把好友表合成列表行。不碰 Coda，也不碰磁盘。
// 页面也加载它，所以只用浏览器和 Node 都有的 API；公钥的展示名与短码由调用方传入（Node 用 @coda-console/protocol/accord，页面用 coda-view://lib/v1/accord.js）。

// 邀请各字段的上限，与 coda/accord@1 的 accept 输入一致。
const LIMITS = { control: 500, authKey: 500, linkId: 64, scope: 520, hostname: 100, peerNode: 100, bindingToken: 200 };
const LABELS = { control: '入网地址 control', authKey: '入网码 authKey', linkId: 'linkId', scope: 'scope', hostname: 'hostname', peerNode: 'peerNode', peerPort: 'peerPort', bindingToken: 'bindingToken' };
const LINK_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ALIASES = { controlurl: 'control', control_url: 'control', authkey: 'authKey', auth_key: 'authKey', linkid: 'linkId', link_id: 'linkId',
  link: 'linkId', peernode: 'peerNode', peer_node: 'peerNode', peerport: 'peerPort', peer_port: 'peerPort', bindingtoken: 'bindingToken', binding_token: 'bindingToken' };
const length = text => [...text].length;

// ---- 邀请 ----

const fail = message => { throw new Error(message); };
const field = key => ALIASES[key] ?? ALIASES[key.toLowerCase()] ?? (Object.hasOwn(LABELS, key) ? key : null);

function fromObject(object) {
  const found = {};
  for (const [key, value] of Object.entries(object)) {
    const name = field(key);
    if (!name || value === undefined || value === null) continue;
    if (name === 'bindingToken' && typeof value !== 'string') fail('bindingToken 须是文本');
    if (typeof value !== 'string' && typeof value !== 'number') fail(`${LABELS[name]} 须是文本`);
    found[name] = String(value);
  }
  return found;
}

function fromUrl(text) {
  let url;
  try { url = new URL(text); } catch { return null; }
  const found = fromObject(Object.fromEntries(url.searchParams));
  // coda-friend://host/path?authKey=… 没有写 control 时，用它的地址当入网地址。
  if (!found.control && url.protocol === 'coda-friend:' && url.host) found.control = `https://${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  return found;
}

function fromLines(text) {
  const found = {};
  for (const line of text.split(/\r?\n|&/)) {
    const at = line.search(/[=:：]/);
    if (at < 1) continue;
    const key = line.slice(0, at).trim(), name = field(key);
    // 值里自带的冒号（如 https://）只在第一个分隔符处切开。
    if (name) found[name] = line.slice(at + 1).trim();
  }
  return found;
}

// ---- 邀请码：coda-friend-v1:<base64url 的紧凑 JSON> ----

const CODE_PREFIX = 'coda-friend-v1:';
const OFFICIAL_CONTROL = 'https://controlplane.tailscale.com';

/** 与客户端 FriendInvitation 一致：control 去掉首尾空白和末尾斜杠，空的或 login.tailscale.com 写成官方控制面；scope 是 `coda-tailnet/` 加它。 */
export function scopeOf(control) {
  let value = String(control ?? '').trim().replace(/\/+$/, '');
  if (!value || value === 'https://login.tailscale.com') value = OFFICIAL_CONTROL;
  return `coda-tailnet/${value}`;
}

const toBase64Url = text => btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function fromBase64Url(body) {
  if (!/^[A-Za-z0-9_-]+$/.test(body)) fail('邀请码不是合法的 base64url，请对方重新发一次完整的邀请码');
  let json;
  try {
    const binary = atob(body.replace(/-/g, '+').replace(/_/g, '/'));
    json = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
  } catch { fail('邀请码不是合法的 base64url，请对方重新发一次完整的邀请码'); }
  let object;
  try { object = JSON.parse(json); } catch { fail('邀请码里的内容不是合法的 JSON，请对方重新生成'); }
  if (!object || typeof object !== 'object' || Array.isArray(object)) fail('邀请码里的内容须是对象，请对方重新生成');
  return object;
}

/**
 * 编成一行邀请码：`coda-friend-v1:` 加紧凑 JSON 的 base64url（无填充）。键：c control、k authKey、n peerNode、t bindingToken、
 * a 邀请人公钥、e 过期时刻（Unix 毫秒）；scope 等于从 control 推出的值时不写，不等时写 s。
 */
export function encodeInvite({ control, authKey, peerNode, bindingToken, scope, author, expires }) {
  const payload = { c: control, k: authKey, n: peerNode, t: bindingToken };
  if (scope && scope !== scopeOf(control)) payload.s = scope;
  if (author) payload.a = author;
  if (expires !== undefined) payload.e = expires;
  return CODE_PREFIX + toBase64Url(JSON.stringify(payload));
}

function fromCode(text) {
  const { c, k, n, t, s, a, e } = fromBase64Url(text.slice(CODE_PREFIX.length));
  for (const [key, value] of Object.entries({ c, k, n, t, s, a })) if (value !== undefined && typeof value !== 'string') fail(`邀请码里的 ${key} 须是文本，请对方重新生成`);
  if (e !== undefined && !Number.isFinite(e)) fail('邀请码里的过期时刻不对，请对方重新生成');
  const invite = checked({ control: c, authKey: k, peerNode: n, bindingToken: t, scope: s ?? scopeOf(c) });
  return { ...invite, ...(a ? { inviter: a } : {}), ...(e !== undefined ? { expires: e } : {}) };
}

/**
 * 把粘贴的邀请解析成 accept 的入参：`{ linkId, control, authKey, bindingToken, peerNode, scope?, hostname?, peerPort? }`。
 * 接受 `coda-friend-v1:` 邀请码（另带 `inviter` 公钥与 `expires` 过期时刻，只给页面显示、不交给 accept）、JSON 对象、coda-friend:// 或带查询串的链接、多行 key=value；错误抛出清晰的中文提示。
 */
export function parseInvite(raw) {
  if (typeof raw !== 'string' || !raw.trim()) fail('请先粘贴邀请内容');
  const text = raw.trim();
  if (text.includes('\0')) fail('邀请内容含有不合法的字符');
  if (text.startsWith(CODE_PREFIX)) return fromCode(text);
  if (/^coda-friend-v\d+:/i.test(text)) fail('不认识这个版本的邀请码，请对方重新生成或升级后再试');
  let found;
  if (/^[{[]/.test(text)) {
    let object;
    try { object = JSON.parse(text); } catch { fail('邀请不是合法的 JSON'); }
    if (!object || typeof object !== 'object' || Array.isArray(object)) fail('邀请 JSON 须是对象');
    found = fromObject(object);
  } else {
    found = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(text) ? fromUrl(text) : null;
    if (!found || !Object.keys(found).length) found = fromLines(text);
  }
  const invite = {};
  for (const [name, value] of Object.entries(found)) {
    const one = value.trim();
    if (/[\0]/.test(value)) fail(`${LABELS[name]} 含有不合法的字符`);
    if (one) invite[name] = one;
  }
  return checked(invite);
}

/** 校验一份邀请（分字段表单也走这里）。 */
export function checked(input) {
  const invite = {};
  for (const name of Object.keys(LIMITS)) {
    const value = typeof input?.[name] === 'string' ? input[name].trim() : '';
    if (/[\0]/.test(value)) fail(`${LABELS[name]} 含有不合法的字符`);
    if (value) invite[name] = value;
  }
  if (!invite.control) fail('邀请缺少 control（入网地址）');
  if (!invite.authKey) fail('邀请缺少 authKey（入网码）');
  if (!invite.bindingToken) fail('邀请缺少 bindingToken（一次性口令），请让对方重新生成邀请');
  if (!invite.peerNode) fail('邀请缺少 peerNode：bindingToken 须与 peerNode 一起给，请让对方重新生成邀请');
  for (const [name, max] of Object.entries(LIMITS)) if (invite[name] && length(invite[name]) > max) fail(`${LABELS[name]} 太长（最多 ${max} 字）`);
  const raw = input?.peerPort;
  if (raw !== undefined && raw !== null && typeof raw !== 'number' && typeof raw !== 'string') fail('peerPort 须是 1–65535 的整数');
  const port = typeof raw === 'string' ? raw.trim() : raw;
  if (port !== undefined && port !== null && port !== '') {
    const number = typeof port === 'number' ? port : /^\d+$/.test(port) ? Number(port) : NaN;
    if (!Number.isInteger(number) || number < 1 || number > 65535) fail('peerPort 须是 1–65535 的整数');
    invite.peerPort = number;
  }
  if (invite.linkId && !LINK_ID.test(invite.linkId)) fail('linkId 须以小写字母或数字开头，只能含小写字母、数字、下划线和连字符，最长 64 位');
  invite.linkId ??= `f-${[...globalThis.crypto.getRandomValues(new Uint8Array(4))].map(n => n.toString(16).padStart(2, '0')).join('')}`;
  return invite;
}

/**
 * 本机 Accord 记录（`coda/accord@1` 的 local）的证书状态：状态里写了 `certificate` 的按它判：null 没有身份，
 * `active` 为 true 才是可发布，其余要换证书；旧宿主不写这个键，有作者就当可发布（发布遇 invalid_state 再落到需要证书）。
 */
export function certStateOf(accord) {
  const status = accord?.status;
  if (status && typeof status === 'object' && Object.hasOwn(status, 'certificate')) {
    if (status.certificate === null) return 'no_identity';
    return status.certificate?.active === true ? 'active' : 'needs_cert';
  }
  return accord?.spec?.author ? 'active' : 'no_identity';
}

// ---- 好友列表 ----

const RANK = { conflict: 0, pending: 1, bound: 2 };
export const statusOf = friend => friend.conflict ? 'conflict' : friend.bound ? 'bound' : 'pending';

// Accord 的 machine 取自 boundMachine，解绑、拉黑或冲突时为空。个人证书失效时
// 仍保留原绑定的两把钥匙。不能把只有机器公钥的待互认记录当成这种绑定。
export const hasMachineBinding = (friend, isAuthor) => !friend.conflict && isAuthor(friend.machine)
  && (friend.bound === true || (friend.bound === false && friend.certified === true && isAuthor(friend.author)));

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const channelOf = friend => ({ node: friend.node, mode: typeof friend.mode === 'string' && friend.mode ? friend.mode : null, peerNode: friend.peerNode ?? null, scope: friend.scope,
  author: friend.author ?? null, machine: typeof friend.machine === 'string' && friend.machine ? friend.machine : null,
  certified: typeof friend.certified === 'boolean' ? friend.certified : null, status: statusOf(friend), updatedAt: friend.updatedAt ?? 0 });
const certifiedOf = channels => {
  const list = channels.some(c => c.status === 'bound') ? channels.filter(c => c.status === 'bound') : channels;
  return list.some(c => c.certified === true) ? true : list.some(c => c.certified === false) ? false : null;
};

/**
 * 好友表（`status.friends`）合成的行：同一台电脑上指向同一完整公钥（author）的通道归并成一个好友，通道逐条放在 `channels`（状态、更新时间新的在前）；
 * 没有公钥的待互认通道不与任何条目归并，各自成行。好友状态：任一通道密钥冲突即冲突（不隐藏冲突），否则任一已互认即已互认，其余待互认；
 * 顶层 `node`、`peerNode`、`scope` 取代表通道（第一条状态等于好友状态的通道），`updatedAt` 取各通道最大值。
 * 标题是公钥派生的 `昵称 #尾号`（`identityTitles`：同昵称且尾号相撞时向左加位，无昵称的公钥是短码），没有公钥的待互认项用节点名。
 * 撞号要和本人、别的电脑上的好友一起比，所以 `titles`（author → 标题，`identityTitles` 的结果）由调用方算好给出。
 * 好友行按状态（冲突、待互认、已互认）再按更新时间新的在前排序，同样的输入排出同样的顺序。
 */
export function mergeFriendRows(friends = [], { titles, shortAuthor }) {
  const groups = new Map();
  for (const friend of friends) {
    const channel = channelOf(friend), key = channel.author ? `a:${channel.author}` : `n:${channel.node}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(channel);
  }
  const rows = [...groups.values()].map(channels => {
    channels.sort((a, b) => RANK[a.status] - RANK[b.status] || b.updatedAt - a.updatedAt || compare(a.node, b.node));
    const status = channels.some(c => c.status === 'conflict') ? 'conflict' : channels.some(c => c.status === 'bound') ? 'bound' : 'pending';
    const primary = channels.find(c => c.status === status) ?? channels[0], { author } = primary;
    return { node: primary.node, author, short: shortAuthor(author), status, peerNode: primary.peerNode, scope: primary.scope, certified: certifiedOf(channels),
      updatedAt: Math.max(...channels.map(c => c.updatedAt)), title: titles.get(author) ?? primary.node, channels };
  });
  return rows.sort((a, b) => RANK[a.status] - RANK[b.status] || b.updatedAt - a.updatedAt || compare(a.author ?? '', b.author ?? '') || compare(a.node, b.node));
}
