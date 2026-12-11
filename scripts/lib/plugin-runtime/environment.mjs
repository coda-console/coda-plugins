import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { capture, lastLine, Processes } from './process.mjs';

const INJECTED = new Set([
  'CODA_NODE', 'CODA_NODE_INTERPRETER', 'CODA_CLI', 'CODA_ARBITER', 'CODA_USER_PATH',
  'CODA_GROUPS', 'CODA_GROUPS_STATE', 'CODA_TOOLS', 'CODA_RECORD_KIND', 'CODA_AGENT_POLICY', 'CODA_MODEL_PROVIDERS',
  'CODA_THREAD_ID', 'CODA_TOKEN', 'CODA_STEP_TOKEN', 'CODA_SESSION_TOKEN', 'CODA_SESSION_TMP', 'CODA_SESSION_SHELL_EXECUTOR',
  'CODA_ARTIFACTS', 'CODA_WORKSPACE', 'CODA_CALLER', 'CODA_ISOLATED_DIR', 'CODA_ISOLATED_MCP',
]);
const inherited = () => Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !INJECTED.has(name) && !/^CODA_(PLUGIN|WORKFLOW|MCP)_/.test(name)));

export function defaults(manifest) {
  return Object.fromEntries(Object.entries(manifest.contributes?.configuration?.properties ?? {})
    .filter(([, setting]) => Object.hasOwn(setting, 'default')).map(([name, setting]) => [name, setting.default]));
}

export function runtime(dir, manifest) {
  const settings = defaults(manifest);
  const root = mkdtempSync(join(tmpdir(), 'coda-plugin-runtime-'));
  const processes = new Processes();
  function cleanup() {
    try { processes.kill(); }
    finally { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }); }
  }
  const onExit = () => {
    try { cleanup(); }
    catch (error) { console.error(`清理试跑目录失败：${error.message}`); }
  };
  let interrupted = false;
  const interrupt = code => async () => {
    if (interrupted) return;
    interrupted = true;
    try { await processes.close(); }
    finally { process.exit(code); }
  };
  const onInt = interrupt(130), onTerm = interrupt(143);
  process.once('exit', onExit);
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  return {
    dir, manifest, processes, settings,
    workspace({ cleanHome = false } = {}) {
      const area = mkdtempSync(join(root, 'run-'));
      const make = name => {
        const path = join(area, name);
        mkdirSync(path);
        return path;
      };
      const base = cleanHome ? {
        LANG: process.env.LANG ?? 'en_US.UTF-8',
        HOME: make('home'), XDG_CONFIG_HOME: make('config'), XDG_CACHE_HOME: make('cache'),
        XDG_DATA_HOME: make('data'), XDG_STATE_HOME: make('xdg-state'),
      } : inherited();
      const env = {
        ...base,
        PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
        TMPDIR: make('tmp'),
        CODA_NODE: process.execPath, CODA_PLUGIN_PATH: dir, CODA_PLUGIN_STATE: make('state'),
        CODA_PLUGIN_SETTINGS: JSON.stringify(settings), CODA_GROUPS_STATE: JSON.stringify({ now: Date.now(), groups: [] }),
        CODA_TOOLS: '{}',
      };
      return { cwd: make('work'), env };
    },
    async close() {
      try { await processes.close(); }
      finally {
        if (!interrupted) {
          process.removeListener('SIGINT', onInt);
          process.removeListener('SIGTERM', onTerm);
        }
        cleanup();
        process.removeListener('exit', onExit);
      }
    },
  };
}

function executable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch { return false; }
}

const STATE = '${CODA_PLUGIN_STATE}/';

function older(version, minimum) {
  const actual = version.split('.').map(Number), wanted = minimum.split('.').map(Number);
  for (let i = 0; i < Math.max(actual.length, wanted.length); i++) {
    const difference = (actual[i] ?? 0) - (wanted[i] ?? 0);
    if (difference) return difference < 0;
  }
  return false;
}

async function findTool(tool, settings, processes, { cwd, env }) {
  const expandHome = file => file.startsWith('~/') ? join(env.HOME ?? homedir(), file.slice(2)) : file;
  const value = settings[tool.setting];
  const dirs = env.PATH.split(delimiter).filter(isAbsolute);
  const candidates = value ? [expandHome(value)] : tool.find.flatMap(file => {
    if (file.startsWith(STATE)) return [join(env.CODA_PLUGIN_STATE, file.slice(STATE.length))];
    if (isAbsolute(file) || file.startsWith('~/')) return [expandHome(file)];
    return dirs.map(dir => join(dir, file));
  });
  let problem;
  for (const file of new Set(candidates)) {
    if (!isAbsolute(file) || !executable(file)) continue;
    if (!tool.version) return { file };
    const ran = await capture(processes, file, tool.version, { cwd, env: { ...env, ...tool.versionEnv }, timeoutMs: 10_000 });
    const version = /\d+(?:\.\d+)+/.exec(`${ran.stdout}\n${ran.stderr}`)?.[0];
    if (ran.problem || ran.code !== 0) problem ??= ran.problem ?? (lastLine(ran.stderr) || `退出码 ${ran.code}`);
    else if (tool.minimum && !version) problem ??= '读不出版本号';
    else if (tool.minimum && older(version, tool.minimum)) problem ??= `版本 ${version} 低于最低要求 ${tool.minimum}`;
    else return { file };
  }
  return { problem: problem ?? `找不到可执行文件（${value ?? tool.find.join('、')}）` };
}

export async function bindTools(context, workspace) {
  const tools = new Map();
  for (const [name, tool] of Object.entries(context.manifest.contributes?.tools ?? {})) {
    tools.set(name, await findTool(tool, context.settings, context.processes, workspace));
  }
  workspace.env.CODA_TOOLS = JSON.stringify(Object.fromEntries([...tools]
    .filter(([, tool]) => tool.file).map(([name, tool]) => [name, tool.file])));
  return tools;
}
