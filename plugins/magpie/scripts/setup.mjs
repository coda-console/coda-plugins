// The plugin's setup (`contributes.setup`), which Coda runs on each machine when the user installs or updates the plugin: it
// ends well once Magpie's gateway answers where this plugin's model services point. The magpie program is Coda's to find, install
// and upgrade (the `magpie` tool of `contributes.tools`, scripts/install.mjs, done before this runs): this takes the path Coda
// hands over (CODA_TOOLS) and nothing else. A Magpie app or service that already serves the gateway is left as it is; with
// none, `magpie daemon install` runs the gateway as the user's own service (launchd on the Mac, systemd --user on Linux), started
// at login and again after a failure. A gateway its service already runs, older than SELF_SWITCH and older than the program now on
// disk (Coda's upgrade just now, or someone's `magpie update`), is restarted once onto it (`align`); this runs on every setup, so
// one not moved over this time is tried again the next, and one the restart took away is started as below. That comes first, so
// that the new program's first run here (the setting below) meets, as far as can be, a gateway of its own version reading what it
// writes. Then, before a gateway is started, Magpie
// is told whether to read the agents' own sign-ins as the plugin's setting says (Coda runs this again when it changes). Why the machine is not ready is said
// in one line on standard error.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Where the gateway must answer: where this plugin's model services point (package.json, one host and port for them all),
// Magpie's own default 127.0.0.1:3425.
export const GATEWAY = new URL(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).contributes.modelProviders[0].url).host;

// What answers at `address`: `gateway` for an OpenAI model list (`{ object: 'list', data: [...] }`, as Magpie's gateway serves
// it), `other` for something else that answers the model list's path well (another app on the port), null for none.
export async function answering(address, fetcher = fetch) {
  let response;
  try { response = await fetcher(`http://${address}/v1/models`, { signal: AbortSignal.timeout(3000) }); } catch { return null; }
  if (!response.ok) return null;
  const body = await response.json().catch(() => null);
  return body?.object === 'list' && Array.isArray(body.data) ? 'gateway' : 'other';
}

// The magpie Coda found on this machine and hands over (CODA_TOOLS), null when it found none.
export function magpieTool(env = process.env) {
  try { return JSON.parse(env.CODA_TOOLS).magpie ?? null; } catch { return null; }
}
// What to do when there is none: Coda installs it as it repairs the plugin.
export const NO_MAGPIE = '这台机器上没有可用的 magpie：到 Coda 的插件页，在 Magpie 插件上点「修复」';

// The PATH the service keeps (magpie daemon install takes the one it is run with): the one Coda gives for programs that are
// not Coda's, without its own folders (CODA_USER_PATH). Magpie reads every PATH folder to find the agents' CLIs; started at
// login by launchd, it is not Coda, and opening a folder Coda keeps for itself can hold it there for good, and every
// request with it. A Coda that gives none, the PATH as it is.
export const servicePath = (env = process.env) => env.CODA_USER_PATH ?? env.PATH ?? '';

// Whether Magpie reads the agents' own sign-ins (`magpie.accountDiscovery`, on unless set off, as Magpie's own default):
// Magpie keeps it in its settings (its Settings › Privacy › Subscription accounts), and a gateway running goes by it at once.
export const discovery = (env = process.env) => JSON.parse(env.CODA_PLUGIN_SETTINGS || '{}')['magpie.accountDiscovery'] !== false;

// The first Magpie whose service, finding its files replaced, lets the requests under way end and moves to them by itself: a
// gateway older than it its service runs needs `magpie daemon restart` to run the program on disk. The one version compared here.
export const SELF_SWITCH = '0.1.5226';
// How long `align` gives each step, in ms: asking the gateway, asking the program its version, the restart, the gateway coming back
// (`back`, every probe and pause within it) and the pause between probes.
export const ALIGN = { ask: 3_000, version: 30_000, restart: 60_000, back: 90_000, every: 1_000 };

const below = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
};

// What the gateway at `address` says of itself (`GET /`): `{ version, serves }` (`serves` is `serve` for the one a system service
// runs), null when it does not answer so before `signal`.
export async function gatewayState(address, signal) {
  try {
    const response = await fetch(`http://${address}/`, { signal });
    const body = response.ok ? await response.json() : null;
    return !signal.aborted && typeof body?.version === 'string' ? { version: body.version, serves: body.serves } : null;
  } catch { return null; }
}

// Restarts the gateway at `gateway` onto the program `magpie` when its service runs it, it is older than SELF_SWITCH and the
// program says a newer version (asked with the sign-ins unread); waits for it to answer with another version. `restarted`, or
// `left` when none of that holds; throws why it did not come back, the version it had before as the error's `was`.
export async function align({ magpie, gateway = GATEWAY, env = process.env, limits = ALIGN }) {
  const before = await gatewayState(gateway, AbortSignal.timeout(limits.ask));
  if (before?.serves !== 'serve' || !below(before.version, SELF_SWITCH)) return 'left';
  // Killed once its time is up (one that ignores TERM would be waited for): one that did not end in time says nothing.
  const asked = spawnSync(magpie, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: limits.version, killSignal: 'SIGKILL', env: { ...env, MAGPIE_NO_ACCOUNTS: '1' } });
  const disk = !asked.error && asked.status === 0 ? /\d+(?:\.\d+)+/.exec(asked.stdout)?.[0] : null;
  if (!disk || !below(before.version, disk)) return 'left';
  const failed = message => Object.assign(new Error(message), { was: before.version });
  // As `magpie daemon install` is run: with the PATH the service keeps.
  const restart = spawnSync(magpie, ['daemon', 'restart'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: limits.restart, killSignal: 'SIGKILL', env: { ...env, PATH: servicePath(env) } });
  const timedOut = restart.error?.code === 'ETIMEDOUT';
  if (timedOut || restart.status !== 0) {
    const last = `${restart.stdout ?? ''}\n${restart.stderr ?? ''}`.split('\n').map(line => line.trim()).filter(Boolean).at(-1);
    throw failed(`magpie daemon restart ${timedOut ? `${limits.restart / 1000} 秒内没有结束` : `退出码 ${restart.status ?? restart.signal}`}${last ? `：${last}` : ''}`);
  }
  const deadline = AbortSignal.timeout(limits.back);
  let seen = null;
  while (!deadline.aborted) {
    const now = await gatewayState(gateway, deadline);
    if (now && now.version !== before.version) return 'restarted';
    seen = now ?? seen;
    await delay(limits.every, undefined, { signal: deadline }).catch(() => {});
  }
  throw failed(seen ? `网关重启后仍是 ${seen.version}` : `网关 ${limits.back / 1000} 秒内没有重新应答`);
}

const fail = message => { console.error(message); process.exit(1); };

async function main() {
  const address = GATEWAY;
  // magpie, and the service it installs, take MAGPIE_ADDR: one elsewhere would serve where the model services do not point.
  if (process.env.MAGPIE_ADDR && process.env.MAGPIE_ADDR !== address)
    fail(`MAGPIE_ADDR=${process.env.MAGPIE_ADDR} 让 Magpie 网关不在 ${address}，而插件的模型服务指向那里：去掉它再安装`);
  const found = await answering(address);
  if (found === 'other') fail(`${address} 上的服务不是 Magpie 网关（它的 /v1/models 不是模型列表）：先停掉它再安装`);
  const binary = magpieTool();
  if (!binary) fail(NO_MAGPIE);
  // A gateway answering is moved onto the program on disk before that program sets anything; whether it answers is asked again
  // after. One that still answers serves: a restart that failed is said (the old one tried again at the next setup), not a setup
  // that failed. One the restart took away is started as one that did not answer, and failing that, the restart is said with it.
  const unaligned = found === 'gateway' ? await align({ magpie: binary, gateway: address }).then(() => null, error => error) : null;
  const serving = found === 'gateway' && await answering(address) === 'gateway';
  if (serving && unaligned) {
    const now = await gatewayState(address, AbortSignal.timeout(ALIGN.ask));
    console.error(`重启网关：${unaligned.message}${now?.version === unaligned.was ? '；网关仍在用旧版本运行，下次准备时会再试' : ''}`);
  }
  const lost = unaligned && !serving ? `重启网关后网关不再应答（${unaligned.message}）；` : '';
  const said = spawnSync(binary, ['accounts', 'discovery', discovery() ? 'on' : 'off'], { stdio: ['ignore', 2, 2], timeout: 30_000 });
  if (said.status !== 0) fail(`没能设置 Magpie 是否读取 Agent 自己的登录（magpie accounts discovery 退出码 ${said.status ?? said.signal}）`);
  if (serving) { console.log(`Magpie 网关 http://${address}`); return; }
  const daemon = spawnSync(binary, ['daemon', 'install'], { stdio: ['ignore', 2, 2], timeout: 120_000, env: { ...process.env, PATH: servicePath() } });
  if (daemon.status !== 0) fail(`${lost}没能让 Magpie 网关常驻（magpie daemon install 退出码 ${daemon.status ?? daemon.signal}）`);
  for (let i = 0; i < 30 && await answering(address) !== 'gateway'; i++) await delay(1000);
  if (await answering(address) !== 'gateway') fail(`${lost}Magpie 网关没有在 http://${address} 应答，见 magpie daemon status`);
  console.log(`Magpie 网关 http://${address}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main();
