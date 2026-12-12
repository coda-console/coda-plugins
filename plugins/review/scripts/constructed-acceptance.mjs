// 与 review / composer 的同名文件逐字同步。持有机只信本机台账与托管 CLI，项目只提供构建输入。
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{40}$/;
const fields = new Map([['coda-console/coda-client', 'clientCommit'], ['coda-console/coda', 'backendSha']]);
export function supportsConstructedRepo(repo) {
  return fields.has(repo);
}
const closed = new Set(['reclaimed', 'already_absent', 'replaced_by_other']);
function check(ok, message) {
  if (!ok) throw new Error(message);
}

// 只摘取白名单字段，不保留原始计划、回执、环境内容或命令的错误输出。
function text(value, pattern = /./) {
  check(typeof value === 'string' && value.trim() && pattern.test(value) &&
    !/[\x00-\x1f\x7f]|\bbearer\s+[\w.~+/-]+|\bsk-[\w-]{8,}|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|(?:api[ _-]?key|\bkey|_key|token|secret|password)\s*[:=]\s*\S/i.test(value), '验收字段无效或含敏感内容');
  return value;
}
const id = value => text(value, /^[\w][\w.:-]*$/);
const path = value => text(value, /^\//);
const optional = (value, parse) => value == null ? null : parse(value);

// iOS 转发器可走 USB、链路本地和共享地址，控制面只额外允许回环。
function privateIP(host, ios = false) {
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number);
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return true;
    return ios ? (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) : a === 127;
  }
  if (isIP(host) !== 6 || host.includes('%')) return false;
  return /^f[cd][a-f0-9]{2}:/i.test(host) || (ios ? /^fe[89ab][a-f0-9]:/i.test(host) : new URL('http://[' + host + ']').hostname === '[::1]');
}

export function controlUrl(value) {
  const match = typeof value === 'string' && /^http:\/\/(localhost|[\d.]+|\[[a-fA-F\d:]+\]):([1-9]\d{0,4})$/.exec(value);
  check(match && Number(match[2]) <= 65535 && (match[1] === 'localhost' || privateIP(match[1].replace(/^\[|\]$/g, ''))), '控制面须为显式端口的私网 HTTP 地址');
  return 'http://' + new URL(value).hostname + ':' + match[2];
}

function targetPlan(t) {
  const { platform } = t;
  check(platform === 'mac' || platform === 'ios', '验收平台无效');
  const ios = platform === 'ios';
  const slug = text(t.slug, /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/);
  const sshHost = optional(t.sshHost, v => text(v, /^[\w][\w.@:-]*$/));
  check(ios ? !sshHost && !t.remoteNode : !t.udid && !t.lanHost && (!t.remoteNode || sshHost), '设备参数与平台不符');
  const udid = ios ? id(t.udid) : null;
  const lanHost = optional(t.lanHost, text);
  if (lanHost) check(privateIP(lanHost.replace(/^\[(.*)\]$/, '$1'), true), '需要局域网或 USB 地址');
  const build = t.build ?? t;
  return { itemId: id(t.itemId), platform, slug, name: text(t.name), targetLabel: text(t.targetLabel),
    deviceGroup: optional(t.deviceGroup, text), udid, sshHost, lanHost, remoteNode: optional(t.remoteNode, path),
    build: { artifact: path(build.artifact), templateApp: optional(build.templateApp ?? build.app, path),
      clientCommit: optional(build.clientCommit, v => text(v, sha)), backendSha: optional(build.backendSha, v => text(v, sha)),
      runDir: optional(build.runDir, path) },
    guidePlan: { landing: text(t.guidePlan.landing), action: text(t.guidePlan.action) } };
}

function normalize({ heads, targets, egress = {}, network }) {
  check(Array.isArray(heads) && heads.length && Array.isArray(targets) && targets.length, '缺少冻结提交或目标');
  heads = heads.map(h => ({ repo: text(h.repo, /^[\w.-]+\/[\w.-]+$/).toLowerCase(), sha: text(h.sha, sha) }))
    .sort((a, b) => a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0);
  check(new Set(heads.map(h => h.repo)).size === heads.length, '冻结仓重复');
  targets = targets.map(targetPlan);
  const ids = targets.map(t => t.itemId);
  check(new Set(ids).size === ids.length && new Set(targets.map(t => JSON.stringify([t.platform, t.udid ?? t.sshHost, t.slug]))).size === ids.length, '验收目标重复');
  for (const t of targets) for (const h of heads) {
    const field = fields.get(h.repo);
    if (!field) continue;
    // Mac 模板的 --client-commit 由提供产物的一方声明，不能把期望值当作产物证明回填。
    if (t.platform === 'mac' && t.build.templateApp && field === 'clientCommit') check(t.build.clientCommit, 'Mac 模板缺少构建提交');
    check(!t.build[field] || t.build[field] === h.sha, '构建输入与冻结提交不符');
    t.build[field] = h.sha;
  }
  const { allowControl = [], modelEnvConfigured = false } = egress;
  check(Array.isArray(allowControl) && typeof modelEnvConfigured === 'boolean', '出口配置无效');
  const plan = { heads, targets, egress: { allowControl: [...new Set(allowControl.map(controlUrl))].sort(), modelEnvConfigured } };
  if (network) {
    const targetIds = network.targetIds ?? ids;
    check(privateIP(text(network.host)) && Array.isArray(targetIds) && targetIds.length && targetIds.every(k => ids.includes(k)), '临时网络配置无效');
    plan.network = { host: network.host, runDir: optional(network.runDir, path), targetIds: [...new Set(targetIds)].sort() };
  }
  return plan;
}

function directory() {
  const state = process.env.CODA_PLUGIN_STATE;
  check(state && isAbsolute(state), '需要 CODA_PLUGIN_STATE');
  const dir = join(state, 'constructed-acceptance');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

function ledgerFile({ ownerRunId, stageId }) {
  return join(directory(), hash([id(ownerRunId), optional(stageId, id)]) + '.json');
}

function save(file, ledger) {
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(ledger), { mode: 0o600 });
  renameSync(tmp, file);
}

// 以非空目录原子占锁。只删除已死进程的唯一标记，rmdir 不会误删刚接手的非空目录。
async function locked(file, work) {
  const lock = file + '.lock', candidate = mkdtempSync(lock + '-');
  const marker = process.pid + '-' + randomUUID();
  writeFileSync(join(candidate, marker), '');
  try {
    for (;;) {
      try { renameSync(candidate, lock); break; }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        try {
          const [owner] = readdirSync(lock);
          if (owner) {
            try { process.kill(Number(owner.split('-')[0]), 0); }
            catch (e) { if (e.code === 'ESRCH') unlinkSync(join(lock, owner)); }
          }
          rmdirSync(lock);
        } catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e; }
        await delay(50);
      }
    }
  } finally { rmSync(candidate, { recursive: true, force: true }); }
  try {
    const ledger = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    if (ledger) check(ledger.v === 1 && ledgerFile(ledger) === file, '台账版本或归属错误');
    return await work(ledger);
  } finally {
    unlinkSync(join(lock, marker));
    try { rmdirSync(lock); } catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e; }
  }
}

export async function prepare(input) {
  const { ownerRunId, runAttempt, stageId } = input;
  check(Number.isSafeInteger(runAttempt) && runAttempt > 0, '运行次数无效');
  const file = ledgerFile(input), plan = normalize(input), planDigest = hash(plan);
  return locked(file, old => {
    if (old) return old.planDigest === planDigest && !old.closing ? old : { needsReclaim: true, previous: old };
    const targets = plan.targets.map(t => ({ ...t, attemptId: randomUUID(), state: 'prepared', runDir: null,
      bundleId: null, commits: null, receiptGuide: null, retryCommand: null, lastReclaim: null }));
    const ledger = { v: 1, ownerRunId, runAttempt, stageId, roundId: randomUUID(), planDigest, heads: plan.heads, egress: plan.egress, targets };
    if (plan.network) {
      const { host, runDir, targetIds } = plan.network;
      ledger.network = { attemptId: randomUUID(), host, runDir, controlUrl: null, state: 'prepared', lastReclaim: null,
        targetAttemptIds: targets.filter(t => targetIds.includes(t.itemId)).map(t => t.attemptId) };
    }
    save(file, ledger);
    return ledger;
  });
}

export function resolveCli(platform) {
  check(['mac', 'ios', 'network'].includes(platform), '未知验收 CLI');
  const backend = platform === 'network';
  const configured = process.env[backend ? 'CODA_ACCEPTANCE_BACKEND_DIR' : 'CODA_ACCEPTANCE_CLIENT_DIR'];
  let root;
  if (configured) {
    check(isAbsolute(configured), '需要可信仓绝对路径');
    root = realpathSync(configured);
  } else {
    const state = realpathSync(process.env.CODA_PLUGIN_STATE);
    check(['composer', 'review'].includes(basename(state)) && basename(dirname(state)) === 'plugins', '无法确认托管目录');
    root = join(dirname(dirname(state)), 'repos/github.com/coda-console', backend ? 'coda' : 'coda-client');
    check(realpathSync(root) === root, '托管仓路径逃逸');
  }
  const script = realpathSync(join(root, 'scripts/acceptance-human-' + platform + '.mjs'));
  const cwd = realpathSync(process.cwd());
  check(script.startsWith(root + sep) && statSync(script).isFile() && !script.split(sep).includes('worktrees') &&
    !statSync(join(root, '.git'), { throwIfNoEntry: false })?.isFile() && root !== cwd && !root.startsWith(cwd + sep), '验收 CLI 不在可信仓内');
  return script;
}

function argsFor(t, command, ledger) {
  const args = [command, '--json'];
  if (t.sshHost) args.push('--ssh-host', t.sshHost);
  if (t.remoteNode) args.push('--remote-node', t.remoteNode);
  if (command === 'list') return args;
  if (command !== 'verify' || !t.platform) args.push('--attempt-id', t.attemptId);
  if (!t.platform) {
    if (command === 'up') {
      args.push('--host', t.host);
      if (t.runDir) args.push('--run-dir', t.runDir);
    }
    return args;
  }
  args.push('--slug', t.slug);
  if (t.udid) args.push('--udid', t.udid);
  if (command !== 'up') return args;
  const { artifact, backendSha, templateApp, clientCommit, runDir } = t.build;
  args.push('--name', t.name, '--artifact', artifact);
  if (backendSha) args.push('--backend-sha', backendSha);
  if (runDir) args.push('--run-dir', runDir);
  if (t.lanHost) args.push('--lan-host', t.lanHost);
  if (templateApp) {
    args.push('--template-app', templateApp);
    if (t.platform === 'mac' && clientCommit) args.push('--client-commit', clientCommit);
  } else args.push(t.platform === 'mac' ? '--build-app' : '--build-template');
  for (const url of controls(ledger, t)) args.push('--allow-control', url);
  if (ledger.egress.modelEnvConfigured) args.push('--model-env-file', path(process.env.CODA_ACCEPTANCE_MODEL_ENV_FILE));
  return args;
}

function controls({ network, egress }, target) {
  const urls = [...egress.allowControl];
  if (network?.targetAttemptIds.includes(target.attemptId)) urls.push(network.controlUrl);
  return [...new Set(urls.map(controlUrl))].sort();
}

async function invoke(t, command, ledger) {
  const script = resolveCli(t.platform ?? 'network');
  const args = argsFor(t, command, ledger);
  const result = await exec(process.execPath, [script, ...args], {
    cwd: dirname(dirname(script)), timeout: command === 'up' ? 30 * 60_000 : 120_000, maxBuffer: 2 ** 20,
  }).catch(error => ({ stdout: error.stdout, code: error.code }));
  let receipt;
  try { receipt = JSON.parse(result.stdout); } catch { throw new Error('验收 CLI 未返回有效回执'); }
  if (command !== 'list') {
    check(receipt?.attemptId === t.attemptId, '验收 attemptId 不匹配');
    if (t.platform) check((!receipt.platform || receipt.platform === t.platform) && (receipt.slug == null || receipt.slug === t.slug)
      && (!t.udid || !receipt.udid || receipt.udid === t.udid), '验收目标不匹配');
  }
  const pending = t.platform === 'ios' && receipt?.status === 'pending_uninstall';
  check(result.code === undefined || (pending && Number.isInteger(result.code)), '验收 CLI 执行失败');
  return receipt;
}

function ready(ledger, t, r) {
  check(r.status === 'ready', '验收实例未就绪');
  const runDir = path(r.runDir);
  if (!t.platform) {
    const url = controlUrl(r.controlUrl);
    check(!t.controlUrl || t.controlUrl === url, '控制面已变化');
    Object.assign(t, { controlUrl: url, runDir, state: 'ready' });
    return;
  }
  check(r.platform === t.platform, '验收平台不匹配');
  const bundleId = text(r.bundleId, /^[\w-]+(?:\.[\w-]+)+$/);
  check((!t.bundleId || t.bundleId === bundleId) && (!t.runDir || t.runDir === runDir), '验收实例已变化');
  const commits = {};
  for (const field of fields.values()) {
    commits[field] = optional(r.commits?.[field], v => text(v, sha));
    check(!t.build[field] || commits[field] === t.build[field], '验收提交与冻结提交不符');
  }
  const allowed = r.allowedControls ?? [];
  check(Array.isArray(allowed) && JSON.stringify(allowed.map(controlUrl).sort()) === JSON.stringify(controls(ledger, t)), '验收出口不符');
  const receiptGuide = r.guide == null ? null : { appName: text(r.guide.appName), landingProject: optional(r.guide.landingProject, text),
    landingThread: optional(r.guide.landingThread, text), landingThreadId: optional(r.guide.landingThreadId, id) };
  Object.assign(t, { runDir, bundleId, commits, receiptGuide, state: 'ready' });
}

const instances = ledger => [...ledger.targets, ...(ledger.network ? [ledger.network] : [])];

function pendingUninstall(t, receipt) {
  t.state = 'pending_uninstall';
  t.retryCommand = [process.execPath, path(resolveCli('ios')), ...argsFor(t, 'down')];
  if (receipt.bundleId) t.bundleId = text(receipt.bundleId, /^[\w-]+(?:\.[\w-]+)+$/);
}

async function reclaim(file, ledger, { acquireDeviceLock, retryPending = true } = {}) {
  ledger.closing = true;
  save(file, ledger);
  for (const t of instances(ledger)) {
    if (closed.has(t.state) || t.state === 'prepared') continue;
    // 安装失败的收尾可能紧接着 up 回滚或换轮清理。只跳过 down 已确认的待卸载，未尝试的仍须回收。
    if (!retryPending && t.lastReclaim?.status === 'pending_uninstall') continue;
    try {
      const run = () => invoke(t, 'down');
      const r = acquireDeviceLock && t.deviceGroup ? await acquireDeviceLock(t.deviceGroup, run) : await run();
      const { status, currentAttemptId } = r;
      if (status === 'replaced_by_other') {
        check(t.platform && typeof currentAttemptId === 'string' && uuid.test(currentAttemptId) && currentAttemptId !== t.attemptId, '接管轮次无效');
      } else check(closed.has(status) || (t.platform === 'ios' && status === 'pending_uninstall'), '回收结果无效');
      t.state = status;
      t.lastReclaim = status === 'replaced_by_other' ? { status, currentAttemptId } : { status };
      if (status === 'pending_uninstall') pendingUninstall(t, r);
      else if (t.platform) t.retryCommand = null;
    } catch {
      if (t.state !== 'pending_uninstall') t.state = 'failed';
      t.lastReclaim = { status: 'failed' };
    }
    save(file, ledger);
  }
  const complete = instances(ledger).every(t => closed.has(t.state) || t.state === 'prepared');
  if (complete) unlinkSync(file);
  return { complete, ...ledger };
}

function round(ref, work, ifPresent = false) {
  const file = ledgerFile(ref);
  return locked(file, ledger => {
    if (ifPresent && !ledger) return { complete: true };
    check(ledger && ledger.roundId === ref.roundId, '验收轮次不存在或已更新');
    return work(file, ledger);
  });
}

export function down(ref, { ifPresent, retryPending } = {}) {
  return round(ref, (file, ledger) => reclaim(file, ledger, { retryPending }), ifPresent);
}

// 清单读坏时 CLI 只能返回登记键，Mac 用 slug，iOS 用 UDID__slug。
function matchesInstance(t, row) {
  if (row.attemptId === t.attemptId) return true;
  if (!t.platform) return false;
  if (!t.udid) return row.slug === t.slug || row.key === t.slug;
  return (row.slug === t.slug && row.udid?.toUpperCase() === t.udid.toUpperCase()) ||
    row.key?.toUpperCase() === (t.udid + '__' + t.slug).toUpperCase();
}

export function up(ref) {
  return round(ref, async (file, ledger) => {
    check(!ledger.closing, '旧轮次尚未回收');
    try {
      for (const t of [ledger.network, ...ledger.targets].filter(Boolean)) {
        let command = 'up';
        if (t.state === 'ready') command = 'verify';
        if (t.state === 'starting') {
          const rows = await invoke(t, 'list');
          check(Array.isArray(rows), '无法确认已登记的实例');
          const matching = rows.filter(row => row && matchesInstance(t, row));
          check(matching.every(row => !row.error && row.status !== 'error'), '无法确认已登记的实例');
          check(matching.every(row => row.attemptId === t.attemptId), '验收实例已被接管');
          if (matching.length) command = 'verify';
        }
        t.state = 'starting';
        save(file, ledger);
        const r = await invoke(t, command, ledger);
        if (t.platform === 'ios' && r.status === 'pending_uninstall') {
          pendingUninstall(t, r);
          save(file, ledger);
        }
        ready(ledger, t, r);
        save(file, ledger);
      }
      return ledger;
    } catch (error) {
      await reclaim(file, ledger);
      throw error;
    }
  });
}

export function projectCard(ref) {
  return round(ref, (_, ledger) => {
    check(!ledger.closing && instances(ledger).every(t => t.state === 'ready'), '验收尚未就绪');
    const { roundId, planDigest, egress, network, targets } = ledger;
    const installed = ledger.heads.filter(h => fields.has(h.repo) && targets.every(t => t.commits[fields.get(h.repo)] === h.sha));
    const items = targets.map(t => ({ itemId: t.itemId, platform: t.platform, targetLabel: t.targetLabel, bundleId: t.bundleId,
      name: t.receiptGuide?.appName ?? t.name, ...t.guidePlan }));
    const markdown = [...items.map(t => '- 在 ' + t.targetLabel + ' 打开 **' + t.name + '** → ' + t.landing + ' → ' + t.action),
      '', '临时控制面：' + (network ? '开启' : '关闭') + ' / 模型出口：' + (egress.modelEnvConfigured ? '开启' : '关闭')].join('\n');
    return { v: 1, roundId, planDigest, installed, items, egress, markdown };
  });
}

async function hostState(run) {
  const { stdout } = await exec('coda', ['self', 'run', JSON.stringify({ run })], { timeout: 35_000, maxBuffer: 2 ** 20 });
  const result = JSON.parse(stdout);
  return result.id === run && result.local === true ? result.state : undefined;
}

export async function sweep({ checkRunState = hostState, acquireDeviceLock } = {}) {
  const dir = directory(), results = [];
  for (const name of readdirSync(dir)) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const file = join(dir, name);
    try {
      await locked(file, async ledger => {
        if (!ledger) return;
        if (!ledger.closing && !['succeeded', 'failed', 'cancelled'].includes(await checkRunState(ledger.ownerRunId))) return;
        const { complete } = await reclaim(file, ledger, { acquireDeviceLock });
        results.push({ roundId: ledger.roundId, complete });
      });
    } catch { results.push({ file: name, skipped: true }); }
  }
  return results;
}

if (import.meta.main) {
  try {
    const [command, json] = process.argv.slice(2);
    const actions = new Map(Object.entries({ prepare, up, down, projectCard, sweep }));
    const result = command === 'sweep' ? await sweep() : await actions.get(command)(JSON.parse(json));
    console.log(JSON.stringify(result));
  } catch {
    console.error('人用验收失败，请核对计划、可信 CLI 与台账状态');
    process.exitCode = 1;
  }
}
