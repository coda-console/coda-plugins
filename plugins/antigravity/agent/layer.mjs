// A lent agy session in agent-layer's HVF engine: `layer guest -hardware -live-stdio` runs the original `agy acp` with a policy
// made per session from layer-policy.json. agy's HOME is the session's private host directory (guest.hostDir); its login
// token is a virtual credential file, served on demand by credential-bridge.mjs and never written to disk. When the project
// machine offers its files (`run.provider`), its checkout is the guest's workspace and agy's working directory: a mount whose
// provider is files-provider.mjs, which also runs at the project machine the programs the policy's `exec` rules give it (agy's
// commands); nothing else of the project is in the guest.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { credentialBridge } from './credential-bridge.mjs';
import { filesProvider } from './files-provider.mjs';
import { cleanFiles, layout, privateDirectory, readLogin } from './sealed-runtime.mjs';
import { auditSize, consumed, discardStore, freshStore, GENERATION, KEY, restored, savedSession, snapshotStore, suspend, UNBOUND } from './snapshot.mjs';

const exec = promisify(execFile);
const template = JSON.parse(await readFile(new URL('./layer-policy.json', import.meta.url), 'utf8'));
const TOKEN = { id: 'agy-token', version: 'v1' };
const AUDITS_KEPT = 8;
// Layer's own exit codes; any other is the guest's (agy's) exit status.
const FAILED = 125, SUSPENDED = 75;

// Where the Layer artifact is and its expected SHA-256, and whether an idle session is saved to disk (snapshot.mjs), from the
// plugin settings (CODA_PLUGIN_SETTINGS for processes Coda starts).
export function layerConfig(settings = JSON.parse(process.env.CODA_PLUGIN_SETTINGS || '{}')) {
  return { path: settings?.['antigravity.layerPath'] || '', sha256: (settings?.['antigravity.layerSha256'] || '').toLowerCase(),
    snapshot: settings?.['antigravity.idleSnapshot'] !== false };
}

export async function fileDigest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

const lastLine = text => String(text ?? '').trim().split('\n').pop()?.replace(/^layer:\s*/, '').slice(0, 120) || '无输出';

// The artifact as configured: present, of the pinned digest. Its HVF readiness is checked separately (checkLayer).
async function artifact({ path, sha256 }) {
  if (!path || !/^[0-9a-f]{64}$/.test(sha256)) return { reason: '出借机未配置 Layer 制品的路径和 SHA-256' };
  const digest = await fileDigest(path).catch(() => null);
  if (!digest) return { reason: '出借机缺少 Layer 制品' };
  if (digest !== sha256) return { reason: '出借机的 Layer 制品摘要不符' };
  return { path };
}

// `engines.hvf.reason` of a layer-selfcheck@1 report (agent-layer README, 就绪自检).
const HVF_REASONS = {
  'not-built': 'Layer 制品不含 HVF 引擎',
  'hypervisor-unsupported': '出借机不支持 Hypervisor',
  'entitlement-missing': 'Layer 制品缺少 Hypervisor 授权',
  'hypervisor-unavailable': 'Layer 的 HVF 不可用',
};

// `layer selfcheck --json` decides: ready only for an exit 0 reporting HVF available. A program the system kills before it runs
// (SIGKILL, 137) is unsigned or its signature broken; a timeout, another end or output that is no report is not ready either.
// Only a Layer known to predate the subcommand (it answers with its usage, which does not name selfcheck) falls back to one HVF
// start probe.
const predatesSelfcheck = ran => ran.code === 1 && !ran.stdout?.trim() && /^layer: usage: /.test(ran.stderr ?? '') && !ran.stderr.includes('selfcheck');

async function selfcheck(path, run, timeout) {
  const ran = await run(path, ['selfcheck', '--json'], { timeout }).then(result => ({ ...result, code: 0 }), error => error);
  if (ran.signal === 'SIGKILL' || ran.code === 137) return 'Layer 制品未签名或签名已损坏';
  if (ran.killed) return 'Layer 自检超时';
  let report;
  try { report = JSON.parse(ran.stdout); } catch {}
  if (report && typeof report === 'object') {
    const hvf = report.engines?.hvf;
    if (ran.code === 0 && hvf?.available === true) return null;
    // The reason is published with the runtime: Layer's own words stay in this machine's log.
    console.error(`Antigravity Layer 自检未通过（退出码 ${ran.code}）：${lastLine(hvf?.detail ?? hvf?.reason ?? report.reason)}`);
    return HVF_REASONS[hvf?.reason] ?? 'Layer 自检未通过';
  }
  if (!predatesSelfcheck(ran)) {
    console.error(`Antigravity Layer 自检没有报告（退出码 ${ran.code ?? ran.signal}）：${lastLine(ran.stderr)}`);
    return 'Layer 自检没有给出报告';
  }
  const dir = await mkdtemp(join(tmpdir(), 'agy-layer-probe-'));
  try {
    const program = '/usr/bin/true';
    await writeFile(join(dir, 'policy.json'), JSON.stringify({ guest: { argv: [program], sha256: await fileDigest(program),
      hardware: { calls: 100_000, exits: 100_000 } } }));
    const failed = await run(path, ['guest', '-hardware', '-policy', join(dir, 'policy.json'), '-state', join(dir, 'state'), '-timeout', '10s'],
      { timeout: 15_000 }).then(() => null, error => error);
    if (!failed) return null;
    // A build without the Hypervisor entitlement or with a broken signature is killed by the system before it runs.
    if (failed.signal) return 'Layer 制品签名无效或缺少 Hypervisor 授权';
    // The reason is published with the runtime: Layer's own words (they may name local paths) stay in this machine's log.
    console.error(`Antigravity Layer 的 HVF 启动探针失败：${lastLine(failed.stderr)}`);
    return 'Layer 的 HVF 不可用';
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// { ok: true } or { ok: false, reason } (a short, redacted reason for the runtime's readiness).
export async function checkLayer(config = layerConfig(), { run = exec, selfcheckMs = 15_000 } = {}) {
  const found = await artifact(config);
  if (found.reason) return { ok: false, reason: found.reason };
  const reason = await selfcheck(found.path, run, selfcheckMs);
  return reason ? { ok: false, reason } : { ok: true };
}

// The ACP error a Layer exit leaves pending requests with, a clean exit included: agy ended without answering them. It goes
// to the borrower: Layer's diagnostics stay in the lender's log (startLayer).
export function layerExit({ code, signal }) {
  const data = { layer: { exit: code, signal } };
  if (code === 0) return { code: -32603, message: 'Antigravity 已退出，没有应答这个请求', data };
  if (code === FAILED) return { code: -32603, message: 'Layer 会话失败', data: { ...data, layer: { ...data.layer, state: 'failed' } } };
  if (code === SUSPENDED) return { code: -32603, message: 'Layer 会话已挂起', data: { ...data, layer: { ...data.layer, state: 'suspended' } } };
  if (signal) return { code: -32603, message: `Layer 会话被信号 ${signal} 结束`, data };
  return { code: -32603, message: `Antigravity 在 Layer 内以 ${code} 退出`, data };
}

// The session's policy. `profile` adds to the template (tests run Gemini API key mode against a local fake upstream):
// argv, env, settings, `tcp` (guest target → upstream it is redirected to; any other goes direct), tlsRoots, and `steps`, which
// runs the guest on the pure Go engine with that step budget in place of HVF's. `mount`: the workspace is a provider mount, and
// the `exec` rules decide where a program agy starts runs (they and guest.refuseFork exclude each other).
export function layerPolicy({ agy, sha256, profile = {}, mount = false }) {
  const tcp = profile.tcp ?? {};
  const { refuseFork, hardware, ...rest } = template.guest;
  const why = ({ why: _, ...rule }) => rule;
  const guest = {
    ...rest,
    argv: [template.executable, ...template.argv, ...profile.argv ?? []],
    source: agy, executable: template.executable, sha256,
    env: [...template.guest.env, ...mount ? [template.exec.path.env] : [], ...profile.env ?? []],
    ...Object.keys(tcp).length ? { tcp: Object.keys(tcp) } : {},
    ...profile.steps ? { steps: profile.steps } : { hardware },
    credentials: { [template.token]: TOKEN },
    ...profile.tlsRoots ? { tlsRoots: profile.tlsRoots } : {},
    ...mount ? { mount: { path: template.workspace.path, provider: template.workspace.provider },
      exec: { rules: template.exec.rules.map(why), default: why(template.exec.default), env: why(template.exec.env) } } : { refuseFork },
  };
  return { policy: { guest, files: {}, directories: [...template.directories, ...mount ? [template.workspace.directory] : []] }, tcp };
}

async function pruneAudits(dir) {
  const names = (await readdir(dir)).sort();
  await Promise.all(names.slice(0, Math.max(0, names.length - AUDITS_KEPT)).map(name => rm(join(dir, name), { recursive: true, force: true })));
}

export async function verifyAudit(path, state, { run = exec } = {}) {
  if (!existsSync(state)) {
    console.error('Antigravity Layer 未留下审计：会话在开始前就被拒绝');
    return 'missing';
  }
  try {
    const report = JSON.parse((await run(path, ['verify', state], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })).stdout);
    console.error(`Antigravity Layer 审计校验：${report.status}（${report.mode ?? '未知引擎'}，${report.trace?.result ?? '无结果'}）`);
    return report.status;
  } catch (error) {
    console.error(`Antigravity Layer 审计校验未通过：${lastLine(error.stderr ?? error.message)}`);
    return 'failed';
  }
}

// Starts agy in the Layer for `run` (friend-runtime.mjs openRun). `executable` finds agy; `layer` is layerConfig();
// `login` reads the lender's token when the guest first opens its token file. `run.provider` names the project machine's file
// server, reached through `run.forward`.
export async function startLayer(run, { executable, layer = layerConfig(), login = readLogin, profile, spawnLayer = spawn }) {
  const found = await artifact(layer);
  if (found.reason) throw new Error(found.reason);
  const binary = await executable(run.signal);
  if (!binary) throw new Error('出借机没有可用的 Antigravity CLI');
  const agy = await realpath(binary).catch(() => { throw new Error('出借机没有可用的 Antigravity CLI'); });
  run.probeStatus.installed = true;
  const token = await login(run.signal);
  // Ready only once the guest has fetched it through the Layer's credential bridge (below).
  run.probeStatus.credentials = token ? 'error' : 'missing';
  if (!token) throw Object.assign(new Error('出借机的 Antigravity 登录不可用，请在出借机检查登录'), { rpcCode: -32000 });
  run.signal.throwIfAborted();
  Object.assign(run, await layout(run.directory));
  // A home used before Layer may hold a token or MCP configuration written for the guest: neither may stay.
  await cleanFiles({ mcpFile: run.mcpFile, tokenFile: run.tokenFile });
  const audits = await privateDirectory(join(run.directory, 'layer'));
  // An idle session is saved to disk (snapshot.mjs) where the Layer says it can: it is started for saving where the setting is on,
  // and whether a session at rest is saved is its own answer to pause, inventory and dump. A Layer that refuses the flags before
  // the session begins (one older than saving under HVF or with the workspace mount) is started again without them (cold).
  // Saving goes off for the connection, the reason logged, where the session has no reliable grant (UNBOUND) or its store
  // cannot be made anew: agy starts cold without the flags, and the next request of the connection brings no saved Layer.
  const hardware = !profile?.steps, store = snapshotStore(run.directory);
  let saving = layer.snapshot;
  const unsaved = (reason, said = reason) => {
    saving = false;
    delete run.park;
    run.unsaved = reason;
    console.error(`Antigravity 空闲存盘不可用，本次冷启动不带存盘参数：${said}`);
  };
  if (saving && existsSync(join(run.directory, UNBOUND))) unsaved('会话经旧版直连入口打开，没有参与者绑定，撤权找不到它的会话目录');
  if (!saving) await discardStore(store).catch(error => console.error(`Antigravity 未能清掉不再使用的快照存储：${error.message}`));
  const tcp = profile?.tcp ?? {};
  // agy ends on EOF and the Layer settles the audit; SIGTERM only for one that does not end in time (Layer then exits 125).
  run.killSignal = 'SIGTERM';
  run.graceMs = 5000;
  // One Layer process on `session` (its policy and audit), with what it reaches outside the guest made for it: the credential
  // bridge, the project machine's file server, the control socket where it is saved. Returns the tail of its stderr.
  const spawnGuest = async (session, extra) => {
    // Unix socket paths are short (104 bytes on macOS), a TMPDIR may not be: the bridge lives in a private directory of its own
    // under /tmp, which both supported systems have.
    const sockets = await mkdtemp('/tmp/agy-');
    const record = randomUUID();
    let bridge, provider;
    const release = async () => {
      provider?.close();
      await bridge?.close();
      await rm(sockets, { recursive: true, force: true });
    };
    try {
      bridge = await credentialBridge(join(sockets, 'c'), new Map([[record, { ...TOKEN, read: signal => login(signal) }]]),
        { onFetch: ({ ok }) => { if (ok) run.probeStatus.credentials = 'ready'; } });
      if (run.provider) run.files = provider = await filesProvider(join(sockets, 'p'), run.provider, run.forward, { commands: run.commands });
    } catch (error) {
      await release();
      throw error;
    }
    run.guestCwd = provider ? template.workspace.path : template.cwd;
    run.session = basename(session);
    run.state = join(session, 'state');
    run.control = saving ? join(sockets, 'k') : undefined;
    run.sameGroup = saving;
    const args = ['guest', ...hardware ? ['-hardware'] : [], '-live-stdio', '-policy', join(session, 'policy.json'), '-state', run.state,
      '-timeout', template.timeout, '-host-dir', run.home, '-credential-socket', bridge.path, '-credential', `${TOKEN.id}=${record}`,
      ...Object.entries(tcp).flatMap(([target, upstream]) => ['-tcp-direct', `${target}=${upstream}`]),
      ...provider ? ['-provider', `${template.workspace.provider}=${provider.path}`] : [],
      // The launcher key goes to the Layer as its descriptor 3, read and closed by it.
      ...saving ? ['-control', run.control, '-snapshot-key', '3', '-generation', join(store, GENERATION)] : [], ...extra];
    let child, key, stderr = '';
    try {
      if (saving) key = await open(join(store, KEY), 'r');
      run.signal.throwIfAborted();
      // A Layer that saves stays in the adapter's process group: whatever ends the adapter's group (Core's session host sends it
      // SIGTERM and 800 ms later SIGKILL) ends it too, so that none is left paused behind it. Any other is a group of its own,
      // as it always was, and ends as agy does at the end of its input.
      child = spawnLayer(found.path, args, { cwd: run.directory, detached: !saving, stdio: ['pipe', 'pipe', 'pipe', ...key ? [key.fd] : []], env: {} });
      run.child = child;
      child.stdin.on('error', () => {});
      // Layer's diagnostics and agy's own stderr: only the tail is kept, for the reason of a failed session.
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
      // The exit answers what is pending at once (friend-runtime.mjs); closing the bridge and verifying the audit settle after it,
      // into the log only.
      run.closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
      run.settled = run.closed.then(async exit => {
        await release();
        if (exit.code !== 0 && exit.code !== SUSPENDED) console.error(`Antigravity Layer 以 ${exit.code ?? exit.signal} 退出：${lastLine(stderr)}`);
        await verifyAudit(found.path, run.state);
      });
      await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.once('spawn', resolve);
      });
    } catch (error) {
      if (!child) await release();
      throw error;
    } finally {
      await key?.close();
    }
    return () => lastLine(stderr);
  };
  // The saved session continues in a Layer restoring it, under its own policy and audit; the provider names and credential
  // bridge are this connection's. True once agy runs on from the snapshot, false when there is none; anything that keeps it
  // from that (the Layer refusing the snapshot, a key, `saved.json` or audit missing or unreadable) is thrown.
  const restore = async () => {
    const saved = await savedSession(store);
    if (!saved) return false;
    if (saved.layerSha256 !== run.layerSha256) throw new Error('快照由另一份 Layer 制品存下，制品摘要不符');
    const session = join(audits, saved.session), audit = join(session, 'state', 'audit.jsonl');
    const base = await auditSize(audit);
    const stderr = await spawnGuest(session, ['-restore', join(store, saved.snapshot)]);
    const refused = await restored(run, audit, base, saved.generation, stderr);
    if (refused) throw new Error(refused);
    await consumed(store, saved);
    run.initialized = saved.initialize;
    return true;
  };
  // agy in a Layer: restored where a snapshot is (true), cold otherwise. Short of a cancel, a snapshot that cannot be restored
  // is let go: its Layer, if it started, ended, the whole store made anew (snapshot, `saved.json`, generation record, key), and
  // agy started cold as it would without one.
  const boot = async () => {
    // The artifact each Layer is started from, read anew each time (the file at the path may have been replaced since the connection
    // began): a snapshot another one dumped is not restored, and the next save records this one (snapshot.mjs suspend).
    run.layerSha256 = await fileDigest(found.path);
    if (saving) try {
      if (await restore()) return true;
    } catch (error) {
      if (run.signal.aborted) throw error;
      console.error(`Antigravity 快照未能恢复，改为冷恢复：${error.message}`);
      if (run.child && run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL');
      await run.settled;
    }
    if (saving) await freshStore(store).catch(error => unsaved(`快照存储出错：${error.message}`));
    await cold();
    return false;
  };
  const cold = async () => {
    await pruneAudits(audits);
    const session = join(audits, new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8));
    await mkdir(session, { mode: 0o700 });
    // Staged outside the guest's home and renamed in, so that nothing the guest left there (a link) is followed.
    const install = async (target, content) => {
      const staged = join(session, 'install');
      await writeFile(staged, content, { mode: 0o600, flag: 'wx' });
      await rename(staged, target);
    };
    await install(join(run.data, 'settings.json'), JSON.stringify({ ...template.settings, ...profile?.settings }));
    const { policy } = layerPolicy({ agy, sha256: await fileDigest(agy), profile, mount: !!run.provider });
    await install(join(session, 'policy.json'), JSON.stringify(policy));
    const stderr = await spawnGuest(session, []);
    if (!saving || await began()) return;
    unsaved(`Layer 不接受存盘参数：${stderr()}`, stderr());
    await run.settled;
    await discardStore(store).catch(error => console.error(`Antigravity 未能清掉不再使用的快照存储：${error.message}`));
    await spawnGuest(session, []);
  };
  // The Layer began the session once its state directory is there; one that exits leaving none refused it before it began.
  const began = async () => {
    let exited = false;
    run.closed.then(() => { exited = true; });
    for (;;) {
      if (existsSync(run.state)) return true;
      if (exited) return false;
      await delay(20, undefined, { signal: run.signal });
    }
  };
  run.restored = await boot();
  // Saved while the connection rests, brought back by its next request (friend-runtime.mjs openRun).
  if (saving) Object.assign(run, { park: () => suspend(run, store), wake: boot });
}
