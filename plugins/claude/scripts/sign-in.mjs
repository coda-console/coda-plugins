#!/usr/bin/env node
// The「Claude」resource type's sign-in (the `sign-in` operation of `coda/resource@1`), by the CLI that comes with the plugin's own
// Claude SDK (the one its sessions run), never another on the PATH. Its input's `method` is the way chosen: `account` (the one
// taken when none is), `claude auth login --claudeai`, whose credentials the CLI keeps and renews; or `long-lived`, `claude
// setup-token`, whose token of a year is kept in the plugin's state (agent/auth.mjs). Either way it reports the authorization
// link the CLI prints (`coda progress`) and asks for the code the page gave (`coda ask`), once. Only the official
// link is passed on, and only a whole code is handed to the CLI, bound to the link where the link says its state (since CLI
// 2.1.354 it is opaque, and the CLI alone can tell); the CLI does the exchange. What the
// CLI says once it has the code is not passed on: it may carry the code, or the token.
import { execFile, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { authOverrides, dropToken, storeToken } from '../agent/auth.mjs';

// Resolved beside the SDK, as its query() resolves it.
export function claudeBinary() {
  const sdk = createRequire(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'));
  const platform = process.platform, arch = process.arch;
  const musl = platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime;
  for (const suffix of platform === 'linux' ? (musl ? ['-musl', ''] : ['', '-musl']) : ['']) {
    try { return sdk.resolve(`@anthropic-ai/claude-agent-sdk-${platform}-${arch}${suffix}/claude${platform === 'win32' ? '.exe' : ''}`); }
    catch {}
  }
  return null;
}
// The official authorization link among whole lines of what the CLI printed, terminal hyperlinks included: one opaque string
// after the「?」(CLI 2.1.354), or the OAuth parameters spelled out (before it).
export function authorization(output) {
  const lines = stripVTControlCharacters(output.slice(0, output.lastIndexOf('\n') + 1));
  for (const match of lines.matchAll(/https:\/\/[^\s]+/g)) {
    try {
      const url = new URL(match[0]);
      if (((url.origin === 'https://claude.ai' && url.pathname === '/oauth/authorize') ||
           (url.origin === 'https://claude.com' && url.pathname === '/cai/oauth/authorize')) &&
          (/^\?[A-Za-z0-9_-]{32,}$/.test(url.search) ||
           (url.searchParams.get('state') && url.searchParams.get('code_challenge') && url.searchParams.get('response_type') === 'code'))) return url;
    } catch {}
  }
  return null;
}
// The code the page gives is `<code>#<state>`. One without both halves is not whole: the CLI would say so and go on waiting.
export const whole = code => /^[!-"$-~]+#[!-"$-~]+$/.test(code);
// One for another login is not handed over, where the link says its state.
export const bound = (code, url) => whole(code) && [null, code.split('#')[1]].includes(url.searchParams.get('state'));

// Coda's own command: what it prints, or why it failed (its last line).
const coda = (...args) => new Promise((done, fail) => execFile('coda', args, (error, stdout, stderr) =>
  error ? fail(new Error(stderr.trim().split('\n').at(-1) || error.message)) : done(stdout)));
// The CLI's prompt for the code is no reason: it ends without a newline, and what is said next goes on in its line.
const PROMPT = /Paste code here if prompted\s*>?/g;
const lastLine = text => stripVTControlCharacters(text).replace(PROMPT, '').split('\n').map(line => line.trim()).filter(Boolean).at(-1);

// The token `claude setup-token` shows, among all it drew: the longest that has its line to itself up to the end of it. One cut short,
// by the CLI ending in the middle of it or by a line it went over, is none.
export function setupToken(output) {
  const found = stripVTControlCharacters(output).match(/sk-ant-oat01-[A-Za-z0-9_-]{80,}(?=[ \r]*\n)/g) ?? [];
  return found.reduce((longest, token) => token.length > longest.length ? token : longest, '') || null;
}

const INCOMPLETE = '授权码不完整：要贴网页给出的完整授权码，包括中间的「#」，请重新登录。';
const UNFINISHED = 'Claude 登录没有完成，请重新登录。';

// Each way's CLI as `{ child, write(code), stop() }`: its output is the child's.
function accountLogin(binary, env) {
  const child = spawn(binary, ['auth', 'login', '--claudeai'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  return { child, write: code => child.stdin.write(`${code}\n`), stop: () => child.kill() };
}
// `claude setup-token` draws on a terminal and reads its keys: script(1) gives it one, of lines too wide for the link or the token to
// go over, and keeps no copy. Its input has to be a pipe, which Node's own are not (macOS's script refuses a socket): `cat` makes it.
// The terminal is a session of its own, so the CLI is ended by its PID, said first. `cat` ends with its input, once the terminal has.
// Said after whatever the CLI left on its line, it is no part of a token begun there.
const ENDED = '#coda-terminal-ended';
function longLivedLogin(binary, env) {
  const inner = 'stty cols 1000 rows 50; echo "coda-pid:$$"; exec "$CODA_CLAUDE_BINARY" setup-token';
  const terminal = process.platform === 'darwin' ? 'script -q /dev/null /bin/sh -c "$CODA_CLAUDE_TERMINAL"' : 'script -qfec "$CODA_CLAUDE_TERMINAL" /dev/null';
  const child = spawn('/bin/sh', ['-c', `cat | { ${terminal}; echo '${ENDED}'; }`], { stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...env, TERM: 'xterm-256color', CODA_CLAUDE_BINARY: binary, CODA_CLAUDE_TERMINAL: inner } });
  let output = '', pid = null;
  child.stdout.on('data', chunk => {
    output = (output + chunk).slice(-4000);
    pid ??= Number(/coda-pid:(\d+)\r?\n/.exec(output)?.[1]) || null;
    if (output.includes(ENDED)) child.stdin.end();
  });
  // The Enter apart from the code: together they are one paste, the Enter a part of it.
  return { child, write(code) { child.stdin.write(code); setTimeout(() => child.stdin.write('\r'), 200); },
    stop() { if (pid) try { process.kill(pid); } catch {} child.stdin.end(); child.kill(); } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const quit = message => { console.error(message); process.exit(1); };
  const { method = 'account' } = JSON.parse(await text(process.stdin) || '{}');
  if (!['account', 'long-lived'].includes(method)) quit(`不认识的登录方式：${method}`);
  const longLived = method === 'long-lived';
  const binary = claudeBinary();
  if (!binary) quit('找不到 Claude SDK 自带的 CLI');
  const env = { ...process.env, BROWSER: '/usr/bin/true', NO_COLOR: '1' };
  // auth login otherwise silently imports this token instead of opening a fresh browser login; setup-token minds any login set here.
  for (const name of longLived ? authOverrides : ['CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_OAUTH_SCOPES']) delete env[name];
  const { child, write, stop } = (longLived ? longLivedLogin : accountLogin)(binary, env);
  child.stdin.on('error', () => {});
  let output = '', answered = '', url = null, reporting = Promise.resolve(), exited = false, submitted = false, failed = null;
  // The first reason stays: what the CLI says when it is ended for it is not the reason.
  const fail = message => { failed ??= message; stop(); };
  // What a terminal is drawn with is no reason to read; that there is none to give is.
  const said = () => (!longLived ? lastLine(output) : /\bscript: .*not found/.test(output) ? '这台机器没有 script 命令（util-linux），做不了长期登录，请改用「用户登录」。' : null) || UNFINISHED;
  // Without a link in 20 seconds, the login is over: the CLI gave one unknown here, or what it said last is the reason.
  const silent = setTimeout(() => fail(/oauth\/authorize|Paste code here/.test(output)
    ? '没有认出 Claude 给出的登录链接，请把 Claude 插件更新到最新版再登录。' : said()), 20_000);
  let exchanging, settling;
  // What the CLI says is kept until the code is given to it: after that it may carry the code.
  const heard = chunk => {
    if (submitted) {
      // Known by what it says, in words of our own; a terminal's lines come without their spaces. Not whole to the CLI, or refused by
      // setup-token, it would wait for more.
      answered = (answered + chunk).slice(-64_000);
      const told = stripVTControlCharacters(answered).replace(/\s+/g, '');
      if (/looklikethefullcode/i.test(told)) fail(INCOMPLETE);
      else if (/codewasn.taccepted/i.test(told)) fail('授权码没有通过：可能不完整、已过期、已用过，或来自另一次登录，请重新登录。');
      else if (longLived && /OAutherror/i.test(told)) fail(UNFINISHED);
      // The token shown, it has nothing more to do: it ends, or is ended, once it has drawn it whole.
      else if (longLived && setupToken(answered)) { clearTimeout(settling); settling = setTimeout(stop, 2000); }
      return;
    }
    output += chunk;
    if (url) return;
    url = authorization(output);
    if (!url) return;
    clearTimeout(silent);
    reporting = coda('progress', JSON.stringify({ url: url.href })).catch(error => fail(error.message));
    reporting.then(async () => {
      // A CLI that has ended is not asked for a code: its last line is the reason.
      if (failed || exited) return;
      const code = JSON.parse(await coda('ask', JSON.stringify({ input: 'authorizationCode' }))).code.trim();
      if (!whole(code)) return fail(INCOMPLETE);
      if (!bound(code, url)) return fail('授权码不对：要贴这次登录的网页给出的完整授权码，请重新登录。');
      submitted = true;
      exchanging = setTimeout(() => fail('Claude 一直没有确认授权码，请重新登录。'), 60_000);
      write(code);
    }).catch(error => fail(error.message));
  };
  child.stdout.setEncoding('utf8').on('data', heard); child.stderr.setEncoding('utf8').on('data', heard);
  child.on('error', () => { failed ??= 'Claude CLI 没能启动'; });
  child.on('exit', () => { exited = true; });
  // Coda ends the whole group; one ended alone takes its CLI along.
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { stop(); process.exit(1); });
  child.on('close', async code => {
    for (const timer of [silent, exchanging, settling]) clearTimeout(timer);
    await reporting;
    // The last login is the one used (agent/auth.mjs): the account's takes the place of a stored token.
    const token = longLived ? setupToken(answered) : null;
    if (!failed && (longLived ? token : code === 0)) {
      try { await (longLived ? storeToken(token) : dropToken()); } catch { quit('登录成功，但没能保存到这台机器上，请检查磁盘后重新登录。'); }
      console.log('{}'); process.exit(0);
    }
    quit(failed ?? (submitted ? UNFINISHED : said()));
  });
}
