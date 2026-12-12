// The 测试机 plugin's scripts, run as Coda runs them (plugins/testbed/README.md): its resources over the devices registered here
// and their groups, the steps of use-testbed that find a device and put its black screen up, its command testbed-sim (used on its own,
// or handed to by the host plugin's host-sim through the optional record host/kind@1) and the step of run-on-device. The flow around them is Coda's engine's to run.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { pluginDir } from '../plugin.mjs';
import { barePath, manifest, pluginEnv, run } from '../command.mjs';
import { resourceRecords } from '../../helpers/resources.mjs';

const dir = pluginDir('testbed');
const phone = { id: 'iphone-testbed', name: 'iPhone13pm', udid: 'TEST-IPHONE', note: '登录着用户的 Apple 账号：不碰钱包与支付。' };
function temporary(t) {
  const path = mkdtempSync(join(tmpdir(), 'testbed-plugin-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
// The plugin's state with these devices registered.
function registered(t, devices) {
  const state = temporary(t);
  if (devices) writeFileSync(join(state, 'devices.json'), typeof devices === 'string' ? devices : JSON.stringify(devices));
  return state;
}
// The environment of a command of a plugin's, without what would say a device is held here: the tests may run inside one.
const env = (extra = {}, id = 'testbed') => {
  const base = pluginEnv(id, { CODA_NODE: process.execPath, ...extra });
  for (const name of ['HOST_SIM_LEASE', 'HOST_SIM_DEVICES', 'CODA_GROUPS', 'CODA_THREAD_ID']) if (!(name in extra)) delete base[name];
  return base;
};
// A step's script (scripts/<name>.mjs), its outputs in GITHUB_OUTPUT.
async function step(t, name, extra) {
  const output = join(temporary(t), 'output');
  writeFileSync(output, '');
  const ended = await run(`node "$CODA_PLUGIN_PATH/scripts/${name}.mjs"`, env({ GITHUB_OUTPUT: output, ...extra }));
  return { ...ended, outputs: readFileSync(output, 'utf8') };
}

test('the resources are each device registered here, who uses it, who borrowed it and who waits; none registered, nothing', async t => {
  const state = registered(t, [phone, { id: 'ipad-testbed', name: 'iPad Air', udid: 'B' }]);
  const now = Date.UTC(2026, 9, 13, 12), ago = minutes => now - minutes * 60_000;
  const one = (runId, title, thread, since, more = {}) => ({ runId, workflow: 'w', title, status: null, threadId: 't', thread, since, ...more });
  const groups = [{ name: 'device:iphone-testbed', occupied: 1, queue: [one('r4', null, '另一个会话', ago(3), { capacity: 1 })],
    holders: [one('r5', 'iphone-testbed：xcrun devicectl', '会话甲', ago(0), { borrowed: true, leaving: false }), one('r3', 'iphone-testbed：看首页', '会话甲', ago(12), { borrowed: false, leaving: false })] },
  { name: 'host', occupied: 1, holders: [one('r1', 'testflight', null, ago(75), { borrowed: false, leaving: false })], queue: [] }];
  // Nothing of the machine is on the PATH or in the home directory but this Node.
  const bare = temporary(t), node = await barePath(bare);
  const read = async state => {
    const [{ key, spec }, ...more] = await resourceRecords(dir, { env: env({ CODA_PLUGIN_STATE: state, CODA_GROUPS_STATE: JSON.stringify({ now, groups }), PATH: node, HOME: bare }) });
    assert.deepEqual([key, spec.type, spec.title, more.length], ['devices', 'devices', '测试机', 0]);
    return spec.resources;
  };
  const [iphone, ipad] = await read(state);
  assert.deepEqual([iphone.name, ipad.name], ['iPhone13pm · iphone-testbed', 'iPad Air · ipad-testbed']);
  // The use that holds it first, what a session borrowed it for after.
  assert.deepEqual(iphone.values.map(i => [i.label, i.value]), [['iphone-testbed：看首页 · 会话甲', '使用中 12 分钟'],
    ['iphone-testbed：xcrun devicectl · 会话甲', '会话借用 不到 1 分钟'], ['w · 另一个会话', '排第 1 位，等了 3 分钟']]);
  assert.deepEqual([ipad.values, ipad.buttons], [[{ value: '空闲' }], []]);
  assert.deepEqual(await read(registered(t)), []);
  // A registration that cannot be read fails the command, saying why (without the path of the file), also after one that was read:
  // the record Coda has stays.
  const damaged = registered(t, [phone]);
  assert.equal((await read(damaged)).length, 1);
  writeFileSync(join(damaged, 'devices.json'), '{ not json');
  const failed = (state, message) => assert.rejects(read(state), { message });
  await failed(damaged, /^读不了设备登记 devices\.json：/);
  await failed(registered(t, '{ not json'), /^读不了设备登记 devices\.json：/);
  await failed(registered(t, [phone, { ...phone, id: 'iphone-b' }]), '设备登记 devices.json 里 udid 重复：TEST-IPHONE');
});

test('找测试机 gives the registered device\'s name, UDID and note; one not registered fails, saying which are', async t => {
  const state = registered(t, [phone]);
  const found = await step(t, 'device', { CODA_PLUGIN_STATE: state, DEVICE: phone.id });
  assert.equal(found.code, 0);
  assert.equal(found.outputs, `id=${phone.id}\ngroup=device:${phone.id}\nname=${phone.name}\nudid=${phone.udid}\npersonal=false\nplatform=ios\nadb=\nsshHost=\nnote<<CODA_NOTE\n${phone.note}\nCODA_NOTE\n`);
  // A pool's group is resolved whole: `device:<设备名>` is the device, any other group is no device.
  const pooled = await step(t, 'device', { CODA_PLUGIN_STATE: state, DEVICE: '', HELD: `device:${phone.id}` });
  assert.deepEqual([pooled.code, pooled.outputs], [0, found.outputs]);
  const other = await step(t, 'device', { CODA_PLUGIN_STATE: state, DEVICE: '', HELD: `other:device:${phone.id}` });
  assert.equal(other.code, 1); assert.match(other.stderr, /排到的组 other:device:iphone-testbed 不是测试机/);
  const personal = await step(t, 'device', { CODA_PLUGIN_STATE: registered(t, [{ ...phone, personal: true }]), DEVICE: phone.id });
  assert.equal(personal.code, 0, personal.stderr);
  assert.equal(personal.outputs, found.outputs.replace('personal=false', 'personal=true'));
  const tools = temporary(t);
  writeFileSync(join(tools, 'coda'), '#!/bin/sh\n[ "$1" = resources ] && [ "$2" = group-owner ] || exit 9\nprintf \'null\\n\'\n', { mode: 0o755 });
  const queryPath = `${tools}:${process.env.PATH}`;
  const missing = await step(t, 'device', { CODA_PLUGIN_STATE: state, DEVICE: 'ipad-testbed', PATH: queryPath });
  assert.equal(missing.code, 1); assert.match(missing.stderr, /没有这台测试机 ipad-testbed.*本地可用：iphone-testbed/);
  const none = await step(t, 'device', { CODA_PLUGIN_STATE: registered(t), DEVICE: phone.id, PATH: queryPath });
  assert.equal(none.code, 1); assert.match(none.stderr, /没有这台测试机 iphone-testbed.*本地可用：无/);
  const list = await step(t, 'device', { CODA_PLUGIN_STATE: registered(t, '{}'), DEVICE: phone.id });
  assert.equal(list.code, 1); assert.match(list.stderr, /须为设备数组/);
  // One device under two names would be held by two groups at once: the registration is refused whichever is asked for.
  const twice = registered(t, [phone, { ...phone, id: 'iphone-b' }]);
  for (const name of [phone.id, 'iphone-b']) {
    const found = await step(t, 'device', { CODA_PLUGIN_STATE: twice, DEVICE: name });
    assert.equal(found.code, 1); assert.match(found.stderr, /udid 重复：TEST-IPHONE/);
  }
  const named = await step(t, 'device', { CODA_PLUGIN_STATE: registered(t, [phone, { ...phone, udid: 'OTHER' }]), DEVICE: phone.id });
  assert.equal(named.code, 1); assert.match(named.stderr, /id 重复：iphone-testbed/);
  const emptyUdid = await step(t, 'device', { CODA_PLUGIN_STATE: registered(t, [{ ...phone, udid: '' }]), DEVICE: phone.id });
  assert.equal(emptyUdid.code, 1); assert.match(emptyUdid.stderr, /须有非空 udid/);
  const otherId = 'iPhone_测试机';
  const unrestricted = await step(t, 'device', { CODA_PLUGIN_STATE: registered(t, [{ ...phone, id: otherId }]), DEVICE: otherId });
  assert.equal(unrestricted.code, 0, unrestricted.stderr);
});

test('切黑屏 launches the black screen app over devicectl, or runs the device\'s own line from the setting, its UDID in UDID', async t => {
  const tools = temporary(t);
  writeFileSync(join(tools, 'xcrun'), '#!/bin/sh\necho "xcrun $*"\nexit 3\n', { mode: 0o755 });
  const black = extra => step(t, 'blackscreen', { CODA_PLUGIN_STATE: registered(t), DEVICE: phone.id, UDID: phone.udid, ...extra,
    PATH: `${tools}:${process.env.PATH}` });
  const launched = await black({});
  assert.equal(launched.code, 3);
  assert.match(launched.stdout, /xcrun devicectl device process launch --terminate-existing --device TEST-IPHONE com\.leavan\.blackscreen/);
  const own = await black({ COMMANDS: JSON.stringify({ [phone.id]: 'echo "own $UDID"', other: 'exit 9' }) });
  assert.deepEqual([own.code, own.stdout], [0, '切黑屏：echo "own $UDID"\nown TEST-IPHONE\n']);
});

test('the black screen build goes straight to building, needing no host-sim: here it stops at the provisioning profile, there being none', async t => {
  const tools = temporary(t);
  assert.doesNotMatch(readFileSync(join(dir, 'blackscreen/build.sh'), 'utf8'), /host-sim|run-held/);
  const built = await run('sh "$CODA_PLUGIN_PATH/blackscreen/build.sh" out profile', env({ CODA_THREAD_ID: 'thread', HOME: tools, PATH: process.env.PATH }));
  assert.equal(built.code, 1); assert.match(built.stderr, /找不到描述文件：profile/);
});

// The testbed's own command, as Coda puts the commands of the plugins on the PATH: the manifest's line run as the testbed, no other plugin about.
const testbedSim = manifest('testbed').contributes.commands.find(c => c.name === 'testbed-sim');
function sim(args, extra) {
  return run(`${testbedSim.command} ${args}`, env(extra));
}
// The same as the host plugin's host-sim hands a device kind to it, when that plugin is installed: the command found on the PATH.
const hostCommand = manifest('host').contributes.commands.find(c => c.name === 'host-sim').command;
function hostSim(args, extra) {
  // Both in the testbed's state, which the test removes: the shim on the PATH, and the host plugin's own state with its kinds.json.
  const state = extra.CODA_PLUGIN_STATE, tools = join(state, 'bin'), kindsState = join(state, 'host');
  mkdirSync(tools, { recursive: true }); mkdirSync(kindsState, { recursive: true });
  writeFileSync(join(tools, testbedSim.name), `#!/bin/sh\nexport CODA_NODE="${process.execPath}" CODA_PLUGIN_PATH="${dir}" CODA_PLUGIN_STATE="${state}"\nexec sh -c '${testbedSim.command} "$@"' testbed-sim "$@"\n`, { mode: 0o755 });
  writeFileSync(join(kindsState, 'kinds.json'), JSON.stringify([{ plugin: 'testbed', command: testbedSim.name }]));
  return run(`${hostCommand} ${args}`, env({ ...extra, CODA_PLUGIN_STATE: kindsState, PATH: `${tools}:${extra.PATH ?? process.env.PATH}` }, 'host'));
}

test('a session\'s testbed-sim for a device hands the command to run-on-device with what to run, where and with what', async t => {
  const state = registered(t, [phone]);
  const tools = temporary(t), log = join(tools, 'coda.log');
  // coda, standing in for Coda's: what it was asked, and the command the spec says, as run-on-device would read it.
  writeFileSync(join(tools, 'coda'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\ncp "\${3#spec=}" "${tools}/spec.json"\nexit "\${STATUS:-6}"\n`, { mode: 0o755 });
  const temp = join(tools, 'tmp');
  mkdirSync(temp);
  const asked = await sim(`run --kind ${phone.id} -- xcrun devicectl list`, { CODA_PLUGIN_STATE: state, CODA_THREAD_ID: 'thread', HOST_SIM_DEVICES: 'stale', TMPDIR: temp, PATH: `${tools}:${process.env.PATH}` });
  // What coda run says is what testbed-sim says.
  assert.equal(asked.code, 6, asked.stderr);
  const [command, name, spec, device, label] = readFileSync(log, 'utf8').trim().split('\n');
  assert.deepEqual([command, name, device, label], ['run', 'run-on-device', `device=${phone.id}`, 'label=xcrun devicectl list']);
  assert.match(spec, new RegExp(`^spec=${join(temp, 'coda-host-sim')}/`));
  const handed = JSON.parse(readFileSync(join(tools, 'spec.json'), 'utf8'));
  assert.deepEqual([handed.argv, handed.kind, handed.env.HOST_SIM_DEVICES, handed.env.CODA_PLUGIN_PATH], [['xcrun', 'devicectl', 'list'], phone.id, undefined, undefined]);
  assert.equal(handed.env.CODA_THREAD_ID, 'thread');
  // The spec, the session's environment in it, goes once the run is over or never started (the device not lent: 1);
  // coda run letting go (75) leaves the run going on, to read it later.
  const left = async status => {
    const ended = await sim(`run --kind ${phone.id} -- true`, { CODA_PLUGIN_STATE: state, CODA_THREAD_ID: 'thread', STATUS: String(status), TMPDIR: temp, PATH: `${tools}:${process.env.PATH}` });
    assert.equal(ended.code, status);
    return readdirSync(join(temp, 'coda-host-sim'));
  };
  assert.deepEqual([await left(6), await left(1)], [[], []]);
  assert.equal((await left(75)).length, 1);
});

test('inside a command on the device, or a step holding its group, testbed-sim runs at once; elsewhere it says how to get the device', async t => {
  const state = registered(t, [phone]);
  const heldHostSim = (args, extra) => sim(args, { CODA_PLUGIN_STATE: state, ...extra });
  const lease = await heldHostSim(`run --kind ${phone.id} -- sh -c 'echo "$HOST_SIM_LEASE"'`, { CODA_THREAD_ID: 'thread', HOST_SIM_LEASE: `coda-run:${phone.id}` });
  assert.deepEqual([lease.code, lease.stdout], [0, `coda-run:${phone.id}\n`]);
  const group = await heldHostSim(`run --kind ${phone.id} -- sh -c 'echo "$HOST_SIM_LEASE"'`, { CODA_GROUPS: `host device:${phone.id}` });
  assert.deepEqual([group.code, group.stdout], [0, `coda-group:device:${phone.id}\n`]);
  assert.equal((await heldHostSim(`check --kind ${phone.id}`, { HOST_SIM_LEASE: `coda-run:${phone.id}` })).code, 0);
  // Holding another device, or a build slot, is not holding this one.
  const other = await heldHostSim(`check --kind ${phone.id}`, { CODA_THREAD_ID: 'thread', HOST_SIM_LEASE: 'coda-run:ipad-testbed' });
  assert.equal(other.code, 1); assert.match(other.stderr, /^testbed-sim：不在测试机 iphone-testbed 里：先用 testbed-sim run --kind iphone-testbed/);
  const step = await heldHostSim(`run --kind ${phone.id} -- true`, { CODA_GROUPS: 'host' });
  assert.equal(step.code, 1); assert.match(step.stderr, /testbed-sim：这一步没有占着组 device:iphone-testbed：测试机调用能力 use-testbed/);
  const outside = await heldHostSim(`run --kind ${phone.id} -- true`, {});
  assert.equal(outside.code, 1); assert.match(outside.stderr, /只能在 Coda 的会话或流程步骤里用/);
  const usage = await heldHostSim(`--kind ${phone.id}`, { CODA_THREAD_ID: 'thread' });
  assert.equal(usage.code, 2); assert.match(usage.stderr, /testbed-sim：用法：testbed-sim run --kind iphone-testbed/);
  const missing = await heldHostSim(`run --kind ${phone.id}`, { CODA_THREAD_ID: 'thread', HOST_SIM_LEASE: `coda-run:${phone.id}` });
  assert.equal(missing.code, 2); assert.match(missing.stderr, /testbed-sim：用法：testbed-sim run --kind <设备名> -- <命令>/);
});

test('where the host plugin is installed, its host-sim hands a device to testbed-sim whole; the testbed asks nothing of it otherwise', async t => {
  const state = registered(t, [phone]);
  const lease = `coda-run:${phone.id}`;
  const handed = await hostSim(`run --kind ${phone.id} -- sh -c 'echo "$HOST_SIM_LEASE"'`, { CODA_PLUGIN_STATE: state, CODA_THREAD_ID: 'thread', HOST_SIM_LEASE: lease });
  assert.deepEqual([handed.code, handed.stdout], [0, `${lease}\n`]);
  assert.equal((await hostSim(`check --kind ${phone.id}`, { CODA_PLUGIN_STATE: state, HOST_SIM_LEASE: lease })).code, 0);
  // On its own, with nothing of the host plugin on the PATH or in the environment, the same command works.
  const bare = temporary(t), node = await barePath(bare);
  const alone = await sim(`run --kind ${phone.id} -- "${process.execPath}" -p 'process.env.HOST_SIM_LEASE'`, { CODA_PLUGIN_STATE: state, HOST_SIM_LEASE: lease, PATH: node, HOME: bare });
  assert.deepEqual([alone.code, alone.stdout], [0, `${lease}\n`]);
});

test('在测试机上执行 runs the command handed over in the session\'s directory and environment, the device as its own, and says its status', async t => {
  const at = temporary(t), spec = join(at, 'spec.json');
  const handed = (argv, cwd = at) => writeFileSync(spec, JSON.stringify({ argv, cwd, env: { PATH: process.env.PATH, MINE: 'yes' }, kind: phone.id }));
  handed(['sh', '-c', 'echo "lease=$HOST_SIM_LEASE mine=$MINE in=$(basename "$PWD") plugin=${CODA_PLUGIN_PATH:-none}"; exit 7']);
  const state = registered(t, [phone]);
  const ran = await step(t, 'run-on-device', { SPEC: spec, CODA_PLUGIN_STATE: state });
  // The step succeeds whatever the command did: its status goes back to host-sim as the output.
  assert.deepEqual([ran.code, ran.stdout, ran.outputs], [0, `lease=coda-run:${phone.id} mine=yes in=${basename(at)} plugin=none\n`, 'exit_code=7\n']);
  assert.equal(existsSync(spec), false, 'the spec is gone once read');
  handed(['no-such-command-here']);
  const missing = await step(t, 'run-on-device', { SPEC: spec, CODA_PLUGIN_STATE: state });
  assert.deepEqual([missing.code, missing.outputs], [0, 'exit_code=127\n']);
  assert.deepEqual(readdirSync(at), []);
});

test('run-on-device cancelled ends as cancelled, its command stopped with it', async t => {
  const at = temporary(t), spec = join(at, 'spec.json'), output = join(at, 'output');
  writeFileSync(output, '');
  writeFileSync(spec, JSON.stringify({ argv: ['sh', '-c', 'touch started; sleep 60'], cwd: at, env: { PATH: process.env.PATH }, kind: phone.id }));
  const child = spawn(process.execPath, [join(dir, 'scripts/run-on-device.mjs')], { detached: true, env: env({ SPEC: spec, GITHUB_OUTPUT: output, CODA_PLUGIN_STATE: registered(t, [phone]) }) });
  const ended = new Promise(resolve => child.on('close', code => resolve(code)));
  for (let i = 0; i < 500 && !existsSync(join(at, 'started')); i++) await new Promise(resolve => setTimeout(resolve, 10));
  process.kill(-child.pid, 'SIGTERM');
  assert.equal(await ended, 143);
  assert.equal(readFileSync(output, 'utf8'), 'exit_code=143\n');
});

test('the manifest needs no other plugin, names testbed-sim the way in, and offers host/kind@1 as an optional record naming that command', async () => {
  const { contributes, extensionDependencies } = manifest('testbed');
  assert.equal(extensionDependencies, undefined);
  assert.equal(contributes.extensions, undefined);
  assert.ok(!contributes.protocolImplementations.includes('host/kind@1'));
  assert.deepEqual(contributes.optionalProtocolImplementations, ['host/kind@1']);
  assert.match(contributes.instructions, /testbed-sim run --kind <设备名> -- <命令>/);
  assert.doesNotMatch(contributes.instructions, /host-sim/);
  assert.deepEqual(contributes.commands, [{ name: 'testbed-sim', command: '"$CODA_NODE" "$CODA_PLUGIN_PATH/scripts/host-sim.mjs"' }]);
  const { command } = contributes.records.find(record => record.kind === 'host/kind@1');
  const printed = await run(`node "$CODA_PLUGIN_PATH/${command}"`, env());
  assert.equal(printed.code, 0, printed.stderr);
  assert.deepEqual(JSON.parse(printed.stdout), [{ key: 'devices', spec: { command: 'testbed-sim' } }]);
});
