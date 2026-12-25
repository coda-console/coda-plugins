// `feishu-cli` on a session's PATH (`contributes.commands`): the native feishu-cli (lib/install.mjs), run with a HOME of its own
// holding only an empty `.feishu-cli/config.yaml` (which it reads rather than any in the caller's directory) in a directory made
// for the one run under TMPDIR, so that nothing is written to the plugin's state, and none of the caller's Feishu credentials, given those of a lease of the Coda-hosted account this directory routes to
// (`CODA_FEISHU_ACCOUNT`, an alias or a record address, else `feishu.account` as Coda resolved it for the directory, an environment above it or the machine; resolved to none,
// the only one of the space: lib/remote.mjs), asked of this machine's plugin module over its socket (lib/ipc.mjs). It runs as the account's default identity, its
// signed-in user or its app (the bot), unless the command's own `--as` or else `CODA_FEISHU_IDENTITY` says which. As the bot it is
// given no user's token, as the native CLI acts for the user of any it is given; and as commands with an `--as` have defaults of
// their own (some the bot whatever token they are given, some the user), one is told by it the identity chosen for the command or
// that the account runs as its bot, and a command that can only be the other is refused. An account that runs as its user by
// default leaves the commands their own defaults, as the native CLI has them. What would
// keep, change or show credentials (logging in, profiles, its config, which `config get` would show the injected ones of,
// updating itself, flags naming other credentials) is refused; `auth status` says what Coda routes to; what surely runs nothing
// of an account (help, versions, skills, schemas, completions) runs with no lease. The caller's directory, standard streams and
// exit (a signal too) are passed through. Nothing here prints a token or a secret.
import { spawn } from 'node:child_process';
import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { binaryPath } from './install.mjs';
import { ipcRequest } from './ipc.mjs';
import { parseNative } from './native-command.mjs';

// The flags that take a value: feishu-cli's global ones, and the output format many of its commands take.
const VALUED = new Set(['-o', '--output', '--format', '--error-format', '--as', '--config', '--profile', '--bot-app-id', '--bot-app-secret', '--user-access-token']);
const CREDENTIAL_FLAGS = ['--profile', '--config', '--user-access-token', '--bot-app-id', '--bot-app-secret'];
const HELP_FLAGS = ['-h', '--help', '-v', '--version'], HELP = ['-h', '--help'];
// The flags known to take no value, after which a help flag is one.
const SWITCHES = new Set(['--debug', '--json', ...HELP]);
const LOCAL = new Set(['help', 'version', 'skills', 'schema', 'completion']);
const CREDENTIAL_ENV = ['FEISHU_PROFILE', 'FEISHU_CONFIG', 'FEISHU_USER_ACCESS_TOKEN', 'FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'FEISHU_BASE_URL'];
const MANAGED = '飞书账号由 Coda 托管';
const IDENTITY_NAMES = { user: '用户', bot: '机器人（应用身份）' };
// What the native CLI takes for `--as bot` too.
const AS_BOT = ['bot', 'tenant', 'app'];
const SETTINGS = '在飞书插件设置的「飞书账号」里添加，在「默认账号」（feishu.account，可按目录或环境覆盖）里点选';

// The words of a command line and its flags (`--name=value`, `--name value` for those that take one, `-ovalue`).
export function parseArgs(argv) {
  const words = [], flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { words.push(...argv.slice(i + 1)); break; }
    if (!arg.startsWith('-') || arg === '-') { words.push(arg); continue; }
    const at = arg.indexOf('=');
    if (at > 0) { flags.set(arg.slice(0, at), arg.slice(at + 1)); continue; }
    if (/^-o./.test(arg)) { flags.set('-o', arg.slice(2)); continue; }
    flags.set(arg, VALUED.has(arg) && i + 1 < argv.length ? argv[++i] : true);
  }
  return { words, flags };
}

// Whether a command line surely runs nothing of an account: none, a first word that is a local command, or help asked for and
// not taken back: a help or version flag (`--help`, `--help=true`) before any word, or a help flag after one that no option
// before it can take as its value, with no `--help=false` (`-h=false`) after it. Nothing after `--` counts.
function isLocal(argv) {
  let first, help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;
    if (!arg.startsWith('-') || arg === '-') {
      if (first === undefined) { first = arg; if (LOCAL.has(arg)) return true; }
      continue;
    }
    const at = arg.indexOf('='), name = at > 0 ? arg.slice(0, at) : arg, value = at > 0 ? arg.slice(at + 1) : 'true';
    if (first === undefined) {
      if (HELP_FLAGS.includes(name) && (value === 'true' || value === 'false')) help = value === 'true';
      else if (VALUED.has(arg)) i++;
      continue;
    }
    if (!HELP.includes(name)) continue;
    const before = argv[i - 1];
    if (value === 'false') help = false;
    else if (value === 'true' && (!before.startsWith('-') || before.includes('=') || /^-o./.test(before) || SWITCHES.has(before))) help = true;
  }
  return first === undefined || help;
}

const blocked = message => ({ kind: 'blocked', message });
// What a command line is: `blocked` (with why), `status` (with whether JSON is asked for), `local` (no lease) or `lease`. A command
// that keeps or shows credentials is refused whether these words or the native CLI's own reading of the line name it.
export function classify(argv) {
  const { words, flags } = parseArgs(argv), said = classifyWords(argv, words, flags);
  return said.kind === 'blocked' ? said : classifyWords(argv, parseNative(argv).path.split(' '), flags);
}
function classifyWords(argv, [first, second], flags) {
  const credential = CREDENTIAL_FLAGS.find(name => flags.has(name));
  if (credential) return blocked(`不能用 ${credential} 指定别的凭据：${MANAGED}，${SETTINGS}`);
  if (first === 'auth' && second === 'status')
    return { kind: 'status', json: flags.get('-o') === 'json' || flags.get('--output') === 'json' || flags.has('--json') };
  if (first === 'auth' && ['login', 'refresh', 'logout'].includes(second))
    return blocked(`feishu-cli auth ${second} 不可用：${MANAGED}，登录、续期与退出请到托管机 Coda「资源」页的飞书账号操作`);
  if (first === 'auth' && second === 'token') return blocked(`feishu-cli auth token 不可用：${MANAGED}，令牌只注入给 feishu-cli 自己，不导出`);
  if (first === 'profile') return blocked(`feishu-cli profile 不可用：${MANAGED}，${SETTINGS}`);
  if (first === 'config')
    return blocked('feishu-cli config 不可用：应用凭据由 Coda 托管，当前用的账号用 feishu-cli auth status 查看，修改请到 Coda 飞书插件设置的「飞书账号」');
  if (first === 'update') return blocked('feishu-cli update 不可用：它由 Coda 飞书插件按固定版本安装，更新飞书插件即可');
  if (isLocal(argv)) return { kind: 'local' };
  return { kind: 'lease' };
}

// The account this directory routes to: `CODA_FEISHU_ACCOUNT`, else `feishu.account` of the settings Coda resolved for the
// directory (`CODA_PLUGIN_SETTINGS`, a JSON object), '' when they name none (the module then takes the only one of the space,
// never its machine's default); undefined when Coda gave no such settings.
export function resolveAccount(env = process.env) {
  const named = env.CODA_FEISHU_ACCOUNT?.trim();
  if (named) return named;
  let settings;
  try { settings = JSON.parse(env.CODA_PLUGIN_SETTINGS); } catch { return undefined; }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return undefined;
  const value = settings['feishu.account'];
  return typeof value === 'string' ? value.trim() : '';
}

// Whom the command (lib/native-command.mjs) runs as: `user` or `bot` as its own `--as` says, else as `CODA_FEISHU_IDENTITY` does;
// undefined, the account's default, when neither does (`--as auto` is that too: the native CLI takes the user whose token it is
// given, else the bot). A `CODA_FEISHU_IDENTITY` that is neither is an error.
export function resolveIdentity(native, env = process.env) {
  const as = native.as?.trim().toLowerCase();
  if (as === 'user') return 'user';
  if (AS_BOT.includes(as)) return 'bot';
  const named = env.CODA_FEISHU_IDENTITY?.trim();
  if (!named) return undefined;
  if (named !== 'user' && named !== 'bot') throw new Error(`CODA_FEISHU_IDENTITY 只能写 user（用户）或 bot（机器人），现在是「${named}」`);
  return named;
}

// Why the command cannot run as `identity`, null when it can.
function identityProblem({ path, command: { only } }, identity) {
  if (!only || !identity || only === identity) return null;
  return only === 'user' ? `${path} 只能用用户身份，现在选的是机器人身份：命令前加 CODA_FEISHU_IDENTITY=user（账号要有用户登录）`
    : `${path} 只能用机器人身份，现在选的是用户身份：命令前改成 CODA_FEISHU_IDENTITY=bot`;
}
// The command line with `identity` told by the command's `--as`, when it has one and the line does not say it itself.
const withIdentity = (argv, { after, command, as }, identity) =>
  command.as && as === undefined && identity ? [...argv.slice(0, after), `--as=${identity}`, ...argv.slice(after)] : argv;

// The native CLI's environment: a HOME (0700) with only an empty `.feishu-cli/config.yaml` (0600) and a config directory of its
// own (0700), both in `root`, none of the caller's Feishu credentials, and the lease's, if any: with no user's token for a bot's.
export function isolatedEnv(env, root, lease = null) {
  const home = join(root, 'home'), cache = join(root, 'cache'), config = join(home, '.feishu-cli', 'config.yaml');
  // The modes are set after making, as the umask only narrows what `mkdir` and `writeFile` are given.
  for (const dir of [root, home, join(home, '.feishu-cli'), cache]) { if (dir !== root) mkdirSync(dir, { mode: 0o700 }); chmodSync(dir, 0o700); }
  writeFileSync(config, '', { mode: 0o600 });
  chmodSync(config, 0o600);
  const out = { ...env, HOME: home, FEISHU_CLI_CONFIG_DIR: cache };
  for (const name of CREDENTIAL_ENV) delete out[name];
  if (lease) Object.assign(out, { FEISHU_APP_ID: lease.appId, FEISHU_APP_SECRET: lease.appSecret, FEISHU_BASE_URL: lease.baseUrl },
    lease.identity === 'bot' ? {} : { FEISHU_USER_ACCESS_TOKEN: lease.accessToken });
  return out;
}

const time = ms => new Date(ms).toLocaleString('zh-CN', { hour12: false });
const SITES = { 'https://open.feishu.cn': '飞书', 'https://open.larksuite.com': 'Lark' };
export function describeStatus(status) {
  const bot = status.identity === 'bot';
  const lines = [`飞书账号：${status.account}`, `托管机：${status.host}${status.local ? '（本机）' : ''}`,
    ...(status.identity ? [`身份：${IDENTITY_NAMES[status.identity]}`] : []),
    ...(bot ? [] : [`登录用户：${status.userName || '（未知）'}`]), `站点：${SITES[status.site] ?? status.site}`];
  if (bot && status.online) lines.push(`文档所有者邮箱：${status.ownerEmail || '（未填写）'}`);
  lines.push(status.online ? `状态：可用${bot ? '' : `，访问令牌到 ${time(status.expiresAt)}`}` : `状态：不可用（${status.error?.message ?? '未知原因'}）`);
  return `${lines.join('\n')}\n`;
}

// Runs a whole command line: `{ code, signal }` of how it ended. `request`, `stdout`, `stderr` can be given (for the tests).
export async function run(argv, { env = process.env, request = ipcRequest, stdout = process.stdout, stderr = process.stderr } = {}) {
  const fail = message => { stderr.write(`feishu-cli：${message}\n`); return { code: 1, signal: null }; };
  const stateDir = env.CODA_PLUGIN_STATE;
  if (!stateDir) return fail('没有 CODA_PLUGIN_STATE：要在 Coda 的会话里运行');
  const verdict = classify(argv);
  if (verdict.kind === 'blocked') return fail(verdict.message);
  const native = parseNative(argv);
  let identity;
  if (verdict.kind !== 'local') try { identity = resolveIdentity(native, env); } catch (error) { return fail(error.message); }
  let problem = verdict.kind === 'lease' && identityProblem(native, identity);
  if (problem) return fail(problem);
  const account = resolveAccount(env);
  const ask = op => request(stateDir, { op, ...(account === undefined ? {} : { account }), ...(identity === undefined ? {} : { identity }) });
  if (verdict.kind === 'status') {
    let status;
    try { status = await ask('status'); } catch (error) { return fail(error.message); }
    stdout.write(verdict.json ? `${JSON.stringify(status, null, 2)}\n` : describeStatus(status));
    return { code: status.online ? 0 : 1, signal: null };
  }
  const binary = binaryPath(stateDir);
  try { accessSync(binary, constants.X_OK); } catch { return fail('本机还没装好原生 feishu-cli：请在 Coda 插件页为飞书插件重新运行准备环境，或重新安装插件'); }
  let lease = null;
  if (verdict.kind === 'lease') try { lease = await ask('lease'); } catch (error) { return fail(error.message); }
  // Asked for the bot, no user's token is passed on, whatever answered.
  if (identity === 'bot') lease = { ...lease, identity };
  if (lease?.identity === 'bot') identity = 'bot';
  problem = lease && identityProblem(native, identity);
  if (problem) return fail(problem);
  let root;
  try {
    root = mkdtempSync(join(env.TMPDIR?.trim() || tmpdir(), 'feishu-cli-'));
    return await runNative(binary, lease ? withIdentity(argv, native, identity) : argv, isolatedEnv(env, root, lease));
  } catch (error) { return fail(`没法为本次运行建临时目录：${error.message}`); } finally {
    // What cannot be removed (a read-only directory the native CLI left) stays in TMPDIR, and does not change how the run ended.
    if (root) try { rmSync(root, { recursive: true, force: true }); } catch {}
  }
}

// The native CLI in the caller's directory with its standard streams; the signals this process is sent are passed on.
async function runNative(binary, argv, env) {
  const child = spawn(binary, argv, { stdio: 'inherit', env });
  const forward = signal => child.kill(signal), signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, forward);
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
  } catch (error) {
    process.stderr.write(`feishu-cli：起不了原生 feishu-cli：${error.message}\n`);
    return { code: 1, signal: null };
  } finally { for (const signal of signals) process.off(signal, forward); }
}
