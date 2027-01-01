import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { bootstrap, deprecate, main, packages, pending, publish, published, selectPackages } from '../scripts/publish-npm.mjs';
import { LAYER, NOCTURNE_PACKAGES, NOCTURNE_RELEASES } from '../scripts/lib/platform-package.mjs';
import { BINARY, expectedFiles, packageName } from '../scripts/lib/observe-vm.mjs';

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

// observe's VictoriaMetrics platform packages: what `npm pack --json` lists, and the real manifest of one.
const vmFiles = (over = {}) => expectedFiles().map(path => ({ path, mode: path === BINARY ? 0o755 : 0o644, ...over[path] }));
const layerFiles = (pkg = LAYER) => [
  ...Object.entries(NOCTURNE_RELEASES[pkg.id].files).map(([path, { mode, bytes }]) => ({ path, mode: Number.parseInt(mode, 8), size: bytes })),
  { path: 'README.md' }, { path: 'LICENSE' }, { path: 'package.json' },
];
const platformFiles = cwd => {
  const pkg = NOCTURNE_PACKAGES.find(pkg => pkg.id === basename(cwd));
  return pkg ? layerFiles(pkg) : cwd.includes('/observe-vm-') ? vmFiles() : [];
};
const vmPackage = (platform = 'linux-x64') => {
  const dir = new URL(`../plugins/observe-vm-${platform}`, import.meta.url).pathname;
  return { dir, manifest: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) };
};
const packing = files => fakeNpm({ view: E404, pack: { status: 0, stdout: JSON.stringify([{ files }]) } }).run;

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
  const pack = (_args, { cwd }) => {
    const { manifest } = all.find(({ dir }) => dir === cwd), entry = manifest.contributes?.agentWorkspaceDriver?.entry;
    return { status: 0, stdout: JSON.stringify([{ files: entry ? [{ path: entry }] : platformFiles(cwd) }]) };
  };
  // dry-run 检查全部包，真正发布只检查待发的平台包。
  const dry = fakeNpm({ pack, view: E404 });
  await main(['--dry-run'], { run: dry.run });
  const packed = dry.calls.filter(({ args }) => args[0] === 'pack');
  for (const { args } of packed) assert.deepEqual(args, ['pack', '--dry-run', '--ignore-scripts', '--json', ...REG]);
  const dirs = packed.map(({ options }) => options.cwd);
  assert.deepEqual(dirs.toSorted(), all.map(({ dir }) => dir));

  const missing = fakeNpm({ view: E404, pack, publish: { status: 0, stdout: '', stderr: '' } });
  await main([], { run: missing.run });
  assert.deepEqual(missing.calls.filter(({ args }) => args[0] === 'view').map(({ args }) => args[1]), all.map(spec));
  assert.deepEqual(missing.calls.filter(({ args }) => args[0] === 'publish').map(({ options }) => options.cwd), dirs);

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

test('--dry-run 对 observe 的 VictoriaMetrics 子包：二进制、LICENSE 与可执行位齐全才通过', async t => {
  t.mock.method(console, 'log', () => {});
  for (const platform of ['darwin-arm64', 'linux-x64', 'linux-arm64'])
    await main(['--dry-run', '--package', packageName(platform)], { list: () => [vmPackage(platform)], run: packing(vmFiles()) });
});

test('--dry-run 对 VictoriaMetrics 子包：缺二进制、缺可执行位、多余文件、os / cpu 不对都失败', async t => {
  t.mock.method(console, 'log', () => {});
  const list = () => [vmPackage()];
  const fails = (files, message, manifest) => assert.rejects(main(['--dry-run'], { list: manifest ? () => [{ ...vmPackage(), manifest }] : list, run: packing(files) }), message);
  await fails(vmFiles().filter(file => file.path !== BINARY), /包内缺少 bin\/victoria-metrics（先运行 scripts\/stage-observe-vm\.mjs）/);
  await fails(vmFiles().filter(file => file.path !== 'LICENSE'), /包内缺少 LICENSE/);
  await fails(vmFiles({ [BINARY]: { mode: 0o644 } }), /bin\/victoria-metrics 没有可执行位（mode 644）/);
  await fails([...vmFiles(), { path: 'bin/extra', mode: 0o755 }], /包内有多余文件 bin\/extra/);
  await fails(vmFiles(), /os 须为 \["linux"\]/, { ...vmPackage().manifest, os: ['darwin'] });
  await fails(vmFiles(), /cpu 须为 \["x64"\]/, { ...vmPackage().manifest, cpu: ['arm64'] });
});

test('真正发布 VictoriaMetrics 子包前也核对包内容：没放二进制就不调 npm publish', async t => {
  t.mock.method(console, 'log', () => {});
  const list = () => [vmPackage()];
  const bare = fakeNpm({ view: E404, pack: { status: 0, stdout: JSON.stringify([{ files: vmFiles().filter(file => file.path !== BINARY) }]) } });
  await assert.rejects(main([], { list, run: bare.run }), /包内缺少 bin\/victoria-metrics/);
  assert.equal(bare.calls.some(({ args }) => args[0] === 'publish'), false);
  const staged = fakeNpm({ view: E404, pack: { status: 0, stdout: JSON.stringify([{ files: vmFiles() }]) }, publish: { status: 0, stdout: '', stderr: '' } });
  await main([], { list, run: staged.run });
  assert.deepEqual(staged.verbs(), ['view', 'pack', 'publish']);
});

test('两个 Nocturne 平台包都能被发现并按各自的 release.json 干跑打包', async () => {
  const names = packages().map(({ manifest }) => manifest.name);
  for (const id of ['nocturne-darwin-arm64', 'nocturne-linux-x64']) {
    const name = `@coda-console/${id}`;
    assert.ok(names.includes(name));
    const files = platformFiles(`/plugins/${id}`);
    await main(['--dry-run', '--package', name], { run: packing(files) });
    await assert.rejects(main(['--dry-run', '--package', name], { run: packing([]) }), /包内缺少 nocturne/);
  }
});

test('Nocturne 在发布前拒绝缺文件、夹带源码、大小或权限不符的包', async () => {
  const list = () => packages().filter(({ manifest }) => manifest.name === LAYER.name);
  const fails = (files, problem) => assert.rejects(main([], { list, run: packing(files) }), problem);
  await fails(layerFiles().filter(file => file.path !== 'nocturne-lend'), /包内缺少 nocturne-lend/);
  await fails(layerFiles().filter(file => file.path !== 'pv'), /包内缺少 pv/);
  await fails([...layerFiles(), { path: 'main.go' }], /包内有多余文件 main.go/);
  await fails(layerFiles().map(file => ({ ...file, size: 0 })), /manifest.json 大小不符/);
  await fails(layerFiles().map(file => ({ ...file, mode: 0o644 })), /nocturne 权限不符/);
});

const STAGE = new URL('../scripts/stage-observe-vm.mjs', import.meta.url).pathname;
const NO_NETWORK = new URL('./fixtures/no-network.mjs', import.meta.url).pathname;
const stageCli = pendingList => spawnSync(process.execPath, ['--import', NO_NETWORK, STAGE, '--pending', JSON.stringify(pendingList)], { encoding: 'utf8' });

test('--emit-plan 只列 npm 上还没有的版本；三个 VM 子包都已发布、只升普通插件版本时，整个流程不访问 VM 下载地址', async t => {
  const all = packages(), vm = all.filter(({ manifest }) => manifest.name.includes('/observe-vm-'));
  assert.equal(vm.length, 3);
  // 只有 claude 的当前版本没发布过，其余（含三个子包）都已在 npm 上。
  const fetch = async url => {
    const [, name, version] = decodeURIComponent(new URL(url).pathname).match(/^\/(.+)\/([^/]+)$/);
    return name === '@coda-console/claude' ? { status: 404 } : { status: 200, json: async () => ({ name, version }) };
  };
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  await main(['--emit-plan'], { fetch });
  const plan = JSON.parse(lines.join('\n'));
  assert.deepEqual(plan.map(({ name }) => name), ['@coda-console/claude']);
  assert.deepEqual(await pending(vm, fetch), []);

  // 这份清单交给暂存脚本：没有 VM 子包就不下载（预加载把 fetch 换成抛错，仍然成功），并且什么都不写。
  const staged = stageCli(plan);
  assert.equal(staged.status, 0, staged.stderr);
  assert.match(staged.stdout, /没有待发的 VictoriaMetrics 子包，不下载/);
  // 对照：清单里有一个子包，就会去下载它（在这里被预加载拦下，证明路径是通的）。
  const withVm = stageCli([...plan, { name: vm[0].manifest.name, version: vm[0].manifest.version }]);
  assert.equal(withVm.status, 1);
  assert.match(withVm.stderr, /访问了网络：https:\/\/raw\.githubusercontent\.com\/VictoriaMetrics\//);
});

test('--emit-plan 只把明确的 404 当成待发布，读失败或版本不符不输出计划', async t => {
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  const plan = fetch => main(['--emit-plan'], { list: () => [pkg], fetch });
  for (const response of [{ status: 403 }, { status: 429 }, { status: 500 }, version('1.2.4'), { body: { status: 404 } }])
    await assert.rejects(plan(fakeFetch(response).fetch), /读取 .* 失败/);
  await assert.rejects(plan(async () => { throw new Error('断网'); }), /断网/);
  assert.deepEqual(lines, []);
  await plan(fakeFetch(version('1.2.3')).fetch);
  assert.deepEqual(lines, ['[]']);
});

// A plan file as publish.yml writes it from the plan job's output.
function planFile(t, entries) {
  const dir = mkdtempSync(join(tmpdir(), 'publish-plan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'plan.json');
  writeFileSync(file, JSON.stringify(entries));
  return file;
}
const bareVm = files => ({ view: files, pack: { status: 0, stdout: JSON.stringify([{ files: vmFiles().filter(file => file.path !== BINARY) }]) } });

test('同批发布时，计划、打包检查和发布都把可选依赖平台包排在 Nocturne 前面', async t => {
  t.mock.method(console, 'log', () => {});
  const [agent, ...layers] = packages().filter(({ manifest }) =>
    manifest.name === '@coda-console/nocturne' || NOCTURNE_PACKAGES.some(pkg => pkg.name === manifest.name));
  const batch = [agent, ...layers];
  const plan = planFile(t, batch.map(pkg => pkg.manifest));
  assert.deepEqual((await pending(batch, fakeFetch({ status: 404 }).fetch)).map(p => p.name),
    [...NOCTURNE_PACKAGES.map(pkg => pkg.name), agent.manifest.name]);
  for (const verb of ['pack', 'publish']) {
    const npm = fakeNpm({ pack: (_args, { cwd }) => ({ status: 0, stdout: JSON.stringify([{ files: platformFiles(cwd) }]) }) });
    await main(verb === 'pack' ? ['--dry-run', '--plan', plan] : ['--plan', plan], { run: npm.run });
    assert.deepEqual(npm.calls.filter(({ args }) => args[0] === verb).map(({ options }) => options.cwd), [...layers.map(pkg => pkg.dir), agent.dir]);
  }
});

test('无依赖的包按目录顺序发布，不受包名、计划顺序或批次外依赖影响', async t => {
  const a = { dir: '/plugins/a', manifest: { name: 'z', version: '1.0.0', dependencies: { c: '*' } } };
  const b = { dir: '/plugins/b', manifest: { name: 'a', version: '1.0.0' } };
  const c = { dir: '/plugins/c', manifest: { name: 'c', version: '1.0.0' } };
  const npm = fakeNpm({});
  await main(['--plan', planFile(t, [b.manifest, a.manifest])], { list: () => [a, b, c], run: npm.run });
  assert.deepEqual(npm.calls.map(({ options }) => options.cwd), [a.dir, b.dir]);
});

test('dependencies 与 peerDependencies 成环时，在发布任何包前报错', async t => {
  const a = { manifest: { name: 'a', version: '1.0.0', dependencies: { b: '*' } } };
  const b = { manifest: { name: 'b', version: '1.0.0', peerDependencies: { a: '*' } } };
  const list = () => [pkg, a, b];
  const plan = planFile(t, list().map(entry => entry.manifest));
  await assert.rejects(main(['--plan', plan], { list, run: () => assert.fail() }), /循环依赖.*a、b/);
});

test('不带 --plan 单独 dry-run 一个已发布版本的 VM 子包：照常检查本地打包内容，缺二进制必须失败', async t => {
  t.mock.method(console, 'log', () => {});
  const list = () => [vmPackage()];
  const published = fakeNpm(bareVm({ status: 0, stdout: '"x"' }));
  await assert.rejects(main(['--dry-run', '--package', packageName('linux-x64')], { list, run: published.run }), /包内缺少 bin\/victoria-metrics/);
  assert.deepEqual(published.verbs(), ['pack'], 'registry 上有没有这个版本都不影响，也不去问');
  const staged = fakeNpm({ view: { status: 0, stdout: '"x"' }, pack: { status: 0, stdout: JSON.stringify([{ files: vmFiles() }]) } });
  await main(['--dry-run'], { list, run: staged.run });
  assert.deepEqual(staged.verbs(), ['pack']);
});

test('--plan <文件>：dry-run 与发布只处理清单里的包，执行时不查 registry', async t => {
  t.mock.method(console, 'log', () => {});
  const other = { dir: '/plugins/foo', manifest: { name: NAME, version: '1.2.3' } };
  const list = () => [vmPackage(), other];
  const plan = planFile(t, [{ name: NAME, version: '1.2.3' }]);

  // VM 子包不在清单里：即使本地没暂存二进制也不检查、不发布；registry 一次都不问。
  const dry = fakeNpm({ pack: (_args, { cwd }) => ({ status: 0, stdout: JSON.stringify([{ files: cwd === other.dir ? [] : vmFiles().filter(file => file.path !== BINARY) }]) }) });
  await main(['--dry-run', '--plan', plan], { list, run: dry.run });
  assert.deepEqual(dry.calls.map(({ args, options }) => [args[0], options.cwd]), [['pack', other.dir]]);

  const real = fakeNpm({ publish: { status: 0, stdout: '', stderr: '' } });
  await main(['--plan', plan], { list, run: real.run });
  assert.deepEqual(real.calls.map(({ args, options }) => [args[0], options.cwd]), [['publish', other.dir]]);

  // 清单里的包即使 registry 上已有也照发（view 会说已发布，但脚本不去问）：重复版本由 npm 自己拒绝。
  const taken = fakeNpm({ view: { status: 0, stdout: '"x"' }, publish: { status: 1, stdout: '', stderr: 'You cannot publish over the previously published versions: 1.2.3.' } });
  await main(['--plan', plan], { list, run: taken.run });
  assert.deepEqual(taken.verbs(), ['publish']);

  // 清单里有 VM 子包：照常核对包内容，没暂存二进制就不发。
  const listed = planFile(t, [{ name: packageName('linux-x64'), version: vmPackage().manifest.version }]);
  const missing = fakeNpm(bareVm(E404));
  await assert.rejects(main(['--plan', listed], { list, run: missing.run }), /包内缺少 bin\/victoria-metrics/);
  assert.deepEqual(missing.verbs(), ['pack']);
  const staged = fakeNpm({ pack: { status: 0, stdout: JSON.stringify([{ files: vmFiles() }]) }, publish: { status: 0, stdout: '', stderr: '' } });
  await main(['--plan', listed], { list, run: staged.run });
  assert.deepEqual(staged.verbs(), ['pack', 'publish']);
});

test('--plan：清单里不是本仓现在的包与版本就失败，也不能与 --bootstrap、--deprecate 同用', async t => {
  const list = () => [{ dir: '/plugins/foo', manifest: { name: NAME, version: '1.2.3' } }];
  const { run, calls } = fakeNpm({});
  for (const entry of [{ name: NAME, version: '9.9.9' }, { name: '@coda-console/nope', version: '1.2.3' }])
    await assert.rejects(main(['--plan', planFile(t, [entry])], { list, run }), /--plan 里的 .* 不是本仓现在的包与版本/);
  const plan = planFile(t, []);
  for (const flag of ['--bootstrap', '--deprecate']) await assert.rejects(main([flag, '--plan', plan], { list, run }), /--plan 只用于发布与 --dry-run/);
  await main(['--plan', plan], { list, run });
  assert.equal(calls.length, 0, '空清单什么都不做');
});

test('publish.yml：archives 与 publish 用同一份 plan 的待发清单暂存，不再无条件下载', () => {
  const yml = readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8');
  const job = name => yml.match(new RegExp(`\\n  ${name}:\\n[^]*?(?=\\n  [a-z]+:\\n|$)`))[0];
  assert.match(job('plan'), /pending=\$\(node scripts\/publish-npm\.mjs --emit-plan\)\n\s+echo "pending=\$pending" >> "\$GITHUB_OUTPUT"/);
  assert.ok(job('plan').includes("if: github.event_name == 'push' && !github.event.forced && steps.plan.outputs.pending == '[]'"));
  assert.ok(job('check').includes("!cancelled() && (needs.plan.result != 'success' || needs.plan.outputs.pending != '[]' || needs.plan.outputs.tested != 'true')"));
  assert.match(job('check'), /needs: plan\n[^]*uses: \.\/\.github\/workflows\/ci\.yml/);
  assert.ok(job('archives').includes("if: needs.plan.outputs.pending != '[]'"));
  assert.match(job('publish'), /needs: \[plan, check, archives\]\n    if: github.ref == 'refs\/heads\/main'/);
  for (const name of ['archives', 'publish']) {
    assert.match(job(name), /needs: (plan|\[plan, check, archives\])/);
    assert.match(job(name), /PENDING: \$\{\{ needs\.plan\.outputs\.pending \}\}\n\s+run: node scripts\/stage-observe-vm\.mjs --pending "\$PENDING"/);
    assert.match(job(name), /name: Stage Nocturne binaries\n\s+env:\n\s+PENDING: \$\{\{ needs\.plan\.outputs\.pending \}\}\n\s+run: node scripts\/stage-nocturne\.mjs --pending "\$PENDING"/);
  }
  assert.equal([...yml.matchAll(/stage-observe-vm\.mjs(?! --pending)/g)].length, 0);
  // 归档检查与真正发布都带 --plan <文件>：执行时不再自己查 registry。
  assert.match(job('archives'), /node scripts\/publish-npm\.mjs --dry-run --plan "\$RUNNER_TEMP\/plan\.json"/);
  assert.match(job('publish'), /node scripts\/publish-npm\.mjs --plan "\$RUNNER_TEMP\/plan\.json"/);
  for (const name of ['archives', 'publish']) assert.match(job(name), /printf '%s' "\$PENDING" > "\$RUNNER_TEMP\/plan\.json"/);
});

test('a package with private: true is neither listed, planned nor published; observe and the three VM packages are', async t => {
  // 夹具：一个 private 的包（没有公开包名也不报错）和一个普通的公开包。
  const root = mkdtempSync(join(tmpdir(), 'publish-npm-private-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [id, manifest] of Object.entries({
    held: { name: '@coda-console/held', version: '0.1.0', private: true },
    open: { name: '@coda-console/open', version: '0.1.0', publishConfig: { access: 'public' } },
  })) {
    mkdirSync(join(root, 'plugins', id), { recursive: true });
    writeFileSync(join(root, 'plugins', id, 'package.json'), JSON.stringify(manifest));
  }
  assert.deepEqual(packages(root).map(({ manifest }) => manifest.name), ['@coda-console/open']);
  // 没有 private 的包仍要有公开包名。
  writeFileSync(join(root, 'plugins', 'open', 'package.json'), JSON.stringify({ name: '@coda-console/open', version: '0.1.0' }));
  assert.throws(() => packages(root), /没有公开的 @coda-console 包名/);

  // pending 自己也跳过 private（直接给它一份清单时）：不问 registry。
  const registry = fakeFetch({ status: 404 });
  const held = { dir: '/plugins/held', manifest: { name: '@coda-console/held', version: '0.1.0', private: true } };
  assert.deepEqual(await pending([held, pkg], registry.fetch), [{ name: NAME, version: '1.2.3' }]);
  assert.deepEqual(registry.urls, ['https://registry.npmjs.org/@coda-console%2Ffoo/1.2.3']);

  // 本仓：observe 已接上三个 VM 子包、去掉了 private，和三个 VM 子包一样进计划、进 dry-run、进发布。
  const names = packages().map(({ manifest }) => manifest.name);
  for (const name of ['@coda-console/observe', ...['darwin-arm64', 'linux-x64', 'linux-arm64'].map(packageName)]) assert.ok(names.includes(name), name);
  assert.equal(JSON.parse(readFileSync(new URL('../plugins/observe/package.json', import.meta.url), 'utf8')).private, undefined);

  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  t.mock.method(process.stdout, 'write', () => true);
  await main(['--emit-plan'], { fetch: fakeFetch({ status: 404 }).fetch });
  const plan = JSON.parse(lines.join('\n')).map(({ name }) => name);
  assert.ok(plan.includes('@coda-console/observe'));
  assert.equal(plan.filter(name => name.includes('/observe-vm-')).length, 3);

  const all = packages();
  const pack = (_args, { cwd }) => ({ status: 0, stdout: JSON.stringify([{ files: platformFiles(cwd) }]) });
  const dry = fakeNpm({ pack, view: E404 });
  await main(['--dry-run'], { run: dry.run });
  const packed = dry.calls.filter(({ args }) => args[0] === 'pack').map(({ options }) => options.cwd);
  assert.ok(packed.some(dir => dir.endsWith('/plugins/observe')));
  assert.equal(packed.filter(dir => dir.includes('/observe-vm-')).length, 3);
  assert.equal(packed.length, all.length);

  const real = fakeNpm({ pack, view: E404, publish: { status: 0, stdout: '', stderr: '' } });
  await main([], { run: real.run });
  const sent = real.calls.filter(({ args }) => args[0] === 'publish').map(({ options }) => options.cwd);
  assert.ok(sent.some(dir => dir.endsWith('/plugins/observe')));
  assert.equal(sent.filter(dir => dir.includes('/observe-vm-')).length, 3);
});
