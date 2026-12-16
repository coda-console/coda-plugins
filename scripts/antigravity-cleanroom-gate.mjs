#!/usr/bin/env node
// The Antigravity clean room's release gate, run by hand on a Mac with Apple Silicon (HVF) before a release, never in CI: the
// acceptance of test/plugins/antigravity/cleanroom-real.test.mjs on this machine's agy and a local `layer`, which, passed, has that
// agy's version and whole-file SHA-256 written to plugins/antigravity/cleanroom-verified.json (to be committed with the release).
// With --bench it then compares the clean room with the existing launch of agy (experiment off) on the same offline fixture.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { asked, versionOf } from '../plugins/antigravity/scripts/agy.mjs';
import { adapter, cleaned, ENTRY, fakeCore, fakeModel, initialize, layerGroups, prompt, reapLayers, registerLayers, SEALED_ENTRY, sessionNew } from '../test/plugins/antigravity/cleanroom-real-fixture.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MANIFEST = join(ROOT, 'plugins/antigravity/cleanroom-verified.json');
const TEST = 'test/plugins/antigravity/cleanroom-real.test.mjs';
const USAGE = `用法：node scripts/antigravity-cleanroom-gate.mjs --layer <layer> [--agy <agy>] [--bench [--rounds 5] [--concurrency 4] [--json <文件>]]
  --layer 本机用 hvexperiment 构建、ad hoc 签名并带 Hypervisor 声明的 layer
  --agy   要验证的 agy，默认 ~/.local/bin/agy
  --bench 通过后再在同一夹具下对照净室与现有启动方式`;

const { values } = parseArgs({ options: { layer: { type: 'string' }, agy: { type: 'string' }, bench: { type: 'boolean' },
  rounds: { type: 'string', default: '5' }, concurrency: { type: 'string', default: '4' }, json: { type: 'string' }, help: { type: 'boolean' } } });
if (values.help || !values.layer) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 2);
}
if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('净室门禁只能在有 HVF 的 Apple Silicon Mac 上跑');
const layer = await realpath(values.layer), source = await realpath(values.agy ?? join(homedir(), '.local/bin/agy'));
// What the settings expect of the layer: the launcher starts none it does not hold the whole-file SHA-256 of.
const layerSha256 = createHash('sha256').update(await readFile(layer)).digest('hex');

async function gate() {
  const copied = spawnSync('/bin/cp', ['-p', source, agy], { encoding: 'utf8' });
  if (copied.status !== 0) throw new Error(`复制 ${source} 失败：${copied.stderr}`);
  const signed = spawnSync('/usr/bin/codesign', ['--verify', '--strict', agy], { encoding: 'utf8' });
  if (signed.status !== 0) throw new Error(`${source} 的快照签名无效：${signed.stderr}`);
  const version = versionOf(asked(agy));
  if (!version) throw new Error(`${source} 说不出版本`);
  const hash = createHash('sha256');
  await pipeline(createReadStream(agy), hash);
  const sha256 = hash.digest('hex');
  console.log(`agy ${version}，SHA-256 ${sha256}（${source} 的快照）`);

  // The acceptance, which must have run every test and passed them all: none may be skipped.
  const ran = spawnSync(process.execPath, ['--test', '--test-reporter=tap', TEST], { cwd: ROOT, encoding: 'utf8',
    env: { ...process.env, CODA_TEST_AGY: agy, CODA_TEST_AGY_CLEANROOM_LAYER: layer } });
  process.stdout.write(ran.stdout);
  process.stderr.write(ran.stderr);
  const count = name => Number(new RegExp(`^# ${name} (\\d+)$`, 'm').exec(ran.stdout)?.[1]);
  if (ran.status !== 0 || count('skipped') !== 0 || count('fail') !== 0 || !(count('pass') > 0) || count('pass') !== count('tests'))
    throw new Error(`净室真机验收没有全部通过（退出码 ${ran.status}），不写入清单`);

  const manifest = JSON.parse(await readFile(MANIFEST, 'utf8'));
  manifest.agy = [...manifest.agy.filter(entry => entry.sha256 !== sha256), { version, sha256 }]
    .sort((a, b) => a.version.localeCompare(b.version, 'en', { numeric: true }) || a.sha256.localeCompare(b.sha256));
  await writeFile(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`已写入 plugins/antigravity/cleanroom-verified.json：agy ${version}`);

  if (values.bench) await bench(Number(values.rounds), Number(values.concurrency), { version, sha256 });
}

// `rounds` cycles of each path one at a time, then `rounds` rounds of `width` cycles started together, after one warm-up cycle each.
// Per round, p50 and p95 of each metric over its cycles; reported as the median over the rounds.
async function bench(rounds, width, verified) {
  const root = await realpath(await mkdtemp('/tmp/agy-bench-'));
  let model, core, result;
  // The groups of the Layers the cycles started, to end whatever becomes of the cycles.
  const groups = layerGroups();
  // From its directory on, the fixture is closed and removed however the bench ends; each of these steps is done whichever of them
  // fails, and the bench's own failure (the first of them, otherwise) is the one thrown.
  await cleaned(async () => {
    model = await fakeModel(join(root, 'relay.sock'));
    core = await fakeCore();
    // One plugin state for all cycles, as on a machine: the clean room's digest of agy is cached there.
    const state = join(root, 'state');
    await mkdir(state);
    const paths = {
      cleanroom: { entry: ENTRY, env: { CODA_PLUGIN_SETTINGS: JSON.stringify({ 'antigravity.cleanroom': true,
        'antigravity.cleanroomLayer': layer, 'antigravity.cleanroomLayerSha256': layerSha256,
        'antigravity.cleanroomModelRelay': join(root, 'relay.sock') }) } },
      sealed: { entry: SEALED_ENTRY, env: { FIXTURE_MODEL_URL: model.url } },
    };
    result = { machine: machine(), agy: verified, rounds, width, paths: {} };
    for (const [name, path] of Object.entries(paths)) {
      const one = () => cycle(root, state, core, groups, path);
      await one();
      const report = result.paths[name] = {};
      for (const n of [1, width]) {
        const perRound = [];
        for (let round = 0; round < rounds; round++) {
          // Every cycle of the round ends, cleaned up, before a failure of one fails the bench (and the fixture is closed).
          const settled = await Promise.allSettled(Array.from({ length: n }, one));
          const failed = settled.find(cycle => cycle.status === 'rejected');
          if (failed) throw failed.reason;
          const samples = settled.map(cycle => cycle.value);
          perRound.push(Object.fromEntries(METRICS.map(metric => [metric, { p50: percentile(samples.map(s => s[metric]), 0.5),
            p95: percentile(samples.map(s => s[metric]), 0.95) }])));
        }
        report[`n=${n}`] = Object.fromEntries(METRICS.map(metric => [metric, { p50: median(perRound.map(r => r[metric].p50)),
          p95: median(perRound.map(r => r[metric].p95)) }]));
      }
    }
  }, () => reapLayers(groups), () => model?.close(), () => core?.close(), () => rm(root, { recursive: true, force: true }));
  console.log(JSON.stringify(result, null, 1));
  console.log(table(result));
  if (values.json) await writeFile(values.json, JSON.stringify(result, null, 1) + '\n');
}

const METRICS = ['startupMs', 'firstReplyMs', 'cpuS', 'rssMiB', 'coldMs'];
const median = xs => percentile(xs, 0.5);
// Linear interpolation between the closest ranks.
function percentile(xs, q) {
  const sorted = [...xs].sort((a, b) => a - b), i = (sorted.length - 1) * q, lo = Math.floor(i);
  return sorted[lo] + ((sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (i - lo));
}

// One cycle of a path on its own isolated directory: an adapter (the Core isolated entry, under /usr/bin/time -l) answers initialize
// (startup), opens a session and gives the first chunk of the reply to "reply OK" (first reply), both from its spawn; closed, its
// tree's user plus system CPU and the peak RSS of its largest process. Then a new adapter on the same directory makes a session
// usable again (cold): a new one in the clean room, which resumes none, the same one resumed in the existing launch.
async function cycle(root, state, core, groups, { entry, env }) {
  const directory = await mkdtemp(join(root, 'isolated-'));
  const base = { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: core.url, CODA_PLUGIN_STATE: state, CODA_TOOLS: JSON.stringify({ agy }), ...env };
  const adapters = [];
  const start = options => {
    const one = adapter(base, options);
    adapters.push(one);
    return one;
  };
  // However the cycle went, its adapters have ended and no Layer of theirs is left (an adapter killed leaves its Layer running in a
  // group of its own) before its directory is removed.
  return cleaned(async () => {
    const first = start({ entry, wrap: ['/usr/bin/time', '-l'] });
    const startupMs = answered(await first.request('initialize', initialize)).at;
    const { sessionId } = answered(await first.request('session/new', sessionNew('bench'))).result;
    const before = first.notes.length;
    answered(await first.request('session/prompt', prompt(sessionId, 'reply OK')));
    await registerLayers(groups, directory);
    const firstReplyMs = first.notes.slice(before).find(note => note.message.params?.update?.sessionUpdate === 'agent_message_chunk')?.at;
    const { code, stderr } = await first.close();
    const times = /([\d.]+)\s+real\s+([\d.]+)\s+user\s+([\d.]+)\s+sys/.exec(stderr), rss = /(\d+)\s+maximum resident set size/.exec(stderr);
    if (code !== 0 || !times || !rss || firstReplyMs === undefined) throw new Error(`一轮没有正常结束（退出码 ${code}）：${stderr.slice(-2000)}`);
    const again = start({ entry });
    answered(await again.request('initialize', initialize));
    const coldMs = answered(entry === ENTRY ? await again.request('session/new', sessionNew('bench'))
      : await again.request('session/resume', { sessionId, cwd: '/no-project', mcpServers: [] })).at;
    await registerLayers(groups, directory);
    const cold = await again.close();
    if (cold.code !== 0) throw new Error(`冷恢复的适配器没有正常结束（${cold.code ?? cold.signal}）：${cold.stderr.slice(-2000)}`);
    return { startupMs, firstReplyMs, cpuS: Number(times[2]) + Number(times[3]), rssMiB: Number(rss[1]) / 2 ** 20, coldMs };
  }, () => registerLayers(groups, directory), () => Promise.all(adapters.map(one => one.stop())), () => reapLayers(groups, directory),
  () => rm(directory, { recursive: true, force: true }));
}

function answered(message) {
  if (message.error) throw new Error(JSON.stringify(message.error));
  return message;
}

function machine() {
  const say = (command, args) => {
    const ran = spawnSync(command, args, { encoding: 'utf8' });
    if (ran.status !== 0) throw new Error(`${command} ${args.join(' ')} 失败：${ran.error?.message ?? ran.stderr}`);
    return ran.stdout.trim();
  };
  return { model: say('sysctl', ['-n', 'hw.model']), chip: say('sysctl', ['-n', 'machdep.cpu.brand_string']),
    macos: `${say('sw_vers', ['-productVersion'])} (${say('sw_vers', ['-buildVersion'])})` };
}

function table({ paths, width }) {
  const names = { startupMs: '启动（ms）', firstReplyMs: '首次回复（ms）', cpuS: 'CPU（s）', rssMiB: '峰值 RSS（MiB）', coldMs: '冷恢复（ms）' };
  const cell = (path, n, p, metric) => {
    const value = paths[path][`n=${n}`][metric][p];
    return metric === 'cpuS' ? value.toFixed(2) : Math.round(value).toString();
  };
  const rows = METRICS.map(metric => `| ${names[metric]} | ${['cleanroom', 'sealed'].flatMap(path =>
    [cell(path, 1, 'p50', metric), cell(path, width, 'p50', metric), cell(path, width, 'p95', metric)]).join(' | ')} |`);
  return [`| 指标 | 净室 单路 | 净室 ${width} 路 p50 | 净室 ${width} 路 p95 | 现有 单路 | 现有 ${width} 路 p50 | 现有 ${width} 路 p95 |`,
    '| --- | --: | --: | --: | --: | --: | --: |', ...rows].join('\n');
}

// One snapshot of agy, its signature kept (`cp -p`), in a private directory of its own: its version, its digest, the acceptance and
// the comparison are all of it, and what is listed is it, whatever becomes of `source` meanwhile (an update replacing it in place).
const snapshot = await realpath(await mkdtemp(join(tmpdir(), 'agy-gate-'))), agy = join(snapshot, 'agy');
try {
  await gate();
} finally {
  await rm(snapshot, { recursive: true, force: true });
}
