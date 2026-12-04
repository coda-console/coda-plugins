#!/usr/bin/env node
// The `feishu/account@1` records (lib/records.mjs), printed once. Coda runs it again after a sign-in, a sign-out and a change of
// the settings. An account whose login file cannot be read is said to need signing in again; what else fails, the command
// (the reason on the last line of its standard error), which keeps the records Coda has. No token or secret is printed.
import { loadConfig } from '../lib/config.mjs';
import { accountRecords } from '../lib/records.mjs';

try {
  console.log(JSON.stringify(accountRecords(loadConfig())));
} catch (error) {
  console.error(String(error.message).replace(/\s+/g, ' ').trim().slice(0, 400));
  process.exit(1);
}
