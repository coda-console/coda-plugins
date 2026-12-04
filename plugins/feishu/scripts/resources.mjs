#!/usr/bin/env node
// The `coda/resource@1` records of the Feishu accounts (lib/records.mjs), printed once: on the machine that keeps the space's
// Feishu logins (`feishu.host`), a type per account of `feishu.accounts`; elsewhere none. An account whose login file cannot be
// read says so in its own record; what else fails, the command (the reason on the last line of its standard error), which keeps
// the records Coda has. No token or secret is printed.
import { loadConfig } from '../lib/config.mjs';
import { resourceRecords } from '../lib/records.mjs';

try {
  console.log(JSON.stringify(resourceRecords(loadConfig())));
} catch (error) {
  console.error(String(error.message).replace(/\s+/g, ' ').trim().slice(0, 400));
  process.exit(1);
}
