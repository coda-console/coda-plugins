#!/usr/bin/env node
// A Feishu account's sign-in (the `sign-in` operation of `coda/resource@1`, the account its record's, `CODA_RECORD_KEY`): only
// on the machine that keeps the logins (`feishu.host`), for an account whose App ID and Secret are set. Feishu's Device Flow:
// the link and the user code are reported (`coda progress`), the authorization waited for, and the login kept. Ended by
// SIGTERM or SIGINT, it stops waiting. `{}` when signed in, else the reason on one line.
import { execFile } from 'node:child_process';
import { aliasOfKey, loadConfig } from '../lib/config.mjs';
import { deviceLogin } from '../lib/oauth.mjs';

// Coda's own command; why it failed is its last line.
const coda = (...args) => new Promise((done, fail) => execFile('coda', args, (error, stdout, stderr) =>
  error ? fail(new Error(stderr.trim().split('\n').at(-1) || error.message)) : done(stdout)));

const controller = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => controller.abort());

try {
  const config = loadConfig();
  if (!config.isHost) throw new Error('这台机器没有打开「托管飞书登录」（feishu.host），请在托管机上登录');
  const alias = aliasOfKey(process.env.CODA_RECORD_KEY, config.accounts.map(account => account.alias));
  const account = config.accounts.find(each => each.alias === alias);
  if (!account) throw new Error('插件设置里没有这个飞书账号');
  if (account.problem) throw new Error(account.problem);
  await deviceLogin(account, { signal: controller.signal, onCode: found => coda('progress', JSON.stringify(found)) });
  console.log('{}');
} catch (error) {
  console.error(String(error.message).replace(/\s+/g, ' ').trim());
  process.exitCode = 1;
}
