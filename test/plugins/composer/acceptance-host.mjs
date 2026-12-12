import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function acceptanceHost(t, f) {
  const root = mkdtempSync(join(tmpdir(), 'managed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scripts = join(root, 'scripts'), log = join(root, 'calls');
  const state = join(f.root, 'plugin-state'), dir = join(state, 'constructed-acceptance');
  mkdirSync(scripts, { recursive: true });
  for (const platform of ['mac', 'ios']) writeFileSync(join(scripts, 'acceptance-human-' + platform + '.mjs'), `
    import { appendFileSync } from 'node:fs';
    const [command, ...args] = process.argv.slice(2);
    const flag = k => args[args.indexOf(k) + 1];
    const attemptId = flag('--attempt-id');
    appendFileSync(${JSON.stringify(log)}, command + ' ' + attemptId + '\\n');
    console.log(JSON.stringify({ platform: '${platform}', attemptId, runDir: '/preview', bundleId: 'pub.test.app',
      status: command === 'down' ? process.env.DOWN || 'reclaimed' : 'ready',
      commits: { backendSha: process.env.BAD_SHA || flag('--backend-sha') },
      guide: { appName: '回执应用' }, token: 'sk-private-value' }));
  `);
  Object.assign(f.env, { CODA_PLUGIN_STATE: state, CODA_ACCEPTANCE_CLIENT_DIR: root });
  const read = f.state ?? f.ledger;
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  const ledgers = () => existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.json')).map(n => JSON.parse(readFileSync(join(dir, n)))) : [];
  const start = ({ platform = 'mac', action = '发送消息', bad = false, blocked = false } = {}) => {
    const target = { platform, itemId: 'app', slug: 'demo', targetLabel: '测试机', name: '预览', build: { artifact: '/input' },
      guidePlan: { landing: '看到会话', action }, ...platform === 'ios' && { udid: 'phone' } };
    const PREVIEW = JSON.stringify({ choice: 'manifest', note: JSON.stringify({ constructed: { targets: [target] } }) });
    const HEAD = read().head;
    const before = calls().length;
    assert.equal(f.run('preview', { PREVIEW, RESPONSE: PREVIEW }).outputs.route, 'prepare');
    const prepared = f.run('acceptance-prepare', { PREVIEW, HEAD, DEVICE_GROUP: 'testbed-phone' }, blocked ? 1 : 0);
    if (blocked) {
      assert.match(prepared.stderr, /旧轮次尚未回收/);
      return;
    }
    const round = ledgers().find(r => r.roundId === read().constructed.roundId);
    assert.equal(round.targets[0].state, 'prepared');
    assert.equal(round.targets[0].deviceGroup, 'testbed-phone');
    assert.ok(calls().slice(before).every(line => line.startsWith('down ')));
    f.run('acceptance-up', { HEAD, ...bad && { BAD_SHA: '9'.repeat(40) } }, bad ? 1 : 0);
    assert.doesNotMatch(JSON.stringify([read(), ledgers()]), /sk-private/);
    return round.targets[0].attemptId;
  };
  // 两个流程使用不同的安装任务变量。同一轮上先交旧清单，再交普通清单，核对副作用和出卡顺序。
  const switchToPlain = installed => {
    const id = start(), before = read(), active = ledgers();
    const answer = (choice, fields) => {
      const request = JSON.stringify({ choice, note: JSON.stringify({ installed, ...fields }) });
      return f.run('preview', { PREVIEW: request, RESPONSE: request }).outputs;
    };
    const items = [{ target: 'Mac' }, { target: 'iPhone' }];
    for (const choice of ['manifest', 'installed']) {
      for (const fields of [{ lane: { attemptId: 'old' }, items }, { lane: null, status: 'installed' },
        { items: [items[0], { ...items[1], lane: false }] }, { items: [{ target: 'Mac', lane: true }], extra: true }]) {
        const result = answer(choice, fields);
        assert.equal(result.route, 'preview');
        assert.match(result.feedback, /已退役.*lane/);
        assert.deepEqual(read(), before);
        assert.deepEqual(ledgers(), active);
        assert.deepEqual(calls(), ['up ' + id]);
      }
    }
    for (let i = 0; i < 2; i++) assert.equal(answer('manifest', { items }).route, 'cleanup');
    assert.deepEqual(calls(), ['up ' + id]);
    for (let i = 0; i < 2; i++) assert.equal(f.run('acceptance-cleanup').outputs.route, 'device');
    assert.deepEqual(calls(), ['up ' + id, 'down ' + id]);
    assert.deepEqual(ledgers(), []);
    assert.equal(f.run('device-card').outputs.heading, '设备验收（1/2 · Mac）');
  };
  const offlineRecovery = () => {
    const offline = { DOWN: 'pending_uninstall' };
    const pending = id => {
      assert.equal(ledgers().length, 1);
      const target = ledgers()[0].targets[0];
      assert.equal(target.attemptId, id);
      assert.equal(target.state, 'pending_uninstall');
      assert.match(read().rounds[ledgers()[0].roundId].message, /待卸载/);
    };
    // up 已回滚，或换计划时旧轮尚未收完。失败处理必须接回待卸载记录，不能再发相同命令。
    Object.assign(f.env, offline);
    const first = start({ platform: 'ios', bad: true });
    f.run('acceptance-failed');
    pending(first);
    assert.deepEqual(calls(), ['up ' + first, 'down ' + first]);
    delete f.env.DOWN;
    const second = start({ platform: 'ios' });
    assert.deepEqual(calls().slice(2), ['down ' + first, 'up ' + second]);
    Object.assign(f.env, offline);
    start({ platform: 'ios', action: '切换会话', blocked: true });
    f.run('acceptance-failed');
    pending(second);
    assert.deepEqual(calls().slice(4), ['down ' + second]);
    // 新的取消决定补收一次。重放这一决定时，即使设备已重连也留给定时清理。
    f.run('acceptance-cancel');
    delete f.env.DOWN;
    f.run('acceptance-cancel');
    pending(second);
    assert.deepEqual(calls().slice(5), ['down ' + second]);
  };
  return { calls, ledgers, start, switchToPlain, offlineRecovery };
}
