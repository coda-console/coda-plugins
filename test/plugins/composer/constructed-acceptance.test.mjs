import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { readWorkflow, workflowProblem } from '@coda-console/protocol/workflow';
import { controlUrl, down, prepare, projectCard, resolveCli, sweep, up } from '../../../plugins/composer/scripts/constructed-acceptance.mjs';

const client = 'a'.repeat(40), backend = 'b'.repeat(40);
const url = 'http://192.168.1.8:8080';
const secret = 'Bearer never-save-this';
const cli = String.raw`
import { appendFileSync } from 'node:fs';
const [command, ...args] = process.argv.slice(2);
const flag = key => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;
const platform = import.meta.filename.split('-').at(-1).split('.')[0];
const config = JSON.parse(process.env.STUB)[platform]?.[command] ?? {};
appendFileSync(process.env.LOG, JSON.stringify({ platform, command, args }) + '\n');
console.error('stderr private-key-data');
const attemptId = flag('--attempt-id');
const receipt = { attemptId, platform, slug: flag('--slug'), udid: flag('--udid'), runDir: '/tmp/test',
  status: command === 'down' ? 'reclaimed' : 'ready', bundleId: 'pub.coda.test', controlUrl: '${url}',
  allowedControls: args.flatMap((a,i) => a === '--allow-control' ? [args[i+1]] : []),
  guide: { appName: '验收 App', key: 'sk-never-save-this' }, token: '${secret}',
  commits: { clientCommit: '${client}', backendSha: '${backend}' }, ...config };
if (!config.emptyStdout) console.log(JSON.stringify(command === 'list' ? config : receipt));
process.exitCode = config.code ?? 0;
`;

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'acceptance-')));
  const state = join(root, 'plugins/composer'), dir = join(state, 'constructed-acceptance');
  const log = join(root, 'calls');
  const clientDir = join(root, 'repos/github.com/coda-console/coda-client'), backendDir = join(clientDir, '../coda');
  mkdirSync(state, { recursive: true });
  for (const platform of ['mac', 'ios', 'network']) {
    const scripts = join(platform === 'network' ? backendDir : clientDir, 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'acceptance-human-' + platform + '.mjs'), cli);
  }
  // Node 24.23+ 的子进程默认继承原生环境，整体替换 process.env 不会传给 CLI。
  const keys = ['CODA_PLUGIN_STATE', 'LOG', 'STUB', 'CODA_ACCEPTANCE_CLIENT_DIR', 'CODA_ACCEPTANCE_BACKEND_DIR',
    'CODA_ACCEPTANCE_MODEL_ENV_FILE', 'PATH', 'OWNER'];
  const before = keys.map(key => [key, process.env[key]]);
  t.after(() => {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  Object.assign(process.env, { CODA_PLUGIN_STATE: state, LOG: log, STUB: '{}' });
  delete process.env.CODA_ACCEPTANCE_CLIENT_DIR;
  delete process.env.CODA_ACCEPTANCE_BACKEND_DIR;
  const mac = { platform: 'mac', itemId: 'm', slug: 'demo', targetLabel: '工作室', deviceGroup: 'device:studio', name: '演示',
    build: { artifact: '/input/with space' }, guidePlan: { landing: '看到会话', action: '点击发送' } };
  const ios = { ...mac, platform: 'ios', itemId: 'i', targetLabel: '测试手机', deviceGroup: 'phone', udid: 'device-1', lanHost: '10.0.0.1' };
  const input = { ownerRunId: 'run', runAttempt: 1, stageId: 'stage',
    heads: [{ repo: 'coda-console/coda-client', sha: client }, { repo: 'coda-console/coda', sha: backend },
      { repo: 'coda-console/coda-plugins', sha: backend }], targets: [mac] };
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const file = () => join(dir, readdirSync(dir).find(name => name.endsWith('.json')));
  return { root, dir, input, mac, ios, clientDir, backendDir, file, read: () => JSON.parse(readFileSync(file(), 'utf8')),
    stub: value => { process.env.STUB = JSON.stringify(value); }, calls, steps: () => calls().map(c => c.platform + ' ' + c.command) };
}

test('prepare 先写私有台账，并发同计划复用，变更保留旧轮次，旧引用不能回收新轮次', async t => {
  const { input, dir, file, read, calls } = fixture(t);
  const [a, b] = await Promise.all([prepare(input), prepare({ ...input, heads: [...input.heads].reverse() })]);
  assert.deepEqual(a, b);
  assert.deepEqual(await prepare({ ...input, runAttempt: 2 }), a);
  assert.deepEqual(read(), a);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(file()).mode & 0o777, 0o600);
  assert.match(a.targets[0].attemptId, /^[a-f0-9-]{36}$/);
  assert.match(a.planDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(a.egress, { allowControl: [], modelEnvConfigured: false });
  input.heads[0].sha = backend;
  assert.deepEqual(await prepare(input), { needsReclaim: true, previous: a });
  assert.deepEqual(read(), a);
  assert.deepEqual(calls(), []);
  await down(a);
  const next = await prepare(input);
  assert.notEqual(next.planDigest, a.planDigest);
  await assert.rejects(down(a), /轮次/);
  assert.deepEqual(read(), next);
});

test('出口严格限定有端口的私网 HTTP，计划拒收脏提交和敏感文案', async t => {
  const { input, dir, mac } = fixture(t);
  for (const host of ['localhost', '127.20.1.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '[::1]', '[fc00::1]', '[fdff::1]']) {
    assert.equal(controlUrl('http://' + host + ':80'), 'http://' + host + ':80');
  }
  for (const addr of ['https://localhost:90', 'http://10.0.0.1', 'http://localhost:0', 'http://localhost:65536',
    'http://100.64.0.1:80', 'http://100.127.255.255:90', 'http://169.254.0.1:80', 'http://[fe80::1]:90', 'http://[fc::1]:90', 'http://8.8.8.8:90',
    'http://127.1:90', 'http://u@localhost:80', url + '/', url + '?x', url + '#y', 'http://172.32.0.1:80']) {
    await assert.rejects(prepare({ ...input, egress: { allowControl: [addr] } }), /私网/);
  }
  for (const sha of [client + '-dirty', client.slice(1), client.toUpperCase(), null]) {
    await assert.rejects(prepare({ ...input, heads: [{ repo: 'coda-console/coda-client', sha }] }));
  }
  for (const name of [secret, 'API_KEY=value', 'OPENAI_API_KEY=value', 'KEY=value', 'token: abc', '-----BEGIN PRIVATE KEY-----',
    '-----BEGIN RSA PRIVATE KEY-----', 'sk-secret-key-data']) {
    await assert.rejects(prepare({ ...input, targets: [{ ...mac, name }] }));
  }
  assert.deepEqual(readdirSync(dir), []);
});

test('验收步骤可以说明 API key 用法，构建路径可以含 api-key', async t => {
  const { input, mac, calls } = fixture(t);
  mac.guidePlan.action = '打开设置填写 API key 后保存';
  mac.build.artifact = '/input/api-key/demo';
  delete mac.deviceGroup;
  const ref = await prepare(input);
  assert.equal(ref.targets[0].deviceGroup, null);
  await up(ref);
  assert.ok(calls()[0].args.includes(mac.build.artifact));
  assert.match((await projectCard(ref)).markdown, /打开设置填写 API key 后保存/);
});

test('iOS 转发器与临时控制面分别限制监听地址', async t => {
  const { input, ios } = fixture(t);
  const shared = ['10.0.0.1', '172.16.0.1', '192.168.1.1', 'fc00::1', 'fdff::1'];
  const lanOnly = ['169.254.1.1', '100.64.0.1', '100.127.255.255', 'fe80::1', 'febf::1', '[fe80::1]'];
  const loopback = ['127.0.0.2', '::1'];
  const neither = ['localhost', '100.128.0.1', 'fec0::1', '8.8.8.8', 'fe80::1%en0'];
  const lan = lanHost => prepare({ ...input, targets: [{ ...ios, lanHost }] });
  const network = host => prepare({ ...input, network: { host } });
  for (const host of [...shared, ...lanOnly]) await down(await lan(host));
  for (const host of [...shared, ...loopback]) await down(await network(host));
  for (const host of [...loopback, ...neither]) await assert.rejects(lan(host), /局域网/);
  for (const host of [...lanOnly, ...neither]) await assert.rejects(network(host), /临时网络/);
});

test('CLI 与 API 共用台账，远端 Mac 严核提交，卡片只列装入的仓与公开字段', async t => {
  const { input, mac, calls, read, file } = fixture(t);
  Object.assign(mac, { sshHost: 'alice@studio', remoteNode: '/opt/bin/node', apiKey: secret });
  const run = (cmd, ref) => JSON.parse(execFileSync(process.execPath, ['plugins/composer/scripts/constructed-acceptance.mjs', cmd, JSON.stringify(ref)]));
  const ref = run('prepare', input);
  await assert.rejects(projectCard(ref));
  const ledger = run('up', ref);
  const card = await projectCard(ref);
  assert.deepEqual(read(), ledger);
  assert.deepEqual(card.installed, ledger.heads.filter(h => !h.repo.endsWith('plugins')));
  assert.match(card.markdown, /在 工作室 打开 \*\*验收 App\*\* → 看到会话 → 点击发送/);
  assert.match(card.markdown, /临时控制面：关闭 \/ 模型出口：关闭/);
  assert.doesNotMatch(JSON.stringify([card, ledger]), /never-save|private-key-data|lane-enter/);
  const name = file();
  assert.equal((await down(ref)).complete, true);
  assert.equal(existsSync(name), false);
  for (const { args } of calls()) {
    for (const expected of ['--json', '--ssh-host', 'alice@studio', '--remote-node', '/opt/bin/node', '--slug', 'demo', ref.targets[0].attemptId]) assert.ok(args.includes(expected));
    assert.ok(!args.includes('--allow-control') && !args.includes('--model-env-file'));
  }
  assert.ok(calls()[0].args.includes('/input/with space'));
});

test('拒收错轮、错平台、未就绪、无定位信息、脏提交或提交不符，逐次回滚', async t => {
  const { input, stub, steps } = fixture(t);
  for (const bad of [{ attemptId: randomUUID() }, { platform: 'ios' }, { status: 'stopped' }, { bundleId: null }, { runDir: '' },
    { commits: null }, { commits: { clientCommit: null, backendSha: backend } }, { commits: { clientCommit: client + '-dirty', backendSha: backend } },
    { commits: { clientCommit: backend, backendSha: backend } }, { commits: { clientCommit: client, backendSha: client } }]) {
    stub({ mac: { up: bad } });
    await assert.rejects(up(await prepare(input)));
    assert.deepEqual(steps().slice(-2), ['mac up', 'mac down']);
  }
});

test('丢回执先 list，有登记就 verify，未登记才起；重复进入验证已就绪目标', async t => {
  const { input, ios, file, stub, steps } = fixture(t);
  const ref = await prepare({ ...input, targets: [...input.targets, ios] });
  for (const target of ref.targets) target.state = 'starting';
  writeFileSync(file(), JSON.stringify(ref));
  const [m, i] = ref.targets;
  stub({ mac: { list: [{ key: 'old', error: '损坏' }, m], verify: { attemptId: m.attemptId } },
    ios: { list: [{ key: 'other__demo', error: '损坏' }, { slug: 'old', udid: i.udid, error: '损坏' }], verify: { attemptId: i.attemptId } } });
  await up(ref);
  await up(ref);
  assert.deepEqual(steps(), ['mac list', 'mac verify', 'ios list', 'ios up', 'mac verify', 'ios verify']);
});

test('恢复时按登记键、设备与 slug 或本轮 attemptId 拦截相关坏行', async t => {
  const { input, mac, ios, file, stub, steps } = fixture(t);
  for (const [target, row] of [[mac, { key: mac.slug }], [ios, { key: 'DEVICE-1__demo' }],
    [ios, { slug: ios.slug, udid: ios.udid }], [mac, null]]) {
    const ref = await prepare({ ...input, targets: [target] });
    ref.targets[0].state = 'starting';
    writeFileSync(file(), JSON.stringify(ref));
    stub({ [target.platform]: { list: [{ error: '损坏', ...(row ?? { attemptId: ref.targets[0].attemptId }) }] } });
    await assert.rejects(up(ref), /无法确认已登记的实例/);
    assert.deepEqual(steps().slice(-2), [target.platform + ' list', target.platform + ' down']);
  }
});

test('iOS up 非零且无 stdout，定向回滚保留待卸载台账，未点名设备组时补卸载不取锁', async t => {
  const { input, ios, file, stub, calls, read, steps } = fixture(t);
  const ref = await prepare({ ...input, targets: [{ ...ios, deviceGroup: null }] });
  const name = file(), { attemptId } = ref.targets[0];
  stub({ ios: { up: { code: 1, emptyStdout: true }, down: { code: 1, status: 'pending_uninstall' } } });
  await assert.rejects(up(ref), /未返回有效回执/);
  assert.deepEqual(steps(), ['ios up', 'ios down']);
  const { args } = calls()[1];
  assert.equal(args[args.indexOf('--attempt-id') + 1], attemptId);
  const pending = read().targets[0];
  assert.equal(pending.state, 'pending_uninstall');
  assert.ok(pending.retryCommand.includes(attemptId));
  stub({});
  await sweep({ acquireDeviceLock: () => assert.fail('不应取锁') });
  assert.deepEqual(steps(), ['ios up', 'ios down', 'ios down']);
  assert.equal(existsSync(name), false);
});

test('临时网络先起，仅传给依赖目标；iOS 非零待卸载仍停网，补卸载重取原设备锁', async t => {
  const { input, mac, ios, calls, steps, read, file, stub } = fixture(t);
  process.env.CODA_ACCEPTANCE_MODEL_ENV_FILE = '/private/model.env';
  const ref = await prepare({ ...input, targets: [mac, ios], network: { host: '192.168.1.8', targetIds: ['i'] },
    egress: { modelEnvConfigured: true, modelEnv: { API_KEY: secret } } });
  const name = file();
  await up(ref);
  assert.deepEqual(steps(), ['network up', 'mac up', 'ios up']);
  assert.ok(!calls()[1].args.includes(url));
  assert.ok(calls()[2].args.includes(url) && calls()[2].args.includes('--allow-control'));
  assert.ok(calls()[1].args.includes('/private/model.env'));
  assert.match((await projectCard(ref)).markdown, /临时控制面：开启 \/ 模型出口：开启/);
  stub({ ios: { down: { status: 'pending_uninstall', code: 1 } } });
  assert.equal((await down(ref)).complete, false);
  assert.deepEqual(steps().slice(-3), ['mac down', 'ios down', 'network down']);
  assert.ok(calls().at(-1).args.includes(ref.network.attemptId));
  const pending = read().targets[1];
  assert.equal(pending.state, 'pending_uninstall');
  assert.deepEqual(pending.retryCommand.slice(2), ['down', ...calls()[4].args]);
  assert.ok(pending.retryCommand.includes('device-1') && pending.retryCommand.includes(ref.targets[1].attemptId));
  assert.doesNotMatch(JSON.stringify(read()), /never-save|model\.env|private-key-data/);
  stub({});
  const events = [];
  await sweep({ checkRunState: () => 'running', acquireDeviceLock: async (group, run) => {
    events.push([group, calls().length]);
    try { return await run(); } finally { events.push(['release', calls().length]); }
  } });
  assert.deepEqual(events, [['phone', 6], ['release', 7]]);
  assert.equal(steps().at(-1), 'ios down');
  assert.equal(existsSync(name), false);
});

test('坏网络回执在起 App 前拦截并停网', async t => {
  const { input, steps, stub } = fixture(t);
  for (const bad of [{ attemptId: randomUUID() }, { controlUrl: 'http://100.64.1.1:80' }, { status: 'failed' }]) {
    stub({ network: { up: bad } });
    await assert.rejects(up(await prepare({ ...input, network: { host: '10.0.0.1' } })));
    assert.deepEqual(steps().slice(-2), ['network up', 'network down']);
  }
});

test('部分启动失败立即定向回收，某台回收失败仍继续并停网，重试只碰未结案项', async t => {
  const { input, mac, ios, steps, stub, read } = fixture(t);
  const ref = await prepare({ ...input, targets: [mac, ios], network: { host: '192.168.1.8' } });
  const pending = { code: 1, status: 'pending_uninstall' };
  stub({ ios: { up: pending, down: pending }, mac: { down: { code: 1 } } });
  await assert.rejects(up(ref));
  assert.deepEqual(steps(), ['network up', 'mac up', 'ios up', 'mac down', 'ios down', 'network down']);
  assert.deepEqual(read().targets.map(t => t.state), ['failed', 'pending_uninstall']);
  const currentAttemptId = randomUUID();
  stub({ mac: { down: { status: 'replaced_by_other', currentAttemptId } }, ios: { down: { status: 'already_absent' } } });
  const recovered = await down(ref, { retryPending: false });
  assert.equal(recovered.complete, false);
  assert.deepEqual(steps().slice(6), ['mac down'], '失败边界只补收未确认的目标');
  assert.deepEqual(read().targets.map(t => t.state), ['replaced_by_other', 'pending_uninstall']);
  const result = await down(ref);
  assert.equal(result.complete, true);
  assert.equal(result.targets[0].lastReclaim.currentAttemptId, currentAttemptId);
  assert.deepEqual(steps().slice(6), ['mac down', 'ios down']);
});

test('旧尝试不碰新实例，接管须同时证明两轮身份', async t => {
  const { input, stub, calls, steps } = fixture(t);
  const ref = await prepare(input), old = ref.targets[0].attemptId, current = randomUUID();
  await up(ref);
  for (const result of [{ currentAttemptId: old }, { currentAttemptId: 'bad' }, { attemptId: current, currentAttemptId: old }, { currentAttemptId: current }]) {
    stub({ mac: { down: { status: 'replaced_by_other', ...result } } });
    assert.equal((await down(ref)).complete, result.currentAttemptId === current);
    assert.ok(calls().at(-1).args.includes(old) && !calls().at(-1).args.includes(current));
  }
  assert.deepEqual(steps(), ['mac up', 'mac down', 'mac down', 'mac down', 'mac down']);
});

test('sweep 仅清理明确终态，跳过运行中、未知和查询异常，遍历全部台账', async t => {
  const { input, dir, steps } = fixture(t);
  const states = ['running', 'unknown', 'error', 'succeeded', 'failed', 'cancelled'];
  for (const ownerRunId of states) await up(await prepare({ ...input, ownerRunId }));
  const checked = [];
  await sweep({ checkRunState: run => {
    checked.push(run);
    if (run === 'error') throw new Error();
    return run;
  } });
  assert.deepEqual(checked.sort(), states.sort());
  assert.deepEqual(steps().slice(6), ['mac down', 'mac down', 'mac down']);
  assert.deepEqual(readdirSync(dir).map(f => JSON.parse(readFileSync(join(dir, f))).ownerRunId).sort(), ['error', 'running', 'unknown']);
});

test('CLI 仅来自可信托管仓或显式目录，拒绝链接逃逸、工作树与非普通文件', t => {
  const { root, clientDir, backendDir } = fixture(t);
  const script = resolveCli('mac');
  assert.equal(script, join(clientDir, 'scripts/acceptance-human-mac.mjs'));
  assert.equal(resolveCli('network'), join(backendDir, 'scripts/acceptance-human-network.mjs'));
  process.env.CODA_PLUGIN_STATE = root;
  assert.throws(() => resolveCli('mac'));
  process.env.CODA_ACCEPTANCE_CLIENT_DIR = clientDir;
  assert.equal(resolveCli('mac'), script);
  rmSync(script);
  symlinkSync(import.meta.filename, script);
  assert.throws(() => resolveCli('mac'));
  rmSync(script);
  mkdirSync(script);
  assert.throws(() => resolveCli('mac'));
  const tree = join(root, 'worktrees', 'project');
  mkdirSync(join(tree, 'scripts'), { recursive: true });
  writeFileSync(join(tree, 'scripts/acceptance-human-mac.mjs'), cli);
  process.env.CODA_ACCEPTANCE_CLIENT_DIR = tree;
  assert.throws(() => resolveCli('mac'));
});

test('Mac 模板不能拿期望的 SHA 冒充实际构建提交', async t => {
  const { input, mac, calls } = fixture(t);
  mac.build.templateApp = '/input/template.app';
  await assert.rejects(prepare(input), /缺少构建提交/);
  mac.build.clientCommit = backend;
  await assert.rejects(prepare(input), /冻结提交/);
  mac.build.clientCommit = client;
  await up(await prepare(input));
  const { args } = calls()[0];
  assert.equal(args[args.indexOf('--client-commit') + 1], client);
});

test('定时入口通过 coda self run 查询本机原运行，错位回执不清理', async t => {
  const { input, root, calls, file } = fixture(t);
  const ref = await prepare(input);
  await up(ref);
  const name = file();
  writeFileSync(join(root, 'coda'), '#!/usr/bin/env node\n' + String.raw`
    const [command, action, input] = process.argv.slice(2);
    if (command !== 'self' || action !== 'run' || JSON.parse(input).run !== 'run') process.exit(1);
    console.log(JSON.stringify({ id: process.env.OWNER, local: true, state: 'succeeded' }));
  `, { mode: 0o700 });
  process.env.PATH = root + ':' + process.env.PATH;
  const clean = () => execFileSync(process.execPath, ['plugins/review/scripts/constructed-acceptance.mjs', 'sweep']);
  process.env.OWNER = 'another';
  clean();
  assert.equal(calls().length, 1);
  process.env.OWNER = ref.ownerRunId;
  clean();
  assert.equal(existsSync(name), false);
  assert.equal(calls().at(-1).command, 'down');
});

// 定时清理不属于任何仓：宿主在这次运行自己的空目录里跑它，coda/workflow-run@2 的记录里没有 project。
for (const plugin of ['composer', 'review']) test(`${plugin} 的定时清理在没有仓的机器根里照常认出托管 CLI、问到原运行并回收；该拒绝的位置照样拒绝`, async t => {
  const { input, root, calls, file, clientDir } = fixture(t);
  await up(await prepare(input));
  const name = file(), state = join(root, 'plugins', plugin);
  if (plugin === 'review') { mkdirSync(state); execFileSync('cp', ['-R', join(root, 'plugins/composer/constructed-acceptance'), state]); }
  const ledger = join(state, 'constructed-acceptance', name.split('/').at(-1)), work = join(root, 'workflow-jobs', 'job-1', 'workspace-1');
  mkdirSync(work, { recursive: true });
  writeFileSync(join(root, 'coda'), '#!/usr/bin/env node\n' + String.raw`
    const { run } = JSON.parse(process.argv[4]);
    console.log(JSON.stringify({ id: run, local: true, project: null, plugin: 'composer', workflow: 'deliver', state: process.env.OWNER, spec: { workflow: 'deliver', plugin: 'composer' }, status: { state: process.env.OWNER } }));
  `, { mode: 0o700 });
  const script = new URL(`../../../plugins/${plugin}/scripts/constructed-acceptance.mjs`, import.meta.url);
  const clean = (owner, cwd = work) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(script), 'sweep'], { cwd, encoding: 'utf8',
    env: { ...process.env, CODA_PLUGIN_STATE: state, OWNER: owner, PATH: `${root}:${process.env.PATH}` } }));
  assert.deepEqual(clean('running'), []);
  assert.deepEqual([calls().length, existsSync(ledger)], [1, true], '原运行还没结束就不动');
  // 当前目录是托管仓或它的上级时，CLI 不可信：不回收，台账留着下次再来。
  for (const cwd of [clientDir, join(root, 'repos'), root]) assert.deepEqual([clean('succeeded', cwd).length, calls().length, existsSync(ledger)], [1, 1, true], cwd);
  const [{ complete }] = clean('succeeded');
  assert.deepEqual([complete, calls().at(-1).command, existsSync(ledger)], [true, 'down', false]);
});

test('两条定时清理都是不带仓的运行：没有 coda:scope，周期不变，步骤不检出', async () => {
  for (const [plugin, name] of [['composer', 'clean-acceptance'], ['review', 'review-clean-acceptance']]) {
    const xml = readFileSync(new URL(`../../../plugins/${plugin}/.coda/workflows/${name}.bpmn`, import.meta.url), 'utf8');
    assert.equal(await workflowProblem(xml, name), null, name);
    assert.doesNotMatch(xml, /coda:scope/);
    const nodes = (await readWorkflow(xml, name)).root.rootElements.find(e => e.$type === 'bpmn:Process').flowElements;
    assert.equal(nodes.find(e => e.$type === 'bpmn:StartEvent').eventDefinitions[0].timeCycle.body, 'R/PT30M');
    assert.deepEqual(nodes.filter(e => e.$type === 'bpmn:ScriptTask').map(e => e.checkout), ['false']);
    // 加回去就过不了方言。
    assert.match(await workflowProblem(xml.replace('<startEvent id="due" name="到点">', '<startEvent id="due" name="到点" coda:scope="machine">'), name), /scope/);
  }
});
