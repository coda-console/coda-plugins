#!/usr/bin/env node
// The App Secret of each account of `feishu.accounts`, read from the files Coda keeps them in (`CODA_PLUGIN_SECRETS`), for the
// plugin's module, which is not given them itself (lib/hub.mjs `spawnSecrets`): `{ alias: appSecret }` on standard output,
// those with none left out. Nothing else is printed of them; why they could not be read is one line on standard error.
import { loadConfig } from '../lib/config.mjs';

try {
  const { accounts } = loadConfig();
  process.stdout.write(JSON.stringify(Object.fromEntries(accounts.filter(account => account.appSecret).map(account => [account.alias, account.appSecret]))));
} catch (error) {
  console.error(String(error.message).replace(/\s+/g, ' ').trim());
  process.exitCode = 1;
}
