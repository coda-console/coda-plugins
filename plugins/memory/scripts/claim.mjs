// 一次性认领旧库：把 0.5 及更早按项目存放的记忆（<状态目录>/projects/<编码后的项目 ID>/memory/）无损认领成具名记忆本
// （<状态目录>/memories/<名字>/）。默认只演练（--dry-run）：校验源与目标、报告会复制什么，不写任何东西；显式 --apply 才写入。
// 写入持目标名字的锁，在同一文件系统的暂存目录里逐字节复制并复验，再原子改名发布；目标已存在一律不覆盖；源目录（连同 REPO）原样保留。
//
//   node scripts/claim.mjs --state-dir <插件状态目录> --project <项目 ID> --name <名字> [--dry-run | --apply]
//
// 结果以一行 JSON 打到 stdout；失败时错误码与说明打到 stderr，退出码 1；参数不对退出码 2。
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { claim } from '../lib/service.mjs';

const USAGE = '用法：node scripts/claim.mjs --state-dir <插件状态目录> --project <项目 ID> --name <名字> [--dry-run | --apply]';

// 参数：三个必填的键值，外加 --dry-run 或 --apply（缺省演练）。不认识的参数、重复或缺值都返回 null。
export function parseArgs(argv) {
  const values = {}, keys = { '--state-dir': 'stateDir', '--project': 'project', '--name': 'name' };
  let apply;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply' || arg === '--dry-run') {
      if (apply !== undefined) return null;
      apply = arg === '--apply';
    } else if (keys[arg] && values[keys[arg]] === undefined && i + 1 < argv.length) values[keys[arg]] = argv[++i];
    else return null;
  }
  return Object.values(keys).every(key => typeof values[key] === 'string' && values[key]) ? { ...values, apply: apply ?? false } : null;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error(USAGE);
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(await claim(args))); } catch (error) {
      console.error(`${error.code ?? 'error'}：${error.message}`);
      process.exitCode = 1;
    }
  }
}
