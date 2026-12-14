#!/usr/bin/env node
// 经 macOS 原生 Safari 的无障碍树观测 npm 登录页。只点两个白名单按钮、恰好一个已启用且文案匹配的人机验证复选框、
// Passkey 确认弹窗的「继续」，以及通行密钥多凭据弹窗里的第一条凭据。不接触任何密码或密钥。
// 未识别成该复选框的 Cloudflare 质询、多个或未启用的复选框、以及其他按钮都不点。
// 观测与点击都绑定一次 CLI 授权：<id> 是授权链接里 /login/cli/<id> 或 /auth/cli/<id> 的标识，焦点 Safari 窗口的网页必须属于它。
//   node scripts/npm-browser.mjs observe <id>
//   node scripts/npm-browser.mjs open <https://www.npmjs.com/...>
//   node scripts/npm-browser.mjs press-web-button <Sign In|Use security key> <id>
//   node scripts/npm-browser.mjs press-passkey-continue <id>
//   node scripts/npm-browser.mjs press-passkey-choice <id>
//   node scripts/npm-browser.mjs press-human-checkbox <id>
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, readFileSync, renameSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SAFARI = 'com.apple.Safari';
const HELPER = 'com.apple.AuthenticationServices.Helper';
const SOURCE = fileURLToPath(new URL('./safari-ax.swift', import.meta.url));
export const WEB_BUTTONS = Object.freeze(['Sign In', 'Use security key']);
const CONTINUE = ['继续', 'Continue'];
const CHALLENGE_TITLE = /^(请稍候|Just a moment)\s*(…|\.{2,})?$/i;
const CHALLENGE_WIDGET = /Cloudflare|安全质询|security challenge/i;
const HUMAN_CHECKBOX = /请验证您是真人|Verify you are human/i;
const BIDI = /[⁦-⁩‪-‮‎‏؜]/g;
const SIGN_IN_TARGETS = [/登录[“"']([^”"']*)[”"']/gu, /Sign in to (?:[“"']([^”"']*)[”"']|([^\s“”"']+))/giu];
const TOKEN = /[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*/gu;
// 凭据名常是邮箱（如 user@example.com）：查冲突域名前先去掉，不把邮箱的域名当成别的站点。
// 只认前后都以起止、空白或引号（后边界另含常见标点）隔开的严格邮箱，scheme://user@host/path 里的主机照旧参与冲突检查。
const EMAIL = /(?<![^\s“”"'])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?![^\s“”"'?？!！,，。])/g;

// 只放行 https://www.npmjs.com/...；返回规范化后的地址，否则抛出。
export function validateNpmAuthUrl(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { throw new Error('地址无法解析'); }
  if (url.protocol !== 'https:') throw new Error('地址必须是 https');
  if (url.hostname !== 'www.npmjs.com' || url.port) throw new Error('地址主机必须是 www.npmjs.com');
  if (url.username || url.password) throw new Error('地址不能带用户信息');
  return url.href;
}

function npmUrl(raw) {
  try { return new URL(validateNpmAuthUrl(raw)); } catch { return null; }
}

const CLI_PATH = /^\/(?:login|auth)\/cli\/([A-Za-z0-9-]+)\/?$/;

// npmjs.com 地址所属的 CLI 授权标识：路径 /auth/cli/<id> 或 /login/cli/<id>，或登录页 next 参数解码后的 /login/cli/<id>；没有则为 null。
export function cliAuthId(raw) {
  const url = npmUrl(raw);
  if (!url) return null;
  return CLI_PATH.exec(url.pathname)?.[1] ?? CLI_PATH.exec(url.searchParams.get('next') ?? '')?.[1] ?? null;
}

// 去掉双向隔离符后，文案里明确写出的登录目标站点。
function signInTargets(text) {
  return SIGN_IN_TARGETS.flatMap(pattern => [...text.matchAll(pattern)].map(match => (match[1] ?? match[2].replace(/[?.!]+$/, '')).trim().toLowerCase()));
}

const joinTexts = texts => texts.join(' ').replace(BIDI, '');

// 登录目标站点必须恰好是 npmjs.com，且去掉邮箱凭据后文本里不能出现其他带点的域名。与 safari-ax.swift 的同名函数一致。
function mentionsOnlyNpmjs(texts) {
  const text = joinTexts(texts);
  const targets = signInTargets(text);
  const dotted = text.replace(EMAIL, ' ').match(TOKEN)?.map(t => t.toLowerCase()).filter(t => t.includes('.')) ?? [];
  return targets.length > 0 && targets.every(t => t === 'npmjs.com') && dotted.every(t => t === 'npmjs.com');
}

const named = (button, name) => button?.title?.trim() === name || button?.description?.trim() === name;
const isSecure = field => field?.role === 'AXSecureTextField' || field?.subrole === 'AXSecureTextField';
const list = value => Array.isArray(value) ? value : [];

// 交给本人只需确认当前授权和附属窗口，自动操作仍须逐项核实 Helper、控件和文案。
export function isEscalationSheet(snapshot, expectedId) {
  return snapshot?.frontBundle === SAFARI && snapshot.axTrusted !== false && snapshot.sheet?.attachedToWindow === true
    && npmUrl(snapshot.url)?.pathname === '/escalate/webauthn' && expectedId && cliAuthId(snapshot.url) === expectedId
    && signInTargets(joinTexts(list(snapshot.sheet.texts))).every(target => target === 'npmjs.com');
}

function classifySheet(snapshot) {
  const sheet = snapshot.sheet;
  if (list(snapshot.helperPids).length === 0) return ['unknown', '存在附属 Sheet，但 AuthenticationServices.Helper 没有运行'];
  if (sheet.sheets !== 1) return ['unknown', '焦点窗口的附属 Sheet 不止一个'];
  if (sheet.attachedToWindow !== true) return ['unknown', 'Sheet 的父链没有连回已核实的 Safari 窗口'];
  if (sheet.choiceControls > 0) {
    if (sheet.trustedChoiceControls !== sheet.choiceControls || list(sheet.secureFields).length > 0
        || !mentionsOnlyNpmjs(list(sheet.texts))) {
      return ['unknown', '无法确认多凭据选择控件属于 npmjs.com 的 Safari 通行密钥弹窗'];
    }
    // 仅在已核实归属的选择面板上，AXPress 和行选择都不可用才交给本人。
    if (sheet.clickableChoice !== true && sheet.selectableRow !== true) {
      return ['passkey-manual', typeof sheet.choiceReason === 'string' && sheet.choiceReason
        ? sheet.choiceReason : '通行密钥弹窗有选择控件，但不能自动点第一条'];
    }
    return ['passkey-choice', 'npmjs.com 的通行密钥弹窗有凭据可选'];
  }
  const enabled = list(sheet.secureFields).filter(field => field?.enabled);
  if (enabled.length > 1) return ['unknown', 'Sheet 里有多个启用的密码框'];
  if (enabled.length === 1) {
    const [field] = enabled;
    if (field.helperOwned !== true || field.bundleId !== HELPER) return ['unknown', 'Sheet 里的密码框不归属 AuthenticationServices.Helper'];
    if (field.linkedToSafariWindow !== true) return ['unknown', 'Sheet 里的密码框的父链没有连回 Safari 窗口'];
    // 真机密码框页通常只显示账号、不重复域名：没有站点文案照常放行，文案明确写了别的站点才拒绝。
    const other = signInTargets(joinTexts(list(sheet.texts))).find(target => target !== 'npmjs.com');
    if (other) return ['unknown', 'Sheet 文案明确指向非 npmjs.com 站点'];
    return ['passkey-password-ready', 'Passkey 弹窗已出现归属系统 Helper 的唯一密码框，等待本人输入'];
  }
  if (list(sheet.secureFields).length > 0) return ['unknown', 'Sheet 里的密码框未启用'];
  if (!mentionsOnlyNpmjs(list(sheet.texts))) return ['unknown', 'Sheet 文本没有精确指向独立域名 npmjs.com'];
  const buttons = list(sheet.buttons).filter(title => CONTINUE.includes(title?.trim()));
  if (buttons.length !== 1) return ['unknown', `Sheet 内「继续/Continue」按钮有 ${buttons.length} 个，需要恰好 1 个`];
  return ['passkey-confirm', 'Passkey 确认弹窗指向 npmjs.com，且有唯一的继续按钮'];
}

// 脱敏的现场摘要：外站路径整体打码；www.npmjs.com 只留前两段，只照写短的纯小写字母路由名（cli 与动态资源 package、org、settings、~
// 之后的段一律打码），不含查询参数、授权标识与任何文本内容。
const DYNAMIC = new Set(['cli', 'package', 'org', 'settings', '~']);
function scene(snapshot) {
  let host = null, path = null;
  try {
    const url = new URL(snapshot.url);
    host = url.hostname || null;
    const parts = url.pathname.split('/').filter(Boolean).slice(0, 2);
    path = host !== 'www.npmjs.com' ? '<redacted>'
      : `/${parts.map((part, i) => !DYNAMIC.has(parts[i - 1]) && /^[a-z][a-z-]{0,23}$/.test(part) ? part : '<redacted>').join('/')}`;
  } catch { /* 没有可解析的地址 */ }
  const sheet = snapshot.sheet;
  const secure = list(sheet?.secureFields).length + list(snapshot.web?.textFields).filter(isSecure).length;
  return `front=${snapshot.frontBundle ?? null}, host=${host}, path=${path}, sheet=${sheet ? `有×${sheet.sheets}` : '无'}, `
    + `helper=${list(snapshot.helperPids).length ? '是' : '否'}, secure=${secure}`;
}

// expectedId 是本次 CLI 授权的标识；网页属于别的授权（另一个 npm 窗口或标签页）时一律 unknown，原因后附脱敏现场。
export function classifySnapshot(snapshot, expectedId) {
  const [state, reason] = classify(snapshot, expectedId);
  const known = state !== 'unknown' || !snapshot || typeof snapshot !== 'object';
  return { state, reason: known ? reason : `${reason}（现场：${scene(snapshot)}）` };
}

function classify(snapshot, expectedId) {
  if (!snapshot || typeof snapshot !== 'object') return ['unknown', '快照不是对象'];
  if (snapshot.axTrusted === false) return ['unknown', '没有辅助功能权限'];
  if (snapshot.incomplete === true) return ['unknown', `无障碍树扫描不完整（${snapshot.incompleteReason ?? '原因未知'}）`];
  if (snapshot.frontBundle !== SAFARI) return ['unknown', '前台应用不是 Safari'];
  const url = npmUrl(snapshot.url);
  if (!url) return ['unknown', '活动网页不是 https://www.npmjs.com'];
  if (!expectedId || cliAuthId(snapshot.url) !== expectedId) return ['unknown', '活动网页不属于本次 CLI 授权（可能切到了别的 npm 窗口或标签页）'];
  const web = snapshot.web ?? {};
  const checkboxes = list(web.checkboxes), fields = list(web.textFields), buttons = list(web.buttons);

  // 升级验证的 Sheet 挡住了网页，不能操作背后的控件。
  if (snapshot.sheet && url.pathname === '/escalate/webauthn') {
    const result = classifySheet(snapshot);
    if (fields.some(isSecure) && ['passkey-choice', 'passkey-confirm'].includes(result[0])) {
      return ['passkey-manual', '通行密钥弹窗下的网页含密码框'];
    }
    return result;
  }

  const titled = [snapshot.windowTitle, snapshot.webTitle].some(title => CHALLENGE_TITLE.test(title?.trim() ?? ''));
  const widget = list(web.embeddedAreas).some(area => CHALLENGE_WIDGET.test(`${area?.description ?? ''} ${area?.title ?? ''}`));
  const humanBoxes = checkboxes.filter(box => HUMAN_CHECKBOX.test(`${box?.title ?? ''} ${box?.description ?? ''}`));
  const clickable = humanBoxes.filter(box => box?.enabled === true);
  // 恰好一个已启用的匹配复选框才自己点。再点一次会取消勾选，所以调用方每次授权只点一次。
  if (humanBoxes.length === 1 && clickable.length === 1) return ['human-checkbox', '识别到唯一且已启用的人机验证复选框'];
  const human = humanBoxes.length > 0;
  if ((titled && widget) || human) return ['cloudflare-turnstile', '检测到 Cloudflare 安全质询，需要本人完成'];
  if (titled || widget) return ['unknown', 'Cloudflare 质询特征不完整，无法确认是已知挑战'];

  if (snapshot.sheet) return classifySheet(snapshot);

  const path = url.pathname;
  if (/^\/login\/webauthn(\/|$)/.test(path) || /^\/escalate\/webauthn(\/|$)/.test(path) || /^\/auth\/cli\//.test(path)) {
    const matches = buttons.filter(button => named(button, 'Use security key'));
    return matches.length === 1
      ? ['npm-security-key', '安全密钥页面有唯一的 Use security key 按钮']
      : ['unknown', `Use security key 按钮有 ${matches.length} 个，需要恰好 1 个`];
  }
  if (/^\/login(\/|$)/.test(path)) {
    const secure = fields.filter(isSecure), plain = fields.filter(field => !isSecure(field));
    const signIn = buttons.filter(button => named(button, 'Sign In'));
    return secure.length === 1 && plain.length === 1 && signIn.length === 1
      ? ['npm-login', '登录页有唯一的用户名框、密码框和 Sign In 按钮']
      : ['unknown', `登录页元素不唯一（用户名框 ${plain.length}、密码框 ${secure.length}、Sign In ${signIn.length}）`];
  }
  return ['unknown', '页面不是已知的 npm 登录步骤'];
}

export function execFileResult(file, args, { timeout = 120_000 } = {}) {
  return new Promise(resolve => {
    execFile(file, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
    });
  });
}

function isExecutable(path) {
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
}

// 按源码哈希把 safari-ax.swift 编译到临时目录；同一份源码只编译一次。
export async function compileHelper({ exec = execFileResult, source = SOURCE, cacheRoot = tmpdir(), platform = process.platform } = {}) {
  if (platform !== 'darwin') throw new Error('Safari 无障碍工具只能在 macOS 运行');
  const dir = join(cacheRoot, `coda-safari-ax-${createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 16)}`);
  const out = join(dir, 'safari-ax');
  if (isExecutable(out)) return out;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = `${out}.${randomUUID()}.tmp`;
  const result = await exec('/usr/bin/xcrun', ['--sdk', 'macosx', 'swiftc', '-O', source, '-o', temp]);
  if (result.status !== 0) {
    rmSync(temp, { force: true });
    throw new Error(`编译 safari-ax.swift 失败：${result.stderr.trim()}`);
  }
  if (isExecutable(out)) rmSync(temp, { force: true });
  else renameSync(temp, out);
  return out;
}

// runner(command, args) → { status, stdout, stderr }；command 为 'open'（打开地址）或 'safari-ax'（AX 工具）。
export function createRunner({ compile = compileHelper, exec = execFileResult } = {}) {
  let helper;
  return async (command, args) => {
    if (command === 'open') return exec('/usr/bin/open', args);
    helper ??= await compile();
    return exec(helper, args);
  };
}

function parseJson(result, what) {
  if (result.status !== 0) {
    let reason = result.stderr?.trim();
    try { reason = JSON.parse(result.stdout).reason ?? reason; } catch { /* 用 stderr */ }
    throw new Error(`${what}失败：${reason || `退出码 ${result.status}`}`);
  }
  try { return JSON.parse(result.stdout); } catch { throw new Error(`${what}的输出不是 JSON`); }
}

export async function openAuthUrl(url, runner) {
  const href = validateNpmAuthUrl(url);
  const result = await runner('open', ['-b', SAFARI, href]);
  if (result.status !== 0) throw new Error(`用 Safari 打开地址失败：${result.stderr?.trim() || `退出码 ${result.status}`}`);
  return { ok: true, url: href };
}

export async function observeSafari(runner, expectedId) {
  const snapshot = parseJson(await runner('safari-ax', ['snapshot']), '读取 Safari 快照');
  return { ...classifySnapshot(snapshot, expectedId), snapshot };
}

const REQUIRED_STATE = { 'Sign In': 'npm-login', 'Use security key': 'npm-security-key' };

// 点击前 JS 先按 expectedId 观测分类，safari-ax 点击时再对当前焦点窗口重核一次同一标识。
export async function pressWebButton(button, runner, expectedId) {
  if (!WEB_BUTTONS.includes(button)) throw new Error(`只允许点击 ${WEB_BUTTONS.join(' / ')}`);
  const { state, reason } = await observeSafari(runner, expectedId);
  if (state !== REQUIRED_STATE[button]) throw new Error(`当前状态是 ${state}，不点击 ${button}：${reason}`);
  return parseJson(await runner('safari-ax', ['press-web-button', button, expectedId]), `点击 ${button}`);
}

export async function pressPasskeyChoice(runner, expectedId) {
  const { state, reason } = await observeSafari(runner, expectedId);
  if (state !== 'passkey-choice') throw new Error(`当前状态是 ${state}，不选择通行密钥：${reason}`);
  return parseJson(await runner('safari-ax', ['press-passkey-choice', expectedId]), '选择通行密钥');
}

export async function pressPasskeyContinue(runner, expectedId) {
  const { state, reason } = await observeSafari(runner, expectedId);
  if (state !== 'passkey-confirm') throw new Error(`当前状态是 ${state}，不点击继续：${reason}`);
  return parseJson(await runner('safari-ax', ['press-passkey-continue', expectedId]), '点击 Passkey 继续');
}

export async function pressHumanCheckbox(runner, expectedId) {
  const { state, reason } = await observeSafari(runner, expectedId);
  if (state === 'human-checkbox') return parseJson(await runner('safari-ax', ['press-human-checkbox', expectedId]), '点击人机验证复选框');
  // 认不出的页面（含切到别的授权）仍是点击失败。已识别成别的步骤或质询时没有点成，交给调用方重新观测。
  if (state === 'unknown') throw new Error(`当前状态是 unknown，不点击人机验证复选框：${reason}`);
  return { ok: true, skipped: true, reason };
}

export async function main(argv = process.argv.slice(2), runner = createRunner()) {
  const [command, ...args] = argv;
  const usage = () => { throw new Error('用法：observe <id> | open <url> | press-web-button <Sign In|Use security key> <id> | press-passkey-continue <id> | press-passkey-choice <id> | press-human-checkbox <id>'); };
  if (command === 'observe' && args.length === 1) return observeSafari(runner, args[0]);
  if (command === 'open' && args.length === 1) return openAuthUrl(args[0], runner);
  if (command === 'press-web-button' && args.length === 2) return pressWebButton(args[0], runner, args[1]);
  if (command === 'press-passkey-continue' && args.length === 1) return pressPasskeyContinue(runner, args[0]);
  if (command === 'press-passkey-choice' && args.length === 1) return pressPasskeyChoice(runner, args[0]);
  if (command === 'press-human-checkbox' && args.length === 1) return pressHumanCheckbox(runner, args[0]);
  return usage();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { console.log(JSON.stringify(await main())); }
  catch (error) { console.log(JSON.stringify({ ok: false, error: error.message })); process.exitCode = 1; }
}
