import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  classifySnapshot, cliAuthId, compileHelper, createRunner, main, observeSafari, openAuthUrl, pressHumanCheckbox, pressPasskeyChoice, pressPasskeyContinue,
  pressWebButton, validateNpmAuthUrl, WEB_BUTTONS,
} from '../scripts/npm-browser.mjs';

// 本次 CLI 授权的标识，以及同站点另一个授权（别的窗口或标签页）的标识。
const ID = '0f6e2c1a-8b9d-4e3f-a1b2-c3d4e5f6a7b8', OTHER = '9a8b7c6d-5e4f-4a3b-b2c1-d0e9f8a7b6c5';
const NEXT = `?next=%2Flogin%2Fcli%2F${ID}`;
const HELPER = 'com.apple.AuthenticationServices.Helper';
const secureField = (extra = {}) => ({ role: 'AXTextField', subrole: 'AXSecureTextField', id: 'password', placeholder: null, label: 'Password', enabled: true, ...extra });
const userField = { role: 'AXTextField', subrole: null, id: 'username', placeholder: null, label: 'Username', enabled: true };
const button = title => ({ title, description: null });

function snapshot({ url = `https://www.npmjs.com/login${NEXT}`, web = {}, sheet = null, ...rest } = {}) {
  return {
    axTrusted: true, frontBundle: 'com.apple.Safari', safariRunning: true, windowTitle: 'npm | Sign In', url, webTitle: null,
    web: { embeddedAreas: [], checkboxes: [], textFields: [], buttons: [], ...web }, sheet, helperPids: [], ...rest,
  };
}
const loginPage = (over = {}) => snapshot({ web: { textFields: [userField, secureField()], buttons: [button('Sign In')] }, ...over });
const keyPage = (url = `https://www.npmjs.com/login/webauthn${NEXT}`) =>
  snapshot({ url, web: { buttons: [button('Close notification'), button('Use security key')] } });
const sheet = (over = {}) => ({ sheets: 1, texts: ['通过“Safari”的通行密钥登录“⁦npmjs.com⁩”？'], buttons: ['继续', '取消'], secureFields: [], choiceControls: 0, attachedToWindow: true, ...over });
const passkeyPage = (over = {}, page = {}) => snapshot({ url: `https://www.npmjs.com/login/webauthn${NEXT}`, helperPids: [123], sheet: sheet(over), ...page });
const helperPassword = (extra = {}) => ({ bundleId: HELPER, helperOwned: true, linkedToSafariWindow: true, enabled: true, ...extra });
const state = (value, id = ID) => classifySnapshot(value, id).state;

// Passkey 确认弹窗文案 → 是否精确指向 npmjs.com；JS 分类与 safari-ax.swift 的 mentionsOnlyNpmjs 用同一张表核对。
const MENTIONS = [
  [['通过“user123@example.com”的通行密钥登录“\u2066npmjs.com\u2069”？'], true],
  [['通过“a.b@corp.example.com”的通行密钥登录“npmjs.com”？'], true],
  [['Sign in to "npmjs.com" with passkey "user@gmail.com"'], true],
  [['通过“Safari”的通行密钥登录“⁦npmjs.com⁩”？'], true],
  [['Do you want to sign in to “⁦npmjs.com⁩” with your passkey?'], true],
  [['通过“\u2066npmjs.com\u2069”的通行密钥登录“\u2066npmjs.com\u2069”？'], true],
  [['Sign in to npmjs.com?'], true],
  [['通过“user123@example.com”的通行密钥登录“evil-npmjs.com”？'], false],
  [['通过“user123@example.com”的通行密钥登录“npmjs.com.evil.com”？'], false],
  [['通过“user123@example.com”的通行密钥登录“”？'], false],
  [['通过“user@npmjs.com”的通行密钥登录“evil.test”？'], false],
  [['通过“npmjs.com”的通行密钥登录“”？'], false],
  [['通过“npmjs.com”的通行密钥登录“evil.test”？'], false],
  [['通过“alice.dev@example.org”的通行密钥登录“npmjs.com”？', '另见 evil.test'], false],
  [['Sign in to “evil.test” with your passkey “npmjs.com”?'], false],
  [['Sign in to "npmjs.com@localhost"'], false],
  [['Sign in to "npmjs.com/path"'], false],
  [['Sign in to npmjs.com@localhost with your passkey?'], false],
  [['Sign in to npmjs.com/path'], false],
  // 含 @ 的冲突 URL 不能被当成邮箱剥掉
  [['通过“Safari”的通行密钥登录“npmjs.com”？', 'https://user@evil.test/x'], false],
  [['Sign in to “npmjs.com” with your passkey?', '见 https://user123@example.com@evil.test/x'], false],
  [['npmjs.com'], false],
  [[], false],
];

const humanBox = (over = {}) => ({ title: null, description: 'Verify you are human', enabled: true, ...over });

test('中英文 Cloudflare Turnstile：唯一已启用的复选框可点，只有小组件或多个复选框仍交给本人', () => {
  const zh = snapshot({ windowTitle: '请稍候…', web: { embeddedAreas: [{ description: '包含 Cloudflare 安全质询的小组件', title: null, rect: null }] } });
  const en = snapshot({ webTitle: 'Just a moment...', web: { embeddedAreas: [{ description: 'Widget containing a Cloudflare security challenge', title: null, rect: null }] } });
  for (const value of [zh, en]) assert.equal(state(value), 'cloudflare-turnstile');
  const box = snapshot({ web: { checkboxes: [humanBox()] } });
  const boxZh = snapshot({ web: { checkboxes: [humanBox({ title: '请验证您是真人', description: null })] } });
  const withWidget = snapshot({ windowTitle: '请稍候…', web: { checkboxes: [humanBox()], embeddedAreas: [{ description: 'Cloudflare', title: null, rect: null }] } });
  for (const value of [box, boxZh, withWidget]) assert.equal(state(value), 'human-checkbox');
  assert.equal(state(snapshot({ web: { checkboxes: [{ title: null, description: 'Verify you are human' }] } })), 'cloudflare-turnstile', '没有 enabled 不点');
  assert.equal(state(snapshot({ web: { checkboxes: [humanBox({ enabled: false })] } })), 'cloudflare-turnstile', '未启用不点');
  assert.equal(state(snapshot({ web: { checkboxes: [humanBox(), humanBox({ title: '请验证您是真人' })] } })), 'cloudflare-turnstile', '两个匹配复选框不点');
  assert.equal(state(snapshot({ web: { checkboxes: [humanBox(), { title: '记住我', description: null, enabled: true }] } })), 'human-checkbox', '别的复选框不影响这一个');
  assert.equal(state(snapshot({ windowTitle: 'Just a moment...' })), 'unknown');
  assert.equal(state(loginPage({ web: { ...loginPage().web, embeddedAreas: [{ description: 'Cloudflare', title: null, rect: null }] } })), 'unknown');
  assert.equal(state({ ...box, url: 'https://www.npmjs.com.evil.test/' }), 'unknown');
});

test('npm 登录页要求唯一用户名框、密码框与 Sign In', () => {
  assert.equal(state(loginPage()), 'npm-login');
  assert.equal(state(loginPage({ url: `https://www.npmjs.com/login?next=/login/cli/${ID}` })), 'npm-login');
  const twoSignIn = loginPage();
  twoSignIn.web.buttons.push({ title: null, description: 'Sign In' });
  assert.equal(state(twoSignIn), 'unknown');
  assert.equal(state(snapshot({ web: { textFields: [userField], buttons: [button('Sign In')] } })), 'unknown');
  assert.equal(state(snapshot({ web: { textFields: [userField, secureField({ id: 'a' }), secureField({ id: 'b' })], buttons: [button('Sign In')] } })), 'unknown');
  assert.equal(state(snapshot({ url: `https://www.npmjs.com/${NEXT}`, web: { textFields: [userField, secureField()], buttons: [button('Sign In')] } })), 'unknown');
});

test('npm 安全密钥页覆盖 /login/webauthn、/escalate/webauthn 与 /auth/cli/', () => {
  assert.equal(state(keyPage()), 'npm-security-key');
  // 已登录时新的 CLI 授权链接跳到 /escalate/webauthn?next=/login/cli/<id>（脱敏现场快照）
  const escalate = `https://www.npmjs.com/escalate/webauthn?next=%2Flogin%2Fcli%2F${ID}`;
  assert.equal(state(keyPage(escalate)), 'npm-security-key');
  assert.equal(state(keyPage(`https://www.npmjs.com/escalate/webauthn?next=/login/cli/${ID}`)), 'npm-security-key');
  assert.equal(state(keyPage(`https://www.npmjs.com/escalate/webauthn/${NEXT}`)), 'npm-security-key');
  for (const url of [`https://evil.test/escalate/webauthn${NEXT}`, `http://www.npmjs.com/escalate/webauthn${NEXT}`, `https://npmjs.com/escalate/webauthn${NEXT}`,
    `https://www.npmjs.com/escalate/webauthn?next=%2Flogin%2Fcli%2F${OTHER}`, 'https://www.npmjs.com/escalate/webauthn', `https://www.npmjs.com/escalate/webauthnx${NEXT}`,
    `https://www.npmjs.com/x/escalate/webauthn${NEXT}`]) assert.equal(state(keyPage(url)), 'unknown', url);
  const twice = keyPage(escalate);
  twice.web.buttons.push({ title: null, description: 'Use security key' });
  assert.equal(state(twice), 'unknown');
  assert.equal(state(snapshot({ url: escalate, web: { buttons: [button('Close notification')] } })), 'unknown');
  assert.equal(state(keyPage(escalate), OTHER), 'unknown');
  assert.equal(state({ ...keyPage(escalate), helperPids: [1], sheet: sheet({ texts: ['登录“evil.test”'] }) }), 'unknown', '有冲突 Sheet 时不是安全密钥页');
  assert.equal(state(keyPage(`https://www.npmjs.com/auth/cli/${ID}`)), 'npm-security-key');
  assert.equal(state(keyPage(`https://www.npmjs.com/login/cli/${ID}`)), 'unknown');
  const two = keyPage();
  two.web.buttons.push(button('Use security key'));
  assert.equal(state(two), 'unknown');
  assert.equal(state(snapshot({ url: `https://www.npmjs.com/login/webauthn${NEXT}` })), 'unknown');
});

test('带 U+2066/U+2069 的 Passkey 确认弹窗识别为 passkey-confirm', () => {
  assert.equal(state(passkeyPage()), 'passkey-confirm');
  assert.equal(state(passkeyPage({ texts: ['Do you want to sign in to “⁦npmjs.com⁩” with your passkey?'], buttons: ['Continue', 'Cancel'] })), 'passkey-confirm');
  assert.equal(state(passkeyPage({ texts: ['通过“Safari”的通行密钥登录“npmjs.com”。'] })), 'passkey-confirm');
});

test('真机通行密钥弹窗含邮箱凭据：按登录站点判断，邮箱域名不算冲突；仿冒站点照旧拒绝', () => {
  for (const [texts, ok] of MENTIONS) assert.equal(state(passkeyPage({ texts })), ok ? 'passkey-confirm' : 'unknown', JSON.stringify(texts));
});

test('unknown 原因附带脱敏现场：不含查询参数与授权标识', () => {
  const secret = 'tok_SECRET123';
  const result = classifySnapshot(snapshot({ url: `https://www.npmjs.com/login/cli/${ID}?token=${secret}`, helperPids: [9], sheet: sheet({ sheets: 2 }) }), ID);
  assert.equal(result.state, 'unknown');
  assert.match(result.reason, /现场：front=com\.apple\.Safari, host=www\.npmjs\.com, path=\/login\/cli, sheet=有×2, helper=是, secure=0/);
  const page = classifySnapshot(snapshot({ url: `https://www.npmjs.com/${ID}/x?next=%2Flogin%2Fcli%2F${ID}`, web: { textFields: [secureField()] } }), ID);
  assert.match(page.reason, /host=www\.npmjs\.com, path=\/<redacted>\/x, sheet=无, helper=否, secure=1/);
  const token = classifySnapshot(snapshot({ url: 'https://www.npmjs.com/privateToken/example' }), ID);
  assert.match(token.reason, /path=\/<redacted>\/example,/);
  assert.ok(!token.reason.includes('privateToken'), token.reason);
  assert.match(classifySnapshot(keyPage(`https://www.npmjs.com/escalate/webauthn${NEXT}`), OTHER).reason, /path=\/escalate\/webauthn,/, '路由名照写');
  assert.match(classifySnapshot(snapshot({ url: 'https://www.npmjs.com/cli/abc' }), ID).reason, /path=\/cli\/<redacted>,/, 'cli 之后一律打码');
  for (const [url, path] of [['package/private-package', '/package/<redacted>'], ['org/my-org', '/org/<redacted>'],
    ['settings/someone/tokens', '/settings/<redacted>'], ['~/someone', '/<redacted>/<redacted>']]) {
    const reason = classifySnapshot(snapshot({ url: `https://www.npmjs.com/${url}` }), ID).reason;
    assert.ok(reason.includes(`path=${path},`), reason);
    assert.ok(!/private-package|my-org|someone/.test(reason), reason);
  }
  assert.match(classifySnapshot(snapshot({ url: 'https://www.npmjs.com/login/webauthn' }), ID).reason, /path=\/login\/webauthn,/, '认证路由照写');
  const hex = 'a8f29e4c0d7b13f5c6e824ad';
  const offsite = classifySnapshot(snapshot({ url: `https://example.test/reset/${hex}` }), ID).reason;
  assert.match(offsite, /host=example\.test, path=<redacted>,/, '外站路径整体打码');
  const onsite = classifySnapshot(snapshot({ url: `https://www.npmjs.com/reset/${hex}` }), ID).reason;
  assert.match(onsite, /path=\/reset\/<redacted>,/, '含数字的段打码');
  for (const reason of [offsite, onsite]) assert.ok(!reason.includes(hex), reason);
  assert.match(classifySnapshot(snapshot({ url: 'https://www.npmjs.com/escalate/webauthn' }), ID).reason, /path=\/escalate\/webauthn,/);
  const leak = 'https://evil.test/steal?token=abc';
  const conflict = classifySnapshot(passkeyPage({ texts: [`Sign in to ${leak}`], secureFields: [helperPassword()] }), ID);
  assert.equal(conflict.state, 'unknown');
  assert.match(conflict.reason, /^Sheet 文案明确指向非 npmjs\.com 站点（现场：/);
  assert.ok(!conflict.reason.includes('evil.test') && !conflict.reason.includes('token'), conflict.reason);
  const away = classifySnapshot(loginPage({ frontBundle: 'com.google.Chrome', url: null }), ID);
  assert.match(away.reason, /front=com\.google\.Chrome, host=null, path=null, sheet=无, helper=否, secure=1/);
  for (const { reason } of [result, page, away]) {
    assert.ok(!reason.includes(ID) && !reason.includes(secret) && !reason.includes('next') && !reason.includes('?'), reason);
  }
  assert.equal(classifySnapshot(loginPage(), ID).reason, '登录页有唯一的用户名框、密码框和 Sign In 按钮', '已知状态不附现场');
  assert.equal(classifySnapshot(null).reason, '快照不是对象');
});

test('仿冒域名、歧义与缺失条件的 Passkey 弹窗都是 unknown', () => {
  for (const site of ['evil-npmjs.com', 'npmjs.com.attacker.test', 'www.npmjs.com', 'npmjs.co']) {
    assert.equal(state(passkeyPage({ texts: [`通过“Safari”的通行密钥登录“⁦${site}⁩”？`] })), 'unknown', site);
  }
  assert.equal(state(passkeyPage({ texts: ['通过“npmjs.com”的通行密钥登录“evil.test”？'] })), 'unknown');
  assert.equal(state(passkeyPage({ texts: [] })), 'unknown');
  assert.equal(state(passkeyPage({ texts: ['npmjs.com'] })), 'unknown');
  assert.equal(state(passkeyPage({ buttons: ['取消', '使用其他设备'] })), 'unknown');
  assert.equal(state(passkeyPage({ buttons: ['继续', '继续'] })), 'unknown');
  assert.equal(state(passkeyPage({ choiceControls: 2 })), 'unknown');
  assert.equal(state(passkeyPage({ sheets: 2 })), 'unknown');
  assert.equal(state(passkeyPage({ attachedToWindow: false })), 'unknown');
  assert.equal(state(passkeyPage({ attachedToWindow: undefined })), 'unknown');
  assert.equal(state(passkeyPage({}, { helperPids: [] })), 'unknown');
  assert.equal(state(passkeyPage({}, { url: 'https://evil.test/' })), 'unknown');
});

test('只把当前 npm 授权中归属可信的多凭据弹窗认成可点的通行密钥选择', async () => {
  const chooser = { choiceControls: 2, trustedChoiceControls: 2, clickableChoice: true, buttons: ['取消'] };
  const page = passkeyPage(chooser, { url: `https://www.npmjs.com/escalate/webauthn${NEXT}` });
  assert.equal(state(page), 'passkey-choice');
  assert.equal(state(page, OTHER), 'unknown', '同站的另一条 CLI 授权不能交接');
  for (const over of [
    { trustedChoiceControls: 1 },
    { attachedToWindow: false },
    { sheets: 2 },
    { texts: ['登录“evil.test”'] },
    { texts: [] },
    { secureFields: [helperPassword()] },
  ]) assert.equal(state(passkeyPage({ ...chooser, ...over })), 'unknown', JSON.stringify(over));
  assert.match(classifySnapshot(passkeyPage({ ...chooser, clickableChoice: false, choiceReason: '凭据选择控件是 AXPopUpButton，不能自动点第一条' }), ID).reason, /AXPopUpButton/);
  assert.match(classifySnapshot(passkeyPage({ ...chooser, clickableChoice: false }), ID).reason, /不能自动点第一条/);

  for (const over of [{ helperPids: [] }, { frontBundle: 'com.google.Chrome' }, { url: 'https://evil.test/' }])
    assert.equal(state({ ...page, ...over }), 'unknown', JSON.stringify(over));

  const seen = [];
  const runner = async (_command, args) => {
    seen.push(args[0]);
    if (args[0] === 'press-passkey-choice') return { status: 0, stdout: JSON.stringify({ ok: true, pressed: 'passkey-choice' }), stderr: '' };
    return { status: 0, stdout: JSON.stringify(page), stderr: '' };
  };
  await assert.rejects(pressPasskeyContinue(runner, ID), /passkey-choice/);
  assert.deepEqual(await pressPasskeyChoice(runner, ID), { ok: true, pressed: 'passkey-choice' });
  assert.deepEqual(seen, ['snapshot', 'snapshot', 'press-passkey-choice']);
});

test('Passkey 弹窗按登录站点位置取域名：凭据名是 npmjs.com 也不能顶替站点', () => {
  const text = texts => state(passkeyPage({ texts }));
  assert.equal(text(['通过“\u2066npmjs.com\u2069”的通行密钥登录“\u2066npmjs.com\u2069”？']), 'passkey-confirm');
  assert.equal(text(['通过“npmjs.com”的通行密钥登录“”？']), 'unknown');
  assert.equal(text(['通过“npmjs.com”的通行密钥登录“evil.test”？']), 'unknown');
  assert.equal(text(['通过“npmjs.com”的通行密钥登录“npmjs.com”？', '登录“evil.test”']), 'unknown');
  assert.equal(text(['Sign in to “” with your passkey “npmjs.com”?']), 'unknown');
  assert.equal(text(['Sign in to “evil.test” with your passkey “npmjs.com”?']), 'unknown');
  assert.equal(text(['Sign in to "npmjs.com@localhost"']), 'unknown');
  assert.equal(text(['Sign in to "npmjs.com/path"']), 'unknown');
  assert.equal(text(['Sign in to npmjs.com@localhost with your passkey?']), 'unknown');
  assert.equal(text(['Sign in to npmjs.com/path']), 'unknown');
  assert.equal(text(['Sign in to npmjs.com?']), 'passkey-confirm');
  assert.equal(text(['Do you want to sign in to “npmjs.com” with your passkey?']), 'passkey-confirm');
});

test('扫描不完整的快照一律 unknown', () => {
  for (const value of [loginPage(), passkeyPage(), keyPage()]) {
    const result = classifySnapshot({ ...value, incomplete: true, incompleteReason: '达到节点数上限' });
    assert.equal(result.state, 'unknown');
    assert.match(result.reason, /不完整.*达到节点数上限/);
  }
  assert.equal(state({ ...loginPage(), incomplete: false, incompleteReason: null }), 'npm-login');
});

test('只有归属 Helper 且父链连回 Safari 窗口的唯一密码框才是 passkey-password-ready', () => {
  const ready = secureFields => passkeyPage({ secureFields });
  assert.equal(state(ready([helperPassword()])), 'passkey-password-ready');
  assert.equal(state(ready([helperPassword({ bundleId: 'com.apple.Safari', helperOwned: false })])), 'unknown');
  assert.equal(state(ready([helperPassword({ linkedToSafariWindow: false })])), 'unknown');
  assert.equal(state(ready([helperPassword(), helperPassword()])), 'unknown');
  assert.equal(state(ready([helperPassword({ enabled: false })])), 'unknown');
  assert.equal(state(ready([helperPassword(), helperPassword({ bundleId: 'com.apple.Safari', helperOwned: false })])), 'unknown');
  assert.equal(state(passkeyPage({ secureFields: [helperPassword()] }, { helperPids: [] })), 'unknown');
  // 网页伪造的密码框只出现在网页里，没有 Sheet：既不是 passkey 状态，也不是已知登录页
  const fake = snapshot({ url: `https://www.npmjs.com/login/webauthn${NEXT}`, helperPids: [123], web: { textFields: [secureField()], buttons: [] } });
  assert.equal(state(fake), 'unknown');
});

test('passkey-password-ready：密码框属于 Helper 但弹窗文案明确登录别的站点时 unknown；无站点文案或明确是 npmjs.com 照常放行', () => {
  const ready = texts => passkeyPage({ texts, secureFields: [helperPassword()] });
  assert.equal(state(ready(['通过“Safari”的通行密钥登录“example.org”？'])), 'unknown');
  assert.equal(state(ready(['Sign in to “⁦example.org⁩” with your passkey?'])), 'unknown');
  assert.match(classifySnapshot(ready(['Sign in to example.org?']), ID).reason, /非 npmjs\.com 站点/);
  assert.equal(state(ready(['通过“Safari”的通行密钥登录“npmjs.com”？'])), 'passkey-password-ready');
  assert.equal(state(ready(['alice.dev@example.org', '请输入密码'])), 'passkey-password-ready', '真机密码框页只显示账号、不重复域名');
  assert.equal(state(ready([])), 'passkey-password-ready');
});

test('非 Safari、HTTP、其他域名与异常快照都是 unknown 并带中文原因', () => {
  const cases = [
    loginPage({ frontBundle: 'com.google.Chrome' }),
    loginPage({ url: 'http://www.npmjs.com/login' }),
    loginPage({ url: 'https://evil-npmjs.com/login' }),
    loginPage({ url: 'https://npmjs.com/login' }),
    loginPage({ url: 'https://user:pw@www.npmjs.com/login' }),
    loginPage({ url: 'https://www.npmjs.com.evil.test/login' }),
    loginPage({ url: null }),
    loginPage({ axTrusted: false }),
    null,
  ];
  for (const value of cases) {
    const result = classifySnapshot(value);
    assert.equal(result.state, 'unknown');
    assert.match(result.reason, /[一-鿿]/);
  }
});

test('cliAuthId 取路径 /auth/cli/<id>、/login/cli/<id> 或 next 解码后的 /login/cli/<id>', () => {
  for (const url of [`https://www.npmjs.com/auth/cli/${ID}`, `https://www.npmjs.com/login/cli/${ID}`, `https://www.npmjs.com/login${NEXT}`,
    `https://www.npmjs.com/login?next=/login/cli/${ID}`, `https://www.npmjs.com/login/webauthn${NEXT}&x=1`, `https://www.npmjs.com:443/auth/cli/${ID}/`])
    assert.equal(cliAuthId(url), ID, url);
  for (const url of ['https://www.npmjs.com/login', 'https://www.npmjs.com/auth/cli/', `https://www.npmjs.com/auth/cli/${ID}/x`, `https://www.npmjs.com/login?next=https://evil.test/login/cli/${ID}`,
    `https://www.npmjs.com/x/login/cli/${ID}`, `https://evil.test/auth/cli/${ID}`, `http://www.npmjs.com/auth/cli/${ID}`, `https://www.npmjs.com/auth/cli/${ID}%2Fx`, null])
    assert.equal(cliAuthId(url), null, String(url));
});

test('同站点双窗口：焦点切到另一个 npm 登录页或另一个授权标识时一律 unknown，不点继续、不进系统密码', async () => {
  const other = `https://www.npmjs.com/login/webauthn?next=%2Flogin%2Fcli%2F${OTHER}`;
  for (const url of [other, `https://www.npmjs.com/auth/cli/${OTHER}`, 'https://www.npmjs.com/login', 'https://www.npmjs.com/login/webauthn']) {
    assert.equal(state(passkeyPage({}, { url })), 'unknown', url);
    assert.equal(state(passkeyPage({ secureFields: [helperPassword()] }, { url })), 'unknown', url);
    assert.equal(state(loginPage({ url })), 'unknown', url);
    assert.equal(state(keyPage(url)), 'unknown', url);
  }
  assert.match(classifySnapshot(passkeyPage({}, { url: other }), ID).reason, /不属于本次 CLI 授权/);
  for (const id of [undefined, '', null]) assert.equal(classifySnapshot(passkeyPage(), id).state, 'unknown');
  assert.equal(state(passkeyPage({}, { url: other }), OTHER), 'passkey-confirm', '对那个授权自己而言它是已知页面');

  const log = [];
  await assert.rejects(pressPasskeyContinue(fakeRunner(passkeyPage({}, { url: other }), log), ID), /当前状态是 unknown，不点击继续：.*不属于本次 CLI 授权/);
  await assert.rejects(pressWebButton('Use security key', fakeRunner(keyPage(other), log), ID), /unknown/);
  await assert.rejects(pressWebButton('Sign In', fakeRunner(loginPage({ url: 'https://www.npmjs.com/login' }), log), ID), /unknown/);
  await assert.rejects(pressHumanCheckbox(fakeRunner(snapshot({ url: other, web: { checkboxes: [humanBox()] } }), log), ID), /不属于本次 CLI 授权/);
  assert.deepEqual(log, Array(4).fill(['safari-ax', 'snapshot']), '只观测，没有点击');
});

test('validateNpmAuthUrl 只放行 https://www.npmjs.com', () => {
  assert.equal(validateNpmAuthUrl('https://www.npmjs.com/login?next=%2Flogin%2Fcli%2Fx'), 'https://www.npmjs.com/login?next=%2Flogin%2Fcli%2Fx');
  assert.equal(validateNpmAuthUrl('https://www.npmjs.com:443/auth/cli/x'), 'https://www.npmjs.com/auth/cli/x');
  for (const bad of ['http://www.npmjs.com/login', 'https://npmjs.com/login', 'https://registry.npmjs.org/', 'https://user:pw@www.npmjs.com/',
    'https://www.npmjs.com@evil.test/', 'https://www.npmjs.com.evil.test/', 'https://www.npmjs.com:8443/', 'javascript:alert(1)', 'not a url', '', undefined]) {
    assert.throws(() => validateNpmAuthUrl(bad), undefined, String(bad));
  }
});

function fakeRunner(snap, log = []) {
  return async (command, args) => {
    log.push([command, ...args]);
    if (command === 'open') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'snapshot') return { status: 0, stdout: JSON.stringify(snap), stderr: '' };
    const pressed = args[0] === 'press-web-button' ? args[1]
      : args[0] === 'press-human-checkbox' ? 'human-checkbox'
      : args[0] === 'press-passkey-choice' ? 'passkey-choice' : '继续';
    return { status: 0, stdout: JSON.stringify({ ok: true, pressed }), stderr: '' };
  };
}

test('操作接口：观测、打开地址与只点白名单按钮', async () => {
  const log = [];
  assert.deepEqual(await openAuthUrl('https://www.npmjs.com/auth/cli/x', fakeRunner(null, log)), { ok: true, url: 'https://www.npmjs.com/auth/cli/x' });
  assert.deepEqual(log, [['open', '-b', 'com.apple.Safari', 'https://www.npmjs.com/auth/cli/x']]);
  await assert.rejects(openAuthUrl('http://www.npmjs.com/', fakeRunner(null, log)));
  assert.equal(log.length, 1);

  const observed = await observeSafari(fakeRunner(loginPage()), ID);
  assert.equal(observed.state, 'npm-login');
  assert.equal(observed.snapshot.url, `https://www.npmjs.com/login${NEXT}`);

  assert.deepEqual(WEB_BUTTONS, ['Sign In', 'Use security key']);
  const pressed = [];
  assert.deepEqual(await pressWebButton('Sign In', fakeRunner(loginPage(), pressed), ID), { ok: true, pressed: 'Sign In' });
  assert.deepEqual(pressed.at(-1), ['safari-ax', 'press-web-button', 'Sign In', ID], 'safari-ax 点击时再核一次授权标识');
  assert.deepEqual(await pressWebButton('Use security key', fakeRunner(keyPage()), ID), { ok: true, pressed: 'Use security key' });
  assert.deepEqual(await pressPasskeyContinue(fakeRunner(passkeyPage(), pressed), ID), { ok: true, pressed: '继续' });
  assert.deepEqual(pressed.at(-1), ['safari-ax', 'press-passkey-continue', ID]);
  const human = snapshot({ web: { checkboxes: [humanBox()] } });
  assert.deepEqual(await pressHumanCheckbox(fakeRunner(human, pressed), ID), { ok: true, pressed: 'human-checkbox' });
  assert.deepEqual(pressed.at(-1), ['safari-ax', 'press-human-checkbox', ID], 'safari-ax 点击时再核一次授权标识');
});

test('白名单拒绝任意按钮名与 Turnstile 复选框，且不会调用任何 runner', async () => {
  const log = [];
  for (const name of ['Verify you are human', '请验证您是真人', 'Sign in', 'sign in', 'Cancel', '', undefined]) {
    await assert.rejects(pressWebButton(name, fakeRunner(loginPage(), log), ID), /只允许点击/);
  }
  assert.deepEqual(log, []);
  const turnstile = snapshot({ web: { checkboxes: [{ title: null, description: 'Verify you are human' }], buttons: [button('Sign In')] } });
  await assert.rejects(pressWebButton('Sign In', fakeRunner(turnstile, log), ID), /cloudflare-turnstile/);
  await assert.rejects(pressWebButton('Use security key', fakeRunner(loginPage(), log), ID), /npm-login/);
  await assert.rejects(pressPasskeyContinue(fakeRunner(passkeyPage({ texts: ['登录“evil-npmjs.com”？'] }), log), ID), /unknown/);
  const widgetOnly = snapshot({ windowTitle: '请稍候…', web: { embeddedAreas: [{ description: 'Cloudflare', title: null, rect: null }] } });
  for (const page of [widgetOnly, snapshot({ web: { checkboxes: [humanBox(), humanBox()] } }), snapshot({ web: { checkboxes: [humanBox({ enabled: false })] } })]) {
    const skipped = await pressHumanCheckbox(fakeRunner(page, log), ID);
    assert.equal(skipped.skipped, true, skipped.reason);
    assert.match(skipped.reason, /Cloudflare/);
  }
  assert.ok(log.every(entry => entry[1] === 'snapshot'));
  const human = snapshot({ web: { checkboxes: [humanBox()] } });
  const pressFailed = async (_command, args) => args[0] === 'press-human-checkbox'
    ? { status: 1, stdout: JSON.stringify({ ok: false, reason: 'AXPress 失败（-25200）' }), stderr: '' }
    : { status: 0, stdout: JSON.stringify(human), stderr: '' };
  await assert.rejects(pressHumanCheckbox(pressFailed, ID), /AXPress 失败/);
});

test('runner 失败与非 JSON 输出会明确报错', async () => {
  const failing = async () => ({ status: 1, stdout: JSON.stringify({ ok: false, reason: '前台应用不是 Safari' }), stderr: '' });
  await assert.rejects(observeSafari(failing), /前台应用不是 Safari/);
  await assert.rejects(observeSafari(async () => ({ status: 0, stdout: 'x', stderr: '' })), /不是 JSON/);
  await assert.rejects(openAuthUrl('https://www.npmjs.com/', async () => ({ status: 1, stdout: '', stderr: 'boom' })), /boom/);
});

test('CLI 子命令分派与未知子命令', async () => {
  assert.equal((await main(['observe', ID], fakeRunner(loginPage()))).state, 'npm-login');
  assert.equal((await main(['observe', OTHER], fakeRunner(loginPage()))).state, 'unknown');
  assert.equal((await main(['open', 'https://www.npmjs.com/login'], fakeRunner(null))).ok, true);
  assert.equal((await main(['press-web-button', 'Sign In', ID], fakeRunner(loginPage()))).pressed, 'Sign In');
  assert.equal((await main(['press-passkey-continue', ID], fakeRunner(passkeyPage()))).ok, true);
  assert.equal((await main(['press-human-checkbox', ID], fakeRunner(snapshot({ web: { checkboxes: [humanBox()] } })))).pressed, 'human-checkbox');
  const chooser = passkeyPage({ choiceControls: 2, trustedChoiceControls: 2, clickableChoice: true, buttons: ['取消'] });
  assert.equal((await main(['press-passkey-choice', ID], fakeRunner(chooser))).pressed, 'passkey-choice');
  for (const argv of [[], ['click'], ['observe'], ['observe', ID, 'x'], ['press-web-button'], ['press-web-button', 'Sign In'], ['open'],
    ['press-passkey-continue'], ['press-passkey-continue', ID, 'x'], ['press-web-button', 'Sign In', ID, 'x'],
    ['press-human-checkbox'], ['press-human-checkbox', ID, 'x'], ['press-passkey-choice'], ['press-passkey-choice', ID, 'x']]) {
    await assert.rejects(main(argv, fakeRunner(loginPage())), /用法/);
  }
});

test('compileHelper 与 createRunner：只在 macOS 编译，按源码哈希缓存', async () => {
  await assert.rejects(compileHelper({ platform: 'linux' }), /macOS/);
  const root = mkdtempSync(join(tmpdir(), 'npm-browser-test-'));
  try {
    const calls = [];
    const exec = async (file, args) => {
      calls.push([file, ...args]);
      const out = args.at(-1);
      if (file === '/usr/bin/xcrun') writeFileSync(out, '#!/bin/sh\n', { mode: 0o755 });
      return { status: 0, stdout: '', stderr: '' };
    };
    const first = await compileHelper({ exec, cacheRoot: root, platform: 'darwin' });
    assert.equal(await compileHelper({ exec, cacheRoot: root, platform: 'darwin' }), first);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(0, 5), ['/usr/bin/xcrun', '--sdk', 'macosx', 'swiftc', '-O']);
    const run = [];
    const runner = createRunner({ compile: async () => first, exec: async (file, args) => (run.push([file, ...args]), { status: 0, stdout: '', stderr: '' }) });
    await runner('safari-ax', ['snapshot']);
    await runner('open', ['-b', 'com.apple.Safari', 'https://www.npmjs.com/']);
    assert.deepEqual(run, [[first, 'snapshot'], ['/usr/bin/open', '-b', 'com.apple.Safari', 'https://www.npmjs.com/']]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('compileHelper 同进程并发调用：临时文件后缀唯一，只留下一份缓存', async () => {
  const root = mkdtempSync(join(tmpdir(), 'npm-browser-race-'));
  try {
    const temps = [];
    const exec = async (file, args) => {
      temps.push(args.at(-1));
      writeFileSync(args.at(-1), '#!/bin/sh\n', { mode: 0o755 });
      await new Promise(resolve => setTimeout(resolve, 10));
      return { status: 0, stdout: '', stderr: '' };
    };
    const [a, b] = await Promise.all([1, 2].map(() => compileHelper({ exec, cacheRoot: root, platform: 'darwin' })));
    assert.equal(a, b);
    assert.equal(temps.length, 2);
    assert.notEqual(temps[0], temps[1]);
    assert.deepEqual(readdirSync(join(a, '..')), ['safari-ax']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('macOS：safari-ax.swift 能编译，非法子命令与非白名单按钮返回非零且不碰 Safari', { skip: process.platform !== 'darwin' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'npm-browser-swift-'));
  try {
    const helper = await compileHelper({ cacheRoot: root });
    for (const args of [[], ['bogus'], ['snapshot', 'x'], ['press-web-button'], ['press-web-button', 'Verify you are human', ID],
      ['press-web-button', '请验证您是真人', ID], ['press-web-button', 'sign in', ID], ['press-web-button', 'Sign In'], ['press-web-button', 'Sign In', ID, 'x'],
      ['press-web-button', 'Sign In', 'a/b'], ['press-web-button', 'Sign In', ''], ['press-passkey-continue'], ['press-passkey-continue', ID, 'x'], ['press-passkey-continue', '../x'],
      ['press-human-checkbox'], ['press-human-checkbox', ID, 'x'], ['press-human-checkbox', 'a/b'], ['press-human-checkbox', ''],
      ['press-passkey-choice'], ['press-passkey-choice', ID, 'x'], ['press-passkey-choice', ''], ['press-passkey-choice', '../x']]) {
      const result = spawnSync(helper, args, { encoding: 'utf8' });
      assert.equal(result.status, 2, args.join(' '));
      assert.equal(result.stdout, '');
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// 逻辑验证：去掉 safari-ax.swift 的命令行入口，换成用模拟节点跑窗口/Sheet 结构判断、用 MENTIONS 跑 mentionsOnlyNpmjs 的入口。
const SWIFT_HARNESS = `
final class N {
    let name: String, role: String
    var parent: N?
    var children: [N] = []
    var sheets: [N] = []
    var attrs: [String: String] = [:]
    var actions: Set<String> = []
    init(_ name: String, _ role: String, _ parent: N? = nil, _ attrs: [String: String] = [:], _ actions: Set<String> = []) {
        self.name = name; self.role = role; self.parent = parent; self.attrs = attrs; self.actions = actions; parent?.children.append(self)
    }
}
let mock = Tree<N>(role: { $0.role }, parent: { $0.parent }, children: { $0.children }, sheets: { $0.sheets }, same: { $0 === $1 })
let mockReader = Reader<N>(tree: mock, role: { n, _ in n.role }, children: { n, _ in n.children }, sheets: { n, _ in n.sheets },
                           text: { n, name, gaps in
                               if n.attrs["gap:" + name] == "1" { gaps.note("读取 \\(name) 出错（-25200）"); return nil }
                               return n.attrs[name]
                           }, url: { $0.attrs["AXURL"] }, rect: { _ in NSNull() },
                           enabled: { ($0.attrs["AXEnabled"] ?? "1") != "0" }, owner: { $0.attrs["owner"] },
                           canPress: { n, gaps in
                               if n.attrs["gap:AXActionNames"] == "1" { gaps.note("读取 AXActionNames 出错（-25200）"); return false }
                               return n.actions.contains("AXPress")
                           })

// 同一次观测：宿主窗口带 AXWebArea(AXURL)；外层 Sheet 列在窗口 AXSheets，内层焦点 Sheet 的 AXParent 指向外层，
// 但外层只通过 AXSheets 暴露它（不在 AXChildren 里）；内层含密码框、按钮与文案。
func nestedObservation(_ url: String, choiceOwner: String? = nil) -> [String: Any] {
    let app = N("app", "AXApplication"), window = N("window", "AXWindow", app, ["AXTitle": "npm"])
    _ = N("web", "AXWebArea", window, ["AXURL": url])
    let outer = N("outer", "AXSheet", window), inner = N("inner", "AXSheet")
    inner.parent = outer
    outer.sheets = [inner]
    window.sheets = [outer]
    _ = N("text", "AXStaticText", inner, ["AXValue": "通过“Safari”的通行密钥登录“npmjs.com”？"])
    if let choiceOwner {
        _ = N("choice", "AXRow", inner, ["owner": choiceOwner], ["AXPress"])
        _ = N("anotherChoice", "AXRadioButton", inner, ["owner": "com.apple.AuthenticationServices.Helper"], ["AXPress"])
    } else {
        _ = N("pw", "AXTextField", inner, ["AXSubrole": "AXSecureTextField", "owner": "com.apple.AuthenticationServices.Helper"])
    }
    _ = N("ok", "AXButton", inner, ["AXTitle": "继续"])
    var o = Observation(mockReader)
    inspect(&o, focused: inner, main: window, windows: [window])
    return o.report()
}

// 真机结构：AXApplication → AXWindow → AXSheet（顶层，列在 AXSheets）→ AXSheet（嵌套）；另有一个无关窗口。
// innerLinked: false 时内层 Sheet 的 AXParent 不可达，只能从外层 Sheet 的 AXChildren 找到它。
func scene(focus: String, linked: Bool = true, innerLinked: Bool = true, listed: Bool = true, mainIsOther: Bool = true) -> [String: Any] {
    let app = N("app", "AXApplication"), other = N("other", "AXWindow", app), window = N("window", "AXWindow", app)
    let outer = N("outer", "AXSheet", linked ? window : nil), inner = N("inner", "AXSheet", innerLinked ? outer : nil), orphan = N("orphan", "AXSheet")
    if !innerLinked { outer.children.append(inner) }
    if listed { window.sheets = [outer] }
    let loop = N("loop", "AXSheet"); loop.parent = N("loop2", "AXGroup", loop)
    let focused = ["outer": outer, "inner": inner, "orphan": orphan, "window": window, "loop": loop][focus]
    guard let host = hostWindow(focused: focused, main: mainIsOther ? other : window, windows: [other, window], mock) else { return ["host": NSNull()] }
    let found = host.sheets  // page.walk 与 AXSheets 收集到的顶层 Sheet
    let sheets = withFocusedSheet(found, focused: focused, mock)
    return ["host": host.name, "sheets": sheets.count, "attached": sheets.allSatisfy { attached($0, to: host, mock) }]
}

func observedSheet(_ url: String, _ inner: N) -> Observation<N> {
    let app = N("app", "AXApplication"), window = N("window", "AXWindow", app)
    _ = N("web", "AXWebArea", window, ["AXURL": url])
    inner.parent = window
    window.sheets = [inner]
    var o = Observation(mockReader)
    o.trusted = true
    o.front = K.safari
    o.helperPids = [1]
    inspect(&o, focused: inner, main: window, windows: [window])
    return o
}
func choiceProbe(_ url: String) -> [String: Any] {
    let inner = N("inner", "AXSheet")
    _ = N("text", "AXStaticText", inner, ["AXValue": "通过“Safari”的通行密钥登录“npmjs.com”？"])
    _ = N("radio", "AXRadioButton", inner, ["owner": K.helper], ["AXPress"])
    _ = N("ok", "AXButton", inner, ["AXTitle": "继续"])
    let first = observedSheet(url, inner)
    let target = firstClickable(first.sheet!.choices)!
    let expected = cliAuthId(url)!
    let same = continueOnSameSheet(observedSheet(url, inner), expected, target.sheet) != nil
    let other = N("other", "AXSheet")
    _ = N("text2", "AXStaticText", other, ["AXValue": "通过“Safari”的通行密钥登录“npmjs.com”？"])
    _ = N("ok2", "AXButton", other, ["AXTitle": "继续"])
    let replaced = continueOnSameSheet(observedSheet(url, other), expected, target.sheet) != nil
    var incomplete = observedSheet(url, inner)
    incomplete.page.gaps.note("达到节点数上限")
    let partial = continueOnSameSheet(incomplete, expected, target.sheet) != nil
    let popup = N("popupSheet", "AXSheet")
    _ = N("text3", "AXStaticText", popup, ["AXValue": "通过“Safari”的通行密钥登录“npmjs.com”？"])
    _ = N("menu", "AXPopUpButton", popup, ["owner": K.safari], ["AXPress"])
    let dead = N("dead", "AXSheet")
    _ = N("text4", "AXStaticText", dead, ["AXValue": "通过“Safari”的通行密钥登录“npmjs.com”？"])
    _ = N("radio2", "AXRadioButton", dead, ["owner": K.helper])
    let skip = N("skip", "AXSheet")
    _ = N("text5", "AXStaticText", skip, ["AXValue": "通过“Safari”的通行密钥登录“npmjs.com”？"])
    _ = N("firstRadio", "AXRadioButton", skip, ["owner": K.helper])
    _ = N("secondRadio", "AXRadioButton", skip, ["owner": K.helper], ["AXPress"])
    let picker = N("picker", "AXSheet", nil, ["AXIdentifier": "AuthorizationView"])
    _ = N("site", "AXStaticText", picker, ["AXValue": "登录“npmjs.com”"])
    let table = N("table", "AXTable", picker, ["AXIdentifier": "SingleCredentialProviderTable"])
    let row = N("row", "AXRow", table, ["owner": K.safari, "AXEnabled": "0"])
    _ = N("cell", "AXCell", row, ["owner": K.safari])
    let selectable = observedSheet(url, picker).report()
    table.attrs["AXIdentifier"] = "other"
    let otherTable = observedSheet(url, picker).report()
    row.attrs["AXEnabled"] = "1"
    let second = N("second", "AXRow", table, ["owner": K.safari])
    _ = N("cell2", "AXCell", second, ["owner": K.safari])
    let noContinue = observedSheet(url, picker).report()
    _ = N("continue", "AXButton", picker, ["AXTitle": "继续", "AXIdentifier": "CredentialPickerContinueButton"])
    let multi = observedSheet(url, picker)
    let selected = credentialRow(multi.sheet!, mockReader, multi.page.gaps)
    let titleGap = N("titleGap", "AXSheet")
    _ = N("text6", "AXStaticText", titleGap, ["AXValue": "通过“Safari”的通行密钥登录“npmjs.com”？"])
    _ = N("radio3", "AXRadioButton", titleGap, ["owner": K.helper], ["AXPress"])
    _ = N("hiddenContinue", "AXButton", titleGap, ["AXTitle": "继续", "gap:AXTitle": "1"])
    _ = N("visibleContinue", "AXButton", titleGap, ["AXTitle": "继续"])
    let titleObs = observedSheet(url, titleGap)
    let titleTarget = firstClickable(titleObs.sheet!.choices)!
    let subGap = N("subGap", "AXSheet")
    _ = N("text7", "AXStaticText", subGap, ["AXValue": "通过“Safari”的通行密钥登录“npmjs.com”？"])
    _ = N("radio4", "AXRadioButton", subGap, ["owner": K.helper], ["AXPress"])
    _ = N("hiddenPassword", "AXTextField", subGap, ["AXSubrole": "AXSecureTextField", "gap:AXSubrole": "1", "owner": K.helper])
    _ = N("subContinue", "AXButton", subGap, ["AXTitle": "继续"])
    let subObs = observedSheet(url, subGap)
    let subTarget = firstClickable(subObs.sheet!.choices)!
    return ["same": same, "replaced": replaced, "partial": partial,
            "popup": observedSheet(url, popup).report(), "nopress": observedSheet(url, dead).report(),
            "selectable": selectable, "otherTable": otherTable,
            "multi": multi.report(), "firstRow": selected?.element === row, "noContinue": noContinue,
            "skipFirst": observedSheet(url, skip).report(),
            "titleBlocked": continueOnSameSheet(titleObs, expected, titleTarget.sheet) != nil,
            "titleIncomplete": titleObs.page.gaps.reason != nil,
            "subBlocked": continueOnSameSheet(subObs, expected, subTarget.sheet) != nil,
            "subIncomplete": subObs.page.gaps.reason != nil,
            "subSecure": subObs.sheet!.secure.count]
}
let cases = try! JSONSerialization.jsonObject(with: Data(CommandLine.arguments[1].utf8)) as! [[String]]
let url = CommandLine.arguments[2]
emit(["mentions": cases.map(mentionsOnlyNpmjs), "nested": nestedObservation(url),
      "picker": nestedObservation(url, choiceOwner: "com.apple.Safari"),
      "foreignPicker": nestedObservation(url, choiceOwner: "com.example.other"),
      "probe": choiceProbe(url), "scenes": [
    "outer": scene(focus: "outer"), "inner": scene(focus: "inner"), "unlinked": scene(focus: "outer", linked: false),
    "unlisted": scene(focus: "outer", listed: false), "innerUnlinked": scene(focus: "inner", linked: false, innerLinked: false), "orphan": scene(focus: "orphan", mainIsOther: false),
    "window": scene(focus: "window"), "none": scene(focus: "none", mainIsOther: false), "loop": scene(focus: "loop", mainIsOther: false),
]])
`;

test('macOS：safari-ax.swift 焦点落在 AXSheet 时解析到宿主窗口且 Sheet 只算一个、嵌套焦点 Sheet 照常扫描；mentionsOnlyNpmjs 与 JS 一致', { skip: process.platform !== 'darwin' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'npm-browser-swift-logic-'));
  try {
    const source = readFileSync(new URL('../scripts/safari-ax.swift', import.meta.url), 'utf8');
    const cut = source.indexOf('// —— 命令行入口');
    assert.ok(cut > 0, '找不到命令行入口标记');
    const main = join(root, 'main.swift'), bin = join(root, 'logic');
    writeFileSync(main, source.slice(0, cut) + SWIFT_HARNESS);
    const built = spawnSync('/usr/bin/xcrun', ['--sdk', 'macosx', 'swiftc', main, '-o', bin], { encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const url = `https://www.npmjs.com/login/webauthn${NEXT}`;
    const run = spawnSync(bin, [JSON.stringify(MENTIONS.map(([texts]) => texts)), url], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const { mentions, nested, picker, foreignPicker, probe, scenes } = JSON.parse(run.stdout);
    assert.equal(nested.url, url, '宿主窗口的网页地址照常读到');
    assert.equal(nested.sheet.sheets, 1, '内层焦点 Sheet 不另算一个');
    assert.deepEqual(nested.sheet.buttons, ['继续'], '只经 AXSheets 暴露的内层焦点 Sheet 也被扫描');
    assert.deepEqual(nested.sheet.texts, ['通过“Safari”的通行密钥登录“npmjs.com”？']);
    assert.deepEqual(nested.sheet.secureFields, [{ bundleId: HELPER, helperOwned: true, linkedToSafariWindow: true, enabled: true }]);
    assert.equal(nested.sheet.attachedToWindow, true);
    assert.equal(classifySnapshot({ ...nested, axTrusted: true, frontBundle: 'com.apple.Safari', helperPids: [1] }, ID).state, 'passkey-password-ready');
    for (const [observed, trusted, expected] of [[picker, 2, 'passkey-choice'], [foreignPicker, 1, 'unknown']]) {
      assert.equal(observed.sheet.choiceControls, 2);
      assert.equal(observed.sheet.trustedChoiceControls, trusted);
      assert.equal(observed.sheet.clickableChoice, true);
      assert.equal(classifySnapshot({ ...observed, axTrusted: true, frontBundle: 'com.apple.Safari', helperPids: [1] }, ID).state, expected);
    }
    const seen = (report, id = ID) => classifySnapshot({ ...report, axTrusted: true, frontBundle: 'com.apple.Safari', helperPids: [1] }, id);
    assert.equal(probe.same, true, '同一张 Sheet 且扫描完整才点继续');
    assert.equal(probe.replaced, false, '换成另一张 Sheet 不点继续');
    assert.equal(probe.partial, false, '第二次扫描不完整不点继续');
    assert.equal(probe.selectable.sheet.clickableChoice, false);
    assert.equal(probe.selectable.sheet.selectableRow, true);
    assert.equal(seen(probe.selectable).state, 'passkey-choice');
    assert.equal(seen(probe.otherTable).state, 'passkey-manual');
    assert.equal(seen(probe.noContinue).state, 'passkey-manual');
    assert.equal(probe.multi.sheet.choiceControls, 4);
    assert.equal(seen(probe.multi).state, 'passkey-choice');
    assert.equal(probe.firstRow, true);
    assert.equal(probe.popup.sheet.clickableChoice, false);
    assert.equal(probe.popup.sheet.choiceControls, 1);
    assert.match(seen(probe.popup).reason, /AXPopUpButton/);
    assert.equal(seen(probe.popup).state, 'passkey-manual');
    assert.equal(probe.nopress.sheet.clickableChoice, false);
    assert.match(seen(probe.nopress).reason, /第一条通行密钥（AXRadioButton）不支持 AXPress/);
    assert.equal(probe.skipFirst.sheet.clickableChoice, false, '第一条不能点时不改点后面那条');
    assert.match(probe.skipFirst.sheet.choiceReason, /第一条通行密钥（AXRadioButton）不支持 AXPress/);
    assert.equal(seen(probe.skipFirst).state, 'passkey-manual');
    assert.equal(probe.titleBlocked, false, '按钮文案读失败不点继续');
    assert.equal(probe.titleIncomplete, true);
    assert.equal(probe.subBlocked, false, '密码框子角色读失败不点继续');
    assert.equal(probe.subIncomplete, true);
    assert.equal(probe.subSecure, 0, '读失败的密码框不会被当成没有密码框');
    MENTIONS.forEach(([texts, ok], i) => assert.equal(mentions[i], ok, JSON.stringify(texts)));
    const one = { host: 'window', sheets: 1, attached: true };
    assert.deepEqual(scenes.outer, one, '焦点是顶层 Sheet');
    assert.deepEqual(scenes.inner, one, '焦点是嵌套 Sheet：沿父链到宿主窗口，不把子 Sheet 另算一个');
    assert.deepEqual(scenes.unlinked, one, 'AXParent 不可达：按 AXSheets 归属找到宿主，不用主窗口顶替');
    assert.deepEqual(scenes.unlisted, one, 'AXSheets 没列出焦点 Sheet 时补进顶层');
    assert.deepEqual(scenes.innerUnlinked, one, '内层 Sheet 父链断开：外层 Sheet 列在 AXSheets 且子树含它，宿主即该窗口，只算外层一个');
    assert.deepEqual(scenes.orphan, { host: null }, '找不到归属的 Sheet 不硬拼到主窗口');
    assert.deepEqual(scenes.window, { host: 'window', sheets: 1, attached: true });
    assert.deepEqual(scenes.none, { host: 'window', sheets: 1, attached: true }, '没有焦点窗口时用主窗口');
    assert.deepEqual(scenes.loop, { host: null }, '父链成环时停止');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
