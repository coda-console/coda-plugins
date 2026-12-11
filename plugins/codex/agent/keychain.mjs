// A generic password in the macOS keychain, read and written through Security.framework by JXA (`osascript`, on every Mac): what
// is asked goes on the script's standard input and what is read comes back on its output, never on a command line. Not through
// `security`: its `-i` cuts its input lines at about 4 KiB and says what it cut on its error output, and its `-w` gives anything
// but a printable line (a JSON of more than one line) in hex. What fails is said by a status alone, never by what the script said.
import { spawnSync } from 'node:child_process';

const OSASCRIPT = '/usr/bin/osascript';
// Asked `{ op: 'read' | 'write', service, account, text?, keychain? }`, it answers `{ status, data? }`, the data in base64.
// `keychain`, a keychain file's path, keeps it to that keychain (else the default ones).
const SCRIPT = `ObjC.import('Foundation'); ObjC.import('Security');
const k = name => ObjC.castRefToObject($[name]);
function run() {
  const asked = JSON.parse($.NSString.alloc.initWithDataEncoding($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile, $.NSUTF8StringEncoding).js);
  const answer = value => { $.NSFileHandle.fileHandleWithStandardOutput.writeData($(JSON.stringify(value)).dataUsingEncoding($.NSUTF8StringEncoding)); };
  const query = $.NSMutableDictionary.alloc.init;
  query.setObjectForKey(k('kSecClassGenericPassword'), k('kSecClass'));
  query.setObjectForKey(asked.service, k('kSecAttrService'));
  query.setObjectForKey(asked.account, k('kSecAttrAccount'));
  let keychain = null;
  if (asked.keychain) {
    // Opened lazily: one that is not there would be passed over for the default ones.
    const ref = Ref(), status = $.SecKeychainOpen(asked.keychain, ref) || $.SecKeychainGetStatus(ref[0], Ref());
    if (status !== 0) return answer({ status });
    keychain = ObjC.castRefToObject(ref[0]);
    query.setObjectForKey($.NSArray.arrayWithObject(keychain), k('kSecMatchSearchList'));
  }
  if (asked.op === 'read') {
    query.setObjectForKey($.NSNumber.numberWithBool(true), k('kSecReturnData'));
    const ref = Ref(), status = $.SecItemCopyMatching(query, ref);
    return answer(status === 0 ? { status, data: ObjC.castRefToObject(ref[0]).base64EncodedStringWithOptions(0).js } : { status });
  }
  const data = $(asked.text).dataUsingEncoding($.NSUTF8StringEncoding), update = $.NSMutableDictionary.alloc.init;
  update.setObjectForKey(data, k('kSecValueData'));
  let status = $.SecItemUpdate(query, update);
  if (status === -25300) {
    query.removeObjectForKey(k('kSecMatchSearchList'));
    if (keychain) query.setObjectForKey(keychain, k('kSecUseKeychain'));
    query.setObjectForKey(data, k('kSecValueData'));
    status = $.SecItemAdd(query, null);
  }
  answer({ status });
}`;
const NOT_FOUND = -25300;

function ask(asked, failure) {
  const done = spawnSync(OSASCRIPT, ['-l', 'JavaScript', '-e', SCRIPT], { input: JSON.stringify(asked), encoding: 'utf8', maxBuffer: 64 << 20 });
  let answer;
  try { answer = JSON.parse(done.status === 0 ? done.stdout : ''); }
  catch { throw new Error(`${failure}（${done.error ? done.error.code ?? '无法运行 osascript' : `退出码 ${done.status ?? done.signal}`}）`); }
  if (typeof answer?.status !== 'number') throw new Error(`${failure}（osascript 没有给出状态）`);
  return answer;
}

// The item of `service` and `account`: its text, null when there is none, and how to write another over it (or add it).
export function keychainItem(service, account, { keychain, platform = process.platform } = {}) {
  return {
    read() {
      if (platform !== 'darwin') return null;
      const { status, data } = ask({ op: 'read', service, account, keychain }, '读不了钥匙串里的 Codex 登录');
      if (status === NOT_FOUND) return null;
      // A keychain locked, denied or not to be asked is said as it is.
      if (status !== 0 || typeof data !== 'string') throw new Error(`读不了钥匙串里的 Codex 登录（状态码 ${status}）`);
      return Buffer.from(data, 'base64').toString('utf8');
    },
    write(text) {
      const { status } = ask({ op: 'write', service, account, keychain, text }, '续期后的 Codex 登录没能写回钥匙串');
      if (status !== 0) throw new Error(`续期后的 Codex 登录没能写回钥匙串（状态码 ${status}）`);
    },
  };
}
