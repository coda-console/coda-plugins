// npm-admin.test.mjs 的假 npm 与假 publish-npm.mjs：argv 为 npm|publish <原参数…>，行为由 FAKE_SCENARIO 决定，调用记进 FAKE_LOG。
// 假写操作照 npm otplease 的规矩：stdin 与 stdout 不都是 TTY 就不给授权链接，直接以 EOTP 失败。
// 场景（登录都等 .release 放行）：ok；slow（注销等 .logout）；logout-fail（注销失败）；slow-write（写操作不要授权，等 .write 才结束）。
// slow-trust（bootstrap）：占位发布要授权，等 .placeholder 放行后按 CODA_NPM_AUTH_SETTLE_MARKER 打印标记行，再等 .write 才结束（模拟很慢的 trust 请求）。
// 另有 hang（登录挂住）、pending（登录挂住且还没写 token）、comment（登录挂住，npmrc 只写了注释、没有 token）、notice（登录只打印夹在 npm notice 里的 Login at:，不是授权提示行）与 evil / noid（登录给出不可信的授权链接）。
// 写操作一启动就写 <FAKE_LOG>.publishing，测试据此确认已过了 whoami。注销照真 npm 的规矩：npmrc 里没有 token 就以 ENEEDAUTH 失败。
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const [cmd, ...args] = process.argv.slice(2);
const log = line => appendFileSync(process.env.FAKE_LOG, `${line}\n`);
const hang = () => setInterval(() => {}, 1000);
const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const userconfig = args.find(arg => arg.startsWith('--userconfig='))?.slice('--userconfig='.length);
const scenario = process.env.FAKE_SCENARIO;

if (cmd === 'publish') {
  log(`publish ${JSON.stringify(args)} userconfig=${process.env.npm_config_userconfig} browser=${process.env.npm_config_browser} tty=${tty}`);
  writeFileSync(`${process.env.FAKE_LOG}.publishing`, '');
  if (!tty) {
    console.error('npm error code EOTP\nnpm error This operation requires a one-time password from your authenticator.');
    process.exit(1);
  }
  if (scenario === 'slow-trust') {
    console.log('Authenticate your account at:\nhttps://www.npmjs.com/auth/cli/write-1\nPress ENTER to open in the browser...');
    const wait = setInterval(() => {
      if (existsSync(`${process.env.FAKE_LOG}.placeholder`)) {
        clearInterval(wait);
        if (process.env.CODA_NPM_AUTH_SETTLE_MARKER) console.log(process.env.CODA_NPM_AUTH_SETTLE_MARKER);
        const trust = setInterval(() => { if (existsSync(`${process.env.FAKE_LOG}.write`)) clearInterval(trust); }, 20);
      }
    }, 20);
  } else if (scenario === 'slow-write') {
    const wait = setInterval(() => { if (existsSync(`${process.env.FAKE_LOG}.write`)) clearInterval(wait); }, 20);
  } else console.log('Authenticate your account at:\nhttps://www.npmjs.com/auth/cli/write-1\nPress ENTER to open in the browser...');
} else if (args[0] === 'login') {
  log(`login ${args.slice(1).join(' ')}`);
  writeFileSync(`${process.env.FAKE_LOG}.pid`, String(process.pid));
  if (scenario === 'comment') writeFileSync(userconfig, '# //registry.npmjs.org/:_authToken=npm_FAKETOKEN123\nregistry=https://registry.npmjs.org/\n');
  else if (scenario !== 'pending') writeFileSync(userconfig, '//registry.npmjs.org/:_authToken=npm_FAKETOKEN123\n');
  const url = { evil: 'https://www.npmjs.com.evil.test/login', noid: 'https://www.npmjs.com/login' }[scenario] ?? 'https://www.npmjs.com/login?next=/login/cli/login-1';
  if (scenario === 'notice') console.log('npm notice Login at: https://www.npmjs.com/login/cli/notice-noise');
  else console.log(`Login at:\n${url}`);
  if (['ok', 'slow', 'logout-fail', 'slow-write', 'slow-trust', 'bootstrap-resume'].includes(scenario)) {
    const wait = setInterval(() => { if (existsSync(`${process.env.FAKE_LOG}.release`)) clearInterval(wait); }, 20);
  } else if (['hang', 'pending', 'comment', 'notice'].includes(scenario)) hang();
} else if (args[0] === 'view' && scenario === 'bootstrap-resume') {
  log(`view ${args[1]}`);
  if (args[1].endsWith('@0.0.0') || process.env.FAKE_HAS_LATEST === '1') console.log('"0.0.0"');
  else {
    console.log('{"error":{"code":"E404"}}');
    process.exitCode = 1;
  }
} else if (args[0] === 'trust' && args[1] === 'list' && scenario === 'bootstrap-resume') {
  log(`trust list tty=${tty}`);
  if (!tty) {
    console.error('npm error code EOTP');
    process.exit(1);
  }
  if (!args.includes('--no-json')) process.exit(2);
  console.log('npm notice Verification is required');
  console.log('Authenticate your account at:\nhttps://www.npmjs.com/auth/cli/trust-list-1');
  const wait = setInterval(() => {
    if (!existsSync(`${process.env.FAKE_LOG}.write`)) return;
    clearInterval(wait);
    console.log('\ntype: github\nid: trust-1\nfile: publish.yml\nrepository: coda-console/coda-plugins\npermissions: publish, stage publish\n');
  }, 20);
} else if (['publish', 'trust'].includes(args[0]) && scenario === 'bootstrap-resume') {
  log(`unexpected write ${args.join(' ')}`);
  process.exitCode = 3;
} else if (args[0] === 'whoami') console.log('coda-bot');
else if (args[0] === 'logout' && !readFileSync(userconfig, 'utf8')) {
  log(`logout ${userconfig}`);
  console.error('npm error code ENEEDAUTH\nnpm error need auth This command requires you to be logged in.');
  process.exit(1);
} else if (args[0] === 'logout' && scenario === 'logout-fail') {
  log(`logout ${userconfig}`);
  console.error('npm error code ECONNRESET\nnpm error network aborted');
  process.exit(1);
} else if (args[0] === 'logout') {
  // slow：注销要等测试放行，模拟较慢的 npm logout。
  const done = () => { log(`logout ${userconfig}`); clearInterval(wait); };
  const wait = setInterval(() => { if (scenario !== 'slow' || existsSync(`${process.env.FAKE_LOG}.logout`)) done(); }, 20);
}
