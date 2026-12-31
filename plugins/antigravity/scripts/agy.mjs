// The Antigravity CLI Coda found on this machine (the `agy` tool of `contributes.tools`) and hands over as CODA_TOOLS: what the entry
// and the plugin's scripts run. Null when it did not (no variable, not JSON, no such entry), which a record says as "not
// installed". Nothing here looks for one.
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export function agyTool(env = process.env) {
  let path;
  try { path = JSON.parse(env.CODA_TOOLS).agy; } catch {}
  return typeof path === 'string' && path ? path : null;
}
// --disable-memory is a global switch (before acp). 1.5.21 predates the
// memory tools and rejects the switch. Probe only the parser, never a prompt.
// Only a definite unknown flag should remove the switch, even on timeout.
export function acpArgs(binary, args = ['acp'], env = process.env, run = spawnSync) {
  const flag = '--disable-memory';
  const probe = run(binary, [flag, 'acp', '--help'], {
    encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'ignore', 'pipe'],
    env: { PATH: env.PATH, HOME: env.HOME, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  });
  if (probe.status === 2 && /flags? provided but not defined: -{1,2}disable-memory\b/.test(probe.stderr)) return args;
  return [flag, ...args];
}

// `agy --version` run once, and the first x.y.z it printed on either output (null for none): the one reading of the version,
// which the resources show (they give it what is left of their time).
export const asked = (binary, timeout = 30_000) => spawnSync(binary, ['--version'], { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
export const versionOf = ran => /(\d+)\.(\d+)\.(\d+)/.exec(`${ran.stdout ?? ''}\n${ran.stderr ?? ''}`)?.slice(1).join('.') ?? null;
// The CLI's usage report, parsed: `agy -p /usage --output-format json`, which the CLI answers itself, without a turn, the
// quota spent or a conversation left behind. Run from the temporary directory, so that no project of the CLI's is made for
// a directory of the user's, and with its update off for this run alone. Throws, with the reason in a line, for a CLI that
// fails or times out (`timeout`, which the resources keep within the 30 seconds Coda gives a reading) or answers anything but
// a successful usage report.
export function usageReport(binary, run = spawnSync, timeout = 20_000) {
  const ran = run(binary, ['-p', '/usage', '--output-format', 'json'], { encoding: 'utf8', cwd: tmpdir(), timeout,
    env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, stdio: ['ignore', 'pipe', 'pipe'] });
  if (ran.error?.code === 'ETIMEDOUT') throw new Error('读取超时');
  if (ran.error) throw new Error(`无法运行 Antigravity CLI：${ran.error.code ?? ran.error.message}`);
  // What the CLI said first is the reason; its exit code only when it said nothing.
  if (ran.status !== 0) throw new Error(`${ran.stderr ?? ''}`.trim().split('\n')[0] || `退出码 ${ran.status ?? ran.signal}`);
  let report;
  try { report = JSON.parse(ran.stdout); } catch { throw new Error('Antigravity CLI 的额度报告不是 JSON'); }
  if (report?.status !== 'SUCCESS') throw new Error(`Antigravity CLI 的额度报告状态不是 SUCCESS（${report?.status ?? '无状态'}）`);
  if (report.command?.name !== 'usage') throw new Error('Antigravity CLI 返回的不是额度报告');
  return report;
}
// What a reading learns of the CLI before `deadline` (ms, the clock's): its version, asked what is left of the time less a second
// to print, and its usage report, asked what is left then, or none, with the reason, for too little left to ask (3 seconds) or a
// report that fails. `ask`, `report` and `now` are the CLI's, as above, and the clock. { version: null } for a CLI that cannot say
// its version.
export function reading(binary, deadline, { ask = asked, report = usageReport, now = Date.now } = {}) {
  const left = () => deadline - now() - 1_000;
  const ran = ask(binary, Math.max(left(), 1));
  const version = ran.status === 0 ? versionOf(ran) : null;
  if (!version) return { version: null };
  if (left() < 3_000) return { version, failure: '读取超时' };
  try { return { version, report: report(binary, undefined, Math.min(left(), 20_000)) }; } catch (error) { return { version, failure: error.message }; }
}

// Whether the Antigravity CLI has a login on this machine: its credentials entry (service `gemini`, account `antigravity`)
// is in the keychain, asked for the entry alone, never its secret. macOS: `security`; Linux: the Secret Service through
// `secret-tool` (the entry's attributes are what go-keyring writes: not tried on a real machine), after the CLI's own token
// file under the home (`.gemini/antigravity-cli/antigravity-oauth-token`, non-empty, never read), which alone is a login.
// True or false for what the keychain answers: on Linux, no
// `secret-tool`, or one that exits 1 saying nothing (its answer for no entry) is not signed in. An error for a keychain that
// cannot be asked (macOS: any other answer than found or not found; Linux: `secret-tool` timing out, killed, failing to
// start, or failing with a message, as for a Secret Service it cannot reach, which it also exits 1 for), which fails the
// reading rather than showing a sign-out.
export function signedIn(platform = process.platform, run = spawnSync, { homeDir = homedir(), stat = statSync } = {}) {
  if (platform === 'darwin') {
    const ran = run('security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity'], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout: 10_000 });
    // 44 is `security`'s errSecItemNotFound.
    if (ran.status === 0) return true;
    if (ran.status === 44) return false;
    throw new Error(`读不了钥匙串：${`${ran.stderr ?? ''}`.trim().split('\n')[0] || ran.error?.code || ran.signal || ran.status}`);
  }
  if (platform === 'linux') {
    try {
      const info = stat(join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
      if (info.isFile() && info.size > 0) return true;
    } catch {}
    const ran = run('secret-tool', ['lookup', 'service', 'gemini', 'username', 'antigravity'], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout: 10_000 });
    if (ran.error?.code === 'ENOENT') return false;
    if (ran.status === 0) return true;
    const said = `${ran.stderr ?? ''}`.trim().split('\n')[0];
    if (ran.status === 1 && !said && !ran.error) return false;
    throw new Error(`读不了 Secret Service：${said || ran.error?.code || ran.signal || ran.status}`);
  }
  return false;
}
