import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bootstrap, deprecate, main, packages, publish, published, selectPackages } from '../scripts/publish-npm.mjs';

test('only a missing npm version is eligible for publication; registry failures stop it', () => {
  assert.equal(published('@coda-console/claude@1.0.0', () => ({ status: 0, stdout: '"1.0.0"' })), true);
  assert.equal(published('@coda-console/claude@1.0.0', () => ({ status: 1, stdout: '{"error":{"code":"E404"}}' })), false);
  for (const code of ['E401', 'E403', 'E429', 'E500']) {
    assert.throws(() => published('@coda-console/claude@1.0.0', () => ({ status: 1, stdout: JSON.stringify({ error: { code } }), stderr: code })), /读取 .* 失败/);
  }
  assert.throws(() => published('@coda-console/claude@1.0.0', () => ({ status: null, error: new Error('npm not found') })), /npm not found/);
});

test('every package here has a public @coda-console name, or publish.yml stops at it', () => {
  const list = packages();
  assert.ok(list.length > 1);
  assert.ok(list.every(({ dir }) => dir.includes('/plugins/')), 'the private test root is never published');
  assert.ok(!list.some(({ manifest }) => manifest.name === 'coda-plugins'));
});

test('npm saying the version already exists counts as published; any other publish failure stops the release', t => {
  t.mock.method(process.stdout, 'write', () => true);
  t.mock.method(process.stderr, 'write', () => true);
  const spec = '@coda-console/claude@1.0.0', fail = stderr => () => ({ status: 1, stdout: '', stderr });
  let called;
  assert.equal(publish(spec, '/pkg', (...args) => { called = args; return { status: 0, stdout: '+ ok', stderr: '' }; }), false);
  assert.deepEqual(called, ['npm', ['publish', '--access=public', '--ignore-scripts', ...REG], { cwd: '/pkg', encoding: 'utf8' }]);
  assert.equal(publish(spec, '/pkg', fail('npm error code E409\nnpm error 409 Conflict - PUT https://registry.npmjs.org/@coda-console%2fclaude - Cannot publish over previously staged version "0.8.7".')), true);
  assert.equal(publish(spec, '/pkg', fail('npm error code E403\nnpm error You cannot publish over the previously published versions: 1.0.0.')), true);
  for (const stderr of ['npm error code ENEEDAUTH', 'npm error code E500', 'npm error code E403\nnpm error 403 Forbidden - You do not have permission', 'npm error code E409\nnpm error 409 Conflict - something else'])
    assert.throws(() => publish(spec, '/pkg', fail(stderr)), /发布 .* 失败/);
  assert.throws(() => publish(spec, '/pkg', () => ({ status: null, error: new Error('npm not found') })), /npm not found/);
});

// The scope flag keeps an npmrc `@coda-console:registry` from redirecting what we write; credentials stay in the npmrc.
const REG = ['--registry=https://registry.npmjs.org', '--@coda-console:registry=https://registry.npmjs.org'];
// npm trust defines no scoped registry flag and refuses it.
const TRUST = ['--registry=https://registry.npmjs.org'];
const NAME = '@coda-console/foo';
const pkg = { dir: '/plugins/foo', manifest: { name: NAME, version: '1.2.3', repository: { type: 'git', url: 'git+https://github.com/coda-console/coda-plugins.git' } } };
const E404 = { status: 1, stdout: '{"error":{"code":"E404"}}' };
const noTrust = `No trust configurations found for package (${NAME})`;
const trustText = (over = {}) => Object.entries({
  id: 'abc', type: 'github', file: 'publish.yml', repository: 'coda-console/coda-plugins', permissions: 'publish', ...over,
}).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}: ${value}`).join('\n');

// A fake npm that records calls and answers by subcommand.
function fakeNpm(answers) {
  const calls = [];
  const run = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    const key = args[0] === 'trust' ? `trust ${args[1]}` : args[0];
    const answer = answers[key];
    return typeof answer === 'function' ? answer(args, options) : answer ?? { status: 0, stdout: '' };
  };
  return { run, listTrust: args => run('npm', args, {}), calls, verbs: () => calls.map(({ args }) => args[0] === 'trust' ? `trust ${args[1]}` : args[0]) };
}

test('--package selects exactly one listed package; unknown, empty or lookalike names touch nothing', () => {
  const all = [pkg, { dir: '/plugins/bar', manifest: { name: '@coda-console/bar' } }];
  assert.equal(selectPackages(all, undefined), all);
  assert.deepEqual(selectPackages(all, NAME), [pkg]);
  for (const name of ['', '@coda-console/baz', 'foo', '@coda-console/fo', '@coda-console/*'])
    assert.throws(() => selectPackages(all, name), /--package .* 不在本仓公开包清单/);
});

test('--package cannot be given a package outside plugins/, and stops before any npm call', async () => {
  const { run, calls } = fakeNpm({});
  await assert.rejects(main(['--package', '@coda-console/relay'], { run, list: () => [pkg] }), /不在本仓公开包清单/);
  await assert.rejects(main(['--bootstrap', '--package', '@coda-console/relay'], { run, list: () => [pkg] }), /不在本仓公开包清单/);
  assert.equal(calls.length, 0);
});

test('bootstrap: a registry E404 publishes the 0.0.0 placeholder, then creates trust when none exists', async () => {
  let staged;
  const npm = fakeNpm({
    view: E404,
    publish: (args, { cwd }) => { staged = { cwd, manifest: JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) }; return { status: 0 }; },
    'trust list': { status: 0, stdout: noTrust },
  });
  await bootstrap(pkg, npm.run, npm.listTrust);
  assert.deepEqual(npm.verbs(), ['view', 'view', 'publish', 'trust list', 'trust github']);
  const [, placeholderLookup, publishCall, listCall, createCall] = npm.calls;
  assert.equal(placeholderLookup.args[1], `${NAME}@0.0.0`);
  assert.deepEqual(publishCall.args, ['publish', '--access=public', '--tag=bootstrap', '--ignore-scripts', ...REG]);
  assert.equal(staged.manifest.version, '0.0.0');
  assert.equal(staged.manifest.name, NAME);
  assert.equal(existsSync(staged.cwd), false, 'the staging directory is removed');
  assert.deepEqual(listCall.args, ['trust', 'list', NAME, '--no-json', ...TRUST]);
  assert.deepEqual(createCall.args, ['trust', 'github', NAME, '--repo', 'coda-console/coda-plugins', '--file', 'publish.yml', '--allow-publish', '--yes', ...TRUST]);
  assert.equal(createCall.options.cwd, '/plugins/foo');
});

test('bootstrap: settles the placeholder and trust-list authorizations before the next request', async t => {
  const run = async (marker, view) => {
    const lines = [];
    t.mock.method(console, 'log', line => lines.push(line));
    const saved = process.env.CODA_NPM_AUTH_SETTLE_MARKER;
    if (marker) process.env.CODA_NPM_AUTH_SETTLE_MARKER = marker; else delete process.env.CODA_NPM_AUTH_SETTLE_MARKER;
    const npm = fakeNpm({ view, 'trust list': { status: 0, stdout: noTrust }, 'trust github': () => { lines.push('trust'); return { status: 0 }; } });
    try { await bootstrap(pkg, npm.run, npm.listTrust); } finally { if (saved === undefined) delete process.env.CODA_NPM_AUTH_SETTLE_MARKER; else process.env.CODA_NPM_AUTH_SETTLE_MARKER = saved; }
    t.mock.restoreAll();
    return lines;
  };
  assert.deepEqual(await run('settle-me', E404), ['settle-me', 'settle-me', 'trust'], 'settle both authorizations before creating trust');
  assert.deepEqual(await run(undefined, E404), ['trust']);
  assert.deepEqual(await run('settle-me', { status: 0 }), ['settle-me', 'trust'], 'an existing package only settles the trust read');
});

// Parsing only: --offline keeps trust list from the network (ENOTCACHED) and --dry-run keeps trust github from writing; a proxy to a closed port backs both up.
// npm before 11.10 has no trust command (engines allow npm 11.3 with Node 24.0), so the check is skipped there.
test('bootstrap: the real npm parses the trust list and trust github arguments without EUSAGE / Unknown flag', async t => {
  if (spawnSync('npm', ['trust', '--help'], { stdio: 'ignore', timeout: 60_000 }).status !== 0) return t.skip('本机 npm 没有 trust 子命令');
  const npm = fakeNpm({ view: { status: 0, stdout: '"0.0.0"' }, 'trust list': { status: 0, stdout: noTrust } });
  await bootstrap(pkg, npm.run, npm.listTrust);
  const [list, github] = npm.calls.slice(1).map(({ args }) => args);
  const home = mkdtempSync(join(tmpdir(), 'publish-npm-trust-'));
  try {
    writeFileSync(join(home, 'npmrc'), '');
    const real = args => {
      const result = spawnSync('npm', [...args, '--offline', '--dry-run', `--userconfig=${join(home, 'npmrc')}`, `--cache=${join(home, 'cache')}`, '--logs-max=0'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000,
        env: { ...process.env, npm_config_proxy: 'http://127.0.0.1:9', npm_config_https_proxy: 'http://127.0.0.1:9' } });
      return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
    };
    const control = real([...list.slice(0, -1), ...REG]);
    assert.match(control.output, /EUSAGE[\s\S]*Unknown flag: --@coda-console:registry/, 'the check does catch a refused flag');
    const listed = real(list);
    assert.doesNotMatch(listed.output, /EUSAGE|Unknown flag/);
    assert.match(listed.output, /ENOTCACHED/, 'trust list got past argument parsing to the request');
    const created = real(github);
    assert.doesNotMatch(created.output, /EUSAGE|Unknown flag/);
    assert.equal(created.status, 0, created.output);
    assert.match(created.output, /repository: coda-console\/coda-plugins/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('bootstrap: no spawn option replaces the environment, so the caller\'s npm_config_* isolation reaches npm', async () => {
  const npm = fakeNpm({ view: { status: 0, stdout: '"1.0.0"' }, 'trust list': { status: 0, stdout: noTrust } });
  await bootstrap(pkg, npm.run, npm.listTrust);
  assert.ok(npm.calls.every(({ options }) => !('env' in options)));
});

test('bootstrap: an existing package with matching trust is reused without creating anything', async t => {
  const log = t.mock.method(console, 'log', () => {});
  for (const stdout of [trustText(), `${trustText()}\n\n${trustText({ id: 'def' })}`,
    trustText({ permissions: 'publish, stage publish' }),
    `^@npm notice Verification is required\r\nAuthenticate your account at:\r\nhttps://www.npmjs.com/auth/cli/trust-1\r\n\r\n${trustText()}`,
    `^D\b\b\x1b[96mnpm notice\x1b[0m verification required\r\nAuthenticate your account at:\r\nhttps://www.npmjs.com/auth/cli/trust-1\r\n\r\n${trustText()}`]) {
    const npm = fakeNpm({ view: { status: 0, stdout: '"0.0.0"' }, 'trust list': { status: 0, stdout } });
    await bootstrap(pkg, npm.run, npm.listTrust);
    assert.deepEqual(npm.verbs(), ['view', 'trust list']);
  }
  assert.match(log.mock.calls.at(-1).arguments[0], /复用/);
});

test('bootstrap: conflicting trust fails with expected-versus-actual differences and creates nothing', async () => {
  const cases = [
    [{ repository: 'someone/else' }, /repository：预期 coda-console\/coda-plugins，实际 someone\/else/],
    [{ file: 'release.yml' }, /workflow file：预期 publish\.yml，实际 release\.yml/],
    [{ permissions: 'stage publish' }, /permissions：.*缺少 createPackage，多出 无，实际 createStagedPackage/],
    [{ permissions: undefined }, /permissions：.*缺少 createPackage，多出 无，实际 无/],
    [{ permissions: 'publish, deletePackage' }, /permissions：.*缺少 无，多出 deletePackage，实际 createPackage,deletePackage/],
    [{ permissions: 'publish, stage publish, modifyPackage' }, /缺少 无，多出 modifyPackage/],
    [{ permissions: 'deletePackage' }, /缺少 createPackage，多出 deletePackage/],
    [{ type: 'gitlab' }, /provider：预期 github，实际 gitlab/],
    [{ environment: 'prod' }, /environment：预期 无，实际 prod/],
  ];
  for (const [over, message] of cases) {
    const npm = fakeNpm({ view: { status: 0, stdout: '"0.0.0"' }, 'trust list': { status: 0, stdout: trustText(over) } });
    await assert.rejects(bootstrap(pkg, npm.run, npm.listTrust), message);
    assert.deepEqual(npm.verbs(), ['view', 'trust list']);
  }
  const mixed = fakeNpm({ view: { status: 0, stdout: '"0.0.0"' }, 'trust list': { status: 0, stdout: `${trustText()}\n\n${trustText({ repository: 'x/y' })}` } });
  await assert.rejects(bootstrap(pkg, mixed.run, mixed.listTrust), /预期 coda-console\/coda-plugins，实际 x\/y/);
});

test('bootstrap: unparseable or failed trust listing is an error, never a silent continue', async () => {
  for (const stdout of ['', 'unexpected output', 'type: github', `${trustText()}\nfile: another.yml`, `${trustText()}\ntrailing`]) {
    const npm = fakeNpm({ view: { status: 0, stdout: '"0.0.0"' }, 'trust list': { status: 0, stdout } });
    await assert.rejects(bootstrap(pkg, npm.run, npm.listTrust), /无法解析 npm trust list 输出/, stdout);
    assert.deepEqual(npm.verbs(), ['view', 'trust list']);
  }
  const failed = fakeNpm({ view: { status: 0, stdout: '"0.0.0"' }, 'trust list': { status: 1, stdout: '', stderr: 'E401' } });
  await assert.rejects(bootstrap(pkg, failed.run, failed.listTrust), /读取 .* 可信发布配置失败/);
});

test('bootstrap: only E404 allows the placeholder; any other lookup error stops before publishing', async () => {
  for (const code of ['E401', 'E403', 'E429', 'E500']) {
    const npm = fakeNpm({ view: { status: 1, stdout: JSON.stringify({ error: { code } }), stderr: code } });
    await assert.rejects(bootstrap(pkg, npm.run, npm.listTrust), /读取 .* 失败/);
    assert.deepEqual(npm.verbs(), ['view']);
  }
  const placeholder = fakeNpm({ view: E404, publish: { status: 1 } });
  await assert.rejects(bootstrap(pkg, placeholder.run, placeholder.listTrust), /发布 .* 占位 失败/);
  assert.deepEqual(placeholder.verbs(), ['view', 'view', 'publish']);
  const trust = fakeNpm({ view: { status: 0, stdout: '"0.0.0"' }, 'trust list': { status: 0, stdout: noTrust }, 'trust github': { status: 1 } });
  await assert.rejects(bootstrap(pkg, trust.run, trust.listTrust), /配置 .* 可信发布 失败/);
});

// A fake registry fetch: each call answers the next response ({ status, body }), the last one repeating.
function fakeFetch(...responses) {
  const urls = [];
  const fetch = async url => {
    urls.push(url);
    const { status = 200, body } = responses.length > 1 ? responses.shift() : responses[0];
    return { status, json: async () => body };
  };
  return { fetch, urls };
}
const OWN = { type: 'git', url: 'git+https://github.com/coda-console/coda-plugins.git' };
const version = (v, deprecated, repository = OWN) => ({ body: { name: NAME, version: v, repository, ...(deprecated && { deprecated }) } });

test('deprecate: only an exact SemVer version, a non-empty message and an @coda-console name are accepted', async () => {
  const valid = { name: NAME, version: '0.4.0', message: 'retired' };
  const reject = (over, message) => assert.rejects(deprecate({ ...valid, ...over }, () => assert.fail('npm must not run'), undefined, () => assert.fail('registry must not be read')), message);
  for (const v of [undefined, '', '*', '^0.4.0', '~0.4.0', '>=0.4.0', '0.4.0 || 0.5.0', '0.4.0 - 0.5.0', '0.4.x', 'latest', 'v0.4.0', '=0.4.0', '0.4', '01.2.3',
    '0.4.0+build', '0.4.0-rc.1+build.5', '0.4.0+', '0.4.0-01', '0.4.0-rc.01', '0.4.0-', '0.4.0-rc..1', '0.4.0-rc_1'])
    await reject({ version: v }, /精确的单个 semver/);
  for (const message of [undefined, '', '   \n'])
    await reject({ message }, /非空的 --message/);
  for (const name of [undefined, '', 'foo', '@other/foo', '@coda-console/Foo', '@coda-console/', '@coda-console/a/b'])
    await reject({ name }, /@coda-console\/\*/);
  await assert.rejects(main(['--deprecate', '--version', '0.4.0', '--message', 'm'], { run: () => assert.fail() }), /@coda-console/);
  await assert.rejects(main(['--deprecate', '--bootstrap', '--package', NAME, '--version', '0.4.0', '--message', 'm']), /不能与/);
  await assert.rejects(main(['--version', '0.4.0']), /只用于 --deprecate/);
});

test('deprecate: accepts exact and prerelease versions, and a message that starts with a hyphen goes after --', async t => {
  t.mock.method(console, 'log', () => {});
  for (const v of ['0.4.0', '0.0.0-stage', '1.0.0-rc.1', '1.0.0-0', '1.0.0-0a.x-y']) {
    const npm = fakeNpm({}), registry = fakeFetch(version(v, '  --use 1.0 instead '));
    await deprecate({ name: NAME, version: v, message: '  --use 1.0 instead ' }, npm.run, undefined, registry.fetch);
    assert.deepEqual(npm.calls.map(({ args }) => args), [['deprecate', ...REG, '--', `${NAME}@${v}`, '  --use 1.0 instead ']], 'the message is written verbatim, whitespace included');
  }
});

test('deprecate: for a package already removed from plugins/, reads the raw registry document before and after writing', async t => {
  t.mock.method(console, 'log', () => {});
  const npm = fakeNpm({}), registry = fakeFetch(version('0.0.0-stage'), version('0.0.0-stage', '  use 1.0 instead  '));
  const calls = [];
  await main(['--deprecate', '--package', '@coda-console/relay', '--version', '0.0.0-stage', '--message', '  use 1.0 instead  '], {
    run: (...args) => { calls.push(registry.urls.length); return npm.run(...args); },
    fetch: registry.fetch, list: () => [pkg], sleep: () => assert.fail('no wait needed') });
  assert.deepEqual(npm.calls.map(({ args }) => args), [['deprecate', ...REG, '--', '@coda-console/relay@0.0.0-stage', '  use 1.0 instead  ']]);
  assert.deepEqual(registry.urls, Array(2).fill('https://registry.npmjs.org/@coda-console%2Frelay/0.0.0-stage'));
  assert.deepEqual(calls, [1], 'the version is looked up exactly once before npm deprecate runs');
});

test('deprecate: a package outside plugins/ needs its registry repository to be this repo, or nothing is written', async t => {
  t.mock.method(console, 'log', () => {});
  const write = async (name, repository) => {
    const npm = fakeNpm({}), body = { name, version: '0.4.0', ...(repository !== undefined && { repository }) };
    const registry = fakeFetch({ body }, { body: { ...body, deprecated: 'retired' } });
    await deprecate({ name, version: '0.4.0', message: 'retired' }, npm.run, async () => {}, registry.fetch, () => [pkg]);
    return npm.calls.map(({ args }) => args.at(-2));
  };
  assert.deepEqual(await write(NAME, undefined), [`${NAME}@0.4.0`], 'a listed package needs no repository');
  for (const repository of [OWN, 'github:coda-console/coda-plugins', 'https://github.com/coda-console/coda-plugins', { url: 'git+ssh://git@github.com/coda-console/coda-plugins.git' }])
    assert.deepEqual(await write('@coda-console/relay', repository), ['@coda-console/relay@0.4.0'], JSON.stringify(repository));
  for (const [name, repository] of [['@coda-console/coda', { type: 'git', url: 'git+https://github.com/coda-console/coda.git' }],
    ['@coda-console/remote-desktop', 'https://github.com/coda-console/remote-desktop'], ['@coda-console/relay', undefined], ['@coda-console/relay', { type: 'git' }],
    ['@coda-console/relay', 'https://evil.test/coda-console/coda-plugins'], ['@coda-console/relay', 'gitlab:coda-console/coda-plugins']])
    await assert.rejects(write(name, repository), /不在本仓公开包清单里，registry 上该版本的 repository 也不指向 github\.com\/coda-console\/coda-plugins/);
});

test('deprecate: from the CLI entry, a message starting with -- passes as one --message=<text> argument', async t => {
  t.mock.method(console, 'log', () => {});
  const npm = fakeNpm({}), registry = fakeFetch(version('0.4.0'), version('0.4.0', '--use 1.0 instead'));
  await main(['--deprecate', `--package=${NAME}`, '--version=0.4.0', '--message=--use 1.0 instead'], { run: npm.run, fetch: registry.fetch, list: () => [pkg] });
  assert.deepEqual(npm.calls.map(({ args }) => args), [['deprecate', ...REG, '--', `${NAME}@0.4.0`, '--use 1.0 instead']]);
  const trimmed = fakeFetch(version('0.4.0'), version('0.4.0', 'retired'));
  await assert.rejects(deprecate({ name: NAME, version: '0.4.0', message: ' retired ' }, fakeNpm({}).run, async () => {}, trimmed.fetch, () => [pkg]), /废弃核验失败：预期 " retired "/,
    'the read-back compares the original message exactly, not a trimmed one');
  await assert.rejects(main(['--deprecate', '--package', NAME, '--version', '0.4.0', '--message', '--use 1.0 instead'], { run: () => assert.fail() }),
    { code: 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' }, 'the split form is what npm-admin.mjs must not send');
});

test('deprecate: a version that does not exist on npm is never written', async () => {
  for (const response of [{ status: 404, body: { error: 'Not found' } }, { body: { name: NAME, version: '0.4.1' } }, { body: {} }]) {
    const npm = fakeNpm({});
    await assert.rejects(deprecate({ name: NAME, version: '0.4.0', message: 'retired' }, npm.run, undefined, fakeFetch(response).fetch), /在 npm 上不存在/);
    assert.equal(npm.calls.length, 0);
  }
});

test('deprecate: tolerates registry propagation delay with bounded retries, then fails on mismatch', async t => {
  t.mock.method(console, 'log', () => {});
  const waits = [];
  const sleep = async ms => { waits.push(ms); };
  const input = { name: NAME, version: '0.4.0', message: 'retired' };
  const lagging = fakeFetch(version('0.4.0'), version('0.4.0'), version('0.4.0', 'older text'), { status: 502, body: {} }, version('0.4.0', 'retired'));
  await deprecate(input, fakeNpm({}).run, sleep, lagging.fetch);
  assert.equal(lagging.urls.length, 5);
  assert.equal(waits.length, 3);

  waits.length = 0;
  const stuck = fakeFetch(version('0.4.0'), version('0.4.0', 'other'));
  await assert.rejects(deprecate(input, fakeNpm({}).run, sleep, stuck.fetch), /废弃核验失败：预期 "retired"，实际 "other"/);
  assert.equal(stuck.urls.length, 6);
  assert.equal(waits.length, 4);

  const unreadable = fakeFetch(version('0.4.0'), { status: 404, body: {} });
  await assert.rejects(deprecate(input, fakeNpm({}).run, sleep, unreadable.fetch), /预期 "retired"，读取失败：404/);

  // A message identical to a read-error text must not pass for a deprecation that was never read back.
  const lookalike = fakeFetch(version('0.4.0'), { status: 404, body: {} });
  await assert.rejects(deprecate({ ...input, message: '读取失败：404' }, fakeNpm({}).run, sleep, lookalike.fetch), /废弃核验失败/);

  const rejected = fakeNpm({ deprecate: { status: 1 } });
  await assert.rejects(deprecate(input, rejected.run, sleep, fakeFetch(version('0.4.0')).fetch), /废弃 .* 失败/);
});

test('without new flags, default publishing and --dry-run behave as before for every package', async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(process.stdout, 'write', () => true);
  const all = packages(), spec = ({ manifest }) => `${manifest.name}@${manifest.version}`;
  const dry = fakeNpm({ pack: (_args, { cwd }) => {
    const entry = all.find(({ dir }) => dir === cwd).manifest.contributes?.agentWorkspaceDriver?.entry;
    return { status: 0, stdout: JSON.stringify([{ files: entry ? [{ path: entry }] : [] }]) };
  } });
  await main(['--dry-run'], { run: dry.run });
  assert.deepEqual(dry.calls.map(({ args, options }) => [args, options.cwd]), all.map(({ dir }) => [['pack', '--dry-run', '--ignore-scripts', '--json', ...REG], dir]));

  const missing = fakeNpm({ view: E404, publish: { status: 0, stdout: '', stderr: '' } });
  await main([], { run: missing.run });
  assert.deepEqual(missing.calls.filter(({ args }) => args[0] === 'view').map(({ args }) => args[1]), all.map(spec));
  assert.deepEqual(missing.calls.filter(({ args }) => args[0] === 'publish').map(({ options }) => options.cwd), all.map(({ dir }) => dir));

  const present = fakeNpm({ view: { status: 0, stdout: '"x"' } });
  await main([], { run: present.run });
  assert.deepEqual(present.verbs(), all.map(() => 'view'));

  const one = fakeNpm({ view: { status: 0, stdout: '"x"' } });
  await main(['--package', all[0].manifest.name], { run: one.run });
  assert.deepEqual(one.calls.map(({ args }) => args[1]), [spec(all[0])]);
});

test('--dry-run rejects an npm archive missing its declared workspace driver', async t => {
  t.mock.method(console, 'log', () => {});
  const manifest = { ...pkg.manifest, contributes: { agentWorkspaceDriver: { entry: './agent-workspace/entry.mjs' } } };
  const list = () => [{ ...pkg, manifest }];
  const run = files => fakeNpm({ pack: { status: 0, stdout: JSON.stringify([{ files: files.map(path => ({ path })) }]) } }).run;
  await assert.rejects(main(['--dry-run'], { list, run: run(['main.mjs']) }), /包内缺少 agentWorkspaceDriver 入口 agent-workspace\/entry\.mjs/);
  await main(['--dry-run'], { list, run: run(['main.mjs', 'agent-workspace/entry.mjs']) });
});

test('the friends npm archive includes the workspace driver and its runtime files', async () => {
  const friends = packages().find(({ manifest }) => manifest.name === '@coda-console/friends');
  await main(['--dry-run', '--package', friends.manifest.name], { list: () => [friends], run: (...args) => {
    const result = spawnSync(...args);
    assert.equal(result.status, 0, result.stderr);
    const [{ files }] = JSON.parse(result.stdout);
    const paths = files.map(({ path }) => path);
    assert.ok(paths.includes('agent-workspace/directory-mirror.mjs'));
    assert.ok(paths.includes('agent-workspace/claude-timers.mjs'));
    return result;
  } });
});
