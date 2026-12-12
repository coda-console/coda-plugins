import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { evaluate } from 'feelin';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { readWorkflow } from '@coda-console/protocol/workflow';

test('simple resolves the named device through testbed before holding its group', async () => {
  const xml = readFileSync(new URL('../../../plugins/review/.coda/workflows/simple.bpmn', import.meta.url), 'utf8');
  const { root, problem } = await readWorkflow(xml, 'simple');
  assert.ok(!problem, problem);
  const process = root.rootElements.find(e => e.$type === 'bpmn:Process');
  const elements = process.flowElements.find(e => e.id === 'acceptance').flowElements;
  const resolve = elements.find(e => e.id === 'device-resolve');
  const lock = elements.find(e => e.id === 'device-lock');
  assert.equal(resolve.calledElement, 'resolve-testbed');
  assert.equal(resolve.extensionElements.values.find(v => v.name === 'device').value, '=inputs.device');
  assert.ok(elements.some(e => e.sourceRef === resolve && e.targetRef === lock));
  assert.equal(lock.extensionElements.values.find(v => v.name === 'group').value, '=device-resolve.group');
});

const xml = readFileSync(resolve('plugins/review/.coda/workflows/simple.bpmn'), 'utf8');
const { root } = await readWorkflow(xml, 'simple');
const flow = root.rootElements.find(e => e.$type === 'bpmn:Process');
const nodes = Object.fromEntries(flow.flowElements.flatMap(e => [e, ...e.flowElements ?? []]).map(e => [e.id, e]));
const head = 'a'.repeat(40);
const phone = { platform: 'ios', name: '测试手机', udid: 'PHONE', sshHost: '', group: 'device:phone' };
const plan = (platform = 'ios', slug = 'preview') => ({ constructed: { targets: [
  { itemId: 'app', platform, slug, name: '预览', targetLabel: '本机', build: { artifact: '/build' },
    guidePlan: { landing: '进入项目', action: '打开会话' } },
] } });

function host(t, device = phone, repo = 'coda-console/coda-client') {
  const dir = mkdtempSync(join(tmpdir(), 'simple-acceptance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'simple.json'), state = () => JSON.parse(readFileSync(file, 'utf8'));
  const ctx = { inputs: { devices: true, delivery: '', device: device?.group.slice(7) ?? '' }, 'device-resolve': device,
    pr: { head, review: false, device: true }, preview: { chose: { changed: false }, note: JSON.stringify(plan(device?.platform ?? 'mac')) },
    device: { chose: { no: false } }, approval: { only: '[]' }, merge: { route: 'merged' } };
  writeFileSync(file, JSON.stringify({ head, pr: `https://github.com/${repo}/pull/1`, deviceHead: '' }));
  const logs = join(dir, 'calls'), output = join(dir, 'output'), ledgerDir = join(dir, 'state', 'constructed-acceptance');
  const calls = () => readFileSync(logs, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  writeFileSync(logs, '');
  mkdirSync(join(dir, 'scripts'));
  const ledger = () => JSON.parse(readFileSync(join(ledgerDir, readdirSync(ledgerDir).find(x => x.endsWith('.json'))), 'utf8'));
  const cli = `
    import { appendFileSync } from 'node:fs';
    const args = process.argv.slice(2), get = flag => args[args.indexOf(flag) + 1], attemptId = get('--attempt-id');
    appendFileSync(process.env.LOG, JSON.stringify(args) + '\\n');
    console.log(JSON.stringify({ attemptId, status: args[0] === 'down' ? process.env.DOWN || 'reclaimed' : 'ready',
      platform: args.includes('--udid') ? 'ios' : 'mac', runDir: '/run', bundleId: 'org.test.app',
      guide: { appName: '实际应用' }, commits: { clientCommit: process.env.COMMIT || '${head}' }, token: 'never-copy' }));
  `;
  for (const platform of ['ios', 'mac']) writeFileSync(join(dir, 'scripts/acceptance-human-' + platform + '.mjs'), cli);
  const value = expr => expr.startsWith('=') ? evaluate(expr.slice(1), ctx).value : expr;
  function next(id) {
    const node = nodes[id], edges = Object.values(nodes).filter(e => e.sourceRef === node);
    return (edges.find(e => e.conditionExpression && value(e.conditionExpression.body)) ?? node.default ?? edges[0]).targetRef.id;
  }
  function run(id, extra = {}, status = 0) {
    const node = nodes[id];
    assert.equal(node.checkout, 'false', id);
    const env = { ...process.env, CODA_PLUGIN_PATH: resolve('plugins/review'), CODA_PLUGIN_STATE: join(dir, 'state'),
      CODA_ARTIFACTS: dir, CODA_ACCEPTANCE_CLIENT_DIR: dir, GITHUB_RUN_ID: 'run-1', LOG: logs, GITHUB_OUTPUT: output, ...extra };
    for (const v of node.extensionElements?.values ?? []) if (v.$type === 'coda:Env') {
      const val = value(v.value);
      env[v.name] = typeof val === 'object' ? JSON.stringify(val) : val;
    }
    writeFileSync(output, '');
    const done = spawnSync('bash', ['-c', node.script], { env, cwd: dir + '/scripts', encoding: 'utf8' });
    assert.equal(done.status, status, id + ': ' + done.stderr);
    if (status) return done.stderr;
    ctx[id] = Object.fromEntries([...readFileSync(output, 'utf8').matchAll(/(\w+)<<([^\n]+)\n([\s\S]*?)\n\2\n/g)].map(([, k, , v]) => [k, v]));
    return ctx[id];
  }
  function install() {
    assert.equal(next('after-pr'), 'acceptance');
    assert.equal(next('device-lock-choice'), device ? 'device-resolve' : 'preview');
    if (device) assert.equal(next('device-lock'), 'preview');
    assert.equal(next('preview'), 'after-preview');
    const { roundId } = run(next('after-preview'));
    assert.equal(ledger().roundId, roundId);
    assert.equal(ledger().targets[0].state, 'prepared');
    assert.equal(next('acceptance-prepare'), 'install-choice');
    run(next('install-choice'));
    assert.equal(next('acceptance-up'), 'device');
    assert.equal(next('device'), 'accepted');
    return roundId;
  }
  return { ctx, next, run, install, ledger, ledgerDir, calls, state, value };
}

test('关闭验收、交付成员和纯文本都不建账、不调用 CLI', t => {
  for (const [devices, delivery] of [[false, ''], [true, 'delivery-1']]) {
    const f = host(t);
    Object.assign(f.ctx.inputs, { devices, delivery });
    assert.equal(f.next('after-pr'), 'premerge');
    for (const id of ['gate-down', 'stop-down', 'acceptance-cancel', 'merged-down']) f.run(id);
    assert.equal(existsSync(f.ledgerDir), false);
    assert.deepEqual(f.calls(), []);
  }
  const f = host(t, null);
  f.ctx.preview.note = '已装好';
  f.run('acceptance-prepare');
  assert.equal(f.next('install-choice'), 'device');
  assert.equal(f.run('accepted').route, 'premerge');
  assert.equal(f.state().deviceHead, head);
  assert.equal(existsSync(f.ledgerDir), false);
});

test('不支持的仓库提交构造式计划时明确说明范围，准备失败后交回修改', t => {
  const f = host(t, phone, 'acme/app');
  const error = /该仓库（acme\/app）暂不支持构造式验收，仅支持 coda-console\/coda 与 coda-console\/coda-client/;
  assert.equal(f.next('after-pr'), 'acceptance');
  assert.match(f.run(f.next('after-preview'), {}, 1), error);
  assert.equal(nodes['prepare-broke'].attachedToRef, nodes['acceptance-prepare']);
  f.run(f.next('prepare-broke'));
  const end = nodes[f.next('acceptance-failed')];
  f.ctx.acceptance = { route: end.extensionElements.values.find(v => v.name === 'route').value };
  assert.equal(f.next('after-acceptance'), 'problem');
  assert.match(f.run('problem').text, error);
  assert.equal(f.next('problem'), 'fix');
  assert.equal(existsSync(f.ledgerDir), false);
  assert.deepEqual(f.calls(), []);
});

test('持锁到人工卡答复，投影只含可信内容，按轮次答复一次，合并后自动回收', t => {
  const f = host(t), roundId = f.install();
  const segment = nodes.acceptance.flowElements;
  for (const id of ['device-lock', 'acceptance-prepare', 'acceptance-up', 'device', 'accepted', 'acceptance-failed']) assert.ok(segment.includes(nodes[id]));
  assert.ok(!nodes['lane-enter']);
  assert.equal(nodes.device.assignee, 'user');
  assert.match(nodes.device.documentation[0].text, /acceptance-up.markdown/);
  assert.equal(f.ctx['acceptance-up'].markdown, '- 在 测试手机 打开 **实际应用** → 进入项目 → 打开会话\n\n临时控制面：关闭 / 模型出口：关闭');
  assert.equal(f.state().acceptance.roundId, roundId);
  assert.doesNotMatch(JSON.stringify(f.state()), /never-copy|\/build/);
  assert.equal(f.ledger().targets[0].deviceGroup, phone.group);
  const [args] = f.calls();
  assert.equal(args[args.indexOf('--udid') + 1], phone.udid);
  assert.equal(args[args.indexOf('--attempt-id') + 1], f.ledger().targets[0].attemptId);
  assert.equal(f.run('accepted').route, 'premerge');
  f.ctx.device.chose.no = true;
  assert.equal(f.run('accepted').route, 'premerge');
  assert.equal(f.state().deviceHead, head);
  assert.equal(f.next('merged'), 'sync-local');
  assert.equal(f.next('sync-local'), 'merged-down');
  f.run('merged-down');
  assert.equal(f.state().acceptance.roundId, roundId);
  assert.equal(f.next('merged-down'), 'after-merged');
  assert.equal(f.next('after-merged'), 'done-none');
  assert.deepEqual(f.calls().map(a => a[0]), ['up', 'down']);
  assert.deepEqual(readdirSync(f.ledgerDir), []);
});

test('同步本机出错仍回收，iOS 待卸载保留台账并在两个成功出口显示', t => {
  const f = host(t);
  f.install();
  f.run('accepted');
  f.run(f.next('sync-local-broke'), { DOWN: 'pending_uninstall' });
  assert.equal(f.ledger().targets[0].state, 'pending_uninstall');
  for (const id of ['done', 'done-none']) {
    const field = nodes[id].extensionElements.values.find(v => v.name === 'cleanup');
    assert.match(f.value(field.value), /测试手机 待卸载（pending_uninstall）/);
  }
  assert.equal(f.next('merged-down'), 'after-merged');
});

test('计划与 lane 互斥，目标不能改写登记地址，未登记不直连', t => {
  for (const device of [phone, null]) {
    const f = host(t, device), manifest = plan(device ? 'ios' : 'mac');
    f.ctx.preview.note = JSON.stringify({ ...manifest, lane: {} });
    f.run('acceptance-prepare', {}, 1);
    Object.assign(manifest.constructed.targets[0], device ? { udid: 'wrong' } : { sshHost: 'someone@else' });
    f.ctx.preview.note = JSON.stringify(manifest);
    f.run('acceptance-prepare', {}, 1);
    f.run(f.next('prepare-broke'));
    assert.deepEqual(f.calls(), []);
    assert.equal(existsSync(f.ledgerDir), false);
  }
});

test('新计划先回收，旧卡不能确认新轮次，已修改在段内回收后推送', t => {
  const f = host(t, null), old = f.install();
  f.ctx.preview.note = JSON.stringify(plan('mac', 'other'));
  const current = f.install();
  assert.notEqual(current, old);
  f.ctx['acceptance-prepare'].roundId = old;
  f.run('accepted', {}, 1);
  assert.equal(f.state().deviceHead, '');
  f.ctx.preview.chose.changed = true;
  f.ctx.acceptance = f.run(f.next('after-preview'));
  assert.equal(f.next('after-acceptance'), 'push');
  assert.deepEqual(f.calls().map(a => a[0]), ['up', 'down', 'up', 'down']);
});

test('错位或 dirty 回执在安装段内回滚，异常边界清理后交回修改', t => {
  for (const COMMIT of [head + '-dirty', 'b'.repeat(40)]) {
    const f = host(t);
    f.run('acceptance-prepare');
    f.run('acceptance-up', { COMMIT }, 1);
    assert.equal(nodes['up-broke'].attachedToRef, nodes['acceptance-up']);
    f.run(f.next('up-broke'));
    assert.deepEqual(f.calls().map(a => a[0]), ['up', 'down']);
    assert.match(f.state().feedback, /验收未完成/);
    assert.equal(f.next('acceptance-failed'), 'acceptance-fix-end');
    assert.equal(f.next('problem'), 'fix');
  }
});

test('不行先回收再交回意见，重放答复不重复回收', t => {
  const f = host(t, { group: 'device:mba', platform: 'mac', sshHost: 'tester@mba', name: 'MBA', udid: '' });
  f.install();
  const [args] = f.calls();
  assert.equal(args[args.indexOf('--ssh-host') + 1], 'tester@mba');
  f.ctx.device = { chose: { no: true }, note: '首屏不符' };
  f.ctx.acceptance = f.run('accepted');
  assert.equal(f.run('accepted').route, 'fix');
  assert.equal(f.next('after-acceptance'), 'problem');
  assert.match(f.state().feedback, /首屏不符/);
  assert.deepEqual(f.calls().map(a => a[0]), ['up', 'down']);
});

for (const [source, end] of [['premerge-failed', 'problem'], ['github-how', 'problem'], ['github-broke', 'problem'],
  ['merged', 'problem'], ['answer-route', 'push'], ['fix', 'push'], ['answer-how', 'stopped'], ['approved', 'stopped'], ['cancel-start', 'cancel-end']]) {
  test(source + ' 自动定向清理并作废设备结论', t => {
    const f = host(t), roundId = f.install();
    f.run('accepted');
    assert.equal(f.state().deviceHead, head);
    Object.assign(f.ctx, { 'answer-record': { route: 'push' }, answer: { chose: { stop: true } }, approve: { chose: { stop: true } },
      'github-checks': { passed: false, lines: '失败' }, merge: { route: 'conflict' } });
    if (source === 'cancel-start') {
      assert.equal(nodes['cancel-cleanup'].triggeredByEvent, true);
      assert.equal(nodes[source].eventDefinitions[0].messageRef.name, 'workflow.cancel');
    }
    let step = f.next(source);
    if (step.endsWith('-feedback')) { f.run(step); step = f.next(step); }
    f.run(step);
    assert.equal(f.next(step), end);
    assert.deepEqual(f.calls().map(a => a[0]), ['up', 'down']);
    assert.equal(f.state().deviceHead, '');
    assert.equal(f.state().acceptance, undefined);
    assert.notEqual(f.state().roundId, roundId);
  });
}
