#!/usr/bin/env node
// The actions of the buttons on a Feishu account's resource (the `act` operation of `coda/resource@1`), `{ action, args }` on
// standard input: `logout` forgets the account's login kept on this machine. The account is the one its button names, which
// must be the record's it was pressed on (`CODA_RECORD_KEY`). Anything else fails, the reason on one line.
import { readFileSync } from 'node:fs';
import { recordKey } from '../lib/config.mjs';
import { deleteToken } from '../lib/store.mjs';

const actions = {
  logout({ alias } = {}) {
    if (typeof alias !== 'string' || !alias) throw new Error('没有指明退出哪个飞书账号');
    const key = process.env.CODA_RECORD_KEY;
    if (key && key !== recordKey(alias)) throw new Error('按钮与它所在的飞书账号不符');
    deleteToken(alias);
  },
};

try {
  const { action, args } = JSON.parse(readFileSync(0, 'utf8'));
  if (!Object.hasOwn(actions, action)) throw new Error(`不认识的动作：${action}`);
  actions[action](args);
  console.log('{}');
} catch (error) { console.error(error.message); process.exitCode = 1; }
