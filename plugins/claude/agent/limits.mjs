import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The quota of the account Claude sessions run as, read from what the sessions themselves report. A setup token has no
// profile scope, so /usage cannot be asked with it; but the CLI sends a `rate_limit_event` whenever a window's rounded
// percentage or reset time moves, with the fraction of the window used and when it resets (SDKRateLimitInfo). The session
// (session.mjs) tells Coda each as `_coda/quota`, which Coda keeps in the directory.
// `unifiedWindows`, an internal field of newer CLIs, carries every window each time; the top-level fields, which every
// CLI sends, only the one that limits now.
const labels = { five_hour: '5 小时', seven_day: '7 天', seven_day_opus: 'Opus · 7 天', seven_day_sonnet: 'Sonnet · 7 天', seven_day_overage_included: 'Fable · 7 天' };

function reported(info) {
  const windows = info?.unifiedWindows && typeof info.unifiedWindows === 'object' ? { ...info.unifiedWindows } : {};
  if (info?.rateLimitType && !windows[info.rateLimitType]) windows[info.rateLimitType] = info;
  return Object.entries(windows);
}

// The account as a hash of its email, which is all that leaves the entry process: what Coda's group view compares across
// machines.
export const accountHash = email => createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 32);

// SDK 0.3.333 caches the initialization answer even for accountInfo(). A new isolated CLI can
// populate its private profile *after* the first rate_limit_event. Never consult the shared login
// store or take an email that was already present before this query (e.g. on resume).
export function newProfileDirectory(dir) {
  try {
    if (!lstatSync(join(dir, '.claude.json'), { throwIfNoEntry: false })) return dir;
  } catch { /* No evidence of a fresh profile. */ }
}

function profileAccount(dir) {
  let fd;
  try {
    if (realpathSync(dir) !== dir) return;
    fd = openSync(join(dir, '.claude.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.size > 1024 * 1024) return;
    const email = JSON.parse(readFileSync(fd, 'utf8'))?.oauthAccount?.emailAddress;
    if (typeof email === 'string' && email.trim()) return accountHash(email);
  } catch { /* Missing or mid-write. Do not log profile data. */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

// One bounded set of windows per query. Check again even if the CLI never sends another event.
// A timeout alone cannot prove this is an email-less login. A later event can restart the checks.
export function pendingProfile(dir, ready) {
  const pending = new Map();
  let timer;
  function check(wait) {
    clearTimeout(timer);
    timer = undefined;
    const account = profileAccount(dir);
    if (account) ready(account, [...pending.values()]);
    else if (wait <= 6400) timer = setTimeout(check, wait, wait * 2).unref();
  }
  return {
    add(windows) {
      if (!dir) return; // No proof that this CLI created the profile.
      for (const window of windows) pending.set(window.id, window);
      check(50);
    },
    flush() { if (pending.size) check(50); },
    close() { clearTimeout(timer); },
  };
}

// Quota without an email (e.g. a setup token) belongs to this Coda backend's plugin state. Use a separate
// namespace from email hashes so it is never folded into a known account.
export function localQuotaId(state) {
  if (!state) return null;
  const file = join(state, 'local-quota-id');
  try {
    const id = readFileSync(file, 'utf8');
    if (!/^local:[0-9a-f-]{36}$/.test(id)) throw new Error('无效的本机额度标识');
    return id;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const id = `local:${randomUUID()}`;
  const temporary = join(state, `.${id.replace(':', '-')}.tmp`);
  // Publish a complete ID without replacing the one another session may have just published.
  try {
    writeFileSync(temporary, id, { mode: 0o600, flag: 'wx' });
    linkSync(temporary, file);
    return id;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return readFileSync(file, 'utf8');
  } finally {
    rmSync(temporary, { force: true });
  }
}

// The windows an event reports, as `_coda/quota` carries them: what is not a known window with a used fraction and an epoch
// reset is left out.
export const quotaWindows = info => reported(info).flatMap(([id, w]) => {
  const used = w?.utilization, resets = w?.resetsAt;
  if (!Object.hasOwn(labels, id) || !(Number.isFinite(used) && used >= 0) || !(Number.isSafeInteger(resets) && resets > 0)) return [];
  return [{ id, label: labels[id], usedFraction: Math.min(1, used), resetsAt: new Date(resets * 1000).toISOString() }];
});
