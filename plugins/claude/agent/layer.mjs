// Claude Code in Nocturne (lend@1 `transparent-stdio`, README「Nocturne 出借」): only the CLI the SDK starts runs in the guest, one
// `nocturne-lend run` per query. The SDK, the ACP adapter, the login source and the model catalog stay on the lender.
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createReadStream, readFileSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { PassThrough } from 'node:stream';
import { claudeBinary } from '../scripts/sign-in.mjs';
import { authOverrides, chosenLogin } from './auth.mjs';
import { keychainService, lendAuth } from './lend-auth.mjs';
import { compatibility, matches, nocturne, reasons, selectLayer, runLend } from './lend.mjs';
import { lendCommand, linuxNative } from './linux.mjs';

export const GUEST_HOME = '/workspace/view/home';
const REQUIRES = ['workspace', 'transparent-stdio'];
const WITH_LOGIN = [...REQUIRES, 'credentials', 'credential-writeback'];
// `startup-files` marks the first runners (2.7.0) that run as this plugin's user, whose HOMEs are read and written here
// (linux.mjs): an older one keeps them under a UID of its own, so it is refused, not half used.
const LINUX_REQUIRES = [...REQUIRES, 'linux-native', 'linux-exec', 'startup-files'];
const LINUX_WITH_LOGIN = [...LINUX_REQUIRES, 'credentials', 'credential-writeback'];
// A runner with it shows Claude Code the project machine's whole tree, not the workspace alone, and in it the directory that machine
// has for the session (`projectEnvironment.sessionTmp`), where Claude Code then keeps its temporary files: a command's output is
// where commands run. All but these directories, the system Claude Code itself runs by on the lender and the guest's own: the runner's
// list, the same on every lender (lend@1 `machine-tree`). It refuses a workspace under one of them, not asked for the tree then.
const MACHINE_TREE = 'machine-tree';
const GUEST_ROOTS = new Set(['workspace', 'usr', 'bin', 'sbin', 'lib', 'lib32', 'lib64', 'libx32', 'etc', 'proc', 'sys', 'dev', 'run']);
// Where Claude Code refreshes a native login.
const OAUTH_REFRESH = 'platform.claude.com:443';
// What a native login's run on Linux is given to end by itself, a refresh of its login written back.
const STOP_GRACE_MS = 3000;
// A runner without `timeout-optional` has to be given a limit on Linux, and ends the run at it, whatever goes on in it. There a session
// at rest whose run is older than the second of these takes another before its next turn (session.mjs), so that a turn has the
// difference, three hours, at least.
const RUN_LIMIT = '4h';
export const RUN_RENEWED_AFTER_MS = 3600_000;
// What Claude Code looks for in the workspace as it starts, read ahead by a runner with `startup-files`.
const CLAUDE_STARTUP_FILES = ['AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md', 'GEMINI.md', '.mcp.json', '.git', '.gitignore', '.ignore',
  '.rgignore', '.claude/CLAUDE.md', '.claude/settings.json', '.claude/settings.local.json', '.claude/rules', '.claude/agents', '.claude/commands',
  '.claude/skills', '.claude/output-styles', '.claude/scheduled_tasks.json', '.claude/workflows'];
const SECURITY = '/usr/bin/security';
// Claude Code's Grep and Glob. On the guest's workspace, a network mount, they run past their 20 seconds, so a Linux runner with
// `exec-read` (lend@1 `provider-read`) has the project machine run them; where it does not, the CLI itself is started here as `rg`,
// which by that name is ripgrep. The guest's PATH (`/bin:/usr/bin`) has it at this rule once Claude Code is told to take the PATH's.
// Only Linux lending does this for now.
const RG = '/usr/bin/rg';
// The guest's `git`, which would walk the workspace's repository over its mount (a worktree's, outside it, with `machine-tree`).
// Where the project machine says it runs `git` read-only (`projectEnvironment.readonlyPrograms`) and the runner can have it
// (lend@1 `provider-read`), it does so unasked; where not, the guest has no `git`. `local` is what the guest starts in place of a
// run that machine does not take: it only fails.
const GIT = ['/usr/bin/git', '/bin/git'];
const hostGit = facts => Array.isArray(facts?.readonlyPrograms) && facts.readonlyPrograms.includes('git');
const gitReads = local => GIT.map(path => ({ path, action: 'provider-read', program: 'git', local, argv0: 'false' }));
const MCP_CONFIG = '.coda-mcp.json';
// Claude Code's own shell stays in the guest: what it starts by itself (`<shell> -c env`, before its first command) is neither asked
// about on the project machine nor told of that machine's environment.
const SHELL = '/bin/bash';
// The one shell whose starts go to the project machine (lend@1 `exec`, which runs that machine's login shell for it), with these
// alone of the guest's environment.
const FORWARDED = { path: '/bin/zsh', action: 'provider' }, FORWARDED_ENV = { inherit: ['TERM', 'LANG'] };
// Claude Code ends each command with `&& pwd -P >| <its own temporary file>`, a path of the guest's that the project machine does not
// have: the command would fail for it. This prefix, run in the guest, takes exactly that off and has the project machine's shell run
// the rest: one start a command. That shell is started by its bare name, found at /bin/zsh on the guest's PATH: the runner puts the
// project machine's login shell in place of a bare name alone, never of an absolute path. Claude Code puts the command after the
// prefix as one argument, and splits the prefix at its last ` -`: none may follow the first `-c`.
// Where the file is in the project machine's own directory (`tmp`), taking it off only spares that machine the write, so a path the
// prefix would have to quote is left on.
const PLAIN = /^[\w@%+=:,./-]+$/;
const shellPrefix = tmp => `/bin/sh -c 's=$1; case "\${s##*" && pwd "}" in *P*" >| ${PLAIN.test(tmp) ? tmp : GUEST_HOME}/"*-cwd) s=\${s%" && pwd "*};; esac; exec zsh "-c" "$s"' sh`;
// A file where Claude Code keeps its shell snapshots: it then takes none, which each command would read on the project machine.
const NO_SNAPSHOTS = { '.claude/shell-snapshots': '' };
// The guest's 127.0.0.1 is its own. A lender's loopback service (the MCP loopback, a local model endpoint) is reached by name.
const LOOPBACK = 'loopback.nocturne.test';
// On Linux the name is only the key of the runner's grant: the guest dials the literal 127.0.0.1.
const LINUX_LOOPBACK = 'loopback.layer.test';
const LOOPBACK_URL = /^(https?):\/\/(?:127\.0\.0\.1|localhost)(?::(\d+))?(?=[/?#]|$)/i;
// Claude Code's own variables. The rest of the lender's environment, its locale too, stays out of the guest.
const OWN = /^(?:(?:CLAUDE|ANTHROPIC|ENABLE|DISABLE|BUN|MCP)_\w+|TZ)$/;
// Measured with Claude Code 2.1.333 (nocturne lend/tests/claude-transparent.test.mjs): no managed settings, no git
// (but where the project machine runs it, GIT), and no keychain of the project machine's.
const ABSENT = ['/Library', '/Library/Application Support/ClaudeCode/managed-mcp.json',
  '/Library/Application Support/ClaudeCode/managed-settings.d', '/Library/Application Support/ClaudeCode/managed-settings.json',
  '/Library/Managed Preferences/com.anthropic.claudecode.plist', '/Library/Managed Preferences/unknown/com.anthropic.claudecode.plist',
  '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation',
  '/bin/git', '/bin/security', '/etc', '/lib', '/sbin', '/usr/bin/git', '/var'];

function nativeLogin(env) {
  return !env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN && !env.CLAUDE_CODE_OAUTH_TOKEN && !env.CODA_CLAUDE_OAUTH_TOKEN_FILE;
}

function loginMark(data) {
  if (!data) return;
  try {
    const login = JSON.parse(Buffer.from(data, 'base64')).claudeAiOauth;
    // Any Claude Code on the lender sets it anew as it verifies the subscription: the login is the same.
    delete login?.subscriptionTypeVerifiedAt;
    return createHash('sha256').update(JSON.stringify(login)).digest('hex');
  } catch {}
}

// A mark of the lender's native login as it is now, another once that is renewed or replaced; none where there is no login, it
// cannot be read, or Claude Code is given its credentials. `security`: as lendAuth's.
export async function currentLogin(env, signal, security) {
  if (!nativeLogin(env)) return;
  try {
    const { data } = await lendAuth(env, process.stderr, security).readCredential(signal);
    return loginMark(data);
  } catch {}
}

const cloudLogin = env => ['Bedrock', 'Vertex', 'Foundry'].find(name => /^(1|true|yes|on)$/i.test(env['CLAUDE_CODE_USE_' + name.toUpperCase()]));

// The model endpoint a Linux guest is granted beside loopback; null for an address that is neither loopback nor https.
function modelTargets({ ANTHROPIC_BASE_URL: base }) {
  if (!base) return ['api.anthropic.com:443'];
  if (LOOPBACK_URL.test(base)) return [];
  const url = URL.parse(base);
  return url?.protocol === 'https:' ? [`${url.hostname}:${url.port || 443}`] : null;
}

async function cliDigest(path, state) {
  const { size, mtimeNs, ctimeNs } = await stat(path, { bigint: true });
  const key = JSON.stringify([path, String(size), String(mtimeNs), String(ctimeNs)]);
  const cache = state && join(state, 'claude-cli-sha256.json');
  if (cache) {
    const saved = await readFile(cache, 'utf8').then(JSON.parse).catch(() => null);
    if (saved?.key === key && saved.sha256) return saved.sha256;
  }
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  const sha256 = digest.digest('hex');
  if (cache) await writeFile(cache, JSON.stringify({ key, sha256 })).catch(() => {});
  return sha256;
}

const cloudRefusal = cloud => cloud && { code: 'cloud-login', message: `${cloud} 依赖出借机的云服务凭据文件，Nocturne 沙箱不支持` };

function unsupportedLogin(env) {
  const cloud = cloudRefusal(cloudLogin(env));
  if (cloud) return cloud;
  if (nativeLogin(env) && env.CLAUDE_CODE_CUSTOM_OAUTH_URL) return { code: 'custom-oauth-url', message: 'Linux 原生沙箱不支持自定义 OAuth 刷新地址（CLAUDE_CODE_CUSTOM_OAUTH_URL）' };
  if (!modelTargets(env)) return { code: 'plain-endpoint', message: 'Linux 原生沙箱的模型地址只支持 https 或本机回环' };
}

// The directory the project machine has for the session, where the sandbox can have it and the workspace both.
function machineTmp({ root, sessionTmp } = {}) {
  if (sessionTmp && [root, sessionTmp].every(path => path && !GUEST_ROOTS.has(path.split('/')[1]))) return sessionTmp;
}

// `directory`: the session's, whose own start is checked too; none for the catalog. `facts`: what the project machine says of itself.
async function linuxUnready(candidates, signal, env, binding, { directory, checkTimeoutMs, facts }) {
  // As sdkEnvironment has it.
  if (env.CODA_CLAUDE_OAUTH_TOKEN_FILE !== undefined)
    env = Object.fromEntries(Object.entries(env).filter(([name]) => !authOverrides.includes(name)));
  const unsupported = unsupportedLogin(env);
  if (unsupported) return unsupported;
  const requires = nativeLogin(env) ? LINUX_WITH_LOGIN : LINUX_REQUIRES;
  const select = tmp => selectLayer(candidates, { schema: 'lend@1', requires: tmp ? [...requires, MACHINE_TREE] : requires }, signal, {
    binding,
    async check(result) {
      let refusedAs = 'unavailable', message;
      try {
        const command = claudeBinary(), sha256 = await cliDigest(command, env.CODA_PLUGIN_STATE);
        const gitRead = result.supportsExecRead && hostGit(facts);
        const description = JSON.stringify(claudeDescriptor({ command, args: [], env }, GUEST_HOME,
          { linux: true, sha256, execRead: result.supportsExecRead, untimed: result.untimed, gitRead, tmp }));
        const { stdout, code } = await lendCommand(result.binary, ['check'], { directory, description, signal, timeout: checkTimeoutMs });
        const { schema, supported, ready, startable, readiness } = JSON.parse(stdout);
        if (schema === 'nocturne-lend-check@1' && supported?.ok === true && ready?.ok === true
          && (!directory || startable?.ok === true && code === 0))
          return { ...result, sha256, gitRead, tmp };
        const { reason, message: said } = readiness ?? {};
        if (typeof reason === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(reason)) refusedAs = reason;
        if (typeof said === 'string' && !/[\0\r\n]/.test(said)) message = said.trim();
      } catch {}
      // `compatibility` has words for its own codes only, not the runner's: one of those is named.
      const known = Object.hasOwn(reasons, refusedAs);
      const refused = compatibility(known ? refusedAs : 'unavailable', result.version);
      return { ...refused, code: refusedAs, message: message || (known ? refused.message : `Nocturne 预检拒绝（${refusedAs}）`) };
    },
  });
  const tmp = machineTmp(facts);
  let selected = await select(tmp);
  if (tmp && selected.missing?.includes(MACHINE_TREE)) selected = await select();
  const upgrade = (wants, version) => ({ ...selected, message: `${wants}需要 Nocturne 运行器 ${version} 或更新版本，请升级本机 Nocturne${selected.version ? `（当前 ${selected.version}）` : ''}` });
  // First: whatever else an older runner lacks, this is the version it has to reach.
  if (selected.missing?.includes('startup-files')) return upgrade('Linux 原用户直启', '2.7.0');
  if (selected.missing?.includes('linux-exec')) return upgrade('Linux 原生命令转发', '2.5.0');
  // The runners before 2.4.0 take explicit tokens alone.
  if (selected.missing?.some(feature => feature.startsWith('credential')))
    return upgrade('Linux 原生登录', '2.4.0');
  return selected;
}

// Whether a session can run in Nocturne, for the catalog and the session both; asked only where this machine lends through it
// (`claude.lendIsolation`), so what is wanting is always a refusal. A setup token file overrides the provider flags in sdkEnvironment.
export async function layerUnready(candidates, signal, given = process.env, binding, { linux = linuxNative(), ...options } = {}) {
  const env = chosenLogin(given);
  // A new session is Nocturne's alone.
  const own = candidates.filter(({ provider, spec }) => matches(binding ?? nocturne, { provider, implementation: spec.implementation }));
  const selected = await (linux ? linuxUnready : macUnready)(own, signal, env, binding, options);
  return selected.supported ? selected : { ...selected, supported: false, fallback: false };
}

// A Mac runner of before takes `provider-read` for a `local` that is the harness alone, and refuses the whole description for
// another: one that takes it says `exec-read-local`. Where it cannot be asked, the guest has no `git`.
async function readsLocal(runner, signal, timeout) {
  try {
    const { stdout } = await lendCommand(runner, ['version', '--json'], { signal, timeout });
    return JSON.parse(stdout).features.includes('exec-read-local');
  } catch { return false; }
}

async function macUnready(candidates, signal, env, binding, { checkTimeoutMs, facts }) {
  const cloud = env.CODA_CLAUDE_OAUTH_TOKEN_FILE === undefined && cloudRefusal(cloudLogin(env));
  return cloud || selectLayer(candidates, { schema: 'lend@1', requires: nativeLogin(env) ? WITH_LOGIN : REQUIRES }, signal, {
    binding,
    async check(result) {
      try {
        const sha256 = await cliDigest(claudeBinary(), env.CODA_PLUGIN_STATE);
        const gitRead = result.supportsExecRead && hostGit(facts) && await readsLocal(result.binary, signal, checkTimeoutMs);
        return { ...result, sha256, gitRead };
      } catch { return compatibility('check-failed', result.version, [], '出借机预检 Claude 失败，可重试'); }
    },
  });
}

// The SDK's launch as a lend@1 description. Paths under the private HOME are the guest's; the MCP configuration goes into it.
// Of what `layerUnready` chose, `sha256` is the CLI's as it checked it; `execRead`, whether the runner has `exec-read`; `untimed`,
// whether it runs a session with no limit on how long, as it is to; `gitRead`,
// whether the project machine runs the guest's `git`; `tmp`, the directory on the project machine for Claude Code's temporary
// files, or none.
export function claudeDescriptor({ command, args, env }, home, { linux = linuxNative(), sha256, execRead, untimed, gitRead, tmp } = {}) {
  const tcp = {}, files = { ...NO_SNAPSHOTS };
  const guest = path => {
    const rest = relative(home, path);
    if (!rest) return GUEST_HOME;
    if (!rest.startsWith('..') && !isAbsolute(rest)) return GUEST_HOME + '/' + rest;
  };
  const url = value => value.replace(LOOPBACK_URL, (_, given, set) => {
    const scheme = given.toLowerCase(), port = set ?? (scheme === 'https' ? '443' : '80');
    tcp[`${linux ? LINUX_LOOPBACK : LOOPBACK}:${port}`] = `127.0.0.1:${port}`;
    return `${scheme}://${linux ? '127.0.0.1' : LOOPBACK}:${port}`;
  });
  const argv = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--mcp-config') {
      const config = JSON.parse(readFileSync(args[++i], 'utf8'));
      for (const server of Object.values(config.mcpServers ?? {})) if (typeof server.url === 'string') server.url = url(server.url);
      files[MCP_CONFIG] = JSON.stringify(config);
      argv.push('--mcp-config', `${GUEST_HOME}/${MCP_CONFIG}`);
    } else argv.push(args[i].replace(/^(--[\w-]+=)?(\/.*)$/, (arg, flag = '', path) => guest(path) ? flag + guest(path) : arg));
  }
  const vars = {};
  for (const [name, value] of Object.entries(env)) {
    // The lender's native credential store is not the guest's.
    if (!OWN.test(name) || typeof value !== 'string' || name === 'CLAUDE_SECURESTORAGE_CONFIG_DIR') continue;
    if (name === 'CLAUDE_CODE_TMPDIR') vars[name] = tmp ?? GUEST_HOME + '/.tmp';
    // Another lender path means nothing in the guest.
    else if (value.startsWith('/')) { if (guest(value)) vars[name] = guest(value); }
    else vars[name] = url(value);
  }
  Object.assign(vars, { SHELL, CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1', CLAUDE_CODE_SHELL_PREFIX: shellPrefix(tmp ?? GUEST_HOME) });
  const guestHome = { directories: ['.claude'], files };
  const native = nativeLogin(env);
  if (linux) {
    const targets = modelTargets(env);
    if (!targets) throw new Error(unsupportedLogin(env).message);
    for (const target of native ? [...targets, OAUTH_REFRESH] : targets) tcp[target] = target;
    // Both or neither: told of the PATH's `rg` without the rule, the guest has none there.
    const reads = execRead ? [{ path: RG, action: 'provider-read', program: 'rg', local: command, argv0: 'rg' }] : [];
    if (execRead) vars.USE_BUILTIN_RIPGREP = '0';
    const git = gitRead ? gitReads('/bin/false') : GIT.map(path => ({ path, action: 'refuse', errno: 'ENOENT' }));
    const requires = native ? LINUX_WITH_LOGIN : LINUX_REQUIRES;
    return {
      schema: 'lend@1', name: 'Claude Code', requires: tmp ? [...requires, MACHINE_TREE] : requires,
      ...native && { credentials: [{ id: 'login', version: 'v1', format: 'json', writeback: true,
        path: GUEST_HOME + '/.claude/.credentials.json', stagingPrefix: '.credentials.json.' }] },
      harness: { source: command, sha256, jit: true, argv, env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...vars } },
      home: guestHome,
      exec: { rules: [FORWARDED, ...git, ...reads], env: FORWARDED_ENV },
      network: { tcpDefault: 'deny', tcp },
      limits: { memoryMiB: 768, pids: 256, tmpBytes: 67108864, homeBytes: 536870912, homeFiles: 16384, ...untimed ? {} : { timeout: RUN_LIMIT } },
      startupFiles: CLAUDE_STARTUP_FILES,
    };
  }
  if (native) vars.USER = 'claude';
  const absent = native ? ABSENT : [...ABSENT, SECURITY];
  return {
    schema: 'lend@1', name: 'Claude Code', requires: native ? WITH_LOGIN : REQUIRES,
    ...native && { credentials: [{ id: 'login', version: 'v1', format: 'json', writeback: true,
      path: vars.CLAUDE_CONFIG_DIR + '/.credentials.json', keychainService: keychainService(vars.CLAUDE_CONFIG_DIR), keychainAccount: vars.USER }] },
    harness: { source: command, sha256, argv, env: vars },
    home: guestHome,
    view: { absent: gitRead ? absent.filter(path => !GIT.includes(path)) : absent },
    exec: { rules: [native ? { path: SECURITY, action: 'provider' } : { path: SECURITY, action: 'refuse', errno: 'ENOENT' }, FORWARDED,
      ...gitRead ? gitReads('/usr/bin/false') : []], env: FORWARDED_ENV },
    network: { tcp },
    startupFiles: CLAUDE_STARTUP_FILES,
  };
}

// `spawnClaudeCodeProcess` through `nocturne-lend run`. Its private directory holds the session's HOME (`<directory>/home`), so
// what Claude Code keeps there (its history by cwd) is the lender's private HOME, across runs. `onRunning` is told where the
// workspace was mounted, the guest's cwd. On Linux the runner keeps the HOME at `home` in the session's own `directory`, where
// linux.mjs reads and writes its history.
export function lendProcess(launch, { manifest, callback, home, onRunning, onLogin, security, stderr = process.stderr, linux = linuxNative(), directory, sha256,
  execRead, untimed, gitRead, tmp }) {
  // A launch that cannot be described (its MCP configuration unreadable) fails here, before there is a process to wait for.
  const descriptor = claudeDescriptor(launch, home, { linux, sha256, execRead, untimed, gitRead, tmp });
  const auth = descriptor.credentials && lendAuth(launch.env, stderr, security);
  const adapter = { descriptor, ...auth && {
    ...auth,
    async commitCredential(params, signal) {
      const outcome = await auth.commitCredential(params, signal);
      const mark = outcome?.result === 'committed' && loginMark(params?.data);
      if (mark) onLogin?.(mark);
      return outcome;
    },
  } };
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), killed: false, exitCode: null, signalCode: null });
  const stop = new AbortController(), graceful = linux && nativeLogin(launch.env);
  let grace, ended = false;
  child.kill = (signal = 'SIGTERM') => {
    // `stop` closes the runner's callbacks too, a refresh being written back among them: its input ends first.
    if (graceful && !child.killed && !ended && signal === 'SIGTERM') {
      child.stdin.end();
      grace = setTimeout(() => stop.abort(), STOP_GRACE_MS);
    } else stop.abort();
    child.killed = true;
    return true;
  };
  runLend(adapter, { manifest, directory: linux ? directory : dirname(home), callback, input: child.stdin, output: child.stdout, stderr, signal: stop.signal,
    onState({ phase, projectEnvironment }) { if (phase === 'running') onRunning?.(projectEnvironment); },
    onLog: log => stderr.write(`nocturne-lend: ${log.message}\n`) })
    .finally(() => {
      ended = true;
      clearTimeout(grace);
    })
    .then(({ code, signal, readiness }) => {
      child.stdout.end();
      if (readiness?.installed === false) child.emit('error', new Error(readiness.catalog.reason));
      Object.assign(child, { exitCode: code ?? null, signalCode: signal ?? null });
      child.emit('exit', child.exitCode, child.signalCode);
    }, error => {
      child.stdout.end();
      child.emit('error', error);
      child.emit('exit', null, null);
    });
  return child;
}
