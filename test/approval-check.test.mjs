import assert from 'node:assert/strict';
import { readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { workflowProblem } from '@coda-console/protocol/workflow';
import { approvalCheck, approvalReason, main, migrationBlocks, reasonLine, scanSource } from '../scripts/approval-check.mjs';
import { gitRepo } from './helpers/git-repo.mjs';

const manifest = (name, version, more = {}) => ({ name: `@coda-console/${name}`, version, publishConfig: { access: 'public' }, ...more });
const friendCapability = (operations, audiences = { friend: {} }) => ({ protocols: [{ name: 'demo/thing@1', capabilities: { use: { operations, audiences } } }] });
const PACKETS = 'const MIGRATIONS = [`\nCREATE TABLE packets (id TEXT PRIMARY KEY);\n`,\n];\nexport const read = db => db.prepare(\'SELECT * FROM packets\').all();\n';

const BASE = {
  'README.md': 'readme\n',
  '.coda/workflows/plugin-check.bpmn': '<definitions/>\n',
  'scripts/publish-npm.mjs': 'export const x = 1;\n',
  'plugins/demo/package.json': manifest('demo', '1.2.3', { contributes: friendCapability(['read']), dependencies: { '@coda-console/protocol': '6.1.0' } }),
  'plugins/early/package.json': manifest('early', '0.4.0'),
  'plugins/demo/main.mjs': 'export const hello = () => 1;\n',
  'plugins/friends/lib/prices.mjs': 'export const price = 1;\n',
  'plugins/friends/lib/rpc-holder.mjs': 'export const check = () => true;\n',
  'plugins/friends/lib/packet-store.mjs': PACKETS,
  'plugins/canon/scripts/policy.mjs': 'export const policy = 1;\n',
  'plugins/canon/scripts/details.mjs': 'export const details = 1;\n',
  'plugins/memory/lib/store.mjs': 'export const append = 1;\n',
  'plugins/memory/lib/definitions.mjs': 'export const LOG_REC = 600;\nexport const PART_LINES_MAX = 2000;\n',
  'plugins/metrics/lib/db.mjs': 'const SCHEMA = `\nCREATE TABLE IF NOT EXISTS raw (\n  at INTEGER NOT NULL\n);\n`;\n',
  'plugins/chat/lib/group-store.mjs': "export const STATE = { v: 2 };\nexport const DIR = 'groups-v2';\n",
  'plugins/demo/.coda/capabilities/send.bpmn': '<userTask coda:assignee="user" />\n',
  'plugins/demo/.coda/capabilities/list.bpmn': '<scriptTask />\n',
};

// 在基线上做一次改动，返回命中的原因。
function reasons(t, changes, base = BASE) {
  const repo = gitRepo(t);
  const from = repo.commit(base);
  const head = repo.commit(changes);
  return approvalCheck({ base: from, head, cwd: repo.dir }).reasons;
}
const only = (t, changes, label, ...items) => {
  const found = reasons(t, changes);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.ok(found[0].startsWith(`${label}：`), found[0]);
  for (const item of items) assert.ok(found[0].includes(item), found[0]);
};

test('ordinary plugin changes and a patch or minor release need no approval', t => {
  assert.deepEqual(reasons(t, {
    'README.md': 'more\n',
    'plugins/demo/main.mjs': 'export const hello = () => 2;\n',
    'plugins/demo/package.json': manifest('demo', '1.3.0', { contributes: friendCapability(['read']), dependencies: { '@coda-console/protocol': '6.9.0' } }),
    'plugins/early/package.json': manifest('early', '0.9.0'),
    'plugins/friends/lib/prices.mjs': 'export const price = 2;\n',
    'plugins/canon/scripts/details.mjs': 'export const details = 2;\n',
    'plugins/demo/.coda/capabilities/list.bpmn': '<scriptTask id="x" />\n',
  }), []);
  assert.equal(approvalReason([]), '');
});

test('gates, release scripts and agent instructions are protected, renames included', t => {
  for (const path of ['.coda/workflows/new.bpmn', '.coda/review.md', '.github/workflows/publish.yml', 'scripts/approval-check.mjs', 'scripts/wait-release.mjs',
    'scripts/check-plugins.mjs', 'scripts/check-versions.mjs', 'scripts/page-writes.mjs', 'scripts/publish-npm.mjs', 'scripts/stage-nocturne.mjs', 'scripts/lib/platform-package.mjs',
    'scripts/ci-tests.mjs', 'Scripts/Approval-Check.test.mjs', 'test/approval-check.test.mjs', 'test/wait-release.test.mjs', 'test/helpers/git-repo.mjs']) {
    only(t, { [path]: 'changed\n' }, '门禁或发布通道有改动');
  }
  for (const path of ['AGENTS.md', 'plugins/demo/CLAUDE.md', '.coda/construction-rules.md']) only(t, { [path]: 'rules\n' }, '项目约定文档有改动', path);
  // 挪走受保护文件时原路径照样列出。
  only(t, { '.coda/workflows/plugin-check.bpmn': null, 'docs/plugin-check.bpmn': '<definitions/>\n' }, '门禁或发布通道有改动', '.coda/workflows/plugin-check.bpmn');
});

test('outside people: friend code, friend-facing manifest declarations and audience checks', t => {
  only(t, { 'plugins/friends/lib/rpc-holder.mjs': 'export const check = () => false;\n' }, '对外人授权的代码有改动', 'rpc-holder.mjs');
  only(t, { 'plugins/friends/lib/new-grant.mjs': 'export const grant = 1;\n' }, '对外人授权的代码有改动', 'new-grant.mjs');
  only(t, { 'plugins/claude/agent/lend.mjs': 'export const lend = 1;\n' }, '对外人授权的代码有改动');
  only(t, { 'plugins/demo/main.mjs': 'export const hello = caller => caller.friend ? 0 : 1;\n' }, '对外人授权的代码有改动', 'plugins/demo/main.mjs');
  // 往授给好友的权限组里加一个操作。
  only(t, { 'plugins/demo/package.json': manifest('demo', '1.2.4', { contributes: friendCapability(['read', 'write']), dependencies: { '@coda-console/protocol': '6.1.0' } }) },
    '清单里面向好友或访客的声明有改动', 'demo 的 protocols');
  only(t, { 'plugins/early/package.json': manifest('early', '0.4.1', { contributes: { friendStreams: [{ kind: 'x/y@1' }] } }) },
    '清单里面向好友或访客的声明有改动', 'early 的 friendStreams');
  // 只给插件与会话的权限组不算。
  assert.deepEqual(reasons(t, { 'plugins/early/package.json': manifest('early', '0.4.1', { contributes: friendCapability(['read'], { plugin: {} }) }) }), []);
});

test('auto-sign policy, merge gates and owner approval cards', t => {
  only(t, { 'plugins/canon/scripts/policy.mjs': 'export const policy = 2;\n' }, '合并自动签署与门禁裁决有改动', 'policy.mjs');
  for (const name of ['scripts/canon.mjs', 'scripts/canon-verify.mjs', 'scripts/reviewer.mjs', 'scripts/owner-decisions.mjs', 'scripts/github-checks.mjs', 'scripts/shared.mjs', 'main.mjs', '.coda/workflows/canon.bpmn'])
    only(t, { [`plugins/canon/${name}`]: 'export const next = 2;\n' }, '合并自动签署与门禁裁决有改动', name);
  only(t, { 'plugins/demo/main.mjs': "export const hello = settings => settings['demo.mergePolicy'];\n" }, '合并自动签署与门禁裁决有改动');
  only(t, { 'plugins/demo/.coda/capabilities/send.bpmn': '<userTask />\n' }, '须本人批准的卡片流程有改动', 'send.bpmn');
});

test('storage formats: schema, migrations and fixed-width records, not ordinary queries', t => {
  assert.deepEqual(reasons(t, {
    'plugins/friends/lib/prices.mjs': 'export const price = 3;\n',
    'plugins/metrics/lib/db.mjs': `${BASE['plugins/metrics/lib/db.mjs']}export const count = db => db.prepare('SELECT COUNT(*) FROM raw').get();\n`,
    'plugins/memory/lib/definitions.mjs': 'export const LOG_REC = 600;\nexport const PART_LINES_MAX = 3000;\n',
    'plugins/chat/lib/group-store.mjs': `${BASE['plugins/chat/lib/group-store.mjs']}export const size = 1;\n`,
  }), []);
  const storage = '数据存储格式或迁移有改动';
  only(t, { 'plugins/metrics/lib/db.mjs': BASE['plugins/metrics/lib/db.mjs'].replace('at INTEGER NOT NULL', 'at INTEGER NOT NULL,\n  note TEXT') }, storage, 'metrics/lib/db.mjs');
  only(t, { 'plugins/demo/main.mjs': "db.exec('ALTER TABLE raw ADD COLUMN note TEXT');\n" }, storage);
  only(t, { 'plugins/demo/main.mjs': 'await store.migrateRows();\n' }, storage);
  only(t, { 'plugins/memory/lib/store.mjs': 'export const append = 2;\n' }, storage);
  only(t, { 'plugins/memory/lib/definitions.mjs': 'export const LOG_REC = 700;\nexport const PART_LINES_MAX = 2000;\n' }, storage);
  only(t, { 'plugins/chat/lib/group-store.mjs': BASE['plugins/chat/lib/group-store.mjs'].replace('v: 2', 'v: 3') }, storage);
  // friends 本来就算对外授权；只追加一步 UPDATE 迁移也报存储。
  const found = reasons(t, { 'plugins/friends/lib/packet-store.mjs': PACKETS.replace('`,\n];', '`, `\nUPDATE packets SET id = lower(id);\n`,\n];') });
  assert.ok(found.some(reason => reason.startsWith(storage)), JSON.stringify(found));
  const query = reasons(t, { 'plugins/friends/lib/packet-store.mjs': PACKETS.replace('SELECT *', 'SELECT id') });
  assert.ok(!query.some(reason => reason.startsWith(storage)), JSON.stringify(query));
});

// 302173af 的形状：migrate 的签名不动，只在函数体里加一条登记分支。
const ENVIRONMENTS = `export function createEnvironments(coda) {
  async function register(project) { return coda.put(project); }
  async function migrate(input, { caller }) {
    if (!caller) throw new Error('{');
    const pattern = /[)}]/, label = \`\${input.id} }\`;
    return serial(async () => ({ pattern, label }));
  }
  return { operations: { migrate: { run: migrate } } };
}
`;

test('a change inside an existing migrate function or method counts even when its signature does not move', t => {
  const storage = '数据存储格式或迁移有改动';
  const base = { ...BASE, 'plugins/env/lib/environments.mjs': ENVIRONMENTS,
    'plugins/env/lib/grants.mjs': 'const migrateGrants = () => serial(async () => {\n  await save(1);\n});\n',
    'plugins/env/lib/box.ts': 'class Box {\n  async runMigrations(from: number): Promise<void> {\n    await step(from);\n  }\n}\n',
    'plugins/env/lib/labels.mjs': "export const LABELS = { dataMigration: '数据迁移' };\nconst migrationSql = 'UPDATE rows SET a = 1';\n" };
  const hit = (path, from, to) => {
    const found = reasons(t, { [path]: base[path].replace(from, to) }, base);
    assert.ok(found.some(reason => reason.startsWith(storage) && reason.includes(path)), `${to}: ${JSON.stringify(found)}`);
  };
  hit('plugins/env/lib/environments.mjs', '    return serial(', '    if (input.project) return serial(() => register(input.project));\n    return serial(');
  hit('plugins/env/lib/environments.mjs', '({ pattern, label })', '({ pattern })');
  hit('plugins/env/lib/environments.mjs', "new Error('{')", "new Error('}')");
  hit('plugins/env/lib/grants.mjs', 'save(1)', 'save(2)');
  hit('plugins/env/lib/box.ts', 'step(from)', 'step(from + 1)');
  hit('plugins/env/lib/labels.mjs', 'a = 1', 'a = 2');
  // 属性上的纯文案改了不算。
  assert.deepEqual(reasons(t, { 'plugins/env/lib/labels.mjs': base['plugins/env/lib/labels.mjs'].replace("'数据迁移'", "'存储变更'") }, base), []);
  // 注释、空白与 migrate 之外的改动不算。
  assert.deepEqual(reasons(t, {
    'plugins/env/lib/environments.mjs': ENVIRONMENTS
      .replace('    if (!caller)', '    // migrate(input) 只认宿主。\n\n    if (!caller)')
      .replace('coda.put(project)', 'coda.put(project, 1)'),
    'plugins/env/lib/grants.mjs': `${base['plugins/env/lib/grants.mjs']}export const size = 1;\n`,
  }, base), []);
});

test('a regex right after a condition is a regex: its brackets and comment marks do not swallow the code behind it', t => {
  // 误当成除号时，正则里的 /* 会开一段注释，把后面的代码整段吞掉。
  for (const head of ['if (cond)', 'while (next(a, (b)))', 'for (const s of list)', 'for await (const s of list)', 'with (box)', 'if (cond) /* 说明 */', 'if (a) x(); else if (b)']) {
    const text = `${head} /[/*]/.test(s);\nfunction migrate() { return one; }\n`, { code, mask } = scanSource(text);
    assert.equal(code, text.replace('/* 说明 */', ' '.repeat(8)), head);
    assert.equal(mask.length, text.length);
    assert.deepEqual(migrationBlocks(scanSource(text)), ['migrate() { return one; }'], head);
  }
  // 调用与分组的括号后面仍是除号，名叫 if 的方法也是。
  for (const text of ['x = (a + b) / 2; // 说明 /', 'x = f(a) / g(b) / 2; /* 说明 */', 'x = box.if(a) / 2; // 说明 /', 'x = box.#if(a) / b / 2; // 说明 /', 'x = this.#while(a) / 2; /* 说明 */ y = 1 / 2;', 'if (a) { x = (b) / 2; } // 说明 /']) {
    const { code } = scanSource(text);
    assert.ok(!code.includes('说明') && code.trimEnd().endsWith(text.includes('{') ? '}' : ';'), code);
  }
  const base = { ...BASE, 'plugins/env/lib/rows.mjs': 'export function check(s) {\n  if (s) /[/*]/.test(s);\n}\nexport async function migrate(db) {\n  await db.run(1);\n}\n' };
  const found = reasons(t, { 'plugins/env/lib/rows.mjs': base['plugins/env/lib/rows.mjs'].replace('run(1)', 'run(2)') }, base);
  assert.deepEqual(found, ['数据存储格式或迁移有改动：plugins/env/lib/rows.mjs']);
});

test('the script still runs when it is started through a symlink', t => {
  const repo = gitRepo(t), head = repo.commit(BASE), link = join(repo.dir, 'linked.mjs'), output = join(repo.dir, 'linked-output');
  symlinkSync(fileURLToPath(new URL('../scripts/approval-check.mjs', import.meta.url)), link);
  const done = spawnSync(process.execPath, [link], { cwd: repo.dir, encoding: 'utf8', env: { ...process.env, CHECK_BASE: '', CHECK_HEAD: head, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: '' } });
  assert.equal(done.status, 0, done.stderr);
  assert.equal(readFileSync(output, 'utf8'), 'approvalReason=\n');
});

test('importing the script does not run it, even when argv[1] is not a file', () => {
  const url = new URL('../scripts/approval-check.mjs', import.meta.url).href;
  for (const path of ['"/没有/这个文件.mjs"', 'undefined']) {
    const done = spawnSync(process.execPath, ['--input-type=module', '-e', `process.argv[1] = ${path}; const { main } = await import(${JSON.stringify(url)}); console.log(typeof main);`], { encoding: 'utf8' });
    assert.deepEqual([done.status, done.stdout], [0, 'function\n'], done.stderr);
  }
});

test('files that are migrations by their path count, tests and notes do not', t => {
  for (const path of ['plugins/demo/migrations/001.json', 'plugins/demo/lib/migrate-rows.mjs', 'scripts/Migration.mjs']) {
    only(t, { [path]: '{}\n' }, '数据存储格式或迁移有改动', path);
  }
  assert.deepEqual(reasons(t, { 'test/plugins/demo/migrate.test.mjs': 'x\n', 'docs/migration.md': 'x\n', 'plugins/demo/MIGRATION.md': 'x\n' }), []);
});

test('major releases and protocol majors, but not 0.x minors', t => {
  const demo = (version, more = {}) => manifest('demo', version, { contributes: friendCapability(['read']), dependencies: { '@coda-console/protocol': '6.1.0' }, ...more });
  only(t, { 'plugins/demo/package.json': demo('2.0.0') }, '插件主版本升级', '@coda-console/demo 1.2.3 → 2.0.0');
  only(t, { 'plugins/early/package.json': manifest('early', '1.0.0') }, '插件主版本升级', '0.4.0 → 1.0.0');
  // 换目录按包名找回旧版本。
  only(t, { 'plugins/early/package.json': null, 'plugins/later/package.json': manifest('early', '1.0.0') }, '插件主版本升级', '0.4.0 → 1.0.0');
  only(t, { 'plugins/demo/package.json': demo('1.2.4', { dependencies: { '@coda-console/protocol': '7.0.0' } }) }, '协议大版本升级', '6 → 7');
  const protocols = [...friendCapability(['read']).protocols, { name: 'demo/thing@2' }];
  only(t, { 'plugins/demo/package.json': demo('1.3.0', { contributes: { protocols } }) }, '协议大版本升级', 'demo/thing@1 → @2');
  assert.deepEqual(reasons(t, { 'plugins/new/package.json': manifest('new', '1.0.0') }), []);
  only(t, { 'plugins/demo/package.json': '{' }, '插件清单读不出来，说不清改了什么', 'plugins/demo/package.json');
});

test('only what head changed since it forked from base counts', t => {
  const repo = gitRepo(t);
  const fork = repo.commit(BASE);
  repo.git('checkout', '--quiet', '-b', 'work');
  const head = repo.commit({ 'README.md': 'work\n' });
  repo.git('checkout', '--quiet', 'main');
  repo.commit({ 'AGENTS.md': 'newer rules on the target branch\n' });
  assert.deepEqual(approvalCheck({ head, cwd: repo.dir }), { fork, reasons: [] });
  assert.deepEqual(approvalCheck({ base: 'main', head, cwd: repo.dir }), { fork, reasons: [] });
});

test('a head missing locally is fetched; a bad or unreachable head fails', t => {
  const origin = gitRepo(t), clone = gitRepo(t);
  origin.commit(BASE);
  clone.git('remote', 'add', 'origin', origin.dir);
  clone.git('fetch', '--quiet', 'origin', 'main');
  clone.git('reset', '--quiet', '--hard', 'FETCH_HEAD');
  const base = clone.git('rev-parse', 'HEAD');
  const head = origin.commit({ 'AGENTS.md': 'x\n' });
  assert.equal(approvalCheck({ head, cwd: clone.dir }).reasons.length, 1);
  assert.throws(() => approvalCheck({ head: 'f'.repeat(40), cwd: clone.dir }), /git fetch/);
  for (const bad of [undefined, 'HEAD', head.slice(0, 12), head.toUpperCase()]) assert.throws(() => approvalCheck({ head: bad, cwd: clone.dir }), /40 位/);
  assert.throws(() => approvalCheck({ base: 'no-such-ref', head: base, cwd: clone.dir }), /解析不出 base/);
  clone.git('checkout', '--quiet', '--orphan', 'other');
  clone.commit({ 'other.txt': 'x\n' });
  assert.throws(() => approvalCheck({ base: 'other', head, cwd: clone.dir }), /merge-base/);
});

test('approvalReason goes to GITHUB_OUTPUT as one line of JSON; long lists are cut', t => {
  const repo = gitRepo(t);
  const base = repo.commit(BASE);
  const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`.coda/workflows/a-rather-long-workflow-name-${i}.bpmn`, 'x\n']));
  const head = repo.commit(files);
  const output = join(repo.dir, 'output');
  t.mock.method(console, 'log', () => {});
  main({ CHECK_BASE: base, CHECK_HEAD: head, GITHUB_OUTPUT: output }, repo.dir);
  const [, value] = /^approvalReason=(.*)\n$/.exec(readFileSync(output, 'utf8'));
  const lines = JSON.parse(value);
  assert.equal(lines.length, 1);
  assert.ok(lines[0].length <= 200 && lines[0].endsWith(' 等共 30 项'), lines[0]);
  assert.equal(reasonLine('改动', ['b\nc', 'a', 'a']), '改动：a、b?c');
  assert.ok(reasonLine('改动', ['x'.repeat(400)]).length <= 200);

  const clean = join(repo.dir, 'clean');
  main({ CHECK_BASE: head, CHECK_HEAD: head, GITHUB_OUTPUT: clean }, repo.dir);
  assert.equal(readFileSync(clean, 'utf8'), 'approvalReason=\n');
});

test('the workflow joins approval and publishes approvalReason', async () => {
  const xml = readFileSync(new URL('../.coda/workflows/approval-check.bpmn', import.meta.url), 'utf8');
  assert.ok(!await workflowProblem(xml, 'approval-check'));
  assert.match(xml, /<coda:join hook="approval" \/>/);
  assert.match(xml, /<coda:output name="approvalReason" value="=check\.approvalReason" \/>/);
  // 脚本没写出结论就让步骤失败，不当成没有命中。
  assert.match(xml, /\ngrep -q '\^approvalReason=' "\$GITHUB_OUTPUT"<\/script>/);
});
