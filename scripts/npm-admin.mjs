#!/usr/bin/env node
// .coda/workflows/npm-admin.bpmn 的各步骤：新包首发（bootstrap）与单版本废弃（deprecate）时在本机登录 npm。
// 两个并行分支只经 $CODA_ARTIFACTS/npm-admin/ 里的非密文状态文件交流：run-cli 跑 npm CLI，写 auth-url.json / auth-settled.json / cli-done.json /
// cleanup.json；poll-step 在 Safari 打开授权链接、只在授权未完成时观测页面。识别到唯一的人机验证复选框就自己点一次；
// 点之前复选框变了就改为要人机验证，不因此中止授权。通行密钥弹窗（含多条凭据）也由脚本自己点第一条，不把桌面交给本人。
// 其余告诉流程下一步要凭据还是系统密码。
// 放弃时写 browser-abort.json，run-cli 随即停下。隔离的 npmrc 与 token 只在 run-cli 的私有临时目录里，用完 logout 并删除。
// 每个子命令的参数取自环境变量：
//   MODE PACKAGE VERSION MESSAGE DEFER  preflight | run-cli | verify-bootstrap（MODE 为 bootstrap、verify 或 deprecate；verify 不登录 npm）
//   SECRETS                       unpack-secrets（secret-request 的 secrets JSON 字符串）
//   reuse-secrets | load-secrets  记下本会话已存的固定内存句柄 / 取出本次运行记下的句柄与下一个要填的字段供代填
//   REASON                        abort-browser
//   poll-step | post-web-login | finish
// 唯一带命令行参数的是 verify-system-auth --seq=<n> --auth-id=<id>（poll-step 给出 system_auth 时输出的 auth_seq 与 auth_id）。
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { cliAuthId, createRunner, isEscalationSheet, observeSafari, openAuthUrl, pressHumanCheckbox, pressPasskeyChoice, pressPasskeyContinue, pressWebButton, validateNpmAuthUrl } from './npm-browser.mjs';
import { ptyCommand } from './npm-pty.mjs';
import { REGISTRY, REGISTRY_FLAGS, REPO, WORKFLOW, assertOwned, deprecateInput, packages, registryVersion, selectPackages } from './publish-npm.mjs';

const PUBLISH = fileURLToPath(new URL('./publish-npm.mjs', import.meta.url));
export const FILES = Object.freeze({
  auth: 'auth-url.json', settled: 'auth-settled.json', done: 'cli-done.json', cleanup: 'cleanup.json', abort: 'browser-abort.json', state: 'browser-state.json',
});

export function stateDir(artifacts) {
  if (!artifacts) throw new Error('缺少 CODA_ARTIFACTS');
  return join(artifacts, 'npm-admin');
}

export function readState(dir, name) {
  try { return JSON.parse(readFileSync(join(dir, name), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// 先写临时文件再改名，另一个分支读到的总是完整的 JSON。
export function writeState(dir, name, value) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${name}.${randomUUID()}.tmp`);
  writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temp, join(dir, name));
}

const oneLine = value => String(value ?? '').replace(/\s*[\r\n]+\s*/g, ' ');

function writeOutputs(values, file) {
  if (!file) throw new Error('缺少 GITHUB_OUTPUT');
  appendFileSync(file, Object.entries(values).map(([key, value]) => `${key}=${oneLine(value)}\n`).join(''));
}

// publish-npm.mjs 的单版本文档：404 为 null，其他非 200 报错。
async function versionDoc(name, version, fetch) {
  const data = await registryVersion(name, version, fetch);
  if (data.status === 404) return null;
  if (data.status !== undefined) throw new Error(`读取 ${name}@${version} 失败：registry 返回 ${data.status}`);
  return data;
}

// bootstrap、verify：包须在本仓公开清单里，目标版本就是本仓 package.json 的版本（publish.yml 发的就是它）；verify 不写 npm，不需要登录。
// deprecate：沿用 publish-npm.mjs --deprecate 的输入规则、单版本读取与仓库归属（本仓清单内，或 registry repository 指向本仓）；
// 版本须已在 npm 上，已带同样的废弃说明时不必再写。
// defer 只认缺省（空）、true、false，且 true 只配 bootstrap：写 npm 之前就在这里拒绝别的值（如拼错的 tru），流程据返回的布尔值分支。
const DEFER = new Map([['', false], ['false', false], ['true', true]]);

export async function preflight({ mode, name, version = '', message = '', defer = '' }, { fetch = globalThis.fetch, list = packages } = {}) {
  if (!DEFER.has(defer)) throw new Error(`defer 只能留空、true 或 false：${defer}`);
  if (DEFER.get(defer) && mode !== 'bootstrap') throw new Error(`defer=true 只用于 bootstrap：${mode}`);
  if (mode === 'bootstrap' || mode === 'verify') {
    if (message) throw new Error(`${mode} 不接受 message`);
    const [{ manifest }] = selectPackages(list(), name);
    if (version && version !== manifest.version) throw new Error(`${mode} 的 version 只能是 ${name} 在本仓的版本 ${manifest.version}：${version}`);
    const data = await versionDoc(name, manifest.version, fetch);
    return { needs_write: mode === 'bootstrap', defer: DEFER.get(defer), version: manifest.version, registry: data ? 'published' : 'missing' };
  }
  if (mode === 'deprecate') {
    const text = deprecateInput({ name, version, message });
    const data = await versionDoc(name, version, fetch);
    if (data?.version !== version) throw new Error(`${name}@${version} 在 npm 上不存在`);
    assertOwned(name, data, list());
    const done = data.deprecated === text;
    return { needs_write: !done, defer: false, version, registry: done ? 'deprecated' : 'published' };
  }
  throw new Error(`mode 只能是 bootstrap、verify 或 deprecate：${mode}`);
}

const HANDLE = /^memory:\S+$/;
// secret-request 带 file 时存成的本会话内存句柄（与 npm-admin.bpmn 的 file 参数一致），同会话重试或再次运行先试着直接用它们代填。
export const SAVED_FILE = 'npm-admin-www-npmjs-com';
export const SAVED_HANDLES = Object.freeze({ username: `memory:${SAVED_FILE}/username`, password: `memory:${SAVED_FILE}/password` });

// 句柄记进 browser-state.json：本次运行之后的登录页直接用它们代填；source 区分复用（reused）与刚收到（requested）。
// next 是 load-secrets 之后先填的字段：复用时用户名已在试填时填好，只差密码；取出一次即复位。
// requestedFresh 记本次运行已弹过 secret-request：之后登录再被拒就放弃，不再要凭据。
function rememberHandles(dir, handles, source, next = 'username') {
  writeState(dir, FILES.state, {
    ...readState(dir, FILES.state), credentials: true, handles: { ...handles, source }, next, ...(source === 'requested' && { requestedFresh: true }),
  });
}

// 点 Sign In；用的是复用句柄就记下 reusedSubmitted，poll-step 据此在登录被拒时改要一次新凭据。
export async function submitLogin(dir, browser) {
  const state = readState(dir, FILES.state);
  await browser.press('Sign In', state?.authId);
  if (state?.handles?.source === 'reused') writeState(dir, FILES.state, { ...state, reusedSubmitted: true });
}

export function loadHandles(dir) {
  const { next = 'username', ...state } = readState(dir, FILES.state) ?? {};
  if (!state.handles) throw new Error('本次运行还没有记下 npm 凭据句柄');
  writeState(dir, FILES.state, state);
  return { ...state.handles, next };
}

// secret-request 的 secrets 是 JSON 字符串；只放行两个 memory: 句柄，报错时不带原值。
export function unpackSecretHandles(text) {
  let secrets;
  try { secrets = JSON.parse(text); } catch { throw new Error('secrets 不是合法的 JSON'); }
  if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) throw new Error('secrets 不是对象');
  const handles = {};
  for (const field of ['username', 'password']) {
    const value = secrets[field];
    if (typeof value !== 'string' || !value) throw new Error(`secrets 缺少 ${field}`);
    if (!HANDLE.test(value)) throw new Error(`secrets.${field} 不是 memory: 句柄`);
    handles[field] = value;
  }
  return handles;
}

// PTY 里行首可能带 script 回显的 ^D 与退格，npm 也会上色：去掉它们与控制符、首尾空白后，整行只能是标题，或标题加 npmjs.com 链接。
// 夹在 npm notice 等日志或回显里的 Login at: 不算。
const AUTH_TITLE = /^(?:Login at|Authenticate your account at):?(?:\s+(https:\/\/www\.npmjs\.com\/\S*))?$/;
const CONTROL = /\x1b\[[0-9;?]*[ -\/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f]/g;
const ECHO_EOF = /^(?:\^D\x08*|\^@)+/;
const clean = line => line.replace(ECHO_EOF, '').replace(CONTROL, '').trim();

// npm 打印「<标题>:\n<链接>」；链接也可能和标题同一行。返回是否还在等标题后的链接。
function scanLine(line, pending, onUrl) {
  const text = clean(line);
  if (pending) {
    if (!text) return true;
    onUrl(text.split(/\s+/)[0]);
    return false;
  }
  const match = AUTH_TITLE.exec(text);
  if (!match) return false;
  if (!match[1]) return true;
  onUrl(match[1]);
  return false;
}

// 子进程自成进程组，中止时整组 TERM，宽限后 KILL；输出实时转到本步骤日志并逐行扫描授权链接。
function runChild(cmd, args, what, { env, signal, onUrl = () => {}, onMarker, marker, killGrace, pty = false }) {
  return new Promise((resolvePromise, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const [file, argv] = pty ? ptyCommand(cmd, args) : [cmd, args];
    // script -c 经 $SHELL 执行，固定 /bin/sh 让上面的引号规则成立。
    const child = spawnChild(file, argv, { env: pty ? { ...env, SHELL: '/bin/sh' } : env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stdout = '', timer;
    const kill = sig => { try { process.kill(-child.pid, sig); } catch { /* 已退出 */ } };
    const onAbort = () => { kill('SIGTERM'); timer = setTimeout(() => kill('SIGKILL'), killGrace); };
    signal.addEventListener('abort', onAbort, { once: true });
    for (const [stream, out] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      let buffer = '', pending = false;
      const scan = lines => {
        for (const line of lines) {
          if (marker && clean(line) === marker) onMarker();
          else pending = scanLine(line, pending, onUrl);
        }
      };
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        out.write(chunk);
        if (stream === child.stdout) stdout += chunk;
        const lines = (buffer + chunk).split(/\r?\n/);
        buffer = lines.pop();
        scan(lines);
      });
      stream.on('end', () => scan([buffer]));
    }
    child.on('error', error => { signal.removeEventListener('abort', onAbort); reject(new Error(`${what}无法启动：${error.message}`)); });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) return reject(signal.reason);
      if (code !== 0) return reject(Object.assign(new Error(`${what}失败：${code === null ? `信号 ${sig}` : `退出码 ${code}`}`), { exitCode: code }));
      resolvePromise({ stdout });
    });
  });
}

// 在同一个隔离 npmrc 下登录、核验、执行 publish-npm.mjs 的写操作，写 cli-done.json，最后（有 token 时）logout、删掉临时目录并写 cleanup.json。
// 登录或写操作一结束就写 auth-settled.json：此前的授权链接都已用完，浏览器分支不再观测旧页面。
// browser-abort.json 出现或 signal 中止时立刻结束活跃子进程。
export async function runCli({ mode, name, version, message }, {
  dir, npm = 'npm', publish = [process.execPath, PUBLISH], env = process.env, tmpRoot = env.RUNNER_TEMP || tmpdir(), signal, killGrace = 5000, watchMs = 500,
} = {}) {
  const temp = mkdtempSync(join(tmpRoot, 'npm-admin-'));
  const npmrc = join(temp, 'npmrc');
  writeFileSync(npmrc, '', { mode: 0o600 });
  const controller = new AbortController();
  const stop = reason => { if (!controller.signal.aborted) controller.abort(new Error(reason)); };
  signal?.addEventListener('abort', () => stop(signal.reason?.message ?? String(signal.reason)), { once: true });
  const watch = setInterval(() => {
    const abort = readState(dir, FILES.abort);
    if (abort) stop(`浏览器侧中止：${abort.reason}`);
  }, watchMs);
  const userconfig = [...REGISTRY_FLAGS, `--userconfig=${npmrc}`];
  const marker = `coda-npm-auth-settled-${randomUUID()}`;
  const childEnv = { ...env, npm_config_userconfig: npmrc, npm_config_browser: 'false', CODA_NPM_AUTH_SETTLE_MARKER: marker };
  let seq = 0, phase = 'login', result, loggedIn = false;
  const onUrl = raw => {
    let url;
    try { url = validateNpmAuthUrl(raw); } catch (error) { return stop(`CLI 给出的授权链接不可信：${error.message}`); }
    if (!cliAuthId(url)) return stop('CLI 给出的授权链接里没有 /login/cli/<id> 或 /auth/cli/<id>');
    writeState(dir, FILES.auth, { seq: ++seq, url, phase: phase === 'login' ? 'login' : 'write' });
  };
  const settle = () => { if (seq) writeState(dir, FILES.settled, { seq, phase }); };
  const exec = (cmd, args, what, pty, onMarker) => runChild(cmd, args, what, { env: childEnv, signal: controller.signal, onUrl, marker: onMarker && marker, onMarker, killGrace, pty });
  try {
    await exec(npm, ['login', '--auth-type=web', '--browser=false', ...userconfig], 'npm login ', true);
    loggedIn = true;
    settle();
    phase = 'whoami';
    const user = (await exec(npm, ['whoami', ...userconfig], 'npm whoami ')).stdout.trim();
    if (!user) throw new Error('npm whoami 没有返回用户名');
    console.log(`已登录 npm：${user}`);
    phase = mode;
    // 一项一个 argv 元素：以 - 开头的废弃说明也不会被 parseArgs 当成选项。
    const args = mode === 'bootstrap' ? ['--bootstrap', `--package=${name}`]
      : ['--deprecate', `--package=${name}`, `--version=${version}`, `--message=${message}`];
    // bootstrap 占位与 trust list 各结束时结算已打开的授权，后续请求不再观测旧页面。
    await exec(publish[0], [...publish.slice(1), ...args], `publish-npm.mjs --${mode} `, true, settle);
    settle();
    result = { ok: true, exitCode: 0, error: null, phase };
  } catch (error) {
    result = { ok: false, exitCode: error.exitCode ?? null, error: error.message, phase };
  }
  // 结果一出就写 cli-done.json，浏览器分支不必等较慢的 logout；本步骤仍等清理完才结束，汇合也就等到清理之后，finish 据 cleanup.json 报告撤销结果。
  try {
    writeState(dir, FILES.done, result);
  } finally {
    clearInterval(watch);
    // npm login 写了 token 却没正常结束（如被中止）也算已登录；只按 loggedIn 注销，没有 token 时 npm logout 只会报 ENEEDAUTH。只匹配，不记录内容。
    if (!loggedIn) loggedIn = /^[^#\r\n]*:_authToken\s*=\s*\S/m.test(readFileSync(npmrc, 'utf8'));
    const cleanup = loggedIn
      ? { loggedIn, logoutAttempted: true, logoutOk: false, logoutError: null }
      : { loggedIn, logoutAttempted: false, logoutOk: true, logoutError: '' };
    try {
      if (cleanup.logoutAttempted) {
        await runChild(npm, ['logout', ...userconfig], 'npm logout ', { env: childEnv, signal: AbortSignal.timeout(30_000), killGrace });
        cleanup.logoutOk = true;
      }
    } catch (error) {
      cleanup.logoutError = oneLine(error.message);
      console.error(`npm logout 没有完成：${error.message}`);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    writeState(dir, FILES.cleanup, cleanup);
  }
  return result;
}

export function writeAbort(dir, reason) {
  writeState(dir, FILES.abort, { reason: oneLine(reason), at: new Date().toISOString() });
}

// 除打开外都带本次 CLI 授权的标识：焦点 Safari 窗口切到别的 npm 授权页时观测为 unknown、点击被拒。
export function safariBrowser(runner = createRunner()) {
  return {
    open: url => openAuthUrl(url, runner),
    observe: id => observeSafari(runner, id),
    press: (button, id) => pressWebButton(button, runner, id),
    continuePasskey: id => pressPasskeyContinue(runner, id),
    choosePasskey: id => pressPasskeyChoice(runner, id),
    pressHumanCheckbox: id => pressHumanCheckbox(runner, id),
  };
}

export const POLL_LIMITS = Object.freeze({
  interval: 1000, settle: 3000, grace: 10_000, actedGrace: 30_000, loginGrace: 15_000, total: 45 * 60_000, steps: 80, repeats: 3,
});

// 一次调用推进到流程要做的下一件事：done / verify_human / operate_desktop / need_credentials / fill_login / system_auth / abort。
// human-checkbox 不交出去：本次授权里自己点一次复选框，点完还在才改为 verify_human。
// 通行密钥先自动选择，操作失败后重新观测，仍在通行密钥面板才交给本人。
// need_credentials 另带 credentials：reuse 先试本会话已存的凭据，request 直接弹 secret-request。
// browser-state.json 记已打开的 seq 与其授权标识、本 seq 各动作的次数、是否已动手。只在已打开的 seq 还没被 auth-settled.json 标成完成时观测页面；
// 完成后旧页面停在哪里都不管，只等新链接或 cli-done。页面无法识别时每一轮仍先看 cli-done 与新链接；
// 持续无法识别超过宽限（动手前 grace，动手后授权页多半已跳到结果页，给 CLI 稍长的 actedGrace）就放弃。
// 提交登录后首次又见登录页起算 loginGrace：登录请求可能还在处理，宽限内继续等跳转，过了宽限才算登录被拒。
export async function pollStep({ dir, browser, now = Date.now, sleep = delay, limits = POLL_LIMITS }) {
  const state = readState(dir, FILES.state) ?? { startedAt: now(), steps: 0, seq: 0, credentials: false, acted: false, asks: {} };
  state.steps++;
  const save = () => writeState(dir, FILES.state, state);
  const reply = (action, reason = '') => { save(); return { action, reason }; };
  const abort = reason => { writeAbort(dir, reason); return reply('abort', reason); };
  const over = key => (state.asks[key] = (state.asks[key] ?? 0) + 1) > (key === 'login' ? 1 : limits.repeats);
  try {
    if (state.steps > 1) await sleep(limits.settle);
    let unknownSince = null, passkeyAttempt, keyFailure;
    for (;;) {
      if (readState(dir, FILES.done)) return reply('done', 'npm CLI 已结束');
      const limit = state.steps > limits.steps ? `轮询超过 ${limits.steps} 步`
        : now() - state.startedAt > limits.total ? `等待 npm 授权超过 ${Math.round(limits.total / 60_000)} 分钟` : null;
      const auth = readState(dir, FILES.auth);
      if (auth && auth.seq > state.seq) {
        if (limit) return abort(limit);
        await browser.open(auth.url);
        Object.assign(state, { seq: auth.seq, authId: cliAuthId(auth.url), acted: false, asks: {}, loginSince: null, checkboxMissed: false });
        save();
        unknownSince = null;
        passkeyAttempt = keyFailure = null;
        await sleep(limits.settle);
        continue;
      }
      if (state.seq && !(readState(dir, FILES.settled)?.seq >= state.seq)) {
        const page = await browser.observe(state.authId);
        // 观测要一点时间：其间 CLI 结束、这次授权完成或来了新链接，快照就过时了，不据它做任何决定。
        if (readState(dir, FILES.done)) return reply('done', 'npm CLI 已结束');
        if (readState(dir, FILES.auth)?.seq > state.seq || readState(dir, FILES.settled)?.seq >= state.seq) continue;
        const escalation = isEscalationSheet(page.snapshot, state.authId);
        const askDesktop = reason => {
          state.acted = true;
          return !escalation && over('operate_desktop') ? abort(`本人操作后仍停在通行密钥弹窗：${reason}`) : reply('operate_desktop', reason);
        };
        const stop = reason => escalation ? askDesktop(reason) : abort(reason);
        if (limit || keyFailure) return stop(limit || keyFailure);
        if (page.state !== 'unknown') unknownSince = null;
        switch (page.state) {
          case 'human-checkbox':
            // 每次授权只点一次：复选框还在就说明勾选不够，交给本人，不再点第二次。
            // 点下去之前复选框禁用或变成多个：没有点成，重新观测。仍是质询就交给本人，不中止授权。
            if (state.asks['human-checkbox'] || state.checkboxMissed) {
              return over('verify_human') ? abort(`人机验证后仍是 Cloudflare 质询：${page.reason}`) : reply('verify_human', page.reason);
            }
            if ((await browser.pressHumanCheckbox(state.authId))?.skipped) {
              state.checkboxMissed = true;
              save();
              await sleep(limits.settle);
              continue;
            }
            state.asks['human-checkbox'] = 1;
            state.acted = true;
            save();
            await sleep(limits.settle);
            continue;
          case 'cloudflare-turnstile':
            return over('verify_human') ? abort(`人机验证后仍是 Cloudflare 质询：${page.reason}`) : reply('verify_human', page.reason);
          case 'passkey-manual':
            return askDesktop(page.reason);
          case 'passkey-choice':
          case 'passkey-confirm':
            if (passkeyAttempt?.state === page.state) return askDesktop(passkeyAttempt.reason);
            if (over(page.state)) return askDesktop(`多次点击后仍停在 ${page.state}：${page.reason}`);
            try {
              if (page.state === 'passkey-choice') await browser.choosePasskey(state.authId);
              else await browser.continuePasskey(state.authId);
              state.acted = true;
              // AX 返回成功也要等下一次观测确认面板前进，原面板仍在就交给本人。
              if (escalation) passkeyAttempt = { state: page.state, reason: `操作后仍停在 ${page.state}` };
            } catch (error) {
              passkeyAttempt = { state: page.state, reason: error.message };
            }
            save();
            await sleep(limits.settle);
            continue;
          case 'npm-login': {
            if (state.asks.login) {
              state.loginSince ??= now();
              if (now() - state.loginSince < limits.loginGrace) break;
            }
            // 用复用的已存凭据提交后超过宽限仍在登录页：会话里存的凭据多半不对，弹一次 secret-request 覆盖它；要过新凭据还停在这里才放弃。
            const again = over('login');
            if (again && !(state.reusedSubmitted && !state.requestedFresh)) return abort('提交登录后又回到 npm 登录页，用户名或密码可能不对');
            state.acted = true;
            state.loginSince = null;
            if (again) return { ...reply('need_credentials', page.reason), credentials: 'request' };
            return state.credentials ? reply('fill_login', page.reason) : { ...reply('need_credentials', page.reason), credentials: 'reuse' };
          }
          case 'npm-security-key':
            if (over(page.state)) return abort(`多次点击后仍停在 ${page.state}：${page.reason}`);
            try {
              await browser.press('Use security key', state.authId);
            } catch (error) {
              // 点击与弹窗出现可能交错，重新观测后再决定是否中止。
              keyFailure = `Safari 点击出错：${error.message}`;
            }
            state.acted = true;
            save();
            await sleep(limits.settle);
            continue;
          case 'passkey-password-ready':
            if (over('system_auth')) return stop(`系统密码提交后仍停在 Passkey 密码框：${page.reason}`);
            state.acted = true;
            return { ...reply('system_auth', page.reason), auth_seq: state.seq, auth_id: state.authId };
          default: {
            if (escalation) return askDesktop(page.reason);
            unknownSince ??= now();
            const grace = state.acted ? limits.actedGrace : limits.grace;
            if (now() - unknownSince < grace) break;
            return abort(state.acted
              ? `授权动作后 ${Math.round(grace / 1000)} 秒内 CLI 既没有结束也没有给出新链接，Safari 页面无法识别：${page.reason}`
              : `Safari 页面无法识别：${page.reason}`);
          }
        }
      } else if (limit) return abort(limit);
      await sleep(limits.interval);
    }
  } catch (error) {
    return abort(`Safari 观测或点击出错：${error.message}`);
  }
}

// 系统密码桌面忙、等待之后重试代填前的只读核验：锁定 poll-step 给出 system_auth 时的 seq 与授权标识，只观测，不打开链接、不点击。
// 观测前后 CLI 状态都没变、且页面仍是这次授权的 Passkey 密码框才放行；CLI 已结束为 done；这次授权已完成或已有新链接，CLI 在正常推进，
// 为 continue（流程回到 poll-step）；其他一律 abort，由流程写 browser-abort.json。
export async function verifySystemAuth({ dir, browser, seq, authId }) {
  const moved = () => {
    if (readState(dir, FILES.done)) return { action: 'done', reason: 'npm CLI 已结束' };
    const auth = readState(dir, FILES.auth);
    if (auth?.seq > seq || readState(dir, FILES.settled)?.seq >= seq) return { action: 'continue', reason: `seq ${seq} 的授权已完成，CLI 仍在执行` };
    if (auth?.seq !== seq || cliAuthId(auth.url) !== authId) return { action: 'abort', reason: `当前授权已不是 seq ${seq}（${authId}）` };
    return null;
  };
  const before = moved();
  if (before) return before;
  let page;
  try { page = await browser.observe(authId); } catch (error) { return { action: 'abort', reason: `Safari 观测出错：${error.message}` }; }
  return moved() ?? (page.state === 'passkey-password-ready' ? { action: 'system_auth', reason: page.reason }
    : { action: 'abort', reason: `Safari 已不在这次授权的 Passkey 密码框（${page.state}）：${page.reason}` });
}

// CLI 已成功就以它为准：浏览器分支此后才写的 browser-abort.json 不改变结果；但临时会话的注销没有确认时不报成功。
export function finish(dir) {
  const abort = readState(dir, FILES.abort), done = readState(dir, FILES.done), cleanup = readState(dir, FILES.cleanup);
  if (done?.ok) {
    if (!cleanup || (cleanup.loggedIn && !cleanup.logoutOk))
      throw new Error(`npm ${done.phase} 写入已完成，但临时 npm 会话撤销未确认（请勿重复执行写操作，请前往 npmjs.com 撤销本次 CLI 会话）：`
        + `${cleanup ? cleanup.logoutError : 'run-cli 没有写出 cleanup.json'}`);
    return done;
  }
  if (abort) throw new Error(`浏览器侧中止：${abort.reason}`);
  if (!done) throw new Error('npm CLI 没有写出 cli-done.json');
  if (!done.ok) throw new Error(`npm 操作没有完成（${done.phase}）：${done.error}`);
  return done;
}

function gh(run, args, what) {
  const result = run('gh', args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${what}失败：${result.error?.message ?? result.stderr?.trim() ?? `退出码 ${result.status}`}`);
  return result.stdout ?? '';
}

const listRuns = run => JSON.parse(gh(run, ['run', 'list', '--repo', REPO, '--workflow', WORKFLOW, '--branch', 'main', '--limit', '20',
  '--json', 'databaseId,status,event,headSha'], '列出 publish.yml 运行'));

// 只复用 main 当前 HEAD 上未结束的 publish.yml 运行（旧提交上的运行可能还没有这个包），否则新触发一次；等它成功结束。
async function publishRun(run, sleep, limits) {
  const head = gh(run, ['api', `repos/${REPO}/commits/main`, '--jq', '.sha'], '读取 main 的 HEAD').trim();
  const runs = listRuns(run);
  let id = runs.find(({ status, headSha }) => status !== 'completed' && headSha === head)?.databaseId;
  if (id) console.log(`复用 main（${head}）上进行中的 publish.yml 运行 ${id}`);
  else {
    const seen = new Set(runs.map(({ databaseId }) => databaseId));
    // 新版 gh 会打印运行的地址；旧版只说已创建事件，再从列表里找新运行。
    id = Number(/\/actions\/runs\/(\d+)/.exec(gh(run, ['workflow', 'run', WORKFLOW, '--repo', REPO, '--ref', 'main'], '触发 publish.yml'))?.[1]) || undefined;
    for (let attempt = 0; !id && attempt < limits.dispatch; attempt++) {
      await sleep(5000);
      id = listRuns(run).find(({ databaseId, event }) => !seen.has(databaseId) && event === 'workflow_dispatch')?.databaseId;
    }
    if (!id) throw new Error('触发 publish.yml 后没有找到新的运行');
    console.log(`已触发 publish.yml 运行 ${id}`);
  }
  const watched = run('gh', ['run', 'watch', String(id), '--repo', REPO, '--exit-status'], { stdio: 'inherit' });
  if (watched.status !== 0) throw new Error(`publish.yml 运行 ${id} 没有成功`);
}

function notReady(data, version) {
  if (!data) return '版本还没有出现（404）';
  if (data.version !== version) return `registry 返回的版本是 ${data.version}`;
  if (!data.dist?.tarball || !data.dist?.shasum) return '缺少 dist.tarball 或 dist.shasum';
  if (!data.dist.attestations?.provenance || !data.dist.attestations.url) return '缺少 provenance 或 attestations 地址（dist.attestations）';
  return null;
}

const SLSA = 'https://slsa.dev/provenance/v1';
const WORKFLOW_PATH = `.github/workflows/${WORKFLOW}`;
const MAIN_REF = 'refs/heads/main';

// 读 registry 上的 attestation bundle：带签名的 SLSA provenance 声明（DSSE 信封里的 in-toto Statement）须以实际下载的 tarball 的 SHA-512
// 指向本包本版本，且由本仓的 publish.yml 构建。这里不做 Sigstore 证书链的密码学校验。
async function checkProvenance({ name, version, url, bytes }, fetch) {
  if (!url.startsWith(`${REGISTRY}/`)) throw new Error(`dist.attestations.url 不在 ${REGISTRY}：${url}`);
  const response = await fetch(url);
  if (response.status !== 200) throw new Error(`读取 ${url} 失败：${response.status}`);
  const entry = (await response.json())?.attestations?.find?.(attestation => attestation?.predicateType === SLSA);
  if (!entry) throw new Error(`${name}@${version} 的 attestations 里没有 SLSA provenance`);
  const envelope = entry.bundle?.dsseEnvelope;
  if (!Array.isArray(envelope?.signatures) || !envelope.signatures.some(signature => signature?.sig))
    throw new Error(`${name}@${version} 的 SLSA provenance 没有签名（dsseEnvelope.signatures 为空）`);
  let statement;
  try { statement = JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8')); }
  catch { throw new Error(`${name}@${version} 的 SLSA provenance 载荷不是 in-toto Statement JSON`); }
  if (statement?.predicateType !== SLSA) throw new Error(`provenance 声明的 predicateType 是 ${statement?.predicateType}，预期 ${SLSA}`);
  const purl = `pkg:npm/${name.replace('@', '%40')}@${version}`;
  const subject = Array.isArray(statement.subject) ? statement.subject.find(item => item?.name === purl) : undefined;
  if (!subject) throw new Error(`provenance 的 subject 里没有 ${purl}`);
  const sha512 = createHash('sha512').update(bytes).digest('hex');
  if (subject.digest?.sha512 !== sha512) throw new Error(`provenance 记的 SHA-512 ${subject.digest?.sha512} 与下载的 tarball ${sha512} 不符`);
  const workflow = statement.predicate?.buildDefinition?.externalParameters?.workflow;
  if (workflow?.repository !== `https://github.com/${REPO}` || workflow?.path !== WORKFLOW_PATH || workflow?.ref !== MAIN_REF)
    throw new Error(`provenance 的构建工作流是 ${workflow?.repository} 的 ${workflow?.path}，预期 https://github.com/${REPO} 的 ${WORKFLOW_PATH}；ref 是 ${workflow?.ref}，预期 ${MAIN_REF}`);
}

// npm 的 os / cpu 规则：列表为空不限；`!` 开头的是排除项；有正向项时当前值必须在其中。
const allows = (list, value) => {
  const denied = list?.filter(item => item.startsWith('!')).map(item => item.slice(1)) ?? [], allowed = list?.filter(item => !item.startsWith('!')) ?? [];
  return !denied.includes(value) && (!allowed.length || allowed.includes(value));
};
export const installable = ({ os, cpu }, platform = process.platform, arch = process.arch) => allows(os, platform) && allows(cpu, arch);

function npmInstall(name, version) {
  const dir = mkdtempSync(join(tmpdir(), 'npm-admin-install-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{"private":true}\n');
    const result = spawnSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', ...REGISTRY_FLAGS, `${name}@${version}`], { cwd: dir, stdio: 'inherit' });
    if (result.status !== 0) throw new Error(`npm install ${name}@${version} 失败：${result.error?.message ?? `退出码 ${result.status}`}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// 本机装不了的平台包（os / cpu 不符）不 npm install：只让 npm 再读一遍 registry 上的完整性摘要与 os / cpu，须与已核对的版本文档一致。
function npmView(name, version, data, run) {
  const result = run('npm', ['view', `${name}@${version}`, 'dist.integrity', 'os', 'cpu', '--json', ...REGISTRY_FLAGS], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`npm view ${name}@${version} 失败：${result.error?.message ?? (result.stderr?.trim() || `退出码 ${result.status}`)}`);
  const seen = JSON.parse(result.stdout);
  if (seen['dist.integrity'] !== data.dist.integrity || JSON.stringify(seen.os) !== JSON.stringify(data.os) || JSON.stringify(seen.cpu) !== JSON.stringify(data.cpu))
    throw new Error(`npm view ${name}@${version} 与 registry 版本文档不一致：${result.stdout.trim()}`);
}

export const VERIFY_LIMITS = Object.freeze({ interval: 15_000, total: 20 * 60_000, dispatch: 12 });

// 首发之后：目标版本没上线就经 publish.yml 发布，再等 registry 给出 tarball、shasum 与 provenance，下载核对 SHA-1、
// 核对 provenance 声明（SHA-512、本仓 main 上的 publish.yml）并试装。
export async function verifyBootstrap({ name, version }, {
  fetch = globalThis.fetch, run = spawnSync, sleep = delay, now = Date.now, install = npmInstall, limits = VERIFY_LIMITS,
} = {}) {
  if (notReady(await versionDoc(name, version, fetch), version)) await publishRun(run, sleep, limits);
  const deadline = now() + limits.total;
  let data;
  for (;;) {
    let problem;
    try { data = await versionDoc(name, version, fetch); problem = notReady(data, version); }
    catch (error) { problem = error.message; }
    if (!problem) break;
    if (now() >= deadline) throw new Error(`${name}@${version} 没有在 npm 上就绪：${problem}`);
    console.log(`等待 ${name}@${version}：${problem}`);
    await sleep(limits.interval);
  }
  const { tarball, shasum } = data.dist;
  if (!tarball.startsWith(`${REGISTRY}/`)) throw new Error(`dist.tarball 不在 ${REGISTRY}：${tarball}`);
  const response = await fetch(tarball);
  if (response.status !== 200) throw new Error(`下载 ${tarball} 失败：${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha1').update(bytes).digest('hex');
  if (actual !== shasum) throw new Error(`${name}@${version} 的 tarball SHA-1 ${actual} 与 dist.shasum ${shasum} 不符`);
  await checkProvenance({ name, version, url: data.dist.attestations.url, bytes }, fetch);
  const local = installable(data);
  if (local) await install(name, version);
  else npmView(name, version, data, run);
  console.log(`${name}@${version} 已上线：SHA-1 ${shasum} 一致，provenance 指向本仓 ${WORKFLOW_PATH} 构建的同一 tarball，${local ? '可以安装' : `本机（${process.platform}-${process.arch}）装不了，改核对 npm view 的完整性摘要与 os / cpu 一致`}`);
}

function summary(env, text) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
  console.log(text);
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [command, ...rest] = argv;
  const input = { mode: env.MODE, name: env.PACKAGE ?? '', version: env.VERSION ?? '', message: env.MESSAGE ?? '', defer: env.DEFER ?? '' };
  const dir = () => stateDir(env.CODA_ARTIFACTS);
  if (command === 'verify-system-auth') {
    const { values } = parseArgs({ args: rest, options: { seq: { type: 'string' }, 'auth-id': { type: 'string' } } });
    const result = await verifySystemAuth({ dir: dir(), browser: safariBrowser(), seq: Number(values.seq), authId: values['auth-id'] });
    writeOutputs(result, env.GITHUB_OUTPUT);
    return console.log(`${result.action}：${result.reason}`);
  }
  switch (rest.length ? '' : command) {
    case 'preflight': {
      rmSync(dir(), { recursive: true, force: true });
      const result = await preflight(input);
      writeOutputs(result, env.GITHUB_OUTPUT);
      return summary(env, input.mode === 'verify' ? `${input.name}@${result.version}：npm 上现为 ${result.registry}，不登录 npm，只核验（没上线就经 publish.yml 发布）`
        : result.needs_write ? `${input.name}@${result.version}：npm 上现为 ${result.registry}，需要登录 npm 执行 ${input.mode}`
        : `${input.name}@${result.version} 已带同样的废弃说明，无需写入`);
    }
    case 'unpack-secrets':
      rememberHandles(dir(), unpackSecretHandles(env.SECRETS ?? ''), 'requested');
      return console.log('已取得 npm 用户名与密码的 memory: 句柄');
    case 'reuse-secrets':
      rememberHandles(dir(), SAVED_HANDLES, 'reused', 'password');
      return console.log('本会话已存的 npm 凭据仍可用，复用其 memory: 句柄');
    case 'load-secrets': {
      const handles = loadHandles(dir());
      writeOutputs(handles, env.GITHUB_OUTPUT);
      return console.log(`代填用${handles.source === 'reused' ? '复用' : '刚收到'}的 npm 凭据句柄，先填${handles.next === 'password' ? '密码' : '用户名'}`);
    }
    case 'run-cli': {
      const controller = new AbortController();
      for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => controller.abort(new Error(`收到 ${sig}，已停止`)));
      const result = await runCli(input, { dir: dir(), env, signal: controller.signal });
      if (!result.ok) throw new Error(result.error);
      return;
    }
    case 'poll-step': {
      const result = await pollStep({ dir: dir(), browser: safariBrowser() });
      writeOutputs({ auth_seq: '', auth_id: '', credentials: '', ...result }, env.GITHUB_OUTPUT);
      return console.log(`${result.action}${result.reason ? `：${result.reason}` : ''}`);
    }
    case 'post-web-login':
      await submitLogin(dir(), safariBrowser());
      return console.log('已点击 Sign In');
    case 'abort-browser':
      writeAbort(dir(), env.REASON || '浏览器侧放弃');
      return console.log(`已通知 npm CLI 停止：${env.REASON}`);
    case 'finish': {
      const done = finish(dir());
      return summary(env, `npm ${done.phase} 已完成：${input.name}${input.mode === 'deprecate' ? `@${input.version}` : ''}`);
    }
    case 'verify-bootstrap':
      await verifyBootstrap({ name: input.name, version: input.version });
      return summary(env, `${input.name}@${input.version} 已由 publish.yml 发布并核验`);
    default:
      throw new Error('用法：npm-admin.mjs preflight | unpack-secrets | reuse-secrets | load-secrets | run-cli | poll-step | verify-system-auth --seq=<n> --auth-id=<id> | post-web-login | abort-browser | finish | verify-bootstrap');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
