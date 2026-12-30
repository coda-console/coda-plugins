// The step of 文件事件服务守护 (plugins/mac-maintenance/README.md), run as Coda runs it, with pgrep, top and sudo standing in for the
// machine's: the tests never restart this Mac's fseventsd. The script sees the platform the test says (macOS unless told), so
// they run on CI's Linux too.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readWorkflow, workflowProblem } from '@coda-console/protocol/workflow';
import { pluginEnv, run } from '../command.mjs';

// A tool that logs its arguments and then runs `body`.
function guard(t, { top = 'console.log("PID COMMAND\\nMEM\\n7872K")', sudo = '' } = {}) {
  const at = mkdtempSync(join(tmpdir(), 'mac-fseventsd-'));
  t.after(() => rmSync(at, { recursive: true, force: true }));
  const log = join(at, 'calls'), tool = (name, body) => {
    writeFileSync(join(at, name), `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(name)} + ' ' + process.argv.slice(2).join(' ') + '\\n');
${body}
`, { mode: 0o755 });
  };
  for (const name of ['output', 'summary']) writeFileSync(join(at, name), '');
  writeFileSync(join(at, 'platform.mjs'), "Object.defineProperty(process, 'platform', { value: process.env.TEST_PLATFORM });\n");
  tool('pgrep', 'console.log("321")');
  tool('top', top);
  tool('sudo', sudo);
  const go = (extra = { CODA_ARBITER: '1' }) => {
    const env = pluginEnv('mac-maintenance', { CODA_PLUGIN_STATE: at, NODE_OPTIONS: `--import=${join(at, 'platform.mjs')}`, TEST_PLATFORM: 'darwin', THRESHOLD_MB: '512', GITHUB_OUTPUT: join(at, 'output'), GITHUB_STEP_SUMMARY: join(at, 'summary'), ...extra });
    if (!extra.CODA_ARBITER) delete env.CODA_ARBITER;
    env.PATH = at;
    return run(`"${process.execPath}" "$CODA_PLUGIN_PATH/scripts/fseventsd-guard.mjs"`, env);
  };
  const read = name => existsSync(join(at, name)) ? readFileSync(join(at, name), 'utf8') : '';
  const restarts = () => existsSync(join(at, 'fseventsd-guard.json')) ? JSON.parse(read('fseventsd-guard.json')).restarts : 0;
  return { go, calls: () => read('calls'), output: () => read('output'), summary: () => read('summary'), restarts };
}

test('文件事件服务守护 fails and says why when the memory cannot be read', async t => {
  const g = guard(t, { top: 'console.log("MEM\\n-")' });
  const result = await g.go();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /读不出 fseventsd 的占用：top 的 MEM 列读不懂：-/);
  assert.match(g.output(), /^line=读不出 fseventsd 的占用/);
  assert.doesNotMatch(g.calls(), /^sudo/m);
});

test('文件事件服务守护 under the threshold leaves fseventsd alone', async t => {
  const g = guard(t);
  const result = await g.go();
  assert.equal(result.code, 0, result.stderr);
  assert.match(g.calls(), /^top -l 1 -pid 321 -stats mem$/m);
  assert.doesNotMatch(g.calls(), /^sudo/m);
  assert.equal(g.restarts(), 0);
  assert.equal(g.output(), 'line=fseventsd 占用 8 MB · 累计重启 0 次\n');
  assert.match(g.summary(), /阈值 512 MB/);
});

test('文件事件服务守护 over the threshold restarts fseventsd and counts it', async t => {
  const g = guard(t, { top: 'console.log("MEM\\n3.6G+")' });
  for (const times of [1, 2]) {
    const result = await g.go();
    assert.equal(result.code, 0, result.stderr);
    assert.equal(g.restarts(), times);
    assert.equal(result.stdout.trim().split('\n').at(-1), `fseventsd 占用 3686 MB，超过 512 MB，已重启 · 累计重启 ${times} 次`);
  }
  assert.match(g.calls(), /^sudo -n killall fseventsd$/m);
});

test('文件事件服务守护 fails with the command to run by hand when sudo refuses', async t => {
  const g = guard(t, { top: 'console.log("MEM\\n900M")', sudo: 'console.error("sudo: a password is required"); process.exit(1)' });
  const result = await g.go();
  assert.equal(result.code, 1);
  assert.equal(g.calls(), 'pgrep -x fseventsd\ntop -l 1 -pid 321 -stats mem\nsudo -n killall fseventsd\n');
  assert.match(g.summary(), /sudo killall fseventsd/);
  assert.match(result.stderr, /重启失败：sudo: a password is required/);
  assert.match(result.stderr, /请手动执行：sudo killall fseventsd/);
  assert.match(result.stderr, /NOPASSWD: \/usr\/bin\/killall fseventsd/);
  assert.equal(result.stderr.trim().split('\n').at(-1), 'fseventsd 占用 900 MB，超过 512 MB，重启失败：sudo: a password is required');
  assert.equal(g.restarts(), 0);
});

test('文件事件服务守护 does nothing outside this instance’s own backend', async t => {
  const g = guard(t, { top: 'console.log("MEM\\n3.6G")' });
  const result = await g.go({});
  assert.equal(result.code, 0);
  assert.equal(g.calls(), '');
  assert.equal(g.output(), '');
});

test('文件事件服务守护 does nothing outside macOS', async t => {
  const g = guard(t, { top: 'console.log("MEM\\n3.6G")' });
  const result = await g.go({ CODA_ARBITER: '1', TEST_PLATFORM: 'linux' });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /不是 macOS/);
  assert.equal(g.calls(), '');
  assert.equal(g.output(), '');
});

test('文件事件服务守护 is a run of no repository: no coda:scope, its period from the setting, nothing checked out, and no repository read', async t => {
  const file = path => readFileSync(new URL(`../../../plugins/mac-maintenance/${path}`, import.meta.url), 'utf8'), name = 'mac-fseventsd-guard', xml = file(`.coda/workflows/${name}.bpmn`);
  assert.equal(await workflowProblem(xml, name), null);
  assert.doesNotMatch(xml, /coda:scope/);
  const process_ = (await readWorkflow(xml, name)).root.rootElements.find(e => e.$type === 'bpmn:Process'), nodes = process_.flowElements;
  // A timer mounted in an environment asks coda:enabled alone at its due time, never coda:autoRun: the switch is written there, and off unless asked for.
  assert.deepEqual([process_.enabled, process_.autoRun], ['=vars.mac-maintenance.fseventsdGuard', undefined]);
  const settings = JSON.parse(file('package.json')).contributes.configuration.properties;
  assert.equal(settings['mac-maintenance.fseventsdGuard'].default, false);
  assert.match(settings['mac-maintenance.fseventsdSchedule'].description, /建议周期[\s\S]*在环境里那个「定时」实例上改/);
  assert.equal(nodes.find(e => e.$type === 'bpmn:StartEvent').eventDefinitions[0].timeCycle.body, '=vars.mac-maintenance.fseventsdSchedule');
  assert.deepEqual(nodes.filter(e => e.$type === 'bpmn:ScriptTask').map(e => e.checkout), ['false']);
  assert.equal(JSON.parse(file('package.json')).engines.coda, 114, 'an older Coda runs a flow of no repository in every project');
  assert.doesNotMatch(file('scripts/fseventsd-guard.mjs'), /process\.cwd|CODA_PROJECT|GITHUB_REPOSITORY|GITHUB_WORKSPACE|\bgit\b/);
  // The step says how it stands from an empty directory of its own, with nothing a repository's step is given.
  const g = guard(t), result = await g.go({ CODA_ARBITER: '1', GITHUB_REPOSITORY: '', GITHUB_SHA: '', GITHUB_WORKSPACE: '' });
  assert.equal(result.code, 0, result.stderr);
  assert.match(g.output(), /^line=fseventsd 占用 8 MB/);
});
