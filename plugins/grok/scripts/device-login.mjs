// A device-code login as the `sign-in` operation of `coda/resource@1` runs it: the entry says how to start the CLI that prints the
// device link and code, or the one browser link (`start()`, a child process with its output piped), and this reports them (`coda
// progress`, awaited before the login is settled), gives the login 20 seconds to print them (else it times out, naming the last
// line the CLI said), ends it with its CLI, and settles it: `{}` when the CLI ended well and nothing failed, else one line, the
// first reason noted, else the last line the CLI said.
import { execFile } from 'node:child_process';
import { isIPv4 } from 'node:net';
import { stripVTControlCharacters } from 'node:util';

// Only whole lines are read: output arrives in pieces, and a URL cut short would carry a code cut short.
const wholeLines = text => stripVTControlCharacters(text.slice(0, text.lastIndexOf('\n') + 1));
// Loopback and unspecified hosts, as `new URL()` spells them (lower case, IPv4 in full, IPv6 compressed): `127.1` becomes
// `127.0.0.1`, `[::ffff:127.0.0.1]` becomes `[::ffff:7f00:1]` (`7f00`..`7fff` is 127.0.0.0/8; `[::ffff:7f:1]` is 0.127.0.1). A
// name that merely starts like an address (`127.login.example.com`) is a name.
const loopback = hostname => {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (isIPv4(host)) return host.startsWith('127.') || host === '0.0.0.0';
  return host === '[::1]' || host === '[::]' || host === '[::ffff:0:0]' || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host);
};
// A link a login can send a person to: `https:`, a host, not a loopback one.
const validUrl = text => { try { const url = new URL(text); return url.protocol === 'https:' && url.hostname && !loopback(url.hostname) ? url : null; } catch { return null; } };
const CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4,5}$/;
const INTRO = /^(?:Open this URL in a browser to sign in|To sign in, open this URL in your browser):?$/i;
// The link the login introduces ("open this URL to sign in"): the first line after the introduction, and only that, must be the
// link alone. With it, the lines after it.
function introducedLink(lines) {
  const intro = lines.findIndex(line => INTRO.test(line));
  const at = intro < 0 ? -1 : lines.findIndex((line, i) => i > intro && line);
  if (at < 0 || !/^https:\/\/\S+$/.test(lines[at]) || !validUrl(lines[at])) return null;
  return { url: lines[at], after: lines.slice(at + 1) };
}

// The device code a login prints (older CLIs): a verification URL that carries the code, or the link the login introduces with
// the code alone on a line after it. A link that is neither (a status page in a notice, say) is not paired with a code.
export function deviceCode(text) {
  const plain = wholeLines(text);
  for (const [candidate] of plain.matchAll(/https:\/\/\S+/g)) {
    const code = validUrl(candidate)?.searchParams.get('user_code');
    if (code && CODE.test(code)) return { url: candidate, code };
  }
  const link = introducedLink(plain.split('\n').map(line => line.trim()));
  const code = link?.after.find(line => CODE.test(line));
  return code ? { url: link.url, code } : null;
}

// The single browser link a login prints (newer CLIs): an introduction, the link alone on a line, then the wait for the sign-in
// to finish, which says no device code is to come (before it, a link without `user_code` may still be followed by one).
export function browserLink(text) {
  const link = introducedLink(wholeLines(text).split('\n').map(line => line.trim()));
  return link?.after.some(line => /^Waiting for\b/i.test(line)) ? { url: link.url } : null;
}
const loginLink = text => deviceCode(text) ?? browserLink(text);
const lastLine = text => stripVTControlCharacters(text).split('\n').map(line => line.trim()).filter(Boolean).at(-1);
// The last thing said on the stream that spoke last, else (it said only blanks) on the other.
const lastSaid = (said, latest) => lastLine(said[latest]) || lastLine(said[latest === 'stdout' ? 'stderr' : 'stdout']);
// Coda's own command: what it prints, or why it failed (its last line).
const coda = (...args) => new Promise((done, fail) => execFile('coda', args, (error, stdout, stderr) =>
  error ? fail(new Error(stderr.trim().split('\n').at(-1) || error.message)) : done(stdout)));

export async function deviceLogin(start, name) {
  const child = start();
  // What each stream said, kept apart (a line is read from one stream only), and which spoke last.
  const said = { stdout: '', stderr: '' };
  let latest = 'stdout', reported = false, reporting = Promise.resolve(), failed = null;
  // The first reason stays: what the CLI says when it is ended for it (cancelled, say) is not the reason.
  const fail = reason => { failed ??= reason; child.kill(); };
  const silent = setTimeout(() => {
    const last = lastSaid(said, latest);
    fail(last ? `等待 ${name} 返回登录链接超时（最后输出：${last}）` : `等待 ${name} 返回登录链接超时，请重试。`);
  }, 20_000);
  const heard = stream => chunk => {
    said[stream] = (said[stream] + chunk).slice(-8000); latest = stream;
    const found = !reported && loginLink(said[stream]);
    if (!found) return;
    reported = true; clearTimeout(silent);
    reporting = coda('progress', JSON.stringify(found)).catch(error => fail(error.message));
  };
  for (const stream of ['stdout', 'stderr']) child[stream].setEncoding('utf8').on('data', heard(stream));
  child.on('error', () => { failed ??= `无法启动 ${name} 登录`; });
  // Coda ends the whole group: the CLI is ended with it, and waited for.
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
  const code = await new Promise(resolve => child.on('close', resolve));
  clearTimeout(silent);
  await reporting;
  if (code === 0 && !failed) { console.log('{}'); return; }
  console.error(failed ?? lastSaid(said, latest) ?? '登录没有完成，请重新登录。');
  process.exitCode = 1;
}
