// What the hosting centre, its consumers and the local socket say to one another: the protocol's name, the one failure that
// is no kind of Fault of the login, and how a failure crosses an edge. The words of a failure are fixed by its kind; what the
// service or the network wrote is never carried on.
import { Fault, TransientError, faultFromJSON } from './errors.mjs';

export const KIND = 'codex/account-pool@1', KEY = 'pool', PLUGIN = 'codex';
// The most a request of the `tokens` stream may say, and the most a line of the local socket may be.
export const MAX_BODY = 16 * 1024, MAX_LINE = 64 * 1024;
// No account is chosen, or the chosen one is gone from the centre.
export class NoAccount extends Fault { static text = '托管机上没有可用的所选账号：请在托管机的「设置 › 环境 › Codex」添加、选择或重新登录一个 Codex 账号'; code = 'no_account'; }
export const restoreFault = error => error?.code === 'no_account' ? new NoAccount() : faultFromJSON(error ?? undefined);
// An error whose words are this plugin's own, safe to say to anyone who asked.
export const said = (message, code) => Object.assign(new Error(message), { safe: true, ...(code ? { code } : {}) });
export const asFault = error => error instanceof Fault ? error : new TransientError();
const STATUS = { sign_in_again: 401, no_account: 404, rate_limited: 429, quota_exhausted: 429, transient: 503 };
export const statusOf = fault => STATUS[fault.code] ?? 503;
