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
  const start = ({ platform = 'mac', action = '发送消息', bad = false } = {}) => {
    const target = { platform, itemId: 'app', slug: 'demo', targetLabel: '测试机', name: '预览', build: { artifact: '/input' },
      guidePlan: { landing: '看到会话', action }, ...platform === 'ios' && { udid: 'phone' } };
    const PREVIEW = JSON.stringify({ choice: 'manifest', note: JSON.stringify({ constructed: { targets: [target] } }) });
    const HEAD = read().head;
    const before = calls().length;
    assert.equal(f.run('preview', { PREVIEW, RESPONSE: PREVIEW }).outputs.route, 'prepare');
    f.run('acceptance-prepare', { PREVIEW, HEAD, DEVICE_GROUP: 'testbed-phone' });
    const round = ledgers().find(r => r.roundId === read().constructed.roundId);
    assert.equal(round.targets[0].state, 'prepared');
    assert.equal(round.targets[0].deviceGroup, 'testbed-phone');
    assert.ok(calls().slice(before).every(line => line.startsWith('down ')));
    f.run('acceptance-up', { HEAD, ...bad && { BAD_SHA: '9'.repeat(40) } }, bad ? 1 : 0);
    assert.doesNotMatch(JSON.stringify([read(), ledgers()]), /sk-private/);
    return round.targets[0].attemptId;
  };
  return { calls, ledgers, start };
}
